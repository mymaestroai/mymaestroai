'use strict';
// lib/sandbox.js exec: SCRATCH is passed with -e only for a granted, usable scratch folder; otherwise the script starts with `unset SCRATCH; `.
// A docker stand-in records every call: nothing reaches the real Docker or the install's data/. The sandbox module is loaded from a
// throwaway copy of the install (as the allowances test does), so its scratch check looks at that copy's workspaces folder.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const iso = makeIsolatedInstall('sbx-scratch-');
const sandboxMod = require(path.join(iso.lib, 'sandbox'));
const tp = require(path.join(iso.lib, 'tool-policy'));
tp.setMemberProviders({ memberDefaults: () => ({}), ownerGrants: () => ({}) });

const IMG_ID = `sha256:${'cd'.repeat(32)}`;
const TAG = `sbxs-${process.pid}`;
const WSROOT = path.join(tp.HUB_ROOT, 'workspaces');
const made = [];
test.after(() => { for (const w of made) fs.rmSync(w, { recursive: true, force: true }); });
const labelsIn = (args) => { const l = {}; args.forEach((x, i) => { if (args[i - 1] === '--label') { const j = String(x).indexOf('='); l[String(x).slice(0, j)] = String(x).slice(j + 1); } }); return l; };

function rig(name) {
  const calls = [], states = {}, made2 = {}, vols = new Map();
  const agent = { name, model: 'claude-sdk/claude-haiku-5-5' };
  const ws = path.join(WSROOT, name);
  fs.mkdirSync(ws, { recursive: true }); made.push(ws);
  const docker = async (args) => {
    calls.push(args);
    const cmd = args[0];
    if (cmd === 'volume' && args[1] === 'inspect') { if (!vols.has(args[4])) throw Object.assign(new Error('no such volume'), { stderr: `Error response from daemon: get ${args[4]}: no such volume` }); return { stdout: JSON.stringify(vols.get(args[4])) + '\n', stderr: '' }; }
    if (cmd === 'volume' && args[1] === 'create') { const n = args[args.length - 1]; if (!vols.has(n)) vols.set(n, labelsIn(args)); return { stdout: n + '\n', stderr: '' }; }
    if (args[0] === 'image' && args[1] === 'inspect') return { stdout: IMG_ID + '\n', stderr: '' };
    if (cmd === 'inspect' && args[1] === '--type') { const n = args[5]; if (!states[n]) throw Object.assign(new Error(`Command failed: docker inspect ${n}`), { stderr: `Error response from daemon: No such container: ${n}` }); return { stdout: n + ' ' + JSON.stringify(made2[n]) + '\n', stderr: '' }; }
    if (cmd === 'inspect' && args.some(x => String(x).includes('{{range .Mounts}}{{if eq .Type "volume"}}'))) { const n = args[args.length - 1]; return { stdout: `/home/agent=${homeOf.get(n) || ''}\n`, stderr: '' }; }
    if (cmd === 'inspect') { const st = states[args[args.length - 1]]; if (!st) throw new Error('No such container'); if (args.includes('{{.HostConfig.Init}}')) return { stdout: 'true\n', stderr: '' }; if (String(args[2]).includes('.Mounts')) return { stdout: '', stderr: '' }; return { stdout: st + '\n', stderr: '' }; }
    if (cmd === 'create') { const n = args[args.indexOf('--name') + 1]; states[n] = 'created'; made2[n] = labelsIn(args); const h = args.find((x, i) => args[i - 1] === '-v' && String(x).endsWith(':/home/agent')); if (h) homeOf.set(n, h.slice(0, -':/home/agent'.length)); return { stdout: 'id\n', stderr: '' }; }
    if (cmd === 'start') { states[args[args.length - 1]] = 'running'; return { stdout: '', stderr: '' }; }
    return { stdout: '', stderr: '' };
  };
  const homeOf = new Map();
  let grant = null;
  const sb = sandboxMod.createSandbox({
    docker, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-scratch-data-')), uid: 1234, gid: 5678, image: 'agent-hub-sandbox:test', log: () => {},
    isMemberOwned: () => false, workspaceFor: () => ws, rootsFor: () => [],
    allowancesFor: () => grant,
  });
  return { sb, calls, agent, ws, scratch: path.join(ws, 'scratch'), setGrant: (g) => { grant = g; } };
}
const execCall = (calls) => calls.filter(c => c[0] === 'exec' && c.includes('setsid')).pop();

test('exec: a granted, real scratch folder is passed with -e SCRATCH=<path>; the script does not unset it', async () => {
  const r = rig(`${TAG}-on`);
  fs.mkdirSync(r.scratch, { recursive: true });
  r.setGrant({ scratch: r.scratch, envPaths: { SCRATCH: r.scratch }, appendFiles: [] });
  await r.sb.exec(r.agent, 'echo hi');
  const c = execCall(r.calls);
  assert.ok(c, 'an exec call was made');
  const i = c.indexOf('-e');
  assert.ok(i > 0 && c[i + 1] === `SCRATCH=${r.scratch}`, `args hold -e SCRATCH=<path>: ${c.join(' ')}`);
  const script = c[c.indexOf('-c') + 1];
  assert.ok(!script.startsWith('unset SCRATCH; '), 'no unset when it is set');
});

test('exec: no grant, or a scratch that is not usable (missing, a link), runs with `unset SCRATCH; ` and no -e', async () => {
  const none = rig(`${TAG}-none`);
  none.setGrant({ scratch: null, envPaths: {}, appendFiles: [] });
  await none.sb.exec(none.agent, 'echo hi');
  let c = execCall(none.calls);
  assert.ok(!c.includes('-e'), 'no -e');
  assert.ok(c[c.indexOf('-c') + 1].startsWith('unset SCRATCH; '));
  // granted but the folder does not exist
  const missing = rig(`${TAG}-missing`);
  missing.setGrant({ scratch: missing.scratch, envPaths: { SCRATCH: missing.scratch }, appendFiles: [] });
  await missing.sb.exec(missing.agent, 'echo hi');
  c = execCall(missing.calls);
  assert.ok(!c.includes('-e') && c[c.indexOf('-c') + 1].startsWith('unset SCRATCH; '), 'a missing folder is not used');
  // granted but the folder is a link
  const link = rig(`${TAG}-link`);
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-scratch-other-'));
  fs.symlinkSync(other, link.scratch);
  link.setGrant({ scratch: link.scratch, envPaths: { SCRATCH: link.scratch }, appendFiles: [] });
  await link.sb.exec(link.agent, 'echo hi');
  c = execCall(link.calls);
  assert.ok(!c.includes('-e') && c[c.indexOf('-c') + 1].startsWith('unset SCRATCH; '), 'a link is not used');
  fs.rmSync(other, { recursive: true, force: true });
});
