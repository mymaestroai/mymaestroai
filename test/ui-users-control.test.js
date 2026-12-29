'use strict';
// Users page: "Full control of their own agents" (button, panel, what is sent, the refusal, the dryRun question). Source checks plus a run of
// the panel code against a small fake page. Offline.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const users = fs.readFileSync(path.join(root, 'users.html'), 'utf8');

test('the button sits beside Agent permissions, for members only; a row with fullControl says so', () => {
  assert.match(users, /\$\{u\.role === 'member' \? '<button data-act="grants"[\s\S]*?Agent permissions<\/button><button data-act="control"[^>]*>Full control<\/button>' : ''\}/);
  assert.ok(users.includes("u.role === 'member' && u.fullControl ?"), 'admins and link accounts never get the tag');
  assert.ok(users.includes('>Full control</span>'));
});

test('the panel: texts, ids and the control calls', () => {
  for (const t of [
    'Full control of their own agents',
    "They can create, change and delete their own agents and choose the models. They never reach your agents, other people, or your Maestro's settings.",
    'Models they may use',
    'All models included in your plan and on this computer',
    'Only the ones I choose',
    'Models that cost money for each use',
    'Monthly limit in dollars',
    'price not known, so a limit cannot be kept',
    'Spent this month: $',
    'Set a monthly limit, or untick the models that cost money.',
    'These agents could not run on their present model: ',
    "Their agents and settings stay. The extra controls go at once.",
    'Switch it off', 'Keep it on', 'Go back', 'Save anyway',
  ]) assert.ok(users.includes(t), 'text: ' + t);
  for (const id of ['p-fc-on', 'p-fc-models', 'p-fc-paid', 'p-fc-limit', 'p-fc-save', 'p-fc-msg']) assert.ok(users.includes(`id="${id}"`), id);
  assert.match(users, /<details id="p-fc-paid"\$\{pickedPaid\.length \? ' open' : ''\}/, 'closed unless a paid model is already ticked');
  assert.ok(users.includes('max-height:200px;overflow:auto'), 'long lists scroll');
  assert.ok(users.includes('placeholder="Filter the list"'));
  assert.ok(users.includes('m.priced === false'), 'an unpriced model is disabled');
  assert.ok(users.includes("{ method: 'PUT', body: Object.assign({}, body, { dryRun: true }) }"));
  assert.ok(users.includes("const body = { on: wantOn, models: some ? ticked('data-fc-model') : null, paid: ticked('data-fc-paid'), monthlyUsd: raw === '' ? null : Number(raw) };"));
  assert.ok(users.includes("{ yes: 'Save anyway', no: 'Go back'") && users.includes("'memberControlStopped', 'no'"), 'Go back is the recommended button');
  assert.ok(users.includes("{ yes: 'Switch it off', no: 'Keep it on'"));
  assert.ok(users.includes("setMsg('users-msg', 'Saved', 'ok')"));
  assert.ok(users.includes("catch (e) { msg(e.message, 'error'); }"), 'server errors shown as they are');
});

test('all server text goes through esc()', () => {
  assert.ok(users.includes('${esc(d.note)}') && users.includes('${esc(m.name || m.id)}') && users.includes('${esc(m.billing)}'));
  assert.ok(users.includes('${esc(m.id)}') && users.includes('${esc(d.spentUsd.toFixed(2))}'));
  const fn = users.slice(users.indexOf('function controlPanel'), users.indexOf("$('users-rows').addEventListener('click'"));
  assert.ok(!/\$\{(d\.note|m\.name|m\.billing|m\.id|u\.name)\}/.test(fn), 'no raw server field in markup');
});

// ── run the panel code against a small fake DOM-less harness: build the pure parts by evaluating controlPanel with stubs ──
function harness(data, answers) {
  const src = users.slice(users.indexOf('function controlPanel'), users.indexOf("$('users-rows').addEventListener('click'"));
  const calls = []; const msgs = []; const asked = [];
  const els = {};
  const mk = (o) => Object.assign({ checked: false, hidden: false, value: '', style: {}, textContent: '' }, o);
  const state = { on: mk({}), some: mk({}), all: mk({}), limit: mk({}), models: [], paid: [] };
  const p = {
    innerHTML: '',
    querySelector(sel) {
      if (sel === '#p-cancel' || sel === '#p-fc-more' || sel === '#p-fc-some') return mk({});
      if (sel === '#p-fc-on') return state.on;
      if (sel === '#p-fc-limit') return state.limit;
      if (sel === '#p-fc-save') return els.save || (els.save = mk({}));
      if (sel === 'input[name="p-fc-mode"][value="some"]') return state.some;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'input[data-fc-model]:checked') return state.models.map(id => ({ getAttribute: () => id }));
      if (sel === 'input[data-fc-paid]:checked') return state.paid.map(id => ({ getAttribute: () => id }));
      return [];
    },
  };
  const api = async (url, o) => { calls.push({ url, o }); if (state.fail) throw new Error(state.fail); return o && o.body && o.body.dryRun ? { ok: true, stopped: state.stopped || [] } : { ok: true }; };
  const confirmCard = async (q, key, rec, opts) => { asked.push({ q, key, rec, opts }); return answers.shift(); };
  const setMsg = (id, t, k) => msgs.push([id, t, k]);
  const f = new Function('api', 'confirmCard', 'setMsg', 'esc', 'closePanel', 'loadUsers', 'loadAudit', src + '; return controlPanel;');
  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  let closed = 0;
  const controlPanel = f(api, confirmCard, setMsg, esc, () => { closed++; }, async () => {}, () => {});
  controlPanel(p, 'u1', { name: 'sam' }, data);
  return { p, state, calls, msgs, asked, closed: () => closed, save: () => els.save.onclick({ target: els.save }) };
}
const MODELS = [
  { id: 'a', name: 'Plan <b>one</b>', pay: 'plan', billing: 'in your plan', priced: true },
  { id: 'l', name: 'Local one', pay: 'local', billing: 'this computer', priced: true },
  { id: 'x', name: 'Paid one', pay: 'paid', billing: 'per use', priced: true },
  { id: 'y', name: 'Paid unknown', pay: 'paid', billing: 'per use', priced: false },
];
const DATA = { member: { id: 'u1' }, control: null, models: MODELS, spentUsd: 1.5, lead: 'maestro', note: 'ChatGPT <i>models</i> are in your plan.' };

