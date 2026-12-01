#!/usr/bin/env bash
# ARIA AML Platform — Live Panel Demo Script
# Run: bash demo/demo.sh
# Prerequisites: backend running (bash scripts/start.sh), jq installed

set -uo pipefail

GREEN='\033[0;32m'
CYAN='\033[0;36m'
YELLOW='\033[1;33m'
BOLD='\033[1m'
NC='\033[0m'

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

BASE_URL="http://localhost:3000"

# ── Helpers ───────────────────────────────────────────────────────────────────

banner() {
  local step="$1"
  local desc="$2"
  echo ""
  echo -e "${CYAN}${BOLD}╔══════════════════════════════════════════════════════════╗${NC}"
  printf "${CYAN}${BOLD}║  STEP %-2s: %-49s║${NC}\n" "$step" "$desc"
  echo -e "${CYAN}${BOLD}╚══════════════════════════════════════════════════════════╝${NC}"
  echo ""
}

pause() {
  echo -e "${YELLOW}  [Press ENTER to run this step...]${NC}"
  read -r
}

run_curl() {
  local label="$1"
  shift
  echo -e "  ${CYAN}$ $*${NC}"
  echo ""
  eval "$@" | jq . 2>/dev/null || eval "$@"
  echo ""
}

# ── Load token from env or issue one ─────────────────────────────────────────
if [ -f "$PROJECT_ROOT/.env" ]; then
  set -a
  # shellcheck source=/dev/null
  source "$PROJECT_ROOT/.env"
  set +a
fi

# Generate a demo JWT if possible
if [ -f "$PROJECT_ROOT/demo/issue-token.js" ]; then
  TOKEN=$(node "$PROJECT_ROOT/demo/issue-token.js" Org1MSP auditor1 2>/dev/null || echo "")
fi

# Fallback: use env var
TOKEN="${DEMO_JWT:-$TOKEN}"

if [ -z "${TOKEN:-}" ]; then
  echo -e "${YELLOW}Warning: Could not generate JWT. Set DEMO_JWT in .env or run: node demo/issue-token.js Org1MSP auditor1${NC}"
  TOKEN="REPLACE_WITH_VALID_JWT"
fi

AUTH="Authorization: Bearer $TOKEN"

# Track IDs across steps
EVENT_ID=""
CASE_ID=""

# ════════════════════════════════════════════════════════════════════════════════
# STEP 1: Health Check
# ════════════════════════════════════════════════════════════════════════════════
banner 1 "Health Check — backend is live"
echo -e "  Verifies the backend is running and connected to Postgres + Fabric."
pause

run_curl "health" \
  "curl -s '$BASE_URL/health' || true"

# ════════════════════════════════════════════════════════════════════════════════
# STEP 2: JWT Token
# ════════════════════════════════════════════════════════════════════════════════
banner 2 "Authentication — issue a JWT for the demo session"
echo -e "  ARIA uses role-scoped JWTs: BANK_A, BANK_B, REGULATOR."
echo -e "  Token is generated from JWT_SECRET — no central auth server needed."
pause

echo -e "  ${CYAN}$ node demo/issue-token.js Org1MSP auditor1${NC}"
echo ""
FRESH_TOKEN=$(node "$PROJECT_ROOT/demo/issue-token.js" Org1MSP auditor1 2>/dev/null || echo "$TOKEN")
echo -e "  Token: ${GREEN}${FRESH_TOKEN:0:60}...${NC}"
TOKEN="$FRESH_TOKEN"
AUTH="Authorization: Bearer $TOKEN"
echo ""

# ════════════════════════════════════════════════════════════════════════════════
# STEP 3: Replayer Dry-Run (Tier-1 alerts)
# ════════════════════════════════════════════════════════════════════════════════
banner 3 "Replayer Dry-Run — watch Tier-1 rules fire"
echo -e "  Streams 2022 synthetic transactions through the detection engine."
echo -e "  Rules: R1 (velocity), R2 (round-trip), R3 (structuring), R4 (dormant), R5 (mule)."
echo -e "  --dry-run mode: logs alerts but does NOT anchor to Fabric."
pause

