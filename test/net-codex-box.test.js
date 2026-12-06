'use strict';
// lib/net/codex-box (fake docker runner recording argv, no real docker) and codexChat with a box.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { createCodexBox, codexShareReady, buildArgv, authPathFor, RENEW, NOT_SIGNED_IN, CODEX_IMAGE } = require('../lib/net/codex-box');
const { codexChat, BOX_SANDBOX, boxToolConfig, toolOffConfig } = require('../lib/net/model-serve-codex');
const { AppServerClient } = require('../lib/codex-cli/app-server');

const INST = 'abcd0123';
const AUTH = '/home/owner/.codex/auth.json';

function setup(o = {}) {
  const calls = []; const optsSeen = []; const gone = new Set(); const existing = new Set(o.existing || []);
  const hubHome = o.hubHome || fs.mkdtempSync(path.join(os.tmpdir(), 'codex-box-test-'));
  const run = async (args, opts) => {
    calls.push(args); optsSeen.push(opts);
    const [a, b] = args;
    if (o.dockerMissing) return { stdout: '', stderr: 'no docker', code: 127 };
    if (a === 'version') return { stdout: '27', stderr: '', code: 0 };
    if (a === 'image') return { stdout: '', stderr: o.noImage ? 'No such image' : '', code: o.noImage ? 1 : 0 };
    if (a === 'network' && b === 'inspect') {
      const nm = args[args.length - 1];
      if (!existing.has(nm)) return { stdout: '', stderr: 'No such network', code: 1 };
      const isNet = nm.startsWith('mm-codex-net-');
      const j = { Name: nm, Internal: isNet, Labels: { 'mm.codexinfra': INST }, ...((o.netInfo && o.netInfo[isNet ? 'net' : 'out']) || {}) };
      return { stdout: JSON.stringify(j), stderr: '', code: 0 };
    }
    if (a === 'inspect') {
      if (args[3] && args[3].includes('mm-codex-proxy')) return o.proxyMissing ? { stdout: '', stderr: 'No such object', code: 1 } : { stdout: 'true', stderr: '', code: 0 };
      const stl = typeof o.stillThere === 'function' ? o.stillThere(args[args.length - 1]) : !!o.stillThere;
      return !(stl && /^mm-codex-/.test(args[args.length - 1])) ? { stdout: '', stderr: 'Error: No such object', code: 1 } : { stdout: 'id', stderr: '', code: 0 };
    }
    if (a === 'rm') { const fail = typeof o.rmFails === 'function' ? o.rmFails(args) : o.rmFails; if (!fail) gone.add(args[2]); return { stdout: '', stderr: fail ? 'Error: No such container' : '', code: fail ? 1 : 0 }; }
    if (a === 'ps') return o.psFails ? { stdout: '', stderr: 'daemon', code: 1 } : { stdout: 'aaaa1111\nbbbb2222\n', stderr: '', code: 0 };
    if (a === 'run') { const rf = typeof o.runFails === 'function' ? o.runFails(args) : o.runFails; return { stdout: 'cid', stderr: rf ? 'boom' : '', code: rf ? 1 : 0 }; }
    return { stdout: '', stderr: '', code: 0 };
  };
  const box = createCodexBox({ run, image: 'img:codex', installTag: INST, uid: 1000, gid: 1000, authPath: () => AUTH, statFile: () => ({ isFile: () => !o.noAuth }), loginStatus: o.loginStatus === undefined ? async () => ({ loggedIn: true, mode: 'chatgpt' }) : o.loginStatus, refresh: o.refresh || null, hubHome, env: o.env || {}, sleep: async () => {} });
  if (o.noAuth) { const box2 = createCodexBox({ run, image: 'img:codex', installTag: INST, authPath: () => AUTH, statFile: () => { throw new Error('ENOENT'); }, hubHome, env: {}, sleep: async () => {} }); return { box: box2, calls, optsSeen, hubHome }; }
  return { box, calls, optsSeen, hubHome };
}

