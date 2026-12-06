'use strict';
// Loads the one outside library the pairing code needs (@noble/curves, ed25519 module with RistrettoPoint).
// Hashes, HMAC, HKDF and AES-GCM come from node:crypto.

const ed = require('@noble/curves/ed25519');
if (!ed || !ed.RistrettoPoint || typeof ed.RistrettoPoint.hashToCurve !== 'function') {
  throw new Error('deps: @noble/curves ed25519 with RistrettoPoint is required');
}

module.exports = { RistrettoPoint: ed.RistrettoPoint };
