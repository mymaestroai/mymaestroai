'use strict';
/**
 * The serving side of the message layer: what this install answers when a linked install asks (protocol-v1).
 * Answer level only in this phase. Every call re-reads the link and the share (live checks).
 */

const crypto = require('crypto');

const randomId = () => crypto.randomBytes(16).toString('hex');
const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const PAGE = 16;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const keysOk = (o, required, optional = []) =>
  Object.keys(o).every((k) => required.includes(k) || optional.includes(k)) && required.every((k) => Object.prototype.hasOwnProperty.call(o, k));
const bytes = (s) => Buffer.byteLength(s, 'utf8');
const posInt = (n) => Number.isInteger(n) && n > 0;
const idStr = (s) => typeof s === 'string' && s.length > 0 && s.length <= 128;
const callerOk = (s) => typeof s === 'string' && s.length >= 1 && s.length <= 80 && bytes(s) <= 320;
const wireState = (s) => 'TASK_STATE_' + String(s || '').toUpperCase().replace(/-/g, '_');
const KID = /^[A-Za-z0-9_.-]{1,64}$/;
// Frame budget (protocol "RPC and object dictionary"): N = h + 4*ceil(b/3) <= 32768 with h = 130 gives b <= 24477 on lanes 1..3;
// lane 0 is limited to 2048, so b <= 1437 there (CancelTask and its reply).
const MAX_BODY = 24477;
const MAX_BODY_LANE0 = 1437;
const bodySize = (result) => Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: '0'.repeat(32), result }));
// Refusals the task layer may raise before it admits anything: they map to an RPC error and leave no task row.
const PRE_ADMISSION = new Set(['denied', 'not_found', 'invalid_params', 'unsupported_route', 'conflict', 'unavailable']);
// The task layer refuses before admission by returning { state:'rejected', reason } with no task id (no row). Its reasons,
// as protocol errors (case 129). Anything unlisted is 'unavailable'.
const START_REFUSAL = {
  off: 'unavailable', unavailable: 'unavailable', link_not_active: 'unavailable',
  bad_request: 'invalid_params', too_large: 'invalid_params', attachments_unsupported: 'invalid_params',
  not_shared: 'not_found', unsupported_route: 'unsupported_route', denied: 'denied', conflict: 'conflict',
};
// An admitted task the task layer then refused carries one of the protocol's reasons on the wire.
const REJECT_REASON = { busy: 'busy', queue_full: 'busy', quota: 'quota', budget: 'quota' };

// Fields that prescribe a fetch, a credential or a callback (case 46/47): refused wherever they appear in metadata.
const FETCH_KEY = /^(\$ref|\$id|\$schema|url|uri|urls|href|src|endpoint|webhook|callback\w*|push\w*|authentication|authorization|credentials?|token|bearer|secret|password|apikey|api_key|headers|proxy)$/i;
function prescribesFetch(v, depth = 0) {
  if (depth > 16) return true;
  if (Array.isArray(v)) return v.some((x) => prescribesFetch(x, depth + 1));
  if (!isObj(v)) return false;
  return Object.keys(v).some((k) => FETCH_KEY.test(k) || prescribesFetch(v[k], depth + 1));
}
const META_KEYS = ['agent', 'caller', 'onBusy', 'queueTtlMs', 'runTtlMs'];
/** Only the listed metadata keys survive; every other key, at any depth, is dropped before application use (case 47). */
function stripMetadata(md) {
  const out = {};
  if (!isObj(md)) return out;
  for (const k of META_KEYS) if (Object.prototype.hasOwnProperty.call(md, k)) out[k] = md[k];
  return out;
}

function validPart(p) {
  if (!isObj(p)) return false;
  const k = Object.keys(p);
  if (k.length !== 1) return false;
  if (k[0] === 'text') return typeof p.text === 'string' && bytes(p.text) <= 4096;
  if (k[0] === 'data') return isObj(p.data);
  return false;   // raw parts: refused in this phase
}

