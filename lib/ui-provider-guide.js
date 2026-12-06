'use strict';
/**
 * ui-provider-guide.js — the "How do I get this?" guide under each provider (served as /ui-provider-guide.js; welcome.html,
 * index.html and mobile.html load it; Node tests require it). One renderer, one data file (templates/provider-guides.json,
 * read through GET /api/provider-guides, which is public because the first-run page shows it before sign-in).
 *
 *   hubProviderGuide.load()      Promise of { checked, providers }; fetched once, cached; never rejects
 *   hubProviderGuide.html(id)    the guide's HTML once loaded; '' for an unknown id or before the data has arrived
 *   hubProviderGuide.slot(id)    <div class="pg-slot" data-pg-id="id">…</div>: filled now if loaded, else when the data arrives
 *   hubProviderGuide.fill(root)  fills every empty slot under root (called by itself when the data arrives or a slot is added)
 *
 * A delegated click handler on .pg-copy copies data-copy and shows Copied for 2 seconds. Every text is HTML-escaped and a
 * link is used only if it starts with https://.
 */
(function (root) {
  let data = null;      // { checked, providers } once loaded
  let loading = null;
  let styled = false;

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function find(id) {
    if (!data || !Array.isArray(data.providers)) return null;
    return data.providers.find(g => g && g.id === id) || null;
  }

  function html(id) {
    const g = find(id);
    if (!g) return '';
    const url = typeof g.url === 'string' && g.url.startsWith('https://') ? g.url : '';
    const steps = (Array.isArray(g.steps) ? g.steps : []).map(s => '<li>' + esc(s) + '</li>').join('');
    return '<details class="pg-guide" data-pg="' + esc(g.id) + '"><summary>How do I get this?</summary>' +
      '<div class="pg-body">' +
      (g.oneLine ? '<p class="pg-one">' + esc(g.oneLine) + '</p>' : '') +
      (steps ? '<ol class="pg-steps">' + steps + '</ol>' : '') +
      (url ? '<div class="pg-actions"><a class="pg-open" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + esc(g.urlLabel || 'Open the page') + '</a>' +
        '<button type="button" class="pg-copy" data-copy="' + esc(url) + '">Copy link</button></div>' : '') +
      (g.back ? '<p class="pg-back">' + esc(g.back) + '</p>' : '') +
      '</div></details>';
  }

  function slot(id) {
    return '<div class="pg-slot" data-pg-id="' + esc(id) + '">' + html(id) + '</div>';
  }

  function fill(rootEl) {
    try {
      const r = rootEl || (typeof document !== 'undefined' ? document : null);
      if (!r || !r.querySelectorAll || !data) return;
      r.querySelectorAll('.pg-slot').forEach(el => {
        if (el.firstChild) return;
        const h = html(el.getAttribute('data-pg-id'));
        if (h) el.innerHTML = h;
      });
    } catch (_) { /* a guide is a help, never a failure */ }
  }

  function injectStyle() {
    if (styled || typeof document === 'undefined' || !document.head) return;
    styled = true;
    const st = document.createElement('style');
    st.setAttribute('data-pg-style', '1');
    st.textContent =
      '.pg-guide{margin:8px 0 4px;font-size:15px;line-height:1.45;color:inherit}' +
      '.pg-guide>summary{cursor:pointer;font-size:15px;font-weight:600;padding:6px 0;color:inherit;text-decoration:underline;text-underline-offset:3px}' +
      '.pg-body{margin-top:4px;padding:10px 12px;border:1px solid rgba(128,128,128,.4);border-radius:8px;background:rgba(128,128,128,.1);color:inherit}' +
      '.pg-body p{margin:0 0 8px;font-size:15px}.pg-steps{margin:0 0 10px;padding-left:22px;font-size:15px}.pg-steps li{margin:0 0 4px}' +
      '.pg-actions{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 8px}' +
      '.pg-open,.pg-copy{display:inline-block;min-height:36px;padding:7px 14px;border-radius:8px;border:1px solid rgba(128,128,128,.55);background:transparent;color:inherit;font:inherit;font-size:15px;font-weight:600;text-decoration:none;cursor:pointer;box-sizing:border-box}' +
      '.pg-open:hover,.pg-copy:hover{background:rgba(128,128,128,.2)}' +
      '.pg-back{margin:0}';
    document.head.appendChild(st);
  }

  function load() {
    if (loading) return loading;
    loading = (async function () {
      try {
        const f = root.fetch || (typeof fetch === 'function' ? fetch : null);
        if (!f) throw new Error('no fetch');
        const r = await f('/api/provider-guides', { credentials: 'same-origin' });
        const j = await r.json();
        data = j && Array.isArray(j.providers) ? j : { checked: null, providers: [] };
      } catch (_) { data = { checked: null, providers: [] }; }
      fill();
      return data;
    })();
    return loading;
  }

  /** Copy text: the clipboard API, else a hidden textarea and execCommand. Resolves true or false; never throws. */
  async function copyText(text) {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); return true; }
    } catch (_) { /* fall through */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand && document.execCommand('copy');
      ta.remove();
      return !!ok;
    } catch (_) { return false; }
  }

  const api = { html, slot, fill, load, copyText, esc, _set(d) { data = d; } };

  if (typeof document !== 'undefined' && document.addEventListener) {
    injectStyle();
    document.addEventListener('click', function (ev) {
      const b = ev.target && ev.target.closest ? ev.target.closest('.pg-copy') : null;
      if (!b) return;
      ev.preventDefault();
      copyText(b.getAttribute('data-copy') || '').then(function (ok) {
        if (b._pgT) clearTimeout(b._pgT);
        if (b._pgWas == null) b._pgWas = b.textContent;
        b.textContent = ok ? 'Copied' : 'Could not copy';
        b._pgT = setTimeout(function () { b.textContent = b._pgWas; b._pgWas = null; b._pgT = null; }, 2000);
      });
    });
    // A slot drawn after the data arrived (a screen re-rendered) is filled as it appears.
    if (typeof MutationObserver === 'function' && document.documentElement) {
      let queued = false;
      new MutationObserver(function () {
        if (!data || queued) return;
        queued = true;
        setTimeout(function () { queued = false; fill(); }, 0);
      }).observe(document.documentElement, { childList: true, subtree: true });
    }
    load();
  }

  root.hubProviderGuide = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
