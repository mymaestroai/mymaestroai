'use strict';
// Tools load on demand (lib/lazy-tools, Part 1 of the lazy-tools spec): one switch (settings.lazyTools) governs it, and this
// module is the whole policy: which tool names stay up front, which are held back and in what group they are listed, the plan
// of one turn, the load tool the model calls, and what that call resolves to. Pure: no I/O, no require of anything.
// The wiring (lib/sdk-chat.js, lib/prompt-slim.js, lib/provider-tools.js) is Part 2; nothing here knows about turns.
//
// A switch OFF means every tool up front on every path, exactly as with no lazy loading at all: with lazy off the caller sends
// everything and adds no load tool. With lazy on the caller sends plan().visible plus loadToolDef(plan().groups).

// ── Names ───────────────────────────────────────────────────────────────────

// A leading `mcp__<server>__` prefix; the server part holds no `__` (it is the part before the FIRST `__` after `mcp`).
const MCP_RE = /^mcp__([^_]+(?:_[^_]+)*?)__/;

/** A tool name without a leading `mcp__<server>__` prefix. */
function bare(name) {
  const s = String(name == null ? '' : name);
  return s.replace(MCP_RE, '');
}

/** The tools every agent keeps, whatever the turn: the hub's own hands, memory and the ways to reach other agents. */
const CORE = new Set([
  'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'WebSearch', 'WebFetch',
  'recall', 'recall_context', 'read_memory', 'append_memory', 'record_write',
  'consult_agent', 'hand_off', 'ask_user', 'run_job',
  // Small, and the private memory tools beside it look close enough that a model writing a note for all agents picks them and never loads this one.
  'write_shared_memory',
]);

/** The tools the hub offers only on the kind of turn that needs them (a hub notice, a live call, a settings change): never held back. */
const TURN_TOOLS = new Set([
  'for_owner', 'ask_back', 'voice_interrupt_reminder', 'change_setting', 'request_additional_rounds',
  // a person's own lead agent: offered only in the turn that needs them (lib/personal-lead-tools)
  'my_agents', 'my_agent_files', 'create_my_agent', 'change_my_agent', 'delete_my_agent', 'my_team',
]);

/** Prefixes offered only to the wallet agent (wallet_, and hl_ for its exchange account) / an agent with a mailbox: never held back. */
const ALWAYS_PREFIX = ['wallet_', 'hl_', 'mail_'];

/** The load tool. It is never in the plan output and never part of CORE. */
const LOAD_TOOL = 'request_tools';

