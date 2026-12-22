'use strict';
// In-turn auto-recovery for gateway turns (pure, no I/O). When a turn's working memory cannot go on (the request no longer fits the
// window, the engine refuses its size, the model thinks to the limit), the turn clears its messages down to a digest of what this
// reply already did and carries on, on the same model. buildDigest makes the new message list; createRecovery decides how often and
// how softly to try again; stopMessage is what the person reads when it has to give up.

const RESUME_NUDGE = 'Your working memory was cleared to make room. Above is what you already did in this reply. Continue the job from where you stopped. Do not redo finished steps.';
const DIGEST_HEAD = 'Progress so far in this reply (your working memory was cleared to make room):';
const TAIL_HEAD = 'Text already shown to the person (last part):';
const OWN_TEXT = '\n\n[This message\'s own text, after the progress above]:\n';   // separates a digest from the assistant text it rides in front of

const clip = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '…' : s; };
const flat = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const textOf = (content) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(p => (p && typeof p.text === 'string' ? p.text : (p && p.type === 'image_url' ? '[image]' : ''))).join('\n');
  return content == null ? '' : JSON.stringify(content);
};
function msgChars(m) {
  let n = 0;
  try { n = typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content == null ? '' : m.content).length; } catch {}
  if (m.tool_calls) { try { n += JSON.stringify(m.tool_calls).length; } catch {} }
  return n;
}
function estimate(messages, cpt) {
  const c = cpt > 0 ? cpt : 4;
  let t = 0;
  for (const m of messages) t += Math.ceil(msgChars(m) / c) + 4;
  return t;
}

// The complete tool exchanges after turnStart: an assistant message with tool_calls and the tool messages answering all of them.
function collectCalls(messages, turnStart) {
  const calls = [];       // every call in order: { name, args, result, ex }
  const exchanges = [];   // { msgs, complete }
  for (let i = turnStart + 1; i < messages.length; i++) {
    const m = messages[i];
    if (!m || m.role !== 'assistant' || !Array.isArray(m.tool_calls) || !m.tool_calls.length) continue;
    const results = new Map();
    const msgs = [m];
    let j = i + 1;
    while (j < messages.length && messages[j] && messages[j].role === 'tool') { results.set(messages[j].tool_call_id, messages[j]); msgs.push(messages[j]); j++; }
    const complete = m.tool_calls.every(tc => results.has(tc.id));
    const ex = { msgs, complete };
    exchanges.push(ex);
    for (const tc of m.tool_calls) {
      const r = results.get(tc.id);
      calls.push({ name: (tc.function && tc.function.name) || tc.name || '?', args: (tc.function && tc.function.arguments) || '', result: r ? textOf(r.content) : '', hasResult: !!r, ex });
    }
    i = j - 1;
  }
  return { calls, exchanges };
}

// The step lines an earlier digest (a previous recovery) already listed, carried forward so a second recovery does not
// lose them. From every assistant message after turnStart whose string content starts with DIGEST_HEAD, take the numbered
// step lines (stopping at the tail marker); keep the total of their '(earlier steps: N calls)' counts; drop the
// '(full result below)' marker, since those results are not kept again. Returns { lines: [string bodies without number], earlier: number }.
function carriedSteps(messages, turnStart) {
  const lines = [];
  let earlier = 0;
  for (let i = turnStart + 1; i < messages.length; i++) {
    const m = messages[i];
    if (!m || m.role !== 'assistant' || typeof m.content !== 'string' || !m.content.startsWith(DIGEST_HEAD)) continue;
    const parts = m.content.split('\n');
    for (let p = 1; p < parts.length; p++) {
      const l = parts[p];
      if (l === TAIL_HEAD || l === '') break;
      const em = l.match(/^\(earlier steps: (\d+) calls\)$/);
      if (em) { earlier += parseInt(em[1], 10); continue; }
      const sm = l.match(/^\d+\.\s(.*)$/);
      if (!sm) continue;
      let rest = sm[1];
      if (rest.endsWith(' -> (full result below)')) continue;   // that exchange follows the digest in full, so collectCalls lists it again
      lines.push(rest);
    }
  }
  return { lines, earlier };
}

// The text parts of a message's content (a string as is; an array's text parts joined).
const partsText = (content) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(p => (p && typeof p.text === 'string' ? p.text : '')).filter(Boolean).join('\n');
  return '';
};

