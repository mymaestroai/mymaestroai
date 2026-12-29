'use strict';
// The lead's local_model action engine_update and what is under it (lib/engine-update, lib/local-inflight, the 'localengine' journal store):
// the card (running build, newest release and commit, folder, disk space, expected time, what happens) and its refusals, the build script
// (commit check, build, smoke test with every enabled llama.cpp model), the end hook (wait for idle, journaled switch, Undo, old-build
// cleanup), the strip line. A stand-in HTTP server plays GitHub's API (latest release; lightweight and annotated tags), a fake llama-server
// (a script that prints a version and serves /health) plays the engine, and a local git repository with tags plays llama.cpp. Nothing here
// contacts github.com or api.github.com. Runs against a throwaway install copy (test/helpers/isolated-install.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawn } = require('node:child_process');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('lmengine-', { copy: ['templates/settings-records.json'] });
const L = (m) => require(path.join(inst.lib, m));
const lmTool = L('local-model-tool');
const lmMod = L('local-models');
const engine = L('engine-update');
const sj = L('settings-journal');
const inflight = L('local-inflight');
const H = L('ui-settings-help.js');

const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lmengine-work-'));
process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } });
let seq = 0;
const fresh = (name) => { const d = path.join(tmp, `${name}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
// the build script lists the graphics cards through nvidia-smi: this one (first on the PATH, in every child this file starts) is
// "no card here"; the real nvidia-smi is never run
const STUB = fresh('stub');
fs.writeFileSync(path.join(STUB, 'nvidia-smi'), '#!/bin/sh\nexit 6\n', { mode: 0o755 });
const ENV = { PATH: `${STUB}:${process.env.PATH || '/usr/bin:/bin'}`, HOME: tmp };
const NO_CARDS = { list: async () => ({ ok: true, cards: [] }) };

// ── the fake llama-server: --version prints "version: <N> (abc1234)" (N from the file "version" beside it); otherwise it serves /health
// on --port (503 for a model whose file name has "stuck" in it) and logs its arguments to args.log beside it ──────────────────────────────
const FAKE = path.join(tmp, 'fake-llama-server.js');
// --version: with a file "srcdir" beside it the number and the short commit come from the checkout it names, the way llama.cpp's build does
// (number = `git rev-list --count HEAD` + the file "offset", the commit = `git rev-parse --short=7 HEAD`, or the file "sha"); else the file "version".
fs.writeFileSync(FAKE, `#!${process.execPath}
const fs = require('fs'), path = require('path'), http = require('http'), cp = require('child_process');
const a = process.argv.slice(2);
const has = (f) => fs.existsSync(path.join(__dirname, f)); const rd = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8').trim();
if (a.includes('--version')) {
  let ver, sha = 'abc1234';
  if (has('srcdir')) {
    const src = rd('srcdir'); const g = (x) => cp.execFileSync('git', ['-C', src, ...x], { encoding: 'utf8' }).trim();
    ver = String(Number(g(['rev-list', '--count', 'HEAD'])) + Number(rd('offset')));
    sha = has('sha') ? rd('sha') : g(['rev-parse', '--short=7', 'HEAD']);
  } else ver = rd('version');
  process.stderr.write('version: ' + ver + ' (' + sha + ')\\nbuilt with fake\\n'); process.exit(0);
}
fs.appendFileSync(path.join(__dirname, 'args.log'), a.join(' ') + '\\n');
fs.appendFileSync(path.join(__dirname, 'pids.log'), process.pid + '\\n');
const port = Number(a[a.indexOf('--port') + 1]); const model = a[a.indexOf('-m') + 1] || '';
process.stdout.write('fake llama-server loading ' + model + '\\n');
// a run with CUDA_VISIBLE_DEVICES defined (a card run has the card's UUID, a run without a card an empty value) is logged in env.log; a model file
// with "crashcard" in its name dies on a card (a non-empty value), "nokernel" loads there but answers its request with HTTP 500, "slowcard" never
// answers the request; "longtrace" fails at once with an out-of-memory line and then 80 lines of backtrace (exit 134)
if (process.env.CUDA_VISIBLE_DEVICES !== undefined) {
  fs.appendFileSync(path.join(__dirname, 'env.log'), ['CVD=' + process.env.CUDA_VISIBLE_DEVICES, 'CDO=' + process.env.CUDA_DEVICE_ORDER, 'FOO=' + process.env.FOO, 'ARGS=' + a.join(' ')].join(' | ') + '\\n');
  if (process.env.CUDA_VISIBLE_DEVICES !== '' && /crashcard/.test(model)) { process.stderr.write('CUDA error: no kernel image is available for execution on the device\\n'); process.exit(139); }
}
if (/longtrace/.test(model)) {
  let t = 'ggml_backend_cuda_buffer_type_alloc_buffer: failed to allocate: out of memory\\n';
  for (let i = 1; i <= 80; i++) t += '/lib/libggml-base.so(frame_' + i + '+0x10) [0x7f00]\\n';
  process.stderr.write(t, () => process.exit(134));
  return;
}
http.createServer((q, r) => {
  if (q.url === '/health') { if (/stuck/.test(model)) { r.statusCode = 503; return r.end('{"error":"loading"}'); } r.statusCode = 200; return r.end('{"status":"ok"}'); }
  if (q.url === '/completion' && q.method === 'POST') {
    let body = ''; q.on('data', (d) => { body += d; });
    q.on('end', () => { fs.appendFileSync(path.join(__dirname, 'req.log'), body + '\\n'); if (/slowcard/.test(model)) return; r.statusCode = /nokernel/.test(model) ? 500 : 200; r.end('{"content":"x"}'); });
    return;
  }
  r.statusCode = 404; r.end();
}).listen(port, '127.0.0.1');
process.on('SIGTERM', () => process.exit(0));
`, { mode: 0o755 });
/** A fake llama-server at file (its folder is made) that reports build `number`. */
function makeFake(file, number) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(FAKE, file); fs.chmodSync(file, 0o755);
  fs.writeFileSync(path.join(path.dirname(file), 'version'), String(number));
}
/**
 * The stand-in for the page's build: puts the fake llama-server into <dest>/build/bin (or fails). A number: it reports that build; 'derive':
 * it reports what the checkout in <dest> says (the commit count of its history + 11998, and its short commit), like llama.cpp's own build;
 * sha: another short commit than the checkout's.
 */
const buildPart = (number, { fail = false, cuda = false, sha = null } = {}) => (dest) => ({
  cuda, env: 'true',
  steps: fail ? ['echo building', 'exit 3'] : [`mkdir -p ${q(dest)}/build/bin`, `cp ${q(FAKE)} ${q(dest)}/build/bin/llama-server`, `chmod 755 ${q(dest)}/build/bin/llama-server`,
    ...(number === 'derive' ? [`printf '%s' ${q(dest)} > ${q(dest)}/build/bin/srcdir`, `printf '%s' 11998 > ${q(dest)}/build/bin/offset`, ...(sha ? [`printf '%s' ${sha} > ${q(dest)}/build/bin/sha`] : [])] : [`printf '%s' ${number} > ${q(dest)}/build/bin/version`]), 'echo built'],
});

// ── a local git repository playing llama.cpp: tag b12000 (lightweight) and b12001 (annotated) ────────────────────────────────────────────────
const git = (dir, args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env: ENV }).trim();
const repoDir = fresh('repo');
execFileSync('git', ['init', '-q', repoDir], { env: ENV });
fs.writeFileSync(path.join(repoDir, 'a.txt'), 'zero'); git(repoDir, ['add', '.']); git(repoDir, ['commit', '-q', '-m', 'zero']);   // older history: the build number counts it
fs.writeFileSync(path.join(repoDir, 'a.txt'), 'one'); git(repoDir, ['commit', '-q', '-am', 'one']);
const C1 = git(repoDir, ['rev-parse', 'HEAD']); git(repoDir, ['tag', 'b12000']);
fs.writeFileSync(path.join(repoDir, 'a.txt'), 'two'); git(repoDir, ['commit', '-q', '-am', 'two']);
const C2 = git(repoDir, ['rev-parse', 'HEAD']); git(repoDir, ['tag', '-a', 'b12001', '-m', 'release b12001']);
const REPO_URL = `file://${repoDir}`;

// ── the stand-in for GitHub's API ───────────────────────────────────────────────────────────────────────────────────────────────────────────
const TAGSHA = 'ab'.repeat(20);
const API = { tag: 'b12000', commit: C1, annotated: false, fail: 0, seen: [] };
let apiBase = '';
const server = http.createServer((req, res) => {
  API.seen.push({ url: req.url, ua: req.headers['user-agent'] || null, auth: req.headers.authorization || null });
  const json = (o) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
  if (API.fail) { res.statusCode = API.fail; return res.end('{}'); }
  const p = '/repos/ggml-org/llama.cpp';
  // as GitHub answers it (newest first): a non-build release, a draft with a higher number, the build release, an older one
  if (req.url === `${p}/releases?per_page=5`) {
    const n = Number(String(API.tag).slice(1));
    return json([
      { tag_name: 'v1.1.0', draft: false, prerelease: false },
      { tag_name: Number.isFinite(n) ? `b${n + 5}` : 'b99999', draft: true, prerelease: true },
      { tag_name: API.tag, draft: false, prerelease: true },
      { tag_name: Number.isFinite(n) ? `b${n - 1}` : 'b1', draft: false, prerelease: true },
    ].filter((r) => /^b\d+$/.test(String(API.tag)) || r.tag_name === API.tag || r.tag_name === 'v1.1.0'));
  }
  if (req.url === `${p}/git/ref/tags/${API.tag}`) return json({ object: API.annotated ? { type: 'tag', sha: TAGSHA } : { type: 'commit', sha: API.commit } });
  if (req.url === `${p}/git/tags/${TAGSHA}`) return json({ object: { type: 'commit', sha: API.commit } });
  res.statusCode = 404; res.end('{}');
});
test.before(async () => { await new Promise((r) => server.listen(0, '127.0.0.1', r)); apiBase = `http://127.0.0.1:${server.address().port}`; });
test.after(() => server.close());
test.beforeEach(() => { API.tag = 'b12000'; API.commit = C1; API.annotated = false; API.fail = 0; API.seen.length = 0; inflight.reset(); });

// ── an install: the registry, the old engine (build 11000), the journal of its data folder ────────────────────────────────────────────────────
function newEnv({ old = 11000, models = ['good'] } = {}) {
  const dir = fresh('env'); const data = path.join(dir, 'data');
  const lm = lmMod.createLocalModels({ dataDir: data, hubHome: dir });
  const oldBin = path.join(dir, 'old', 'llama-server');
  makeFake(oldBin, old);
  lm.update({ llamaServer: oldBin });
  for (const id of models) lm.models.upsert({ id, engine: 'llama.cpp', path: `/models/${id}.gguf`, ctx: 4096, extraArgs: '--no-warmup' });
  return { dir, data, lm, oldBin, journal: sj.forDir(data), root: lm.files.dir };
}
/** The tool with a fake card, a fake job runner (it records the jobs) and a fake disk; over: more deps. */
function makeTool(env, over = {}) {
  const jobs = [], rows = [];
  const jr = { jobs: new Map(), run: async (o) => { jobs.push(o); return { id: `job${jobs.length}` }; }, tasksRows: () => rows };
  const tool = lmTool.createLocalModelTool({
    lm: env.lm, dataDir: env.data, journal: env.journal, engineApiBase: apiBase, allowHttp: true, gitUrl: REPO_URL, buildPart: buildPart('derive'),
    gpuCards: NO_CARDS, buildChips: async () => [], freeBytes: () => 1e12, personOf: () => ({ id: 'owner-1', isAdmin: true }), rediscover: () => Promise.resolve(), jobRunner: () => jr,
    healthMs: 3000, pollMs: 100, idle: { count: () => 0, checkMs: 5, maxMs: 25 }, ...over,
  });
  return { tool, jobs, rows, jr };
}
async function call(t, args, { answer = 'Confirm', turn = { turnId: 't1', origin: { kind: 'user' } } } = {}) {
  const cards = [], emitted = [];
  const ctx = { agentName: 'maestro', turn, stillOffered: () => true, emit: (ids) => emitted.push(...ids), ask: async (c) => { cards.push(c); return typeof answer === 'function' ? answer(c) : answer; } };
  const out = await t.tool.run({ action: 'engine_update', reason: 'a newer llama.cpp supports the new model', ...args }, ctx);
  return { out, cards, emitted };
}
const row = (card, label) => (card.change.details.find((d) => d.label === label) || {}).value;
/** Runs the build script as its own process (the stand-in servers live in this one): { status, stdout }. */
function runScript(specFile) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [path.join(inst.lib, 'engine-update.js'), specFile], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stdout += d; });
    const t = setTimeout(() => c.kill('SIGKILL'), 90000);
    c.on('close', (status) => { clearTimeout(t); resolve({ status, stdout }); });
  });
}
const specOf = (t, n = 0) => JSON.parse(fs.readFileSync(/engine-update\.js' '([^']+\.json)'/.exec(t.jobs[n].command)[1], 'utf8'));
const specFileOf = (t, n = 0) => /engine-update\.js' '([^']+\.json)'/.exec(t.jobs[n].command)[1];
const jobRec = (id, over = {}) => ({ id, status: 'finished', exitCode: 0, owner: 'maestro', ...over });
const newBinOf = (env, tag = 'b12000') => path.join(env.root, `llama.cpp-${tag}`, 'build', 'bin', 'llama-server');
const engineEntries = (env) => env.journal.list({ limit: 200 }).filter((e) => e.store === 'localengine');

// ── the card and its refusals ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('the card: question, rows (running build, newest release and commit, folder, disk space, expected time, what happens); Cancel starts nothing; the API call is unauthenticated with User-Agent engine-update/1.0', async () => {
  const env = newEnv(); const t = makeTool(env);
  const r = await call(t, {}, { answer: 'Cancel' });
  assert.equal(r.cards.length, 1);
  const c = r.cards[0];
  assert.equal(c.question, 'Update the local engine to b12000?');
  assert.deepEqual(c.options, ['Confirm', 'Cancel']);
  assert.equal(c.kind, 'local_model'); assert.equal(c.adminOnly, true); assert.equal(c.fixed, true); assert.equal(c.forUser, 'owner-1');
  assert.match(c.reason, /newer llama\.cpp/);
  assert.deepEqual(c.change.details.map((d) => d.label), ['Running build', 'Newest release', 'Builds into', 'Disk space', 'Expected build time', 'What happens']);
  assert.equal(row(c, 'Running build'), 'b11000 (commit abc1234)');
  assert.equal(row(c, 'Newest release'), `b12000 (commit ${C1})`);
  assert.equal(row(c, 'Builds into'), path.join(env.root, 'llama.cpp-b12000'));
  assert.match(row(c, 'Disk space'), /^4\.29 GB needed, 1000\.00 GB free in /);
  assert.equal(row(c, 'Expected build time'), 'about 10 to 20 minutes');
  assert.equal(row(c, 'What happens'), 'It builds the new engine beside the running one, tests it with every enabled llama.cpp model, then switches. Undo switches back; the previous build is kept until the next update.');
  assert.match(r.out, /Not started: the person did not confirm/);
  assert.equal(t.jobs.length, 0);
  assert.equal(fs.existsSync(path.join(env.data, 'engine-update')), false, 'nothing written without Confirm');
  assert.equal(fs.existsSync(path.join(env.root, 'llama.cpp-b12000')), false);
  assert.deepEqual(API.seen.map((x) => x.url), ['/repos/ggml-org/llama.cpp/releases?per_page=5', '/repos/ggml-org/llama.cpp/git/ref/tags/b12000']);   // the newest releases, then the tag's commit; never "latest" or the tags list
  assert.ok(API.seen.every((x) => x.ua === 'engine-update/1.0' && x.auth === null), 'unauthenticated, named User-Agent');
  assert.equal(engine.MIN_FREE_BYTES, 4 * 1024 * 1024 * 1024);
});

test('the card: an annotated tag is followed to its commit; the expected time is the last finished update job\'s, else by CUDA', async () => {
  const env = newEnv(); const t = makeTool(env);
  API.annotated = true; API.commit = C2; API.tag = 'b12001';
  let r = await call(t, {}, { answer: 'Cancel' });
  assert.equal(row(r.cards[0], 'Newest release'), `b12001 (commit ${C2})`);
  assert.ok(API.seen.some((x) => x.url === `/repos/ggml-org/llama.cpp/git/tags/${TAGSHA}`), 'the tag object was followed');
  // a finished update job of this kind gives the time
  t.rows.push({ name: 'update local engine b11900', status: 'finished', startedAt: '2026-11-01T10:00:00.000Z', endedAt: '2026-11-01T10:25:00.000Z' });
  t.rows.push({ name: 'download tiny-GGUF', status: 'finished', startedAt: '2026-11-02T10:00:00.000Z', endedAt: '2026-11-02T10:01:00.000Z' });
  r = await call(t, {}, { answer: 'Cancel' });
  assert.equal(row(r.cards[0], 'Expected build time'), 'about 25 minutes (the last engine update took that long)');
  const cuda = makeTool(env, { buildPart: buildPart(12001, { cuda: true }) });
  r = await call(cuda, {}, { answer: 'Cancel' });
  assert.equal(row(r.cards[0], 'Expected build time'), 'about 20 to 40 minutes');
});

test('latestRelease: releases (b9999, b10000, a draft, a non-build release) give the highest by NUMBER (b10000 > b9999); the requests are releases?per_page=5, then git/ref/tags/b10000', async () => {
  API.tag = 'b10000';   // the stand-in answers the releases with v1.1.0, a draft b10005, b10000 and b9999
  const r = await engine.latestRelease({ base: apiBase, allowHttp: true });
  assert.deepEqual(r, { tag: 'b10000', number: 10000, commit: C1 });
  assert.deepEqual(API.seen.map((x) => x.url), ['/repos/ggml-org/llama.cpp/releases?per_page=5', '/repos/ggml-org/llama.cpp/git/ref/tags/b10000']);
  API.tag = 'b12000';
});

test('getJson: a header sent and then one byte every 200 ms (longer than the overall deadline) is cut off with the request timed out; a quick complete answer is not', async () => {
  // a stand-in that answers the headers and then trickles: one byte every 200 ms
  let drip = null;
  const dripServer = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.write('[');
    const iv = setInterval(() => { try { res.write('1'); } catch { /* destroyed by the deadline */ } }, 200);
    res.on('close', () => clearInterval(iv));
  });
  await new Promise((r) => dripServer.listen(0, '127.0.0.1', r));
  drip = `http://127.0.0.1:${dripServer.address().port}/drip`;
  try {
    const t0 = Date.now();
    await assert.rejects(engine.getJson(drip, { allowHttp: true, timeout: 1000 }), (e) => e.message === 'the request timed out' && Date.now() - t0 < 1500, 'the overall deadline cuts the trickle well before an idle socket would');
    // an answer that finishes in time is read normally
    const ok = await new Promise((r) => { const s = http.createServer((req, res2) => { res2.setHeader('content-type', 'application/json'); res2.end('{"x":1}'); }); s.listen(0, '127.0.0.1', () => { engine.getJson(`http://127.0.0.1:${s.address().port}/ok`, { allowHttp: true, timeout: 1000 }).then((v) => { s.close(); r(v); }); }); });
    assert.deepEqual(ok, { x: 1 });
  } finally {
    dripServer.close();
  }
});

