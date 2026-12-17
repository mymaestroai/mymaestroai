/**
 * ui-agent-dot.js — the one helper that decides an agent's dot and the words around it (shared by the pages).
 *
 * dotState({ busy, question, background })  'question' | 'busy' | 'background' | 'free' (question > busy > background > free;
 *                                           background means a number above 0)
 * dotLabel(state, { background, name })     the accessible text of the dot
 * bgLine(n)                                 "Free · 2 in background" (the blue line under a name; dotLabel keeps the full sentence)
 * CLASS                                     { background: 'bg-work' }
 * applyDot(el, state, { background, name }) sets/removes class bg-work and the title / aria-label; never touches other classes
 * headerCount({ working, workers, background }) -> { text, busyPart, bgPart } for the header count
 * phoneChip(names)                          "Hazel, Forge: background work" ('' when none)
 *
 * Linked agents (shared by another install; record.virtual === 'linked', category 'linked'):
 * isLinked(a), peerOf(a) -> peer name, onPeer(a) -> 'on <peer>', onPeerLevel(a) -> 'on <peer> · answers questions' (level answer) / '· answers and reads shared files' (look) / just 'on <peer>' (level unknown), linkedTip(blurb, a) -> blurb + ' (lives on <peer>)',
 * linkedState(a, status, known) -> 'offline' | 'question' | 'busy' | 'idle' | '' and linkedWords(a, status, known) -> its words ('Idle', 'Replying', ...): the one source for a linked agent's list dot and chat header.
 * offlineWords(a, status) -> "offline: <peer> isn't connected" | 'paused' ('' when not offline), isOffline(a, status).
 *
 * No DOM access at load. Browser: window.AgentDot. Node (tests): module.exports.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.AgentDot = api;
})(typeof window !== 'undefined' ? window : null, function () {
  const CLASS = { background: 'bg-work' };
  const num = (n) => { const v = Number(n); return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0; };
  const things = (n) => (n === 1 ? '1 thing' : n + ' things');

  const PREV_TITLE = 'data-bg-prev-title', PREV_ARIA = 'data-bg-prev-aria';
  const SET_TITLE = 'data-bg-set-title', SET_ARIA = 'data-bg-set-aria';   // the label applyDot last wrote
  const NONE = '␀none';   // the element had no such attribute
  const hasAttr = (el, k) => { const v = el.getAttribute(k); return v !== null && v !== undefined; };

  function dotState({ busy, question, background } = {}) {
    if (question) return 'question';
    if (busy) return 'busy';
    return num(background) > 0 ? 'background' : 'free';
  }

  function dotLabel(state, { background } = {}) {
    if (state === 'question') return 'Waiting for your answer';
    if (state === 'busy') return 'Replying';
    if (state === 'background') {
      const n = num(background);
      return n > 0 ? 'Free to talk · ' + things(n) + ' running in the background' : 'Free to talk';
    }
    return 'Free to talk';
  }

  // The owner 2026-11-24 07:48: "Everything should alwasy be consistent." One short line on every list (desktop sidebar, phone, Simple); the full sentence is dotLabel's tooltip / aria-label.
  function bgLine(n) { return 'Free · ' + num(n) + ' in background'; }

  function applyDot(el, state, opts = {}) {
    if (!el) return;
    const can = typeof el.setAttribute === 'function' && typeof el.getAttribute === 'function';
    if (state === 'background') {
      if (el.classList) el.classList.add(CLASS.background);
      const label = dotLabel(state, opts);
      if (typeof el.setAttribute === 'function') {
        // remember what the element said before (once), so leaving the background state can put it back
        const cur = (k) => { const v = el.getAttribute(k); return v === null || v === undefined ? NONE : v; };
        // each attribute on its own: remember it the first time, or again when a caller wrote its own text since our last write
        // (a painter that resets only the title must not make us save our own label as the earlier aria-label)
        if (can) {
          for (const [name, previous, written] of [['title', PREV_TITLE, SET_TITLE], ['aria-label', PREV_ARIA, SET_ARIA]]) {
            const current = cur(name);
            if (!hasAttr(el, previous) || current !== el.getAttribute(written)) el.setAttribute(previous, current);
          }
        }
        el.setAttribute('title', label); el.setAttribute('aria-label', label);
        if (can) { el.setAttribute(SET_TITLE, label); el.setAttribute(SET_ARIA, label); }
      }
    } else {
      if (el.classList) el.classList.remove(CLASS.background);
      if (can && (hasAttr(el, PREV_TITLE) || hasAttr(el, PREV_ARIA))) {
        // put the old text back only where the element still shows the label we wrote; a caller's newer text stays
        const restore = (name, key, setKey) => {
          if (!hasAttr(el, key)) return;
          const v = el.getAttribute(key);
          const mine = el.getAttribute(name) === el.getAttribute(setKey);
          if (mine) { if (v === NONE || v === null || v === undefined) { if (typeof el.removeAttribute === 'function') el.removeAttribute(name); } else el.setAttribute(name, v); }
          if (typeof el.removeAttribute === 'function') { el.removeAttribute(key); el.removeAttribute(setKey); }
        };
        restore('title', PREV_TITLE, SET_TITLE); restore('aria-label', PREV_ARIA, SET_ARIA);
      }
    }
  }

  function headerCount({ working, workers, background } = {}) {
    const busyPart = String(working || '');
    const n = num(background);
    const bgPart = n > 0 ? n + ' with background work' : '';
    const text = busyPart && bgPart ? busyPart + ' · ' + bgPart : (bgPart || busyPart);
    return { text, busyPart, bgPart };
  }

  function phoneChip(names) {
    const list = (Array.isArray(names) ? names : []).map((x) => String(x || '').trim()).filter(Boolean);
    return list.length ? list.join(', ') + ': background work' : '';
  }

  const isLinked = (a) => !!a && a.virtual === 'linked';
  const peerOf = (a) => {
    const p = a && a.linked && a.linked.peer;
    if (p) return String(p);
    const m = /^peer\/(.+)$/.exec(String((a && a.model) || ''));
    return m ? m[1] : 'the other install';
  };
  // The level the owning side actually serves: 'answer' -> 'answers questions', 'look' -> 'answers and reads shared files'; unknown -> ''.
  const levelWords = (a) => {
    const l = a && a.linked && a.linked.level;
    return l === 'answer' ? 'answers questions' : l === 'look' ? 'answers and reads shared files' : '';
  };
  const onPeer = (a) => 'on ' + peerOf(a);   // plain: used inside sentences ("This agent lives on <peer>. Change it there.")
  const onPeerLevel = (a) => onPeer(a) + (levelWords(a) ? ' · ' + levelWords(a) : '');   // the list marker
  const linkedTip = (blurb, a) => (blurb ? String(blurb) : '') + ' (lives on ' + peerOf(a) + (levelWords(a) ? ', ' + levelWords(a) : '') + ')';
  // offline: the status map says so, else the record's own state / modelStatus. 'paused' when the record says so.
  const isOffline = (a, st) => isLinked(a) && !!((st && st.offline) || (a.linked && a.linked.state === 'offline') || a.modelStatus === 'offline');
  const offlineWords = (a, st) => {
    if (!isOffline(a, st)) return '';
    if ((a.linked && a.linked.paused) || (st && st.paused) || (a.linked && a.linked.state === 'paused')) return 'paused';
    return 'offline: ' + peerOf(a) + " isn't connected";
  };

  // ONE state for a linked agent, read by the list rows (desktop and phone) and the chat header, so they never disagree:
  // 'offline' (link down / paused) > 'question' > 'busy' > 'idle' (the hub's status map has an entry or the page knows status).
  // '' for a local agent or when nothing is known yet. Colours: idle green, busy amber, question blue, offline grey.
  const linkedState = (a, st, known) => {
    if (!isLinked(a)) return '';
    if (isOffline(a, st)) return 'offline';
    if (st && st.pendingQuestion) return 'question';
    if (st && st.busy) return 'busy';
    return st || known ? 'idle' : '';
  };
  const linkedWords = (a, st, known) => {
    const s = linkedState(a, st, known);
    return s === 'offline' ? offlineWords(a, st) : s === 'question' ? 'Waiting for your answer' : s === 'busy' ? 'Replying' : s === 'idle' ? 'Idle' : '';
  };

  return { linkedState, linkedWords, isLinked, peerOf, levelWords, onPeer, onPeerLevel, linkedTip, isOffline, offlineWords, dotState, dotLabel, bgLine, applyDot, headerCount, phoneChip, CLASS };
});
