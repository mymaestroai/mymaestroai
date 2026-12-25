'use strict';
// The lead's local models tool (lib/local-model-tool, wired in lib/sdk-chat.js next to change_setting): offered exactly when change_setting
// is; only an admin; list needs no card; add / edit / enable / disable / remove always ask on a fixed card that shows the whole entry
// (the full command), validated before the card; after Confirm the registry, the llama-swap config and the settings journal (store
// "localmodels", by the lead) are written; a change between the card and Confirm gives ONE new card; the tool never taints the turn.
// Runs against a throwaway install copy (test/helpers/isolated-install.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('lmtool-', { copy: ['templates/settings-records.json'] });
const L = (m) => require(path.join(inst.lib, m));
const lmTool = L('local-model-tool');
const settingsTool = L('settings-tool');
const journal = L('settings-journal');
const lm = L('local-models').getLocalModels();
const discovery = L('model-discovery');
const sdk = L('sdk-chat');
const temporal = L('temporal-workers');
const auth = L('auth').getAuth();
const S = sdk.__settingsTool;
const CONFIG = path.join(inst.data, 'local-models', 'config.yaml');
const STATE = path.join(inst.data, 'local-models.json');

const admin = auth.createUser({ login: 'owner@example.com', name: 'Owner', role: 'admin', password: 'owner-long-password-1' }).user;
const sam = auth.createUser({ login: 'sam@example.com', name: 'Sam', role: 'member', password: 'sam-long-password-1' }).user;
fs.writeFileSync(path.join(inst.data, 'agents.json'), JSON.stringify([
  { name: 'maestro', model: 'openai/gpt-5.6', display: 'Maestro', category: 'primary', lead: true },
  { name: 'harbor', model: 'openai/gpt-5.6', display: 'Harbor', category: 'specialist' },
]));

// a real executable (node itself) and a model file in the throwaway folder
const EXE = process.execPath;
const GGUF = path.join(inst.root, 'models', 'tiny.gguf');
fs.mkdirSync(path.dirname(GGUF), { recursive: true });
fs.writeFileSync(GGUF, 'GGUF');
const CMD = `env CUDA_VISIBLE_DEVICES=0 ${EXE} --serve --port \${PORT} --ctx 8192`;

// no graphics card list (the tests never ask the real one: no nvidia-smi); a test of cards passes its own
const NO_CARDS = { list: async () => ({ ok: true, cards: [] }) };
let rediscovered = 0;
let n = 0;
function turn(over = {}) { return { turnId: `lm-t${++n}`, origin: { kind: 'user' }, personKey: admin.id, tainted: false, typed: '', voice: false, ...over }; }
/** One local_model call; the fake card answers with `answer` (or a function of the card). Returns { out, cards, emitted }. */
async function run(args, { t = turn(), answer = 'Confirm', stillOffered = () => true, deps = {} } = {}) {
  const cards = [], emitted = [];
  const tool = lmTool.createLocalModelTool({ rediscover: () => { rediscovered++; return Promise.resolve(); }, gpuCards: NO_CARDS, ...deps });
  const ctx = {
    agentName: 'maestro', turn: t, stillOffered, emit: (ids) => emitted.push(...ids),
    ask: async (a) => { cards.push(a); return typeof answer === 'function' ? answer(a) : answer; },
  };
  // updated on purpose (confirm-card context): every change needs the agent's reason now; a test of the refusal passes reason: null
  const withReason = args && typeof args === 'object' && args.action !== 'list' && !('reason' in args) ? { ...args, reason: 'the owner asked for it' } : args;
  const out = await tool.run(withReason, ctx);
  return { out, cards, emitted, t };
}
const entryOf = (id) => journal.list({ limit: 500 }).find((e) => e.store === 'localmodels' && e.key === `localmodels.${id}`);
const lmEntries = () => journal.list({ limit: 500 }).filter((e) => e.store === 'localmodels').length;
const config = () => { try { return fs.readFileSync(CONFIG, 'utf8'); } catch { return ''; } };
const label = (card, l) => (card.change.details.find((d) => d.label === l) || {}).value;

// ── offered ─────────────────────────────────────────────────────────────────────────────────────────
function fakeRes() {
  const chunks = [];
  return {
    chunks, writableEnded: false, destroyed: false, on() {}, write(s) { chunks.push(String(s)); return true; },
    events() { const out = []; for (const c of chunks) for (const line of c.split('\n')) if (line.startsWith('data: ')) { try { out.push(JSON.parse(line.slice(6))); } catch { /* not json */ } } return out; },
  };
}
function startTurn(agent, over = {}) { const t = { ...turn(over), abortController: new AbortController() }; S.turnRegistry.set(agent, t); return t; }
const fakeSdk = { tool: (name, description, shape, handler, extra) => ({ name, description, shape, handler, extra }), createSdkMcpServer: (o) => o };
const gatewayNames = (agent = 'maestro', depth = 0) => sdk.__forOwner.getWorkspaceTools(agent, fakeRes(), depth, false, null).map((t) => t.name);
const clientNames = async (agent = 'maestro', depth = 0) => (await S.buildHubMcpServer(agent, fakeRes(), fakeSdk, { consultationDepth: depth })).tools.map((t) => t.name);

test('local_model is in the lead\'s tool list on both paths in a typed turn, and never in a consultation, a hand-off to it or a hub task', async () => {
  startTurn('maestro');
  assert.ok(gatewayNames().includes('local_model'), 'gateway path');
  assert.ok(gatewayNames().includes('change_setting'));
  assert.ok((await clientNames()).includes('local_model'), 'Claude client path');
  // the lead's own scheduled tasks, hand-off reports and job notices offer it too (with the owner's card): test/local-model-full.test.js
  for (const kind of ['consultation', 'hand_off', 'task', 'alert', 'consult_reply']) {
    startTurn('maestro', { origin: { kind } });
    assert.ok(!gatewayNames().includes('local_model'), `${kind}: gateway`);
    assert.ok(!(await clientNames()).includes('local_model'), `${kind}: client`);
  }
  startTurn('maestro', { personKey: null });
  assert.ok(!gatewayNames().includes('local_model'), 'no person');
  startTurn('harbor');
  assert.ok(!gatewayNames('harbor').includes('local_model'), 'not the lead');
  startTurn('maestro');
  assert.ok(!gatewayNames('maestro', 1).includes('local_model'), 'depth 1 (consulted)');
  const w = temporal.createVirtual({ parent: 'maestro', model: 'openai/gpt-5.6' });
  try {
    startTurn(w.id);
    assert.ok(!gatewayNames(w.id).includes('local_model'), 'a temporary worker');
    assert.ok(!(await clientNames(w.id)).includes('local_model'), 'a temporary worker, client');
  } finally { temporal.releaseVirtual(w.id); }
  // called after the turn changed: refused at call time, nothing written
  startTurn('maestro');
  const stale = sdk.__forOwner.getWorkspaceTools('maestro', fakeRes(), 0, false, null).find((t) => t.name === 'local_model');
  startTurn('maestro', { origin: { kind: 'consultation' } });
  const out = await stale.handler({ action: 'add', id: 'stale', model: { engine: 'command', cmd: CMD } });
  assert.match(out, /only be changed in a turn/);
  assert.equal(lm.models.get('stale'), null);
});

