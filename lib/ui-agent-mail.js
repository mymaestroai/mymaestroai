/**
 * ui-agent-mail.js — Settings > Tools and connections > "Mail for agents": the one-time Google client card and the mailbox of each agent.
 * Admin only (the page draws the section only for an admin). The same words on the desktop page and in the phone's Settings frame.
 *
 * Routes of lib/agent-mail/routes.js:
 *   GET    /api/agent-mail                                  { client:{set,clientId,addedAt}, mailboxes:[{agent,display,address,mode,status,...}], agents:[{name,display}] }
 *   POST   /api/agent-mail/client                           { clientId, clientSecret } or { json }
 *   POST   /api/agent-mail/<agent>/signin                   -> { id, url, finishesByItself }
 *   GET    /api/agent-mail/<agent>/signin/<id>              -> { state:'waiting'|'done'|'failed'|'expired', address?, error? }
 *   POST   /api/agent-mail/<agent>/signin/<id>/paste        { address }
 *   POST   /api/agent-mail/<agent>/disconnect
 *   POST   /api/agent-mail/<agent>/settings                 { mode, approved, arc, cc, cap }   (the inline "Settings" editor of a connected mailbox; cap: the daily limit, 1 to 200)
 *   GET    /api/agent-mail/outbox                           { outbox: [{ id, agent, display, to, cc, subject, createdAt, expiresAt, mine }] }   ("Waiting for your OK": the rows with mine:true; never the text)
 *   POST   /api/agent-mail/outbox/<id>                      { action: 'send' | 'cancel' }   -> { ok, state: 'sent' | 'cancelled' | 'refused', reason? }
 *
 * DOM: mount(host, env) with env = { doc, fetch, setTimeout?, clearTimeout?, open?, copy?, readFile? }. Built from DOM nodes with
 * textContent only. Returns a promise that settles when the first view is drawn.
 * The sign-in tab opens INSIDE the click (before anything is awaited), the page polls every 1.5 s, and only an
 * https://accounts.google.com/o/oauth2/v2/auth address is ever opened.
 * Browser: window.hubAgentMail. Node (tests): module.exports.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.hubAgentMail = api;
})(typeof window !== 'undefined' ? window : null, function (rootWin) {
  'use strict';

  const BASE = '/api/agent-mail';
  const POLL_MS = 1500;
  const REDIRECT_PREFIX = 'http://localhost:19877';
  const NO_REACH = 'Your Maestro could not be reached. Try again.';
  const FAILED = 'That did not work.';
  const REFUSED = 'Sign in with an admin account in your browser to do this.';
  const TITLE = 'Connect Google once';
  const INTRO = 'Each agent can have its own Gmail mailbox. First connect Google once, here, with a client that you make yourself. It takes a few minutes.';
  const STEPS = [
    { text: 'Open Google Cloud Console and sign in with the Google account that owns the mailboxes.', link: 'https://console.cloud.google.com', linkLabel: 'console.cloud.google.com' },
    { text: 'Create a project: "Select a project" > "New project" > name "My Maestro" > "Create".', copy: 'My Maestro' },
    { text: 'Turn on Gmail: "APIs & Services" > "Library" > search "Gmail API" > "Enable".', copy: 'Gmail API' },
    { text: 'Consent screen: "APIs & Services" > "OAuth consent screen" > "External" > app name "My Maestro", your email twice > "Save and continue" to the end.', copy: 'My Maestro' },
    { text: 'Publish it: on the same page press "Publish app" > "Confirm" (so the sign-in does not expire after 7 days).' },
    { text: 'Make the client: "Credentials" > "Create credentials" > "OAuth client ID" > type "Desktop app" > "Create".', copy: 'Desktop app' },
    { text: 'Copy the Client ID and Client secret into the boxes below, or press "Download JSON" and use the file button.' },
  ];
  const T = {
    clientId: 'Client ID', clientSecret: 'Client secret', save: 'Save', fileOr: 'Or use a downloaded file', fileBtn: 'Choose the downloaded file',
    saved: 'Google is connected.', change: 'Change', cancel: 'Cancel', copy: 'Copy', copied: 'Copied',
    agents: 'Agents', noMailbox: 'No mailbox', connect: 'Connect a mailbox', again: 'Sign in again', disconnect: 'Disconnect',
    connected: 'Connected', needs: 'Needs sign in', mode: 'Draft only',
    pasteLabel: 'Paste the address your browser shows after you approve (it starts with http://localhost:19877)', cont: 'Continue',
    waiting: 'Finish signing in in the tab that opened. This updates by itself.',
    blocked: 'The sign-in tab could not open. Allow pop-ups for this page and try again.',
    expired: 'The sign-in took too long. Try again.', bothBoxes: 'Fill in both the Client ID and the Client secret.',
    badFile: 'That file could not be read. Use the JSON file that Google offered under "Download JSON".',
    noAgents: 'There are no agents yet.',
    settings: 'Settings', close: 'Close', saveSettings: 'Save', savedSettings: 'Saved.', modeSendShort: 'Sends to approved senders',
    modeDraft: 'Draft only: the agent writes drafts, you send them from Gmail.',
    modeSend: 'Send directly to approved senders: the agent may send to the addresses below.',
    approved: 'Approved senders (one address per line)', cc: 'Always CC (one address per line)',
    arcTitle: 'Accept forwarded mail checked by the sender\'s mail filter (ARC)',
    arcHelp: 'Only for an approved address whose mail arrives through a forwarding service. Leave it off if you are not sure.',
    arcNone: 'Add approved senders above to see them here.',
    cap: 'Daily limit (emails this mailbox may send in one day, 1 to 200)',
    capBad: 'The daily limit must be a whole number from 1 to 200.',
    waitingTitle: 'Waiting for your OK',
    waitingHelp: 'An agent wrote these emails to an address that is not on its approved list. Each one goes out only if you press Send, and is dropped after 24 hours.',
    sendOne: 'Send', expires: 'Expires', noSubject: '(no subject)',
    doneSent: 'Sent.', doneCancelled: 'Cancelled. Nothing was sent.', doneRefused: 'Not sent: ',
  };
  const CAP_DEFAULT = 50, CAP_MIN = 1, CAP_MAX = 200;
  const CSS = [
    '.am-root{font-size:14px;line-height:1.45}',
    '.am-root h5{margin:0 0 6px;font-size:15px}',
    '.am-steps{margin:8px 0;padding-left:0;list-style:none}',
    '.am-step{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;margin:8px 0}',
    '.am-num{font-weight:700;min-width:1.4em}',
    '.am-step-pic{flex:0 0 100%;min-height:0}',
    '.am-step-pic:empty{display:none}',
    '.am-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;padding:8px 0;border-top:1px solid var(--border,#444)}',
    '.am-name{font-weight:600;min-width:7em}',
    '.am-dim{color:var(--text-dim,#9aa)}',
    '.am-field{display:flex;flex-direction:column;gap:2px;margin:6px 0;max-width:420px}',
    '.am-field input{font:inherit;padding:6px 8px;border-radius:6px;border:1px solid var(--border,#444);background:var(--bg-input,#2a2a2a);color:var(--text,#eee)}',
    '.am-btn{font:inherit;font-size:13px;padding:5px 12px;min-height:30px;border-radius:8px;border:1px solid var(--border,#444);background:var(--bg-input,#2a2a2a);color:var(--text,#eee);cursor:pointer}',
    '.am-btn-main{background:var(--accent,#6aa9ff);border-color:var(--accent,#6aa9ff);color:#000;font-weight:600}',
    '.am-err{color:var(--text,#eee);border-left:3px solid #e5534b;padding-left:8px;margin:6px 0}',
    '.am-ok{margin:6px 0}',
    '.am-editor{margin:6px 0 10px;padding:8px 10px;border:1px solid var(--border,#444);border-radius:8px;max-width:520px}',
    '.am-radio,.am-arc-row{display:flex;gap:8px;align-items:flex-start;margin:6px 0}',
    '.am-wait-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}',
    '.am-wait-row>span{flex:1 1 240px;min-width:0}',
    '.am-wait-actions{display:flex;gap:8px;flex-wrap:nowrap;flex-shrink:0}',
    '.am-editor textarea{font:inherit;width:100%;min-height:72px;padding:6px 8px;border-radius:6px;border:1px solid var(--border,#444);background:var(--bg-input,#2a2a2a);color:var(--text,#eee);box-sizing:border-box}',
    '@media (max-width:480px){.am-btn{width:100%}.am-field{max-width:none}}',
  ].join('\n');

  /** Only Google's own sign-in page may be opened (the same rule as the server's). */
  function okLink(value) {
    try {
      const u = new URL(String(value));
      return u.protocol === 'https:' && u.hostname === 'accounts.google.com' && !u.username && !u.password && !u.port && u.pathname === '/o/oauth2/v2/auth';
    } catch { return false; }
  }
  const lastSix = (s) => String(s || '').slice(-6);
  function statusWords(status) { return status === 'connected' ? T.connected : status === 'needs_signin' ? T.needs : T.noMailbox; }

  function mount(host, env) {
    const e = env || {};
    const d = e.doc || (host && host.ownerDocument);
    const f = e.fetch || (rootWin && rootWin.fetch ? rootWin.fetch.bind(rootWin) : null);
    if (!host || !d || !f) return Promise.resolve(false);
    const setT = e.setTimeout || ((fn, ms) => setTimeout(fn, ms));
    const clearT = e.clearTimeout || ((t) => clearTimeout(t));
    const openTab = () => {   // a blank tab, opened inside the person's click so a pop-up blocker allows it
      try {
        const w = typeof e.open === 'function' ? e.open() : (rootWin && typeof rootWin.open === 'function' ? rootWin.open('', '_blank') : null);
        if (w) { try { w.opener = null; } catch (_) { /* ignore */ } }
        return w || null;
      } catch { return null; }
    };
    const closeTab = (t) => { if (t && !t.closed) { try { t.close(); } catch (_) { /* ignore */ } } };
    const readFile = e.readFile || ((file) => new Promise((resolve, reject) => {
      const FR = rootWin && rootWin.FileReader;
      if (!FR) { reject(new Error('no reader')); return; }
      const r = new FR();
      r.onload = () => resolve(String(r.result || ''));
      r.onerror = () => reject(new Error('read'));
      r.readAsText(file);
    }));
    const copyText = e.copy || (async (text) => {
      const nav = rootWin && rootWin.navigator;
      if (nav && nav.clipboard && nav.clipboard.writeText) await nav.clipboard.writeText(text);
    });

    const h = (tag, cls, text) => { const n = d.createElement(tag); if (cls) n.setAttribute('class', cls); if (text != null) n.textContent = String(text); return n; };
    const clear = (n) => { while (n.firstChild || (n.children && n.children.length)) n.removeChild(n.firstChild || n.children[0]); n.textContent = ''; };
    const button = (label, cls, onClick) => {
      const b = h('button', 'am-btn' + (cls ? ' ' + cls : ''), label);
      b.setAttribute('type', 'button');
      b.addEventListener('click', onClick);
      return b;
    };
    const alertBox = (text) => { const p = h('p', 'am-err', text); p.setAttribute('role', 'alert'); return p; };
    const setAlert = (slot, text) => { clear(slot); if (text) slot.appendChild(alertBox(text)); };
    if (d.head && d.getElementById && !d.getElementById('am-style')) {
      const st = h('style'); st.setAttribute('id', 'am-style'); st.textContent = CSS; d.head.appendChild(st);
    }

    async function call(method, path, body) {
      try {
        const o = { method, credentials: 'include' };
        if (method === 'POST') { o.headers = { 'Content-Type': 'application/json' }; o.body = JSON.stringify(body || {}); }
        const r = await f(path, o);
        let j = null;
        try { j = await r.json(); } catch { j = null; }
        return { ok: !!r.ok, status: r.status, json: j && typeof j === 'object' ? j : {} };
      } catch { return { ok: false, status: 0, json: { error: NO_REACH } }; }
    }
    const errText = (r) => (r.status === 401 || r.status === 403) ? REFUSED : ((r.json && typeof r.json.error === 'string' && r.json.error) || FAILED);

    const root = h('div', 'am-root');
    const clientBox = h('div', 'am-client');
    const listBox = h('div', 'am-list');
    const topMsg = h('div', 'am-top');
    const waitBox = h('div', 'am-wait');   // "Waiting for your OK": the emails an agent wrote to a new address, held until the person presses Send or Cancel
    root.appendChild(topMsg); root.appendChild(waitBox); root.appendChild(clientBox); root.appendChild(listBox);
    clear(host);
    host.appendChild(root);

    let data = null;
    let outbox = [];    // the waiting sends of GET /api/agent-mail/outbox (rows with mine:true are drawn)
    let waitNote = '';  // what happened to the one just answered, said once
    let changing = false;
    const timers = new Map();   // agent -> poll timer handle
    const tabs = new Map();     // agent -> the sign-in tab
    const savedFor = new Set(); // agents whose settings were just saved: their row says "Saved." once
    const stopPoll = (agent) => { const t = timers.get(agent); if (t) clearT(t); timers.delete(agent); };

    // ---- the client card ----------------------------------------------------------------------------------------------
    function drawClientForm(canCancel) {
      clear(clientBox);
      clientBox.appendChild(h('h5', null, TITLE));
      clientBox.appendChild(h('p', 'am-dim', INTRO));
      const ol = h('ol', 'am-steps');
      STEPS.forEach((s, i) => {
        const li = h('li', 'am-step');
        li.appendChild(h('span', 'am-num', String(i + 1)));
        li.appendChild(h('span', 'am-step-text', s.text));
        if (s.link) {
          const a = h('a', 'am-link', s.linkLabel);
          a.setAttribute('href', s.link); a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener noreferrer');
          li.appendChild(a);
        }
        if (s.copy) {
          const cb = button(T.copy, '', async () => {
            try { await copyText(s.copy); cb.textContent = T.copied; setT(() => { cb.textContent = T.copy; }, 1500); } catch { /* the value is shown in the step */ }
          });
          cb.setAttribute('aria-label', T.copy + ' ' + s.copy);
          li.appendChild(cb);
        }
        li.appendChild(h('div', 'am-step-pic'));   // an empty slot for the step's picture, filled later
        ol.appendChild(li);
      });
      clientBox.appendChild(ol);
      const field = (label, type) => {
        const w = h('label', 'am-field'); w.appendChild(h('span', null, label));
        const inp = h('input'); inp.setAttribute('type', type); inp.setAttribute('autocomplete', 'off'); inp.setAttribute('aria-label', label);
        w.appendChild(inp); clientBox.appendChild(w); return inp;
      };
      const idIn = field(T.clientId, 'text');
      const secIn = field(T.clientSecret, 'password');
      const slot = h('div', 'am-slot');
      async function post(body) {
        setAlert(slot, '');
        const r = await call('POST', BASE + '/client', body);
        secIn.value = '';   // the secret never stays in the page
        if (!r.ok || r.json.ok === false) { setAlert(slot, errText(r)); return; }
        idIn.value = ''; changing = false;
        await load();
      }
      const actions = h('div', 'am-actions');
      actions.appendChild(button(T.save, 'am-btn-main', async () => {
        const clientId = String(idIn.value || '').trim(), clientSecret = String(secIn.value || '').trim();
        if (!clientId || !clientSecret) { setAlert(slot, T.bothBoxes); return; }
        await post({ clientId, clientSecret });
      }));
      if (canCancel) actions.appendChild(button(T.cancel, '', () => { changing = false; draw(); }));
      clientBox.appendChild(actions);
      clientBox.appendChild(h('p', 'am-dim', T.fileOr));
      const file = h('input'); file.setAttribute('type', 'file'); file.setAttribute('accept', '.json,application/json'); file.hidden = true;
      file.addEventListener('change', async () => {
        const fl = file.files && file.files[0];
        if (!fl) return;
        let text = '';
        try { text = await readFile(fl); } catch { setAlert(slot, T.badFile); return; }
        try { file.value = ''; } catch (_) { /* some browsers refuse */ }
        await post({ json: text });
      });
      clientBox.appendChild(file);
      const fileBtn = button(T.fileBtn, '', () => { try { file.click(); } catch (_) { /* ignore */ } });
      clientBox.appendChild(fileBtn);
      clientBox.appendChild(slot);
    }
    function drawClientSet() {
      clear(clientBox);
      const p = h('p', 'am-ok', T.saved.slice(0, -1) + ' (client …' + lastSix(data.client && data.client.clientId) + '). ');
      p.appendChild(button(T.change, '', () => { changing = true; draw(); }));
      clientBox.appendChild(p);
    }

    // ---- the agent rows -----------------------------------------------------------------------------------------------
    function rowsOf() {
      const by = new Map();
      for (const m of (Array.isArray(data.mailboxes) ? data.mailboxes : [])) if (m && m.agent) by.set(m.agent, m);
      const list = [];
      for (const a of (Array.isArray(data.agents) ? data.agents : [])) if (a && a.name) list.push({ agent: a.name, display: a.display || a.name, mb: by.get(a.name) || null });
      for (const [k, m] of by) if (!list.some((x) => x.agent === k)) list.push({ agent: k, display: m.display || k, mb: m });
      return list;
    }
    function drawRow(r) {
      const wrap = h('div', 'am-agent');
      const row = h('div', 'am-row');
      const mb = r.mb;
      const status = mb ? mb.status : 'none';
      row.appendChild(h('span', 'am-name', r.display));
      row.appendChild(h('span', 'am-addr', mb && mb.address ? mb.address : T.noMailbox));
      if (status !== 'none') {
        row.appendChild(h('span', 'am-status am-dim', statusWords(status)));
        row.appendChild(h('span', 'am-mode am-dim', mb && mb.mode === 'send' ? T.modeSendShort : T.mode));
      }
      const msg = h('div', 'am-msg');
      const paste = h('div', 'am-paste');
      const editor = h('div', 'am-editor-slot');
      if (savedFor.delete(r.agent)) msg.appendChild(h('p', 'am-ok', T.savedSettings));
      if (status === 'none') row.appendChild(button(T.connect, 'am-btn-main', () => connect(r.agent, msg, paste)));
      if (status === 'needs_signin') row.appendChild(button(T.again, 'am-btn-main', () => connect(r.agent, msg, paste)));
      if (status === 'connected') {
        let shown = false;
        const sb = button(T.settings, '', () => {
          shown = !shown;
          if (shown) drawEditor(editor, r); else clear(editor);
          sb.textContent = shown ? T.close : T.settings;
        });
        row.appendChild(sb);
      }
      if (status === 'connected' || status === 'needs_signin') {
        row.appendChild(button(T.disconnect, '', async () => {
          stopPoll(r.agent);
          const x = await call('POST', BASE + '/' + encodeURIComponent(r.agent) + '/disconnect', {});
          if (!x.ok) { setAlert(msg, errText(x)); return; }
          await load();
        }));
      }
      wrap.appendChild(row); wrap.appendChild(msg); wrap.appendChild(editor); wrap.appendChild(paste);
      return wrap;
    }
    // The inline settings of one connected mailbox: mode, approved senders (with the per-address ARC switch), always-CC, daily limit. Admins only
    // (the whole section is); the server checks that again. One Save posts the five fields to POST /api/agent-mail/<agent>/settings.
    const lines = (text) => String(text || '').split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    function drawEditor(slot, r) {
      clear(slot);
      const mb = r.mb || {};
      const box = h('div', 'am-editor');
      const modeName = 'am-mode-' + r.agent;
      const radios = {};
      for (const [val, label] of [['draft', T.modeDraft], ['send', T.modeSend]]) {
        const w = h('label', 'am-radio');
        const inp = h('input');
        inp.setAttribute('type', 'radio'); inp.setAttribute('name', modeName); inp.setAttribute('value', val); inp.setAttribute('aria-label', label);
        inp.checked = (mb.mode === 'send') === (val === 'send');
        w.appendChild(inp); w.appendChild(h('span', null, label));
        box.appendChild(w); radios[val] = inp;
      }
      const area = (label, list) => {
        const w = h('label', 'am-field'); w.appendChild(h('span', null, label));
        const ta = h('textarea'); ta.setAttribute('aria-label', label); ta.setAttribute('rows', '4'); ta.setAttribute('spellcheck', 'false');
        ta.value = (Array.isArray(list) ? list : []).join('\n');
        w.appendChild(ta); box.appendChild(w); return ta;
      };
      const approvedBox = area(T.approved, mb.approved);
      // the ARC switches, one per address as typed above (kept while the list is edited)
      box.appendChild(h('p', 'am-dim', T.arcTitle));
      box.appendChild(h('p', 'am-dim', T.arcHelp));
      const arcList = h('div', 'am-arc');
      box.appendChild(arcList);
      const arcOn = new Set((Array.isArray(mb.arcSenders) ? mb.arcSenders : []).map((a) => String(a).toLowerCase()));
      const drawArc = () => {
        clear(arcList);
        const list = [...new Set(lines(approvedBox.value))];
        if (!list.length) { arcList.appendChild(h('p', 'am-dim', T.arcNone)); return; }
        for (const a of list) {
          const w = h('label', 'am-arc-row');
          const cb = h('input'); cb.setAttribute('type', 'checkbox'); cb.setAttribute('aria-label', T.arcTitle + ': ' + a);
          cb.checked = arcOn.has(a);
          cb.addEventListener('change', () => { if (cb.checked) arcOn.add(a); else arcOn.delete(a); });
          w.appendChild(cb); w.appendChild(h('span', null, a));
          arcList.appendChild(w);
        }
      };
      approvedBox.addEventListener('input', drawArc);
      drawArc();
      const ccBox = area(T.cc, mb.cc);
      // the daily limit: a whole number from 1 to 200 (the server checks it again)
      const capWrap = h('label', 'am-field'); capWrap.appendChild(h('span', null, T.cap));
      const capBox = h('input');
      capBox.setAttribute('type', 'number'); capBox.setAttribute('min', String(CAP_MIN)); capBox.setAttribute('max', String(CAP_MAX)); capBox.setAttribute('step', '1'); capBox.setAttribute('aria-label', T.cap);
      capBox.value = String(Number.isInteger(mb.cap) ? mb.cap : CAP_DEFAULT);
      capWrap.appendChild(capBox); box.appendChild(capWrap);
      const slotMsg = h('div', 'am-slot');
      const actions = h('div', 'am-actions');
      actions.appendChild(button(T.saveSettings, 'am-btn-main', async () => {
        setAlert(slotMsg, '');
        const capText = String(capBox.value === undefined || capBox.value === null ? '' : capBox.value).trim();
        const cap = /^\d{1,4}$/.test(capText) ? Number(capText) : NaN;
        if (!(cap >= CAP_MIN && cap <= CAP_MAX)) { setAlert(slotMsg, T.capBad); return; }
        const approved = [...new Set(lines(approvedBox.value))];
        const body = { mode: radios.send.checked ? 'send' : 'draft', approved, arc: approved.filter((a) => arcOn.has(a)), cc: [...new Set(lines(ccBox.value))], cap };
        const x = await call('POST', BASE + '/' + encodeURIComponent(r.agent) + '/settings', body);
        if (!x.ok || x.json.ok === false) { setAlert(slotMsg, errText(x)); return; }
        savedFor.add(r.agent);
        await load();
      }));
      box.appendChild(actions); box.appendChild(slotMsg);
      slot.appendChild(box);
    }
    function drawList() {
      clear(listBox);
      listBox.appendChild(h('h5', null, T.agents));
      const rows = rowsOf();
      if (!rows.length) listBox.appendChild(h('p', 'am-dim', T.noAgents));
      for (const r of rows) listBox.appendChild(drawRow(r));
    }

    // ---- sign-in --------------------------------------------------------------------------------------------------------
    async function connect(agent, msg, pasteSlot) {
      const tab = openTab();   // inside the click, before any await
      closeTab(tabs.get(agent)); tabs.set(agent, tab);
      stopPoll(agent);
      setAlert(msg, ''); clear(pasteSlot);
      const base = BASE + '/' + encodeURIComponent(agent) + '/signin';
      const r = await call('POST', base, {});
      const j = r.json || {};
      if (!r.ok || typeof j.id !== 'string' || !j.id) { closeTab(tab); tabs.delete(agent); setAlert(msg, errText(r)); return; }
      const url = okLink(j.url) ? j.url : '';
      if (!url) { closeTab(tab); tabs.delete(agent); setAlert(msg, FAILED); return; }
      let pointed = false;
      if (tab && !tab.closed) { try { tab.location.replace(url); pointed = true; } catch (_) { /* the link below shows */ } }
      clear(msg);
      msg.appendChild(h('p', 'am-dim', pointed ? T.waiting : T.blocked));
      if (!pointed) {
        const a = h('a', 'am-btn', 'Open the Google sign-in page');
        a.setAttribute('href', url); a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener noreferrer');
        msg.appendChild(a);
      }
      const pollPath = base + '/' + encodeURIComponent(j.id);
      if (j.finishesByItself === false) drawPaste(agent, pollPath, msg, pasteSlot);
      schedule(agent, pollPath, msg, pasteSlot);
    }
    function drawPaste(agent, pollPath, msg, slot) {
      clear(slot);
      const w = h('label', 'am-field'); w.appendChild(h('span', null, T.pasteLabel));
      const inp = h('input'); inp.setAttribute('type', 'text'); inp.setAttribute('aria-label', T.pasteLabel); inp.setAttribute('autocomplete', 'off');
      w.appendChild(inp); slot.appendChild(w);
      slot.appendChild(button(T.cont, 'am-btn-main', async () => {
        const address = String(inp.value || '').trim();
        if (!address.startsWith(REDIRECT_PREFIX)) { setAlert(msg, T.pasteLabel); return; }
        const r = await call('POST', pollPath + '/paste', { address });
        await handleState(agent, r, msg, slot, pollPath, true);
      }));
    }
    function schedule(agent, pollPath, msg, slot) {
      stopPoll(agent);
      timers.set(agent, setT(async () => {
        timers.delete(agent);
        const r = await call('GET', pollPath);
        await handleState(agent, r, msg, slot, pollPath, false);
      }, POLL_MS));
    }
    async function handleState(agent, r, msg, slot, pollPath, fromPaste) {
      const state = r.ok && r.json ? r.json.state : '';
      if (state === 'done') { stopPoll(agent); closeTab(tabs.get(agent)); tabs.delete(agent); await load(); return; }
      if (state === 'failed' || state === 'expired' || (!r.ok && fromPaste)) {
        stopPoll(agent);
        const text = state === 'expired' ? T.expired : ((r.json && typeof r.json.error === 'string' && r.json.error) || (r.ok ? FAILED : errText(r)));
        if (state) { clear(slot); closeTab(tabs.get(agent)); tabs.delete(agent); }
        setAlert(msg, text);
        return;
      }
      if (!r.ok && (r.status === 401 || r.status === 403 || r.status === 404)) { stopPoll(agent); setAlert(msg, errText(r)); return; }
      schedule(agent, pollPath, msg, slot);   // waiting (or a network blip): keep polling
    }

    // ---- waiting for your OK ----------------------------------------------------------------------------------------------
    // One row per email waiting for THIS person (agent, addresses, subject, when it is dropped) with Send and Cancel. The text of the email is
    // never sent to the page. The server answers only the person the card was for; a row that is gone by then (answered on the card) just disappears.
    const whenWords = (ms) => { try { return new Date(Number(ms)).toLocaleString(); } catch { return ''; } };
    async function answer(x, action, msg) {
      setAlert(msg, '');
      const r = await call('POST', BASE + '/outbox/' + encodeURIComponent(x.id), { action });
      if (!r.ok) {
        setAlert(msg, (r.json && typeof r.json.error === 'string' && r.json.error) || FAILED);
        if (r.status === 404 || r.status === 409) await load();   // answered elsewhere: the list catches up
        return;
      }
      const state = r.json && r.json.state;
      waitNote = state === 'sent' ? T.doneSent : state === 'refused' ? T.doneRefused + ((r.json && r.json.reason) || '') + '.' : T.doneCancelled;
      await load();
    }
    function drawWait() {
      clear(waitBox);
      const mine = outbox.filter((x) => x && x.mine && typeof x.id === 'string');
      if (waitNote) { waitBox.appendChild(h('p', 'am-ok', waitNote)); waitNote = ''; }
      if (!mine.length) return;
      waitBox.appendChild(h('h5', null, T.waitingTitle));
      waitBox.appendChild(h('p', 'am-dim', T.waitingHelp));
      for (const x of mine) {
        const row = h('div', 'am-row am-wait-row');
        row.appendChild(h('span', 'am-name', x.display || x.agent));
        row.appendChild(h('span', 'am-addr', [...(Array.isArray(x.to) ? x.to : []), ...(Array.isArray(x.cc) ? x.cc : [])].join(', ')));
        row.appendChild(h('span', 'am-subj', '"' + (String(x.subject || '').trim() || T.noSubject) + '"'));
        row.appendChild(h('span', 'am-dim', T.expires + ' ' + whenWords(x.expiresAt)));
        const msg = h('div', 'am-msg');
        const acts = h('div', 'am-wait-actions');
        acts.appendChild(button(T.sendOne, 'am-btn-main', () => answer(x, 'send', msg)));
        acts.appendChild(button(T.cancel, '', () => answer(x, 'cancel', msg)));
        row.appendChild(acts);
        waitBox.appendChild(row); waitBox.appendChild(msg);
      }
    }

    // ---- the whole view ---------------------------------------------------------------------------------------------------
    function draw() {
      if (!data) return;
      drawWait();
      if (data.client && data.client.set && !changing) drawClientSet();
      else drawClientForm(!!(data.client && data.client.set));
      if (data.client && data.client.set) drawList(); else clear(listBox);
    }
    async function load() {
      const r = await call('GET', BASE);
      if (!r.ok) { setAlert(topMsg, errText(r)); return; }
      setAlert(topMsg, '');
      data = r.json;
      const o = await call('GET', BASE + '/outbox');   // a failure here only means "nothing waiting is shown"
      outbox = o.ok && o.json && Array.isArray(o.json.outbox) ? o.json.outbox : [];
      for (const k of [...timers.keys()]) stopPoll(k);
      draw();
    }
    return load().then(() => true);
  }

  return { mount, okLink, STEPS, TITLE, T, CSS, POLL_MS };
});
