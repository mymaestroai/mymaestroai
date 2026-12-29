'use strict';
// Team boards: shared notes for a group of agents (contract: share/common/leads/anvil/team-boards/design.md).
//   <dir>/boards.json        { version:1, boards:[...] }, written whole (temp file + rename) under an in-process lock
//   <dir>/notes/<id>.jsonl   one note per line; over 500 live notes the oldest move to <id>.archive.jsonl
//   <dir>/reads.json         { [agent]: { [boardId]: lastSeenSeq } }
//   <dir>/log.jsonl          audit: create / post / member add / member remove / archive / delete / refused post (never the refused text)
// Everything is injectable (dir, now, newId, whoIs), so tests use a temp folder and a fake clock. This module never requires sdk-chat:
// the lookups memberCheck / ownerCreateCheck need arrive as the `ctx` argument (part B passes them in).
//
// Who a member is: a member is stored as { name, identity, pool }. identity is the agent's box id (lib/agents.js agentIdentities: an agent
// deleted and made again under the same name gets a new one) and pool is the owner pool (a member's account id, null for the admin side).
// Every check asks whoIs(name) -> { identity, pool } | null for the caller NOW and treats any difference as "not a member".
//
// Durability: the next seq comes from the notes file itself (last line + 1, read under the lock), never from a separate counter; the move
// of old notes to the archive file is idempotent (written by seq, then the live file is replaced atomically) and a half-done move is
// finished when the store is opened.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { looksLikeSecret } = require('./secret-scan');

const LIVE_CAP = 500;
const NAME_MAX = 60;
const PURPOSE_MAX = 300;
const TITLE_MAX = 120;
const BODY_MAX_BYTES = 4096;
const REFS_MAX = 5;
const REF_MAX = 300;
const READ_DEFAULT = 20;
const READ_MAX = 50;
const UNREAD_LINES_MAX = 3;
const OWNER = 'owner';
const ID_RE = /^tb-[0-9a-f]{8}$/;
const SECRET_REFUSAL = 'That note looks like it contains a password or key, so it was not posted. Remove it and try again.';

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
// eslint-disable-next-line no-control-regex
const BODY_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/g;

const plain = (s) => String(s === undefined || s === null ? '' : s).replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim();
const bodyText = (s) => String(s === undefined || s === null ? '' : s).replace(/\r\n?/g, '\n').replace(BODY_CONTROL_RE, '').trim();
const isId = (s) => typeof s === 'string' && ID_RE.test(s);
const noun = (n) => (n === 1 ? '1 new note' : n + ' new notes');
const poolKey = (p) => (p === undefined || p === null || p === '' ? null : String(p));

function defaultDir() {
  try { return path.join(require('./hub-home').HUB_HOME, 'data', 'team-boards'); } catch { return path.join(process.cwd(), 'data', 'team-boards'); }
}

/**
 * The real "who is this agent": identity from lib/agents.js agentIdentities (box id), pool from lib/access.js ownerOf of its record
 * with an admin account mapped to null (the admin side). null when there is no such agent or it cannot be read.
 */
function defaultWhoIs(name) {
  try {
    const agents = require('./agents');
    const identity = agents.agentIdentities([name]).get(name);
    if (!identity) return null;
    const rec = (agents.getAgentsSync() || []).find((a) => a && a.name === name);
    const o = require('./access').ownerOf(rec);
    let admins = new Set();
    try { admins = new Set(require('./auth').getAuth().admins().map((u) => String(u.id))); } catch { admins = new Set(); }
    return { identity, pool: o && !admins.has(String(o)) ? String(o) : null };
  } catch { return null; }
}

/**
 * Replace a whole file: temp file, complete write (a loop until every byte is written), fsync (its errors count), then rename. On any
 * failure the temp file is removed and the error is thrown; the old file is untouched. fsLib is injectable for tests.
 */
