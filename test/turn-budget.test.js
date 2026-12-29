'use strict';

// Tests for lib/turn-budget.js (spec: spec-A.md).
// Windows are computed from the spec's own token formula
//   tokens(msg) = ceil(chars / charsPerToken) + 4
// so each test lands in a known overage band of the shrink order
//   1) trim this-turn tool results (oldest first, keep last `keepLastResults`)
//   2) drop older history oldest-first (tool pairs dropped as a group)
//   3) shrink this-turn results except the last
//   4) lower reserve to minReserve
//   5) cut the newest tool result (head + note) when it alone is larger than the room
//   6) still over -> fits:false

const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const tb = require(path.join(__dirname, '..', 'lib', 'turn-budget.js'));

// ---- spec token formula (mirrors spec-A.md) --------------------------------

function msgChars(m) {
  let chars = 0;
  if (typeof m.content === 'string') chars += m.content.length;
  else if (Array.isArray(m.content)) {
    for (const p of m.content) {
      if (typeof p === 'string') chars += p.length;
      else if (p && typeof p.text === 'string') chars += p.text.length;
      else chars += 1000; // image part
    }
  }
  if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  return chars;
}

function estTokens(m, cpt) {
  return Math.ceil(msgChars(m) / cpt) + 4;
}

function sumTokens(messages, cpt) {
  let s = 0;
  for (const m of messages) s += estTokens(m, cpt);
  return s;
}

// window such that floor(window * (1 - margin)) >= usable
function windowFor(usable, margin) {
  return Math.ceil(usable / (1 - margin)) + 1;
}

// ---- fixture helper ---------------------------------------------------------
// [ system,
//   older history: `historyPairs` user/assistant pairs (+historyFill padding),
//   + one assistant tool_call + tool result pair,
//   user (this turn)                        <- turnStart
//   K steps: assistant tool_call + tool result with `big`-char content ]

function makeTurn({
  big = 20000,
  kSteps = 4,
  historyPairs = 3,
  historyFill = 0,
  historyToolCall = true,
  system = 'system prompt',
  turnUser = 'user turn message',
} = {}) {
  const messages = [];
  messages.push({ role: 'system', content: system });
  for (let i = 0; i < historyPairs; i++) {
    messages.push({ role: 'user', content: `older user ${i}` + 'h'.repeat(historyFill) });
    messages.push({ role: 'assistant', content: `older assistant ${i}` + 'h'.repeat(historyFill) });
  }
  if (historyToolCall) {
    messages.push({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'hist-1', type: 'function', function: { name: 'oldTool', arguments: '{}' } }],
    });
    messages.push({ role: 'tool', tool_call_id: 'hist-1', content: 'x'.repeat(1500) });
  }
  const turnStart = messages.length;
  messages.push({ role: 'user', content: turnUser });
  for (let s = 0; s < kSteps; s++) {
    const id = `tc-${s}`;
    messages.push({
      role: 'assistant',
      content: null,
      tool_calls: [{ id, type: 'function', function: { name: 'tool', arguments: '{}' } }],
    });
    messages.push({ role: 'tool', tool_call_id: id, content: 'x'.repeat(big) });
  }
  return { messages, turnStart };
}

function thisTurnTools(r, marker) {
  const i = r.messages.findIndex((m) => m.role === 'user' && m.content === marker);
  return r.messages.slice(i + 1).filter((m) => m.role === 'tool');
}

// ---- fitTurn ----------------------------------------------------------------

