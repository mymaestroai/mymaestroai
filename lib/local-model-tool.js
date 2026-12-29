'use strict';
// The lead's local models tool: local_model { action: list | add | edit | enable | disable | remove | fetch | files | remove_file | engine_update }. A sibling of change_setting
// (lib/settings-tool): offered in exactly the same turns (the flagged lead's own turn, depth 0, started by the person typing), and only
// for an admin. It edits the model registry in data/local-models.json through lib/local-models (getLocalModels(): the running hub's
// own instance, so its in-memory cache stays right), never by writing the file.
//
//   list     the entries' metadata (id, name, engine, ctx, ttl, enabled, and the program's or model file's base name): no card; never the
//            command, arguments or environment (they can hold credentials, and the answer goes to the lead's model provider)
//   files    the models folder's files (lib/model-files): name, size, which local model uses it, or 'not used': no card
//   fetch    downloads model files from a public Hugging Face repository (lib/model-fetch lists and picks the files; a card shows the
//            repository, files, sizes, folder and free space; Confirm starts lib/model-fetch.js as a background job; when it ends the hub
//            registers the model if an id was given: lib/model-files jobFinished, called from lib/jobs _finish)
//   remove_file  moves a file no local model uses into the hub's own '.removed' folder inside the models folder (a card; kept removedKeepDays days; Undo)
//   engine_update  moves the local engine (llama.cpp's llama-server) to the newest release: reads the running build and the newest release
//            (lib/engine-update), shows a card (running build, release and commit, folder, disk space, expected time, what happens), and on
//            Confirm runs lib/engine-update.js as a background job (builds beside the running engine, smoke-tests every enabled llama.cpp
//            model); when the job ends the hub switches when no local request is in flight (journal store 'localengine', Undo in the chat)
//   others   ALWAYS a card (hub-built ask_user, fixed buttons Confirm / Cancel, adminOnly, only the person who asked can answer) that
//            shows the whole entry (the full command or model file); never at once, also in a clean typed turn. A tainted or voice
//            turn gets the same card. Nothing changes until Confirm.
// The tool is also offered in the lead's own hub-started turns (HUB_ORIGINS: a scheduled task it set, a hand-off report, a job notice or
// report). Nobody typed those turns, so the card is for the install's owner (ownerPerson) and the journal's user is the owner; the card
// and everything after Confirm are the same. Refused: a member's turn, a typed turn from a program's API token (list stays allowed),
// consultations and every other origin.
// After Confirm: the offer and the person (still an admin, or the owner) are checked again, the entry is read again (changed since the card: ONE new
// card), then the change is journaled (store "localmodels", as made by the lead), written, the llama-swap config is rewritten (the
// running proxy watches it) and the model list is refreshed in the background.
//
// Checks beyond validateModel (the Local models page's own rules, kept as they are): no control characters in any text, a command's
// program is an absolute path to an existing executable file, a model file is an absolute path to an existing file. These only refuse
// obvious mistakes; they are not a sandbox (the admin decides what runs, on the card).
const fs = require('fs');
const path = require('path');
const settingsToolLib = require('./settings-tool');
const recommendArgs = require('./recommend-args');
const cardReason = require('./card-reason');   // the required reason of every change (shown on the card)

const TOOL_NAME = 'local_model';
const OPTIONS = ['Confirm', 'Cancel'];
/** The card's recommend object from the agent's recommend / recommend_why (null when it gave none). */
function recFor(args, yesLabel, noLabel) { return recommendArgs.forCard(args, { yes: 'Confirm', no: 'Cancel', options: OPTIONS, yesLabel, noLabel, fixed: true }); }
const ACTIONS = ['list', 'add', 'edit', 'enable', 'disable', 'remove', 'fetch', 'files', 'remove_file', 'engine_update'];
const { UNDO_NOTE, JOURNAL_WHY } = settingsToolLib;
const STORE = 'localmodels';
const PAGE_LINK = '[Open Local models](/local-models)';
const NOT_OFFERED = 'Local models can only be changed in a turn the person you work for started by typing their own message, or in your own scheduled tasks, hand-off reports and job notices.';
const ADMIN_ONLY = `Not changed: only an admin can add or change local models. They are on the Local models page: ${PAGE_LINK}`;
const NO_UNDO = 'It is saved, but it cannot be undone from the chat because it holds an environment value or a credential; it can be changed back the same way or on the Local models page.';
const HUB_ORIGINS = ['schedule', 'hand_off_report', 'job_notice', 'job_report'];   // the hub-started turns of the lead's own work that may raise a card, for the owner
const TOKEN_REFUSED = 'Not changed: local models cannot be changed from a program\'s API token. Ask in the chat.';
const NO_OWNER = 'Not changed: this Maestro has no owner account to act for.';
const MODEL_FIELDS = ['name', 'engine', 'path', 'mmproj', 'draft', 'draftArgs', 'ctx', 'ngl', 'maxOutput', 'ttl', 'aliases', 'extraArgs', 'cmd', 'env', 'notes', 'enabled', 'effort', 'gpu'];

const DESCRIPTION = 'Add, edit, enable, disable or remove a local model (one served on this computer through the hub\'s llama-swap proxy, used by agents as local/<id>), or list them. '
  + 'Only for an admin, in a turn they typed, and in your own scheduled tasks, hand-off reports and job notices (the card is then for the owner of this Maestro). list needs nothing else. add needs id and model {engine, and path (llama.cpp: a .gguf file; ninfer: a .ninfer file) or cmd (engine command: the full command, with ${PORT} where the port goes)}; '
  + 'edit gives only the fields to change; enable, disable and remove need only the id. Every change shows the owner a card with the whole entry and waits for Confirm: say what you asked for, never claim it is done before the answer. '
  + 'fetch downloads model files from a public Hugging Face repository (repo "owner/name") into the models folder: give files (exact file names) or quant (a label such as Q4_K_M: every .gguf with it in its name, all parts of a split file), and optionally id (and name) to add it as local/<id> when the download is done. Only .gguf and .ninfer files are fetched (a split file needs every part), each is checked against the SHA-256 Hugging Face publishes, and nothing starts without room on the disk. It shows the owner a card (repository, files and sizes, destination folder, free space) and, on Confirm, runs as a background job; you get the usual job notice when it ends. '
  + 'files lists the models folder (name, size, which local model uses it or "not used"): no card. remove_file {file} moves a file no local model uses into the .removed folder inside the models folder (a card; the name is as files shows it, or a bare file name when only one file has it; it is kept 7 days, then deleted, and Undo puts it back; a link is never followed). add of a model file larger than the free graphics memory adds "--fit on" itself when this computer\'s llama-server supports it, and says so. '
  + 'engine_update moves the local engine (llama.cpp\'s llama-server) to the newest release: it needs only a reason, shows the owner a card (running build, newest release and its commit, folder, disk space, expected time) and, on Confirm, builds the release beside the running one as a background job, tests it with every enabled llama.cpp model, and switches when no local model is busy (Undo switches back; the previous build is kept until the next update). '
  + 'model.gpu picks the graphics card (list shows the cards: number, name, UUID; "automatic" clears it): models on different cards stay loaded at the same time, the others take turns. '
  + 'Never write data/local-models.json or the llama-swap config yourself. Every action but list and files needs a reason: one sentence on why, shown to the person on the card. '
  + recommendArgs.SENTENCE;
/** Is the tool offered in this hub-started turn? The lead's own turn, depth 0, not a temporary worker or a tiger team
 *  member, one of HUB_ORIGINS, not a member's. Checked when the tool list is built and again at call time. */
