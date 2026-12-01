'use strict';
/**
 * routes/agents.js — Express routes for the AI agent pipeline
 *
 * POST /agents/analyze   (BANK_A | BANK_B | REGULATOR)
 *   Body: { accountId, skipPriya?: bool }
 *   Runs the full KIRAN → LEXA → (PRIYA) pipeline, stores case, anchors to Fabric
 *
 * POST /agents/priya/:caseId  (REGULATOR only — the "firewall")
 *   Runs PRIYA on an existing case from the cases table
 *   Anchors the result to Fabric
 */

const express = require('express');
const { v4: uuidv4 } = require('uuid');
const { requireRole }  = require('../middleware/auth');
const { getContract }   = require('../lib/fabric');
const { runPipeline }   = require('../agents/orchestrator');
const { runPriya }      = require('../agents/priya');
const { subjectRef, recordHash, contextHash } = require('../lib/hashing');

const router = express.Router();

function secretOrDefault(name) {
  return process.env[name] || 'aria_dev_fallback_secret_32bytes_min';
}

// ── POST /agents/analyze ─────────────────────────────────────────────────────
router.post('/analyze',
  requireRole('BANK_A', 'BANK_B', 'REGULATOR'),
  async (req, res, next) => {
    try {
      const pool = req.app.locals.pool;
      const { accountId, skipPriya = true } = req.body;

      if (!accountId) {
        return res.status(400).json({ error: 'accountId is required' });
      }

      // Build fabricContract (may be null if Fabric not up — LEXA degrades gracefully)
      let fabricContract = null;
      try {
        fabricContract = await getContract();
      } catch (err) {
        console.warn(`[agents/analyze] Fabric unavailable: ${err.message}`);
      }

      let resolvedKiran = null;
      let resolvedLexa  = null;

      // Run pipeline without anchoring first, OR pass an anchorFn that has full context
      const result = await runPipeline(pool, accountId, {
        skipPriya,
        fabricContract,
        geminiApiKey:  process.env.GEMINI_API_KEY,
        modelVersion:  process.env.GEMINI_MODEL_VERSION ?? 'gemini-2.0-flash',
        promptVersion: process.env.PRIYA_PROMPT_VERSION ?? 'v1',
      });

      resolvedKiran = result.kiran;
      resolvedLexa  = result.lexa;

      // Anchor / persist case if pipeline reached DONE
      let anchorInfo = null;
      if (result.state === 'DONE' && resolvedKiran && resolvedLexa) {
        const sRef = resolvedKiran.subjectRef || subjectRef(accountId, secretOrDefault('SUBJECT_REF_SECRET'));
        const eventId = uuidv4().replace(/-/g, '').slice(0, 24);
        const caseId  = uuidv4();

        // Collect triggered txIds
        const txIds = [];
        for (const rule of result.tier1?.rules ?? []) {
          if (!rule.triggered) continue;
          const ev = rule.evidence ?? {};
          if (Array.isArray(ev.matches)) {
            for (const m of ev.matches) {
              if (m.out_id) txIds.push(Number(m.out_id));
              if (m.in_id)  txIds.push(Number(m.in_id));
            }
          }
        }
        const uniqueTxIds = [...new Set(txIds.filter(n => Number.isFinite(n)))];

        const agentOutput = {
          accountId,
          fullName:          resolvedKiran.fullName,
          org:               resolvedKiran.org,
          riskTier:          resolvedKiran.riskTier,
          kycStatus:         resolvedKiran.kycStatus,
          alertLevel:        resolvedKiran.alertLevel,
          combinedRiskScore: resolvedLexa.combinedRiskScore,
          crossBankMatch:    resolvedLexa.crossBankMatch,
          otherBankEvents:   resolvedLexa.otherBankEvents,
          summary:           resolvedKiran.summary,
          history:           resolvedKiran.history,
          tier1:             result.tier1,
          priya:             result.priya ?? null,
        };

        const rHash = recordHash(
          { caseId, eventId, accountId, sRef, alertLevel: resolvedKiran.alertLevel, score: resolvedLexa.combinedRiskScore },
          secretOrDefault('RECORD_HASH_SECRET')
        );
        const cHash = contextHash(
          { txIds: uniqueTxIds, tier1Features: result.tier1?.features ?? {}, promptHash: result.priya?.promptHash ?? null },
          secretOrDefault('CONTEXT_HASH_SECRET')
        );

        let chainAnchored = false;
        let chainError = null;
        if (fabricContract) {
          try {
            const ccEvent = {
              schemaVersion: 1,
              eventId,
              eventType:     'TYPOLOGY_ALERT',
              subjectRef:    sRef,
              decision:      result.priya?.decision ?? resolvedKiran.alertLevel,
              riskBand:      resolvedKiran.alertLevel,
              recordHash:    rHash,
              contextHash:   cHash,
              modelVersion:  result.priya?.modelVersion ?? 'kiran-lexa-v1',
              promptVersion: result.priya?.promptVersion ?? 'tier1-r1-r5',
            };
            await fabricContract.submitTransaction('LogComplianceEvent', JSON.stringify(ccEvent));
            chainAnchored = true;
          } catch (err) {
            chainError = err.message;
            console.warn(`[agents/analyze] Fabric submit failed: ${err.message}`);
          }
        }

        await pool.query(
          `INSERT INTO cases
             (case_id, event_type, org, subject_ref, tx_ids, tier1_features,
              agent_output, model_version, prompt_version,
              context_hash, record_hash, original_record_hash, chain_tx_id, review_status, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,$12,'PENDING',now())`,
          [
            caseId,
            'TYPOLOGY_ALERT',
            resolvedKiran.org !== 'UNKNOWN' ? resolvedKiran.org : req.user.org,
            sRef,
            uniqueTxIds,
            JSON.stringify(result.tier1?.features ?? {}),
            JSON.stringify(agentOutput),
            result.priya?.modelVersion ?? 'kiran-lexa-v1',
            result.priya?.promptVersion ?? 'tier1-r1-r5',
            cHash,
            rHash,
            eventId,
          ]
        );

        anchorInfo = { caseId, eventId, recordHash: rHash, contextHash: cHash, chainAnchored, chainError };
      }

      // Fetch recent transactions for workbench view
      const { rows: recentTx } = await pool.query(`
        SELECT tx_id, ts, from_account, to_account, from_org, to_org,
               amount_paid, currency_paid, amount_received, currency_received, pay_format
        FROM transactions
        WHERE from_account = $1 OR to_account = $1
        ORDER BY ts DESC
        LIMIT 8
      `, [accountId]);

      res.status(result.state === 'DONE' ? 200 : 500).json({
        state:        result.state,
        accountId:    result.accountId,
        alertLevel:   result.kiran?.alertLevel,
        riskScore:    result.lexa?.combinedRiskScore,
        crossBank:    result.lexa?.crossBankMatch,
        kiran:        result.kiran,
        lexa:         result.lexa,
        priya:        result.priya,
        tier1:        result.tier1,
        anchor:       anchorInfo,
        recentTransactions: recentTx,
        transitions:  result.transitions,
        startedAt:    result.startedAt,
        finishedAt:   result.finishedAt,
        error:        result.error,
      });
    } catch (err) { next(err); }
  });

