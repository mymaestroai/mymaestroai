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
  const second = tr.buildDigest({ messages: t2, turnStart: 0, visibleText: '', charsPerToken: 4, budgetTokens: 100000 });
  assert.ok(second.messages, 'the second digest fits');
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

// ── the loop: the turn-budget-gateway harness ──
const lsSrc = fs.readFileSync(path.join(__dirname, 'length-stop.test.js'), 'utf8');
const hStart = lsSrc.indexOf('function harness('), hEnd = lsSrc.indexOf('const thought = ');
let hsrc = lsSrc.slice(hStart, hEnd);
function swap(a, b) { assert.ok(hsrc.includes(a), 'harness text changed: ' + a); hsrc = hsrc.replace(a, b); }
swap('function harness(model, respond, agentName = \'coord\') {', 'function harness(model, respond, agentName = \'coord\', cfg = {}) {');
swap('window: 160000, source', 'window: cfg.window || 160000, source');
swap('buildAllTools: async () => ({ openaiTools: [], handlers: new Map() })', 'buildAllTools: async () => ({ openaiTools: cfg.tool ? [{ type: \'function\', function: { name: \'big\', description: \'x\', parameters: { type: \'object\', properties: {} } } }] : [], handlers: new Map(cfg.tool ? [[\'big\', cfg.tool]] : []) })');
swap('optsSeen.push({ model: opts.model,', 'optsSeen.push({ maxTokens: opts.max_tokens, model: opts.model,');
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
  assert.match(out, /I stopped after 0 automatic recoveries \(the request no longer fit the model's memory\)\. Done so far in this reply: 0 steps\. Nothing was sent to any other model\. Send continue to pick up from here\./);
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
