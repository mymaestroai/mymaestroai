'use strict';
// The agent mailboxes' store: data/agent-mail.json (mode 0600, written atomically).
//   { client: { clientId, secretEnc, addedAt } | null,
//     mailboxes: { <agent>: { address, tokenEnc, scope, connectedAt, needsSignin, mode, approved, cc } },
//     pending: { <id>: { agent, state, verifier, expiresAt, used } } }
// The client secret, the token JSON and the PKCE verifier are encrypted exactly as a connector secret with protection 'none'
// (lib/connectors encrypt/decrypt, AES-256-GCM, the hub key), with AAD 'agent-mail:client', 'agent-mail:token:<agent>' and
// 'agent-mail:pending:<id>'. The "public" getters below never return a secret, a token or a verifier; the "internal" ones
// (clientSecretValue, readToken, pendingFor) are for lib/agent-mail/oauth and gmail only and never reach a route.
const fs = require('fs');
const path = require('path');

const DEFAULT_FILE = path.join(__dirname, '..', '..', 'data', 'agent-mail.json');

function createStore({ file = DEFAULT_FILE, keyFile, now = Date.now } = {}) {
  const connectors = require('../connectors');
  let key = null;
  const hubKey = () => key || (key = connectors.loadHubKey(keyFile || connectors.DEFAULT_KEY_FILE));
  const seal = (text, aad) => connectors.encrypt(hubKey(), text, aad);
  const open = (rec, aad) => { try { return connectors.decrypt(hubKey(), rec, aad); } catch { return null; } };

  let doc = null;
  function load() {
    if (doc) return doc;
    try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { doc = null; }
    if (!doc || typeof doc !== 'object') doc = {};
    doc.client = doc.client && typeof doc.client === 'object' ? doc.client : null;
    doc.mailboxes = doc.mailboxes && typeof doc.mailboxes === 'object' ? doc.mailboxes : {};
    doc.pending = doc.pending && typeof doc.pending === 'object' ? doc.pending : {};
    return doc;
  }
  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(load(), null, 2), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  }
  const stamp = () => new Date(now()).toISOString();
  const mask = (id) => { const s = String(id || ''); return s.length <= 6 ? s : s.slice(-6); };

  // ── the Google client ──
  function setClient({ clientId, clientSecret }) {
    load().client = { clientId: String(clientId), secretEnc: seal(String(clientSecret), 'agent-mail:client'), addedAt: stamp() };
    save();
  }
  function clearClient() { load().client = null; save(); }
  /** For routes: { set, clientId (last 6 only), addedAt }. */
  function clientPublic() {
    const c = load().client;
    return c ? { set: true, clientId: mask(c.clientId), addedAt: c.addedAt } : { set: false, clientId: '', addedAt: null };
  }
  /** INTERNAL (oauth, gmail): { clientId, clientSecret } or null. */
  function clientSecretValue() {
    const c = load().client;
    if (!c) return null;
    const secret = open(c.secretEnc, 'agent-mail:client');
    return secret === null ? null : { clientId: c.clientId, clientSecret: secret };
  }

  // ── mailboxes ──
  const blank = () => ({ address: null, tokenEnc: null, scope: null, connectedAt: null, needsSignin: false, mode: 'draft', approved: [], arcSenders: [], cc: [] });
  function ensure(agent) { const m = load().mailboxes; if (!m[agent]) m[agent] = blank(); return m[agent]; }
  /** Save a fresh sign-in: the token is encrypted, settings (mode, approved, cc) are kept. */
  function connect(agent, { address, token, scope }) {
    const m = ensure(agent);
    m.address = String(address);
    m.tokenEnc = seal(JSON.stringify(token), `agent-mail:token:${agent}`);
    m.scope = scope || null;
    m.connectedAt = stamp();
    m.needsSignin = false;
    save();
  }
  /** INTERNAL: the token JSON ({ access_token, refresh_token, expiry_date, ... }) or null. */
  function readToken(agent) {
    const m = load().mailboxes[agent];
    if (!m || !m.tokenEnc) return null;
    const t = open(m.tokenEnc, `agent-mail:token:${agent}`);
    if (t === null) return null;
    try { return JSON.parse(t); } catch { return null; }
  }
  function writeToken(agent, token) {
    const m = load().mailboxes[agent];
    if (!m || !m.tokenEnc) return false;
    m.tokenEnc = seal(JSON.stringify(token), `agent-mail:token:${agent}`);
    save();
    return true;
  }
  function markNeedsSignin(agent) { const m = load().mailboxes[agent]; if (m && m.tokenEnc && !m.needsSignin) { m.needsSignin = true; save(); } }
  /** Remove the token, keep the settings. */
  function disconnect(agent) {
    const m = load().mailboxes[agent];
    if (!m) return;
    m.tokenEnc = null; m.address = null; m.scope = null; m.connectedAt = null; m.needsSignin = false; m.watch = null;
    save();
  }
  function statusOf(m) { return !m || !m.tokenEnc ? 'none' : m.needsSignin ? 'needs_signin' : 'connected'; }
  function mailboxPublic(agent) {
    const m = load().mailboxes[agent];
    if (!m) return { agent, address: null, mode: 'draft', approved: [], arcSenders: [], cc: [], status: 'none', connectedAt: null };
    return { agent, address: m.tokenEnc ? m.address : null, mode: m.mode === 'send' ? 'send' : 'draft', approved: [...(m.approved || [])], arcSenders: [...(m.arcSenders || [])], cc: [...(m.cc || [])], status: statusOf(m), connectedAt: m.connectedAt };
  }
  function mailboxesPublic() { return Object.keys(load().mailboxes).map(mailboxPublic); }
  const hasMailbox = (agent) => statusOf(load().mailboxes[agent]) === 'connected';
  /** Always-CC addresses of a mailbox (settings, not secrets). */
  const ccOf = (agent) => { const m = load().mailboxes[agent]; return m && Array.isArray(m.cc) ? [...m.cc] : []; };
  /** Set a mailbox's always-CC addresses (the settings page of piece 3 uses it; the agent never does). */
  function setCc(agent, list) { ensure(agent).cc = [...new Set((Array.isArray(list) ? list : []).map((a) => String(a).trim()).filter(Boolean))]; save(); }
  /** Set a mailbox's approved sender addresses (the settings page of piece 3 uses it; the agent never does). */
  function setApproved(agent, list) {
    const m = ensure(agent);
    m.approved = [...new Set((Array.isArray(list) ? list : []).map((a) => String(a).trim()).filter(Boolean))];
    const keep = new Set(m.approved.map((a) => a.toLowerCase()));
    m.arcSenders = (Array.isArray(m.arcSenders) ? m.arcSenders : []).filter((a) => keep.has(a));   // an address no longer approved loses its ARC switch
    save();
  }
  /** Switch "accept forwarded mail checked by the sender's mail filter (ARC)" on or off for one APPROVED address. Returns false
   *  (and changes nothing) when the address is not approved. */
  function setArc(agent, address, on) {
    const m = ensure(agent);
    const a = String(address || '').trim().toLowerCase();
    if (!a || !(m.approved || []).some((x) => String(x).trim().toLowerCase() === a)) return false;
    const cur = new Set(Array.isArray(m.arcSenders) ? m.arcSenders : []);
    if (on) cur.add(a); else cur.delete(a);
    m.arcSenders = [...cur];
    save();
    return true;
  }
  const addressOf = (agent) => { const m = load().mailboxes[agent]; return m && m.tokenEnc ? m.address : null; };

  // ── the watcher's per-mailbox state: { since (ms), seen: { <messageId>: ts }, wakes: [{ ts, addr }] }. No secret, no mail text. ──
  /** Mailboxes the watcher looks at: [{ agent, address, approved }] for status 'connected' with a non-empty approved list. */
  function watchable() {
    const out = [];
    for (const [agent, m] of Object.entries(load().mailboxes)) {
      const approved = (Array.isArray(m.approved) ? m.approved : []).map((a) => String(a).trim()).filter(Boolean);
      if (statusOf(m) === 'connected' && m.address && approved.length) out.push({ agent, address: m.address, approved, arcSenders: (Array.isArray(m.arcSenders) ? m.arcSenders : []).map((a) => String(a).toLowerCase()) });
    }
    return out;
  }
  /** A copy of the watch state, or null before the first check. */
  function watchOf(agent) {
    const w = load().mailboxes[agent] && load().mailboxes[agent].watch;
    return w && typeof w === 'object' ? { since: Number(w.since) || 0, seen: { ...(w.seen || {}) }, wakes: Array.isArray(w.wakes) ? w.wakes.map((x) => ({ ...x })) : [] } : null;
  }
  /** Save the watch state; seen is trimmed to the newest 500, wakes to the last hour. */
  function setWatch(agent, w) {
    const m = load().mailboxes[agent];
    if (!m) return;
    const seen = {};
    const ids = Object.entries(w.seen || {}).sort((a, b) => Number(a[1]) - Number(b[1])).slice(-500);
    for (const [id, ts] of ids) seen[id] = ts;
    const wakes = (w.wakes || []).filter((x) => now() - Number(x.ts) < 60 * 60 * 1000);
    m.watch = { since: Number(w.since) || 0, seen, wakes };
    save();
  }

  // ── pending sign-ins (the verifier is encrypted too) ──
  function putPending(id, { agent, state, verifier, expiresAt }) {
    load().pending[id] = { agent, state, verifier: seal(verifier, `agent-mail:pending:${id}`), expiresAt, used: false };
    save();
  }
  /** INTERNAL: { id, agent, state, verifier, expiresAt, used } or null. */
  function pendingFor(id) {
    const p = load().pending[id];
    if (!p) return null;
    const verifier = open(p.verifier, `agent-mail:pending:${id}`);
    return verifier === null ? null : { id, agent: p.agent, state: p.state, verifier, expiresAt: p.expiresAt, used: !!p.used };
  }
  function markPendingUsed(id) { const p = load().pending[id]; if (!p || p.used) return false; p.used = true; save(); return true; }
  function dropPending(id) { if (load().pending[id]) { delete load().pending[id]; save(); } }
  function dropAllPending() { if (Object.keys(load().pending).length) { load().pending = {}; save(); } }
  function sweepPending() {
    const p = load().pending; let changed = false;
    for (const id of Object.keys(p)) if (!(Number(p[id].expiresAt) > now() - 60 * 60 * 1000)) { delete p[id]; changed = true; }
    if (changed) save();
  }

  return { file, setClient, clearClient, clientPublic, clientSecretValue, connect, readToken, writeToken, markNeedsSignin, disconnect, mailboxPublic, mailboxesPublic, statusOf: (a) => statusOf(load().mailboxes[a]), hasMailbox, ccOf, setCc, setApproved, setArc, addressOf, watchable, watchOf, setWatch, putPending, pendingFor, markPendingUsed, dropPending, dropAllPending, sweepPending };
}

module.exports = { createStore, DEFAULT_FILE };
