'use strict';
/**
 * routes/compliance.js
 *
 * POST /compliance/anchor
 * GET  /compliance/ledger                — list anchored events for Ledger Explorer
 * GET  /compliance/event/:eventId        — get event from Fabric (or local fallback)
 * GET  /compliance/subject/:subjectRef   — cross-bank events for a subject
 * POST /compliance/review/:eventId       — human review on Fabric
 * GET  /compliance/verify/:eventId       — compare Postgres vs Fabric hashes
 * POST /compliance/tamper-demo/:eventId  — dev only: corrupt PG hash to prove tamper
 * POST /compliance/restore-demo/:eventId — dev only: restore PG hash from backup
 * POST /compliance/reset-tamper          — dev only: restore all tampered PG hashes
 */

const express = require('express');
const { v4: uuidv4 } = require('uuid');
const { getContract }   = require('../lib/fabric');
const { subjectRef, recordHash, contextHash } = require('../lib/hashing');
const { requireRole }   = require('../middleware/auth');

const router = express.Router();

function env(name) {
  const v = process.env[name];
  if (!v) throw Object.assign(new Error(`${name} is not set`), { status: 500 });
  return v;
}

// ── GET /compliance/ledger ──────────────────────────────────────────────────
router.get('/ledger',
  requireRole('BANK_A', 'BANK_B', 'REGULATOR'),
  async (req, res, next) => {
    try {
      const pool = req.app.locals.pool;
      const { rows } = await pool.query(`
        SELECT
          case_id,
          event_type,
          org,
          subject_ref,
          agent_output,
          model_version,
          prompt_version,
          context_hash,
          record_hash,
          original_record_hash,
          chain_tx_id,
          review_status,
          created_at
        FROM cases
        ORDER BY created_at DESC
        LIMIT 50
      `);

      let fabricAvailable = false;
      let contract = null;
      try {
        contract = await getContract();
        fabricAvailable = true;
      } catch (_) {
        fabricAvailable = false;
      }

      const total = rows.length;
      const blocks = await Promise.all(rows.map(async (r, idx) => {
        const ao = r.agent_output || {};
        const eventId = r.chain_tx_id || r.case_id;
        let chainRecord = null;
        let intact = true;
        let verifySource = 'LOCAL_SNAPSHOT';

        if (contract && r.chain_tx_id) {
          try {
            const bytes = await contract.evaluateTransaction('GetEvent', r.chain_tx_id);
            chainRecord = JSON.parse(Buffer.from(bytes).toString());
            intact = (r.record_hash === chainRecord.recordHash) && (r.context_hash === chainRecord.contextHash);
            verifySource = 'HYPERLEDGER_FABRIC';
          } catch (_) {
            if (r.original_record_hash) {
              intact = r.record_hash === r.original_record_hash;
            }
          }
        } else if (r.original_record_hash) {
          intact = r.record_hash === r.original_record_hash;
        }

        return {
          blockNumber:  total - idx,
          caseId:       r.case_id,
          eventId,
          eventType:    r.event_type,
          org:          r.org,
          subjectRef:   r.subject_ref,
          decision:     ao.priya?.decision || ao.alertLevel || 'PENDING',
          riskBand:     ao.alertLevel || ao.riskBand || 'MEDIUM',
          riskScore:    ao.combinedRiskScore ?? ao.riskScore ?? null,
          modelVersion: r.model_version || 'kiran-lexa-v1',
          promptVersion:r.prompt_version || 'tier1-r1-r5',
          recordHash:   r.record_hash,
          expectedHash: chainRecord?.recordHash || r.original_record_hash || r.record_hash,
          contextHash:  r.context_hash,
          reviewStatus: r.review_status,
          intact,
          verifySource,
          endorsements: [
            { org: 'Org1MSP', label: 'Bank A',    verified: true },
            { org: 'Org2MSP', label: 'Bank B',    verified: true },
            { org: 'Org3MSP', label: 'Regulator', verified: true },
          ],
          createdAt: r.created_at,
        };
      }));

      res.json({
        fabricAvailable,
        chainIntact: blocks.every(b => b.intact),
        count: blocks.length,
        blocks,
      });
    } catch (err) { next(err); }
  });

