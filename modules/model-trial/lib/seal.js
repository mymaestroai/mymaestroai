'use strict';
// Sealing of the real-work samples (the owner's request text and every model's answer) so they never sit in a plain file.
//
// Hybrid, Node crypto only: a random AES-256-GCM key per trial encrypts the text; that key is wrapped with the add-on's RSA-3072 PUBLIC key
// (RSA-OAEP, SHA-256). The run (run.js) only ever sees the public key, so it can seal but never open. The private key lives in the add-on
// server's own home (<home>/keys/samples-private.pem, mode 0600 in a 0700 folder); only the server's page route opens a sealed file.
// File format: JSON { v: 1, alg, wrappedKey, iv, tag, data } with base64 values. The trial id is bound in as GCM additional data.
//
// (The plan's plain input file <trialId>.samples.json is NOT sealed: it holds the owner's requests for a few seconds to minutes and
// is read and removed by run.js.)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ALG = 'RSA-OAEP-SHA256+AES-256-GCM';
const PRIVATE_NAME = 'samples-private.pem';
const PUBLIC_NAME = 'samples-public.pem';
const SEALED_SUFFIX = '.samples.sealed';
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const REMOVED_TEXT = 'The requests and answers were removed (dismissed or older than 7 days).';
const SKIPPED_TEXT = 'the sample text could not be sealed on this computer';
const SAMPLE_TOOL_NAMES = ['read_file', 'list_files', 'search_web', 'run_command', 'send_message'];

const keysDirOf = (home) => path.join(home, 'keys');
const sealedPathOf = (trialsDir, trialId) => path.join(trialsDir, trialId + SEALED_SUFFIX);

// The server's keypair, made on first need. Returns { publicPem, privatePem }.
function ensureKeypair(home) {
  const dir = keysDirOf(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const priv = path.join(dir, PRIVATE_NAME);
  const pub = path.join(dir, PUBLIC_NAME);
  let privatePem = null;
  try { privatePem = fs.readFileSync(priv, 'utf8'); crypto.createPrivateKey(privatePem); } catch { privatePem = null; }
  if (!privatePem) {
    const kp = crypto.generateKeyPairSync('rsa', { modulusLength: 3072, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    privatePem = kp.privateKey;
    fs.writeFileSync(priv, privatePem, { mode: 0o600 });
    fs.chmodSync(priv, 0o600);
  }
  const publicPem = crypto.createPublicKey(crypto.createPrivateKey(privatePem)).export({ type: 'spki', format: 'pem' });
  let have = null;
  try { have = fs.readFileSync(pub, 'utf8'); } catch { /* written below */ }
  if (have !== publicPem) { fs.writeFileSync(pub, publicPem, { mode: 0o644 }); }
  return { publicPem, privatePem };
}

// The public key file of a module home, or null when it is missing or not a usable RSA public key.
function readPublicKey(home) {
  try {
    const pem = fs.readFileSync(path.join(keysDirOf(home), PUBLIC_NAME), 'utf8');
    const k = crypto.createPublicKey(pem);
    return k.asymmetricKeyType === 'rsa' ? pem : null;
  } catch { return null; }
}
function readPrivateKey(home) {
  try { return fs.readFileSync(path.join(keysDirOf(home), PRIVATE_NAME), 'utf8'); } catch { return null; }
}

function seal(publicPem, obj, aad) {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(String(aad)));
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  const wrapped = crypto.publicEncrypt({ key: publicPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, key);
  return { v: 1, alg: ALG, wrappedKey: wrapped.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}
function unseal(privatePem, doc, aad) {
  if (!doc || doc.v !== 1 || doc.alg !== ALG) throw new Error('not a sealed samples file');
  const key = crypto.privateDecrypt({ key: privatePem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(String(doc.wrappedKey), 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(String(doc.iv), 'base64'));
  d.setAAD(Buffer.from(String(aad)));
  d.setAuthTag(Buffer.from(String(doc.tag), 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(String(doc.data), 'base64')), d.final()]).toString('utf8'));
}

// Write the sealed file exclusively, mode 0600.
function writeSealed(file, publicPem, trialId, secret) {
  fs.writeFileSync(file, JSON.stringify(seal(publicPem, secret, trialId)), { mode: 0o600, flag: 'wx' });
  fs.chmodSync(file, 0o600);
}

// Split the in-memory results: the plain copy keeps per sample only n, status, ms, tool names (fixed names or 'other') and an error count;
// everything with text in it (request, answer, detail, call arguments) goes to the secret, by model position and sample position.
function splitSamples(results) {
  const secret = { models: [] };
  let any = false;
  const models = (results.models || []).map((m) => {
    if (!Array.isArray(m.samples)) { secret.models.push(null); return m; }
    any = true;
    secret.models.push(m.samples.map((s) => ({ request: String(s.request || ''), answer: String(s.answer || ''), detail: String(s.detail || ''), args: (s.calls || []).map((c) => String((c && c.args) || '')) })));
    return { ...m, samples: m.samples.map((s) => ({ n: s.n, status: s.status, ms: s.ms, calls: (s.calls || []).map((c) => ({ name: SAMPLE_TOOL_NAMES.includes(c && c.name) ? c.name : 'other' })), errors: s.status === 'error' ? 1 : 0 })) };
  });
  return { plain: { ...results, models }, secret: any ? secret : null };
}
// The reverse, for the page: the plain results plus the opened secret.
function mergeSamples(results, secret) {
  const sec = (secret && Array.isArray(secret.models)) ? secret.models : [];
  return { ...results, models: (results.models || []).map((m, mi) => {
    if (!Array.isArray(m.samples)) return m;
    const s = Array.isArray(sec[mi]) ? sec[mi] : [];
    return { ...m, samples: m.samples.map((x, i) => ({ ...x, request: (s[i] && s[i].request) || '', answer: (s[i] && s[i].answer) || '', detail: (s[i] && s[i].detail) || '',
      calls: (x.calls || []).map((c, ci) => ({ ...c, args: (s[i] && s[i].args && s[i].args[ci]) || '' })) })) };
  }) };
}

// Delete sealed files older than 7 days (by mtime) in the trials folder; nothing else is touched. -> number removed.
function sweepSealed(trialsDir, now = Date.now()) {
  let n = 0, names = [];
  try { names = fs.readdirSync(trialsDir); } catch { return 0; }
  for (const name of names) {
    if (!name.endsWith(SEALED_SUFFIX)) continue;
    const f = path.join(trialsDir, name);
    try {
      const st = fs.lstatSync(f);
      if (st.isFile() && now - st.mtimeMs > MAX_AGE_MS) { fs.unlinkSync(f); n++; }
    } catch { /* gone already */ }
  }
  return n;
}

module.exports = { ensureKeypair, readPublicKey, readPrivateKey, seal, unseal, writeSealed, splitSamples, mergeSamples, sweepSealed, sealedPathOf, keysDirOf, REMOVED_TEXT, SKIPPED_TEXT, SEALED_SUFFIX, MAX_AGE_MS, ALG };
