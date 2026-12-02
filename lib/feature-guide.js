'use strict';
// The feature guide: one source (templates/features.json) that says what your Maestro can do, in plain words.
// It feeds the lead's brief (a short index), the feature_guide tool (the full entry), and docs/FEATURES.md (generated).
//
//   load({ file })                    read + validate, cached by the file's mtime -> { version, features }
//   indexText(features, { noIds })    one line per feature, at most INDEX_MAX characters (summaries are cut, a feature never dropped)
//   entryText(feature, { records })   the whole entry as plain text
//   search(features, query)           best first, at most 8
//   toMarkdown(features)              the text of docs/FEATURES.md
//   createStore({ dataDir, ... })     data/feature-guide.json: what was seen, told and mentioned (atomic writes)
//   newSince(features, state)         features the owner has not been told about yet
//   briefLines(opts)                  the lead's brief block as lines; [] on any problem (never throws)
//
// Nothing here throws to a caller that only asks (the brief, the tool): a read error gives [] or a plain error text.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DEFAULT_FILE = path.join(ROOT, 'templates', 'features.json');
const INDEX_MAX = 6000;
const SEARCH_MAX = 8;
const ID_RE = /^[a-z][a-z0-9-]{1,40}$/;
const OPT_RE = /^OPT-\d{4,}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WHERE = ['desktop', 'phone', 'simple'];
const DEFAULT_VALUES = ['on', 'off', 'always'];
const TEXT_FIELDS = ['name', 'summary', 'what', 'when', 'cost', 'ask'];
const LIST_FIELDS = ['settings', 'screens', 'tools', 'pages', 'modules'];
const NAME_MAX = 40;
const SUMMARY_MAX = 90;
const NO_SUFFIX = ' (owner said no)';

// ---- load + validate ----

/** Every problem with one entry's wording and shape, as short sentences. */
function problemsOf(f, at) {
  const bad = [];
  const p = (m) => bad.push(`${at}: ${m}`);
  if (!f || typeof f !== 'object' || Array.isArray(f)) { p('is not an object'); return bad; }
  if (typeof f.id !== 'string' || !ID_RE.test(f.id)) p(`id "${f.id}" must be kebab-case (a-z, 0-9, hyphens; 2 to 41 characters; starts with a letter)`);
  for (const k of TEXT_FIELDS) {
    if (typeof f[k] !== 'string' || !f[k].trim()) { p(`${k} is missing`); continue; }
    const v = f[k];
    if (/\bhub\b/i.test(v)) p(`${k} says "hub"; say "your Maestro"`);
    if (/\bnote:/i.test(v)) p(`${k} has a "Note:" aside`);
    if (/^\s*>/m.test(v)) p(`${k} has a line starting with ">"`);
  }
  if (typeof f.name === 'string') {
    if (f.name.length > NAME_MAX) p(`name is longer than ${NAME_MAX} characters`);
    if (/[\r\n]/.test(f.name)) p('name must be one line');
  }
  if (typeof f.summary === 'string') {
    if (f.summary.length > SUMMARY_MAX) p(`summary is longer than ${SUMMARY_MAX} characters`);
    if (/[\r\n]/.test(f.summary)) p('summary must be one line');
    if (/\.\s*$/.test(f.summary)) p('summary must not end with a period');
  }
  if (f.defaultsText !== undefined) {
    if (typeof f.defaultsText !== 'string' || !f.defaultsText.trim()) p('defaultsText must be a sentence or two');
    else {
      const v = f.defaultsText;
      if (v.length > 240) p('defaultsText is longer than 240 characters');
      if (/[\r\n]/.test(v)) p('defaultsText must be one or two lines');
      if (/\bhub\b/i.test(v)) p('defaultsText says "hub"; say "your Maestro"');
      if (/\bnote:/i.test(v)) p('defaultsText has a "Note:" aside');
      if (/^\s*>/.test(v)) p('defaultsText starts with ">"');
    }
  }
  const d = f.defaults;
  if (!d || typeof d !== 'object') p('defaults is missing');
  else for (const k of ['new', 'existing']) if (!DEFAULT_VALUES.includes(d[k])) p(`defaults.${k} must be one of ${DEFAULT_VALUES.join(', ')}`);
  if (!Array.isArray(f.where)) p('where must be a list');
  else for (const w of f.where) if (!WHERE.includes(w)) p(`unknown where value "${w}" (use ${WHERE.join(', ')})`);
  // screens is optional in the file: a missing list is an empty one (the same way settings reads on every entry).
  if (f.screens === undefined) f.screens = [];
  for (const k of LIST_FIELDS) {
    if (!Array.isArray(f[k]) || f[k].some((x) => typeof x !== 'string' || !x)) p(`${k} must be a list of names (may be empty)`);
  }
  for (const k of ['settings', 'screens']) if (Array.isArray(f[k])) for (const s of f[k]) if (typeof s === 'string' && !OPT_RE.test(s)) p(`${k} entry "${s}" is not an OPT id`);
  if (typeof f.added !== 'string' || !DATE_RE.test(f.added)) p('added must be a date (YYYY-MM-DD)');
  if (typeof f.announce !== 'boolean') p('announce must be true or false');
  return bad;
}

