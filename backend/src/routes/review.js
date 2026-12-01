'use strict';
/**
 * routes/review.js — Human-in-the-loop review queue
 *
 * GET  /review/queue             — list cases (?status=PENDING|CONFIRMED|OVERRIDDEN|ALL)
 * GET  /review/queue/:caseId     — full detail for one case
 * POST /review/queue/:caseId     — update review_status + record on-chain
 */

const express = require('express');
const { getContract }  = require('../lib/fabric');
const { subjectRef }   = require('../lib/hashing');
const { requireRole }  = require('../middleware/auth');

const router = express.Router();

const VALID_STATUSES = ['PENDING', 'CONFIRMED', 'OVERRIDDEN', 'ALL'];

// ── GET /review/queue ────────────────────────────────────────────────────────
router.get('/queue',
  requireRole('BANK_A', 'BANK_B', 'REGULATOR'),
  async (req, res, next) => {
    try {
      const pool = req.app.locals.pool;
      const statusFilter = req.query.status ?? 'PENDING';

      if (!VALID_STATUSES.includes(statusFilter)) {
        return res.status(400).json({
          error: `status must be one of: ${VALID_STATUSES.join(', ')}`,
        });
      }

      const whereClause = statusFilter === 'ALL' ? '' : 'WHERE review_status = $1';
      const params = statusFilter === 'ALL' ? [] : [statusFilter];

      const { rows } = await pool.query(`
        SELECT
          case_id,
          event_type,
          org,
          subject_ref,
          LEFT(subject_ref, 10) || '...' AS subject_ref_preview,
          coalesce(array_length(tx_ids, 1), 0) AS tx_id_count,
          tier1_features,
          agent_output,
          model_version,
          prompt_version,
          context_hash,
          record_hash,
          original_record_hash,
          chain_tx_id,
          review_status,
          reviewer_note,
          reviewed_at,
          created_at
        FROM cases
        ${whereClause}
        ORDER BY created_at DESC
        LIMIT 100
      `, params);

      const result = rows.map(r => {
        const features = r.tier1_features ?? {};
        const triggeredRules = Object.keys(features).filter(k => {
          const ev = features[k];
          if (!ev) return false;
          if (typeof ev.peak24h === 'number') return ev.peak24h > 10;
          if (Array.isArray(ev.matches)) return ev.matches.length > 0;
          if (Array.isArray(ev.windows)) return ev.windows.length > 0;
          if (Array.isArray(ev.days)) return ev.days.length > 0;
          if (Array.isArray(ev.bursts)) return ev.bursts.length > 0;
          return true;
        });

        const ao = r.agent_output || {};
        const alertLevel = ao.alertLevel || ao.riskBand || 'MEDIUM';
        const riskScore = ao.combinedRiskScore ?? ao.riskScore ?? null;
        const accountId = ao.accountId || ao.kiran?.accountId || null;

        return {
          caseId:          r.case_id,
          eventId:         r.chain_tx_id || r.case_id,
          chainTxId:       r.chain_tx_id,
          accountId,
          eventType:       r.event_type,
          org:             r.org,
          subjectRef:      r.subject_ref_preview,
          fullSubjectRef:  r.subject_ref,
          txIdCount:       r.tx_id_count ?? 0,
          tier1Features:   features,
          tier1Summary:    triggeredRules.length
            ? `Triggered: ${triggeredRules.join(', ')}`
            : 'No tier-1 rules triggered',
          agentOutput:     ao,
          alertLevel,
          riskScore,
          modelVersion:    r.model_version,
          promptVersion:   r.prompt_version,
          recordHash:      r.record_hash,
          originalRecordHash: r.original_record_hash,
          contextHash:     r.context_hash,
          reviewStatus:    r.review_status,
          status:          r.review_status,
          reviewerNote:    r.reviewer_note,
          reviewedAt:      r.reviewed_at,
          createdAt:       r.created_at,
        };
      });

      res.json(result);
    } catch (err) { next(err); }
  });

// ── GET /review/queue/:caseId ────────────────────────────────────────────────
router.get('/queue/:caseId',
  requireRole('BANK_A', 'BANK_B', 'REGULATOR'),
  async (req, res, next) => {
    try {
      const pool = req.app.locals.pool;
      const { caseId } = req.params;

      const { rows } = await pool.query(`
        SELECT
          case_id,
          event_type,
          org,
          subject_ref,
          tx_ids,
          tier1_features,
          agent_output,
          model_version,
          prompt_version,
          context_hash,
          record_hash,
          original_record_hash,
          chain_tx_id,
          review_status,
          reviewer_note,
          reviewed_at,
          created_at
        FROM cases
        WHERE case_id = $1
      `, [caseId]);

      if (!rows.length) {
        return res.status(404).json({ error: 'Case not found' });
      }

      res.json(rows[0]);
    } catch (err) { next(err); }
  });

// ── POST /review/queue/:caseId ───────────────────────────────────────────────
// Body: { status: 'CONFIRMED'|'OVERRIDDEN', reviewerNote?: string }
router.post('/queue/:caseId',
  requireRole('BANK_A', 'BANK_B'),
  async (req, res, next) => {
    try {
      const pool = req.app.locals.pool;
      const { caseId } = req.params;
      const { status, reviewerNote } = req.body;

      if (!['CONFIRMED', 'OVERRIDDEN'].includes(status)) {
        return res.status(400).json({ error: 'status must be CONFIRMED or OVERRIDDEN' });
      }

      const { rows: existing } = await pool.query(
        `SELECT case_id, chain_tx_id, review_status FROM cases WHERE case_id = $1`,
        [caseId]
      );

      if (!existing.length) {
        return res.status(404).json({ error: 'Case not found' });
      }

      const { chain_tx_id, review_status: currentStatus } = existing[0];

      if (currentStatus !== 'PENDING') {
        return res.status(409).json({
          error: `Case already ${currentStatus}; cannot re-review`,
        });
      }

      await pool.query(`
        UPDATE cases
        SET review_status = $1,
            reviewer_note = $2,
            reviewed_at   = now()
        WHERE case_id = $3
      `, [status, reviewerNote ?? null, caseId]);

      let chainResult = null;
      if (chain_tx_id) {
        try {
          const contract = await getContract();
          const secret = process.env.SUBJECT_REF_SECRET || 'dev_secret';
          const reviewerRef = subjectRef(req.user.sub || 'officer', secret);
          const bytes = await contract.submitTransaction(
            'RecordHumanReview',
            chain_tx_id,
            status,
            reviewerRef,
          );
          chainResult = JSON.parse(Buffer.from(bytes).toString());
        } catch (fabricErr) {
          console.error('[review] Fabric RecordHumanReview failed:', fabricErr.message);
          chainResult = { error: fabricErr.message };
        }
      }

      res.json({
        caseId,
        reviewStatus: status,
        reviewerNote: reviewerNote ?? null,
        chain:        chainResult,
        reviewedBy:   req.user.sub,
      });
    } catch (err) { next(err); }
  });

module.exports = router;
