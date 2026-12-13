'use strict';
// PDF and scan tools in the agent sandbox image: the Dockerfile installs them, an image built from an older Dockerfile
// shows as out of date (hash label), the build passes the label, and boxed agents are told about the tools.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
if (!process.env.HUB_HOME) { process.env.HUB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-pdf-home-')); }
const { createSandbox, createBuildStarter, shouldAutoRebuild, maybeAutoRebuild } = require('../lib/sandbox');
const { createReadiness } = require('../lib/readiness');
const { boxToolsNote, BOX_PDF_LINE } = require('../lib/box-guidance');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const crypto = require('crypto');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function rigWith(dockerfileText, labelOnImage, image) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-pdf-'));
  const file = path.join(dir, 'Dockerfile');
  fs.writeFileSync(file, dockerfileText);
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    if (args[0] === 'image' && args[1] === 'inspect') {
      // like Docker with `--format '{{json .Config.Labels}}'`: a map of labels, or null for an image with none; a template that indexes a label would fail here
      if (args.includes('--format') && /index \.Config\.Labels/.test(args[args.indexOf('--format') + 1] || '')) throw new Error('template parsing error: map has no entry for key "Labels"');
      const out = labelOnImage === undefined || labelOnImage === null ? 'null' : typeof labelOnImage === 'object' ? JSON.stringify(labelOnImage) : labelOnImage;
      return { stdout: `${out}\n`, stderr: '', code: 0 };
    }
    if (args[0] === 'version') return { stdout: '27\n', stderr: '', code: 0 };
    if (args[0] === 'ps') return { stdout: '', stderr: '', code: 0 };
    return { stdout: '', stderr: '', code: 0 };
  };
  const sb = createSandbox({ docker: run, dockerfile: file, dataDir: dir, log: () => {}, ...(image ? { image } : {}) });
  return { sb, calls, file };
}

test('Dockerfile installs poppler, tesseract (English) and pypdf from the distro, without recommends or pip', () => {
  const d = read('sandbox/Dockerfile');
  for (const p of ['poppler-utils', 'tesseract-ocr', 'tesseract-ocr-eng', 'python3-pypdf']) assert.match(d, new RegExp(`\\b${p}\\b`), p);
  assert.match(d, /--no-install-recommends/);
  assert.doesNotMatch(d, /pip install/);
});

test('Dockerfile installs graphviz on the same apt line as the PDF packages', () => {
  const d = read('sandbox/Dockerfile');
  const line = d.split('\n').find(l => l.includes('poppler-utils')) || '';
  assert.match(line, /\bgraphviz\b/, 'graphviz is on the apt line with the PDF packages');
});

test('status: an image without the label, or with another Dockerfile hash, is out of date; the same hash is not', async () => {
  const text = 'FROM node:22-bookworm-slim\n';
  const lab = (h) => ({ 'hub.dockerfile': h });
  assert.equal((await rigWith(text, lab(sha(text))).sb.status()).imageStale, false);
  assert.equal((await rigWith(text, lab(sha('FROM something-older\n'))).sb.status()).imageStale, true);
  assert.equal((await rigWith(text, {}).sb.status()).imageStale, true, 'labels without ours');
  assert.equal((await rigWith(text, { other: 'x' }).sb.status()).imageStale, true);
  assert.equal((await rigWith(text, 'not json').sb.status()).imageStale, true, 'unreadable output counts as no label');
});

test('status: an image with no labels at all (docker prints null) is built and out of date; the format is the JSON one, not an index template', async () => {
  const text = 'FROM node:22-bookworm-slim\n';
  const none = rigWith(text, null);
  const st = await none.sb.status();
  assert.equal(st.imageReady, true, 'inspect succeeded, so the image exists');
  assert.equal(st.imageStale, true, 'no label: out of date, so the automatic rebuild can fire');
  assert.equal(st.error, null);
  assert.equal(shouldAutoRebuild({ docker: st.docker, anySandboxed: true, imageReady: st.imageReady, imageStale: st.imageStale, buildRunning: false }), true);
  const insp = none.calls.find(a => a[0] === 'image' && a[1] === 'inspect');
  assert.equal(insp[insp.indexOf('--format') + 1], '{{json .Config.Labels}}');
  assert.ok(!insp.join(' ').includes('index'), 'no index template');
  const cur = await rigWith(text, { 'hub.dockerfile': sha(text) }).sb.status();
  assert.equal(cur.imageReady, true); assert.equal(cur.imageStale, false);
  assert.doesNotMatch(read('lib/sandbox.js'), /index \.Config\.Labels/, 'no other place reads the label with an index template');
});

