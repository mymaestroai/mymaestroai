/**
 * ui-own-agents.js — "Full control of their own agents", the pages' side: the New agent dialog (a dialog on the desktop, a
 * full-screen sheet on the phone), the one rule "does this person have the switch / own this agent", and the person's model list.
 * Shared by the desktop page, the phone page and Simple mode (index.html, mobile.html; not a public file: it needs a sign-in).
 *
 * A person has the switch when GET /api/me carries `control` ({ on: true, lead, monthlyUsd, spentUsd, codexNote, widest, models }).
 * It is absent for everybody else: then every page behaves as it always did, and nothing in here draws anything.
 *
 *   has(me)                  -> true for a signed-in member whose account has the switch
 *   owns(me, agent)          -> has(me) and this agent belongs to that person (never one that is only shared with them)
 *   loadModels(fetch)        -> Promise<{ items: [{ id, paid, name, billing }], models: [id], billing: { id: billing }, paid: { id: true }, default, note }>
 *                               from GET /api/my-models (what a picker of theirs lists; GET /api/models is an admin's)
 *   modelLabel(item)         -> "Sonnet 5.5 · Subscription", and "· costs money for each use" for a paid one
 *   openNewAgent(opts)       -> the dialog: { doc, win, fetch, me, agents, phone, guard, say(text), onCreated({ name, display }) }; one at a time
 *   closeNewAgent(reason?)   -> closes it; a reason is said through opts.say
 *   accountChanged(me)       -> the page has read /api/me again: an open dialog closes with TEXT.gone when the switch went away
 *
 * Text is always set with textContent (nothing a person or the hub wrote is ever read as markup). Node (tests): module.exports.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.hubOwnAgents = api;
})(typeof window !== 'undefined' ? window : null, function (rootWin) {
  'use strict';

  const TEXT = {
    button: 'New agent',
    title: 'New agent',
    name: 'Name',
    description: 'What should it do?',
    model: 'Model',
    reportsTo: 'Reports to',
    nobody: 'Nobody',
    reportsHelp: 'Leave this as Nobody unless this agent works for another of your agents.',
    create: 'Create',
    creating: 'Creating…',
    cancel: 'Cancel',
    close: 'Close',
    paid: 'costs money for each use',
    gone: 'This is no longer available for your account.',
    needName: 'Give the agent a name.',
    failed: 'The agent could not be created.',
    noModels: 'There is no model you may use yet. Ask an admin.',
    loading: 'Loading…',
  };
  const MAX_NAME = 40;
  const MAX_DESC = 4000;

  // ── the one rule ────────────────────────────────────────────────────────────────────────────────────────────
  const idOf = (me) => (me && me.user && me.user.id != null ? String(me.user.id) : '');
  /** A signed-in member whose account has the switch. Anything else (an admin, no answer from /api/me, no `control`) is false. */
  function has(me) { return !!(me && typeof me === 'object' && me.isAdmin !== true && me.control && typeof me.control === 'object' && me.control.on === true && idOf(me)); }
  /** An agent of this person: not one that is only shared with them, not one that lives on another install. */
  function owns(me, agent) {
    if (!has(me) || !agent || typeof agent !== 'object' || agent.virtual === 'linked') return false;
    return agent.owner != null && agent.owner !== '' && String(agent.owner) === idOf(me);
  }
  /** The person's own agents that are main agents (what "Reports to" offers a new agent). */
  function mainAgents(me, list) { return (Array.isArray(list) ? list : []).filter((a) => a && a.name && a.category === 'primary' && owns(me, a)); }

  // ── models ──────────────────────────────────────────────────────────────────────────────────────────────────
  const str = (v) => (v == null ? '' : String(v));
  /** The words of one model for a picker: its name and how it is paid; a paid one says so. */
  function modelLabel(item) {
    const b = (item && item.billing) || {};
    const how = str(b.short || b.display || b.label);
    const name = str(item && (item.name || item.id));
    return (how.includes(name) ? how : name + (how ? ' · ' + how : '')) + (item && item.paid === true ? ' · ' + TEXT.paid : '');
  }
  /** GET /api/my-models; rejects with the hub's sentence when it can not be read. */
  async function loadModels(fetchFn) {
    const f = fetchFn || (rootWin && rootWin.fetch ? rootWin.fetch.bind(rootWin) : null);
    if (typeof f !== 'function') throw new Error(TEXT.failed);
    const r = await f('/api/my-models', { credentials: 'include' });
    let j = null; try { j = await r.json(); } catch { j = null; }
    if (!r || !r.ok || !j || !Array.isArray(j.models)) throw new Error((j && j.error) || TEXT.noModels);
    const items = j.models.filter((m) => m && typeof m.id === 'string' && m.id).map((m) => ({ id: m.id, paid: m.paid === true, name: str(m.name || m.id), billing: m.billing && typeof m.billing === 'object' ? m.billing : {} }));
    return {
      items, models: items.map((m) => m.id), billing: Object.fromEntries(items.map((m) => [m.id, m.billing])), paid: Object.fromEntries(items.filter((m) => m.paid).map((m) => [m.id, true])),
      default: typeof j.default === 'string' && items.some((m) => m.id === j.default) ? j.default : null, note: str(j.note),
    };
  }

  // ── the dialog ──────────────────────────────────────────────────────────────────────────────────────────────
  const CSS = [
    '.oa-overlay { position: fixed; inset: 0; z-index: 2000; display: flex; align-items: center; justify-content: center; padding: 16px; box-sizing: border-box; background: rgba(0,0,0,0.55); }',
    '.oa-overlay.oa-sheet { padding: 0; align-items: stretch; justify-content: stretch; z-index: 2600; background: var(--bg-dark, #111); }',
    '.oa-box { box-sizing: border-box; width: min(520px, 100%); max-height: 100%; overflow-y: auto; padding: 18px 18px 16px; border: 1px solid var(--border-strong, #555); border-radius: 10px; background: var(--bg-card, #1c1c1c); color: var(--text, #eee); }',
    '.oa-sheet .oa-box { width: 100%; height: 100%; border: 0; border-radius: 0; background: var(--bg-dark, #111); padding: max(16px, env(safe-area-inset-top)) 16px max(16px, env(safe-area-inset-bottom)); }',
    '.oa-head { display: flex; align-items: center; justify-content: space-between; margin: 0 0 12px; }',
    '.oa-title { margin: 0; font-size: 20px; font-weight: 700; }',
    '.oa-x { width: 44px; height: 44px; border: 1px solid var(--border-strong, #555); border-radius: 6px; background: none; color: inherit; font-size: 18px; cursor: pointer; }',
    '.oa-field { display: block; margin: 0 0 12px; }',
    '.oa-label { display: block; margin: 0 0 4px; font-weight: 600; }',
    '.oa-input, .oa-select, .oa-text { display: block; width: 100%; box-sizing: border-box; padding: 8px 10px; border: 1px solid var(--border-strong, #555); border-radius: 6px; background: var(--bg-input, #222); color: var(--text, #eee); font: inherit; font-size: 16px; }',
    '.oa-text { min-height: 84px; resize: vertical; }',
    '.oa-help { margin: 4px 0 0; color: var(--text-dim, #aaa); font-size: 0.8rem; }',
    '.oa-err { margin: 0 0 10px; color: var(--error, #ff6b6b); font-size: 0.85rem; }',
    '.oa-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 14px; }',
    '.oa-btn { min-height: 40px; padding: 8px 16px; border: 1px solid var(--border-strong, #555); border-radius: 6px; background: var(--bg-card, #1c1c1c); color: var(--text, #eee); font: inherit; cursor: pointer; }',
    '.oa-btn.oa-primary { border-color: var(--accent, #4c8bf5); background: var(--accent, #4c8bf5); color: var(--on-color-text, #fff); }',
    '.oa-btn:disabled, .oa-input:disabled, .oa-select:disabled, .oa-text:disabled { opacity: 0.55; cursor: default; }',
    '.oa-btn:focus-visible, .oa-input:focus-visible, .oa-select:focus-visible, .oa-text:focus-visible { outline: 2px solid var(--accent, #4c8bf5); outline-offset: 2px; }',
    '.own-new-agent { cursor: pointer; }',
  ].join('\n');
  function ensureStyle(doc) {
    try {
      if (!doc || !doc.head || (doc.getElementById && doc.getElementById('own-agents-css'))) return;
      const s = doc.createElement('style'); s.setAttribute('id', 'own-agents-css'); s.textContent = CSS; doc.head.appendChild(s);
    } catch { /* the dialog still works with the page's own styles */ }
  }

  let current = null;   // the open dialog: { close(reason), el, opts }

  function openNewAgent(opts) {
    const o = opts || {};
    const doc = o.doc || (typeof document !== 'undefined' ? document : null);
    const win = o.win || rootWin || null;
    const fetchFn = o.fetch || (win && win.fetch ? win.fetch.bind(win) : null);
    const meNow = () => (typeof o.me === 'function' ? o.me() : (o.me || (win && win.hubMe) || null));
    if (!doc || !doc.body) return null;
    if (!has(meNow())) { if (typeof o.say === 'function') o.say(TEXT.gone); return null; }
    if (current) { try { current.focus(); } catch { /* gone */ } return current; }
    ensureStyle(doc);
    const mk = (tag, cls, text) => { const e = doc.createElement(tag); if (cls) e.setAttribute('class', cls); if (text != null && text !== '') e.textContent = String(text); return e; };
    const phone = typeof o.phone === 'boolean' ? o.phone : false;

    const overlay = mk('div', 'oa-overlay' + (phone ? ' oa-sheet' : ''));
    overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true'); overlay.setAttribute('aria-labelledby', 'oa-title'); overlay.setAttribute('data-own-new-agent', '1');
    const box = mk('div', 'oa-box');
    const title = mk('h2', 'oa-title', TEXT.title); title.setAttribute('id', 'oa-title');
    const head = mk('div', 'oa-head'), x = mk('button', 'oa-x', '\u2715'); x.setAttribute('type', 'button'); x.setAttribute('aria-label', TEXT.close);
    head.appendChild(title); head.appendChild(x); box.appendChild(head);

    const field = (label, id, control, help) => {
      const wrap = mk('div', 'oa-field');
      const l = mk('label', 'oa-label', label); l.setAttribute('for', id);
      control.setAttribute('id', id);
      wrap.appendChild(l); wrap.appendChild(control);
      if (help) wrap.appendChild(mk('p', 'oa-help', help));
      return wrap;
    };
    const nameIn = mk('input', 'oa-input'); nameIn.setAttribute('type', 'text'); nameIn.setAttribute('maxlength', String(MAX_NAME)); nameIn.setAttribute('autocomplete', 'off'); nameIn.setAttribute('required', '');
    const descIn = mk('textarea', 'oa-text'); descIn.setAttribute('maxlength', String(MAX_DESC)); descIn.setAttribute('rows', '4');
    const modelSel = mk('select', 'oa-select'); modelSel.setAttribute('aria-label', TEXT.model);
    const modelWait = mk('option', '', TEXT.loading); modelWait.setAttribute('value', ''); modelSel.appendChild(modelWait);
    const bossSel = mk('select', 'oa-select');
    const err = mk('p', 'oa-err'); err.setAttribute('role', 'alert'); err.hidden = true;
    const control = (meNow() || {}).control || {};

    box.appendChild(field(TEXT.name, 'oa-name', nameIn));
    box.appendChild(field(TEXT.description, 'oa-desc', descIn));
    box.appendChild(field(TEXT.model, 'oa-model', modelSel, str(control.codexNote)));
    const bosses = mainAgents(meNow(), typeof o.agents === 'function' ? o.agents() : o.agents);
    let bossField = null;
    if (bosses.length) {
      const none = mk('option', '', TEXT.nobody); none.setAttribute('value', ''); bossSel.appendChild(none);
      for (const b of bosses) { const op = mk('option', '', b.display || b.name); op.setAttribute('value', b.name); bossSel.appendChild(op); }
      bossSel.value = '';
      bossField = field(TEXT.reportsTo, 'oa-boss', bossSel, TEXT.reportsHelp); box.appendChild(bossField);
    }
    box.appendChild(err);
    const actions = mk('div', 'oa-actions');
    const cancel = mk('button', 'oa-btn', TEXT.cancel); cancel.setAttribute('type', 'button');
    const create = mk('button', 'oa-btn oa-primary', TEXT.create); create.setAttribute('type', 'button');
    actions.appendChild(cancel); actions.appendChild(create); box.appendChild(actions);
    overlay.appendChild(box);

    let busy = false, closed = false, modelsReady = false;
    const showError = (t) => { err.textContent = t ? String(t) : ''; err.hidden = !t; };
    const setBusy = (on) => { busy = !!on; for (const e of [nameIn, descIn, modelSel, bossSel, create, cancel]) { e.disabled = busy; if (busy) e.setAttribute('disabled', ''); else e.removeAttribute('disabled'); } create.textContent = busy ? TEXT.creating : TEXT.create; };

    function close(reason) {
      if (closed) return;
      closed = true;
      if (current === ctl) current = null;
      try { doc.removeEventListener('keydown', onKey); } catch { /* gone */ }
      if (o.guard && typeof o.guard.closed === 'function') { try { o.guard.closed(overlay); } catch { /* no guard entry */ } }
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      if (reason && typeof o.say === 'function') { try { o.say(String(reason)); } catch { /* cosmetic */ } }
      if (typeof o.onClose === 'function') { try { o.onClose(reason || null); } catch { /* cosmetic */ } }
    }
    const requestClose = () => { if (!busy) close(); };
    function onKey(e) { if (e && (e.key === 'Escape' || e.key === 'Esc') && !busy) { if (e.preventDefault) e.preventDefault(); close(); } }

    async function submit() {
      if (busy || closed) return;
      const name = nameIn.value.trim();
      if (!name) { showError(TEXT.needName); if (nameIn.focus) nameIn.focus(); return; }
      if (!has(meNow())) { close(TEXT.gone); return; }
      if (!modelsReady || !modelSel.value) { showError(TEXT.noModels); return; }
      showError('');
      setBusy(true);
      let res = null, body = null;
      try {
        const payload = { name, description: descIn.value.trim(), model: modelSel.value, reportsTo: bossSel.value || null };
        res = await fetchFn('/api/my-agents', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
        try { body = await res.json(); } catch { body = null; }
      } catch (e) { if (closed) return; setBusy(false); showError((e && e.message) || TEXT.failed); return; }
      if (closed) return;
      if (!res || !res.ok || !body || body.success === false || body.error) { setBusy(false); showError((body && body.error) || (TEXT.failed.replace(/\.$/, '') + ' (' + (res ? res.status : 'no answer') + ').')); return; }
      const made = { name: str(body.name), display: str(body.display || body.name) };
      close();
      if (typeof o.onCreated === 'function') { try { o.onCreated(made); } catch { /* the page's own list follows */ } }
    }
    create.addEventListener('click', () => { submit(); });
    cancel.addEventListener('click', requestClose); x.addEventListener('click', requestClose);
    nameIn.addEventListener('keydown', (e) => { if (e && e.key === 'Enter') { if (e.preventDefault) e.preventDefault(); submit(); } });
    if (!phone) overlay.addEventListener('click', (e) => { if (e && e.target === overlay) requestClose(); });

    doc.body.appendChild(overlay);
    if (o.guard && typeof o.guard.open === 'function') { try { o.guard.open(overlay, { close: () => close() }); } catch { /* no guard here */ } }
    else doc.addEventListener('keydown', onKey);
    if (nameIn.focus) { try { nameIn.focus(); } catch { /* gone */ } }

    // the person's models: the default preselected; each line says how it is paid
    const lockCreate = (on) => { create.disabled = !!on; if (on) create.setAttribute('disabled', ''); else create.removeAttribute('disabled'); };
    lockCreate(true);
    loadModels(fetchFn).then((m) => {
      if (closed) return;
      modelSel.textContent = '';
      for (const it of m.items) { const op = mk('option', '', modelLabel(it)); op.setAttribute('value', it.id); modelSel.appendChild(op); }
      if (!m.items.length) { const op = mk('option', '', TEXT.noModels); op.setAttribute('value', ''); modelSel.appendChild(op); showError(TEXT.noModels); }
      else modelSel.value = m.default || m.items[0].id;
      modelsReady = m.items.length > 0;
      lockCreate(!modelsReady);
    }, (e) => {
      if (closed) return;
      modelSel.textContent = '';
      const op = mk('option', '', TEXT.noModels); op.setAttribute('value', ''); modelSel.appendChild(op);
      showError((e && e.message) || TEXT.noModels);
    });

    const ctl = { el: overlay, close, focus: () => { if (nameIn.focus) nameIn.focus(); }, submit, fields: { name: nameIn, description: descIn, model: modelSel, reportsTo: bossSel } };
    current = ctl;
    return ctl;
  }
  function closeNewAgent(reason) { if (current) current.close(reason); }
  function isOpen() { return !!current; }
  /** The page has read /api/me again. An open dialog goes when the switch did. */
  function accountChanged(me) { if (current && !has(me)) current.close(TEXT.gone); }
  /** The person's own lead, from /api/me: the agent's internal name, or null. */
  function leadOf(me) { return has(me) && me.control.lead ? String(me.control.lead) : null; }

  return { TEXT, has, owns, mainAgents, leadOf, loadModels, modelLabel, openNewAgent, closeNewAgent, isOpen, accountChanged };
});