test('the box container argv: read-only, no caps, internal network, tmpfs, one :ro auth mount, labels, proxy env', async () => {
  const { box, calls } = setup({ proxyMissing: true });
  const lease = await box.acquire();
  const run = calls.find((c) => c[0] === 'run' && c.includes('sleep'));
  assert.ok(run, 'a box was started');
  assert.match(lease.name, /^mm-codex-abcd0123-[0-9a-f]{12}$/);
  assert.deepStrictEqual(run, [
    'run', '--name', lease.name, '-d', '--init', '--network', `mm-codex-net-${INST}`,
    '--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only',
    '--tmpfs', '/tmp:rw,size=128m,mode=1777', '--tmpfs', '/work:rw,size=512m,mode=0700,uid=1000,gid=1000', '--tmpfs', '/codex-home:rw,size=32m,mode=0700,uid=1000,gid=1000',
    '--cpus', '2', '--memory', '2048m', '--memory-swap', '2048m', '--pids-limit', '256',
    '-e', 'CODEX_HOME=/codex-home', '-e', 'HOME=/work',
    '-e', `HTTPS_PROXY=http://mm-codex-proxy-${INST}:3128`, '-e', `HTTP_PROXY=http://mm-codex-proxy-${INST}:3128`, '-e', `https_proxy=http://mm-codex-proxy-${INST}:3128`, '-e', `http_proxy=http://mm-codex-proxy-${INST}:3128`, '-e', 'NO_PROXY=',
    '--label', 'mm.codex=1', '--label', 'mm.install=' + INST,
    '-v', AUTH + ':/codex-home/auth.json:ro', 'img:codex', 'sleep', 'infinity',
  ]);
  assert.strictEqual(run.filter((a) => a === '-v').length, 1, 'exactly one mount');
  assert.ok(!run.includes('host') && !run.includes('--privileged') && !run.includes('--network=host'));
  assert.strictEqual(lease.bin, 'docker');
  assert.deepStrictEqual(lease.args, ['exec', '-i', '-w', '/work', '-e', 'CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED=1', lease.name, 'codex', '-c', 'sandbox_mode="danger-full-access"', '-c', 'features.plugins=false', '-c', 'features.remote_plugin=false', '-c', 'features.plugin_sharing=false', '-c', 'features.apps=false', 'app-server']);
  assert.ok(!('CODEX_HOME' in lease.env) && !('OPENAI_API_KEY' in lease.env));
});

test('networks and proxy are set up: internal box network, proxy on both, only when missing', async () => {
  const { box, calls } = setup({ proxyMissing: true });
  await box.acquire();
  const nets = calls.filter((c) => c[0] === 'network' && c[1] === 'create');
  assert.deepStrictEqual(nets[0], ['network', 'create', '--internal', '--label', 'mm.codexinfra=' + INST, `mm-codex-net-${INST}`]);
  assert.deepStrictEqual(nets[1], ['network', 'create', '--label', 'mm.codexinfra=' + INST, `mm-codex-out-${INST}`]);
  const proxy = calls.find((c) => c[0] === 'run' && c.includes('/opt/codex-box/egress-proxy.js'));
  assert.ok(proxy.includes('--read-only') && proxy.includes('--cap-drop') && proxy.includes(`mm-codex-out-${INST}`));
  assert.deepStrictEqual(proxy.slice(-3), ['img:codex', 'node', '/opt/codex-box/egress-proxy.js']);
  assert.ok(calls.some((c) => c[0] === 'network' && c[1] === 'connect' && c[2] === `mm-codex-net-${INST}` && c[3] === `mm-codex-proxy-${INST}`));
  const b = setup({ existing: [`mm-codex-net-${INST}`, `mm-codex-out-${INST}`] });
  await b.box.acquire();
  assert.ok(!b.calls.some((c) => c[0] === 'network' && c[1] === 'create'), 'existing networks are kept');
  assert.ok(b.calls.some((c) => c[0] === 'network' && c[1] === 'inspect' && c[2] === '--format' && c[3] === '{{json .}}'));
});

test('release removes the box, checked; a second release does nothing; a failed removal throws', async () => {
  const { box, calls } = setup();
  const lease = await box.acquire();
  await lease.release(); await lease.release();
  assert.strictEqual(calls.filter((c) => c[0] === 'rm' && c[2] === lease.name).length, 1);
  assert.deepStrictEqual(box.liveNames(), []);
  const f = setup({ rmFails: (a) => /^mm-codex-/.test(a[2]) });   // rm -f exits non-zero, but the inspect says "No such object"
  const l2 = await f.box.acquire();
  await l2.release();   // a non-zero rm never throws on its own: the inspect is the authority and reports the box gone
  assert.deepStrictEqual(f.box.pendingNames(), []);
  const s = setup({ stillThere: true });   // rm exits non-zero AND the inspect says the box still exists
  const l3 = await s.box.acquire();
  await assert.rejects(l3.release(), /still there/);
});

