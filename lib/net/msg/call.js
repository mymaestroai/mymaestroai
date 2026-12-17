'use strict';
// Caller side of package M: requests this install sends to a linked install, and the
// results that come back. Everything from the peer is data (display text, never instructions).

const crypto = require('crypto');

const HEX32 = /^[0-9a-f]{32}$/;
const SLUG = /^[A-Za-z0-9_.-]{1,64}$/;
const STATES = ['SUBMITTED', 'WORKING', 'REJECTED', 'COMPLETED', 'FAILED', 'CANCELED', 'INPUT_REQUIRED']
  .map((s) => 'TASK_STATE_' + s);
const TERMINAL = new Set(['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED']);
const MAX_PAGES = 16;
const MAX_RESULT_BYTES = 64 * 1024;
const MAX_DELTA = 4096;
const MAX_REVISION_STEPS = 1000000;
const MAX_EARLY = 32;
// One stored request body (the JSON-RPC message) fits one frame up to this many bytes (protocol-v1: h=130, 32,768-frame).
const MAX_STORED_BODY = 24477;
const MODEL_ID = /^[a-z0-9][a-z0-9_.-]{0,40}\/[A-Za-z0-9_.:/\[\]-]{1,160}$/;
const MODEL_GRACE_MS = 30000;      // after the request's own deadline, how long we wait for the end before asking GetTask
const MAX_REQUEST_FILE = 8000000;   // a model-request transfer (ruling 1)
const MAX_PART_INLINE = 16384;      // the serving side's per-part cap on an inline request
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_BODY = 24477;   // the far side's frame limit (serve.js MAX_BODY); a bigger request is refused here, never sent
const PERSON_ID = /^[A-Za-z0-9_-]{1,64}$/;

function fail(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function randomId() { return crypto.randomBytes(16).toString('hex'); }

function stateName(wire) {
  return String(wire).replace(/^TASK_STATE_/, '').toLowerCase().replace(/_/g, '-');
}

function cutStr(s, max) {
  const str = typeof s === 'string' ? s : '';
  return str.length > max ? str.slice(0, max) : str;
}

function cutBytes(s, max) {
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= max) return s;
  return buf.subarray(0, max).toString('utf8').replace(/�+$/, '');
}

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

function validateTask(t) {
  if (!isObj(t)) throw fail('integrity', 'bad task');
  if (typeof t.id !== 'string' || !HEX32.test(t.id)) throw fail('integrity', 'bad task id');
  if (typeof t.contextId !== 'string' || !HEX32.test(t.contextId)) throw fail('integrity', 'bad context id');
  if (!isObj(t.status) || typeof t.status.state !== 'string' || !STATES.includes(t.status.state)) {
    throw fail('integrity', 'bad task state');
  }
  return t;
}

function partsText(parts) {
  if (!Array.isArray(parts)) return '';
  const out = [];
  for (const p of parts) {
    if (isObj(p) && typeof p.text === 'string') out.push(p.text);
  }
  return out.join('');   // the parts of one answer are pieces of one text (cut at 8192 bytes): joined back exactly
}

function taskText(task) {
  const out = [];
  if (Array.isArray(task.artifacts)) {
    for (const a of task.artifacts) {
      if (isObj(a)) {
        const t = partsText(a.parts);
        if (t) out.push(t);
      }
    }
  }
  return cutBytes(out.join('\n'), MAX_RESULT_BYTES);
}

function taskReason(task) {
  const r = isObj(task.metadata) ? task.metadata.reason : null;
  return typeof r === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(r) ? r : undefined;
}

function checkCaller(caller) {
  if (typeof caller !== 'string' || caller.length < 1 || caller.length > 80 || Buffer.byteLength(caller) > 320) {
    throw fail('invalid_params', 'caller');
  }
}
function checkTaskId(id) {
  if (typeof id !== 'string' || !HEX32.test(id)) throw fail('invalid_params', 'task id');
}

