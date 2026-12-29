'use strict';
// Module manifest keys server.callerFiles (the calling agent's own Files folder as __files) and server.hubHome (MODULE_HUB_HOME).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
// lib/ comes from a throwaway install, so nothing under the real data/ is touched.
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('module-caller-files-iso-');
const L = (p) => require(path.join(ISO.lib, p));
const manifestLib = L('modules/manifest');
const { createConnectors } = L('connectors');
const { HUB_HOME } = L('hub-home');

const GUARD = path.join(ISO.lib, 'modules', 'mcp-guard.js');
const HUB_SECRET = 'cd'.repeat(32);
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const rm = (d) => fs.rmSync(d, { recursive: true, force: true });
const BASE = { id: 'demo', name: 'Demo', category: 'Test', summary: 'A test module.', risk: 'read', server: { type: 'mcp-stdio', script: 'server.js' }, tools: { peek: 'read', echo: 'write' } };
const SERVER = `
let buf = '';
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'x', version: '1' } } });
    else if (m.method === 'tools/list') out({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'peek', inputSchema: { type: 'object', properties: {} } }, { name: 'echo', inputSchema: { type: 'object', properties: {} } }] } });
    else if (m.method === 'tools/call') out({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify({ args: m.params.arguments, hubHome: process.env.MODULE_HUB_HOME === undefined ? null : process.env.MODULE_HUB_HOME }) }] } });
  }
});
`;

async function withGuard(server, fn, env = {}) {
  const dir = tmp('hub-cf-');
  const root = path.join(dir, 'root'); const md = path.join(root, 'demo');
  fs.mkdirSync(md, { recursive: true });
  fs.writeFileSync(path.join(md, 'module.json'), JSON.stringify({ ...BASE, server: { ...BASE.server, ...server } }));
  fs.writeFileSync(path.join(md, 'setup.json'), JSON.stringify({ steps: [{ id: 'install', type: 'install', title: 'Install' }, { id: 'done', type: 'finish', title: 'Finish' }] }));
  fs.writeFileSync(path.join(md, 'server.js'), SERVER);
  const g = spawn(process.execPath, [GUARD, 'demo', '--root', root, '--data', path.join(dir, 'modules'), '--state', path.join(dir, 'modules.json'), '--connectors', path.join(dir, 'connectors.json')],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH, MYMAESTRO_HUB_SECRET: HUB_SECRET, HUB_HOME: process.env.HUB_HOME, HUB_AUTH_DIR: process.env.HUB_AUTH_DIR, ...env } });
  const out = []; let buf = '';
  g.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { out.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  g.stderr.on('data', d => { if (process.env.CFDBG) process.stderr.write(d); });
  const send = (m) => g.stdin.write(JSON.stringify(m) + '\n');
  const until = async (f) => { for (let i = 0; i < 100; i++) { if (f()) return true; await new Promise(res => setTimeout(res, 50)); } return false; };
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    await fn({ call: async (id, name, args) => { send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }); assert.ok(await until(() => out.some(m => m.id === id))); return JSON.parse(out.find(m => m.id === id).result.content[0].text); } });
  } finally { g.kill(); rm(dir); }
}

