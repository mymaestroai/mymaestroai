'use strict';
// Fits one model call's messages into the model's context window (pure, no I/O): shrinks this turn's old tool
// results first, then older history, then lowers the reply allowance. The caller sends the result; the saved
// transcript is never touched.

const IMAGE_CHARS = 1000;

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(p => (p && typeof p === 'object' && p.type && p.type !== 'text' ? '' : (typeof p === 'string' ? p : (p && p.text) || ''))).join('');
}

function charsOf(m) {
  let n = 0;
  if (typeof m.content === 'string') n += m.content.length;
  else if (Array.isArray(m.content)) {
    for (const p of m.content) {
      if (typeof p === 'string') n += p.length;
      else if (p && typeof p === 'object') n += (p.type && p.type !== 'text' && p.type !== 'tool_result') ? IMAGE_CHARS : String(p.text || '').length;
    }
  }
  if (m.tool_calls) { try { n += JSON.stringify(m.tool_calls).length; } catch {} }
  return n;
}

function fitTurn(opts = {}) {
  const {
    messages = [], turnStart = 0, systemTokens = 0, window = 0, reserve = 0,
    minReserve = 1024, charsPerToken = 4, margin = 0.06, keepLastResults = 2,
  } = opts;
  const cpt = charsPerToken > 0 ? charsPerToken : 4;
  const usable = Math.floor(window * (1 - margin));
  const est = (m) => Math.ceil(charsOf(m) / cpt) + 4;
  const changes = { trimmedResults: 0, droppedHistory: 0, shrunkResults: 0, reserveLowered: false, lastResultCut: 0 };
  let list = messages.map(m => ({ ...m }));
  let start = Math.max(0, Math.min(turnStart, list.length));
  let res = reserve;
  const total = () => systemTokens + list.reduce((s, m) => s + est(m), 0);
  const fits = () => total() + res <= usable;
  const done = (ok) => ({ messages: list, reserve: res, fits: ok, estimate: total() + res, changes });
  if (fits()) return done(true);

  // 1. This turn's tool results, oldest first, except the last few: long ones become head + tail.
  const toolIdx = [];
  for (let i = start; i < list.length; i++) if (list[i].role === 'tool') toolIdx.push(i);
  const step1 = toolIdx.slice(0, Math.max(0, toolIdx.length - keepLastResults));
  for (const i of step1) {
    const t = textOf(list[i].content);
    if (t.length > 1200) {
      list[i].content = `[result trimmed: ${t.length} chars; start: ${t.slice(0, 600)} … end: ${t.slice(-300)}]`;
      changes.trimmedResults++;
      if (fits()) return done(true);
    }
  }

  // 2. Older history, oldest first, in groups (an assistant with tool_calls goes with its results).
  {
    const keepSystem = list.length > 0 && list[0].role === 'system';
    let i = keepSystem ? 1 : 0;
    while (i < start && !fits()) {
      let end = i + 1;
      if (list[i].role === 'assistant' && list[i].tool_calls && list[i].tool_calls.length) {
        while (end < start && list[end].role === 'tool') end++;
      } else if (list[i].role === 'tool') {
        while (end < start && list[end].role === 'tool') end++;   // an orphaned run of results
      }
      const n = end - i;
      list.splice(i, n);
      start -= n;
      changes.droppedHistory += n;
    }
    if (fits()) return done(true);
  }

  // 3. All of this turn's results but the last one: a short head only.
  {
    const idx = [];
    for (let i = start; i < list.length; i++) if (list[i].role === 'tool') idx.push(i);
    for (const i of idx.slice(0, -1)) {
      const t = textOf(list[i].content);
      const short = `[result trimmed: ${t.length} chars; start: ${t.slice(0, 200)}]`;
      if (short.length < t.length) {
        list[i].content = short;
        changes.shrunkResults++;
        if (fits()) return done(true);
      }
    }
  }

  // 4. Lower the reply allowance, down to minReserve.
  {
    const room = usable - total();
    const lowered = Math.min(res, Math.max(minReserve, room));
    if (lowered < res) { res = lowered; changes.reserveLowered = true; }
  }
  if (fits()) return done(true);

  // 5. Cut the newest tool result itself when it alone is larger than the room left: keep its first
  //    part (as long as the room allows; at least 200 chars whenever the room allows 200) plus a note
  //    with the total size. Never touches this turn's user message or the system message. Only runs
  //    when something can still fit (e.g. system + minReserve < usable).
  {
    let lastIdx = -1;
    for (let i = start; i < list.length; i++) if (list[i].role === 'tool') lastIdx = i;
    if (lastIdx >= 0) {
      const t = textOf(list[lastIdx].content);
      const others = systemTokens + res + list.reduce((s, m, i) => i === lastIdx ? s : s + est(m), 0);
      // Only when the request can still fit at all: if even an empty last result does not fit
      // (e.g. the system prompt alone is too big), nothing helps and fits:false is the answer.
      if (t.length > 0 && others + 4 < usable) {
        const note = `\n[result trimmed to fit the model's memory: ${t.length} chars in total; ask for a smaller part, e.g. with an offset and limit]`;
        // The room is in tokens; the character budget is room * cpt, and kept chars + note must fit in it,
        // so ceil(newChars / cpt) stays within the room and the cut result fits by construction.
        const budget = Math.floor((usable - 4 - others) * cpt);
        // Keep as long as the room allows (at least 200 whenever the room allows 200 + the note). Only cut
        // when the result would actually get shorter.
        const keep = Math.max(0, budget - note.length);   // 200 or more whenever the budget allows 200 + the note
        const cut = Math.min(t.length - 1, keep);
        if (cut + note.length < t.length) {
          list[lastIdx].content = t.slice(0, cut) + note;
          changes.lastResultCut = 1;
          if (fits()) return done(true);
        }
      }
    }
  }
  return done(fits());
}

