'use strict';
// Automatic continuation at the step limit, through the real turn path (sdkChat.handleChatStream -> streamViaSdk) with a
// stand-in Claude client. The client reports error_max_turns and then exits with code 1, as the real one does; the hub
// must start the next leg itself (same session resumed, prompt 'continue...', same stream, same turn).
// Nothing real is touched: lib/ is a throwaway install.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('auto-continue-turn-iso-');
const L = (p) => require(path.join(ISO.lib, p));
L('model-discovery').runDiscovery = async () => ({});

// ── the stand-in client ─────────────────────────────────────────────────────────────────────────────
let script = [];          // per call: 'limit' | 'success'
let calls = [];           // { n, options, promptText, promptIter, extra }
let hooks = {};           // n -> async (call) => void, run inside the call after the first prompt item is read
function textOf(item) {
  const m = item && item.value !== undefined ? item.value : item;
  if (typeof m === 'string') return m;
  const c = m && m.message ? m.message.content : (m && m.content !== undefined ? m.content : m);
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (typeof b === 'string' ? b : b && b.text) || '').join('');
  return '';
}
const loader = L('sdk-loader');
loader.loadSdk = async () => ({
  query: ({ prompt, options }) => {
    const n = calls.length + 1;
    const call = { n, options, promptText: '', promptIter: null };
    calls.push(call);
    return (async function* () {
      if (prompt && typeof prompt[Symbol.asyncIterator] === 'function') {
        call.promptIter = prompt[Symbol.asyncIterator]();
        call.promptText = textOf(await call.promptIter.next());
      } else call.promptText = textOf(prompt);
      yield { type: 'system', subtype: 'init', session_id: 's1' };
      yield { type: 'stream_event', session_id: 's1', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `leg ${n} text. ` } } };
      yield { type: 'assistant', session_id: 's1', message: { role: 'assistant', content: [{ type: 'text', text: `leg ${n} text. ` }] } };
      if (hooks[n]) await hooks[n](call);
      const step = script[n - 1] || 'success';
      if (step === 'limit') {
        yield { type: 'result', subtype: 'error_max_turns', is_error: true, session_id: 's1', usage: {} };
        throw new Error('Claude Code process exited with code 1');
      }
      yield { type: 'result', subtype: 'success', result: 'done', session_id: 's1', usage: {} };
    })();
  },
  tool: (name, desc, schema, fn) => ({ name, fn }),
  createSdkMcpServer: (o) => ({ type: 'sdk', name: o.name, instance: {}, toolNames: (o.tools || []).map((t) => t.name) }),
});

process.env.HOME = ISO.home;   // read when sdk-chat loads (SDK_SESSION_DIR)
const sdkChat = L('sdk-chat');
const hubEvents = L('hub-events');
const settings = L('settings');

// The hub resumes a session only when its file exists under <HOME>/.claude/projects/<mangled install path>/<id>.jsonl, so the
// stand-in client's session s1 gets one (HOME is the throwaway install's own home folder, so the real one is never touched).
{
  const dir = path.join(ISO.home, '.claude/projects', '-' + path.resolve(ISO.lib, '..').replace(/\//g, '-').replace(/^-/, '').replace(/\./g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 's1.jsonl'), '{}\n');
}

// autoContinueLimit: auto-continue.js reads require('./settings').getSetting('autoContinueLimit') on every turn.
let limitSetting;   // undefined = the default (10)
const realGetSetting = settings.getSetting;
settings.getSetting = function (key, dflt) { return key === 'autoContinueLimit' ? limitSetting : realGetSetting.call(this, key, dflt); };

const A = 'zz_ac_agent';
fs.mkdirSync(path.join(ISO.data, 'conversations'), { recursive: true });
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: A, displayName: A, model: 'claude-sdk/claude-sonnet-5-5', sandbox: 'off', tools: 'hub' },
]));

