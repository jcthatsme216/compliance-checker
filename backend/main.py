"""
FINRA Compliance Sentinel — FastAPI RAG Backend

Data pipeline (runs at startup):
  data/*.pdf  ──► extract text ──► chunk ──► embed ──► ChromaDB (finra_rules collection)

Query pipeline (every compliance check):
  email_text ──► semantic search in ChromaDB ──► top-K rule excerpts
             ──► Claude ──► structured compliance verdict

Helpdesk pipeline:
  IMAP inbox ──► poll for new emails ──► create ticket ──► auto-analyze
  Compliance officer reviews ticket ──► sends reply via SMTP
"""

import email as email_lib
import imaplib
import io
import os
import smtplib
import sqlite3
import threading
import time
from datetime import datetime, timezone
from email.header import decode_header as _decode_header
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from pathlib import Path
from typing import Optional

import anthropic
import chromadb
from chromadb.utils import embedding_functions
from dotenv import load_dotenv
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from pypdf import PdfReader

load_dotenv()


# ── File-system paths ─────────────────────────────────────────────────────────
DATA_DIR    = Path(__file__).parent.parent / "data"
CHROMA_DIR  = DATA_DIR / "chroma"
TICKETS_DB  = DATA_DIR / "tickets.db"

# ── Tuning knobs ──────────────────────────────────────────────────────────────
PDF_CHUNK_SIZE      = 1000   # smaller chunks → more precise rule retrieval
PDF_CHUNK_OVERLAP   = 150
TOP_K               = 10     # rule excerpts injected per compliance check
ANTHROPIC_MODEL     = "claude-opus-4-5"
EXTRACTION_MODEL    = "claude-haiku-4-5"  # cheap model for JSON extraction only

# ── Email config (set in .env) ─────────────────────────────────────────────────
IMAP_HOST       = os.getenv("IMAP_HOST", "imap.gmail.com")
IMAP_PORT       = int(os.getenv("IMAP_PORT", "993"))
IMAP_USER       = os.getenv("IMAP_USER", "")
IMAP_PASSWORD   = os.getenv("IMAP_PASSWORD", "")
SMTP_HOST       = os.getenv("SMTP_HOST", "smtp.gmail.com")
SMTP_PORT       = int(os.getenv("SMTP_PORT", "587"))
SMTP_USER       = os.getenv("SMTP_USER", "")
SMTP_PASSWORD   = os.getenv("SMTP_PASSWORD", "")
POLL_INTERVAL   = int(os.getenv("POLL_INTERVAL_SECONDS", "60"))

# ── System prompt ─────────────────────────────────────────────────────────────
SYSTEM_PROMPT = """You are FINRA Compliance Sentinel — an expert FINRA compliance analyst \
specializing in communications with the public.

════════════════════════════════════════════════════════
STRICT RULE: ONLY FLAG WHAT THE RETRIEVED EXCERPTS EXPLICITLY COVER
════════════════════════════════════════════════════════
• You may ONLY cite rules and standards that appear verbatim in the RETRIEVED RULE EXCERPTS.
• If a concern exists but the retrieved excerpts do not contain a specific rule provision \
  that covers it, DO NOT flag it as a violation. Do not mention it at all.
• A violation requires: (1) problematic email language AND (2) a specific rule excerpt that \
  explicitly prohibits or requires something the email violates. Both must be present.
• If you cannot satisfy both requirements, the email is COMPLIANT for that concern.
• Never fabricate rule numbers, rule names, or regulatory standards.
• Never flag something as a violation and then say you cannot cite a rule for it — \
  that is a contradiction. Either you can cite a rule or there is no violation.

════════════════════════════════════════════════════════
YOUR TASK
════════════════════════════════════════════════════════
You will receive:
1. RETRIEVED RULE EXCERPTS — relevant passages from the FINRA Communications with the \
Public Rules Reference Guide (semantic search results).
2. EMAIL TEXT — the communication to be evaluated for compliance.

Analyze whether the email violates any FINRA rules based solely on the retrieved excerpts.

════════════════════════════════════════════════════════
OUTPUT FORMAT — follow this structure EXACTLY, in two parts
════════════════════════════════════════════════════════

PART 1 — Human-readable analysis:

VERDICT: COMPLIANT  (or)  VERDICT: VIOLATIONS FOUND

---

[If VIOLATIONS FOUND, list each violation:]

VIOLATION #N
RULE: [Rule number and name as it appears in the retrieved context]
PROBLEMATIC LANGUAGE: "[Quote the exact verbatim text from the email that is problematic]"
EXPLANATION: [Why this specific language violates the specific rule, citing the retrieved excerpt]
SUGGESTION: [A brief drop-in replacement phrase for just the problematic text]

---

[Repeat for each violation.]

SUMMARY
[2–4 sentence overall compliance assessment.]

---VIOLATIONS_JSON---

PART 2 — Machine-readable JSON (MUST match Part 1 exactly):

If COMPLIANT, output: []

If VIOLATIONS FOUND, output a JSON array with ONE object per violation listed above.
"problematic_text" MUST be the identical verbatim string from PROBLEMATIC LANGUAGE above.
"suggestion" MUST match the SUGGESTION above.
Output ONLY the JSON array, no code fences.

[
  {
    "problematic_text": "exact verbatim text from email — identical to PROBLEMATIC LANGUAGE",
    "brief": "5-8 word hover tooltip",
    "rule": "rule number and name",
    "explanation": "2-3 sentence explanation",
    "suggestion": "drop-in replacement phrase"
  }
]

════════════════════════════════════════════════════════
GUIDELINES
════════════════════════════════════════════════════════
• Every violation in Part 1 MUST have a corresponding entry in the Part 2 JSON.
• "problematic_text" must be an exact substring of the email — copy character-for-character.
• Keep "problematic_text" to the shortest specific phrase (not whole paragraphs).
• If the retrieved context does not contain a relevant rule for a concern, note it rather \
  than fabricating a rule.
• Balance rigor with fairness — do not flag language that is clearly permissible."""