// ── POST /agents/priya/:caseId ───────────────────────────────────────────────
// REGULATOR only — the code-enforced firewall
router.post('/priya/:caseId',
  requireRole('REGULATOR'),
  async (req, res, next) => {
    try {
      const pool = req.app.locals.pool;
      const { caseId } = req.params;

      const { rows } = await pool.query(
        `SELECT * FROM cases WHERE case_id = $1`, [caseId]);
      if (!rows.length) {
        return res.status(404).json({ error: 'Case not found' });
      }
      const caseRow = rows[0];

      let lexaOutput;
      try {
        lexaOutput = typeof caseRow.agent_output === 'string'
          ? JSON.parse(caseRow.agent_output)
          : caseRow.agent_output ?? {};
      } catch {
        lexaOutput = {};
      }

      lexaOutput.accountId         = lexaOutput.accountId ?? caseRow.subject_ref;
      lexaOutput.alertLevel        = lexaOutput.alertLevel ?? lexaOutput.riskBand ?? 'MEDIUM';
      lexaOutput.combinedRiskScore = lexaOutput.combinedRiskScore ?? 50;
      lexaOutput.crossBankMatch    = lexaOutput.crossBankMatch ?? false;
      lexaOutput.otherBankEvents   = lexaOutput.otherBankEvents ?? [];
      lexaOutput.tier1             = lexaOutput.tier1 ?? { rules: [] };
      lexaOutput.history           = lexaOutput.history ?? {};
      lexaOutput.riskTier          = lexaOutput.riskTier ?? 'UNKNOWN';
      lexaOutput.kycStatus         = lexaOutput.kycStatus ?? 'UNKNOWN';
      lexaOutput.summary           = lexaOutput.summary ?? '';

      const priyaResult = await runPriya(lexaOutput, {
        geminiApiKey:  process.env.GEMINI_API_KEY,
        modelVersion:  process.env.GEMINI_MODEL_VERSION ?? 'gemini-2.0-flash',
        promptVersion: process.env.PRIYA_PROMPT_VERSION ?? 'v1',
      });

      await pool.query(
        `UPDATE cases SET
           agent_output = $1,
           model_version = $2,
           prompt_version = $3,
           context_hash = $4
         WHERE case_id = $5`,
        [
          JSON.stringify({ ...lexaOutput, priya: priyaResult }),
          priyaResult.modelVersion,
          priyaResult.promptVersion,
          priyaResult.promptHash,
          caseId,
        ]);

      let chainResult = null;
      try {
        const contract = await getContract();
        const eventJson = JSON.stringify({
          schemaVersion: 1,
          eventId: uuidv4().replace(/-/g, '').slice(0, 24),
          eventType: 'AML_DECISION',
          subjectRef: caseRow.subject_ref,
          decision: priyaResult.decision,
          riskBand: lexaOutput.alertLevel,
          recordHash: recordHash(priyaResult, secretOrDefault('RECORD_HASH_SECRET')),
          contextHash: priyaResult.promptHash,
          modelVersion: priyaResult.modelVersion,
          promptVersion: priyaResult.promptVersion,
        });
        const bytes = await contract.submitTransaction('LogComplianceEvent', eventJson);
        chainResult = JSON.parse(Buffer.from(bytes).toString());
      } catch (err) {
        console.warn(`[agents/priya] Fabric anchor failed: ${err.message}`);
        chainResult = { error: err.message };
      }

      res.json({
        caseId,
        priya:         priyaResult,
        chainAnchored: Boolean(chainResult && !chainResult.error),
        chainResult,
      });
    } catch (err) { next(err); }
  });

module.exports = router;