test('the tool does not taint the turn; the zod shape and JSON parameters list the ten actions', () => {
  const t = turn();
  settingsTool.noteTool(t, 'local_model');
  settingsTool.noteTool(t, 'mcp__agent-hub__local_model');
  assert.equal(t.tainted, false);
  assert.ok(settingsTool.UNTAINTED_TOOLS.has('local_model'));
  assert.deepEqual(lmTool.PARAMETERS.properties.action.enum, ['list', 'add', 'edit', 'enable', 'disable', 'remove', 'fetch', 'files', 'remove_file', 'engine_update']);
  const z = require(path.join(inst.inst, 'node_modules', 'zod'));
  const shape = z.object(lmTool.zodShape(z));
  assert.equal(shape.safeParse({ action: 'add', id: 'x', model: { engine: 'command', cmd: 'x', env: ['A=1'], ttl: null } }).success, true);
  assert.equal(shape.safeParse({ action: 'nope' }).success, false);
});

test('a member, and a person whose account cannot be found, are refused with the Local models page; nothing is written and no card', async () => {
  for (const personKey of [sam.id, 'no-such-user']) {
    for (const args of [{ action: 'list' }, { action: 'add', id: 'mm', model: { engine: 'command', cmd: CMD } }]) {
      const r = await run(args, { t: turn({ personKey }) });
      assert.equal(r.cards.length, 0);
      assert.match(r.out, /only an admin/);
      assert.match(r.out, /\(\/local-models\)/);
    }
  }
  assert.equal(lm.models.get('mm'), null);
});

test('add: a card with every detail row (the full command), then Confirm writes the registry, the llama-swap config and the journal', async () => {
  rediscovered = 0;
  const t = turn();
  const r = await run({ action: 'add', id: 'tm1', model: { name: 'Tiny one', engine: 'command', cmd: CMD, ctx: 8192, ttl: 900, extraArgs: '--flash', env: ['FOO=1', 'BAR=two'], aliases: ['tiny'] } }, { t });
  // env lines: the journal keeps their names only (restorable: false), so the reply promises no Undo
  assert.equal(r.out, `Local model tm1 added. Agents can use it as local/tm1. ${lmTool.NO_UNDO}`);
  assert.doesNotMatch(r.out, /Undo is in the chat/);
  assert.equal(r.cards.length, 1);
  const c = r.cards[0];
  assert.deepEqual(c.options, ['Confirm', 'Cancel']);
  assert.equal(c.fixed, true); assert.equal(c.allow_skip, false); assert.equal(c.adminOnly, true); assert.equal(c.forUser, String(admin.id));
  assert.equal(c.change.name, 'Local model tm1');
  // confirm-card polish S2: the words on the two buttons; the answers stay Confirm / Cancel (the options above)
  assert.equal(c.change.yesLabel, 'Yes, do it');
  assert.equal(c.change.noLabel, 'No, leave it');
  assert.equal(c.change.before, 'not there');
  assert.match(c.change.after, /^command /);
  assert.equal(c.change.meaning, 'Adds a local model agents can use as local/tm1. The command runs on this computer when a request needs the model. Saving this stops the local models that are loaded now, also in the middle of an answer; they load again when next asked.');
  // extraArgs: a command engine runs its cmd as written (lib/local-models cmdFor), so the extra arguments are not stored and have no row
  assert.deepEqual(c.change.details.map((d) => d.label), ['Id', 'Engine', 'Context', 'Command', 'Environment', 'When idle / enabled']);
  assert.equal(label(c, 'Command'), CMD, 'the FULL command');
  assert.match(label(c, 'Id'), /^tm1 \(Tiny one\); also answers to tiny$/);
  assert.equal(label(c, 'Environment'), 'FOO=1\nBAR=two');
  assert.equal(label(c, 'When idle / enabled'), 'unloads after 900 s idle; enabled');
  assert.equal(label(c, 'Context'), '8192 tokens');
  // written
  const rec = lm.models.get('tm1');
  assert.equal(rec.cmd, CMD);
  assert.equal(rec.extraArgs, '', 'unused by a command engine: not stored');
  assert.equal(JSON.parse(fs.readFileSync(STATE, 'utf8')).models.find((m) => m.id === 'tm1').cmd, CMD);
  assert.match(config(), /"tm1":/);
  assert.ok(config().includes(JSON.stringify(CMD)), 'the command is in the llama-swap config');
  const e = entryOf('tm1');
  assert.ok(e, 'journal entry in store localmodels');
  assert.equal(e.who.kind, 'lead'); assert.equal(e.who.agent, 'maestro'); assert.equal(e.who.user, String(admin.id));
  assert.equal(e.before, undefined);
  assert.equal(e.after.id, 'tm1'); assert.equal(e.after.cmd, CMD);
  assert.equal(e.restorable, false, 'env lines: not restorable');
  assert.deepEqual(r.emitted, [e.id], 'settings_changed carries the entry');
  assert.equal(rediscovered, 1, 'the model list is refreshed');
  assert.equal(t.tainted, false, 'the tool did not taint the turn');
});

test('add with a model file (llama.cpp): the card shows the model file and the proxy default; the default rediscovery runs through model-discovery', async () => {
  let ran = 0;
  discovery._setRunForTest(() => { ran++; return Promise.resolve({}); });
  try {
    const tool = lmTool.createLocalModelTool();   // the hub's own rediscover
    const cards = [];
    const out = await tool.run({ action: 'add', id: 'gg1', model: { engine: 'llama.cpp', path: GGUF }, reason: 'the owner asked for it' }, { agentName: 'maestro', turn: turn(), stillOffered: () => true, emit: () => {}, ask: async (a) => { cards.push(a); return 'Confirm'; } });
    assert.match(out, /^Local model gg1 added\./, out);
    assert.equal(label(cards[0], 'Model file'), GGUF);
    assert.equal(label(cards[0], 'When idle / enabled'), 'unloads after the proxy default; enabled');
    assert.match(label(cards[0], 'Engine'), /^llama\.cpp, 99 layers on the GPU$/);
    await new Promise((r) => setImmediate(r));
    assert.ok(ran >= 1, 'runDiscovery ran');
  } finally { discovery._setRunForTest(null); }
});