test('a failed docker run is removed and reported', async () => {
  const { box, calls } = setup({ runFails: true });
  await assert.rejects(box.acquire(), /could not create the box/);
  assert.ok(calls.some((c) => c[0] === 'rm'));
});

test('a failed docker run: docker rm -f exits non-zero (never created) but the inspect says "No such object" -> the name is NOT left pending and the next acquire succeeds', async () => {
  let boxRuns = 0;   // only the first box run fails; the proxy run and later box runs succeed
  const { box, calls } = setup({ runFails: (a) => { if (a[0] === 'run' && a.includes('sleep')) return boxRuns++ === 0; return false; } });
  await assert.rejects(box.acquire(), /could not create the box/);
  const rm = calls.filter((c) => c[0] === 'rm');
  assert.ok(rm.length >= 1, 'docker rm -f was attempted');
  assert.deepStrictEqual(box.pendingNames(), [], 'the inspect ("No such object") is the authority: the name is cleared, not pending');
  const lease = await box.acquire();   // the next acquire succeeds
  assert.deepStrictEqual(box.pendingNames(), []);
  await lease.release();
});

test('a remote Docker is refused before any docker command runs (plain words), a local socket is allowed', async () => {
  const REM = 'The ChatGPT box needs Docker on this computer; a remote Docker is not used.';
  for (const e of [{ DOCKER_HOST: 'tcp://198.51.100.7:2376' }, { DOCKER_CONTEXT: 'remote' }]) {
    const { box, calls } = setup({ env: { PATH: '/bin', HOME: '/h', ...e } });
    await assert.rejects(box.acquire(), (er) => er.message === REM, JSON.stringify(e));
    assert.strictEqual(calls.length, 0, JSON.stringify(e));
  }
  const ok = setup({ env: { PATH: '/bin', HOME: '/h', DOCKER_HOST: 'unix:///var/run/docker.sock' } });
  const lease = await ok.box.acquire();
  await lease.release();
});

test('the boot sweep removes every mm.codex box of this install, once, before the first box', async () => {
  const { box, calls } = setup();
  const r = await box.sweep();
  assert.deepStrictEqual(r, { removed: 2, failed: 0 });
  const ps = calls.find((c) => c[0] === 'ps');
  assert.deepStrictEqual(ps, ['ps', '-a', '--filter', 'label=mm.codex=1', '--filter', 'label=mm.install=' + INST, '-q']);
  const b = setup();
  await Promise.all([b.box.acquire(), b.box.acquire()]);
  assert.strictEqual(b.calls.filter((c) => c[0] === 'ps').length, 1, 'one shared sweep');
  const iPs = b.calls.findIndex((c) => c[0] === 'ps'); const iRun = b.calls.findIndex((c) => c[0] === 'run' && c.includes('sleep'));
  assert.ok(iPs < iRun);
});

test('sign-in: file missing, login status not signed in, or a failing renewal -> plain words, no box started', async () => {
  const a = setup({ noAuth: true });
  await assert.rejects(a.box.acquire(), (e) => e.message === NOT_SIGNED_IN);
  const b = setup({ loginStatus: async () => ({ loggedIn: false }) });
  await assert.rejects(b.box.acquire(), (e) => e.message === RENEW && e.message === 'ChatGPT sign-in on this computer needs renewing.');
  assert.ok(!b.calls.some((c) => c[0] === 'run'));
  const c = setup({ refresh: async () => { throw new Error('refresh token expired'); } });
  await assert.rejects(c.box.acquire(), (e) => e.message === RENEW);
  let n = 0;
  const d = setup({ refresh: async () => { n++; } });
  await d.box.acquire(); await d.box.acquire();
  assert.strictEqual(n, 1, 'renewal is asked once per window');
});

test('the sign-in path follows CODEX_HOME, else ~/.codex (path only)', () => {
  assert.strictEqual(authPathFor({ CODEX_HOME: '/x/ch', HOME: '/h' }), '/x/ch/auth.json');
  assert.strictEqual(authPathFor({ HOME: '/h' }), '/h/.codex/auth.json');
});

