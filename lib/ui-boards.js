/**
 * ui-boards.js: the Boards view, the owner's side of team boards (shared by index.html and mobile.html; same words on both).
 *
 * Draws GET /api/boards ({ ok, on, boards: [{ id, name, purpose, members, noteCount, lastNoteAt, archived, ... }] }) and, for one
 * board, GET /api/boards/:id/notes. Everything on screen is set with textContent (names, purposes, notes and agents' words are never
 * markup). A list of boards; press one to read its notes oldest to newest; a small form to post a note as the owner; "New board"
 * (name, purpose, agents to pick; the server's warnings are shown plainly before saving, with Save anyway / Cancel); an "x" beside
 * each agent to remove it; Archive; Delete. Remove, Archive and Delete ask first through hubConfirm.yesNo, with the words in
 * hubRecommend.DEFAULTS (boardMemberRemove, boardArchive, boardDelete) and the safe button first.
 *
 * Browser: window.BoardsView.
 *   open(container, opts)  draw into the container, fetch, poll every 60 s while it is on the page.
 *                          opts: phone, heading (false: the panel bar already says Boards), agents() -> [{ name, display }], doc, fetch,
 *                          confirm (default window.hubConfirm), recommend (default window.hubRecommend)
 *   close()  refresh()  onChanged() (the boards_changed event: fetch again after about a second)
 *   available(opts) -> Promise<boolean>   true for an admin when the behaviour change 'team-boards' is on (the entries use it)
 * Pure helpers (tested in Node): WORDS, fmtTime(ms, now), countWords(n), memberWords(list), authorWords(a), defaults(key).
 * Node (tests): module.exports.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.BoardsView = api;
})(typeof window !== 'undefined' ? window : null, function (rootWin) {
  'use strict';
  const WORDS = {
    heading: 'Boards',
    refresh: 'Refresh',
    loading: 'Loading…',
    loadFailed: 'Could not load the boards. Try Refresh.',
    off: 'Team boards are off. Turn on “Agents can keep shared notes for a team” under Settings, For your review.',
    none: 'No boards yet. Agents start one for a project that has several of them, or you can start one here.',
    newBoard: 'New board',
    back: '‹ Boards',
    archived: 'Archived',
    archivedNote: 'This board is archived. No new notes can be added.',
    agents: 'Agents',
    noAgents: 'No agents',
    noNotes: 'No notes yet.',
    lastNote: 'Last note {t}',
    you: 'You',
    refs: 'Files',
    postHeading: 'Add a note',
    titleLabel: 'Title',
    bodyLabel: 'Note',
    post: 'Post note',
    posting: 'Posting…',
    posted: 'Note posted.',
    archive: 'Archive',
    del: 'Delete',
    removeAria: 'Remove {name} from this board',
    nameLabel: 'Name',
    purposeLabel: 'What it is for',
    pickLabel: 'Agents on this board',
    findAgent: 'Find an agent',
    save: 'Save board',
    saving: 'Saving…',
    saved: 'Board saved.',
    cancel: 'Cancel',
    saveAnyway: 'Save anyway',
    warnHead: 'Before you save',
    needName: 'Give the board a name.',
    needAgents: 'Pick at least one agent.',
    needTitle: 'Give the note a title.',
    needBody: 'Write something in the note.',
    gone: 'That board is not there any more.',
    failed: 'That did not work. Nothing was changed.',
    done: { archive: 'Board archived.', del: 'Board deleted.', member: 'Agent removed from the board.' },
  };
  const PAGE = 50;       // notes per fetch (the server's own cap)
  const MAX_PAGES = 12;  // 600 notes at most (a live board keeps 500)
  const POLL_MS = 60000;
  const DEBOUNCE_MS = 1000;
  const STYLE_ID = 'mm-boards-style';
  const CSS = [
    '.bd-root { box-sizing: border-box; padding: 4px 2px 16px; color: var(--text, #F3F4F6); font: inherit; overflow-wrap: anywhere; }',
    '.bd-root.bd-phone { padding: 8px 12px 24px; }',   // the phone screens' inner padding (mobile.html #tasks-body); the desktop panel keeps its own
    '.bd-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0 0 10px; }',
    '.bd-bar h2 { flex: 1 1 auto; margin: 0; font-size: 1.1em; }',
    '.bd-btn { min-height: 36px; padding: 6px 12px; border-radius: 8px; border: 1px solid var(--border-strong, var(--border, #333846)); background: transparent; color: var(--text, #F3F4F6); font: inherit; cursor: pointer; }',
    '.bd-btn.bd-primary { border-color: var(--accent, #2563EB); background: var(--accent, #2563EB); color: var(--on-color-text, #ffffff); }',
    '.bd-btn.bd-danger { border-color: var(--error-text, #F28B82); color: var(--error-text, #F28B82); }',
    '.bd-btn[disabled] { opacity: 0.6; cursor: default; }',
    '.bd-msg { min-height: 1.3em; margin: 0 0 8px; font-size: 0.92em; color: var(--text-dim, #9CA3AF); }',
    '.bd-msg.bd-err { color: var(--error-text, #F28B82); }',
    '.bd-list { display: flex; flex-direction: column; gap: 8px; }',
    '.bd-row { display: block; width: 100%; box-sizing: border-box; text-align: left; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--border, #333846); background: var(--bg-card, #14171F); color: inherit; font: inherit; cursor: pointer; }',
    '.bd-row-name { font-weight: 700; }',
    '.bd-tag { margin-left: 8px; padding: 1px 8px; border-radius: 10px; border: 1px solid var(--border, #333846); font-size: 0.85em; font-weight: 400; color: var(--text-dim, #9CA3AF); }',
    '.bd-line { margin-top: 3px; font-size: 0.92em; color: var(--text-dim, #9CA3AF); }',
    '.bd-members { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 8px 0; }',
    '.bd-member { display: inline-flex; align-items: center; gap: 2px; padding: 0 0 0 10px; border-radius: 16px; border: 1px solid var(--border, #333846); }',
    '.bd-member button { min-width: 36px; min-height: 36px; border: 0; background: transparent; color: var(--text-dim, #9CA3AF); font: inherit; cursor: pointer; }',
    '.bd-actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0 12px; }',
    '.bd-note { margin: 0 0 8px; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border, #333846); background: var(--bg-card, #14171F); }',
    '.bd-note-head { font-size: 0.88em; color: var(--text-dim, #9CA3AF); }',
    '.bd-note-title { margin-top: 2px; font-weight: 700; }',
    '.bd-note-body { margin-top: 2px; white-space: pre-wrap; line-height: 1.4; }',
    '.bd-form { display: flex; flex-direction: column; gap: 6px; margin: 10px 0; padding: 10px; border-radius: 10px; border: 1px solid var(--border, #333846); }',
    '.bd-form label { font-size: 0.92em; color: var(--text-dim, #9CA3AF); }',
    '.bd-form input[type=text], .bd-form textarea { box-sizing: border-box; width: 100%; padding: 8px; border-radius: 8px; border: 1px solid var(--border, #333846); background: var(--bg-input, transparent); color: inherit; font: inherit; }',
    '.bd-form textarea { min-height: 84px; resize: vertical; }',
    '.bd-pick { max-height: 220px; overflow: auto; padding: 4px 8px; border-radius: 8px; border: 1px solid var(--border, #333846); }',
    '.bd-pick label { display: flex; align-items: center; gap: 8px; min-height: 36px; color: inherit; font-size: 1em; }',
    '.bd-form[hidden], .bd-pick label[hidden] { display: none; }',
    '.bd-warn { padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border-strong, #5b6272); }',
    '.bd-warn p { margin: 4px 0; }',
  ].join('\n');

  // ── pure words ──
  const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
  function fmtTime(ms, now) {
    const t = typeof ms === 'number' ? ms : Date.parse(ms);
    if (!Number.isFinite(t)) return '';
    const d = new Date(t), n = new Date(typeof now === 'number' ? now : Date.now());
    const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    if (d.toDateString() === n.toDateString()) return time;
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ' + time;
  }
  function countWords(n) { n = Number(n) || 0; return n === 1 ? '1 note' : n + ' notes'; }
  function memberWords(list, label) {
    const names = (Array.isArray(list) ? list : []).map((n) => (label ? label(n) : str(n))).filter(Boolean);
    return names.length ? names.join(', ') : WORDS.noAgents;
  }
  function authorWords(a, label) { return a === 'owner' ? WORDS.you : (label ? label(a) : str(a)); }
  /** The { choice, why } of one confirm (hubRecommend.DEFAULTS[key]). */
  function defaults(key, rec) {
    let R = rec || (rootWin && rootWin.hubRecommend) || null;
    if (!R) { try { R = require('./ui-recommend.js'); } catch { R = null; } }
    return (R && R.DEFAULTS && R.DEFAULTS[key]) || null;
  }

  // ── state ──
  const st = {
    box: null, doc: null, opts: {}, fetch: null, phone: false, open: false,
    on: null, boards: [], loaded: false, error: '', note: '', noteErr: false,
    boardId: null, board: null, notes: [], busy: false,
    newOpen: false, warnings: null, sig: '', force: false, seq: 0, poll: null, deb: null,
    draft: { name: '', purpose: '', members: new Set(), filter: '', title: '', body: '' },
    els: {},
  };

  function ensureStyle(doc) {
    try {
      if (!doc || typeof doc.createElement !== 'function') return;
      if (typeof doc.getElementById === 'function' && doc.getElementById(STYLE_ID)) return;
      const host = doc.head || doc.documentElement;
      if (!host || typeof host.appendChild !== 'function') return;
      const s = doc.createElement('style');
      s.id = STYLE_ID;
      s.textContent = CSS;
      host.appendChild(s);
    } catch { /* the view still reads without the style */ }
  }
  const mk = (tag, cls, text) => {
    const e = st.doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null && text !== '') e.textContent = text;
    return e;
  };
  const clear = (e) => { e.textContent = ''; };
  const labelOf = (name) => {
    try {
      const list = st.opts.agents ? st.opts.agents() : [];
      const a = (list || []).find((x) => x && x.name === name);
      return (a && (a.display || a.name)) || name;
    } catch { return name; }
  };
  function say(text, isErr) {
    st.note = text || ''; st.noteErr = !!isErr;
    const m = st.els.msg;
    if (m) { m.textContent = st.note; m.className = 'bd-msg' + (isErr ? ' bd-err' : ''); m.setAttribute('role', isErr ? 'alert' : 'status'); }
  }

  // ── talking to the server ──
  async function call(method, url, body) {
    const f = st.fetch || (rootWin && rootWin.fetch ? rootWin.fetch.bind(rootWin) : null);
    if (!f) return { status: 0, data: null };
    try {
      const r = await f(url, { method, credentials: 'include', headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
      let data = null;
      try { data = await r.json(); } catch { data = null; }
      return { status: r.status, data };
    } catch { return { status: 0, data: null }; }
  }
  const errText = (r) => (r && r.data && typeof r.data.error === 'string' && r.data.error !== 'admin_only' && r.data.error) || WORDS.failed;

  async function loadList() {
    const r = await call('GET', '/api/boards');
    if (r.status !== 200 || !r.data) { st.error = WORDS.loadFailed; return false; }
    st.error = ''; st.on = r.data.on === true; st.boards = Array.isArray(r.data.boards) ? r.data.boards : []; st.loaded = true;
    return true;
  }
  async function loadNotes(id) {
    let since = 0; const all = []; let board = null;
    for (let i = 0; i < MAX_PAGES; i++) {
      const r = await call('GET', '/api/boards/' + encodeURIComponent(id) + '/notes?since=' + since + '&limit=' + PAGE);
      if (r.status === 404) return { gone: true };
      if (r.status !== 200 || !r.data) return { failed: true };
      board = r.data.board || board;
      const got = Array.isArray(r.data.notes) ? r.data.notes : [];
      all.push(...got);
      if (got.length < PAGE) break;
      const last = Number(got[got.length - 1].seq);
      if (!Number.isFinite(last) || last <= since) break;
      since = last;
    }
    return { board, notes: all };
  }
  async function refresh() {
    if (!st.open) return;
    if (st.box && st.box.isConnected === false) { close(); return; }   // its panel left the page
    const my = ++st.seq;
    const ok = await loadList();
    if (my !== st.seq || !st.open) return;
    if (ok && st.boardId) {
      const n = await loadNotes(st.boardId);
      if (my !== st.seq || !st.open) return;
      if (n.gone) { st.boardId = null; st.board = null; st.notes = []; say(WORDS.gone, true); }
      else if (n.failed) st.error = WORDS.loadFailed;
      else { st.board = n.board; st.notes = n.notes; }
    }
    const sig = JSON.stringify([st.on, st.boards, st.boardId, st.notes, st.error]);
    if (sig === st.sig && !st.force) return;   // nothing new: leave the page (and what is being typed) alone
    st.sig = sig; st.force = false;
    draw();
  }

  // ── asking first ──
  async function confirmFirst(key, question, words) {
    const hc = st.opts.confirm || (rootWin && rootWin.hubConfirm) || null;
    if (!hc || typeof hc.yesNo !== 'function') return false;   // nothing to ask with: nothing is done
    const d = defaults(key, st.opts.recommend) || { choice: 'no', why: '' };
    try { return (await hc.yesNo(question, { yes: words.yes, no: words.no, danger: !!words.danger, recommend: d.choice, why: d.why }, st.doc)) === true; } catch { return false; }
  }
  async function act(method, url, body, doneText) {
    if (st.busy) return;
    st.busy = true;
    const r = await call(method, url, body);
    st.busy = false;
    if (r.status === 200 && r.data && r.data.ok) { say(doneText, false); return true; }
    say(r.status === 404 ? WORDS.gone : errText(r), true);
    return false;
  }
  async function removeMember(b, name) {
    const q = 'Remove ' + labelOf(name) + ' from the board “' + b.name + '”?';
    if (!(await confirmFirst('boardMemberRemove', q, { yes: 'Remove', no: 'Keep', danger: true }))) return;
    await act('POST', '/api/boards/' + encodeURIComponent(b.id) + '/members/remove', { agent: name }, WORDS.done.member);
    await refresh();
  }
  async function archiveBoard(b) {
    if (!(await confirmFirst('boardArchive', 'Archive the board “' + b.name + '”?', { yes: 'Archive', no: 'Not now', danger: false }))) return;
    await act('POST', '/api/boards/' + encodeURIComponent(b.id) + '/archive', {}, WORDS.done.archive);
    await refresh();
  }
  async function deleteBoard(b) {
    if (!(await confirmFirst('boardDelete', 'Delete the board “' + b.name + '” and all its notes?', { yes: 'Delete it', no: 'Keep it', danger: true }))) return;
    const ok = await act('DELETE', '/api/boards/' + encodeURIComponent(b.id), null, WORDS.done.del);
    if (ok) { st.boardId = null; st.board = null; st.notes = []; }
    await refresh();
  }
  async function postNote() {
    const b = st.board; if (!b || st.busy) return;
    const title = st.draft.title.trim(), body = st.draft.body;
    if (!title) { say(WORDS.needTitle, true); return; }
    if (!body.trim()) { say(WORDS.needBody, true); return; }
    st.busy = true; say('', false);
    if (st.els.postBtn) { st.els.postBtn.disabled = true; st.els.postBtn.textContent = WORDS.posting; }
    const r = await call('POST', '/api/boards/' + encodeURIComponent(b.id) + '/notes', { title, body });
    st.busy = false;
    if (st.els.postBtn) { st.els.postBtn.disabled = false; st.els.postBtn.textContent = WORDS.post; }
    if (r.status === 200 && r.data && r.data.ok) {
      st.draft.title = ''; st.draft.body = '';
      if (st.els.titleIn) st.els.titleIn.value = '';
      if (st.els.bodyIn) st.els.bodyIn.value = '';
      say(WORDS.posted, false);
      await refresh();
    } else say(r.status === 404 ? WORDS.gone : errText(r), true);
  }
  async function saveBoard(confirm) {
    if (st.busy) return;
    const d = st.draft;
    if (!d.name.trim()) { say(WORDS.needName, true); return; }
    if (!d.members.size) { say(WORDS.needAgents, true); return; }
    st.busy = true; say('', false);
    const r = await call('POST', '/api/boards', { name: d.name.trim(), purpose: d.purpose.trim(), members: Array.from(d.members), ...(confirm ? { confirm: true } : {}) });
    st.busy = false;
    if (r.status === 200 && r.data && r.data.saved === false && Array.isArray(r.data.warnings)) {
      st.warnings = r.data.warnings.map(str).filter(Boolean);
      drawForm(); return;
    }
    if (r.status === 200 && r.data && r.data.ok) {
      st.newOpen = false; st.warnings = null;
      st.draft.name = ''; st.draft.purpose = ''; st.draft.members = new Set(); st.draft.filter = '';
      say(WORDS.saved, false);
      drawForm();
      await refresh();
      return;
    }
    st.warnings = null; drawForm();
    say(errText(r), true);
  }

  // ── drawing ──
  function btn(label, cls, onClick, aria) {
    const b = mk('button', 'bd-btn' + (cls ? ' ' + cls : ''), label);
    b.setAttribute('type', 'button');
    if (aria) b.setAttribute('aria-label', aria);
    b.addEventListener('click', onClick);
    return b;
  }
  function field(label, input, id) {
    const wrap = mk('div', 'bd-field');
    const l = mk('label', '', label);
    input.id = id; l.setAttribute('for', id);
    wrap.appendChild(l); wrap.appendChild(input);
    return wrap;
  }
  function drawForm() {
    const f = st.els.form; if (!f) return;
    clear(f);
    f.hidden = !st.newOpen;
    if (!st.newOpen) return;
    f.className = 'bd-form';
    const d = st.draft;
    const name = mk('input'); name.setAttribute('type', 'text'); name.setAttribute('maxlength', '60'); name.value = d.name;
    name.addEventListener('input', () => { d.name = name.value; });
    f.appendChild(field(WORDS.nameLabel, name, 'bd-new-name'));
    const purpose = mk('textarea'); purpose.setAttribute('maxlength', '300'); purpose.value = d.purpose;
    purpose.addEventListener('input', () => { d.purpose = purpose.value; });
    f.appendChild(field(WORDS.purposeLabel, purpose, 'bd-new-purpose'));
    f.appendChild(mk('label', '', WORDS.pickLabel));
    const find = mk('input'); find.setAttribute('type', 'text'); find.setAttribute('placeholder', WORDS.findAgent); find.setAttribute('aria-label', WORDS.findAgent); find.value = d.filter;
    f.appendChild(find);
    const pick = mk('div', 'bd-pick');
    let agents = [];
    try { agents = (st.opts.agents ? st.opts.agents() : []) || []; } catch { agents = []; }
    const rows = [];
    for (const a of agents) {
      if (!a || !a.name) continue;
      const row = mk('label');
      const cb = mk('input'); cb.setAttribute('type', 'checkbox'); cb.checked = d.members.has(a.name);
      cb.addEventListener('change', () => { if (cb.checked) d.members.add(a.name); else d.members.delete(a.name); });
      row.appendChild(cb);
      row.appendChild(mk('span', '', a.display || a.name));
      row.__label = String(a.display || a.name).toLowerCase();
      pick.appendChild(row); rows.push(row);
    }
    const applyFilter = () => { const q = d.filter.trim().toLowerCase(); for (const r of rows) r.hidden = !!q && !r.__label.includes(q); };
    find.addEventListener('input', () => { d.filter = find.value; applyFilter(); });
    applyFilter();
    f.appendChild(pick);
    if (st.warnings && st.warnings.length) {
      const w = mk('div', 'bd-warn'); w.setAttribute('role', 'alert');
      w.appendChild(mk('strong', '', WORDS.warnHead));
      for (const line of st.warnings) w.appendChild(mk('p', '', line));
      const row = mk('div', 'bd-actions');
      row.appendChild(btn(WORDS.cancel, '', () => { st.warnings = null; drawForm(); }));
      row.appendChild(btn(WORDS.saveAnyway, 'bd-primary', () => saveBoard(true)));
      w.appendChild(row);
      f.appendChild(w);
    } else {
      const row = mk('div', 'bd-actions');
      row.appendChild(btn(WORDS.cancel, '', () => { st.newOpen = false; st.warnings = null; say('', false); drawForm(); }));
      row.appendChild(btn(WORDS.save, 'bd-primary', () => saveBoard(false)));
      f.appendChild(row);
    }
  }
  function drawBar() {
    const bar = st.els.bar; clear(bar);
    if (st.opts.heading !== false) bar.appendChild(mk('h2', '', WORDS.heading)); else bar.appendChild(mk('span', 'bd-spacer'));
    if (st.on && !st.boardId) bar.appendChild(btn(WORDS.newBoard, 'bd-primary', () => { st.newOpen = !st.newOpen; st.warnings = null; drawForm(); }));
    bar.appendChild(btn(WORDS.refresh, '', () => { refresh(); }));
  }
  function drawList(main) {
    if (!st.loaded) { main.appendChild(mk('p', 'bd-line', st.error || WORDS.loading)); return; }
    if (st.error) main.appendChild(mk('p', 'bd-msg bd-err', st.error));
    if (st.on === false) main.appendChild(mk('p', 'bd-line', WORDS.off));
    if (!st.boards.length) { main.appendChild(mk('p', 'bd-line', WORDS.none)); return; }
    const list = mk('div', 'bd-list');
    for (const b of st.boards) {
      const row = mk('button', 'bd-row'); row.setAttribute('type', 'button');
      const head = mk('div', 'bd-row-name', str(b.name));
      if (b.archived || b.archivedAt) head.appendChild(mk('span', 'bd-tag', WORDS.archived));
      row.appendChild(head);
      if (str(b.purpose)) row.appendChild(mk('div', 'bd-line', str(b.purpose)));
      row.appendChild(mk('div', 'bd-line', WORDS.agents + ': ' + memberWords(b.members, labelOf)));
      const n = Number(b.noteCount != null ? b.noteCount : b.notes) || 0;
      const last = b.lastNoteAt || b.lastNote;
      row.appendChild(mk('div', 'bd-line', countWords(n) + (n && last ? ' · ' + WORDS.lastNote.replace('{t}', fmtTime(last)) : '')));
      row.addEventListener('click', () => { st.boardId = b.id; st.board = b; st.notes = []; say('', false); refresh(); });
      list.appendChild(row);
    }
    main.appendChild(list);
  }
  function drawBoard(main) {
    const b = st.board || st.boards.find((x) => x.id === st.boardId);
    if (!b) { main.appendChild(mk('p', 'bd-line', WORDS.loading)); return; }
    const archived = !!(b.archived || b.archivedAt);
    main.appendChild(btn(WORDS.back, '', () => { st.boardId = null; st.board = null; st.notes = []; say('', false); refresh(); }));
    const head = mk('h3', 'bd-row-name', str(b.name));
    if (archived) head.appendChild(mk('span', 'bd-tag', WORDS.archived));
    main.appendChild(head);
    if (str(b.purpose)) main.appendChild(mk('div', 'bd-line', str(b.purpose)));
    const mem = mk('div', 'bd-members');
    mem.appendChild(mk('span', 'bd-line', WORDS.agents + ':'));
    const members = Array.isArray(b.members) ? b.members : [];
    if (!members.length) mem.appendChild(mk('span', 'bd-line', WORDS.noAgents));
    for (const m of members) {
      const chip = mk('span', 'bd-member');
      chip.appendChild(mk('span', '', labelOf(m)));
      chip.appendChild(btn('✕', '', () => removeMember(b, m), WORDS.removeAria.replace('{name}', labelOf(m))));
      mem.appendChild(chip);
    }
    main.appendChild(mem);
    const acts = mk('div', 'bd-actions');
    if (!archived) acts.appendChild(btn(WORDS.archive, '', () => archiveBoard(b)));
    acts.appendChild(btn(WORDS.del, 'bd-danger', () => deleteBoard(b)));
    main.appendChild(acts);
    if (!st.notes.length) main.appendChild(mk('p', 'bd-line', WORDS.noNotes));
    for (const n of st.notes) {
      const a = mk('article', 'bd-note');
      let head2 = authorWords(n.author, labelOf);
      const when = fmtTime(n.at); if (when) head2 += ' · ' + when;
      a.appendChild(mk('div', 'bd-note-head', head2));
      a.appendChild(mk('div', 'bd-note-title', str(n.title)));
      a.appendChild(mk('div', 'bd-note-body', str(n.body)));
      const refs = Array.isArray(n.refs) ? n.refs.map(str).filter(Boolean) : [];
      if (refs.length) a.appendChild(mk('div', 'bd-line', WORDS.refs + ': ' + refs.join(', ')));
      main.appendChild(a);
    }
    if (archived) { main.appendChild(mk('p', 'bd-line', WORDS.archivedNote)); return; }
    const f = mk('div', 'bd-form');
    f.appendChild(mk('strong', '', WORDS.postHeading));
    const t = mk('input'); t.setAttribute('type', 'text'); t.setAttribute('maxlength', '120'); t.value = st.draft.title;
    t.addEventListener('input', () => { st.draft.title = t.value; });
    f.appendChild(field(WORDS.titleLabel, t, 'bd-note-title-in'));
    const body = mk('textarea'); body.setAttribute('maxlength', '4000'); body.value = st.draft.body;
    body.addEventListener('input', () => { st.draft.body = body.value; });
    f.appendChild(field(WORDS.bodyLabel, body, 'bd-note-body-in'));
    const pb = btn(WORDS.post, 'bd-primary', () => postNote());
    f.appendChild(pb);
    st.els.postBtn = pb; st.els.titleIn = t; st.els.bodyIn = body;
    main.appendChild(f);
  }
  function draw() {
    if (!st.open || !st.els.main) return;
    drawBar();
    const main = st.els.main;
    // keep what is being typed in the note form across a refresh: read it before the redraw
    clear(main);
    st.els.postBtn = null; st.els.titleIn = null; st.els.bodyIn = null;
    if (st.boardId) drawBoard(main); else drawList(main);
    st.els.form.hidden = !!st.boardId || !st.newOpen;
    st.els.msg.textContent = st.note;
  }

  // ── public ──
  function open(container, opts) {
    close();
    const o = opts || {};
    st.opts = o; st.box = container; st.doc = o.doc || (rootWin && rootWin.document) || (container && container.ownerDocument) || null;
    st.fetch = o.fetch || null; st.phone = !!o.phone; st.open = true;
    st.boardId = null; st.board = null; st.notes = []; st.loaded = false; st.error = ''; st.note = ''; st.noteErr = false; st.newOpen = false; st.warnings = null; st.busy = false;
    st.sig = ''; st.force = false;
    st.draft = { name: '', purpose: '', members: new Set(), filter: '', title: '', body: '' };
    if (!st.doc || !container) { st.open = false; return; }
    ensureStyle(st.doc);
    clear(container);
    const rootEl = mk('div', 'bd-root' + (st.phone ? ' bd-phone' : ''));
    const els = { bar: mk('div', 'bd-bar'), msg: mk('div', 'bd-msg'), form: mk('div', 'bd-form'), main: mk('div', 'bd-main') };
    els.msg.setAttribute('role', 'status'); els.form.hidden = true;
    rootEl.appendChild(els.bar); rootEl.appendChild(els.msg); rootEl.appendChild(els.form); rootEl.appendChild(els.main);
    container.appendChild(rootEl);
    st.els = els;
    draw();
    const timers = typeof setInterval === 'function' ? setInterval : null;
    if (timers) { st.poll = setInterval(() => { refresh(); }, POLL_MS); if (st.poll && st.poll.unref) st.poll.unref(); }
    return refresh();
  }
  function close() {
    st.open = false; st.seq++;
    if (st.poll) { clearInterval(st.poll); st.poll = null; }
    if (st.deb) { clearTimeout(st.deb); st.deb = null; }
    st.els = {}; st.box = null;
  }
  function onChanged() {
    if (!st.open) return;
    if (st.deb) clearTimeout(st.deb);
    st.deb = setTimeout(() => { st.deb = null; refresh(); }, DEBOUNCE_MS);
    if (st.deb && st.deb.unref) st.deb.unref();
  }
  /** True for an admin when team boards are on (the top bar button and the phone entry use it). */
  async function available(opts) {
    const o = opts || {};
    const f = o.fetch || (rootWin && rootWin.fetch ? rootWin.fetch.bind(rootWin) : null);
    if (!f) return false;
    try {
      const r = await f('/api/boards', { credentials: 'include' });
      if (r.status !== 200) return false;
      const j = await r.json();
      return !!(j && j.on === true);
    } catch { return false; }
  }

  return { WORDS, CSS, open, close, refresh, onChanged, available, fmtTime, countWords, memberWords, authorWords, defaults, POLL_MS, DEBOUNCE_MS, _state: st };
});
