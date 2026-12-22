'use strict';
// lib/turn-recover (pure) and the in-turn auto-recovery wired into streamViaGateway (same harness as turn-budget-gateway.test.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const tr = require('../lib/turn-recover');
const lengthStop = require('../lib/length-stop');

// ── unit: buildDigest ──
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
function transcript(nExchanges, resultChars = 1000) {
  const m = [{ role: 'user', content: 'Please sort the owner\'s notes and report.' }];
  for (let i = 1; i <= nExchanges; i++) {
    m.push({ role: 'assistant', content: null, tool_calls: [call(`a${i}`, 'read', { file: `/notes/${i}.txt`, pad: 'p'.repeat(300) }), call(`b${i}`, 'grep', { q: `sam ${i}` })] });
    m.push({ role: 'tool', tool_call_id: `a${i}`, content: `A${i} ` + 'x\n'.repeat(resultChars / 2) });
    m.push({ role: 'tool', tool_call_id: `b${i}`, content: `B${i} ok` });
  }
  return m;
}
function assertPairsWhole(msgs) {
  const calls = new Set(), answered = new Set();
  for (const m of msgs) {
    if (m.role === 'assistant' && m.tool_calls) m.tool_calls.forEach(c => calls.add(c.id));
    if (m.role === 'tool') { assert.ok(calls.has(m.tool_call_id), 'a tool result has its call before it: ' + m.tool_call_id); answered.add(m.tool_call_id); }
  }
  for (const id of calls) assert.ok(answered.has(id), 'a call has all its results: ' + id);
  assertAlternates(msgs);
}
// The strict validator: first message user; no two user or two assistant messages in a row (a tool message belongs to the assistant call before it,
// so an assistant message right after tool results is the normal next step); every tool result answers a call of the assistant right before it; every call has a result.
function assertAlternates(msgs) {
  assert.equal(msgs[0].role, 'user', 'the first message is the user\'s');
  let prev = null, pending = new Set();
  for (const m of msgs) {
    if (m.role === 'user') { assert.notEqual(prev, 'user', 'two user messages in a row'); assert.equal(pending.size, 0, 'a user message while calls are unanswered'); }
    else if (m.role === 'assistant') {
      assert.notEqual(prev, 'assistant', 'two assistant messages in a row'); assert.equal(pending.size, 0, 'an assistant message while calls are unanswered');
      pending = new Set((m.tool_calls || []).map(c => c.id));
    } else if (m.role === 'tool') {
      assert.ok(prev === 'assistant' || prev === 'tool', 'a tool message directly after its assistant call');
      assert.ok(pending.has(m.tool_call_id), 'the tool result belongs to the assistant right before: ' + m.tool_call_id);
      pending.delete(m.tool_call_id);
    } else assert.fail('unknown role ' + m.role);
    prev = m.role;
  }
  assert.equal(pending.size, 0, 'every call has a result');
}

test('buildDigest: request, digest, the last 2 exchanges whole, nudge; pairs never split', () => {
  const msgs = transcript(5);
  const d = tr.buildDigest({ messages: msgs, turnStart: 0, visibleText: 'Sorted two so far.', charsPerToken: 4, budgetTokens: 100000 });
  assert.equal(d.level, 0);
  const out = d.messages;
  assert.equal(out[0].content, msgs[0].content);
  assert.equal(out[1].role, 'assistant');
  assert.ok(out[1].content.startsWith('Progress so far in this reply (your working memory was cleared to make room):'));
  assert.equal(out[out.length - 1].content, tr.RESUME_NUDGE);
  assert.equal(out.filter(m => m.role === 'tool').length, 4, 'two exchanges of two results each');
  assertPairsWhole(out);
  const lines = out[1].content.split('\n').filter(l => /^\d+\. /.test(l));
  assert.equal(lines.length, 10, 'one line per tool call, in order');
  assert.match(lines[0], /^1\. read\(\{"file":"\/notes\/1\.txt"/);
  assert.match(lines[9], /^10\. grep\(.*\) -> \(full result below\)$/);
  assert.match(out[1].content, /Text already shown to the person \(last part\):\nSorted two so far\.$/);
  assert.ok(!/\n\s*\n/.test(lines.join('\n')) && lines.every(l => !l.includes('\n')), 'newlines collapsed');
});

test('buildDigest: shrinks in order (verbatim exchanges, result heads, args, list, shown text) and always fits', () => {
  const msgs = transcript(60, 4000);
  const visible = 'v'.repeat(5000);
  const full = tr.buildDigest({ messages: msgs, turnStart: 0, visibleText: visible, charsPerToken: 4, budgetTokens: 1e9 });
  const base = tr.estimate(full.messages, 4);
  const seen = [];
  for (let b = base; b > 200; b = Math.floor(b * 0.85)) {
    const d = tr.buildDigest({ messages: msgs, turnStart: 0, visibleText: visible, charsPerToken: 4, budgetTokens: b });
    if (!d.messages) break;
    assert.ok(tr.estimate(d.messages, 4) <= b, `fits ${b}`);
    assertPairsWhole(d.messages);
    seen.push({ level: d.level, tools: d.messages.filter(m => m.role === 'tool').length, text: d.messages[1].content });
  }
  assert.ok(seen.length > 3);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i].level >= seen[i - 1].level, 'level never goes down as the budget shrinks');
  const firstStep = seen.find(s => s.level === 1);
  if (firstStep) { assert.equal(firstStep.tools, 2, 'step 1 drops one verbatim exchange'); assert.ok(/-> A1 /.test(firstStep.text), 'result heads are still 300 chars'); }
  const lvl3 = seen.find(s => s.level === 3);
  if (lvl3) assert.equal(lvl3.tools, 0, 'verbatim dropped before result heads are cut');
  const last = seen[seen.length - 1];
  assert.ok(last.level >= 5, 'the tight end went through the head and args steps: ' + last.level);
  const tightest = seen.find(s => /earlier steps: \d+ calls/.test(s.text));
  if (tightest) assert.ok(tightest.text.split('\n').filter(l => /^\d+\. /.test(l)).length <= 40);
});

test('buildDigest: null when even the minimum does not fit; the request is cut when over half the budget', () => {
  const msgs = transcript(3);
  assert.equal(tr.buildDigest({ messages: msgs, turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 10 }).messages, null);
  assert.equal(tr.buildDigest({ messages: msgs, turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 0 }).messages, null);
  const big = [{ role: 'user', content: 'Q'.repeat(40000) }, ...transcript(1).slice(1)];
  const d = tr.buildDigest({ messages: big, turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 3000 });
  assert.ok(d.messages);
  assert.match(d.messages[0].content, /the rest of this request \(\d+ characters\) was cut to make room/);
  assert.ok(tr.estimate(d.messages, 4) <= 3000);
});

