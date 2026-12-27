'use strict';

/**
 * worker-policy.js — how agents delegate work.
 *
 * Claude SDK agents receive the whole Claude Code toolset, which includes the
 * SDK's built-in sub-agent tool ("Agent", formerly "Task"). Left alone, agents
 * reach for it first: it advertises itself for parallel and multi-step work,
 * while the hub's own consult_agent read like a way to "ask a question".
 * The owner's intent is the opposite: delegate to agents INSIDE the platform
 * (they have their own models, personalities, memory and show up as workers
 * in the UI), and keep SDK sub-workers as an option.
 *
 * Setting `sdkWorkers` (data/settings.json, /api/sdk_workers):
 *   'fallback' (default)  platform agents first; SDK sub-workers allowed only
 *                         when platform agents cannot do the job
 *   'allow'               no steering; the SDK tool competes freely (old behaviour)
 *   'off'                 SDK sub-agent tool is removed from the agent entirely
 */

const { isIsolated } = require('./isolation');
const { LEAD_BLURB } = require('./lead-look');

/** The one line an agent kept to itself gets instead of any text about other agents or the shared memory. */
const ISOLATED_PROMPT_LINE = 'You are kept to yourself: you can use the internet and your own files, but you cannot reach other agents or the shared memory.';

const MODES = ['fallback', 'allow', 'off'];
const DEFAULT_MODE = 'fallback';
const SDK_SUBAGENT_TOOLS = ['Agent', 'Task'];   // current and legacy names of the SDK's built-in sub-agent tool

function normalizeMode(v) {
  const m = String(v || '').trim().toLowerCase();
  return MODES.includes(m) ? m : DEFAULT_MODE;
}

function getMode() {
  try { return normalizeMode(require('./settings').getSetting('sdkWorkers', DEFAULT_MODE)); }
  catch { return DEFAULT_MODE; }
}

/** One-line capability hint derived from the model id, so agents can pick a worker without a lookup. */
function strengthsFor(model) {
  const m = String(model || '').toLowerCase();
  if (!m) return 'model not configured';
  if (m.startsWith('local/')) return 'local model served by the hub\'s own proxy (llama-swap): private and free; one model per GPU at a time, engines swapped on demand';
  if (m.startsWith('ninfer/')) return 'local model (NInfer): private and free to run; good for bulk, drafts and sensitive text work';
  if (m.startsWith('lmstudio/') || m.startsWith('ollama/') || m.startsWith('omlx/')) return 'local model: private and free to run, slower; good for bulk or sensitive text work';
  if (m.startsWith('codex-cli/')) return 'OpenAI via Codex CLI (ChatGPT subscription), full tools: second-vendor coding, review, shell work';
  if (m.startsWith('codex/')) return 'OpenAI Codex: text-only (no tools); good for a second-vendor take on code or reasoning';
  if (m.startsWith('google/')) return 'Gemini: second-vendor perspective, very long context';
  if (m.startsWith('perplexity/')) return 'Perplexity: live web research with citations';
  if (m.includes('haiku')) return 'fast and cheap, full tools: searches, lookups, summaries, reformatting';
  if (m.includes('opus') || m.includes('fable') || m.includes('mythos')) return 'deepest reasoning, full tools: hard analysis, critique, review';
  if (m.includes('sonnet') || m.startsWith('claude-sdk/')) return 'strong general worker, full tools: coding, multi-step file work, research';
  if (m.startsWith('openai/')) return 'OpenAI model: second-vendor perspective';
  return 'general model';
}

/**
 * @param {Array<{name,display,model,category}>} agents
 * @param {object} o
 * @param {string} o.selfName            the delegating agent (excluded)
 * @param {(name:string)=>boolean} [o.isActive]  true if that agent is mid-turn right now
 */
function buildRoster(agents, { selfName, isActive = () => false } = {}) {
  return (agents || [])
    .filter(a => a && a.name && a.name !== selfName && !isIsolated(a) && (a.category === 'worker' || a.teamRole === 'challenger' || a.teamRole === 'worker'))
    .map(a => ({ name: a.name, display: a.display || a.name, model: a.model || '', strengths: strengthsFor(a.model), teamRole: a.teamRole || null, busy: !!isActive(a.name) }));
}