test('Cancel or no answer changes nothing', async () => {
  const before = lmEntries();
  for (const answer of ['Cancel', 'NO_ANSWER', () => { throw new Error('gone'); }]) {
    const r = await run({ action: 'add', id: 'cx1', model: { engine: 'command', cmd: CMD } }, { answer });
    assert.equal(r.cards.length, 1);
    assert.match(r.out, /^Not changed: the person did not confirm/);
  }
  assert.equal(lm.models.get('cx1'), null);
  assert.ok(!config().includes('"cx1"'));
  assert.equal(lmEntries(), before);
});

test('add of an existing id is refused (use edit); edit/enable/disable/remove of an unknown id are refused; no card', async () => {
  await run({ action: 'add', id: 'ex1', model: { engine: 'command', cmd: CMD } });
  const a = await run({ action: 'add', id: 'ex1', model: { engine: 'command', cmd: CMD } });
  assert.equal(a.cards.length, 0); assert.match(a.out, /already exists\. Use edit/);
  for (const action of ['edit', 'enable', 'disable', 'remove']) {
    const r = await run({ action, id: 'nope1', model: { ctx: 1 } });
    assert.equal(r.cards.length, 0, action); assert.match(r.out, /no local model with the id nope1/, action);
  }
});

test('edit merges the given fields into the entry; enable/disable flip it; remove removes it; each journaled', async () => {
  await run({ action: 'add', id: 'ed1', model: { name: 'Edit me', engine: 'command', cmd: CMD, ctx: 4096, notes: 'keep' } });
  const e = await run({ action: 'edit', id: 'ed1', model: { ctx: 16384, ttl: 0 } });
  assert.match(e.out, /^Local model ed1 changed\./, e.out);
  assert.match(e.cards[0].change.before, /context 4096 tokens/);
  assert.match(e.cards[0].change.after, /context 16384 tokens/);
  assert.equal(label(e.cards[0], 'When idle / enabled'), 'unloads after never (stays loaded); enabled');
  assert.equal(label(e.cards[0], 'Notes'), 'keep', 'the notes are a row');
  const rec = lm.models.get('ed1');
  assert.equal(rec.ctx, 16384); assert.equal(rec.ttl, 0); assert.equal(rec.cmd, CMD); assert.equal(rec.notes, 'keep'); assert.equal(rec.name, 'Edit me');
  assert.equal(entryOf('ed1').before.ctx, 4096);
  assert.equal(entryOf('ed1').after.ctx, 16384);
  // nothing to change: no card
  const same = await run({ action: 'edit', id: 'ed1', model: { ctx: 16384 } });
  assert.equal(same.cards.length, 0); assert.match(same.out, /already like that/);
  // the id cannot change through edit
  const rid = await run({ action: 'edit', id: 'ed1', model: { id: 'other' } });
  assert.equal(rid.cards.length, 0); assert.match(rid.out, /id cannot be changed/);
  // disable / enable
  const d = await run({ action: 'disable', id: 'ed1' });
  assert.match(d.out, /^Local model ed1 disabled\./, d.out);
  assert.equal(lm.models.get('ed1').enabled, false);
  assert.ok(!config().includes('"ed1"'), 'a disabled model is not in the config');
  assert.match(d.cards[0].change.meaning, /no longer use local\/ed1/);
  assert.equal((await run({ action: 'disable', id: 'ed1' })).cards.length, 0, 'already disabled: no card');
  const en = await run({ action: 'enable', id: 'ed1' });
  assert.match(en.out, /^Local model ed1 enabled\./, en.out);
  assert.equal(lm.models.get('ed1').enabled, true);
  assert.match(config(), /"ed1":/);
  // remove
  const rm = await run({ action: 'remove', id: 'ed1' });
  assert.match(rm.out, /^Local model ed1 removed\./, rm.out);
  assert.equal(rm.cards[0].change.after, 'removed');
  assert.equal(label(rm.cards[0], 'Command'), CMD, 'the card shows the entry that goes');
  assert.equal(lm.models.get('ed1'), null);
  assert.ok(!config().includes('"ed1"'));
  const last = entryOf('ed1');
  assert.equal(last.after, undefined); assert.equal(last.before.id, 'ed1');
});

test('bad entries are refused before any card: no ${PORT}, a relative or missing program, a missing or relative model file, control characters, a bad id, a used alias', async () => {
  const cases = [
    [{ engine: 'command', cmd: `${EXE} --serve` }, /\$\{PORT\}/],
    [{ engine: 'command', cmd: 'llama-server --port ${PORT}' }, /must be an absolute path/],
    [{ engine: 'command', cmd: 'env A=1 B=2 ./serve --port ${PORT}' }, /"\.\/serve" must be an absolute path/],
    [{ engine: 'command', cmd: '/no/such/program --port ${PORT}' }, /not an executable file/],
    [{ engine: 'command', cmd: `${GGUF} --port \${PORT}` }, /not an executable file/],
    [{ engine: 'llama.cpp', path: '/no/such/model.gguf' }, /not a file on this computer/],
    [{ engine: 'llama.cpp', path: 'models/x.gguf' }, /must be an absolute path/],
    [{ engine: 'llama.cpp' }, /path: the model file/],
    [{ engine: 'command', cmd: `${EXE} --port \${PORT}\nrm -rf /` }, /control character/],
    [{ engine: 'command', cmd: CMD, env: ['A=1\u0007'] }, /control character/],
    [{ engine: 'banana', cmd: CMD }, /engine: one of/],
    [{ engine: 'command', cmd: CMD, aliases: ['tiny'] }, /already used by the local model tm1/],
  ];
  for (const [model, re] of cases) {
    const r = await run({ action: 'add', id: 'bad1', model });
    assert.equal(r.cards.length, 0, JSON.stringify(model));
    assert.match(r.out, /^Not changed: /, r.out);
    assert.match(r.out, re, r.out);
  }
  const badId = await run({ action: 'add', id: 'bad id!', model: { engine: 'command', cmd: CMD } });
  assert.equal(badId.cards.length, 0); assert.match(badId.out, /id: letters/);
  assert.equal(lm.models.get('bad1'), null);
  // the program finder: env and NAME=value words are skipped, quotes are words
  assert.equal(lmTool.programOf(`env A=1 "${EXE}" --port \${PORT}`), EXE);
  assert.equal(lmTool.programOf('A=1 /bin/x y'), '/bin/x');
  assert.equal(lmTool.programOf("'/opt/my server/run' x"), '/opt/my server/run');
});