// The messages the person wrote during this reply (user role after turnStart that are not the hub's own nudges), in order.
// nudges: exact hub texts; isHubText(text): a predicate for hub texts that vary (length notes, tool-image notes).
function personTexts(messages, ts, nudges, isHubText) {
  const hub = new Set([RESUME_NUDGE, ...(Array.isArray(nudges) ? nudges : [])].map(s => String(s).trim()));
  const out = [];
  for (let i = ts + 1; i < messages.length; i++) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    const t = partsText(m.content).trim();
    if (!t) continue;
    if (hub.has(t)) continue;
    if (typeof isHubText === 'function') { let h = false; try { h = !!isHubText(t, m); } catch {} if (h) continue; }
    out.push(t);
  }
  return out;
}

const ADDED = '[Added by the person during this reply]: ';

function buildDigest({ messages, turnStart, visibleText, charsPerToken = 4, budgetTokens, keepVerbatim = 2, nudges = [], isHubText = null }) {
  if (!Array.isArray(messages) || !(budgetTokens > 0)) return { messages: null };
  const ts = turnStart >= 0 && turnStart < messages.length ? turnStart : 0;
  const first = messages[ts];
  if (!first) return { messages: null };
  const cpt = charsPerToken > 0 ? charsPerToken : 4;
  const { calls, exchanges } = collectCalls(messages, ts);
  const text = String(visibleText || '');

  // The request itself, whole, with what the person added during this reply merged in as extra paragraphs.
  const added = personTexts(messages, ts, nudges, isHubText).map(t => `\n\n${ADDED}${t}`).join('');
  let request = { ...first };
  if (added) {
    if (Array.isArray(first.content)) request.content = [...first.content, { type: 'text', text: added.replace(/^\n\n/, '') }];
    else request.content = textOf(first.content) + added;
  }
  // The request is cut only as the very last shrink step, and only a plain string; an array (pictures) is never turned into text.
  const cutRequest = () => {
    if (typeof request.content !== 'string') return null;
    const room = Math.max(200, Math.floor((budgetTokens / 2 - 8) * cpt));
    const full = request.content;
    if (full.length <= room) return null;
    return { ...request, content: full.slice(0, room) + `\n[the rest of this request (${full.length - room} characters) was cut to make room]` };
  };

  // One earlier exchange for context: the messages before the request end with a user message and an assistant text message.
  let pair = null;
  if (ts >= 2) {
    const a = messages[ts - 1], u = messages[ts - 2];
    if (a && u && a.role === 'assistant' && !(Array.isArray(a.tool_calls) && a.tool_calls.length) && typeof a.content === 'string' && a.content.trim() && u.role === 'user') pair = [u, a];
  }

  const carried = carriedSteps(messages, ts);
  const complete = exchanges.filter(e => e.complete);
  const build = (cfg) => {
    const verbatim = cfg.keep > 0 ? complete.slice(-cfg.keep) : [];
    const kept = new Set(verbatim);
    // Carried lines first (already cut at their earlier head/args), then the calls since; the list is renumbered 1..N.
    let lines = [
      ...carried.lines,
      ...calls.map((c) => `${c.name}(${clip(c.args, cfg.args)}) -> ${kept.has(c.ex) ? '(full result below)' : (cfg.head > 0 ? clip(flat(c.result), cfg.head) : '')}`),
    ];
    let earlierCount = carried.earlier;
    if (cfg.lines && lines.length > cfg.lines) { earlierCount += lines.length - cfg.lines; lines = lines.slice(-cfg.lines); }
    let body = DIGEST_HEAD;
    if (earlierCount > 0) body += '\n' + `(earlier steps: ${earlierCount} calls)`;
    if (lines.length) body += '\n' + lines.map((l, i) => `${i + 1}. ${l}`).join('\n');
    if (cfg.tail > 0 && text) body += '\n' + TAIL_HEAD + '\n' + text.slice(-cfg.tail);
    const out = [];
    if (cfg.pair && pair) out.push(pair[0], pair[1]);
    out.push(cfg.cut || request);
    if (verbatim.length) {
      // The digest rides in the first kept assistant message (its tool_calls stay), so user/assistant roles alternate.
      verbatim.forEach((e, idx) => {
        e.msgs.forEach((m, k) => {
          if (idx === 0 && k === 0) {
            let orig = typeof m.content === 'string' ? m.content : (m.content == null ? '' : textOf(m.content));
            if (orig.startsWith(DIGEST_HEAD)) { const b = orig.indexOf(OWN_TEXT); orig = b >= 0 ? orig.slice(b + OWN_TEXT.length) : ''; }   // an earlier digest in front is replaced, not stacked
            out.push({ ...m, content: body + (orig ? OWN_TEXT + orig : '') });
          } else out.push(m);
        });
      });
    } else out.push({ role: 'assistant', content: body });
    out.push({ role: 'user', content: RESUME_NUDGE });
    return out;
  };

  // The shrink steps, in order: the earlier exchange, verbatim exchanges, result heads, args, the list's length, the shown text,
  // and only at the very end a cut of the request itself (a plain string only).
  const cfg = { keep: Math.min(keepVerbatim, complete.length), head: 300, args: 200, lines: 0, tail: 1500, pair: !!pair, cut: null };
  const steps = [];
  if (pair) steps.push(c => { c.pair = false; });
  for (let k = cfg.keep - 1; k >= 0; k--) steps.push(c => { c.keep = k; });
  steps.push(c => { c.head = 120; }, c => { c.head = 0; }, c => { c.args = 60; }, c => { c.lines = 40; }, c => { c.tail = 0; });
  if (typeof request.content === 'string') steps.push(c => { c.cut = cutRequest(); });
  let level = 0;
  let out = build(cfg);
  if (estimate(out, cpt) <= budgetTokens) return { messages: out, level, tokens: estimate(out, cpt), cut: !!cfg.cut };
  for (const step of steps) {
    step(cfg); level++;
    out = build(cfg);
    const t = estimate(out, cpt);
    if (t <= budgetTokens) return { messages: out, level, tokens: t, cut: !!cfg.cut };
  }
  return { messages: null };
}

