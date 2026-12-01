#!/usr/bin/env bash
# ARIA AML Platform — WSL2 Start Script
# Run: bash scripts/start.sh

GREEN='\033[0;32m'
CYAN='\033[0;36m'
YELLOW='\033[1;33m'
NC='\033[0m'

ok()  { echo -e "${GREEN}✔  $*${NC}"; }
info(){ echo -e "${CYAN}→  $*${NC}"; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

echo ""
echo -e "${CYAN}╔══════════════════════════════════════════╗${NC}"
echo -e "${CYAN}║   ARIA AML Compliance Platform — Start   ║${NC}"
echo -e "${CYAN}╚══════════════════════════════════════════╝${NC}"
echo ""

# ── 1. Source .env ────────────────────────────────────────────────────────────
if [ ! -f "$PROJECT_ROOT/.env" ]; then
  echo -e "${YELLOW}Warning: .env not found. Run bash scripts/setup.sh first.${NC}"
  exit 1
fi

info "Loading environment..."
set -a
# shellcheck source=/dev/null
source "$PROJECT_ROOT/.env"
set +a
ok "Environment loaded"

# Kill any previous backend instance on port 3000
pkill -9 -f "backend/src/app.js" 2>/dev/null || true
if command -v lsof &>/dev/null && lsof -ti:3000 &>/dev/null; then
  info "Stopping previous backend on port 3000..."
  lsof -ti:3000 | xargs -r kill -9 2>/dev/null || true
fi
if command -v fuser &>/dev/null; then
  fuser -k -9 3000/tcp 2>/dev/null || true
fi
sleep 1

# ── 2. Start backend ──────────────────────────────────────────────────────────
info "Starting backend (node backend/src/app.js)..."
cd "$PROJECT_ROOT"
node backend/src/app.js &
BACKEND_PID=$!
echo -e "  PID: ${CYAN}$BACKEND_PID${NC}"

# ── 3. Wait 2 seconds ─────────────────────────────────────────────────────────
info "Waiting for backend to initialize..."
sleep 2

# ── 4. Health check ───────────────────────────────────────────────────────────
info "Health check..."
HEALTH=$(curl -s http://localhost:3000/health || echo '{"error":"no response"}')
echo -e "  ${CYAN}${HEALTH}${NC}"

if echo "$HEALTH" | grep -q '"status":"ok"'; then
  ok "Health check passed"
else
  echo -e "${YELLOW}  Warning: Health check response unexpected. Backend may still be starting.${NC}"
fi

# ── 5-7. Usage instructions ───────────────────────────────────────────────────
echo ""
echo -e "${GREEN}╔══════════════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║   Backend running at http://localhost:3000           ║${NC}"
echo -e "${GREEN}╚══════════════════════════════════════════════════════╝${NC}"
echo ""
echo -e "  ${CYAN}Frontend:${NC}  Open ${YELLOW}aria/frontend/index.html${NC} in your browser"
echo -e "            (or run Live Server in VS Code)"
echo ""
echo -e "  ${CYAN}Replayer:${NC}  node backend/scripts/replayer.js --dry-run"
echo ""
echo -e "  ${CYAN}Demo:${NC}      bash demo/demo.sh"
echo ""
echo -e "  ${CYAN}Stop:${NC}      kill $BACKEND_PID"
echo ""