test('refusals before any card: same build running, a newer build running, too little space, an API error, a bad tag, a missing reason, a folder already there, no llama-server', async () => {
  const env = newEnv({ old: 12000 }); const t = makeTool(env);
  let r = await call(t, {});
  assert.equal(r.out, 'The local engine is already the newest release (b12000). Nothing to do.'); assert.equal(r.cards.length, 0);
  makeFake(env.oldBin, 13000);
  r = await call(t, {}); assert.match(r.out, /newer than the newest release \(b12000\)\. Nothing to do/); assert.equal(r.cards.length, 0);
  makeFake(env.oldBin, 11000);
  const need = engine.MIN_FREE_BYTES;
  r = await call(makeTool(env, { freeBytes: () => need - 1 }), {});
  assert.match(r.out, /Not started: not enough room in .*4\.29 GB are needed/); assert.equal(r.cards.length, 0);
  r = await call(makeTool(env, { freeBytes: () => need }), {}, { answer: 'Cancel' });
  assert.equal(r.cards.length, 1, 'exactly 4 GB goes on to the card');
  r = await call(makeTool(env, { freeBytes: () => null }), {}); assert.match(r.out, /could not be read/);
  API.fail = 500;
  r = await call(t, {}); assert.match(r.out, /^Not started: Could not read the newest llama\.cpp release from GitHub: GitHub answered HTTP 500\.$/); assert.equal(r.cards.length, 0);
  API.fail = 429;
  r = await call(t, {}); assert.match(r.out, /too many requests/); API.fail = 0;
  API.tag = 'v1.2'; r = await call(t, {}); assert.match(r.out, /none of the newest releases has a build tag like b1234/); API.tag = 'b12000';
  const none = await t.tool.run({ action: 'engine_update' }, { agentName: 'maestro', turn: { origin: { kind: 'user' } }, stillOffered: () => true, ask: async () => 'Confirm' });
  assert.match(none, /reason/);
  fs.mkdirSync(path.join(env.root, 'llama.cpp-b12000'), { recursive: true });
  r = await call(t, {}); assert.match(r.out, /llama\.cpp-b12000 is already there .*not touched/); assert.equal(r.cards.length, 0);
  // no llama-server at all: the card says "none"
  const bare = newEnv(); bare.lm.update({ llamaServer: '' });
  const bt = makeTool(bare, { runVersion: () => '' });
  const real = bare.lm.detect().llamaServer.path;
  r = await call(bt, {}, { answer: 'Cancel' });
  assert.equal(row(r.cards[0], 'Running build'), real ? 'unknown (llama-server did not report a build number)' : 'none');
});

test('who may ask: a typed turn of an admin, or the lead\'s own hub-started turn (the card is for the owner); never a member, a token, a consultation or a non-admin', async () => {
  const env = newEnv();
  const hub = makeTool(env, { ownerPerson: () => ({ id: 'owner-9', isAdmin: true }), personOf: () => null });
  const r = await call(hub, {}, { answer: 'Cancel', turn: { turnId: 't2', origin: { kind: 'schedule' } } });
  assert.equal(r.cards.length, 1); assert.equal(r.cards[0].forUser, 'owner-9');
  const member = await call(hub, {}, { turn: { origin: { kind: 'schedule', member: true } } });
  assert.equal(member.out, lmTool.NOT_OFFERED); assert.equal(member.cards.length, 0);
  const consult = await call(hub, {}, { turn: { origin: { kind: 'consultation' } } });
  assert.equal(consult.cards.length, 0);
  const token = await call(makeTool(env), {}, { turn: { origin: { kind: 'user' }, viaToken: true } });
  assert.equal(token.out, lmTool.TOKEN_REFUSED);
  const plain = makeTool(env, { personOf: () => ({ id: 'sam', isAdmin: false }) });
  assert.equal((await call(plain, {})).out, lmTool.ADMIN_ONLY);
  assert.ok(lmTool.PARAMETERS.properties.action.enum.includes('engine_update'));
  assert.match(lmTool.DESCRIPTION, /engine_update/);
  // the person is checked again after Confirm: no longer an admin -> nothing starts
  let calls = 0;
  const changed = makeTool(env, { personOf: () => (++calls === 1 ? { id: 'owner-1', isAdmin: true } : { id: 'owner-1', isAdmin: false }) });
  const c = await call(changed, {});
  assert.equal(c.out, lmTool.ADMIN_ONLY); assert.equal(changed.jobs.length, 0);
});

// ── Confirm: the job and its pending record ───────────────────────────────────────────────────────────────────────────────────────────────
test('Confirm starts ONE job (owner the lead, name, 180 minutes, the script with a 0600 spec) bound to the job id; a second update is refused while it is pending', async () => {
  const env = newEnv(); const t = makeTool(env);
  const r = await call(t, {});
  assert.match(r.out, /Started the engine update to b12000 \(job job1\)/);
  assert.equal(t.jobs.length, 1);
  const j = t.jobs[0];
  assert.equal(j.owner, 'maestro'); assert.equal(j.name, 'update local engine b12000'); assert.equal(j.timeoutMinutes, 180); assert.equal(j.cwd, env.root);
  assert.match(j.command, /lib\/engine-update\.js' '[^']+\.json'$/);
  const file = specFileOf(t);
  assert.equal(path.dirname(file), path.join(env.data, 'engine-update'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const spec = specOf(t);
  assert.equal(spec.tag, 'b12000'); assert.equal(spec.number, 12000); assert.equal(spec.commit, C1); assert.equal(spec.dir, path.join(env.root, 'llama.cpp-b12000'));
  assert.deepEqual([spec.agent, spec.user], ['maestro', 'owner-1']);
  const bound = JSON.parse(fs.readFileSync(engine.pendingFileOf(env.data, 'job1'), 'utf8'));
  assert.equal(bound.jobId, 'job1'); assert.equal(bound.tag, 'b12000'); assert.equal(bound.specFile, path.basename(file));
  assert.equal(engine.pendingUpdate(env.data).state, 'building');
  const again = await call(t, {});
  assert.match(again.out, /Not started: an engine update to b12000 is already going on/); assert.equal(again.cards.length, 0); assert.equal(t.jobs.length, 1);
  // a stale record (older than the job limit) is not a live update
  assert.equal(engine.pendingUpdate(env.data, Date.now() + 5 * 3600 * 1000), null);
  // the job ended before the record was bound: the hook runs at once
  const env2 = newEnv(); const t2 = makeTool(env2);
  t2.jr.run = async (o) => { t2.jobs.push(o); const rec = jobRec('jobX', { status: 'failed', exitCode: 1, endedAt: new Date().toISOString() }); t2.jr.jobs.set('jobX', rec); return { id: 'jobX' }; };
  const r2 = await call(t2, {});
  assert.match(r2.out, /it has already ended\. The engine update to b12000 did not finish/);
  assert.equal(engine.pendingUpdate(env2.data), null);
});

// ── the build script ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('the script stops when the fetched commit is not the card\'s: nothing is built, exit non-zero, it says so', async () => {
  const env = newEnv(); const t = makeTool(env);
  API.commit = 'f'.repeat(40);   // the API names a commit the tag does not point to
  await call(t, {});
  const r = await runScript(specFileOf(t));
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /ETA: \d\d:\d\d/);
  assert.match(r.stdout, /is not the commit f{40} the card showed for b12000: stopped, nothing was built or switched/);
  assert.equal(fs.existsSync(path.join(env.root, 'llama.cpp-b12000', 'build')), false, 'no build');
  assert.deepEqual(engine.readManifest(env.data).map((x) => x.dir), [path.join(env.root, 'llama.cpp-b12000')], 'the folder it made is in the manifest');
  assert.equal(env.lm.state().llamaServer, env.oldBin);
});

test('the script refuses a folder that is already there, and a link', async () => {
  const env = newEnv(); const t = makeTool(env);
  await call(t, {});
  const spec = specOf(t); const dir = spec.dir;
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const elsewhere = fresh('elsewhere'); fs.symlinkSync(elsewhere, dir);
  let r = await runScript(specFileOf(t));
  assert.notEqual(r.status, 0); assert.match(r.stdout, /already there \(a link, a file or a folder\): it is not touched/);
  assert.deepEqual(fs.readdirSync(elsewhere), [], 'nothing was written through the link');
  fs.unlinkSync(dir); fs.mkdirSync(dir);
  r = await runScript(specFileOf(t));
  assert.notEqual(r.status, 0); assert.match(r.stdout, /already there/);
});

test('the script: fetch of the tag only, the commit check, the build, the version check and a smoke test per enabled llama.cpp model with -ngl 0 -c 512 and a free port', async () => {
  const env = newEnv({ models: ['alpha', 'beta'] });
  env.lm.models.upsert({ id: 'off', engine: 'llama.cpp', path: '/models/off.gguf', enabled: false });
  env.lm.models.upsert({ id: 'cmd', engine: 'command', cmd: `${process.execPath} --port \${PORT}` });
  const t = makeTool(env);
  await call(t, {});
  const r = await runScript(specFileOf(t));
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /Updating the local engine to b12000/);
  assert.match(r.stdout, /ETA: \d\d:\d\d/);
  assert.match(r.stdout, new RegExp(`The commit matches the card \\(${C1.slice(0, 12)}\\)`));
  assert.match(r.stdout, new RegExp(`The new llama-server reports b12000 \\(commit ${C1.slice(0, 7)}\\)`), 'the number and the commit come from the checkout');
  assert.match(r.stdout, /Smoke test 1 of 2: alpha/); assert.match(r.stdout, /Smoke test 2 of 2: beta/);
  assert.doesNotMatch(r.stdout, /Smoke test 3|Testing off|Testing cmd/, 'only enabled llama.cpp entries are tested');
  const dir = path.join(env.root, 'llama.cpp-b12000');
  assert.equal(git(dir, ['rev-parse', 'HEAD']), C1);
  assert.equal(git(dir, ['rev-list', '--count', 'HEAD']), '2', 'the tag came with its commit history (not a depth-1 fetch): the build number counts it');
  assert.equal(git(dir, ['tag']), '', 'no other tag came along');
  const lines = fs.readFileSync(path.join(dir, 'build', 'bin', 'args.log'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  for (const [i, id] of ['alpha', 'beta'].entries()) {
    assert.match(lines[i], new RegExp(`^-m /models/${id}\\.gguf -ngl 99 --jinja -fa on -c 4096 --no-warmup -ngl 0 -c 512 --port \\d+ --host 127\\.0\\.0\\.1$`), 'the entry\'s own arguments, then -ngl 0 -c 512, --port, --host last');
  }
  const ports = lines.map((l) => /--port (\d+)/.exec(l)[1]);
  assert.notEqual(ports[0], '8080'); assert.ok(ports.every((p) => Number(p) > 1023));
  assert.equal(engine.readReady(env.data), null, 'the script itself never switches or marks anything ready');
  assert.equal(env.lm.state().llamaServer, env.oldBin);
});

test('a failed build, a wrong build number, and a model that never answers /health: the script exits non-zero naming it; no switch, no ready record', async () => {
  // the build fails
  let env = newEnv(); let t = makeTool(env, { buildPart: buildPart(12000, { fail: true }) });
  await call(t, {});
  let r = await runScript(specFileOf(t));
  assert.notEqual(r.status, 0); assert.match(r.stdout, /the build failed \(exit 3\)/);
  // the new server reports another build than the tag's
  env = newEnv(); t = makeTool(env, { buildPart: buildPart(11999) });
  await call(t, {});
  r = await runScript(specFileOf(t));
  assert.notEqual(r.status, 0); assert.match(r.stdout, /reports b11999 \(commit abc1234\), not b12000/);
  // the second model never answers /health
  env = newEnv({ models: ['good', 'stuck'] }); t = makeTool(env, { healthMs: 1200 });
  await call(t, {});
  r = await runScript(specFileOf(t));
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /the smoke test failed for the model stuck: \/health did not answer ok within/);
  assert.match(r.stdout, /Last lines of its output/);
  assert.match(r.stdout, /Nothing was switched/);
  assert.match(r.stdout, /Smoke test 1 of 2: good/);
  assert.equal(env.lm.state().llamaServer, env.oldBin); assert.equal(engine.readReady(env.data), null);
  // the end hook of a failed job: no switch, it says so, and the record is used up
  const note = engine.jobFinished(jobRec('job1', { status: 'failed', exitCode: 1 }), { dataDir: env.data, lm: env.lm, journal: env.journal });
  assert.match(note, /did not finish, so nothing was switched/);
  assert.equal(engine.jobFinished(jobRec('job1'), { dataDir: env.data }), '', 'once only');
  assert.equal(engineEntries(env).length, 0);
});

