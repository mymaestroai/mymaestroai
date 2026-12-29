'use strict';
// The one journal for every settings change (data/settings-journal.jsonl, owner-only, one JSON line per changed key).
//
// Every writer of a settings store goes through the hooks in lib/settings.js (settings.json), lib/agents.js (agents.json) and
// lib/auth.js (a person's preferences in users.json); each hook diffs the old and new state and calls recordChange() BEFORE it
// writes. A change the journal cannot record is refused (recordChange throws; the caller does not write).
//
// Entry: { id: "sj-xxxxxxxxxx", at: ms, who: { kind: person|lead|agent|hub|update|cli|outside|restore, user?, agent?, turn? },
//          store: "settings"|"agents"|"prefs"|"behaviour"|"env"|"localmodels"|"modelfiles"|"localengine"|"agent-mail" (key agent-mail.<agent>.<mode|approved|arc|cc|cap>), key: dotted path ("localmodels.<model id>"), record: "OPT-xxxx"|null, before, after, why, restorable }.
// `before` / `after` are left out when the key did not exist. Secrets are never written: see isSecretKey().
// A line {"marker":true,"store","stamp","at"} says "the file now has this stamp and I already journaled that write": the command
// line (another process) writes one after its own write, so the running hub does not journal the same change again as "outside".
//
// Edits from outside the hub (a program or person that edits the file directly) are found when the store re-reads its file and the
// stamp (mtimeMs:size:ino) is not the one of the hub's own last write: the diff is journaled with who.kind "outside", and the
// owner gets one batched notice (see noteOutside).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AsyncLocalStorage, AsyncResource } = require('async_hooks');

const MAX_VALUE_BYTES = 4096;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const BATCH_MS = 60 * 1000;
const NOTICE_GAP_MS = 10 * 60 * 1000;
const FILES_LABEL = 'protected files';   // the batched notice for the files the stamp watch covers
const KINDS = ['person', 'lead', 'agent', 'hub', 'update', 'cli', 'outside', 'restore'];   // agent: any other agent's tool (model_offer, team_set, create_agent, rename_me...)

// ── Secrets ───────────────────────────────────────────────────────────────
// A key (dotted path) is secret when it is a provider key, a web-search key, anything of the backup, or its last segment looks like
// a key, token, secret, password, passphrase, seed or private key. These names match the words but hold no secret.
const SECRET_WORDS = /key|token|secret|password|passphrase|seed|private/i;
const NOT_SECRET = new Set([
  'maxCompletionTokens', 'maxOutputTokens', 'maxTokens', 'maxContextTokens', 'tokenBudget', 'contextBudget',   // sizes
  'keyHint', 'keySource', 'hasKey', 'keyId',                                                                    // what the pages show about a key
  'allowPrivate',                                                                                               // webFetch.allowPrivate: a yes/no about private addresses
]);
function isSecretName(name) { const n = String(name || ''); return !NOT_SECRET.has(n) && SECRET_WORDS.test(n); }
function isSecretKey(key, record, store = 'settings') {
  const k = String(key || '');
  if (store === 'behaviour') return false;   // behaviour.<id>: a change's id from the manifest, the value a word (on, off, pending...)
  if (store === 'localmodels') return false;   // localmodels.<id>: the id is a name, not a field; the record's own secrets are handled by lmJournalValue
  if (store === 'modelfiles') return false;    // modelfiles.<file name>: a file name, not a field (lib/model-files)
  if (store === 'localengine') return false;   // localengine.llamaServer: the path of a llama-server program, not a secret (lib/engine-update)
  if (store === 'agent-mail') return false;    // agent-mail.<agent>.<mode|approved|arc|cc|cap>: addresses and a number; the token never goes through here (lib/agent-mail/settings)
  if (store === 'addons') return false;        // addons.<add-on>.<what>: the add-on's id is a name, not a field; the values are plain sentences and the action to run to put it back (lib/addon-setup-tool)
  if ((store === 'agents' || store === 'prefs') && k.split('.').length <= 2) return false;   // "agents.<name>": the name is not a field
  if (/^providers\.[^.]+\.apiKey$/.test(k) || /^webSearch\.keys(\.|$)/.test(k) || /^backup(\.|$)/.test(k)) return true;
  const last = k.split('.').pop();
  if (isSecretName(last)) return true;
  if (record && typeof record.storedAs === 'string' && /(api ?key|secret|password|passphrase|private key|\btoken\b)/i.test(record.storedAs)) return true;
  return false;
}
/** A copy of a value with every field whose name is secret removed (at any depth). */
function stripSecrets(v, depth = 0) {
  if (Array.isArray(v)) return depth > 8 ? [] : v.map((x) => stripSecrets(x, depth + 1));
  if (v && typeof v === 'object') {
    if (depth > 8) return {};
    const o = {};
    for (const [k, x] of Object.entries(v)) if (!isSecretName(k)) o[k] = stripSecrets(x, depth + 1);
    return o;
  }
  return v;
}

// ── Redaction ─────────────────────────────────────────────────────────────
// A credential inside a URL (scheme://user:pass@host, or scheme://token@host) is never kept: values and notices show scheme://***@host.
// A credential in a query parameter or fragment (?api_key=..., &token=..., #access_token=...; the name in any case) shows as name=***.
const URL_CREDS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi;
// The parameter NAME is percent-decoded (auth%5Ftoken), lower-cased and redacted when it CONTAINS a credential part (so compact names
// like accesstoken, refreshtoken, clientsecret, sessionid, PHPSESSID, userpass, xapikey are caught too), except the whole names of the
// safe list below. Safety first: over-redaction only shows *** and makes the entry not restorable. The original spelling of the name
// stays in the shown URL. The separators between parameters are ? & # and ;
const CRED_PARTS = ['token', 'secret', 'pass', 'key', 'auth', 'cred', 'sig', 'jwt', 'bearer', 'session', 'sessid', 'otp', 'pwd', 'code'];
const SAFE_PARAM_NAMES = new Set(['author', 'authors', 'keyword', 'keywords', 'design', 'signal', 'bypass', 'monkey', 'passenger', 'passage', 'compass',
  'sort_key', 'country_code', 'zip_code', 'postcode', 'postal_code', 'keyboard', 'monkeys']);
function decodeParamName(name) {
  let n = String(name);
  for (let i = 0; i < 2 && n.includes('%'); i++) {
    let d;
    try { d = decodeURIComponent(n); } catch { d = n.replace(/%([0-9a-f]{2})/gi, (m, h) => String.fromCharCode(parseInt(h, 16))); }
    if (d === n) break;
    n = d;
  }
  return n.toLowerCase();
}
// Too short to match inside a name ("side", "inside"): only as a word of its own (sid, userSid, user_pw).
const CRED_SHORT_WORDS = new Set(['sid', 'pw']);
function isCredParamName(name) {
  const decoded = decodeParamName(name);   // lower case
  if (SAFE_PARAM_NAMES.has(decoded)) return false;
  if (CRED_PARTS.some((p) => decoded.includes(p))) return true;
  let raw = String(name);
  try { raw = decodeURIComponent(raw); } catch { /* keep the spelling */ }
  const words = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(/[\s_.\-]+/).filter(Boolean).map((w) => w.toLowerCase());
  return words.some((w) => CRED_SHORT_WORDS.has(w));
}
const QUERY_PARAM = /([?&#;])([^=&#;\s"'<>]*)=([^&#;\s"'<>]*)/g;
function redactUrlText(s) {
  return String(s).replace(URL_CREDS, '$1***@').replace(QUERY_PARAM, (m, sep, name) => (isCredParamName(name) ? `${sep}${name}=***` : m));
}
/** A copy of a value with the credentials of every URL string in it removed (at any depth). */
function redactUrls(v, depth = 0) {
  if (typeof v === 'string') return v.includes('://') || /[?&#;][^=\s]+=/.test(v) ? redactUrlText(v) : v;
  if (Array.isArray(v)) return depth > 8 ? v : v.map((x) => redactUrls(x, depth + 1));
  if (v && typeof v === 'object') {
    if (depth > 8) return v;
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = redactUrls(x, depth + 1);
    return o;
  }
  return v;
}
// Text that may carry a secret (a reason, a note): well-known key shapes, "password: value" pairs, bearer tokens and long mixed tokens.
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}/g, /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g, /\bgithub_pat_[A-Za-z0-9_]{16,}/g, /\bxox[abprs]-[A-Za-z0-9-]{8,}/g,
  /\bAKIA[0-9A-Z]{12,}/g, /\bAIza[0-9A-Za-z_-]{16,}/g, /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:api[_ -]?key|token|secret|pass(?:word|phrase)?|seed(?: phrase)?|private[_ -]?key)\b\s*(?:is|=|:)\s*\S+/gi,
  /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/g,
];
/** Text with URL credentials and anything that looks like a secret replaced by "(redacted)". */
function scrubText(s) {
  if (s === undefined || s === null) return s;
  let t = redactUrlText(String(s));
  for (const re of SECRET_PATTERNS) t = t.replace(re, '(redacted)');
  return t;
}

// ── Equality and diff ─────────────────────────────────────────────────────
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
function same(a, b) {
  if (a === undefined || b === undefined) return a === b;
  return JSON.stringify(a) === JSON.stringify(b);
}
/** Per-key changes between two objects, down to `depth` levels of keys (a deeper object, and any array, is compared as one value).
 *  Returns [{ key, before, after }] sorted by key; a missing side is undefined. A key that exists on one side only, as an object, is
 *  walked into too, so the one entry per changed key rule also holds for a whole provider added or removed. */
function diff(beforeObj, afterObj, prefix = '', depth = 3) {
  const out = [];
  const walk = (b, a, pre, level) => {
    const keys = new Set([...Object.keys(isObj(b) ? b : {}), ...Object.keys(isObj(a) ? a : {})]);
    for (const k of keys) {
      if (k === '__proto__') continue;
      const kb = isObj(b) ? b[k] : undefined, ka = isObj(a) ? a[k] : undefined;
      const full = pre ? `${pre}.${k}` : k;
      if (same(kb, ka)) continue;
      const walkable = level < depth && (isObj(kb) || kb === undefined) && (isObj(ka) || ka === undefined) && (isObj(kb) || isObj(ka));
      if (walkable) walk(kb, ka, full, level + 1);
      else out.push({ key: full, before: kb, after: ka });
    }
  };
  walk(beforeObj, afterObj, prefix, 1);
  return out.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
}

