'use strict';
// The hub's one agent-mail service: store + sign-in + Gmail client, built once (lib/sdk-chat and server.js ask for it).
// Endpoints for tests and stand-in proofs: the environment names AGENT_MAIL_GOOGLE_AUTH, AGENT_MAIL_GOOGLE_TOKEN and
// AGENT_MAIL_GMAIL_BASE (or the constructor options); the defaults are Google's own. Never from the settings store: a plain
// settings save passes unknown keys through, and the token address receives the client secret and the sign-in code.
const { createStore } = require('./store');
const { createOAuth, DEFAULT_AUTH, DEFAULT_TOKEN, DEFAULT_GMAIL } = require('./oauth');
const { createGmail } = require('./gmail');

const setting = (key, dflt) => () => process.env[key] || dflt;

/** Who an agent is, for the mailbox: its box id (lib/agents identityOf), or null when there is no such agent or the list cannot be read. */
function agentIdentity(name) { try { return require('../agents').agentIdentity(name) || null; } catch { return null; } }

/** createAgentMail(opts) -> { store, oauth, gmail, forgetAgent }; opts override the file, key file, endpoints and helpers (tests).
 *  opts.identityOf(name) -> a string or null: who the agent is now. Strict: a mailbox is usable only while this returns the very
 *  identity stored when it was connected; with the default (nobody can be told) no mailbox can be connected, so tests pass one.
 *  opts.pinSupported / opts.hooks: test seams of gmail.saveAttachment. */
function createAgentMail(opts = {}) {
  const store = opts.store || createStore({ file: opts.file, keyFile: opts.keyFile, now: opts.now, identityOf: opts.identityOf, zoneFor: opts.zoneFor });
  const authUrl = opts.authUrl || setting('AGENT_MAIL_GOOGLE_AUTH', DEFAULT_AUTH);
  const tokenUrl = opts.tokenUrl || setting('AGENT_MAIL_GOOGLE_TOKEN', DEFAULT_TOKEN);
  const gmailBase = opts.gmailBase || setting('AGENT_MAIL_GMAIL_BASE', DEFAULT_GMAIL);
  const oauth = createOAuth({ store, authUrl, tokenUrl, gmailBase, callbackPort: opts.callbackPort, lifetimeMs: opts.lifetimeMs, atMachine: opts.atMachine, fetchImpl: opts.fetchImpl, now: opts.now });
  const gmail = createGmail({ store, baseUrl: gmailBase, tokenUrl, filesFolderFor: opts.filesFolderFor, ownerName: opts.ownerName, agentDisplay: opts.agentDisplay, fetchImpl: opts.fetchImpl, now: opts.now, pinSupported: opts.pinSupported, hooks: opts.hooks });
  /** An agent was deleted (or a new one takes its name): its waiting sign-ins end, and its mailbox record (token, settings, watch
   *  state) is removed, so nobody who gets the name later inherits it. true when there was anything to remove. */
  function forgetAgent(name) {
    const agent = String(name || '');
    if (!agent) return false;
    let cancelled = false;
    try { cancelled = oauth.cancelFor(agent); } catch { /* the store removal below drops the sign-ins anyway */ }
    return store.forgetAgent(agent) || cancelled;
  }
  return { store, oauth, gmail, forgetAgent };
}

let shared = null;
function getAgentMail() { return shared || (shared = createAgentMail({ identityOf: agentIdentity })); }

/** For lib/agents (an agent is deleted, or created under a name): drop that name's mailbox. Never throws: deleting an agent
 *  must not fail because of its mailbox. */
function forgetAgent(name) {
  try { return getAgentMail().forgetAgent(name); }
  catch (e) { console.error(`[agent-mail] could not remove the mailbox kept for agent "${name}" (${e && e.message ? e.message : 'error'})`); return false; }
}

module.exports = { createAgentMail, getAgentMail, forgetAgent };
