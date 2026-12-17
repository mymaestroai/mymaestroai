'use strict';
// Where package A (the task runner, lib/net/tasks.js) meets package C (the budget, lib/net/budget.js) and the real net turn
// (package B, through sdk-chat's startNetTurn): the real runner, the real budget on a temp file, the real handler, a stand-in model.
// Every case reads the budget's rows: a task books exactly one reservation, settled exactly once, with the right source.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('net-a-meets-c-');
const L = (p) => require(path.join(ISO.lib, p));
const WS = path.join(ISO.inst, 'workspaces');

// A local model: its address comes from data/local-models.json (settings.getProviderUrl('local')); that points at a stand-in llama.cpp server below.
const FREE_PORT = () => Number(require('child_process').execFileSync(process.execPath, ['-e', "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{process.stdout.write(String(s.address().port));s.close();})"], { encoding: 'utf8' }));
const STANDIN_PORT = FREE_PORT();
fs.writeFileSync(path.join(ISO.data, 'local-models.json'), JSON.stringify({ port: STANDIN_PORT, models: [] }));
const AGENTS = [{ name: 'kim', model: 'ollama/test-model', category: 'primary' }, { name: 'lou', model: 'local/test-model', category: 'primary' }, { name: 'pat', model: 'openai/test-model', category: 'primary' }];
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify(AGENTS));
for (const a of AGENTS) {
  fs.mkdirSync(path.join(WS, a.name), { recursive: true });
  fs.writeFileSync(path.join(WS, a.name, 'IDENTITY.md'), `# IDENTITY\nName: ${a.name}`);
  fs.writeFileSync(path.join(WS, a.name, 'SOUL.md'), `You are ${a.name}.`);
}
const SETTINGS = path.join(ISO.data, 'settings.json');
const setSettings = (on) => fs.writeFileSync(SETTINGS, JSON.stringify({ net: { enabled: on }, approvalsEnabled: false }, null, 1));
setSettings(true);

// The shares stand-in (package D's real module reads the data folder). The link's state and limits come from variables the test changes.
const limits = { rpm: 100, concurrent: 5, tokensPerDay: 100000000, costPerDay: 1000 };
globalThis.__netjLimits = limits;
globalThis.__netjLinkState = 'active';
fs.mkdirSync(path.join(ISO.lib, 'net'), { recursive: true });
fs.writeFileSync(path.join(ISO.lib, 'net', 'shares.js'), "'use strict';\nmodule.exports = {\n"
  + "  shareFor: (l, a) => (l === 'lnk1' && (a === 'kim' || a === 'lou' || a === 'pat') ? { level: 'answer', knowledge: 'persona' } : null),\n"
  + "  getLink: (id) => ({ id, state: globalThis.__netjLinkState }),\n"
  + "  sharesOf: () => ({ limits: globalThis.__netjLimits, agents: [] }),\n};\n");
const resetLimits = () => { for (const k of Object.keys(limits)) delete limits[k]; Object.assign(limits, { rpm: 100, concurrent: 5, tokensPerDay: 100000000, costPerDay: 1000 }); };

// The shared instances (case 7) must see temp files: set before anything calls getTasks() / getBudget().
const SHARED_DIR = fs.mkdtempSync(path.join(ISO.data, 'shared-tasks-'));
const SHARED_BUDGET = path.join(ISO.data, 'net', 'budget-shared.db');
process.env.HUB_NET_DATA_DIR = SHARED_DIR;
process.env.HUB_NET_BUDGET_FILE = SHARED_BUDGET;

// The model: replaces the gateway call before sdk-chat loads. Each reply ends with the provider's usage frame.
const gateway = L('gateway-client');
let script = [];
let seen = 0;   // requests that reached the stand-in model
const sse = (...frames) => new Response(frames.map(f => `data: ${typeof f === 'string' ? f : JSON.stringify(f)}\n\n`).join(''));
const sayWithUsage = (text) => sse({ choices: [{ delta: { content: text } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] },
  { choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, cost: 0.0042 } }, '[DONE]');
