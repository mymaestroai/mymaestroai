'use strict';
// The lead's local_model actions fetch, files and remove_file, and the pieces under them (lib/model-fetch, lib/model-files):
// the download (redirects, Range resume, SHA-256 after each file, the .part removed on a bad hash), the card, the registration when a
// download job ends, the models folder listing, remove_file (a move into 'removed', Undo moves it back), the hourly expiry (only
// expired files) and the --fit detection with a fake binary. A stand-in file server on 127.0.0.1 (http; the base URL is injected);
// nothing here contacts huggingface.co. Runs against a throwaway install copy (test/helpers/isolated-install.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');
/** Runs the download script as its own process, WITHOUT blocking this process (the stand-in server lives in it): { status, stdout }. */
function runScript(specFile, env) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [path.join(inst.lib, 'model-fetch.js'), specFile], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stdout += d; });
    const t = setTimeout(() => c.kill('SIGKILL'), 60000);
    c.on('close', (status) => { clearTimeout(t); resolve({ status, stdout }); });
  });
}
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('lmfetch-', { copy: ['templates/settings-records.json'] });
const L = (m) => require(path.join(inst.lib, m));
const lmTool = L('local-model-tool');
const lmMod = L('local-models');
const fetchLib = L('model-fetch');
const files = L('model-files');
const journal = L('settings-journal');
const { JobRunner } = L('jobs');

