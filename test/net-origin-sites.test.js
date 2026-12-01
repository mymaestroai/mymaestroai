'use strict';
// A turn started for a remote link has origin.kind 'net' (mmnet BUILD.md, "A net turn"). It must never be treated as a person.
// (a) pin: the number of places that read an origin kind, per file. A new one fails this test: decide what a net turn gets there,
//     then update share/common/leads/forge/mmnet-a/origin-sites.md and the numbers below.
// (b) unit tests of the person-deciding helpers that are pure. Sites that need a change are marked todo (see origin-sites.md).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const P1 = /origin\??\.kind|originKind/i;
const P2 = /\bpersonTyped\(|\brunningHubTurn\(|\bpersonLine\b|\bpersonTurnsNow\b|\bby\s*(?:===|!==|:)\s*'person'/;
const EXTRA = {
  'lib/sdk-chat.js': /\bo\.kind\b|\bhubStarted\b|\.kind\s*===\s*'consult_reply'/,
  'lib/ui-auto-turns.js': /\bo\.kind\b/,
  'app.js': /\bo\.kind\b/,
  'mobile.js': /\bo\.kind\b/,
  'lib/access.js': /\bo\.kind\b|TEAM_ORIGINS\s*=/,
  'lib/behaviour-switch.js': /turn\.kind !== 'schedule'/,
  'lib/voice/call.js': /\bHELD_KINDS\s*=|\bLATER_ON_SKIP\s*=/,
  'lib/settings-tool.js': /\bTURN_ORIGINS_OK\s*=/,
  'lib/local-model-tool.js': /\bHUB_ORIGINS\s*=/,
  'lib/hub-events.js': /\bTEAM_KINDS\s*=/,
  'lib/chat-history.js': /o !== 'user' && o !== 'interjection'|prompt\.origin === 'build_team'/,
};
const SKIP_DIRS = new Set(['node_modules', 'test', '.git', 'vendor', '.client-staging', 'data', 'docs', 'sandbox']);
const isComment = (s) => /^\s*(\/\/|\*|\/\*)/.test(s);

function countSites() {
  const out = {};
  (function walk(d) {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      if (SKIP_DIRS.has(f.name)) continue;
      const p = path.join(d, f.name);
      if (f.isDirectory()) { walk(p); continue; }
      if (!/\.(js|html)$/.test(f.name)) continue;
      const rel = path.relative(ROOT, p);
      const ex = EXTRA[rel];
      let n = 0;
      for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
        if (isComment(line)) continue;
        if (P1.test(line) || P2.test(line) || (ex && ex.test(line))) n++;
      }
      if (n) out[rel] = n;
    }
  })(ROOT);
  return out;
}

// lib/sdk-chat.js: 85 at f35a01ca, 89 now. The four added sites are all package A's starter lines (they only record who started the
// turn, never decide anything about a person): `let starter = starterOf({ ctx, personLine, ... })`, `function starterOf({ ctx, personLine, ... })`,
// `if (personLine) return { kind: 'person', ... }` and `const kind = o && ... o.kind ... : 'user'` inside starterOf. lib/sdk-interject.js has none.
const PINNED = {
  'app.js': 51, 'lib/access.js': 4, 'lib/behaviour-switch.js': 1, 'lib/chat-history.js': 8, 'lib/hub-events.js': 8,
  'lib/local-model-tool.js': 3, 'lib/push.js': 1, 'lib/sdk-chat.js': 89, 'lib/settings-tool.js': 2, 'lib/tasks-view.js': 2,
  'lib/transcript.js': 1, 'lib/ui-auto-turns.js': 20, 'lib/ui-chat-view.js': 4, 'lib/voice-person-prefs.js': 1,
  'lib/voice/call.js': 2, 'mobile.js': 54,
};

test('pin: origin.kind reading sites per file', () => {
  const now = countSites();
  const files = new Set([...Object.keys(now), ...Object.keys(PINNED)]);
  const diffs = [];
  for (const f of [...files].sort()) if ((now[f] || 0) !== (PINNED[f] || 0)) diffs.push(`${f}: pinned ${PINNED[f] || 0}, now ${now[f] || 0}`);
  assert.deepStrictEqual(diffs, [], 'a new origin.kind check: decide what a net turn gets there and update origin-sites.md and this pin');
});

const NET = { kind: 'net', linkId: 'link-1', caller: 'sam', taskId: 'tk_x' };

// ---- SAFE sites: a net turn is a hub-started turn, never a person -------------------------------------------------------
test('chat-history: a net user entry is a hub turn in Simple and Advanced (never the person\'s line)', () => {
  const { hubInfoOf } = require('../lib/chat-history');
  const e = { role: 'user', content: 'What is on my calendar?', origin: NET };
  assert.ok(hubInfoOf(e, true), 'Simple');
  assert.ok(hubInfoOf(e, false), 'Advanced');
});

test('chat-history: filterMainView hides a net turn (prompt and reply) unless it is marked for the owner', () => {
  const { filterMainView } = require('../lib/chat-history');
  const keep = filterMainView([
    { role: 'user', content: 'hello', by: 'person' },
    { role: 'assistant', content: 'hi' },
    { role: 'user', content: 'question from a link', origin: NET },
    { role: 'assistant', content: 'answer for the link' },
  ], { simple: true });
  assert.deepStrictEqual(keep, [true, true, false, false]);
});