const validate = {
  agentsList(params) {
    if (!isObj(params) || !keysOk(params, [], ['after'])) return 'invalid_params';
    if (params.after !== undefined && !idStr(params.after)) return 'invalid_params';
    return '';
  },
  sendMessage(params) {
    if (!isObj(params) || !keysOk(params, ['message', 'metadata'], ['configuration'])) return 'invalid_params';
    const m = params.message;
    if (!isObj(m) || !keysOk(m, ['messageId', 'role', 'parts'], ['contextId'])) return 'invalid_params';   // taskId: no resume yet
    if (typeof m.messageId !== 'string' || !HEX32.test(m.messageId)) return 'invalid_params';
    if (m.role !== 'ROLE_USER') return 'invalid_params';
    if (!Array.isArray(m.parts) || m.parts.length < 1 || m.parts.length > 16 || !m.parts.every(validPart)) return 'invalid_params';
    if (m.contextId !== undefined && !idStr(m.contextId)) return 'invalid_params';
    const md = params.metadata;
    // Unlisted metadata keys are stripped (stripMetadata) before use, not refused; a key that prescribes a fetch, a credential
    // or a callback is refused wherever it appears (case 47, 46).
    if (!isObj(md) || !keysOk(md, ['agent', 'caller'], Object.keys(md)) || prescribesFetch(md)) return 'invalid_params';
    if (!idStr(md.agent) || !callerOk(md.caller)) return 'invalid_params';
    if (md.onBusy !== undefined && md.onBusy !== 'queue' && md.onBusy !== 'reject') return 'invalid_params';
    if (md.queueTtlMs !== undefined && !posInt(md.queueTtlMs)) return 'invalid_params';
    if (md.runTtlMs !== undefined && !posInt(md.runTtlMs)) return 'invalid_params';
    const c = params.configuration;
    if (c !== undefined) {
      if (!isObj(c) || !keysOk(c, ['acceptedOutputModes'])) return 'invalid_params';
      if (!Array.isArray(c.acceptedOutputModes) || c.acceptedOutputModes.length > 16 ||
        !c.acceptedOutputModes.every((x) => x === 'text/plain' || x === 'application/json')) return 'invalid_params';
    }
    return '';
  },
  getTask(params) {
    if (!isObj(params) || !keysOk(params, ['id', 'metadata'], ['historyLength'])) return 'invalid_params';
    if (!idStr(params.id)) return 'invalid_params';
    if (!isObj(params.metadata) || !keysOk(params.metadata, ['caller']) || !callerOk(params.metadata.caller)) return 'invalid_params';
    if (params.historyLength !== undefined && params.historyLength !== 0) return 'invalid_params';
    return '';
  },
  cancelTask(params) {
    if (!isObj(params) || !keysOk(params, ['id', 'metadata'])) return 'invalid_params';
    if (!idStr(params.id)) return 'invalid_params';
    if (!isObj(params.metadata) || !keysOk(params.metadata, ['caller']) || !callerOk(params.metadata.caller)) return 'invalid_params';
    return '';
  },
  interject(params) {
    if (!isObj(params) || !keysOk(params, ['taskId', 'caller', 'text'])) return 'invalid_params';
    if (!idStr(params.taskId) || !callerOk(params.caller)) return 'invalid_params';
    if (typeof params.text !== 'string' || params.text.length < 1 || bytes(params.text) > 4096) return 'invalid_params';
    return '';
  },
  statusSubscribe(params) {
    if (!isObj(params) || !keysOk(params, ['enabled']) || typeof params.enabled !== 'boolean') return 'invalid_params';
    return '';
  },
  // file transfers (protocol "File state and flow control"): exact keys; names are display labels, never '.' or '..'
  filesBegin(params) {
    if (!isObj(params) || !keysOk(params, ['transfer', 'name', 'size', 'sha256'])) return 'invalid_params';
    if (!HEX32.test(String(params.transfer)) || !KID.test(String(params.name)) || params.name === '.' || params.name === '..') return 'invalid_params';
    if (typeof params.transfer !== 'string' || typeof params.name !== 'string') return 'invalid_params';
    if (!Number.isSafeInteger(params.size) || params.size < 0 || typeof params.sha256 !== 'string' || !HEX64.test(params.sha256)) return 'invalid_params';
    return '';
  },
  filesResume(params) {
    if (!isObj(params) || !keysOk(params, ['transfer', 'sha256'])) return 'invalid_params';
    return typeof params.transfer === 'string' && HEX32.test(params.transfer) && typeof params.sha256 === 'string' && HEX64.test(params.sha256) ? '' : 'invalid_params';
  },
  filesEnd(params) { return validate.filesResume(params); },
  filesAbort(params) {
    if (!isObj(params) || !keysOk(params, ['transfer'])) return 'invalid_params';
    return typeof params.transfer === 'string' && HEX32.test(params.transfer) ? '' : 'invalid_params';
  },
  modelsList: (params) => require('../model-serve').validate.modelsList(params),
  modelsChat: (params) => require('../model-serve').validate.modelsChat(params),
  modelsSessionClose: (params) => require('../model-serve').validate.modelsSessionClose(params),
};