/** Changes between two agent lists: an agent added or removed is one entry ("agents.<name>", the whole record without secrets);
 *  an agent in both is compared field by field ("agents.<name>.<field>[.<sub>]", down to depth 3). */
function diffAgents(beforeList, afterList) {
  const byName = (l) => { const m = new Map(); for (const a of Array.isArray(l) ? l : []) if (a && typeof a === 'object' && typeof a.name === 'string') m.set(a.name, a); return m; };
  const b = byName(beforeList), a = byName(afterList);
  const out = [];
  for (const name of new Set([...b.keys(), ...a.keys()])) {
    const kb = b.get(name), ka = a.get(name);
    if (!kb) out.push({ key: `agents.${name}`, before: undefined, after: ka });
    else if (!ka) out.push({ key: `agents.${name}`, before: kb, after: undefined });
    else out.push(...diff(kb, ka, `agents.${name}`, 3));
  }
  return out.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
}

// ── Actor context ─────────────────────────────────────────────────────────
const als = new AsyncLocalStorage();
/** Runs fn with an actor: { kind, user, agent, turn, why }. Without a context the kind is "hub". */
function withActor(ctx, fn) { return als.run(newScope(ctx), fn); }
// Every scope also collects the ids of the entries that were recorded inside it (not enumerable: an actor copy never carries them).
function newScope(ctx) {
  const o = normaliseActor(ctx);
  Object.defineProperty(o, '_ids', { value: [], enumerable: false });
  Object.defineProperty(o, '_state', { value: { historyFailed: false }, enumerable: false });
  return o;
}
/** Like withActor, resolves { result, ids, history }: ids are the entries recorded by THIS operation's own flow, in order (never another
 *  request's write that happened meanwhile). history is false when a change was saved but its commit line could not be written
 *  (the change happened, the history does not show it: no Undo and no change line may be promised for it). */
async function withActorCollect(ctx, fn) {
  const scope = newScope(ctx);
  const result = await als.run(scope, fn);
  return { result, ids: scope._ids.slice(), history: !scope._state.historyFailed };
}
/** Sets the actor for the rest of the current async flow (the request handler uses it once the caller is known). */
function enterActor(ctx) { als.enterWith(normaliseActor(ctx)); }
function normaliseActor(ctx) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  const o = { kind: KINDS.includes(c.kind) ? c.kind : 'hub' };
  for (const k of ['user', 'agent', 'turn', 'why']) if (c[k] !== undefined && c[k] !== null && c[k] !== '') o[k] = String(c[k]);
  return o;
}
function current() { return als.getStore() || { kind: 'hub' }; }
/** An http request's 'data' and 'end' listeners run in the http parser's context, not the handler's: bind them to the current actor. */
function bindRequest(req) {
  for (const m of ['on', 'once', 'addListener']) {
    const orig = req[m];
    if (typeof orig !== 'function') continue;
    req[m] = function (ev, fn, ...rest) { return orig.call(this, ev, typeof fn === 'function' ? AsyncResource.bind(fn) : fn, ...rest); };
  }
}

// ── Records (which settings record a key belongs to) ─────────────────────
let _index = null;
function recordIndex() {
  if (_index) return _index;
  const idx = new Map();
  let all = [];
  try { all = require('./settings-records').all(); } catch { all = []; }
  const add = (k, r) => { if (!idx.has(k)) idx.set(k, r); };
  for (const r of all) {
    if (r.mergedInto || typeof r.storedAs !== 'string') continue;
    for (const m of r.storedAs.matchAll(/settings\.([A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)*)/g)) add(`settings:${m[1]}`, r);   // a hyphen is part of a key (workersAtOnce.claude-sdk)
    for (const m of r.storedAs.matchAll(/agents\[\]\.([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*)/g)) add(`agents:${m[1]}`, r);
    for (const m of r.storedAs.matchAll(/(?:prefs|users\[\])\.([A-Za-z][A-Za-z0-9_]*)/g)) add(`prefs:${m[1]}`, r);
  }
  // The preference stores that have their own files (research choice, notify modes, voice reminder): found through the same
  // reading of a record that the lead's tool uses (lib/settings-apply target), so a journal line can name its record.
  try {
    const sa = require('./settings-apply');
    for (const r of all) {
      if (r.mergedInto) continue;
      const t = sa.target(r);
      if (t.kind !== 'prefs') continue;
      if (t.store === 'research') add(`prefs:research.${t.field}`, r);
      else if (t.store === 'voice') add(`prefs:voice.${t.field}`, r);
      else if (t.store === 'notify') add(t.scope === 'default' ? `prefs:notify.default.${t.field}` : `prefs:notify.agents.*.${t.field}`, r);
    }
    // The startup file's own keys (env:HUB_TZ): journaled as store "env", key = the variable's name (an alias record counts too)
    for (const r of all) {
      const t = sa.target(r);
      if (t.kind === 'env') add(`env:${t.key}`, r);
      // A mailbox's settings (lib/agent-mail): journaled as store "agent-mail", key agent-mail.<agent>.<field>
      if (t.kind === 'agent-mail') add(`agent-mail:${t.field}`, r);
    }
  } catch { /* the records are optional here */ }
  _index = idx;
  return idx;
}
function splitKey(store, key) {
  const parts = String(key).split('.');
  if (store === 'agents') return { owner: parts[1] || null, rest: parts.slice(2) };
  if (store === 'prefs') return { owner: parts[1] || null, rest: parts.slice(2) };
  if (store === 'agent-mail') return { owner: parts[1] || null, rest: parts.slice(2) };   // agent-mail.<agent>.<field>
  return { owner: null, rest: parts };
}
/** The settings record a key belongs to (looked up through the records' storedAs), or null. */
function recordFor(store, key) {
  let { rest } = splitKey(store, key);
  if (store === 'prefs' && rest[0] === 'notify' && rest[1] === 'agents' && rest.length >= 4) rest = ['notify', 'agents', '*', rest[3]];   // the agent's name is not part of the record's key
  const idx = recordIndex();
  for (let n = rest.length; n >= 1; n--) {
    const r = idx.get(`${store}:${rest.slice(0, n).join('.')}`);
    if (r) return r;
  }
  return null;
}
/** True when restoring this key could loosen a protection: it needs an admin's own browser session. */
function needsOwnSession(store, key, record) {
  if (store === 'behaviour') return true;   // a decision about how agents behave (some spend money, some are security): only the owner's own browser session puts one back
  if (store === 'localmodels') return true;   // a local model's command runs on this computer: only an admin's own browser session puts one back
  if (store === 'localengine') return true;   // the program the local models run: the same rule
  if (/lockbox|sandbox|policy|approval|requireAdmin2fa|wallet/i.test(String(key))) return true;
  if (record && record.danger === 'dangerous') return true;
  if (record && record.danger === 'care' && /safety/i.test(String(record.home || ''))) return true;
  return false;
}

// ── Value shaping ─────────────────────────────────────────────────────────
function shape(v) {
  if (v === undefined) return { value: undefined, big: false };
  let s; try { s = JSON.stringify(v); } catch { s = ''; }
  const bytes = Buffer.byteLength(s || '');
  if (bytes <= MAX_VALUE_BYTES) return { value: JSON.parse(s === undefined ? 'null' : s), big: false };
  const what = Array.isArray(v) ? `a list of ${v.length}` : isObj(v) ? `an object of ${Object.keys(v).length} fields` : typeof v === 'string' ? 'a long text' : 'a large value';
  return { value: `(${what}, ${bytes} bytes: not kept in the journal)`, big: true };
}
const PREF_RESTORABLE = new Set(['uiMode', 'theme', 'planBadge']);
// A person's preferences: the page ones in users.json (prefs.<user>.<field>) and the ones with their own files, which the
// setters journal as prefs.<user>.research.<choice|alwaysLevel>, prefs.<user>.notify.default.<kind>,
// prefs.<user>.notify.agents.<agent>.<kind> and prefs.<user>.voice.interruptReminder.
const NOTIFY_KINDS = ['questions', 'requested', 'other', 'security'];
function prefRestorable(key) {
  const { rest } = splitKey('prefs', key);
  if (rest.length === 1) return PREF_RESTORABLE.has(rest[0]);
  if (rest[0] === 'research') return rest.length === 2 && (rest[1] === 'choice' || rest[1] === 'alwaysLevel');
  if (rest[0] === 'voice') return rest.length === 2 && rest[1] === 'interruptReminder';
  if (rest[0] === 'notify') {
    if (rest[1] === 'default') return rest.length === 3 && NOTIFY_KINDS.includes(rest[2]);
    if (rest[1] === 'agents') return rest.length === 4 && NOTIFY_KINDS.includes(rest[3]) && rest[3] !== 'security';
  }
  return false;
}
// Keys no restore ever writes: each has its own screen that asks for the password or a code again (the bulk settings route drops the
// same keys), and they are not journaled as restorable. Compared by the top key.
// The list is the bulk route's dropped keys (lib/settings-apply DROPPED_KEYS: one list, read when needed) plus requireAdmin2fa.
const NEVER_RESTORE_FALLBACK = ['requireAdmin2fa', 'backup', 'walletAgents', 'walletOwner', 'receiverAliases', 'modules'];   // only when lib/settings-apply cannot be loaded
function neverRestoreKeys() {
  let dropped = NEVER_RESTORE_FALLBACK;
  try { dropped = Object.keys(require('./settings-apply').DROPPED_KEYS); } catch { /* a copy of this file alone */ }
  return new Set([...dropped, 'requireAdmin2fa']);
}
function neverRestorable(store, key) { return store === 'settings' && neverRestoreKeys().has(String(key).split('.')[0]); }
// Values that change more than the setting when they change (voice on installs the engines and starts the worker; off stops it): the
// hub has no callable operation for them apart from the Voice screen's own routes, so an entry for them is never restorable here.
const SCREEN_ONLY = { 'voice.enabled': { screen: 'Settings > Voice and calls', link: '/#settings-for=OPT-0227' } };   // (the record's home, and the link the settings tool gives)
function screenOnly(store, key) { return store === 'settings' ? SCREEN_ONLY[String(key)] || null : null; }

// ── Local models (store "localmodels", key "localmodels.<id>", value: the validated model record of lib/local-models) ──
// A record's env lines (NAME=value) can hold secrets: the journal keeps the names only, and such an entry cannot be put back.
// The command, extra arguments, draft arguments and notes: a field holding a key shape, an --api-key style flag, or a URL with a
// user:password@ or a credential query parameter is left out whole
// (LM_LEFT_OUT); such a record is not kept as it was, so it cannot be put back either.
const LM_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;   // lib/local-models ID_RE
const LM_TEXT_FIELDS = ['cmd', 'extraArgs', 'draftArgs', 'notes'];
const LM_SECRET_PATTERNS = [
  ...SECRET_PATTERNS.slice(0, -1),   // every key shape, but not the generic long-token rule (model file names such as Qwen3-30B-A3B-Instruct-2507-Q4_K_M match it)
  /(--?[A-Za-z0-9_-]*(?:api[-_]?key|token|secret|password|passwd|auth)[A-Za-z0-9_-]*)(=|\s+)(?!-)\S+/gi,   // --api-key xyz, --hf-token=xyz
  /\b([A-Za-z_][A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD)[A-Za-z0-9_]*)=\S+/gi,                 // HF_TOKEN=xyz llama-server ...
];
// A field in which any credential shape is found is left out WHOLE: a scrubber that cut only the matched word would leak the rest of a
// quoted secret (--api-key 'two words', --password "a b c"), so nothing of such a field is kept.
const LM_LEFT_OUT = '(left out: it held a credential)';
function lmHasSecret(s) {
  const t = String(s);
  if (redactUrlText(t) !== t) return true;   // a URL with user:password@ or a credential query parameter (scrubText's first check)
  return LM_SECRET_PATTERNS.some((re) => { re.lastIndex = 0; const hit = re.test(t); re.lastIndex = 0; return hit; });
}
function lmScrub(s) { return lmHasSecret(s) ? LM_LEFT_OUT : String(s); }
const lmIdOf = (key) => String(key || '').replace(/^localmodels\./, '');
/** The value the journal keeps for a model record: env values cut to names, secrets in the text fields scrubbed. lossy: it is not the record as it was. */
function lmJournalValue(v) {
  if (!isObj(v)) return { value: v, lossy: false };
  const o = { ...v };
  let lossy = false;
  const envList = Array.isArray(o.env) ? o.env : typeof o.env === 'string' ? o.env.split('\n').map((s) => s.trim()).filter(Boolean) : null;
  if (envList && envList.length) { o.env = envList.map((line) => String(line).split('=')[0].trim()); lossy = true; }
  for (const f of LM_TEXT_FIELDS) {
    if (typeof o[f] !== 'string') continue;
    const t = lmScrub(o[f]);
    if (t !== o[f]) { o[f] = t; lossy = true; }
  }
  return { value: o, lossy };
}
/** A model record in a fixed form for comparing (validated when it can be; keys sorted at every depth). */
function lmCanon(v) {
  if (v === undefined || v === null) return undefined;
  let r = v;
  try { r = require('./local-models').validateModel(v); } catch { /* compared as it is */ }
  const sortDeep = (x) => (Array.isArray(x) ? x.map(sortDeep) : isObj(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sortDeep(x[k])])) : x);
  return sortDeep(r);
}
const lmSame = (x, y) => same(lmCanon(x), lmCanon(y));
/** A model record in a few words for the pages and the chat's change strip: "llama.cpp, context 32768, on". */
function lmSummary(v) {
  if (!isObj(v)) return displayValue(v);
  const ctx = Number(v.ctx) > 0 ? `context ${v.ctx}` : 'default context';
  return `${v.engine || 'llama.cpp'}, ${ctx}, ${v.enabled === false ? 'off' : 'on'}`;
}