/** Validate a parsed file. Throws one Error listing every problem. */
function validate(data) {
  const bad = [];
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('features file: not an object');
  if (data.version !== 1) bad.push(`version must be 1 (found ${JSON.stringify(data.version)})`);
  if (!Array.isArray(data.features)) bad.push('features must be a list');
  else {
    const seen = new Set();
    data.features.forEach((f, i) => {
      const at = `feature ${i + 1}${f && typeof f.id === 'string' ? ` (${f.id})` : ''}`;
      bad.push(...problemsOf(f, at));
      if (f && typeof f.id === 'string') { if (seen.has(f.id)) bad.push(`${at}: id "${f.id}" is used twice`); seen.add(f.id); }
    });
  }
  if (bad.length) throw new Error(`features file: ${bad.join('; ')}`);
  return { version: data.version, features: data.features };
}

const cache = new Map();   // file -> { mtimeMs, size, value }
/** Read + validate the features file (default templates/features.json). Cached by mtime. Throws on a bad file. */
function load({ file = DEFAULT_FILE } = {}) {
  const st = fs.statSync(file);
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value;
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`features file: ${e.message}`); }
  const value = validate(data);
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
  return value;
}

// ---- text ----

const cut = (s, n) => (s.length <= n ? s : n <= 1 ? s.slice(0, Math.max(0, n)) : `${s.slice(0, n - 1).trimEnd()}…`);

/** One line per feature: "- <name> (<id>): <summary>", in all at most INDEX_MAX characters. Over budget, the summaries are
 *  cut evenly; a feature is never dropped. opts.noIds: ids that get " (owner said no)" after the summary. */
function indexText(features, { noIds = [], max = INDEX_MAX } = {}) {
  const list = Array.isArray(features) ? features : [];
  const no = new Set(noIds || []);
  const head = (f) => `- ${f.name} (${f.id}): `;
  const tail = (f) => (no.has(f.id) ? NO_SUFFIX : '');
  const build = (limit) => list.map((f) => head(f) + cut(f.summary, limit) + tail(f)).join('\n');
  let out = build(Infinity);
  if (out.length <= max) return out;
  const fixed = list.reduce((n, f) => n + head(f).length + tail(f).length, 0) + Math.max(0, list.length - 1);
  let limit = Math.max(0, Math.floor((max - fixed) / Math.max(1, list.length)));
  out = build(limit);
  while (out.length > max && limit > 0) { limit -= 1; out = build(limit); }   // the cut adds an ellipsis; trim until it fits
  return out;
}

const DEFAULT_WORDS = { on: 'on', off: 'off until you switch it on', always: 'always on' };
const defaultText = (f) => `On a new install: ${DEFAULT_WORDS[f.defaults.new]}. On an install that already existed: ${DEFAULT_WORDS[f.defaults.existing]}.`;
/** The entry's default line: the entry's own words (defaultsText) when it has them, else the on/off words from its defaults. */
const defaultLine = (f) => (f.defaultsText ? f.defaultsText : defaultText(f));
const WHERE_WORDS = { desktop: 'the desktop screens', phone: 'the phone', simple: 'the simple view' };