test('buildDigest: an incomplete last exchange (a call without its result) is never kept verbatim', () => {
  const msgs = transcript(2);
  msgs.push({ role: 'assistant', content: null, tool_calls: [call('z1', 'read', {}), call('z2', 'read', {})] });
  msgs.push({ role: 'tool', tool_call_id: 'z1', content: 'only one result' });
  const d = tr.buildDigest({ messages: msgs, turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 100000 });
  assertPairsWhole(d.messages);
  assert.ok(!d.messages.some(m => m.tool_call_id === 'z1'));
});

test('buildDigest: a second recovery carries the earlier digest\'s steps forward (a, b, c, then d, e)', () => {
  // first recovery from a turn with 3 tool calls a, b, c (keepVerbatim 0 so all three live only in the digest text, not as kept exchanges)
  const t1 = [
    { role: 'user', content: 'Please do a, b and c.' },
    { role: 'assistant', content: null, tool_calls: [call('a', 'a', {})] },
    { role: 'tool', tool_call_id: 'a', content: 'ra' },
    { role: 'assistant', content: null, tool_calls: [call('b', 'b', {})] },
    { role: 'tool', tool_call_id: 'b', content: 'rb' },
    { role: 'assistant', content: null, tool_calls: [call('c', 'c', {})] },
    { role: 'tool', tool_call_id: 'c', content: 'rc' },
  ];
  const first = tr.buildDigest({ messages: t1, turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 100000, keepVerbatim: 0 });
  assert.ok(first.messages, 'the first digest fits');
  // append 2 new tool exchanges d, e after the returned messages, then recover a second time
  const t2 = [
    ...first.messages,
    { role: 'assistant', content: null, tool_calls: [call('d', 'd', {})] },
    { role: 'tool', tool_call_id: 'd', content: 'rd' },
    { role: 'assistant', content: null, tool_calls: [call('e', 'e', {})] },
    { role: 'tool', tool_call_id: 'e', content: 're' },
  ];
  assertAlternates(first.messages);
  const second = tr.buildDigest({ messages: t2, turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 100000 });
  assert.ok(second.messages, 'the second digest fits');
  assertAlternates(second.messages);
  const body = second.messages[1].content;
  const lines = body.split('\n').filter(l => /^\d+\. /.test(l));
  assert.equal(lines.length, 5, 'five steps: ' + lines.join(' | '));
  assert.match(lines[0], /^1\. a\(/);
  assert.match(lines[1], /^2\. b\(/);
  assert.match(lines[2], /^3\. c\(/);
  assert.match(lines[3], /^4\. d\(/);
  assert.match(lines[4], /^5\. e\(/);
  const allText = second.messages.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n');
  assert.equal(allText.split(tr.DIGEST_HEAD).length - 1, 1, 'exactly one DIGEST_HEAD');
  const nudges = second.messages.filter(m => m.content === tr.RESUME_NUDGE);
  assert.equal(nudges.length, 1, 'the RESUME_NUDGE appears exactly once');
  assert.equal(second.messages[second.messages.length - 1].content, tr.RESUME_NUDGE, 'the nudge is the last message');
});

test('buildDigest: a carried "(earlier steps: 10 calls)" count survives a second recovery', () => {
  const msgs = [
    { role: 'user', content: 'Please do the big job.' },
    { role: 'assistant', content: tr.DIGEST_HEAD + '\n(earlier steps: 10 calls)\n1. a("x") -> r1\n2. b("y") -> r2' },
    { role: 'assistant', content: null, tool_calls: [call('d1', 'd', {})] },
    { role: 'tool', tool_call_id: 'd1', content: 'rd' },
    { role: 'assistant', content: null, tool_calls: [call('e1', 'e', {})] },
    { role: 'tool', tool_call_id: 'e1', content: 're' },
  ];
  const d = tr.buildDigest({ messages: msgs, turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 100000 });
  assertAlternates(d.messages);
  const body = d.messages[1].content;
  const m = body.match(/\(earlier steps: (\d+) calls\)/);
  assert.ok(m, 'the earlier-steps line is present: ' + body);
  assert.ok(parseInt(m[1], 10) >= 10, 'the carried count survives (at least 10): ' + m[1]);
  const lines = body.split('\n').filter(l => /^\d+\. /.test(l));
  assert.match(lines[0], /^1\. a\(/);
  assert.match(lines[1], /^2\. b\(/);
  assert.match(lines[2], /^3\. d\(/);
  assert.match(lines[3], /^4\. e\(/);
});

// ── unit: createRecovery ──
test('createRecovery: adapt sequence none, low, nothink; stop when more than 3 in a row', () => {
  const r = tr.createRecovery();
  r.noteStep({ toolCalls: [{ name: 'read', args: '{"a":1}' }] });
  const a1 = r.onFailure('overflow'); assert.deepEqual([a1.action, a1.adapt, a1.inRow, a1.count], ['recover', 'none', 1, 1]);
  r.noteStep({ toolCalls: [{ name: 'read', args: '{"a":1}' }] });   // the same call again: not progress
  const a2 = r.onFailure('overflow'); assert.deepEqual([a2.action, a2.adapt, a2.inRow], ['recover', 'low', 2]);
  r.noteStep({ toolCalls: [{ name: 'read', args: '{"a":1}' }] });
  const a3 = r.onFailure('thinking'); assert.deepEqual([a3.action, a3.adapt, a3.inRow], ['recover', 'nothink', 3]);
  r.noteStep({ toolCalls: [{ name: 'read', args: '{"a":1}' }] });
  const a4 = r.onFailure('thinking'); assert.equal(a4.action, 'stop'); assert.equal(a4.inRow, 4);
  assert.deepEqual(r.summary().kinds, ['overflow', 'thinking']);
});

test('createRecovery: progress (new visible text, or a call not seen in the 3 steps before) resets the row', () => {
  const r = tr.createRecovery();
  r.noteStep({ toolCalls: [{ name: 'read', args: '{"a":1}' }] });
  r.onFailure('overflow');
  assert.equal(r.progressSince(), false);
  r.noteStep({ toolCalls: [{ name: 'read', args: '{"a":2}' }] });   // different args = a different call
  assert.equal(r.progressSince(), true);
  assert.equal(r.onFailure('overflow').inRow, 1);
  r.noteStep({ toolCalls: [], text: 'new words' });
  assert.equal(r.onFailure('overflow').inRow, 1, 'new visible text is progress');
  r.noteStep({ text: '   ' });   // blank text is not
  assert.equal(r.onFailure('overflow').inRow, 2);
});

test('createRecovery: stops at more than 6 in all even with progress; maxInRow/maxTotal are settable', () => {
  const r = tr.createRecovery();
  let last;
  for (let i = 1; i <= 7; i++) { r.noteStep({ toolCalls: [{ name: 't', args: String(i) }] }); last = r.onFailure('refused'); if (i <= 6) assert.equal(last.action, 'recover', 'failure ' + i); }
  assert.equal(last.action, 'stop');
  const s = tr.createRecovery({ maxInRow: 1, maxTotal: 2 });
  assert.equal(s.onFailure('x').action, 'recover');
  assert.equal(s.onFailure('x').action, 'stop');
});

test('stopMessage: plain words, steps, last tool, local line', () => {
  const m = tr.stopMessage({ total: 3, kinds: ['overflow', 'refused', 'thinking'], steps: 9, lastTool: 'read', local: true });
  assert.equal(m, "I stopped after 3 automatic recoveries (the request no longer fit the model's memory; the model thought too long without answering). Done so far in this reply: 9 steps, last: read. Nothing was sent to any other model. Send continue to pick up from here.");
  assert.ok(!tr.stopMessage({ total: 1, kinds: [], steps: 0, lastTool: null, local: false }).includes('Nothing was sent'));
});

test('stopMessage: nothing recovered (total 0) has its own wording; total > 0 is unchanged', () => {
  assert.equal(tr.stopMessage({ total: 0, kinds: ['overflow'], steps: 4, lastTool: 'read', local: true }),
    "I had to stop: even a short summary of this reply no longer fits the model's memory (the request no longer fit the model's memory). Done so far in this reply: 4 steps, last: read. Nothing was sent to any other model. Send continue to pick up from a fresh start.");
  assert.equal(tr.stopMessage({ total: 0, kinds: [], steps: 0, lastTool: null, local: false }),
    "I had to stop: even a short summary of this reply no longer fits the model's memory. Done so far in this reply: 0 steps. Send continue to pick up from a fresh start.");
});

test('createRecovery: A,B,C,D repeated after every recovery is no progress (the whole interval counts), stops at the in-row cap', () => {
  const r = tr.createRecovery();
  const round = () => { for (const a of ['A', 'B', 'C', 'D']) r.noteStep({ toolCalls: [{ name: a, args: '{}' }] }); return r.onFailure('thinking'); };
  assert.equal(round().action, 'recover');
  const r2 = round(); assert.deepEqual([r2.action, r2.inRow], ['recover', 2]);
  const r3 = round(); assert.deepEqual([r3.action, r3.inRow], ['recover', 3]);
  const r4 = round(); assert.deepEqual([r4.action, r4.inRow], ['stop', 4]);
});

const IJ_HUB = t => /^(Your previous response was cut off mid-generation|Images from )/.test(t);
const NUDGES = [tr.RESUME_NUDGE, lengthStop.RESCUE_NUDGE, lengthStop.RESCUE_NUDGE_2];

test('buildDigest: what the person added during the reply is carried into the request, in order; the hub\'s nudges are not', () => {
  const msgs = [
    { role: 'user', content: 'Q' },
    { role: 'assistant', content: null, tool_calls: [call('a', 'read', {})] },
    { role: 'tool', tool_call_id: 'a', content: 'ra' },
    { role: 'user', content: '[Alex]: also check the garage' },
    { role: 'assistant', content: null, tool_calls: [call('b', 'read', {})] },
    { role: 'tool', tool_call_id: 'b', content: 'rb' },
    { role: 'user', content: lengthStop.RESCUE_NUDGE },
    { role: 'user', content: lengthStop.RESCUE_NUDGE_2 },
    { role: 'user', content: tr.RESUME_NUDGE },
    { role: 'user', content: 'Your previous response was cut off mid-generation (output token limit reached).  Continue.' },
    { role: 'user', content: [{ type: 'text', text: 'Images from read: page 1' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
    { role: 'user', content: '[Alex]: and the attic' },
  ];
  const d = tr.buildDigest({ messages: msgs, turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 100000, nudges: NUDGES, isHubText: IJ_HUB });
  assertAlternates(d.messages);
  assert.equal(d.messages[0].content, 'Q\n\n[Added by the person during this reply]: [Alex]: also check the garage\n\n[Added by the person during this reply]: [Alex]: and the attic');
  const all = JSON.stringify(d.messages);
  assert.equal(all.split('Added by the person').length - 1, 2, 'only the two interjections');
  assert.ok(!all.includes(lengthStop.RESCUE_NUDGE_2) && !all.includes('cut off mid-generation') && !all.includes('Images from'), 'no hub text carried');
  assert.equal(d.messages.filter(m => m.content === tr.RESUME_NUDGE).length, 1);
  // the same without the hub's predicate still drops the exact nudges
  const d2 = tr.buildDigest({ messages: msgs.slice(0, 9), turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 100000, nudges: NUDGES });
  assert.equal(d2.messages[0].content.split('Added by the person').length - 1, 1);
  // a multimodal request gets a text part appended
  const arr = [{ type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } }, { type: 'text', text: 'look' }];
  const d3 = tr.buildDigest({ messages: [{ role: 'user', content: arr }, ...msgs.slice(1)], turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 100000, nudges: NUDGES, isHubText: IJ_HUB });
  assert.deepEqual(d3.messages[0].content.slice(0, 2), arr);
  assert.equal(d3.messages[0].content.length, 3);
  assert.deepEqual(d3.messages[0].content[2], { type: 'text', text: '[Added by the person during this reply]: [Alex]: also check the garage\n\n[Added by the person during this reply]: [Alex]: and the attic' });
  assertAlternates(d3.messages);
});

test('buildDigest: a request that fits whole is never cut (even over half the budget); a picture request is never turned into text', () => {
  const msgs = [{ role: 'user', content: 'Q'.repeat(20000) }, ...transcript(2).slice(1)];   // ~5000 tokens
  const d = tr.buildDigest({ messages: msgs, turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 8000 });
  assert.ok(d.messages);
  assert.equal(d.messages[0].content, msgs[0].content, 'whole');
  assert.ok(!d.messages[0].content.includes('was cut'));
  assertAlternates(d.messages);
  // the digest shrank first: with a tighter budget the request is still whole until the last step
  const d2 = tr.buildDigest({ messages: msgs, turnStart: 0, visibleText: 'v'.repeat(3000), charsPerToken: 4, budgetTokens: 5600 });
  assert.ok(d2.messages);
  assert.equal(d2.messages[0].content, msgs[0].content);
  // the cut note's count is right
  const big = [{ role: 'user', content: 'Q'.repeat(40000) }, ...transcript(1).slice(1)];
  const d3 = tr.buildDigest({ messages: big, turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 3000 });
  const note = d3.messages[0].content.match(/\n\[the rest of this request \((\d+) characters\) was cut to make room\]$/);
  assert.ok(note);
  assert.equal(d3.messages[0].content.length - note[0].length + parseInt(note[1], 10), 40000);
  // a picture request: untouched when it fits, the stop path (null) when it cannot
  const pic = [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(40000) } }, { type: 'text', text: 'what is this' }];
  const pm = [{ role: 'user', content: pic }, ...transcript(1).slice(1)];
  const ok = tr.buildDigest({ messages: pm, turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 30000 });
  assert.deepEqual(ok.messages[0].content, pic);
  assert.equal(tr.buildDigest({ messages: pm, turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 3000 }).messages, null);
});

test('buildDigest: roles alternate; the digest rides in the first kept assistant message (its tool_calls stay), a separate message only when none is kept', () => {
  const msgs = transcript(4);
  const d = tr.buildDigest({ messages: msgs, turnStart: 0, visibleText: 'shown', charsPerToken: 4, budgetTokens: 100000 });
  assertAlternates(d.messages);
  assert.deepEqual(d.messages.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'assistant', 'tool', 'tool', 'user']);
  assert.ok(d.messages[1].content.startsWith(tr.DIGEST_HEAD));
  assert.deepEqual(d.messages[1].tool_calls, msgs[7].tool_calls, 'the kept call stays on that message');
  const none = tr.buildDigest({ messages: msgs, turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 100000, keepVerbatim: 0 });
  assertAlternates(none.messages);
  assert.deepEqual(none.messages.map(m => m.role), ['user', 'assistant', 'user']);
  assert.equal(none.messages[2].content, tr.RESUME_NUDGE);
  // a second recovery over a kept exchange that already carries a digest does not stack digests, and still alternates
  const t2 = [...d.messages, { role: 'assistant', content: null, tool_calls: [call('z', 'read', { f: 'z' })] }, { role: 'tool', tool_call_id: 'z', content: 'rz' }];
  const d2 = tr.buildDigest({ messages: t2, turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 100000 });
  assertAlternates(d2.messages);
  assert.equal(JSON.stringify(d2.messages).split(tr.DIGEST_HEAD).length - 1, 1, 'one digest only');
  assert.equal(d2.messages[1].content.split('\n').filter(l => /^\d+\. /.test(l)).length, 9, 'the 8 earlier calls and the new one');
});

test('buildDigest: one earlier exchange (user + assistant text) comes before the request, and is the first thing dropped when shrinking', () => {
  const msgs = [{ role: 'user', content: 'earlier question' }, { role: 'assistant', content: 'earlier answer '.repeat(500) }, ...transcript(3)];
  const full = tr.buildDigest({ messages: msgs, turnStart: 2, visibleText: '', charsPerToken: 4, budgetTokens: 1e9 });
  assertAlternates(full.messages);
  assert.deepEqual(full.messages.slice(0, 3).map(m => m.role), ['user', 'assistant', 'user']);
  assert.equal(full.messages[0].content, 'earlier question');
  assert.equal(full.messages[2].content, msgs[2].content, 'then the request');
  // a tool-call assistant before the request is not a text pair
  const none = tr.buildDigest({ messages: [{ role: 'user', content: 'u' }, { role: 'assistant', content: null, tool_calls: [call('q', 'read', {})] }, { role: 'tool', tool_call_id: 'q', content: 'r' }, ...transcript(1)], turnStart: 3, visibleText: '', charsPerToken: 4, budgetTokens: 1e9 });
  assert.equal(none.messages[0].content, transcript(1)[0].content);
  // tighter by a little: only the pair goes (level 1), the verbatim exchanges stay
  const T = tr.estimate(full.messages, 4);
  const tight = tr.buildDigest({ messages: msgs, turnStart: 2, visibleText: '', charsPerToken: 4, budgetTokens: T - 200 });
  assert.equal(tight.level, 1);
  assertAlternates(tight.messages);
  assert.equal(tight.messages[0].content, msgs[2].content, 'the pair is gone, the request is first');
  assert.equal(tight.messages.filter(m => m.role === 'tool').length, full.messages.filter(m => m.role === 'tool').length, 'verbatim exchanges kept');
});

// ── the loop: the turn-budget-gateway harness ──
const lsSrc = fs.readFileSync(path.join(__dirname, 'length-stop.test.js'), 'utf8');
const hStart = lsSrc.indexOf('function harness('), hEnd = lsSrc.indexOf('const thought = ');
let hsrc = lsSrc.slice(hStart, hEnd);
function swap(a, b) { assert.ok(hsrc.includes(a), 'harness text changed: ' + a); hsrc = hsrc.replace(a, b); }
swap('function harness(model, respond, agentName = \'coord\') {', 'function harness(model, respond, agentName = \'coord\', cfg = {}) {');
swap('window: 160000, source', 'window: cfg.window || 160000, source');
swap('buildAllTools: async () => ({ openaiTools: [], handlers: new Map() })', 'buildAllTools: async () => ({ openaiTools: cfg.tool ? [{ type: \'function\', function: { name: \'big\', description: \'x\', parameters: { type: \'object\', properties: {} } } }] : [], handlers: new Map(cfg.tool ? [[\'big\', cfg.tool]] : []) })');
swap('optsSeen.push({ model: opts.model,', 'optsSeen.push({ maxTokens: opts.max_tokens, model: opts.model,');
swap("'Test prompt'", "cfg.prompt || 'Test prompt'");
swap('const run = () =>', 'ctx.raceStop = p => p;\n  const run = () =>');
const makeHarness = new Function('require', 'source', 'vm', 'lengthStop', 'describeLengthStop', 'fs', 'path', hsrc + '\nreturn harness;')(
  p => require(p.startsWith('.') ? path.join(__dirname, p) : p), fs.readFileSync(path.join(__dirname, '../lib/sdk-chat.js'), 'utf8'), require('node:vm'), lengthStop, lengthStop.describeLengthStop, fs, path);

const MODEL = 'local/qwen3.8-27b';
const said = content => ({ events: [{ choices: [{ delta: { content }, finish_reason: 'stop' }] }] });
const thought = (usage) => ({ events: [{ choices: [{ delta: { reasoning_content: 'hmm' }, finish_reason: 'length' }], usage: usage || { prompt_tokens: 41200, completion_tokens: 31840 } }] });
const toolCall = (args = {}) => ({ events: [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c' + Math.random().toString(36).slice(2, 7), function: { name: 'big', arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] }] });
const overflow = () => Object.assign(new Error('400 {"error":{"message":"the request exceeds the available context size (8192 tokens)"}}'), { status: 400 });
const sameModel = (h, model = MODEL) => assert.ok(h.optsSeen.length > 0 && h.optsSeen.every(o => o.model === model), 'every request used the same model id');
const setup = (h) => { const compactions = []; h.ctx.compaction.request = (...a) => compactions.push(a); h.ctx.MAX_TOOL_TURNS = 100; h.ctx.sendNetTurnUsage = () => {}; return compactions; };

test('1. the request cannot fit (local, a huge step): recovery from a digest, then DONE', async () => {
  const h = makeHarness(MODEL, n => (n === 1 ? toolCall({ q: 'a'.repeat(30000) }) : said('DONE')), 'coord', { window: 8000, tool: async () => 'ok' });
  const compactions = setup(h);
  const out = await h.run();
  assert.ok(out.includes('DONE'), out);
  assert.ok(!out.includes('ERR:') && !out.includes('too long for the model'), out);
  assert.equal(h.requests.length, 2);
  const second = h.requests[1];
  assert.equal(second[0].role, 'user');
  assert.equal(second[second.length - 1].content, tr.RESUME_NUDGE);
  assert.match(JSON.stringify(second), /Progress so far in this reply/);
  assert.match(JSON.stringify(second), /1\. big\(/);
  assertPairsWhole(second);
  assert.ok(h.events.some(e => e.gateway && e.gateway.type === 'notice' && /working memory was cleared/.test(e.gateway.message)), 'the notice was sent');
  assert.equal(compactions.length, 1, 'compaction requested once after the recovered turn');
  sameModel(h);
});

test('2. the engine refuses the size three times in a row, then accepts after recovery', async () => {
  const h = makeHarness(MODEL, n => { if (n <= 3) throw overflow(); return said('DONE'); });
  const compactions = setup(h);
  const out = await h.run();
  assert.ok(out.includes('DONE'), out);
  assert.ok(!out.includes('ERR:'), out);
  assert.equal(h.requests.length, 4);
  assert.equal(h.requests[3][h.requests[3].length - 1].content, tr.RESUME_NUDGE);
  assert.equal(compactions.length, 1);
  sameModel(h);
});

test('3. thinking runaway (local): both rescues used, then recovery; the rescue state is reset after it', async () => {
  // calls 1-3 think to the limit (low effort, thinking off, then the stop); call 4 is the first after recovery and thinks again (a fresh first rescue); 5 answers
  const h = makeHarness(MODEL, n => (n <= 4 ? thought() : said('DONE')));
  setup(h);
  const out = await h.run();
  assert.ok(out.includes('DONE'), out);
  assert.ok(!out.includes('ERR:'), out);
  assert.equal(h.requests.length, 5);
  assert.equal(h.optsSeen[3].noThinking, false, 'the call after recovery thinks normally (adapt none on the first recovery)');
  assert.equal(h.requests[4][h.requests[4].length - 1].content, lengthStop.RESCUE_NUDGE, 'the first rescue is available again: low-effort nudge');
  assert.equal(h.optsSeen[4].noThinking, false);
  sameModel(h);
});

test('4. "ran out of the engine\'s context window" variant recovers the same way', async () => {
  const h = makeHarness(MODEL, n => (n <= 3 ? thought({ prompt_tokens: 130000, completion_tokens: 31000 }) : said('DONE')));
  setup(h);
  const out = await h.run();
  assert.ok(out.includes('DONE'), out);
  assert.ok(!out.includes('ERR:') && !out.includes('context window of'), out);
  assert.equal(h.requests.length, 4);
  assert.ok(h.warns.concat([]).length >= 0);
  sameModel(h);
});

test('5. the digest cannot fit (the system/tools estimate alone is over the budget): the stop message, compaction requested, no model call after', async () => {
  const h = makeHarness(MODEL, () => said('never'));
  const compactions = setup(h);
  h.ctx.loadAgentContext = async () => 'S'.repeat(597450);   // ~150.3K estimated tokens of system prompt in a 160K window (150.4K usable): the call does not fit and no digest does either
  const out = await h.run();
  assert.ok(!out.includes('ERR:'), out);
  assert.match(out, /I had to stop: even a short summary of this reply no longer fits the model's memory \(the request no longer fit the model's memory\)\. Done so far in this reply: 0 steps\. Nothing was sent to any other model\. Send continue to pick up from a fresh start\./);
  assert.equal(h.requests.length, 0, 'no model call at all');
  assert.equal(compactions.length, 1);
});

test('6. the same failing call over and over: stops after the cap, softer settings on the way', async () => {
  // per cycle: the same tool call, then three thoughts that run away (both rescues, then the failure)
  const h = makeHarness(MODEL, n => ((n - 1) % 4 === 0 ? toolCall({ same: 1 }) : thought()), 'coord', { tool: async () => 'ok' });
  const compactions = setup(h);
  const out = await h.run();
  assert.ok(!out.includes('ERR:'), out);
  assert.match(out, /I stopped after 3 automatic recoveries \(the model thought too long without answering\)\. Done so far in this reply: 4 steps, last: big\. Nothing was sent to any other model\. Send continue to pick up from here\./);
  assert.equal(h.requests.length, 16);
  assert.equal(h.optsSeen[0].effort, 'default');
  // the failures are calls 4, 8, 12, 16: recovery 1 -> call 5 (adapt none), recovery 2 -> call 9 (low), recovery 3 -> call 13 (thinking off)
  assert.equal(h.optsSeen[4].noThinking, false);
  assert.equal(h.optsSeen[8].effort, 'low', 'after the second recovery: low effort');
  assert.equal(h.optsSeen[8].noThinking, false);
  assert.equal(h.optsSeen[12].noThinking, true, 'after the third: thinking off');
  assert.equal(h.optsSeen[12].effort, 'low');
  assert.equal(compactions.length, 1);
  sameModel(h);
});

test('8. hosted model thinking runaway: no recovery, one request only, the error text as before', async () => {
  const h = makeHarness('openai/gpt-x', () => thought());
  const compactions = setup(h);
  const out = await h.run();
  assert.match(out, /ERR: openai\/gpt-x spent 31,840 tokens thinking on this call without writing a reply/);
  assert.ok(!/automatic recover/.test(out) && !out.includes('I had to stop'), out);
  assert.equal(h.requests.length, 1);
  assert.equal(compactions.length, 0);
  sameModel(h, 'openai/gpt-x');
});

test('9. effort: after a recovery that lowered it (adapt low), a successful tool call puts the original effort back', async () => {
  // each refusal is retried twice before a recovery: calls 1-3 -> recovery 1 (adapt none), calls 4-6 -> recovery 2 (adapt low); call 7 runs at low effort and calls a tool; call 8 is back at the original
  const h = makeHarness(MODEL, n => { if (n <= 6) throw overflow(); return n === 7 ? toolCall({ k: 1 }) : said('DONE'); }, 'coord', { tool: async () => 'ok' });
  setup(h);
  const out = await h.run();
  assert.ok(out.includes('DONE'), out);
  assert.equal(h.requests.length, 8);
  assert.equal(h.optsSeen[0].effort, 'default');
  assert.equal(h.optsSeen[6].effort, 'low', 'the recovered call runs at low effort');
  assert.equal(h.optsSeen[7].effort, 'default', 'the next call is back at the original');
  assert.equal(h.optsSeen[7].noThinking, false);
  assertAlternates(h.requests[7]);   // the request after the tool call: request, digest + its call, result... all alternating
  sameModel(h);
});

test('7. autoRecover off: today\'s behaviour (the error text, no recovery)', async () => {
  const h = makeHarness(MODEL, () => thought());
  const compactions = setup(h);
  h.ctx.autoRecoverSetting = false;
  const out = await h.run();
  assert.match(out, /ERR: local\/qwen3.8-27b spent 31,840 tokens thinking/);
  assert.equal(h.requests.length, 3);
  assert.equal(compactions.length, 0);
  assert.ok(!/automatic recover/.test(out));
  sameModel(h);
  const h2 = makeHarness(MODEL, () => { throw overflow(); });
  h2.ctx.autoRecoverSetting = false;
  h2.ctx.MAX_TOOL_TURNS = 100;
  const out2 = await h2.run();
  assert.ok(out2.includes("This reply got too long for the model's memory. Everything so far is kept; send continue and it picks up from here."), out2);
  assert.ok(!/automatic recover/.test(out2));
  assert.equal(h2.requests.length, 3);
});

// ── a turn that stopped after recoveries is a FAILED turn to callers, with no second visible message ──
function watchFailure(h) {
  const booked = [], health = [];
  h.ctx.ledger = { record: r => booked.push(r) };
  h.ctx.modelHealth = { record: (m, r) => health.push(r) };
  return { booked, health };
}
const turnErrors = h => h.events.filter(e => e.gateway && e.gateway.type === 'turn_error').map(e => e.gateway);
const STOP_RE = /Nothing was sent to any other model\./g;

test('10. a stop after recoveries marks the turn failed (turn_error, ledger, model health) and the stop message appears once', async () => {
  const h = makeHarness(MODEL, () => said('never'));
  setup(h);
  const w = watchFailure(h);
  h.ctx.loadAgentContext = async () => 'S'.repeat(597450);
  const out = await h.run();
  assert.equal((out.match(STOP_RE) || []).length, 1, 'the stop message is in the reply once');
  assert.ok(!out.includes('ERR:'), 'no extra error line');
  const te = turnErrors(h);
  assert.equal(te.length, 1, 'one turn_error event, as the old error path sent');
  assert.equal(te[0].shown, true);
  assert.ok(te[0].message.startsWith('I had to stop'), te[0].message);
  assert.equal(w.booked.length, 1);
  assert.equal(w.booked[0].ok, false, 'booked as failed');
  assert.equal(w.health.length, 1);
  assert.equal(w.health[0].ok, false);
  const visible = h.events.map(e => e.content || '').join('');
  assert.equal((visible.match(STOP_RE) || []).length, 1, 'streamed once too');
});

test('11. a stop after many recoveries (the cap) is failed too; a recovered-and-finished turn is not', async () => {
  const h = makeHarness(MODEL, n => ((n - 1) % 4 === 0 ? toolCall({ same: 1 }) : thought()), 'coord', { tool: async () => 'ok' });
  setup(h);
  const w = watchFailure(h);
  const out = await h.run();
  assert.equal((out.match(STOP_RE) || []).length, 1);
  assert.equal(turnErrors(h).length, 1);
  assert.equal(w.booked[0].ok, false);
  const g = makeHarness(MODEL, n => { if (n <= 3) throw overflow(); return said('DONE'); });
  setup(g);
  const wg = watchFailure(g);
  const out2 = await g.run();
  assert.ok(out2.includes('DONE'));
  assert.equal(turnErrors(g).length, 0, 'no turn_error on a recovered, finished turn');
  assert.equal(wg.booked[0].ok, true);
  assert.equal(wg.health[0].ok, true);
});

test('12. a Tiger Team recovery call that stopped throws, as the old error path did', () => {
  const src = fs.readFileSync(path.join(__dirname, '../lib/sdk-chat.js'), 'utf8');
  const i = src.indexOf('recoveryStopped = true;');
  assert.ok(/terminalError = stopErr/.test(src.slice(i, i + 900)), 'the stop sets terminalError, which the recoveryCall rethrow and the failed booking read');
});

// ── canRecover, cut, and the early digest when a local model's reply room runs low ──
test('canRecover agrees with the next onFailure over a run that reaches both caps, and changes nothing', () => {
  for (const [maxInRow, maxTotal, progress] of [[3, 6, false], [3, 6, true], [2, 4, true]]) {
    const r = tr.createRecovery({ maxInRow, maxTotal });
    for (let i = 0; i < 10; i++) {
      r.noteStep({ toolCalls: [{ name: 'big', args: progress ? { n: i } : { n: 0 } }] });
      const before = JSON.stringify(r.summary());
      const can = [r.canRecover(), r.canRecover(), r.canRecover()];
      for (let k = 0; k < 50; k++) r.canRecover();
      assert.equal(JSON.stringify(r.summary()), before, 'no state change');
      assert.deepEqual(can, [can[0], can[0], can[0]]);
      assert.equal(r.onFailure('room').action === 'recover', can[0], `step ${i} (${maxInRow}/${maxTotal}, progress ${progress})`);
    }
  }
  const r = tr.createRecovery({ maxInRow: 1, maxTotal: 6 });
  assert.equal(r.canRecover(), true); r.onFailure('room');
  assert.equal(r.canRecover(), false, 'one in a row, no progress since');
});

test('buildDigest: cut is false normally and true when the request itself was cut', () => {
  const msgs = [{ role: 'user', content: 'u'.repeat(20000) }, { role: 'assistant', content: null, tool_calls: [call('a', 'big', { x: 1 })] }, { role: 'tool', tool_call_id: 'a', content: 'ok' }];
  const whole = tr.buildDigest({ messages: msgs, turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 1e6 });
  assert.equal(whole.cut, false);
  const small = tr.buildDigest({ messages: [{ role: 'user', content: 'hi' }, ...msgs.slice(1)], turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 400 });
  assert.equal(small.cut, false);
  const cut = tr.buildDigest({ messages: msgs, turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 3000 });
  assert.ok(cut.messages, 'a cut digest fits');
  assert.equal(cut.cut, true);
  assert.match(cut.messages[0].content, /was cut to make room/);
});

const bigCall = (n) => toolCall({ n, q: `${n}-`.repeat(1) + 'x'.repeat(8000) });
const roomNotice = h => h.events.some(e => e.gateway && e.gateway.type === 'notice' && /was running out of room/.test(e.gateway.message));
const progressSeen = h => h.requests.some(r => JSON.stringify(r).includes('Progress so far in this reply'));

test('13. a local model\'s reply room falls low: it clears to a digest early and every call keeps a usable allowance', async () => {
  const h = makeHarness(MODEL, n => (n <= 12 ? bigCall(n) : said('DONE')), 'coord', { window: 16000, tool: async () => 'ok' });
  setup(h);
  const out = await h.run();
  assert.ok(out.includes('DONE'), out);
  assert.ok(!out.includes('ERR:'), out);
  assert.ok(h.optsSeen.length >= 13);
  for (const o of h.optsSeen) assert.ok(o.maxTokens >= 1600, 'allowance ' + o.maxTokens);
  assert.ok(progressSeen(h), 'a digest was built');
  assert.ok(roomNotice(h), 'the room notice was sent');
  assertPairsWhole(h.requests[h.requests.length - 1]);
  sameModel(h);
  assert.equal(turnErrors(h).length, 0);
});

test('14. a hosted model is never changed: no digest, no room notice', async () => {
  const HOSTED = 'openai/gpt-x';
  const h = makeHarness(HOSTED, n => (n <= 12 ? bigCall(n) : said('DONE')), 'coord', { window: 16000, tool: async () => 'ok' });
  setup(h);
  const out = await h.run();
  assert.ok(!progressSeen(h), 'no digest');
  assert.ok(!roomNotice(h));
  assert.ok(!out.includes('Progress so far'), out);
  sameModel(h, HOSTED);
});

test('15. autoRecover off: no early digest', async () => {
  const h = makeHarness(MODEL, n => (n <= 12 ? bigCall(n) : said('DONE')), 'coord', { window: 16000, tool: async () => 'ok' });
  setup(h);
  h.ctx.autoRecoverSetting = false;
  await h.run();
  assert.ok(!progressSeen(h), 'no digest');
  assert.ok(!roomNotice(h));
});

test('16. a digest that would have to cut the request is not taken: the call is sent as it is', async () => {
  // the person's own request takes most of the 16K window; a digest could only fit by cutting it
  const h = makeHarness(MODEL, n => (n <= 2 ? toolCall({ n }) : said('DONE')), 'coord', { window: 16000, tool: async () => 'ok', prompt: 'w'.repeat(52000) });
  setup(h);
  const out = await h.run();
  assert.ok(out.includes('DONE'), out);
  assert.ok(h.optsSeen.length === 3 && h.optsSeen.every(o => o.maxTokens < 1600), 'the room was low, so the soft try was made and declined');
  assert.ok(h.requests.every(r => r[0].content.length === 52000), 'the request is sent whole every time');
  assert.ok(!progressSeen(h), 'no digest');
  assert.ok(!roomNotice(h));
  assert.ok(!h.requests.some(r => JSON.stringify(r).includes('was cut to make room')), 'the request is whole');
});

test('17. no more recoveries allowed: the soft path declines, and the source sends the call instead of stopping', () => {
  const r = tr.createRecovery({ maxInRow: 3, maxTotal: 1 });
  r.onFailure('room');
  assert.equal(r.canRecover(), false);
  const src = fs.readFileSync(path.join(__dirname, '../lib/sdk-chat.js'), 'utf8');
  assert.match(src, /if \(soft\) \{\s*if \(!recovery\.canRecover\(\)\) return null;/, 'a soft try that cannot recover returns before onFailure');
  assert.match(src, /if \(!d\.messages \|\| d\.cut\) continue;[^]*?\{ softDigest = d; break; \}/);
  assert.match(src, /if \(!softDigest\) return null;/);
  assert.ok(src.indexOf('if (!recovery.canRecover()) return null;') < src.indexOf('const r = recovery.onFailure(kind);'), 'nothing is recorded before the checks');
  assert.ok(src.indexOf('if (!softDigest) return null;') < src.indexOf('const r = recovery.onFailure(kind);'), 'a declined soft try returns before anything is recorded');
});

test('18. one huge tool result is cut to leave the reply its floor, not cleared to a digest', async () => {
  const h = makeHarness(MODEL, n => (n === 1 ? toolCall({ n }) : said('DONE')), 'coord', { window: 16000, tool: async () => 'y'.repeat(120000) });
  setup(h);
  const out = await h.run();
  assert.ok(out.includes('DONE'), out);
  const tool = h.requests[1].find(m => m.role === 'tool');
  assert.ok(tool, 'the second request carries the tool result');
  assert.match(tool.content, /result trimmed to fit the model's memory: 120000 chars/);
  assert.ok(tool.content.length > 20000, 'result length ' + tool.content.length);
  assert.ok(h.optsSeen[1].maxTokens >= 1600, 'allowance ' + h.optsSeen[1].maxTokens);
  console.log('# test 18: allowances', JSON.stringify(h.optsSeen.map(o => o.maxTokens)), 'result chars', tool.content.length);
  assert.ok(!progressSeen(h), 'no digest');
  assert.ok(!roomNotice(h), 'no room notice');
});

test('19. after an early digest the newest result is still whole and the reply has its full room', async () => {
  let k = 0; const results = [];
  const h = makeHarness(MODEL, n => (n <= 12 ? bigCall(n) : said('DONE')), 'coord', { window: 16000, tool: async () => { k++; const r = `result ${k}: ` + String(k).repeat(3000 - 12); results.push(r); return r; } });
  setup(h);
  const out = await h.run();
  assert.ok(out.includes('DONE'), out);
  assert.ok(!out.includes('ERR:'), out);
  const i = h.requests.findIndex(r => JSON.stringify(r).includes('Progress so far in this reply'));
  assert.ok(i > 0, 'a digest was built');
  const lastTool = [...h.requests[i]].reverse().find(m => m.role === 'tool');
  assert.ok(lastTool, 'the request has a tool message');
  assert.equal(lastTool.content, results[i - 1], 'the newest result is whole');
  console.log('# test 19: allowances', JSON.stringify(h.optsSeen.map(o => o.maxTokens)), 'digest at request', i);
  assert.ok(h.optsSeen[i].maxTokens >= 3000, 'allowance at the digest ' + h.optsSeen[i].maxTokens);
  for (const o of h.optsSeen) assert.ok(o.maxTokens >= 1600, 'allowance ' + o.maxTokens);
});

test('20. more fills than the recovery cap: the early digest never ends the turn by itself', async () => {
  const h = makeHarness(MODEL, n => (n <= 60 ? bigCall(n) : said('DONE')), 'coord', { window: 16000, tool: async () => 'ok' });
  setup(h);
  const out = await h.run();
  const rooms = h.events.filter(e => e.gateway && e.gateway.type === 'notice' && /was running out of room/.test(e.gateway.message)).length;
  assert.ok(rooms >= 1, 'the early digest was used at first');
  assert.ok(h.requests.length > 12, 'the turn went on past the first fills: ' + h.requests.length);
  // Once the recoveries are used the soft try is declined and the call is sent; the turn ends only when a real failure (the request no longer fits) is recorded.
  if ((out.match(STOP_RE) || []).length) {
    assert.match(out, /I stopped after \d+ automatic recoveries \([^)]*the request no longer fit the model's memory/, 'the stop names a real failure, not only the room');
    assert.equal(turnErrors(h).length, 1);
  }
});

// Count the recoveries the loop records: the sandbox gets the module with createRecovery wrapped.
function countRecoveries(h) {
  const seen = [];
  h.ctx.turnRecover = { ...h.ctx.turnRecover, createRecovery: (o) => { const r = tr.createRecovery(o); const on = r.onFailure.bind(r); r.onFailure = (k) => { seen.push(k); return on(k); }; return r; } };
  return seen;
}
const lastReq = h => h.requests[h.requests.length - 1];

test('21. a small local window: a digest that would not leave the floor changes nothing', async () => {
  // The real headroom of a 4,096-token local window is 25% (3,072 usable; floor 409). With the request of 6,400 characters the first call has 458 tokens
  // of reply room and each tool step takes ~31 more: from the third call on the room is below the floor, yet always above the 256 minimum. The old digest
  // was sized with the 6% headroom, so it was accepted, and the next call still had less than the floor.
  const h = makeHarness(MODEL, n => (n <= 5 ? toolCall({ n }) : said('DONE')), 'coord', { window: 4096, tool: async () => 'ok', prompt: 'w'.repeat(6400) });
  const seen = countRecoveries(h);
  setup(h);
  const out = await h.run();
  assert.ok(out.includes('DONE'), out);
  assert.deepEqual(seen, [], 'no recovery was recorded');
  assert.ok(!progressSeen(h), 'no digest');
  assert.ok(!roomNotice(h), 'no room notice');
  const last = lastReq(h);
  assert.equal(last[0].content, 'w'.repeat(6400), 'the last request starts with the whole request');
  const calls = last.filter(m => m.role === 'assistant' && m.tool_calls).flatMap(m => m.tool_calls);
  const tools = last.filter(m => m.role === 'tool');
  assert.equal(calls.length, 5, 'every earlier tool call is still there');
  assert.equal(tools.length, 5);
  assert.ok(tools.every(m => m.content === 'ok'), 'with its full result');
  assert.ok(h.optsSeen.some(o => o.maxTokens < 409), 'the room fell below the floor');
  assert.ok(h.optsSeen.every(o => o.maxTokens >= 256), 'allowances ' + JSON.stringify(h.optsSeen.map(o => o.maxTokens)));
  assert.equal(turnErrors(h).length, 0);
  sameModel(h);
});

test('22. a 131,072-token window: the early digest still works', async () => {
  const h = makeHarness(MODEL, n => (n <= 20 ? toolCall({ n, q: String(n % 10).repeat(40000) + n }) : said('DONE')), 'coord', { window: 131072, tool: async () => 'ok' });
  const seen = countRecoveries(h);
  setup(h);
  const out = await h.run();
  assert.ok(out.includes('DONE'), out);
  assert.ok(!out.includes('ERR:'), out);
  assert.ok(seen.includes('room'), 'the early digest was used');
  assert.ok(seen.every(k => k === 'room'), 'only early digests: ' + JSON.stringify(seen));
  assert.ok(roomNotice(h), 'the room notice was sent');
  for (const o of h.optsSeen) assert.ok(o.maxTokens >= 4096, 'allowance ' + o.maxTokens);
  const i = h.requests.findIndex(r => JSON.stringify(r).includes('Progress so far in this reply'));
  assert.ok(i > 0, 'a digest was built');
  assert.ok(h.optsSeen[i].maxTokens >= 16000, 'allowance after the digest ' + h.optsSeen[i].maxTokens);
  assertPairsWhole(lastReq(h));
  sameModel(h);
});

test('23. a small local window, nothing fits any more: the recovery digest is sized for the real call, so one is enough', async () => {
  // Two calls with 6,400 characters of arguments each overflow the 4,096-token window. The old digest was sized with the 6% headroom, so the call
  // that followed it still did not fit, and the turn went through four recoveries.
  const h = makeHarness(MODEL, n => (n <= 2 ? toolCall({ n, q: String(n).repeat(6400) }) : said('DONE')), 'coord', { window: 4096, tool: async () => 'ok' });
  const seen = countRecoveries(h);
  setup(h);
  const out = await h.run();
  assert.ok(out.includes('DONE'), out);
  assert.equal(seen.length, 1, 'exactly one recovery: ' + JSON.stringify(seen));
  assertPairsWhole(lastReq(h));
  sameModel(h);
});
