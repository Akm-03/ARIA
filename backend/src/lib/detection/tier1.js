'use strict';
/**
 * lib/detection/tier1.js — Rule-based AML detection (Tier 1)
 *
 * Input:  a subject_ref (or account_id), a Postgres pool, a time window
 * Output: { triggered: bool, rules: [...], features: {...} }
 *
 * Rules implemented:
 *   R1  High-velocity: >10 transactions within any 24-hour window
 *   R2  Round-trip:    outbound payment followed by near-equal inbound within 48 h
 *   R3  Structuring:   3+ transactions just below 10,000 in a 7-day window (classic smurfing)
 *   R4  Cross-currency fan-out: 1 inbound, 3+ outbound to different currencies same day
 *   R5  Dormant then burst: account silent >90 days then ≥5 transactions in 24 h
 *
 * Each rule returns { ruleId, triggered, evidence } so the caller can include
 * it in tier1Features for the chaincode anchor.
 */

const RULES = [
  {
    ruleId: 'R1_HIGH_VELOCITY',
    description: 'More than 10 transactions in any 24-hour window',
    async check(pool, accountId) {
      const { rows } = await pool.query(`
        WITH windows AS (
          SELECT ts, count(*) OVER (
            ORDER BY ts
            RANGE BETWEEN INTERVAL '24 hours' PRECEDING AND CURRENT ROW
          ) AS cnt
          FROM transactions
          WHERE from_account = $1 OR to_account = $1
        )
        SELECT max(cnt) AS peak FROM windows
      `, [accountId]);
      const peak = Number(rows[0]?.peak ?? 0);
      return { ruleId: 'R1_HIGH_VELOCITY', triggered: peak > 10, evidence: { peak24h: peak } };
    },
  },

  {
    ruleId: 'R2_ROUND_TRIP',
    description: 'Outbound payment followed by near-equal inbound within 48 h',
    async check(pool, accountId) {
      const { rows } = await pool.query(`
        SELECT out.tx_id AS out_id, in_.tx_id AS in_id,
               out.amount_paid AS out_amt, in_.amount_received AS in_amt,
               extract(epoch FROM (in_.ts - out.ts))/3600 AS lag_h
        FROM transactions out
        JOIN transactions in_
          ON in_.to_account   = out.from_account
         AND in_.ts           BETWEEN out.ts AND out.ts + INTERVAL '48 hours'
         AND abs(in_.amount_received - out.amount_paid) / nullif(out.amount_paid, 0) < 0.02
         AND in_.from_account <> out.from_account
        WHERE out.from_account = $1
        LIMIT 5
      `, [accountId]);
      return { ruleId: 'R2_ROUND_TRIP', triggered: rows.length > 0, evidence: { matches: rows } };
    },
  },

  {
    ruleId: 'R3_STRUCTURING',
    description: '3+ transactions just below 10,000 in a 7-day window',
    async check(pool, accountId) {
      const { rows } = await pool.query(`
        SELECT date_trunc('day', ts) AS day, count(*) AS cnt, sum(amount_paid) AS total
        FROM transactions
        WHERE from_account = $1
          AND amount_paid BETWEEN 8000 AND 9999
        GROUP BY 1
        HAVING count(*) >= 3
        ORDER BY cnt DESC
        LIMIT 5
      `, [accountId]);
      return { ruleId: 'R3_STRUCTURING', triggered: rows.length > 0, evidence: { windows: rows } };
    },
  },

  {
    ruleId: 'R4_CROSS_CURRENCY_FANOUT',
    description: '1 inbound, 3+ outbound to different currencies same day',
    async check(pool, accountId) {
      const { rows } = await pool.query(`
        SELECT d, inbound_cnt, outbound_currencies
        FROM (
          SELECT date_trunc('day', ts) AS d,
                 count(*) FILTER (WHERE to_account = $1)   AS inbound_cnt,
                 array_agg(DISTINCT currency_paid) FILTER (WHERE from_account = $1) AS outbound_currencies
          FROM transactions
          WHERE from_account = $1 OR to_account = $1
          GROUP BY 1
        ) agg
        WHERE inbound_cnt >= 1 AND array_length(outbound_currencies, 1) >= 3
        LIMIT 5
      `, [accountId]);
      return { ruleId: 'R4_CROSS_CURRENCY_FANOUT', triggered: rows.length > 0, evidence: { days: rows } };
    },
  },

  {
    ruleId: 'R5_DORMANT_BURST',
    description: 'Account silent >90 days then ≥5 transactions in 24 h',
    async check(pool, accountId) {
      const { rows } = await pool.query(`
        WITH ordered AS (
          SELECT ts, lag(ts) OVER (ORDER BY ts) AS prev_ts
          FROM transactions
          WHERE from_account = $1 OR to_account = $1
        ),
        gaps AS (
          SELECT ts AS burst_start
          FROM ordered
          WHERE extract(epoch FROM (ts - prev_ts))/86400 > 90
        ),
        bursts AS (
          SELECT g.burst_start,
                 count(*) FILTER (
                   WHERE t.ts BETWEEN g.burst_start AND g.burst_start + INTERVAL '24 hours'
                 ) AS tx_in_24h
          FROM gaps g
          JOIN transactions t
            ON (t.from_account = $1 OR t.to_account = $1)
           AND t.ts BETWEEN g.burst_start AND g.burst_start + INTERVAL '24 hours'
          GROUP BY g.burst_start
        )
        SELECT * FROM bursts WHERE tx_in_24h >= 5 LIMIT 5
      `, [accountId]);
      return { ruleId: 'R5_DORMANT_BURST', triggered: rows.length > 0, evidence: { bursts: rows } };
    },
  },
];

/**
 * Run all Tier-1 rules against an account.
 *
 * @param {Pool}   pool      - pg Pool
 * @param {string} accountId - e.g. "3:ACC001234"
 * @returns {Promise<{ triggered: boolean, rules: object[], features: object }>}
 */
async function runTier1(pool, accountId) {
  const results = await Promise.all(RULES.map(r => r.check(pool, accountId)));
  const triggered = results.some(r => r.triggered);
  const features  = Object.fromEntries(results.map(r => [r.ruleId, r.evidence]));
  return { triggered, rules: results, features };
}

module.exports = { runTier1, RULES };
