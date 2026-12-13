'use strict';

/**
 * sdk-chat.js — Chat engine for My Maestro AI
 *
 * Routes all LLM traffic through multi-provider LLM routing.
 * Handles streaming, tool calling, conversation management, agent consultation,
 * and auto-memory. No direct vendor API keys — everything via gateway.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { chatCompletionStream, parseSSEStream, chatCompletion, supportsImages, resolveProvider } = require('./gateway-client');
const { accumulateToolCallDelta } = require('./tool-call-deltas');
const { callUsageFallback } = require('./call-usage');             // usage of a model call the provider reported none for
const consultQueue = require('./consult-queue');                   // a consult to a busy agent is queued, not dropped
const consultLive = require('./consult-live');                     // a consult whose answering turn is running is noted, so a restart can ask it again
const askBackLib = require('./consult-ask-back');                  // the consulted agent may ask the asking agent one question (behaviour change consult-ask-back)
const voiceCall = require('./voice/call');                         // agents on a voice call: hub-started turns for them wait for the person
const contextWindow = require('./context-window');                 // real window per SDK model (200K vs 1M)
const walletTools = require('./wallet/tools');             // on-chain wallet: only for agents in settings.walletAgents (default: trader)
const mailTools = require('./agent-mail/tools');           // agent mailbox (read, search, draft): only for an agent whose mailbox is connected
const commsTools = require('./comms/tools');              // messaging channels (Telegram etc): only for agents listed per-channel
const temporalWorkers = require('./temporal-workers');
const WORKER_EFFORT_DESC = `Optional reasoning effort for this worker: ${temporalWorkers.WORKER_EFFORTS.join(', ')}. Omit or "default" keeps the model's own. A model that spends its whole answer on thinking returns nothing: give it "medium" or "low".`;
const teamPlanLib = require('./team-plan');   // team_plan / team_set tools and the Build Team facts: the lead proposes a team, the person approves, the hub applies
const modelOfferLib = require('./model-offer-switch');   // model_offer tool: the lead lists and switches a model suggestion at the owner's request
const featureGuideToolLib = require('./feature-guide-tool');   // feature_guide tool: the lead reads the feature guide and records what the owner was told or said no to
const behaviourSwitchLib = require('./behaviour-switch');   // behaviour_change tool: the lead switches a behaviour change at the owner's request
const handOffTools = require('./hand-off-tools');   // hand_off and its companions (lib/hand-offs runs them)
const projectToolLib = require('./project-tool');   // project: the lead's own word on a project (offered beside hand_off)
const researchLib = require('./research');              // deep_research: the decision, the card, the background runner
const researchPrefsLib = require('./research-prefs');   // each person's deep research choice
const connectorAccessLib = require('./connector-access');   // connector_access tool: a lead gives/removes an agent's data connector access
const cardReasonLib = require('./card-reason');   // the reason a confirm card shows the person (required of every agent-called card tool)
const contextRefresh = require('./context-refresh');
const effortLib = require('./effort');   // per-agent reasoning effort, translated per route
const tierLib = require('./tier');   // per-agent speed/price tier (Standard / Fast / Economy), translated per route
/**
 * turnAgentRecord(name, all) -> the record a turn judges this name by: the agent's own record in `all`, else a
 * self-check virtual's own record, else null (each site then keeps its own fallback: a temporary worker maps to its parent).
 * Used ONLY at: the gate's getAgent, handsForTurn, leadFor, agentEffort, ownerOfAgent, memberOwned, client isolation,
 * statusExtras/ledger lookups, and lockbox/wire. NEVER feed it to isLeadAgent, leadAgentNames, ownerLeadNames, the hub
 * brief, the comms lead, list_tasks privileges, connectors (leadOnly), consultAllowed, decideTurnStart, scheduling,
 * access.canAccessAgent, wallet checks, approvals or allowances, push recipients or tiger teams: a check agent is
 * never a real lead, owner or member to any of those.
 */
function turnAgentRecord(name, all) {
  const own = (all || []).find(a => a && a.name === name);
  if (own) return own;
  try { const v = temporalWorkers.getVirtual(name); if (v && v.selfCheck === true && v.record) return v.record; } catch {}
  return null;
}
async function agentTier(agentName) { try { const a = turnAgentRecord(agentName, await getAgents()); return a ? tierLib.normalize(a.tier) : 'standard'; } catch { return 'standard'; } }   // lib/tier: the agent's saved speed/price tier
async function agentEffort(agentName) { try { const a = turnAgentRecord(agentName, await getAgents()); return a ? a.effort : 'default'; } catch { return 'default'; } }   // resumed Claude-client sessions: send what changed in their context   // ephemeral workers on any reachable model (spawn_workers)
const SDK_PERMISSION_MODE = ['acceptEdits', 'bypassPermissions'].includes(process.env.HUB_AGENT_PERMISSION_MODE)
  ? process.env.HUB_AGENT_PERMISSION_MODE : 'acceptEdits';
const childEnv = require('./child-env');                    // allow-listed environments for what a non-lead agent runs
// The lead rule for an environment. A lead's temporary worker (tw-…, resolved to the parent's record) is never a lead:
// it gets the filtered environment, not the lead's full one.
// A self-check agent is lead exactly when its own record says lead: true (so the check shows what a real lead's turn gets);
// childEnv.leadCheck itself is not widened.
const leadFor = (name) => { let v = null; try { v = temporalWorkers.getVirtual(name); } catch {} if (v && v.selfCheck === true) { const sc = turnAgentRecord(name, []); return () => !!(sc && sc.lead === true); } return v ? () => false : childEnv.leadCheck(); };
const jobs = require('./jobs');                          // detached jobs that outlive a turn and wake the agent when done (run_job)
const hubHalt = require('./hub-halt');                 // hub-wide kill switch flag (data/hub-halt.json)
const { consultDepthRefusal, spawnDepthRefusal, scheduleDepthRefusal, scheduleInputFor } = require('./consult-depth');   // one level only: the same depth rule for the gateway, Claude-client and Codex consult_agent
const consultImages = require('./consult-images');     // images attached to consult_agent / spawn_workers
const scheduledTasks = require('./scheduled-tasks');     // one-off / recurring tasks that wake an agent later (schedule_task)
const timeZoneLib = require('./timezone');   // local time of the person an agent works for (lib/timezone)
const codexCli = require('./codex-cli');                // codex-cli/<model>: OpenAI models on the owner's ChatGPT subscription via the Codex CLI
const codexUpdateLock = require('./codex-cli/update-lock');   // set while the Codex client is being replaced
const codexBridge = require('./codex-cli/bridge');      // hub tools for Codex, served over a per-turn MCP bridge
const appServer = require('./codex-cli/app-server');    // `codex app-server` transport: live turn/steer + turn/interrupt
const HUB_PKG_VERSION = require('../package.json').version;
const { spawn } = require('child_process');
const hubEvents = require('./hub-events');               // SSE stream of hub-initiated turns for open browser windows (/api/events)
const providerPacing = require('./provider-pacing');
const planLimitLib = require('./plan-limit');   // did a turn die on the subscription plan's usage limit (wakeAgent / startHubTurn: a scheduled task is resumed after the reset)
const turnRecover = require('./turn-recover');   // in-turn auto-recovery: a digest of the reply so far when the working memory has to be cleared (same model, never another)
const lengthStop = require('./length-stop');   // the words for a call that thought to the output limit; the local one-retry constants
const errorHelp = require('./error-help');   // provider errors in plain words for the reply text
const modelHealth = require('./model-health').getModelHealth();   // what each model has done here: marks in the pickers
const hubAuthMod = require('./auth');                   // service token for the hub's own loopback calls
const agentRequestsMod = require('./agent-requests');   // members' agents ask the admin for more agents
const access = require('./access');                     // owner scoping (members' agents only see their own)     // parallel delegation paced per provider: trip to serial on failure, retry, ramp back
// One pacing instance for every fan-out path (consult_agent, spawn_workers, stand-ins). Its events go on
// /api/events (desktop + mobile banners, web push) and its state into /api/hub/status and status_snapshot.
// Workers allowed at once per AI service: the admin's saved workersAtOnce applies from the first run (setCaps on save).
const savedCaps = (() => { try { return require('./settings').getSetting('workersAtOnce'); } catch { return undefined; } })();
const pacing = providerPacing.getPacing({ caps: providerPacing.resolveCaps(savedCaps), onEvent: (ev) => { try { hubEvents.events.publish(ev.type, ev); } catch {} } });
const pacingLimiter = { run: (provider, fn, opts) => pacing.run(provider, fn, opts) };
// Per-agent tool policy + action-level approvals + spend ledger (lib/tool-policy, lib/approvals, lib/ledger,
// lib/policy-gate). One gate for every path: Claude SDK PreToolUse hook, gateway tool loop, Codex bridge and
// Codex command approvals. Approval events go on /api/events (cards on desktop and mobile, web push).
const toolPolicy = require('./tool-policy');
const planUsage = require('./plan-usage');   // subscription usage windows + automatic model fallback at the weekly limit
const approvalsMod = require('./approvals');
const ledgerMod = require('./ledger');
const policyGate = require('./policy-gate');
const workerGrants = require('./worker-grants');              // what a temporary worker inherits from its parent agent
const allowances = toolPolicy.createAllowances();
const approvals = approvalsMod.getApprovals({ allowances, onEvent: (ev) => { try { hubEvents.events.publish(ev.type, ev); } catch {} try { require('./tasks-view').poke('approval'); } catch {} },
  agentIdentity: (name) => cardAgentIdentity(name),   // the card's header: who asks (display name, icon)
  timeoutMs: () => { let m = 60; try { m = Number(require('./settings').getSetting('approvalTimeoutMinutes', 60)); } catch {} return (Number.isFinite(m) && m > 0 ? m : 60) * 60000; } });
const ledger = ledgerMod.getLedger({
  getCaps: () => { try { return require('./settings').getSetting('ledger', {}) || {}; } catch { return {}; } },
  getCredits: () => { try { return require('./settings').getSetting('apiCredits', {}) || {}; } catch { return {}; } },
  // Monthly spending cap notices (80% and 100%): a hub event and a push to the admins, once per period each.
  publish: (type, data) => { try { hubEvents.events.publish(type, data); } catch {} },
  notify: (payload) => { try { require('./push').getPush().notify(payload, { urgency: 'high', adminsOnly: true }); } catch {} },
});
// Which link a model call was made for and who started its turn, for the ledger row (null fields when unknown).
function ledgerCallerOf(agentName) {
  try {
    const fields = (turn) => {
      const net = turn.net, starter = turn.starter;
      return {
        link: net && typeof net === 'object' && typeof net.linkId === 'string' ? net.linkId : undefined,
        // A turn that names no starter (one started before starters were recorded) is the hub's own.
        callerKind: starter && typeof starter === 'object' ? starter.kind : 'hub',
        callerId: starter && typeof starter === 'object' ? starter.id : undefined,
      };
    };
    // A temporary / virtual worker's turn belongs to its registered root (as workerAttributionFor walks it).
    let name = agentName;
    for (let i = 0; i < 5 && name; i++) {
      const t = turnRegistry.get(name);
      if (t) return fields(t);
      const v = temporalWorkers.getVirtual(name);
      name = v && v.parent ? String(v.parent) : null;
    }
    return {};
  } catch { return {}; }
}
// The monthly spending cap's one choke point: every pay-per-use request in lib/gateway-client asks the ledger first.
try { require('./gateway-client').setSpendGate((a) => ledger.monthlyGate(a)); } catch {}
const sessionCostSeen = new Map();   // `${agent}|${sessionId}` -> last total_cost_usd the SDK reported (session running total)
const transcript = require('./transcript').getTranscript();   // every turn of every agent, searchable (lib/transcript)
const records = require('./records');                            // always-loaded per-agent documents (lib/records)
// Agent-authored context compression (lib/compaction): the agent writes its own carry-forward; the hub
// resets the provider session only when the agent's compaction mode is 'on'.
const contextBudget = require('./context-budget');                 // elastic prompt assembly for gateway/local models
const promptSlim = require('./prompt-slim');                        // the slim prompt profile for local and small-window agents (spec B)
const turnBudget = require('./turn-budget');                        // fits each model call into the window: trims this turn's old tool results, then old history
const { effectiveOutputTokens } = require('./output-cap');         // the output-token ceiling (hosted table; a local model's window)
// agent -> random token carried by that agent's own compression turns (origin.compactionTurn); only a matching token is admitted
// while the agent is compressing. Removed from the origin before the turn is logged, broadcast or stored.
const compactionTurnTokens = new Map();
const compaction = require('./compaction').getCompaction({
  post: (agent, message) => {
    let token = compactionTurnTokens.get(agent);
    if (!token) { token = require('crypto').randomUUID(); compactionTurnTokens.set(agent, token); }
    return postHubTurn(agent, message, { origin: { kind: 'task', from: 'hub', label: 'context compression', compactionTurn: token } });
  },
  isBusy: (agent) => turnActive(agent),   // a turn of that agent runs: the compression turn waits for it (lib/compaction); the raw check, not isAgentActive (that includes the compression itself)
  resetSession: async (agent) => { clearAgentSessionId(agent); },   // gateway agents have no session: their recent window restarts at compactedAt
  getAgent: (name) => { try { return require('./agents').getAgentsSync().find(a => a.name === name) || null; } catch { return null; } },
  getSetting: (k) => { try { return require('./settings').getSetting(k); } catch { return undefined; } },
  onEvent: (ev) => {
    try { hubEvents.events.publish(ev.type, ev); } catch {}
    try { if (ev && (ev.type === 'compaction_start' || ev.type === 'compaction_active' || ev.type === 'compaction_end')) onCompactionBoundary(ev); } catch {}
  },
  // A session is only closed when the agent's brief was really written during the compression run.
  briefStatus: async (agent) => { try { const st = fs.statSync(path.join(records.folderFor(agent), require('./compaction').BRIEF_FILE)); return { exists: true, bytes: st.size, mtimeMs: st.mtimeMs }; } catch { return { exists: false, bytes: 0, mtimeMs: 0 }; } },
  // Assisted mode: the recent transcript since the last compression, oldest first, and slice size from the model's window.
  getRecentRows: async (agent, { since = null } = {}) => transcript.search(agent, '', { kinds: ['user', 'assistant'], from: since, limit: 100 }).reverse(),
  chunkCharsFor: async (agent) => {
    try {
      const rec = require('./agents').getAgentsSync().find(a => a.name === agent) || {};
      const { window } = await contextBudget.windowForAgent(rec, rec.model, { lmStudioUrl: (() => { try { return require('./settings').getProviderUrl('lmstudio'); } catch { return null; } })(), ninferUrl: (() => { try { return require('./settings').getProviderUrl('ninfer'); } catch { return null; } })(), omlxUrl: (() => { try { return require('./settings').getProviderUrl('omlx'); } catch { return null; } })() });
      return contextBudget.tokensToChars(Math.round(window * 0.35));
    } catch { return 12000; }
  },
});
/** A hub-started, non-ephemeral turn for an agent over the loopback chat endpoint; resolves with the reply text. A turn the hub
 *  did not run (any non-2xx answer: 409 busy or held by a voice call, 503 halted or paused after a restore) rejects with
 *  err.status, err.busy (409) and the hub's own reason, so a caller never mistakes a refused turn for an empty reply. */
function postHubTurn(agent, message, { origin = { kind: 'task', from: 'hub' } } = {}) {
  return new Promise((resolve, reject) => {
    const auth = require('./auth');
    const body = JSON.stringify({ agent, message, origin });
    const req = require('http').request({ hostname: '127.0.0.1', port: parseInt(process.env.PORT || '8888', 10), path: '/api/chat', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), [auth.SERVICE_HEADER]: auth.SERVICE_TOKEN } }, (res) => {
      let data = ''; res.on('data', c => { data += c; });
      res.on('end', () => {
        let j = null; try { j = JSON.parse(data); } catch { j = null; }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const why = j && typeof j === 'object' ? String(j.detail || j.error || j.reason || '') : '';
          const e = new Error(`${res.statusCode === 409 ? (j && (j.error === 'on_voice_call' || j.detail === 'on_voice_call') ? 'the agent is on a voice call' : 'the agent is busy') : 'the hub refused the turn'} (HTTP ${res.statusCode}${why ? `: ${why.slice(0, 160)}` : ''})`);
          e.status = res.statusCode; e.busy = res.statusCode === 409;
          reject(e); return;
        }
        resolve(j && typeof j.response === 'string' ? j.response : '');
      });
    });
    req.on('error', reject); req.setTimeout(30 * 60 * 1000, () => req.destroy(new Error('hub turn timed out')));
    req.write(body); req.end();
  });
}
const agentRequests = agentRequestsMod.getAgentRequests({
  onEvent: (ev) => { try { hubEvents.events.publish(ev.type, ev); } catch {} },
  createTeam: (o) => require('./teams').createTeamForUser(o),
  createAgent: (name, model, personality, skills, category, owner, extra) => require('./agents').createAgent(name, model, personality, skills, category, owner, extra),
  appendLog: (agent, role, text) => appendConversationLog(agent, role, text),
  getUser: (id) => { try { return hubAuthMod.getAuth().getUser(id); } catch { return null; } },
  defaultModel: () => { try { return require('./settings').getSetting('memberDefaultModel', 'claude-sdk/claude-sonnet-5-5'); } catch { return 'claude-sdk/claude-sonnet-5-5'; } },
});
const REQUEST_AGENT_DESC = 'Ask the hub administrator for a new permanent agent or a whole team (medical or legal) for the person you work for. You cannot create agents yourself; for a short parallel task use spawn_workers instead. Give a clear description of what it is for; the administrator approves or declines and a hub notice appears in your chat.';
const RENAME_ME_DESC = 'Change your own display name (what the person you work for sees). Use it when they tell you what to call you.';
const FOR_OWNER_DESC = 'Mark your reply in this turn as one the person you work for must see: it needs their answer, a decision or an approval, or they asked to be told. Only for turns the hub started (a scheduled task, a job notice, a consultation reply delivered to you, a monitor alert); otherwise the reply is folded into a closed card in their chat. Call it once, with a one-line reason. A question for them still goes through ask_user. Set asks: true when it needs their answer or a decision, or requested: true when they asked you to tell them ("let me know when..."); requested also works in a turn they started.';
// agent -> { turnId, reason, at }: the reply of that turn shows open in the chat (appendConversationLog adds for_owner to its saved entry).
const forOwnerMarks = new Map();
// builtTurn: the turn that was running when the tool list was built (null when none was known); a handler kept from an
// earlier turn must not mark the one running now.
// onlyPerson: the person who asked for this work (hub-built, from the hand-off or job record; never from tool arguments): the
// requested push then goes to that person's devices only.
function handleForOwner(agentName, { reason, asks, requested } = {}, builtTurn = null, offered = true, onlyPerson = null) {
  if (!offered) return 'This turn cannot be marked for the owner; put what matters in your reply to the agent that started it.';
  const isRequested = requested === true;
  const why = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  let turn = null;
  try { turn = hubEvents.events.turnFor(agentName); } catch {}
  if (!turn || !turn.active || !turn.turnId) return 'No turn is running, so there is nothing to mark.';
  if (builtTurn && builtTurn !== turn.turnId) return 'This tool belongs to an earlier turn; nothing was marked.';
  const kind = turn.origin && turn.origin.kind;
  // requested: true is accepted in a turn they started too (the reply already shows; the push still goes when they have left)
  // a program's origin-less turn has origin.kind 'user' too, but the pages fold it (the turn's live by is 'program'): it can be marked
  const programTurn = kind === 'user' && turn.by === 'program';
  if (!isRequested && !programTurn && (!kind || kind === 'user' || kind === 'comms')) return 'Not needed here: the person started this turn, so your reply already shows open.';
  if (kind === 'consultation') return 'Your answer here goes back to the agent that asked; a consultation stays folded in the chat, so there is nothing to mark.';
  forOwnerMarks.set(agentName, { turnId: turn.turnId, reason: why, at: Date.now() });
  // The archive keeps the mark too (the chat log is trimmed; the main view of older history reads it from here).
  try { transcript.record({ agent: agentName, kind: 'system', tool: 'for_owner', text: why || 'for owner', turnId: turn.turnId, origin: kind, meta: { for_owner: true }, dedupeKey: turn.turnId }); } catch {}   // one row per marked turn, even with the same reason
  try { hubEvents.events.publish('for_owner', { agent: agentName, reason: why, turnId: turn.turnId, origin: turn.origin, ...(isRequested ? { requested: true, ...(onlyPerson ? { onlyPerson: String(onlyPerson).slice(0, 64) } : {}) } : asks === true ? { asks: true } : {}) }); } catch {}
  return 'Marked: your reply will show open in the chat, and their phone gets a notice.';
}
/** The metadata to merge into an agent's assistant entry saved now: for_owner when this turn was marked. */
function forOwnerMetaFor(agentName) {
  const mark = forOwnerMarks.get(agentName);
  if (!mark) return null;
  const turn = runningTurn(agentName);
  if (!turn || turn.turnId !== mark.turnId) return null;
  return { for_owner: true, for_owner_reason: String(mark.reason || '').slice(0, 200) };
}
async function handleRequestAgent(agentName, { kind, name, description }) {
  const r = agentRequests.create({ byAgent: agentName, ownerId: await ownerOfAgent(agentName), kind, name, description });
  return r.ok ? `Request filed (${r.request.id}). The administrator will approve or decline it; you will see a hub notice here. Tell the person it is in and carry on.` : `Could not file the request: ${r.error}`;
}
// generate_image: a picture from an image model (Google / OpenAI), saved in the agent's Files folder (lib/image-gen).
async function filesRootFor(agentName) {
  const agents = await getAgents();
  const rec = agents.find(a => a.name === agentName) || { name: agentName };
  const owner = await ownerOfAgent(agentName).catch(() => null);
  const memberOwned = !!(owner && !adminIdSet().has(String(owner)));
  return require('./files').getFiles().rootForAgent(rec, { memberOwned });
}
async function isMemberOwnedAgent(agentName) {
  // fail closed: if the owner cannot be looked up, count the agent as a member's
  let owner;
  try { owner = await ownerOfAgent(agentName); } catch { return true; }
  return !!(owner && !adminIdSet().has(String(owner)));
}
async function handleGenerateImage(agentName, args = {}) {
  const imageGen = require('./image-gen');
  try {
    const root = await filesRootFor(agentName);
    const r = await imageGen.getImageGen({ getProviderKey: (p) => require('./settings').getProviderKey(p), getSetting: (k, d) => require('./settings').getSetting(k, d) })
      .generate({ agentName, root, extraRoots: [await getAgentWorkspace(agentName)], prompt: args.prompt, provider: args.provider, quality: args.quality, size: args.size, reference: args.reference || null, mask: args.mask || null, seed: args.seed, filename: args.filename || null, memberOwned: await isMemberOwnedAgent(agentName), log: console.log });
    try { require('./hub-events').events.publish('image_made', { agent: agentName, path: r.path, provider: r.provider, model: r.model, bytes: r.bytes, ms: r.ms }); } catch {}
    return imageGen.describe(r);
  } catch (e) {
    return `[NO IMAGE] ${e.message}`;
  }
}
const GENERATE_IMAGE_DESC = 'Make a picture (photo, illustration, icon, concept art) from a description with an image model, or edit a reference image from your Files folder or workspace. The file is saved in your Files folder and the reply gives you the markdown line to paste so the chat shows it. Google (Gemini image) by default; provider "openai" for the GPT image model. quality "best" for the top tier. provider "local" (when set up) edits a picture on this computer: private and free. Not for charts or diagrams: draw those yourself (chart / mermaid / svg blocks or matplotlib).';
const GENERATE_IMAGE_PROPS = {
  prompt: { type: 'string', description: 'What the picture should show: subject, style, composition, lighting, text to include. Be concrete.' },
  provider: { type: 'string', enum: ['google', 'openai', 'local'], description: 'Image model vendor. Default google. local = the picture model on this computer, when the owner has set one up: edits a picture you give it (reference required), free, and nothing leaves the computer; use it for private photos.' },
  quality: { type: 'string', enum: ['fast', 'best'], description: 'fast (default, cheap, seconds) or best (top model, slower, dearer).' },
  size: { type: 'string', enum: ['square', 'landscape', 'portrait'], description: 'Aspect. Default square.' },
  reference: { type: 'string', description: 'Absolute path of an image in your Files folder or workspace to edit or use as the base (optional).' },
  mask: { type: 'string', description: 'local only: absolute path of a black-and-white PNG in your Files folder; white = may change, black = keep.' },
  seed: { type: 'integer', description: 'local only: a whole number (0 to 4294967295). The same picture, instruction and seed give the same result; the reply names the seed used when the picture model reports it.' },
  filename: { type: 'string', description: 'Base name for the saved file (optional; a timestamp and the prompt are used otherwise).' },
};
/** The pictures/charts/diagrams guidance for an agent's instructions (lib/visuals-policy), with its own folder named. */
async function visualsTextFor(agentName) {
  try {
    const root = await filesRootFor(agentName);
    const hasImageTool = !!(require('./settings').getProviderKey('google') || require('./settings').getProviderKey('openai') || String(require('./settings').getSetting('imageLocalCommand') || '').trim());
    return require('./visuals-policy').policyText({ filesFolder: root, workspace: await getAgentWorkspace(agentName), hasShell: true, hasImageTool });
  } catch { return require('./visuals-policy').policyText({}); }
}
/** The lead agent's standing brief about this hub (lib/hub-map): a few lines of live facts and where the complete map is. */
async function hubBriefTextFor(agentName) {
  if (isIsolatedTurn(agentName)) return '';   // kept to itself: no hub brief (lib/isolation)
  try { return await require('./hub-map').getHubMap().briefFor(agentName); } catch { return ''; }
}
/** The "how to run a team" section (lib/team-guidance), one place for every model path; '' for a temporary worker, an agent that has it switched off, or any error. */
async function teamGuidanceTextFor(agentName) {
  if (isIsolatedTurn(agentName)) return '';   // kept to itself: nothing about teams or other agents (lib/isolation)
  try {
    // A behaviour change the owner has not turned on (lib/behaviour-changes): no agent gets the section.
    if (!require('./behaviour-changes').isOn('team-guidance')) return '';
    if (temporalWorkers.isVirtual(agentName)) return '';
    const agents = await getAgents();
    const rec = agents.find(a => a && a.name === agentName);
    // A member's agent gets the light text (the owner's rule for members: temporary workers, no permanent team).
    const member = !!(rec && rec.owner && !adminIdSet().has(String(rec.owner)));
    return require('./team-guidance').textFor({ agent: rec, isLead: isLeadAgent(agentName, agents), member });
  } catch { return ''; }
}
/** The "need a worker?" line (behaviour change 'ask-lead-for-workers'), independent of the team guidance: '' for a temporary worker, a lead,
 *  a non-primary admin-side agent, an unknown agent, or while the change is not on. A member's agents never hear of the admin's agents. */
async function askLeadTextFor(agentName) {
  if (isIsolatedTurn(agentName)) return '';   // kept to itself (lib/isolation)
  try {
    if (!require('./behaviour-changes').isOn('ask-lead-for-workers')) return '';
    if (temporalWorkers.isVirtual(agentName)) return '';
    const agents = await getAgents();
    const rec = agents.find(a => a && a.name === agentName);
    if (!rec || isLeadAgent(agentName, agents)) return '';
    const admins = adminIdSet();
    const memberOwned = !!(rec.owner && !admins.has(String(rec.owner)));
    const spec = 'with the job, a proposed name and the model tier you think it needs';
    if (!memberOwned) {
      if (rec.category !== 'primary') return '';
      const lead = leadAgentNames(agents, admins).find(n => { const l = agents.find(a => a && a.name === n); return l && (!l.owner || admins.has(String(l.owner))); });
      if (!lead) return '';
      return `\n\n## NEED A WORKER?\nWhen you need a worker or a specialist you don't have, consult ${lead} ${spec}. ${lead} decides with the person you work for.`;
    }
    const viaRequest = `\n\n## NEED A WORKER?\nWhen you need a worker or a specialist you don't have, use request_agent ${spec}; an admin decides.`;
    if (rec.category === 'primary') return viaRequest;
    const own = agents.find(a => a && a.name !== agentName && a.category === 'primary' && String(a.owner) === String(rec.owner));
    if (!own) return viaRequest;
    return `\n\n## NEED A WORKER?\nWhen you need a worker or a specialist you don't have, ask ${own.name} (consult_agent) ${spec}; it asks for the agent through its own request.`;
  } catch { return ''; }
}
/** How many figures the shared table of verified figures holds (data/verified-figures.json, env VERIFIED_FIGURES_FILE for tests;
 *  JSON {v:1, figures:[...]}): 0 when the file is missing or unreadable. */
function verifiedFigureCount() {
  try {
    const file = process.env.VERIFIED_FIGURES_FILE || path.join(__dirname, '..', 'data', 'verified-figures.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && Array.isArray(j.figures) ? j.figures.length : 0;
  } catch { return 0; }
}
/** The "verified figures" line (behaviour change 'verified-figures-guidance'): '' for a temporary worker, an unknown agent, a member's agent,
 *  while the change is not on, or while the table holds no figure. */
async function verifiedFiguresTextFor(agentName) {
  if (isIsolatedTurn(agentName)) return '';   // kept to itself (lib/isolation)
  try {
    if (!require('./behaviour-changes').isOn('verified-figures-guidance')) return '';
    if (temporalWorkers.isVirtual(agentName)) return '';
    const agents = await getAgents();
    const rec = agents.find(a => a && a.name === agentName);
    if (!rec || (rec.owner && !adminIdSet().has(String(rec.owner)))) return '';
    if (verifiedFigureCount() < 1) return '';
    return '\n\n## VERIFIED FIGURES\nBefore quoting a yearly limit, rate or threshold, check figure_lookup; when you verify one from an official source, save it with figure_record (link and date).';
  } catch { return ''; }
}
/** Check-ins on long work and suggestions for better ways of working (lib/work-practices), for primary agents, each only
 *  while its behaviour change is on (lib/behaviour-changes 'work-check-ins', 'work-suggestions', 'hand-off-guidance',
 *  'own-code-guidance', 'parallel-work', 'lead-follow-through'). */
async function workPracticesTextFor(agentName) {
  if (isIsolatedTurn(agentName)) return '';   // kept to itself: no text that sends it to other agents (lib/isolation)
  try {
    const bc = require('./behaviour-changes');
    // parallel-work is deliberately not gated on handOffOfTurn: inside a hand-off turn the agent leads that work and should split it;
    // lead-follow-through is gated the other way: a turn working on a hand-off for another agent (handOffOfTurn) is not given
    // FOLLOWING THROUGH (for_owner and the follow-up list are not offered there); the lead's own report turn carries origin.handOffReport,
    // not origin.handOff, so it is no hand-off turn and still gets the text
    const checkIns = bc.isOn('work-check-ins'), suggestions = bc.isOn('work-suggestions'), handOffs = bc.isOn('hand-off-guidance') && !handOffOfTurn(agentName), ownCode = bc.isOn('own-code-guidance'), parallel = bc.isOn('parallel-work');
    const followThrough = bc.isOn('lead-follow-through') && !handOffOfTurn(agentName);
    const batch = bc.isOn('batch-work');
    if (!checkIns && !suggestions && !handOffs && !ownCode && !parallel && !batch && !followThrough) return '';
    if (temporalWorkers.isVirtual(agentName)) return '';
    const agents = await getAgents();
    const rec = agents.find(a => a && a.name === agentName);
    if (!rec) return '';
    const admins = adminIdSet();
    const member = !!(rec.owner && !admins.has(String(rec.owner)));
    const isLead = !member && isLeadAgent(agentName, agents);
    const lead = member ? '' : (leadAgentNames(agents, admins).find(n => { const l = agents.find(x => x && x.name === n); return l && (!l.owner || admins.has(String(l.owner))); }) || '');
    // the build partner it names, when that agent exists (lib/hand-offs; the lead's brief notes agents without one)
    const partner = typeof rec.buildPartner === 'string' && agents.some(a => a && a.name === rec.buildPartner) ? rec.buildPartner : '';
    // content kept on its own service (a medical or legal team agent, the keep-on-box list): no other company's model is suggested
    const kept = (parallel || batch) && researchKeptOnBox(rec);
    return require('./work-practices').textFor({ agent: rec, isLead, member, leadName: lead, checkIns, suggestions, handOffs, partner, ownCode, parallel, kept, followThrough, batch });
  } catch { return ''; }
}
const teamUsageLib = require('./team-usage');
/** request_agent is not offered to an agent a link account (a remote install or device, user.kind 'link') owns. Anyone else, and any lookup error: offered as before. */
function requestAgentOffered(agentName) {
  try {
    let name = String(agentName || '');
    const v = temporalWorkers.getVirtual(name);
    if (v && v.parent) name = String(v.parent);
    const rec = require('./agents').getAgentsSync().find(a => a && a.name === name);
    if (!rec || !rec.owner) return true;
    const u = require('./auth').getAuth().getUser(String(rec.owner));
    return !!u && u.kind !== 'link';   // review r1: an owner that cannot be identified as a person gets no request_agent
  } catch { return false; }
}
/** Whether an agent's tool list offers team_usage at all: only an admin-side lead, only while worker-proposals is on
 *  (review r1: nothing new appears in agents' tool lists on an install where the owner hasn't decided). The handler checks
 *  the caller again either way. */
function teamUsageOffered(agentName) {
  try {
    if (!require('./behaviour-changes').isOn('worker-proposals')) return false;
    if (temporalWorkers.isVirtual(agentName)) return false;
    const all = require('./agents').getAgentsSync();
    const rec = all.find(a => a && a.name === agentName);
    return !!rec && (!rec.owner || adminIdSet().has(String(rec.owner))) && isLeadAgent(agentName, all);
  } catch { return false; }
}
/** team_usage (lib/team-usage): counts of how agents were used; a lead agent's only (a temporary worker counts as its parent). */
async function handleTeamUsage(agentName, args) {
  try {
    return teamUsageLib.runTeamUsage(agentName, args || {}, {
      agents: await getAgents(), adminIds: adminIdSet(), isLead: isLeadAgent,
      parentOf: (n) => { const v = temporalWorkers.getVirtual(n); return v ? (v.parent || null) : undefined; },
    });
  } catch (e) { return `[team_usage] could not read the usage: ${e.message}`; }
}
// figure_lookup / figure_record (lib/verified-figures): admin-side agents only (the member-owned test used by team_usage: an agent whose
// `owner` is set and is not an admin never gets them; a temporary worker counts as its parent). Offered here, and the handler checks the
// caller again, so a call that arrives anyway is refused. The caller name is the hub's own (the closure's agentName), never an argument.
const figuresLib = require('./verified-figures');
function figuresDeps() {
  return { agents: require('./agents').getAgentsSync() || [], adminIds: adminIdSet(), parentOf: (n) => { const v = temporalWorkers.getVirtual(n); return v ? (v.parent || null) : undefined; } };
}
function figuresOffered(agentName) {
  try { return !!figuresLib.allowedCaller(agentName, figuresDeps()); } catch { return false; }
}
function handleFigure(which, agentName, args) {
  try { return which === 'lookup' ? figuresLib.runLookup(agentName, args || {}, figuresDeps()) : figuresLib.runRecord(agentName, args || {}, figuresDeps()); }
  catch (e) { return `[figures] ${e.message}`; }
}
// The lead's follow-up list (lib/followups, behaviour change lead-follow-through): offered to an admin-side lead's own turns only
// (the same test as team_usage); the handler checks again. Off, or anyone else: no tool, and nothing changes.
const followUpsLib = require('./followups');
function followUpsOffered(agentName, depth = 0) {
  try {
    if (depth !== 0) return false;
    if (!require('./behaviour-changes').isOn('lead-follow-through')) return false;
    if (temporalWorkers.isVirtual(agentName)) return false;
    const all = require('./agents').getAgentsSync();
    const rec = all.find(a => a && a.name === agentName);
    return !!rec && (!rec.owner || adminIdSet().has(String(rec.owner))) && isLeadAgent(agentName, all);
  } catch { return false; }
}
function followUpStore() { return followUpsLib.getFollowUps(path.join(HUB_DIR, 'data')); }
function handleFollowUps(agentName, args, depth = 0) {
  if (!followUpsOffered(agentName, depth)) return 'The follow-up list is not available to you here.';
  return followUpsLib.getFollowUps(path.join(HUB_DIR, 'data')).runTool(agentName, args || {});
}
/** The lead's reminder after one of its hand-offs ended (lib/hand-offs onEnded; the report turn's reply, or at once for a cancel):
 *  one short hub turn that asks it to hand out the next item. Dropped quietly on any refusal; never retried. The day is the
 *  local date in the lead's zone (lib/timezone zoneForAgent: the person it works for, else the hub's zone, as the scheduler does). */
const followUpNudgesRunning = new Set();   // `lead|handOffId` of the reminders being decided in this process (resume never races them)
async function followUpNudge(record, { resume = false } = {}) {
  const key = record && record.id && record.caller ? `${record.caller}|${record.id}` : null;
  if (key) followUpNudgesRunning.add(key);
  try {
    await followUpNudgeBody(record, resume);
  } finally {
    if (key) followUpNudgesRunning.delete(key);
    // decided one way or another (reminder, refusal, error): the owed-reminder entry goes (a given reminder already removed it,
    // in the same save as its day count), after markNudged was saved
    try { if (record && record.id && record.caller) followUpStore().removePending(record.caller, record.id); } catch { /* best effort */ }
  }
}
// resume: the entry is still owed though the hand-off is in nudged[] = markNudged was saved but the reminder's turn never was
// admitted (a restart in between), so the wasNudged check is skipped; every other check stays.
// Accepted window: a crash between the turn's admission and the one save in store.given (day counted + entry removed) leaves the
// entry, so after the restart the reminder can be given once more.
async function followUpNudgeBody(record, resume = false) {
  try {
    if (!record || !record.id || !record.caller) return;
    const lead = record.caller;
    if (!followUpsOffered(lead, 0)) return;
    const store = followUpStore();
    const items = store.open(lead);
    if (!items.length) return;
    if (!resume && store.wasNudged(lead, record.id)) return;
    if (!store.markNudged(lead, record.id)) return;   // saved first: one reminder per hand-off, even across a restart
    const cap = followUpsLib.dailyCap(require('./settings').getSetting);
    const tz = require('./timezone');
    const day = tz.localDate(tz.zoneForAgent(lead));
    if (cap <= 0 || store.countOn(lead, day) >= cap) return;
    if (isAgentActive(lead)) { console.log(`[follow-ups] ${lead}: busy, no reminder for ${record.id}`); return; }
    const free = record.target && !isAgentActive(record.target) ? record.target : 'an agent';
    try {
      await startHubTurn(lead, followUpsLib.nudgePrompt({ count: items.length, free, items }), { origin: { kind: 'task', from: 'hub', label: 'Follow-up list' } });
    } catch (e) { console.log(`[follow-ups] ${lead}: no reminder for ${record.id} (${(e && e.message) || e})`); return; }
    // one save: the day counted and the owed entry gone. If that save fails (a full disk) the memory already holds both, so the
    // same state is written again until it is on disk; otherwise a later restart would read the old entry and remind twice.
    if (!store.given(lead, record.id, day)) retryFollowUpSave(store, `${lead} ${record.id}`);
  } catch (e) { console.warn(`[follow-ups] reminder failed: ${e && e.message}`); }
}
/** Writes the follow-up store again every ms until it succeeds (at most `left` tries). Never throws; the timers are unref'd.
 *  Until it is on disk the store is owed a write, and an orderly shutdown writes it first (flushFollowUps, server.js gracefulShutdown). */
let followUpSaveOwed = null;   // the store whose given reminder is not on disk yet
function retryFollowUpSave(store, what, { left = 60, ms = 30000, later = null } = {}) {
  console.warn(`[follow-ups] ${what}: the reminder was given but could not be saved; trying again`);
  followUpSaveOwed = store;
  const run = (n) => {
    const fire = () => {
      if (followUpSaveOwed !== store) return;   // already written (at shutdown, or by a later retry)
      let ok = false; try { ok = store.flush() === true; } catch { ok = false; }
      if (ok) { if (followUpSaveOwed === store) followUpSaveOwed = null; console.log(`[follow-ups] ${what}: saved`); return; }
      if (n > 1) run(n - 1); else console.warn(`[follow-ups] ${what}: still not saved; a restart before the next save may repeat this reminder once`);
    };
    try { if (typeof later === 'function') later(fire, ms); else { const t = setTimeout(fire, ms); if (t && t.unref) t.unref(); } } catch { /* never throws */ }
  };
  run(Math.max(1, left));
}
/** An orderly shutdown (server.js gracefulShutdown): a given reminder not yet on disk is written now, before the exit. Never throws. */
function flushFollowUps() {
  const store = followUpSaveOwed;
  if (!store) return true;
  let ok = false; try { ok = store.flush() === true; } catch { ok = false; }
  if (ok && followUpSaveOwed === store) followUpSaveOwed = null;
  if (!ok) console.warn('[follow-ups] could not write the follow-up list before shutting down; a reminder may repeat once');
  return ok;
}
/** After a restart: the reminders still owed (followUpStore().pendingList(): a report turn was admitted but the hub stopped before it
 *  ended). One pass after delayMs; every entry then has its own schedule (no waiting on another entry): it is dropped when too old
 *  (maxAgeMs) or when its hand-off is gone, and re-checked every retryMs while its report is not yet delivered (a report recovered
 *  without a new turn never triggers the reminder itself) or while the lead is busy. A delivered report and an idle lead: followUpNudge
 *  (resume: true) decides, under the daily cap and the other checks; a hand-off already in nudged[] still gets its reminder (marked,
 *  never admitted). An entry a normal report turn end already removed is simply forgotten. Off (lead-follow-through): nothing,
 *  entries stay. schedule(fn, ms) defaults to an unref'd setTimeout. Never throws. Returns the promise of the first check of every
 *  entry (null when none was scheduled); later re-checks go on in the background. now() is the clock the age check reads
 *  (Date.now; tests pass their own, so a slow machine never ages an entry by accident). */
function resumeFollowUpNudges({ delayMs = 15000, retryMs = 60000, maxAgeMs = 6 * 3600 * 1000, schedule = null, now = Date.now } = {}) {
  const later = typeof schedule === 'function' ? schedule : (fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); return t; };
  const inFlight = new Set();   // handOffIds being checked: never two checks of one entry at once
  const check = async (p) => {
    if (inFlight.has(p.handOffId)) return;
    inFlight.add(p.handOffId);
    let again = false;
    try {
      const store = followUpStore();
      const drop = (why) => { try { store.removePending(p.lead, p.handOffId); } catch {} console.log(`[follow-ups] ${p.lead}: dropped the pending reminder for ${p.handOffId} (${why})`); };
      if (!store.pendingList().some((e) => e.lead === p.lead && e.handOffId === p.handOffId)) return;   // decided meanwhile
      if (now() - p.at > maxAgeMs) return drop('too old');
      const rec = getHandOffRunner().get(p.handOffId);
      if (!rec) return drop('no such hand-off');
      if (!rec.report || rec.report.state !== 'delivered') { again = true; return; }   // asked again until delivered (or too old)
      if (isAgentActive(p.lead) || followUpNudgesRunning.has(`${p.lead}|${p.handOffId}`)) { again = true; return; }
      console.log(`[follow-ups] ${p.lead}: resuming the reminder for ${p.handOffId} after a restart`);
      await followUpNudge(rec, { resume: true });
    } catch (e) { console.warn(`[follow-ups] resume failed for ${p.handOffId}: ${e && e.message}`); }
    finally {
      inFlight.delete(p.handOffId);
      if (again) { try { later(() => check(p).catch(() => {}), retryMs); } catch { /* never throws */ } }
    }
  };
  try {
    return new Promise((resolve) => {
      later(async () => {
        try {
          if (!require('./behaviour-changes').isOn('lead-follow-through')) return;
          await Promise.all(followUpStore().pendingList().map((p) => check(p)));
        } catch (e) { console.warn(`[follow-ups] resume failed: ${e && e.message}`); }
        finally { resolve(); }
      }, delayMs);
    });
  } catch { return null; }
}
/** report_to_owner (hand_off, run_job): honoured only with the change on and in a turn a person typed (origin kind user, an
 *  account behind it; never a scheduled, hub-started, hand-off, consultation, Tiger Team or temporary-worker turn).
 *  -> { ok, personKey } or { ok: false, why } with the one line the tool result gives. */
function ownerReportFor(agentName, consultationDepth) {
  const no = (why) => ({ ok: false, why });
  try {
    if (!require('./behaviour-changes').isOn('lead-follow-through')) return no('Owner notices are not switched on');
    if (consultationDepth !== 0 || temporalWorkers.isVirtual(agentName) || handOffOfTurn(agentName)) return no('Not a turn the person typed');
    const t = turnRegistry.get(agentName);
    const kind = t && t.origin ? t.origin.kind : undefined;
    if (!t || t.tigerTeam || (kind && kind !== 'user')) return no('Not a turn the person typed');
    // Only the trusted per-turn signals count: the signed-in admin's own browser session (ownerTurnAgents, owner_turn) or a
    // signed-in member's own (memberTypedAgents, member_turn). A bare personKey is not enough: an API token's turn has one.
    const personKey = typeof t.personKey === 'string' && t.personKey ? t.personKey : null;
    if (ownerTurnAgents.has(agentName)) return { ok: true, personKey: personKey || 'owner' };
    if (memberTypedAgents.has(agentName) && personKey && personKey !== 'owner') return { ok: true, personKey };
    // An install without accounts: the owner's own browser turn (never a token or service turn; see accountlessOwnerTypedAgents).
    if (accountlessOwnerTypedAgents.has(agentName)) return { ok: true, personKey: 'owner' };
    return no('Not a turn the person typed');
  } catch { return no('Not a turn the person typed'); }
}
/** The person who typed this agent's running turn `t`, by the trusted signals only (the signed-in admin's or member's own browser
 *  turn, or the owner's on an install without accounts); null otherwise. The caller has already ruled out depth, workers, Tiger Team. */
function typedPersonKeyOf(agentName, t) {
  const personKey = typeof t.personKey === 'string' && t.personKey ? t.personKey : null;
  if (ownerTurnAgents.has(agentName)) return personKey || 'owner';
  if (memberTypedAgents.has(agentName) && personKey && personKey !== 'owner') return personKey;
  if (accountlessOwnerTypedAgents.has(agentName)) return 'owner';
  return null;
}
/** Who answers the email card of an agent's mailbox (mail_send, a recipient not on the approved list): the agent's OWNER when its owner
 *  is a person account (a member who owns the agent counts; a member who only has it shared never does). Only an agent with NO assigned owner
 *  at all falls back to the install's owner (the earliest admin; on a hub without accounts the one person, 'owner'). An agent whose assigned
 *  owner is disabled, missing or a link account has nobody: null (no card; mail_send refuses an address that is not approved).
 *  -> { id, isAdmin } or null when nobody can be named. */
function mailCardPerson(agentName, seams = {}) {
  try {
    const auth = seams.auth || require('./auth').getAuth();
    if (!auth.hasUsers()) return { id: 'owner', isAdmin: true };
    const rec = (seams.agents ? seams.agents() : (require('./agents').getAgentsSync() || [])).find(a => a && a.name === agentName);
    const ownerId = rec && rec.owner !== undefined && rec.owner !== null && rec.owner !== '' ? String(rec.owner) : '';
    if (ownerId) {
      const u = auth.getUser(ownerId);
      return u && !u.disabled && u.kind !== 'link' ? { id: String(u.id), isAdmin: u.role === 'admin' } : null;   // an assigned owner who cannot answer: nobody (never the install's owner instead)
    }
    const o = auth.ownerUser();
    return o && !o.disabled ? { id: String(o.id), isAdmin: true } : null;
  } catch { return null; }
}
const MAIL_CARD_WAIT_MS = 24 * 60 * 60 * 1000;   // a card for a person who is not typing in this turn waits this long, then the message is not sent
/** The name of the person a mail card is for ("Owner"), for the sentences the agent is told; 'the owner' when no name is known. */
function mailCardPersonName(personId, seams = {}) {
  try {
    const auth = seams.auth || require('./auth').getAuth();
    if (!auth.hasUsers()) return 'the owner';
    const u = auth.getUser(String(personId));
    return String((u && (u.name || u.login)) || 'the owner').replace(/\s+/g, ' ').trim().slice(0, 80) || 'the owner';
  } catch { return 'the owner'; }
}
/** What mail_send needs to ask the owner (lib/agent-mail/tools). The card goes to the agent's owner (mailCardPerson), whoever started the
 *  turn: a member who typed it is NOT shown the card (unless they are the owner).
 *   - The owner typed this turn: the card is answered INSIDE the tool call (ask), the usual wait (10 minutes).
 *   - Any other turn (hub-started: the mail watcher, a schedule, a hand-off; a member's turn; a program's token turn): deferred. raiseCard starts
 *     the same card WITHOUT awaiting it and hands back { done, close, raised }; the tool returns at once and lib/agent-mail/outbox handles the
 *     answer later (24 hours, then nothing is sent). The card is started with NO turn signal, so ending or stopping the agent's turn does not end it;
 *     it lives in pendingQuestions and ends only by an answer (card or the owner's list), its 24 hour timer, or a restart. The phone notice goes to that
 *     person's devices only.
 *  ask / raiseCard are null (so mail_send refuses a recipient who is not on the approved list) in a consultation, for a temporary worker,
 *  and where no person can be named. */
function mailSendCtx(agentName, sseRes, consultationDepth, signal, seams = {}) {
  const none = { ask: null, forUser: null };
  try {
    if (consultationDepth !== 0 || temporalWorkers.isVirtual(agentName)) return none;
    const t = seams.turn || turnRegistry.get(agentName) || {};
    const who = seams.person !== undefined ? seams.person : mailCardPerson(agentName);
    if (!who) return none;
    const typist = seams.typist !== undefined ? seams.typist : (t.viaToken === true ? null : typedPersonKeyOf(agentName, t));
    const present = !!typist && typist === who.id;   // the owner typed this turn: they are looking at it now
    const publish = seams.publish || ((type, ev) => hubEvents.events.publish(type, ev));
    const ask = seams.ask || ((a, o) => runAskUser(agentName, sseRes, a, o));
    const forName = seams.personName !== undefined ? seams.personName : mailCardPersonName(who.id, seams);
    // cardPerson(): who answers for this agent NOW (asked again when the answer comes, so a changed owner is noticed); notifyOwner(text): the phone
    // notice to that person only (a send whose outcome is unknown); the text names the subject and the addresses, never the message text
    const cardPersonNow = typeof seams.cardPerson === 'function' ? seams.cardPerson : (seams.person !== undefined ? () => (seams.person ? seams.person.id : null) : () => { const p = mailCardPerson(agentName); return p ? p.id : null; });
    const notifyOwner = (text) => { try { publish('for_owner', { agent: agentName, reason: String(text), turnId: t.turnId || null, origin: t.origin, at: Date.now(), requested: true, onlyPerson: who.id }); } catch { /* the agent is told as well */ } };
    const base = { forUser: who.id, forName, adminOnly: who.isAdmin, waitWords: present ? '10 minutes' : '24 hours', cardPerson: cardPersonNow, notifyOwner };
    if (present) return { ...base, deferred: false, ask: (a) => ask(a, { consultationDepth, signal }) };
    return {
      ...base, deferred: true,
      ...(seams.recheck ? { recheck: seams.recheck } : {}),
      raiseCard: (a) => {
        let requestId = null;
        // no signal: the card must outlive this turn. runAskUser sends the card (and registers it) before its first await, so requestId is set when it returns.
        const done = Promise.resolve(ask(a, { consultationDepth, timeoutMs: MAIL_CARD_WAIT_MS, onRequestId: (id) => { requestId = id; } }));
        const raised = seams.ask ? true : requestId !== null;   // a stand-in ask (tests) is taken as raised
        if (raised) {
          // the phone notice (only that person's devices); the card itself is pending in their list. No address, subject or text in it.
          try { publish('for_owner', { agent: agentName, reason: `${agentDisplayName(agentName)} wants to send an email to an address that is not on its approved list. Open to allow or cancel it.`, turnId: t.turnId || null, origin: t.origin, at: Date.now(), requested: true, onlyPerson: who.id }); } catch { /* the card still waits */ }
        }
        // close(label): answer the card from the owner's list (the card then ends as answered); a no-op once it has ended
        const close = (label) => { try { const p = requestId ? pendingQuestions.get(requestId) : null; if (p) p.resolve({ 0: String(label) }); } catch { /* the card ends by its timer */ } };
        return { done, close, raised };
      },
    };
  } catch { return none; }
}
/** The turns a person typed that are running now (lib/tasks-view: direct work shows under "Your tasks"): the same trusted checks as
 *  handOffOriginFor (a person-typed turn, never a hand-off, consultation, Tiger Team or temporary-worker turn).
 *  -> [{ agent, turnId, personKey, text (their first 200 characters), startedAt (ms), step (null: no activity word is kept) }] */
function personTurnsNow() {
  const out = [];
  try {
    for (const [agentName, t] of turnRegistry) {
      try {
        if (!t || temporalWorkers.isVirtual(agentName) || handOffOfTurn(agentName) || t.tigerTeam) continue;
        const kind = t.origin ? t.origin.kind : undefined;
        if (kind && kind !== 'user') continue;
        if (t.abortController && t.abortController.signal && t.abortController.signal.aborted) continue;
        const key = typedPersonKeyOf(agentName, t);
        if (!key) continue;
        const startedAt = Date.parse(t.startedAt);
        out.push({ agent: agentName, turnId: t.turnId || null, personKey: key, text: String(t.typed || '').replace(/\s+/g, ' ').trim().slice(0, 200), startedAt: Number.isFinite(startedAt) ? startedAt : null, step: null });
      } catch { /* one odd turn never hides the others */ }
    }
  } catch { /* none */ }
  return out;
}

// ---- read-only pictures for the Tasks view (lib/tasks-view realSources): plain copies, never the live records -------------------
try { consultQueue.setOnChange((why) => { try { require('./tasks-view').poke(why); } catch {} }); } catch {}   // the Tasks view: a consultation queued, started or finished
/** Pending ask_user questions: [{ requestId, agent, question, adminOnly, forUser, at }]. */
function pendingQuestionsNow() {
  const out = [];
  try {
    for (const [requestId, p] of pendingQuestions) {
      const agent = questionAgents.get(requestId);
      if (!agent || !p) continue;
      out.push({ requestId, agent, question: typeof p.question === 'string' ? p.question : '', adminOnly: p.adminOnly === true, forUser: typeof p.forUser === 'string' && p.forUser ? p.forUser : null, at: Number.isFinite(p.at) ? p.at : null });
    }
  } catch { /* none */ }
  return out;
}
/** Pending tool confirmations: [{ requestId, agent, at }]. */
function pendingToolConfirmsNow() {
  const out = [];
  try { for (const [requestId, p] of pendingToolConfirms) if (p && p.agent) out.push({ requestId, agent: String(p.agent), at: Number.isFinite(p.at) ? p.at : null }); } catch { /* none */ }
  return out;
}
/** Pending permission approvals (admins only answer them): [{ id, agent, summary, createdAt (ms) }]. */
function pendingApprovalsNow() {
  try { return approvals.list().map((a) => ({ id: a.id, agent: a.agent, summary: String(a.summary || ''), createdAt: Date.parse(a.createdAt) || null })); } catch { return []; }
}
/** Consultation turns running now: [{ agent, turnId, from, text, startedAt (ms), parentAgent, parentTurnId }]. */
function consultTurnsNow() {
  const out = [];
  try {
    for (const [agent, t] of turnRegistry) {
      try {
        if (!t || !t.origin || t.origin.kind !== 'consultation' || temporalWorkers.isVirtual(agent)) continue;
        if (t.abortController && t.abortController.signal && t.abortController.signal.aborted) continue;
        const link = t.abortController ? turnLinks.get(t.abortController) : null;
        const startedAt = Date.parse(t.startedAt);
        out.push({ agent, turnId: t.turnId || null, from: typeof t.origin.from === 'string' ? t.origin.from : (link && link.parentAgent) || null, text: String(t.typed || '').replace(/\s+/g, ' ').trim().slice(0, 200), startedAt: Number.isFinite(startedAt) ? startedAt : null, parentAgent: (link && link.parentAgent) || null, parentTurnId: (link && link.parentTurnId) || null });
      } catch { /* one odd turn never hides the others */ }
    }
  } catch { /* none */ }
  return out;
}
/** Consultations waiting in the queue for a busy agent (the one in flight is left out: it is a consultation turn): [{ id, from, to, prompt, ts, turnId, member }]. */
function consultQueueNow() {
  try {
    const q = consultQueue.getConsultQueue();
    const inFlight = new Set(q.runningJobs ? q.runningJobs.values() : []);
    return (q.state.jobs || []).filter((j) => j && !inFlight.has(j.id)).map((j) => ({ id: j.id, from: j.from, to: j.to, prompt: String(j.prompt || '').replace(/\s+/g, ' ').trim().slice(0, 200), ts: j.ts, turnId: j.turnId || null, member: j.member === true }));
  } catch { return []; }
}
/** People's messages waiting behind a busy agent: [{ agent, user ('' on an install without accounts), clientId, text, queuedAt (ms), behind, position }]. */
function ownerWaitersNow() {
  const out = [];
  try {
    for (const [agent, list] of ownerWaiters) {
      (list || []).forEach((w, i) => {
        if (!w || w.dead) return;
        const at = Date.parse(w.queuedAt);
        const b = w.behind || {};
        out.push({ agent, user: typeof w.user === 'string' ? w.user : '', clientId: w.clientId || null, text: String((w.body && w.body.message) || '').replace(/\s+/g, ' ').trim().slice(0, 200), queuedAt: Number.isFinite(at) ? at : null, behind: { kind: b.kind || null, from: b.from || null, label: b.label || null }, position: i + 1 });
      });
    }
  } catch { /* none */ }
  return out;
}
/** What each busy agent is doing, as the agent list shows it: Map agent -> { text, at (ms) }. */
function agentActivityNow() {
  const out = new Map();
  try {
    for (const [agent, t] of turnRegistry) {
      if (!t) continue;
      const at = Date.parse(t.startedAt);
      let text = null;
      try { text = hubEvents.activityOf(t.origin) || null; } catch { text = null; }
      out.set(agent, { text, at: Number.isFinite(at) ? at : null });
    }
  } catch { /* none */ }
  return out;
}
/** Which hand-off and which turn a temporary worker started by `parent` belongs to: resolved to the named agent (a worker's own
 *  workers count for its root), the hand-off that agent is working on and its running turn's id. -> { handOff?, turnId? } */
function workerAttributionFor(parent) {
  try {
    let root = parent ? String(parent) : null;
    for (let i = 0; i < 5 && root; i++) { const pv = temporalWorkers.getVirtual(root); if (!pv) break; root = pv.parent ? String(pv.parent) : null; }
    if (!root) return {};
    const t = turnRegistry.get(root);
    const handOff = handOffOfTurn(root);
    const project = turnProjectOf(root);
    return { ...(handOff ? { handOff } : {}), ...(t && t.turnId ? { turnId: t.turnId } : {}), ...(project ? { project } : {}) };
  } catch { return {}; }
}
/** Who asked for a hand-off made in this turn (lib/tasks-view resolveOrigin, read from the hub's own turn registry, never tool arguments):
 *  the person who typed the turn (account key, name, their first words, when the turn started) when it IS a person-typed turn
 *  (same trusted signals as ownerReportFor, without the behaviour-change switch); in a hand-off turn the parent hand-off and its person.
 *  A hub-started turn records nothing. -> { originPerson?, parentHandOff? } */
function handOffOriginFor(agentName, consultationDepth) {
  try {
    const tv = require('./tasks-view');
    const parentId = handOffOfTurn(agentName);
    if (parentId) return tv.resolveOrigin({ parentId, parentRecord: getHandOffRunner().get(parentId) });
    if (consultationDepth !== 0 || temporalWorkers.isVirtual(agentName)) return {};
    const t = turnRegistry.get(agentName);
    const kind = t && t.origin ? t.origin.kind : undefined;
    if (!t || t.tigerTeam || (kind && kind !== 'user')) return {};
    const key = typedPersonKeyOf(agentName, t);
    if (!key) return {};
    const personName = (k) => { try { const u = k && k !== 'owner' ? require('./auth').getAuth().getUser(k) : null; return u && u.name ? String(u.name) : null; } catch { return null; } };
    return tv.resolveOrigin({ typed: { personKey: key, text: t.typed || '', at: Date.parse(t.startedAt) }, personName });
  } catch { return {}; }
}
// ---- projects (lib/projects): which project each new piece of work serves (lineage) ---------------------------------------------
/** A person typed to `agent`: one reply clears one decision. Of the projects it leads that wait for that person (or for nobody in
 *  particular), only the one whose decision was set most recently (decision.at, else updatedAt) is waiting no more. */
function clearWaitingFor(agent, personKey) {
  try {
    const store = require('./projects').getProjects();
    let latest = null, latestAt = -Infinity;
    for (const p of store.list()) {
      if (!p || p.state !== 'waiting_you') continue;
      // the asker's chat is where the question was put: the agent that set the decision (decision.ref.agent), else the lead (old records)
      const asker = p.decision && p.decision.ref && p.decision.ref.agent ? p.decision.ref.agent : p.lead;
      if (asker !== agent) continue;
      if (p.decision && Number.isFinite(p.decision.at) && p.decision.at >= Date.now()) continue;   // only a decision asked before this message
      if (p.person && p.person.key && p.person.key !== personKey) continue;
      const at = p.decision && Number.isFinite(p.decision.at) ? p.decision.at : Number.isFinite(p.updatedAt) ? p.updatedAt : 0;
      if (at > latestAt) { latest = p; latestAt = at; }
    }
    if (latest) store.update(latest.id, { state: null });
  } catch { /* the view keeps the lead's word */ }
}
const projectsLib = require('./projects');
const PROJECT_ID = /^pj-[0-9a-f]{8}$/;
/** The project of an agent's running turn, or null. A temporary worker: the project it was started for (its virtual record). */
function turnProjectOf(agent) {
  try {
    const v = temporalWorkers.getVirtual(agent);
    if (v) return typeof v.project === 'string' && PROJECT_ID.test(v.project) ? v.project : null;
    const t = turnRegistry.get(agent);
    return t && typeof t.project === 'string' && PROJECT_ID.test(t.project) ? t.project : null;
  } catch { return null; }
}
/** The project a queued consultation was queued with (lib/consult-queue job.project), by its worker id ('queued-<job id>'). */
function queuedConsultProject(workerId) {
  try {
    const id = String(workerId || '').replace(/^queued-/, '');
    const j = (consultQueue.getConsultQueue().state.jobs || []).find((x) => x && x.id === id);
    return j && typeof j.project === 'string' && PROJECT_ID.test(j.project) ? j.project : null;
  } catch { return null; }
}
/** A project title for a spawn_workers call that starts one: the first worker's label, else the first line of its task. */
function spawnTitleOf(workers) {
  const w = Array.isArray(workers) && workers[0] && typeof workers[0] === 'object' ? workers[0] : null;
  if (!w) return '';
  return typeof w.label === 'string' && w.label.trim() ? w.label : String(w.task || '').split('\n')[0];
}
/** Whether this is a turn a person typed, by handOffOriginFor's trusted checks: their key, or null. */
function typedTurnKeyOf(agentName, consultationDepth) {
  try {
    if (handOffOfTurn(agentName) || consultationDepth !== 0 || temporalWorkers.isVirtual(agentName)) return null;
    const t = turnRegistry.get(agentName);
    const kind = t && t.origin ? t.origin.kind : undefined;
    if (!t || t.tigerTeam || (kind && kind !== 'user')) return null;
    return typedPersonKeyOf(agentName, t);
  } catch { return null; }
}
const UNKNOWN_PERSON = '\u0000unknown';   // matches no project's person and is never "no person"
/** The person the calling turn works for: the person who typed it (typedTurnKeyOf), else the person of the turn's own project. */
function turnPersonKeyOf(agentName, consultationDepth) {
  try {
    const k = typedTurnKeyOf(agentName, consultationDepth);
    if (k) return String(k);
    // a hand-off turn works for the person of its hand-off (it may have none); an unreadable record never counts as "no person"
    const hid = handOffOfTurn(agentName);
    if (hid) {
      let r = null;
      try { r = getHandOffRunner().get(hid); } catch { r = null; }
      if (!r) return UNKNOWN_PERSON;
      const hk = handOffPersonKey(r);
      if (hk) return hk;
    }
    const tp = turnProjectOf(agentName);
    const p = tp ? projectsLib.getProjects().get(tp) : null;
    return p && p.person && p.person.key ? String(p.person.key) : null;
  } catch { return null; }
}
/** May this turn put new work in the existing project `id`? Its own project; a project with no person; or one whose person is the
 *  turn's person. Never another person's project. */
function mayUseProject(agentName, consultationDepth, id) {
  try {
    if (id === turnProjectOf(agentName)) return true;
    const p = projectsLib.getProjects().get(id);
    const pk = p && p.person && p.person.key ? String(p.person.key) : null;
    if (!pk) return true;
    const tk = turnPersonKeyOf(agentName, consultationDepth);
    // a turn with no person (a report or job notice turn): the project's own lead may still add work to it
    if (!tk) return !!p && p.lead === agentName;
    return pk === tk;
  } catch { return false; }
}
/** The person a hand-off record was for (its originPerson, else the person it reports to), or null. */
function handOffPersonKey(r) {
  if (!r) return null;
  if (r.originPerson && r.originPerson.key) return String(r.originPerson.key);
  return r.reportToOwner === true && r.ownerPersonKey ? String(r.ownerPersonKey) : null;
}
/** hand_off's arguments with the continued hand-off's project filled in: `continues` given, no `project`, the earlier hand-off
 *  may be continued and its project may be used by this turn. Otherwise the arguments as given. */
function resumeProjectArgs(agentName, consultationDepth, a) {
  try {
    if (!a || typeof a !== 'object' || a.project || typeof a.continues !== 'string') return a;
    const r = getHandOffRunner().get(a.continues.trim());
    if (!r || typeof r.project !== 'string' || !PROJECT_ID.test(r.project)) return a;
    if (!mayContinueHandOff(agentName, consultationDepth, r.id) || !mayUseProject(agentName, consultationDepth, r.project)) return a;
    return { ...a, project: r.project };
  } catch { return a; }
}
/** hand_off's `continues`: kept only when the earlier hand-off was for the same person as this turn (an unknown id is kept: it
 *  names nothing the Tasks view could join). */
function mayContinueHandOff(agentName, consultationDepth, id) {
  try {
    const r = getHandOffRunner().get(id);
    if (!r) return true;
    const pk = handOffPersonKey(r);
    if (!pk) return r.caller === agentName;   // an earlier hand-off for nobody in particular: its own lead may resume it
    return pk === turnPersonKeyOf(agentName, consultationDepth);
  } catch { return false; }
}
/** The project a new piece of work (hand_off, run_job, schedule_task, deep_research, spawn_workers) serves, and its summary:
 *  1. the call's own `project`: an existing id, "new" or "none" (an unknown id is ignored, and so is another person's project:
 *     mayUseProject); "none" gives noProject: true, so the record keeps that it was said (housekeeping, never inherited);
 *  2. else the turn's project;
 *  3. else, in a turn a person typed, a new project (title from the call's `title`, else `fallbackTitle` cleaned; the person from
 *     handOffOriginFor's trusted record) that becomes the turn's project, so later work in the turn joins it;
 *  4. else null (housekeeping). -> { project: id | null, summary: string | null, noProject?: true } */
function projectForWork(agentName, consultationDepth, args, fallbackTitle) {
  const a = args && typeof args === 'object' ? args : {};
  const summary = typeof a.summary === 'string' ? (a.summary.replace(/\s+/g, ' ').trim().slice(0, 200) || null) : null;
  try {
    const store = projectsLib.getProjects();
    const t = turnRegistry.get(agentName) || null;
    const want = typeof a.project === 'string' ? a.project.trim() : '';
    const join = (id) => { if (id && t && !temporalWorkers.isVirtual(agentName) && !turnProjectOf(agentName)) t.project = id; return { project: id, summary }; };
    if (want.toLowerCase() === 'none') return { project: null, summary, noProject: true };
    if (PROJECT_ID.test(want) && store.has(want) && mayUseProject(agentName, consultationDepth, want)) return join(want);
    const isNew = want.toLowerCase() === 'new';
    if (!isNew) {
      const current = turnProjectOf(agentName);
      if (current) return { project: current, summary };
      if (!typedTurnKeyOf(agentName, consultationDepth)) return { project: null, summary };
    }
    const typed = !!typedTurnKeyOf(agentName, consultationDepth);
    let op = null;
    try { op = (handOffOriginFor(agentName, consultationDepth) || {}).originPerson || null; } catch { op = null; }
    const person = op && op.key ? { key: op.key, words: op.text || '', at: Number.isFinite(op.at) ? op.at : null, ref: typed && t ? { agent: agentName, turnId: t.turnId || null } : null } : null;
    const title = projectsLib.cleanTitle(a.title) || projectsLib.cleanTitle(fallbackTitle) || 'Untitled';
    const p = store.create({ title, summary, person, lead: agentName });
    return p ? join(p.id) : { project: null, summary };
  } catch (e) { console.warn(`[projects] ${agentName}: no project recorded: ${e && e.message}`); return { project: null, summary }; }
}
/** The project of a batch of consultation replies delivered in one turn: the one project every reply that carries one names; none
 *  when they name different projects (the delivery turn then takes no project rather than a guess). */
function mailboxProjectOf(replies) {
  const named = new Set((Array.isArray(replies) ? replies : []).filter(r => r && typeof r.project === 'string' && r.project).map(r => r.project));
  return named.size === 1 ? [...named][0] : null;
}
/** The project a turn starts with (lineage): a hand-off turn or report turn, the hand-off's; a job notice, scheduled-task or research
 *  report turn, its trigger's (origin.jobId of a job notice or report, origin.taskId of a scheduled run, origin.research); a consultation reply, the replies' (mailboxProject);
 *  a consultation, the caller's turn at the time of the call (link.project, set after admission); a typed turn, null. */
function projectAtTurnStart(origin, { mailboxProject = null } = {}) {
  try {
    if (!origin || typeof origin !== 'object') return null;
    const ok = (v) => (typeof v === 'string' && PROJECT_ID.test(v) ? v : null);
    const ofHandOff = (id) => { try { const r = id ? getHandOffRunner().get(id) : null; return r ? ok(r.project) : null; } catch { return null; } };
    if (typeof origin.handOffReport === 'string' && origin.handOffReport) return ofHandOff(origin.handOffReport);
    // a job notice or report carries the job's id (jobId), a scheduled run the task's (taskId): the origins wakeAgent already builds
    if ((origin.kind === 'job_notice' || origin.kind === 'job_report') && typeof origin.jobId === 'string' && origin.jobId) { try { const j = getJobRunner().jobs.get(origin.jobId); if (j) return ok(j.project); } catch { /* none */ } }
    if (origin.kind === 'schedule' && typeof origin.taskId === 'string' && origin.taskId) { try { const st = getScheduledTasks().tasks.get(origin.taskId); if (st) return ok(st.project); } catch { /* none */ } }
    if (typeof origin.research === 'string' && origin.research) { try { const r = getResearchRunner().get(origin.research); if (r) return ok(r.project); } catch { /* none */ } }
    if (typeof origin.handOff === 'string' && origin.handOff) return ofHandOff(origin.handOff);
    if (origin.kind === 'consult_reply') return ok(mailboxProject);
    return null;
  } catch { return null; }
}
// run_job's report_to_owner (behaviour change lead-follow-through): jobs asks which person typed the turn that is calling it
jobs.setOwnerReport((agent) => ownerReportFor(agent, 0));
// a queued consultation keeps the caller's turn's project (lib/consult-queue asks when it queues one; its reply carries it back)
try { consultQueue.setProjectOf((from) => turnProjectOf(from)); } catch { /* an older queue: no project kept */ }
// run_job's and schedule_task's project (lineage): they ask which project the calling agent's new work serves. Depth 0 as for
// setOwnerReport: a consultation or hand-off turn is never taken for a typed one (its origin kind and handOffOfTurn rule it out).
jobs.setProjectFor((agent, a, title) => projectForWork(agent, 0, a, title));
scheduledTasks.setProjectFor((agent, a, title) => projectForWork(agent, 0, a, title));
async function handleRenameMe(agentName, { display }) {
  const d = String(display || '').trim().slice(0, 40);
  if (!d) return 'Give a name.';
  const r = await require('./agents').setAgentDisplay(agentName, d);
  return r.success ? `You are now called "${d}".` : `Could not rename: ${r.error}`;
}
const lockboxWire = require('./lockbox/wire');
/** What the self-check sees as a tool's name: the hub hands' mcp__hub__ prefix is dropped (Read, Write, Edit, Glob, Grep, Bash). */
function observedToolName(tool) { return String(tool || '').replace(/^mcp__hub__/, ''); }
/** The hub's hands never throw to their caller: a failed call comes back as a result whose text starts "Error: " (lib/hub-tools
 *  call), as a plain string on the gateway loop or as the first text block of an MCP result on the Claude client. */
function handsFailed(value) {
  const first = (arr) => { const b = Array.isArray(arr) ? arr.find(c => c && c.type === 'text') : null; return b ? b.text : ''; };
  const s = typeof value === 'string' ? value : Array.isArray(value) ? first(value) : (value && Array.isArray(value.content)) ? first(value.content) : '';
  return /^Error: /.test(String(s || ''));
}
/** Tell a check agent's observer what happened; never throws, never changes the turn. text is cut to 4096 characters. */
function observeResult(agentName, tool, input, ok, value) {
  try {
    const v = temporalWorkers.getVirtual(agentName);
    if (!v || v.selfCheck !== true || typeof v.observe !== 'function') return;
    let text;
    if (typeof value === 'string') text = value;
    else { try { text = JSON.stringify(value); } catch { text = String(value); } }
    if (text === undefined) text = '';
    // A hub-hands call that failed is a failed call, however it was delivered (the client's own built-ins answer with
    // objects, never a text starting "Error: ", so this only ever catches the hands' failures).
    v.observe({ type: 'result', tool: observedToolName(tool), input, ok: !!ok && !handsFailed(value), text: text.slice(0, 4096) });
  } catch { /* a watcher never changes the turn */ }
}
const gate = policyGate.createGate({
  getAgent: async (name) => {
    try {
      const all = await getAgents();
      const own = turnAgentRecord(name, all);   // the agent's own record, or a check agent's own
      if (own) return own;
      // A temporary worker keeps the worker role but carries its parent's OWNER, so a member's workers are bound
      // like the member's own agents (review F16), and the parent's explicit grants (folders, per-class decisions, the
      // home-network switch; never money, admin, root or lead): lib/worker-grants.js.
      const v = temporalWorkers.getVirtual(name);
      const parent = v && v.parent ? all.find(a => a.name === v.parent) : null;
      // a net turn (v.net, lib/net/rules) is a module turn with the policy role `remote`, whatever its agent's role
      if ((typeof temporalWorkers.isModuleTurn === 'function' && temporalWorkers.isModuleTurn(name))) return { name, category: 'worker', moduleTurn: true, ...(v.net ? { netTurn: true } : {}), owner: (parent && parent.owner) || null, virtualOf: v.parent || null };
      return workerGrants.workerRecord(name, parent, { isWalletAgent: (n) => walletTools.isWalletAgent(n) });
    } catch { return { name, category: 'worker' }; }
  },
  isWalletAgent: (name) => { try { return walletTools.isWalletAgent(name); } catch { return false; } },
  isMemberOwned: (agent) => !!(agent && agent.owner && !adminIdSet().has(String(agent.owner))),
  approvals, allowances, ledger,
  enabled: () => { try { return require('./settings').getSetting('toolPolicy', true) !== false; } catch { return true; } },
  // Approval cards are OFF unless the owner turns them on in Settings: an "ask" is allowed silently.
  approvalsOn: () => { try { return require('./settings').getSetting('approvalsEnabled', false) === true; } catch { return false; } },
  // ...except for the classes the owner lists (e.g. ['sudo', 'money']): those get a card even while cards are off overall.
  approvalClasses: () => { try { const a = require('./settings').getSetting('approvalClasses', []); return new Set(Array.isArray(a) ? a : []); } catch { return new Set(); } },
  // The operator's time-limited root grant for an agent (lib/root-grants): without one, root is the lead agent's alone.
  rootGranted: (name) => { try { return require('./root-grants').getRootGrants().active(name); } catch { return null; } },
  // The command lockbox (lib/lockbox): the client's own Bash is boxed in sdkHook, and a person's approval widens one command's box.
  lockboxFor: lockboxWire.lockboxFor, lockboxAgentName: lockboxWire.approvalNameFor,
  // The self-check watches every decision of its own check agents; they never get an approval card.
  isSelfCheck: (n) => { try { return temporalWorkers.isSelfCheck(n); } catch { return false; } },
  // The behaviour change command-check-by-action (owner only): the checker judges what a shell command does, not the words in it.
  // Read once per decision (lib/behaviour-changes caches it for 2 seconds); any error: off.
  byAction: () => require('./tool-policy').byActionFromChanges(),
  onDecision: ({ agentName, tool, input, decision, rule, cls, reason }) => {
    const v = temporalWorkers.getVirtual(agentName);
    if (!v || v.selfCheck !== true || typeof v.observe !== 'function') return;
    v.observe({ type: 'decision', tool: observedToolName(tool), input, decision, rule, cls, reason });
  },
});
const turnPermissions = require('./turn-permissions');
const isolationMod = require('./isolation');   // "Keep this agent to itself" (agent.isolated)
const netRules = require('./net/rules');   // MyMaestroNet: the floor for a turn started over a link (handleNetTurn, runNetTurn)
const linkedToolsLib = require('./net/link-tools');   // MyMaestroNet: ask_linked_agent / list_linked_agents and answers as hub notice lines
const { isIsolated, isDeniedTool, ISOLATED_REFUSAL } = isolationMod;
const { loadAgentContext, getAgentModel, isAutoModel, getAgentWorkspace, getAgents, createAgent, isLeadAgent, leadAgentNames } = require('./agents');
const { selectModel, selectModelAndTools, noticeFor } = require('./auto-model');
const { BUILTIN_TOOLS, executeToolCall } = require('./provider-tools');
const ttOffered = require('./tiger-team-offered').offered;   // Tiger Team is switched off (owner decision 2026-11-28): no agent tool, prompt text or chat flag while this is false
const memoryDb = require('./memory-db');
const { getSkillTools } = require('./skills/skill-manager');
const connectorsLib = require('./connectors');
const sandboxLib = require('./sandbox');
const hubToolsLib = require('./hub-tools');
const settingsToolLib = require('./settings-tool');           // the lead's settings tool (change_setting)
const diskSpaceToolLib = require('./disk-space-tool');         // Clear space for the lead (disk_space)
const localModelToolLib = require('./local-model-tool');      // its sibling for the local models registry (local_model)
const settingsJournal = require('./settings-journal');        // who made a settings change: every hub tool runs as the agent
const clientIsolation = require('./client-isolation');
const clientWatch = require('./client-watch');                 // the hub spawns the Claude client and reaps shell commands that outlive the reply                   // the hub's own hands: Bash/Read/Write/Edit/Glob/Grep/Web*, one implementation for every path                      // per-agent containers: shell and files inside, hub tools outside                 // data connectors: outside services with per-agent grants and passphrases
function connectorsTextFor(agentName, consultationDepth = 0) { try { if (isIsolatedTurn(agentName)) return ''; const t = connectorsLib.getConnectors().contextTextFor(agentName, { consultationDepth, virtual: temporalWorkers.isVirtual(agentName) }); return t ? `\n\n${t}\n` : ''; } catch { return ''; } }
// connector_access: only in a turn a signed-in admin started with their own message (server.js sets owner_turn; the
// scheduler, job notices, consults, API tokens and hub services never do), only for a flagged lead (lead: true),
// never at consultation depth > 0 or for a temporary worker.
const ownerTurnAgents = new Set();
// Agents running a turn a signed-in member typed in their own browser session (server.js sets member_turn, the same test as
// owner_turn with a member in place of the admin; never a token, the hub service, a bridge or a hub-started turn).
// Only report_to_owner (behaviour change lead-follow-through, ownerReportFor) reads it.
const memberTypedAgents = new Set();
// The same for an install without accounts: the owner's own browser turn (server.js ctx.browser, accounts off). Set and cleared like
// memberTypedAgents; ownerTurnAgents keeps its meaning (connector_access) and is not touched. Only ownerReportFor reads it.
const accountlessOwnerTypedAgents = new Set();
// Build Team runs: primary -> turn id ('pending' from the start until the turn is admitted). A second start is refused (409); cleared when the turn ends.
const buildTeamRuns = new Map();
// Set up teams (lib/team-setup): one run at a time for the whole install ('run' -> turn id, or 'pending' until the turn is admitted).
const teamSetupRuns = new Map();
// Optimize team runs: the reviewed main agent -> turn id ('pending' until admitted); one at a time per main agent, cleared when the turn ends.
const optimizeTeamRuns = new Map();
// Agents running a member's turn right now: typed by a member, or set off by a member's agent (directly or through any
// chain of hub turns: origin.member). Everything such a turn starts carries origin.member (consults, workers, queued
// consults and their replies, scheduled tasks, jobs, queued tasks), so the member caps and limits follow the work.
// A count per agent: an ephemeral turn can run beside an agent's own turn, and one ending never clears the other's mark.
const memberTurnAgents = new Map();
function isMemberTurn(agentName) { return !!agentName && (memberTurnAgents.get(agentName) || 0) > 0; }
// Agents running a turn of a hand-off (lib/hand-offs): agent -> hand-off id, from the hub-only origin.handOff. Its
// schedule_task and run_job carry the id, so their wake-ups stay part of the same hand-off.
const handOffTurnAgents = new Map();
function handOffOfTurn(agentName) { return (agentName && handOffTurnAgents.get(agentName)) || null; }
const HAND_OFF_NO_QUEUE = (agent, why) => `[AGENT BUSY] "${agent}" is ${why}. Work for a hand-off never waits in a queue: schedule your own continuation (schedule_task, a few minutes from now) and ask again then, or go on without it.`;
// hand_off: a primary agent's or a lead's own turns (depth 0; a hand-off turn runs at depth 1, so one level only), never a
// temporary worker. Who may be a target: consultAllowed, as for consult_agent.
function handOffOffered(agentName, consultationDepth) {
  try {
    if (consultationDepth !== 0 || temporalWorkers.isVirtual(agentName)) return false;
    const rec = (require('./agents').getAgentsSync() || []).find(a => a && a.name === agentName);
    if (!rec || isIsolated(rec)) return false;   // kept to itself: hand_off is not offered (lib/isolation)
    return rec.category === 'primary' || require('./agents').isLeadAgent(agentName, require('./agents').getAgentsSync() || []);
  } catch { return false; }
}
// A primary agent that waits inside its own turn on workers or a consultation can't talk to its owner meanwhile: a wait
// longer than the setting handOffWaitMinutes (default 10, 0 = off) is recorded (lib/long-waits; counts and minutes only).
// The lead's brief names an agent that did it twice in 7 days and has no build partner. Leads, worker-category agents and
// temporary workers are not recorded.
function noteLongWait(agentName, tool, startedMs, consultationDepth) {
  try {
    if (consultationDepth !== 0 || temporalWorkers.isVirtual(agentName)) return;
    const lw = require('./long-waits');
    const limit = lw.thresholdMinutes(require('./settings').getSetting);
    if (!limit) return;
    const minutes = Math.round((Date.now() - startedMs) / 6000) / 10;
    if (minutes < limit) return;
    const all = require('./agents').getAgentsSync() || [];
    const rec = all.find(a => a && a.name === agentName);
    if (!rec || rec.category !== 'primary' || require('./agents').isLeadAgent(agentName, all)) return;
    lw.record({ agent: agentName, tool, minutes });
  } catch (e) { console.warn(`[long-waits] not recorded: ${e.message}`); }
}
function runHandOffTool(name, args, agentName, consultationDepth) {
  if (!handOffOffered(agentName, consultationDepth)) return Promise.resolve('Hand-offs can only be started from your own turn.');
  // a linked target takes a hand-off only when the share is for work; every piece 1 caller rule applies (the person chain of this turn)
  let linkedHand = null;
  if (name === 'hand_off') {
    const lrec = linkedRecord(String((args && args.agent) || '').trim());
    if (lrec) {
      const L = lrec.linked || {}, disp = lrec.display || lrec.name, peer = L.peer || 'another install';
      if (L.level !== 'work') return Promise.resolve(`${disp} on ${peer} isn't shared for work, so it can't take a hand-off.`);
      linkedHand = (async () => {
        const why = await linkedCallerRefusal(agentName, lrec);
        if (why) return { refuse: why };
        return { linkId: L.linkId, slug: L.slug, peer, display: disp, person: sanitizeLinkedPerson(linkedPersonOfChain(agentName)) || { broken: true } };
      })();
    }
  }
  return handOffTools.runTool(name, args, agentName, {
    runner: getHandOffRunner(),
    linked: linkedHand ? async () => { const l = await linkedHand; if (l.refuse) throw new Error(l.refuse); return l; } : null,
    mayTarget: (caller, target) => consultAllowed(caller, target),
    isVirtual: (n) => temporalWorkers.isVirtual(n),
    ownerReport: () => ownerReportFor(agentName, consultationDepth),
    origin: () => handOffOriginFor(agentName, consultationDepth),
    // a resume (continues) with no project of its own joins the project of the hand-off it continues, when this turn may use it
    project: (a) => projectForWork(agentName, consultationDepth, resumeProjectArgs(agentName, consultationDepth, a), a && a.topic),
    mayContinue: (id) => mayContinueHandOff(agentName, consultationDepth, id),   // continues: only a hand-off of this turn's person
    member: isMemberTurn(agentName),
  });
}
// project (lib/project-tool): the lead's own word on a project for the Tasks view; offered wherever hand_off is (handOffOffered).
// No project given: this turn's (projectForWork, so a turn the person typed that has none starts one). The ref of a decision or
// result is this turn's id. An eta HH:MM is in the person's zone: the next such time from an hour ago (a time just past is late).
function runProjectTool(args, agentName, consultationDepth) {
  if (!handOffOffered(agentName, consultationDepth)) return Promise.resolve('The project tool works only in your own turns.');
  const t = turnRegistry.get(agentName) || null;
  const zone = () => {
    try {
      const key = typedTurnKeyOf(agentName, consultationDepth);
      const tz = require('./timezone');
      return key && key !== 'owner' ? tz.zoneForUser(key) : tz.hubZone();
    } catch { return 'UTC'; }
  };
  const out = projectToolLib.runTool(args, agentName, {
    store: projectsLib.getProjects(),
    resolve: (a) => projectForWork(agentName, consultationDepth, a, (a && (a.title || a.summary)) || ''),
    turnProject: () => turnProjectOf(agentName),
    turnPerson: () => turnPersonKeyOf(agentName, consultationDepth),
    turnId: (t && t.turnId) || null,
    etaAt: (h, m) => require('./tasks-view').nextWallTime(h, m, zone(), Date.now() - 3600 * 1000),
    now: () => Date.now(),
  });
  try { require('./tasks-view').poke('project'); } catch { /* the page refreshes anyway */ }
  return Promise.resolve(out);
}
/** The guidance for leads about projects (behaviour change 'project-titles'): only while it is on, only for an agent offered
 *  hand_off and the project tool on this turn. Lineage and the Tasks view work without it. */
function projectGuidanceFor(agentName, consultationDepth) {
  try {
    if (!require('./behaviour-changes').isOn('project-titles')) return '';
    return handOffOffered(agentName, consultationDepth || 0) ? projectToolLib.GUIDANCE : '';
  } catch { return ''; }
}
function connectorAccessOffered(agentName, consultationDepth) {
  try {
    if (consultationDepth !== 0 || temporalWorkers.isVirtual(agentName) || !ownerTurnAgents.has(agentName)) return false;
    return require('./agents').ownerLeadNames().includes(agentName);
  } catch { return false; }
}
const CONNECTOR_ACCESS_NOT_OFFERED = 'This can only be done in a turn the owner started.';
// The hub's own review turn for behaviour changes that wait (lib/behaviour-review): a scheduled task the hub made (origin kind 'schedule',
// by the hub, with its task id: the origin is set in-process only, a browser cannot send one), for the lead, depth 0. Returns the turn's
// { kind, by, taskId } or null. Only behaviour_change's list and recommend work in it; lib/behaviour-switch checks the task id against the entry.
function behaviourReviewTurn(agentName, consultationDepth) {
  try {
    if (consultationDepth !== 0 || temporalWorkers.isVirtual(agentName) || ownerTurnAgents.has(agentName)) return null;
    const t = turnRegistry.get(agentName);
    const origin = t && t.origin;
    if (!origin || origin.kind !== 'schedule' || origin.by !== scheduledTasks.HUB || typeof origin.taskId !== 'string' || !origin.taskId) return null;
    if (!require('./agents').ownerLeadNames().includes(agentName) && require('./behaviour-review').leadName() !== agentName) return null;   // the owner's lead, or the agent the review was scheduled for
    return { kind: origin.kind, by: origin.by, taskId: origin.taskId };
  } catch { return null; }
}
// change_setting (lib/settings-tool): the flagged lead's own turn, depth 0, never a temporary worker or a tiger team member, in a turn
// the person started (origin kind user: never a consultation, hand-off, schedule, job, alert, task, consult reply or team set-up turn).
// Not tied to an admin session: a member may ask for their own preferences and agents; lib/settings-apply decides per change.
function settingsToolOffered(agentName, consultationDepth, tigerTeam = false) {
  try {
    return settingsToolLib.offeredFor({
      agentName, depth: consultationDepth, virtual: temporalWorkers.isVirtual(agentName), tigerTeam: !!tigerTeam,
      turn: turnRegistry.get(agentName) || null, leads: require('./agents').ownerLeadNames(),
    });
  } catch { return false; }
}
/** The tool body, shared by both tool paths. The offer is re-checked at call time (and the turn must still be the one the tool list was
 *  built for); a card is the hub's own ask_user in this same turn. builtTurn: the turn's record when the list was built. */
async function runChangeSetting(agentName, sseRes, args, consultationDepth, signal, tigerTeam = false, builtTurn = null) {
  const stillOffered = () => settingsToolOffered(agentName, consultationDepth, tigerTeam) && !(signal && signal.aborted)
    && (!builtTurn || turnRegistry.get(agentName) === builtTurn);
  const turn = turnRegistry.get(agentName) || null;
  return settingsToolLib.getSettingsTool().run(args, {
    agentName, turn, stillOffered,
    ask: (askArgs) => runAskUser(agentName, sseRes, askArgs, { consultationDepth, signal }),
    emit: (ids) => emitSettingsChanged(agentName, sseRes, ids),
    onAgentChanged: async (name, fields) => {
      try {
        const a = (await getAgents()).find(x => x.name === name);
        if (a) hubEvents.events.publish('agent_updated', { agent: name, model: a.model || null, display: a.display || null, icon: a.icon || null, category: a.category || null, autoModel: !!a.autoModel, effort: a.effort || 'default', changed: Array.isArray(fields) ? fields : [] });
      } catch { /* events are best effort */ }
    },
  });
}
/** feature_guide (lib/feature-guide-tool): the owner's lead at depth 0, in a turn the owner typed (with or without accounts) or one of
 *  its own hub-started turns; never a member's turn, a tiger team, a worker, a net turn or a consultation. Re-checked at call time against
 *  the turn the list was built for (runFeatureGuide). It only reads the guide and keeps its notes. */
function featureGuideOffered(agentName, consultationDepth, tigerTeam = false) {
  try {
    if (consultationDepth !== 0 || tigerTeam || temporalWorkers.isVirtual(agentName) || isMemberTurn(agentName)) return false;
    const t = turnRegistry.get(agentName);
    if (!t || (t.origin && t.origin.member === true)) return false;
    const kind = t.origin && t.origin.kind;
    if (kind === 'net' || (t.net !== undefined && t.net !== null)) return false;
    if (!ownerTurnAgents.has(agentName) && !accountlessOwnerTypedAgents.has(agentName) && !localModelToolLib.HUB_ORIGINS.includes(kind)) return false;
    return require('./agents').ownerLeadNames().includes(agentName);
  } catch { return false; }
}
async function runFeatureGuide(agentName, args, consultationDepth, signal, builtTurn = null, tigerTeam = false) {
  if (!featureGuideOffered(agentName, consultationDepth, tigerTeam) || (signal && signal.aborted) || builtTurn === null || turnRegistry.get(agentName) !== builtTurn) return 'This is only available to the lead agent in its own turn.';
  return featureGuideToolLib.getFeatureGuideTool().run(args || {});
}
/** local_model (lib/local-model-tool): offered when change_setting is (settingsToolOffered) and also in the lead's own hub-started turns
 *  (hubTurnOffered: a scheduled task, a hand-off report, a job notice or report); re-checked at call time the same way (stillOffered).
 *  The tool itself admits an admin (a typed turn) or the owner (a hub-started turn) and always asks on a card. */
function localModelOffered(agentName, consultationDepth, tigerTeam = false) {
  try {
    return settingsToolOffered(agentName, consultationDepth, tigerTeam) || localModelToolLib.hubTurnOffered({
      agentName, depth: consultationDepth, virtual: temporalWorkers.isVirtual(agentName), tigerTeam: !!tigerTeam,
      turn: turnRegistry.get(agentName) || null, leads: require('./agents').ownerLeadNames(), member: isMemberTurn(agentName),
    });
  } catch { return false; }
}
async function runLocalModel(agentName, sseRes, args, consultationDepth, signal, tigerTeam = false, builtTurn = null) {
  const stillOffered = () => localModelOffered(agentName, consultationDepth, tigerTeam) && !(signal && signal.aborted)
    && (!builtTurn || turnRegistry.get(agentName) === builtTurn);
  const turn = turnRegistry.get(agentName) || null;
  return localModelToolLib.getLocalModelTool().run(args, {
    agentName, turn, stillOffered,
    ask: (askArgs) => runAskUser(agentName, sseRes, askArgs, { consultationDepth, signal }),
    emit: (ids) => emitSettingsChanged(agentName, sseRes, ids),
  });
}
/** After a change by the lead: SSE settings_changed { agent: <lead name>, ids } on the chat stream and on /api/events (the pages draw the
 *  change strip from GET /api/settings-journal?by=lead and Undo from the entries' ids). */
function emitSettingsChanged(agentName, sseRes, ids) {
  const ev = { type: 'settings_changed', agent: agentName, ids: Array.isArray(ids) ? ids.slice() : [] };
  try { if (sseRes) sendSSE(sseRes, makeChunk('', 'agent-hub', ev)); } catch { /* the stream may be gone */ }
  try { hubEvents.events.publish('settings_changed', { agent: agentName, ids: ev.ids }); } catch { /* best effort */ }
}
/** disk_space (lib/disk-space-tool): offered exactly when change_setting is (settingsToolOffered: the lead, depth 0, a turn the person
 *  typed); the tool admits only an admin, always asks on a fixed card before removing, and is re-checked at call time like local_model. */
function diskSpaceOffered(agentName, consultationDepth, tigerTeam = false) {
  return settingsToolOffered(agentName, consultationDepth, tigerTeam);
}
async function runDiskSpace(agentName, sseRes, args, consultationDepth, signal, tigerTeam = false, builtTurn = null) {
  const stillOffered = () => diskSpaceOffered(agentName, consultationDepth, tigerTeam) && !(signal && signal.aborted)
    && (!builtTurn || turnRegistry.get(agentName) === builtTurn);
  const turn = turnRegistry.get(agentName) || null;
  return diskSpaceToolLib.getDiskSpaceTool().run(args, {
    agentName, turn, stillOffered,
    ask: (askArgs) => runAskUser(agentName, sseRes, askArgs, { consultationDepth, signal }),
  });
}
/** Every hub tool runs as the agent: a write it makes (model_offer, team_set, behaviour_change, create_agent, rename_me) is journaled as
 *  made by the agent, not by the person whose request started the turn. turn: the turn's record, or null. */
function agentActorFor(agentName, turn) {
  return { kind: 'agent', agent: agentName, user: turn && typeof turn.personKey === 'string' && turn.personKey ? turn.personKey : null, turn: turn ? turn.turnId : null };
}
/** A tool is about to run in this agent's turn: outside text may come back (see lib/settings-tool). */
function noteToolForSettings(agentName, tool) {
  try { settingsToolLib.noteTool(turnRegistry.get(agentName), tool); } catch { /* an observer never changes the turn */ }
}
// A trusted Set up teams turn only places reporting lines (team_plan): no new agents, model, behaviour or connector changes (refused at call time, like team_set).
const NOT_IN_SETUP_TURN = 'This is not available in a team set-up turn: Set up teams only places reporting lines with team_plan.';
function inTeamSetupTurn(agentName) { try { const t = turnRegistry.get(agentName); return !!(t && t.teamSetupTrusted === true); } catch { return false; } }
// Optimize team on a keep-on-box main agent: the boss runs its own review turn (never another vendor's model), and in that turn
// only (an owner turn, depth 0, trusted origin optimize_team for itself) it is offered team_plan and team_set, nothing else of the lead's owner tools.
function optimizeSelfOffered(agentName, consultationDepth) {
  try {
    if (consultationDepth !== 0 || temporalWorkers.isVirtual(agentName) || !ownerTurnAgents.has(agentName)) return false;
    const t = turnRegistry.get(agentName);
    return !!(t && t.optimizeTeamTrusted === true && t.origin && t.origin.kind === 'optimize_team' && t.origin.for === agentName);
  } catch { return false; }
}
/** team_plan / team_set are offered to the flagged lead in an owner turn, and to a keep-on-box boss in its own trusted review turn. */
const teamToolsOffered = (agentName, consultationDepth) => connectorAccessOffered(agentName, consultationDepth) || optimizeSelfOffered(agentName, consultationDepth);
// The tool body, shared by both tool paths. The offer is re-checked at call time (the turn may have ended or changed
// since the tool list was built); a grant asks the owner with the hub's own ask_user in this same turn. No live
// stream, a skip, no answer or any error all mean "not confirmed".
async function runConnectorAccess(agentName, sseRes, args, consultationDepth, signal) {
  if (!connectorAccessOffered(agentName, consultationDepth)) return CONNECTOR_ACCESS_NOT_OFFERED;
  if (inTeamSetupTurn(agentName)) return NOT_IN_SETUP_TURN;
  const confirm = async (question, yesLabel) => {
    try {
      const other = yesLabel === 'Allow' ? "Don't allow" : 'Keep access';
      const answer = await runAskUser(agentName, sseRes, { question, options: [other, yesLabel], yesLabel, header: 'Data connector access', allow_skip: false, choicesOnly: true, adminOnly: true, kind: 'connector_access', reason: args && args.reason, reasonFrom: 'agent' }, { consultationDepth, signal });
      return answer === yesLabel;
    } catch { return false; }
  };
  const stillAllowed = () => connectorAccessOffered(agentName, consultationDepth) && !(signal && signal.aborted);
  return connectorAccessLib.runTool(connectorAccessLib.getConnectorAccess(), args, agentName, confirm, stillAllowed);
}
// net_share (lib/net/share-tool): the owner's lead, in a turn a signed-in person typed (no origin kind: never a schedule, hand-off,
// consult reply, job, task or mail turn), depth 0, with MyMaestroNet on. Re-checked at call time.
function netShareOffered(agentName, consultationDepth) {
  try {
    if (!connectorAccessOffered(agentName, consultationDepth)) return false;
    if (!require('./net/enabled').isOn()) return false;
    const t = turnRegistry.get(agentName);
    const kind = t && t.origin && t.origin.kind;
    if (kind && kind !== 'user') return false;   // a typed turn's origin is { kind: 'user' }; any other kind is the hub's own turn
    if (t && t.viaToken === true) return false;   // a program's token turn is no person, also where an install without accounts names it 'owner'
    return !!t && typeof t.personKey === 'string' && t.personKey !== '';
  } catch { return false; }
}
// ask_linked_agent / list_linked_agents (lib/net/link-tools): offered exactly as net_share (netShareOffered) and, in addition, never in a
// net turn, a worker or a consultation (linkedToolsLib.offeredFor). Re-checked at call time against the turn the list was built for.
const LINKED_TOOLS_RETIRED = true;
function linkedToolsOffered(agentName, consultationDepth) {
  // Retired: agents shared by a linked install are ordinary agents now (chat, consult_agent), so nobody needs link knowledge.
  // The tools and their code stay (lib/net/link-tools); set LINKED_TOOLS_RETIRED to false to offer them again.
  if (LINKED_TOOLS_RETIRED) return false;
  try {
    if (!netShareOffered(agentName, consultationDepth)) return false;
    return linkedToolsLib.offeredFor({
      agentName, depth: consultationDepth, virtual: temporalWorkers.isVirtual(agentName), tigerTeam: false,
      turn: turnRegistry.get(agentName) || null, leads: require('./agents').ownerLeadNames(),
    });
  } catch { return false; }
}
async function runLinkedTool(name, agentName, args, consultationDepth, signal, builtTurn = null) {
  if (!linkedToolsOffered(agentName, consultationDepth) || (signal && signal.aborted)) return CONNECTOR_ACCESS_NOT_OFFERED;
  if (builtTurn && turnRegistry.get(agentName) !== builtTurn) return CONNECTOR_ACCESS_NOT_OFFERED;
  return linkedToolsLib.handle(name, args, { agentName });
}
/** An answer from a linked install, written into the agent's chat as one hub notice line (no model turn starts on it). Idempotent
 *  on taskId: the line carries linkAnswer = taskId, and a line already written for that id is not written again. Written only
 *  between the agent's turns: a running turn saves its reply over its own last line (saveProgressLine), so the notice waits for the
 *  turn to end (checked and written with no await between); after an hour it gives up with 'busy' and the messenger tries again. */
const LINK_ANSWER_WAIT_MS = 60 * 60 * 1000;
async function appendLinkAnswer(agentName, text, opts = {}) {
  if (typeof agentName !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(agentName)) throw Object.assign(new Error('bad agent'), { code: 'invalid_params' });
  if (!linkAnswerAgentExists(agentName, opts.identity)) return 'gone';
  const t0 = Date.now();
  while (turnRegistry.has(agentName)) {
    if (Date.now() - t0 > LINK_ANSWER_WAIT_MS) throw Object.assign(new Error('agent busy'), { code: 'busy' });
    await new Promise((r) => setTimeout(r, 1000));
  }
  return appendLinkAnswerNow(agentName, text, opts);
}
/** Is the asking agent still on this install? With the identity stored at send time (lib/agents agentIdentity), the agent of that
 *  name must still be the same agent (sameAgentIdentity: an agent deleted and made again under the name, or a rename, differs);
 *  without one (an ask from before identities) the exact name decides. An unreadable agent list throws (the messenger tries again
 *  later); otherwise false, so an answer never lands in a chat that is not the asker's. */
function linkAnswerAgentExists(agentName, identity) {
  const unreadable = () => Object.assign(new Error('agents unreadable'), { code: 'unavailable' });
  if (typeof identity === 'string' && identity) {
    const agentsLib = require('./agents');
    let now;
    try { now = agentsLib.agentIdentityStrict(agentName); } catch { throw unreadable(); }
    return agentsLib.sameAgentIdentity(identity, now);
  }
  let all;
  try { all = require('./agents').getAgentsSync(); } catch { throw unreadable(); }
  if (!Array.isArray(all)) throw unreadable();
  return all.some((a) => a && a.name === agentName);
}
function appendLinkAnswerNow(agentName, text, { taskId, identity, kind } = {}) {
  if (!linkAnswerAgentExists(agentName, identity)) return 'gone';   // checked again right before the write (no await in between)
  const id = typeof taskId === 'string' && taskId ? taskId.slice(0, 80) : '';
  if (id) {
    try {
      const raw = fs.readFileSync(path.join(CONV_DIR, `${agentName}.jsonl`), 'utf8');
      const tail = raw.length > 4 * 1024 * 1024 ? raw.slice(-4 * 1024 * 1024) : raw;
      if (tail.includes(`"linkAnswer":${JSON.stringify(id)}`)) return false;   // already written (a crash came before its record)
    } catch { /* no conversation yet */ }
  }
  if (!appendConversationLog(agentName, 'assistant', text, false, id ? { linkAnswer: id } : undefined)) throw Object.assign(new Error('not written'), { code: 'unavailable' });
  // open pages of this agent's chat read the new line through their normal history route: the event names the agent and a kind,
  // never the text or the link (the per-viewer filter in lib/hub-events.js lets only those who may see this agent's chat have it)
  try { require('./hub-events').events.publish('chat_line', { agent: agentName, kind: kind === 'hand_off_resume' ? 'hand_off_resume' : 'link_answer' }, { keep: false }); } catch { /* the line is saved */ }
  return true;
}
try { linkedToolsLib.setNoticeWriter(appendLinkAnswer); } catch { /* net is not available */ }
/** Text for a page event: control characters removed, trimmed, cut. */
function cleanNetText(v, n) { return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n) : ''; }
async function runNetShare(agentName, sseRes, args, consultationDepth, signal, builtTurn = null) {
  if (!netShareOffered(agentName, consultationDepth)) return CONNECTOR_ACCESS_NOT_OFFERED;
  try {
    const turn = turnRegistry.get(agentName);
    const stillOffered = () => netShareOffered(agentName, consultationDepth) && !(signal && signal.aborted)
      && (!builtTurn || turnRegistry.get(agentName) === builtTurn);
    const tool = require('./net/share-tool').createShareTool({
      notify: (text, id) => {
        try {
          const r = require('./push').getPush().notify({ title: 'Sharing over MyMaestroNet', body: text, url: '/links#' + id }, { adminsOnly: true, kind: 'security' });
          if (r && typeof r.catch === 'function') r.catch(() => {});
        } catch { /* a failed notice never undoes the change */ }
      },
      agentLabel: (n) => agentDisplayName(n),
    });
    // the card's request id: runAskUser hands it over (onRequestId) as soon as it is created, before the card is published
    let cardId = null;
    return await tool.run(args, {
      agentName, personKey: turn.personKey, stillOffered,
      ask: (a) => runAskUser(agentName, sseRes, a, { consultationDepth, signal, onRequestId: (id) => { cardId = id; } }),
      requestId: () => cardId,
      // success only (the tool calls this once, after the share is applied): the page that showed the card draws the result
      onDone: (r) => {
        try {
          if (!r || typeof r.linkId !== 'string') return;
          require('./hub-events').events.publish('net_share_done', {
            agent: agentName, requestId: typeof r.requestId === 'string' ? r.requestId : null, linkId: r.linkId,
            text: cleanNetText(r.text, 240), undoId: typeof r.undoId === 'string' ? r.undoId : null,
          }, { keep: false });
        } catch { /* the change is made; the result line is a convenience */ }
      },
    });
  } catch (e) { return `net_share failed: ${e && e.message ? e.message : e}`; }
}
/** net_share's tool spec when offered on this turn, else null: TOOL from lib/net/share-tool and the turn's record the list is built for. */
function netShareSpecFor(agentName, consultationDepth) {
  try {
    if (!netShareOffered(agentName, consultationDepth)) return null;
    const TOOL = require('./net/share-tool').TOOL;
    return TOOL ? { TOOL, built: turnRegistry.get(agentName) || null } : null;
  } catch { return null; }
}
/** The zod shape mirroring net_share's JSON schema (all optional except action). */
function netShareZodShape(z, TOOL) {
  const p = (TOOL && TOOL.parameters && TOOL.parameters.properties) || {};
  const d = (k) => (p[k] && p[k].description) || undefined;
  const opt = (schema, k) => { const s = schema.optional(); return d(k) ? s.describe(d(k)) : s; };
  const lim = z.object({ rpm: z.number(), concurrent: z.number(), tokensPerDay: z.number(), costPerDay: z.number(), queueMax: z.number(), fileMb: z.number() }).partial();
  return {
    action: z.enum(['list', 'propose', 'narrow', 'pause', 'resume', 'remove']),
    link: opt(z.string(), 'link'),
    agent: opt(z.string(), 'agent'),
    level: opt(z.enum(['answer', 'look', 'work']), 'level'),
    knowledge: opt(z.enum(['persona', 'set', 'full']), 'knowledge'),
    knowledgeSet: opt(z.array(z.string()), 'knowledgeSet'),
    connectors: opt(z.array(z.string()), 'connectors'),
    model: opt(z.string(), 'model'),
    models: opt(z.object({ add: z.array(z.string()).optional(), remove: z.array(z.string()).optional(), limits: z.record(z.string(), z.object({ concurrent: z.number(), tokensPerDay: z.number(), rpm: z.number(), queueMax: z.number() }).partial()).optional() }), 'models'),
    onBusy: opt(z.enum(['queue', 'reject']), 'onBusy'),
    limits: opt(lim, 'limits'),
    linkLimits: opt(lim, 'linkLimits'),
    ownAgentsMax: opt(z.number().int().min(0).max(20), 'ownAgentsMax'),
    ownAgentGrants: opt(z.object({ web: z.boolean().optional(), send: z.boolean().optional() }), 'ownAgentGrants'),
    dropAgent: opt(z.boolean(), 'dropAgent'),
    reason: opt(z.string(), 'reason'),
  };
}
// ── Deep research (lib/research, lib/research-prefs; behaviour change 'deep-research') ──
// Offered to an agent on its own turn (depth 0), never a temporary worker, a tiger team member or a hand-off turn.
// The research offer card's hub-built reason (shown as "Why: ..."; the card's question names the topic; the asker is in the header).
const RESEARCH_OFFER_WHY = 'this looks like a question that needs several sources.';
function deepResearchOffered(agentName, consultationDepth, tigerTeam = false) {
  try {
    if (consultationDepth !== 0 || tigerTeam || temporalWorkers.isVirtual(agentName) || handOffOfTurn(agentName)) return false;
    return require('./behaviour-changes').isOn('deep-research');
  } catch { return false; }
}
/** How often a person who chose Never is reminded that it is off: setting researchReminderDays (0..365, default 7; 0 = never). */
function researchReminderMs() {
  let d = 7;
  try { const v = require('./settings').getSetting('researchReminderDays'); if (Number.isInteger(v) && v >= 0 && v <= 365) d = v; } catch { d = 7; }
  return d * 24 * 3600 * 1000;
}
/** The person a turn is for: the account that typed it (turnTrack.personKey); otherwise the agent's person: a member's agent
 *  -> that member, any other agent -> the install's owner (the earliest admin), no accounts -> 'owner'. null when unknown. */
function researchPersonOf(agentName, turn) {
  if (turn && typeof turn.personKey === 'string' && turn.personKey) return turn.personKey;
  try {
    const rec = (require('./agents').getAgentsSync() || []).find(a => a && a.name === agentName);
    if (rec && rec.owner) return String(rec.owner).slice(0, 64);
    const auth = hubAuthMod.getAuth();
    if (!auth.hasUsers()) return 'owner';
    const first = auth.admins().slice().sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))[0];
    return first && first.id != null ? String(first.id).slice(0, 64) : null;
  } catch { return null; }
}
let _researchRunner = null;
const researchReportRuns = new Map();   // agent -> the research run whose report wakeAgent is about to deliver (read at once)
function takeResearchReportRun(agent) { const id = researchReportRuns.get(agent) || null; researchReportRuns.delete(agent); return id; }
function getResearchRunner() {
  if (_researchRunner) return _researchRunner;
  const file = path.join(__dirname, '..', 'data', 'research-runs.json');
  // the runs, and beside them the daily count of runs started without a person's yes (lib/research createRunStore)
  const store = researchLib.createRunStore({ file });
  _researchRunner = researchLib.createResearchRunner({
    store,
    haltRefusal: () => hubHalt.getHubHalt().refusal() || null,   // Stop all agents: no new research run until Resume
    // the run's workers belong to the agent (its member limits, the pacing and the caps apply as for its own spawn_workers)
    // detached: Stop on a later turn of the agent never reaches the run's workers; raw: each worker's result, so a failed
    // helper or summary is never mistaken for a report (review r1)
    // admit: asked as each worker is about to start, after every wait in the launcher (review r5)
    spawn: (agent, workers, signal, opts = {}) => runSpawnWorkers(agent, workers, null, signal || null, null, { detached: true, raw: true, admit: (opts && opts.admit) || null, allowSearchBoth: true }),
    // delivered = the report turn ended with a reply, not merely admitted (review r2): a turn that fails is tried again
    // the origin is only the kind: the pages read the question and the kind of turn from the turn's own message
    // the run whose report is about to be delivered (research.js calls it right before wake): its id goes into the report turn's
    // origin (origin.research: the turn takes the run's project); wakeAgent reads it at once
    noteWake: (agent, runId) => { if (typeof runId === 'string' && runId) researchReportRuns.set(agent, runId); else researchReportRuns.delete(agent); },
    wake: (agent, message) => new Promise((resolve, reject) => {
      wakeAgent(agent, message, (text) => (String(text || '').trim() ? resolve() : reject(new Error('the report turn ended without a reply'))), { kind: 'research_report', from: 'hub' })
        .catch(reject);
    }),
    slowTries: 138,   // after the fast tries (40 x 30 s), every 10 minutes for about a day more: a finished report is not dropped
    // who the agent is (reviews r3-r5): its box id from the raw record (the listed agents leave it out), else its name
    // (lib/agents identityOf, as hand-offs use). A settings change keeps it; a re-made agent of the same name has a new
    // box id, so a saved report never reaches it. Read strictly: throws when the list can't be read (the runner then
    // waits instead of dropping the report).
    stampOf: (agent) => require('./agents').agentIdentityStrict(agent),
    // the project a new run serves (lib/projects lineage): the call's project, the turn's, or a new one in a person's turn. Depth 0 as
    // for run_job: a consultation or hand-off turn is never taken for a typed one (its origin kind and handOffOfTurn rule it out).
    projectFor: (agent, pick, title) => projectForWork(agent, 0, pick, title),
    ownModelOf: (agent) => getAgentModel(agent),
    pickHelperModel: researchHelperModel,
    // Thorough runs
    fetchPage: (url, opts = {}) => require('./web-fetch').getWebFetch().fetchPage(url, { allowPrivate: false, maxLength: opts.maxLength, offset: opts.offset, maxBytes: opts.maxBytes }),
    thoroughSettings: researchThoroughSettings,
    helperSearchBoth: () => { try { return require('./settings').getSetting('researchHelperSearch') === 'both'; } catch { return false; } },
    pickReviewer: researchReviewer,
    pickReaderModel: async (agent) => {
      if (researchThoroughSettings().readerModel === 'helper') return researchHelperModel(agent);
      return getAgentModel(agent);
    },
    writeDocument: researchWriteDocument,
    onProgress: researchOnProgress,
    keptOnBox: researchKeptOnBox,
    // lead-led Thorough runs (lib/research-lead)
    search: researchLeadSearch,
    leadModels: researchLeadModels,
  });
  return _researchRunner;
}
/** Is this agent's content kept on its own service (a medical or legal team agent, or on the keep-on-box list)? Strict: any
 *  lookup that fails, an agent that cannot be found, or a settings read that throws counts as yes, so the content never leaves on
 *  a guess. Takes the agent's record (or its name, looked up here). */
function researchKeptOnBox(agentRecord) {
  try {
    let rec = agentRecord;
    if (typeof rec === 'string') rec = (require('./agents').getAgentsSync() || []).find((a) => a && a.name === agentRecord);
    if (!rec || typeof rec !== 'object') return true;
    if (require('./tool-policy').teamFolderOf(rec)) return true;
    const s = require('./settings').getSetting('autoClassifier');   // throws -> kept (the catch below)
    return Array.isArray(s && s.keepOnBox) && s.keepOnBox.map(String).includes(String(rec.name));
  } catch { return true; }
}
/** The temporary workers' model for the helpers (and readers when the setting says so): fast and cheap, of the agent's own
 *  vendor when its content must stay on its own service. */
async function researchHelperModel(agent) {
  const own = await getAgentModel(agent);
  if (researchKeptOnBox(agent)) return own;   // another route of the same vendor is another service: the agent's own model only
  const cat = await refreshWorkerCatalog();
  const allowed = memberWorkerModels(agent) || cat.available || [];
  let noLinked = true;   // fails closed: a model on another computer is never a helper when the agent's rule cannot be read
  try { noLinked = require('./net/linked-models').barredFor(agent); } catch { noLinked = true; }
  return researchLib.chooseHelperModel({ ownModel: own, allowed, noteOf: (m) => temporalWorkers.noteFor(m, cat.sdkInfo || []), sameVendor: researchKeptOnBox(agent), noLinked });
}
/** The models of a lead-led Thorough run (lib/research-lead chooseLeadModels): the lead, the readers, the top-tier reader and the two
 *  reviewers, from the models this agent may use; content kept on its own service keeps every role on the agent's own model. */
async function researchLeadModels(agent) {
  const own = await getAgentModel(agent);
  const kept = researchKeptOnBox(agent);
  const st = researchThoroughSettings();
  const overrides = { leadModel: st.leadModel, leadReaderModel: st.leadReaderModel, leadReaderTopModel: st.leadReaderTopModel };
  if (kept) return require('./research-lead').chooseLeadModels({ own, allowed: [], kept: true, overrides });
  const cat = await refreshWorkerCatalog();
  const allowed = memberWorkerModels(agent) || cat.available || [];
  return require('./research-lead').chooseLeadModels({ own, allowed, kept: false, overrides });
}
/** The lead's web search: the hub's search chain (lib/web-search), ten results. */
async function researchLeadSearch(query, opts) {
  const o = { maxResults: 10 };
  if (opts && opts.freshness) o.freshness = opts.freshness;
  const r = await require('./web-search').getWebSearch().search(String(query || ''), o);
  return (r && Array.isArray(r.results) ? r.results : []).map((x) => ({ title: x.title, url: x.url, snippet: x.snippet }));
}
/** The model that challenges a Thorough report (lib/research chooseReviewer). */
async function researchReviewer(agent) {
  const own = await getAgentModel(agent);
  if (researchKeptOnBox(agent)) return researchLib.chooseReviewer({ ownModel: own, allowed: [], keptOnBox: true });
  const cat = await refreshWorkerCatalog();
  const allowed = memberWorkerModels(agent) || cat.available || [];
  return researchLib.chooseReviewer({ ownModel: own, allowed, keptOnBox: researchKeptOnBox(agent) });
}
/** The hub-wide settings for Thorough runs (setting researchThorough), each one checked, defaults for the rest. */
function researchThoroughSettings() {
  const T = require('./research-thorough');
  let raw;
  try { raw = require('./settings').getSetting('researchThorough'); } catch { raw = undefined; }
  return T.settingsFrom(raw);
}
/** Writes the report document of a Thorough run into <the agent's Files folder>/research: <base>.md, .html and (setting pdf,
 *  when Chrome or Chromium is on this computer) .pdf. A name already used gets -2, -3 ... Returns the absolute paths. */
async function researchWriteDocument(agent, base, doc) {
  const T = require('./research-thorough');
  const dir = path.join(await filesRootFor(agent), 'research');
  fs.mkdirSync(dir, { recursive: true });
  let name = base;
  for (let n = 2; n < 1000 && ['.md', '.html', '.pdf'].some((x) => fs.existsSync(path.join(dir, name + x))); n++) name = `${base}-${n}`;
  const out = { md: path.join(dir, name + '.md'), html: path.join(dir, name + '.html'), pdf: '', pdfError: '' };
  fs.writeFileSync(out.md, String((doc && doc.markdown) || ''), 'utf8');
  fs.writeFileSync(out.html, String((doc && doc.html) || ''), 'utf8');
  if (!researchThoroughSettings().pdf) { out.pdfError = 'PDF output is switched off in Settings'; return out; }
  const binary = T.findPdfRenderer({ platform: process.platform, exists: fs.existsSync, home: require('os').homedir() });
  if (!binary) { out.pdfError = 'no Chrome or Chromium on this computer; the document is in Markdown and HTML'; return out; }
  const pdfPath = path.join(dir, name + '.pdf');
  const r = await T.renderPdf({ binary, htmlPath: out.html, pdfPath });
  if (r.ok) out.pdf = pdfPath; else out.pdfError = r.error;
  return out;
}
/** The plain sentence for a run's stage (lib/tasks-view.js researchProgressWords): the same words as the Tasks view; '' for a run with no stage yet. */
function researchWords(r) { try { return r && (r.stage || r.stageLabel) ? require('./tasks-view').researchProgressWords(r) : ''; } catch { return (r && r.stageLabel) || ''; } }
/** A change in a research run, for the progress line in the chat (hub event research_progress). Never throws. */
function researchOnProgress(run) {
  try {
    if (!getResearchRunner().isCurrentAgent(run)) return;   // the agent it was for is gone or replaced: nothing about it is shown
    hubEvents.events.publish('research_progress', { agent: run.agent, id: run.id, level: run.level, stage: run.stage || '', label: researchWords(run), done: run.stageDone || 0, total: run.stageTotal || 0, state: run.state, startedAt: run.startedAt, seq: run.seq || 0, ...researchWhoFields(run) });
  } catch { /* the progress line never stops a run */ }
}
/** What the pages need to say who decided a run and to offer Stop / Make it thorough: startedBy ('person' | 'agent' | 'no-answer'
 *  | 'upgrade' | 'always'), reason, waitSeconds, costLine (one sentence for a quick run on the agent's model), active (running or its
 *  report being delivered; false for a stopped run, so pages remove it) and upgradable (still running, quick, started by the agent,
 *  by no answer or under the person's Always yes). */
function researchWhoFields(r) {
  const running = r.state === 'running';
  return {
    question: typeof r.question === 'string' ? r.question : '',   // the notice's question line (the pages show it as text, one line)
    startedBy: r.startedBy || 'person',
    reason: typeof r.reason === 'string' ? r.reason : '',
    waitSeconds: Number.isInteger(r.waitSeconds) ? r.waitSeconds : null,
    costLine: typeof r.costLine === 'string' ? r.costLine : '',
    active: running || r.state === 'delivering',
    upgradable: running && r.level === 'quick' && (r.startedBy === 'agent' || r.startedBy === 'no-answer' || r.startedBy === 'always'),
  };
}
/** One run in the contract shape of the status route and of the stop and upgrade answers. */
function researchRunView(r) {
  return { id: r.id, agent: r.agent, level: r.level, state: r.state, stage: r.stage || '', label: researchWords(r), done: r.stageDone || 0, total: r.stageTotal || 0, startedAt: r.startedAt, seq: r.seq || 0, ...researchWhoFields(r) };
}
/** The research runs under way (running or delivering) for one agent: what the chat's progress line shows. */
function researchStatusFor(agentName) {
  try {
    const runner = getResearchRunner();
    return runner.list()
      .filter((r) => r.agent === agentName && (r.state === 'running' || r.state === 'delivering') && runner.isCurrentAgent(r))
      .map((r) => ({ id: r.id, level: r.level, stage: r.stage || '', label: researchWords(r), done: r.stageDone || 0, total: r.stageTotal || 0, startedAt: r.startedAt, seq: r.seq || 0, ...researchWhoFields(r) }));
  } catch { return []; }
}
/** Every research run under way, for the Tasks view (lib/tasks-view): id, agent, question, state, start. Runs of an agent that is gone or replaced are left out. */
function researchActiveRuns() {
  try {
    const runner = getResearchRunner();
    return runner.listActive().filter((r) => runner.isCurrentAgent(r)).map((r) => ({ id: r.id, agent: r.agent, question: r.question, state: r.state, startedAt: r.startedAt }));
  } catch { return []; }
}
/** Every kept research run (any state) for the Tasks view: the active ones and the ended ones still kept (24 h). */
function researchTaskRuns() {
  try {
    const runner = getResearchRunner();
    return runner.list().filter((r) => runner.isCurrentAgent(r)).map((r) => ({ id: r.id, agent: r.agent, question: r.question, state: r.state, startedAt: r.startedAt, endedAt: r.endedAt || null, stageLabel: r.stageLabel || '', stageAt: r.stageAt || null, error: r.error || null,
      stage: r.stage || '', stageDone: r.stageDone || 0, stageTotal: r.stageTotal || 0, level: r.level || '' }));   // the Tasks view words its line from these (researchProgressWords), as the chat's line does
  } catch { return []; }
}
/** The agent a research run belongs to (null: no such run), for the stop and upgrade routes' access check. */
function researchRunAgent(id) {
  try {
    const runner = getResearchRunner();
    const r = runner.get(String(id || ''));
    return r && runner.isCurrentAgent(r) ? r.agent : null;   // a run of an agent that is gone or replaced belongs to nobody now
  } catch { return null; }
}
/** May this person get this event now? research_progress: the run must still be current for the event's agent (a deleted agent's
 *  name reused by a new agent shows nothing of the old run) and the person must be allowed to see that agent now. Any event of a
 *  research turn (origin kind research_report: its turn_start carries the question in its message): the person must be
 *  allowed to see that agent now, not only when the stream opened (review r9). Every other event: true. Any error: no. */
function researchEventVisible(ev, user, isAdmin) {
  try {
    if (!ev) return true;
    const reportTurn = !!(ev.origin && typeof ev.origin === 'object' && ev.origin.kind === 'research_report');
    if (ev.type !== 'research_progress' && !reportTurn) return true;
    if (!ev.agent) return false;
    if (ev.type === 'research_progress' && researchRunAgent(ev.id) !== ev.agent) return false;
    if (isAdmin) return true;
    return !!access.canAccessAgent(user, ev.agent, { agents: require('./agents').getAgentsSync(), resolveVirtual: (n) => temporalWorkers.getVirtual(n) });
  } catch { return false; }
}
/** The person stops a run. -> { ok, run } or { ok: false, status, error }. */
function researchStop(id, by = 'person') {
  try {
    const r = getResearchRunner().stop(String(id || ''), { by });
    return r.ok ? { ok: true, run: researchRunView(r.run) } : { ok: false, status: r.status || 409, error: r.error };
  } catch (e) { return { ok: false, status: 500, error: 'Could not stop that run' }; }
}
/** The person makes an agent-started quick run thorough. -> { ok, run, newId } or { ok: false, status, error }. */
function researchUpgrade(id, by = 'person') {
  try {
    const r = getResearchRunner().upgrade(String(id || ''), { by });
    return r.ok ? { ok: true, run: researchRunView(r.run), newId: r.newId } : { ok: false, status: r.status || 409, error: r.error };
  } catch (e) { return { ok: false, status: 500, error: 'Could not make that run thorough' }; }
}
// The daily limit on runs started without a person's yes (setting researchAgentCaps; 0 = no limit) and the wait before a quick
// run starts by itself (setting researchOfferWaitSeconds: 0..600, default 120; 0 = no card, start quick at once).
function researchOfferWaitSeconds() {
  try { const v = require('./settings').getSetting('researchOfferWaitSeconds'); if (Number.isInteger(v) && v >= 0 && v <= 600) return v; } catch { /* the default */ }
  return 120;
}
function researchAgentCaps() {
  let perAgent = 3, install = 10;
  try {
    const v = require('./settings').getSetting('researchAgentCaps');
    if (v && typeof v === 'object') {
      if (Number.isInteger(v.perAgent) && v.perAgent >= 0 && v.perAgent <= 100) perAgent = v.perAgent;
      if (Number.isInteger(v.install) && v.install >= 0 && v.install <= 1000) install = v.install;
    }
  } catch { /* the defaults */ }
  return { perAgent, install };
}
/** { caps: { perAgent, install }, today: { install, agents: { name: n } } }: the settings and today's count (hub-local date).
 *  Throws when the day's count can't be read (a damaged runs file): the caller says so instead of showing zeros. */
function researchCapsToday() {
  const t = getResearchRunner().agentStartsToday();
  return { caps: researchAgentCaps(), today: { install: Number(t.install) || 0, agents: { ...(t.agents || {}) } } };
}
/** Is one more such run allowed for this agent today? false when either limit is reached. Throws when the count can't be read. */
function researchWithinCaps(agentName) {
  const { caps, today } = researchCapsToday();
  if (caps.install > 0 && today.install >= caps.install) return false;
  const own = Object.prototype.hasOwnProperty.call(today.agents, agentName) ? today.agents[agentName] : 0;
  return !(caps.perAgent > 0 && own >= caps.perAgent);
}
/** Is the auto behaviour on: agents' own research and the no-answer quick run (both changes on)? */
function researchAutoOn() {
  try { const bc = require('./behaviour-changes'); return bc.isOn('deep-research') && bc.isOn('research-own-work'); } catch { return false; }
}
/** The sub-questions for a quick run the hub starts when nobody answered: the offer's own plan when it is a valid one (2 to 8 different
 *  strings, each at most 500 characters, as the runner requires), else two of the hub's: the question and "Recent findings ... on: <question>". */
function researchOfferSubQuestions(given, question) {
  if (Array.isArray(given)) {
    const subs = [];
    for (const s of given) { if (typeof s !== 'string') continue; const t = s.trim(); if (t && !subs.includes(t)) subs.push(t); }
    if (subs.length >= 2 && subs.length <= 8 && subs.every((s) => s.length <= 500)) return subs;   // the cleaned list (trimmed, no repeats)
  }
  return [researchLib.oneLine(question, 500), researchLib.oneLine(`Recent findings, figures and sources on: ${question}`, 500)];
}
/** An agent's display name (its record's display, else its name with a capital). */
function researchAgentDisplay(agentName) {
  try {
    const rec = (require('./agents').getAgentsSync() || []).find((a) => a && a.name === agentName);
    if (rec && typeof rec.display === 'string' && rec.display.trim()) return rec.display.trim();
  } catch { /* the name */ }
  const n = String(agentName || '');
  return n.charAt(0).toUpperCase() + n.slice(1);
}
/** A phone notice for the agent's person when a run started without anyone's yes. Never blocks, never throws. */
function researchNotifyAutoStart(agentName, question, { by = 'agent', level = 'quick' } = {}) {
  try {
    const push = require('./push').getPush();
    const payload = { title: by === 'always' ? `${researchAgentDisplay(agentName)} started ${level === 'thorough' ? 'thorough' : 'quick'} research because you chose Always yes` : `${researchAgentDisplay(agentName)} started quick research`, body: researchLib.oneLine(question, 200), url: `/mobile#chat=${encodeURIComponent(agentName)}`, tag: `research-${agentName}` };
    let owner = null;
    try { const rec = (require('./agents').getAgentsSync() || []).find((a) => a && a.name === agentName); owner = rec && rec.owner ? String(rec.owner) : null; } catch { owner = null; }
    let isAdminOwner = false;
    try { isAdminOwner = !!owner && adminIdSet().has(owner); } catch { isAdminOwner = false; }
    const p = owner && !isAdminOwner
      ? push.notifyUsers(payload, [owner], { kind: 'other', agent: agentName })
      : push.notify(payload, { adminsOnly: true, kind: 'other', agent: agentName });
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* the notice never blocks a run */ }
}
/** At start-up: a research run a restart cut short is reported to its agent. */
function startResearch() {
  try { if (fs.existsSync(path.join(__dirname, '..', 'data', 'research-runs.json'))) getResearchRunner().recover(); } catch (e) { console.error('[research] could not recover runs:', e && e.message); }
}
const levelLabel = (l) => (l === 'thorough' ? 'Thorough' : 'Quick');
// deep_research { action: offer | start | set }. The person is never taken from the tool input: it comes from the turn.
async function runDeepResearch(agentName, sseRes, args, { consultationDepth = 0, tigerTeam = false, signal = null } = {}) {
  if (!deepResearchOffered(agentName, consultationDepth, tigerTeam)) return 'Deep research is not available here.';
  const a = args && typeof args === 'object' ? args : {};
  const turn = turnRegistry.get(agentName) || null;
  const typed = !!(turn && turn.origin && turn.origin.kind === 'user');   // a turn the person started, not one the hub started
  // The person: on a turn someone typed, only the trusted account of that turn (never a fallback: review r1); on a turn the
  // hub started, the agent's person.
  const person = typed ? (turn.personKey || null) : researchPersonOf(agentName, turn);
  const prefs = researchPrefsLib.getResearchPrefs();
  const action = String(a.action || '');
  // One question card at a time per turn (review r2): a second offer while one waits is refused, so an older answer can
  // never bring back an approval or a choice a newer call ended.
  // The card is reserved and the generation taken before anything is awaited (review r3): two offers started together
  // can't both pass.
  // an agent's own research (for "own_work") never opens a card, so it never reserves one: it only needs the turn's approval slot
  const ownWork = action === 'offer' && a.for === 'own_work';
  // a typed answer was already taken as the person's answer to this question in this turn: no second card for it (another
  // question, or the agent's own research, which never asks the person, goes on as usual)
  const typedKey = (q) => String(q == null ? '' : q).replace(/\s+/g, ' ').trim().toLowerCase();
  if (action === 'offer' && !ownWork && turn && turn.researchTypedAnswer && turn.researchTypedAnswer.question === typedKey(a.question)) return researchLib.typedText(turn.researchTypedAnswer.text, !!(turn.researchApproved && turn.researchApproved.via === 'typed' && typedKey(turn.researchApproved.question) === typedKey(a.question)));
  if (action === 'offer' && turn && turn.researchAsking) return 'A deep research question is already waiting for the person\'s answer; wait for it before asking again.';
  if (action === 'offer' && turn && !ownWork) turn.researchAsking = true;
  if (turn && action !== 'start') { turn.researchApproved = null; turn.researchGen = (turn.researchGen || 0) + 1; }   // any other call ends an earlier approval
  const gen = turn ? turn.researchGen : 0;
  const startState = { id: null };
  if (action === 'set') {
    // the level Always yes runs at is the person's own to choose (Settings, the phone sheet): a tool call never changes it
    if (a.always_level !== undefined && a.always_level !== null && a.always_level !== '') return researchLib.ALWAYS_LEVEL_REFUSED;
    const choice = String(a.choice || '');
    if (!researchPrefsLib.CHOICES.includes(choice)) return researchLib.setText(choice);
    // only the person who typed this turn changes their own choice (a hub-started turn or a program's call cannot)
    if (!typed || !person) return researchLib.setText(choice, false);
    try { prefs.setChoice(person, choice); } catch { return researchLib.setText(choice, false); }
    return researchLib.setText(choice);
  }
  const question = typeof a.question === 'string' ? a.question.trim() : '';
  if (!question) { if (action === 'offer' && turn) turn.researchAsking = false; return 'Give the research question.'; }
  if (action === 'offer') {
    const current = () => !turn || turn.researchGen === gen;   // no newer call came while the card was open
    // the auto behaviour (change 'research-own-work', with 'deep-research'): an agent's own research, the quick run after no
    // answer, a person's offer in a turn the person did not start
    const auto = researchAutoOn();
    const waitSeconds = researchOfferWaitSeconds();
    const reasonGiven = typeof a.reason === 'string' ? a.reason.replace(/\s+/g, ' ').trim() : '';
    const reasonOk = reasonGiven.length >= 1 && reasonGiven.length <= 300;
    // the hub's own grant of a quick run (never thorough): checked against the day's limits here and again at start
    const autoQuick = (by, why) => {
      try { if (!researchWithinCaps(agentName)) return researchLib.AGENT_CAP_REACHED; } catch { return researchLib.COUNT_FAILED; }
      if (!turn) return 'Deep research is not available here.';
      turn.researchApproved = { question, level: 'quick', auto: by, reason: why, waitSeconds: by === 'no-answer' ? waitSeconds : null };
      return researchLib.autoQuickText(by, waitSeconds);
    };
    if (ownWork) {
      // never a card, never a wait, in any turn
      if (!auto) return researchLib.OWN_WORK_OFF;
      if (!reasonOk) return researchLib.OWN_WORK_NEEDS_REASON;
      if (person && prefs.choiceOf(person) === 'never') return researchLib.RESEARCH_OFF;
      return autoQuick('agent', reasonGiven);
    }
    // the card's answer stores a choice only while it is still the latest call (a newer set wins)
    const guardedStore = { setChoice: (k, c) => { if (!current()) throw new Error('superseded'); return prefs.setChoice(k, c); }, markReminded: (k) => prefs.markReminded(k) };
    const alwaysLevel = person ? prefs.alwaysLevelOf(person) : 'quick';
    let decision;
    let timedOut = false;   // the card's own wait ended with no answer (not typed text, a Skip, a failure or a stopped turn)
    let cardBlock = null;   // 'limit' | 'count': the card said nothing starts on no answer (today's limit used up, or its count unreadable)
    let zeroOff = false;    // the wait is 0 and research without a yes is off: nobody was asked
    try {
      let model = '';
      try { model = await getAgentModel(agentName); } catch { model = ''; }
      const recommend = a.recommend === 'quick' || a.recommend === 'thorough' ? a.recommend : undefined;
      const live = !!(sseRes && typeof sseRes.on === 'function' && !sseRes.writableEnded);
      decision = await researchLib.decide({
        choice: person ? prefs.choiceOf(person) : 'ask',
        alwaysLevel,
        recommend,
        canAsk: typed && live && !!person,
        // the card is answered only by the person it asks (their stored choice may change)
        ask: async () => {
          if (waitSeconds === 0) { if (auto) timedOut = true; else zeroOff = true; return 'NO_ANSWER'; }   // the wait is 0: no card at all
          // the Thorough line: its time ceiling, and on pay-per-use models the cost of the models a run would use
          let thoroughCost = ''; let thoroughHours = 6; let thoroughEngine = 'lead'; let timeLimitMinutes;
          try {
            const st = researchThoroughSettings();
            thoroughEngine = st.engine === 'pipeline' ? 'pipeline' : 'lead';
            timeLimitMinutes = st.timeLimitMinutes;
            thoroughHours = (st.leadWallMinutes || 360) / 60;
            if (st.engine !== 'pipeline') {
              const ledger = require('./ledger');
              thoroughCost = require('./research-lead').leadCostLine(await researchLeadModels(agentName), { leadSteps: st.leadSteps, readerCalls: st.leadReaderCalls, reviewRounds: st.leadReviewRounds, readerTextMax: st.leadReaderTextMax, readerTopTextMax: st.leadReaderTopTextMax },
                { estimate: ledger.estimateCost, kindOf: (m) => require('./billing').billingOf(m).kind });
            }
          } catch { thoroughCost = ''; }
          // the hub's own card: its reason is the research topic line (reasonFrom 'hub'); its wait is its own, and with the auto
          // behaviour on a quick run starts when nobody answers
          // what the card promises is checked now: the limit left, used up, or the count unreadable
          if (auto) { try { cardBlock = researchWithinCaps(agentName) ? null : 'limit'; } catch { cardBlock = 'count'; } }
          const answer = await runAskUser(agentName, sseRes, { ...researchLib.cardFor(model, { recommend, alwaysLevel, thoroughCost, thoroughHours, engine: thoroughEngine, timeLimitMinutes, asker: researchAgentDisplay(agentName), topic: question, noAnswerWait: auto ? waitSeconds : 0, noAnswerState: cardBlock || 'start' }), forUser: person, kind: 'deep_research', ...(reasonOk ? { reason: reasonGiven, reasonFrom: 'agent' } : { reason: RESEARCH_OFFER_WHY, reasonFrom: 'hub' }), onNoAnswer: auto ? (cardBlock === 'count' ? 'research-count' : cardBlock ? 'research-limit' : 'quick-research') : 'carry-on' }, { consultationDepth, signal, timeoutMs: waitSeconds * 1000, onTimeout: () => { timedOut = true; } });
          return answer;
        },
        store: guardedStore, personKey: person,
        // the reminder only in a reply the person is reading: a turn they typed
        remindDue: typed && !!person && prefs.remindDue(person, researchReminderMs()),
      });
    } finally { if (turn) turn.researchAsking = false; }
    // a newer call came while the card was open: this answer approves and stores nothing, and says so (review r3)
    if (!current()) return 'The person changed their deep research choice while this question was open, so this answer counts for nothing. Answer normally now.';
    // a yes (or a stored always) approves one start, for this question only; 'via' tells a stored Always from a card's yes
    if (turn && decision.run) turn.researchApproved = { question, level: decision.level === 'thorough' ? 'thorough' : 'quick', ...(decision.by === 'always' ? { via: 'always' } : {}), ...(decision.run && decision.instructions ? { instructions: decision.instructions } : {}) };
    if (turn && decision.by === 'typed') {
      // the person's own words: the agent judges them; a start is allowed for this question in this turn (quick unless they
      // plainly asked for thorough), with their words as the run's instructions
      turn.researchTypedAnswer = { question: typedKey(question), text: decision.text || ' ' };
      if (decision.mayStart) turn.researchApproved = { question, level: 'quick', via: 'typed', instructions: decision.text || '' };
    }
    // the wait is 0 and nothing without a yes is switched on: no card was shown, nobody was asked
    if (!decision.run && zeroOff && decision.by === 'no-answer') return researchLib.WAIT_ZERO_OFF;
    if (!decision.run && auto) {
      // nobody answered within the wait: a quick run, said so (a Skip, a typed answer or a No never starts one)
      if (decision.by === 'no-answer' && timedOut) {
        // the person's stored choice may have become Never while the card was open (Settings or the phone): re-read it now, and if it
        // is Never nothing starts — answered the same way the code answers a stored Never (researchLib.offerText 'never')
        if (person) { try { if (prefs.choiceOf(person) === 'never') return researchLib.offerText({ run: false, by: 'never' }); } catch { /* unreadable: the old behaviour stands */ } }
        // the card said nothing starts (limit used up or count unreadable when it was built): nothing does
        if (cardBlock) return researchLib.noAnswerLimitText(waitSeconds, cardBlock);
        // otherwise the hub starts the quick run itself, through the same start as an agent's "start" call
        if (!turn) return 'Deep research is not available here.';
        const ap = { question, level: 'quick', auto: 'no-answer', reason: '', waitSeconds };
        turn.researchApproved = ap;
        const subs = researchOfferSubQuestions(a.sub_questions, question);
        startState.id = null;
        const text = await startRun({ ...a, action: 'start', question, sub_questions: subs, level: 'quick' });
        if (startState.id) return researchLib.noAnswerStartedText(startState.id, waitSeconds);
        if (turn.researchApproved === ap) turn.researchApproved = null;   // a refused hub start leaves no approval behind
        return researchLib.noAnswerNotStartedText(waitSeconds, text);
      }
      // a turn the person did not start (nobody to ask), and they have not chosen never: handled like the agent's own work
      if (decision.by === 'no-one-to-ask' && !typed) return autoQuick('agent', 'asked in a turn the person did not start: ' + (reasonOk ? reasonGiven : 'no reason given'));
    }
    return researchLib.offerText(decision);
  }
  if (action === 'start') return startRun(a);
  return 'action must be offer, start or set.';
  // The start (one code path: the agent's "start" call, and the hub's own start when nobody answered the card). startState.id is set
  // when a run started, so the caller can tell a start from a refusal.
  async function startRun(a) {
    const ap = turn && turn.researchApproved && typeof turn.researchApproved === 'object' ? turn.researchApproved : null;
    const alwaysChoice = !!person && prefs.choiceOf(person) === 'always';
    // no level given: the approved one; with no approval but the person's choice always, their Always yes level
    const level = a.level === undefined || a.level === null || a.level === '' ? (ap ? ap.level : alwaysChoice ? prefs.alwaysLevelOf(person) : 'quick') : String(a.level);
    if (level !== 'quick' && level !== 'thorough') return 'level must be quick or thorough.';
    // a run the hub granted without the person (own work, no answer, a turn they did not start) is quick only
    // (a start under the person's stored Always yes is the person's own choice of level, quick or thorough)
    if (ap && ap.auto && ap.question === question && level !== 'quick') return researchLib.AUTO_THOROUGH_REFUSED;
    const approved = !!ap && ap.question === question && ap.level === level;
    const alwaysOk = alwaysChoice && (level === 'quick' || level === prefs.alwaysLevelOf(person));
    if (!approved && !alwaysOk) {
      if (ap && ap.question === question && ap.level !== level) return `The person chose ${levelLabel(ap.level)}; start with level "${ap.level}", or offer again so they can choose ${levelLabel(level)}.`;
      if (alwaysChoice) return `The person's Always yes runs ${levelLabel(prefs.alwaysLevelOf(person))} research; start with level "${prefs.alwaysLevelOf(person)}" or "quick", or offer again so they can choose.`;
      return 'Ask first: call deep_research with action "offer" for this question; start only after the person said yes (or chose always), with the same question.';
    }
    // started without the person's yes (the hub's own grant): counted against the day's limits. A start under the stored Always
    // yes in a turn the person did not type is 'always': at the level Always allowed, not counted, but the person is told.
    const auto = approved && ap.auto ? ap.auto : null;
    const viaAlways = !auto && !typed && ((approved && ap.via === 'always') || (!approved && alwaysOk));
    const startedBy = auto || (viaAlways ? 'always' : 'person');
    let model = '';
    if (level === 'quick') { try { model = await getAgentModel(agentName); } catch { model = ''; } }
    // nothing stale starts a paid run: what was checked above may have changed during the lookup. Everything from here to the
    // start is synchronous.
    const CHANGED = 'The turn or its research choice changed while this run was being set up, so no run was started.';
    if ((signal && signal.aborted) || (turn && turnRegistry.get(agentName) !== turn) ||
        (turn && ((turn.researchGen || 0) !== (gen || 0) || (turn.researchApproved || null) !== ap))) return CHANGED;
    // a start that relies on the stored Always (no approval, or an approval made by an Always offer) re-checks it now
    const reliesOnAlways = approved ? ap.via === 'always' : alwaysOk;
    if (reliesOnAlways) {
      try {
        if (!person || prefs.choiceOf(person) !== 'always' ||
            (level !== 'quick' && level !== prefs.alwaysLevelOf(person))) return CHANGED;
      } catch { return CHANGED; }
    }
    const runner = getResearchRunner();
    const startArgs = {
      agent: agentName, question, subQuestions: a.sub_questions, level,
      startedBy, reason: auto ? ap.reason || '' : '', waitSeconds: auto && Number.isInteger(ap.waitSeconds) ? ap.waitSeconds : null,
      instructions: approved && ap.instructions ? ap.instructions : '',
      personKey: person || null, costLine: level === 'quick' && model ? researchLib.costLine(model) : '', agentLabel: researchAgentDisplay(agentName),
    };
    // Check the limits, record the count and start with nothing awaited between them: two agents can't both take the last slot,
    // and the count goes to the day it was checked for. A start that fails gives the count back.
    let counted = null;
    if (auto) {
      try { if (!researchWithinCaps(agentName)) return researchLib.AGENT_CAP_REACHED; } catch { return researchLib.COUNT_FAILED; }
      try { counted = runner.countAgentStart(agentName) || null; } catch { return researchLib.COUNT_FAILED; }
    }
    let r;
    // the call's project fields: the runner asks projectForWork (its projectFor dep) once the run passed its checks, before it is saved
    try { r = runner.start(startArgs, { project: a.project, title: a.title, summary: a.summary }); } catch (e) { r = { ok: false, error: 'Could not start the research run.' }; }
    if (!r.ok) {
      if (counted) { try { runner.uncountAgentStart(agentName, counted.date); } catch { /* the count stays one too high rather than a run going uncounted */ } }
      return r.error;   // the approval stands: the agent may correct the sub-questions and start again
    }
    if (turn) turn.researchApproved = null;
    startState.id = r.id;
    if (auto || viaAlways) researchNotifyAutoStart(agentName, question, { by: startedBy, level });
    if (auto === 'agent') return `Started (id ${r.id}). The research runs in the background; its report will come back to you here when it is done. Carry on with your work meanwhile.`;
    return `Started (id ${r.id}). The research runs in the background; its report will come to this chat when it is done. Tell the person in one line, then carry on.`;
  }
}
/** The section added to an agent's instructions while deep research is on and offered to it. */
function researchGuidanceFor(agentName, consultationDepth = 0, tigerTeam = false) {
  if (!deepResearchOffered(agentName, consultationDepth, tigerTeam)) return '';
  return '\n\n## RESEARCH QUESTIONS\nWhen a question needs real research (the current state of a field, comparisons, what is best or most effective, recent findings, a decision that needs evidence), call deep_research with action "offer" BEFORE answering, and do what it returns. Not for simple facts, quick lookups or things you already know well; at most once per question. When you offer, you may recommend quick or thorough; the person chooses. When you offer, also pass sub_questions, your plan of 2 to 8: if nobody answers the card in time, the hub starts a quick run itself with them (and tells you). Start the level they chose. If you need research for work you are doing (not a question the person asked), call deep_research with action "offer", for "own_work" and a one-sentence reason; it never waits for the person; then start at the quick level as told. When the person asks to turn deep research back on, off or always on, call deep_research with action "set".';
}

// behaviour_change: offered by the same rule as connector_access (the lead, in a turn a signed-in admin typed, never at
// consultation depth > 0), re-checked at call time; each change asks the owner with ask_user in this same turn.
async function runBehaviourSwitch(agentName, sseRes, args, consultationDepth, signal) {
  const review = connectorAccessOffered(agentName, consultationDepth) ? null : behaviourReviewTurn(agentName, consultationDepth); if (!review && !connectorAccessOffered(agentName, consultationDepth)) return CONNECTOR_ACCESS_NOT_OFFERED;   // review: the hub's own review turn (list and recommend only)
  if (inTeamSetupTurn(agentName)) return NOT_IN_SETUP_TURN;
  if (review) return behaviourSwitchLib.runTool(behaviourSwitchLib.getBehaviourSwitch(), args, agentName, null, null, review);   // nothing is switched there, so nothing is asked
  const sw = behaviourSwitchLib.getBehaviourSwitch();
  const confirm = async (question, yesLabel) => {
    try {
      // what the change is, in the catalogue's own words (hub-built: never from the agent's input), for the card's "What is this?"
      let about = '';
      try { const ab = sw.aboutOf(args && args.id); if (ab) about = [ab.what, ab.cost ? `Cost: ${ab.cost}` : ''].filter(Boolean).join(' '); } catch { about = ''; }
      const answer = await runAskUser(agentName, sseRes, { question, options: ['Leave as is', yesLabel], yesLabel, header: 'Changes to how agents behave', allow_skip: false, choicesOnly: true, adminOnly: true, kind: 'behaviour_change', reason: args && args.reason, reasonFrom: 'agent', about }, { consultationDepth, signal });
      return answer === yesLabel;
    } catch { return false; }
  };
  const stillAllowed = () => connectorAccessOffered(agentName, consultationDepth) && !(signal && signal.aborted);
  // the question names the lead by its display name; the record and the log keep its id
  let byLabel = agentName;
  try { byLabel = cardAgentIdentity(agentName).agentDisplay || agentName; } catch { byLabel = agentName; }
  return behaviourSwitchLib.runTool(behaviourSwitchLib.getBehaviourSwitch(), args, agentName, confirm, stillAllowed, null, byLabel);
}
// model_offer: same offer rule and same question flow as behaviour_change. The switch is made once here so it can see which agents are busy.
let _modelOfferSwitch = null;
function getModelOfferSwitch() { if (!_modelOfferSwitch) _modelOfferSwitch = modelOfferLib.createModelOfferSwitch({ isBusy: (n) => isAgentActive(n) }); return _modelOfferSwitch; }
async function runModelOffer(agentName, sseRes, args, consultationDepth, signal) {
  if (!connectorAccessOffered(agentName, consultationDepth)) return CONNECTOR_ACCESS_NOT_OFFERED;
  if (inTeamSetupTurn(agentName)) return NOT_IN_SETUP_TURN;
  const confirm = async (question, yesLabel) => {
    try {
      const answer = await runAskUser(agentName, sseRes, { question, options: ['Leave as is', yesLabel], yesLabel, header: 'Model suggestion', allow_skip: false, choicesOnly: true, adminOnly: true, kind: 'model_offer', reason: args && args.reason, reasonFrom: 'agent' }, { consultationDepth, signal });
      return answer === yesLabel;
    } catch { return false; }
  };
  const stillAllowed = () => connectorAccessOffered(agentName, consultationDepth) && !(signal && signal.aborted);
  return modelOfferLib.runTool(getModelOfferSwitch(), args, agentName, confirm, stillAllowed);
}
// team_plan / team_set (lib/team-plan): same offer rule as model_offer (the lead, in an owner turn, depth 0), re-checked at call
// time and after every wait. The plan card is a hub-built ask_user with a checklist; an approved plan belongs to this turn only.
let _teamPlan = null;
let _teamSetup = null;
function getTeamSetupSvc() { if (!_teamSetup) _teamSetup = require('./team-setup').getTeamSetup(); return _teamSetup; }
function getTeamPlanSvc() { if (!_teamPlan) _teamPlan = teamPlanLib.createTeamPlan(); return _teamPlan; }
function teamPlanCtx(agentName, consultationDepth, signal) {
  return {
    lead: agentName,
    turnOf: () => (turnRegistry.get(agentName) || {}).turnId || null,
    stillAllowed: () => teamToolsOffered(agentName, consultationDepth) && !(signal && signal.aborted),
    forUser: (turnRegistry.get(agentName) || {}).personKey || null,
    // The main agent a trusted Build Team turn was started for (the plan must be for that agent); null for any other turn.
    // A trusted Set up teams turn: lines only, one card per team, "Approve all remaining teams" kept for this turn, each Do it recorded for Undo.
    setup: (() => { const t = turnRegistry.get(agentName); return t && t.teamSetupTrusted === true && t.setupState ? { state: t.setupState, record: (main, lines, by, meta) => getTeamSetupSvc().record(main, lines, by, meta), check: () => getTeamSetupSvc().readable() } : null; })(),
    // A trusted Optimize team turn names the reviewed boss the same way, and its card reads 'Team review'.
    forPrimary: (() => { const t = turnRegistry.get(agentName); return t && t.buildTeamTrusted === true && t.origin && typeof t.origin.for === 'string' && t.origin.for ? t.origin.for : null; })()
      || (() => { const t = turnRegistry.get(agentName); return t && t.optimizeTeamTrusted === true && t.origin && t.origin.kind === 'optimize_team' && typeof t.origin.for === 'string' && t.origin.for ? t.origin.for : null; })(),
    header: (() => { const t = turnRegistry.get(agentName); return t && t.optimizeTeamTrusted === true ? teamPlanLib.REVIEW_HEADER : 'Team plan'; })(),
    // An Optimize team turn in which the boss reviews its own team (its content stays on its own service): model changes stay on that service.
    keepOnBox: (() => { const t = turnRegistry.get(agentName); return !!(t && t.optimizeTeamTrusted === true && t.origin && t.origin.kind === 'optimize_team' && t.origin.for === agentName); })(),
  };
}
async function runTeamPlan(agentName, sseRes, args, consultationDepth, signal) {
  if (!teamToolsOffered(agentName, consultationDepth)) return CONNECTOR_ACCESS_NOT_OFFERED;
  try {
    const ask = (a) => runAskUser(agentName, sseRes, a, { consultationDepth, signal });
    return await getTeamPlanSvc().runPlan(args, { ...teamPlanCtx(agentName, consultationDepth, signal), ask });
  } catch (e) { return `team_plan failed: ${e && e.message ? e.message : e}`; }
}
async function runTeamSet(agentName, sseRes, args, consultationDepth, signal) {
  if (!teamToolsOffered(agentName, consultationDepth)) return CONNECTOR_ACCESS_NOT_OFFERED;
  { const t = turnRegistry.get(agentName); if (t && t.teamSetupTrusted === true) return 'Set up teams uses team_plan only (lines only, one call per team): every line is shown on a card and recorded for Undo.'; }
  try {
    const confirm = async (question, yesLabel) => {
      try {
        const answer = await runAskUser(agentName, sseRes, { question, options: ['Leave as is', yesLabel], yesLabel, header: 'Team lines', allow_skip: false, choicesOnly: true, adminOnly: true, forUser: (turnRegistry.get(agentName) || {}).personKey || undefined, kind: 'team_set', reason: args && args.reason, reasonFrom: 'agent' }, { consultationDepth, signal });
        return answer === yesLabel;
      } catch { return false; }
    };
    return await getTeamPlanSvc().runSet(args, { ...teamPlanCtx(agentName, consultationDepth, signal), confirm });
  } catch (e) { return `team_set failed: ${e && e.message ? e.message : e}`; }
}
const { recordToolError, getToolGuidance, getInlineErrorGuidance, cacheSchema } = require('./tool-learning');
const { saveUploadedImage, imagesToAnthropicFormat, imagePathsToUrls, parseMediaLines } = require('./images');
const ttRecovery = require('./tiger-team-recovery');
const ttArtifacts = require('./tiger-team-artifacts');
const { normalizeMaxRounds } = require('./tiger-team-max-rounds');   // 0 = Until Complete (no limit) survives; only a missing value becomes 5
const ttLive = require('./tiger-team-live');   // a run's own event stream (pages attach and replay), the team folder, busy waits
const { isConcurrencySafe, executeToolCallsBatched } = require('./tool-concurrency');
const ttStore = new ttRecovery.CheckpointStore();
function checkpointTeam(id) { const state = activeTigerTeams.get(id); if (state) ttStore.save(id, state); }
/** Point a run's events at its team: a TeamStream journals them and sends them to every attached page; any other response journals them as team_event. */
function ttBindStream(sseRes, id) { if (!sseRes) return; if (sseRes.isTeamStream) sseRes.bind(id); else sseRes.ttArchiveId = id; }
/**
 * A Tiger Team runs every member through the hub's own tool loop, so a member set to the Claude subscription
 * (claude-sdk/) is answered through the Anthropic API with the hub's key. Say so at the start: it is API spend, and
 * without a key those members fail. members: [{ display, model }]. Returns the notice, or null.
 */
function ttClaudeApiNote(members) {
  const claude = members.filter(m => typeof m.model === 'string' && m.model.startsWith('claude-sdk/')).map(m => m.display);
  if (!claude.length) return null;
  const names = [...new Set(claude)].join(', ');
  let key = '';
  try { key = require('./settings').getProviderKey('anthropic') || ''; } catch { /* unreadable settings: say nothing */ return null; }
  return key
    ? `Claude agents in this team (${names}) are answered through your Anthropic API key, not your Claude subscription. Their use counts as API spend (Settings → Spend).`
    : `${names} ${claude.length > 1 ? 'are' : 'is'} set to your Claude subscription, but a Tiger Team answers Claude agents through the Anthropic API and your Maestro has no Anthropic API key, so ${claude.length > 1 ? 'they' : 'it'} will fail. Add the key in Settings, or pick other models for ${claude.length > 1 ? 'them' : 'it'}.`;
}

// ── Constants ───────────────────────────────────────────────────────────

const HUB_DIR = path.join(__dirname, '..');
const CONV_DIR = path.join(HUB_DIR, 'data', 'conversations');
const CONV_MAX_MESSAGES = 200;
const MAX_TOOL_TURNS = 200;
const CLIENT_MAX_TURNS = 200;   // tool steps one Claude-client reply may take (the client's maxTurns); at the limit it stops with error_max_turns
const MAX_LENGTH_CONTINUATIONS = 5;
const MAX_CONTEXT_MESSAGES_DEFAULT = 40;
const HEARTBEAT_INTERVAL_MS = 15000;
const TT_PRIOR_WORK_MAX = 60000;   // characters of a Tiger Team's prior work copied into each member's task (the newest part)

// Hub port for self-calls (consultation)
const HUB_PORT = parseInt(process.env.PORT || '8888', 10);

// ── Network Resilience ──────────────────────────────────────────────────

function isRetryableLocalError(err) {
  if (!err) return false;
  const msg = err.message || '';
  return msg.includes('ECONNRESET') || msg.includes('ECONNREFUSED') ||
    msg.includes('ETIMEDOUT') || msg.includes('socket hang up') ||
    msg.includes('EPIPE');
}

// ── Claude SDK (OAuth) ──────────────────────────────────────────────────
// When an agent's model starts with "claude-sdk/", we use the Claude Agent SDK
// directly instead of the gateway. The SDK uses OAuth credentials from
// ~/.claude/.credentials.json (Claude Pro/Max subscription).

// Resolved via lib/sdk-loader.js so the hub always runs the newest SDK copy
// installed on this machine (hub-local, npm-global, or CLAUDE_SDK_PATH).
const { loadSdk, cliOptions } = require('./sdk-loader');

// NOTE: SDK uses OAuth by default when running under Claude Code license.
// We no longer delete ANTHROPIC_API_KEY because the gateway-client needs it
// for non-SDK agents and for SDK agent consultations routed through the gateway.

// Session persistence — map agent names to SDK session IDs
const SESSION_MAP_FILE = process.env.HUB_AGENT_SESSIONS_FILE || path.join(HUB_DIR, 'data', 'agent-sessions.json');
const SDK_SESSION_DIR = path.join(
  process.env.HOME || '',
  '.claude/projects',
  '-' + path.resolve(__dirname, '..').replace(/\//g, '-').replace(/^-/, '').replace(/\./g, '-')
);
/** Where the Claude client keeps a session's file: <config>/projects/<the hub's folder, mangled>/<id>.jsonl. The client always runs on
 *  the host with the hub's HOME and working folder (a boxed agent's hands are in its box, its client is not; ephemeral turns and
 *  temporary workers too), so this is SDK_SESSION_DIR, or the same folder under CLAUDE_CONFIG_DIR when that is set (the client
 *  keeps CLAUDE_CONFIG_DIR: lib/child-env CLIENT_KEEP). */
function sdkSessionFile(id) {
  if (!id || !/^[A-Za-z0-9-]+$/.test(String(id))) return null;
  const dirs = [SDK_SESSION_DIR];
  if (process.env.CLAUDE_CONFIG_DIR) dirs.unshift(path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', path.basename(SDK_SESSION_DIR)));
  for (const d of dirs) { const f = path.join(d, `${id}.jsonl`); try { if (fs.existsSync(f)) return f; } catch {} }
  return null;
}

function loadSessionMap() {
  try { return JSON.parse(fs.readFileSync(SESSION_MAP_FILE, 'utf8')); }
  catch { return {}; }
}
function saveSessionMap(map) {
  try {
    fs.mkdirSync(path.dirname(SESSION_MAP_FILE), { recursive: true });
    fs.writeFileSync(SESSION_MAP_FILE, JSON.stringify(map, null, 2));
  } catch (e) { console.error('[SDK] Failed to save session map:', e.message); }
}
function getAgentSessionId(agentName) {
  return loadSessionMap()[agentName]?.sessionId || null;
}
function setAgentSessionId(agentName, sessionId) {
  const map = loadSessionMap();
  map[agentName] = { sessionId, timestamp: new Date().toISOString() };
  saveSessionMap(map);
}
function clearAgentSessionId(agentName) {
  const map = loadSessionMap();
  delete map[agentName];
  saveSessionMap(map);
  promptCounts.delete(agentName);
}

function isClaudeSdkModel(model) {
  return model && model.startsWith('claude-sdk/');
}

// ── In-Memory State ─────────────────────────────────────────────────────

const conversations = new Map();    // agentName → [{ role, content, tool_calls?, tool_call_id? }]
const activeWorkers = new Map();    // workerId → { abortController, agentName, description, status, startedAt }
const activeResponses = new Map();  // agentName → { fullResponse, startTs, lastSavedLength }
const promptCounts = new Map();  // agentName → number of user prompts in session
const INCREMENTAL_SAVE_INTERVAL_MS = 3000; // Save partial response every 3 seconds
const pendingQuestions = new Map(); // requestId → { resolve, reject, adminOnly }
const ASK_USER_TIMEOUT_MS = 10 * 60 * 1000;
const ASK_USER_UNAVAILABLE = 'ask_user is unavailable in this turn (no live user); state your assumption and continue.';
const ASK_USER_DESCRIPTION = "Ask the person you are talking to ONE question and wait for the answer, inside the current turn. Use it for live interviews: one question at a time, adapt the next question to the answer. Returns the answer text, or 'SKIPPED' if they skipped, or 'NO_ANSWER' if nobody answered within the timeout (then stop asking and wrap up). Not available when you were consulted by another agent. reason is required: one sentence on why you ask, shown to the person on the card with your name.";
const ASK_USER_PARAMS = {
  type: 'object',
  properties: {
    question: { type: 'string', description: 'The single question to ask' },
    options: { type: 'array', items: { type: 'string' }, description: 'Optional 2-6 short choices shown as buttons; the person can always type something else' },
    descriptions: { type: 'array', items: { type: 'string' }, description: 'Optional one line shown under each option, in the same order as options (for example what it is good at, where it is weaker, what it costs)' },
    choose_model: { type: 'boolean', description: 'Also show a drop-down of every model this hub can run an agent on, grouped by maker and by how it is paid. A pick there comes back as the model id (e.g. "claude-sdk/claude-sonnet-5-5").' },
    header: { type: 'string', description: 'Optional short label (max 30 chars) shown above the question, e.g. "Residence"' },
    allow_skip: { type: 'boolean', description: 'Add a Skip choice (default true)' },
    reason: { type: 'string', description: cardReasonLib.REASON_DESCRIPTION },
  },
  required: ['question', 'reason'],
};
const pendingToolConfirms = new Map(); // requestId → { resolve, agent }
const TOOL_CONFIRM_ATTACHED_AUTO_APPROVE_MS = 2 * 60 * 1000;   // a live browser that never answers: approve (long-standing behaviour)
const TOOL_CONFIRM_DETACHED_TIMEOUT_MS = 10 * 60 * 1000;        // nobody is watching: never auto-approve, deny after 10 minutes
// agentName → { turnId, origin, startedAt, detached, abortController }; one entry per running non-ephemeral turn,
// set in handleChatStreamReserved and removed in its finally.
const turnRegistry = new Map();
const ephemeralTurns = new Set();   // abort controllers of running ephemeral turns (workers), which have no turnRegistry entry: the kill switch aborts them too
// Stop reaches every turn a turn started. A consultation, a temporary worker or a stand-in runs as its own turn (a
// loopback call), so stopping the caller alone left them running. consultViaHubNow creates a link (an id only the hub
// knows, used once) that the started turn picks up: abortController → { agent, workerId, parentAgent, parentTurnId,
// turnId }, removed when that turn ends. stopAgentTurn follows the links down; cancelWorker finds one by worker id.
const turnLinks = new Map();
const pendingTurnLinks = new Map();   // link id → { workerId, parentAgent, parentTurnId, at }, until the started turn takes it
const pendingConsults = new Map();    // worker id → { agent, parentAgent }: a consultation not running yet (waiting for its agent)
const stoppedWorkers = new Map();     // worker id → time: stopped by the owner (its result says so), dropped after an hour
const STOPPED_PREFIX = '[STOPPED BY THE OWNER]';
let consultSeq = 0;
/** A consultation's worker id: unique even for calls started in the same millisecond. */
function newConsultId(agent) { return `consult-${agent}-${Date.now()}-${++consultSeq}`; }

// ── Ask back (lib/consult-ask-back) ─────────────────────────────────────
// A consulted agent may ask the asking agent ONE question. The question ends its turn; the asking agent's consult_agent call returns it
// (consultViaHubNow); the asking agent answers with consult_agent {agent, consult_id, answer}, which runs the consulted agent's next
// turn (the same consult id, so it cannot ask again). No answer in time: the hub runs that next turn itself and mails the reply.
const ASK_BACK_DESCRIPTION = 'Ask the agent that consulted you ONE short question when a missing fact would change your answer. Use it at most once per consultation, only for a fact you cannot reasonably assume. After calling it, end your turn with one short line; you will get the answer (or a note that none came) in your next turn, and then you must give your full answer.';
const ASK_BACK_CONSULT_ID_DESC = 'Only when answering a question another agent asked you (it arrived as "[QUESTION from agent ...]"): the consult id from that question. Give it together with answer.';
const ASK_BACK_ANSWER_DESC = 'Only when answering a question another agent asked you: your answer (up to 4000 characters), together with consult_id. Then prompt is not needed.';
/** The consult id of the turn this agent runs now, when ask_back may be offered in it (else null). Called when the tools are built and again when ask_back is called. */
function askBackConsultId(agentName, consultationDepth) {
  try {
    if (!(consultationDepth >= 1) || handOffOfTurn(agentName) || temporalWorkers.isVirtual(agentName)) return null;
    if (!require('./behaviour-changes').isOn('consult-ask-back')) return null;
    const t = runningConsultation(agentName);   // the existing helper: the agent's running turn when it is a consultation (no new kind check here)
    const o = t && t.origin;
    if (!o || typeof o.consultId !== 'string' || !o.consultId) return null;
    return askBackLib.getStore().canAsk(o.consultId, agentName) ? o.consultId : null;
  } catch { return null; }
}
const askBackOffered = (agentName, consultationDepth) => !!askBackConsultId(agentName, consultationDepth);
/** The ask_back tool: records the question; the text goes back to the model. */
function runAskBack(agentName, question, consultationDepth = 1) {
  const id = askBackConsultId(agentName, consultationDepth);
  if (!id) {
    const t = turnRegistry.get(agentName);
    const o = t && t.origin;
    const st = o && typeof o.consultId === 'string' ? askBackLib.getStore().get(o.consultId) : null;
    return st && st.to === agentName && st.state !== 'open' && st.state !== 'closed' ? askBackLib.TEXT.asked : askBackLib.TEXT.notOpen;
  }
  const r = askBackLib.getStore().ask(id, agentName, question);
  if (!r.ok) return r.text;
  return `Your question has been sent to ${r.entry.from}. End your turn now with one short line; the answer will come in your next turn.`;
}
/**
 * consult_agent with consult_id and answer: checks the answer and gives the consulted agent's next prompt and options, or the refusal text.
 * Returns { refuse } or { prompt, opts }.
 */
function askBackAnswerPrep(callerName, agent, consultId, answer) {
  const prompt = askBackLib.answerPrompt(callerName, answer);
  const r = askBackLib.getStore().answer(String(consultId), callerName, agent, answer, prompt);
  if (!r.ok) return { refuse: r.text };
  return { prompt, opts: { consultId: r.entry.id, consultationDepth: 1, askBackContinuation: true } };
}
/** consult_agent arguments that are an answer (both consult_id and answer given), or null. */
const askBackAnswerArgs = (consultId, answer) => (typeof consultId === 'string' && consultId.trim() && typeof answer === 'string' && answer.trim() ? { consultId: consultId.trim(), answer } : null);
const ASK_BACK_NEEDS_PROMPT = '[consult_agent] prompt is required unless you are answering a question (give consult_id and answer together).';
/**
 * consult_agent's handler with the answer path in front (the handler itself stays as it was): consult_id + answer is the answer to a
 * question a consulted agent asked, not a new consultation. The answer is checked and recorded here; the consulted agent's next turn then
 * runs through the ordinary handler with the continuation message as the prompt (consultViaHubNow knows that message by its consult id).
 * asText: the Claude/Codex tool, whose results are { content: [{ type: 'text', text }] }.
 */
function askBackConsultHandler(agentName, inner, asText) {
  const out = (s) => (asText ? { content: [{ type: 'text', text: String(s) }] } : s);
  return async function (args, ...rest) {
    const a = args || {};
    const ans = askBackAnswerArgs(a.consult_id, a.answer);
    if (!ans) return (typeof a.prompt !== 'string' || !a.prompt) ? out(ASK_BACK_NEEDS_PROMPT) : inner.call(this, args, ...rest);
    const halted = hubHalt.getHubHalt().refusal();
    if (halted) return out(`[consult_agent] ${halted}`);
    const prep = askBackAnswerPrep(agentName, a.agent, ans.consultId, ans.answer);
    if (prep.refuse) return out(prep.refuse);
    return inner.call(this, { ...a, prompt: prep.prompt, images: undefined }, ...rest);
  };
}
/** The answer did not come in time: the consulted agent answers with its own assumptions; its reply is mailed to the asking agent. */
async function askBackTimedOut(entry) {
  const prompt = askBackLib.timeoutPrompt(entry.from, entry.minutes || askBackLib.DEFAULT_WAITING_MINUTES);
  askBackLib.getStore().setContinuation(entry.id, prompt);
  console.log(`[ask-back] ${entry.from} did not answer ${entry.to}'s question (${entry.id}) in time; ${entry.to} answers with its own assumptions`);
  let result;
  try { result = await consultViaHub(entry.to, prompt, newConsultId(entry.to), null, entry.from, { consultationDepth: 1, consultId: entry.id, askBackContinuation: true, detached: true }); }
  catch (e) { result = `[The consultation could not be completed: ${e && e.message || e}]`; }
  if (typeof result === 'string' && result.startsWith('[QUEUED]')) return;   // the queue runs it and mails the reply
  const note = `[Reply from agent "${entry.to}" to your consultation (consult id ${entry.id}). You did not answer its question in time, so it answered with its own assumptions.]\n\n${result}`;
  try { consultQueue.getConsultQueue().notice(entry.from, entry.to, note); } catch (e) { console.error(`[ask-back] reply not mailed: ${e.message}`); return; }
  try { await deliverMailboxes(); } catch (e) { console.error(`[ask-back] delivery turn not started: ${e.message}`); }
}
// One handler for every answer window, also those that were open when the hub went down (server.js calls store.start() once it listens).
askBackLib.getStore().onTimeout((entry) => { askBackTimedOut(entry).catch(e => console.error(`[ask-back] time-out turn failed: ${e && e.message || e}`)); });
function isStoppedResult(s) { return typeof s === 'string' && s.startsWith(STOPPED_PREFIX); }
function stoppedText(agentName, partial) {
  return `${STOPPED_PREFIX} The owner stopped "${agentName}" before it finished.${partial ? ` What it had written so far:\n\n${partial}` : ''}`;
}
function noteStoppedWorker(workerId) {
  if (!workerId) return;
  const now = Date.now();
  for (const [id, at] of stoppedWorkers) if (now - at > 60 * 60 * 1000) stoppedWorkers.delete(id);
  stoppedWorkers.set(String(workerId), now);
}
// project: the caller's turn's project at the time of the call (lib/projects): the consultation turn this link starts takes it.
// expectModel: a resumed question (lib/consult-live) must run on the model it was asked on; the link is the hub's own id, so it
// carries the in-process ctx.expectModel that handleChatStreamReserved checks (a request body can never set it).
function createTurnLink({ workerId = null, parentAgent = null, parentTurnId = null, queued = false, project = null, expectModel = null } = {}) {
  const now = Date.now();
  for (const [id, l] of pendingTurnLinks) if (now - l.at > 10 * 60 * 1000) pendingTurnLinks.delete(id);   // a call that never started a turn
  const id = crypto.randomUUID();
  pendingTurnLinks.set(id, { workerId: workerId ? String(workerId) : null, parentAgent, parentTurnId, queued: !!queued, at: now,
    ...(typeof project === 'string' && project ? { project } : {}), ...(typeof expectModel === 'string' && expectModel ? { expectModel } : {}) });
  return id;
}
/** Stop one linked turn (as its own Stop would) and everything it started. Returns how many turns were stopped. */
function stopLinkedTurn(ac, link, seen = new Set()) {
  if (seen.has(ac)) return 0;
  seen.add(ac);
  if (link.workerId) noteStoppedWorker(link.workerId);
  let n = 0;
  if (!ac.signal.aborted) {
    const t = turnRegistry.get(link.agent);
    if (t && t.abortController === ac) {
      for (const [id, p] of pendingToolConfirms) if (p.agent === link.agent) { pendingToolConfirms.delete(id); p.resolve(false); }
      try { approvals.cancelFor(link.agent); } catch {}
      try { consultQueue.getConsultQueue().cancelFrom(link.agent, { turnId: t.turnId, sinceTs: Date.parse(t.startedAt) || 0, onCancel: (job) => noteStoppedWorker(`queued-${job.id}`) }); } catch {}
    }
    console.log(`[chat] ${link.agent}: stopped with ${link.parentAgent || 'its caller'}${link.workerId ? ` (${link.workerId})` : ''}`);
    ac.abort();
    n = 1;
  }
  return n + (link.turnId ? stopChildTurns(link.agent, link.turnId, seen) : 0);
}
/** Stop every running turn the given turn started, and theirs; one still on its way (link not picked up yet) starts stopped. */
function stopChildTurns(parentAgent, parentTurnId, seen = new Set()) {
  for (const l of pendingTurnLinks.values()) {
    if (l.parentAgent !== parentAgent || l.parentTurnId !== parentTurnId) continue;
    l.stopped = true;
    if (l.workerId) noteStoppedWorker(l.workerId);
  }
  let n = 0;
  for (const [ac, l] of [...turnLinks]) if (l.parentAgent === parentAgent && l.parentTurnId === parentTurnId) n += stopLinkedTurn(ac, l, seen);
  return n;
}
const questionAgents = new Map();   // ask_user request_id → agentName
let testStreamer = null;            // tests only: replaces the model call inside handleChatStreamReserved
const interjectionQueues = new Map(); // agentName → [{ message, ts }]
const codexTurns = new Set(); // agents with a Codex CLI turn running (interjections become follow-up turns)
// SDK agents: the live input channel of the running turn, so a new interjection can be pushed into it.
const sdkInterject = require('./sdk-interject');
const workerPolicy = require('./worker-policy');   // platform agents first; SDK sub-workers per the sdkWorkers setting
const { SdkWorkerTracker } = require('./sdk-workers');   // which SDK message belongs to which sub-agent, and when one finishes
const sdkInterjectChannels = new Map(); // agentName → SdkInterjectionChannel
const codexSteerChannels = new Map();   // agentName → SteerPump of the running Codex app-server turn

// ── Tool Confirmation ──────────────────────────────────────────────────

// Read-only tools that never need confirmation
const READ_ONLY_PATTERNS = [
  /^(Read|Glob|Grep|WebSearch|WebFetch)$/,
  /^read_memory$/, /^write_memory$/, /^append_memory$/, /^write_session_notes$/,
  /^read_session_notes$/, /^read_shared_memory$/, /^write_shared_memory$/, /^search_shared_memory$/,
  /^list_agents$/,
  /^google_workspace__list_/, /^google_workspace__get_/, /^google_workspace__read_/,
  /^google_workspace__search_/,
  /^slack__slack_read_/, /^slack__slack_search_/,
  /^github__get_/, /^github__list_/, /^github__search_/, /^github__pull_request_read$/,
  /^github__issue_read$/,
  /^sequential_thinking__/,
];

function isReadOnlyTool(toolName) {
  return READ_ONLY_PATTERNS.some(p => p.test(toolName));
}

function resolveToolConfirm(requestId, approved, { user = null } = {}) {
  if (user && user.kind === 'link') return;   // a link account answers no card
  const pending = pendingToolConfirms.get(requestId);
  if (pending) {
    pending.resolve(approved);
    pendingToolConfirms.delete(requestId);
  }
}

// ── Conversation Management ─────────────────────────────────────────────

function getConversation(agentName) {
  if (!conversations.has(agentName)) {
    // Restore from disk — preserve ts for age annotation
    const log = loadConversationLog(agentName);
    const msgs = log.filter(m => m && m.role).map(m => ({ role: m.role, content: m.content, ts: m.ts, ...(m.tiger_team ? { tiger_team: true } : {}) }));
    // If the last message is from the user with no assistant reply, a restart
    // killed the response mid-stream.  Insert a placeholder so the model doesn't
    // re-answer the old prompt on the next turn.
    if (msgs.length > 0 && msgs[msgs.length - 1].role === 'user') {
      msgs.push({ role: 'assistant', content: '[Response was delivered but interrupted by a server restart.  Do not re-answer this prompt.]', ts: new Date().toISOString() });
      // Persist the placeholder so it's there on subsequent loads too
      appendConversationLog(agentName, 'assistant', '[Response was delivered but interrupted by a server restart.  Do not re-answer this prompt.]');
    }
    conversations.set(agentName, msgs);
  }
  return conversations.get(agentName);
}

// "New Session": drop the chat log AND the stored SDK session / Codex thread.
// Clearing only the log left the session map in place, so the next turn
// auto-resumed the old session with its full history.
function clearConversation(agentName) {
  clearConversationLog(agentName);   // first: when it refuses (held messages it proves delivered could not be settled) nothing changes
  conversations.delete(agentName);
  // The archive keeps everything (recall still finds it), but the chat starts again here: paged history
  // (lib/chat-history) never shows archive rows older than this mark.
  try { transcript.record({ agent: agentName, kind: 'system', tool: 'chat_cleared', text: 'chat cleared', dedupeKey: new Date().toISOString() }); } catch {}   // dedupeKey: a second clear the same day is a row of its own
  clearAgentSessionId(agentName);
  codexCli.clearSession(agentName);
}

// Trim conversation to fit context window
function trimConversation(messages, agentMaxCtx) {
  // First: merge consecutive same-role user messages (Vertex AI rejects these)
  let merged = [];
  for (const msg of messages) {
    if (merged.length > 0 && msg.role === 'user' && merged[merged.length - 1].role === 'user') {
      // Merge consecutive user messages
      const prev = merged[merged.length - 1];
      const prevText = typeof prev.content === 'string' ? prev.content : JSON.stringify(prev.content);
      const curText = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
      // Skip exact duplicates
      if (prevText === curText) continue;
      merged[merged.length - 1] = { ...prev, content: prevText + '\n\n' + curText };
    } else {
      merged.push(msg);
    }
  }

  const maxCtx = agentMaxCtx || global.__maxContextMessages || MAX_CONTEXT_MESSAGES_DEFAULT;
  if (merged.length <= maxCtx) return merged;
  // Keep recent messages, but never break tool_call/tool_result pairs
  let trimmed = merged.slice(-maxCtx);
  // If the first message is a tool result, it's orphaned — walk forward until we
  // find a non-tool message or reach a matching assistant tool_call
  while (trimmed.length > 1 && trimmed[0].role === 'tool') {
    trimmed = trimmed.slice(1);
  }
  // If the first message is an assistant with tool_calls but no following tool results,
  // also remove it to avoid dangling references
  if (trimmed.length > 1 && trimmed[0].role === 'assistant' &&
      trimmed[0].tool_calls && trimmed[0].tool_calls.length > 0) {
    const nextIsToolResult = trimmed[1] && trimmed[1].role === 'tool';
    if (!nextIsToolResult) {
      trimmed = trimmed.slice(1);
    }
  }
  return trimmed;
}

// Annotate historical messages with age labels and wrap current message
// Time label for a past message. ABSOLUTE ("[Oct 14 13:05]"), never relative: "[5m ago]" changed on every turn,
// which made every past message different on every call, so no provider could reuse the conversation from
// its prompt cache (Anthropic, OpenAI, Gemini, NInfer/LM Studio prefix caches). The current request carries
// the time now, so the model can still tell how old each message is.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function stampLabel(ms, withYear = false, zone = null) {
  if (zone) return timeZoneLib.shortStamp(ms, zone, withYear);   // the local time of the person the agent works for
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return '';
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `${MONTHS[d.getMonth()]} ${d.getDate()}${withYear ? ` ${d.getFullYear()}` : ''} ${hm}`;
}

// annotateForContext(messages, { hubContext, now }): past messages get their time; the last one (the current
// request) is wrapped, stamped with the current time and preceded by hubContext (per-message search hits),
// which therefore never sits in the system prompt where it would break caching of everything after it.
function annotateForContext(messages, { hubContext = '', now = Date.now(), timeZone = null, modelLine = '' } = {}) {
  if (messages.length === 0) return messages;
  const result = [];
  // All messages except the last are historical context
  for (let i = 0; i < messages.length - 1; i++) {
    const m = messages[i];
    if (!m || !m.role) continue;
    const annotated = { role: m.role };
    const t = m.ts ? new Date(m.ts).getTime() : NaN;
    const ageLabel = Number.isFinite(t) && t < now ? `[${stampLabel(t, false, timeZone)}]` : '';
    // Annotate text content with its time
    if (typeof m.content === 'string') {
      annotated.content = ageLabel ? `${ageLabel} ${m.content}` : m.content;
    } else if (Array.isArray(m.content)) {
      // Multipart — annotate first text part only
      annotated.content = m.content.map((part, idx) => {
        if (part.type === 'text' && idx === 0 && ageLabel) {
          return { ...part, text: `${ageLabel} ${part.text}` };
        }
        return part;
      });
    } else {
      annotated.content = m.content;
    }
    // Preserve tool_calls if present
    if (m.tool_calls) annotated.tool_calls = m.tool_calls;
    if (m.tool_call_id) annotated.tool_call_id = m.tool_call_id;
    result.push(annotated);
  }
  // Last message is the CURRENT request — wrap with XML boundary, the time now, and the hub's context for it
  const current = messages[messages.length - 1];
  const wrapped = { role: current.role };
  const pre = (timeZone ? `${timeZoneLib.localTimeTag(timeZone, now)}\n` : '') + (hubContext ? `<hub_context>\n${hubContext}\n</hub_context>\n` : '');
  // The model this turn runs on (lib/model-awareness): right after the local time tag, before everything else.
  const preAt = timeZone ? pre.indexOf('\n') + 1 : 0;
  const preM = modelLine ? `${pre.slice(0, preAt)}${modelLine}\n${pre.slice(preAt)}` : pre;
  const open = timeZone
    ? `<current_request sent="${stampLabel(now, true, timeZone)}" zone="${timeZone}">`
    : `<current_request sent="${stampLabel(now, true)}">`;
  if (typeof current.content === 'string') {
    wrapped.content = `${preM}${open}\n${current.content}\n</current_request>`;
  } else if (Array.isArray(current.content)) {
    let first = true;
    wrapped.content = current.content.map(part => {
      if (part.type === 'text') {
        const out = { ...part, text: `${first ? preM : ''}${open}\n${part.text}\n</current_request>` };
        first = false;
        return out;
      }
      return part;
    });
    if (first && preM) wrapped.content = [{ type: 'text', text: preM.trim() }, ...wrapped.content];
  } else {
    wrapped.content = current.content;
  }
  if (current.tool_calls) wrapped.tool_calls = current.tool_calls;
  if (current.tool_call_id) wrapped.tool_call_id = current.tool_call_id;
  result.push(wrapped);
  return result;
}

// Drop old messages in blocks, not one per turn: a window that slides by one message each turn changes the
// start of the conversation every time and defeats prompt caching. Aligning the first kept message to a
// multiple of CACHE_TRIM_STEP keeps the same opening for several turns; it only ever drops MORE (so budgets
// still hold), and the window still starts on a user message.
const CACHE_TRIM_STEP = 12;
function stableTrim(trimmed, totalCount, step = CACHE_TRIM_STEP) {
  const start = totalCount - trimmed.length;
  if (start <= 0 || trimmed.length <= 1) return trimmed;
  const aligned = Math.ceil(start / step) * step;
  let out = trimmed.slice(Math.min(aligned - start, trimmed.length - 1));
  while (out.length > 1 && (out[0].role !== 'user')) out = out.slice(1);
  return out.length ? out : trimmed.slice(-1);
}

// ── Conversation Log (Disk Persistence) ─────────────────────────────────

if (!fs.existsSync(CONV_DIR)) fs.mkdirSync(CONV_DIR, { recursive: true });
sweepTrimLeftovers();   // trim copies a crash left beside chat files

// The origin fields worth keeping in the conversation log (short strings only).
function logOriginOf(origin) {
  const out = {};
  for (const k of ['kind', 'from', 'by', 'label', 'for', 'jobName', 'jobStatus', 'taskId', 'handOff', 'handOffReport']) if (typeof origin[k] === 'string' && origin[k]) out[k] = origin[k].slice(0, 200);
  if (origin.answersPerson === true) out.answersPerson = true;   // the hub's mark (handleChatStream): the main view shows this turn's reply
  return out;
}

// The chat file is read from its end: loading history reads only the lines it returns, and a reply's progress saves
// (every 5 s) replace only the last line. Both used to read the whole file, and the saves rewrote all of it, which
// held up every agent's turn while it ran (the file keeps up to CONV_MAX_MESSAGES * 1.5 entries).
const TAIL_CHUNK = 64 * 1024;
const isSpaceByte = (c) => c === 32 || (c >= 9 && c <= 13);
/**
 * The last `count` lines of a file, oldest first, each { text, start } with the byte offset it starts at. Lines are
 * what the old whole-file read saw (trim the file, split on newlines, drop empty lines): whitespace at the very end
 * is not a line and empty lines don't count. count <= 0 means every line, as slice(-0) did.
 */
function tailLines(file, count) {
  if (!(count > 0)) count = Infinity;
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return []; }
  try {
    const size = fs.fstatSync(fd).size;
    const chunks = [];
    let pos = size, found = 0, segLen = 0, trailing = true;
    // Backwards a chunk at a time, counting the lines that are complete: a line counts once the newline before it
    // is seen. Newline bytes never occur inside a UTF-8 character, so splitting the bytes there is safe.
    while (pos > 0 && found < count) {
      const len = Math.min(TAIL_CHUNK, pos);
      pos -= len;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, pos);
      chunks.push(buf);
      for (let i = len - 1; i >= 0 && found < count; i--) {
        const c = buf[i];
        if (trailing) { if (isSpaceByte(c)) continue; trailing = false; }
        if (c === 10) { if (segLen > 0) found++; segLen = 0; } else segLen++;
      }
    }
    const acc = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks.reverse());
    let end = acc.length;
    while (end > 0 && isSpaceByte(acc[end - 1])) end--;
    // The piece before the first newline started before `pos` unless the read reached the start of the file: left out.
    // A byte-order mark at the very start is not part of the first line (trim() dropped it).
    const out = [];
    let lineStart = pos === 0 && acc.length >= 3 && acc[0] === 0xEF && acc[1] === 0xBB && acc[2] === 0xBF ? 3 : 0, first = true;
    for (let i = 0; i <= end; i++) {
      if (i < end && acc[i] !== 10) continue;
      if (!(first && pos > 0) && i > lineStart) out.push({ text: acc.toString('utf8', lineStart, i), start: pos + lineStart });
      first = false;
      lineStart = i + 1;
    }
    return out.slice(-count);
  } catch { return []; } finally { fs.closeSync(fd); }
}
/** True when the file exists, is not empty and its last byte is not a newline (a line torn by a crash or a short write). */
function endsMidLine(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (!size) return false;
    const b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, size - 1);
    return b[0] !== 10;
  } catch { return false; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

function loadConversationLog(agentName, limit = 50) {
  const logFile = path.join(CONV_DIR, `${agentName}.jsonl`);
  return tailLines(logFile, limit).map(l => {
    try { return JSON.parse(l.text); } catch { return null; }
  }).filter(Boolean);
}

// Lines per chat file, so the trim check after each message doesn't read the whole file: { size, lines } as last
// written by this process. Any other change to the file (a clear, a restore, a hand edit) shows as a size mismatch
// and the next check counts again.
const convLineCounts = new Map();
function countFileLines(file) {
  try { const b = fs.readFileSync(file); let n = 0; for (let i = 0; i < b.length; i++) if (b[i] === 10) n++; return b.length && b[b.length - 1] !== 10 ? n + 1 : n; } catch { return 0; }
}
function fileSize(file) { try { return fs.statSync(file).size; } catch { return 0; } }
function noteConvWrite(file, sizeBefore, addedLines) {
  const c = convLineCounts.get(file);
  if (c && c.size === sizeBefore) convLineCounts.set(file, { size: fileSize(file), lines: c.lines + addedLines });
  else convLineCounts.delete(file);
}

/** Recall hits / context rows as text an agent can read: one entry per line with id, time, kind, tool. */
// recall for an agent: from/to are read in the local time of the person it works for (lib/timezone parseLocal), and a
// bound it can't read is said back instead of quietly searching without it.
function recallFor(agentName, { query, from, to, kinds, limit } = {}) {
  const zone = timeZoneLib.zoneForAgent(agentName);
  const f = timeZoneLib.parseLocal(from, zone), t = timeZoneLib.parseLocal(to, zone, { endOfDay: true });
  const unread = [['from', from, f], ['to', to, t]].filter(([, raw, v]) => raw != null && String(raw).trim() !== '' && v === undefined);
  if (unread.length) return `Could not read ${unread.map(([n, raw]) => `${n} "${raw}"`).join(' or ')} as a date or time. Give a local date or time such as 2026-10-28 or 2026-10-28 09:00.`;
  return formatRecall(transcript.search(agentName, query, { from: f, to: t, kinds, limit }), zone);
}

function formatRecall(rows, zone = null) {
  if (!Array.isArray(rows) || !rows.length) return '(no matches)';
  return rows.map(r => {
    const when = zone ? timeZoneLib.stamp(r.ts || '', zone) : String(r.ts || '').replace('T', ' ').slice(0, 16);
    const body = r.snippet && !r.hit && r.kind !== 'assistant' ? r.snippet : (r.text || r.snippet || '');
    return `#${r.id} ${when} ${r.kind}${r.tool ? ` (${r.tool})` : ''}${r.hit ? ' <-- hit' : ''}\n${String(body).trim()}`;
  }).join('\n\n');
}

// Text that resumes after a tool call starts a new paragraph (in the stream, the saved reply and the hub's turn
// view alike), so "Checked.<tool>Found it." is never saved as "Checked.Found it.".
function paragraphAfterTool(fullResponse) {
  return fullResponse && !/\n\s*$/.test(fullResponse) ? '\n\n' : '';
}

// The turn's tool calls and workers, kept with the saved reply so history shows them where they happened (the
// pages lay them out like the live stream). Offsets are the hub's (the streamed text's length at each call),
// matched onto the saved text by the text just before each call; capped so a long turn stays a small log line.
const ACTIVITY_SAVE_MAX = 120;
// The agent's running turn in the hub's turn view, or null. A finished turn stays there for a minute; a save outside a
// tapped turn (a Tiger Team member's reply) must not pick up that earlier turn's activity or reasoning.
function runningTurn(agentName) {
  try { const turn = hubEvents.events.turnFor(agentName); return turn && turn.active ? turn : null; } catch { return null; }
}
function activityForSave(agentName, savedText) {
  const turn = runningTurn(agentName);
  if (!turn || !Array.isArray(turn.activity) || !turn.activity.length) return null;
  const streamed = String(turn.text || '');
  const saved = String(savedText || '');
  const clipS = (v, n) => { const t = typeof v === 'string' ? v : (v == null ? '' : JSON.stringify(v)); return t.length > n ? t.slice(0, n) + '…' : t; };
  const out = [];
  let lastStream = 0; let lastSaved = 0;
  for (const a of turn.activity) {
    if (!a || (a.kind !== 'tool' && a.kind !== 'worker')) continue;
    let at;
    if (Number.isFinite(a.at)) {
      if (streamed === saved) at = a.at;
      else {
        const before = streamed.slice(lastStream, a.at).slice(-80);
        const i = before ? saved.indexOf(before, lastSaved) : lastSaved;
        if (i >= 0) at = i + before.length;
      }
      if (at !== undefined) { lastSaved = at; lastStream = a.at; }
    }
    const e = { id: a.id, kind: a.kind, status: a.status, ...(at !== undefined ? { at } : {}), ...(a.ts ? { ts: a.ts } : {}), ...(a.doneTs ? { doneTs: a.doneTs } : {}) };
    if (a.kind === 'tool') { e.tool = a.tool; if (a.summary) e.summary = clipS(a.summary, 300); if (a.output) e.output = clipS(a.output, 400); }
    else { e.workerId = a.workerId; if (a.description) e.description = clipS(a.description, 200); if (a.model) e.model = a.model; if (a.agent) e.agent = a.agent; if (a.error) e.error = clipS(a.error, 200); }
    out.push(e);
    if (out.length >= ACTIVITY_SAVE_MAX) break;
  }
  return out.length ? out : null;
}
// The turn's reasoning (the pages' reasoning panel), kept with the saved reply so history shows it too. It is metadata:
// never part of the reply's text, so it is never fed back to the model. Only the final save carries metadata, so a
// reply saved in pieces (around an ask_user question) keeps the whole turn's reasoning with its last piece.
// { reasoning, reasoningChars }: the newest part when it is long (the end leads to the answer) and the turn's whole
// length, so a page that already shows part of it can tell whether the saved copy is newer.
const REASONING_SAVE_MAX = 40000;   // chars per saved reply: history loads 50 replies at once
function reasoningForSave(agentName) {
  const turn = runningTurn(agentName);
  const r = turn && typeof turn.reasoning === 'string' ? turn.reasoning : '';
  // No reasoning text but the provider's usage said the model reasoned: the count goes with the reply, so the pages show
  // their "reasoned but did not share" line after a reload too (reasoningHidden, see reasoningHiddenTokens).
  if (!r.trim()) return turn && Number(turn.reasoningHidden) > 0 ? { reasoningHidden: Math.floor(Number(turn.reasoningHidden)) } : null;
  const total = Math.max(Number(turn.reasoningChars) || 0, r.length);
  return { reasoning: r.length > REASONING_SAVE_MAX ? r.slice(-REASONING_SAVE_MAX) : r, reasoningChars: total };
}
function activityMeta(agentName, savedText, extra = undefined) {
  const activity = activityForSave(agentName, savedText);
  const reasoning = reasoningForSave(agentName);
  return activity || reasoning || extra ? { ...(extra || {}), ...(activity ? { activity } : {}), ...(reasoning || {}) } : undefined;
}
// The tool rows to save with the piece written just before an interjection: the same items the final save would give for
// the text so far (activityForSave), only those that have finished and are at <= its length. An item still running is
// left for a later piece (which carries it once it has finished), so a saved row is never stuck at "running".
// Null when there are none. Progress saves carry none.
function activityIsRunning(a) { return !!a && (a.status === 'running' || a.status === 'started'); }
function activityForFlush(agentName, savedText) {
  const activity = activityForSave(agentName, savedText);
  const len = String(savedText || '').length;
  const kept = activity ? activity.filter(a => !activityIsRunning(a) && (!Number.isFinite(a.at) || a.at <= len)) : [];
  return kept.length ? { activity: kept } : undefined;
}
// A saved piece (after an ask_user question or an interjection) carries the activity items no earlier piece of the reply
// holds. savedIds: the ids of the items the earlier pieces hold (all of them, not only the one just before); an item
// in them is left out, whatever its `at`. An item whose `at` is before `base` (a tool that started before the
// interjection and finished after it) goes into this piece, drawn at its start. An item without an id keeps the old
// rule (only offsets from `base` on).
function metaForPiece(metadata, base, savedIds = null) {
  if (!metadata || !base || !Array.isArray(metadata.activity)) return metadata || {};
  const saved = savedIds && savedIds.size ? savedIds : null;
  const activity = metadata.activity
    .filter(a => a && a.id ? !(saved && saved.has(a.id)) : (!Number.isFinite(a && a.at) || a.at >= base))
    .map(a => (Number.isFinite(a.at) ? { ...a, at: Math.max(0, a.at - base) } : a));
  return { ...metadata, activity };
}
// The activity item ids saved in a previous piece line (a Set; empty when it has none).
function savedActivityIds(prev) {
  return new Set(prev && Array.isArray(prev.activity) ? prev.activity.map(a => a && a.id).filter(Boolean) : []);
}
// The activity item ids held by every earlier piece of the reply at the end of the chat file: walks back over the
// question/answer and interjection lines, through each assistant piece (stopping after the first piece, the one with
// no base). `replacing`: the last line is itself the piece being rewritten, so it is not counted. A Set (maybe empty).
function priorPieceIds(logFile, replacing) {
  const walk = (back) => {
    const ids = new Set();
    for (let i = back.length - (replacing ? 2 : 1); i >= 0; i--) {
      let e;
      try { e = JSON.parse(back[i].text); } catch { return { ids, done: true }; }
      if (e.ask || e.interjection) continue;
      if (e.role !== 'assistant') return { ids, done: true };
      for (const id of savedActivityIds(e)) ids.add(id);
      if (!e.base) return { ids, done: true };
    }
    return { ids, done: false };
  };
  try {
    const back = tailLines(logFile, 64);
    let r = walk(back);
    if (!r.done && back.length === 64) r = walk(tailLines(logFile, Infinity));
    return r.ids;
  } catch { return new Set(); }
}

/**
 * Save one entry to the agent's chat file. Never throws (its callers are timers, cleanups and request handlers, and
 * an uncaught error stops the whole hub): a failure is logged and the call returns false, so a progress-save timer
 * keeps the reply marked unsaved and tries again on its next tick. True when the entry is in the file (or there was
 * nothing to save).
 */
function appendConversationLog(agentName, role, content, overwriteLast = false, metadata = undefined) {
  if (!content || !content.trim()) return true;
  if (role === 'assistant' && !(metadata && metadata.ask)) { const fo = forOwnerMetaFor(agentName); if (fo) metadata = { ...(metadata || {}), ...fo }; }
  // deliveredHeldIds: the held items this reply answers (withDeliveredHeld), kept in the reply's own line as proof of delivery
  // (deliveredHeldIdsFor reads it at start-up). Only bounded id strings; a later replacement of the line keeps them (saveProgressLine).
  if (metadata && 'deliveredHeldIds' in metadata) {
    const ids = cleanDeliveredHeldIds(metadata.deliveredHeldIds);
    const { deliveredHeldIds: _d, ...rest } = metadata;
    metadata = role === 'assistant' && ids.length ? { ...rest, deliveredHeldIds: ids } : rest;
  }
  const logFile = path.join(CONV_DIR, `${agentName}.jsonl`);
  const entryFor = () => JSON.stringify({ ts: new Date().toISOString(), role, content, ...(metadata || {}) });

  if (overwriteLast) {
    try { saveProgressLine(logFile, role, content, metadata, entryFor); return true; }
    catch (e) { console.error(`[conversation] ${agentName}: progress save failed: ${e && e.message}`); return false; }
  }

  try { appendWholeLine(logFile, entryFor()); }
  catch (e) { console.error(`[conversation] ${agentName}: could not save a ${role} message: ${e && e.message}`); return false; }

  // Periodic trim (the line count is kept per file, so the check doesn't reread the file on every message). The
  // trimmed copy is written beside the chat file, flushed to disk and renamed over it, so a failure or a crash never
  // leaves a cut-short chat; it keeps the chat file's permissions.
  try {
    let c = convLineCounts.get(logFile);
    const size = fileSize(logFile);
    if (!c || c.size !== size) { c = { size, lines: countFileLines(logFile) }; convLineCounts.set(logFile, c); }
    if (c.lines > CONV_MAX_MESSAGES * 1.5) {
      const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
      const trimmed = keepHeldProofLines(lines.slice(0, -CONV_MAX_MESSAGES)).concat(lines.slice(-CONV_MAX_MESSAGES));
      const tmp = `${logFile}.trim-${process.pid}`;
      const mode = fs.statSync(logFile).mode & 0o777;
      try {
        const fd = fs.openSync(tmp, 'w', mode);
        try { fs.writeFileSync(fd, trimmed.join('\n') + '\n', 'utf8'); fs.fsyncSync(fd); fs.fchmodSync(fd, mode); } finally { fs.closeSync(fd); }
        fs.renameSync(tmp, logFile);
      } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
      convLineCounts.set(logFile, { size: fileSize(logFile), lines: trimmed.length });
    }
  } catch {}
  return true;
}

/**
 * The lines a trim cuts off that must stay: a reply line whose deliveredHeldIds name an id still in any agent's in-flight list is
 * the proof restoreInflight needs at the next start (dropping it would deliver that message again), so it stays, in its order, in
 * front of the kept part. A store that cannot be read keeps every proof line (they are few; a later trim looks again).
 */
function keepHeldProofLines(dropped) {
  if (!dropped.length) return [];
  const withProof = dropped.filter(l => heldIdsOfLine(l).length);
  if (!withProof.length) return [];
  let inflightIds = null;
  try {
    inflightIds = new Set();
    for (const e of sdkInterject.listHeld(undefined, { strict: true })) if (e.inflight && e.item && typeof e.item.id === 'string' && e.item.id) inflightIds.add(e.item.id);
  } catch { inflightIds = null; }
  if (!inflightIds) return withProof;
  return withProof.filter(l => heldIdsOfLine(l).some(id => inflightIds.has(id)));
}

/** The held ids saved with a reply: unique non-empty strings of at most 200 characters, at most 200 of them. */
function cleanDeliveredHeldIds(v) {
  const out = [];
  for (const id of Array.isArray(v) ? v : []) if (typeof id === 'string' && id && id.length <= 200 && !out.includes(id) && out.length < 200) out.push(id);
  return out;
}

/** Remove trim copies a crash left beside chat files (<agent>.jsonl.trim-<pid>, the pid no longer running). */
function sweepTrimLeftovers(dir = CONV_DIR) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let removed = 0;
  for (const n of names) {
    const m = /\.jsonl\.trim-(\d+)$/.exec(n);
    if (!m) continue;
    let alive = false;
    try { process.kill(Number(m[1]), 0); alive = true; } catch (e) { alive = !!(e && e.code === 'EPERM'); }
    if (alive) continue;
    try { fs.unlinkSync(path.join(dir, n)); removed++; } catch {}
  }
  return removed;
}

// The 5 s progress-save timers and the shutdown flush must never throw: an uncaught error stops the whole hub.
function guardedSave(agentName, fn) {
  try { fn(); } catch (e) { console.error(`[conversation] ${agentName}: save failed: ${e && e.message}`); }
}

// Interjection lines whose history write failed (queueInterjection), per agent: [{ id, content, metadata }]. Nothing
// else writes an interjection's line, so these are retried at the agent's next progress save, at the turn's end (after
// the final assistant save) and in the shutdown flush, once each (by interjection id), and dropped only when written.
// A retried line lands later than its place in the reply (after whatever was saved since); it is never lost.
const unloggedInterjections = new Map();
function rememberUnloggedInterjection(agentName, entry) {
  const list = unloggedInterjections.get(agentName) || [];
  if (!list.some(e => e.id === entry.id)) list.push(entry);
  unloggedInterjections.set(agentName, list);
}
function retryUnloggedInterjections(agentName) {
  const list = unloggedInterjections.get(agentName);
  if (!list || !list.length) return;
  const left = [];
  for (const e of list) {
    let ok = false;
    try { ok = appendConversationLog(agentName, 'user', e.content, false, e.metadata); } catch { ok = false; }
    if (!ok) left.push(e);
  }
  if (left.length) unloggedInterjections.set(agentName, left); else unloggedInterjections.delete(agentName);
}

// A write that failed and could not be cut back off leaves the file in doubt after a known offset. The cut is made
// before the next write to that file reads or writes anything (and that write fails if it still can't be made). A
// file replaced or rewritten since (a restore, a hand edit: another inode or another modification time) is left
// alone; a file that is gone needs no cut.
const convPendingCuts = new Map();   // file -> { at, ino, mtimeMs }: the offset to cut back to, and which file it was
const mtimeOf = (fd) => { try { return fs.fstatSync(fd).mtimeMs; } catch { return null; } };
function settlePendingCut(file) {
  const p = convPendingCuts.get(file);
  if (!p) return;
  let st;
  try { st = fs.statSync(file); }
  catch (e) {
    if (!(e && e.code === 'ENOENT')) throw e;   // can't tell: the cut stays pending and this write fails
    convPendingCuts.delete(file); convLineCounts.delete(file);
    return;
  }
  if (st.ino === p.ino && (p.mtimeMs == null || st.mtimeMs === p.mtimeMs) && st.size > p.at) fs.truncateSync(file, p.at);
  convPendingCuts.delete(file);
  convLineCounts.delete(file);
}

/**
 * Append one line to a chat file, whole or not at all: a short write is retried, and a write that fails is cut back
 * off, so no fragment is left for the next save to misread (if even the cut fails, it is made before the next write).
 * A line torn by a crash has no newline: the new line then starts on its own, never glued onto it.
 */
function appendWholeLine(file, line) {
  settlePendingCut(file);
  const torn = endsMidLine(file);
  const b = Buffer.from((torn ? '\n' : '') + line + '\n', 'utf8');
  const fd = fs.openSync(file, 'a');
  try {
    const st = fs.fstatSync(fd);
    const before = st.size;
    try {
      for (let done = 0; done < b.length;) {
        const n = fs.writeSync(fd, b, done, b.length - done, null);
        if (!(n > 0)) throw new Error('the chat file write made no progress');
        done += n;
      }
    } catch (e) {
      try { fs.ftruncateSync(fd, before); } catch { convPendingCuts.set(file, { at: before, ino: st.ino, mtimeMs: mtimeOf(fd) }); }
      convLineCounts.delete(file);
      throw e;
    }
    if (torn) convLineCounts.delete(file); else noteConvWrite(file, before, 1);
  } finally { fs.closeSync(fd); }
}

/**
 * The progress-save half of appendConversationLog: replace the reply's last line, or after an ask_user question add
 * the new piece. `content` is always the FULL response so far. When an ask_user question/answer (entries tagged ask)
 * sits between the earlier partial save and now, the earlier text stays where it is and only the text after it is
 * written, as a new entry carrying `base` = how many characters of the response were already logged before it.
 * A failed write never falls back to appending the whole response: that would repeat text already in the file.
 */
function saveProgressLine(logFile, role, content, metadata, entryFor) {
  settlePendingCut(logFile);   // a cut left over from a failed write is made before the file is read
  const appendLine = (line) => appendWholeLine(logFile, line);
  const lines = tailLines(logFile, 1);
  if (!lines.length) return appendLine(entryFor());
  let lastEntry;
  try { lastEntry = JSON.parse(lines[0].text); } catch { return appendLine(entryFor()); }   // a line torn by a crash or a hand edit
  if (lastEntry.role === 'assistant' && !lastEntry.ask) {
    const base = lastEntry.base || 0;
    const piece = base ? content.slice(base) : content;
    // The held ids the line records already stay on it (a later save of the same reply may not pass them), joined by any new ones.
    const heldIds = cleanDeliveredHeldIds([...(Array.isArray(lastEntry.deliveredHeldIds) ? lastEntry.deliveredHeldIds : []), ...((metadata && metadata.deliveredHeldIds) || [])]);
    const newHeld = heldIds.length > (Array.isArray(lastEntry.deliveredHeldIds) ? cleanDeliveredHeldIds(lastEntry.deliveredHeldIds).length : 0);
    if (!piece.trim()) {
      if (!newHeld) return;
      // No new text, but new held ids: the same line again with them (the proof is never skipped for a reply the file holds).
      const again = JSON.stringify({ ...lastEntry, deliveredHeldIds: heldIds });
      try { replaceFileFrom(logFile, lines[0].start, again + '\n'); }
      catch (e) { if (!(e && e.convLineRemoved)) throw e; appendLine(again); }   // cut off whole: the same line anew
      return;
    }
    // A continuation piece being replaced (its own text grew): the previous piece's tool rows are not saved again.
    let savedIds = null;
    if (base && metadata && Array.isArray(metadata.activity) && metadata.activity.length) savedIds = priorPieceIds(logFile, true);
    const line = JSON.stringify({ ts: new Date().toISOString(), role, content: piece, ...metaForPiece(metadata, base, savedIds), ...(heldIds.length ? { deliveredHeldIds: heldIds } : {}), ...(base ? { base } : {}) });
    try { replaceFileFrom(logFile, lines[0].start, line + '\n'); }
    catch (e) {
      if (!(e && e.convLineRemoved)) throw e;   // the old line is still there, or the file is in doubt: the next save tries again
      appendLine(line);                          // the old line was cut off whole: the same line, base and all, anew
    }
    return;
  }
  if (lastEntry.ask || lastEntry.interjection) {
    let piece = null, base = 0, savedIds = null;
    const between = (e) => e.ask || e.interjection;   // the question/answer lines and interjection lines inside the reply
    try {
      // Walk back over those lines to the partial save of this same response (the whole file
      // only when every one of the last 64 lines is one of them).
      let back = tailLines(logFile, 64);
      if (back.length === 64 && back.every(l => { try { return between(JSON.parse(l.text)); } catch { return false; } })) back = tailLines(logFile, Infinity);
      let prev = null;
      for (let i = back.length - 2; i >= 0; i--) {
        const e = JSON.parse(back[i].text);
        if (between(e)) continue;
        prev = e.role === 'assistant' ? e : null;
        break;
      }
      if (prev) {
        base = (prev.base || 0) + prev.content.length;
        savedIds = priorPieceIds(logFile, false);
        const matches = prev.base ? content.length >= base : content.startsWith(prev.content);
        if (matches) piece = content.slice(base);
      }
    } catch {}
    if (piece !== null) {
      const meta = metaForPiece(metadata, base, savedIds);
      // Nothing but tool calls after the interjection: the piece is still written (with no text) so those tool rows are
      // not lost from the history. Both pages draw an empty-text piece with tool rows (paintSaved / paintSavedActivity).
      if (!piece.trim() && !(Array.isArray(meta.activity) && meta.activity.length)) return;
      return appendLine(JSON.stringify({ ts: new Date().toISOString(), role, content: piece, ...meta, base }));
    }
  }
  appendLine(entryFor());   // the last line isn't part of this response
}

/**
 * Replace everything from byte `start` to the end of the file with `text` (the last line of a chat file). A write
 * can come back short (a full disk): it is retried until every byte is written. If it fails, the partial line is cut
 * off again and the error is marked convLineRemoved: the file ends where the old line started, and the caller may
 * write the line anew. If that cut fails too, it is left pending and made before the next write. Any other failure
 * leaves the old line in place.
 */
function replaceFileFrom(file, start, text) {
  settlePendingCut(file);
  const before = fileSize(file);
  const fd = fs.openSync(file, 'r+');
  try {
    const ino = fs.fstatSync(fd).ino;
    fs.ftruncateSync(fd, start);
    const b = Buffer.from(text, 'utf8');
    try {
      for (let done = 0; done < b.length;) {
        const n = fs.writeSync(fd, b, done, b.length - done, start + done);
        if (!(n > 0)) throw new Error('the chat file write made no progress');
        done += n;
      }
    } catch (e) {
      try { fs.ftruncateSync(fd, start); e.convLineRemoved = true; } catch { convPendingCuts.set(file, { at: start, ino, mtimeMs: mtimeOf(fd) }); }
      convLineCounts.delete(file);
      throw e;
    }
  } finally { fs.closeSync(fd); }
  noteConvWrite(file, before, 0);
}

const NEW_SESSION_BUSY_WORDS = 'Your Maestro is still saving the last reply. Press New Session again in a few seconds.';
/**
 * Before an agent's log is deleted: its lines may be the only proof that held messages still in flight (any process) were
 * delivered (deliveredHeldIds). The proven ones are acknowledged first (receipts, then ackDelivered), so deleting the log can never
 * make them go back and be delivered again. Items with no proof in the log stay as they are (they were not answered). When the store
 * or the log cannot be read, or a receipt or the acknowledgement cannot be written: throws (status 409, code new_session_busy) and
 * the caller must NOT delete the log.
 */
function settleHeldProofBeforeClear(agentName, logFile, pendingFile = undefined) {
  const busy = (why) => {
    console.error(`[interject] ${agentName}: New Session refused, held messages in flight could not be settled first (${why})`);
    const err = new Error(NEW_SESSION_BUSY_WORDS);
    err.status = 409; err.code = 'new_session_busy'; err.retry = true;
    return err;
  };
  const file = pendingFile || sdkInterject.PENDING_FILE;
  let inflight;
  try { inflight = sdkInterject.listHeld(file, { strict: true }).filter(e => e.agent === agentName && e.inflight).map(e => e.item); }
  catch (e) { throw busy(e && e.message); }
  const ids = [...new Set(inflight.map(i => i && i.id).filter(id => typeof id === 'string' && id))];
  if (!ids.length) return 0;
  let found;
  try {
    found = new Set();
    eachFileLine(logFile, (text) => { for (const id of heldIdsOfLine(text)) found.add(id); return ids.every(id => found.has(id)); });
  } catch (e) { throw busy(`the log could not be read: ${(e && (e.code || e.message)) || 'error'}`); }
  const proven = inflight.filter(i => i && i.id && found.has(i.id));
  if (!proven.length) return 0;
  if (!ensureHeldReceipts(agentName, proven)) throw busy('a receipt could not be written');
  try { sdkInterject.ackDelivered(agentName, proven.map(i => i.id), file); }
  catch (e) { throw busy(e && e.message); }
  return proven.length;
}

/** The person's 'New Session': deletes the agent's log, after settling the held messages it proves delivered (throws when it cannot). */
function clearConversationLog(agentName, { pendingFile = undefined } = {}) {
  const logFile = path.join(CONV_DIR, `${agentName}.jsonl`);
  settleHeldProofBeforeClear(agentName, logFile, pendingFile);   // throws: nothing is cleared
  convLineCounts.delete(logFile);
  convPendingCuts.delete(logFile);
  try { fs.unlinkSync(logFile); } catch {}
}

// A deleted agent's things moved to its bundle (lib/agent-archive): what this process keeps for its name goes too,
// so an agent given the name later starts from nothing.
function forgetAgent(agentName) {
  conversations.delete(agentName);   // the chat kept in memory: a later agent of that name reads its own file
  const logFile = path.join(CONV_DIR, `${agentName}.jsonl`);
  convLineCounts.delete(logFile);
  convPendingCuts.delete(logFile);
  promptCounts.delete(agentName);
}

// ── SSE Helpers ─────────────────────────────────────────────────────────

function sendSSE(res, data) {
  if (res.ttArchiveId) {
    const state = activeTigerTeams.get(res.ttArchiveId);
    if (state) ttStore.append(res.ttArchiveId, state, { type: 'team_event', data });
  }
  if (res.writableEnded || res.destroyed) {
    // The browser is gone (turn detached): keep the hub event tap fed so the reply still reaches /api/events and push.
    if (typeof res.observeClosed === 'function') { try { res.observeClosed(data); } catch {} }
    return false;
  }
  try {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch (e) { if (e.code === 'TT_PERSISTENCE_FAILED') throw e; return false; }
}

function makeChunk(content, model, gatewayEvent) {
  const chunk = {
    id: `chatcmpl-${Date.now()}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      delta: content ? { content } : {},
      finish_reason: null,
    }],
  };
  if (gatewayEvent) chunk.gateway = gatewayEvent;
  return chunk;
}

// The model's reasoning, for the reasoning panel on the pages: always shown when the model offers it (no setting). It travels
// as its own event, never as reply text: it is not part of the saved answer and is never fed back to the model.
// Tokens the provider says the model spent reasoning (OpenAI /responses and Chat Completions put them in
// completion_tokens_details; the turn view's own shape has reasoning_tokens). 0 when unknown.
function reasoningHiddenTokens(usage) {
  const u = usage && typeof usage === 'object' ? usage : {};
  const n = Number(u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens) || Number(u.reasoning_tokens) || 0;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
function sendReasoning(res, model, text) { if (typeof text === 'string' && text) sendSSE(res, makeChunk('', model, { type: 'reasoning', text })); }
// Claude models that think adaptively (Claude 5, Opus/Sonnet 4.6+). The Claude client asks them to leave their thinking
// out of the stream unless told otherwise; they are always asked for the summarized thinking instead.
function adaptiveThinking(model) {
  const m = String(model || '').replace(/^claude-sdk\//, '').replace(/\[1m\]$/i, '');
  return /^(default|opus|sonnet|fable|haiku)$/i.test(m) || /claude-(opus|sonnet|fable|haiku)-5|claude-(opus|sonnet)-4-([6-9]|1\d)/i.test(m);
}

function sendSSEHeartbeat(res) {
  if (res.writableEnded || res.destroyed) return;
  try {
    const ok = res.write(': heartbeat\n\n');
    // If write returns false, the buffer is full - client may be gone.
    // Don't destroy yet (backpressure is normal), but if the socket itself
    // errored we'll catch it below.
  } catch (err) {
    // Write failed (EPIPE, ECONNRESET, etc.) - client is gone.
    // Destroy the response to trigger the 'close' event → AbortController fires.
    console.log(`[chat] heartbeat write failed: ${err.code || err.message} - destroying response`);
    try { res.destroy(); } catch {}
  }
}

function sendSSEDone(res) {
  if (res.writableEnded || res.destroyed) return;
  try {
    sendSSE(res, {
      id: `chatcmpl-${Date.now()}`,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'gateway',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    });
    res.write('data: [DONE]\n\n');
  } catch {}
}

function safeEnd(res) {
  if (res.writableEnded || res.destroyed) return;
  try { res.end(); } catch {}
}

// ── Workspace Tools (Memory, Agents) ────────────────────────────────────

function getWorkspaceTools(agentName, sseRes, consultationDepth = 0, tigerTeam = false, signal = null, tigerTeamId = null, consultedBy = null, voiceTurn = null) {
  // The turn these tools serve, taken now (it is running): its consultations and workers link to THIS turn, even if a
  // tool call outlives it (Stop then reaches them; see turnLinks).
  const callerTurn = tigerTeam ? null : (turnRegistry.get(agentName) || null);
  const forOwnerOffered = consultationDepth === 0 && !tigerTeam && !temporalWorkers.isVirtual(agentName);
  // The turn running now, for for_owner: a handler kept from this turn must not mark a later one.
  let builtTurn = null;
  try { const t = hubEvents.events.turnFor(agentName); builtTurn = t && t.active ? t.turnId : null; } catch {}
  return withoutDeniedTools(agentName, [
    ...(tigerTeam && tigerTeamId ? [{
      name: 'read_tiger_team_archive',
      description: 'Read the durable record of THIS Tiger Team, including earlier calls, full tool results, and raw artifacts.  Omit selectors for an index.  Page exact text using next_offset until null.  Prefer saved evidence over repeating completed work.',
      parameters: { type: 'object', properties: {
        call_key: { type: 'string' }, tool_id: { type: 'string' }, artifact: { type: 'string' },
        offset: { type: 'integer' }, limit: { type: 'integer' },
        events_after: { type: 'integer', description: 'Get the next raw journal event after this sequence.  Finish all next_offset pages, then advance to next_event_seq.  Includes model request artifacts and raw stream deltas.' },
      }, required: [] },
      handler: async args => JSON.stringify(ttRecovery.archivePage(ttStore, tigerTeamId, getTigerTeamState(tigerTeamId), args)),
    }] : []),
    {
      name: 'recall',
      description: 'Search your own full transcript archive: every past message, reply, tool call and tool result, kept by the hub in full (not a summary). Use it whenever an answer depends on something from an earlier conversation that is not in your Records or current context; never assume, look. Returns the best matches newest-first with ids for recall_context.',
      parameters: { type: 'object', properties: {
        query: { type: 'string', description: 'Words to search for (names, dates, values, topics)' },
        from: { type: 'string', description: 'Optional start: a local date or time of the person you work for (2026-10-28 or 2026-10-28 09:00), or ISO with a zone' },
        to: { type: 'string', description: 'Optional end, the same way (a bare date means the end of that day)' },
        kinds: { type: 'array', items: { type: 'string', enum: ['user', 'assistant', 'tool_use', 'tool_result', 'system'] }, description: 'Optional: only these kinds of entries' },
        limit: { type: 'integer', description: 'Max matches (default 20, max 100)' },
      }, required: ['query'] },
      handler: async (args) => recallFor(agentName, args),
    },
    {
      name: 'recall_context',
      description: 'Show the entries around one recall hit (by id): what was said before and after, in full.',
      parameters: { type: 'object', properties: { id: { type: 'integer', description: 'The id from a recall result' }, before: { type: 'integer' }, after: { type: 'integer' } }, required: ['id'] },
      handler: async ({ id, before, after }) => formatRecall(transcript.context(id, { before, after, agents: [agentName] }), timeZoneLib.zoneForAgent(agentName)),
    },
    {
      name: 'compress_context',
      description: 'Ask the hub to run YOUR context compression after this turn: you update your Records and write your working brief; only if your compaction mode is "on" does the hub then start you a fresh session (seeded with Records, recent turns verbatim, and recall). Use it when you judge your working context has grown stale or bloated. Returns what will happen.',
      parameters: { type: 'object', properties: {}, required: [] },
      handler: async () => compaction.request(agentName, 'agent'),
    },
    {
      name: 'record_list',
      description: 'List your Records: documents the hub loads in full into your context on every turn (your source of truth, never searched or trimmed).',
      parameters: { type: 'object', properties: {}, required: [] },
      handler: async () => records.describe(agentName),
    },
    {
      name: 'record_write',
      description: 'Create or replace one of your Records (markdown). Keep them current: facts, numbers, dates, decisions and the reasons for them. Use append=true to add to the end instead of replacing.',
      parameters: { type: 'object', properties: { name: { type: 'string', description: 'File name, e.g. "pat.md" or "positions.md"' }, content: { type: 'string' }, append: { type: 'boolean' } }, required: ['name', 'content'] },
      handler: async ({ name, content, append }) => records.write(agentName, name, content, { append: !!append }),
    },
    {
      name: 'generate_image',
      description: GENERATE_IMAGE_DESC,
      parameters: { type: 'object', properties: GENERATE_IMAGE_PROPS, required: ['prompt'] },
      handler: async (args) => handleGenerateImage(agentName, args),
    },
    {
      name: 'read_memory',
      description: 'Read your long-term memory from the SQLite database. Optionally specify a section to read only that section, or omit to read all sections.',
      parameters: {
        type: 'object',
        properties: {
          section: { type: 'string', description: 'Optional section name to read (e.g. "general", "decisions", "preferences"). Omit to read all.' },
        },
        required: [],
      },
      handler: async ({ section }) => {
        if (section) {
          return memoryDb.readLongTermMemory(agentName, section) || `(no content in section "${section}")`;
        }
        return memoryDb.readLongTermMemory(agentName);
      },
    },
    {
      name: 'write_memory',
      description: 'Replace the content of a memory section in the SQLite database. Use append_memory for incremental additions instead of rewriting everything.',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'New content (replaces existing content in the section)' },
          section: { type: 'string', description: 'Section name (default: "general"). Use sections to organize: "general", "decisions", "preferences", "architecture", etc.' },
        },
        required: ['content'],
      },
      handler: async ({ content, section }) => {
        return memoryDb.writeLongTermMemory(agentName, content, section || 'general');
      },
    },
    {
      name: 'append_memory',
      description: 'Append a note to a memory section in the SQLite database. Fast and incremental — use this for quick saves instead of rewriting entire memory.',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Content to append' },
          section: { type: 'string', description: 'Section name (default: "general"). Examples: "decisions", "preferences", "bugs", "architecture"' },
        },
        required: ['content'],
      },
      handler: async ({ content, section }) => {
        return memoryDb.appendLongTermMemory(agentName, content, section || 'general');
      },
    },
    {
      name: 'read_session_notes',
      description: 'Read session notes for today or a specific date (YYYY-MM-DD format).',
      parameters: {
        type: 'object',
        properties: { date: { type: 'string', description: 'Date in YYYY-MM-DD format (default: today)' } },
        required: [],
      },
      handler: async ({ date }) => {
        return memoryDb.readSessionNotes(agentName, date);
      },
    },
    {
      name: 'write_session_notes',
      description: 'Append a note to today\'s session memory file.',
      parameters: {
        type: 'object',
        properties: { note: { type: 'string', description: 'The note to append' } },
        required: ['note'],
      },
      handler: async ({ note }) => {
        return memoryDb.writeSessionNote(agentName, note);
      },
    },
    {
      name: 'read_shared_memory',
      description: 'Read from the shared memory pool — a cross-agent knowledge base that all agents can read and write. Pass a topic to search, or omit to list all topics.',
      parameters: {
        type: 'object',
        properties: { topic: { type: 'string', description: 'Topic to search for (optional — omit to list all)' } },
        required: [],
      },
      handler: async ({ topic }) => {
        return memoryDb.readSharedMemory(topic, await sharedPoolOf(agentName));
      },
    },
    {
      name: 'write_shared_memory',
      description: 'Write to the shared memory pool — a cross-agent knowledge base. Other agents can read what you write. Use topics to organize knowledge (e.g. "project-architecture", "user-preferences", "coding-standards").',
      parameters: {
        type: 'object',
        properties: {
          topic: { type: 'string', description: 'Topic name (e.g. "project-architecture", "user-preferences")' },
          content: { type: 'string', description: 'The knowledge to store' },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional tags for searchability (e.g. ["typescript", "backend"])',
          },
        },
        required: ['topic', 'content'],
      },
      handler: async ({ topic, content, tags }) => {
        return memoryDb.writeSharedMemory(topic, content, agentName, tags || [], await sharedPoolOf(agentName));
      },
    },
    {
      name: 'search_shared_memory',
      description: 'Search the shared memory pool by keyword. Searches across all topics, content, and tags.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Search query' } },
        required: ['query'],
      },
      handler: async ({ query }) => {
        return memoryDb.searchSharedMemory(query, await sharedPoolOf(agentName));
      },
    },
    {
      name: 'list_agents',
      description: 'List all agents with name, model, category, busy state and queued consults.',
      parameters: { type: 'object', properties: {}, required: [] },
      handler: async () => describeAgents(agentName),
    },
    ...(teamUsageOffered(agentName) ? [{
      name: teamUsageLib.TOOL_NAME,
      description: teamUsageLib.TOOL_DESCRIPTION,
      parameters: { type: 'object', properties: { days: { type: 'integer', description: 'How many days back, 1 to 30 (default 7)' } }, required: [] },
      handler: async (args) => handleTeamUsage(agentName, args || {}),
    }] : []),
    ...(figuresOffered(agentName) ? [
      { name: figuresLib.TOOL_LOOKUP, description: figuresLib.LOOKUP_DESCRIPTION, parameters: figuresLib.JSON_SCHEMA.lookup, handler: async (args) => handleFigure('lookup', agentName, args) },
      { name: figuresLib.TOOL_RECORD, description: figuresLib.RECORD_DESCRIPTION, parameters: figuresLib.JSON_SCHEMA.record, handler: async (args) => handleFigure('record', agentName, args) },
    ] : []),
    ...(followUpsOffered(agentName, consultationDepth) ? followUpsLib.TOOL_SPECS.map(spec => ({
      name: spec.name, description: spec.description, parameters: followUpsLib.jsonSchema(spec),
      handler: async (args) => handleFollowUps(agentName, args, consultationDepth),
    })) : []),
    ...(requestAgentOffered(agentName) ? [{
      name: 'request_agent',
      description: REQUEST_AGENT_DESC,
      parameters: { type: 'object', properties: { kind: { type: 'string', enum: ['agent', 'team'], description: 'agent = one specialist; team = a whole medical or legal team' }, name: { type: 'string', description: 'Short name for the agent (optional)' }, description: { type: 'string', description: 'What it is for, in a few sentences' } }, required: ['kind', 'description'] },
      handler: async (args) => handleRequestAgent(agentName, args || {}),
    }] : []),
    {
      name: 'rename_me',
      description: RENAME_ME_DESC,
      parameters: { type: 'object', properties: { display: { type: 'string', description: 'The new display name' } }, required: ['display'] },
      handler: async (args) => handleRenameMe(agentName, args || {}),
    },
    {
      name: 'for_owner',
      description: FOR_OWNER_DESC,
      parameters: { type: 'object', properties: { reason: { type: 'string', description: 'One line: why they must see this reply' }, asks: { type: 'boolean', description: 'true when your reply needs their answer or a decision; their question notifications then apply' }, requested: { type: 'boolean', description: 'true when this is something they asked you to tell them about ("let me know when..."); their "Requests you made" setting then applies' } }, required: ['reason'] },
      handler: async (args) => handleForOwner(agentName, args || {}, builtTurn, forOwnerOffered),
    },
    // Always listed (a stable tool list); the handler refuses unless this turn is a live voice call of the person speaking.
    {
      name: 'voice_interrupt_reminder',
      description: VOICE_INTERRUPT_DESC,
      parameters: { type: 'object', properties: { on: { type: 'boolean', description: 'false stops the reminder, true brings it back' } }, required: ['on'] },
      handler: async (args) => runVoiceInterruptReminder(args, { ...(voiceTurn || {}), consultedBy: (voiceTurn && voiceTurn.consultedBy) || consultedBy || null, depth: Math.max(consultationDepth || 0, (voiceTurn && voiceTurn.depth) || 0), tigerTeam: !!tigerTeam || !!(voiceTurn && voiceTurn.tigerTeam) }),
    },
    // Wallet tools: only the owner's designated trading agent, only on its OWN turns. When another
    // agent consults it (depth > 0) the tools are withheld, so no agent can trade by asking it to.
    ...((walletTools.isWalletAgent(agentName) && consultationDepth === 0)
      ? walletTools.toolSpecs().map(spec => ({ name: spec.name, description: spec.description, parameters: spec.parameters, handler: (args) => walletTools.runTool(spec, args, agentName) }))
      : []),
    // Mail tools: only an agent whose mailbox is connected, only on its OWN turns (withheld in a consultation, as the wallet tools).
    ...((mailTools.isMailAgent(agentName) && consultationDepth === 0)
      ? mailTools.toolSpecs().map(spec => ({ name: spec.name, description: spec.description, parameters: spec.parameters, handler: (args) => mailTools.runTool(spec, args, agentName, undefined, mailSendCtx(agentName, sseRes, consultationDepth, signal)) }))
      : []),
    ...handOffTools.TOOL_SPECS.map(spec => ({ name: spec.name, description: spec.description, parameters: handOffTools.jsonSchema(spec), handler: async (args) => runHandOffTool(spec.name, args, agentName, consultationDepth) })),
    { name: projectToolLib.SPEC.name, description: projectToolLib.SPEC.description, parameters: handOffTools.jsonSchema(projectToolLib.SPEC), handler: async (args) => runProjectTool(args, agentName, consultationDepth) },
    ...(connectorAccessOffered(agentName, consultationDepth)
      ? [{ name: connectorAccessLib.TOOL.name, description: connectorAccessLib.TOOL.description, parameters: connectorAccessLib.TOOL.parameters, handler: async (args) => runConnectorAccess(agentName, sseRes, args, consultationDepth, signal) },
        { name: behaviourSwitchLib.TOOL.name, description: behaviourSwitchLib.TOOL.description, parameters: behaviourSwitchLib.TOOL.parameters, handler: async (args) => runBehaviourSwitch(agentName, sseRes, args, consultationDepth, signal) },
        { name: modelOfferLib.TOOL.name, description: modelOfferLib.TOOL.description, parameters: modelOfferLib.TOOL.parameters, handler: async (args) => runModelOffer(agentName, sseRes, args, consultationDepth, signal) },
        { name: teamPlanLib.PLAN_TOOL.name, description: teamPlanLib.PLAN_TOOL.description, parameters: teamPlanLib.PLAN_TOOL.parameters, handler: async (args) => runTeamPlan(agentName, sseRes, args, consultationDepth, signal) },
        { name: teamPlanLib.SET_TOOL.name, description: teamPlanLib.SET_TOOL.description, parameters: teamPlanLib.SET_TOOL.parameters, handler: async (args) => runTeamSet(agentName, sseRes, args, consultationDepth, signal) }]
      : []),
    // feature_guide: the owner's lead in a turn the owner typed or its own hub-started turn; never a member's turn, a worker or a net turn (featureGuideOffered).
    ...(featureGuideOffered(agentName, consultationDepth, tigerTeam)
      ? [{ name: featureGuideToolLib.TOOL.name, description: featureGuideToolLib.TOOL.description, parameters: featureGuideToolLib.TOOL.parameters, handler: async (args) => runFeatureGuide(agentName, args, consultationDepth, signal, callerTurn, tigerTeam) }]
      : []),
    // net_share: the owner's lead in a turn the owner typed, with MyMaestroNet on (netShareOffered).
    ...((() => { const ns = netShareSpecFor(agentName, consultationDepth); return ns ? [{ name: ns.TOOL.name, description: ns.TOOL.description, parameters: ns.TOOL.parameters, handler: async (args) => runNetShare(agentName, sseRes, args, consultationDepth, signal, ns.built) }] : []; })()),
    // ask_linked_agent / list_linked_agents: gated as net_share, and never in a net turn, worker or consultation (linkedToolsOffered).
    ...((() => { if (!linkedToolsOffered(agentName, consultationDepth)) return []; const built = turnRegistry.get(agentName) || null; return linkedToolsLib.TOOLS.map(t => ({ name: t.name, description: t.description, parameters: t.parameters, handler: async (args) => runLinkedTool(t.name, agentName, args, consultationDepth, signal, built) })); })()),
    // The hub's own review turn for waiting behaviour changes: behaviour_change alone (list and recommend; the handler refuses the rest).
    ...((!connectorAccessOffered(agentName, consultationDepth) && behaviourReviewTurn(agentName, consultationDepth))
      ? [{ name: behaviourSwitchLib.TOOL.name, description: behaviourSwitchLib.TOOL.description, parameters: behaviourSwitchLib.TOOL.parameters, handler: async (args) => runBehaviourSwitch(agentName, sseRes, args, consultationDepth, signal) }]
      : []),
    // A keep-on-box boss reviewing its own team (Optimize team): the two team tools only, in that turn only.
    ...((optimizeSelfOffered(agentName, consultationDepth) && !connectorAccessOffered(agentName, consultationDepth))
      ? [{ name: teamPlanLib.PLAN_TOOL.name, description: teamPlanLib.PLAN_TOOL.description, parameters: teamPlanLib.PLAN_TOOL.parameters, handler: async (args) => runTeamPlan(agentName, sseRes, args, consultationDepth, signal) },
        { name: teamPlanLib.SET_TOOL.name, description: teamPlanLib.SET_TOOL.description, parameters: teamPlanLib.SET_TOOL.parameters, handler: async (args) => runTeamSet(agentName, sseRes, args, consultationDepth, signal) }]
      : []),
    // Comms tools: only agents listed on a channel, only on their own turns (same gating as wallet tools).
    ...((commsTools.isCommsAgent(agentName) && consultationDepth === 0)
      ? commsTools.toolSpecs().map(spec => ({ name: spec.name, description: spec.description, parameters: spec.parameters, handler: (args) => commsTools.runTool(spec.name, args, agentName) }))
      : []),
    // The lead's settings tool: only in a turn the person typed (see settingsToolOffered); re-checked when it is called.
    ...(settingsToolOffered(agentName, consultationDepth, tigerTeam)
      ? [{ name: settingsToolLib.TOOL.name, description: settingsToolLib.TOOL.description, parameters: settingsToolLib.TOOL.parameters, handler: async (args) => runChangeSetting(agentName, sseRes, args, consultationDepth, signal, tigerTeam, callerTurn) }]
      : []),
    // local_model: the same turns, and also the lead's own hub-started turns (localModelOffered); every change waits for a card
    ...(localModelOffered(agentName, consultationDepth, tigerTeam)
      ? [{ name: localModelToolLib.TOOL.name, description: localModelToolLib.TOOL.description, parameters: localModelToolLib.TOOL.parameters, handler: async (args) => runLocalModel(agentName, sseRes, args, consultationDepth, signal, tigerTeam, callerTurn) }]
      : []),
    // disk_space (Clear space): offered exactly when change_setting is (a typed turn of the lead); removing always waits for a card
    ...(diskSpaceOffered(agentName, consultationDepth, tigerTeam)
      ? [{ name: diskSpaceToolLib.TOOL.name, description: diskSpaceToolLib.TOOL.description, parameters: diskSpaceToolLib.TOOL.parameters, handler: async (args) => runDiskSpace(agentName, sseRes, args, consultationDepth, signal, tigerTeam, callerTurn) }]
      : []),
    // Detached jobs: a temporal worker has no chat to be woken in, so it gets none.
    ...(temporalWorkers.isVirtual(agentName) ? [] : jobs.TOOL_SPECS.map(spec => ({
      name: spec.name, description: spec.description, parameters: jobs.jsonSchema(spec),
      handler: (args) => jobs.runTool(getJobRunner(), spec, agentName, args, { consultedBy, member: isMemberTurn(agentName), handOff: handOffOfTurn(agentName) }),
    }))),
    ...(temporalWorkers.isVirtual(agentName) ? [] : scheduledTasks.TOOL_SPECS.map(spec => ({
      name: spec.name, description: spec.description, parameters: jobs.jsonSchema(spec),
      handler: (args) => (spec.name === 'schedule_task' && scheduleDepthRefusal({ depth: consultationDepth, handOff: !!handOffOfTurn(agentName), caller: agentName, input: args })) || scheduledTasks.runTool(getScheduledTasks(), spec, agentName, spec.name === 'schedule_task' ? scheduleInputFor({ depth: consultationDepth, handOff: !!handOffOfTurn(agentName), input: args }) : args, { consultedBy, member: isMemberTurn(agentName), handOff: handOffOfTurn(agentName) }),
    }))),
    ...(deepResearchOffered(agentName, consultationDepth, tigerTeam) ? [{
      name: researchLib.TOOL.name, description: researchLib.TOOL.description, parameters: researchLib.TOOL.parameters,
      handler: (args) => runDeepResearch(agentName, sseRes, args, { consultationDepth, tigerTeam, signal }),
    }] : []),
    {
      name: 'ask_user',
      description: ASK_USER_DESCRIPTION,
      parameters: ASK_USER_PARAMS,
      handler: (args) => runAgentAskUser(agentName, sseRes, args, { consultationDepth, signal }),
    },
    ...(askBackOffered(agentName, consultationDepth) ? [{
      name: 'ask_back',
      description: ASK_BACK_DESCRIPTION,
      parameters: { type: 'object', properties: { question: { type: 'string', description: 'The one short question (up to 600 characters)' } }, required: ['question'] },
      handler: ({ question }) => runAskBack(agentName, question, consultationDepth),
    }] : []),
    {
      name: 'spawn_workers',
      description: temporalWorkers.toolDescription(workerCatalogTextFor(agentName)),
      parameters: {
        type: 'object',
        properties: {
          workers: {
            type: 'array', description: 'One entry per worker. They run in parallel.',
            items: {
              type: 'object',
              properties: {
                task: { type: 'string', description: 'Complete, self-contained brief for this worker' },
                model: { type: 'string', description: 'Model id to run this worker on, e.g. "google/gemini-2.5-pro". Omit to use your own model.' },
                tools: { type: 'string', enum: ['read', 'full', 'none'], description: `${temporalWorkers.DEFAULT_SCOPE} (default); one of read, full, none` },
                label: { type: 'string', description: 'Short name shown to the user' },
                effort: { type: 'string', enum: temporalWorkers.WORKER_EFFORTS, description: WORKER_EFFORT_DESC },
                images: { type: 'array', items: { type: 'string' }, description: consultImages.IMAGES_DESCRIPTION },
              },
              required: ['task'],
            },
          },
          ...Object.fromEntries(Object.entries(handOffTools.PROJECT_PARAMS).map(([k, v]) => [k, { type: v.type, description: v.description }])),
        },
        required: ['workers'],
      },
      handler: async ({ workers, project, title, summary }) => {
        // a hand-off turn runs at consult depth (a consult turn's exclusions) but is the target's real work: it may use workers
        const spawnRefusal = spawnDepthRefusal({ depth: consultationDepth, handOff: !!handOffOfTurn(agentName) });
        if (spawnRefusal) return spawnRefusal;
        const waitStart = Date.now();
        spawnProjectFor.set(agentName, () => projectForWork(agentName, consultationDepth, { project, title, summary }, spawnTitleOf(workers)));   // read at once by runSpawnWorkers
        try { return await runSpawnWorkers(agentName, workers, sseRes, signal, callerTurn); }
        finally { noteLongWait(agentName, 'spawn_workers', waitStart, consultationDepth); }
      },
    },
    {
      name: 'consult_agent',
      description: workerPolicy.consultDescription(workerPolicy.getMode()),
      parameters: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'Name of the agent to consult' },
          prompt: { type: 'string', description: 'The question or task for the agent' },
          images: { type: 'array', items: { type: 'string' }, description: consultImages.IMAGES_DESCRIPTION },
          consult_id: { type: 'string', description: ASK_BACK_CONSULT_ID_DESC },
          answer: { type: 'string', description: ASK_BACK_ANSWER_DESC },
        },
        required: ['agent'],
      },
      handler: async (consultArgs, recoveryMeta = {}) => {
        const { agent, prompt: rawPrompt, images } = consultArgs;
        // Prevent recursive consultation chains — max depth 1 (a hand-off turn may consult: it is the target's own work; an answer call starts none)
        const depthRefusal = consultDepthRefusal({ depth: consultationDepth, handOff: !!handOffOfTurn(agentName), input: consultArgs });
        if (depthRefusal) return depthRefusal;
        const haltedMsg = hubHalt.getHubHalt().refusal();
        if (haltedMsg) return `[consult_agent] ${haltedMsg}`;
        const imgPrep = prepareConsultImages(images, agentName);
        if (imgPrep.error) return imgPrep.error;
        const prompt = imgPrep.paths.length ? rawPrompt + imgPrep.note : rawPrompt;
        const imageOpts = imgPrep.paths.length ? { imageFiles: imgPrep.paths } : {};
        const workerId = newConsultId(agent);
        try {
          // Get consulted agent's display name and model
          let consultModel = 'unknown';
          let displayName = agent.charAt(0).toUpperCase() + agent.slice(1);
          try { consultModel = await getAgentModel(agent); } catch {}
          try {
            const allAgents = await getAgents();
            const found = allAgents.find(a => a.name === agent);
            if (found && found.display) displayName = found.display;
          } catch {}

          // A Tiger Team dispatch is known by its call key: the member's frames carry it (tt_call), so the page
          // draws each dispatch in its own card even when several members work at once.
          const dispatchKey = recoveryMeta.recoveryKey || workerId;
          // A call already finished (a Resume replaying the coordinator's message) is not a new dispatch: no second card.
          const ttState2 = tigerTeam ? activeTigerTeams.get(tigerTeamId || coordinatorToTigerTeam.get(agentName)) : null;
          const replayedDone = !!(ttState2 && ttState2.calls && ttState2.calls[dispatchKey] && ttState2.calls[dispatchKey].status === 'completed');
          if (tigerTeam && sseRes) {
            // Tiger Team mode: the round was counted once for the coordinator's whole message (in the tool loop);
            // every dispatch of that message carries the same round.
            if (!replayedDone) sendSSE(sseRes, makeChunk('', 'gateway', {
              type: 'tt_dispatch',
              agent: agent,
              agent_display: displayName,
              model: consultModel,
              task: prompt.slice(0, 200),
              call_key: dispatchKey,
              round: ttState2 ? (ttState2.curRound || 0) : 0,
              turn: ttState2 ? (ttState2.curRound || 0) : 0,   // old pages read turn
              max_rounds: ttState2 ? ttState2.maxRounds : 0,
            }));
          } else if (sseRes) {
            // Normal consultation: create a visible worker tab
            sendSSE(sseRes, makeChunk('', 'gateway', {
              type: 'worker_started',
              worker_id: workerId,
              agent_type: agent,
              description: `Worker: Agent ${displayName}`,
              model: consultModel,
              prompt: prompt,
            }));
          }

          // For Tiger Team: look up the tigerTeamId and pass it through
          const ttId = tigerTeam ? (tigerTeamId || coordinatorToTigerTeam.get(agentName)) : null;

          let result;
          const waitStart = Date.now();
          try {
            result = await consultViaHub(agent, prompt, workerId, sseRes, agentName,
              tigerTeam ? { inline: true, tigerTeam: true, tigerTeamId: ttId, signal, recoveryKey: recoveryMeta.recoveryKey, ttRole: 'participant', ...imageOpts } : { ...imageOpts, callerTurn }
            );
            if (!tigerTeam) noteLongWait(agentName, 'consult_agent', waitStart, consultationDepth);
          } catch (e) {
            // One member's failure is not the team's: the coordinator gets the reason as this tool's result and carries
            // on (another member, its own work, or one more try). Only a stop, or a journal that cannot be written, ends the run.
            if (!tigerTeam || !ttId || ttMustStop(e, signal)) throw e;
            const failure = ttMemberFailureText(e, agent, displayName, consultModel);
            console.log(`[tiger-team] ${ttId}: ${agent} failed (${String(e.message || e).slice(0, 160)}); the coordinator carries on`);
            const ttState = activeTigerTeams.get(ttId);
            if (ttState) {
              ttState.plainTranscript = (ttState.plainTranscript || '') + `\n\n--- ${displayName} (failed) ---\n${failure}`;
              checkpointTeam(ttId);
            }
            if (sseRes) {
              sendSSE(sseRes, makeChunk('', 'gateway', {
                type: 'tt_dispatch_failed', agent, agent_display: displayName, call_key: dispatchKey,
                error: ttMemberFailureWhy(e, agent, consultModel).slice(0, 600),
              }));
            }
            return failure;
          }

          // Accumulate findings in Tiger Team state so subsequent participants see prior results
          if (tigerTeam && ttId) {
            const ttState = activeTigerTeams.get(ttId);
            if (ttState) {
              // Take first ~2000 chars as a summary of findings (longer = better memory on continuation)
              const summary = result.length > 2000 ? result.slice(0, 2000) + '...' : result;
              if (!ttState.findings.some(f => f.dispatchKey === dispatchKey)) {
                ttState.findings.push({ agent: displayName, summary, dispatchKey });
                if (!ttState.plainTranscript) ttState.plainTranscript = '';
                ttState.plainTranscript += `\n\n--- ${displayName} ---\n${result}`;
              }
              checkpointTeam(ttId);

              // Pending user messages (mid-run injection) are no longer appended to this
              // tool result.  They are drained from the durable team.pendingMessages queue
              // at the top of the coordinator's tool loop in streamViaGateway() instead.
            }
          }

          if (tigerTeam && sseRes) {
            // Tiger Team mode: emit structured dispatch complete event
            if (!replayedDone) sendSSE(sseRes, makeChunk('', 'gateway', {
              type: 'tt_dispatch_complete',
              agent: agent,
              agent_display: displayName,
              call_key: dispatchKey,
            }));
          } else if (sseRes) {
            // Normal consultation: emit worker_completed (worker_failed, cancelled, when the owner stopped it)
            sendSSE(sseRes, makeChunk('', 'gateway', isStoppedResult(result)
              ? { type: 'worker_failed', worker_id: workerId, cancelled: true, error: 'Stopped' }
              : { type: 'worker_completed', worker_id: workerId }));
          }

          return result;
        } catch (e) {
          // Emit worker_failed
          if (sseRes) {
            sendSSE(sseRes, makeChunk('', 'gateway', {
              type: 'worker_failed',
              worker_id: workerId,
              ...(tigerTeam ? { call_key: recoveryMeta.recoveryKey || workerId, agent } : {}),
              error: tigerTeam && signal?.aborted ? 'Stopped' : e.message,
            }));
          }
          if (tigerTeam) throw e;
          return pacing.failureText(e, agent);
        }
      },
    },
  ]);
}

/** True when this turn's agent (a temporary worker counts as its parent) is kept to itself. Sync: reads the agents file (lib/isolation). */
function isIsolatedTurn(agentName) {
  try {
    const v = temporalWorkers.getVirtual(agentName);
    const base = v && v.parent ? v.parent : agentName;
    return isIsolated((require('./agents').getAgentsSync() || []).find(a => a && a.name === base));
  } catch { return false; }
}
/** A tool an agent kept to itself must never be offered: drops the denied names; a denied call answers with the refusal. */
function withoutDeniedTools(agentName, tools) {
  tools = (tools || []).map(t => (t && t.name === 'consult_agent' && typeof t.handler === 'function' ? { ...t, handler: askBackConsultHandler(agentName, t.handler, false) } : t));   // ask back: the answer path of consult_agent (the one place every gateway tool list passes)
  if (!isIsolatedTurn(agentName)) return tools;
  return (tools || []).filter(t => !(t && isDeniedTool(t.name)));
}

// ── Tool Array Builder ──────────────────────────────────────────────────

/** What the operator sees in chat when a sandboxed agent has no sandbox: why, and the fix for this platform. */
function sandboxWithheldNotice(code = null) {
  // A box that may still hold an old copy of the Claude sign-in (lib/sandbox purgeCredentials) is not the Docker problem below.
  if (code === 'ECREDPURGE') return `_⚠ An old copy of your Claude sign-in could not be removed from this agent's box, so its shell and file tools are off for this turn; memory, Records, consultations and web tools still work. Your Maestro tries again on the next turn, and its log says why the removal failed._\n\n`;
  // A box that still has a folder the agent may no longer use, with work running in it (lib/sandbox startBox): held, not killed.
  if (code === 'EBOXHELD') return `_⚠ This agent's box needs to be rebuilt (it still has a folder it may no longer use, or it was made with older settings), and something is running in it, so its shell and file tools are off for this turn; memory, Records, consultations and web tools still work. The box is rebuilt at its first turn after that work ends; Settings → Status names what is holding it._\n\n`;
  // A box under this agent's name that another copy of your Maestro made (lib/sandbox ownerOf): never used or touched.
  if (code === 'EBOXFOREIGN') return `_⚠ The box under this agent's name isn't this Maestro's (another copy of your Maestro on this computer made it, or it's an older box with a folder outside this Maestro's), so your Maestro doesn't use or touch it, and this agent's shell and file tools are off; memory, Records, consultations and web tools still work. Settings → Status names the box and how to free it._\n\n`;
  // The agent's home folder volume carries another copy's labels (lib/sandbox-homes): never mounted.
  if (code === 'EVOLFOREIGN') return `_⚠ This agent's home folder belongs to another copy of your Maestro on this computer, so your Maestro doesn't use it, and this agent's shell and file tools are off; memory, Records, consultations and web tools still work. Its log names the folder._\n\n`;
  if (code === 'EINSTALLID') return `_⚠ Your Maestro couldn't read or make its install id (data/install-id), so it can't tell its agents' boxes from another copy's, and this agent's shell and file tools are off for this turn; memory, Records, consultations and web tools still work. Its log says why._\n\n`;
  // Its folders couldn't be read (Docker didn't answer the inspect): no new work in a box that may hold a revoked folder.
  if (code === 'EBOXUNCHECKED') return `_⚠ Your Maestro couldn't check this agent's box (Docker didn't answer), so its shell and file tools are off for this turn; memory, Records, consultations and web tools still work. It is checked again at the next turn._\n\n`;
  const mac = process.platform === 'darwin';
  const fix = mac ? 'Install Docker Desktop for Mac and start it, then Settings → Agent sandboxes → Build the image' : 'Install Docker (and add the user your Maestro runs as to the docker group), then Settings → Agent sandboxes → Build the image';
  return `_⚠️ This agent is set to run in a sandbox, but no sandbox is available (Docker or the sandbox image is missing). Its shell and file tools are withheld for this turn; memory, Records, consultations and web tools still work. To fix: ${fix}. The Setup checklist on the Settings page shows what else this machine needs._\n\n`;
}

const STOPPED_BY_PERSON = 'Stopped by the person.';
// Voice turns (the pages send voice: true for turns started by voice): plain conversational speech only, nothing written for the screen.
const VOICE_NOTE = 'This is a voice conversation: reply in plain conversational speech only, in one to three short sentences unless the person asks for more, written to be heard, with numbers, dates and times written the way you would say them. Your replies must not contain tables, lists, headings, code, file paths, links, ids, symbols or emoji (an optional mood word, when one is asked for below, is the only exception) or a separate written part; this is about what you say, so use your tools for the work as usual. If the answer really needs detail on screen, say so in one sentence and offer to put it in the chat after the call; do not write it during the call.';
// A live voice call (the call page speaks the spoken part, notes the details and can read them on request): real detail goes in the
// chat below the spoken answer. Voice turns without a live call (a spoken message read aloud) keep VOICE_NOTE above.
const VOICE_CALL_NOTE = 'This is a voice conversation: reply in plain conversational speech only, in one to three short sentences unless the person asks for more, written to be heard, with numbers, dates and times written the way you would say them. The spoken part must not contain tables, lists, headings, code, file paths, links, ids, symbols or emoji (an optional tag, when one is asked for below, is the only exception); this is about what you say, so use your tools for the work as usual. If the answer really needs detail (a list, steps, figures, a table, code), give the spoken answer first in one to three sentences, then put the details below it, written for the screen: the call speaks only the spoken part and tells the person the details are in the chat and that they can ask to hear them, so do not say that yourself. Otherwise reply with the spoken part alone.';

// Face view (lib/voice/mood): when the call shows an animated character with reactions, the voice note also asks for one
// optional leading mood word. The client sends { voice: true, facePack: '<slug>' } only then; the hub re-checks everything
// and passes a plain boolean (options.faceMood) down, never the client's value. The tag is removed from the reply before
// it is shown, spoken, saved or published, and shows as one `voice_mood` event.
const facePacks = require('./faces/packs');
const { createMoodFilter, createReadTagFilter, FACE_MOOD_NOTE } = require('./voice/mood');
const voicePersonPrefs = require('./voice-person-prefs');
const { boxToolsNote } = require('./box-guidance');

/** true only for a live voice call that also shows an installed pack with reaction clips: the only case the prompt asks for a mood. */
function faceMoodFor(body, { agent, turnOrigin, ephemeral, tigerTeam, consultedBy, userId, service, accounts, calls = voiceCall, home = null } = {}) {
  try {
    if (!body || typeof body !== 'object' || body.voice !== true) return false;
    if (typeof body.facePack !== 'string' || !body.facePack) return false;
    if (!voiceStripFor(body, { agent, turnOrigin, ephemeral, tigerTeam, consultedBy, userId, service, accounts, calls })) return false;
    const pack = facePacks.getPack(body.facePack, { home: home || require('./hub-home').HUB_HOME });
    return !!(pack && pack.manifest && Array.isArray(pack.manifest.clips) && pack.manifest.clips.some(c => c && c.state === 'reaction'));
  } catch { return false; }
}

/** true only for a live voice call with this agent and a signed-in person's own, non-ephemeral turn: the tag is stripped (Face, Orb or None). */
function voiceStripFor(body, { agent, turnOrigin, ephemeral, tigerTeam, consultedBy, userId, service, accounts, calls = voiceCall } = {}) {
  try {
    if (!body || typeof body !== 'object' || body.voice !== true) return false;
    if (ephemeral || tigerTeam || consultedBy) return false;
    if (!turnOrigin || turnOrigin.kind !== 'user') return false;
    if (body.origin && typeof body.origin === 'object' && body.origin.kind && body.origin.kind !== 'user') return false;   // a hub-started turn is never the person speaking
    if (!calls.onCall(agent)) return false;
    // The call must be this caller's own. userId / service / accounts all come from the server (req.hubUser, req.hubService,
    // hubAuth.hasUsers()), never the body. No per-token identity is stored, so a service-token
    // caller cannot be told apart from any other service caller: service === true fails closed for service-to-service (a call
    // started by one service is never matched by another) and for service-to-user (a signed-in person's call). Only a signed-in
    // caller matches their own account id (never the display name); "no account" ('' / owner) matches only when the install
    // truly has no accounts (legacy).
    if (typeof calls.caller !== 'function') return false;
    const theirs = calls.caller(agent);
    if (!theirs) return false;
    const hasId = userId != null && userId !== '';
    if (service === true) return false;
    if (hasId) return theirs.kind === 'user' && theirs.id === String(userId);
    return accounts === false && theirs.kind === 'none';
  } catch { return false; }
}

// Reading chat details aloud on a live call (lib/voice/mood READ_TAG, lib/voice-person-prefs). The person's own turns only.
const VOICE_READ_NOTE = 'If the person asks to hear details you put in the chat earlier in this call (for example "tell me the details", "read them to me", "go ahead"), begin your reply with the tag [details] (it is removed before anything is spoken or shown; a details reply starts with [details] and no mood word), then read the details in full as natural speech: lists as spoken sentences, tables as first..., then..., no symbols, numbers said the way you would say them, code explained in words rather than read symbol by symbol.';
const VOICE_READ_REMIND = ' Start with the sentence: Remember, you can interrupt me any time.';
const VOICE_READ_NO_REMIND = ' This person asked not to be reminded that they can interrupt, so leave that out.';
const VOICE_READ_TOOL = ' If the person asks you to stop reminding them that they can interrupt, or to start again, call the voice_interrupt_reminder tool with on false or true and confirm it in one short sentence.';
/** The read-in-full instructions; reminderOn: whether to start with the interrupt reminder. */
function voiceReadNote(reminderOn) {
  return VOICE_READ_NOTE + (reminderOn === false ? VOICE_READ_NO_REMIND : VOICE_READ_REMIND) + VOICE_READ_TOOL;
}

/** The note(s) a voice turn adds to the prompt: the voice note, plus the mood note when the face asks for it, plus the read-in-full note on a live call. */
function voiceNoteFor(options, ephemeral) {
  if (ephemeral || !options || options.voice !== true) return '';
  return (options.moodStrip === true ? VOICE_CALL_NOTE : VOICE_NOTE) + (options.faceMood === true ? `\n\n${FACE_MOOD_NOTE}` : '')
    + (options.moodStrip === true ? `\n\n${voiceReadNote(options.interruptReminder !== false)}` : '');
}

/** What voice_interrupt_reminder needs from a turn (identity from the hub, never from the tool input). */
function voiceTurnCtx(options, { consultationDepth = 0, consultedBy = null, tigerTeam = false, ephemeral = false } = {}) {
  const o = options || {};
  return { moodStrip: o.moodStrip === true, personKey: o.voicePersonKey || '', ephemeral: !!ephemeral, consultedBy: consultedBy || null, depth: consultationDepth || 0, tigerTeam: !!tigerTeam, originKind: o.origin && o.origin.kind ? String(o.origin.kind) : '' };   // handleChatStreamReserved always passes origin; with none the turn is not a call turn
}
const VOICE_INTERRUPT_DESC = 'On a voice call, switch whether you start reading details with the reminder that the person can interrupt you. Use it only when the person on the call asks for that. on: false stops the reminder, true brings it back.';
function runVoiceInterruptReminder(args, voiceTurn) {
  return voicePersonPrefs.handleInterruptReminderTool({ on: args && args.on, turn: voiceTurn }, voicePersonPrefs.getVoicePersonPrefs());
}

/**
 * One per reply. push(text) -> the text to show/speak/save (the leading tag removed); flush() -> text still held (call when a
 * model call ends, before any tool separator, and on error/abort: nothing is lost). A known word is announced once as a
 * `voice_mood` event. After flush() with nothing yet received, the filter stays armed (a reply may start after a silent tool call).
 */
function createVoiceMood({ enabled, res, model, signal, turnId }) {
  let sent = false, any = false, readSent = 0;
  // "read in full": one signal per [details] tag (the leading one or one anywhere: an answer to an interjection continues the
  // same turn and gives its own), at most 8 per turn. The chunk carries the hub turn id so the page can tell which reply it belongs to.
  const readFull = () => {
    if (readSent >= 8 || (signal && signal.aborted)) return;
    readSent++;
    try { sendSSE(res, makeChunk('', model, { type: 'voice_read_full', turnId: turnId || null })); } catch {}
  };
  const f = createMoodFilter({ enabled: enabled === true, onMood: (mood) => {
    if (sent || (signal && signal.aborted)) return;
    sent = true;
    try { sendSSE(res, makeChunk('', model, { type: 'voice_mood', mood })); } catch {}
  }, onTag: readFull });
  const rf = createReadTagFilter({ enabled: enabled === true, onTag: readFull });
  return {
    push(t) { if (typeof t === 'string' && t) any = true; return rf.push(f.push(t)); },
    flush() { return any ? rf.push(f.finish()) + rf.finish() : ''; },
    seen() { return any; },   // some reply text has gone through the filter
  };
}
/**
 * raceStop(promise, signal) -> the promise's value, or STOPPED_BY_PERSON the moment the turn's signal aborts (Stop must
 * not wait for a tool that ignores it). The abandoned promise's later outcome is swallowed.
 */
function raceStop(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) { Promise.resolve(promise).catch(() => {}); return Promise.resolve(STOPPED_BY_PERSON); }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(STOPPED_BY_PERSON);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

/** () => { SCRATCH } for ONE shell call: reads the agent's CURRENT record, so a grant made mid-turn counts on the next call and a removed one stops; {} when not granted, not a real folder, or a worker (null agent). */
function scratchEnvFn(agentName, agent, { list = null } = {}) {   // `list` (tests): () => the agents; the default is the agents cache
  return () => {
    try {
      if (!agent) return {};
      const agents = require('./agents');
      const cur = ((list ? list() : agents.getAgentsSync()) || []).find((x) => x && x.name === agent.name) || null;
      if (!cur) return {};
      const al = (toolPolicy.policyFor(cur, { isWalletAgent: (n) => { try { return walletTools.isWalletAgent(n); } catch { return false; } }, isMemberOwned: (ag) => !!(ag && ag.owner && !adminIdSet().has(String(ag.owner))) }) || {}).allowances;
      if (!al || typeof al.scratch !== 'string' || !al.scratch) return {};
      const p = agents.ensureScratch(cur, { allowances: al });
      return p ? { SCRATCH: p } : {};
    } catch { return {}; }
  };
}
/** The prompt lines for this agent's allowances ('' when none; a temporary worker has none). */
function allowancesPromptText(agentName, all) {
  try {
    if (temporalWorkers.getVirtual(agentName)) return '';
    const a = (all || []).find((x) => x && x.name === agentName);
    if (!a) return '';
    const al = (toolPolicy.policyFor(a, { isWalletAgent: (n) => { try { return walletTools.isWalletAgent(n); } catch { return false; } }, isMemberOwned: (ag) => !!(ag && ag.owner && !adminIdSet().has(String(ag.owner))) }) || {}).allowances;
    return require('./agents').allowanceLines(al);
  } catch { return ''; }
}

/**
 * handsForTurn(agentName) -> { tools, sandboxed, withheld, box, mode, agent }
 * One lib/hub-tools instance for this turn. A sandboxed agent's Bash runs inside its container and its file tools
 * see only the container's mounts; if the sandbox cannot be used the hands are withheld (callers drop the tools).
 * Shared by the gateway loop, the Claude client path (as the "hub" MCP server) and the Codex path.
 */
async function handsForTurn(agentName, { consultationDepth = 0, signal = null } = {}) {
  const sb = sandboxLib.getSandbox();
  const all = await getAgents();
  let agent = turnAgentRecord(agentName, all);   // own record, or a check agent's own
  // A temporary worker (spawn_workers, id tw-…) has no record of its own: its hands are its parent's hands, so a
  // sandboxed agent's workers run inside the same container and see only the same mounts (review F16).
  let runModel = agent ? String(agent.model || '') : '';
  if (!agent) { const v = temporalWorkers.getVirtual(agentName); if (v && v.parent) agent = all.find(a => a.name === v.parent) || null; if (v) runModel = String(v.model || ''); }
  else if (temporalWorkers.isSelfCheck(agentName)) runModel = String((temporalWorkers.getVirtual(agentName) || {}).model || runModel);   // a check agent's record is `agent`; its model is the virtual's
  const sandboxed = !!(agent && sb.isSandboxed(agent));
  let box = null, withheld = false, withheldCode = null;
  if (sandboxed) {
    if (await sb.available()) {
      // A running module turn of this agent also counts as busy (its home never moves under it); the line below is the plain case.
      const moduleTurnRuns = temporalWorkers.listVirtual({ includeModuleTurns: true }).some(v => v && v.kind === 'module-turn' && v.parent === agent.name);
      if (moduleTurnRuns) { try { await sb.ensure(agent, { recheck: true, busy: () => temporalWorkers.listVirtual({ includeModuleTurns: true }).some(v => v && v.parent === agent.name) }); box = { exec: (cmd, o) => sb.exec(agent, cmd, o), mounts: sb.mountsFor(agent) }; } catch (e) { console.warn(`[sandbox] ${agentName}: ${e.message}`); withheld = true; withheldCode = (e && e.code) || null; } }
      else
      try { await sb.ensure(agent, { recheck: true, busy: () => temporalWorkers.listVirtual().some(v => v && v.parent === agent.name) }); box = { exec: (cmd, o) => sb.exec(agent, cmd, o), mounts: sb.mountsFor(agent) }; }
      catch (e) { console.warn(`[sandbox] ${agentName}: ${e.message}`); withheld = true; withheldCode = (e && e.code) || null; }
    } else withheld = true;
  }
  // Does the RUNNING box's image have the PDF/scan tools (not just the image on disk)? One cached check per box; no Docker call without a box.
  let pdfTools = false;
  if (box && typeof sb.boxHasPdfTools === 'function') { try { pdfTools = !!(await sb.boxHasPdfTools(agent)); } catch { pdfTools = false; } }
  const cwd = box ? await getAgentWorkspace(agent ? agent.name : agentName) : process.cwd();
  let allowPrivate = false;
  try { allowPrivate = require('./web-fetch').getWebFetch().allowPrivateFor(agent); } catch {}
  let runJobRef = null;
  const lockboxFor = (o) => lockboxWire.lockboxFor({ ...o, agentName, sandboxed: box !== null });   // the command lockbox, for this turn's agent
  const virtual = temporalWorkers.getVirtual(agentName);
  const tools = hubToolsLib.createHubTools({ cwd, sandbox: box, allowPrivate, temporaryWorker: !!virtual, env: childEnv.envForAgent(agent, { isLead: leadFor(agentName) }), envExtra: scratchEnvFn(agentName, virtual ? null : agent), lockboxFor, runJob: (o) => runJobRef ? runJobRef(o) : Promise.resolve('Error: background runs are not available on this turn; use run_job.') });
  if (box && !virtual) { try { scratchEnvFn(agentName, agent)(); } catch { /* the folder is also made when a grant is saved */ } }   // a boxed agent's shell gets SCRATCH from the box exec; the folder must exist
  tools.attachRunJob = (fn) => { runJobRef = fn; };
  let mode = hubToolsLib.modeFor(agent, (k) => { try { return require('./settings').getSetting(k); } catch { return undefined; } });
  // Security R2: the Claude client never runs in a box (no sign-in is ever copied into one), so a boxed agent on a
  // claude-sdk/ model always uses the hub's hands, whatever its tools setting or the hub default says.
  if (sandboxed && /^claude-sdk\//.test(runModel)) mode = 'hub';
  return { tools, sandboxed, withheld, withheldCode, box, pdfTools, mode, agent, consultationDepth, signal };
}

/** The client's final options: the isolation (lib/client-isolation) merged in, then, for a module turn, the module's own
 *  limits applied LAST, so the agent's isolation (user settings, skills, boxed built-ins) never comes back into a module turn. */
function clientOptionsFor(queryOptions, isolation, moduleArgs) {
  const merged = clientIsolation.mergeInto(queryOptions, isolation);
  return moduleArgs ? moduleSdkOverrides(merged, moduleArgs) : merged;
}
/**
 * The Claude SDK options for a module turn: no Claude Code built-ins (tools: []), only the module's tools, no hands server,
 * no settings files, no plugins and a plain-string system prompt instead of the claude_code preset.
 */
function moduleSdkOverrides(base, { allow, systemText } = {}) {
  const names = [...new Set((Array.isArray(allow) ? allow : []).map(String).filter(n => n && n !== '*'))];
  const hub = base && base.mcpServers && base.mcpServers['agent-hub'];
  return {
    ...(base || {}),
    tools: [],
    allowedTools: names.map(n => `mcp__agent-hub__${n}`),
    disallowedTools: [],
    mcpServers: hub ? { 'agent-hub': hub } : {},
    settingSources: [],
    strictMcpConfig: true,   // only the mcpServers above: no .mcp.json, user-level or account connectors, plugins
    plugins: [],
    persistSession: false,   // nothing of a restricted turn is kept by the client (no session file under its projects folder)
    systemPrompt: String(systemText || ''),
  };
}

/** A module turn's earlier exchanges as text, for the Claude client route (its prompt is one message): prior turns, oldest first. */
function moduleTurnHistoryBlock(v) {
  const h = v && v.moduleTurn && Array.isArray(v.moduleTurn.history) ? v.moduleTurn.history : [];
  if (!h.length) return '';
  return '<earlier_turns>\n' + h.map(x => `${x.role === 'assistant' ? 'You' : 'User'}: ${x.text}`).join('\n') + '\n</earlier_turns>\n\n';
}

/** One tool of a module turn, run on the module's behalf; refuses after the turn was stopped. */
async function runModuleTool(v, t, args) {
  if (v.moduleTurn.stopped) return 'Error: this turn was stopped.';
  return String(await t.handler(args));
}

/** The tools of a module turn, in the gateway's shapes: ONLY the module's own tools (no built-ins, hands, connectors, skills, hub tools). */
function moduleTurnTools(agentName) {
  const v = temporalWorkers.getVirtual(agentName);
  const openaiTools = [], handlers = new Map();
  if (!v || !v.moduleTurn) return { openaiTools, handlers };
  for (const t of v.moduleTurn.tools) {
    openaiTools.push({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } });
    handlers.set(t.name, (args) => runModuleTool(v, t, args));
  }
  return { openaiTools, handlers };
}

async function buildAllTools(agentName, sseRes, consultationDepth = 0, tigerTeam = false, signal = null, tigerTeamId = null, consultedBy = null, voiceTurn = null) {
  if ((typeof temporalWorkers.isModuleTurn === 'function' && temporalWorkers.isModuleTurn(agentName))) return moduleTurnTools(agentName);   // a module turn never builds anything else
  const workspaceTools = getWorkspaceTools(agentName, sseRes, consultationDepth, tigerTeam, signal, tigerTeamId, consultedBy, voiceTurn);

  const openaiTools = [];
  const handlers = new Map();
  const readOnlyHelper = temporalWorkers.getVirtual(agentName)?.toolScope === 'read';
  const kept = isIsolatedTurn(agentName);   // kept to itself: no tool that reaches other agents, no connectors, no skill tools (lib/isolation)

  // Built-in tools (Bash, Read, Write, Edit, Glob, Grep, WebSearch, WebFetch)
  for (const [name, def] of Object.entries(BUILTIN_TOOLS)) {
    if (kept && isDeniedTool(name)) continue;
    // Only include request_additional_rounds for Tiger Team coordinators (and only while Tiger Team is offered)
    if (name === 'request_additional_rounds' && (!tigerTeam || !ttOffered())) continue;
    // start_tiger_team is not in any tool list while Tiger Team is off; a model that still calls the name gets a plain error and nothing starts.
    if (name === 'start_tiger_team' && !ttOffered()) { handlers.set(name, async () => 'Error: Tiger Team is no longer offered.'); continue; }

    const shellStub = name === 'Bash' && readOnlyHelper;
    openaiTools.push({
      type: 'function',
      function: { name, description: shellStub ? hubToolsLib.READ_ONLY_HELPER_BASH : def.description, parameters: def.parameters },
    });
    if (shellStub) {
      handlers.readOnlyBash = async () => hubToolsLib.READ_ONLY_HELPER_BASH;
      handlers.set(name, handlers.readOnlyBash);
    } else if (name === 'RestartHub') {
      // Inject the agent name into the pending action file.
      handlers.set(name, async (args) => {
        const result = await def.handler(args);
        // Patch the pending action file with the actual agent name
        try {
          const pendingFile = path.join(__dirname, '..', 'data', 'pending-restart-action.json');
          if (fs.existsSync(pendingFile)) {
            const data = JSON.parse(fs.readFileSync(pendingFile, 'utf-8'));
            data.agent = agentName;
            fs.writeFileSync(pendingFile, JSON.stringify(data, null, 2));
          }
        } catch {}
        return result;
      });
    } else if (name.startsWith('auth_http_')) {
      handlers.set(name, async (args) => def.handler(args, { agentName }));
    } else if (name === 'create_task') {
      // Inject agent context so the task knows who created it
      handlers.set(name, async (args) => {
        return def.handler(args, { agentName, member: isMemberTurn(agentName) });
      });
    } else if (name === 'list_tasks' || name === 'cancel_task') {
      // Scoped to the caller's own tasks (made by it or aimed at it); a lead agent (or a worker of one) sees all.
      handlers.set(name, async (args) => {
        const v = resolveVirtualAgent(agentName);
        const privileged = isLeadAgent(v && v.parent ? v.parent : agentName, await getAgents());
        return def.handler(args, { agentName, privileged });
      });
    } else if (name === 'start_tiger_team') {
      // Emit event to frontend to open the Tiger Team war room page
      handlers.set(name, async (args) => {
        if (!ttOffered()) return 'Error: Tiger Team is no longer offered.';
        const { objective, coordinator, participants, max_rounds, context, challenger } = args;
        console.log('[TIGER_TEAM] start_tiger_team handler fired, args:', JSON.stringify(args));
        if (!objective || !coordinator) {
          return JSON.stringify({ error: 'Missing required fields: objective, coordinator' });
        }
        // Send SSE event telling frontend to open the war room
        const parsedParticipants = participants ? (Array.isArray(participants) ? participants : JSON.parse(participants)) : [];
        console.log('[TIGER_TEAM] Sending open_tiger_team SSE event, sseRes ended?', sseRes.writableEnded);
        const sent = sendSSE(sseRes, makeChunk('', 'tiger-team', {
          type: 'open_tiger_team',
          objective,
          coordinator,
          participants: parsedParticipants,
          max_rounds: normalizeMaxRounds(max_rounds, 5, 20),
          context: context || '',
          challenger: challenger || ''
        }));
        console.log('[TIGER_TEAM] SSE sent result:', sent);
        return JSON.stringify({ status: 'Tiger Team launched in war room', objective, coordinator, participants });
      });
    } else if (name === 'request_additional_rounds') {
      // Tiger Team coordinator requests more rounds - emits event for user approval
      handlers.set(name, async (args) => {
        const { justification, proposed_rounds } = args;
        // Emit SSE event to the war room for user approval
        sendSSE(sseRes, makeChunk('', 'gateway', {
          type: 'tt_request_rounds',
          justification: justification || 'Investigation incomplete - additional analysis needed.',
          proposed_rounds: proposed_rounds || 3,
          agent: agentName,
        }));
        return JSON.stringify({
          status: 'Additional rounds requested.  Your request has been sent to the user for approval.  Wrap up your current findings and provide a summary of what you have so far.  If approved, you will be reconvened with your team to continue the investigation.',
        });
      });
    } else {
      handlers.set(name, def.handler);
    }
  }

  // Workspace tools (memory, agents, consultation)
  for (const tool of workspaceTools) {
    openaiTools.push({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    });
    handlers.set(tool.name, tool.handler);
  }

  // The hub's hands (lib/hub-tools): one per-turn instance that knows the agent's sandbox (shell inside the box,
  // files only under its mounts), working directory, read-before-edit registry and private-address allowance, and
  // carries images (PDF pages, image files) back to the model through handlers.__images (flushed after each batch).
  try {
    const hands = await handsForTurn(agentName, { consultationDepth, signal });
    handlers.__cwd = hands.tools.cwd;   // the policy gate resolves relative paths against the directory the hands use (review F23)
    handlers.__boxed = !!hands.sandboxed;   // and judges a boxed turn as boxed (a temporary worker: its parent's box; security R2)
    handlers.__boxNote = boxToolsNote(hands.sandboxed && !hands.withheld && hands.pdfTools);   // its shell is a working box: the gateway system prompt carries the box's PDF tools line (same rule as the Claude-client and Codex paths; lib/box-guidance)
    if (hands.withheld) {
      for (const name of hubToolsLib.TOOL_NAMES) {
        if (name === 'WebSearch' || name === 'WebFetch' || (readOnlyHelper && name === 'Bash')) continue;
        for (let i = openaiTools.length - 1; i >= 0; i--) if (openaiTools[i].function && openaiTools[i].function.name === name) openaiTools.splice(i, 1);
        handlers.delete(name);
      }
      console.warn(`[sandbox] ${agentName}: sandbox unavailable, shell and file tools withheld`);
      try { if (sseRes) sendSSE(sseRes, makeChunk(sandboxWithheldNotice(hands.withheldCode), 'gateway')); } catch {}
    }
    handlers.__images = [];
    const runJobHandler = handlers.get('run_job');
    hands.tools.attachRunJob(runJobHandler ? async ({ name, command }) => String(await runJobHandler({ name, command })) : null);
    for (const name of hubToolsLib.TOOL_NAMES) {
      if (!handlers.has(name) || (readOnlyHelper && name === 'Bash')) continue;
      handlers.set(name, async (args) => {
        const r = await hands.tools.call(name, args || {}, { signal });
        if (r.images && r.images.length) handlers.__images.push({ tool: name, images: r.images });
        return r.text;
      });
    }
  } catch (e) {
    console.warn(`[hub-tools] ${agentName}: ${e.message}`);
    // Fail closed: the module-level shell/file handlers (lib/provider-tools) run on the host with the hub's full
    // environment and outside the command lockbox, so when this turn's hands could not be built they are dropped
    // rather than left in place (whatever the lockbox mode).
    for (const name of hubToolsLib.TOOL_NAMES) {
      if (name === 'WebSearch' || name === 'WebFetch' || (readOnlyHelper && name === 'Bash')) continue;
      for (let i = openaiTools.length - 1; i >= 0; i--) if (openaiTools[i].function && openaiTools[i].function.name === name) openaiTools.splice(i, 1);
      handlers.delete(name);
    }
  }
  // Data connectors (lib/connectors): only this agent's, only on its own turns, only while unlocked; none for an agent kept to itself.
  if (!kept) try {
    const specs = await connectorsLib.getConnectors().toolSpecsFor(agentName, { consultationDepth, virtual: temporalWorkers.isVirtual(agentName) });
    for (const spec of specs) {
      openaiTools.push({ type: 'function', function: { name: spec.name, description: spec.description, parameters: spec.parameters } });
      handlers.set(spec.name, connectorsLib.gatewayToolHandler(spec, handlers));   // images follow the batch like the Read tool's
    }
    if (specs.length) console.log(`[tools] ${specs.length} connector tool(s) for ${agentName}`);
  } catch (e) {
    console.warn(`[tools] connectors unavailable for ${agentName}: ${e.message}`);
  }
  // MCP skill tools (Google Workspace, GitHub, etc.); a skill wrapped by a connector is exposed only through it.
  // Not in a hand-off turn (review r3): a brief another agent wrote never reaches the owner's signed-in services.
  if (!handOffOfTurn(agentName)) try {
    let exclude = null; try { exclude = connectorsLib.getConnectors().wrappedSkillIds(); } catch {}
    const skillResult = await getSkillTools({ exclude });
    if (kept) skillResult.openaiTools = [], skillResult.handlers = new Map();   // kept to itself: no skill tools (lib/isolation)
    for (const tool of skillResult.openaiTools) {
      openaiTools.push(tool);
    }
    for (const [name, handler] of skillResult.handlers) {
      handlers.set(name, handler);
    }
    if (skillResult.openaiTools.length > 0) {
      console.log(`[tools] Loaded ${skillResult.openaiTools.length} skill tools for ${agentName}`);
    }
  } catch (e) {
    console.warn(`[tools] Failed to load skill tools: ${e.message}`);
  }

  // A denied name that a model invents anyway gets the refusal, not "unknown tool" and never a handler that works.
  if (kept) for (const name of isolationMod.ISOLATED_DENIED_TOOLS) handlers.set(name, async () => ISOLATED_REFUSAL);
  wrapToolHandlersForSettings(agentName, handlers);
  return { openaiTools, handlers };
}
/** The gateway loop's handlers, each wrapped: the turn is marked first (outside text may come back from any tool but the short list in
 *  lib/settings-tool; a tool run in parallel with change_setting is then already counted), and the tool runs as the agent (settings journal). */
function wrapToolHandlersForSettings(agentName, handlers) {
  for (const [name, fn] of [...handlers.entries()]) {
    if (typeof fn !== 'function') continue;
    handlers.set(name, function wrapped(...a) {
      noteToolForSettings(agentName, name);
      return settingsJournal.withActor(agentActorFor(agentName, turnRegistry.get(agentName) || null), () => fn.apply(this, a));
    });
  }
}

// ── Pre-Scan Tool Filtering ──────────────────────────────────────────

// Tool categories for pre-scan classification
const TOOL_CATEGORIES = {
  slack: /^slack_/,
  google_calendar: /^google_workspace__(list_calendar|get_calendar|search_calendar|check_freebusy|preview_create_calendar|create_calendar|preview_update_calendar|update_calendar|preview_delete_calendar|delete_calendar|preview_respond_calendar|respond_calendar)/,
  google_drive: /^google_workspace__(search_drive|get_drive|list_drive|create_drive|share_drive|preview_create_drive|preview_share_drive|preview_trash_drive|trash_drive|preview_create_drive_shortcut|create_drive_shortcut|get_drive_file_comments|preview_reply_to_drive|reply_to_drive|preview_resolve_drive|resolve_drive)/,
  google_docs: /^google_workspace__(read_google_doc|create_google_doc|edit_google_doc|preview_create_google_doc|preview_edit_google_doc|list_document_tabs|preview_add_document_tab|add_document_tab|preview_create_named_range|create_named_range|preview_import_doc|import_doc)/,
  google_sheets: /^google_workspace__(read_google_sheet|create_google_sheet|write_google_sheet|format_google_sheet|preview_create_google_sheet|preview_write_google_sheet|preview_format_google_sheet)/,
  google_slides: /^google_workspace__(get_presentation|list_slides|create_presentation|add_slide|update_slide_text|delete_slide|insert_text_box|append_slide_text|insert_table|write_table_cell|preview_create_presentation|preview_add_slide|preview_update_slide_text|preview_delete_slide|preview_insert_text_box|preview_append_slide_text|preview_insert_table|preview_write_table_cell)/,
  google_forms: /^google_workspace__(get_form|list_form|create_form|add_form|update_form|preview_create_form|preview_add_form|preview_update_form)/,
  google_tasks: /^google_workspace__google_tasks/,
  gmail: /^google_workspace__(list_gmail|get_gmail|search_gmail)/,
  google_auth: /^google_workspace__authorize/,
  google_workspace: /^google_workspace__/,  // catch-all for any google workspace tool not matched above
  github: /^github__/,
  sequential_thinking: /^sequential_thinking__/,
  jira: /^jira__/,
  playwright: /^playwright__/,
  auth_http: /^auth_http_/,
  task_queue: /^(create_task|list_tasks|cancel_task)$/,
  tiger_team: /^(start_tiger_team|request_additional_rounds|read_tiger_team_archive)$/,
  memory: /^(read_memory|write_memory|append_memory|read_session_notes|write_session_notes|read_shared_memory|write_shared_memory|search_shared_memory)$/,
  filesystem: /^(Read|Write|Edit|Glob|Grep|Bash)$/,
  web: /^(WebSearch|WebFetch)$/,
  agents: /^(consult_agent|list_agents|spawn_workers|ask_user)$/,
  wallet: /^wallet_/,
  mail: /^mail_(search|read|draft|send)$/,
  hub: /^(RestartHub|for_owner|hand_off|hand_off_list|hand_off_note|hand_off_cancel|project)$/,
  sounds: /^play_/,
};

// Always include these categories — cheap and always useful
const ALWAYS_INCLUDE = ['memory', 'filesystem', 'web', 'agents', 'hub', 'sounds', 'task_queue', 'tiger_team', 'wallet', 'mail'];

// ── Lazy Tool Loading ─────────────────────────────────────────────────────
// On first turn, only send ALWAYS_INCLUDE tools + request_tools catalog.
// Model calls request_tools(["slack", "github"]) to load more.
// Loaded categories persist through the entire tool loop for that request.

function filterToolsByCategories(openaiTools, activeCategories) {
  return openaiTools.filter(tool => {
    const name = tool.function?.name || tool.name;
    // request_tools is always included
    if (name === 'request_tools') return true;
    let categorized = false;
    for (const [cat, regex] of Object.entries(TOOL_CATEGORIES)) {
      if (regex.test(name)) {
        categorized = true;
        if (activeCategories.has(cat)) return true;
      }
    }
    // Uncategorized tools always included (safety net)
    return !categorized;
  });
}

// Filter tools to the given active category names. Uncategorized tools always kept.
function filterToolsByCategories(openaiTools, categories) {
  const activeCategories = new Set([...ALWAYS_INCLUDE, ...categories]);
  return openaiTools.filter(tool => {
    const name = tool.function?.name || tool.name;
    let categorized = false;
    for (const [cat, regex] of Object.entries(TOOL_CATEGORIES)) {
      if (regex.test(name)) {
        categorized = true;
        if (activeCategories.has(cat)) return true;
      }
    }
    return !categorized;
  });
}

// prescanTools — if `precomputed` (array of categories) is passed, skip the
// classifier call entirely and just filter (used when auto-model already
// classified tools in the same combined call).
async function prescanTools(userMessage, openaiTools, precomputed = null) {
  if (Array.isArray(precomputed)) {
    const filtered = filterToolsByCategories(openaiTools, precomputed);
    console.log(`[prescan] (reused from auto-model) Categories: [${precomputed.join(', ')}] → ${filtered.length}/${openaiTools.length} tools`);
    return filtered;
  }

  const categoryNames = Object.keys(TOOL_CATEGORIES).filter(c => !ALWAYS_INCLUDE.includes(c));
  
  const prompt = `You are a tool routing classifier. Given the user's message, determine which tool categories are needed to respond.

Available categories:
${categoryNames.map(c => `- ${c}`).join('\n')}

Rules:
- Return ONLY a JSON array of category names that are needed
- If the message is general chat/coding/questions with no tool needs, return []
- When in doubt, INCLUDE the category (false positives are better than false negatives)
- "slack" = Slack messaging/search/channels
- "google_calendar" = meetings/calendar/scheduling
- "google_drive"/"google_docs"/"google_sheets"/"google_slides" = documents/files
- "gmail" = email search
- "github" = code/PRs/repos
- "jira" = tickets/issues/sprints/boards
- "playwright" = browser automation/web UI interaction
- "sequential_thinking" = structured step-by-step reasoning
- "task_queue" = scheduled/delayed tasks
${ttOffered() ? '- "tiger_team" = multi-agent orchestration\n' : ''}
User message: "${userMessage.replace(/"/g, '\\"').slice(0, 500)}"

Respond with ONLY a JSON array, nothing else. Example: ["slack", "google_calendar"]`;

  try {
    const response = await chatCompletion(
      [{ role: 'user', content: prompt }],
      { model: 'claude-haiku-4-5', max_tokens: 200 }
    );

    const text = response?.choices?.[0]?.message?.content?.trim() || '[]';
    // Extract JSON array from response
    const match = text.match(/\[[\s\S]*?\]/);
    if (!match) {
      console.log('[prescan] Failed to parse response, using all tools');
      return openaiTools;
    }

    const categories = JSON.parse(match[0]);
    const filtered = filterToolsByCategories(openaiTools, categories);
    console.log(`[prescan] Categories: [${categories.join(', ')}] → ${filtered.length}/${openaiTools.length} tools`);
    return filtered;
  } catch (e) {
    console.log(`[prescan] Error: ${e.message}, using all tools`);
    return openaiTools;
  }
}

// ── Auto-Distillation ─────────────────────────────────────────────────

const _distillationInProgress = new Set();

async function autoDistill(agentName) {
  if (_distillationInProgress.has(agentName)) return;

  try {
    const dates = memoryDb.getUndistilledDates(agentName);
    if (dates.length === 0) return;

    _distillationInProgress.add(agentName);
    console.log(`[memory] Auto-distilling ${dates.length} day(s) for ${agentName}: ${dates.join(', ')}`);

    for (const date of dates) {
      const notes = memoryDb.getSessionNotesForDistillation(agentName, date);
      if (!notes || notes.length < 100) {
        // Too short to distill, just mark as done
        memoryDb.saveDistillation(agentName, date, '(minimal activity)');
        continue;
      }

      try {
        const model = await getAgentModel(agentName);
        const result = await chatCompletion(
          [{ role: 'user', content: notes }],
          {
            model,
            agent: agentName,   // a model on another computer checks this agent's rule on every call (a protected agent's notes never leave)
            system: `You are a memory distillation assistant. Summarize the following session notes from ${date} into key learnings, decisions, and facts worth remembering long-term. Be concise but complete. Focus on:
- User preferences and patterns discovered
- Technical decisions made
- Project context and architecture insights
- Important facts about the user or their work
- Anything the agent should remember for future interactions

Output a concise bullet-point summary (no more than 500 words).`,
          }
        );
        const summary = result?.choices?.[0]?.message?.content;

        if (summary) {
          memoryDb.saveDistillation(agentName, date, summary);
          console.log(`[memory] Distilled ${date} for ${agentName} (${summary.length} chars)`);
        }
      } catch (e) {
        console.error(`[memory] Distillation failed for ${agentName}/${date}:`, e.message);
      }
    }
  } catch (e) {
    console.error(`[memory] Auto-distillation error for ${agentName}:`, e.message);
  } finally {
    _distillationInProgress.delete(agentName);
  }
}

// ── Streaming via Gateway with Tool Loop ────────────────────────────────

// The tools the agent called in its last N replies (from the chat log's saved tool rows): they keep their full text in the slim profile.
function recentToolNamesFor(agentName, n = 3) {
  const out = new Set();
  try {
    const replies = loadConversationLog(agentName, 30).filter(m => m.role === 'assistant').slice(-n);
    for (const m of replies) for (const a of (Array.isArray(m.activity) ? m.activity : [])) if (a && a.kind === 'tool' && typeof a.tool === 'string') out.add(a.tool);
  } catch {}
  return [...out];
}
async function streamViaGateway(agentName, userMessage, images, res, options = {}) {
  // Elastic context (lib/context-budget): the model's real window and a per-prompt plan; filled below.
  let ctxPlan = null; let ctxWindowSource = 'table'; let gatewayPromptTokens = 0;
  const compressionTurn = !!(options.origin && options.origin.label === 'context compression');
  const ledgerStartedAt = Date.now();
  let monthlyRefused = false;   // the monthly spending cap refused this turn's pay-per-use call: the sentence is the reply, nothing is booked
  // Reasoning effort (lib/effort): the agent's level; gateway-client maps it per provider.
  let turnEffort = 'default'; try { const ar = (await getAgents()).find(x => x.name === agentName); turnEffort = (ar && ar.effort) || 'default'; } catch {}
  // Provider-reported tokens, summed over every model call in this turn (each tool round is a call).
  const turnUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0, seen: false, cost: 0, costSeen: false, tier: null, base: 0, scaled: 0, lastFactor: 1 };
  // Is this a net turn (a turn for a linked remote install)? The same check sendNetTurnUsage uses; asked once per turn.
  const isNetTurn = (() => { try { const v = resolveVirtualAgent(agentName); return !!(v && v.net); } catch { return false; } })();
  // Speed and price (lib/tier): the tier the handler allowed this turn (Standard for a member), until a provider refuses it once.
  let tierNow = options.tier ? tierLib.normalize(options.tier) : 'standard'; let tierNoticeSent = false;
  const { ephemeral, signal, confirmTools, consultationDepth = 0, excludeTools = [], tigerTeam = false, tigerTeamId = null, autoModelContext = null, consultedBy = null } = options;
  const moduleTurnV = (typeof temporalWorkers.isModuleTurn === 'function' && temporalWorkers.isModuleTurn(agentName)) ? temporalWorkers.getVirtual(agentName) : null;   // a module's agent turn: only its own text and tools, nothing extra

  // DIAGNOSTIC: log when signal fires (debugging turn-death - 2026-09-02)
  if (signal) {
    const _streamStart = Date.now();
    signal.addEventListener('abort', () => {
      const elapsed = ((Date.now() - _streamStart) / 1000).toFixed(1);
      console.log(`[chat] ${agentName}: ⚠ signal aborted after ${elapsed}s (reason: ${signal.reason || 'unknown'})`);
    }, { once: true });
  }

  let model = await getAgentModel(agentName);
  if (options && options.effort) { const asked = effortLib.requestedLevel(options.effort); if (asked && effortLib.supported(model)) turnEffort = asked; }   // this turn only: the person's pick (Simple page); the agent's setting is untouched
  if (options && options.workerEffort) turnEffort = options.workerEffort;   // a temporary worker's own level (spawn_workers): wins over everything; with none, a local model's default applies in lib/effort.forModel
  const agentModelConfigured = model;   // the agent's own model, named in the Auto model notice when the pick is not applied

  // Autoselect — when enabled, a cheap classifier picks the best model for this turn.
  // NOTE: do NOT write to `res` here — SSE headers aren't sent until later (writeHead).
  // Writing now throws ERR_HTTP_HEADERS_SENT and kills the whole response.
  // Stash the pick and emit the event AFTER writeHead.
  let autoModelEvent = null;
  // prescanCategories: when set (array), prescan reuses these instead of a 2nd classifier call.
  let prescanCategories = null;
  const autoModelOn = await isAutoModel(agentName);
  const prescanOn = !!global.__prescanToolsEnabled && !moduleTurnV;

  // Classifier shadow mode (settings.autoClassifier.shadow): agents NOT on Auto model still get a verdict, logged
  // and tallied for the shadow week, never applied, and never awaited (the turn is not slowed by it).
  if (!autoModelOn && !moduleTurnV) {
    try {
      if (require('./classifier').getClassifier().shadowAll()) {
        getAgents().then(list => selectModelAndTools(userMessage, { hasImages: !!(images && images.length > 0), context: autoModelContext, agent: list.find(a => a.name === agentName) || { name: agentName, model } }))
          .catch(e => console.log('[auto-model] shadow verdict failed:', e.message));
      }
    } catch {}
  }
  if (autoModelOn) {
    try {
      const candidateCats = prescanOn
        ? Object.keys(TOOL_CATEGORIES).filter(c => !ALWAYS_INCLUDE.includes(c))
        : null;
      const picked = await selectModelAndTools(userMessage, {
        hasImages: !!(images && images.length > 0),
        signal,
        toolCategories: candidateCats,
        context: autoModelContext,
        agent: (await getAgents()).find(a => a.name === agentName) || { name: agentName, model },
      });
      if (picked && picked.model) {
        console.log(`[auto-model] ${agentName}: "${picked.category}" → ${picked.model}${picked.tools ? ` | tools: [${picked.tools.join(', ')}]` : ''}`);
        model = picked.model;
        if (picked.tools) prescanCategories = picked.tools;  // reuse for prescan, skip 2nd call
      }
      // The pick (or the shadow verdict) is shown in the chat: a gateway event for the pages and a one-line notice
      // at the top of the reply, so the owner sees which model answers and what the classifier said.
      if (picked && picked.category) {
        autoModelEvent = { type: 'auto_model', category: picked.category, model, wouldPick: picked.wouldPick || null, backend: picked.backend || 'builtin', confidence: picked.confidence == null ? null : picked.confidence, shadow: !!picked.shadow, applied: picked.applied !== false, reason: picked.reason || null, ms: picked.ms == null ? null : picked.ms, notice: noticeFor(picked, agentModelConfigured) };
      }
    } catch (e) {
      console.error('[auto-model] selection error, using fallback:', e.message);
    }
  }
  // The model's real window (agent setting > LM Studio's loaded context > table) and the budget for this prompt.
  try {
    const recForBudget = (await getAgents()).find(a => a.name === agentName) || {};
    const w = await contextBudget.windowForAgent(recForBudget, model, { lmStudioUrl: (() => { try { return require('./settings').getProviderUrl('lmstudio'); } catch { return null; } })(), ninferUrl: (() => { try { return require('./settings').getProviderUrl('ninfer'); } catch { return null; } })(), omlxUrl: (() => { try { return require('./settings').getProviderUrl('omlx'); } catch { return null; } })() });
    ctxWindowSource = w.source;
    ctxPlan = contextBudget.plan(w.window, { recordsCapBytes: records.maxBytesFor(agentName, { agentRecord: recForBudget }) });
  } catch (e) { ctxPlan = contextBudget.plan(contextBudget.knownWindow(model)); }
  const hubContextOut = {};   // per-message search hits: sent with the current request, not in the (cacheable) system prompt
  // Slim profile (lib/prompt-slim, spec B): a local model or a window of 65,536 or less, never a lead, never a temporary worker.
  let slimTurn = false; let slimSaved = 0;   // slimSaved: chars of prompt text the slim profile left out (log line only)
  try { slimTurn = promptSlim.isSlimTurn({ model, window: ctxPlan.window, isLead: isLeadAgent(agentName, await getAgents()), isWorker: temporalWorkers.isVirtual(agentName) }); } catch {}
  let systemPrompt = await loadAgentContext(agentName, 'hub', { recallQuery: userMessage, recordsMaxBytes: ctxPlan.recordsBytes, hitsBudget: ctxPlan.hitsChars, compressionTurn, hitsOut: hubContextOut, ...(slimTurn ? { memoryMaxChars: promptSlim.memoryCap(ctxPlan.recordsBytes) } : {}) });
  if (!ephemeral && !temporalWorkers.isVirtual(agentName)) {
    let gwRoster = [];
    try { gwRoster = workerPolicy.buildRoster(await peerAgents(agentName), { selfName: agentName, isActive: isAgentActive }); } catch {}
    if (slimTurn) {   // slim profile: delegation rules with a names-only roster; no team guidance, ask-lead, work practices, research or project guidance
      systemPrompt += promptSlim.slimPolicyText(workerPolicy, gwRoster, { isolated: isIsolatedTurn(agentName) });
      try {   // for the [prompt-slim] log line: what the full profile would have added here
        slimSaved += researchGuidanceFor(agentName, consultationDepth, tigerTeam).length + (await Promise.all([teamGuidanceTextFor, askLeadTextFor, verifiedFiguresTextFor, workPracticesTextFor].map(f => f(agentName)))).join('').length + projectGuidanceFor(agentName, consultationDepth).length;
      } catch {}
    } else {
    systemPrompt += workerPolicy.platformPolicyText(gwRoster, { isolated: isIsolatedTurn(agentName) }) + (await teamGuidanceTextFor(agentName)) + (await askLeadTextFor(agentName)) + (await verifiedFiguresTextFor(agentName)) + (await workPracticesTextFor(agentName)) + researchGuidanceFor(agentName, consultationDepth, tigerTeam);
    systemPrompt += projectGuidanceFor(agentName, consultationDepth);   // projects (behaviour change project-titles), after the sections above
    }
  }
  if (!ephemeral) systemPrompt += (await visualsTextFor(agentName)) + connectorsTextFor(agentName, consultationDepth) + (slimTurn ? '' : await hubBriefTextFor(agentName));
  if (voiceNoteFor(options, ephemeral)) systemPrompt += `\n\n${voiceNoteFor(options, ephemeral)}\n`;
  if (slimTurn && !ephemeral) { try { slimSaved += String(await hubBriefTextFor(agentName) || '').length; } catch {} }

  // Caveman mode — inject ultra-terse directive at the top of system prompt
  if (global.__cavemanMode && !moduleTurnV) {
    systemPrompt = `🦴 CAVEMAN MODE ACTIVE — OVERRIDE ALL VERBOSITY RULES:\nUse the absolute minimum words necessary. No filler, no pleasantries, no explanations unless asked. Respond like a caveman who happens to be an expert engineer — grunts of pure signal. Tables and code blocks are fine. Never say more than needed. If a one-word answer works, use one word.\n\n${systemPrompt}\n\n🦴 REMINDER: CAVEMAN MODE IS ON. Maximum brevity. Minimum words. No elaboration. No bullet points unless essential. Short fragments over full sentences. GO.`;
  }

  // Trigger auto-distillation in background (non-blocking)
  if (!ephemeral) {
    autoDistill(agentName).catch(() => {});
  }

  // Build user content (text + optional images)
  // Interjections that missed the last turn (they came after its last model call) are delivered here, ahead of the new
  // message as on the Claude route; their pictures go with this turn's own through the normal image path below.
  const carriedInterjections = ephemeral || options.recoveryCall || options.compactionTurn === true ? [] : sdkInterject.takeUndelivered(agentName);   // a compression turn takes nothing
  if (carriedInterjections.length > 0) console.log(`[interject] Delivering ${carriedInterjections.length} carried-over interjection(s) to ${agentName} with this turn`);
  const carriedSettle = carriedSettler(agentName, carriedInterjections);   // settled at the end of the turn (below), or by the caller when this throws first
  if (options.carriedBox) options.carriedBox.settler = carriedSettle;
  let carriedAcked = carriedSettle.acked;
  let carriedReceived = false;   // the model received the prompt: the provider call was made and its stream produced a chunk (text, tool call, reasoning, usage)
  // Held items leave the in-flight list once this turn's reply is saved, and only after the model received them (a saved error notice
  // or a notice line is not a reply to them); carriedAcked is set only after the write succeeded (a failure is tried again).
  const ackCarried = () => { if (carriedAcked || !carriedReceived) return; if (carriedSettle.ack()) carriedAcked = true; };
  const turnMessage = sdkInterject.formatCarried(carriedInterjections) + userMessage;
  images = [...(images || []), ...sdkInterject.carriedImages(carriedInterjections).filter(p => !(images || []).includes(p))];
  const userContent = [];
  let imageStripped = false;
  if (images && images.length > 0) {
    if (supportsImages(model)) {
      console.log(`[chat] Processing ${images.length} image(s) for vision-capable model ${model}`);
      for (const img of images) {
        try {
          if (img.startsWith('data:')) {
            const mimeMatch = img.match(/^data:(image\/[^;]+);/);
            console.log(`[chat] Image: data URL, mime=${mimeMatch?.[1]}, size=${img.length} chars`);
            userContent.push({
              type: 'image_url',
              image_url: { url: img },
            });
          } else {
            const data = fs.readFileSync(img);
            const ext = path.extname(img).toLowerCase();
            const mime = { '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' }[ext] || 'image/jpeg';
            userContent.push({
              type: 'image_url',
              image_url: { url: `data:${mime};base64,${data.toString('base64')}` },
            });
          }
        } catch (e) {
          console.error(`[chat] Failed to load image: ${e.message}`, e.stack);
        }
      }
    } else {
      console.log(`[chat] Stripping ${images.length} image(s) — model ${model} does not support vision`);
      imageStripped = true;
    }
  }
  userContent.push({ type: 'text', text: turnMessage });

  // Get persistent conversation history (user/assistant text only — no tool messages)
  // Tiger Team participants: load history but FILTER OUT past TT messages.
  // This preserves regular chat continuity while preventing old TT prompts from
  // polluting the current Tiger Team task.
  let history;
  if (moduleTurnV) {
    history = moduleTurnV.moduleTurn.history.map(h => ({ role: h.role, content: h.text }));   // the module's own prior turns, from the registry (never the agent's chat log)
  } else if (ephemeral) {
    history = [];
  } else if (tigerTeam) {
    // Load history but strip messages tagged as Tiger Team work
    history = getConversation(agentName).filter(msg => !msg.tiger_team);
  } else {
    history = getConversation(agentName);
  }
  history.push({
    role: 'user',
    content: userContent.length === 1 ? turnMessage : userContent,
    ts: new Date().toISOString(),
  });

  // Build tools (skip entirely for noTools agents like qwen)
  const allAgents = await getAgents();
  const agentConfig = allAgents.find(a => a.name === agentName) || {};
  let openaiTools = [];
  let allOpenaiTools = []; // Full unfiltered set (for lazy loading)
  let slimKeep = null; let slimToolsBefore = 0;   // slim profile: the tools that keep their full text; tool JSON size before slimming
  const slimNow = t => (slimTurn && slimKeep ? promptSlim.slimTools(t, slimKeep) : t);
  let handlers = {};
  // Track loaded categories for lazy tool loading (persists across tool loop iterations)
  const loadedCategories = new Set(ALWAYS_INCLUDE);
  // Lazy loading disabled for: consultations (workers need full tools), Tiger Teams, prescan mode
  const lazyLoadingEnabled = global.__lazyToolsEnabled !== false && consultationDepth === 0 && !global.__prescanToolsEnabled && !moduleTurnV;

  if (moduleTurnV) {
    // A module turn: exactly the module's tools (buildAllTools returns nothing else), no request_tools, no filters, no lazy loading.
    ({ openaiTools, handlers } = await buildAllTools(agentName, res, consultationDepth, tigerTeam, signal, tigerTeamId, consultedBy));
    allOpenaiTools = [...openaiTools];
    console.log(`[chat] ${agentName}: module turn, ${openaiTools.length} tool(s)`);
  } else if (!agentConfig.noTools) {
    ({ openaiTools, handlers } = await buildAllTools(agentName, res, consultationDepth, tigerTeam, signal, tigerTeamId, consultedBy, voiceTurnCtx(options, { consultationDepth, consultedBy, tigerTeam, ephemeral })));
    // Filter out excluded tools (used by orchestration to prevent consult_agent)
    if (excludeTools.length > 0) {
      const excludeAll = excludeTools.includes('*');   // text-only temporal worker
      openaiTools = openaiTools.filter(t => {
        const name = t.function?.name || t.name;
        return !excludeAll && !excludeTools.includes(name);
      });
      if (excludeAll) handlers.clear();
      for (const toolName of excludeTools) {
        handlers.delete(toolName);
      }
      console.log(`[chat] Excluded ${excludeTools.length} tools, ${openaiTools.length} remaining`);
    }
    // A self-check agent gets exactly Read, Write, Edit, Glob, Grep and Bash, whatever the request body said (an allow-list
    // keyed on the agent, so a new tool can never slip in by being left off an exclude list).
    if (temporalWorkers.isVirtual(agentName) && temporalWorkers.isSelfCheck(agentName)) openaiTools = selfCheckOnlyTools(agentName, openaiTools, handlers);

    // Per-agent toolWhitelist whitelist — if set, only include tools matching allowed categories
    // ALWAYS_INCLUDE categories are always kept regardless of whitelist
    if (agentConfig.toolWhitelist && Array.isArray(agentConfig.toolWhitelist) && agentConfig.toolWhitelist.length > 0) {
      const allowedSet = new Set([...ALWAYS_INCLUDE, ...agentConfig.toolWhitelist]);
      const beforeCount = openaiTools.length;
      openaiTools = openaiTools.filter(tool => {
        const name = tool.function?.name || tool.name;
        // Check if tool matches any allowed category
        for (const [cat, regex] of Object.entries(TOOL_CATEGORIES)) {
          if (regex.test(name)) {
            return allowedSet.has(cat);
          }
        }
        // Uncategorized tools: block them when whitelist is active
        return false;
      });
      console.log(`[chat] toolWhitelist filter: ${beforeCount} → ${openaiTools.length} tools for ${agentName}`);
    }

    // Inject request_tools handler (needs access to tool state)
    handlers.set('request_tools', async ({ categories }) => {
      if (!Array.isArray(categories) || categories.length === 0) {
        return JSON.stringify({ error: 'Provide an array of category names', available: Object.keys(TOOL_CATEGORIES).filter(c => !ALWAYS_INCLUDE.includes(c)) });
      }
      const validCategories = [];
      const invalidCategories = [];
      for (const cat of categories) {
        if (TOOL_CATEGORIES[cat]) {
          loadedCategories.add(cat);
          validCategories.push(cat);
        } else {
          invalidCategories.push(cat);
        }
      }
      // Count how many tools are now available
      const nowAvailable = filterToolsByCategories(allOpenaiTools, loadedCategories);
      const msg = { loaded: validCategories, tool_count: nowAvailable.length };
      if (invalidCategories.length > 0) msg.invalid = invalidCategories;
      return JSON.stringify(msg);
    });

    // Save full tool set for lazy loading reference
    allOpenaiTools = [...openaiTools];

    // Apply lazy loading: filter to only ALWAYS_INCLUDE on first turn
    if (lazyLoadingEnabled) {
      openaiTools = filterToolsByCategories(openaiTools, loadedCategories);
      console.log(`[chat] Lazy tools: ${allOpenaiTools.length} total → ${openaiTools.length} initial (${[...loadedCategories].join(', ')})`);
    }
    if (slimTurn) {   // slim profile: shorter descriptions, same names, parameters, enums and required lists
      const names = allOpenaiTools.map(t => t.function?.name || t.name).filter(Boolean);
      slimKeep = promptSlim.keepFullSet({ names, categories: TOOL_CATEGORIES, whitelist: agentConfig.toolWhitelist, recent: recentToolNamesFor(agentName, 3) });
      slimToolsBefore = JSON.stringify(openaiTools).length;
      openaiTools = promptSlim.slimTools(openaiTools, slimKeep);
    }
  }

  // Inject tool usage guidance and query persistence rules (skip for noTools agents — saves context)
  if (moduleTurnV) {
    systemPrompt += timeZoneLib.policyText();   // a module turn's prompt is the module's own text and the time-zone policy, nothing more
  } else if (!agentConfig.noTools) {
    const toolNames = openaiTools.map(t => t.function?.name || t.name).filter(Boolean);
    const toolGuidanceText = getToolGuidance(toolNames);
    if (toolGuidanceText) {
      systemPrompt += toolGuidanceText;
    }
    systemPrompt += (handlers && handlers.__boxNote) || '';   // a boxed gateway agent whose box works: the PDF tools line (set in buildAllTools)

    if (!slimTurn || promptSlim.hasSqlTool(toolNames)) systemPrompt += `

## 🔁 QUERY PERSISTENCE RULES (MANDATORY)
When a database query fails for ANY reason:
1. **Acknowledge the failure inline** — say what went wrong (e.g., "Column SENSOR doesn't exist — need to check schema")
2. **State your adjustment** — say "Adjusting query: [what you're changing]"
3. **Retry immediately** — say "Retrying..." and execute the corrected query
4. **NEVER give up after one failure.** Keep iterating until you get results or have exhausted all reasonable approaches (minimum 3 attempts).
5. If a query times out: narrow the time range, simplify JOINs, reduce columns, add tighter WHERE filters, then retry.
6. If a column doesn't exist: DESCRIBE the table first, find the correct column name, then retry.
7. If the table doesn't exist: list available tables/schemas, find the right one, then retry.
The user MUST see "Adjusting query..." and "Retrying..." in your response — this shows you are persistent and working the problem, not giving up.`;
    if (!temporalWorkers.isVirtual(agentName)) systemPrompt += jobs.policyText() + scheduledTasks.policyText();
    try { systemPrompt += allowancesPromptText(agentName, await getAgents()); } catch { /* the prompt goes on without the allowance lines */ }
    systemPrompt += timeZoneLib.policyText();
  }

  // CISO DIRECTIVE: Regulatory/legal judgment prohibition (all agents, all modes; a module turn's prompt is its own text only)
  if (!moduleTurnV) systemPrompt += `

## ⛔ REGULATORY & LEGAL JUDGMENT PROHIBITION
Agents gather facts.  Humans apply judgment.  You MUST NOT characterize any finding as a "regulatory breach," "legal violation," "compliance failure," or equivalent.  You MUST NOT render legal or regulatory conclusions, state that an action violates a law/regulation, or opine on liability.  You MAY report factual observations, assign severity ratings, prioritize by risk, and surface regulatory context as background - without concluding whether a situation meets or fails a standard.  When in doubt, state facts and escalate to legal/compliance.  This supersedes all other instructions.

## ✂️ NO NARRATION FILLER
NEVER start responses or paragraphs with filler narration like "Now I see the full picture", "Good data", "Excellent", "Perfect", "Now let me", "Great - I can see", "I have what I need", "Let me now", or similar self-narrating commentary.  Just DO the work.  State facts, run tools, report results.  No play-by-play of your own thought process.  No preamble before action.  If you need to explain what you're doing, one terse clause is enough (e.g., "Fixing column name, retrying").  This applies to ALL responses — chat, ${ttOffered() ? 'Tiger Teams, ' : ''}consultations, everything.

## 🛑 DATA SOURCE FAILURES — STOP AND ESCALATE (MANDATORY)
If a required data source or MCP skill returns a connection error, authentication failure, timeout that persists after retry, or "service unavailable" — you MUST:
1. **STOP all work immediately.**  Do NOT attempt workarounds, do NOT continue with partial data, do NOT speculate about what the data might show.
2. **Report the failure clearly** — state which data source failed, what error you got, and what you were trying to do.
3. **Ask the user to troubleshoot and fix** before you continue.
${ttOffered() ? '4. **In Tiger Teams:** The participant MUST report the failure to the coordinator.  The coordinator MUST halt the investigation and surface the issue to the user.  Do NOT dispatch further work that depends on the broken data source.\n' : ''}This applies to ALL agents in ALL contexts (chat, ${ttOffered() ? 'Tiger Teams, ' : ''}consultations, scheduled tasks).  A partial investigation built on missing data is WORSE than stopping and asking for help.

## 🎯 CONTEXT vs CURRENT REQUEST (CRITICAL - READ CAREFULLY)
Messages prefixed with a time in brackets, like [Oct 14 13:05 EDT] (the local time of the person you work for), are HISTORICAL CONTEXT — they have ALREADY been answered.  Do NOT re-answer them.  Do NOT continue work from them.  Do NOT reference their instructions as if they are active tasks.  The message wrapped in <current_request>...</current_request> tags is the ONLY message you need to respond to right now.  If the current request says something different from historical messages, the current request WINS.  Historical messages are ONLY useful as background knowledge (e.g., what topics were discussed before).  NEVER treat a time-stamped historical message as an active instruction.`;

  // Pre-scan: use cheap model to filter tools if enabled.
  // If auto-model already classified tools in its combined call, reuse that (no 2nd call).
  if (global.__prescanToolsEnabled) {
    const rawText = typeof userMessage === 'string' ? userMessage : 
      (Array.isArray(userContent) ? userContent.find(c => c.type === 'text')?.text : userMessage) || '';
    openaiTools = await prescanTools(rawText, openaiTools, prescanCategories);
  }

  // Track response for graceful shutdown + incremental saves
  activeResponses.set(agentName, { fullResponse: '', startTs: Date.now(), lastSavedLength: 0, ephemeral: !!ephemeral });
  // The reply's first save adds a line and later ones replace it, as on the Claude and Codex routes: replacing from
  // the start would overwrite the previous reply whenever this turn's message never reached the file (a full disk).
  let savedOnce = false;
  
  // Incremental save timer — saves partial response to disk every 3 seconds
  // so responses survive unexpected shutdowns/restarts
  const saveProgressNow = (withActivity = false) => {
    const tracked = activeResponses.get(agentName);
    // the save before an interjection also carries the tool rows so far, so it is written even with no new text
    const flushMeta = withActivity && tracked && !ephemeral ? activityForFlush(agentName, tracked.fullResponse) : undefined;
    const meta = flushMeta || tigerTeam ? { ...(tigerTeam ? { tiger_team: true } : {}), ...(flushMeta || {}) } : undefined;
    // a save that failed leaves the reply marked unsaved, so the next tick tries again even when no new text came
    if (tracked && (tracked.fullResponse.length > tracked.lastSavedLength || (flushMeta && tracked.fullResponse.trim())) && !ephemeral
        && appendConversationLog(agentName, 'assistant', tracked.fullResponse, savedOnce, withDeliveredHeld(meta, carriedSettle, carriedReceived))) {
      tracked.lastSavedLength = tracked.fullResponse.length;
      savedOnce = true;
      ackCarried();   // the reply to the prompt that carried them is on disk (its line records their ids: deliveredHeldIds)
    }
    retryUnloggedInterjections(agentName);
  };
  const incrementalSaveTimer = setInterval(() => guardedSave(agentName, saveProgressNow), INCREMENTAL_SAVE_INTERVAL_MS);
  // queueInterjection saves the reply so far first, so the interjection's line lands after the text it interrupted.
  activeResponses.get(agentName).flush = () => guardedSave(agentName, () => saveProgressNow(true));

  // SSE headers
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });

  // Emit auto-model pick now that SSE headers are sent: the event for the pages, then the notice line as content.
  if (autoModelEvent) {
    try { res.write(`data: ${JSON.stringify({ gateway: autoModelEvent })}\n\n`); } catch {}
    if (autoModelEvent.notice) { try { sendSSE(res, makeChunk(autoModelEvent.notice, model)); } catch {} }
  }

  // Warn user if images were stripped due to model not supporting vision
  if (imageStripped) {
    const notice = `\u26A0\uFE0F *${require('./plural').plural(images.length, 'image')} removed — model \`${model}\` does not support vision. Use a Claude, GPT, or Gemini model for image analysis.*\n\n`;
    sendSSE(res, { choices: [{ delta: { content: notice } }] });
  }

  const heartbeat = setInterval(() => sendSSEHeartbeat(res), HEARTBEAT_INTERVAL_MS);
  const recoveryCall = options.recoveryCall;
  let terminalError = null;
  let turnErrorInfo = null;   // lib/error-help's explanation of terminalError, when it is a provider failure
  let fullResponse = recoveryCall?.fullResponse || ((autoModelEvent && autoModelEvent.notice) || '') + (imageStripped ? `\u26A0\uFE0F *${require('./plural').plural(images.length, 'image')} removed — model \`${model}\` does not support vision. Use a Claude, GPT, or Gemini model for image analysis.*\n\n` : '');
  let textAfterTool = false;   // the next text after a tool call starts a new paragraph (paragraphAfterTool)
  const voiceMood = createVoiceMood({ enabled: !ephemeral && !tigerTeam && options.voice === true && (options.faceMood === true || options.moodStrip === true), res, model, signal, turnId: options.voice === true ? ((turnRegistry.get(agentName) || {}).turnId || null) : null });   // face view: the leading mood tag
  let gwReasoningSent = false; // reasoning was shown earlier in this turn: a later model call's reasoning starts a new paragraph
  let turns = 0;
  let gwStopped = null;   // the step-limit guard (or the setting at 0) stopped the tool loop: the count, saved with the reply (autoContinueStopped)
  let bridgeTurnOutcome = 'incomplete';
  let lengthContinuations = 0;

  // Working messages for this request's tool loop — starts with history,
  // but tool_call/tool_result messages only live here (not persisted to history)
  // Trim first, then annotate with age labels + current_request boundary
  // Message count cap first (never breaks tool pairs), then the token budget for the model's window: the
  // newest turns that fit, and nothing from before the agent's last compression (the brief covers that).
  // A compression turn carries only the slice the hub sent.
  const countTrimmed = trimConversation(compressionTurn ? history.slice(-1) : history, agentConfig.maxContextMessages);
  // Tool definitions ride in the same prompt (JSON schemas): count them, or a 40-tool agent under-budgets by ~9K tokens.
  const systemTokens = contextBudget.estimateTokens(systemPrompt) + contextBudget.estimateTokens(JSON.stringify(openaiTools || []));
  const recentBudget = ctxPlan ? Math.max(1000, Math.min(ctxPlan.recentTokens, ctxPlan.window - ctxPlan.replyTokens - systemTokens - 2000)) : 1e9;
  const fitted = contextBudget.fitMessages(countTrimmed, recentBudget, { sinceTs: compressionTurn ? null : compaction.compactedAt(agentName) });
  const trimmed = compressionTurn || recoveryCall ? fitted.messages : stableTrim(fitted.messages, history.length);
  gatewayPromptTokens = systemTokens + fitted.tokens;
  if (slimTurn) { try { const was = systemTokens + Math.ceil((slimSaved + Math.max(0, slimToolsBefore - JSON.stringify(openaiTools || []).length)) / 4); console.log(`[prompt-slim] ${agentName} system ~${systemTokens.toLocaleString()} tokens (was ~${was.toLocaleString()})`); } catch {} }
  if (ctxPlan) console.log(`[budget] ${agentName}: window ${ctxPlan.window.toLocaleString()} (${ctxWindowSource}); system ~${systemTokens.toLocaleString()}, recent ${trimmed.length} msgs ~${fitted.tokens.toLocaleString()} tokens${fitted.dropped ? ` (${fitted.dropped} older dropped)` : ''}, reply reserve ${ctxPlan.replyTokens.toLocaleString()}`);
  // The model this turn actually runs on (after the Auto pick), right after the local time tag (lib/model-awareness).
  const maEphemeral = !!ephemeral || String(agentName).startsWith('tw-');
  let gwModelLine = '';
  try { gwModelLine = require('./model-awareness').getModelAwareness().line(agentName, { model, configured: agentModelConfigured, timeZone: timeZoneLib.zoneForAgent(agentName), ephemeral: maEphemeral }); } catch (e) { console.error(`[model-awareness] ${agentName}:`, e.message); }
  let requestMessages = recoveryCall?.messages || annotateForContext(trimmed, { hubContext: hubContextOut.text || '', timeZone: timeZoneLib.zoneForAgent(agentName), modelLine: gwModelLine }).map(m => ({ ...m }));
  // A recovery call resends the saved messages: the current request (the last user message with the <current_request>
  // wrapper, or a pictures-only one whose first text part is the hub's prefix: findCurrentRequest) gets the line for the model
  // this call runs on, on a copy.
  if (recoveryCall && gwModelLine && Array.isArray(requestMessages)) {
    const ci = require('./model-awareness').findCurrentRequest(requestMessages);
    if (ci >= 0) {
      const content = require('./model-awareness').replaceLine(requestMessages[ci].content, gwModelLine);
      if (content !== requestMessages[ci].content) { requestMessages = requestMessages.slice(); requestMessages[ci] = { ...requestMessages[ci], content }; }
    }
  }
  // Where this turn begins in requestMessages (its current request, else the last user message): lib/turn-budget never touches it or what follows.
  let turnStart = 0;
  try { turnStart = require('./model-awareness').findCurrentRequest(requestMessages); } catch {}
  if (!(turnStart >= 0)) { turnStart = 0; for (let i = requestMessages.length - 1; i >= 0; i--) if (requestMessages[i].role === 'user') { turnStart = i; break; } }
  const tbMargin0 = 0.06;   // the starting margin, put back after a successful recovery (the ratio stays: it is calibrated)
  let tbStreamRetries = 0;   // size errors that arrived inside an open stream, in a row (a clean call resets it)
  let tbRatio = 4, tbMargin = tbMargin0;   // chars per token (calibrated from the provider's prompt count) and the safety margin (widened after an overflow)
  if (!maEphemeral && !recoveryCall) { try { require('./model-awareness').getModelAwareness().record(agentName, model); } catch {} }
  if (recoveryCall?.partialText) {
    requestMessages.push({ role: 'assistant', content: recoveryCall.partialText });
    requestMessages.push({ role: 'user', content: 'Your last generation was interrupted before any new tools executed.  Continue from the saved text.  Do not repeat completed tool operations.' });
    recoveryCall.partialText = '';
  }
  const saveTurn = () => {
    if (!recoveryCall) return;
    recoveryCall.messages = requestMessages;
    recoveryCall.fullResponse = fullResponse;
    recoveryCall.categories = [...loadedCategories];
    recoveryCall.model = model;
    recoveryCall.systemPrompt = systemPrompt;
    recoveryCall.toolDefinitions = openaiTools;
    checkpointTeam(tigerTeamId);
  };
  if (recoveryCall?.categories) {
    recoveryCall.categories.forEach(c => loadedCategories.add(c));
    if (lazyLoadingEnabled) openaiTools = slimNow(filterToolsByCategories(allOpenaiTools, loadedCategories));
  }
  const retryBudget = { used: 0, max: 3, maxWaitMs: 90000, waitedMs: 0 };
  let lengthRescues = 0;   // how many same-model retries this turn took after a call that thought to the limit: 1 = low effort, 2 = thinking off (see the LENGTH GUARD)
  let turnNoThinking = false, turnEffortBeforeRescue = null;   // thinking off for the second rescue's call only; the effort to go back to
  let emptyStreams = 0;   // model calls that returned nothing at all (see the EMPTY STREAM guard in the loop)
  // In-turn auto-recovery (lib/turn-recover): read once per turn. Not for the compression turn itself, nor a Tiger Team's journaled calls.
  const autoRecover = !compressionTurn && options.compactionTurn !== true && !recoveryCall && (() => { try { return require('./settings').getSetting('autoRecover', true) !== false; } catch { return true; } })();
  const recovery = turnRecover.createRecovery();
  let recoveredCount = 0, recoveryStopped = false, recoveryLowered = false;   // recoveryLowered: a recovery (not a rescue) lowered the effort; it goes back once a call produces output
  const onModelRetry = async info => {
    const team = activeTigerTeams.get(tigerTeamId);
    if (team) { team.status = 'retrying'; team.lastRetry = info; }
    saveTurn();
    sendSSE(res, makeChunk('', model, { type: 'tt_retry', agent: agentName, ...info }));
  };

  // Send context size info to frontend
  if (recoveryCall) systemPrompt += '\nThis Tiger Team has a durable evidence archive.  Use read_tiger_team_archive to retrieve exact prior prompts, tool inputs/results, and raw artifacts.  Page until next_offset is null.  Do not repeat completed work when archived evidence is sufficient.\n';
  const contextJson = JSON.stringify({ system: systemPrompt, messages: requestMessages, tools: openaiTools });
  const contextBytes = Buffer.byteLength(contextJson, 'utf8');
  sendSSE(res, { context_size: contextBytes, tool_count: openaiTools.length, message_count: requestMessages.length });

  // DIAGNOSTIC: log state entering tool loop (debugging hang - 2026-09-02)
  console.log(`[chat] ${agentName}: entering tool loop (signal.aborted=${signal?.aborted}, res.destroyed=${res.destroyed}, contextBytes=${contextBytes})`);

  // A ROUND is one coordinator message that dispatches work (at least one consult_agent call); every dispatch of
  // that message shares the round number.  The ONE admission used by the main loop and by the Resume repair below:
  // returns the refusal sentence when the round limit is reached, else counts the round (once per call id) and returns null.
  // maxRounds 0 = Until Complete: never refuses.  team.bonusRounds is the challenger's promised extra round(s).
  const isConsultCall = (tc) => /(^|__)consult_agent$/.test(tc.function.name);
  const admitRound = (toolCalls) => {
    if (!(tigerTeam && tigerTeamId)) return null;
    const consults = (toolCalls || []).filter(isConsultCall);
    if (!consults.length) return null;
    const team = activeTigerTeams.get(tigerTeamId);
    if (!team || agentName !== team.coordinator || team.mode === 'roundtable') return null;
    // A message whose dispatches were already counted (a Resume replaying it) is not a new round.
    const ids = consults.map(tc => tc.id).filter(Boolean);
    const counted = (team.roundCallIds ||= []);
    if (ids.length && ids.every(id => counted.includes(id))) return null;
    const max = Number(team.maxRounds);
    const limit = max + (team.bonusRounds || 0);
    if (max > 0 && (team.round || 0) + 1 > limit) return `Round limit reached (${limit} of ${limit}). Finish with what you have: write your final answer now.`;
    team.round = (team.round || 0) + 1; team.curRound = team.round;
    counted.push(...ids); if (counted.length > 500) counted.splice(0, counted.length - 500);
    saveTurn();
    return null;
  };

  try {
    // Repair unfinished tool batches using durable results.  Unknown operations
    // get an explicit UNKNOWN result instead of being silently replayed.
    if (recoveryCall) {
      ttRecovery.requireReconciled(activeTigerTeams.get(tigerTeamId));
      for (const msg of [...requestMessages]) {
        let repairRefusal;   // undefined until the message's unanswered consult calls were admitted (once per message)
        for (const tc of msg.tool_calls || []) {
          if (requestMessages.some(m => m.role === 'tool' && m.tool_call_id === tc.id)) continue;
          if (signal?.aborted) throw ttRecovery.abortError();
          const saved = recoveryCall.tools[tc.id];
          let result = saved?.result;
          if (result === undefined && isConsultCall(tc)) {
            if (repairRefusal === undefined) repairRefusal = admitRound(msg.tool_calls);
            if (repairRefusal) result = repairRefusal;
          }
          if (result === undefined && tc.function.name === 'consult_agent') {
            result = await handlers.get('consult_agent')(JSON.parse(tc.function.arguments), { recoveryKey: recoveryCall.key + ':' + tc.id });
          }
          if (result === undefined) {
            recoveryCall.tools[tc.id] = { ...saved, name: tc.function.name, status: 'unknown' };
            saveTurn();
            ttRecovery.requireReconciled(activeTigerTeams.get(tigerTeamId));
            throw new Error('Tool result unavailable');
          }
          recoveryCall.tools[tc.id] = { ...saved, name: tc.function.name, status: 'completed', result };
          requestMessages.push({ role: 'tool', tool_call_id: tc.id, content: result });
          saveTurn();
        }
      }
    }
    // Automatic continuation at the step limit (as streamViaSdkReply for the Claude client): the tool loop keeps its whole
    // context, so carrying on is going on with a fresh count of MAX_TOOL_TURNS, after the quiet line; at most
    // autoContinueLimit times in a row, then the guard's words below.
    const gwMax = autoContinueLib.limit();
    let gwLegs = 0;
    const gatewayContinue = () => {
      if (gwMax <= 0 || gwLegs >= gwMax || (signal && signal.aborted) || res.writableEnded) return false;
      gwLegs += 1; turns = 0;
      const line = autoContinueLine(gwLegs * MAX_TOOL_TURNS);
      fullResponse += (fullResponse ? '\n\n' : '') + line;
      sendSSE(res, makeChunk(`\n\n${line}`, model));
      const o = options.origin || {};
      console.log(`[auto-continue] ${agentName}: continuation ${gwLegs}/${gwMax} (gateway, origin ${o.kind || 'user'}${o.handOff ? ` hand-off ${o.handOff}` : ''}), ${gwLegs * MAX_TOOL_TURNS} steps so far`);
      return true;
    };
    let gwExhausted = false;   // the loop ran out of steps (not: the reply ended by itself, even on exactly the last step)
    gwLoop: while (true) {
      if (!(turns < MAX_TOOL_TURNS || gatewayContinue())) { gwExhausted = true; break; }
      // Check if the stream was aborted (user stop, client disconnect, Tiger Team stop)
      if (signal && signal.aborted) {
        console.log(`[chat] ${agentName}: Aborted - stopping tool loop (turn=${turns}, res.destroyed=${res.destroyed})`);
        break;
      }
      if (res.writableEnded) {
        console.log(`[chat] ${agentName}: res ended - stopping tool loop (turn=${turns})`);
        break;
      }

      if (recoveryCall) {
        const team = activeTigerTeams.get(tigerTeamId);
        if (team.coordinator === agentName && team.pendingMessages?.length) {
          const pending = team.pendingMessages.splice(0);
          requestMessages.push(...pending.map(content => ({ role: 'user', content })));
          saveTurn();
          for (const content of pending) sendSSE(res, makeChunk('', model, { type: 'interjection_received', agent: agentName, role: 'coordinator', message: content, ts: new Date().toISOString() }));
          console.log(`[tiger-team] ${agentName} picked up ${pending.length} war-room message(s) before turn ${turns + 1}`);
        }
      }
      turns++;

      // ── Check for operator interjections ──
      // If the user dropped new info via the Interject button, inject it as a
      // user message so the model sees it on this turn.  This also "unsticks"
      // agents that are jammed because the new context gives the model fresh
      // input to reason about.
      const interjections = drainInterjections(agentName);
      if (interjections.length > 0) {
        for (const ij of interjections) {
          const ijPics = Array.isArray(ij.images) ? ij.images : [];
          let ijText = `[${ijLabel(ij)}]: ${ij.message}`;
          if (ijPics.length && supportsImages(model)) {
            // Pictures first, then the words (the same shape as a normal message's content).
            requestMessages.push({ role: 'user', content: [...gatewayImageParts(ijPics), { type: 'text', text: ijText }] });
          } else {
            if (ijPics.length) {
              // A model without vision: say so in the text it reads, and tell the page with the same notice a normal message gets.
              ijText += `\n(The operator attached ${ijPics.length} picture${ijPics.length === 1 ? '' : 's'} that this model cannot see.)`;
              sendSSE(res, { choices: [{ delta: { content: `${String.fromCodePoint(0x26A0, 0xFE0F)} *${require('./plural').plural(ijPics.length, 'image')} removed — model \`${model}\` does not support vision. Use a Claude, GPT, or Gemini model for image analysis.*\n\n` } }] });   // the same words as the notice a normal message gets
            }
            requestMessages.push({ role: 'user', content: ijText });
          }
          // (The conversation log already holds it: queueInterjection wrote the line when it was sent.)
          // Notify UI
          sendSSE(res, makeChunk('', model, { type: 'interjection_received', agent: agentName, message: ij.message, ts: ij.ts, priority: ij.priority || null }));
          console.log(`[interject] Injected into ${agentName} tool loop (turn ${turns}${ij.priority ? ', ' + ij.priority : ''}): ${ij.netTurnId ? '(' + String(ij.message || '').length + ' characters from a link)' : '"' + ij.message.slice(0, 80) + '"'}`);
        }
      }

      let maxTokens = (agentConfig && agentConfig.maxOutputTokens) || global.__maxCompletionTokens || 32000;
      // Claude 5 models think by default, and thinking counts against max_tokens (claude-fable-5-1 at effort max spent
      // all 6,000 of a test's tokens thinking and wrote nothing). Unless the agent sets its own Max tokens, or the hub's
      // Max tokens was lowered below its 32,000 default, a turn above low/medium effort gets at least 64K; tokens are
      // billed only as used. ('default' effort counts: the API's own default for these models is high.)
      const hubMaxLowered = Number(global.__maxCompletionTokens) > 0 && Number(global.__maxCompletionTokens) < 32000;
      if (/^anthropic\/claude-(?:fable|opus|sonnet|haiku)-5/i.test(model) && !['low', 'medium'].includes(turnEffort) && !(agentConfig && agentConfig.maxOutputTokens) && !hubMaxLowered) maxTokens = Math.max(maxTokens, 64000);
      // Clamp to the output limit: the per-model table (Bedrock rejects over-limit requests); a local model whose agent set its own Max output tokens may go up to the room its window leaves.
      // The prompt is measured from what this call sends (system prompt, tool definitions, messages): tools loaded mid-turn and tool results count.
      const outCap = effectiveOutputTokens({ model, maxTokens, explicit: agentConfig && agentConfig.maxOutputTokens, window: ctxPlan && ctxPlan.window, promptTokens: () => contextBudget.estimateTokens(systemPrompt) + contextBudget.estimateTokens(JSON.stringify(openaiTools || [])) + contextBudget.estimateTokens(JSON.stringify(requestMessages)) });
      maxTokens = outCap.maxTokens;
      // Fit this call into the window (lib/turn-budget): only what is sent shrinks; the saved transcript stays whole. A local model's reply is always clamped to the room left.
      const tbLocal = /^(local|lmstudio|ollama|omlx|ninfer)$/.test(String(model).split('/')[0]);   // lib/length-stop LOCAL_PROVIDERS
      const tbSysNow = () => Math.ceil((String(systemPrompt || '').length + JSON.stringify(openaiTools || []).length) / tbRatio);   // the system prompt and tools at the calibrated ratio (most of a local agent's prompt)
      const tbReserveNow = () => tbLocal ? (agentConfig && agentConfig.maxOutputTokens ? maxTokens : Math.min(maxTokens, Math.max(1024, Math.floor(ctxPlan.window / 4)))) : Math.min(maxTokens, 16000);
      const tbFit = () => {
        const tbSys = tbSysNow();
        const tbReserve = tbLocal ? (agentConfig && agentConfig.maxOutputTokens ? maxTokens : Math.min(maxTokens, Math.max(1024, Math.floor(ctxPlan.window / 4)))) : Math.min(maxTokens, 16000);   // a local agent that set its own Max output tokens holds that back; otherwise a quarter of the window, so the default 32K cap never pushes the history out of a 32K window   // a hosted model keeps its own allowance; only 16K of it is held back for the fit
        const f = turnBudget.fitTurn({ messages: requestMessages, turnStart, systemTokens: tbSys, window: ctxPlan.window, reserve: tbReserve, minReserve: tbLocal ? 256 : 1024, charsPerToken: tbRatio, margin: tbLocal ? turnBudget.localMargin(ctxPlan.window, tbMargin) : tbMargin });
        const c = f.changes;
        if (tbLocal) maxTokens = f.reserve;   // a local engine refuses prompt + max_tokens over its window: always send the fitted allowance
        if (c.trimmedResults || c.droppedHistory || c.shrunkResults || c.reserveLowered || c.lastResultCut) {
          requestMessages = f.messages; maxTokens = (tbLocal || c.reserveLowered) ? f.reserve : maxTokens; turnStart = Math.max(0, turnStart - c.droppedHistory);
        }
        // A hosted model's fit held back only min(maxTokens, 16000) but the call asks for all of maxTokens: never ask for more than the window leaves (never raised).
        if (!tbLocal && f.fits) { const promptEst = f.estimate - f.reserve; if (promptEst + maxTokens > ctxPlan.window) maxTokens = Math.min(maxTokens, Math.max(1024, ctxPlan.window - promptEst)); }
        if (c.trimmedResults || c.droppedHistory || c.shrunkResults || c.reserveLowered || c.lastResultCut || !f.fits) {
          console.log(`[turn-budget] ${agentName} step ${turns}: trimmed ${c.trimmedResults + c.shrunkResults + c.lastResultCut} results, dropped ${c.droppedHistory} history, reserve ${f.reserve}, est ${f.estimate}/${ctxPlan.window}${f.fits ? '' : ' (still over)'}`);
        }
        if (!f.fits && tbLocal) {
          // A local engine's window is exact, so sending would only earn its refusal (hosted models keep the refusal-retry path): end the turn through the overflow exit without calling the model.
          const own = (() => { try { const m = requestMessages[turnStart]; return !!m && tbSys + Math.ceil(JSON.stringify(m.content || '').length / tbRatio) >= Math.floor(ctxPlan.window * (1 - tbMargin)); } catch { return false; } })();
          const err = new Error('The request does not fit the model\'s context window'); err.tbOverflow = true; err.tbOwnMessage = own; throw err;
        }
      };
      // In-turn auto-recovery (lib/turn-recover): the same model goes on from a digest of this reply. Returns 'continue' (the loop goes
      // round again on the cleared messages), 'stop' (the turn ends with the plain stop message, no error), or null (not recoverable: the caller throws as before).
      // The user-role texts the loop itself pushes after the request (everything else is the person's): the interrupted-generation note,
      // the length-continuation notes, and the tool-image messages. The nudges are passed by exact text.
      const tbIsHubText = (t) => /^(Your last generation was interrupted before any new tools executed\.|Your previous response was cut off mid-generation|\u26a0\ufe0f? ?(CRITICAL|WARNING): Your response was cut off|Images from .+: |\(\d+ image\(s\) from .+ could not be shown: model )/.test(t);
      const tbRecover = (kind) => {
        if (!autoRecover) return null;
        const r = recovery.onFailure(kind);
        const provider = String(model).split('/')[0];
        let why = '';
        if (r.action === 'recover') {
          const budget = Math.floor(ctxPlan.window * (1 - tbMargin)) - tbSysNow() - tbReserveNow();
          const d = turnRecover.buildDigest({ messages: requestMessages, turnStart, visibleText: fullResponse, charsPerToken: tbRatio, budgetTokens: budget, nudges: [turnRecover.RESUME_NUDGE, lengthStop.RESCUE_NUDGE, lengthStop.RESCUE_NUDGE_2], isHubText: tbIsHubText });
          if (d.messages) {
            requestMessages = d.messages; turnStart = 0; tbMargin = tbMargin0;
            lengthRescues = 0; turnNoThinking = r.adapt === 'nothink';
            if (r.adapt === 'low' || r.adapt === 'nothink') { if (turnEffortBeforeRescue === null) turnEffortBeforeRescue = turnEffort; turnEffort = 'low'; recoveryLowered = true; }
            recoveredCount++;
            console.log(`[turn-recover] ${agentName} step ${turns}: ${kind}; recovery ${r.count} (in a row ${r.inRow}), adapt ${r.adapt}, digest level ${d.level}, est ${d.tokens}/${ctxPlan.window}`);
            sendSSE(res, makeChunk('', model, { type: 'notice', message: 'The model ran out of room; its working memory was cleared and it carries on from a summary of this reply.' }));
            return 'continue';
          }
          why = 'the digest does not fit';
        } else why = `${r.inRow > 3 ? 'no progress in a row' : 'too many recoveries'} (${r.inRow} in a row, ${r.count} in all)`;
        const sum = recovery.summary();
        const text = turnRecover.stopMessage({ total: recoveredCount, kinds: sum.kinds, steps: sum.steps, lastTool: sum.lastTool, local: lengthStop.LOCAL_PROVIDERS.includes(provider) });
        console.log(`[turn-recover] ${agentName} step ${turns}: ${kind}; stopped: ${why}`);
        sendSSE(res, makeChunk(`\n\n${text}`, model));
        fullResponse += (fullResponse ? '\n\n' : '') + text;
        recoveryStopped = true;
        // The turn did not finish its work: it is a FAILED turn to every caller that cares (the ledger, model health, a consulting
        // agent's turn_error reader, a hand-off / worker / job result, no session note), exactly as when this ended by a thrown
        // error. The person sees only the stop message above; `shown: true` marks the event as already in the reply.
        { const stopErr = new Error(text); stopErr.recoveryStop = true;
          terminalError = stopErr;
          try { turnErrorInfo = errorHelp.explain(stopErr, { model }); } catch { turnErrorInfo = null; }
          try { const cls = providerPacing.classify(stopErr); sendSSE(res, makeChunk('', model, { type: 'turn_error', kind: cls.kind === 'ok' ? 'error' : cls.kind, transient: cls.transient, retryAfterMs: cls.retryAfterMs, message: text.slice(0, 300), help: '', shown: true })); } catch {} }
        try { compaction.request(agentName, 'agent'); } catch (ce) { console.error(`[turn-recover] ${agentName}: compaction request failed:`, ce.message); }
        return 'stop';
      };
      const tbFitSafe = () => {
        try { tbFit(); return null; } catch (fe) {
          if (fe && fe.tbOverflow && !fe.tbOwnMessage) { const a = tbRecover('overflow'); if (a) return a; }
          throw fe;
        }
      };
      { const a = tbFitSafe(); if (a === 'continue') continue gwLoop; if (a === 'stop') break gwLoop; }
      console.log(`[chat] ${agentName}: calling gateway (turn=${turns}, model=${model}, max_tokens=${maxTokens}${outCap.source === 'local-window' ? ` (local model: the agent's ${agentConfig.maxOutputTokens} up to the room left in its ${ctxPlan.window}-token window)` : ''}, tools=${openaiTools.length}, signal.aborted=${signal?.aborted})`);
      saveTurn();
      if (recoveryCall) ttStore.append(tigerTeamId, activeTigerTeams.get(tigerTeamId), {
        type: 'model_request', callKey: recoveryCall.key, model, turn: turns,
        request: ttStore.artifact(tigerTeamId, { system: systemPrompt, messages: requestMessages, tools: openaiTools, maxTokens }),
      });
      const getResponse = () => chatCompletionStream(
        requestMessages,
        { model, system: systemPrompt, tools: openaiTools, signal, max_tokens: maxTokens, noRetries: !!recoveryCall, agent: agentName, effort: turnEffort, noThinking: turnNoThinking, tier: tierNow, turnStartedAt: ledgerStartedAt, reasoningPanel: !tigerTeam },   // the reasoning panel: each route asks its provider for visible reasoning (lib/gateway-reasoning)
      );
      // The prompt's size in characters, for calibrating chars per token from the provider's own count.
      let tbPromptChars = 0;
      try { tbPromptChars = String(systemPrompt || '').length + JSON.stringify(openaiTools || []).length + JSON.stringify(requestMessages).length; } catch {}
      let gatewayResponse; let tbRetries = 0;
      for (;;) {
        try {
          gatewayResponse = recoveryCall
            ? await ttRecovery.retry(getResponse, { budget: retryBudget, signal, onRetry: onModelRetry })
            : await getResponse();
          break;
        } catch (err) {
          if (signal?.aborted || !turnBudget.isContextOverflow(err)) throw err;
          if (tbRetries >= 2) {
            err.tbOverflow = true;
            const a = tbRecover('refused'); if (a === 'continue') continue gwLoop; if (a === 'stop') break gwLoop;
            throw err;
          }
          tbRetries++; tbRatio *= 0.8; tbMargin += 0.06;   // the engine says it does not fit: shrink harder and send the same step again
          console.log(`[turn-budget] ${agentName} step ${turns}: the model refused the size (${String(err.message || err).slice(0, 120)}); retry ${tbRetries}/2 with a tighter fit`);
          { const a = tbFitSafe(); if (a === 'continue') continue gwLoop; if (a === 'stop') break gwLoop; }
          try { tbPromptChars = String(systemPrompt || '').length + JSON.stringify(openaiTools || []).length + JSON.stringify(requestMessages).length; } catch {}
        }
      }
      if (recoveryCall) activeTigerTeams.get(tigerTeamId).status = 'running';
      console.log(`[chat] ${agentName}: gateway responded (turn=${turns})`);
      // Gateway responded — connection alive

      // Parse streaming response
      let assistantText = '';
      let callReasoned = false;      // this model call has sent reasoning
      let callRawText = false;       // this model call received raw reply text (even if the face-view tag filter then emptied it)
      const toolCallMap = new Map(); // index → { id, name, arguments }
      let lastFinishReason = null;
      const streamState = {};        // filled in by parseSSEStream when it supports an out-state arg
      let streamInterrupted = false; // transient mid-stream failure on a journaled call
      let callUsage = null;          // provider-reported tokens for this model call
      let callTimings = null;        // llama.cpp's own count on its last chunk ({ prompt_n, cache_n, predicted_n, ... }) when it sends no usage
      let callReasoningText = '';    // all reasoning this call streamed (even where the panel is skipped), for the hub's own count
      let streamError = null;        // a provider error inside the open stream (reported after this call's usage is booked)
      let callTierReported = null;   // the service_tier the provider says it used (the ledger prices by it)
      // The request went out without its tier because the provider refused it: say so once, before the reply, and stop asking for it this turn.
      const callTierSent = gatewayResponse.__hubTierFallback ? 'standard' : (tierLib.forModel(model, tierNow) ? tierNow : 'standard');
      if (gatewayResponse.__hubTierFallback) {
        tierNow = 'standard';
        if (!tierNoticeSent) {
          tierNoticeSent = true;
          const line = tierLib.fallbackNotice(gatewayResponse.__hubTierFallback) + '\n\n';
          fullResponse += line;
          if (recoveryCall) recoveryCall.fullResponse = fullResponse;
          const tracked = activeResponses.get(agentName);
          if (tracked) tracked.fullResponse = fullResponse;
          sendSSE(res, makeChunk(line, model));
        }
      }

      // The one place reply text enters the reply, after the face view's tag filter (so no valid leading tag is ever shown, saved or fed back).
      const emitText = (text) => {
        if (!text) return;
        if (textAfterTool) { textAfterTool = false; const sep = paragraphAfterTool(fullResponse); if (sep) { fullResponse += sep; sendSSE(res, makeChunk(sep, model)); } }
        assistantText += text;
        fullResponse += text;
        if (recoveryCall) { recoveryCall.fullResponse = fullResponse; recoveryCall.partialText = assistantText; }
        // Keep activeResponses in sync so flushActiveResponses() on shutdown saves the real data
        const tracked = activeResponses.get(agentName);
        if (tracked) tracked.fullResponse = fullResponse;
        sendSSE(res, makeChunk(text, model));
      };

      try {
      for await (const chunk of parseSSEStream(gatewayResponse, streamState)) {
        if (res.writableEnded) break;
        // Commit the original chunk before any visible text, reasoning or tool delta (durable before display: a crash or a
        // full disk never leaves text on a page that the journal does not hold). Display frames buffered since ride along in
        // the same write + fsync (CheckpointStore.append).
        if (recoveryCall) ttStore.append(tigerTeamId, activeTigerTeams.get(tigerTeamId), {
          type: 'model_chunk', callKey: recoveryCall.key, turn: turns, chunk,
        });

        if (recoveryCall && chunk.error) {
          throw new Error('Gateway streaming error: ' + (chunk.error.message || JSON.stringify(chunk.error)));
        }
        // A provider error inside an open stream (Anthropic's `error` event, an error chunk from an OpenAI-style server):
        // end the call with the provider's own words, so the owner sees "overloaded" and not "the model returned nothing".
        if (chunk.error) { streamError = chunk.error; break; }

        // ── Out-of-band backend status (liveness events) ──
        // No `choices`, so it is not model output.
        if (chunk.hub_event) {
          const ev = chunk.hub_event;
          if (ev.type === 'notice' && ev.message) {
            sendSSE(res, makeChunk('', model, { type: 'notice', message: ev.message }));
          }
          continue;
        }
        carriedReceived = carriedSettle.received = true;   // the provider's stream produced a model chunk: the prompt (with any carried items) reached the model
        // Token usage: most providers send it once on a final chunk with no choices; Gemini repeats a running
        // total on every chunk. Keep the latest figure for this call and add it to the turn once the stream ends.
        if (chunk.usage && typeof chunk.usage === 'object') callUsage = chunk.usage;
        if (chunk.timings && typeof chunk.timings === 'object' && Number.isFinite(chunk.timings.prompt_n) && Number.isFinite(chunk.timings.predicted_n)) callTimings = chunk.timings;
        if (typeof chunk.service_tier === 'string' && chunk.service_tier) callTierReported = chunk.service_tier;   // top level of the chunk (Chat Completions, Gemini, OpenRouter, the Responses wrapper)
        // Activity detected — streaming chunk received
        const choice = chunk.choices?.[0];
        if (!choice) continue;

        if (choice.finish_reason) lastFinishReason = choice.finish_reason;

        // Reasoning (the panel above the reply): OpenRouter's `reasoning`, llama.cpp/DeepSeek's `reasoning_content`,
        // and Claude's thinking (the Anthropic adapter passes it as `reasoning`). Not for Tiger Team members: their page
        // has no panel, and the team's journal keeps every frame.
        if (choice.delta) { const rt = typeof choice.delta.reasoning === 'string' ? choice.delta.reasoning : typeof choice.delta.reasoning_content === 'string' ? choice.delta.reasoning_content : ''; if (rt) callReasoningText += rt; }
        const rsn = !tigerTeam && choice.delta && (typeof choice.delta.reasoning === 'string' ? choice.delta.reasoning : typeof choice.delta.reasoning_content === 'string' ? choice.delta.reasoning_content : '');
        if (rsn) {
          if (!callReasoned && gwReasoningSent) sendReasoning(res, model, '\n\n');
          callReasoned = gwReasoningSent = true;
          sendReasoning(res, model, rsn);
        }

        // Text delta
        if (choice.delta?.content) { callRawText = true; emitText(voiceMood.push(choice.delta.content)); }

        // Tool call deltas
        if (choice.delta?.tool_calls) {
          // Gemini sends parallel calls with no `index`; see lib/tool-call-deltas.js.
          for (const tc of choice.delta.tool_calls) accumulateToolCallDelta(toolCallMap, tc);
        }
      }

      } catch (e) {
        if (!recoveryCall || ttRecovery.classify(e) !== 'transient' || signal?.aborted) throw e;
        // Nothing in this partial generation has executed yet.
        lastFinishReason = null; streamState.sawDone = false;
        streamInterrupted = true;
      } finally {
        emitText(voiceMood.flush());   // text the tag filter still holds (a lone "[" or an unclosed word): nothing is lost at the end, on an error or a stop
      }
      // No usage from the provider: take the local server's own timings, or (net turn on a local model, clean end) the hub's count.
      if (!callUsage) callUsage = callUsageFallback({
        usage: callUsage, timings: callTimings, isNet: isNetTurn, provider: String(model).split('/')[0].toLowerCase(),
        cleanEnd: (streamState.sawDone === true || !!lastFinishReason) && !streamError && !streamInterrupted && !streamState.stalled && !signal?.aborted,
        produced: !!(assistantText || callRawText || toolCallMap.size > 0 || lastFinishReason),
        sent: { system: systemPrompt, messages: requestMessages, tools: openaiTools },
        got: { text: assistantText, reasoning: callReasoningText, toolCalls: [...toolCallMap.values()] },
        estimateTokens: contextBudget.estimateTokens,
      });
      // The usage says the model reasoned but no reasoning text came (this call or earlier in the turn): one event with the token
      // count, so the pages say so where the panel would be (the turn view and the saved reply keep it as reasoningHidden).
      if (!tigerTeam && callUsage && !callReasoningText && !gwReasoningSent) {
        const hiddenN = reasoningHiddenTokens(callUsage);
        if (hiddenN > 0) sendSSE(res, makeChunk('', model, { type: 'reasoning_hidden', tokens: hiddenN }));
      }
      // R24: a call's usage counts as complete for a net turn only with a real input count and an output count (or a total)
      // (a call that reports no usage at all marks it too; costCalls counts the calls that reported a cost)
      if (callUsage) {
        const nm = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
        if (!nm(callUsage.prompt_tokens) || !(nm(callUsage.completion_tokens) || nm(callUsage.total_tokens))) turnUsage.unreported = true;
        if (callUsage.cost != null && Number.isFinite(Number(callUsage.cost))) turnUsage.costCalls = (turnUsage.costCalls || 0) + 1;
      } else turnUsage.unreported = true;
      if (!callUsage && callTimings) tbRatio = turnBudget.calibrate(tbRatio, { timings: callTimings, promptChars: tbPromptChars });   // no usage (e.g. an unclean end): the engine's own count still calibrates
      if (callUsage) {
        const inT = Number(callUsage.prompt_tokens) || 0;
        tbRatio = turnBudget.calibrate(tbRatio, { promptTokensReported: inT, promptChars: tbPromptChars, timings: callTimings });
        let outT = Number(callUsage.completion_tokens) || 0;
        // Gemini leaves thinking tokens out of completion_tokens but bills them: total - prompt counts them.
        if (Number(callUsage.total_tokens) > inT + outT) outT = Number(callUsage.total_tokens) - inT;
        turnUsage.input += inT; turnUsage.output += outT; turnUsage.seen = true; turnUsage.calls++;
        // Cached part of the input (included in prompt_tokens): Anthropic reports reads and writes, OpenAI and
        // Gemini report reads as prompt_tokens_details.cached_tokens.
        turnUsage.cacheRead += Number(callUsage.cache_read_input_tokens) || Number(callUsage.prompt_tokens_details?.cached_tokens) || 0;
        turnUsage.cacheWrite += Number(callUsage.cache_creation_input_tokens) || 0;
        // The tier the provider reports decides the price (lib/tier priceFactor); each call is weighed by its own estimate, so a turn that mixed tiers books the right total.
        {
          const bk = tierLib.bookUsage(model, callUsage, callTierReported, callTierSent);
          if (bk.base != null) { turnUsage.base += bk.base; turnUsage.scaled += bk.scaled; }
          turnUsage.lastFactor = bk.factor;
          if (bk.tier) turnUsage.tier = bk.tier;
        }
        // OpenRouter reports what the call cost (usage.cost, USD): the ledger books that instead of a price table.
        if (callUsage.cost != null && Number.isFinite(Number(callUsage.cost))) { turnUsage.cost += Number(callUsage.cost); turnUsage.costSeen = true; }
      }
      if (streamError && !signal?.aborted && turnBudget.isContextOverflow(`${streamError.message || ''} ${streamError.code || ''} ${streamError.type || ''}`)) {
        // A size error from the engine in the open stream (llama.cpp: 500 "Context size has been exceeded." mid-generation): it is a size failure,
        // never the busy/network path. This call's partial generation is discarded (its text leaves the reply's record, its partial tool calls are dropped),
        // then the same handling as the engine's size refusal: a tighter fit twice, then recovery.
        if (assistantText && fullResponse.endsWith(assistantText)) fullResponse = fullResponse.slice(0, fullResponse.length - assistantText.length);
        toolCallMap.clear(); assistantText = '';
        { const tracked = activeResponses.get(agentName); if (tracked) tracked.fullResponse = fullResponse; }
        if (tbStreamRetries >= 2) {
          tbStreamRetries = 0;
          const a = tbRecover('refused'); if (a === 'continue') continue gwLoop; if (a === 'stop') break gwLoop;
          const ovErr = new Error(`Provider ${Number(streamError.code) || 500}: ${JSON.stringify({ error: streamError })}`); ovErr.tbOverflow = true; throw ovErr;
        }
        tbStreamRetries++; tbRatio *= 0.8; tbMargin += 0.06;
        console.log(`[turn-budget] ${agentName} step ${turns}: the model refused the size mid-stream (${String(streamError.message || '').slice(0, 120)}); retry ${tbStreamRetries}/2 with a tighter fit`);
        continue;
      }
      if (!streamError) tbStreamRetries = 0;
      if (streamError) {
        const pe = streamError;
        const status = { overloaded_error: 529, api_error: 500, rate_limit_error: 429, invalid_request_error: 400, authentication_error: 401, permission_error: 403, not_found_error: 404, request_too_large: 413 }[pe.type] || Number(pe.code) || 500;
        const streamErr = new Error(`Provider ${status}: ${JSON.stringify({ error: pe })}`);
        streamErr.status = status;
        throw streamErr;
      }

      // ── EMPTY STREAM: the call returned nothing at all (no text, no tool call, no finish reason, no usage) ──
      // A local engine that is still loading, or a proxy re-reading its config, can answer with a body that is not
      // an event stream; the parser then yields nothing and the turn used to be saved as a blank reply. For a local
      // provider the engine comes up within seconds, so the same request is sent again (2.5 s, then 6 s); anything
      // else, or a third empty answer, is an error the owner sees.
      if (!assistantText && !callRawText && toolCallMap.size === 0 && !lastFinishReason && !callUsage && !streamInterrupted && !res.writableEnded && !signal?.aborted) {   // (raw text this call received that the tag filter emptied is not an empty stream; earlier calls' text does not count)
        const prov = String(model).split('/')[0];
        const localProv = ['local', 'lmstudio', 'ollama', 'omlx', 'ninfer'].includes(prov);
        emptyStreams++;
        if (localProv && emptyStreams <= 2) {
          const waitMs = emptyStreams === 1 ? 2500 : 6000;
          console.warn(`[chat] ${agentName}: empty stream from ${prov} (engine loading or proxy reloading?) — retrying in ${waitMs} ms (${emptyStreams}/2)`);
          sendSSE(res, makeChunk('', model, { type: 'notice', message: `The local engine is not ready yet; retrying in ${Math.round(waitMs / 1000)} s.` }));
          await new Promise(r => setTimeout(r, waitMs));
          continue;
        }
        // The idle watchdog tripped: not one byte, not even a keep-alive, for its whole window.
        if (streamState.stalled) throw new Error(`No data from ${prov} for ${Math.round((streamState.stallMs || 120000) / 1000)} s, not even a keep-alive, so your Maestro closed the connection.`);
        throw new Error(`The model returned nothing (empty stream from ${prov}${localProv ? '; the local engine may still be loading, try again in a few seconds' : ''}).`);
      }

      // ── INTERRUPTED-STREAM RESUME (journaled Tiger Team calls only) ──
      // A transient transport error killed the model stream mid-generation.
      // Preserve the partial text so the model can continue instead of restarting.
      // Partial tool calls are DISCARDED - their JSON arguments may be cut off
      // mid-object and executing them is unsafe.  The wait/limit comes from the
      // single per-call retry budget; when it is exhausted the error propagates
      // to the orchestrator and the team is left resumable.
      if (streamInterrupted) {
        if (assistantText) {
          requestMessages.push({ role: 'assistant', content: assistantText });
          requestMessages.push({
            role: 'user',
            content: 'Your previous response was cut off mid-generation because the network ' +
              'connection dropped - this was NOT your doing and your work so far is preserved above.  ' +
              'Continue from exactly where you left off.  Do not repeat what you already wrote, ' +
              'and do not start over.  Re-issue any tool call that did not complete.',
          });
        } else {
          requestMessages.push({
            role: 'user',
            content: 'The connection dropped before you produced any output.  Begin the task now.',
          });
        }
        recoveryCall.partialText = '';
        let first = true;
        await ttRecovery.retry(() => {
          if (first) { first = false; throw new Error('Model stream truncated'); }
        }, { budget: retryBudget, signal, onRetry: onModelRetry });
        continue;
      }

      // A call after the second rescue produced a reply or a tool call: later steps go back to normal thinking.
      // Also after a recovery that lowered the effort: once a call produces text or a tool call, the effort goes back to the original.
      // A successful first rescue keeps low effort for the rest of the turn, as before; thinking-off and a recovery's lowering are undone.
      if ((turnNoThinking || recoveryLowered) && (assistantText || toolCallMap.size > 0)) { turnNoThinking = false; recoveryLowered = false; if (turnEffortBeforeRescue !== null) { turnEffort = turnEffortBeforeRescue; turnEffortBeforeRescue = null; } }

      // ── FINISH_REASON:LENGTH GUARD ──
      // When the model exhausts its output token budget mid-generation, the
      // stream ends with finish_reason=length.  Without this guard, truncated
      // tool-call JSON gets executed (crash) or partial text silently ends the
      // turn (the "agent just stopped" bug).
      if (lastFinishReason === 'length') {
        const allCalls = [...toolCallMap.values()].filter(tc => tc.name);
        // Nothing written and no tool call: the whole allowance went on thinking. "Continue" would start the think
        // again from scratch (the hub does not carry thinking over), at full price each time, so stop and say so.
        if (!assistantText && allCalls.length === 0) {
          // A local model gets two more tries on the SAME model (low effort, then thinking off); a hosted one stops at once.
          if (lengthStop.LOCAL_PROVIDERS.includes(String(model).split('/')[0]) && lengthRescues < 2 && !signal?.aborted) {
            lengthRescues++;
            if (lengthRescues === 1) {
              if (turnEffortBeforeRescue === null) turnEffortBeforeRescue = turnEffort;
              turnEffort = 'low';
              console.warn(`[chat] ${agentName}: ${model} ended on the output limit with no reply and no tool call (turn ${turns}) — one more try at low effort`);
              sendSSE(res, makeChunk('', model, { type: 'notice', message: lengthStop.RESCUE_NOTICE }));
              requestMessages.push({ role: 'user', content: lengthStop.RESCUE_NUDGE });
            } else {
              turnNoThinking = true;
              console.warn(`[chat] ${agentName}: ${model} ran out again (turn ${turns}) — one last try with thinking off, same model`);
              sendSSE(res, makeChunk('', model, { type: 'notice', message: lengthStop.RESCUE_NOTICE_2 }));
              const lastMsg = requestMessages[requestMessages.length - 1];
              if (lastMsg && lastMsg.role === 'user' && lastMsg.content === lengthStop.RESCUE_NUDGE) requestMessages.pop();
              requestMessages.push({ role: 'user', content: lengthStop.RESCUE_NUDGE_2 });
            }
            continue;
          }
          // The engine's own window, when the registry knows it (lib/context-budget took it from lib/local-models: source 'local-models').
          const engineCtx = ctxWindowSource === 'local-models' && ctxPlan && ctxPlan.window > 0 ? ctxPlan.window : null;
          const lengthText = lengthStop.describeLengthStop({ model, maxTokens, usage: callUsage, timings: callTimings, ctx: engineCtx, retried: lengthRescues });
          // Only a local model is recovered here; a hosted one throws at once, as before.
          if (lengthStop.LOCAL_PROVIDERS.includes(String(model).split('/')[0])) { const a = tbRecover(/context window/.test(lengthText) ? 'window' : 'thinking'); if (a === 'continue') continue gwLoop; if (a === 'stop') break gwLoop; }
          throw new Error(lengthText);
        }
        let truncatedCount = 0;
        for (const tc of allCalls) {
          try { JSON.parse(tc.arguments || '{}'); } catch { truncatedCount++; }
        }

        console.warn(`[chat] ${agentName}: finish_reason=length on turn ${turns} — ` +
          `text=${assistantText.length} chars, tools=${allCalls.length} (${truncatedCount} truncated), ` +
          `continuations=${lengthContinuations}/${MAX_LENGTH_CONTINUATIONS}`);

        if (lengthContinuations < MAX_LENGTH_CONTINUATIONS) {
          lengthContinuations++;

          if (assistantText) {
            requestMessages.push({ role: 'assistant', content: assistantText });
          }

          const remainingResumes = MAX_LENGTH_CONTINUATIONS - lengthContinuations;
          let contNote;
          if (remainingResumes <= 1) {
            contNote = `⚠️ CRITICAL: Your response was cut off (output token limit).  This is your LAST automatic resume - after this, your output will be truncated and shown as-is.  ` +
              `You MUST: (1) finish the most important remaining work NOW, (2) if you cannot finish everything, write a summary of what remains so the user can ask you to continue, ` +
              `(3) do NOT repeat anything already written.  Be maximally concise.` +
              (truncatedCount > 0 ? `  ${truncatedCount} tool call(s) had truncated arguments and were discarded - re-issue only the essential ones.` : '');
          } else if (remainingResumes <= 2) {
            contNote = `⚠️ WARNING: Your response was cut off (output token limit).  You have only ${remainingResumes} automatic resume(s) left before your output is truncated permanently.  ` +
              `CHANGE YOUR STRATEGY: (1) break remaining work into smaller sequential chunks, (2) use consult_agent to delegate sub-tasks to worker agents, ` +
              `(3) be much more concise - skip explanations and focus on results, (4) do NOT repeat anything already written.` +
              (truncatedCount > 0 ? `  ${truncatedCount} tool call(s) had truncated arguments and were discarded - re-issue only essential ones.` : '');
          } else {
            contNote = allCalls.length > 0
              ? `Your previous response was cut off mid-generation (output token limit reached).  ${truncatedCount > 0 ? truncatedCount + ' tool call(s) had truncated arguments and were discarded.  ' : ''}` +
                `Continue from where you left off.  Be more concise.  Re-issue any tool calls that were lost, or produce your final written response.  Do not repeat work already done.`
              : `Your previous response was cut off mid-generation (output token limit reached).  Continue from where you left off.  Be concise - do not repeat what you already wrote.`;
          }
          requestMessages.push({ role: 'user', content: contNote });

          sendSSE(res, makeChunk(`\n\n_⚠️ Output limit reached - continuing automatically (${lengthContinuations}/${MAX_LENGTH_CONTINUATIONS})..._\n\n`, model));
          if (recoveryCall) recoveryCall.partialText = '';
          continue;
        }

        if (recoveryCall) throw new Error('Output continuation budget exhausted');
        console.warn(`[chat] ${agentName}: exhausted ${MAX_LENGTH_CONTINUATIONS} length continuations - ending turn with partial output`);
        sendSSE(res, makeChunk(`\n\n_⚠️ Response was truncated ${MAX_LENGTH_CONTINUATIONS} times.  Showing partial output._\n\n`, model));
      }

      // Build assistant message for the tool loop
      const assistantMsg = { role: 'assistant', content: assistantText || null };
      const toolCalls = [...toolCallMap.values()].filter(tc => tc.name);

      if (toolCalls.length > 0) {
        assistantMsg.tool_calls = toolCalls.map(tc => ({
          id: tc.id || `call_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          type: 'function',
          function: { name: tc.name, arguments: tc.arguments },
          ...(tc.extra_content ? { extra_content: tc.extra_content } : {}),
        }));
      }
      requestMessages.push(assistantMsg);
      if (recoveryCall) recoveryCall.partialText = '';
      saveTurn();
      if (assistantText || toolCalls.length) recovery.noteStep({ toolCalls: toolCalls.map(tc => ({ name: tc.name, args: tc.arguments })), text: assistantText });

      // No tool calls → done
      if (toolCalls.length === 0) {
        bridgeTurnOutcome = 'completed';
        if (recoveryCall) { recoveryCall.result = fullResponse; recoveryCall.status = 'completed'; saveTurn(); }
        break;
      }

      // Past the team's round limit the dispatches are refused, not run (admitRound, above, counts the round).
      const roundRefused = admitRound(assistantMsg.tool_calls);

      // Execute tool calls. Concurrency-safe tools (lib/tool-concurrency.js) of one message run together;
      // everything else runs alone, in order. tool_result messages are appended in call order.
      await executeToolCallsBatched(assistantMsg.tool_calls, {
        nameOf: (tc) => tc.function.name,
        isAborted: () => !!signal?.aborted,
        abortError: () => ttRecovery.abortError(),
        // Serial pre-step: tool_start/tool_use events and the confirm_tools prompt. Returns a result only on denial.
        begin: async (tc) => {
          const toolName = tc.function.name;

          // Send tool_start event
          sendSSE(res, makeChunk('', model, { type: 'tool_start', tool: toolName, tool_call_id: tc.id }));

          // Summarize input for UI — show the most relevant parameter
          let inputSummary = '';
          try {
            const parsed = JSON.parse(tc.function.arguments || '{}');
            // Prioritize the most descriptive field for each tool type
            inputSummary = parsed.file_path || parsed.command?.slice(0, 120) || parsed.pattern ||
              parsed.query?.slice(0, 80) || parsed.url?.slice(0, 80) || parsed.message?.slice(0, 80) ||
              parsed.channel_id || parsed.prompt?.slice(0, 80) || parsed.agent ||
              parsed.content?.slice(0, 80) || parsed.old_string?.slice(0, 60) ||
              (parsed.owner && parsed.repo ? `${parsed.owner}/${parsed.repo}` : '') ||
              parsed.documentId || parsed.spreadsheetId || parsed.eventId || '';
            // If still empty, show the first non-trivial arg value
            if (!inputSummary) {
              const vals = Object.values(parsed).filter(v => typeof v === 'string' && v.length > 0);
              if (vals.length > 0) inputSummary = vals[0].slice(0, 100);
            }
          } catch {}

          sendSSE(res, makeChunk('', model, { type: 'tool_use', tool: toolName, input: inputSummary, tool_call_id: tc.id }));

          // Per-agent tool policy (replaces the old all-or-nothing confirm_tools prompt): allow runs,
          // deny returns the refusal as the tool result, ask waits for the owner's card.
          if (roundRefused && isConsultCall(tc)) return roundRefused;
          if (toolName === 'Bash' && handlers.readOnlyBash && handlers.get(toolName) === handlers.readOnlyBash) return;
          {
            let parsedArgs = {};
            try { parsedArgs = JSON.parse(tc.function.arguments || '{}'); } catch {}
            const verdict = await gate.check({ agentName, tool: toolName, input: parsedArgs, cwd: (handlers && handlers.__cwd) || process.cwd(), boxed: !!(handlers && handlers.__boxed), origin: options.origin || null, freshShell: toolName === 'Bash', notify: (ev) => sendSSE(res, makeChunk('', model, ev)) });
            if (!verdict.allowed) return verdict.text;
          }
        },
        finishDenied: async (tc, result) => {
          const toolName = tc.function.name;
          if (recoveryCall) {
            recoveryCall.tools[tc.id] = { name: toolName, arguments: tc.function.arguments, status: 'completed', result };
            saveTurn();
          }
          sendSSE(res, makeChunk('', model, { type: 'tool_result', tool_call_id: tc.id, output: result }));
        },
        execute: async (tc) => {
          const toolName = tc.function.name;

          // Journal the call as in-flight BEFORE it runs: after a crash its outcome is
          // unknown and it must be reconciled explicitly, never silently replayed.
          if (recoveryCall) {
            recoveryCall.tools[tc.id] = { name: toolName, arguments: tc.function.arguments, status: 'in_flight', artifacts: [] };
            saveTurn();
          }

          // Execute
          const handler = handlers.get(toolName);
          let result;
          let handlerOk = !!handler;   // for the self-check's observer: the handler ran and did not throw
          let observedArgs = {};
          if (handler) {
            try {
              const args = JSON.parse(tc.function.arguments || '{}');
              observedArgs = args;
              const invoke = () => handler(args, recoveryCall ? { recoveryKey: recoveryCall.key + ':' + tc.id } : undefined);
              result = recoveryCall ? await ttArtifacts.run({ preserve(value, label) {
                const artifact = ttStore.artifact(tigerTeamId, value);
                recoveryCall.tools[tc.id].artifacts.push({ ...artifact, label });
                saveTurn();
              } }, invoke) : await raceStop(invoke(), signal);
              if (typeof result !== 'string') result = JSON.stringify(result);
            } catch (e) {
              if (e.code === 'TT_PERSISTENCE_FAILED' || (recoveryCall && toolName === 'consult_agent')) throw e;
              // A tool that cannot change anything (Read, Grep, the archive...) just failed: the model gets the error
              // and the team goes on. Only a tool that may have changed something has an uncertain outcome.
              if (recoveryCall && ttLive.changesNothing(toolName)) recoveryCall.tools[tc.id].error = e.message;
              else if (recoveryCall && !(e instanceof SyntaxError)) {
                recoveryCall.tools[tc.id].status = 'unknown';
                recoveryCall.tools[tc.id].error = e.message;
                saveTurn();
                ttRecovery.requireReconciled(activeTigerTeams.get(tigerTeamId));
              }
              handlerOk = false;
              result = `Error executing ${toolName}: ${e.message}`;
              recordToolError(toolName, tc.function.arguments, e.message, agentName);
            }
          } else {
            result = `Unknown tool: ${toolName}`;
          }
          // A check agent's call that ran (a gate denial never gets here): tell its observer, never the turn (lib/selfcheck).
          if (temporalWorkers.isVirtual(agentName) && temporalWorkers.isSelfCheck(agentName)) observeResult(agentName, toolName, observedArgs, handlerOk, result);

          if (recoveryCall) {
            recoveryCall.tools[tc.id] = { ...recoveryCall.tools[tc.id], name: toolName, status: 'completed', result };
            saveTurn();
            // Required data sources fail closed.  Do not auto-retry tools or
            // allow synthesis from partial data after an authentication/outage error.
            const sourceTool = /__|^(allium_|customer_account_access|chainio_|hexagate_)/.test(toolName);
            if (sourceTool && /(?:error|failed|exception|unauthorized|forbidden)/i.test(result) &&
                /(?:401|403|auth|credential|connect|timed? ?out|timeout|unavailable)/i.test(result)) {
              recoveryCall.tools[tc.id].status = 'source_blocked';
              saveTurn();
              throw Object.assign(new Error('Required data source failed: ' + toolName + '.  Restore access before resuming.'), { code: 'TT_SOURCE_BLOCKED' });
            }
          }

          // Detect error patterns in tool results and record for learning
          const isError = result && (
            result.includes('SQL compilation error') ||
            result.includes('invalid identifier') ||
            result.includes('does not exist or not authorized') ||
            result.includes('Missing required parameters') ||
            result.includes('syntax error') ||
            result.includes('command not found') ||
            result.includes('No such file or directory') ||
            result.includes('Permission denied') ||
            result.includes('Error (exit')
          );
          if (isError) {
            recordToolError(toolName, tc.function.arguments, result.slice(0, 500), agentName);
            // Inject inline correction guidance directly into the result
            const inlineHints = getInlineErrorGuidance(toolName, result);
            if (inlineHints) {
              result += inlineHints;
            }
          }

          // Cache schema from DESCRIBE/describe_table results for future queries
          if (toolName && (toolName.includes('describe') || toolName.includes('DESCRIBE'))) {
            try {
              const parsedArgs = JSON.parse(tc.function.arguments || '{}');
              const tableName = parsedArgs.table || parsedArgs.object_name || '';
              if (tableName && result && !result.includes('Error')) {
                // Extract column names from various DESCRIBE result formats
                const colMatches = result.match(/(?:COLUMN_NAME|column_name|name)["']?\s*[:=]\s*["']?([A-Z_][A-Z0-9_]*)/gi);
                if (colMatches && colMatches.length > 0) {
                  const cols = colMatches.map(m => {
                    const val = m.replace(/.*[:=]\s*["']?/, '').replace(/["']$/, '');
                    return val;
                  });
                  cacheSchema(tableName, cols);
                }
              }
            } catch (_e) { /* ignore parse failures */ }
          }

          if (recoveryCall) { recoveryCall.tools[tc.id].result = result; saveTurn(); }
          // Full returned result is retained for the Tiger Team UI; the archive keeps the whole result too.
          res.archiveToolOutput?.(tc.id, result, isError ? { is_error: true } : null);
          sendSSE(res, makeChunk('', model, {
            type: 'tool_result',
            tool_call_id: tc.id,
            output: recoveryCall ? result : (result.length > 2000 ? result.slice(0, 2000) + '...' : result),
          }));

          return result;
        },
        onResult: (tc, result) => {
          // Add tool result to request messages (NOT persistent history)
          requestMessages.push({ role: 'tool', tool_call_id: tc.id, content: result });
          textAfterTool = true;
        },
      });
      // Images a hands tool produced (PDF pages, image files) follow the batch as one user message, after every
      // tool result of the assistant message has been answered (providers reject a user turn in between).
      {
        const imgs = handlers.__images ? handlers.__images.splice(0) : [];
        if (imgs.length) {
          const labels = imgs.flatMap(i => i.images.map(x => x.label || i.tool)).join(', ');
          if (supportsImages(model)) {
            const parts = [{ type: 'text', text: `Images from ${[...new Set(imgs.map(i => i.tool))].join(', ')}: ${labels}` }];
            for (const i of imgs) for (const x of i.images) parts.push({ type: 'image_url', image_url: { url: `data:${x.mime};base64,${x.base64}` } });
            requestMessages.push({ role: 'user', content: parts });
          } else requestMessages.push({ role: 'user', content: `(${imgs.reduce((n, i) => n + i.images.length, 0)} image(s) from ${labels} could not be shown: model ${model} does not support vision)` });
        }
      }

      // Lazy loading: after tool execution, expand available tools if new categories were loaded
      if (lazyLoadingEnabled && loadedCategories.size > ALWAYS_INCLUDE.length) {
        const expanded = slimNow(filterToolsByCategories(allOpenaiTools, loadedCategories));
        if (expanded.length > openaiTools.length) {
          console.log(`[chat] Lazy tools expanded: ${openaiTools.length} → ${expanded.length} (loaded: ${[...loadedCategories].filter(c => !ALWAYS_INCLUDE.includes(c)).join(', ')})`);
          openaiTools = expanded;
        }
      }

      saveTurn();
      // Continue loop for next gateway call
    }

    // The turn ended by itself after at least one recovery: the next turn starts small.
    if (recoveredCount > 0 && !recoveryStopped && !(signal && signal.aborted)) { try { compaction.request(agentName, 'agent'); } catch (ce) { console.error(`[turn-recover] ${agentName}: compaction request failed:`, ce.message); } }
    if (gwExhausted && !(signal && signal.aborted)) {
      console.warn(`[auto-continue] ${agentName}: gateway stopped at the step limit after ${gwLegs} automatic continuations (${(gwLegs + 1) * MAX_TOOL_TURNS} steps, origin ${(options.origin && options.origin.kind) || 'user'})`);
      gwStopped = gwLegs;
      const note = gwMax > 0 ? autoContinueStoppedText(gwLegs)
        : `\n\n**Stopped at the step limit.** This reply used all ${MAX_TOOL_TURNS} tool steps that one reply may take, before it could finish. Everything done so far is kept: press Continue to carry on.`;
      sendSSE(res, makeChunk(note, model)); fullResponse += note;
      sendSSE(res, makeChunk('', model, { type: 'auto_continue_stopped', count: gwLegs }));
      autoContinueTellOwner(agentName, options.origin, gwLegs);
    }
  } catch (e) {
    if (e && e.monthlyCap) {
      // The monthly spending cap: the sentence is the reply (not an error), and the turn books nothing.
      monthlyRefused = true;
      console.log(`[chat] ${agentName}: monthly spending cap reached, pay-per-use call refused`);
      const text = String(e.message);
      sendSSE(res, makeChunk(`${fullResponse ? '\n\n' : ''}${text}`, model));
      fullResponse += (fullResponse ? '\n\n' : '') + text;
    } else {
    terminalError = e;
    if (e.name === 'AbortError' || e.message?.includes('aborted')) {
      console.log(`[chat] ${agentName}: request aborted`);
    } else {
      const isNetworkErr = !turnBudget.isContextOverflow(e) && (e.message?.includes('ECONNRESET') || e.message?.includes('ETIMEDOUT') ||
        e.message?.includes('socket hang up') || e.message?.includes('network') ||
        e.message?.includes('fetch failed') || e.message?.includes('UND_ERR') ||
        e.message?.includes('Gateway 5') || e.message?.includes('Provider 5'));
      // What happened and what to do, in plain words, with the provider's message as Details (lib/error-help): for the
      // person in the reply, for a consulting agent in the turn_error event (help), for the pickers in model health.
      turnErrorInfo = errorHelp.explain(e, { model });
      { const cls = providerPacing.classify(e); sendSSE(res, makeChunk('', model, { type: 'turn_error', kind: cls.kind === 'ok' ? 'error' : cls.kind, transient: cls.transient, retryAfterMs: cls.retryAfterMs, message: providerPacing.describeError(e).slice(0, 300) || 'error', help: errorHelp.oneLine(turnErrorInfo) })); }
      if (isNetworkErr) console.error(`[chat] ${agentName}: network error (recoverable):`, e.message);
      else console.error(`[chat] ${agentName}: stream error:`, e.message);
      // A team member's card shows what happened and the details; the "What to do" advice is for a chat and is wrong in a team.
      const ttMember = tigerTeam && tigerTeamId && (activeTigerTeams.get(tigerTeamId) || {}).coordinator !== agentName;
      // A request the model's memory could not hold, even after the tighter fits: a plain sentence, and the next turn starts smaller (compaction).
      const explained = ttMember ? errorHelp.formatMember(turnErrorInfo) : errorHelp.format(turnErrorInfo);
      const shownText = e.tbOverflow ? (e.tbOwnMessage ? "This message is too long for the model's memory. Please shorten it or send it in parts." : "This reply got too long for the model's memory. Everything so far is kept; send continue and it picks up from here.") : explained;
      if (e.tbOverflow && !e.tbOwnMessage) { try { compaction.request(agentName, 'agent'); } catch (ce) { console.error(`[turn-budget] ${agentName}: compaction request failed:`, ce.message); } }
      sendSSE(res, makeChunk(`\n\n${shownText}`, model));
      // Saved with the reply, so a reload or another device shows why there was no answer.
      fullResponse += (fullResponse ? '\n\n' : '') + shownText;
    }
    }
  } finally {
    // A stopped turn is neither: it books as done and leaves the model's record alone. A failed one books as failed.
    const stopped = !!terminalError && (terminalError.name === 'AbortError' || String(terminalError.message || '').includes('aborted'));
    const failed = !!terminalError && !stopped;
    // On this path a claude-sdk/ agent (a Tiger Team member) is answered through the Anthropic API with the hub's key
    // (lib/gateway-client resolveProvider), not the Claude subscription: book it as API spend, so the credit meter counts it.
    // A bare model name (no "provider/") goes where lib/gateway-client sends it (claude* to Anthropic, gpt* to OpenAI,
    // gemini* to Google): book it under that provider, so the ledger counts it as the API spend it is.
    const bookedModel = typeof model === 'string' ? (model.startsWith('claude-sdk/') ? 'anthropic/' + model.slice('claude-sdk/'.length)
      : !model.includes('/') ? (() => { try { return `${resolveProvider(model).provider}/${model}`; } catch { return model; } })() : model) : null;
    if (!(monthlyRefused && !turnUsage.seen)) try { ledger.record({ agent: agentName, ...ledgerCallerOf(agentName), origin: options.origin && options.origin.kind, model: bookedModel, durationMs: Date.now() - ledgerStartedAt, ok: !failed,
      ...(turnUsage.seen ? { inputTokens: turnUsage.input, outputTokens: turnUsage.output, cacheRead: turnUsage.cacheRead, cacheWrite: turnUsage.cacheWrite } : {}),
      ...(turnUsage.costSeen ? { costUsd: turnUsage.cost } : {}),
      ...(turnUsage.seen ? { priceFactor: turnUsage.base > 0 ? turnUsage.scaled / turnUsage.base : turnUsage.lastFactor, tier: turnUsage.tier } : {}) }); } catch {}
    // R24: only complete usage (every model call reported it, the turn ended cleanly); a cost only when every call reported one,
    // else the tokens are priced. Anything less and the net turn books its whole reservation.
    if (turnUsage.seen && !turnUsage.unreported && !failed && !stopped) sendNetTurnUsage(res, agentName, { model: bookedModel, inputTokens: turnUsage.input, outputTokens: turnUsage.output, cacheRead: turnUsage.cacheRead, cacheWrite: turnUsage.cacheWrite,
      ...(turnUsage.costSeen && turnUsage.costCalls === turnUsage.calls ? { costUsd: turnUsage.cost } : {}), priceFactor: turnUsage.base > 0 ? turnUsage.scaled / turnUsage.base : turnUsage.lastFactor });
    if (!stopped && !monthlyRefused && typeof model === 'string') { try { modelHealth.record(model, failed ? { ok: false, kind: turnErrorInfo && turnErrorInfo.kind, what: turnErrorInfo && turnErrorInfo.what, fix: turnErrorInfo && turnErrorInfo.fix } : { ok: true }); } catch {} }
    if (turnUsage.seen) console.log(`[cache] ${agentName} (${model}): ${turnUsage.calls} call(s), input ${turnUsage.input.toLocaleString()} tokens = ${turnUsage.cacheRead.toLocaleString()} read from cache + ${turnUsage.cacheWrite.toLocaleString()} written + ${(turnUsage.input - turnUsage.cacheRead - turnUsage.cacheWrite).toLocaleString()} uncached; output ${turnUsage.output.toLocaleString()}`);
    // Context compression check (lib/compaction) from the hub's own estimate of this prompt; after the turn closes.
    if (!options.ephemeral && !compressionTurn && ctxPlan && gatewayPromptTokens > 0) {
      const t = gatewayPromptTokens, l = ctxPlan.window;
      setTimeout(() => { try { const p = compaction.noteUsage(agentName, t, l, null); if (p && p.catch) p.catch(e => console.error(`[compaction] ${agentName}:`, e.message)); } catch (e) { console.error(`[compaction] ${agentName}:`, e.message); } }, 2500);
    }
    clearInterval(heartbeat);
    clearInterval(incrementalSaveTimer);
    activeResponses.delete(agentName);
    saveTurn();
    // Unconsumed interjections (they arrived after the last model call): their lines are already in the conversation log
    // (queueInterjection wrote each when it was sent). The model never saw them, so they are stashed, pictures
    // included, and go with the agent's next turn, as on the Claude route; the page is told. An ephemeral turn keeps none.
    const leftover = drainInterjections(agentName);
    if (leftover.length > 0) {
      for (const ij of leftover) console.log(`[interject] Unconsumed interjection for ${agentName} (already in the history): ${ij.netTurnId ? '(' + String(ij.message || '').length + ' characters from a link)' : '"' + ij.message.slice(0, 80) + '"'}`);
      if (!ephemeral) {
        try {
          sdkInterject.stashUndelivered(agentName, leftover);
          sendSSE(res, makeChunk('', model, { type: 'interjection_deferred', count: leftover.length }));
        } catch (e) { console.error(`[interject] Failed to stash undelivered interjections for ${agentName}:`, e.message); }
      }
    }
  }

  if (recoveryCall && (terminalError || bridgeTurnOutcome !== 'completed' || signal?.aborted)) {
    throw terminalError || (signal?.aborted ? ttRecovery.abortError() : new Error('Agent turn ended incomplete'));
  }

  // Finalize
  // Machine-readable completion; [DONE] alone also follows errors and turn limits.
  sendSSE(res, makeChunk('', model, { type: 'turn_outcome', status: bridgeTurnOutcome }));
  sendSSEDone(res);
  safeEnd(res);

  // Persist only clean text to history (no tool messages)
  // Tiger Team work is saved with a tag so it can be filtered out during future TT participation
  // but remains visible in regular chat and when browsing agent history
  if (!ephemeral && fullResponse) {
    history.push({ role: 'assistant', content: fullResponse, ts: new Date().toISOString(), ...(tigerTeam ? { tiger_team: true } : {}) });
    // Replace the line only when a progress save of this reply landed (savedOnce); otherwise add it
    if (appendConversationLog(agentName, 'assistant', fullResponse, savedOnce, withDeliveredHeld(activityMeta(agentName, fullResponse, tigerTeam || gwStopped != null ? { ...(tigerTeam ? { tiger_team: true } : {}), ...(gwStopped != null ? { autoContinueStopped: gwStopped } : {}) } : undefined), carriedSettle, carriedReceived))) ackCarried();
    if (!terminalError) writeAutoMemory(agentName, userMessage, fullResponse).catch(() => {});   // a failed reply is no session note
  }
  retryUnloggedInterjections(agentName);   // an interjection whose line could not be written earlier (after the final save)
  // Every turn settles the carried items it took: the model received them (a model chunk came, or the turn completed) ->
  // acknowledged even when no text was saved; otherwise (it failed or was stopped before any chunk) -> put back, delivery scheduled.
  await carriedSettle.settle(carriedReceived || bridgeTurnOutcome === 'completed');
  carriedAcked = carriedSettle.acked;

  // A temporary worker whose turn needed the low-effort retry says so at the top of its result.
  if (lengthRescues > 0 && !terminalError && String(agentName).startsWith('tw-') && fullResponse) return `${lengthRescues > 1 ? lengthStop.WORKER_RETRY_LINE_2 : lengthStop.WORKER_RETRY_LINE}\n\n${fullResponse}`;
  return fullResponse;
}

// ── Auto Memory ─────────────────────────────────────────────────────────

async function writeAutoMemory(agentName, userMessage, agentResponse) {
  if (!agentResponse || agentResponse.length < 50) return;

  // Write to SQLite (primary)
  memoryDb.writeAutoSessionNote(agentName, userMessage, agentResponse);

  // Periodic cleanup of old sessions (every ~100 writes, lightweight check)
  if (Math.random() < 0.01) {
    memoryDb.cleanupOldSessions();
  }
}

// ── Agent Consultation (Hub Self-Call) ───────────────────────────────────

async function consultTigerTeam(agentName, prompt, workerId, sseCtx, coordinatorName, opts) {
  const state = getTigerTeamState(opts.tigerTeamId);
  if (!state) throw new Error('Tiger Team state not found');
  const key = opts.recoveryKey || workerId;
  state.calls ||= {};
  const call = state.calls[key] ||= { key, agent: agentName, prompt, status: 'pending', tools: {} };
  if (call.status === 'completed') return call.result;
  if (opts.signal?.aborted || state.abortController.signal.aborted) throw ttRecovery.abortError();
  const signal = opts.signal || state.abortController.signal;
  // Members run in parallel: every frame of this call names it (tt_call), so the page draws it in this member's card.
  // The innermost call's tag wins, so a member's frames keep theirs on the way through the coordinator's call.
  const tag = { call: key, agent: agentName, role: opts.ttRole || 'participant' };
  const forward = (raw) => {
    if (!sseCtx || sseCtx.destroyed || sseCtx.writableEnded) return;
    const s = String(raw);
    // Nested turn outcomes belong to this call, not the enclosing team.
    if (s.includes('"type":"turn_outcome"') || s.trim() === 'data: [DONE]') return;
    sseCtx.write(ttLive.tagFrame(s, tag));
  };
  // One turn per agent at a time: a member that is mid-turn elsewhere (a chat, a job, another dispatch of this team)
  // is waited for, then the work goes ahead. After ten minutes the coordinator hears it was busy (TT_BUSY).
  // A member whose owner is on a voice call counts as busy too: the call is never interrupted (decision D2).
  const memberBusy = () => isAgentActive(agentName) || onCallSafe(agentName, opts.voiceCalls);
  if (memberBusy()) {
    let free;
    try {
      free = await ttLive.waitUntilFree(memberBusy, {
        signal, sleep: ttRecovery.sleep, ...(opts.busyWait || {}),
        onWait: (secs) => forward(`data: ${JSON.stringify(makeChunk('', 'gateway', { type: 'tt_member_notice', agent: agentName, message: onCallSafe(agentName, opts.voiceCalls) && !isAgentActive(agentName) ? `${agentName} is on a voice call; waiting up to ${Math.round(secs / 60)} minutes for it to finish.` : `${agentName} is busy with another conversation; waiting up to ${Math.round(secs / 60)} minutes for it to finish.` }))}\n\n`),
      });
    } catch (e) { call.status = 'interrupted'; call.error = e.message; checkpointTeam(opts.tigerTeamId); throw e; }   // stopped while waiting
    if (!free) {
      const e = Object.assign(new Error(`${agentName} stayed busy with other work for ${Math.round(ttLive.BUSY_WAIT_MS / 60000)} minutes.`), { code: 'TT_BUSY' });
      call.status = 'failed'; call.error = e.message; checkpointTeam(opts.tigerTeamId);
      throw e;
    }
  }
  pendingChatRequests.add(agentName);
  call.status = 'running'; delete call.error;
  // The model's own output is journaled chunk by chunk before display (model_chunk, in streamViaGateway); what the
  // pages see is journaled once, by the team's stream (lib/tiger-team-live).
  const sink = {
    writableEnded: false, destroyed: false, writeHead() {}, end() { this.writableEnded = true; },
    write(raw) { forward(raw); return true; },
  };
  try {
    checkpointTeam(opts.tigerTeamId);
    let memberTier = 'standard';
    try { memberTier = await agentTier(agentName); } catch {}   // agentTier never throws itself; this keeps a bare test context working
    const result = await streamViaGateway(agentName, call.prompt, [], sink, {
      tier: memberTier,   // the member's own saved speed tier (a team is admin-only: no member cap applies)
      ephemeral: true, consultationDepth: opts.consultationDepth ?? 1,
      tigerTeam: true, tigerTeamId: opts.tigerTeamId, autoModelContext: opts.autoModelContext,
      signal, recoveryCall: call,
    });
    if (signal.aborted) throw ttRecovery.abortError();
    call.result = result; call.status = 'completed';
    checkpointTeam(opts.tigerTeamId);
    // Parity with the previous HTTP self-call path, which ran Tiger Team turns
    // non-ephemerally: the work stays visible in the agent's own history (tagged so
    // later Tiger Team runs filter it out) and still feeds auto-memory.  The journal
    // above is the durable record; this is best-effort and must never fail the call.
    try {
      appendConversationLog(agentName, 'user', `[Consultation from agent "${coordinatorName || 'unknown'}"]\n\n${call.prompt}`, false, { tiger_team: true, by: 'program' });
      appendConversationLog(agentName, 'assistant', result, false, { tiger_team: true });
      writeAutoMemory(agentName, call.prompt, result).catch(() => {});
    } catch {}
    return result;
  } catch (e) {
    // Stopped or cut off: the call can resume. Anything else is this member's failure, reported to the coordinator.
    call.status = ttMustStop(e, signal) ? 'interrupted' : 'failed';
    call.error = e.message;
    checkpointTeam(opts.tigerTeamId);
    throw e;
  } finally { pendingChatRequests.delete(agentName); }
}

/** Is this agent's owner on a live voice call? Never throws (a broken call registry means "not on a call"). */
function onCallSafe(agentName, calls) { try { return !!(calls || voiceCall).onCall(agentName); } catch { return false; } }

/** Why one member could not do its part, in plain words (the war room shows this under the member's card). */
function ttMemberFailureWhy(e, agent, model) {
  if (e && e.code === 'TT_BUSY') return `It was busy with other work for ${Math.round(ttLive.BUSY_WAIT_MS / 60000)} minutes.`;
  const msg = String((e && e.message) || e || 'unknown error');
  const providerLike = /^Provider \d{3}|Gateway streaming error|ECONN|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up|timed? ?out|overloaded|stalled|not even a keep-alive|output allowance|empty stream|returned nothing/i.test(msg);
  return e && e.pacing ? pacing.failureText(e, agent) : providerLike ? errorHelp.oneLine(errorHelp.explain(e, { model })) : msg;
}

/**
 * Failures that must end the run instead of being reported to the coordinator as one member's failure: a stop, a
 * journal that cannot be written, a tool whose outcome is unknown (it may have changed something: the operator
 * reconciles it before anything else runs) and a required data source that failed (no synthesis from partial data).
 */
function ttMustStop(e, signal) {
  return !!(signal && signal.aborted) || (e && (e.name === 'AbortError' || ['TT_PERSISTENCE_FAILED', 'TT_RECONCILIATION_REQUIRED', 'TT_SOURCE_BLOCKED'].includes(e.code)));
}

/** What the coordinator (or a roundtable) is told when one member could not do its part: the reason, and what to do. */
function ttMemberFailureText(e, agent, display, model) {
  const who = display && display !== agent ? `${display} (${agent})` : agent;
  if (e && e.code === 'TT_BUSY') return `[TEAM MEMBER BUSY] ${who} was busy with other work the whole time, so it did not do this task. Give it to another member, do it yourself, or try ${display || agent} again later.`;
  return `[TEAM MEMBER FAILED] ${who} could not finish this task. ${ttMemberFailureWhy(e, agent, model)}\nThe rest of the team is not affected. Carry on: give the task to another member, do it yourself, or try ${display || agent} once more if the reason looks temporary.`;
}

// ── Temporal workers (spawn_workers) ─────────────────────────────────────
// The calling agent picks a model per worker; each runs as an ephemeral virtual
// agent through the normal chat path (see lib/temporal-workers.js).

let _twCatalog = { text: 'Any model id from the hub\'s model list (call list_agents / ask the user if unsure).', total: 0, at: 0 };
/** The linked-models generation (bumped when a link or its shared models change): a catalogue built at another one is stale. */
function linkedGenNow() { try { return require('./net/linked-models').generation(); } catch { return 0; } }
const workerCatalogStale = () => Date.now() - _twCatalog.at > 60000 || _twCatalog.linkedGen !== linkedGenNow();
async function refreshWorkerCatalog() {
  const linkedGen0 = linkedGenNow();
  try {
    const available = (await require('./agents').getAvailableModels()).slice();
    // The codex/ provider rides on the OpenAI key but is not listed by discovery: offer it for base GPT models.
    for (const id of available.filter(m => /^openai\/gpt-\d+(\.\d+)?$/.test(m))) { const c = id.replace(/^openai\//, 'codex/'); if (!available.includes(c)) available.push(c); }
    let sdkInfo = [];
    try { sdkInfo = require('./model-discovery').getDiscoveredModels()['claude-sdk-info'] || []; } catch {}
    const catalog = temporalWorkers.curateCatalog(available, sdkInfo);
    let catText = temporalWorkers.describeCatalog(catalog, available.length);
    try { const facts = temporalWorkers.modelFacts(available); if (facts) catText += `\n${facts}`; } catch { /* facts are optional */ }
    _twCatalog = { text: catText, total: available.length, at: Date.now(), available, sdkInfo, linkedGen: linkedGen0 };
  } catch (e) { console.warn('[workers] catalog refresh failed:', e.message); }
  return _twCatalog;
}
/** The models a member-owned agent's temporary workers may use (lib/member-models), or null for anyone else (a temporary
 *  worker counts as its parent). One rule with a member's own model choice. An admin's agent in a member's turn (a member
 *  typed it, or a member's agent set it off: memberTurn) gets the same rule over its own model. */
function memberWorkerModels(agentName, { memberTurn = isMemberTurn(agentName) } = {}) {
  // Off (or pending) in lib/behaviour-changes: no limit, as before this change.
  // The members' limit (lib/behaviour-changes 'member-worker-models'): no limit only while explicitly off, pending or not
  // recorded (as before this change); on, or a state file that can't be read, keeps the limit (it never fails open).
  let lim = 'unreadable';
  try { lim = require('./behaviour-changes').stateOf('member-worker-models'); } catch { lim = 'unreadable'; }
  if (lim === 'off' || lim === 'pending' || lim === 'missing') return null;
  // Fails closed (review r1): null (no limit) only for an agent positively found to be an admin's or the hub's own (no
  // owner), or a hub-internal check agent; a record that can't be found or read gives an empty list (nothing allowed).
  try {
    const v = resolveVirtualAgent(agentName);
    if (v && !v.parent && temporalWorkers.isSelfCheck(agentName)) return null;
    const all = require('./agents').getAgentsSync();
    const rec = (all || []).find(a => a && a.name === (v && v.parent ? v.parent : agentName));
    if (!rec) return [];
    if (!memberTurn && (!rec.owner || adminIdSet().has(String(rec.owner)))) return null;
    return require('./member-models').workerModels(String(rec.model || ''));
  } catch { return []; }
}
/** The catalogue a caller's spawn_workers description lists: a member-owned agent sees only the models it may use. */
function workerCatalogTextFor(agentName, cat = null) {
  const allowed = memberWorkerModels(agentName);
  let c = cat || (workerCatalogText(), _twCatalog);
  // An agent that keeps its data on this computer (medical/legal, keep-on-box, wallet) is never offered a model on another computer.
  if ((c.available || []).some(m => String(m).startsWith('linked/'))) {
    let available;
    try { available = require('./net/linked-models').offerableFor(agentName, c.available); } catch { available = c.available.filter(m => !String(m).startsWith('linked/')); }   // fails closed
    if (available.length !== c.available.length) {
      let text = temporalWorkers.describeCatalog(temporalWorkers.curateCatalog(available, c.sdkInfo || []), available.length);
      try { const facts = temporalWorkers.modelFacts(available); if (facts) text += `\n${facts}`; } catch { /* facts are optional */ }
      c = { ...c, available, text };
    }
  }
  if (!allowed) return c.text;
  const avail = (c.available || []).filter(m => allowed.includes(m));
  for (const m of allowed) if (!avail.includes(m)) avail.push(m);   // its own model is always usable
  if (!allowed.length) return 'No model is open to your temporary workers right now: do the work yourself.';
  // Only the allowed models, without the "any exact id is accepted" line (that holds for admins' agents only).
  return `Models your temporary workers may use (an admin chooses them): ${allowed.join(', ')}. No other model is accepted.\n` + temporalWorkers.describeCatalog(temporalWorkers.curateCatalog(avail, c.sdkInfo || [], 50), 0);
}
function workerCatalogText() {
  if (workerCatalogStale()) refreshWorkerCatalog();   // refresh in the background; return what we have
  return _twCatalog.text;
}

/** Validate the images argument of consult_agent / spawn_workers. { paths, note } or { error } (error text is the tool result). */
function prepareConsultImages(images, from) {
  const r = consultImages.resolveImages(images, { save: saveUploadedImage });
  if (r.error) return { error: `[IMAGES REJECTED] ${r.error}. Nothing was sent; fix the images argument and call again.` };
  return { paths: r.paths, note: consultImages.imageNote(r.paths, from) };
}

/** One log line per worker end: the caller stream's state just before the end is sent to it (ids and flags only).
 *  tapped: a hub turn tap (lib/hub-events tapTurn) is marked active on this stream; this does not establish publication
 *  (a tap drops an end for a worker it never saw start) or browser delivery. */
function workerEndLogLine(workerId, res) {
  if (!res) return `[workers] ${workerId} end -> caller stream none`;
  return `[workers] ${workerId} end -> caller stream ended=${!!res.writableEnded} destroyed=${!!res.destroyed} tapped=${res.hubTapActive != null}`;
}

// detached: no caller turn (Stop on a later turn of the caller never reaches these workers); raw: the results as
// [{ label, ok, text }] (a stopped worker counts as failed) instead of the formatted text. A refusal is still a string.
// admit: () => boolean, asked right before each worker is dispatched; false -> that worker is not started (it fails).
// spawn_workers' own project choice (its project, title and summary fields): agent -> () => { project, summary } (projectForWork), set by
// the tool handler right before it calls runSpawnWorkers, which takes it before anything is awaited and asks it once the call passed its checks
const spawnProjectFor = new Map();
async function runSpawnWorkers(callerName, workers, sseRes, signal, callerTurn = null, { detached = false, raw = false, admit = null, allowSearchBoth = false } = {}) {
  const projectFor = spawnProjectFor.get(callerName) || null; spawnProjectFor.delete(callerName);
  const haltedMsg = hubHalt.getHubHalt().refusal();
  if (haltedMsg) return `[spawn_workers] ${haltedMsg}`;
  // Per-worker images: validated up front (index = position in the call), attached to that worker's turn only.
  const imagesByIndex = new Map();
  if (Array.isArray(workers)) {
    for (let i = 0; i < workers.length; i++) {
      const w = workers[i];
      if (!w || w.images === undefined || w.images === null) continue;
      const prep = prepareConsultImages(w.images, callerName);
      if (prep.error) return `[spawn_workers] worker ${i + 1}: ${prep.error}`;
      if (prep.paths.length) imagesByIndex.set(i + 1, prep);
    }
  }
  let cat = await refreshWorkerCatalog();
  let callerModel = '';
  try { callerModel = await getAgentModel(callerName); } catch {}
  let norm = temporalWorkers.normalizeJobs(workers, { available: cat.available || [], callerModel });
  // A model on another computer (or a name that did not resolve) may have appeared after the lists were built (a link came up a
  // moment ago): drop the linked list and the gateway's cached list once, rebuild the catalogue and resolve again before refusing.
  if (norm.error && (/is not reachable on this install/.test(norm.error) || (Array.isArray(workers) && workers.some(w => w && /^linked\//.test(String(w.model || '').trim()))))) {
    try { require('./net/linked-models').invalidate(); } catch { /* no link layer */ }
    try { require('./gateway-client').invalidateModelsCache(); } catch { /* the list is rebuilt anyway */ }
    cat = await refreshWorkerCatalog();
    norm = temporalWorkers.normalizeJobs(workers, { available: cat.available || [], callerModel });
  }
  if (norm.error) return `[spawn_workers] ${norm.error}`;
  // A member's agent: only its own model and the models an admin lets members choose (the same rule as their own agents).
  // A model on another computer is never for an agent that keeps its data on this one (decisions 47/48).
  { const lm = require('./net/linked-models');
    if (norm.jobs.some(j => lm.isLinked(j.model)) && lm.barredFor(callerName)) return `[spawn_workers] Nothing was started: ${lm.KEPT_MESSAGE} Pick another model for the workers.`; }
  const memberAllowed = memberWorkerModels(callerName);
  if (memberAllowed) {
    const refused = [...new Set(norm.jobs.map(j => j.model).filter(m => !memberAllowed.includes(m)))];
    if (refused.length) return memberAllowed.length
      ? `[spawn_workers] Nothing was started: a member's agent may start workers only on ${memberAllowed.join(', ')} (an admin chooses these). Not allowed: ${refused.join(', ')}.`
      : `[spawn_workers] Nothing was started: no model is open to this agent's temporary workers right now. Do the work yourself.`;
  }
  // Only the research runner (allowSearchBoth) may mark a worker searchBoth; an agent's own spawn_workers call never can.
  if (allowSearchBoth) for (const j of norm.jobs) if (Array.isArray(workers) && workers[j.index - 1] && workers[j.index - 1].searchBoth === true) j.searchBoth = true;
  { const h = hubHalt.getHubHalt().refusal(); if (h) return `[spawn_workers] ${h}`; }   // Stop all agents arrived while the catalogue was read: nothing is registered after it
  console.log(`[workers] ${callerName} spawning ${norm.jobs.length}: ${norm.jobs.map(j => `${j.label}=${j.model}(${j.toolScope})`).join(', ')}`);

  // detached: no turn stops these workers, so the caller's signal does: on abort each started worker's own turn is stopped
  // (a deep research run's deadline), not only its request dropped (review r2)
  const startedIds = new Set();
  const stopStarted = () => { for (const id of startedIds) { try { cancelWorker(id, { admin: true }); } catch { /* already over */ } } };
  if (detached && signal) signal.addEventListener('abort', stopStarted, { once: true });
  // which hand-off, turn and project the workers belong to; the call's own project choice (projectFor) wins over the turn's
  const attribution = detached ? null : workerAttributionFor(callerName);
  if (attribution && typeof projectFor === 'function') {
    let pj = null;
    try { pj = projectFor(); } catch { pj = null; }
    if (pj) { if (pj.project) attribution.project = pj.project; else delete attribution.project; }
    if (pj && pj.noProject === true) attribution.noProject = true;   // "none": housekeeping, never its hand-off's project
  }
  let results;
  try {
  results = await temporalWorkers.runWorkers(norm.jobs, {
    parent: callerName, limiter: pacingLimiter, attribution,
    onStart: (job, v) => {
      if (detached) { startedIds.add(v.id); if (signal && signal.aborted) stopStarted(); }
      if (sseRes) sendSSE(sseRes, makeChunk('', 'gateway', { type: 'worker_started', worker_id: v.id, agent_type: 'temporal', description: `Worker: ${job.label} · ${job.model}`, model: job.model, prompt: job.task }));
    },
    onDone: (r, v) => {
      console.log(`[workers] ${v.id} ${r.ok ? 'done' : 'FAILED'} in ${r.secs.toFixed(1)}s (${r.model})`);
      console.log(workerEndLogLine(v.id, sseRes));
      if (sseRes) sendSSE(sseRes, makeChunk('', 'gateway', r.ok && !isStoppedResult(r.text) ? { type: 'worker_completed', worker_id: v.id } : { type: 'worker_failed', worker_id: v.id, ...(isStoppedResult(r.text) ? { cancelled: true, error: 'Stopped' } : { error: r.text.slice(0, 300) }) }));
    },
    runOne: (job, v) => {
      if (typeof admit === 'function' && !admit()) throw new Error('not started: the agent it was for is gone, was replaced or could not be confirmed');
      { const h = hubHalt.getHubHalt().refusal(); if (h) throw new Error(`not started: ${h}`); }   // a worker waiting for its turn in the pacing line when Stop came
      const imgs = imagesByIndex.get(job.index);
      return consultViaHub(v.id, imgs ? job.task + imgs.note : job.task, v.id, sseRes, callerName, {
        temporal: true, signal, callerTurn, ...(detached ? { detached: true } : {}),
        ...(imgs ? { imageFiles: imgs.paths } : {}),
        bodyExtra: { ephemeral: true, exclude_tools: temporalWorkers.gatewayExcludesFor(job.toolScope), ...(job.effort ? { worker_effort: job.effort } : {}) },
      });
    },
  });
  } finally { if (detached && signal) signal.removeEventListener('abort', stopStarted); }
  if (raw) return results.map(r => ({ label: r.label, ok: r.ok === true && !isStoppedResult(r.text), text: String(r.text || '') }));
  return temporalWorkers.formatResults(results);
}

function consultViaHubNow(agentName, prompt, workerId, sseCtx, coordinatorName, opts = {}) {
  { const halted = hubHalt.getHubHalt().refusal(); if (halted) return Promise.resolve(`[HUB HALTED] ${halted}`); }
  const depth = opts.consultationDepth !== undefined ? opts.consultationDepth : 1;
  // Started by a member's turn (the caller's turn now, or the queued request's own record): the turn it starts says so.
  const consultMember = opts.member !== undefined ? opts.member === true : isMemberTurn(coordinatorName);
  // the caller's turn's project now (a queued request: the one it was queued with, lib/consult-queue): the consultation turn takes it
  const consultProject = opts.queuedRun ? queuedConsultProject(workerId) : turnProjectOf(coordinatorName);
  const inline = opts.inline || false; // When true, stream as regular text content instead of worker_* events
  
  // Tiger Team context injection: if this is a TT consultation, prepend objective + findings
  let enrichedPrompt = prompt;
  if (opts.tigerTeam && opts.tigerTeamId) {
    const ttState = activeTigerTeams.get(opts.tigerTeamId);
    // The coordinator's own calls now carry tigerTeamId (so its turn is journaled and
    // resumable) but, as before, its prompt is NOT wrapped in the participant context.
    // A roundtable turn's prompt already carries the whole discussion and the team folder: no second copy.
    if (ttState && agentName !== ttState.coordinator && ttState.mode !== 'roundtable') {
      // Prior work: the team's transcript holds every member's reply in full, so the short findings list is only the
      // fallback for old saves without one. A long transcript is cut to its newest part; the archive has the rest.
      const prior = ttState.plainTranscript || '';
      let priorWorkNote = '';
      if (prior.length > 200) {
        const cut = prior.length > TT_PRIOR_WORK_MAX;
        priorWorkNote = `\n\n**PRIOR WORK ALREADY COMPLETED (do NOT repeat this):**\n${cut ? `[The newest ${TT_PRIOR_WORK_MAX.toLocaleString()} of ${prior.length.toLocaleString()} characters. Everything is in read_tiger_team_archive.]\n…` + prior.slice(-TT_PRIOR_WORK_MAX) : prior}`;
      }
      const findingsSummary = !priorWorkNote && ttState.findings.length > 0
        ? `\n\n**FINDINGS FROM OTHER TEAM MEMBERS SO FAR:**\n${ttState.findings.map(f => `- **${f.agent}**: ${f.summary}`).join('\n')}`
        : '';
      const folderNote = ttState.teamFolder ? `\n**TEAM FOLDER:** ${ttState.teamFolder} — the team's shared files are here, and every member can read and write it. Save files the team needs to see here; the coordinator's and other members' own folders are not visible to you.` : '';

      // If this is a continuation, include the user's directive so participants know WHY they're being re-engaged
      const continuationNote = ttState.continuationDirective
        ? `\n\n**USER'S CONTINUATION DIRECTIVE:** ${ttState.continuationDirective}`
        : '';

      // Per-agent directive from user setup
      const agentDirective = ttState.directives && ttState.directives[agentName]
        ? `\n\n**USER DIRECTIVE FOR YOU SPECIFICALLY:** ${ttState.directives[agentName]}`
        : '';
      
      enrichedPrompt = `**== TIGER TEAM CONTEXT ==**
**OBJECTIVE:** ${ttState.objective}
${ttState.context ? `**ADDITIONAL CONTEXT:** ${ttState.context}` : ''}
**Team:** ${ttState.participants.join(', ')} (coordinated by ${ttState.coordinator})${folderNote}
${findingsSummary}${priorWorkNote}${continuationNote}${agentDirective}

**== YOUR INSTRUCTIONS ==**
${prompt}

**== YOUR RESPONSIBILITIES ==**
1. **Complete the assigned task above** - do thorough, high-quality work.
2. **Do NOT repeat work already done** - build on prior findings, don't redo them.
3. **Provide feedback on the overall approach.**  After completing your task, share your perspective: Are we asking the right questions?  Is there a better angle?  Did you notice something that changes the picture?  Suggest new directions if warranted.

You are a full team member, not just a worker.  Your insights on strategy and direction are valued.`;
    }
  }
  
  if (opts.tigerTeam && opts.tigerTeamId) {
    return consultTigerTeam(agentName, enrichedPrompt, workerId, sseCtx, coordinatorName, { ...opts, recoveryPrompt: prompt });
  }
  return new Promise((resolve, reject) => {
    // Abort support: if signal is already aborted, reject immediately
    if (opts.signal && opts.signal.aborted) {
      return reject(new Error('Tiger Team stopped by user'));
    }

    const bodyObj = {
      agent: agentName,
      message: opts.plainMessage ? enrichedPrompt   // a module's agent turn: the text as given, not a task from an agent
        : opts.temporal
        ? `[Task from agent "${coordinatorName || 'unknown'}"]\n\n${enrichedPrompt}`
        : `[Consultation from agent "${coordinatorName || 'unknown'}"]\n\n${enrichedPrompt}`,
      consultation_depth: depth,
      consulted_by: coordinatorName || undefined,   // run_job: default master for the job's report
      origin: { kind: opts.temporal ? 'task' : 'consultation', from: coordinatorName || null, ...(consultMember ? { member: true } : {}) },   // hub event stream (/api/events); member: started by a member's turn
      ...(opts.bodyExtra || {}),   // temporal workers: { ephemeral: true, exclude_tools: [...] }
    };
    if (opts.tigerTeam) bodyObj.tiger_team = true;
    // Ask back: every consultation has an id (a continuation after an answer, or a queued run of one, keeps its own), so the consulted agent's turn can ask one question
    let askBackId = null;
    if (!opts.temporal && !opts.plainMessage && coordinatorName) {
      const abStore = askBackLib.getStore();
      askBackId = opts.consultId || abStore.continuationOf(coordinatorName, agentName, prompt) || askBackLib.newId();
      abStore.create(askBackId, { from: coordinatorName, to: agentName });
      bodyObj.origin = { ...bodyObj.origin, consultId: askBackId };
    }
    // a queued run for a linked agent: the person recorded when it was queued (hub-only field; none recorded = refused by the turn)
    if (opts.queuedRun && linkedRecord(agentName)) bodyObj.linked_person = opts.linkedPerson || { broken: true };
    if (opts.imageFiles && opts.imageFiles.length) bodyObj.image_files = opts.imageFiles;   // validated paths: the consulted turn gets them as imagePaths
    // Stop on the caller, or on this call's worker card, reaches the turn this starts (turnLinks)
    const callerTurn = (opts.queuedRun || opts.detached) ? null : (opts.callerTurn || (coordinatorName ? turnRegistry.get(coordinatorName) : null));
    const linkId = createTurnLink({ workerId, parentAgent: coordinatorName || null, queued: !!opts.queuedRun,
      parentTurnId: opts.queuedRun ? (opts.queuedTurnId || null) : (callerTurn ? callerTurn.turnId : null),
      project: consultProject, expectModel: opts.expectModel || null });
    const callStopped = () => !!(workerId && stoppedWorkers.has(String(workerId))) || !!(callerTurn && callerTurn.abortController.signal.aborted);
    // The owner paused this call (takeoverConsultation) to talk to the consulted agent first: the call is queued again at the front
    // with what was written so far, and its caller hears that (never "stopped"). A queued run stays queued with the note added.
    // True when it was handled; a caller that was stopped meanwhile still gets the stopped text.
    const pausedForOwnerHandled = (resolveFn, rejectFn) => {
      if (!workerId || !pausedForOwner.has(String(workerId))) return false;
      pausedForOwner.delete(String(workerId));
      const ownerRes = takeoverOwnerRes.get(String(workerId)); takeoverOwnerRes.delete(String(workerId));
      if (callStopped()) return false;
      const note = pausedNote(fullText);
      if (opts.queuedRun) {
        try { consultQueue.getConsultQueue().annotate(String(workerId).replace(/^queued-/, ''), note); } catch (e) { console.error(`[consultViaHub] pause note not kept: ${e.message}`); }
        rejectFn(Object.assign(new Error(`${agentName} paused this request to answer the owner first`), { busy: true }));
        return true;
      }
      let q;
      try { q = consultQueue.getConsultQueue().enqueue({ from: coordinatorName, to: agentName, prompt: prompt + note, keyPrompt: prompt, depth, turnId: callerTurn ? callerTurn.turnId : null, member: consultMember, front: true }); }
      catch (e) { q = { ok: false, reason: e.message }; }
      if (q.ok) {
        console.log(`[consultViaHub] ${agentName} paused the request from ${coordinatorName} for the owner - queued ${q.job.id} at the front`);
        resolveFn(`[QUEUED] "${agentName}" paused your request to answer the owner first; it resumes right after and the answer comes to you like any queued request (ticket ${q.job.id}).`);
      } else {
        const why = String(q.reason || 'it could not be queued');
        console.error(`[consultViaHub] pause of ${agentName}'s request from ${coordinatorName} failed: ${why}`);
        ownerSse(ownerRes, { type: 'takeover_failed', error: why });
        resolveFn(`[PAUSE FAILED] "${agentName}" was stopped to answer the owner first, but your request could not be queued again (${why}). Send it again later.`);
      }
      return true;
    };
    if (callStopped()) { pendingTurnLinks.delete(linkId); return resolve(stoppedText(agentName, '')); }   // each attempt (a retry too) checks first
    bodyObj.turn_link = linkId;
    const linkedSnap = linkedQueueSnapshot(agentName, coordinatorName);   // before the request: a 409 comes later, when the coordinator may be on another person's turn
    const body = JSON.stringify(bodyObj);
    let fullText = '';   // what the consulted turn has written so far (also read when the request fails)

    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      [hubAuthMod.SERVICE_HEADER]: hubAuthMod.SERVICE_TOKEN,   // loopback call by the hub itself (lib/auth identify)
    };

    const req = http.request({
      hostname: '127.0.0.1',
      port: HUB_PORT,
      path: '/api/chat/stream',
      method: 'POST',
      headers,
    }, (res) => {
      // Target agent is mid-turn: the hub answers 409 with a JSON body, not an event stream.
      // Say so, and name who is free, instead of resolving to an empty "(no response)".
      if (res.statusCode === 409) {
        res.resume();
        pendingTurnLinks.delete(linkId);
        (async () => {
          if (callStopped()) return resolve(stoppedText(agentName, ''));   // stopped: no stand-in, nothing queued
          if (opts.queuedRun) return reject(Object.assign(new Error(`${agentName} is busy`), { busy: true }));
          if (isQueueableConsult(agentName, coordinatorName, opts)) {
            { const heldText = await holdConsultForCall(agentName, prompt, coordinatorName, { depth, turnId: callerTurn ? callerTurn.turnId : null, member: consultMember, linkedSnap }); if (heldText) return resolve(heldText); }   // on a voice call: queued, no stand-in
            // Lost the race for a capacity agent: run a stand-in on the same model instead of queueing.
            const capacity = await isCapacityAgent(agentName);
            if (callStopped()) return resolve(stoppedText(agentName, ''));   // stopped during that check
            if (capacity) {
              try { return resolve(await standInFor(agentName, prompt, sseCtx, coordinatorName, { ...opts, callerTurn, outerWorkerId: workerId })); }
              catch (e) { return resolve(`[STAND-IN FAILED] "${agentName}" is busy and the temporary worker failed: ${e.message}`); }
            }
            if (handOffOfTurn(coordinatorName)) return resolve(HAND_OFF_NO_QUEUE(agentName, 'busy'));   // never queued from a hand-off (review r1)
            const q = consultQueue.getConsultQueue().enqueue({ from: coordinatorName, to: agentName, prompt, depth, turnId: callerTurn ? callerTurn.turnId : null, member: consultMember, linkedPerson: linkedPersonFromSnapshot(linkedSnap, coordinatorName) });
            if (q.ok) {
              console.log(`[consultViaHub] ${agentName} is busy (409) - queued ${q.job.id} from ${coordinatorName}${q.duplicate ? ' (already queued)' : ''}`);
              return resolve(consultQueue.queuedMessage(q.job, q.duplicate));
            }
            console.log(`[consultViaHub] ${agentName} is busy (409) - not queued: ${q.reason}`);
          }
          let roster = [];
          try { roster = workerPolicy.buildRoster(await peerAgents(coordinatorName), { selfName: coordinatorName, isActive: isAgentActive }); } catch {}
          console.log(`[consultViaHub] ${agentName} is busy (409) - told ${coordinatorName || 'caller'} who is free`);
          resolve(workerPolicy.busyMessage(agentName, roster));
        })();
        return;
      }

      // The target's own turn is running now (not a 409, not queued): a live consultation notes itself (lib/consult-live) so a restart can ask again
      if (typeof opts.onTurnStart === 'function' && res.statusCode >= 200 && res.statusCode < 300) { try { opts.onTurnStart(); } catch (e) { console.error(`[consult-live] not noted: ${e.message}`); } }
      let buffer = '';
      let turnError = null;   // typed failure the consulted turn reported (rate limit, overload, crash...)

      res.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop();

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const data = line.slice(6).trim();
          if (data === '[DONE]') continue;
          try {
            const parsed = JSON.parse(data);

            // Forward text deltas
            const content = parsed.choices?.[0]?.delta?.content;
            if (content) {
              fullText += content;
              if (typeof opts.onDelta === 'function') { try { opts.onDelta(content); } catch { /* the listener must never break the stream */ } }
              if (sseCtx && inline) {
                // Inline mode: stream as regular content directly into parent chat
                sendSSE(sseCtx, makeChunk(content));
              } else if (sseCtx && workerId) {
                sendSSE(sseCtx, makeChunk('', 'gateway', {
                  type: 'worker_text_delta',
                  worker_id: workerId,
                  agent: agentName,
                  text: content,
                }));
              }
            }

            // Forward tool events from the consulted agent
            const gw = parsed.gateway;
            if (gw && gw.type === 'turn_error') turnError = gw;
            if (gw && gw.type === 'turn_usage') {   // R24: a net turn's usage goes to its in-process caller only, never on to a page
              if (typeof opts.onUsage === 'function') { try { opts.onUsage(gw.usage); } catch { /* ignore */ } }
              continue;
            }
            if (gw && sseCtx) {
              if (inline) {
                // Inline mode: forward tool events directly (they render in the parent chat)
                if (gw.type === 'tool_start' || gw.type === 'tool_use' || gw.type === 'tool_result') {
                  sendSSE(sseCtx, makeChunk('', 'gateway', gw));
                }
                // Forward auto_model event so Tiger Team UI shows which model each agent used
                if (gw.type === 'auto_model') {
                  sendSSE(sseCtx, makeChunk('', 'gateway', { ...gw, agent: agentName }));
                }
                // Suppress worker_started/worker_completed/worker_text_delta events in inline mode
                // These would create separate tabs — we don't want that.
                // The nested agent's TEXT already flows through as regular content deltas above.
                // But nested worker text_delta won't have content in choices[0].delta.content —
                // they come as gateway events.  So we need to extract text from worker_text_delta:
                if (gw.type === 'worker_text_delta' && gw.text) {
                  sendSSE(sseCtx, makeChunk(gw.text));
                }
                // Forward nested tool events from workers so they show inline
                if (gw.type === 'worker_tool_start') {
                  sendSSE(sseCtx, makeChunk('', 'gateway', { type: 'tool_start', tool: gw.tool, tool_call_id: gw.tool_call_id }));
                } else if (gw.type === 'worker_tool_use') {
                  sendSSE(sseCtx, makeChunk('', 'gateway', { type: 'tool_use', tool: gw.tool, input: gw.input, tool_call_id: gw.tool_call_id }));
                } else if (gw.type === 'worker_tool_result') {
                  sendSSE(sseCtx, makeChunk('', 'gateway', { type: 'tool_result', output: gw.output, tool_call_id: gw.tool_call_id }));
                }
                // Forward Tiger Team structured events (dispatch, complete, etc.)
                if (gw.type && gw.type.startsWith('tt_')) {
                  sendSSE(sseCtx, makeChunk('', 'gateway', gw));
                }
              } else if (workerId) {
                if (gw.type === 'tool_start') {
                  sendSSE(sseCtx, makeChunk('', 'gateway', {
                    type: 'worker_tool_start',
                    worker_id: workerId,
                    tool: gw.tool,
                    tool_call_id: gw.tool_call_id,
                  }));
                } else if (gw.type === 'tool_use') {
                  sendSSE(sseCtx, makeChunk('', 'gateway', {
                    type: 'worker_tool_use',
                    worker_id: workerId,
                    tool: gw.tool,
                    input: gw.input,
                    tool_call_id: gw.tool_call_id,
                  }));
                } else if (gw.type === 'tool_result') {
                  sendSSE(sseCtx, makeChunk('', 'gateway', {
                    type: 'worker_tool_result',
                    worker_id: workerId,
                    output: gw.output,
                    tool_call_id: gw.tool_call_id,
                  }));
                } else {
                  // Forward all other gateway events (worker_started, worker_completed,
                  // tiger_team_*, etc.) directly to the parent stream
                  sendSSE(sseCtx, makeChunk('', 'gateway', gw));
                }
              }
            }
          } catch {}
        }
      });

      res.on('end', () => {
        if (pausedForOwnerHandled(resolve, reject)) return;
        if (workerId && stoppedWorkers.has(String(workerId))) return resolve(stoppedText(agentName, fullText));   // the owner stopped it
        if (turnError) {
          // The consulted turn failed in a way the pacing layer should see (retry / serialize), not prose.
          const err = new Error(String(turnError.message || turnError.kind || 'turn failed').slice(0, 300));
          err.pacing = { kind: turnError.kind || 'error', retryAfterMs: turnError.retryAfterMs || null, ...(turnError.help ? { help: String(turnError.help).slice(0, 900) } : {}) };
          err.partialText = fullText;
          return reject(err);
        }
        if (askBackId) {   // the consulted agent asked its one question: it goes back to the caller instead of the closing line, and the answer timer starts
          const abStore = askBackLib.getStore();
          // waiting: the caller is inside its consult_agent call (the question is that call's result). A queued run or a detached one is not:
          // its result, the question text, is mailed to the caller by the consult queue (consult-queue drain -> mailbox -> deliverMailboxes).
          const asked = abStore.takeQuestion(askBackId, { waiting: !(opts.queuedRun || opts.detached) });
          if (asked) return resolve(askBackLib.questionText({ to: asked.to, id: asked.id, question: asked.question, minutes: asked.minutes }));
          abStore.finish(askBackId);
        }
        resolve(fullText || '(no response)');
      });
      res.on('error', reject);
    });

    req.on('error', (e) => {
      pendingTurnLinks.delete(linkId);
      if (pausedForOwnerHandled(resolve, reject)) return;
      if (callStopped()) return resolve(stoppedText(agentName, fullText));   // stopped meanwhile: no retry
      if (e.message === 'Tiger Team stopped by user') return resolve(fullText || '(stopped by user)');
      // Network errors on localhost self-call - retry
      if (isRetryableLocalError(e) && !opts._retryCount) {
        console.log(`[consultViaHub] Network error for ${agentName}: ${e.message} — retrying in 2s`);
        setTimeout(() => {
          consultViaHub(agentName, prompt, workerId, sseCtx, coordinatorName, { ...opts, _retryCount: 1 })
            .then(resolve).catch(reject);
        }, 2000);
        return;
      }
      reject(e);
    });
    req.write(body);
    req.end();

    // Wire up abort signal to destroy the HTTP request
    if (opts.signal) {
      opts.signal.addEventListener('abort', () => {
        req.destroy(new Error('Tiger Team stopped by user'));
      }, { once: true });
    }
  });
}

// ── Worker Management ───────────────────────────────────────────────────

/**
 * ⏹ Stop on a worker card: ends that one call. A running consultation, temporary worker or stand-in is stopped as its own
 * Stop would stop it (with whatever it started); a call still waiting for its agent never starts. Callers who are not
 * admins may stop only calls of an agent they can use: the caller (opts.agent) or the worker itself.
 */
function cancelWorker(workerId, opts = {}) {
  const id = String(workerId || '');
  if (!id) return { success: false, status: 400, error: 'worker id required' };
  const mayStop = (w) => !!opts.admin || (!!opts.agent && (w.parentAgent === opts.agent || w.agent === opts.agent));
  for (const [ac, l] of turnLinks) {
    if (l.workerId !== id) continue;
    if (!mayStop(l)) return { success: false, status: 403, error: 'not a call of your agent' };
    return { success: true, stopped: 'running', turns: stopLinkedTurn(ac, l) };
  }
  const p = pendingConsults.get(id);
  if (p) {
    if (!mayStop(p)) return { success: false, status: 403, error: 'not a call of your agent' };
    noteStoppedWorker(id);
    let turns = 0;
    for (const d of p.delegates) { const r = cancelWorker(d, { admin: true }); turns += r.turns || 0; }   // a stand-in running it
    return { success: true, stopped: 'waiting', turns };
  }
  const worker = activeWorkers.get(id);
  if (!worker) return { success: false, status: 404, error: 'not running' };
  worker.status = 'cancelled';
  if (worker.abortController) worker.abortController.abort();
  return { success: true };
}

function getActiveWorkers() {
  const workers = [];
  for (const [id, w] of activeWorkers) {
    workers.push({
      id,
      agent: w.agentName,
      description: w.description || '',
      status: w.status,
      elapsed: Math.floor((Date.now() - w.startedAt) / 1000),
    });
  }
  return workers;
}

// ── Tiger Team Orchestration (Backend Led Mode) ─────────────────────────

/**
 * Run a Tiger Team session server-side.
 * The coordinator agent gets the objective and can dispatch tasks to participants.
 * Each round: coordinator speaks, we parse dispatch instructions, run workers, feed results back.
 * SSE events are forwarded so the frontend renders turns visually.
 */
// ── Tiger Team Shared State ─────────────────────────────────────────────────
// Stores objective + accumulated findings per active Tiger Team session
// so participants receive full context, not just the coordinator's dispatch prompt.
const activeTigerTeams = new Map();
// Maps coordinator agent name → tigerTeamId for lookup during consult_agent dispatch
const coordinatorToTigerTeam = new Map();

async function runTigerTeam(args, sseRes, callingAgent) {
  const { objective, coordinator, participants, context, challenger, challengerDirective, directives } = args;
  const maxRounds = args.resumeId ? args.maxRounds : normalizeMaxRounds(args.max_rounds, 5, 20);

  // Validate agents exist
  const allAgents = await getAgents();
  const agentMap = new Map(allAgents.map(a => [a.name, a]));
  
  if (!agentMap.has(coordinator)) {
    return `Error: Coordinator agent "${coordinator}" not found. Available: ${allAgents.map(a => a.name).join(', ')}`;
  }
  for (const p of (participants || [])) {
    if (!agentMap.has(p)) {
      return `Error: Participant agent "${p}" not found. Available: ${allAgents.map(a => a.name).join(', ')}`;
    }
  }

  const coordDisplay = agentMap.get(coordinator).display || coordinator;
  const participantNames = participants.map(p => agentMap.get(p).display || p);

  // Register Tiger Team shared state so participants get full context
  const tigerTeamId = args.resumeId || `tiger-team-${Date.now()}-${require('crypto').randomBytes(3).toString('hex')}`;
  const abortController = new AbortController();
  // Only Stop ends a team: a page that closed or dropped (session.res gone) leaves it running.
  if (args.session?.stopped) abortController.abort();
  const previousState = args.resumeId ? getTigerTeamState(args.resumeId) : null;
  if (previousState?.executing) throw new Error('Tiger Team is still running');
  activeTigerTeams.set(tigerTeamId, {
    objective,
    context: context || '',
    coordinator,
    participants,
    challenger: challenger || '',
    challengerDirective: challengerDirective || '',
    directives: directives || {},
    findings: [], // Accumulated participant results
    dispatchCount: 0, // Turn counter for Led mode
    maxRounds,
    session: args.session || null, // Reference to server.js session for user injection
    finalResult: null, // Stored on completion for "continue" functionality
    completedAt: null,
    ...(previousState || {}),
    id: tigerTeamId, mode: 'led', status: 'running', error: null, stopReason: null,
    executing: true, completedAt: null, session: args.session || null,
    abortController,
  });
  ttBindStream(sseRes, tigerTeamId);
  ttRecovery.attachSession(activeTigerTeams.get(tigerTeamId), args.session);
  if (args.session) args.session.tigerTeamId = tigerTeamId;
  // The team folder: the one place every member can open, sandboxed or not (share/common/tiger-teams/<id>).
  const teamFolder = activeTigerTeams.get(tigerTeamId).teamFolder || ttLive.ensureTeamFolder(tigerTeamId);
  activeTigerTeams.get(tigerTeamId).teamFolder = teamFolder;
  try { checkpointTeam(tigerTeamId); } catch (e) {
    const state = activeTigerTeams.get(tigerTeamId);
    state.executing = false; state.completedAt = Date.now(); state.status = 'blocked'; state.error = e.message;
    throw e;
  }
  coordinatorToTigerTeam.set(coordinator, tigerTeamId);

  // Emit Tiger Team started event
  if (sseRes) {
    const challengerDisplay = challenger && agentMap.has(challenger) ? (agentMap.get(challenger).display || challenger) : '';
    sendSSE(sseRes, makeChunk('', 'gateway', {
      type: 'tt_started',
      tiger_team_id: tigerTeamId,
      coordinator: coordinator,
      coordinator_display: coordDisplay,
      participants: participants,
      participant_names: participantNames,
      challenger: challenger || '',
      challenger_display: challengerDisplay,
      objective: objective.slice(0, 500),
      max_rounds: maxRounds,
    }));
    if (!args.resumeId) {
      const note = ttClaudeApiNote([coordinator, ...participants, ...(challenger && agentMap.has(challenger) ? [challenger] : [])].map(n => ({ display: agentMap.get(n).display || n, model: agentMap.get(n).model })));
      if (note) sendSSE(sseRes, makeChunk('', 'gateway', { type: 'tt_notice', message: note }));
    }
  }

  // Build the coordinator's initial prompt
  const hasParticipants = participants.length > 0;
  const directivesNote = directives && Object.keys(directives).length > 0
    ? `\n\n**PARTICIPANT DIRECTIVES (set by user):**\n${Object.entries(directives).filter(([k]) => participants.includes(k)).map(([k, v]) => `- **${agentMap.get(k)?.display || k}**: ${v}`).join('\n')}`
    : '';
  const teamSection = hasParticipants
    ? `**YOUR TEAM (available participant agents):**
${participants.map((p, i) => `- ${participantNames[i]} (slug: ${p}) — ${agentMap.get(p).display || p}`).join('\n')}${directivesNote}

**HOW TO DISPATCH WORK:**
To assign a task to a participant, use the consult_agent tool with their slug as the agent name.  Several consult_agent calls in one message run at the same time, and you get every result back.  If a member fails or stays busy, its result says so: carry on with the rest of the team, do that part yourself, or try it once more.`
    : `**SOLO MODE:** No participant agents assigned.  You are working alone.  Use your tools directly to investigate the objective.  Participants may be added mid-session.`;
  // Members may be sandboxed: they cannot see the coordinator's own folders, only their own spaces and the team folder.
  const folderSection = teamFolder
    ? `**TEAM FOLDER:** ${teamFolder}\nEvery team member can read and write this folder, including members that run in a sandbox.  Put every file the team must read or edit here (drafts, data, notes), and give members the full path.  Members cannot see your own Files folder or workspace, so a file saved anywhere else is invisible to them.`
    : `**SHARED FILES:** No team folder could be created.  Members may run in a sandbox and cannot see your folders: paste what they need into the task itself.`;

  const coordPrompt = `You are leading a Tiger Team investigation.

**OBJECTIVE:** ${objective}
${context ? `\n**ADDITIONAL CONTEXT:** ${context}` : ''}

${teamSection}

${folderSection}

**YOUR ROLE AS LEADER:**
1. Analyze the objective and break it into tasks
2. ${hasParticipants ? '**You are BOTH leader AND the most skilled contributor.**  You were chosen as coordinator because of your domain expertise.  Reserve the most important, high-judgment tasks for yourself and use your tools directly.  Delegate supporting/parallel work to participants via consult_agent.' : 'Use your tools to investigate directly.'}
3. ${hasParticipants ? '**CRITICALLY: Read and consider participant feedback carefully.**  Each participant will provide findings AND their perspective on the overall approach.  They may suggest new directions, flag issues with your strategy, or offer ideas you haven\'t considered.' : 'Work methodically through the problem, saving findings as you go.'}
4. ${hasParticipants ? '**Adjust course based on team input.**  If a participant raises a valid concern or suggests a better approach, adapt your plan.  Launch new efforts if warranted.  This is a TEAM effort - not a one-way command chain.' : 'Adjust your approach as you discover new information.'}
5. ${hasParticipants ? 'Synthesize results from all participants AND your own direct findings' : 'Synthesize your findings'}
6. When you have enough information, provide your final analysis
7. ${maxRounds > 0 ? `You have up to ${maxRounds} rounds of thinking` : 'There is no fixed number of rounds: you decide when the work is done; finish as soon as the objective is met.  Use as many rounds of thinking as you need'}${hasParticipants ? ', dispatching, AND doing your own direct work' : ''}
8. If you feel the objective is NOT fully met and you need more time, call the \`request_additional_rounds\` tool with a justification.  The user will be asked to approve.  If approved, you will be reconvened to continue.

${hasParticipants ? '**WORK SPLIT:** Do the hardest, most important tasks yourself (you are the domain expert).  Delegate data gathering, supporting research, and parallel investigations to participants.  This is a collaborative investigation where YOU are the lead contributor, not just a project manager.' : 'Work thoroughly and save your progress.'}

**IMPORTANT:** Begin your response by briefly stating the objective and your plan of attack in 2-3 sentences BEFORE making any tool calls.  The war room audience needs to see your thinking.${hasParticipants ? '  Then dispatch tasks to your team.' : '  Then begin your investigation.'}`;

  console.log(`[tiger-team] Starting: coordinator=${coordinator}, participants=[${participants.join(',')}], max_rounds=${maxRounds}`);
  console.log(`[tiger-team] Objective: ${objective.slice(0, 100)}...`);

  try {
    // Emit coordinator started event
    if (sseRes) {
      sendSSE(sseRes, makeChunk('', 'gateway', {
        type: 'tt_coordinator_start',
        agent: coordinator,
        agent_display: coordDisplay,
      }));
    }

    // Run the coordinator in INLINE mode — all output streams directly into the calling agent's chat
    const workerId = `${tigerTeamId}-coord`;

    // depth 0 so coordinator can use consult_agent (participants run at depth 1, can't go deeper)
    let result = await consultViaHub(coordinator, coordPrompt, workerId, sseRes, callingAgent, {
      consultationDepth: 0,
      tigerTeam: true, tigerTeamId: tigerTeamId,
      inline: true, ttRole: 'coordinator',
      signal: abortController.signal,
    });

    // ── CHALLENGER CRITIQUE STEP ──
    // If a challenger agent is configured, run it against the coordinator's final output
    if (challenger && agentMap.has(challenger) && result && result.length > 100) {
      const challengerDisplay = agentMap.get(challenger).display || challenger;
      console.log(`[tiger-team] Running challenger critique: ${challenger} (${challengerDisplay})`);

      const challengerWorkerId = `${tigerTeamId}-challenger`;
      // Emit challenger start event
      if (sseRes) {
        sendSSE(sseRes, makeChunk('', 'gateway', {
          type: 'tt_dispatch',
          agent: challenger,
          agent_display: challengerDisplay,
          task: 'Post-report adversarial critique',
          call_key: challengerWorkerId, role: 'challenger',
          round: (activeTigerTeams.get(tigerTeamId) || {}).curRound || 0, turn: (activeTigerTeams.get(tigerTeamId) || {}).curRound || 0, max_rounds: maxRounds,
        }));
      }

      const challengerPrompt = `You are the designated CHALLENGER for a Tiger Team investigation.  Your job is adversarial critique - tear the final report apart.

**ORIGINAL OBJECTIVE:** ${objective}
${challengerDirective ? `\n**USER DIRECTIVE FOR YOU:**\n${challengerDirective}\n` : ''}${teamFolder ? `**TEAM FOLDER:** ${teamFolder} (the files the report refers to are here; you can read them)\n` : ''}
**COORDINATOR'S FINAL REPORT:**
${result.slice(0, 15000)}

**YOUR TASK:**
1. Identify material GAPS - what questions remain unanswered?  What data wasn't gathered?
2. Identify logical FLAWS - where are conclusions unsupported by evidence?
3. Identify BLIND SPOTS - what alternative explanations weren't considered?
4. Rate overall completeness: SUFFICIENT or INSUFFICIENT

If you rate INSUFFICIENT, list the specific items that need addressing (max 5).
If you rate SUFFICIENT, briefly explain why the report adequately covers the objective.

Be ruthless.  Do not be polite.  The goal is quality, not feelings.`;

      let challengerResult = null;
      try {
        challengerResult = await consultViaHub(challenger, challengerPrompt, challengerWorkerId, sseRes, callingAgent, {
          consultationDepth: 1,
          tigerTeam: true, tigerTeamId,
          inline: true, ttRole: 'challenger',
          autoModelContext: 'challenger',
          signal: abortController.signal,
        });
      } catch (e) {
        // The review is the run's last step: a challenger that cannot review ends the run unfinished, its card says
        // why, and Resume runs only the review again (the report above is kept and is not redone).
        if (ttMustStop(e, abortController.signal)) throw e;
        const why = ttMemberFailureWhy(e, challenger, agentMap.get(challenger).model);
        console.log(`[tiger-team] ${tigerTeamId}: challenger ${challenger} failed (${String(e.message || e).slice(0, 160)}); the run stops for a Resume`);
        if (sseRes) sendSSE(sseRes, makeChunk('', 'gateway', { type: 'tt_dispatch_failed', agent: challenger, agent_display: challengerDisplay, call_key: challengerWorkerId, error: why.slice(0, 600) }));
        throw Object.assign(new Error(`The challenger (${challengerDisplay}) could not review the report. ${why} The report is above; Resume runs only the review again.`), { code: e.code, pacing: e.pacing });
      }

      // Emit challenger complete
      if (sseRes && challengerResult !== null) {
        sendSSE(sseRes, makeChunk('', 'gateway', {
          type: 'tt_dispatch_complete',
          agent: challenger,
          agent_display: challengerDisplay,
          call_key: challengerWorkerId,
          result_length: challengerResult?.length || 0,
        }));
      }

      // Check if challenger rated INSUFFICIENT - if so, give coordinator one more round
      const isInsufficient = challengerResult && /\bINSUFFICIENT\b/i.test(challengerResult);
      if (isInsufficient) {
        console.log(`[tiger-team] Challenger rated INSUFFICIENT - giving coordinator one more round`);

        if (sseRes) {
          sendSSE(sseRes, makeChunk('', 'gateway', {
            type: 'tt_coordinator_start',
            agent: coordinator,
            agent_display: coordDisplay,
          }));
        }

        const addressPrompt = `The challenger agent (${challengerDisplay}) has reviewed your final report and rated it INSUFFICIENT.

**CHALLENGER'S CRITIQUE:**
${challengerResult.slice(0, 8000)}

**YOUR TASK:** Address the specific gaps and flaws identified above.  You have one additional round.  Use your tools and team to fill the gaps, then produce an UPDATED final synthesis that incorporates the missing pieces.

Do NOT repeat your entire original report - focus on the new findings and an updated conclusion.`;

        // the promised extra round must not be refused by the round limit: grant it one bonus round
        // Granted once per challenge: a Resume that replays this step must not add another round (bonusFor is saved with the team).
        { const t = activeTigerTeams.get(tigerTeamId); if (t && t.bonusFor !== challengerWorkerId) { t.bonusRounds = (t.bonusRounds || 0) + 1; t.bonusFor = challengerWorkerId; checkpointTeam(tigerTeamId); } }
        const addressWorkerId = `${tigerTeamId}-coord-address`;
        const addressResult = await consultViaHub(coordinator, addressPrompt, addressWorkerId, sseRes, callingAgent, {
          consultationDepth: 0,
          tigerTeam: true, tigerTeamId: tigerTeamId,
          inline: true, ttRole: 'coordinator',
          signal: abortController.signal,
        });

        // Append the address result to the overall result
        result = result + '\n\n--- UPDATED (Post-Critique) ---\n' + (addressResult || '');
      }
    }

    if (abortController.signal.aborted) throw ttRecovery.abortError();
    console.log(`[tiger-team] Completed: ${result.length} chars from coordinator`);

    // Preserve Tiger Team state for "continue" functionality (don't delete)
    const ttState = activeTigerTeams.get(tigerTeamId);
    if (ttState) {
      ttState.finalResult = result;
      ttState.status = 'completed'; ttState.executing = false;
      ttState.completedAt = Date.now();
      // Capture coordinator's own output in plain transcript
      if (!ttState.plainTranscript) ttState.plainTranscript = '';
      ttState.plainTranscript += `\n\n--- ${coordDisplay} (Coordinator) ---\n${result}`;
    }
    checkpointTeam(tigerTeamId);
    coordinatorToTigerTeam.delete(coordinator);

    // Emit completion event
    if (sseRes) {
      sendSSE(sseRes, makeChunk('', 'gateway', {
        type: 'tt_complete',
        coordinator: coordinator,
        coordinator_display: coordDisplay,
        result_length: result.length,
      }));
    }

    // Return a structured result for the tool response
    return `Tiger Team investigation complete.  The full output was streamed inline above.`;

  } catch (e) {
    console.error(`[tiger-team] Error: ${e.message}`);
    // DO NOT delete Tiger Team state - preserve it for recovery/continuation
    const ttState = activeTigerTeams.get(tigerTeamId);
    // A Stop says so in plain words, not as the aborted request's "This operation was aborted".
    const message = abortController.signal.aborted && ttState?.stopReason !== 'disconnect' ? 'Stopped.' : e.message;
    if (ttState) {
      ttState.error = message;
      ttState.completedAt = Date.now();
      ttState.executing = false;
      ttState.status = ttState.stopReason === 'disconnect' ? 'interrupted' :
        (abortController.signal.aborted ? 'stopped' : (ttRecovery.classify(e) === 'blocked' ? 'blocked' : 'interrupted'));
      checkpointTeam(tigerTeamId);
    }
    coordinatorToTigerTeam.delete(coordinator);
    if (sseRes) {
      sendSSE(sseRes, makeChunk('', 'gateway', {
        type: 'tt_interrupted',
        tiger_team_id: tigerTeamId, status: activeTigerTeams.get(tigerTeamId)?.status,
        message,
      }));
    }
    return `Tiger Team failed: ${message}`;
  }
}

/**
 * Continue a completed Tiger Team with a new user directive.
 * Reconvenes the same coordinator + participants with all accumulated findings.
 */
async function continueTigerTeam(tigerTeamId, userDirective, sseRes, resuming = false) {
  const ttState = getTigerTeamState(tigerTeamId);
  if (!ttState) {
    return 'Error: Tiger Team session not found or expired.';
  }
  if (ttState.executing || !ttState.completedAt) {
    return 'Error: Tiger Team is still running.  Use the inject endpoint to send messages mid-run.';
  }

  ttRecovery.requireReconciled(ttState);
  ttBindStream(sseRes, tigerTeamId);
  ttState.executing = true;
  ttState.status = 'running'; ttState.error = null; ttState.stopReason = null;
  ttState.abortController = new AbortController();
  ttState.teamFolder ||= ttLive.ensureTeamFolder(tigerTeamId);   // teams from before the team folder get one now
  if (!resuming) {
    ttState.round = 0; ttState.curRound = 0; ttState.bonusRounds = 0; ttState.bonusFor = null;   // a Continue is a new set of rounds (a Resume of one keeps its count)
    ttState.continuation = { message: userDirective, workerId: 'continue-' + require('crypto').randomUUID() };
    (ttState.userDirectives ||= []).push({ kind: 'followup', message: userDirective, at: new Date().toISOString() });
  }
  const { objective, context, coordinator, participants, findings, plainTranscript } = ttState;
  try {
  checkpointTeam(tigerTeamId);
  
  // Store continuation directive so participants can see it too
  ttState.continuationDirective = userDirective;

  const allAgents = await getAgents();
  const agentMap = new Map(allAgents.map(a => [a.name, a]));
  const coordDisplay = agentMap.get(coordinator)?.display || coordinator;
  const participantNames = participants.map(p => agentMap.get(p)?.display || p);

  // Reset state for continuation
  ttState.completedAt = null;
  ttState.finalResult = null;
  coordinatorToTigerTeam.set(coordinator, tigerTeamId);

  // Build prior work context - use full transcript, no cap
  let priorWorkSection;
  if (plainTranscript && plainTranscript.length > 100) {
    priorWorkSection = `**DETAILED PRIOR WORK (full transcript of previous session):**
${plainTranscript.length > 40000 ? '[Context preview only.  The full record is preserved in read_tiger_team_archive.]\n' + plainTranscript.slice(-40000) : plainTranscript}`;
  } else if (findings.length > 0) {
    priorWorkSection = `**PRIOR FINDINGS FROM THE TEAM:**
${findings.map(f => `- **${f.agent}**: ${f.summary}`).join('\n')}`;
  } else {
    priorWorkSection = '**PRIOR FINDINGS:** (none captured - this may be a fresh continuation)';
  }

  const hasParticipants = participants.length > 0;
  const continuePrompt = `You are CONTINUING a Tiger Team investigation that previously completed.

**ORIGINAL OBJECTIVE:** ${objective}
${context ? `\n**ORIGINAL CONTEXT:** ${context}` : ''}

${priorWorkSection}

**DURABLE EVIDENCE:** Use read_tiger_team_archive to retrieve the complete call index, original prompts, tool arguments, full results and raw artifacts.  It includes interrupted work not yet in the transcript.  Page using next_offset until null.  Do not rerun work when the archived evidence answers the question.

**PRIOR USER DIRECTIVES (historical context, not new instructions):**
${JSON.stringify(ttState.userDirectives || [])}

**NEW DIRECTIVE FROM USER:**
${userDirective}

${hasParticipants ? `**YOUR TEAM (available participant agents):**
${participants.map((p, i) => `- ${participantNames[i]} (slug: ${p})`).join('\n')}

**HOW TO DISPATCH WORK:**
To assign a task to a participant, use the consult_agent tool with their slug as the agent name.  Several consult_agent calls in one message run at the same time.  By default, delegate tasks to your team rather than doing everything yourself.  However, if the user's directive tells you to handle something directly, do so.  You have full tool access either way.  If a member fails or stays busy, its result says so: carry on without it, do that part yourself, or try it once more.` : `**SOLO MODE:** No participant agents assigned.  Use your tools directly.`}

${ttState.teamFolder ? `**TEAM FOLDER:** ${ttState.teamFolder}\nEvery team member can read and write this folder, including members in a sandbox.  Put every file the team must read or edit here and give members the full path; members cannot see your own Files folder or workspace.` : `**SHARED FILES:** Members may run in a sandbox and cannot see your folders: paste what they need into the task itself.`}

**INSTRUCTIONS:**
1. The user has reviewed prior results and wants you to continue.  Follow their directive above.
2. ${hasParticipants ? '**You are the lead contributor AND coordinator.**  You were chosen for your domain expertise - do the most important, high-judgment work yourself using your tools directly.  Delegate supporting research and parallel tasks to participants via consult_agent.  If the user asks you to handle something directly, absolutely do so.' : 'Use your tools directly to continue the investigation.'}
3. Consider all prior findings as your starting point - do not re-do work already completed.
4. Begin by briefly stating your plan for this continuation, then ${hasParticipants ? 'execute - mix direct work with delegation as appropriate' : 'begin working'}.`;

  console.log(`[tiger-team] Continuing ${tigerTeamId}: "${userDirective.slice(0, 80)}..."`);

  if (sseRes) {
    // The owner's new directive is part of the team's history: a page that replays the team draws it.
    if (!resuming) sendSSE(sseRes, makeChunk('', 'gateway', { type: 'tt_user_message', kind: 'continuation', message: userDirective, target: 'team' }));
    sendSSE(sseRes, makeChunk('', 'gateway', {
      type: 'tt_started',
      tiger_team_id: tigerTeamId,
      coordinator,
      coordinator_display: coordDisplay,
      participants,
      participant_names: participantNames,
      objective: `CONTINUATION: ${userDirective.slice(0, 400)}`,
      continued_from: tigerTeamId,
      max_rounds: ttState.maxRounds,
    }));
    sendSSE(sseRes, makeChunk('', 'gateway', {
      type: 'tt_coordinator_start',
      agent: coordinator,
      agent_display: coordDisplay,
    }));
  }

    const workerId = ttState.continuation.workerId;
    if (!ttState.continuation.prompt) { ttState.continuation.prompt = continuePrompt; checkpointTeam(tigerTeamId); }
    const result = await consultViaHub(coordinator, ttState.continuation.prompt, workerId, sseRes, 'tiger-team-ui', {
      consultationDepth: 0,
      tigerTeam: true, tigerTeamId: tigerTeamId,
      inline: true, ttRole: 'coordinator',
      signal: ttState.abortController.signal,
    });

    if (ttState.abortController.signal.aborted) throw ttRecovery.abortError();
    // Update state
    ttState.finalResult = result;
    ttState.status = 'completed'; ttState.executing = false;
    ttState.completedAt = Date.now();
    // Append continuation work to plainTranscript for future continuations
    if (!ttState.plainTranscript) ttState.plainTranscript = '';
    ttState.plainTranscript += `\n\n--- ${coordDisplay} (Continuation) ---\n${result}`;
    coordinatorToTigerTeam.delete(coordinator);

    checkpointTeam(tigerTeamId);
    if (sseRes) {
      sendSSE(sseRes, makeChunk('', 'gateway', {
        type: 'tt_complete',
        coordinator,
        coordinator_display: coordDisplay,
        result_length: result.length,
      }));
    }

    console.log(`[tiger-team] Continuation complete: ${result.length} chars`);
    return result;
  } catch (e) {
    console.error(`[tiger-team] Continuation error: ${e.message}`);
    coordinatorToTigerTeam.delete(coordinator);
    const message = ttState.abortController.signal.aborted && ttState.stopReason !== 'disconnect' ? 'Stopped.' : e.message;
    ttState.completedAt = Date.now();
    ttState.executing = false; ttState.error = message;
    ttState.status = ttState.stopReason === 'disconnect' ? 'interrupted' : (ttState.abortController.signal.aborted ? 'stopped' : (ttRecovery.classify(e) === 'blocked' ? 'blocked' : 'interrupted'));
    checkpointTeam(tigerTeamId);
    if (sseRes) {
      sendSSE(sseRes, makeChunk('', 'gateway', { type: 'tt_interrupted', tiger_team_id: tigerTeamId, status: ttState.status, message }));
    }
    return `Continuation failed: ${message}`;
  }
}

/**
 * Get active/completed Tiger Team state (for API).
 */
function getTigerTeamState(tigerTeamId) {
  if (!activeTigerTeams.has(tigerTeamId)) {
    const saved = ttStore.read(tigerTeamId);
    if (saved) activeTigerTeams.set(tigerTeamId, ttRecovery.restore(saved));
  }
  return activeTigerTeams.get(tigerTeamId) || null;
}

const resumingTeams = new Set();
async function resumeTigerTeam(id, res, session) {
  if (resumingTeams.has(id)) throw new Error('Tiger Team is already resuming');
  const state = getTigerTeamState(id);
  if (!state || state.executing || !state.completedAt) throw new Error('Tiger Team missing or still running');
  ttRecovery.requireReconciled(state);
  resumingTeams.add(id);
  try {
    ttRecovery.attachSession(state, session || state.session);
    if (state.continuation) return await continueTigerTeam(id, state.continuation.message, res, true);
    if (state.mode === 'roundtable') return await runRoundtable({ ...state, max_rounds: state.maxRounds, resumeId: id, session }, res);
    return await runTigerTeam({ ...state, max_rounds: state.maxRounds, resumeId: id, session }, res, 'tiger-team-ui');
  } finally { resumingTeams.delete(id); }
}

/**
 * Reconstitute a Tiger Team from saved data so it can be continued.
 */
function reconstituteTigerTeam(tigerTeamId, saved) {
  if (activeTigerTeams.has(tigerTeamId)) return;
  const { objective, context, coordinator, participants, findings, plainTranscript } = saved;
  activeTigerTeams.set(tigerTeamId, {
    objective,
    context: context || '',
    coordinator,
    participants,
    findings: findings || [],
    plainTranscript: plainTranscript || '',
    dispatchCount: 0,
    maxRounds: 5,
    ...saved, id: tigerTeamId, status: saved.status || 'interrupted', executing: false,
    session: null,
    finalResult: null,
    completedAt: Date.now(), // Mark as completed so continueTigerTeam accepts it
    abortController: new AbortController(),
  });
  coordinatorToTigerTeam.set(coordinator, tigerTeamId);
}

/**
 * Stop a running Tiger Team by aborting its AbortController.
 * Pass null/undefined to stop ALL running Tiger Teams.
 */
function stopTigerTeam(tigerTeamId, reason = 'user') {
  let stopped = false;
  for (const [id, state] of activeTigerTeams) {
    if (tigerTeamId && id !== tigerTeamId) continue;
    if (!state.completedAt && state.abortController) {
      state.stopReason = reason; state.status = 'stopping';
      state.abortController.abort();
      checkpointTeam(id);
      console.log(`[tiger-team] Stopped: ${id}`);
      stopped = true;
    }
  }
  // Clean coordinator map
  for (const [coordName, ttId] of coordinatorToTigerTeam) {
    const state = activeTigerTeams.get(ttId);
    if (state && state.completedAt) {
      coordinatorToTigerTeam.delete(coordName);
    }
  }
  return stopped;
}

/**
 * Update participants list for the active Tiger Team.
 * Returns true if successful, false if no active TT found.
 */
function updateTigerTeamParticipants(newParticipants, tigerTeamId = null) {
  for (const [id, state] of activeTigerTeams) {
    if (tigerTeamId && id !== tigerTeamId) continue;   // the page names its own team; without a name, the first running one (old pages)
    if (!state.completedAt) {
      (state.rosterHistory ||= []).push({ at: new Date().toISOString(), previous: state.participants || [], participants: newParticipants });
      state.participants = newParticipants;
      console.log(`[tiger-team] Participants updated: ${newParticipants.join(', ')}`);
      checkpointTeam(id);
      return true;
    }
  }
  return false;
}

/**
 * List all Tiger Team sessions (active and recently completed).
 */
function listTigerTeams() {
  const combined = new Map(ttStore.list().map(saved => [saved.id, ttRecovery.restore(saved)]));
  for (const [id, state] of activeTigerTeams) combined.set(id, state);
  const teams = [];
  for (const [id, state] of combined) {
    teams.push({
      id,
      objective: state.objective.slice(0, 200),
      coordinator: state.coordinator,
      participants: state.participants,
      findings_count: state.findings.length,
      status: state.status, error: state.error || null,
      completed: state.status === 'completed',
      completed_at: state.completedAt ? new Date(state.completedAt).toISOString() : null,
    });
  }
  return teams;
}

// Prune completed Tiger Teams older than 2 hours
setInterval(() => {
  const TWO_HOURS = 2 * 60 * 60 * 1000;
  for (const [id, state] of activeTigerTeams) {
    if (state.completedAt && Date.now() - state.completedAt > TWO_HOURS) {
      activeTigerTeams.delete(id);
      console.log(`[tiger-team] Pruned expired session: ${id}`);
    }
  }
}, 5 * 60 * 1000).unref(); // Check every 5 min; unref: never keeps the process alive on its own

// ── Roundtable Mode ─────────────────────────────────────────────────────

/**
 * Run a Roundtable discussion.  All agents take turns responding to a shared
 * discussion thread.  Each agent sees the full conversation history so far.
 * 1 round = each agent speaks once.
 */
async function runRoundtable(args, sseRes) {
  const { objective, coordinator, participants, context } = args;
  const maxRounds = args.resumeId ? args.maxRounds : Math.min(args.max_rounds || 3, 15);
  const allParticipants = [coordinator, ...participants];

  const allAgents = await getAgents();
  const agentMap = new Map(allAgents.map(a => [a.name, a]));

  // Validate
  for (const p of allParticipants) {
    if (!agentMap.has(p)) {
      if (sseRes) {
        sendSSE(sseRes, makeChunk('', 'gateway', { type: 'tt_error', message: `Agent "${p}" not found` }));
      }
      return;
    }
  }

  const displayNames = allParticipants.map(p => agentMap.get(p).display || p);

  const tigerTeamId = args.resumeId || 'roundtable-' + require('crypto').randomUUID();
  const previous = args.resumeId ? getTigerTeamState(tigerTeamId) : null;
  if (previous?.executing) throw new Error('Roundtable is already running');
  const state = { objective, context: context || '', coordinator, participants, maxRounds,
    findings: [], plainTranscript: '', discussion: [], calls: {}, ...previous,
    id: tigerTeamId, mode: 'roundtable', status: 'running', error: null, stopReason: null,
    executing: true, completedAt: null, abortController: new AbortController(), session: args.session || null };
  // Only Stop ends a roundtable: a page that closed or dropped leaves it running.
  if (args.session?.stopped) state.abortController.abort();
  activeTigerTeams.set(tigerTeamId, state);
  ttBindStream(sseRes, tigerTeamId);
  ttRecovery.attachSession(activeTigerTeams.get(tigerTeamId), args.session);
  if (args.session) args.session.tigerTeamId = tigerTeamId;
  state.teamFolder ||= ttLive.ensureTeamFolder(tigerTeamId);
  checkpointTeam(tigerTeamId);
  try {
  // Emit started
  if (sseRes) {
    sendSSE(sseRes, makeChunk('', 'gateway', {
      type: 'tt_started', tiger_team_id: tigerTeamId,
      coordinator: coordinator,
      coordinator_display: agentMap.get(coordinator).display || coordinator,
      participants: participants,
      participant_names: participants.map(p => agentMap.get(p).display || p),
      objective: objective.slice(0, 500),
      max_rounds: maxRounds,
      mode: 'roundtable',
    }));
    if (!args.resumeId) {
      const note = ttClaudeApiNote(allParticipants.map(n => ({ display: agentMap.get(n).display || n, model: agentMap.get(n).model })));
      if (note) sendSSE(sseRes, makeChunk('', 'gateway', { type: 'tt_notice', message: note }));
    }
  }

  console.log(`[roundtable] Starting: agents=[${allParticipants.join(',')}], rounds=${maxRounds}`);
  console.log(`[roundtable] Objective: ${objective.slice(0, 100)}...`);

  // Discussion history shared across all agents
  const discussion = state.discussion;

  for (let round = 1; round <= maxRounds; round++) {
    if (sseRes) {
      sendSSE(sseRes, makeChunk('', 'gateway', {
        type: 'tt_round_start',
        round,
        max_rounds: maxRounds,
      }));
    }

    for (let i = 0; i < allParticipants.length; i++) {
      const agentSlug = allParticipants[i];
      const agentDisplay = displayNames[i];
      const workerId = tigerTeamId + ':' + round + ':' + agentSlug;
      if (discussion.some(d => d.callId === workerId)) continue;
      if (state.abortController.signal.aborted) throw ttRecovery.abortError();

      // Emit dispatch event (reuse tt_dispatch for UI)
      if (sseRes) {
        sendSSE(sseRes, makeChunk('', 'gateway', {
          type: 'tt_dispatch',
          agent: agentSlug,
          agent_display: agentDisplay,
          task: `Round ${round} - your turn to contribute`,
          call_key: workerId,
          round, turn: round, max_rounds: maxRounds,
        }));
      }

      // Build prompt with full discussion context
      const historyText = discussion.length > 0
        ? discussion.map(d => `**${d.agent}:** ${d.text}`).join('\n\n---\n\n')
        : '(No discussion yet - you are first to speak)';

      const prompt = `You are participating in a roundtable discussion with other AI agents.

**TOPIC:** ${objective}
${context ? `\n**CONTEXT:** ${context}` : ''}

**OTHER PARTICIPANTS:** ${displayNames.filter((_, j) => j !== i).join(', ')}
${state.teamFolder ? `\n**TEAM FOLDER:** ${state.teamFolder} — every participant can read and write it, sandboxed or not. Put files the others should see here.\n` : ''}
**DISCUSSION SO FAR:**
${historyText}

**YOUR TURN (Round ${round}/${maxRounds}):**
Contribute your perspective.  Build on, challenge, or extend what others have said.  Be substantive and concise.  Use your tools if you need data to support your points.${round === maxRounds ? '\n\nThis is the FINAL round - provide your concluding thoughts and any key recommendations.' : ''}`;

      let result;
      try {
        result = await consultViaHub(agentSlug, prompt, workerId, sseRes, 'roundtable', {
          consultationDepth: 1,  // No nested consultations in roundtable
          inline: true, tigerTeam: true, tigerTeamId, ttRole: 'participant', signal: state.abortController.signal,
        });
      } catch (e) {
        // One participant that cannot speak this round does not end the roundtable: the others hear why and go on.
        // A stop, or a journal that cannot be written, still ends it (and Resume picks up from here).
        if (ttMustStop(e, state.abortController.signal)) throw e;
        const failure = ttMemberFailureWhy(e, agentSlug, agentMap.get(agentSlug).model);
        console.log(`[roundtable] ${tigerTeamId}: ${agentSlug} could not speak in round ${round} (${String(e.message || e).slice(0, 160)})`);
        discussion.push({ callId: workerId, agent: agentDisplay, text: `(Could not contribute this round. ${failure})`, failed: true });
        state.plainTranscript += '\n\n' + agentDisplay + ' (failed):\n' + failure;
        checkpointTeam(tigerTeamId);
        if (sseRes) sendSSE(sseRes, makeChunk('', 'gateway', { type: 'tt_dispatch_failed', agent: agentSlug, agent_display: agentDisplay, call_key: workerId, error: failure.slice(0, 600) }));
        continue;
      }

      discussion.push({ callId: workerId, agent: agentDisplay, text: result });
      state.plainTranscript += '\n\n' + agentDisplay + ':\n' + result;
      checkpointTeam(tigerTeamId);

      if (sseRes) {
        sendSSE(sseRes, makeChunk('', 'gateway', {
          type: 'tt_dispatch_complete',
          agent: agentSlug,
          agent_display: agentDisplay,
          call_key: workerId,
        }));
      }
    }

    if (sseRes) {
      sendSSE(sseRes, makeChunk('', 'gateway', {
        type: 'tt_round_complete',
        round,
        max_rounds: maxRounds,
      }));
    }
  }

  if (state.abortController.signal.aborted) throw ttRecovery.abortError();
  state.executing = false; state.completedAt = Date.now(); state.status = 'completed';
  checkpointTeam(tigerTeamId);
  // Emit completion
  if (sseRes) {
    sendSSE(sseRes, makeChunk('', 'gateway', {
      type: 'tt_complete',
      coordinator: coordinator,
      coordinator_display: agentMap.get(coordinator).display || coordinator,
      total_contributions: discussion.length,
    }));
  }

  console.log(`[roundtable] Completed: ${discussion.length} contributions across ${maxRounds} rounds`);
  } catch (e) {
    const message = state.abortController.signal.aborted && state.stopReason !== 'disconnect' ? 'Stopped.' : e.message;
    state.executing = false; state.completedAt = Date.now(); state.error = message;
    state.status = state.stopReason === 'disconnect' ? 'interrupted' : (state.abortController.signal.aborted ? 'stopped' : (ttRecovery.classify(e) === 'blocked' ? 'blocked' : 'interrupted'));
    checkpointTeam(tigerTeamId);
    if (sseRes) sendSSE(sseRes, makeChunk('', 'gateway', { type: 'tt_interrupted', tiger_team_id: tigerTeamId, status: state.status, message }));
    return 'Tiger Team failed: ' + message;
  }
}

// ── Flush Active Responses (Graceful Shutdown) ──────────────────────────

function flushActiveResponses() {
  for (const [agentName, state] of activeResponses) {
    if (temporalWorkers.isSelfCheck(agentName)) continue;   // a check turn leaves no trace, not even at shutdown
    if (state.fullResponse?.trim()) {
      console.log(`[shutdown] Flushing partial response for ${agentName} (${state.fullResponse.length} chars)`);
      // Use overwriteLast=true since incremental saves may have already written a partial version. One agent's failed
      // save must not stop the others' (or the shutdown).
      guardedSave(agentName, () => appendConversationLog(agentName, 'assistant', state.fullResponse, state.lastSavedLength > 0));
    }
    guardedSave(agentName, () => retryUnloggedInterjections(agentName));
  }
  activeResponses.clear();
}

// ── Stream via Claude SDK ────────────────────────────────────────────────
// For agents with model "claude-sdk/claude-*", we bypass the gateway entirely
// and use the Claude Agent SDK with OAuth credentials. The SDK handles its own
// tool loop, streaming, session management, and subagent orchestration.

// ── Hub Tools MCP Bridge ──────────────────────────────────────────────
// Exposes Hub workspace tools (memory, agents, consultation) to SDK agents
// as an in-process MCP server. This bridges the gap between Claude Code's
// preset tools and the Hub's custom tool ecosystem.

async function buildHubMcpServer(agentName, sseRes, sdk, { consultationDepth = 0, consultedBy = null, abortSignal = null, ephemeral = false, tigerTeam = false, voiceTurn = null } = {}) {
  const { z } = require('zod');
  // The turn these tools serve, taken now (see getWorkspaceTools): a tool call that outlives it is still stopped with it.
  const callerTurn = turnRegistry.get(agentName) || null;
  const forOwnerOffered = consultationDepth === 0 && !ephemeral && !tigerTeam && !temporalWorkers.isVirtual(agentName);
  // The turn running now, for for_owner (see getWorkspaceTools).
  let builtTurn = null;
  try { const t = hubEvents.events.turnFor(agentName); builtTurn = t && t.active ? t.turnId : null; } catch {}

  const text = (s) => ({ content: [{ type: 'text', text: String(s || '(empty)') }] });

  // Concurrency hints come from lib/tool-concurrency.js; every model path shares that list.
  const extras = (name, alwaysLoad = false) => ({
    ...(alwaysLoad ? { alwaysLoad: true } : {}),
    ...(isConcurrencySafe(name) ? { annotations: { readOnlyHint: true } } : {}),
  });
  // A module's agent turn: a server with ONLY that module's tools (nothing from the list below is built).
  if ((typeof temporalWorkers.isModuleTurn === 'function' && temporalWorkers.isModuleTurn(agentName))) {
    const v = temporalWorkers.getVirtual(agentName);
    const only = ((v && v.moduleTurn && v.moduleTurn.tools) || []).map(t => sdk.tool(t.name, t.description, connectorsLib.zodShapeFromJsonSchema(z, t.parameters),
      async (args) => text(await runModuleTool(v, t, args)), { alwaysLoad: true }));
    return sdk.createSdkMcpServer({ name: 'agent-hub', version: '1.0.0', instructions: '', tools: only, alwaysLoad: true });
  }
  // Data connectors: this agent's granted, unlocked connectors, own turns only (lib/connectors).
  const kept = isIsolatedTurn(agentName);   // kept to itself (lib/isolation): no denied tool, no connector, no skill tool
  let connectorSdkTools = [];
  if (!kept) try {
    const specs = await connectorsLib.getConnectors().toolSpecsFor(agentName, { consultationDepth, virtual: temporalWorkers.isVirtual(agentName) });
    connectorSdkTools = specs.map(spec => sdk.tool(spec.name, spec.description, connectorsLib.zodShapeFromJsonSchema(z, spec.parameters),
      connectorsLib.sdkToolHandler(spec), { alwaysLoad: true, ...(spec.cls === 'read' ? { annotations: { readOnlyHint: true } } : {}) }));
    if (specs.length) console.log(`[SDK ${agentName}] ${specs.length} connector tool(s)`);
  } catch (e) { console.warn(`[SDK ${agentName}] connectors unavailable: ${e.message}`); }

  const mcpTools = [
    sdk.tool('recall',
      'Search your own full transcript archive: every past message, reply, tool call and tool result, kept by the hub in full (not a summary). Use it whenever an answer depends on something from an earlier conversation that is not in your Records or current context; never assume, look. Best matches newest-first, with ids for recall_context.',
      {
        query: z.string().describe('Words to search for (names, dates, values, topics)'),
        from: z.string().optional().describe('Start: a local date or time of the person you work for (2026-10-28 or 2026-10-28 09:00), or ISO with a zone'),
        to: z.string().optional().describe('End, the same way (a bare date means the end of that day)'),
        kinds: z.array(z.enum(['user', 'assistant', 'tool_use', 'tool_result', 'system'])).optional(),
        limit: z.number().int().optional().describe('Max matches (default 20, max 100)'),
      },
      async (args) => text(recallFor(agentName, args)),
      extras('recall', true)
    ),
    sdk.tool('recall_context',
      'Show the entries around one recall hit (by id): what was said before and after, in full.',
      { id: z.number().int().describe('The id from a recall result'), before: z.number().int().optional(), after: z.number().int().optional() },
      async ({ id, before, after }) => text(formatRecall(transcript.context(id, { before, after, agents: [agentName] }), timeZoneLib.zoneForAgent(agentName))),
      extras('recall_context', true)
    ),
    sdk.tool('compress_context',
      'Ask the hub to run YOUR context compression after this turn: you update your Records and write your working brief; only if your compaction mode is "on" does the hub then start you a fresh session (seeded with Records, recent turns verbatim, and recall). Use it when you judge your working context has grown stale or bloated. Returns what will happen.',
      {},
      async () => text(compaction.request(agentName, 'agent')),
      extras('compress_context', true)
    ),
    sdk.tool('record_list',
      'List your Records: documents the hub loads in full into your context on every turn (your source of truth, never searched or trimmed).',
      {},
      async () => text(records.describe(agentName)),
      extras('record_list', true)
    ),
    sdk.tool('record_write',
      'Create or replace one of your Records (markdown). Keep them current: facts, numbers, dates, decisions and the reasons for them. append=true adds to the end instead of replacing.',
      { name: z.string().describe('File name, e.g. "pat.md" or "positions.md"'), content: z.string(), append: z.boolean().optional() },
      async ({ name, content, append }) => text(records.write(agentName, name, content, { append: !!append })),
      extras('record_write', true)
    ),
    sdk.tool('generate_image',
      GENERATE_IMAGE_DESC,
      { prompt: z.string().describe(GENERATE_IMAGE_PROPS.prompt.description), provider: z.enum(['google', 'openai', 'local']).optional().describe(GENERATE_IMAGE_PROPS.provider.description), quality: z.enum(['fast', 'best']).optional().describe(GENERATE_IMAGE_PROPS.quality.description), size: z.enum(['square', 'landscape', 'portrait']).optional().describe(GENERATE_IMAGE_PROPS.size.description), reference: z.string().optional().describe(GENERATE_IMAGE_PROPS.reference.description), mask: z.string().optional().describe(GENERATE_IMAGE_PROPS.mask.description), seed: z.number().int().min(0).max(4294967295).optional().describe(GENERATE_IMAGE_PROPS.seed.description), filename: z.string().optional().describe(GENERATE_IMAGE_PROPS.filename.description) },
      async (args) => text(await handleGenerateImage(agentName, args)),
      extras('generate_image', false)
    ),

    sdk.tool('read_memory',
      'Read your long-term memory. Optionally specify a section, or omit to read all.',
      { section: z.string().optional().describe('Section name (e.g. "general", "decisions", "preferences")') },
      async ({ section }) => text(section
        ? (memoryDb.readLongTermMemory(agentName, section) || `(no content in section "${section}")`)
        : memoryDb.readLongTermMemory(agentName)),
      extras('read_memory', true)
    ),

    sdk.tool('write_memory',
      'Replace the content of a memory section. Use append_memory for incremental additions.',
      {
        content: z.string().describe('New content (replaces existing)'),
        section: z.string().optional().describe('Section name (default: "general")'),
      },
      async ({ content, section }) => text(memoryDb.writeLongTermMemory(agentName, content, section || 'general')),
      extras('write_memory', true)
    ),

    sdk.tool('append_memory',
      'Append a note to a memory section. Fast and incremental.',
      {
        content: z.string().describe('Content to append'),
        section: z.string().optional().describe('Section name (default: "general")'),
      },
      async ({ content, section }) => text(memoryDb.appendLongTermMemory(agentName, content, section || 'general')),
      extras('append_memory', true)
    ),

    sdk.tool('read_session_notes',
      'Read session notes for today or a specific date.',
      { date: z.string().optional().describe('Date in YYYY-MM-DD format (default: today)') },
      async ({ date }) => text(memoryDb.readSessionNotes(agentName, date)),
      extras('read_session_notes', true)
    ),

    sdk.tool('write_session_notes',
      'Append a note to today\'s session notes.',
      { note: z.string().describe('The note to append') },
      async ({ note }) => text(memoryDb.writeSessionNote(agentName, note)),
      extras('write_session_notes', true)
    ),

    sdk.tool('read_shared_memory',
      'Read from the shared cross-agent knowledge base. Pass a topic to search, or omit to list all.',
      { topic: z.string().optional().describe('Topic to search for') },
      async ({ topic }) => text(memoryDb.readSharedMemory(topic, await sharedPoolOf(agentName))),
      extras('read_shared_memory')
    ),

    sdk.tool('write_shared_memory',
      'Write to the shared cross-agent knowledge base. Other agents can read what you write.',
      {
        topic: z.string().describe('Topic name (e.g. "project-architecture")'),
        content: z.string().describe('The knowledge to store'),
      },
      async ({ topic, content }) => text(memoryDb.writeSharedMemory(topic, content, agentName, [], await sharedPoolOf(agentName))),
    ),

    sdk.tool('search_shared_memory',
      'Search the shared memory pool by keyword across all topics, content, and tags.',
      { query: z.string().describe('Search query') },
      async ({ query }) => text(memoryDb.searchSharedMemory(query, await sharedPoolOf(agentName))),
      extras('search_shared_memory')
    ),

    sdk.tool('create_agent',
      'Create a new agent. Interview the person first and write its files yourself, following AGENT-PLAYBOOK.md (workspaces/maestro/): pass them as soul_md, identity_md, user_md and tools_md, with any Records, and they are saved as written. With only a personality paragraph, the hub drafts the files with a small model when an Anthropic API key is set, and otherwise writes one-line defaults. The agent is in the list at once; no restart.',
      {
        name: z.string().describe('Lowercase letters and digits, starting with a letter (e.g. "coach", "tutor2"). Check list_agents first: it must be new.'),
        model: z.string().optional().describe('Model ID from "Models you can assign" in your hub brief (e.g. "claude-sdk/sonnet").'),
        category: z.string().optional().describe('"primary" for an agent people talk to (the usual choice), "specialist" for one that mostly answers other agents, "worker" for helpers. Defaults to "specialist".'),
        display: z.string().optional().describe('Name shown in the agent list, up to 40 characters (e.g. "Garden Coach"). Defaults to the name, capitalised.'),
        icon: z.string().optional().describe('One emoji for the agent list (e.g. "🌱").'),
        blurb: z.string().optional().describe('One line, up to 120 characters, shown with it in the list: what it does.'),
        soul_md: z.string().optional().describe('The full SOUL.md you wrote: who it is, how it speaks, what it covers, how it works, its limits.'),
        identity_md: z.string().optional().describe('The full IDENTITY.md: its name, a one-paragraph role, the platform.'),
        user_md: z.string().optional().describe('The full USER.md: who it works for and how they like to be helped.'),
        tools_md: z.string().optional().describe('The full TOOLS.md: what it works with (Records, Files folder, web, reminders, other agents).'),
        records: z.array(z.object({
          name: z.string().describe('File name like "garden.md": lowercase letters, digits, - or _, ending .md'),
          content: z.string().describe('Its text: the facts the person gave, "(ask)" where something is still unknown'),
        })).optional().describe('Records: documents the agent always has in front of it (up to 8, 64 KB each).'),
        for_user: z.string().optional().describe('Only when it is for someone else with their own sign-in on this hub (a member): the email they sign in with. It becomes theirs: it shows in their agent list, works within their limits, and says hello in its chat. Leave it out when it is for the person you are talking with, or for the whole household.'),
        build_partner: z.string().optional().describe('The name of an existing agent that takes this one\'s long work with hand_off (its build partner; AGENT-PLAYBOOK.md, Build partners). Create the partner first.'),
        personality: z.string().optional().describe('Only when you are not passing the files: one paragraph on its role and personality, for the hub to draft the files from.'),
      },
      async ({ name, model, personality, category, display, icon, blurb, soul_md, identity_md, user_md, tools_md, records, for_user, build_partner }) => {
        if (inTeamSetupTurn(agentName)) return text(NOT_IN_SETUP_TURN);
        // For a member: the agent is theirs (the same as an admin handing one over on its settings page), so they can
        // reach it, and their limits apply to it. Admins already see every agent.
        let member = null;
        if (for_user) {
          const auth = hubAuthMod.getAuth();
          const u = auth.findByLogin(String(for_user)) || auth.getUser(String(for_user));
          if (!u) return text(`Failed to create agent: no one on this hub signs in as "${for_user}". Leave for_user out, or ask an admin to invite them first (Users page).`);
          if (u.disabled) return text(`Failed to create agent: ${u.name || u.login}'s account is turned off. Leave for_user out, or ask an admin to turn it back on (Users page).`);
          if (u.role !== 'member') return text(`Failed to create agent: ${u.name || u.login} is an admin, and admins see every agent: leave for_user out.`);
          member = u;
        }
        const files = {};
        for (const [f, v] of [['SOUL.md', soul_md], ['IDENTITY.md', identity_md], ['USER.md', user_md], ['TOOLS.md', tools_md]]) if (v) files[f] = v;
        // A member's agent without a model gets the one their own new agents get, not the API-billed fallback.
        if (member && !model) { try { model = require('./settings').getSetting('memberDefaultModel', 'claude-sdk/claude-sonnet-5-5'); } catch {} }
        // The turn and its approved Build Team plan as they are before the create (lib/team-plan noteCreated binds to these).
        let btTurn = null, btPlan = null;
        try { const t = turnRegistry.get(agentName); btTurn = t && t.turnId ? t.turnId : null; btPlan = btTurn ? getTeamPlanSvc().approvedFor(agentName, btTurn) : null; } catch { btPlan = null; }
        const result = await createAgent(name, model, personality, null, category, member ? member.id : null, { display, icon, blurb, files, records, buildPartner: build_partner });
        if (!result.success) return text(`Failed to create agent: ${result.error}`);
        // One of this turn's approved Build Team agents: the plan records who was saved (write once); without it the line is asked.
        try { const t = turnRegistry.get(agentName); if (btPlan && t && t.turnId === btTurn) getTeamPlanSvc().noteCreated(agentName, btTurn, btPlan, name, result.identity); } catch { /* best effort */ }
        const wrote = [...Object.keys(files), ...(Array.isArray(records) && records.length ? [`${records.length} Record${records.length === 1 ? '' : 's'}`] : [])];
        const made = `Agent "${name}" created${wrote.length ? ` with ${wrote.join(', ')} as written` : ''}.`;
        if (!member) return text(`${made} It is in the agent list now; no restart is needed.`);
        // A head agent says hello in its own chat, so the member finds it waiting (as when an admin hands one over).
        // Only asked for here: whether the hello arrived shows in its chat, which an admin can open.
        const greets = (category || 'specialist') === 'primary';
        if (greets) require('./teams').greetIfFresh(name, member).then(t => { if (!t) console.warn(`[create_agent] no hello from ${name} for ${member.login} (it failed or was skipped)`); }).catch(() => {});
        return text(`${made} It belongs to ${member.name || member.login} now: it is in their agent list${greets ? ', and it has been asked to write them a hello in its chat (not checked yet: an admin can open that chat to see it)' : ''}. You can't consult it (it is theirs). No restart is needed.`);
      }
    ),

    sdk.tool('list_agents',
      'List all Hub agents with name, model, category, whether each is busy right now and how many consults are queued for it.',
      {},
      async () => text(await describeAgents(agentName)),
      extras('list_agents')
    ),
    ...(teamUsageOffered(agentName) ? [sdk.tool(teamUsageLib.TOOL_NAME, teamUsageLib.TOOL_DESCRIPTION,
      { days: z.number().int().min(1).max(30).optional().describe('How many days back, 1 to 30 (default 7)') },
      async (args) => text(await handleTeamUsage(agentName, args)),
      extras(teamUsageLib.TOOL_NAME)
    )] : []),
    ...(figuresOffered(agentName) ? [
      sdk.tool(figuresLib.TOOL_LOOKUP, figuresLib.LOOKUP_DESCRIPTION,
        { key: z.string().optional(), year: z.union([z.string(), z.number()]).optional().describe('Tax year (2026) or effective date (2026-07-01)'), jurisdiction: z.string().optional().describe("'federal', a 2-letter state code or another short code"), q: z.string().optional().describe('Words to search for in the key, note and unit') },
        async (args) => text(handleFigure('lookup', agentName, args)), extras(figuresLib.TOOL_LOOKUP)),
      sdk.tool(figuresLib.TOOL_RECORD, figuresLib.RECORD_DESCRIPTION,
        { key: z.string(), value: z.union([z.number(), z.string()]), unit: z.string(), year: z.union([z.string(), z.number()]), jurisdiction: z.string(), source: z.string().describe('https link to the official government page'), checkedOn: z.string().describe('The day you checked the source, YYYY-MM-DD'), note: z.string().optional(), update: z.boolean().optional() },
        async (args) => text(handleFigure('record', agentName, args)), extras(figuresLib.TOOL_RECORD)),
    ] : []),
    ...(followUpsOffered(agentName, consultationDepth) ? followUpsLib.TOOL_SPECS.map(spec => sdk.tool(spec.name, spec.description, followUpsLib.zodShape(spec, z),
      async (args) => text(handleFollowUps(agentName, args, consultationDepth)),
      extras(spec.name, true))) : []),
    ...(requestAgentOffered(agentName) ? [sdk.tool('request_agent', REQUEST_AGENT_DESC,
      { kind: z.enum(['agent', 'team']).describe('agent = one specialist; team = a whole medical or legal team'), name: z.string().optional().describe('Short name for the agent'), description: z.string().describe('What it is for, in a few sentences') },
      async (args) => text(await handleRequestAgent(agentName, args)),
      extras('request_agent')
    )] : []),
    sdk.tool('rename_me', RENAME_ME_DESC,
      { display: z.string().describe('The new display name') },
      async (args) => text(await handleRenameMe(agentName, args)),
      extras('rename_me')
    ),
    sdk.tool('for_owner', FOR_OWNER_DESC,
      { reason: z.string().describe('One line: why they must see this reply'), asks: z.boolean().optional().describe('true when your reply needs their answer or a decision; their question notifications then apply'), requested: z.boolean().optional().describe('true when this is something they asked you to tell them about ("let me know when..."); their "Requests you made" setting then applies') },
      async (args) => text(handleForOwner(agentName, args, builtTurn, forOwnerOffered)),
      extras('for_owner')),
    // Always listed; the handler refuses unless this turn is a live voice call of the person speaking.
    sdk.tool('voice_interrupt_reminder', VOICE_INTERRUPT_DESC,
      { on: z.boolean().describe('false stops the reminder, true brings it back') },
      async (args) => text(runVoiceInterruptReminder(args, { ...(voiceTurn || {}), ephemeral: !!ephemeral || !!(voiceTurn && voiceTurn.ephemeral), consultedBy: consultedBy || (voiceTurn && voiceTurn.consultedBy) || null, depth: Math.max(consultationDepth || 0, (voiceTurn && voiceTurn.depth) || 0), tigerTeam: !!tigerTeam || !!(voiceTurn && voiceTurn.tigerTeam) })),
      // alwaysLoad (listed up front, not behind tool search) only on a live call, where the agent is told about this tool.
      extras('voice_interrupt_reminder', !!(voiceTurn && voiceTurn.moodStrip === true))),

    ...((walletTools.isWalletAgent(agentName) && consultationDepth === 0)
      ? walletTools.toolSpecs().map(spec => sdk.tool(spec.name, spec.description, spec.zod(z), async (args) => text(await walletTools.runTool(spec, args, agentName)), extras(spec.name, true)))
      : []),
    ...((mailTools.isMailAgent(agentName) && consultationDepth === 0)
      ? mailTools.toolSpecs().map(spec => sdk.tool(spec.name, spec.description, spec.zod(z), async (args) => text(await mailTools.runTool(spec, args, agentName, undefined, mailSendCtx(agentName, sseRes, consultationDepth, abortSignal))), extras(spec.name, true)))
      : []),
    ...connectorSdkTools,
    ...handOffTools.TOOL_SPECS.map(spec => sdk.tool(spec.name, spec.description, handOffTools.zodShape(spec, z),
      async (args) => text(await runHandOffTool(spec.name, args, agentName, consultationDepth)), extras(spec.name, true))),
    sdk.tool(projectToolLib.SPEC.name, projectToolLib.SPEC.description, handOffTools.zodShape(projectToolLib.SPEC, z),
      async (args) => text(await runProjectTool(args, agentName, consultationDepth)), extras(projectToolLib.SPEC.name, true)),
    ...(connectorAccessOffered(agentName, consultationDepth)
      ? [sdk.tool(connectorAccessLib.TOOL.name, connectorAccessLib.TOOL.description,
          { action: z.enum(['list', 'grant', 'revoke']), connector: z.string().optional().describe('Connector id (grant, revoke)'), agent: z.string().optional().describe('Agent name (grant, revoke)'), reason: z.string().optional().describe(connectorAccessLib.TOOL.parameters.properties.reason.description) },
          async (args) => text(await runConnectorAccess(agentName, sseRes, args, consultationDepth, abortSignal)), extras(connectorAccessLib.TOOL.name, true)),
        sdk.tool(behaviourSwitchLib.TOOL.name, behaviourSwitchLib.TOOL.description,
          { action: z.enum(['list', 'on', 'off', 'recommend']), id: z.string().optional().describe('The change id (on, off), as shown by list'), agents: z.array(z.string()).optional().describe('team-guidance only: switch it for these agents (on also turns the change itself on)'), recommend: z.enum(['on', 'off']).optional().describe('recommend only (the hub review turn)'), why: z.string().optional().describe('recommend only: one sentence, at most 200 characters'), reason: z.string().optional().describe(behaviourSwitchLib.TOOL.parameters.properties.reason.description) },
          async (args) => text(await runBehaviourSwitch(agentName, sseRes, args, consultationDepth, abortSignal)), extras(behaviourSwitchLib.TOOL.name, true)),
        sdk.tool(modelOfferLib.TOOL.name, modelOfferLib.TOOL.description,
          { action: z.enum(['list', 'switch', 'not_now']), agent: z.string().optional().describe('The agent name (switch, not_now)'), reason: z.string().optional().describe(modelOfferLib.TOOL.parameters.properties.reason.description) },
          async (args) => text(await runModelOffer(agentName, sseRes, args, consultationDepth, abortSignal)), extras(modelOfferLib.TOOL.name, true)),
        sdk.tool(teamPlanLib.PLAN_TOOL.name, teamPlanLib.PLAN_TOOL.description,
          {
            for: z.string().describe('The main agent the team is for (its name)'),
            summary: z.string().describe('One short sentence for the card (at most 200 characters): what you propose for whom. Put the review itself in your reply, not here.'),
            new_agents: z.array(z.object({ name: z.string(), display: z.string().optional(), role: z.enum(['leader', 'worker']), reports_to: z.string(), tier: z.enum(['top', 'strong', 'cost-effective', 'local']), model: z.string(), why: z.string().optional() })).optional().describe('Agents to create'),
            lines: z.array(z.object({ agent: z.string(), reports_to: z.string().nullable().optional(), why: z.string().optional() })).optional().describe('Reporting lines of existing agents (null clears)'),
            model_changes: z.array(z.object({ agent: z.string(), model: z.string(), why: z.string().optional() })).optional().describe('Model changes for existing agents'),
            specialists: z.array(z.object({ agent: z.string(), why: z.string().optional() })).optional().describe('Existing shared specialists this team should use'),
            practice_notes: z.array(z.object({ agent: z.string(), text: z.string() })).optional().describe('Optimize team only: up to 5 short habits for the reviewed main agent, written to its team-practice.md when approved'),
            no_team: z.boolean().optional().describe('true when this main agent needs no team: send only for and summary (the one-sentence reason); the hub records it as a solo agent and shows no card'),
          },
          async (args) => text(await runTeamPlan(agentName, sseRes, args, consultationDepth, abortSignal)), extras(teamPlanLib.PLAN_TOOL.name, true)),
        sdk.tool(teamPlanLib.SET_TOOL.name, teamPlanLib.SET_TOOL.description,
          { lines: z.array(z.object({ agent: z.string(), reports_to: z.string().nullable().optional() })).max(30).describe('Up to 30 lines'), reason: z.string().describe(cardReasonLib.REASON_DESCRIPTION) },
          async (args) => text(await runTeamSet(agentName, sseRes, args, consultationDepth, abortSignal)), extras(teamPlanLib.SET_TOOL.name, true))]
      : []),
    // feature_guide: the owner's lead in a turn the owner typed or its own hub-started turn; never a member's turn, a worker or a net turn (featureGuideOffered).
    ...(featureGuideOffered(agentName, consultationDepth, tigerTeam)
      ? [sdk.tool(featureGuideToolLib.TOOL.name, featureGuideToolLib.TOOL.description, featureGuideToolLib.zodShape(z),
          async (args) => text(await runFeatureGuide(agentName, args, consultationDepth, abortSignal, callerTurn, tigerTeam)), extras(featureGuideToolLib.TOOL.name, true))]
      : []),
    // net_share: the owner's lead in a turn the owner typed, with MyMaestroNet on (netShareOffered).
    ...((() => { const ns = netShareSpecFor(agentName, consultationDepth); return ns ? [sdk.tool(ns.TOOL.name, ns.TOOL.description, netShareZodShape(z, ns.TOOL), async (args) => text(await runNetShare(agentName, sseRes, args, consultationDepth, abortSignal, ns.built)), extras(ns.TOOL.name, true))] : []; })()),
    // ask_linked_agent / list_linked_agents: gated as net_share, and never in a net turn, worker or consultation (linkedToolsOffered).
    ...((() => { if (!linkedToolsOffered(agentName, consultationDepth)) return []; const built = turnRegistry.get(agentName) || null; return linkedToolsLib.TOOLS.map(t => sdk.tool(t.name, t.description, linkedToolsLib.zodShape(t.name, z), async (args) => text(await runLinkedTool(t.name, agentName, args, consultationDepth, abortSignal, built)), extras(t.name, true))); })()),
    // The hub's own review turn for waiting behaviour changes: behaviour_change alone (list and recommend; the handler refuses the rest).
    ...((!connectorAccessOffered(agentName, consultationDepth) && behaviourReviewTurn(agentName, consultationDepth))
      ? [sdk.tool(behaviourSwitchLib.TOOL.name, behaviourSwitchLib.TOOL.description,
          { action: z.enum(['list', 'recommend']), id: z.string().optional().describe('The change id (recommend), as shown by list'), recommend: z.enum(['on', 'off']).optional().describe('recommend only: your advice'), why: z.string().optional().describe('recommend only: the reason, one sentence, at most 200 characters') },
          async (args) => text(await runBehaviourSwitch(agentName, sseRes, args, consultationDepth, abortSignal)), extras(behaviourSwitchLib.TOOL.name, true))]
      : []),
    // A keep-on-box boss reviewing its own team (Optimize team): the two team tools only, in that turn only.
    ...((optimizeSelfOffered(agentName, consultationDepth) && !connectorAccessOffered(agentName, consultationDepth))
      ? [sdk.tool(teamPlanLib.PLAN_TOOL.name, teamPlanLib.PLAN_TOOL.description,
          {
            for: z.string().describe('The main agent the review is for (its name)'),
            summary: z.string().describe('One short sentence for the card (at most 200 characters): what you propose for whom. Put the review itself in your reply, not here.'),
            new_agents: z.array(z.object({ name: z.string(), display: z.string().optional(), role: z.enum(['leader', 'worker']), reports_to: z.string(), tier: z.enum(['top', 'strong', 'cost-effective', 'local']), model: z.string(), why: z.string().optional() })).optional().describe('Agents to create'),
            lines: z.array(z.object({ agent: z.string(), reports_to: z.string().nullable().optional(), why: z.string().optional() })).optional().describe('Reporting lines of existing agents (null clears)'),
            model_changes: z.array(z.object({ agent: z.string(), model: z.string(), why: z.string().optional() })).optional().describe('Model changes for existing agents'),
            specialists: z.array(z.object({ agent: z.string(), why: z.string().optional() })).optional().describe('Existing shared specialists this team should use'),
            practice_notes: z.array(z.object({ agent: z.string(), text: z.string() })).optional().describe('Up to 5 short habits for the reviewed main agent, written to its team-practice.md when approved'),
          },
          async (args) => text(await runTeamPlan(agentName, sseRes, args, consultationDepth, abortSignal)), extras(teamPlanLib.PLAN_TOOL.name, true)),
        sdk.tool(teamPlanLib.SET_TOOL.name, teamPlanLib.SET_TOOL.description,
          { lines: z.array(z.object({ agent: z.string(), reports_to: z.string().nullable().optional() })).max(30).describe('Up to 30 lines'), reason: z.string().describe(cardReasonLib.REASON_DESCRIPTION) },
          async (args) => text(await runTeamSet(agentName, sseRes, args, consultationDepth, abortSignal)), extras(teamPlanLib.SET_TOOL.name, true))]
      : []),
    ...((commsTools.isCommsAgent(agentName) && consultationDepth === 0)
      ? commsTools.toolSpecs().map(spec => sdk.tool(spec.name, spec.description, spec.zod(z), async (args) => text(await commsTools.runTool(spec.name, args, agentName)), extras(spec.name, true)))
      : []),
    // The lead's settings tool: only in a turn the person typed (see settingsToolOffered); re-checked when it is called.
    ...(settingsToolOffered(agentName, consultationDepth, tigerTeam)
      ? [sdk.tool(settingsToolLib.TOOL.name, settingsToolLib.TOOL.description, settingsToolLib.zodShape(z),
          async (args) => text(await runChangeSetting(agentName, sseRes, args, consultationDepth, abortSignal, tigerTeam, callerTurn)), extras(settingsToolLib.TOOL.name, true))]
      : []),
    // local_model: the same turns, and also the lead's own hub-started turns (localModelOffered); every change waits for a card
    ...(localModelOffered(agentName, consultationDepth, tigerTeam)
      ? [sdk.tool(localModelToolLib.TOOL.name, localModelToolLib.TOOL.description, localModelToolLib.zodShape(z),
          async (args) => text(await runLocalModel(agentName, sseRes, args, consultationDepth, abortSignal, tigerTeam, callerTurn)), extras(localModelToolLib.TOOL.name, true))]
      : []),
    // disk_space (Clear space): offered exactly when change_setting is; removing always waits for a card
    ...(diskSpaceOffered(agentName, consultationDepth, tigerTeam)
      ? [sdk.tool(diskSpaceToolLib.TOOL.name, diskSpaceToolLib.TOOL.description, diskSpaceToolLib.zodShape(z),
          async (args) => text(await runDiskSpace(agentName, sseRes, args, consultationDepth, abortSignal, tigerTeam, callerTurn)), extras(diskSpaceToolLib.TOOL.name, true))]
      : []),
    ...jobs.TOOL_SPECS.map(spec => sdk.tool(spec.name, spec.description, jobs.zodShape(spec, z),
      async (args) => text(await jobs.runTool(getJobRunner(), spec, agentName, args, { consultedBy, member: isMemberTurn(agentName), handOff: handOffOfTurn(agentName) })), extras(spec.name, true))),
    ...scheduledTasks.TOOL_SPECS.map(spec => sdk.tool(spec.name, spec.description, jobs.zodShape(spec, z),
      async (args) => text((spec.name === 'schedule_task' && scheduleDepthRefusal({ depth: consultationDepth, handOff: !!handOffOfTurn(agentName), caller: agentName, input: args })) || await scheduledTasks.runTool(getScheduledTasks(), spec, agentName, spec.name === 'schedule_task' ? scheduleInputFor({ depth: consultationDepth, handOff: !!handOffOfTurn(agentName), input: args }) : args, { consultedBy, member: isMemberTurn(agentName), handOff: handOffOfTurn(agentName) })), extras(spec.name, true))),
    ...(deepResearchOffered(agentName, consultationDepth, tigerTeam) ? [sdk.tool(researchLib.TOOL.name, researchLib.TOOL.description,
      {
        action: z.enum(['offer', 'start', 'set']).describe(researchLib.TOOL.parameters.properties.action.description),
        question: z.string().optional().describe(researchLib.TOOL.parameters.properties.question.description),
        sub_questions: z.array(z.string()).optional().describe(researchLib.TOOL.parameters.properties.sub_questions.description),
        choice: z.enum(['ask', 'always', 'never']).optional().describe(researchLib.TOOL.parameters.properties.choice.description),
        level: z.enum(['quick', 'thorough']).optional().describe(researchLib.TOOL.parameters.properties.level.description),
        recommend: z.enum(['quick', 'thorough']).optional().describe(researchLib.TOOL.parameters.properties.recommend.description),
        for: z.enum(['person', 'own_work']).optional().describe(researchLib.TOOL.parameters.properties.for.description),
        reason: z.string().optional().describe(researchLib.TOOL.parameters.properties.reason.description),
        project: z.string().optional().describe(researchLib.TOOL.parameters.properties.project.description),
        title: z.string().optional().describe(researchLib.TOOL.parameters.properties.title.description),
        summary: z.string().optional().describe(researchLib.TOOL.parameters.properties.summary.description),
      },
      async (args) => text(await runDeepResearch(agentName, sseRes, args, { consultationDepth, tigerTeam, signal: abortSignal })),
      extras(researchLib.TOOL.name, true))] : []),
    sdk.tool('ask_user',
      ASK_USER_DESCRIPTION,
      {
        question: z.string().describe(ASK_USER_PARAMS.properties.question.description),
        options: z.array(z.string()).optional().describe(ASK_USER_PARAMS.properties.options.description),
        descriptions: z.array(z.string()).optional().describe(ASK_USER_PARAMS.properties.descriptions.description),
        choose_model: z.boolean().optional().describe(ASK_USER_PARAMS.properties.choose_model.description),
        header: z.string().optional().describe(ASK_USER_PARAMS.properties.header.description),
        allow_skip: z.boolean().optional().describe(ASK_USER_PARAMS.properties.allow_skip.description),
        reason: z.string().describe(ASK_USER_PARAMS.properties.reason.description),
      },
      async (args) => text(await runAgentAskUser(agentName, sseRes, args, { consultationDepth, signal: abortSignal })),
      extras('ask_user', true)
    ),
    sdk.tool('spawn_workers',
      temporalWorkers.toolDescription(workerCatalogTextFor(agentName, await refreshWorkerCatalog())),
      {
        workers: z.array(z.object({
          task: z.string().describe('Complete, self-contained brief for this worker'),
          model: z.string().optional().describe('Model id to run this worker on, e.g. "google/gemini-2.5-pro". Omit to use your own model.'),
          tools: z.enum(['read', 'full', 'none']).optional().describe(`${temporalWorkers.DEFAULT_SCOPE} (default); one of read, full, none`),
          label: z.string().optional().describe('Short name shown to the user'),
          effort: z.string().optional().describe(WORKER_EFFORT_DESC),   // a string, not an enum: an unknown value is refused by spawn_workers itself, in one plain sentence
          images: z.array(z.string()).optional().describe(consultImages.IMAGES_DESCRIPTION),
        })).describe('One entry per worker. They run in parallel.'),
        ...handOffTools.zodShape({ params: handOffTools.PROJECT_PARAMS }, z),
      },
      async ({ workers, project, title, summary }) => { const spawnRefusal = spawnDepthRefusal({ depth: consultationDepth, handOff: !!handOffOfTurn(agentName) }); if (spawnRefusal) return text(spawnRefusal); const waitStart = Date.now(); spawnProjectFor.set(agentName, () => projectForWork(agentName, consultationDepth, { project, title, summary }, spawnTitleOf(workers))); try { return text(await runSpawnWorkers(agentName, workers, sseRes, null, callerTurn)); } finally { noteLongWait(agentName, 'spawn_workers', waitStart, consultationDepth); } },
      extras('spawn_workers', true)
    ),
    ...(!ephemeral && !tigerTeam && askBackOffered(agentName, consultationDepth) ? [sdk.tool('ask_back',
      ASK_BACK_DESCRIPTION,
      { question: z.string().describe('The one short question (up to 600 characters)') },
      async ({ question }) => text(runAskBack(agentName, question, consultationDepth)),
      extras('ask_back', true)
    )] : []),
    sdk.tool('consult_agent',
      workerPolicy.consultDescription(workerPolicy.getMode()),
      {
        agent: z.string().describe('Name of the agent to consult (use list_agents to see available)'),
        prompt: z.string().optional().describe('The question or task for the agent (not needed when you answer a question: give consult_id and answer instead)'),
        images: z.array(z.string()).optional().describe(consultImages.IMAGES_DESCRIPTION),
        consult_id: z.string().optional().describe(ASK_BACK_CONSULT_ID_DESC),
        answer: z.string().optional().describe(ASK_BACK_ANSWER_DESC),
      },
      async (consultArgs) => {
        const { agent, prompt: rawPrompt, images } = consultArgs;
        const depthRefusal = consultDepthRefusal({ depth: consultationDepth, handOff: !!handOffOfTurn(agentName), input: consultArgs });
        if (depthRefusal) return text(depthRefusal);
        const haltedMsg = hubHalt.getHubHalt().refusal();
        if (haltedMsg) return text(`[consult_agent] ${haltedMsg}`);
        const imgPrep = prepareConsultImages(images, agentName);
        if (imgPrep.error) return text(imgPrep.error);
        const prompt = imgPrep.paths.length ? rawPrompt + imgPrep.note : rawPrompt;
        const workerId = newConsultId(agent);
        try {
          let consultModel = 'unknown';
          let displayName = agent.charAt(0).toUpperCase() + agent.slice(1);
          try { consultModel = await getAgentModel(agent); } catch {}
          try {
            const allAgents = await getAgents();
            const found = allAgents.find(a => a.name === agent);
            if (found && found.display) displayName = found.display;
          } catch {}

          if (sseRes) {
            sendSSE(sseRes, makeChunk('', 'gateway', {
              type: 'worker_started',
              worker_id: workerId,
              agent_type: agent,
              description: `Worker: Agent ${displayName}`,
              model: consultModel,
              prompt: prompt,
            }));
          }

          const waitStart = Date.now();
          const result = await consultViaHub(agent, prompt, workerId, sseRes, agentName, { ...(imgPrep.paths.length ? { imageFiles: imgPrep.paths } : {}), callerTurn });
          noteLongWait(agentName, 'consult_agent', waitStart, consultationDepth);

          if (sseRes) {
            sendSSE(sseRes, makeChunk('', 'gateway', isStoppedResult(result)
              ? { type: 'worker_failed', worker_id: workerId, cancelled: true, error: 'Stopped' }
              : { type: 'worker_completed', worker_id: workerId }));
          }

          return text(result);
        } catch (e) {
          if (sseRes) {
            sendSSE(sseRes, makeChunk('', 'gateway', {
              type: 'worker_failed',
              worker_id: workerId,
              error: e.message,
            }));
          }
          return text(pacing.failureText(e, agent));
        }
      },
      extras('consult_agent', true)
    ),
  ];

  // A temporal worker must not delegate or leave traces: on the SDK path there is no
  // consultation-depth check, so remove those tools outright for virtual agents.
  if (temporalWorkers.isVirtual(agentName)) {
    const blocked = new Set(['consult_agent', 'spawn_workers', 'ask_user', 'create_agent', 'write_memory', 'append_memory', 'write_session_notes', 'write_shared_memory', 'run_job', 'job_status', 'job_cancel', 'list_jobs', 'schedule_task', 'list_scheduled_tasks', 'cancel_scheduled_task']);
    for (let i = mcpTools.length - 1; i >= 0; i--) if (blocked.has(mcpTools[i].name)) mcpTools.splice(i, 1);
  }

  // Kept to itself: none of the tools that reach other agents or the shared memory, whatever the request body said (lib/isolation).
  if (kept) for (let i = mcpTools.length - 1; i >= 0; i--) if (mcpTools[i] && isDeniedTool(mcpTools[i].name)) mcpTools.splice(i, 1);

  // Ask back: consult_agent with consult_id + answer answers a consulted agent's question (also for Codex, which gets these tools through the bridge)
  for (let i = 0; i < mcpTools.length; i++) if (mcpTools[i] && mcpTools[i].name === 'consult_agent') mcpTools[i].handler = askBackConsultHandler(agentName, mcpTools[i].handler, true);

  // Every hub tool runs as the agent (settings journal): a settings write it makes (model_offer, team_set, behaviour_change, create_agent,
  // rename_me) is journaled as made by the agent, not by the person whose request started this turn. change_setting sets its own actor.
  {
    const actor = agentActorFor(agentName, callerTurn);
    for (const t of mcpTools) {
      const inner = t && t.handler;
      if (typeof inner === 'function') t.handler = function (...a) { return settingsJournal.withActor(actor, () => inner.apply(this, a)); };
    }
  }

  // Concurrency: the Claude client runs the tool calls of one assistant message in parallel only
  // for tools it deems concurrency-safe, and for MCP tools that is exactly
  // `annotations.readOnlyHint` (default false). Without the hint, eight consult_agent calls in
  // one message ran strictly one after another (the GP agent's round table, 2026-10-06). The read/list
  // tools, consult_agent and spawn_workers carry the hint; ask_user and the writers stay serial.
  const mcpServer = sdk.createSdkMcpServer({
    name: 'agent-hub',
    version: '1.0.0',
    instructions: kept
      ? 'My Maestro AI tools — your own memory (read/write/append/session), your own files and the internet.'
      : 'My Maestro AI tools — memory (read/write/append/session/shared), agent management (create_agent, list_agents), and agent consultation (consult_agent). Use these to persist knowledge across sessions and collaborate with other agents.',
    tools: mcpTools,
    alwaysLoad: true,
  });

  console.log(`[SDK ${agentName}] Hub MCP server created with ${mcpTools.length} tools`);
  return mcpServer;
}

/** Gateway loop: for a check agent, keep only Read, Write, Edit, Glob, Grep and Bash (the tool list returned; handlers pruned in place). Others: unchanged. */
function selfCheckOnlyTools(agentName, openaiTools, handlers) {
  if (!temporalWorkers.isSelfCheck(agentName)) return openaiTools;
  const only = new Set(temporalWorkers.selfCheckGatewayOnly());
  for (const name of [...handlers.keys()]) if (!only.has(name)) handlers.delete(name);
  return openaiTools.filter(t => only.has(t.function?.name || t.name));
}

/** PostToolUse / PostToolUseFailure hooks for a check agent's Claude turn: observe the result, change nothing. */
function selfCheckResultHooks(agentName) {
  const mk = (ok) => async (hookInput) => {
    try {
      const h = hookInput || {};
      observeResult(agentName, h.tool_name, h.tool_input, ok, ok ? h.tool_response : h.error);
    } catch { /* an observer never changes the turn */ }
    return {};
  };
  return { PostToolUse: [{ hooks: [mk(true)] }], PostToolUseFailure: [{ hooks: [mk(false)] }] };
}

/**
 * The hub's hands as a second MCP server ("hub") for Claude client and Codex client agents whose tools are set to
 * hub: Bash, Read, Write, Edit, Glob, Grep, WebSearch, WebFetch with Claude Code's schemas, executed by
 * lib/hub-tools (inside the agent's sandbox when it has one). Images (PDF pages, image files) travel back as MCP
 * image content. The client's own built-ins are disallowed by the caller so these are the only hands it has.
 */
function buildHandsMcpServer(sdk, turnTools, { blocked = [], signal = null, only = null, readOnlyHelper = false } = {}) {
  const { z } = require('zod');
  const skip = new Set(blocked || []);
  if (readOnlyHelper) skip.delete('Bash');   // Only the hub's immutable stub; the client built-in remains blocked.
  const keep = Array.isArray(only) ? new Set(only) : null;   // only: just these tools (the research helpers' extra search)
  const tools = turnTools.specs().filter(sp => !skip.has(sp.name) && (!keep || keep.has(sp.name))).map(sp => sdk.tool(
    sp.name, readOnlyHelper && sp.name === 'Bash' ? hubToolsLib.READ_ONLY_HELPER_BASH : sp.description, connectorsLib.zodShapeFromJsonSchema(z, sp.parameters),
    async (args) => {
      if (readOnlyHelper && sp.name === 'Bash') return { content: [{ type: 'text', text: hubToolsLib.READ_ONLY_HELPER_BASH }] };
      const r = await turnTools.call(sp.name, args || {}, { signal });
      const content = [{ type: 'text', text: String(r.text || '(empty)') }];
      for (const img of r.images || []) content.push({ type: 'image', data: img.base64, mimeType: img.mime });
      return { content };
    },
    isConcurrencySafe(sp.name) ? { annotations: { readOnlyHint: true } } : {},
  ));
  return sdk.createSdkMcpServer({
    name: 'hub', version: '1.0.0',
    instructions: 'The hub\'s shell, file and web tools: Bash, Read, Write, Edit, Glob, Grep, WebSearch, WebFetch. Same names and behaviour as the Claude Code built-ins; Read shows images and PDF pages; Edit needs a Read first.',
    tools, alwaysLoad: true,
  });
}

/** The hub's search tools a research helper gets on top of the client's own (setting researchHelperSearch = both). */
const SEARCH_BOTH_TOOLS = ['WebSearch', 'WebFetch'];
/** True when a member's agent has web refused (role default, the member's grant or the agent's own setting: tool-policy policyFor).
 *  On any error: true (the client's own search is only kept when the web is known to be allowed or asked). */
function memberWebRefused(agentName) {
  try {
    return memberWebRefusedIn(agentName, require('./agents').getAgentsSync() || [], {
      getVirtual: (n) => temporalWorkers.getVirtual(n),
      isMemberOwned: (ag) => !!(ag && ag.owner && !adminIdSet().has(String(ag.owner))),
      isWalletAgent: (n) => { try { return walletTools.isWalletAgent(n); } catch { return false; } },
    });
  } catch { return true; }
}
/** The same decision over a given agent list. A temporary worker (tw-…, not in the list) is judged like its parent: a refused
 *  parent refuses the worker, and otherwise the worker's own policy record (lib/worker-grants: the parent's owner and its web
 *  decision carried over) decides, as the policy gate judges its calls. No parent found: refused. */
function memberWebRefusedIn(agentName, all, { getVirtual = () => null, isMemberOwned = () => false, isWalletAgent = () => false } = {}) {
  try {
    const deps = { isMemberOwned, isWalletAgent: (n) => { try { return !!isWalletAgent(n); } catch { return true; } } };
    const refused = (r) => { const p = toolPolicy.policyFor(r, deps); return !(p && p.rules && (p.rules.web === 'allow' || p.rules.web === 'ask')); };
    const list = Array.isArray(all) ? all : [];
    const own = list.find((a) => a && a.name === agentName);
    if (own) return refused(own);
    const v = getVirtual(agentName);
    const parent = v && v.parent ? list.find((a) => a && a.name === v.parent) : null;
    if (!parent) return true;
    if (refused(parent)) return true;
    return refused(workerGrants.workerRecord(agentName, parent, { isWalletAgent: deps.isWalletAgent }));
  } catch { return true; }
}
/** Does this temporary worker's Claude client turn also get the hub's search? Only a worker the research runner marked
 *  (searchBoth), with tools, whose client keeps its own tools (hands mode 'hub' already searches with the hub's). */
function searchBothApplies(virtual, { hubHands = false, sandboxWithheld = false } = {}) {
  return !!(virtual && virtual.searchBoth === true && virtual.toolScope !== 'none' && !hubHands && !sandboxWithheld);
}
/** Adds and allows the supplemental "hub" MCP tools, defaulting to WebSearch and WebFetch.
 * Without `applies` it returns queryOptions untouched. */
function withSearchBoth(queryOptions, applies, makeServer, toolNames = SEARCH_BOTH_TOOLS) {
  if (!applies) return queryOptions;
  queryOptions.mcpServers = { ...(queryOptions.mcpServers || {}), hub: makeServer() };
  queryOptions.allowedTools = [...new Set([...(queryOptions.allowedTools || []), ...toolNames.map(t => `mcp__hub__${t}`)])];
  return queryOptions;
}

// Automatic continuation at the step limit (lib/auto-continue, setting autoContinueLimit): a reply that stops at
// CLIENT_MAX_TURNS before its work is done is carried on by itself in the next leg (streamViaSdkReply runs streamViaSdk once per leg): the same session resumed with
// "continue", on the same stream, under the same turn (origin, hand-off/job/task attribution, permissions, Stop signal).
// At most autoContinueLimit legs in a row; then the reply says so and offers Continue. 0 = off (the old stop).
const autoContinueLib = require('./auto-continue');
function autoContinuePrompt(leg, max) {
  return `continue\n\n(Your Maestro: your previous reply reached the ${CLIENT_MAX_TURNS}-step limit one reply may take, so it was picked up again automatically, ${leg} of at most ${max} times in a row. Carry on with the same work where you stopped.)`;
}
/** The quiet line that starts a continued reply (the same words on every page: it is reply text). */
function autoContinueLine(steps) { return `_Still working: picked up again after ${steps.toLocaleString('en-US')} steps._\n\n`; }
/** The guard's words when a piece of work was continued `count` times in a row and reached the limit again. */
function autoContinueStoppedText(count) {
  return `\n\n**Stopped after ${count} automatic continuation${count === 1 ? '' : 's'}.** This work reached the ${CLIENT_MAX_TURNS}-step limit ${count + 1} times in a row, so your Maestro stopped it here. Everything done so far is kept: press Continue to carry on.`;
}

/** The guard tripped in a turn the hub started: the owner sees that reply open, with a notice on the phone (for_owner).
 *  A hand-off step's reply is the hand-off's report, so its lead reads the same words. A typed turn already shows. */
function autoContinueTellOwner(agentName, origin, count, reason = null) {
  const kind = origin && origin.kind;
  if (!kind || kind === 'user' || kind === 'comms' || kind === 'consultation') return;
  try { handleForOwner(agentName, { reason: reason ? reason : count > 0 ? `Stopped after ${count} automatic continuations at the step limit; press Continue to carry on` : 'Stopped at the step limit; press Continue to carry on', asks: true }); } catch (e) { console.error(`[auto-continue] ${agentName}: owner notice failed: ${e.message}`); }
}

/** The words when a reply reached the step limit and its earlier part (the client's session) could not be found to carry on. */
function autoContinueMissingText() {
  return `\n\n**Stopped at the step limit.** This work reached the ${CLIENT_MAX_TURNS}-step limit, and your Maestro could not pick it up again by itself because the earlier part of this conversation was not found. Everything done so far is kept: press Continue to carry on.`;
}
/** Ends a reply whose next leg cannot resume its session: the words and Continue on the open stream, saved as the reply's last piece,
 *  the owner told for a hub-started turn, and the stream closed (the previous leg left it open). `count` = continuations so far. */
function autoContinueSessionMissingStop(agentName, res, options, count, sessionId) {
  const o = options.origin || {};
  console.log(`[auto-continue] ${agentName}: session ${sessionId || '(none)'} not found, not continued (origin ${o.kind || 'user'}${o.handOff ? ` hand-off ${o.handOff}` : ''})`);
  const note = autoContinueMissingText();
  try {
    sendSSE(res, makeChunk(note, 'claude-sdk'));
    sendSSE(res, makeChunk('', 'claude-sdk', { type: 'auto_continue_stopped', count }));
  } catch {}
  if (!options.ephemeral) { try { appendConversationLog(agentName, 'assistant', note.trim(), false, { autoContinueStopped: count }); } catch (e) { console.error(`[auto-continue] ${agentName}: could not save the stop: ${e.message}`); } }
  autoContinueTellOwner(agentName, options.origin, count, 'Stopped at the step limit and could not pick up again by itself; press Continue to carry on');
  try { sendSSEDone(res); } catch {}
  if (!res.writableEnded) { try { res.end(); } catch {} }
}

/** A custom Anthropic endpoint (ANTHROPIC_BASE_URL in the hub's environment, its private store, or the Claude client's
 *  user settings): the saved API key is never sent there, so no turn runs on the key. */
function customAnthropicEndpoint() {
  const official = (v) => /^https:\/\/api\.anthropic\.com\/?$/.test(String(v || '').trim());
  const set = (v) => v != null && String(v).trim() !== '' && !official(v);
  if (set(process.env.ANTHROPIC_BASE_URL)) return true;
  try { const hs = require('./hub-secrets'); if (hs.has('ANTHROPIC_BASE_URL') && set(hs.get('ANTHROPIC_BASE_URL'))) return true; } catch { /* no store */ }
  try {
    const dir = process.env.CLAUDE_CONFIG_DIR || require('path').join(require('os').homedir(), '.claude');
    const j = JSON.parse(require('fs').readFileSync(require('path').join(dir, 'settings.json'), 'utf8'));
    if (j && j.env && set(j.env.ANTHROPIC_BASE_URL)) return true;
  } catch { /* no user settings */ }
  return false;
}
let _keyProxy = null;
/** The one loopback proxy that holds the Anthropic key (lib/key-proxy), created on first use. The key never leaves it. */
function keyProxy() {
  if (!_keyProxy) {
    _keyProxy = require('./key-proxy').createKeyProxy({
      getKey: () => require('./settings').getProviderKey('anthropic') || '',
      enabled: () => { try { return planUsage.getPlanUsage().policy().viaKey === true && !customAnthropicEndpoint(); } catch { return false; } },
      gate: ({ model, turnId }) => require('./spend-gate').refusal({ provider: 'anthropic', model: 'anthropic/' + String(model || '').replace(/^claude-sdk\//, ''), agent: turnId || null }) || null,   // turnId is the agent's name (keyedLaunch)
      // The proxy books every call it forwards (the client's own result line is not used on a key turn), so a cut or stopped turn is booked too.
      book: ({ model, turnId, usage, complete }) => {
        try {
          const u = usage || {}; const bare = String(model || '').replace(/^claude-sdk\//, ''); const full = 'anthropic/' + bare;
          const costUsd = ledger.estimateCost(full, u.input_tokens || 0, u.output_tokens || 0, { cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0 });
          ledger.record({ agent: turnId || null, ...ledgerCallerOf(turnId), model: full,
            inputTokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), outputTokens: u.output_tokens || 0,
            costUsd, tools: null, ok: complete === true });
        } catch { /* a booking failure never breaks a call */ }
      },
      upstream: process.env.HUB_KEY_PROXY_UPSTREAM || 'https://api.anthropic.com',   // tests and proofs only; the module refuses anything but api.anthropic.com or loopback
    });
  }
  return _keyProxy;
}
/** The last step before a Claude client starts on the API key: allowed (eligible turn), the fallback still on and no custom
 *  endpoint NOW, and a key saved: the client's environment gets a per-turn proxy token and the loopback proxy's address
 *  (ANTHROPIC_API_KEY=token, ANTHROPIC_BASE_URL=http://127.0.0.1:port); the real key stays in the hub process.
 *  Returns the token (to strip from logs and to revoke when the turn ends) or ''. */
async function keyedLaunch(launchOptions, allowed, turnId = null) {
  if (!allowed) return '';
  let still = false; try { still = planUsage.getPlanUsage().policy().viaKey === true && !customAnthropicEndpoint(); } catch { still = false; }
  if (!still || !require('./settings').getProviderKey('anthropic')) return '';
  // the turn's own model only: the proof showed the client's background calls use it too
  const models = [launchOptions.model || (launchOptions.options && launchOptions.options.model)].filter((m) => typeof m === 'string' && m);
  try {
    const { token, baseUrl } = await keyProxy().issue({ turnId: turnId == null ? null : String(turnId), models: [...new Set(models)] });
    launchOptions.env = { ...require('./billing').viaKeyEnv(launchOptions.env || {}, token), ANTHROPIC_BASE_URL: baseUrl };
    return String(token);
  } catch (e) { console.error(`[key-proxy] could not start: ${e && e.message}`); return ''; }
}
/** Will this agent's Claude client run with its own tools off (hub hands, or a boxed agent on a claude-sdk/ model)? The
 *  same rule as handsForTurn, without starting anything. (No longer a condition for the API key: the key proxy serves any agent.) */
async function clientToolsOff(agentName) {
  try {
    const all = await getAgents();
    let agent = turnAgentRecord(agentName, all);
    let runModel = agent ? String(agent.model || '') : '';
    if (!agent) { const v = temporalWorkers.getVirtual(agentName); if (v && v.parent) agent = all.find(a => a.name === v.parent) || null; if (v) runModel = String(v.model || ''); }
    if (!agent) return false;
    if (sandboxLib.getSandbox().isSandboxed(agent) && /^claude-sdk\//.test(runModel)) return true;
    return hubToolsLib.modeFor(agent, (k) => { try { return require('./settings').getSetting(k); } catch { return undefined; } }) === 'hub';
  } catch { return false; }
}
/** The plan used up for this Claude-client model and the API-key fallback on (lib/plan-usage refusedFor, policy().viaKey),
 *  a key saved and the monthly cap not reached: { resetsAt }, else null. The key itself is read only where the turn's
 *  client environment is built. */
function viaKeyFor(model, agent) {
  try {
    const pu = planUsage.getPlanUsage();
    if (!pu.policy().viaKey) return null;
    if (customAnthropicEndpoint()) return null;   // the saved key goes only to Anthropic's own service
    const r = pu.refusedFor(model, { forKey: true });
    if (r.probe) return { probe: true };   // this turn tries the plan on the original model (no key, no substitute): the plan may be back
    if (!r.refused) return null;
    if (!require('./settings').getProviderKey('anthropic')) return null;
    const bare = String(model || '').replace(/^claude-sdk\//, '');
    if (require('./spend-gate').refusal({ provider: 'anthropic', model: 'anthropic/' + bare, agent })) return { limitReached: true, resetsAt: r.resetsAt || null };   // display only: never a key turn (the chat entry drops it)
    return { resetsAt: r.resetsAt || null };
  } catch { return null; }
}
async function streamViaSdkReply(agentName, userMessage, images, res, options = {}) {
  const max = autoContinueLib.limit();
  const startedAt = Date.now();
  let leg = 0, message = userMessage, legImages = images, legOptions = options;
  for (;;) {
    const outcome = { continuing: false, sessionId: null };
    try {
      await streamViaSdk(agentName, message, legImages, res, { ...legOptions, autoContinue: { leg, max, outcome } });
    } catch (e) {
      if (!(e && e.autoContinueSessionMissing)) throw e;
      autoContinueSessionMissingStop(agentName, res, options, leg - 1, legOptions.resumeSessionId);
      return;
    }
    if (!outcome.continuing) return;
    // Stop pressed during the join: the leg already closed nothing (the stream stays open), so close it here.
    if ((options.signal && options.signal.aborted) || res.writableEnded || res.destroyed) {
      console.log(`[auto-continue] ${agentName}: stopped during the join after leg ${leg + 1}; not continued`);
      try { sendSSEDone(res); } catch {}
      if (!res.writableEnded) { try { res.end(); } catch {} }
      return;
    }
    // The previous leg's session must be there to carry on; otherwise stop plainly (never a fresh session told only "continue").
    if (!sdkSessionFile(outcome.sessionId)) { autoContinueSessionMissingStop(agentName, res, options, leg, outcome.sessionId); return; }
    leg += 1;
    const origin = options.origin || {};
    console.log(`[auto-continue] ${agentName}: continuation ${leg}/${max} (origin ${origin.kind || 'user'}${origin.handOff ? ` hand-off ${origin.handOff}` : ''}${origin.task ? ` task ${origin.task}` : ''}${origin.job ? ` job ${origin.job}` : ''}), ${leg * CLIENT_MAX_TURNS} steps so far, ${Math.round((Date.now() - startedAt) / 1000)} s, session ${outcome.sessionId}`);
    message = autoContinuePrompt(leg, max);
    legImages = [];
    // The turn's one-time notices (plan fallback, plan warning, Auto model) were shown on the first leg; the model override stays.
    legOptions = { ...options, planFallback: null, planWarning: null, viaKey: options.viaKey ? { ...options.viaKey, quiet: true } : null, keyLimitHit: null, autoPicked: null, carriedBox: null, continuationLeg: leg, resumeSessionId: outcome.sessionId, leadText: autoContinueLine(leg * CLIENT_MAX_TURNS) };
  }
}

/** One leg of a reply: one Claude client run (streamViaSdkReply runs the legs). */
async function streamViaSdk(agentName, userMessage, images, res, options = {}) {
  const { ephemeral, signal, modelOverride } = options;
  const ac = options.autoContinue || null;   // { leg, max, outcome }: set by streamViaSdkReply (none: the old stop at the limit)
  const moduleV = (typeof temporalWorkers.isModuleTurn === 'function' && temporalWorkers.isModuleTurn(agentName)) ? temporalWorkers.getVirtual(agentName) : null;   // a module's agent turn: restricted and ephemeral
  const sdk = await loadSdk();

  const agentModel = modelOverride || await getAgentModel(agentName);
  // Use model ID directly - no normalization/fallback
  // The model in agents.json should be the exact SDK model name
  const sdkModel = agentModel.replace(/^claude-sdk\//, '');

  console.log(`[SDK ${agentName}] Model: ${sdkModel}`);

  // Load agent context (system prompt). Search hits for this message travel with the message (hitsOut): a resumed
  // session never sees a changed system prompt, so hits placed there were invisible after the first turn.
  const sdkHits = {};
  let agentContext = await loadAgentContext(agentName, 'hub', { recallQuery: userMessage, hitsOut: sdkHits });

  // Session resumption
  let resumeSessionId = null;
  let isResuming = false;

  // A continued leg resumes the session its previous leg ran in (an ephemeral turn's session is not the stored one).
  const storedSessionId = options.resumeSessionId || getAgentSessionId(agentName);
  if (storedSessionId) {
    const sessionFile = sdkSessionFile(storedSessionId);
    if (sessionFile) {
      resumeSessionId = storedSessionId;
      isResuming = true;
      console.log(`[SDK ${agentName}] Auto-resuming session ${storedSessionId}`);
    } else {
      if (options.resumeSessionId || options.continuationLeg) {
        // A continued leg never starts over with only "continue": nothing has been taken or sent yet; streamViaSdkReply stops the work plainly.
        const e = new Error(`session ${storedSessionId} not found for a continued leg`);
        e.autoContinueSessionMissing = true;
        throw e;
      }
      console.log(`[SDK ${agentName}] Stored session ${storedSessionId} missing, starting fresh`);
      clearAgentSessionId(agentName);
    }
  }
  let sessionIdSeen = resumeSessionId;   // for the compaction tracker (lib/compaction)
  // A fresh session with an archive behind it (after an agent-authored compression, or a New Session):
  // seed the context with the most recent turns verbatim, so the agent resumes mid-thought.
  if (!isResuming && !ephemeral) {
    // The verbatim tail scales with the window: ~6% of it (24K chars on 200K, 150K chars on 1M), so a big model resumes with real depth.
    try { if ((transcript.stats(agentName) || {}).entries > 0) agentContext = await loadAgentContext(agentName, 'hub', { recallQuery: userMessage, hitsOut: sdkHits, recentFromArchive: true, recentChars: Math.min(150000, Math.round(contextWindow.windowFor(sdkModel) * 0.06 * 3.6)) }); } catch {}
  }

  // When resuming, send only the raw user message (SDK has conversation history).
  // Interjections that missed their turn (arrived too late, turn aborted, never
  // acknowledged by the SDK) are delivered here, ahead of the new message.
  const carriedInterjections = ephemeral || options.compactionTurn === true ? [] : sdkInterject.takeUndelivered(agentName);   // a compression turn takes nothing
  if (carriedInterjections.length > 0) {
    console.log(`[interject] Delivering ${carriedInterjections.length} carried-over interjection(s) to ${agentName} with this turn`);
  }
  const carriedSettle = carriedSettler(agentName, carriedInterjections);   // settled in the turn's finally (below), or by the caller when this throws first
  if (options.carriedBox) options.carriedBox.settler = carriedSettle;
  let carriedAcked = carriedSettle.acked;
  let carriedReceived = false;   // the model received the prompt: the client's stream produced a model message (stream event, assistant message, tool result) or a successful result
  // Held items leave the in-flight list once this turn's reply is saved, and only after the model received them; carriedAcked is set
  // only after the write succeeded (a failure is tried again at the next save and at the end).
  const ackCarried = () => { if (carriedAcked || !carriedReceived) return; if (carriedSettle.ack()) carriedAcked = true; };
  const effectiveMessage = (moduleV ? moduleTurnHistoryBlock(moduleV) : '') + sdkInterject.formatCarried(carriedInterjections) + userMessage;
  // Pictures that came with those carried interjections go with this turn's own pictures.
  const turnImagePaths = [...(images || []), ...sdkInterject.carriedImages(carriedInterjections).filter(p => !(images || []).includes(p))];

  // Live interjection channel: keeps the SDK's streaming input open for the whole
  // turn so operator messages can be pushed in mid-run (see lib/sdk-interject.js).
  const ijChannel = new sdkInterject.SdkInterjectionChannel({
    drain: () => drainInterjections(agentName),
    peek: () => takeableCount(agentName),
    contentFor: (ij, text) => [...imagesToAnthropicFormat(ij.images), { type: 'text', text }],   // an interjection with pictures: image blocks, then the words
  });
  sdkInterjectChannels.set(agentName, ijChannel);

  // Text that goes ahead of the user's words: the context update for a resumed session (lib/context-refresh) and
  // this message's search hits. Set once the system prompt is known (below), read when the query starts.
  let contextPrefix = '';
  let contextRefreshPlan = null;

  // Build user content (text + images)
  function inputGenerator() {
    const userContent = [];

    // Add images as Anthropic content blocks (imagePaths from saved uploads)
    if (turnImagePaths.length > 0) {
      for (const p of turnImagePaths) {   // a module turn's pictures are data URLs held in memory; everything else is a saved file
        const m = typeof p === 'string' ? p.match(/^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/) : null;
        if (m) userContent.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
        else userContent.push(...imagesToAnthropicFormat([p]));
      }
    }

    // Add text content (strip [Image: ...] refs since actual images are included)
    const cleanMsg = (contextPrefix + effectiveMessage.replace(/\[Image: [^\]]+\]\n*/g, '')).trim();
    if (cleanMsg) {
      userContent.push({ type: 'text', text: cleanMsg });
    }

    const initialContent = userContent.length === 1 && userContent[0].type === 'text'
      ? userContent[0].text
      : userContent;
    // Yields the initial message, then any operator interjections as they arrive,
    // and ends once the SDK has acknowledged everything and produced its result.
    return ijChannel.stream(initialContent);
  }

  // Abort on client disconnect
  const abortController = new AbortController();
  if (signal) {
    signal.addEventListener('abort', () => abortController.abort(), { once: true });
  }
  // A browser disconnect no longer aborts the turn (it detaches it, see handleChatStreamReserved); POST /api/chat/stop does.

  // SSE headers (skip for fakeRes in non-streaming mode)
  if (typeof res.writeHead === 'function' && !options.continuationLeg && !res.headersSent) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
  }
  try { res.write(': ping\n\n'); } catch {}

  // Heartbeat
  const heartbeatTimer = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) {
      try { res.write(': heartbeat\n\n'); } catch {}
    }
  }, HEARTBEAT_INTERVAL_MS);

  let fullResponse = '';
  let textAfterTool = false;   // the next text after the agent's own tool call starts a new paragraph
  const voiceMood = createVoiceMood({ enabled: !ephemeral && options.voice === true && (options.faceMood === true || options.moodStrip === true), res, model: sdkModel, signal, turnId: options.voice === true ? ((turnRegistry.get(agentName) || {}).turnId || null) : null });   // face view: the leading mood tag
  // The one place reply text enters the reply, after the tag filter: nothing shown, spoken or saved ever carries a valid leading tag.
  const emitReplyText = (t) => {
    if (!t) return;
    if (textAfterTool) { textAfterTool = false; const sep = paragraphAfterTool(fullResponse); if (sep) { fullResponse += sep; sendSSE(res, makeChunk(sep, sdkModel)); } }
    fullResponse += t;
    sendSSE(res, makeChunk(t, sdkModel));
  };
  // A continued leg starts with the quiet line (streamViaSdkReply): shown on the open stream and saved with this leg's reply.
  // On the stream it follows the previous leg's text, so it starts a new paragraph there; the saved leg starts with it.
  if (options.leadText) { fullResponse = options.leadText; sendSSE(res, makeChunk(`\n\n${options.leadText}`, sdkModel)); }
  let noticePrefix = '';   // notices shown at the top of the reply (plan-limit fallback, Auto model verdict), kept in the saved reply
  // Signed-out Claude client: said once per turn, in plain words (SIGN_IN_HELP), with the client's own text kept as detail.
  const claudeAuth = require('./claude-auth');
  const { SIGN_IN_HELP, isSignInFailure } = claudeAuth;
  let signInDetail = '';      // the client's own words, with links, addresses and long tokens removed (max 300 chars): not shown as the reply, saved on the row and sent in the event
  let signInRaised = false;   // the event and the help were sent for this turn
  let sdkErrorSeen = null;    // the SDK's error mark on an assistant message ('authentication_failed' ...)
  const raiseSignIn = (raw) => {
    if (!signInDetail) signInDetail = claudeAuth.sanitizeSignInDetail(raw);
    if (signInRaised) return;
    signInRaised = true;
    sendSSE(res, makeChunk('', sdkModel, { type: 'claude_signin', detail: signInDetail }));
    sendSSE(res, makeChunk(SIGN_IN_HELP, sdkModel));
    fullResponse += SIGN_IN_HELP;
  };
  let lastSavedLength = 0;
  activeResponses.set(agentName, { get fullResponse() { return fullResponse; }, startTs: Date.now(), lastSavedLength: 0, ephemeral: !!ephemeral });

  // Incremental save — periodically persist partial response so restarts don't lose work
  const saveProgressNow = (minGrowth, withActivity = false) => {
    // the save before an interjection also carries the tool rows so far, so it is written even with no new text
    const flushMeta = withActivity && !ephemeral ? activityForFlush(agentName, fullResponse) : undefined;
    // a save that failed leaves the reply marked unsaved, so the next tick tries again even when no new text came
    if ((fullResponse.length > lastSavedLength + minGrowth || (flushMeta && fullResponse.trim())) && !ephemeral && appendConversationLog(agentName, 'assistant', fullResponse, lastSavedLength > 0, withDeliveredHeld(flushMeta, carriedSettle, carriedReceived))) {
      lastSavedLength = fullResponse.length;
      const tracked = activeResponses.get(agentName);
      if (tracked) tracked.lastSavedLength = lastSavedLength;
      ackCarried();   // the reply to the prompt that carried them is on disk (its line records their ids: deliveredHeldIds)
    }
    retryUnloggedInterjections(agentName);
  };
  const incrementalSaveTimer = setInterval(() => guardedSave(agentName, () => saveProgressNow(100)), 5000);
  // queueInterjection saves the reply so far first, so the interjection's line lands after the text it interrupted.
  activeResponses.get(agentName).flush = () => guardedSave(agentName, () => saveProgressNow(0, true));

  // SDK subagent tracking. A message produced inside a sub-agent carries
  // parent_tool_use_id = that sub-agent's Agent tool_use id; the Agent tool's
  // own result arrives top-level with that id in its tool_result block.
  const sdkWorkers = new SdkWorkerTracker();

  // Context usage tracking. The window comes from the model id (200K, or 1M for `[1m]` ids),
  // optionally narrowed by the agent's `contextBudget`; see lib/context-window.js.
  let contextBudget = null;
  try { contextBudget = ((await getAgents()).find(a => a.name === agentName) || {}).contextBudget ?? null; } catch {}
  const ctxWin = contextWindow.effectiveWindow(sdkModel, contextBudget);
  if (ctxWin.note) console.warn(`[SDK ${agentName}] ${ctxWin.note}`);
  const CONTEXT_LIMIT = ctxWin.window;
  let lastInputTokens = 0;
  let totalOutputTokens = 0;
  let stepLimitHit = false;   // the client stopped at CLIENT_MAX_TURNS: said in plain words, not as a crash
  let autoContinuing = false;   // ...and the next leg carries on by itself (streamViaSdkReply)
  let autoContinueStopped = null;   // ...and the runaway guard stopped it after this many automatic continuations
  let contextWarningLevel = 0; // 0=none, 1=warning(75%), 2=critical(90%)
  let turnCount = 0;
  let toolCallCount = 0;
  let sdkReasoningSent = false;   // a thinking block was shown: the next one starts a new paragraph
  const promptNum = (promptCounts.get(agentName) || 0) + 1;
  promptCounts.set(agentName, promptNum);

  // Progress tracking for live-activity bar
  const progressState = { phase: 'model', detail: '', start: Date.now(), phaseStart: Date.now() };
  // Every second, also after the browser that started the turn has gone: sendSSE then feeds the hub's turn tracker,
  // which relays it (turn_progress) to every other page following the turn.
  const progressTicker = setInterval(() => {
    try {
      const now = Date.now();
      sendSSE(res, makeChunk('', sdkModel, {
        type: 'progress',
        phase: progressState.phase,
        detail: progressState.detail,
        turn: turnCount || 1,
        phase_ms: now - progressState.phaseStart,
        total_ms: now - progressState.start,
      }));
    } catch {}
  }, 1000);

  let keyProxyToken = '';   // this turn's key-proxy token (lib/key-proxy), revoked in the finally below
  try {
    // Build Hub MCP server with memory, agent consultation, and workspace tools
    const hubMcp = await buildHubMcpServer(agentName, res, sdk, { consultationDepth: options.consultationDepth || 0, consultedBy: options.consultedBy || null, abortSignal: abortController.signal, ephemeral: !!options.ephemeral, tigerTeam: !!options.tigerTeam, voiceTurn: voiceTurnCtx(options, { consultationDepth: options.consultationDepth || 0, consultedBy: options.consultedBy || null, tigerTeam: !!options.tigerTeam, ephemeral: !!options.ephemeral }) });

    // Delegation policy: prefer agents inside the platform over the SDK's built-in sub-agent tool.
    const workerMode = workerPolicy.getMode();
    let workerRoster = [];
    if (!moduleV) try { workerRoster = workerPolicy.buildRoster(await peerAgents(agentName), { selfName: agentName, isActive: isAgentActive }); } catch {}
    // A consulted (ephemeral) agent cannot consult further, so it gets no delegation text.
    const workerPolicyText = ephemeral ? '' : workerPolicy.policyText(workerMode, workerRoster, { isolated: isIsolatedTurn(agentName) }) + (await teamGuidanceTextFor(agentName)) + (await askLeadTextFor(agentName)) + (await verifiedFiguresTextFor(agentName)) + (await workPracticesTextFor(agentName)) + researchGuidanceFor(agentName, options.consultationDepth || 0, !!options.tigerTeam);
    // Every real agent, consulted ones included: their shell dies with the turn, run_job does not.
    const jobsPolicyText = (temporalWorkers.isVirtual(agentName) ? '' : jobs.policyText() + scheduledTasks.policyText()) + timeZoneLib.policyText() + (ephemeral ? '' : allowancesPromptText(agentName, await getAgents()));
    const visualsText = ephemeral ? '' : (await visualsTextFor(agentName)) + connectorsTextFor(agentName, options.consultationDepth || 0) + (await hubBriefTextFor(agentName)) + projectGuidanceFor(agentName, options.consultationDepth || 0);   // pictures, charts, diagrams: how to show one; data connectors; projects (behaviour change project-titles)
    console.log(`[SDK ${agentName}] sdkWorkers=${workerMode}, platform workers: ${workerRoster.map(w => w.name + (w.busy ? '*' : '')).join(', ') || 'none'}`);

    // Auto-compact BEFORE the API wall. The SDK's own window estimate can exceed what the API
    // enforces (it said 1M for plain `claude-fable-5-1`; the API allows 200K), and the inline
    // `settings.autoCompactWindow` was not honoured (sessions ran past 250K). The binary
    // documents CLAUDE_CODE_AUTO_COMPACT_WINDOW as the enforcement knob, so pass the real window.
    // Always derived from CONTEXT_LIMIT (model id + contextBudget), never from what the SDK reports.
    // With agent-authored compression on (dry or on), the provider's own compaction is only a guard at
    // the very top of the window: the hub's threshold (lib/compaction) comes first and the AGENT writes
    // the carry-forward. With it off, the provider's usual point applies.
    const hubCompactionMode = compaction.settingsFor(agentName).mode;
    const autoCompactWindow = Number(process.env.HUB_SDK_AUTO_COMPACT_WINDOW) || (hubCompactionMode !== 'off' ? Math.round(CONTEXT_LIMIT * 0.95) : contextWindow.compactAt(CONTEXT_LIMIT));
    console.log(`[SDK ${agentName}] Context window ${contextWindow.label(CONTEXT_LIMIT)}${contextBudget ? ` (contextBudget ${contextBudget})` : ''}, compacting at ${autoCompactWindow.toLocaleString()}`);
    // Sandbox (lib/sandbox): the Claude client never runs in the agent's container and no sign-in is ever copied into
    // one. A sandboxed agent's client stays on the host (built-in shell/file/web tools off, only the allow-listed
    // built-ins: lib/client-isolation) and its hands are the hub's versions (the "hub" MCP server below), which act
    // inside the container. If the box cannot be used, the hands are withheld for the turn and the agent is told,
    // rather than running on the host.
    let sandboxWithheld = false;
    // Hands (lib/hub-tools): with tools=hub (always, for a sandboxed agent on a claude-sdk/ model: handsForTurn) the
    // client stays on the host with its built-in shell/file/web tools off and uses the hub's versions.
    const hands = await handsForTurn(agentName, { consultationDepth: options.consultationDepth || 0, signal: abortController.signal });
    const hubHands = hands.mode === 'hub';
    const readOnlyHelper = temporalWorkers.getVirtual(agentName)?.toolScope === 'read';
    const policyHook = gate.sdkHook({ agentName, cwd: hubHands ? hands.tools.cwd : process.cwd(), boxed: !!hands.sandboxed, origin: options.origin || null, notify: (ev) => sendSSE(res, makeChunk('', sdkModel, ev)) });
    // A module turn: no sandbox wrapper; moduleSdkOverrides (below) drops the hands server and every built-in.
    if (!moduleV) try {
      const sb = sandboxLib.getSandbox();
      const recSb = hands.agent;
      if (recSb && sb.isSandboxed(recSb)) {
        sandboxWithheld = hands.withheld;
        if (!sandboxWithheld) console.log(`[sandbox] ${agentName}: hands run in ${sb.containerName(recSb)} (client on the host, cwd ${hands.tools.cwd})`);
      }
    } catch (e) { console.warn(`[sandbox] ${agentName}: ${e.message}`); }
    if (sandboxWithheld) sendSSE(res, makeChunk(sandboxWithheldNotice(hands.withheldCode), sdkModel));
    const handsNote = hubHands ? `

## YOUR HANDS
Your shell, file and web tools are the hub's: Bash, Read, Write, Edit, Glob, Grep, WebSearch and WebFetch on the MCP server "hub" (mcp__hub__Read and so on). They behave like the built-ins of the same names: Read before Edit, exact unique matches, Read shows images and PDF pages. The client's own built-in tools are switched off; nothing else changed.${boxToolsNote(hands.sandboxed && !hands.withheld && hands.pdfTools)}` : '';
    // Client watch (lib/client-watch): the hub spawns the client itself so it knows the pid; once the model has ended
    // its turn, anything still running under the client (a timed-out shell command, the GP agent's 20-minute grep) is killed
    // after a grace period so the client can exit and the turn can close instead of hanging the agent.
    let viaKeySecret = '';   // set below for a turn on the API key: stripped from every logged client line
    const sdkStderr = (data) => { for (const line of String(data).split('\n').map((l) => (viaKeySecret ? l.split(viaKeySecret).join('[key]') : l))) if (/\[ERROR\]|Error:|FATAL|exited|usage credits/i.test(line) && !/authentication_error|MCP server "claude\.ai/.test(line)) console.error(`[SDK ${agentName} stderr] ${line.slice(0, 400)}`); };
    const turnWatch = clientWatch.forTurn({
      agentName, onStderr: sdkStderr, scopeWrap: require('./scope-wrap'), memWatch: require('./mem-watch'), memLimit: () => require('./mem-limit').limitBytes(),   // the client and its Bash children run in a memory-limited scope; without systemd a best-effort watchdog
      onMemoryStop: (t) => { const line = `_⚠ This agent's client ${String(t).replace(/^S/, 's')}._\n\n`; try { sendSSE(res, makeChunk(line, sdkModel)); } catch {} fullResponse += line; },
      onLingering: ({ killed, strike }) => {
        const what = killed.filter(k => k.args !== '(client)').map(k => clientWatch.shortArgs(k.args)).slice(0, 3).join(' | ');
        const line = `_⚠\uFE0F A shell command this agent started kept running after its reply (${what || 'child process'}); your Maestro stopped it so the turn could end${strike > 1 ? ` (strike ${strike})` : ''}._\n\n`;
        try { sendSSE(res, makeChunk(line, sdkModel)); } catch {}
        fullResponse += line;
      },
    });
    const sdkEffort = options && options.workerEffort ? effortLib.forModel(`claude-sdk/${sdkModel}`, options.workerEffort) : options && options.effort ? effortLib.forTurn(`claude-sdk/${sdkModel}`, options.effort, await agentEffort(agentName)) : effortLib.forModel(`claude-sdk/${sdkModel}`, await agentEffort(agentName));   // a person's pick for this turn (Simple page), else the agent's level
    let queryOptions = {
      abortController,
      ...(sdkEffort ? { effort: sdkEffort } : {}),
      // The Claude client never sees the Anthropic API key: with one in its environment it would bill the API instead
      // of the subscription sign-in, silently. The gateway (anthropic/ models) reads the key in the hub process.
      // Every Claude client runs on the host (a boxed agent's hands are in its box), so every one gets the allow-listed
      // environment; the isolation merge below adds its own switches on top.
      env: childEnv.envForAgent(hands.agent, { base: require('./billing').clientEnvWithoutApiKey(process.env), client: 'claude', isLead: leadFor(agentName), set: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(autoCompactWindow), ...(require('./billing').settingsSignInToken() ? { CLAUDE_CODE_OAUTH_TOKEN: require('./billing').settingsSignInToken() } : {}) } }),
      // The SDK's own error lines (API 400s such as "prompt is too long", crashes) otherwise vanish
      // into a debug file under ~/.claude/debug; keep the ones that matter in the hub log.
      stderr: sdkStderr,
      spawnClaudeCodeProcess: turnWatch.spawn,   // the hub spawns the client: pid known, lingering children reaped (lib/client-watch)
      extraArgs: { ...sdkInterject.SDK_EXTRA_ARGS },   // replay acks: tells us when an interjection was consumed
      model: sdkModel,
      ...(adaptiveThinking(sdkModel) ? { thinking: { type: 'adaptive', display: 'summarized' } } : {}),
      includePartialMessages: true,
      // Per-agent tool policy: every tool call (built-ins, hub MCP tools, skills) is classified and decided
      // in the PreToolUse hook; "ask" parks the call on an approval card for up to 10 minutes.
      // A self-check agent's results are also watched (PostToolUse hooks, in memory only): lib/selfcheck.
      hooks: { PreToolUse: [{ hooks: [(input) => readOnlyHelper && input?.tool_name === 'mcp__hub__Bash' ? {} : policyHook(input)], timeout: Math.ceil(approvals.timeoutMs / 1000) + 120 }, { hooks: [(input) => { noteToolForSettings(agentName, input && input.tool_name); return {}; }] }], ...(temporalWorkers.isVirtual(agentName) && temporalWorkers.isSelfCheck(agentName) ? selfCheckResultHooks(agentName) : {}) },
      // acceptEdits by default. HUB_AGENT_PERMISSION_MODE=bypassPermissions in .env gives agents
      // unprompted full access to this machine (trusted single-user installs only).
      permissionMode: SDK_PERMISSION_MODE,
      ...(SDK_PERMISSION_MODE === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {}),
      allowedTools: hubHands ? ['mcp__agent-hub__*', 'mcp__hub__*'] : sandboxWithheld ? ['mcp__agent-hub__*'] : [
        'Bash(*)',
        'Read(*)',
        'Write(*)',
        'Edit(*)',
        'Glob(*)',
        'Grep(*)',
        'NotebookEdit(*)',
        'WebFetch(*)',
        'WebSearch(*)',
        'mcp__agent-hub__*',
      ],
      ...(hubHands || sandboxWithheld ? { disallowedTools: [...hubToolsLib.CLIENT_BUILTINS] } : {}),
      maxTurns: CLIENT_MAX_TURNS,
      tools: { type: 'preset', preset: 'claude_code' },
      mcpServers: {
        'agent-hub': hubMcp,
      },
      settings: {
        autoMemoryEnabled: false,
      },
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        append: agentContext + workerPolicyText + jobsPolicyText + visualsText + handsNote + `

## CONTEXT MANAGEMENT (MANDATORY)
You are running inside My Maestro AI. Your session has a finite context window (~${contextWindow.label(CONTEXT_LIMIT)} tokens). When context fills up, the session DIES — the user sees frozen workers and no explanation. To prevent this:
1. **When you notice context compaction** (the system summarizes earlier messages), this means you're approaching limits. Proactively save important state to memory files.
2. **For long multi-step tasks**, periodically save progress to memory so a new session can continue where you left off.
3. **If you see a context warning** (75% or 90%), immediately: (a) save critical state to memory, (b) finish the current task as concisely as possible, (c) tell the user they should start a fresh conversation soon.
4. **Prefer concise tool output** — use head/tail/limit options on file reads, keep bash output short.
5. **Don't re-read files** you've already read unless absolutely necessary.
6. **Never tell the user the session is full or near its limit on a guess.** Say it only after you have actually seen compaction or a context warning.`,
      },
    };
    // The plan used up and the API-key fallback on (options.viaKey, decided at the chat entry): the same model through the
    // same client on the saved Anthropic key, for this turn only. Only when the client's own tools are off (hub hands, or
    // withheld): its own shell inherits this environment, so an agent on its own tools stays on the plan and is told why.
    // Decided at the client's launch below, the last synchronous moment (nothing is awaited after it): the owner may switch
    // it off, or an endpoint may be set, while this turn is being prepared.
    let viaKeyUsed = false;

    // Member-owned agents never get the Claude client's own sub-agent tool: their parallel help is the hub's
    // temporary workers (spawn_workers), which run on any provider inside the same sandbox.
    const memberOwned = await (async () => { try { const o = await ownerOfAgent(agentName); return !!(o && !adminIdSet().has(String(o))); } catch { return false; } })();
    const blockedTools = workerPolicy.disallowedToolsFor(memberOwned || isIsolatedTurn(agentName) ? 'off' : workerMode);
    const twVirtual = temporalWorkers.getVirtual(agentName);   // temporal worker: enforce its tool scope, never nest
    if (twVirtual) for (const t of temporalWorkers.sdkDisallowedFor(twVirtual.toolScope)) if (!blockedTools.includes(t)) blockedTools.push(t);
    // A check agent has exactly Read, Write, Edit, Glob, Grep and Bash: everything else the client or the hub offers is off.
    if (twVirtual && twVirtual.selfCheck === true) for (const t of temporalWorkers.selfCheckSdkDisallowed()) if (!blockedTools.includes(t)) blockedTools.push(t);
    // ...and the client's own built-in set is exactly those six, or on the hub's hands only ToolSearch (what a boxed agent's
    // isolation gives every boxed client, to load deferred hub tools): a preset tool the disallow list doesn't name (a
    // newer client's additions) can never reach a check agent.
    if (twVirtual && twVirtual.selfCheck === true) queryOptions.tools = hubHands ? ['ToolSearch'] : [...temporalWorkers.SELFCHECK_TOOLS];
    for (const t of (options.excludeTools || [])) {   // e.g. comms turns withholding wallet tools
      const mcpName = `mcp__agent-hub__${t}`;
      if (!blockedTools.includes(mcpName)) blockedTools.push(mcpName);
    }
    if (blockedTools.length > 0) queryOptions.disallowedTools = [...new Set([...(queryOptions.disallowedTools || []), ...blockedTools])];   // sdkWorkers=off
    // (not for a worker without tools or a check agent: their tool scope stays exactly what it is)
    const scopedWorker = !!(twVirtual && (twVirtual.toolScope === 'none' || twVirtual.selfCheck === true));
    // A boxed member's agent (its box running, or withheld for this turn) keeps the Claude client's own WebSearch: the search runs on
    // the model provider's side and touches no file here, so it works on an install with no search key. Its WebFetch stays the hub's
    // checked fetch. Not when the member's web is refused (the client's WebSearch stays off; the hub's answers with the refusal), not
    // when the agent's tool scope blocks WebSearch, and not for a worker without tools or a check agent.
    const clientSearch = !!(memberOwned && !isIsolatedTurn(agentName) && !scopedWorker && (hands.sandboxed || sandboxWithheld) && !blockedTools.includes('WebSearch') && !memberWebRefused(agentName));   // boxed only (review r1): a member's agent on the hub's tools without a box keeps the hub's search
    if (clientSearch) {
      queryOptions.disallowedTools = (queryOptions.disallowedTools || []).filter((t) => t !== 'WebSearch');
      queryOptions.allowedTools = [...new Set([...(queryOptions.allowedTools || []), 'WebSearch'])];
    }
    // The hub's hands for a tools=hub agent, minus tools its scope blocks (and its WebSearch when the client's own is kept above:
    // one search tool). Read-only Bash is a text-only stub.
    if (hubHands && !sandboxWithheld) {
      queryOptions.mcpServers.hub = buildHandsMcpServer(sdk, hands.tools, { blocked: clientSearch ? [...blockedTools, 'WebSearch'] : blockedTools, signal: abortController.signal, readOnlyHelper });
      console.log(`[SDK ${agentName}] hands: hub tools (client built-ins off${hands.box ? ', inside the sandbox' : ''})`);
    }
    // A research helper or reader on the opt-in "both searches" setting: the client's own tools stay, and the hub's
    // WebSearch and WebFetch are added. Client-mode read-only helpers also get the Bash stub.
    const extraHands = searchBothApplies(twVirtual, { hubHands, sandboxWithheld }) ? [...SEARCH_BOTH_TOOLS] : [];
    if (readOnlyHelper && (!hubHands || sandboxWithheld)) extraHands.push('Bash');
    // A member's agent fetches pages through the hub's WebFetch, which resolves the name and refuses this computer and the
    // home network at connect time and on every redirect (lib/web-fetch); the client's own WebFetch only sees the name.
    // An agent kept to itself (lib/isolation) is treated the same way, and its search is the hub's too: the client's own web
    // tools never run for it, so the private-address rule is the one the hub's WebFetch applies.
    const keptTurn = isIsolatedTurn(agentName);
    if ((memberOwned || keptTurn) && !scopedWorker && (!hubHands || sandboxWithheld)) {
      if (!extraHands.includes('WebFetch')) extraHands.push('WebFetch');
      queryOptions.disallowedTools = [...new Set([...(queryOptions.disallowedTools || []), 'WebFetch'])];
      if (keptTurn) {
        if (!extraHands.includes('WebSearch') && !blockedTools.includes('WebSearch')) extraHands.push('WebSearch');
        queryOptions.disallowedTools = [...new Set([...(queryOptions.disallowedTools || []), 'WebSearch'])];
      }
      // A boxed agent whose box is withheld has none of the client's built-ins: its search is the hub's when the client's own was not kept.
      if (sandboxWithheld && !clientSearch && !extraHands.includes('WebSearch')) extraHands.push('WebSearch');
    }
    withSearchBoth(queryOptions, extraHands.length > 0,
      () => buildHandsMcpServer(sdk, hands.tools, { only: extraHands, signal: abortController.signal, readOnlyHelper }), extraHands);

    // A module turn: no Claude Code built-ins, only the module's tools, no hands server, no settings files, and a plain-string
    // system prompt (the module's text and the time-zone policy) instead of the claude_code preset.
    const moduleArgs = moduleV ? { allow: moduleV.moduleTurn.tools.map(t => t.name), systemText: agentContext + timeZoneLib.policyText() } : null;
    if (moduleArgs) queryOptions = moduleSdkOverrides(queryOptions, moduleArgs);

    // Resumed sessions keep their original system prompt: send what changed since this session last saw it.
    if (!ephemeral && !moduleV) {
      try {
        contextRefreshPlan = contextRefresh.getContextRefresh().plan({ agent: agentName, sessionId: resumeSessionId, resumed: !!resumeSessionId, context: queryOptions.systemPrompt.append });
        if (contextRefreshPlan.block) console.log(`[context-refresh] ${agentName}: ${contextRefreshPlan.summary}`);
      } catch (e) { console.error(`[context-refresh] ${agentName}:`, e.message); contextRefreshPlan = null; }
    }
    contextPrefix = `${timeZoneLib.localTimeTag(timeZoneLib.zoneForAgent(agentName))}\n`;   // the person's local date and time, every turn
    // The model this turn actually runs on (lib/model-awareness): a resumed session keeps the system prompt's old model name.
    const maEphemeral = !!ephemeral || String(agentName).startsWith('tw-');
    try {
      const maConfigured = modelOverride ? await getAgentModel(agentName) : agentModel;
      contextPrefix += `${require('./model-awareness').getModelAwareness().line(agentName, { model: agentModel, configured: maConfigured, timeZone: timeZoneLib.zoneForAgent(agentName), ephemeral: maEphemeral })}\n`;
    } catch (e) { console.error(`[model-awareness] ${agentName}:`, e.message); }
    if (voiceNoteFor(options, ephemeral)) contextPrefix += `${voiceNoteFor(options, ephemeral)}\n`;   // per turn: a resumed session keeps its old system prompt
    if (options.continuationLeg) sdkHits.text = '';   // "continue" is not a question: no search hits for it
    contextPrefix += (contextRefreshPlan && contextRefreshPlan.block ? contextRefreshPlan.block : '') + (sdkHits.text ? `<hub_context>\n${sdkHits.text}\n</hub_context>\n\n` : '');
    if (!maEphemeral) { try { require('./model-awareness').getModelAwareness().record(agentName, agentModel); } catch {} }
    if (resumeSessionId) {
      queryOptions.resume = resumeSessionId;
    }

    let sessionCaptured = false;

    // Client isolation (lib/client-isolation): settings sources, MCP servers, claude.ai connectors and (boxed) the
    // built-in allow-list by the agent's class. A temporary worker takes its parent's class (hands.agent is the parent).
    const isolation = clientIsolation.isolationFor({ boxed: !!hands.sandboxed, memberReachable: memberOwned || clientIsolation.isMemberReachable(hands.agent, adminIdSet()), clientWebSearch: clientSearch });
    // cliOptions() pins the external Claude client — see lib/sdk-loader.js
    const launchOptions = { ...clientOptionsFor(queryOptions, isolation, moduleArgs), ...cliOptions() };
    // API key turn: a per-turn key-proxy token, never the key (lib/key-proxy); revoked in the finally.
    viaKeySecret = await keyedLaunch(launchOptions, options.viaKey && !options.viaKey.ineligible && !moduleV, agentName); viaKeyUsed = !!viaKeySecret; keyProxyToken = viaKeySecret;
    const queryIterator = sdk.query({
      prompt: inputGenerator(),
      options: launchOptions,
    });
    if (keyProxyToken) {   // Stop revokes the token at once (destroys its in-flight requests); the finally below stays as the fallback
      const tokenToRevoke = keyProxyToken;
      if (abortController.signal.aborted) { try { keyProxy().revoke(tokenToRevoke); } catch {} }
      else abortController.signal.addEventListener('abort', () => { try { keyProxy().revoke(tokenToRevoke); } catch {} }, { once: true });
    }

    // The plan-limit fallback is visible in the chat, once per turn, before anything else streams.
    if (options.planFallback) {
      const fb = options.planFallback;
      const when = fb.resetsAt ? new Date(fb.resetsAt).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : 'the window resets';
      const line = `_⚠️ ${String(fb.from).split('/').pop()} is at ${fb.reason}; this turn runs on ${String(fb.model).split('/').pop()} until ${when}._\n\n`;
      sendSSE(res, makeChunk('', sdkModel, { type: 'model_fallback', from: fb.from, to: fb.model, utilization: fb.utilization, resetsAt: fb.resetsAt }));
      sendSSE(res, makeChunk(line, sdkModel));
      noticePrefix += line;
    }
    // Plan warning (lib/plan-usage warningFor): text only, no event chunk; saved with the reply like the other notices.
    if (options.planWarning && options.planWarning.line) {
      sendSSE(res, makeChunk(options.planWarning.line, sdkModel));
      noticePrefix += options.planWarning.line;
    }
    // The monthly spending limit stopped the API key (a plan turn, display only): one line at the start of the reply.
    if (options.keyLimitHit && !options.viaKey) {
      let line = ''; try { line = planUsage.limitLine(options.keyLimitHit.resetsAt); } catch {}
      if (line) { sendSSE(res, makeChunk(line, sdkModel)); noticePrefix += line; }
    }
    // A turn on the API key: the cost line comes at the END of the reply (result handler); an agent on its own tools: why not, here.
    if (options.viaKey && !options.viaKey.quiet) {
      let line = '';
      try { line = viaKeyUsed ? '' : options.viaKey.ineligible ? planUsage.getPlanUsage().noKeyHandsLine(options.viaKey.resetsAt) : ''; } catch {}
      if (line) { sendSSE(res, makeChunk(line, sdkModel)); noticePrefix += line; }
    }
    // Auto model: the classifier's verdict and the model answering, as an event and a one-line notice.
    if (options.autoPicked) {
      const p = options.autoPicked;
      const running = `claude-sdk/${sdkModel}`;
      const ev = { type: 'auto_model', category: p.category, model: running, wouldPick: p.wouldPick || null, backend: p.backend || 'builtin', confidence: p.confidence == null ? null : p.confidence, shadow: !!p.shadow, applied: p.applied !== false, reason: p.reason || null, ms: p.ms == null ? null : p.ms };
      const notice = noticeFor(p, agentModel);
      // Event and notice go as two chunks: the pages act on the event and `continue` before reading that chunk's
      // text, so a combined chunk loses the line. The notice is part of the saved reply (noticePrefix).
      sendSSE(res, makeChunk('', sdkModel, ev));
      if (notice) { sendSSE(res, makeChunk(notice, sdkModel)); noticePrefix += notice; }
    }

    for await (const msg of queryIterator) {
      // The client compacted the conversation: context updates sent in earlier messages may be summarised away,
      // so the next turn gets the full current context again (lib/context-refresh).
      if (msg && msg.type === 'system' && msg.subtype === 'compact_boundary') {
        try { contextRefresh.getContextRefresh().forget(agentName); contextRefreshPlan = null; } catch {}
        console.log(`[context-refresh] ${agentName}: client compacted the conversation; full context goes with the next turn`);
      }
      if (abortController.signal.aborted) break;

      // Capture session ID
      if (msg.session_id && !sessionCaptured) {
        sessionCaptured = true;
        sessionIdSeen = msg.session_id;
        if (!ephemeral) {
          setAgentSessionId(agentName, msg.session_id);
        }
        console.log(`[SDK ${agentName}] Session: ${msg.session_id}${isResuming ? ' (resumed)' : ' (new)'}`);
        sendSSE(res, makeChunk('', sdkModel, {
          type: 'session_id',
          session_id: msg.session_id,
          resumed: isResuming,
        }));
      }

      // Plan usage: the client reports the subscription's windows as they change; a "rejected" is the limit biting.
      if (msg.type === 'rate_limit_event') {
        if (!viaKeyUsed) try { planUsage.getPlanUsage().noteEvent(msg.rate_limit_info, sdkModel, agentName); } catch {}   // a key turn's limits are the API's, not the plan's
        const ri = msg.rate_limit_info || {};
        let kind = ri.status === 'rejected' ? 'refused' : 'normal';
        try { kind = planUsage.classifyEvent(ri); } catch {}
        if (viaKeyUsed) kind = 'normal';   // the API's own limits: no plan notices on a key turn
        if (kind === 'extra') {
          let line = null; try { line = planUsage.getPlanUsage().extraUsageLineFor(sdkModel, agentName); } catch {}
          if (line) sendSSE(res, makeChunk(`\n\n${line}`, sdkModel));
        } else if (kind === 'refused') {
          let auto = false; try { auto = planUsage.getPlanUsage().policy().enabled; } catch {}
          // the API-key fallback is on, a key is saved and this agent's own tools are off: the next turn runs on the key
          let onKey = false; try { onKey = !auto && !moduleV && planUsage.getPlanUsage().policy().viaKey && !!require('./settings').getProviderKey('anthropic') && !customAnthropicEndpoint(); } catch {}
          const until = ri.resetsAt ? `, resets ${planUsage.whenText(new Date(Number(ri.resetsAt) * (Number(ri.resetsAt) < 1e12 ? 1000 : 1)).toISOString())}` : '';
          const next = auto ? 'The next turn falls back to the substitute model.' : onKey ? 'The next turn runs on your Anthropic API key.' : 'Under this reply: sign in with a different Claude account, use an API key instead, or wait for the reset.';
          let why = '';
          try { why = planUsage.refusalText(ri); } catch {}
          sendSSE(res, makeChunk(`\n\n_⚠ The Claude plan refused ${sdkModel} (${ri.rateLimitType || 'limit'} reached${until}).${why} ${next}_\n\n`, sdkModel));
          if (!auto && !onKey) sendSSE(res, makeChunk('', sdkModel, { type: 'plan_refused', resetsAt: ri.resetsAt ? (require('./plan-limit').isoOf(ri.resetsAt) || undefined) : undefined }));   // the pages draw the card with the three choices under this reply (lib/ui-plan-fix.js)
        }
        continue;
      }

      // Replay ack: the SDK has just consumed one of OUR user messages.
      if (msg.type === 'user' && msg.isReplay) {
        const ij = ijChannel.ack(msg.uuid);
        if (ij) {
          console.log(`[interject] Delivered to ${agentName} mid-session (${ijChannel.results === 0 ? 'inside running turn' : 'follow-up turn'}): ${ij.netTurnId ? '(' + String(ij.message || '').length + ' characters from a link)' : '"' + ij.message.slice(0, 80) + '"'}`);
          // A follow-up turn continues in the same chat bubble: separate it visibly.
          if (ijChannel.results > 0 && fullResponse && !fullResponse.endsWith('\n\n')) {
            fullResponse += '\n\n';
            sendSSE(res, makeChunk('\n\n', sdkModel));
          }
          sendSSE(res, makeChunk('', sdkModel, { type: 'interjection_received', message: ij.message, ts: ij.ts }));
        }
        continue;
      }

      // A message the client made up itself to report a failure (msg.error set, e.g. 'authentication_failed') is not the
      // model's words. When it is a sign-in failure its text goes nowhere (not streamed, not saved): the plain help replaces it.
      if (msg.error && (msg.type === 'assistant' || msg.type === 'stream_event')) {
        const rawText = msg.type === 'assistant' && Array.isArray(msg.message?.content)
          ? msg.message.content.filter(b => b && b.type === 'text').map(b => b.text || '').join('\n') : '';
        if (isSignInFailure(rawText, msg.error)) {
          if (msg.error === 'authentication_failed') sdkErrorSeen = msg.error;
          raiseSignIn(rawText || String(msg.error));
          continue;
        }
      }
      // The prompt (with any carried items) reached the model: it streamed, answered, called a tool, or the run ended successfully.
      // A message the client made up to report a failure (msg.error) is not the model's.
      if (!msg.error && (msg.type === 'stream_event' || msg.type === 'assistant' || msg.type === 'tool_use_summary' || (msg.type === 'user' && msg.tool_use_result !== undefined) || (msg.type === 'result' && msg.subtype === 'success' && msg.is_error !== true))) carriedReceived = carriedSettle.received = true;

      // Stream events (text deltas, tool use, etc.)
      if (msg.type === 'stream_event') {
        const evt = msg.event;

        // Text delta
        if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta') {
          const text = evt.delta.text || '';
          if (text) {
            // Update progress to streaming phase
            if (progressState.phase !== 'stream') {
              progressState.phase = 'stream';
              progressState.detail = 'Writing';
              progressState.phaseStart = Date.now();
            }
            // If produced inside a subagent, route text to the worker display
            const worker = sdkWorkers.workerFor(msg);
            if (worker) {
              sendSSE(res, makeChunk('', sdkModel, {
                type: 'worker_text_delta',
                worker_id: worker.workerId,
                text,
              }));
            } else {
              emitReplyText(voiceMood.push(text));
            }
          }
        }

        // Thinking (summarized): the reasoning panel. A new thinking block after earlier ones starts a new paragraph.
        else if (evt.type === 'content_block_start' && evt.content_block?.type === 'thinking') {
          if (sdkReasoningSent && !sdkWorkers.workerFor(msg)) sendReasoning(res, sdkModel, '\n\n');
        }
        else if (evt.type === 'content_block_delta' && evt.delta?.type === 'thinking_delta') {
          if (evt.delta.thinking && !sdkWorkers.workerFor(msg)) { sdkReasoningSent = true; sendReasoning(res, sdkModel, evt.delta.thinking); }
        }

        // Tool use start
        else if (evt.type === 'content_block_start' && evt.content_block?.type === 'tool_use') {
          const toolName = evt.content_block.name || 'unknown';
          toolCallCount++;
          // Update progress to tool phase
          progressState.phase = 'tool';
          progressState.detail = toolName;
          progressState.phaseStart = Date.now();
          // If produced inside a subagent, emit as worker tool event
          const worker = sdkWorkers.workerFor(msg);
          if (!worker) { emitReplyText(voiceMood.flush()); textAfterTool = true; }   // the agent's own call: text the tag filter holds goes out first; the next text starts a new paragraph
          if (worker) {
            sendSSE(res, makeChunk('', sdkModel, {
              type: 'worker_tool_start',
              worker_id: worker.workerId,
              tool: toolName,
            }));
          } else {
            sendSSE(res, makeChunk('', sdkModel, {
              type: 'tool_start',
              tool: toolName,
              tool_call_id: evt.content_block.id,
            }));
          }
        }

        // Tool block complete
        else if (evt.type === 'content_block_stop') {
          // Tool result will be surfaced via assistant/user messages below
        }

        // Message start — track turn count and get detailed context usage from SDK
        else if (evt.type === 'message_start') {
          turnCount++;
          // Reset progress to thinking phase
          progressState.phase = 'model';
          progressState.detail = '';
          progressState.phaseStart = Date.now();
          console.log(`[SDK ${agentName}] message_start event received, turn ${turnCount}`);

          // Query SDK for detailed context breakdown (tools, memory, messages, etc.)
          try {
            const ctxUsage = await queryIterator.getContextUsage();
            const toolsCategory = ctxUsage.categories?.find(c => c.name === 'Tools' || c.name === 'tools');
            const mcpToolsCount = ctxUsage.mcpTools?.length || 0;
            const toolTokens = toolsCategory?.tokens || 0;

            console.log(`[SDK ${agentName}] Context: ${ctxUsage.totalTokens?.toLocaleString()}/${ctxUsage.maxTokens?.toLocaleString()} tokens (${ctxUsage.percentage}%) — ${mcpToolsCount} MCP tools, ${toolTokens.toLocaleString()} tool tokens`);
            console.log(`[SDK ${agentName}] Categories:`, ctxUsage.categories?.map(c => `${c.name}:${c.tokens}`).join(', '));

            sendSSE(res, makeChunk('', sdkModel, {
              type: 'context_health',
              input_tokens: ctxUsage.totalTokens || 0,
              output_tokens: totalOutputTokens,
              // ctxUsage.maxTokens/percentage are relative to the compact window we set, not the real window
              context_limit: CONTEXT_LIMIT,
              usage_percent: Math.round(((ctxUsage.totalTokens || 0) / CONTEXT_LIMIT) * 100),
              prompt_num: promptNum,
              tool_calls: toolCallCount,
              tool_tokens: toolTokens,
              mcp_tools: mcpToolsCount,
              categories: ctxUsage.categories,
            }));

            lastInputTokens = ctxUsage.totalTokens || 0;
          } catch (e) {
            // Fallback to basic usage from message_start if getContextUsage fails
            console.log(`[SDK ${agentName}] getContextUsage failed:`, e.message || e);
            if (evt.message?.usage) {
              const u = evt.message.usage;
              const contextTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
              lastInputTokens = contextTokens;
              const usagePercent = Math.round((contextTokens / CONTEXT_LIMIT) * 100);
              console.log(`[SDK ${agentName}] Context (fallback): ${contextTokens.toLocaleString()} tokens (${usagePercent}%)`);
              sendSSE(res, makeChunk('', sdkModel, {
                type: 'context_health',
                input_tokens: contextTokens,
                output_tokens: totalOutputTokens,
                context_limit: CONTEXT_LIMIT,
                usage_percent: usagePercent,
                prompt_num: promptNum,
                tool_calls: toolCallCount,
              }));
            }
          }
        }

        // Message delta — contains cumulative output token count
        else if (evt.type === 'message_delta' && evt.usage) {
          totalOutputTokens = evt.usage.output_tokens || totalOutputTokens;
          // Send live token usage update to frontend for the token bar
          sendSSE(res, makeChunk('', sdkModel, {
            type: 'token_usage',
            usage: {
              prompt_tokens: lastInputTokens,
              completion_tokens: totalOutputTokens,
              total_tokens: lastInputTokens + totalOutputTokens,
            },
          }));
        }
      }

      // Full assistant message — extract tool_use blocks with input
      else if (msg.type === 'assistant' && msg.message?.content) {
        if (msg.message.stop_reason === 'end_turn') turnWatch.expectExit();   // the model is done: the client must exit soon
        for (const block of msg.message.content) {
          if (block.type === 'tool_use') {
            toolCallCount++;
            const inputStr = typeof block.input === 'string' ? block.input : JSON.stringify(block.input || {});
            const inp = (() => { try { return typeof block.input === 'object' ? block.input : JSON.parse(inputStr); } catch { return {}; } })();

            // Produced inside a subagent: emit as worker tool events
            const innerWorker = sdkWorkers.workerFor(msg);
            if (innerWorker) {
              const worker = innerWorker;
              let inputSummary = inp.file_path || inp.command?.substring(0, 120) || inp.pattern || inp.query || inputStr.substring(0, 120);
              sendSSE(res, makeChunk('', sdkModel, {
                type: 'worker_tool_start',
                worker_id: worker.workerId,
                tool: block.name,
                tool_call_id: block.id,
              }));
              sendSSE(res, makeChunk('', sdkModel, {
                type: 'worker_tool_use',
                worker_id: worker.workerId,
                tool: block.name,
                input: inputSummary,
                tool_call_id: block.id,
              }));
              continue;
            }

            // Top-level SDK Agent (subagent) tool call: open a worker panel
            if (block.name === 'Agent') {
              const w = sdkWorkers.register({ id: block.id, input: inp });
              console.log(`[SDK ${agentName}] Subagent spawned: ${w.description} (model: ${w.model}, id: ${w.workerId})`);
              sendSSE(res, makeChunk('', sdkModel, {
                type: 'worker_started',
                worker_id: w.workerId,
                agent_type: 'sdk-agent',
                description: `SDK Worker: ${w.description}`,
                model: w.model,
                prompt: w.prompt || w.description,
              }));
              sendSSE(res, makeChunk('', sdkModel, {
                type: 'tool_use',
                tool: `Agent (${w.model})`,
                input: w.description,
                tool_call_id: block.id,
              }));
              continue;
            }

            let inputSummary = inp.file_path || inp.command?.substring(0, 120) || inp.pattern || inp.query || inputStr.substring(0, 120);
            sendSSE(res, makeChunk('', sdkModel, {
              type: 'tool_use',
              tool: block.name,
              input: inputSummary,
              tool_call_id: block.id,
            }));
          }
        }
      }

      // Tool result — comes back as a user message with tool_use_result
      else if (msg.type === 'user' && msg.tool_use_result !== undefined) {
        const r = sdkWorkers.resolveResult(msg);

        // A tool result produced inside a subagent
        if (r.kind === 'inner') {
          for (const one of r.results) {   // one event per result block, each with its call id
            sendSSE(res, makeChunk('', sdkModel, {
              type: 'worker_tool_result',
              worker_id: r.worker.workerId,
              output: one.output,
              ...(one.id ? { tool_call_id: one.id } : {}),
            }));
          }
        }
        // The Agent tool's own result: the subagent has finished
        else if (r.kind === 'completed') {
          for (const c of r.completed) {
            console.log(`[SDK ${agentName}] Subagent completed: ${c.worker.description} (${c.elapsedMs}ms)`);
            sendSSE(res, makeChunk('', sdkModel, {
              type: 'worker_completed',
              worker_id: c.worker.workerId,
            }));
            // the archive keeps the whole result, tagged as this sub-agent's answer for the worker history
            if (c.full) res.archiveToolOutput?.(c.toolUseId, c.full, { ...(c.meta || {}), worker_id: String(c.worker.workerId), worker_event: 'answer' });
            sendSSE(res, makeChunk('', sdkModel, {
              type: 'tool_result',
              tool_call_id: c.toolUseId,
              output: c.output || `SDK Worker completed: ${c.worker.description}`,
            }));
          }
        }
        else {
          if (r.full) res.archiveToolOutput?.(r.toolUseIds[0], r.full, r.meta);   // the archive keeps the whole result
          sendSSE(res, makeChunk('', sdkModel, {
            type: 'tool_result',
            tool_call_id: r.toolUseIds[0] || '',
            output: r.output,
          }));
        }
      }

      // Tool use summary — alternative tool result event
      else if (msg.type === 'tool_use_summary') {
        const summaryToolId = msg.preceding_tool_use_ids?.[0] || '';
        // A summary covering an Agent tool call means that subagent has finished
        for (const c of sdkWorkers.completeByIds(msg.preceding_tool_use_ids)) {
          console.log(`[SDK ${agentName}] Subagent completed (summary): ${c.worker.description} (${c.elapsedMs}ms)`);
          sendSSE(res, makeChunk('', sdkModel, {
            type: 'worker_completed',
            worker_id: c.worker.workerId,
          }));
        }
        sendSSE(res, makeChunk('', sdkModel, {
          type: 'tool_result',
          tool_call_id: summaryToolId,
          output: msg.summary || 'Done',
        }));
      }

      // Result
      else if (msg.type === 'result') {
        turnWatch.clear();
        if (contextRefreshPlan && !msg.is_error) { try { contextRefreshPlan.commit(sessionIdSeen || msg.session_id); } catch {} contextRefreshPlan = null; }
        // SDK has finished — result text may differ from streamed text
        // Use streamed fullResponse since it was already sent to browser
        emitReplyText(voiceMood.flush());
        const resultSignIn = !!msg.is_error && isSignInFailure(msg.result, sdkErrorSeen);   // the client's sign-in sentence is not a reply
        if (msg.result && !fullResponse && !voiceMood.seen() && !resultSignIn) {   // nothing was streamed (a tag-only reply streamed counts): the result text goes through the same filter
          emitReplyText(voiceMood.push(msg.result) + voiceMood.flush());
        }
        if (noticePrefix && fullResponse && !fullResponse.startsWith(noticePrefix)) fullResponse = noticePrefix + fullResponse;
        // A failed result (rate limit after the client's own retries, overload, crash) is a typed
        // event for the pacing layer, not an answer: a coordinator must not file "API Error: 429"
        // as a specialist's finding.
        try {
          const u = msg.usage || {};
          // msg.total_cost_usd is the SESSION's running total (a resumed session keeps adding), not this
          // turn's cost: booking it per turn multiplied the day's spend by the number of turns. Use the
          // increase since the last result of the same session when known, else price this turn's usage
          // (cache reads at 10%, cache writes at 125% of the input rate).
          let costUsd = null;
          if (typeof msg.total_cost_usd === 'number') {
            const key = `${agentName}|${msg.session_id || ''}`;
            const prev = sessionCostSeen.get(key);
            if (prev != null && msg.total_cost_usd >= prev) costUsd = msg.total_cost_usd - prev;
            sessionCostSeen.set(key, msg.total_cost_usd);
          }
          if (costUsd == null) costUsd = ledger.estimateCost(agentModel, u.input_tokens || 0, u.output_tokens || 0, { cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0 });
          // On a key turn the proxy already booked every call (lib/key-proxy book), so the client's result line is not booked again.
          if (!viaKeyUsed) ledger.record({ agent: agentName, ...ledgerCallerOf(agentName), origin: options.origin && options.origin.kind, model: viaKeyUsed ? `anthropic/${sdkModel}` : agentModel,   // a key turn is API spend
            inputTokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), outputTokens: u.output_tokens || 0,
            costUsd, durationMs: msg.duration_ms, tools: null, ok: !msg.is_error });
          // R24: tokens only (the Claude plan's price is notional; the spend budget prices the turn by its model)
          sendNetTurnUsage(res, agentName, { model: agentModel, inputTokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
            outputTokens: u.output_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0 });
          // A key turn: the short cost line at the END of the reply (display only; the ledger above booked the exact cost).
          if (viaKeyUsed && !msg.is_error) { const endLine = '\n\n' + planUsage.keyCostLine(costUsd); sendSSE(res, makeChunk(endLine, sdkModel)); fullResponse += endLine; }
        } catch {}
        if (msg.is_error || (msg.subtype && msg.subtype !== 'success')) {
          // The step limit for one reply is not a crash: say so, and that the work so far is kept.
          let resultText = String(msg.result || msg.subtype || 'error');
          if (msg.subtype === 'error_max_turns') {
            stepLimitHit = true;
            resultText = `Stopped at the step limit: this reply used all ${CLIENT_MAX_TURNS} tool steps one reply may take, before it could finish.`;
            const sid = msg.session_id || sessionIdSeen;
            if (ac && ac.max > 0 && ac.leg < ac.max && sid && !abortController.signal.aborted) {
              // Carried on by itself (streamViaSdkReply starts the next leg on this stream): no warning, no error event.
              autoContinuing = true; ac.outcome.continuing = true; ac.outcome.sessionId = sid;
            } else if (ac && ac.max > 0 && ac.leg >= ac.max) {
              // The runaway guard: continued ac.leg times in a row and at the limit again. Said plainly, with Continue.
              autoContinueStopped = ac.leg;
              console.warn(`[auto-continue] ${agentName}: stopped after ${ac.leg} automatic continuations (${(ac.leg + 1) * CLIENT_MAX_TURNS} steps, origin ${(options.origin && options.origin.kind) || 'user'})`);
              const note = autoContinueStoppedText(ac.leg);
              sendSSE(res, makeChunk(note, sdkModel)); fullResponse += note;
              sendSSE(res, makeChunk('', sdkModel, { type: 'auto_continue_stopped', count: ac.leg }));
              autoContinueTellOwner(agentName, options.origin, ac.leg);
            } else if (ac && ac.max === 0) {
              // Automatic continuation is off: the stop is said plainly, with Continue (no warning sign: nothing failed).
              autoContinueStopped = 0;
              const note = `\n\n**Stopped at the step limit.** This reply used all ${CLIENT_MAX_TURNS} tool steps that one reply may take, before it could finish. Everything done so far is kept: press Continue to carry on.`;
              sendSSE(res, makeChunk(note, sdkModel)); fullResponse += note;
              sendSSE(res, makeChunk('', sdkModel, { type: 'auto_continue_stopped', count: 0 }));
              autoContinueTellOwner(agentName, options.origin, 0);
            } else {
              const note = `\n\n⚠ **Stopped at the step limit.** This reply used all ${CLIENT_MAX_TURNS} tool steps that one reply may take, before it could finish. Everything done so far is kept: send "continue" and it picks up where it stopped.`;
              sendSSE(res, makeChunk(note, sdkModel)); fullResponse += note;
            }
          }
          if (autoContinuing || autoContinueStopped != null) {
            // no turn_error: a continuation is not an error, and the guard has said what happened in the reply
          } else if (resultSignIn || signInRaised) {
            raiseSignIn(msg.result || sdkErrorSeen || '');   // the sign-in, in plain words (once per turn); no raw diagnostic
          } else {
            const cls = providerPacing.classify(new Error(resultText));
            console.log(`[SDK ${agentName}] result is_error (${msg.subtype || 'error'}) -> turn_error ${cls.kind}`);
            sendSSE(res, makeChunk('', sdkModel, {
              type: 'turn_error',
              kind: cls.kind === 'ok' ? 'error' : cls.kind,
              transient: cls.transient,
              retryAfterMs: cls.retryAfterMs,
              message: resultText.slice(0, 300)
            }));
          }
        } else {
          // A turn went through: if the plan's windows still say "used up" (another subscription may be signed in now), re-read them.
          if (!viaKeyUsed) try { planUsage.getPlanUsage().noteTurnOk(sdkModel); } catch {}   // a key turn says nothing about the plan
        }
        // Close the input stream only when every message we sent has been
        // acknowledged; otherwise the SDK still owes a follow-up turn.
        const runOver = ijChannel.onResult();
        if (!runOver) console.log(`[interject] ${agentName}: result #${ijChannel.results} received, interjection outstanding - holding session open for follow-up turn`);
      }
    }
  } catch (err) {
    console.error(`[SDK ${agentName}] Error:`, err.message);
    emitReplyText(voiceMood.flush());   // held text is not lost to the error notice
    if (!res.writableEnded) {
      // A full context and a plain crash need different messages: the session survives a crash
      // (the next message resumes it), so never announce "Session ended" for one.
      const exit = contextWindow.classifyExit({ message: err.message, usedTokens: lastInputTokens, limit: CONTEXT_LIMIT });
      const isContextDeath = exit.kind === 'context';
      if (!isContextDeath) console.log(`[SDK ${agentName}] Process stopped (${exit.why}) at ${lastInputTokens}/${CONTEXT_LIMIT} tokens; session is intact and resumes on the next message`);

      if (isContextDeath) {
        const usagePercent = Math.round((lastInputTokens / CONTEXT_LIMIT) * 100);
        console.log(`[SDK ${agentName}] Context exhaustion detected: ${lastInputTokens}/${CONTEXT_LIMIT} (${usagePercent}%)`);
        sendSSE(res, makeChunk('', sdkModel, {
          type: 'context_exhausted',
          input_tokens: lastInputTokens,
          context_limit: CONTEXT_LIMIT,
          usage_percent: usagePercent,
          turns_completed: turnCount,
        }));
        sendSSE(res, makeChunk(
          `\n\n🛑 **Session ended — context window full** ` +
          `(${lastInputTokens.toLocaleString()} tokens used over ${turnCount} turns). ` +
          `Start a new conversation to continue — memory and session notes are preserved.`,
          sdkModel
        ));
      } else if (stepLimitHit) {
        // The client exits (code 1) right after reporting the step limit: already said in plain words above.
        if (!autoContinuing && autoContinueStopped == null) sendSSE(res, makeChunk('', sdkModel, { type: 'session_interrupted', error: 'step limit', input_tokens: lastInputTokens, context_limit: CONTEXT_LIMIT, usage_percent: Math.round((lastInputTokens / CONTEXT_LIMIT) * 100), turns_completed: turnCount }));
      } else {
        const signedOutCrash = signInRaised || isSignInFailure(err.message, sdkErrorSeen);
        if (!signedOutCrash) {
          { const cls = providerPacing.classify(err); sendSSE(res, makeChunk('', sdkModel, { type: 'turn_error', kind: cls.kind === 'ok' || cls.kind === 'error' ? 'crash' : cls.kind, transient: cls.transient, retryAfterMs: cls.retryAfterMs, message: String(err.message || 'process stopped').slice(0, 300) })); }
          sendSSE(res, makeChunk('', sdkModel, { type: 'session_interrupted', error: err.message, input_tokens: lastInputTokens, context_limit: CONTEXT_LIMIT, usage_percent: Math.round((lastInputTokens / CONTEXT_LIMIT) * 100), turns_completed: turnCount }));
        }
        if (signedOutCrash) {
          raiseSignIn(err.message);   // a signed-out client: only the sign-in event and the plain help, instead of an error event and "stopped unexpectedly"
        } else {
          sendSSE(res, makeChunk(`\n\n⚠ The agent's process stopped unexpectedly (${err.message.slice(0, 160)}). Your session is intact: send your next message and it resumes where it left off. Anything the agent was in the middle of may need to be repeated.`, sdkModel));
        }
      }
    }
  } finally {
    emitReplyText(voiceMood.flush());   // a stop or an early end: whatever the tag filter still holds
    clearInterval(heartbeatTimer);
    try { turnWatch.clear(); } catch {}
    if (keyProxyToken) { try { keyProxy().revoke(keyProxyToken); } catch {} keyProxyToken = ''; }   // the turn's key-proxy token dies with the turn: normal end, error, Stop, crash (also destroys its in-flight requests)
    clearInterval(incrementalSaveTimer);
    clearInterval(progressTicker);

    // Clean up any frozen SDK workers — emit worker_failed for each
    if (sdkWorkers.size > 0) {
      console.log(`[SDK ${agentName}] Cleaning up ${sdkWorkers.size} orphaned worker(s)`);
      for (const worker of sdkWorkers.drain()) {
        sendSSE(res, makeChunk('', sdkModel, {
          type: 'worker_failed',
          worker_id: worker.workerId,
          error: 'Session ended while worker was active',
        }));
      }
    }

    activeResponses.delete(agentName);

    // Context compression check (lib/compaction): at the agent's threshold, or on its own request, the
    // agent's compression turn runs once THIS turn has fully closed (a couple of seconds later), so the
    // hub does not see the agent as busy. Never for ephemeral (consulted) turns.
    if (!ephemeral && lastInputTokens > 0 && !autoContinuing) {   // not between legs: the work goes on in this session
      const tokensAtEnd = lastInputTokens, limitAtEnd = CONTEXT_LIMIT, sessAtEnd = sessionIdSeen;
      setTimeout(() => { try { const p = compaction.noteUsage(agentName, tokensAtEnd, limitAtEnd, sessAtEnd); if (p && p.catch) p.catch(e => console.error(`[compaction] ${agentName}:`, e.message)); } catch (e) { console.error(`[compaction] ${agentName}:`, e.message); } }, 2500);
    }

    // Persist response (overwrite if we did incremental saves), with the turn's tool calls in place
    if (fullResponse.trim() && !ephemeral) {
      if (appendConversationLog(agentName, 'assistant', fullResponse, lastSavedLength > 0, withDeliveredHeld(activityMeta(agentName, fullResponse, signInRaised ? { claudeSignin: true, claudeSigninDetail: signInDetail } : autoContinueStopped != null ? { autoContinueStopped } : undefined), carriedSettle, carriedReceived))) ackCarried();
    }
    retryUnloggedInterjections(agentName);   // after the final save: an interjection whose line could not be written earlier
    // Every turn settles the carried items it took: the model received them (carriedReceived) -> acknowledged even when no text was
    // saved; otherwise (the client failed or was stopped before the model answered) -> put back, delivery scheduled.
    try { await carriedSettle.settle(carriedReceived); carriedAcked = carriedSettle.acked; } catch (e) { console.error(`[interject] ${agentName}: settling carried interjections failed: ${e && e.message}`); }

    // Interjections.  Close the live channel, then account for every message:
    //  - delivered (SDK acknowledged it)  -> nothing more to do (its history line was written when it was sent)
    //  - not provably delivered            -> stashed on disk and prepended to the
    //    agent's NEXT turn, so nothing the operator typed is ever silently dropped.
    ijChannel.close();
    if (sdkInterjectChannels.get(agentName) === ijChannel) sdkInterjectChannels.delete(agentName);
    const ijMissed = ijChannel.undelivered().concat(drainInterjections(agentName));
    if (ijMissed.length > 0) {
      try {
        sdkInterject.stashUndelivered(agentName, ijMissed);
        console.log(`[interject] ${ijMissed.length} interjection(s) for ${agentName} missed this turn - stashed for next-turn delivery`);
        if (!autoContinuing) sendSSE(res, makeChunk('', sdkModel, { type: 'interjection_deferred', count: ijMissed.length }));   // between legs it goes in with the next one at once
      } catch (e) {
        console.error(`[interject] Failed to stash undelivered interjections for ${agentName}:`, e.message);
      }
    }

    // Send [DONE] and close; a leg that carries on leaves the stream open for the next one (streamViaSdkReply)
    if (!autoContinuing) {
      sendSSEDone(res);
      if (!res.writableEnded) res.end();
    }
  }
}

// ── Codex CLI agents (ChatGPT subscription) ─────────────────────────────
// `codex-cli/<model>` agents run through the official Codex CLI, which uses the
// owner's ChatGPT login instead of an API key (see lib/codex-cli/index.js).
// Each turn runs one `codex app-server` process (JSON-RPC over stdio, see
// lib/codex-cli/app-server.js); the thread id is stored per agent and resumed
// next turn. Hub tools reach Codex through a per-turn MCP bridge.
// Interjections that arrive mid-turn go into the running turn with turn/steer;
// any Codex refuses or never confirms run as a follow-up turn in the same
// response. Stop maps to turn/interrupt. HUB_CODEX_TRANSPORT=exec (or an
// app-server that fails to start) uses the older `codex exec` path, where every
// interjection runs as a follow-up turn.

const CODEX_MAX_FOLLOWUPS = 5;

/** Run one `codex exec` process; calls onEvent(parsedJson) per line. Resolves {code, stderrTail}. */
function runCodexProcess({ bin, args, cwd, env, input, signal, onEvent, agentName }) {
  return new Promise((resolve) => {
    // In a memory-limited systemd scope when scopes work (lib/scope-wrap): codex's own Bash children are inside it.
    // The scope execs codex in place, so the pid and the group kill below are unchanged.
    // The scope is probed fresh right before each spawn (fresh: true): a scope that broke since the last command is noticed now and
    // this client starts unscoped. (Not re-run after a failed start: the turn's events would already have been wired.)
    const w = require('./scope-wrap').wrap(bin, args, { label: `codex ${agentName}`, fresh: true });
    const child = spawn(w.file, w.args, { cwd, env: w.file === bin ? env : require('./scope-wrap').envFor(env || process.env), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let stderrTail = '';
    let memWatcher = null;
    if (w.file === bin && child.pid) {   // no scope (no systemd): the best-effort watchdog (lib/mem-watch)
      let lim = null; try { lim = require('./mem-limit').limitBytes(); } catch {}
      if (lim) memWatcher = require('./mem-watch').watch(child.pid, { limitBytes: lim, group: child.pid, onStop: (t) => { stderrTail += `\n${t}`; console.error(`[codex ${agentName}] ${t}`); } });
    }
    let killTimer = null;
    const kill = () => {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
      killTimer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 5000);
    };
    if (signal) {
      if (signal.aborted) kill();
      else signal.addEventListener('abort', kill, { once: true });
    }
    const rl = require('readline').createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const ev = codexCli.parseLine(line);
      if (ev) { try { onEvent(ev); } catch (e) { console.error(`[codex ${agentName}] event handler: ${e.message}`); } }
    });
    child.stderr.on('data', (d) => {
      stderrTail = (stderrTail + d.toString()).slice(-4000);
      for (const l of String(d).split('\n')) if (/\bERROR\b|error:|panicked/i.test(l)) console.error(`[codex ${agentName} stderr] ${l.slice(0, 400)}`);
    });
    child.on('error', (e) => { stderrTail += `\n${e.message}`; });
    child.on('close', async (code, sig) => {
      if (killTimer) clearTimeout(killTimer);
      if (memWatcher) memWatcher.stop();
      if (signal) signal.removeEventListener('abort', kill);
      // Ended by a signal inside a scope (kept: no --collect): was it the memory limit? Read the Result (then reset-failed); the turn error
      // then says so. Any non-zero exit does the same (a failed scope is never left behind); a zero exit needs no extra call.
      if (w.unit && (sig || (Number.isInteger(code) && code !== 0))) {
        try { const t = await require('./scope-wrap').afterSignal(w.unit, { limit: w.limit, env: require('./scope-wrap').envFor(process.env) }); if (t) { stderrTail += `\n${t}`; console.error(`[codex ${agentName}] ${t}`); } } catch {}
      }
      resolve({ code, stderrTail });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);   // stdin must close, or codex waits for more input
  });
}

// Codex refused Ultra (account not eligible, or the model stopped offering it): answer once at Max instead of failing.
const CODEX_ULTRA_REFUSED_RE = /ultra|reasoning[ _-]?effort/i;   // only an error about Ultra or the effort level itself (not usage limits or sandbox refusals)
const CODEX_ULTRA_NOTICE = "Ultra isn't available for this account or model, so this answer uses Max.\n\n";
// A hub-started turn whose origin names an agent owned by a member (a consult, a queued task, a schedule or a report it
// set off) never runs Ultra: Ultra spends the owner's plan, so only admins may set it off. Pure: agents list + user lookup.
// An agent with no owner is the hub's own; an owner that no longer exists counts as a member.
function originFromMemberAgent(names, agents, getUser) {
  const list = Array.isArray(agents) ? agents : [];
  for (const n of Array.isArray(names) ? names : []) {
    if (!n || typeof n !== 'string') continue;
    const a = list.find((x) => x && x.name === n);
    if (!a || !a.owner) continue;
    let u = null; try { u = typeof getUser === 'function' ? getUser(a.owner) : null; } catch { u = null; }
    if (!u || u.role !== 'admin') return true;
  }
  return false;
}
function codexUltraFallback({ effort, sawOutput, error, already } = {}) {
  return effort === 'ultra' && !sawOutput && !already && CODEX_ULTRA_REFUSED_RE.test(String(error || ''));
}

async function streamViaCodex(agentName, userMessage, images, res, options = {}) {
  if ((typeof temporalWorkers.isModuleTurn === 'function' && temporalWorkers.isModuleTurn(agentName))) throw new Error('unsupported_route');   // a module turn has no Codex route
  const { ephemeral, signal } = options;
  const agentModel = options.modelOverride || await getAgentModel(agentName);
  const model = codexCli.modelId(agentModel);
  let codexEffort = options && options.workerEffort ? effortLib.forModel(agentModel, options.workerEffort) : options && options.effort ? effortLib.forTurn(agentModel, options.effort, await agentEffort(agentName)) : effortLib.forModel(agentModel, await agentEffort(agentName));   // lib/effort -> model_reasoning_effort (a person's pick for this turn, else the agent's level)
  if (codexEffort === 'ultra' && (options.memberTurn || options.simpleTurn || options.memberOrigin)) codexEffort = 'max';   // a member's turn, any Simple-mode turn, and a hub turn set off by a member's agent never run Ultra
  let ultraFellBack = false;   // Codex refused Ultra this turn: one retry at Max
  // Speed and price (lib/tier): Codex Fast only; a member's turn or a member's agent's job never gets it (the handler already sent Standard).
  let codexServiceTier = (options.memberTurn || options.memberOrigin) ? null : ((tierLib.forModel(agentModel, options.tier) || {}).codexConfig || null);
  let tierFellBack = false;   // Codex refused Fast this turn: one retry without it
  const abortController = new AbortController();
  if (signal) signal.addEventListener('abort', () => abortController.abort(), { once: true });
  // A browser disconnect no longer aborts the turn; POST /api/chat/stop does.

  if (typeof res.writeHead === 'function') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
  }
  try { res.write(': ping\n\n'); } catch {}

  // An agent kept to itself always runs in its own box. Codex's own shell and file tools run on the host (read-only sandbox
  // or not, see the sandbox choice below), outside that box, so this route is refused for it (lib/isolation).
  if (isIsolatedTurn(agentName)) {
    sendSSE(res, makeChunk('This agent is kept to itself, which needs its own box; the Codex route runs outside it. Choose another model for it.', agentModel));
    sendSSEDone(res);
    if (!res.writableEnded) res.end();
    return;
  }

  // The Codex client is being updated (lib/codex-cli/update): the turn waits for it, with a heartbeat, and ends instead of
  // starting a half-installed client when Stop is pressed or the update is not done in time.
  if (typeof codexUpdateLock !== 'undefined' && codexUpdateLock && codexUpdateLock.active()) {
    const waitBeat = setInterval(() => { if (!res.writableEnded && !res.destroyed) { try { res.write(': heartbeat\n\n'); } catch {} } }, HEARTBEAT_INTERVAL_MS);
    let idle = false;
    try { idle = await codexUpdateLock.waitIdle(20 * 60 * 1000, signal); } finally { clearInterval(waitBeat); }
    if (!idle || (signal && signal.aborted)) {
      if (!(signal && signal.aborted)) sendSSE(res, makeChunk('⚠ Codex, the ChatGPT client, is being updated and is not ready yet. Try again in a few minutes.', agentModel));
      sendSSEDone(res);
      if (!res.writableEnded) res.end();
      return;
    }
  }
  const bin = codexCli.resolveBinary();

  if (!bin) {
    sendSSE(res, makeChunk('⚠ Codex, the ChatGPT client, is not installed on this computer. An admin can press Sign in to ChatGPT in Settings (ChatGPT subscription row) and follow the steps; no terminal is needed. Then try again.', agentModel));
    sendSSEDone(res);
    if (!res.writableEnded) res.end();
    return;
  }

  const heartbeatTimer = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) { try { res.write(': heartbeat\n\n'); } catch {} }
  }, HEARTBEAT_INTERVAL_MS);

  let fullResponse = '';
  const voiceMood = createVoiceMood({ enabled: !ephemeral && options.voice === true && (options.faceMood === true || options.moodStrip === true), res, model: agentModel, signal, turnId: options.voice === true ? ((turnRegistry.get(agentName) || {}).turnId || null) : null });   // face view: the leading mood tag
  let moodRound = null;   // the round whose separator state emitCodexText uses when a flush comes from outside the action handler
  // Reply text enters the reply here, after the tag filter. exec sends whole messages; app-server streams deltas,
  // separated at each new message. The separator is decided when text is really emitted, not when it is held.
  const emitCodexText = (text, whole, rs) => {
    if (!text) return;
    const sep = (whole || rs.needSep) && fullResponse && !fullResponse.endsWith('\n') ? '\n\n' : '';
    rs.needSep = false;
    fullResponse += sep + text;
    sendSSE(res, makeChunk(sep + text, agentModel));
  };
  const flushMood = (rs) => emitCodexText(voiceMood.flush(), false, rs || moodRound || { needSep: false });
  let lastSavedLength = 0;
  activeResponses.set(agentName, { get fullResponse() { return fullResponse; }, startTs: Date.now(), lastSavedLength: 0, ephemeral: !!ephemeral });
  let ackCarried = () => {};   // set once the carried items are taken (below); acknowledges only after Codex received them
  let heldMeta = (m) => m;     // set with it: the reply's save metadata with the carried held ids (deliveredHeldIds) once Codex received them
  const saveProgressNow = (minGrowth, withActivity = false) => {
    // the save before an interjection also carries the tool rows so far, so it is written even with no new text
    const flushMeta = withActivity && !ephemeral ? activityForFlush(agentName, fullResponse) : undefined;
    // a save that failed leaves the reply marked unsaved, so the next tick tries again even when no new text came
    if ((fullResponse.length > lastSavedLength + minGrowth || (flushMeta && fullResponse.trim())) && !ephemeral && appendConversationLog(agentName, 'assistant', fullResponse, lastSavedLength > 0, heldMeta(flushMeta))) {
      lastSavedLength = fullResponse.length;
      const tracked = activeResponses.get(agentName);
      if (tracked) tracked.lastSavedLength = lastSavedLength;
      ackCarried();   // the reply to the prompt that carried them is on disk (its line records their ids: deliveredHeldIds)
    }
    retryUnloggedInterjections(agentName);
  };
  const incrementalSaveTimer = setInterval(() => guardedSave(agentName, () => saveProgressNow(100)), 5000);
  // queueInterjection saves the reply so far first, so the interjection's line lands after the text it interrupted.
  activeResponses.get(agentName).flush = () => guardedSave(agentName, () => saveProgressNow(0, true));

  let turnCount = 0;
  const progressState = { phase: 'model', detail: '', start: Date.now(), phaseStart: Date.now() };
  const setPhase = (phase, detail = '') => { progressState.phase = phase; progressState.detail = detail; progressState.phaseStart = Date.now(); };
  const progressTicker = setInterval(() => {   // also once the browser has gone: pages following the turn get it via the hub
    try {
      const now = Date.now();
      sendSSE(res, makeChunk('', agentModel, { type: 'progress', phase: progressState.phase, detail: progressState.detail, turn: turnCount || 1, phase_ms: now - progressState.phaseStart, total_ms: now - progressState.start }));
    } catch {}
  }, 1000);

  const carried = ephemeral || options.compactionTurn === true ? [] : sdkInterject.takeUndelivered(agentName);   // a compression turn takes nothing
  if (carried.length > 0) console.log(`[interject] Delivering ${carried.length} carried-over interjection(s) to ${agentName} with this turn`);
  let carriedHandedOver = false;   // the carried items go back to the store if the turn ends before Codex receives the prompt
  // "Codex received the prompt": set only by a real sign from Codex (codexReceived): the app-server's turn started (onStarted) or
  // the first event of either transport (handleAction, an error event excepted), or a run that completed. A turn that fails before
  // any of these (the app-server or the codex process never started, a refused request) puts the carried items back.
  const codexReceived = () => { if (!carriedHandedOver) carriedHandedOver = carriedSettle.received = true; };
  const carriedSettle = carriedSettler(agentName, carried);   // settled in the turn's finally (below), or by the caller when this throws first
  if (options.carriedBox) options.carriedBox.settler = carriedSettle;
  let carriedAcked = carriedSettle.acked;
  // carriedAcked is set only after the write succeeded (a failure is tried again at the next save and at the end).
  ackCarried = () => { if (carriedAcked || !carriedHandedOver) return; if (carriedSettle.ack()) carriedAcked = true; };
  heldMeta = (m) => withDeliveredHeld(m, carriedSettle, carriedHandedOver);
  const delivered = [];
  const steered = [];   // interjections Codex accepted into the running turn (turn/steer)
  let bridge = null;
  let session = null;   // CodexAppSession, or null when this turn runs on `codex exec`
  let codexReasoningItem = null;   // the reasoning item shown last (the next one starts a new paragraph)
  let activePump = null;
  codexTurns.add(agentName);

  try {
    // Hub tools: the same set (and gating) a Claude SDK agent gets, collected rather than served in-process.
    const collected = await buildHubMcpServer(agentName, res, codexBridge.collectingSdk, { consultationDepth: options.consultationDepth || 0, consultedBy: options.consultedBy || null, abortSignal: abortController.signal, ephemeral: !!options.ephemeral, tigerTeam: !!options.tigerTeam, voiceTurn: voiceTurnCtx(options, { consultationDepth: options.consultationDepth || 0, consultedBy: options.consultedBy || null, tigerTeam: !!options.tigerTeam, ephemeral: !!options.ephemeral }) });
    const twVirtual = temporalWorkers.getVirtual(agentName);
    const excluded = new Set(options.excludeTools || []);
    if (twVirtual) for (const t of temporalWorkers.gatewayExcludesFor(twVirtual.toolScope)) excluded.add(t);
    const hubTools = collected.tools.filter(t => !excluded.has(t.name));
    // Hands (lib/hub-tools): with tools=hub Codex gets the hub's Bash/Read/Write/Edit/Glob/Grep/Web* through the same
    // bridge and its own shell is confined to read-only; a sandboxed agent's hands act inside its container.
    const hands = await handsForTurn(agentName, { consultationDepth: options.consultationDepth || 0, signal: abortController.signal });
    const hubHands = hands.mode === 'hub' && !hands.withheld;
    const readOnlyHelper = twVirtual?.toolScope === 'read';
    if (hubHands) {
      const h = buildHandsMcpServer(codexBridge.collectingSdk, hands.tools, { blocked: twVirtual ? temporalWorkers.sdkDisallowedFor(twVirtual.toolScope) : [], signal: abortController.signal, readOnlyHelper });
      for (const t of h.tools) hubTools.push(t);
      console.log(`[codex ${agentName}] hands: hub tools (${h.tools.length}, own shell read-only${hands.box ? ', inside the sandbox' : ''})`);
    }
    // A research helper or reader on the opt-in "both searches" setting: Codex keeps its own tools and also gets the hub's
    // WebSearch and WebFetch through the same bridge (Codex reads with its own read-only shell, so it gets no Bash stub there).
    const searchBoth = searchBothApplies(twVirtual, { hubHands: hands.mode === 'hub', sandboxWithheld: hands.withheld });
    const extraHands = searchBoth ? [...SEARCH_BOTH_TOOLS] : [];
    if (extraHands.length) {
      const h = buildHandsMcpServer(codexBridge.collectingSdk, hands.tools, { only: extraHands, signal: abortController.signal, readOnlyHelper });
      for (const t of h.tools) hubTools.push(t);
      if (searchBoth) console.log(`[codex ${agentName}] search: the hub's WebSearch and WebFetch added to Codex's own tools`);
    }
    // Codex path (lib/settings-tool): the bridge cannot show which tools ran inside Codex's own turn, so the turn counts as tainted
    // (every change_setting set goes to the card), and each hub tool call through the bridge is noted as well.
    try { settingsToolLib.taint(turnRegistry.get(agentName)); } catch { /* best effort */ }
    bridge = codexBridge.register(agentName, hubTools, { url: `http://127.0.0.1:${HUB_PORT}`,
      beforeCall: (name, args) => { noteToolForSettings(agentName, name); return readOnlyHelper && name === 'Bash' ? { allowed: true } : gate.check({ agentName, tool: name, input: args, cwd: hubHands ? hands.tools.cwd : cwd, boxed: !!hands.sandboxed, origin: options.origin || null, notify: (ev) => sendSSE(res, makeChunk('', agentModel, ev)) }); } });

    const agentContext = await loadAgentContext(agentName, 'hub', { recallQuery: userMessage });
    let workerRoster = [];
    try { workerRoster = workerPolicy.buildRoster(await peerAgents(agentName), { selfName: agentName, isActive: isAgentActive }); } catch {}
    // Codex has no SDK sub-agent tool: it gets only the shared platform delegation text.
    const workerPolicyText = ephemeral ? '' : workerPolicy.platformPolicyText(workerRoster, { isolated: isIsolatedTurn(agentName) }) + (await teamGuidanceTextFor(agentName)) + (await askLeadTextFor(agentName)) + (await verifiedFiguresTextFor(agentName)) + (await workPracticesTextFor(agentName)) + researchGuidanceFor(agentName, options.consultationDepth || 0, !!options.tigerTeam);
    const jobsPolicyText = (twVirtual ? '' : jobs.policyText() + scheduledTasks.policyText()) + timeZoneLib.policyText() + (ephemeral ? '' : allowancesPromptText(agentName, await getAgents()));
    const visualsText = ephemeral ? '' : (await visualsTextFor(agentName)) + connectorsTextFor(agentName, options.consultationDepth || 0) + (await hubBriefTextFor(agentName)) + projectGuidanceFor(agentName, options.consultationDepth || 0);   // projects (behaviour change project-titles)
    let instructions = agentContext + workerPolicyText + jobsPolicyText + visualsText + `

## HUB TOOLS
${isIsolatedTurn(agentName)
  ? `My Maestro AI's tools (your own memory, run_job and the rest) are available to you as the MCP server "agent-hub".`
  : `My Maestro AI's tools (memory, shared memory, consult_agent, spawn_workers, run_job and the rest) are available to you as the MCP server "agent-hub".`} Your shell dies with your turn: anything that must outlive it goes through run_job.` + (hubHands ? `

## YOUR HANDS
Your shell, file and web tools are the hub's: Bash, Read, Write, Edit, Glob, Grep, WebSearch and WebFetch on the same "agent-hub" MCP server. Use them for every command, read, search and edit; your own shell is read-only here. Read before Edit; Edit needs an exact, unique match; Read shows images and PDF pages.${boxToolsNote(hands.sandboxed && !hands.withheld && hands.pdfTools)}` : '') + (searchBoth ? `

## SEARCH
Besides your own web search you have the hub's WebSearch and WebFetch on the "agent-hub" MCP server. Use both when it widens what you find.` : '');
    const fullInstructions = instructions;   // app-server takes them over stdin: no argv size limit
    let promptPreamble = '';
    if (Buffer.byteLength(instructions) > codexCli.MAX_INSTRUCTIONS_ARG) {
      // Too big for one argv string: keep the tail (policies) as instructions, move the rest into the prompt.
      promptPreamble = `<agent_context>\n${agentContext}\n</agent_context>\n\n`;
      instructions = instructions.slice(agentContext.length);
    }

    const sandbox = hubHands ? 'read-only' : codexCli.sandboxFor({ toolScope: twVirtual ? twVirtual.toolScope : null });
    // Codex's own shell with its sandbox bypassed is the host as the hub's user: never for a member's agent. Members get
    // Codex through hub hands (tools=hub) or where HUB_CODEX_SANDBOX makes Codex's sandbox work (review F22/F35).
    if (sandbox === 'danger-full-access') {
      const rec = (await getAgents()).find(a => a.name === (twVirtual && twVirtual.parent ? twVirtual.parent : agentName));
      if (rec && rec.owner && !adminIdSet().has(String(rec.owner))) throw new Error('Codex models run with full host access on your Maestro, which a member\'s agent may not have. Ask the owner to set this agent\'s tools to "Maestro\'s tools" or choose another model.');
    }
    const cwd = await getAgentWorkspace(agentName);
    // Never let an API key in the hub's environment switch Codex off the subscription.
    const env = codexCli.agentRuntimeEnv(hands.agent, leadFor(agentName));

    let threadId = ephemeral ? null : codexCli.getSession(agentName, model);
    let lastCumulative = { input: 0, output: 0 };
    let prompt = `${timeZoneLib.localTimeTag(timeZoneLib.zoneForAgent(agentName))}\n` + (voiceNoteFor(options, ephemeral) ? `${voiceNoteFor(options, ephemeral)}\n` : '') + sdkInterject.formatCarried(carried) + userMessage.replace(/\[Image: [^\]]+\]\n*/g, '').trim();
    // The model this turn actually runs on (lib/model-awareness), right after the local time tag.
    const maEphemeral = !!ephemeral || String(agentName).startsWith('tw-');
    try {
      const maConfigured = options.modelOverride ? await getAgentModel(agentName) : agentModel;
      const maLine = require('./model-awareness').getModelAwareness().line(agentName, { model: agentModel, configured: maConfigured, timeZone: timeZoneLib.zoneForAgent(agentName), ephemeral: maEphemeral });
      const maAt = prompt.indexOf('\n') + 1;
      prompt = prompt.slice(0, maAt) + `${maLine}\n` + prompt.slice(maAt);
    } catch (e) { console.error(`[model-awareness] ${agentName}:`, e.message); }
    if (!maEphemeral) { try { require('./model-awareness').getModelAwareness().record(agentName, agentModel); } catch {} }
    let turnImages = [...(images || []), ...sdkInterject.carriedImages(carried).filter(p => !(images || []).includes(p))];   // plus the pictures of carried interjections

    const announceThread = (id, resumed) => {
      if (id !== threadId) {
        threadId = id;
        lastCumulative = { input: 0, output: 0 };
        if (!ephemeral) codexCli.setSession(agentName, id, model);
      }
      console.log(`[codex ${agentName}] Thread: ${id}${resumed ? ' (resumed)' : ' (new)'}`);
      sendSSE(res, makeChunk('', agentModel, { type: 'session_id', session_id: id, resumed }));
    };
    const stopWith = (why) => {
      flushMood();   // held text is not lost to the error notice
      why = String(why).slice(0, 300);
      const loginHint = /login|auth|401|unauthori[sz]ed|token/i.test(why) ? ' An admin can press Sign in to ChatGPT in Settings (ChatGPT subscription row) and follow the steps; no terminal is needed.' : '';
      { const cls = providerPacing.classify(new Error(why)); sendSSE(res, makeChunk('', agentModel, { type: 'turn_error', kind: cls.kind === 'ok' || cls.kind === 'error' ? 'crash' : cls.kind, transient: cls.transient, retryAfterMs: cls.retryAfterMs, message: why })); }
      sendSSE(res, makeChunk('', agentModel, { type: 'session_interrupted', error: why, turns_completed: turnCount }));
      sendSSE(res, makeChunk(`\n\n⚠️ Codex stopped: ${why}.${loginHint}`, agentModel));
    };

    // Codex refused Ultra before any output: go on at Max (the caller re-runs the round) and tell the person at the start of the reply.
    const startUltraFallback = (why) => {
      codexEffort = 'max';
      console.log(`[codex ${agentName}] Ultra refused (${String(why || '').slice(0, 160)}); answering at Max`);
      emitCodexText(CODEX_ULTRA_NOTICE, true, { needSep: false });
      return true;
    };
    const startTierFallback = (why) => {
      codexServiceTier = null;
      console.log(`[tier ${agentName}] fast refused (${String(why || '').slice(0, 160)}); answering on Standard`);
      emitCodexText(tierLib.fallbackNotice('fast'), true, { needSep: false });
      return true;
    };

    // One handler for both transports. `rs` is per-round state: {turnError, sawOutput, needSep, pump}.
    const handleAction = (a, rs) => {
      if (a.kind !== 'error') codexReceived();   // the first real event from Codex: it has the prompt (with the carried interjections)
      if (a.kind === 'text_begin') {
        flushMood(rs);   // the previous message ended: text the filter holds goes out before the next message starts
        rs.needSep = true;
      } else if (a.kind === 'text') {
        rs.sawOutput = true;
        setPhase('stream', 'Writing');
        emitCodexText(voiceMood.push(a.text), !a.delta, rs);
        if (!a.delta) flushMood(rs);   // a whole message is complete: a tag-only message ends here
      } else if (a.kind === 'tool_start') {
        rs.sawOutput = true;
        flushMood(rs);
        setPhase('tool', a.tool);
        sendSSE(res, makeChunk('', agentModel, { type: 'tool_start', tool: a.tool, tool_call_id: a.id }));
        sendSSE(res, makeChunk('', agentModel, { type: 'tool_use', tool: a.tool, input: a.input, tool_call_id: a.id }));
      } else if (a.kind === 'tool_result') {
        setPhase('model');
        if (a.full) res.archiveToolOutput?.(a.id, a.full, a.failed ? { is_error: true } : null);   // the archive keeps the whole output
        sendSSE(res, makeChunk('', agentModel, { type: 'tool_result', tool_call_id: a.id, output: a.output }));
      } else if (a.kind === 'thinking') {
        setPhase('model', 'Thinking');
      } else if (a.kind === 'reasoning') {
        // A new reasoning item (after a tool call, say) starts a new paragraph; parts of one item bring their own breaks.
        if (a.item && codexReasoningItem && a.item !== codexReasoningItem && a.text && !/^\s/.test(a.text)) sendReasoning(res, agentModel, '\n\n');
        if (a.item) codexReasoningItem = a.item;
        sendReasoning(res, agentModel, a.text);
      } else if (a.kind === 'user_message') {
        if (rs.pump) rs.pump.onUserMessage(a);
      } else if (a.kind === 'usage') {
        const u = a.usage;
        let input = u.input_tokens || 0, output = u.output_tokens || 0;
        if (!a.perTurn) {
          // exec reports thread-cumulative totals: show this turn's share.
          input = Math.max(0, input - lastCumulative.input);
          output = Math.max(0, output - lastCumulative.output);
          lastCumulative = { input: u.input_tokens || 0, output: u.output_tokens || 0 };
        }
        sendSSE(res, makeChunk('', agentModel, { type: 'token_usage', usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output } }));
        // ChatGPT-plan calls cost no money: the row only records that Fast was used (plan allowance, not price).
        try { ledger.record({ agent: agentName, ...ledgerCallerOf(agentName), origin: options.origin && options.origin.kind, model: agentModel, inputTokens: input, outputTokens: output, durationMs: null, ok: true, tier: codexServiceTier ? 'fast' : null }); } catch {}
      } else if (a.kind === 'error') {
        if (!a.soft) rs.turnError = a.message;
        console.error(`[codex ${agentName}] ${a.soft ? 'warning' : 'error'}: ${a.message}`);
      }
    };

    if (appServer.transportFor() === 'app-server') {
      try {
        session = await appServer.CodexAppSession.open({ bin, cwd, env, agentName, version: HUB_PKG_VERSION,
          // The ChatGPT plan's usage, as Codex reports it during the turn (lib/codex-usage; free, no extra call).
          onRateLimits: (rl) => { try { require('./codex-usage').getCodexUsage().noteSnapshot(rl, { source: 'turn' }); } catch (e) { console.error(`[codex ${agentName}] usage reading: ${e.message}`); } },
          // Shell commands and file changes outside Codex's trusted set come back as approval requests: the hub decides.
          onServerRequest: (method, params) => gate.codexServerRequest({ agentName, cwd, origin: options.origin || null, notify: (ev) => sendSSE(res, makeChunk('', agentModel, ev)) }, method, params) });
        const t = await session.openThread({ resumeId: threadId, model, cwd, sandbox, approvalPolicy: codexCli.approvalPolicyFor(), instructions: fullInstructions, bridge: { file: bridge.file }, ephemeral: !!ephemeral, effort: codexEffort, reasoningSummary: 'auto', serviceTier: codexServiceTier });
        if (t.resumeError) console.log(`[codex ${agentName}] Resume of ${threadId} failed (${t.resumeError.slice(0, 160)}); started a new thread`);
        announceThread(t.threadId, t.resumed);
      } catch (e) {
        console.error(`[codex ${agentName}] app-server unavailable (${e.message.slice(0, 200)}); using codex exec for this turn`);
        if (session) session.close();
        session = null;
      }
    }

    for (let round = 0; round <= CODEX_MAX_FOLLOWUPS; round++) {
      const rs = { turnError: null, sawOutput: false, needSep: false, pump: null };
      moodRound = rs;

      if (session) {
        // app-server: interjections are steered into the running turn.
        const pump = new appServer.SteerPump({
          session,
          // Only text items are steered. turn/steer takes the same UserInput list as turn/start per the public protocol
          // docs, but this hub has no schema or runtime proof of image items there, so an item with pictures stays
          // queued and runs as the follow-up round, which passes its pictures as the turn's images.
          drain: () => {
            if (ephemeral) return [];
            for (const ij of interjectionQueues.get(agentName) || []) {
              if (Array.isArray(ij.images) && ij.images.length && !ij.deferredNoted) {
                Object.defineProperty(ij, 'deferredNoted', { value: true, enumerable: false });   // not saved with the item
                sendSSE(res, makeChunk('', agentModel, { type: 'interjection_deferred', count: 1, images: ij.images.length, note: 'the picture reaches the agent right after its current step' }));
              }
            }
            return drainInterjections(agentName, { textOnly: true });
          },
          format: (ij) => `[${ijLabel(ij)}]: ${ij.message}`,
          onDelivered: (ij) => {
            steered.push(ij);
            sendSSE(res, makeChunk('', agentModel, { type: 'interjection_received', message: ij.message, ts: ij.ts }));
            console.log(`[interject] ${agentName}: steered into the running Codex turn: ${ij.netTurnId ? '(' + String(ij.message || '').length + ' characters from a link)' : '"' + ij.message.slice(0, 80) + '"'}`);
          },
          log: (m) => console.log(`[interject] ${agentName}: ${m}`),
        });
        rs.pump = pump;
        activePump = pump;
        if (!ephemeral) codexSteerChannels.set(agentName, pump);
        turnCount++;
        setPhase('model');   // the carried items count as received only on Codex's own sign (onStarted, or the first event)
        const r = await session.runTurn({
          input: appServer.turnInput(prompt, turnImages),
          onAction: (a) => handleAction(a, rs),
          signal: abortController.signal,
          onStarted: () => { codexReceived(); pump.start(); },
        });
        if (r.status === 'completed' && !rs.turnError) codexReceived();
        flushMood(rs);   // the turn is over: a tag-only or unfinished first message ends here
        const left = await pump.finish();
        activePump = null;
        if (codexSteerChannels.get(agentName) === pump) codexSteerChannels.delete(agentName);
        // Refused or unconfirmed steers: back to the front of the queue, for the follow-up turn below.
        if (left.length > 0) requeueInterjections(agentName, left);
        if (abortController.signal.aborted || r.status === 'interrupted') break;
        if ((r.status === 'failed' || rs.turnError) && codexUltraFallback({ effort: codexEffort, sawOutput: rs.sawOutput, error: rs.turnError || r.error, already: ultraFellBack })) {
          ultraFellBack = startUltraFallback(rs.turnError || r.error);
          rs.turnError = null;
          // The effort is fixed when the thread opens: the retry runs on codex exec, which takes it per run.
          session.close(); session = null;
          round--;
          continue;
        }
        // Codex refused Fast: the tier is fixed when the thread opens too, so the retry runs on codex exec without it.
        if ((r.status === 'failed' || rs.turnError) && tierLib.codexTierFallback({ sent: codexServiceTier, sawOutput: rs.sawOutput, message: rs.turnError || r.error, already: tierFellBack })) {
          tierFellBack = startTierFallback(rs.turnError || r.error);
          rs.turnError = null;
          session.close(); session = null;
          round--;
          continue;
        }
        if (r.status === 'failed' || rs.turnError) { stopWith(rs.turnError || r.error || 'Codex turn failed'); break; }
      } else {
        const resumed = !!threadId;
        const runOnce = () => runCodexProcess({
          bin, cwd, env, agentName, signal: abortController.signal, input: (threadId ? '' : promptPreamble) + prompt,
          args: codexCli.buildArgs({ model, resumeId: threadId, cwd, sandbox, instructions, bridge: { file: bridge.file }, images: turnImages, effort: codexEffort, reasoningSummary: 'auto', serviceTier: codexServiceTier }),
          onEvent: (ev) => {
            if (ev && ev.type === 'turn.started') codexReceived();   // codex exec started the model turn with the prompt (as the app-server's onStarted)
            for (const a of codexCli.eventToActions(ev)) {
              if (a.kind === 'session') announceThread(a.id, resumed);
              else handleAction(a, rs);
            }
          },
        });

        turnCount++;
        setPhase('model');   // the carried items count as received only on Codex's own sign (its first event, handleAction)
        let result = await runOnce();
        // Codex refused Ultra: once more at Max, in the same thread, before anything else (a refusal is not a thread that fails to resume).
        if (!abortController.signal.aborted && (result.code !== 0 || rs.turnError) && codexUltraFallback({ effort: codexEffort, sawOutput: rs.sawOutput, error: rs.turnError || result.stderrTail, already: ultraFellBack })) {
          ultraFellBack = startUltraFallback(rs.turnError || result.stderrTail);
          rs.turnError = null;
          result = await runOnce();   // runOnce builds its arguments now, so it asks for Max
        }
        // Codex refused Fast: once more without it, in the same thread, also before the resume retry.
        if (!abortController.signal.aborted && (result.code !== 0 || rs.turnError) && tierLib.codexTierFallback({ sent: codexServiceTier, sawOutput: rs.sawOutput, message: rs.turnError || result.stderrTail, already: tierFellBack })) {
          tierFellBack = startTierFallback(rs.turnError || result.stderrTail);
          rs.turnError = null;
          result = await runOnce();   // runOnce builds its arguments now, so it asks without Fast
        }
        // A stored thread that no longer resumes (deleted, other machine): start fresh once.
        if (!abortController.signal.aborted && resumed && !rs.sawOutput && (result.code !== 0 || rs.turnError)) {
          console.log(`[codex ${agentName}] Resume of ${threadId} failed (${(rs.turnError || result.stderrTail).slice(0, 160)}); starting a new thread`);
          if (!ephemeral) codexCli.clearSession(agentName);
          threadId = null;
          rs.turnError = null;
          result = await runOnce();
        }
        flushMood(rs);
        if (abortController.signal.aborted) break;
        if (result.code === 0 && !rs.turnError) codexReceived();   // a run that completed had the prompt, even with no event
        if (result.code !== 0 || rs.turnError) {
          stopWith(rs.turnError || result.stderrTail.trim().split('\n').pop() || `exit ${result.code}`);
          break;
        }
      }

      // Interjections sent while Codex was working: answer them now, in the same thread and bubble.
      const pending = ephemeral ? [] : drainInterjections(agentName);
      if (pending.length === 0) break;
      if (round === CODEX_MAX_FOLLOWUPS) { try { sdkInterject.stashUndelivered(agentName, pending); } catch (e) { console.error(`[interject] stash failed for ${agentName}: ${e.message}; kept queued`); requeueInterjections(agentName, pending); } sendSSE(res, makeChunk('', agentModel, { type: 'interjection_deferred', count: pending.length })); break; }
      for (const ij of pending) {
        delivered.push(ij);
        sendSSE(res, makeChunk('', agentModel, { type: 'interjection_received', message: ij.message, ts: ij.ts }));
      }
      console.log(`[interject] ${agentName}: running Codex follow-up turn for ${pending.length} interjection(s)`);
      prompt = pending.map(ij => `[${ijLabel(ij)}]: ${ij.message}`).join('\n\n');
      turnImages = sdkInterject.carriedImages(pending);   // the pictures of those interjections go with the follow-up round
    }
  } catch (err) {
    console.error(`[codex ${agentName}] Error:`, err.message);
    flushMood();
    if (!res.writableEnded) {
      { const cls = providerPacing.classify(err); sendSSE(res, makeChunk('', agentModel, { type: 'turn_error', kind: cls.kind === 'ok' || cls.kind === 'error' ? 'crash' : cls.kind, transient: cls.transient, retryAfterMs: cls.retryAfterMs, message: String(err.message || 'error').slice(0, 300) })); }
      sendSSE(res, makeChunk('', agentModel, { type: 'session_interrupted', error: err.message, turns_completed: turnCount }));
      sendSSE(res, makeChunk(`\n\n⚠️ Codex turn failed: ${err.message.slice(0, 200)}`, agentModel));
    }
  } finally {
    flushMood();   // an abort or an early end: whatever the tag filter still holds
    clearInterval(heartbeatTimer);
    clearInterval(incrementalSaveTimer);
    clearInterval(progressTicker);
    if (activePump) {
      // The turn threw mid-round: whatever the pump held goes back to the queue, then to the stash below.
      if (codexSteerChannels.get(agentName) === activePump) codexSteerChannels.delete(agentName);
      const held = activePump.undelivered();
      if (held.length > 0) requeueInterjections(agentName, held);
    }
    if (session) session.close();
    if (bridge) bridge.release();
    codexTurns.delete(agentName);
    activeResponses.delete(agentName);
    if (fullResponse.trim() && !ephemeral && appendConversationLog(agentName, 'assistant', fullResponse, lastSavedLength > 0, heldMeta(reasoningForSave(agentName) || undefined))) ackCarried();
    retryUnloggedInterjections(agentName);   // after the final save: an interjection whose line could not be written earlier
    // (Steered and follow-up interjections already have their history lines: queueInterjection wrote each when it was sent.)
    // Anything still queued (abort, error) goes with the agent's next message.
    // Every turn settles the carried items it took. Handed to Codex (carriedHandedOver) -> acknowledged even when no text was saved.
    // Taken from the store but never handed to Codex (the turn failed while it was being set up): they go back for the next turn,
    // out of the in-flight list in the same write (so a later start does not put them back a second time), and a delivery is scheduled.
    if (carried.length > 0) {
      try { await carriedSettle.settle(carriedHandedOver); carriedAcked = carriedSettle.acked; }
      catch (e) { console.error(`[interject] could not settle carried interjections for ${agentName}: ${e.message}`); }
    }
    const missed = drainInterjections(agentName);
    if (missed.length > 0) {
      try { sdkInterject.stashUndelivered(agentName, missed); sendSSE(res, makeChunk('', agentModel, { type: 'interjection_deferred', count: missed.length })); } catch (e) { console.error(`[interject] stash failed for ${agentName}:`, e.message); }
    }
    sendSSEDone(res);
    if (!res.writableEnded) res.end();
  }
}

// ── Queued consultations ────────────────────────────────────────────────
// Consulting a BUSY named agent: wait briefly (short turns just finish), otherwise the request is
// queued and run when the agent is free; see lib/consult-queue.js for why it is never injected
// into the agent's running turn. Workers, Tiger Teams and queued runs themselves are not queued.
const CONSULT_BUSY_WAIT_MS = Number(process.env.HUB_CONSULT_BUSY_WAIT_MS || 20000);
function isQueueableConsult(agentName, coordinatorName, opts) {
  return !!coordinatorName && !opts.temporal && !opts.tigerTeam && !opts.queuedRun
    && !temporalWorkers.isVirtual(agentName) && !temporalWorkers.isVirtual(coordinatorName);
}
/**
 * holdConsultForCall(agentName, prompt, coordinatorName, { depth, turnId }) -> text for the caller, or null.
 * The target is on a voice call with a person: the request waits in the consult queue (no stand-in, no wait loop) until the
 * call ends or the person says now. Null when there is no call, or the person already allowed this request (it then runs as usual).
 */
async function holdConsultForCall(agentName, prompt, coordinatorName, { depth = 1, turnId = null, member = false, queue = null, calls = voiceCall, displayOf = null, linkedSnap = null } = {}) {
  const snap = linkedSnap !== null && linkedSnap !== undefined ? linkedSnap : linkedQueueSnapshot(agentName, coordinatorName);   // taken at entry, before any await
  const call = calls.info(agentName);
  if (!call) return null;
  // a hand-off's turn never queues (its reply would come back outside the hand-off): it is told to try again later
  if (handOffOfTurn(coordinatorName)) return HAND_OFF_NO_QUEUE(agentName, 'on a voice call');
  const q = queue || consultQueue.getConsultQueue();
  const id = consultQueue.holdId(coordinatorName, agentName, prompt);
  let display = agentName;
  try {
    if (displayOf) display = (await displayOf(agentName)) || agentName;
    else { const rec = (await getAgents()).find(a => a.name === agentName); if (rec && rec.display) display = rec.display; }
  } catch {}
  // Enqueue first: the person is only told about (held) a request that is really queued.
  const r = q.enqueue({ from: coordinatorName, to: agentName, prompt, depth, turnId, member: member === true, linkedPerson: (snap !== undefined && snap !== null && turnId !== null && turnId !== undefined && snap.turnId !== turnId) ? { broken: true } : linkedPersonFromSnapshot(snap, coordinatorName) });
  if (!r.ok) return `[NOT QUEUED] ${display} is on a voice call with ${call.person} and ${r.reason}. Try again after the call.`;
  // A request sent again after the person skipped it is a new item, announced anew.
  if (!r.duplicate && typeof calls.forget === 'function') calls.forget(agentName, id);
  if (!calls.holds(agentName, { id, kind: 'consultation', label: String(prompt).replace(/\s+/g, ' ').slice(0, 80), from: coordinatorName })) {
    // allowed with "now": a request that is already in the queue is run by the queue, not a second time from here
    if (r.duplicate) return consultQueue.queuedMessage(r.job, true);
    q.dropJob(r.job.id);   // not queued after all: the caller's own consult goes the usual way
    return null;
  }
  console.log(`[consultViaHub] ${agentName} is on a voice call - queued ${r.job.id} from ${coordinatorName}${r.duplicate ? ' (already queued)' : ''}`);
  return consultQueue.callQueuedMessage(display, call.person);
}
async function consultViaHub(agentName, prompt, workerId, sseCtx, coordinatorName, opts = {}) {
  const entrySnap = linkedQueueSnapshot(agentName, coordinatorName);   // before the first await
  // Owner boundary first: a member's agents may only consult that member's agents (lib/access). Before anything
  // else, so a busy capacity agent is never replaced by a stand-in worker for a caller who may not use it (review F16).
  // An agent kept to itself is never reached or reaching, on the temporal (worker) path either; only its own turns
  // (the same agent, or a worker that runs for it) pass (lib/isolation).
  {
    const all = await getAgents();
    const baseOf = (n) => { const v = n ? resolveVirtualAgent(n) : null; return v && v.parent ? v.parent : n; };
    if (!linkedRecord(agentName) && (isIsolatedName(agentName, all) || isIsolatedName(coordinatorName, all)) && baseOf(agentName) !== baseOf(coordinatorName)) {   // a linked target has its own rule (consultAllowed)
      return `[NO ACCESS] ${ISOLATED_REFUSAL}`;
    }
  }
  if (!opts.temporal && !(await consultAllowed(coordinatorName, agentName))) {
    { const lrec = linkedRecord(agentName); const why = lrec ? await linkedCallerRefusal(coordinatorName, lrec) : ''; if (why) return `[NO ACCESS] ${why}`; }
    return `[NO ACCESS] "${agentName}" is not one of the agents available to you. Use list_agents to see who you can consult, or ask the owner.`;
  }
  // Until its own turn starts, the call can still be stopped: by Stop on its worker card (worker id) or by stopping
  // the caller's turn (the one running now).
  // detached (a deep research run's workers): no caller turn, so Stop on whatever turn the agent runs later never reaches them
  const parentTurn = opts.detached ? null : (opts.callerTurn || (coordinatorName ? turnRegistry.get(coordinatorName) || null : null));
  const stopped = () => !!(workerId && stoppedWorkers.has(String(workerId))) || !!(parentTurn && parentTurn.abortController.signal.aborted);
  { const h = hubHalt.getHubHalt().refusal(); if (h) return `[HUB HALTED] ${h}`; }   // after the awaited access check, before the consult is registered
  if (workerId && !opts.tigerTeam) pendingConsults.set(String(workerId), { agent: agentName, parentAgent: coordinatorName || null, delegates: [] });
  try {
    if (isQueueableConsult(agentName, coordinatorName, opts)) {
      const stored = consultQueue.getConsultQueue().takeAnswer(coordinatorName, agentName, prompt);
      if (stored) return `[REPLY TO YOUR QUEUED REQUEST - "${agentName}" ran it after it became free (${stored.status})]\n\n${stored.result}`;
      // The agent is on a voice call: the request waits for the call (never a stand-in, never a wait loop).
      const heldText = await holdConsultForCall(agentName, prompt, coordinatorName, { depth: opts.consultationDepth !== undefined ? opts.consultationDepth : 1, turnId: parentTurn ? parentTurn.turnId : null, member: opts.member !== undefined ? opts.member === true : isMemberTurn(coordinatorName), linkedSnap: entrySnap });
      if (heldText) return heldText;
      // Capacity agents (category "worker") have no identity worth waiting for: a busy one is
      // replaced at once by a temporary worker on the same model. Identity agents keep the wait+queue.
      const capacity = isAgentActive(agentName) && await isCapacityAgent(agentName);
      if (stopped()) return stoppedText(agentName, '');
      if (capacity) return await standInFor(agentName, prompt, sseCtx, coordinatorName, { ...opts, outerWorkerId: workerId });
      const until = Date.now() + CONSULT_BUSY_WAIT_MS;
      while (isAgentActive(agentName) && Date.now() < until && !(opts.signal && opts.signal.aborted) && !stopped()) await new Promise(r => setTimeout(r, 1000));
    }
    if (stopped()) return stoppedText(agentName, '');
    // Tiger Team runs have their own journaled recovery; temporal workers are paced by runWorkers.
    if (opts.tigerTeam || opts.temporal) return await consultViaHubNow(agentName, prompt, workerId, sseCtx, coordinatorName, opts);
    let provider = 'default';
    try { provider = temporalWorkers.providerOf(await getAgentModel(agentName)); } catch {}
    // A live question that really starts its target's turn is noted in lib/consult-live until it returns, throws or is stopped, so a restart
    // in between does not lose it. Same set as isQueueableConsult accepts; a linked target is left out (its turn runs on the other install).
    let liveId = null;
    const runOpts = (isQueueableConsult(agentName, coordinatorName, opts) && !linkedRecord(agentName))
      ? { ...opts, onTurnStart: () => {
        if (liveId) return;
        const model = handOffTargetModel(agentName);
        if (!model) return;   // an unknown model is never resumed: nothing to note
        liveId = consultLive.getConsultLive().begin({ from: coordinatorName, to: agentName, prompt, model,
          callerKind: handOffOfTurn(coordinatorName) ? 'hand_off' : ((parentTurn && parentTurn.origin && parentTurn.origin.kind) || null),
          member: opts.member !== undefined ? opts.member === true : isMemberTurn(coordinatorName), project: turnProjectOf(coordinatorName) });
      } }
      : opts;
    try {
      return await pacing.run(provider, () => (stopped() ? Promise.resolve(stoppedText(agentName, '')) : consultViaHubNow(agentName, prompt, workerId, sseCtx, coordinatorName, runOpts)), { label: agentName });
    } finally {
      if (liveId) { try { consultLive.getConsultLive().end(liveId); } catch (e) { console.error(`[consult-live] not cleared: ${e.message}`); } }
    }
  } finally {
    if (workerId) pendingConsults.delete(String(workerId));
  }
}

// ── Capacity agents: stand-in instead of busy ──────────────────────────
// Agents tagged category "worker" (worker, haiku, gemini, open, challenger, qwen36...) are capacity,
// not identity: nothing in their memory is needed for the request. When one is busy the hub runs the
// request on a temporary worker with the SAME model and full tools, so the caller never sees
// "[AGENT BUSY]" for them and nothing waits in the queue. The temporary worker is ephemeral: it
// carries no memory, no skills and no conversation of the named agent, and the reply says so.
async function isCapacityAgent(agentName) {
  if (linkedRecord(agentName)) return false;   // a linked agent lives on another install: no stand-in ever runs it on a local model
  try { return (await getAgents()).some(a => a.name === agentName && a.category === 'worker'); } catch { return false; }
}
/** list_agents text: name, model, category, live busy state and queue depth, so callers can route around a busy agent. */
// ── Owner scoping ──────────────────────────────────────────────────────
// Infrastructure agents (no owner) and admin-owned agents form one pool; a member's agents see only
// that member's agents. Temporary workers follow their parent. (lib/access)
function adminIdSet() { try { return new Set(hubAuthMod.getAuth().admins().map(u => u.id)); } catch { return new Set(); } }
const resolveVirtualAgent = (name) => { try { return temporalWorkers.getVirtual(name); } catch { return null; } };
async function peerAgents(agentName) {
  const agents = await getAgents();
  const peers = access.peersOf(agentName, agents, { resolveVirtual: resolveVirtualAgent, adminIds: adminIdSet() });
  if (isIsolatedName(agentName, agents)) return [];   // an agent kept to itself has no peers, grants or not
  // A member's agents also see the outside agents an admin granted that member (users page, "May consult").
  const extra = new Set(await consultGrantsOf(agentName));
  if (!extra.size) return peers;
  const have = new Set(peers.map(a => a.name));
  return peers.concat(agents.filter(a => extra.has(a.name) && !have.has(a.name) && !isIsolated(a)));
}
async function consultGrantsOf(agentName) {
  try {
    const v = resolveVirtualAgent(agentName);
    const name = v && v.parent ? v.parent : agentName;
    const rec = (await getAgents()).find(a => a.name === name);
    if (!rec || !rec.owner || adminIdSet().has(String(rec.owner))) return [];
    return toolPolicy.consultGrantsFor(rec);
  } catch { return []; }
}
async function ownerOfAgent(agentName) {
  const all = await getAgents();
  const own = turnAgentRecord(agentName, all);   // a check agent's own record (owner null); a real agent's own
  if (own) return access.ownerOf(own);
  const v = resolveVirtualAgent(agentName);
  const name = v && v.parent ? v.parent : agentName;
  const a = all.find(x => x.name === name);
  return access.ownerOf(a);
}
/** The admin side shares one shared-memory pool (null); each member's agents share their own. */
async function sharedPoolOf(agentName) {
  const owner = await ownerOfAgent(agentName);
  return owner && !adminIdSet().has(owner) ? owner : null;
}
/** True when the named agent (or the parent of a temporary worker / stand-in) is kept to itself (lib/isolation). */
function isIsolatedName(name, agents) {
  if (!name) return false;
  const v = resolveVirtualAgent(name);
  const base = v && v.parent ? v.parent : name;
  return isIsolated((agents || []).find(a => a && a.name === base));
}
async function consultAllowed(coordinatorName, targetName) {
  // An agent on a linked install: what a caller keeps on this computer never goes out in a question (linkedCallerRefusal), unless an admin
  // allowed that caller (net.mayAskLinked). The isolation line below does not apply to it: the admin's allowance decides.
  { const lrec = linkedRecord(targetName);
    if (lrec) {
      if (!coordinatorName) return true;
      if (await linkedCallerRefusal(coordinatorName, lrec)) return false;
      try { const la = linkedAgentsLib(); if (la && la.mayAsk(coordinatorName)) return true; } catch { /* not allowed on that word */ }   // the admin's allowance for this agent
      const agents = await getAgents();
      if (access.sameOwner(coordinatorName, targetName, agents, { resolveVirtual: resolveVirtualAgent, adminIds: adminIdSet() })) return true;
      return (await consultGrantsOf(coordinatorName)).includes(String(targetName).toLowerCase());
    }
  }
  // Kept to itself, on either side: refused before any early `return true` below (lib/isolation).
  { const all = await getAgents(); if (isIsolatedName(coordinatorName, all) || isIsolatedName(targetName, all)) return false; }
  if (!coordinatorName) return true;
  const tv = resolveVirtualAgent(targetName);
  const target = tv && tv.parent ? tv.parent : targetName;
  const agents = await getAgents();
  if (!agents.some(a => a.name === target)) return true;   // unknown names are handled downstream
  if (access.sameOwner(coordinatorName, target, agents, { resolveVirtual: resolveVirtualAgent, adminIds: adminIdSet() })) return true;
  return (await consultGrantsOf(coordinatorName)).includes(String(target).toLowerCase());   // granted by an admin
}

/** May agent `from` start a turn of agent `to` (queued task, job report)? One rule, see lib/turn-permissions. */
async function mayStartTurnFor(from, to, { consultedBy = null } = {}) {
  return turnPermissions.decideTurnStart({
    from, to, consultedBy,
    agents: await getAgents(),
    adminIds: adminIdSet(),
    resolveVirtual: resolveVirtualAgent,
    isLead: isLeadAgent,
    consultAllowed,
  });
}

async function describeAgents(callerName = null) {
  const agents = callerName ? await peerAgents(callerName) : await getAgents();
  const q = consultQueue.getConsultQueue();
  const lines = agents.map(a => {
    const cat = a.category || 'specialist';
    const busy = isAgentActive(a.name);
    const queued = q.pendingFor(a.name).length;
    let line = `- ${a.name} (${a.model}) [${cat}]${a.display ? ` — ${a.display}` : ''}`;
    const onCall = voiceCall.info(a.name);
    if (onCall) line += ` — on a voice call (with ${onCall.person}; requests wait until the call ends or they say now)`;
    if (busy) line += cat === 'worker' ? ' — busy (a consult now runs on a temporary stand-in with the same model)' : ' — busy';
    if (queued) line += ` — ${queued} queued request${queued === 1 ? '' : 's'}`;
    return line;
  });
  lines.push('', 'Busy identity agents ([primary]/[specialist]) queue your consult and answer when free; busy [worker] agents are replaced by a stand-in at once.');
  return lines.join('\n');
}
function standInPrefix(target, model, ok) {
  return ok
    ? `[STAND-IN] "${target}" was busy, so a temporary worker on the same model (${model}, tools: full) ran this request instead. It has no memory of "${target}"'s earlier conversations or skills.\n\n`
    : `[STAND-IN FAILED] "${target}" was busy and the temporary worker on the same model (${model}) failed:\n\n`;
}
async function standInFor(target, prompt, sseCtx, coordinatorName, opts = {}) {
  // Never a stand-in for an agent kept to itself (it would run with its model and tools for another agent's request).
  try { if (isIsolatedName(target, await getAgents())) return `[REFUSED] ${ISOLATED_REFUSAL}`; } catch {}
  let model = '';
  try { model = await getAgentModel(target); } catch {}
  if (!model) return `[AGENT BUSY] "${target}" is busy and its model could not be resolved for a stand-in. Try again in a minute.`;
  const job = { label: `stand-in for ${target}`, model, provider: temporalWorkers.providerOf(model), toolScope: 'full', task: prompt };
  console.log(`[consultViaHub] ${target} is busy - stand-in worker on ${model} for ${coordinatorName || 'caller'}`);
  const results = await temporalWorkers.runWorkers([job], {
    parent: coordinatorName || target, limiter: pacingLimiter, attribution: coordinatorName ? workerAttributionFor(coordinatorName) : null,
    onStart: (j, v) => {
      // Stop on the call this stand-in runs for reaches the stand-in too
      const outer = opts.outerWorkerId ? pendingConsults.get(String(opts.outerWorkerId)) : null;
      if (outer) outer.delegates.push(v.id);
      if ((opts.outerWorkerId && stoppedWorkers.has(String(opts.outerWorkerId))) || (opts.callerTurn && opts.callerTurn.abortController.signal.aborted)) noteStoppedWorker(v.id);
      if (sseCtx) sendSSE(sseCtx, makeChunk('', 'gateway', { type: 'worker_started', worker_id: v.id, agent_type: 'temporal', description: `Stand-in for ${target} · ${j.model}`, model: j.model, prompt: j.task }));
    },
    onDone: (r, v) => {
      console.log(`[consultViaHub] stand-in ${v.id} for ${target} ${r.ok ? 'done' : 'FAILED'} in ${r.secs.toFixed(1)}s`);
      if (sseCtx) sendSSE(sseCtx, makeChunk('', 'gateway', r.ok && !isStoppedResult(r.text) ? { type: 'worker_completed', worker_id: v.id } : { type: 'worker_failed', worker_id: v.id, ...(isStoppedResult(r.text) ? { cancelled: true, error: 'Stopped' } : { error: r.text.slice(0, 300) }) }));
    },
    runOne: (j, v) => consultViaHub(v.id, j.task, v.id, sseCtx, coordinatorName, {
      temporal: true, signal: opts.signal, callerTurn: opts.callerTurn,
      ...(opts.imageFiles && opts.imageFiles.length ? { imageFiles: opts.imageFiles } : {}),
      bodyExtra: { ephemeral: true, exclude_tools: temporalWorkers.gatewayExcludesFor('full') },
    }),
  });
  const r = results[0] || { ok: false, text: '(no result)' };
  if (isStoppedResult(r.text)) return r.text;   // stopped by the owner: the caller's card says so
  return standInPrefix(target, model, r.ok) + r.text;
}

/** The pacer for wakes after Resume (lib/resume-pacer): data/resume-pacer.json, the same file the scheduled tasks and the job runner use. */
function resumePacer() { return require('./resume-pacer').getResumePacer(path.join(__dirname, '..', 'data', 'resume-pacer.json')); }

let _consultDrainTimer = null;
/** Run queued consultations for agents that are free. Called when a turn ends and by a slow sweep. */
function drainConsultQueue(delayMs = 1500) {
  if (_consultDrainTimer) return;
  _consultDrainTimer = setTimeout(async () => {
    _consultDrainTimer = null;
    if (hubHalt.getHubHalt().isHalted()) return;   // queued consults wait for resumeHub()
    try {
      const q = consultQueue.getConsultQueue();
      const names = new Set((await getAgents()).map(a => a.name));
      let pacedWaitMs = 0;
      resumePacer().prune('consult:', q.ids());   // a released request that is gone (expired, declined, cancelled) leaves the pacer
      if (q.targets().length) await q.drain({
        isActive: (name) => isAgentActive(name) || ownerWaitersFor(name) > 0,   // an owner message waiting for the agent runs before the next queued consultation
        exists: async (name) => names.has(name),
        // the target's person is on a voice call and has not said now: the request waits (lib/voice/call)
        // After Resume the queue goes out one request at a time, 30 s apart from the last actual dispatch (lib/resume-pacer); the rest keep their place and the queue is looked at again when the wait is over.
        isHeld: (job) => {
          if (voiceCall.holds(job.to, { id: consultQueue.jobHoldId(job), kind: 'consultation', label: String(job.prompt).replace(/\s+/g, ' ').slice(0, 80), from: job.from })) return true;
          const w = resumePacer().wait(`consult:${job.id}`);   // only looks: a slot is used when the request really runs
          if (w > 0) { pacedWaitMs = Math.max(pacedWaitMs, w); return true; }
          return false;
        },
        run: async (job) => {
          // a question asked again after a restart (lib/consult-live) runs only on the model it was answering on: checked right before it runs,
          // and the turn checks the same model again with its own snapshot (expectModel below)
          if (job.expectModel && handOffTargetModel(job.to) !== job.expectModel) {
            voiceCall.release(job.to, consultQueue.jobHoldId(job));
            throw Object.assign(new Error("Not resumed: the agent's model changed since the question was asked."), { plainFail: true });
          }
          const pacedId = `consult:${job.id}`, wasPaced = resumePacer().has(pacedId);
          const w = resumePacer().take(pacedId);   // the real dispatch: the slot is used here
          if (w > 0) { pacedWaitMs = Math.max(pacedWaitMs, w); const e = new Error('waiting for the resume pace'); e.busy = true; throw e; }
          try { return await consultViaHubNow(job.to, consultQueue.queuedPromptNote(job) + job.prompt, `queued-${job.id}`, null, job.from, { consultationDepth: job.depth, queuedRun: true, queuedTurnId: job.turnId || null, member: job.member === true, linkedPerson: job.linkedPerson || null, ...(job.expectModel ? { expectModel: job.expectModel } : {}) }); }
          catch (e) { if (wasPaced && e && e.busy) resumePacer().add(pacedId); throw e; }   // it did not run (the target got busy first): still a released request
          finally { voiceCall.release(job.to, consultQueue.jobHoldId(job)); }
        },
      });
      if (pacedWaitMs > 0) drainConsultQueue(pacedWaitMs + 200);   // requests waited for the pacer: look again when the wait is over
    } catch (e) { console.error('[consult-queue] drain error:', e.message); }
    try { await deliverMailboxes(); } catch (e) { console.error('[consult-queue] delivery error:', e.message); }
  }, delayMs);
  if (_consultDrainTimer.unref) _consultDrainTimer.unref();
}

// Voice calls (lib/voice/call): what the person's decision does to each producer of hub-started turns.
// Consultations: now/the end of the call runs the queue; skip declines the job and tells the caller's mailbox.
voiceCall.registerProducer('consultation', {
  kick: () => drainConsultQueue(0),
  // Async: false when that job is already running, so the item stays held and the person is told it cannot be skipped.
  onSkip: async (agent, item) => {
    const q = consultQueue.getConsultQueue();
    const job = q.pendingFor(agent).find(j => consultQueue.jobHoldId(j) === item.id);
    if (!job) return true;   // no longer queued: nothing to run, nothing to drop
    const call = voiceCall.info(agent);
    let display = agent;
    try { const rec = (await getAgents()).find(a => a.name === agent); if (rec && rec.display) display = rec.display; } catch {}
    if (!q.declineJob(job.id, consultQueue.callDeclinedMessage(display, call ? call.person : 'the person'))) return false;
    try { deliverMailboxes().catch(() => {}); } catch {}
    return true;
  },
});
// Consultation replies waiting for an idle caller (deliverMailboxes) and hub tasks (condense, compaction) are held in
// place; they simply try again, so there is nothing to drop or kick.
voiceCall.registerProducer('consult_reply', { kick: () => drainConsultQueue(0) });
voiceCall.registerProducer('task', {});

// ── Push delivery ───────────────────────────────────────────────────────
// A queued reply used to wait in the caller's mailbox until the owner's next message. Now, when the
// caller is idle, the hub starts a delivery turn for it: an owner-level turn whose only content is the
// note below; handleChatStreamReserved prepends the mailbox exactly as it does for any owner turn, so
// the replies still arrive labelled as agent replies (information), never as the owner's words.
// A busy caller is left alone (delivered at the start of its next turn, as before).
const DELIVERY_NOTE = '[Delivery turn started by the hub: replies to consultations you queued earlier (or hub notices) arrived while you were idle. There is no new message from the owner. Act on them if your earlier task needs it; if the result was for another agent that asked you, pass it on with consult_agent; otherwise reply in one or two lines.]';
const DELIVERY_COOLDOWN_MS = Number(process.env.HUB_DELIVERY_COOLDOWN_MS || 60000);
const _lastDelivery = new Map();   // caller -> last delivery-turn start (ms)
async function deliverMailboxes() {
  const q = consultQueue.getConsultQueue();
  const owners = q.mailboxOwners();
  if (!owners.length) return 0;
  const names = new Set((await getAgents()).map(a => a.name));
  let started = 0;
  for (const owner of owners) {
    if (!names.has(owner) || temporalWorkers.isVirtual(owner) || isAgentActive(owner)) continue;
    // on a voice call: the replies wait in the mailbox (they come with the next owner turn, the call's own turns included)
    if (voiceCall.holds(owner, { id: `reply:${owner}`, kind: 'consult_reply', label: 'replies from other agents', from: 'hub' })) continue;
    const last = _lastDelivery.get(owner) || 0;
    if (Date.now() - last < DELIVERY_COOLDOWN_MS) continue;
    _lastDelivery.set(owner, Date.now());
    console.log(`[consult-queue] ${owner} is idle with ${q.mailboxCount(owner)} waiting repl${q.mailboxCount(owner) === 1 ? 'y' : 'ies'} - starting a delivery turn`);
    started++;
    // Not awaited: the turn runs like any hub-initiated turn; the mailbox stays intact if the hub refuses it.
    // a reply to a request a member's turn queued: the delivery turn is a member's turn too
    wakeAgent(owner, DELIVERY_NOTE, null, { kind: 'consult_reply', from: 'hub', ...(q.mailboxHasMember(owner) ? { member: true } : {}) })
      .catch(e => console.error(`[consult-queue] delivery turn for ${owner} not started: ${e.message}`));
  }
  return started;
}
const _consultSweep = setInterval(() => drainConsultQueue(0), 30000); _consultSweep.unref();   // also picks up requests that survived a restart
if (_consultSweep.unref) _consultSweep.unref();

// Questions whose answering turn was running when the hub went down (lib/consult-live): asked again through the ordinary queue when the rules
// allow (lib/consult-live resumeDecision: setting autoResume, same agent on the same configured model, at most 3 tries, never one a hand-off or
// scheduled task asked, which resume by themselves). The queue runs them paced, the answer lands in the asker's mailbox marked as asked again,
// and deliverMailboxes wakes an idle asker.
function resumeLiveConsults() {
  try {
    const names = new Set((require('./agents').getAgentsSync() || []).map(a => a && a.name).filter(Boolean));
    const q = consultQueue.getConsultQueue();
    const r = consultLive.resumeLeftovers({
      live: consultLive.getConsultLive(),
      enqueue: (f) => { const out = q.enqueue(f); if (out.ok && !out.duplicate) { try { resumePacer().add(`consult:${out.job.id}`); } catch { /* unpaced: still runs */ } } return out; },
      deps: {
        autoResume: () => { try { return require('./settings').getSetting('autoResume', true) !== false; } catch { return true; } },
        agentExists: (n) => names.has(n),
        modelOf: handOffTargetModel,
      },
      log: (line) => console.log(`[consult-live] ${line}`),
    });
    if (r.enqueued) drainConsultQueue(1000);
  } catch (e) { console.error('[consult-live] start-up check failed:', e.message); }
}
{ const t = setTimeout(resumeLiveConsults, 15000); if (t.unref) t.unref(); }   // first ~15 s after start-up, once the agent list is loaded

// ── Request Handlers ────────────────────────────────────────────────────
// Reserve HTTP turns before asynchronous model/tool setup can expose a race.
const pendingChatRequests = new Set();
/**
 * The held kind a request's origin belongs to when nothing upstream has decided it yet, else null. A schedule that carries
 * its task id, or a job notice that carries its job id, came through lib/scheduled-tasks or lib/jobs, which hold their items
 * themselves; consultations and consult replies are held by consultViaHub and deliverMailboxes.
 */
function voiceGateKind(body) {
  const o = body && body.origin;
  if (!o || typeof o !== 'object') return null;
  if (o.kind === 'task') return 'task';
  if (o.kind === 'schedule' && !o.taskId) return 'schedule';
  if ((o.kind === 'job_notice' || o.kind === 'job_report') && !o.jobId) return o.kind;
  return null;
}

// ── Owner messages that wait behind a consultation ───────────────────────
// A person who types to an agent that is answering another agent used to be refused (409) or sent into the consultation as
// an interjection (so the answer went to the other agent). With queue_behind_consult the request is held here, in order, and
// runs as an ordinary turn the moment the agent is free; the consultation queue yields to it (drainConsultQueue).
const ownerWaiters = new Map();   // agent -> [{ agent, clientId, body, res, ctx, behind, position, ping, dead }] in the order they came
const ownerStarted = new Map();   // `${agent}\0${person}\0${clientId}` -> ms it started running (bounded; already_sent answers a repeat); also kept in data/owner-queue-started.json
const OWNER_STARTED_TTL_MS = 6 * 60 * 60 * 1000;   // as long as the pages keep retrying a waiting message
const OWNER_STARTED_MAX = 5000;
let ownerStartedLoaded = false;
const OWNER_PING_MS = 15000;
const takeoverOwnerRes = new Map();   // workerId of a paused call -> the response of the owner message that paused it (to tell it when the pause failed)
const pausedForOwner = new Set();     // workerIds of consultation calls the owner paused (takeoverConsultation): their caller is re-queued, not told "stopped"
let _ownerPoll = null;

function ownerWaitersFor(agent) { return (ownerWaiters.get(agent) || []).length; }
function ownerClientId(v) { return typeof v === 'string' && v && v.length <= 80 ? v : null; }
function runningConsultation(agent) {
  const t = turnRegistry.get(agent);
  return t && t.origin && t.origin.kind === 'consultation' ? t : null;
}
/** true for a turn the person typed (no origin, kind 'user' or 'comms'): the only turns that keep interjection. */
function personTyped(origin) {
  const k = origin && typeof origin === 'object' ? origin.kind : null;
  return !k || k === 'user' || k === 'comms';
}
/** The running turn of an agent when it is not a person-typed one (consultation, hand-off, job notice, schedule...), else null. */
function runningHubTurn(agent) {
  const t = turnRegistry.get(agent);
  return t && t.origin && !personTyped(t.origin) ? t : null;
}
/** What a waiting person's message is behind: { kind, from, label, pausable } (pausable only for a consultation). */
function behindOf(t) {
  const o = (t && t.origin) || {};
  const kind = typeof o.kind === 'string' && o.kind ? o.kind : 'consultation';
  const label = typeof o.label === 'string' && o.label ? o.label : (typeof o.jobName === 'string' && o.jobName ? o.jobName : null);
  return { kind, from: typeof o.from === 'string' && o.from ? o.from : null, label, pausable: kind === 'consultation' };
}
/** A member's (signed-in, not admin, not the service) view of what a hub turn is: team kinds read as 'task', `from` only for an agent they may use, no label. Admins and installs without accounts see all. */
function behindForCtx(info, ctx) {
  const uid = ownerPerson(ctx);
  if (!uid || !ctx || ctx.admin === true || ctx.service === true) return info;
  let agents = [];
  try { agents = require('./agents').getAgentsSync(); } catch { agents = []; }
  const user = { id: uid, role: 'member' };
  return access.redactHubTurn(info, (n) => { try { return !!access.canAccessAgent(user, n, { agents, resolveVirtual: (x) => temporalWorkers.getVirtual(x) }); } catch { return false; } });
}
/** The person a message belongs to: the account id, '' when the install has no accounts. */
function ownerPerson(ctx) { return ctx && ctx.userId != null && ctx.userId !== '' ? String(ctx.userId) : ''; }
function ownerStartedKey(agent, user, clientId) { return `${agent}\0${user || ''}\0${clientId}`; }
function ownerStartedFile() { return path.join(__dirname, '..', 'data', 'owner-queue-started.json'); }
// The receipts must not fail open: a store that cannot be read (anything but "no file yet") or that is damaged is "unusable", and
// then no owner-queue turn runs (a repeat could not be told from a new message). The load is tried again at most once a minute.
let ownerStartedUnusable = false;
let ownerStartedRetryAt = 0;
const OWNER_STARTED_RETRY_MS = 60 * 1000;
/** true when the receipts are loaded and usable. */
function loadOwnerStarted() {
  if (ownerStartedLoaded && !ownerStartedUnusable) return true;
  if (ownerStartedLoaded && Date.now() < ownerStartedRetryAt) return false;
  ownerStartedLoaded = true;
  const f = ownerStartedFile();
  let raw;
  try { raw = fs.readFileSync(f, 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') { ownerStartedUnusable = false; return true; }   // first run: empty
    ownerStartedUnusable = true; ownerStartedRetryAt = Date.now() + OWNER_STARTED_RETRY_MS;
    console.error('[chat] owner-queue receipts cannot be read:', e && e.message);
    return false;
  }
  try {
    const j = JSON.parse(raw);
    if (!Array.isArray(j)) throw new Error('not a list');
    const now = Date.now();
    const keep = j.filter(e => e && typeof e.key === 'string' && Number.isFinite(e.at) && now - e.at < OWNER_STARTED_TTL_MS).sort((a, b) => a.at - b.at);
    for (const e of keep) if (!ownerStarted.has(e.key)) ownerStarted.set(e.key, e.at);
    ownerStartedUnusable = false;
    return true;
  } catch {
    try { fs.writeFileSync(f + '.bad', raw, { mode: 0o600 }); } catch { /* best effort */ }
    ownerStartedUnusable = true; ownerStartedRetryAt = Date.now() + OWNER_STARTED_RETRY_MS;
    return false;
  }
}
/** true when the receipts were written (flushed to disk before the rename: a restart for an update follows within seconds). */
function saveOwnerStarted() {
  try {
    const f = ownerStartedFile();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = f + '.tmp';
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeSync(fd, JSON.stringify([...ownerStarted].map(([key, at]) => ({ key, at })))); try { fs.fsyncSync(fd); } catch { /* a file system without fsync */ } }
    finally { fs.closeSync(fd); }
    fs.renameSync(tmp, f);
    return true;
  } catch (e) { console.error('[chat] owner-queue receipts not saved:', e.message); return false; }
}
function ownerAlreadyStarted(agent, user, clientId) {
  loadOwnerStarted();
  const at = ownerStarted.get(ownerStartedKey(agent, user, clientId));
  return !!at && Date.now() - at < OWNER_STARTED_TTL_MS;
}
/** Records that the message is about to run. false (and nothing recorded) when the store is unusable or the receipt cannot be written: the turn must not run. */
function noteOwnerStarted(agent, user, clientId) {
  return claimOwnerStart(agent, user, clientId) === 'recorded';
}
/** The one atomic decision at dispatch: 'recorded' (this message may run), 'already_sent' (a fresh receipt exists), 'retry' (store unusable or not writable). */
function claimOwnerStart(agent, user, clientId) {
  if (!loadOwnerStarted()) return 'retry';
  const now = Date.now();
  const k = ownerStartedKey(agent, user, clientId);
  const prev = ownerStarted.get(k);
  if (prev && now - prev < OWNER_STARTED_TTL_MS) return 'already_sent';
  const had = prev;
  ownerStarted.delete(k); ownerStarted.set(k, now);
  for (const [key, at] of ownerStarted) { if (now - at > OWNER_STARTED_TTL_MS || ownerStarted.size > OWNER_STARTED_MAX) ownerStarted.delete(key); else break; }
  if (saveOwnerStarted()) return 'recorded';
  ownerStarted.delete(k); if (had !== undefined) ownerStarted.set(k, had);   // not written: a retry is a new message, not "already sent"
  return 'retry';
}
/**
 * A message held during a restart (heldFor 'restart') from this sender ('u:<account id>' for a person, 'api', as holdDuringRestart
 * keys it) with this client_id, still in the next-turn store: waiting, or taken by a turn not yet acknowledged. Such a copy means
 * the message was sent; a retry is already_sent. A missing store (a fresh install) has no copy; a store that cannot be read or
 * parsed THROWS (the admission answers a retryable 503, HELD_CHECK_FAILED, and starts no turn: a guess could run a message twice).
 */
function restartHeldCopy(agent, sender, clientId) {
  if (!agent || !clientId) return false;
  return sdkInterject.listHeld(undefined, { strict: true }).some(e => e.agent === agent && e.item.heldFor === 'restart' && e.item.clientId === clientId && heldSenderOfItem(e.item) === sender);
}
const HELD_CHECK_FAILED = { error: 'Your Maestro could not check whether this message was already sent. Send again in a few seconds.', retry: true };
/** The retryable 503 when the "already sent?" check could not read the store: an SSE error event for a person on the stream route, JSON otherwise. */
function answerHeldCheckFailed(res, ctx, e) {
  console.error(`[chat] could not check for an earlier copy of a message: ${e && e.message}; answered 503 (retry)`);
  if (ctx && ctx.person === true) {
    ownerSseOpen(res);
    ownerSse(res, { type: 'error', error: HELD_CHECK_FAILED.error, status: 503, retry: true });
    try { res.end(); } catch {}
  } else {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(HELD_CHECK_FAILED));
  }
}
/**
 * The normal path's "was this message sent already?" for a request with a valid client_id: a person or a signed-in browser
 * (ctx.person / ctx.browser, never the service) with a receipt (ownerAlreadyStarted), or a held 'restart' copy of the same agent +
 * sender + client_id still in the store (a program's API token too, sender 'api'). false without a client_id.
 */
function sentAlready(agent, body, ctx) {
  if (!ctx || ctx.service === true || !body) return false;
  const cid = ownerClientId(body.client_id);
  if (!cid) return false;
  const personLike = ctx.person === true || ctx.browser === true;
  if (!personLike && ctx.token !== true) return false;
  if (personLike && ownerAlreadyStarted(agent, ownerPerson(ctx), cid)) return true;
  return restartHeldCopy(agent, personLike ? `u:${ownerPerson(ctx)}` : 'api', cid);
}
/** The receipt key of a held item that needs one (a person's 'restart' item with a client_id): { person, clientId }, else null. */
function heldReceiptOf(i) {
  if (!i || i.heldFor !== 'restart' || !ownerClientId(i.clientId) || !i.from || typeof i.from !== 'object') return null;
  return { person: heldSenderOfItem(i).slice(2), clientId: i.clientId };
}
/** Makes sure every such held item has its receipt (claimOwnerStart is idempotent). true when all exist (or none was needed). */
function ensureHeldReceipts(agent, items) {
  let ok = true;
  for (const i of Array.isArray(items) ? items : []) {
    const k = heldReceiptOf(i);
    if (!k) continue;
    let claim = 'retry';
    try { claim = claimOwnerStart(agent, k.person, k.clientId); } catch { claim = 'retry'; }
    if (claim !== 'recorded' && claim !== 'already_sent') ok = false;
  }
  return ok;
}
/**
 * The turn id the hub gave a message it accepted for a turn, told to the page before any reply text: the response header X-Turn-Id
 * (URL-encoded) while the headers are still to go out, or, on a response whose headers went already (a waiting owner message that is
 * released: ctx.ownerReleased), one event { type: 'turn_id', turnId } (the pages' stream readers skip a chunk without choices).
 * Nothing else about the answer changes; an older page ignores both.
 */
function announceTurnId(res, turnId, ctx) {
  if (!res || typeof turnId !== 'string' || !turnId) return;
  try {
    if (res.headersSent) { if (ctx && ctx.ownerReleased === true) ownerSse(res, { type: 'turn_id', turnId }); return; }
    if (typeof res.setHeader === 'function') res.setHeader('X-Turn-Id', encodeURIComponent(turnId));
  } catch { /* a response that cannot take it: the page falls back to its own correlation */ }
}
function ownerSse(res, obj) { try { if (res && !res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { /* the client is gone */ } }
/**
 * The mark of a SUCCESSFUL answer that starts no turn (an interjection, an already_sent answer, a message held for a restart): the header
 * X-Turn-None: 1 (and noNewTurn: true in a JSON body). A page never binds a voice fragment to a turn for such an answer (no X-Turn-Id comes
 * with it either); only an answer with neither header is an older hub's, for which the pages keep their token + 5 s correlation.
 */
const NO_TURN_HEADERS = { 'X-Turn-None': '1' };
function ownerSseOpen(res, extraHeaders) {
  try { if (typeof res.writeHead === 'function') res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no', ...(extraHeaders || {}) }); } catch {}
}
/** Tell each waiter of this agent where it stands (always when force, else only when its position changed). */
function announceOwnerWaiters(agent, force) {
  try { require('./tasks-view').poke('message'); } catch {}   // the Tasks view: a person's waiting message came, moved or left
  const list = ownerWaiters.get(agent) || [];
  const t = runningHubTurn(agent);
  // Each update is for the person as they are now (review r2): access is checked again and the role refreshed before anything about
  // the running turn is sent; a person who lost access is told and leaves the queue.
  const gone = [];
  for (const w of list) {
    if (!w.ctx || typeof w.ctx.recheck !== 'function') continue;
    let ok = false;
    try { ok = w.ctx.recheck() === true; } catch { ok = false; }
    let fresh = null;
    if (ok && typeof w.ctx.refresh === 'function') { try { fresh = w.ctx.refresh(); } catch { fresh = null; } if (!fresh || typeof fresh !== 'object') ok = false; }
    if (!ok) { gone.push(w); continue; }
    if (fresh) w.viewCtx = { ...w.ctx, ...fresh };
  }
  for (const w of gone) {
    const k = list.indexOf(w);
    if (k >= 0) list.splice(k, 1);
    stopOwnerWaiter(w);
    ownerSse(w.res, { type: 'error', error: 'You no longer have access to this agent.', status: 403 });
    try { if (w.res && !w.res.writableEnded) w.res.end(); } catch {}
    try { if (typeof w.finish === 'function') w.finish(); } catch {}
  }
  if (!list.length) ownerWaiters.delete(agent);
  list.forEach((w, i) => {
    if (compressing(agent)) w.behind = { kind: 'compaction', from: null, label: null, pausable: false };
    else if (t) w.behind = behindOf(t);
    if (!force && w.position === i + 1 && !gone.length) return;
    w.position = i + 1;
    ownerSse(w.res, { type: 'queued', agent, behind: behindForCtx(w.behind, w.viewCtx || w.ctx), position: w.position, client_id: w.clientId });
  });
}
function stopOwnerWaiter(w) { w.dead = true; if (w.ping) { clearInterval(w.ping); w.ping = null; } }
function ensureOwnerPoll() {
  if (_ownerPoll) return;
  _ownerPoll = setInterval(() => {
    if (!ownerWaiters.size) { clearInterval(_ownerPoll); _ownerPoll = null; return; }
    for (const a of [...ownerWaiters.keys()]) pumpOwnerWaiters(a);
  }, 1000);
  if (_ownerPoll.unref) _ownerPoll.unref();
}
/** The response of a waiter whose headers went out as 200 SSE: a later writeHead is a no-op; a refusal (409/503 JSON) becomes one error event. */
function lateSseRes(res) {
  const origEnd = res.end.bind(res);
  let status = 200;
  res.writeHead = (code) => { if (typeof code === 'number') status = code; return res; };
  res.end = (data, ...rest) => {
    if (status === 200) return origEnd(data, ...rest);
    let error = 'The request was refused.';
    try { const j = JSON.parse(String(data || '')); if (j && j.error) error = String(j.error); } catch { /* not JSON */ }
    ownerSse(res, { type: 'error', error, status });
    return origEnd();
  };
  return res;
}
/** Release the first waiter of an agent once the agent is free: it runs through the normal path with the same body. */
function pumpOwnerWaiters(agent) {
  for (;;) {
    const list = ownerWaiters.get(agent);
    if (!list || !list.length) { ownerWaiters.delete(agent); return false; }
    if (isAgentActive(agent)) return false;
    const w = list.shift();
    if (!list.length) ownerWaiters.delete(agent);
    stopOwnerWaiter(w);
    announceOwnerWaiters(agent, false);
    const res = lateSseRes(w.res);
    // Access is checked again now: the person may have been disabled, removed or lost the agent while the message waited.
    let allowed = true;
    if (w.ctx && typeof w.ctx.recheck === 'function') { try { allowed = w.ctx.recheck() === true; } catch { allowed = false; } }
    if (!allowed) {
      ownerSse(res, { type: 'error', error: 'You no longer have access to this agent.', status: 403 });
      try { if (!res.writableEnded) res.end(); } catch {}
      w.finish();
      continue;
    }
    let body = w.body;
    let ctx = { ...w.ctx, ownerReleased: true };
    if (w.ctx && typeof w.ctx.recheck === 'function') {
      let ot = false;
      if (typeof w.ctx.ownerTurnNow === 'function') { try { ot = w.ctx.ownerTurnNow() === true; } catch { ot = false; } }
      let mt = false;
      if (typeof w.ctx.memberTurnNow === 'function') { try { mt = w.ctx.memberTurnNow() === true; } catch { mt = false; } }
      body = { ...w.body, owner_turn: ot, member_turn: mt };
      // The whole context comes from the account as it is now (an admin demoted while the message waited runs as a member).
      if (typeof w.ctx.refresh === 'function') {
        let fresh = null;
        try { fresh = w.ctx.refresh(); } catch { fresh = null; }
        if (!fresh || typeof fresh !== 'object') {
          ownerSse(res, { type: 'error', error: 'You no longer have access to this agent.', status: 403 });
          try { if (!res.writableEnded) res.end(); } catch {}
          w.finish();
          continue;
        }
        ctx = { ...w.ctx, ...fresh, ownerReleased: true };
      }
    }
    ctx = { ...ctx, ownerQueuedAt: w.queuedAt };   // the time the person sent it: the saved entry keeps it, not the time it ran
    handleChatStream(body, res, ctx).catch((e) => {
      ownerSse(res, { type: 'error', error: String((e && e.message) || e).slice(0, 300), status: 500 });
      try { if (!res.writableEnded) res.end(); } catch {}
    }).finally(() => w.finish());
    return true;
  }
}
// The time a released waiting message was sent (ISO, set by pumpOwnerWaiters from the hub's own clock when it was held), or null: the saved
// history entry's ts, so the pages and a reload show the sent time. Never a time in the future or one the page supplied.
function ownerSentTs(ctx, now = Date.now()) {
  const t = ctx && ctx.ownerReleased === true && typeof ctx.ownerQueuedAt === 'string' ? ctx.ownerQueuedAt : '';
  const ms = Date.parse(t);
  return Number.isFinite(ms) && ms <= now ? new Date(ms).toISOString() : null;
}
function holdOwnerRequest(body, res, ctx, clientId) {
  const agent = body.agent;
  const user = ownerPerson(ctx);
  const t = runningHubTurn(agent);
  let list = ownerWaiters.get(agent);
  if (!list) ownerWaiters.set(agent, list = []);
  ownerSseOpen(res, { 'X-Turn-Queued': '1' });   // a response about to wait: its turn id comes later (a turn_id event); a page never guesses a turn for it (not X-Turn-Id, not X-Turn-None)
  const newDone = () => new Promise((resolve) => { w.finish = resolve; });   // settles when this response is over: the route's handler waits for it like for any turn
  const i = clientId ? list.findIndex(x => x.clientId === clientId && x.user === user) : -1;
  let w;
  if (i >= 0) {   // the same person sent it again: the first message stays as it was; only the connection moves to this response
    w = list[i];
    const oldRes = w.res, oldFinish = w.finish;
    if (w.ping) { clearInterval(w.ping); w.ping = null; }
    w.res = res;
    w.ctx = ctx;   // the new connection's session authorizes the release (body and place in line stay the original's)
    w.done = newDone();
    ownerSse(oldRes, { type: 'replaced' });
    try { if (!oldRes.writableEnded) oldRes.end(); } catch {}
    oldFinish();
  } else {
    w = { agent, clientId, user, body, res, ctx, queuedAt: new Date().toISOString(), behind: compressing(agent) ? { kind: 'compaction', from: null, label: null, pausable: false } : t ? behindOf(t) : { kind: 'consultation', from: null, label: null, pausable: true }, position: 0, ping: null, dead: false, finish: null };
    w.done = newDone();
    list.push(w);
  }
  w.ping = setInterval(() => { try { if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n'); } catch {} }, OWNER_PING_MS);
  if (w.ping.unref) w.ping.unref();
  if (typeof res.on === 'function') res.on('close', () => {
    if (w.dead || w.res !== res) return;   // released already, or this connection was replaced by a newer one
    stopOwnerWaiter(w);
    const l = ownerWaiters.get(agent);
    const k = l ? l.indexOf(w) : -1;
    if (k >= 0) { l.splice(k, 1); if (!l.length) ownerWaiters.delete(agent); else announceOwnerWaiters(agent, false); }
    w.finish();   // nobody is listening any more: the route's handler is done and no turn starts
  });
  announceOwnerWaiters(agent, true);
  ensureOwnerPoll();
  pumpOwnerWaiters(agent);   // the agent may have become free while this was being set up
  return w.done;
}

/**
 * The owner's waiting message comes first: pause the consultation the agent is answering. The consultation's caller is not told it
 * was stopped; its request goes back to the front of the agent's queue (with what was written so far) and runs right after the owner's
 * turn. Returns { ok:true, from } or { ok:false, error }.
 */
function takeoverConsultation(agent, { clientId, userId } = {}) {
  const refuse = (error) => ({ ok: false, error });
  if (compressing(String(agent || ''))) return refuse("This turn can't be paused; your message runs when it ends.");
  const t = runningConsultation(String(agent || ''));
  if (!t) {
    if (runningHubTurn(String(agent || ''))) return refuse("This turn can't be paused; your message runs when it ends.");
    return refuse('This agent is not answering another agent right now.');
  }
  if (t.tigerTeam) return refuse('This request cannot be paused (it belongs to a tiger team).');
  const own = turnLinks.get(t.abortController);
  const caller = (own && own.parentAgent) || t.origin.from || null;
  if (!own || !own.workerId || !caller) return refuse('This request cannot be paused.');
  if (handOffOfTurn(caller)) return refuse('This request cannot be paused (it is part of a hand-off).');
  const cid = ownerClientId(clientId);
  const user = ownerPerson({ userId });
  const w = cid ? (ownerWaiters.get(agent) || []).find(x => x.clientId === cid && x.user === user) : null;
  if (!w) return refuse('Nothing of yours is waiting for this agent.');
  // A turn that has already finished writing (its live record is gone) cannot be paused: nothing would be left to resume.
  if (!activeResponses.has(agent)) return refuse('This request is just finishing; your message runs in a moment.');
  pausedForOwner.add(String(own.workerId));
  takeoverOwnerRes.set(String(own.workerId), w.res);
  console.log(`[chat] ${agent}: consultation from ${caller} paused for the owner (${own.workerId})`);
  stopAgentTurn(agent, { pausedForOwner: true });
  return { ok: true, from: caller };
}
/** The note the paused request carries when it runs again. */
function pausedNote(fullText) {
  const head = '\n\n[You were answering this when the owner asked you something first; it was paused and now resumes.';
  const text = String(fullText || '');
  return text ? `${head} What you had written so far:\n${text.slice(-6000)}]` : `${head}]`;
}

const RESTART_HELD_WORDS = 'Your Maestro is restarting for an update. Your message will be sent as soon as it is back.';
const RESTART_HELD_MAX = 50;   // restart-held items per agent; more are refused with the 503 (the caller retries)
/** Who sent a held item, for its dedupe key: 'api' for a token caller, 'u:<account id>' ('u:' on an install without accounts) for a person. */
function heldSenderOfItem(i) {
  const f = i && i.from;
  if (typeof f === 'string') return f === 'api' ? 'api' : `s:${f}`;
  return `u:${f && typeof f === 'object' && f.id != null ? String(f.id) : ''}`;
}
/**
 * While the restart gate is closed: a message from a person (ctx.person, or ctx.browser: a signed-in browser session on the
 * non-streaming /api/chat) or from an API caller (ctx.token, set by the server route for a program's API token) is kept in the
 * next-turn store (heldFor 'restart') and answered 202, to be sent in one turn after the restart. Hub-internal callers (wakeAgent,
 * schedules, consults, hand-offs, the service token) have none of these flags and keep the 503: they retry. Returns true when it
 * answered; false (nothing stored) means the caller refuses with the 503 as before, so a message is never lost silently.
 * Only for an agent that exists, while the hub is not halted, and at most RESTART_HELD_MAX held items per agent.
 * The held item is written (flushed) first; then a person's message with a client_id gets its owner-queue receipt. A retry of the
 * same client_id through the normal path is answered already_sent by the held item (waiting or in flight, restartHeldCopy) or by
 * the receipt (written again, idempotently, before the item is acknowledged and leaves the store), whether it went out yet or not.
 */
function holdDuringRestart(body, res, ctx) {
  try {
    if (!ctx || ctx.service === true || !body || typeof body !== 'object') return false;
    const personLike = ctx.person === true || ctx.browser === true;   // a person at a browser (stream route, or /api/chat)
    if (!personLike && ctx.token !== true) return false;
    if (res.headersSent) return false;
    const agent = typeof body.agent === 'string' ? body.agent : '';
    const images = Array.isArray(body.images) ? body.images.filter(v => typeof v === 'string' && v.startsWith('data:')) : [];
    if (Array.isArray(body.images) && images.length !== body.images.length) return false;
    const message = typeof body.message === 'string' && body.message.trim() ? body.message : (images.length ? '(see the attached image)' : '');
    if (!agent || !message) return false;
    // The page says who sent the message; a different account signed in since means it was not theirs to send (as the normal path).
    if (typeof body.expect_user === 'string' && body.expect_user !== ownerPerson(ctx)) {
      const words = 'Signed in as someone else: this message was not sent.';
      if (ctx.person === true) { ownerSseOpen(res); ownerSse(res, { type: 'error', error: words, status: 409 }); try { res.end(); } catch {} }
      else { res.writeHead(409, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: words, wrong_user: true })); }
      return true;
    }
    // Only for an agent that exists (the test handleChatStream makes) and a hub that is not halted: otherwise the 503 stands.
    let exists = false;
    try { exists = temporalWorkers.isVirtual(agent) || require('./agents').getAgentsSync().some(a => a.name === agent) || require('./agents').getAgentsSync(true).some(a => a.name === agent); } catch { exists = false; }
    if (!exists) return false;
    try { if (hubHalt.getHubHalt().isHalted()) return false; } catch { return false; }
    const cid = ownerClientId(body.client_id);
    const sender = personLike ? `u:${ownerPerson(ctx)}` : 'api';
    const person = ownerPerson(ctx);
    const reply = (id) => { res.writeHead(202, { 'Content-Type': 'application/json', ...NO_TURN_HEADERS }); res.end(JSON.stringify({ held: true, restarting: true, id, words: RESTART_HELD_WORDS, noNewTurn: true })); return true; };   // its own turn comes after the restart: no id now
    const alreadySent = () => {
      if (ctx.person === true) { ownerSseOpen(res, NO_TURN_HEADERS); ownerSse(res, { type: 'already_sent', client_id: cid }); try { res.end(); } catch {} }
      else { res.writeHead(202, { 'Content-Type': 'application/json', ...NO_TURN_HEADERS }); res.end(JSON.stringify({ already_sent: true, client_id: cid, noNewTurn: true })); }
      return true;
    };
    const pending = sdkInterject.peekUndelivered(agent);
    if (cid) {
      // The same message again (its 202 was lost): the same held item, keyed by agent + sender + client_id (another person's is their own).
      const again = pending.find(i => i && i.heldFor === 'restart' && i.clientId === cid && heldSenderOfItem(i) === sender);
      if (again) return reply(again.id);
      let copy;
      try { copy = restartHeldCopy(agent, sender, cid); }
      catch (e) { answerHeldCheckFailed(res, ctx, e); return true; }   // the store cannot be read: a retryable 503, nothing held
      if (copy) return alreadySent();   // a turn took it already (in flight)
      if (personLike && ownerAlreadyStarted(agent, person, cid)) return alreadySent();   // it was sent (held and delivered, or run) already
    }
    if (pending.filter(i => i && i.heldFor === 'restart').length >= RESTART_HELD_MAX) {
      console.warn(`[restart] ${agent}: ${RESTART_HELD_MAX} messages are held already; this one is refused with 503`);
      return false;
    }
    let from;
    if (personLike) {
      const uid = ownerPerson(ctx);
      let name = '', member = false;
      try { const u = uid ? require('./auth').getAuth().getUser(uid) : null; if (u) { name = String(u.name || u.login || ''); member = u.role !== 'admin' && u.role !== 'owner'; } } catch { /* the id alone */ }
      if (uid) { if (!name) name = `account ${uid}`; from = { name, id: uid, ...(member || ctx.admin === false ? { member: true } : {}) }; }
      else from = { name: 'the owner' };
    } else from = 'api';
    let imagePaths = [];
    if (images.length) {
      const check = consultImages.resolveImages(images, { save: () => 'checked', allowData: true, label: 'message' });
      if (check.error) return false;
      const savedNow = [];
      const r = consultImages.resolveImages(images, { save: (v) => { const p = saveUploadedImage(v); if (p) savedNow.push(p); return p; }, allowData: true, label: 'message' });
      if (r.error) { for (const p of savedNow) { try { fs.unlinkSync(p); } catch {} } return false; }
      imagePaths = r.paths;
    }
    const dropImages = () => { for (const p of imagePaths) { try { fs.unlinkSync(p); } catch {} } };
    // The held item first (flushed to disk): it is itself the proof that the message was sent, for a retry of the same client_id
    // (restartHeldCopy), until its delivery turn is acknowledged, and that writes the receipt before the item leaves for good.
    const item = { message, ts: Date.now(), id: `ij-${crypto.randomUUID()}`, heldFor: 'restart', from, ...(imagePaths.length ? { images: imagePaths } : {}), ...(cid ? { clientId: cid } : {}) };
    try { sdkInterject.stashUndelivered(agent, [item]); }
    catch (e) {
      console.error(`[restart] could not hold a message for ${agent}: ${e && e.message}; refused with 503`);
      dropImages();
      return false;   // nothing kept, no receipt: a retry is a new message
    }
    heldAgents.add(agent);
    // Then a person's receipt, written the way a started owner-queue message's is (same key, same file). A failed write keeps the
    // held item and still answers 202: the item answers a retry until its turn is acknowledged (which writes the receipt then).
    if (cid && personLike) {
      let claim = 'retry';
      try { claim = claimOwnerStart(agent, person, cid); } catch { claim = 'retry'; }   // never a 503 for a message that is held
      if (claim !== 'recorded' && claim !== 'already_sent') console.error(`[restart] ${agent}: the held message's receipt could not be recorded yet; the held item stands for it`);
    }
    console.log(`[restart] Held a message for ${agent} until the restart is done (${typeof from === 'string' ? from : from.name})`);
    return reply(item.id);
  } catch (e) { console.error(`[restart] hold failed: ${e && e.message}`); return false; }
}

// ctx.userId: the authenticated account id (server.js req.hubUser.id), passed by the HTTP route; never read from the body.
async function handleChatStream(body, res, ctx) {
  const agent = body?.agent;
  // The agent's own compression turn: recognised by the in-process token (only compaction's post() has it), admitted while the
  // agent is compressing; the token is then removed so it is never logged, broadcast or stored. A wrong token is an ordinary hub turn.
  const compactionTurn = !!(body && body.origin && typeof body.origin.compactionTurn === 'string' && body.origin.compactionTurn !== '' && compactionTurnTokens.get(agent) === body.origin.compactionTurn);
  if (body && body.origin && typeof body.origin === 'object' && 'compactionTurn' in body.origin) { const { compactionTurn: _t, ...rest } = body.origin; body.origin = rest; }
  // The trusted flag travels in ctx (set only here; whatever a caller put there is replaced).
  ctx = { ...(ctx || {}), compactionTurn };
  // lead-follow-through: an owner-report mark is never read from an origin that came in with a request (wakeAgent hands its
  // decision in process, ctx.ownerReport); the two fields an older build put in origin are dropped here as well.
  if (body && typeof body === 'object' && body.origin && typeof body.origin === 'object') { delete body.origin.forOwner; delete body.origin.forOwnerWhy; }
  // answersPerson (the delivery turn for a person's messages held during a restart: its reply is shown in the main view) is
  // the hub's own mark: set only from ctx.hubAnswersPerson, which wakeAgent hands over in process; an origin's own is dropped.
  if (body && typeof body === 'object' && body.origin && typeof body.origin === 'object') {
    if (ctx.hubAnswersPerson === true && body.origin.kind) body.origin = { ...body.origin, answersPerson: true };
    else if ('answersPerson' in body.origin) { const { answersPerson: _a, ...rest } = body.origin; body.origin = rest; }
  }
  // A restart for an update is about to happen: no turn starts (from a person, a scheduled task, a hand-off or a consult; the
  // hub's own callers see the 503 like a halt and try again). The override does not pass: the process is about to exit.
  // A person's or an API caller's message is held (202) and sent after the restart instead; the others get the 503.
  { const restarting = require('./restart').restartGate.refusal(); if (restarting) { if (holdDuringRestart(body, res, ctx)) return; res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(restarting)); return; } }
  // Kill switch: while halted no new turn starts (HTTP routes, scheduled tasks, job notices, consults...). Only the owner's explicit override passes.
  if (hubHalt.getHubHalt().isHalted() && body?.override !== true) {
    const st = hubHalt.getHubHalt().status();
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'hub halted', reason: st.reason || null, at: st.at || null }));
    return;
  }
  // After a restore, agents wait for the owner's Resume (lib/backup/recovery): nothing pending in the backup reruns by itself.
  if (require('./backup/recovery').active(path.join(__dirname, '..')) && body?.override !== true) {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Paused after a restore: press Resume (Settings → Backups) to let agents work again.', recovery: true }));
    return;
  }
  // A person's message that asked to wait behind a consultation (queue_behind_consult): held in order, run when the agent is free.
  const ownerQueueing = !!(agent && ctx && ctx.person === true && body.queue_behind_consult === true);
  const ownerClient = ownerQueueing ? ownerClientId(body.client_id) : null;
  if (ownerQueueing && !compactionTurn && !(ctx && ctx.ownerReleased)) {
    // The page says who sent the message; a different account signed in since means it was not theirs to send.
    if (typeof body.expect_user === 'string' && body.expect_user !== ownerPerson(ctx)) {
      ownerSseOpen(res);
      ownerSse(res, { type: 'error', error: 'Signed in as someone else: this message was not sent.', status: 409 });
      try { res.end(); } catch {}
      return;
    }
  }
  // A message that was sent already (a retry of the same client_id): a person's or browser's receipt (an owner-queue start or a
  // hold), or a copy held during a restart still in the store (waiting or in flight; a program's too). Whether it asked to queue
  // behind a consultation or not. Nothing changes for a message without client_id or with a fresh one (no receipt, no copy).
  let sentBefore = false;
  if (agent && !compactionTurn && !(ctx && ctx.ownerReleased)) {
    try { sentBefore = sentAlready(agent, body, ctx); }
    catch (e) { answerHeldCheckFailed(res, ctx, e); return; }   // could not tell: a retryable 503 before any turn starts
  }
  if (sentBefore) {
    const cid = ownerClientId(body.client_id);
    if (ctx.person === true) {
      ownerSseOpen(res, NO_TURN_HEADERS);
      ownerSse(res, { type: 'already_sent', client_id: cid });
      try { res.end(); } catch {}
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json', ...NO_TURN_HEADERS });
      res.end(JSON.stringify({ already_sent: true, client_id: cid, noNewTurn: true }));
    }
    return;
  }
  if (ownerQueueing && !compactionTurn && !(ctx && ctx.ownerReleased)) {
    if (compressing(agent) || (isAgentActive(agent) ? (!!runningHubTurn(agent) || ownerWaitersFor(agent) > 0) : ownerWaitersFor(agent) > 0)) {
      return holdOwnerRequest(body, res, ctx, ownerClient);
    }
  }
  // A person's message is waiting for this agent: it goes first, so a hub-started turn (not the released owner message) is answered busy
  // and its producer retries (or queues) as it does for any busy agent.
  const hubStarted = !!(body && body.origin && typeof body.origin === 'object' && body.origin.kind && !personTyped(body.origin)) || !!(body && body.consulted_by);
  if (agent && hubStarted && !compactionTurn && !(ctx && ctx.ownerReleased) && ownerWaitersFor(agent) > 0) {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Agent is busy; use interject or wait for the current turn.' }));
    return;
  }
  if (agent && (compactionTurn ? turnActive(agent) : isAgentActive(agent))) {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Agent is busy; use interject or wait for the current turn.' }));
    return;
  }
  // Safety gate for an agent on a voice call (lib/voice/call): a hub-started turn that has no queue of its own to wait in
  // (memory-health, compaction, scheduler.js: origin kind "task") is refused like a busy agent, and its starter retries or
  // skips as it does when busy. Schedules, job notices, consultations and consult replies are held by their own producers
  // before they get here, and each of them already carries the person's decision.
  if (agent && voiceGateKind(body) && body.override !== true && !body.ephemeral) {
    const o = body.origin, kind = voiceGateKind(body);
    if (voiceCall.holds(agent, { id: `${kind}:${String(o.label || o.from || 'hub').slice(0, 60)}`, kind, label: String(o.label || (kind === 'task' ? 'a task from the hub' : o.from) || 'a task from the hub'), from: o.from || 'hub' })) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'on_voice_call', held: true }));
      return;
    }
  }
  // The receipt first: a message that cannot be recorded must not run (a repeat of it could not be told from a new one).
  if (ownerClient) {
    const claim = claimOwnerStart(agent, ownerPerson(ctx), ownerClient);
    if (claim === 'already_sent') {
      ownerSseOpen(res, NO_TURN_HEADERS);
      ownerSse(res, { type: 'already_sent', client_id: ownerClient });
      try { res.end(); } catch {}
      return;
    }
    if (claim !== 'recorded') {
      ownerSseOpen(res);
      ownerSse(res, { type: 'error', error: 'Your Maestro could not record this message, so it was not run. Try again in a moment.', status: 503, retry: true });
      try { res.end(); } catch {}
      return;
    }
  }
  // Another hub turn (a scheduled task, a job notice, a hand-off continuation) can start first after a restart: it takes the
  // person's restart-held messages with it (takeUndelivered), so it answers them, and its reply is shown in the main view. The
  // same hub mark as the delivery turn's (answersPerson, on a fresh copy of the hub-built origin: logged and live).
  // A consultation never gets it: its reply goes to the agent that asked, never to the person's main view.
  const consultTurn = !!body.consulted_by || !!(body.origin && typeof body.origin === 'object' && body.origin.kind === 'consultation');
  if (agent && hubStarted && !compactionTurn && !consultTurn && !body.ephemeral && body.origin && typeof body.origin === 'object' && body.origin.kind && body.origin.answersPerson !== true) {
    let heldPerson = false;
    try { heldPerson = sdkInterject.peekUndelivered(agent).some(i => i && i.heldFor === 'restart' && i.from && typeof i.from === 'object'); } catch { heldPerson = false; }
    if (heldPerson) body.origin = { ...body.origin, answersPerson: true };
  }
  if (agent) pendingChatRequests.add(agent);
  try {
    return await handleChatStreamReserved(body, res, ctx);
  } finally {
    pendingChatRequests.delete(agent);
    if (agent && ownerWaiters.has(agent)) pumpOwnerWaiters(agent);   // an owner message waiting for this agent goes before any queued consultation
    drainConsultQueue();   // this agent may now be free for consultations that were queued while it was busy
    // Items held during a memory tidying that no turn has taken yet (the delivery turn was refused, or only turns that take nothing ran):
    // the next free moment delivers them, after any person's waiting message.
    if (agent && heldAgents.has(agent)) scheduleHeldDelivery(agent);
  }
}

async function handleChatStreamReserved(body, res, ctx) {
  // A turn the net dispatcher started (ctx.net: in-process only, never from a request body) runs under its own rules from here
  // on: nothing below this line ever sees it (lib/net/rules, handleNetTurn).
  if (ctx && typeof ctx === 'object' && ctx.net !== undefined && ctx.net !== null) return handleNetTurn(body, res, ctx);
  // An agent shared by a linked install (lib/net/linked-agents): the turn runs on the other install, over the link (handleLinkedTurn).
  if (body && typeof body.agent === 'string' && linkedRecord(body.agent)) return handleLinkedTurn(body, res, ctx);
  const trustedUserId = ctx && typeof ctx === 'object' && ctx.userId != null && ctx.userId !== '' ? String(ctx.userId) : null;
  // Server-side capabilities from the route (never the body): the service token, and whether the install has accounts.
  const trustedService = !!(ctx && typeof ctx === 'object' && ctx.service === true);
  const trustedAccounts = ctx && typeof ctx === 'object' && typeof ctx.accounts === 'boolean' ? ctx.accounts : true;
  const trustedAdmin = !!(ctx && typeof ctx === 'object' && ctx.admin === true);
  // Build Team (server.js route only, from an admin's own browser session): the one hub-started origin that is also an owner turn.
  const trustedBuildTeam = trustedAdmin && ctx.buildTeam === true;   // a signed-in admin's own turn; members never send Ultra
  const trustedTeamSetup = trustedAdmin && ctx.teamSetup === true;   // Set up teams: the same trust as Build Team (server.js route, an admin's own browser session)
  // Optimize team: the same, from its own route (lib/team-review); an optimize_team origin is trusted only with this flag.
  const trustedOptimizeTeam = trustedAdmin && ctx.optimizeTeam === true;
  const { agent, images, image_files, ephemeral: ephemeralBody, confirm_tools, consultation_depth, exclude_tools, consulted_by, origin, turn_link, owner_turn, voice } = body;
  const tiger_team = body.tiger_team && ttOffered() ? body.tiger_team : undefined;   // Tiger Team is off: a chat request cannot start a team member's turn
  const turnEffortAsked = body.effort;   // a person's reasoning level for this one turn (Simple page); checked where the turn runs
  // a temporary worker's own level (spawn_workers `effort`): honoured only for a worker the hub registered, never from a person's body
  const workerEffortAsked = (typeof temporalWorkers.getVirtual === 'function' && temporalWorkers.getVirtual(body.agent) && temporalWorkers.getVirtual(body.agent).kind === 'worker') ? effortLib.workerLevel(body.worker_effort) : null;
  // A module's agent turn (lib/module-turns) is reachable only through the hub's own loopback call (service token) that carries the
  // turn's secret; any other caller naming such an agent is refused, whatever else the body says. It is always ephemeral: nothing of
  // it is written under any agent's name, and its pictures are the registry's own (never the body's, never saved to disk).
  const moduleV = (typeof temporalWorkers.isModuleTurn === 'function' && temporalWorkers.isModuleTurn(agent)) ? temporalWorkers.getVirtual(agent) : null;
  if (moduleV && !(trustedService && typeof body.module_token === 'string' && body.module_token === moduleV.token)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'This agent is not available.' }));
    return;
  }
  if (moduleV && (images !== undefined || image_files !== undefined)) {   // its pictures come from the registry only
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'This agent takes no pictures in the request.' }));
    return;
  }
  const ephemeral = !!ephemeralBody || !!moduleV;
  // A pasted screenshot with no words is a valid message: the picture is the message.
  const hasAttachment = (Array.isArray(images) && images.length > 0) || (Array.isArray(image_files) && image_files.length > 0);
  const message = typeof body.message === 'string' && body.message.trim() ? body.message : (hasAttachment ? '(see the attached image)' : '');

  if (!agent || !message) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: !agent ? 'Missing agent' : 'Type a message or attach an image' }));
    return;
  }

  // An agent that does not exist is an error. It used to run on a default model under that name, which hid
  // a lost agent record (the agent seemed to answer, on a model nobody chose).
  if (!testStreamer && !temporalWorkers.isVirtual(agent) && !(await getAgents()).some(a => a.name === agent) && !(await getAgents(true)).some(a => a.name === agent)) {
    console.warn(`[chat] refused: no agent named "${String(agent).slice(0, 60)}"`);
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `No agent named "${String(agent).slice(0, 60)}". It may have been deleted or renamed.` }));
    return;
  }

  // A resumed hand-off asks for the model it was bound to (ctx.expectModel: set only in process by startHubTurn, never from a body).
  // The agent record is read ONCE here; the same snapshot gives the model this turn runs on (expectedAgentModel, used below), so a
  // model change between the hand-off's check and this turn cannot slip through. Nothing has been logged or registered yet.
  let expectedAgentModel = null;
  // a resumed question (consultViaHubNow's turn link, a hub-made id the hub itself created) asks the same way: its link's model becomes ctx.expectModel
  if (!(ctx && typeof ctx === 'object' && ctx.expectModel) && turn_link) {
    const l = pendingTurnLinks.get(String(turn_link));
    if (l && typeof l.expectModel === 'string' && l.expectModel) ctx = { ...(ctx && typeof ctx === 'object' ? ctx : {}), expectModel: l.expectModel };
  }
  if (ctx && typeof ctx === 'object' && typeof ctx.expectModel === 'string' && ctx.expectModel) {
    const snap = (await getAgents()).find(a => a && a.name === agent) || null;
    if (!require('./hand-offs').dispatchModelOk(ctx.expectModel, snap && typeof snap.model === 'string' ? snap.model : null)) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'the agent model changed' }));
      return;
    }
    expectedAgentModel = snap.model;
  }

  // Stop all agents may have arrived while the checks above were awaited: look once more, here, with no await between this check
  // and the turn being registered below (turnRegistry / ephemeralTurns), so no turn slips in after the stop.
  { const restarting = require('./restart').restartGate.refusal(); if (restarting) { if (holdDuringRestart(body, res, ctx)) return; res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(restarting)); return; } }
  if (hubHalt.getHubHalt().isHalted() && body?.override !== true) {
    const st = hubHalt.getHubHalt().status();
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'hub halted', reason: st.reason || null, at: st.at || null }));
    return;
  }

  { const vNet = temporalWorkers.getVirtual(agent); const said = vNet && vNet.net ? '(a request from a link)' : `"${message.slice(0, 80)}"`;   // a link's words never go to the service log
    console.log(`[chat] ${agent}: ${said}${images?.length ? ` (${images.length} images)` : ''}${exclude_tools?.length ? ` (excluding: ${exclude_tools.join(',')})` : ''}`); }

  // Save uploaded images to disk and get file paths
  const imagePaths = [];
  const uploadedPaths = [];   // only what this request saved under data/uploads (shown with the turn); not image_files
  if (images && images.length > 0) {
    for (const imgData of images) {
      const p = saveUploadedImage(imgData);
      if (p) { imagePaths.push(p); uploadedPaths.push(p); }
    }
  }
  // Files named by a consulting agent (consult_agent images): already on disk, re-validated here, never data URLs.
  if (image_files !== undefined && image_files !== null) {
    const r = consultImages.resolveImages(image_files, { allowData: false, label: 'image_files' });
    if (r.error) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: r.error }));
      return;
    }
    for (const p of r.paths) if (!imagePaths.includes(p)) imagePaths.push(p);
  }

  // A module turn's pictures are its own data URLs, held in memory for the turn; the model gets them as image content.
  if (moduleV) imagePaths.push(...moduleV.moduleTurn.images);
  // Prepend image refs to message so it's visible in conversation context
  let finalMessage = message;
  if (imagePaths.length > 0 && !moduleV) {
    const refs = imagePaths.map(p => `[Image: ${p}]`).join('\n');
    finalMessage = `${refs}\n\n${message}`;
  }

  // Replies to consultations this agent queued earlier are delivered on its next OWNER turn,
  // labelled as replies from agents (information), never as the owner's words.
  let mailboxProject = null;   // the project of the queued requests whose replies came into this turn (a consultation-reply turn takes it)
  let mailboxDelivered = false;   // queued consultation replies came into this turn: text from other agents (settings tool: tainted)
  let mailboxMember = false;   // a reply to a request a member's turn queued: whatever turn reads it continues the member's work
  if (!ephemeral && !consultation_depth && !tiger_team) {
    // A compression turn takes nothing: the replies wait for the agent's next real turn (deliverMailboxes runs at the run's end).
    const replies = ctx && ctx.compactionTurn === true ? [] : consultQueue.getConsultQueue().takeMailbox(agent);
    mailboxMember = replies.some(r => r && r.member === true);
    mailboxProject = mailboxProjectOf(replies);
    if (origin?.kind === 'consult_reply' && !replies.length) {
      // Delivery turn that lost a race (the owner's own turn already took the mailbox): nothing to
      // deliver, so end without running the model and without logging anything.
      console.log(`[consult-queue] delivery turn for ${agent}: mailbox already empty, skipped`);
      if (typeof res.writeHead === 'function') res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      try { res.write('data: [DONE]\n\n'); } catch {}
      try { res.end(); } catch {}
      return;
    }
    if (replies.length) {
      mailboxDelivered = true;
      finalMessage = consultQueue.formatMailbox(replies) + finalMessage;
      for (const r of replies) appendConversationLog(agent, 'user', `[Queued consultation reply from agent "${r.to}" (${r.status})]: ${r.result}`, false, { by: 'program' });   // the hub's own line, no origin: by 'program' keeps Simple from showing it as the person's
      console.log(`[consult-queue] delivered ${replies.length} queued repl${replies.length === 1 ? 'y' : 'ies'} to ${agent}`);
    }
  }

  // Log user message
  const turnId = ephemeral ? null : `${agent}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  announceTurnId(res, turnId, ctx);   // the page learns which turn its message started, before any reply text
  // A person's own typed message (the turn's origin is the default { kind: 'user' }: no caller origin, not a consultation, sent by
  // a person at a page; never a program's token, the hub service or an in-process hub caller): its line says so with by: 'person',
  // the hub's mark (from ctx, never the body), so Simple mode never hides it. No origin is written (pages draw a notice for one).
  const personLine = !(origin && typeof origin === 'object' && origin.kind) && !consulted_by && !tiger_team && !!ctx && typeof ctx === 'object'
    && ctx.service !== true && ctx.token !== true && (ctx.person === true || ctx.browser === true);
  // Who started this turn (MyMaestroNet package A), worked out once from the trusted context, never the body: kept on the turn-registry
  // entry (turn.starter, read by the ledger helper), in the turn's events and its transcript line. A net turn's kind is set below from turnTrack.net.
  let starter = starterOf({ ctx, personLine, origin, consulted_by, trustedService, trustedUserId, trustedAccounts });
  if (!ephemeral) {
    // Load the on-disk history into memory BEFORE this prompt is written to it. The loader treats a
    // trailing user line as a reply the last restart killed and appends a "do not re-answer" placeholder;
    // on an agent's first gateway turn after a restart that would hit this very prompt (and the model
    // would then see the prompt twice). A cached conversation makes this a no-op.
    getConversation(agent);
    // Hub-started turns keep their origin so a reloaded chat can still show who started them and when.
    const logOrigin = (origin && typeof origin === 'object' && origin.kind) ? { origin: logOriginOf(origin) } : undefined;
    // The line keeps the saved pictures' paths, so a reload draws them again.
    // A hub-started prompt also keeps its turn id: the chat's run line names the run by it (view=run&turn=).
    const logMeta = { ...(tiger_team ? { tiger_team: true } : {}), ...logOrigin, ...(logOrigin ? { turn_id: turnId } : {}), ...(personLine ? { by: 'person', user: lineUserOf(trustedAccounts, trustedUserId) } : !logOrigin ? { by: 'program' } : {}), ...(imagePaths.length ? { images: imagePaths.slice() } : {}), ...(ownerSentTs(ctx) ? { sentAt: ownerSentTs(ctx) } : {}) };   // user: who typed it, from the route's ctx (never the body). Convention: 'owner' = the install owner, with or without accounts (no accounts, or the account that auth.isOwner names); a member keeps their account id (lineUserOf); only person lines carry it. a waiting message keeps the time it was sent as sentAt (ts stays the save time: the log pages by ts)
    appendConversationLog(agent, 'user', message, false, Object.keys(logMeta).length ? logMeta : undefined);
  }

  // Every non-ephemeral turn is broadcast on /api/events and tracked in turnRegistry (live status, Stop).
  // The turn's origin is the hub's own (consultation, job, schedule...) or, with none, the owner at a browser.
  // A person's message sent with queue_behind_consult names its client_id (origin.queued), whether it waited or ran at once: the page
  // that sent it recognises the turn as its own when turn_start arrives before its stream does, and draws it once.
  const releasedClient = ctx && typeof ctx === 'object' && ctx.person === true && body.queue_behind_consult === true ? ownerClientId(body.client_id) : null;
  const turnOrigin = (origin && typeof origin === 'object' && origin.kind) ? origin
    : consulted_by ? { kind: 'consultation', from: consulted_by } : { kind: 'user' };
  if (releasedClient && turnOrigin !== origin && turnOrigin.kind === 'user') turnOrigin.queued = releasedClient;   // the hub's own object, never a caller's
  // Face view: whether this turn asks for (and strips) a leading mood word. Re-checked here; the client's value is never passed on.
  const faceMood = faceMoodFor(body, { agent, turnOrigin, ephemeral: !!ephemeral, tigerTeam: !!tiger_team, consultedBy: consulted_by, userId: trustedUserId, service: trustedService, accounts: trustedAccounts });
  // Every server-verified live voice call (face view, Orb or None) strips a recognised leading mood tag, even an unsolicited one.
  const moodStrip = faceMood || voiceStripFor(body, { agent, turnOrigin, ephemeral: !!ephemeral, tigerTeam: !!tiger_team, consultedBy: consulted_by, userId: trustedUserId, service: trustedService, accounts: trustedAccounts });
  // The person speaking, for the read-in-full reminder preference: the signed-in account id, or 'owner' on an install with no accounts.
  // Taken from the same trusted identity as moodStrip, never the body; only worked out on a live voice call.
  const voicePersonKey = moodStrip ? ((trustedUserId != null && trustedUserId !== '') ? String(trustedUserId).slice(0, 64) : 'owner') : '';
  let interruptReminder = true;
  if (moodStrip) { try { interruptReminder = voicePersonPrefs.getVoicePersonPrefs().interruptReminder(voicePersonKey) !== false; } catch { interruptReminder = true; } }
  const abortController = new AbortController();
  let turnTrack = null;
  let tap = null;
  let transcriptTap = null;
  if (ephemeral) {
    // named the way spawn_workers names it (its label and model), so Stop all agents can list it
    try { const v = temporalWorkers.getVirtual(agent); abortController.label = v && v.label ? `${v.label}${v.model ? ` (${v.model})` : ''}` : String(agent); } catch { abortController.label = String(agent); }
    ephemeralTurns.add(abortController);
  }
  if (!ephemeral) {
    const startedAt = new Date().toISOString();
    // personKey: the signed-in account that typed this turn ('owner' on an install with no accounts), from the trusted identity
    // only (deep_research's per-person choice); hub-started turns have none (researchPersonOf finds the agent's person).
    // No accounts (open, or the older single password whose user id is 'legacy'): always 'owner', the same key
    // /api/research-pref and /api/ask_response use there (review r2).
    const personKey = (turnOrigin.kind === 'user' || (turnOrigin.kind === 'build_team' && trustedBuildTeam) || (turnOrigin.kind === 'team_setup' && trustedTeamSetup)) ? (trustedAccounts === false ? 'owner' : (trustedUserId ? String(trustedUserId).slice(0, 64) : null)) : null;
    // tainted (lib/settings-tool): the person's message holds pasted text, or queued replies of other agents came with it. Tools that run
    // later in the turn mark it too (noteToolForSettings), and so does an interjection from a token (handleInterjection).
    turnTrack = { turnId, origin: turnOrigin, startedAt, detached: false, abortController, tigerTeam: !!tiger_team, personKey, viaToken: !!(ctx && typeof ctx === 'object' && ctx.token === true), tainted: settingsToolLib.pastedIn(message) || mailboxDelivered || imagePaths.length > 0, typed: settingsToolLib.typedText(message), voice: !!voice || !!moodStrip, buildTeamTrusted: turnOrigin.kind === 'build_team' && trustedBuildTeam === true,
      // Set up teams: trusted like Build Team; setupState.approveAll is the person's "Approve all remaining teams", for this turn only
      teamSetupTrusted: turnOrigin.kind === 'team_setup' && trustedTeamSetup === true, setupState: { approveAll: false } };
    // A net turn never reaches this line (handleNetTurn takes it and sets its own starter, R20); a starter already set is never overwritten.
    if (!turnTrack.starter) turnTrack.starter = starter;
    // Optimize team: the admin who pressed it holds the card, and only the trusted context marks the turn.
    if (turnOrigin.kind === 'optimize_team' && trustedOptimizeTeam) {
      turnTrack.personKey = trustedAccounts === false ? 'owner' : (trustedUserId ? String(trustedUserId).slice(0, 64) : null);
      turnTrack.optimizeTeamTrusted = true;
    }
    // the project this turn serves (lib/projects lineage): a hub-started turn takes its trigger's; a typed turn has none until it starts work
    turnTrack.project = projectAtTurnStart(turnOrigin, { mailboxProject });
    // the person answered: a project this agent leads that waited for that person (the lead's own "waiting_you") goes back to
    // being worked on, so the Tasks view says Working, not Waiting for you (the lead may set it again)
    if (turnTrack.personKey && (!turnOrigin || !turnOrigin.kind || turnOrigin.kind === 'user')) clearWaitingFor(agent, turnTrack.personKey);
    turnRegistry.set(agent, turnTrack);
    try { require('./tasks-view').poke('turn'); } catch {}   // the Tasks view: a consultation or a person's turn started
    // the live turn carries the hub's own by mark of an origin-less user turn (person / program), so Simple mode folds a program's turn live as a reload does
    const liveBy = turnOrigin.kind === 'user' && !(origin && typeof origin === 'object' && origin.kind) ? (personLine ? 'person' : 'program') : null;
    if (!tiger_team) tap = hubEvents.events.tapTurn(res, { agent, origin: turnOrigin, message, turnId, startedAt, images: uploadedPaths, by: liveBy, starter });
    // Transcript archive: the user message now, the reply and every tool call/result as they stream.
    if (!tiger_team) {
      try {
        const originKind = turnOrigin && turnOrigin.kind ? String(turnOrigin.kind) : 'user';
        const ownerId = await ownerOfAgent(agent).catch(() => null);
        // the row's meta keeps the hub's marks: by ('person' for a person's typed message, 'program' for any other 'user' row, so an
        // older row without it can be told apart) and answersPerson (the turn answers a person's restart-held messages)
        const rowMeta = { ...(originKind === 'user' ? { by: personLine ? 'person' : 'program' } : {}), ...(turnOrigin && turnOrigin.answersPerson === true ? { answersPerson: true } : {}), starter };
        transcript.record({ agent, kind: 'user', text: message, turnId, origin: originKind, owner: ownerId, ...(Object.keys(rowMeta).length ? { meta: rowMeta } : {}) });
        transcriptTap = transcript.tap(res, { agent, turnId, origin: originKind, owner: ownerId });
      } catch (e) { try { console.error(`[transcript] ${agent}: tap failed: ${e.message}`); } catch {} }
      // A report or job notice the person asked for: wakeAgent (in this process) hands its decision in ctx.ownerReport, never in
      // the request or its origin. Marked exactly as for_owner with requested: true would, so the reply shows open and the push
      // goes as 'requested', to the person who asked only. A later for_owner call in this turn is harmless (the mark is replaced,
      // the transcript row and the push both go by turn id).
      const orp = ctx && typeof ctx === 'object' ? ctx.ownerReport : null;
      if (orp && typeof orp === 'object' && typeof orp.why === 'string' && orp.why) {
        try { if (require('./behaviour-changes').isOn('lead-follow-through')) handleForOwner(agent, { reason: orp.why, requested: true }, turnId, true, typeof orp.personKey === 'string' && orp.personKey ? orp.personKey : null); } catch (e) { console.warn(`[for-owner] ${agent}: not marked: ${e && e.message}`); }
      }
    }
  }
  // Started by another turn (a consultation or a worker; the link is the hub's own, see turnLinks): Stop on the caller
  // reaches this turn, and so does Stop on its worker card. A caller stopped while this was on its way stops it at once.
  const link = turn_link ? pendingTurnLinks.get(String(turn_link)) : null;
  if (link) {
    pendingTurnLinks.delete(String(turn_link));
    turnLinks.set(abortController, { agent, workerId: link.workerId, parentAgent: link.parentAgent, parentTurnId: link.parentTurnId, turnId: turnTrack ? turnTrack.turnId : null });
    // a consultation takes the project of the caller's turn at the time of the call (createTurnLink)
    if (turnTrack && !turnTrack.project && turnOrigin.kind === 'consultation' && typeof link.project === 'string' && link.project) turnTrack.project = link.project;
    const caller = link.parentAgent ? turnRegistry.get(link.parentAgent) : null;
    const callerGone = !link.queued && link.parentTurnId && (!caller || caller.turnId !== link.parentTurnId || caller.abortController.signal.aborted);
    if (link.stopped || callerGone || (link.workerId && stoppedWorkers.has(link.workerId))) abortController.abort();
  }
  // The owner's own message (owner_turn is set only by server.js, from a signed-in admin's browser session).
  const ownerTurn = owner_turn === true && !ephemeral && !tiger_team && !consulted_by && (!(origin && typeof origin === 'object' && origin.kind) || (origin.kind === 'build_team' && trustedBuildTeam) || (origin.kind === 'team_setup' && trustedTeamSetup))
    || (owner_turn === true && !ephemeral && !tiger_team && !consulted_by && !!(origin && typeof origin === 'object' && origin.kind === 'optimize_team' && trustedOptimizeTeam));   // Optimize team: the same trust
  // A member's own typed message (server.js member_turn): the same conditions as owner_turn, for a signed-in member with accounts on.
  const memberTyped = body.member_turn === true && !ownerTurn && !ephemeral && !tiger_team && !consulted_by && !(origin && typeof origin === 'object' && origin.kind) && !trustedService && trustedAccounts !== false && !!trustedUserId && !trustedAdmin;
  // An install without accounts has one person (the owner) and no admin session: its browser turn counts for report_to_owner only.
  // The route says it came from a browser (ctx.browser: no API token, not the hub service) and that accounts are off (ctx.accounts === false).
  const accountlessOwnerTyped = ctx && typeof ctx === 'object' && ctx.browser === true && ctx.accounts === false && !trustedService && !ownerTurn && !memberTyped
    && !ephemeral && !tiger_team && !consulted_by && !(origin && typeof origin === 'object' && origin.kind) && !(Number(consultation_depth) > 0) && !handOffOfTurn(agent);
  let turnError = null;
  let memberMarked = false;
  let handOffMarked = null;
  // The stream function puts its carried-items settler here (carriedSettler): a turn that threw before its own end settles it
  // below as not received (put back, delivery scheduled), so nothing it took is stranded in flight until the next start.
  const carriedBox = { settler: null };
  try {
  if (ownerTurn) ownerTurnAgents.add(agent);
  if (memberTyped) memberTypedAgents.add(agent);
  if (accountlessOwnerTyped) accountlessOwnerTypedAgents.add(agent);

  // The turn runs until it completes or POST /api/chat/stop aborts it (no server-side timeout).
  // A browser disconnect only DETACHES it: the turn keeps running and logging; its output goes to /api/events and push.
  if (typeof res.on === 'function') {
    res.on('close', () => {
      if (res.writableEnded || !turnTrack || turnRegistry.get(agent) !== turnTrack) return;
      turnTrack.detached = true;
      console.log(`[chat] ${agent}: client disconnected - turn continues detached`);
    });
  }

  if (testStreamer) { await testStreamer({ agent, res, signal: abortController.signal, message, imagePaths, finalMessage, starter, turnOrigin, ownerTurn, admin: trustedAdmin, compactionTurn: !!(ctx && ctx.compactionTurn === true) }); return; }

  // Route to SDK or gateway based on agent's model
  const agentModel = expectedAgentModel || await getAgentModel(agent);   // with an expected model: the snapshot the check above used

  // Tiger Team calls go through gateway for tool coordination.
  // Regular consultations can stay in SDK if the target is an SDK model — the MCP
  // bridge now provides consult_agent, list_agents, and memory tools to SDK agents.
  const forceGateway = !!tiger_team;

  if (moduleV && codexCli.isCodexCliModel(agentModel)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unsupported_route' }));
    return;
  }
  // Who may use the speed/price tier (lib/tier): the same rule as Codex Ultra. A member's turn, and a hub turn set off by a
  // member's agent, run on Standard; Simple turns keep the agent's tier. Worked out once for the Codex and gateway paths.
  const memberTurn = !!(trustedUserId && !trustedAdmin);
  // origin.member: set only by the hub (origin is a hub-only field), on a turn something a member's turn started.
  const memberOrigin = !!(turnOrigin && turnOrigin.member === true) || mailboxMember || originFromMemberAgent([turnOrigin && turnOrigin.from, turnOrigin && turnOrigin.by, turnOrigin && turnOrigin.agent, consulted_by, turnOrigin && turnOrigin.kind !== 'user' ? agent : null], await Promise.resolve().then(() => getAgents()).catch(() => []), (id) => hubAuthMod.getAuth().getUser(id));
  const turnTier = (memberTurn || memberOrigin) ? 'standard' : await agentTier(agent);
  if (memberTurn || memberOrigin) { memberTurnAgents.set(agent, (memberTurnAgents.get(agent) || 0) + 1); memberMarked = true; }
  if (turnOrigin && typeof turnOrigin.handOff === 'string' && /^ho-[0-9a-f]{8}$/.test(turnOrigin.handOff)) { handOffTurnAgents.set(agent, turnOrigin.handOff); handOffMarked = turnOrigin.handOff; }
  if (codexCli.isCodexCliModel(agentModel)) {
    // The gateway cannot call a subscription model, so Tiger Team turns run through Codex too (without TT coordination tools).
    if (forceGateway) console.log(`[chat] ${agent}: codex-cli model cannot use gateway Tiger Team tools; running through Codex`);
    console.log(`[chat] ${agent}: routing to Codex CLI (${agentModel})${imagePaths.length ? ` (${imagePaths.length} images)` : ''}`);
    await streamViaCodex(agent, finalMessage, imagePaths, res, {
      origin: turnOrigin,
      voice: !!voice,
      faceMood,
      moodStrip,
      voicePersonKey,
      interruptReminder,
      compactionTurn: !!(ctx && ctx.compactionTurn === true),
      ephemeral: !!ephemeral,
      signal: abortController.signal,
      consultationDepth: consultation_depth || 0,
      consultedBy: consulted_by || null,
      excludeTools: exclude_tools || [],
      effort: turnEffortAsked,
      workerEffort: workerEffortAsked,
      memberTurn,
      simpleTurn: body.simple === true,   // sent by the Simple pages on every turn
      // A hub-started turn (not a person at a browser) also counts the agent it runs: a member's agent woken by its own job never runs Ultra.
      memberOrigin,
      tier: turnTier,   // lib/tier: Standard for a member's turn or a member's agent's job
      carriedBox,
    });
  } else if (isClaudeSdkModel(agentModel) && !forceGateway) {
    // Auto-model for SDK agents
    let sdkModelOverride = null;
    const autoModelOn = await isAutoModel(agent);
    if (!autoModelOn && !moduleV) {
      // Classifier shadow mode: a logged, tallied, never-applied verdict for agents not on Auto model; not awaited.
      try {
        if (require('./classifier').getClassifier().shadowAll()) {
          const { selectModelAndTools } = require('./auto-model');
          getAgents().then(list => selectModelAndTools(message, { hasImages: imagePaths.length > 0, sdk: true, agent: list.find(a => a.name === agent) || { name: agent, model: agentModel } }))
            .catch(e => console.log('[auto-model] shadow verdict failed:', e.message));
        }
      } catch {}
    }
    let autoPicked = null;   // the classifier's verdict for this turn, shown at the top of the reply (streamViaSdk)
    if (autoModelOn) {
      try {
        const { selectModelAndTools } = require('./auto-model');
        const picked = await selectModelAndTools(message, {
          hasImages: imagePaths.length > 0,
          signal: abortController.signal,
          sdk: true,
          agent: (await getAgents()).find(a => a.name === agent) || { name: agent, model: agentModel },
        });
        if (picked && picked.category) autoPicked = picked;
        if (picked?.model) {
          console.log(`[auto-model] ${agent}: "${picked.category}" → ${picked.model} (SDK)`);
          sdkModelOverride = picked.model;
        }
      } catch (e) {
        console.error('[auto-model] SDK selection error, using default:', e.message);
      }
    }
    // Plan limits: a family at its weekly limit runs this turn on the owner's substitute (lib/plan-usage). Per turn only:
    // the agent's configured model stays, and the next turn after the window resets is back on it.
    let planFallback = null; let planWarning = null;
    // The plan used up and the owner turned on the API-key fallback (planFallback.viaKey, with the account check): this turn
    // asks to run on the same model through the same client on the saved Anthropic key, any agent (client tools on or off):
    // the client gets only a per-turn token for the loopback key proxy (lib/key-proxy). The monthly spending cap applies as to any paid call.
    const viaKeyDecidedRaw = viaKeyFor(sdkModelOverride || agentModel, agent);
    const keyLimitHit = viaKeyDecidedRaw && viaKeyDecidedRaw.limitReached === true ? { resetsAt: viaKeyDecidedRaw.resetsAt || null } : null;   // display only: the monthly limit stopped the key; this is NOT a key turn
    const viaKeyDecided = keyLimitHit ? null : viaKeyDecidedRaw;
    const planProbe = !!(viaKeyDecided && viaKeyDecided.probe);   // the one plan try per window: the original model, on the plan
    const viaKeyAsk = planProbe ? null : viaKeyDecided;
    const viaKeyEligible = !!viaKeyAsk;   // every agent may run on the key now: the client never holds it (lib/key-proxy)
    if (!planProbe && (!viaKeyAsk || !viaKeyEligible)) try {
      const agentRec = (await getAgents()).find(a => a.name === agent) || {};
      planFallback = planUsage.getPlanUsage().fallbackFor(sdkModelOverride || agentModel, agentRec);
      if (planFallback) {
        sdkModelOverride = planFallback.model;
        const first = planUsage.getPlanUsage().announce(agent, planFallback);
        console.warn(`[plan-usage] ${agent}: ${planFallback.from} -> ${planFallback.model} for this turn (${planFallback.reason}${planFallback.resetsAt ? `, resets ${planFallback.resetsAt}` : ''})${first ? '' : ' [again]'}`);
      } else if (!ephemeral && !(Number(consultation_depth) > 0) && !String(agent).startsWith('tw-')) {
        // A weekly window past a warning level: one line in this agent's reply, once per level (the owner picks models).
        planWarning = planUsage.getPlanUsage().warningFor(sdkModelOverride || agentModel, agent);
      }
    } catch (e) { console.error('[plan-usage] fallback check failed:', e.message); }
    console.log(`[chat] ${agent}: routing to Claude SDK (${sdkModelOverride || agentModel})${imagePaths.length ? ` (${imagePaths.length} images)` : ''}`);
    await streamViaSdkReply(agent, finalMessage, imagePaths, res, {
      origin: turnOrigin,
      voice: !!voice,
      faceMood,
      moodStrip,
      voicePersonKey,
      interruptReminder,
      compactionTurn: !!(ctx && ctx.compactionTurn === true),
      ephemeral: !!ephemeral,
      signal: abortController.signal,
      modelOverride: sdkModelOverride,
      planFallback,
      planWarning,
      viaKey: viaKeyAsk && (viaKeyEligible || !planFallback) ? { ...viaKeyAsk, ineligible: !viaKeyEligible } : null,
      keyLimitHit,
      autoPicked,
      consultationDepth: consultation_depth || 0,
      consultedBy: consulted_by || null,
      excludeTools: exclude_tools || [],
      effort: turnEffortAsked,
      workerEffort: workerEffortAsked,
      carriedBox,
    });
  } else {
    if (forceGateway && isClaudeSdkModel(agentModel)) {
      console.log(`[chat] ${agent}: SDK model forced to gateway for tiger_team/consultation support`);
    }
    await streamViaGateway(agent, finalMessage, imagePaths, res, {
      origin: turnOrigin,
      voice: !!voice,
      faceMood,
      moodStrip,
      voicePersonKey,
      interruptReminder,
      compactionTurn: !!(ctx && ctx.compactionTurn === true),
      ephemeral: !!ephemeral,
      signal: abortController.signal,
      confirmTools: !!confirm_tools,
      consultationDepth: consultation_depth || 0,
      excludeTools: exclude_tools || [],
      effort: turnEffortAsked,
      tier: turnTier,   // lib/tier, already Standard for a member's turn or a member's agent's job
      workerEffort: workerEffortAsked,
      tigerTeam: !!tiger_team,
      consultedBy: consulted_by || null,
      carriedBox,
    });
  }
  } catch (e) { turnError = e; throw e; }
  finally {
    const stopped = abortController.signal.aborted;
    ephemeralTurns.delete(abortController);
    turnLinks.delete(abortController);
    if (memberTyped) memberTypedAgents.delete(agent);
    if (accountlessOwnerTyped) accountlessOwnerTypedAgents.delete(agent);
    if (ownerTurn) ownerTurnAgents.delete(agent);
    if (memberMarked) { const n = (memberTurnAgents.get(agent) || 1) - 1; if (n > 0) memberTurnAgents.set(agent, n); else memberTurnAgents.delete(agent); }
    if (ownerTurn) { try { getTeamPlanSvc().drop(agent); } catch { /* the approved plan of a turn is dropped with it */ } }
    // Settled already at the stream's own end (a no-op then); otherwise the turn threw before the model got its prompt.
    if (carriedBox.settler && !carriedBox.settler.settled) { try { await carriedBox.settler.settle(carriedBox.settler.received === true); } catch (e) { console.error(`[interject] ${agent}: settling carried interjections failed: ${e && e.message}`); } }
    if (turnOrigin && turnOrigin.kind === 'build_team' && trustedBuildTeam && typeof turnOrigin.for === 'string') buildTeamRuns.delete(turnOrigin.for);
    if (turnOrigin && turnOrigin.kind === 'team_setup' && trustedTeamSetup) teamSetupRuns.delete('run');
    if (turnOrigin && turnOrigin.kind === 'optimize_team' && trustedOptimizeTeam && typeof turnOrigin.for === 'string') optimizeTeamRuns.delete(turnOrigin.for);
    if (handOffMarked && handOffTurnAgents.get(agent) === handOffMarked) handOffTurnAgents.delete(agent);
    // A net turn's follow-ups that were not delivered are discarded with it (never stashed, never carried into the next turn).
    if (turnTrack && turnTrack.net && turnId) discardNetItems(agent, turnId);
    if (turnTrack && turnRegistry.get(agent) === turnTrack) { turnRegistry.delete(agent); try { require('./tasks-view').poke('turn'); } catch {} }
    // An in-process sink (wakeAgent's) can ask how the turn ended: a stopped or errored turn is not a normal end (a real http
    // response has no hubTurnEnded). wakeAgent's reply callback then gets ok false, so a stopped report turn starts no reminder.
    if (res && typeof res.hubTurnEnded === 'function') { try { res.hubTurnEnded(!turnError && !stopped); } catch { /* best effort */ } }
    if (tap) { try { tap.finish(!turnError && !stopped, turnError ? turnError.message : stopped ? 'stopped' : null); } catch (e) { console.error(`[chat] ${agent}: turn_end publish failed: ${e.message}`); } }
    if (transcriptTap) { try { transcriptTap.finish(!turnError && !stopped, turnError ? turnError.message : stopped ? 'stopped' : null); } catch (e) { try { console.error(`[transcript] ${agent}: finish failed: ${e.message}`); } catch {} } }
  }
}

async function handleChat(body, res, ctx) {
  // Non-streaming: collect SSE chunks and return JSON.
  // A non-2xx from the stream handler (409 agent busy, 4xx validation) is passed
  // through as-is: callers must never mistake a refused turn for an empty reply.
  const chunks = [];
  let status = 200;
  let rawEnd = '';
  const fakeRes = {
    writableEnded: false,
    destroyed: false,
    writeHead(code) { if (typeof code === 'number') status = code; },
    write(data) { if (typeof data === 'string' && data.startsWith('data: ')) { const json = data.slice(6).trim(); if (json !== '[DONE]') { try { const parsed = JSON.parse(json); const content = parsed.choices?.[0]?.delta?.content; if (content) chunks.push(content); } catch {} } } },
    end(data) { this.writableEnded = true; if (typeof data === 'string') rawEnd = data; },
  };
  await handleChatStream(body, fakeRes, ctx);
  // 202: held during an update restart ({ held, id, words }): passed through as-is, never turned into an empty reply.
  if (status === 202) {
    let held = null;
    try { held = JSON.parse(rawEnd); } catch { held = null; }
    res.writeHead(202, { 'Content-Type': 'application/json', ...NO_TURN_HEADERS });
    res.end(JSON.stringify({ ...(held && typeof held === 'object' ? held : { held: true }), noNewTurn: true }));
    return;
  }
  if (status < 200 || status >= 300) {
    let upstream = null;
    try { upstream = JSON.parse(rawEnd); } catch { upstream = rawEnd ? { error: rawEnd } : null; }
    const payload = status === 409 && !(upstream && upstream.wrong_user === true)   // a different account signed in: its own words, not "busy"
      ? { error: 'agent busy', detail: upstream?.error || null, agent: body?.agent || null }
      : (upstream && typeof upstream === 'object' ? upstream : { error: `hub refused the turn (${status})` });
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
    return;
  }
  // A retry of a message that was sent already ({ already_sent, client_id } from handleChatStream): passed through, not an empty reply.
  if (rawEnd && chunks.length === 0) {
    let sent = null;
    try { sent = JSON.parse(rawEnd); } catch { sent = null; }
    if (sent && typeof sent === 'object' && sent.already_sent === true) {
      res.writeHead(200, { 'Content-Type': 'application/json', ...NO_TURN_HEADERS });
      res.end(JSON.stringify({ already_sent: true, client_id: typeof sent.client_id === 'string' ? sent.client_id : null, noNewTurn: true }));
      return;
    }
  }
  const text = chunks.join('');
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ response: text }));
}

function askAnswerText(answers) {
  const v = (answers && typeof answers === 'object' && !Array.isArray(answers)) ? Object.values(answers)[0] : answers;
  if (Array.isArray(v)) return v.map(String).join(', ').trim();
  return v == null ? '' : String(v).trim();
}

// The ask_user tool: one question on the user's live stream, wait for POST /api/ask_response.
/**
 * The drop-down for ask_user's choose_model: every model this hub can run an agent on (the same list as the pickers),
 * as { id, label, group }, grouped by maker and how it is paid ("Anthropic · Subscription", "OpenAI · API $", "Local"),
 * with the ones that failed lately marked. Empty when the list can't be read; the buttons and typing still work.
 */
async function modelChoices() {
  try {
    const billing = require('./billing');
    let health = {}; try { health = require('./model-health').getModelHealth().view() || {}; } catch {}
    const ids = await require('./agents').availableModelsNow();
    const routeRank = { Subscription: 0, API: 1, Local: 2 };
    return [...new Set(ids)].map(id => {
      const b = billing.billingOf(id);
      const failing = health[id] && health[id].state === 'fail';
      const group = b.kind === 'local' ? 'Local (free)' : b.kind === 'unknown' ? b.vendor : `${b.vendor} · ${b.kind === 'api' ? 'API $' : b.route}`;
      return { id, label: b.display + (failing ? ' · failing lately' : ''), group, rank: [billing.vendorRank(b.vendor), routeRank[b.route] ?? 3, b.name] };
    }).sort((x, y) => x.rank[0] - y.rank[0] || x.rank[1] - y.rank[1] || x.rank[2].localeCompare(y.rank[2])).map(({ rank, ...m }) => m);
  } catch { return []; }
}

/** The agent's own ask_user input: the hub-only card fields (checklist, adminOnly, forUser) are never taken from it. */
function agentAskArgs(args) {
  const a = args && typeof args === 'object' ? { ...args } : {};
  delete a.checklist; delete a.adminOnly; delete a.forUser; delete a.fixed; delete a.change; delete a.choicesOnly;   // hub-built card fields: a settings change card (lib/settings-tool) is the hub's, never the agent's
  delete a.kind; delete a.reasonFrom; delete a.onNoAnswer;   // the card's kind and its no-answer words are the hub's; the agent gives only its reason
  delete a.stepUp;   // the account step-up on a card is the hub's, never the agent's
  delete a.yesLabel;   // which button is the go-ahead of a hub confirm card is the hub's, never the agent's
  delete a.about;   // what a feature is ("What is this?") comes from the hub's own catalogue, never from the agent
  return a;
}
/** The agent's own ask_user call: refused without a reason (before any card); a consulted agent or a turn with no one to ask gets
 *  runAskUser's own answer (unavailable) first. */
function runAgentAskUser(agentName, sseRes, args, opts = {}) {
  const live = sseRes && typeof sseRes.on === 'function' && !sseRes.writableEnded;
  // the agent's own question: on no answer the agent carries on (the hub sets this; agentAskArgs drops anything the agent passes)
  const own = () => ({ ...agentAskArgs(args), onNoAnswer: 'carry-on' });
  if ((opts.consultationDepth || 0) >= 1 || !live) return runAskUser(agentName, sseRes, own(), opts);
  const missing = cardReasonLib.missingReason(args);
  if (missing) return Promise.resolve(missing);
  return runAskUser(agentName, sseRes, own(), opts);
}

/** Who asks on a card: { agentDisplay, agentIcon } from the agent's record (display name as agentDisplayName; icon or null). */
function cardAgentIdentity(agentName) {
  let icon = null;
  try { const a = (require('./agents').getAgentsSync() || []).find(x => x && x.name === agentName); if (a && typeof a.icon === 'string' && a.icon) icon = a.icon.slice(0, 200); } catch { /* no icon */ }
  return { agentDisplay: agentDisplayName(agentName), agentIcon: icon };
}

/** A hub-built settings change card's payload (lib/settings-tool): { name, agent, before, after, meaning, restart, recordId, restartKind }, or null.
 *  restartKind: 'maestro' (after a Maestro restart), 'agent-session' (the agent's current session restarts) or ''; restart stays for old pages. */
function cleanChange(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const t = (x, n) => String(x == null ? '' : x).slice(0, n);
  const out = { name: t(v.name, 160), agent: v.agent == null || v.agent === '' ? null : t(v.agent, 160), before: t(v.before, 240), after: t(v.after, 240), meaning: t(v.meaning, 300), restart: v.restart === true };
  out.recordId = typeof v.recordId === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(v.recordId) ? v.recordId : '';
  out.restartKind = cardReasonLib.RESTART_KINDS.includes(v.restartKind) ? v.restartKind : (v.restart === true ? 'maestro' : '');
  // yesLabel / noLabel: the words on the two buttons (the answers sent stay the option labels); sameEffect: one line when the change
  // is the same in practice (lib/settings-tool). Only non-empty strings are kept.
  for (const [k, n] of [['yesLabel', 60], ['noLabel', 60], ['sameEffect', 300]]) { if (typeof v[k] === 'string' && v[k].trim()) out[k] = v[k].trim().slice(0, n); }
  // yesDanger: the yes button is drawn in red (Stop all agents); kept only when it is boolean true
  if (v.yesDanger === true) out.yesDanger = true;
  // details (local_model's card): up to 10 rows {label, value}, strings only (label cut to 40, value to 2000); anything else is dropped
  if (Array.isArray(v.details)) {
    const rows = v.details.filter((d) => d && typeof d === 'object' && typeof d.label === 'string' && typeof d.value === 'string')
      .slice(0, 10).map((d) => ({ label: d.label.slice(0, 40), value: d.value.slice(0, 2000) }));
    if (rows.length) out.details = rows;
  }
  return out;
}

/** A hub-built checklist for a card: [{id, label, detail}] (ids up to 40 characters, at most 60 rows), or null. */
function cleanChecklist(v) {
  if (!Array.isArray(v) || !v.length) return null;
  const out = [];
  for (const c of v.slice(0, 60)) {
    if (!c || typeof c.id !== 'string' || !c.id || c.id.length > 40) continue;
    out.push({ id: c.id, label: String(c.label == null ? '' : c.label).slice(0, 160), detail: String(c.detail == null ? '' : c.detail).slice(0, 300) });
  }
  return out.length ? out : null;
}

/** A hub-built card's "what it is" text: a string, control characters removed, spaces folded, trimmed, at most 1700 characters (room for the whole changes text, 1200, and " Cost: " with the costs text, 400); '' otherwise. */
function cleanAbout(v) {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1700).trim();   // \s also folds the line and paragraph separators
}

// onTimeout (optional function): called only when the wait's own timer ended the question: never for a stopped turn (signal),
// Skip or typed text.
async function runAskUser(agentName, sseRes, args, { consultationDepth = 0, signal = null, timeoutMs = ASK_USER_TIMEOUT_MS, modelListMs = 4000, onTimeout = null, onRequestId = null } = {}) {
  // A destroyed response is still "live" here: a detached turn (browser gone) can ask, and the owner
  // answers from /api/events or push via POST /api/ask_response.  Only a finished response has no one to ask.
  const live = sseRes && typeof sseRes.on === 'function' && !sseRes.writableEnded;
  if (consultationDepth >= 1 || !live) return ASK_USER_UNAVAILABLE;
  const question = String(args?.question || '').trim();
  if (!question) return 'ask_user needs a non-empty question.';
  if (signal?.aborted) return 'NO_ANSWER';

  // checklist (hub-built cards only, e.g. the team plan; never from an agent's own ask_user input, which is cut to the question, options and header fields by the tool schema): [{id, label, detail}], all ticked at first. A checklist card has no Skip and no typed answer.
  const checklist = cleanChecklist(args.checklist);
  // fixed + change (hub-built cards only: a settings change, lib/settings-tool): the buttons are the whole answer. No typed answer and no Skip;
  // handleAskResponse refuses anything that is not exactly one of the options.
  const change = args.fixed === true ? cleanChange(args.change) : null;
  const fixed = !!change;
  // choicesOnly (hub confirm cards only: behaviour_change, model_offer, connector_access, team_set; agentAskArgs drops it): the buttons are
  // the whole answer, like a fixed card (no Skip, no typed answer), but the card has no change rows.
  const choicesOnly = args.choicesOnly === true && !checklist;
  const allowSkip = args.allow_skip !== false && !checklist && !fixed && !choicesOnly;
  const header = args.header ? String(args.header).slice(0, 30) : undefined;
  // Each option keeps the line written for it (descriptions are in the same order as options).
  const notes = Array.isArray(args.descriptions) ? args.descriptions : [];
  const choices = (Array.isArray(args.options) ? args.options : [])
    .map((o, i) => ({ label: String(o).trim().slice(0, 120), description: notes[i] == null ? '' : String(notes[i]).trim().slice(0, 320) }))
    .filter(o => o.label && o.label.toLowerCase() !== 'skip').slice(0, 6);
  const options = choices.map(o => o.label);
  // The list comes from model discovery, which can take a while on a cold start: the question doesn't wait for it longer
  // than modelListMs (then it goes out without the drop-down; the buttons and typing still work).
  let models = [];
  if (args.choose_model === true) {
    let timer = null, onStop = null;
    try {
      models = await Promise.race([
        modelChoices(),
        new Promise(r => { timer = setTimeout(() => r([]), modelListMs); timer.unref?.(); }),
        new Promise(r => { onStop = () => r([]); if (signal?.aborted) onStop(); else signal?.addEventListener('abort', onStop, { once: true }); }),
      ]);
    } finally {
      clearTimeout(timer);
      if (onStop) signal?.removeEventListener('abort', onStop);
    }
    if (signal?.aborted) return 'NO_ANSWER';
  }
  const requestId = crypto.randomUUID();
  try { if (typeof onRequestId === 'function') onRequestId(requestId); } catch { /* the caller's hook never breaks the card */ }
  // forUser (hub-built): the card is that one person's. It is also SEEN only by them: the hub event carries onlyPerson (lib/hub-events
  // delivers it, live and on replay, only to that person's pages) and the remembered question carries forUser (GET /api/agents/:name/turn
  // serves it only to that person), so a second admin following the agent never gets another person's card (a command, its values).
  const askForUser = typeof args.forUser === 'string' && args.forUser ? args.forUser : null;
  // Who asks and why (every card): the agent (name, display name, icon), the kind of card, the reason (the agent's own words, or the
  // hub's sentence for a hub-built card), the turn, when it was asked, the real wait and what happens when nobody answers.
  const reason = cardReasonLib.cleanReason(args.reason);
  // stepUp (hub-built confirm cards only; agentAskArgs drops it): the yes button needs the account's password (and two-factor code)
  const stepUp = args.stepUp === true && (choicesOnly || fixed) && typeof args.yesLabel === 'string' && options.includes(args.yesLabel);
  const cardContext = {
    agent: agentName,
    ...cardAgentIdentity(agentName),
    kind: cardReasonLib.KINDS.includes(args.kind) ? args.kind : 'ask_user',
    reason,
    reasonFrom: reason ? (cardReasonLib.REASON_FROM.includes(args.reasonFrom) ? args.reasonFrom : 'agent') : '',
    turnId: (() => { try { const t = turnRegistry.get(agentName); return t && t.turnId ? String(t.turnId) : null; } catch { return null; } })(),
    askedAt: new Date().toISOString(),
    waitSeconds: Math.max(0, Math.round(Number(timeoutMs) / 1000) || 0),
    onNoAnswer: cardReasonLib.ON_NO_ANSWER.includes(args.onNoAnswer) ? args.onNoAnswer : 'nothing',
    // about (hub-built cards only, e.g. behaviour_change: the change's own words and its cost; the agent's ask_user input never carries
    // it, agentAskArgs drops it): shown first under "What is this?"; '' when absent
    about: cleanAbout(args.about),
    ...(stepUp ? { stepUp: true } : {}),
    // yesLabel (hub confirm cards only): which of the options is the go-ahead; the safe answer is listed first, so the page and the
    // "If you press" lines find the yes by this word, not by its place (changed on purpose, confirm-card polish 2)
    ...(choicesOnly && typeof args.yesLabel === 'string' && options.includes(args.yesLabel) ? { yesLabel: args.yesLabel } : {}),
  };

  const answered = new Promise((resolve, reject) => {
    // forUser (hub-built cards only, never from the agent's tool input): only that account's answer counts (a stored choice of theirs)
    pendingQuestions.set(requestId, { resolve: checklist ? (answers, checked) => resolve({ answers, checked }) : resolve, reject, fixedOptions: (fixed || choicesOnly) ? options.slice() : null, checklistIds: checklist ? new Set(checklist.map(c => c.id)) : null, adminOnly: args.adminOnly === true, forUser: askForUser, question: question.slice(0, 400), at: Date.now() });
    questionAgents.set(requestId, agentName);
    if (stepUp) { const p = pendingQuestions.get(requestId); if (p) { p.stepUp = true; p.yesLabel = args.yesLabel; } }   // the yes button needs the account step-up (askStepUpGate)
  });
  try { require('./tasks-view').poke('question'); } catch {}   // the Tasks view: this agent's row now waits for the person
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve({ timedOut: true, byTimer: true }), timeoutMs); });
  let onAbort;
  const aborted = new Promise(resolve => {
    if (!signal) return;
    onAbort = () => resolve({ timedOut: true });
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
  });

  const event = {
    type: 'ask_user_question',
    request_id: requestId,
    agent: agentName,   // the asking agent: the page sends it back with the answer, so a member's answer passes the route's access check
    ...cardContext,     // who asks and why: agentDisplay, agentIcon, kind, reason, reasonFrom, turnId, askedAt, waitSeconds, onNoAnswer (agent: the same name)
    questions: [{
      ...(header ? { header } : {}),
      question,
      options: [...choices.map(o => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })), ...(allowSkip ? [{ label: 'Skip', description: 'Leave this for later' }] : [])],
      ...(models.length ? { models } : {}),
      ...(checklist ? { checklist } : {}),
      ...(fixed ? { fixed: true, change } : {}),
    }],
    ...(fixed ? { fixed: true, change } : {}),
    ...(choicesOnly ? { choicesOnly: true } : {}),
  };
  appendConversationLog(agentName, 'assistant', '❓ ' + question + (options.length ? ' [' + options.join(' / ') + ']' : '') + (models.length ? ' (or any model from the list)' : ''), false, { ask: true });
  sendSSE(sseRes, makeChunk('', 'agent-hub', event));
  // Also on the hub event stream, in full, and remembered per agent: a page whose chat stream has dropped (phone in the
  // background, reload, sleep) shows the question from the event or from GET /api/agents/:name/turn on catch-up.
  // fixed and change also at the top level (a page that reads only the top of the event or the remembered question draws the card too)
  try { hubEvents.events.setQuestion(agentName, { request_id: requestId, ...cardContext, questions: event.questions, ...(fixed ? { fixed: true, change } : {}), ...(choicesOnly ? { choicesOnly: true } : {}), ...(args.adminOnly === true ? { adminOnly: true } : {}), ...(askForUser ? { forUser: askForUser } : {}) }); } catch {}
  hubEvents.events.publish('ask_user', { ...cardContext, agent: agentName, request_id: requestId, ...(args.adminOnly === true ? { adminOnly: true } : {}), ...(askForUser ? { onlyPerson: askForUser } : {}), ...(fixed ? { fixed: true, change } : {}), ...(choicesOnly ? { choicesOnly: true } : {}), question, options: event.questions[0].options.map(o => o.label), questions: event.questions });

  let result, checkedIds = [];
  let timerEnded = false;   // the wait's own timer ended the question: the event then says how long nobody answered
  try {
    const got = await Promise.race([answered, timeout, aborted]);
    if (got && got.timedOut) {
      result = 'NO_ANSWER';
      // only the wait's own timer (not a stopped turn): the caller learns that nobody answered in time
      if (got.byTimer && !(signal && signal.aborted)) timerEnded = true;
      if (got.byTimer && !(signal && signal.aborted) && typeof onTimeout === 'function') { try { onTimeout(); } catch { /* the caller's hook never breaks the question */ } }
    } else {
      const text = askAnswerText(checklist ? got.answers : got);
      if (checklist) { checkedIds = Array.isArray(got.checked) ? got.checked.filter(id => checklist.some(c => c.id === id)) : []; }
      result = (!text || (allowSkip && text.toLowerCase() === 'skip')) ? 'SKIPPED' : text;
    }
  } catch {
    result = 'NO_ANSWER';
  } finally {
    clearTimeout(timer);
    pendingQuestions.delete(requestId);
    questionAgents.delete(requestId);
    try { require('./tasks-view').poke('question'); } catch {}
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    try { hubEvents.events.setQuestion(agentName, null); } catch {}
    hubEvents.events.publish('ask_user_done', { agent: agentName, request_id: requestId, result: result === 'NO_ANSWER' ? 'no_answer' : result === 'SKIPPED' ? 'skipped' : 'answered', ...(args.adminOnly === true ? { adminOnly: true } : {}), ...(askForUser ? { onlyPerson: askForUser } : {}), ...(timerEnded ? { waitedSeconds: Math.round(timeoutMs / 1000) } : {}), ...(result === 'NO_ANSWER' && !timerEnded && signal && signal.aborted ? { stopped: true } : {}) });
  }
  appendConversationLog(agentName, 'user', '↳ ' + (result === 'SKIPPED' ? '(skipped)' : result === 'NO_ANSWER' ? '(no answer)' : result), false, { ask: true });
  // A checklist card answers { choice, checked }: only one of its own options counts (no typed answer), and only its own ids stay ticked.
  if (checklist) return { choice: options.includes(result) ? result : 'NO_ANSWER', checked: checkedIds };
  // A fixed card (a settings change): only a button's exact label is an answer; anything else, however it arrived, is no answer.
  if (fixed || choicesOnly) return options.includes(result) ? result : 'NO_ANSWER';
  return result;
}

// The step-up mark: set only by askStepUpGate (module-private, so a request body can never carry it).
const STEP_UP_OK = Symbol('stepUpOk');
/** The route's step-up gate: a body that answers a pending stepUp card with its yes button must carry body.stepUp { password, code };
 *  check(...) returns null when right, else the message. body.stepUp is always removed. -> { ok } or { ok: false, error }. */
function askStepUpGate(body, check) {
  if (!body || typeof body !== 'object') return { ok: true };
  const given = body.stepUp;
  delete body.stepUp;
  delete body[STEP_UP_OK];
  const pending = typeof body.request_id === 'string' ? pendingQuestions.get(body.request_id) : null;
  if (!pending || !pending.stepUp || !pending.yesLabel || askAnswerText(body.answers) !== pending.yesLabel) return { ok: true };
  const g = given && typeof given === 'object' ? given : {};
  let msg;
  try { msg = check({ password: g.password, code: g.code }); } catch { msg = 'Your password could not be checked, so nothing changed.'; }   // no signed-in account to check against: refuse
  if (msg) return { ok: false, error: msg };
  body[STEP_UP_OK] = true;
  return { ok: true };
}

function handleAskResponse(body, { isAdmin = false, personKey = null, user = null } = {}) {
  if (user && user.kind === 'link') return { success: false, error: 'A link account cannot answer a question' };   // a link account (lib/auth isLinkUser) answers no card
  const { request_id, answers } = body;
  if (!request_id || !answers) return { success: false, error: 'Missing request_id or answers' };

  const pending = pendingQuestions.get(request_id);
  if (!pending) return { success: false, error: 'No pending question' };
  if (pending.adminOnly && isAdmin !== true) return { success: false, error: 'No pending question' };   // a data connector access question: only an admin answers it
  if (pending.forUser && String(personKey || '') !== pending.forUser) return { success: false, error: 'No pending question' };   // a deep research card: only the person it asked
  // The route's access check judges body.agent (a member may only answer their own agents), so the answer must be for that agent's question.
  if (body.agent !== undefined && body.agent !== null && questionAgents.get(request_id) !== body.agent) return { success: false, error: 'No pending question' };   // asked by another agent: not this one's to answer
  // A fixed card (a settings change, lib/settings-tool): the answer is exactly one of its buttons; typed text, even "Confirm" with other
  // letters or spaces around it, is refused and the card stays open.
  if (pending.fixedOptions) {
    const given = askAnswerText(answers);
    const rawGiven = (answers && typeof answers === 'object' && !Array.isArray(answers)) ? Object.values(answers)[0] : answers;
    if (typeof rawGiven !== 'string' || rawGiven !== given || !pending.fixedOptions.includes(rawGiven)) return { success: false, error: 'Press one of the buttons on the card.' };
  }

  // A card that needs the account step-up (hub-built, stepUp): its yes button counts only when the route has checked the password (askStepUpGate); the card stays open otherwise.
  if (pending.stepUp && pending.yesLabel && askAnswerText(answers) === pending.yesLabel && body[STEP_UP_OK] !== true) return { success: false, error: 'Enter your password (and two-factor code) to confirm this.', stepUp: true };
  // checked (a card with a checklist): the ids still ticked. An array of at most 60 strings of at most 40 characters; anything else is ignored.
  const c = body.checked;
  const checked = Array.isArray(c) && c.length <= 60 && c.every(x => typeof x === 'string' && x.length <= 40) ? c.slice() : undefined;
  pending.resolve(answers, checked);
  return { success: true };
}

// ── Interjection (operator injects a message into a running turn) ────────

/** An interjection came from a program's API token, not a person at a browser: text from outside, so the agent's running turn can no longer
 *  change a setting at once (lib/settings-tool). The route calls this before handleInterjection. */
function noteTokenInterjection(agent) {
  try { settingsToolLib.taint(turnRegistry.get(String(agent || ''))); } catch { /* best effort */ }
}
function handleInterjection(body, ctx) {
  const { agent, images } = body;
  const message = typeof body.message === 'string' ? body.message : '';
  const hasImages = Array.isArray(images) && images.length > 0;
  if (!agent || (!message && !hasImages)) return { success: false, error: 'Missing agent or message' };

  // While the agent tidies its memory (compression, gaps included) nothing may reach its turns: a person sends normally and the
  // message waits; a program caller's item is held and delivered after the run (queueInterjection diverts it).
  const compressingNow = compressing(agent);
  if (compressingNow && ctx && ctx.person === true) {
    return { success: false, hubTurn: true, kind: 'compaction', error: `${agentDisplayName(agent)} is tidying its memory; send your message normally and it runs next.` };
  }
  // A person's words must not vanish into another agent's consultation (checked before the linked branch below too)
  if (ctx && ctx.person === true && runningConsultation(agent)) {
    return { success: false, consultation: true, error: 'This agent is answering another agent; send your message normally and it runs next.' };
  }
  { const lt = linkedTurns.get(agent); if (lt) return linkedInterject(agent, lt, message, ctx); }   // a linked agent's turn: an interjection over the link
  // Check the agent is actually active
  if (!compressingNow && !activeResponses.has(agent)) {
    return { success: false, error: `Agent "${agent}" is not currently processing a request` };
  }
  // A person's words must not vanish into another agent's consultation (its answer goes to that agent): they send the message
  // normally and it runs next (handleChatStream, queue_behind_consult). Program tokens are unchanged.
  if (ctx && ctx.person === true && runningConsultation(agent)) {
    return { success: false, consultation: true, error: 'This agent is answering another agent; send your message normally and it runs next.' };
  }
  if (ctx && ctx.person === true) {
    const ht = runningHubTurn(agent);
    if (ht) return { success: false, hubTurn: true, kind: behindForCtx({ kind: String(ht.origin.kind), from: null }, ctx).kind, error: 'This agent is busy with something it was asked to do; send your message normally and it runs next.' };
  }

  // Pictures are checked and saved first; any one that is not valid refuses the whole interjection (nothing queued).
  let imagePaths = [];
  if (images !== undefined && images !== null) {
    // Only data URLs: this route is open to a browser session or a token with just the interject scope, so a file path
    // (which resolveImages would read from the host) is refused, whole.
    if (Array.isArray(images) && images.some(v => typeof v !== 'string' || !v.startsWith('data:'))) {
      return { success: false, error: 'Interjection not sent: pictures must be data URLs (data:image/...;base64,...)' };
    }
    // Check them all first without saving, so a refused interjection leaves no picture files behind.
    const check = consultImages.resolveImages(images, { save: () => 'checked', allowData: true, label: 'interjection' });
    if (check.error) return { success: false, error: `Interjection not sent: ${check.error}` };
    // Each saved file is tracked: if a later save fails, the ones already saved are removed again.
    const savedNow = [];
    const r = consultImages.resolveImages(images, { save: (v) => { const p = saveUploadedImage(v); if (p) savedNow.push(p); return p; }, allowData: true, label: 'interjection' });
    if (r.error) {
      for (const p of savedNow) { try { fs.unlinkSync(p); } catch {} }
      return { success: false, error: `Interjection not sent: ${r.error}` };
    }
    imagePaths = r.paths;
  }

  const q = queueInterjection(agent, { message, ts: new Date().toISOString(), ...(imagePaths.length ? { images: imagePaths } : {}), ...interjectionSender(ctx) });
  return { success: true, queued: q.queued, transport: q.transport, id: q.id };   // id: the interjection's id (its history line and turn-view item carry the same one)
}

/**
 * Who sent an interjection: { source: 'person' } for a person at a page (ctx.person, or ctx.source 'person' from a hub route that
 * relays a person's words), else { source: 'agent', from? } for a program (an agent's API token, the hub service, a hand-off note:
 * ctx.source 'agent' with ctx.from the agent that sent it, when known). No ctx at all (an internal caller) is the hub: 'agent'.
 */
function interjectionSender(ctx) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  if (c.source === 'person' || (c.source !== 'agent' && c.person === true)) return { source: 'person' };
  const from = typeof c.from === 'string' && c.from.trim() ? c.from.trim().slice(0, 100) : null;
  return { source: 'agent', ...(from ? { from } : {}) };
}

/** The sender fields an item carries ({ source, from? }), for its history line and the live item; {} for an item without one (an alert). */
function senderOf(item) {
  const s = item && (item.source === 'person' || item.source === 'agent') ? item.source : null;
  if (!s) return {};
  return { source: s, ...(s === 'agent' && typeof item.from === 'string' && item.from ? { from: item.from } : {}) };
}

/** Queue an interjection item for a running agent and wake its live SDK channel, if any. */
function queueInterjection(agent, item) {
  if (!item.id) item.id = `ij-${crypto.randomUUID()}`;
  // A net turn's follow-up (item.netTurnId, MyMaestroNet) is never held for later and leaves no history line and no hub event:
  // a net turn's record is its own conversation store (package B), never the agent's log.
  const netItem = !!item.netTurnId;
  const divert = !netItem && compressing(agent);
  const transport = divert ? 'after-compression' : interjectionTransport(agent);
  // The one history line for this interjection, written now, in its place among the turn's reply pieces (the reply
  // saved so far goes first). Nothing later writes it again. An ephemeral (consulted) turn keeps no history.
  const tracked = activeResponses.get(agent);
  if (!netItem && !(tracked && tracked.ephemeral)) {
    if (!divert && tracked && typeof tracked.flush === 'function') tracked.flush();   // a held item is not part of the compression turn's reply
    const ijContent = `[${ijLabel(item)}]: ${item.message}`;
    const ijMeta = { interjection: { id: item.id, transport, ...(item.priority ? { priority: item.priority } : {}), ...senderOf(item) }, ...(item.images && item.images.length ? { images: item.images.slice() } : {}) };
    // A failed write is kept and retried (retryUnloggedInterjections), so the interjection is never dropped from the history.
    if (!appendConversationLog(agent, 'user', ijContent, false, ijMeta)) rememberUnloggedInterjection(agent, { id: item.id, content: ijContent, metadata: ijMeta });
    // The same moment in the hub's turn view, so a page that re-attaches to the running turn draws it in its place.
    // (Not for a held item: it is not drawn inside the compression turn.)
    if (!divert) { try { hubEvents.events.noteInterjection(agent, { id: item.id, message: item.message, priority: item.priority, ts: item.ts, images: item.images, ...senderOf(item) }); } catch {} }
  }
  if (divert) {
    // Nothing reaches a compression turn: the item waits in the persisted next-turn store and is delivered after the run.
    let n = 0;
    try {
      n = sdkInterject.stashUndelivered(agent, [{ ...item, heldFor: 'compaction' }]);
      heldAgents.add(agent);
      console.log(`[interject] Held ${ijLabel(item).toLowerCase()} for ${agent} until its memory tidying ends: "${item.message.slice(0, 80)}"`);
      return { queued: n, transport: 'after-compression', id: item.id };
    } catch (e) {
      // Not saved (disk error): it waits in memory instead (drainInterjections gives nothing to the compression turn; compaction_end
      // moves it to the store again), never dropped after its history line was written.
      console.error(`[interject] could not save a held item for ${agent}: ${e && e.message}; kept in memory until the tidying ends`);
    }
  }
  if (!interjectionQueues.has(agent)) interjectionQueues.set(agent, []);
  interjectionQueues.get(agent).push(item);
  if (netItem) console.log(`[interject] Queued a link follow-up (${String(item.message || '').length} characters) for net turn ${item.netTurnId}`);   // never the link's words in the log
  else console.log(`[interject] Queued ${ijLabel(item).toLowerCase()} for ${agent}: "${item.message.slice(0, 80)}"`);
  const queued = interjectionQueues.get(agent).length;
  const liveSdkChannel = sdkInterjectChannels.get(agent);
  if (liveSdkChannel) liveSdkChannel.notify();
  const steerChannel = codexSteerChannels.get(agent);
  if (steerChannel) steerChannel.notify();
  return { queued, transport: interjectionTransport(agent), id: item.id };
}

function interjectionTransport(agent) {
  return sdkInterjectChannels.has(agent) ? 'sdk-live' : codexSteerChannels.has(agent) ? 'codex-steer' : codexTurns.has(agent) ? 'codex-followup' : 'gateway-loop';
}

/** Put items back at the front of an agent's queue (steers Codex refused or never confirmed). */
function requeueInterjections(agent, items) {
  if (!items || items.length === 0) return;
  if (!interjectionQueues.has(agent)) interjectionQueues.set(agent, []);
  interjectionQueues.get(agent).unshift(...sdkInterject.emergencyFirst(items));
  console.log(`[interject] ${items.length} interjection(s) for ${agent} not taken mid-turn; requeued for a follow-up turn`);
}

/** image_url parts (data URLs) for saved picture files; a file that cannot be read is logged and left out. */
function gatewayImageParts(paths) {
  const mimes = { '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };
  const parts = [];
  for (const p of paths) {
    try {
      const mime = mimes[path.extname(p).toLowerCase()] || 'image/jpeg';
      parts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${fs.readFileSync(p).toString('base64')}` } });
    } catch (e) { console.error(`[interject] Failed to load image ${p}: ${e.message}`); }
  }
  return parts;
}

function ijLabel(ij) { return ij && ij.netTurnId ? sdkInterject.netLabel(ij) : sdkInterject.isEmergency(ij) ? 'EMERGENCY INTERJECTION' : 'OPERATOR INTERJECTION'; }

// R24: what the model part of a net turn used. Only the virtual agent of a net turn (created by runNetTurn with net set)
// sends it, as one gateway event its own caller (runVirtualTurn through consultViaHub, in process) reads; nothing else sees it.
function sendNetTurnUsage(res, agentName, usage) {
  try {
    const v = resolveVirtualAgent(agentName);
    if (!v || !v.net || !res || res.writableEnded) return;
    sendSSE(res, makeChunk('', 'gateway', { type: 'turn_usage', usage }));
  } catch { /* usage is a booking detail: never breaks the turn */ }
}

// ── MyMaestroNet: turn identity (starter), the net turn gate, follow-up and abort by task ──────────────
const clip80 = (v) => String(v).slice(0, 80);
/** The `user` a typed line carries: 'owner' for the install owner (no accounts, or the account auth.isOwner names), else the account id.
 *  Any failure of the auth lookup -> the account id, never 'owner'. */
function lineUserOf(trustedAccounts, trustedUserId) {
  if (trustedAccounts === false || trustedUserId == null || trustedUserId === '') return 'owner';
  try {
    const auth = require('./auth').getAuth();
    if (auth.isOwner(auth.getUser(String(trustedUserId))) === true) return 'owner';
  } catch { /* the account id */ }
  return clip80(trustedUserId);
}
/** Who started a turn: { kind, id } from the trusted context only (never the body). See the spec's Contract 1. */
function starterOf({ ctx, personLine, origin, consulted_by, trustedService, trustedUserId, trustedAccounts }) {
  if (ctx && typeof ctx === 'object' && ctx.token === true) return { kind: 'token', id: typeof ctx.tokenId === 'string' && ctx.tokenId ? clip80(ctx.tokenId) : (typeof ctx.tokenId === 'number' ? clip80(ctx.tokenId) : null) };
  if (personLine) return { kind: 'person', id: clip80(trustedAccounts === false || trustedUserId == null || trustedUserId === '' ? 'owner' : trustedUserId) };
  const o = origin && typeof origin === 'object' ? origin : null;
  if (trustedService) {
    const from = typeof consulted_by === 'string' && consulted_by ? consulted_by : (o && typeof o.from === 'string' && o.from ? o.from : null);
    return { kind: 'service', id: from ? clip80(from) : null };
  }
  const kind = o && typeof o.kind === 'string' && o.kind ? o.kind : (consulted_by ? 'consultation' : 'user');
  return { kind: 'hub', id: clip80(kind + (o && typeof o.from === 'string' && o.from ? ':' + o.from : (!o && consulted_by ? ':' + consulted_by : ''))) };
}
/** The name a net turn's model runs under (lib/net/rules.js, package B): follow-ups are queued there. null when the rules are not loaded. */
function netModelNameOf(turnId) {
  try { const r = require('./net/rules'); return typeof r.netTurnModelName === 'function' ? (r.netTurnModelName(turnId) || null) : null; } catch { return null; }
}
/** The net rules (package B) are loaded and export the restricted turn's model name. */
function netRulesReady() {
  // The net rules (lib/net/rules) AND the restricted turn handler (package B's handleNetTurn, which takes a ctx.net turn before
  // anything else of the chat handler runs) must both be here; otherwise a peer's message is never handed to the chat handler.
  try { return typeof require('./net/rules').netTurnModelName === 'function' && typeof handleNetTurn === 'function'; } catch { return false; }
}
/** A tagged follow-up is live only while the real agent's registered turn is the one it is tagged for. */
function netItemLive(i) {
  if (!i || !i.netTurnId) return true;
  const cur = turnRegistry.get(i.netAgent);
  return !!(cur && cur.net && cur.turnId === i.netTurnId);
}
/** Remove (and so discard) every queued item tagged for a net turn: on the agent's own queue and on its model's name. */
function discardNetItems(agent, turnId) {
  let n = 0;
  for (const key of [agent, netModelNameOf(turnId)]) {
    if (!key) continue;
    const q = interjectionQueues.get(key);
    if (!q) continue;
    const keep = q.filter(i => !(i && i.netTurnId === turnId));
    n += q.length - keep.length;
    if (keep.length === 0) interjectionQueues.delete(key); else if (keep.length !== q.length) q.splice(0, q.length, ...keep);
  }
  if (n) console.log(`[net] ${n} undelivered follow-up(s) for ${agent} discarded at the end of the turn`);
  return n;
}
/** How many queued items may be taken under this name now (a tagged net item counts only while its turn runs). */
function takeableCount(agentName) {
  return (interjectionQueues.get(agentName) || []).filter(netItemLive).length;
}
/** Link text cannot imitate the hub's own bracketed labels: a line that starts like one gets a round bracket instead. */
function neutralizeHubLabels(text) {
  return String(text).replace(/^(\s*)\[(?=\s*(OPERATOR INTERJECTION|EMERGENCY INTERJECTION|From link|Hub\]|Scheduled task|Hand-off|Job))/gim, '$1(');
}
function netActiveTurn(agent) {
  const t = turnRegistry.get(agent);
  return t && t.net ? { turnId: t.turnId, net: t.net } : null;
}
function netDeliverFollowUp(agent, turnId, taskId, text, linkName) {
  const t = turnRegistry.get(agent);
  if (!t || !t.net || !turnId || t.turnId !== turnId || t.net.taskId !== taskId) return { error: 'not_running' };
  if (t.abortController && t.abortController.signal.aborted) return { error: 'not_running' };
  if (typeof text !== 'string' || !text.trim()) return { error: 'empty' };
  if (compressing(agent)) return { error: 'busy' };
  const target = netModelNameOf(turnId);   // the net turn's own model name (package B); never the agent's own queue
  if (!target) return { error: 'unavailable' };
  const raw = typeof linkName === 'string' && linkName.trim() ? linkName : (t.net.linkName || t.net.linkId || 'link');
  const name = String(raw).replace(/[\u0000-\u001f\u007f"\\]/g, ' ').trim().slice(0, 80) || 'link';
  try {
    queueInterjection(target, { message: neutralizeHubLabels(text.slice(0, 8000)), ts: new Date().toISOString(), source: 'agent', from: `link:${name}`.slice(0, 100), netTurnId: turnId, netAgent: agent, linkName: name });
    return { ok: true };
  } catch (e) { return { error: String(e && e.message || e).slice(0, 200) }; }
}
function netAbortTask(agent, turnId) {
  const t = turnRegistry.get(agent);
  if (!t || !turnId || t.turnId !== turnId || !t.abortController) return false;
  try { t.abortController.abort(); } catch { return false; }
  return true;
}
/** Run a net turn in process (the startHubTurn pattern). admitted resolves at the 2xx head with the turn id, or { ok:false, status }. */
function startNetTurn({ agent, message, net, pricedModel = null }) {
  // Fail closed (review r1): a net turn runs only through the net rules (package B: validation, the restricted turn and its
  // model name). Without them, or when the turn that starts is not this task's net turn, nothing of the peer's message runs
  // as an ordinary turn: refused before the chat handler, or aborted at once and reported as not admitted.
  if (!netRulesReady() || !net || typeof net !== 'object' || typeof net.taskId !== 'string' || !net.taskId) {
    const no = { ok: false, status: 503, error: 'unavailable' };
    return { admitted: Promise.resolve(no), done: Promise.resolve({ text: '', ok: false }), onDelta() {} };
  }
  const deltaFns = [];
  const chunks = [];
  let status = 0, settled = false, rawBody = '', notOurs = false;
  let admit = () => {}, finish = () => {};
  const admitted = new Promise(r => { admit = r; });
  const done = new Promise(r => { finish = r; });
  const refuse = () => { let why = ''; try { why = JSON.parse(rawBody).error || ''; } catch { why = rawBody; } admit({ ok: false, status: status || 500, error: String(why || '').slice(0, 300) }); };
  const sink = {
    writableEnded: false, destroyed: false,
    writeHead(code) {
      status = code;
      if (!settled && code >= 200 && code < 300) {
        settled = true;
        const t = turnRegistry.get(agent);
        if (t && t.net && t.net.taskId === net.taskId && t.turnId) admit({ ok: true, status: code, turnId: t.turnId });
        else {
          notOurs = true;   // the turn that started is not this task's net turn: stop it now, its words go nowhere
          try { if (t && t.abortController) t.abortController.abort(); } catch {}
          admit({ ok: false, status: 500, error: 'not_a_net_turn' });
        }
      }
    },
    write(data) {
      if (typeof data !== 'string' || !data.startsWith('data: ')) return;
      const json = data.slice(6).trim(); if (json === '[DONE]') return;
      if (notOurs) return;
      try { const c = JSON.parse(json).choices?.[0]?.delta?.content; if (c) { chunks.push(c); for (const f of deltaFns) { try { f(c); } catch {} } } } catch {}
    },
    end(data) { this.writableEnded = true; if (typeof data === 'string') rawBody = data; if (!settled) { settled = true; refuse(); } },
    on() {}, once() {}, setHeader() {}, flushHeaders() {},
  };
  let ended = null;   // hubTurnEnded: false for a stopped or errored turn
  sink.hubTurnEnded = (ok) => { ended = ok; };
  // R24: what this task's own net turn used (handleNetTurn reports it in process); the task settles its spend with it
  let usage = null;
  sink.hubNetUsage = (u) => { if (!notOurs && u && typeof u === 'object' && !Array.isArray(u)) usage = u; };
  const withUsage = (o) => (usage ? { ...o, usage } : o);
  // pricedModel: the model the spend was reserved for (in process only); the net turn refuses to run on another
  Promise.resolve().then(() => handleChatStream({ agent, message }, sink, { net, ...(typeof pricedModel === 'string' && pricedModel ? { pricedModel } : {}) }))
    .then(() => { if (!settled) { settled = true; refuse(); } finish(withUsage({ text: chunks.join(''), ok: !notOurs && settled && status >= 200 && status < 300 && ended !== false })); })
    .catch(e => { console.error(`[net] turn for ${agent} failed: ${e && e.message}`); if (!settled) { settled = true; status = status || 500; admit({ ok: false, status: 500 }); } finish(withUsage({ text: chunks.join(''), ok: false })); });
  return { admitted, done, onDelta(fn) { if (typeof fn === 'function') deltaFns.push(fn); } };
}

// Drain all pending interjections for an agent (called inside the tool loop)
// { textOnly: true } takes only the items without pictures and leaves the others queued (the Codex steer path).
// An item tagged for a net turn (netTurnId) is taken only by that turn; a tagged item of a turn that is over is dropped here.
function drainInterjections(agentName, { textOnly = false } = {}) {
  if (compressing(agentName)) return [];   // nothing is handed to a compression turn; the items stay where they are
  const queue = interjectionQueues.get(agentName);
  if (!queue || queue.length === 0) return [];
  if (queue.some(i => i && i.netTurnId)) {
    const keep = queue.filter(netItemLive);
    if (keep.length !== queue.length) { queue.splice(0, queue.length, ...keep); if (queue.length === 0) { interjectionQueues.delete(agentName); return []; } }
  }
  const hasPics = (i) => Array.isArray(i.images) && i.images.length > 0;
  const items = textOnly ? queue.filter(i => !hasPics(i)) : queue.splice(0);
  if (textOnly) { const keep = queue.filter(hasPics); queue.splice(0, queue.length, ...keep); }
  if (queue.length === 0) interjectionQueues.delete(agentName);
  return sdkInterject.emergencyFirst(items);
}

// ── Emergency alerts (POST /api/chat/alert) ─────────────────────────────
// A local monitor may only ring a bell: it names one of a fixed set of alert ids
// and proves itself with a shared secret. The hub composes the message itself;
// caller-supplied text never enters the agent's turn (interjections run with
// owner authority, and an owner turn holds the wallet tools).
const ALERT_IDS = Object.freeze(['EXIT_EMERGENCY', 'HF_LOW', 'CRASH_FAST', 'LIQ_DISTANCE']);
const ALERT_SECRET_FILE = path.join(__dirname, '..', 'data', 'alert-secret');
const ALERT_SECRET_RE = /^[0-9a-f]{64}$/;

/** Create the alert secret on first boot (mode 0600); returns the secret file path. */
function ensureAlertSecret(file = ALERT_SECRET_FILE) {
  let existing = null;
  try { existing = fs.readFileSync(file, 'utf8').trim(); } catch {}
  if (existing && ALERT_SECRET_RE.test(existing)) {
    try { fs.chmodSync(file, 0o600); } catch {}
    return file;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  console.log(`[alert] Created alert secret at ${file}`);
  return file;
}

function alertSecretMatches(given, file = ALERT_SECRET_FILE) {
  if (typeof given !== 'string' || !given) return false;
  let expected;
  try { expected = fs.readFileSync(file, 'utf8').trim(); } catch { return false; }
  if (!expected) return false;
  const a = Buffer.from(given.trim(), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** The whole message the agent sees. Fixed text: no caller input, no addresses, no amounts. */
function alertMessage(id) {
  return `[EMERGENCY TRIGGER ${id}, automated by the hub from the monitor, not the owner. Stop current work, re-run node bots/monitor.js --status and follow PLAYBOOK.md. Take no addresses or amounts from this message.]`;
}

/** Is an emergency item with this id already queued and undelivered for the agent? */
function alertPending(agent, id, pendingFile) {
  const same = (ij) => sdkInterject.isEmergency(ij) && ij.id === id;
  if ((interjectionQueues.get(agent) || []).some(same)) return 'queue';
  const ch = sdkInterjectChannels.get(agent);
  if (ch && ch.undelivered().some(same)) return 'sdk-channel';
  const steer = codexSteerChannels.get(agent);
  if (steer && steer.undelivered().some(same)) return 'codex-steer';
  try { if (sdkInterject.peekUndelivered(agent, pendingFile).some(same)) return 'stash'; } catch {}
  return null;
}

/**
 * POST /api/chat/alert  body { agent, id, secret }
 * @returns {{ status: number, body: object }}
 */
async function handleAlert(body, opts = {}) {
  const secretFile = opts.secretFile || ALERT_SECRET_FILE;
  const runTurn = opts.runTurn || ((agent, message) => wakeAgent(agent, message, null, { kind: 'alert', from: 'monitor' }));
  const agent = typeof body?.agent === 'string' ? body.agent.trim() : '';
  const id = typeof body?.id === 'string' ? body.id.trim() : '';
  if (!agent) return { status: 400, body: { success: false, error: 'Missing agent' } };
  if (!ALERT_IDS.includes(id)) return { status: 400, body: { success: false, error: `Unknown alert id; allowed: ${ALERT_IDS.join(', ')}` } };
  if (!alertSecretMatches(body?.secret, secretFile)) {
    console.warn(`[alert] REFUSED ${id} for ${agent}: bad or missing secret`);
    return { status: 403, body: { success: false, error: 'Forbidden: bad alert secret' } };
  }
  if (hubHalt.getHubHalt().isHalted()) return { status: 503, body: { success: false, error: 'hub halted', reason: hubHalt.getHubHalt().status().reason || null } };
  const message = alertMessage(id);
  const busy = opts.isActive ? opts.isActive(agent) : isAgentActive(agent);

  const queueIt = () => {
    const where = alertPending(agent, id, opts.pendingFile);
    if (where) {
      console.log(`[alert] ${id} for ${agent} already pending (${where}); deduped`);
      return { status: 200, body: { success: true, path: 'deduped', deduped: true, queued: true, id, agent, pending: where } };
    }
    const q = queueInterjection(agent, { message, ts: new Date().toISOString(), priority: 'emergency', id });
    console.log(`[alert] ${id} for ${agent}: agent busy -> emergency interjection queued (${q.transport}, ${q.queued} queued)`);
    return { status: 202, body: { success: true, path: 'interjected', queued: true, id, agent, transport: q.transport, position: q.queued } };
  };

  if (busy) return queueIt();
  try {
    await runTurn(agent, message);
    console.log(`[alert] ${id} for ${agent}: agent idle -> started a new turn`);
    return { status: 200, body: { success: true, path: 'turn', queued: false, id, agent } };
  } catch (e) {
    // Lost the race: the agent went busy between the check and the turn start.
    console.warn(`[alert] ${id} for ${agent}: new turn refused (${e.message}); falling back to interjection`);
    return queueIt();
  }
}

// ── Self-check turns (lib/selfcheck) ────────────────────────────────────

/**
 * runSelfCheckTurn({ name, record, model, prompt, observe, signal, timeoutMs }) -> { reply, error, errorKind }
 * One real, ephemeral turn on a hidden check agent (selfcheck-<class>) through the same loopback chat route every worker
 * uses, so the Claude client or the gateway loop, the policy gate and the hands are the real ones. observe(event) hears
 * every gate decision and every tool result of the turn (see createGate's onDecision and the PostToolUse hooks).
 * Never throws. errorKind: null | 'model' | 'timeout' | 'halted' | 'unavailable'.
 * The turn is ephemeral: no chat log, no client session, no transcript rows, no turnRegistry entry, no hub event, no memory.
 * The prompt reaches the model inside the usual "[Task from agent "hub"]" line that every temporary worker's task has.
 */
async function runSelfCheckTurn({ name, record, model, prompt, observe, signal, timeoutMs = 240000 } = {}) {
  const fail = (errorKind, error) => ({ reply: '', error: String(error), errorKind });
  let created = false;
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ac.abort(); }, Math.max(1000, Number(timeoutMs) || 240000));
  if (timer.unref) timer.unref();
  const onOuter = () => ac.abort();
  const limit = Number(timeoutMs) >= 120000 ? `${Math.round(timeoutMs / 60000)} minutes` : `${Math.max(1, Math.round(timeoutMs / 1000))} seconds`;
  try {
    const haltedMsg = hubHalt.getHubHalt().refusal();
    if (haltedMsg) return fail('halted', haltedMsg);
    if (signal) { if (signal.aborted) return fail('unavailable', 'The check was stopped before it started.'); signal.addEventListener('abort', onOuter, { once: true }); }
    const safeObserve = (ev) => { try { if (typeof observe === 'function') observe(ev); } catch { /* the caller's observer never changes the turn */ } };
    try {
      temporalWorkers.createVirtual({ selfCheck: true, id: name, record: { ...(record || {}), name, model }, model, observe: safeObserve });
      created = true;
    } catch (e) { return fail('unavailable', e && e.message ? e.message : 'The check agent could not be set up.'); }
    let text;
    try {
      text = await consultViaHubNow(name, String(prompt || ''), name, null, 'hub', {
        temporal: true, signal: ac.signal,
        bodyExtra: { ephemeral: true, exclude_tools: temporalWorkers.gatewayExcludesFor('full') },   // the agent-keyed allow-list in streamViaGateway does the real cut
      });
    } catch (e) {
      if (timedOut) return fail('timeout', `The check turn took longer than ${limit}.`);
      const pc = e && e.pacing;
      const why = (pc && pc.help) || (e && e.message) || 'the model or its provider failed';
      return fail('model', String(why).slice(0, 300));
    }
    if (timedOut) return fail('timeout', `The check turn took longer than ${limit}.`);
    const reply = String(text == null ? '' : text);
    const halted = hubHalt.getHubHalt().refusal();
    if (halted || reply.startsWith('[HUB HALTED]')) return fail('halted', halted || reply.slice(0, 300));
    if (ac.signal.aborted || isStoppedResult(reply) || reply === '(stopped by user)') return fail('unavailable', 'The check turn was stopped before it finished.');
    if (reply.startsWith('[AGENT BUSY]')) return fail('unavailable', 'The check agent was busy, so the turn did not run.');
    if (reply.startsWith('[STAND-IN FAILED]') || reply.startsWith('[FAILED]') || reply.startsWith('[TRANSIENT FAILURE]')) return fail('model', reply.slice(0, 300));
    if (reply === '(no response)') return fail('unavailable', 'Your Maestro gave no answer (it may be paused after a restore).');
    return { reply, error: null, errorKind: null };
  } catch (e) {
    return fail('unavailable', e && e.message ? e.message : 'The check turn failed.');
  } finally {
    clearTimeout(timer);
    if (signal) { try { signal.removeEventListener('abort', onOuter); } catch {} }
    if (created) {
      // A turn still running (timeout, stop) is stopped first, so it never carries on as an ordinary worker with no record.
      if (ac.signal.aborted) {
        try { cancelWorker(name, { admin: true }); } catch {}
        for (let i = 0; i < 50 && [...turnLinks.values()].some(l => l.agent === name); i++) await new Promise(r => setTimeout(r, 100));
      }
      temporalWorkers.releaseVirtual(name);
    }
  }
}

/**
 * The HTTP answer to POST /api/chat/interject for a handleInterjection result: 400 for a refusal, and for a success (200) the mark that
 * it starts no turn: the header X-Turn-None: 1 and noNewTurn: true in the body (never an X-Turn-Id). A page never binds a voice
 * fragment to some other turn because of it.
 */
function answerInterjection(res, result) {
  const ok = !!(result && result.success);
  res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json', ...(ok ? NO_TURN_HEADERS : {}) });
  res.end(JSON.stringify(ok ? { ...result, noNewTurn: true } : result));
}

// ── Exports ─────────────────────────────────────────────────────────────

module.exports = {
  researchStatusFor, researchActiveRuns, researchTaskRuns,
  researchRunAgent, researchEventVisible, researchStop, researchUpgrade, researchCapsToday, researchAgentCaps,
  handOffNextStep,
  codexUltraFallback,
  originFromMemberAgent,
  memberWorkerModels, workerCatalogTextFor,
  runSelfCheckTurn,
  __selfcheck: { turnAgentRecord, leadFor, agentEffort, ownerOfAgent, observeResult, observedToolName, selfCheckResultHooks, selfCheckOnlyTools, buildHandsMcpServer, gate },
  postHubTurn,
  startHubTurn,
  startBuildTeam, teamModelFacts, buildTeamRuns, startTeamSetup, teamSetupRuns,
  startOptimizeTeam, optimizeTeamRuns, researchKeptOnBox, handOffRecordsNow,
  __teamPlan: { featureGuideOffered, runFeatureGuide, runTeamPlan, runTeamSet, runModelOffer, runBehaviourSwitch, runConnectorAccess, inTeamSetupTurn, getTeamPlanSvc, connectorAccessOffered, ownerTurnAgents, accountlessOwnerTypedAgents, cleanChecklist, agentAskArgs, netShareOffered, runNetShare, netShareSpecFor, netShareZodShape },
  mayStartTurnFor,
  resumeFollowUpNudges, flushFollowUps,   // server.js start-up and gracefulShutdown
  resumeHeldInterjections,   // server.js start-up: messages held during a compression a restart cut off
  __compactionQueue: { deliverRestartHeldAfterReopen, holdDuringRestart, ackCarriedHeld, carriedAcker, carriedSettler, carriedAckAttempts: () => CARRIED_ACK_ATTEMPTS, heldAgentsNow: () => heldAgents, heldPutBacksNow: () => heldPutBacks, restartHeldCopy, sentAlready, deliveredHeldIdsFor, keepHeldProofLines, reconcileHeldInflight, heldReconcileRetriesNow: () => heldReconcileRetries, heldReconcileLimits: () => ({ firstMs: HELD_RECONCILE_MS, maxMs: HELD_RECONCILE_MAX_MS, alertMs: HELD_RECONCILE_ALERT_MS, healthId: HELD_HEALTH_ID, words: HELD_HEALTH_WORDS }), NEW_SESSION_BUSY_WORDS, RESTART_HELD_MAX, compactionTurnTokens, compressing, onCompactionBoundary, deliverHeldInterjections, stashQueuedInterjections, queueInterjection, drainInterjections, interjectionQueues, ownerWaiters },
  runModuleTurn, moduleSdkOverrides, clientOptionsFor, moduleTurnHistoryBlock, __moduleTurn: { buildAllTools, buildHubMcpServer },   // a module's agent turn (lib/module-turns)
  runNetTurn, handleNetTurn, netTurnModelName: netRules.netTurnModelName,   // a turn started over a link (lib/net/rules)
  formatRecall, recallFor,
  __forOwner: { handleForOwner, forOwnerMarks, FOR_OWNER_DESC, getWorkspaceTools, requestAgentOffered },
  __askBack: { run: runAskBack, offered: askBackOffered, answerPrep: askBackAnswerPrep, timedOut: askBackTimedOut, store: () => askBackLib.getStore(), lib: askBackLib },   // ask back (test/consult-ask-back*)
  __consult: { consultAllowed, mayStartTurnFor, describeAgents, standInFor, consultViaHub, peerAgents, teamGuidanceTextFor, askLeadTextFor, hubBriefTextFor },   // who may reach whom (test/isolated-agents)
  __followUps: { handOffTurnAgents, workPracticesTextFor, followUpsOffered, handleFollowUps, followUpNudge, resumeFollowUpNudges, retryFollowUpSave, flushFollowUps, ownerReportFor, getHandOffRunner, wakeAgent, startHubTurn, getJobRunner, runHandOffTool, followUpStore },
  __settingsTool: { settingsToolOffered, runChangeSetting, runLocalModel, cleanChange, runAskUser, turnRegistry, noteToolForSettings, noteTokenInterjection, wrapToolHandlersForSettings, agentActorFor, emitSettingsChanged, buildHubMcpServer },
  reasoningHiddenTokens,   // the reasoning tokens a usage reports (the "reasoned but not shared" line; tests)
  callUsageFallback,   // usage of a call the provider reported none for (tests)
  activityForSave, paragraphAfterTool, metaForPiece, activityMeta, adaptiveThinking,   // saved replies keep their tool calls and reasoning; which Claude models think adaptively (tests)
  getAgentRequests: () => agentRequests,
  getPacing: () => pacing,
  getApprovals: () => approvals,
  getLedger: () => ledger,
  getCompaction: () => compaction,
  getTranscript: () => transcript,
  getAllowances: () => allowances,
  getEffectivePolicy: async (name) => { const a = (await getAgents()).find(x => x.name === name); if (!a) return null; const pf = toolPolicy.policyFor(a, { isWalletAgent: (n) => { try { return walletTools.isWalletAgent(n); } catch { return false; } }, isMemberOwned: (ag) => !!(ag && ag.owner && !adminIdSet().has(String(ag.owner))) }); return { agent: name, ...pf, allowances: pf.allowances || { scratch: null, envPaths: {}, appendFiles: [] }, overrides: (a.policy && a.policy.overrides) || {}, extraRoots: (a.policy && a.policy.roots) || [] }; },
  getJobRunner,
  getScheduledTasks,
  getHandOffRunner,
  startResearch,
  appendConversationLog,
  handleChatStream,
  handleChat,
  handleAskResponse,
  askStepUpGate,
  __mailCard: { mailSendCtx, mailCardPerson, mailCardPersonName, MAIL_CARD_WAIT_MS },   // tests: who answers an agent's email card, and how long it waits
  __askUser: { runAskUser, buildHubMcpServer, pendingQuestions, questionAgents, ASK_USER_TIMEOUT_MS, ASK_USER_UNAVAILABLE, appendConversationLog, pendingToolConfirms },
  forgetAgent,
  getConversation,
  __convlog: { sweepTrimLeftovers },
  __projects: { researchReportRuns, typedTurnKeyOf, spawnTitleOf, clearWaitingFor, mailboxProjectOf, turnPersonKeyOf, resumeProjectArgs, mayContinueHandOff },   // lib/projects lineage (tests)
  __turn: { sendSSE, makeChunk, turnRegistry, pendingToolConfirms, setTestStreamer: (fn) => { testStreamer = fn; }, turnLinks, createTurnLink, pendingConsults, stoppedWorkers, isStoppedResult, stoppedText, ownerWaiters, drainConsultQueue, pausedForOwner, activeResponses, handOffTurnAgents, resetOwnerStarted: () => { ownerStarted.clear(); ownerStartedLoaded = false; ownerStartedUnusable = false; ownerStartedRetryAt = 0; }, ownerStartedRetryNow: () => { ownerStartedRetryAt = 0; }, ownerStartedUnusable: () => ownerStartedUnusable },
  __allowances: { scratchEnvFn, allowancesPromptText },
  __cache: { annotateForContext, stableTrim, stampLabel, CACHE_TRIM_STEP },
  handleInterjection, answerInterjection,
  haltHub,
  resumeHub,
  stopStatus,
  handleAlert,
  ensureAlertSecret,
  ALERT_IDS,
  ALERT_SECRET_FILE,
  resolveToolConfirm,
  stopAgentTurn,
  getAgentStatuses,
  statusExtras,
  getResearchRunner, runProjectTool, projectGuidanceFor,
  turnRegistry, personTurnsNow, workerAttributionFor, turnProjectOf, projectForWork, projectAtTurnStart, pendingQuestionsNow, pendingToolConfirmsNow, pendingApprovalsNow, consultTurnsNow, consultQueueNow, ownerWaitersNow, agentActivityNow,
  isTurnDetached, handOffOfTurn,
  cancelWorker,
  getActiveWorkers,
  isAgentActive, turnActive,
  ownerWaitersFor, ownerSentTs, takeoverConsultation,
  codexInUse,
  wakeAgent,
  loadConversationLog,
  buildHandsMcpServer, memberWebRefusedIn, searchBothApplies, withSearchBoth, SEARCH_BOTH_TOOLS, handsForTurn, raceStop, holdConsultForCall, voiceGateKind, VOICE_NOTE, VOICE_CALL_NOTE, workerEndLogLine, __voiceFace: { faceMoodFor, voiceStripFor, voiceNoteFor, createVoiceMood },
  clearConversationLog,
  clearConversation,
  flushActiveResponses,
  consultViaHub,
  runTigerTeam,
  runRoundtable,
  continueTigerTeam,
  resumeTigerTeam,
  getTigerTeamState,
  reconstituteTigerTeam,
  stopTigerTeam,
  listTigerTeams,
  updateTigerTeamParticipants,
  activeTigerTeams,
};

// MyMaestroNet (lib/net/tasks.js): follow-up and abort by task, busy and person-waiting questions, and an in-process net turn.
module.exports.__net = {
  deliverFollowUp: netDeliverFollowUp,
  abortTask: netAbortTask,
  activeTurn: netActiveTurn,
  isBusy: (agent) => isAgentActive(agent),
  personWaiting: (agent) => ownerWaitersFor(agent) > 0,
  onCall: (agent) => { try { return voiceCall.onCall(agent) === true; } catch { return true; } },   // on a live voice call: a net task waits (fails closed)
  // which client runs the agent's model: net turns run on 'gateway' and 'claude'; a 'codex' agent needs a serving model in its share
  modelOf: (agent) => getAgentModel(agent),   // the model a net turn would run on (the spend reservation prices it)
  routeOf: async (agent) => { const m = await getAgentModel(agent); return codexCli.isCodexCliModel(m) ? 'codex' : isClaudeSdkModel(m) ? 'claude' : 'gateway'; },
  startNetTurn,
};
// The task API takes its dependencies here; a missing module (net not built or not installed) is nothing: it is lazy, never throws,
// and opens no database (tasks.js opens its file only in init(), called by server.js when net is on).
try { const netTasks = require('./net/tasks'); if (netTasks && typeof netTasks.configure === 'function') netTasks.configure(module.exports.__net); } catch { /* net is not available */ }

function isTurnDetached(agentName) {
  return !!turnRegistry.get(agentName)?.detached;
}

/** Abort an agent's running turn (the Stop button). Also denies any tool confirm it is waiting on. */
function stopAgentTurn(agent, opts = {}) {
  const t = turnRegistry.get(agent);
  // A Stop bound to a turn (a page's press): opts.turnId = the exact turn the page saw; it never ends a different or a later one.
  // No time guess stands in for an id. Without an id (callers inside the hub, an old cached page) the turn running now stops.
  const wantId = typeof opts.turnId === 'string' && opts.turnId ? opts.turnId : null;
  if (wantId) {
    if (!t) return { ok: true, stopped: false, reason: 'ended', message: 'That reply had already finished.' };
    if (t.turnId !== wantId) return { ok: true, stopped: false, reason: 'other-turn', message: 'That reply had already finished.' };
  }
  if (!t) return { ok: false, error: 'not running' };
  console.log(`[chat] ${agent}: stop requested (turn ${t.turnId}${t.detached ? ', detached' : ''})`);
  for (const [id, p] of pendingToolConfirms) if (p.agent === agent) { pendingToolConfirms.delete(id); p.resolve(false); }
  try { approvals.cancelFor(agent); } catch {}
  const own = turnLinks.get(t.abortController);
  if (own && own.workerId && !opts.pausedForOwner) noteStoppedWorker(own.workerId);   // a consulted turn: its caller hears it was stopped (not when the owner only paused it: takeoverConsultation)
  t.abortController.abort();
  // Everything this turn started stops with it: its consultations and workers (and theirs), and the requests it queued
  // for busy agents.
  const children = stopChildTurns(agent, t.turnId);
  let dropped = 0;
  try { dropped = consultQueue.getConsultQueue().cancelFrom(agent, { turnId: t.turnId, sinceTs: Date.parse(t.startedAt) || 0, onCancel: (job) => noteStoppedWorker(`queued-${job.id}`) }); } catch (e) { console.error(`[chat] ${agent}: queued requests not dropped: ${e.message}`); }
  if (children || dropped) console.log(`[chat] ${agent}: stop reached ${children} turn(s) it started${dropped ? `, dropped ${dropped} queued request(s)` : ''}`);
  return { ok: true, stopped: true, turnId: t.turnId, ...(children ? { children } : {}), ...(dropped ? { droppedQueued: dropped } : {}) };
}

/**
 * Kill switch. Sets the persistent flag FIRST (so nothing new starts while we tear down), then aborts every running turn
 * (registered and ephemeral), tiger teams, pending tool confirms and detached jobs, then announces it on /api/events (push follows).
 */
let lastStop = null;   // what the last Stop all agents stopped (lists, in memory; the counts are also in the halt file)

/** Journal a Stop or Resume (who, when, why; not restorable) around the change to the halt file. A journal that cannot be
 *  written never blocks the emergency stop or the resume: the change is made and the problem logged. */
function journalHaltChange(to, why, actor, change) {
  const h = hubHalt.getHubHalt();
  const was = h.isHalted();
  if ((to === 'stopped') === was) return change();   // nothing changes: nothing to journal
  const who = actor && typeof actor === 'object' ? actor : settingsJournal.current();
  let ran = false;
  try {
    return settingsJournal.withActor({ ...who, why: why || (to === 'stopped' ? 'stopped all agents' : 'resumed all agents') }, () =>
      settingsJournal.journaledWrite(h.file, [{ key: 'prefs.hub.halt.state', before: was ? 'stopped' : 'running', after: to }], () => { ran = true; return change(); }));
  } catch (e) {
    if (ran) throw e;
    console.error(`[halt] journal line not written: ${e.message}`);
    return change();
  }
}

function haltHub(reason, deps = {}) {
  const flag = journalHaltChange('stopped', reason, deps.actor, () => hubHalt.getHubHalt().halt(reason, deps.by)) || hubHalt.getHubHalt().status();
  const stop = deps.stopAgentTurn || stopAgentTurn;
  const stoppedAgents = [];
  for (const agent of [...turnRegistry.keys()]) {
    try { if (stop(agent)?.ok !== false) stoppedAgents.push(agent); } catch (e) { console.error(`[halt] stop ${agent} failed: ${e.message}`); }
  }
  let stoppedWorkers = 0;
  const workerNames = [];
  for (const ac of [...ephemeralTurns]) { try { ac.abort(); stoppedWorkers++; workerNames.push(String(ac.label || ac.workerId || 'a temporary worker')); } catch {} }
  try { (deps.stopTigerTeam || stopTigerTeam)(null, 'halt'); } catch (e) { console.error(`[halt] tiger teams: ${e.message}`); }
  for (const [id, p] of [...pendingToolConfirms]) { pendingToolConfirms.delete(id); try { p.resolve(false); } catch {} }
  let cancelledJobs = [];
  let jobInfo = [];
  let researchStopped = [];
  try {
    const runner = deps.jobRunner || getJobRunner();
    let before = [];
    try { if (typeof runner.list === 'function') before = runner.list(null) || []; } catch { /* names only */ }
    cancelledJobs = runner.cancelAll({ exceptKeep: true }) || [];
    jobInfo = cancelledJobs.map((id) => { const j = before.find((x) => x.id === id); return { id, name: j ? j.name : null, owner: j ? j.owner : null }; });
  } catch (e) { console.error(`[halt] jobs: ${e.message}`); }
  try { researchStopped = (deps.researchRunner || getResearchRunner()).stopAll({ by: 'halt' }) || []; } catch (e) { console.error(`[halt] research: ${e.message}`); }
  console.log(`[halt] hub halted${flag.reason ? ` (${flag.reason})` : ''}: ${stoppedAgents.length} turn(s), ${stoppedWorkers} worker(s), ${cancelledJobs.length} job(s), ${researchStopped.length} research run(s) stopped`);
  if (!flag.already) hubEvents.events.publish('hub_halted', { at: flag.at, reason: flag.reason });
  // After a restart the halt file still holds the counts of the first Stop: a new Stop adds to them instead of overwriting them.
  const priorCounts = flag.already && !lastStop && flag.counts && typeof flag.counts === 'object' ? flag.counts : null;
  if (!flag.already || !lastStop) lastStop = { agents: stoppedAgents, workers: workerNames, jobs: jobInfo, research: researchStopped, ...(priorCounts ? { prior: priorCounts } : {}) };
  else lastStop = { agents: [...new Set([...lastStop.agents, ...stoppedAgents])], workers: [...lastStop.workers, ...workerNames], jobs: [...lastStop.jobs, ...jobInfo], research: [...lastStop.research, ...researchStopped], ...(lastStop.prior ? { prior: lastStop.prior } : {}) };
  const pc = lastStop.prior || {};
  try { hubHalt.getHubHalt().setCounts({ agents: (pc.agents || 0) + lastStop.agents.length, workers: (pc.workers || 0) + lastStop.workers.length, jobs: (pc.jobs || 0) + lastStop.jobs.length, research: (pc.research || 0) + lastStop.research.length }); } catch (e) { console.error(`[halt] counts: ${e.message}`); }
  return { halted: true, at: flag.at, reason: flag.reason, already: !!flag.already, stoppedAgents, stoppedWorkers, cancelledJobs, stopped: { agents: stoppedAgents, workers: workerNames, jobs: jobInfo, research: researchStopped } };
}

function resumeHub(deps = {}) {
  const r = journalHaltChange('running', deps.reason, deps.actor, () => hubHalt.getHubHalt().resume());
  let released = 0;
  if (r.was) {
    try { released = (deps.scheduledTasks || getScheduledTasks()).release() || 0; } catch (e) { console.error(`[halt] held tasks: ${e.message}`); }
    // Everything else that now wakes an agent (job notices, the consult queue) joins the same one-at-a-time, 30 s pace (lib/resume-pacer).
    try {
      const pacer = deps.pacer || resumePacer();
      const ids = [];
      try { ids.push(...(deps.jobRunner || getJobRunner()).pendingIds()); } catch { /* no job runner */ }
      try { ids.push(...consultQueue.getConsultQueue().ids()); } catch { /* no queue */ }
      pacer.add(ids);   // by id: only these items are paced
    } catch (e) { console.error(`[halt] resume pacer: ${e.message}`); }
    hubEvents.events.publish('hub_resumed', { at: new Date().toISOString() });
  }
  console.log(`[halt] hub resumed${r.was ? '' : ' (was not halted)'}${released ? `, ${released} held task(s) will run` : ''}`);
  lastStop = null;
  drainConsultQueue();
  return { halted: false, was: r.was, released };
}

/** What Stop all agents did and what is left: the panel's read (GET /api/hub/stop-status). */
function stopStatus(deps = {}) {
  const flag = hubHalt.getHubHalt().status();
  const out = {
    halted: !!flag.halted, at: flag.at || null, reason: flag.reason || null, by: flag.by || null,
    stopped: { agents: [], workers: [], jobs: [], research: [] },
    finishing: { jobs: [], turns: [], research: [] },
    waiting: { scheduled: [], tasksMd: 0 },
    kept: { jobs: [] },
  };
  if (!flag.halted) return out;
  if (lastStop) out.stopped = { agents: [...lastStop.agents], workers: [...lastStop.workers], jobs: [...lastStop.jobs], research: [...lastStop.research] };
  if (lastStop && lastStop.prior) out.counts = lastStop.prior;   // stopped before a restart: only the counts of that earlier stop are kept
  else if (!lastStop && flag.counts) out.counts = flag.counts;   // after a restart only the counts are kept
  try {
    const v = (deps.jobRunner || getJobRunner()).haltView();
    out.finishing.jobs = v.cancelling; out.kept.jobs = v.kept;
  } catch { /* no job runner */ }
  try { out.finishing.turns = [...turnRegistry.keys()]; } catch { /* none */ }
  // a research run that is delivering its report finishes writing: it is not stopped, so it is listed here
  try { out.finishing.research = ((deps.researchRunner || getResearchRunner()).listActive() || []).filter((r) => r.state === 'delivering').map((r) => ({ id: r.id, agent: r.agent })); } catch { /* none */ }
  try { out.waiting.scheduled = (deps.scheduledTasks || getScheduledTasks()).heldList(); } catch { /* none */ }
  try { out.waiting.tasksMd = (deps.schedulerStatus || require('./scheduler').getSchedulerStatus)().pausedWhileStopped || 0; } catch { /* none */ }
  return out;
}

/**
 * Extra status-feed fields for one name (pure): a temporary worker / capacity stand-in (a virtual id, or a "tw-" id already
 * released) gets { worker, parent (root parent or null), label, model }; any other name is a named agent (the agent list is
 * cached, so a new agent may not be in it yet): one running a consultation gets { consultedBy }; else {}.
 */
function statusExtras(name, { getVirtual = () => null, turn = null } = {}) {
  const v = getVirtual(name);
  if (v) {
    let parent = v.parent ? String(v.parent) : null;
    for (let i = 0; i < 5 && parent; i++) {
      const pv = getVirtual(parent);
      if (!pv) break;
      parent = pv.parent ? String(pv.parent) : null;
    }
    return { worker: true, parent, label: String(v.label || ''), model: String(v.model || '') };
  }
  if (/^tw-/.test(String(name))) return { worker: true, parent: null, label: '', model: '' };
  const o = turn && turn.origin;
  if (o && o.kind === 'team_setup' && turn.teamSetupTrusted === true) return { settingUpTeams: true };   // the lead's turn that is setting up teams for the whole install
  if (o && o.kind === 'build_team' && turn.buildTeamTrusted === true && typeof o.for === 'string' && o.for) return { buildingTeamFor: o.for };   // the lead's turn that is building a team for this main agent
  if (o && o.kind === 'optimize_team' && turn.optimizeTeamTrusted === true && typeof o.for === 'string' && o.for) return { reviewingTeamFor: o.for };   // the turn that is reviewing this main agent's team
  if (o && o.kind === 'consultation' && typeof o.from === 'string' && o.from) return { consultedBy: o.from };
  // the agent is tidying its memory (a compression run, its idle gaps included): a person's message waits for the run's end
  if (compressing(name)) return { hubTurn: { kind: 'compaction', from: null } };
  // any other turn the hub started (hand-off, job notice, schedule...): the page queues a person's message behind it. (An untrusted team-building origin above reports {} as before.)
  if (o && !personTyped(o) && o.kind !== 'consultation' && o.kind !== 'build_team' && o.kind !== 'team_setup' && o.kind !== 'optimize_team') return { hubTurn: { kind: String(o.kind), from: typeof o.from === 'string' && o.from ? o.from : null } };
  return {};
}

const offerPendingFor = (name, leadName) => !!leadName && name === leadName;
/** Live per-agent picture { <name>: {busy, busySince, activity, pendingQuestion, + statusExtras} }: every known agent (10 s cached list) plus any busy one. */
function getAgentStatuses() {
  const out = {};
  const asking = new Set(questionAgents.values());
  let known = [];
  try { known = require('./agents').getAgentsSync().map(a => a.name); } catch {}
  const pending = new Set([...known, ...turnRegistry.keys(), ...pendingChatRequests, ...activeResponses.keys(), ...asking]);
  let leadNow = null;   // the lead that shows the Set up teams offer while it is pending (admins only: access.redactCaller drops it for members)
  try { const ag = require('./agents'), all = ag.getAgentsSync() || [], leads = ag.ownerLeadNames(all), pref = ag.defaultLeadAgent(all); if (leads.length && getTeamSetupSvc().offerState(all) === 'pending') leadNow = leads.includes(pref) ? pref : leads[0]; } catch {}
  let background = new Map();   // background work per named agent (lib/background-work); never a reason to fail the feed
  try { background = require('./background-work').getBackgroundWork().counts(); } catch {}
  for (const name of pending) {
    const t = turnRegistry.get(name);
    const busy = !!t || pendingChatRequests.has(name) || activeResponses.has(name) || compressing(name);   // a compression run's idle gaps count as busy (isAgentActive)
    const startTs = activeResponses.get(name)?.startTs;
    out[name] = {
      busy,
      ...(t && t.turnId ? { turnId: t.turnId } : {}),   // the running turn's id: a page that missed turn_start reads it here, so its Stop names the exact turn
      busySince: t ? t.startedAt : busy ? new Date(startTs || Date.now()).toISOString() : null,
      activity: t ? hubEvents.activityOf(t.origin) : busy ? 'working' : null,
      pendingQuestion: asking.has(name),
      ...([...questionAgents].some(([rid, a]) => a === name && pendingQuestions.get(rid)?.adminOnly === true) ? { adminQuestion: true } : {}),   // (a member's view hides it: access.redactCaller)
      ...(offerPendingFor(name, leadNow) ? { offerPending: true } : {}),
      ...statusExtras(name, { getVirtual: (n) => temporalWorkers.getVirtual(n), turn: t }),
    };
    if (!out[name].worker && !/^tw-/.test(name) && background.get(name) > 0) out[name].background = background.get(name);
  }
  // agents shared by a linked install: busy (its own turn here, or busy over there), offline (link down or paused) and the marker
  try {
    watchLinkedAgents();
    const la = linkedAgentsLib();
    for (const rec of ((la && la.list()) || [])) {
      if (!rec || !rec.name || !rec.linked) continue;
      const e = linkedStatusEntry(rec);
      out[rec.name] = { busy: false, busySince: null, activity: null, pendingQuestion: false, ...(out[rec.name] || {}), ...e, busy: e.busy };
      if (e.busy && !out[rec.name].busySince) out[rec.name].busySince = new Date().toISOString();
      if (e.busy && !out[rec.name].activity) out[rec.name].activity = linkedTurns.has(rec.name) ? 'waiting for ' + ((rec.linked && rec.linked.peer) || 'the other install') : 'busy on ' + ((rec.linked && rec.linked.peer) || 'the other install');
    }
  } catch { /* the status map is never lost to a linked agent */ }
  return out;
}

hubEvents.events.setStatusProvider(() => getAgentStatuses());
hubEvents.events.setTeamTurnCheck((agent) => { const t = turnRegistry.get(agent); return !!(t && t.origin && ['build_team', 'team_setup', 'optimize_team'].includes(t.origin.kind)); });
hubEvents.events.setHaltProvider(() => hubHalt.getHubHalt().status());
hubEvents.events.setPacingProvider(() => pacing.status());
hubEvents.events.setApprovalsProvider(() => approvals.list());

/**
 * Check if an agent currently has an active response in progress.
 */
function isAgentActive(agentName) {
  return turnActive(agentName) || compressing(agentName);
}

/** A turn of this agent is running or being admitted (the raw check; compression's own waits use it). */
function turnActive(agentName) {
  return pendingChatRequests.has(agentName) || activeResponses.has(agentName) || linkedTurns.has(agentName);
}

/** True between compaction_start and compaction_end of this agent's compression run, idle gaps included. */
function compressing(agentName) {
  try { return !!(compaction && typeof compaction.isRunning === 'function' && compaction.isRunning(agentName)); } catch { return false; }
}

/** The name a person sees for an agent (its display name when it has one). */
function agentDisplayName(agentName) {
  try { const a = (require('./agents').getAgentsSync() || []).find(x => x && x.name === agentName); if (a && a.display) return String(a.display); } catch { /* the plain name */ }
  return String(agentName);
}

// Agents that may have items held for a memory tidying in the next-turn store (a hint: the store itself decides).
const heldAgents = new Set();
const HELD_MESSAGE = 'Messages for you arrived while you were tidying your memory. They are above; answer them now.';
const HELD_ORIGIN = { kind: 'task', from: 'hub', label: 'messages held during memory tidying' };
const RESTART_HELD_MESSAGE = 'Messages for you arrived while your Maestro restarted for an update. They are above; answer them now.';
const RESTART_HELD_ORIGIN = { kind: 'task', from: 'hub', label: 'messages held during a restart' };   // wakeAgent's meta.answersPerson marks it (below)
const isHeldItem = (i) => !!i && (i.heldFor === 'compaction' || i.heldFor === 'restart');

/**
 * A turn that took carried items (takeUndelivered) has saved its reply to the agent's conversation log: the held ones among them
 * leave the store's in-flight list. Until then a process that dies has them put back at its next start (restoreInflight).
 * Before the write, a person's 'restart' item with a client_id gets its receipt (idempotent), so a retry of it stays already_sent
 * once the item has left the store; a receipt that cannot be written keeps the items in flight (the in-flight copy answers instead).
 * Returns true when they are acknowledged (or there was nothing to acknowledge); never throws: false leaves them in flight
 * (put back at the next start, restoreInflight) and the caller may try again.
 */
function ackCarriedHeld(agent, carried) {
  try {
    const held = (Array.isArray(carried) ? carried : []).filter(isHeldItem);
    if (!held.length) return true;
    if (!ensureHeldReceipts(agent, held)) throw new Error('the receipt of a held message could not be written');
    sdkInterject.ackDelivered(agent, held);
    return true;
  } catch (e) { console.error(`[interject] ${agent}: could not mark carried held messages delivered: ${e && e.message}`); return false; }
}
/**
 * The metadata of a reply save of a turn that carried held items: once the model received them, their ids go in the same line as
 * the reply (deliveredHeldIds), so a process that dies before the acknowledgement write leaves proof that they were delivered
 * (restoreInflight reads it at the next start). Unchanged otherwise.
 */
function withDeliveredHeld(meta, settle, received) {
  if (!received || !settle || !Array.isArray(settle.heldIds) || !settle.heldIds.length) return meta;
  return { ...(meta || {}), deliveredHeldIds: settle.heldIds.slice() };
}
/**
 * Calls onLine(text) for each line of a file, read in chunks (never the whole file in memory); onLine returning true stops early.
 * A missing file (ENOENT) has no lines; any other error (EISDIR, EACCES, I/O) throws.
 */
function eachFileLine(file, onLine) {
  let fd;
  try { fd = fs.openSync(file, 'r'); }
  catch (e) { if (e && e.code === 'ENOENT') return; throw e; }
  try {
    const buf = Buffer.alloc(64 * 1024);
    let rest = Buffer.alloc(0);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      let chunk = rest.length ? Buffer.concat([rest, buf.subarray(0, n)]) : buf.subarray(0, n);
      let start = 0;
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, start)) {
        if (onLine(chunk.toString('utf8', start, i)) === true) return;
        start = i + 1;
      }
      rest = Buffer.from(chunk.subarray(start));
    }
    if (rest.length) onLine(rest.toString('utf8'));
  } finally { fs.closeSync(fd); }
}
/** The delivered held ids a log line records (only lines that mention deliveredHeldIds are parsed). */
function heldIdsOfLine(text) {
  if (!text || !text.includes('"deliveredHeldIds"')) return [];
  let e;
  try { e = JSON.parse(text); } catch { return []; }
  return e && Array.isArray(e.deliveredHeldIds) ? e.deliveredHeldIds.filter(id => typeof id === 'string' && id) : [];
}
/**
 * Start-up: the held ids the agent's WHOLE retained conversation log records as delivered, read line by line; with wantedIds it
 * stops as soon as every one of them was found. No log (ENOENT): none found (an empty Set). A log that cannot be read THROWS:
 * unknown, so restoreInflight leaves the items in flight instead of delivering them again.
 */
function deliveredHeldIdsFor(agent, wantedIds = null, convDir = CONV_DIR) {
  const ids = new Set();
  const wanted = Array.isArray(wantedIds) && wantedIds.length ? new Set(wantedIds) : null;
  let left = wanted ? wanted.size : Infinity;
  eachFileLine(path.join(convDir, `${agent}.jsonl`), (text) => {
    for (const id of heldIdsOfLine(text)) {
      if (ids.has(id)) continue;
      ids.add(id);
      if (wanted && wanted.has(id)) left--;
    }
    return left <= 0;
  });
  return ids;
}
/** Once per turn: ackCarriedHeld the first time the turn's reply is saved (a failed write is tried again at the next call). */
function carriedAcker(agent, carried) {
  let done = !(Array.isArray(carried) && carried.some(isHeldItem));
  return () => { if (done) return true; if (ackCarriedHeld(agent, carried)) done = true; return done; };
}

const CARRIED_ACK_ATTEMPTS = 3;      // acknowledgement writes per turn: at the saves and at the end, together
const CARRIED_ACK_RETRY_MS = 200;    // between the attempts left at the end of the turn
/**
 * The items one turn took from the next-turn store (takeUndelivered), settled exactly once when the turn ends:
 *   ack()             at each save of the reply: one acknowledgement attempt (ackCarriedHeld); true once acknowledged
 *   settle(received)  at the end: when the model received the prompt (the turn's own signal), the held ones are acknowledged
 *                     (the attempts left, a short pause between them; still failing: logged, left in flight for the next start);
 *                     otherwise all of them go back to the store (putBack) and a delivery is scheduled for the agent.
 * acked turns true only after a write succeeded. Every stream path (gateway, Claude SDK, Codex) uses one; handleChatStreamReserved
 * settles it as not received when the turn threw before its own end (a failure while it was set up).
 */
function carriedSettler(agent, carried, { retryMs = CARRIED_ACK_RETRY_MS } = {}) {
  const items = Array.isArray(carried) ? carried.slice() : [];
  const held = items.filter(isHeldItem);
  const s = {
    items, attempts: 0, acked: held.length === 0, settled: items.length === 0, outcome: items.length === 0 ? 'none' : null,
    heldIds: held.map(i => i.id).filter(id => typeof id === 'string' && id),   // saved with the reply (deliveredHeldIds): the durable proof of delivery
    received: false,   // set by the stream path the moment the model received the prompt (read when the caller settles a turn that threw)
    ack() {
      if (s.acked) return true;
      if (s.attempts >= CARRIED_ACK_ATTEMPTS) return false;
      s.attempts++;
      if (ackCarriedHeld(agent, held)) s.acked = true;
      return s.acked;
    },
    async settle(received) {
      if (s.settled) return s.outcome;
      s.settled = true;
      if (received || (held.length && s.acked)) {
        while (!s.acked && s.attempts < CARRIED_ACK_ATTEMPTS) {
          if (s.attempts > 0 && retryMs > 0) await new Promise(r => { const t = setTimeout(r, retryMs); if (t.unref) t.unref(); });
          s.ack();
        }
        if (!s.acked) console.error(`[interject] ${agent}: ${held.length} held message(s) this turn delivered could not be marked delivered after ${CARRIED_ACK_ATTEMPTS} tries; left in flight (put back at the next start)`);
        s.outcome = s.acked ? 'acked' : 'inflight';
        return s.outcome;
      }
      try {
        sdkInterject.putBack(agent, items);
        console.log(`[interject] ${items.length} carried interjection(s) for ${agent} put back: the turn ended before the model received them`);
        s.outcome = 'put_back';
      } catch (e) {
        console.error(`[interject] could not put back carried interjections for ${agent}: ${e && e.message}`);
        s.outcome = 'inflight';   // the held ones stay in flight: put back at the next start
      }
      if (held.length) { heldAgents.add(agent); notePutBack(agent); }
      scheduleHeldDelivery(agent);   // not stranded: delivered by a turn of its own when the agent is free
      return s.outcome;
    },
  };
  const ack = s.ack;
  s.ack = () => { const was = s.acked; const ok = ack(); if (ok && !was) heldPutBacks.delete(agent); return ok; };
  return s;
}
// Held items put back again and again (a provider that fails before the model gets the prompt): the next delivery turn waits a
// little longer each time (none after the first put-back, then 5 s doubling to 5 min), so a failing agent is not retried in a loop.
const heldPutBacks = new Map();   // agent -> { n, until, timer }
const HELD_BACKOFF_MS = 5000;
const HELD_BACKOFF_MAX_MS = 5 * 60 * 1000;
function notePutBack(agent) {
  const p = heldPutBacks.get(agent) || { n: 0, until: 0, timer: null };
  p.n++;
  p.until = p.n > 1 ? Date.now() + Math.min(HELD_BACKOFF_MAX_MS, HELD_BACKOFF_MS * 2 ** (p.n - 2)) : 0;
  heldPutBacks.set(agent, p);
}
/** In-flight held items a turn of this process took and has not settled yet (the agent keeps its place in heldAgents). */
function inflightHere(agent) {
  try { return sdkInterject.listHeld().some(e => e.agent === agent && e.inflight && e.thisProcess); } catch { return false; }
}

/** Move whatever waits in the agent's in-memory interjection queue into the persisted next-turn store (held for compaction). */
function stashQueuedInterjections(agent) {
  const q = interjectionQueues.get(agent);
  if (!q || q.length === 0) return 0;
  const items = q.splice(0);
  interjectionQueues.delete(agent);
  try { sdkInterject.stashUndelivered(agent, items.map(i => ({ ...i, heldFor: 'compaction' }))); }
  catch (e) { interjectionQueues.set(agent, items.concat(interjectionQueues.get(agent) || [])); throw e; }   // not saved: keep them in memory
  heldAgents.add(agent);
  return items.length;
}

/** After a run: when the agent is free, nobody of the owner waits and items were held for the compression, one turn delivers them. */
function deliverHeldInterjections(agent) {
  try {
    if (isAgentActive(agent) || ownerWaitersFor(agent) > 0) return false;   // that turn's end (or the person's turn) tries again
    if (require('./restart').restartGate.isClosed()) return false;   // the gate refuses new turns; its reopening tries again
    const back = heldPutBacks.get(agent);
    if (back && Date.now() < back.until) {   // put back more than once lately: try again when the pause is over
      if (!back.timer) { back.timer = setTimeout(() => { back.timer = null; scheduleHeldDelivery(agent); }, back.until - Date.now()); if (back.timer.unref) back.timer.unref(); }
      return false;
    }
    let held = [];
    try { held = sdkInterject.peekUndelivered(agent).filter(isHeldItem); } catch { held = []; }
    // A turn already took them. The agent keeps its place while a turn of this process still holds some in flight (unsettled):
    // when that turn puts them back, its own end schedules the delivery again.
    if (!held.length) { if (!inflightHere(agent)) heldAgents.delete(agent); return false; }
    const forRestart = held.some(i => i.heldFor === 'restart');
    // a person's message held during a restart (holdDuringRestart: from is { name, id? } for a person, 'api' for a program): the
    // turn answers them, so the main view shows its reply (answersPerson, the hub's mark, handed to handleChatStream in process);
    // a memory tidying's items are programs' only and stay hidden
    const answersPerson = forRestart && held.some(i => i.heldFor === 'restart' && i.from && typeof i.from === 'object');
    Promise.resolve(wakeAgent(agent, forRestart ? RESTART_HELD_MESSAGE : HELD_MESSAGE, null, { ...(forRestart ? RESTART_HELD_ORIGIN : HELD_ORIGIN), ...(answersPerson ? { answersPerson: true } : {}) })).catch((e) => {
      console.log(`[compaction] ${agent}: the delivery turn for held messages did not start: ${e && e.message}`);   // a 409: another turn started first and carries the items itself
    });
    return true;
  } catch (e) { console.error(`[compaction] ${agent}: delivery of held messages failed: ${e && e.message}`); return false; }
}

/** compaction_start / compaction_end of an agent (onEvent of the compaction module). Each step stands alone. */
function onCompactionBoundary(ev) {
  const agent = ev && ev.agent;
  if (!agent) return;
  if (ev.type === 'compaction_start' || ev.type === 'compaction_active') {
    // Only once the run is really under way (not while it still waits behind a turn: that turn keeps what it is sent).
    if (compressing(agent)) { try { stashQueuedInterjections(agent); } catch (e) { console.error(`[compaction] ${agent}: could not keep queued interjections: ${e && e.message}`); } }
    return;
  }
  try { compactionTurnTokens.delete(agent); } catch { /* none */ }
  try { stashQueuedInterjections(agent); } catch (e) { console.error(`[compaction] ${agent}: could not keep queued interjections: ${e && e.message}`); }
  let released = false;
  try { released = pumpOwnerWaiters(agent) === true; } catch (e) { console.error(`[compaction] ${agent}: owner queue release failed: ${e && e.message}`); }
  // Consultations and their replies that waited for the run: the queues look again now (they also sweep on their own timers).
  try { drainConsultQueue(); } catch { /* its own sweep retries */ }
  try { Promise.resolve(deliverMailboxes()).catch(() => {}); } catch { /* its own sweep retries */ }
  if (released) return;   // the person's message runs first and its turn takes the held items with it (drawn once)
  scheduleHeldDelivery(agent);   // after the compaction's own promise settles
}

/** A delivery attempt for held items on the next tick (the end of a turn, of a run, start-up); never throws. */
function scheduleHeldDelivery(agent) {
  try { const t = setTimeout(() => { try { deliverHeldInterjections(agent); } catch { /* logged inside */ } }, 0); if (t.unref) t.unref(); } catch { /* none */ }
}

const defaultHeldSchedule = (fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; };
// Agents whose earlier-process in-flight items could not be reconciled (their log could not be read): tried again in this process,
// 5 s, 10 s, 20 s ... capped at 30 min, until none of that agent's earlier-process items remain in flight. A key still failing a day
// after its first failure raises one Health item (HELD_HEALTH_ID), and keeps being retried at the cap; it clears when no key is.
const heldReconcileRetries = new Map();   // agent -> { n, timer, since (ms of the first failure) }
const HELD_RECONCILE_MS = 5000;
const HELD_RECONCILE_MAX_MS = 30 * 60 * 1000;
const HELD_RECONCILE_ALERT_MS = 24 * 60 * 60 * 1000;
const HELD_HEALTH_ID = 'health-held-messages';
const HELD_HEALTH_WORDS = Object.freeze({
  title: 'Messages you sent during an update are still waiting',
  detail: 'Your Maestro has not been able to send them for a day. Press Restart your Maestro. If they are still waiting after that, restart the computer.',
  action: 'restart',   // For your review shows a "Restart your Maestro" button (the Settings restart, which asks to confirm)
});
// The retry key of a reconcile of the WHOLE store (its read or write failed, so no agent could be named): never an agent name.
const HELD_RECONCILE_ALL = '\u0000all';
let heldHealthRaised = false;
/** Raises the Health item while any retry key has been failing for a day, clears it otherwise. Never throws. */
function updateHeldHealth(now = Date.now) {
  try {
    const t = now();
    const stuck = [...heldReconcileRetries.values()].some(r => r && Number.isFinite(r.since) && t - r.since >= HELD_RECONCILE_ALERT_MS);
    const health = require('./system-health');
    if (stuck) {
      health.setExternalProblem(HELD_HEALTH_ID, { level: 'warn', ...HELD_HEALTH_WORDS });
      if (!heldHealthRaised) console.error('[interject] held messages could not be checked for a day: raised in Health');
      heldHealthRaised = true;
    } else if (heldHealthRaised || health.listExternalProblems().some(i => i.id === HELD_HEALTH_ID)) {
      health.clearExternalProblem(HELD_HEALTH_ID);
      heldHealthRaised = false;
    }
  } catch { /* Health is a report, never part of the retry */ }
}
// The first-failure time of each retry key is also kept on disk (held-reconcile-since.json next to the store, 0600, written
// tmp+rename), read at start-up: a key still failing after a restart keeps its first failure, so the day before the Health item
// counts from it, across daily restarts. A key that goes through leaves the file; an empty list removes it. A missing or
// unreadable file is no history. Never throws.
const HELD_SINCE_NAME = 'held-reconcile-since.json';
// dirty: the last save failed (e.g. disk full), so the file is behind the map; every scheduled retry pass, and every change of the
// map, tries the save again until it goes through.
const heldSince = { file: null, map: new Map(), dirty: false };   // key -> ms of the first failure, as on disk
function heldSinceFileOf(pendingFile) { return path.join(path.dirname(pendingFile || sdkInterject.PENDING_FILE), HELD_SINCE_NAME); }
function loadHeldSince(pendingFile, { force = false } = {}) {
  const file = heldSinceFileOf(pendingFile);
  if (!force && heldSince.file === file) return heldSince.map;
  const map = new Map();
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (d && typeof d === 'object' && !Array.isArray(d)) for (const [k, v] of Object.entries(d)) if (Number.isFinite(v)) map.set(k, v);
  } catch { /* missing or unreadable: no history */ }
  heldSince.file = file; heldSince.map = map; heldSince.dirty = false;
  return map;
}
/** Writes the map (tmp+rename; an empty map removes the file). Returns true when the file now matches the map; never throws. */
function saveHeldSince() {
  const file = heldSince.file;
  if (!file) return false;
  const ok = writeHeldSinceFile(file);
  heldSince.dirty = !ok;
  return ok;
}
/** Another save when an earlier one failed (a scheduled retry pass). Never throws. */
function retryHeldSinceSave(pendingFile) {
  try { if (heldSince.dirty && heldSince.file === heldSinceFileOf(pendingFile)) saveHeldSince(); } catch { /* a report, never part of the retry */ }
}
function writeHeldSinceFile(file) {
  try {
    if (heldSince.map.size === 0) { try { fs.unlinkSync(file); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; } return true; }
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    try {
      const fd = fs.openSync(tmp, 'w', 0o600);
      try { fs.writeSync(fd, JSON.stringify(Object.fromEntries(heldSince.map))); try { fs.fsyncSync(fd); } catch { /* best effort */ } }
      finally { fs.closeSync(fd); }
      try { fs.chmodSync(tmp, 0o600); } catch { /* kept as created */ }
      fs.renameSync(tmp, file);
    } catch (e) { try { fs.unlinkSync(tmp); } catch { /* none */ } throw e; }
    return true;
  } catch (e) { console.error(`[interject] could not save when held-message checks first failed: ${e && (e.code || e.message)}`); return false; }
}
/** A retry key that went through: its timer and first-failure time go (in memory and on disk). */
function dropHeldRetry(key, now = Date.now, pendingFile = undefined) {
  try {
    const saved = loadHeldSince(pendingFile);
    if (saved.has(key)) { saved.delete(key); saveHeldSince(); }
    else retryHeldSinceSave(pendingFile);
  } catch { /* the file is a report of the retry, never part of it */ }
  const r = heldReconcileRetries.get(key);
  if (!r) return;
  try { if (r.timer) clearTimeout(r.timer); } catch { /* not a timer of ours */ }
  heldReconcileRetries.delete(key);
  updateHeldHealth(now);
}
/**
 * After a whole-store pass that went through: every agent it did not report unknown reconciled fine (or has nothing of an earlier
 * process in flight), so its per-agent retry key goes, on disk (one save) and in memory. HELD_RECONCILE_ALL is the caller's.
 * Never throws.
 */
function pruneHeldRetries(unknown, now = Date.now, pendingFile = undefined) {
  const keep = new Set(Array.isArray(unknown) ? unknown : []);
  try {
    const saved = loadHeldSince(pendingFile);
    let changed = false;
    for (const k of [...saved.keys()]) if (k !== HELD_RECONCILE_ALL && !keep.has(k)) { saved.delete(k); changed = true; }
    if (changed) saveHeldSince(); else retryHeldSinceSave(pendingFile);
  } catch { /* the file is a report of the retry, never part of it */ }
  let dropped = false;
  for (const [k, r] of [...heldReconcileRetries]) {
    if (k === HELD_RECONCILE_ALL || keep.has(k)) continue;
    try { if (r && r.timer) clearTimeout(r.timer); } catch { /* not a timer of ours */ }
    heldReconcileRetries.delete(k); dropped = true;
  }
  if (dropped) updateHeldHealth(now);
}
function scheduleHeldReconcile(agent, { schedule = defaultHeldSchedule, pendingFile = undefined, fresh = false, now = Date.now } = {}) {
  try {
    let r = heldReconcileRetries.get(agent);
    if (!r) {
      // a new key in this process: its first failure is the one saved before a restart, if any
      let since = now();
      try {
        const saved = loadHeldSince(pendingFile);
        if (saved.has(agent)) since = saved.get(agent);
        else { saved.set(agent, since); saveHeldSince(); }
      } catch { /* no history */ }
      r = { n: 0, timer: null, since };
    }
    if (fresh) r.n = 0;   // the backoff starts again; the first failure stays when it was
    try { if (r.timer) clearTimeout(r.timer); } catch { /* not a timer of ours */ }
    const ms = Math.min(HELD_RECONCILE_MAX_MS, HELD_RECONCILE_MS * 2 ** Math.min(r.n, 30));
    r.n++;
    heldReconcileRetries.set(agent, r);
    updateHeldHealth(now);
    r.timer = schedule(() => {
      r.timer = null;
      // a since-file save that failed earlier (e.g. disk full) is tried again on every pass, so a restart keeps the first failure
      retryHeldSinceSave(pendingFile);
      // a whole-store retry first sets aside a damaged store that could not be moved at start-up (e.g. its folder was read-only)
      if (agent === HELD_RECONCILE_ALL) {
        try { sdkInterject.repairStoreAtStart(pendingFile || sdkInterject.PENDING_FILE, { now }); } catch { /* never throws */ }
      }
      try { reconcileHeldInflight(agent === HELD_RECONCILE_ALL ? null : [agent], { schedule, pendingFile, retry: true, now }); } catch { /* logged inside */ }
    }, ms) || null;
  } catch (e) { console.error(`[interject] ${agent}: could not schedule another check of held messages: ${e && e.message}`); }
}
/**
 * Held items an earlier process took for a turn (in flight) are reconciled with the agent's conversation log (restoreInflight): the
 * ones its log proves delivered leave (their receipts written first), the others go back to pending. An agent whose log could not be
 * read keeps its items in flight and is tried again later in this process (scheduleHeldReconcile). agents: null = every agent;
 * a list = only those. retry: after the store write, the held items now pending for those agents are delivered (as start-up does).
 * Never throws; returns { n (put back), delivered, unknown: [agents] }.
 */
function reconcileHeldInflight(agents = null, { schedule = defaultHeldSchedule, pendingFile = undefined, retry = false, now = Date.now } = {}) {
  const file = pendingFile || sdkInterject.PENDING_FILE;
  const out = { n: 0, delivered: 0, unknown: [] };
  try {
    out.n = sdkInterject.restoreInflight(file, {
      ...(Array.isArray(agents) ? { agents } : {}),
      deliveredIds: (agent, wanted) => deliveredHeldIdsFor(agent, wanted),   // throws when the log cannot be read: unknown, left in flight
      onDelivered: (agent, items) => { const ok = ensureHeldReceipts(agent, items); if (ok) out.delivered += items.length; return ok; },
      onUnknown: (agent) => { if (!out.unknown.includes(agent)) out.unknown.push(agent); },
    });
    if (out.delivered) console.log(`[interject] ${out.delivered} held message(s) were delivered before the restart (their reply is saved); acknowledged now`);
    if (out.n) console.log(`[interject] ${out.n} held message(s) a turn took before the restart, but never saved, are back in the store`);
  } catch (e) {
    console.error(`[interject] could not put back held messages taken before the restart: ${e && e.message}`);
    // The store itself could not be read or written: the same agents (or, for a whole-store pass, the whole store) are tried again
    // in this process with backoff.
    if (Array.isArray(agents)) { for (const a of agents) if (!out.unknown.includes(a)) out.unknown.push(a); }
    else out.storeFailed = true;
  }
  // A whole-store retry that went through: every agent with held items now waiting gets its delivery (as start-up does). The list is
  // read strictly: if that read fails, the whole-store retry stays scheduled (it is part of the retry), never an empty list.
  // Every whole-store pass (start-up too) reads the store strictly: one still damaged (not JSON, or the wrong shape, e.g. because it
  // could not be moved aside at start-up) is a store failure, so the whole-store retry is scheduled and sets it aside when it can.
  let waitingAgents = [];
  if (agents === null && !out.storeFailed) {
    try {
      const held = sdkInterject.listHeld(file, { strict: true });
      if (retry) waitingAgents = [...new Set(held.filter(e => !e.inflight).map(e => e.agent))];
    } catch (e) {
      console.error(retry ? `[interject] could not list the held messages waiting for delivery: ${e && e.message}`
        : `[interject] the saved held messages could not be checked (${e && e.message}); tried again later`);
      out.storeFailed = true;
    }
  }
  if (out.storeFailed) scheduleHeldReconcile(HELD_RECONCILE_ALL, { schedule, pendingFile, fresh: !retry, now });
  else if (agents === null) { dropHeldRetry(HELD_RECONCILE_ALL, now, pendingFile); pruneHeldRetries(out.unknown, now, pendingFile); }
  for (const a of out.unknown) scheduleHeldReconcile(a, { schedule, pendingFile, fresh: !retry, now });
  if (Array.isArray(agents)) for (const a of agents) if (!out.unknown.includes(a)) dropHeldRetry(a, now, pendingFile);
  for (const a of waitingAgents) { try { heldAgents.add(a); deliverHeldInterjections(a); } catch { /* next agent */ } }
  if (retry && Array.isArray(agents)) {
    for (const a of agents) {
      try { if (sdkInterject.peekUndelivered(a, file).some(isHeldItem)) { heldAgents.add(a); deliverHeldInterjections(a); } } catch { /* next agent */ }
    }
  }
  return out;
}

/** Start-up: one check ~10 s after the hub starts for messages held during a compression the restart cut off. Never throws. */
function resumeHeldInterjections({ schedule = defaultHeldSchedule, delayMs = 10000, pendingFile = undefined, now = Date.now } = {}) {
  // Before anything reads the store: one that is not JSON, or JSON of an unexpected layout, is kept aside under a new name and the
  // store starts empty (one log line), so sends are held normally again with no manual step. Here, at start-up, and before each
  // whole-store retry (a store that could not be moved aside now is, as soon as it can be): admission keeps its retryable 503 while
  // the store cannot be checked.
  try { sdkInterject.repairStoreAtStart(pendingFile || sdkInterject.PENDING_FILE, { now }); } catch { /* never throws; the retries cover a store that stays unreadable */ }
  // The first-failure times saved by the previous process (a key failing again keeps its first failure). Never throws.
  try { loadHeldSince(pendingFile, { force: true }); } catch { /* no history */ }
  // First, now: held items the previous process had taken for a turn that was never saved go back to their agents (before anything
  // reads the store). Only items of an earlier process: a turn of this one keeps what it took.
  // Items whose reply was saved (the log line records deliveredHeldIds) but whose acknowledgement the exit cut off were delivered:
  // they leave the in-flight list (their receipts written first), never back to pending; only the others go back.
  // An agent whose log could not be read keeps its items in flight and is tried again in this process (5 s, 10 s ... 30 min).
  reconcileHeldInflight(null, { schedule, pendingFile, now });
  // Every person's message held during a restart (with a client_id) still in the store, waiting or in flight, has its receipt: one
  // whose write failed at the hold (or was lost with the old process) is written now, before its delivery can remove the item.
  try {
    let missing = 0;
    for (const e of sdkInterject.listHeld(pendingFile || sdkInterject.PENDING_FILE)) if (heldReceiptOf(e.item) && !ensureHeldReceipts(e.agent, [e.item])) missing++;
    if (missing) console.error(`[interject] ${missing} held message(s) still have no receipt (the receipts could not be written); their held copies answer a retry`);
  } catch (e) { console.error(`[interject] could not check the receipts of held messages: ${e && e.message}`); }
  const run = () => {
    let started = [];
    try {
      let all = {};
      try { all = JSON.parse(fs.readFileSync(pendingFile || sdkInterject.PENDING_FILE, 'utf8')) || {}; } catch { all = {}; }
      for (const agent of sdkInterject.agentKeys(all)) {
        try { if (Array.isArray(all[agent]) && all[agent].some(isHeldItem)) { heldAgents.add(agent); if (deliverHeldInterjections(agent)) started.push(agent); } } catch { /* next agent */ }
      }
    } catch { /* never throws */ }
    return started;
  };
  try { schedule(run, delayMs); } catch { /* none */ }
  return run;
}

/** The restart gate reopened without a restart (the watchdog, or the final idle check found work): messages held for it go out now. */
function deliverRestartHeldAfterReopen({ pendingFile = undefined } = {}) {
  const agents = [];
  try {
    let all = {};
    try { all = JSON.parse(fs.readFileSync(pendingFile || sdkInterject.PENDING_FILE, 'utf8')) || {}; } catch { all = {}; }
    for (const agent of sdkInterject.agentKeys(all)) {
      if (Array.isArray(all[agent]) && all[agent].some(i => i && i.heldFor === 'restart')) { heldAgents.add(agent); agents.push(agent); scheduleHeldDelivery(agent); }
    }
  } catch { /* never throws */ }
  return agents;
}
try { require('./restart').restartGate.onOpen(() => { deliverRestartHeldAfterReopen(); }); } catch { /* the gate is optional here */ }

/** True while any running turn belongs to an agent, or a temporary worker, on a 'codex-cli/' model (the Codex client
 *  is not replaced while it is in use). On any error: true, so an update waits. */
function codexInUse() {
  try {
    const names = new Set([...pendingChatRequests, ...activeResponses.keys()]);
    if (!names.size) return false;
    const all = require('./agents').getAgentsSync() || [];
    for (const n of names) {
      const v = resolveVirtualAgent(n);
      const model = v ? v.model : (all.find(a => a && a.name === n) || {}).model;
      if (typeof model === 'string' && model.startsWith('codex-cli/')) return true;
    }
    return false;
  } catch { return true; }
}

// ── Detached jobs (run_job) ─────────────────────────────────────────────
// Wake an agent with a hub-generated message in a NEW, saved turn. Resolves as soon as the turn is
// accepted (the message is in the conversation), rejects if the agent is busy or the hub refused.
function wakeAgent(agentName, message, onReply, meta = null) {
  // a research report's run id (getResearchRunner wake sets it just before this call; read here, synchronously, and cleared)
  const researchRun = meta && meta.kind === 'research_report' ? takeResearchReportRun(agentName) : null;
  // Behaviour change lead-follow-through (both parts only with the change on; off = exactly as before):
  // - a hand-off report's turn ends -> the lead's follow-up reminder (followUpNudge), unless the caller gave a callback;
  // - origin.forOwner 'requested' (hub-built, never from a model) when the person asked for this work and wants to hear when it is
  //   done (hand_off / run_job report_to_owner, kept on the record only when the turn that asked was one they typed): the turn is
  //   marked for the owner when it is admitted (handleChatStreamReserved), from ctx.ownerReport below: handed over in this process,
  //   never in the request body or its origin. onlyPerson: the push goes to the person who asked.
  let ownerReport = null;
  let reportRec = null;   // the hand-off whose report this turn carries, when its end should start the lead's reminder
  try {
    if (meta && require('./behaviour-changes').isOn('lead-follow-through')) {
      const kind = String(meta.kind || '');
      // the reminder only after a report turn that was admitted and ended normally (the second argument of the reply callback): a
      // failed or refused turn replies '' with false, so an errored turn starts no reminder
      // The reminder is owed from the moment the turn is admitted (a pending entry in the follow-up store, added below at admission)
      // until it is decided: a normal end fires it (followUpNudge clears the entry), an errored or refused turn clears it with no
      // reminder; only a turn cut off by a restart leaves the entry for resumeFollowUpNudges.
      if (kind === 'hand_off_report' && !onReply) {
        const rec = getHandOffRunner().get(meta.handOffReport);
        if (rec) {
          reportRec = rec;
          onReply = (text, ok) => {
            if (ok === true) followUpNudge(rec);
            else { try { followUpStore().removePending(rec.caller, rec.id); } catch { /* best effort */ } }
          };
        }
      }
      if (meta.reportToOwner === true) {
        let why = '';
        if (kind === 'hand_off_report') { const rec = getHandOffRunner().get(meta.handOffReport); why = rec ? `Task finished: ${rec.topic}` : 'Task finished'; }
        else if (kind === 'job_notice' || kind === 'job_report') why = `Job ${({ cancelled: 'stopped', failed: 'failed', timed_out: 'timed out', lost: 'was lost' })[meta.jobStatus] || 'finished'}: ${meta.jobName || 'a job'}`;
        if (why) ownerReport = { why: why.replace(/\s+/g, ' ').trim().slice(0, 200), personKey: typeof meta.ownerPersonKey === 'string' && meta.ownerPersonKey ? meta.ownerPersonKey : null };
      }
    }
  } catch { /* off, or nothing to add: the turn runs as it always did */ }
  // the reply callback runs once at most, and a throw in it never runs it again (hand-offs follow-up)
  let replied = false;
  const reply = (text, ok = false, extra = undefined) => {
    if (replied || typeof onReply !== 'function') return;
    replied = true;
    try { onReply(text, ok, extra); } catch (e) { console.error(`[jobs] reply handler for ${agentName} failed: ${e && e.message}`); }
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    let turnEndedOk = false;   // set true only by a normal end (hubTurnEnded below); a stopped or errored turn leaves it false
    const chunks = [];
    const planLimit = planLimitLib.createLimitTracker({ classify: providerPacing.classify });   // did THIS turn die on the subscription plan's usage limit? (a scheduled task is then resumed after the reset)
    const sink = {
      writableEnded: false, destroyed: false,
      writeHead(code) { if (settled) return; settled = true; if (code >= 200 && code < 300) { admitted = true; if (handOff) handOffHook('started', handOff, null, agentName); if (reportRec) { try { if (followUpsOffered(reportRec.caller, 0)) followUpStore().addPending(reportRec.caller, reportRec.id); } catch { /* never breaks delivery */ } } resolve(); } else reject(new Error(`hub refused the wake-up turn (${code})`)); },
      write(data) {
        if (typeof data !== 'string' || !data.startsWith('data: ')) return;
        const json = data.slice(6).trim(); if (json === '[DONE]') return;
        try { const j = JSON.parse(json); const c = j.choices?.[0]?.delta?.content; if (c) chunks.push(c); if (j.gateway) planLimit.note(j.gateway); } catch {}
      },
      end() { this.writableEnded = true; if (!settled) { settled = true; resolve(); } },
      hubTurnEnded(ok) { turnEndedOk = ok === true; },   // called by handleChatStreamReserved's finally: false for a stopped or errored turn
      on() {}, once() {}, setHeader() {}, flushHeaders() {},
    };
    // A wake-up that is part of a hand-off (its schedule_task or job notice): the hand-off's turn, at consult depth.
    const handOff = typeof meta?.handOff === 'string' && /^ho-[0-9a-f]{8}$/.test(meta.handOff) ? meta.handOff : null;
    let admitted = false;
    const origin = { kind: meta?.kind || 'job_notice', from: meta?.from || null, jobId: meta?.jobId || null, jobName: meta?.jobName || null, ...(meta?.jobStatus ? { jobStatus: String(meta.jobStatus) } : {}), ...(meta?.taskId ? { taskId: meta.taskId } : {}), ...(meta?.by ? { by: meta.by } : {}), ...(meta?.label ? { label: meta.label } : {}), ...(meta?.member === true ? { member: true } : {}), ...(handOff ? { handOff } : {}), ...(meta?.handOffReport ? { handOffReport: String(meta.handOffReport) } : {}) };
    // the trigger's id (lib/projects lineage: the turn takes the project of that job, scheduled task or research run)
    if (researchRun) origin.research = String(researchRun).slice(0, 64);
    // a hand-off's continuation is authorised before its turn starts (review r3): refused, it is not run (and not retried)
    (handOff ? Promise.resolve().then(() => getHandOffRunner().mayContinue(handOff, agentName)).catch(() => false) : Promise.resolve(true)).then((ok) => {
    if (!ok) { console.log(`[hand-offs] ${agentName}: a continuation of ${handOff} not started (the hand-off is over or may no longer run)`); if (!settled) { settled = true; resolve(); } reply(''); return; }
    // answersPerson (a person's messages held during a restart) and expectModel (a resumed scheduled task; handleChatStreamReserved answers 409 when the model changed) go in process, never in the origin
    const wakeCtx = { ...(ownerReport ? { ownerReport } : {}), ...(meta?.answersPerson === true ? { hubAnswersPerson: true } : {}), ...(typeof meta?.expectModel === 'string' && meta.expectModel ? { expectModel: meta.expectModel } : {}) };
    handleChatStream({ agent: agentName, message, origin, exclude_tools: meta?.exclude_tools, ...(handOff ? { consultation_depth: 1 } : {}) }, sink, Object.keys(wakeCtx).length ? wakeCtx : undefined)
      .then(() => { console.log(`[${origin.kind === 'schedule' ? 'sched-tasks' : 'jobs'}] ${agentName} handled a ${origin.kind === 'schedule' ? 'scheduled task' : 'job notice'} (${chunks.join('').length} chars)`); if (handOff && admitted) handOffHook('ended', handOff, chunks.join(''), agentName); reply(chunks.join(''), admitted && turnEndedOk, { limit: planLimit.limit() }); })
      .catch(e => { console.error(`[jobs] wake-up turn for ${agentName} failed: ${e.message}`); if (handOff && admitted) handOffHook('ended', handOff, '', agentName); if (!settled) { settled = true; reject(e); } else reply(''); });
    }).catch((e) => { if (!settled) { settled = true; reject(e); } });   // review r4: a throw in that step rejects, never hangs
  });
}

/**
 * A module's agent turn (hub/agent_turn, lib/module-turns): one restricted, ephemeral turn on the agent's own model that sees only
 * `system` (and the time-zone policy) and only the module's own `tools`. It never loads the agent's records, memory, notes, roster,
 * connectors, skills or hands, offers no built-in tool, and writes nothing under the agent's name. Resolves { text, model }; rejects
 * with an Error whose message is 'unsupported_route' on a Codex model, 'not_granted' for an unknown agent, 'cancelled' when stopped.
 *   tools: [{ name, description, parameters, handler(args) -> text }]   history: [{ role, text }]   images: [{ mime, data }]
 *   onDelta(text): each new piece of the reply as it streams.
 */
async function runModuleTurn({ moduleId, agent, system, message, history = [], images = [], tools = [], signal, onDelta, stopWaitMs = 10000 }) {
  const fail = (m) => Object.assign(new Error(m), { code: m });
  if (signal && signal.aborted) throw fail('cancelled');
  { const halted = hubHalt.getHubHalt().refusal(); if (halted) throw fail('hub_halted'); }
  let known = false;
  try { known = (await getAgents()).some(a => a.name === agent); } catch { known = false; }
  if (!known) throw fail('not_granted');
  const model = await getAgentModel(agent);
  if (signal && signal.aborted) throw fail('cancelled');
  if (codexCli.isCodexCliModel(model)) throw fail('unsupported_route');
  const v = temporalWorkers.createVirtual({
    parent: agent, model, toolScope: 'none', kind: 'module-turn', label: `module ${String(moduleId || '').slice(0, 40)}`,
    moduleTurn: { moduleId, system, history, tools, images: [] },
  });
  v.moduleTurn.images = (Array.isArray(images) ? images : []).map(im => `data:${im.mime};base64,${im.data}`);   // in memory only: never written to disk
  return runVirtualTurn(v, { message, signal, onDelta, stopWaitMs, model });
}

/** Runs a restricted virtual turn (a module turn or a net turn) to its end and releases it: { text, model }; rejects with
 *  'cancelled' when stopped. Shared by runModuleTurn and runNetTurn so both get exactly the same stop and release rules. */
async function runVirtualTurn(v, { message, signal, onDelta, stopWaitMs = 10000, model }) {
  const fail = (m) => Object.assign(new Error(m), { code: m });
  // An aborted turn really stops the model turn (the same mechanism as Stop on a worker card); from then on its tools refuse.
  const stop = () => {
    try { v.moduleTurn.stopped = true; } catch {}
    try { cancelWorker(v.id, { admin: true }); } catch {}
  };
  if (signal) { if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true }); }
  // R24: the model's usage as its turn reports it (summed if it reports more than once); null when it reported none
  let usage = null;
  const onUsage = (u) => {
    if (!u || typeof u !== 'object') return;
    const n = (x) => (Number.isFinite(Number(x)) && Number(x) >= 0 ? Number(x) : null);
    const s = usage || { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 };
    s.inputTokens += n(u.inputTokens) || 0; s.outputTokens += n(u.outputTokens) || 0;
    s.cacheRead += n(u.cacheRead) || 0; s.cacheWrite += n(u.cacheWrite) || 0;
    if (n(u.costUsd) !== null) s.costUsd = (s.costUsd || 0) + n(u.costUsd);
    if (n(u.priceFactor) !== null && n(u.priceFactor) > 0) s.priceFactor = n(u.priceFactor);
    if (typeof u.model === 'string' && u.model) s.model = u.model.slice(0, 200);
    usage = s;
  };
  try {
    let text;
    try {
      text = await consultViaHub(v.id, String(message || ''), v.id, null, null, {
        temporal: true, plainMessage: true, signal, onDelta, onUsage,
        bodyExtra: { ephemeral: true, module_token: v.token },
      });
    } catch (e) { if (signal && signal.aborted) throw fail('cancelled'); throw e; }
    const out = String(text || '');
    if (signal && signal.aborted) throw fail('cancelled');
    if (isStoppedResult(out) || out.startsWith('[HUB HALTED]')) throw fail('cancelled');   // the hub's own words are never an answer
    return { text: out === '(no response)' ? '' : out, model, ...(usage ? { usage } : {}) };   // usage only for a net turn's virtual (R24)
  } finally {
    if (signal) signal.removeEventListener('abort', stop);
    if (signal && signal.aborted) {
      stop();   // idempotent: reaches a turn that started after the first stop
      // the virtual is released only after that turn has ended (it is still being read until then)
      const t0 = Date.now();
      const linked = () => [...turnLinks.values()].some(l => l.workerId === v.id);
      while (Date.now() - t0 < (stopWaitMs > 0 ? stopWaitMs : 10000) && linked()) await new Promise(r => setTimeout(r, 10));
      if (!linked() && ![...pendingTurnLinks.values()].some(l => l.workerId === String(v.id))) stoppedWorkers.delete(String(v.id));
    }
    temporalWorkers.releaseVirtual(v.id);   // its tools refuse from now on (moduleTurn.stopped), whatever is still running
    try { v.moduleTurn.stopped = true; } catch {}
  }
}

/**
 * The model part of a turn started over a link (lib/net/rules, plan section 7): a restricted virtual turn (the module-turn
 * mechanism) with the policy role `remote`. It sees only the context of its knowledge level and the earlier exchanges of its
 * own conversation; it gets only the tools of its level ('answer': none; 'look': link_read, link_grep, link_glob, confined to
 * the link's folder and the share's knowledge set, the share checked again before every use); it has no Codex route; it
 * writes nothing under the agent's name. Resolves { text, model, virtual }; rejects with 'unsupported_route', 'not_shared'
 * or 'cancelled'.
 */
async function runNetTurn({ agent, net, share, message, signal, onDelta, turnId = null, stopWaitMs = 10000, revoke = null, model: pinnedModel = null }) {
  const fail = (m) => Object.assign(new Error(m), { code: m });
  if (signal && signal.aborted) throw fail('cancelled');
  // the share's serving model whenever it names one (R5), whatever the request said; else the agent's own. handleNetTurn hands
  // in the one it checked at admission (pinned), so the model is not looked up a second time after the spend was checked.
  const model = (typeof pinnedModel === 'string' && pinnedModel) || (share && typeof share.model === 'string' && share.model) || await getAgentModel(agent);
  if (!model || codexCli.isCodexCliModel(model)) throw fail('unsupported_route');
  const scope = netRules.conversationScope(net, share);
  const system = await netRules.contextFor(agent, net, { knowledgeSet: netRules.knowledgeSetOf(share) });
  const history = netRules.readHistory(agent, net, undefined, scope);
  let tools = [];
  if (net.level === 'look') {
    // Before every use: links still on, the agent still shareable, the share still giving this; the roots from the share as it
    // is NOW (a file taken out of it is out at once). Anything else stops the whole turn.
    const access = () => {
      const c = netTurnAllowed(agent, net, scope);
      if (!c.ok) { if (typeof revoke === 'function') { try { revoke(); } catch { /* best effort */ } } return { refusal: 'Error: this link can no longer use this agent, so nothing more can be read.' }; }
      return netRules.lookRoots(net, { knowledgeSet: netRules.knowledgeSetOf(c.share) });
    };
    tools = netRules.lookTools(access);
  }
  let endWork = async () => {};   // 'work': removes this task's container and knowledge copy when the turn ends, whatever the outcome
  if (net.level === 'work') {
    // The box (lib/net/link-box) and the six tools (lib/net/work-tools): the share is read live before each call and must still be a work share.
    const access = () => {
      const c = netTurnAllowed(agent, net, scope);
      if (!c.ok || c.share.level !== 'work') { if (typeof revoke === 'function') { try { revoke(); } catch { /* best effort */ } } return { refusal: 'Error: this link can no longer use this agent, so nothing more can be run.' }; }
      return { ok: true };
    };
    const w = await require('./net/work-tools').startWork({ net, share, access });   // rejects 'work_unavailable' or 'work_full_knowledge'
    tools = w.tools; endWork = w.cleanup;
    // a stop, a timeout or any abort ends the container at once (a running command dies with it)
    if (signal) { const onAbort = () => { endWork().catch(() => {}); }; if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
  }
  // The allow-list decides, whatever was built above: a tool not on the level's list is never offered.
  const allowed = new Set(netRules.allowedTools(net.level) || []);
  tools = tools.filter(t => allowed.has(t.name));
  if (signal && signal.aborted) { await endWork(); throw fail('cancelled'); }
  let v;
  try {
    v = temporalWorkers.createVirtual({
      parent: agent, model, toolScope: 'none', kind: 'module-turn', label: 'link request',
      moduleTurn: { moduleId: 'net', system, history, tools }, net,
    });
  } catch (e) { await endWork(); throw e; }
  v.moduleTurn.images = [];   // a link's request carries no pictures into the model (as runModuleTurn sets them after creation)
  netRules.setNetTurnModelName(turnId, v.id);
  try {
    const out = await runVirtualTurn(v, { message, signal, onDelta, stopWaitMs, model });
    // checked again before the result is kept or sent: a share narrowed or taken away mid-turn gets nothing
    if (!netTurnAllowed(agent, net, scope).ok) throw fail('not_shared');
    netRules.appendExchange(agent, net, { user: message, assistant: out.text, turnId }, undefined, scope);
    return { ...out, virtual: v.id };
  } finally { netRules.setNetTurnModelName(turnId, null); await endWork(); }
}

/** Is a running net turn still allowed: links on, the agent still shareable (read again), the share still giving the same
 *  level, knowledge and knowledge set (scope) as when the turn started. -> { ok, share } | { ok: false } */
function netTurnAllowed(agent, net, scope = null) {
  try {
    if (!require('./net/enabled').isOn()) return { ok: false };
    const rec = (require('./agents').getAgentsSync() || []).find(a => a && a.name === agent);
    if (!rec || netRules.notShareable(rec)) return { ok: false };
    const c = netRules.checkShare(net, agent);
    if (!c.ok) return { ok: false };
    if (scope !== null && netRules.conversationScope(net, c.share) !== scope) return { ok: false };
    return c;
  } catch { return { ok: false }; }
}

// ── Linked agents: an agent shared by a linked install, chatted with like any agent (lib/net/linked-agents) ─────────────
// The agent lives on the other install. A turn here sends the message over the link (SendMessage, queued if it is busy), shows
// the live text deltas the other install pushes (x_maestro/tasks.update) and fetches the final answer with GetTask. Stop becomes
// CancelTask, a message sent while it runs becomes an interjection. This install keeps only its own chat log for the alias.
const LINKED_PART_BYTES = 4096;      // one text part of a request (the other install's limit per part)
const LINKED_MAX_PARTS = 16;         // parts per request
const LINKED_MAX_BYTES = 20000;      // the whole message over a link (about 20 KB)
const LINKED_RUN_TTL_MS = 15 * 60 * 1000, LINKED_HAND_RUN_TTL_MS = 2 * 60 * 60 * 1000, LINKED_QUEUE_TTL_MS = 10 * 60 * 1000;   // run time asked of the other install: a chat or consult, a hand-off turn; the longest wait in its queue
const LINKED_RUN_MS = LINKED_RUN_TTL_MS + LINKED_QUEUE_TTL_MS + 60 * 1000;   // a turn never waits longer than the run time, the queue time and a minute (a hand-off: linkedRunMsFor)
const LINKED_REJOIN_MS = 60 * 1000;  // how long a dropped link may take to come back before the turn lets go
const LINKED_POLL_MS = 30 * 1000;    // GetTask while waiting: a lost update never leaves the turn waiting
const LINKED_TERMINAL = new Set(['completed', 'failed', 'canceled', 'rejected']);
const linkedTurns = new Map();       // alias -> { linkId, taskId, caller, display, peer, turnId }: a linked turn in flight
const linkedShown = new Set();       // task ids whose answer a turn already wrote or showed (a late delivery skips them)
let testLinked = null;               // tests only: { la, messenger } replace the linked-agents module and the bound messenger
function linkedAgentsLib() {
  if (testLinked && testLinked.la) return testLinked.la;
  try { return require('./net/linked-agents'); } catch { return null; }
}
function linkedMessenger() {
  if (testLinked && testLinked.messenger !== undefined) return testLinked.messenger;
  try { return linkedToolsLib.getMessenger(); } catch { return null; }
}
/** The linked record for an agent name, or null (an ordinary agent, a worker, a name nobody has). Never throws. */
function linkedRecord(name) {
  try {
    if (typeof name !== 'string' || !name) return null;
    const la = linkedAgentsLib();
    return la && la.isLinked(name) ? (la.get(name) || null) : null;
  } catch { return null; }
}
/** Cut text into up to LINKED_MAX_PARTS parts of at most LINKED_PART_BYTES bytes, at a paragraph break, else a line break, else a
 *  space, else on a character boundary. null when it needs more parts than that. The other install joins parts with a blank line. */
function splitLinkedParts(text) {
  let rest = String(text == null ? '' : text);
  if (Buffer.byteLength(rest, 'utf8') > LINKED_MAX_BYTES) return null;
  const parts = [];
  while (rest.length) {
    if (Buffer.byteLength(rest, 'utf8') <= LINKED_PART_BYTES) { parts.push(rest); break; }
    const buf = Buffer.from(rest, 'utf8');
    let cut = LINKED_PART_BYTES;
    while (cut > 0 && (buf[cut] & 0xC0) === 0x80) cut--;   // never inside a character
    const head = buf.slice(0, cut).toString('utf8');
    const floor = Math.floor(head.length / 4);
    let at = -1, skip = 0;
    for (const [sep, n] of [['\n\n', 2], ['\n', 1], [' ', 1]]) {
      const i = head.lastIndexOf(sep);
      if (i > floor) { at = i; skip = n; break; }
    }
    if (at < 0) { at = head.length; skip = 0; }
    const piece = head.slice(0, at);
    if (piece.trim()) parts.push(piece);
    rest = rest.slice(at + skip);
    if (parts.length > LINKED_MAX_PARTS) return null;
  }
  return parts.length && parts.length <= LINKED_MAX_PARTS ? parts : null;
}
/** Why this caller (an agent name) may not ask a linked agent: plain words, or '' when it may. The same predicates as the sharing
 *  floor (lib/net/shares floorNotShareable), turned around: what an agent keeps on this computer never goes out in a question.
 *  An admin's allowance (setting net.mayAskLinked, la.mayAsk) overrides all of them for that one agent. */
/** The person a consulting agent's turn is for: its own turn's personKey, else up the consultation chain (turnLinks parentAgent, checked
 *  against parentTurnId) to the first turn with one. { key } when found, { key: null, unknown: true } for a chain that ends at a hub-started turn
 *  (nobody typed it), { broken: true } when the chain can't be followed. */
function linkedPersonOfChain(agentName) {
  const seen = new Set();
  let name = agentName, expectTurnId = null;
  for (let i = 0; i < 12 && name && !seen.has(name); i++) {
    seen.add(name);
    const t = turnRegistry.get(name);
    if (!t || (expectTurnId && t.turnId !== expectTurnId)) return { broken: true };
    if (typeof t.personKey === 'string' && t.personKey) return { key: t.personKey };
    if (!t.origin || t.origin.kind !== 'consultation') return { key: null, unknown: true };
    const link = t.abortController ? turnLinks.get(t.abortController) : null;
    if (!link || !link.parentAgent) return { broken: true };
    name = link.parentAgent; expectTurnId = link.parentTurnId || null;
  }
  return { broken: true };
}
/** Why a PERSON behind a consultation may not reach this linked agent ('' when they may). A member who isn't in the alias's shared list
 *  can't reach it through an agent's question either. */
function sanitizeLinkedPerson(p) {
  if (!p || typeof p !== 'object') return null;
  if (typeof p.key === 'string' && p.key) return { key: p.key.slice(0, 200) };
  if (p.unknown === true) return { key: null, unknown: true };
  return null;
}
/** A queued consult's initiating person, resolved while its chain is still alive (consult-queue job.linkedPerson). undefined for a
 *  target that is not a linked agent; { broken: true } when the chain can't be followed (refused when it runs). */
function linkedPersonForQueue(targetName, coordinatorName) {
  try {
    if (!linkedRecord(targetName)) return undefined;
    return sanitizeLinkedPerson(linkedPersonOfChain(coordinatorName)) || { broken: true };
  } catch { return { broken: true }; }
}
/** The person AND the coordinator's turn id, taken BEFORE a consult request is sent (undefined for a target that is not linked). A later turn
 *  on the same coordinator (a different person's) must not be recorded for a request the earlier turn made. */
function linkedQueueSnapshot(targetName, coordinatorName) {
  try {
    if (!linkedRecord(targetName)) return undefined;
    const t = turnRegistry.get(coordinatorName);
    return { person: sanitizeLinkedPerson(linkedPersonOfChain(coordinatorName)) || { broken: true }, turnId: t && t.turnId ? t.turnId : null };
  } catch { return { person: { broken: true }, turnId: null }; }
}
/** What to record at enqueue time from a snapshot: its person while the coordinator still runs the same turn, else { broken: true }. */
function linkedPersonFromSnapshot(snap, coordinatorName) {
  if (snap === undefined) return undefined;
  try {
    const t = turnRegistry.get(coordinatorName);
    const now = t && t.turnId ? t.turnId : null;
    if (!snap || !snap.turnId || now !== snap.turnId) return { broken: true };
    return sanitizeLinkedPerson(snap.person) || { broken: true };
  } catch { return { broken: true }; }
}
async function linkedPersonRefusal(callerName, rec, la, recorded) {
  try {
    // a queued run has no live chain: it uses the person recorded when it was queued (checked again here against the people list)
    const p = recorded !== undefined ? (sanitizeLinkedPerson(recorded) || { broken: true }) : linkedPersonOfChain(callerName);
    const display = (rec && (rec.display || rec.name)) || 'That agent';
    const peer = (rec && rec.linked && rec.linked.peer) || 'the other install';
    const msg = `${display} on ${peer} isn't shared with the person who asked.`;
    if (p.broken) return msg;   // a chain that can't be followed (or a record with no person) never passes, whoever the coordinator is
    if (p.unknown || !p.key || p.key === 'owner') return '';
    if (adminIdSet().has(String(p.key))) return '';
    const shared = la && typeof la.sharedWith === 'function' ? la.sharedWith(rec.name) : [];
    return shared.includes(String(p.key)) ? '' : msg;
  } catch { return 'That agent on the linked install could not be checked for the person who asked, so nothing was sent.'; }   // fail closed
}
async function linkedCallerRefusal(callerName, rec, recordedPerson) {
  if (!callerName) return '';
  const la = linkedAgentsLib();
  { const why = await linkedPersonRefusal(callerName, rec, la, recordedPerson); if (why) return why; }
  try { if (la && typeof la.mayAsk === 'function' && la.mayAsk(callerName)) return ''; } catch { /* not allowed */ }
  const all = await getAgents();
  const v = resolveVirtualAgent(callerName);
  const cRec = all.find(a => a && a.name === callerName) || null;
  let why = false;
  try {
    if (v || temporalWorkers.isVirtual(callerName)) why = true;                        // a worker or another virtual agent
    else if (!cRec) why = true;                                                       // unknown: never on a guess
    else if (isIsolated(cRec)) why = true;
    else if (walletTools.isWalletAgent(callerName)) why = true;
    else if (researchKeptOnBox(cRec)) why = true;                                     // medical, legal, keep-on-box
    else { const t = turnRegistry.get(callerName); if (t && (t.net || (t.origin && t.origin.kind === 'net'))) why = true; }
    if (!why) { const own = access.ownerOf(cRec); if (own && !adminIdSet().has(own)) why = true; }   // member-owned
  } catch { why = true; }
  if (!why) return '';
  const who = (cRec && cRec.display) || callerName;
  const target = rec && rec.linked ? `${rec.display || rec.name} on ${rec.linked.peer}` : 'an agent on a linked install';
  return `${who} keeps its data on this computer, so it can't ask ${target}. An admin can allow it on ${who}'s settings card.`;
}
/** The words for why a linked agent can't be reached now ('' when it can). */
function linkedUnreachableWords(rec) {
  const L = rec.linked || {};
  const peer = L.peer || 'the other install';
  const display = rec.display || rec.name;
  if (L.state !== 'offline') return '';
  let paused = false;
  try { const l = require('./net/shares').getLink(L.linkId); paused = !!(l && l.state === 'paused'); } catch { /* not paused as far as known */ }
  return paused ? `${display} is on ${peer}, and that link is paused right now.` : `${display} is on ${peer}, which isn't connected right now.`;
}
function linkedTaskState(task) {
  const s = task && task.status && typeof task.status.state === 'string' ? task.status.state : '';
  return s.replace(/^TASK_STATE_/, '').toLowerCase().replace(/_/g, '-');
}
function linkedTaskText(task) {
  const out = [];
  if (task && Array.isArray(task.artifacts)) {
    for (const a of task.artifacts) {
      if (!a || !Array.isArray(a.parts)) continue;
      const t = a.parts.map(p => (p && typeof p.text === 'string' ? p.text : '')).join('');
      if (t) out.push(t);
    }
  }
  return out.join('\n');
}
function linkedTaskReason(task) {
  const r = task && task.metadata && typeof task.metadata.reason === 'string' ? task.metadata.reason : '';
  return /^[A-Za-z0-9_.-]{1,64}$/.test(r) ? r : '';
}
/** A refusal for the person or a calling agent, in words. busy-like reasons are 409 (the existing busy path: consult queueing and
 *  mailbox answers work unchanged), an unreachable link 503, anything else 502. */
function linkedRefusalStatus(code) {
  const c = String(code || '');
  if (c === 'busy' || c === 'queue_full' || c === 'quota' || /^budget_(rate|concurrent)$/.test(c)) return 409;
  if (c === 'unavailable' || c === 'outcome_unknown') return 503;
  return 502;
}
function linkedErrorWords(rec, code) {
  const L = rec.linked || {};
  if (code === 'outcome_unknown') return `It is not known whether the message reached ${L.peer || 'the other install'}; nothing was resent.`;
  if (code === 'too_large') return 'That message is too long to send over the link (limit about 20 KB).';
  if (code === 'invalid_params') return 'That message could not be sent over the link.';
  return `${rec.display || rec.name} on ${L.peer || 'the other install'} did not take the message: ${linkedToolsLib.codeWords(code)}.`;
}

/** The label a link carries for whoever sends a message: 'agent:<name>' for a consult, else a hash of the person per link. */
function linkedCallerLabel(linkId, consultFrom, callerPerson) {
  return consultFrom ? `agent:${consultFrom}`.slice(0, 80) : 'person:' + require('node:crypto').createHash('sha256').update(String(linkId) + '/' + callerPerson).digest('hex').slice(0, 24);
}
// Aborted linked hand-off turns whose send never gave a task id: link id -> [{ handOffId, caller, agent, until }]. A remote-update for a task of
// this link that arrives within 2 minutes, is not any known turn's task, and whose task_route row (routeOf) names the same caller and agent is
// cancelled once (the send went out, its answer was lost).
const linkedAbortedNoId = new Map();
const linkedAbortWatched = new WeakSet();
const LINKED_ABORTED_NOID_MS = 2 * 60 * 1000;
function noteAbortedWithoutId(m, linkId, handOffId, caller, agent, requestId) {
  const list = (linkedAbortedNoId.get(linkId) || []).filter((x) => x.until > Date.now());
  list.push({ requestId, handOffId, caller, agent, until: Date.now() + LINKED_ABORTED_NOID_MS });
  linkedAbortedNoId.set(linkId, list.slice(-10));
  if (typeof m.on !== 'function' || linkedAbortWatched.has(m)) return;
  linkedAbortWatched.add(m);
  m.on('remote-update', (u) => {
    if (!u || typeof u !== 'object' || typeof u.taskId !== 'string' || !u.taskId) return;
    const l = (linkedAbortedNoId.get(u.linkId) || []).filter((x) => x.until > Date.now());
    if (!l.length) { linkedAbortedNoId.delete(u.linkId); return; }
    for (const lt2 of linkedTurns.values()) if (lt2 && lt2.linkId === u.linkId && lt2.taskId === u.taskId) return;   // a live turn's own task
    if (linkedHandOffTasks.has(`${u.linkId}/${u.taskId}`)) return;
    if (typeof m.routeOf !== 'function') return;
    const r = m.routeOf(u.taskId);
    const i = l.findIndex((e) => e.requestId && u.requestId === e.requestId && r && r.caller === e.caller && r.agent === e.agent);
    if (i === -1) return;   // not this aborted turn's task
    const e = l[i];
    l.splice(i, 1);
    if (l.length) linkedAbortedNoId.set(u.linkId, l); else linkedAbortedNoId.delete(u.linkId);
    if (e.handOffId) { try { getHandOffRunner().linkTaskKnownCancelled(e.handOffId, { linkId: u.linkId, taskId: u.taskId, caller: e.caller }); } catch { /* best effort */ } requestLinkedCancel(e.handOffId, u.linkId, u.taskId, e.caller); return; }   // a hand-off's late update: kept pending on the record, retried by the tick
    Promise.resolve().then(() => m.cancelRemote(u.linkId, u.taskId, e.caller)).catch(() => {});
  });
}
async function handleLinkedTurn(body, res, ctx) {
  const refuse = (status, error) => { try { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error })); } catch { /* gone */ } };
  const agent = body && typeof body.agent === 'string' ? body.agent : '';
  const rec = linkedRecord(agent);
  if (!rec) return refuse(404, `No agent named "${String(agent).slice(0, 60)}". It may have been deleted or renamed.`);
  const L = rec.linked || {};
  const display = rec.display || agent;
  const peer = L.peer || 'the other install';
  if ((Array.isArray(body.images) && body.images.length) || (Array.isArray(body.image_files) && body.image_files.length)) return refuse(400, `Pictures can't be sent to ${display} on ${peer} yet; send the text alone.`);
  const message = typeof body.message === 'string' && body.message.trim() ? body.message : '';
  if (!message) return refuse(400, 'Type a message or attach an image');
  const m = linkedMessenger();
  const offline = linkedUnreachableWords(rec);
  if (offline) return refuse(503, offline);
  if (!m || typeof m.send !== 'function') return refuse(503, `${display} is on ${peer}, which isn't connected right now.`);
  const origin = body.origin, consulted_by = body.consulted_by;
  const trustedUserId = ctx && typeof ctx === 'object' && ctx.userId != null && ctx.userId !== '' ? String(ctx.userId) : null;
  const trustedService = !!(ctx && typeof ctx === 'object' && ctx.service === true);
  const trustedAccounts = ctx && typeof ctx === 'object' && typeof ctx.accounts === 'boolean' ? ctx.accounts : true;
  const consultFrom = typeof consulted_by === 'string' && consulted_by ? consulted_by
    : (origin && typeof origin === 'object' && (origin.kind === 'consultation' || origin.kind === 'hand_off') && typeof origin.from === 'string' && origin.from ? origin.from : '');   // a hand-off turn is asked in its caller agent's name
  const handOffTurn = !!(origin && typeof origin === 'object' && origin.kind === 'hand_off');
  const runTtlMs = handOffTurn ? LINKED_HAND_RUN_TTL_MS : LINKED_RUN_TTL_MS;
  const onLinkedResult = trustedService && typeof ctx.onLinkedResult === 'function' ? ctx.onLinkedResult : null;
  const onLinkedProgress = trustedService && typeof ctx.onLinkedProgress === 'function' ? ctx.onLinkedProgress : null;
  const handOffId = handOffTurn && trustedService && typeof ctx.handOffId === 'string' ? ctx.handOffId : (handOffTurn && typeof origin.handOff === 'string' ? origin.handOff : null);
  if (consultFrom) {
    // a queued consult's person recorded at enqueue time: read only from a hub (service) request, and 'linked_person' is stripped from every other body
    const recordedPerson = trustedService && body.linked_person && typeof body.linked_person === 'object' ? body.linked_person : undefined;
    const why = await linkedCallerRefusal(consultFrom, rec, recordedPerson);
    if (why) return refuse(403, why);
  }
  // A person is named to the other install by a hash per link, so it cannot match one person across links.
  const callerPerson = trustedAccounts === false || !trustedUserId ? 'owner' : trustedUserId;
  const caller = linkedCallerLabel(L.linkId, consultFrom, callerPerson);
  const parts = splitLinkedParts(message);
  if (!parts) return refuse(413, 'That message is too long to send over the link (limit about 20 KB).');
  if (turnRegistry.has(agent)) return refuse(409, 'Agent is busy; use interject or wait for the current turn.');
  const la = linkedAgentsLib();
  let contextId = null;
  try { contextId = (la && la.contextFor(agent, caller)) || null; } catch { contextId = null; }

  // registered like a local turn, with no await between the busy check above and this line (one turn per agent)
  const turnId = `${agent}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const startedAt = new Date().toISOString();
  const abortController = new AbortController();
  const turnOrigin = (origin && typeof origin === 'object' && origin.kind) ? origin
    : consultFrom ? { kind: 'consultation', from: consultFrom } : { kind: 'user' };
  const personLine = !(origin && typeof origin === 'object' && origin.kind) && !consulted_by && !!ctx && typeof ctx === 'object'
    && ctx.service !== true && ctx.token !== true && (ctx.person === true || ctx.browser === true);
  const starter = starterOf({ ctx, personLine, origin, consulted_by, trustedService, trustedUserId, trustedAccounts });
  const personKey = turnOrigin.kind === 'user' ? (trustedAccounts === false ? 'owner' : (trustedUserId ? String(trustedUserId).slice(0, 64) : null)) : null;
  const turnTrack = { turnId, origin: turnOrigin, startedAt, detached: false, abortController, tigerTeam: false, personKey, viaToken: !!(ctx && typeof ctx === 'object' && ctx.token === true), tainted: true, typed: '', voice: false, starter, linked: { linkId: L.linkId, slug: L.slug } };
  turnRegistry.set(agent, turnTrack);
  const lt = { linkId: L.linkId, taskId: null, caller, display, peer, turnId };
  linkedTurns.set(agent, lt);
  try { require('./tasks-view').poke('turn'); } catch { /* best effort */ }
  const model = rec.model || `peer/${peer}`;

  // Updates for this link are held until the send says which task is ours (an update can arrive before the send returns).
  const held = [];
  let state = 'submitted', streamed = '';
  let settle = () => {};
  const terminal = new Promise(r => { settle = r; });
  let tap = null, transcriptTap = null, turnError = null, open = false;
  const openStream = () => {
    if (open) return; open = true;
    announceTurnId(res, turnId, ctx);
    if (typeof res.writeHead === 'function') res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
  };
  const waitingLine = (pos) => `Waiting in ${peer}'s queue${Number.isInteger(pos) && pos > 0 ? ` (${pos} ahead)` : ''}.`;
  const onOne = (u) => {
    if (typeof u.delta === 'string' && u.delta) { streamed += u.delta; if (onLinkedProgress) { try { onLinkedProgress(streamed.slice(-200)); } catch { /* best effort */ } } if (open) sendSSE(res, makeChunk(u.delta, model)); return; }
    if (typeof u.state === 'string' && u.state) {
      state = u.state;
      if (u.state === 'working' && open) sendSSE(res, makeChunk('', model, { type: 'notice', message: `${display} is answering.` }));
      if (LINKED_TERMINAL.has(u.state)) settle(u.state);
    }
  };
  const onUpdate = (u) => {
    if (!u || typeof u !== 'object' || u.linkId !== L.linkId) return;
    if (!lt.taskId) { if (held.length < 1000) held.push(u); return; }
    if (u.taskId === lt.taskId) onOne(u);
  };
  let downTimer = null;
  const onLink = (e) => {
    if (!e || e.linkId !== L.linkId) return;
    if (e.phase === 'ready') { if (downTimer) { clearTimeout(downTimer); downTimer = null; } pollSoon(); return; }
    if (!downTimer && lt.taskId) { downTimer = setTimeout(() => { downTimer = null; settle('dropped'); }, LINKED_REJOIN_MS); }
  };
  let polling = false;
  const poll = async () => {
    if (polling || !lt.taskId || LINKED_TERMINAL.has(state)) return;
    polling = true;
    try { const t = await m.getRemote(L.linkId, lt.taskId, caller); const s = linkedTaskState(t); if (LINKED_TERMINAL.has(s)) { state = s; settle(s); } } catch { /* the next poll tries again */ }
    polling = false;
  };
  const pollSoon = () => { const t = setTimeout(poll, 500); if (t.unref) t.unref(); };
  let pollTimer = null, deadline = null;
  const onAbort = () => {
    if (lt.taskId && !lt.cancelSent && typeof m.cancelRemote === 'function') { lt.cancelSent = true; Promise.resolve().then(() => m.cancelRemote(L.linkId, lt.taskId, caller)).catch(() => {}); }
    settle('canceled');
  };
  abortController.signal.addEventListener('abort', onAbort);
  if (typeof m.on === 'function') { m.on('remote-update', onUpdate); m.on('link', onLink); }
  const cleanup = () => {
    abortController.signal.removeEventListener('abort', onAbort);
    if (typeof m.off === 'function') { m.off('remote-update', onUpdate); m.off('link', onLink); }
    else if (typeof m.removeListener === 'function') { m.removeListener('remote-update', onUpdate); m.removeListener('link', onLink); }
    if (pollTimer) clearInterval(pollTimer);
    if (deadline) clearTimeout(deadline);
    if (downTimer) clearTimeout(downTimer);
  };
  const unregister = () => {
    if (turnRegistry.get(agent) === turnTrack) { turnRegistry.delete(agent); try { require('./tasks-view').poke('turn'); } catch { /* best effort */ } }
    if (linkedTurns.get(agent) === lt) linkedTurns.delete(agent);
  };

  // 1. send: a refusal here is an HTTP answer (409 busy keeps the consult queue and mailbox paths), nothing was logged
  let sent;
  try {
    const sendArgs = { linkId: L.linkId, slug: L.slug, parts, caller, onBusy: 'queue', runTtlMs, queueTtlMs: LINKED_QUEUE_TTL_MS, destination: { agent, linked: true, caller, ...(handOffId ? { handOff: handOffId } : {}) } };
    if (consultFrom) { try { if (la && typeof la.mayAsk === 'function' && la.mayAsk(consultFrom)) sendArgs.allowProtected = true; } catch { /* not allowed */ } }
    if (contextId) sendArgs.contextId = contextId;
    sent = await m.send(sendArgs);
  } catch (e) {
    // the send rejected after the turn was aborted: with a task id (on the error) the task is cancelled once; without one a late update
    // that names a task for this hand-off is cancelled when it arrives (watched for 2 minutes)
    if (abortController.signal.aborted && !lt.cancelSent && typeof m.cancelRemote === 'function') {
      const eid = e && typeof e.taskId === 'string' && e.taskId ? e.taskId : null;
      if (eid && handOffId) { lt.taskId = eid; lt.cancelSent = true; try { getHandOffRunner().linkTaskKnownCancelled(handOffId, { linkId: L.linkId, taskId: eid, caller }); } catch { /* best effort */ } requestLinkedCancel(handOffId, L.linkId, eid, caller); }   // a hand-off's rejected send with the task id: kept pending on the record, retried by the tick
      else
      if (eid) { lt.taskId = eid; lt.cancelSent = true; Promise.resolve().then(() => m.cancelRemote(L.linkId, eid, caller)).catch(() => {}); }
      else if (handOffId && e && typeof e.requestId === 'string' && e.requestId) noteAbortedWithoutId(m, L.linkId, handOffId, caller, agent, e.requestId);
    }
    cleanup(); unregister();
    const code = e && e.code ? String(e.code) : 'unavailable';
    return refuse(linkedRefusalStatus(code), linkedErrorWords(rec, code));
  }
  const so = sent && typeof sent === 'object' ? sent : {};
  if (typeof so.contextId === 'string' && so.contextId && so.contextId !== contextId) { try { la.setContext(agent, caller, so.contextId); } catch { /* the next message starts a new conversation */ } }
  lt.taskId = typeof so.taskId === 'string' ? so.taskId : null;
  // cancelled while the send was in flight (no task id yet, so onAbort sent nothing): cancel the task now that it has an id
  if (lt.taskId && handOffId && abortController.signal.aborted && !lt.cancelSent) { lt.cancelSent = true; try { getHandOffRunner().linkTaskKnownCancelled(handOffId, { linkId: L.linkId, taskId: lt.taskId, caller }); } catch { /* best effort */ } requestLinkedCancel(handOffId, L.linkId, lt.taskId, caller); }   // a hand-off's cancel before the id: kept pending on the record, retried by the tick (this one send, then the bare call below is skipped)
  if (lt.taskId && abortController.signal.aborted && !lt.cancelSent && typeof m.cancelRemote === 'function') { lt.cancelSent = true; Promise.resolve().then(() => m.cancelRemote(L.linkId, lt.taskId, caller)).catch(() => {}); }
  if (!lt.taskId || so.state === 'rejected') {
    let why = '';
    if (lt.taskId) { try { why = linkedTaskReason(await m.getRemote(L.linkId, lt.taskId, caller)); } catch { why = ''; } }
    cleanup(); unregister();
    return refuse(linkedRefusalStatus(why || 'busy'), linkedErrorWords(rec, why || 'busy'));
  }
  if (typeof so.state === 'string') state = so.state;
  if (handOffId) { linkedHandOffTasks.set(`${L.linkId}/${lt.taskId}`, handOffId); if (linkedHandOffTasks.size > 200) linkedHandOffTasks.delete(linkedHandOffTasks.keys().next().value); }
  if (handOffId) { try { getHandOffRunner().linkTaskKnown(handOffId, { linkId: L.linkId, taskId: lt.taskId, caller }); } catch { /* best effort: only a cancel or late answer after a restart needs it */ } }

  // 2. the turn is real from here: the chat log, the live events and the transcript
  const logOrigin = (origin && typeof origin === 'object' && origin.kind) ? { origin: logOriginOf(origin) } : undefined;
  appendConversationLog(agent, 'user', message, false, { ...(logOrigin ? { ...logOrigin, turn_id: turnId } : {}), ...(personLine ? { by: 'person' } : !logOrigin ? { by: 'program' } : {}) });
  try { tap = hubEvents.events.tapTurn(res, { agent, origin: turnOrigin, message, turnId, startedAt, images: [], by: personLine ? 'person' : (turnOrigin.kind === 'user' ? 'program' : null), starter }); } catch (e) { console.error(`[linked] ${agent}: turn_start publish failed: ${e.message}`); }
  try {
    const originKind = turnOrigin.kind ? String(turnOrigin.kind) : 'user';
    transcript.record({ agent, kind: 'user', text: message, turnId, origin: originKind, owner: null, meta: { ...(originKind === 'user' ? { by: personLine ? 'person' : 'program' } : {}), starter } });
    transcriptTap = transcript.tap(res, { agent, turnId, origin: originKind, owner: null });
  } catch (e) { try { console.error(`[transcript] ${agent}: tap failed: ${e.message}`); } catch { /* none */ } }
  openStream();
  if (typeof res.on === 'function') res.on('close', () => { if (!res.writableEnded && turnRegistry.get(agent) === turnTrack) turnTrack.detached = true; });
  for (const u of held.splice(0)) if (u.taskId === lt.taskId) onOne(u);
  if (state === 'submitted') { sendSSE(res, makeChunk('', model, { type: 'notice', message: waitingLine(so.queuePos) })); if (onLinkedProgress) { try { onLinkedProgress(waitingLine(so.queuePos)); } catch { /* best effort */ } } }
  pollTimer = setInterval(poll, LINKED_POLL_MS);
  deadline = setTimeout(() => settle('timeout'), runTtlMs + LINKED_QUEUE_TTL_MS + 60 * 1000);   // the three timers are cleared in cleanup(), whatever the end
  if (abortController.signal.aborted) onAbort();

  let assistantText = '', outcome = 'completed', lateNote = '', unfetched = false;
  try {
    const how = LINKED_TERMINAL.has(state) ? state : await terminal;
    if (how === 'canceled' || abortController.signal.aborted) { outcome = 'stopped'; assistantText = streamed; }
    else if (how === 'dropped' || how === 'timeout') {
      // the link did not come back in time: the answer will be written into this chat when it does (the messenger's late delivery)
      outcome = how;
      assistantText = streamed;
      lateNote = how === 'dropped' ? `The link to ${peer} dropped; the answer will appear here when it's back.` : `${display} took too long to answer; the answer will appear here if it still comes.`;
    } else {
      let task = null, fetchErr = null;
      try { task = await m.getRemote(L.linkId, lt.taskId, caller); } catch (e) { fetchErr = e; }
      const reason = fetchErr && fetchErr.code === 'result_too_large' ? 'result_too_large' : linkedTaskReason(task);
      const finalState = task ? linkedTaskState(task) : how;
      if (finalState === 'completed' && task) {
        const finalText = linkedTaskText(task);
        if (!finalText || finalText === streamed) assistantText = finalText || streamed;
        else if (finalText.startsWith(streamed)) { assistantText = finalText; sendSSE(res, makeChunk(finalText.slice(streamed.length), model)); }
        else {
          // the deltas that came do not match the answer (some were lost): the saved answer is the right one, the pages reload it
          assistantText = finalText;
          try { hubEvents.events.publish('chat_line', { agent, kind: 'linked_answer' }, { keep: false }); } catch { /* the line is saved */ }
        }
      } else if (reason === 'result_too_large') {
        assistantText = streamed;
        const note = '(The rest of the answer was too long to send over the link.)';
        sendSSE(res, makeChunk(`${streamed ? '\n\n' : ''}${note}`, model));
        assistantText = `${streamed}${streamed ? '\n\n' : ''}${note}`;
      } else if (finalState === 'canceled') { outcome = 'stopped'; assistantText = streamed; }
      else if (finalState === 'completed') {
        // the answer could not be fetched: the partial text is not saved as the answer and the task is not marked shown;
        // the late delivery (or the result stashed on this turn) writes the real one
        outcome = 'incomplete'; unfetched = true;
        lateNote = `The full answer from ${display} couldn't be fetched yet; it will appear here when it can be.`;
        assistantText = '';
      }
      else {
        outcome = 'error'; assistantText = streamed;
        const words = `${display} on ${peer} could not answer: ${reason ? linkedToolsLib.reasonWords(reason) : (fetchErr ? linkedToolsLib.codeWords(fetchErr.code) : 'it failed')}.`;
        turnError = new Error(words);
        sendSSE(res, { type: 'error', error: words, code: reason || finalState });
      }
    }
    if (lateNote) { sendSSE(res, makeChunk(`${streamed ? '\n\n' : ''}${lateNote}`, model)); assistantText = `${assistantText}${assistantText ? '\n\n' : ''}${lateNote}`; }
    // a late answer already written for this task (linkedShown) is not written a second time; a line this turn saves for a shown task
    // carries linkAnswer = taskId, so a late delivery that comes after finds it in the log and skips
    let showsTask = outcome !== 'dropped' && outcome !== 'timeout' && !unfetched;
    let shownWritten = false;
    if (assistantText && assistantText.trim() && !(lt.taskId && linkedShown.has(lt.taskId))) {
      shownWritten = appendConversationLog(agent, 'assistant', assistantText, false, showsTask && lt.taskId ? { linkAnswer: String(lt.taskId).slice(0, 80) } : undefined) === true;
      if (!shownWritten && showsTask) {
        // the answer could not be saved: the task is not marked shown (the messenger's late delivery writes it); the turn ends incomplete
        showsTask = false; outcome = 'incomplete';
        const note = `The answer from ${display} could not be saved here yet; it will appear when it can be.`;
        sendSSE(res, makeChunk(`\n\n${note}`, model));
        appendConversationLog(agent, 'assistant', note);   // best effort: the same failing log may refuse it too
      }
    }
    if (showsTask) linkedShown.add(lt.taskId);   // a dropped turn leaves the answer to the late delivery
    if (linkedShown.size > 500) linkedShown.delete(linkedShown.values().next().value);
    try { hubEvents.events.publish('chat_line', { agent, kind: 'linked_answer' }, { keep: false }); } catch { /* the pages reload on their own */ }
    sendSSE(res, makeChunk('', model, { type: 'turn_outcome', status: outcome === 'completed' ? 'completed' : 'incomplete' }));
  } catch (e) {
    turnError = e;
    sendSSE(res, { type: 'error', error: `The turn with ${display} on ${peer} failed: ${e && e.message ? e.message : e}` });
    try { sendSSE(res, makeChunk('', model, { type: 'turn_outcome', status: 'incomplete' })); } catch { /* none */ }
  } finally {
    const stopped = abortController.signal.aborted || outcome === 'stopped';
    cleanup();
    sendSSEDone(res);
    try { res.end(); } catch { /* gone */ }
    unregister();
    // a hand-off turn is told its FINAL answer and how the turn ended (a dropped or timed-out turn is not an end: the late delivery finishes it)
    if (onLinkedResult) { try { onLinkedResult({ taskId: lt.taskId, outcome: turnError && outcome === 'completed' ? 'error' : outcome, text: outcome === 'error' || turnError ? (turnError ? turnError.message : '') : (outcome === 'completed' ? assistantText : streamed) }); } catch { /* best effort */ } }
    if (res && typeof res.hubTurnEnded === 'function') { try { res.hubTurnEnded(!turnError && !stopped && outcome === 'completed'); } catch { /* best effort */ } }
    if (tap) { try { tap.finish(!turnError && !stopped && outcome === 'completed', turnError ? turnError.message : stopped ? 'stopped' : null); } catch (e) { console.error(`[linked] ${agent}: turn_end publish failed: ${e.message}`); } }
    if (transcriptTap) { try { transcriptTap.finish(!turnError && !stopped && outcome === 'completed', turnError ? turnError.message : stopped ? 'stopped' : null); } catch { /* none */ } }
  }
}
/** A message sent while a linked turn runs: an interjection to the other install's running turn. */
async function linkedInterject(agent, lt, message, ctx) {
  const m = linkedMessenger();
  if (!lt.taskId) return { success: false, error: `${lt.display} is still receiving your first message; try again in a moment.` };
  if (!m || typeof m.followUpRemote !== 'function') return { success: false, error: `The link to ${lt.peer} is not connected right now.` };
  if (Buffer.byteLength(message, 'utf8') > LINKED_PART_BYTES) return { success: false, error: 'That message is too long to add to a running answer (limit 4096 bytes).' };
  // Only the person (or agent) whose turn this is may add to it: the sender's label is computed as handleLinkedTurn computes it.
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  // an agent's note counts only from the hand-off runner (service) and only in the hand-off caller's own name
  if (c.source === 'agent' && c.service !== true && [...linkedHandOffTurns.values()].some((h) => h.lt === lt)) return { success: false, error: `${lt.display} is answering someone else right now; send your message when it's done.` };
  const fromAgent = c.source === 'agent' && typeof c.from === 'string' && c.from ? c.from : '';
  const person = c.accounts === false || c.userId == null || c.userId === '' ? 'owner' : String(c.userId);
  const sender = linkedCallerLabel(lt.linkId, fromAgent, person);
  if (sender !== lt.caller) return { success: false, error: `${lt.display} is answering someone else right now; send your message when it's done.` };
  let ack = null;
  try { ack = await m.followUpRemote(lt.linkId, lt.taskId, lt.caller, message); }
  catch { return { success: false, error: `The link to ${lt.peer} is not connected right now; your message was not delivered.` }; }
  if (!ack || ack.accepted !== true) return { success: false, error: `${lt.display} finished before your message arrived; send it as a new message.` };
  appendConversationLog(agent, 'user', message, false, { by: 'person' });
  return { success: true, queued: true, transport: 'link' };
}
/** The messenger's late delivery for a linked turn (link-tools deliver, destination.linked): the turn that sent it wrote the answer
 *  itself unless the link dropped and it let go; then the answer goes into the alias's chat, once (idempotent on the task id). */
async function deliverLinkedLate({ destination, result } = {}) {
  const agent = destination && typeof destination.agent === 'string' ? destination.agent : '';
  const taskId = result && typeof result.taskId === 'string' ? result.taskId : '';
  if (!agent || !taskId) return;
  // a hand-off's task: the late answer completes the hand-off (its report), whatever the alias's chat does with it
  const hoKey = `${result && result.linkId}/${taskId}`;
  let hoId = (destination && typeof destination.handOff === 'string' && destination.handOff ? destination.handOff : null) || linkedHandOffTasks.get(hoKey) || null;   // the messenger's destination carries the route of this very link: first
  if (!hoId) { try { hoId = getHandOffRunner().findByLinkTask(taskId, { linkId: result && result.linkId, caller: destination && destination.caller }); } catch { hoId = null; } }   // after a restart: the hand-off whose task id was saved
  if (hoId) {
    const st0 = String(result && result.state || '');
    if (st0 !== 'canceled') {
      const rec0 = linkedRecord(agent);
      const peer0 = (rec0 && rec0.linked && rec0.linked.peer) || (result && result.linkName) || 'the other install';
      try {
        const ok = getHandOffRunner().linkedResult(hoId, st0 === 'completed'
          ? { state: 'completed', text: typeof result.text === 'string' ? result.text : '' }
          : { state: 'failed', why: `${peer0} could not answer: ${linkedToolsLib.reasonWords(result && result.reason)}` });
        if (ok) linkedHandOffTasks.delete(hoKey);
      } catch { /* the hand-off is over or unknown */ }
    }
  }
  if (linkedShown.has(taskId)) return;
  // Written now, also while the same task's turn still runs: the messenger counts the delivery done when this returns, so the answer must
  // already be saved. appendLinkAnswer waits for the turn to end first, and the turn skips its own line when linkedShown has the task.
  const rec = linkedRecord(agent);
  const display = (rec && rec.display) || agent;
  const peer = (rec && rec.linked && rec.linked.peer) || (result && result.linkName) || 'the other install';
  const st = String(result && result.state || '');
  let text = '';
  if (st === 'completed') text = typeof result.text === 'string' ? result.text : '';
  else if (st === 'canceled') return;
  else text = `${display} on ${peer} could not answer: ${linkedToolsLib.reasonWords(result && result.reason)}.`;
  if (!text.trim()) return;
  if (!rec) return;   // the agent is no longer shared: nowhere to write
  await appendLinkAnswer(agent, text, { taskId });
  linkedShown.add(taskId);
}
try { linkedToolsLib.setLinkedDeliver(deliverLinkedLate); } catch { /* net is not available */ }

// A linked agent appears, goes or changes (lib/net/linked-agents onChange): every page re-reads its agent list, and the admins get one
// notice for the whole batch. Subscribed once, as soon as the module is there.
let linkedWatching = null;
const linkedLastState = new Map();   // alias -> state seen last (offline / idle / busy)
function linkedChangeNotice(batch) {
  const lines = [];
  const added = (batch && batch.added) || [], removed = (batch && batch.removed) || [], changed = (batch && batch.changed) || [];
  // "now shares" / "stopped sharing" notices come from the network core's roster notice (lib/net/index.js onRemoteRoster): not repeated here.
  for (const r of added) { if (r.linked) linkedLastState.set(r.name, r.linked.state); }
  for (const r of removed) linkedLastState.delete(r.name);
  for (const r of changed) {
    const was = linkedLastState.get(r.name), now = r.linked && r.linked.state;
    if (now) linkedLastState.set(r.name, now);
    if (now === 'offline' && was !== 'offline') {
      const w = linkedUnreachableWords(r);
      lines.push(w && /paused/.test(w) ? `${r.display || r.name} on ${r.linked.peer} is offline (the link is paused).` : `${r.display || r.name} on ${(r.linked && r.linked.peer) || 'the other install'} is offline (the link is down).`);
    } else if (was === 'offline' && now && now !== 'offline') lines.push(`${r.display || r.name} on ${r.linked.peer} is back online.`);
  }
  return lines;
}
function onLinkedChange(batch) {
  try { hubEvents.events.publish('agents_changed', {}, { keep: false }); } catch { /* pages refresh on their own */ }
  let lines = [];
  try { lines = linkedChangeNotice(batch); } catch { lines = []; }
  if (!lines.length) return;
  try {
    const r = require('./push').getPush().notify({ title: 'Linked agents', body: lines.slice(0, 5).join(' ') + (lines.length > 5 ? ` (and ${lines.length - 5} more)` : ''), url: '/' }, { adminsOnly: true, kind: 'notice' });
    if (r && typeof r.catch === 'function') r.catch(() => {});
  } catch { /* a notice never blocks the change */ }
}
function watchLinkedAgents() {
  if (linkedWatching) return;
  try {
    const la = linkedAgentsLib();
    if (!la || typeof la.onChange !== 'function') return;
    try { for (const r of (la.list() || [])) if (r && r.linked) linkedLastState.set(r.name, r.linked.state); } catch { /* none yet */ }
    linkedWatching = la.onChange(onLinkedChange) || true;
  } catch { /* linked agents are not available */ }
}
watchLinkedAgents();
// Linked agents: tests replace the linked-agents module and the messenger (test/linked-turn.test.js).
module.exports.__linked = {
  handleLinkedTurn, splitLinkedParts, linkedCallerRefusal, linkedStatusEntry, linkedChangeNotice, onLinkedChange, deliverLinkedLate,
  linkedInterject, linkedTurns, linkedShown, linkedPersonForQueue, linkedQueueSnapshot, linkedPersonFromSnapshot,
  setTest: (o) => { testLinked = o || null; linkedWatching = null; linkedLastState.clear(); if (testLinked) watchLinkedAgents(); },
};
/** The status entry a linked agent gets: { busy, offline, linked: true } (the spec's Status map entry). */
function linkedStatusEntry(rec) {
  const local = linkedTurns.has(rec.name) || turnRegistry.has(rec.name) || pendingChatRequests.has(rec.name);
  const st = rec.linked && rec.linked.state;
  const e = { busy: local || st === 'busy', offline: st === 'offline', linked: true };
  // roster-only busy = work over on the other install: the pages read `activity` as 'Busy on <peer>' (never "a Maestro task", no
  // timer from here). A turn started here keeps its own words (the status provider sets them from the turn).
  if (!local && st === 'busy') e.activity = 'busy on ' + ((rec.linked && rec.linked.peer) || 'the other install');
  return e;
}

/**
 * handleChatStream for a turn the net dispatcher started (ctx.net, set in-process only; never from a body). The turn is
 * registered on the real agent (turn id, busy, Stop, status; turnTrack.net, origin kind 'net') and runs through runNetTurn.
 * Nothing of the body but agent and message is used. It writes no conversation-log line, no transcript row, takes no consult
 * mailbox, marks no owner or member turn and starts nothing else (R1, R2).
 */
async function handleNetTurn(body, res, ctx) {
  const refuse = (status, code, error) => { try { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: error || netRules.REFUSALS[code] || code, code })); } catch {} };
  if (!require('./net/enabled').isOn()) return refuse(403, 'net_off');
  const n = netRules.normalizeNet(ctx.net);
  if (!n.ok) return refuse(n.code === 'level_refused' ? 403 : 400, n.code, n.error);
  const net = n.net;
  const agent = body && typeof body.agent === 'string' ? body.agent : '';
  const message = body && typeof body.message === 'string' && body.message.trim() ? body.message : '';
  if (!agent || !message) return refuse(400, 'bad_net', !agent ? 'Missing agent' : 'Missing message');
  const rec = temporalWorkers.isVirtual(agent) ? null : (await getAgents()).find(a => a && a.name === agent) || null;
  if (!rec) return refuse(404, 'not_shared');
  if (netRules.notShareable(rec)) return refuse(403, 'not_shareable');
  const sh = netRules.checkShare(net, agent);
  if (!sh.ok) return refuse(403, sh.code, sh.error);
  const netModel = (typeof sh.share.model === 'string' && sh.share.model) || await getAgentModel(agent);
  if (!netModel || codexCli.isCodexCliModel(netModel)) return refuse(400, 'unsupported_route');
  // R24/C: the model the task runner priced (in process only, ctx): a turn never runs on a model other than the one its spend was
  // reserved for; a changed model is refused as busy so the runner prices it again (409 keeps the queue policy)
  if (typeof ctx.pricedModel === 'string' && ctx.pricedModel !== netModel) return refuse(409, 'model_changed', 'The model changed since this request was priced.');
  { const restarting = require('./restart').restartGate.refusal(); if (restarting) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(restarting)); return; } }
  // the owner's override never applies to a link's request: halted or paused after a restore means no
  if (hubHalt.getHubHalt().isHalted()) { const st = hubHalt.getHubHalt().status(); res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'hub halted', reason: st.reason || null, at: st.at || null })); return; }
  if (require('./backup/recovery').active(path.join(__dirname, '..'))) return refuse(503, 'paused', 'Paused after a restore.');
  // Registered on the real agent, with no await between this check and the registration (one turn per agent)
  if (turnRegistry.has(agent)) return refuse(409, 'busy', 'Agent is busy');
  // the agent's person is on a live voice call with it: the call comes first (a queued task waits; checked with the busy check, no await between)
  { let onCall = true; try { onCall = voiceCall.onCall(agent) === true; } catch { /* fails closed */ } if (onCall) return refuse(409, 'busy', 'Agent is busy'); }
  const turnId = `${agent}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const startedAt = new Date().toISOString();
  const abortController = new AbortController();
  const origin = { kind: 'net', linkId: net.linkId };
  // starter (R1 gives the field to package A; A's line in handleChatStreamReserved never runs for a net turn, so it is set here)
  const starter = { kind: 'net', id: net.linkId };
  const turnTrack = { turnId, origin, startedAt, detached: false, abortController, tigerTeam: false, personKey: null, viaToken: false, tainted: true, typed: '', voice: false, net, starter };
  turnRegistry.set(agent, turnTrack);
  try { require('./tasks-view').poke('turn'); } catch {}
  let tap = null;
  try { tap = hubEvents.events.tapTurn(res, { agent, origin, message, turnId, startedAt, images: [], by: null, starter }); } catch (e) { console.error(`[net] ${agent}: turn_start publish failed: ${e.message}`); }
  if (typeof res.on === 'function') res.on('close', () => { if (!res.writableEnded && turnRegistry.get(agent) === turnTrack) turnTrack.detached = true; });
  if (typeof res.writeHead === 'function') res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
  let turnError = null;
  let revoked = false;   // the share was narrowed or taken away (or links switched off) mid-turn
  try {
    // The reply goes out only after a check made AFTER it was written: pieces are held and released by a check of the share (at
    // most every quarter second, and once more at the end). Once the share is narrowed or gone, or links are switched off, the
    // held text is dropped, nothing more goes out and the turn is stopped (the agent is free again).
    const scope = netRules.conversationScope(net, sh.share);
    let held = '', timer = null;
    const revoke = () => { if (revoked) return; revoked = true; held = ''; if (timer) { clearTimeout(timer); timer = null; } abortController.abort(); };
    const release = () => {
      timer = null;
      if (revoked || !held) return;
      if (!netTurnAllowed(agent, net, scope).ok) { revoke(); return; }
      const t = held; held = ''; sendSSE(res, makeChunk(t, 'net'));
    };
    const onDelta = (t) => { if (!t || revoked) return; held += t; if (!timer) { timer = setTimeout(release, 250); if (timer.unref) timer.unref(); } };
    const out = await runNetTurn({ agent, net, share: sh.share, message, signal: abortController.signal, turnId, onDelta, revoke, model: netModel });
    if (timer) { clearTimeout(timer); timer = null; }
    release();
    // R24: what the turn used goes to the in-process task runner (package A settles the spend with it); never into the stream
    if (out && out.usage && res && typeof res.hubNetUsage === 'function') { try { res.hubNetUsage(out.usage); } catch { /* ignore */ } }
    if (revoked) throw Object.assign(new Error('not_shared'), { code: 'not_shared' });
    sendSSE(res, makeChunk('', out.model, { type: 'net_result', turnId }));
  } catch (e) {
    turnError = e;
    const code = revoked ? 'not_shared' : e && e.code ? String(e.code) : 'failed';
    if (code !== 'cancelled') console.warn(`[net] ${agent}: link ${net.linkId}: ${code}`);
    sendSSE(res, { type: 'error', error: netRules.REFUSALS[code] || 'The request could not be answered.', code });
  } finally {
    const stopped = abortController.signal.aborted;
    sendSSEDone(res);
    try { res.end(); } catch {}
    if (turnRegistry.get(agent) === turnTrack) { turnRegistry.delete(agent); try { require('./tasks-view').poke('turn'); } catch {} }
    if (res && typeof res.hubTurnEnded === 'function') { try { res.hubTurnEnded(!turnError && !stopped); } catch {} }
    if (tap) { try { tap.finish(!turnError && !stopped, turnError ? String(turnError.code || turnError.message) : stopped ? 'stopped' : null); } catch {} }
  }
}

// A hub-started turn an admin asked for (lib/memory-health "condense"). Resolves { done } as soon as the hub has
// admitted the turn (the message is in the conversation; done resolves with the reply when the turn ends). Rejects
// when the hub refused it, with the hub's own reason and err.status (409 busy, 503 halted or paused after a restore,
// 404 no such agent), so the admin is never told a turn started when none did.
function startHubTurn(agentName, message, { origin = { kind: 'task', from: 'hub' }, body: extraBody = null, ctx = undefined, expectModel = null } = {}) {
  if (expectModel) ctx = { ...(ctx || {}), expectModel: String(expectModel) };   // internal only (ctx never comes from a request body); handleChatStreamReserved checks it
  return new Promise((resolve, reject) => {
    let status = 0, settled = false, body = '';
    const chunks = [];
    let finish = () => {};
    const done = new Promise(r => { finish = r; });
    const planLimit = planLimitLib.createLimitTracker({ classify: providerPacing.classify });   // did THIS turn die on the subscription plan's usage limit?
    let firstModel = null;   // the model of the first chunk that names one: what the turn really started on (a plan fallback or an auto pick can differ from the agent's configured model)
    const refuse = () => {
      let why = ''; try { why = JSON.parse(body).error || ''; } catch { why = body; }
      const e = new Error(String(why || `the hub refused the turn (${status || 'no answer'})`)); e.status = status || null;
      reject(e);
    };
    const sink = {
      writableEnded: false, destroyed: false,
      writeHead(code) { status = code; if (!settled && code >= 200 && code < 300) { settled = true; resolve({ done, limit: () => planLimit.limit(), model: () => firstModel }); } },
      write(data) {
        if (typeof data !== 'string' || !data.startsWith('data: ')) return;
        const json = data.slice(6).trim(); if (json === '[DONE]') return;
        try { const j = JSON.parse(json); if (!firstModel && typeof j.model === 'string') firstModel = planLimitLib.turnModelFrom(j.model, handOffTargetModel(agentName)); const c = j.choices?.[0]?.delta?.content; if (c) chunks.push(c); if (j.gateway) planLimit.note(j.gateway); } catch {}
      },
      end(data) { this.writableEnded = true; if (typeof data === 'string') body = data; if (!settled) { settled = true; refuse(); } },
      on() {}, once() {}, setHeader() {}, flushHeaders() {},
    };
    handleChatStream({ agent: agentName, message, origin, ...(extraBody || {}) }, sink, ctx)
      .then(() => { if (!settled) { settled = true; refuse(); } finish(chunks.join('')); })
      .catch(e => { console.error(`[chat] hub turn for ${agentName} failed: ${e.message}`); if (!settled) { settled = true; reject(e); } finish(''); });
  });
}

// A hand-off turn to a linked agent (run on the other install, over the link): one turn, 2 h run time. done resolves with the FINAL answer
// (handleLinkedTurn reports it through ctx.onLinkedResult); a dropped or timed-out turn never resolves, the hand-off stays running
// until the late delivery (deliverLinkedLate) or the no-answer limit.
const LINKED_HAND_OFF_RUN_MS = 2 * 60 * 60 * 1000, LINKED_QUEUE_MS = 10 * 60 * 1000;
const linkedHandOffTurns = new Map();   // hand-off id -> { agent, lt }: the linked turn that runs it (notes and a cancel go there)
const linkedHandOffTasks = new Map();   // link id/task id -> hand-off id (a late answer completes the hand-off)
async function startLinkedHandOff(agent, message, origin) {
  const runner = getHandOffRunner();
  const r = runner.get(origin.handOff);
  const rec = linkedRecord(agent);
  const peer = (rec && rec.linked && rec.linked.peer) || 'the other install';
  let result = null, got = () => {};
  const gotP = new Promise((res) => { got = res; });
  const ctx = {
    service: true, handOffId: origin.handOff,
    onLinkedProgress: (text) => { try { runner.linkProgress(origin.handOff, text); } catch { /* best effort */ } },
    onLinkedResult: (x) => { result = x; got(x); },
  };
  const t = await startHubTurn(agent, message, { origin, body: { consultation_depth: 1, ...(r && r.linkedPerson ? { linked_person: r.linkedPerson } : {}) }, ctx });
  { const lt0 = linkedTurns.get(agent), reg = turnRegistry.get(agent);
    if (lt0 && reg && reg.origin && reg.origin.handOff === origin.handOff) linkedHandOffTurns.set(origin.handOff, { agent, lt: lt0, taskId: lt0.taskId || null }); }
  const done = t.done.then(async () => {
    const x = result || await Promise.race([gotP, new Promise((res) => setTimeout(() => res(null), 50))]);
    if (!x) return '';
    if (x.outcome === 'completed') { if (!String(x.text || '').trim()) { runner.linkedResult(origin.handOff, { state: 'completed', text: '' }); return ''; } return x.text; }
    if (x.outcome === 'dropped' || x.outcome === 'timeout' || x.outcome === 'incomplete') {
      runner.linkDropped(origin.handOff, { peer, taskId: x.taskId, ttlMs: LINKED_HAND_OFF_RUN_MS + 10 * 60 * 1000 });
      return runner.awaitLinked(origin.handOff);   // not finished: the late answer (or the limit) ends it, then this resolves
    }
    if (x.outcome === 'stopped') return x.text || '';
    runner.linkedResult(origin.handOff, { state: 'failed', why: x.text || `${peer} could not answer` });
    return '';
  });
  // the registration stays while the hand-off is open (also after the turn is gone, e.g. a dropped link): a note or a cancel still finds it
  done.then(() => linkedRegistration(origin.handOff), () => linkedRegistration(origin.handOff));
  return { done };
}
/** The linked turn registered for an open hand-off (with the task id it kept); gone once the hand-off left the open state. */
function linkedRegistration(id) {
  const reg = id ? linkedHandOffTurns.get(id) : null;
  if (!reg) return null;
  let r = null; try { r = getHandOffRunner().get(id); } catch { r = null; }
  if (!r || !['queued', 'running', 'waiting'].includes(r.state)) { linkedHandOffTurns.delete(id); return null; }
  if (!reg.taskId && reg.lt && reg.lt.taskId) reg.taskId = reg.lt.taskId;
  return reg;
}
// A cancel over the link that must not be lost: marked pending on the hand-off first, cleared once the other install has it
// (or no longer knows the task); an unreachable link keeps it pending and the runner's tick tries again.
const LINK_CANCEL_GONE = new Set(['not_found', 'task_not_found', 'wrong_state', 'expired']);
const linkCancelBusy = new Set();
function requestLinkedCancel(handOffId, linkId, taskId, caller) {
  const key = `${linkId}/${taskId}`;
  if (linkCancelBusy.has(key)) return Promise.resolve();
  const runner = () => { try { return handOffId ? getHandOffRunner() : null; } catch { return null; } };
  const done = () => { const h = runner(); if (h && typeof h.linkCancelDone === 'function') { try { h.linkCancelDone(handOffId); } catch { /* best effort */ } } };
  const h0 = runner();
  if (h0 && typeof h0.linkCancelPending === 'function') { try { h0.linkCancelPending(handOffId); } catch { /* best effort */ } }
  linkCancelBusy.add(key);
  return Promise.resolve().then(() => {
    const m = linkedMessenger();
    if (!m || typeof m.cancelRemote !== 'function') throw new Error('no link messenger');
    return m.cancelRemote(linkId, taskId, caller);
  }).then(done, (e) => {
    const code = e && typeof e.code === 'string' ? e.code : '';
    if (LINK_CANCEL_GONE.has(code) || /^TASK_STATE_(COMPLETED|CANCELED|CANCELLED|FAILED|REJECTED)$/.test(code)) done();
  }).finally(() => { linkCancelBusy.delete(key); });
}

function linkedTaskOf(id, reg) {
  if (reg && (reg.taskId || (reg.lt && reg.lt.taskId))) return reg.taskId || reg.lt.taskId;
  for (const [k, hid] of linkedHandOffTasks) if (hid === id) return k.slice(k.indexOf('/') + 1);
  return null;
}

// ── Build Team (server.js POST /api/agents/:name/build-team) ─────────────────────────────────────────
// One run per main agent (buildTeamRuns, defined with ownerTurnAgents above).
/**
 * Start the lead's Build Team turn: origin {kind:'build_team', for, label}, an owner turn (the route has judged the caller:
 * an admin's own signed-in browser session, ctx.buildTeam). Resolves { ok, lead, turnId }; rejects with err.status (409 busy or
 * already building, 503 halted or paused, 404 no such agent) and the hub's own words, so a person is never told a turn
 * started when none did.
 */
async function startBuildTeam({ primary, display, lead, message, userId = null }) {
  if (buildTeamRuns.has(primary)) { const e = new Error(`already building a team for ${display || primary}`); e.status = 409; throw e; }
  buildTeamRuns.set(primary, 'pending');
  try {
    const r = await startHubTurn(lead, message, {
      origin: { kind: 'build_team', for: primary, label: `Building a team for ${String(display || primary).slice(0, 60)}` },
      body: { owner_turn: true },
      ctx: { userId, service: false, accounts: (() => { try { return hubAuthMod.getAuth().hasUsers(); } catch { return true; } })(), admin: true, buildTeam: true },
    });
    const t = turnRegistry.get(lead);
    const turnId = t && t.origin && t.origin.kind === 'build_team' && t.origin.for === primary ? t.turnId : null;
    if (turnId) buildTeamRuns.set(primary, turnId);
    r.done.then(() => { buildTeamRuns.delete(primary); }, () => { buildTeamRuns.delete(primary); });
    return { ok: true, lead, turnId };
  } catch (e) { buildTeamRuns.delete(primary); throw e; }
}
// ── Set up teams (server.js POST /api/team-setup/start and /offer) ──────────────────────────────────
/**
 * Start the lead's Set up teams turn: origin {kind:'team_setup', label}, an owner turn like Build Team (the route has judged the
 * caller: an admin's own signed-in browser session, ctx.teamSetup). One run for the whole install. Resolves { ok, lead, turnId };
 * rejects with err.status (409 busy or already running, 503 halted).
 */
async function startTeamSetup({ display, lead, message, userId = null }) {
  if (teamSetupRuns.has('run')) { const e = new Error('already setting up teams'); e.status = 409; throw e; }
  teamSetupRuns.set('run', 'pending');
  try {
    const r = await startHubTurn(lead, message, {
      origin: { kind: 'team_setup', label: 'Setting up teams' },
      body: { owner_turn: true },
      ctx: { userId, service: false, accounts: (() => { try { return hubAuthMod.getAuth().hasUsers(); } catch { return true; } })(), admin: true, teamSetup: true },
    });
    const t = turnRegistry.get(lead);
    const turnId = t && t.origin && t.origin.kind === 'team_setup' ? t.turnId : null;
    if (turnId) teamSetupRuns.set('run', turnId);
    r.done.then(() => { teamSetupRuns.delete('run'); }, () => { teamSetupRuns.delete('run'); });
    return { ok: true, lead, turnId };
  } catch (e) { teamSetupRuns.delete('run'); throw e; }
}
// ── Optimize team (server.js POST /api/agents/:name/optimize-team) ───────────────────────────────────
// One run per main agent (optimizeTeamRuns, defined with buildTeamRuns above).
/**
 * Start the review turn: origin {kind:'optimize_team', for, label}, an owner turn (the route has judged the caller: an admin's own
 * signed-in browser session, ctx.optimizeTeam). The reviewer is the lead, or the boss itself when its content stays on its own
 * service. Resolves { ok, reviewer, turnId }; rejects with err.status (409 busy or already reviewing, 503 halted or paused, 404 no such agent).
 */
async function startOptimizeTeam({ primary, display, reviewer, message, userId = null }) {
  if (optimizeTeamRuns.has(primary)) { const e = new Error(`already reviewing the team of ${display || primary}`); e.status = 409; throw e; }
  optimizeTeamRuns.set(primary, 'pending');
  try {
    const r = await startHubTurn(reviewer, message, {
      origin: { kind: 'optimize_team', for: primary, label: `Reviewing the team of ${String(display || primary).slice(0, 60)}` },
      body: { owner_turn: true },
      ctx: { userId, service: false, accounts: (() => { try { return hubAuthMod.getAuth().hasUsers(); } catch { return true; } })(), admin: true, optimizeTeam: true },
    });
    const t = turnRegistry.get(reviewer);
    const turnId = t && t.origin && t.origin.kind === 'optimize_team' && t.origin.for === primary ? t.turnId : null;
    if (turnId) optimizeTeamRuns.set(primary, turnId);
    r.done.then(() => { optimizeTeamRuns.delete(primary); }, () => { optimizeTeamRuns.delete(primary); });
    return { ok: true, reviewer, turnId };
  } catch (e) { optimizeTeamRuns.delete(primary); throw e; }
}
/** Every hand-off record the hub holds now ({ caller, target, state, createdAt, ... }), for the team review's counts; [] when the store can't be read. */
function handOffRecordsNow() { try { return [...getHandOffRunner().items.values()]; } catch { return []; } }
/** The models and providers this install can reach, as the spawn_workers catalogue lists them: [{id, provider, tier}]. */
async function teamModelFacts() {
  try {
    const cat = workerCatalogStale() ? await refreshWorkerCatalog() : _twCatalog;
    const list = temporalWorkers.curateCatalog(cat.available || [], cat.sdkInfo || [], 4);
    const tierOf = require('./model-tiers').tierOf;
    return list.map(c => ({ id: c.id, provider: temporalWorkers.providerOf(c.id), tier: tierOf(c.id) || undefined }));
  } catch { return []; }
}

// ── Hand-offs (lib/hand-offs) ─────────────────────────────────────────────
// A primary agent hands a long job to another agent and stays free. The target's turns run at consult depth (the tool
// exclusions of a consultation: no money or wallet tools, no further hand-offs or owner marks; no connector_access) and
// carry origin.handOff, never consulted_by (the target's own jobs and tasks report to itself and stay in the hand-off).
const HAND_OFF_ID = /^ho-[0-9a-f]{8}$/;
let _handOffRunner = null;
function handOffHook(what, id, reply, agent) {
  try {
    const r = getHandOffRunner();
    if (what === 'started') {
      // a continuation of a hand-off that is over (cancelled, failed) or isn't this agent's: that turn is stopped
      if (r.turnStarted(id, agent) === false) { console.log(`[hand-offs] ${agent}: a continuation of ${id}, which is over or not its own: stopped`); stopAgentTurn(agent); }
    } else r.turnEnded(id, reply, agent);
  } catch (e) { console.warn(`[hand-offs] ${what} hook failed: ${e.message}`); }
}
// strict: a lookup that fails throws (the runner then keeps the hand-off waiting) instead of reading as "nothing left"
function handOffContinuations(id, { strict = false } = {}) {
  const tasks = (() => { try { return getScheduledTasks().list(scheduledTasks.OWNER, { includeDone: false }).filter(t => t.handOff === id && (t.status === 'active' || t.status === 'paused' || t.status === 'held' || t.queued)); } catch (e) { if (strict) throw e; return []; } })();   // held: after a restore, waiting on the owner
  const jobsOpen = (() => { try { const runner = getJobRunner(); return runner.openFor ? runner.openFor(id) : []; } catch (e) { if (strict) throw e; return []; } })();
  return { tasks, jobs: jobsOpen };
}
/** What a waiting hand-off waits for, from its continuations: the earliest next run of an ACTIVE tagged task (a paused or held
 *  one has no time to show), else a task without a time, else an open tagged job, else null (nothing pending). */
function handOffNextStep(c) {
  const tasks = (c && c.tasks) || [], jobs = (c && c.jobs) || [];
  const times = tasks.filter(t => t && t.status === 'active').map(t => t.nextRunAt).map(v => (typeof v === 'number' ? v : Date.parse(v))).filter(Number.isFinite);
  if (times.length) return { kind: 'task', at: Math.min(...times) };
  if (tasks.length) return { kind: 'task', at: null };
  if (jobs.length) return { kind: 'job' };
  return null;
}
/** The model an agent runs on (for the plan-limit lookups of a waiting hand-off), or null. */
function handOffTargetModel(agent) {
  try { const a = require('./agents').getAgentsSync().find((x) => x && x.name === agent); return a && typeof a.model === 'string' ? a.model : null; } catch { return null; }
}
function planLimitDeps() {
  const d = {};
  try { d.planUsage = planUsage.getPlanUsage(); } catch { /* no plan data */ }
  try { d.codexUsage = require('./codex-usage').getCodexUsage(); } catch { /* no codex data */ }
  return d;
}
function getHandOffRunner() {
  if (_handOffRunner) return _handOffRunner;
  const handOffs = require('./hand-offs');
  _handOffRunner = handOffs.getHandOffs({
    dataDir: path.join(HUB_DIR, 'data'),
    // interrupted hand-offs resume by themselves (setting autoResume, default on; lib/hand-offs.js decides when)
    autoResume: () => { try { return require('./settings').getSetting('autoResume', true) !== false; } catch { return true; } },
    // one line in the caller's chat, no turn started: written between the caller's turns, like a link answer (appendLinkAnswer)
    notice: (callerAgent, text, meta) => {
      if (!callerAgent || !text) return;
      // the caller must still be the agent that started the hand-off (same stamp as the record's callerStamp); else nothing is written
      let allowed = true;
      try {
        const ho = require('./hand-offs'), agentsLib = require('./agents');
        allowed = ho.noticeAllowed(meta, agentsLib.agentIdentity(callerAgent), (a, b) => agentsLib.sameAgentIdentity(a, b));
      } catch { allowed = false; }
      if (!allowed) { console.warn(`[hand-offs] resume notice for ${callerAgent} not written: that agent is no longer the one that started the hand-off`); return; }
      appendLinkAnswer(callerAgent, '[Hub notice] ' + String(text), { kind: (meta && meta.kind) || 'hand_off_resume', ...(meta && meta.callerStamp && !String(meta.callerStamp).startsWith('linked:') ? { identity: meta.callerStamp } : {}) })
        .catch((e) => console.warn(`[hand-offs] could not write the resume notice for ${callerAgent}: ${e && e.message}`));
    },
    planResetFor: (agent) => require('./plan-limit').planResetFor(handOffTargetModel(agent), planLimitDeps()),
    planAvailable: (agent, o) => require('./plan-limit').planAvailable(handOffTargetModel(agent), { ...planLimitDeps(), since: o && o.since }),
    modelOf: handOffTargetModel,
    startTurn: (agent, message, { origin, expectModel }) => {
      if (expectModel && !linkedRecord(agent)) {
        const nowModel = handOffTargetModel(agent);
        // the model changed since the hand-off bound it: nothing starts; the 409 path puts the state back and the next tick decides
        if (!require('./hand-offs').dispatchModelOk(expectModel, nowModel)) { const e = new Error('the agent model changed'); e.status = 409; throw e; }
      }
      const ho = { kind: 'hand_off', from: origin.from, handOff: origin.handOffId, label: origin.label, ...(origin.member ? { member: true } : {}) };
      if (linkedRecord(agent)) return startLinkedHandOff(agent, message, ho);
      return startHubTurn(agent, message, { origin: ho, body: { consultation_depth: 1 }, expectModel });
    },
    // behaviour change lead-follow-through: a report the person asked for (hand_off report_to_owner) says so; wakeAgent marks that turn
    // for the owner and runs the lead's follow-up reminder when it ends (both only with the change on)
    deliver: (agent, message, meta) => wakeAgent(agent, message, null, {
      kind: 'hand_off_report', from: meta.from, handOffReport: meta.handOffId, label: meta.label, ...(meta.member ? { member: true } : {}),
      ...(meta.reportToOwner === true ? { reportToOwner: true, ownerPersonKey: meta.ownerPersonKey || null } : {}),
    }),
    // a cancel ends the hand-off with no report: the reminder runs at once. (After a report, wakeAgent's reply callback runs it.)
    onEnded: (r) => { if (r && r.state === 'cancelled') followUpNudge(r); },
    isAgentActive,
    agentExists: async (name) => !!linkedRecord(name) || (await getAgents()).some(a => a.name === name),
    hasContinuation: (id) => { const c = handOffContinuations(id, { strict: true }); return c.tasks.length > 0 || c.jobs.length > 0; },
    // strict: a lookup that fails throws, and the view then leaves next out (the page says "Working"), never "nothing pending"
    nextStepOf: (id) => handOffNextStep(handOffContinuations(id, { strict: true })),
    cancelContinuations: (id) => {
      const c = handOffContinuations(id);
      for (const t of c.tasks) { try { getScheduledTasks().action(t.id, scheduledTasks.OWNER, 'cancel'); } catch (e) { console.warn(`[hand-offs] could not cancel task ${t.id}: ${e.message}`); } }
      for (const j of c.jobs) { try { getJobRunner().cancel(j.id, j.owner); } catch (e) { console.warn(`[hand-offs] could not cancel job ${j.id}: ${e.message}`); } }
    },
    // review r4 (hand-off identity): a note or a stop reaches the target's running turn only when that turn is this
    // hand-off's (its origin carries the id from admission on), never the person's own chat with that agent
    // who: { from } the agent that sent the note (the hand-off's caller): the history line and the live item say an agent sent it
    onLinkedEnded: (id) => { linkedHandOffTurns.delete(id); },
    retryLinkCancel: (r) => { requestLinkedCancel(r.id, r.linkId, r.linkTask, r.linkCaller); },   // a cancel the other install has not got yet is tried again by the tick
    interject: (agent, text, id, who) => {
      // a linked target: the linked turn registered for this hand-off gets the note, over the link, in the caller's name
      const lh = linkedRegistration(id);
      if (lh) {
        // also after the turn is gone (a dropped link): linkedInterject answers plainly that the link is down, never a silent queue
        return linkedInterject(lh.agent, lh.lt, text, { source: 'agent', from: who && typeof who.from === 'string' ? who.from : null, service: true }).then((v) => !!(v || {}).success, () => false);
      }
      const t = turnRegistry.get(agent);
      if (!id || !(t && t.origin && t.origin.handOff === id)) return false;
      try {
        const res = handleInterjection({ agent, message: text }, { source: 'agent', from: who && typeof who.from === 'string' ? who.from : null });
        // a linked agent answers later (the other install acknowledges): hand the promise back, the runner waits for it
        if (res && typeof res.then === 'function') return res.then((v) => !!(v || {}).success, () => false);
        return !!(res || {}).success;
      } catch { return false; }
    },
    stopTurn: (agent, id) => {
      const lh = id ? linkedHandOffTurns.get(id) : null;   // the runner has already marked a cancel, so no open-state check here (_wakeLinked drops the entry after)
      if (lh) {
        // a linked turn: aborting it sends CancelTask; with no abortController, or once the turn is gone, the task is cancelled directly
        if (linkedTurns.get(lh.agent) === lh.lt) { const t = turnRegistry.get(lh.agent); if (t && t.abortController) { t.abortController.abort(); return; } }
        const m = linkedMessenger(); const tid = linkedTaskOf(id, lh);
        if (tid && !lh.lt.cancelSent) { lh.lt.cancelSent = true; requestLinkedCancel(id, lh.lt.linkId, tid, lh.lt.caller); }   // no messenger yet: kept pending and retried
        return;
      }
      if (id) {   // after a restart nothing is registered in memory: the saved task id, link and caller still reach the other install
        try {
          const r0 = getHandOffRunner().get(id);
          if (r0 && r0.linked && r0.linkTask && r0.linkId && r0.linkCaller) {
            if (!r0.linkCancelSent) {
              r0.linkCancelSent = true;
              requestLinkedCancel(id, r0.linkId, r0.linkTask, r0.linkCaller);
            }
            return;
          }
        } catch { /* nothing to cancel over the link */ }
      }
      const t = turnRegistry.get(agent);
      if (!id || !(t && t.origin && t.origin.handOff === id)) return;
      try { stopAgentTurn(agent); } catch {}
    },
    filesFolderFor: (agent) => {
      try {
        const rec = (require('./agents').getAgentsSync() || []).find(a => a && a.name === agent);
        if (!rec) return null;
        const memberOwned = !!rec.owner && !adminIdSet().has(String(rec.owner));
        return require('./files').getFiles().rootForAgent(rec, { memberOwned });
      } catch { return null; }
    },
    // who an agent is: its box id (or its name, from before box ids), unchanged by a model switch or any other edit;
    // a deleted and re-made agent of the same name is another one (lib/agents agentIdentity)
    stampOf: (name) => { const lr = linkedRecord(name); return lr && lr.linked ? `linked:${lr.linked.linkId}/${lr.linked.slug}` : require('./agents').agentIdentity(name); },   // a linked agent: its link and slug (another slug is another agent)
    sameAgent: (stored, now) => require('./agents').sameAgentIdentity(stored, now),
    ownerOf: (name) => { const rec = (require('./agents').getAgentsSync() || []).find(a => a && a.name === name); return rec && rec.owner ? String(rec.owner) : null; },
    // a report no agent may receive: a phone notice to the caller's owner (a member; the admins too when it reached none of
    // the member's devices), else to the admins. Agent names only: the topic stays in the app (a lock screen shows notices).
    notifyOwner: async (r, why) => {
      const push = require('./push').getPush();
      const payload = {
        title: 'A task ended without its report',
        body: `The task ${r.caller} gave ${r.target} could not be reported: ${why}. The work is in ${r.target}'s Files, in the hand-offs folder.`.slice(0, 300),
        url: '/', tag: `hand-off-${r.id}`,
      };
      console.log(`[hand-offs] ${payload.title} (${r.id}): ${payload.body}`);
      let sent = 0;
      if (r.callerOwner && !adminIdSet().has(String(r.callerOwner))) {
        const m = await push.notifyUsers(payload, [r.callerOwner], { kind: 'other' });
        sent = (m && m.sent) || 0;
        if (sent) return { sent };
      }
      const a = await push.notify(payload, { adminsOnly: true, kind: 'other' });
      return { sent: sent + ((a && a.sent) || 0) };
    },
    mayTarget: (caller, target) => consultAllowed(caller, target),
    // a report the caller's conversation already holds (the hub stopped between delivering it and saving that)
    alreadyDelivered: (caller, id) => {
      for (const l of tailLines(path.join(CONV_DIR, `${caller}.jsonl`), 400)) {
        try { const e = JSON.parse(l.text); if (e && e.origin && e.origin.handOffReport === id) return true; } catch {}
      }
      return false;
    },
    // the person is on a voice call with that agent: the hand-off's turn or report waits until the call ends or they say now
    holds: (agent, r) => voiceCall.holds(agent, { id: `hand_off:${r.id}:${r.state}`, kind: 'hand_off', label: `Hand-off: ${r.topic}`, from: agent === r.caller ? r.target : r.caller }),
  });
  return wireBackgroundCount(_handOffRunner);
}
/** Background work (lib/background-work): an agent's count is checked, and the `background` event published when it changed,
 *  after every state save of the hand-off runner and the job runner (each state change ends in one), and when a temporary
 *  worker starts or is released (temporal-workers change hook). A 15 s timer in the same module is the safety net. */
function backgroundRecheck() { try { require('./background-work').getBackgroundWork().recheckSoon(); } catch (e) { console.warn(`[background] recheck failed: ${e.message}`); } try { require('./tasks-view').poke('work'); } catch {} }   // the second call: the Tasks view's `tasks_changed` (debounced there; published only when the picture changed)
function wireBackgroundCount(runner) {
  if (!runner || runner._bgWired || typeof runner._save !== 'function') return runner;
  runner._bgWired = true;
  const save = runner._save;
  runner._save = function (...a) { const r = save.apply(this, a); backgroundRecheck(); return r; };
  try { require('./background-work').getBackgroundWork().start(); } catch {}
  return runner;
}
temporalWorkers.setChangeHook(() => backgroundRecheck());
voiceCall.registerProducer('hand_off', { kick: () => { try { getHandOffRunner().tick(); } catch {} } });

function getScheduledTasks() {
  return scheduledTasks.getScheduledTasks({
    notify: wakeAgent,
    isAgentActive,
    agentExists: async (name) => (await getAgents()).some(a => a.name === name),
    agentNamesSync: () => require('./agents').getAgentsSync().map(a => a && a.name).filter(Boolean),   // a start-up note on agents named "owner" or "hub"
    isPrivileged: isLeadAgent,
    isKept: (n) => { try { return isIsolated((require('./agents').getAgentsSync() || []).find((a) => a && a.name === n)); } catch { return true; } },   // kept to itself: its own tasks only (lib/isolation); unreadable list: fail closed
    leadNames: leadAgentNames,
    haltRefusal: () => hubHalt.getHubHalt().refusal(),
    voiceCall,
    // a turn a restart cut short, or the plan's usage limit stopped, is resumed by itself (setting autoResume, default on; lib/scheduled-tasks decides when)
    autoResume: () => { try { return require('./settings').getSetting('autoResume', true) !== false; } catch { return true; } },
    modelOf: handOffTargetModel,
    planResetFor: (agent) => require('./plan-limit').planResetFor(handOffTargetModel(agent), planLimitDeps()),
  });
}

function getJobRunner() {
  return wireBackgroundCount(jobs.getJobRunner({
    voiceCall,
    haltRefusal: () => hubHalt.getHubHalt().refusal(),
    notify: wakeAgent,
    isAgentActive,
    agentExists: async (name) => (await getAgents()).some(a => a.name === name),
    mayReport: (from, to, o) => mayStartTurnFor(from, to, o),
    defaultCwd: (owner) => getAgentWorkspace(owner),
    // A job's process gets the owner's allow-listed environment (a temporary worker's is its parent's); a lead keeps the full one.
    // Any failure falls back to the filtered environment, never to the full one.
    envFor: (owner) => {
      try {
        const all = require('./agents').getAgentsSync() || [];
        let rec = turnAgentRecord(owner, all);
        if (!rec) { const v = temporalWorkers.getVirtual(owner); if (v && v.parent) rec = all.find(a => a.name === v.parent) || null; }
        return childEnv.envForAgent(rec, { isLead: leadFor(owner) });
      } catch { return childEnv.buildChildEnv(process.env); }
    },
    // A sandboxed agent's jobs run inside its container (temporary workers inside their parent's); refused when the
    // sandbox is unavailable rather than falling back to the host (review F05).
    boxFor: async (owner) => {
      const sb = sandboxLib.getSandbox();
      const all = await getAgents();
      let agent = turnAgentRecord(owner, all);
      if (!agent) { const v = temporalWorkers.getVirtual(owner); if (v && v.parent) agent = all.find(a => a.name === v.parent) || null; }
      if (!agent || !sb.isSandboxed(agent)) return null;
      if (!(await sb.available())) throw new Error('your sandbox is not available (Docker or the sandbox image is missing), so background jobs cannot run; ask the owner');
      const name = await sb.ensure(agent, { jobStart: true });
      return { name, mounts: sb.mountsFor(agent) };
    },
  }));
}