// ── the end hook: wait for idle, the journaled switch, Undo, the strip line ──────────────────────────────────────────────────────────────────
test('the end hook: busy then idle -> the switch is one journaled write (store localengine, before / after the path, as the lead for the owner); Undo puts the old path back; the strip line', async () => {
  const env = newEnv(); const t = makeTool(env);
  await call(t, {});
  assert.equal((await runScript(specFileOf(t))).status, 0);
  const notes = [], emitted = [];
  let n = 0; const counts = [2, 1, 0];
  const note = engine.jobFinished(jobRec('job1'), { dataDir: env.data, lm: env.lm, journal: env.journal, count: () => counts[Math.min(n++, 2)], checkMs: 5, maxMs: 1000, onNote: (x) => notes.push(x), emit: (ids) => emitted.push(...ids) });
  assert.match(note, /The new engine b12000 is built and tested\. It is switched on when no local model request is running/);
  assert.equal(engine.pendingUpdate(env.data).state, 'switching');
  assert.equal(env.lm.state().llamaServer, env.oldBin, 'not switched while busy');
  const res = await engine.whenSettled(env.data);
  assert.equal(res.switched, true, JSON.stringify(res)); assert.ok(n >= 3, 'it looked until the count was 0');
  const nb = newBinOf(env);
  assert.equal(env.lm.state().llamaServer, nb);
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.data, 'local-models.json'), 'utf8')).llamaServer, nb);
  assert.match(fs.readFileSync(env.lm.files.configFile, 'utf8'), new RegExp(`${nb.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), 'apply() rewrote the proxy config with the new engine');
  assert.equal(engine.readReady(env.data), null); assert.equal(engine.pendingUpdate(env.data), null);
  const es = engineEntries(env); assert.equal(es.length, 1);
  const e = es[0];
  assert.equal(e.key, 'localengine.llamaServer'); assert.equal(e.before, env.oldBin); assert.equal(e.after, nb);
  assert.deepEqual([e.who.kind, e.who.agent, e.who.user], ['lead', 'maestro', 'owner-1']);
  assert.equal(e.restorable, true); assert.deepEqual(emitted, [e.id]);
  assert.match(notes.join(' '), /Updated the local engine to b12000\. The chat strip has Undo for it\./);
  // the strip line
  const v = sj.viewEntry(e);
  assert.equal(v.name, 'Local engine'); assert.equal(v.after, 'build b12000');
  assert.equal(H.changeLine(v), 'Updated the local engine to b12000.');
  assert.equal(H.changeLine({ store: 'localengine', key: 'localengine.llamaServer', before: 'x', after: 'another llama-server' }), 'Changed the local engine.');
  // Undo (an admin's own browser session)
  assert.equal(env.journal.restoreFor(e.id, { user: 'sam', isAdmin: false }).ok, false);
  assert.equal(env.journal.restoreFor(e.id, { user: 'owner-1', isAdmin: true, isAdminSession: false }).status, 403, 'only an admin\'s own browser session');
  const back = env.journal.restoreFor(e.id, { user: 'owner-1', isAdmin: true, isAdminSession: true });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.equal(lmMod.createLocalModels({ dataDir: env.data }).state().llamaServer, env.oldBin);
  assert.equal(env.journal.restoreFor(e.id, { user: 'owner-1', isAdmin: true, isAdminSession: true }).status, 409, 'it changed since: left as it is');
});

test('Undo with the previous engine gone: left as it is, with a plain reason', async () => {
  const env = newEnv(); const t = makeTool(env);
  await call(t, {});
  assert.equal((await runScript(specFileOf(t))).status, 0);
  engine.jobFinished(jobRec('job1'), { dataDir: env.data, lm: env.lm, journal: env.journal, count: () => 0, onNote: () => {} });
  await engine.whenSettled(env.data);
  fs.rmSync(path.dirname(env.oldBin), { recursive: true, force: true });
  const e = engineEntries(env)[0];
  const back = env.journal.restoreFor(e.id, { user: 'owner-1', isAdmin: true, isAdminSession: true });
  assert.equal(back.ok, false); assert.match(back.error, /previous engine is gone/);
  assert.equal(lmMod.createLocalModels({ dataDir: env.data }).state().llamaServer, newBinOf(env));
});

test('busy for the whole wait: not switched, the new build is "ready", the job\'s note says so; a later engine_update for the same tag only switches (no rebuild), behind the same card', async () => {
  const env = newEnv(); const t = makeTool(env);
  await call(t, {});
  assert.equal((await runScript(specFileOf(t))).status, 0);
  const notes = [];
  engine.jobFinished(jobRec('job1'), { dataDir: env.data, lm: env.lm, journal: env.journal, count: () => 1, checkMs: 5, maxMs: 30, onNote: (x) => notes.push(x) });
  const res = await engine.whenSettled(env.data);
  assert.equal(res.switched, false); assert.equal(res.busy, true);
  assert.deepEqual(notes, ['The new engine is built and tested; it was not switched because local models stayed busy. Ask again to switch.']);
  assert.equal(env.lm.state().llamaServer, env.oldBin); assert.equal(engineEntries(env).length, 0);
  const ready = engine.readReady(env.data);
  assert.equal(ready.status, 'ready'); assert.equal(ready.tag, 'b12000'); assert.equal(ready.bin, newBinOf(env));
  assert.equal(engine.pendingUpdate(env.data), null, 'nothing is pending any more');
  // ask again: the same card question, rows for the switch only, no new job, no new build
  const t2 = makeTool(env);
  const r = await call(t2, {}, { answer: 'Confirm' });
  assert.equal(r.cards[0].question, 'Update the local engine to b12000?');
  assert.deepEqual(r.cards[0].change.details.map((d) => d.label), ['Running build', 'Newest release', 'Built in', 'What happens']);
  assert.match(row(r.cards[0], 'What happens'), /already built and tested/);
  assert.equal(t2.jobs.length, 0, 'no rebuild');
  assert.match(r.out, /^Switching to b12000/);
  const res2 = await engine.whenSettled(env.data);
  assert.equal(res2.switched, true);
  assert.equal(env.lm.state().llamaServer, newBinOf(env));
  const es = engineEntries(env); assert.equal(es.length, 1);
  assert.deepEqual([es[0].before, es[0].after, es[0].who.kind, es[0].who.user], [env.oldBin, newBinOf(env), 'lead', 'owner-1']);
  // and when the build is no longer running at the old number, the next ask is "nothing to do"
  assert.equal((await call(makeTool(env), {})).out, 'The local engine is already the newest release (b12000). Nothing to do.');
});

test('the end hook is for the job id only and runs once; a restart that finds a waiting engine waits again (resume)', async () => {
  const env = newEnv(); const t = makeTool(env);
  await call(t, {});
  assert.equal((await runScript(specFileOf(t))).status, 0);
  assert.equal(engine.jobFinished(jobRec('job2'), { dataDir: env.data }), '', 'another job id: nothing');
  assert.equal(engine.jobFinished(jobRec('../x'), { dataDir: env.data }), '', 'not a plain id: nothing');
  // the hub stopped while it waited: ready.json says waiting and nothing is running in this process
  const bin = newBinOf(env);
  engine.writeReady(env.data, { tag: 'b12000', number: 12000, commit: C1, dir: path.dirname(path.dirname(path.dirname(bin))), bin, status: 'waiting', since: Date.now(), jobId: 'job1', agent: 'maestro', user: 'owner-1' });
  const p = engine.resume({ dataDir: env.data, lm: env.lm, journal: env.journal, count: () => 0, onNote: () => {} });
  assert.ok(p, 'it waits again');
  assert.equal((await p).switched, true);
  assert.equal(env.lm.state().llamaServer, bin);
  assert.equal(engine.resume({ dataDir: env.data }), null, 'nothing waits any more');
});

// ── the old-build cleanup ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('cleanup after a switch: only manifest folders older than the previous build are deleted; the new and the previous build, unlisted folders, links and the Build button\'s own folder stay', async () => {
  const env = newEnv();
  const mk = (tag) => { const d = path.join(env.root, `llama.cpp-${tag}`); makeFake(path.join(d, 'build', 'bin', 'llama-server'), Number(tag.slice(1))); return d; };
  const [b100, b200, b300, b400] = ['b100', 'b200', 'b300', 'b400'].map(mk);
  const unlisted = mk('b50');                                    // looks like a build folder but this hub did not make it (not in the manifest)
  const buttonDir = path.join(env.root, 'llama.cpp'); fs.mkdirSync(path.join(buttonDir, 'build', 'bin'), { recursive: true });
  const other = path.join(env.root, 'other'); fs.mkdirSync(other, { recursive: true });
  const outside = fresh('outside'); fs.writeFileSync(path.join(outside, 'keep.txt'), 'x');
  const linked = path.join(env.root, 'llama.cpp-b60'); fs.symlinkSync(outside, linked);   // a link, listed in the manifest
  for (const d of [b100, b200, b300, b400, linked]) engine.addToManifest(env.data, d);
  engine.addToManifest(env.data, path.join(env.root, 'llama.cpp-b70'));                  // listed, but gone: only dropped from the manifest
  env.lm.update({ llamaServer: path.join(b300, 'build', 'bin', 'llama-server') });       // b300 is what runs now (the previous one)
  engine.writeReady(env.data, { tag: 'b400', number: 400, commit: C1, dir: b400, bin: path.join(b400, 'build', 'bin', 'llama-server'), status: 'waiting', since: Date.now(), jobId: 'job1', agent: 'maestro', user: 'owner-1' });
  const res = await engine.waitAndSwitch({ dataDir: env.data, lm: env.lm, journal: env.journal, count: () => 0, onNote: () => {} });
  assert.equal(res.switched, true);
  assert.equal(fs.existsSync(b100), false); assert.equal(fs.existsSync(b200), false);
  for (const keep of [b300, b400, unlisted, buttonDir, other, linked, path.join(outside, 'keep.txt')]) assert.ok(fs.existsSync(keep), `${keep} stays`);
  assert.ok(fs.lstatSync(linked).isSymbolicLink());
  assert.deepEqual(engine.readManifest(env.data).map((x) => path.basename(x.dir)).sort(), ['llama.cpp-b300', 'llama.cpp-b400', 'llama.cpp-b60']);
  assert.equal(env.lm.state().llamaServer, path.join(b400, 'build', 'bin', 'llama-server'));
  // the entry names the previous path
  assert.equal(engineEntries(env)[0].before, path.join(b300, 'build', 'bin', 'llama-server'));
  // never the build in use, even when it is older than the limit
  const env2 = newEnv(); const m2 = (tag) => { const d = path.join(env2.root, `llama.cpp-${tag}`); makeFake(path.join(d, 'build', 'bin', 'llama-server'), Number(tag.slice(1))); return d; };
  const [c1, c2, c3] = ['b1', 'b2', 'b3'].map(m2); for (const d of [c1, c2, c3]) engine.addToManifest(env2.data, d);
  const removed = engine.cleanupOld({ dataDir: env2.data, lm: env2.lm, newDir: c3, previousBin: path.join(c2, 'build', 'bin', 'llama-server') });
  assert.deepEqual(removed, [c1]); assert.ok(fs.existsSync(c2) && fs.existsSync(c3));
  env2.lm.update({ llamaServer: path.join(c2, 'build', 'bin', 'llama-server') });
  assert.deepEqual(engine.cleanupOld({ dataDir: env2.data, lm: env2.lm, newDir: c3, previousBin: path.join(c3, 'build', 'bin', 'llama-server') }), [], 'b2 runs: it stays although it is older than b3');
});

// ── the pieces ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('in-flight local requests: counted from the send until the answer is over; a request that never ends stops counting after two hours', async () => {
  assert.equal(inflight.count(), 0);
  const end = inflight.begin(); const end2 = inflight.begin();
  assert.equal(inflight.count(), 2);
  end(); end();   // twice: still one open
  assert.equal(inflight.count(), 1);
  end2(); assert.equal(inflight.count(), 0);
  await assert.rejects(inflight.track(async () => { assert.equal(inflight.count(), 1); throw new Error('boom'); }), /boom/);
  assert.equal(inflight.count(), 0);
  const e3 = inflight.begin(); const later = () => Date.now() + inflight.MAX_AGE_MS + 1000;
  assert.equal(inflight.count(later), 0); e3();
  // the gateway's stream reader ends the request when the stream is over, also when it was abandoned
  const gw = L('gateway-client');
  const mkRes = (body) => { const res = new Response(body); let ended = 0; Object.defineProperty(res, '__hubLocalEnd', { value: () => { ended++; }, enumerable: false }); return { res, ended: () => ended }; };
  const a = mkRes('data: {"x":1}\n\ndata: [DONE]\n\n');
  for await (const _ of gw.parseSSEStream(a.res, {})) { /* drain */ }
  assert.equal(a.ended(), 1);
  const b = mkRes('data: {"x":1}\n\ndata: {"x":2}\n\n');
  for await (const _ of gw.parseSSEStream(b.res, {})) break;   // abandoned
  assert.equal(b.ended(), 1);
  const src = fs.readFileSync(path.join(inst.lib, 'gateway-client.js'), 'utf8');
  // counted per local engine (local, ninfer, ollama, lmstudio) since model sharing; count() with no provider is still the 'local' count
  assert.match(src, /LOCAL_INFLIGHT_PROVIDERS\.has\(provider\) \? localInflight\.begin\(provider, undefined, modelId, \{ linked: options\.linkedRun === true \}\)/, 'counted for the local engines');
  assert.equal((src.match(/LOCAL_INFLIGHT_PROVIDERS\.has\(provider\) \? localInflight\.begin\(provider, undefined, modelId, \{ linked: options\.linkedRun === true \}\)/g) || []).length, 2, 'the plain call and the stream');
  assert.ok(/LOCAL_INFLIGHT_PROVIDERS = new Set\(\[[^\]]*'local'/.test(src), "the 'local' provider is among them");
});

test('the build command: the button\'s command is built from the same build part the update uses; the llama.cpp argument builder is one function', () => {
  const env = newEnv({ models: ['alpha'] });
  const cmd = env.lm.llamaCppBuildCommand();
  const src = env.lm.files.llamaCppDir;
  const part = env.lm.llamaCppBuildPart(src);
  assert.ok(part && Array.isArray(part.steps) && part.steps.length === 4);
  for (const s of part.steps) assert.ok(cmd.includes(s), `the button runs: ${s}`);
  assert.ok(cmd.startsWith('set -e\n'));
  assert.ok(cmd.includes('git clone --depth 1 https://github.com/ggml-org/llama.cpp'));
  assert.ok(cmd.includes(`git -C ${q(src)} pull --ff-only`) || cmd.includes(`git -C ${src} pull --ff-only`));
  assert.ok(cmd.indexOf(part.env) < cmd.indexOf('git clone') && cmd.indexOf('git clone') < cmd.indexOf(part.steps[0]), 'the order is the same: PATH, folder, clone or pull, configure, build');
  const other = env.lm.llamaCppBuildPart(path.join(env.root, 'llama.cpp-b9'));
  assert.ok(other.steps[0].includes(`${path.join(env.root, 'llama.cpp-b9')}/build`) && !other.steps[0].includes(`${src}/build`));
  const darwin = lmMod.createLocalModels({ dataDir: fresh('mac'), platform: 'darwin' });
  assert.equal(darwin.llamaCppBuildPart('/x'), null);
  const m = env.lm.models.get('alpha');
  assert.equal(env.lm.cmdFor(m, { llamaServer: { path: env.oldBin } }), env.lm.llamaCmdFor(m, env.oldBin));
  assert.ok(env.lm.llamaCmdFor(m, env.oldBin).includes('--port ${PORT}'));
  assert.ok(env.lm.llamaCmdFor(m, env.oldBin, { port: 5555, ngl: 0, ctx: 512 }).endsWith('--no-warmup -ngl 0 -c 512'));
});

test('the journal store: not a secret, own browser session only, adapter only for its own key and path values', () => {
  assert.equal(sj.isSecretKey('localengine.llamaServer', null, 'localengine'), false);
  assert.equal(sj.needsOwnSession('localengine', 'localengine.llamaServer', null), true);
  const lm = { state: () => ({ llamaServer: '' }) };
  assert.equal(engine.adapterFor({ key: 'localengine.other', before: '/a', after: '/b' }, {}, lm), null);
  assert.equal(engine.adapterFor({ key: 'localengine.llamaServer', before: 'rel', after: '/b' }, {}, lm), null);
  assert.equal(engine.adapterFor({ key: 'localengine.llamaServer', before: '/a', after: 5 }, {}, lm), null);
  assert.equal(engine.summaryOf('/d/llama.cpp-b42/build/bin/llama-server'), 'build b42');
  assert.equal(engine.summaryOf('/d/llama.cpp/build/bin/llama-server'), 'the build made by the Build button');
  assert.equal(engine.summaryOf('/usr/bin/llama-server'), 'another llama-server');
  assert.equal(engine.summaryOf(''), 'not set');
});

test('the lead\'s texts name the action: the tool description, the hub map line and the map document', () => {
  const rd = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  assert.match(rd('lib/hub-map.js'), /engine_update \(a reason is all it needs\)/);
  assert.match(rd('docs/HUB-MAP.md'), /`engine_update` \(a card, with the same offer and person rules\)/);
  assert.match(rd('lib/engine-update.js'), /MIN_FREE_BYTES = 4 \* 1024 \* 1024 \* 1024/);
  assert.match(rd('lib/jobs.js'), /require\('\.\/engine-update'\)\.jobFinished/);
  assert.match(rd('server.js'), /require\('\.\/lib\/engine-update'\)\.resume\(\)/);
});

// ── review fixes ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Starts the build script and gives its child back (to signal it): { child, out() , done: Promise<status> }. */
function startScript(specFile) {
  const child = spawn(process.execPath, [path.join(inst.lib, 'engine-update.js'), specFile], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
  const done = new Promise((resolve) => child.on('close', (status, signal) => resolve({ status, signal })));
  return { child, out: () => out, done };
}
const waitFor = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); } return null; };
const alive = (pid) => { try { process.kill(pid, 0); } catch { return false; } try { return !/^\w+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; } };

test('build number: the tag is fetched with its commit history (not depth 1), so the new binary reports the tag\'s number and commit, for a lightweight and an annotated tag; a wrong commit part is refused', async () => {
  // the fake server counts the commits of the checkout: with a depth-1 fetch it would report b11999 and the version check would refuse it
  let env = newEnv(); let t = makeTool(env);
  await call(t, {});
  let r = await runScript(specFileOf(t));
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, new RegExp(`reports b12000 \\(commit ${C1.slice(0, 7)}\\)`));
  assert.equal(git(path.join(env.root, 'llama.cpp-b12000'), ['rev-list', '--count', 'HEAD']), '2');
  assert.equal(git(path.join(env.root, 'llama.cpp-b12000'), ['rev-parse', 'HEAD']), C1, 'the commit check still holds');
  // the annotated tag b12001 (three commits in its history)
  API.annotated = true; API.commit = C2; API.tag = 'b12001';
  env = newEnv(); t = makeTool(env);
  await call(t, {});
  r = await runScript(specFileOf(t));
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, new RegExp(`reports b12001 \\(commit ${C2.slice(0, 7)}\\)`));
  assert.equal(git(path.join(env.root, 'llama.cpp-b12001'), ['rev-list', '--count', 'HEAD']), '3');
  // the right number but a commit that is not the expected commit's start: refused
  API.annotated = false; API.commit = C1; API.tag = 'b12000';
  env = newEnv(); t = makeTool(env, { buildPart: buildPart('derive', { sha: 'deadbee' }) });
  await call(t, {});
  r = await runScript(specFileOf(t));
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, new RegExp(`reports b12000 \\(commit deadbee\\), but b12000 is the commit ${C1.slice(0, 12)}`));
  // the source: the fetch has a filter and no depth
  const src = fs.readFileSync(path.join(inst.lib, 'engine-update.js'), 'utf8');
  assert.match(src, /'fetch', '--filter=tree:0', spec\.gitUrl/);
  assert.doesNotMatch(src, /'--depth'/);
});

test('smoke test without a shell: an extraArgs value with $HOME and "; touch <file>" is passed literally to llama-server and runs nothing', async () => {
  const env = newEnv({ models: [] });
  const marker = path.join(fresh('marker'), 'ran');
  env.lm.models.upsert({ id: 'sneaky', engine: 'llama.cpp', path: '/models/sneaky.gguf', ctx: 4096, extraArgs: `--alias '$HOME' ; touch ${marker} "$(touch ${marker})" \`touch ${marker}\`` });
  const t = makeTool(env);
  await call(t, {});
  const r = await runScript(specFileOf(t));
  assert.equal(r.status, 0, r.stdout);
  assert.equal(fs.existsSync(marker), false, 'nothing was run by a shell');
  const line = fs.readFileSync(path.join(env.root, 'llama.cpp-b12000', 'build', 'bin', 'args.log'), 'utf8').trim();
  assert.ok(line.includes(`--alias $HOME ; touch ${marker} $(touch ${marker}) \`touch ${marker}\` -ngl 0 -c 512 --port `), line);
  assert.doesNotMatch(fs.readFileSync(path.join(inst.lib, 'engine-update.js'), 'utf8'), /spawn\('sh', \['-c', `exec/, 'the smoke server is not started through sh');
  // the argument builder: an array, the entry's own arguments first, then -ngl 0 -c 512, --port, --host
  const m = env.lm.models.get('sneaky');
  const args = env.lm.llamaArgsFor(m, lmTool.words, { port: 5555, ngl: 0, ctx: 512 });
  assert.ok(Array.isArray(args)); assert.deepEqual(args.slice(-6), ['-c', '512', '--port', '5555', '--host', '127.0.0.1']);
  assert.ok(args.includes('$HOME') && args.includes(';'));
});

test('the smoke server does not outlive the updater: SIGTERM to the updater (whose smoke model never answers /health) stops the fake server within seconds, and the updater exits non-zero', async () => {
  for (const sig of ['SIGTERM', 'SIGHUP']) {
    const env = newEnv({ models: ['stuck'] }); const t = makeTool(env, { healthMs: 120000 });
    await call(t, {});
    const log = path.join(env.root, 'llama.cpp-b12000', 'build', 'bin', 'pids.log');
    const s = startScript(specFileOf(t));
    const pid = await waitFor(() => { try { return Number(fs.readFileSync(log, 'utf8').trim().split('\n')[0]) || null; } catch { return null; } });
    assert.ok(pid, `the fake server started\n${s.out()}`);
    assert.ok(alive(pid));
    s.child.kill(sig);
    const end = await Promise.race([s.done, new Promise((r) => setTimeout(() => r(null), 15000))]);
    assert.ok(end, 'the updater ended');
    assert.notEqual(end.status, 0);
    assert.match(s.out(), new RegExp(`stopped \\(${sig}\\)`));
    assert.equal(await waitFor(() => !alive(pid), 5000), true, `the fake server (pid ${pid}) is gone after ${sig}`);
    assert.equal(engine.readReady(env.data), null);
  }
});

test('a failed apply is not a success: the journal entry is failed, llamaServer is put back, the ready record stays and the note says so; a later engine_update retries the switch; the same for apply problems and for an already stored path', async () => {
  const env = newEnv(); const t = makeTool(env);
  await call(t, {});
  assert.equal((await runScript(specFileOf(t))).status, 0);
  const nb = newBinOf(env);
  // apply cannot write the proxy config (its file is a folder)
  fs.rmSync(env.lm.files.configFile, { force: true }); fs.mkdirSync(env.lm.files.configFile, { recursive: true });
  const notes = [], emitted = [];
  engine.jobFinished(jobRec('job1'), { dataDir: env.data, lm: env.lm, journal: env.journal, count: () => 0, onNote: (x) => notes.push(x), emit: (ids) => emitted.push(...ids) });
  let res = await engine.whenSettled(env.data);
  assert.equal(res.switched, false); assert.match(res.error, /the proxy config was not rewritten/); assert.match(res.error, /previous engine was put back/);
  assert.equal(env.lm.state().llamaServer, env.oldBin, 'put back');
  assert.equal(engineEntries(env).length, 0, 'the failed entry is not listed');
  assert.deepEqual(emitted, [], 'no change line');
  assert.equal(engine.readReady(env.data).status, 'ready', 'the ready record is kept for a retry');
  assert.equal(fs.existsSync(nb), true);
  assert.equal(notes.length, 1); assert.match(notes[0], /could not be switched: the proxy config was not rewritten/); assert.match(notes[0], /Ask again to retry the switch/);
  assert.doesNotMatch(notes[0], /Updated the local engine/);
  // apply reports a problem for a llama.cpp model: the same
  fs.rmdirSync(env.lm.files.configFile);
  const realApply = env.lm.apply;
  env.lm.apply = async () => ({ problems: ['good: llama-server not found'] });
  const t1 = makeTool(env);
  let r = await call(t1, {});
  assert.match(r.out, /^Switching to b12000/);
  res = await engine.whenSettled(env.data);
  assert.equal(res.switched, false); assert.match(res.error, /good: llama-server not found/);
  assert.equal(env.lm.state().llamaServer, env.oldBin); assert.equal(engineEntries(env).length, 0); assert.equal(engine.readReady(env.data).status, 'ready');
  // the stored path already is the new one (an earlier switch that stopped half way) but the proxy config was not rewritten: not a success either
  env.lm.update({ llamaServer: nb });
  env.lm.apply = async () => { throw new Error('disk is read-only'); };
  r = await engine.waitAndSwitch({ dataDir: env.data, lm: env.lm, journal: env.journal, count: () => 0, onNote: (x) => notes.push(x) });
  assert.equal(r.switched, false); assert.match(r.error, /disk is read-only/); assert.equal(engineEntries(env).length, 0);
  assert.equal(engine.readReady(env.data).status, 'ready');
  // apply works again: the retry (ask again) switches, journals once and reports the update
  env.lm.update({ llamaServer: env.oldBin });
  env.lm.apply = realApply;
  r = await call(makeTool(env), {});
  assert.match(r.out, /^Switching to b12000/);
  res = await engine.whenSettled(env.data);
  assert.equal(res.switched, true, JSON.stringify(res));
  assert.equal(env.lm.state().llamaServer, nb);
  assert.equal(engineEntries(env).length, 1);
  assert.equal(engine.readReady(env.data), null);
});

test('Undo throws when apply fails: the entry is failed, llamaServer stays as it was, the restore answers that nothing was restored', async () => {
  const env = newEnv(); const t = makeTool(env);
  await call(t, {});
  assert.equal((await runScript(specFileOf(t))).status, 0);
  engine.jobFinished(jobRec('job1'), { dataDir: env.data, lm: env.lm, journal: env.journal, count: () => 0, onNote: () => {} });
  assert.equal((await engine.whenSettled(env.data)).switched, true);
  const nb = newBinOf(env);
  const e = engineEntries(env)[0];
  // the adapter's own registry: the journal builds it from the data folder; its config file is made unwritable (a folder)
  fs.rmSync(env.lm.files.configFile, { force: true }); fs.mkdirSync(env.lm.files.configFile, { recursive: true });
  const bad = env.journal.restoreFor(e.id, { user: 'owner-1', isAdmin: true, isAdminSession: true });
  assert.equal(bad.ok, false); assert.equal(bad.status, 500);
  assert.match(bad.error, /Nothing was restored: the proxy config was not rewritten/);
  assert.equal(lmMod.createLocalModels({ dataDir: env.data }).state().llamaServer, nb, 'left as it was');
  assert.equal(engineEntries(env).length, 1, 'no restore entry was made visible');
  // apply works again: Undo puts the old path back
  fs.rmdirSync(env.lm.files.configFile);
  const back = env.journal.restoreFor(e.id, { user: 'owner-1', isAdmin: true, isAdminSession: true });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.equal(lmMod.createLocalModels({ dataDir: env.data }).state().llamaServer, env.oldBin);
  assert.match(fs.readFileSync(env.lm.files.configFile, 'utf8'), new RegExp(env.oldBin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('replayable finalization: the claim is kept until ready.json is written; a crash between claim and ready.json is recovered by resume(); a job that did not finish, or has no llama-server, is dropped with a log line', async () => {
  const pendingOf = (env) => engine.pendingFileOf(env.data, 'job1');
  // (a) ready.json cannot be written: the claim stays, nothing is lost
  let env = newEnv(); let t = makeTool(env);
  await call(t, {});
  assert.equal((await runScript(specFileOf(t))).status, 0);
  const readyPath = path.join(env.data, 'engine-update', 'ready.json');
  fs.mkdirSync(readyPath);   // the rename of the new ready.json onto a folder fails
  const note = engine.jobFinished(jobRec('job1'), { dataDir: env.data, lm: env.lm, journal: env.journal, count: () => 0, onNote: () => {} });
  assert.match(note, /could not be finished/);
  assert.equal(fs.existsSync(`${pendingOf(env)}.claimed`), true, 'the claim is not deleted before ready.json is written');
  fs.rmdirSync(readyPath);
  const logs = [];
  const p = engine.resume({ dataDir: env.data, lm: env.lm, journal: env.journal, count: () => 0, onNote: () => {}, log: (x) => logs.push(x), jobOf: (id) => jobRec(id) });
  assert.ok(p, 'it goes on');
  assert.equal(fs.existsSync(`${pendingOf(env)}.claimed`), false, 'the claim is used up once ready.json is there');
  assert.match(logs.join('\n'), /recovered the update to b12000 \(job job1\)/);
  const res = await p;
  assert.equal(res.switched, true, JSON.stringify(res));
  assert.equal(env.lm.state().llamaServer, newBinOf(env)); assert.equal(engine.readReady(env.data), null);
  assert.deepEqual(fs.readdirSync(path.join(env.data, 'engine-update')).filter((f) => /claimed|\.tmp$|^[0-9a-f]{16}\.json$/.test(f)), [], 'no claim, temp or spec file is left');
  // (b) the crash simulated: only the .claimed file is left (no ready.json)
  env = newEnv(); t = makeTool(env);
  await call(t, {});
  assert.equal((await runScript(specFileOf(t))).status, 0);
  fs.renameSync(pendingOf(env), `${pendingOf(env)}.claimed`);
  assert.equal(engine.readReady(env.data), null);
  const logs2 = [];
  const p2 = engine.resume({ dataDir: env.data, lm: env.lm, journal: env.journal, count: () => 0, onNote: () => {}, log: (x) => logs2.push(x), jobOf: (id) => jobRec(id) });
  assert.equal((await p2).switched, true);
  assert.equal(env.lm.state().llamaServer, newBinOf(env)); assert.equal(engineEntries(env).length, 1);
  // (c) its job did not finish with exit 0: dropped, the log says so, nothing switched
  env = newEnv(); t = makeTool(env);
  await call(t, {});
  fs.renameSync(pendingOf(env), `${pendingOf(env)}.claimed`);
  const logs3 = [];
  assert.equal(engine.resume({ dataDir: env.data, lm: env.lm, log: (x) => logs3.push(x), jobOf: (id) => jobRec(id, { status: 'failed', exitCode: 1 }) }), null);
  assert.equal(fs.existsSync(`${pendingOf(env)}.claimed`), false);
  assert.match(logs3.join('\n'), /dropped the claimed update record of job job1 \(b12000\): the job did not finish with exit 0 \(failed\); nothing was switched/);
  assert.equal(engine.readReady(env.data), null); assert.equal(env.lm.state().llamaServer, env.oldBin);
  // (d) the job finished but its build folder has no llama-server; and a job nobody knows
  env = newEnv(); t = makeTool(env);
  await call(t, {});
  fs.renameSync(pendingOf(env), `${pendingOf(env)}.claimed`);
  const logs4 = [];
  assert.equal(engine.resume({ dataDir: env.data, lm: env.lm, log: (x) => logs4.push(x), jobOf: (id) => jobRec(id) }), null);
  assert.match(logs4.join('\n'), /llama-server is not there; nothing was switched/);
  env = newEnv(); t = makeTool(env);
  await call(t, {});
  fs.renameSync(pendingOf(env), `${pendingOf(env)}.claimed`);
  const logs5 = [];
  assert.equal(engine.resume({ dataDir: env.data, lm: env.lm, log: (x) => logs5.push(x), jobOf: () => null }), null);
  assert.match(logs5.join('\n'), /the job is not known any more/);
  assert.equal(fs.existsSync(`${pendingOf(env)}.claimed`), false);
});

test('running build: the newer "version: 1.1.0-dev (build 12864, commit 2924a0e2)" form and the older "version: 4567 (abc1234)" form', () => {
  const fake = path.join(os.tmpdir(), 'kiln-engine-fake-bin');
  fs.writeFileSync(fake, '');
  const newer = engine.runningBuild(fake, { run: () => 'version: 1.1.0-dev (build 12864, commit 2924a0e2)\nbuilt with GNU 13' });
  assert.deepEqual([newer.number, newer.commit, newer.text], [12864, '2924a0e2', 'b12864 (commit 2924a0e2)']);
  const older = engine.runningBuild(fake, { run: () => 'version: 4567 (abc1234)' });
  assert.deepEqual([older.number, older.commit], [4567, 'abc1234']);
  const bare = engine.runningBuild(fake, { run: () => 'version: 1.1.0-dev (build 12864)' });
  assert.deepEqual([bare.number, bare.commit], [12864, null]);
});

test('an unfinished build of an earlier try is replaced only when this hub made it: in the manifest, a real folder, not in use, not waiting to be switched', () => {
  const dd = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-engine-dd-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-engine-root-'));
  let target;
  try {
  const dir = path.join(root, 'llama.cpp-b12000');
  fs.mkdirSync(dir);
  assert.equal(engine.unfinishedBuild(dd, dir), false, 'not in the manifest: never');
  engine.addToManifest(dd, dir);
  assert.equal(engine.unfinishedBuild(dd, dir), true);
  assert.equal(engine.unfinishedBuild(dd, dir, { inUse: path.join(dir, 'build', 'bin', 'llama-server') }), false, 'the build the engine runs');
  engine.writeReady(dd, { tag: 'b12000', dir, status: 'ready' });
  assert.equal(engine.unfinishedBuild(dd, dir), false, 'a build waiting to be switched');
  engine.clearReady(dd);
  const other = path.join(root, 'llama.cpp-b12001');
  target = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-engine-target-'));
  fs.symlinkSync(target, other);
  engine.addToManifest(dd, other);
  assert.equal(engine.unfinishedBuild(dd, other), false, 'a link: never');
  // the script removes the folder only for such a build, and only when the confirmed card said so (spec.replace)
  const src = fs.readFileSync(path.join(inst.lib, 'engine-update.js'), 'utf8');
  assert.match(src, /if \(!\(spec\.replace === true && spec\.dataDir && unfinishedBuild\(spec\.dataDir, dir, \{ inUse: spec\.inUse \|\| '' \}\)\)\) throw new Error/);
  } finally {
    fs.rmSync(dd, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    if (target) fs.rmSync(target, { recursive: true, force: true });
  }
});

test('after Undo, asking again switches back to the kept build (a switch-only card, no rebuild): its llama-server reports exactly the release', async () => {
  const env = newEnv(); const t = makeTool(env);
  await call(t, {});
  assert.equal((await runScript(specFileOf(t))).status, 0);
  engine.jobFinished(jobRec('job1'), { dataDir: env.data, lm: env.lm, journal: env.journal, count: () => 0, checkMs: 5, maxMs: 1000 });
  assert.equal((await engine.whenSettled(env.data)).switched, true);
  const nb = newBinOf(env);
  const e = engineEntries(env)[0];
  assert.equal(env.journal.restoreFor(e.id, { user: 'owner-1', isAdmin: true, isAdminSession: true }).ok, true);
  env.lm = lmMod.createLocalModels({ dataDir: env.data });   // the page's own instance after the restore
  assert.equal(env.lm.state().llamaServer, env.oldBin);
  assert.equal(engine.readReady(env.data), null, 'no ready record after Undo');
  const t2 = makeTool(env);
  const r = await call(t2, {}, { answer: 'Confirm' });
  assert.deepEqual(r.cards[0].change.details.map((d) => d.label), ['Running build', 'Newest release', 'Built in', 'What happens']);
  assert.match(row(r.cards[0], 'What happens'), /already built and tested/);
  assert.doesNotMatch(row(r.cards[0], 'Built in'), /unfinished/);
  assert.equal(t2.jobs.length, 0, 'no rebuild');
  assert.match(r.out, /^Switching to b12000/);
  assert.equal((await engine.whenSettled(env.data)).switched, true);
  assert.equal(env.lm.state().llamaServer, nb);
  assert.ok(engine.readManifest(env.data)[0].tested > 0, 'the passed build is marked as tested');
});

// ── two graphics cards: the chips in the build, the same release built again, the checks of the new build, a run on each card ──────────────────
const CARD_A = { uuid: 'GPU-aaaaaaaa-1111-2222-3333-444444444444', index: 0, name: 'NVIDIA GeForce RTX 5090', label: 'RTX 5090', memoryMb: 32768, freeMb: 30000, chip: 120 };
const CARD_B = { uuid: 'GPU-bbbbbbbb-1111-2222-3333-444444444444', index: 1, name: 'NVIDIA GeForce RTX 3090', label: 'RTX 3090', memoryMb: 24576, freeMb: 22000, chip: 86 };
const cardsOf = (...cards) => ({ list: async () => ({ ok: true, cards }) });
/** The stand-in for lib/gpu-chips: the program holds code for exactly `built` (a list of chips), or null = unreadable. */
const chipsOfBuild = (built) => ({ chipsOf: async () => built, runsOn: (code, chip) => (code && Number.isFinite(chip) ? code.includes(chip) : null) });
const readLog = (file) => { try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } };
/** Makes a model file of `mb` megabytes (a real file: the update measures it) and registers it. */
function addModel(env, id, mb, extra = {}) {
  const file = path.join(env.dir, `${id}.gguf`); fs.writeFileSync(file, Buffer.alloc(mb * 1024 * 1024));
  env.lm.models.upsert({ id, engine: 'llama.cpp', path: file, ctx: 4096, extraArgs: '--no-warmup', ...extra });
  return file;
}
/** Asks for the update with two cards, confirms, and runs the script's own function in this process: { t, spec, logs, run(opts) -> promise }. */
async function inProcess(env, { over = {}, cards = cardsOf(CARD_A, CARD_B) } = {}) {
  const t = makeTool(env, { gpuCards: cards, buildChips: async () => [86, 120], ...over });
  await call(t, {});
  const spec = specOf(t); const logs = [];
  return { t, spec, logs, run: (o = {}) => engine.runUpdate(spec, { log: (l) => logs.push(l), gpuCards: cards, ...o }) };
}

test('the build gets the chips of every card: the build part is asked with them, the card says in one phrase which cards the build is for; one chip says nothing more', async () => {
  const env = newEnv(); const asked = [];
  const part = (dest, o) => { asked.push(o); return buildPart('derive')(dest); };
  const t2 = makeTool(env, { gpuCards: cardsOf(CARD_A, CARD_B), buildChips: async () => [86, 120], buildPart: part });
  const r2 = await call(t2, {}, { answer: 'Cancel' });
  assert.ok(asked.length >= 1 && asked.every((o) => JSON.stringify(o) === '{"chips":[86,120]}'), JSON.stringify(asked));
  assert.equal(row(r2.cards[0], 'Built for'), 'RTX 5090 and RTX 3090 (chips 86 and 120)');
  assert.match(row(r2.cards[0], 'What happens'), /on every graphics card/);
  assert.ok(r2.cards[0].change.details.length <= 10);
  asked.length = 0;
  const t1 = makeTool(env, { gpuCards: cardsOf(CARD_A), buildChips: async () => [120], buildPart: part });
  const r1 = await call(t1, {}, { answer: 'Cancel' });
  assert.ok(asked.every((o) => JSON.stringify(o) === '{"chips":[120]}'));
  assert.equal(row(r1.cards[0], 'Built for'), undefined, 'one chip: the card is as it was');
  assert.deepEqual(r1.cards[0].change.details.map((d) => d.label), ['Running build', 'Newest release', 'Builds into', 'Disk space', 'Expected build time', 'What happens']);
  // the chips cannot be read: an empty list, the card as it was
  const t0 = makeTool(env, { buildChips: async () => { throw new Error('no'); }, buildPart: part });
  assert.equal(row((await call(t0, {}, { answer: 'Cancel' })).cards[0], 'Built for'), undefined);
});

test('the same release, a missing card: offered as a rebuild into llama.cpp-<tag>-r2 (then -r3), with the words; otherwise still "already the newest"', async () => {
  const env = newEnv({ old: 12000 });
  const over = { gpuCards: cardsOf(CARD_A, CARD_B), buildChips: async () => [86, 120] };
  // all cards covered, or the code unreadable: as today
  for (const built of [[86, 120], [86, 120, 75], null]) {
    const t = makeTool(env, { ...over, gpuChips: chipsOfBuild(built) });
    const r = await call(t, {});
    assert.match(r.out, /^The local engine is already the newest release \(b12000\)\. Nothing to do\.$/, String(built)); assert.equal(r.cards.length, 0);
  }
  // no card listed: as today
  assert.match((await call(makeTool(env, { gpuCards: NO_CARDS, gpuChips: chipsOfBuild([120]) }), {})).out, /already the newest/);
  // the build holds code for the 5090 only
  const t = makeTool(env, { ...over, gpuChips: chipsOfBuild([120]) });
  const r = await call(t, {});
  assert.equal(r.cards.length, 1);
  const c = r.cards[0];
  assert.equal(c.question, 'Build the local engine b12000 again for every graphics card?');
  const dest = path.join(env.root, 'llama.cpp-b12000-r2');
  assert.equal(row(c, 'Builds into'), dest);
  assert.equal(row(c, 'Why again'), 'The installed build is already the newest release, but it was not built for RTX 3090; this builds it again for every graphics card in this computer.');
  assert.ok(c.change.meaning.startsWith('The installed build is already the newest release, but it was not built for RTX 3090;') && c.change.meaning.length <= 300);
  assert.equal(row(c, 'Built for'), 'RTX 5090 and RTX 3090 (chips 86 and 120)');
  assert.match(r.out, /^Started the engine rebuild of b12000 \(job job1\)\. It builds in .*llama\.cpp-b12000-r2,/);
  const spec = specOf(t);
  assert.equal(spec.dir, dest); assert.equal(spec.tag, 'b12000'); assert.equal(spec.rebuild, true); assert.equal(spec.inUse, env.oldBin);
  // the script builds it there (the stand-in nvidia-smi lists no card), the manifest holds the folder as a rebuild of b12000
  const run = await runScript(specFileOf(t));
  assert.equal(run.status, 0, run.stdout);
  assert.match(run.stdout, /No NVIDIA graphics card was listed/);
  assert.ok(fs.existsSync(path.join(dest, 'build', 'bin', 'llama-server')));
  assert.equal(fs.existsSync(path.join(env.root, 'llama.cpp-b12000')), false, 'the plain folder is not used');
  const mf = engine.readManifest(env.data);
  assert.deepEqual(mf.map((x) => [path.basename(x.dir), x.tag, x.number, x.rev]), [['llama.cpp-b12000-r2', 'b12000', 12000, 2]]);
  // a build of this hub in -r2 (it is in the manifest, not in use) is replaced, and the card says so: this one is complete but the stand-in
  // chips say it still lacks the 3090's chip, so it is replaced for that; an unfinished one (no program in it) says "unfinished"
  fs.unlinkSync(engine.pendingFileOf(env.data, 'job1'));   // the job of the first ask is over
  const t2 = makeTool(env, { ...over, gpuChips: chipsOfBuild([120]) });
  const r2 = await call(t2, {}, { answer: 'Cancel' });
  assert.equal(row(r2.cards[0], 'Builds into'), `${dest} (replaces the earlier build in it, which was not built for every graphics card)`);
  fs.rmSync(path.join(dest, 'build'), { recursive: true, force: true });
  const r2b = await call(makeTool(env, { ...over, gpuChips: chipsOfBuild([120]) }), {}, { answer: 'Cancel' });
  assert.equal(row(r2b.cards[0], 'Builds into'), `${dest} (replaces the unfinished build of an earlier try)`);
  // the first folder name that is free: -r2 is taken by something that is not ours, so -r3
  const env3 = newEnv({ old: 12000 });
  fs.mkdirSync(path.join(env3.root, 'llama.cpp-b12000-r2'), { recursive: true });
  const t3 = makeTool(env3, { ...over, gpuChips: chipsOfBuild([120]) });
  const r3 = await call(t3, {}, { answer: 'Cancel' });
  assert.equal(row(r3.cards[0], 'Builds into'), path.join(env3.root, 'llama.cpp-b12000-r3'));
});

test('folder names: exactly llama.cpp-bNNNNN and llama.cpp-bNNNNN-rN; every other name is refused by the manifest, the script and the cleanup', async () => {
  const ok = ['llama.cpp-b1', 'llama.cpp-b12000', 'llama.cpp-b12000-r2', 'llama.cpp-b12000-r9', 'llama.cpp-b12000-r10', 'llama.cpp-b12000-r999'];
  const bad = ['llama.cpp-b12000-r1', 'llama.cpp-b12000-r0', 'llama.cpp-b12000-r02', 'llama.cpp-b12000-r', 'llama.cpp-b12000-rx', 'llama.cpp-b12000-r2x', 'llama.cpp-b12000-r1000',
    'llama.cpp-b12000-r2-r3', 'llama.cpp-b12000-', 'llama.cpp-b12000.bak', 'llama.cpp-b12000_r2', 'llama.cpp-b12000-R2', 'llama.cpp-b12000-r-2', 'llama.cpp-b123456789', 'llama.cpp-b', 'llama.cpp-12000', 'llama.cpp', 'xllama.cpp-b12000', 'llama.cpp-b12000\n', ' llama.cpp-b12000', 'llama.cpp-b12000-r2\n'];
  for (const n of ok) assert.ok(engine.FOLDER_RE.test(n), n);
  for (const n of bad) { assert.equal(engine.FOLDER_RE.test(n), false, JSON.stringify(n)); assert.equal(engine.folderInfo(n), null, JSON.stringify(n)); }
  assert.deepEqual(engine.folderInfo('llama.cpp-b12000-r3'), { tag: 'b12000', number: 12000, rev: 3 });
  assert.deepEqual(engine.folderInfo('llama.cpp-b12000'), { tag: 'b12000', number: 12000, rev: 1 });
  // the manifest: a file holding good and bad entries gives back only the good ones; addToManifest refuses a bad name
  const dd = fresh('mf'); const root = path.join(dd, 'local-models');
  fs.mkdirSync(path.join(dd, 'engine-update'), { recursive: true });
  fs.writeFileSync(path.join(dd, 'engine-update', 'manifest.json'), JSON.stringify({ version: 1, items: [...ok, ...bad].map((n) => ({ dir: path.join(root, n), at: 1 })).concat([{ dir: 'llama.cpp-b12000-r2' }, { dir: path.join(root, 'sub', 'x', 'llama.cpp-b12000-r1') }]) }));
  assert.deepEqual(engine.readManifest(dd).map((x) => path.basename(x.dir)), ok);
  assert.throws(() => engine.addToManifest(dd, path.join(root, 'llama.cpp-b12000-r1')), /llama\.cpp-<tag>/);
  assert.throws(() => engine.addToManifest(dd, path.join(root, 'llama.cpp-b12000.bak')), /llama\.cpp-<tag>/);
  engine.addToManifest(dd, path.join(root, 'llama.cpp-b12001-r4'));
  assert.ok(engine.readManifest(dd).some((x) => path.basename(x.dir) === 'llama.cpp-b12001-r4'));
  // unfinishedBuild: a bad name is never one, the folder in use never
  for (const n of ['llama.cpp-b12000-r1', 'llama.cpp-b12000.bak']) { fs.mkdirSync(path.join(root, n), { recursive: true }); assert.equal(engine.unfinishedBuild(dd, path.join(root, n)), false, n); }
  fs.mkdirSync(path.join(root, 'llama.cpp-b12000-r2'), { recursive: true });
  assert.equal(engine.unfinishedBuild(dd, path.join(root, 'llama.cpp-b12000-r2')), true);
  assert.equal(engine.unfinishedBuild(dd, path.join(root, 'llama.cpp-b12000-r2'), { inUse: path.join(root, 'llama.cpp-b12000-r2', 'build', 'bin', 'llama-server') }), false, 'the build in use is never unfinished');
  // the script: a folder name of another tag, of -r1, of an extra part, outside the local-models folder
  const env = newEnv({ old: 12000 });
  const t = makeTool(env, { gpuCards: cardsOf(CARD_A, CARD_B), buildChips: async () => [86, 120], gpuChips: chipsOfBuild([120]) });
  await call(t, {});
  const spec = specOf(t);
  for (const name of ['llama.cpp-b12001-r2', 'llama.cpp-b12000-r1', 'llama.cpp-b12000-r2-x', 'llama.cpp-b12000-r1000', 'llama.cpp-b12000.bak']) {
    await assert.rejects(engine.runUpdate({ ...spec, dir: path.join(env.root, name) }, { log() {}, gpuCards: NO_CARDS }), /not llama\.cpp-<tag>/, name);
    assert.equal(fs.existsSync(path.join(env.root, name)), false);
  }
  await assert.rejects(engine.runUpdate({ ...spec, dir: path.join(env.root, 'sub', 'llama.cpp-b12000-r2') }, { log() {}, gpuCards: NO_CARDS }), /not llama\.cpp-<tag>/);
  await assert.rejects(engine.runUpdate({ ...spec, dir: path.join(env.root, 'llama.cpp-b12000-r2'), inUse: path.join(env.root, 'llama.cpp-b12000-r2', 'build', 'bin', 'llama-server') }, { log() {}, gpuCards: NO_CARDS }), /engine in use/);
});

test('cleanup: a rebuild of the same release is newer than its first build; the one in use and the previous build stay, an older release goes, nothing unlisted is touched', () => {
  const dd = fresh('cl'); const root = path.join(dd, 'local-models'); fs.mkdirSync(root, { recursive: true });
  const mk = (n) => { const d = path.join(root, n); fs.mkdirSync(path.join(d, 'build', 'bin'), { recursive: true }); fs.writeFileSync(path.join(d, 'build', 'bin', 'llama-server'), ''); engine.addToManifest(dd, d); return d; };
  const old = mk('llama.cpp-b11000'), first = mk('llama.cpp-b12000'), r2 = mk('llama.cpp-b12000-r2'), r3 = mk('llama.cpp-b12000-r3');
  const stray = path.join(root, 'llama.cpp-b12000-r1'); fs.mkdirSync(stray);   // not a build folder name: not in the manifest, never touched
  const bin = (d) => path.join(d, 'build', 'bin', 'llama-server');
  const lm = { files: { dir: root }, state: () => ({ llamaServer: bin(r3) }) };
  // r3 is new, r2 was running: the first build and the old release go; r2 (previous) and r3 stay
  const gone = engine.cleanupOld({ dataDir: dd, lm, newDir: r3, previousBin: bin(r2) });
  assert.deepEqual(gone.sort(), [old, first].sort());
  assert.ok(fs.existsSync(r2) && fs.existsSync(r3) && fs.existsSync(stray));
  assert.deepEqual(engine.readManifest(dd).map((x) => path.basename(x.dir)).sort(), ['llama.cpp-b12000-r2', 'llama.cpp-b12000-r3']);
  // the folder in use is never removed, even when it is not the previous one
  const dd2 = fresh('cl2'); const root2 = path.join(dd2, 'local-models'); fs.mkdirSync(root2, { recursive: true });
  const mk2 = (n) => { const d = path.join(root2, n); fs.mkdirSync(path.join(d, 'build', 'bin'), { recursive: true }); engine.addToManifest(dd2, d); return d; };
  const a = mk2('llama.cpp-b12000'), b = mk2('llama.cpp-b12001'), c = mk2('llama.cpp-b12001-r2');
  const lm2 = { files: { dir: root2 }, state: () => ({ llamaServer: bin(a) }) };
  assert.deepEqual(engine.cleanupOld({ dataDir: dd2, lm: lm2, newDir: c, previousBin: bin(b) }), [], 'b12000 is in use: kept');
  assert.ok(fs.existsSync(a));
  assert.equal(engine.summaryOf(bin(c)), 'build b12001-r2');
});

// ── a command entry that starts its llama-server from an old build keeps that folder ────────────────────────────────────────────────────────
/** A cleanup set-up: b11000 and b11500 are old, b12000 was running, b12001 is new; models is what the stand-in state lists (changeable through the returned object). */
function cleanupSet(models) {
  const dd = fresh('cu'); const root = path.join(dd, 'local-models'); fs.mkdirSync(root, { recursive: true });
  const mk = (n) => { const d = path.join(root, n); fs.mkdirSync(path.join(d, 'build', 'bin'), { recursive: true }); fs.writeFileSync(path.join(d, 'build', 'bin', 'llama-server'), ''); engine.addToManifest(dd, d); return d; };
  const o = { dd, root, a: mk('llama.cpp-b11000'), b: mk('llama.cpp-b11500'), prev: mk('llama.cpp-b12000'), cur: mk('llama.cpp-b12001'), models, logs: [] };
  const bin = (d) => path.join(d, 'build', 'bin', 'llama-server');
  const lm = { files: { dir: root }, state: () => ({ llamaServer: bin(o.cur), models: o.models }) };
  o.run = () => engine.cleanupOld({ dataDir: dd, lm, newDir: o.cur, previousBin: bin(o.prev), log: (l) => o.logs.push(l) });
  o.names = () => engine.readManifest(dd).map((x) => path.basename(x.dir)).sort();
  return o;
}
const cmdOf = (dir) => `${path.join(dir, 'build', 'bin', 'llama-server')} --port \${PORT} -m /m/x.gguf`;

test('cleanup: an old build a command entry starts from is kept on disk and in the manifest (a switched-off entry too); another old build goes; once no entry names it, the next cleanup removes it', () => {
  const o = cleanupSet([]);
  o.models = [{ id: 'mine', engine: 'command', cmd: cmdOf(o.a), enabled: false }];
  const gone = o.run();
  assert.deepEqual(gone, [o.b], 'only the other old build goes');
  assert.ok(fs.existsSync(o.a) && !fs.existsSync(o.b));
  assert.deepEqual(o.names(), ['llama.cpp-b11000', 'llama.cpp-b12000', 'llama.cpp-b12001'], 'still in the manifest');
  assert.ok(o.logs.some((l) => l.includes(o.a) && l.includes('mine')), o.logs.join('\n'));
  // the entry names something else now: the kept folder goes and leaves the manifest
  o.models = [{ id: 'mine', engine: 'command', cmd: cmdOf(o.cur) }];
  assert.deepEqual(o.run(), [o.a]);
  assert.equal(fs.existsSync(o.a), false);
  assert.deepEqual(o.names(), ['llama.cpp-b12000', 'llama.cpp-b12001']);
  // unreadable entries: nothing is deleted
  const p = cleanupSet([]);
  const lm2 = { files: { dir: p.root }, state: () => { throw new Error('unreadable'); } };
  assert.deepEqual(engine.cleanupOld({ dataDir: p.dd, lm: lm2, newDir: p.cur, previousBin: path.join(p.prev, 'build', 'bin', 'llama-server') }), []);
  assert.ok(fs.existsSync(p.a) && fs.existsSync(p.b));
});

test('cleanup: llama.cpp-b12000-r2 is another folder than llama.cpp-b12000, both ways; every occurrence in the text counts', () => {
  const dd = fresh('cr'); const root = path.join(dd, 'local-models'); fs.mkdirSync(root, { recursive: true });
  const mk = (n) => { const d = path.join(root, n); fs.mkdirSync(path.join(d, 'build', 'bin'), { recursive: true }); engine.addToManifest(dd, d); return d; };
  const plain = mk('llama.cpp-b12000'), r2 = mk('llama.cpp-b12000-r2'), cur = mk('llama.cpp-b12002');
  const run = (models, newDir, prev) => engine.cleanupOld({ dataDir: dd, lm: { files: { dir: root }, state: () => ({ llamaServer: '', models }) }, newDir, previousBin: path.join(prev, 'build', 'bin', 'llama-server') });
  const cmd = (...ds) => `${ds.map((d) => `${d}/build/bin/llama-server`).join(' ; ')} --port \${PORT}`;
  // an entry naming the -r2 folder does not keep the plain one (the plain one is older: it goes)
  assert.equal(engine.entryUsing({ state: () => ({ models: [{ id: 'x', engine: 'command', cmd: cmd(r2) }] }) }, plain), null);
  assert.equal(engine.entryUsing({ state: () => ({ models: [{ id: 'x', engine: 'command', cmd: cmd(plain) }] }) }, r2), null);
  // naming the -r2 folder first and the plain one later keeps the plain one
  assert.equal(engine.entryUsing({ state: () => ({ models: [{ id: 'x', engine: 'command', cmd: cmd(r2, plain) }] }) }, plain), 'x');
  assert.deepEqual(run([{ id: 'x', engine: 'command', cmd: cmd(r2, plain) }], cur, cur), [], 'both are named: both stay');
  assert.ok(fs.existsSync(plain) && fs.existsSync(r2));
  assert.deepEqual(run([{ id: 'x', engine: 'command', cmd: cmd(r2) }], cur, cur), [plain], 'only -r2 is named: the plain build goes');
});

test('entryUsing: an env line, a quoted path, a path at the end of the text; an entry of another engine does not count; no models list is none', () => {
  const dir = '/x/llama.cpp-b12987';
  const of = (...models) => engine.entryUsing({ state: () => ({ models }) }, dir);
  assert.equal(of({ id: 'e', engine: 'command', cmd: 'serve --port ${PORT}', env: ['A=1', `LD_LIBRARY_PATH=${dir}/build/bin`] }), 'e');
  assert.equal(of({ id: 'q', engine: 'command', cmd: `cd '${dir}' && ./build/bin/llama-server --port \${PORT}` }), 'q');
  assert.equal(of({ id: 'z', engine: 'command', cmd: `serve --port \${PORT} --dir ${dir}` }), 'z');
  assert.equal(of({ id: 'r', engine: 'command', cmd: `${dir}-r2/build/bin/llama-server --port \${PORT}` }), null);
  assert.equal(of({ id: 'd', engine: 'command', cmd: `${dir}.bak/llama-server --port \${PORT}` }), null);
  assert.equal(of({ id: 'l', engine: 'llama.cpp', cmd: `${dir}/build/bin/llama-server`, env: [`LD_LIBRARY_PATH=${dir}/build/bin`] }), null, 'only a command entry');
  assert.equal(of({ id: 'first', engine: 'command', cmd: `${dir}/a ${'${PORT}'}` }, { id: 'second', engine: 'command', cmd: `${dir}/b ${'${PORT}'}` }), 'first');
  assert.equal(engine.entryUsing({ state: () => ({}) }, dir), null, 'no models list');
  assert.equal(of(), null);
});

test('a real registry: a command entry with the folder in its command (and one in an env line) keeps that build through a cleanup; the field names are the real ones', () => {
  const env = newEnv({ old: 12000, models: [] });
  const mk = (n) => { const d = path.join(env.root, n); fs.mkdirSync(path.join(d, 'build', 'bin'), { recursive: true }); fs.writeFileSync(path.join(d, 'build', 'bin', 'llama-server'), ''); engine.addToManifest(env.data, d); return d; };
  const a = mk('llama.cpp-b11000'), b = mk('llama.cpp-b11500'), prev = mk('llama.cpp-b12000'), cur = mk('llama.cpp-b12001');
  env.lm.models.upsert({ id: 'cmdmodel', engine: 'command', cmd: `${a}/build/bin/llama-server --port \${PORT} -m /models/x.gguf`, enabled: false });
  assert.equal(engine.entryUsing(env.lm, a), 'cmdmodel');
  assert.equal(engine.entryUsing(env.lm, b), null);
  assert.deepEqual(engine.cleanupOld({ dataDir: env.data, lm: env.lm, newDir: cur, previousBin: path.join(prev, 'build', 'bin', 'llama-server') }), [b]);
  assert.ok(fs.existsSync(a));
  // the same through an env line of a command entry
  env.lm.models.upsert({ id: 'cmdmodel', engine: 'command', cmd: 'serve --port ${PORT}', env: [`LD_LIBRARY_PATH=${a}/build/bin`] });
  assert.equal(engine.entryUsing(env.lm, a), 'cmdmodel');
  assert.deepEqual(engine.cleanupOld({ dataDir: env.data, lm: env.lm, newDir: cur, previousBin: path.join(prev, 'build', 'bin', 'llama-server') }), []);
  assert.ok(fs.existsSync(a));
});

test('a build folder a command entry starts from is not replaced: refused by the tool before any card, and by the script with the folder still there', async () => {
  const env = newEnv();
  const dest = path.join(env.root, 'llama.cpp-b12000');
  fs.mkdirSync(dest, { recursive: true }); engine.addToManifest(env.data, dest);   // an unfinished build of an earlier try (no program in it)
  // no entry names it: the card says it is replaced, and the job starts
  const t = makeTool(env);
  const ok = await call(t, {}, { answer: 'Cancel' });
  assert.equal(row(ok.cards[0], 'Builds into'), `${dest} (replaces the unfinished build of an earlier try)`);
  // an entry names it: refused before any card and any job
  env.lm.models.upsert({ id: 'cmdmodel', engine: 'command', cmd: `cd '${dest}' && ./build/bin/llama-server --port \${PORT}` });
  const t2 = makeTool(env);
  const r = await call(t2, {});
  assert.equal(r.cards.length, 0); assert.equal(t2.jobs.length, 0);
  assert.match(r.out, new RegExp(`the folder ${dest.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} would be built again, but the local model cmdmodel uses it\\. Change that model's command first, then ask again\\.`));
  // the script: a spec that asks for the replace (made before the entry was written) is stopped, the folder stays
  env.lm.models.remove('cmdmodel');
  const t3 = makeTool(env);
  await call(t3, {});
  const specFile = specFileOf(t3);
  env.lm.models.upsert({ id: 'cmdmodel', engine: 'command', cmd: `${dest}/build/bin/llama-server --port \${PORT}` });
  const run = await runScript(specFile);
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stdout, /is used by the local model cmdmodel: it is not removed\. Change that model's command first\./);
  assert.ok(fs.existsSync(dest), 'the folder is still there');
});

test('the new build must hold code for every listed card: a build without the second chip throws, names the card, runs no test and switches nothing', async () => {
  const env = newEnv({ models: [] });
  addModel(env, 'good', 5);
  const smoked = [];
  const p = await inProcess(env);
  await assert.rejects(p.run({ gpuChips: chipsOfBuild([120]), smoke: async (o) => { smoked.push(o); } }), (e) => { assert.equal(e.message, 'the new engine was not built for RTX 3090. Nothing was switched'); return true; });
  assert.equal(smoked.length, 0, 'no model was run');
  assert.equal(engine.readReady(env.data), null); assert.equal(env.lm.state().llamaServer, env.oldBin); assert.equal(engineEntries(env).length, 0);
  // the script prints it and exits non-zero (the job fails: no ready record, no switch)
  assert.ok(!p.logs.some((l) => /Done: the engine/.test(l)));
  // both chips present: it goes on; a chip that cannot be read, or no code found: logged, not refused
  const env2 = newEnv({ models: [] }); addModel(env2, 'good', 5);
  const ok = await inProcess(env2, {}); const smoked2 = [];
  await ok.run({ gpuChips: chipsOfBuild([86, 120]), smoke: async (o) => { smoked2.push(o.m.id + (o.card ? `@${o.card.label}` : '')); } });
  assert.ok(ok.logs.some((l) => /holds code for RTX 3090/.test(l)));
  assert.deepEqual(smoked2, ['good', 'good@RTX 5090', 'good@RTX 3090']);
  const unread = await inProcess(newEnv({ models: [] }), {}); const smoked3 = [];
  await unread.run({ gpuChips: chipsOfBuild(null), smoke: async (o) => { smoked3.push(o); } });
  assert.ok(unread.logs.some((l) => /code of the new engine could not be read for RTX 5090/.test(l)) && unread.logs.some((l) => /could not be read for RTX 3090/.test(l)));
  // no card, a failed listing: said in the log, the update goes on as today
  const none = await inProcess(newEnv({ models: [] }), { cards: NO_CARDS });
  await none.run({ gpuCards: NO_CARDS, gpuChips: chipsOfBuild([]), smoke: async () => {} });
  assert.ok(none.logs.some((l) => /No NVIDIA graphics card was listed/.test(l)));
  const failed = await inProcess(newEnv({ models: [] }), { cards: NO_CARDS });
  await failed.run({ gpuCards: { list: async () => ({ ok: false, cards: [] }) }, gpuChips: chipsOfBuild([]), smoke: async () => {} });
  assert.ok(failed.logs.some((l) => /could not be listed/.test(l)) && failed.logs.some((l) => /No NVIDIA graphics card was listed/.test(l)));
});

test('a run on each card: the smallest enabled model file, its path only, -ngl 99 -c 512, CUDA_VISIBLE_DEVICES=<uuid> and the device order, one request of one token; a card without room is skipped with its words', async () => {
  const env = newEnv({ models: [] });
  addModel(env, 'big', 40);
  addModel(env, 'small', 10, { mmproj: '/x/mmproj.gguf', draft: '/x/draft.gguf', env: ['FOO=bar', 'CUDA_VISIBLE_DEVICES=7', 'CUDA_DEVICE_ORDER=FASTEST_FIRST'] });
  env.lm.models.upsert({ id: 'tiny-off', engine: 'llama.cpp', path: path.join(env.dir, 'big.gguf'), enabled: false });
  const need = Math.ceil(10 * 1.2 + 1536);   // 1548 MB
  const roomy = { ...CARD_A, freeMb: need + 5 }, tight = { ...CARD_B, freeMb: need - 1 };
  const p = await inProcess(env, { cards: cardsOf(roomy, tight) });
  await p.run({ gpuChips: chipsOfBuild([86, 120]) });
  const dir = path.join(env.root, 'llama.cpp-b12000', 'build', 'bin');
  const args = readLog(path.join(dir, 'args.log'));
  assert.equal(args.length, 3, 'two models without a card, then one run on the card with room');
  assert.match(args[2], new RegExp(`^-m ${path.join(env.dir, 'small.gguf').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} -ngl 99 --jinja -fa on -c 512 -ngl 99 -c 512 --port \\d+ --host 127\\.0\\.0\\.1$`), args[2]);
  assert.doesNotMatch(args[2], /mmproj|-md|no-warmup/, 'no projector, draft or extra arguments');
  const envLines = readLog(path.join(dir, 'env.log'));
  assert.equal(envLines.length, 3, 'every run is logged: the two runs without a card (an empty CUDA_VISIBLE_DEVICES) and the run on the card');
  assert.match(envLines[0], /^CVD= \| CDO=undefined \| FOO=undefined \|/, 'the first no-card run sees no card');
  assert.match(envLines[1], /^CVD= \| CDO=FASTEST_FIRST \| FOO=bar \|/, 'the entry\'s CUDA_VISIBLE_DEVICES=7 does not reach a run without a card; its other env lines are kept');
  const runLine = envLines[2];
  assert.match(runLine, new RegExp(`^CVD=${roomy.uuid} \\| CDO=PCI_BUS_ID \\| FOO=bar \\|`), 'the entry\'s other env lines are kept, its CUDA_VISIBLE_DEVICES one is not');
  assert.equal(envLines.filter((l) => l.includes(roomy.uuid)).length, 1);
  assert.equal(readLog(path.join(dir, 'req.log')).length, 1);
  assert.deepEqual(JSON.parse(readLog(path.join(dir, 'req.log'))[0]).n_predict, 1);
  assert.ok(p.logs.includes(`no room on RTX 3090 for a test run; its chip is in the build`));
  assert.ok(!p.logs.some((l) => /no room on RTX 5090/.test(l)));
  // exactly at the line: room (freeMb = 1.2 x file + 1536 MB); a card that does not report its free memory has no room either
  const eenv = newEnv({ models: [] }); addModel(eenv, 'one', 10);
  const edge = await inProcess(eenv, { cards: cardsOf({ ...CARD_A, freeMb: need }, { ...CARD_B, freeMb: null }) });
  await edge.run({ gpuChips: chipsOfBuild([86, 120]) });
  assert.ok(edge.logs.some((l) => /^Card test: one on RTX 5090/.test(l)));
  assert.ok(edge.logs.includes('no room on RTX 3090 for a test run; its chip is in the build'));
});

test('a run on a card that crashes, loads but cannot compute, or never answers its request: the update throws naming the card and the model, and nothing is switched', async () => {
  for (const [name, expect] of [['crashcard', /the test run on RTX 5090 failed with the model crashcard: the new llama-server stopped \(exit code 139\)\..*no kernel image/s], ['nokernel', /the test run on RTX 5090 failed with the model nokernel: the request of one token was answered HTTP 500\./], ['slowcard', /the test run on RTX 5090 failed with the model slowcard: the request of one token got no answer/]]) {
    const env = newEnv({ models: [] }); addModel(env, name, 5);
    const p = await inProcess(env, { cards: cardsOf(CARD_A) });
    p.spec.requestMs = 700;
    await assert.rejects(p.run({ gpuChips: chipsOfBuild([120]) }), (e) => { assert.match(e.message, expect); assert.match(e.message, /Nothing was switched$/); return true; }, name);
    assert.equal(engine.readReady(env.data), null); assert.equal(env.lm.state().llamaServer, env.oldBin);
    assert.ok(p.logs.some((l) => /Smoke test 1 of 1/.test(l)), 'the test without a card passed first');
  }
});

test('a run without a card gets an empty CUDA_VISIBLE_DEVICES, whatever the entry\'s env says; its other env lines are kept', async () => {
  const env = newEnv({ models: [] });
  addModel(env, 'withline', 5, { env: ['FOO=bar', 'CUDA_VISIBLE_DEVICES=7'] });
  addModel(env, 'noline', 5);
  const p = await inProcess(env, { cards: NO_CARDS });
  await p.run({ gpuCards: NO_CARDS, gpuChips: chipsOfBuild([]) });
  const lines = readLog(path.join(env.root, 'llama.cpp-b12000', 'build', 'bin', 'env.log'));
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.match(lines[0], /^CVD= \| CDO=undefined \| FOO=bar \|/, 'the entry\'s own CUDA_VISIBLE_DEVICES=7 is overridden, FOO stays');
  assert.match(lines[1], /^CVD= \| CDO=undefined \| FOO=undefined \|/, 'an entry without such a line gets the empty value too');
});

test('a failed smoke test: a long crash trace keeps the early error line and the last lines, bounded, no line twice; without an early error the text is as before', async () => {
  const env = newEnv({ models: [] }); addModel(env, 'longtrace', 5);
  const p = await inProcess(env, { cards: NO_CARDS });
  await assert.rejects(p.run({ gpuCards: NO_CARDS, gpuChips: chipsOfBuild([]) }), (e) => {
    assert.match(e.message, /^the smoke test failed for the model longtrace: the new llama-server stopped \(exit code 134\)\./);
    assert.match(e.message, /\nFirst error lines of its output:\nggml_backend_cuda_buffer_type_alloc_buffer: failed to allocate: out of memory\nLast lines of its output:\n/);
    assert.match(e.message, /frame_80\+0x10\) \[0x7f00\]\nNothing was switched$/, 'the last lines are there');
    const ls = e.message.split('\n');
    assert.ok(ls.length <= 30, `bounded: ${ls.length} lines`);
    assert.equal(new Set(ls).size, ls.length, 'no line twice');
    assert.equal(e.message.split('out of memory').length - 1, 1, 'the error line is shown once');
    return true;
  });
  // no early error: exactly today's text
  const env2 = newEnv({ models: [] }); addModel(env2, 'stuck', 5);
  const p2 = await inProcess(env2, { cards: NO_CARDS }); p2.spec.healthMs = 400; p2.spec.pollMs = 50;
  await assert.rejects(p2.run({ gpuCards: NO_CARDS, gpuChips: chipsOfBuild([]) }), (e) => {
    assert.doesNotMatch(e.message, /First error lines/);
    assert.match(e.message, /^the smoke test failed for the model stuck: \/health did not answer ok within \d+ seconds\.\nLast lines of its output:\nfake llama-server loading .*stuck\.gguf\nNothing was switched$/);
    return true;
  });
  // a crash on a card: its one error line is among the last lines, so it is not shown twice
  const env3 = newEnv({ models: [] }); addModel(env3, 'crashcard', 5);
  const p3 = await inProcess(env3, { cards: cardsOf(CARD_A) });
  await assert.rejects(p3.run({ gpuChips: chipsOfBuild([120]) }), (e) => { assert.doesNotMatch(e.message, /First error lines/); assert.equal(e.message.split('no kernel image').length - 1, 1); return true; });
});

