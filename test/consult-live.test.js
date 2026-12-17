'use strict';
const untrustedLib = require(require('node:path').join(__dirname, '..', 'lib', 'untrusted')); untrustedLib.setEnabledForTest(false); require('node:test').after(() => untrustedLib.setEnabledForTest(null));
// Questions agents asked each other that were being answered when the hub went down: the live store, the start-up decision, and the
// queue fields a resumed question carries (lib/consult-live.js, lib/consult-queue.js).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const live = require('../lib/consult-live');
const cq = require('../lib/consult-queue');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const MODEL = 'claude-sdk/test-model-a';
const entry = (o = {}) => ({ id: 'cl-1', from: 'asker', to: 'answerer', prompt: 'what is the status?', model: MODEL, callerKind: 'user', startedAt: '2026-10-01T10:00:00.000Z', tries: 0, ...o });
const okDeps = (o = {}) => ({ autoResume: () => true, agentExists: () => true, modelOf: () => MODEL, ...o });

describe('consult-live store', () => {
  it('begin notes a running question, end forgets it, list shows the entries with the documented fields', () => {
    const dir = tmp('cl-');
    const s = new live.ConsultLive({ dataDir: dir, now: () => Date.parse('2026-10-01T10:00:00Z') });
    const id = s.begin({ from: 'asker', to: 'answerer', prompt: 'p1', model: MODEL, callerKind: 'user', member: true, project: 'pj-0123abcd' });
    assert.match(id, /^cl-[0-9a-f]{8}$/);
    const [e] = s.list();
    assert.deepStrictEqual(e, { id, from: 'asker', to: 'answerer', prompt: 'p1', model: MODEL, callerKind: 'user', member: true, project: 'pj-0123abcd', startedAt: '2026-10-01T10:00:00.000Z', tries: 0 });
    const id2 = s.begin({ from: 'a2', to: 'b2', prompt: 'p2', model: MODEL });
    assert.strictEqual(s.list().length, 2);
    s.end(id);
    assert.deepStrictEqual(s.list().map(x => x.id), [id2]);
    s.end('cl-unknown');   // an unknown id changes nothing
    assert.strictEqual(s.list().length, 1);
  });

  it('survives a reload, is written atomically (no temp file left) and privately (0600)', () => {
    const dir = tmp('cl-');
    const a = new live.ConsultLive({ dataDir: dir });
    const id = a.begin({ from: 'x', to: 'y', prompt: 'q', model: MODEL, callerKind: 'schedule' });
    const file = path.join(dir, 'consult-live.json');
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepStrictEqual(fs.readdirSync(dir), ['consult-live.json'], 'no .tmp file stays');
    const b = new live.ConsultLive({ dataDir: dir });
    assert.deepStrictEqual(b.list().map(e => [e.id, e.from, e.to, e.prompt, e.callerKind]), [[id, 'x', 'y', 'q', 'schedule']]);
    b.end(id);
    assert.deepStrictEqual(new live.ConsultLive({ dataDir: dir }).list(), [], 'an ended question is not there after a reload');
  });

  it('take returns every entry and clears the store (also on disk)', () => {
    const dir = tmp('cl-');
    const a = new live.ConsultLive({ dataDir: dir });
    a.begin({ from: 'x', to: 'y', prompt: 'q1', model: MODEL }); a.begin({ from: 'x', to: 'z', prompt: 'q2', model: MODEL });
    const got = a.take();
    assert.deepStrictEqual(got.map(e => e.prompt), ['q1', 'q2']);
    assert.deepStrictEqual(a.list(), []);
    assert.deepStrictEqual(a.take(), []);
    assert.deepStrictEqual(new live.ConsultLive({ dataDir: dir }).list(), []);
  });

  it('an unreadable file means nothing was running, and a data folder is required', () => {
    const dir = tmp('cl-');
    fs.writeFileSync(path.join(dir, 'consult-live.json'), '{not json');
    assert.deepStrictEqual(new live.ConsultLive({ dataDir: dir }).list(), []);
    assert.throws(() => new live.ConsultLive({}), /data folder/);
  });
});

describe('consult-live resumeDecision', () => {
  it('a plain question from a person-started turn, same model, is asked again', () => {
    assert.strictEqual(live.resumeDecision(entry(), okDeps()), 'enqueue');
  });
  it('autoResume off: skipped', () => {
    assert.match(live.resumeDecision(entry(), okDeps({ autoResume: () => false })), /automatic resume is switched off/);
  });
  it('3 tries already: skipped; 2 is still allowed', () => {
    assert.match(live.resumeDecision(entry({ tries: 3 }), okDeps()), /already asked again 3 times/);
    assert.strictEqual(live.resumeDecision(entry({ tries: 2 }), okDeps()), 'enqueue');
  });
  it('asked by a hand-off or a scheduled task: skipped (that turn resumes by itself and asks again)', () => {
    assert.match(live.resumeDecision(entry({ callerKind: 'hand_off' }), okDeps()), /hand-off that asked resumes by itself/);
    assert.match(live.resumeDecision(entry({ callerKind: 'schedule' }), okDeps()), /scheduled task that asked resumes by itself/);
  });
  it('the target or the asker no longer exists: skipped', () => {
    assert.match(live.resumeDecision(entry(), okDeps({ agentExists: (n) => n !== 'answerer' })), /answerer no longer exists/);
    assert.match(live.resumeDecision(entry(), okDeps({ agentExists: (n) => n !== 'asker' })), /asker no longer exists/);
  });
  it('model unknown, changed, or never noted: skipped', () => {
    assert.match(live.resumeDecision(entry(), okDeps({ modelOf: () => null })), /model of answerer is not known/);
    assert.match(live.resumeDecision(entry(), okDeps({ modelOf: () => 'claude-sdk/test-model-b' })), /not the one that was answering/);
    assert.match(live.resumeDecision(entry({ model: null }), okDeps()), /not the one that was answering/);
  });
  it('an incomplete note is skipped', () => {
    assert.match(live.resumeDecision(entry({ prompt: '' }), okDeps()), /incomplete/);
  });
});

