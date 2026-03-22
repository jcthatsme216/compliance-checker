#!/bin/bash
set -e

ROOT="$(cd "$(dirname "$0")" && pwd)"

echo ""
echo "  ⚖  FINRA Compliance Sentinel"
echo "  ─────────────────────────────"

# Kill anything already using the ports
lsof -ti:8000 | xargs kill -9 2>/dev/null || true
lsof -ti:5173 | xargs kill -9 2>/dev/null || true

# ── Backend ───────────────────────────────────────────────────────────────────
echo "  Starting backend..."
cd "$ROOT/backend"
venv/bin/uvicorn main:app --port 8000 > /tmp/finra-backend.log 2>&1 &
BACKEND_PID=$!

# Wait for the backend to be ready
for i in $(seq 1 30); do
  if curl -s http://localhost:8000/health > /dev/null 2>&1; then
    break
  fi
  sleep 1
done

echo "  ✓ Backend ready  → http://localhost:8000"

# ── Frontend ──────────────────────────────────────────────────────────────────
echo "  Starting frontend..."
cd "$ROOT/frontend"
npm run dev > /tmp/finra-frontend.log 2>&1 &
FRONTEND_PID=$!
sleep 2
echo "  ✓ Frontend ready → http://localhost:5173"

echo ""
echo "  Opening browser..."
open http://localhost:5173 2>/dev/null || xdg-open http://localhost:5173 2>/dev/null || true

echo ""
echo "  Logs: tail -f /tmp/finra-backend.log"
echo "        tail -f /tmp/finra-frontend.log"
echo ""
echo "  Press Ctrl+C to stop."
echo ""

trap "echo ''; echo '  Stopping...'; kill $BACKEND_PID $FRONTEND_PID 2>/dev/null; exit 0" INT TERM

wait
