'use strict';
// lib/own-agents: the one place that decides what a member with "full control of their own agents" may do. Everything runs against
// setDeps stand-ins (no accounts file, no agents file, no ledger).
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('own-agents-');   // before any lib/ module is loaded: nothing of the real data/ is read
const own = require(path.join(inst.lib, 'own-agents'));

const PLAN = 'claude-sdk/claude-sonnet-5-5';
const PLAN2 = 'claude-sdk/claude-opus-5-5';
const LOCAL = 'ollama/qwen3';
const PAID = 'anthropic/claude-opus-5-5';
const PAID2 = 'openai/gpt-5.6';
const UNPRICED = 'google/some-new-model';

let users, agents, settings, accountsKnown, getUserThrows, workers, turns, spent, held, pricedFn;
const ctl = (o = {}) => ({ on: true, models: null, paid: [], monthlyUsd: null, ...o });

function reset() {
  users = {
    sam: { id: 'sam', login: 'sam@example.com', role: 'member', control: ctl() },
    alex: { id: 'alex', login: 'alex@example.com', role: 'member', control: ctl() },
    plain: { id: 'plain', login: 'plain@example.com', role: 'member' },
    owner: { id: 'owner', login: 'owner@example.com', role: 'admin', control: ctl() },
    gone: { id: 'gone', login: 'gone@example.com', role: 'member', disabled: true, control: ctl() },
    lnk: { id: 'lnk', login: 'link:peer', kind: 'link', role: 'member', control: ctl() },
  };
  agents = [
    { name: 'sam_a', owner: 'sam', model: PLAN, category: 'primary', personalLead: true },
    { name: 'sam_b', owner: 'sam', model: PLAN, category: 'specialist' },
    { name: 'alex_a', owner: 'alex', model: PLAN, category: 'primary' },
    { name: 'owner_a', owner: 'owner', model: PLAN },
    { name: 'shared_a', owner: 'alex', sharedWith: ['sam'], model: PLAN },
    { name: 'infra_a', model: PLAN },
    { name: 'linked_a', owner: 'sam', virtual: 'linked', model: PLAN },
    { name: 'plain_a', owner: 'plain', model: PLAN },
  ];
  settings = {};
  accountsKnown = true; getUserThrows = false;
  workers = {}; turns = {}; spent = () => 0; held = () => 0; pricedFn = (m) => m !== UNPRICED;
  own.setDeps({
    accountsKnown: () => accountsKnown,
    getUser: (id) => { if (getUserThrows) throw new Error('boom'); return users[id] || null; },
    getAgents: () => agents,
    getSetting: (k) => settings[k],
    parentOf: (n) => workers[n] || null,
    isWorker: (n) => Object.prototype.hasOwnProperty.call(workers, n),
    spentUsd: (id) => spent(id),
    heldUsd: (id) => held(id),
    priced: (m) => pricedFn(m),
    turnOf: (n) => turns[n] || null,
  });
}
beforeEach(reset);

const refused = (r, status) => { assert.equal(r.ok, false, JSON.stringify(r)); if (status) assert.equal(r.status, status, r.error); return r; };
const allowed = (r) => { assert.equal(r.ok, true, JSON.stringify(r)); return r; };

// ── hasControl ───────────────────────────────────────────────────────────────────────────────────────────────────────
test('hasControl: on yes; off, admin, disabled, link account, unknown person no', () => {
  assert.equal(own.hasControl('sam'), true);
  assert.equal(own.hasControl({ id: 'sam' }), true, 'an object is read by its id');
  assert.equal(own.hasControl('plain'), false, 'switch off (no control)');
  users.sam.control = { on: false, models: null, paid: [], monthlyUsd: null };
  assert.equal(own.hasControl('sam'), false, 'on:false');
  users.sam.control = { on: 'yes' };
  assert.equal(own.hasControl('sam'), false, 'only a real true counts');
  assert.equal(own.hasControl('owner'), false, 'an admin has it through lib/access, never from here');
  assert.equal(own.hasControl('gone'), false, 'disabled');
  assert.equal(own.hasControl('lnk'), false, 'link account');
  assert.equal(own.hasControl('nobody'), false, 'unknown person');
  for (const v of [null, undefined, '', {}, { id: '' }, 0]) assert.equal(own.hasControl(v), false, String(JSON.stringify(v)));
});
test('hasControl: reads the stored account, not the object the caller holds (switch went off meanwhile)', () => {
  const held = { id: 'sam', role: 'member', control: ctl() };
  users.sam.control = undefined;
  assert.equal(own.hasControl(held), false);
});
test('hasControl fails closed: accounts unreadable, getUser throwing', () => {
  accountsKnown = false;
  assert.equal(own.hasControl('sam'), false);
  assert.deepEqual(own.agentsOf('sam'), []);
  reset(); getUserThrows = true;
  assert.equal(own.hasControl('sam'), false);
  assert.equal(own.may('sam', 'rename', { agent: 'sam_a' }).ok, false);
  assert.equal(own.controlOf('sam'), null);
});
test('cleanControl: only a real on is kept; model lists are cleaned; the limit is a sane amount', () => {
  assert.equal(own.cleanControl(null), null);
  assert.equal(own.cleanControl({ on: false }), null);
  assert.deepEqual(own.cleanControl({ on: true }), { on: true, models: null, paid: [], monthlyUsd: null });
  const c = own.cleanControl({ on: true, models: [PLAN, LOCAL, PAID, 'bad id', 5], paid: [PAID, PLAN, PAID, 'x'], monthlyUsd: '12.345' });
  assert.deepEqual(c.models, [PLAN, LOCAL], 'a pay-per-use id is not a "models" entry');
  assert.deepEqual(c.paid, [PAID], 'only pay-per-use ids, once');
  assert.equal(c.monthlyUsd, 12.35);
  for (const v of [0, -3, 'abc', NaN, null]) assert.equal(own.cleanControl({ on: true, monthlyUsd: v }).monthlyUsd, null, String(v));
  assert.equal(own.cleanControl({ on: true, monthlyUsd: 1e9 }).monthlyUsd, 100000);
});