function createRecovery({ maxInRow = 3, maxTotal = 6 } = {}) {
  const steps = [];   // { sigs: [string], text: boolean }
  let total = 0, inRow = 0, failures = 0, lastFailAt = 0, prior = new Set(), lastTool = null;
  const kinds = [];
  const sigOf = (tc) => `${tc && tc.name}\u0000${typeof (tc && tc.args) === 'string' ? tc.args : JSON.stringify((tc && tc.args) == null ? {} : tc.args)}`;
  return {
    noteStep({ toolCalls = [], text = '' } = {}) {
      const tcs = Array.isArray(toolCalls) ? toolCalls : [];
      steps.push({ sigs: tcs.map(sigOf), text: !!String(text || '').trim() });
      if (tcs.length) lastTool = tcs[tcs.length - 1].name || lastTool;
    },
    progressSince() {
      return steps.slice(lastFailAt).some(s => s.text || s.sigs.some(g => !prior.has(g)));
    },
    // Whether the next onFailure would answer 'recover'; changes nothing.
    canRecover() {
      const row = (failures > 0 && this.progressSince() ? 0 : inRow) + 1;
      return row <= maxInRow && total + 1 <= maxTotal;
    },
    onFailure(kind) {
      const progress = failures > 0 && this.progressSince();
      let row = inRow;
      if (failures > 0 && progress) row = 0;
      row++;
      failures++;
      if (kind && !kinds.includes(kind)) kinds.push(kind);
      prior = new Set(steps.slice(lastFailAt).flatMap(s => s.sigs));   // every call since the previous failure (or the start)
      lastFailAt = steps.length;
      const stop = row > maxInRow || total + 1 > maxTotal;
      inRow = row;
      if (stop) return { action: 'stop', adapt: 'none', count: total, inRow: row };
      total++;
      return { action: 'recover', adapt: row >= 3 ? 'nothink' : row === 2 ? 'low' : 'none', count: total, inRow: row };
    },
    summary() { return { total, steps: steps.length, lastTool, kinds: kinds.slice() }; },
  };
}

const KIND_WORDS = {
  overflow: "the request no longer fit the model's memory",
  refused: "the request no longer fit the model's memory",
  thinking: 'the model thought too long without answering',
  window: "the model ran out of its engine's context window",
  room: 'too little room was left for a reply',
};
function stopMessage({ total = 0, kinds = [], steps = 0, lastTool = null, local = false } = {}) {
  const words = [...new Set((kinds || []).map(k => KIND_WORDS[k] || String(k)))];
  const why = words.length ? ` (${words.join('; ')})` : '';
  if (!(total > 0)) return `I had to stop: even a short summary of this reply no longer fits the model's memory${why}. Done so far in this reply: ${steps} steps${lastTool ? `, last: ${lastTool}` : ''}.${local ? ' Nothing was sent to any other model.' : ''} Send continue to pick up from a fresh start.`;
  return `I stopped after ${total} automatic recoveries${why}. Done so far in this reply: ${steps} steps${lastTool ? `, last: ${lastTool}` : ''}.${local ? ' Nothing was sent to any other model.' : ''} Send continue to pick up from here.`;
}

module.exports = { buildDigest, createRecovery, stopMessage, RESUME_NUDGE, DIGEST_HEAD, TAIL_HEAD, estimate };