describe('fitTurn', () => {
  test('1. already fits -> unchanged, fits true, no changes', () => {
    const { messages, turnStart } = makeTurn({ big: 4000, kSteps: 3, historyPairs: 2 });
    const r = tb.fitTurn({
      messages,
      turnStart,
      systemTokens: 200,
      window: 200000,
      reserve: 8192,
    });
    assert.strictEqual(r.fits, true);
    assert.deepStrictEqual(r.messages, messages);
    assert.strictEqual(r.changes.trimmedResults, 0);
    assert.strictEqual(r.changes.droppedHistory, 0);
    assert.strictEqual(r.changes.shrunkResults, 0);
    assert.ok(!r.changes.reserveLowered, 'reserve must not be lowered');
    assert.strictEqual(r.reserve, 8192);
  });

  test('2. over by a little -> only this turn oldest tool results trimmed; last 2 untouched; ids kept; history untouched', () => {
    const { messages, turnStart } = makeTurn({ big: 20000, kSteps: 4, historyPairs: 2 });
    const sys = 5000, reserve = 2000, margin = 0.06;
    // Overage = 3000 < one trim saving (~4763) -> step 1 alone fixes it.
    const overage = 3000;
    const usable = sys + sumTokens(messages, 4) + reserve - overage;
    const r = tb.fitTurn({
      messages,
      turnStart,
      systemTokens: sys,
      window: windowFor(usable, margin),
      reserve,
    });
    assert.strictEqual(r.fits, true, 'should fit after trimming this-turn results');

    const tools = thisTurnTools(r, 'user turn message');
    const last = tools[tools.length - 1];
    const secondLast = tools[tools.length - 2];
    assert.strictEqual(last.content, 'x'.repeat(20000), 'last tool result must be untouched');
    assert.strictEqual(secondLast.content, 'x'.repeat(20000), 'second-last tool result must be untouched');

    const trimmed = tools.filter((m) =>
      typeof m.content === 'string' && m.content.startsWith('[result trimmed: 20000 chars'));
    assert.ok(trimmed.length >= 1, 'expected at least one trimmed this-turn tool result');
    assert.strictEqual(r.changes.droppedHistory, 0, 'no history should be dropped for a small overage');

    const idsIn = messages
      .filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
      .flatMap((m) => m.tool_calls.map((tc) => tc.id));
    const idsOut = r.messages
      .filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
      .flatMap((m) => m.tool_calls.map((tc) => tc.id));
    assert.deepStrictEqual(idsOut, idsIn, 'every tool_call_id must still be present');

    assert.deepStrictEqual(r.messages.slice(0, turnStart), messages.slice(0, turnStart),
      'older history must be untouched');
  });

  test('3. over by more -> oldest history dropped first; pairs dropped together; system + turnStart on kept', () => {
    const { messages, turnStart } = makeTurn({ big: 20000, kSteps: 4, historyPairs: 6, historyFill: 1000 });
    const sys = 8000, reserve = 1500, margin = 0.06;
    // Overage just above both trim savings (kSteps-2 trims) -> step 2 must drop history.
    const trimSave = estTokens({ role: 'tool', content: 'x'.repeat(20000) }, 4)
      - estTokens({ role: 'tool', content: 'y'.repeat(946) }, 4); // ~ trimmed marker size
    const overage = 2 * trimSave + 150;
    const usable = sys + sumTokens(messages, 4) + reserve - overage;
    const r = tb.fitTurn({
      messages,
      turnStart,
      systemTokens: sys,
      window: windowFor(usable, margin),
      reserve,
    });
    assert.strictEqual(r.fits, true, 'should fit after trimming + dropping history');
    assert.ok(r.changes.droppedHistory > 0, 'expected some older history to be dropped');

    // System message kept; everything from turnStart on kept.
    assert.strictEqual(r.messages[0].role, 'system', 'system message kept');
    const outUserIdx = r.messages.findIndex((m) => m.role === 'user' && m.content === 'user turn message');
    assert.ok(outUserIdx >= 0, 'this turn user message kept');
    const outCalls = new Set(
      r.messages
        .filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
        .flatMap((m) => m.tool_calls.map((tc) => tc.id)));
    const outTools = new Set(r.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
    for (let s = 0; s < 4; s++) {
      assert.ok(outCalls.has(`tc-${s}`), `this-turn tool_call tc-${s} kept`);
      assert.ok(outTools.has(`tc-${s}`), `this-turn tool result tc-${s} kept`);
    }

    // No orphan tool message, no assistant tool_call without its result.
    for (const m of r.messages) {
      if (m.role === 'tool') assert.ok(outCalls.has(m.tool_call_id), 'no orphan tool message');
    }
    for (const m of r.messages) {
      if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          assert.ok(outTools.has(tc.id), 'assistant tool_call must keep its result (dropped as a group)');
        }
      }
    }

    // Older history dropped oldest-first: the remaining history is an order-preserving
    // subsequence of the original history (and non-empty here, since the overage only
    // needs ~2 messages worth of history dropped).
    const origHist = messages.slice(1, turnStart);
    const outHist = r.messages.slice(1, outUserIdx);
    assert.ok(outHist.length > 0, 'only a little history should be dropped');
    let i = 0;
    for (const m of outHist) {
      const s = JSON.stringify(m);
      let j = -1;
      for (let k = i; k < origHist.length; k++) {
        if (JSON.stringify(origHist[k]) === s) { j = k; break; }
      }
      assert.ok(j >= 0, 'remaining history must be a subsequence of the original (oldest dropped first)');
      i = j + 1;
    }
  });

  test('4. over by a lot -> step 3 shrinks all but the last; reserve lowered to minReserve, not below; fits accordingly', () => {
    const { messages, turnStart } = makeTurn({ big: 20000, kSteps: 4, historyPairs: 4 });
    const sys = 9000, reserve = 4000, minReserve = 800, margin = 0.06;
    const r = tb.fitTurn({
      messages,
      turnStart,
      systemTokens: sys,
      window: 6000,
      reserve,
      minReserve,
    });
    // Still over after every step -> fits false.
    assert.strictEqual(r.fits, false, 'should still be over after all shrinking');
    // Reserve lowered to minReserve, never below.
    assert.strictEqual(r.reserve, minReserve, 'reserve should be lowered exactly to minReserve');
    assert.ok(r.reserve >= minReserve, 'reserve must never go below minReserve');
    assert.ok(r.changes.reserveLowered, 'reserveLowered must be set');
    // Step 3: all this-turn tool results except the very last are shrunk to the marker.
    const tools = thisTurnTools(r, 'user turn message');
    assert.strictEqual(tools.length, 4);
    for (const m of tools.slice(0, -1)) {
      assert.ok(
        typeof m.content === 'string' && m.content.startsWith('[result trimmed:'),
        'all but the last tool result must be shrunk to the trimmed marker');
    }
    assert.strictEqual(tools[tools.length - 1].content, 'x'.repeat(20000),
      'the last tool result must stay full');
  });

  test('4a. newest tool result alone larger than the room -> step 5 cuts it (head + note); fits true; system + user untouched', () => {
    const big = 'x'.repeat(60000);
    const messages = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'user turn message' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'tc-0', type: 'function', function: { name: 'tool', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'tc-0', content: big },
    ];
    const sys = 2000, reserve = 2048, margin = 0.06;
    const r = tb.fitTurn({
      messages,
      turnStart: 1,
      systemTokens: sys,
      window: 8000,
      reserve,
      margin,
    });
    assert.strictEqual(r.fits, true, 'should fit after cutting the newest tool result');
    assert.strictEqual(r.changes.lastResultCut, 1, 'lastResultCut must be set');
    const last = r.messages[3];
    assert.strictEqual(last.tool_call_id, 'tc-0', 'tool_call_id kept');
    assert.ok(typeof last.content === 'string' && last.content.startsWith(big.slice(0, 300)),
      'kept part must start with the first 200+ chars of the original');
    assert.ok(last.content.includes('[result trimmed to fit the model'), 'trimmed note present');
    assert.ok(last.content.length < big.length, 'the result must be shorter than the original');
    assert.strictEqual(r.messages[0].content, 'system prompt', 'system message untouched');
    assert.strictEqual(r.messages[1].content, 'user turn message', 'this turn user message untouched');
    assert.deepStrictEqual(r.messages[2].tool_calls, messages[2].tool_calls, 'assistant tool_calls untouched');
  });

  test('4a. the newest-result cut keeps characters by the token room times chars-per-token, not the token count', () => {
    const big = 'q'.repeat(60000);
    const messages = [
      { role: 'system', content: 's' },
      { role: 'user', content: 'u' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'tc-0', type: 'function', function: { name: 'tool', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'tc-0', content: big },
    ];
    // usable = 3000 (window 3000, margin 0); others = systemTokens 500 + reserve 1000 + small messages (~ 4 + 4 + ~15) -> about 1480 tokens free
    const r = tb.fitTurn({ messages, turnStart: 1, systemTokens: 500, window: 3000, reserve: 1000, minReserve: 1000, charsPerToken: 4, margin: 0 });
    assert.strictEqual(r.fits, true);
    assert.strictEqual(r.changes.lastResultCut, 1);
    const kept = r.messages[3].content;
    const note = kept.slice(kept.indexOf('\n[result trimmed to fit'));
    const keptChars = kept.length - note.length;
    assert.ok(keptChars > 4 * 1000, `kept ${keptChars} chars: about 4 per free token, not 1 per token`);
    assert.ok(r.estimate <= 3000, `estimate ${r.estimate} within the window`);
  });

  test('4b. system tokens alone larger than the window -> fits false, no throw, nothing cut', () => {
    const { messages, turnStart } = makeTurn({ big: 60000, kSteps: 1 });
    let r;
    assert.doesNotThrow(() => {
      r = tb.fitTurn({
        messages,
        turnStart,
        systemTokens: 50000,
        window: 40000,
        reserve: 1000,
      });
    });
    assert.strictEqual(r.fits, false);
    assert.strictEqual(r.changes.lastResultCut, 0,
      'nothing can be cut when even an empty last result does not fit');
    assert.strictEqual(r.messages[r.messages.length - 1].content, 'x'.repeat(60000),
      'the newest tool result must stay untouched');
  });

  test('5. impossible (systemTokens alone > window) -> fits false, no throw', () => {
    const { messages, turnStart } = makeTurn({ big: 1000, kSteps: 2 });
    let r;
    assert.doesNotThrow(() => {
      r = tb.fitTurn({
        messages,
        turnStart,
        systemTokens: 50000,
        window: 40000,
        reserve: 1000,
      });
    });
    assert.strictEqual(r.fits, false);
  });

  test('6. input array and its objects are not mutated', () => {
    const { messages, turnStart } = makeTurn({ big: 20000, kSteps: 4, historyPairs: 3 });
    const before = JSON.stringify(messages);
    const beforeLen = messages.length;
    tb.fitTurn({
      messages,
      turnStart,
      systemTokens: 5000,
      window: 8000,
      reserve: 600,
    });
    assert.strictEqual(JSON.stringify(messages), before, 'input messages must not be mutated');
    assert.strictEqual(messages.length, beforeLen, 'input array length unchanged');
  });

  test('7. charsPerToken: same messages fit at 4 but not at 2.5 (estimate grows)', () => {
    // No tool results and no history to shrink, so the fits flag reflects the
    // raw estimate vs window: huge single user message.
    const messages = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'z'.repeat(100000) },
    ];
    const sys = 1000, reserve = 5000, minReserve = 1024, margin = 0.06;
    const s4 = sumTokens(messages, 4);
    const s25 = sumTokens(messages, 2.5);
    assert.ok(s25 > s4, 'sanity: estimate must grow at 2.5 chars/token');
    // usable between the two totals; shrinking only saves (reserve - minReserve),
    // which is smaller than the gap -> 4 fits, 2.5 does not.
    const usable = sys + s4 + reserve + Math.floor((s25 - s4) / 2);
    const r4 = tb.fitTurn({ messages, turnStart: 1, systemTokens: sys, window: windowFor(usable, margin), reserve, charsPerToken: 4 });
    const r25 = tb.fitTurn({ messages, turnStart: 1, systemTokens: sys, window: windowFor(usable, margin), reserve, charsPerToken: 2.5 });
    assert.strictEqual(r4.fits, true, 'should fit at charsPerToken 4');
    assert.strictEqual(r25.fits, false, 'should not fit at charsPerToken 2.5 (estimate grows)');
  });
});