/**
 * Whether the lead can switch a settings record with change_setting.
 * Mirrors classOf in lib/settings-tool.js for an admin (person.isAdmin = true, no agent); keep the two in step.
 * Pure: the settings-apply module is passed in, so this file never requires it at load.
 */
function switchable(record, settingsApply) {
  const r = record;
  if (!r || typeof r !== 'object' || r.mergedInto) return false;
  const t = settingsApply.target(r);
  if (t.kind === 'action') return true;   // Stop all agents / Resume: an admin may (classOf: 'once')
  if (r.kind !== 'setting') return false;
  if (t.kind === 'device' || t.kind === 'screen') return false;
  if (r.leadAgentAccess === true) { if (r.lead !== 'confirm' || t.kind !== 'agent') return false; }
  if (r.danger === 'dangerous' || r.lead === 'screen' || r.lead === 'none') return false;
  let secret = false;
  try {
    const c = settingsApply.check({ record: r, value: null, agent: undefined, user: undefined, isAdmin: true });
    secret = !!(c && c.ok === false && c.error === 'secret');
  } catch { /* a throw is not the 'secret' answer: not counted as secret */ }
  return !secret;
}

function recordNames(records) {
  const map = new Map();
  const list = Array.isArray(records) ? records : records && Array.isArray(records.records) ? records.records : records instanceof Map ? [...records.values()] : records && typeof records === 'object' ? Object.values(records) : [];
  for (const r of list) if (r && typeof r.id === 'string' && typeof r.name === 'string') map.set(r.id, r.name);
  return map;
}

/** The whole entry as plain text. records: the settings records (array, { records }, or id -> record), to name the OPT ids. */
function entryText(f, { records = null } = {}) {
  const names = recordNames(records);
  const lines = [
    `${f.name} (${f.id})`,
    `What it does: ${f.what}`,
    `When it helps: ${f.when}`,
    `Cost or risk: ${f.cost}`,
    `Default: ${defaultLine(f)}`,
    `Where: ${f.where.length ? f.where.map((w) => WHERE_WORDS[w] || w).join(', ') : 'nowhere on its own'}`,
    `Ask: ${f.ask}`,
  ];
  if (f.settings.length) lines.push(`Settings (change_setting): ${f.settings.map((id) => (names.get(id) ? `${id} ${names.get(id)}` : id)).join('; ')}`);
  const screens = Array.isArray(f.screens) ? f.screens : [];
  if (screens.length) lines.push(`On its screen only (change_setting can't switch these): ${screens.map((id) => (names.get(id) ? `${id} ${names.get(id)}` : id)).join('; ')}`);
  if (f.tools.length) lines.push(`Tools it uses: ${f.tools.join(', ')}`);
  if (f.pages.length) lines.push(`Pages: ${f.pages.join(', ')}`);
  if (f.modules.length) lines.push(`Add-ons: ${f.modules.join(', ')}`);
  return lines.join('\n');
}

/** Case-insensitive match over id, name, summary, what, when; best first; at most 8. */
function search(features, query) {
  const words = String(query == null ? '' : query).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length) return [];
  const scored = [];
  (Array.isArray(features) ? features : []).forEach((f, order) => {
    let score = 0;
    for (const w of words) {
      const id = f.id.toLowerCase(); const name = f.name.toLowerCase();
      if (id === w) score += 100; else if (id.includes(w)) score += 50;
      if (name.includes(w)) score += 40;
      if (f.summary.toLowerCase().includes(w)) score += 20;
      if (f.what.toLowerCase().includes(w)) score += 10;
      if (f.when.toLowerCase().includes(w)) score += 5;
    }
    if (score > 0) scored.push({ f, score, order });
  });
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  return scored.slice(0, SEARCH_MAX).map((x) => x.f);
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9 -]/g, '').trim().replace(/ /g, '-');

