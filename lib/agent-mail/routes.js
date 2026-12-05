'use strict';
// The agent-mail HTTP routes as a pure handler (server.js calls it; tests call it directly). Every route is for an admin's own
// browser session only (the same check as lib/codex-signin-routes: isAdminSession, asked again after a body is read); a member,
// an access token or a service account gets 403, on GET too. Nothing here answers with a secret, a token, a verifier or a code.
//   GET    /api/agent-mail
//   POST   /api/agent-mail/client            { clientId, clientSecret } or { json }
//   DELETE /api/agent-mail/client
//   POST   /api/agent-mail/<agent>/client    { clientId, clientSecret } or { json }   (this mailbox's own Google client; answers { ok, client: { own, clientId (last six) }, status })
//   DELETE /api/agent-mail/<agent>/client    (back to the install client)
//   POST   /api/agent-mail/<agent>/signin    { mode?: 'code' }
//   GET    /api/agent-mail/<agent>/signin/<id>
//   POST   /api/agent-mail/<agent>/signin/<id>/paste   { address }
//   POST   /api/agent-mail/<agent>/disconnect
//   POST   /api/agent-mail/<agent>/settings   { mode?: 'draft'|'send', approved?: [addresses], cc?: [addresses], arc?: [addresses], cap?: 1..200 }
//                                             (one change-history line per changed field, with the admin as who: lib/agent-mail/settings writeWithHistory)
// The two outbox routes (messages waiting for the owner's OK) are the exception to "admin only": for any person signed in in their own
// browser session (personSession(req) -> { id, isAdmin } or null), and answering is only for the person the card was for.
//   GET    /api/agent-mail/outbox           { outbox: [{ id, agent, display, to, cc, subject, createdAt, expiresAt, mine }] } (own; an admin sees all; never the text)
//   POST   /api/agent-mail/outbox/<id>      { action: 'send' | 'cancel' }  (only the card's person; the same decision as the card's "Send this one" / Cancel)
const settingsLib = require('./settings');
const MAX_BODY = 64 * 1024;
const NOT_ADMIN = 'Ask an admin of this Maestro to set up mail for agents.';
const NOT_PERSON = 'Sign in with your own account in your browser to see or answer the messages waiting for your OK.';
const NOT_YOURS = 'That message is waiting for someone else\'s OK.';
const GONE = 'That message is no longer waiting.';
const LOOKUP = 'This agent could not be looked up just now.';
const ID_RE = /^[a-f0-9]{16}$/;

function atMachineDefault(req) { try { return require('../welcome').isAtMachine(req) === true; } catch { return false; } }

/** { clientId, clientSecret } from the two boxes or from the contents of a downloaded client_secret_*.json ("installed" shape), or { error }. */
function parseClient(b) {
  let clientId; let clientSecret;
  if (b && b.json !== undefined && b.json !== null && b.json !== '') {
    let j = b.json;
    if (typeof j === 'string') { if (j.length > MAX_BODY) return { error: 'That file is too big to be a Google client file.' }; try { j = JSON.parse(j); } catch { return { error: 'That is not a Google client file (it is not valid JSON).' }; } }
    if (!j || typeof j !== 'object' || Array.isArray(j)) return { error: 'That is not a Google client file.' };
    if (!j.installed && j.web) return { error: 'That client is a "Web application" client. Make a "Desktop app" client instead.' };
    const c = j.installed;
    if (!c || typeof c !== 'object') return { error: 'That file has no "installed" section. Download the JSON of a "Desktop app" client.' };
    clientId = c.client_id; clientSecret = c.client_secret;
  } else if (b) { clientId = b.clientId; clientSecret = b.clientSecret; }
  const ok = (v) => typeof v === 'string' && v.trim().length >= 3 && v.trim().length <= 300 && !/\s/.test(v.trim());
  if (!ok(clientId)) return { error: 'The Client ID is missing or has spaces in it.' };
  if (!ok(clientSecret)) return { error: 'The Client secret is missing or has spaces in it.' };
  return { clientId: clientId.trim(), clientSecret: clientSecret.trim() };
}

/**
 * handle({ method, pathname, req, isAdminSession, readBody, service, agents, atMachine, actorUser, journal, personSession, recheck }) -> { status, body } or null when the route is not ours.
 *   service = { store, oauth } (lib/agent-mail createAgentMail); agents() -> [{ name, display }] from agents.json.
 *   actorUser: the id of the signed-in admin (the history's who); journal: a test's own settings journal (default: the install's).
 *   personSession(req) -> { id, isAdmin } | null: the person at their own browser session (the outbox routes); recheck: a test's own { agentExists } for a send's decision.
 */
