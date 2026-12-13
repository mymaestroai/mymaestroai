/**
 * ui-agent-mail.js — Settings > Tools and connections > "Mail for agents": the one-time Google client card and the mailbox of each agent.
 * Admin only (the page draws the section only for an admin). The same words on the desktop page and in the phone's Settings frame.
 *
 * Routes of lib/agent-mail/routes.js:
 *   GET    /api/agent-mail                                  { client:{set,clientId,addedAt}, mailboxes:[{agent,display,address,mode,status,...}], agents:[{name,display}] }
 *   POST   /api/agent-mail/client                           { clientId, clientSecret } or { json }
 *   POST   /api/agent-mail/<agent>/client                   { clientId, clientSecret } or { json }: this mailbox's own client; DELETE: back to the client for this Maestro
 *                                                           (the list rows carry client: { own, clientId: last six })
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
  // The routes. One action per line, the exact button names in quotes. step = { text, link, copy: [values], pic }.
  const GMAIL_API = 'https://console.cloud.google.com/apis/library/gmail.googleapis.com';
  const CLIENTS = 'https://console.cloud.google.com/auth/clients';
  const AUTH_PLATFORM = 'https://console.cloud.google.com/auth/overview';
  const SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
  const PERSONAL_STEPS = [
    { text: 'Sign in to Google with the gmail.com account this agent will use.' },
    { text: 'Open the Personal mode page.', link: 'https://console.cloud.google.com/auth/overview/personal' },
    { text: 'Under "Personal mode project", keep the suggested project or choose "Create a new project".' },
    { text: 'Under "Application type", choose "Desktop app".', pic: 'form' },
    { text: 'Tick the box to accept the Terms of Service, then press "Continue".' },
    { text: 'In "OAuth client created", press "Download JSON". Google shows the secret only once, so keep this file.', pic: 'created' },
    { text: 'Open the Gmail API page and press "Enable".', link: GMAIL_API },
    { text: 'Below, press "Choose the downloaded file" (or paste the Client ID and Client secret).' },
  ];
  const PERSONAL_NOTE = 'Only this Google account can sign in with this client. Each agent mailbox on another gmail.com account needs its own client: make one the same way and give it to that mailbox under its Settings.';
  const WORKSPACE_STEPS = [
    { text: 'Sign in to Google with an account in your organisation.' },
    { text: 'Open "Create project", name it "My Maestro", press "Create", and pick it in the project list at the top.', link: 'https://console.cloud.google.com/projectcreate', copy: ['My Maestro'] },
    { text: 'Open the Gmail API page and press "Enable".', link: GMAIL_API },
    { text: 'Open Google Auth platform and press "Get started".', link: AUTH_PLATFORM },
    { text: 'App name "My Maestro", choose your email as support email, press "Next".', copy: ['My Maestro'] },
    { text: 'Audience: choose "Internal", press "Next".' },
    { text: 'Contact information: your email, press "Next", tick the agreement, press "Continue", then "Create".' },
    { text: 'Open "Clients", press "Create client", Application type "Desktop app", name "My Maestro", press "Create".', link: CLIENTS, copy: ['My Maestro'] },
    { text: 'Press "Download JSON" (the secret is shown only once), then below press "Choose the downloaded file".', pic: 'created' },
  ];
  const OTHER_STEPS = [
    { text: 'Sign in to Google.' },
    { text: 'Open "Create project", name it "My Maestro", press "Create", and pick it in the project list at the top.', link: 'https://console.cloud.google.com/projectcreate', copy: ['My Maestro'] },
    { text: 'Open the Gmail API page and press "Enable".', link: GMAIL_API },
    { text: 'Open Google Auth platform and press "Get started".', link: AUTH_PLATFORM },
    { text: 'App name "My Maestro", choose your email as support email, press "Next".', copy: ['My Maestro'] },
    { text: 'Audience: choose "External", press "Next".' },
    { text: 'Contact information: your email, press "Next", tick the agreement, press "Continue", then "Create".' },
    { text: 'Open "Data Access", press "Add or remove scopes", paste the permission below, press "Add to table", then "Update", then "Save".', link: 'https://console.cloud.google.com/auth/scopes', copy: [SCOPE] },
    { text: 'Open "Audience", press "Publish app", then "Confirm".', link: 'https://console.cloud.google.com/auth/audience' },
    { text: 'Open "Clients", press "Create client", Application type "Desktop app", name "My Maestro", press "Create".', link: CLIENTS, copy: ['My Maestro'] },
    { text: 'Press "Download JSON" (the secret is shown only once), then below press "Choose the downloaded file".', pic: 'created' },
  ];
  const OTHER_NOTE = 'When you sign in, Google says "This app isn\'t verified". That is your own app: press "Advanced", then "Go to My Maestro (unsafe)".';
  const EXPIRY_NOTE = 'Google deletes a client that has not been used for 6 months, and emails you 30 days before. If that happens, make a new one the same way.';
  const ROUTES = {
    workspace: { label: 'Google Workspace (my own domain)', steps: WORKSPACE_STEPS },
    personal: { label: 'A gmail.com account', steps: PERSONAL_STEPS, note: PERSONAL_NOTE },
  };
  const ROUTE_ORDER = ['workspace', 'personal'];
  const HELP = {   // the settings of a mailbox and their help records (templates/settings-records.json)
    mode: { id: 'OPT-1115', name: 'Draft or send' },
    approved: { id: 'OPT-1116', name: 'Approved senders' },
    cc: { id: 'OPT-1117', name: 'Always CC' },
    arc: { id: 'OPT-1118', name: 'Forwarded mail (ARC)' },
    cap: { id: 'OPT-1119', name: 'Daily limit' },
  };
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
    question: 'Is this mailbox on your own domain through Google Workspace, or a regular gmail.com account?',
    chooseAgain: 'Choose again', openPage: 'Open this page', picNote: 'This is a drawing, not a screenshot. Google\'s page may look a little different.',
    otherTitle: 'Other ways (if neither of these is offered, or other people\'s accounts must sign in)',
    otherIntro: 'The classic route with an External app.',
    ownTitle: 'This mailbox\'s own Google client (optional)', usesShared: 'Uses the client for this Maestro', usesOwn: 'Uses its own client',
    giveOwn: 'Give it its own client', changeOwn: 'Change its client', useShared: 'Use the client for this Maestro',
    saveOwn: 'Save client', needsAgain: 'It will need to sign in again.', confirm: 'Confirm', showSteps: 'Show the steps', hideSteps: 'Hide the steps',
    ownBtn: 'Google client', modeLabel: 'Draft or send', aboutPrefix: 'About ',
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
    '.am-btn{font:inherit;font-size:13px;padding:5px 12px;min-height:36px;max-width:100%;white-space:normal;overflow-wrap:anywhere;border-radius:8px;border:1px solid var(--border,#444);background:var(--bg-input,#2a2a2a);color:var(--text,#eee);cursor:pointer}',
    '.am-btn-main{background:var(--accent,#6aa9ff);border-color:var(--accent,#6aa9ff);color:#000;font-weight:600}',
    '.am-err{color:var(--text,#eee);border-left:3px solid #e5534b;padding-left:8px;margin:6px 0}',
    '.am-ok{margin:6px 0}',
    '.am-editor{margin:6px 0 10px;padding:8px 10px;border:1px solid var(--border,#444);border-radius:8px;max-width:520px}',
    '.am-radio,.am-arc-row{display:flex;gap:8px;align-items:flex-start;margin:6px 0}',
    '.am-wait-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}',
    '.am-wait-row>span{flex:1 1 240px;min-width:0}',
    '.am-wait-actions{display:flex;gap:8px;flex-wrap:nowrap;flex-shrink:0}',
    '.am-editor textarea{font:inherit;width:100%;min-height:72px;padding:6px 8px;border-radius:6px;border:1px solid var(--border,#444);background:var(--bg-input,#2a2a2a);color:var(--text,#eee);box-sizing:border-box}',
    'a.am-btn{display:inline-flex;align-items:center;justify-content:center;text-decoration:none;box-sizing:border-box}',
    '.am-choice{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0}',
    '.am-choice .am-btn,.am-big{min-height:40px;font-size:14px}',
    '.am-step-text{flex:1 1 220px;min-width:0;overflow-wrap:anywhere}',
    '.am-step-actions{display:flex;flex-wrap:wrap;gap:6px 8px;align-items:center}',
    '.am-step-pic svg{display:block;width:100%;max-width:340px;height:auto;margin:4px 0 4px 1.4em;color:var(--text,#eee)}',
    '.am-pic-note{margin:0 0 0 1.4em;font-size:12px}',
    '.am-other{margin:10px 0}',
    '.am-other-btn{text-align:left;width:100%;box-sizing:border-box}',
    '.am-lab-row{display:flex;align-items:center;gap:4px;flex-wrap:wrap;min-height:36px}',
    '.am-lab{cursor:pointer}',
    '.am-root button.st-info{width:28px;height:28px;min-height:0;padding:0;margin:0 0 0 2px;box-sizing:border-box}',
    '.am-own{margin:10px 0 0;padding-top:8px;border-top:1px solid var(--border,#444)}',
    '.am-own-box{margin:6px 0 10px;max-width:520px}',
    '.am-agent{min-width:0}',
    '.am-root,.am-editor,.am-field input,.am-field textarea{min-width:0;max-width:100%}',
    '@media (max-width:480px){',
    '.am-root .am-btn{min-height:40px;width:auto}',
    '.am-root .am-other-btn,.am-root .am-actions>.am-btn,.am-choice .am-btn,.am-root .am-big,.am-own-box .am-btn{width:100%}',
    '.am-field{max-width:none}.am-field input{min-height:40px;font-size:16px;box-sizing:border-box}',
    '.am-editor textarea{font-size:16px}',
    '.am-editor{max-width:none}',
    '.am-step-actions{flex:0 0 100%;margin-left:1.9em}',
    '.am-step-actions .am-btn{flex:1 1 auto}',
    '.am-wait-actions{display:flex;flex:0 0 100%;flex-wrap:nowrap;gap:8px;width:100%}',
    '.am-wait-actions .am-btn{flex:1 1 0;width:auto;min-width:0}',
    '.am-root button.st-info{width:40px;height:40px}',
    '.am-lab-row{min-height:40px}',
    '.am-row{gap:6px 10px}',
    '}',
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
    const helpApi = () => { const H = e.help !== undefined ? e.help : (rootWin && rootWin.hubSettingsHelp); return H && typeof H.open === 'function' && typeof H.load === 'function' ? H : null; };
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
    // The ⓘ beside a setting's label: pressing it opens the setting's help record. Not drawn when the help module is not on the page.
    const infoBtn = (key) => {
      const H = helpApi(); const hp = HELP[key];
      if (!H || !hp) return null;
      const b = h('button', 'st-info');
      b.setAttribute('type', 'button'); b.setAttribute('aria-label', T.aboutPrefix + hp.name); b.setAttribute('aria-haspopup', 'dialog');
      const g = h('span', null, 'ⓘ'); g.setAttribute('aria-hidden', 'true'); b.appendChild(g);
      b.addEventListener('click', (ev) => { if (ev && ev.preventDefault) ev.preventDefault(); return openHelp(key, b); });
      return b;
    };
    async function openHelp(key, b) {
      const H = helpApi(); if (!H) return;
      try { await H.load(); H.open(HELP[key].id, b); } catch (_) { /* the help is an extra: the setting still works */ }
    }
    // A label row: the label words (pressing them opens the help too) and the ⓘ right after them.
    const labelRow = (key, text, tag) => {
      const row = h('div', 'am-lab-row');
      const lab = h(tag || 'span', 'am-lab', text);
      if (helpApi()) lab.addEventListener('click', () => openHelp(key, row.querySelector('button.st-info') || lab));
      row.appendChild(lab);
      const ib = infoBtn(key); if (ib) row.appendChild(ib);
      return row;
    };
    // Drawings are SVG nodes made with createElementNS (never markup strings).
    const SVGNS = 'http://www.w3.org/2000/svg';
    const sv = (tag, attrs, text) => {
      const n = d.createElementNS(SVGNS, tag);
      for (const k of Object.keys(attrs || {})) n.setAttribute(k, String(attrs[k]));
      if (text != null) n.textContent = String(text);
      return n;
    };
    const rect = (svg, x, y, w, hh, label, bold) => {
      svg.appendChild(sv('rect', { x, y, width: w, height: hh, rx: 6, fill: 'none', stroke: 'currentColor', 'stroke-width': bold ? 2 : 1 }));
      if (label) svg.appendChild(sv('text', { x: x + 8, y: y + hh / 2 + 4, 'font-size': 12, fill: 'currentColor' }, label));
    };
    const arrow = (svg, x1, y1, x2, y2) => {
      svg.appendChild(sv('line', { x1, y1, x2, y2, stroke: 'currentColor', 'stroke-width': 2 }));
      svg.appendChild(sv('polygon', { points: (x2 + ',' + y2 + ' ' + (x2 + 8) + ',' + (y2 - 5) + ' ' + (x2 + 8) + ',' + (y2 + 5)), fill: 'currentColor' }));
    };
    function drawing(kind) {
      if (typeof d.createElementNS !== 'function') return null;
      const svg = sv('svg', { viewBox: '0 0 340 170', role: 'img', xmlns: SVGNS });
      if (kind === 'form') {
        svg.setAttribute('aria-label', 'Drawing of the Personal mode form: the box "Application type" with "Desktop app" chosen, the tick box for the Terms of Service, and the "Continue" button. An arrow points to "Desktop app".');
        svg.appendChild(sv('text', { x: 10, y: 22, 'font-size': 12, fill: 'currentColor' }, 'Application type'));
        rect(svg, 110, 34, 150, 28, 'Desktop app', true);
        arrow(svg, 300, 48, 270, 48);
        svg.appendChild(sv('text', { x: 278, y: 72, 'font-size': 11, fill: 'currentColor' }, 'choose this'));
        rect(svg, 10, 88, 16, 16, null, false);
        svg.appendChild(sv('text', { x: 34, y: 101, 'font-size': 12, fill: 'currentColor' }, 'I accept the Terms of Service'));
        rect(svg, 10, 128, 90, 30, 'Continue', true);
      } else {
        svg.setAttribute('aria-label', 'Drawing of the "OAuth client created" window: a line for the Client ID, a line for the Client secret, and the "Download JSON" button. An arrow points to "Download JSON".');
        svg.appendChild(sv('text', { x: 10, y: 20, 'font-size': 13, 'font-weight': 700, fill: 'currentColor' }, 'OAuth client created'));
        svg.appendChild(sv('text', { x: 10, y: 48, 'font-size': 12, fill: 'currentColor' }, 'Client ID'));
        rect(svg, 110, 34, 220, 22, '...apps.googleusercontent.com', false);
        svg.appendChild(sv('text', { x: 10, y: 84, 'font-size': 12, fill: 'currentColor' }, 'Client secret'));
        rect(svg, 110, 70, 220, 22, '••••••••••••', false);
        rect(svg, 110, 122, 130, 30, 'Download JSON', true);
        arrow(svg, 300, 137, 250, 137);
        svg.appendChild(sv('text', { x: 255, y: 165, 'font-size': 11, fill: 'currentColor' }, 'press this'));
      }
      return svg;
    }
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
    let route = null;           // 'workspace' | 'personal' once the person has chosen
    let otherOpen = false;      // the folded "Other ways" section
    const ownOpen = new Set();  // agents whose "Google client" editor is open (the rows without a connected mailbox)
    const timers = new Map();   // agent -> poll timer handle
    const tabs = new Map();     // agent -> the sign-in tab
    const savedFor = new Set(); // agents whose settings were just saved: their row says "Saved." once
    const stopPoll = (agent) => { const t = timers.get(agent); if (t) clearT(t); timers.delete(agent); };

    // ---- the client card ----------------------------------------------------------------------------------------------
    // One numbered list: the words, then (on the line below on a phone) an "Open this page" link button and a Copy button for each value to type.
    function drawStepList(parent, steps) {
      const ol = h('ol', 'am-steps');
      steps.forEach((s, i) => {
        const li = h('li', 'am-step');
        li.appendChild(h('span', 'am-num', String(i + 1)));
        li.appendChild(h('span', 'am-step-text', s.text));
        if (s.link || (s.copy && s.copy.length)) {
          const acts = h('div', 'am-step-actions');
          if (s.link) {
            const a = h('a', 'am-btn am-link', T.openPage);
            a.setAttribute('href', s.link); a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener noreferrer');
            a.setAttribute('aria-label', T.openPage + ': ' + s.link.replace(/^https:\/\//, ''));
            acts.appendChild(a);
          }
          for (const value of (s.copy || [])) {
            const label = T.copy + ' ' + value;
            const cb = button(label, '', async () => {
              try { await copyText(value); cb.textContent = T.copied; setT(() => { cb.textContent = label; }, 1500); } catch { /* the value is shown in the step */ }
            });
            cb.setAttribute('aria-label', label);
            acts.appendChild(cb);
          }
          li.appendChild(acts);
        }
        const pic = h('div', 'am-step-pic');   // the slot for the step's drawing
        const svg = s.pic ? drawing(s.pic) : null;
        if (svg) { pic.appendChild(svg); pic.appendChild(h('p', 'am-dim am-pic-note', T.picNote)); }
        li.appendChild(pic);
        ol.appendChild(li);
      });
      parent.appendChild(ol);
    }
    // The Client ID and Client secret boxes and the file button. Posts to `url` ({clientId, clientSecret} or {json}); the secret never stays in the page.
    function drawInputs(parent, url, onSaved, onCancel, saveLabel) {
      const field = (label, type) => {
        const w = h('label', 'am-field'); w.appendChild(h('span', null, label));
        const inp = h('input'); inp.setAttribute('type', type); inp.setAttribute('autocomplete', 'off'); inp.setAttribute('aria-label', label);
        w.appendChild(inp); parent.appendChild(w); return inp;
      };
      const idIn = field(T.clientId, 'text');
      const secIn = field(T.clientSecret, 'password');
      const slot = h('div', 'am-slot');
      async function post(body) {
        setAlert(slot, '');
        const r = await call('POST', url, body);
        secIn.value = '';   // the secret never stays in the page
        if (!r.ok || r.json.ok === false) { setAlert(slot, errText(r)); return; }
        idIn.value = '';
        await onSaved();
      }
      const actions = h('div', 'am-actions');
      actions.appendChild(button(saveLabel || T.save, 'am-btn-main', async () => {
        const clientId = String(idIn.value || '').trim(), clientSecret = String(secIn.value || '').trim();
        if (!clientId || !clientSecret) { setAlert(slot, T.bothBoxes); return; }
        await post({ clientId, clientSecret });
      }));
      if (onCancel) actions.appendChild(button(T.cancel, '', onCancel));
      parent.appendChild(actions);
      parent.appendChild(h('p', 'am-dim', T.fileOr));
      const file = h('input'); file.setAttribute('type', 'file'); file.setAttribute('accept', '.json,application/json'); file.hidden = true;
      file.addEventListener('change', async () => {
        const fl = file.files && file.files[0];
        if (!fl) return;
        let text = '';
        try { text = await readFile(fl); } catch { setAlert(slot, T.badFile); return; }
        try { file.value = ''; } catch (_) { /* some browsers refuse */ }
        await post({ json: text });
      });
      parent.appendChild(file);
      parent.appendChild(button(T.fileBtn, '', () => { try { file.click(); } catch (_) { /* ignore */ } }));
      parent.appendChild(slot);
    }
    function drawClientForm(canCancel) {
      clear(clientBox);
      clientBox.appendChild(h('h5', null, TITLE));
      clientBox.appendChild(h('p', 'am-dim', INTRO));
      clientBox.appendChild(h('p', null, T.question));
      const choice = h('div', 'am-choice');
      for (const key of ROUTE_ORDER) {
        const b = button(ROUTES[key].label, 'am-big' + (route === key ? ' am-btn-main' : ''), () => { route = key; draw(); });
        b.setAttribute('aria-pressed', route === key ? 'true' : 'false');
        choice.appendChild(b);
      }
      clientBox.appendChild(choice);
      if (route && ROUTES[route]) {
        const rt = ROUTES[route];
        drawStepList(clientBox, rt.steps);
        if (rt.note) clientBox.appendChild(h('p', 'am-dim am-route-note', rt.note));
      }
      // folded: pressing the line opens it (never hover)
      const other = h('div', 'am-other');
      const ob = button((otherOpen ? '▾ ' : '▸ ') + T.otherTitle, 'am-other-btn', () => { otherOpen = !otherOpen; draw(); });
      ob.setAttribute('aria-expanded', otherOpen ? 'true' : 'false');
      other.appendChild(ob);
      if (otherOpen) {
        other.appendChild(h('p', 'am-dim', T.otherIntro));
        drawStepList(other, OTHER_STEPS);
        other.appendChild(h('p', 'am-dim am-route-note', OTHER_NOTE));
      }
      clientBox.appendChild(other);
      clientBox.appendChild(h('p', 'am-dim am-expiry', EXPIRY_NOTE));
      drawInputs(clientBox, BASE + '/client', async () => { changing = false; await load(); }, canCancel ? () => { changing = false; draw(); } : null);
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
      if (status === 'none' || status === 'needs_signin') {   // no Settings editor yet: the mailbox's own Google client is reached from its row
        const ob = button(T.ownBtn, '', () => {
          if (ownOpen.delete(r.agent)) clear(editor); else { ownOpen.add(r.agent); drawOwn(editor, r); }
        });
        ob.setAttribute('aria-label', T.ownBtn + ': ' + r.display);
        row.appendChild(ob);
        if (ownOpen.has(r.agent)) drawOwn(editor, r);
      }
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
    // "This mailbox's own Google client (optional)": which client the mailbox uses, give it its own (POST .../client) or go back to the
    // client of this Maestro (DELETE .../client, asked once). The row says "Needs sign in" after either, because the server drops the old sign-in.
    function drawOwn(slot, r, inEditor) {
      if (!inEditor) clear(slot);
      const mb = r.mb || {};
      const own = !!(mb.client && mb.client.own);
      const url = BASE + '/' + encodeURIComponent(r.agent) + '/client';
      const wrap = h('div', 'am-own');
      wrap.appendChild(h('h5', null, T.ownTitle));
      wrap.appendChild(h('p', 'am-own-state', own ? T.usesOwn + ' (…' + lastSix(mb.client.clientId) + ')' : T.usesShared));
      const acts = h('div', 'am-actions');
      const formSlot = h('div', 'am-own-box');
      const msg = h('div', 'am-slot');
      acts.appendChild(button(own ? T.changeOwn : T.giveOwn, '', () => {
        clear(formSlot); setAlert(msg, '');
        const stepsSlot = h('div', 'am-own-steps');
        let shown = false;
        const tb = button(T.showSteps, '', () => {
          shown = !shown; clear(stepsSlot);
          if (shown) drawStepList(stepsSlot, PERSONAL_STEPS);
          tb.textContent = shown ? T.hideSteps : T.showSteps;
        });
        formSlot.appendChild(tb); formSlot.appendChild(stepsSlot);
        drawInputs(formSlot, url, async () => { ownOpen.delete(r.agent); await load(); }, () => clear(formSlot), T.saveOwn);
      }));
      if (own) {
        acts.appendChild(button(T.useShared, '', () => {
          clear(formSlot); setAlert(msg, '');
          formSlot.appendChild(h('p', null, T.needsAgain));
          const yes = h('div', 'am-actions');
          const okB = button(T.confirm, 'am-btn-main', async () => {
            const x = await call('DELETE', url);
            if (!x.ok || x.json.ok === false) { setAlert(msg, errText(x)); return; }
            ownOpen.delete(r.agent);
            await load();
          });
          const noB = button(T.cancel, '', () => clear(formSlot));
          yes.appendChild(okB);
          yes.appendChild(noB);
          try {   // the recommendation line (words: hubRecommend.DEFAULTS.mailShared) and the mark on its button; nothing without hubRecommend
            const R = (rootWin && rootWin.hubRecommend) || (typeof hubRecommend !== 'undefined' ? hubRecommend : null);
            const w = R && R.DEFAULTS && R.DEFAULTS.mailShared;
            const btns = { go: okB, keep: noB };
            if (w && btns[w.choice]) {
              okB.setAttribute('data-label', 'go'); noB.setAttribute('data-label', 'keep');
              const rec = { choice: w.choice, label: btns[w.choice].textContent, why: w.why };
              formSlot.appendChild(R.el(rec, d));
              R.mark([okB, noB], rec);
            }
          } catch (_) { /* the question works without the line */ }
          formSlot.appendChild(yes);
        }));
      }
      wrap.appendChild(acts); wrap.appendChild(formSlot); wrap.appendChild(msg);
      slot.appendChild(wrap);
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
      box.appendChild(labelRow('mode', T.modeLabel));
      for (const [val, label] of [['draft', T.modeDraft], ['send', T.modeSend]]) {
        const w = h('label', 'am-radio');
        const inp = h('input');
        inp.setAttribute('type', 'radio'); inp.setAttribute('name', modeName); inp.setAttribute('value', val); inp.setAttribute('aria-label', label);
        inp.checked = (mb.mode === 'send') === (val === 'send');
        w.appendChild(inp); w.appendChild(h('span', null, label));
        box.appendChild(w); radios[val] = inp;
      }
      const area = (key, label, list) => {
        const w = h('div', 'am-field'); w.appendChild(labelRow(key, label));
        const ta = h('textarea'); ta.setAttribute('aria-label', label); ta.setAttribute('rows', '4'); ta.setAttribute('spellcheck', 'false');
        ta.value = (Array.isArray(list) ? list : []).join('\n');
        w.appendChild(ta); box.appendChild(w); return ta;
      };
      const approvedBox = area('approved', T.approved, mb.approved);
      // the ARC switches, one per address as typed above (kept while the list is edited)
      box.appendChild(labelRow('arc', T.arcTitle, 'p'));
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
      const ccBox = area('cc', T.cc, mb.cc);
      // the daily limit: a whole number from 1 to 200 (the server checks it again)
      const capWrap = h('div', 'am-field'); capWrap.appendChild(labelRow('cap', T.cap));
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
      drawOwn(box, r, true);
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
      drawList();   // always: a gmail.com mailbox may have only its own client and no client for this Maestro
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

  return { mount, okLink, ROUTES, OTHER_STEPS, PERSONAL_STEPS, WORKSPACE_STEPS, HELP, TITLE, T, CSS, POLL_MS };
});
