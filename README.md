# Compliance Sentinel

An AI-powered compliance review system for financial firms. Automatically scans marketing emails against regulatory rule sets, highlights specific violations inline, and manages the full review workflow from submission through approval or rejection.

![Dark mode screenshot placeholder](https://placehold.co/900x500/0d1524/60a5fa?text=Compliance+Sentinel)

---

## Features

- **AI Compliance Scanning** — Emails are checked against your rule PDFs using RAG (Retrieval-Augmented Generation). Claude only flags violations it can cite with an exact rule excerpt — no hallucinated rule references.
- **Inline Violation Highlighting** — Problematic text is highlighted directly in the email. Hover for a tooltip summary, click to open a detailed side panel with the rule citation, explanation, and a suggested replacement.
- **One-Click Fixes** — Replace flagged phrases with AI-suggested alternatives, or type your own correction and apply it. Send the corrected version back to the submitter with one click.
- **Ticket Queue** — A Freshdesk-style review queue with Queue / History / Deleted views. Incoming emails become tickets automatically via IMAP polling.
- **Action Workflow** — Approve, Request Changes, or Reject tickets. Each action pre-fills a reply email with the verdict, violation summary, and corrected version (if applicable), which you can edit before sending.
- **Multi-Rule-Set Support** — Upload any number of rule PDFs. Toggle individual rule sets on/off per compliance check. The FINRA toggle disables all FINRA sources at once for non-FINRA-regulated firms.
- **State Jurisdiction Selector** — Select which US states' regulations apply to your organization.
- **Dark / Light Mode** — Full theme toggle, preference saved across sessions.
- **Soft Delete** — Deleted tickets are moved to a Deleted folder and can be restored at any time.

---

## How the RAG Works

Every compliance check runs a **dual-query semantic search** against ChromaDB:

1. **Email query** — finds rule excerpts semantically similar to the email text
2. **Expansion query** — always retrieves core prohibition rules (exaggerated claims, guaranteed returns, prohibited forecasts, etc.) regardless of email length

Results are merged, deduplicated, and the top 20 most relevant excerpts are injected into Claude's prompt. Claude then produces a **single response** containing both the human-readable analysis and a structured JSON violations array — separated by a `---VIOLATIONS_JSON---` marker — guaranteeing that the highlights always match what the analysis says.

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | React + Vite |
| Backend | FastAPI + Python |
| Vector DB | ChromaDB (local, persistent) |
| Embeddings | `all-MiniLM-L6-v2` (sentence-transformers) |
| LLM | Anthropic Claude (`claude-opus-4-5`) |
| Database | SQLite |
| Email | IMAP (receive) + SMTP (send) |

---

## Getting Started

### Prerequisites

- Python 3.11
- Node.js 18+
- An [Anthropic API key](https://console.anthropic.com/)

### Setup

**1. Clone the repo**
```bash
git clone https://github.com/jcthatsme216/compliance-checker.git
cd compliance-checker
```

**2. Create the backend virtual environment**
```bash
cd backend
python3.11 -m venv venv
venv/bin/pip install -r requirements.txt
cd ..
```

**3. Add your API key**
```bash
cp backend/.env.example backend/.env
# Edit backend/.env and add your ANTHROPIC_API_KEY
```

**4. Install frontend dependencies**
```bash
cd frontend
npm install
cd ..
```

**5. Run**
```bash
./start.sh
```

The app opens automatically at `http://localhost:5173`. The backend runs on port 8000. Rule PDFs in `data/` are ingested into ChromaDB on first startup.

---

## Configuration

All configuration lives in `backend/.env`:

```env
# Required
ANTHROPIC_API_KEY=sk-ant-...

# Optional: email integration
IMAP_HOST=imap.gmail.com
IMAP_PORT=993
IMAP_USER=your@email.com
IMAP_PASSWORD=your-app-password

SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=your@email.com
SMTP_PASSWORD=your-app-password

POLL_INTERVAL_SECONDS=60
```

Email integration is optional — the system works fully in manual mode without it.

---

## Adding Your Own Rules

Drop any PDF into the `data/` folder and restart, or use the **Settings → Rules → Upload Rule PDF** button in the UI. Each PDF is chunked, embedded, and stored in ChromaDB. You can enable/disable individual rule sets without deleting them.

---

## Project Structure

```
compliance-checker/
├── backend/
│   ├── main.py          — FastAPI app, RAG pipeline, ticket system, email
│   ├── requirements.txt
│   └── .env             — credentials (not committed)
├── frontend/
│   └── src/
│       └── App.jsx      — React UI
├── data/
│   └── *.pdf            — Rule PDFs (auto-ingested at startup)
├── start.sh             — One-command startup
└── ARCHITECTURE.md      — Detailed architecture and design decisions
```

---

## Cost

Each compliance scan uses one call to `claude-opus-4-5` (~$0.10 per email). There is no second extraction call — the combined single-call design keeps cost at one Opus call per ticket. See [ARCHITECTURE.md](./ARCHITECTURE.md) for a full cost breakdown.

---

## License

MIT