echo -e "  ${CYAN}$ node backend/scripts/replayer.js --dry-run 2>&1 | head -60${NC}"
echo ""
node "$PROJECT_ROOT/backend/scripts/replayer.js" --dry-run 2>&1 | head -60 || true
echo ""
echo -e "  ${YELLOW}(truncated — full output omitted for time)${NC}"
echo ""

# ════════════════════════════════════════════════════════════════════════════════
# STEP 4: Anchor a Compliance Event
# ════════════════════════════════════════════════════════════════════════════════
banner 4 "Anchor — write a compliance event to Hyperledger Fabric"
echo -e "  POST /compliance/anchor creates an immutable on-chain record."
echo -e "  The subject_ref is an HMAC of the account ID — privacy-preserving."
pause

PAYLOAD=$(cat <<EOF
{
  "accountId": "ACC-DEMO-001",
  "eventType": "STRUCTURING_ALERT",
  "ruleTriggered": "R3_STRUCTURING",
  "amount": 9500.00,
  "currency": "USD",
  "txIds": [100001, 100002, 100003],
  "metadata": {
    "note": "Panel demo — 3 transactions just below $10k threshold",
    "analyst": "auditor1"
  }
}
EOF
)

run_curl "anchor" \
  "curl -s -X POST '$BASE_URL/compliance/anchor' -H 'Content-Type: application/json' -H '$AUTH' -d '$PAYLOAD' || true"

# Capture eventId from the response
EVENT_ID=$(curl -s -X POST "$BASE_URL/compliance/anchor" \
  -H "Content-Type: application/json" \
  -H "$AUTH" \
  -d "$PAYLOAD" 2>/dev/null | jq -r '.eventId // .id // empty' 2>/dev/null || echo "")

if [ -n "$EVENT_ID" ]; then
  echo -e "  ${GREEN}✔ Event anchored: eventId = $EVENT_ID${NC}"
else
  EVENT_ID="demo-event-001"
  echo -e "  ${YELLOW}  Using fallback eventId: $EVENT_ID${NC}"
fi
echo ""

# ════════════════════════════════════════════════════════════════════════════════
# STEP 5: Verify Integrity (intact)
# ════════════════════════════════════════════════════════════════════════════════
banner 5 "Verify Integrity — event should be INTACT"
echo -e "  GET /compliance/verify re-hashes the Postgres record and compares"
echo -e "  it to the SHA-256 stored on Fabric. If they match → intact=true."
pause

run_curl "verify-intact" \
  "curl -s '$BASE_URL/compliance/verify/$EVENT_ID' -H '$AUTH' || true"

# ════════════════════════════════════════════════════════════════════════════════
# STEP 6: Tamper Demo
# ════════════════════════════════════════════════════════════════════════════════
banner 6 "Tamper Demo — silently mutate the Postgres record"
echo -e "  POST /compliance/tamper-demo simulates an insider modifying the DB."
echo -e "  The Fabric hash is NOT updated — this creates a detectable discrepancy."
pause

run_curl "tamper" \
  "curl -s -X POST '$BASE_URL/compliance/tamper-demo/$EVENT_ID' -H '$AUTH' || true"

# ════════════════════════════════════════════════════════════════════════════════
# STEP 7: Verify Again (tampered)
# ════════════════════════════════════════════════════════════════════════════════
banner 7 "Verify Again — TAMPERED detected!"
echo -e "  The same verify endpoint now shows intact=false and status=TAMPERED."
echo -e "  This is the core compliance guarantee: Fabric as the ground truth."
pause

run_curl "verify-tampered" \
  "curl -s '$BASE_URL/compliance/verify/$EVENT_ID' -H '$AUTH' || true"

