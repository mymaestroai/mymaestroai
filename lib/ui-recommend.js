/**
 * ui-recommend.js: the recommendation line every approval card shows, and the mark on the button it recommends. One file for
 * the desktop page, the phone page and Simple mode (same function, same words).
 *
 * The hub's payload (lib/recommend.js) is rec = { choice, label, why } or null / missing.
 *
 *   text(rec)             "Recommended: <label>. <why>" (no doubled full stop), or "No recommendation given"
 *   el(rec, doc)          div.mm-rec (role note): "Recommended:" in bold, then the label and the why; or div.mm-rec.mm-rec-none
 *                         "No recommendation given". Built with textContent only: the payload's words are never markup.
 *   mark(buttons, rec)    the one button whose option value equals rec.choice gets class mm-recommended and
 *                         aria-description "Recommended"; the others get nothing. The value is the data-label (or data-value /
 *                         data-choice) the page already puts on its buttons, else the button's trimmed text. Returns the marked
 *                         button or null.
 *   WHY_MAX               200: a longer why is cut at a word boundary with an ellipsis
 *
 * It adds its own small <style id="mm-rec-style"> once (line and button mark use the page's --accent with a fallback), so no
 * page CSS is needed. Browser: window.hubRecommend. Node (tests): module.exports.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.hubRecommend = api;
})(typeof window !== 'undefined' ? window : null, function (rootWin) {
  'use strict';
  const WHY_MAX = 200;
  const NONE = 'No recommendation given';
  const STYLE_ID = 'mm-rec-style';
  const CSS = [
    '.mm-rec { margin: 8px 0; padding: 4px 0 4px 10px; border-left: 3px solid var(--accent, #3D7BFF); font-size: 0.92em; line-height: 1.4; color: inherit; overflow-wrap: anywhere; }',
    '.mm-rec.mm-rec-none { border-left-color: transparent; opacity: 0.7; }',
    '.mm-rec strong { font-weight: 700; }',
    '.mm-recommended { outline: 2px solid var(--accent, #3D7BFF); outline-offset: 1px; font-weight: 700; }',
  ].join('\n');

  function cleanWhy(v) {
    const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
    if (s.length <= WHY_MAX) return s;
    const room = s.slice(0, WHY_MAX - 1);
    const sp = room.lastIndexOf(' ');
    return (sp > WHY_MAX * 0.5 ? room.slice(0, sp) : room).replace(/[\s.,;:!?-]+$/, '') + '…';
  }
  /** The usable parts of a recommendation, or null (no choice or no words to show). */
  function parts(rec) {
    if (!rec || typeof rec !== 'object') return null;
    const choice = typeof rec.choice === 'string' ? rec.choice.trim() : '';
    const label = (typeof rec.label === 'string' && rec.label.trim()) || choice;
    if (!choice || !label) return null;
    return { choice, label, why: cleanWhy(rec.why) };
  }
  /** "<label>. <why>" with no doubled full stop. */
  function body(p) {
    const head = /[.!?…]$/.test(p.label) ? p.label : p.label + '.';
    return p.why ? head + ' ' + p.why : head;
  }
  function text(rec) {
    const p = parts(rec);
    return p ? 'Recommended: ' + body(p) : NONE;
  }
  function ensureStyle(doc) {
    try {
      if (!doc || typeof doc.createElement !== 'function') return;
      if (typeof doc.getElementById === 'function' && doc.getElementById(STYLE_ID)) return;
      const host = doc.head || doc.documentElement;
      if (!host || typeof host.appendChild !== 'function') return;
      const st = doc.createElement('style');
      st.id = STYLE_ID;
      st.textContent = CSS;
      host.appendChild(st);
    } catch { /* the line still reads without the style */ }
  }
  function el(rec, doc) {
    const d = doc || (rootWin && rootWin.document) || null;
    if (!d || typeof d.createElement !== 'function') return null;
    ensureStyle(d);
    const p = parts(rec);
    const box = d.createElement('div');
    box.setAttribute('role', 'note');
    if (!p) {
      box.className = 'mm-rec mm-rec-none';
      box.textContent = NONE;
      return box;
    }
    box.className = 'mm-rec';
    const b = d.createElement('strong');
    b.textContent = 'Recommended:';
    box.appendChild(b);
    box.appendChild(d.createTextNode(' ' + body(p)));
    return box;
  }
  function valueOf(btn) {
    if (!btn) return '';
    const get = (n) => (typeof btn.getAttribute === 'function' ? btn.getAttribute(n) : null);
    for (const n of ['data-label', 'data-value', 'data-choice']) {
      const v = get(n);
      if (v != null && String(v).trim()) return String(v).trim();
    }
    return String(btn.textContent == null ? '' : btn.textContent).trim();
  }
  function mark(buttons, rec) {
    const p = parts(rec);
    const list = !buttons ? [] : (typeof buttons.length === 'number' ? Array.prototype.slice.call(buttons) : [buttons]);
    const want = p ? p.choice.toLowerCase() : null;
    let hit = null;
    for (const btn of list) {
      if (!btn) continue;
      const on = want !== null && !hit && valueOf(btn).toLowerCase() === want;
      if (on) {
        hit = btn;
        if (btn.classList) btn.classList.add('mm-recommended');
        btn.setAttribute('aria-description', 'Recommended');
      } else {
        if (btn.classList) btn.classList.remove('mm-recommended');
        if (typeof btn.removeAttribute === 'function') btn.removeAttribute('aria-description');
      }
    }
    return hit;
  }
  /** The default words of the hub-made cards (one place, so both pages read the same). */
  const DEFAULTS = {
    teamOffer: 'It only shows the plan; nothing changes until you approve it.',
    searchOffer: "Without one, agents' web searches come back thin or empty.",
    teamCard: 'Each helper only uses a model when you give it work, and you can remove any of them later.',
    modelOffer: "The suggested model suits this agent's work better.",
    modelGroups: 'The newer model does the same work better.',
  };
  /** A model offer's own why as one sentence of at most WHY_MAX characters, or the default when it has none. */
  function oneSentence(v, fallback) {
    const s = cleanWhy(v);
    if (!s) return fallback;
    const m = /^(.+?[.!?])(\s|$)/.exec(s);
    return cleanWhy(m ? m[1] : s);
  }
  return { text, el, mark, oneSentence, DEFAULTS, WHY_MAX, NONE, CSS };
});
