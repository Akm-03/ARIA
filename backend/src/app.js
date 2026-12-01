'use strict';
/**
 * src/app.js — ARIA backend entry point
 */

const fs   = require('fs');
const path = require('path');

// Auto-load .env if present (works whether started from repo root or backend/)
for (const candidate of [
  path.resolve(__dirname, '..', '.env'),
  path.resolve(__dirname, '..', '..', '.env'),
]) {
  if (fs.existsSync(candidate)) {
    const lines = fs.readFileSync(candidate, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      if (!(key in process.env)) process.env[key] = val;
    }
    break;
  }
}

if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'aria_dev_jwt_secret_fallback_32_chars_long';
}

const express = require('express');
const { Pool }  = require('pg');

const { authMiddleware, issueToken } = require('./middleware/auth');
const complianceRouter   = require('./routes/compliance');
const healthRouter       = require('./routes/health');
const kycRouter          = require('./routes/kyc');
const reviewRouter       = require('./routes/review');
const evalRouter         = require('./routes/eval');
const agentsRouter       = require('./routes/agents');
const workbenchRouter    = require('./routes/workbench');

const app  = express();
const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://aria:change_me_locally@localhost:5433/aria',
});

app.use(express.json());

// CORS — allow frontend to call backend from file:// or localhost
app.use((_req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  if (_req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.locals.pool = pool;

// Safe non-destructive schema upgrades for cases metadata
(async () => {
  try {
    await pool.query(`
      ALTER TABLE cases ADD COLUMN IF NOT EXISTS original_record_hash text;
      ALTER TABLE cases ADD COLUMN IF NOT EXISTS reviewer_note text;
      ALTER TABLE cases ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;
    `);
  } catch (err) {
    console.warn('[startup] Schema check skipped:', err.message);
  }
})();

// ── Dev Token Endpoint (non-production only) ───────────────────────────────
const ROLE_TO_ORG = {
  BANK_A:    'Org1MSP',
  BANK_B:    'Org2MSP',
  REGULATOR: 'Org3MSP',
};

app.post('/auth/dev-token', (req, res) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(403).json({ error: 'Disabled in production' });
  }
  const role = req.body?.role || 'BANK_A';
  const org  = req.body?.org  || ROLE_TO_ORG[role] || 'Org1MSP';
  const sub  = req.body?.sub  || `officer-${role.toLowerCase()}`;
  const token = issueToken(sub, org);
  res.json({ token, org, role: role in ROLE_TO_ORG ? role : 'BANK_A', sub });
});

// ── API Routes ─────────────────────────────────────────────────────────────
app.use('/health',     healthRouter);
app.use('/compliance', authMiddleware, complianceRouter);
app.use('/kyc',        authMiddleware, kycRouter);
app.use('/review',     authMiddleware, reviewRouter);
app.use('/eval',       authMiddleware, evalRouter);
app.use('/agents',     authMiddleware, agentsRouter);
app.use('/workbench',  authMiddleware, workbenchRouter);

// ── Static Frontend ────────────────────────────────────────────────────────
const frontendDir = path.resolve(__dirname, '..', '..', 'frontend');
if (fs.existsSync(frontendDir)) {
  app.use(express.static(frontendDir));
}

// ── 404 / error handlers ───────────────────────────────────────────────────
app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(err.status ?? 500).json({ error: err.message ?? 'Internal error' });
});

const PORT = process.env.PORT ?? 3000;
app.listen(PORT, () => console.log(`ARIA backend & UI listening on http://localhost:${PORT}`));

module.exports = app;
