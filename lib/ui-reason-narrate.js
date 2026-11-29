'use strict';
/**
 * ui-reason-narrate.js — reads an agent's streaming reasoning aloud, sentence by sentence, fast, keeping up with the
 * stream (browser: window.ReasonNarrate; Node tests load it with fake deps).
 *
 *   createChunker()   incremental sentence splitter: push(text) -> complete pieces, flush(), reset()
 *   pickNext(...)     the keep-up rule: when the oldest waiting sentence is too old, jump to the newest
 *   loadPrefs / savePrefs / prefsKey   the on/off switch and the speed, kept per user
 *   createNarrator(deps)   the controller: feed / toggle / stop / isNarrating / label / prefs / setSpeed / stats
 *
 * createNarrator never touches window or document: the page hands it speak, prefetch, stopPlayback and the rest.
 */
(function () {
  const DEFAULT_SPEED = 1.6;
  const SPEEDS = [1.25, 1.6, 2];
  const MAX_LAG_MS = 4000;
  const MAX_SENTENCE = 300;
  const LOG_KEEP = 2000;

  // A '.' right after one of these words does not end a sentence.
  const ABBREVIATIONS = new Set(['e.g', 'i.e', 'mr', 'mrs', 'ms', 'dr', 'st', 'prof', 'jr', 'sr', 'vs', 'etc']);
  const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
  const HEADING = /^\s{0,3}#{1,6}(\s|$)/;
  const LIST_ITEM = /^\s*([-*+]|\d+[.)])(\s|$)/;
  const BOLD_ONLY = /^\s*(\*\*|__)\S[^\n]*?\S(\*\*|__)\s*$/;
  const isSpace = (c) => c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f' || c === '\v';

  /** Tidy a raw piece: inner whitespace runs become one space, trimmed. '' means nothing to say. */
  function tidy(s) { return String(s).replace(/\s+/g, ' ').trim(); }

  function createChunker() {
    let buf = '';        // starts at a line start, always
    let start = 0;       // where the unfinished piece begins inside buf
    let fence = null;    // { ch, len, openDone } while inside a fenced code block

    function emit(out, raw) { const t = tidy(raw); if (t) out.push(t); }

    // Is the line before index i a heading, list item or bold-only line?
    function lineEndsPiece(i) {
      const line = buf.slice(buf.lastIndexOf('\n', i - 1) + 1, i);
      return HEADING.test(line) || LIST_ITEM.test(line) || BOLD_ONLY.test(line);
    }

    // Finds the next thing to do from `start`: { fence: at } | { end, next } | null.
    function scan() {
      for (let i = start; i < buf.length; i++) {
        const c = buf[i];
        if ((i === 0 || buf[i - 1] === '\n') && (c === '`' || c === '~' || c === ' ') && FENCE_OPEN.test(buf.slice(i, i + 12))) {
          return { fence: i };
        }
        if (c === '\n') {
          if (i > start && lineEndsPiece(i)) return { end: i, next: i + 1 };
          let j = i + 1;
          while (j < buf.length && (buf[j] === ' ' || buf[j] === '\t')) j++;
          if (j >= buf.length) return null;            // cannot tell yet
          if (buf[j] === '\n') return { end: i, next: j + 1 };
          // the next line starts a heading, a list item or a bold line: this line is a piece of its own
          if (i > start) {
            if (buf.length - j < 3) return null;          // cannot tell yet
            if (/^(#{1,6}\s|[-*+]\s|\d+[.)]\s|\*\*|__)/.test(buf.slice(j, j + 8))) return { end: i, next: i + 1 };
          }
          continue;
        }
        if (c === '.' || c === '!' || c === '?') {
          let j = i;
          while (j + 1 < buf.length && '.!?'.includes(buf[j + 1])) j++;
          let k = j + 1;
          while (k < buf.length && '"\')]'.includes(buf[k])) k++;
          if (k >= buf.length) return null;            // terminator at the end: more may come
          if (!isSpace(buf[k])) { i = k - 1; continue; }
          if (c === '.' && j === i) {
            const before = buf.slice(0, i);
            const word = (before.match(/[A-Za-z.]+$/) || [''])[0].toLowerCase();
            if (ABBREVIATIONS.has(word)) { i = k - 1; continue; }
            if (/^\s*\d+$/.test(before.slice(before.lastIndexOf('\n') + 1))) { i = k - 1; continue; }
          }
          return { end: k, next: k };
        }
      }
      return null;
    }

    // Splits an over-long unfinished piece at a comma, semicolon or space inside the first MAX_SENTENCE chars.
    function longSplit(out) {
      const win = buf.slice(start, start + MAX_SENTENCE);
      let cut = -1;
      const strong = Math.max(win.lastIndexOf(', '), win.lastIndexOf('; '));
      if (strong > MAX_SENTENCE * 0.3) cut = strong + 1;
      else { const sp = win.lastIndexOf(' '); cut = sp > 0 ? sp : MAX_SENTENCE; }
      emit(out, win.slice(0, cut));
      start += cut;
    }

    // Drops what is already emitted, keeping buf starting at a line start.
    function trim() {
      if (start === 0) return;
      const ls = buf.lastIndexOf('\n', start - 1) + 1;
      buf = buf.slice(ls);
      start -= ls;
    }

    function drain() {
      const out = [];
      for (;;) {
        if (fence) {
          let closed = false;
          for (;;) {
            const nl = buf.indexOf('\n');
            if (nl < 0) break;
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (!fence.openDone) { fence.openDone = true; continue; }
            const m = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/.exec(line);
            if (m && m[1][0] === fence.ch && m[1].length >= fence.len) { closed = true; break; }
          }
          if (!closed) break;
          fence = null; start = 0;
          out.push('code.');
          continue;
        }
        const r = scan();
        if (r && r.fence !== undefined) {
          emit(out, buf.slice(start, r.fence));
          buf = buf.slice(r.fence); start = 0;
          const m = FENCE_OPEN.exec(buf);
          fence = { ch: m[1][0], len: m[1].length, openDone: false };
          continue;
        }
        if (r) {
          if (r.end - start > MAX_SENTENCE) { longSplit(out); continue; }
          emit(out, buf.slice(start, r.end));
          start = r.next;
          continue;
        }
        if (buf.length - start > MAX_SENTENCE) { longSplit(out); continue; }
        break;
      }
      if (!fence) trim();
      return out;
    }

    return {
      push(text) { buf += String(text == null ? '' : text); return drain(); },
      flush() {
        const out = drain();
        if (fence) out.push('code.');
        else emit(out, buf.slice(start));
        buf = ''; start = 0; fence = null;
        return out;
      },
      reset() { buf = ''; start = 0; fence = null; },
    };
  }

  /** Which waiting sentence to say next. queue: [{ text, at }] oldest first. */
  function pickNext(queue, now, maxLagMs) {
    if (!queue || !queue.length) return null;
    if (now - queue[0].at > maxLagMs) return { index: queue.length - 1, skipped: queue.length - 1 };
    return { index: 0, skipped: 0 };
  }

  function prefsKey(who) { return 'hub-narrate:' + (who || 'me'); }

  // The speed is kept per person on the device (storage = localStorage); the on switch only in the tab that pressed
  // Narrate (tabStorage = sessionStorage), so another tab or device never starts talking by itself. Without a tabStorage
  // the on switch is kept in storage too (tests).
  function loadPrefs(storage, who, tabStorage) {
    const out = { on: false, speed: DEFAULT_SPEED };
    try {
      const o = JSON.parse(storage.getItem(prefsKey(who)));
      if (o && SPEEDS.includes(o.speed)) out.speed = o.speed;
      if (!tabStorage && o && o.on === true) out.on = true;
    } catch { /* defaults */ }
    try { if (tabStorage && tabStorage.getItem(prefsKey(who) + ':tab') === 'on') out.on = true; } catch { /* off */ }
    return out;
  }

  function savePrefs(storage, who, prefs, tabStorage) {
    try { storage.setItem(prefsKey(who), JSON.stringify(tabStorage ? { speed: prefs.speed } : { on: !!prefs.on, speed: prefs.speed })); } catch { /* ignore */ }
    try { if (tabStorage) tabStorage.setItem(prefsKey(who) + ':tab', prefs.on ? 'on' : 'off'); } catch { /* ignore */ }
  }

  // The fastest each voice really reads (the server caps every request at 2x; ElevenLabs takes at most 1.2x; Google's
  // voices have no speed setting). An unknown engine is treated like the local one.
  const ENGINE_MAX = { local: 2, openai: 2, elevenlabs: 1.2, google: 1, device: 2 };
  function maxSpeedFor(engine) { return Object.prototype.hasOwnProperty.call(ENGINE_MAX, engine) ? ENGINE_MAX[engine] : ENGINE_MAX.local; }
  /** The speeds a chooser offers for a voice whose top speed is max: [] when it has only normal speed. */
  function speedChoices(max) {
    const m = Number(max) || 1;
    if (m <= 1) return [];
    const out = SPEEDS.filter((v) => v <= m);
    if (!out.includes(m) && m < SPEEDS[SPEEDS.length - 1]) out.push(m);
    return out;
  }
  /** The speed really used: the chosen one, at most the voice's top speed. */
  function effectiveSpeed(chosen, max) { const m = Number(max) || 1; return Math.min(SPEEDS.includes(chosen) ? chosen : DEFAULT_SPEED, m); }

  function createNarrator(deps) {
    const d = deps || {};
    const now = () => (typeof d.now === 'function' ? d.now() : Date.now());
    const prefsNow = loadPrefs(d.storage, d.who, d.tabStorage);
    const speedFor = (agent) => { let m = 2; try { if (d.maxSpeed) m = d.maxSpeed(agent); } catch { m = 2; } return effectiveSpeed(prefsNow.speed, m); };
    // a voice call turns Narrate off in this tab: it never comes back by itself after the call
    const callOff = () => { prefsNow.on = false; save(); };
    const stats = [];
    let target = null;   // { gen, msgId, chatId, chunker, consumed, queue, live, closing, speaking, wake, pref* }
    let gen = 0;

    const changed = () => { try { if (d.onChange) d.onChange(); } catch { /* ignore */ } };
    const save = () => savePrefs(d.storage, d.who, prefsNow, d.tabStorage);
    const cut = (t) => { if (t.speaking) { try { d.stopPlayback(); } catch { /* ignore */ } } };
    const wake = (t) => { const w = t.wake; t.wake = null; if (w) w(); };

    function endTarget(t) {
      if (!t || t.ended) return;
      t.ended = true; t.queue = [];
      if (target === t) target = null;
      wake(t);
      changed();
    }

    function addPieces(t, pieces) {
      for (const raw of pieces) {
        let text = '';
        try { text = String(d.clean(raw) || '').trim(); } catch { text = ''; }
        if (text) t.queue.push({ text, at: now(), total: t.consumed });
      }
    }

    // Ask the page to fetch the next sentence's audio while the current one plays.
    function maybePrefetch(t) {
      if (!d.prefetch || !t.speaking || t.ended || target !== t) return;
      const head = t.queue[0];
      if (!head) return;
      if (t.live && now() - head.at >= MAX_LAG_MS) return;
      const sp = speedFor(t.agent);
      if (t.prefText === head.text && t.prefSpeed === sp) return;
      try {
        const p = d.prefetch(t.agent, head.text, sp);
        if (!p) return;
        const pr = Promise.resolve(p);
        pr.catch(() => {});
        t.prefText = head.text; t.prefSpeed = sp; t.prefP = pr;
      } catch { /* no prefetch */ }
    }

    async function run(t) {
      while (target === t && !t.ended) {
        const p = pickNext(t.queue, now(), t.live ? MAX_LAG_MS : Infinity);
        if (!p) {
          if (t.closing) break;
          await new Promise((r) => { t.wake = r; });
          continue;
        }
        const item = t.queue[p.index];
        t.queue.splice(0, p.index + 1);
        const entry = { msgId: t.msgId, lagMs: now() - item.at, skipped: p.skipped, chars: item.text.length, behind: Math.max(0, t.consumed - item.total) };
        stats.push(entry);
        if (stats.length > LOG_KEEP) stats.shift();
        try { if (d.log) d.log(entry); } catch { /* ignore */ }
        const speed = speedFor(t.agent);
        const pre = (t.prefText === item.text && t.prefSpeed === speed) ? t.prefP : undefined;   // a sound made at another speed is never played
        t.prefText = null; t.prefP = null;
        let ok = false;
        t.speaking = true;
        try {
          const sp = d.speak(t.agent, item.text, { speed, pre });
          maybePrefetch(t);
          ok = !!(await sp);
        } catch { ok = false; }
        t.speaking = false;
        if (target !== t || t.ended) return;   // we ended it (stop, toggle, reasoning ended and replaced)
        if (d.inCall && d.inCall()) { callOff(); break; }
        if (!ok) break;                        // other audio took over
      }
      endTarget(t);
    }

    function begin(msgId, chatId) {
      if (target) { cut(target); endTarget(target); }
      const t = { gen: ++gen, msgId, chatId, chunker: createChunker(), consumed: 0, queue: [], live: true, closing: false,
        speaking: false, wake: null, ended: false, prefText: null, prefP: null, prefSpeed: 0, agent: '' };
      try { t.agent = d.agentOf(chatId); } catch { t.agent = ''; }
      target = t;
      changed();
      return t;
    }

    function startLoop(t) { run(t).catch(() => endTarget(t)); }

    function ingest(t, st) {
      const total = st.total, text = st.text || '';
      if (total < t.consumed) t.consumed = total;
      else if (total > t.consumed) {
        const n = total - t.consumed;
        const add = text.slice(Math.max(0, text.length - n));
        t.consumed = total;
        if (st.live) addPieces(t, t.chunker.push(add));
      }
      if (d.inCall && d.inCall()) { cut(t); callOff(); endTarget(t); return; }
      if (!d.isWatched(t.msgId, st.chatId)) { cut(t); endTarget(t); return; }
      if (!st.live && t.live) {
        t.live = false; t.closing = true; t.queue = []; t.chunker.reset();
      }
      maybePrefetch(t);
      wake(t);
    }

    return {
      feed(msgId, st) {
        try {
          if (!st) return;
          if (!prefsNow.on && !target) return;
          if (target && target.msgId === msgId) { ingest(target, st); return; }
          if (prefsNow.on && (!target || st.live) && st.live && d.isWatched(msgId, st.chatId) && !(d.inCall && d.inCall()) && !d.notReady()) {
            const t = begin(msgId, st.chatId);
            t.consumed = st.total - (st.text || '').length;
            startLoop(t);
            ingest(t, st);
          }
        } catch { if (target) endTarget(target); }
      },

      toggle(msgId, st) {
        try {
          if (target && target.msgId === msgId) {
            const t = target;
            endTarget(t);
            try { d.stopPlayback(); } catch { /* ignore */ }
            prefsNow.on = false; save(); changed();
            return { on: false };
          }
          const nr = d.notReady();
          if (nr) return { on: false, blocked: nr };
          if (d.inCall && d.inCall()) return { on: false, blocked: 'Narration is off during a voice call.' };
          st = st || { text: '', total: 0, live: false };
          prefsNow.on = true; save();
          const t = begin(msgId, st.chatId);
          const text = st.text || '';
          t.consumed = st.total;
          if (st.live) {
            const pieces = t.chunker.push(text);
            // only the newest complete sentence is kept
            for (let i = pieces.length - 1; i >= 0; i--) {
              const before = t.queue.length;
              addPieces(t, [pieces[i]]);
              if (t.queue.length > before) break;
            }
          } else {
            t.live = false; t.closing = true;
            addPieces(t, t.chunker.push(text).concat(t.chunker.flush()));
          }
          startLoop(t);
          return { on: true };
        } catch { if (target) endTarget(target); return { on: false }; }
      },

      stop() { try { if (target) { cut(target); endTarget(target); } } catch { /* ignore */ } },
      isNarrating(msgId) { return !!target && target.msgId === msgId; },
      label(msgId) { return target && target.msgId === msgId ? 'Stop narrating' : 'Narrate'; },
      prefs() { return { on: prefsNow.on, speed: prefsNow.speed }; },
      setSpeed(v) { if (!SPEEDS.includes(v)) return; prefsNow.speed = v; save(); changed(); },
      stats() { return stats.slice(); },
    };
  }

  // ── The control, the same on every page (desktop card, enlarged view, phone, Simple) ──
  const LABEL_ON = 'Stop narrating', LABEL_OFF = 'Narrate';
  const speedText = (v) => String(v).replace(/^(\d)$/, '$1') + 'x';
  /**
   * paintControl({ head, before, below, msgId, narrator, max, doc }): the Narrate button in `head` (before the element
   * `before`, else at its end) and, while this message is narrated, the speed row right after `below` (default head):
   * "Speed" with the speeds this voice really does (speedChoices(max)), the one in use marked, or "This voice reads at
   * normal speed only." A choice takes effect from the next sentence. Returns the button.
   */
  function paintControl(o) {
    const doc = o.doc || (typeof document !== 'undefined' ? document : null);
    if (!doc || !o.head) return null;
    let b = o.head.querySelector('.rs-narrate');
    if (!b) {
      b = doc.createElement('button');
      b.type = 'button'; b.className = 'rs-narrate';
      b.title = 'Read the reasoning aloud as it is written';
      const before = o.before && o.before.parentNode === o.head ? o.before : null;
      o.head.insertBefore(b, before);
    }
    const on = !!(o.narrator && o.narrator.isNarrating(o.msgId));
    const label = on ? LABEL_ON : LABEL_OFF;
    if (b.textContent !== label) b.textContent = label;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
    const below = o.below || o.head, host = below.parentNode;
    if (!host) return b;
    let row = host.querySelector(':scope > .rs-narrate-speed');
    if (!on) { if (row) row.remove(); return b; }
    const note = host.querySelector(':scope > .rs-narrate-note');
    if (note) note.remove();
    const choices = speedChoices(o.max), used = effectiveSpeed(o.narrator.prefs().speed, o.max);
    const key = choices.join(',') + '|' + used;
    if (row && row.dataset.key === key) return b;
    if (!row) { row = doc.createElement('div'); row.className = 'rs-narrate-speed'; below.after(row); }
    row.dataset.key = key;
    row.textContent = '';
    if (!choices.length) { row.textContent = 'This voice reads at normal speed only.'; return b; }
    const lab = doc.createElement('span'); lab.className = 'rs-narrate-speed-label'; lab.textContent = 'Speed'; row.appendChild(lab);
    for (const v of choices) {
      const c = doc.createElement('button');
      c.type = 'button'; c.className = 'rs-narrate-rate'; c.textContent = speedText(v);
      c.setAttribute('aria-pressed', String(v === used));
      c.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); o.narrator.setSpeed(v); });
      row.appendChild(c);
    }
    return b;
  }
  /** showNote({ below, text, action: { label, run } | null, doc }): the one plain sentence when voice is not ready. */
  function showNote(o) {
    const doc = o.doc || (typeof document !== 'undefined' ? document : null);
    const host = o.below && o.below.parentNode;
    if (!doc || !host) return null;
    let note = host.querySelector(':scope > .rs-narrate-note');
    if (!note) { note = doc.createElement('div'); note.className = 'rs-narrate-note'; o.below.after(note); }
    note.textContent = String(o.text || '') + ' ';
    if (o.action && o.action.label) {
      const go = doc.createElement('button');
      go.type = 'button'; go.className = 'rs-narrate-go'; go.textContent = o.action.label;
      go.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); note.remove(); try { o.action.run(); } catch { /* the page's own action */ } });
      note.appendChild(go);
    }
    return note;
  }

  const api = { DEFAULT_SPEED, SPEEDS, MAX_LAG_MS, MAX_SENTENCE, ENGINE_MAX, createChunker, pickNext, prefsKey, loadPrefs, savePrefs, maxSpeedFor, speedChoices, effectiveSpeed, createNarrator, paintControl, showNote, LABEL_ON, LABEL_OFF };
  if (typeof window !== 'undefined') window.ReasonNarrate = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