test('the entry changed between the card and Confirm: ONE new card made from the entry now; changed again: nothing written', async () => {
  await run({ action: 'add', id: 'race1', model: { engine: 'command', cmd: CMD, ctx: 1000 } });
  let first = true;
  const r = await run({ action: 'edit', id: 'race1', model: { ttl: 60 } }, {
    answer: () => { if (first) { first = false; lm.models.upsert({ ...lm.models.get('race1'), ctx: 2000 }); } return 'Confirm'; },
  });
  assert.equal(r.cards.length, 2);
  assert.match(r.cards[1].question, /changed while the card was open\. It is now: .*context 2000 tokens/);
  assert.match(r.cards[1].change.after, /context 2000 tokens/, 'the new card keeps the other change');
  assert.match(r.out, /^Local model race1 changed\./, r.out);
  assert.equal(lm.models.get('race1').ctx, 2000); assert.equal(lm.models.get('race1').ttl, 60);
  // changed on both cards
  let k = 3000;
  const r2 = await run({ action: 'edit', id: 'race1', model: { ttl: 61 } }, { answer: () => { lm.models.upsert({ ...lm.models.get('race1'), ctx: k++ }); return 'Confirm'; } });
  assert.equal(r2.cards.length, 2);
  assert.match(r2.out, /changed again while the card was open/);
  assert.equal(lm.models.get('race1').ttl, 60);
  // add, and the id appears meanwhile: refused after the card
  const r3 = await run({ action: 'add', id: 'race2', model: { engine: 'command', cmd: CMD } }, { answer: () => { if (!lm.models.get('race2')) lm.models.upsert({ id: 'race2', engine: 'command', cmd: CMD, ctx: 5 }); return 'Confirm'; } });
  assert.equal(r3.cards.length, 1);
  assert.match(r3.out, /already exists/);
  assert.equal(lm.models.get('race2').ctx, 5);
});

test('after Confirm the offer and the person are checked again: a turn no longer offered, or a person who lost admin, changes nothing', async () => {
  let offered = true;
  const a = await run({ action: 'add', id: 'late1', model: { engine: 'command', cmd: CMD } }, { stillOffered: () => offered, answer: () => { offered = false; return 'Confirm'; } });
  assert.match(a.out, /only be changed in a turn/);
  let isAdmin = true;
  const b = await run({ action: 'add', id: 'late1', model: { engine: 'command', cmd: CMD } }, {
    deps: { personOf: () => ({ id: String(admin.id), isAdmin }) },
    answer: () => { isAdmin = false; return 'Confirm'; },
  });
  assert.equal(b.cards.length, 1);
  assert.match(b.out, /only an admin/);
  assert.equal(lm.models.get('late1'), null);
});

test('list needs no card and shows metadata only: id, name, engine, ctx, ttl, enabled and the program\'s or file\'s base name', async () => {
  const t = turn();
  const r = await run({ action: 'list' }, { t });
  assert.equal(r.cards.length, 0);
  const j = JSON.parse(r.out);
  const tm1 = j.models.find((m) => m.id === 'tm1');
  assert.deepEqual(tm1, { id: 'tm1', name: 'Tiny one', engine: 'command', ctx: 8192, ttl: 900, enabled: true, program: path.basename(EXE) });
  const gg1 = j.models.find((m) => m.id === 'gg1');
  assert.equal(gg1.file, path.basename(GGUF)); assert.equal(gg1.ttl, null); assert.equal(gg1.path, undefined);
  assert.ok(!r.out.includes(CMD) && !r.out.includes(GGUF), 'no command, no full path');
  assert.equal(t.tainted, false);
});

test('a tainted turn and a voice turn get the same card (never at once, never refused for it)', async () => {
  for (const over of [{ tainted: true }, { voice: true }, { typed: 'Add the local model tz1' }]) {
    const r = await run({ action: 'add', id: 'tz1', model: { engine: 'command', cmd: CMD } }, { t: turn(over), answer: 'Cancel' });
    assert.equal(r.cards.length, 1, JSON.stringify(over));
    assert.doesNotMatch(JSON.stringify(r.cards[0]), /taint|outside text|pasted|untrusted/i);
  }
  assert.equal(lm.models.get('tz1'), null);
});

test('through sdk-chat: the card goes out on the chat stream with the details rows kept by cleanChange; Cancel writes nothing', async () => {
  startTurn('maestro');
  const res = fakeRes();
  // reason added on purpose (confirm-card context): a change without it is refused before any card
  const p = S.runLocalModel('maestro', res, { action: 'add', id: 'sse1', model: { engine: 'command', cmd: CMD, env: ['X=1'] }, reason: 'the owner asked for it' }, 0, null);
  const findDeep = (o, pred, d = 0) => { if (!o || typeof o !== 'object' || d > 6) return null; if (pred(o)) return o; for (const v of Object.values(o)) { const r = findDeep(v, pred, d + 1); if (r) return r; } return null; };
  let card = null;
  for (let i = 0; i < 500 && !card; i++) { card = res.events().map((e) => findDeep(e, (x) => x.type === 'ask_user_question')).find(Boolean); if (!card) await new Promise((r) => setTimeout(r, 10)); }
  assert.ok(card, 'the card was sent');
  const change = findDeep(res.events(), (x) => x && x.name === 'Local model sse1');
  assert.ok(change && Array.isArray(change.details), 'details kept');
  assert.equal(change.details.find((d) => d.label === 'Command').value, CMD);
  sdk.handleAskResponse({ request_id: card.request_id, answers: { 0: 'Cancel' }, agent: 'maestro' }, { isAdmin: true, personKey: admin.id });
  assert.match(await p, /^Not changed: the person did not confirm/);
  assert.equal(lm.models.get('sse1'), null);
});

test('cleanChange keeps up to 10 string detail rows, cuts label to 40 and value to 2000, drops anything else; the old fields stay', () => {
  const rows = [{ label: 'x'.repeat(50), value: 'y'.repeat(2500) }, { label: 'n', value: 5 }, null, 'row', { label: 'ok', value: 'fine', extra: 1 }];
  for (let i = 0; i < 12; i++) rows.push({ label: `r${i}`, value: 'v' });
  const c = S.cleanChange({ name: 'N', before: 'b', after: 'a', meaning: 'm', details: rows });
  assert.equal(c.details.length, 10);
  assert.equal(c.details[0].label.length, 40);
  assert.equal(c.details[0].value.length, 2000);
  assert.deepEqual(c.details[1], { label: 'ok', value: 'fine' });
  assert.equal(c.name, 'N'); assert.equal(c.agent, null); assert.equal(c.restart, false);
  assert.equal(S.cleanChange({ name: 'N', details: 'nope' }).details, undefined);
  assert.equal(S.cleanChange({ name: 'N' }).details, undefined);
});