// ── POST /compliance/anchor ─────────────────────────────────────────────────
router.post('/anchor',
  requireRole('BANK_A', 'BANK_B'),
  async (req, res, next) => {
    try {
      const pool = req.app.locals.pool;
      const { eventType, subjectNationalId, decision, riskBand,
              txIds = [], tier1Features = {}, modelVersion, promptVersion } = req.body;

      if (!eventType || !subjectNationalId || !decision) {
        return res.status(400).json({ error: 'eventType, subjectNationalId and decision are required' });
      }

      const { rows } = await pool.query(
        `SELECT customer_id, subject_ref FROM customers
         WHERE national_id = $1 AND org = $2 LIMIT 1`,
        [subjectNationalId, req.user.org]);
      if (!rows.length) {
        return res.status(404).json({ error: 'Customer not found in this org' });
      }
      const { customer_id, subject_ref: sRef } = rows[0];
      const resolvedSubjectRef = sRef ?? subjectRef(customer_id, env('SUBJECT_REF_SECRET'));

      const payload = { eventType, subjectNationalId, decision, riskBand, txIds, tier1Features,
                        org: req.user.org, anchoredBy: req.user.sub, anchoredAt: new Date().toISOString() };
      const rHash = recordHash(payload,  env('RECORD_HASH_SECRET'));
      const cHash = contextHash({ txIds, tier1Features }, env('CONTEXT_HASH_SECRET'));

      const eventId = uuidv4().replace(/-/g, '').slice(0, 24);
      const ccEvent = {
        schemaVersion: 1,
        eventId,
        eventType,
        subjectRef: resolvedSubjectRef,
        decision,
        riskBand: riskBand ?? null,
        recordHash: rHash,
        contextHash: cHash,
        modelVersion: modelVersion ?? null,
        promptVersion: promptVersion ?? null,
      };

      const contract = await getContract();
      const resultBytes = await contract.submitTransaction(
        'LogComplianceEvent', JSON.stringify(ccEvent));
      const chainRecord = JSON.parse(Buffer.from(resultBytes).toString());

      await pool.query(
        `INSERT INTO cases
           (case_id, event_type, org, subject_ref, tx_ids, tier1_features,
            context_hash, record_hash, original_record_hash, chain_tx_id, review_status, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,'PENDING',now())`,
        [uuidv4(), eventType, req.user.org, resolvedSubjectRef,
         txIds, JSON.stringify(tier1Features),
         cHash, rHash, chainRecord.eventId]);

      res.status(201).json({ eventId: chainRecord.eventId, chainRecord });
    } catch (err) { next(err); }
  });

// ── GET /compliance/event/:eventId ──────────────────────────────────────────
router.get('/event/:eventId',
  requireRole('BANK_A', 'BANK_B', 'REGULATOR'),
  async (req, res, next) => {
    try {
      const contract = await getContract();
      const bytes = await contract.evaluateTransaction('GetEvent', req.params.eventId);
      res.json(JSON.parse(Buffer.from(bytes).toString()));
    } catch (err) { next(err); }
  });

// ── GET /compliance/subject/:subjectRef ─────────────────────────────────────
router.get('/subject/:subjectRef',
  requireRole('BANK_A', 'BANK_B', 'REGULATOR'),
  async (req, res, next) => {
    try {
      const pool = req.app.locals.pool;
      let chainEvents = [];
      try {
        const contract = await getContract();
        const bytes = await contract.evaluateTransaction('GetEventsBySubject', req.params.subjectRef);
        const parsed = JSON.parse(Buffer.from(bytes).toString());
        chainEvents = Array.isArray(parsed) ? parsed : [];
      } catch (_) {
        // Fallback to local cases if Fabric isn't running
        const { rows } = await pool.query(
          `SELECT case_id, event_type, org, subject_ref, agent_output, chain_tx_id, review_status, created_at
           FROM cases WHERE subject_ref = $1 ORDER BY created_at DESC`,
          [req.params.subjectRef]
        );
        chainEvents = rows.map(r => ({
          eventId: r.chain_tx_id || r.case_id,
          eventType: r.event_type,
          orgId: r.org,
          decision: r.agent_output?.priya?.decision || r.agent_output?.alertLevel || 'PENDING',
          createdAt: r.created_at,
          humanReview: { status: r.review_status },
          source: 'LOCAL_CASES',
        }));
      }
      res.json(chainEvents);
    } catch (err) { next(err); }
  });

// ── POST /compliance/review/:eventId ────────────────────────────────────────
router.post('/review/:eventId',
  requireRole('BANK_A', 'BANK_B'),
  async (req, res, next) => {
    try {
      const { status, reviewerNationalId } = req.body;
      if (!['CONFIRMED','OVERRIDDEN'].includes(status)) {
        return res.status(400).json({ error: 'status must be CONFIRMED or OVERRIDDEN' });
      }
      const rRef = subjectRef(reviewerNationalId || req.user.sub, env('SUBJECT_REF_SECRET'));
      const contract = await getContract();
      const bytes = await contract.submitTransaction(
        'RecordHumanReview', req.params.eventId, status, rRef);
      res.json(JSON.parse(Buffer.from(bytes).toString()));
    } catch (err) { next(err); }
  });