test('build argv is exact; the Dockerfile pins codex 0.173.0', () => {
  const dir = path.join(__dirname, '..', 'lib', 'net', 'codex-box');
  assert.deepStrictEqual(buildArgv({ version: '0.173.0', baseImage: 'agent-hub-sandbox:latest' }), ['build', '-t', 'mm-codex-box:0.173.0', '--build-arg', 'BASE_IMAGE=agent-hub-sandbox:latest', '--build-arg', 'CODEX_VERSION=0.173.0', '-f', path.join(dir, 'Dockerfile'), dir]);
  assert.deepStrictEqual(buildArgv({ version: '0.180.1', baseImage: 'b:1' }).slice(0, 3), ['build', '-t', 'mm-codex-box:0.180.1']);
  assert.ok(buildArgv({ version: '0.180.1', baseImage: 'b:1' }).includes('CODEX_VERSION=0.180.1'));
  assert.match(CODEX_IMAGE, /^mm-codex-box:|^./);   // the constant is the fallback-version tag (or the env override)
  const df = require('fs').readFileSync(path.join(dir, 'Dockerfile'), 'utf8');
  assert.match(df, /ARG CODEX_VERSION=0\.173\.0/);
  assert.match(df, /npm install -g "@openai\/codex@\$\{CODEX_VERSION\}"/);
  assert.match(df, /FROM \$\{BASE_IMAGE\}/);
});

test('codexShareReady: true only with docker and the image (injected runner)', async () => {
  const mk = (v, i) => async (args) => (args[0] === 'version' ? { code: v } : { code: i });
  assert.strictEqual(await codexShareReady({ run: mk(0, 0) }), true);
  assert.strictEqual(await codexShareReady({ run: mk(1, 0) }), false);
  assert.strictEqual(await codexShareReady({ run: mk(0, 1) }), false);
  assert.strictEqual(await codexShareReady({ run: async () => { throw new Error('x'); } }), false);
  assert.strictEqual(await codexShareReady(), false, 'a test never reaches the real docker');
});

// ── codexChat with a box ──
const TOOLS = [{ name: 'note', description: 'save a note', parameters: { type: 'object', properties: { text: { type: 'string' } } } }];
function fakeBox() {
  const s = { acquired: 0, released: 0 };
  return { s, box: { async acquire() { s.acquired++; return { bin: 'docker', args: ['exec', '-i', '-w', '/work', 'mm-codex-x', 'codex', 'app-server'], env: { PATH: '/bin', DOCKER_HOST: 'tcp://d:1' }, release: async () => { s.released++; } }; } } };
}
function stubClient(script) {
  const s = { requests: [], opts: null, closed: 0 };
  return { s, factory: (opts) => { s.opts = opts; return {
    async initialize() {}, whenExited() { return new Promise(() => {}); }, close() { s.closed++; },
    async request(method, params) {
      s.requests.push({ method, params });
      if (method === 'thread/start') return { thread: { id: 'th1' } };
      if (method === 'turn/start') { setImmediate(() => script({ note: (m, p) => opts.onNotification(m, { threadId: 'th1', turnId: 'tu1', ...p }), req: (m, p) => opts.onServerRequest(m, { threadId: 'th1', turnId: 'tu1', ...p }) })); return { turn: { id: 'tu1' } }; }
      if (method === 'turn/interrupt') { setImmediate(() => opts.onNotification('turn/completed', { threadId: 'th1', turn: { id: 'tu1', status: 'interrupted' } })); return {}; }
      return {};
    } }; } };
}
const chat = (st, box, extra = {}) => codexChat({ model: 'codex-cli/gpt-5.5', messages: [{ role: 'user', content: 'hi' }], tools: TOOLS, appServer: st.factory, box, ...extra });