function buildEntry({ store, key, before, after, actor, why, now, agentMeta = null }) {
  const record = recordFor(store, key);
  const secret = isSecretKey(key, record, store);
  let b, a, big = false, redacted = false;
  let src = { before, after }, lmLossy = false;
  if (store === 'localmodels') {
    const pb = lmJournalValue(before), pa = lmJournalValue(after);
    src = { before: pb.value, after: pa.value };
    lmLossy = pb.lossy || pa.lossy;
  }
  if (secret) {
    b = before === undefined ? undefined : 'set';
    a = after === undefined ? 'removed' : before === undefined ? 'set' : 'replaced';
    // a whole object that holds a secret field below the walked depth is still only a word
  } else {
    const cb = stripSecrets(src.before), ca = stripSecrets(src.after);
    const rb = redactUrls(cb), ra = redactUrls(ca);
    redacted = !same(cb, rb) || !same(ca, ra);   // a value with a credential in a URL is not kept as it was, so it cannot be put back
    const sb = shape(rb), sa = shape(ra);
    b = sb.value; a = sa.value; big = sb.big || sa.big;
  }
  // (a key that is itself a URL with a credential is shown without it, and cannot be put back by that name)
  const shownKey = redactUrlText(key);
  if (shownKey !== key) redacted = true;
  const entry = {
    id: `sj-${crypto.randomBytes(5).toString('hex')}`,
    at: now(),
    who: whoOf(actor),
    store, key: shownKey, record: record ? record.id : null,
  };
  if (b !== undefined) entry.before = b;
  if (a !== undefined) entry.after = a;
  // The reason is scrubbed with the secret patterns before it is written (a person's or an agent's words can carry a key).
  const rawWhy = why || actor.why || null;
  entry.why = rawWhy === null ? null : scrubText(rawWhy);
  // An agent's entry says which agent it was (its stamp) and who owned it then, so a later agent of the same name never inherits it.
  if (store === 'agents') {
    const name = splitKey(store, key).owner;
    const m = agentMeta && name ? agentMeta[name] : null;
    entry.stamp = m && m.stamp ? m.stamp : null;
    entry.owner = m && m.owner ? m.owner : null;
  }
  let restorable = !secret && !big && !redacted;
  if (neverRestorable(store, key)) restorable = false;
  if (screenOnly(store, key)) restorable = false;
  if (store === 'prefs' && !prefRestorable(key)) restorable = false;
  if (store === 'behaviour' && !/^behaviour\.[a-z][a-z0-9-]{1,40}$/.test(String(key))) restorable = false;
  if (store === 'agents' && splitKey(store, key).rest.length === 0) restorable = false;   // an agent added or removed as a whole
  if (store === 'agents' && /^(owner|lead|sharedWith)$/.test(splitKey(store, key).rest[0] || '')) restorable = false;   // these move permissions: use the agent's screen
  if (store === 'localmodels' && (lmLossy || !LM_ID_RE.test(lmIdOf(key)))) restorable = false;   // env lines or a scrubbed secret: not kept as it was
  if (store === 'agent-mail' && !/^agent-mail\.[^.]+\.(mode|approved|arc|cc|cap)$/.test(String(key))) restorable = false;   // only the five mailbox settings are put back
  // Compare with the original values so nested secret stripping is covered too.
  // Existing pending entries lack this evidence and stay pending.
  entry.exactEvidence = !secret && !big && !redacted &&
    same(before, b) && same(after, a);
  // An add-on change is put back by running the action kept in "before": only when that action was kept exactly (nothing stripped or cut)
  if (store === 'addons' && !(entry.exactEvidence && /^addons\.[a-z][a-z0-9-]{1,31}\.[A-Za-z0-9_.-]{1,120}$/.test(String(key))
    && before && typeof before === 'object' && typeof before.text === 'string' && before.undo && typeof before.undo === 'object' && typeof before.undo.name === 'string'
    && after && typeof after === 'object' && typeof after.text === 'string'
    && (before.what === undefined || typeof before.what === 'string') && (after.what === undefined || typeof after.what === 'string'))) restorable = false;   // "what": the name of the thing, a plain text
  entry.restorable = restorable;
  return entry;
}
function whoOf(actor) {
  const w = { kind: actor.kind };
  for (const k of ['user', 'agent', 'turn']) if (actor[k]) w[k] = actor[k];
  return w;
}
const sameValue = (x, y) => same(x, y);

// ── What a person reads: a value in words ─────────────────────────────────
/** A journal value as short display text. A secret was already stored as a word ("set", "replaced", "removed"); a long value is cut. */
function displayValue(v) {
  if (v === undefined || v === null) return 'not set';
  if (v === true) return 'on';
  if (v === false) return 'off';
  if (typeof v === 'string') return v.length > 160 ? `${v.slice(0, 157)}...` : v;
  let s; try { s = JSON.stringify(v); } catch { s = String(v); }
  return s.length > 160 ? `${s.slice(0, 157)}...` : s;
}
const UNDO_MS = 24 * 60 * 60 * 1000;
/** One journal entry as the pages show it: name (the record's name, else the key), agentName (display name of the agent it was
 *  for, or null), before and after as display text (secrets masked: they are words in the journal), undoUntil (at + 24 h).
 *  agents: [{ name, display }] to turn an agent's short name into its display name. */