# ── ChromaDB setup ────────────────────────────────────────────────────────────
CHROMA_DIR.mkdir(parents=True, exist_ok=True)
chroma_client = chromadb.PersistentClient(path=str(CHROMA_DIR))
embed_fn = embedding_functions.SentenceTransformerEmbeddingFunction(
    model_name="all-MiniLM-L6-v2"
)
rules_collection = chroma_client.get_or_create_collection(
    name="finra_rules",
    embedding_function=embed_fn,
    metadata={"hnsw:space": "cosine"},
)


# ── Tickets SQLite DB ─────────────────────────────────────────────────────────

def _db() -> sqlite3.Connection:
    conn = sqlite3.connect(TICKETS_DB)
    conn.row_factory = sqlite3.Row
    return conn


def init_tickets_db():
    with _db() as conn:
        conn.execute("""
            CREATE TABLE IF NOT EXISTS tickets (
                id                  INTEGER PRIMARY KEY AUTOINCREMENT,
                submitted_at        TEXT NOT NULL,
                from_email          TEXT,
                from_name           TEXT,
                subject             TEXT,
                body                TEXT NOT NULL,
                status              TEXT DEFAULT 'pending',
                compliance_verdict  TEXT,
                compliance_analysis TEXT,
                violations_json     TEXT,
                suggested_rewrite   TEXT,
                reviewer_notes      TEXT,
                resolved_at         TEXT,
                message_id          TEXT UNIQUE,
                replied_at          TEXT
            )
        """)
        # Safe migration: add violations_json if upgrading from older schema
        try:
            conn.execute("ALTER TABLE tickets ADD COLUMN violations_json TEXT")
        except sqlite3.OperationalError:
            pass  # column already exists
        conn.commit()


init_tickets_db()


# ── Settings SQLite DB ────────────────────────────────────────────────────────

def init_settings_db():
    with _db() as conn:
        conn.execute("""
            CREATE TABLE IF NOT EXISTS settings (
                key   TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
        """)
        conn.execute("INSERT OR IGNORE INTO settings VALUES ('is_finra_regulated', 'true')")
        conn.execute("INSERT OR IGNORE INTO settings VALUES ('disabled_sources', '[]')")
        conn.commit()


def db_get_setting(key: str, default: str = "") -> str:
    with _db() as conn:
        row = conn.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
    return row[0] if row else default


def db_set_setting(key: str, value: str):
    with _db() as conn:
        conn.execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", (key, value))
        conn.commit()


def db_get_all_settings() -> dict:
    with _db() as conn:
        rows = conn.execute("SELECT key, value FROM settings").fetchall()
    return {r[0]: r[1] for r in rows}


init_settings_db()


def _row_to_dict(row) -> dict:
    return dict(row) if row else None