test('panel markup: escaped, plan and local models listed, paid unticked, unpriced disabled, spent and note shown', () => {
  const h = harness(DATA, []);
  const html = h.p.innerHTML;
  assert.ok(html.includes('Plan &lt;b&gt;one&lt;/b&gt;') && !html.includes('<b>one</b>'));
  assert.ok(html.includes('ChatGPT &lt;i&gt;models&lt;/i&gt;'));
  assert.ok(html.includes('Spent this month: $1.50'));
  assert.match(html, /data-fc-paid="y" disabled/);
  assert.doesNotMatch(html, /data-fc-paid="x" checked/);
  assert.ok(!/<details id="p-fc-paid" open/.test(html));
  assert.ok(!html.includes('Spent this month: $NaN'));
  const none = harness(Object.assign({}, DATA, { spentUsd: null, note: '' }), []).p.innerHTML;
  assert.ok(!none.includes('Spent this month'));
});

test('on with all models: asks dryRun first, then sends models null, paid [] and no limit', async () => {
  const h = harness(DATA, []);
  h.state.on.checked = true;
  await h.save();
  assert.strictEqual(h.calls.length, 2);
  assert.strictEqual(h.calls[0].o.body.dryRun, true);
  assert.deepStrictEqual(h.calls[1].o.body, { on: true, models: null, paid: [], monthlyUsd: null });
  assert.strictEqual(h.calls[1].url, '/api/users/u1/control');
  assert.deepStrictEqual(h.msgs.filter(m => m[0] === 'users-msg'), [['users-msg', 'Saved', 'ok']]);
  assert.strictEqual(h.closed(), 1);
});

test('only the ones I choose, with a paid model and a limit, is sent as chosen', async () => {
  const h = harness(DATA, []);
  h.state.on.checked = true; h.state.some.checked = true; h.state.models = ['a']; h.state.paid = ['x']; h.state.limit.value = '12.5';
  await h.save();
  assert.deepStrictEqual(h.calls[1].o.body, { on: true, models: ['a'], paid: ['x'], monthlyUsd: 12.5 });
});

test('a paid model without a limit (empty or 0) is refused on the page; nothing is sent', async () => {
  for (const v of ['', '0']) {
    const h = harness(DATA, []);
    h.state.on.checked = true; h.state.paid = ['x']; h.state.limit.value = v;
    await h.save();
    assert.strictEqual(h.calls.length, 0);
    assert.deepStrictEqual(h.msgs.pop(), ['p-fc-msg', 'Set a monthly limit, or untick the models that cost money.', 'error']);
  }
});

test('stopped agents: the confirm lists them with Go back recommended; Go back sends nothing more, Save anyway saves', async () => {
  const stopped = [{ name: 'helper', display: 'Helper', model: 'old-model', why: 'not on the list' }];
  const back = harness(DATA, [false]); back.state.stopped = stopped; back.state.on.checked = true;
  await back.save();
  assert.strictEqual(back.calls.length, 1, 'only the dryRun');
  assert.strictEqual(back.asked[0].q, 'These agents could not run on their present model: Helper (old-model)');
  assert.strictEqual(back.asked[0].rec, 'no');
  assert.strictEqual(back.asked[0].opts.no, 'Go back'); assert.strictEqual(back.asked[0].opts.yes, 'Save anyway');
  const go = harness(DATA, [true]); go.state.stopped = stopped; go.state.on.checked = true;
  await go.save();
  assert.strictEqual(go.calls.length, 2);
  assert.strictEqual(go.calls[1].o.body.dryRun, undefined);
});

test('switching off asks first (Keep it on is recommended) and sends on:false with no dryRun', async () => {
  const data = Object.assign({}, DATA, { control: { on: true, models: null, paid: [], monthlyUsd: null } });
  const keep = harness(data, [false]);
  await keep.save();   // the switch starts on in the markup; the harness checkbox is unticked = off
  assert.strictEqual(keep.calls.length, 0);
  assert.ok(keep.asked[0].q.includes('Their agents and settings stay. The extra controls go at once.'));
  assert.strictEqual(keep.asked[0].opts.yes, 'Switch it off'); assert.strictEqual(keep.asked[0].opts.no, 'Keep it on');
  const off = harness(data, [true]);
  await off.save();
  assert.strictEqual(off.calls.length, 1);
  assert.strictEqual(off.calls[0].o.body.on, false);
  assert.strictEqual(off.calls[0].o.body.dryRun, undefined);
});

test('a server error is shown as it is, inside the panel, and the panel stays open', async () => {
  const h = harness(DATA, []); h.state.on.checked = true; h.state.fail = 'No such member';
  await h.save();
  assert.deepStrictEqual(h.msgs.pop(), ['p-fc-msg', 'No such member', 'error']);
  assert.strictEqual(h.closed(), 0);
});
