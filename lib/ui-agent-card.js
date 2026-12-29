/**
 * ui-agent-card.js — the agent card: every setting of one agent in one place (shared by the desktop page and the phone page).
 *
 * A right-side panel on the desktop, a full-screen sheet on the phone and in narrow windows. Sections come from the settings
 * records whose home starts with "Agent card > " (Basics, Role and team, Memory, Access, Schedule and background work); each
 * row is a record. A row with a registered rowDef is live (a control that saves on change); a record with none is shown
 * read-only with a link to the agent page (admins) until every row has one.
 *
 *   rowDef = {
 *     get(agent, ctx)        -> { value, display, isDefault? }      isDefault true = "Using the default for all agents"
 *     control                -> { type: 'toggle'|'select'|'segmented'|'number'|'text'|'list'|'action'|'editor'|'readonly',
 *                                 options?: (agent, ctx) => [{ value, label }], min?, max?, step? }
 *     save(agent, value, ctx)-> Promise<{ ok, error? }>             called on change; the card re-reads the agent after ok
 *     resetDefault?(agent, ctx) -> Promise<{ ok, error? }|void>     "Use default again" (shown when get() says isDefault false)
 *     visible?(agent, ctx)   -> bool                                false = the row is not drawn
 *     live?(agent, ctx)      -> bool                                false = read-only, with who can change it
 *     summary?(agent, ctx)   -> string                              a piece of the section's one-line summary
 *     label?: string | (agent, ctx) => string, desc?: string | (agent, ctx) => string     overrides of the record's name and first line
 *   }
 *   ctx = { agent, name, me, isAdmin, section, doc, win, fetch, patch(body) -> Promise<{ ok, error? }>, refresh(), fresh() -> Promise<agent|null> }
 *   A ctx is bound to the card instance and the agent name it was made for: a save keeps using it after the card has moved on
 *   (its requests go to that agent, its completion is dropped when that instance is no longer open). One save runs at a time per
 *   card (every control is disabled meanwhile); a row that replaces a whole object builds its body from `await ctx.fresh()`
 *   (a GET of the agent right before the save), or sends only the changed key where the server merges.
 *
 *   hint?(agent, ctx) -> string: one more line under the row's description ('' = none).
 *   ctx also has alive() (this card instance is still the open one), later(fn, ms) / cancelLater(handle), onClose(fn), openMore(key?), openEditor(recordId):
 *   what a row needs to refresh itself only while the card is open (see the Memory rows) and to open another row's editor.
 *   More on rowDef: members?(agent, ctx) -> true = a member may use this row though its record says admin (the server decides);
 *   bottom?: true = not in its section but alone at the very bottom (admins; save(agent, true, ctx) after def.confirm, a text or (agent, ctx) -> text);
 *   whyNot?(agent, ctx) -> string|undefined: when live() is false, an admin sees this line instead of TEXT.notHere ('' = no line, the row stays read-only; undefined = TEXT.notHere);
 *   control.type 'custom' = control.build({ doc, mk, agent, ctx, got, label, send, busy }) returns the element; ctx.open(name, where), ctx.openMore().
 *   control.type 'editor' = a long text kept in a file: an "Edit" button (control.editLabel) opens, inside the row, a monospace textarea
 *   (full width, 12 rows) with Save and Cancel. The row gives
 *     load(agent, ctx) -> Promise<string>         the text now ("Loading…" shows meanwhile; a rejection's message shows when it fails)
 *     save(agent, text, ctx) -> Promise<{ ok, error? }>   the editor closes on ok; on a failure the text stays and the error shows
 *     confirm?: string | (agent, ctx) -> string   asked before saving (a "no" saves nothing and keeps the editor open)
 *     canEdit?(agent, ctx) -> bool                false = no Edit button (e.g. no record chosen yet)
 *     toolbar?({ doc, mk, agent, ctx, open(), close(), isOpen, busy, fail(msg), run(fn) }) -> element|null   drawn above the editor (a row's own
 *                                                 picker and buttons); run(fn) runs fn(agent, ctx) -> { ok, error? } as the card's one save at a time
 *   The typed text lives in the card (it survives a redraw). Closing the card (x or Escape) while an editor holds unsaved text asks first
 *   (TEXT.discardEditor); on the phone the dialog guard's own "Discard changes?" does, since the textarea is a field of the sheet.
 *   window.hubAgentCard: open(name, { row, section }), close(), isOpen(), refresh(), register(id, def), registerMany(map), setFirstRows(section, ids),
 *   sectionsFor(me, simple), configure({ guard, subscribe, agentsList, simple, me }), cardDoorStart(), parseCardHash(hash),
 *   FIRST_ROWS (the rows shown before "More" in each section), createCard(opts) (the pure core, used by the tests).
 *
 * Text is always set with textContent. Colours come from CSS variables in each page. Node (tests): module.exports.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.hubAgentCard = api;
})(typeof window !== 'undefined' ? window : null, function (rootWin) {
  'use strict';
  const SECTIONS = [
    { key: 'basics', title: 'Basics', home: 'Agent card > Basics' },
    { key: 'role', title: 'Role and team', home: 'Agent card > Role and team' },
    { key: 'memory', title: 'Memory', home: 'Agent card > Memory' },
    { key: 'access', title: 'Access', home: 'Agent card > Access', shield: true },
    { key: 'schedule', title: 'Schedule and background work', home: 'Agent card > Schedule and background work' },
  ];
  const MEMBER_SECTIONS = ['basics', 'memory'];
  /** The rows shown first in each section (record ids); every other record of the section sits under its closed "More". */
  const FIRST_ROWS = {
    basics: ['OPT-0047', 'OPT-0057', 'OPT-0168', 'OPT-0023', 'OPT-0063'],   // Model, Thinking effort, Notifications, Voice (its row), Call display
    role: [], memory: [], access: [], schedule: [],
  };
  /** The first Basics rows a member always sees (read-only, "Only an admin can change this."), though the hub does not send their admin-only records. */
  const MEMBER_STUBS = [
    { id: 'OPT-0047', name: 'Model' }, { id: 'OPT-0057', name: 'Thinking effort' }, { id: 'OPT-0023', name: 'Voice' }, { id: 'OPT-0063', name: 'Call display' },
  ];
  const TEXT = {
    footer: 'You can also ask Maestro to change any of these.',
    defaultLine: 'Using the default for all agents',
    useDefault: 'Use default again',
    adminOnly: 'Only an admin can change this.',
    ownerOnly: "Only this agent's owner or an admin can change it.",
    notHere: "This can't be changed right now.",
    saveFailed: 'Could not save.',
    moreWord: 'More: ',
    moreVoiceWord: 'More voice options: ',
    discardEditor: 'You have unsaved text in an editor on this card. Close it and lose that text?',
    discardOne: 'Cancel and lose the text you typed?',
    loading: 'Loading…',
    loadFailed: 'Could not load this.',
  };
  const SHIELD = String.fromCodePoint(0x1F6E1);   // no variation selector: the page's colour paints it
  const NAME_RE = /^[\w.@-]{1,64}$/;
  const HASH_RE = /^#agent-card=([^&]+)(?:&row=(OPT-[A-Za-z0-9_-]{1,40}))?(?:&section=(basics|role|memory|access|schedule))?$/;

  /** A section module sets the first rows of its section (record ids): setFirstRows('memory', ['OPT-0040', ...]). */
  // Linked agents: extra card records the page adds itself (a linked agent's own two rows; the 'May ask linked agents' switch). fn(agent, isAdmin) -> [record].
  let linkedRecordsFn = null;
  function setLinkedRecords(fn) { linkedRecordsFn = typeof fn === 'function' ? fn : null; }
  function setFirstRows(section, ids) { if (SECTIONS.some((s) => s.key === section) && Array.isArray(ids)) FIRST_ROWS[section] = ids.filter((x) => typeof x === 'string'); }

  const registry = new Map();   // record id -> rowDef
  function register(id, def) { if (typeof id === 'string' && id && def && typeof def === 'object') registry.set(id, def); }
  function registerMany(map) {
    const entries = map instanceof Map ? [...map.entries()] : Object.entries(map || {});
    for (const [id, def] of entries) register(id, def);
  }

  // ── pure helpers ────────────────────────────────────────────────────────────────────────────────────────────
  const isAdminOf = (me) => !!me && me.isAdmin === true;
  const userIdOf = (me) => (me && me.user && me.user.id != null ? String(me.user.id) : '');
  // "Full control of their own agents": a member whose /api/me carries `control` (lib/own-agents) may change much more of an agent THEY OWN.
  // Everybody else (no `control`) gets exactly what they always had. The hub decides again on every save.
  const hasControl = (me) => !!(me && typeof me === 'object' && me.isAdmin !== true && me.control && typeof me.control === 'object' && me.control.on === true && userIdOf(me));
  function ownsWithControl(agent, me) {
    return hasControl(me) && !!agent && typeof agent === 'object' && agent.virtual !== 'linked' && agent.owner != null && agent.owner !== '' && String(agent.owner) === userIdOf(me);
  }
  /** Sections of an agent they own: Basics, Memory and the four permissions (a short Access section: nothing else of Access is theirs). */
  const OWN_SECTIONS = ['basics', 'memory', 'access'];
  /** The rows they may use on an agent they own although the hub's record says admin (the row decides more, the hub decides last). */
  const OWN_ROW_IDS = new Set(['OPT-0002', 'OPT-0045', 'OPT-0003', 'OPT-0058', 'OPT-0062', 'OPT-0047', 'OPT-0057', 'OPT-0023', 'OPT-0022', 'OPT-0024', 'OPT-0026', 'OPT-0081', 'OPT-0074',
    'OWN-LEAD', 'OWN-SCHED', 'OWN-WEB', 'OWN-READ', 'OWN-WRITE', 'OWN-SEND']);
  /** Records the hub does not send a member but their own agent draws: [id, name, home]. A stub is added only when a row is registered for it. */
  const OWN_STUBS = [
    ['OPT-0002', 'Name', 'Agent card > Basics'], ['OPT-0045', 'Icon', 'Agent card > Basics'], ['OPT-0003', 'Kind', 'Agent card > Basics'], ['OPT-0058', 'Speed and price', 'Agent card > Basics'],
    ['OPT-0062', 'Reports to', 'Agent card > Basics'], ['OPT-0047', 'Model', 'Agent card > Basics'], ['OPT-0057', 'Thinking effort', 'Agent card > Basics'], ['OPT-0023', 'Voice', 'Agent card > Basics'],
    ['OPT-0022', 'Listens with', 'Agent card > Basics > More > Voice details'], ['OPT-0024', 'Speaks with', 'Agent card > Basics > More > Voice details'], ['OPT-0026', 'Voice on this computer', 'Agent card > Basics > More > Voice details'],
    ['OPT-0081', 'Records limit for this agent', 'Agent card > Memory'], ['OPT-0074', 'Remove this agent', 'Agent card > Basics'],
    ['OWN-LEAD', 'Your lead', 'Agent card > Basics'], ['OWN-SCHED', 'Schedules', 'Agent card > Basics'], ['OWN-WEB', 'May search the web', 'Agent card > Access'], ['OWN-READ', 'May read files outside its folders', 'Agent card > Access'],
    ['OWN-WRITE', 'May write files outside its folders', 'Agent card > Access'], ['OWN-SEND', 'May send things off this computer', 'Agent card > Access'],
  ];
  /** Records the hub does send (the member's own list) that their own agent draws in Basics instead of Role and team. */
  const OWN_TO_BASICS = new Set(['OPT-0002', 'OPT-0045', 'OPT-0005', 'OPT-0003']);
  const OWN_FIRST = {
    basics: ['OPT-0002', 'OPT-0045', 'OPT-0005', 'OPT-0047', 'OPT-0057', 'OPT-0058', 'OPT-0003', 'OPT-0062', 'OWN-LEAD', 'OPT-0023', 'OPT-0168', 'OWN-SCHED'],
    access: ['OWN-WEB', 'OWN-READ', 'OWN-WRITE', 'OWN-SEND'],
  };
  /** The records an agent of their own draws: the hub's list with the moved ones, plus the stand-ins that have a row. */
  function ownRecords(recs, has) {
    const out = (recs || []).map((r) => (OWN_TO_BASICS.has(r.id) ? Object.assign({}, r, { home: 'Agent card > Basics' }) : r));
    for (const [id, name, home] of OWN_STUBS) if (has(id) && !out.some((r) => r.id === id)) out.push({ id, kind: 'setting', name, home, who: 'admin', what: '' });
    return out;
  }
  const ownFirstRows = (base) => {
    const b = base || {};
    return Object.assign({}, b, { basics: OWN_FIRST.basics, access: OWN_FIRST.access, memory: (b.memory || []).concat((b.memory || []).includes('OPT-0081') ? [] : ['OPT-0081']) });
  };
  /** The section keys this person gets: admins all five, everybody else (and Simple mode) Basics and Memory. With `agent`: a member with
   *  full control gets Basics, Memory and the permissions for an agent they own. */
  function sectionsFor(me, simple, agent) {
    if (agent && ownsWithControl(agent, me)) return OWN_SECTIONS.slice();
    return isAdminOf(me) && !simple ? SECTIONS.map((s) => s.key) : MEMBER_SECTIONS.slice();
  }
  /** The sections an open card draws: Simple's two, or all five once an admin asked for the rest of this card. */
  const keysOf = (s) => sectionsFor(s.me, s.simple && !s.allInSimple, s.agent);
  /** In Simple, the sections an admin can still open on this card (none for members, none once shown). */
  function simpleRest(s) {
    if (!s || !isAdminOf(s.me) || !s.simple || s.allInSimple) return [];
    const k = sectionsFor(s.me, true);
    return SECTIONS.filter((x) => !k.includes(x.key));
  }
  /** May this person change this agent (files, Records, name, icon, model, settings, compression) or delete it? The same rule as the hub's
   *  mayChangeAgent: an admin, or the member who owns it; a member it is only shared with may not. A page that does not know who is
   *  signed in (no /api/me answer) or a hub without accounts offers everything; the hub decides. */
  function canChangeAgent(agent, me) {
    if (!me || me.accounts === false || me.isAdmin === true) return true;
    const id = userIdOf(me);
    return !!(id && agent && agent.owner != null && agent.owner !== '' && String(agent.owner) === id);
  }
  /** May this person open this agent's card? Admins any agent; others only agents they own or that are shared with them. */
  function mayOpen(agent, me) {
    if (!agent || !me) return false;
    if (isAdminOf(me)) return true;
    const id = userIdOf(me);
    if (!id) return false;
    if (agent.owner != null && String(agent.owner) === id) return true;
    return Array.isArray(agent.sharedWith) && agent.sharedWith.map(String).includes(id);
  }
  function parseCardHash(hash) {
    const m = HASH_RE.exec(String(hash || ''));
    if (!m) return null;
    let name = '';
    try { name = decodeURIComponent(m[1]); } catch { return null; }
    if (!NAME_RE.test(name)) return null;
    return { name, row: m[2] || null, section: m[3] || null };
  }
  /** The first sentence of a record's "what", cut to 200 characters. */
  function firstLine(text, max) {
    const lim = max || 200;
    let t = String(text || '').replace(/\s+/g, ' ').trim();
    const m = /^(.*?[.!?])(\s|$)/.exec(t);
    if (m) t = m[1];
    return t.length > lim ? t.slice(0, lim - 1).replace(/\s+\S*$/, '') + '…' : t;
  }
  /** The group name of a record under "More": the part of its home after "More", else its own name. */
  function groupName(rec) {
    const parts = String(rec.home || '').split(' > ');
    const i = parts.indexOf('More');
    const raw = String((i >= 0 && parts[i + 1]) || rec.name || rec.id || '');
    // clean words only: the last part after a '>', no emoji or other symbols
    const last = raw.split('>').pop();
    return last.replace(/\s*\([^)]*\)/g, '').replace(/[^\p{L}\p{N}\s'.,&()/-]/gu, '').replace(/\s+/g, ' ').trim();
  }
  /** The voice option rows (Listens with, Speaks with, ElevenLabs voice ID, Backup voice, Voice speed): they belong to the Voice row above. */
  const VOICE_OPTION_IDS = new Set(['OPT-0022', 'OPT-0024', 'OPT-0025', 'OPT-0026', 'OPT-0032']);
  /** "More: a, b, c, d and more" (at most four names); "More voice options: ..." when every row it names is a voice option. */
  function moreLine(recs) {
    const names = [], named = [];
    for (const r of recs) { const n = groupName(r); if (n && !names.includes(n)) { names.push(n); if (names.length <= 4) named.push(r); } }
    const word = named.length && named.every((r) => VOICE_OPTION_IDS.has(r.id)) ? TEXT.moreVoiceWord : TEXT.moreWord;
    return word + names.slice(0, 4).join(', ') + (names.length > 4 ? ' and more' : '');
  }
  // Records the card draws in another section than their record's home says: "Reports to" (OPT-0062) is the first row of the top section
  // (Basics), where a person looks for it, instead of buried in Role and team. One row, one control: it is not drawn twice.
  const CARD_SECTION_OF = { 'OPT-0062': 'basics' };
  function sectionOfRecord(rec) {
    if (rec && CARD_SECTION_OF[rec.id]) return SECTIONS.find((s) => s.key === CARD_SECTION_OF[rec.id]) || null;
    const home = String((rec && rec.home) || '');
    return SECTIONS.find((s) => home === s.home || home.startsWith(s.home + ' > ')) || null;
  }
  /** { first: [records], more: [records] } of one section, in the records' own order. */
  // "May connect to machines on the home network" (OPT-1096) belongs with "Keep this agent in a box" (OPT-0053): both are about where the agent may reach.
  // "Keep this agent to itself" (OPT-1106) comes right after it: both are about what the agent may reach.
  const PLACE_AFTER = { 'OPT-1096': 'OPT-0053', 'OPT-1106': 'OPT-1096', 'LNK-ASK': 'OPT-1106' };
  function splitSection(recs, sec, firstRows) {
    const mine = recs.filter((r) => { const s = sectionOfRecord(r); return s && s.key === sec.key; });
    // Rows placed by meaning rather than id order: each listed row moves right after the row it belongs with in the section's order
    // (so in More it comes where that row would be, even when that row itself is shown first).
    for (const [id, after] of Object.entries(PLACE_AFTER)) {
      const i = mine.findIndex((r) => r.id === id);
      if (i < 0 || mine.findIndex((r) => r.id === after) < 0) continue;
      const [row] = mine.splice(i, 1);
      mine.splice(mine.findIndex((r) => r.id === after) + 1, 0, row);
    }
    const ids = ((firstRows && firstRows[sec.key]) || []).concat(mine.filter((r) => /^LNK-/.test(r.id)).map((r) => r.id));   // the linked-agent rows are never tucked under More
    const first = ids.map((id) => mine.find((r) => r.id === id)).filter(Boolean);
    return { first, more: mine.filter((r) => !first.includes(r)) };
  }
  function roleLine(agent, list) {
    const parts = [agent.lead === true ? 'Lead' : 'Solo'];
    if (agent.reportsTo) {
      const boss = (list || []).find((a) => a && a.name === agent.reportsTo);
      parts.push('reports to ' + ((boss && boss.display) || agent.reportsTo));
    }
    return parts.join(' · ');
  }
  async function readJson(r) { try { return await r.json(); } catch { return null; } }
  const REQUEST_MS = 20000;   // a request that has not answered after this long is given up (the card unlocks with an error)
  const TIMED_OUT = 'Your Maestro did not answer in time. Try again.';
  /** fetch with a time limit: aborts the request (when the browser can) and rejects with TIMED_OUT, even if fetch ignores the signal. */
  function limited(ms, job, msg) {
    const limit = Number(ms) > 0 ? Number(ms) : REQUEST_MS;
    let ctl = null;
    try { if (typeof AbortController === 'function') ctl = new AbortController(); } catch { ctl = null; }
    let timer = null;
    const clock = new Promise((resolve, reject) => { timer = setTimeout(() => { try { if (ctl) ctl.abort(); } catch { /* done */ } const e = new Error(msg || TIMED_OUT); e.timedOut = true; reject(e); }, limit); });
    const req = Promise.resolve().then(() => job(ctl ? ctl.signal : undefined));
    req.catch(() => {});   // a late failure of the abandoned request is not reported
    return Promise.race([req, clock]).finally(() => clearTimeout(timer));
  }
  /** One bounded request (the time limit covers the answer's headers AND its body): { ok, status, json } (json null when the body is not JSON); rejects with a timedOut error. */
  async function requestVia(fetchFn, url, init, ms) {
    if (typeof fetchFn !== 'function') throw new Error('This can not be done from here right now.');
    return limited(ms, async (signal) => {
      const r = await fetchFn(url, signal ? Object.assign({}, init || {}, { signal }) : (init || {}));
      let json = null; try { json = r ? await r.json() : null; } catch { json = null; }
      return { ok: !!(r && r.ok), status: r ? r.status : 0, json };
    });
  }
  /** Every request a row makes goes through here: the card's own bounded helper (ctx.request), else the same limit around ctx.fetch. */
  function request(ctx, url, init) {
    if (ctx && typeof ctx.request === 'function') return ctx.request(url, init);
    return requestVia(ctx && ctx.fetch, url, init, REQUEST_MS);
  }
  const BYTES_MS = 60000;   // a spoken sample can take a while on a slow computer
  /** One bounded request whose answer is sound (or other bytes): { ok, status, headers, bytes (an ArrayBuffer when ok), json (the error body when not) }; rejects with a timedOut error. */
  async function requestBytes(ctx, url, init, ms) {
    const fetchFn = ctx && ctx.fetch;
    if (typeof fetchFn !== 'function') throw new Error('This can not be done from here right now.');
    return limited(ms || BYTES_MS, async (signal) => {
      const r = await fetchFn(url, signal ? Object.assign({}, init || {}, { signal }) : (init || {}));
      const ok = !!(r && r.ok);
      let bytes = null, json = null;
      if (ok) { try { bytes = await r.arrayBuffer(); } catch { bytes = null; } } else { json = r ? await readJson(r) : null; }
      return { ok, status: r ? r.status : 0, headers: r ? r.headers : null, bytes, json };
    });
  }
  const SAVE_TIMED_OUT = 'Your Maestro did not answer in time. The change may or may not have been saved; the row shows what your Maestro has now.';
  const SAVE_UNCONFIRMED = 'The change could not be confirmed; reopen the card to see what your Maestro has.';
  const REFRESH_FAILED = 'The card could not re-read this row from your Maestro. What it shows may be out of date.';
  const REFRESH_TIMED_OUT = 'Your Maestro did not answer in time when the card re-read this row. What it shows may be out of date.';
  const isTimedOut = (res) => !!res && (res.timedOut === true || (typeof res.error === 'string' && res.error.indexOf('Your Maestro did not answer in time') === 0));
  /** PATCH /api/agents/<name> with a body: { ok } or { ok:false, error, timedOut? }. One time limit covers the answer's headers AND its body. */
  async function patchAgent(fetchFn, name, body, ms) {
    try {
      return await limited(ms, async (signal) => {
        const init = { method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
        const r = await fetchFn('/api/agents/' + encodeURIComponent(name), signal ? Object.assign(init, { signal }) : init);
        if (r && r.ok) return { ok: true };
        const j = r ? await readJson(r) : null;
        return { ok: false, status: r ? r.status : 0, error: (j && (j.error || j.detail || j.message)) || (TEXT.saveFailed.replace(/\.$/, '') + ' (' + (r ? r.status : 'no answer') + ').') };
      }, SAVE_TIMED_OUT);
    } catch (e) { return e && e.timedOut ? { ok: false, error: e.message, timedOut: true } : { ok: false, error: (e && e.message) || TEXT.saveFailed }; }
  }

  // ── the two sample rows (the rest are added by their sections) ───────────────────────────────────────────────
  const COMPACTION_OPTIONS = [
    { value: '', label: 'Same as all agents' }, { value: 'off', label: 'Off' }, { value: 'dry', label: 'Notes only' },
    { value: 'on', label: 'On' }, { value: 'assisted', label: 'Ask first' },
  ];
  /** Only the changed key goes: the server merges it into the stored object; null (the default again) removes the mode. */
  const compactionSave = (mode) => (agent, value, ctx) => ctx.patch({ compaction: { mode: (mode === undefined ? value : mode) || null } });
  const SAMPLES = {
    'OPT-0005': {   // Short description (blurb): a members may also change it
      get: (agent) => ({ value: agent.blurb || '', display: agent.blurb || '' }),
      control: { type: 'text', max: 120 },
      save: (agent, value, ctx) => ctx.patch({ blurb: String(value == null ? '' : value).trim() }),
    },
    'OPT-0040': {   // When the conversation gets long (compaction mode): PATCH {compaction}, which members may use (the PUT route is admin-only)
      get: (agent) => {
        const mode = agent.compaction && agent.compaction.mode ? agent.compaction.mode : '';
        const opt = COMPACTION_OPTIONS.find((o) => o.value === mode);
        return { value: mode, display: opt ? opt.label : mode, isDefault: !mode };
      },
      control: { type: 'select', options: () => COMPACTION_OPTIONS },
      save: compactionSave(),
      resetDefault: (agent, ctx) => compactionSave('')(agent, '', ctx),
      summary: (agent) => { const m = agent.compaction && agent.compaction.mode; return m === 'on' ? 'memory tidying on' : (m === 'off' ? 'memory tidying off' : (m ? 'memory tidying ' + (m === 'dry' ? 'notes only' : m) : '')); },
    },
  };
  registerMany(SAMPLES);

  // ── the shared event stream, opened only while a card is open ────────────────────────────────────────────────
  function defaultSubscribe(W) {
    let es = null, n = 0;
    return (type, fn) => {
      if (!W || typeof W.EventSource !== 'function') return () => {};
      if (!es) es = new W.EventSource('/api/events');
      n++;
      const h = (e) => { let d = null; try { d = JSON.parse(e.data); } catch { return; } fn(d); };
      es.addEventListener(type, h);
      return () => { es.removeEventListener(type, h); if (--n <= 0 && es) { es.close(); es = null; n = 0; } };
    };
  }

  // ── the card ────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * createCard({ doc, win, fetch, records, me, agentsList, subscribe, help, guard, simple, rows, firstRows, setTimeout, phone })
   * records: () => Map|array|{records}; me / agentsList / simple: a value or a function. subscribe(type, fn) -> unsubscribe.
   */
  function createCard(opts) {
    const o = opts || {};
    const doc = o.doc || (typeof document !== 'undefined' ? document : null);
    const win = o.win || rootWin || (doc && doc.defaultView) || null;
    const fetchFn = o.fetch || (win && win.fetch ? win.fetch.bind(win) : null);
    const rows = o.rows || registry;
    const firstRows = o.firstRows || FIRST_ROWS;
    const later = o.setTimeout || ((fn, ms) => setTimeout(fn, ms));
    const unlater = o.clearTimeout || ((h) => clearTimeout(h));
    const val = (v) => (typeof v === 'function' ? v() : v);
    const helpOf = () => val(o.help) || (win && win.hubSettingsHelp) || null;
    const subscribeFn = o.subscribe || defaultSubscribe(win);
    const requestMs = () => Number(val(o.requestMs)) || REQUEST_MS;
    let st = null;   // the open card
    let nav = 0;     // the navigation token: every open() and every close() from outside bumps it; a slower, older step sees it has moved on

    async function loadRecords() {
      let src = null;
      if (o.records) src = val(o.records);
      else {
        const h = helpOf();
        if (h && typeof h.load === 'function') { try { await h.load(false); } catch { /* the help script goes on without */ } }
        if (h && typeof h.records === 'function') src = h.records();
        if ((!src || (src.size === 0)) && fetchFn) {
          try { const r = await fetchFn('/api/settings-records', { credentials: 'include' }); if (r && r.ok) src = await r.json(); } catch { /* none */ }
        }
      }
      if (src && !Array.isArray(src) && !(src instanceof Map) && Array.isArray(src.records)) src = src.records;
      const list = src instanceof Map ? [...src.values()] : (Array.isArray(src) ? src : []);
      return list.filter((r) => r && typeof r.id === 'string' && sectionOfRecord(r));
    }
    let freshMe = null;   // /api/me read just now for an account_changed event: the next open() uses it, not the page's older copy
    async function loadMe() {
      let me = freshMe || val(o.me) || (win && win.hubMe) || null;
      if (!me && fetchFn) { try { const r = await fetchFn('/api/me', { credentials: 'include' }); if (r && r.ok) me = await r.json(); } catch { /* unknown */ } }
      return me;
    }
    const isSimple = () => {
      const s = val(o.simple);
      if (typeof s === 'boolean') return s;
      try { return !!(doc && doc.documentElement && doc.documentElement.classList && doc.documentElement.classList.contains('mm-simple')); } catch { return false; }
    };
    const isPhone = () => {
      if (typeof o.phone === 'boolean') return o.phone;
      try { if (win && win.location && /^\/mobile(\/|$)/.test(win.location.pathname || '')) return true; if (win && win.innerWidth && win.innerWidth < 700) return true; } catch { /* wide */ }
      return false;
    };
    const listNow = () => { try { const l = val(o.agentsList); return Array.isArray(l) ? l : []; } catch { return []; } };
    /** The agent record: the page's own list first (fresh=false), else GET /api/agents. */
    async function readAgent(name, fresh) {
      if (!fresh) { const a = listNow().find((x) => x && x.name === name); if (a) return { agent: a, list: listNow() }; }
      let timedOut = false;
      if (fetchFn) {
        try {
          // the read is bounded (headers and body): a stalled one falls back to the page's list and says so
          const got = await limited(requestMs(), async (signal) => {
            const r = await fetchFn('/api/agents', signal ? { credentials: 'include', signal } : { credentials: 'include' });
            if (!r || !r.ok) return null;
            const j = await r.json();
            const list = Array.isArray(j) ? j : (j && Array.isArray(j.agents) ? j.agents : []);
            return { agent: list.find((x) => x && x.name === name) || null, list };
          });
          if (got) return got;
        } catch (e) { timedOut = !!(e && e.timedOut); /* fall back to the page's list */ }
      }
      // every fall-back to the page's own list is unconfirmed (fromCache): only a successful fresh read says what the hub has
      return { agent: listNow().find((x) => x && x.name === name) || null, list: listNow(), timedOut, fromCache: true };
    }

    const mk = (tag, cls, text) => { const e = doc.createElement(tag); if (cls) e.setAttribute('class', cls); if (text != null && text !== '') e.textContent = String(text); return e; };
    const setBusy = (e, on) => { e.disabled = !!on; if (on) e.setAttribute('disabled', ''); else if (e.attrs) delete e.attrs.disabled; else if (e.removeAttribute) e.removeAttribute('disabled'); };

    // ── drawing ────────────────────────────────────────────────────────────────────────────────────────────────
    /** The agent as the hub has it now (one GET), or null when it can not be read. Never the page's older list. */
    async function readFresh(name) {
      if (!fetchFn) return null;
      try {
        return await limited(requestMs(), async (signal) => {
          const r = await fetchFn('/api/agents', signal ? { credentials: 'include', signal } : { credentials: 'include' });
          if (!r || !r.ok) return null;
          const j = await r.json();
          const list = Array.isArray(j) ? j : (j && Array.isArray(j.agents) ? j.agents : []);
          return list.find((x) => x && x.name === name) || null;
        });
      } catch { return null; }
    }
    /** A ctx bound to ONE card instance and the agent name it shows now: everything it does later still goes to that agent and instance. */
    function makeCtx(sec, inst) {
      const me = inst || st;
      const name = me.name;
      return {
        agent: me.agent, name, me: me.me, isAdmin: isAdminOf(me.me), canChange: canChangeAgent(me.agent, me.me), own: ownsWithControl(me.agent, me.me), section: sec ? sec.key : null, doc, win, fetch: fetchFn, agents: me.list,
        request: (url, init) => requestVia(fetchFn, url, init, requestMs()),
        patch: (body) => patchAgent(fetchFn, name, body, requestMs()), refresh: () => refreshOf(me), refreshOpen: () => refresh(), fresh: () => readFresh(name),
        // a reopen (a rename's new name) happens only while the person is still where this card's save began
        open: (n, w) => (nav === me.navAt ? open(n, w) : Promise.resolve('superseded')),
        openMore: (key) => { const k = key || (sec && sec.key); if (k && st === me) me.more.add(k); },
        // for a row that keeps itself up to date while its card is open: alive() is true only while THIS card instance is the open one;
        // later(fn, ms) / cancelLater(handle) are the card's timer; onClose(fn) runs fn when the card closes (at once when it already has)
        alive: () => st === me, later: (fn, ms) => later(fn, ms), cancelLater: (h) => { try { unlater(h); } catch { /* gone */ } },
        onClose: (fn) => { if (typeof fn !== 'function') return; if (st === me) me.offs.push(fn); else { try { fn(); } catch { /* gone */ } } },
        // opens a row's editor from outside (the Memory row's "Done, read the brief" opens the records editor) and brings the row into view
        openEditor: (id) => {
          if (st !== me) return false;
          const rec = me.records.find((r) => r && r.id === id), def = rows.get(id);
          if (!rec || !def || typeof def.load !== 'function') return false;
          openEditor(rec, def);
          const el = st === me ? me.rowEls.get(id) : null;
          if (el && typeof el.scrollIntoView === 'function') { try { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch { /* no scrolling here */ } }
          return true;
        },
      };
    }
    /** Every element under (and including) root, depth first. */
    const eachEl = (root, fn) => { fn(root); for (const k of (root.children ? [...root.children] : [])) eachEl(k, fn); };
    /** One save at a time per card: while one runs, every control, reset button and the remove button is disabled. */
    const inFlight = (s) => s.saving.size > 0;
    function lockAll(s) {   // the redraw after the save unlocks (it builds the controls again)
      for (const ctl of s.ctls.values()) { if (ctl.tagName === 'SPAN') continue; eachEl(ctl, (e) => { if (e.tagName !== 'SPAN') setBusy(e, true); }); ctl.setAttribute('aria-busy', 'true'); }
      for (const b of s.btns) setBusy(b, true);
    }
    const isTextish = (e) => !!e && e.tagName === 'INPUT' && (e.getAttribute('type') === 'text' || e.getAttribute('type') === 'number');
    /** Rows whose text input has the focus or unsaved typed text: id -> { root, el, focused }. A redraw keeps them. */
    function draftsOf(s) {
      const out = new Map();
      const act = doc.activeElement;
      for (const [id, root] of s.ctls) {
        const inputs = []; eachEl(root, (e) => { if (isTextish(e)) inputs.push(e); });
        const hit = inputs.find((e) => e === act) || inputs.find((e) => e.__acBase !== undefined && e.value !== e.__acBase);
        if (hit) out.set(id, { root, el: hit, focused: hit === act });
      }
      return out;
    }
    const call = (fn, fallback, ...args) => { try { return fn(...args); } catch { return fallback; } };
    /** The record id of the row that holds the focus now (null: none of the card's rows). */
    function rowOfFocus(panel) {
      for (let n = doc.activeElement; n && n !== panel; n = n.parentNode) { const id = n.getAttribute && n.getAttribute('data-ac-row'); if (id) return id; }
      return null;
    }

    // ── the text editor control ('editor') ─────────────────────────────────────────────────────────────────────
    /** The editor state of a row, kept in the card so typed text survives a redraw. */
    function editorOf(s, id) {
      let e = s.editors.get(id);
      if (!e) { e = { open: false, loading: false, text: '', base: '', loadError: '', gen: 0 }; s.editors.set(id, e); }
      return e;
    }
    const editorDirty = (e) => !!e && e.open && !e.loading && !e.loadError && e.text !== e.base;
    const dirtyEditors = (s) => [...s.editors].filter(([, e]) => editorDirty(e));
    /** A row's own question (def.confirm) as a card with the recommendation of hubRecommend.DEFAULTS[def.confirmKey] ({ choice: 'yes' | 'no', why });
     *  without the card (a page or test that does not load it) the window's confirm. Resolves true for yes. */
    async function askRow(q, def) {
      const w = win;
      const C = (w && w.hubConfirm) || (typeof hubConfirm !== 'undefined' ? hubConfirm : null);
      if (C && typeof C.yesNo === 'function') {
        const R = (w && w.hubRecommend) || (typeof hubRecommend !== 'undefined' ? hubRecommend : null);
        const d = R && R.DEFAULTS && def && def.confirmKey ? R.DEFAULTS[def.confirmKey] : null;
        try { return !!(await C.yesNo(q, { yes: (def && def.confirmYes) || 'Yes', no: 'Cancel', danger: !!(def && def.confirmDanger), recommend: d ? d.choice : undefined, why: d ? d.why : '' })); } catch { return false; }
      }
      return !!(w && typeof w.confirm === 'function' && w.confirm(q));
    }
    /** Ask before unsaved editor text is dropped. No way to ask = keep it. The one confirm kept as window.confirm in this file: the
     *  callers (the close guard: 'kept' / 'superseded') must answer at once, so it cannot wait for a card. */
    function askDiscard(text) {
      const w = win;
      try { return !!(w && typeof w.confirm === 'function' && w.confirm(text)); } catch { return false; }
    }
    function openEditor(rec, def) {
      const inst = st;
      if (!inst || typeof def.load !== 'function') return;
      const ed = editorOf(inst, rec.id);
      if (ed.open) return;
      const gen = ++ed.gen;
      ed.open = true; ed.loading = true; ed.loadError = ''; ed.text = ''; ed.base = ''; ed.selStart = ed.selEnd = ed.scrollTop = undefined;
      inst.errors.delete(rec.id);
      render();
      const ctx = makeCtx(sectionOfRecord(rec), inst);
      let p;
      try { p = Promise.resolve(def.load(inst.agent, ctx)); } catch (e) { p = Promise.reject(e); }
      p.then((text) => {
        if (st !== inst || ed.gen !== gen || !ed.open) return;
        ed.loading = false; ed.text = ed.base = text == null ? '' : String(text);
        render();
      }, (e) => {
        if (st !== inst || ed.gen !== gen || !ed.open) return;
        ed.loading = false; ed.loadError = String((e && e.message) || TEXT.loadFailed);
        render();
      });
    }
    function closeEditor(rec, quiet) {
      const inst = st;
      if (!inst) return;
      const ed = editorOf(inst, rec.id);
      ed.gen++; ed.open = false; ed.loading = false; ed.loadError = ''; ed.text = ed.base = '';
      if (!quiet) render();
    }
    async function saveEditor(rec, def) {
      const inst = st;
      if (!inst || inFlight(inst)) return false;
      const ed = editorOf(inst, rec.id);
      if (!editorDirty(ed) && (ed.loading || ed.loadError)) return false;
      const ctx = makeCtx(sectionOfRecord(rec), inst);
      const q = typeof def.confirm === 'function' ? call(def.confirm, '', inst.agent, ctx) : def.confirm;
      const text = ed.text;   // what is saved is the text the question was asked about, read before the card opens
      if (q) {
        if (!(await askRow(q, def))) return false;
        if (st !== inst || inFlight(inst)) return false;   // the card moved on, or another save started, while the question was open
      }
      return begin(rec, async (agent, c) => {
        const r = await def.save(agent, text, c);
        if (r && r.ok === false) return r;
        ed.gen++; ed.open = false; ed.text = ed.base = '';   // saved: the editor closes, the row is drawn again by the refresh
        return r || { ok: true };
      });
    }
    function editorControl(rec, def, c, label) {
      const inst = st;
      const sec = sectionOfRecord(rec);
      const ed = editorOf(inst, rec.id);
      const ctx = makeCtx(sec);
      const busy = inFlight(inst);
      const wrap = mk('div', 'ac-editor' + (ed.open ? ' open' : ''));
      wrap.setAttribute('data-editor', ed.open ? 'open' : 'closed');
      let ta = null;
      wrap.focus = (o) => { try { (ta || wrap.querySelector('button')).focus(o); } catch { /* gone */ } };
      if (typeof def.toolbar === 'function') {
        const tools = call(def.toolbar, null, {
          doc, mk, agent: inst.agent, ctx, busy, isOpen: ed.open,
          open: () => openEditor(rec, def), close: () => closeEditor(rec, true),
          fail: (msg) => { if (st === inst) { inst.errors.set(rec.id, String(msg || TEXT.saveFailed)); render(); } },
          run: (fn) => begin(rec, (agent, cx) => fn(agent, cx)),
        });
        if (tools) wrap.appendChild(tools);
      }
      if (!ed.open) {
        if (typeof def.load === 'function' && call(def.canEdit || (() => true), true, inst.agent, ctx) !== false) {
          const word = c.editLabel || 'Edit';
          const b = mk('button', 'ac-action ac-edit', word); b.setAttribute('type', 'button'); b.setAttribute('aria-label', word + ' ' + label);
          b.addEventListener('click', () => { if (!b.disabled && !inFlight(st)) openEditor(rec, def); });
          wrap.appendChild(b);
        }
        return wrap;
      }
      if (ed.loading) { const l = mk('div', 'ac-value ac-loading', TEXT.loading); l.setAttribute('role', 'status'); wrap.appendChild(l); }
      else if (ed.loadError) { const e = mk('div', 'ac-err', ed.loadError); e.setAttribute('role', 'alert'); wrap.appendChild(e); }
      else {
        ta = mk('textarea', 'ac-textarea'); ta.setAttribute('rows', '12'); ta.setAttribute('spellcheck', 'false'); ta.setAttribute('aria-label', label);
        ta.value = ed.text;
        // The caret, selection and scroll position are kept on the editor state, so a redraw of the card puts them back.
        const keep = () => { ed.selStart = ta.selectionStart; ed.selEnd = ta.selectionEnd; ed.scrollTop = ta.scrollTop; };
        ta.addEventListener('input', () => { ed.text = ta.value; keep(); });
        for (const evt of ['keyup', 'click', 'select', 'scroll', 'blur']) ta.addEventListener(evt, keep);
        if (typeof ed.selStart === 'number' && typeof ta.setSelectionRange === 'function') { try { ta.setSelectionRange(ed.selStart, Math.min(ed.selEnd, ta.value.length)); } catch { /* not a text box here */ } }
        if (typeof ed.scrollTop === 'number') ta.scrollTop = ed.scrollTop;
        wrap.appendChild(ta);
      }
      const bar = mk('div', 'ac-editor-bar');
      if (!ed.loading && !ed.loadError) {
        const save = mk('button', 'ac-action ac-save', 'Save'); save.setAttribute('type', 'button');
        save.addEventListener('click', () => { if (!save.disabled) saveEditor(rec, def); });
        bar.appendChild(save);
      }
      const cancel = mk('button', 'ac-action ac-cancel', 'Cancel'); cancel.setAttribute('type', 'button');
      cancel.addEventListener('click', () => {
        if (cancel.disabled || inFlight(st)) return;
        if (editorDirty(ed) && !askDiscard(TEXT.discardOne)) return;
        closeEditor(rec);
      });
      bar.appendChild(cancel);
      wrap.appendChild(bar);
      return wrap;
    }

    function infoButton(rec, label) {
      const h = helpOf();
      if (!h || typeof h.open !== 'function') return null;
      const b = mk('button', 'st-info');
      b.setAttribute('type', 'button'); b.setAttribute('data-rec', rec.id);
      b.setAttribute('aria-label', 'About ' + (rec.name || label || 'this setting')); b.setAttribute('aria-haspopup', 'dialog');
      const g = mk('span', '', 'ⓘ'); g.setAttribute('aria-hidden', 'true'); b.appendChild(g);
      b.addEventListener('click', (e) => { if (e && e.preventDefault) e.preventDefault(); if (e && e.stopPropagation) e.stopPropagation(); h.open(rec.id, b, { doc, win }); });
      return b;
    }

    function control(rec, def, got, editable, label) {
      const c = def.control || { type: 'readonly' };
      const type = editable ? c.type : 'readonly';   // 'custom' also reads as plain text when not editable
      const busy = inFlight(st);
      const send = (v) => commit(rec, def, v);
      let ctl;
      if (type === 'toggle') {
        ctl = mk('input', 'ac-switch'); ctl.setAttribute('type', 'checkbox'); ctl.setAttribute('role', 'switch');
        ctl.checked = !!got.value; ctl.setAttribute('aria-label', label);
        ctl.addEventListener('change', () => send(!!ctl.checked));
      } else if (type === 'select') {
        ctl = mk('select', 'ac-select'); ctl.setAttribute('aria-label', label);
        for (const op of call(c.options || (() => []), [], st.agent, makeCtx(null))) { const e = mk('option', '', op.label); e.setAttribute('value', String(op.value)); e.value = String(op.value); ctl.appendChild(e); }
        ctl.value = got.value == null ? '' : String(got.value);
        ctl.addEventListener('change', () => send(ctl.value));
      } else if (type === 'segmented') {
        ctl = mk('div', 'ac-seg'); ctl.setAttribute('role', 'radiogroup'); ctl.setAttribute('aria-label', label);
        for (const op of call(c.options || (() => []), [], st.agent, makeCtx(null))) {
          const on = String(op.value) === String(got.value);
          const b = mk('button', 'ac-seg-b' + (on ? ' on' : ''), op.label);
          b.setAttribute('type', 'button'); b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', on ? 'true' : 'false');
          b.addEventListener('click', () => { if (!on && !b.disabled) send(op.value); });
          ctl.appendChild(b);
        }
      } else if (type === 'number') {
        ctl = mk('input', 'ac-input'); ctl.setAttribute('type', 'number'); ctl.setAttribute('aria-label', label);
        for (const k of ['min', 'max', 'step']) if (c[k] != null) ctl.setAttribute(k, String(c[k]));
        ctl.value = got.value == null ? '' : String(got.value); ctl.__acBase = ctl.value;
        ctl.addEventListener('blur', onBlur);
        const fire = () => {
          const n = Number(ctl.value);
          if (ctl.value === '' || !Number.isFinite(n)) { st.errors.set(rec.id, 'Enter a number.'); st.settled.add(rec.id); render(); return false; }   // settled: the stored value shows again, the bad draft goes
          return send(n);
        };
        ctl.addEventListener('change', fire); ctl.__acCommit = fire;
      } else if (type === 'text' || type === 'list') {
        ctl = mk('input', 'ac-input'); ctl.setAttribute('type', 'text'); ctl.setAttribute('aria-label', label);
        if (type === 'text' && c.max) ctl.setAttribute('maxlength', String(c.max));
        ctl.value = Array.isArray(got.value) ? got.value.join(', ') : (got.value == null ? '' : String(got.value)); ctl.__acBase = ctl.value;
        ctl.addEventListener('blur', onBlur);
        const fire = () => send(type === 'list' ? String(ctl.value).split(',').map((s) => s.trim()).filter(Boolean) : ctl.value);
        ctl.addEventListener('change', fire); ctl.__acCommit = fire;
      } else if (type === 'custom' && typeof c.build === 'function') {   // the row builds its own control (e.g. a switch and a select together)
        ctl = call(c.build, null, { doc, mk, agent: st.agent, ctx: makeCtx(null), got, label, send, busy });
        if (!ctl) ctl = mk('span', 'ac-value', got.display != null ? got.display : '');
      } else if (type === 'editor') {
        ctl = editorControl(rec, def, c, label);
      } else if (type === 'action') {
        ctl = mk('button', 'ac-action', got.display || label); ctl.setAttribute('type', 'button');
        ctl.addEventListener('click', () => send(true));
      } else {
        ctl = mk('span', 'ac-value', got.display != null && got.display !== '' ? got.display : (got.value == null ? '' : String(got.value)));
      }
      if (busy && type !== 'readonly') { setBusy(ctl, true); ctl.setAttribute('aria-busy', 'true'); eachEl(ctl, (e) => { if (e !== ctl && e.tagName !== 'SPAN') setBusy(e, true); }); }   // every control inside, not only the first level
      return ctl;
    }

    function renderRow(rec, sec) {
      const def = rows.get(rec.id) || null;
      const ctx = makeCtx(sec);
      if (def && def.visible && call(def.visible, true, st.agent, ctx) === false) return null;
      const admin = isAdminOf(st.me);
      const row = mk('div', 'ac-row'); row.setAttribute('data-rec', rec.id); row.setAttribute('data-ac-row', rec.id);
      const label = String(def && def.label != null ? (typeof def.label === 'function' ? call(def.label, '', st.agent, ctx) : def.label) : (rec.name || rec.id));
      const descRaw = def && def.desc != null ? (typeof def.desc === 'function' ? call(def.desc, '', st.agent, ctx) : def.desc) : firstLine(rec.what);
      const main = mk('div', 'ac-main');
      const head = mk('div', 'ac-head-line');
      head.appendChild(mk('span', 'ac-label', label));
      const info = infoButton(rec, label);
      if (info) { head.appendChild(info); st.infos.set(rec.id, info); }
      main.appendChild(head);
      if (descRaw) main.appendChild(mk('div', 'ac-desc', descRaw));
      const hintRaw = def && typeof def.hint === 'function' ? call(def.hint, '', st.agent, ctx) : '';   // a line of the row's own under its description (e.g. "Local model: …")
      if (hintRaw) main.appendChild(mk('div', 'ac-note ac-hint', hintRaw));
      row.appendChild(main);

      let why = '';
      let locked = false;
      let got = { value: '', display: '' };
      let editable = false;
      if (!def) {
        if (admin) main.appendChild(mk('div', 'ac-note', 'Shown for reading only.'));   // a record with no row: nothing to change here, and no other page to send you to
      } else {
        got = call(def.get, { value: '', display: '' }, st.agent, ctx) || { value: '', display: '' };
        const memberOk = !admin && ((typeof def.members === 'function' && call(def.members, false, st.agent, ctx) === true) || (ctx.own === true && OWN_ROW_IDS.has(rec.id)));   // a row the server lets a member use (e.g. the model, from the admin's list); and the rows of an agent they own with full control
        const sharedOnly = !canChangeAgent(st.agent, st.me) && def.perPerson !== true && typeof def.save === 'function' && !!def.control && def.control.type !== 'readonly';   // a member this agent is only shared with: nothing here that changes the agent
        if (!admin && rec.who === 'admin' && !memberOk) why = TEXT.adminOnly;
        else if (sharedOnly) { why = TEXT.ownerOnly; }
        else if (def.live && call(def.live, true, st.agent, ctx) === false) {
          locked = true;
          const own = typeof def.whyNot === 'function' ? call(def.whyNot, undefined, st.agent, ctx) : undefined;
          why = admin || (ctx.own === true && OWN_ROW_IDS.has(rec.id)) ? (typeof own === 'string' ? own : TEXT.notHere) : TEXT.adminOnly;
        }
        if (why) locked = true;
        editable = !locked && typeof def.save === 'function' && !!def.control && def.control.type !== 'readonly';
        const ctl = control(rec, def, got, editable, label);
        const wrap = mk('div', 'ac-ctl'); wrap.appendChild(ctl);
        st.ctls.set(rec.id, ctl);
        if (ctl.getAttribute && ctl.getAttribute('data-editor')) row.classList.add('ac-has-editor');   // the editor takes the full width of the row
        if (ctl.getAttribute && ctl.getAttribute('data-editor') === 'open') row.classList.add('ac-editor-open');
        row.appendChild(wrap);
        if (why) main.appendChild(mk('div', 'ac-note', why));
        if (got.isDefault === true && !locked) main.appendChild(mk('div', 'ac-default', TEXT.defaultLine));
        else if (got.isDefault === false && !locked && typeof def.resetDefault === 'function') {
          const b = mk('button', 'ac-reset', TEXT.useDefault); b.setAttribute('type', 'button');
          if (inFlight(st)) setBusy(b, true);
          st.btns.push(b);
          b.addEventListener('click', () => reset(rec, def));
          main.appendChild(b);
        }
      }
      const err = st.errors.get(rec.id);
      if (err) { const e = mk('div', 'ac-err', err); e.setAttribute('role', 'alert'); main.appendChild(e); }
      else if (st.notes && st.notes.get(rec.id)) main.appendChild(mk('div', 'ac-note', st.notes.get(rec.id)));   // a declined confirm: "Not changed."
      st.rowEls.set(rec.id, row);
      return row;
    }

    function sectionSummary(sec, recs) {
      const bits = [];
      for (const r of recs) {
        const d = rows.get(r.id);
        if (!d || typeof d.summary !== 'function') continue;
        const s = call(d.summary, '', st.agent, makeCtx(sec));
        if (s && String(s).trim()) bits.push(String(s).trim());
      }
      return bits.join(' · ');
    }

    /** A row with `bottom: true` (Remove this agent) is not in its section: it stands alone at the very bottom of the card. */
    const isBottom = (rec) => { const d = rows.get(rec.id); return !!(d && d.bottom); };
    function renderBottom() {
      if ((!isAdminOf(st.me) || st.simple) && !ownsWithControl(st.agent, st.me)) return null;   // a member with full control may remove an agent of their own, also in Simple
      const rec = st.records.find((r) => isBottom(r));
      if (!rec) return null;
      const def = rows.get(rec.id);
      const ctx = makeCtx(sectionOfRecord(rec));
      if (def.visible && call(def.visible, true, st.agent, ctx) === false) return null;
      const box = mk('div', 'ac-bottom'); box.setAttribute('data-rec', rec.id); box.setAttribute('data-ac-row', rec.id);
      const label = String(typeof def.label === 'function' ? call(def.label, '', st.agent, ctx) : (def.label || rec.name || rec.id));
      const b = mk('button', 'ac-action ac-remove', label); b.setAttribute('type', 'button'); b.setAttribute('aria-label', label);
      if (inFlight(st)) setBusy(b, true);
      st.btns.push(b);
      const inst = st;
      b.addEventListener('click', async () => {
        if (st !== inst || inFlight(inst)) return;
        const q = typeof def.confirm === 'function' ? call(def.confirm, '', inst.agent, ctx) : def.confirm;
        const target = inst.agent;   // the agent the question names, read before the card opens
        if (q) {
          if (!(await askRow(q, def))) return;
          if (st !== inst || inFlight(inst)) return;   // the card moved on, or another save started, while the question was open
        }
        inst.saving.add(rec.id); inst.errors.delete(rec.id); lockAll(inst);
        let res;
        try { res = await def.save(target, true, makeCtx(sectionOfRecord(rec), inst)); } catch (e) { res = { ok: false, error: (e && e.message) || TEXT.saveFailed }; }
        if (st !== inst) return;   // the card moved on: this completion is not for it
        inst.saving.delete(rec.id);
        if (res && res.ok === false) { inst.errors.set(rec.id, String(res.error || TEXT.saveFailed)); render(); return; }
        close(false);   // the agent is gone: the page's own list follows its agent_updated / reload
      });
      box.appendChild(b);
      const err = st.errors.get(rec.id);
      if (err) { const e = mk('div', 'ac-err', err); e.setAttribute('role', 'alert'); box.appendChild(e); }
      st.rowEls.set(rec.id, box); st.ctls.set(rec.id, b);
      return box;
    }

    /** The first rows of each section: an agent of their own has its own list. */
    const firstOf = () => (st && ownsWithControl(st.agent, st.me) ? ownFirstRows(firstRows) : firstRows);
    function renderSection(sec, allRecs) {
      let recs = allRecs.filter((r) => !isBottom(r));
      if (st && sec.key === 'access' && ownsWithControl(st.agent, st.me)) recs = recs.filter((r) => /^OWN-/.test(r.id));   // of Access only the four permissions are theirs
      const { first, more } = splitSection(recs, sec, firstOf());
      if (!first.length && !more.length) return null;
      const open = st.open.has(sec.key);
      const box = mk('section', 'ac-sec' + (open ? ' open' : '')); box.setAttribute('data-sec', sec.key);
      const hb = mk('button', 'ac-sec-head'); hb.setAttribute('type', 'button'); hb.setAttribute('aria-expanded', open ? 'true' : 'false');
      const caret = mk('span', 'ac-caret', open ? '▾' : '▸'); caret.setAttribute('aria-hidden', 'true');
      hb.appendChild(caret);
      const title = mk('span', 'ac-sec-title', sec.title);
      if (sec.shield && !(st && ownsWithControl(st.agent, st.me))) {
        const sh = mk('span', 'ac-shield', SHIELD); sh.setAttribute('role', 'img'); sh.setAttribute('aria-label', 'Changed only by an admin'); sh.setAttribute('title', 'Changed only by an admin');
        title.appendChild(sh);
      }
      hb.appendChild(title);
      hb.appendChild(mk('span', 'ac-sec-sum', sectionSummary(sec, first.concat(more))));
      st.toggles.set('sec:' + sec.key, hb);
      hb.addEventListener('click', () => { if (!st) return; if (st.open.has(sec.key)) st.open.delete(sec.key); else st.open.add(sec.key); st.focusAfter = 'sec:' + sec.key; render(); });
      box.appendChild(hb);
      if (open) {
        const body = mk('div', 'ac-sec-body');
        // A More box: its toggle (key in st.more) and, when open, its rows. The voice options get their own box right under
        // the voice row (OPT-0023) when that row is shown; every other hidden row stays in the section's box at its end.
        const moreBox = (key, recs, line) => {
          const mopen = st.more.has(key);
          const mb = mk('button', 'ac-more-head', (mopen ? '▾ ' : '▸ ') + line); mb.setAttribute('type', 'button'); mb.setAttribute('aria-expanded', mopen ? 'true' : 'false');
          st.toggles.set('more:' + key, mb);
          mb.addEventListener('click', () => { if (!st) return; if (st.more.has(key)) st.more.delete(key); else st.more.add(key); st.focusAfter = 'more:' + key; render(); });
          body.appendChild(mb);
          if (mopen) { const mm = mk('div', 'ac-more-body'); for (const r of recs) { const e = renderRow(r, sec); if (e) mm.appendChild(e); } body.appendChild(mm); }
        };
        const voiceShown = first.some((r) => r.id === 'OPT-0023');
        const voiceMore = voiceShown ? more.filter((r) => VOICE_OPTION_IDS.has(r.id)) : [];
        const restMore = more.filter((r) => !voiceMore.includes(r));
        for (const r of first) {
          const e = renderRow(r, sec); if (e) body.appendChild(e);
          if (r.id === 'OPT-0023' && voiceMore.length) moreBox(sec.key + ':voice', voiceMore, moreLine(voiceMore));
        }
        if (restMore.length) moreBox(sec.key, restMore, moreLine(restMore));
        box.appendChild(body);
      }
      return box;
    }

    function renderHead() {
      const h = st.head;
      h.textContent = '';
      const a = st.agent;
      const shown = a.display || a.name;
      const ic = mk('span', 'ac-icon');
      const icon = typeof a.icon === 'string' && a.icon.length <= 8 ? a.icon : '';
      if (icon) ic.textContent = icon; else ic.setAttribute('class', 'ac-icon ac-dot');
      ic.setAttribute('aria-hidden', 'true');
      const t = mk('div', 'ac-titles');
      const title = mk('h2', 'ac-title', 'Settings for ' + shown); title.setAttribute('id', 'ac-title');
      t.appendChild(title);
      const role = mk('div', 'ac-role', roleLine(a, st.list));
      // the red "!" of a model without refusals (lib/ui-refusals.js), at the end of the role line under the name; the card repaints this header on every agent update
      try {
        const R = typeof window !== 'undefined' && window.uiRefusals;
        const bang = R && R.markNode(a, doc);
        const boss = a.reportsTo ? (st.list || []).find((x) => x && x.name === a.reportsTo) : null;
        const bossBang = R && boss ? R.markNode(boss, doc) : null;
        if (bossBang) {
          // the boss's model has no refusals either: "Solo [!] · reports to Boss [!]" (each mark beside the name it belongs to)
          const full = roleLine(a, st.list), cut = full.indexOf(' · reports to ');
          role.textContent = cut >= 0 ? full.slice(0, cut) : full;
          if (bang) role.appendChild(bang);
          role.appendChild(doc.createTextNode(cut >= 0 ? full.slice(cut) : ''));
          role.appendChild(bossBang);
        } else if (bang) role.appendChild(bang);
      } catch { /* cosmetic */ }
      t.appendChild(role);
      const x = mk('button', 'ac-x', '×'); x.setAttribute('type', 'button'); x.setAttribute('aria-label', 'Close');
      x.addEventListener('click', () => requestClose('close'));
      h.appendChild(ic); h.appendChild(t); h.appendChild(x);
    }

    function render() {
      if (!st) return;
      const panel = st.panel;
      const top = panel.scrollTop || 0;
      const act = doc.activeElement;
      let focusId = rowOfFocus(panel);
      if (!focusId && st.focusRow && (!act || act === doc.body)) focusId = st.focusRow;   // a save disabled the focused control (the browser dropped the focus): it goes back there
      if (!st.focusAfter) for (const [k, e] of st.toggles) if (e === act) { st.focusAfter = k; break; }   // a section or More header with the focus gets it back
      const drafts = draftsOf(st);   // text the person is typing (or has typed and not saved) stays
      st.rowEls.clear(); st.ctls.clear(); st.infos.clear(); st.toggles.clear(); st.btns = [];
      renderHead();
      st.body.textContent = '';
      const keys = keysOf(st);
      for (const sec of SECTIONS) {
        if (!keys.includes(sec.key)) continue;
        const e = renderSection(sec, st.records);
        if (e) st.body.appendChild(e);
      }
      const rest = simpleRest(st);
      if (rest.length) {
        // Simple shows Basics and Memory; an admin can still reach the other sections of this card in place (no mode change)
        const sb = mk('button', 'ac-more-head ac-simple-more', '▸ More for ' + (st.agent.display || st.agent.name) + ': ' + rest.map((s) => s.title).join(', '));
        sb.setAttribute('type', 'button'); sb.setAttribute('aria-expanded', 'false');
        sb.addEventListener('click', () => { if (!st) return; st.allInSimple = true; st.open.add(rest[0].key); st.focusAfter = 'sec:' + rest[0].key; render(); });
        st.toggles.set('simple-more', sb);
        st.body.appendChild(sb);
      }
      st.body.appendChild(mk('p', 'ac-foot', TEXT.footer));
      const bottom = renderBottom();
      if (bottom) st.body.appendChild(bottom);
      panel.scrollTop = top;
      let kept = null;
      st.waiting = false;
      for (const [id, d] of drafts) {
        const fresh = st.ctls.get(id);
        if (st.settled.has(id) || !fresh || !fresh.parentNode) continue;   // saved (its new value is shown), or the row is no longer drawn
        const wrap = fresh.parentNode;
        wrap.removeChild(fresh); wrap.appendChild(d.root);
        st.ctls.set(id, d.root);
        const locked = inFlight(st);
        setBusy(d.el, locked); if (d.root === d.el) { if (locked) d.root.setAttribute('aria-busy', 'true'); else d.root.removeAttribute('aria-busy'); }
        st.waiting = true;   // the rest of the row waits for the blur
        if (d.focused && !locked) kept = d;
      }
      st.settled.clear();
      if (kept) {
        try { const s = kept.el.selectionStart, e = kept.el.selectionEnd; kept.el.focus({ preventScroll: true }); if (s != null && kept.el.setSelectionRange) kept.el.setSelectionRange(s, e); } catch { /* gone */ }
      } else if (st.focusAfter && st.toggles.get(st.focusAfter) && st.toggles.get(st.focusAfter).focus) {
        try { st.toggles.get(st.focusAfter).focus({ preventScroll: true }); } catch { /* gone */ }
      } else if (focusId && st.ctls.get(focusId) && !st.ctls.get(focusId).disabled && st.ctls.get(focusId).focus) { try { st.ctls.get(focusId).focus({ preventScroll: true }); } catch { /* gone */ } }
      st.focusAfter = null;
    }
    /** A text input lost the focus: a refresh that was held back for it now goes ahead. */
    function onBlur() {
      const s = st;
      if (!s || !s.waiting) return;
      later(() => { if (st === s && s.waiting && !draftsOf(s).size) { s.waiting = false; refreshOf(s); } }, 0);
    }

    // ── saving ─────────────────────────────────────────────────────────────────────────────────────────────────
    /** The end of one save, for the card instance `inst` that started it: nothing is applied to a card that moved on (closed, or another agent). */
    async function finish(inst, rec, p) {
      let res;
      try { res = await p; } catch (e) { res = { ok: false, error: (e && e.message) || TEXT.saveFailed }; }
      if (st !== inst) return false;
      inst.saving.delete(rec.id);
      inst.settled.add(rec.id);   // saved or refused, the row shows the stored value again (a refused text goes back, with the error under it)
      if (res && res.ok === false) {
        inst.errors.set(rec.id, String(res.error || TEXT.saveFailed));
        // the answer never came: the save may have gone through, so the row is read again (bounded) and shows what the hub has
        render(); inst.focusRow = null;   // the controls unlock now, with the message
        if (isTimedOut(res)) {
          // when the read after it also fails, the row can not claim to show what the hub has
          const again = await refreshOf(inst);
          if (st === inst) { inst.errors.set(rec.id, again === undefined ? String(res.error) : SAVE_UNCONFIRMED); render(); }
        }
        return false;
      }
      inst.errors.delete(rec.id);
      if (res && res.declined === true && inst.notes) inst.notes.set(rec.id, 'Not changed.');
      const r = await refreshOf(inst);
      if ((r === 'timeout' || r === 'cache') && st === inst) { inst.errors.set(rec.id, r === 'timeout' ? REFRESH_TIMED_OUT : REFRESH_FAILED); render(); }
      inst.focusRow = null;
      return true;   // saved
    }
    /** Start one save. The ctx is made now, bound to this instance and this agent, and every request of the save uses it. */
    function begin(rec, run) {
      const inst = st;
      if (!inst || inFlight(inst)) return Promise.resolve(false);   // one save at a time
      inst.focusRow = rowOfFocus(inst.panel);   // before lockAll: disabling the focused control drops the focus
      inst.saving.add(rec.id); inst.errors.delete(rec.id); if (inst.notes) inst.notes.delete(rec.id);
      lockAll(inst);
      const ctx = makeCtx(sectionOfRecord(rec), inst);
      let p;
      try { p = Promise.resolve(run(inst.agent, ctx)); } catch (e) { p = Promise.reject(e); }
      inst.last = finish(inst, rec, p);   // what Escape waits for when a save is already running
      return inst.last;
    }
    const commit = (rec, def, value) => begin(rec, (agent, ctx) => def.save(agent, value, ctx));
    const reset = (rec, def) => begin(rec, (agent, ctx) => Promise.resolve(def.resetDefault(agent, ctx)).then((r) => (r === undefined ? { ok: true } : r)));

    // ── re-reading ─────────────────────────────────────────────────────────────────────────────────────────────
    async function refreshOf(mine) {
      if (!mine || st !== mine) return;
      const ticket = ++mine.ticket;
      const got = await readAgent(mine.name, true);
      if (st !== mine) return;
      if (ticket !== mine.ticket) return 'superseded';   // a newer refresh owns the row now: this read proves nothing about the shown value
      if (!got.agent || !mayOpen(got.agent, mine.me)) { close(undefined, true); return; }   // renamed, deleted or no longer shared
      mine.agent = got.agent; mine.list = got.list;
      render();
      return got.timedOut ? 'timeout' : (got.fromCache ? 'cache' : undefined);
    }
    const refresh = () => refreshOf(st);
    function onAgentEvent(ev) {
      if (!st || !ev || ev.agent !== st.name) return;
      const renamed = ev.renamedTo || ev.newName || ev.renamed === true || (Array.isArray(ev.changed) && ev.changed.includes('name'));
      if (renamed) { close(undefined, true); return; }
      refresh();
    }

    // ── the door: scroll the row into view once it is laid out, highlight it, focus its ⓘ ──────────────────────
    function goToRow(id) {
      const row = st.rowEls.get(id);
      if (!row) return null;
      let moved = false, ourAt = 0;
      const mine = () => { moved = true; };
      const notOurs = () => { if (Date.now() - ourAt > 400) moved = true; };
      const evs = ['wheel', 'touchstart', 'touchmove', 'keydown', 'mousedown'];
      const listen = (on) => {
        for (const t of [doc, win]) {
          if (!t || !t.addEventListener) continue;
          try { for (const ev of evs) on ? t.addEventListener(ev, mine, true) : t.removeEventListener(ev, mine, true); on ? t.addEventListener('scroll', notOurs, true) : t.removeEventListener('scroll', notOurs, true); } catch { /* ignore */ }
        }
      };
      const toRow = () => { try { const cur = st && st.rowEls.get(id) ? st.rowEls.get(id) : row; if (cur.scrollIntoView && cur.isConnected !== false) { ourAt = Date.now(); cur.scrollIntoView({ block: 'center' }); } } catch { /* no scrolling here */ } };
      listen(true);
      toRow();
      let off = false;
      const stop = () => { if (!off) { off = true; listen(false); } };
      const again = (ms, last) => later(() => { try { if (!st) { stop(); return; } if (!moved) toRow(); } finally { if (last) stop(); } }, ms);
      again(150, false); again(450, true);
      const cur = () => (st && st.rowEls.get(id)) || row;
      if (row.classList) { row.classList.add('st-door-hit'); later(() => { try { cur().classList.remove('st-door-hit'); row.classList.remove('st-door-hit'); } catch { /* gone */ } }, 2000); }
      const target = st.infos.get(id) || st.ctls.get(id);
      if (target && target.focus) { try { target.focus({ preventScroll: true }); } catch { target.focus(); } }
      return row;
    }

    // ── open / close ───────────────────────────────────────────────────────────────────────────────────────────
    /** Is some other dialog or panel open above the card (a native dialog, a modal sheet that is not the card)? */
    function otherOverlay() {
      try {
        const nodes = doc.querySelectorAll ? doc.querySelectorAll('dialog[open]') : [];
        for (const n of nodes) if (n !== st.panel) return true;
      } catch { /* none we can see */ }
      try {
        // Only what is shown counts (the page's rule, app.js qsBlocked): the closed Reasoning view keeps its aria-modal box in the page, hidden.
        const nodes = doc.querySelectorAll ? doc.querySelectorAll('[aria-modal="true"]') : [];
        for (const n of nodes) {
          if (n === st.panel || n.isConnected === false) continue;
          if (n.closest && n.closest('[hidden]')) continue;
          if (typeof n.checkVisibility === 'function' ? !n.checkVisibility() : (typeof n.getClientRects === 'function' && n.getClientRects().length === 0)) continue;
          return true;
        }
      } catch { /* none we can see */ }
      return false;
    }
    /** Typed text not yet saved in a row of the open card is committed (as its change would on blur) before the card closes. */
    const changedDrafts = (s) => [...draftsOf(s)].filter(([, d]) => d.el.__acBase !== undefined && d.el.value !== d.el.__acBase && typeof d.el.__acCommit === 'function');
    /** Put typed text back in its row's input after a failed save: the draft stays, under the row's error. */
    function keepTyped(s, pairs) {
      for (const [id, typed] of pairs) {
        const root = s.ctls.get(id); let input = null;
        if (root) eachEl(root, (e) => { if (!input && isTextish(e)) input = e; });
        if (input && input.value !== typed) input.value = typed;
      }
    }
    /** Saves the typed text of the open card, one row at a time in the card's order, waiting for each; resolves true when all were saved (or none was typed), false at the first failure.
     *  A failed row keeps what was typed (and shows its error), so nothing the person wrote is lost. */
    async function commitDrafts() {
      const s = st;
      if (!s) return true;
      const tried = new Set();
      for (;;) {
        if (st !== s) return false;
        if (inFlight(s) && s.last) {   // a save already running comes first
          const joined = changedDrafts(s).map(([id, d]) => [id, d.el.value]);   // what was submitted: kept if that save fails
          const ok = await s.last;
          if (st !== s) return false;
          if (!ok) { keepTyped(s, joined); return false; }
          continue;
        }
        const next = changedDrafts(s).find(([id]) => !tried.has(id));
        if (!next) return true;
        const [id, d] = next;
        tried.add(id);
        const typed = d.el.value;
        let ok = false;
        try { ok = (await d.el.__acCommit()) === true; } catch { ok = false; }
        if (st !== s) return false;
        if (!ok) { keepTyped(s, [[id, typed]]); return false; }
      }
    }
    /** The desktop panel's own Escape (a page with the dialog guard has none: the guard owns Escape and Back). */
    function onKey(e) {
      if (!st || st.guard || !(e.key === 'Escape' || e.key === 'Esc')) return;
      if (e.defaultPrevented) return;   // already handled by something else
      const h = helpOf();
      if (h && typeof h.isOpen === 'function' && h.isOpen()) return;   // the ⓘ panel closes first
      if (otherOverlay()) return;
      if (e.preventDefault) e.preventDefault();
      const s = st;
      if (dirtyEditors(s).length && !askDiscard(TEXT.discardEditor)) return;   // typed text in an editor is never dropped without asking
      if (!changedDrafts(s).length && !inFlight(s)) { close(); return; }
      if (s.closing) return;   // a second Escape while the saves run
      s.closing = true;
      // the card closes only when every save succeeded; a failure leaves it open with the draft and the error
      commitDrafts().then((ok) => { if (st === s) { s.closing = false; if (ok) close(); } }, () => { if (st === s) s.closing = false; });
    }
    /** The card's × and every close request of the page: through the dialog guard when there is one (its discard question), else straight. */
    function requestClose(how) {
      const s = st;
      if (!s) return 'none';
      const g = s.guard;
      if (g && typeof g.requestClose === 'function') { try { return g.requestClose(s.panel, how || 'close'); } catch { /* close below */ } }
      if (dirtyEditors(s).length && !askDiscard(TEXT.discardEditor)) return 'kept';
      close();
      return 'closed';
    }
    /** Close the card. `quiet` = the card itself ends (its agent was renamed, deleted or unshared): the navigation token is not bumped, so a rename's own reopen still goes through. */
    function close(restoreFocus, quiet) {
      if (quiet !== true) nav++;   // also with no card open: an open() still loading must not show up after this close
      const s = st;
      if (!s) return;
      st = null;
      for (const off of s.offs) { try { if (typeof off === 'function') off(); } catch { /* gone */ } }
      try { doc.removeEventListener('keydown', onKey); } catch { /* gone */ }
      if (s.guard) { try { s.guard.closed(s.panel); } catch { /* no guard entry */ } }
      if (s.panel.parentNode) s.panel.parentNode.removeChild(s.panel);
      try { const h = win && win.location && win.location.hash; if (parseCardHash(h) && win.history && win.history.replaceState) win.history.replaceState(null, '', win.location.pathname + (win.location.search || '')); } catch { /* the address stays */ }
      if (restoreFocus !== false && s.opener && s.opener.focus && s.opener.isConnected !== false) { try { s.opener.focus(); } catch { /* gone */ } }
    }

    /** The hub says this person's account changed (full control switched on or off): read /api/me again and redraw this card: its sections and rows appear or go at once. */
    async function onAccountEvent() {
      const s = st;
      if (!s || !fetchFn) return;
      let me = null;
      try { const r = await fetchFn('/api/me', { credentials: 'include' }); if (r && r.ok) me = await r.json(); } catch { /* the page's own copy stays */ }
      if (!me || st !== s) return;
      freshMe = me;
      try { const r = await open(s.name, {}); if (r === false && st === s) close(undefined, true); }
      finally { freshMe = null; }
    }
    /** Open the card for an agent; resolves true when it is showing, false when there is no such agent or this person may not open it,
     *  and 'superseded' when a later open() or a close() took over first (that is not a denial: the caller does nothing). */
    async function open(name, where) {
      if (!doc || !name) return false;
      const w = where || {};
      const opener = doc.activeElement || null;
      const my = ++nav;   // a later open() or any close() makes this one stale: it then gives way
      const [loaded, me] = await Promise.all([loadRecords(), loadMe()]);
      // A member is not sent the admin-only records, but P3-1 says the first Basics rows are drawn for them, read-only: stand-in records for the rows the page knows.
      let records = isAdminOf(me) ? loaded : loaded.concat(MEMBER_STUBS.filter((s) => rows.has(s.id) && !loaded.some((r) => r.id === s.id)).map((s) => Object.assign({ home: 'Agent card > Basics', who: 'admin', what: '' }, s)));
      if (my !== nav) return 'superseded';
      const got = await readAgent(name, false);
      if (my !== nav) return 'superseded';
      if (!got.agent || !mayOpen(got.agent, me)) return false;
      if (linkedRecordsFn) {   // an agent that lives on another install shows only its own rows; a normal one may get the 'May ask linked agents' row
        let extra = [];
        try { extra = linkedRecordsFn(got.agent, isAdminOf(me)) || []; } catch { extra = []; }
        if (got.agent.virtual === 'linked') records = extra.map((r) => Object.assign({}, r));
        else records = records.concat(extra.filter((r) => !records.some((x) => x.id === r.id)).map((r) => Object.assign({}, r)));
      }
      if (ownsWithControl(got.agent, me)) records = ownRecords(records, (id) => rows.has(id));   // a member with full control, on an agent of their own
      if (st && st.name === name && st.panel.isConnected !== false) { st.agent = got.agent; st.list = got.list; st.records = records; st.me = me; st.navAt = my; }
      else {
        if (st && dirtyEditors(st).length && !askDiscard(TEXT.discardEditor)) return 'superseded';   // the person keeps the card they are typing in
        if (st) close(false, true);
        const phone = isPhone();
        const panel = mk('div', 'ac-panel' + (phone ? ' ac-sheet' : ''));
        panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-labelledby', 'ac-title'); panel.setAttribute('tabindex', '-1'); panel.setAttribute('data-agent', name);
        if (phone) panel.setAttribute('aria-modal', 'true');
        const head = mk('header', 'ac-header');
        const body = mk('div', 'ac-body');
        panel.appendChild(head); panel.appendChild(body);
        const guard = phone ? (val(o.guard) || null) : null;
        st = {
          name, agent: got.agent, list: got.list, me, records, simple: isSimple(), panel, head, body, opener, guard, offs: [], ticket: 0,
          open: new Set(['basics']), more: new Set(), errors: new Map(), notes: new Map(), saving: new Set(), rowEls: new Map(), ctls: new Map(), infos: new Map(),
          toggles: new Map(), btns: [], settled: new Set(), waiting: false, focusAfter: null, focusRow: null, navAt: my, editors: new Map(),
        };
        doc.body.appendChild(panel);
        if (guard) { try { guard.open(panel, { close: () => close() }); } catch { /* no guard here */ } }
        else doc.addEventListener('keydown', onKey);
        st.offs.push(subscribeFn('agent_updated', onAgentEvent), subscribeFn('settings_changed', () => { refresh(); }), subscribeFn('account_changed', () => { onAccountEvent(); }));
      }
      // the door: the row's section and its More open first, so the row exists when the scroll starts
      let rec = null;
      if (w.row) rec = st.records.find((r) => r.id === w.row) || null;
      const secKey = rec && sectionOfRecord(rec) ? sectionOfRecord(rec).key : w.section;
      if (secKey && st.simple && !st.allInSimple && simpleRest(st).some((s) => s.key === secKey)) st.allInSimple = true;   // a door to Access or Schedule in Simple (admins)
      if (secKey && keysOf(st).includes(secKey)) {
        st.open.add(secKey);
        if (rec && !isBottom(rec)) { const sp = splitSection(st.records, SECTIONS.find((s) => s.key === secKey), firstOf()); if (sp.more.includes(rec)) st.more.add(VOICE_OPTION_IDS.has(rec.id) && sp.first.some((r) => r.id === 'OPT-0023') ? secKey + ':voice' : secKey); }   // the box the row is drawn in (the voice options' own box under the voice row)
      }
      render();
      if (st.panel.focus && !w.row) { try { st.panel.focus(); } catch { /* gone */ } }
      if (rec && st.rowEls.get(rec.id)) goToRow(rec.id);
      return true;
    }

    return {
      open, close, requestClose, refresh, isOpen: () => !!st, register, registerMany, setLinkedRecords, sectionsFor,
      state: () => st, el: () => (st ? st.panel : null),
    };
  }

  // ── the page's card ─────────────────────────────────────────────────────────────────────────────────────────
  const conf = {};
  let shared = null;
  const live = {};   // the options the shared card was made with: configure() writes into the same object, so an open card sees the new guard / me / list at once
  const card = () => shared || (shared = createCard(Object.assign(live, { win: rootWin, doc: typeof document !== 'undefined' ? document : null }, conf)));
  function configure(o) { Object.assign(conf, o || {}); Object.assign(live, o || {}); if (!shared || !shared.isOpen()) shared = null; }
  let doorOn = false;
  /** A page calls this once: follow #agent-card=<name>[&row=OPT-xxxx] now and on every hash change. Returns the follow function. */
  function cardDoorStart(env) {
    const e = env || {};
    const W = e.win || rootWin;
    const c = e.card || card();
    const run = () => { const h = parseCardHash(W && W.location ? W.location.hash : ''); if (h) return c.open(h.name, { row: h.row, section: h.section }); return Promise.resolve(false); };
    if (doorOn && !e.force) return run;
    doorOn = true;
    if (W && W.addEventListener) W.addEventListener('hashchange', () => { run(); });
    run();
    return run;
  }

  return {
    SECTIONS, FIRST_ROWS, TEXT, createCard, sectionsFor, canChangeAgent, mayOpen, hasControl, ownsWithControl, OWN_ROW_IDS, OWN_FIRST, parseCardHash, firstLine, groupName, moreLine, splitSection, roleLine, patchAgent, request, requestBytes, configure, cardDoorStart,
    open: (n, w) => card().open(n, w), close: (f) => (shared ? shared.close(f) : undefined), requestClose: (h) => (shared ? shared.requestClose(h) : 'none'), isOpen: () => !!(shared && shared.isOpen()),
    refresh: () => (shared ? shared.refresh() : Promise.resolve()), register, registerMany, setFirstRows, setLinkedRecords, getRow: (id) => registry.get(id),
  };
});
