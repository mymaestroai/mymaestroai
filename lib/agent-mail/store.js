'use strict';
// The agent mailboxes' store: data/agent-mail.json (mode 0600, written atomically).
//   { client: { clientId, secretEnc, addedAt } | null, genSeq,
//     mailboxes: { <agent>: { address, tokenEnc, scope, connectedAt, needsSignin, mode, approved, cc, gen, identity,
//                             client: { clientId, secretEnc, addedAt } | null (the mailbox's own Google client, AAD 'agent-mail:client:<agent>'),
//                             tokenClientId (the client the token was made with: a different one now means needs_signin) } },
//     pending: { <id>: { agent, state, verifier, expiresAt, used, gen, identity, clientId } },
//     outbox: { <id>: { agent, identity, gen, to, cc, alwaysCc (frozen), named, state ('waiting' | 'sending'), subject, textEnc, htmlEnc, replyToId, createdAt, expiresAt, forUser, forName } },
//     tellAgent: [{ id, agent, text, ts }] }
// (a mailbox also holds arcSenders, cap (the daily send limit), sendLog: [{ ts, to, subject, id }], kept 7 days, and reserved: [{ id, ts }],
//  the places of the day's count held by sends in flight (reserveSend / releaseSend / logSend; one older than 10 minutes is dropped))
// The text and html of a send waiting for the owner's OK are sealed the same way (AAD 'agent-mail:outbox:<id>'); an entry keeps the
// agent's identity and the mailbox's gen it was written under, and goes when the mailbox is disconnected, the client removed or the agent forgotten.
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
const crypto = require('crypto');
const { DEFAULT_CAP, MIN_CAP, MAX_CAP } = require('./settings');

const DEFAULT_FILE = path.join(__dirname, '..', '..', 'data', 'agent-mail.json');

// The owner's own zone for "today" (the daily send cap): the agent's owner's, else the hub's, else this computer's. A function so tests can pin it.
function defaultZoneFor(agent) {
  try { return require('../timezone').zoneForAgent(agent); } catch { /* fall through */ }
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}
const SEND_LOG_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
// line breaks of every kind (the two Unicode separators are built from their numbers so no invisible character sits in this file)
const LINE_BREAKS = new RegExp('[' + String.fromCharCode(13, 10, 0x2028, 0x2029) + ']+', 'g');

