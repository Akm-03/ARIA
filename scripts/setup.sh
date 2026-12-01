#!/usr/bin/env bash
# ARIA AML Platform — WSL2 Setup Script
# Run: bash scripts/setup.sh
set -e

GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m' # No Color

ok()  { echo -e "${GREEN}✔  $*${NC}"; }
err() { echo -e "${RED}✗  $*${NC}"; exit 1; }
info(){ echo -e "${CYAN}→  $*${NC}"; }
warn(){ echo -e "${YELLOW}⚠  $*${NC}"; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

echo ""
echo -e "${CYAN}╔══════════════════════════════════════════╗${NC}"
echo -e "${CYAN}║   ARIA AML Compliance Platform — Setup   ║${NC}"
echo -e "${CYAN}╚══════════════════════════════════════════╝${NC}"
echo ""

# ── 1. Check Node >= 20 ───────────────────────────────────────────────────────
info "Checking Node.js version..."

if ! command -v node &>/dev/null; then
  err "Node.js not found. Install via: curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt install -y nodejs"
fi

NODE_MAJOR=$(node -e "process.stdout.write(String(process.versions.node.split('.')[0]))")
if [ "$NODE_MAJOR" -lt 20 ]; then
  err "Node.js >= 20 required (found v$(node -v)). Upgrade via: nvm install 20 && nvm use 20"
fi

ok "Node.js $(node -v) ✓"

# ── 2. npm install ────────────────────────────────────────────────────────────
info "Installing backend dependencies..."
cd "$PROJECT_ROOT/backend"
npm install --no-audit --no-fund 2>&1
ok "npm install complete"
cd "$PROJECT_ROOT"

# ── 3. Check .env ─────────────────────────────────────────────────────────────
if [ ! -f "$PROJECT_ROOT/.env" ]; then
  warn ".env not found."
  if [ -f "$PROJECT_ROOT/.env.example" ]; then
    cp "$PROJECT_ROOT/.env.example" "$PROJECT_ROOT/.env"
    echo ""
    echo -e "${YELLOW}  .env.example has been copied to .env.${NC}"
    echo -e "${YELLOW}  Please fill in the following secrets before continuing:${NC}"
    echo ""
    echo -e "  ${CYAN}DATABASE_URL${NC}       — PostgreSQL connection string"
    echo -e "  ${CYAN}JWT_SECRET${NC}         — Random 32+ char secret for signing JWTs"
    echo -e "  ${CYAN}HMAC_SECRET${NC}        — Random 32+ char secret for subject_ref HMACs"
    echo -e "  ${CYAN}GEMINI_API_KEY${NC}     — Google Gemini API key (for PRIYA agent)"
    echo -e "  ${CYAN}FABRIC_*${NC}           — Hyperledger Fabric connection details"
    echo ""
    echo -e "  Edit: ${CYAN}nano $PROJECT_ROOT/.env${NC}"
    echo ""
    err "Fill in .env and re-run setup."
  else
    err ".env.example not found either. Cannot create .env automatically."
  fi
else
  ok ".env found"
fi

# ── 4. Source .env ────────────────────────────────────────────────────────────
info "Loading environment variables from .env..."
set -a
# shellcheck source=/dev/null
source "$PROJECT_ROOT/.env"
set +a
ok "Environment loaded"

# ── 5. Check Postgres ─────────────────────────────────────────────────────────
info "Checking PostgreSQL connectivity..."

if [ -z "${DATABASE_URL:-}" ]; then
  err "DATABASE_URL is not set in .env"
fi

if ! command -v psql &>/dev/null; then
  err "psql not found. Install: sudo apt install -y postgresql-client"
fi

if ! psql "$DATABASE_URL" -c "SELECT 1" &>/dev/null; then
  err "Cannot connect to PostgreSQL at DATABASE_URL=$DATABASE_URL\n       Is Postgres running? Try: sudo service postgresql start"
fi

ok "PostgreSQL connection verified"

# ── 6. Fill subject refs ──────────────────────────────────────────────────────
info "Populating subject_ref HMACs (fill-subject-refs.js)..."

if [ -f "$PROJECT_ROOT/backend/scripts/fill-subject-refs.js" ]; then
  node "$PROJECT_ROOT/backend/scripts/fill-subject-refs.js"
  ok "subject_ref population complete"
else
  warn "backend/scripts/fill-subject-refs.js not found — skipping."
fi

# ── 7. Done ───────────────────────────────────────────────────────────────────
echo ""
echo -e "${GREEN}╔══════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║         Setup complete! 🎉               ║${NC}"
echo -e "${GREEN}╚══════════════════════════════════════════╝${NC}"
echo ""
echo -e "  Next step: ${CYAN}bash scripts/start.sh${NC}"
echo ""