test('codexChat with a box: docker exec, danger-full-access, every tool off (shell family too), box removed after', async () => {
  const fb = fakeBox();
  const st = stubClient((h) => { h.note('item/agentMessage/delta', { itemId: 'm', delta: 'done' }); h.note('turn/completed', { turn: { id: 'tu1', status: 'completed' } }); });
  const r = await chat(st, fb.box);
  assert.strictEqual(r.text, 'done');
  assert.strictEqual(st.s.opts.bin, 'docker');
  assert.deepStrictEqual(st.s.opts.args, ['exec', '-i', '-w', '/work', 'mm-codex-x', 'codex', 'app-server']);
  assert.strictEqual(st.s.opts.scopeWrap, null);
  assert.deepStrictEqual(st.s.opts.env, { PATH: '/bin', DOCKER_HOST: 'tcp://d:1' }, 'the exec spawn gets the lease env (the box docker environment)');
  const ts = st.s.requests.find((x) => x.method === 'thread/start').params;
  assert.strictEqual(ts.sandbox, BOX_SANDBOX); assert.strictEqual(ts.sandbox, 'danger-full-access');
  assert.strictEqual(ts.approvalPolicy, 'never'); assert.strictEqual(ts.cwd, '/work');
  assert.ok(!('mcp_servers' in ts.config)); assert.strictEqual(ts.config.web_search, 'disabled');
  for (const k of ['apps', 'plugins', 'browser_use', 'computer_use', 'multi_agent', 'memories', 'image_generation']) assert.strictEqual(ts.config.features[k], false, k);
  // the SAME full tool-off list as locally: the shell family is off in the box too (the box holds the sign-in file)
  for (const k of ['shell_tool', 'unified_exec', 'unified_exec_tty', 'shell_snapshot', 'write_stdin_approval']) assert.strictEqual(ts.config.features[k], false, k);
  assert.ok(Object.values(ts.config.features).every((v) => v === false));
  assert.deepStrictEqual(ts.config.features, toolOffConfig().features);
  assert.deepStrictEqual(boxToolConfig(), toolOffConfig());
  assert.deepStrictEqual(ts.dynamicTools.map((t) => t.name), ['note']);
  assert.strictEqual(fb.s.acquired, 1); assert.strictEqual(fb.s.released, 1); assert.strictEqual(st.s.closed, 1);
});

test('codexChat with a box: a captured call ends the turn and later text is not appended; the box is released', async () => {
  const fb = fakeBox();
  const st = stubClient(async (h) => {
    h.note('item/agentMessage/delta', { itemId: 'm', delta: 'before ' });
    await h.req('item/tool/call', { callId: 'c1', tool: 'note', arguments: { text: 'x' } });
    h.note('item/agentMessage/delta', { itemId: 'm2', delta: 'AFTER' });
    h.note('item/completed', { item: { type: 'agentMessage', id: 'm3', text: 'LATE' } });
  });
  const r = await chat(st, fb.box);
  assert.deepStrictEqual(r.calls, [{ callId: 'c1', name: 'note', args: { text: 'x' } }]);
  assert.strictEqual(r.text, 'before ');
  assert.strictEqual(fb.s.released, 1);
});

test('codexChat with a box: a shell / file item or approval is a violation (the call fails refused), approvals are declined, the box is released', async () => {
  const REFUSED = 'refused: the model tried to use a tool of this computer';
  for (const type of ['commandExecution', 'fileChange']) {
    const fb = fakeBox();
    const st = stubClient((h) => h.note('item/started', { item: { type, id: 'x' } }));
    await assert.rejects(chat(st, fb.box), (e) => e.message === REFUSED, type);
    assert.strictEqual(fb.s.released, 1, type);
  }
  for (const method of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval']) {
    const fb = fakeBox(); let denied = null;
    const st = stubClient(async (h) => { denied = await h.req(method, { command: 'cat /codex-home/auth.json' }); });
    await assert.rejects(chat(st, fb.box), (e) => e.message === REFUSED, method);
    assert.deepStrictEqual(denied, { decision: 'decline' });
    assert.strictEqual(fb.s.released, 1, method);
  }
});

test('codexChat with a box: an MCP / web search item is still a violation; box errors reach the caller in plain words', async () => {
  const fb = fakeBox();
  const st = stubClient((h) => h.note('item/started', { item: { type: 'webSearch', id: 'w' } }));
  await assert.rejects(chat(st, fb.box), /refused/);
  assert.strictEqual(fb.s.released, 1);
  const bad = { async acquire() { throw new Error(RENEW); } };
  await assert.rejects(chat(stubClient(() => {}), bad), (e) => e.message === RENEW);
});

