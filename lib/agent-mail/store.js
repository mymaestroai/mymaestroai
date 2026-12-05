'use strict';
// The agent mailboxes' store: data/agent-mail.json (mode 0600, written atomically).
//   { client: { clientId, secretEnc, addedAt } | null, genSeq,
//     mailboxes: { <agent>: { address, tokenEnc, scope, connectedAt, needsSignin, mode, approved, cc, gen, identity } },
//     pending: { <id>: { agent, state, verifier, expiresAt, used, gen, identity } } }
// gen: a number from one counter for the whole file, given anew on every connect, disconnect and client removal. Work that started
// before (a sign-in waiting for Google, a token refresh) commits only if the gen it saw is still the mailbox's gen.
// identity: who the agent was when the mailbox was connected (the agent's box id, from lib/agents identityOf), so a new agent that
// gets the name of a deleted one never inherits its mailbox. An agent's deletion also removes its mailbox (forgetAgent).
// The client secret, the token JSON and the PKCE verifier are encrypted exactly as a connector secret with protection 'none'
// (lib/connectors encrypt/decrypt, AES-256-GCM, the hub key), with AAD 'agent-mail:client', 'agent-mail:token:<agent>' and
// 'agent-mail:pending:<id>'. The "public" getters below never return a secret, a token or a verifier; the "internal" ones
// (clientSecretValue, readToken, pendingFor) are for lib/agent-mail/oauth and gmail only and never reach a route.
const fs = require('fs');
const path = require('path');

const DEFAULT_FILE = path.join(__dirname, '..', '..', 'data', 'agent-mail.json');

