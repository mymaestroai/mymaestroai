#!/usr/bin/env node
'use strict';
/**
 * API tokens from the terminal (the Users page does the same in the browser). Works on data/auth.db directly, so it
 * also works while the hub is stopped, or before a restart has made new code live.
 *
 *   node scripts/hub-token.js create --name trading-bots --scopes chat,interject,status,wallet-executor --agents trader --out workspaces/degen/bots/.hub-token
 *   node scripts/hub-token.js create --name api-client --scopes openai-api --any-host --expires-days 90
 *   node scripts/hub-token.js list
 *   node scripts/hub-token.js revoke <id>
 *
 * The token is printed once, or with --out written to that file (mode 600) and not printed. The program sends it as the
 * header "Authorization: Bearer hub_…". --data-dir <dir> uses another data folder (tests); without it the account folder is
 * HUB_AUTH_DIR as the server reads it (the install's .env first, else the environment; relative to the install folder), else the
 * install's data/. An unreadable .env stops the command with a message naming it.
 */
const fs = require('fs');
const path = require('path');
const { createAuth, TOKEN_SCOPES, resolveAuthDir } = require(path.join(__dirname, '..', 'lib', 'auth'));

function arg(name, dflt = null) { const i = process.argv.indexOf(`--${name}`); return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : dflt; }
const flag = (name) => process.argv.includes(`--${name}`);

// Default folder: the hub's account folder from the one resolver (lib/auth resolveAuthDir: HUB_AUTH_DIR from the install's .env, else the
// environment, a relative value taken against the install folder, else the install's data folder).
function defaultDataDir(env = process.env) { return resolveAuthDir(env); }
// A .env that exists but cannot be read stops the command here, before any store is opened: guessing the default folder could work on the wrong accounts.
let dataDir;
try { dataDir = arg('data-dir') ? path.resolve(arg('data-dir')) : defaultDataDir(); } catch (e) { console.error(e.message); process.exit(1); }
// This command is a second process on the account file (users.json) and the other protected files: every write it makes there leaves a
// marker line (lib/settings-journal startCliMarking), so the running hub's stamp watch does not report it as an outside edit.
try {
  const sj = require(path.join(__dirname, '..', 'lib', 'settings-journal'));
  sj.enterActor({ kind: 'cli', why: 'command line: token' });
  if (typeof sj.startCliMarking === 'function') {
    // The folder this command works on is marked once. Whether it is the install's data/ or the moved account folder is decided by the
    // journal by full real path (as hub-cli's sameFolder does), so a link or a second spelling of data/ gets no account/ label and
    // the same folder is never marked under two names.
    sj.startCliMarking({ dataDir });
  }
} catch { /* an older install without the journal */ }
const auth = createAuth({ log: () => {}, dataDir });
const cmd = process.argv[2];
try {
  if (cmd === 'create') {
    const r = auth.createToken({ name: arg('name'), scopes: arg('scopes', ''), agents: arg('agents'), models: arg('models'), loopbackOnly: !flag('any-host'), expiresDays: arg('expires-days'), by: 'cli' });
    const t = r.record;
    console.log(`Token "${t.name}" (${t.id}): scopes ${t.scopes.join(', ')}; agents ${t.agents ? t.agents.join(', ') : 'none'};${t.models ? ` models ${t.models.join(', ')};` : ''} ${t.loopbackOnly ? 'this machine only' : 'any host'}; expires ${t.expiresAt || 'never'}.`);
    const out = arg('out');
    if (out) { fs.writeFileSync(out, r.token + '\n', { mode: 0o600 }); fs.chmodSync(out, 0o600); console.log(`Written to ${out} (mode 600); it is not shown again.`); }
    else { console.log('Copy it now; it is not shown again:\n'); console.log(r.token); }
  } else if (cmd === 'list') {
    const list = auth.listTokens();
    if (!list.length) console.log('No tokens.');
    for (const t of list) console.log(`${t.id}  ${t.name.padEnd(20)}  ${t.scopes.join(',').padEnd(40)}  agents=${t.agents ? t.agents.join(',') : '-'}${t.models ? `  models=${t.models.join(',')}` : ''}  ${t.loopbackOnly ? 'local' : 'any-host'}  last used ${t.lastUsed || 'never'}${t.revokedAt ? '  REVOKED' : ''}${t.expiresAt ? `  expires ${t.expiresAt}` : ''}`);
  } else if (cmd === 'revoke') {
    const t = auth.revokeToken(process.argv[3], { by: 'cli' });
    console.log(`Revoked ${t.id} "${t.name}".`);
  } else {
    console.log('Usage: hub-token.js create --name <n> --scopes a,b[,c] [--agents x,y] [--models local/a,openai/*] [--any-host] [--expires-days N] [--out <file>] | list | revoke <id>   [--data-dir <dir>]');
    console.log('Scopes:'); for (const [k, v] of Object.entries(TOKEN_SCOPES)) console.log(`  ${k.padEnd(16)} ${v}`);
    process.exit(cmd ? 1 : 0);
  }
} catch (e) { console.error(`Error: ${e.message}`); process.exit(1); }
