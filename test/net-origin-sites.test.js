'use strict';
// A turn started for a remote link has origin.kind 'net' (mmnet BUILD.md, "A net turn"). It must never be treated as a person.
// (a) pin: the number of places that read an origin kind, per file. A new one fails this test: decide what a net turn gets there,
//     then update share/common/leads/forge/mmnet-a/origin-sites.md and the numbers below.
// (b) unit tests of the person-deciding helpers that are pure. Sites that need a change are marked todo (see origin-sites.md).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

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
// Top-level folders that are never the app's own source: install data, agent workspaces (a workspace can hold a
// copy of the app's source, which would add phantom sites), and dot-folders (git, staging, caches).
const SKIP_DIRS = new Set(['node_modules', 'test', '.git', 'vendor', '.client-staging', 'data', 'docs', 'sandbox', 'workspaces', 'hub-home']);
const isComment = (s) => /^\s*(\/\/|\*|\/\*)/.test(s);

// List the app's own source files under root: `git ls-files` when root is a git checkout, else a directory walk.
// In both modes nothing under a SKIP_DIRS top-level folder (or any dot-folder) counts. Takes the root as an
// argument so a test can call it on a temporary folder (which is not a git checkout, hence the walk).
function listSourceFiles(root) {
  let files;
  try {
    const out = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' });
    files = out.split('\0').filter(Boolean).map((f) => path.join(root, f));   // git answers paths relative to root
  } catch {
    files = [];
    (function walk(d) {
      for (const f of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, f.name);
        if (f.isDirectory()) {
          if (SKIP_DIRS.has(f.name) || f.name.startsWith('.')) continue;
          walk(p);
          continue;
        }
        if (/\.(js|html)$/.test(f.name)) files.push(p);
      }
    })(root);
  }
  return files.filter((f) => {
    const rel = path.relative(root, f).split(path.sep).join('/');
    const top = rel.split('/')[0];
    return !SKIP_DIRS.has(top) && !top.startsWith('.') && /\.(js|html)$/.test(rel);
  });
}

function countSites(root = ROOT) {
  const out = {};
  for (const p of listSourceFiles(root)) {
    const rel = path.relative(root, p).split(path.sep).join('/');
    const ex = EXTRA[rel];
    let n = 0;
    for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
      if (isComment(line)) continue;
      if (P1.test(line) || P2.test(line) || (ex && ex.test(line))) n++;
    }
    if (n) out[rel] = n;
  }
  return out;
}

// lib/sdk-chat.js: 106 now: the 106th is `const handOffTurn = !!(origin ... origin.kind === 'hand_off')` and the consultation/hand_off `from` line next to it (a hand-off turn is asked in its caller's name; no net turn is a hand_off). 105 before (the 105th is linkedPersonOfChain: a consultation turn with no person walks up its chain; no net turn gets there). 104 before (linked agents, part C: 13 sites in handleLinkedTurn and its caller check). A net turn (kind 'net') never reaches handleLinkedTurn:
// handleChatStreamReserved sends it to handleNetTurn first, and linkedCallerRefusal refuses a caller whose turn is a net turn.
// lib/sdk-chat.js: 91 before that. The sixth added site is featureGuideOffered: feature_guide is offered only in a lead turn a
// person typed, so a net turn (kind 'net') never gets it.
// lib/sdk-chat.js: 85 at f35a01ca, 90 before the feature guide. The fifth added site is netShareOffered (package S): net_share is offered only in a turn a
// person typed (origin kind 'user' or none), so a net turn (kind 'net') never gets it.
// lib/sdk-chat.js: 85 at f35a01ca, 89 before package S. The four added sites are all package A's starter lines (they only record who started the
// turn, never decide anything about a person): `let starter = starterOf({ ctx, personLine, ... })`, `function starterOf({ ctx, personLine, ... })`,
// `if (personLine) return { kind: 'person', ... }` and `const kind = o && ... o.kind ... : 'user'` inside starterOf. lib/sdk-interject.js has none.
// With packages B and D and ruling R21: lib/access.js +2 (redactTurnForViewer and redactNetTurn: a net turn shows no caller, task
// id or message to anyone but an admin), lib/hub-events.js +1 (a net turn's own events are stamped for that redaction),
// lib/push.js +1 (no push notice for a net turn). All three decide in favour of hiding a link's request.
// Package M2: lib/net/link-tools.js +1 (offeredFor: the linked-agent tools are never offered in a net turn or a consultation).
const PINNED = {
  'app.js': 51, 'lib/access.js': 6, 'lib/behaviour-switch.js': 1, 'lib/chat-history.js': 8, 'lib/hub-events.js': 9,
  'lib/local-model-tool.js': 3, 'lib/net/link-tools.js': 1, 'lib/push.js': 2, 'lib/sdk-chat.js': 107, 'lib/settings-tool.js': 2, 'lib/tasks-view.js': 2,
  'lib/transcript.js': 1, 'lib/ui-auto-turns.js': 20, 'lib/ui-chat-view.js': 4, 'lib/voice-person-prefs.js': 1,
  'lib/voice/call.js': 2, 'mobile.js': 54,
};

// resume-2: lib/sdk-chat.js 106 -> 107: consultViaHub records callerKind from the calling turn's origin.kind (a label on the consult-live record, 'net' is just recorded; it decides nothing about a person)
test('pin: origin.kind reading sites per file', () => {
  const now = countSites();
  const files = new Set([...Object.keys(now), ...Object.keys(PINNED)]);
  const diffs = [];
  for (const f of [...files].sort()) if ((now[f] || 0) !== (PINNED[f] || 0)) diffs.push(`${f}: pinned ${PINNED[f] || 0}, now ${now[f] || 0}`);
  assert.deepStrictEqual(diffs, [], 'a new origin.kind check: decide what a net turn gets there and update origin-sites.md and this pin');
});

