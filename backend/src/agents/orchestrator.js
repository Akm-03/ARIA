'use strict';
/**
 * agents/orchestrator.js — Pipeline State Machine
 *
 * Runs KIRAN → LEXA → (optionally) PRIYA → ANCHORING → DONE
 *
 * States:
 *   IDLE → KIRAN_RUNNING → LEXA_RUNNING → PRIYA_RUNNING → ANCHORING → DONE
 *                                                       ↘ (skipPriya)  ↗
 *   Any state can transition to → ERROR
 *
 * Usage:
 *   const { runPipeline } = require('./orchestrator');
 *   const result = await runPipeline(pool, accountId, {
 *     skipPriya:    false,
 *     fabricContract,       // from getContract()
 *     geminiApiKey,
 *     modelVersion,
 *     promptVersion,
 *     anchorFn,             // async (payload) => anchored event
 *   });
 */

const { runTier1 }     = require('../lib/detection/tier1');
const { runKiran }     = require('./kiran');
const { runLexa }      = require('./lexa');
const { runPriya }     = require('./priya');

/**
 * Create an initial pipeline state object.
 * @param {string} accountId
 * @returns {object}
 */
function createState(accountId) {
  return {
    accountId,
    state:       'IDLE',
    transitions: [],
    startedAt:   new Date().toISOString(),
    tier1:       null,
    kiran:       null,
    lexa:        null,
    priya:       null,
    anchor:      null,
    error:       null,
    finishedAt:  null,
  };
}

/**
 * Transition the state machine and log the transition.
 * @param {object} ctx   — mutable state object
 * @param {string} next  — next state name
 * @param {object} [data] — optional data to merge into ctx
 */
function transition(ctx, next, data = {}) {
  const prev = ctx.state;
  ctx.state = next;
  const entry = { from: prev, to: next, at: new Date().toISOString() };
  if (data.error) entry.error = data.error;
  ctx.transitions.push(entry);
  console.log(`[orchestrator] ${prev} → ${next}`, data.error ? `| error: ${data.error}` : '');
  Object.assign(ctx, data);
}

/**
 * Run the full KIRAN → LEXA → PRIYA pipeline.
 *
 * @param {import('pg').Pool} pool
 * @param {string} accountId
 * @param {object} [options]
 * @param {boolean}  [options.skipPriya=false]       — skip PRIYA stage
 * @param {object}   [options.fabricContract]        — Fabric contract (from getContract())
 * @param {string}   [options.geminiApiKey]          — Gemini API key
 * @param {string}   [options.modelVersion]
 * @param {string}   [options.promptVersion]
 * @param {Function} [options.anchorFn]              — async fn(payload) → anchor result
 * @returns {Promise<object>}  full ctx object with all stage results and transitions
 */
async function runPipeline(pool, accountId, options = {}) {
  const {
    skipPriya     = false,
    fabricContract,
    geminiApiKey,
    modelVersion,
    promptVersion,
    anchorFn,
  } = options;

  const ctx = createState(accountId);

  // ── KIRAN ──────────────────────────────────────────────────────────────────
  transition(ctx, 'KIRAN_RUNNING');
  try {
    // Run Tier-1 detection first (KIRAN wraps it)
    const tier1Result = await runTier1(pool, accountId);
    ctx.tier1 = tier1Result;

    const kiranOutput = await runKiran(pool, accountId, tier1Result);
    ctx.kiran = kiranOutput;
  } catch (err) {
    transition(ctx, 'ERROR', { error: err.message });
    ctx.finishedAt = new Date().toISOString();
    return ctx;
  }

  // ── LEXA ───────────────────────────────────────────────────────────────────
  transition(ctx, 'LEXA_RUNNING');
  try {
    const lexaOutput = await runLexa(pool, fabricContract || null, ctx.kiran);
    ctx.lexa = lexaOutput;
  } catch (err) {
    transition(ctx, 'ERROR', { error: err.message });
    ctx.finishedAt = new Date().toISOString();
    return ctx;
  }

  // ── PRIYA (optional) ───────────────────────────────────────────────────────
  if (!skipPriya) {
    transition(ctx, 'PRIYA_RUNNING');
    try {
      const priyaOutput = await runPriya(ctx.lexa, {
        geminiApiKey,
        modelVersion,
        promptVersion,
      });
      ctx.priya = priyaOutput;
    } catch (err) {
      // PRIYA failure is non-fatal for the rest of the pipeline — log and continue
      console.warn(`[orchestrator] PRIYA failed: ${err.message}`);
      ctx.priya = { error: err.message };
      transition(ctx, 'ANCHORING', { error: `PRIYA skipped due to error: ${err.message}` });
      // reset state to ANCHORING explicitly since transition recorded the error
      ctx.state = 'ANCHORING';
    }

    if (ctx.state === 'PRIYA_RUNNING') {
      transition(ctx, 'ANCHORING');
    }
  } else {
    transition(ctx, 'ANCHORING');
  }

  // ── ANCHORING ──────────────────────────────────────────────────────────────
  if (typeof anchorFn === 'function') {
    try {
      const anchorPayload = buildAnchorPayload(ctx);
      const anchorResult  = await anchorFn(anchorPayload);
      ctx.anchor = anchorResult;
    } catch (err) {
      console.warn(`[orchestrator] Anchoring failed: ${err.message}`);
      ctx.anchor = { error: err.message };
    }
  } else {
    ctx.anchor = null; // no anchorFn provided — skip silently
  }

  // ── DONE ───────────────────────────────────────────────────────────────────
  transition(ctx, 'DONE');
  ctx.finishedAt = new Date().toISOString();
  return ctx;
}

/**
 * Build the payload sent to anchorFn from the current pipeline context.
 * Maps to the shape expected by POST /compliance/anchor.
 *
 * @param {object} ctx
 * @returns {object}
 */
function buildAnchorPayload(ctx) {
  const lexa  = ctx.lexa  ?? {};
  const kiran = ctx.kiran ?? {};
  const priya = ctx.priya ?? {};
  const tier1 = ctx.tier1 ?? {};

  // Collect tx IDs from tier1 evidence
  const txIds = [];
  for (const rule of tier1.rules ?? []) {
    if (!rule.triggered) continue;
    const ev = rule.evidence ?? {};
    if (Array.isArray(ev.matches)) {
      for (const m of ev.matches) {
        if (m.out_id) txIds.push(String(m.out_id));
        if (m.in_id)  txIds.push(String(m.in_id));
      }
    }
  }

  return {
    eventType:         'AML_DECISION',
    subjectNationalId: lexa.sharedNationalId ?? kiran.accountId,
    decision:          priya.decision ?? lexa.alertLevel ?? 'PENDING',
    riskBand:          lexa.alertLevel ?? kiran.alertLevel,
    txIds:             [...new Set(txIds)],
    tier1Features:     tier1.features ?? {},
    modelVersion:      priya.modelVersion   ?? null,
    promptVersion:     priya.promptVersion  ?? null,
  };
}

module.exports = { runPipeline };