function writeAtomicText(file, text, fsLib = fs) {
  const tmp = `${file}.${process.pid}.tmp`;
  let fd = null;
  try {
    fd = fsLib.openSync(tmp, 'w');
    const buf = Buffer.from(String(text), 'utf8');
    let off = 0;
    while (off < buf.length) {
      const n = fsLib.writeSync(fd, buf, off, buf.length - off);
      if (!Number.isInteger(n) || n <= 0) throw new Error('short write');
      off += n;
    }
    fsLib.fsyncSync(fd);
    const closing = fd; fd = null;
    fsLib.closeSync(closing);
    fsLib.renameSync(tmp, file);
  } catch (e) {
    if (fd !== null) { try { fsLib.closeSync(fd); } catch { /* already failing */ } }
    try { fsLib.unlinkSync(tmp); } catch { /* no temp file */ }
    throw e;
  }
}

function createBoards(opts = {}) {
  const dir = opts.dir || defaultDir();
  const fsLib = opts.fs || fs;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const newId = typeof opts.newId === 'function' ? opts.newId : () => 'tb-' + crypto.randomBytes(4).toString('hex');
  const whoIsFn = typeof opts.whoIs === 'function' ? opts.whoIs : defaultWhoIs;
  const notesDir = path.join(dir, 'notes');
  const boardsFile = path.join(dir, 'boards.json');
  const readsFile = path.join(dir, 'reads.json');
  const logFile = path.join(dir, 'log.jsonl');

  // who an agent is right now: { identity, pool } or null (never throws)
  function whoNow(name) {
    try {
      const w = whoIsFn(name);
      if (!w || !w.identity) return null;
      return { identity: String(w.identity), pool: poolKey(w.pool) };
    } catch { return null; }
  }

  // ── in-process lock (every change runs whole, one after the other; re-entry from inside a change just runs) ──
  let depth = 0;
  function locked(fn) {
    if (depth > 0) return fn();
    depth++;
    try { return fn(); } finally { depth--; }
  }

  // ── files ──
  function ensureDirs() { fs.mkdirSync(notesDir, { recursive: true }); }
  function writeFileAtomic(file, text) { ensureDirs(); writeAtomicText(file, text, fsLib); }
  const writeWhole = (file, obj) => writeFileAtomic(file, JSON.stringify(obj, null, 2));
  function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  }
  const loadBoards = () => {
    const j = readJson(boardsFile, null);
    return j && Array.isArray(j.boards) ? j : { version: 1, boards: [] };
  };
  const saveBoards = (j) => writeWhole(boardsFile, { version: 1, boards: j.boards });
  const loadReads = () => { const j = readJson(readsFile, {}); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; };
  const saveReads = (r) => writeWhole(readsFile, r);
  const notesFile = (id) => path.join(notesDir, id + '.jsonl');
  const archiveFile = (id) => path.join(notesDir, id + '.archive.jsonl');
  function readLines(file) {
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
    const out = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { const o = JSON.parse(line); if (o && Number.isFinite(Number(o.seq))) out.push(o); } catch { /* a torn line is skipped */ }
    }
    return out;
  }
  // Append whole lines; a file whose last line was torn by a crash (no closing newline) gets one first, so the new line never joins it.
  function appendLines(file, objs) {
    ensureDirs();
    let pre = '';
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const st = fs.fstatSync(fd);
        if (st.size > 0) { const b = Buffer.alloc(1); fs.readSync(fd, b, 0, 1, st.size - 1); if (b[0] !== 10) pre = '\n'; }
      } finally { fs.closeSync(fd); }
    } catch { /* no file yet */ }
    fs.appendFileSync(file, pre + objs.map((o) => JSON.stringify(o)).join('\n') + '\n');
  }
  function audit(event, fields) {
    try {
      ensureDirs();
      fs.appendFileSync(logFile, JSON.stringify({ at: now(), event, ...fields }) + '\n');
    } catch { /* the audit line is best effort; the change itself stands */ }
  }

  const find = (j, id) => (isId(id) ? j.boards.find((b) => b.id === id) : null);
  const memberList = (b) => (Array.isArray(b.members) ? b.members.filter((m) => m && typeof m === 'object' && typeof m.name === 'string') : []);
  const namesOf = (b) => memberList(b).map((m) => m.name);
  // a stored member / creator is the caller only when name, identity and pool all still agree
  const same = (rec, name, who) => !!(rec && who && rec.name === name && rec.identity && rec.identity === who.identity && poolKey(rec.pool) === who.pool);
  // memo: one whoIs lookup per name per operation
  const memo = () => { const m = new Map(); return (n) => { if (!m.has(n)) m.set(n, whoNow(n)); return m.get(n); }; };
  function isMember(b, name, who) {
    if (name === OWNER) return true;
    const w = who || whoNow(name);
    return memberList(b).some((m) => same(m, name, w));
  }
  const mayEnd = (b, by) => by === OWNER || (by !== '' && b.createdBy === by && same(b.creator, by, whoNow(by)));
  const pub = (b) => ({ id: b.id, name: b.name, purpose: b.purpose, members: namesOf(b), createdBy: b.createdBy, owner: b.owner === undefined ? null : b.owner,
    createdAt: b.createdAt, archivedAt: b.archivedAt || null, seq: b.seq });
  const fail = (reason, text) => ({ ok: false, reason, text });
  const NO_BOARD = 'That board does not exist.';

  // Entries for create / addMembers: a plain name (resolved by whoIs at commit) or { name, identity, pool } (checked against whoIs under the lock).
  function cleanEntries(list) {
    const out = [];
    for (const x of Array.isArray(list) ? list : []) {
      const isObj = x && typeof x === 'object';
      const s = plain(isObj ? x.name : x);
      if (!s || s.length > 100 || out.some((e) => e.name === s)) continue;
      const bound = isObj && x.identity !== undefined && x.identity !== null && x.identity !== '';
      out.push({ name: s, bound, identity: bound ? String(x.identity) : null, pool: bound ? poolKey(x.pool) : null });
    }
    return out;
  }
  // an entry that names an identity must still be that agent (same identity and pool) now; a plain name has nothing to compare
  const entryChanged = (e, w) => e.bound && !(w && w.identity === e.identity && w.pool === e.pool);
  const CHANGED = 'The board changed while this was being arranged; please try again.';

  // ── notes: seq from the file itself, archive move, recovery ──
  const lastSeq = (list) => (list.length ? Math.max(...list.map((n) => Number(n.seq))) : 0);
  function nextSeq(id) {
    const live = readLines(notesFile(id));
    return (live.length ? lastSeq(live) : lastSeq(readLines(archiveFile(id)))) + 1;
  }
  const lines = (list) => list.map((x) => JSON.stringify(x)).join('\n') + (list.length ? '\n' : '');

  // More than LIVE_CAP live notes: the oldest move to the archive file. Idempotent: archive part written by seq (seqs already there are
  // skipped), then the live file is replaced atomically; a crash between the two leaves the same seq in both files, which recover() settles.
  function trim(id) {
    const all = readLines(notesFile(id));
    if (all.length <= LIVE_CAP) return;
    const cut = all.length - LIVE_CAP;
    const have = new Set(readLines(archiveFile(id)).map((n) => Number(n.seq)));
    const add = all.slice(0, cut).filter((n) => !have.has(Number(n.seq)));
    if (add.length) appendLines(archiveFile(id), add);
    writeFileAtomic(notesFile(id), lines(all.slice(cut)));
  }
  // A seq held by both files is kept once, in the archive.
  function recover(id) {
    const arch = readLines(archiveFile(id));
    if (!arch.length) return;
    const have = new Set(arch.map((n) => Number(n.seq)));
    const live = readLines(notesFile(id));
    if (!live.some((n) => have.has(Number(n.seq)))) return;
    writeFileAtomic(notesFile(id), lines(live.filter((n) => !have.has(Number(n.seq)))));
  }
  try { for (const b of loadBoards().boards) if (b && isId(b.id)) recover(b.id); } catch { /* a board that cannot be settled now is settled by its next trim */ }

  // ── reads ──
  function unreadCount(b, agent, reads) {
    const seen = Number(((reads[agent] || {})[b.id]) || 0);
    return readLines(notesFile(b.id)).filter((n) => n.seq > seen && n.author !== agent).length;
  }

  function listFor(agent) {
    const j = loadBoards();
    const reads = loadReads();
    const who = whoNow(agent);
    if (!who) return [];
    return j.boards.filter((b) => !b.archivedAt && memberList(b).some((m) => same(m, agent, who)))
      .map((b) => ({ id: b.id, name: b.name, purpose: b.purpose, members: namesOf(b), unread: unreadCount(b, agent, reads) }));
  }

  function listAll() {
    const j = loadBoards();
    return j.boards.map((b) => {
      const notes = readLines(notesFile(b.id));
      const last = notes.length ? notes[notes.length - 1] : null;
      return { ...pub(b), noteCount: notes.length, lastNoteAt: last ? last.at : null, archived: !!b.archivedAt };
    });
  }

  /** The names on a board ([] when there is no such board). */
  function membersOf(boardId) {
    const b = find(loadBoards(), boardId);
    return b ? namesOf(b) : [];
  }

  function read(boardId, o = {}) {
    const j = loadBoards();
    const b = find(j, boardId);
    if (!b) return { board: null, notes: [], ok: false, text: NO_BOARD };
    const reader = o.reader === undefined || o.reader === null ? null : String(o.reader);
    if (reader && !isMember(b, reader)) return { board: null, notes: [], ok: false, text: NO_BOARD };
    const lim = Math.max(1, Math.min(READ_MAX, Math.floor(Number(o.limit)) || READ_DEFAULT));
    const live = readLines(notesFile(b.id));
    const hasSince = o.since !== undefined && o.since !== null && o.since !== '' && Number.isFinite(Number(o.since));
    let notes;
    if (hasSince) {
      const since = Number(o.since);
      let pool = live;
      // a reader that is further behind than the live file reaches back into the archive: nothing is skipped
      if (!live.length || since + 1 < Number(live[0].seq)) {
        const have = new Set(live.map((n) => Number(n.seq)));
        pool = [...readLines(archiveFile(b.id)).filter((n) => !have.has(Number(n.seq))), ...live].sort((x, y) => x.seq - y.seq);
      }
      notes = pool.filter((n) => n.seq > since).slice(0, lim);
    } else notes = live.slice(-lim);
    if (reader && reader !== OWNER && notes.length) {
      locked(() => {
        const reads = loadReads();
        const cur = Number((reads[reader] || {})[b.id] || 0);
        const top = notes[notes.length - 1].seq;
        if (top > cur) { reads[reader] = { ...(reads[reader] || {}), [b.id]: top }; saveReads(reads); }
      });
    }
    return { board: pub(b), notes };
  }

  // The line names the board by its id only: the board's name is chosen by an agent and must not reach another agent's context here.
  function unreadLines(agent) {
    const out = [];
    for (const b of listFor(agent)) {
      if (b.unread > 0) out.push(`A team board you are on (id ${b.id}) has ${noun(b.unread)}. Use board_read with that id to see ${b.unread === 1 ? 'it' : 'them'}.`);
      if (out.length >= UNREAD_LINES_MAX) break;
    }
    return out;
  }

  // ── writes ──
  function validateNote(n) {
    const title = plain(n && n.title);
    const body = bodyText(n && n.body);
    if (!title || !body) return fail('empty', 'A note needs a title and some text.');
    if (title.length > TITLE_MAX) return fail('too_long', `The title is too long (at most ${TITLE_MAX} characters).`);
    if (Buffer.byteLength(body, 'utf8') > BODY_MAX_BYTES) return fail('too_long', `The note is too long (at most ${BODY_MAX_BYTES} bytes). Make it shorter.`);
    let refs = [];
    if (n && n.refs !== undefined && n.refs !== null) {
      if (!Array.isArray(n.refs)) return fail('invalid', 'The references must be a list of file paths.');
      if (n.refs.length > REFS_MAX) return fail('too_long', `A note can have at most ${REFS_MAX} references.`);
      for (const r of n.refs) {
        if (typeof r !== 'string') return fail('invalid', 'The references must be a list of file paths.');
        const s = plain(r);
        if (!s) continue;
        if (s.length > REF_MAX) return fail('too_long', `A reference is too long (at most ${REF_MAX} characters).`);
        refs.push(s);
      }
    }
    return { ok: true, title, body, refs };
  }

  function post(boardId, n = {}) {
    return locked(() => {
      const j = loadBoards();
      const b = find(j, boardId);
      if (!b) return fail('no_board', NO_BOARD);
      const author = plain(n.author);
      if (!author) return fail('invalid', 'A note needs an author.');
      if (!isMember(b, author)) { audit('refused_post', { board: b.id, by: author, reason: 'not_member' }); return fail('not_member', `${author} is not a member of this board.`); }
      if (b.archivedAt) { audit('refused_post', { board: b.id, by: author, reason: 'archived' }); return fail('archived', 'This board is archived, so nothing can be posted to it.'); }
      const v = validateNote(n);
      if (!v.ok) { audit('refused_post', { board: b.id, by: author, reason: v.reason }); return v; }
      const scanned = [v.title, v.body, ...v.refs].join('\n');
      if (looksLikeSecret(scanned)) { audit('refused_post', { board: b.id, by: author, reason: 'secret' }); return fail('secret', SECRET_REFUSAL); }
      const note = { seq: nextSeq(b.id), at: now(), author, title: v.title, body: v.body, refs: v.refs };
      appendLines(notesFile(b.id), [note]);
      b.seq = note.seq;   // a summary only: the file is the truth, so a crash before this line loses nothing
      try { saveBoards(j); } catch { /* the note stands; the summary catches up with the next post */ }
      trim(b.id);
      audit('post', { board: b.id, by: author, seq: note.seq });
      return { ok: true, note };
    });
  }

  function newMember(name, who) { return { name, identity: who.identity, pool: who.pool }; }
  function forgetReads(name, boardId) {
    const reads = loadReads();
    if (reads[name] && reads[name][boardId] !== undefined) { delete reads[name][boardId]; saveReads(reads); }
  }

  function create(o = {}) {
    return locked(() => {
      const name = plain(o.name);
      const purpose = plain(o.purpose);
      if (!name) return fail('invalid', 'A board needs a name.');
      if (name.length > NAME_MAX) return fail('invalid', `The board name is too long (at most ${NAME_MAX} characters).`);
      if (purpose.length > PURPOSE_MAX) return fail('invalid', `The purpose is too long (at most ${PURPOSE_MAX} characters).`);
      const createdBy = plain(o.createdBy) || OWNER;
      const owner = o.owner === undefined || o.owner === null || o.owner === '' ? null : String(o.owner);
      const entries = cleanEntries(o.members).filter((m) => m.name !== OWNER);
      if (createdBy !== OWNER && !entries.some((e) => e.name === createdBy)) entries.unshift({ name: createdBy, bound: false, identity: null, pool: null });
      const names = entries.map((e) => e.name);
      const who = memo();
      if (entries.some((e) => entryChanged(e, who(e.name)))) return fail('changed', CHANGED);
      let creator = null;
      if (createdBy !== OWNER) {
        const w = who(createdBy);
        if (!w) return fail('invalid', `${createdBy} is not one of your agents, so it cannot start a board.`);
        creator = newMember(createdBy, w);
      }
      const members = [];
      const dropped = [];
      for (const m of names) { const w = who(m); if (w) members.push(newMember(m, w)); else dropped.push(m); }
      const j = loadBoards();
      if (j.boards.some((b) => !b.archivedAt && b.owner === owner && b.name.toLowerCase() === name.toLowerCase())) return fail('duplicate', `A board named "${name}" already exists.`);
      let id = newId();
      while (j.boards.some((b) => b.id === id)) id = newId();
      const board = { id, name, purpose, members, createdBy, creator, owner, createdAt: now(), archivedAt: null, seq: 0, rev: 0 };
      j.boards.push(board);
      saveBoards(j);
      for (const m of members) forgetReads(m.name, id);
      audit('create', { board: id, by: createdBy, name, members: members.map((m) => m.name) });
      return { ok: true, board: pub(board), ...(dropped.length ? { dropped } : {}) };
    });
  }

  function addMembers(boardId, names, o = {}) {
    return locked(() => {
      const j = loadBoards();
      const b = find(j, boardId);
      if (!b) return fail('no_board', NO_BOARD);
      if (o.expectRev !== undefined && o.expectRev !== null && (Number(b.rev) || 0) !== Number(o.expectRev)) return fail('changed', CHANGED);
      const byEntry = o.by && typeof o.by === 'object' ? cleanEntries([o.by])[0] : null;
      const by = byEntry ? byEntry.name : plain(o.by);
      const who = memo();
      if (by === OWNER) { /* the owner is always allowed */ } else if (byEntry && byEntry.bound) {
        // the adding agent was identified before the owner card: it must still be that agent (identity, pool) and still on the board
        if (entryChanged(byEntry, who(by)) || !isMember(b, by, who(by))) return fail('changed', CHANGED);
      } else if (!by || !isMember(b, by)) return fail('not_member', 'Only a member of the board (or the owner) can add members.');
      if (b.archivedAt) return fail('archived', 'This board is archived.');
      const entries = cleanEntries(names);
      if (entries.some((e) => entryChanged(e, who(e.name)))) return fail('changed', CHANGED);
      const added = [];
      let list = memberList(b);
      for (const n of entries.map((e) => e.name)) {
        if (n === OWNER) continue;
        const w = who(n);
        if (!w) continue;
        const have = list.find((m) => m.name === n);
        if (have && same(have, n, w)) continue;
        // a stale entry under the same name (an agent made again, or moved to another person) is replaced, never inherited
        list = list.filter((m) => m.name !== n);
        list.push(newMember(n, w));
        added.push(n);
      }
      if (!added.length) return { ok: true, added: [] };
      b.members = list;
      b.rev = (Number(b.rev) || 0) + 1;
      saveBoards(j);
      for (const a of added) { forgetReads(a, b.id); audit('member_add', { board: b.id, by, member: a }); }
      return { ok: true, added };
    });
  }

  function removeMember(boardId, name, o = {}) {
    return locked(() => {
      const j = loadBoards();
      const b = find(j, boardId);
      if (!b) return fail('no_board', NO_BOARD);
      const by = plain(o.by);
      const who = plain(name);
      if (!by || !isMember(b, by)) return fail('not_member', 'Only a member of the board (or the owner) can change its members.');
      if (!memberList(b).some((m) => m.name === who)) return fail('not_member', `${who} is not a member of this board.`);
      if (who !== by && by !== OWNER && !mayEnd(b, by)) return fail('not_allowed', 'Only the agent that created the board (or the owner) can remove someone else.');
      b.members = memberList(b).filter((m) => m.name !== who);
      b.rev = (Number(b.rev) || 0) + 1;
      saveBoards(j);
      forgetReads(who, b.id);
      audit('member_remove', { board: b.id, by, member: who });
      return { ok: true };
    });
  }

  function archive(boardId, o = {}) {
    return locked(() => {
      const j = loadBoards();
      const b = find(j, boardId);
      if (!b) return fail('no_board', NO_BOARD);
      const by = plain(o.by);
      if (!mayEnd(b, by)) return fail('not_allowed', 'Only the agent that created the board (or the owner) can archive it.');
      if (b.archivedAt) return { ok: true };
      b.archivedAt = now();
      saveBoards(j);
      audit('archive', { board: b.id, by });
      return { ok: true };
    });
  }

  function remove(boardId, o = {}) {
    return locked(() => {
      const j = loadBoards();
      const b = find(j, boardId);
      if (!b) return fail('no_board', NO_BOARD);
      const by = plain(o.by);
      if (!mayEnd(b, by)) return fail('not_allowed', 'Only the agent that created the board (or the owner) can delete it.');
      j.boards = j.boards.filter((x) => x.id !== b.id);
      saveBoards(j);
      for (const f of [notesFile(b.id), archiveFile(b.id)]) { try { fs.unlinkSync(f); } catch { /* none */ } }
      const reads = loadReads();
      let changed = false;
      for (const k of Object.keys(reads)) if (reads[k] && reads[k][b.id] !== undefined) { delete reads[k][b.id]; changed = true; }
      if (changed) saveReads(reads);
      audit('delete', { board: b.id, by, name: b.name });
      return { ok: true };
    });
  }

  /** The board's members as stored ({ name, identity, pool }) and its membership revision ([] / 0 when there is no such board). */
  function membership(boardId) {
    const b = find(loadBoards(), boardId);
    return b ? { members: memberList(b).map((m) => ({ name: m.name, identity: m.identity, pool: m.pool === undefined ? null : m.pool })), rev: Number(b.rev) || 0 } : { members: [], rev: 0 };
  }

  return { listFor, listAll, membersOf, membership, whoIs: whoNow, read, post, create, addMembers, removeMember, archive, remove, unreadLines, dir };
}