test('the script as a process: no card (the stand-in nvidia-smi fails) is said in the log and the update goes on as before', async () => {
  const env = newEnv({ models: ['good'] });
  const t = makeTool(env); await call(t, {});
  const r = await runScript(specFileOf(t));
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /No NVIDIA graphics card was listed: no card is checked or tested/);
  assert.match(r.stdout, /Done: the engine b12000 is built and tested/);
});

// ── a build whose test failed stays complete in its folder: the next engine_update tests it again instead of switching to it untested ────────────
const manifestFileOf = (env) => path.join(engine.stateDirOf(env.data), 'manifest.json');
/** Rewrites the manifest by hand (fn gets each item): the manifest of an older hub has no `tested`. */
function editManifest(env, fn) { const m = JSON.parse(fs.readFileSync(manifestFileOf(env), 'utf8')); m.items.forEach(fn); fs.writeFileSync(manifestFileOf(env), JSON.stringify(m)); }
const FINE_MODEL = { id: 'stuck', engine: 'llama.cpp', path: '/models/fine.gguf', ctx: 4096, extraArgs: '--no-warmup' };   // the "stuck" model, now one that answers
const failedOf = (env, id = 'job1') => engine.jobFinished(jobRec(id, { status: 'failed', exitCode: 1 }), { dataDir: env.data, lm: env.lm, journal: env.journal });
const undo = (env) => { const r = env.journal.restoreFor(engineEntries(env)[0].id, { user: 'owner-1', isAdmin: true, isAdminSession: true }); env.lm = lmMod.createLocalModels({ dataDir: env.data }); return r; };

