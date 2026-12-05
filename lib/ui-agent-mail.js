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
  };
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
    root.appendChild(topMsg); root.appendChild(clientBox); root.appendChild(listBox);
    clear(host);
    host.appendChild(root);

    let data = null;
    let changing = false;
    const timers = new Map();   // agent -> poll timer handle
    const tabs = new Map();     // agent -> the sign-in tab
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
        row.appendChild(h('span', 'am-mode am-dim', T.mode));
      }
      const msg = h('div', 'am-msg');
      const paste = h('div', 'am-paste');
      if (status === 'none') row.appendChild(button(T.connect, 'am-btn-main', () => connect(r.agent, msg, paste)));
      if (status === 'needs_signin') row.appendChild(button(T.again, 'am-btn-main', () => connect(r.agent, msg, paste)));
      if (status === 'connected' || status === 'needs_signin') {
        row.appendChild(button(T.disconnect, '', async () => {
          stopPoll(r.agent);
          const x = await call('POST', BASE + '/' + encodeURIComponent(r.agent) + '/disconnect', {});
          if (!x.ok) { setAlert(msg, errText(x)); return; }
          await load();
        }));
      }
      wrap.appendChild(row); wrap.appendChild(msg); wrap.appendChild(paste);
      return wrap;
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

    // ---- the whole view ---------------------------------------------------------------------------------------------------
    function draw() {
      if (!data) return;
      if (data.client && data.client.set && !changing) drawClientSet();
      else drawClientForm(!!(data.client && data.client.set));
      if (data.client && data.client.set) drawList(); else clear(listBox);
    }
    async function load() {
      const r = await call('GET', BASE);
      if (!r.ok) { setAlert(topMsg, errText(r)); return; }
      setAlert(topMsg, '');
      data = r.json;
      for (const k of [...timers.keys()]) stopPoll(k);
      draw();
    }
    return load().then(() => true);
  }

  return { mount, okLink, STEPS, TITLE, T, CSS, POLL_MS };
});
