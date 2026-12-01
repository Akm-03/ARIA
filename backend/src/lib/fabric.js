'use strict';
/**
 * lib/fabric.js — Fabric Gateway client, one per org
 *
 * Env vars (all required):
 *   FABRIC_ORG              Org1MSP | Org2MSP | Org3MSP
 *   FABRIC_CHANNEL          aria-channel
 *   FABRIC_CHAINCODE        aria
 *   FABRIC_PEER_ENDPOINT    host:port of the peer gRPC endpoint
 *   FABRIC_TLS_CERT         absolute path to peer TLS CA cert PEM
 *   FABRIC_IDENTITY_CERT    absolute path to user signing cert PEM
 *   FABRIC_IDENTITY_KEY     absolute path to user private key PEM
 *
 * Usage:
 *   const { getContract } = require('./fabric');
 *   const contract = await getContract();          // cached singleton
 *   const result   = await contract.submitTransaction('LogComplianceEvent', JSON.stringify(event));
 *   const data     = await contract.evaluateTransaction('GetEvent', eventId);
 */

const fs      = require('fs');
const path    = require('path');
const grpc    = require('@grpc/grpc-js');
const { connect, Identity, Signer, signers } = require('@hyperledger/fabric-gateway');
const crypto  = require('crypto');

let _gateway = null;
let _network = null;
let _contract = null;

function readEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Fabric config error: ${name} is not set`);
  return v;
}

async function buildGateway() {
  const peerEndpoint  = readEnv('FABRIC_PEER_ENDPOINT');
  const tlsCertPath   = readEnv('FABRIC_TLS_CERT');
  const identityCert  = readEnv('FABRIC_IDENTITY_CERT');
  const identityKey   = readEnv('FABRIC_IDENTITY_KEY');
  const mspId         = readEnv('FABRIC_ORG');

  // ── TLS credentials ───────────────────────────────────────────────────────
  const tlsCert   = fs.readFileSync(tlsCertPath);
  const tlsCreds  = grpc.credentials.createSsl(tlsCert);
  const client    = new grpc.Client(peerEndpoint, tlsCreds, {
    'grpc.ssl_target_name_override': 'peer0.' + mspId.replace('MSP', '').toLowerCase() + '.example.com',
    'grpc.keepalive_time_ms':        30000,
    'grpc.keepalive_timeout_ms':     20000,
    'grpc.keepalive_permit_without_calls': 1,
  });

  // ── Identity + signer ────────────────────────────────────────────────────
  const certPem = fs.readFileSync(identityCert);
  const keyPem  = fs.readFileSync(identityKey);

  const identity = { mspId, credentials: certPem };
  const privateKey = crypto.createPrivateKey(keyPem);
  const signer    = signers.newPrivateKeySigner(privateKey);

  // ── Connect ───────────────────────────────────────────────────────────────
  _gateway = connect({ client, identity, signer });
  _network  = _gateway.getNetwork(readEnv('FABRIC_CHANNEL'));
  _contract = _network.getContract(readEnv('FABRIC_CHAINCODE'));

  console.log(`[fabric] Connected to ${peerEndpoint} as ${mspId}`);
  return _contract;
}

/** Returns the cached contract (creates it on first call). */
async function getContract() {
  if (_contract) return _contract;
  return buildGateway();
}

/** Graceful shutdown — call on SIGTERM/SIGINT */
function closeGateway() {
  if (_gateway) {
    _gateway.close();
    _gateway = null; _network = null; _contract = null;
  }
}

process.on('SIGTERM', closeGateway);
process.on('SIGINT',  closeGateway);

module.exports = { getContract, closeGateway };