function rosterLines(roster, namesOnly = false) {
  if (!roster.length) return '_(no agents are tagged category "worker" — call list_agents to see who you can consult)_';
  if (namesOnly) return roster.map(w => `\`${w.name}\``).join(', ');   // slim prompt (lib/prompt-slim): names only, list_agents gives the rest
  return roster.map(w => `- \`${w.name}\` (${w.model || 'no model'}) — ${w.strengths}${w.teamRole === 'challenger' ? ' — challenger: adversarial review and second opinions' : ''}${w.busy ? ' — **busy right now** (a consult runs on a temporary stand-in with the same model)' : ''}`).join('\n');
}

/** Most specialist entry lines in a prompt. */
const SPECIALIST_MAX_LINES = 60;
/** Most UTF-8 bytes the specialist entry lines (with their newlines) may use. */
const SPECIALIST_MAX_BYTES = 6144;
/** Most UTF-8 bytes the list of names in an "Also:" / names-only line may use. */
const SPECIALIST_NAMES_BYTES = 2048;
/** Most characters of one specialist description. */
const SPECIALIST_DESC_MAX = 120;

const SPECIALIST_INSTRUCTION = 'For work in one of these fields, ask the matching specialist with `consult_agent` instead of answering from general knowledge. The words after each name only say what that agent is for.';
const SPECIALIST_HEADER = '\n\n## Specialists you can ask\n' + SPECIALIST_INSTRUCTION + '\n';
/** Added for an agent whose content stays on its own service (medical, legal, the keep-on-box list). */
const SPECIALIST_OWN_SERVICE = 'Your work stays on your own AI service: ask only agents whose model runs on the same service as yours (`list_agents` shows each model).\n';

/**
 * Flattens text to at most `max` characters: control characters and every run of whitespace (including U+2028/U+2029)
 * become one space, `<`, `>`, backtick and `*` are removed; a long text is cut at the last space before `max`
 * (a hard cut when that space is before 60% of `max`) with '…' appended, so the result is at most `max` characters.
 * @param {*} text @param {number} max
 * @returns {string}
 */