const sayNoUsage = (text) => sse({ choices: [{ delta: { content: text } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]');
const sayPartialUsage = (text) => sse({ choices: [{ delta: { content: text } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 5 } }, '[DONE]');
const realStream = gateway.chatCompletionStream;
let useReal = false;   // the local-model cases go through the real gateway to the stand-in server (so its request body is the real one)
gateway.chatCompletionStream = async (...args) => { if (useReal) { seen++; return realStream(...args); } seen++; const next = script.shift() || sayWithUsage('ok'); return typeof next === 'function' ? next() : next; };
gateway.chatCompletion = async () => { seen++; return { choices: [{ message: { content: 'x' } }] }; };
// The loopback below listens on a port the system assigns; the modules that read PORT when they load are loaded once it is
// known (a fixed or random port collided when several suites ran at once).
let sdkChat, createTasks, B;
const http = require('http');
const Database = require('better-sqlite3');
const loopback = http.createServer((req, res) => {
  const svc = req.headers[L('auth').SERVICE_HEADER];
  let raw = '';
  req.on('data', d => { raw += d; });
  req.on('end', () => { sdkChat.handleChatStream(JSON.parse(raw), res, { service: svc === L('auth').SERVICE_TOKEN }).catch(() => { try { res.end(); } catch { /* gone */ } }); });
});
const listening = new Promise((resolve) => loopback.listen(0, '127.0.0.1', resolve)).then(() => {
  process.env.PORT = String(loopback.address().port);
  sdkChat = L('sdk-chat');
  createTasks = L('net/tasks').createTasks;
  B = L('net/budget');
});
before(() => listening);

const closers = [];
const gates = [];
after(() => {
  for (const g of gates) g.release();
  for (const c of closers) { try { c(); } catch { /* already closed */ } }
  try { L('net/tasks').getTasks().close(); } catch { /* none */ }
  loopback.close(); loopback.closeAllConnections();
});

const NET = (over = {}) => ({ linkId: 'lnk1', userId: 'u-link1', shareId: 's1', caller: 'robot at the shop', taskId: undefined, contextId: 'c1', level: 'answer', knowledge: 'persona', connectors: [], model: null, ...over });
const waitFor = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); } return fn(); };
const idle = () => waitFor(() => !sdkChat.__net.isBusy('kim'));
const TERMINAL = ['completed', 'failed', 'canceled', 'rejected'];
const ended = (t, id) => waitFor(() => { const g = t.get(id, NET()); return g && TERMINAL.includes(g.state) ? g : null; });
// a reply that waits for release()
const hold = () => { let release; const gate = new Promise((r) => { release = r; }); const g = { release, reply: () => async () => { await gate; return sayWithUsage('late'); } }; gates.push(g); return g; };

let seq = 0;
let budgetState = 'active';
function rig(over = {}) {
  seq++;
  resetLimits(); budgetState = 'active'; globalThis.__netjLinkState = 'active'; seen = 0; script = [];
  const file = path.join(ISO.data, 'net', `budget-${seq}.db`);
  const budget = B.createBudget({ file, isOn: () => true, getLinkState: () => budgetState, getLimits: () => ({ link: { ...limits }, agent: {} }), getMonthly: () => ({ cap: null }) });
  const dataDir = fs.mkdtempSync(path.join(ISO.data, 'tasks-'));
  const deps = { ...sdkChat.__net, isOn: () => true, budget: { ...budget, estimate: B.estimate }, ...over };
  const t = createTasks({ dataDir, deps });
  closers.push(() => t.close());
  return { t, budget, file, dataDir, deps };
}
const COLS = 'id, state, tokens, cost, cost_source, link_id, est_tokens, settled_at, created_at';
const rowsOf = (file) => { if (!fs.existsSync(file)) return []; const d = new Database(file, { readonly: true }); try { return d.prepare(`SELECT ${COLS} FROM reservations ORDER BY created_at, rowid`).all(); } finally { d.close(); } };
const taskRow = (dataDir, id) => { const d = new Database(path.join(dataDir, 'net', 'tasks.db'), { readonly: true }); try { return d.prepare('SELECT * FROM tasks WHERE task_id = ?').get(id); } finally { d.close(); } };

test('1. a task that reports complete usage books exactly that: one settled row of 18 tokens, the rest of the ~46,000 estimate freed', async () => {
  await listening;
  const { t, budget, file } = rig();
  script = [sayWithUsage('Hello')];
  const r = await t.start({ agent: 'kim', net: NET(), message: 'Who are you?' });
  assert.strictEqual(r.state, 'working', JSON.stringify(r));
  const g = await ended(t, r.taskId);
  assert.strictEqual(g.state, 'completed', JSON.stringify(g));
  const rows = rowsOf(file);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].state, 'settled');
  assert.strictEqual(rows[0].tokens, 18);
  assert.ok(['estimated', 'reported'].includes(rows[0].cost_source), rows[0].cost_source);
  assert.notStrictEqual(rows[0].cost_source, 'reserved');
  assert.strictEqual(rows[0].link_id, 'lnk1');
  assert.ok(rows[0].est_tokens > 40000 && rows[0].est_tokens < 60000, `estimate ${rows[0].est_tokens}`);
  const u = budget.usage('lnk1');
  assert.strictEqual(u.tokens, 18);
  assert.strictEqual(u.open, 0);
  await idle();
});

