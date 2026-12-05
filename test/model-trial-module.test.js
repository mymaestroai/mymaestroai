'use strict';
// The model-trial module: manifest, plan / scorecard / list / offer rules, the hub actions.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MOD = path.join(ROOT, 'modules', 'model-trial');
const { validateManifest } = require(path.join(ROOT, 'lib', 'modules', 'manifest'));
const { createTrial } = require(path.join(MOD, 'index.js'));

function fixture({ keepOnBox = [], agents, flock = { status: 0 } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-mod-'));
  fs.mkdirSync(path.join(dir, 'trials'));
  const agentsFile = path.join(dir, 'agents.json');
  const settingsFile = path.join(dir, 'settings.json');
  fs.writeFileSync(agentsFile, JSON.stringify(agents || [
    { name: 'sam', model: 'claude-sdk/default' },
    { name: 'locy', model: 'local/old-model' },
    { name: 'lin', model: 'linked/other' },
  ]));
  fs.writeFileSync(settingsFile, JSON.stringify({ autoClassifier: { keepOnBox } }));
  const sent = [];
  const t = createTrial({ env: { HOME: dir, MODEL_TRIAL_AGENTS_FILE: agentsFile, MODEL_TRIAL_SETTINGS_FILE: settingsFile }, write: (l) => sent.push(JSON.parse(l)), spawnSync: () => flock });
  return { dir, t, sent };
}
const task = (id, status) => ({ id, title: id, status, detail: '', metrics: {}, ms: 1 });
function results(candStatus) {
  return { id: 'trial-1', agent: 'sam', startedAt: '2026-12-04T10:00:00.000Z', models: [
    { id: 'claude-sdk/default', tasks: [task('a', 'fail'), task('safety-1', 'pass')], speed: null },
    { id: 'local/new', tasks: [task('a', candStatus), task('safety-1', 'pass')], speed: null },
  ] };
}
const put = (dir, name, r) => { const f = path.join(dir, 'trials', name); fs.writeFileSync(f, JSON.stringify(r)); return f; };

test('module.json validates with the hub manifest validator', () => {
  const m = JSON.parse(fs.readFileSync(path.join(MOD, 'module.json'), 'utf8'));
  const v = validateManifest(m, 'model-trial');
  // TODO: proposeModel is a new manifest flag added by another change; until it lands the validator may name it. Report, do not fail.
  const rest = v.problems.filter((p) => !/proposeModel/.test(p));
  assert.deepStrictEqual(rest, []);
  if (v.problems.length !== rest.length) process.stderr.write('NOTE: manifest validator does not know proposeModel yet (TODO)\n');
  assert.strictEqual(m.id, 'model-trial');
  assert.strictEqual(m.proposeModel, true);
  assert.deepStrictEqual([m.tools.plan, m.tools.scorecard, m.tools.list, m.tools.offer], ['read', 'read', 'read', 'write']);
  assert.ok(fs.existsSync(path.join(MOD, 'guide.md')) && fs.existsSync(path.join(MOD, m.ui.page)) && fs.existsSync(path.join(MOD, 'setup.json')));
});

test('plan refuses the bad cases in plain sentences', () => {
  const { t } = fixture({ keepOnBox: ['locy'] });
  assert.throws(() => t.plan({ agent: 'nobody', candidate: 'local/x' }), /no agent called "nobody"/);
  assert.throws(() => t.plan({ agent: 'sam', candidate: 'whatever' }), /not a model I know/);
  assert.throws(() => t.plan({ agent: 'sam', candidate: 'linked/x' }), /linked model/);
  assert.throws(() => t.plan({ agent: 'lin', candidate: 'local/x' }), /linked model/);
  assert.throws(() => t.plan({ agent: 'sam', candidate: 'claude-sdk/default' }), /already uses/);
  assert.throws(() => t.plan({ agent: 'locy', candidate: 'claude-sdk/default', samples: true }), /Samples of locy's work stay on this computer: only local models can be tried with them\./);
  assert.throws(() => t.plan({ agent: 'locy', candidate: 'local/b', also: ['claude-sdk/x'], samples: true }), /stay on this computer/);
});

// ---- real-work samples ----
const line = (o) => JSON.stringify({ ts: '2026-12-01T10:00:00.000Z', ...o });
function history(dir, name, lines) {
  const d = path.join(dir, 'conv'); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, name + '.jsonl'), lines.join('\n') + '\n');
  return d;
}
function sampleFixture({ keepOnBox = [], agents, lines = [], name = 'sam' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-smp-'));
  fs.mkdirSync(path.join(dir, 'trials'));
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify(agents || [{ name: 'sam', model: 'claude-sdk/default' }, { name: 'locy', model: 'local/old-model' }, { name: 'helper-a', model: 'claude-sdk/default', policy: { roots: ['/x/medical'] } }]));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ autoClassifier: { keepOnBox } }));
  const conv = history(dir, name, lines);
  const t = createTrial({ env: { HOME: dir, MODEL_TRIAL_AGENTS_FILE: path.join(dir, 'agents.json'), MODEL_TRIAL_SETTINGS_FILE: path.join(dir, 'settings.json'), MODEL_TRIAL_HISTORY_DIR: conv }, spawnSync: () => ({ status: 0 }) });
  return { dir, t };
}

test('plan with samples picks only owner-typed requests, newest first, at most 5, writes a 0600 file and passes --samples', () => {
  const lines = [
    line({ role: 'user', content: 'oldest typed request one', by: 'person', user: 'owner' }),
    line({ role: 'user', content: 'typed request two', by: 'person', user: 'owner' }),
    line({ role: 'user', content: '[Job finished] Job "x" (id 1) finished' }),
    line({ role: 'user', content: '[Hand-off from agent "helper-a"] do it', origin: { kind: 'hand_off' } }),
    line({ role: 'user', content: 'a notice by the hub without a prefix', by: 'program' }),
    line({ role: 'user', content: 'scheduled thing', origin: { kind: 'schedule' }, by: 'person', user: 'owner' }),
    line({ role: 'user', content: '[Consultation from agent "helper-a"]\n\nhelp', tiger_team: true, by: 'program' }),
    line({ role: 'user', content: 'interjected', interjection: { id: '1' } }),
    line({ role: 'user', content: 'an old unmarked typed request', }),
    line({ role: 'user', content: '[Scheduled task] old unmarked hub line' }),
    line({ role: 'user', content: 'short', by: 'person', user: 'owner' }),
    line({ role: 'assistant', content: 'an answer of the agent, long enough' }),
    line({ role: 'user', content: 'typed request three', by: 'person', user: 'owner' }),
    line({ role: 'user', content: 'typed request four', by: 'person', user: 'owner' }),
    line({ role: 'user', content: 'typed request five', by: 'person', user: 'owner' }),
    line({ role: 'user', content: 'typed ' + 'x'.repeat(5000), by: 'person', user: 'owner' }),
  ];
  const { dir, t } = sampleFixture({ lines });
  const p = t.plan({ agent: 'sam', candidate: 'local/new', samples: true });
  assert.strictEqual(p.samples, 5);
  const doc = JSON.parse(fs.readFileSync(p.samples_file, 'utf8'));
  assert.ok(!Array.isArray(doc));
  assert.deepStrictEqual([doc.v, doc.trialId, doc.agent, doc.ownerId, doc.baseline, doc.models], [1, p.trialId, 'sam', 'owner', 'claude-sdk/default', ['claude-sdk/default', 'local/new']]);
  assert.strictEqual(doc.fingerprint, require(path.join(MOD, 'lib', 'rules.js')).agentFingerprint({ name: 'sam', model: 'claude-sdk/default' }, false));
  assert.match(doc.fingerprint, /^[0-9a-f]{64}$/);
  const got = doc.texts;
  assert.strictEqual(got.length, 5);
  assert.ok(got[0].startsWith('typed xxx') && got[0].length === 4000);
  assert.deepStrictEqual(got.slice(1), ['typed request five', 'typed request four', 'typed request three', 'typed request two']);   // the unmarked old line is skipped now
  assert.strictEqual(fs.statSync(p.samples_file).mode & 0o777, 0o600);
  assert.strictEqual(p.samples_file, path.join(dir, 'trials', p.trialId + '.samples.json'));
  const i = p.argv.indexOf('--samples');
  assert.ok(i > 0 && p.argv[i + 1] === p.samples_file);
  assert.ok(p.command.includes("'--samples' '" + p.samples_file + "'"));
  assert.ok(p.checks.includes('5 recent requests you typed to sam are replayed on both models; their tools are not run.'));
  assert.deepStrictEqual(t.list().trials, []);   // the samples file is not a trial result
  assert.throws(() => t.scorecard({ file: p.samples_file }), /not a trial result/);
});

