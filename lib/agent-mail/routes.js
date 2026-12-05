'use strict';
// The agent-mail HTTP routes as a pure handler (server.js calls it; tests call it directly). Every route is for an admin's own
// browser session only (the same check as lib/codex-signin-routes: isAdminSession, asked again after a body is read); a member,
// an access token or a service account gets 403, on GET too. Nothing here answers with a secret, a token, a verifier or a code.
//   GET    /api/agent-mail
//   POST   /api/agent-mail/client            { clientId, clientSecret } or { json }
//   DELETE /api/agent-mail/client
//   POST   /api/agent-mail/<agent>/signin    { mode?: 'code' }
//   GET    /api/agent-mail/<agent>/signin/<id>
//   POST   /api/agent-mail/<agent>/signin/<id>/paste   { address }
//   POST   /api/agent-mail/<agent>/disconnect
const MAX_BODY = 64 * 1024;
const NOT_ADMIN = 'Ask an admin of this Maestro to set up mail for agents.';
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
 * handle({ method, pathname, req, isAdminSession, readBody, service, agents, atMachine }) -> { status, body } or null when the route is not ours.
 *   service = { store, oauth } (lib/agent-mail createAgentMail); agents() -> [{ name, display }] from agents.json.
 */
async function handle({ method, pathname, req, isAdminSession, readBody, service, agents, atMachine = atMachineDefault }) {
  const p = String(pathname || '');
  if (p !== '/api/agent-mail' && !p.startsWith('/api/agent-mail/')) return null;
  const m = String(method || 'GET').toUpperCase();
  const parts = p.split('/').filter(Boolean).slice(2);   // after 'api', 'agent-mail'
  let route;
  if (!parts.length) route = ['GET', 'list'];
  else if (parts[0] === 'client' && parts.length === 1) route = m === 'DELETE' ? ['DELETE', 'clientDelete'] : ['POST', 'clientSet'];
  else if (parts.length === 2 && parts[1] === 'disconnect') route = ['POST', 'disconnect'];
  else if (parts.length === 2 && parts[1] === 'signin') route = ['POST', 'start'];
  else if (parts.length === 3 && parts[1] === 'signin') route = ['GET', 'status'];
  else if (parts.length === 4 && parts[1] === 'signin' && parts[3] === 'paste') route = ['POST', 'paste'];
  else return { status: 404, body: { ok: false, error: 'No such page.' } };
  if (m !== route[0]) return { status: 405, body: { ok: false, error: 'Not allowed.' } };
  if (!isAdminSession(req)) return { status: 403, body: { ok: false, error: NOT_ADMIN } };

  const names = () => { try { return agents() || []; } catch { return []; } };
  let agent = null;
  if (!['list', 'clientSet', 'clientDelete'].includes(route[1])) {
    let name; try { name = decodeURIComponent(parts[0]); } catch { name = ''; }
    agent = names().find((a) => a && a.name === name) || null;
    if (!agent) return { status: 404, body: { ok: false, error: 'No such agent.' } };
  }
  const readJson = async () => {
    let text;
    try { text = String(await readBody(req) || ''); } catch { return { status: 413, body: { ok: false, error: 'That was too big.' } }; }
    if (Buffer.byteLength(text, 'utf8') > MAX_BODY) return { status: 413, body: { ok: false, error: 'That was too big.' } };
    if (!text) return { b: {} };
    try { const b = JSON.parse(text); return { b: b && typeof b === 'object' ? b : {} }; } catch { return { status: 400, body: { ok: false, error: 'That was not understood.' } }; }
  };
  try {
    const { store, oauth } = service;
    switch (route[1]) {
      case 'list': {
        const list = names();
        const display = (n) => { const a = list.find((x) => x.name === n); return (a && (a.display || a.name)) || n; };
        const known = new Set(list.map((a) => a.name));
        return { status: 200, body: {
          client: store.clientPublic(),
          mailboxes: store.mailboxesPublic().filter((x) => known.has(x.agent)).map((x) => ({ agent: x.agent, display: display(x.agent), address: x.address, mode: x.mode, approved: x.approved, cc: x.cc, status: x.status, connectedAt: x.connectedAt })),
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
      case 'start': {
        const r = await readJson();
        if (r.status) return r;
        if (!isAdminSession(req)) return { status: 403, body: { ok: false, error: NOT_ADMIN } };
        try { const restarting = require('../restart').restartGate.refusal(); if (restarting) return { status: 503, body: restarting }; } catch { /* no gate */ }
        if (!store.clientPublic().set) return { status: 409, body: { ok: false, error: 'Connect Google first (the client details are missing).' } };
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
      default:
        return { status: 404, body: { ok: false, error: 'No such page.' } };
    }
  } catch {
    return { status: 500, body: { ok: false, error: 'Mail for agents could not answer.' } };
  }
}

module.exports = { handle, parseClient, NOT_ADMIN, MAX_BODY };
