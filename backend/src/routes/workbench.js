'use strict';
/**
 * routes/workbench.js — Frontline Workbench support endpoints
 *
 * GET /workbench/samples
 *   Returns 4-5 real sample accounts (cross-bank / high-risk / active) for quick-pick chips
 *
 * GET /workbench/account/:accountId
 *   Returns customer profile, account stats, recent transactions, and latest case
 */

const express = require('express');
const { requireRole } = require('../middleware/auth');

const router = express.Router();

function maskId(id) {
  if (!id || id.length <= 6) return id || '—';
  return id.slice(0, 6) + '****';
}

// ── GET /workbench/samples ───────────────────────────────────────────────────
router.get('/samples',
  requireRole('BANK_A', 'BANK_B', 'REGULATOR'),
  async (req, res, next) => {
    try {
      const pool = req.app.locals.pool;

      // Pick diverse active accounts (including cross-bank + HIGH/MEDIUM/LOW)
      const { rows } = await pool.query(`
        WITH cross_bank AS (
          SELECT a.account_id, a.org, c.full_name, c.risk_tier, c.kyc_status, 10 AS tx_cnt, true AS cross_bank
          FROM customers c
          JOIN customers c2 ON c2.national_id = c.national_id AND c2.org <> c.org
          JOIN accounts a ON a.customer_id = c.customer_id
          WHERE EXISTS (SELECT 1 FROM transactions t WHERE t.from_account = a.account_id)
          LIMIT 2
        ),
        active AS (
          SELECT from_account AS account_id, count(*)::int AS tx_cnt
          FROM (SELECT from_account FROM transactions LIMIT 50000) sub
          GROUP BY 1
          HAVING count(*) >= 3
          ORDER BY count(*) DESC
          LIMIT 30
        ),
        diverse AS (
          SELECT DISTINCT ON (c.risk_tier)
            a.account_id,
            a.org,
            c.full_name,
            c.risk_tier,
            c.kyc_status,
            act.tx_cnt,
            EXISTS (
              SELECT 1 FROM customers c2
              WHERE c2.national_id = c.national_id AND c2.org <> c.org
            ) AS cross_bank
          FROM active act
          JOIN accounts a ON a.account_id = act.account_id
          JOIN customers c ON c.customer_id = a.customer_id
          ORDER BY c.risk_tier, act.tx_cnt DESC
        )
        SELECT * FROM cross_bank
        UNION ALL
        SELECT * FROM diverse
        LIMIT 6
      `);

      const samples = rows.map(r => ({
        accountId:    r.account_id,
        customerName: r.full_name,
        org:          r.org,
        riskTier:     r.risk_tier,
        kycStatus:    r.kyc_status,
        crossBank:    r.cross_bank,
        txCount:      r.tx_cnt,
        tag:          r.cross_bank ? 'CROSS-BANK' : `${r.risk_tier} RISK`,
      }));

      res.json(samples);
    } catch (err) { next(err); }
  });

// ── GET /workbench/account/:accountId ────────────────────────────────────────
router.get('/account/:accountId',
  requireRole('BANK_A', 'BANK_B', 'REGULATOR'),
  async (req, res, next) => {
    try {
      const pool = req.app.locals.pool;
      const { accountId } = req.params;

      const { rows: acctRows } = await pool.query(`
        SELECT
          a.account_id,
          a.org,
          a.national_id,
          c.customer_id,
          c.full_name,
          c.subject_ref,
          c.kyc_status,
          c.risk_tier,
          c.onboarded_at
        FROM accounts a
        LEFT JOIN customers c ON c.customer_id = a.customer_id
        WHERE a.account_id = $1
        LIMIT 1
      `, [accountId]);

      if (!acctRows.length) {
        return res.status(404).json({ error: `Account "${accountId}" not found` });
      }
      const acct = acctRows[0];

      // Check cross-bank presence
      let crossBank = false;
      if (acct.national_id) {
        const { rows: cb } = await pool.query(
          `SELECT 1 FROM customers WHERE national_id = $1 AND org <> $2 LIMIT 1`,
          [acct.national_id, acct.org]
        );
        crossBank = cb.length > 0;
      }

      // Stats + recent transactions
      const { rows: statsRows } = await pool.query(`
        SELECT
          count(*)::int AS tx_count,
          coalesce(sum(CASE WHEN from_account = $1 THEN amount_paid ELSE amount_received END), 0) AS total_volume,
          coalesce(avg(amount_paid), 0) AS avg_amount,
          count(DISTINCT CASE WHEN from_account = $1 THEN to_account ELSE from_account END)::int AS peer_count
        FROM transactions
        WHERE from_account = $1 OR to_account = $1
      `, [accountId]);

      const { rows: recentTx } = await pool.query(`
        SELECT tx_id, ts, from_account, to_account, from_org, to_org,
               amount_paid, currency_paid, amount_received, currency_received, pay_format
        FROM transactions
        WHERE from_account = $1 OR to_account = $1
        ORDER BY ts DESC
        LIMIT 8
      `, [accountId]);

      // Latest case for this subject
      let latestCase = null;
      if (acct.subject_ref) {
        const { rows: caseRows } = await pool.query(`
          SELECT case_id, event_type, org, subject_ref, tier1_features, agent_output,
                 model_version, prompt_version, context_hash, record_hash, chain_tx_id,
                 review_status, reviewer_note, reviewed_at, created_at
          FROM cases
          WHERE subject_ref = $1
          ORDER BY created_at DESC
          LIMIT 1
        `, [acct.subject_ref]);
        latestCase = caseRows[0] ?? null;
      }

      res.json({
        accountId:        acct.account_id,
        org:              acct.org,
        customerId:       acct.customer_id,
        fullName:         acct.full_name || 'Unknown Customer',
        nationalIdMasked: maskId(acct.national_id),
        subjectRef:       acct.subject_ref,
        kycStatus:        acct.kyc_status || 'VERIFIED',
        riskTier:         acct.risk_tier || 'LOW',
        onboardedAt:      acct.onboarded_at,
        crossBank,
        stats:            statsRows[0],
        recentTransactions: recentTx,
        latestCase,
      });
    } catch (err) { next(err); }
  });

module.exports = router;