// ---- calibrate --------------------------------------------------------------

describe('calibrate', () => {
  test('8a. (undefined, {1000, 3500}) -> 3.5', () => {
    const r = tb.calibrate(undefined, { promptTokensReported: 1000, promptChars: 3500 });
    assert.ok(Math.abs(r - 3.5) < 1e-9, `expected 3.5, got ${r}`);
  });
  test('8b. with prev 4 -> 3.75 (averaged with previous)', () => {
    const r = tb.calibrate(4, { promptTokensReported: 1000, promptChars: 3500 });
    assert.ok(Math.abs(r - 3.75) < 1e-9, `expected 3.75, got ${r}`);
  });
  test('8c. clamps to [2.2, 6]', () => {
    const hi = tb.calibrate(undefined, { promptTokensReported: 100, promptChars: 6000 }); // 60 -> 6
    assert.ok(hi <= 6 && hi >= 2.2, `hi=${hi} must clamp into [2.2, 6]`);
    const lo = tb.calibrate(undefined, { promptTokensReported: 1000, promptChars: 100 }); // 0.1 -> 2.2
    assert.ok(lo <= 6 && lo >= 2.2, `lo=${lo} must clamp into [2.2, 6]`);
  });
  test('8d. missing/0 report returns prev', () => {
    assert.strictEqual(tb.calibrate(4.2, { promptTokensReported: 0, promptChars: 3500 }), 4.2);
    assert.strictEqual(tb.calibrate(4.2, { promptTokensReported: undefined, promptChars: 3500 }), 4.2);
    assert.strictEqual(tb.calibrate(4.2, { promptTokensReported: 0, promptChars: 0 }), 4.2);
    assert.strictEqual(tb.calibrate(4.2, {}), 4.2);
  });
});