test('cleanChange keeps plain on a detail row only when it is boolean true', () => {
  const c = S.cleanChange({ name: 'N', details: [
    { label: 'p', value: 'v', plain: true },
    { label: 's', value: 'v', plain: 'true' }, { label: 'n', value: 'v', plain: 1 }, { label: 'f', value: 'v', plain: false },
    { label: 'o', value: 'v', plain: {} }, { label: 'u', value: 'v', plain: null },
  ] });
  assert.equal(c.details.length, 6);
  assert.deepEqual(c.details[0], { label: 'p', value: 'v', plain: true });
  for (const d of c.details.slice(1)) assert.ok(!('plain' in d), JSON.stringify(d));
});

test('an entry whose command (or other row) is longer than the card shows is refused before any card', async () => {
  const before = lmEntries();
  const longCmd = `${EXE} --serve --port \${PORT} ${'--flag value '.repeat(200)}`;
  const r = await run({ action: 'add', id: 'too-long', model: { engine: 'command', cmd: longCmd } });
  assert.equal(r.cards.length, 0);
  assert.match(r.out, /longer than 2000 characters/);
  assert.equal(lm.models.get('too-long'), null);
  assert.equal(lmEntries(), before);
});

test('an entry without environment lines or a credential is restorable: the reply promises the Undo', async () => {
  const r = await run({ action: 'add', id: 'undo1', model: { engine: 'command', cmd: CMD } });
  assert.equal(r.out, 'Local model undo1 added. Agents can use it as local/undo1. Undo is in the chat for 24 hours.');
  assert.equal(entryOf('undo1').restorable, true);
  // a credential in the command: scrubbed in the journal, not restorable, no Undo promised
  const s = await run({ action: 'add', id: 'undo2', model: { engine: 'command', cmd: `${CMD} --api-key abc123` } });
  assert.match(s.out, /cannot be undone from the chat/);
  assert.equal(entryOf('undo2').restorable, false);
});

test('list, refusals and declines never return a command, an argument or an environment value to the agent', async () => {
  const secretCmd = `${EXE} --serve --port \${PORT} --api-key SECRETVALUE`;
  lm.models.upsert({ id: 'sec1', engine: 'command', cmd: secretCmd, env: ['TOKEN=SECRETVALUE2'], extraArgs: '--x SECRETVALUE', ctx: 4096 });
  const texts = [];
  texts.push((await run({ action: 'list' })).out);
  const j = JSON.parse(texts[0]).models.find((m) => m.id === 'sec1');
  assert.deepEqual(Object.keys(j).sort(), ['ctx', 'enabled', 'engine', 'id', 'name', 'program', 'ttl']);
  assert.equal(j.program, path.basename(EXE));
  const dec = await run({ action: 'disable', id: 'sec1' }, { answer: 'Cancel' });
  assert.ok(dec.cards[0].change.details.some((d) => d.value.includes('SECRETVALUE')), 'the person\'s card has the full command');
  texts.push(dec.out);
  assert.equal(dec.out, 'Not changed: the person did not confirm. The local model sec1 is still command engine, context 4096 tokens, enabled.');
  // changed while the card was open: the second card's question, and the answer to the agent
  let first = true;
  const race = await run({ action: 'edit', id: 'sec1', model: { ctx: 8192 } }, {
    answer: () => { if (first) { first = false; lm.models.upsert({ ...lm.models.get('sec1'), ttl: 5 }); return 'Confirm'; } return 'Cancel'; },
  });
  assert.equal(race.cards.length, 2);
  texts.push(race.out, race.cards[1].question);
  texts.push((await run({ action: 'add', id: 'sec1', model: { engine: 'command', cmd: secretCmd } })).out);
  texts.push((await run({ action: 'edit', id: 'sec1', model: { ctx: 4096, ttl: 5 } })).out);
  for (const t of texts) { assert.ok(!t.includes('SECRETVALUE'), t); assert.ok(!t.includes('SECRETVALUE2'), t); assert.ok(!t.includes(EXE), t); }
  lm.models.remove('sec1');
});

test('the card shows every change: notes are a row; an edit whose change no row shows is refused; remove and the before entry are checked for the card\'s limits', async () => {
  await run({ action: 'add', id: 'nt1', model: { engine: 'command', cmd: CMD, notes: 'old note' } });
  const e = await run({ action: 'edit', id: 'nt1', model: { notes: 'new note' } });
  assert.match(e.out, /^Local model nt1 changed\./, e.out);
  assert.equal(label(e.cards[0], 'Notes'), 'new note');
  assert.ok(e.cards[0].change.details.length <= 10);
  // ngl is not shown for a command engine: the edit is refused before any card
  const ngl = await run({ action: 'edit', id: 'nt1', model: { ngl: 10 } });
  assert.equal(ngl.cards.length, 0);
  assert.match(ngl.out, /^Not changed: the confirm card would not show the change to ngl/);
  assert.equal(lm.models.get('nt1').ngl, 99);
  // the largest entry fits in 10 rows
  const full = { id: 'f', name: 'F', engine: 'llama.cpp', path: GGUF, mmproj: GGUF, draft: GGUF, draftArgs: '-x', ctx: 1, ngl: 1, maxOutput: 1, ttl: 1, aliases: ['g'], extraArgs: '-y', cmd: '', env: ['A=1'], notes: 'n', enabled: true };
  assert.equal(lmTool.detailsOf(full).length, 10);
  assert.equal(lmTool.cardProblem(full), null);
  // an entry stored with a row over 2000 characters (from the page): remove, disable and edit are refused before any card
  const longCmd = `${EXE} --serve --port \${PORT} ${'--flag value '.repeat(200)}`;
  lm.models.upsert({ id: 'big1', engine: 'command', cmd: longCmd });
  for (const [action, model] of [['remove'], ['disable'], ['edit', { ctx: 5 }]]) {
    const r = await run({ action, id: 'big1', model });
    assert.equal(r.cards.length, 0, action);
    assert.match(r.out, /longer than 2000 characters/, action);
  }
  assert.ok(lm.models.get('big1'));
  lm.models.remove('big1');
});

