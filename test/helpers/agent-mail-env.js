'use strict';
// Shared setup for the agent-mail tests: a throwaway folder for the store, the key file and the Files folders, a free callback
// port, and a service wired to the stand-in Google (test/fixtures/fake-google.js). Nothing outside the throwaway folder is touched.
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createAgentMail } = require('../../lib/agent-mail');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

const AGENTS = [{ name: 'agent-a', display: 'Agent A' }, { name: 'agent-b', display: 'Agent B' }];

/** makeEnv(google, { atMachine, lifetimeMs, now, identityOf, zoneFor, pinSupported, hooks, installClient (default true; false: no client) }) -> { dir, file, keyFile, service, filesFor(agent), port, journal (a throwaway settings journal), cleanup() } */
// identityOf(agent) -> a string or null: who the agent is now (a test changes what it answers to "make the agent again").
// The mailbox store is strict about identity (a mailbox with no stored identity, or an agent that cannot be told, is not connected),
// so the default tells every agent apart by its name: 'box:<name>'.
// zoneFor(agent) -> a time zone name: the owner's zone for the daily send limit and the owner's day; omitted: 'UTC' (a test must
// never fall back to the owner's real zone, which reads the install's data/ folder).
async function makeEnv(google, { atMachine, lifetimeMs, now, identityOf = (name) => 'box:' + name, zoneFor = () => 'UTC', pinSupported, hooks, installClient = true } = {}) {   // installClient: false = no Google client at all (a token held with no client counts as needs_signin, so a test that writes a token straight into the store needs one); atMachine omitted: the hub's own check (lib/welcome isAtMachine)
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'agent-mail-test-'));
  const file = path.join(dir, 'agent-mail.json');
  const keyFile = path.join(dir, '.key');
  const port = await freePort();
  const filesFor = (agent) => path.join(dir, 'files', agent);
  const service = createAgentMail({
    file, keyFile, callbackPort: port, lifetimeMs, now, atMachine, identityOf, zoneFor, pinSupported, hooks,
    authUrl: google.authUrl, tokenUrl: google.tokenUrl, gmailBase: google.gmailBase,
    filesFolderFor: (agent) => (AGENTS.some((a) => a.name === agent) ? filesFor(agent) : null),
    ownerName: () => 'Owner', agentDisplay: (agent) => (AGENTS.find((a) => a.name === agent) || { display: agent }).display,
  });
  // an install client BEFORE any mailbox gets a token, so the tokens carry its id (tokenClientId); a test replaces it with setClient (no token is bound yet)
  if (installClient) service.store.setClient({ clientId: 'test-install-client-id', clientSecret: 'test-install-secret' });
  // a throwaway change history for the mailbox settings (the install's own journal is never written by a test)
  const journal = require('../../lib/settings-journal').createJournal({ file: path.join(dir, 'settings-journal.jsonl') });
  return {
    dir, file, keyFile, service, filesFor, port, journal,
    cleanup() { try { service.oauth.cancelAll(); } catch { /* none */ } try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } },
  };
}

/** Put a client in the store and finish a sign-in for agent through the pasted-address way. Returns the paste result. */
async function connectMailbox(env, agent = 'agent-a', secret = 'client-secret-value') {
  env.service.store.setClient({ clientId: 'client-id-123456.apps.example.test', clientSecret: secret });
  const s = await env.service.oauth.start({ agent, local: false });
  const state = new URL(s.url).searchParams.get('state');
  return { s, state, result: await env.service.oauth.paste(agent, s.id, `http://localhost:${env.port}/callback?state=${state}&code=good-code`) };
}

module.exports = { makeEnv, connectMailbox, freePort, AGENTS };