function viewEntry(e, agents = []) {
  const record = e.record ? safeRecord(e.record) : recordFor(e.store, e.key);
  let agent = null;
  if (e.store === 'agents' || e.store === 'agent-mail') agent = e.key.split('.')[1] || null;
  else if (e.store === 'prefs') { const r = splitKey('prefs', e.key).rest; if (r[0] === 'notify' && r[1] === 'agents') agent = r[2] || null; }
  const found = agent ? (agents || []).find((a) => a && a.name === agent) : null;
  const agentName = agent ? ((found && found.display) || agent) : null;
  let name = record ? record.name : e.key;
  if (e.store === 'behaviour') {   // "Changes to how agents behave: <the change's title>"
    try { const t = require('./behaviour-changes').manifest().find((m) => `behaviour.${m.id}` === e.key); name = `Changes to how agents behave: ${t && t.title ? t.title : e.key.replace(/^behaviour\./, '')}`; } catch { /* the key stays */ }
  }
  const lm = e.store === 'localmodels';
  const mf = e.store === 'modelfiles';
  if (lm) name = `Local model ${lmIdOf(e.key)}`;   // the strip reads "Changed Local model <id>: <before> → <after>."
  if (mf) name = `Model file ${String(e.key).replace(/^modelfiles\./, '')}`;
  const le = e.store === 'localengine';
  if (le) name = 'Local engine';   // the strip reads "Updated the local engine to <build>."
  const ad = e.store === 'addons';
  if (ad) {   // "<add-on name>: <what>"; the add-on's id stands in when its name cannot be read
    const m = /^addons\.([^.]+)\.(.+)$/.exec(String(e.key));
    let addonName = m ? m[1] : String(e.key);
    try { const found = require('./modules').getModules().list().find((x) => x.id === addonName); if (found && found.name) addonName = found.name; } catch { /* the id stays */ }
    // "what" is kept in the values (after first): "<add-on name>: <what>", or the add-on's name alone when what is empty. An older entry without it keeps the key's last part.
    const w = [e.after, e.before].find((v) => v && typeof v === 'object' && typeof v.what === 'string');
    name = w ? (w.what.trim() ? `${addonName}: ${w.what.trim()}` : addonName) : `${addonName}: ${m ? m[2] : e.key}`;
  }
  const show = ad ? (v) => (v && typeof v === 'object' && typeof v.text === 'string' ? displayValue(v.text) : displayValue(v)) : lm ? lmSummary : mf ? (v) => (v === undefined || v === null ? 'not set' : require('./model-files').summaryOf(v)) : le ? (v) => require('./engine-update').summaryOf(v) : displayValue;
  return {
    id: e.id, at: e.at, who: e.who, store: e.store, key: e.key, record: e.record || null,
    name, agent, agentName,
    before: show(e.before), after: show(e.after),
    why: e.why || null, restorable: e.restorable === true, undoUntil: e.at + UNDO_MS,
    ...(screenOnly(e.store, e.key) ? { screen: screenOnly(e.store, e.key).screen, link: screenOnly(e.store, e.key).link } : {}),
  };
}
function safeRecord(id) { try { return require('./settings-records').byId(id); } catch { return null; } }