/** The text of docs/FEATURES.md: title, one-line intro, contents, then one section per feature in file order. */
function toMarkdown(features) {
  const list = Array.isArray(features) ? features : [];
  const out = [
    '# What your Maestro can do',
    '',
    'Each feature in plain words; your Maestro answers from the same list when you ask. This file is generated from `templates/features.json` (run `node scripts/build-feature-guide.js`), so do not edit it by hand.',
    '',
    '## Contents',
    '',
    ...list.map((f) => `- [${f.name}](#${slug(f.name)})`),
  ];
  for (const f of list) {
    out.push('', `## ${f.name}`, '', `*${f.summary}.*`, '',
      `- **What it does:** ${f.what}`,
      `- **When it helps:** ${f.when}`,
      `- **Cost or risk:** ${f.cost}`,
      `- **Default:** ${defaultLine(f)}`,
      `- **Where:** ${f.where.length ? f.where.map((w) => WHERE_WORDS[w] || w).join(', ') : 'nowhere on its own'}`,
      `- **Ask:** ${f.ask}`);
    if (f.settings.length) out.push(`- **Settings:** ${f.settings.join(', ')}`);
    if (Array.isArray(f.screens) && f.screens.length) out.push(`- **On its screen:** ${f.screens.join(', ')}`);
    if (f.tools.length) out.push(`- **Tools:** ${f.tools.join(', ')}`);
    if (f.pages.length) out.push(`- **Pages:** ${f.pages.join(', ')}`);
    if (f.modules.length) out.push(`- **Add-ons:** ${f.modules.join(', ')}`);
    out.push(`- **Added:** ${f.added}`);
  }
  return `${out.join('\n')}\n`;
}

// ---- the store: what the owner has seen, been told and said ----

function emptyState() { return { seen: [], told: {}, mentioned: {} }; }

function cleanState(raw) {
  const s = emptyState();
  if (!raw || typeof raw !== 'object') return s;
  if (Array.isArray(raw.seen)) s.seen = raw.seen.filter((x) => typeof x === 'string');
  // Only the objects' own keys (hasOwnProperty): an id like 'constructor' is never counted as told or mentioned.
  if (raw.told && typeof raw.told === 'object' && !Array.isArray(raw.told)) {
    s.told = Object.create(null);
    for (const k of Object.keys(raw.told)) if (Object.prototype.hasOwnProperty.call(raw.told, k) && typeof raw.told[k] === 'string') s.told[k] = raw.told[k];
  }
  if (raw.mentioned && typeof raw.mentioned === 'object' && !Array.isArray(raw.mentioned)) {
    s.mentioned = Object.create(null);
    for (const k of Object.keys(raw.mentioned)) {
      if (!Object.prototype.hasOwnProperty.call(raw.mentioned, k)) continue;
      const v = raw.mentioned[k];
      if (v && typeof v === 'object') s.mentioned[k] = { at: typeof v.at === 'string' ? v.at : '', answer: ['no', 'yes'].includes(v.answer) ? v.answer : '' };
    }
  }
  return s;
}