test('status: an inspect that fails (no such image) is still "not built"', async () => {
  const text = 'FROM node:22-bookworm-slim\n';
  const run = async (args) => { if (args[0] === 'image' && args[1] === 'inspect') throw new Error('No such image'); return { stdout: '', stderr: '', code: 0 }; };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-pdf-')); const file = path.join(dir, 'Dockerfile'); fs.writeFileSync(file, text);
  const st = await createSandbox({ docker: run, dockerfile: file, dataDir: dir, log: () => {} }).status();
  assert.equal(st.imageReady, false); assert.match(st.error, /is not built/);
});

test('buildImage passes the Dockerfile hash as an image label', async () => {
  const text = 'FROM node:22-bookworm-slim\n# changed\n';
  const { sb, calls } = rigWith(text, sha(text));
  await sb.buildImage();
  const b = calls.find(a => a[0] === 'build');
  const i = b.indexOf('--label');
  assert.ok(i > 0, 'a --label is passed');
  assert.equal(b[i + 1], `hub.dockerfile=${sha(text)}`);
  assert.equal(sb.dockerfileHash(), sha(text));
});

test('the build job command uses the configured image name and the label; the route and the automatic rebuild share one function', () => {
  const text = 'FROM node:22-bookworm-slim\n';
  const { sb } = rigWith(text, sha(text), 'my-registry.local:5000/custom-box:v7');
  const cmd = sb.buildCommand({ version: '1.2.3;rm' });
  assert.match(cmd, / -t my-registry\.local:5000\/custom-box:v7 sandbox\//);
  assert.ok(!cmd.includes('agent-hub-sandbox'), 'no hard-coded tag');
  assert.ok(cmd.includes(`--label hub.dockerfile=${sha(text)}`));
  assert.ok(cmd.includes('--build-arg CLAUDE_CODE_VERSION=1.2.3rm'), 'version is sanitised');
  const plain = rigWith(text, sha(text)).sb;
  assert.ok(plain.buildCommand().includes(` -t ${plain.IMAGE} sandbox/`));
  const server = read('server.js');
  assert.equal((server.match(/docker build/g) || []).length, 0, 'server.js builds the command only through sandbox.buildCommand');
  assert.match(server, /startSandboxBuildJob\(\{ version: b\.version \}\)/);
  assert.match(server, /start: \(\) => startSandboxBuildJob\(\)/);
});

test('shouldAutoRebuild is true only with docker, a boxed agent, an existing stale image and no build running', () => {
  const all = { docker: true, anySandboxed: true, imageReady: true, imageStale: true, buildRunning: false };
  assert.equal(shouldAutoRebuild(all), true);
  for (const k of ['docker', 'anySandboxed', 'imageReady', 'imageStale']) assert.equal(shouldAutoRebuild({ ...all, [k]: false }), false, k);
  assert.equal(shouldAutoRebuild({ ...all, buildRunning: true }), false, 'buildRunning');
  assert.equal(shouldAutoRebuild(), false);
});

test('maybeAutoRebuild starts the build at most once per start, logs one line, and skips when a condition is missing', async () => {
  const mk = (st, boxed = true) => ({ status: async () => st, isSandboxed: (a) => a.box === true && boxed });
  const stale = { docker: true, imageReady: true, imageStale: true };
  const agents = async () => [{ name: 'a' }, { name: 'b', box: true }];
  let starts = 0; const logs = [];
  const args = (over = {}) => ({ sandbox: mk(stale), agents, buildRunning: async () => false, start: async () => { starts++; }, log: (l) => logs.push(l), state: { tried: false }, ...over });
  // skipped cases do not use up the one try
  const st1 = { tried: false };
  assert.equal(await maybeAutoRebuild(args({ state: st1, sandbox: mk({ ...stale, imageReady: false }) })), false);
  assert.equal(await maybeAutoRebuild(args({ state: st1, sandbox: mk(stale, false) })), false, 'nobody boxed');
  assert.equal(await maybeAutoRebuild(args({ state: st1, buildRunning: async () => true })), false);
  assert.equal(await maybeAutoRebuild(args({ state: st1, sandbox: mk({ ...stale, imageStale: false }) })), false);
  assert.equal(starts, 0); assert.equal(st1.tried, false);
  // fires once, then never again in the same start (also when the start fails)
  assert.equal(await maybeAutoRebuild(args({ state: st1 })), true);
  assert.equal(await maybeAutoRebuild(args({ state: st1 })), false);
  assert.equal(starts, 1);
  assert.deepEqual(logs, ['[sandbox] image out of date: rebuilding']);
  const st2 = { tried: false };
  await assert.rejects(maybeAutoRebuild(args({ state: st2, start: async () => { throw new Error('boom'); } })));
  assert.equal(await maybeAutoRebuild(args({ state: st2 })), false, 'a failed try is not repeated');
});

test('readiness: a stale image gets a warning with the rebuild button; a current one is ready', async () => {
  const mk = (st) => createReadiness({
    platform: 'linux', hasUsers: () => true, setupNeeded: () => false, hasSdkCredentials: () => true,
    agents: async () => [{ name: 'maestro', model: 'claude-sdk/claude-fable-5-1' }],
    sandboxStatus: async () => st, fetchStatus: async () => ({ renderer: true, pdftotext: true }),
    searchChain: () => ['brave'], supervisor: () => 'none', exposed: () => false,
  }).check();
  const stale = (await mk({ docker: true, imageReady: true, imageStale: true, containers: [] })).items.find(i => i.id === 'sandbox-image');
  assert.ok(stale); assert.equal(stale.level, 'warn'); assert.equal(stale.action.api, '/api/sandbox/build');
  const ok = (await mk({ docker: true, imageReady: true, imageStale: false, containers: [] })).items;
  assert.ok(!ok.find(i => i.id === 'sandbox-image')); assert.ok(ok.find(i => i.id === 'sandbox'));
});

test('guidance: the PDF tools line is given to a boxed agent and not to a host agent, in both hands paths', () => {
  assert.equal(boxToolsNote(false), '');
  assert.ok(boxToolsNote(true).includes(BOX_PDF_LINE));
  for (const w of ['pdftotext -layout file.pdf -', 'pdfinfo', 'pdftoppm -r 110 -png -f N -l N file.pdf page', 'tesseract image.png -', 'pypdf']) assert.ok(BOX_PDF_LINE.includes(w), w);
  const sdk = read('lib/sdk-chat.js');
  assert.equal((sdk.match(/\$\{boxToolsNote\(hands\.sandboxed && !hands\.withheld && hands\.pdfTools\)\}/g) || []).length, 2);
});

// ── gateway agents: the same line in the gateway system prompt ──
// Half 1 (buildAllTools): the real handsForTurn/boxToolsNote rule, run in a child against a throwaway install with the box stubbed.
// Half 2 (streamViaGateway): the harness of length-stop.test.js, with the system prompt captured.
test('gateway: buildAllTools gives a boxed agent with a working box the PDF tools note; a host agent and a withheld box get none', () => {
  const { spawnSync } = require('child_process');
  const { makeIsolatedInstall } = require('./helpers/isolated-install');
  const ISO = makeIsolatedInstall('sbx-pdf-gw-');
  fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
    { name: 'boxed-gw', display: 'Boxed', model: 'local/qwen3.8-27b', category: 'worker' },
    { name: 'host-gw', display: 'Host', model: 'local/qwen3.8-27b', category: 'worker' },
  ]));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-pdf-gw-script-'));
  const script = path.join(scratch, 'child.js');
  fs.writeFileSync(script, `
    const path = require('path'); const lib = process.argv[2];
    const sdk = require(path.join(lib, 'sdk-chat')); const sb = require(path.join(lib, 'sandbox')).getSandbox();
    let up = true;
    sb.isSandboxed = (a) => !!(a && a.name === 'boxed-gw'); sb.available = async () => up; sb.ensure = async () => {}; sb.mountsFor = () => []; sb.boxHasPdfTools = async () => true;
    const fakeRes = { writableEnded: false, destroyed: false, on() {}, write() { return true; } };
    (async () => {
      const note = async (name) => { const r = await sdk.__moduleTurn.buildAllTools(name, fakeRes); return r.handlers.__boxNote; };
      const out = {};
      out.boxed = await note('boxed-gw'); out.host = await note('host-gw');
      up = false; out.withheld = await note('boxed-gw');
      process.stdout.write('RESULT' + JSON.stringify(out)); process.exit(0);
    })().catch(e => { process.stderr.write(String(e && e.stack || e)); process.exit(1); });
  `);
  const r = spawnSync(process.execPath, [script, ISO.lib], { encoding: 'utf8', timeout: 120000, env: { ...process.env, HUB_HOME: ISO.home, HUB_AUTH_DIR: process.env.HUB_AUTH_DIR || '' } });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.slice(r.stdout.indexOf('RESULT') + 6));
  assert.equal(out.boxed, boxToolsNote(true), 'a boxed agent with a working box');
  assert.equal(out.host, '', 'a host agent');
  assert.equal(out.withheld, '', 'a box that cannot be used (withheld)');
});