// ---- isContextOverflow ------------------------------------------------------

describe('isContextOverflow', () => {
  test('9a. true for context-overflow errors', () => {
    assert.strictEqual(
      tb.isContextOverflow('request (34281 tokens) exceeds the available context size (32768)'),
      true,
    );
    assert.strictEqual(
      tb.isContextOverflow("This model's maximum context length is 65536 tokens"),
      true,
    );
    assert.strictEqual(tb.isContextOverflow(new Error('context_length_exceeded')), true);
    assert.strictEqual(tb.isContextOverflow('prompt is too long'), true);
  });
  test('9b. false for unrelated errors', () => {
    assert.strictEqual(tb.isContextOverflow('401 Unauthorized'), false);
    assert.strictEqual(tb.isContextOverflow('ECONNREFUSED'), false);
    assert.strictEqual(tb.isContextOverflow('rate limit exceeded'), false);
  });
});

describe('fifth signature: llama.cpp size error, timings calibration, local headroom', () => {
  test('isContextOverflow: llama.cpp "Context size has been exceeded." on any 4xx/5xx', () => {
    assert.strictEqual(tb.isContextOverflow('Provider 500: {"error":{"code":500,"message":"Context size has been exceeded.","type":"server_error"}}'), true);
    assert.strictEqual(tb.isContextOverflow(Object.assign(new Error('Provider 400: CONTEXT SIZE HAS BEEN EXCEEDED'), { status: 400 })), true);
    assert.strictEqual(tb.isContextOverflow('{"error":{"type":"exceed_context_size_error"}}'), true);
    assert.strictEqual(tb.isContextOverflow('the context size would exceed the slot'), true);
    assert.strictEqual(tb.isContextOverflow('Provider 500: {"error":{"message":"Internal error"}}'), false);
  });
  test('calibrate: uses timings.prompt_n + cache_n when usage is missing; usage wins when present', () => {
    assert.strictEqual(tb.calibrate(4, { timings: { prompt_n: 500, cache_n: 500 }, promptChars: 3000 }), 3.5);   // (4 + 3) / 2
    assert.strictEqual(tb.calibrate(4, { timings: { prompt_n: 1000 }, promptChars: 3000 }), 3.5);
    assert.strictEqual(tb.calibrate(4, { promptTokensReported: 750, timings: { prompt_n: 1, cache_n: 1 }, promptChars: 3000 }), 4);   // usage 4.0 chars/token
    assert.strictEqual(tb.calibrate(4, { timings: { prompt_n: 'x' }, promptChars: 3000 }), 4);
    assert.strictEqual(tb.calibrate(4, { promptChars: 3000 }), 4);
  });
  test('localMargin: max(5% of the window, 1024 tokens) replaces a smaller margin, never stacks, keeps a larger one', () => {
    assert.strictEqual(tb.localMargin(8000, 0.06), 0.128);          // 1024 / 8000 beats 6%
    assert.strictEqual(tb.localMargin(160000, 0.06), 0.06);         // 5% is smaller than the margin already there
    assert.strictEqual(tb.localMargin(160000, 0.02), 0.05);         // 5% of the window replaces a smaller margin
    assert.strictEqual(tb.localMargin(8000, 0.2), 0.2);             // a widened margin (after a refusal) stays
    const base = { messages: [{ role: 'user', content: 'x'.repeat(4 * 3000) }], turnStart: 0, systemTokens: 0, window: 8000, reserve: 4000, minReserve: 256, charsPerToken: 4 };
    // prompt 3004 + 4000 = 7004: fits at margin 0.06 (7520), not with the 1024-token headroom (6976)
    assert.strictEqual(tb.fitTurn({ ...base, margin: 0.06 }).estimate <= 7520, true);
    assert.strictEqual(tb.fitTurn({ ...base, margin: tb.localMargin(8000, 0.06) }).reserveLowered, undefined);
    assert.strictEqual(tb.fitTurn({ ...base, margin: tb.localMargin(8000, 0.06) }).reserve < 4000, true);
    assert.strictEqual(tb.fitTurn({ ...base, margin: 0.06 }).reserve, 4000);
  });
});

describe('replyFloor', () => {
  test('4096, a tenth of a small window, or half of a small own reserve', () => {
    assert.strictEqual(tb.replyFloor(131072, 32768), 4096);
    assert.strictEqual(tb.replyFloor(32768, 8192), 3276);
    assert.strictEqual(tb.replyFloor(8000, 2000), 800);
    assert.strictEqual(tb.replyFloor(32768, 2000), 1000);
  });
  test('0 when the window or the reserve is missing, zero or not a number', () => {
    for (const [w, r] of [[0, 1000], [8000, 0], [undefined, 1000], [8000, undefined], [NaN, 5], [8000, -3], [null, null]]) assert.strictEqual(tb.replyFloor(w, r), 0);
  });
});