/** A tool is core when it is CORE, a TURN_TOOL, the load tool or an ALWAYS_PREFIX name. */
function isCore(name) {
  const b = bare(name);
  if (CORE.has(b) || TURN_TOOLS.has(b) || b === LOAD_TOOL) return true;
  return ALWAYS_PREFIX.some((p) => b.startsWith(p));
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Which of `names` the text names. A name with an underscore counts when it stands alone (no letter, digit or _ on either side;
 * an mcp__x__ prefix before it is fine). A name without an underscore (Read, recall, project, followups) is also an ordinary
 * word, so it counts only inside backticks (`project`). Not a string -> [].
 */
function namedIn(text, names) {
  if (typeof text !== 'string' || !text) return [];
  const hits = [];
  for (const raw of names || []) {
    const name = bare(raw);
    if (!name) continue;
    if (name.includes('_')) {
      // Stands alone: no letter, digit or _ on either side. A leading mcp__<server>__ prefix is allowed before it: the `_`
      // before the name is part of that prefix, not a word around it (the lookbehind keeps a plain word boundary otherwise).
      const re = new RegExp('(?:^|(?<![A-Za-z0-9_])|(?<=__))' + escapeRe(name) + '(?![A-Za-z0-9_])');
      if (re.test(text)) hits.push(name);
    } else if (text.includes('`' + name + '`')) {
      hits.push(name);
    }
  }
  return hits;
}

// A tool that brings its near twin along: with only the first one listed, a model takes it for the job of the second.
const BRINGS = { create_task: ['schedule_task'] };

/**
 * The bare names to send at once: everything core, plus every name the texts name, plus recent, plus extra; only names that
 * are in `names` (offered on this turn, nothing else).
 */
function upFront({ names, texts = [], recent = [], extra = [] } = {}) {
  const offered = new Set((names || []).map(bare));
  const keep = new Set();
  for (const n of offered) if (isCore(n)) keep.add(n);
  const add = (list) => { for (const raw of list || []) { const b = bare(raw); if (offered.has(b)) keep.add(b); } };
  for (const t of texts || []) for (const n of namedIn(t, [...offered])) keep.add(n);
  add(recent);
  add(extra);
  // Near twins: a name already up front brings its twins along, when the twins are offered too.
  for (const n of [...keep]) {
    for (const t of Object.hasOwn(BRINGS, n) ? BRINGS[n] : []) if (offered.has(t)) keep.add(t);
  }
  return keep;
}

// ── Groups ──────────────────────────────────────────────────────────────────
// Ordered; first match wins. The skill categories carry the ids, about texts and regexes of TOOL_CATEGORIES in lib/sdk-chat.js
// and the wording lib/provider-tools.js request_tools has today (copied, not required).

const GROUPS = [
  { id: 'memory', about: 'more memory: session notes, shared memory, the list of your Records, context compression',
    test: (name) => /^(read_session_notes|write_session_notes|write_memory|read_shared_memory|write_shared_memory|search_shared_memory|record_list|compress_context)$/.test(name) },
  { id: 'agents', about: 'other agents and temporary workers: list them, start several at once, ask for a new one',
    test: (name) => /^(list_agents|spawn_workers|create_agent|request_agent|rename_me|team_usage|followups)$/.test(name) },
  { id: 'hand_offs', about: 'your hand-offs and projects: list, add a note, cancel, say how a project stands',
    test: (name) => (/^hand_off_/.test(name) || name === 'project') },
  { id: 'jobs', about: 'background jobs: status, stop, list',
    test: (name) => /^(job_status|job_cancel|list_jobs)$/.test(name) },
  { id: 'schedule', about: 'reminders and work for later or on a repeating schedule',
    test: (name) => /^(schedule_task|list_scheduled_tasks|cancel_scheduled_task|create_task|list_tasks|cancel_task)$/.test(name) },
  { id: 'research', about: 'deep research with sources (offer it before answering a research question)',
    test: (name) => name === 'deep_research' },
  { id: 'pictures', about: 'make or edit a picture',
    test: (name) => name === 'generate_image' },
  { id: 'figures', about: 'verified figures: look up or record a limit, rate or threshold',
    test: (name) => /^figure_/.test(name) },
  { id: 'boards', about: 'team boards: shared notes for a project',
    test: (name) => /^board_/.test(name) },
  { id: 'channels', about: 'message channels such as Telegram',
    test: (name) => /^comms_/.test(name) },
  { id: 'browser', about: 'a sealed web browser',
    test: (name) => /^browser_/.test(name) },
  { id: 'setup', about: 'set up this Maestro: settings, connectors, models, teams, disk space, restart',
    test: (name) => /^(RestartHub|connector_access|behaviour_change|model_offer|team_plan|team_set|feature_guide|approval_advice|local_model|disk_space|addon_setup|net_share)$/.test(name) },
  { id: 'tiger_team', about: 'Tiger Teams',
    test: (name) => /^(start_tiger_team|read_tiger_team_archive)$/.test(name) },
  { id: 'sounds', about: 'play a sound',
    test: (name) => /^play_/.test(name) },
  // The existing skill categories (lib/sdk-chat.js TOOL_CATEGORIES, worded as lib/provider-tools.js request_tools).
  { id: 'slack', about: 'Slack messaging, search, channels, DMs',
    test: (name) => /^slack_/.test(name) },
  { id: 'google_calendar', about: 'Calendar events, scheduling, freebusy',
    test: (name) => /^google_workspace__(list_calendar|get_calendar|search_calendar|check_freebusy|preview_create_calendar|create_calendar|preview_update_calendar|update_calendar|preview_delete_calendar|delete_calendar|preview_respond_calendar|respond_calendar)/.test(name) },
  { id: 'google_drive', about: 'Drive files, folders, sharing',
    test: (name) => /^google_workspace__(search_drive|get_drive|list_drive|create_drive|share_drive|preview_create_drive|preview_share_drive|preview_trash_drive|trash_drive|preview_create_drive_shortcut|create_drive_shortcut|get_drive_file_comments|preview_reply_to_drive|reply_to_drive|preview_resolve_drive|resolve_drive)/.test(name) },
  { id: 'google_docs', about: 'Google Docs read/create/edit',
    test: (name) => /^google_workspace__(read_google_doc|create_google_doc|edit_google_doc|preview_create_google_doc|preview_edit_google_doc|list_document_tabs|preview_add_document_tab|add_document_tab|preview_create_named_range|create_named_range|preview_import_doc|import_doc)/.test(name) },
  { id: 'google_sheets', about: 'Spreadsheet read/write/format',
    test: (name) => /^google_workspace__(read_google_sheet|create_google_sheet|write_google_sheet|format_google_sheet|preview_create_google_sheet|preview_write_google_sheet|preview_format_google_sheet)/.test(name) },
  { id: 'google_slides', about: 'Presentations',
    test: (name) => /^google_workspace__(get_presentation|list_slides|create_presentation|add_slide|update_slide_text|delete_slide|insert_text_box|append_slide_text|insert_table|write_table_cell|preview_create_presentation|preview_add_slide|preview_update_slide_text|preview_delete_slide|preview_insert_text_box|preview_append_slide_text|preview_insert_table|preview_write_table_cell)/.test(name) },
  { id: 'google_forms', about: 'Forms',
    test: (name) => /^google_workspace__(get_form|list_form|create_form|add_form|update_form|preview_create_form|preview_add_form|preview_update_form)/.test(name) },
  { id: 'google_tasks', about: 'Task lists and tasks',
    test: (name) => /^google_workspace__google_tasks/.test(name) },
  { id: 'gmail', about: 'Email search',
    test: (name) => /^google_workspace__(list_gmail|get_gmail|search_gmail)/.test(name) },
  { id: 'github', about: 'Repos, PRs, issues, code search',
    test: (name) => /^github__/.test(name) },
  { id: 'jira', about: 'Tickets, issues, sprints, boards',
    test: (name) => /^jira__/.test(name) },
  { id: 'playwright', about: 'Browser automation, web UI interaction',
    test: (name) => /^playwright__/.test(name) },
  { id: 'auth_http', about: 'Direct authenticated HTTP/GraphQL security tests with local named identities and reviewed scope',
    test: (name) => /^auth_http_/.test(name) },
  { id: 'sequential_thinking', about: 'Structured step-by-step reasoning',
    test: (name) => /^sequential_thinking__/.test(name) },
  // Security research helpers (lib/provider-tools.js BUILTIN_TOOLS). Added: without this group they would land in `other`.
  { id: 'security_research', about: 'look up CVEs, package advisories and on-chain protocol risk (DeFi Llama, NVD, OSV)',
    test: (name) => /^(defi_llama_protocol|defi_llama_tvl_history|defi_llama_hacks|defi_llama_search|query_nvd_cves|query_osv|nist_pqc_status)$/.test(name) },
  // Anything else: a group per mcp__<server> prefix when the name has one; else a group per word before the first _ when at
  // least 2 of the held-back names share it; else `other`. about for those: "other tools".
];

const OTHER_ID = 'other';
const OTHER_ABOUT = 'other tools';

/** The id of the fixed group of a bare name, or null when no fixed group matches. */
function fixedGroupOf(name) {
  const b = bare(name);
  for (const g of GROUPS) if (g.test(b)) return g.id;
  return null;
}

/** The server part of an `mcp__<server>__<tool>` name, or null. The prefix is looked for on the name as given. */
function mcpServerOf(name) {
  const m = MCP_RE.exec(String(name == null ? '' : name));
  return m ? m[1] : null;
}

/** The word before the first `_`, or null when the name has none. */
function firstWord(name) {
  const i = name.indexOf('_');
  return i > 0 ? name.slice(0, i) : null;
}

/**
 * The groups of the held-back names, as given ({ name, server }: the name and its mcp server part when it has one): the fixed
 * groups in GROUPS order, then the dynamic ones (mcp servers, shared first words, `other`) in the order the names first
 * appeared. Returns [{ id, about, names }]; the names are bare.
 */
function groupHeld(entries) {
  const byId = new Map();
  const order = [];
  const push = (id, about, name) => {
    if (!byId.has(id)) { byId.set(id, { id, about, names: [] }); order.push(id); }
    byId.get(id).names.push(name);
  };
  const rest = [];
  for (const { name, server } of entries) {
    const fixed = fixedGroupOf(name);
    if (fixed) {
      const g = GROUPS.find((x) => x.id === fixed);
      push(g.id, g.about, name);
    } else rest.push({ name, server });
  }
  // The rest, in three steps, each deciding the names it can:
  const decided = new Set();
  for (const { name, server } of rest) {                     // 1. an mcp__ prefix -> a group per server
    if (server) { push(server, OTHER_ABOUT, name); decided.add(name); }
  }
  const wordCount = new Map();                               // 2. a word before the first _ shared by >= 2 held-back names
  for (const { name } of rest) if (!decided.has(name)) { const w = firstWord(name); if (w) wordCount.set(w, (wordCount.get(w) || 0) + 1); }
  for (const { name } of rest) {
    if (decided.has(name)) continue;
    const w = firstWord(name);
    if (w && wordCount.get(w) >= 2) { push(w, OTHER_ABOUT, name); decided.add(name); }
    else { push(OTHER_ID, OTHER_ABOUT, name); decided.add(name); }   // 3. the rest: `other`
  }
  // Fixed groups in GROUPS order, then the dynamic ones in first-appearance order.
  const out = [];
  for (const g of GROUPS) if (byId.has(g.id)) out.push(byId.get(g.id));
  for (const id of order) if (!GROUPS.some((g) => g.id === id)) out.push(byId.get(id));
  return out;
}

// ── The plan of one turn ────────────────────────────────────────────────────

const MAX_NAMES_PER_LINE = 14;

function toolName(t) {
  if (!t || typeof t !== 'object') return '';
  const n = (t.function && t.function.name) || t.name;
  return typeof n === 'string' ? n : '';
}

/**
 * Plan one turn. `tools` are OpenAI-style definitions ({ function: { name, ... } } or { name }); order kept. Every tool ends in
 * exactly one of visible / held; request_tools is left out of both (the caller adds loadToolDef()). When the held tools' JSON
 * is under `minSaved` characters (default 3000) nothing is held back: visible is everything but request_tools.
 * Returns { visible, held, groups }, groups as groupHeld() builds them.
 */
function plan(tools, { texts, recent, extra, minSaved = 3000 } = {}) {
  const list = (Array.isArray(tools) ? tools : []).filter((t) => toolName(t) !== LOAD_TOOL);
  const names = list.map(toolName);
  const up = upFront({ names, texts, recent, extra });
  const visible = [];
  const held = [];
  for (const t of list) {
    const n = bare(toolName(t));
    if (up.has(n)) visible.push(t); else held.push(t);
  }
  if (held.length && JSON.stringify(held).length < minSaved) {
    return { visible: list, held: [], groups: [] };   // too little to save: everything up front
  }
  return { visible, held, groups: groupHeld(held.map((t) => ({ name: bare(toolName(t)), server: mcpServerOf(toolName(t)) }))) };
}

// ── The load tool ───────────────────────────────────────────────────────────

const LOAD_DESC_HEAD = 'Load more of your tools. You have more tools than the ones listed: these are held back to keep each message small. '
  + 'When a task needs one, or your instructions name one that is not in your list, load it here first, then call it in your next step. '
  + 'When a listed tool only nearly fits the task, check the groups below for the right one first. '
  + 'Never say you lack a tool before you have looked here.';

/** The OpenAI-style definition of request_tools listing what is held back, by group (at most 14 names a line). */
function loadToolDef(groups) {
  const lines = [];
  for (const g of groups || []) {
    const names = g.names || [];
    const shown = names.slice(0, MAX_NAMES_PER_LINE).join(', ');
    const tail = names.length > MAX_NAMES_PER_LINE ? ` and ${names.length - MAX_NAMES_PER_LINE} more` : '';
    lines.push(`- ${g.id}: ${g.about} (${shown}${tail})`);
  }
  const description = lines.length ? `${LOAD_DESC_HEAD}\n\nHeld back, by group:\n${lines.join('\n')}` : LOAD_DESC_HEAD;
  return {
    type: 'function',
    function: {
      name: LOAD_TOOL,
      description,
      parameters: {
        type: 'object',
        properties: {
          categories: { type: 'array', items: { type: 'string' }, description: 'Group names to load, e.g. ["schedule"]' },
          tools: { type: 'array', items: { type: 'string' }, description: 'Single tool names to load, e.g. ["job_status"]' },
        },
        required: [],
      },
    },
  };
}

// ── Resolving a load call ───────────────────────────────────────────────────

/**
 * What a request_tools call asks for. args.categories and args.tools may each be an array or a single string (a comma-separated
 * string is split); any other argument is ignored. Every entry may be a group id or a tool name, in either field, with or
 * without an mcp prefix, any case. Known -> names (each once: the held names of each hit group in GROUPS order, then the hit
 * tool names). Not held back or not known -> unknown. Returns { names, unknown }.
 */
function resolve(args, groups) {
  const wanted = [];
  const take = (field) => {
    const v = args && typeof args === 'object' ? args[field] : undefined;
    if (Array.isArray(v)) for (const x of v) wanted.push(String(x == null ? '' : x));
    else if (typeof v === 'string') for (const x of v.split(',')) wanted.push(x);
  };
  take('categories');
  take('tools');
  if (!wanted.length) return { names: [], unknown: [] };

  const heldByGroup = new Map();     // group id -> group
  const heldByIdCI = new Map();      // lower-cased group id -> group id (match a group in any case)
  const heldNames = new Map();       // lower-cased bare name -> bare name
  for (const g of groups || []) {
    heldByGroup.set(g.id, g);
    const lower = g.id.toLowerCase();
    if (!heldByIdCI.has(lower)) heldByIdCI.set(lower, g.id);
    for (const n of g.names || []) heldNames.set(n.toLowerCase(), n);
  }

  const hitGroups = [];
  const hitTools = new Set();
  const unknown = [];
  for (const raw of wanted) {
    const entry = raw.trim();
    if (!entry) continue;
    const b = bare(entry);
    const gid = heldByIdCI.get(b.toLowerCase()) || null;
    if (gid) { if (!hitGroups.includes(gid)) hitGroups.push(gid); continue; }
    const tn = heldNames.get(b.toLowerCase());
    if (tn) { hitTools.add(tn); continue; }
    unknown.push(entry);
  }

  const names = [];
  const seen = new Set();
  const add = (n) => { if (!seen.has(n)) { seen.add(n); names.push(n); } };
  for (const g of GROUPS) if (hitGroups.includes(g.id)) for (const n of heldByGroup.get(g.id).names || []) add(n);
  for (const n of hitTools) add(n);
  for (const gid of hitGroups) if (!GROUPS.some((g) => g.id === gid)) for (const n of heldByGroup.get(gid).names || []) add(n);
  return { names, unknown };
}

module.exports = {
  bare,
  CORE,
  TURN_TOOLS,
  ALWAYS_PREFIX,
  LOAD_TOOL,
  isCore,
  namedIn,
  upFront,
  GROUPS,
  plan,
  loadToolDef,
  resolve,
};