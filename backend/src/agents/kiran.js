'use strict';
/**
 * agents/kiran.js — KIRAN: Deterministic Alert Packager (Agent 1)
 *
 * Takes a Tier-1 detection result and enriches it with:
 *   - 30-day account history (tx count, avg amount, peer count, total volume)
 *   - Risk tier and KYC status from customers table
 *   - Derives alertLevel (HIGH / MEDIUM / LOW) from triggered rules
 *   - Produces a human-readable summary
 *
 * No LLM calls; fully deterministic.
 */

const { subjectRef } = require('../lib/hashing');

const SUBJECT_SECRET = process.env.SUBJECT_REF_SECRET;

// Rule → alert-level mapping (highest wins)
const RULE_LEVEL = {
  R3_STRUCTURING:        'HIGH',
  R2_ROUND_TRIP:         'HIGH',
  R1_HIGH_VELOCITY:      'MEDIUM',
  R5_DORMANT_BURST:      'MEDIUM',
  R4_CROSS_CURRENCY_FANOUT: 'LOW',
};

const LEVEL_RANK = { HIGH: 3, MEDIUM: 2, LOW: 1 };

/**
 * Derive alertLevel from the tier1 rules array.
 * @param {Array<{ ruleId: string, triggered: boolean }>} rules
 * @returns {'HIGH'|'MEDIUM'|'LOW'}
 */
function deriveAlertLevel(rules) {
  let best = 'LOW';
  for (const r of rules) {
    if (!r.triggered) continue;
    const lvl = RULE_LEVEL[r.ruleId] ?? 'LOW';
    if (LEVEL_RANK[lvl] > LEVEL_RANK[best]) best = lvl;
  }
  return best;
}

/**
 * Build a 1-2 sentence human-readable summary.
 * @param {string} accountId
 * @param {'HIGH'|'MEDIUM'|'LOW'} alertLevel
 * @param {Array<{ ruleId: string, triggered: boolean, evidence: object }>} rules
 * @returns {string}
 */
function buildSummary(accountId, alertLevel, rules) {
  const triggered = rules.filter(r => r.triggered).map(r => r.ruleId);
  if (!triggered.length) {
    return `Account ${accountId} passed all Tier-1 checks with no suspicious patterns detected.`;
  }
  const ruleList = triggered.join(', ');
  const severityPhrase = alertLevel === 'HIGH'
    ? 'High-severity AML indicators'
    : alertLevel === 'MEDIUM'
      ? 'Moderate AML indicators'
      : 'Low-level AML indicators';
  return `${severityPhrase} detected for account ${accountId}: triggered rules [${ruleList}]. ` +
         `Manual review is recommended.`;
}

/**
 * Run KIRAN enrichment.
 *
 * @param {import('pg').Pool} pool
 * @param {string} accountId   — account identifier (matches from_account / to_account in transactions)
 * @param {{ triggered: boolean, rules: object[], features: object }} tier1Result
 * @returns {Promise<{
 *   accountId: string,
 *   subjectRef: string,
 *   riskTier: string,
 *   kycStatus: string,
 *   tier1: object,
 *   history: { txCount30d: number, avgAmount: number, peerCount: number, totalVolume: number },
 *   alertLevel: 'HIGH'|'MEDIUM'|'LOW',
 *   summary: string
 * }>}
 */
async function runKiran(pool, accountId, tier1Result) {
  // ── 1. Customer record (via accounts → customers join) ─────────────────────
  const custQuery = await pool.query(
    `SELECT c.customer_id, c.full_name, c.org, c.onboarded_at,
            c.subject_ref, c.risk_tier, c.kyc_status, c.national_id
     FROM accounts a
     JOIN customers c ON c.customer_id = a.customer_id
     WHERE a.account_id = $1
     LIMIT 1`,
    [accountId],
  );

  let resolvedSubjectRef = '';
  let riskTier    = 'UNKNOWN';
  let kycStatus   = 'UNKNOWN';
  let fullName    = 'Unknown Account Holder';
  let org         = 'UNKNOWN';
  let onboardedAt = null;
  let nationalId  = null;

  if (custQuery.rows.length) {
    const cust = custQuery.rows[0];
    riskTier    = cust.risk_tier    ?? 'UNKNOWN';
    kycStatus   = cust.kyc_status   ?? 'UNKNOWN';
    fullName    = cust.full_name    ?? 'Unknown Account Holder';
    org         = cust.org          ?? 'UNKNOWN';
    onboardedAt = cust.onboarded_at ?? null;
    nationalId  = cust.national_id  ?? null;
    // Use stored subject_ref or recompute from customer_id
    resolvedSubjectRef = cust.subject_ref
      ?? subjectRef(cust.customer_id, SUBJECT_SECRET);
  } else {
    // Fallback: compute subject_ref from raw accountId if customer not found
    resolvedSubjectRef = SUBJECT_SECRET
      ? subjectRef(accountId, SUBJECT_SECRET)
      : accountId;
  }

  // ── 2. Account history (full window in DB) ─────────────────────────────────
  const histQuery = await pool.query(
    `SELECT
       count(*)                                                   AS tx_count,
       coalesce(avg(amount_paid), 0)                             AS avg_amount,
       count(DISTINCT CASE WHEN from_account = $1 THEN to_account
                           ELSE from_account END)                AS peer_count,
       coalesce(sum(CASE WHEN from_account = $1 THEN amount_paid
                         ELSE amount_received END), 0)           AS total_volume
     FROM transactions
     WHERE from_account = $1 OR to_account = $1`,
    [accountId],
  );

  const h = histQuery.rows[0] ?? {};
  const history = {
    txCount30d:  parseInt(h.tx_count,   10) || 0,
    avgAmount:   parseFloat(h.avg_amount)   || 0,
    peerCount:   parseInt(h.peer_count,  10) || 0,
    totalVolume: parseFloat(h.total_volume) || 0,
  };

  // ── 3. Alert level + summary ────────────────────────────────────────────────
  const alertLevel = deriveAlertLevel(tier1Result.rules ?? []);
  const summary    = buildSummary(accountId, alertLevel, tier1Result.rules ?? []);

  return {
    accountId,
    subjectRef: resolvedSubjectRef,
    fullName,
    org,
    onboardedAt,
    nationalId,
    riskTier,
    kycStatus,
    tier1: tier1Result,
    history,
    alertLevel,
    summary,
  };
}

module.exports = { runKiran };
