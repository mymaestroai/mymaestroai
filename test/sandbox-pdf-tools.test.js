'use strict';
// PDF and scan tools in the agent sandbox image: the Dockerfile installs them, an image built from an older Dockerfile
// shows as out of date (hash label), the build passes the label, and boxed agents are told about the tools.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
if (!process.env.HUB_HOME) { process.env.HUB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-pdf-home-')); }
const { createSandbox, shouldAutoRebuild, maybeAutoRebuild } = require('../lib/sandbox');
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
  assert.equal((sdk.match(/\$\{boxToolsNote\(hands\.sandboxed && !hands\.withheld\)\}/g) || []).length, 2);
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
    sb.isSandboxed = (a) => !!(a && a.name === 'boxed-gw'); sb.available = async () => up; sb.ensure = async () => {}; sb.mountsFor = () => [];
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
  assert.match(sdk, /handlers\.__boxNote = boxToolsNote\(hands\.sandboxed && !hands\.withheld\);/, 'the same condition as the other two paths');
  assert.match(sdk, /systemPrompt \+= \(handlers && handlers\.__boxNote\) \|\| '';/);
});
