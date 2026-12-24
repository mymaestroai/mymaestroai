'use strict';
// Slim prompt profile for local and small-window models (spec B). Pure functions, no I/O.
// Tools stay callable: names, parameter names, types, enums and required lists are untouched; only descriptions shrink.

const LOCAL_PROVIDERS = /^(local|lmstudio|ollama|omlx|ninfer)$/;
const SLIM_WINDOW = 65536;
const TOOL_DESC_MAX = 200;
const PARAM_DESC_MAX = 80;
// The hub's file/shell/web tools always keep their full text.
const HUB_FULL_TOOLS = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebSearch', 'WebFetch'];
// The load tool always keeps its full text: it lists what is held back, and a small local model must see what it can load.
const LOAD_TOOL_NAME = 'request_tools';

function isLocalModel(model) {
  return LOCAL_PROVIDERS.test(String(model || '').split('/')[0]);
}

// A turn gets the slim profile when the model is local or the window is small; never for a lead or a temporary worker.
function isSlimTurn({ model, window, isLead = false, isWorker = false } = {}) {
  if (isLead || isWorker) return false;
  const w = Number(window);
  return isLocalModel(model) || (Number.isFinite(w) && w > 0 && w <= SLIM_WINDOW);
}

// First sentence, cut to max chars (an ellipsis-free hard cut at a word boundary when possible).
function clip(text, max) {
  if (typeof text !== 'string') return text;
  const t = text.replace(/\s+/g, ' ').trim();
  let first = t;
  const m = /^(.+?[.!?])(\s|$)/.exec(t);
  if (m) first = m[1];
  if (first.length <= max) return first;
  const cut = first.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).trimEnd();
}

function clipParam(text, max) {
  if (typeof text !== 'string') return text;
  let t = text.replace(/\s+/g, ' ').trim();
  const m = /^(.+?[.!?])\s/.exec(t);   // the first sentence only
  if (m) t = m[1];
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).trimEnd();
}

function slimSchema(s) {
  if (!s || typeof s !== 'object') return s;
  if (Array.isArray(s)) return s.map(slimSchema);
  const out = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === 'description') out[k] = clipParam(v, PARAM_DESC_MAX);
    else if (k === 'properties' && v && typeof v === 'object') {
      out[k] = {};
      for (const [pn, pv] of Object.entries(v)) out[k][pn] = slimSchema(pv);   // keys are parameter names: kept as they are
    } else if (k === 'items' || k === 'anyOf' || k === 'oneOf' || k === 'allOf' || k === 'additionalProperties') out[k] = slimSchema(v);
    else out[k] = v;   // type, enum, required, default, ...
  }
  return out;
}

function toolName(t) { return (t && t.function && t.function.name) || (t && t.name) || ''; }

function slimOne(t) {
  if (!t || typeof t !== 'object') return t;
  const slimDef = d => {
    const o = { ...d };
    if (typeof d.description === 'string') o.description = clip(d.description, TOOL_DESC_MAX);
    for (const key of ['parameters', 'input_schema']) if (d[key]) o[key] = slimSchema(d[key]);
    return o;
  };
  if (t.function) return { ...t, function: slimDef(t.function) };
  return slimDef(t);
}

// keepFull: Set (or array) of tool names that keep their full text.
function slimTools(tools, keepFull = new Set()) {
  const keep = keepFull instanceof Set ? keepFull : new Set(keepFull || []);
  return (tools || []).map(t => (keep.has(toolName(t)) ? t : slimOne(t)));
}

// Tool names that keep full text: the hub's file/shell tools, the load tool, whitelisted categories, and tools used in recent turns.
// (A tool loaded during a turn keeps its full text too: the caller adds it to the returned Set.)
// categories: { cat: RegExp }, whitelist: category names, names: all tool names, recent: names called recently.
function keepFullSet({ names = [], categories = {}, whitelist = [], recent = [] } = {}) {
  const keep = new Set([...HUB_FULL_TOOLS, LOAD_TOOL_NAME]);
  for (const r of recent || []) if (r) keep.add(String(r));
  const wl = new Set(whitelist || []);
  if (wl.size) for (const n of names) for (const [cat, re] of Object.entries(categories)) if (wl.has(cat) && re.test(n)) keep.add(n);
  return keep;
}

const SQL_TOOL_RE = /(sql|database|db_|_db|snowflake|postgres|mysql|bigquery)/i;
function hasSqlTool(names) { return (names || []).some(n => SQL_TOOL_RE.test(String(n))); }

// Memory block cap by window: the plan's records bytes, never above today's 32,768.
function memoryCap(recordsBytes) {
  const n = Number(recordsBytes);
  return Number.isFinite(n) && n > 0 ? Math.min(32768, n) : 32768;
}

// The delegation policy with a names-only roster (workerPolicy: lib/worker-policy).
function slimPolicyText(workerPolicy, roster, opts = {}) { return workerPolicy.platformPolicyText(roster, { ...opts, namesOnly: true }); }

module.exports = { slimPolicyText, isSlimTurn, isLocalModel, slimTools, slimSchema, keepFullSet, hasSqlTool, memoryCap, HUB_FULL_TOOLS, SLIM_WINDOW, TOOL_DESC_MAX, PARAM_DESC_MAX };
