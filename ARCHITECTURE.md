# Compliance Sentinel — Architecture & Design

## Overview

Compliance Sentinel is a full-stack AI compliance review system built for financial firms. It automatically scans marketing emails against regulatory rule sets, surfaces specific violations with inline highlighting, and manages the review workflow from submission through approval or rejection. The entire system runs locally — no cloud infrastructure required beyond the Anthropic API.

---

## How the RAG Works

RAG stands for Retrieval-Augmented Generation. The core idea is that instead of relying on Claude's baked-in knowledge of FINRA rules (which may be outdated, incomplete, or hallucinated), every compliance check retrieves the exact relevant rule text at query time and injects it directly into Claude's context window.

### Ingestion Pipeline (runs at startup)

```
PDF files in data/
  → extract raw text (pypdf)
  → split into 1,000-character chunks with 150-character overlap
  → embed each chunk with all-MiniLM-L6-v2 (sentence-transformers)
  → store vectors + metadata in ChromaDB (persistent on disk)
```

Chunks overlap so that rule text spanning a boundary is never split in half. The embedding model maps each chunk to a 384-dimensional vector representing its semantic meaning.

### Retrieval Pipeline (every compliance check)

```
Email text
  → two parallel semantic searches against ChromaDB:
      Query 1: the email text itself
      Query 2: a fixed "compliance expansion" query
              ("exaggerated claims, guaranteed returns, prohibited forecasts, ...")
  → results merged, deduplicated, sorted by cosine similarity
  → top 20 most relevant rule excerpts injected into Claude's prompt
```

The dual-query approach solves a real problem: short or vague emails (e.g. "I'll make you a millionaire overnight") produce poor semantic matches against dense regulatory text. The fixed expansion query always retrieves the core prohibition rules regardless of email length or specificity.

### Why this matters

Claude is explicitly instructed: **only flag a violation if you can cite a specific excerpt from the retrieved context**. If the retrieved chunks don't cover a particular concern, the system returns COMPLIANT for that concern rather than fabricating a rule citation. This eliminates false positives from hallucinated rule references — a critical requirement for any compliance tool.

---

## System Architecture

```
┌─────────────────────────────────────────────────────────────┐
│  Frontend (React + Vite, port 5173)                          │
│  ┌──────────┐  ┌───────────┐  ┌──────────────────────────┐  │
│  │  Queue   │  │  History  │  │   Settings               │  │
│  │ sidebar  │  │  sidebar  │  │   General | Rules         │  │
│  └──────────┘  └───────────┘  └──────────────────────────┘  │
│        │                                                      │
│  ┌─────────────────────────────────────────────────────┐     │
│  │  Ticket Detail Panel                                │     │
│  │  · Highlighted email body                           │     │
│  │  · Violation side panel (click to open)             │     │
│  │  · Hover tooltips                                   │     │
│  │  · Reply draft editor                               │     │
│  │  · Approve / Request Changes / Reject actions       │     │
│  └─────────────────────────────────────────────────────┘     │
└─────────────────────────────────────────────────────────────┘
                        │ HTTP (REST)
┌─────────────────────────────────────────────────────────────┐
│  Backend (FastAPI + uvicorn, port 8000)                      │
│                                                              │
│  ┌──────────────┐   ┌──────────────┐   ┌─────────────────┐  │
│  │  ChromaDB    │   │  SQLite DB   │   │  Anthropic API  │  │
│  │  (vectors)   │   │  (tickets,   │   │  Claude         │  │
│  │              │   │   settings)  │   │  claude-opus    │  │
│  └──────────────┘   └──────────────┘   └─────────────────┘  │
│                                                              │
│  Background threads:                                         │
│  · IMAP polling (configurable interval)                      │
│  · Compliance scan (per ticket, non-blocking)                │
└─────────────────────────────────────────────────────────────┘
                        │ IMAP / SMTP
                  Email server
```

### Data stores

| Store | What lives there |
|-------|-----------------|
| ChromaDB (`data/chroma/`) | Embedded PDF chunks with source metadata |
| SQLite (`data/tickets.db`) | Tickets, settings, all ticket metadata |

Both are file-based — no external database server needed.

---

## Single-Call Compliance + Violation Extraction

The most important design decision is that the compliance analysis and the structured violation data (used for highlighting) come from **one Claude call**, not two.

The system prompt instructs Claude to produce a response in two parts, separated by a `---VIOLATIONS_JSON---` marker:

```
VERDICT: VIOLATIONS FOUND

---

VIOLATION #1
RULE: FINRA Rule 2210 — Communications with the Public
PROBLEMATIC LANGUAGE: "guaranteed 15% annual returns"
EXPLANATION: ...
SUGGESTION: ...

---VIOLATIONS_JSON---

[
  {
    "problematic_text": "guaranteed 15% annual returns",
    "brief": "Prohibited return guarantee",
    "rule": "FINRA Rule 2210",
    "explanation": "...",
    "suggestion": "..."
  }
]
```