// ── The journal ───────────────────────────────────────────────────────────
function createJournal({ file, clock = Date.now, timers = { setTimeout, clearTimeout }, notify = null } = {}) {
  let _file = file;
  let _clock = clock, _timers = timers, _notify = notify;
  const fileOf = () => _file;
  const now = () => _clock();
  let chmodded = false;

  function append(entries) {
    if (!entries || !entries.length) return;
    const text = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
    fs.mkdirSync(path.dirname(_file), { recursive: true });
    fs.appendFileSync(_file, text, { mode: 0o600 });
    if (!chmodded) { try { fs.chmodSync(_file, 0o600); chmodded = true; } catch { /* filesystem without modes */ } }
    rotate();
  }
  // Past 5 MB the newest half is kept (temp file in the same folder, then rename). Best effort: a failed rotation never refuses a change.
  function rotate() {
    try {
      const st = fs.statSync(_file);
      if (st.size <= MAX_FILE_BYTES) return;
      const lines = fs.readFileSync(_file, 'utf8').split('\n').filter(Boolean);
      let keep = [], size = 0;
      for (let i = lines.length - 1; i >= 0; i--) { size += Buffer.byteLength(lines[i]) + 1; if (size > MAX_FILE_BYTES / 2) break; keep.push(lines[i]); }
      keep.reverse();
      const tmp = `${_file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, keep.join('\n') + '\n', { mode: 0o600 });
      fs.renameSync(tmp, _file);
    } catch { /* keep the long file */ }
  }

  /** changes: [{key, before, after}] from diff(). Builds the entries and appends them all at once; throws when it cannot write.
   *  pending: true is the first phase of a write the caller is about to make: the entries carry pending:true and nobody sees them
   *  (list, get, Restore, the change strip) until commit(entries) appends the commit lines after the file write succeeded; a crash
   *  in between leaves invisible pending entries. Without pending the entries are visible at once (a change that is only noted,
   *  such as an outside edit). */
  function recordChange(store, changes, { actor = null, why = null, agents = null, pending: isPending = false, extra = null } = {}) {
    if (!changes || !changes.length) return [];
    const who = normaliseActor(actor || current());
    const entries = changes.map((c) => buildEntry({ store, key: c.key, before: c.before, after: c.after, actor: who, why, now, agentMeta: agents }));
    if (isPending) for (const e of entries) e.pending = true;
    // A mailbox line also says which connection and which agent it was made on (lib/agent-mail/settings), so Undo can refuse a later one.
    if (store === 'agent-mail' && extra && typeof extra === 'object') {
      for (const e of entries) {
        if (typeof extra.mbxIdentity === 'string') e.mbxIdentity = extra.mbxIdentity.slice(0, 200);
        if (Number.isInteger(extra.mbxGen)) e.mbxGen = extra.mbxGen;
      }
    }
    append(entries);
    // The running operation's own entries (withActorCollect): only those of its own actor, never an outside edit found on the way.
    const scope = als.getStore();
    if (scope && scope._ids) for (const e of entries) if (e.who.kind === scope.kind && (e.who.user || null) === (scope.user || null)) scope._ids.push(e.id);
    return entries;
  }
  /** Second phase: the file write the pending entries announced succeeded. One commit line per entry; the entries are visible from now on.
   *  Never throws (the file is written already; the worst case is an entry that stays invisible). */
  function commit(entries) {
    const mine = (entries || []).filter((e) => e && e.id && e.pending);
    try { append(mine.map((e) => ({ commitOf: e.id, at: now() }))); return true; }
    catch (e) {
      console.warn(`[settings-journal] could not commit the journal entries of a saved change: ${e.message}`);
      // The change is saved but its history line is not: the running operation must not promise an Undo or show a change line for it
      // (apply() answers history:false); the start-up reconcile pass settles the pending entries.
      const scope = als.getStore();
      if (scope && scope._ids) for (const e2 of mine) { const i = scope._ids.indexOf(e2.id); if (i >= 0) scope._ids.splice(i, 1); }
      if (scope && scope._state) scope._state.historyFailed = true;
      return false;
    }
  }
  /** Start-up pass: every pending entry that has neither a commit nor a failed line (a crash, or a commit line that could not be written)
   *  gets a commit line when the live value equals the entry's "after", else a failed line. read(entry) returns the value now (default: the
   *  store's own reader, as Restore uses). Never throws; returns { committed, failed }. */
  function reconcile({ read = null } = {}) {
    const out = { committed: 0, failed: 0 };
    try {
      const lines = readAll();
      const done = new Set();
      for (const line of lines) {
        if (!line) continue;
        if (line.commitOf) done.add(line.commitOf);
        if (line.failedOf) done.add(line.failedOf);
      }

      for (const e of lines) {
        if (!isEntry(e) || !e.pending || done.has(e.id)) continue;
        if (e.exactEvidence !== true || same(e.before, e.after)) continue;
        if (!['settings', 'agents', 'prefs', 'behaviour', 'localmodels'].includes(e.store)) continue;
        if (e.store === 'prefs' && !prefRestorable(e.key)) continue;

        let live;
        try {
          // An injected reader must throw for an unavailable reading.
          // undefined means the reader positively observed an absent field.
          live = read ? read(e) : readForReconcile(e);
        } catch {
          continue;
        }

        const eq = e.store === 'localmodels' ? lmSame : same;
        if (eq(live, e.after)) {
          append([{ commitOf: e.id, at: now() }]);
          out.committed++;
        } else if (eq(live, e.before)) {
          append([{ failedOf: e.id, at: now() }]);
          out.failed++;
        } else {
          continue;
        }
        done.add(e.id);
      }
    } catch (err) {
      console.warn(`[settings-journal] could not reconcile pending entries: ${err.message}`);
    }
    return out;
  }

  function readForReconcile(e) {
    const dir = path.dirname(fileOf());
    const unknown = () => { throw new Error('No authoritative settings reading'); };
    const json = (name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

    function field(obj, parts) {
      for (const key of parts) {
        if (!isObj(obj)) return unknown();
        if (!own(obj, key)) return undefined;
        obj = obj[key];
      }
      return obj;
    }

    const { owner, rest } = splitKey(e.store, e.key);
    if (e.store === 'settings') return field(json('settings.json'), rest);
    if (e.store === 'localmodels') {
      // lib/local-models keeps its registry in local-models.json beside this journal (data/ for the install's journal). Only a file
      // that is there and holds a models list is evidence: a missing or unreadable file throws (json) and the entry waits.
      const doc = json('local-models.json');
      if (!isObj(doc) || !Array.isArray(doc.models)) return unknown();
      const id = lmIdOf(e.key);
      const rows = doc.models.filter((m) => m && m.id === id);
      if (rows.length > 1) return unknown();
      return rows.length ? rows[0] : undefined;
    }
    if (e.store === 'behaviour') {
      const id = String(e.key).replace(/^behaviour\./, '');
      const doc = json('behaviour-reviews.json');
      if (!isObj(doc) || !isObj(doc.entries)) return unknown();
      return require('./behaviour-changes').viewOf(own(doc.entries, id) ? doc.entries[id] : undefined);
    }
    if (!owner || !rest.length) return unknown();

    if (e.store === 'agents') {
      const roster = json('agents.json');
      if (!Array.isArray(roster)) return unknown();
      const rows = roster.filter((a) => a && a.name === owner);
      if (rows.length !== 1 || !sameAgentAs(e, rows[0])) return unknown();
      return field(rows[0], rest);
    }

    if (e.store !== 'prefs' || !prefRestorable(e.key)) return unknown();

    if (rest.length === 1) {
      // The account store journals its preferences here: in the install's one journal when its folder is the configured account folder
      // (users.json is read from there, wherever that folder is), else in the journal beside its own users.json.
      const accountDir = path.resolve(dir) === DATA_DIR ? configuredAuthDir() : dir;
      const { users } = JSON.parse(fs.readFileSync(path.join(accountDir, 'users.json'), 'utf8'));
      if (!Array.isArray(users)) return unknown();
      const rows = users.filter((u) => u && u.id === owner);
      if (rows.length !== 1) return unknown();
      const v = field(rows[0], rest);
      return v === null ? undefined : v;
    }

    // These stores can return effective defaults on a missing or unreadable
    // file. Use persisted evidence only. A missing preference with a virtual
    // default is inconclusive; leave it for a later reconciliation.
    let v;
    switch (rest[0]) {
      case 'voice':
        v = field(json('voice-person-prefs.json'), [owner]);
        break;
      case 'research':
        v = field(json('research-prefs.json'), [owner, rest[1]]);
        break;
      case 'notify':
        v = field(json('push/prefs.json'), [owner, ...rest.slice(1)]);
        break;
      default:
        return unknown();
    }
    if (v === undefined || v === null) return unknown();
    return v;
  }
  /** The write the entries announced did not happen (the file could not be written): one line per entry says so, and list(), get()
   *  and Restore skip those entries from then on; the operation's id collector drops them. Never throws. */
  function recordFailure(entries) {
    const ids = (entries || []).filter((e) => e && e.id).map((e) => e.id);
    const scope = als.getStore();
    if (scope && scope._ids) for (const id of ids) { const i = scope._ids.indexOf(id); if (i >= 0) scope._ids.splice(i, 1); }
    try { append(ids.map((id) => ({ failedOf: id, at: now() }))); } catch { /* best effort */ }
  }

  function readAll() {
    let text;
    try { text = fs.readFileSync(_file, 'utf8'); } catch { return []; }
    const out = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      try { const e = JSON.parse(line); if (e && typeof e === 'object') out.push(e); } catch { /* a torn line */ }
    }
    return out;
  }
  const isEntry = (e) => e && !e.marker && typeof e.id === 'string';
  /** Every real entry (no markers, no failure or commit lines) whose write did happen: a pending entry counts once its commit line is there. */
  function liveEntries() {
    const lines = readAll();
    const failed = new Set(lines.filter((e) => e && typeof e.failedOf === 'string').map((e) => e.failedOf));
    const committed = new Set(lines.filter((e) => e && typeof e.commitOf === 'string').map((e) => e.commitOf));
    return lines.filter((e) => isEntry(e) && !failed.has(e.id) && (!e.pending || committed.has(e.id)));
  }

  /** Newest first. `before` is an entry id (older than it) or a time in ms; `filter(entry)` keeps what it returns true for. */
  function list({ limit = 50, before = null, store = null, key = null, user = null, filter = null } = {}) {
    let all = liveEntries();
    if (before !== null && before !== undefined && before !== '') {
      if (/^\d+$/.test(String(before))) all = all.filter((e) => e.at < Number(before));
      else { const i = all.findIndex((e) => e.id === String(before)); if (i >= 0) all = all.slice(0, i); }
    }
    if (store) all = all.filter((e) => e.store === store);
    if (key) all = all.filter((e) => e.key === key || e.key.startsWith(`${key}.`));
    if (user) all = all.filter((e) => (e.who && e.who.user === user) || e.key.startsWith(`prefs.${user}.`));
    if (typeof filter === 'function') all = all.filter(filter);
    const n = Math.max(1, Math.min(500, Number(limit) || 50));
    return all.reverse().slice(0, n);
  }
  function get(id) { return liveEntries().find((e) => e.id === String(id)) || null; }

  // ── The command line writes a marker after its own write ────────────────
  function mark(store, stamp) {
    if (!stamp) return;
    try { append([{ marker: true, store, stamp, at: now() }]); } catch { /* best effort: the worst case is one outside entry */ }
  }
  /** After a store's own write: only the command line (another process) leaves a marker. */
  function afterWrite(store, stamp) { if (current().kind === 'cli') mark(store, stamp); }
  /** Did the command line mark this stamp? sinceMs: only a marker written at or after that time counts (a deletion marker says "gone",
   *  and an old one must not hide a later deletion). */
  function isMarked(store, stamp, sinceMs = 0) {
    try {
      const st = fs.statSync(_file);
      const len = Math.min(st.size, 256 * 1024);
      const fd = fs.openSync(_file, 'r');
      const buf = Buffer.alloc(len);
      try { fs.readSync(fd, buf, 0, len, st.size - len); } finally { fs.closeSync(fd); }
      for (const line of buf.toString('utf8').split('\n')) {
        if (!line.includes('"marker"')) continue;
        try { const m = JSON.parse(line); if (m && m.marker && m.store === store && m.stamp === stamp && !(sinceMs && !(m.at >= sinceMs))) return true; } catch { /* partial first line */ }
      }
    } catch { /* no journal yet */ }
    return false;
  }

  // ── Outside edits: journal + one batched notice per file ────────────────
  const pending = new Map();   // label -> { keys: Map(key -> secret?), firstAt, timer, invalid, lastSentAt }
  function stateOf(label) { let s = pending.get(label); if (!s) { s = { keys: new Map(), firstAt: null, timer: null, invalid: false, lastSentAt: null }; pending.set(label, s); } return s; }
  function schedule(label, s, delay) {
    if (s.timer) return;
    s.timer = _timers.setTimeout(() => { s.timer = null; flush(label); }, delay);
    if (s.timer && typeof s.timer.unref === 'function') s.timer.unref();
  }
  function flush(label) {
    const s = stateOf(label);
    if (!s.keys.size && !s.invalid) return;
    if (s.lastSentAt !== null && now() - s.lastSentAt < NOTICE_GAP_MS) { schedule(label, s, Math.max(1000, NOTICE_GAP_MS - (now() - s.lastSentAt))); return; }
    const text = redactUrlText(noticeText(label, s));
    s.keys = new Map(); s.invalid = false; s.firstAt = null; s.lastSentAt = now();
    sendNotice(label, text);
  }
  function noticeText(label, s) {
    const when = new Date(s.firstAt || now());
    const at = when.toLocaleString('en-US', { hour: 'numeric', minute: '2-digit', month: 'short', day: 'numeric' });
    const who = 'a program on this computer, not your Maestro\'s screens or Maestro';
    const parts = [];
    if (label === FILES_LABEL) {
      // File-level notice: the values are not kept, so there is nothing to restore here: the person checks the files.
      const names = [...s.keys.keys()].slice(0, 8);
      const more = s.keys.size > 8 ? ` and ${s.keys.size - 8} more` : '';
      return `Some of Maestro's protected files were edited by ${who}, at ${at}. Changed: ${names.join(', ')}${more}. The values are not kept in the change history, so check these files if you did not expect this.`;
    }
    if (s.keys.size) {
      const names = [...s.keys.entries()].slice(0, 8).map(([k, secret]) => (secret ? `${k} (an API key or other secret was replaced)` : k));
      const more = s.keys.size > 8 ? ` and ${s.keys.size - 8} more` : '';
      parts.push(`Changed: ${names.join(', ')}${more}.`);
    }
    if (s.invalid) parts.push('The file is not valid JSON right now, so Maestro keeps its own copy of the settings and ignores the file until it is fixed.');
    return `${label} was edited by ${who}, at ${at}. ${parts.join(' ')} You can restore a change in Settings.`;
  }
  function sendNotice(label, text) {
    const payload = { title: 'Settings changed outside your Maestro', body: text, url: '/', tag: `settings-outside-${label}` };
    try {
      if (_notify) { Promise.resolve(_notify(payload)).catch(() => {}); return; }
      Promise.resolve(require('./push').getPush().notify(payload, { adminsOnly: true, kind: 'security' })).catch(() => {});
    } catch { /* no push set up: the journal still has the entries */ }
  }
  /** A store found its file changed by someone else: `changes` is the diff old copy -> new file. Journals it (who.kind "outside")
   *  and queues one notice (collected for 60 s; at most one per file per 10 minutes). Never throws. */
  function noteOutside(store, label, changes, { agents = null } = {}) {
    try {
      const entries = recordChange(store, changes, { actor: { kind: 'outside' }, why: 'file changed outside your Maestro', agents });
      const s = stateOf(label);
      for (const e of entries) s.keys.set(e.key, isSecretKey(e.key, recordFor(store, e.key), store));
      if (entries.length && s.firstAt === null) s.firstAt = now();
      if (entries.length) schedule(label, s, BATCH_MS);
      return entries;
    } catch (e) { console.warn(`[settings-journal] could not journal an outside edit of ${label}: ${e.message}`); return []; }
  }
  /** The changed file could not be parsed: the store keeps its copy. One notice says so. */
  function noteOutsideInvalid(label) {
    try { const s = stateOf(label); if (s.firstAt === null) s.firstAt = now(); s.invalid = true; schedule(label, s, BATCH_MS); } catch { /* ignore */ }
  }
  /** A protected file the hub keeps no per-key journal of (users, connectors, modules, local models, research / voice / push
   *  preferences, behaviour reviews, wallet files) changed and the hub did not write it. One file-level entry (store "files", key
   *  "files/<name>", no values: these files hold secrets and accounts) and the name joins the batched notice. Never throws. */
  function noteOutsideFile(name) {
    try {
      const entry = { id: `sj-${crypto.randomBytes(5).toString('hex')}`, at: now(), who: { kind: 'outside' }, store: 'files', key: `files/${name}`, record: null,
        why: 'file changed outside your Maestro', restorable: false };
      append([entry]);
      const s = stateOf(FILES_LABEL);
      s.keys.set(name, false);
      if (s.firstAt === null) s.firstAt = now();
      schedule(FILES_LABEL, s, BATCH_MS);
      return entry;
    } catch (e) { console.warn(`[settings-journal] could not journal an outside edit of ${name}: ${e.message}`); return null; }
  }

  // ── Restore ─────────────────────────────────────────────────────────────
  // actor: { user, isAdmin, isAdminSession }. The caller (the route) has already checked that this person may touch the entry's
  // store; this function checks the entry and the protection rule.
  function restore(id, actor = {}) {
    const e = get(id);
    if (!e) return { ok: false, status: 404, error: 'No such journal entry.' };
    // An add-on change is put back by lib/addon-setup-tool restoreAddon (it asks the add-on, which takes time); never from this synchronous path.
    if (e.store === 'addons') return { ok: false, status: 400, error: 'An add-on change is put back through the add-on itself, from your own browser session as an admin. It cannot be restored from here.' };
    // A protection with its own screen (the admin two-factor rule, backups, wallet agents and owner, receiver aliases) is never put back
    // from here, whatever an older entry says: those screens ask for the password or a code again.
    if (neverRestorable(e.store, e.key)) return { ok: false, status: 400, error: 'This is a protection with its own screen (it asks for your password or a code), so it cannot be restored from the change history. Change it on that screen.' };
    const own = screenOnly(e.store, e.key);
    if (own) return { ok: false, status: 400, error: `Switching this on or off also installs or stops what it needs, so it cannot be restored from the change history. Change it on its own screen: ${own.screen} (${own.link}).`, screen: own.screen, link: own.link };
    if (!e.restorable) return { ok: false, status: 400, error: isSecretKey(e.key, e.record ? safeById(e.record) : null, e.store) ? 'This one holds a secret, so it is never kept and cannot be restored here. Enter it again where it belongs.' : 'This change cannot be restored from the journal.' };
    // An agent's entry is put back only while it is still the agent the entry was made on (a deleted agent made again under the same name is another agent).
    if (e.store === 'agents' && !sameAgentAs(e, agentRecord(splitKey(e.store, e.key).owner))) {
      if (typeof e.stamp !== 'string' || e.stamp === '') return { ok: false, status: 409, error: 'This is an older entry from before agents were tracked, so it cannot be put back from here. Change the agent on its own screen.' };
      return { ok: false, status: 409, error: 'That agent is no longer the one this change was made on, so it was left as it is.' };
    }
    const record = e.record ? safeById(e.record) : recordFor(e.store, e.key);
    if (needsOwnSession(e.store, e.key, record) && !(actor && actor.isAdminSession)) {
      return { ok: false, status: 403, error: 'This change touches a protection (access, spending, safety or sign-in). Restore it from Settings, signed in as an admin in your own browser.' };
    }
    // A behaviour change the lead may not switch (it spends money or touches security) is put back only by the install's owner.
    if (e.store === 'behaviour') {
      const bc = require('./behaviour-changes');
      const dir = path.dirname(fileOf());
      const mf = path.resolve(dir) === DATA_DIR || !fs.existsSync(path.join(dir, 'manifest.json')) ? bc.MANIFEST_FILE : path.join(dir, 'manifest.json');
      const refused = bc.ownerRefusal(String(e.key).replace(/^behaviour\./, ''), { isOwner: !!(actor && actor.isOwner), manifestFile: mf });
      if (refused) return { ok: false, status: 403, error: refused };
    }
    const io = adapters(e, actor || {});
    if (!io) return { ok: false, status: 400, error: 'This change cannot be restored from the journal.' };
    let cur;
    try { cur = io.read(); } catch (err) { return { ok: false, status: 500, error: `Could not read the current value: ${err.message}` }; }
    // (a local model is a whole record: compared field by field in a fixed key order, not by its JSON text)
    if (!(e.store === 'localmodels' ? lmSame(cur, e.after) : sameValue(cur, e.after))) return { ok: false, status: 409, error: 'It has changed since, so it was left as it is.', current: cur === undefined ? null : cur };
    try {
      const r = withActor({ kind: 'restore', user: actor && actor.user, why: `restored ${e.id}` }, () => io.write(e.before));
      if (r && r.ok === false) return { ok: false, status: 400, error: r.error || 'Could not restore.' };
    } catch (err) { return { ok: false, status: 500, error: `Nothing was restored: ${err.message}` }; }
    return { ok: true, id: e.id, key: e.key, value: e.before === undefined ? null : e.before };
  }
  // ── What each person may see and restore (the routes in server.js call these) ──
  // agents: [{ name, owner, box? }]. An admin sees everything; a member only their own preferences and the agents they own: an agent's
  // entry only when it was recorded with them as the owner AND the agent it was made on is still the current agent of that name.
  const sameOwner = (a, b) => a !== undefined && a !== null && b !== undefined && b !== null && String(a) === String(b);
  function mineEntry(e, user, agents) {
    const name = splitKey('agents', e.key).owner;
    const a = (agents || []).find((x) => x && x.name === name);
    return !!a && sameOwner(a.owner, user) && sameOwner(e.owner, user) && sameAgentAs(e, a);
  }
  // filter(entry): an extra condition (by=lead, since=...) applied before the limit.
  function listFor({ user = null, isAdmin = false, agents = [], limit = 50, before = null, filter = null } = {}) {
    if (isAdmin) return list({ limit, before, filter });
    if (!user) return [];
    return list({ limit, before, filter: (e) => ((e.store === 'prefs' && e.key.startsWith(`prefs.${user}.`)) || (e.store === 'agents' && mineEntry(e, user, agents))) && (typeof filter !== 'function' || filter(e)) });
  }
  /** The ids of entries that were put back (a later "restore" entry says "restored <id>"): the chat's change strip shows "Put back." for them. */
  function restoredIds(sinceMs = 0) {
    const out = new Set();
    for (const e of liveEntries()) {
      if (!e.who || e.who.kind !== 'restore' || e.at < sinceMs) continue;
      const m = /^restored (sj-[0-9a-f]{10})$/.exec(String(e.why || ''));
      if (m) out.add(m[1]);
    }
    return out;
  }
  function restoreFor(id, { user = null, isAdmin = false, isAdminSession = false, isOwner = false, agents = [] } = {}) {
    const e = get(id);
    if (!e) return { ok: false, status: 404, error: 'No such journal entry.' };
    if (!isAdmin) {
      let allowed = false;   // (a member never restores anything else: local models, behaviour, settings and env entries are admin only)
      if (user && e.store === 'prefs') allowed = e.key.startsWith(`prefs.${user}.`);
      else if (user && e.store === 'agents') {
        const rec = recordFor('agents', e.key);
        allowed = mineEntry(e, user, agents) && !!rec && rec.danger === 'everyday' && !needsOwnSession('agents', e.key, rec);
      }
      if (!allowed) return { ok: false, status: 403, error: 'Only an admin can restore this change.' };
    }
    return restore(id, { user, isAdmin, isAdminSession, isOwner });
  }
  function safeById(id) { try { return require('./settings-records').byId(id); } catch { return null; } }
  /** The agent's record now (read from its file), or null. */
  function agentRecord(name) {
    try { return require('./agents').loadAgentsFromDisk().find((x) => x && x.name === name) || null; } catch { return null; }
  }
  /** Is `rec` (the agent's record now) the agent this entry was recorded on? An entry with no stamp (an older line) never matches. */
  function sameAgentAs(e, rec) { return !!rec && typeof e.stamp === 'string' && e.stamp !== '' && e.stamp === agentIdentity(rec); }
  function adapters(e, actor = {}) {
    const { owner, rest } = splitKey(e.store, e.key);
    if (e.store === 'behaviour') {
      // The state file sits beside this journal (the install's own data/ for the install's journal). Written back through lib/behaviour-changes
      // (the same read-change-write as a decision, which journals the restore again).
      const bc = require('./behaviour-changes');
      const id = String(e.key).replace(/^behaviour\./, '');
      const dir = path.dirname(fileOf());
      const stateFile = path.resolve(dir) === DATA_DIR ? bc.STATE_FILE : path.join(dir, 'behaviour-reviews.json');
      return {
        read: () => bc.viewOf(bc.readState(stateFile).entries[id]),
        write: (v) => {
          const r = bc.restoreView(id, v, { stateFile, user: actor && actor.user });
          if (r.ok && id === 'worker-proposals' && stateFile === bc.STATE_FILE) { try { require('./behaviour-review').syncProposalsTask().catch(() => {}); } catch { /* the weekly task catches up at the next change */ } }
          return r;
        },
      };
    }
    if (e.store === 'localmodels') {
      // The registry of lib/local-models: the install's own (getLocalModels) for the install's journal, else the one beside this journal.
      // The write is journaled again (who: restore, why: "restored <id>"), then the proxy's config is rewritten (applyNow writes
      // config.yaml at once, so the file is new when restore returns; apply follows in the background) and the model list is rebuilt in the background.
      // restore() stays synchronous (the route and its callers use its answer at once): apply and discovery are not awaited here.
      const id = lmIdOf(e.key);
      if (!LM_ID_RE.test(id)) return null;
      const lmMod = require('./local-models');
      const dir = path.dirname(fileOf());
      const own = path.resolve(dir) === DATA_DIR;
      const lm = own ? lmMod.getLocalModels() : lmMod.createLocalModels({ dataDir: dir });
      return {
        read: () => lm.models.get(id) || undefined,
        write: (v) => {
          if (v !== undefined && (!isObj(v) || v.id !== id)) return { ok: false, error: 'The saved model record does not match this model.' };
          const was = lm.models.get(id) || undefined;
          const next = v === undefined ? undefined : lmMod.validateModel(v);
          const entries = recordChange('localmodels', [{ key: e.key, before: was, after: next }], { pending: true });
          try { if (v === undefined) lm.models.remove(id); else lm.models.upsert(v); }
          catch (err) { recordFailure(entries); throw err; }
          commit(entries);
          let applied;
          // apply() first asks for the cards and the engines' code, so it would write later; applyNow() writes now with what is known (the file is new when restore returns)
          // and the model list is rebuilt behind it; apply() then runs in the background and rewrites only when what it learned changes the text (the same text is not written again)
          try { lm.applyNow(); applied = Promise.resolve(); } catch (err) { applied = Promise.reject(err); }
          Promise.resolve().then(() => lm.apply()).catch(() => { /* the failure of applyNow above is the one that is reported */ });
          Promise.resolve(applied).catch((err) => console.warn(`[settings-journal] local model ${id} put back, but the proxy config was not rewritten: ${err.message}`))
            .then(() => { if (own) return require('./model-discovery').runDiscovery({ again: true }); return null; })
            .catch(() => {});
          return { ok: true };
        },
      };
    }
    if (e.store === 'modelfiles') return require('./model-files').adapterFor(e, { recordChange, commit, recordFailure });   // remove_file's move into 'removed', put back
    if (e.store === 'localengine') {
      // The llama-server path of lib/local-models (engine_update's switch): put back to the previous path when that file is still there.
      // The registry is the install's own (getLocalModels) for the install's journal, else the one beside this journal (as for 'localmodels').
      const lmMod = require('./local-models');
      const dir = path.dirname(fileOf());
      const lmi = path.resolve(dir) === DATA_DIR ? lmMod.getLocalModels() : lmMod.createLocalModels({ dataDir: dir });
      return require('./engine-update').adapterFor(e, { recordChange, commit, recordFailure }, lmi);
    }
    if (e.store === 'settings') {
      const st = require('./settings');
      // Through lib/settings-apply (restoreSetting): the same validated setter and runtime follow-ups as the original change
      // (setGlobalSetting for the one-value globals, updateSettings + afterSettingsWrite otherwise), never setPath alone.
      return { read: () => st.getPath(e.key), write: (v) => require('./settings-apply').restoreSetting(e.key, v, actor) };
    }
    if (e.store === 'env') {
      // The startup file (lib/env-file): read the line now; put back through the same validated, journaled write as a change made on the
      // page. A value that was not there before (no line) is put back by removing the line.
      const ef = require('./env-file');
      if (!ef.isWritable(e.key)) return null;
      // (actor.envFile: a test's own file; the routes never pass it)
      const file = actor && typeof actor.envFile === 'string' ? actor.envFile : undefined;
      return {
        read: () => { const r = ef.read({ file }).rows.find((x) => x.key === e.key); return r && r.value !== null ? r.value : undefined; },
        write: (v) => { const r = require('./settings-apply').setEnv(e.key, v === undefined ? '' : v, { file, journal: { recordChange, commit, recordFailure } }); return r.ok ? { ok: true } : { ok: false, error: r.error }; },
      };
    }
    if (e.store === 'agent-mail') {
      // A mailbox setting (lib/agent-mail): read as the store holds it now; put back through the same validator and history write as a
      // change made on the page (lib/agent-mail/settings putBack), so a value that would not be valid now is refused in plain words.
      const am = require('./agent-mail/settings');
      if (!owner || rest.length !== 1 || !am.FIELDS.includes(rest[0])) return null;
      // (actor.agentMail: a test's own mailbox service; the routes never pass it)
      const svc = () => (actor && actor.agentMail) || require('./agent-mail').getAgentMail();
      return {
        read: () => { const v = svc().store.mailboxPublic(owner)[am.PUBLIC_KEY[rest[0]]]; return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); },
        write: (v) => {
          if (v === undefined) return { ok: false, error: 'There was no value before, so there is nothing to put back.' };
          // the line carries who the agent was and which sign-in it was made under: Undo is refused when either is not the same now
          const r = am.putBack(svc().store, owner, rest[0], v, { journal: { recordChange, commit, recordFailure }, expect: { identity: e.mbxIdentity, gen: e.mbxGen } });
          return r.ok ? { ok: true } : { ok: false, error: r.error };
        },
      };
    }
    if (e.store === 'agents') {
      const ag = require('./agents');
      if (!owner || !rest.length) return null;
      // Through updateAgentField with the same guards and follow-ups as PATCH /api/agents/:name (lib/settings-apply restoreAgentField).
      return { read: () => ag.readAgentValue(owner, rest.join('.')), write: (v) => require('./settings-apply').restoreAgentField(owner, rest.join('.'), v, actor) };
    }
    if (e.store === 'prefs' && owner && rest.length >= 2 && prefRestorable(e.key)) {
      // The preferences that have their own files are restored through their own setters (which journal the restore again).
      if (rest[0] === 'research') {
        const rp = require('./research-prefs').getResearchPrefs();
        return rest[1] === 'choice'
          ? { read: () => rp.choiceOf(owner), write: (v) => { if (v === undefined) return { ok: false, error: 'There was no value before, so there is nothing to put back.' }; rp.setChoice(owner, v); return { ok: true }; } }
          : { read: () => rp.alwaysLevelOf(owner), write: (v) => { if (v === undefined) return { ok: false, error: 'There was no value before, so there is nothing to put back.' }; rp.setAlwaysLevel(owner, v); return { ok: true }; } };
      }
      if (rest[0] === 'voice') {
        const vp = require('./voice-person-prefs').getVoicePersonPrefs();
        return { read: () => vp.interruptReminder(owner), write: (v) => { if (typeof v !== 'boolean') return { ok: false, error: 'There was no value before, so there is nothing to put back.' }; vp.setInterruptReminder(owner, v); return { ok: true }; } };
      }
      if (rest[0] === 'notify') {
        const np = require('./notify-prefs').getNotifyPrefs();
        if (rest[1] === 'default') return { read: () => np.get(owner).default[rest[2]], write: (v) => { if (v === undefined) return { ok: false, error: 'There was no value before, so there is nothing to put back.' }; np.setDefault(owner, { [rest[2]]: v }); return { ok: true }; } };
        const agent = rest[2], kind = rest[3];
        return { read: () => { const a = np.get(owner).agents[agent]; return a ? a[kind] : undefined; }, write: (v) => { np.setAgent(owner, agent, { [kind]: v === undefined ? null : v }); return { ok: true }; } };
      }
      return null;
    }
    if (e.store === 'prefs') {
      const au = require('./auth').getAuth();
      if (!owner || rest.length !== 1) return null;
      return {
        read: () => { const u = au.getUser(owner); return u && u[rest[0]] !== null ? u[rest[0]] : undefined; },
        write: (v) => (v === undefined ? { ok: false, error: 'There was no value before, so there is nothing to put back.' } : au.setPrefs(owner, { [rest[0]]: v })),
      };
    }
    return null;
  }

  return {
    append, recordChange, commit, reconcile, recordFailure, list, get, restore, listFor, restoreFor, restoredIds, mark, afterWrite, isMarked, noteOutside, noteOutsideInvalid, noteOutsideFile, flush, fileOf,
    /** Tests: another clock, timers or notice function. */
    configure(o = {}) { if (o.clock) _clock = o.clock; if (o.timers) _timers = o.timers; if (o.notify !== undefined) _notify = o.notify; if (o.file) _file = o.file; },
    _pending: pending,
  };
}

