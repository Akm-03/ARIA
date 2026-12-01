'use strict';
/**
 * scripts/replayer.js — Transaction replayer
 *
 * Reads transactions from Postgres in chronological order and runs Tier-1
 * detection on every unique account that has new activity.  When a rule
 * fires it calls POST /compliance/anchor automatically.
 *
 * Usage (from project root, inside WSL2):
 *   DATABASE_URL=... SUBJECT_REF_SECRET=... RECORD_HASH_SECRET=... \
 *   CONTEXT_HASH_SECRET=... BACKEND_URL=http://localhost:3000 \
 *   REPLAY_TOKEN=<JWT for BANK_A or BANK_B> \
 *   node backend/scripts/replayer.js [--from 2022-09-01] [--to 2022-09-02] [--dry-run]
 *
 * With --dry-run it prints alerts without anchoring.
 */

const { Pool }     = require('pg');
const { runTier1 } = require('../src/lib/detection/tier1');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const args = process.argv.slice(2);
const fromDate  = args[args.indexOf('--from') + 1] ?? '2022-09-01';
const toDate    = args[args.indexOf('--to')   + 1] ?? '2022-09-03';
const dryRun    = args.includes('--dry-run');
const backendUrl = process.env.BACKEND_URL ?? 'http://localhost:3000';
const token      = process.env.REPLAY_TOKEN;

if (!dryRun && !token) {
  console.error('REPLAY_TOKEN is required unless --dry-run is set');
  process.exit(1);
}

const PAGE = 500; // accounts per batch

(async () => {
  console.log(`Replaying ${fromDate} → ${toDate}${dryRun ? ' [DRY RUN]' : ''}`);

  // Distinct accounts active in the window
  const { rows: accounts } = await pool.query(`
    SELECT DISTINCT from_account AS account_id FROM transactions
    WHERE ts >= $1 AND ts < $2
    UNION
    SELECT DISTINCT to_account FROM transactions
    WHERE ts >= $1 AND ts < $2
    ORDER BY account_id
  `, [fromDate, toDate]);

  console.log(`Checking ${accounts.length} accounts...`);

  let alerts = 0;
  for (let i = 0; i < accounts.length; i += PAGE) {
    const batch = accounts.slice(i, i + PAGE);
    await Promise.all(batch.map(async ({ account_id }) => {
      const result = await runTier1(pool, account_id);
      if (!result.triggered) return;

      alerts++;
      const summary = result.rules
        .filter(r => r.triggered)
        .map(r => r.ruleId)
        .join(', ');
      console.log(`  ALERT  ${account_id}  [${summary}]`);

      if (dryRun) return;

      // Look up national_id for this account
      const { rows: [acct] } = await pool.query(
        `SELECT a.national_id, a.org FROM accounts a WHERE a.account_id = $1`, [account_id]);
      if (!acct?.national_id) return;

      await fetch(`${backendUrl}/compliance/anchor`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          eventType:         'TYPOLOGY_ALERT',
          subjectNationalId: acct.national_id,
          decision:          'ALERT',
          riskBand:          result.rules.some(r => r.ruleId === 'R3_STRUCTURING' && r.triggered)
                               ? 'HIGH' : 'MEDIUM',
          tier1Features: result.features,
        }),
      }).then(r => r.json()).then(j => console.log('    anchored:', j.eventId));
    }));
    process.stdout.write(`\r  processed ${Math.min(i + PAGE, accounts.length)}/${accounts.length}...`);
  }

  console.log(`\n\nDone. ${alerts} alerts generated.`);
  await pool.end();
})().catch(e => { console.error(e); process.exit(1); });