// ── may(): every action, five kinds of target ────────────────────────────────────────────────────────────────────────
const ACTIONS = {
  change: (agent) => ({ agent, fields: { blurb: 'hello' } }),
  model: (agent) => ({ agent, model: PLAN }),
  helper: (agent) => ({ agent, model: PLAN }),
  rename: (agent) => ({ agent }),
  files: (agent) => ({ agent }),
  delete: (agent) => ({ agent }),
  lead: (agent) => ({ agent }),
  team: (agent) => ({ agents: [agent] }),
  handoff: (agent) => ({ agent: 'sam_b', target: agent }),
  job: (agent) => ({ agent, targets: ['sam_b'] }),
  schedule: (agent) => ({ agent: 'sam_b', target: agent }),
  board: (agent) => ({ agent, target: 'sam_b' }),
};
test('may: an own agent is allowed for every action (the lead only cannot be deleted)', () => {
  for (const [act, mk] of Object.entries(ACTIONS)) {
    const target = act === 'delete' ? 'sam_b' : 'sam_a';
    allowed(own.may('sam', act, mk(target)));
  }
  allowed(own.may('sam', 'create', { model: PLAN }));
  allowed(own.may('sam', 'create', {}));
  allowed(own.may('sam', 'create', { model: PLAN, reportsTo: 'sam_a', buildPartner: 'sam_b' }));
  allowed(own.may('sam', 'handoff', { agent: 'sam_a', targets: ['sam_b'] }));
  allowed(own.may('sam', 'team', { agents: ['sam_a', 'sam_b'] }));
});
test('may: another member\'s agent, an admin\'s agent, a shared agent and a name that does not exist all get the SAME answer', () => {
  for (const [act, mk] of Object.entries(ACTIONS)) {
    const missing = refused(own.may('sam', act, mk('no_such_agent')));
    for (const other of ['alex_a', 'owner_a', 'shared_a', 'infra_a', 'linked_a']) {
      assert.deepEqual(own.may('sam', act, mk(other)), missing, `${act} on ${other}`);
    }
    assert.equal(missing.status, 404, act);
    assert.equal(missing.error, 'You have no agent with that name.', act);
  }
  const nothing = own.may('sam', 'create', { reportsTo: 'no_such_agent' });
  for (const other of ['alex_a', 'owner_a', 'shared_a']) assert.deepEqual(own.may('sam', 'create', { reportsTo: other }), nothing);
  for (const other of ['alex_a', 'owner_a', 'shared_a']) assert.deepEqual(own.may('sam', 'create', { buildPartner: other }), own.may('sam', 'create', { buildPartner: 'no_such_agent' }));
  refused(nothing, 404);
  // a mixed list is refused as a whole
  refused(own.may('sam', 'team', { agents: ['sam_a', 'alex_a'] }), 404);
  refused(own.may('sam', 'team', { agents: [] }), 404);
  refused(own.may('sam', 'handoff', { agent: 'sam_a', targets: ['sam_b', 'alex_a'] }), 404);
  refused(own.may('sam', 'handoff', { agent: 'alex_a', target: 'sam_a' }), 404);
});
test('may: a shared agent is not owned; an agent with an object the caller holds is read as given only for its owner', () => {
  assert.equal(own.owns('sam', 'shared_a'), false);
  assert.equal(own.owns('alex', 'shared_a'), true);
  assert.equal(own.owns('sam', 'linked_a'), false, 'a linked agent is never owned');
  assert.equal(own.owns('sam', 'infra_a'), false);
  assert.equal(own.owns('sam', null), false);
});
test('may: no switch, admin, disabled, link, unknown person: nothing at all, and an unknown action is an admin\'s', () => {
  for (const who of ['plain', 'owner', 'gone', 'lnk', 'nobody', null]) {
    for (const [act, mk] of Object.entries(ACTIONS)) refused(own.may(who, act, mk('sam_a')), 403);
    refused(own.may(who, 'create', { model: PLAN }), 403);
  }
  for (const act of ['sudo', 'share', 'owner', 'sandbox', '', undefined, null]) refused(own.may('sam', act, { agent: 'sam_a' }), 403);
  accountsKnown = false;
  refused(own.may('sam', 'rename', { agent: 'sam_a' }), 403);
});
test('may: delete refuses the lead (409), lead refuses isolated and install-lead agents, a plain agent goes', () => {
  refused(own.may('sam', 'delete', { agent: 'sam_a' }), 409);
  allowed(own.may('sam', 'delete', { agent: 'sam_b' }));
  agents.find((a) => a.name === 'sam_b').isolated = true;
  refused(own.may('sam', 'lead', { agent: 'sam_b' }), 404);
  agents.find((a) => a.name === 'sam_b').isolated = false;
  agents.find((a) => a.name === 'sam_b').lead = true;
  refused(own.may('sam', 'lead', { agent: 'sam_b' }), 404);
  agents.find((a) => a.name === 'sam_b').lead = false;
  allowed(own.may('sam', 'lead', { agent: 'sam_b' }));
});
test('may: change needs fields', () => {
  refused(own.may('sam', 'change', { agent: 'sam_a' }), 400);
  refused(own.may('sam', 'change', { agent: 'sam_a', fields: {} }), 400);
  refused(own.may('sam', 'change', { agent: 'sam_a', fields: [] }), 400);
  refused(own.may('sam', 'change', { agent: 'sam_a', fields: 'blurb' }), 400);
  refused(own.may('sam', 'change', { agent: 'sam_a', fields: { category: 'boss' } }), 400);
  allowed(own.may('sam', 'change', { agent: 'sam_a', fields: { category: 'specialist', effort: 'low' } }));
  refused(own.may('sam', 'change', null), 404);
});

