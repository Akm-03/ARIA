'use strict';
/**
 * scripts/evaluate.js — Precision / Recall evaluation
 *
 * Usage (from project root in WSL2):
 *   node backend/scripts/evaluate.js
 *   node backend/scripts/evaluate.js --window 2022-09-01/2022-09-02
 *
 * Outputs a formatted table to stdout and writes backend/eval_report.json.
 *
 * Requires:
 *   DATABASE_URL env var pointing at the AML Postgres instance.
 */

require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env') });

const { Pool }  = require('pg');
const fs        = require('fs');
const path      = require('path');

// ── Parse CLI args ───────────────────────────────────────────────────────────
let windowStart = null;
let windowEnd   = null;

const args = process.argv.slice(2);
const windowIdx = args.indexOf('--window');
if (windowIdx !== -1 && args[windowIdx + 1]) {
  const parts = args[windowIdx + 1].split('/');
  if (parts.length !== 2) {
    console.error('--window must be in the form YYYY-MM-DD/YYYY-MM-DD');
    process.exit(1);
  }
  [windowStart, windowEnd] = parts;
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });

  try {
    // 1. Load all positive tx_ids from eval.ground_truth
    let gtQuery = `
      SELECT transaction_id::bigint AS tx_id
      FROM eval.ground_truth
      WHERE is_laundering = true
    `;
    const gtParams = [];

    if (windowStart && windowEnd) {
      gtQuery += ` AND timestamp >= $1::timestamptz AND timestamp < $2::timestamptz`;
      gtParams.push(windowStart, windowEnd);
    }

    const { rows: gtRows } = await pool.query(gtQuery, gtParams);
    const gtPositives = new Set(gtRows.map(r => String(r.tx_id)));

    // 2. Load all tx_ids referenced in the cases table
    //    tx_ids column is bigint[] — unnest to individual rows
    let casesQuery = `
      SELECT DISTINCT unnest(tx_ids)::bigint AS tx_id
      FROM cases
    `;
    const casesParams = [];

    if (windowStart && windowEnd) {
      casesQuery = `
        SELECT DISTINCT unnest(tx_ids)::bigint AS tx_id
        FROM cases
        WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz
      `;
      casesParams.push(windowStart, windowEnd);
    }

    const { rows: caseRows } = await pool.query(casesQuery, casesParams);
    const detectedTxIds = new Set(caseRows.map(r => String(r.tx_id)));

    // 3. Compute TP / FP / FN
    let TP = 0, FP = 0, FN = 0;

    for (const id of detectedTxIds) {
      if (gtPositives.has(id)) TP++;
      else                       FP++;
    }
    for (const id of gtPositives) {
      if (!detectedTxIds.has(id)) FN++;
    }

    // TN = all transactions that are neither positives nor detected
    // We query the total to compute it properly
    let totalQuery = `SELECT COUNT(*)::bigint AS total FROM transactions`;
    const totalParams = [];
    if (windowStart && windowEnd) {
      totalQuery += ` WHERE timestamp >= $1::timestamptz AND timestamp < $2::timestamptz`;
      totalParams.push(windowStart, windowEnd);
    }
    const { rows: totalRows } = await pool.query(totalQuery, totalParams);
    const totalTx = Number(totalRows[0].total);
    const TN = totalTx - TP - FP - FN;

    const precision = (TP + FP) > 0 ? TP / (TP + FP) : 0;
    const recall    = (TP + FN) > 0 ? TP / (TP + FN) : 0;
    const f1        = (precision + recall) > 0
      ? 2 * precision * recall / (precision + recall)
      : 0;

    // 4. Build report object
    const report = {
      generatedAt:    new Date().toISOString(),
      window:         windowStart ? `${windowStart}/${windowEnd}` : 'all time',
      counts: { TP, FP, FN, TN, totalTransactions: totalTx },
      groundTruthPositives: gtPositives.size,
      detectedBySystem:     detectedTxIds.size,
      metrics: {
        precision: +precision.toFixed(4),
        recall:    +recall.toFixed(4),
        f1:        +f1.toFixed(4),
      },
    };

    // 5. Print formatted table
    const pad = (s, n) => String(s).padEnd(n);
    const rpad = (s, n) => String(s).padStart(n);

    console.log('');
    console.log('╔══════════════════════════════════════════════════╗');
    console.log('║           ARIA AML — Evaluation Report           ║');
    console.log('╠══════════════════════════════════════════════════╣');
    console.log(`║  Window   : ${pad(report.window, 38)}║`);
    console.log(`║  Generated: ${pad(report.generatedAt, 38)}║`);
    console.log('╠══════════════════════════════════════════════════╣');
    console.log(`║  ${pad('Ground truth positives', 25)} ${rpad(gtPositives.size, 10)}      ║`);
    console.log(`║  ${pad('Detected by system',     25)} ${rpad(detectedTxIds.size, 10)}      ║`);
    console.log(`║  ${pad('Total transactions',      25)} ${rpad(totalTx, 10)}      ║`);
    console.log('╠══════════════════════════════════════════════════╣');
    console.log(`║  ${pad('True  Positives (TP)',    25)} ${rpad(TP, 10)}      ║`);
    console.log(`║  ${pad('False Positives (FP)',    25)} ${rpad(FP, 10)}      ║`);
    console.log(`║  ${pad('False Negatives (FN)',    25)} ${rpad(FN, 10)}      ║`);
    console.log(`║  ${pad('True  Negatives (TN)',    25)} ${rpad(TN, 10)}      ║`);
    console.log('╠══════════════════════════════════════════════════╣');
    console.log(`║  ${pad('Precision',               25)} ${rpad(precision.toFixed(4), 10)}      ║`);
    console.log(`║  ${pad('Recall',                  25)} ${rpad(recall.toFixed(4), 10)}      ║`);
    console.log(`║  ${pad('F1 Score',                25)} ${rpad(f1.toFixed(4), 10)}      ║`);
    console.log('╚══════════════════════════════════════════════════╝');
    console.log('');

    // 6. Write JSON report
    const reportPath = path.resolve(__dirname, '..', 'eval_report.json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(`Report saved to ${reportPath}`);

  } finally {
    await pool.end();
  }
}

main().catch(err => {
  console.error('evaluate.js error:', err.message);
  process.exit(1);
});