test('add: fields the engine does not use are not stored (the stored record is what the card shows); a non-default field no row shows is refused on add too', async () => {
  // llama.cpp with a model file AND a cmd: the card shows the file; the cmd is not stored (dropped, not refused)
  const a = await run({ action: 'add', id: 'strip-ll', model: { engine: 'llama.cpp', path: GGUF, cmd: `${EXE} --hidden HIDDENCMDTEXT --port \${PORT}` } });
  assert.match(a.out, /^Local model strip-ll added\./, a.out);
  assert.ok(!JSON.stringify(a.cards[0]).includes('HIDDENCMDTEXT'), 'the card never showed it');
  const ll = lm.models.get('strip-ll');
  assert.equal(ll.cmd, '', 'no cmd stored');
  assert.equal(ll.path, GGUF);
  assert.ok(!fs.readFileSync(STATE, 'utf8').includes('HIDDENCMDTEXT'), 'nowhere in local-models.json');
  assert.ok(!JSON.stringify(entryOf('strip-ll')).includes('HIDDENCMDTEXT'), 'nor in the journal');
  // draftArgs without a draft is not used by llama.cpp either
  const da = await run({ action: 'add', id: 'strip-da', model: { engine: 'llama.cpp', path: GGUF, draftArgs: '--draft-only DRAFTONLYTEXT' } });
  assert.match(da.out, /added/, da.out);
  assert.equal(lm.models.get('strip-da').draftArgs, '');
  // ninfer with a cmd and a projector: neither stored; its extra arguments are kept (cmdFor uses them)
  const ninferFile = path.join(inst.root, 'models', 'tiny.ninfer');
  fs.writeFileSync(ninferFile, 'NINFER');
  const ni = await run({ action: 'add', id: 'strip-ni', model: { engine: 'ninfer', path: ninferFile, cmd: `${EXE} --port \${PORT}`, mmproj: GGUF, ngl: 5, extraArgs: '--threads 4' } });
  assert.match(ni.out, /added/, ni.out);
  const nr = lm.models.get('strip-ni');
  assert.equal(nr.cmd, ''); assert.equal(nr.mmproj, ''); assert.equal(nr.ngl, 99); assert.equal(nr.extraArgs, '--threads 4');
  assert.equal(label(ni.cards[0], 'Extra arguments'), '--threads 4');
  // a command entry with a stray model path (and projector, draft, GPU layers, extra arguments): only the command is stored
  const c = await run({ action: 'add', id: 'strip-cmd', model: { engine: 'command', cmd: CMD, path: '/models/STRAYPATH.gguf', mmproj: GGUF, draft: GGUF, draftArgs: '-x', ngl: 7, extraArgs: '--stray STRAYARG', ctx: 4096, notes: 'kept note' } });
  assert.match(c.out, /^Local model strip-cmd added\./, c.out);
  const cr = lm.models.get('strip-cmd');
  assert.equal(cr.path, '', 'no path stored');
  assert.equal(cr.mmproj, ''); assert.equal(cr.draft, ''); assert.equal(cr.draftArgs, ''); assert.equal(cr.ngl, 99); assert.equal(cr.extraArgs, '');
  assert.equal(cr.cmd, CMD); assert.equal(cr.ctx, 4096); assert.equal(cr.notes, 'kept note');
  assert.ok(!fs.readFileSync(STATE, 'utf8').includes('STRAYPATH') && !fs.readFileSync(STATE, 'utf8').includes('STRAYARG'));
  assert.ok(!JSON.stringify(c.cards[0]).includes('STRAYPATH'));
  // every stored field of an added record is on the card: no field away from its default without a row
  for (const id of ['strip-ll', 'strip-da', 'strip-ni', 'strip-cmd']) assert.deepEqual(lmTool.unseenOnAdd(lm.models.get(id)), [], id);
  // the safety net itself (add): a field away from its default that no row shows is named
  assert.deepEqual(lmTool.unseenOnAdd({ id: 'x', name: 'x', engine: 'command', cmd: CMD, path: '/p', mmproj: '', draft: '', draftArgs: '', ctx: 0, ngl: 3, maxOutput: 0, ttl: null, aliases: [], extraArgs: '', env: [], enabled: true, notes: '' }), ['path', 'ngl']);
  assert.deepEqual(lmTool.onlyUsedFields({ engine: 'llama.cpp', path: '/p', cmd: 'c', draft: '/d', draftArgs: '-y' }), { engine: 'llama.cpp', path: '/p', cmd: '', draft: '/d', draftArgs: '-y' }, 'draftArgs with a draft is used');
});

// ── the graphics card of a model (gpu, gpuName) ───────────────────────────────────────────────────────
const U1 = 'GPU-11111111-2222-3333-4444-555555555555', U2 = 'GPU-66666666-7777-8888-9999-aaaaaaaaaaaa';
const CARD1 = { uuid: U1, index: 0, name: 'NVIDIA GeForce RTX 5090', memoryMb: 32768, freeMb: 30000 };
const CARD2 = { uuid: U2, index: 1, name: 'NVIDIA GeForce RTX 4090', memoryMb: 24576, freeMb: 20000 };
/** A fake card list (lib/gpu-cards' shape: list, status, snapshot); labels as the real library makes them. */
function fakeCards(cards, statuses = {}) {
  const gc = require(path.join(inst.lib, 'gpu-cards'));
  const withLabels = () => cards.map((c) => ({ ...c })).map((c, _i, all) => ({ ...c, label: gc.labelOf(c, all) }));
  return { list: async () => ({ ok: true, cards: withLabels() }), status: async (u) => statuses[u] || 'present', snapshot: () => ({ ok: true, cards: withLabels() }) };
}
let cardEnvN = 0;
/** A registry of its own (not the install's) with the fake cards, for deps.lm. */
function cardLm(gc) {
  const dir = fs.mkdtempSync(path.join(inst.root, 'cardlm-')); const n = ++cardEnvN;
  const reg = L('local-models').createLocalModels({ dataDir: path.join(dir, `d${n}`), hubHome: dir, cards: gc });
  return reg;
}
const engineRow = (card) => (card.change.details.find((d) => d.label === 'Engine') || {}).value;
const LLAMA_ROW = 'llama.cpp, 99 layers on the GPU';

test('a card by name: resolved before the card, the Engine row says it, the entry keeps its UUID and label; no new row', async () => {
  const gc = fakeCards([CARD1, CARD2]); const reg = cardLm(gc);
  const r = await run({ action: 'add', id: 'gc1', model: { engine: 'llama.cpp', path: GGUF, gpu: 'rtx 5090' } }, { deps: { lm: reg, gpuCards: gc } });
  assert.equal(r.cards.length, 1, r.out);
  assert.equal(engineRow(r.cards[0]), `${LLAMA_ROW}; graphics card: GeForce RTX 5090, 32 GB`);
  assert.ok(r.cards[0].change.details.length <= 10);
  const e = reg.models.get('gc1');
  assert.equal(e.gpu, U1); assert.equal(e.gpuName, 'GeForce RTX 5090, 32 GB');
  // a number and a UUID work too; an edit without gpu keeps the card and shows the card in its row
  const r2 = await run({ action: 'edit', id: 'gc1', model: { gpu: '1' } }, { deps: { lm: reg, gpuCards: gc } });
  assert.equal(reg.models.get('gc1').gpu, U2); assert.match(engineRow(r2.cards[0]), /graphics card: GeForce RTX 4090, 24 GB$/);
  const r3 = await run({ action: 'edit', id: 'gc1', model: { ctx: 4096 } }, { deps: { lm: reg, gpuCards: gc } });
  assert.equal(reg.models.get('gc1').gpu, U2, 'no gpu in the change keeps the stored card'); assert.match(engineRow(r3.cards[0]), /graphics card: GeForce RTX 4090, 24 GB$/);
  const r4 = await run({ action: 'edit', id: 'gc1', model: { gpu: U1 } }, { deps: { lm: reg, gpuCards: gc } });
  assert.equal(reg.models.get('gc1').gpu, U1, r4.out);
});