function browserRes() {
  return {
    writableEnded: false, destroyed: false, written: [], ended: 0,
    on() {}, once() {}, setHeader() {}, flushHeaders() {}, writeHead() {},
    write(s) { this.written.push(s); return true; },
    end() { this.ended += 1; this.writableEnded = true; },
  };
}
function parse(res) {
  const chunks = [], raw = [];
  for (const w of res.written) for (const line of String(w).split('\n')) {
    if (!line.startsWith('data: ')) continue;
    const j = line.slice(6).trim(); raw.push(j);
    if (j === '[DONE]') continue;
    try { chunks.push(JSON.parse(j)); } catch { /* not json */ }
  }
  return {
    text: chunks.map((c) => (c.choices && c.choices[0] && c.choices[0].delta && c.choices[0].delta.content) || '').join(''),
    events: chunks.map((c) => c.gateway).filter(Boolean),
    done: raw.filter((j) => j === '[DONE]').length,
  };
}
async function run(steps, { limit, body, ctx, via } = {}) {
  script = steps; calls = []; hooks = hooks || {}; limitSetting = limit;
  const res = browserRes();
  if (via) await via(res);
  else await sdkChat.handleChatStream({ agent: A, message: 'please work', ...(body || {}) }, res, ctx || { person: true, userId: 'owner' });
  return { res, ...parse(res) };
}
function saved() {   // the agent's chat file: one JSON line per message, metadata keys beside role / content
  const f = path.join(ISO.data, 'conversations', `${A}.jsonl`);
  let t = ''; try { t = fs.readFileSync(f, 'utf8'); } catch { return []; }
  return t.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
const lastAssistant = () => saved().filter((e) => e.role === 'assistant').pop();
const types = (events) => events.map((e) => e.type);

test.beforeEach(() => { hooks = {}; });

test('1. typed turn, one join: 2 calls, resumed, "continue", quiet line, no warning, one DONE and one end()', async () => {
  const r = await run(['limit', 'success']);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[1].options.resume, 's1');
  // The hub puts its time / context header before the message; the message itself is the "continue" line.
  assert.match(calls[1].promptText, /(^|\n)continue\n\n\(Your Maestro: your previous reply reached the 200-step limit[^\n]*\)$/, "leg 2 prompt ends with the continue message");
  assert.doesNotMatch(calls[1].promptText, /please work/, "leg 2 does not repeat the first message");
  assert.match(calls[0].promptText, /please work$/);
  assert.match(r.text, /Still working: picked up again after 200 steps/);
  assert.doesNotMatch(r.text, /⚠/);
  assert.doesNotMatch(r.text, /send "continue"/);
  assert.ok(!types(r.events).includes('turn_error'), `events: ${types(r.events)}`);
  assert.ok(!types(r.events).includes('session_interrupted'));
  assert.ok(!types(r.events).includes('auto_continue_stopped'));
  assert.strictEqual(r.done, 1, 'one [DONE]');
  assert.strictEqual(r.res.ended, 1, 'one end()');
  for (const k of ['allowedTools', 'disallowedTools', 'model', 'cwd']) assert.deepStrictEqual(calls[1].options[k], calls[0].options[k], `${k} unchanged in leg 2`);
  assert.deepStrictEqual(Object.keys(calls[1].options.env || {}).sort(), Object.keys(calls[0].options.env || {}).sort());
  assert.match(r.text, /leg 1 text[\s\S]*Still working[\s\S]*leg 2 text/, 'order: leg 1, the line, leg 2');
});

test('2. two joins: 3 calls, "after 200 steps" then "after 400 steps"', async () => {
  const r = await run(['limit', 'limit', 'success']);
  assert.strictEqual(calls.length, 3);
  assert.match(r.text, /after 200 steps/);
  assert.match(r.text, /after 400 steps/);
  assert.ok(r.text.indexOf('after 200 steps') < r.text.indexOf('after 400 steps'));
  assert.strictEqual(r.done, 1);
  assert.strictEqual(r.res.ended, 1);
  assert.doesNotMatch(r.text, /⚠/);
});

test('3. guard: limit 2, always at the limit -> 3 calls, stopped words, event count 2, saved with autoContinueStopped 2', async () => {
  const r = await run(['limit', 'limit', 'limit', 'limit'], { limit: 2 });
  assert.strictEqual(calls.length, 3);
  assert.match(r.text, /Stopped after 2 automatic continuations/);
  const ev = r.events.filter((e) => e.type === 'auto_continue_stopped');
  assert.strictEqual(ev.length, 1);
  assert.strictEqual(ev[0].count, 2);
  assert.ok(!types(r.events).includes('turn_error'));
  assert.ok(!types(r.events).includes('session_interrupted'));
  assert.strictEqual(r.done, 1);
  assert.strictEqual(r.res.ended, 1);
  const a = lastAssistant();
  assert.ok(a, 'a reply was saved');
  assert.strictEqual(a.autoContinueStopped, 2, `saved entry: ${JSON.stringify(a).slice(0, 400)}`);
  assert.match(a.content, /Stopped after 2 automatic continuations/);
});