function createStore({ file = DEFAULT_FILE, keyFile, now = Date.now, identityOf = () => null } = {}) {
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
    doc.genSeq = Number.isInteger(doc.genSeq) && doc.genSeq >= 0 ? doc.genSeq : 0;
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
  const bump = (m) => { m.gen = ++load().genSeq; };
  /** Remove the client. Every mailbox gets a new gen and the waiting sign-ins are dropped, so a sign-in or a refresh that used the
   *  old client commits nothing. */
  function clearClient() { load().client = null; load().pending = {}; for (const m of Object.values(load().mailboxes)) if (m && typeof m === 'object') bump(m); save(); }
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
  const blank = () => ({ address: null, tokenEnc: null, scope: null, connectedAt: null, needsSignin: false, mode: 'draft', approved: [], arcSenders: [], cc: [], gen: 0, identity: null });
  function ensure(agent) { const m = load().mailboxes; if (!m[agent]) m[agent] = blank(); return m[agent]; }
  /** The agent's identity now (its box id), or null when it cannot be told (no such agent, or an unreadable list). */
  function identityNow(agent) { try { const id = identityOf(agent); return typeof id === 'string' && id ? id : null; } catch { return null; } }
  /** Strict: a mailbox belongs to the agent only when it holds a stored identity AND the agent's identity now is exactly that one.
   *  A record without a stored identity, an agent that cannot be told just now, and a different agent under the same name all fail. */
  const identityOk = (agent, m) => !!m && typeof m.identity === 'string' && m.identity !== '' && identityNow(agent) === m.identity;
  /** The mailbox has a token and a stored identity, but the agent's identity cannot be read at this moment (a retryable state, not "no mailbox"). */
  const lookupFailed = (agent) => { const m = load().mailboxes[agent]; return !!(m && m.tokenEnc && typeof m.identity === 'string' && m.identity !== '' && identityNow(agent) === null); };
  /** The mailbox's gen (0 when there is none). It changes on every connect, disconnect and client removal. */
  const genOf = (agent) => { const m = load().mailboxes[agent]; return m ? Number(m.gen) || 0 : 0; };
  /** Save a fresh sign-in: the token is encrypted, settings (mode, approved, cc) are kept. ifGen: commit only when the mailbox's gen
   *  is still that one (returns false and changes nothing otherwise). identity: who the agent was (default: the agent now). */
  function connect(agent, { address, token, scope, identity, ifGen }) {
    if (ifGen !== undefined && genOf(agent) !== ifGen) return false;
    const who = identity || identityNow(agent);
    if (!who) return false;   // nobody can vouch for this agent just now: a mailbox with no stored identity would count as not connected
    const m = ensure(agent);
    m.address = String(address);
    m.tokenEnc = seal(JSON.stringify(token), `agent-mail:token:${agent}`);
    m.scope = scope || null;
    m.connectedAt = stamp();
    m.needsSignin = false;
    m.identity = who;
    bump(m);
    save();
    return true;
  }
  /** INTERNAL: the token JSON ({ access_token, refresh_token, expiry_date, ... }) or null. */
  function readToken(agent) {
    const m = load().mailboxes[agent];
    if (!m || !m.tokenEnc || !identityOk(agent, m)) return null;
    const t = open(m.tokenEnc, `agent-mail:token:${agent}`);
    if (t === null) return null;
    try { return JSON.parse(t); } catch { return null; }
  }
  /** Replace the token. ifGen: only when the mailbox's gen is still that one; false when nothing was written. */
  function writeToken(agent, token, ifGen) {
    const m = load().mailboxes[agent];
    if (!m || !m.tokenEnc) return false;
    if (ifGen !== undefined && genOf(agent) !== ifGen) return false;
    m.tokenEnc = seal(JSON.stringify(token), `agent-mail:token:${agent}`);
    save();
    return true;
  }
  /** Mark the mailbox as needing a new sign-in. ifGen: only when its gen is still that one; false when the gen had changed (nothing marked). */
  function markNeedsSignin(agent, ifGen) {
    if (ifGen !== undefined && genOf(agent) !== ifGen) return false;
    const m = load().mailboxes[agent];
    if (m && m.tokenEnc && !m.needsSignin) { m.needsSignin = true; save(); }
    return true;
  }
  /** Remove the token, keep the settings; the sign-ins waiting for this agent are dropped and the gen changes. */
  function disconnect(agent) {
    const d = load();
    let changed = false;
    for (const id of Object.keys(d.pending)) if (d.pending[id] && d.pending[id].agent === agent) { delete d.pending[id]; changed = true; }
    const m = d.mailboxes[agent];
    if (m) {
      m.tokenEnc = null; m.address = null; m.scope = null; m.connectedAt = null; m.needsSignin = false; m.watch = null; m.identity = null;
      bump(m); changed = true;
    }
    if (changed) save();
  }
  /** An agent was deleted: its mailbox record (token, settings, watch state) and its waiting sign-ins are removed. true when anything was. */
  function forgetAgent(agent) {
    const d = load();
    let changed = false;
    if (Object.prototype.hasOwnProperty.call(d.mailboxes, agent)) { delete d.mailboxes[agent]; changed = true; }
    for (const id of Object.keys(d.pending)) if (d.pending[id] && d.pending[id].agent === agent) { delete d.pending[id]; changed = true; }
    if (changed) { d.genSeq++; save(); }
    return changed;
  }
  function statusOf(m, agent) { return !m || !m.tokenEnc || !identityOk(agent, m) ? 'none' : m.needsSignin ? 'needs_signin' : 'connected'; }
  function mailboxPublic(agent) {
    const m = load().mailboxes[agent];
    if (!m) return { agent, address: null, mode: 'draft', approved: [], arcSenders: [], cc: [], status: 'none', connectedAt: null };
    const status = statusOf(m, agent);
    return { agent, address: status !== 'none' ? m.address : null, mode: m.mode === 'send' ? 'send' : 'draft', approved: [...(m.approved || [])], arcSenders: [...(m.arcSenders || [])], cc: [...(m.cc || [])], status, connectedAt: m.connectedAt };
  }
  function mailboxesPublic() { return Object.keys(load().mailboxes).map(mailboxPublic); }
  const hasMailbox = (agent) => statusOf(load().mailboxes[agent], agent) === 'connected';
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
  const addressOf = (agent) => { const m = load().mailboxes[agent]; return m && m.tokenEnc && identityOk(agent, m) ? m.address : null; };

  // ── the watcher's per-mailbox state: { since (ms), seen: { <messageId>: ts }, wakes: [{ ts, addr }], owed: [{ from, why, tries }] }.
  //    No secret, no mail text (owed holds the address a forged message claimed and Gmail's reason, for a phone notice that failed). ──
  /** Mailboxes the watcher looks at: [{ agent, address, approved, arcSenders, gen }] for status 'connected' with a non-empty approved list. */
  function watchable() {
    const out = [];
    for (const [agent, m] of Object.entries(load().mailboxes)) {
      const approved = (Array.isArray(m.approved) ? m.approved : []).map((a) => String(a).trim()).filter(Boolean);
      if (statusOf(m, agent) === 'connected' && m.address && approved.length) out.push({ agent, address: m.address, approved, arcSenders: (Array.isArray(m.arcSenders) ? m.arcSenders : []).map((a) => String(a).toLowerCase()), gen: Number(m.gen) || 0 });
    }
    return out;
  }
  /** A copy of the watch state, or null before the first check. */
  function watchOf(agent) {
    const w = load().mailboxes[agent] && load().mailboxes[agent].watch;
    return w && typeof w === 'object' ? { since: Number(w.since) || 0, seen: { ...(w.seen || {}) }, wakes: Array.isArray(w.wakes) ? w.wakes.map((x) => ({ ...x })) : [], owed: Array.isArray(w.owed) ? w.owed.map((x) => ({ ...x })) : [], retry: retryCopy(w.retry) } : null;
  }
  /** retry: { <messageId>: { tries, firstTs } } for messages whose read failed; at most 200 kept. */
  function retryCopy(r) {
    const out = {};
    if (!r || typeof r !== 'object') return out;
    for (const [id, v] of Object.entries(r).slice(0, 200)) if (v && typeof v === 'object') out[id] = { tries: Number(v.tries) || 1, firstTs: Number(v.firstTs) || 0 };
    return out;
  }
  /** Save the watch state; seen is trimmed to the newest 2500 (more than the 2000 ids one check may read, so an id still in Gmail's window is never forgotten), wakes to the last hour, owed to 20. ifGen: only when the mailbox's gen is
   *  still that one (a disconnect or a new sign-in meanwhile makes this a no-op); returns false when nothing was saved. */
  function setWatch(agent, w, ifGen) {
    const m = load().mailboxes[agent];
    if (!m) return false;
    if (ifGen !== undefined && genOf(agent) !== ifGen) return false;
    const seen = {};
    const ids = Object.entries(w.seen || {}).sort((a, b) => Number(a[1]) - Number(b[1])).slice(-2500);
    for (const [id, ts] of ids) seen[id] = ts;
    const wakes = (w.wakes || []).filter((x) => now() - Number(x.ts) < 60 * 60 * 1000);
    const owed = (Array.isArray(w.owed) ? w.owed : []).slice(-20).map((x) => ({ from: String(x.from || '').slice(0, 200), why: String(x.why || '').slice(0, 300), tries: Number(x.tries) || 1 }));
    m.watch = { since: Number(w.since) || 0, seen, wakes, owed, retry: retryCopy(w.retry) };
    save();
    return true;
  }

  // ── pending sign-ins (the verifier is encrypted too) ──
  /** gen and identity default to the agent's now: they are what the sign-in saw when it started. */
  function putPending(id, { agent, state, verifier, expiresAt, gen, identity }) {
    load().pending[id] = { agent, state, verifier: seal(verifier, `agent-mail:pending:${id}`), expiresAt, used: false, gen: gen === undefined ? genOf(agent) : gen, identity: identity === undefined ? identityNow(agent) : identity };
    save();
  }
  /** INTERNAL: { id, agent, state, verifier, expiresAt, used, gen, identity } or null. */
  function pendingFor(id) {
    const p = load().pending[id];
    if (!p) return null;
    const verifier = open(p.verifier, `agent-mail:pending:${id}`);
    return verifier === null ? null : { id, agent: p.agent, state: p.state, verifier, expiresAt: p.expiresAt, used: !!p.used, gen: Number(p.gen) || 0, identity: p.identity || null };
  }
  function markPendingUsed(id) { const p = load().pending[id]; if (!p || p.used) return false; p.used = true; save(); return true; }
  function dropPending(id) { if (load().pending[id]) { delete load().pending[id]; save(); } }
  function dropAllPending() { if (Object.keys(load().pending).length) { load().pending = {}; save(); } }
  function sweepPending() {
    const p = load().pending; let changed = false;
    for (const id of Object.keys(p)) if (!(Number(p[id].expiresAt) > now() - 60 * 60 * 1000)) { delete p[id]; changed = true; }
    if (changed) save();
  }

  return { file, setClient, clearClient, clientPublic, clientSecretValue, connect, readToken, writeToken, markNeedsSignin, disconnect, forgetAgent, genOf, identityNow, lookupFailed, mailboxPublic, mailboxesPublic, statusOf: (a) => statusOf(load().mailboxes[a], a), hasMailbox, ccOf, setCc, setApproved, setArc, addressOf, watchable, watchOf, setWatch, putPending, pendingFor, markPendingUsed, dropPending, dropAllPending, sweepPending };
}

module.exports = { createStore, DEFAULT_FILE };
