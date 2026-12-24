'use strict';
// Remote computers: the optional `save` of the screenshot tool and of batch's final picture (the picture also goes into the CALLING agent's own Files
// folder, __files, which the hub tells the module). Nothing here talks to a computer: the MeshCentral client, the screen channel, the gate and the hub are
// stand-ins (as in remote-computers-batch.test.js and remote-computers-hands.test.js); every folder is a temp dir.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createGate, GateError } = require('../modules/remote-computers/lib/gate');
const { MeshError } = require('../modules/remote-computers/lib/meshclient');
const { createRemote, TOOLS } = require('../modules/remote-computers/server');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const MOD = path.join(__dirname, '..', 'modules', 'remote-computers');
const manifest = JSON.parse(fs.readFileSync(path.join(MOD, 'module.json'), 'utf8'));
const tmp = (p = 'rc-save-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
const ID_A = 'Abcdefghijkl0123456789';
const NODES = { 'mesh//g1': [{ _id: `node//${ID_A}`, name: 'pc-one', rname: 'PC-ONE', osdesc: 'Windows 11 Pro', conn: 1, agct: 1783000000000, agent: { id: 4, ver: 12 } }] };
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('a picture')]);
const AGENT = { __agent: 'agent-a', __call: 'call-1' };
const STEP_KEY = [{ do: 'key', keys: 'a' }];
const SAVE_WORDS = 'save must be true or false.';

function setup(over = {}) {
  const time = { t: new Date(2026, 10, 7, 9, 5, 3).getTime() };
  const calls = [], logs = [], gateCalls = [], approvals = [], captures = [], hubRequests = [];
  const deny = { look: false };
  const client = {
    request: async (action, fields, opts) => {
      calls.push({ action, fields, opts });
      if (action === 'nodes') return { action: 'nodes', nodes: NODES };
      if (action === 'toast') return { action: 'toast', result: 'ok' };
      if (action === 'runcommands') {
        const m = /'STEPS DONE ' \+ (\d+)/.exec(String(fields.cmds));
        return { result: m ? `STEPS DONE ${m[1]}\r\nMMOK\r\n` : 'MMOK\r\n' };
      }
      throw new MeshError('Unexpected action in the test.', 'EMESH');
    },
  };
  const rawGate = createGate({ levels: over.levels || ['agent-a:drive', 'agent-b:look', 'mem:drive', 'team:drive', 'ghost:drive'], sessionMinutes: 30, now: () => time.t, approve: async (r) => { approvals.push(r); return 'allow'; }, toast: async () => {}, log: () => {} });
  const gate = { ...rawGate, require: async (who, need, pc, opts) => { gateCalls.push({ who, need, pc: pc && pc.id }); if (deny.look && need === 'look' && pc) throw new GateError('The owner said no.', 'EDENIED'); return rawGate.require(who, need, pc, opts); } };
  class FakeWS extends EventEmitter {
    constructor() { super(); setImmediate(() => this.emit('open')); }
    close() {}
  }
  const shot = { fail: null };
  const captureDesktop = async (ws, opts) => {
    captures.push(opts);
    if (shot.fail) throw Object.assign(new Error('closed'), { code: 'EKVMCLOSED' });
    return { width: 1600, height: 900, screenWidth: 1920, screenHeight: 1080, jpeg: JPEG, primaryKnown: true, onPrimary: true, displays: [] };
  };
  let remote;
  const hub = { script: null };
  const hubWrite = (line) => {
    const msg = JSON.parse(line);
    if (!msg.method || !msg.method.startsWith('hub/')) return;
    hubRequests.push(msg);
    const reply = (r) => setImmediate(() => remote.onLine(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...r })));
    if (msg.method === 'hub/agent_turn') {
      const turn = msg.params.turn;
      const call = async (name, args = {}) => (await remote.handle({ jsonrpc: '2.0', id: Math.random(), method: 'tools/call', params: { name, arguments: { __turn: turn, ...args } } })).result;
      Promise.resolve().then(() => hub.script(call)).then(
        () => reply({ result: { text: 'ok', model: 'model-x', usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } } }),
        (e) => reply({ error: { code: -32000, message: e.message || 'failed' } }),
      );
    } else reply({ result: {} });
  };
  remote = createRemote({
    env: { MODULE_SETTINGS: JSON.stringify({ levels: ['agent-a:drive'], session_minutes: 30, click_jitter: 0, ...(over.settings || {}) }), CONNECTOR_DATA_HOME: tmp('rc-save-data-') },
    write: hubWrite, log: (...a) => logs.push(a.join(' ')),
    deps: {
      agentClient: client, group: 'mesh//g1', now: () => time.t, WebSocket: FakeWS, captureDesktop,
      personClient: { request: async () => ({ result: 'OK' }), exchange: async () => ({ cookie: 'CooKie$1@x', rcookie: 'rCooKie$2@y' }) }, adminClient: { request: async () => ({ success: 1 }) },
      personStore: { read: () => ({ user: 'person', pass: 'pw' }), write() {} }, endpoint: () => ({ port: 9971, servername: 'hub.example.ts.net', ca: 'CA-PEM' }),
      gate, ...(over.deps || {}),
    },
  });
  let n = 0;
  const raw = async (name, args) => (await remote.handle({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } })).result;
  const call = async (name, args) => {
    const r = await raw(name, args);
    const text = r.content[0].text;
    return r.isError ? { error: text } : { ...JSON.parse(text), image: r.content[1] };
  };
  const runs = () => calls.filter((c) => c.action === 'runcommands');
  const nothingSent = () => { assert.strictEqual(calls.length, 0, 'nothing sent to the client'); assert.strictEqual(captures.length, 0, 'nothing captured'); assert.strictEqual(approvals.length, 0, 'nobody asked'); };
  return { client, remote, calls, logs, gateCalls, approvals, captures, hubRequests, shot, hub, deny, raw, call, runs, nothingSent };
}
const filesIn = (dir) => { const out = []; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out.push(p); } }; walk(dir); return out; };
const stripSaved = (o) => { const { saved, saveError, image, ...rest } = o; return rest; };