test('2. no usage frame (a paid model), and partial usage (only prompt_tokens, a local model): each row is settled at the whole reservation, source "reserved"', async () => {
  await listening;
  const { t, budget, file } = rig();
  // (a local model with no usage frame is booked by the hub's own count instead: see the local-model cases at the end)
  for (const [agent, reply] of [['pat', sayNoUsage('no usage here')], ['kim', sayPartialUsage('half')]]) {
    script = [reply];
    const r = await t.start({ agent, net: NET(), message: 'x' });
    assert.strictEqual(r.state, 'working', JSON.stringify(r));
    assert.strictEqual((await ended(t, r.taskId)).state, 'completed');
    await waitFor(() => !sdkChat.__net.isBusy(agent));
  }
  const rows = rowsOf(file);
  assert.strictEqual(rows.length, 2);
  for (const row of rows) {
    assert.strictEqual(row.state, 'settled');
    assert.strictEqual(row.cost_source, 'reserved');
    assert.strictEqual(row.tokens, row.est_tokens);
  }
  const u = budget.usage('lnk1');
  assert.strictEqual(u.open, 0);
  assert.strictEqual(u.tokens, rows[0].est_tokens + rows[1].est_tokens);
});

test('3a. refused at admission (links switched off before the turn): row released at zero; a following task under rpm 1 is admitted and runs; no slot is held', async () => {
  await listening;
  const { t, budget, file } = rig();
  limits.rpm = 1; limits.concurrent = 1;
  setSettings(false);
  let first;
  try {
    first = await t.start({ agent: 'kim', net: NET(), message: 'x' });
  } finally { setSettings(true); }
  assert.strictEqual(first.state, 'failed', JSON.stringify(first));
  assert.strictEqual(first.reason, 'refused_403');
  assert.strictEqual(seen, 0, 'no request reached the model');
  let rows = rowsOf(file);
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual([rows[0].state, rows[0].tokens, rows[0].cost, rows[0].cost_source], ['settled', 0, 0, 'released']);
  assert.strictEqual(budget.usage('lnk1').open, 0, 'no slot held after the refusal');
  assert.strictEqual(budget.usage('lnk1').requests, 0, 'a released row is no request');
  // the same minute, rpm 1: admitted, because the released row does not count
  script = [sayWithUsage('now it runs')];
  const second = await t.start({ agent: 'kim', net: NET(), message: 'again' });
  assert.strictEqual(second.state, 'working', JSON.stringify(second));
  assert.strictEqual((await ended(t, second.taskId)).state, 'completed');
  await idle();
  rows = rowsOf(file);
  assert.strictEqual(rows.length, 2);
  assert.deepStrictEqual([rows[1].state, rows[1].tokens], ['settled', 18]);
  assert.strictEqual(budget.usage('lnk1').open, 0);
});

test('3b. canceled inside the state listener when the task becomes admitted (before the turn): row released, the model saw nothing', async () => {
  await listening;
  const { t, budget, file } = rig();
  let n = 0; let canceled = null;
  // the first submitted/admitted event is start()'s own (no reservation yet); the second is runNow's, after the reservation was made
  const onState = (e) => { if (e.state === 'submitted' && e.substate === 'admitted' && ++n === 2) canceled = t.cancel(e.taskId, NET()); };
  t.on('state', onState);
  let r;
  try { r = await t.start({ agent: 'kim', net: NET(), message: 'x' }); } finally { t.off('state', onState); }
  assert.deepStrictEqual(canceled, { ok: true, state: 'canceled' });
  assert.strictEqual(r.state, 'canceled', JSON.stringify(r));
  assert.strictEqual(seen, 0, 'the stand-in model saw no request');
  assert.strictEqual(sdkChat.__net.activeTurn('kim'), null);
  const rows = rowsOf(file);
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual([rows[0].state, rows[0].tokens, rows[0].cost, rows[0].cost_source], ['settled', 0, 0, 'released']);
  assert.strictEqual(budget.usage('lnk1').open, 0);
});