const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lmfetch-work-'));
process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } });
let seq = 0;
const fresh = (name) => { const d = path.join(tmp, `${name}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
/** An isolated local-models registry whose models folder is <dir>/models (the removed folder is <dir>/removed). */
function newLm() {
  const dir = fresh('lm');
  const m = lmMod.createLocalModels({ dataDir: path.join(dir, 'data'), hubHome: dir });
  return { lm: m, dir, models: path.join(dir, 'models'), removed: path.join(dir, 'models', '.removed'), data: path.join(dir, 'data') };
}
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const bytes = (n, seed) => { const b = Buffer.alloc(n); let x = seed; for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; b[i] = x >> 16; } return b; };

// ── the stand-in file server ──────────────────────────────────────────────────────────────────────────
const REPOS = {};   // 'owner/name' -> { files: { path: Buffer }, serve: { path: Buffer } (what is really sent), noRange: bool, noSha: Set }
const REV = 'c0ffee'.repeat(6) + 'abcd';   // the stand-in repository's commit sha (40 hex)
const seen = [];    // { url, range, ua, auth }
let base = '';
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  seen.push({ full: u.pathname, url: u.pathname, range: req.headers.range || null, ua: req.headers['user-agent'] || null, auth: req.headers.authorization || null });
  let m = /^\/api\/models\/([^/]+\/[^/]+)\/revision\/main$/.exec(u.pathname);
  if (m) {
    if (!REPOS[m[1]]) { res.statusCode = 404; return res.end('{}'); }
    res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ sha: REV }));
  }
  m = /^\/api\/models\/([^/]+\/[^/]+)\/tree\/([0-9a-f]{40})$/.exec(u.pathname);
  if (m) {
    const repo = REPOS[m[1]];
    if (!repo) { res.statusCode = 404; return res.end('{}'); }
    const list = Object.entries(repo.files).map(([p, b]) => ({ type: 'file', path: p, size: b.length, ...(repo.noSha && repo.noSha.has(p) ? {} : { lfs: { oid: sha(b), size: b.length } }) }));
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify([{ type: 'directory', path: 'sub' }, ...list]));
  }
  m = /^\/([^/]+\/[^/]+)\/resolve\/([^/]+)\/(.+)$/.exec(u.pathname);
  if (m) {   // like the real one: a redirect to a CDN address
    res.statusCode = 302; res.setHeader('location', `/cdn/${m[1]}/${m[3]}?sig=1`); return res.end();
  }
  m = /^\/cdn\/([^/]+\/[^/]+)\/(.+)$/.exec(u.pathname);
  if (m) {
    const repo = REPOS[m[1]]; const name = decodeURIComponent(m[2]);
    const data = repo && ((repo.serve && repo.serve[name]) || repo.files[name]);
    if (!data) { res.statusCode = 404; return res.end(); }
    if (repo.stream && repo.stream[name]) {   // no Content-Length: chunked, more than the confirmed size
      res.statusCode = 200; const b = repo.stream[name];
      for (let i = 0; i < b.length; i += 20000) res.write(b.subarray(i, i + 20000));
      return res.end();
    }
    const r = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    if (r && !repo.noRange) {
      const start = Number(r[1]);
      res.statusCode = 206; res.setHeader('content-range', repo.badRange ? `bytes ${start}-${data.length - 1}/${data.length + 5}` : `bytes ${start}-${data.length - 1}/${data.length}`);
      return res.end(data.subarray(start));
    }
    return res.end(data);
  }
  res.statusCode = 404; res.end();
});
test.before(async () => { await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => server.close());

const Q4 = bytes(300000, 1), Q8 = bytes(200000, 2), SHARD1 = bytes(100000, 3), SHARD2 = bytes(90000, 4);
REPOS['acme/tiny-GGUF'] = { files: { 'tiny-Q4_K_M.gguf': Q4, 'tiny-Q8_0.gguf': Q8, 'sub/tiny-big-Q6_K-00001-of-00002.gguf': SHARD1, 'sub/tiny-big-Q6_K-00002-of-00002.gguf': SHARD2, 'README.md': Buffer.from('# tiny\n'), 'model.bin': bytes(10, 5), 'notes.txt': Buffer.from('x') } };
REPOS['acme/nohash'] = { files: { 'a-Q4_K_M.gguf': bytes(1000, 6) }, noSha: new Set(['a-Q4_K_M.gguf']) };

// ── the tool, with a fake card, a fake job runner and a fake disk ─────────────────────────────────────
function makeTool(env, over = {}) {
  const jobs = [];
  const tool = lmTool.createLocalModelTool({
    lm: env.lm, dataDir: env.data, base, allowHttp: true, freeBytes: () => 1e12,
    personOf: () => ({ id: 'owner-1', isAdmin: true }), rediscover: () => Promise.resolve(),
    jobRunner: () => ({ run: async (o) => { jobs.push(o); return { id: `job${jobs.length}` }; } }),
    ...over,
  });
  return { tool, jobs };
}
async function call(t, args, { answer = 'Confirm' } = {}) {
  const cards = [], emitted = [];
  const ctx = { agentName: 'maestro', turn: { turnId: 't1', origin: { kind: 'user' } }, stillOffered: () => true, emit: (ids) => emitted.push(...ids), ask: async (c) => { cards.push(c); return typeof answer === 'function' ? answer(c) : answer; } };
  const out = await t.tool.run({ reason: 'the owner asked for it', ...args }, ctx);
  return { out, cards, emitted };
}
const row = (card, label) => (card.change.details.find((d) => d.label === label) || {}).value;

// ── settings ─────────────────────────────────────────────────────────────────────────────────────────
test('the local-models state has modelsFolder (default <hub home>/models) and removedKeepDays (default 7), validated in update(), in status()', async () => {
  const env = newLm();
  assert.equal(env.lm.state().modelsFolder, env.models);
  assert.equal(env.lm.state().removedKeepDays, 7);
  env.lm.update({ modelsFolder: path.join(env.dir, 'big', 'models'), removedKeepDays: 30 });
  assert.equal(env.lm.state().modelsFolder, path.join(env.dir, 'big', 'models'));
  assert.equal(env.lm.state().removedKeepDays, 30);
  assert.throws(() => env.lm.update({ modelsFolder: 'relative/dir' }), /absolute/);
  assert.throws(() => env.lm.update({ removedKeepDays: 0 }), /1-365/);
  const st = await env.lm.status();
  assert.equal(st.modelsFolder, path.join(env.dir, 'big', 'models'));
  assert.equal(st.removedKeepDays, 30);
  env.lm.update({ modelsFolder: '' });
  assert.equal(env.lm.state().modelsFolder, env.models, 'empty = the default again');
  assert.equal(L('local-models').defaultModelsFolder(), path.join(inst.home, 'models'), 'the install default sits in the hub home');
});

// ── fetch: refusals before any card ──────────────────────────────────────────────────────────────────
test('fetch refuses a wrong file type, no match, a file with no published SHA-256, too little room, a bad repo; no card, nothing written', async () => {
  const env = newLm(); const t = makeTool(env);
  let r = await call(t, { action: 'fetch', repo: 'acme/tiny-GGUF', files: ['model.bin'] });
  assert.match(r.out, /only \.gguf and \.ninfer/); assert.equal(r.cards.length, 0);
  r = await call(t, { action: 'fetch', repo: 'acme/tiny-GGUF', files: ['tiny-Q8_0.gguf', 'notes.txt'] });
  assert.match(r.out, /only \.gguf and \.ninfer/);
  r = await call(t, { action: 'fetch', repo: 'acme/tiny-GGUF', quant: 'Q5_K_S' });
  assert.match(r.out, /no \.gguf or \.ninfer file .* "Q5_K_S"/); assert.equal(r.cards.length, 0);
  r = await call(t, { action: 'fetch', repo: 'acme/tiny-GGUF', files: ['missing.gguf'] });
  assert.match(r.out, /not in the repository/);
  r = await call(t, { action: 'fetch', repo: 'acme/nohash', quant: 'Q4_K_M' });
  assert.match(r.out, /no published SHA-256/); assert.equal(r.cards.length, 0);
  r = await call(t, { action: 'fetch', repo: 'acme/unknown', quant: 'Q4_K_M' });
  assert.match(r.out, /not found on Hugging Face/);
  r = await call(t, { action: 'fetch', repo: 'not a repo', quant: 'Q4_K_M' });
  assert.match(r.out, /owner\/name/);
  r = await call(t, { action: 'fetch', repo: 'acme/tiny-GGUF' });
  assert.match(r.out, /either files .* or quant/);
  // room: the total (the model alone: no README is fetched) times 1.05 must fit
  const need = Math.ceil(300000 * 1.05);
  const tight = makeTool(env, { freeBytes: () => need - 1 });
  r = await call(tight, { action: 'fetch', repo: 'acme/tiny-GGUF', files: ['tiny-Q4_K_M.gguf'] });
  assert.match(r.out, /not enough room/); assert.equal(r.cards.length, 0); assert.equal(tight.jobs.length, 0);
  const exact = makeTool(env, { freeBytes: () => need });
  r = await call(exact, { action: 'fetch', repo: 'acme/tiny-GGUF', files: ['tiny-Q4_K_M.gguf'] }, { answer: 'Cancel' });
  assert.equal(r.cards.length, 1, 'with exactly the size plus 5 % it goes on to the card');
  // no reason: refused before anything is read
  const none = await t.tool.run({ action: 'fetch', repo: 'acme/tiny-GGUF', quant: 'Q8_0' }, { agentName: 'maestro', turn: { origin: { kind: 'user' } }, stillOffered: () => true, ask: async () => 'Confirm' });
  assert.match(none, /reason/);
  assert.deepEqual(fs.existsSync(path.join(env.data, 'model-fetch')) ? fs.readdirSync(path.join(env.data, 'model-fetch')) : [], [], 'no pending record');
});

test('fetch card: rows show the repository, files with sizes, total, folder, free space and "then adds it as local/<id>"; Cancel starts nothing', async () => {
  const env = newLm(); const t = makeTool(env, { freeBytes: () => 5e9 });
  const r = await call(t, { action: 'fetch', repo: 'acme/tiny-GGUF', quant: 'q6_k', id: 'tiny-big', name: 'Tiny big' }, { answer: 'Cancel' });
  assert.equal(r.cards.length, 1);
  const c = r.cards[0];
  assert.equal(c.question, 'Download the model acme/tiny-GGUF?');
  assert.deepEqual(c.options, ['Confirm', 'Cancel']);
  assert.equal(c.kind, 'local_model'); assert.equal(c.adminOnly, true); assert.equal(c.fixed, true); assert.equal(c.forUser, 'owner-1');
  assert.deepEqual(c.change.details.map((d) => d.label), ['Repository', 'Files', 'Total size', 'Destination folder', 'Free space', 'Then']);
  assert.match(row(c, 'Repository'), /acme\/tiny-GGUF/);
  const f = row(c, 'Files');
  assert.match(f, /tiny-big-Q6_K-00001-of-00002\.gguf \(100 kB\)/); assert.match(f, /tiny-big-Q6_K-00002-of-00002\.gguf \(90 kB\)/, 'every part of a split file');
  assert.doesNotMatch(f, /README/, 'no README is fetched');
  assert.match(row(c, 'Total size'), /kB|MB/);
  assert.equal(row(c, 'Destination folder'), path.join(env.models, 'acme--tiny-GGUF'));
  assert.match(row(c, 'Free space'), /5\.00 GB free/);
  assert.equal(row(c, 'Then'), 'then adds it as local/tiny-big (Tiny big)');
  assert.match(r.out, /Not started: the person did not confirm/);
  assert.equal(t.jobs.length, 0);
  assert.equal(fs.existsSync(path.join(env.data, 'model-fetch')), false, 'no pending record without Confirm');
  // without an id there is no "Then" row
  const r2 = await call(t, { action: 'fetch', repo: 'acme/tiny-GGUF', files: ['tiny-Q8_0.gguf'] }, { answer: 'Cancel' });
  assert.ok(!r2.cards[0].change.details.some((d) => d.label === 'Then'));
});

test('fetch Confirm: starts the download job (owner = the lead, command runs lib/model-fetch.js on the pending record) and the record names what to register', async () => {
  const env = newLm(); const t = makeTool(env);
  const r = await call(t, { action: 'fetch', repo: 'acme/tiny-GGUF', files: ['tiny-Q4_K_M.gguf'], id: 'tiny', name: 'Tiny' });
  assert.match(r.out, /Started the download \(job job1\)/);
  assert.match(r.out, /added as local\/tiny/);
  assert.equal(t.jobs.length, 1);
  const j = t.jobs[0];
  assert.equal(j.owner, 'maestro'); assert.match(j.name, /^download tiny-GGUF$/); assert.equal(j.cwd, path.join(env.models, 'acme--tiny-GGUF'));
  const m = /model-fetch\.js' '([^']+\.json)'/.exec(j.command);
  assert.ok(m, `command: ${j.command}`);
  const specFile = m[1];
  assert.equal(path.dirname(specFile), files.specDirOf(env.data));
  const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
  assert.equal(spec.repo, 'acme/tiny-GGUF'); assert.equal(spec.dest, j.cwd);
  assert.equal(spec.revision, REV, 'the commit sha read with the list is pinned in the spec'); assert.equal(spec.root, env.models);
  // the record is bound to the runner's job id (job1), not to the command text
  const bound = JSON.parse(fs.readFileSync(files.pendingFileOf(env.data, 'job1'), 'utf8'));
  assert.equal(bound.jobId, 'job1'); assert.equal(bound.register.id, 'tiny'); assert.equal(bound.specFile, path.basename(specFile));
  assert.deepEqual(spec.files.map((x) => [x.name, x.size, x.sha256]).slice(0, 1), [['tiny-Q4_K_M.gguf', Q4.length, sha(Q4)]]);
  assert.deepEqual(spec.register, { id: 'tiny', name: 'Tiny', agent: 'maestro', user: 'owner-1' });
  // a room check after the card: the disk filled while it was open
  let calls = 0;
  const t2 = makeTool(env, { freeBytes: () => (++calls === 1 ? 1e12 : 10) });
  const r2 = await call(t2, { action: 'fetch', repo: 'acme/tiny-GGUF', files: ['tiny-Q8_0.gguf'] });
  assert.match(r2.out, /Not started: the free space .* is now/); assert.equal(t2.jobs.length, 0);
  // an id given for a download that is several models is refused before the card
  const r3 = await call(t, { action: 'fetch', repo: 'acme/tiny-GGUF', files: ['tiny-Q4_K_M.gguf', 'tiny-Q8_0.gguf'], id: 'two' });
  assert.match(r3.out, /one model/); assert.equal(r3.cards.length, 0);
  // an id already used
  env.lm.models.upsert({ id: 'taken', engine: 'command', cmd: `${process.execPath} --port \${PORT}` });
  const r4 = await call(t, { action: 'fetch', repo: 'acme/tiny-GGUF', files: ['tiny-Q8_0.gguf'], id: 'taken' });
  assert.match(r4.out, /already used/);
});

// ── the download script ──────────────────────────────────────────────────────────────────────────────
function specFor(repo, names, dest, extra = {}) {
  const list = Object.entries(REPOS[repo].files).filter(([p]) => names.includes(p)).map(([p, b]) => ({ path: p, name: path.basename(p), size: b.length, sha256: sha(b) }));
  return { base, allowHttp: true, repo, revision: REV, dest, files: list, ...extra };
}
const quiet = { log: () => {}, progressMs: 0, retryMs: 1 };

test('the download follows the redirect, sends only User-Agent model-fetch/1.0 (no credentials), verifies the SHA-256 and renames after the match', async () => {
  const dest = fresh('dl'); seen.length = 0;
  const lines = [];
  await fetchLib.runSpec(specFor('acme/tiny-GGUF', ['tiny-Q8_0.gguf', 'sub/tiny-big-Q6_K-00001-of-00002.gguf'], dest), { ...quiet, log: (l) => lines.push(l) });
  assert.deepEqual(fs.readFileSync(path.join(dest, 'tiny-Q8_0.gguf')), Q8);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'tiny-big-Q6_K-00001-of-00002.gguf')), SHARD1);
  assert.deepEqual(fs.readdirSync(dest).filter((n) => n.endsWith('.part')), [], 'no .part left');
  const data = seen.filter((x) => x.url.startsWith('/cdn/'));
  assert.ok(data.length >= 2, 'the CDN address after the redirect was fetched');
  for (const x of seen) { assert.equal(x.ua, 'model-fetch/1.0'); assert.equal(x.auth, null); }
  assert.ok(lines.some((l) => /Downloading tiny-Q8_0\.gguf \(file 1 of 2\): .*%/.test(l)), 'progress lines');
  assert.ok(lines.some((l) => /^Done: 2 files/.test(l)));
});

test('the script as a job process: progress on stdout, exit 0; a second run finds the files and checks them', async () => {
  const dest = fresh('proc'); const specFile = path.join(fresh('spec'), 's.json');
  fs.writeFileSync(specFile, JSON.stringify(specFor('acme/tiny-GGUF', ['tiny-Q4_K_M.gguf'], dest)));
  const run = () => runScript(specFile, { PATH: process.env.PATH, HOME: inst.home });
  const a = await run();
  assert.equal(a.status, 0, a.stdout);
  assert.match(a.stdout, /Starting tiny-Q4_K_M\.gguf/); assert.match(a.stdout, /Done: 1 file,/);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'tiny-Q4_K_M.gguf')), Q4);
  const b = await run();
  assert.equal(b.status, 0); assert.match(b.stdout, /already here and its SHA-256 matches/);
});

test('a bad hash fails, deletes the .part and never makes the final file', async () => {
  const dest = fresh('bad');
  REPOS['acme/tiny-GGUF'].serve = { 'tiny-Q8_0.gguf': Buffer.concat([Q8.subarray(0, Q8.length - 1), Buffer.from([Q8[Q8.length - 1] ^ 1])]) };   // same length, one bit wrong
  try {
    await assert.rejects(fetchLib.runSpec(specFor('acme/tiny-GGUF', ['tiny-Q8_0.gguf'], dest), quiet), /SHA-256 does not match/);
  } finally { delete REPOS['acme/tiny-GGUF'].serve; }
  assert.deepEqual(fs.readdirSync(dest), [], 'neither the .part nor the final file is there');
  // the same through the process: exit 1
  REPOS['acme/tiny-GGUF'].serve = { 'tiny-Q8_0.gguf': bytes(200000, 99) };
  try {
    const specFile = path.join(fresh('spec'), 's.json');
    fs.writeFileSync(specFile, JSON.stringify(specFor('acme/tiny-GGUF', ['tiny-Q8_0.gguf'], dest)));
    const r = await runScript(specFile, { PATH: process.env.PATH });
    assert.equal(r.status, 1); assert.match(r.stdout, /FAILED: .*SHA-256 does not match/);
  } finally { delete REPOS['acme/tiny-GGUF'].serve; }
  assert.deepEqual(fs.readdirSync(dest), []);
});

test('resume: an existing .part is continued with a Range request (only the rest is sent); a server that ignores Range restarts from the start', async () => {
  const dest = fresh('resume'); seen.length = 0;
  const half = 123456;
  fs.writeFileSync(path.join(dest, 'tiny-Q4_K_M.gguf.part'), Q4.subarray(0, half));
  await fetchLib.runSpec(specFor('acme/tiny-GGUF', ['tiny-Q4_K_M.gguf'], dest), quiet);
  const cdn = seen.filter((x) => x.url.startsWith('/cdn/'));
  assert.equal(cdn.length, 1); assert.equal(cdn[0].range, `bytes=${half}-`);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'tiny-Q4_K_M.gguf')), Q4);
  assert.equal(fs.existsSync(path.join(dest, 'tiny-Q4_K_M.gguf.part')), false);
  // a wrong-looking part (its first bytes are not the file's) is caught by the hash, not trusted
  const dest2 = fresh('resume-bad');
  fs.writeFileSync(path.join(dest2, 'tiny-Q4_K_M.gguf.part'), bytes(half, 77));
  await assert.rejects(fetchLib.runSpec(specFor('acme/tiny-GGUF', ['tiny-Q4_K_M.gguf'], dest2), quiet), /SHA-256 does not match/);
  assert.deepEqual(fs.readdirSync(dest2), [], 'the bad .part was deleted');
  // no Range support: the whole file comes with a 200 and replaces the part
  const dest3 = fresh('resume-norange');
  fs.writeFileSync(path.join(dest3, 'tiny-Q4_K_M.gguf.part'), Q4.subarray(0, 5000));
  REPOS['acme/tiny-GGUF'].noRange = true;
  try { await fetchLib.runSpec(specFor('acme/tiny-GGUF', ['tiny-Q4_K_M.gguf'], dest3), quiet); } finally { delete REPOS['acme/tiny-GGUF'].noRange; }
  assert.deepEqual(fs.readFileSync(path.join(dest3, 'tiny-Q4_K_M.gguf')), Q4);
});

test('the script refuses a non-https address unless the spec allows http (only a test sets that), and a file name that is not a plain model file', async () => {
  const dest = fresh('https');
  const spec = specFor('acme/tiny-GGUF', ['tiny-Q8_0.gguf'], dest); spec.allowHttp = false;
  await assert.rejects(fetchLib.runSpec(spec, { ...quiet }), /non-https/);
  const evil = specFor('acme/tiny-GGUF', ['tiny-Q8_0.gguf'], dest); evil.files[0].name = '../x.gguf';
  await assert.rejects(fetchLib.runSpec(evil, quiet), /refused file name/);
  const exe = specFor('acme/tiny-GGUF', ['tiny-Q8_0.gguf'], dest); exe.files[0].name = 'run.sh';
  await assert.rejects(fetchLib.runSpec(exe, quiet), /refused file name/);
  assert.deepEqual(fs.readdirSync(dest), []);
});

// ── pinned revision, size limits, links, split files, no README ──────────────────────────────────────
REPOS['acme/grow'] = { files: { 'g-Q4_K_M.gguf': bytes(100000, 11) } };
REPOS['acme/split-missing'] = { files: { 'm-Q4-00001-of-00003.gguf': bytes(1000, 21), 'm-Q4-00003-of-00003.gguf': bytes(1000, 23), 'one-Q4_K_M.gguf': bytes(1000, 24) } };
REPOS['acme/split-ok'] = { files: { 'ok-Q4-00001-of-00002.gguf': bytes(1000, 31), 'ok-Q4-00002-of-00002.gguf': bytes(1000, 32), 'README.md': Buffer.from('# r') } };

test('size: the listing carries the commit sha, the download uses resolve/<sha>/<path> (never resolve/main), the tree is read at that sha', async () => {
  seen.length = 0;
  const list = await fetchLib.listRepo('acme/tiny-GGUF', { base, allowHttp: true });
  assert.equal(list.revision, REV);
  assert.ok(seen.some((x) => x.full === '/api/models/acme/tiny-GGUF/revision/main'));
  assert.ok(seen.some((x) => x.full === `/api/models/acme/tiny-GGUF/tree/${REV}`), 'the tree at the sha, not at main');
  assert.ok(!seen.some((x) => /\/tree\/main/.test(x.full)));
  seen.length = 0;
  const dest = fresh('pin'); await fetchLib.runSpec(specFor('acme/tiny-GGUF', ['tiny-Q8_0.gguf'], dest), quiet);
  assert.ok(seen.some((x) => x.full === `/acme/tiny-GGUF/resolve/${REV}/tiny-Q8_0.gguf`), 'resolve/<sha>/<path>');
  assert.ok(!seen.some((x) => /\/resolve\/main\//.test(x.full)));
  // a spec with no sha (or a branch name) is refused: nothing is fetched
  const noRev = specFor('acme/tiny-GGUF', ['tiny-Q4_K_M.gguf'], fresh('norev')); delete noRev.revision;
  await assert.rejects(fetchLib.runSpec(noRev, quiet), /no pinned revision/);
  await assert.rejects(fetchLib.runSpec({ ...noRev, revision: 'main' }, quiet), /no pinned revision/);
});

test('size: a file that grows past its confirmed size is stopped as the bytes exceed it and its .part deleted (no Content-Length); a disagreeing Content-Length or Content-Range does the same', async () => {
  const repo = REPOS['acme/grow']; const name = 'g-Q4_K_M.gguf'; const real = repo.files[name];
  // chunked, no Content-Length, 60000 bytes more than the confirmed size
  const dest = fresh('grow'); repo.stream = { [name]: Buffer.concat([real, bytes(60000, 12)]) };
  try { await assert.rejects(fetchLib.runSpec(specFor('acme/grow', [name], dest), quiet), /more bytes arrived than the confirmed size/); } finally { delete repo.stream; }
  assert.deepEqual(fs.readdirSync(dest), [], 'the .part is deleted, no final file');
  // a Content-Length that is not the confirmed size
  const dest2 = fresh('grow2'); repo.serve = { [name]: Buffer.concat([real, Buffer.from('extra')]) };
  try { await assert.rejects(fetchLib.runSpec(specFor('acme/grow', [name], dest2), quiet), /announces \d+ bytes but the confirmed size/); } finally { delete repo.serve; }
  assert.deepEqual(fs.readdirSync(dest2), []);
  // a Content-Range whose total is not the confirmed size, on a resume
  const dest3 = fresh('grow3'); fs.writeFileSync(path.join(dest3, `${name}.part`), real.subarray(0, 5000));
  repo.badRange = true;
  try { await assert.rejects(fetchLib.runSpec(specFor('acme/grow', [name], dest3), quiet), /Content-Range .* disagrees with the confirmed size/); } finally { delete repo.badRange; }
  assert.deepEqual(fs.readdirSync(dest3), [], 'the partial download was deleted');
  // sanity: the same repository downloads fine
  const ok = fresh('grow-ok'); await fetchLib.runSpec(specFor('acme/grow', [name], ok), quiet);
  assert.deepEqual(fs.readFileSync(path.join(ok, name)), real);
});

test('links: the downloader refuses a destination that is a link (or has a link below the models folder), a .part or final file that is a link, and resumes only a regular .part', async () => {
  const outside = fresh('dl-outside');
  // dest itself a link
  const holder = fresh('dl-holder'); const linkDest = path.join(holder, 'dest'); fs.symlinkSync(outside, linkDest);
  await assert.rejects(fetchLib.runSpec(specFor('acme/tiny-GGUF', ['tiny-Q8_0.gguf'], linkDest), quiet), /link/);
  await assert.rejects(fetchLib.runSpec(specFor('acme/tiny-GGUF', ['tiny-Q8_0.gguf'], linkDest, { root: holder }), quiet), /link/);
  // a link between the models folder and dest
  const root = fresh('dl-root'); fs.symlinkSync(outside, path.join(root, 'acme--x'));
  await assert.rejects(fetchLib.runSpec(specFor('acme/tiny-GGUF', ['tiny-Q8_0.gguf'], path.join(root, 'acme--x', 'sub'), { root }), quiet), /link/);
  // the models folder itself may be a link: resolved once
  const realRoot = fresh('dl-realroot'); const rootLink = path.join(fresh('dl-rootlink'), 'models'); fs.symlinkSync(realRoot, rootLink);
  await fetchLib.runSpec(specFor('acme/tiny-GGUF', ['tiny-Q8_0.gguf'], path.join(rootLink, 'acme--ok'), { root: rootLink }), quiet);
  assert.deepEqual(fs.readFileSync(path.join(realRoot, 'acme--ok', 'tiny-Q8_0.gguf')), Q8);
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing was written through any link');
  // a .part that is a link is neither resumed nor written through
  const d1 = fresh('dl-partlink'); const target = path.join(outside, 'victim'); fs.writeFileSync(target, 'victim');
  fs.symlinkSync(target, path.join(d1, 'tiny-Q8_0.gguf.part'));
  await assert.rejects(fetchLib.runSpec(specFor('acme/tiny-GGUF', ['tiny-Q8_0.gguf'], d1), quiet), /\.part is not a plain file/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'victim'); assert.equal(fs.existsSync(path.join(d1, 'tiny-Q8_0.gguf')), false);
  // a final file that is a link: not touched, not hashed through
  const d2 = fresh('dl-finallink'); fs.symlinkSync(target, path.join(d2, 'tiny-Q8_0.gguf'));
  await assert.rejects(fetchLib.runSpec(specFor('acme/tiny-GGUF', ['tiny-Q8_0.gguf'], d2), quiet), /not a plain file/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'victim');
  // a .part swapped for a link between the check and the open is stopped by O_NOFOLLOW
  assert.ok(fs.constants.O_NOFOLLOW === undefined || fs.constants.O_NOFOLLOW > 0);
  assert.ok(fs.readFileSync(path.join(inst.lib, 'model-fetch.js'), 'utf8').includes('NOFOLLOW'), 'the .part is opened without following links');
});

test('split files: every part 1..N must be in the repository; the refusal names the missing parts, before any card; a complete set and a single file are fine', async () => {
  const env = newLm(); const t = makeTool(env);
  const r = await call(t, { action: 'fetch', repo: 'acme/split-missing', files: ['m-Q4-00001-of-00003.gguf'] });
  assert.match(r.out, /^Not started: m-Q4 is a split file of 3 parts, but the repository does not have part m-Q4-00002-of-00003\.gguf/); assert.equal(r.cards.length, 0);
  const q = await call(t, { action: 'fetch', repo: 'acme/split-missing', quant: 'Q4' });
  assert.match(q.out, /does not have part m-Q4-00002-of-00003\.gguf/);
  const list = await fetchLib.listRepo('acme/split-missing', { base, allowHttp: true });
  assert.match(fetchLib.pickFiles(list, { files: ['m-Q4-00003-of-00003.gguf'] }).error, /part m-Q4-00002-of-00003\.gguf/);
  assert.equal(fetchLib.pickFiles(list, { files: ['one-Q4_K_M.gguf'] }).picked.length, 1);
  const ok = await call(t, { action: 'fetch', repo: 'acme/split-ok', files: ['ok-Q4-00002-of-00002.gguf'] }, { answer: 'Cancel' });
  assert.equal(ok.cards.length, 1); assert.match(row(ok.cards[0], 'Files'), /ok-Q4-00001-of-00002\.gguf/); assert.match(row(ok.cards[0], 'Files'), /ok-Q4-00002-of-00002\.gguf/);
  assert.doesNotMatch(row(ok.cards[0], 'Files'), /README/);
});

test('no README: only .gguf and .ninfer files are picked, the script refuses README.md, and the log says every file is checked', async () => {
  const list = await fetchLib.listRepo('acme/tiny-GGUF', { base, allowHttp: true });
  const p = fetchLib.pickFiles(list, { files: ['tiny-Q8_0.gguf'] });
  assert.deepEqual(p.picked.map((x) => x.name), ['tiny-Q8_0.gguf']); assert.equal(p.total, Q8.length);
  assert.ok(p.picked.every((x) => /^[0-9a-f]{64}$/.test(x.sha256) && !x.noHash));
  assert.ok(!fetchLib.pickFiles(list, { quant: 'tiny' }).picked.some((x) => /readme/i.test(x.name)));
  assert.match(fetchLib.pickFiles(list, { files: ['README.md'] }).error, /only \.gguf and \.ninfer/);
  const spec = specFor('acme/tiny-GGUF', ['tiny-Q8_0.gguf'], fresh('noreadme')); spec.files.push({ path: 'README.md', name: 'README.md', size: 7, sha256: null });
  await assert.rejects(fetchLib.runSpec(spec, quiet), /refused file name: README\.md/);
  const lines = []; await fetchLib.runSpec(specFor('acme/tiny-GGUF', ['tiny-Q8_0.gguf'], fresh('logsha')), { ...quiet, log: (l) => lines.push(l) });
  assert.ok(lines.some((l) => /Every file is checked against its published SHA-256/.test(l)));
});

// ── registration when the job ends ───────────────────────────────────────────────────────────────────
let jobSeq = 0;
/** A finished download's files plus its pending record bound to a job id (what fetch does after run() returned the id). */
function pendingFor(env, { id = 'tiny', repo = 'acme/tiny-GGUF', names = ['tiny-Q4_K_M.gguf'], register = true, jobId = `jb${++jobSeq}`, dataDir = env.data } = {}) {
  const dest = path.join(env.models, repo.replace('/', '--'));
  fs.mkdirSync(dest, { recursive: true });
  const spec = specFor(repo, names, dest, register ? { register: { id, name: 'Tiny', agent: 'maestro', user: 'owner-1' } } : {});
  for (const f of spec.files) fs.writeFileSync(path.join(dest, f.name), REPOS[repo].files[names.find((n) => path.basename(n) === f.name)]);
  const specFile = files.writeSpec(dataDir, spec);
  const record = files.bindJob(dataDir, jobId, spec, specFile);
  return { specFile, record, jobId, dest, command: 'node something-that-names-no-record' };
}
const lmEntry = (id) => journal.list({ limit: 500 }).find((e) => e.store === 'localmodels' && e.key === `localmodels.${id}`);

test('a finished download job registers the model as the owner confirmed (journal "localmodels", by the lead, with Undo); the record is used up; the notice says so', () => {
  const env = newLm(); const p = pendingFor(env);
  const emitted = [];
  const note = files.jobFinished({ id: p.jobId, status: 'finished', exitCode: 0, owner: 'maestro', command: p.command }, { dataDir: env.data, models: env.lm, emit: (ids) => emitted.push(...ids), rediscover: () => Promise.resolve(), fit: { freeGpu: () => null } });
  assert.match(note, /^Added as local\/tiny, as the owner confirmed on the fetch card\./);
  assert.match(note, /Undo/);
  const m = env.lm.models.get('tiny');
  assert.ok(m); assert.equal(m.engine, 'llama.cpp'); assert.equal(m.name, 'Tiny'); assert.equal(m.path, path.join(p.dest, 'tiny-Q4_K_M.gguf'));
  const e = lmEntry('tiny');
  assert.ok(e, 'journal entry'); assert.equal(e.who.kind, 'lead'); assert.equal(e.who.agent, 'maestro'); assert.equal(e.who.user, 'owner-1'); assert.equal(e.restorable, true);
  assert.deepEqual(emitted, [e.id], 'the strip is told');
  assert.equal(fs.existsSync(p.specFile), false, 'the spec file is gone'); assert.equal(fs.existsSync(p.record), false, 'the pending record is gone');
  assert.equal(files.jobFinished({ id: p.jobId, status: 'finished', exitCode: 0, owner: 'maestro', command: p.command }, { dataDir: env.data, models: env.lm }), '', 'a second call does nothing (idempotent)');
  assert.equal(journal.list({ limit: 500 }).filter((x) => x.store === 'localmodels' && x.key === 'localmodels.tiny').length, 1, 'registered once');
});

test('registration finds its record by the job id only: the command text (also one with a home folder with spaces and quotes) is never parsed', () => {
  const env = newLm();
  const spaced = path.join(env.dir, 'my home folder', "it's data"); fs.mkdirSync(spaced, { recursive: true });
  const p = pendingFor(env, { id: 'spaced', dataDir: spaced });
  const command = `'${process.execPath}' '${path.join(inst.lib, 'model-fetch.js')}' '${p.specFile.replace(/'/g, "'\\''")}'`;
  // a job with another id, whatever its command says, finds nothing and leaves the record alone
  assert.equal(files.jobFinished({ id: 'other', status: 'finished', exitCode: 0, owner: 'maestro', command }, { dataDir: spaced, models: env.lm }), '');
  assert.equal(env.lm.models.get('spaced'), null); assert.equal(fs.existsSync(p.record), true);
  // an id that is not a plain id never reaches a file name
  assert.equal(files.jobFinished({ id: '../x', status: 'finished', exitCode: 0, command }, { dataDir: spaced, models: env.lm }), '');
  const note = files.jobFinished({ id: p.jobId, status: 'finished', exitCode: 0, owner: 'maestro', command: 'echo no path here' }, { dataDir: spaced, models: env.lm, rediscover: () => Promise.resolve(), fit: { freeGpu: () => null } });
  assert.match(note, /Added as local\/spaced/); assert.ok(env.lm.models.get('spaced'));
});