function hubTurnOffered({ agentName, depth = 0, virtual = false, tigerTeam = false, turn = null, leads = [], member = false } = {}) {
  if (!agentName || depth !== 0 || virtual || tigerTeam || member === true) return false;
  if (!Array.isArray(leads) || !leads.includes(agentName)) return false;
  if (!turn || typeof turn !== 'object' || !turn.origin) return false;
  return HUB_ORIGINS.includes(turn.origin.kind) && turn.origin.member !== true;
}
const MODEL_PROPS = {
  name: { type: 'string', description: 'the name shown in lists' },
  engine: { type: 'string', enum: ['llama.cpp', 'ninfer', 'command'], description: 'llama.cpp (GGUF file), ninfer (.ninfer file) or command (your own server command)' },
  path: { type: 'string', description: 'llama.cpp, ninfer: absolute path to the model file' },
  mmproj: { type: 'string', description: 'llama.cpp: absolute path to the vision projector file' },
  draft: { type: 'string', description: 'llama.cpp: absolute path to a draft model for speculative decoding' },
  draftArgs: { type: 'string', description: 'llama.cpp: extra arguments for the draft model' },
  ctx: { type: 'integer', description: 'context length in tokens (0 = the engine default)' },
  ngl: { type: 'integer', description: 'llama.cpp: layers on the GPU (default 99)' },
  maxOutput: { type: 'integer', description: 'largest answer in tokens (0 = no limit set)' },
  effort: { type: 'string', enum: ['default', 'low', 'medium', 'high', 'xhigh', 'max'], description: 'reasoning effort used when a call names none (workers and agents alike; an agent\'s own setting or a worker\'s effort wins): low, medium, high, xhigh, max; default or empty = the model\'s own. A model that spends its whole answer on thinking needs medium or low' },
  ttl: { type: 'integer', description: 'seconds idle before it is unloaded (0 = never; leave it out or null for the proxy default)' },
  aliases: { type: 'array', items: { type: 'string' }, description: 'other names the model answers to' },
  extraArgs: { type: 'string', description: 'extra arguments for the engine' },
  cmd: { type: 'string', description: 'engine command: the full command line; must contain ${PORT}; its program is an absolute path' },
  env: { type: 'array', items: { type: 'string' }, description: 'environment lines NAME=value' },
  gpu: { type: 'string', description: 'which graphics card it runs on: automatic, or a card by its name, number or UUID as list shows them; models on different cards stay loaded at the same time' },
  notes: { type: 'string', description: 'a short note' },
  enabled: { type: 'boolean', description: 'add: false adds it switched off (default true)' },
  refusalsRemoved: { type: 'boolean', description: 'true when this model has had its ability to refuse removed, false when it has not; overrides what its name suggests' },
};
const PARAMETERS = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ACTIONS, description: 'list: the local models; add, edit, enable, disable, remove: one model, with the person\'s confirm on a card; fetch: download model files from Hugging Face (a card); files: the models folder\'s files and which model uses each; remove_file: move a file no model uses into the removed folder (a card); engine_update: update llama.cpp\'s llama-server to the newest release (a card, a background build, a switch when no model is busy)' },
    id: { type: 'string', description: 'the model id (agents use it as local/<id>): letters, digits, dot, dash, underscore; fetch: optional, adds the downloaded model under this id when it is done' },
    model: { type: 'object', properties: MODEL_PROPS, description: 'add: the new entry; edit: only the fields to change' },
    repo: { type: 'string', description: 'fetch: the Hugging Face repository, owner/name (public repositories only)' },
    files: { type: 'array', items: { type: 'string' }, description: 'fetch: the exact file names in the repository (.gguf or .ninfer), as the repository lists them; or give quant' },
    quant: { type: 'string', description: 'fetch: a quantisation label such as Q4_K_M: every .gguf whose name contains it (all parts of a split file); or give files' },
    name: { type: 'string', description: 'fetch: the name shown in lists for the model added under id' },
    file: { type: 'string', description: 'remove_file: the file as files shows it (relative to the models folder)' },
    reason: { type: 'string', description: `add, edit, enable, disable, remove, fetch, remove_file, engine_update: ${cardReason.REASON_DESCRIPTION}` },
    ...recommendArgs.yesNoProps('add, edit, enable, disable, remove, fetch, remove_file, engine_update:'),
  },
  required: ['action'],
};
/** The tool's zod shape for the Claude client path (the caller passes its own z). */
function zodShape(z) {
  const P = MODEL_PROPS;
  return {
    action: z.enum(ACTIONS).describe(PARAMETERS.properties.action.description),
    id: z.string().optional().describe(PARAMETERS.properties.id.description),
    model: z.object({
      name: z.string().optional().describe(P.name.description),
      engine: z.enum(['llama.cpp', 'ninfer', 'command']).optional().describe(P.engine.description),
      path: z.string().optional().describe(P.path.description),
      mmproj: z.string().optional().describe(P.mmproj.description),
      draft: z.string().optional().describe(P.draft.description),
      draftArgs: z.string().optional().describe(P.draftArgs.description),
      ctx: z.number().int().optional().describe(P.ctx.description),
      ngl: z.number().int().optional().describe(P.ngl.description),
      maxOutput: z.number().int().optional().describe(P.maxOutput.description),
      effort: z.enum(['default', 'low', 'medium', 'high', 'xhigh', 'max']).optional().describe(P.effort.description),
      ttl: z.number().int().nullable().optional().describe(P.ttl.description),
      aliases: z.array(z.string()).optional().describe(P.aliases.description),
      extraArgs: z.string().optional().describe(P.extraArgs.description),
      cmd: z.string().optional().describe(P.cmd.description),
      env: z.array(z.string()).optional().describe(P.env.description),
      gpu: z.string().optional().describe(P.gpu.description),
      notes: z.string().optional().describe(P.notes.description),
      enabled: z.boolean().optional().describe(P.enabled.description),
      refusalsRemoved: z.boolean().optional().describe(P.refusalsRemoved.description),
    }).optional().describe(PARAMETERS.properties.model.description),
    repo: z.string().optional().describe(PARAMETERS.properties.repo.description),
    files: z.array(z.string()).optional().describe(PARAMETERS.properties.files.description),
    quant: z.string().optional().describe(PARAMETERS.properties.quant.description),
    name: z.string().optional().describe(PARAMETERS.properties.name.description),
    file: z.string().optional().describe(PARAMETERS.properties.file.description),
    reason: z.string().optional().describe(PARAMETERS.properties.reason.description),
    ...recommendArgs.zodProps(z, PARAMETERS.properties),
  };
}