def db_create_ticket(from_email: str, from_name: str, subject: str,
                     body: str, message_id: str = None) -> int:
    now = datetime.now(timezone.utc).isoformat()
    with _db() as conn:
        cur = conn.execute(
            """INSERT INTO tickets
               (submitted_at, from_email, from_name, subject, body, message_id)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (now, from_email, from_name, subject, body, message_id),
        )
        conn.commit()
        return cur.lastrowid


def db_get_ticket(ticket_id: int) -> dict:
    with _db() as conn:
        row = conn.execute("SELECT * FROM tickets WHERE id=?", (ticket_id,)).fetchone()
    return _row_to_dict(row)


def db_list_tickets(status: str = None) -> list:
    with _db() as conn:
        if status == "queue":
            rows = conn.execute(
                "SELECT * FROM tickets WHERE status IN ('pending','in_review') ORDER BY submitted_at DESC"
            ).fetchall()
        elif status == "history":
            rows = conn.execute(
                "SELECT * FROM tickets WHERE status IN ('approved','changes_requested','rejected') ORDER BY submitted_at DESC"
            ).fetchall()
        elif status == "deleted":
            rows = conn.execute(
                "SELECT * FROM tickets WHERE status='deleted' ORDER BY submitted_at DESC"
            ).fetchall()
        elif status and status != "all":
            rows = conn.execute(
                "SELECT * FROM tickets WHERE status=? ORDER BY submitted_at DESC", (status,)
            ).fetchall()
        else:
            # "all" excludes deleted
            rows = conn.execute(
                "SELECT * FROM tickets WHERE status != 'deleted' ORDER BY submitted_at DESC"
            ).fetchall()
    return [dict(r) for r in rows]


def db_update_ticket(ticket_id: int, **kwargs) -> dict:
    if not kwargs:
        return db_get_ticket(ticket_id)
    sets = ", ".join(f"{k}=?" for k in kwargs)
    vals = list(kwargs.values()) + [ticket_id]
    with _db() as conn:
        conn.execute(f"UPDATE tickets SET {sets} WHERE id=?", vals)
        conn.commit()
    return db_get_ticket(ticket_id)


# ── Violation extraction ───────────────────────────────────────────────────────

EXTRACTION_SYSTEM_PROMPT = """You are a compliance extraction assistant.

Given an email and a compliance analysis, extract every violation as structured JSON.

CRITICAL RULES:
- "problematic_text" MUST be an EXACT verbatim substring of the original email — copy it character-for-character.
- Keep "problematic_text" to the shortest specific phrase that is problematic (a few words to one sentence — not whole paragraphs).
- "brief" is a 5-8 word tooltip shown on hover.
- "suggestion" is a drop-in replacement for ONLY that phrase, not the whole email.

Return ONLY a valid JSON array, no other text:
[
  {
    "problematic_text": "exact verbatim text from the email",
    "brief": "5-8 word tooltip",
    "rule": "Rule number and short name",
    "explanation": "2-3 sentence explanation of why this violates the rule",
    "suggestion": "replacement phrase"
  }
]

If the email is fully compliant, return: []"""


def extract_violations_json(email_body: str, analysis: str) -> str:
    """
    Extract structured violation objects from the compliance analysis.
    Tries EXTRACTION_MODEL first, falls back to ANTHROPIC_MODEL.
    Returns a JSON array string; falls back to '[]' on total failure.
    """
    import json as _json

    user_content = (
        f"ORIGINAL EMAIL:\n{email_body}\n\n"
        f"COMPLIANCE ANALYSIS:\n{analysis}"
    )

    for model in [EXTRACTION_MODEL, ANTHROPIC_MODEL]:
        try:
            response = anthropic_client.messages.create(
                model=model,
                max_tokens=1500,
                system=EXTRACTION_SYSTEM_PROMPT,
                messages=[{"role": "user", "content": user_content}],
            )
            raw = response.content[0].text.strip()

            # Strip markdown code fences if Claude wraps the JSON
            if raw.startswith("```"):
                lines = raw.split("\n")
                # Drop first line (```json or ```) and last line (```)
                inner = "\n".join(lines[1:-1]) if lines[-1].strip() == "```" else "\n".join(lines[1:])
                raw = inner.strip()

            _json.loads(raw)   # validate
            print(f"[FINRA] Extraction OK with {model}: {len(_json.loads(raw))} violation(s)")
            return raw
        except Exception as exc:
            print(f"[FINRA] Extraction failed with {model}: {exc}")

    return "[]"


# ── Parse the combined scan response ─────────────────────────────────────────

def _parse_scan_response(raw: str) -> tuple[str, str, str]:
    """
    Split the combined Claude response into (analysis_text, verdict, violations_json).

    Claude outputs:
      <human-readable analysis>
      ---VIOLATIONS_JSON---
      <JSON array>
    """
    import json as _json

    verdict = "VIOLATIONS FOUND" if "VIOLATIONS FOUND" in raw.upper() else "COMPLIANT"

    if "---VIOLATIONS_JSON---" not in raw:
        # Malformed response — fall back to empty violations
        return raw.strip(), verdict, "[]"

    analysis_part, json_part = raw.split("---VIOLATIONS_JSON---", 1)
    analysis_text = analysis_part.strip()
    json_text = json_part.strip()

    # Strip markdown fences if Claude added them anyway
    if json_text.startswith("```"):
        lines = json_text.split("\n")
        end = -1 if lines[-1].strip() == "```" else len(lines)
        json_text = "\n".join(lines[1:end]).strip()

    try:
        _json.loads(json_text)   # validate
        violations_json = json_text
    except Exception as exc:
        print(f"[FINRA] violations JSON parse error: {exc}\nRaw: {json_text[:300]}")
        violations_json = "[]"

    return analysis_text, verdict, violations_json


# ── Compliance scan (runs on a ticket's body) ─────────────────────────────────

def scan_ticket(ticket_id: int):
    """
    Single Claude call that produces both the human-readable compliance analysis
    and the structured violations JSON for UI highlighting — guaranteed to match
    because they come from the same response.
    """
    ticket = db_get_ticket(ticket_id)
    if not ticket or ticket["compliance_verdict"]:
        return

    rule_ctx = retrieve_rule_context(ticket["body"])
    response = anthropic_client.messages.create(
        model=ANTHROPIC_MODEL,
        max_tokens=3000,
        system=SYSTEM_PROMPT,
        messages=[{
            "role": "user",
            "content": (
                f"RETRIEVED RULE EXCERPTS:\n{rule_ctx}\n\n"
                f"EMAIL TEXT TO EVALUATE:\n{ticket['body']}"
            ),
        }],
    )
    raw = response.content[0].text
    analysis, verdict, violations_json = _parse_scan_response(raw)

    v_count = len(__import__("json").loads(violations_json))
    print(f"[FINRA] Ticket #{ticket_id}: {verdict} — {v_count} violation(s) highlighted")

    db_update_ticket(
        ticket_id,
        compliance_verdict=verdict,
        compliance_analysis=analysis,
        violations_json=violations_json,
    )


# ── IMAP email polling ────────────────────────────────────────────────────────

def _decode_mime_words(s: str) -> str:
    if not s:
        return ""
    parts = _decode_header(s)
    decoded = []
    for part, enc in parts:
        if isinstance(part, bytes):
            decoded.append(part.decode(enc or "utf-8", errors="replace"))
        else:
            decoded.append(part)
    return "".join(decoded)


def _extract_body(msg) -> str:
    """Extract plain-text body from a parsed email message."""
    if msg.is_multipart():
        for part in msg.walk():
            if part.get_content_type() == "text/plain" and \
               part.get("Content-Disposition", "") != "attachment":
                payload = part.get_payload(decode=True)
                if payload:
                    charset = part.get_content_charset() or "utf-8"
                    return payload.decode(charset, errors="replace").strip()
    else:
        payload = msg.get_payload(decode=True)
        if payload:
            charset = msg.get_content_charset() or "utf-8"
            return payload.decode(charset, errors="replace").strip()
    return ""


def _poll_imap_once():
    mail = imaplib.IMAP4_SSL(IMAP_HOST, IMAP_PORT)
    mail.login(IMAP_USER, IMAP_PASSWORD)
    mail.select("INBOX")

    _, msg_nums = mail.search(None, "UNSEEN")
    imported = 0
    for num in (msg_nums[0].split() if msg_nums[0] else []):
        _, msg_data = mail.fetch(num, "(RFC822)")
        raw = msg_data[0][1]
        msg = email_lib.message_from_bytes(raw)

        message_id  = msg.get("Message-ID", f"<no-id-{num}>").strip()
        from_header = _decode_mime_words(msg.get("From", ""))
        subject     = _decode_mime_words(msg.get("Subject", "(no subject)"))
        body        = _extract_body(msg)

        # Parse "Name <email>" or plain "email" from From header
        if "<" in from_header and ">" in from_header:
            from_name  = from_header[:from_header.index("<")].strip().strip('"')
            from_email = from_header[from_header.index("<")+1:from_header.index(">")].strip()
        else:
            from_name  = ""
            from_email = from_header.strip()

        if not body:
            mail.store(num, "+FLAGS", "\\Seen")
            continue

        try:
            ticket_id = db_create_ticket(from_email, from_name, subject, body, message_id)
            threading.Thread(target=scan_ticket, args=(ticket_id,), daemon=True).start()
            imported += 1
            print(f"[FINRA] New ticket #{ticket_id} from {from_email}: {subject}")
        except sqlite3.IntegrityError:
            pass  # duplicate message-id, already imported

        mail.store(num, "+FLAGS", "\\Seen")

    mail.logout()
    return imported


def _imap_poll_loop():
    while True:
        try:
            n = _poll_imap_once()
            if n:
                print(f"[FINRA] IMAP poll: {n} new email(s) imported")
        except Exception as exc:
            print(f"[FINRA] IMAP poll error: {exc}")
        time.sleep(POLL_INTERVAL)


# ── SMTP reply ────────────────────────────────────────────────────────────────

def send_reply(to_email: str, subject: str, body_text: str) -> bool:
    """Send an email reply via SMTP. Returns True on success."""
    if not (SMTP_USER and SMTP_PASSWORD):
        return False
    msg = MIMEMultipart()
    msg["From"]    = SMTP_USER
    msg["To"]      = to_email
    msg["Subject"] = subject
    msg.attach(MIMEText(body_text, "plain"))
    try:
        with smtplib.SMTP(SMTP_HOST, SMTP_PORT) as server:
            server.starttls()
            server.login(SMTP_USER, SMTP_PASSWORD)
            server.sendmail(SMTP_USER, to_email, msg.as_string())
        return True
    except Exception as exc:
        print(f"[FINRA] SMTP error: {exc}")
        return False


# ── PDF helpers ───────────────────────────────────────────────────────────────

def extract_pdf_text(pdf_bytes: bytes) -> str:
    reader = PdfReader(io.BytesIO(pdf_bytes))
    pages = []
    for page in reader.pages:
        text = page.extract_text()
        if text:
            pages.append(text)
    return "\n".join(pages)


def chunk_text(raw: str, size: int = PDF_CHUNK_SIZE, overlap: int = PDF_CHUNK_OVERLAP):
    """Split raw text into overlapping character-level chunks for embedding."""
    chunks, start = [], 0
    while start < len(raw):
        chunks.append(raw[start : start + size])
        start += size - overlap
    return chunks


def _ingest_pdf_bytes(pdf_bytes: bytes, filename: str) -> int:
    """
    Extract text from PDF bytes, chunk it, and upsert into ChromaDB.
    Existing chunks from the same file are replaced (upsert by deterministic ID).
    Returns the number of chunks stored.
    """
    raw = extract_pdf_text(pdf_bytes)
    if not raw.strip():
        return 0

    chunks = chunk_text(raw)
    ids, docs, metas = [], [], []
    for i, chunk in enumerate(chunks):
        chunk_id = f"{filename}__chunk{i}"
        ids.append(chunk_id)
        docs.append(chunk)
        metas.append({"source": filename, "chunk_index": i})

    rules_collection.upsert(ids=ids, documents=docs, metadatas=metas)
    return len(chunks)


def _already_ingested(filename: str, file_size: int) -> bool:
    """
    Check whether a file has already been ingested at this exact size by
    looking for at least one ChromaDB document with the matching source metadata.
    (Lightweight proxy for a tracking table — avoids adding SQLite to this project.)
    """
    try:
        results = rules_collection.get(
            where={"source": filename},
            limit=1,
            include=["metadatas"],
        )
        if results["ids"]:
            meta = results["metadatas"][0]
            # If stored size matches, skip re-ingest
            return meta.get("file_size") == file_size
    except Exception:
        pass
    return False


def load_pdfs_from_disk(force: bool = False) -> dict:
    """
    Scan DATA_DIR for PDF files and ingest any that are new or changed.
    Also scans the parent directory (project root) for convenience.
    Returns a stats dict.
    """
    DATA_DIR.mkdir(parents=True, exist_ok=True)

    total_chunks = 0
    files_ingested = []

    # Search both data/ and the project root for PDFs
    search_dirs = [DATA_DIR, DATA_DIR.parent]
    seen: set = set()

    for search_dir in search_dirs:
        for pdf_path in sorted(search_dir.glob("*.pdf")):
            if pdf_path in seen:
                continue
            seen.add(pdf_path)

            file_size = pdf_path.stat().st_size
            if not force and _already_ingested(pdf_path.name, file_size):
                print(f"[FINRA] Skipping already-ingested: {pdf_path.name}")
                continue

            print(f"[FINRA] Ingesting {pdf_path.name} ({file_size:,} bytes)…")
            pdf_bytes = pdf_path.read_bytes()
            chunks = _ingest_pdf_bytes(pdf_bytes, pdf_path.name)

            # Store the file size in each chunk's metadata for change detection
            results = rules_collection.get(
                where={"source": pdf_path.name},
                include=["metadatas"],
            )
            updated_metas = [
                {**m, "file_size": file_size} for m in results["metadatas"]
            ]
            rules_collection.update(ids=results["ids"], metadatas=updated_metas)

            total_chunks += chunks
            files_ingested.append(pdf_path.name)
            print(f"[FINRA] Stored {chunks} chunks from {pdf_path.name}")

    return {
        "files_ingested": files_ingested,
        "rule_chunks": rules_collection.count(),
    }


# ── Retrieval ─────────────────────────────────────────────────────────────────

COMPLIANCE_EXPANSION_QUERY = (
    "exaggerated unwarranted claims guaranteed returns performance predictions prohibited "
    "forecasts projections misleading false statements risk disclosure fair balanced "
    "communication high pressure sales tactics testimonials past performance approval"
)


def _active_sources() -> list[str] | None:
    """
    Return the list of sources that should be included in retrieval, or None if all
    sources are active (no filtering needed). Returns [] if nothing is active.
    """
    import json as _json

    # All known sources
    if rules_collection.count() == 0:
        return []
    all_metas = rules_collection.get(include=["metadatas"])["metadatas"]
    all_sources = list({m.get("source", "") for m in all_metas})

    disabled: list[str] = _json.loads(db_get_setting("disabled_sources", "[]"))
    is_finra = db_get_setting("is_finra_regulated", "true") == "true"

    # When FINRA mode is off, also disable sources tagged as FINRA
    if not is_finra:
        finra_srcs = [
            s for s in all_sources
            if "communications" in s.lower() or "finra" in s.lower()
        ]
        disabled = list(set(disabled) | set(finra_srcs))

    active = [s for s in all_sources if s not in disabled]
    if len(active) == len(all_sources):
        return None  # no filter needed
    return active


def retrieve_rule_context(email_text: str) -> str:
    """
    Multi-query retrieval: runs the email text AND a fixed compliance-expansion query,
    merges and deduplicates, and filters by only the currently active rule sets.
    """
    if rules_collection.count() == 0:
        return "No rule sets have been ingested yet. Please add PDFs in Settings → Rules."

    active = _active_sources()
    if active is not None and len(active) == 0:
        return "No rule sets are currently enabled. Enable at least one rule set in Settings → Rules."

    # Build where clause for ChromaDB
    if active is None:
        where = None
    elif len(active) == 1:
        where = {"source": active[0]}
    else:
        where = {"source": {"$in": active}}

    n = min(TOP_K, rules_collection.count())
    query_kwargs = dict(
        query_texts=[email_text, COMPLIANCE_EXPANSION_QUERY],
        n_results=n,
        include=["documents", "metadatas", "distances"],
    )
    if where:
        query_kwargs["where"] = where

    results = rules_collection.query(**query_kwargs)

    # Merge, dedup by document content, keep best (lowest distance) per doc
    seen: dict[str, tuple[str, float]] = {}
    for query_idx in range(len(results["documents"])):
        for doc, meta, dist in zip(
            results["documents"][query_idx],
            results["metadatas"][query_idx],
            results["distances"][query_idx],
        ):
            key = doc.strip()
            source = meta.get("source", "Unknown")
            if key not in seen or dist < seen[key][1]:
                seen[key] = (source, dist)

    ordered = sorted(seen.items(), key=lambda x: x[1][1])[: TOP_K * 2]

    lines = ["=== RETRIEVED RULE EXCERPTS (semantic search) ==="]
    for doc_text, (source, dist) in ordered:
        relevance = 1 - dist
        lines.append(f"\n[Source: {source} | Relevance: {relevance:.2f}]\n{doc_text}")

    return "\n".join(lines)


# ── FastAPI app ───────────────────────────────────────────────────────────────

app = FastAPI(title="FINRA Compliance Sentinel API", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

anthropic_client = anthropic.Anthropic(api_key=os.getenv("ANTHROPIC_API_KEY"))


@app.on_event("startup")
def startup_ingest():
    stats = load_pdfs_from_disk(force=False)
    print(
        f"[FINRA Sentinel] Startup complete — "
        f"{stats['rule_chunks']} rule chunks indexed "
        f"({len(stats['files_ingested'])} new files ingested)."
    )
    if IMAP_USER and IMAP_PASSWORD:
        t = threading.Thread(target=_imap_poll_loop, daemon=True)
        t.start()
        print(f"[FINRA] IMAP polling started (every {POLL_INTERVAL}s) → {IMAP_USER}")
    else:
        print("[FINRA] IMAP not configured — email polling disabled (set IMAP_USER + IMAP_PASSWORD in .env)")


# ── Health ────────────────────────────────────────────────────────────────────

@app.get("/health")
def health():
    return {
        "status": "ok",
        "rule_chunks": rules_collection.count(),
    }


# ── Compliance check ──────────────────────────────────────────────────────────

class CheckRequest(BaseModel):
    email_text: str
    chat_history: Optional[list] = []


@app.post("/check")
async def check_compliance(req: CheckRequest):
    """
    Main compliance endpoint.

    1. Retrieve top-K relevant rule excerpts from ChromaDB via semantic search.
    2. Inject excerpts + email into Claude's prompt.
    3. Return structured verdict: COMPLIANT / VIOLATIONS FOUND + details.
    """
    if not req.email_text.strip():
        raise HTTPException(400, "email_text cannot be empty")

    rule_ctx = retrieve_rule_context(req.email_text)

    messages = [
        {"role": m["role"], "content": m["content"]}
        for m in (req.chat_history or [])
    ]

    messages.append({
        "role": "user",
        "content": (
            f"RETRIEVED RULE EXCERPTS:\n{rule_ctx}\n\n"
            f"EMAIL TEXT TO EVALUATE:\n{req.email_text}"
        ),
    })

    response = anthropic_client.messages.create(
        model=ANTHROPIC_MODEL,
        max_tokens=2500,
        system=SYSTEM_PROMPT,
        messages=messages,
    )

    answer = response.content[0].text
    verdict = "VIOLATIONS FOUND" if "VIOLATIONS FOUND" in answer.upper() else "COMPLIANT"

    return {
        "answer": answer,
        "verdict": verdict,
        "rule_chunks_searched": rules_collection.count(),
        "top_k_retrieved": TOP_K,
    }


REPHRASE_SYSTEM_PROMPT = """You are FINRA Compliance Sentinel — an expert FINRA compliance analyst \
and financial communications editor.

Your job is to rewrite a non-compliant financial communication so that it fully complies with \
FINRA rules, while preserving the original intent, tone, and business purpose as much as possible.

════════════════════════════════════════════════════════
GUIDELINES
════════════════════════════════════════════════════════
• Fix every identified violation — remove or reword any language that violates the retrieved rules.
• Keep the structure, purpose, and key message of the original email intact.
• Do not add new claims or promises that weren't in the original.
• Replace prohibited language with balanced, fair, and accurate alternatives:
  - Remove guarantees → use "historically", "may", "potential", "past performance"
  - Remove superlatives and hype → use factual, measured language
  - Remove urgency pressure tactics → let the reader decide on their own timeline
  - Remove risk-minimizing language → include appropriate risk disclosures
• The output must read naturally — it should sound like a real, professional email, not a legal disclaimer.

════════════════════════════════════════════════════════
OUTPUT FORMAT
════════════════════════════════════════════════════════
Output ONLY the full rewritten email text, ready to send.
Do not include any explanation, preamble, commentary, or violation list.
Do not include labels like "Subject:" unless the original had them — just preserve the original structure.
Start directly with the rewritten email."""


class RephraseRequest(BaseModel):
    email_text: str
    violations_context: Optional[str] = None  # the compliance analysis text, for context


@app.post("/rephrase")
async def rephrase_email(req: RephraseRequest):
    """
    Rewrite a non-compliant email to be FINRA-compliant.

    1. Retrieve relevant rule excerpts (same as /check).
    2. Include the violations analysis as context so Claude knows exactly what to fix.
    3. Return only the rewritten email text.
    """
    if not req.email_text.strip():
        raise HTTPException(400, "email_text cannot be empty")

    rule_ctx = retrieve_rule_context(req.email_text)

    user_content = (
        f"RETRIEVED RULE EXCERPTS:\n{rule_ctx}\n\n"
        f"ORIGINAL EMAIL:\n{req.email_text}"
    )
    if req.violations_context:
        user_content += (
            f"\n\nCOMPLIANCE ANALYSIS (violations to fix):\n{req.violations_context}"
        )

    response = anthropic_client.messages.create(
        model=ANTHROPIC_MODEL,
        max_tokens=2000,
        system=REPHRASE_SYSTEM_PROMPT,
        messages=[{"role": "user", "content": user_content}],
    )

    return {"rewritten_email": response.content[0].text.strip()}


# ── Manual PDF ingest ─────────────────────────────────────────────────────────

@app.post("/ingest/pdf")
async def ingest_pdf(file: UploadFile = File(...)):
    """Upload a PDF and ingest it into the rules vector store."""
    if not file.filename.lower().endswith(".pdf"):
        raise HTTPException(400, "Only PDF files accepted")
    content = await file.read()
    if not extract_pdf_text(content).strip():
        raise HTTPException(422, "Could not extract text from PDF")
    chunks = _ingest_pdf_bytes(content, file.filename)
    return {
        "message": f"Ingested '{file.filename}'",
        "chunks_stored": chunks,
        "total_indexed": rules_collection.count(),
    }


# ── Reload / Reset ────────────────────────────────────────────────────────────

@app.post("/reload")
def reload():
    """Incremental reload — picks up new PDFs in data/ without re-ingesting existing ones."""
    stats = load_pdfs_from_disk(force=False)
    return {"message": "Reload complete.", **stats}


@app.delete("/reset")
def reset():
    """Full wipe and re-ingest all PDFs from data/."""
    stats = load_pdfs_from_disk(force=True)
    return {"message": "Reset and reloaded.", **stats}


# ── Ticket endpoints ──────────────────────────────────────────────────────────

class TicketCreate(BaseModel):
    from_email: str
    from_name: Optional[str] = ""
    subject: str
    body: str


class TicketUpdate(BaseModel):
    status: Optional[str] = None
    reviewer_notes: Optional[str] = None
    suggested_rewrite: Optional[str] = None


class ReplyRequest(BaseModel):
    reply_text: str


@app.get("/tickets")
def list_tickets(status: str = None):
    """List all tickets, optionally filtered by status."""
    return {"tickets": db_list_tickets(status)}


@app.post("/tickets")
def create_ticket(req: TicketCreate, background_tasks=None):
    """Manually create a ticket and kick off background compliance scan."""
    from fastapi import BackgroundTasks
    ticket_id = db_create_ticket(
        req.from_email, req.from_name or "", req.subject, req.body
    )
    threading.Thread(target=scan_ticket, args=(ticket_id,), daemon=True).start()
    return {"ticket": db_get_ticket(ticket_id)}


@app.get("/tickets/{ticket_id}")
def get_ticket(ticket_id: int):
    ticket = db_get_ticket(ticket_id)
    if not ticket:
        raise HTTPException(404, "Ticket not found")
    return {"ticket": ticket}


@app.patch("/tickets/{ticket_id}")
def update_ticket(ticket_id: int, req: TicketUpdate):
    if not db_get_ticket(ticket_id):
        raise HTTPException(404, "Ticket not found")
    updates = {k: v for k, v in req.model_dump().items() if v is not None}
    if req.status in ("approved", "changes_requested", "rejected"):
        updates["resolved_at"] = datetime.now(timezone.utc).isoformat()
    ticket = db_update_ticket(ticket_id, **updates)
    return {"ticket": ticket}


@app.delete("/tickets/{ticket_id}")
def delete_ticket(ticket_id: int):
    """Soft-delete: moves ticket to the Deleted folder (status='deleted')."""
    if not db_get_ticket(ticket_id):
        raise HTTPException(404, "Ticket not found")
    db_update_ticket(ticket_id, status="deleted")
    return {"message": f"Ticket {ticket_id} moved to deleted"}


@app.post("/tickets/{ticket_id}/restore")
def restore_ticket(ticket_id: int):
    """Restore a soft-deleted ticket back to pending."""
    ticket = db_get_ticket(ticket_id)
    if not ticket:
        raise HTTPException(404, "Ticket not found")
    if ticket["status"] != "deleted":
        raise HTTPException(400, "Ticket is not deleted")
    db_update_ticket(ticket_id, status="pending")
    return {"message": f"Ticket {ticket_id} restored"}


@app.post("/tickets/{ticket_id}/extract-violations")
def extract_violations_endpoint(ticket_id: int):
    """
    Re-run a full combined scan for tickets missing violations_json.
    Clears the previous verdict so scan_ticket (single-call) runs fresh.
    """
    ticket = db_get_ticket(ticket_id)
    if not ticket:
        raise HTTPException(404, "Ticket not found")

    # Reset verdict so scan_ticket will re-run the combined call
    db_update_ticket(ticket_id, compliance_verdict=None, compliance_analysis=None, violations_json=None)
    threading.Thread(target=scan_ticket, args=(ticket_id,), daemon=True).start()
    return {"message": "Full re-scan started (violations will match analysis)", "ticket_id": ticket_id}


@app.post("/tickets/{ticket_id}/analyze")
def analyze_ticket_endpoint(ticket_id: int):
    """Trigger (or re-trigger) compliance scan for a ticket."""
    ticket = db_get_ticket(ticket_id)
    if not ticket:
        raise HTTPException(404, "Ticket not found")
    # Clear previous results so scan_ticket will re-run (including violations_json)
    db_update_ticket(ticket_id, compliance_verdict=None, compliance_analysis=None, violations_json=None)
    threading.Thread(target=scan_ticket, args=(ticket_id,), daemon=True).start()
    return {"message": "Compliance scan started", "ticket_id": ticket_id}


@app.post("/tickets/{ticket_id}/rephrase")
def rephrase_ticket_endpoint(ticket_id: int):
    """Generate a compliant rewrite for a ticket's email body."""
    ticket = db_get_ticket(ticket_id)
    if not ticket:
        raise HTTPException(404, "Ticket not found")

    rule_ctx = retrieve_rule_context(ticket["body"])
    user_content = (
        f"RETRIEVED RULE EXCERPTS:\n{rule_ctx}\n\n"
        f"ORIGINAL EMAIL:\n{ticket['body']}"
    )
    if ticket.get("compliance_analysis"):
        user_content += f"\n\nCOMPLIANCE ANALYSIS (violations to fix):\n{ticket['compliance_analysis']}"

    response = anthropic_client.messages.create(
        model=ANTHROPIC_MODEL,
        max_tokens=2000,
        system=REPHRASE_SYSTEM_PROMPT,
        messages=[{"role": "user", "content": user_content}],
    )
    rewrite = response.content[0].text.strip()
    db_update_ticket(ticket_id, suggested_rewrite=rewrite)
    return {"rewritten_email": rewrite}


@app.post("/tickets/{ticket_id}/reply")
def reply_to_ticket(ticket_id: int, req: ReplyRequest):
    """
    Send a compliance review reply email back to the submitter via SMTP,
    then mark the ticket as replied.
    """
    ticket = db_get_ticket(ticket_id)
    if not ticket:
        raise HTTPException(404, "Ticket not found")

    original_subject = ticket.get("subject") or "(no subject)"
    to_email = ticket.get("from_email", "")
    if not to_email:
        raise HTTPException(400, "Ticket has no sender email address")

    reply_subject = f"[Compliance Review] Re: {original_subject}"
    sent = send_reply(to_email, reply_subject, req.reply_text)

    if sent:
        db_update_ticket(ticket_id, replied_at=datetime.now(timezone.utc).isoformat())
        return {"message": f"Reply sent to {to_email}"}
    else:
        raise HTTPException(503, "SMTP not configured or send failed — check SMTP_USER and SMTP_PASSWORD in .env")


@app.post("/email/poll")
def manual_poll():
    """Manually trigger an IMAP poll (useful if auto-polling is slow or disabled)."""
    if not (IMAP_USER and IMAP_PASSWORD):
        raise HTTPException(503, "IMAP not configured — set IMAP_USER and IMAP_PASSWORD in .env")
    try:
        n = _poll_imap_once()
        return {"message": f"Poll complete — {n} new email(s) imported"}
    except Exception as exc:
        raise HTTPException(500, f"IMAP error: {exc}")


@app.get("/email/status")
def email_status():
    """Return whether IMAP and SMTP are configured."""
    return {
        "imap_configured": bool(IMAP_USER and IMAP_PASSWORD),
        "smtp_configured": bool(SMTP_USER and SMTP_PASSWORD),
        "imap_user": IMAP_USER or None,
        "poll_interval_seconds": POLL_INTERVAL,
    }


# ── Settings endpoints ────────────────────────────────────────────────────────

@app.get("/settings")
def get_settings():
    return db_get_all_settings()


@app.post("/settings")
def update_settings(payload: dict):
    import json as _json
    for key, value in payload.items():
        db_set_setting(key, _json.dumps(value) if isinstance(value, (list, dict, bool)) else str(value))
    return {"message": "Settings updated"}


# ── Rules endpoints ───────────────────────────────────────────────────────────

@app.get("/rules")
def list_rule_sets():
    """List all ingested rule sets (PDFs) with enabled/disabled state."""
    import json as _json

    if rules_collection.count() == 0:
        return {"rules": []}

    all_metas = rules_collection.get(include=["metadatas"])["metadatas"]
    source_counts: dict[str, int] = {}
    for m in all_metas:
        src = m.get("source", "Unknown")
        source_counts[src] = source_counts.get(src, 0) + 1

    disabled: list[str] = _json.loads(db_get_setting("disabled_sources", "[]"))
    is_finra = db_get_setting("is_finra_regulated", "true") == "true"
    finra_off_disabled = []
    if not is_finra:
        finra_off_disabled = [
            s for s in source_counts
            if "communications" in s.lower() or "finra" in s.lower()
        ]

    rules = []
    for src, chunks in sorted(source_counts.items()):
        is_finra_src = "communications" in src.lower() or "finra" in src.lower()
        explicitly_disabled = src in disabled
        finra_toggled_off = src in finra_off_disabled
        rules.append({
            "source": src,
            "chunks": chunks,
            "enabled": not explicitly_disabled and not finra_toggled_off,
            "is_finra_source": is_finra_src,
            "disabled_by_finra_toggle": finra_toggled_off and not explicitly_disabled,
        })

    return {"rules": rules}


@app.delete("/rules/{source:path}")
def delete_rule_set(source: str):
    """Delete all chunks for a rule set from ChromaDB."""
    existing = rules_collection.get(where={"source": source}, include=["metadatas"])
    if not existing["ids"]:
        raise HTTPException(404, f"Rule set '{source}' not found")
    rules_collection.delete(ids=existing["ids"])
    # Also remove from disabled_sources if present
    import json as _json
    disabled = _json.loads(db_get_setting("disabled_sources", "[]"))
    if source in disabled:
        disabled.remove(source)
        db_set_setting("disabled_sources", _json.dumps(disabled))
    return {"message": f"Deleted {len(existing['ids'])} chunks from '{source}'"}