test('automatic after a card: the row says "graphics card: automatic" and the entry has no gpu; an entry that never had a card keeps today\'s row', async () => {
  const gc = fakeCards([CARD1, CARD2]); const reg = cardLm(gc);
  await run({ action: 'add', id: 'gc2', model: { engine: 'llama.cpp', path: GGUF, gpu: U1 } }, { deps: { lm: reg, gpuCards: gc } });
  assert.equal(reg.models.get('gc2').gpu, U1);
  const r = await run({ action: 'edit', id: 'gc2', model: { gpu: 'automatic' } }, { deps: { lm: reg, gpuCards: gc } });
  assert.equal(engineRow(r.cards[0]), `${LLAMA_ROW}; graphics card: automatic`);
  assert.equal(reg.models.get('gc2').gpu, undefined); assert.equal(reg.models.get('gc2').gpuName, undefined);
  assert.ok(!('gpu' in reg.models.get('gc2')) || reg.models.get('gc2').gpu === undefined);
  // no card before or after: today's text
  const r2 = await run({ action: 'edit', id: 'gc2', model: { ctx: 2048 } }, { deps: { lm: reg, gpuCards: gc } });
  assert.equal(engineRow(r2.cards[0]), LLAMA_ROW);
  const r3 = await run({ action: 'add', id: 'gc3', model: { engine: 'command', cmd: CMD } }, { deps: { lm: reg, gpuCards: gc } });
  assert.equal(engineRow(r3.cards[0]), 'command');
});

test('a card that is not found or not clear is refused in plain words before any card; the same on the second round', async () => {
  const gc = fakeCards([CARD1, CARD2]); const reg = cardLm(gc);
  let r = await run({ action: 'add', id: 'gc4', model: { engine: 'llama.cpp', path: GGUF, gpu: 'rtx 9999' } }, { deps: { lm: reg, gpuCards: gc } });
  assert.equal(r.cards.length, 0); assert.match(r.out, /^Not changed: .*matches no graphics card/); assert.equal(reg.models.get('gc4'), null);
  r = await run({ action: 'add', id: 'gc4', model: { engine: 'llama.cpp', path: GGUF, gpu: 'geforce' } }, { deps: { lm: reg, gpuCards: gc } });
  assert.match(r.out, /^Not changed: .*more than one graphics card/); assert.equal(r.cards.length, 0);
  // the second round: the entry changes while the card is open, and the card disappears: refused, not written
  let gone = false;
  const flaky = { ...gc, list: async () => (gone ? { ok: true, cards: [] } : gc.list()) };
  const reg5 = cardLm(flaky);
  await run({ action: 'add', id: 'gc5', model: { engine: 'llama.cpp', path: GGUF } }, { deps: { lm: reg5, gpuCards: flaky } });
  const r5 = await run({ action: 'edit', id: 'gc5', model: { gpu: 'rtx 5090' } }, { deps: { lm: reg5, gpuCards: flaky }, answer: () => { gone = true; reg5.models.upsert({ ...reg5.models.get('gc5'), notes: 'changed meanwhile' }); return 'Confirm'; } });
  assert.equal(r5.cards.length, 1, 'the second card is not raised: the card is gone'); assert.match(r5.out, /^Not changed: gpu: no graphics card was found/); assert.equal(reg5.models.get('gc5').gpu, undefined);
});

test('the safety nets know the card: unseenChanges and unseenOnAdd name nothing when only the card changes', () => {
  const base = { id: 'x', name: 'x', engine: 'llama.cpp', path: GGUF, mmproj: '', draft: '', draftArgs: '', ctx: 0, ngl: 99, maxOutput: 0, effort: '', ttl: null, aliases: [], extraArgs: '', cmd: '', env: [], enabled: true, notes: '' };
  const withCard = { ...base, gpu: U1, gpuName: 'GeForce RTX 5090, 32 GB' };
  assert.deepEqual(lmTool.unseenChanges(base, withCard), []);
  assert.deepEqual(lmTool.unseenChanges(withCard, base), []);
  assert.deepEqual(lmTool.unseenChanges(withCard, { ...withCard, gpu: U2, gpuName: 'GeForce RTX 4090, 24 GB' }), []);
  assert.deepEqual(lmTool.unseenChanges(withCard, { ...withCard, gpuName: 'Renamed, 32 GB' }), []);
  assert.deepEqual(lmTool.unseenOnAdd(withCard), []);
  assert.deepEqual(lmTool.unseenOnAdd(base), []);
  assert.deepEqual(lmTool.unseenChanges({ ...base, gpuName: 'x' }, { ...base, gpuName: 'y' }), ['gpuName'], 'a name with no card is not shown by any row');
});

test('list: model.card and cards only with two or more cards or an entry that has one; a missing card says so as cardNote', async () => {
  const one = fakeCards([CARD1]); const reg = cardLm(one);
  await run({ action: 'add', id: 'gl1', model: { engine: 'llama.cpp', path: GGUF } }, { deps: { lm: reg, gpuCards: one } });
  let j = JSON.parse((await run({ action: 'list' }, { deps: { lm: reg, gpuCards: one } })).out);
  assert.equal(j.cards, undefined); assert.equal(j.models[0].card, undefined);
  const two = fakeCards([CARD1, CARD2], { [U2]: 'missing' });
  j = JSON.parse((await run({ action: 'list' }, { deps: { lm: reg, gpuCards: two } })).out);
  assert.deepEqual(j.cards, [{ number: 0, name: 'NVIDIA GeForce RTX 5090', uuid: U1 }, { number: 1, name: 'NVIDIA GeForce RTX 4090', uuid: U2 }]);
  assert.equal(j.models[0].card, 'automatic');
  const reg2 = cardLm(two);
  await run({ action: 'add', id: 'gl2', model: { engine: 'llama.cpp', path: GGUF, gpu: U1 } }, { deps: { lm: reg2, gpuCards: two } });
  await run({ action: 'add', id: 'gl3', model: { engine: 'llama.cpp', path: GGUF, gpu: U2 } }, { deps: { lm: reg2, gpuCards: two } });
  j = JSON.parse((await run({ action: 'list' }, { deps: { lm: reg2, gpuCards: two } })).out);
  const m2 = j.models.find((m) => m.id === 'gl2'), m3 = j.models.find((m) => m.id === 'gl3');
  assert.equal(m2.card, 'GeForce RTX 5090, 32 GB'); assert.equal(m2.cardNote, undefined);
  assert.equal(m3.card, 'GeForce RTX 4090, 24 GB'); assert.match(m3.cardNote, /can't start because its graphics card, .*isn't available\.$/);
  // one card on the computer but an entry has one: cards are listed
  j = JSON.parse((await run({ action: 'list' }, { deps: { lm: reg2, gpuCards: one } })).out);
  assert.equal(j.cards.length, 1);
  assert.doesNotMatch(JSON.stringify(j), /CUDA_VISIBLE|\/tiny\.gguf/);
});