test('3c. canceled while queued (agent busy): the task never reserved, so there is no budget row at all', async () => {
  await listening;
  let busy = true;
  const { t, budget, file } = rig({ isBusy: () => busy });
  const r = await t.start({ agent: 'kim', net: NET(), message: 'x', onBusy: 'queue' });
  assert.deepStrictEqual([r.state, r.substate], ['submitted', 'queued'], JSON.stringify(r));
  assert.strictEqual(rowsOf(file).length, 0, 'queued: nothing reserved');
  assert.deepStrictEqual(t.cancel(r.taskId, NET()), { ok: true, state: 'canceled' });
  busy = false;
  await t.tick();
  await new Promise((res) => setTimeout(res, 100));
  assert.strictEqual(t.get(r.taskId, NET()).state, 'canceled');
  assert.strictEqual(rowsOf(file).length, 0, 'still no row after cancel and a dispatcher pass');
  assert.strictEqual(budget.usage('lnk1').open, 0);
  assert.strictEqual(seen, 0);
});

test('4a. a turn that started and was canceled while working: row booked at the reservation, never released', async () => {
  await listening;
  const { t, budget, file } = rig();
  const h = hold(); script = [h.reply()];
  try {
    const r = await t.start({ agent: 'kim', net: NET(), message: 'slow one' });
    assert.strictEqual(r.state, 'working', JSON.stringify(r));
    await waitFor(() => seen === 1);
    assert.deepStrictEqual(t.cancel(r.taskId, NET()), { ok: true, state: 'canceled' });
    const rows = rowsOf(file);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].state, 'settled');
    assert.notStrictEqual(rows[0].cost_source, 'released');
    assert.strictEqual(rows[0].cost_source, 'reserved');
    assert.strictEqual(rows[0].tokens, rows[0].est_tokens);
    assert.strictEqual(budget.usage('lnk1').open, 0);
  } finally { h.release(); await idle(); }
  const after_ = rowsOf(file);
  assert.strictEqual(after_.length, 1, 'the late end of the turn books nothing more');
  assert.strictEqual(after_[0].cost_source, 'reserved');
});

test('4b. a turn that hit run_timeout (runTtlMs 1500, slower reply): row booked at the reservation, never released', async () => {
  await listening;
  const { t, budget, file } = rig();
  const h = hold(); script = [h.reply()];
  try {
    const r = await t.start({ agent: 'kim', net: NET(), message: 'slow two', runTtlMs: 1500 });
    assert.strictEqual(r.state, 'working', JSON.stringify(r));
    const g = await waitFor(() => { const x = t.get(r.taskId, NET()); return x && x.state !== 'working' ? x : null; }, 6000);
    assert.ok(g, 'the task ended on its run limit');
    assert.deepStrictEqual([g.state, g.reason], ['failed', 'run_timeout']);
    const rows = rowsOf(file);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].state, 'settled');
    assert.notStrictEqual(rows[0].cost_source, 'released');
    assert.strictEqual(rows[0].cost_source, 'reserved');
    assert.strictEqual(rows[0].tokens, rows[0].est_tokens);
    assert.strictEqual(budget.usage('lnk1').open, 0);
  } finally { h.release(); await idle(); }
});

test('5a. budget refuses: tokensPerDay smaller than one reservation -> failed budget_tokens-per-day, no request, no row', async () => {
  await listening;
  const { t, file } = rig();
  limits.tokensPerDay = 1000;
  const r = await t.start({ agent: 'kim', net: NET(), message: 'x' });
  assert.deepStrictEqual([r.state, r.reason], ['failed', 'budget_tokens-per-day'], JSON.stringify(r));
  assert.strictEqual(seen, 0);
  assert.strictEqual(rowsOf(file).length, 0);
});

test('5b. budget refuses: concurrent 1 with one reservation already open -> failed budget_concurrent; only the hand-made row stays open', async () => {
  await listening;
  const { t, budget, file } = rig();
  limits.concurrent = 1;
  const mine = budget.reserve({ linkId: 'lnk1', agent: 'kim', model: 'ollama/test-model', estTokens: 100, estCost: 0, paid: false });
  assert.strictEqual(mine.ok, true);
  const r = await t.start({ agent: 'kim', net: NET(), message: 'x' });
  assert.deepStrictEqual([r.state, r.reason], ['failed', 'budget_concurrent'], JSON.stringify(r));
  assert.strictEqual(seen, 0);
  const rows = rowsOf(file);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].id, mine.handle.id);
  assert.strictEqual(rows[0].state, 'open');
  assert.strictEqual(budget.usage('lnk1').open, 1, 'only mine');
  budget.release(mine.handle);
});