test('manifest: callerFiles is on, the tool classes are unchanged, save is an optional boolean of exactly two tools', () => {
  assert.strictEqual(manifest.server.callerFiles, true);
  assert.strictEqual(manifest.server.callerIdentity, true);
  assert.deepStrictEqual(manifest.tools, {
    computers: 'read', info: 'read', screenshot: 'read', elements: 'read', run: 'write', click: 'write', type: 'write', key: 'write', scroll: 'write', batch: 'write', do: 'write',
    hands_look: 'hub', hands_elements: 'hub', hands_click: 'hub', hands_type: 'hub', hands_key: 'hub', hands_scroll: 'hub', hands_batch: 'hub', hands_done: 'hub',
    health: 'hub', start: 'hub', installer_link: 'hub', computers_status: 'hub', desktop_sessions: 'hub', desktop_open: 'hub', desktop_endpoint: 'hub', desktop_connect: 'hub', desktop_end: 'hub',
  });
  const withSave = TOOLS.filter((t) => t.inputSchema.properties && t.inputSchema.properties.save).map((t) => t.name).sort();
  assert.deepStrictEqual(withSave, ['batch', 'screenshot']);
  for (const name of withSave) {
    const t = TOOLS.find((x) => x.name === name);
    assert.strictEqual(t.inputSchema.properties.save.type, 'boolean');
    assert.strictEqual(t.inputSchema.properties.save.description, 'Also save the picture into your own Files folder and return its path and a markdown line you can paste into your reply to show it. Default false.');
    assert.ok(!t.inputSchema.required.includes('save'));
    assert.match(t.description, /save true/);
  }
  assert.ok(!TOOLS.find((x) => x.name === 'do').inputSchema.properties.save);
  assert.match(fs.readFileSync(path.join(MOD, 'guide.md'), 'utf8'), /save true/);
});

