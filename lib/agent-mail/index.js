'use strict';
// The hub's one agent-mail service: store + sign-in + Gmail client, built once (lib/sdk-chat and server.js ask for it).
// Endpoints for tests and stand-in proofs: the environment names AGENT_MAIL_GOOGLE_AUTH, AGENT_MAIL_GOOGLE_TOKEN and
// AGENT_MAIL_GMAIL_BASE (or the constructor options); the defaults are Google's own. Never from the settings store: a plain
// settings save passes unknown keys through, and the token address receives the client secret and the sign-in code.
const { createStore } = require('./store');
const { createOAuth, DEFAULT_AUTH, DEFAULT_TOKEN, DEFAULT_GMAIL } = require('./oauth');
const { createGmail } = require('./gmail');

const setting = (key, dflt) => () => process.env[key] || dflt;

/** createAgentMail(opts) -> { store, oauth, gmail }; opts override the file, key file, endpoints and helpers (tests). */
function createAgentMail(opts = {}) {
  const store = opts.store || createStore({ file: opts.file, keyFile: opts.keyFile, now: opts.now });
  const authUrl = opts.authUrl || setting('AGENT_MAIL_GOOGLE_AUTH', DEFAULT_AUTH);
  const tokenUrl = opts.tokenUrl || setting('AGENT_MAIL_GOOGLE_TOKEN', DEFAULT_TOKEN);
  const gmailBase = opts.gmailBase || setting('AGENT_MAIL_GMAIL_BASE', DEFAULT_GMAIL);
  const oauth = createOAuth({ store, authUrl, tokenUrl, gmailBase, callbackPort: opts.callbackPort, lifetimeMs: opts.lifetimeMs, atMachine: opts.atMachine, fetchImpl: opts.fetchImpl, now: opts.now });
  const gmail = createGmail({ store, baseUrl: gmailBase, tokenUrl, filesFolderFor: opts.filesFolderFor, ownerName: opts.ownerName, agentDisplay: opts.agentDisplay, fetchImpl: opts.fetchImpl, now: opts.now });
  return { store, oauth, gmail };
}

let shared = null;
function getAgentMail() { return shared || (shared = createAgentMail()); }

module.exports = { createAgentMail, getAgentMail };