test('4. off: limit 0 -> 1 call, "press Continue to carry on", event count 0, no warning sign', async () => {
  const r = await run(['limit', 'success'], { limit: 0 });
  assert.strictEqual(calls.length, 1);
  assert.match(r.text, /press Continue to carry on/);
  assert.match(r.text, /Stopped at the step limit/);
  assert.doesNotMatch(r.text, /⚠/);
  const ev = r.events.filter((e) => e.type === 'auto_continue_stopped');
  assert.strictEqual(ev.length, 1);
  assert.strictEqual(ev[0].count, 0);
  assert.ok(!types(r.events).includes('turn_error'));
  assert.ok(!types(r.events).includes('session_interrupted'));
  assert.strictEqual(r.done, 1);
  assert.strictEqual(r.res.ended, 1);
  assert.strictEqual(lastAssistant().autoContinueStopped, 0);
});

test('5. Stop during the first leg: no second call, the stream still ends once', async () => {
  hooks[1] = async () => { assert.strictEqual(sdkChat.stopAgentTurn(A).ok, true); };
  const r = await run(['limit', 'success']);
  assert.strictEqual(calls.length, 1, 'no leg after Stop');
  assert.strictEqual(r.done, 1, 'one [DONE]');
  assert.strictEqual(r.res.ended, 1, 'one end()');
  assert.doesNotMatch(r.text, /Still working/);
});

test('6. one turn across the join: same turnId, active in both legs, origin unchanged', async () => {
  const seen = [];
  hooks[1] = async () => { seen.push(hubEvents.events.turnFor(A)); };
  hooks[2] = async () => { seen.push(hubEvents.events.turnFor(A)); };
  const r = await run(['limit', 'success']);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(seen.length, 2);
  assert.ok(seen[0] && seen[1], 'a turn is shown in both legs');
  assert.ok(seen[0].turnId);
  assert.strictEqual(seen[1].turnId, seen[0].turnId, 'same turnId');
  assert.strictEqual(seen[0].active, true);
  assert.strictEqual(seen[1].active, true, 'still active in leg 2');
  assert.deepStrictEqual(seen[1].origin, seen[0].origin);
  assert.strictEqual(r.done, 1);
});

test('7. hand-off origin: leg 2 still runs as the same hand-off step', async () => {
  const origin = { kind: 'hand_off', from: 'zz_ac_lead', handOff: 'ho-0a1b2c3d', label: 'Hand-off: a job' };
  const seen = [];
  hooks[1] = async () => { seen.push(hubEvents.events.turnFor(A)); };
  hooks[2] = async () => { seen.push(hubEvents.events.turnFor(A)); };
  script = ['limit', 'success']; calls = []; limitSetting = undefined;
  const r = await sdkChat.startHubTurn(A, 'do the job', { origin, body: { consultation_depth: 1 } });
  const out = await r.done;
  assert.strictEqual(calls.length, 2);
  assert.match(out, /Still working: picked up again after 200 steps/);
  assert.strictEqual(seen.length, 2);
  for (const t of seen) {
    assert.ok(t, 'turn present');
    assert.strictEqual(t.origin.kind, 'hand_off');
    assert.strictEqual(t.origin.handOff, 'ho-0a1b2c3d');
  }
  assert.strictEqual(seen[1].turnId, seen[0].turnId);
  assert.doesNotMatch(out, /⚠/);
});

test('8. an interjection queued during the leg is not lost (delivered in leg 1\'s prompt stream or leg 2\'s first prompt)', async () => {
  let queued = null;
  hooks[1] = async () => {
    queued = sdkChat.handleInterjection({ agent: A, message: 'note from sam' }, { person: true, userId: 'owner' });
  };
  const r = await run(['limit', 'success']);
  assert.ok(queued && queued.success, `interjection accepted: ${JSON.stringify(queued)}`);
  assert.strictEqual(calls.length, 2);
  // The interjection stream may have been read further by the client (leg 1) or be handed to leg 2.
  const more = [];
  const it = calls[0].promptIter;
  if (it) {
    for (let i = 0; i < 3; i++) {
      const got = await Promise.race([it.next(), new Promise((res) => setTimeout(() => res('timeout'), 150))]);
      if (got === 'timeout' || (got && got.done)) break;
      more.push(textOf(got));
    }
  }
  const inLeg1 = more.some((t) => t.includes('note from sam'));
  const inLeg2 = calls[1].promptText.includes('note from sam');
  const inLeg2Later = [];
  if (!inLeg2 && calls[1].promptIter) {
    for (let i = 0; i < 3; i++) {
      const got = await Promise.race([calls[1].promptIter.next(), new Promise((res) => setTimeout(() => res('timeout'), 150))]);
      if (got === 'timeout' || (got && got.done)) break;
      inLeg2Later.push(textOf(got));
    }
  }
  const stashed = (() => { try { return fs.readFileSync(path.join(ISO.data, 'pending-interjections.json'), 'utf8').includes('note from sam'); } catch { return false; } })();
  const inLeg2Stream = inLeg2Later.some((t) => t.includes('note from sam'));
  console.log(`# interjection delivered: leg1 prompt stream=${inLeg1}, leg2 first prompt=${inLeg2}, leg2 later prompt items=${inLeg2Stream}, stashed for next turn=${stashed}`);
  assert.ok(inLeg1 || inLeg2 || inLeg2Stream, 'the interjection reached a prompt of one of the legs');
  assert.strictEqual(r.done, 1);
});