test('screenshot save: the file holds the very bytes of the image part; the answer has path and markdown; the log and the rest never name the folder', async () => {
  const t = setup(), dir = tmp();
  const r = await t.call('screenshot', { ...AGENT, computer: 'pc-one', save: true, __files: dir });
  assert.ok(!r.error, r.error);
  assert.deepStrictEqual(Object.keys(r.saved).sort(), ['markdown', 'path']);
  assert.ok(r.saved.path.startsWith(path.join(dir, 'remote', 'pc-one') + path.sep));
  assert.deepStrictEqual(fs.readFileSync(r.saved.path), Buffer.from(r.image.data, 'base64'));
  assert.deepStrictEqual(fs.readFileSync(r.saved.path), JPEG);
  assert.strictEqual(r.saved.markdown, `![Screen of pc-one](${r.saved.path})`);
  assert.strictEqual(filesIn(dir).length, 1);
  assert.ok(t.logs.includes(`saved a picture of pc-one for agent-a (${JPEG.length} bytes)`), t.logs.join('\n'));
  const hay = (x) => JSON.stringify(x);
  assert.ok(!hay(t.logs).includes(dir), 'no log line holds the folder');
  assert.ok(!hay(stripSaved(r)).includes(dir), 'the rest of the answer does not either');
  assert.ok(!hay(t.calls).includes(dir) && !hay(t.approvals).includes(dir) && !hay(t.gateCalls).includes(dir));
  // the tool is a look tool: no approval, the gate was asked for look only
  assert.deepStrictEqual([...new Set(t.gateCalls.map((g) => g.need))], ['look']);
  assert.strictEqual(t.approvals.length, 0);
});

test('screenshot save: a path with a bracket or a line break leaves the markdown line out', async () => {
  const t = setup(), base = tmp(), dir = path.join(base, 'files (one)');
  fs.mkdirSync(dir);
  const r = await t.call('screenshot', { ...AGENT, computer: 'pc-one', save: true, __files: dir });
  assert.ok(!r.error, r.error);
  assert.deepStrictEqual(Object.keys(r.saved), ['path']);
  assert.ok(fs.existsSync(r.saved.path));
});

test('screenshot without save (absent or false): __files has no effect, no folder is made, the answer has no saved key and is the same as without __files', async () => {
  const t = setup(), dir = tmp();
  const plain = await t.call('screenshot', { ...AGENT, computer: 'pc-one' });
  for (const extra of [{}, { save: false }]) {
    const r = await t.call('screenshot', { ...AGENT, computer: 'pc-one', __files: dir, ...extra });
    assert.ok(!('saved' in r) && !('saveError' in r));
    assert.deepStrictEqual(Object.keys(r).sort(), Object.keys(plain).sort());
    assert.deepStrictEqual(r.image, plain.image);
  }
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  assert.ok(!t.logs.some((l) => l.includes('saved a picture')));
});

test('batch save: one file, the merged JSON holds the result, the new shot and saved; the picture is the file', async () => {
  const t = setup(), dir = tmp();
  const r = await t.call('batch', { ...AGENT, computer: 'pc-one', steps: STEP_KEY, save: true, __files: dir });
  assert.ok(!r.error, r.error);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.stepsDone, 1);
  assert.match(r.shot, /^[a-z0-9]{8}$/);
  const files = filesIn(dir);
  assert.strictEqual(files.length, 1);
  assert.strictEqual(r.saved.path, files[0]);
  assert.strictEqual(r.saved.markdown, `![Screen of pc-one](${files[0]})`);
  assert.deepStrictEqual(fs.readFileSync(files[0]), Buffer.from(r.image.data, 'base64'));
  assert.strictEqual(t.captures.length, 1);
  assert.strictEqual(t.runs().length, 1);
  assert.deepStrictEqual(t.gateCalls.filter((g) => g.need !== 'look').map((g) => g.need), ['drive'], 'batch stays a drive tool');
  assert.ok(!JSON.stringify([t.logs, t.calls, t.approvals]).includes(dir));
  assert.ok(t.logs.includes(`saved a picture of pc-one for agent-a (${JPEG.length} bytes)`));
  // without save the answer is the same, minus saved
  const plain = await t.call('batch', { ...AGENT, computer: 'pc-one', steps: STEP_KEY, __files: dir });
  assert.ok(!('saved' in plain));
  assert.deepStrictEqual(Object.keys(plain).sort(), Object.keys(r).filter((k) => k !== 'saved').sort());
  assert.strictEqual(filesIn(dir).length, 1, 'still one file');
});

test('batch with save and no usable Files folder: refused before anything is sent, captured or asked', async () => {
  for (const files of [undefined, '', 'relative/folder']) {
    const t = setup();
    const r = await t.call('batch', { ...AGENT, computer: 'pc-one', steps: STEP_KEY, save: true, ...(files === undefined ? {} : { __files: files }) });
    assert.match(r.error, /Files folder/, String(files));
    assert.ok(!r.error.includes('relative'), 'no path in the words');
    t.nothingSent();
  }
});