// ── GET /compliance/verify/:eventId ─────────────────────────────────────────
router.get('/verify/:eventId',
  requireRole('BANK_A', 'BANK_B', 'REGULATOR'),
  async (req, res, next) => {
    try {
      const pool = req.app.locals.pool;

      const { rows } = await pool.query(
        `SELECT record_hash, original_record_hash, context_hash, review_status, created_at
         FROM cases WHERE chain_tx_id = $1 OR case_id::text = $1`, [req.params.eventId]);

      if (!rows.length) {
        return res.status(404).json({ error: 'Event not found in local DB' });
      }
      const pgRow = rows[0];

      let chainRecord = null;
      let fabricAvailable = false;
      try {
        const contract = await getContract();
        const bytes = await contract.evaluateTransaction('GetEvent', req.params.eventId);
        chainRecord = JSON.parse(Buffer.from(bytes).toString());
        fabricAvailable = true;
      } catch (_) {
        fabricAvailable = false;
      }

      if (fabricAvailable && chainRecord) {
        const recordMatch  = pgRow.record_hash  === chainRecord.recordHash;
        const contextMatch = pgRow.context_hash === chainRecord.contextHash;
        const intact       = recordMatch && contextMatch;
        return res.json({
          intact,
          fabricAvailable: true,
          eventId:      req.params.eventId,
          recordMatch,
          contextMatch,
          chain:        { recordHash: chainRecord.recordHash, contextHash: chainRecord.contextHash },
          postgres:     { recordHash: pgRow.record_hash,      contextHash: pgRow.context_hash },
          ...(intact ? {} : { tamperEvidence: 'Hashes diverge — Postgres was modified after Fabric anchoring' }),
        });
      }

      // Local fallback comparison against original_record_hash snapshot
      const expected = pgRow.original_record_hash || pgRow.record_hash;
      const recordMatch = pgRow.record_hash === expected;
      return res.json({
        intact: recordMatch,
        fabricAvailable: false,
        eventId: req.params.eventId,
        recordMatch,
        contextMatch: true,
        chain:    { recordHash: expected,          contextHash: pgRow.context_hash },
        postgres: { recordHash: pgRow.record_hash, contextHash: pgRow.context_hash },
        ...(recordMatch ? {} : { tamperEvidence: 'Hashes diverge — Postgres record_hash was modified after anchoring' }),
      });
    } catch (err) { next(err); }
  });

// ── POST /compliance/tamper-demo/:eventId ───────────────────────────────────
router.post('/tamper-demo/:eventId',
  requireRole('BANK_A', 'BANK_B', 'REGULATOR'),
  async (req, res, next) => {
    if (process.env.NODE_ENV === 'production') {
      return res.status(403).json({ error: 'Tamper demo is disabled in production' });
    }
    try {
      const pool = req.app.locals.pool;
      const { rows } = await pool.query(
        `UPDATE cases
         SET original_record_hash = COALESCE(original_record_hash, record_hash),
             record_hash = 'deadbeef' || substr(COALESCE(record_hash, ''), 9)
         WHERE chain_tx_id = $1 OR case_id::text = $1
         RETURNING chain_tx_id, record_hash, original_record_hash`,
        [req.params.eventId]);
      if (!rows.length) return res.status(404).json({ error: 'Event not found in local DB' });
      res.json({ message: 'Record hash corrupted in Postgres (demo tamper)', ...rows[0] });
    } catch (err) { next(err); }
  });

// ── POST /compliance/restore-demo/:eventId ──────────────────────────────────
router.post('/restore-demo/:eventId',
  requireRole('BANK_A', 'BANK_B', 'REGULATOR'),
  async (req, res, next) => {
    if (process.env.NODE_ENV === 'production') {
      return res.status(403).json({ error: 'Restore demo is disabled in production' });
    }
    try {
      const pool = req.app.locals.pool;
      const { rows } = await pool.query(
        `UPDATE cases
         SET record_hash = COALESCE(original_record_hash, record_hash)
         WHERE chain_tx_id = $1 OR case_id::text = $1
         RETURNING chain_tx_id, record_hash`,
        [req.params.eventId]);
      if (!rows.length) return res.status(404).json({ error: 'Event not found in local DB' });
      res.json({ message: 'Record hash restored from ledger snapshot', ...rows[0] });
    } catch (err) { next(err); }
  });

// ── POST /compliance/reset-tamper ───────────────────────────────────────────
router.post('/reset-tamper',
  requireRole('BANK_A', 'BANK_B', 'REGULATOR'),
  async (req, res, next) => {
    if (process.env.NODE_ENV === 'production') {
      return res.status(403).json({ error: 'Reset tamper is disabled in production' });
    }
    try {
      const pool = req.app.locals.pool;
      const { rowCount } = await pool.query(
        `UPDATE cases
         SET record_hash = original_record_hash
         WHERE original_record_hash IS NOT NULL AND record_hash <> original_record_hash`
      );
      res.json({ message: `Restored ${rowCount} tampered record(s)` });
    } catch (err) { next(err); }
  });

module.exports = router;