// ── fields ───────────────────────────────────────────────────────────────────────────────────────────────────────────
function patchFields() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agents.js'), 'utf8');
  const m = /const AGENT_PATCH_FIELDS = \[([^\]]*)\]/.exec(src);
  assert.ok(m, 'AGENT_PATCH_FIELDS found in lib/agents.js');
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}
const VALUES = { policy: { overrides: { web: 'deny' } }, voice: null, category: 'primary', reportsTo: null, buildPartner: null };
test('every field of AGENT_PATCH_FIELDS that is not in FIELDS is refused, whatever the value', () => {
  const all = patchFields();
  assert.ok(all.length > 20 && all.includes('lockbox') && all.includes('owner') && all.includes('ownPolicy'));
  const mayChange = new Set(own.FIELDS);
  for (const f of mayChange) assert.ok(all.includes(f), `${f} is a real agent field`);
  for (const f of all.filter((x) => !mayChange.has(x))) {
    for (const v of ['x', true, false, null, 1, ['a'], { a: 1 }, 'deny', { overrides: { web: 'deny' } }]) {
      const r = refused(own.may('sam', 'change', { agent: 'sam_a', fields: { [f]: v } }), 403);
      assert.equal(r.error, `only an admin can change: ${f}`, f);
    }
  }
  // unknown names that are not in the list at all
  for (const f of ['__proto__x', 'constructor', 'name', 'model', 'display', 'icon', 'box', 'virtual', 'personalLead', 'ownMade']) refused(own.may('sam', 'change', { agent: 'sam_a', fields: { [f]: 'x' } }), 403);
  // a refused field in a list with an allowed one refuses the whole change
  refused(own.may('sam', 'change', { agent: 'sam_a', fields: { blurb: 'ok', sandbox: 'off' } }), 403);
  refused(own.may('sam', 'change', { agent: 'sam_a', fields: { owner: 'sam', blurb: 'ok' } }), 403);
  // and the fields that are in FIELDS are all allowed with a plain value
  for (const f of mayChange) {
    const v = f in VALUES ? VALUES[f] : f === 'minimalContext' ? true : 5;
    allowed(own.may('sam', 'change', { agent: 'sam_a', fields: { [f]: v } }));
  }
});
test('policy: roots, other keys and unknown classes or decisions are an admin\'s', () => {
  const ch = (policy) => own.may('sam', 'change', { agent: 'sam_a', fields: { policy } });
  refused(ch({ roots: ['/'] }), 403);
  refused(ch({ overrides: { web: 'deny' }, roots: ['/srv/x'] }), 403);
  refused(ch({ overrides: { web: 'deny' }, extra: 1 }), 403);
  refused(ch(null), 403); refused(ch('deny'), 403); refused(ch([]), 403);
  for (const k of ['admin', 'destroy', 'money', 'bogus', '__proto__', 'lockbox']) refused(ch({ overrides: { [k]: 'deny' } }), 403);
  for (const d of ['sure', 'DENY', '', null, 1, undefined]) refused(ch({ overrides: { web: d } }), 403);
  refused(ch({ overrides: ['web'] }), 400);
  refused(ch({ overrides: 'web' }), 400);
  allowed(ch({ overrides: {} })); allowed(ch({})); allowed(ch({ overrides: null }));
});
test('policy: never wider than the install\'s memberPolicy, the person\'s grants or an admin\'s override on that agent; stricter is fine', () => {
  const ch = (overrides, agent = 'sam_a') => own.may('sam', 'change', { agent, fields: { policy: { overrides } } });
  // role defaults: web allow, the rest deny
  allowed(ch({ web: 'allow' })); allowed(ch({ web: 'ask' })); allowed(ch({ web: 'deny' }));
  for (const k of ['read_outside', 'write_outside', 'send']) {
    allowed(ch({ [k]: 'deny' }));
    refused(ch({ [k]: 'ask' }), 403); refused(ch({ [k]: 'allow' }), 403);
  }
  // the install's memberPolicy
  settings.memberPolicy = { web: 'ask', send: 'ask', read_outside: 'allow' };
  refused(ch({ web: 'allow' }), 403); allowed(ch({ web: 'ask' })); allowed(ch({ web: 'deny' }));
  refused(ch({ send: 'allow' }), 403); allowed(ch({ send: 'ask' }));
  allowed(ch({ read_outside: 'allow' }));
  refused(ch({ write_outside: 'ask' }), 403);
  // the person's grants beat the install's
  users.sam.grants = { policy: { web: 'deny', send: 'allow' } };
  refused(ch({ web: 'ask' }), 403); allowed(ch({ web: 'deny' }));
  allowed(ch({ send: 'allow' }));
  // an admin's override on that one agent beats both
  agents.find((a) => a.name === 'sam_a').policy = { overrides: { send: 'deny', web: 'allow' } };
  refused(ch({ send: 'ask' }), 403); allowed(ch({ send: 'deny' }));
  allowed(ch({ web: 'allow' }));
  // …and only on that agent
  allowed(ch({ send: 'allow' }, 'sam_b'));
  // several classes in one go: one too wide refuses all
  refused(ch({ web: 'allow', send: 'ask' }), 403);
  // garbage in the settings never widens
  settings.memberPolicy = { web: 'sure', send: 'allow' }; users.sam.grants = { policy: { send: 'bogus' } };
  agents.find((a) => a.name === 'sam_a').policy = undefined;
  allowed(ch({ web: 'allow' })); allowed(ch({ send: 'allow' }));
});
test('policy: if the settings cannot be read the person may not widen anything', () => {
  own.setDeps({ getSetting: () => { throw new Error('x'); } });
  assert.equal(own.widest('sam', 'web'), 'deny');
  refused(own.may('sam', 'change', { agent: 'sam_a', fields: { policy: { overrides: { web: 'ask' } } } }), 403);
  assert.equal(own.widest('sam', 'bogus'), 'deny');
  assert.equal(own.widest('nobody', 'web'), 'deny');
  assert.equal(own.stricter('allow', 'ask'), 'ask'); assert.equal(own.stricter('deny', 'ask'), 'deny'); assert.equal(own.stricter('ask', 'ask'), 'ask');
});
test('voice: a local engine or clearing is fine; a cloud voice is an admin\'s', () => {
  const ch = (voice) => own.may('sam', 'change', { agent: 'sam_a', fields: { voice } });
  allowed(ch(null)); allowed(ch('')); allowed(ch(undefined));
  allowed(ch({ stt: 'local', tts: 'local', voice: 'amy' })); allowed(ch({ voice: null })); allowed(ch({ cloudVoice: null })); allowed(ch({ cloudVoice: '' })); allowed(ch({}));
  for (const v of [{ tts: 'openai' }, { stt: 'cloud' }, { tts: 'elevenlabs', voice: 'x' }, { cloudVoice: 'rachel' }, { voice: 5 }, { other: 'x' }, { tts: null }]) refused(ch(v), 403);
  refused(ch('local'), 400); refused(ch(['local']), 400); refused(ch(5), 400);
});