The backend splits on the marker, stores both parts, and validates the JSON. Because they are structurally linked in one response — Claude writes the human-readable violation and immediately echoes it into the JSON — the highlights are **guaranteed to match** what the analysis says. An earlier two-call design (analysis → separate extraction → JSON) caused consistent mismatches and was replaced entirely.

---

## Features

### Inline Violation Highlighting

When a ticket is opened, the email body renders with problematic text highlighted in amber. The highlighting is driven purely by exact string matching: `problematic_text` from the violations JSON must be a verbatim substring of the email, so the highlight always lands on the precise words Claude flagged.

- **Hover** over a highlight → floating tooltip with a 5–8 word summary of the issue
- **Click** a highlight → side panel slides in from the right with the full rule citation, detailed explanation, and a suggested replacement phrase
- **Replace with suggestion** → one click substitutes the problematic phrase in the displayed email
- **Manual edit** → type your own replacement in a text area and apply it
- **Use corrected version in reply** → once edits are made, injects the corrected email into the reply draft

### Freshdesk-Style Ticket Queue

The UI is modelled on a support ticket system:

- **Queue tab** — active tickets (Pending, In Review). New emails arrive here via IMAP polling or manual creation.
- **History tab** — resolved tickets (Approved, Changes Requested, Rejected) for audit trail.
- **Deleted tab** — soft-deleted tickets. Nothing is permanently destroyed; deleted tickets can be restored to Pending at any time.

Opening a ticket in the Queue automatically sets its status to In Review.

### Action Modal with Pre-filled Replies

The Approve / Request Changes / Reject buttons each open a confirmation modal with a pre-drafted reply email. The reply is automatically populated with:
- The verdict and list of violations (rule name + suggested fix per violation)
- The SUMMARY paragraph from the compliance analysis
- The corrected email version if one was generated

The compliance officer can edit the reply before sending. Two options: "Send & Update Status" (sends via SMTP and updates the ticket) or "Update Status Only" (updates without emailing).

### Multi-Rule-Set Support with Settings

The Settings page (⚙ in the top bar) lets compliance officers configure which rule sets are active:

- **FINRA toggle** — master switch for FINRA-regulated organizations. Turning it off removes all FINRA-tagged sources from retrieval without deleting them.
- **Rules tab** — lists every ingested PDF with chunk count. Individual sources can be enabled/disabled or permanently deleted. New PDFs can be uploaded directly from the browser.
- Rule filtering is applied at query time in ChromaDB via source metadata filtering — disabled sources never enter the retrieval results.

### Smart Retrieval for Short Emails

A dual-query retrieval strategy runs on every compliance check:
1. The email text itself (catches domain-specific terminology)
2. A fixed "compliance red flags" expansion query (catches core prohibition rules regardless of email brevity)

Results are merged and deduplicated by content, sorted by cosine similarity, and capped at 20 chunks. This prevents short, vague emails from slipping through due to poor semantic match scores.

### Re-scan with Synchronized Results

A Re-scan button on every ticket clears the existing analysis and violations, then triggers a fresh combined scan. This is important when rule sets change (new PDF uploaded, source toggled) — the re-scan will use the currently active rule sets and produce a fresh, internally consistent analysis + highlights pair.

### Email Integration

IMAP and SMTP credentials in `backend/.env` enable:
- Automatic polling of a configured inbox on a set interval (default 60s)
- Newly received emails become tickets immediately
- Reply emails are sent directly from the compliance officer's review interface

All email credentials are optional — the system works fully in manual mode without them.

### Soft Delete

Deleting a ticket sets its status to `deleted` in SQLite. No data is ever permanently lost. The Deleted tab provides a full Restore path back to Pending.

---

## LLM Cost Profile

| Operation | Model | Typical tokens | Approx. cost |
|-----------|-------|----------------|--------------|
| Compliance scan + violation JSON | claude-opus-4-5 | ~6,000 in / ~1,500 out | ~$0.10 |
| Full email rewrite | claude-opus-4-5 | ~4,000 in / ~800 out | ~$0.07 |

The main scan uses claude-opus-4-5 because accuracy is critical — a cheaper model risks missing violations or generating poor JSON. There is no second extraction call; the combined single-call design keeps cost at one Opus call per ticket.

---

## Key Files

```
rag-finra/
├── backend/
│   ├── main.py          — FastAPI app, RAG pipeline, ticket system, email integration
│   ├── requirements.txt — Python dependencies (pinned for stability)
│   └── .env             — API key and email credentials (not committed)
├── frontend/
│   └── src/
│       └── App.jsx      — Entire React UI (single-file for simplicity)
├── data/
│   ├── chroma/          — ChromaDB vector store (auto-created)
│   ├── tickets.db       — SQLite database (auto-created)
│   └── *.pdf            — Rule PDFs (auto-ingested at startup)
└── start.sh             — One-command startup script
```

## Running the System

```bash
./start.sh
```

This kills any existing processes on ports 8000 and 5173, starts the FastAPI backend, waits for it to pass a health check, then starts the Vite frontend and opens the browser.

Logs stream to `/tmp/finra-backend.log` and `/tmp/finra-frontend.log`.