test('no registration for a failed, cancelled or timed-out job, a job of another folder, a taken id, or a download of several models; the record is still used up', () => {
  const env = newLm();
  for (const [status, exitCode] of [['failed', 1], ['cancelled', null], ['timed_out', null], ['lost', null]]) {
    const p = pendingFor(env, { id: `x-${status}` });
    const note = files.jobFinished({ id: p.jobId, status, exitCode, owner: 'maestro', command: p.command }, { dataDir: env.data, models: env.lm });
    assert.match(note, /was not added because the download did not finish/);
    assert.equal(env.lm.models.get(`x-${status}`), null); assert.equal(fs.existsSync(p.specFile), false); assert.equal(fs.existsSync(p.record), false);
  }
  // a job that has nothing to do with models; a record outside <data>/model-fetch is never read, whatever a command names
  assert.equal(files.jobFinished({ id: 'plain', status: 'finished', exitCode: 0, command: 'echo hi' }, { dataDir: env.data, models: env.lm }), '');
  const other = fresh('other'); const outside = path.join(other, 's.json'); fs.writeFileSync(outside, JSON.stringify({ register: { id: 'sneaky' }, dest: other, files: [] }));
  assert.equal(files.jobFinished({ id: 'plain2', status: 'finished', exitCode: 0, command: `node /x/model-fetch.js '${outside}'` }, { dataDir: env.data, models: env.lm }), '');
  assert.equal(env.lm.models.get('sneaky'), null); assert.equal(fs.existsSync(outside), true, 'a record outside the folder is never read or deleted');
  // the id was taken while the download ran
  const p2 = pendingFor(env, { id: 'late' });
  env.lm.models.upsert({ id: 'late', engine: 'command', cmd: `${process.execPath} --port \${PORT}` });
  assert.match(files.jobFinished({ id: p2.jobId, status: 'finished', exitCode: 0, command: p2.command }, { dataDir: env.data, models: env.lm }), /was not added: a local model with that id exists now/);
  // several models in one download: not guessed
  const p3 = pendingFor(env, { id: 'many', names: ['tiny-Q4_K_M.gguf', 'tiny-Q8_0.gguf'] });
  assert.match(files.jobFinished({ id: p3.jobId, status: 'finished', exitCode: 0, command: p3.command }, { dataDir: env.data, models: env.lm }), /more than one model/);
  // a download with no id registers nothing and says nothing
  const p4 = pendingFor(env, { register: false });
  assert.equal(files.jobFinished({ id: p4.jobId, status: 'finished', exitCode: 0, command: p4.command }, { dataDir: env.data, models: env.lm }), '');
  assert.equal(fs.existsSync(p4.record), false);
});