describe('consult-live resumeLeftovers (the start-up step)', () => {
  it('asks the allowed ones again with expectModel, resumed and tries+1, logs one plain line for each skipped one, and clears the store', () => {
    const dir = tmp('cl-');
    const s = new live.ConsultLive({ dataDir: dir });
    s.begin({ from: 'asker', to: 'answerer', prompt: 'ok question', model: MODEL, callerKind: 'user', member: true });
    s.begin({ from: 'asker', to: 'answerer', prompt: 'from a hand-off', model: MODEL, callerKind: 'hand_off' });
    s.begin({ from: 'asker', to: 'other', prompt: 'other model', model: 'claude-sdk/test-model-b', callerKind: 'user' });
    const queued = [], lines = [];
    const out = live.resumeLeftovers({
      live: s, deps: okDeps({ modelOf: (n) => (n === 'other' ? 'claude-sdk/test-model-c' : MODEL) }),
      enqueue: (f) => { queued.push(f); return { ok: true }; }, log: (l) => lines.push(l),
    });
    assert.deepStrictEqual(out, { enqueued: 1, skipped: 2 });
    assert.deepStrictEqual(queued, [{ from: 'asker', to: 'answerer', prompt: 'ok question', member: true, project: null, expectModel: MODEL, resumed: true, tries: 1 }]);
    assert.strictEqual(lines.length, 3, 'one plain line each');
    assert.ok(lines.some(l => /hand-off that asked resumes by itself/.test(l)));
    assert.deepStrictEqual(s.list(), []);
  });
  it('a question the queue refuses is reported, not lost silently', () => {
    const s = new live.ConsultLive({ dataDir: tmp('cl-') });
    s.begin({ from: 'asker', to: 'answerer', prompt: 'q', model: MODEL, callerKind: 'user' });
    const lines = [];
    const out = live.resumeLeftovers({ live: s, deps: okDeps(), enqueue: () => ({ ok: false, reason: '10 requests waiting' }), log: (l) => lines.push(l) });
    assert.deepStrictEqual(out, { enqueued: 0, skipped: 1 });
    assert.match(lines[0], /could not be queued again: 10 requests waiting/);
  });
});

describe('consult queue: a resumed question', () => {
  const rig = () => { const file = path.join(tmp('cq-'), 'consult-queue.json'); return { file, q: new cq.ConsultQueue({ file, now: () => 1_000_000 }) }; };

  it('keeps expectModel, resumed and tries across a reload; a normal job carries none of them', () => {
    const r = rig();
    r.q.enqueue({ from: 'asker', to: 'answerer', prompt: 'again', expectModel: MODEL, resumed: true, tries: 2 });
    r.q.enqueue({ from: 'asker', to: 'answerer', prompt: 'plain' });
    const jobs = new cq.ConsultQueue({ file: r.file }).pendingFor('answerer');
    assert.deepStrictEqual([jobs[0].expectModel, jobs[0].resumed, jobs[0].tries], [MODEL, true, 2]);
    assert.strictEqual('expectModel' in jobs[1] || 'resumed' in jobs[1] || 'tries' in jobs[1], false);
  });

  it('the delivered mailbox entry says it was asked again after a restart, and the reader sees it', async () => {
    const r = rig();
    r.q.enqueue({ from: 'asker', to: 'answerer', prompt: 'again', expectModel: MODEL, resumed: true, tries: 1 });
    await r.q.drain({ isActive: () => false, run: async () => 'the answer' });
    const box = r.q.takeMailbox('asker');
    assert.strictEqual(box[0].resumed, true);
    assert.strictEqual(box[0].status, 'answered');
    assert.match(cq.formatMailbox(box), /asked again after a restart cut the first try short/);
    assert.doesNotMatch(cq.formatMailbox([{ ...box[0], resumed: undefined }]), /after a restart/);
  });

  it('the note the answering agent sees says the question is being asked again', () => {
    const note = cq.queuedPromptNote({ from: 'asker', ts: 1_000_000, resumed: true, tries: 2 });
    assert.match(note, /restarted while you were answering it/);
    assert.match(note, /try 2 of 3/);
    assert.doesNotMatch(cq.queuedPromptNote({ from: 'asker', ts: 1_000_000 }), /restarted/);
  });

  it('a refusal with its own wording ends the job failed with exactly that text', async () => {
    const r = rig();
    r.q.enqueue({ from: 'asker', to: 'answerer', prompt: 'again', expectModel: MODEL, resumed: true, tries: 1 });
    await r.q.drain({ isActive: () => false, run: async () => { throw Object.assign(new Error("Not resumed: the agent's model changed since the question was asked."), { plainFail: true }); } });
    const box = r.q.takeMailbox('asker');
    assert.deepStrictEqual([box[0].status, box[0].result], ['failed', "Not resumed: the agent's model changed since the question was asked."]);
    assert.strictEqual(r.q.count(), 0, 'the job is gone');
  });
});