function gatewayPrompt(note) {
  const lsSrc = read('test/length-stop.test.js');
  const a = lsSrc.indexOf('function harness('), b = lsSrc.indexOf('const thought = ');
  let src = lsSrc.slice(a, b);
  const swap = (x, y) => { assert.ok(src.includes(x), 'harness text changed: ' + x); src = src.replace(x, y); };
  swap('buildAllTools: async () => ({ openaiTools: [], handlers: new Map() })', 'buildAllTools: async () => ({ openaiTools: [], handlers: Object.assign(new Map(), NOTE === undefined ? {} : { __boxNote: NOTE }) })');
  swap('optsSeen.push({ model: opts.model,', 'optsSeen.push({ system: opts.system, model: opts.model,');
  const make = new Function('require', 'source', 'vm', 'lengthStop', 'describeLengthStop', 'fs', 'path', 'NOTE', src + '\nreturn harness;')(
    (p) => require(p.startsWith('.') ? path.join(__dirname, p) : p), read('lib/sdk-chat.js'), require('node:vm'), require('../lib/length-stop'), require('../lib/length-stop').describeLengthStop, fs, path, note);
  const h = make('local/qwen3.8-27b', () => ({ events: [{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }] }));
  return h.run().then(() => h.optsSeen[0].system);
}