// ── who may join a board ──────────────────────────────────────────────────────────────────────────────────────────
// ctx lookups (all injected): consultAllowed(a,b), sameTeam(a,b), reportingLine(a,b), protectedTeamOf(agent) ('medical'|'legal'|null),
// keptOnBox(agent), isolated(agent), ownerOf(agent) (account id or null), exists(agent), linkedOrTemporary(agent).
const poolOf = (ctx, a) => { const o = ctx.ownerOf(a); return o === undefined || o === null || o === '' ? null : String(o); };

function hardRules(candidate, otherAgents, ctx) {
  const c = String(candidate);
  if (!ctx.exists(c) || ctx.linkedOrTemporary(c)) {
    return { verdict: 'refuse', rule: 1, reason: `${c} is not one of your agents (it does not exist, or it is a linked or temporary agent), so it cannot join a team board.` };
  }
  for (const o of otherAgents) {
    if (poolOf(ctx, o) !== poolOf(ctx, c)) return { verdict: 'refuse', rule: 2, reason: `${c} belongs to another person's agents, and an agent's notes are only shared with agents of the same person.` };
  }
  if (ctx.isolated(c)) return { verdict: 'refuse', rule: 3, reason: `${c} is set to "Keep this agent to itself"; the owner can change that in its settings.` };
  return null;
}