// ── models ───────────────────────────────────────────────────────────────────────────────────────────────────────────
test('models: plan and local are allowed without a list; codex-cli, linked, unknown prefix and nonsense are refused', () => {
  assert.deepEqual(own.mayUseModel('sam', PLAN), { ok: true, paid: false });
  assert.deepEqual(own.mayUseModel('sam', LOCAL), { ok: true, paid: false });
  const c = refused(own.mayUseModel('sam', 'codex-cli/gpt-5.6'), 403);
  assert.equal(c.error, own.CODEX_WHY);
  refused(own.mayUseModel('sam', 'linked/peer/qwen'), 403);
  refused(own.mayUseModel('sam', 'weird/thing'), 403);
  refused(own.mayUseModel('sam', 'codex/gpt-5'), 403);
  for (const m of ['', null, undefined, 'plain', 'a b/c', '/x', 'claude-sdk/', 'x/y\nz']) refused(own.mayUseModel('sam', m), 400);
  refused(own.mayUseModel('plain', PLAN), 403);
  refused(own.mayUseModel('owner', PLAN), 403);
  refused(own.mayUseModel('nobody', PLAN), 403);
  assert.equal(own.payOf(PLAN), 'plan'); assert.equal(own.payOf(LOCAL), 'local'); assert.equal(own.payOf('codex-cli/x'), 'codex');
  assert.equal(own.payOf('linked/a/b'), 'linked'); assert.equal(own.payOf(PAID), 'paid'); assert.equal(own.payOf('weird/x'), 'paid'); assert.equal(own.payOf(''), 'paid');
});
test('models: pay-per-use only when ticked, with a monthly limit, and with a known price', () => {
  refused(own.mayUseModel('sam', PAID), 403);
  users.sam.control = ctl({ paid: [PAID], monthlyUsd: null });
  assert.match(refused(own.mayUseModel('sam', PAID), 403).error, /monthly limit/);
  users.sam.control = ctl({ paid: [PAID], monthlyUsd: 0 });
  assert.match(refused(own.mayUseModel('sam', PAID), 403).error, /monthly limit/);
  users.sam.control = ctl({ paid: [PAID2], monthlyUsd: 10 });
  assert.match(refused(own.mayUseModel('sam', PAID), 403).error, /has not allowed/, 'not ticked');
  assert.deepEqual(own.mayUseModel('sam', PAID2), { ok: true, paid: true });
  users.sam.control = ctl({ paid: [PAID, UNPRICED], monthlyUsd: 10 });
  assert.deepEqual(own.mayUseModel('sam', PAID), { ok: true, paid: true });
  assert.match(refused(own.mayUseModel('sam', UNPRICED), 403).error, /price/);
  pricedFn = () => { throw new Error('x'); };
  assert.match(refused(own.mayUseModel('sam', PAID), 403).error, /price/, 'a price lookup that throws is "unknown"');
  // a plan model needs no tick; an unknown prefix ticked by an admin and priced is a paid model
  users.sam.control = ctl({ paid: ['weird/model'], monthlyUsd: 5 }); pricedFn = () => true;
  assert.deepEqual(own.mayUseModel('sam', 'weird/model'), { ok: true, paid: true });
});
test('models: an explicit list limits plan and local models (and only those)', () => {
  users.sam.control = ctl({ models: [PLAN, LOCAL] });
  allowed(own.mayUseModel('sam', PLAN)); allowed(own.mayUseModel('sam', LOCAL));
  assert.match(refused(own.mayUseModel('sam', PLAN2), 403).error, /has not allowed/);
  refused(own.mayUseModel('sam', 'ollama/other'), 403);
  users.sam.control = ctl({ models: [] });
  refused(own.mayUseModel('sam', PLAN), 403);
  users.sam.control = ctl({ models: [PLAN], paid: [PAID], monthlyUsd: 3 });
  allowed(own.mayUseModel('sam', PAID));
  // may() uses the same rule for create, model and helper
  users.sam.control = ctl({ models: [PLAN] });
  allowed(own.may('sam', 'create', { model: PLAN })); refused(own.may('sam', 'create', { model: PLAN2 }), 403);
  allowed(own.may('sam', 'model', { agent: 'sam_a', model: PLAN })); refused(own.may('sam', 'model', { agent: 'sam_a', model: PLAN2 }), 403);
  refused(own.may('sam', 'model', { agent: 'sam_a', model: 'codex-cli/x' }), 403);
  refused(own.may('sam', 'model', { agent: 'alex_a', model: PLAN }), 404);
  allowed(own.may('sam', 'helper', { agent: 'sam_a' })); refused(own.may('sam', 'helper', { agent: 'sam_a', model: PLAN2 }), 403);
  refused(own.may('sam', 'helper', { agent: 'alex_a', model: PLAN }), 404);
});
test('modelsFor: the picker shows what may be used, in the given order, and marks the paid ones', () => {
  users.sam.control = ctl({ paid: [PAID], monthlyUsd: 10 });
  const out = own.modelsFor('sam', [PLAN2, 'codex-cli/x', PAID, LOCAL, PAID2, 'linked/a/b', PLAN]);
  assert.deepEqual(out, [{ id: PLAN2, paid: false }, { id: PAID, paid: true }, { id: LOCAL, paid: false }, { id: PLAN, paid: false }]);
  assert.deepEqual(own.modelsFor('sam', null), []);
  assert.deepEqual(own.modelsFor('plain', [PLAN]), []);
});
test('paidRefusal: ok below the limit, refused at and above it, refused when the ledger throws; plan and local never', () => {
  users.sam.control = ctl({ paid: [PAID], monthlyUsd: 10 });
  spent = () => 9.99; assert.equal(own.paidRefusal('sam', PAID), null);
  spent = () => 10; assert.match(own.paidRefusal('sam', PAID), /\$10\.00 for models that cost money is used up \(\$10\.00 so far\)/);
  spent = () => 10.01; assert.match(own.paidRefusal('sam', PAID), /used up \(\$10\.01 so far\)/);
  spent = () => { throw new Error('ledger down'); };
  assert.match(own.paidRefusal('sam', PAID), /could not read what you have spent/);
  spent = () => NaN; assert.match(own.paidRefusal('sam', PAID), /could not read what you have spent/);
  spent = () => undefined; assert.match(own.paidRefusal('sam', PAID), /could not read what you have spent/);
  for (const m of [PLAN, LOCAL]) { spent = () => { throw new Error('x'); }; assert.equal(own.paidRefusal('sam', m), null, m); spent = () => 999; assert.equal(own.paidRefusal('sam', m), null, m); }
  spent = () => 0;
  assert.match(own.paidRefusal('sam', PAID2), /has not allowed/, 'not ticked');
  assert.match(own.paidRefusal('sam', 'codex-cli/x'), /ChatGPT plan/);
  assert.ok(own.paidRefusal('plain', PAID), 'someone without the switch is refused too');
  assert.equal(own.paidRefusal('sam', PLAN), null);
});
test('paidRefusal: replies still running count, so two agents side by side cannot both pass on the last dollars', () => {
  users.sam.control = ctl({ paid: [PAID], monthlyUsd: 10 });
  spent = () => 9.9;
  held = () => 0.05; assert.equal(own.paidRefusal('sam', PAID), null);
  assert.ok(Math.abs(own.moneyLeft('sam_a') - 0.05) < 1e-9); assert.equal(own.moneyLeft('infra_a'), null); assert.equal(own.moneyLeft('plain_a'), null);
  held = () => 0.16; assert.match(own.paidRefusal('sam', PAID), /could go over your monthly limit of \$10\.00/);
});
test('ledger hold and release: kept per account, replaced per turn, nothing for an agent without an account', () => {
  const l = require('../lib/ledger').createLedger({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hold-')), 'l.db'), accountOf: (a) => (a.startsWith('sam_') ? 'sam' : null) });
  const a = {}, b = {}, c = {};
  l.hold(a, 'sam_one', 1); l.hold(b, 'sam_two', 2); l.hold(c, 'boss', 5);
  assert.equal(l.heldFor('sam'), 3); l.hold(a, 'sam_one', 1.5); assert.equal(l.heldFor('sam'), 3.5);
  l.release(b); l.release(a); assert.equal(l.heldFor('sam'), 0);
});
test('paidRefusalForAgent: a helper counts as the agent that started it; others\' agents are untouched; unreadable accounts pause own agents', () => {
  users.sam.control = ctl({ paid: [PAID], monthlyUsd: 10 });
  workers.w1 = 'sam_a';
  spent = () => 20;
  assert.match(own.paidRefusalForAgent('sam_a', PAID), /used up/);
  assert.match(own.paidRefusalForAgent('w1', PAID), /used up/);
  for (const n of ['alex_b', 'owner_a', 'infra_a', 'plain_a', 'nobody', '', null, undefined]) assert.equal(own.paidRefusalForAgent(n, PAID), null, String(n));
  assert.equal(own.paidRefusalForAgent('sam_a', PLAN), null);
  spent = () => 1; assert.equal(own.paidRefusalForAgent('sam_a', PAID), null);
  // accounts unreadable: an own-made or lead agent is paused, an install agent is not
  agents.push({ name: 'sam_made', owner: 'sam', ownMade: true });
  accountsKnown = false;
  assert.match(own.paidRefusalForAgent('sam_made', PAID), /could not read the accounts/);
  assert.match(own.paidRefusalForAgent('sam_a', PAID), /could not read the accounts/);
  assert.equal(own.paidRefusalForAgent('infra_a', PAID), null);
  assert.match(own.paidRefusalForAgent('plain_a', PAID), /could not read the accounts/, 'whose limit applies is not known');
  assert.match(own.paidRefusalForAgent('w1', PAID), /could not read the accounts/, 'a helper of theirs');
});
test('helperModels, turnRefusal, accountOf, personOf', () => {
  users.sam.control = ctl({ models: [PLAN, LOCAL], paid: [PAID], monthlyUsd: 10 });
  workers.w1 = 'sam_a'; workers.w2 = 'w1';
  const avail = [PLAN, PLAN2, LOCAL, PAID, 'codex-cli/x'];
  assert.deepEqual(own.helperModels('sam_a', avail), [PLAN, LOCAL, PAID]);
  assert.deepEqual(own.helperModels('w2', avail), [PLAN, LOCAL, PAID], 'a helper of a helper');
  for (const n of ['plain_a', 'owner_a', 'infra_a', 'nobody', 'linked_a']) assert.equal(own.helperModels(n, avail), null, n);
  assert.equal(own.helperModels('sam_a', null) && own.helperModels('sam_a', null).length, 0);
  // turnRefusal
  assert.equal(own.turnRefusal('sam_a', PLAN), null);
  assert.equal(own.turnRefusal('sam_a', LOCAL), null);
  assert.match(own.turnRefusal('sam_a', PLAN2), /has not allowed that model for you\. Choose another model for this agent\./);
  assert.match(own.turnRefusal('sam_a', 'codex-cli/x'), /Choose another model/);
  assert.equal(own.turnRefusal('sam_a', PAID), null);
  spent = () => 10; assert.match(own.turnRefusal('sam_a', PAID), /used up/);
  spent = () => { throw new Error('x'); }; assert.match(own.turnRefusal('w1', PAID), /could not read what you have spent/);
  for (const n of ['plain_a', 'owner_a', 'infra_a', 'nobody']) assert.equal(own.turnRefusal(n, 'codex-cli/x'), null, n);
  // personOf / accountOf
  assert.equal(own.personOf('sam_a'), 'sam'); assert.equal(own.personOf('w2'), 'sam'); assert.equal(own.personOf({ name: 'sam_b' }), 'sam');
  assert.equal(own.personOf('plain_a'), null, 'no switch'); assert.equal(own.personOf('owner_a'), null); assert.equal(own.personOf('infra_a'), null); assert.equal(own.personOf('linked_a'), null);
  assert.equal(own.accountOf('sam_a'), 'sam'); assert.equal(own.accountOf('w2'), 'sam'); assert.equal(own.accountOf('plain_a'), 'plain'); assert.equal(own.accountOf('owner_a'), 'owner');
  assert.equal(own.accountOf('infra_a'), null); assert.equal(own.accountOf('nobody'), null);
});
test('stoppedBy: which agents could not run on their model under the control about to be saved', () => {
  agents.find((a) => a.name === 'sam_b').model = PAID;
  agents.push({ name: 'sam_c', owner: 'sam', model: LOCAL, display: 'Local one' });
  const names = (c) => own.stoppedBy('sam', c).map((x) => x.name).sort();
  assert.deepEqual(names(null), ['sam_b'], 'paid model with nothing ticked');
  assert.deepEqual(names({ paid: [PAID], monthlyUsd: 5 }), []);
  assert.deepEqual(names({ paid: [PAID] }), ['sam_b'], 'no limit');
  assert.deepEqual(names({ models: [LOCAL], paid: [PAID], monthlyUsd: 5 }), ['sam_a'], 'plan model not in the list');
  assert.deepEqual(names({ models: [], paid: [PAID], monthlyUsd: 5 }), ['sam_a', 'sam_c'], 'an empty list allows no plan or local model');
  const r = own.stoppedBy('sam', { models: [PLAN] });
  assert.deepEqual(r.map((x) => x.name).sort(), ['sam_b', 'sam_c']);
  assert.equal(r.find((x) => x.name === 'sam_c').display, 'Local one');
  assert.equal(r.find((x) => x.name === 'sam_b').model, PAID);
  assert.ok(r.every((x) => typeof x.why === 'string' && x.why));
  assert.deepEqual(own.stoppedBy('plain', null), [], 'no agents of a person without agents here');
  // the switch is read as on even if the stored one is off: the question is about what will be saved
  users.sam.control = undefined;
  assert.deepEqual(own.stoppedBy('sam', { paid: [PAID], monthlyUsd: 5 }), []);
});

// ── lead ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('isPersonalLead: the mark alone is not enough; false after the switch goes off, for install leads, isolated and linked agents', () => {
  assert.equal(own.isPersonalLead('sam_a'), true);
  assert.equal(own.isPersonalLead('sam_b'), false, 'no mark');
  assert.deepEqual(own.leadOf('sam'), { name: 'sam_a', display: 'sam_a' });
  const a = agents[0];
  a.lead = true; assert.equal(own.isPersonalLead('sam_a'), false, 'lead: true');
  a.lead = undefined; a.isolated = true; assert.equal(own.isPersonalLead('sam_a'), false, 'isolated');
  a.isolated = false; assert.equal(own.isPersonalLead('sam_a'), true);
  a.virtual = 'linked'; assert.equal(own.isPersonalLead('sam_a'), false, 'linked'); delete a.virtual;
  users.sam.control = { on: false }; // the switch goes off; the mark stays in the record
  assert.equal(a.personalLead, true);
  assert.equal(own.isPersonalLead('sam_a'), false);
  assert.equal(own.leadOf('sam'), null);
  users.sam.control = ctl(); users.sam.disabled = true;
  assert.equal(own.isPersonalLead('sam_a'), false, 'a disabled account');
  users.sam.disabled = false; accountsKnown = false;
  assert.equal(own.isPersonalLead('sam_a'), false, 'unreadable accounts');
  accountsKnown = true;
  assert.equal(own.isPersonalLead('nobody'), false); assert.equal(own.isPersonalLead(null), false);
  assert.equal(own.isPersonalLead({ name: 'x', personalLead: true }), false, 'no owner');
});
test('pickLead: the marked agent, else the _assistant primary, else a primary, else the first; never an isolated or install lead', () => {
  assert.equal(own.pickLead('sam'), 'sam_a');
  delete agents[0].personalLead; assert.equal(own.pickLead('sam'), 'sam_a', 'a primary');
  agents.push({ name: 'sam_assistant', owner: 'sam', category: 'primary' });
  assert.equal(own.pickLead('sam'), 'sam_assistant');
  agents.find((a) => a.name === 'sam_assistant').isolated = true;
  assert.equal(own.pickLead('sam'), 'sam_a');
  agents[0].lead = true; assert.equal(own.pickLead('sam'), 'sam_b');
  agents[1].isolated = true; assert.equal(own.pickLead('sam'), null);
  assert.equal(own.pickLead('nobody'), null);
});