function calibrate(prevRatio, report = {}) {
  let tokens = Number(report.promptTokensReported);
  // No usage from the provider: llama.cpp's own count on its last chunk (timings.prompt_n evaluated now + timings.cache_n reused).
  const tm = report.timings;
  if (!(tokens > 0) && tm && typeof tm === 'object' && Number.isFinite(tm.prompt_n)) tokens = tm.prompt_n + (Number.isFinite(tm.cache_n) ? tm.cache_n : 0);
  const chars = Number(report.promptChars);
  if (!(tokens > 0) || !(chars > 0)) return prevRatio;
  const r = Math.min(6, Math.max(2.2, chars / tokens));
  return Number.isFinite(prevRatio) && prevRatio > 0 ? (prevRatio + r) / 2 : r;
}

function isContextOverflow(errorOrText) {
  let s = '';
  if (typeof errorOrText === 'string') s = errorOrText;
  else if (errorOrText) {
    s = String(errorOrText.message || '');
    for (const k of ['body', 'error', 'detail']) { const v = errorOrText[k]; if (typeof v === 'string') s += ' ' + v; }
  }
  s = s.toLowerCase();
  if (!s) return false;
  // llama.cpp: HTTP 500 {"error":{"code":500,"message":"Context size has been exceeded.","type":"server_error"}}, also mid-stream.
  if (/context size has been exceeded|exceed_context_size/.test(s) || (/context size/.test(s) && /exceed/.test(s))) return true;
  if (/exceeds the available context size|maximum context length is|context_length_exceeded|prompt is too long|too many tokens|exceeds? the context (window|length|size)/.test(s)) return true;
  return /context (size|window|length)/.test(s) && /exceed|too long|too large|too big/.test(s);
}

// A local engine's window is exact and its token count is only estimated here: the fit keeps headroom of max(5% of the window, 1024 tokens)
// for prompt + max_tokens. It replaces the margin when that is smaller (a margin already larger, e.g. widened after a refusal, is kept; never stacked).
function localMargin(window, margin) {
  const w = Number(window);
  const m = Number.isFinite(Number(margin)) ? Number(margin) : 0;
  if (!(w > 0)) return m;
  return Math.max(m, Math.min(0.9, Math.max(0.05, 1024 / w)));
}

// The least reply room a local model should be left with: 4,096 tokens, or a tenth of a small window, and never more than half of what
// the reply asks for (an agent may set a small Max output tokens itself). Below it a thinking model mostly runs out before it answers.
function replyFloor(window, reserve) {
  const w = Number(window), r = Number(reserve);
  if (!(w > 0) || !(r > 0)) return 0;
  return Math.min(4096, Math.floor(w / 10), Math.floor(r / 2));
}

module.exports = { fitTurn, calibrate, isContextOverflow, localMargin, replyFloor };
