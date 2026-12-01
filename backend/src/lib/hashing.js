'use strict';
/**
 * hashing.js — deterministic HMAC helpers for ARIA
 *
 * subjectRef(id, secret)
 *   Produces the 64-hex HMAC-SHA256 that is stored in customers.subject_ref
 *   and used as subjectRef in every chaincode event.  The input is the
 *   customer_id UUID (string).  The secret is a 32+ byte random value kept
 *   in the SUBJECT_REF_SECRET env variable — never committed to source.
 *
 * recordHash(payload, secret)
 *   Produces the 64-hex HMAC-SHA256 of a JSON-stringified payload object.
 *   Used for the recordHash field in LogComplianceEvent.
 *
 * contextHash(items, secret)
 *   Produces the 64-hex HMAC-SHA256 of a stable JSON encoding of the
 *   context array/object (tx IDs, feature vector, etc.).
 *   Used for the contextHash field in LogComplianceEvent.
 */

const crypto = require('crypto');

/**
 * @param {string} id     - e.g. customer UUID
 * @param {string} secret - SUBJECT_REF_SECRET value
 * @returns {string} 64-char lowercase hex
 */
function subjectRef(id, secret) {
  if (!secret) throw new Error('SUBJECT_REF_SECRET is not set');
  return crypto.createHmac('sha256', secret).update(String(id)).digest('hex');
}

/**
 * @param {object|string} payload - will be JSON.stringify-ed if object
 * @param {string} secret
 * @returns {string} 64-char lowercase hex
 */
function recordHash(payload, secret) {
  if (!secret) throw new Error('RECORD_HASH_SECRET is not set');
  const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

/**
 * Stable hash of an arbitrary context (arrays, objects, primitives).
 * Keys are sorted so { a:1, b:2 } and { b:2, a:1 } produce the same hash.
 *
 * @param {any} context
 * @param {string} secret
 * @returns {string} 64-char lowercase hex
 */
function contextHash(context, secret) {
  if (!secret) throw new Error('CONTEXT_HASH_SECRET is not set');
  const stable = JSON.stringify(context, Object.keys(context ?? {}).sort());
  return crypto.createHmac('sha256', secret).update(stable).digest('hex');
}

module.exports = { subjectRef, recordHash, contextHash };
