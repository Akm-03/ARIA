'use strict';
/**
 * routes/kyc.js — KYC cross-bank matching
 *
 * GET  /kyc/matches              — 300 people with accounts in both orgs
 * GET  /kyc/subject/:id          — full detail for one person across both banks (accepts national_id or subject_ref)
 * POST /kyc/flag/:id             — mark HIGH risk in both orgs (REGULATOR only; accepts national_id or subject_ref)
 *
 * Wire in app.js:
 *   app.use('/kyc', authMiddleware, kycRouter);
 */

const express = require('express');
const { requireRole } = require('../middleware/auth');

const router = express.Router();

/**
 * Mask national_id: show first 6 chars, replace the rest with ****
 * e.g. "SYN-1a2b3c4d5e6f" → "SYN-1a****"
 */
function maskId(id) {
  if (!id || id.length <= 6) return id;
  return id.slice(0, 6) + '****';
}

// Helper: resolve national_id from either raw national_id or a customer's subject_ref
async function resolveNationalId(pool, idOrRef) {
  const { rows } = await pool.query(
    `SELECT national_id
     FROM customers
     WHERE national_id = $1 OR subject_ref = $1
     LIMIT 1`,
    [idOrRef],
  );
  return rows[0]?.national_id ?? null;
}

// ── GET /kyc/matches ─────────────────────────────────────────────────────────
// Returns people who have customer records in BOTH Org1MSP and Org2MSP,
// joined by national_id.
router.get('/matches',
  requireRole('BANK_A', 'BANK_B', 'REGULATOR'),
  async (req, res, next) => {
    try {
      const pool = req.app.locals.pool;

      const { rows } = await pool.query(`
        SELECT
          a.national_id,
          a.customer_id    AS customer_id_a,
          a.full_name      AS full_name_a,
          a.risk_tier      AS risk_tier_a,
          a.kyc_status     AS kyc_status_a,
          a.subject_ref    AS subject_ref_a,
          b.customer_id    AS customer_id_b,
          b.full_name      AS full_name_b,
          b.risk_tier      AS risk_tier_b,
          b.kyc_status     AS kyc_status_b,
          b.subject_ref    AS subject_ref_b
        FROM customers a
        JOIN customers b
          ON a.national_id = b.national_id
         AND a.org = 'Org1MSP'
         AND b.org = 'Org2MSP'
        ORDER BY
          CASE WHEN a.risk_tier = 'HIGH' OR b.risk_tier = 'HIGH' THEN 0
               WHEN a.risk_tier = 'MEDIUM' OR b.risk_tier = 'MEDIUM' THEN 1
               ELSE 2 END,
          a.full_name
        LIMIT 300
      `);

      const result = rows.map(r => ({
        nationalId:   maskId(r.national_id),
        orgA: {
          customerId: r.customer_id_a,
          fullName:   r.full_name_a,
          riskTier:   r.risk_tier_a,
          kycStatus:  r.kyc_status_a,
        },
        orgB: {
          customerId: r.customer_id_b,
          fullName:   r.full_name_b,
          riskTier:   r.risk_tier_b,
          kycStatus:  r.kyc_status_b,
        },
        subjectRefA: r.subject_ref_a,
        subjectRefB: r.subject_ref_b,
      }));

      res.json(result);
    } catch (err) { next(err); }
  });

// ── GET /kyc/subject/:id ─────────────────────────────────────────────────────
// Full detail for one person across both banks (accepts national_id or subject_ref):
//   customer records + accounts + tx count per account
router.get('/subject/:id',
  requireRole('BANK_A', 'BANK_B', 'REGULATOR'),
  async (req, res, next) => {
    try {
      const pool = req.app.locals.pool;
      const nationalId = await resolveNationalId(pool, req.params.id);

      if (!nationalId) {
        return res.status(404).json({ error: 'No customers found for that identifier' });
      }

      // Customer records from both orgs
      const { rows: customers } = await pool.query(`
        SELECT customer_id, full_name, national_id, org, risk_tier, kyc_status, onboarded_at, subject_ref
        FROM customers
        WHERE national_id = $1
        ORDER BY org
      `, [nationalId]);

      // Accounts + transaction counts for each customer
      const customerIds = customers.map(c => c.customer_id);

      const { rows: accounts } = await pool.query(`
        SELECT
          a.account_id,
          a.customer_id,
          a.org,
          (SELECT count(*)::int FROM transactions t
           WHERE t.from_account = a.account_id OR t.to_account = a.account_id) AS tx_count
        FROM accounts a
        WHERE a.customer_id = ANY($1::uuid[])
        ORDER BY a.org, a.account_id
      `, [customerIds]);

      // Group accounts by customer_id
      const accountsByCustomer = {};
      for (const acc of accounts) {
        if (!accountsByCustomer[acc.customer_id]) {
          accountsByCustomer[acc.customer_id] = [];
        }
        accountsByCustomer[acc.customer_id].push({
          accountId: acc.account_id,
          org:       acc.org,
          txCount:   acc.tx_count,
        });
      }

      const result = customers.map(c => ({
        customerId:  c.customer_id,
        fullName:    c.full_name,
        nationalId:  maskId(c.national_id),
        org:         c.org,
        riskTier:    c.risk_tier,
        kycStatus:   c.kyc_status,
        onboardedAt: c.onboarded_at,
        subjectRef:  c.subject_ref,
        accounts:    accountsByCustomer[c.customer_id] ?? [],
      }));

      res.json({ nationalId: maskId(nationalId), customers: result });
    } catch (err) { next(err); }
  });

// ── POST /kyc/flag/:id ───────────────────────────────────────────────────────
// Sets risk_tier = 'HIGH' for both orgs' customer records (REGULATOR only)
router.post('/flag/:id',
  requireRole('REGULATOR'),
  async (req, res, next) => {
    try {
      const pool = req.app.locals.pool;
      const nationalId = await resolveNationalId(pool, req.params.id);

      if (!nationalId) {
        return res.status(404).json({ error: 'No customers found for that identifier' });
      }

      const { rows } = await pool.query(`
        UPDATE customers
        SET risk_tier = 'HIGH'
        WHERE national_id = $1
          AND org IN ('Org1MSP', 'Org2MSP')
        RETURNING customer_id, full_name, org, risk_tier
      `, [nationalId]);

      res.json({
        message: `Flagged ${rows.length} customer record(s) as HIGH risk`,
        updated: rows,
      });
    } catch (err) { next(err); }
  });

module.exports = router;
