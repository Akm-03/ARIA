// backend/scripts/fill-subject-refs.js
//
// Fills customers.subject_ref for every row that still has NULL.
// Run once after seeding, then again after any customer import.
//
// Usage (from project root, inside WSL2):
//   SUBJECT_REF_SECRET=<32+ random bytes> \
//   DATABASE_URL=postgres://aria:change_me_locally@localhost:5433/aria \
//   node backend/scripts/fill-subject-refs.js
//
// Expected output:
//   filled 5000
//   filled 10000
//   ...
//   { total: 509993, filled: 509993, distinct_refs: 509993 }
//   300-person cross-bank check: PASS  (or FAIL with counts)

'use strict';
const { Pool } = require('pg');
const { subjectRef } = require('../src/lib/hashing');

const secret = process.env.SUBJECT_REF_SECRET;
if (!secret) { console.error('SUBJECT_REF_SECRET is not set'); process.exit(1); }

const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://aria:change_me_locally@localhost:5433/aria',
});

const BATCH = 5000;

(async () => {
  // ── 1. Fill NULLs ──────────────────────────────────────────────────────────
  let done = 0;
  for (;;) {
    const { rows } = await pool.query(
      `SELECT customer_id FROM customers
       WHERE subject_ref IS NULL ORDER BY customer_id LIMIT $1`, [BATCH]);
    if (!rows.length) break;
    await pool.query(
      `UPDATE customers c SET subject_ref = v.ref
       FROM unnest($1::uuid[], $2::text[]) AS v(id, ref)
       WHERE c.customer_id = v.id`,
      [rows.map(r => r.customer_id), rows.map(r => subjectRef(r.customer_id, secret))]);
    done += rows.length;
    process.stdout.write(`\rfilled ${done} ...`);
  }
  console.log('\n');

  // ── 2. Totals check ────────────────────────────────────────────────────────
  const { rows: [c] } = await pool.query(
    `SELECT count(*)::int         AS total,
            count(subject_ref)::int AS filled,
            count(DISTINCT subject_ref)::int AS distinct_refs
     FROM customers`);
  console.log('Totals:', c);

  if (c.total !== c.filled) {
    console.error(`FAIL: ${c.total - c.filled} rows still have NULL subject_ref`);
    await pool.end(); process.exit(1);
  }
  if (c.total !== c.distinct_refs) {
    console.error(`FAIL: ${c.total - c.distinct_refs} duplicate subject_refs detected`);
    await pool.end(); process.exit(1);
  }

  // ── 3. Cross-bank 300-person check ────────────────────────────────────────
  // The seed gave 300 people the same national_id across Org1MSP and Org2MSP.
  // After filling subject_ref (which is HMAC of customer_id, not national_id)
  // each of the 300 will have TWO distinct subject_refs — one per bank.
  // We verify via national_id: exactly 300 national_ids appear in both orgs.
  const { rows: [crossCheck] } = await pool.query(`
    SELECT count(*)::int AS shared_people
    FROM (
      SELECT national_id
      FROM customers
      GROUP BY national_id
      HAVING count(DISTINCT org) = 2
    ) t
  `);
  console.log('Cross-bank shared people:', crossCheck.shared_people);
  if (crossCheck.shared_people === 300) {
    console.log('300-person cross-bank check: PASS ✓');
  } else {
    console.error(`300-person cross-bank check: FAIL — got ${crossCheck.shared_people}`);
    await pool.end(); process.exit(1);
  }

  await pool.end();
  console.log('\nAll checks passed. Ready for Gateway module.');
})().catch(e => { console.error(e); process.exit(1); });