test('a split file registers its first part; a projector file is set as the vision projector', () => {
  const env = newLm();
  const b = files.entryFromSpec({ dest: '/m/d', register: { id: 's', name: 'S' }, files: [{ name: 'big-Q6_K-00002-of-00002.gguf' }, { name: 'big-Q6_K-00001-of-00002.gguf' }, { name: 'mmproj-F16.gguf' }, { name: 'README.md' }] });
  assert.deepEqual(b.rec, { id: 's', name: 'S', engine: 'llama.cpp', path: '/m/d/big-Q6_K-00001-of-00002.gguf', mmproj: '/m/d/mmproj-F16.gguf' });
  assert.deepEqual(files.entryFromSpec({ dest: '/m/d', register: { id: 'n' }, files: [{ name: 'x.ninfer' }] }).rec, { id: 'n', name: 'n', engine: 'ninfer', path: '/m/d/x.ninfer' });
  assert.ok(env);
});

test('lib/jobs _finish calls the hook once as a job ends, before the notice is built: the notice carries the registration sentence (also for a job found ended after a restart)', async () => {
  const env = newLm();
  const jobsDir = path.join(fresh('jobs'), 'a home with spaces');   // the runner's data folder has spaces in its path
  fs.mkdirSync(jobsDir, { recursive: true });
  // the runner's default hook is lib/model-files jobFinished on ITS data dir: the record, bound to the job id, lives in <runner data>/model-fetch
  const p = pendingFor(env, { id: 'viajob', jobId: 'abc123', dataDir: jobsDir });
  const command = `'${process.execPath}' '${path.join(inst.lib, 'model-fetch.js')}' '${p.specFile}'`;
  const notes = [];
  const r = new JobRunner({ dataDir: jobsDir, notify: async () => {}, spawnMode: 'setsid', onFinish: (j) => { const s = files.jobFinished(j, { dataDir: jobsDir, models: env.lm, rediscover: () => Promise.resolve(), fit: { freeGpu: () => null } }); notes.push(s); return s; } });
  const j = { id: 'abc123', name: 'download tiny-GGUF', owner: 'maestro', command, cwd: p.dest, startedAt: new Date().toISOString(), status: 'running' };
  r.jobs.set(j.id, j);
  r._finish(j, { status: 'finished', exitCode: 0 });
  assert.equal(notes.length, 1);
  assert.match(j.note, /Added as local\/viajob/);
  assert.ok(env.lm.models.get('viajob'));
  assert.match(r.pending[0].message, /Added as local\/viajob/, 'the notice the lead gets');
  // the DEFAULT hook (no onFinish) with a data folder with spaces: found by job id; a second finish of the same job (a restart that finds it ended) does nothing more
  const spacedRun = path.join(fresh('jobs-default'), 'my home dir'); fs.mkdirSync(spacedRun, { recursive: true });
  const pd = pendingFor(env, { id: 'dflt', jobId: 'dd0001', dataDir: spacedRun });
  const rd = new JobRunner({ dataDir: spacedRun, notify: async () => {}, spawnMode: 'setsid', log: () => {} });
  const jd = { id: 'dd0001', name: 'download x', owner: 'maestro', command: `'${process.execPath}' '${path.join(inst.lib, 'model-fetch.js')}' '${pd.specFile}'`, cwd: pd.dest, startedAt: new Date().toISOString(), status: 'running' };
  rd.jobs.set(jd.id, jd);
  rd._finish(jd, { status: 'failed', exitCode: 1 });
  assert.match(jd.note, /local\/dflt was not added because the download did not finish/);
  assert.equal(fs.existsSync(pd.record), false);
  const noteBefore = jd.note; rd._finish(jd, { status: 'failed', exitCode: 1 });
  assert.equal(jd.note, noteBefore, 'finalized once');
  // a hook that throws never stops the job from ending
  const r2 = new JobRunner({ dataDir: fresh('jobs2'), notify: async () => {}, spawnMode: 'setsid', onFinish: () => { throw new Error('boom'); }, log: () => {} });
  const j2 = { id: 'def456', name: 'x', owner: 'maestro', command: 'echo', cwd: '/', startedAt: new Date().toISOString(), status: 'running' };
  r2.jobs.set(j2.id, j2); r2._finish(j2, { status: 'finished', exitCode: 0 });
  assert.equal(j2.status, 'finished'); assert.equal(r2.pending.length, 1);
  // the default hook (no onFinish) is the model-files one and ignores any other job
  const r3 = new JobRunner({ dataDir: fresh('jobs3'), notify: async () => {}, spawnMode: 'setsid', log: () => {} });
  const j3 = { id: 'ghi789', name: 'x', owner: 'maestro', command: 'echo hi', cwd: '/', startedAt: new Date().toISOString(), status: 'running' };
  r3.jobs.set(j3.id, j3); r3._finish(j3, { status: 'finished', exitCode: 0 });
  assert.equal(j3.note, undefined);
});

