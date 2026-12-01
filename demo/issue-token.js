#!/usr/bin/env node
/**
 * ARIA AML Platform — Demo JWT Issuer
 *
 * Usage:
 *   node demo/issue-token.js <org> <userId> [role]
 *
 * Examples:
 *   node demo/issue-token.js Org1MSP auditor1
 *   node demo/issue-token.js Org2MSP user2 REGULATOR
 *   node demo/issue-token.js Org1MSP svc-replayer BANK_A
 *
 * Org → role mapping (default):
 *   Org1MSP → BANK_A
 *   Org2MSP → BANK_B
 *   RegulatorMSP → REGULATOR
 *
 * Prints the JWT to stdout so it can be captured: TOKEN=$(node demo/issue-token.js ...)
 */

'use strict';

const path = require('path');

// Load .env from project root
const dotenvPath = path.resolve(__dirname, '..', '.env');
try {
  require('fs').accessSync(dotenvPath);
  // Manual minimal dotenv parsing (avoid adding a dependency)
  const lines = require('fs').readFileSync(dotenvPath, 'utf8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx < 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    // Strip surrounding quotes
    if ((val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
} catch (_) {
  // .env not found — rely on existing env vars
}

// Try to use the project's auth middleware if it exports issueToken
let issueToken;
const authPath = path.resolve(__dirname, '..', 'backend', 'src', 'middleware', 'auth.js');
try {
  const auth = require(authPath);
  if (typeof auth.issueToken === 'function') {
    issueToken = auth.issueToken;
  }
} catch (_) {
  // auth.js not found or doesn't export issueToken — use inline impl below
}

// Inline JWT issuer (HS256) — no external deps required
if (!issueToken) {
  const crypto = require('crypto');

  function base64url(buf) {
    return buf.toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  issueToken = function issueToken(payload, secret, expiresInSeconds) {
    const header = { alg: 'HS256', typ: 'JWT' };
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iat: now,
      exp: now + (expiresInSeconds || 86400 * 7), // 7 days default
      ...payload,
    };
    const headerB64  = base64url(Buffer.from(JSON.stringify(header)));
    const payloadB64 = base64url(Buffer.from(JSON.stringify(claims)));
    const sigInput   = `${headerB64}.${payloadB64}`;
    const sig = crypto.createHmac('sha256', secret).update(sigInput).digest();
    return `${sigInput}.${base64url(sig)}`;
  };
}

// ── Main ──────────────────────────────────────────────────────────────────────

const ORG_ROLE_MAP = {
  Org1MSP:      'BANK_A',
  Org2MSP:      'BANK_B',
  RegulatorMSP: 'REGULATOR',
};

const args = process.argv.slice(2);
if (args.length < 2) {
  console.error('Usage: node demo/issue-token.js <org> <userId> [role]');
  console.error('  org:    Org1MSP | Org2MSP | RegulatorMSP');
  console.error('  userId: any string, e.g. auditor1');
  console.error('  role:   BANK_A | BANK_B | REGULATOR (optional, inferred from org)');
  process.exit(1);
}

const org    = args[0];
const userId = args[1];
const role   = args[2] || ORG_ROLE_MAP[org] || 'BANK_A';

const secret = process.env.JWT_SECRET;
if (!secret) {
  console.error('Error: JWT_SECRET is not set. Add it to .env or export it.');
  process.exit(1);
}

const payload = {
  sub:    userId,
  org:    org,
  role:   role,
  userId: userId,
};

try {
  const token = issueToken(payload, secret, 86400 * 7); // 7-day token
  process.stdout.write(token + '\n');
} catch (err) {
  console.error('Failed to issue token:', err.message);
  process.exit(1);
}