function rig(o = {}) {
  const dir = tmp('hub-cfc-');
  const all = [];
  class FakeClient extends EventEmitter {
    constructor(command, args, opts) { super(); this.opts = opts; this.calls = []; all.push(this); }
    async connect() {} async listTools() { return [{ name: 'one' }]; } async disconnect() {}
    async callTool(name, args) { this.calls.push({ name, args }); return { content: [{ type: 'text', text: 'ok' }] }; }
  }
  const cx = createConnectors({ file: path.join(dir, 'connectors.json'), keyFile: path.join(dir, '.auth-key'), McpClient: FakeClient, log: (...a) => { if (process.env.CFDBG) console.error(...a); }, unlockTtlMs: 0, baseEnv: { PATH: process.env.PATH }, leadNames: () => ['owner'], zone: () => 'UTC', ...o });
  const up = (extra = {}) => cx.upsert({ id: 'rc', label: 'Remote', kind: 'mcp', command: process.execPath, args: ['x'], module: 'rc', enabled: true, agents: ['adm', 'mem', 'team', 'ghost', 'odd name'], ...extra }, { byModule: true });
  const last = () => all[all.length - 1].calls[all[all.length - 1].calls.length - 1].args;
  const callAs = async (agent, args = {}) => { const s = (await cx.toolSpecsFor(agent)).find(x => x.connector === 'rc'); await s.handler(args); return last(); };
  return { cx, up, callAs, all, done: () => { cx.shutdown(); rm(dir); } };
}
const RECORDS = {
  adm: { name: 'adm', owner: 'a1' },
  mem: { name: 'mem', owner: 'm1' },
  team: { name: 'team', policy: { roots: [path.join(HUB_HOME, 'medical')] } },
  'odd name': { name: 'odd name' },
};
const INJECT = { getAgentRecord: (n) => RECORDS[n] || null, adminIds: () => ['a1'] };

test('manifest: server.callerFiles needs server.callerIdentity true; both keys are booleans', () => {
  const p = (extra) => manifestLib.validateManifest({ ...BASE, server: { ...BASE.server, ...extra } }, 'demo').problems.join('|');
  assert.strictEqual(p({ callerIdentity: true, callerFiles: true }), '');
  assert.strictEqual(p({ callerIdentity: true, callerFiles: false }), '');
  assert.strictEqual(p({ callerFiles: false }), '');
  assert.match(p({ callerFiles: true }), /server\.callerFiles needs server\.callerIdentity/);
  assert.match(p({ callerIdentity: false, callerFiles: true }), /server\.callerFiles needs server\.callerIdentity/);
  for (const bad of ['yes', 1, null, {}]) assert.match(p({ callerIdentity: true, callerFiles: bad }), /server\.callerFiles must be true or false/);
  assert.strictEqual(p({ hubHome: true }), '');
  assert.strictEqual(p({ hubHome: false }), '');
  for (const bad of ['yes', 1, null]) assert.match(p({ hubHome: bad }), /server\.hubHome must be true or false/);
});

test('connectors: callerFiles is a module-connector option that needs callerIdentity', async () => {
  const r = rig(INJECT);
  try {
    r.up({ callerIdentity: false, callerFiles: true });
    assert.ok(!('__files' in await r.callAs('adm')), 'callerFiles without callerIdentity does nothing');
    r.up({ callerIdentity: true, callerFiles: true });
    assert.strictEqual((await r.callAs('adm')).__files, path.join(HUB_HOME, 'share', 'adm'));
    r.up({ callerIdentity: true, callerFiles: false });
    assert.ok(!('__files' in await r.callAs('adm')), 'switched off again');
    assert.throws(() => r.cx.upsert({ id: 'rc', callerFiles: true }), /belongs to the/, 'module managed');
    const plain = r.cx.upsert({ id: 'plain', kind: 'mcp', command: process.execPath, args: ['x'], callerFiles: true });
    assert.ok(!plain.callerFiles, 'not a module connector');
  } finally { r.done(); }
});

test('connectors: an admin-owned agent carries __files = its own folder; the caller-sent value is replaced', async () => {
  const r = rig(INJECT);
  try {
    r.up({ callerIdentity: true, callerFiles: true });
    const a = await r.callAs('adm', { x: 1, __files: '/etc' });
    assert.strictEqual(a.__agent, 'adm');
    assert.strictEqual(a.__files, path.join(HUB_HOME, 'share', 'adm'));
    assert.ok(path.isAbsolute(a.__files));
    assert.strictEqual(a.x, 1);
    assert.ok(!fs.existsSync(a.__files), 'the hub does not make the folder');
    // an agent with a record but no owner (the owner\'s own agents) gets share/<name> as well
    assert.strictEqual((await r.callAs('odd name')).__files, path.join(HUB_HOME, 'share', 'odd_name'));
  } finally { r.done(); }
});