// The other side's strict parser takes no string over 8192 UTF-8 bytes below the top level, so an answer is sent as parts of
// at most that size, cut between characters, never inside one; the caller joins them back without anything in between.
const PART_BYTES = 8192;
function splitText(text) {
  const buf = Buffer.from(String(text), 'utf8');   // a lone surrogate becomes U+FFFD here, which the parser accepts
  const out = [];
  let at = 0;
  while (at < buf.length) {
    let end = Math.min(at + PART_BYTES, buf.length);
    while (end < buf.length && end > at && (buf[end] & 0xc0) === 0x80) end--;   // back to the start of a character
    out.push(buf.toString('utf8', at, end));
    at = end;
  }
  return out;
}

function createServe({ linkId, kind, shares, rules, tasks, journal, ids = randomId, now = Date.now, bootId, getAgent, agentState, dataDir, modelDeps, modelServe, log,
  // transfers: the per-link transfer engine (lib/net/msg/transfer.js createTransfers), or a function returning it (null when off).
  // acceptModelResult(name, size) -> boolean: the caller side's say on a 'model-result' begin; absent means refuse.
  transfers, acceptModelResult,
  // releaseModelResult(transfer): the caller side takes back the allowance of a transfer that failed or was aborted (optional).
  // budget: { reserve, settle, release } (lib/net/budget.js); default the shared one.
  releaseModelResult, budget,
  // resultPublished(transfer, fileId): an accepted 'model-result' transfer published as this file (the caller side's pool learns the handle).
  resultPublished } = {}) {
  // Model sharing (lib/net/model-serve.js): its own rows (agent '_model'), its own handlers. Off (unavailable) without a data folder.
  const models = modelServe || (dataDir ? require('../model-serve').createModelServe({ linkId, shares, journal, dataDir, ids, now, bootId, log, deps: Object.assign({}, transfers && !(modelDeps && modelDeps.transfers) ? { transfers } : {}, modelDeps || {}) }) : null);
  const lookupAgent = getAgent || ((name) => {
    try { return require('../../agents').getAgentsSync().find((a) => a && a.name === name) || null; } catch { return null; }
  });
  let statusOn = false;
  const refused = new Map();   // taskId -> reason ('busy' | 'quota'): admitted-then-refused work the task layer did not record
  const unavailable = { error: 'unavailable' };

  const activeLink = () => {
    let l = null;
    try { l = shares.getLink(linkId); } catch { l = null; }
    return l && l.state === 'active' ? l : null;
  };

  function buildNet(link, share, caller, contextId, taskId = null) {
    // The share's own level, so a 'look' share is served as 'look' (its tools: link_read/link_grep/link_glob). 'answer',
    // 'look' and 'work' are all offered.
    const sl = share && typeof share.level === 'string' ? share.level : 'answer';
    const level = sl === 'look' || sl === 'work' ? sl : 'answer';
    const n = rules.normalizeNet({
      linkId, userId: (link && link.userId) || null, shareId: (share && share.id) || null, caller, taskId, contextId,
      level, knowledge: (share && share.knowledge) || 'persona', connectors: [], model: (share && share.model) || null,
    });
    return n.ok ? n.net : null;
  }

  function taskObject(t, taskId, contextId, withArtifacts) {
    const metadata = {};
    if (t.substate === 'queued' || t.substate === 'admitted') metadata.substate = t.substate;
    if (Number.isSafeInteger(t.queuePos) && t.queuePos >= 0) metadata.queuePos = t.queuePos;
    if (typeof t.reason === 'string' && KID.test(t.reason)) metadata.reason = t.reason;
    const out = { id: taskId, contextId, status: { state: wireState(t.state) }, metadata };
    const text = t.result && typeof t.result === 'object' ? t.result.text : (typeof t.result === 'string' ? t.result : null);
    if (withArtifacts && typeof text === 'string' && text) out.artifacts = [{ artifactId: taskId, parts: splitText(text).map((piece) => ({ text: piece })) }];
    return out;
  }

  /** The route of a task this install serves to this (link, caller); null for anything else. */
  function routeFor(taskId, caller) {
    let r = null;
    try { r = journal.getRoute(taskId); } catch { r = null; }
    if (!r || r.direction !== 'serving' || r.link_id !== linkId && r.linkId !== linkId) return null;
    if ((r.caller) !== caller) return null;
    return r;
  }

  // x_maestro: { icon, level } is an extra the asking side shows (an older install ignores it): the agent's emoji (1-8 characters,
  // no control characters) and the level this share is actually SERVED at ('answer', 'look' or 'work').
  function cardOf(agent, share) {
    const name = String(agent.displayName || agent.display || agent.name || '').slice(0, 80);
    const desc = typeof agent.blurb === 'string' ? agent.blurb : (typeof agent.description === 'string' ? agent.description : '');
    const x = { level: share && (share.level === 'look' || share.level === 'work') ? share.level : 'answer' };
    const ic = typeof agent.icon === 'string' ? agent.icon : '';
    if (ic && [...ic].length <= 8 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(ic) && !/[\ud800-\udfff]/.test(ic.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ''))) x.icon = ic;
    return {
      name, description: desc.slice(0, 400), version: '1', x_maestro: x,
      supportedInterfaces: [{ url: 'mmnet://paired', protocolBinding: 'urn:mymaestro:net:1', protocolVersion: '1.0' }],
      capabilities: { streaming: false, pushNotifications: false },
      defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'], skills: [],
    };
  }

  function shareOf(slug) { try { return shares.shareFor(linkId, slug); } catch { return null; } }

  /** The agent is still shared, still shareable, at a level this phase serves. */
  function liveAgent(agentName) {
    let share = null;
    try { share = shares.shareFor(linkId, agentName); } catch { share = null; }
    if (!share) return { error: 'not_found' };
    const agent = lookupAgent(agentName);
    if (!agent) return { error: 'not_found' };
    let why = 'x';
    try { why = rules.notShareable(agent); } catch { why = 'x'; }
    if (why) return { error: 'not_found' };
    return { share, agent };
  }

  /** The shared, still shareable agents of this link, ascending. */
  function visibleSlugs() {
    let list = null;
    try { list = shares.sharesOf(linkId); } catch { list = null; }
    const names = [];
    for (const e of (list && Array.isArray(list.agents) ? list.agents : [])) {
      const n = e && e.agent;
      if (typeof n !== 'string') continue;
      let ok = false;
      try {
        if (shares.shareFor(linkId, n)) { const a = lookupAgent(n); ok = !!a && !rules.notShareable(a); }
      } catch { ok = false; }
      if (ok && !names.includes(n)) names.push(n);
    }
    names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return names;
  }

  async function agentsList(params = {}) {
    if (!activeLink()) return unavailable;
    const names = visibleSlugs();
    const rest = params.after === undefined ? names : names.filter((n) => n > params.after);
    const page = rest.slice(0, PAGE);
    const result = { agents: page.map((slug) => ({ slug, card: cardOf(lookupAgent(slug), shareOf(slug)) })) };
    if (rest.length > PAGE) result.next = page[page.length - 1];
    return { result };
  }

  async function sendMessage(params, ctx = {}) {
    const link = activeLink();
    if (!link) return unavailable;
    const message = params.message;
    const metadata = stripMetadata(params.metadata);   // case 47: unlisted keys never reach the task layer
    const live = liveAgent(metadata.agent);
    if (live.error) return live;
    const caller = metadata.caller;
    let contextId = message.contextId;
    if (contextId !== undefined) {
      // only a context this install issued to the same (link, caller) continues (persisted: it survives a restart)
      let known = false;
      try { known = journal.hasContext(linkId, caller, contextId); } catch { known = false; }
      if (!known) return { error: 'not_found' };
    } else {
      contextId = ids();
    }
    const text = message.parts
      .map((p) => (typeof p.text === 'string' ? p.text : '```json\n' + JSON.stringify(p.data) + '\n```'))
      .join('\n\n');
    const net = buildNet(link, live.share, caller, contextId);
    if (!net) return { error: 'denied' };
    let r;
    try {
      r = await tasks.start({
        agent: metadata.agent, net, message: text, attachments: [], onBusy: metadata.onBusy || 'reject',
        queueTtlMs: metadata.queueTtlMs, runTtlMs: metadata.runTtlMs,
      });
    } catch (err) {
      const c = err && err.code;
      // Pre-admission refusals are RPC errors and leave no task row (case 129).
      if (PRE_ADMISSION.has(c)) return { error: c };
      // Admitted, then refused (agent busy under 'reject', share or budget exhausted): a rejected Task with the reason.
      if (c === 'busy' || c === 'quota') {
        const taskId = ids();
        refused.set(taskId, c);
        journal.putContext(linkId, caller, contextId);
        journal.putRoute({
          taskId, linkId, direction: 'serving', generation: ctx.generation, requestId: message.messageId,
          caller, bootId, destination: null, contextId,
        });
        return { result: { task: taskObject({ state: 'rejected', reason: c }, taskId, contextId, false) } };
      }
      throw err;
    }
    if (r && r.state === 'rejected' && !r.taskId) return { error: START_REFUSAL[r.reason] || 'unavailable' };   // no row
    if (!r || !r.taskId) throw new Error('no task');
    // The wire id is ours (32 hex, protocol "IDs"); the task layer's own id stays inside this install, in the route.
    const wireId = ids();
    journal.putContext(linkId, caller, contextId);
    journal.putRoute({
      taskId: wireId, localId: r.taskId, linkId, direction: 'serving', generation: ctx.generation, requestId: message.messageId,
      caller, bootId, destination: null, contextId,
    });
    const shown = r.state === 'rejected' ? Object.assign({}, r, { reason: REJECT_REASON[r.reason] || 'busy' }) : r;
    return { result: { task: taskObject(shown, wireId, contextId, false) } };
  }

  function scoped(id, caller) {
    const link = activeLink();
    if (!link) return { error: 'unavailable' };
    const route = routeFor(id, caller);
    if (!route) return { error: 'not_found' };
    const contextId = route.context_id || null;
    const localId = route.local_id || id;
    const net = buildNet(link, null, caller, contextId, localId);
    if (!net) return { error: 'not_found' };
    return { net, contextId, localId, generation: route.generation };
  }

  // models.list / models.chat (lib/net/model-serve.js)
  async function modelsList(params, ctx) { return models ? models.modelsList(params, ctx) : unavailable; }
  async function modelsChat(params, ctx) { return models ? models.modelsChat(params, ctx) : unavailable; }
  async function modelsSessionClose(params, ctx) { return models && typeof models.sessionClose === 'function' ? models.sessionClose(params, ctx) : unavailable; }

  async function getTask(params, ctx = {}) {
    if (models && activeLink() && models.has(params.id, params.metadata.caller)) return models.getTask(params.id, params.metadata.caller, ctx);   // a '_model' task
    const s = scoped(params.id, params.metadata.caller);
    if (s.error) return s;
    // work admitted under an earlier authorization generation (the share was narrowed since) shows its state, never its text
    const current = Number.isSafeInteger(ctx.generation) ? ctx.generation : (() => { try { const j = journal.get(linkId); return j ? j.generation : null; } catch { return null; } })();
    const mayRead = current != null && s.generation === current;
    let t = await tasks.get(s.localId, s.net);
    if (t && t.state === 'rejected') t = Object.assign({}, t, { reason: REJECT_REASON[t.reason] || 'busy' });
    if (!t && refused.has(params.id)) t = { state: 'rejected', reason: refused.get(params.id) };
    if (!t) return { error: 'not_found' };
    const out = taskObject(t, params.id, s.contextId || t.contextId || null, mayRead);
    // an answer held back because the share changed since: only a completed task has one; a failed or canceled task keeps
    // its own reason (turn_failed, link_stopped, ...)
    if (!mayRead && t.state === 'completed' && t.result && (typeof t.result === 'string' || typeof t.result.text === 'string')) out.metadata.reason = 'withheld';
    // Never truncate a terminal result silently: what does not fit one frame is refused (case 94).
    if (bodySize(out) > MAX_BODY) return { error: 'result_too_large' };
    return { result: out };
  }

  async function cancelTask(params) {
    if (models && activeLink() && models.has(params.id, params.metadata.caller)) {   // a '_model' task: aborts its inference
      const r = models.cancel(params.id, params.metadata.caller);
      if (r.result && bodySize(r.result) > MAX_BODY_LANE0) return { error: 'result_too_large' };
      return r;
    }
    const s = scoped(params.id, params.metadata.caller);
    if (s.error) return s;
    let t = refused.has(params.id) ? { state: 'rejected', error: 'wrong_state' } : await tasks.cancel(s.localId, s.net);
    if (!t) return { error: 'not_found' };
    if (t.error === 'finished' || (!t.error && t.ok)) {
      // the answer is always the task as stored, so the first and a repeated cancel give the same Task (case 57);
      // already completed, failed or rejected: wrong_state (case 124)
      const cur = await tasks.get(s.localId, s.net);
      if (cur && cur.state === 'canceled') t = cur;
      else if (t.error) return { error: 'wrong_state' };
    }
    if (t.error) {
      const st = String(t.state || '');
      const wrong = /^(completed|failed|rejected)$/.test(st) || t.code === 'wrong_state' || t.error === 'wrong_state';
      return { error: wrong ? 'wrong_state' : 'not_found' };
    }
    if (/^(completed|failed|rejected)$/.test(String(t.state || ''))) return { error: 'wrong_state' };
    const out = taskObject(t, params.id, s.contextId || t.contextId || null, false);
    if (bodySize(out) > MAX_BODY_LANE0) return { error: 'result_too_large' };
    return { result: out };
  }

  async function interject(params) {
    const s = scoped(params.taskId, params.caller);
    if (s.error) return s;
    const r = await tasks.followUp(s.localId, params.text, s.net);
    return { result: { accepted: !!r && r.ok === true } };
  }

  /** The status roster as protocol chunks: up to 16 agents each, the first with full:true; only slug and idle|busy|offline. */
  function statusChunks() {
    const agents = visibleSlugs().map((slug) => {
      let st = 'idle';
      if (typeof agentState === 'function') { try { st = agentState(slug); } catch { st = 'offline'; } }
      return { slug, state: st === 'idle' || st === 'busy' || st === 'offline' ? st : 'offline' };
    });
    const out = [];
    for (let i = 0; i < agents.length; i += 16) out.push({ full: i === 0, agents: agents.slice(i, i + 16) });
    return out.length ? out : [{ full: true, agents: [] }];
  }

  async function statusSubscribe(params, ctx = {}) {
    if (!activeLink()) return unavailable;
    statusOn = params.enabled === true;
    const sess = ctx && ctx.session;
    if (statusOn && sess && typeof sess.notify === 'function') {
      // the full snapshot follows the reply (on subscribe; a reconnect subscribes again)
      queueMicrotask(() => {
        if (!statusOn || !activeLink()) return;
        for (const c of statusChunks()) { try { sess.notify('x_maestro/status.patch', c, { lane: 2 }); } catch { /* best effort */ } }
      });
    }
    return { result: { enabled: statusOn } };
  }

  // ---- file transfers: files.begin/resume/end/abort and the native chunk and credit frames, through the link's engine ----
  const MODEL_NAMES = ['model-request', 'model-result'];
  const MODEL_FILE_MAX = 8000000;      // a model request or answer file (transfer-plan ruling 1)
  const DEFAULT_FILE_MB = 25;          // other names: the share's limits.fileMb (default 25 MB = 25,000,000 bytes)
  const FILE_ERRORS = { file_too_large: 'file_too_large', too_large: 'file_too_large', unknown_transfer: 'not_found', no_transfer: 'not_found', bad_digest: 'integrity' };
  const engineOf = () => { try { const t = typeof transfers === 'function' ? transfers() : transfers; return t && t.receiver ? t : null; } catch { return null; } };
  // Transfers this install admitted (begin passed every gate) and has not yet ended or lost: transfer -> { name, handle, result }.
  // handle: the link-budget reservation; result: the transfer holds the caller side's model-result allowance.
  const bound = new Map();
  const budgetOf = () => {
    if (budget) return budget;
    try { return require('../budget').getBudget(); } catch { return null; }
  };
  const fileMax = (name) => {
    if (MODEL_NAMES.includes(name)) return MODEL_FILE_MAX;
    let mb = DEFAULT_FILE_MB;
    try { const l = shares.sharesOf(linkId); if (l && l.limits && Number.isFinite(l.limits.fileMb) && l.limits.fileMb >= 0) mb = l.limits.fileMb; } catch { /* default */ }
    return Math.floor(mb * 1000000);
  };
  /** Free what a transfer held: its budget reservation and the model-result allowance (the transfer ended without a result). */
  function drop(transfer) {
    const b = bound.get(transfer);
    if (!b) return;
    bound.delete(transfer);
    if (b.handle) { try { const bg = budgetOf(); if (bg) bg.release(b.handle); } catch { /* the budget sweeps what is left */ } }
    if (b.result && typeof releaseModelResult === 'function') { try { releaseModelResult(transfer); } catch { /* ignore */ } }
  }
  /** The engine expired or aborted a transfer on its own (sweep, inactivity, boot) or dropped an unclaimed model file: free what it held. */
  function expire(transfer, name) {
    if (typeof transfer !== 'string') return;
    drop(transfer);
    // a published result nobody claimed held a pool place with no `bound` entry any more
    if (name === 'model-result' && typeof releaseModelResult === 'function') { try { releaseModelResult(transfer); } catch { /* ignore */ } }
  }
  /** The transfer finished and published: book what it used; the allowance stays consumed. */
  function settleBound(transfer, size) {
    const b = bound.get(transfer);
    if (!b) return;
    bound.delete(transfer);
    if (b.handle) { try { const bg = budgetOf(); if (bg) bg.settle(b.handle, { bytes: size }); } catch { /* ignore */ } }
  }
  const fileErr = (r) => {
    const raw = r && r.error;
    const k = typeof raw === 'string' ? raw : (raw && typeof raw.code === 'string' ? raw.code : 'internal_error');
    return { error: FILE_ERRORS[k] || k };
  };
  const sharesModels = () => { try { const l = shares.sharesOf(linkId); return !!(l && Array.isArray(l.models) && l.models.length > 0); } catch { return false; } };
  const modelOnly = (ctx) => !(ctx && Array.isArray(ctx.caps) && ctx.caps.includes('files1'));
  /** The first credit goes out right after the reply of a successful begin or resume. */
  function grantAfter(eng, transfer, ctx, rewind) {
    const sess = ctx && ctx.session;
    setImmediate(() => {
      try { const g = eng.receiver.grant(transfer, rewind ? { rewind: true } : undefined); if (g && g.transfer && sess && typeof sess.sendCredit === 'function') sess.sendCredit(g.credit || g); } catch { /* the sender asks again with resume */ }
    });
  }

  async function filesBegin(params, ctx) {
    if (!activeLink()) return unavailable;
    const eng = engineOf();
    if (!eng) return { error: 'unsupported' };
    if (MODEL_NAMES.includes(params.name)) {
      if (params.name === 'model-request') { if (!sharesModels()) return { error: 'denied' }; }
      else if (typeof acceptModelResult !== 'function') return { error: 'denied' };   // the caller side's say comes after the receiver took the transfer
    } else if (modelOnly(ctx)) return { error: 'unsupported' };
    if (params.size > fileMax(params.name)) return { error: 'file_too_large' };
    const r = await eng.receiver.begin({ transfer: params.transfer, name: params.name, size: params.size, sha256: params.sha256 });
    if (!r || r.error) return fileErr(r);
    // The gates that consume something run only after the receiver took the transfer (a refusal for busy leaves nothing held).
    // A transfer already bound (a retry of the same id) or already past its first chunk passed them before.
    if (!bound.has(params.transfer) && !(Number.isSafeInteger(r.next) && r.next > 0)) {
      const isResult = params.name === 'model-result';
      const refuse = (error) => { try { eng.receiver.abort({ transfer: params.transfer }); } catch { /* the sweep expires it */ } return { error }; };
      let handle = null;
      const bg = budgetOf();
      let res = null;
      try {
        // agent '_files' for every file: the link's rpm and concurrent checks skip it (the model chat holds its own reservation);
        // the byte and per-day checks still apply
        res = bg ? bg.reserve({ linkId, agent: '_files', estTokens: 1, estCost: 0, paid: false, estGpuMs: 0, estBytes: params.size }) : null;
      } catch { res = null; }
      if (!res || !res.ok) return refuse('quota');
      handle = res.handle || null;
      if (isResult) {
        let ok = false;
        try { ok = typeof acceptModelResult === 'function' && acceptModelResult(params.name, params.size, params.transfer) === true; } catch { ok = false; }
        if (!ok) { try { if (handle && bg) bg.release(handle); } catch { /* ignore */ } return refuse('denied'); }
      }
      bound.set(params.transfer, { name: params.name, handle, result: isResult });
    }
    grantAfter(eng, params.transfer, ctx);
    return { result: { transfer: r.transfer, chunkBytes: r.chunkBytes, next: r.next } };
  }
  /** resume, end, abort: under models1 alone only a transfer begun with a model name may be touched. */
  function mayTouch(params, ctx, eng) {
    if (!modelOnly(ctx)) return true;
    // the engine's persisted row for the transfer says which name it was begun with; an engine without that lookup falls back to
    // the transfers admitted in this process
    let name = null;
    if (eng && eng.receiver && typeof eng.receiver.nameOf === 'function') { try { name = eng.receiver.nameOf(params.transfer); } catch { name = null; } }
    else { const b = bound.get(params.transfer); name = b ? b.name : null; }
    return MODEL_NAMES.includes(name);
  }
  async function filesResume(params, ctx) {
    if (!activeLink()) return unavailable;
    const eng = engineOf();
    if (!eng) return { error: 'unsupported' };
    if (!mayTouch(params, ctx, eng)) return { error: 'unsupported' };
    const r = await eng.receiver.resume({ transfer: params.transfer, sha256: params.sha256 });
    if (r && r.error === 'storage') drop(params.transfer);
    if (!r || r.error) return fileErr(r);
    grantAfter(eng, params.transfer, ctx, true);   // a resume restarts the sender's cursor at the verified prefix
    return { result: { next: r.next, chunkBytes: r.chunkBytes } };
  }
  async function filesEnd(params, ctx) {
    if (!activeLink()) return unavailable;
    const eng = engineOf();
    if (!eng) return { error: 'unsupported' };
    if (!mayTouch(params, ctx, eng)) return { error: 'unsupported' };
    const r = await eng.receiver.end({ transfer: params.transfer, sha256: params.sha256 });
    if (!r || r.error) {
      const k = r && (typeof r.error === 'string' ? r.error : r.error && r.error.code);
      if (k === 'integrity' || k === 'storage') drop(params.transfer);   // the engine removed the partial: nothing stays held
      return fileErr(r);
    }
    const wasResult = (bound.get(params.transfer) || {}).result === true;
    settleBound(params.transfer, r.size);
    if (wasResult && typeof resultPublished === 'function') { try { resultPublished(params.transfer, r.fileId, r.sha256); } catch { /* ignore */ } }
    return { result: { fileId: r.fileId, sha256: r.sha256, size: r.size } };
  }
  async function filesAbort(params, ctx) {
    if (!activeLink()) return unavailable;
    const eng = engineOf();
    if (!eng) return { error: 'unsupported' };
    if (!mayTouch(params, ctx, eng)) return { error: 'unsupported' };
    const r = await eng.receiver.abort({ transfer: params.transfer });
    if (!r || r.error) return fileErr(r);
    if (r.aborted === true) drop(params.transfer);
    return { result: { aborted: r.aborted === true } };
  }
  /** An inbound native chunk: the engine's credit answer goes back on the wire (returned to the session). */
  function onChunk(body) {
    const eng = engineOf();
    if (!eng || !activeLink()) return undefined;
    const r = eng.receiver.chunk(body);
    // a credit with an error ends the transfer (the engine deleted the partial): free what it held
    const done = (x) => {
      if (x && x.credit && x.credit.error && body && typeof body.transfer === 'string') drop(body.transfer);
      return x && x.credit ? x.credit : undefined;
    };
    return r && typeof r.then === 'function' ? r.then(done) : done(r);
  }
  /** An inbound native credit: for the sender side of a transfer this install started. */
  function onCredit(body) {
    const eng = engineOf();
    if (!eng || !eng.sender || typeof eng.sender.onCredit !== 'function') return undefined;
    eng.sender.onCredit(body);   // a credit never answers a credit
    return undefined;
  }

  return {
    filesBegin, filesResume, filesEnd, filesAbort, onChunk, onCredit, expireTransfer: expire,
    validate, agentsList, sendMessage, getTask, cancelTask, interject, statusSubscribe, statusChunks, modelsList, modelsChat, modelsSessionClose,
    takeModelRate: () => (models ? models.takeRate() : true),
    models,
    statusEnabled: () => statusOn,
    onReady(ctx) { if (models && ctx && ctx.session) models.setSession(ctx.session); },
    onClose() { statusOn = false; if (models) models.clearSession(); },
    onReset() { statusOn = false; if (models) { models.stopAll('link_reset'); models.clearSession(); } },
  };
}

module.exports = { splitText, createServe, validate, stripMetadata };