function oneLine(text, max) {
  const s = String(text ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\ufeff]+/g, ' ')
    .replace(/[<>`*]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (max == null || s.length <= max) return s;
  const room = max - 1;                                  // room left for the trailing '…'
  let cut = s.lastIndexOf(' ', room);
  if (cut < 0 || cut < Math.floor(max * 0.6)) cut = room;   // hard cut when there is no space (or too early)
  return s.slice(0, cut).trimEnd() + '…';
}

/**
 * Builds the specialist roster fresh from the agents array on every call (nothing is cached, nothing is mutated).
 * An agent is included when it has a name, is not `selfName`, is not isolated, is NOT already on the worker list
 * (category 'worker' or teamRole 'challenger'/'worker'), and its category is 'specialist' (a missing category counts
 * as 'specialist') or 'primary' with a non-blank blurb, except a lead (lead === true) whose trimmed blurb is the shipped
 * LEAD_BLURB (lib/lead-look): that text is there for the lead's own card, not to offer it to others; every other category (experimental, linked, ...) is left out.
 * display = oneLine(agent.display || agent.name, 60); desc = oneLine(agent.blurb, 120), '' when there is none: never text from the
 * agent's own workspace files, which it can edit itself and which would then speak in every other agent's prompt. Never the model.
 * @param {Array<{name,display,blurb,category,teamRole,model}>} agents
 * @param {{selfName?: string}} [o]
 * @returns {Array<{name: string, display: string, desc: string}>} sorted by display name, then by name
 */
function buildSpecialists(agents, { selfName } = {}) {
  return (agents || [])
    .filter(a => a && typeof a === 'object' && a.name && a.name !== selfName && !isIsolated(a)
      && a.category !== 'worker' && a.teamRole !== 'challenger' && a.teamRole !== 'worker'
      && !(a.lead === true && String(a.blurb || '').trim() === LEAD_BLURB)
      && (a.category == null || a.category === 'specialist' || (a.category === 'primary' && String(a.blurb || '').trim() !== '')))
    .map(a => ({ name: a.name, display: oneLine(a.display || a.name, 60), desc: oneLine(a.blurb, SPECIALIST_DESC_MAX) }))
    .sort((x, y) => x.display.toLowerCase().localeCompare(y.display.toLowerCase()) || String(x.name).localeCompare(String(y.name)));
}

/** As many names as fit in SPECIALIST_NAMES_BYTES, written as `a`, `b`, `c` plus a ' and N more' note when some do not fit. */
function specialistNamesList(names) {
  const kept = [];
  let bytes = 0;
  for (const n of names) {
    const piece = '`' + n + '`';
    const size = Buffer.byteLength(piece, 'utf8') + (kept.length ? 2 : 0);   // + ', ' between names
    if (size > SPECIALIST_NAMES_BYTES) break;                               // the first that does not fit ends the list
    if (kept.length && bytes + size > SPECIALIST_NAMES_BYTES) break;
    bytes += size;
    kept.push(piece);
  }
  let out = kept.join(', ');
  if (kept.length < names.length) out += (out ? ' ' : '') + 'and ' + (names.length - kept.length) + ' more';
  return out;
}

/**
 * The specialist block of a prompt: '' for an empty or missing list, otherwise a header, the instruction line,
 * and one '- `name` (Display) — desc' line per agent (the display part is left out when it equals the name ignoring
 * case; the desc part when the desc is empty). Lines are added while the count is <= SPECIALIST_MAX_LINES and the
 * entry lines (with newlines) stay within SPECIALIST_MAX_BYTES; the first that does not fit and everything after it
 * are listed by name on one 'Also: `a`, `b`, `c` (`list_agents` for the rest).' line (SPECIALIST_NAMES_BYTES limit).
 * With `namesOnly`: no entry lines, only '`a`, `b`, `c` (`list_agents` says more).' (same names limit).
 * @param {Array<{name: string, display: string, desc: string}>} list
 * @param {{namesOnly?: boolean, ownServiceOnly?: boolean}} [o]  ownServiceOnly adds the line that keeps its content on its own service
 * @returns {string}
 */
function specialistsText(list, { namesOnly = false, ownServiceOnly = false } = {}) {
  if (!list || !list.length) return '';
  const head = SPECIALIST_HEADER + (ownServiceOnly ? SPECIALIST_OWN_SERVICE : '');
  if (namesOnly) {
    return head + specialistNamesList(list.map(s => s.name)) + ' (`list_agents` says more).\n';
  }
  let bytes = 0;
  let kept = 0;
  const lines = [];
  for (const s of list) {
    if (kept >= SPECIALIST_MAX_LINES) break;
    const same = String(s.display).toLowerCase() === String(s.name).toLowerCase();
    const line = `- \`${s.name}\`${same ? '' : ` (${s.display})`}${s.desc ? ` — ${s.desc}` : ''}\n`;
    const size = Buffer.byteLength(line, 'utf8');
    if (bytes + size > SPECIALIST_MAX_BYTES) break;
    bytes += size;
    kept++;
    lines.push(line);
  }
  const rest = list.slice(kept);
  let out = head + lines.join('');
  if (rest.length) {
    out += 'Also: ' + specialistNamesList(rest.map(s => s.name)) + ' (`list_agents` for the rest).\n';
  }
  return out;
}