function createStore({
  dataDir = path.join(ROOT, 'data'),
  features = () => load().features,
  now = () => new Date(),
} = {}) {
  const file = path.join(dataDir, 'feature-guide.json');
  const stamp = () => { const t = now(); return (t instanceof Date ? t : new Date(t)).toISOString(); };

  function write(s) {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) { try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ } throw e; }
  }

  /** The state. First run (no file): an install with agents already (data/agents.json) has every feature seen except the
   *  announce ones; a new install (no agents.json) has all of them seen. A file that is not readable JSON or of the wrong
   *  shape (seen not a list, told or mentioned not an object) is moved aside to `<file>.corrupt-<n>` and the same seeding
   *  runs. Returns null only when it can't be read and the seed can't be written. */
  function state() {
    try {
      let raw;
      try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; raw = null; }
      if (raw !== null) {
        let parsed;
        try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
        const bad = parsed === undefined || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)
          || (parsed.seen !== undefined && !Array.isArray(parsed.seen))
          || (parsed.told !== undefined && (parsed.told === null || typeof parsed.told !== 'object' || Array.isArray(parsed.told)))
          || (parsed.mentioned !== undefined && (parsed.mentioned === null || typeof parsed.mentioned !== 'object' || Array.isArray(parsed.mentioned)));
        if (!bad) return cleanState(parsed);
        try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`); } catch { /* best effort: the old file stays */ }
      }
      const all = features();
      const existing = fs.existsSync(path.join(dataDir, 'agents.json'));
      const s = emptyState();
      s.seen = all.filter((f) => !existing || f.announce !== true).map((f) => f.id);
      write(s);
      return s;
    } catch { return null; }
  }

  /** The state of a brand-new install: every current feature id in seen, told and mentioned empty. Writes only when the
   *  state file does not exist yet (never overwrites). True when it wrote. */
  function seedNew() {
    try {
      if (fs.existsSync(file)) return false;
      const s = emptyState();
      s.seen = features().map((f) => f.id);
      write(s);
      return true;
    } catch { return false; }
  }

  function update(fn) {
    const s = state();
    if (!s) return { ok: false, error: "Couldn't read the feature guide's notes." };
    try { fn(s); write(s); return { ok: true, state: s }; } catch { return { ok: false, error: "Couldn't save the feature guide's notes." }; }
  }

  function markTold(ids) {
    const list = Array.isArray(ids) ? ids.filter((x) => typeof x === 'string') : [];
    return update((s) => { const at = stamp(); for (const id of list) s.told[id] = at; });
  }
  function markMentioned(id, answer) {
    const a = answer === 'no' || answer === 'yes' ? answer : '';
    return update((s) => { s.mentioned[String(id)] = { at: stamp(), answer: a }; });
  }
  return { state, markTold, markMentioned, seedNew, file };
}

/** Features the owner has not seen and not been told about: the entries an update added since the install's first run (that
 *  first run marks every entry of the day seen, except the announce:true ones), each told once (markTold). */
function newSince(features, state) {
  const s = cleanState(state);
  const seen = new Set(s.seen);
  // hasOwnProperty, not `in`: an id like 'constructor' must not count as told through the prototype chain.
  return (Array.isArray(features) ? features : []).filter((f) => !seen.has(f.id) && !Object.prototype.hasOwnProperty.call(s.told, f.id));
}

// ---- the lead's brief ----

const BRIEF_HEAD = 'Features you can offer (feature_guide tool: get <id> for the full entry, search <words>; the readable list is docs/FEATURES.md). When the owner asks what you can do, or about a feature, answer from the guide in plain words and offer to switch it on (change_setting with the entry\'s settings, when it has any). When a request of the owner\'s fits a feature that is off, mention it once in one line; if they say no, call feature_guide mention <id> no and never offer it again.';

/** The brief block as lines (head, index lines, optionally the New since line). [] on any problem. */
function briefLines({ file = DEFAULT_FILE, store = null, dataDir } = {}) {
  try {
    const { features } = load({ file });
    if (!features.length) return [];
    const st = (store || createStore({ ...(dataDir ? { dataDir } : {}), features: () => features })).state();
    if (!st) return [];
    const noIds = Object.entries(st.mentioned).filter(([, v]) => v && v.answer === 'no').map(([id]) => id);
    const lines = [BRIEF_HEAD, ...indexText(features, { noIds }).split('\n')];
    const fresh = newSince(features, st);
    if (fresh.length) lines.push(`New since the last update: ${fresh.map((f) => f.name).join(', ')}. Tell the owner once, in plain words, at the start of your next reply to them, then call feature_guide told.`);
    return lines;
  } catch { return []; }
}

let singleton = null;
function getStore() { if (!singleton) singleton = createStore(); return singleton; }

module.exports = {
  load, validate, indexText, entryText, search, toMarkdown, createStore, getStore, newSince, briefLines, recordNames, switchable,
  INDEX_MAX, SEARCH_MAX, DEFAULT_FILE, BRIEF_HEAD, NO_SUFFIX, WHERE, DEFAULT_VALUES,
};
