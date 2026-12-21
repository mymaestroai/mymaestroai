'use strict';
// Team boards: shared notes for a group of agents (contract: share/common/leads/anvil/team-boards/design.md).
//   <dir>/boards.json        { version:1, boards:[...] }, written whole (temp file + rename) under an in-process lock
//   <dir>/notes/<id>.jsonl   one note per line; over 500 live notes the oldest move to <id>.archive.jsonl
//   <dir>/reads.json         { [agent]: { [boardId]: lastSeenSeq } }
//   <dir>/log.jsonl          audit: create / post / member add / member remove / archive / delete / refused post (never the refused text)
// Everything is injectable (dir, now, newId), so tests use a temp folder and a fake clock. This module never requires sdk-chat:
// the lookups memberCheck / ownerCreateCheck need arrive as the `ctx` argument (part B passes them in).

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

function defaultDir() {
  try { return path.join(require('./hub-home').HUB_HOME, 'data', 'team-boards'); } catch { return path.join(process.cwd(), 'data', 'team-boards'); }
}

function createBoards(opts = {}) {
  const dir = opts.dir || defaultDir();
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const newId = typeof opts.newId === 'function' ? opts.newId : () => 'tb-' + crypto.randomBytes(4).toString('hex');
  const notesDir = path.join(dir, 'notes');
  const boardsFile = path.join(dir, 'boards.json');
  const readsFile = path.join(dir, 'reads.json');
  const logFile = path.join(dir, 'log.jsonl');

  // ── in-process lock (every change runs whole, one after the other; re-entry from inside a change just runs) ──
  let depth = 0;
  function locked(fn) {
    if (depth > 0) return fn();
    depth++;
    try { return fn(); } finally { depth--; }
  }

  // ── files ──
  function ensureDirs() { fs.mkdirSync(notesDir, { recursive: true }); }
  function writeWhole(file, obj) {
    ensureDirs();
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
    fs.renameSync(tmp, file);
  }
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
      try { out.push(JSON.parse(line)); } catch { /* a torn line is skipped */ }
    }
    return out;
  }
  function audit(event, fields) {
    try {
      ensureDirs();
      fs.appendFileSync(logFile, JSON.stringify({ at: now(), event, ...fields }) + '\n');
    } catch { /* the audit line is best effort; the change itself stands */ }
  }

  const find = (j, id) => (isId(id) ? j.boards.find((b) => b.id === id) : null);
  const isMember = (b, who) => who === OWNER || b.members.includes(who);
  const pub = (b) => ({ id: b.id, name: b.name, purpose: b.purpose, members: b.members.slice(), createdBy: b.createdBy, owner: b.owner === undefined ? null : b.owner,
    createdAt: b.createdAt, archivedAt: b.archivedAt || null, seq: b.seq });
  const fail = (reason, text) => ({ ok: false, reason, text });
  const NO_BOARD = 'That board does not exist.';

  function cleanNames(list) {
    const out = [];
    for (const n of Array.isArray(list) ? list : []) {
      const s = plain(n);
      if (s && s.length <= 100 && !out.includes(s)) out.push(s);
    }
    return out;
  }

  // ── reads ──
  function unreadCount(b, agent, reads) {
    const seen = Number(((reads[agent] || {})[b.id]) || 0);
    if (b.seq <= seen) return 0;
    return readLines(notesFile(b.id)).filter((n) => n.seq > seen && n.author !== agent).length;
  }

  function listFor(agent) {
    const j = loadBoards();
    const reads = loadReads();
    return j.boards.filter((b) => !b.archivedAt && b.members.includes(agent))
      .map((b) => ({ id: b.id, name: b.name, purpose: b.purpose, members: b.members.slice(), unread: unreadCount(b, agent, reads) }));
  }

  function listAll() {
    const j = loadBoards();
    return j.boards.map((b) => {
      const notes = readLines(notesFile(b.id));
      const last = notes.length ? notes[notes.length - 1] : null;
      return { ...pub(b), noteCount: notes.length, lastNoteAt: last ? last.at : null, archived: !!b.archivedAt };
    });
  }

  function read(boardId, o = {}) {
    const j = loadBoards();
    const b = find(j, boardId);
    if (!b) return { board: null, notes: [], ok: false, text: NO_BOARD };
    const reader = o.reader === undefined || o.reader === null ? null : String(o.reader);
    if (reader && !isMember(b, reader)) return { board: null, notes: [], ok: false, text: NO_BOARD };
    const lim = Math.max(1, Math.min(READ_MAX, Math.floor(Number(o.limit)) || READ_DEFAULT));
    const all = readLines(notesFile(b.id));
    const hasSince = o.since !== undefined && o.since !== null && o.since !== '' && Number.isFinite(Number(o.since));
    const notes = hasSince ? all.filter((n) => n.seq > Number(o.since)).slice(0, lim) : all.slice(-lim);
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

  function unreadLines(agent) {
    const lines = [];
    for (const b of listFor(agent)) {
      if (b.unread > 0) lines.push(`Team board "${b.name}": ${noun(b.unread)}. Use board_read to see ${b.unread === 1 ? 'it' : 'them'}.`);
      if (lines.length >= UNREAD_LINES_MAX) break;
    }
    return lines;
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
      const note = { seq: b.seq + 1, at: now(), author, title: v.title, body: v.body, refs: v.refs };
      ensureDirs();
      fs.appendFileSync(notesFile(b.id), JSON.stringify(note) + '\n');
      b.seq = note.seq;
      saveBoards(j);
      trim(b.id);
      audit('post', { board: b.id, by: author, seq: note.seq });
      return { ok: true, note };
    });
  }

  // More than LIVE_CAP live notes: the oldest move to the archive file.
  function trim(id) {
    const all = readLines(notesFile(id));
    if (all.length <= LIVE_CAP) return;
    const cut = all.length - LIVE_CAP;
    fs.appendFileSync(archiveFile(id), all.slice(0, cut).map((x) => JSON.stringify(x)).join('\n') + '\n');
    const tmp = `${notesFile(id)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, all.slice(cut).map((x) => JSON.stringify(x)).join('\n') + '\n');
    fs.renameSync(tmp, notesFile(id));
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
      const members = cleanNames(o.members).filter((m) => m !== OWNER);
      if (createdBy !== OWNER && !members.includes(createdBy)) members.unshift(createdBy);
      const j = loadBoards();
      if (j.boards.some((b) => !b.archivedAt && b.owner === owner && b.name.toLowerCase() === name.toLowerCase())) return fail('duplicate', `A board named "${name}" already exists.`);
      let id = newId();
      while (j.boards.some((b) => b.id === id)) id = newId();
      const board = { id, name, purpose, members, createdBy, owner, createdAt: now(), archivedAt: null, seq: 0 };
      j.boards.push(board);
      saveBoards(j);
      audit('create', { board: id, by: createdBy, name, members });
      return { ok: true, board: pub(board) };
    });
  }

  function addMembers(boardId, names, o = {}) {
    return locked(() => {
      const j = loadBoards();
      const b = find(j, boardId);
      if (!b) return fail('no_board', NO_BOARD);
      const by = plain(o.by);
      if (!by || !isMember(b, by)) return fail('not_member', 'Only a member of the board (or the owner) can add members.');
      if (b.archivedAt) return fail('archived', 'This board is archived.');
      const added = cleanNames(names).filter((n) => n !== OWNER && !b.members.includes(n));
      if (!added.length) return { ok: true, added: [] };
      b.members.push(...added);
      saveBoards(j);
      for (const a of added) audit('member_add', { board: b.id, by, member: a });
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
      if (!b.members.includes(who)) return fail('not_member', `${who} is not a member of this board.`);
      if (who !== by && by !== OWNER && by !== b.createdBy) return fail('not_allowed', 'Only the agent that created the board (or the owner) can remove someone else.');
      b.members = b.members.filter((m) => m !== who);
      saveBoards(j);
      const reads = loadReads();
      if (reads[who] && reads[who][b.id] !== undefined) { delete reads[who][b.id]; saveReads(reads); }
      audit('member_remove', { board: b.id, by, member: who });
      return { ok: true };
    });
  }

  function mayEnd(b, by) { return by === OWNER || by === b.createdBy; }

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

  return { listFor, listAll, read, post, create, addMembers, removeMember, archive, remove, unreadLines, dir };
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

function memberCheck(creator, candidate, ctx) {
  const hard = hardRules(candidate, creator ? [creator] : [], ctx);
  if (hard) return hard;
  const team = ctx.protectedTeamOf(candidate) || null;
  const kept = !!ctx.keptOnBox(candidate);
  if (team || kept) {
    const creatorTeam = ctx.protectedTeamOf(creator) || null;
    const same = team ? creatorTeam === team : (!!creatorTeam || !!ctx.keptOnBox(creator));
    if (!same) {
      return { verdict: 'card', rule: 4, recommend: 'no', reason: team
        ? `${candidate} is in the ${team} team, whose work is kept apart, and ${creator} is not in that team. Notes on the board could carry that work to agents outside it.`
        : `${candidate} is kept on this computer only, and ${creator} is not. Notes on the board could carry its work to agents that are not kept there.` };
    }
  }
  if (!ctx.consultAllowed(creator, candidate)) {
    return { verdict: 'card', rule: 5, recommend: 'no', reason: `${creator} is not allowed to consult ${candidate}, so the two do not normally talk to each other.` };
  }
  if (!ctx.sameTeam(creator, candidate) && !ctx.reportingLine(creator, candidate)) {
    return { verdict: 'card', rule: 6, recommend: ctx.consultAllowed(creator, candidate) ? 'yes' : 'no', reason: `${candidate} is not on ${creator}'s team and does not report to or from ${creator}.` };
  }
  return { verdict: 'ok', rule: 7, reason: '' };
}

function joinNames(list) {
  if (list.length <= 1) return list.join('');
  return list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1];
}

// For boards the owner creates or edits: only rules 1-3 refuse; protected-team crossings come back as warnings the page shows before saving.
function ownerCreateCheck(candidate, members, ctx) {
  const others = (Array.isArray(members) ? members : []).filter((m) => m && m !== candidate);
  const hard = hardRules(candidate, others.filter((m) => ctx.exists(m)), ctx);
  if (hard) return { verdict: 'refuse', reason: hard.reason, rule: hard.rule, warnings: [] };
  const all = [candidate, ...others];
  const protectedTeam = (a) => ctx.protectedTeamOf(a) || null;
  const kept = (a) => !!ctx.keptOnBox(a);
  const inGroup = (p, q) => { const t = protectedTeam(p); return t ? protectedTeam(q) === t : (kept(q) || !!protectedTeam(q)); };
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
  createBoards, memberCheck, ownerCreateCheck, defaultCtx,
  LIVE_CAP, SECRET_REFUSAL, BODY_MAX_BYTES, TITLE_MAX, NAME_MAX, PURPOSE_MAX, REFS_MAX,
};