function joinNames(list) {
  if (list.length <= 1) return list.join('');
  return list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1];
}

// Whether the notes of p may be read by q: p is in a protected team (q must be in the same team) or kept on this computer (q must be kept or in a protected team).
function groupOf(ctx) {
  const team = (a) => ctx.protectedTeamOf(a) || null;
  const kept = (a) => !!ctx.keptOnBox(a);
  const guarded = (a) => !!team(a) || kept(a);
  const inGroup = (p, q) => (!team(p) || team(q) === team(p)) && (!kept(p) || kept(q));
  return { team, kept, guarded, inGroup };
}

/**
 * memberCheck(creator, candidate, ctx, existing): `existing` is the board's current members (names, optional). The proposed membership as a
 * whole is judged for the protected-team / kept-on-this-computer rule (4): the candidate's notes must not reach anyone outside its group
 * (the creator and every existing member), and the candidate must not get to read the notes of someone whose group it is not in.
 */
function memberCheck(creator, candidate, ctx, existing) {
  const hard = hardRules(candidate, creator ? [creator] : [], ctx);
  if (hard) return hard;
  const g = groupOf(ctx);
  const others = [];
  for (const q of [creator, ...(Array.isArray(existing) ? existing : [])]) if (q && q !== candidate && q !== 'owner' && !others.includes(q)) others.push(q);
  const outsiders = g.guarded(candidate) ? others.filter((q) => !g.inGroup(candidate, q)) : [];
  const readsFrom = others.filter((q) => g.guarded(q) && !g.inGroup(q, candidate));
  if (outsiders.length || readsFrom.length) {
    const parts = [];
    if (outsiders.length) {
      const t = g.team(candidate);
      const notTeam = t ? outsiders.filter((q) => g.team(q) !== t) : [];
      const notKept = outsiders.filter((q) => !notTeam.includes(q));
      if (notTeam.length) {
        const isAre = notTeam.length === 1 ? 'is' : 'are';
        parts.push(`${candidate} is in the ${t} team, whose work is kept apart, and ${joinNames(notTeam)} ${isAre} not in that team. Notes on the board could carry that work to ${notTeam.length === 1 ? 'an agent' : 'agents'} outside it.`);
      }
      if (notKept.length) {
        const isAre2 = notKept.length === 1 ? 'is' : 'are';
        parts.push(`${candidate} is kept on this computer only, and ${joinNames(notKept)} ${isAre2} not. Notes on the board could carry its work to agents that are not kept there.`);
      }
    }
    if (readsFrom.length) {
      parts.push(`${candidate} is outside the group whose work is kept apart (${joinNames(readsFrom)}), and would read ${readsFrom.length === 1 ? 'their' : 'their'} notes on the board.`);
    }
    return { verdict: 'card', rule: 4, recommend: 'no', reason: parts.join(' '), outsiders: outsiders.concat(readsFrom.filter((q) => !outsiders.includes(q))) };
  }
  if (!ctx.consultAllowed(creator, candidate)) {
    return { verdict: 'card', rule: 5, recommend: 'no', reason: `${creator} is not allowed to consult ${candidate}, so the two do not normally talk to each other.` };
  }
  if (!ctx.sameTeam(creator, candidate) && !ctx.reportingLine(creator, candidate)) {
    return { verdict: 'card', rule: 6, recommend: ctx.consultAllowed(creator, candidate) ? 'yes' : 'no', reason: `${candidate} is not on ${creator}'s team and does not report to or from ${creator}.` };
  }
  return { verdict: 'ok', rule: 7, reason: '' };
}