test('5c. budget refuses: the budget sees the link paused while the shares say active -> failed budget_not-active, no request, no row', async () => {
  await listening;
  const { t, file } = rig();
  budgetState = 'paused';
  assert.strictEqual(globalThis.__netjLinkState, 'active');
  const r = await t.start({ agent: 'kim', net: NET(), message: 'x' });
  assert.deepStrictEqual([r.state, r.reason], ['failed', 'budget_not-active'], JSON.stringify(r));
  assert.strictEqual(seen, 0);
  assert.strictEqual(rowsOf(file).length, 0);
});

test('5d. one request estimated above the whole daily cost limit (an unpriced paid model, limit $1, nothing spent) -> failed budget_estimate-over-limit with both amounts; the owner\'s audit log says it in words; a limit above it takes the request', async () => {
  await listening;
  const { t, dataDir, file } = rig();
  limits.costPerDay = 1;
  const est = B.estimate({ model: 'openai/test-model', inputTokens: 1 + 30000, maxOutputTokens: 16000 }).estCost;
  assert.ok(est > 1, 'the premise: one request is estimated above $1: ' + est);
  const r = await t.start({ agent: 'pat', net: NET(), message: 'x' });
  const cents = Math.round(est * 100);
  assert.deepStrictEqual([r.state, r.reason], ['failed', `budget_estimate-over-limit_${cents}_100`], JSON.stringify(r));
  assert.strictEqual(seen, 0);
  assert.strictEqual(rowsOf(file).length, 0);
  const lines = fs.readFileSync(path.join(dataDir, 'net', 'links', 'lnk1', 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const line = lines.find((l) => l.reason === r.reason);
  assert.ok(line, 'the audit log has the refusal');
  assert.strictEqual(line.words, `One request to this agent is estimated at $${(cents / 100).toFixed(2)}, more than this link's daily limit of $1.00; the other install's owner can raise the limit.`);
  limits.costPerDay = 5;
  const ok = await t.start({ agent: 'pat', net: NET(), message: 'x' });
  assert.notStrictEqual(ok.reason, r.reason, JSON.stringify(ok));
  assert.ok(!/^budget_/.test(String(ok.reason || '')), JSON.stringify(ok));
});

test('6. settled exactly once: after a completed task, cancel() answers finished and stopLink changes nothing; the row is unchanged', async () => {
  await listening;
  const { t, file } = rig();
  script = [sayWithUsage('done')];
  const r = await t.start({ agent: 'kim', net: NET(), message: 'x' });
  assert.strictEqual((await ended(t, r.taskId)).state, 'completed');
  await idle();
  const before = rowsOf(file);
  assert.strictEqual(before.length, 1);
  assert.strictEqual(before[0].state, 'settled');
  assert.deepStrictEqual(t.cancel(r.taskId, NET()), { error: 'finished' });
  assert.strictEqual(t.stopLink('lnk1'), 0, 'nothing open to stop');
  assert.strictEqual(t.stopLink('*'), 0);
  await new Promise((res) => setTimeout(res, 50));
  assert.deepStrictEqual(rowsOf(file), before, 'same settled_at, tokens, source; one row');
});

test('7. link removal: the running task is booked (reserved), the queued one has no row, nothing of lnk1 is open (shared instances on temp files)', async () => {
  await listening;
  resetLimits(); globalThis.__netjLinkState = 'active'; seen = 0; script = [];
  const T = L('net/tasks');
  T.configure({ isOn: () => true });
  const shared = T.getTasks();
  assert.strictEqual(shared.file(), path.join(SHARED_DIR, 'net', 'tasks.db'), 'the shared runner is on the temp folder');
  const h = hold(); script = [h.reply()];
  try {
    const running = await shared.start({ agent: 'kim', net: NET(), message: 'long one' });
    assert.strictEqual(running.state, 'working', JSON.stringify(running));
    await waitFor(() => seen === 1);
    const queued = await shared.start({ agent: 'kim', net: NET(), message: 'wait for me', onBusy: 'queue' });
    assert.deepStrictEqual([queued.state, queued.substate], ['submitted', 'queued'], JSON.stringify(queued));
    assert.strictEqual(rowsOf(SHARED_BUDGET).length, 1, 'only the running one reserved');
    assert.strictEqual(T.removeLinkTasks('lnk1'), 2);
    const rows = rowsOf(SHARED_BUDGET);
    assert.strictEqual(rows.length, 1, 'the queued task has no row (it never reserved)');
    assert.ok(!rows.some((r) => r.state === 'open'), 'nothing of lnk1 is open');
    assert.strictEqual(rows[0].state, 'settled');
    assert.ok(['reserved', 'reported', 'estimated'].includes(rows[0].cost_source), `booked: ${rows[0].cost_source}`);
    assert.notStrictEqual(rows[0].cost_source, 'released');
    assert.strictEqual(rows[0].tokens, rows[0].est_tokens);
    assert.deepStrictEqual([shared.get(running.taskId, NET()).state, shared.get(running.taskId, NET()).reason], ['failed', 'link_removed']);
    assert.deepStrictEqual([shared.get(queued.taskId, NET()).state, shared.get(queued.taskId, NET()).reason], ['canceled', 'link_removed']);
    assert.strictEqual(B.getBudget().usage('lnk1').open, 0);
  } finally { h.release(); await idle(); }
  assert.strictEqual(rowsOf(SHARED_BUDGET).length, 1, 'the late end of the turn books nothing more');
});

test('8. ledger: the net turn\'s row carries link lnk1, caller_kind net, caller_id lnk1', async () => {
  await listening;
  const { t } = rig();
  const ledgerFile = path.join(ISO.data, 'ledger.db');
  const readTurns = () => { const d = new Database(ledgerFile, { readonly: true }); try { return d.prepare('SELECT id, agent, model, link, caller_kind, caller_id FROM turns ORDER BY id').all(); } finally { d.close(); } };
  const was = fs.existsSync(ledgerFile) ? readTurns().length : 0;
  script = [sayWithUsage('for the ledger')];
  const r = await t.start({ agent: 'kim', net: NET(), message: 'x' });
  assert.strictEqual((await ended(t, r.taskId)).state, 'completed');
  await idle();
  assert.ok(fs.existsSync(ledgerFile), `the ledger file is at ${ledgerFile}`);
  const turns = readTurns();
  const mine = turns.slice(was);   // the net turn runs under a temporary worker name (mt-kim-...): its rows are the new ones
  assert.ok(mine.length >= 1, `a new ledger row for the turn: ${JSON.stringify(turns)}`);
  for (const row of mine) {
    assert.strictEqual(row.link, 'lnk1', JSON.stringify(row));
    assert.strictEqual(row.caller_kind, 'net', JSON.stringify(row));
    assert.strictEqual(row.caller_id, 'lnk1', JSON.stringify(row));
  }
});

async function restartCase() {
  await listening;
  resetLimits(); budgetState = 'active'; globalThis.__netjLinkState = 'active'; seen = 0; script = [];
  const file = path.join(ISO.data, 'net', 'budget-restart.db');
  const dataDir = fs.mkdtempSync(path.join(ISO.data, 'tasks-'));
  const mkBudget = (extra) => B.createBudget({ file, isOn: () => true, getLinkState: () => budgetState, getLimits: () => ({ link: { ...limits }, agent: {} }), getMonthly: () => ({ cap: null }), ...extra });
  const B1 = mkBudget({ pid: 999999991 });
  const R1 = createTasks({ dataDir, deps: { ...sdkChat.__net, isOn: () => true, budget: { ...B1, estimate: B.estimate } } });
  closers.push(() => R1.close());
  const h = hold(); script = [h.reply()];
  let R2;
  try {
    const r = await R1.start({ agent: 'kim', net: NET(), message: 'never ends' });
    assert.strictEqual(r.state, 'working', JSON.stringify(r));
    let rows = rowsOf(file);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].state, 'open');
    const est = rows[0].est_tokens;

    const B2 = mkBudget({ pid: 999999992, isAlive: () => false });
    R2 = createTasks({ dataDir, deps: { ...sdkChat.__net, isOn: () => true, budget: { ...B2, estimate: B.estimate } } });
    closers.push(() => R2.close());
    assert.strictEqual(R2.init(), true);
    // The budget sweeps a gone process's open rows when it next opens (its first use) and inside every reserve; until then such
    // a row already counts at its estimate in every limit, so nothing waits on the sweep.
    B2.usage('lnk1');
    const row = taskRow(dataDir, r.taskId);
    assert.deepStrictEqual([row.state, row.reason], ['failed', 'callee_restarted']);

    rows = rowsOf(file);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].state, 'settled', 'the reservation of the gone process is booked when the new budget opens');
    assert.strictEqual(rows[0].cost_source, 'restart');
    assert.strictEqual(rows[0].tokens, est);
    const once = rows[0];

    await R2.tick();
    await new Promise((res) => setTimeout(res, 100));
    assert.deepStrictEqual(rowsOf(file), [once], 'nothing in R2 settles it again');
    assert.strictEqual(B2.usage('lnk1').open, 0);
  } finally { h.release(); await idle(); }
}