test('gateway: the system prompt carries the PDF tools line for a boxed agent, and not for a host agent or a withheld box', async () => {
  const LINE = 'Your box has PDF and scan tools';
  assert.ok((await gatewayPrompt(boxToolsNote(true))).includes(LINE), 'boxed');
  assert.ok(!(await gatewayPrompt(boxToolsNote(false))).includes(LINE), 'host agent or withheld box (no note)');
  assert.ok(!(await gatewayPrompt(undefined)).includes(LINE), 'no note at all');
  const sdk = read('lib/sdk-chat.js');
  assert.match(sdk, /handlers\.__boxNote = boxToolsNote\(hands\.sandboxed && !hands\.withheld && hands\.pdfTools\);/, 'the same condition as the other two paths');
  assert.match(sdk, /systemPrompt \+= \(handlers && handlers\.__boxNote\) \|\| '';/);
});

// ── review fixes (piece A) ──
test('fix 1: the automatic rebuild never touches a custom image without our label; a labelled or default-named image is rebuilt', async () => {
  const text = 'FROM node:22-bookworm-slim\n';
  const old = { 'hub.dockerfile': sha('FROM something-older\n') };
  const decide = async (image, labels) => {
    const { sb } = rigWith(text, labels, image);
    const st = await sb.status();
    let started = 0;
    await maybeAutoRebuild({ sandbox: { status: async () => st, isSandboxed: () => true }, agents: async () => [{ name: 'a' }], buildRunning: async () => false, start: async () => { started++; }, log: () => {}, state: { tried: false } });
    return { st, started };
  };
  const custom = await decide('my-registry.local:5000/custom-box:v7', {});
  assert.equal(custom.st.imageStale, true, 'status still shows it out of date');
  assert.equal(custom.started, 0, 'custom name, no label: no automatic rebuild');
  assert.equal((await decide('my-registry.local:5000/custom-box:v7', null)).started, 0, 'custom name, image without any labels');
  assert.equal((await decide('my-registry.local:5000/custom-box:v7', old)).started, 1, 'custom name carrying our label with an old hash: rebuilt');
  assert.equal((await decide(undefined, {})).started, 1, 'default name, no label: rebuilt');
  assert.equal(shouldAutoRebuild({ docker: true, anySandboxed: true, imageReady: true, imageStale: true, buildRunning: false, managed: false }), false);
});