test('actingFor: only the marked lead, only when the owner typed, never a helper', () => {
  turns.sam_a = { typedBy: 'sam', depth: 0, tainted: false };
  assert.deepEqual(own.actingFor('sam_a'), { ok: true, userId: 'sam', tainted: false });
  // tainted is passed on; anything but an explicit false counts as tainted
  turns.sam_a = { typedBy: 'sam', depth: 0, tainted: true }; assert.equal(own.actingFor('sam_a').tainted, true);
  turns.sam_a = { typedBy: 'sam', depth: 0 }; assert.equal(own.actingFor('sam_a').tainted, true);
  turns.sam_a = { typedBy: 'sam', tainted: false }; assert.deepEqual(own.actingFor('sam_a'), { ok: true, userId: 'sam', tainted: false });
  // someone else typed, or nobody (schedule, token, hand-off)
  for (const t of [{ typedBy: 'alex', depth: 0, tainted: false }, { typedBy: null, depth: 0, tainted: false }, { depth: 0, tainted: false }, { typedBy: 'owner', depth: 0 }, null]) {
    turns.sam_a = t; refused(own.actingFor('sam_a'), 403);
  }
  // a hand-off or consultation (depth > 0)
  for (const d of [1, 2, '1']) { turns.sam_a = { typedBy: 'sam', depth: d, tainted: false }; refused(own.actingFor('sam_a'), 403); }
  // not the lead
  turns.sam_b = { typedBy: 'sam', depth: 0, tainted: false }; refused(own.actingFor('sam_b'), 403);
  turns.alex_a = { typedBy: 'alex', depth: 0, tainted: false }; refused(own.actingFor('alex_a'), 403);
  turns.owner_a = { typedBy: 'owner', depth: 0, tainted: false }; refused(own.actingFor('owner_a'), 403);
  refused(own.actingFor('nobody'), 403); refused(own.actingFor(''), 403); refused(own.actingFor(null), 403);
  // a temporary helper of the lead
  workers.w1 = 'sam_a'; turns.w1 = { typedBy: 'sam', depth: 0, tainted: false }; refused(own.actingFor('w1'), 403);
  // a helper is refused even when its name is the lead's name (a worker record shadowing it)
  workers.sam_a = 'sam_b'; turns.sam_a = { typedBy: 'sam', depth: 0, tainted: false }; refused(own.actingFor('sam_a'), 403); delete workers.sam_a;
  // the install's lead, an isolated agent, a switch that went off
  turns.sam_a = { typedBy: 'sam', depth: 0, tainted: false }; allowed(own.actingFor('sam_a'));
  agents[0].lead = true; refused(own.actingFor('sam_a'), 403); agents[0].lead = undefined;
  agents[0].isolated = true; refused(own.actingFor('sam_a'), 403); agents[0].isolated = false;
  users.sam.control = { on: false }; refused(own.actingFor('sam_a'), 403); users.sam.control = ctl();
  allowed(own.actingFor('sam_a'));
  // a reader that throws: no
  own.setDeps({ turnOf: () => { throw new Error('x'); } }); refused(own.actingFor('sam_a'), 403);
});
test('actingFor: without a turn reader (the default) nobody may act', () => {
  own.setDeps({ turnOf: undefined });
  refused(own.actingFor('sam_a'), 403);
});

