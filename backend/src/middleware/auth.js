'use strict';
/**
 * middleware/auth.js — JWT role enforcement
 *
 * Expected JWT payload:
 *   { sub: "<userId>", org: "Org1MSP"|"Org2MSP"|"Org3MSP",
 *     role: "BANK_A"|"BANK_B"|"REGULATOR", iat, exp }
 *
 * Usage in routes:
 *   router.post('/anchor', requireRole('BANK_A', 'BANK_B'), handler)
 *   router.get('/event/:id', requireRole('BANK_A','BANK_B','REGULATOR'), handler)
 */

const jwt = require('jsonwebtoken');

const SECRET = process.env.JWT_SECRET;
if (!SECRET) throw new Error('JWT_SECRET is not set');

const ORG_TO_ROLE = {
  Org1MSP: 'BANK_A',
  Org2MSP: 'BANK_B',
  Org3MSP: 'REGULATOR',
};

/** Validates Bearer token and attaches req.user = { sub, org, role } */
function authMiddleware(req, res, next) {
  const header = req.headers.authorization ?? '';
  if (!header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing Bearer token' });
  }
  const token = header.slice(7);
  try {
    const payload = jwt.verify(token, SECRET, { algorithms: ['HS256'] });
    if (!ORG_TO_ROLE[payload.org]) {
      return res.status(403).json({ error: 'Unknown org in token' });
    }
    req.user = { sub: payload.sub, org: payload.org, role: payload.role ?? ORG_TO_ROLE[payload.org] };
    next();
  } catch (err) {
    return res.status(401).json({ error: `Invalid token: ${err.message}` });
  }
}

/** Factory: returns middleware that only passes through if the caller's role is in allowedRoles */
function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ error: `Role ${req.user.role} is not allowed here` });
    }
    next();
  };
}

/** Dev-only: generate a token for testing */
function issueToken(sub, org) {
  if (process.env.NODE_ENV === 'production') throw new Error('Not in production');
  return jwt.sign({ sub, org, role: ORG_TO_ROLE[org] }, SECRET, {
    algorithm: 'HS256', expiresIn: '8h',
  });
}

module.exports = { authMiddleware, requireRole, issueToken };
module.exports.default = authMiddleware; // so app.js can use `require('./middleware/auth')` directly
