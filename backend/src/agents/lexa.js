'use strict';
/**
 * agents/lexa.js — LEXA: Cross-Bank Intelligence Agent (Agent 2)
 *
 * Enriches a KIRAN output with:
 *   - Cross-bank Fabric events for the subject (via GetEventsBySubject)
 *     or local Postgres cases fallback when Fabric gateway is offline
 *   - National-ID matches across both orgs in Postgres
 *   - Combined risk score (0-100)
 */

const ALERT_BASE_SCORE = { HIGH: 60, MEDIUM: 35, LOW: 10 };

/**
 * Run LEXA cross-bank enrichment.
 *
 * @param {import('pg').Pool} pool
 * @param {object|null} fabricContract — result of getContract() from lib/fabric.js, or null
 * @param {object} kiranOutput         — full object returned by runKiran()
 * @returns {Promise<object>}
 */
async function runLexa(pool, fabricContract, kiranOutput) {
  const { subjectRef: sRef, alertLevel } = kiranOutput;

  // ── 1. Fabric: GetEventsBySubject (with Postgres fallback) ─────────────────
  let otherBankEvents = [];
  let fabricAvailable = false;

  if (fabricContract) {
    try {
      const bytes = await fabricContract.evaluateTransaction('GetEventsBySubject', sRef);
      const all = JSON.parse(Buffer.from(bytes).toString());
      otherBankEvents = Array.isArray(all) ? all : (all ? [all] : []);
      fabricAvailable = true;
    } catch (err) {
      console.warn(`[LEXA] GetEventsBySubject failed for ${sRef}: ${err.message}`);
    }
  }

  // ── 2. Postgres: national_id cross-bank match & local event fallback ───────
  let sharedNationalId = null;
  let crossBankMatch   = false;

  try {
    const subjectRow = await pool.query(
      `SELECT national_id, org
       FROM customers
       WHERE subject_ref = $1
       LIMIT 1`,
      [sRef],
    );

    if (subjectRow.rows.length) {
      const { national_id, org } = subjectRow.rows[0];

      const matchRow = await pool.query(
        `SELECT national_id, org, subject_ref
         FROM customers
         WHERE national_id = $1
           AND org <> $2
         LIMIT 1`,
        [national_id, org],
      );

      if (matchRow.rows.length) {
        crossBankMatch   = true;
        sharedNationalId = national_id;

        // If Fabric wasn't queried, check local cases for the partner bank's subject_ref
        if (!fabricAvailable && matchRow.rows[0].subject_ref) {
          const { rows: localCases } = await pool.query(
            `SELECT chain_tx_id AS "eventId", event_type AS "eventType", org AS "orgId",
                    review_status, created_at AS "createdAt"
             FROM cases
             WHERE subject_ref = $1
             ORDER BY created_at DESC
             LIMIT 10`,
            [matchRow.rows[0].subject_ref],
          );
          otherBankEvents = localCases;
        }
      }
    }
  } catch (err) {
    console.warn(`[LEXA] National-ID cross-bank query failed: ${err.message}`);
  }

  // ── 3. Combined risk score ──────────────────────────────────────────────────
  const base       = ALERT_BASE_SCORE[alertLevel] ?? 10;
  const crossBonus = crossBankMatch ? 20 : 0;
  const eventBonus = Math.min(otherBankEvents.length * 5, 20);
  const combinedRiskScore = Math.min(base + crossBonus + eventBonus, 100);

  return {
    ...kiranOutput,
    crossBankMatch,
    otherBankEvents,
    sharedNationalId,
    combinedRiskScore,
    fabricAvailable,
  };
}

module.exports = { runLexa };