// ── files ────────────────────────────────────────────────────────────────────────────────────────────
function seedFolder(env) {
  const w = (rel, n) => { const p = path.join(env.models, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(n, 1)); return p; };
  return {
    used: w('acme--a/a-Q4_K_M.gguf', 4000), proj: w('acme--a/mmproj-a.gguf', 1000), loose: w('b-Q8_0.gguf', 2500000), shard1: w('acme--s/s-00001-of-00002.gguf', 300), shard2: w('acme--s/s-00002-of-00002.gguf', 200), part: w('acme--c/c.gguf.part', 50),
  };
}
test('files: name, size and which local model uses each file, or "not used" (no card); a split file is used by its model in every part', async () => {
  const env = newLm(); const p = seedFolder(env); const t = makeTool(env);
  env.lm.models.upsert({ id: 'alpha', engine: 'llama.cpp', path: p.used, mmproj: p.proj });
  env.lm.models.upsert({ id: 'split', engine: 'llama.cpp', path: p.shard1 });
  const r = await call(t, { action: 'files' });
  assert.equal(r.cards.length, 0);
  const out = JSON.parse(r.out);
  assert.equal(out.folder, env.models); assert.equal(out.removedFolder, env.removed); assert.equal(out.removedKeptDays, 7);
  const by = Object.fromEntries(out.files.map((f) => [f.name, f]));
  assert.equal(by[path.join('acme--a', 'a-Q4_K_M.gguf')].usedBy, 'alpha');
  assert.equal(by[path.join('acme--a', 'mmproj-a.gguf')].usedBy, 'alpha');
  assert.equal(by['b-Q8_0.gguf'].usedBy, 'not used'); assert.equal(by['b-Q8_0.gguf'].size, '2.5 MB');
  assert.equal(by[path.join('acme--s', 's-00001-of-00002.gguf')].usedBy, 'split');
  assert.equal(by[path.join('acme--s', 's-00002-of-00002.gguf')].usedBy, 'split', 'the other part of the split file');
  assert.equal(by[path.join('acme--c', 'c.gguf.part')].note, 'partial download');
  assert.ok(!JSON.stringify(out).includes(inst.root) || out.folder.startsWith(tmp), 'only the models folder path is shown');
  // an empty / missing folder
  const empty = newLm();
  assert.deepEqual(JSON.parse((await call(makeTool(empty), { action: 'files' })).out).files, []);
});