test('the tool offers gpu in its fields, description and zod shape; enable, disable and remove keep the card', async () => {
  assert.ok(lmTool.zodShape(require('zod')).model.unwrap().shape.gpu, 'zod shape has gpu');
  const props = JSON.stringify(lmTool.PARAMETERS);
  assert.match(props, /which graphics card it runs on: automatic, or a card by its name, number or UUID as list shows them; models on different cards stay loaded at the same time/);
  const gc = fakeCards([CARD1, CARD2]); const reg = cardLm(gc);
  await run({ action: 'add', id: 'gd1', model: { engine: 'llama.cpp', path: GGUF, gpu: U1 } }, { deps: { lm: reg, gpuCards: gc } });
  const d = await run({ action: 'disable', id: 'gd1' }, { deps: { lm: reg, gpuCards: gc } });
  assert.match(engineRow(d.cards[0]), /graphics card: GeForce RTX 5090, 32 GB$/);
  assert.equal(reg.models.get('gd1').gpu, U1); assert.equal(reg.models.get('gd1').enabled, false);
  await run({ action: 'remove', id: 'gd1' }, { deps: { lm: reg, gpuCards: gc } });
  assert.equal(reg.models.get('gd1'), null);
});

// ── the saving words and the card's warning on the confirm card ──────────────────────────────────────────────────────────────────────────────
const SAVE_WORDS = 'Saving this stops the local models that are loaded now, also in the middle of an answer; they load again when next asked.';
test('every change card (add, edit, enable, disable, remove) says once that saving stops the loaded models; the meaning stays within the card\'s 300 characters', async () => {
  const gc = fakeCards([CARD1, CARD2]); const reg = cardLm(gc);
  const deps = { lm: reg, gpuCards: gc };
  const meanings = {};
  for (const [action, args] of [
    ['add', { action: 'add', id: 'sw1', model: { engine: 'llama.cpp', path: GGUF } }],
    ['edit', { action: 'edit', id: 'sw1', model: { ctx: 4096 } }],
    ['disable', { action: 'disable', id: 'sw1' }],
    ['enable', { action: 'enable', id: 'sw1' }],
    ['remove', { action: 'remove', id: 'sw1' }],
  ]) {
    const r = await run(args, { deps });
    assert.equal(r.cards.length, 1, `${action}: ${r.out}`);
    const m = r.cards[0].change.meaning; meanings[action] = m;
    assert.equal(m.split(SAVE_WORDS).length - 1, 1, `${action}: said once: ${m}`);
    assert.ok(m.length <= 300, `${action}: ${m.length}`);
  }
  assert.match(meanings.add, /^Adds a local model agents can use as local\/sw1\. The model file is loaded on this computer when a request needs it\. Saving this stops/);
  assert.match(meanings.remove, /^Removes local\/sw1: agents set to it stop getting answers until they are given another model\. Saving this stops/);
});

test('a card the entry\'s engine is not built for, or a command whose program is not: the sentence is on the card too (Engine row); a failing lookup never stops the card', async () => {
  const gc = fakeCards([CARD1, CARD2]); const reg = cardLm(gc);
  const SENT = 'Tiny one can\'t run on GeForce RTX 5090, 32 GB because the installed local engine wasn\'t built for that card, so ask your Maestro to update the local engine.';
  const llama = { ...reg, supportOf: () => false, unsupportedText: () => SENT, prepareCards: async () => {} };
  const r = await run({ action: 'add', id: 'cw1', model: { engine: 'llama.cpp', path: GGUF, gpu: U1 } }, { deps: { lm: llama, gpuCards: gc } });
  assert.equal(r.cards.length, 1, r.out);
  assert.equal(engineRow(r.cards[0]), `${LLAMA_ROW}; graphics card: GeForce RTX 5090, 32 GB\n${SENT}`);
  assert.ok(r.cards[0].change.details.length <= 10);
  assert.ok(r.cards[0].change.meaning.includes(SAVE_WORDS));
  // a command entry: cardWarning gives the sentence
  const cmd = { ...reg, cardWarning: async () => 'Command one can\'t run on that card.' };
  const rc = await run({ action: 'add', id: 'cw2', model: { engine: 'command', cmd: `${EXE} --serve --port \${PORT}`, gpu: U1 } }, { deps: { lm: cmd, gpuCards: gc } });
  assert.match(engineRow(rc.cards[0]), /\nCommand one can't run on that card\.$/);
  // supported (supportOf true / null), no card, remove and disable: no sentence
  const ok = { ...reg, supportOf: () => true, unsupportedText: () => SENT, prepareCards: async () => {} };
  assert.doesNotMatch(engineRow((await run({ action: 'add', id: 'cw3', model: { engine: 'llama.cpp', path: GGUF, gpu: U1 } }, { deps: { lm: ok, gpuCards: gc } })).cards[0]), /can't run/);
  assert.equal(engineRow((await run({ action: 'add', id: 'cw4', model: { engine: 'llama.cpp', path: GGUF } }, { deps: { lm: llama, gpuCards: gc } })).cards[0]), LLAMA_ROW, 'automatic: no card, no sentence');
  assert.doesNotMatch(engineRow((await run({ action: 'disable', id: 'cw3' }, { deps: { lm: llama, gpuCards: gc } })).cards[0]), /can't run/);
  // lookups that throw: the card is still shown
  const boom = { ...reg, cardWarning: async () => { throw new Error('x'); }, supportOf: () => { throw new Error('y'); }, unsupportedText: () => { throw new Error('z'); }, prepareCards: async () => { throw new Error('w'); } };
  const rb = await run({ action: 'edit', id: 'cw3', model: { ctx: 2048 } }, { deps: { lm: boom, gpuCards: gc } });
  assert.equal(rb.cards.length, 1, rb.out); assert.equal(engineRow(rb.cards[0]), `${LLAMA_ROW}; graphics card: GeForce RTX 5090, 32 GB`);
});