// One journal for everything: this install's data/settings-journal.jsonl. A store whose folder is the hub's configured account folder
// (lib/auth resolveAuthDir: HUB_AUTH_DIR, else data/) journals there, wherever that folder is, so history, Restore and reconcile see
// every entry. Only a store made with another (explicit, test) folder keeps its own journal beside it.
const instances = new Map();
const DATA_DIR = path.join(__dirname, '..', 'data');
/** The real path of a folder, also for one that does not exist yet (the nearest existing parent's real path plus the rest). */
function realFolder(p) {
  let cur = path.resolve(String(p)); const rest = [];
  for (let i = 0; i < 64; i++) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); } catch { /* go one up */ }
    const up = path.dirname(cur);
    if (up === cur) break;
    rest.push(path.basename(cur)); cur = up;
  }
  return path.resolve(String(p));
}
/** True when two paths are the same folder (by real path, so a link or a second spelling counts). */
function sameFolder(a, b) { return realFolder(a) === realFolder(b); }
// The same, but the install's own data/ is judged by its parent's real path (data/ itself is never looked at): used on every journal
// lookup, where a read of data/ by a process that only needs another folder would be a surprise. A data/ that is itself a link is
// found by sameFolder (the watch start), not here.
let dataReal = null;
function realLoose(p) {
  if (path.resolve(p) === DATA_DIR) {
    if (!dataReal) dataReal = path.join(realFolder(path.dirname(DATA_DIR)), 'data');
    return dataReal;
  }
  return realFolder(p);
}
const sameFolderLoose = (a, b) => realLoose(a) === realLoose(b);
function configuredAuthDir() {
  return require('./auth').resolveAuthDir();   // throws when the .env cannot be read: never a guess at another folder
}
function journalDirFor(dataDir) {
  if (path.resolve(dataDir) === DATA_DIR) return DATA_DIR;
  return sameFolderLoose(dataDir, configuredAuthDir()) ? DATA_DIR : dataDir;
}
function forDir(dataDir) {
  const f = path.join(journalDirFor(dataDir), 'settings-journal.jsonl');
  let j = instances.get(f);
  if (!j) { j = createJournal({ file: f }); instances.set(f, j); }
  return j;
}
const def = forDir(DATA_DIR);