// ── names, view, hooks ───────────────────────────────────────────────────────────────────────────────────────────────
test('newAgentName: the sign-in name as prefix, a number when taken, never a word about it', () => {
  assert.equal(own.newAgentName('sam', 'Recipe Helper!'), 'sam_recipehelper');
  agents.push({ name: 'sam_recipehelper' });
  assert.equal(own.newAgentName('sam', 'Recipe Helper!'), 'sam_recipehelper2');
  agents.push({ name: 'sam_recipehelper2' });
  assert.equal(own.newAgentName('sam', 'Recipe Helper'), 'sam_recipehelper3');
  assert.equal(own.newAgentName('sam', ''), 'sam_helper');
  assert.equal(own.newAgentName('sam', '日本語'), 'sam_helper');
  assert.equal(own.newAgentName('sam', 'x'.repeat(50)), `sam_${'x'.repeat(20)}`);
  // someone else's agent with that name is taken as well
  agents.push({ name: 'sam_notes', owner: 'alex' });
  assert.equal(own.newAgentName('sam', 'notes'), 'sam_notes2');
  users.sam.login = '42@example.com';
  assert.equal(own.newAgentName('sam', 'a'), 'm42_a');
  users.sam.login = 'S.a-M@example.com';
  assert.equal(own.newAgentName('sam', 'qq'), 'sam_qq');
  assert.equal(own.newAgentName('nobody', 'a'), 'member_a');
  for (const n of [own.newAgentName('sam', 'a'), own.newAgentName('sam', '../../x'), own.newAgentName('sam', 'a b')]) assert.match(n, /^[a-z][a-z0-9_]*$/);
  assert.ok(!agents.some((a) => a.name === own.newAgentName('sam', 'recipehelper')));
});
test('viewFor: nothing without the switch; the person\'s own limits, lead and widest permissions with it', () => {
  assert.equal(own.viewFor('plain'), null); assert.equal(own.viewFor('owner'), null);
  users.sam.control = ctl({ paid: [PAID], monthlyUsd: 10 }); spent = () => 2.5;
  const v = own.viewFor('sam', [PLAN, PAID, PAID2]);
  assert.equal(v.on, true); assert.equal(v.lead, 'sam_a'); assert.equal(v.monthlyUsd, 10); assert.equal(v.spentUsd, 2.5);
  assert.deepEqual(v.widest, { web: 'allow', read_outside: 'deny', write_outside: 'deny', send: 'deny' });
  assert.deepEqual(v.models.map((m) => m.id), [PLAN, PAID]);
  spent = () => { throw new Error('x'); }; assert.equal(own.viewFor('sam').spentUsd, null);
  assert.ok(!('models' in own.viewFor('sam')));
  assert.ok(!JSON.stringify(v).includes('alex'), 'nothing of another person');
});
test('onSwitch: a failing hook never throws out of switched()', async () => {
  const seen = [];
  own.onSwitch((i) => seen.push(i));
  own.onSwitch(() => { throw new Error('bad hook'); });
  own.onSwitch(() => Promise.reject(new Error('bad async hook')));
  own.onSwitch('not a function');
  const log = console.error; console.error = () => {};
  try { own.switched({ userId: 'sam', on: true, leadAgent: 'sam_a' }); await new Promise((r) => setImmediate(r)); } finally { console.error = log; }
  assert.deepEqual(seen.at(-1), { userId: 'sam', on: true, leadAgent: 'sam_a' });
});
test('tool classes: the personal lead\'s tools never need an admin right; create_agent still does', () => {
  const { classifyTool } = require(path.join(inst.lib, 'tool-policy'));
  const cls = (t) => classifyTool({ tool: t, input: {}, agentName: 'sam_a' }).cls;
  for (const t of ['my_agents', 'my_agent_files']) assert.equal(cls(t), 'read', t);
  for (const t of ['create_my_agent', 'change_my_agent', 'delete_my_agent', 'my_team']) assert.equal(cls(t), 'write_inside', t);
  assert.equal(cls('create_agent'), 'admin');
});
test('holdForCall (lib/sdk-chat): the answer is cut to what the money left covers, and too little left makes the check refuse', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  const at = src.indexOf('  const heldKey = {};'); const code = src.slice(at, src.indexOf('  };\n', at) + 5);
  const price = (m, i, o) => (i * 2 + o * 10) / 1e6;   // $2 and $10 per million
  const run = ({ left, model = PAID, max = 8000, text = 'x'.repeat(1990), usage = {} }) => {
    const held = []; const turnUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, costSeen: false, lastFactor: 1, ...usage };
    const ledger = { estimateCost: price, hold: (k, a, usd) => held.push(usd) };
    const f = new Function('require', 'turnUsage', 'ledger', 'model', 'agentName', 'options', `${code}; return holdForCall;`)(() => ({ payOf: own.payOf, moneyLeft: () => left }), turnUsage, ledger, model, 'sam_a', {});
    return { out: f(max, [text]), held: held.at(-1) };
  };
  assert.deepEqual(run({ left: null }), { out: 8000, held: undefined }, 'no such limit: unchanged');
  assert.deepEqual(run({ left: 1, model: LOCAL }), { out: 8000, held: undefined }, 'a model on this computer: unchanged');
  const roomy = run({ left: 5 }); assert.equal(roomy.out, 8000); assert.ok(roomy.held <= 5 && roomy.held >= price('', 1000, 8000));
  const tight = run({ left: 0.05 }); assert.ok(tight.out < 8000 && tight.out >= 1000); assert.ok(tight.held <= 0.05 + 1e-9 && price('', 1000, tight.out) <= 0.05);
  const picture = run({ left: 5, text: { image_url: { url: 'data:image/png;base64,' + 'A'.repeat(3e6) } } }); assert.equal(picture.out, 8000, 'a big picture is not counted as text');
  assert.ok(run({ left: 5, text: '\u6f22'.repeat(10000) }).held >= price('', 15000, 8000), 'Chinese text: at least one token per character');
  const photo = { image_url: { url: 'data:image/jpeg;base64,' + 'A'.repeat(6e6) } };
  const snap = run({ left: 0.05, text: photo }); assert.ok(snap.out >= 1000 && snap.held <= 0.05 + 1e-9, 'a photo of several MB with little money left still goes through');
  assert.ok(run({ left: 0.05, text: 'y'.repeat(200000) }).held > 0.05, 'a very long text with the same money left is refused');
  assert.ok(run({ left: 0.005 }).held > 0.005, 'not even a short answer fits: held above what is left, so the check refuses');
  assert.ok(run({ left: 0.05, usage: { seen: true, input: 20000, output: 2000 } }).held > 0.05, 'what this turn has cost so far counts');
});