/** The delegation text every model path gets (SDK, gateway, Codex): one constant, bare tool names, true everywhere. */
function platformPolicyText(roster, { isolated = false, namesOnly = false } = {}) {
  if (isolated) return `\n\n${ISOLATED_PROMPT_LINE}`;
  return `

## DELEGATION POLICY (set by the hub owner)
When you hand work to another agent, use agents INSIDE this platform via the \`consult_agent\` tool. They run on their own models, carry their own personality and memory, and appear to the user as named workers.

Platform workers available to you:
${rosterLines(roster, namesOnly)}
Any other named agent can be consulted too (\`list_agents\`).

How to delegate well:
- Give the worker a complete, self-contained brief: goal, exact paths, constraints, and the shape of the answer you want back. It does not see your conversation.
- For parallel work, issue several \`consult_agent\` calls to DIFFERENT workers in the same message. One agent handles one job at a time. If the agent you consult is busy, your request is QUEUED, not lost: the hub runs it when that agent is free and delivers the reply at the start of your next turn. If the job cannot wait, send it to a free worker instead.
- Tool calls in one message run together when they are \`consult_agent\`, \`spawn_workers\`, \`list_agents\`, the read/search memory tools or the job tools (\`run_job\`, \`job_status\`, \`job_cancel\`, \`list_jobs\`). Any other tool, such as a memory write or \`ask_user\`, runs alone and in the order you gave. Do not put a call in the same message as another call whose result it depends on.
- Match the job to the worker: cheap lookups to a fast model, hard review to a strong one, a second opinion to a different vendor.
- Need several hands at once, or a specific model, and no named agent's personality or memory matters? Use \`spawn_workers\`: it creates temporary workers in parallel, each on a model YOU pick from everything this install can reach (Claude, OpenAI, Gemini, local...). A worker on a Claude model gets the full Claude Code harness, so this covers everything the SDK sub-agent tool does, without being tied to one vendor.
- Workers cannot consult further workers. Verify what comes back before relying on it.`;
}

/** Markdown block appended to an SDK agent's system prompt. Empty for 'allow'. */
function policyText(mode, roster, { isolated = false } = {}) {
  if (isolated) return `\n\n${ISOLATED_PROMPT_LINE}`;
  mode = normalizeMode(mode);
  if (mode === 'allow') return '';

  const head = platformPolicyText(roster);

  if (mode === 'off') {
    return head + `

The SDK's built-in sub-agent tool ("Agent"/"Task") is DISABLED on this hub. Platform agents are the only way to delegate. If they cannot do a job, do it yourself or tell the user what is blocking you.`;
  }

  return head + `

The SDK's built-in sub-agent tool ("Agent"/"Task") is a FALLBACK, not the default. Use it only when neither named platform agents nor \`spawn_workers\` can do the job, for example:
- the job needs an isolated git worktree,
- \`spawn_workers\` failed or the model you need is unreachable through it.
When you do fall back, say so in one line and give the reason, so the user can see why platform agents were not used.`;
}

function disallowedToolsFor(mode) {
  return normalizeMode(mode) === 'off' ? [...SDK_SUBAGENT_TOOLS] : [];
}

/** Description for the consult_agent tool. In 'allow' mode this is the historical wording. */
function consultDescription(mode) {
  if (normalizeMode(mode) === 'allow') {
    return 'Ask another named Hub agent a question. The agent uses its own personality, model, and tools. Use for different perspectives or specialized knowledge.';
  }
  return 'Delegate a task or question to another agent inside this platform. This is the PRIMARY way to hand off work: the agent runs on its own model with its own personality, memory and tools, and shows up to the user as a named worker. Send a complete, self-contained brief. For parallel work, call this several times in one message with DIFFERENT agents (each agent runs one job at a time). Also good for a second opinion from a different model or vendor.';
}

/** What a consult returns when the target agent is mid-turn, instead of an empty "(no response)". */
function busyMessage(target, roster) {
  const idle = (roster || []).filter(w => !w.busy && w.name !== target);
  const alt = idle.length
    ? `Free platform workers right now: ${idle.map(w => `\`${w.name}\` (${w.strengths.split(':')[0].split(',')[0]})`).join(', ')}. Re-send this brief to one of them.`
    : 'No other platform worker is free right now. Wait and retry, do the task yourself, or (if the hub allows it) fall back to an SDK sub-worker and say why.';
  return `[AGENT BUSY] "${target}" is in the middle of another turn and cannot take this job now. Nothing was run. ${alt}`;
}

module.exports = {
  ISOLATED_PROMPT_LINE, platformPolicyText, MODES, DEFAULT_MODE, SDK_SUBAGENT_TOOLS,
  normalizeMode, getMode, strengthsFor, buildRoster, policyText, disallowedToolsFor, consultDescription, busyMessage,
  SPECIALIST_MAX_LINES, SPECIALIST_MAX_BYTES, SPECIALIST_NAMES_BYTES,
  buildSpecialists, specialistsText,
};