/** The data folder a preference file belongs to: its own folder, or the one above when it sits in data/push/. */
function prefsDir(file) {
  const d = path.dirname(String(file));
  return path.basename(d) === 'push' ? path.dirname(d) : d;
}
/** The setters of research-prefs, notify-prefs and voice-person-prefs journal their change BEFORE they write, with this: changes is
 *  [{ key: "prefs.<user>.<store>.<field>", before, after }]. Throws (the setter then writes nothing) when the journal cannot be written. */
function recordPrefs(file, changes) {
  if (!changes || !changes.length) return [];
  try { return forDir(prefsDir(file)).recordChange('prefs', changes); }
  catch (e) { throw new Error(`Nothing was changed: the change journal could not be written (${e.message}).`); }
}
/** The two-phase way a preference setter writes: journals `changes` as pending entries (nobody sees them yet), runs writeFn (the file
 *  write), then commits them; when writeFn throws the entries are marked failed (list and Restore skip them) and the error propagates,
 *  so a setter never reports a change that was not written. Returns writeFn's result. */
function journaledWrite(file, changes, writeFn, store = 'prefs') {
  const j = forDir(prefsDir(file));
  let entries = [];
  if (changes && changes.length) {
    try { entries = j.recordChange(store, changes, { pending: true }); }
    catch (e) { throw new Error(`Nothing was changed: the change journal could not be written (${e.message}).`); }
  }
  let r;
  try { r = writeFn(); }
  catch (e) { if (entries.length) j.recordFailure(entries); throw e; }
  if (entries.length) j.commit(entries);
  return r;
}

/** Who an agent is beyond its name: its box id, or its name for an agent from before box ids (the same as lib/agents identityOf).
 *  An agent deleted and made again under the same name has another box id. null for no agent. */
function agentIdentity(rec) { return rec && rec.name ? (rec.box ? `box:${rec.box}` : `name:${rec.name}`) : null; }
/** { [agent name]: { stamp, owner } } for the agents in these lists (the first list that has the name wins): what an agent entry records. */
function agentMetaOf(...lists) {
  const m = {};
  for (const l of lists) {
    for (const a of Array.isArray(l) ? l : []) {
      if (!a || typeof a !== 'object' || typeof a.name !== 'string' || m[a.name]) continue;
      m[a.name] = { stamp: agentIdentity(a), owner: a.owner !== undefined && a.owner !== null && a.owner !== '' ? String(a.owner) : null };
    }
  }
  return m;
}