async function handle({ method, pathname, req, isAdminSession, readBody, service, agents, atMachine = atMachineDefault, actorUser = null, journal = null, personSession = () => null, recheck = null }) {
  const p = String(pathname || '');
  if (p !== '/api/agent-mail' && !p.startsWith('/api/agent-mail/')) return null;
  const m = String(method || 'GET').toUpperCase();
  const parts = p.split('/').filter(Boolean).slice(2);   // after 'api', 'agent-mail'
  let route;
  if (!parts.length) route = ['GET', 'list'];
  else if (parts[0] === 'client' && parts.length === 1) route = m === 'DELETE' ? ['DELETE', 'clientDelete'] : ['POST', 'clientSet'];
  else if (parts[0] === 'outbox' && parts.length === 1) route = ['GET', 'outboxList'];
  else if (parts[0] === 'outbox' && parts.length === 2 && !['disconnect', 'settings', 'signin', 'client'].includes(parts[1])) route = ['POST', 'outboxAct'];   // (an agent named "outbox" keeps its own pages)
  else if (parts.length === 2 && parts[1] === 'client') route = m === 'DELETE' ? ['DELETE', 'mbxClientDelete'] : ['POST', 'mbxClientSet'];
  else if (parts.length === 2 && parts[1] === 'disconnect') route = ['POST', 'disconnect'];
  else if (parts.length === 2 && parts[1] === 'settings') route = ['POST', 'settings'];
  else if (parts.length === 2 && parts[1] === 'signin') route = ['POST', 'start'];
  else if (parts.length === 3 && parts[1] === 'signin') route = ['GET', 'status'];
  else if (parts.length === 4 && parts[1] === 'signin' && parts[3] === 'paste') route = ['POST', 'paste'];
  else return { status: 404, body: { ok: false, error: 'No such page.' } };
  if (m !== route[0]) return { status: 405, body: { ok: false, error: 'Not allowed.' } };
  const readJson = async () => {
    let text;
    try { text = String(await readBody(req) || ''); } catch { return { status: 413, body: { ok: false, error: 'That was too big.' } }; }
    if (Buffer.byteLength(text, 'utf8') > MAX_BODY) return { status: 413, body: { ok: false, error: 'That was too big.' } };
    if (!text) return { b: {} };
    try { const b = JSON.parse(text); return { b: b && typeof b === 'object' ? b : {} }; } catch { return { status: 400, body: { ok: false, error: 'That was not understood.' } }; }
  };
  // The messages waiting for the owner's OK (lib/agent-mail/outbox): for the PERSON signed in in their own browser session (an admin or a
  // member who owns the agent), not only admins. The list shows a person their own waiting sends (an admin sees every one, marked mine or not);
  // only the person the card was for may answer, asked again after the body is read. Never the text of a message.
  if (route[1] === 'outboxList' || route[1] === 'outboxAct') {
    const person = () => { try { const p = personSession(req); return p && p.id ? { id: String(p.id), isAdmin: p.isAdmin === true } : null; } catch { return null; } };
    if (!person()) return { status: 403, body: { ok: false, error: NOT_PERSON } };
    try {
      const { store } = service;
      if (route[1] === 'outboxList') {
        const me = person();
        if (!me) return { status: 403, body: { ok: false, error: NOT_PERSON } };
        const list = (() => { try { return agents() || []; } catch { return []; } })();
        const display = (n) => { const a = list.find((x) => x && x.name === n); return (a && (a.display || a.name)) || n; };
        const rows = store.outboxList(me.isAdmin ? {} : { forUser: me.id });
        return { status: 200, body: { outbox: rows.map((e) => ({ id: e.id, agent: e.agent, display: display(e.agent), to: e.to, cc: e.cc, subject: e.subject, createdAt: e.createdAt, expiresAt: e.expiresAt, mine: e.forUser === me.id })) } };
      }
      let id; try { id = decodeURIComponent(parts[1]); } catch { id = ''; }
      const r = await readJson();
      if (r.status) return r;
      const me = person();   // asked again after the body is read
      if (!me) return { status: 403, body: { ok: false, error: NOT_PERSON } };
      if (!ID_RE.test(id)) return { status: 404, body: { ok: false, error: GONE } };
      const e = store.outboxPeek(id);
      if (!e) return { status: 404, body: { ok: false, error: GONE } };
      if (e.forUser !== me.id) return { status: 403, body: { ok: false, error: NOT_YOURS } };   // only the person the card was for, an admin included
      const action = r.b.action;
      if (action !== 'send' && action !== 'cancel') return { status: 400, body: { ok: false, error: 'Say send or cancel.' } };
      const out = await require('./outbox').decide(service, id, action, recheck || {});
      if (out.state === 'gone') return { status: 409, body: { ok: false, error: GONE } };
      return { status: 200, body: { ok: true, state: out.state, ...(out.state === 'refused' && out.reason ? { reason: out.reason } : {}) } };   // the reason only when a Send was refused (never the text)
    } catch {
      return { status: 500, body: { ok: false, error: 'Mail for agents could not answer.' } };
    }
  }
  if (!isAdminSession(req)) return { status: 403, body: { ok: false, error: NOT_ADMIN } };

  const names = () => { try { return agents() || []; } catch { return []; } };
  let agent = null;
  if (!['list', 'clientSet', 'clientDelete'].includes(route[1])) {
    let name; try { name = decodeURIComponent(parts[0]); } catch { name = ''; }
    agent = names().find((a) => a && a.name === name) || null;
    if (!agent) return { status: 404, body: { ok: false, error: 'No such agent.' } };
  }
  try {
    const { store, oauth } = service;
    switch (route[1]) {
      case 'list': {
        const list = names();
        const display = (n) => { const a = list.find((x) => x.name === n); return (a && (a.display || a.name)) || n; };
        const known = new Set(list.map((a) => a.name));
        return { status: 200, body: {
          client: store.clientPublic(),
          mailboxes: store.mailboxesPublic().filter((x) => known.has(x.agent)).map((x) => ({ agent: x.agent, display: display(x.agent), address: x.address, mode: x.mode, approved: x.approved, arcSenders: x.arcSenders, cc: x.cc, cap: x.cap, status: x.status, connectedAt: x.connectedAt, client: store.mailboxClientPublic(x.agent) })),
          agents: list.map((a) => ({ name: a.name, display: a.display || a.name })),
        } };
      }
      case 'clientSet': {
        const r = await readJson();
        if (r.status) return r;
        if (!isAdminSession(req)) return { status: 403, body: { ok: false, error: NOT_ADMIN } };
        const c = parseClient(r.b);
        if (c.error) return { status: 400, body: { ok: false, error: c.error } };
        store.setClient(c);
        return { status: 200, body: { ok: true } };
      }
      case 'clientDelete':
        store.clearClient();
        return { status: 200, body: { ok: true } };
      // One mailbox's own Google client (admin's own session, asked again after the body is read; the same validation as the install client).
      // The mailbox's waiting sign-ins end first; the store then changes its gen, so a sign-in or refresh made with the old client commits nothing,
      // and the mailbox needs to sign in again. The answer carries { own, clientId (last six) } and never the secret.
      case 'mbxClientSet': {
        const idBefore = store.identityNow(agent.name);   // who this agent is before the body is read
        if (!idBefore) return { status: 409, body: { ok: false, error: LOOKUP } };
        const r = await readJson();
        if (r.status) return r;
        if (!isAdminSession(req)) return { status: 403, body: { ok: false, error: NOT_ADMIN } };
        if (!names().some((a) => a && a.name === agent.name) || store.identityNow(agent.name) !== idBefore) return { status: 404, body: { ok: false, error: 'No such agent.' } };   // (deleted, or replaced under the same name, while the body was read)
        const c = parseClient(r.b);
        if (c.error) return { status: 400, body: { ok: false, error: c.error } };
        try { if (oauth && oauth.cancelFor) oauth.cancelFor(agent.name, 'clientChanged'); } catch { /* the store change below drops the sign-in anyway */ }
        store.setMailboxClient(agent.name, c);
        return { status: 200, body: { ok: true, client: store.mailboxClientPublic(agent.name), status: store.statusOf(agent.name) } };
      }
      case 'mbxClientDelete': {
        if (!store.identityNow(agent.name)) return { status: 409, body: { ok: false, error: LOOKUP } };
        if (!store.mailboxClientPublic(agent.name).own) return { status: 200, body: { ok: true, changed: false, client: store.mailboxClientPublic(agent.name), status: store.statusOf(agent.name) } };   // nothing to remove: sign-ins are left alone
        try { if (oauth && oauth.cancelFor) oauth.cancelFor(agent.name, 'clientChanged'); } catch { /* the store change below drops the sign-in anyway */ }
        const had = store.clearMailboxClient(agent.name);
        return { status: 200, body: { ok: true, changed: had, client: store.mailboxClientPublic(agent.name), status: store.statusOf(agent.name) } };
      }
      case 'start': {
        const r = await readJson();
        if (r.status) return r;
        if (!isAdminSession(req)) return { status: 403, body: { ok: false, error: NOT_ADMIN } };
        try { const restarting = require('../restart').restartGate.refusal(); if (restarting) return { status: 503, body: restarting }; } catch { /* no gate */ }
        if (!store.clientPublic().set && !store.mailboxClientPublic(agent.name).own) return { status: 409, body: { ok: false, error: 'Connect Google first (the client details are missing).' } };
        // Decided from the connection and its headers only; the body can only choose the safer way (mode: 'code').
        const local = atMachine(req) === true && r.b.mode !== 'code';
        const s = await oauth.start({ agent: agent.name, local });
        if (s.error) return { status: 409, body: { ok: false, error: s.error } };
        let host = ''; try { host = new URL(s.url).origin + new URL(s.url).pathname; } catch { host = ''; }
        if (host !== oauth.authBase()) return { status: 500, body: { ok: false, error: 'The sign-in could not start.' } };
        return { status: 200, body: { id: s.id, url: s.url, finishesByItself: s.finishesByItself === true } };
      }
      case 'status': {
        const id = decodeURIComponent(parts[2] || '');
        const s = ID_RE.test(id) ? oauth.status(agent.name, id) : null;
        return s ? { status: 200, body: s } : { status: 200, body: { state: 'failed', error: 'That sign-in is not known here. Start the sign-in again.' } };
      }
      case 'paste': {
        const id = decodeURIComponent(parts[2] || '');
        const r = await readJson();
        if (r.status) return r;
        if (!isAdminSession(req)) return { status: 403, body: { ok: false, error: NOT_ADMIN } };
        if (!ID_RE.test(id)) return { status: 200, body: { state: 'failed', error: 'That sign-in is not known here. Start the sign-in again.' } };
        const out = await oauth.paste(agent.name, id, r.b.address);
        if (out.ok) return { status: 200, body: { state: 'done', address: out.address } };
        const now = oauth.status(agent.name, id);
        // A wrong paste leaves the sign-in waiting; the reason is in error. Otherwise the sign-in's own end state.
        return { status: 200, body: { state: now ? now.state : 'failed', error: out.message } };
      }
      case 'disconnect':
        try { if (oauth && oauth.cancelFor) oauth.cancelFor(agent.name); } catch { /* the store change below drops the sign-in anyway */ }
        store.disconnect(agent.name);
        return { status: 200, body: { ok: true } };
      case 'settings': {
        // The mailbox's mode, approved senders, ARC list, always-CC list and daily limit: an admin's own browser session, asked again after the body is read.
        // (No agent tool reaches this; the lead's change_setting writes the same fields through lib/agent-mail/settings after the owner's card.)
        const r = await readJson();
        if (r.status) return r;
        if (!isAdminSession(req)) return { status: 403, body: { ok: false, error: NOT_ADMIN } };
        if (store.statusOf(agent.name) === 'none') return { status: 409, body: { ok: false, error: 'Connect a mailbox for this agent first.' } };
        const v = settingsLib.validate(r.b, store.mailboxPublic(agent.name));
        if (v.error) return { status: 400, body: { ok: false, error: v.error } };
        // One history line per field that changed (who: the admin, what, before, after), written before the change and committed after it.
        // The admin is the person of this request (server.js passes actorUser); a test may pass its own journal.
        const w = settingsLib.writeWithHistory(store, agent.name, v.set, { ...(journal ? { journal } : {}), ...(actorUser ? { actor: { kind: 'person', user: String(actorUser) } } : {}) });
        if (!w.ok) return { status: 500, body: { ok: false, error: w.error } };
        const mb = store.mailboxPublic(agent.name);
        return { status: 200, body: { ok: true, mailbox: { agent: mb.agent, mode: mb.mode, approved: mb.approved, arcSenders: mb.arcSenders, cc: mb.cc, cap: mb.cap } } };
      }
      default:
        return { status: 404, body: { ok: false, error: 'No such page.' } };
    }
  } catch {
    return { status: 500, body: { ok: false, error: 'Mail for agents could not answer.' } };
  }
}

module.exports = { handle, parseClient, NOT_ADMIN, MAX_BODY };