function createCall({ linkId, journal, deliver, getLinkName = () => '', bootId, log = () => {}, onUpdate = () => {}, rules, getAgent,
  retryMs = 60000, setTimer = setInterval, clearTimer = clearInterval, sendFile, readFile, removeFile, abortTransfer } = {}) {
  // abortTransfer(linkId, transfer) -> void: aborts an unpublished incoming transfer and frees what it reserved
  // The messenger's transfer engine:
  //   sendFile(linkId, {name, bytes, signal}) -> Promise<{fileId, sha256, size}>  (an aborted signal ends the upload)
  //   readFile(linkId, fileId, sha256, {purpose}) -> Buffer | null
  //   removeFile(linkId, fileId, {purpose}) -> void
  let session = null;
  let retry = null;
  const heldReplies = new Map();   // rpcId -> admission reply whose route is not stored yet (also when even setCallReply failed)   // while ready: pending answers are fetched and delivered again (a refused deliver, a refused fetch)
  let lastCtx = null;
  const slugs = new Map();       // taskId -> slug
  const inflight = new Map();    // taskId -> Promise (delivery in progress)
  const early = new Map();       // taskId -> notification that arrived before its route

  function ready() {
    return !!session && session.phase === 'ready';
  }
  function need() {
    if (!ready()) throw fail('unavailable', 'no session');
    return session;
  }

  // Case 98: a local agent that may not be shared (wallet, kept to itself, data kept on this computer) never speaks for this
  // install on a link. Active when the messenger passes rules and getAgent; an unknown agent is refused then.
  // Labels: 'person:<id>' = a person typed it (no local agent speaks) and is accepted as is; 'agent:<name>' is checked as the
  // agent <name> unless allowProtected (the caller vouches that the owner allowed it); a bare name is checked as before.
  function checkCaller2(caller, allowProtected) {
    checkCaller(caller);
    if (caller.startsWith('person:')) {
      if (!PERSON_ID.test(caller.slice(7))) throw fail('invalid_params', 'caller');
      return;
    }
    if (caller.startsWith('agent:')) {
      if (allowProtected === true) return;
      caller = caller.slice(6);
      if (!caller) throw fail('invalid_params', 'caller');
    }
    if (!rules || typeof rules.notShareable !== 'function' || typeof getAgent !== 'function') return;
    let why = 'x';
    try { const a = getAgent(caller); why = a ? rules.notShareable(a) : 'x'; } catch { why = 'x'; }
    if (why) throw fail('denied', 'caller');
  }

  // A caller label already admitted with this task (its route is stored with that caller) was checked when the request went out.
  function admitted(taskId, caller) {
    try { const r = journal.getRoute(taskId); return !!r && r.direction === 'calling' && r.link_id === linkId && r.caller === caller; } catch { return false; }
  }

  function attach(s) { session = s; }
  function detach() { session = null; lastCtx = null; stopRetry(); closeModelWaits('closed'); }
  function closeModelWaits(why) { for (const w of [...modelWaits.values()]) w.close(why); modelEarly.clear(); }

  async function listRemote() {
    const s = need();
    const out = [];
    let after;
    for (let page = 0; page < MAX_PAGES; page++) {
      const params = after === undefined ? {} : { after };
      const res = await s.request('x_maestro/agents.list', params, { lane: 1, stored: false });
      if (!isObj(res) || !Array.isArray(res.agents)) throw fail('integrity', 'bad list');
      for (const a of res.agents.slice(0, 16)) {
        if (!isObj(a) || typeof a.slug !== 'string' || !SLUG.test(a.slug)) continue;
        const card = isObj(a.card) ? a.card : {};
        const c = { name: cutStr(card.name, 80), description: cutStr(card.description, 400) };
        const x = isObj(card.x_maestro) ? card.x_maestro : {};   // an extra of newer installs: kept only when valid, else left out
        if (typeof x.icon === 'string' && x.icon && [...x.icon].length <= 8 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(x.icon)) c.icon = x.icon;
        if (x.level === 'answer' || x.level === 'look' || x.level === 'work') c.level = x.level;
        out.push({ slug: a.slug, card: c });
      }
      if (typeof res.next === 'string' && res.next && res.next !== after) after = res.next;
      else break;
    }
    return out;
  }

  function routeSlug(route) {
    if (slugs.has(route.task_id)) return slugs.get(route.task_id);
    if (typeof route.slug === 'string' && route.slug) return route.slug;   // stored with the route: survives a restart
    const d = route.destination;
    return isObj(d) && typeof d.slug === 'string' ? d.slug : '';
  }

  // Deliver a terminal result once; mark delivered only after deliver() resolved.
  function deliverOnce(taskId, state, text, reason) {
    if (inflight.has(taskId)) return inflight.get(taskId);
    const p = (async () => {
      const route = journal.getRoute(taskId);
      if (!route || route.direction !== 'calling' || route.link_id !== linkId) return;
      if (route.delivery === 'delivered') return;
      const result = {
        linkId, linkName: getLinkName(), slug: routeSlug(route), taskId, state,
        text: cutBytes(typeof text === 'string' ? text : '', MAX_RESULT_BYTES), untrusted: true,
      };
      if (reason) result.reason = reason;
      await deliver({ destination: route.destination, result });
      journal.markDelivered(taskId);
      slugs.delete(taskId);
    })().finally(() => { inflight.delete(taskId); });
    inflight.set(taskId, p);
    return p;
  }

  function safeDeliver(taskId, state, text, reason) {
    return deliverOnce(taskId, state, text, reason).catch((e) => {
      log('deliver failed', e && e.code ? e.code : 'error');
    });
  }

  async function send({ slug, text, parts, caller, contextId, onBusy, destination, allowProtected, runTtlMs, queueTtlMs } = {}) {
    const s = need();
    if (typeof slug !== 'string' || !SLUG.test(slug)) throw fail('invalid_params', 'slug');
    let texts;
    if (parts !== undefined && parts !== null) {
      if (!Array.isArray(parts) || parts.length < 1 || parts.length > 16 ||
          !parts.every((t) => typeof t === 'string' && Buffer.byteLength(t) >= 1 && Buffer.byteLength(t) <= 4096)) {
        throw fail('invalid_params', 'parts');
      }
      texts = parts;
    } else {
      if (typeof text !== 'string' || Buffer.byteLength(text) < 1 || Buffer.byteLength(text) > 4096) {
        throw fail('invalid_params', 'text');
      }
      texts = [text];
    }
    checkCaller2(caller, allowProtected === true);
    if (contextId !== undefined && contextId !== null && (typeof contextId !== 'string' || !HEX32.test(contextId))) {
      throw fail('invalid_params', 'contextId');
    }
    if (onBusy !== undefined && onBusy !== null && onBusy !== 'queue' && onBusy !== 'reject') {
      throw fail('invalid_params', 'onBusy');
    }
    const messageId = randomId();
    const message = { messageId, role: 'ROLE_USER', parts: texts.map((t) => ({ text: t })) };
    if (contextId) message.contextId = contextId;
    const metadata = { agent: slug, caller };
    if (onBusy) metadata.onBusy = onBusy;
    // how long the far side may queue and run this task (it keeps the smaller of this and its own limits)
    for (const [k, v] of [['runTtlMs', runTtlMs], ['queueTtlMs', queueTtlMs]]) {
      if (v === undefined || v === null) continue;
      if (!Number.isInteger(v) || v < 1 || v > 24 * 3600 * 1000) throw fail('invalid_params', k);
      metadata[k] = v;
    }
    // the whole JSON-RPC body must fit the far side's frame: refuse here, send nothing
    const size = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: '0'.repeat(32), method: 'SendMessage', params: { message, metadata } }));
    if (size > MAX_BODY) throw fail('too_large', 'the message does not fit in one request');
    // The request is recorded before it goes out: its reply may come after a reconnect or a restart (onLateResponse),
    // and a stored request is never sent again under a new id.
    const rpcId = randomId();
    const meta = { messageId, slug, caller, destination: destination == null ? null : destination };
    journal.putCall(linkId, rpcId, 'SendMessage', meta);
    let result;
    try { result = await s.request('SendMessage', { message, metadata }, { lane: 1, stored: true, id: rpcId }); }
    catch (e) {
      if (!e || e.code !== 'outcome_unknown') { try { journal.deleteCall(rpcId); } catch { /* gone */ } }   // a refusal: settled
      tagRequestId(e, messageId);
      throw e;
    }
    try { return await afterSend(rpcId, meta, result); } catch (e) { tagRequestId(e, messageId); throw e; }
  }
  // an error thrown once the request went out carries its request id, so a caller can tie a late update to this send
  function tagRequestId(e, messageId) {
    if (e && typeof e === 'object' && !e.requestId) { try { e.requestId = messageId; } catch { /* frozen */ } }
  }

  /** The admitted SendMessage: its route is stored, the call record dropped, a terminal answer delivered at once. */
  async function afterSend(rpcId, meta, result) {
    if (!isObj(result)) throw fail('integrity', 'bad reply');
    const task = validateTask(result.task);
    const { messageId, slug, caller, destination } = meta;
    slugs.set(task.id, slug);
    // The route is stored and the call record retired in one transaction. If that fails the call stays, so a later reply or a
    // reset still settles it; the request is never sent again.
    const existing = journal.getRoute(task.id);
    if (!existing) {
      try {
        journal.routeFromCall({
          taskId: task.id, linkId, direction: 'calling', generation: lastCtx ? lastCtx.generation : ((session && session.generation) || 1),
          requestId: messageId, caller, bootId, destination: destination == null ? null : destination, slug,
        }, rpcId);
      } catch (e) {
        log('route not stored', e && e.code ? e.code : 'error');
        // the reply stays with its call; recover() (the retry timer, the next ready) stores the route later. Never resent.
        heldReplies.set(rpcId, { meta, result });   // in memory first: the disk may be what failed
        try { journal.setCallReply(rpcId, result); } catch { /* held in memory until the disk is back */ }
        throw fail('outcome_unknown', 'route not stored');
      }
    } else {
      // the same reply twice is fine; another request answered with a task id we already hold is not
      if (existing.direction !== 'calling' || existing.link_id !== linkId ||
          existing.request_id !== messageId || existing.caller !== caller) throw fail('integrity', 'task id in use');
      try { journal.deleteCall(rpcId); } catch { /* gone */ }   // the same reply twice: already recorded
    }
    const state = task.status.state;
    if (TERMINAL.has(state)) {
      // the admission reply carries no answer text: fetch the task itself before delivering (as for a terminal update)
      fetchAndDeliver(task.id, caller).catch(() => {});
    } else if (early.has(task.id)) {
      const n = early.get(task.id);
      early.delete(task.id);
      handleUpdate(n).catch(() => {});
    }
    return { requestId: messageId, taskId: task.id, contextId: task.contextId, state: stateName(state) };
  }

  async function getRemote(taskId, caller, allowProtected) {
    const s = need();
    checkTaskId(taskId);
    checkCaller2(caller, allowProtected === true || admitted(taskId, caller));
    return validateTask(await s.request('GetTask', { id: taskId, metadata: { caller } }, { lane: 1, stored: false }));
  }

  async function cancelRemote(taskId, caller) {
    const s = need();
    checkTaskId(taskId);
    checkCaller2(caller, admitted(taskId, caller));
    return validateTask(await s.request('CancelTask', { id: taskId, metadata: { caller } }, { lane: 0, stored: true }));
  }

  async function followUpRemote(taskId, caller, text) {
    const s = need();
    checkTaskId(taskId);
    checkCaller2(caller, admitted(taskId, caller));
    if (typeof text !== 'string' || Buffer.byteLength(text) < 1 || Buffer.byteLength(text) > 4096) {
      throw fail('invalid_params', 'text');
    }
    const res = await s.request('x_maestro/tasks.interject', { taskId, caller, text }, { lane: 1, stored: true });
    return { accepted: isObj(res) && res.accepted === true };
  }


  // ── models1: a model on the other install (design: mmnet-model-share). ──
  const modelWaits = new Map();   // taskId -> { update(params), close(reason) }  a models.chat in flight
  const modelEarly = new Map();   // taskId -> [params]  updates that arrived before the admission reply
  let modelPending = 0;           // models.chat requests sent and not yet admitted
  const resultSlots = new Set();  // one entry per unfinished models.chat of this link (each asked resultByFile)
  // The accepted "model-result" transfers not yet claimed by a task: transfer -> fileId (null until the transfer is published).
  // A POOL, not per-task slots: results may arrive in any order, a task claims the file its final Task artifact names.
  const resultPool = new Map();
  /** The transfer engine asks before it accepts an incoming "model-result": while unfinished tasks outnumber the unclaimed results. */
  function acceptModelResult(name, size, transfer) {
    if (name !== 'model-result' || !Number.isSafeInteger(size) || size < 0 || size > MAX_REQUEST_FILE) return false;
    if (typeof transfer !== 'string' || !transfer) return false;
    if (resultPool.has(transfer)) return true;   // a retry of the same transfer id is accepted again
    // the tasks eligible to claim this result: the unfinished ones now (a task that starts later can never be waiting for it)
    if (resultSlots.size > resultPool.size) { resultPool.set(transfer, { fileId: null, sha256: null, gen: null, eligible: new Set(resultSlots) }); return true; }
    return false;
  }
  const currentGen = () => { try { return session ? session.generation : undefined; } catch { return undefined; } };
  /** Every pool entry no unfinished eligible task can claim any more leaves the pool: a published file is deleted (any generation: the
   *  pool owns it); a partial (unpublished) transfer is aborted by its id so its budget reservation is released. */
  function sweepPool() {
    for (const [tr, e] of [...resultPool]) {
      let live = false;
      for (const sl of e.eligible) { if (resultSlots.has(sl)) { live = true; break; } }
      if (live) continue;
      resultPool.delete(tr);
      if (!e.fileId) {
        if (typeof abortTransfer === 'function') { try { abortTransfer(linkId, tr); } catch { /* the engine expires it */ } }
        continue;
      }
      if (typeof removeFile === 'function') { try { removeFile(linkId, e.fileId, { purpose: 'model-result', anyGeneration: true }); } catch { /* the engine expires it */ } }
    }
  }
  /** A transfer that failed, was aborted or expired gives its place back to the pool (the task may still get its result through a new transfer). */
  function releaseModelResult(transfer) {
    if (typeof transfer === 'string' && transfer) resultPool.delete(transfer);
  }
  /** An accepted result transfer was published as fileId (its handle): the claim by a task names that file. */
  function noteModelResultFile(transfer, fileId, sha256) {
    const e = resultPool.get(transfer);
    if (!e || typeof fileId !== 'string') return;
    e.fileId = fileId; e.sha256 = typeof sha256 === 'string' ? sha256 : null; e.gen = currentGen();
    sweepPool();   // every task that could have claimed it has ended already: the file goes at once
  }
  /** A task claims the file its final artifact names: the file must be in this link's pool, of the current generation, with this
   *  digest, and the task must have been eligible. Only then is its pool place freed (true); otherwise nothing changes (false). */
  function claimModelResult(fileId, sha256, slot) {
    for (const [tr, e] of resultPool) {
      if (e.fileId !== fileId) continue;
      if (e.gen !== currentGen()) return false;
      if (e.sha256 !== null && e.sha256 !== sha256) return false;
      if (slot !== undefined && !e.eligible.has(slot)) return false;
      resultPool.delete(tr);
      return true;
    }
    return false;
  }

  function needModels() {
    const s = need();
    if (!Array.isArray(s.caps) || !s.caps.includes('models1')) throw fail('unsupported', 'models1');
    return s;
  }

  function s2need() {
    if (!Array.isArray(session && session.caps) || !session.caps.includes('models2')) throw fail('unsupported', 'models2');
  }

  /** Close one model session on the other install (x_maestro/models.session.close, unstored). Never throws. */
  async function modelsSessionClose(id) {
    try {
      if (typeof id !== 'string' || !HEX32.test(id)) return false;
      const s = needModels(); s2need();
      await s.request('x_maestro/models.session.close', { id }, { lane: 1, stored: false });
      return true;
    } catch { return false; }
  }

  /** The models the other install shares: [{ id, contextWindow, tools, vision, loaded, swapMs }], all pages. */
  async function modelsList(after) {
    const s = needModels();
    const out = [];
    let cursor = after === undefined || after === null || after === '' ? undefined : after;
    if (cursor !== undefined && (typeof cursor !== 'string' || !MODEL_ID.test(cursor))) throw fail('invalid_params', 'after');
    for (let page = 0; page < MAX_PAGES; page++) {
      const params = cursor === undefined ? {} : { after: cursor };
      const res = await s.request('x_maestro/models.list', params, { lane: 1, stored: false });
      if (!isObj(res) || !Array.isArray(res.models)) throw fail('integrity', 'bad list');
      for (const m of res.models.slice(0, 64)) {
        if (!isObj(m) || typeof m.id !== 'string' || !MODEL_ID.test(m.id)) continue;
        out.push({
          id: m.id,
          contextWindow: Number.isSafeInteger(m.contextWindow) && m.contextWindow >= 0 ? m.contextWindow : 0,
          tools: m.tools === true, vision: m.vision === true, loaded: m.loaded === true,
          swapMs: Number.isSafeInteger(m.swapMs) && m.swapMs >= 0 ? m.swapMs : 0,
        });
      }
      if (typeof res.next === 'string' && res.next && res.next !== cursor) cursor = res.next;
      else break;
    }
    return out;
  }

  /** The task's only artifact part is {data:{fileId, sha256}}: the answer is a file. -> {fileId, sha256} | null */
  function resultFileRef(task) {
    const as = Array.isArray(task.artifacts) ? task.artifacts : [];
    if (as.length !== 1 || !isObj(as[0]) || !Array.isArray(as[0].parts) || as[0].parts.length !== 1) return null;
    const p = as[0].parts[0];
    if (!isObj(p) || !isObj(p.data) || typeof p.data.fileId !== 'string' || !HEX32.test(p.data.fileId) || typeof p.data.sha256 !== 'string' || !HEX64.test(p.data.sha256)) return null;
    return { fileId: p.data.fileId, sha256: p.data.sha256 };
  }

  function modelResult(task) {
    const texts = [];
    const calls = [];
    let session1 = null;
    for (const a of (Array.isArray(task.artifacts) ? task.artifacts : [])) {
      if (!isObj(a) || !Array.isArray(a.parts)) continue;
      for (const p of a.parts) {
        if (!isObj(p)) continue;
        if (typeof p.text === 'string') texts.push(p.text);
        else if (isObj(p.data) && isObj(p.data.session) && typeof p.data.session.id === 'string' && HEX32.test(p.data.session.id)) session1 = p.data.session.id;
        else if (isObj(p.data) && Array.isArray(p.data.calls)) {
          for (const c of p.data.calls.slice(0, 64)) {
            if (isObj(c) && typeof c.name === 'string' && c.name) {
              calls.push({ callId: typeof c.callId === 'string' ? c.callId : '', name: c.name, args: isObj(c.args) ? c.args : {} });
            }
          }
        }
      }
    }
    const r = { text: texts.join(''), calls, state: stateName(task.status.state) };
    if (session1) r.session = { id: session1 };
    const reason = taskReason(task);
    if (reason) r.reason = reason;
    const u = isObj(task.metadata) ? task.metadata.usage : null;
    if (isObj(u) && Number.isSafeInteger(u.input) && Number.isSafeInteger(u.output)) r.usage = { input: u.input, output: u.output };
    return r;
  }

  /**
   * One inference on the other install's model (x_maestro/models.chat, lane 1 stored).
   * params: { model (the SERVING side's own id), caller (local agent or worker label), turn, step, messages, tools?, maxTokens, deadlineMs? }
   * opts: { onDelta(text), signal }. Returns { text, calls:[{callId,name,args}], usage?, state, reason?, taskId } once the task ends; a
   * state other than 'completed' (rejected busy/quota, failed, canceled...) is returned with its reason, not thrown. An aborted
   * signal sends CancelTask and throws code 'aborted'. A refused request (unsupported, too large, no session) throws.
   */
  async function modelsChat(params, { onDelta, signal } = {}) {
    const s = needModels();
    if (!isObj(params)) throw fail('invalid_params', 'params');
    if (typeof params.model !== 'string' || !MODEL_ID.test(params.model)) throw fail('invalid_params', 'model');
    const caller = cutStr(typeof params.caller === 'string' ? params.caller : '', 80).trim();
    checkCaller(caller);
    if (!Array.isArray(params.messages) || !params.messages.length || params.messages.length > 2000) throw fail('invalid_params', 'messages');
    if (params.tools !== undefined && (!Array.isArray(params.tools) || params.tools.length > 128)) throw fail('invalid_params', 'tools');
    const body = { model: params.model, caller, turn: typeof params.turn === 'string' && HEX32.test(params.turn) ? params.turn : randomId(),
      step: Number.isSafeInteger(params.step) && params.step >= 0 ? params.step : 0, messages: params.messages,
      maxTokens: Math.max(1, Math.min(32768, Number.isSafeInteger(params.maxTokens) ? params.maxTokens : 4096)) };
    if (params.tools && params.tools.length) body.tools = params.tools;
    if (params.session !== undefined) {
      const ss = params.session;
      if (!isObj(ss) || !((ss.open === true && ss.id === undefined) || (ss.open === undefined && typeof ss.id === 'string' && HEX32.test(ss.id)))) throw fail('invalid_params', 'session');
      s2need();
      body.session = ss.open === true ? { open: true } : { id: ss.id };
    }
    const deadlineMs = Number.isSafeInteger(params.deadlineMs) ? Math.max(1, Math.min(600000, params.deadlineMs)) : 600000;
    body.deadlineMs = deadlineMs;
    const slot = { got: false };
    body.resultByFile = true;   // an answer over one frame comes back as a "model-result" file
    // Too big for one frame (or beyond the inline limits): the messages and tools travel as a "model-request" file and the request
    // names it (ruling 2). Never cut or split.
    const size = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: randomId(), method: 'x_maestro/models.chat', params: body }));
    const bigPart = (m) => isObj(m) && Array.isArray(m.parts) && m.parts.some((p) => isObj(p) && ((typeof p.text === 'string' && Buffer.byteLength(p.text) > MAX_PART_INLINE) || (isObj(p.data) && Buffer.byteLength(JSON.stringify(p.data)) > MAX_PART_INLINE)));
    // a message of more than 16 parts is also refused inline by the serving side: it travels as a file (which allows many parts)
    const manyParts = (m) => isObj(m) && Array.isArray(m.parts) && m.parts.length > 16;
    const asFile = size > MAX_STORED_BODY || body.messages.length > 64 || (body.tools && body.tools.length > 64) || body.messages.some(bigPart) || body.messages.some(manyParts);
    let upload = null;
    if (asFile) {
      const tooLarge = (why) => { const e = fail('invalid_params', why); e.tooLarge = true; return e; };   // tooLarge keeps the plain sentence
      if (typeof sendFile !== 'function') throw tooLarge(`request ${size} bytes, limit ${MAX_STORED_BODY}`);
      const bytes = Buffer.from(JSON.stringify(body.tools ? { messages: body.messages, tools: body.tools } : { messages: body.messages }), 'utf8');
      if (bytes.length > MAX_REQUEST_FILE) throw tooLarge('the request is too large even for a transfer');
      upload = bytes;
    }
    if (signal && signal.aborted) throw fail('aborted', 'aborted');
    if (upload) {
      let sent;
      try { sent = await sendFile(linkId, { name: 'model-request', bytes: upload, signal }); }
      catch (e) {
        if (signal && signal.aborted) throw fail('aborted', 'aborted');   // Stop ended the upload
        if (e && e.code === 'quota') throw fail('transfer_quota', 'link file limit');
        // the link went away or the other side stopped taking chunks: a plain sentence, not the engine's code
        if (e && (e.code === 'unavailable' || e.code === 'stalled')) throw fail('link_dropped', 'the link dropped while sending the request');
        throw e;
      }
      if (!isObj(sent) || typeof sent.fileId !== 'string' || !HEX32.test(sent.fileId) || typeof sent.sha256 !== 'string' || !HEX64.test(sent.sha256)) throw fail('integrity', 'bad upload');
      delete body.messages; delete body.tools;
      body.input = { fileId: sent.fileId, sha256: sent.sha256 };
      if (signal && signal.aborted) throw fail('aborted', 'aborted');
    }

    modelPending++;
    resultSlots.add(slot);
    let early = [];
    let task;
    try {
      const res = await s.request('x_maestro/models.chat', body, { lane: 1, stored: true });
      task = validateTask(isObj(res) ? res.task : null);
      early = modelEarly.get(task.id) || [];
      modelEarly.delete(task.id);
    } catch (e) { resultSlots.delete(slot); sweepPool(); throw e; }
    finally { modelPending--; if (modelPending === 0) modelEarly.clear(); }   // updates of tasks that never got a reply are dropped
    const taskId = task.id;

    return new Promise((resolve, reject) => {
      let over = false;
      let timer = null;
      let lastState = task.status.state;
      const end = (fn, v) => {
        if (over) return;
        over = true;
        if (timer) clearTimeout(timer);
        resultSlots.delete(slot);
        sweepPool();
        modelWaits.delete(taskId);
        if (signal) signal.removeEventListener('abort', onAbort);
        fn(v);
      };
      const finalize = async () => {
        if (over) return;
        try {
          const t = validateTask(await s.request('GetTask', { id: taskId, metadata: { caller } }, { lane: 1, stored: false }));
          if (!TERMINAL.has(t.status.state)) { lastState = t.status.state; return false; }
          const r = modelResult(t);
          const ref = resultFileRef(t);
          // the answer file (if any) is removed on every end of this task: used, unreadable, or not wanted
          // (the pool place goes with the claim; any generation: this is cleanup, reading stays current-generation only)
          // A file is touched only after a successful claim (in this link's pool, current generation, digest matches, this task eligible);
          // a refused claim deletes nothing (the file is not ours). The pool sweep removes what no task can claim any more.
          const dropResult = () => {
            if (typeof removeFile === 'function') { try { removeFile(linkId, ref.fileId, { purpose: 'model-result' }); } catch { /* the engine expires it */ } }
          };
          if (ref && r.state !== 'completed') { if (claimModelResult(ref.fileId, ref.sha256, slot)) dropResult(); }
          if (ref && r.state === 'completed') {
            if (!claimModelResult(ref.fileId, ref.sha256, slot)) { end(reject, fail('integrity', 'result file not received')); return true; }
            // the answer came as a "model-result" file (it was published before the task completed): read, check, use, remove
            let buf = null;
            try { buf = typeof readFile === 'function' ? readFile(linkId, ref.fileId, ref.sha256, { purpose: 'model-result' }) : null; } catch { buf = null; }
            dropResult();
            let j = null;
            if (Buffer.isBuffer(buf)) { try { j = JSON.parse(buf.toString('utf8')); } catch { j = null; } }
            if (!isObj(j) || typeof j.text !== 'string' || (j.calls !== undefined && !Array.isArray(j.calls))) { end(reject, fail('integrity', 'bad result file')); return true; }
            r.text = j.text;   // the whole answer (the file is at most 8,000,000 bytes)
            r.calls = [];
            if (isObj(j.session) && typeof j.session.id === 'string' && HEX32.test(j.session.id)) r.session = { id: j.session.id };
            for (const c of (j.calls || []).slice(0, 64)) {
              if (isObj(c) && typeof c.name === 'string' && c.name) r.calls.push({ callId: typeof c.callId === 'string' ? c.callId : '', name: c.name, args: isObj(c.args) ? c.args : {} });
            }
          }
          end(resolve, Object.assign(r, { taskId }));
          return true;
        } catch (e) { end(reject, e); return true; }
      };
      const cancel = () => s.request('CancelTask', { id: taskId, metadata: { caller } }, { lane: 0, stored: true }).catch(() => {});
      function onAbort() { cancel(); end(reject, fail('aborted', 'aborted')); }
      const onTimeout = async () => {
        if (over) return;
        if (await finalize()) return;
        cancel();
        end(reject, fail('run_timeout', 'no end within the deadline'));
      };
      const update = (params2) => {
        if (over || !isObj(params2) || !isObj(params2.event)) return;
        const ev = params2.event;
        if (isObj(ev.artifactUpdate)) {
          const au = ev.artifactUpdate;
          if (au.taskId !== taskId || typeof onDelta !== 'function') return;
          const t = cutStr(partsText(isObj(au.artifact) ? au.artifact.parts : null), MAX_DELTA);
          if (t) { try { onDelta(t); } catch { /* a consumer's error never stops the task */ } }
          return;
        }
        const su = isObj(ev.statusUpdate) ? ev.statusUpdate : null;
        if (!su || su.taskId !== taskId || !isObj(su.status) || !STATES.includes(su.status.state)) return;
        lastState = su.status.state;
        if (TERMINAL.has(lastState)) finalize();
      };
      modelWaits.set(taskId, { update, close: (why) => end(reject, fail('unavailable', why || 'link closed')) });
      timer = setTimeout(onTimeout, deadlineMs + MODEL_GRACE_MS);
      if (timer.unref) timer.unref();
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) { onAbort(); return; }   // aborted while the admission reply was pending: cancel the remote task now
      }
      if (TERMINAL.has(lastState)) { finalize(); return; }
      for (const e of early) update(e);
    });
  }

  // Accept an update revision only when it is strictly above the stored one; never roll back.
  function acceptRevision(taskId, revision, stored) {
    if (!Number.isSafeInteger(revision) || revision <= stored) return false;
    if (revision - stored > MAX_REVISION_STEPS) return false;
    return journal.raiseRevision(taskId, revision);   // one conditional update: true only if it was below
  }

  /** Fetch a finished task and deliver it once; a fetch that fails leaves it pending for recover(). */
  async function fetchAndDeliver(taskId, caller) {
    let task;
    try {
      task = await getRemote(taskId, caller, true);   // the caller was checked when the request went out
    } catch (e) {
      log('fetch after terminal failed', e && e.code ? e.code : 'error');
      // a result the far side could not fit into one frame never arrives: say so once, do not wait for it forever
      if (e && e.code === 'result_too_large') await safeDeliver(taskId, 'failed', '', 'result_too_large');
      return;
    }
    if (!TERMINAL.has(task.status.state)) return;
    await safeDeliver(taskId, stateName(task.status.state), taskText(task), taskReason(task));
  }

  async function handleUpdate(params) {
    if (!isObj(params)) return;
    const ev = params.event;
    if (!isObj(ev)) return;
    const su = isObj(ev.statusUpdate) ? ev.statusUpdate : null;
    const au = isObj(ev.artifactUpdate) ? ev.artifactUpdate : null;
    if ((su ? 1 : 0) + (au ? 1 : 0) !== 1) return;
    const upd = su || au;
    const taskId = upd.taskId;
    if (typeof taskId !== 'string' || !HEX32.test(taskId)) return;
    const mw = modelWaits.get(taskId);
    if (mw) { mw.update(params); return; }   // a models.chat of ours: its own path, no route
    const route = journal.getRoute(taskId);
    if (!route) {
      if (modelPending > 0) {   // may be a models.chat whose admission reply has not come yet
        const l = modelEarly.get(taskId) || [];
        if (l.length < 64 && (modelEarly.size < MAX_EARLY || l.length)) { l.push(params); modelEarly.set(taskId, l); }
      }
      if (early.size < MAX_EARLY) early.set(taskId, params);
      return;
    }
    if (route.direction !== 'calling' || route.link_id !== linkId) return;
    if (route.delivery === 'delivered') return;
    if (au) {
      // a delta is live text only (not stored, no retransmission): no revision bookkeeping, never changes the state
      if (!Number.isSafeInteger(params.revision) || params.revision < 1) return;
      const text = cutStr(partsText(isObj(au.artifact) ? au.artifact.parts : null), MAX_DELTA);
      onUpdate({ linkId, requestId: route.request_id, taskId, state: null, delta: text });
      return;
    }
    const status = su.status;
    if (!isObj(status) || typeof status.state !== 'string' || !STATES.includes(status.state)) return;   // validated first
    if (!acceptRevision(taskId, params.revision, route.revision)) return;   // state: full state wins, never rolled back
    onUpdate({ linkId, requestId: route.request_id, taskId, state: stateName(status.state) });
    if (!TERMINAL.has(status.state)) return;
    await fetchAndDeliver(taskId, route.caller);
  }

  function onNotification(req) {
    if (!isObj(req) || req.method !== 'x_maestro/tasks.update') return Promise.resolve();
    return handleUpdate(req.params).catch((e) => { log('update failed', e && e.code ? e.code : 'error'); });
  }

  let recovering = null;
  function recover(force) {
    if (recovering) return recovering;
    if (!force && !ready()) return Promise.resolve();
    if (!session) return Promise.resolve();
    recovering = (async () => {
      // admission replies whose route could not be stored: store it now (the request itself is never sent again)
      for (const [rpcId, h] of [...heldReplies]) {
        if (!session) return;
        await afterSend(rpcId, h.meta, h.result).then(() => heldReplies.delete(rpcId), (e) => { log('late route failed', e && e.code ? e.code : 'error'); });
      }
      for (const c of journal.callsFor(linkId)) {
        if (!session) return;
        if (heldReplies.has(c.rpc_id)) continue;
        if (c.meta && typeof c.meta.error === 'string') { await settleCall(c, c.meta.error); continue; }   // an error reply kept with its call
        if (c.meta && isObj(c.meta.reply)) await afterSend(c.rpc_id, c.meta, c.meta.reply).catch((e) => { log('late route failed', e && e.code ? e.code : 'error'); });
      }
      const routes = journal.routesFor(linkId, 'calling').filter((r) => r.delivery === 'pending');
      for (const r of routes) {
        if (!session) return;
        try {
          const task = validateTask(await session.request('GetTask', { id: r.task_id, metadata: { caller: r.caller } },
            { lane: 1, stored: false }));
          if (TERMINAL.has(task.status.state)) {
            await safeDeliver(r.task_id, stateName(task.status.state), taskText(task), taskReason(task));
          }
        } catch (e) {
          log('recover fetch failed', e && e.code ? e.code : 'error');
          if (e && e.code === 'result_too_large') await safeDeliver(r.task_id, 'failed', '', 'result_too_large');
        }
      }
    })().finally(() => { recovering = null; });
    return recovering;
  }

  function stopRetry() { if (retry) { clearTimer(retry); retry = null; } }
  function onReady(ctx) {
    lastCtx = ctx || lastCtx;
    recover(true).catch(() => {});
    stopRetry();
    if (retryMs > 0) {
      retry = setTimer(() => { recover(false).catch(() => {}); }, retryMs);   // every read happens inside recover's promise
      if (retry && typeof retry.unref === 'function') retry.unref();
    }
  }
  function onClose() { stopRetry(); closeModelWaits('link closed'); /* routes stay pending; recover() runs on the next ready */ }

  /** A reply to one of our stored requests that came after its session ended (reconnect or restart). */
  function onLateResponse(body) {
    if (!isObj(body) || typeof body.id !== 'string') return Promise.resolve();
    const c = journal.getCall(body.id);
    if (!c || c.link_id !== linkId) return Promise.resolve();
    if (Object.prototype.hasOwnProperty.call(body, 'error')) {
      const reason = isObj(body.error) && typeof body.error.message === 'string' && /^[a-z_]{1,32}$/.test(body.error.message) ? body.error.message : 'failed';
      return settleCall(c, reason);
    }
    return afterSend(c.rpc_id, c.meta, body.result).catch((e) => { log('late reply failed', e && e.code ? e.code : 'error'); });
  }

  /** A request that will never get a task (refused late, or lost in a reset): the destination hears it failed, once. */
  async function settleCall(c, reason) {
    const m = c.meta || {};
    try {
      await deliver({ destination: m.destination == null ? null : m.destination,
        result: { linkId, linkName: getLinkName(), slug: typeof m.slug === 'string' ? m.slug : '', taskId: null, state: 'failed', text: '', untrusted: true, reason } });
      journal.deleteCall(c.rpc_id);
    } catch (e) { log('deliver failed', e && e.code ? e.code : 'error'); }
  }

  function onReset(ctx) {
    if (ctx) lastCtx = ctx;
    heldReplies.clear();   // their calls are settled below as failed (resync): never converted afterwards
    const routes = journal.routesFor(linkId, 'calling').filter((r) => r.delivery === 'pending');
    const calls = journal.callsFor(linkId);
    return Promise.all([
      ...routes.map((r) => safeDeliver(r.task_id, 'failed', '', 'resync')),
      ...calls.map((c) => settleCall(c, 'resync')),   // no automatic resubmission
    ]).then(() => {});
  }

  return {
    attach, detach, listRemote, modelsList, modelsChat, modelsSessionClose, acceptModelResult, releaseModelResult, noteModelResultFile, send, getRemote, cancelRemote, followUpRemote,
    onNotification, onLateResponse, onReady, onClose, onReset, recover,
  };
}

module.exports = { createCall, validateTask, stateName };