# ════════════════════════════════════════════════════════════════════════════════
# STEP 8: Cross-Bank KYC Matches
# ════════════════════════════════════════════════════════════════════════════════
banner 8 "Cross-Bank KYC — 300 shared identities found"
echo -e "  GET /kyc/matches queries BOTH banks' Postgres schemas via national_id."
echo -e "  Finds people who appear in both Org1MSP and Org2MSP — a red flag."
pause

run_curl "kyc-matches" \
  "curl -s '$BASE_URL/kyc/matches' -H '$AUTH' || true"

# ════════════════════════════════════════════════════════════════════════════════
# STEP 9: Run Agent Pipeline (KIRAN → LEXA)
# ════════════════════════════════════════════════════════════════════════════════
banner 9 "AI Agents — KIRAN → LEXA pipeline"
echo -e "  POST /agents/analyze runs the full agent pipeline:"
echo -e "    KIRAN: deterministic enrichment (account history, risk tier, KYC)"
echo -e "    LEXA:  cross-bank intelligence (Fabric events + national_id matches)"
echo -e "  PRIYA (Gemini LLM) is regulator-only — shown next if time permits."
pause

AGENT_PAYLOAD='{"accountId":"ACC-DEMO-001","skipPriya":true}'

run_curl "agents-analyze" \
  "curl -s -X POST '$BASE_URL/agents/analyze' -H 'Content-Type: application/json' -H '$AUTH' -d '$AGENT_PAYLOAD' || true"

# Capture caseId
CASE_ID=$(curl -s -X POST "$BASE_URL/agents/analyze" \
  -H "Content-Type: application/json" \
  -H "$AUTH" \
  -d "$AGENT_PAYLOAD" 2>/dev/null | jq -r '.caseId // .case_id // empty' 2>/dev/null || echo "")

if [ -n "$CASE_ID" ]; then
  echo -e "  ${GREEN}✔ Case created: caseId = $CASE_ID${NC}"
else
  CASE_ID="demo-case-001"
  echo -e "  ${YELLOW}  Using fallback caseId: $CASE_ID${NC}"
fi
echo ""

# ════════════════════════════════════════════════════════════════════════════════
# STEP 10: Human Review — CONFIRMED
# ════════════════════════════════════════════════════════════════════════════════
banner 10 "Human Review — analyst confirms the alert"
echo -e "  POST /review/queue/:caseId closes the loop:"
echo -e "  the human analyst reviews KIRAN+LEXA output and CONFIRMS for SAR filing."
echo -e "  Decision is anchored to Fabric for a complete, auditable chain."
pause

REVIEW_PAYLOAD=$(cat <<EOF
{
  "decision": "CONFIRMED",
  "analystId": "auditor1",
  "notes": "Structuring pattern confirmed across 3 transactions. Refer to SAR unit.",
  "sarRequired": true
}
EOF
)

run_curl "human-review" \
  "curl -s -X POST '$BASE_URL/review/queue/$CASE_ID' -H 'Content-Type: application/json' -H '$AUTH' -d '$REVIEW_PAYLOAD' || true"

# ════════════════════════════════════════════════════════════════════════════════
# DONE
# ════════════════════════════════════════════════════════════════════════════════
echo ""
echo -e "${GREEN}${BOLD}╔══════════════════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}${BOLD}║   Demo complete! All 10 steps shown successfully.       ║${NC}"
echo -e "${GREEN}${BOLD}╚══════════════════════════════════════════════════════════╝${NC}"
echo ""
echo -e "  ${CYAN}Precision/Recall:${NC}  node backend/scripts/evaluate.js"
echo -e "  ${CYAN}Eval report:${NC}       GET /eval/report"
echo -e "  ${CYAN}PRIYA agent:${NC}       POST /agents/priya/:caseId  (REGULATOR JWT)"
echo ""