function createStore({ file = DEFAULT_FILE, keyFile, now = Date.now, identityOf = () => null, zoneFor = defaultZoneFor } = {}) {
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
    doc.outbox = doc.outbox && typeof doc.outbox === 'object' && !Array.isArray(doc.outbox) ? doc.outbox : {};
    doc.tellAgent = Array.isArray(doc.tellAgent) ? doc.tellAgent : [];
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
  const bump = (m) => { m.gen = ++load().genSeq; };
  /** Before the install client is replaced or removed: every default-dependent mailbox (no own client) whose token has no tokenClientId
   *  is bound to the OLD install clientId (same write), and every such mailbox that holds a token gets a new gen, so a refresh started
   *  with the old client commits nothing. The caller saves. */
  function settleDefaultDependents(oldClient) {
    for (const m of Object.values(load().mailboxes)) {
      if (!m || typeof m !== 'object' || ownClientOf(m) || !m.tokenEnc) continue;
      if (!m.tokenClientId && oldClient && typeof oldClient.clientId === 'string') m.tokenClientId = oldClient.clientId;
      bump(m);
    }
  }
  function setClient({ clientId, clientSecret }) {
    const old = load().client;
    if (old) settleDefaultDependents(old);   // a replacement (not the first client)
    load().client = { clientId: String(clientId), secretEnc: seal(String(clientSecret), 'agent-mail:client'), addedAt: stamp() };
    save();
  }
  /** Remove the install client. Only the mailboxes that depend on it (no own client of their own) get a new gen, lose their waiting
   *  sign-ins and their waiting sends (their agent is told); a mailbox with its own client keeps its gen, sign-ins and outbox. */
  function clearClient() {
    const d = load();
    const dependent = (name) => !ownClientOf(d.mailboxes[name]);
    if (d.client) settleDefaultDependents(d.client);
    d.client = null;
    for (const m of Object.values(d.mailboxes)) if (m && typeof m === 'object' && !ownClientOf(m) && !m.tokenEnc) bump(m);   // (token holders were bumped above)
    for (const id of Object.keys(d.pending)) if (d.pending[id] && dependent(d.pending[id].agent)) delete d.pending[id];
    for (const name of new Set(Object.values(d.outbox).map((e) => e && e.agent).filter(Boolean))) if (dependent(name)) dropOutbox(name, 'the Google connection was removed');
    save();
  }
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

  // ── a mailbox's own Google client (optional; else the install client above is used) ──
  // m.client = { clientId, secretEnc, addedAt }, sealed with AAD 'agent-mail:client:<agent>'. m.tokenClientId: the clientId the token was made with.
  const ownClientOf = (m) => (m && m.client && typeof m.client === 'object' && typeof m.client.clientId === 'string' && m.client.secretEnc ? m.client : null);
  /** The clientId this mailbox signs in with now: its own, else the install client's, else null. */
  const clientIdOf = (m) => { const o = ownClientOf(m); if (o) return o.clientId; const c = load().client; return c && typeof c.clientId === 'string' ? c.clientId : null; };
  function dropPendingFor(agent) {
    const d = load(); let changed = false;
    for (const id of Object.keys(d.pending)) if (d.pending[id] && d.pending[id].agent === agent) { delete d.pending[id]; changed = true; }
    return changed;
  }
  /** Give this mailbox its own client. The gen changes (a sign-in or a refresh made with the old client commits nothing), its waiting
   *  sign-ins are dropped, and a token made with another client no longer counts as signed in (see statusOf). Works for a mailbox that is not connected yet. */
  function setMailboxClient(agent, { clientId, clientSecret }) {
    const a = String(agent);
    const m = ensure(a);
    m.client = { clientId: String(clientId), secretEnc: seal(String(clientSecret), `agent-mail:client:${a}`), addedAt: stamp() };
    bump(m); dropPendingFor(a); dropOutbox(a, 'the Google client of this mailbox was changed');
    save();
  }
  /** Back to the install client. false (nothing changed) when the mailbox had no client of its own. Same gen and pending-sign-in rules as setMailboxClient. */
  function clearMailboxClient(agent) {
    const a = String(agent);
    const m = load().mailboxes[a];
    if (!m || !ownClientOf(m)) return false;
    m.client = null;
    bump(m); dropPendingFor(a); dropOutbox(a, 'the Google client of this mailbox was changed');
    save();
    return true;
  }
  /** For routes: { own, clientId (last 6 of the mailbox's own client; '' when it has none) }. Never the secret. */
  function mailboxClientPublic(agent) {
    const o = ownClientOf(load().mailboxes[String(agent)]);
    return o ? { own: true, clientId: mask(o.clientId) } : { own: false, clientId: '' };
  }
  /** INTERNAL (oauth, gmail): the client this mailbox signs in with: { clientId, clientSecret, own } (its own client if set, else the
   *  install client), or null when there is none or its secret cannot be read. An unreadable own client never falls back to the install client. */
  function clientFor(agent) {
    const a = String(agent);
    const o = ownClientOf(load().mailboxes[a]);
    if (o) { const secret = open(o.secretEnc, `agent-mail:client:${a}`); return secret === null ? null : { clientId: o.clientId, clientSecret: secret, own: true }; }
    const c = clientSecretValue();
    return c ? { clientId: c.clientId, clientSecret: c.clientSecret, own: false } : null;
  }

  // ── mailboxes ──
  const blank = () => ({ address: null, tokenEnc: null, scope: null, connectedAt: null, needsSignin: false, mode: 'draft', approved: [], arcSenders: [], cc: [], gen: 0, identity: null, client: null, tokenClientId: null });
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
  function connect(agent, { address, token, scope, identity, ifGen, clientId }) {
    if (ifGen !== undefined && genOf(agent) !== ifGen) return false;
    const who = identity || identityNow(agent);
    if (!who) return false;   // nobody can vouch for this agent just now: a mailbox with no stored identity would count as not connected
    const m = ensure(agent);
    m.tokenClientId = clientId ? String(clientId) : clientIdOf(m);   // the client the token was made with (default: the one the mailbox uses now)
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
      m.tokenEnc = null; m.address = null; m.scope = null; m.connectedAt = null; m.needsSignin = false; m.watch = null; m.identity = null; m.tokenClientId = null;   // (its own client, if any, stays)
      bump(m); changed = true;
    }
    if (dropOutbox(agent, 'the mailbox was disconnected')) changed = true;   // the sends waiting for the owner's OK go with the sign-in; their agent is told
    if (changed) save();
  }
  /** An agent was deleted: its mailbox record (token, settings, watch state) and its waiting sign-ins are removed. true when anything was. */
  function forgetAgent(agent) {
    const d = load();
    let changed = false;
    if (Object.prototype.hasOwnProperty.call(d.mailboxes, agent)) { delete d.mailboxes[agent]; changed = true; }
    for (const id of Object.keys(d.pending)) if (d.pending[id] && d.pending[id].agent === agent) { delete d.pending[id]; changed = true; }
    if (dropOutbox(agent, null)) changed = true;   // its waiting sends and their notices go too, quietly (nobody is told)
    if (changed) { d.genSeq++; save(); }
    return changed;
  }
  /** A token made with another client than the one the mailbox uses now (its own was given, changed or removed) is no sign-in any more.
   *  A mailbox connected before tokenClientId existed counts as made with the install client (unless it has an own client now); the
   *  install client being replaced or removed binds such tokens to the old one first. When no client exists at all, a held token needs a sign-in. */
  function tokenClientChanged(m) {
    const cur = clientIdOf(m);
    if (!cur) return !!m.tokenEnc;   // a token and no client at all now (own or install): it cannot be used
    const used = m.tokenClientId || (ownClientOf(m) ? null : cur);
    return used !== cur;
  }
  function statusOf(m, agent) { return !m || !m.tokenEnc || !identityOk(agent, m) ? 'none' : m.needsSignin || tokenClientChanged(m) ? 'needs_signin' : 'connected'; }
  function mailboxPublic(agent) {
    const m = load().mailboxes[agent];
    if (!m) return { agent, address: null, mode: 'draft', approved: [], arcSenders: [], cc: [], cap: DEFAULT_CAP, status: 'none', connectedAt: null };
    const status = statusOf(m, agent);
    return { agent, address: status !== 'none' ? m.address : null, mode: m.mode === 'send' ? 'send' : 'draft', approved: [...(m.approved || [])], arcSenders: [...(m.arcSenders || [])], cc: [...(m.cc || [])], cap: capOfBox(m), status, connectedAt: m.connectedAt };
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
    if (!m.approved.length && m.mode === 'send') m.mode = 'draft';   // nobody left to send to directly: back to Draft only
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
    m.arcSenders = [...cur].sort();   // always sorted: the same list reads the same wherever it was written (the change history compares it)
    save();
    return true;
  }
  const addressOf = (agent) => { const m = load().mailboxes[agent]; return m && m.tokenEnc && identityOk(agent, m) ? m.address : null; };

  // ── sending: mode, daily limit, the send log (piece 3) ──
  /** Set a mailbox's mode: 'draft' or 'send' (admin paths only: the settings route and the lead's confirmed change; never an agent).
   *  'send' is refused (false, nothing changed) while no address is approved. */
  function setMode(agent, mode) {
    if (mode !== 'draft' && mode !== 'send') return false;
    const m = ensure(agent);
    if (mode === 'send' && !(Array.isArray(m.approved) && m.approved.length)) return false;
    m.mode = mode;
    save();
    return true;
  }
  const modeOf = (agent) => { const m = load().mailboxes[agent]; return m && m.mode === 'send' ? 'send' : 'draft'; };
  // The daily send limit of a mailbox: its own setting (a whole number 1..200), else the default 50.
  function capOfBox(m) { return m && Number.isInteger(m.cap) && m.cap >= MIN_CAP && m.cap <= MAX_CAP ? m.cap : DEFAULT_CAP; }
  const capOf = (agent) => capOfBox(load().mailboxes[agent]);
  /** Set a mailbox's daily send limit (1..200; admin paths only: the settings route and the lead's confirmed change; never an agent). false: not a valid limit. */
  function setCap(agent, n) {
    if (!Number.isInteger(n) || n < MIN_CAP || n > MAX_CAP) return false;
    ensure(agent).cap = n;
    save();
    return true;
  }
  /** Set several settings in ONE write: fields { mode?, approved?, arcSenders?, cc?, cap? } (already validated by lib/agent-mail/settings).
   *  Everything is set in memory and the file is saved once; when the save fails the mailbox is put back exactly as it was and the error
   *  is thrown. Same rules as the single setters: approved prunes the ARC list, an empty approved list turns send into draft; 'send' with
   *  no approved address, or a bad cap, changes nothing (false). -> true when written. */
  function applySettings(agent, fields = {}) {
    const f = fields && typeof fields === 'object' ? fields : {};
    const clean = (list) => [...new Set((Array.isArray(list) ? list : []).map((a) => String(a).trim()).filter(Boolean))];
    const m = ensure(agent);
    const approvedAfter = f.approved !== undefined ? clean(f.approved) : (Array.isArray(m.approved) ? m.approved : []);
    const modeAfter = f.mode !== undefined ? f.mode : m.mode;
    if (f.mode !== undefined && f.mode !== 'draft' && f.mode !== 'send') return false;
    if (f.mode === 'send' && !approvedAfter.length) return false;
    if (f.cap !== undefined && (!Number.isInteger(f.cap) || f.cap < MIN_CAP || f.cap > MAX_CAP)) return false;
    const snap = JSON.parse(JSON.stringify({ mode: m.mode, approved: m.approved, arcSenders: m.arcSenders, cc: m.cc, cap: m.cap }));
    const had = { cap: Object.prototype.hasOwnProperty.call(m, 'cap') };
    try {
      if (f.approved !== undefined) {
        m.approved = approvedAfter;
        const keep = new Set(approvedAfter.map((a) => a.toLowerCase()));
        m.arcSenders = (Array.isArray(m.arcSenders) ? m.arcSenders : []).filter((a) => keep.has(a));
        if (!approvedAfter.length && m.mode === 'send') m.mode = 'draft';
      }
      if (f.arcSenders !== undefined) {
        const keep = new Set((Array.isArray(m.approved) ? m.approved : []).map((a) => String(a).trim().toLowerCase()));
        m.arcSenders = [...new Set(clean(f.arcSenders).map((a) => a.toLowerCase()))].filter((a) => keep.has(a)).sort();
      }
      if (f.cc !== undefined) m.cc = clean(f.cc);
      if (f.cap !== undefined) m.cap = f.cap;
      if (f.mode !== undefined) m.mode = modeAfter;
      save();
      return true;
    } catch (e) {
      m.mode = snap.mode; m.approved = snap.approved; m.arcSenders = snap.arcSenders; m.cc = snap.cc;
      if (had.cap) m.cap = snap.cap; else delete m.cap;
      throw e;
    }
  }
  /** Is this address on the mailbox's approved list (case-insensitive)? */
  function isApproved(agent, address) {
    const m = load().mailboxes[agent];
    const a = String(address || '').trim().toLowerCase();
    return !!a && !!m && (m.approved || []).some((x) => String(x).trim().toLowerCase() === a);
  }
  // the send log: [{ ts, to: [addresses], subject, id }], kept 7 days (the daily cap counts the owner's local day from it)
  function trimLog(m) { const keep = now() - SEND_LOG_KEEP_MS; m.sendLog = (Array.isArray(m.sendLog) ? m.sendLog : []).filter((e) => e && Number(e.ts) > keep); }
  // The daily limit's reservations: a send that is about to contact Gmail holds one place of the day's count ({ id, ts }), so two sends
  // that start together can never both take the last place. The place is turned into a log line (logSend with reservation) or given back
  // (releaseSend); a reservation nobody finished (a crash) is dropped after 10 minutes.
  const RESERVATION_MS = 10 * 60 * 1000;
  function liveReservations(m) {
    const keep = now() - RESERVATION_MS;
    m.reserved = (Array.isArray(m.reserved) ? m.reserved : []).filter((r) => r && typeof r.id === 'string' && Number(r.ts) > keep);
    return m.reserved;
  }
  /** Take one place of the day's count, all in one synchronous step (no await between the count and the write).
   *  -> { ok: true, id } or { ok: false, cap, resetStamp } when today's sends and the places held are already the daily limit. */
  function reserveSend(agent) {
    const m = load().mailboxes[agent];
    if (!m) return { ok: false, none: true, cap: DEFAULT_CAP, resetStamp: '' };
    const held = liveReservations(m);
    const cap = capOfBox(m);
    if (sentToday(agent) + held.length >= cap) return { ok: false, cap, resetStamp: nextReset(agent).stamp };
    const id = crypto.randomBytes(6).toString('hex');
    held.push({ id, ts: now() });
    try { save(); } catch (e) { m.reserved = held.filter((r) => r.id !== id); throw e; }
    return { ok: true, id };
  }
  /** Give a place back (the send did not go). true when it was held. */
  function releaseSend(agent, id) {
    const m = load().mailboxes[agent];
    if (!m || !id) return false;
    const n = Array.isArray(m.reserved) ? m.reserved.length : 0;
    m.reserved = liveReservations(m).filter((r) => r.id !== String(id));
    if (n === m.reserved.length) return false;
    save();
    return true;
  }
  /** How many places are held now. */
  const reservedCount = (agent) => { const m = load().mailboxes[agent]; return m ? liveReservations(m).length : 0; };
  /** Log a send (counts and ids, never the text). reservation: the place reserveSend gave; it is turned into this line in the same save. */
  function logSend(agent, { to, subject, id, reservation }) {
    const m = ensure(agent);
    trimLog(m);
    if (reservation) m.reserved = liveReservations(m).filter((r) => r.id !== String(reservation));
    m.sendLog.push({ ts: now(), to: (Array.isArray(to) ? to : []).map(String), subject: String(subject || '').slice(0, 300), id: String(id || '') });
    save();
  }
  const zoneOf = (agent) => { try { const z = zoneFor(agent); return require('../timezone').isZone(z) ? z : 'UTC'; } catch { return 'UTC'; } };
  /** How many messages this mailbox sent on the owner's local day that includes "now". */
  function sentToday(agent) {
    const m = load().mailboxes[agent];
    if (!m || !Array.isArray(m.sendLog)) return 0;
    const tz = require('../timezone'); const zone = zoneOf(agent);
    const today = tz.localDate(zone, now());
    return m.sendLog.filter((e) => e && tz.localDate(zone, Number(e.ts)) === today).length;
  }
  /** The owner's local day now, "YYYY-MM-DD", for this mailbox's agent (the same zone logic as the daily send cap). */
  function localDayOf(agent) { return require('../timezone').localDate(zoneOf(agent), now()); }
  /** When the daily count starts again: { at (ms), zone, stamp ("2026-12-06 00:00 EST") } for the next local midnight. */
  function nextReset(agent) {
    const tz = require('../timezone'); const zone = zoneOf(agent);
    const next = tz.addDays(tz.localDate(zone, now()), 1);
    const [y, mo, d] = next.split('-').map(Number);
    const at = tz.zonedToUtcMs(y, mo, d, 0, 0, 0, zone);
    return { at, zone, stamp: tz.stamp(at, zone) };
  }
  /** How many sends the log holds now (the last 7 days). */
  const sendCount = (agent) => { const m = load().mailboxes[agent]; return m && Array.isArray(m.sendLog) ? m.sendLog.length : 0; };

  // ── sends waiting for the owner's OK (a message to an address that is not approved, written in a turn the owner did not type) ──
  // doc.outbox[id] = { id, agent, identity, gen, to, cc, subject, textEnc, htmlEnc, replyToId, createdAt, expiresAt, forUser, forName }.
  // identity and gen are the base's: the agent's identity now (identityNow) and the mailbox's gen when the message was written; the decision
  // compares them with the same values then. The text and the html are sealed (AAD 'agent-mail:outbox:<id>'); the subject and the addresses
  // are plain (the owner's card shows them). Nothing returned by outboxPeek / outboxList carries the text; only outboxTake (internal, for
  // lib/agent-mail/outbox) does, and it removes the entry.
  const OUTBOX_HOLD_MS = 24 * 60 * 60 * 1000;
  const OUTBOX_MAX_PER_MAILBOX = 20;
  const OUTBOX_MAX_BODY = 1000000;   // characters each for the text and the html
  const TELL_KEEP_MS = 3 * 24 * 60 * 60 * 1000;   // a notice that could not be delivered for this long is dropped
  const oneLineOf = (s, n) => String(s === undefined || s === null ? '' : s).replace(LINE_BREAKS, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
  const addressesOf = (e) => {
    const seen = new Set(); const out = [];
    for (const a of [...(Array.isArray(e.to) ? e.to : []), ...(Array.isArray(e.cc) ? e.cc : []), ...(Array.isArray(e.alwaysCc) ? e.alwaysCc : [])]) { const k = String(a).toLowerCase(); if (!seen.has(k)) { seen.add(k); out.push(String(a)); } }
    return out;
  };
  /** The notice for a send that did not go: 'Not sent: "<subject>" to <addresses> (<why>).' Never the text. */
  function notSentText(e, why) { return `Not sent: "${oneLineOf(e.subject, 140)}" to ${addressesOf(e).join(', ')} (${oneLineOf(why, 200)}).`; }
  /** The notice for a send whose outcome is not known (Gmail may or may not have sent it). Told to the agent and to the owner; never the text. */
  function unknownText(e) { return `Delivery unknown: "${oneLineOf(e.subject, 140)}" to ${addressesOf(e).join(', ')} may or may not have gone out; check the Sent folder in Gmail before sending again.`; }
  /** The notice for a send that went after the owner allowed it. */
  function sentText(e) { return `Sent "${oneLineOf(e.subject, 140)}" to ${addressesOf(e).join(', ')} after ${oneLineOf(e.forName, 80) || 'the owner'} allowed it.`; }
  function queueTell(agent, text) {
    const d = load();
    d.tellAgent.push({ id: crypto.randomBytes(6).toString('hex'), agent: String(agent), text: String(text), ts: now() });
    if (d.tellAgent.length > 200) d.tellAgent = d.tellAgent.slice(-200);
  }
  /** Take the waiting sends out of the outbox (the caller saves): agent given -> that agent's, omitted -> everyone's. why given: each agent is
   *  told "Not sent ... (<why>)" (never the text); why null: quietly, and the agent's queued notices go too. -> true when anything changed. */
  function dropOutbox(agent, why) {
    const d = load(); let changed = false;
    for (const [id, e] of Object.entries(d.outbox)) {
      if (e && agent !== undefined && e.agent !== agent) continue;
      if (e && e.state === 'sending' && why) continue;   // a message already handed to Gmail is settled by its own send (or by the start-up pass), never "dropped"
      if (e && e.agent && why) queueTell(e.agent, notSentText(e, why));
      delete d.outbox[id]; changed = true;
    }
    if (!why && agent !== undefined) {
      const n = d.tellAgent.length;
      d.tellAgent = d.tellAgent.filter((t) => t && t.agent !== agent);
      if (d.tellAgent.length !== n) changed = true;
    }
    return changed;
  }
  const metaOf = (e) => ({ id: e.id, agent: e.agent, identity: e.identity, gen: e.gen, to: [...e.to], cc: [...e.cc], alwaysCc: Array.isArray(e.alwaysCc) ? [...e.alwaysCc] : [], named: Array.isArray(e.named) ? [...e.named] : [], state: e.state === 'sending' ? 'sending' : 'waiting', subject: e.subject, replyToId: e.replyToId || '', createdAt: e.createdAt, expiresAt: e.expiresAt, forUser: e.forUser, forName: e.forName });
  /** Add a waiting send. -> { id } or { error } (a plain sentence). identity: the agent's identity now (identityNow), gen: the mailbox's gen (genOf).
   *  to, cc, alwaysCc: the recipients frozen when the message was written (alwaysCc: the always-CC list of that moment); named: the addresses
   *  the owner's card named (the card's OK covers exactly those). */
  function outboxAdd({ agent, identity, gen, to, cc, alwaysCc, named, subject, text, html, replyToId, forUser, forName }) {
    const d = load();
    if (Object.values(d.outbox).filter((e) => e && e.agent === agent).length >= OUTBOX_MAX_PER_MAILBOX) {
      return { error: `Not sent: ${OUTBOX_MAX_PER_MAILBOX} messages from this mailbox are already waiting for the owner's OK. Wait until they are answered, or use mail_draft.` };
    }
    if (String(text || '').length > OUTBOX_MAX_BODY || String(html || '').length > OUTBOX_MAX_BODY) return { error: 'Not sent: that message is too long to hold for the owner\'s OK. Shorten it, or use mail_draft.' };
    let id = '';
    do { id = crypto.randomBytes(8).toString('hex'); } while (d.outbox[id]);
    const at = now();
    d.outbox[id] = {
      id, agent, identity: String(identity || ''), gen: Number.isInteger(gen) ? gen : 0,
      to: (Array.isArray(to) ? to : []).map(String), cc: (Array.isArray(cc) ? cc : []).map(String),
      alwaysCc: (Array.isArray(alwaysCc) ? alwaysCc : []).map(String), named: (Array.isArray(named) ? named : []).map(String), state: 'waiting',
      subject: String(subject || ''), textEnc: seal(String(text || ''), `agent-mail:outbox:${id}`), htmlEnc: html ? seal(String(html), `agent-mail:outbox:${id}`) : null,
      replyToId: replyToId ? String(replyToId).slice(0, 200) : '', createdAt: at, expiresAt: at + OUTBOX_HOLD_MS, forUser: String(forUser || ''), forName: oneLineOf(forName, 80),
    };
    save();
    return { id };
  }
  /** The entry without its text, or null. */
  function outboxPeek(id) { const e = load().outbox[String(id)]; return e ? metaOf(e) : null; }
  /** Waiting sends without their text, oldest first: forUser given -> only that person's; omitted -> all. A send already handed to Gmail
   *  (state 'sending') is not waiting for anyone and is not listed. */
  function outboxList({ forUser } = {}) {
    return Object.values(load().outbox).filter((e) => e && e.state !== 'sending' && (forUser === undefined || e.forUser === String(forUser))).sort((a, b) => a.createdAt - b.createdAt).map(metaOf);
  }
  const openBody = (e) => {
    const text = open(e.textEnc, `agent-mail:outbox:${e.id}`);
    const html = e.htmlEnc ? open(e.htmlEnc, `agent-mail:outbox:${e.id}`) : '';
    return { ...metaOf(e), text: text === null ? '' : text, html: html === null ? '' : html, readable: text !== null };
  };
  /** INTERNAL (lib/agent-mail/outbox): REMOVE a WAITING entry and return it with its text and html, or null when it is not there or is
   *  already being sent. Whoever takes it owns the decision (a cancel, an expiry). */
  function outboxTake(id) {
    const d = load(); const e = d.outbox[String(id)];
    if (!e || e.state === 'sending') return null;
    delete d.outbox[String(id)];
    save();
    return openBody(e);
  }
  /** INTERNAL: claim a waiting entry for sending: it is NOT removed; its state becomes 'sending' (saved, the sealed text kept) and it is
   *  returned with its text and html. null when it is not there or is already being sent, so a second answer never sends a second time.
   *  The entry goes only with outboxFinish (the send was settled). */
  function outboxBeginSend(id) {
    const d = load(); const e = d.outbox[String(id)];
    if (!e || e.state === 'sending') return null;
    e.state = 'sending';
    try { save(); } catch (err) { e.state = 'waiting'; throw err; }
    return openBody(e);
  }
  /** INTERNAL: the send of this entry is settled (sent, refused or delivery unknown): remove it. true when it was there. */
  function outboxFinish(id) {
    const d = load();
    if (!d.outbox[String(id)]) return false;
    delete d.outbox[String(id)];
    save();
    return true;
  }
  /** Ids of the entries left in state 'sending' (a restart in the middle of a dispatch). */
  const outboxSendingIds = () => Object.values(load().outbox).filter((e) => e && e.state === 'sending').map((e) => e.id);
  /** Ids of the entries whose time is up (a send already in progress is never one). */
  const outboxExpiredIds = () => Object.values(load().outbox).filter((e) => e && e.state !== 'sending' && Number(e.expiresAt) <= now()).map((e) => e.id);
  /** Queue a notice for an agent (the watcher delivers it on its next tick). */
  function tellAdd(agent, text) { queueTell(agent, text); save(); }
  /** The notices waiting to be delivered, oldest first: [{ id, agent, text, ts }]. */
  function tellPending() {
    const d = load(); const keep = now() - TELL_KEEP_MS;
    if (d.tellAgent.some((t) => !t || Number(t.ts) <= keep)) { d.tellAgent = d.tellAgent.filter((t) => t && Number(t.ts) > keep); save(); }
    return d.tellAgent.map((t) => ({ ...t }));
  }
  function tellDone(id) { const d = load(); const n = d.tellAgent.length; d.tellAgent = d.tellAgent.filter((t) => t && t.id !== id); if (d.tellAgent.length !== n) save(); }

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
    return w && typeof w === 'object' ? { since: Number(w.since) || 0, seen: { ...(w.seen || {}) }, wakes: Array.isArray(w.wakes) ? w.wakes.map((x) => ({ ...x })) : [], owed: Array.isArray(w.owed) ? w.owed.map((x) => ({ ...x })) : [], retry: retryCopy(w.retry), cappedNotice: cappedDay(w.cappedNotice) } : null;
  }
  /** The local day ("YYYY-MM-DD") the "window was capped" notice was last sent, or '' . */
  function cappedDay(d) { return typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : ''; }
  /** retry: { <messageId>: { tries, firstTs, nextTs } } for messages whose read failed; at most 200 kept. */
  function retryCopy(r) {
    const out = {};
    if (!r || typeof r !== 'object') return out;
    for (const [id, v] of Object.entries(r).slice(0, 200)) if (v && typeof v === 'object') out[id] = { tries: Number(v.tries) || 1, firstTs: Number(v.firstTs) || 0, nextTs: Number(v.nextTs) || 0 };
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
    m.watch = { since: Number(w.since) || 0, seen, wakes, owed, retry: retryCopy(w.retry), cappedNotice: cappedDay(w.cappedNotice) };
    save();
    return true;
  }

  // ── pending sign-ins (the verifier is encrypted too) ──
  /** gen and identity default to the agent's now: they are what the sign-in saw when it started. */
  function putPending(id, { agent, state, verifier, expiresAt, gen, identity, clientId }) {
    load().pending[id] = { agent, state, verifier: seal(verifier, `agent-mail:pending:${id}`), expiresAt, used: false, gen: gen === undefined ? genOf(agent) : gen, identity: identity === undefined ? identityNow(agent) : identity, clientId: clientId ? String(clientId) : null };
    save();
  }
  /** INTERNAL: { id, agent, state, verifier, expiresAt, used, gen, identity } or null. */
  function pendingFor(id) {
    const p = load().pending[id];
    if (!p) return null;
    const verifier = open(p.verifier, `agent-mail:pending:${id}`);
    return verifier === null ? null : { id, agent: p.agent, state: p.state, verifier, expiresAt: p.expiresAt, used: !!p.used, gen: Number(p.gen) || 0, identity: p.identity || null, clientId: p.clientId || null };
  }
  function markPendingUsed(id) { const p = load().pending[id]; if (!p || p.used) return false; p.used = true; save(); return true; }
  function dropPending(id) { if (load().pending[id]) { delete load().pending[id]; save(); } }
  function dropAllPending() { if (Object.keys(load().pending).length) { load().pending = {}; save(); } }
  function sweepPending() {
    const p = load().pending; let changed = false;
    for (const id of Object.keys(p)) if (!(Number(p[id].expiresAt) > now() - 60 * 60 * 1000)) { delete p[id]; changed = true; }
    if (changed) save();
  }

  return { file, setClient, clearClient, clientPublic, clientSecretValue, setMailboxClient, clearMailboxClient, mailboxClientPublic, clientFor, connect, readToken, writeToken, markNeedsSignin, disconnect, forgetAgent, genOf, identityNow, lookupFailed, mailboxPublic, mailboxesPublic, statusOf: (a) => statusOf(load().mailboxes[a], a), hasMailbox, ccOf, setCc, setApproved, setArc, addressOf, watchable, watchOf, setWatch, putPending, pendingFor, markPendingUsed, dropPending, dropAllPending, sweepPending,
    now: () => now(), setMode, modeOf, capOf, setCap, applySettings, isApproved, logSend, reserveSend, releaseSend, reservedCount, sentToday, localDayOf, nextReset, sendCount, outboxAdd, outboxPeek, outboxList, outboxTake, outboxBeginSend, outboxFinish, outboxSendingIds, outboxExpiredIds, tellAdd, tellPending, tellDone, notSentText, sentText, unknownText };
}

module.exports = { createStore, DEFAULT_FILE };