test('fix 2: one build at a time: two quick calls launch once and return the same job; a running build job is returned without a launch', async () => {
  let launches = 0, list = [];
  const start = createBuildStarter({ runningJob: async () => list.find((j) => j.status === 'running') || null, launch: async () => { launches++; await new Promise((r) => setTimeout(r, 20)); return { id: 'job-1' }; } });
  const [a, b] = await Promise.all([start({ version: '' }), start({ version: '' })]);
  assert.equal(launches, 1);
  assert.equal(a.job.id, 'job-1'); assert.equal(b.job.id, 'job-1');
  assert.equal(a.alreadyRunning, false); assert.equal(b.alreadyRunning, true);
  list = [{ id: 'job-1', status: 'running' }];
  const c = await start();
  assert.equal(launches, 1, 'no launch while the job list shows a running build'); assert.equal(c.job.id, 'job-1'); assert.equal(c.alreadyRunning, true);
  list = [];
  assert.equal((await start()).job.id, 'job-1'); assert.equal(launches, 2, 'the guard is cleared after the launch ended');
  // a failed launch clears the guard too
  let fail = true; const s2 = createBuildStarter({ runningJob: async () => null, launch: async () => { if (fail) throw new Error('boom'); return { id: 'j2' }; } });
  await assert.rejects(s2()); fail = false; assert.equal((await s2()).job.id, 'j2');
  const server = read('server.js');
  assert.match(server, /async function startSandboxBuildJob[\s\S]{0,200}sandboxBuildStarter\(/, 'server.js: both callers go through the guard');
  assert.match(server, /alreadyRunning: true/);
});

test('fix 3: a failed docker build fails the job command (bash, pipefail); a good build exits 0', () => {
  const { spawnSync } = require('child_process');
  const text = 'FROM node:22-bookworm-slim\n';
  const { sb } = rigWith(text, sha(text));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-fakebin-')); const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-fakeroot-'));
  const cmdText = sb.buildCommand({ root });
  const runWith = (code) => {
    fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\nif [ "$1" = build ]; then echo building; echo oops >&2; exit ${code}; fi\necho images-ok\n`, { mode: 0o755 });
    const job = path.join(bin, 'job.sh'); fs.writeFileSync(job, cmdText + '\n');   // the job runner runs the command as `bash job.sh`
    return spawnSync('bash', [job], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  };
  assert.notEqual(runWith(1).status, 0, 'docker build failed -> the command fails');
  assert.equal(runWith(0).status, 0);
  assert.match(runWith(0).stdout, /images-ok/);
});

test('fix 4: boxHasPdfTools: the running box must be on an image with our label that is current; errors and old images say no', async () => {
  const text = 'FROM node:22-bookworm-slim\n';
  const CUR = 'sha256:' + 'a'.repeat(64), OLD = 'sha256:' + 'b'.repeat(64);
  const mk = ({ boxImage, labels, failInspect } = {}) => {
    const calls = [];
    const run = async (args) => {
      calls.push(args);
      if (args[0] === 'inspect') { if (failInspect) throw new Error('No such container'); return { stdout: boxImage + '\n', stderr: '', code: 0 }; }
      if (args[0] === 'image' && args[1] === 'inspect') {
        const f = args[args.indexOf('--format') + 1];
        if (f === '{{.Id}}') return { stdout: CUR + '\n', stderr: '', code: 0 };
        return { stdout: JSON.stringify(labels(args[args.length - 1])) + '\n', stderr: '', code: 0 };
      }
      return { stdout: '', stderr: '', code: 0 };
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-pdf-')); const file = path.join(dir, 'Dockerfile'); fs.writeFileSync(file, text);
    return { sb: createSandbox({ docker: run, dockerfile: file, dataDir: dir, log: () => {} }), calls };
  };
  const agent = { name: 'a' };
  assert.equal(await mk({ boxImage: CUR, labels: () => ({ 'hub.dockerfile': sha(text) }) }).sb.boxHasPdfTools(agent), true, 'current image with the current label');
  assert.equal(await mk({ boxImage: OLD, labels: (id) => (id === CUR ? { 'hub.dockerfile': sha(text) } : null) }).sb.boxHasPdfTools(agent), false, 'unlabelled old image');
  assert.equal(await mk({ boxImage: OLD, labels: () => ({ 'hub.dockerfile': sha('older\n') }) }).sb.boxHasPdfTools(agent), false, 'labelled but another hash and not the current image');
  assert.equal(await mk({ boxImage: CUR, labels: () => ({ 'hub.dockerfile': sha('older\n') }) }).sb.boxHasPdfTools(agent), true, 'same id as the current image');
  assert.equal(await mk({ failInspect: true }).sb.boxHasPdfTools(agent), false, 'docker error');
  // cached: a second ask does not inspect the image again
  const c = mk({ boxImage: CUR, labels: () => ({ 'hub.dockerfile': sha(text) }) });
  await c.sb.boxHasPdfTools(agent); const n = c.calls.filter(a => a[0] === 'image').length; await c.sb.boxHasPdfTools(agent);
  assert.equal(c.calls.filter(a => a[0] === 'image').length, n);
});

test('fix 4: handsForTurn computes pdfTools only for a sandboxed agent with a box; a host agent makes no docker call and gets no line', () => {
  const { spawnSync } = require('child_process');
  const { makeIsolatedInstall } = require('./helpers/isolated-install');
  const ISO = makeIsolatedInstall('sbx-pdf-hands-');
  fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
    { name: 'boxed-gw', display: 'B', model: 'local/qwen3.8-27b', category: 'worker' },
    { name: 'host-gw', display: 'H', model: 'local/qwen3.8-27b', category: 'worker' },
  ]));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-pdf-hands-script-'));
  const script = path.join(scratch, 'child.js');
  fs.writeFileSync(script, `
    const path = require('path'); const lib = process.argv[2];
    const sdk = require(path.join(lib, 'sdk-chat')); const sb = require(path.join(lib, 'sandbox')).getSandbox();
    let asked = 0, answer = true;
    sb.isSandboxed = (a) => !!(a && a.name === 'boxed-gw'); sb.available = async () => true; sb.ensure = async () => {}; sb.mountsFor = () => [];
    sb.boxHasPdfTools = async () => { asked++; if (answer === 'throw') throw new Error('x'); return answer; };
    (async () => {
      const out = {};
      out.boxed = (await sdk.handsForTurn('boxed-gw')).pdfTools; out.askedAfterBoxed = asked;
      out.host = (await sdk.handsForTurn('host-gw')).pdfTools; out.askedAfterHost = asked;
      answer = false; out.old = (await sdk.handsForTurn('boxed-gw')).pdfTools;
      answer = 'throw'; out.err = (await sdk.handsForTurn('boxed-gw')).pdfTools;
      process.stdout.write('RESULT' + JSON.stringify(out)); process.exit(0);
    })().catch(e => { process.stderr.write(String(e && e.stack || e)); process.exit(1); });
  `);
  const r = spawnSync(process.execPath, [script, ISO.lib], { encoding: 'utf8', timeout: 120000, env: { ...process.env, HUB_HOME: ISO.home, HUB_AUTH_DIR: process.env.HUB_AUTH_DIR || '' } });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.slice(r.stdout.indexOf('RESULT') + 6));
  assert.equal(out.boxed, true); assert.equal(out.askedAfterBoxed, 1);
  assert.equal(out.host, false); assert.equal(out.askedAfterHost, 1, 'a host agent: no docker check');
  assert.equal(out.old, false); assert.equal(out.err, false);
  assert.equal(boxToolsNote(false && true), '', 'no pdf tools in the running box: no line');
});