test('AppServerClient takes a command: docker exec args, no scope wrap, no memory watch', () => {
  let got = null;
  const { EventEmitter } = require('events'); const { PassThrough } = require('stream');
  const spawnImpl = (file, args, o) => { got = { file, args, o }; const c = new EventEmitter(); c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.pid = 0; return c; };
  new AppServerClient({ bin: 'docker', args: ['exec', '-i', 'b', 'codex', 'app-server'], cwd: '/tmp', env: { PATH: '/bin' }, spawnImpl, scopeWrap: null, memWatch: null });
  assert.strictEqual(got.file, 'docker');
  assert.deepStrictEqual(got.args, ['exec', '-i', 'b', 'codex', 'app-server']);
  assert.deepStrictEqual(got.o.env, { PATH: '/bin' });
});

// ── review fixes ──
test('production sign-in checks require paths that exist (../../codex-cli, ../../codex-cli/app-server)', () => {
  const dir = path.join(__dirname, '..', 'lib', 'net', 'codex-box');
  const src = fs.readFileSync(path.join(dir, 'index.js'), 'utf8');
  const rels = [...new Set([...src.matchAll(/require\('(\.\.?\/[^']*)'\)/g)].map((m) => m[1]))];
  assert.ok(rels.includes('../../codex-cli') && rels.includes('../../codex-cli/app-server'));
  assert.ok(!rels.includes('../codex-cli') && !rels.includes('../codex-cli/app-server'));
  for (const r of rels) assert.doesNotThrow(() => require.resolve(r, { paths: [dir] }), r);
});

test('release: a removal the inspect does not confirm (still exists) keeps the name pending (persisted) and a retry really retries', async () => {
  let fail = true, inspects = 0;   // fail: rm -f exits non-zero; the first inspect of the box still says it exists, the next says gone
  const { box, calls, hubHome } = setup({ rmFails: (a) => fail && /^mm-codex-/.test(a[2]), stillThere: (n) => { if (!/^mm-codex-/.test(n)) return false; const first = inspects++; return first === 0; } });
  const lease = await box.acquire();
  await assert.rejects(lease.release(), /still there/);
  assert.deepStrictEqual(box.liveNames(), [lease.name]);
  assert.deepStrictEqual(box.pendingNames(), [lease.name]);
  const file = path.join(hubHome, 'data', 'net', 'codex-box-pending.json');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).names, [lease.name]);
  const before = calls.filter((c) => c[0] === 'rm' && c[2] === lease.name).length;
  fail = false;
  await lease.release();
  assert.ok(calls.filter((c) => c[0] === 'rm' && c[2] === lease.name).length > before, 'the retry ran docker rm');
  assert.deepStrictEqual(box.pendingNames(), []); assert.deepStrictEqual(box.liveNames(), []);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).names, []);
});

test('pending names are retried on the next acquire (and loaded from the file after a restart); still failing -> refused in plain words', async () => {
  let fail = true, stl = true;   // rm -f exits non-zero and the inspect still shows the box existing -> it stays pending
  const a = setup({ rmFails: (a) => fail && /^mm-codex-/.test(a[2]), stillThere: () => stl });
  const lease = await a.box.acquire();
  await assert.rejects(lease.release(), /still there/);
  // a new process: same hub home, fresh box object
  const b = setup({ hubHome: a.hubHome, rmFails: (a) => fail && /^mm-codex-/.test(a[2]), stillThere: () => stl });
  await assert.rejects(b.box.acquire(), (e) => e.message === 'The ChatGPT box could not be cleaned up; try again shortly.');
  assert.ok(!b.calls.some((c) => c[0] === 'run' && c.includes('sleep')), 'no box started while one is still pending');
  fail = false; stl = false;
  const l2 = await b.box.acquire();
  assert.ok(b.calls.some((c) => c[0] === 'rm' && c[2] === lease.name), 'the pending box was removed first');
  assert.deepStrictEqual(b.box.pendingNames(), []);
  await l2.release();
});