test('9. restart: the new runner fails the working task callee_restarted; the new budget books the old reservation once as "restart" at its estimate when it opens; nothing in the new runner settles it again', () => restartCase());

// ── a net turn on a local (llama.cpp) model: what it books when the server reports usage, only timings, or nothing ──────────
// The stand-in server answers /v1/chat/completions like llama-swap in front of llama.cpp: usage only when the request asks for it
// (stream_options.include_usage), the `timings` object on the last chunk, or neither; or it cuts the stream off mid-reply.
const standBodies = [];
let standMode = 'neither';
const standFrame = (o) => `data: ${JSON.stringify(o)}\n\n`;
const standIn = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    if (req.method !== 'POST' || !/\/chat\/completions$/.test(req.url)) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); return; }
    let body = {}; try { body = JSON.parse(raw); } catch { /* not json */ }
    standBodies.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (standMode === 'done-only') { res.write('data: [DONE]\n\n'); res.end(); return; }   // nothing but [DONE]: no text, no tool call, no finish_reason
    res.write(standFrame({ choices: [{ delta: { content: 'Hello from the local model' } }] }));
    if (standMode === 'cut') { res.end(); return; }   // closed mid-reply: no finish_reason, no [DONE]
    if (standMode === 'cut-timings') { res.write(standFrame({ choices: [], timings: { cache_n: 0, prompt_n: 14, predicted_n: 3 } })); res.end(); return; }   // interim timings, then cut off
    res.write(standFrame({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
    if (standMode === 'usage' && body.stream_options && body.stream_options.include_usage) res.write(standFrame({ choices: [], usage: { prompt_tokens: 23, completion_tokens: 9, total_tokens: 32 } }));
    if (standMode === 'timings') res.write(standFrame({ choices: [], timings: { cache_n: 20, prompt_n: 14, predicted_n: 6, prompt_ms: 5, predicted_ms: 9 } }));
    res.write('data: [DONE]\n\n'); res.end();
  });
});
const standListening = new Promise((resolve) => standIn.listen(STANDIN_PORT, '127.0.0.1', resolve));
after(() => { useReal = false; standIn.close(); standIn.closeAllConnections(); });