// ── a continued leg whose session file is gone: stop plainly, never a fresh session told only "continue" ──
const SESS_DIR = path.join(ISO.home, '.claude/projects', '-' + path.resolve(ISO.lib, '..').replace(/\//g, '-').replace(/^-/, '').replace(/\./g, '-'));
const SESS_FILE = path.join(SESS_DIR, 's1.jsonl');
const SESS_AWAY = path.join(SESS_DIR, 's1.jsonl.away');
const SESSION_MAP = path.join(ISO.data, 'agent-sessions.json');

test('9. continued leg, session file missing: no second client run, the stop words with Continue, saved as stopped, one DONE and one end()', async () => {
  hooks[1] = async () => { fs.renameSync(SESS_FILE, SESS_AWAY); };   // the session disappears while leg 1 runs
  let r;
  try { r = await run(['limit', 'success']); } finally { if (fs.existsSync(SESS_AWAY)) fs.renameSync(SESS_AWAY, SESS_FILE); }
  assert.strictEqual(calls.length, 1, 'no fresh client run with a bare "continue"');
  assert.match(r.text, /could not pick it up again by itself because the earlier part of this conversation was not found/);
  assert.match(r.text, /press Continue to carry on/);
  assert.doesNotMatch(r.text, /Still working/);
  const ev = r.events.find((e) => e.type === 'auto_continue_stopped');
  assert.ok(ev, `events: ${types(r.events)}`);
  assert.strictEqual(ev.count, 0);
  const last = lastAssistant();
  assert.match(last.content, /could not pick it up again by itself/);
  assert.strictEqual(last.autoContinueStopped, 0);
  assert.strictEqual(r.done, 1, 'one [DONE]');
  assert.strictEqual(r.res.ended, 1, 'one end()');
});

test('10. continued leg, session file present: resumes as before', async () => {
  const r = await run(['limit', 'success']);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[1].options.resume, 's1');
  assert.doesNotMatch(r.text, /could not pick it up again/);
});

test('11. first leg with a stored session whose file is missing: starts fresh as before (no resume, stored id cleared)', async () => {
  fs.writeFileSync(SESSION_MAP, JSON.stringify({ [A]: { sessionId: 'gone-0001', timestamp: new Date().toISOString() } }));
  const r = await run(['success']);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].options.resume, undefined, 'fresh session');
  assert.match(calls[0].promptText, /please work$/);
  assert.doesNotMatch(r.text, /could not pick it up again/);
  const map = JSON.parse(fs.readFileSync(SESSION_MAP, 'utf8'));
  assert.notStrictEqual(map[A] && map[A].sessionId, 'gone-0001', 'the missing stored id was cleared');
});

test('12. the leg itself refuses a missing session for a continued leg (source): it throws before anything is taken or sent', () => {
  const src = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
  const at = src.indexOf('const storedSessionId = options.resumeSessionId || getAgentSessionId(agentName);');
  assert.ok(at > 0);
  const block = src.slice(at, src.indexOf('let sessionIdSeen = resumeSessionId;', at));
  assert.match(block, /if \(options\.resumeSessionId \|\| options\.continuationLeg\) \{[\s\S]*autoContinueSessionMissing = true;[\s\S]*throw e;/);
  assert.ok(block.indexOf('throw e;') < block.indexOf('clearAgentSessionId(agentName)'), 'a continued leg never clears the stored id or starts fresh');
  assert.ok(at < src.indexOf('sdkInterject.takeUndelivered(agentName)', at), 'checked before carried interjections are taken');
});