test('a sweep with any failure is not cached as done: retried with backoff, then acquire is refused in plain words; a later full success is cached', async () => {
  let fail = true; let sleeps = 0;
  const calls = []; 
  const base = setup({ rmFails: (a) => fail && /^mm-codex-/.test(a[2]) });
  const box = createCodexBox({ run: async (a, o) => { if (a[0] === 'rm' && fail) return { stdout: '', stderr: 'busy', code: 1 }; calls.push(a); return { stdout: a[0] === 'ps' ? 'aaaa1111\n' : (a[0] === 'inspect' && fail ? 'id' : ''), stderr: a[0] === 'inspect' && !fail ? 'No such object' : '', code: a[0] === 'inspect' && !fail ? 1 : 0 }; }, image: 'i', installTag: INST, authPath: () => AUTH, statFile: () => ({ isFile: () => true }), hubHome: base.hubHome, env: {}, sleep: async () => { sleeps++; }, sweepBackoffMs: [1, 2] });
  await assert.rejects(box.acquire(), (e) => e.message === 'The ChatGPT box could not be cleaned up; try again shortly.');
  assert.strictEqual(sleeps, 2, 'two backoffs between three tries');
  fail = false;
  const psBefore = calls.filter((c) => c[0] === 'ps').length;
  await box.ensureSwept();
  await box.ensureSwept();
  assert.strictEqual(calls.filter((c) => c[0] === 'ps').length, psBefore + 1, 'cached only after a full success');
  const f2 = setup({ psFails: true });
  await assert.rejects(f2.box.acquire(), /cleaned up/);
});

test('an existing box network that is not internal, or has no / another install label, is refused (never reused); same for the proxy network label', async () => {
  const both = [`mm-codex-net-${INST}`, `mm-codex-out-${INST}`];
  const a = setup({ existing: both, netInfo: { net: { Internal: false } } });
  await assert.rejects(a.box.acquire(), /not this install's sealed network/);
  assert.ok(!a.calls.some((c) => (c[0] === 'run') || (c[0] === 'network' && (c[1] === 'connect' || c[1] === 'create'))), 'nothing started or joined');
  const b = setup({ existing: both, netInfo: { net: { Labels: { 'mm.codexinfra': 'ffffffff' } } } });
  await assert.rejects(b.box.acquire(), /not this install's sealed network/);
  const c = setup({ existing: both, netInfo: { net: { Labels: null } } });
  await assert.rejects(c.box.acquire(), /sealed network/);
  const d = setup({ existing: both, netInfo: { out: { Labels: { 'mm.codexinfra': 'ffffffff' } } } });
  await assert.rejects(d.box.acquire(), /proxy network/);
  assert.ok(!d.calls.some((x) => x[0] === 'network' && x[1] === 'connect'));
  const ok = setup({ existing: both });
  await ok.box.acquire();
});

test('one Docker environment: every runner call and the exec env carry the same DOCKER_HOST / DOCKER_CONTEXT / DOCKER_CONFIG', async () => {
  const env = { PATH: '/bin', HOME: '/h', DOCKER_HOST: 'unix:///var/run/docker.sock', DOCKER_CONTEXT: 'default', DOCKER_CONFIG: '/dc', OPENAI_API_KEY: 'sk-x', CODEX_HOME: '/c' };
  const { box, optsSeen } = setup({ env, proxyMissing: true });
  const lease = await box.acquire();
  await lease.release();
  await box.sweep();
  const want = { PATH: '/bin', HOME: '/h', DOCKER_HOST: 'unix:///var/run/docker.sock', DOCKER_CONTEXT: 'default', DOCKER_CONFIG: '/dc' };
  assert.ok(optsSeen.length > 8);
  for (const o of optsSeen) assert.deepStrictEqual(o.env, want);
  assert.deepStrictEqual(lease.env, want);
  assert.deepStrictEqual(box.dockerEnv(), want);
});

test('the daemon is pinned: with neither DOCKER_HOST nor DOCKER_CONTEXT set (a context saved by `docker context use` would otherwise win), every call and the exec get the local socket', async () => {
  const env = { PATH: '/bin', HOME: '/h' };
  const { box, optsSeen } = setup({ env, proxyMissing: true });
  const lease = await box.acquire();
  await lease.release();
  assert.ok(optsSeen.length > 0);
  for (const o of optsSeen) assert.strictEqual(o.env.DOCKER_HOST, 'unix:///var/run/docker.sock');
  assert.strictEqual(lease.env.DOCKER_HOST, 'unix:///var/run/docker.sock');
});

test('inside the box only: codex app-server starts without its own bubblewrap sandbox; that override exists nowhere else in lib (never for codex on the host)', async () => {
  const { BOX_APP_SERVER_ARGS } = require('../lib/net/codex-box');
  const { box } = setup({ env: { PATH: '/bin', HOME: '/h' }, proxyMissing: true });
  const lease = await box.acquire();
  const i = lease.args.indexOf('codex');
  assert.deepStrictEqual(lease.args.slice(i + 1), ['-c', 'sandbox_mode="danger-full-access"', '-c', 'features.plugins=false', '-c', 'features.remote_plugin=false', '-c', 'features.plugin_sharing=false', '-c', 'features.apps=false', 'app-server']);
  assert.deepStrictEqual([...BOX_APP_SERVER_ARGS], ['-c', 'sandbox_mode="danger-full-access"', '-c', 'features.plugins=false', '-c', 'features.remote_plugin=false', '-c', 'features.plugin_sharing=false', '-c', 'features.apps=false', 'app-server']);
  await lease.release();
  const libDir = path.join(__dirname, '..', 'lib');
  const hits = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.js$/.test(e.name) && fs.readFileSync(p, 'utf8').includes('sandbox_mode="danger-full-access"')) hits.push(path.relative(libDir, p)); } };
  walk(libDir);
  assert.deepStrictEqual(hits, [path.join('net', 'codex-box', 'index.js')]);
});