async function localTask(t, message = 'Who are you?') {
  await listening; await standListening;
  useReal = true;
  try {
    const r = await t.start({ agent: 'lou', net: NET(), message });
    assert.strictEqual(r.state, 'working', JSON.stringify(r));
    const g = await ended(t, r.taskId);
    await idle2();
    return { r, g };
  } finally { useReal = false; }
}
const idle2 = () => waitFor(() => !sdkChat.__net.isBusy('lou'));
const localRig = (mode) => { const x = rig(); standMode = mode; standBodies.length = 0; return x; };

test('10. local model, the server reports usage when asked (B1): booked = its prompt + completion, cost 0; the request asked for it', async () => {
  const { t, budget, file } = localRig('usage');
  const { g } = await localTask(t);
  assert.strictEqual(g.state, 'completed', JSON.stringify(g));
  assert.strictEqual(standBodies.length, 1, 'one request reached the stand-in server');
  // needs the gateway to ask every OpenAI-compatible provider for usage (a separate change in lib/gateway-client.js)
  assert.ok(standBodies[0].stream_options && standBodies[0].stream_options.include_usage === true, `stream_options in the request: ${JSON.stringify(standBodies[0].stream_options)}`);
  const rows = rowsOf(file);
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual([rows[0].state, rows[0].tokens, rows[0].cost], ['settled', 32, 0]);
  assert.strictEqual(budget.usage('lnk1').tokens, 32);
});

