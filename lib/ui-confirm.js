/**
 * ui-confirm.js: the shared in-page confirm card that replaces window.confirm, with the recommendation line (hubRecommend) and the
 * recommended button marked. One file for the desktop page, the phone page and the other pages (every look, Simple mode too).
 *
 *   ask({ title?, question, details?, buttons: [{ value, label, danger? }], recommend: {choice,label,why} | null, cancelValue })
 *        -> Promise<value>. Escape or a click outside the card = cancelValue. Focus starts on the safe (cancel) button; nothing is
 *        pre-selected or pressed for the person.
 *   yesNo(question, { yes: 'Remove', no: 'Cancel', danger, recommend: 'yes' | 'no', why, title?, details? }) -> Promise<boolean>
 *        the drop-in for window.confirm (true = yes). recommend 'yes' / 'no' names the button; the line shows that button's words.
 *        Each button carries data-label = String(value) ('true' / 'false' here), which is what hubRecommend.mark matches.
 *
 * Text only (textContent): the question, details and recommendation are never markup. It injects its own style once
 * (<style id="mm-confirm-style">). Browser: window.hubConfirm. Node (tests): module.exports.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.hubConfirm = api;
})(typeof window !== 'undefined' ? window : null, function (rootWin) {
  'use strict';
  const STYLE_ID = 'mm-confirm-style';
  const CSS = [
    '.mm-confirm-back { position: fixed; inset: 0; z-index: 100000; display: flex; align-items: center; justify-content: center; padding: 16px; background: rgba(0,0,0,0.5); }',
    '.mm-confirm-card { box-sizing: border-box; width: 100%; max-width: 440px; max-height: 90vh; overflow: auto; padding: 18px; border-radius: 12px; background: var(--bg-card, #14171F); color: var(--text, #F3F4F6); border: 1px solid var(--border, #333846); box-shadow: 0 10px 40px rgba(0,0,0,0.4); font: inherit; }',
    '.mm-confirm-title { margin: 0 0 8px; font-size: 1.05em; font-weight: 700; color: var(--text, #F3F4F6); }',
    '.mm-confirm-q { margin: 0 0 8px; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.45; color: var(--text, #F3F4F6); }',
    '.mm-confirm-details { margin: 0 0 8px; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 0.92em; color: var(--text-dim, #9CA3AF); }',
    '.mm-confirm-card .mm-rec { color: var(--text-dim, #9CA3AF); }',
    '.mm-confirm-buttons { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; margin-top: 14px; }',
    '.mm-confirm-buttons button { min-height: 40px; padding: 8px 14px; border-radius: 8px; cursor: pointer; font: inherit; border: 1px solid var(--border-strong, var(--border, #333846)); background: transparent; color: var(--text, #F3F4F6); }',
    '.mm-confirm-buttons button.mm-confirm-danger { border-color: var(--error-fill, #C62828); background: var(--error-fill, #C62828); color: var(--on-color-text, #ffffff); }',
  ].join('\n');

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
    } catch { /* the card still works without the style */ }
  }

  function ask(opts, doc) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const d = doc || (rootWin && rootWin.document) || null;
    const buttons = Array.isArray(o.buttons) ? o.buttons.filter((b) => b && typeof b === 'object') : [];
    const cancelValue = o.cancelValue === undefined ? (buttons.length ? buttons[0].value : false) : o.cancelValue;
    // No page to draw on: answer "cancel" rather than hanging or acting.
    if (!d || typeof d.createElement !== 'function') return Promise.resolve(cancelValue);
    ensureStyle(d);
    return new Promise((resolve) => {
      const prevFocus = d.activeElement || null;
      const back = d.createElement('div');
      back.className = 'mm-confirm-back';
      const card = d.createElement('div');
      card.className = 'mm-confirm-card';
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-modal', 'true');
      const id = 'mm-confirm-' + Math.floor(Math.random() * 1e9);
      if (o.title) {
        const h = d.createElement('h2');
        h.className = 'mm-confirm-title';
        h.id = id + '-t';
        h.textContent = String(o.title);
        card.appendChild(h);
        card.setAttribute('aria-labelledby', h.id);
      }
      const q = d.createElement('p');
      q.className = 'mm-confirm-q';
      q.id = id + '-q';
      q.textContent = String(o.question == null ? '' : o.question);
      card.appendChild(q);
      card.setAttribute('aria-describedby', q.id);
      if (o.details) {
        const det = d.createElement('p');
        det.className = 'mm-confirm-details';
        det.textContent = String(o.details);
        card.appendChild(det);
      }
      const hr = rootWin && rootWin.hubRecommend ? rootWin.hubRecommend : (typeof require === 'function' ? safeRequire() : null);
      if (hr && typeof hr.el === 'function') {
        const line = hr.el(o.recommend || null, d);
        if (line) card.appendChild(line);
      }
      const row = d.createElement('div');
      row.className = 'mm-confirm-buttons';
      const els = [];
      let safeEl = null;
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        try { d.removeEventListener('keydown', onKey, true); } catch { /* ignore */ }
        try { if (back.parentNode) back.parentNode.removeChild(back); } catch { /* ignore */ }
        try { if (prevFocus && typeof prevFocus.focus === 'function') prevFocus.focus(); } catch { /* ignore */ }
        resolve(v);
      };
      for (const b of buttons) {
        const el = d.createElement('button');
        el.setAttribute('type', 'button');
        el.setAttribute('data-label', String(b.value));
        el.textContent = String(b.label == null ? b.value : b.label);
        if (b.danger) el.className = 'mm-confirm-danger';
        el.addEventListener('click', () => finish(b.value));
        row.appendChild(el);
        els.push(el);
        if (!safeEl && b.value === cancelValue) safeEl = el;
      }
      if (hr && typeof hr.mark === 'function') {
        try { hr.mark(els, o.recommend || null); } catch { /* the line still shows */ }
      }
      card.appendChild(row);
      back.appendChild(card);
      function onKey(ev) {
        if (ev && ev.key === 'Escape') {
          if (typeof ev.preventDefault === 'function') ev.preventDefault();
          if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
          finish(cancelValue);
        }
      }
      d.addEventListener('keydown', onKey, true);
      back.addEventListener('click', (ev) => { if (ev && ev.target === back) finish(cancelValue); });
      (d.body || d.documentElement).appendChild(back);
      try { (safeEl || els[0] || card).focus(); } catch { /* ignore */ }
    });
  }

  let cachedRec = null;
  function safeRequire() {
    if (cachedRec) return cachedRec;
    try { cachedRec = require('./ui-recommend.js'); } catch { cachedRec = null; }
    return cachedRec;
  }

  /** window.confirm drop-in: true = yes. recommend 'yes' | 'no' names which button is recommended. */
  function yesNo(question, opts, doc) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const yes = o.yes || 'Yes';
    const no = o.no || 'Cancel';
    let recommend = null;
    if (o.recommend === 'yes' || o.recommend === 'no') {
      const lab = o.recommend === 'yes' ? yes : no;
      recommend = { choice: o.recommend === 'yes' ? 'true' : 'false', label: lab, why: o.why || '' };
    } else if (o.recommend && typeof o.recommend === 'object') {
      recommend = o.recommend;
    }
    return ask({
      title: o.title, question, details: o.details,
      buttons: [{ value: false, label: no }, { value: true, label: yes, danger: !!o.danger }],
      recommend, cancelValue: false,
    }, doc).then((v) => v === true);
  }

  return { ask, yesNo, CSS };
});