// ── remove_file ──────────────────────────────────────────────────────────────────────────────────────
test('remove_file: a card, Confirm MOVES the file into removed/ beside the models folder (never a delete); only a file no model uses; Undo moves it back', async () => {
  const env = newLm(); const p = seedFolder(env); const t = makeTool(env);
  env.lm.models.upsert({ id: 'alpha', engine: 'llama.cpp', path: p.used });
  const rel = 'b-Q8_0.gguf';
  // a file a model uses, a missing one, a path out of the folder, a folder, the shard of a used split file
  assert.match((await call(t, { action: 'remove_file', file: path.join('acme--a', 'a-Q4_K_M.gguf') })).out, /is used by the local model alpha/);
  assert.match((await call(t, { action: 'remove_file', file: 'nope.gguf' })).out, /no file called nope\.gguf/);
  assert.match((await call(t, { action: 'remove_file', file: '../data/x' })).out, /relative to the models folder/);
  assert.match((await call(t, { action: 'remove_file', file: '/etc/passwd' })).out, /relative to the models folder/);
  assert.match((await call(t, { action: 'remove_file', file: 'acme--a' })).out, /not a plain file/);
  assert.ok(fs.existsSync(p.used));
  // Cancel: nothing moves
  let r = await call(t, { action: 'remove_file', file: rel }, { answer: 'Cancel' });
  assert.match(r.out, /Not removed: the person did not confirm/); assert.ok(fs.existsSync(path.join(env.models, rel)));
  const c = r.cards[0];
  assert.equal(c.question, `Remove the model file ${rel}?`);
  assert.deepEqual(c.change.details.map((d) => d.label), ['File', 'Size', 'Used by', 'Moved to', 'Kept for']);
  assert.equal(row(c, 'Moved to'), env.removed); assert.match(row(c, 'Kept for'), /7 days/);
  // Confirm
  r = await call(t, { action: 'remove_file', file: rel });
  assert.match(r.out, /Moved b-Q8_0\.gguf \(2\.5 MB\) into the removed folder/); assert.match(r.out, /Undo is in the chat/);
  assert.equal(fs.existsSync(path.join(env.models, rel)), false);
  assert.equal(fs.statSync(path.join(env.removed, rel)).size, 2500000, 'moved, not deleted');
  assert.equal(r.emitted.length, 1);
  const e = journal.get(r.emitted[0]);
  assert.equal(e.store, 'modelfiles'); assert.equal(e.key, `modelfiles.${rel}`); assert.equal(e.who.kind, 'lead'); assert.equal(e.restorable, true);
  assert.ok(journal.list({ limit: 50 }).find((x) => x.id === e.id), 'the strip reads it from the journal list');
  const shown = journal.viewEntry(e);
  assert.equal(shown.name, `Model file ${rel}`); assert.equal(shown.before, 'in the models folder'); assert.equal(shown.after, 'moved to the removed folder');
  // Undo moves it back
  const back = journal.restore(e.id, { isAdmin: true, isAdminSession: true, user: 'owner-1' });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.equal(fs.statSync(path.join(env.models, rel)).size, 2500000);
  assert.equal(fs.existsSync(path.join(env.removed, rel)), false);
  // a second Undo of the same entry finds it changed since: left alone
  const again = journal.restore(e.id, { isAdmin: true, isAdminSession: true });
  assert.equal(again.ok, false); assert.equal(again.status, 409);
  // a member can never put it back
  const r2 = await call(t, { action: 'remove_file', file: rel });
  const denied = journal.restoreFor(r2.emitted[0], { user: 'sam', isAdmin: false });
  assert.equal(denied.ok, false); assert.equal(denied.status, 403);
  // Undo does not overwrite a file that is in the models folder again
  fs.writeFileSync(path.join(env.models, rel), 'new');
  const clash = journal.restore(r2.emitted[0], { isAdmin: true, isAdminSession: true });
  assert.equal(clash.ok, false);
  assert.equal(fs.readFileSync(path.join(env.models, rel), 'utf8'), 'new'); assert.ok(fs.existsSync(path.join(env.removed, rel)));
});

test('the trash is the hub-owned <models>/.removed (never a sibling folder); a name already in it gets another name; the manifest lists what was moved and when; .removed is not listed as models', async () => {
  const env = newLm(); seedFolder(env); const t = makeTool(env);
  fs.mkdirSync(env.removed, { recursive: true }); fs.writeFileSync(path.join(env.removed, 'b-Q8_0.gguf'), 'old');
  const r = await call(t, { action: 'remove_file', file: 'b-Q8_0.gguf' });
  assert.match(r.out, /Moved b-Q8_0\.gguf/);
  assert.equal(fs.readFileSync(path.join(env.removed, 'b-Q8_0.gguf'), 'utf8'), 'old', 'the earlier file is untouched');
  assert.equal(fs.existsSync(path.join(env.dir, 'removed')), false, 'no sibling folder is made');
  const e = journal.get(r.emitted[0]);
  assert.notEqual(e.after.movedAs, 'b-Q8_0.gguf');
  const man = files.readManifest(env.removed);
  assert.equal(man.items.length, 1); assert.equal(man.items[0].movedAs, e.after.movedAs); assert.equal(man.items[0].name, 'b-Q8_0.gguf');
  assert.ok(Math.abs(man.items[0].movedAt - Date.now()) < 60000, 'the removal time is recorded');
  const listed = JSON.parse((await call(t, { action: 'files' })).out).files.map((f) => f.name);
  assert.ok(!listed.some((n) => n.includes('.removed')), 'the hub\'s trash is not a model file');
  assert.equal(journal.restore(e.id, { isAdmin: true, isAdminSession: true }).ok, true);
  assert.deepEqual(files.readManifest(env.removed).items, [], 'Undo takes it out of the manifest');
  // a name that is not in the manifest is never put back by an Undo
  const r2 = await call(t, { action: 'remove_file', file: 'b-Q8_0.gguf' });
  fs.writeFileSync(path.join(env.removed, 'manifest.json'), JSON.stringify({ version: 1, items: [] }));
  const lost = journal.restore(r2.emitted[0], { isAdmin: true, isAdminSession: true });
  assert.equal(lost.ok, false); assert.ok(fs.existsSync(path.join(env.removed, journal.get(r2.emitted[0]).after.movedAs)), 'left where it is');
  // remove_file never takes a path inside .removed
  assert.match((await call(t, { action: 'remove_file', file: path.join('.removed', 'b-Q8_0.gguf') })).out, /not a model file/);
});