// ── A stamp watch of the other protected files ────────────────────────────
// These files hold accounts, connectors, modules, wallet data and preferences. The hub journals the keys of some of them through their
// stores; for all of them a once-a-minute stamp watch notices a change the hub did not make (an interpreter or a program writing the
// file) and journals it as a file-level "outside" entry without values; the names join one batched notice. The hub's own writes must not
// trigger it: a hook on the file writes of this process (rename, write, append, copy) records the stamp the hub's write left (ownWrite).
// auth.db is left out (sqlite changes it all the time). The settings and agents files have their own per-key detection above.
const WATCH_FILES = ['users.json', 'connectors.json', 'modules.json', 'local-models.json', 'research-prefs.json', 'voice-person-prefs.json', 'push/prefs.json', 'behaviour-reviews.json'];
const WATCH_WALLET = /^wallet-.+/;
// The hub's own temp and backup copies of a wallet file (wallet-x.json.tmp, wallet-x.json.<pid>.tmp, .bak, ~) are never tracked: a file is
// written as a temp copy and renamed, and the copy is not a protected file of its own.
const TEMP_VARIANT = /\.(tmp|bak|temp|old|orig|swp)(?![a-z])|~$/i;
const isWalletFile = (n) => WATCH_WALLET.test(n) && !TEMP_VARIANT.test(n);
const fileStamp = (f) => { try { const s = fs.statSync(f); return `${s.mtimeMs}:${s.size}:${s.ino}`; } catch { return null; } };
// A watcher is { covers(path), pre(path), post(path) }: pre runs right BEFORE this process writes (or deletes) a covered file, post right
// after it succeeded.
const watchers = new Set();
const GONE = 'gone';   // the stamp a command-line deletion marker carries
function watchTargets(dataDir) {
  const out = WATCH_FILES.map((n) => path.join(dataDir, ...n.split('/')));
  try { for (const n of fs.readdirSync(dataDir)) if (isWalletFile(n)) out.push(path.join(dataDir, n)); } catch { /* no data folder yet */ }
  return out;
}
// The command line's marker lines and the watch share one journal for the install's data/ and a moved account folder; the moved
// folder's markers carry a prefix so users.json there is not taken for data/users.json.
// (a folder with its own journal beside it has no clash, so no prefix).
const markLabel = (root) => (journalDirFor(root) === DATA_DIR && !sameFolderLoose(root, DATA_DIR) ? 'account/' : '');
const relIn = (root, f) => path.relative(root, f).split(path.sep).join('/');
const coversIn = (root) => (f) => { const rel = relIn(root, f); return WATCH_FILES.includes(rel) || (!rel.includes('/') && isWalletFile(rel)); };
/** Tells the watchers that this process is about to touch (phase "pre") or just touched (phase "post") a file. Never throws. */
function hubTouched(file, phase) {
  try {
    if (typeof file !== 'string' && !(file instanceof URL)) return;
    const f = path.resolve(file instanceof URL ? require('url').fileURLToPath(file) : file);
    for (const w of watchers) if (w.covers(f)) w[phase](f);
  } catch { /* best effort */ }
}
/** The hub wrote (or deleted) this file itself: the watch takes its stamp as the hub's. Never throws; ignores every file the watch does not cover. */
function ownWrite(file) { hubTouched(file, 'post'); }
let hooked = false;
function installOwnWriteHook() {
  if (hooked) return;
  hooked = true;
  // srcIdx (a rename): the source path goes away by the hub's hand too, so it is recorded as the hub's as well.
  const wrap = (obj, name, destIdx, kind, srcIdx = -1) => {
    const orig = obj[name];
    if (typeof orig !== 'function' || orig.__sjHooked) return;
    const pre = (a) => { hubTouched(a[destIdx], 'pre'); if (srcIdx >= 0) hubTouched(a[srcIdx], 'pre'); };
    const post = (a) => { ownWrite(a[destIdx]); if (srcIdx >= 0) ownWrite(a[srcIdx]); };
    let w;
    if (kind === 'sync') w = function (...a) { pre(a); const r = orig.apply(this, a); post(a); return r; };
    else if (kind === 'promise') w = function (...a) { pre(a); return orig.apply(this, a).then((r) => { post(a); return r; }); };
    else w = function (...a) {
      pre(a);
      const i = a.length - 1;
      if (typeof a[i] === 'function') { const cb = a[i]; a[i] = function (...r) { if (!r[0]) post(a); return cb.apply(this, r); }; }
      return orig.apply(this, a);
    };
    w.__sjHooked = true;
    obj[name] = w;
  };
  wrap(fs, 'renameSync', 1, 'sync', 0); wrap(fs, 'writeFileSync', 0, 'sync'); wrap(fs, 'appendFileSync', 0, 'sync'); wrap(fs, 'copyFileSync', 1, 'sync');
  wrap(fs, 'rename', 1, 'callback', 0); wrap(fs, 'writeFile', 0, 'callback'); wrap(fs, 'appendFile', 0, 'callback'); wrap(fs, 'copyFile', 1, 'callback');
  // A deletion by the hub is the hub's own change (the stamp becomes "gone" and that is what the watch expects next).
  wrap(fs, 'unlinkSync', 0, 'sync'); wrap(fs, 'rmSync', 0, 'sync'); wrap(fs, 'unlink', 0, 'callback'); wrap(fs, 'rm', 0, 'callback');
  if (fs.promises) {
    wrap(fs.promises, 'rename', 1, 'promise', 0); wrap(fs.promises, 'writeFile', 0, 'promise'); wrap(fs.promises, 'appendFile', 0, 'promise'); wrap(fs.promises, 'copyFile', 1, 'promise');
    wrap(fs.promises, 'unlink', 0, 'promise'); wrap(fs.promises, 'rm', 0, 'promise');
  }
}
/** The command line (another process) marks its own writes to the protected files, like the marker lines of settings and agents: after a
 *  write the file's new stamp goes into the journal as { marker, store: "files/<name>", stamp }, so the running hub's watch does not
 *  report it as outside. Returns { stop }. */
function startCliMarking({ dataDir = DATA_DIR } = {}) {
  installOwnWriteHook();
  const j = forDir(dataDir);
  const root = path.resolve(dataDir);
  // A deletion leaves the marker too, with the stamp "gone" (the running hub's watch compares the time of the marker, see isMarked).
  const lab = markLabel(root);
  const w = { covers: coversIn(root), pre() {}, post(f) { j.mark(`files/${lab}${relIn(root, f)}`, fileStamp(f) || GONE); } };
  watchers.add(w);
  return { stop() { watchers.delete(w); } };
}
/** Starts the watch on a data folder. intervalMs 0 starts no timer (tests call tick()). Returns { tick, stop }. The first look is the
 *  baseline: a file that is already different from its last stamp when the hub starts is not reported. */
function startWatch({ dataDir = DATA_DIR, intervalMs = 60 * 1000 } = {}) {
  installOwnWriteHook();
  const j = forDir(dataDir);
  const last = new Map();   // file -> the stamp the watch last observed (a look, or the hub's own write)
  const root = path.resolve(dataDir);
  const lab = markLabel(root);
  // One look at a file: a stamp that is not the last observed one is an outside edit (journaled, with the notice) unless the command
  // line marked it. Used by the once-a-minute tick AND right before the hub's own write (pre): an outside edit that the tick has not
  // seen yet is recorded first, so the hub's write cannot hide it.
  const baselined = new Set();   // files a look or the first look saw as there: only those can "vanish" as an outside change
  const seenAt = new Map();      // file -> when it was last seen there (a command-line deletion marker must be newer than that)
  function look(f) {
    const cur = fileStamp(f);
    const prev = last.has(f) ? last.get(f) : null;
    if (cur !== null) { baselined.add(f); seenAt.set(f, Date.now()); }
    if (cur === prev) return;
    last.set(f, cur);
    const rel = relIn(root, f);
    if (cur === null && !baselined.has(f)) { last.delete(f); return; }   // vanished, and no look ever saw it (the hub's own temp copy, a rename): nothing to report
    if (cur !== null ? j.isMarked(`files/${lab}${rel}`, cur) : j.isMarked(`files/${lab}${rel}`, GONE, seenAt.get(f) || 0)) return;   // the command line's own write or deletion
    j.noteOutsideFile(lab + rel);   // the moved account folder's entries carry account/ like its markers
  }
  // after the hub's own write (or deletion) the stamp is the hub's; a file the hub just wrote is also seen as there (so an outside deletion before the next tick is reported)
  const w = {
    covers: coversIn(root),
    pre: look,
    post(f) {
      const stamp = fileStamp(f);
      last.set(f, stamp);
      if (stamp !== null) {
        baselined.add(f);
        seenAt.set(f, Date.now());
      }
    },
  };
  watchers.add(w);
  for (const f of watchTargets(dataDir)) { const st = fileStamp(f); last.set(f, st); if (st !== null) { baselined.add(f); seenAt.set(f, Date.now()); } }
  function tick() { for (const f of new Set([...watchTargets(dataDir), ...last.keys()])) look(f); }
  let timer = null;
  if (intervalMs > 0) { timer = setInterval(() => { try { tick(); } catch { /* the next look tries again */ } }, intervalMs); if (timer.unref) timer.unref(); }
  return { tick, stop() { if (timer) clearInterval(timer); watchers.delete(w); } };
}

/** Starts the watch on each folder once: folders that are the same by real path (a link, a second spelling) are watched one time.
 *  Returns the list of watches started ({ tick, stop }). */
function startWatches(dirs, opts = {}) {
  const seen = []; const out = [];
  for (const d of dirs) {
    if (!d || seen.some((s) => sameFolder(s, d))) continue;
    seen.push(d);
    out.push(startWatch({ ...opts, dataDir: d }));
  }
  return out;
}

module.exports = {
  ...def, createJournal, forDir, startWatches, sameFolder, diff, diffAgents, withActor, withActorCollect, enterActor, current, bindRequest,
  recordPrefs, viewEntry, displayValue, prefRestorable, UNDO_MS,
  agentIdentity, agentMetaOf, neverRestorable, scrubText, redactUrls, redactUrlText, startWatch, startCliMarking, ownWrite, journaledWrite,
  isSecretKey, isSecretName, stripSecrets, recordFor, needsOwnSession, same,
  MAX_VALUE_BYTES, MAX_FILE_BYTES, BATCH_MS, NOTICE_GAP_MS, KINDS, SECRET_PATTERNS,
};