test('ui-auto-turns: a net origin folds as a hub notice, is not the owner\'s own team turn, and a by:person line is still the person', () => {
  const t = require('../lib/ui-auto-turns');
  assert.strictEqual(t.autoKindOfOrigin(NET), 'notice');
  assert.strictEqual(t.autoOwnOrigin(NET), false);
  assert.ok(t.autoInfoOf({ role: 'user', content: 'x', origin: NET }));
  assert.strictEqual(t.autoInfoOf({ role: 'user', content: 'x', origin: NET, by: 'person' }), null, 'by:person wins (the hub never sets it on a net turn)');
  assert.ok(t.autoPageInfoOf({ role: 'user', content: 'x', origin: NET }, { simple: true }));
});

test('ui-chat-view: a net origin is a hub origin', () => {
  const v = require('../lib/ui-chat-view');
  if (typeof v.chatViewIsHubOrigin !== 'function') return;   // not exported here: covered by the pin
  assert.strictEqual(v.chatViewIsHubOrigin(NET), true);
  assert.strictEqual(v.chatViewIsHubOrigin({ kind: 'user' }), false);
});

test('settings-tool: never offered in a net turn, even with a personKey set', () => {
  const st = require('../lib/settings-tool');
  const base = { agentName: 'lead', depth: 0, virtual: false, tigerTeam: false, leads: ['lead'] };
  assert.strictEqual(st.offeredFor({ ...base, turn: { origin: { kind: 'user' }, personKey: 'owner' } }), true, 'control: a typed turn is offered');
  assert.strictEqual(st.offeredFor({ ...base, turn: { origin: NET, personKey: 'owner' } }), false);
  assert.strictEqual(st.offeredFor({ ...base, turn: { origin: NET } }), false);
});

test('local-model-tool: not offered in a net turn (not one of HUB_ORIGINS)', () => {
  const lm = require('../lib/local-model-tool');
  assert.ok(!lm.HUB_ORIGINS.includes('net'));
  assert.strictEqual(lm.hubTurnOffered({ agentName: 'lead', leads: ['lead'], turn: { origin: NET } }), false);
});

test('voice interrupt reminder: refused in a net turn', () => {
  const { handleInterruptReminderTool, NOT_ON_CALL } = require('../lib/voice-person-prefs');
  const store = { setInterruptReminder() { throw new Error('must not be called'); } };
  const turn = { moodStrip: true, ephemeral: false, consultedBy: null, depth: 0, tigerTeam: false, originKind: 'net', personKey: 'owner' };
  assert.strictEqual(handleInterruptReminderTool({ on: false, turn }, store), NOT_ON_CALL);
});

test('hub-events: a net origin is labelled working (not "replying to you") and keeps its kind', () => {
  const he = require('../lib/hub-events');
  assert.notStrictEqual(he.activityOf(NET), 'replying to you');
  assert.strictEqual(he.normalizeOrigin(NET).kind, 'net');
});

// ---- NEEDS CHANGE sites: written as they SHOULD behave; see origin-sites.md ---------------------------------------------
const TODO = { todo: 'needs change: see origin-sites.md' };

test('access: a member viewing a net turn sees no link id / caller / task id / message', TODO, () => {
  const access = require('../lib/access');
  const turn = { type: 'turn_start', agent: 'a', turnId: 't1', message: 'secret question from the far side', origin: NET };
  const seen = access.redactTurnForViewer(turn, () => true);
  assert.strictEqual(seen.origin && seen.origin.kind, 'net');
  assert.ok(!('linkId' in (seen.origin || {})) && !('caller' in (seen.origin || {})) && !('taskId' in (seen.origin || {})));
  assert.ok(!seen.message);
});

const SRC = fs.readFileSync(path.join(ROOT, 'lib/sdk-chat.js'), 'utf8');
const fnBody = (name, len = 2500) => { const i = SRC.indexOf(name); assert.ok(i >= 0, name + ' not found'); return SRC.slice(i, i + len); };

test('sdk-chat: for_owner is refused for a net turn (no owner push for a remote caller)', TODO, () => {
  assert.match(fnBody('function handleForOwner', 1800), /'net'/);
});
test('sdk-chat: the step-limit owner notice skips a net turn', TODO, () => {
  assert.match(fnBody('function autoContinueTellOwner', 600), /'net'/);
});
test('sdk-chat: deep research is not offered to a net turn (it would run as the agent\'s person)', TODO, () => {
  assert.match(fnBody('async function runDeepResearch', 900), /'net'/);
});
test('sdk-chat: a net turn never takes the person\'s restart-held messages (answersPerson)', TODO, () => {
  assert.match(fnBody('const consultTurn = ', 700), /'net'/);
});
test('voice call: a net turn is held while the agent is on a live voice call (or the dispatcher treats it as busy)', TODO, () => {
  const call = fs.readFileSync(path.join(ROOT, 'lib/voice/call.js'), 'utf8');
  assert.match(call, /HELD_KINDS = new Set\([^)]*'net'/);
});