test('remove_file takes a bare file name when exactly one file in the models folder has it; two or more: the full name as files shows it is asked for', async () => {
  const env = newLm(); const t = makeTool(env);
  const w = (rel) => { const p = path.join(env.models, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'); return p; };
  w('acme--a/only-one.gguf'); w('acme--a/twin.gguf'); w('acme--b/twin.gguf');
  const one = await call(t, { action: 'remove_file', file: 'only-one.gguf' });
  assert.match(one.out, /Moved acme--a[\\/]only-one\.gguf/); assert.equal(one.cards[0].question, `Remove the model file ${path.join('acme--a', 'only-one.gguf')}?`);
  assert.equal(fs.existsSync(path.join(env.models, 'acme--a', 'only-one.gguf')), false);
  const two = await call(t, { action: 'remove_file', file: 'twin.gguf' });
  assert.match(two.out, /2 files are called twin\.gguf/); assert.match(two.out, /full name as files shows it/); assert.equal(two.cards.length, 0);
  assert.ok(fs.existsSync(path.join(env.models, 'acme--a', 'twin.gguf')) && fs.existsSync(path.join(env.models, 'acme--b', 'twin.gguf')));
  const full = await call(t, { action: 'remove_file', file: path.join('acme--b', 'twin.gguf') });
  assert.match(full.out, /Moved acme--b[\\/]twin\.gguf/);
});

test('symlinks: remove_file and restore refuse a link anywhere between the models folder and the file; the models folder itself may be a link', async () => {
  const env = newLm(); const t = makeTool(env);
  const outside = fresh('outside'); fs.writeFileSync(path.join(outside, 'secret.gguf'), 'secret');
  fs.mkdirSync(env.models, { recursive: true });
  fs.symlinkSync(path.join(outside, 'secret.gguf'), path.join(env.models, 'link.gguf'));        // a linked file
  fs.symlinkSync(outside, path.join(env.models, 'linkdir'));                                       // a linked folder
  let r = await call(t, { action: 'remove_file', file: 'link.gguf' });
  assert.match(r.out, /link/); assert.equal(r.cards.length, 0); assert.ok(fs.existsSync(path.join(outside, 'secret.gguf')));
  r = await call(t, { action: 'remove_file', file: path.join('linkdir', 'secret.gguf') });
  assert.match(r.out, /linkdir is a link/); assert.equal(r.cards.length, 0); assert.ok(fs.existsSync(path.join(outside, 'secret.gguf')));
  // restore: the folder the file came from became a link
  fs.mkdirSync(path.join(env.models, 'acme--z')); fs.writeFileSync(path.join(env.models, 'acme--z', 'f.gguf'), 'f');
  r = await call(t, { action: 'remove_file', file: path.join('acme--z', 'f.gguf') });
  assert.match(r.out, /Moved/);
  fs.rmdirSync(path.join(env.models, 'acme--z')); fs.symlinkSync(outside, path.join(env.models, 'acme--z'));
  const back = journal.restore(r.emitted[0], { isAdmin: true, isAdminSession: true });
  assert.equal(back.ok, false); assert.equal(fs.existsSync(path.join(outside, 'f.gguf')), false, 'nothing was written through the link');
  fs.unlinkSync(path.join(env.models, 'acme--z'));
  assert.equal(journal.restore(r.emitted[0], { isAdmin: true, isAdminSession: true }).ok, true, 'with the link gone the restore works');
  // .removed itself a link: remove_file refuses, expire deletes nothing
  const env2 = newLm(); fs.mkdirSync(env2.models, { recursive: true }); fs.writeFileSync(path.join(env2.models, 'g.gguf'), 'g');
  const elsewhere = fresh('elsewhere'); fs.symlinkSync(elsewhere, env2.removed);
  const r2 = await call(makeTool(env2), { action: 'remove_file', file: 'g.gguf' });
  assert.match(r2.out, /Not removed/); assert.ok(fs.existsSync(path.join(env2.models, 'g.gguf'))); assert.deepEqual(fs.readdirSync(elsewhere), []);
  // the models folder is a link: it is resolved once and works
  const env3 = newLm(); const realModels = fresh('realmodels'); fs.writeFileSync(path.join(realModels, 'h.gguf'), 'h');
  fs.symlinkSync(realModels, env3.models);
  const r3 = await call(makeTool(env3), { action: 'remove_file', file: 'h.gguf' });
  assert.match(r3.out, /Moved h\.gguf/); assert.ok(fs.existsSync(path.join(realModels, '.removed')));
  assert.equal(journal.restore(r3.emitted[0], { isAdmin: true, isAdminSession: true }).ok, true);
  assert.ok(fs.existsSync(path.join(realModels, 'h.gguf')));
});

test('"used by a local model" compares canonical paths: a symlinked entry (its path, projector, draft or a shard) still protects its target', async () => {
  const env = newLm(); const t = makeTool(env);
  const w = (rel, n = 10) => { const p = path.join(env.models, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(n, 1)); return p; };
  const target = w('acme--q/real.gguf'), proj = w('acme--q/mmproj-real.gguf'), draft = w('acme--q/draft.gguf'), free = w('acme--q/free.gguf');
  w('acme--s/s-00001-of-00002.gguf'); const shard2 = w('acme--s/s-00002-of-00002.gguf');
  const links = fresh('links');
  const ln = (name, to) => { const p = path.join(links, name); fs.symlinkSync(to, p); return p; };
  env.lm.models.upsert({ id: 'viaLink', engine: 'llama.cpp', path: ln('m.gguf', target), mmproj: ln('p.gguf', proj), draft: ln('d.gguf', draft) });
  fs.symlinkSync(path.join(env.models, 'acme--s'), path.join(links, 'sdir'));
  env.lm.models.upsert({ id: 'viaShardDir', engine: 'llama.cpp', path: path.join(links, 'sdir', 's-00001-of-00002.gguf') });
  const by = Object.fromEntries(JSON.parse((await call(t, { action: 'files' })).out).files.map((f) => [f.name, f.usedBy]));
  assert.equal(by[path.join('acme--q', 'real.gguf')], 'viaLink'); assert.equal(by[path.join('acme--q', 'mmproj-real.gguf')], 'viaLink'); assert.equal(by[path.join('acme--q', 'draft.gguf')], 'viaLink');
  assert.equal(by[path.join('acme--q', 'free.gguf')], 'not used');
  assert.equal(by[path.join('acme--s', 's-00002-of-00002.gguf')], 'viaShardDir', 'every shard of a split model through a linked folder');
  assert.match((await call(t, { action: 'remove_file', file: path.join('acme--q', 'real.gguf') })).out, /is used by the local model viaLink/);
  assert.match((await call(t, { action: 'remove_file', file: path.join('acme--s', 's-00002-of-00002.gguf') })).out, /is used by the local model viaShardDir/);
  assert.ok(fs.existsSync(target) && fs.existsSync(shard2) && fs.existsSync(free));
});

// ── the hourly expiry ────────────────────────────────────────────────────────────────────────────────
test('expire deletes ONLY the files the manifest lists, at their recorded removal time + the keep days; anything else (also an old file the person put there) is never deleted', () => {
  const env = newLm(); seedFolder(env);
  const now = Date.now(), day = 86400000;
  fs.mkdirSync(env.removed, { recursive: true });
  const put = (rel, ageDays) => { const p = path.join(env.removed, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'); const t = new Date(now - 400 * day); fs.utimesSync(p, t, t); return { p, movedAs: rel, name: rel, movedAt: now - ageDays * day }; };
  const old = put('old.gguf', 8), older = put('sub/older.gguf', 30), young = put('young.gguf', 6.5), edge = put('edge.gguf', 6.99);
  // files in .removed that the hub did not move there: ancient, but not in the manifest
  const own = path.join(env.removed, 'persons-own-old-model.gguf'); fs.writeFileSync(own, 'mine'); fs.utimesSync(own, new Date(now - 900 * day), new Date(now - 900 * day));
  const sibling = path.join(env.dir, 'removed'); fs.mkdirSync(sibling); fs.writeFileSync(path.join(sibling, 'theirs.gguf'), 'theirs'); fs.utimesSync(path.join(sibling, 'theirs.gguf'), new Date(now - 900 * day), new Date(now - 900 * day));
  // entries that must never delete anything: a path out of the folder, a link in .removed, an entry with no file
  const victim = path.join(env.dir, 'victim.gguf'); fs.writeFileSync(victim, 'v');
  fs.symlinkSync(victim, path.join(env.removed, 'linked.gguf'));
  const bad = [{ name: 'x', movedAs: '../victim.gguf', movedAt: now - 99 * day }, { name: 'linked.gguf', movedAs: 'linked.gguf', movedAt: now - 99 * day }, { name: 'gone.gguf', movedAs: 'gone.gguf', movedAt: now - 99 * day }];
  fs.writeFileSync(path.join(env.removed, 'manifest.json'), JSON.stringify({ version: 1, items: [old, older, young, edge, ...bad].map(({ name, movedAs, movedAt }) => ({ name, movedAs, movedAt })) }));
  const deleted = files.expire({ state: env.lm.state(), now: () => now });
  assert.deepEqual(deleted.sort(), ['old.gguf', path.join('sub', 'older.gguf')].sort());
  assert.equal(fs.existsSync(old.p), false); assert.equal(fs.existsSync(older.p), false);
  assert.ok(fs.existsSync(young.p)); assert.ok(fs.existsSync(edge.p));
  assert.ok(fs.existsSync(own), 'a file that is not in the manifest is never deleted, however old');
  assert.ok(fs.existsSync(path.join(sibling, 'theirs.gguf')), 'a sibling folder called removed is never looked at');
  assert.ok(fs.existsSync(victim), 'a path out of the folder is never deleted'); assert.ok(fs.lstatSync(path.join(env.removed, 'linked.gguf')).isSymbolicLink());
  assert.equal(fs.existsSync(path.join(env.removed, 'sub')), false, 'the emptied sub folder goes');
  assert.deepEqual(files.readManifest(env.removed).items.map((x) => x.movedAs).sort(), ['edge.gguf', 'young.gguf']);
  assert.equal(fs.readdirSync(env.models).length > 0, true, 'the models folder is never touched');
  // the keep days are a setting
  env.lm.update({ removedKeepDays: 1 });
  assert.deepEqual(files.expire({ state: env.lm.state(), now: () => now }).sort(), ['edge.gguf', 'young.gguf']);
  assert.ok(fs.existsSync(own));
  // nothing happens when there is no .removed folder, and a .removed with no manifest deletes nothing
  assert.deepEqual(files.expire({ state: newLm().lm.state() }), []);
  const noMan = newLm(); fs.mkdirSync(noMan.removed, { recursive: true }); fs.writeFileSync(path.join(noMan.removed, 'a.gguf'), 'a'); fs.utimesSync(path.join(noMan.removed, 'a.gguf'), new Date(now - 900 * day), new Date(now - 900 * day));
  assert.deepEqual(files.expire({ state: noMan.lm.state(), now: () => now }), []); assert.ok(fs.existsSync(path.join(noMan.removed, 'a.gguf')));
});

test('schedule: an hourly timer (unref\'d) runs expire; stop() ends it', async () => {
  let ticks = 0;
  files.schedule({ tickMs: 20, firstDelayMs: 5, expireFn: () => { ticks++; } });
  await new Promise((r) => setTimeout(r, 120));
  files.stop();
  const at = ticks;
  assert.ok(at >= 3, `ticked ${at} times`);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(ticks, at, 'stopped');
  // a failing expiry never throws out of the timer
  files.schedule({ tickMs: 20, firstDelayMs: 5, expireFn: () => { throw new Error('disk'); }, log: () => {} });
  await new Promise((r) => setTimeout(r, 50));
  files.stop();
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(srv, /require\('\.\/lib\/model-files'\)\.schedule\(\)/, 'wired in server.js');
  assert.ok(srv.indexOf("require('./lib/model-files').schedule()") > srv.indexOf('getMemoryHealth().schedule()'), 'next to the memory-health timer');
});

// ── --fit ────────────────────────────────────────────────────────────────────────────────────────────
function fakeBin(name, helpText, counter) {
  const p = path.join(fresh('bin'), name);
  fs.writeFileSync(p, `#!/bin/sh\necho x >> ${JSON.stringify(counter)}\ncat <<'EOF'\n${helpText}\nEOF\n`, { mode: 0o755 });
  return p;
}
test('--fit detection: `<llama-server> --help` is run once, cached, and only an exact --fit option counts', () => {
  const counter = path.join(fresh('cnt'), 'n'); fs.writeFileSync(counter, '');
  const withFit = fakeBin('llama-server', 'usage: llama-server [options]\n  -fa, --flash-attn [on|off|auto]  flash attention\n  -fit, --fit [on|off]            fit the model to memory\n  --fit-target MiB                margin', counter);
  const withoutFit = fakeBin('llama-server', 'usage: llama-server [options]\n  --fit-target MiB   something else\n  --flash-attn', counter);
  const equalsForm = fakeBin('llama-server', '  --fit=on|off  x', counter);
  assert.equal(files.fitSupported(withFit), true);
  assert.equal(files.fitSupported(withFit), true); assert.equal(files.fitSupported(withFit), true);
  assert.equal(fs.readFileSync(counter, 'utf8').trim().split('\n').length, 1, 'run once, then cached');
  assert.equal(files.fitSupported(withoutFit), false, '--fit-target is not --fit');
  assert.equal(files.fitSupported(equalsForm), true);
  assert.equal(files.fitSupported('/no/such/llama-server'), false);
  assert.equal(files.fitSupported(null), false);
  assert.equal(files.fitSupported('/x', { run: () => '' }), false, 'a binary that is not there never counts');
  // an injected runner (nothing is assumed): help text decides
  const f = path.join(fresh('bin'), 'ls'); fs.writeFileSync(f, '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(files.fitSupported(f, { run: () => '  --fit [on|off]' }), true);
  // free graphics memory: nvidia-smi's lines (MiB) summed; no answer = null
  assert.equal(files.freeGpuBytes({ run: () => '1000\n500\n' }), 1500 * 1048576);
  assert.equal(files.freeGpuBytes({ run: () => { throw new Error('no nvidia-smi'); } }), null);
  assert.equal(files.freeGpuBytes({ run: () => '' }), null);
});

test('add of a model file larger than the free graphics memory, with no extraArgs: "--fit on" when supported, said on the card and in the result; never otherwise', async () => {
  const counter = path.join(fresh('cnt'), 'n'); fs.writeFileSync(counter, '');
  const bin = fakeBin('llama-server', '  -fit, --fit [on|off]  fit', counter);
  const noFitBin = fakeBin('llama-server', '  --flash-attn', counter);
  const big = path.join(fresh('m'), 'big.gguf'); fs.writeFileSync(big, Buffer.alloc(5 * 1048576));   // 5 MiB
  const env = newLm();
  const fit = (free, server) => ({ freeGpu: () => free, llamaServer: () => server, fit: (b) => files.fitSupported(b) });
  // supported and too big (2 MiB free): extraArgs set, said twice
  let t = makeTool(env, { fit: fit(2 * 1048576, bin) });
  let r = await call(t, { action: 'add', id: 'fit-on', model: { engine: 'llama.cpp', path: big } });
  assert.equal(env.lm.models.get('fit-on').extraArgs, '--fit on');
  assert.match(r.out, /"--fit on" is set in the extra arguments/); assert.match(r.out, /larger than the free graphics memory/);
  assert.match(r.cards[0].change.meaning, /--fit on/); assert.match(JSON.stringify(r.cards[0].change), /Saving this stops the local models that are loaded now/); assert.equal(row(r.cards[0], 'Extra arguments'), '--fit on');
  // enough memory, not supported, no GPU answer, extraArgs given, another engine: nothing added
  const cases = [
    ['roomy', fit(64 * 1048576, bin), { engine: 'llama.cpp', path: big }, undefined],
    ['nofit', fit(2 * 1048576, noFitBin), { engine: 'llama.cpp', path: big }, undefined],
    ['nogpu', fit(null, bin), { engine: 'llama.cpp', path: big }, undefined],
    ['mine', fit(2 * 1048576, bin), { engine: 'llama.cpp', path: big, extraArgs: '--no-mmap' }, '--no-mmap'],
  ];
  for (const [id, f, model, want] of cases) {
    t = makeTool(env, { fit: f });
    r = await call(t, { action: 'add', id, model });
    assert.equal(env.lm.models.get(id).extraArgs, want || '', `${id}`);
    assert.doesNotMatch(r.out, /--fit/, id); assert.doesNotMatch(r.cards[0].change.meaning, /--fit/, id);
  }
  // a split file counts every part
  const dir = fresh('shards'); fs.writeFileSync(path.join(dir, 'm-00001-of-00002.gguf'), Buffer.alloc(3 * 1048576)); fs.writeFileSync(path.join(dir, 'm-00002-of-00002.gguf'), Buffer.alloc(3 * 1048576));
  assert.equal(files.modelBytes(path.join(dir, 'm-00001-of-00002.gguf')), 6 * 1048576);
  t = makeTool(env, { fit: fit(4 * 1048576, bin) });
  await call(t, { action: 'add', id: 'split-fit', model: { engine: 'llama.cpp', path: path.join(dir, 'm-00001-of-00002.gguf') } });
  assert.equal(env.lm.models.get('split-fit').extraArgs, '--fit on');
});

// ── the descriptions ─────────────────────────────────────────────────────────────────────────────────
test('the tool text, the zod shape, the hub map line and the docs paragraph say the new actions in plain words', () => {
  assert.deepEqual(lmTool.PARAMETERS.properties.action.enum.slice(-4), ['fetch', 'files', 'remove_file', 'engine_update']);
  for (const k of ['repo', 'files', 'quant', 'name', 'file']) assert.ok(lmTool.PARAMETERS.properties[k], k);
  assert.match(lmTool.DESCRIPTION, /fetch downloads model files from a public Hugging Face repository/);
  assert.match(lmTool.DESCRIPTION, /files lists the models folder/); assert.match(lmTool.DESCRIPTION, /remove_file/); assert.match(lmTool.DESCRIPTION, /--fit on/);
  const z = require(path.join(inst.inst, 'node_modules', 'zod'));
  const shape = z.object(lmTool.zodShape(z));
  assert.equal(shape.safeParse({ action: 'fetch', repo: 'a/b', files: ['x.gguf'], quant: 'Q4_K_M', id: 'x', name: 'X', reason: 'r' }).success, true);
  assert.equal(shape.safeParse({ action: 'remove_file', file: 'x.gguf', reason: 'r' }).success, true);
  assert.equal(shape.safeParse({ action: 'files' }).success, true);
  assert.equal(shape.safeParse({ action: 'fetch', files: 'x.gguf' }).success, false, 'files is a list');
  const map = fs.readFileSync(path.join(__dirname, '..', 'lib', 'hub-map.js'), 'utf8');
  assert.match(map, /fetch downloads model files from a public Hugging Face repository/);
  const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'HUB-MAP.md'), 'utf8');
  assert.match(doc, /`fetch` downloads model files/); assert.match(doc, /`remove_file`/);
  const recs = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'settings-records.json'), 'utf8')).records;
  for (const id of ['OPT-1107', 'OPT-1108']) { const r = recs.find((x) => x.id === id); assert.ok(r, id); assert.equal(r.who, 'admin'); assert.equal(r.lead, 'screen'); }
  assert.deepEqual(execFileSync(process.execPath, ['-e', 'console.log(1)'], { encoding: 'utf8', env: {} }).trim(), '1');
});