test('11. local model, the server sends only llama.cpp timings (B2): booked = prompt_n + cache_n + predicted_n', async () => {
  const { t, budget, file } = localRig('timings');
  const { g } = await localTask(t);
  assert.strictEqual(g.state, 'completed', JSON.stringify(g));
  const rows = rowsOf(file);
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual([rows[0].state, rows[0].tokens, rows[0].cost], ['settled', 14 + 20 + 6, 0]);
  assert.strictEqual(budget.usage('lnk1').tokens, 40);
});

test('12. local model, the server sends neither (B3): booked = the hub estimate (above 0, under 5,000), source estimated, not the reservation', async () => {
  const { t, file } = localRig('neither');
  const { g } = await localTask(t);
  assert.strictEqual(g.state, 'completed', JSON.stringify(g));
  const rows = rowsOf(file);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].state, 'settled');
  assert.ok(rows[0].tokens > 0 && rows[0].tokens < 5000, `booked ${rows[0].tokens}`);
  assert.ok(rows[0].est_tokens > 40000, `reservation ${rows[0].est_tokens}`);
  assert.notStrictEqual(rows[0].tokens, rows[0].est_tokens);
  assert.strictEqual(rows[0].cost_source, 'estimated');
});

test('13. ten such requests on one link in one day (default limits, but a request rate of 100 a minute) all succeed; the day total is the ten bookings', async () => {
  const { t, budget, file } = localRig('neither');
  limits.tokensPerDay = B.DEFAULT_LIMITS.tokensPerDay; limits.concurrent = B.DEFAULT_LIMITS.concurrent; limits.costPerDay = B.DEFAULT_LIMITS.costPerDay;
  assert.strictEqual(limits.tokensPerDay, 200000);
  for (let i = 0; i < 10; i++) {
    const { r, g } = await localTask(t, `question ${i}`);
    assert.strictEqual(r.state, 'working', `request ${i}: ${JSON.stringify(r)}`);
    assert.strictEqual(g.state, 'completed', `request ${i}: ${JSON.stringify(g)}`);
  }
  const rows = rowsOf(file);
  assert.strictEqual(rows.length, 10);
  for (const row of rows) assert.ok(row.state === 'settled' && row.tokens > 0 && row.tokens < 5000, JSON.stringify(row));
  assert.strictEqual(budget.usage('lnk1').tokens, rows.reduce((n, row) => n + row.tokens, 0));
  assert.strictEqual(budget.usage('lnk1').open, 0);
});

test('14. local model, the stream is cut off mid-reply (B5): no estimate, the whole reservation is booked', async () => {
  const { t, file } = localRig('cut');
  await localTask(t);
  const rows = rowsOf(file);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].state, 'settled');
  assert.strictEqual(rows[0].cost_source, 'reserved');
  assert.strictEqual(rows[0].tokens, rows[0].est_tokens);
});

test('15. local model, interim llama.cpp timings and then the stream is cut off (no finish_reason, no [DONE]): the partial counts are not booked, the whole reservation is', async () => {
  const { t, file } = localRig('cut-timings');
  await localTask(t);
  const rows = rowsOf(file);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].state, 'settled');
  assert.strictEqual(rows[0].cost_source, 'reserved');
  assert.strictEqual(rows[0].tokens, rows[0].est_tokens);
  assert.notStrictEqual(rows[0].tokens, 14 + 3);
});

test('16. local model, a stream of only [DONE]: the empty-stream retries still run (3 requests), the turn does not complete, and it is not booked at a small estimate', { timeout: 60000 }, async () => {
  const { t, file } = localRig('done-only');
  await listening; await standListening;
  useReal = true;
  let g;
  try {
    const r = await t.start({ agent: 'lou', net: NET(), message: 'Who are you?' });
    assert.strictEqual(r.state, 'working', JSON.stringify(r));
    g = await waitFor(() => { const x = t.get(r.taskId, NET()); return x && TERMINAL.includes(x.state) ? x : null; }, 30000);   // two retry waits, about 8.5 s in all
    await waitFor(() => !sdkChat.__net.isBusy('lou'), 30000);
  } finally { useReal = false; }
  assert.strictEqual(standBodies.length, 3, 'the first request and the two empty-stream retries');
  assert.ok(g, 'the task ended');
  assert.notStrictEqual(g.state, 'completed', JSON.stringify(g));
  const rows = rowsOf(file);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].state, 'settled');
  assert.strictEqual(rows[0].cost_source, 'reserved');
  assert.strictEqual(rows[0].tokens, rows[0].est_tokens);
});