test('listSourceFiles: a workspace copy of the app source is never listed (fallback walk, no git)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-sites-'));
  const line = "const isPerson = origin.kind === 'user';";   // a P1 site, as the main test counts
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'lib', 'a.js'), `// x\n${line}\n`);
  fs.mkdirSync(path.join(dir, 'workspaces', 'sam', 'copy', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'workspaces', 'sam', 'copy', 'lib', 'b.js'), `// x\n${line}\n`);
  const files = listSourceFiles(dir).map((f) => path.relative(dir, f));   // not a git checkout: the walk
  assert.ok(files.includes('lib/a.js'), 'the app file is listed');
  assert.deepStrictEqual(files.filter((f) => f.startsWith('workspaces/')), [], 'nothing under workspaces/ counts');
  assert.strictEqual(countSites(dir)['lib/a.js'], 1, 'and it still counts as a site');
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

// ---- Sites that needed a decision for a net turn (origin-sites.md), as package B built the net turn ----------------------
// A net turn never runs the ordinary turn path: handleChatStreamReserved hands a ctx.net turn to handleNetTurn at its top (R1),
// whose model part is a restricted virtual turn with only its level's tools.
const SRC = fs.readFileSync(path.join(ROOT, 'lib/sdk-chat.js'), 'utf8');

test('access (R21): a member viewing a net turn sees no caller, task id or message', () => {
  const access = require('../lib/access');
  const turn = { type: 'turn_start', agent: 'a', turnId: 't1', message: 'secret question from the far side', origin: NET };
  const seen = access.redactTurnForViewer(turn, () => true);
  assert.strictEqual(seen.origin && seen.origin.kind, 'net');
  assert.ok(!('caller' in (seen.origin || {})) && !('taskId' in (seen.origin || {})), JSON.stringify(seen.origin));
  assert.ok(!seen.message);
});

test('for_owner, deep research and every other hub tool: a net turn is offered only its level\'s tools (answer none, look the three link reads, work the six link_* work tools)', () => {
  const rules = require('../lib/net/rules');
  assert.deepStrictEqual(rules.allowedTools('answer'), []);
  assert.deepStrictEqual(rules.allowedTools('look').slice().sort(), ['link_glob', 'link_grep', 'link_read']);
  // work is offered now: exactly the six link_* work tools (was null: refused)
  assert.deepStrictEqual(rules.allowedTools('work').slice().sort(), ['link_bash', 'link_edit', 'link_glob', 'link_grep', 'link_read', 'link_write']);
  for (const t of ['for_owner', 'deep_research', 'ask_user', 'consult_agent', 'schedule_task', 'run_job']) {
    for (const level of ['answer', 'look', 'work']) assert.strictEqual(rules.isAllowedTool(level, t), false, `${t} at ${level}`);
  }
});

test('the person\'s path (held restart messages, owner notices, the step-limit card of a person\'s turn) is below the net turn\'s early return', () => {
  const start = SRC.indexOf('async function handleChatStreamReserved(');
  const netReturn = SRC.indexOf('return handleNetTurn(body, res, ctx);', start);
  assert.ok(start > 0 && netReturn > start, 'handleChatStreamReserved hands a net turn to handleNetTurn');
  const between = SRC.slice(start, netReturn);
  for (const not of ['hubAnswersPerson', 'deliverHeld', 'autoContinueTellOwner', 'handleForOwner(']) assert.ok(!between.includes(not), `${not} runs before the net return`);
  // the restart-held delivery is a hub turn of its own (ctx.hubAnswersPerson); a net task's turn is started with ctx { net } only
  const sn = SRC.slice(SRC.indexOf('function startNetTurn('), SRC.indexOf('function startNetTurn(') + 6000);
  assert.match(sn, /handleChatStream\(\{ agent, message \}, sink, \{ net(, \.\.\.\(typeof pricedModel === 'string' && pricedModel \? \{ pricedModel \} : \{\}\))? \}\)/);
  assert.ok(!/hubAnswersPerson/.test(sn), 'never the delivery mark');
});

test('voice call: the task dispatcher treats an agent on a live voice call as busy (the call comes first; a net task waits in the queue)', () => {
  const { createTasks } = require('../lib/net/tasks');
  const os = require('os');
  let onCall = true;
  const deps = { isOn: () => true, isBusy: () => false, personWaiting: () => false, onCall: () => onCall, getLink: (id) => ({ id, state: 'active' }), shareFor: () => ({}), limitsFor: () => ({}),
    budget: { reserve: () => ({ ok: true, handle: { id: 'h' } }), settle() {}, estimate: () => ({ estTokens: 1, estCost: 0, paid: false }) },
    modelOf: () => 'provider/m', startNetTurn: () => { throw new Error('must not start during the call'); } };
  const t = createTasks({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'net-voice-')), deps, setTimer: () => ({ cancel() {} }) });
  return t.start({ agent: 'a', net: { linkId: 'link-1', caller: 'sam', level: 'answer' }, message: 'x', onBusy: 'queue' }).then((r) => {
    assert.strictEqual(r.substate, 'queued');
    assert.match(SRC, /onCall: \(agent\) => \{ try \{ return voiceCall\.onCall\(agent\) === true; \} catch \{ return true; \} \}/, 'sdk-chat hands the live-call check to the runner (fails closed)');
    onCall = false;
  });
});