// ── --fit and a chosen graphics card ──────────────────────────────────────────────────────────────────
test('free graphics memory of ONE card: nvidia-smi is asked with --id=<uuid>; an automatic entry keeps the sum of all cards', async () => {
  const UID = 'GPU-11111111-2222-3333-4444-555555555555';
  const asked = [];
  const run = (args) => { asked.push(args); return args.some((a) => a.startsWith('--id=')) ? '700\n' : '1000\n500\n'; };
  assert.equal(files.freeGpuBytes({ run }), 1500 * 1048576);
  assert.deepEqual(asked[0], ['--query-gpu=memory.free', '--format=csv,noheader,nounits']);
  assert.equal(files.freeGpuBytes({ run, id: UID }), 700 * 1048576);
  assert.deepEqual(asked[1], [`--id=${UID}`, '--query-gpu=memory.free', '--format=csv,noheader,nounits']);
  assert.equal(files.freeGpuBytes({ run, id: 'not a uuid; rm' }), null, 'a text that is no card UUID is never passed on');
  assert.equal(asked.length, 2);
  assert.equal(files.freeGpuBytes({ run: () => { throw new Error('no such card'); }, id: UID }), null);
});

test('add with a chosen card is compared with that card\'s free memory only, and the note says so; an automatic entry keeps the sum', async () => {
  const UID = 'GPU-11111111-2222-3333-4444-555555555555';
  const counter = path.join(fresh('cnt'), 'n'); fs.writeFileSync(counter, '');
  const bin = fakeBin('llama-server', '  -fit, --fit [on|off]  fit', counter);
  const big = path.join(fresh('m'), 'big.gguf'); fs.writeFileSync(big, Buffer.alloc(5 * 1048576));   // 5 MiB
  // two cards of 4 MiB free each (8 MiB together): the file fits the sum, not the one card
  const perCard = { run: (args) => (args.some((a) => a.startsWith('--id=')) ? '4\n' : '4\n4\n') };
  const fitOf = (rec) => files.fitFor(rec, { llamaServer: () => bin, fit: (b) => files.fitSupported(b), run: perCard.run });
  assert.equal(fitOf({ engine: 'llama.cpp', path: big }), null, 'automatic: 8 MiB free together, the 5 MiB file fits');
  const f = fitOf({ engine: 'llama.cpp', path: big, gpu: UID });
  assert.equal(f.args, '--fit on');
  assert.match(f.note, /larger than the free memory of its graphics card \(/);
  assert.doesNotMatch(f.note, /free graphics memory/);
  // the injected freeGpu gets the card
  let got = 'unset';
  files.fitFor({ engine: 'llama.cpp', path: big, gpu: UID }, { freeGpu: (g) => { got = g; return 1; }, llamaServer: () => bin, fit: () => true });
  assert.equal(got, UID);
  files.fitFor({ engine: 'llama.cpp', path: big }, { freeGpu: (g) => { got = g; return 1; }, llamaServer: () => bin, fit: () => true });
  assert.equal(got, null);
  // through the tool: the card's free memory is the one that counts
  const env = newLm();
  const t = makeTool(env, { fit: { freeGpu: (g) => (g ? 2 * 1048576 : 64 * 1048576), llamaServer: () => bin, fit: (b) => files.fitSupported(b) } });
  const auto = await call(t, { action: 'add', id: 'fit-auto', model: { engine: 'llama.cpp', path: big } });
  assert.equal(env.lm.models.get('fit-auto').extraArgs, '', auto.out);
});