// For boards the owner creates or edits: only rules 1-3 refuse; protected-team crossings come back as warnings the page shows before saving.
function ownerCreateCheck(candidate, members, ctx) {
  const others = (Array.isArray(members) ? members : []).filter((m) => m && m !== candidate);
  const hard = hardRules(candidate, others.filter((m) => ctx.exists(m)), ctx);
  if (hard) return { verdict: 'refuse', reason: hard.reason, rule: hard.rule, warnings: [] };
  const all = [candidate, ...others];
  const { team: protectedTeam, kept, inGroup } = groupOf(ctx);
  const warnings = [];
  for (const p of all) {
    if (!protectedTeam(p) && !kept(p)) continue;
    const readers = all.filter((q) => q !== p && !inGroup(p, q));
    if (!readers.length) continue;
    if (p !== candidate && !readers.includes(candidate)) continue;   // only what this addition changes
    warnings.push(`${p}'s notes on this board can be read by ${joinNames(readers)}.`);
  }
  return { verdict: 'ok', reason: '', warnings };
}

// Builds a ctx from injected lookups; any lookup left out answers the careful way (an unknown agent does not exist, nothing is allowed).
function defaultCtx(fns = {}) {
  const f = (name, dflt) => (typeof fns[name] === 'function' ? fns[name] : () => dflt);
  return {
    consultAllowed: f('consultAllowed', false), sameTeam: f('sameTeam', false), reportingLine: f('reportingLine', false),
    protectedTeamOf: f('protectedTeamOf', null), keptOnBox: f('keptOnBox', false), isolated: f('isolated', true),
    ownerOf: f('ownerOf', null), exists: f('exists', false), linkedOrTemporary: f('linkedOrTemporary', true),
  };
}

module.exports = {
  createBoards, writeAtomicText, memberCheck, ownerCreateCheck, defaultCtx, defaultWhoIs,
  LIVE_CAP, SECRET_REFUSAL, BODY_MAX_BYTES, TITLE_MAX, NAME_MAX, PURPOSE_MAX, REFS_MAX,
};