// ── Checks that only refuse obvious mistakes (the page's rules stay validateModel's) ─────────────────
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
/** The first string (in a value, an array or an object) holding a control character, as "field", or null. */
function controlIn(v, where) {
  if (typeof v === 'string') return CONTROL_RE.test(v) ? where : null;
  if (Array.isArray(v)) { for (const x of v) { const r = controlIn(x, where); if (r) return r; } return null; }
  if (v && typeof v === 'object') { for (const [k, x] of Object.entries(v)) { const r = controlIn(x, k); if (r) return r; } }
  return null;
}
/** Shell-like words of a command line ('…', "…" and \ quoting): enough to find its program. */
function words(cmd) {
  const out = []; let cur = '', has = false, q = null;
  const s = String(cmd || '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q === "'") { if (c === "'") q = null; else cur += c; continue; }
    if (q === '"') { if (c === '"') q = null; else if (c === '\\' && i + 1 < s.length) cur += s[++i]; else cur += c; continue; }
    if (c === "'" || c === '"') { q = c; has = true; continue; }
    if (c === '\\' && i + 1 < s.length) { cur += s[++i]; has = true; continue; }
    if (/\s/.test(c)) { if (has || cur) out.push(cur); cur = ''; has = false; continue; }
    cur += c;
  }
  if (has || cur) out.push(cur);
  return out;
}
/** The program a command runs: the first word after an optional leading env and its NAME=value words (also without env). */
function programOf(cmd) {
  const w = words(cmd);
  let i = 0;
  if (w[i] === 'env' || /^\/(usr\/)?bin\/env$/.test(w[i] || '')) i++;
  while (i < w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[i])) i++;
  return w[i] || '';
}
function isExecutableFile(p) {
  try { if (!fs.statSync(p).isFile()) return false; fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
}
function isFile(p) { try { return fs.statSync(p).isFile(); } catch { return false; } }
function lstatOf(p) { try { return fs.lstatSync(p); } catch { return null; } }
/** Plain words for a record that cannot run as written, or null. */
function runnableProblem(rec) {
  if (rec.engine === 'command') {
    const prog = programOf(rec.cmd);
    if (!prog) return 'the command is empty.';
    if (!path.isAbsolute(prog)) return `the command's program "${prog}" must be an absolute path (for example /usr/local/bin/${path.basename(prog)}).`;
    if (!isExecutableFile(prog)) return `the command's program ${prog} is not an executable file on this computer.`;
    return null;
  }
  if (!path.isAbsolute(rec.path)) return `the model file "${rec.path}" must be an absolute path.`;
  if (!isFile(rec.path)) return `the model file ${rec.path} is not a file on this computer.`;
  return null;
}

const CARD_VALUE_MAX = 2000;   // the card's detail row limit (cleanChange in lib/sdk-chat.js cuts there)

// ── Words ─────────────────────────────────────────────────────────────────────────────────────────────
const short = (s, n = 160) => { s = String(s); return s.length > n ? `${s.slice(0, n - 3)}...` : s; };
const ttlWords = (rec) => (rec.ttl == null ? 'the proxy default' : rec.ttl === 0 ? 'never (stays loaded)' : `${rec.ttl} s idle`);
const ctxWords = (rec) => (rec.ctx > 0 ? `${rec.ctx} tokens` : 'the engine default');
/** One line for the card's before / after (the person's card only: it holds up to 120 characters of the command or model file). */
function summary(rec) {
  if (!rec) return 'not there';
  const what = rec.engine === 'command' ? `command ${short(rec.cmd, 120)}` : `${rec.engine}, ${short(rec.path, 120)}`;
  return `${what}; context ${ctxWords(rec)}; ${rec.enabled === false ? 'disabled' : 'enabled'}`;
}
/** The entry in status words only, for every text the agent gets back: never the command, a path, an argument or an environment value
 *  (a command can hold a credential, and the agent's answer goes to its model provider). */
function statusOf(rec) {
  if (!rec) return 'not there';
  return `${rec.engine || 'llama.cpp'} engine, context ${ctxWords(rec)}, ${rec.enabled === false ? 'disabled' : 'enabled'}`;
}
const CARD_ROWS_MAX = 10;      // the card's detail rows (cleanChange in lib/sdk-chat.js keeps 10)
/** The card's rows with the record fields each one shows: [{ label, value, fields }] (the whole entry, at most 10 rows). */
function rowsOf(rec, other = null) {
  const d = [];
  // the card is named only when this entry or the one it is compared with has one, so an entry without cards reads as before
  const cardText = rec.gpu || (other && other.gpu) ? `; graphics card: ${rec.gpu ? (rec.gpuName || rec.gpu) : 'automatic'}` : '';
  d.push({ label: 'Id', fields: ['id', 'name', 'aliases'], value: `${rec.id}${rec.name && rec.name !== rec.id ? ` (${rec.name})` : ''}${rec.aliases && rec.aliases.length ? `; also answers to ${rec.aliases.join(', ')}` : ''}` });
  d.push({ label: 'Engine', fields: rec.engine === 'llama.cpp' ? ['engine', 'ngl', 'gpu', 'gpuName'] : ['engine', 'gpu', 'gpuName'], value: (rec.engine === 'llama.cpp' ? `llama.cpp, ${rec.ngl} layers on the GPU` : rec.engine) + cardText });
  d.push({ label: 'Context', fields: rec.maxOutput > 0 ? ['ctx', 'maxOutput', 'effort'] : ['ctx', 'effort'], value: ctxWords(rec) + (rec.maxOutput > 0 ? `; answers up to ${rec.maxOutput} tokens` : '') + (rec.effort ? `; reasoning effort ${rec.effort}` : '') });
  if (rec.engine === 'command') d.push({ label: 'Command', fields: ['cmd'], value: rec.cmd });
  else d.push({ label: 'Model file', fields: ['path'], value: rec.path });
  if (rec.mmproj) d.push({ label: 'Vision projector', fields: ['mmproj'], value: rec.mmproj });
  if (rec.draft || rec.draftArgs) d.push({ label: 'Draft model', fields: ['draft', 'draftArgs'], value: (rec.draft || 'none') + (rec.draftArgs ? ` (arguments: ${rec.draftArgs})` : '') });
  if (rec.extraArgs) d.push({ label: 'Extra arguments', fields: ['extraArgs'], value: rec.extraArgs });
  if (rec.env && rec.env.length) d.push({ label: 'Environment', fields: ['env'], value: rec.env.join('\n') });
  if (rec.notes) d.push({ label: 'Notes', fields: ['notes'], value: String(rec.notes) });
  d.push({ label: 'When idle / enabled', fields: ['ttl', 'enabled'], value: `unloads after ${ttlWords(rec)}; ${rec.enabled === false ? 'disabled' : 'enabled'}` });
  return d;
}
/** The card's rows: the whole entry (at most 10, the full command or model file). */
function detailsOf(rec, other = null) {
  return rowsOf(rec, other).slice(0, CARD_ROWS_MAX).map(({ label, value }) => ({ label, value }));
}
/** Why the card could not show this entry whole (a row over 2000 characters, more than 10 rows), or null. */
function cardProblem(rec, other = null) {
  if (!rec) return null;
  const rows = rowsOf(rec, other);
  if (rows.length > CARD_ROWS_MAX) return `the entry needs ${rows.length} rows, more than the ${CARD_ROWS_MAX} the confirm card shows`;
  const long = rows.find((d) => String(d.value).length > CARD_VALUE_MAX);
  if (long) return `the ${long.label.toLowerCase()} is longer than ${CARD_VALUE_MAX} characters, too long to show in full on the confirm card`;
  return null;
}
/** The record fields that differ between two entries and that no card row shows changing, or [] (a safety net: the person always sees what changes). */
function unseenChanges(before, after) {
  const keys = [...new Set(['id', ...MODEL_FIELDS, ...Object.keys(before || {}), ...Object.keys(after || {})])];
  const changed = keys.filter((k) => JSON.stringify((before || {})[k]) !== JSON.stringify((after || {})[k]));
  const rb = rowsOf(before, after), ra = rowsOf(after, before);
  const valueAt = (rows, label) => { const r = rows.find((x) => x.label === label); return r ? r.value : undefined; };
  return changed.filter((f) => ![...rb, ...ra].some((r) => r.fields.includes(f) && valueAt(rb, r.label) !== valueAt(ra, r.label)));
}
// The value each field has in a record validateModel builds from nothing but an id and an engine (lib/local-models validateModel).
const FIELD_DEFAULTS = { path: '', mmproj: '', draft: '', draftArgs: '', ctx: 0, ngl: 99, maxOutput: 0, effort: '', ttl: null, aliases: [], extraArgs: '', cmd: '', env: [], enabled: true, notes: '', gpu: undefined, gpuName: undefined };
/** The fields an engine never reads (lib/local-models cmdFor / renderConfig): a command runs its cmd as written (no path, projector,
 *  draft, GPU layers or extra arguments); ninfer reads path and extraArgs (no cmd, projector, draft or GPU layers); llama.cpp reads path,
 *  ngl, ctx, mmproj, draft (draftArgs only with a draft) and extraArgs, never cmd. ctx, maxOutput, effort, ttl, aliases, env, notes, name and
 *  enabled are every engine's (the proxy config, the context window and the answer cap the hub uses). */
function unusedFields(rec) {
  if (rec.engine === 'command') return ['path', 'mmproj', 'draft', 'draftArgs', 'ngl', 'extraArgs'];
  if (rec.engine === 'ninfer') return ['cmd', 'mmproj', 'draft', 'draftArgs', 'ngl'];
  return rec.draft ? ['cmd'] : ['cmd', 'draftArgs'];
}
/** The record with every field its engine does not use put back to its default: what is stored is what the card shows and what runs. */
function onlyUsedFields(rec) {
  const out = { ...rec };
  for (const f of unusedFields(rec)) out[f] = JSON.parse(JSON.stringify(FIELD_DEFAULTS[f]));
  return out;
}
/** A new record's fields that are not at their default and that no card row shows, or [] (the safety net of unseenChanges, for add). */
function unseenOnAdd(rec) {
  const rows = rowsOf(rec);
  return Object.keys(FIELD_DEFAULTS).filter((f) => JSON.stringify(rec[f]) !== JSON.stringify(FIELD_DEFAULTS[f]) && !rows.some((r) => r.fields.includes(f)));
}
const MEANING_MAX = 300;   // the card's meaning limit (cleanChange in lib/sdk-chat.js cuts there)
/** Every save rewrites the proxy's whole list (it builds a new server and stops what is loaded): said once on the card. */
const SAVE_STOPS = 'Saving this stops the local models that are loaded now, also in the middle of an answer; they load again when next asked.';
/** The card's meaning: what the change does, then the sentence about saving. When it is longer than the limit the "runs" sentence goes first. */
function meaningOf(action, rec, fitNote = '') {
  const runs = rec.engine === 'command' ? 'The command runs on this computer when a request needs the model.' : 'The model file is loaded on this computer when a request needs it.';
  let head, withRuns = false;
  switch (action) {
    case 'add': if (rec.enabled === false) head = `Adds the local model ${rec.id}, switched off: agents can use it as local/${rec.id} once it is enabled.`; else { head = `Adds a local model agents can use as local/${rec.id}.`; withRuns = true; } break;
    case 'edit': head = `Changes the local model local/${rec.id}; the new entry is used the next time it loads.`; withRuns = true; break;
    case 'enable': head = `Agents can use local/${rec.id} again.`; withRuns = true; break;
    case 'disable': head = `Agents can no longer use local/${rec.id} until it is enabled again; it stays in the list.`; break;
    default: head = `Removes local/${rec.id}: agents set to it stop getting answers until they are given another model.`;
  }
  const join = (...x) => x.filter(Boolean).join(' ');
  // with a fit note that leaves no room, the note stays here and the sentence about saving goes to the card's last row (withSaveStops)
  const tries = fitNote ? [join(head, withRuns && runs, SAVE_STOPS, fitNote), join(head, SAVE_STOPS, fitNote), join(head, withRuns && runs, fitNote), join(head, fitNote)] : [join(head, withRuns && runs, SAVE_STOPS), join(head, SAVE_STOPS)];
  for (const t of tries) if (t.length <= MEANING_MAX) return t;
  return tries[tries.length - 1].slice(0, MEANING_MAX);
}
/** The details with the sentence about saving in the last row, when the meaning had no room for it: the person always reads it. */
function withSaveStops(details, meaning) {
  if (String(meaning).includes(SAVE_STOPS) || !details.length) return details;
  return details.map((d, i) => (i === details.length - 1 ? { ...d, value: `${d.value}\n${SAVE_STOPS}` } : d));
}
const QUESTION = { add: 'Add the local model', edit: 'Change the local model', enable: 'Enable the local model', disable: 'Disable the local model', remove: 'Remove the local model' };
const DONE = {
  add: (id) => `Local model ${id} added. Agents can use it as local/${id}.`,
  edit: (id) => `Local model ${id} changed. Agents use the new entry as local/${id} the next time it loads.`,
  enable: (id) => `Local model ${id} enabled. Agents can use it as local/${id}.`,
  disable: (id) => `Local model ${id} disabled. Agents can no longer use local/${id} until it is enabled again.`,
  remove: (id) => `Local model ${id} removed.`,
};

/** The tool. deps (all optional; the hub's own are the defaults): lm (a local-models instance), journal, personOf(turn), rediscover(). */
function createLocalModelTool(deps = {}) {
  const lmLib = require('./local-models');
  const modelFiles = require('./model-files');
  const modelFetch = require('./model-fetch');
  const lm = () => deps.lm || lmLib.getLocalModels();
  const dataDir = () => deps.dataDir || path.join(__dirname, '..', 'data');
  const journal = () => deps.journal || require('./settings-journal');
  const personOf = (turn) => { try { return deps.personOf ? deps.personOf(turn) : settingsToolLib.getSettingsTool().personOf(turn); } catch { return null; } };   // a failed lookup denies
  // the install's owner, for a hub-started turn (no person typed it): no accounts -> the one person using it; else the earliest admin
  const ownerPerson = () => {
    try {
      if (deps.ownerPerson) return deps.ownerPerson();
      const a = require('./auth').getAuth();
      if (!a.hasUsers()) return { id: 'owner', isAdmin: true };
      const u = a.ownerUser();
      return u ? { id: String(u.id), isAdmin: true } : null;
    } catch { return null; }   // a failed lookup refuses
  };
  const rediscover = () => {
    try { const p = deps.rediscover ? deps.rediscover() : require('./model-discovery').runDiscovery({ again: true }); if (p && typeof p.catch === 'function') p.catch(() => {}); } catch { /* the periodic run catches up */ }
  };

  /** The entry as stored now, as validateModel normalises it (a hand-written entry may lack fields), or null. */
  function current(id) {
    const m = lm().models.get(id);
    if (!m) return null;
    try { return lmLib.validateModel(m); } catch { return JSON.parse(JSON.stringify(m)); }
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  /** The graphics cards as lib/gpu-cards lists them ([] when none or it cannot be read; never throws). */
  async function cardsNow() {
    try { const gc = deps.gpuCards || require('./gpu-cards').getGpuCards(); const r = await gc.list(); return r && r.ok && Array.isArray(r.cards) ? r.cards : []; } catch { return []; }
  }
  async function list() {
    const cards = await cardsNow();
    const models = lm().models.list();
    const out = [];
    for (const m of models) {
      const o = { id: m.id, name: m.name || m.id, engine: m.engine || 'llama.cpp', ctx: m.ctx || 0, ttl: m.ttl == null ? null : m.ttl, enabled: m.enabled !== false };
      if (m.gpu) {
        const c = cards.find((x) => x.uuid === m.gpu);
        o.card = (c && c.label) || m.gpuName || m.gpu;
        let why = ''; try { if (typeof lm().cardProblem === 'function') why = await lm().cardProblem(m.id); } catch { /* no note */ }
        if (why) o.cardNote = why;
      } else if (cards.length > 1 || models.some((x) => x.gpu)) o.card = 'automatic';
      // never the command, its arguments or environment, or a full path (they can hold credentials): the program's or the file's base name
      if (o.engine === 'command') o.program = path.basename(programOf(m.cmd || '')); else o.file = path.basename(String(m.path || ''));
      out.push(o);
    }
    const answer = { models: out, note: out.length ? 'Agents use a model as local/<id>.' : 'No local model is set up yet.' };
    if (cards.length >= 2 || models.some((m) => m.gpu)) answer.cards = cards.map((c) => ({ number: c.index, name: c.name, uuid: c.uuid }));
    return JSON.stringify(answer);
  }

  /** The sentence about the entry's card, or '' (never throws): a command entry whose program is known not to support it (lib/local-models cardWarning);
   *  llama.cpp or ninfer: their engine is known to hold no code for it (supportOf false -> unsupportedText). */
  async function cardWarningOf(rec) {
    if (!rec || !rec.gpu) return '';
    try {
      const L = lm();
      let t = typeof L.cardWarning === 'function' ? await L.cardWarning(rec) : '';
      if (!t && rec.engine !== 'command' && typeof L.supportOf === 'function' && typeof L.unsupportedText === 'function') {
        try { if (typeof L.prepareCards === 'function') await L.prepareCards(); } catch { /* what is known now */ }
        const st = L.state();
        if (L.supportOf(rec, { llamaServer: { path: st.llamaServer || null }, ninferServe: { path: st.ninferServe || null } }) === false) t = L.unsupportedText(rec);
      }
      return typeof t === 'string' ? t.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 500) : '';
    } catch { return ''; }
  }
  /** The warning goes to the end of the Engine row (the card has no row to spare: an entry can use all ten). */
  const withWarning = (details, warning) => (warning ? details.map((d) => (d.label === 'Engine' ? { ...d, value: `${d.value}\n${warning}` } : d)) : details);
  /** The record the action would write: { rec } (null for remove), { same: true } or { error }. now: the entry as stored now (or null). */
  function plan(action, id, model, now) {
    if (action === 'add') {
      if (now) return { error: `Not changed: a local model with the id ${id} already exists. Use edit to change it.` };
    } else if (!now) return { error: `Not changed: there is no local model with the id ${id}. Use list to see them.` };
    // the card shows every row in full: an entry the person could not read whole is refused (also the entry that goes, or is changed)
    const tooBig = (r) => { const p = cardProblem(r); return p ? { error: `Not changed: ${p}. Change it on the Local models page: ${PAGE_LINK}` } : null; };
    if (now && tooBig(now)) return tooBig(now);
    if (action === 'remove') return { rec: null };
    let input;
    if (action === 'add') input = { ...model, id };
    else if (action === 'edit') input = { ...now, ...model, id };
    else input = { ...now, enabled: action === 'enable' };
    let rec;
    try { rec = lmLib.validateModel(input); } catch (e) { return { error: `Not changed: ${e.message}.` }; }
    // add: a field the engine does not use (a cmd on a llama.cpp entry, a model path on a command) is not kept, so the stored record is
    // the one the card shows. (edit keeps the stored entry's own fields; a change no row shows is refused by unseenChanges below.)
    if (action === 'add') rec = onlyUsedFields(rec);
    if (action !== 'add' && same(rec, now)) return { same: true, rec };
    const big = cardProblem(rec, now);
    if (big) return { error: `Not changed: ${big}. Shorten it, or add the model on the Local models page.` };
    if (action === 'add' || action === 'edit') {
      const unseen = action === 'add' ? unseenOnAdd(rec) : unseenChanges(now, rec);
      if (unseen.length) return { error: `Not changed: the confirm card would not show the change to ${unseen.join(', ')}. Change it on the Local models page: ${PAGE_LINK}` };
    }
    if (action !== 'disable') { const p = runnableProblem(rec); if (p) return { error: `Not changed: ${p}` }; }
    // the registry's own rule (models.upsert): an id or alias used by another model; refused here, before the card
    for (const x of lm().models.list()) {
      if (x.id !== rec.id && (x.aliases || []).concat(x.id).some((a) => a === rec.id || rec.aliases.includes(a))) return { error: `Not changed: "${rec.id}" or one of its aliases is already used by the local model ${x.id}.` };
    }
    // add of a model file larger than the free graphics memory, with no extra arguments: '--fit on' when this llama-server knows it
    let fitNote = null;
    if (action === 'add') { const ft = modelFiles.fitFor(rec, deps.fit || {}); if (ft) { rec = { ...rec, extraArgs: ft.args }; fitNote = ft.note; } }
    return { rec, fitNote };
  }

  /** whoNow: who is acting now, read again after Confirm (a typed turn: the person of the turn; a hub-started turn: the owner); denied: the answer when that is no longer the same admin. */
  async function change(action, args, ctx, person, whoNowFn = null, denied = ADMIN_ONLY) {
    const whoNow = whoNowFn || (() => personOf(ctx.turn));
    const id = String(args.id || (args.model && args.model.id) || '').trim();
    if (!id) return 'Which model? Give its id (use list to see them).';
    const model = args.model && typeof args.model === 'object' && !Array.isArray(args.model) ? args.model : {};
    if ((action === 'add' || action === 'edit') && !Object.keys(model).length) return `Not changed: ${action} needs a model object with the fields to ${action === 'add' ? 'set' : 'change'}.`;
    if (model.id !== undefined && String(model.id).trim() !== id) return 'Not changed: the id cannot be changed with edit. Remove the model and add it again under the new id.';
    const bad = controlIn(id, 'id') || controlIn(model, 'model');
    if (bad) return `Not changed: ${bad} holds a control character (a line break, a tab or similar), which is not allowed there.`;
    const given = {};
    for (const k of MODEL_FIELDS) if (model[k] !== undefined) given[k] = model[k];

    let now = current(id);
    // a card named in the change (name, number or UUID): resolved to the stored uuid and label before the card is built (lib/local-models resolveGpu)
    const withCard = async () => {
      if (model.gpu === undefined || typeof lm().resolveGpu !== 'function') return null;
      try { const g = await lm().resolveGpu(model.gpu, now ? lm().models.get(id) : null); given.gpu = g.gpu; given.gpuName = g.gpuName; return null; }
      catch (e) { return `Not changed: ${e.message}`; }
    };
    let bad2 = await withCard(); if (bad2) return bad2;
    let p = plan(action, id, given, now);
    if (p.error) return p.error;
    if (p.same) return `The local model ${id} is already like that. Nothing was changed.`;

    for (let round = 0; round < 2; round++) {
      const shown = p.rec || now;   // what the card shows: the new entry, or (remove) the entry that goes
      const warning = action === 'add' || action === 'edit' || action === 'enable' ? await cardWarningOf(p.rec) : '';
      const question = round === 0 ? `${QUESTION[action]} ${id}?` : `The local model ${id} changed while the card was open. It is now: ${statusOf(now)}. ${QUESTION[action]} ${id}?`;
      const card = {
        question, options: OPTIONS.slice(), header: 'Local model', allow_skip: false, fixed: true, adminOnly: true, forUser: person.id,
        kind: 'local_model', reason: cardReason.cleanReason(args.reason), reasonFrom: 'agent', recommend: recFor(args, 'Yes, do it', 'No, leave it'),   // the reason is on the card only, never in the journal
        change: { name: `Local model ${id}`, agent: null, before: summary(now), after: action === 'remove' ? 'removed' : summary(p.rec), meaning: meaningOf(action, shown, p.fitNote || ''), details: withSaveStops(withWarning(detailsOf(shown, now), warning), meaningOf(action, shown, p.fitNote || '')), restart: false, recordId: '', restartKind: '', yesLabel: 'Yes, do it', noLabel: 'No, leave it' },   // the words on the buttons; the answers sent stay Confirm / Cancel
      };
      let answer;
      try { answer = await ctx.ask(card); } catch { answer = 'NO_ANSWER'; }
      if (answer !== 'Confirm') return `Not changed: the person did not confirm. The local model ${id} is ${now ? `still ${statusOf(now)}` : 'still not there'}.`;
      if (!ctx.stillOffered()) return `Not changed: ${NOT_OFFERED}`;
      const p2 = whoNow();
      if (!p2 || p2.id !== person.id || !p2.isAdmin) return denied;
      const cur = current(id);
      if (same(cur, now)) return write(action, id, now, p.rec, ctx, person, p.fitNote);
      if (round === 1) return `Not changed: the local model ${id} changed again while the card was open.`;
      now = cur;
      bad2 = await withCard(); if (bad2) return bad2;
      p = plan(action, id, given, now);
      if (p.error) return p.error;
      if (p.same) return `The local model ${id} is already like that. Nothing was changed.`;
    }
    return 'Not changed.';
  }

  async function write(action, id, before, after, ctx, person, fitNote = null) {
    const j = journal();
    const actor = { kind: 'lead', agent: ctx.agentName, user: person.id, turn: ctx.turn && ctx.turn.turnId, why: JOURNAL_WHY };
    const col = await j.withActorCollect(actor, async () => {
      let entries;
      try { entries = j.recordChange(STORE, [{ key: `${STORE}.${id}`, before: before || undefined, after: after || undefined }], { actor, why: JOURNAL_WHY, pending: true }); }
      catch (e) { return { error: `Not changed: the change journal could not be written (${e.message}).` }; }
      try {
        if (after) lm().models.upsert(after); else lm().models.remove(id);
      } catch (e) {
        try { j.recordFailure(entries); } catch { /* best effort */ }
        return { error: `Not changed: ${e.message}.` };
      }
      j.commit(entries);
      return { ok: true, entries };
    });
    const r = col.result || {};
    if (r.error) return r.error;
    let applied = null;
    try { applied = await lm().apply(); } catch (e) { applied = { problems: [e.message] }; }
    rediscover();
    const ids = Array.isArray(col.ids) ? col.ids : [];
    if (ids.length && typeof ctx.emit === 'function') { try { ctx.emit(ids); } catch { /* the journal has it */ } }
    let line = DONE[action](id);
    if (fitNote) line += ` ${fitNote}`;
    const problems = applied && Array.isArray(applied.problems) ? applied.problems.filter((x) => String(x).startsWith(`${id}:`)) : [];
    if (problems.length) line += ` The proxy cannot start it yet: ${problems.map((x) => String(x).slice(id.length + 1).trim()).join('; ')}`;
    if (col.history === false || !ids.length) return `${line} It is saved, but the history line could not be written, so there is no Undo for it; it can be changed back the same way or on the Local models page.`;
    // an entry with environment lines or a scrubbed credential is journaled restorable: false: the strip shows no Undo for it
    if ((Array.isArray(r.entries) ? r.entries : []).some((e) => e && e.restorable === false)) return `${line} ${NO_UNDO}`;
    return `${line} ${UNDO_NOTE}`;
  }

  // ── files, fetch, remove_file ─────────────────────────────────────────────────────────────────────────
  const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const sizeText = modelFetch.sizeText;
  const freeOf = (dir) => { try { return deps.freeBytes ? deps.freeBytes(dir) : modelFetch.freeBytesOf(dir); } catch { return null; } };
  const runner = () => (deps.jobRunner ? deps.jobRunner() : require('./jobs').peekJobRunner());
  const taken = (id) => lm().models.list().find((x) => x.id === id || (x.aliases || []).includes(id)) || null;
  /** Shows the card, waits, and checks the offer and the person again: null to go on, else the text to answer. */
  async function confirmCard(card, ctx, person, whoNowFn, denied, notDone) {
    let answer;
    try { answer = await ctx.ask(card); } catch { answer = 'NO_ANSWER'; }
    if (answer !== 'Confirm') return `${notDone} the person did not confirm.`;
    if (!ctx.stillOffered()) return `${notDone} ${NOT_OFFERED}`;
    const p2 = (whoNowFn || (() => personOf(ctx.turn)))();
    if (!p2 || p2.id !== person.id || !p2.isAdmin) return denied;
    return null;
  }
  const cardOf = (person, args, question, change) => ({
    question, options: OPTIONS.slice(), header: 'Local model', allow_skip: false, fixed: true, adminOnly: true, forUser: person.id,
    kind: 'local_model', reason: cardReason.cleanReason(args.reason), reasonFrom: 'agent', recommend: recFor(args, (change && change.yesLabel) || 'Yes, do it', (change && change.noLabel) || 'No, leave it'),
    change: { agent: null, restart: false, recordId: '', restartKind: '', yesLabel: 'Yes, do it', noLabel: 'No, leave it', ...change },
  });

  /** files: the models folder, no card. Names are relative to the folder; a path outside it is never shown. */
  function filesList() {
    const l = modelFiles.listFiles(lm().state(), lm().models.list());
    return JSON.stringify({
      folder: l.folder, removedFolder: l.removedFolder, removedKeptDays: l.keepDays,
      freeSpace: l.freeBytes == null ? 'unknown' : sizeText(l.freeBytes),
      files: l.files.map((f) => ({ name: f.name, size: f.sizeText, usedBy: f.usedBy, ...(f.partial ? { note: 'partial download' } : {}) })),
      ...(l.more ? { more: `${l.more} more files not shown` } : {}),
      note: l.files.length ? 'usedBy is the local model id that uses the file, or "not used" (remove_file can move those into the removed folder).' : 'The models folder has no files yet (fetch downloads some).',
    });
  }

  /** fetch: reads the repository's file list, picks the files, checks the room, shows the card, then starts the download job. */
  async function fetchModel(a, ctx, person, whoNowFn, denied) {
    const repo = String(a.repo || '').trim();
    const id = String(a.id || '').trim();
    const name = String(a.name || '').trim();
    const quant = String(a.quant || '').trim();
    const files = Array.isArray(a.files) ? a.files.map((x) => String(x).trim()).filter(Boolean) : [];
    const bad = controlIn({ repo, id, name, quant, files }, 'a field');
    if (bad) return `Not started: ${bad} holds a control character, which is not allowed.`;
    if (!repo) return 'Not started: which repository? Give repo as owner/name on Hugging Face.';
    if (!modelFetch.REPO_RE.test(repo)) return 'Not started: repo must look like owner/name (a public Hugging Face repository).';
    if (id) {
      try { lmLib.validateModel({ id, engine: 'llama.cpp', path: '/x' }); } catch (e) { return `Not started: ${e.message}.`; }
      const t = taken(id); if (t) return `Not started: "${id}" is already used by the local model ${t.id}. Choose another id.`;
    }
    const f = modelFiles.foldersOf(lm().state());
    if (f.problem) return `Not started: ${f.problem}.`;
    const dest = path.join(f.root, repo.replace('/', '--'));
    const base = deps.base || modelFetch.DEFAULT_BASE;
    const allowHttp = deps.allowHttp === true;
    let list;
    try { list = await modelFetch.listRepo(repo, { base, allowHttp }); } catch (e) { return `Not started: ${e.message}`; }
    const picked = modelFetch.pickFiles(list, { files, quant });
    if (picked.error) return `Not started: ${picked.error}`;
    const specFiles = picked.picked.map(({ path: p, name: n, size, sha256 }) => ({ path: p, name: n, size, sha256 }));
    let built = null;
    if (id) { built = modelFiles.entryFromSpec({ dest, files: specFiles, register: { id } }); if (built.error) return `Not started: with an id the download must be one model: ${built.error}.`; }
    const need = Math.ceil(picked.total * modelFetch.SPACE_FACTOR);
    const free = freeOf(f.root);
    if (free == null) return `Not started: the free space in ${f.root} could not be read.`;
    if (free < need) return `Not started: not enough room in ${f.root}: ${sizeText(picked.total)} to download (${sizeText(need)} with the 5 % margin), ${sizeText(free)} free.`;
    const rows = [
      { label: 'Repository', value: `${repo} on Hugging Face (huggingface.co; no account or key is used)` },
      { label: 'Files', value: specFiles.map((x) => `${x.name} (${sizeText(x.size)})`).join('\n') },
      { label: 'Total size', value: sizeText(picked.total) },
      { label: 'Destination folder', value: dest },
      { label: 'Free space', value: `${sizeText(free)} free in ${f.root}; the download needs ${sizeText(need)} (its size plus 5 %)` },
    ];
    if (id) rows.push({ label: 'Then', value: `then adds it as local/${id}${name ? ` (${name})` : ''}` });
    const tooLong = rows.find((r) => String(r.value).length > CARD_VALUE_MAX);
    if (tooLong) return `Not started: the ${tooLong.label.toLowerCase()} is too long to show in full on the confirm card (${specFiles.length} files). Fetch fewer files, by exact name.`;
    const card = cardOf(person, a, `Download the model ${repo}?`, {
      name: `Model download ${repo}`,
      before: 'not downloaded', after: `${specFiles.length} file${specFiles.length === 1 ? '' : 's'}, ${sizeText(picked.total)}, in ${dest}`,
      meaning: `Downloads ${specFiles.length} file${specFiles.length === 1 ? '' : 's'} (${sizeText(picked.total)}) from Hugging Face into ${dest}, as a background job. Each file is checked against the SHA-256 Hugging Face publishes and deleted if it does not match.${id ? ` When it is done the model is added as local/${id}.` : ' It is not added as a local model.'}`,
      details: rows,
    });
    const stop = await confirmCard(card, ctx, person, whoNowFn, denied, 'Not started:');
    if (stop) return stop;
    // read again after the card: the id and the room may have changed while it was open
    if (id) { const t = taken(id); if (t) return `Not started: "${id}" is used by the local model ${t.id} now.`; }
    const free2 = freeOf(f.root);
    if (free2 == null || free2 < need) return `Not started: the free space in ${f.root} is now ${free2 == null ? 'unreadable' : sizeText(free2)}, less than the ${sizeText(need)} needed.`;
    const jr = runner();
    if (!jr) return 'Not started: the background job runner is not running.';
    let specFile = null;
    try {
      // the folders between the models folder and dest are made one by one, a link in the way refuses (the script checks again)
      fs.mkdirSync(f.root, { recursive: true });
      const real = modelFiles.realRoot(f.root);
      if (!real) return `Not started: the models folder ${f.root} is not there.`;
      try { modelFiles.mkdirSafe(real, path.relative(f.root, dest)); } catch (e) { return `Not started: ${e.message}.`; }
      const spec = {
        base, allowHttp, repo, revision: list.revision, root: f.root, dest, files: specFiles, startedAt: new Date().toISOString(),
        ...(id ? { register: { id, name: name || id, agent: ctx.agentName, user: person.id } } : {}),
      };
      specFile = modelFiles.writeSpec(dataDir(), spec);
      const script = path.join(__dirname, 'model-fetch.js');
      const slow = Math.ceil(picked.total / 2e6 / 60) + 30;   // minutes at 2 MB/s, plus a margin
      const short = repo.split('/')[1].replace(/[^A-Za-z0-9 _.:-]/g, '-').slice(0, 60);
      const job = await jr.run({ owner: ctx.agentName, name: `download ${short}`, command: `${sq(process.execPath)} ${sq(script)} ${sq(specFile)}`, cwd: dest, timeoutMinutes: Math.min(1440, Math.max(60, slow)) });
      // bind the record to the runner's job id (written after run() returned it); the end hook looks it up by that id only
      let bound = true, endedNote = '';
      try {
        modelFiles.bindJob(dataDir(), job && job.id, spec, specFile);
        const live = jr.jobs && typeof jr.jobs.get === 'function' ? jr.jobs.get(job.id) : null;
        if (live && live.endedAt) endedNote = modelFiles.jobFinished(live, { dataDir: dataDir() });   // it ended before the record was bound
      } catch { bound = false; }
      if (!bound) return `Started the download (job ${job && job.id}), but it could not be tied to the job, so it will not be added as a local model by itself: use add when it is done.`;
      if (endedNote) return `Started the download (job ${job.id}); it has already ended. ${endedNote}`;
      return `Started the download (job ${job && job.id}): ${specFiles.length} file${specFiles.length === 1 ? '' : 's'}, ${sizeText(picked.total)}, into ${dest}. It runs in the background (Tasks shows its progress and the time it should end) and you get the usual job notice when it ends.${id ? ` When it has finished and every SHA-256 matches, it is added as local/${id}, as the owner confirmed on the card.` : ' It is not added as a local model: use add when it is done.'}`;
    } catch (e) {
      if (specFile) { try { fs.unlinkSync(specFile); } catch { /* none */ } }
      return `Not started: ${e.message}.`;
    }
  }

  /** remove_file: moves a file no local model uses into the 'removed' folder (kept days, then deleted); Undo moves it back. */
  async function removeModelFile(a, ctx, person, whoNowFn, denied) {
    const file = String(a.file || '').trim();
    const bad = controlIn(file, 'file');
    if (bad) return `Not removed: ${bad} holds a control character, which is not allowed.`;
    const loc = modelFiles.locate(lm().state(), lm().models.list(), file);
    if (loc.error) return loc.error;
    const card = cardOf(person, a, `Remove the model file ${loc.rel}?`, {
      name: `Model file ${loc.rel}`, before: 'in the models folder', after: 'in the removed folder',
      meaning: `Moves the file into the removed folder; nothing is deleted at once. It is deleted after ${loc.keepDays} days, and Undo in the chat puts it back before that.`,
      details: [
        { label: 'File', value: loc.abs },
        { label: 'Size', value: sizeText(loc.size) },
        { label: 'Used by', value: 'no local model' },
        { label: 'Moved to', value: loc.removed },
        { label: 'Kept for', value: `${loc.keepDays} days, then deleted` },
      ],
    });
    const stop = await confirmCard(card, ctx, person, whoNowFn, denied, 'Not removed:');
    if (stop) return stop;
    const actor = { kind: 'lead', agent: ctx.agentName, user: person.id, turn: ctx.turn && ctx.turn.turnId, why: JOURNAL_WHY };
    const r = await modelFiles.moveToRemoved(loc.rel, { state: lm().state(), models: lm().models.list(), journal: journal(), actor, why: JOURNAL_WHY });
    if (r.error) return r.error;
    if (r.ids.length && typeof ctx.emit === 'function') { try { ctx.emit(r.ids); } catch { /* the journal has it */ } }
    const line = `Moved ${loc.rel} (${sizeText(r.size)}) into the removed folder (${r.removed}). It is deleted after ${loc.keepDays} days unless it is put back.`;
    return r.history && r.ids.length ? `${line} ${UNDO_NOTE}` : `${line} The history line could not be written, so there is no Undo in the chat; the file can be moved back by hand.`;
  }

  /**
   * engine_update: reads the running build and the newest release, checks the room, shows the card, then starts the build job (or, for a
   * build that was made and tested earlier but not switched, only waits for idle and switches). Nothing changes until Confirm.
   * deps for tests: engineApiBase, allowHttp, gitUrl, buildPart ({ env, steps }), runVersion(bin), idle ({ count, checkMs, maxMs, sleep }), healthMs, pollMs.
   */
  async function engineUpdate(a, ctx, person, whoNowFn, denied) {
    const engine = require('./engine-update');
    const NS = 'Not started:';
    const l = lm();
    const dd = dataDir();
    const root = l.files.dir;                                   // <data>/local-models: the build folder goes beside llama.cpp/
    const sameTag = (t) => `an engine update to ${t} is already going on`;
    const busy = () => { const p = engine.pendingUpdate(dd); return p ? `${NS} ${sameTag(p.tag)} (${p.state === 'building' ? 'it is being built' : 'it is built and waits for the local models to be idle'}). Wait for it to finish.` : null; };
    let b = busy(); if (b) return b;
    // the chips of this computer's cards (and of the build now running): the build holds code for each (lib/local-models buildChips)
    let chips = [];
    try { const c = deps.buildChips ? await deps.buildChips() : (typeof l.buildChips === 'function' ? await l.buildChips() : []); chips = Array.isArray(c) ? c.filter((x) => Number.isFinite(x)) : []; } catch { chips = []; }
    const buildPartOf = (folder) => (typeof deps.buildPart === 'function' ? deps.buildPart(folder, { chips }) : deps.buildPart) || l.llamaCppBuildPart(folder, { chips });   // the page's own build, or a test's stand-in
    if (!buildPartOf(root)) return `${NS} the engine update builds llama.cpp on Linux. On a Mac the engine comes from Homebrew: run "brew upgrade llama.cpp".`;
    const bin = (l.detect().llamaServer || {}).path || null;
    const running = engine.runningBuild(bin, { run: deps.runVersion });
    let latest;
    try { latest = await engine.latestRelease({ base: deps.engineApiBase || engine.API_BASE, allowHttp: deps.allowHttp === true }); } catch (e) { return `${NS} ${e.message}`; }
    // the same release, but its code is known not to run on a card of this computer: offered all the same, as a rebuild in a folder of its own
    let missing = [];
    const cards = await cardsNow();
    if (running.number === latest.number && bin && cards.length) {
      try {
        const gch = deps.gpuChips || require('./gpu-chips');
        const code = await gch.chipsOf(bin);
        if (code) missing = cards.filter((c) => Number.isFinite(c.chip) && gch.runsOn(code, c.chip) === false);
      } catch { missing = []; }
    }
    const rebuild = running.number === latest.number && missing.length > 0;
    if (running.number === latest.number && !rebuild) return `The local engine is already the newest release (${latest.tag}). Nothing to do.`;
    if (running.number > latest.number) return `The local engine (b${running.number}) is newer than the newest release (${latest.tag}). Nothing to do.`;
    const labelOf = (c) => String(c.label || c.name || c.uuid);
    const missingText = missing.map(labelOf).join(' and ');
    // the folder: llama.cpp-<tag>, or for a rebuild the first of llama.cpp-<tag>-r2, -r3 ... that is free (or an unfinished try of this hub, or the one built and waiting)
    let dest = path.join(root, `llama.cpp-${latest.tag}`);
    if (rebuild) {
      const readyNow = engine.readReady(dd);
      dest = null;
      for (let rev = 2; rev < 1000 && !dest; rev++) {
        const cand = path.join(root, engine.folderNameOf(latest.tag, rev));
        if (!lstatOf(cand) || engine.unfinishedBuild(dd, cand, { inUse: bin || '' }) || (readyNow && readyNow.dir === cand && readyNow.status === 'ready')) dest = cand;
      }
      if (!dest) return `${NS} every folder name llama.cpp-${latest.tag}-r2 to -r999 is taken.`;
    }
    const part = buildPartOf(dest);
    // a build of this release that was made and tested but not switched: only the switch is left
    const ready = engine.readReady(dd);
    const rb = ready && ready.status === 'ready' && ready.tag === latest.tag && ready.commit === latest.commit && ready.dir === dest && isFile(ready.bin) ? engine.runningBuild(ready.bin, { run: deps.runVersion }) : null;
    // a complete build of this release this hub made earlier (switched away from by Undo, or left when its test failed): its llama-server reports exactly this build and commit
    const keptBin = path.join(dest, 'build', 'bin', 'llama-server');
    // the llama-server of a COMPLETE build in d (in the manifest, a real folder, reporting exactly this build and commit), or null
    const completeIn = (d) => {
      const kb = path.join(d, 'build', 'bin', 'llama-server');
      if (!(engine.readManifest(dd).some((x) => x.dir === d) && isFile(kb) && (() => { try { const st = fs.lstatSync(d); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; } })())) return null;
      const r = engine.runningBuild(kb, { run: deps.runVersion });
      return r.number === latest.number && r.commit && latest.commit.startsWith(r.commit) ? kb : null;
    };
    let kept = null, retest = false, replacesForCard = false;
    // a complete build of this release in dest: one that passed its tests only needs the switch; one that never did is tested again, not built
    // again (a failed test leaves the folder complete); one that lacks a card's chip is replaced (testing it could only fail)
    if (!rb && !engine.pendingUpdate(dd) && !(bin && (bin === keptBin || bin.startsWith(dest + path.sep))) && completeIn(dest)) {
      let lacksCard = false;
      if (cards.length) {
        try { const gch = deps.gpuChips || require('./gpu-chips'); const code = await gch.chipsOf(keptBin); lacksCard = !!code && cards.some((c) => Number.isFinite(c.chip) && gch.runsOn(code, c.chip) === false); } catch { lacksCard = false; }
      }
      const tested = engine.buildTested({ dataDir: dd, dir: dest, bin: keptBin, inUse: bin || '', journal: journal() });
      if (tested && !(rebuild && lacksCard)) kept = { tag: latest.tag, number: latest.number, commit: latest.commit, dir: dest, bin: keptBin, status: 'ready', since: Date.now() };
      else if (!tested && !lacksCard) retest = engine.unfinishedBuild(dd, dest, { inUse: bin || '' });
      else replacesForCard = lacksCard;
    }
    const switchOnly = !!((rb && rb.number === latest.number) || kept);
    const free = freeOf(root);
    let eta = null;
    let replace = false;
    if (retest) eta = { ms: 5 * 60000, text: 'a few minutes' };   // no build: only the tests
    else if (!switchOnly) {
      if (free == null) return `${NS} the free space in ${root} could not be read.`;
      if (free < engine.MIN_FREE_BYTES) return `${NS} not enough room in ${root}: ${sizeText(engine.MIN_FREE_BYTES)} are needed, ${sizeText(free)} free.`;
      // an unfinished build of an earlier try of this hub is replaced (the card says so); any other folder there is never touched
      if (lstatOf(dest)) {
        if (engine.unfinishedBuild(dd, dest, { inUse: bin || '' })) {
          const usedBy = engine.entryUsing(l, dest);   // a command entry starting from it would not start again
          if (usedBy) return `${NS} the folder ${dest} would be built again, but the local model ${usedBy} uses it. Change that model's command first, then ask again.`;
          replace = true;
        } else return `${NS} the folder ${dest} is already there and was not made by an earlier engine update. It is not touched: remove or rename it, then ask again.`;
      }
      let rows = [];
      try { const jr = runner(); rows = jr && typeof jr.tasksRows === 'function' ? jr.tasksRows() : (jr && typeof jr.list === 'function' ? jr.list(null) : []); } catch { rows = []; }
      eta = engine.expectedTime(rows, !!part.cuda);
    }
    // which cards the build is for, in one short phrase (only when the build holds more than one chip)
    const builtFor = (() => {
      if (chips.length < 2) return '';
      const names = [...new Set(cards.filter((c) => chips.includes(c.chip)).map(labelOf))];
      return `${names.length ? `${names.join(' and ')} ` : 'every graphics card '}(chips ${chips.join(' and ')})`.replace(/^every graphics card \(/, 'every graphics card in this computer (');
    })();
    const why = rebuild ? `The installed build is already the newest release, but it was not built for ${missingText}; this builds it again for every graphics card in this computer.` : '';
    const what = switchOnly
      ? `The new engine is already built and tested (in ${dest}). It switches when no local model request is running; Undo switches back; the previous build is kept until the next update.`
      : retest
      ? `This engine was built earlier but has not passed its tests. It is not built again, only tested, with every enabled llama.cpp model${cards.length ? ' and on every graphics card' : ''}. It is switched on only if it passes; Undo switches back.`
      : `It builds the new engine beside the running one, tests it with every enabled llama.cpp model${cards.length ? ' and on every graphics card' : ''}, then switches. Undo switches back; the previous build is kept until the next update.`;
    const rows = [
      { label: 'Running build', value: running.text },
      { label: 'Newest release', value: `${latest.tag} (commit ${latest.commit})` },
      ...(rebuild ? [{ label: 'Why again', value: why }] : []),
      ...(!switchOnly && !retest && builtFor ? [{ label: 'Built for', value: builtFor }] : []),
      { label: retest ? 'Already built in' : (switchOnly ? 'Built in' : 'Builds into'), value: replace ? `${dest} (replaces the ${replacesForCard ? 'earlier build in it, which was not built for every graphics card' : 'unfinished build of an earlier try'})` : dest },
      ...(retest ? [{ label: 'Expected test time', value: eta.text }] : []),
      ...(switchOnly || retest ? [] : [
        { label: 'Disk space', value: `${sizeText(engine.MIN_FREE_BYTES)} needed, ${sizeText(free)} free in ${root}` },
        { label: 'Expected build time', value: eta.text },
      ]),
      { label: 'What happens', value: what },
    ];
    const card = cardOf(person, a, retest ? `Test the local engine ${latest.tag} again and update to it?` : rebuild ? `Build the local engine ${latest.tag} again for every graphics card?` : `Update the local engine to ${latest.tag}?`, {
      name: 'Local engine', before: running.text, after: `${latest.tag}${rebuild ? ` again, for every card` : ''} (commit ${latest.commit.slice(0, 12)})`,
      meaning: `${rebuild && !retest ? why : what} Nothing changes until you confirm.`.slice(0, 300), details: rows,
    });
    const stop = await confirmCard(card, ctx, person, whoNowFn, denied, NS);
    if (stop) return stop;
    // read again after the card: another update, the room and the folder may have changed while it was open
    b = busy(); if (b) return b;
    const jr = runner();
    if (switchOnly) {
      let r2 = engine.readReady(dd);
      if ((!r2 || r2.status !== 'ready' || r2.tag !== latest.tag) && kept && isFile(kept.bin)) r2 = kept;   // the kept build: switch back to it
      if (!r2 || r2.status !== 'ready' || r2.tag !== latest.tag || !isFile(r2.bin)) return `${NS} the built engine is no longer there. Ask again.`;
      engine.writeReady(dd, { ...r2, status: 'waiting', since: Date.now(), agent: ctx.agentName, user: person.id });
      const idle = deps.idle || {};
      engine.waitAndSwitch({ dataDir: dd, lm: l, journal: journal(), count: idle.count, checkMs: idle.checkMs, maxMs: idle.maxMs, sleep: idle.sleep, onNote: deps.engineNote || ((t) => { try { const j = jr && jr.jobs && jr.jobs.get(r2.jobId); if (j) j.note = (j.note ? `${j.note} ` : '') + t; } catch { /* none */ } }) });
      return `Switching to ${latest.tag}: the engine was built and tested earlier. It switches when no local model request is running (checked every 30 seconds for up to 60 minutes); you can say so when it is done.`;
    }
    if (retest) {
      // the folder may be gone, changed or taken by an update while the card was open
      if (!completeIn(dest) || !engine.unfinishedBuild(dd, dest, { inUse: bin || '' }) || engine.pendingUpdate(dd)) return `${NS} the built engine is no longer there. Ask again.`;
    } else {
      const free2 = freeOf(root);
      if (free2 == null || free2 < engine.MIN_FREE_BYTES) return `${NS} the free space in ${root} is now ${free2 == null ? 'unreadable' : sizeText(free2)}, less than the ${sizeText(engine.MIN_FREE_BYTES)} needed.`;
      if (lstatOf(dest) && !(replace && engine.unfinishedBuild(dd, dest, { inUse: bin || '' }))) return `${NS} the folder ${dest} appeared while the card was open. It is not touched.`;
    }
    if (!jr) return `${NS} the background job runner is not running.`;
    let specFile = null;
    try {
      fs.mkdirSync(root, { recursive: true });
      const spec = {
        tag: latest.tag, number: latest.number, commit: latest.commit, dir: dest, root, gitUrl: deps.gitUrl || engine.GIT_URL,
        build: { env: part.env, steps: part.steps },
        dataDir: dd, lmDataDir: path.dirname(l.files.stateFile), expectMs: eta.ms, startedAt: new Date().toISOString(),
        inUse: bin || '', ...(replace ? { replace: true } : {}), ...(retest ? { retest: true } : {}), ...(rebuild ? { rebuild: true } : {}),
        agent: ctx.agentName, user: person.id,
        ...(deps.healthMs ? { healthMs: deps.healthMs } : {}), ...(deps.pollMs ? { pollMs: deps.pollMs } : {}),
      };
      specFile = engine.writeSpec(dd, spec);
      const script = path.join(__dirname, 'engine-update.js');
      // a retest is not named 'update local engine ...': expectedTime() takes the build time from the finished jobs of that name
      const job = await jr.run({ owner: ctx.agentName, name: `${retest ? 'test' : 'update'} local engine ${latest.tag}`, command: `${sq(process.execPath)} ${sq(script)} ${sq(specFile)}`, cwd: root, timeoutMinutes: engine.JOB_TIMEOUT_MINUTES });
      // bind the record to the runner's job id (written after run() returned it); the end hook looks it up by that id only
      let bound = true, endedNote = '';
      try {
        engine.bindJob(dd, job && job.id, spec, specFile);
        const live = jr.jobs && typeof jr.jobs.get === 'function' ? jr.jobs.get(job.id) : null;
        if (live && live.endedAt) endedNote = engine.jobFinished(live, { dataDir: dd, lm: l, journal: journal(), ...(deps.idle || {}) });   // it ended before the record was bound
      } catch { bound = false; }
      if (!bound) return `Started the engine update (job ${job && job.id}), but it could not be tied to the job, so the hub will not switch to it by itself: ask again when the job has finished.`;
      if (endedNote) return `Started the engine update (job ${job.id}); it has already ended. ${endedNote}`;
      if (retest) return `Started testing the engine ${latest.tag} (job ${job && job.id}). It is not built again: it is tested in ${dest}, ${eta.text}, and runs in the background (Tasks shows its progress); you get the usual job notice when it ends. The running engine is not touched before; the new one is switched on only if it passes, and when no local model is busy.`;
      return `Started the engine ${rebuild ? 'rebuild of' : 'update to'} ${latest.tag} (job ${job && job.id}). It builds in ${dest}, ${eta.text}, and runs in the background (Tasks shows its progress and the time it should end); you get the usual job notice when it ends. The running engine is not touched until the new one is built and tested, and then it is switched on when no local model is busy.`;
    } catch (e) {
      if (specFile) { try { fs.unlinkSync(specFile); } catch { /* none */ } }
      return `${NS} ${e.message}.`;
    }
  }

  /**
   * Runs one call. ctx: { agentName, turn, stillOffered(), ask(args), emit(ids) } (as change_setting's). Always resolves a text for the agent.
   * A turn the person typed: that admin. One of the lead's own hub-started turns (HUB_ORIGINS, not a member's): the install's owner.
   */
  async function run(args, ctx) {
    try {
      if (!ctx || typeof ctx.stillOffered !== 'function' || !ctx.stillOffered()) return NOT_OFFERED;
      const a = args && typeof args === 'object' ? args : {};
      if (!ACTIONS.includes(a.action)) return `action must be one of ${ACTIONS.join(', ')}.`;
      const turn = ctx.turn;
      const origin = turn && turn.origin;
      const kind = origin && origin.kind;
      let person, whoNow = null, denied = ADMIN_ONLY;
      if (HUB_ORIGINS.includes(kind)) {
        if (origin.member === true) return NOT_OFFERED;
        person = ownerPerson();    // nobody typed it: the owner of this Maestro
        if (!person) return NO_OWNER;
        whoNow = ownerPerson; denied = NO_OWNER;
      } else {
        person = personOf(turn);
        if (!person || !person.isAdmin) return ADMIN_ONLY;
      }
      if (a.action === 'list') return await list();
      if (a.action === 'files') return filesList();
      if (turn && turn.viaToken === true) return TOKEN_REFUSED;
      // every other action shows a card with the agent's reason: refused without one, before anything is checked or asked
      { const missing = cardReason.missingReason(a); if (missing) return missing; }
      if (a.action === 'fetch') return await fetchModel(a, ctx, person, whoNow, denied);
      if (a.action === 'remove_file') return await removeModelFile(a, ctx, person, whoNow, denied);
      if (a.action === 'engine_update') return await engineUpdate(a, ctx, person, whoNow, denied);
      return await change(a.action, a, ctx, person, whoNow, denied);
    } catch (e) {
      return `Not changed: ${(e && e.message) || 'something went wrong'}.`;
    }
  }

  return { run, list, plan };
}

let singleton = null;
function getLocalModelTool() { return singleton || (singleton = createLocalModelTool()); }

module.exports = {
  TOOL: { name: TOOL_NAME, description: DESCRIPTION, parameters: PARAMETERS },
  TOOL_NAME, DESCRIPTION, hubTurnOffered, HUB_ORIGINS, TOKEN_REFUSED, NO_OWNER, PARAMETERS, OPTIONS, NOT_OFFERED, ADMIN_ONLY, STORE,
  zodShape, createLocalModelTool, getLocalModelTool, programOf, words, runnableProblem, detailsOf, summary, statusOf, cardProblem, unseenChanges, unseenOnAdd, onlyUsedFields, NO_UNDO,
};