test('a failed test leaves the complete build: the next ask is a retest card (no disk space), the script only tests it (no fetch, no build, same file), a pass marks it tested and the switch follows', async () => {
  const env = newEnv({ models: ['good', 'stuck'] });
  const dest = path.join(env.root, 'llama.cpp-b12000'); const bin = newBinOf(env);
  const t = makeTool(env, { healthMs: 1200 });
  await call(t, {});
  const r1 = await runScript(specFileOf(t));
  assert.notEqual(r1.status, 0); assert.match(r1.stdout, /the smoke test failed for the model stuck/); assert.doesNotMatch(r1.stdout, /To build it again/, 'a first build says nothing about building again');
  failedOf(env);
  assert.ok(fs.existsSync(bin), 'the failed test leaves the complete build');
  assert.equal(engine.readManifest(env.data)[0].tested, undefined);
  const before = fs.statSync(bin);
  // the second ask: the retest card
  const t2 = makeTool(env, { healthMs: 1200 });
  const r2 = await call(t2, {});
  const c = r2.cards[0];
  assert.equal(c.question, 'Test the local engine b12000 again and update to it?');
  assert.deepEqual(c.change.details.map((d) => d.label), ['Running build', 'Newest release', 'Already built in', 'Expected test time', 'What happens']);
  assert.equal(row(c, 'Already built in'), dest); assert.equal(row(c, 'Expected test time'), 'a few minutes');
  const what = 'This engine was built earlier but has not passed its tests. It is not built again, only tested, with every enabled llama.cpp model. It is switched on only if it passes; Undo switches back.';
  assert.equal(row(c, 'What happens'), what); assert.doesNotMatch(row(c, 'What happens'), /already built and tested/);
  assert.equal(c.change.meaning, `${what} Nothing changes until you confirm.`); assert.ok(c.change.meaning.length <= 300);
  assert.equal(t2.jobs.length, 1); assert.equal(t2.jobs[0].name, 'test local engine b12000');
  const spec = specOf(t2); assert.equal(spec.retest, true); assert.equal(spec.replace, undefined); assert.equal(spec.dir, dest); assert.equal(spec.expectMs, 5 * 60000);
  assert.match(r2.out, /^Started testing the engine b12000 \(job job1\)\. It is not built again: it is tested in .*llama\.cpp-b12000, a few minutes, and runs in the background/);
  assert.match(r2.out, /switched on only if it passes, and when no local model is busy/);
  assert.equal(env.lm.state().llamaServer, env.oldBin, 'the running engine is not touched');
  assert.equal(engine.expectedTime([{ name: 'test local engine b12000', status: 'finished', startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:03:00Z' }], false).text, 'about 10 to 20 minutes', 'a retest is not a build time');
  // the model still fails: non-zero, the way to build it again, nothing switched, not marked
  const r3 = await runScript(specFileOf(t2));
  assert.notEqual(r3.status, 0);
  assert.match(r3.stdout, /Testing the build of b12000 that is already in .*llama\.cpp-b12000 again \(it is not built again\)/);
  assert.match(r3.stdout, /the smoke test failed for the model stuck/);
  assert.equal(r3.stdout.split(`To build it again instead, remove the folder ${dest} first.`).length - 1, 1);
  assert.match(r3.stdout, /Nothing was switched\nTo build it again instead/);
  assert.doesNotMatch(r3.stdout, /Fetching|Updating the local engine|Building b12000|^built$/m);
  failedOf(env);
  assert.equal(env.lm.state().llamaServer, env.oldBin); assert.equal(engineEntries(env).length, 0); assert.equal(engine.readManifest(env.data)[0].tested, undefined); assert.equal(engine.readReady(env.data), null);
  // the cause is gone: a third ask, the script passes without building, the item is tested and the end hook switches
  env.lm.models.upsert(FINE_MODEL);
  const t3 = makeTool(env);
  const r4 = await call(t3, {});
  assert.equal(r4.cards[0].question, 'Test the local engine b12000 again and update to it?');
  const r5 = await runScript(specFileOf(t3));
  assert.equal(r5.status, 0, r5.stdout);
  assert.doesNotMatch(r5.stdout, /Fetching|Updating the local engine|Building b12000|^built$/m);
  assert.match(r5.stdout, /Done: the engine b12000 is built and tested in /);
  assert.ok(engine.readManifest(env.data)[0].tested > 0);
  const after = fs.statSync(bin);
  assert.equal(after.ino, before.ino); assert.equal(after.mtimeMs, before.mtimeMs, 'the file was not built again');
  engine.jobFinished(jobRec('job1'), { dataDir: env.data, lm: env.lm, journal: env.journal, count: () => 0, checkMs: 5, maxMs: 1000 });
  assert.equal((await engine.whenSettled(env.data)).switched, true);
  assert.equal(env.lm.state().llamaServer, bin);
});

test('a retest of a folder that is not an unfinished build of this hub is refused by the script (no removal, no build); a retest is only for a build that prints its commit', async () => {
  const env = newEnv({ models: [] });
  const t = makeTool(env); await call(t, {});
  const spec = specOf(t); const dest = spec.dir;
  const retestSpec = (over = {}) => engine.writeSpec(env.data, { ...spec, retest: true, ...over });
  // the folder is not there
  let r = await runScript(retestSpec());
  assert.notEqual(r.status, 0); assert.match(r.stdout, /is not there as an unfinished build of this hub: it is not tested again/); assert.doesNotMatch(r.stdout, /To build it again/);
  assert.equal(fs.existsSync(dest), false, 'nothing was fetched');
  // a folder that is not in the manifest
  makeFake(path.join(dest, 'build', 'bin', 'llama-server'), 12000);
  r = await runScript(retestSpec());
  assert.notEqual(r.status, 0); assert.match(r.stdout, /is not there as an unfinished build of this hub/); assert.ok(fs.existsSync(dest));
  // listed, complete, but its build prints no commit: refused, with the way to build it again
  engine.addToManifest(env.data, dest);
  fs.writeFileSync(path.join(dest, 'build', 'bin', 'llama-server'), '#!/bin/sh\necho "version: 12000" >&2\n', { mode: 0o755 });
  r = await runScript(retestSpec());
  assert.notEqual(r.status, 0); assert.match(r.stdout, /without a commit to compare with/); assert.match(r.stdout, /To build it again instead, remove the folder .*first\.$/m);
  // the same build as a plain (not retest) run is a build in a folder that is already there: refused as before
  r = await runScript(engine.writeSpec(env.data, spec));
  assert.notEqual(r.status, 0); assert.match(r.stdout, /is already there \(a link, a file or a folder\): it is not touched\. Remove it first\.$/m);
});

test('a build that passed, Undo, ask again: switch-only as before, and its manifest item is tested; the same for a rebuild folder -r2', async () => {
  const env = newEnv({ old: 12000 });
  const chips = { chipsOf: async (b) => (String(b).includes('-r2') ? [86, 120] : [120]), runsOn: chipsOfBuild([]).runsOn };
  const over = { gpuCards: cardsOf(CARD_A, CARD_B), buildChips: async () => [86, 120], gpuChips: chips };
  const t = makeTool(env, over); await call(t, {});
  assert.equal(specOf(t).rebuild, true);
  assert.equal((await runScript(specFileOf(t))).status, 0);
  assert.ok(engine.readManifest(env.data)[0].tested > 0);
  engine.jobFinished(jobRec('job1'), { dataDir: env.data, lm: env.lm, journal: env.journal, count: () => 0, checkMs: 5, maxMs: 1000 });
  assert.equal((await engine.whenSettled(env.data)).switched, true);
  const r2bin = path.join(env.root, 'llama.cpp-b12000-r2', 'build', 'bin', 'llama-server');
  assert.equal(env.lm.state().llamaServer, r2bin);
  assert.equal(undo(env).ok, true); assert.equal(env.lm.state().llamaServer, env.oldBin);
  const t2 = makeTool(env, over);
  const r = await call(t2, {});
  assert.deepEqual(r.cards[0].change.details.map((d) => d.label), ['Running build', 'Newest release', 'Why again', 'Built in', 'What happens']);
  assert.match(row(r.cards[0], 'What happens'), /already built and tested/);
  assert.equal(t2.jobs.length, 0, 'no rebuild'); assert.match(r.out, /^Switching to b12000/);
  assert.equal((await engine.whenSettled(env.data)).switched, true);
  assert.equal(env.lm.state().llamaServer, r2bin);
});

test('a manifest from before the field (no `tested`): a real switch and Undo still give switch-only; a failed build never switched, or a switch older than the build, gives the retest', async () => {
  // a real switch, then Undo, then the field is removed by hand: the journal shows the build was switched to once
  const env = newEnv(); const t = makeTool(env); await call(t, {});
  assert.equal((await runScript(specFileOf(t))).status, 0);
  engine.jobFinished(jobRec('job1'), { dataDir: env.data, lm: env.lm, journal: env.journal, count: () => 0, checkMs: 5, maxMs: 1000 });
  assert.equal((await engine.whenSettled(env.data)).switched, true);
  assert.equal(undo(env).ok, true);
  editManifest(env, (x) => { delete x.tested; });
  assert.equal(engine.readManifest(env.data)[0].tested, undefined);
  const t2 = makeTool(env);
  const r = await call(t2, {});
  assert.match(row(r.cards[0], 'What happens'), /already built and tested/); assert.equal(t2.jobs.length, 0); assert.match(r.out, /^Switching to b12000/);
  await engine.whenSettled(env.data);
  // the same history, but the folder was built again after that switch (its `at` is later than the entries): the journal does not rescue it
  const env2 = newEnv(); const u = makeTool(env2); await call(u, {});
  assert.equal((await runScript(specFileOf(u))).status, 0);
  engine.jobFinished(jobRec('job1'), { dataDir: env2.data, lm: env2.lm, journal: env2.journal, count: () => 0, checkMs: 5, maxMs: 1000 });
  assert.equal((await engine.whenSettled(env2.data)).switched, true);
  assert.equal(undo(env2).ok, true);
  editManifest(env2, (x) => { delete x.tested; x.at = Date.now() + 60000; });
  const u2 = makeTool(env2);
  const r2 = await call(u2, {});
  assert.equal(r2.cards[0].question, 'Test the local engine b12000 again and update to it?');
  assert.equal(u2.jobs.length, 1); assert.equal(specOf(u2).retest, true);
  // the rule itself, with stand-in manifests and journals
  const dd = fresh('bt'); const dir = path.join(dd, 'local-models', 'llama.cpp-b12000'); const bin = path.join(dir, 'build', 'bin', 'llama-server');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  const put = (item) => { fs.mkdirSync(engine.stateDirOf(dd), { recursive: true }); fs.writeFileSync(path.join(engine.stateDirOf(dd), 'manifest.json'), JSON.stringify({ version: 1, items: item ? [{ dir, ...item }] : [] })); };
  const asked = [];
  const jr = (...es) => ({ list: (o) => { asked.push(o); return es; } });
  const bt = (journal, inUse = '') => engine.buildTested({ dataDir: dd, dir, bin, inUse, journal });
  put({ at: 1000 });
  assert.equal(bt(jr()), false, 'never switched: not tested');
  assert.deepEqual(asked[0], { store: 'localengine', key: 'localengine.llamaServer', limit: 500 });
  assert.equal(bt(jr({ at: 1500, before: '/x', after: bin })), true, 'switched to it');
  assert.equal(bt(jr({ at: 1500, before: bin, after: '/x' })), true, 'switched away from it');
  assert.equal(bt(jr({ at: 1000, after: bin })), true, 'at the very start counts');
  assert.equal(bt(jr({ at: 999, after: bin }, { at: 500, before: bin })), false, 'older than the build: does not count');
  assert.equal(bt(jr({ at: 1500, before: '/x', after: '/y' })), false, 'another build');
  assert.equal(bt({ list: () => { throw new Error('no journal'); } }), false, 'a journal that cannot be read');
  assert.equal(bt({ list: () => { throw new Error('no journal'); } }, bin), true, 'the engine in use needs no journal');
  assert.equal(bt(jr(), path.join(dir, 'build', 'bin', 'llama-server')), true, 'the engine in use counts');
  put({ at: 0 }); assert.equal(bt(jr({ at: 1, after: bin })), true, 'no `at`: every entry counts');
  put({ at: 1000, tested: 5 }); assert.equal(bt({ list: () => { throw new Error('unused'); } }), true, 'tested: no journal needed');
  put(null); assert.equal(bt(jr({ at: 1500, after: bin })), false, 'not listed');
});

test('a complete build that never passed and lacks a card\'s chip is replaced (the card says why, with the disk rows); a listed card with an unreadable build is not "lacking"', async () => {
  const env = newEnv({ models: ['good', 'stuck'] });
  const dest = path.join(env.root, 'llama.cpp-b12000');
  const t = makeTool(env, { healthMs: 1200 }); await call(t, {});
  assert.notEqual((await runScript(specFileOf(t))).status, 0); failedOf(env);
  const over = { gpuCards: cardsOf(CARD_A, CARD_B), buildChips: async () => [86, 120] };
  const t2 = makeTool(env, { ...over, gpuChips: chipsOfBuild([120]) });
  const r = await call(t2, {});
  const c = r.cards[0];
  assert.equal(c.question, 'Update the local engine to b12000?');
  assert.equal(row(c, 'Builds into'), `${dest} (replaces the earlier build in it, which was not built for every graphics card)`);
  assert.ok(row(c, 'Disk space') && row(c, 'Expected build time'));
  assert.equal(t2.jobs.length, 1); assert.equal(t2.jobs[0].name, 'update local engine b12000');
  assert.equal(specOf(t2).replace, true); assert.equal(specOf(t2).retest, undefined);
  // the code of the build cannot be read: not lacking, so it is tested again
  failedOf(env);
  const t3 = makeTool(env, { ...over, gpuChips: chipsOfBuild(null) });
  assert.equal((await call(t3, {}, { answer: 'Cancel' })).cards[0].question, 'Test the local engine b12000 again and update to it?');
  assert.match(row((await call(makeTool(env, { ...over, gpuChips: chipsOfBuild([86, 120]) }), {}, { answer: 'Cancel' })).cards[0], 'What happens'), /on every graphics card\. It is switched on only if it passes/);
});

test('the manifest: `tested` is carried only when it is a positive number, cleanupOld keeps it on the items it keeps, a new build in a folder drops it, markTested of an unlisted folder does nothing', () => {
  const dd = fresh('mt'); const root = path.join(dd, 'local-models'); fs.mkdirSync(root, { recursive: true });
  const mk = (n) => { const d = path.join(root, n); fs.mkdirSync(path.join(d, 'build', 'bin'), { recursive: true }); engine.addToManifest(dd, d); return d; };
  const a = mk('llama.cpp-b11000'), b = mk('llama.cpp-b12000'), c = mk('llama.cpp-b13000');
  assert.deepEqual(engine.readManifest(dd).map((x) => x.tested), [undefined, undefined, undefined]);
  assert.ok(!('tested' in engine.readManifest(dd)[0]), 'an item without it looks as before');
  assert.equal(engine.markTested(dd, path.join(root, 'llama.cpp-b9999')), false);
  assert.equal(engine.markTested(dd, b), true); assert.equal(engine.markTested(dd, c), true);
  const t0 = Date.now();
  assert.ok(engine.readManifest(dd).find((x) => x.dir === b).tested >= t0 - 1000);
  const bin = (d) => path.join(d, 'build', 'bin', 'llama-server');
  const lm = { files: { dir: root }, state: () => ({ llamaServer: bin(c) }) };
  assert.deepEqual(engine.cleanupOld({ dataDir: dd, lm, newDir: c, previousBin: bin(b) }), [a]);
  const kept = engine.readManifest(dd);
  assert.deepEqual(kept.map((x) => path.basename(x.dir)), ['llama.cpp-b12000', 'llama.cpp-b13000']);
  assert.ok(kept.every((x) => x.tested > 0), 'cleanupOld wrote the manifest again and kept `tested`');
  // a new build starts in the folder: a fresh item
  engine.addToManifest(dd, b);
  assert.equal(engine.readManifest(dd).find((x) => x.dir === b).tested, undefined);
  assert.ok(engine.readManifest(dd).find((x) => x.dir === c).tested > 0);
  // a value that is no positive number is not carried
  const f = path.join(engine.stateDirOf(dd), 'manifest.json'); const m = JSON.parse(fs.readFileSync(f, 'utf8'));
  m.items[0].tested = -5; m.items[1].tested = 'yes'; fs.writeFileSync(f, JSON.stringify(m));
  assert.deepEqual(engine.readManifest(dd).map((x) => x.tested), [undefined, undefined]);
});

test('the folder disappears while the retest card is open: refused, no job, nothing pending', async () => {
  const env = newEnv({ models: ['good', 'stuck'] });
  const dest = path.join(env.root, 'llama.cpp-b12000');
  const t = makeTool(env, { healthMs: 1200 }); await call(t, {});
  assert.notEqual((await runScript(specFileOf(t))).status, 0); failedOf(env);
  const t2 = makeTool(env, { healthMs: 1200 });
  const r = await call(t2, {}, { answer: (c) => { assert.match(c.question, /^Test the local engine/); fs.rmSync(dest, { recursive: true, force: true }); return 'Confirm'; } });
  assert.match(r.out, /the built engine is no longer there\. Ask again\./);
  assert.equal(t2.jobs.length, 0); assert.equal(env.lm.state().llamaServer, env.oldBin);
  assert.equal(engine.pendingUpdate(env.data), null);
});