test('inside the box only: plugin sync and remote control are switched off at process start; those strings exist nowhere else in lib', async () => {
  const { box } = setup({ env: { PATH: '/bin', HOME: '/h' }, proxyMissing: true });
  const lease = await box.acquire();
  for (const k of ['features.plugins=false', 'features.remote_plugin=false', 'features.plugin_sharing=false', 'features.apps=false']) {
    const i = lease.args.indexOf(k);
    assert.ok(i > 0 && lease.args[i - 1] === '-c', k);
  }
  assert.ok(lease.args.includes('CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED=1') && lease.args[lease.args.indexOf('CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED=1') - 1] === '-e');
  await lease.release();
  const libDir = path.join(__dirname, '..', 'lib');
  const hits = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.js$/.test(e.name)) { const t = fs.readFileSync(p, 'utf8'); if (t.includes('features.remote_plugin=false') || t.includes('CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED')) hits.push(path.relative(libDir, p)); } } };
  walk(libDir);
  assert.deepStrictEqual(hits, [path.join('net', 'codex-box', 'index.js')]);
});

test('debug logging never reaches the box: RUST_LOG / RUST_BACKTRACE in the host env are dropped from the docker env and from every argv', async () => {
  for (const level of ['debug', 'trace']) {
    const { box, calls, optsSeen } = setup({ env: { PATH: '/bin', HOME: '/h', RUST_LOG: level, RUST_BACKTRACE: 'full' }, proxyMissing: true });
    const lease = await box.acquire();
    assert.ok(!('RUST_LOG' in lease.env) && !('RUST_BACKTRACE' in lease.env), level);
    for (const o of optsSeen) if (o && o.env) assert.ok(!('RUST_LOG' in o.env), level);
    for (const argv of [...calls, lease.args]) assert.ok(!argv.some((a) => /RUST_(LOG|BACKTRACE)/i.test(String(a))), level + ' ' + argv.join(' '));
    await lease.release();
  }
});

test('an app-server failure carrying a sign-in token in its stderr gives a short error without the token', async () => {
  const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJvd25lciJ9.c2lnbmF0dXJlMTIz';
  const fb = fakeBox();
  const bad = [
    'codex app-server exited (code 1): token ' + jwt,
    'request failed: Authorization: Bearer abc123SECRETvalue',
    'sync failed {"refresh_token":"abc123SECRETvalue","id_token":"zzz999"} more',
    'oops access_token=abc123SECRETvalue',
  ];
  for (const msg of bad) {
    const st = stubClient(() => {});
    const f = st.factory;
    st.factory = (opts) => { const c = f(opts); const rq = c.request; c.request = async (m, p) => { if (m === 'turn/start') throw new Error(msg + '\n' + 'x'.repeat(5000)); return rq(m, p); }; return c; };
    await assert.rejects(chat(st, fb.box), (e) => {
      assert.ok(e.message.length <= 200, 'short');
      assert.ok(!/eyJ|abc123SECRET|zzz999/.test(e.message), e.message);
      return true;
    });
  }
});