test('connectors: member-owned, team, unknown and failing lookups give __files = ""', async () => {
  const r = rig(INJECT);
  try {
    r.up({ callerIdentity: true, callerFiles: true });
    assert.strictEqual((await r.callAs('mem', { __files: '/etc' })).__files, '', 'member-owned');
    assert.strictEqual((await r.callAs('team', { __files: '/etc' })).__files, '', 'team agent');
    assert.strictEqual((await r.callAs('ghost', { __files: '/etc' })).__files, '', 'virtual / temporary / no record');
  } finally { r.done(); }
  const bad = rig({ getAgentRecord: () => { throw new Error('boom'); }, adminIds: () => [] });
  try {
    bad.up({ callerIdentity: true, callerFiles: true });
    assert.strictEqual((await bad.callAs('adm')).__files, '', 'fail closed');
  } finally { bad.done(); }
  const real = rig();   // the real lookups in the throwaway install: no such agent
  try {
    real.up({ callerIdentity: true, callerFiles: true });
    assert.strictEqual((await real.callAs('ghost')).__files, '');
  } finally { real.done(); }
});

test('connectors: no __files without callerFiles, none on hub calls, forged ones always dropped', async () => {
  const r = rig(INJECT);
  try {
    r.up({ callerIdentity: true });
    const a = await r.callAs('adm', { __files: '/etc' });
    assert.ok(!('__files' in a), 'module without callerFiles');
    assert.strictEqual(a.__agent, 'adm');
    r.up({ callerIdentity: true, callerFiles: true });
    await r.cx.callTool('rc', 'one', { __files: '/etc' }, { hub: true });
    assert.ok(!('__files' in r.all[r.all.length - 1].calls.pop().args), 'a hub call carries no __files');
    await r.cx.callTool('rc', 'one', { __files: '/etc' });
    assert.ok(!('__files' in r.all[r.all.length - 1].calls.pop().args), 'a call with no agent carries none');
  } finally { r.done(); }
});

test('guard: __files reaches a callerFiles module with __agent only; MODULE_HUB_HOME only with hubHome', async () => {
  await withGuard({ callerIdentity: true, callerFiles: true, hubHome: true }, async ({ call }) => {
    const e = await call(2, 'echo', { __agent: 'ann', __files: '/h/share/ann', k: 1 });
    assert.deepStrictEqual(e.args, { k: 1, __agent: 'ann', __files: '/h/share/ann' });
    assert.strictEqual(e.hubHome, path.resolve(HUB_HOME));
    const empty = await call(3, 'peek', { __agent: 'ann', __files: '' });
    assert.strictEqual(empty.args.__files, '', 'an empty value is kept');
    const noAgent = await call(4, 'echo', { __files: '/h/share/ann' });
    assert.ok(!('__files' in noAgent.args), 'no __agent: dropped');
    const hubCall = await call(5, 'echo', { __hub: HUB_SECRET, __agent: 'ann', __files: '/x' });
    assert.ok(!('__files' in hubCall.args) && !('__agent' in hubCall.args), 'a hub call carries neither');
    const wrongType = await call(6, 'echo', { __agent: 'ann', __files: 42 });
    assert.ok(!('__files' in wrongType.args));
  });
  await withGuard({ callerIdentity: true }, async ({ call }) => {
    const e = await call(2, 'echo', { __agent: 'ann', __files: '/h/share/ann', k: 1 });
    assert.deepStrictEqual(e.args, { k: 1, __agent: 'ann' }, 'a module without callerFiles never sees __files');
    assert.strictEqual(e.hubHome, null, 'no hubHome: the variable is not set');
  }, { MODULE_HUB_HOME: '/forged' });
  await withGuard({ hubHome: false }, async ({ call }) => {
    assert.strictEqual((await call(2, 'peek', {})).hubHome, null, 'hubHome false: a variable from the hub\'s own environment is removed');
  }, { MODULE_HUB_HOME: '/forged' });
});