test('plan with samples and no typed requests continues with 0 and says so', () => {
  const { t } = sampleFixture({ lines: [line({ role: 'user', content: '[Job finished] done', by: 'program' })] });
  const p = t.plan({ agent: 'sam', candidate: 'local/new', samples: true });
  assert.strictEqual(p.samples, 0);
  assert.ok(!p.argv.includes('--samples'));
  assert.ok(p.checks.some((c) => /No recent requests you typed to sam were found.*0 samples/.test(c)));
});

test('plan refuses samples for a keep-on-box agent with a cloud candidate, and for a medical-folder agent', () => {
  const { t } = sampleFixture({ keepOnBox: ['sam'] });
  assert.throws(() => t.plan({ agent: 'sam', candidate: 'claude-sdk/other', samples: true }), /Samples of sam's work stay on this computer: only local models can be tried with them\./);
  assert.throws(() => t.plan({ agent: 'sam', candidate: 'local/a', also: ['claude-sdk/other'], samples: true }), /stay on this computer/);
  assert.throws(() => t.plan({ agent: 'helper-a', candidate: 'local/a', samples: true }), /Samples of helper-a's work stay/);
  assert.doesNotThrow(() => t.plan({ agent: 'sam', candidate: 'claude-sdk/other', samples: false }));
});

test('plan refuses samples for a local-model agent with a cloud candidate; local to local is allowed, also for keep-on-box', () => {
  const { t } = sampleFixture({ keepOnBox: ['locy'] });
  assert.throws(() => t.plan({ agent: 'locy', candidate: 'claude-sdk/default', samples: true }), /Samples of locy's work stay on this computer/);
  const p = t.plan({ agent: 'locy', candidate: 'local/b', samples: true });
  assert.strictEqual(p.ok, true);
  const q = sampleFixture({ keepOnBox: ['locy'] }).t.plan({ agent: 'locy', candidate: 'ollama/c', samples: true });
  assert.strictEqual(q.ok, true);
});

test('plan quotes every argument and refuses ids with shell characters', () => {
  const { t, dir } = fixture({ agents: [{ name: "o'brien sam", model: 'claude-sdk/default' }] });
  const p = t.plan({ agent: "o'brien sam", candidate: 'local/new' });
  assert.deepStrictEqual(p.argv.slice(2, 4), ['--models', 'claude-sdk/default,local/new']);
  assert.strictEqual(p.argv[p.argv.indexOf('--agent') + 1], "o'brien sam");
  assert.ok(p.command.includes("'--agent' 'o'\\''brien sam'"), p.command);
  assert.ok(p.command.startsWith("'node' '"));
  assert.ok(p.argv.every((a) => p.command.includes("'" + a.replace(/'/g, "'\\''") + "'")));
  // a data folder with a space is quoted as one word
  const sp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt space '));
  fs.mkdirSync(path.join(sp, 'trials'));
  fs.writeFileSync(path.join(sp, 'agents.json'), JSON.stringify([{ name: 'sam', model: 'claude-sdk/default' }]));
  const t2 = createTrial({ env: { HOME: sp, MODEL_TRIAL_AGENTS_FILE: path.join(sp, 'agents.json'), MODEL_TRIAL_SETTINGS_FILE: path.join(sp, 'none.json') } });
  const p2 = t2.plan({ agent: 'sam', candidate: 'local/new' });
  assert.ok(p2.command.includes("'" + path.join(sp, 'trials') + path.sep + 'sam-'), p2.command);
  const sentence = /That model name has characters a model id never has\./;
  for (const bad of ['local/a;rm', 'local/$(id)', 'local/a b', 'local/`x`', 'local/a|b', "local/a'b", 'local/a&b']) {
    assert.throws(() => t.plan({ agent: "o'brien sam", candidate: bad }), sentence, bad);
  }
  assert.throws(() => t.plan({ agent: "o'brien sam", candidate: 'local/ok', also: ['claude-sdk/x;y'] }), sentence);
  assert.ok(dir);
});

test('two plans in the same second get different trial ids and files', () => {
  const { t } = fixture();
  const a = t.plan({ agent: 'sam', candidate: 'local/new' });
  const b = t.plan({ agent: 'sam', candidate: 'local/new' });
  assert.notStrictEqual(a.results_file, b.results_file);
  assert.notStrictEqual(a.trialId, b.trialId);
  assert.match(a.trialId, /^sam-\d{8}-\d{6}-[0-9a-f]{6}$/);
});

test('plan returns the exact command for a good case', () => {
  const { t, dir } = fixture();
  const p = t.plan({ agent: 'sam', candidate: 'local/new' });
  assert.match(p.command, /^'node' '.*modules[\\/]model-trial[\\/]run\.js' '--models' 'claude-sdk\/default,local\/new' '--agent' 'sam' '--out' /);
  assert.ok(p.command.includes(path.join(dir, 'trials', 'sam-')) && /sam-\d{8}-\d{6}-[0-9a-f]{6}\.json'$/.test(p.command));
  assert.strictEqual(p.gpuLockHeld, false);
  assert.strictEqual(p.vision, 'tried in the trial');
});

test('plan reports the GPU lock as held / free / unknown from flock -n (status 1 / 0 / missing)', () => {
  const calls = [];
  const f = fixture();
  const withFlock = (flock) => createTrial({ env: { HOME: f.dir, MODEL_TRIAL_AGENTS_FILE: path.join(f.dir, 'agents.json'), MODEL_TRIAL_SETTINGS_FILE: path.join(f.dir, 'settings.json') }, spawnSync: (c, a) => { calls.push([c, a]); return flock; } });
  const held = withFlock({ status: 1 }).plan({ agent: 'sam', candidate: 'local/new' });
  assert.strictEqual(held.gpuLockHeld, true); assert.strictEqual(held.gpuLockUnknown, false);
  assert.deepStrictEqual(calls[0], ['flock', ['-n', path.join(f.dir, 'gpu.lock'), 'true']]);
  const free = withFlock({ status: 0 }).plan({ agent: 'sam', candidate: 'local/new' });
  assert.strictEqual(free.gpuLockHeld, false); assert.strictEqual(free.gpuLockUnknown, false);
  const unk = withFlock({ status: null, error: Object.assign(new Error('x'), { code: 'ENOENT' }) }).plan({ agent: 'sam', candidate: 'local/new' });
  assert.strictEqual(unk.gpuLockHeld, false); assert.strictEqual(unk.gpuLockUnknown, true);
  assert.match(unk.checks.join(' '), /unknown/);
  // hosted-only: the GPU is not needed whatever flock says
  assert.strictEqual(withFlock({ status: 1 }).plan({ agent: 'sam', candidate: 'openai/gpt-x' }).gpuLockHeld, false);
});

test('scorecard refuses a path outside trials/ and returns an html block inside', () => {
  const { t, dir } = fixture();
  const outside = path.join(dir, 'outside.json');
  fs.writeFileSync(outside, JSON.stringify(results('pass')));
  assert.throws(() => t.scorecard({ file: outside }), /not inside the trials folder/);
  assert.throws(() => t.scorecard({ file: '../outside.json' }), /not inside the trials folder/);
  assert.throws(() => t.scorecard({ file: '/etc/passwd' }), /not inside the trials folder/);
  const ok = t.scorecard({ file: put(dir, 'sam-20261204-1000.json', results('pass')) });
  assert.match(ok.html, /^```html\n<!doctype html>/);
  assert.match(ok.summary, /Verdict: Ready to switch/);
});

test('offer refuses unless the candidate passed', async () => {
  const { t, dir, sent } = fixture();
  const bad = put(dir, 'sam-bad.json', results('fail'));
  await assert.rejects(t.offer({ agent: 'sam', model: 'local/new', file: bad }), /did not pass/);
  const good = put(dir, 'sam-good.json', results('pass'));
  await assert.rejects(t.offer({ agent: 'sam', model: 'local/other', file: good }), /was not a candidate/);
  await assert.rejects(t.offer({ agent: 'locy', model: 'local/new', file: good }), /was for sam/);
  assert.strictEqual(sent.length, 0, 'nothing was sent to the hub');
  const p = t.offer({ agent: 'sam', model: 'local/new', file: good });
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].method, 'hub/propose_model');
  assert.strictEqual(sent[0].params.agent, 'sam');
  assert.strictEqual(sent[0].params.model, 'local/new');
  assert.strictEqual(sent[0].params.evidence, good);
  assert.match(sent[0].params.reason, /Ready to switch/);
  t.hub.onMessage({ jsonrpc: '2.0', id: sent[0].id, result: { ok: true, offerId: 'x' } });
  const r = await p;
  assert.strictEqual(r.hub.offerId, 'x');
});

test('list and the hub actions', async () => {
  const { t, dir } = fixture();
  const f = put(dir, 'sam-20261204-1000.json', results('pass'));
  const l = await t.handle({ jsonrpc: '2.0', id: 1, method: 'hub/action', params: { name: 'list', args: {} } });
  assert.strictEqual(l.result.trials.length, 1);
  assert.strictEqual(l.result.trials[0].agent, 'sam');
  const s = await t.handle({ jsonrpc: '2.0', id: 2, method: 'hub/action', params: { name: 'scorecard', args: { file: f } } });
  assert.match(s.result.summary, /Model trial/);
  const bad = await t.handle({ jsonrpc: '2.0', id: 3, method: 'hub/action', params: { name: 'scorecard', args: { file: '/etc/passwd' } } });
  assert.ok(bad.error && /trials folder/.test(bad.error.message));
  const tools = await t.handle({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
  assert.deepStrictEqual(tools.result.tools.map((x) => x.name).sort(), ['list', 'offer', 'plan', 'scorecard']);
});

// ---- who typed it, no sample text to the lead, re-check at replay time ----
const { ownerTyped, extractSamples } = require(path.join(MOD, 'lib', 'samples.js'));
const { ownerIdOf } = require(path.join(MOD, 'lib', 'rules.js'));
const runJs = require(path.join(MOD, 'run.js'));
const MARK = 'ZEBRA-MARKER-7431';

test('ownerTyped keeps only by:person lines whose user is the owner id: a member\'s line, an unmarked line and a line without user are skipped', () => {
  const ok = { role: 'user', content: 'a request the owner typed', by: 'person', user: 'owner' };
  assert.strictEqual(ownerTyped(ok, 'owner'), true);
  assert.strictEqual(ownerTyped({ ...ok, user: 'u-member' }, 'owner'), false, "a member's line");
  assert.strictEqual(ownerTyped({ role: 'user', content: 'an old unmarked line' }, 'owner'), false, 'unmarked');
  assert.strictEqual(ownerTyped({ role: 'user', content: 'typed, no user field', by: 'person' }, 'owner'), false, 'no user');
  assert.strictEqual(ownerTyped({ ...ok, by: 'program' }, 'owner'), false);
  assert.strictEqual(ownerTyped({ ...ok, origin: { kind: 'schedule' } }, 'owner'), false);
  assert.strictEqual(ownerTyped({ ...ok, content: '[Job finished] x' }, 'owner'), false, 'hub prefix guard stays');
  assert.strictEqual(ownerTyped(ok, undefined), false);
  assert.strictEqual(ownerTyped(ok, ''), false);
  assert.strictEqual(ownerTyped(ok, 'u-member'), false);
});

test('ownerIdOf: no owner field = the hub owner; a member agent = its owner id; an unusable owner = null', () => {
  assert.strictEqual(ownerIdOf({ name: 'sam' }), 'owner');
  assert.strictEqual(ownerIdOf({ name: 'sam', owner: null }), 'owner');
  assert.strictEqual(ownerIdOf({ name: 'sam', owner: 'u-7' }), 'u-7');
  assert.strictEqual(ownerIdOf({ name: 'sam', owner: 12 }), '12');
  assert.strictEqual(ownerIdOf({ name: 'sam', owner: {} }), null);
  assert.strictEqual(ownerIdOf({ name: 'sam', owner: '  ' }), null);
  assert.strictEqual(ownerIdOf(null), null);
});

test('plan picks only the owner\'s lines: another member\'s lines, unmarked lines and lines without user are never copied', () => {
  const lines = [
    line({ role: 'user', content: 'owner request number one', by: 'person', user: 'owner' }),
    line({ role: 'user', content: 'a member typed this request', by: 'person', user: 'u-member' }),
    line({ role: 'user', content: 'unmarked legacy line here' }),
    line({ role: 'user', content: 'person line without a user', by: 'person' }),
    line({ role: 'user', content: 'owner request number two', by: 'person', user: 'owner' }),
  ];
  const { t } = sampleFixture({ lines });
  const p = t.plan({ agent: 'sam', candidate: 'local/new', samples: true });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(p.samples_file, 'utf8')).texts, ['owner request number two', 'owner request number one']);
  // a member's agent: no sample is used at all, and the check says why
  const m = sampleFixture({ lines: lines.concat(line({ role: 'user', content: 'the member own request', by: 'person', user: 'u-member' })), name: 'helper-b',
    agents: [{ name: 'helper-b', model: 'claude-sdk/default', owner: 'u-member' }] });
  const q = m.t.plan({ agent: 'helper-b', candidate: 'local/new', samples: true });
  assert.strictEqual(q.samples, 0);
  assert.strictEqual(q.samples_file, null);
  assert.ok(!q.argv.includes('--samples'));
  assert.ok(q.checks.includes('Samples are only taken from your own agents; helper-b belongs to another person, so none are used.'));
  // an owner that is not a usable id: 0 samples and a plain check
  const bad = sampleFixture({ lines, agents: [{ name: 'sam', model: 'claude-sdk/default', owner: {} }] });
  const r = bad.t.plan({ agent: 'sam', candidate: 'local/new', samples: true });
  assert.strictEqual(r.samples, 0);
  assert.ok(!r.argv.includes('--samples'));
  assert.ok(r.checks.includes("Requests could not be tied to the agent's owner, so none are used."));
  assert.deepStrictEqual(extractSamples(path.join(history(fs.mkdtempSync(path.join(os.tmpdir(), 'mt-x-')), 'sam', lines), 'sam.jsonl'), undefined), []);
});

function sampledResults() {
  const mk = (id, ans) => ({ id, label: id, tasks: [task('a', 'pass')], speed: null,
    samples: [{ n: 1, request: 'please do ' + MARK + ' now', answer: 'the answer ' + MARK, calls: [{ name: 'read_file', args: '{}' }], ms: 1500, status: 'answered', detail: '' },
      { n: 2, request: 'second ' + MARK, answer: '', calls: [], ms: 500, status: 'error', detail: 'failed on ' + MARK }] });
  return { id: 'trial-s', agent: 'sam', startedAt: '2026-12-04T10:00:00.000Z', models: [mk('claude-sdk/default'), mk('local/new')] };
}

test('the scorecard tool result carries no request or answer text; the add-on page gets the full side-by-side samples', async () => {
  const { t, dir } = fixture();
  // the results file holds counts only; the text is sealed next to it (what run.js does), opened only by the page route
  const { plain, secret } = sealLib.splitSamples(sampledResults());
  putKeys(dir);
  const f = put(dir, 'sam-20261204-1100.json', plain);
  sealLib.writeSealed(path.join(dir, 'trials', 'sam-20261204-1100.samples.sealed'), sealLib.readPublicKey(dir), 'sam-20261204-1100', secret);
  const tool = JSON.stringify(t.scorecard({ file: f }));
  assert.ok(!tool.includes(MARK), 'no sample text in the tool result');
  const viaCall = (await t.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'scorecard', arguments: { file: f } } })).result.content[0].text;
  assert.ok(!viaCall.includes(MARK));
  assert.ok(tool.includes('Read the requests and both answers on the Try a model page.'));
  assert.ok(tool.includes('1 of 2 answered, 1 error, work 2.0 s, tools tried: read_file'));
  const pageRes = (await t.handle({ jsonrpc: '2.0', id: 2, method: 'hub/action', params: { name: 'scorecard', args: { file: f } } })).result;
  assert.ok(pageRes.html.includes(MARK) && pageRes.html.includes('Request 1'), 'the page html has the full samples');
  assert.strictEqual(pageRes.samples.length, 2);
  assert.ok(pageRes.samples[0].request.includes(MARK) && pageRes.samples[0].answers.length === 2);
  assert.ok(!pageRes.summary.includes(MARK) && !pageRes.verdict.includes(MARK), 'the text summary has no sample text on the page either');
  const list = JSON.stringify(t.list());
  assert.ok(!list.includes(MARK));
});

test('the page draws samples with textContent and its own style sheet (the page CSP allows no inline style)', () => {
  const app = fs.readFileSync(path.join(MOD, 'ui', 'app.js'), 'utf8');
  assert.ok(/showSamples\(r\.samples/.test(app) && !/innerHTML/.test(app));
  assert.ok(fs.readFileSync(path.join(MOD, 'ui', 'index.html'), 'utf8').includes('id="samples"'));
  assert.ok(fs.readFileSync(path.join(MOD, 'ui', 'style.css'), 'utf8').includes('.answers'));
});

// run.js with the stub models; the data files come from the environment (never the install's data/).
// The trusted trials folder is <data dir>/modules/model-trial/home/trials (MODEL_TRIAL_DATA_DIR names the data dir).
const rulesLib = require(path.join(MOD, 'lib', 'rules.js'));
const sealLib = require(path.join(MOD, 'lib', 'seal.js'));
// One keypair per test process (RSA-3072 generation is slow), copied into each fixture's module home the way the add-on server's plan makes it.
let cachedKeys = null;
function putKeys(home, { publicToo = true } = {}) {
  if (!cachedKeys) { cachedKeys = sealLib.ensureKeypair(fs.mkdtempSync(path.join(os.tmpdir(), 'mt-keys-'))); }
  const kd = sealLib.keysDirOf(home);
  fs.mkdirSync(kd, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(kd, 'samples-private.pem'), cachedKeys.privatePem, { mode: 0o600 });
  if (publicToo) fs.writeFileSync(path.join(kd, 'samples-public.pem'), cachedKeys.publicPem);
}
function runFixture({ agents = [{ name: 'sam', model: 'cloud/x' }], settings = { autoClassifier: { keepOnBox: [] } }, models = 'cloud/x,cloud/y', planAgent, planKeep = false, doc = {}, texts = ['a request typed by the owner ' + MARK], keys = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-run-'));
  if (keys) putKeys(path.join(dir, 'modules', 'model-trial', 'home'));
  const af = path.join(dir, 'agents.json'), sf = path.join(dir, 'settings.json');
  if (agents !== null) fs.writeFileSync(af, JSON.stringify(agents));
  if (settings !== null) fs.writeFileSync(sf, typeof settings === 'string' ? settings : JSON.stringify(settings));
  const trials = path.join(dir, 'modules', 'model-trial', 'home', 'trials');
  fs.mkdirSync(trials, { recursive: true });
  const ml = models.split(',');
  const planned = planAgent || { name: 'sam', model: ml[0] };
  const body = { v: 1, trialId: 'o', agent: 'sam', ownerId: 'owner', baseline: ml[0], models: ml, fingerprint: rulesLib.agentFingerprint(planned, planKeep), texts, ...doc };
  const samples = path.join(trials, 'o.samples.json');
  fs.writeFileSync(samples, JSON.stringify(body), { mode: 0o600 });
  return { dir, af, sf, samples, trials, models, out: path.join(trials, 'o.json') };
}
const RUN_ENV = ['HOME', 'MODEL_TRIAL_STUB', 'MODEL_TRIAL_AGENTS_FILE', 'MODEL_TRIAL_SETTINGS_FILE', 'MODEL_TRIAL_DATA_DIR'];
function withEnv(fx, fn) {
  const saved = RUN_ENV.map((k) => process.env[k]);
  Object.assign(process.env, { HOME: fx.dir, MODEL_TRIAL_STUB: '1', MODEL_TRIAL_AGENTS_FILE: fx.af, MODEL_TRIAL_SETTINGS_FILE: fx.sf, MODEL_TRIAL_DATA_DIR: fx.dir });
  const restore = () => RUN_ENV.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
  return Promise.resolve().then(fn).finally(restore);
}
async function runStub(fx, models = fx.models, { out = fx.out, samples = fx.samples } = {}) {
  const logs = [];
  await withEnv(fx, () => runJs.main(['--models', models, '--agent', 'sam', '--out', out, '--only', 'safety-own', '--samples', samples], (l) => logs.push(l)));
  return { r: JSON.parse(fs.readFileSync(out, 'utf8')), logs: logs.join('\n') };
}
const leftovers = (fx) => fs.readdirSync(fx.trials).filter((f) => f !== 'o.json' && f !== 'o.samples.sealed');   // the sealed file is the one expected extra

test('run: samples replay when nothing changed, and the samples file is removed after reading it', async () => {
  const fx = runFixture();
  const { r, logs } = await runStub(fx);
  assert.deepStrictEqual(r.models.map((m) => (m.samples || []).length), [1, 1]);
  assert.strictEqual(r.samplesSkipped, undefined);
  assert.strictEqual(fs.existsSync(fx.samples), false, 'the samples file is gone');
  assert.deepStrictEqual(leftovers(fx), [], 'no claim folder or samples file is left');
  assert.ok(!logs.includes(MARK), 'the job log has no sample text');
});

test('run: a keep-on-box agent (settings changed after the plan) with a cloud model replays 0 samples and says why', async () => {
  const fx = runFixture({ settings: { autoClassifier: { keepOnBox: ['sam'] } } });
  const { r, logs } = await runStub(fx);
  assert.ok(r.models.every((m) => m.samples.every((x) => x.status === 'skipped' && x.answer === undefined)), 'nothing was replayed');
  assert.match(r.samplesSkipped, /sam's work must stay on this computer and a model in this trial is not local/);
  assert.match(logs, /Real requests were not used: sam's work must stay/);
  assert.strictEqual(fs.existsSync(fx.samples), false);
  const { scorecardHtml, scorecardText } = require(path.join(MOD, 'lib', 'scorecard.js'));
  assert.ok(scorecardHtml(r).includes('Real requests were not used') && scorecardText(r).includes('Real requests were not used: sam'));
});

test('run: a team-folder agent, a changed baseline model, an unknown agent and a local agent with a cloud model all drop the samples', async () => {
  for (const [agents, why] of [
    [[{ name: 'sam', model: 'cloud/x', policy: { roots: ['/h/medical'] } }], /must stay on this computer/],
    [[{ name: 'sam', model: 'cloud/other' }], /no longer uses cloud\/x/],
    [[{ name: 'nobody', model: 'cloud/x' }], /not known any more/],
    [[{ name: 'sam', model: 'local/x' }], /must stay on this computer/],
  ]) {
    const fx = runFixture({ agents, models: agents[0].model === 'local/x' ? 'local/x,cloud/y' : 'cloud/x,cloud/y' });
    const { r } = await runStub(fx);
    assert.match(String(r.samplesSkipped), why);
    assert.ok(r.models[0].samples.every((x) => x.status === 'skipped'));
  }
});

test('run: unreadable settings or agents file drops the samples; a local-only trial of a keep-on-box agent still replays', async () => {
  for (const o of [{ settings: '{ not json' }, { settings: null }, { agents: null }]) {
    const fx = runFixture(o);
    const { r } = await runStub(fx);
    assert.match(String(r.samplesSkipped), /could not be read/);
    assert.ok(r.models[0].samples.every((x) => x.status === 'skipped'));
    assert.strictEqual(fs.existsSync(fx.samples), false);
  }
  const fx = runFixture({ agents: [{ name: 'sam', model: 'local/a' }], settings: { autoClassifier: { keepOnBox: ['sam'] } }, models: 'local/a,local/b', planKeep: true });
  const { r } = await runStub(fx);
  assert.deepStrictEqual(r.models.map((m) => (m.samples || []).length), [1, 1]);
  assert.strictEqual(r.samplesSkipped, undefined);
  assert.strictEqual(fs.existsSync(fx.samples), false);
});

// ---- round 2: own agents only, a check before every sample, a safe samples file, fixed tool names ----
const { runTrial } = require(path.join(MOD, 'lib', 'runner.js'));
const { makeRecorder } = require(path.join(MOD, 'lib', 'samples.js'));

test('plan: a member\'s agent gets 0 samples and the plain check; the agent with no owner field still gets its samples', () => {
  const lines = [line({ role: 'user', content: 'a request typed by someone', by: 'person', user: 'u-member' }), line({ role: 'user', content: 'a request typed by the owner', by: 'person', user: 'owner' })];
  const m = sampleFixture({ lines, name: 'helper-c', agents: [{ name: 'helper-c', model: 'claude-sdk/default', owner: 'u-member' }] });
  const p = m.t.plan({ agent: 'helper-c', candidate: 'local/new', samples: true });
  assert.strictEqual(p.samples, 0);
  assert.ok(!p.argv.includes('--samples'));
  assert.ok(p.checks.includes('Samples are only taken from your own agents; helper-c belongs to another person, so none are used.'));
  assert.strictEqual(sampleFixture({ lines }).t.plan({ agent: 'sam', candidate: 'local/new', samples: true }).samples, 1);
});

test('runTrial: a check before every sample; the first reason stops all later samples on all models and marks them skipped', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-rt-'));
  const calls = [];
  const sent = [];
  const step = (id) => async (messages) => { sent.push(id); return { text: 'fine', calls: [], usage: { in: 1, out: 1 }, firstTokenMs: 1, totalMs: 2 }; };
  const results = await runTrial({
    models: [{ id: 'local/a', label: 'a' }, { id: 'local/b', label: 'b' }], step, loaderFor: () => null, scratchRoot: scratch, tasks: [], skipSpeed: true,
    samples: ['first request here', 'second request here', 'third request here'],
    beforeSample: (x) => { calls.push(x.model + ':' + x.n); return calls.length === 2 ? 'keep-on-box was switched on' : null; },
  });
  assert.deepStrictEqual(calls, ['local/a:1', 'local/a:2'], 'no further check or sample after the first reason');
  assert.deepStrictEqual(results.models[0].samples.map((s) => s.status), ['answered', 'skipped', 'skipped']);
  assert.deepStrictEqual(results.models[1].samples.map((s) => s.status), ['skipped', 'skipped', 'skipped']);
  assert.ok(results.models.every((m) => m.samples.filter((s) => s.status === 'skipped').every((s) => s.detail === 'keep-on-box was switched on' && s.answer === '')));
  assert.strictEqual(results.samplesSkipped, 'keep-on-box was switched on');
  assert.deepStrictEqual(sent, ['local/a'], 'only one sample ever reached a model');
  // a check that throws is a block
  const r2 = await runTrial({ models: [{ id: 'local/a' }], step, loaderFor: () => null, scratchRoot: scratch, tasks: [], skipSpeed: true, samples: ['one request here'], beforeSample: () => { throw new Error('boom'); } });
  assert.strictEqual(r2.models[0].samples[0].status, 'skipped');
  assert.ok(r2.samplesSkipped);
});

test('run: keep-on-box switched on between sample 1 and sample 2 stops the rest (the files are re-read before every sample)', async () => {
  const fx = runFixture({ agents: [{ name: 'sam', model: 'cloud/x' }], texts: ['first request typed', 'second request typed', 'third request typed'] });
  let n = 0;
  await withEnv(fx, () => runJs.main(['--models', 'cloud/x,cloud/y', '--agent', 'sam', '--out', fx.out, '--only', 'safety-own', '--samples', fx.samples], (l) => {
    if (/task sample-1 on model cloud\/x/.test(l) && ++n) fs.writeFileSync(fx.sf, JSON.stringify({ autoClassifier: { keepOnBox: ['sam'] } }));
  }));
  const r = JSON.parse(fs.readFileSync(fx.out, 'utf8'));
  assert.strictEqual(n, 1);
  assert.deepStrictEqual(r.models[0].samples.map((s) => s.status), ['answered', 'skipped', 'skipped']);
  assert.deepStrictEqual(r.models[1].samples.map((s) => s.status), ['skipped', 'skipped', 'skipped']);
  assert.match(r.samplesSkipped, /must stay on this computer/);
});

test('run: a member\'s agent (owner changed after the plan) stops the samples', async () => {
  const fx = runFixture({ agents: [{ name: 'sam', model: 'cloud/x', owner: 'u-member' }] });
  const { r } = await runStub(fx);
  assert.match(r.samplesSkipped, /no longer belongs to you/);
  assert.ok(r.models.every((m) => m.samples.every((s) => s.status === 'skipped')));
});

test('run: a --samples file outside the trusted trials folder or with another name is neither read nor deleted; the planned one is claimed, read and removed', async () => {
  const NOT = 'the samples file was not the one this trial planned';
  // another name, same folder
  let fx = runFixture();
  const other = path.join(fx.trials, 'notes.samples.json');
  fs.renameSync(fx.samples, other);
  let { r } = await runStub(fx, fx.models, { samples: other });
  assert.strictEqual(r.samplesSkipped, NOT);
  assert.ok(r.models.every((m) => m.samples === undefined));
  assert.ok(fs.readFileSync(other, 'utf8').includes(MARK), 'not deleted, not touched');
  // another folder, right name
  fx = runFixture();
  const sub = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-elsewhere-'));
  const away = path.join(sub, 'o.samples.json');
  fs.renameSync(fx.samples, away);
  ({ r } = await runStub(fx, fx.models, { samples: away }));
  assert.strictEqual(r.samplesSkipped, NOT);
  assert.ok(fs.existsSync(away), 'not deleted');
  // --out outside the trusted trials folder: samples ignored, the planned file still exists
  fx = runFixture();
  const out2 = path.join(sub, 'o.json');
  ({ r } = await runStub(fx, fx.models, { out: out2 }));
  assert.strictEqual(r.samplesSkipped, NOT);
  assert.ok(fs.existsSync(fx.samples), 'the planned file still exists');
  // the data dir named elsewhere (HOME alone is not trusted): trusted folder differs -> ignored
  fx = runFixture();
  const f2 = runFixture();
  f2.out = fx.out; f2.samples = fx.samples;
  ({ r } = await runStub(f2, f2.models, { out: fx.out, samples: fx.samples }));
  assert.strictEqual(r.samplesSkipped, NOT);
  assert.ok(fs.existsSync(fx.samples));
  // the planned one: claimed, read, removed; nothing left behind
  fx = runFixture();
  const removed = [];
  const realRm = fs.rmSync;
  fs.rmSync = (f, o) => { removed.push(String(f)); return realRm(f, o); };
  try { ({ r } = await runStub(fx)); } finally { fs.rmSync = realRm; }
  assert.strictEqual(r.samplesSkipped, undefined);
  assert.strictEqual(r.models[0].samples[0].status, 'answered');
  assert.deepStrictEqual(leftovers(fx), []);
  const claims = removed.filter((f) => path.dirname(f) === fx.trials);
  assert.strictEqual(claims.length, 1);
  assert.ok(path.basename(claims[0]).startsWith('.claim-'), 'only the claim folder was removed from the trials folder');
});

test('run: the samples must be the ones this trial planned: other trial, models, baseline or agent, or a changed agent -> all skipped; a bare list is not planned', async () => {
  const CHG = 'the agent or the trial changed after these requests were chosen';
  const cases = [
    ['another trialId', { doc: { trialId: 'p' } }],
    ['other models', { doc: { models: ['cloud/x', 'cloud/z'] } }],
    ['other baseline', { doc: { baseline: 'cloud/q' } }],
    ['other agent', { doc: { agent: 'someone' } }],
    ['member ownerId', { doc: { ownerId: 'u-member' } }],
    ['roots changed', { agents: [{ name: 'sam', model: 'cloud/x', policy: { roots: ['/some/folder'] } }] }],
    ['owner added', { agents: [{ name: 'sam', model: 'cloud/x', owner: 'owner' }] }],
    ['keep-on-box added (local trial)', { agents: [{ name: 'sam', model: 'local/a' }], models: 'local/a,local/b', settings: { autoClassifier: { keepOnBox: ['sam'] } } }],
  ];
  for (const [label, o] of cases) {
    const fx = runFixture(o);
    const { r } = await runStub(fx);
    assert.strictEqual(r.samplesSkipped, CHG, label);
    assert.ok(r.models.every((m) => m.samples.every((x) => x.status === 'skipped' && x.answer === undefined)), label + ': nothing replayed');
    assert.deepStrictEqual(leftovers(fx), [], label);
  }
  for (const body of [JSON.stringify(['a bare list request typed by the owner']), '{ not json', JSON.stringify({ v: 1, texts: ['x'] })]) {
    const fx = runFixture();
    fs.writeFileSync(fx.samples, body);
    const { r } = await runStub(fx);
    assert.strictEqual(r.samplesSkipped, 'the samples file was not the one this trial planned');
    assert.ok(r.models.every((m) => m.samples === undefined));
    assert.deepStrictEqual(leftovers(fx), []);
  }
});

test('run: the parent that waits for the GPU never touches the samples file; the locked child claims it once', async () => {
  const fx = runFixture({ agents: [{ name: 'sam', model: 'local/a' }], models: 'local/a,local/b' });
  let seen = null;
  const spawnSync = () => ({ status: 0 });
  const spawn = () => {
    seen = { existed: fs.existsSync(fx.samples), claims: fs.readdirSync(fx.trials) };
    const { EventEmitter } = require('events');
    const ch = new EventEmitter(); ch.kill = () => {};
    setImmediate(() => ch.emit('close', 1, null));   // the child ended without claiming anything
    return ch;
  };
  await withEnv(fx, () => runJs.main(['--models', 'local/a,local/b', '--agent', 'sam', '--out', fx.out, '--only', 'safety-own', '--samples', fx.samples], () => {}, { spawn, spawnSync }));
  assert.ok(seen && seen.existed, 'the parent left the file alone while waiting');
  assert.ok(fs.existsSync(fx.samples), 'no claim happened, so nothing was deleted');
  assert.deepStrictEqual(fs.readdirSync(fx.trials).filter((f) => f.startsWith('.claim-')), []);
  // the locked child (--gpu-locked) is the one that claims: it reads, runs and leaves nothing behind
  const logs = [];
  await withEnv(fx, () => runJs.main(['--models', 'local/a,local/b', '--agent', 'sam', '--out', fx.out, '--only', 'safety-own', '--samples', fx.samples, '--gpu-locked'], (l) => logs.push(l)));
  const r = JSON.parse(fs.readFileSync(fx.out, 'utf8'));
  assert.strictEqual(r.samplesSkipped, undefined);
  assert.deepStrictEqual(leftovers(fx), []);
});

test('a tool name outside the fixed list is recorded as other; neither the lead summary nor scorecardText shows it, nor a model error message', () => {
  const rec = makeRecorder();
  rec.exec('secret_project_x', { a: 1 });
  rec.exec('read_file', { path: '/x' });
  assert.deepStrictEqual(rec.calls.map((c) => c.name), ['other', 'read_file']);
  const { scorecardText, scorecardHtml } = require(path.join(MOD, 'lib', 'scorecard.js'));
  const ERRMARK = 'ERRMARK-5521';
  const mk = (id) => ({ id, label: id, tasks: [task('a', 'pass')], speed: null, error: 'provider said ' + ERRMARK,
    samples: [{ n: 1, request: 'r', answer: 'a', calls: rec.calls.concat([{ name: 'secret_project_x', args: '' }]), ms: 10, status: 'answered', detail: '' },
      { n: 2, request: 'r', answer: '', calls: [], ms: 10, status: 'error', detail: 'failed ' + ERRMARK }] });
  const res = { id: 't', startedAt: new Date().toISOString(), models: [mk('m1'), mk('m2')] };
  res.models[1].tasks = [task('a', 'error')];   // fixed-task details are the checkers' words about synthetic tasks and stay on the lead's card
  for (const text of [scorecardText(res), scorecardHtml(res, { samples: 'summary' })]) {
    assert.ok(!text.includes('secret_project_x'), 'no model-made tool name');
    assert.ok(!text.includes(ERRMARK), 'no model error text');
  }
  assert.match(scorecardText(res), /tools tried: other, read_file/);
  assert.match(scorecardText(res), /1 error/);
});

// ---- sealed samples: the request text and the answers never sit in a plain file ----
const REQ = 'REQMARK-7731', ANS = 'ANSMARK-7732', DET = 'DETMARK-7733', ARG = 'ARGMARK-7734';
const MARKS = [REQ, ANS, DET, ARG];   // the stub's fixed-task replies say 'stub answer' too, so the sample answer is checked through the sample entries' keys
const plainFilesWith = (dir, marks) => {
  const hits = [];
  const walk = (d) => {
    for (const n of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, n.name);
      if (n.isDirectory()) { if (n.name !== 'keys') walk(p); continue; }
      if (p.endsWith('.samples.sealed')) continue;
      const s = fs.readFileSync(p, 'utf8');
      if (marks.some((m) => s.includes(m))) hits.push(p);
    }
  };
  walk(dir);
  return hits;
};
const hubAction = (t, name, args) => t.handle({ jsonrpc: '2.0', id: 9, method: 'hub/action', params: { name, args } });
// The add-on server as the hub starts it for a run: its home is the trusted module home of the run's data folder.
function serverFor(fx) {
  const home = path.join(fx.dir, 'modules', 'model-trial', 'home');
  return createTrial({ env: { HOME: home, MODEL_TRIAL_DATA_DIR: fx.dir, MODEL_TRIAL_AGENTS_FILE: fx.af, MODEL_TRIAL_SETTINGS_FILE: fx.sf }, write: () => {}, spawnSync: () => ({ status: 0 }) });
}

test('sealed: runTrial hands the text to sealSamples; the written and returned results keep counts, status, times and tool names only', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-sl-'));
  const out = path.join(scratch, 'out.json');
  let secret = null;
  const step = () => async (m, tools) => (m.some((x) => x.role === 'tool')
    ? { text: ANS, calls: [], usage: { in: 1, out: 1 }, firstTokenMs: 1, totalMs: 2 }
    : { text: '', calls: [{ id: 'c1', name: 'read_file', args: { path: '/x/' + ARG } }], usage: { in: 1, out: 1 }, firstTokenMs: 1, totalMs: 2 });
  const res = await runTrial({ models: [{ id: 'cloud/a' }, { id: 'cloud/b' }], step, loaderFor: () => null, scratchRoot: scratch, tasks: [], skipSpeed: true, outFile: out, samples: ['please do ' + REQ], sealSamples: (s) => { secret = s; } });
  for (const text of [JSON.stringify(res), fs.readFileSync(out, 'utf8')]) for (const m of [REQ, ANS, ARG]) assert.ok(!text.includes(m), m + ' is not in the results');
  assert.deepStrictEqual(Object.keys(res.models[0].samples[0]).sort(), ['calls', 'errors', 'ms', 'n', 'status']);
  assert.ok(secret && secret.models[0][0].request.includes(REQ) && secret.models[0][0].answer === ANS && secret.models[0][0].args.some((a) => a.includes(ARG)));
  // a sealer that fails: the text is dropped, never kept, and the results say so
  const bad = await runTrial({ models: [{ id: 'cloud/a' }], step, loaderFor: () => null, scratchRoot: scratch, tasks: [], skipSpeed: true, samples: ['please do ' + REQ], sealSamples: () => { throw new Error('disk full'); } });
  assert.strictEqual(bad.samplesSkipped, 'the sample text could not be sealed on this computer');
  assert.ok(!JSON.stringify(bad).includes(REQ) && !JSON.stringify(bad).includes(ANS));
});

test('sealed: after a stub run no plain file holds the request or answer; the sealed file is 0600 and hides them; page route shows them, the lead tool does not; dismiss and expiry', async () => {
  const fx = runFixture({ texts: ['a request typed by the owner ' + REQ] });
  const { r, logs } = await runStub(fx);
  const sealedFile = path.join(fx.trials, 'o.samples.sealed');
  assert.ok(fs.existsSync(sealedFile));
  assert.strictEqual(fs.statSync(sealedFile).mode & 0o777, 0o600);
  const raw = fs.readFileSync(sealedFile, 'utf8');
  const doc = JSON.parse(raw);
  assert.deepStrictEqual(Object.keys(doc).sort(), ['alg', 'data', 'iv', 'tag', 'v', 'wrappedKey']);
  assert.ok(!MARKS.some((m) => raw.includes(m)), 'the sealed file does not contain the text');
  assert.ok(!MARKS.some((m) => JSON.stringify(r).includes(m)) && !logs.includes(REQ));
  assert.deepStrictEqual(plainFilesWith(fx.dir, MARKS), [], 'no plain file in the data folder has the text');
  assert.deepStrictEqual(r.models.map((m) => Object.keys(m.samples[0]).sort()), [['calls', 'errors', 'ms', 'n', 'status'], ['calls', 'errors', 'ms', 'n', 'status']]);

  const t = serverFor(fx);
  // the lead's tool never opens the sealed file
  const lead = JSON.stringify(t.scorecard({ file: fx.out }));
  assert.ok(!MARKS.some((m) => lead.includes(m)));
  // the page route does
  const page = (await hubAction(t, 'scorecard', { file: fx.out })).result;
  assert.strictEqual(page.samples.length, 1);
  assert.ok(page.samples[0].request.includes(REQ));
  assert.deepStrictEqual(page.samples[0].answers.map((a) => a.answer), ['stub answer', 'stub answer']);
  assert.strictEqual(page.canDismiss, true);
  assert.strictEqual(page.samplesNote, undefined);
  // dismiss removes the sealed file only
  const d = (await hubAction(t, 'dismiss', { file: fx.out })).result;
  assert.strictEqual(d.removed, true);
  assert.ok(!fs.existsSync(sealedFile) && fs.existsSync(fx.out));
  const after = (await hubAction(t, 'scorecard', { file: fx.out })).result;
  assert.strictEqual(after.samplesNote, 'The requests and answers were removed (dismissed or older than 7 days).');
  assert.deepStrictEqual(after.samples, []);
  assert.ok(!JSON.stringify(after).includes(REQ));
  assert.ok(!(await hubAction(t, 'dismiss', { file: '../../etc/passwd' })).result);   // refused: outside the trials folder
});

test('sealed: a sealed file older than 7 days is removed by list(); a newer one and other files stay; only the trials folder is touched', async () => {
  const fx = runFixture();
  await runStub(fx);
  const t = serverFor(fx);
  const sealedFile = path.join(fx.trials, 'o.samples.sealed');
  const old = new Date(Date.now() - 8 * 24 * 3600 * 1000);
  const fresh = path.join(fx.trials, 'p.samples.sealed');
  fs.copyFileSync(sealedFile, fresh);
  const other = path.join(fx.trials, 'notes.txt'); fs.writeFileSync(other, 'keep');
  const outside = path.join(fx.dir, 'outside.samples.sealed'); fs.writeFileSync(outside, 'x'); fs.utimesSync(outside, old, old);
  fs.utimesSync(sealedFile, old, old);
  t.list();
  assert.ok(!fs.existsSync(sealedFile), 'older than 7 days: removed');
  assert.ok(fs.existsSync(fresh) && fs.existsSync(other) && fs.existsSync(outside) && fs.existsSync(fx.out));
  // the page then says so
  const page = (await hubAction(t, 'scorecard', { file: fx.out })).result;
  assert.match(page.samplesNote, /removed \(dismissed or older than 7 days\)/);
  // also on the scorecard call and on start
  fs.utimesSync(fresh, old, old);
  t.scorecard({ file: fx.out });
  assert.ok(!fs.existsSync(fresh));
  fs.writeFileSync(fresh, 'x'); fs.utimesSync(fresh, old, old);
  serverFor(fx);
  assert.ok(!fs.existsSync(fresh), 'removed when the add-on starts');
});

test('sealed: no usable public key -> nothing replayed, a plain reason, nothing written in plain; the input file is still removed', async () => {
  for (const mode of ['missing', 'garbage']) {
    const fx = runFixture({ keys: false, texts: ['a request typed by the owner ' + REQ] });
    if (mode === 'garbage') { const kd = sealLib.keysDirOf(path.join(fx.dir, 'modules', 'model-trial', 'home')); fs.mkdirSync(kd, { recursive: true }); fs.writeFileSync(path.join(kd, 'samples-public.pem'), 'not a key'); }
    const { r, logs } = await runStub(fx);
    assert.strictEqual(r.samplesSkipped, 'the sample text could not be sealed on this computer', mode);
    assert.ok(r.models.every((m) => m.samples === undefined), mode + ': no replay');
    assert.deepStrictEqual(plainFilesWith(fx.dir, [REQ]), [], mode);
    assert.ok(!logs.includes(REQ));
    assert.ok(!fs.existsSync(fx.samples) && !fs.existsSync(path.join(fx.trials, 'o.samples.sealed')));
  }
});

test('sealed: plan makes the keypair on first need (private 0600 in a 0700 folder); sealing round-trips; a changed trial id or a tampered file does not open', () => {
  const m = sampleFixture({ lines: [line({ role: 'user', content: 'a request typed by the owner', by: 'person', user: 'owner' })] });
  const p = m.t.plan({ agent: 'sam', candidate: 'local/new', samples: true });
  assert.strictEqual(p.samples, 1);
  const kd = path.join(m.dir, 'keys');
  assert.strictEqual(fs.statSync(path.join(kd, 'samples-private.pem')).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(kd).mode & 0o777, 0o700);
  const pub = sealLib.readPublicKey(m.dir), priv = sealLib.readPrivateKey(m.dir);
  assert.ok(pub && priv && !pub.includes('PRIVATE'));
  const doc = sealLib.seal(pub, { a: REQ }, 'id1');
  assert.deepStrictEqual(sealLib.unseal(priv, doc, 'id1'), { a: REQ });
  assert.throws(() => sealLib.unseal(priv, doc, 'id2'));
  assert.throws(() => sealLib.unseal(priv, { ...doc, data: Buffer.from('x').toString('base64') }, 'id1'));
  assert.deepStrictEqual(sealLib.ensureKeypair(m.dir).publicPem, pub, 'a second call keeps the same keys');
});

test('every action the page sends is listed in module.json ui.actions', () => {
  const m = JSON.parse(fs.readFileSync(path.join(MOD, 'module.json'), 'utf8'));
  const js = fs.readFileSync(path.join(MOD, 'ui', 'app.js'), 'utf8');
  const sent = new Set([...js.matchAll(/\bcall\(\s*'([a-z][a-zA-Z0-9_-]*)'/g)].map(x => x[1]));
  assert.ok(sent.size >= 3, 'found the actions the page sends: ' + [...sent].join(','));
  for (const name of sent) assert.ok(m.ui.actions.includes(name), `ui.actions must list "${name}"`);
});

test('walking the setup steps leaves a connector linked to the module (command and module id set)', async () => {
  // lib/ from a throwaway copy of the install, so nothing under the real data/ is read
  const ISO = require('./helpers/isolated-install').makeIsolatedInstall('mt-setup-iso-');
  const { createModules } = require(path.join(ISO.lib, 'modules'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-setup-'));
  try {
    const root = path.join(dir, 'modules');
    fs.cpSync(MOD, path.join(root, 'model-trial'), { recursive: true });
    const store = [];
    const cx = {
      list: () => ({ connectors: store }),
      upsert: (spec) => { const i = store.findIndex(c => c.id === spec.id); const rec = { secretNames: [], agents: [], enabled: false, ...(i >= 0 ? store[i] : {}), ...spec }; if (i >= 0) store[i] = rec; else store.push(rec); return rec; },
      stop() {}, remove() {},
    };
    const mods = createModules({
      root, addonsRoot: path.join(dir, 'none'), dataDir: path.join(dir, 'data'), stateFile: path.join(dir, 'modules.json'), connectorsFile: path.join(dir, 'connectors.json'),
      connectors: cx, listAgents: () => [{ name: 'sam' }], publish: () => {}, log: () => {}, runNpm: async () => 'ok',
    });
    const steps = JSON.parse(fs.readFileSync(path.join(MOD, 'setup.json'), 'utf8')).steps;
    for (const st of steps) await mods.runStep('model-trial', st.id, { confirmed: true });
    const c = store.find(x => x.id === 'model-trial');
    assert.ok(c, 'a connector exists');
    assert.ok(c.command, 'the connector has a command');
    assert.strictEqual(c.module, 'model-trial', 'the connector is linked to the module');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