test('batch: save with screenshot false is refused before any step runs; screenshot true is fine', async () => {
  const t = setup(), dir = tmp();
  const r = await t.call('batch', { ...AGENT, computer: 'pc-one', steps: STEP_KEY, save: true, screenshot: false, __files: dir });
  assert.strictEqual(r.error, 'save needs the final screenshot: leave screenshot out or set it to true.');
  t.nothingSent();
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  const ok = await t.call('batch', { ...AGENT, computer: 'pc-one', steps: STEP_KEY, save: true, screenshot: true, __files: dir });
  assert.ok(ok.saved && ok.saved.path);
  // the same words come first when there is no folder, and the folder check wins over nothing else being sent
  const t2 = setup();
  assert.match((await t2.call('batch', { ...AGENT, computer: 'pc-one', steps: STEP_KEY, save: true, screenshot: false, __files: '' })).error, /Files folder/);
  t2.nothingSent();
});

test('save that is not true or false (a word, a number, null) is refused for both tools before anything is done', async () => {
  const dir = tmp();
  for (const bad of ['yes', 1, 0, null, 'true', {}, []]) {
    const t = setup();
    assert.strictEqual((await t.call('screenshot', { ...AGENT, computer: 'pc-one', save: bad, __files: dir })).error, SAVE_WORDS, JSON.stringify(bad));
    assert.strictEqual((await t.call('batch', { ...AGENT, computer: 'pc-one', steps: STEP_KEY, save: bad, __files: dir })).error, SAVE_WORDS, JSON.stringify(bad));
    t.nothingSent();
  }
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('screenshot save with a missing, empty or relative __files, or a folder that is not there: refused in plain words before the computer is looked up', async () => {
  const gone = path.join(tmp(), 'not-there');
  for (const files of [undefined, '', 'rel/dir', gone]) {
    const t = setup();
    const r = await t.call('screenshot', { ...AGENT, computer: 'pc-one', save: true, ...(files === undefined ? {} : { __files: files }) });
    assert.match(r.error, /Files folder/, String(files));
    assert.ok(!r.error.includes('rel/dir') && !r.error.includes('not-there'), 'no path in the words');
    t.nothingSent();
    assert.ok(!t.gateCalls.some((g) => g.pc), 'the computer was not even looked up for the gate');
  }
});

test('a save that fails (remote is a link): the picture is still returned, with saveError, and nothing lands in the link target', async () => {
  const t = setup(), dir = tmp(), target = tmp('rc-save-target-');
  fs.symlinkSync(target, path.join(dir, 'remote'));
  const r = await t.call('screenshot', { ...AGENT, computer: 'pc-one', save: true, __files: dir });
  assert.ok(!r.error, r.error);
  assert.ok(!('saved' in r));
  assert.strictEqual(typeof r.saveError, 'string');
  assert.ok(r.saveError.length > 10 && !r.saveError.includes(dir) && !r.saveError.includes(target));
  assert.deepStrictEqual(Buffer.from(r.image.data, 'base64'), JPEG, 'the picture is still there');
  assert.match(r.shot, /^[a-z0-9]{8}$/);
  assert.deepStrictEqual(fs.readdirSync(target), []);
  assert.strictEqual(t.captures.length, 1, 'no retry of the capture');
  assert.ok(!t.logs.some((l) => l.includes('saved a picture')), 'no success line');
  // batch: the same
  const b = await t.call('batch', { ...AGENT, computer: 'pc-one', steps: STEP_KEY, save: true, __files: dir });
  assert.strictEqual(b.ok, true);
  assert.ok(typeof b.saveError === 'string' && !('saved' in b));
  assert.deepStrictEqual(fs.readdirSync(target), []);
});

test('a save that fails for a reason that is not a SaveError gives the fixed words', async () => {
  const t = setup(), dir = tmp();
  t.shot.fail = null;
  // a picture that is no JPEG or PNG makes savePicture refuse in its own words; a thrown plain Error gives the fixed sentence
  const fsave = require('../modules/remote-computers/lib/filesave');
  const orig = fsave.savePicture;
  fsave.savePicture = () => { throw new Error(`boom ${dir}`); };
  try {
    const r = await t.call('screenshot', { ...AGENT, computer: 'pc-one', save: true, __files: dir });
    assert.strictEqual(r.saveError, 'The picture could not be saved.');
    assert.ok(r.image);
  } finally { fsave.savePicture = orig; }
});

test('batch: the Files folder goes away while the steps run: the final picture still comes back, with saveError', async () => {
  const t = setup(), dir = tmp(), gone = `${dir}-gone`;
  const request = t.client.request;
  t.client.request = async (action, ...rest) => { const r = await request(action, ...rest); if (action === 'runcommands' && fs.existsSync(dir)) fs.renameSync(dir, gone); return r; };
  const r = await t.call('batch', { ...AGENT, computer: 'pc-one', steps: STEP_KEY, save: true, __files: dir });
  assert.ok(!r.error, r.error);
  assert.strictEqual(r.ok, true);
  assert.ok(!('screenshotError' in r), 'the picture is not lost');
  assert.deepStrictEqual(Buffer.from(r.image.data, 'base64'), JPEG);
  assert.match(r.saveError, /Files folder of this agent is not available/);
  assert.ok(!('saved' in r));
  assert.deepStrictEqual(fs.readdirSync(gone), []);
});

test('batch: if the final picture fails, today\'s screenshotError comes back and nothing is saved', async () => {
  const t = setup(), dir = tmp();
  t.shot.fail = 'EKVMCLOSED';
  const r = await t.call('batch', { ...AGENT, computer: 'pc-one', steps: STEP_KEY, save: true, __files: dir });
  assert.ok(!r.error, r.error);
  assert.strictEqual(r.ok, true);
  assert.match(r.screenshotError, /No picture was taken at the end/);
  assert.ok(!('saved' in r) && !('saveError' in r));
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('batch with a type step and save on: the script is the same as without save (focus stays undefined)', async () => {
  const t = setup(), dir = tmp();
  const steps = [{ do: 'type', text: 'hello' }];
  await t.call('batch', { ...AGENT, computer: 'pc-one', steps });
  await t.call('batch', { ...AGENT, computer: 'pc-one', steps, save: true, __files: dir });
  const [a, b] = t.runs().map((c) => c.fields.cmds);
  assert.ok(a && b);
  assert.strictEqual(b, a);
  assert.ok(!b.includes(dir));
  assert.strictEqual(filesIn(dir).length, 1);
});

test('__files never reaches another tool: the client, the scripts and the log never hold it, whatever the tool', async () => {
  const t = setup(), dir = tmp();
  const calls = [
    ['computers', {}], ['info', { computer: 'pc-one' }], ['run', { computer: 'pc-one', command: 'echo hi' }], ['type', { computer: 'pc-one', text: 'abc' }],
    ['key', { computer: 'pc-one', keys: 'enter' }], ['scroll', { computer: 'pc-one', amount: 1 }], ['elements', { computer: 'pc-one' }],
  ];
  for (const [name, args] of calls) await t.raw(name, { ...AGENT, ...args, __files: dir });
  assert.ok(t.calls.length > 0);
  assert.ok(!JSON.stringify([t.calls, t.logs, t.approvals]).includes(dir));
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  // a tool with no save option refuses a stray save as it did before (additionalProperties), or ignores it: either way no file
  await t.raw('key', { ...AGENT, computer: 'pc-one', keys: 'enter', save: true, __files: dir });
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('the do tool and the hands tools never save, even when __files is present and save is asked', async () => {
  const t = setup(), dir = tmp();
  t.hub.script = async (call) => {
    for (const extra of [{ save: true, __files: dir }, { __files: dir }]) assert.strictEqual((await call('hands_look', extra)).isError, true, 'the hands tools take neither save nor a folder');
    for (const name of ['hands_look', 'hands_batch', 'hands_look']) {
      const r = await call(name, name === 'hands_batch' ? { steps: STEP_KEY } : {});
      assert.ok(!r.isError, r.content[0].text);
    }
    await call('hands_done', { status: 'done', summary: 'fine' });
  };
  const r = await t.raw('do', { ...AGENT, computer: 'pc-one', goal: 'Press a.', save: true, __files: dir });
  assert.ok(!r.isError, r.content[0].text);
  const out = JSON.parse(r.content[0].text);
  assert.ok(!('saved' in out) && !('saveError' in out));
  assert.ok(t.captures.length >= 2, 'the helper looked at the screen');
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  assert.ok(!t.logs.some((l) => l.includes('saved a picture')));
  assert.ok(!JSON.stringify([t.calls, t.logs, t.hubRequests, t.approvals]).includes(dir));
});

test('an agent without look level, or one the owner refuses, is refused before anything is written', async () => {
  const dir = tmp();
  const t = setup();
  const noAgent = await t.call('screenshot', { __call: 'c', computer: 'pc-one', save: true, __files: dir });
  assert.ok(noAgent.error);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  const unknown = await t.call('batch', { __agent: '', __call: 'c', computer: 'pc-one', steps: STEP_KEY, save: true, __files: dir });
  assert.ok(unknown.error);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  t.deny.look = true;
  const denied = await t.call('screenshot', { ...AGENT, computer: 'pc-one', save: true, __files: dir });
  assert.match(denied.error, /owner said no/);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  assert.strictEqual(t.captures.length, 0);
  assert.strictEqual(t.calls.filter((c) => c.action === 'runcommands').length, 0);
  // an agent that has only look may take the picture and save it, but batch is refused at drive and saves nothing
  t.deny.look = false;
  const look = await t.call('screenshot', { __agent: 'agent-b', __call: 'c', computer: 'pc-one', save: true, __files: dir });
  assert.ok(look.saved);
  const files = filesIn(dir);
  const b = await t.call('batch', { __agent: 'agent-b', __call: 'c', computer: 'pc-one', steps: STEP_KEY, save: true, __files: dir });
  assert.ok(b.error);
  assert.deepStrictEqual(filesIn(dir), files, 'the refused batch wrote nothing');
});

// ── through the real hub path: the module's real manifest decides what the caller's agent gets as __files ──
const ISO = makeIsolatedInstall('rc-save-shot-iso-');
const L = (p) => require(path.join(ISO.lib, p));
const { createConnectors } = L('connectors');
const { HUB_HOME } = L('hub-home');

test('through the hub: the real manifest gives a member\'s agent, a team agent and an unknown (temporary) agent "" and the save is refused', async () => {
  const dir = tmp('rc-save-core-');
  const all = [];
  class FakeClient extends EventEmitter {
    constructor() { super(); this.calls = []; all.push(this); }
    async connect() {} async listTools() { return [{ name: 'one' }]; } async disconnect() {}
    async callTool(name, args) { this.calls.push({ name, args }); return { content: [{ type: 'text', text: 'ok' }] }; }
  }
  const RECORDS = { adm: { name: 'adm', owner: 'a1' }, mem: { name: 'mem', owner: 'm1' }, team: { name: 'team', policy: { roots: [path.join(HUB_HOME, 'medical')] } } };
  const cx = createConnectors({ file: path.join(dir, 'connectors.json'), keyFile: path.join(dir, '.auth-key'), McpClient: FakeClient, log: () => {}, unlockTtlMs: 0, baseEnv: { PATH: process.env.PATH }, leadNames: () => ['owner'], zone: () => 'UTC', getAgentRecord: (n) => RECORDS[n] || null, adminIds: () => ['a1'] });
  try {
    cx.upsert({ id: 'rc', label: 'Remote', kind: 'mcp', command: process.execPath, args: ['x'], module: 'rc', enabled: true, agents: ['adm', 'mem', 'team', 'ghost'], callerIdentity: manifest.server.callerIdentity === true, callerFiles: manifest.server.callerFiles === true }, { byModule: true });
    const argsOf = async (agent) => {
      const s = (await cx.toolSpecsFor(agent)).find((x) => x.connector === 'rc');
      await s.handler({ __files: '/etc' });
      const c = all[all.length - 1].calls;
      return c[c.length - 1].args;
    };
    const adm = await argsOf('adm');
    assert.strictEqual(adm.__files, path.join(HUB_HOME, 'share', 'adm'), 'an admin\'s agent gets its own folder');
    for (const who of ['mem', 'team', 'ghost']) {
      const args = await argsOf(who);
      assert.strictEqual(args.__files, '', who);
      assert.strictEqual(args.__agent, who);
      const t = setup();
      const r = await t.call('screenshot', { ...args, computer: 'pc-one', save: true });
      assert.match(r.error, /no Files folder of its own/, who);
      t.nothingSent();
      const b = await t.call('batch', { ...args, computer: 'pc-one', steps: STEP_KEY, save: true });
      assert.match(b.error, /no Files folder of its own/, who);
      t.nothingSent();
      // without save the same agent still gets its picture
      const plain = await t.call('screenshot', { ...args, computer: 'pc-one' });
      assert.ok(plain.image && !('saved' in plain), who);
    }
  } finally { cx.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); }
});
