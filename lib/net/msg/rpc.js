'use strict';
const statusMod = require('./status');
/**
 * JSON-RPC helpers and the handler a session calls (protocol-v1 "RPC and object dictionary", "Errors").
 * The method table has one entry per method of the spec; serve:null answers unsupported.
 */

const ERRORS = Object.freeze({
  unsupported: -32601, invalid_params: -32602, invalid_request: -32600, internal_error: -32603,
  not_found: -32001, denied: -32002, busy: -32003, quota: -32004, wrong_state: -32005, expired: -32006,
  outcome_unknown: -32007, unavailable: -32008, integrity: -32009, lease_invalid: -32010, result_too_large: -32011,
  unsupported_route: -32012, conflict: -32013,
  file_too_large: -32014,   // extension: a file over the per-file limit is refused plainly, not as 'quota'
});

function errorResponse(id, reason) {
  const r = Object.prototype.hasOwnProperty.call(ERRORS, reason) ? reason : 'internal_error';
  return { jsonrpc: '2.0', id, error: { code: ERRORS[r], message: r } };
}
function resultResponse(id, result) { return { jsonrpc: '2.0', id, result }; }

// cap: one capability, or a list of which ANY is enough (protocol: GetTask / CancelTask / tasks.update need agents1 or models1 or workers1)
const TASK_CAPS = Object.freeze(['agents1', 'models1', 'workers1']);
// File transfers: files1, or models1 for the two model names only (begin is checked here; resume, end and abort name a transfer
// whose begin the serving handler knows, so it decides: ctx.caps tells it whether files1 was negotiated)
const FILE_CAPS = Object.freeze(['files1', 'models1']);
const MODEL_TRANSFER_NAMES = Object.freeze(['model-request', 'model-result']);
const e = (name, cap, lane, stored, serve) => [name, Object.freeze({ name, cap: Array.isArray(cap) ? cap[0] : cap, caps: Object.freeze(Array.isArray(cap) ? cap.slice() : [cap]), lane, stored, serve })];
/** True when the negotiated capability list satisfies the method (any of its caps). */
const capAllowed = (entry, caps) => !!entry && Array.isArray(caps) && entry.caps.some((c) => caps.includes(c));
const METHODS = Object.freeze(Object.fromEntries([
  e('x_maestro/agents.list', 'agents1', 1, false, 'agentsList'),
  e('SendMessage', 'agents1', 1, true, 'sendMessage'),
  e('GetTask', TASK_CAPS, 1, false, 'getTask'),
  e('CancelTask', TASK_CAPS, 0, true, 'cancelTask'),
  e('x_maestro/tasks.interject', 'follow1', 1, true, 'interject'),
  e('x_maestro/status.subscribe', 'status1', 2, false, 'statusSubscribe'),
  // notifications this side receives: tasks.update (state changes stored on lane 1; deltas unstored on lane 2) and status.patch
  e('x_maestro/tasks.update', TASK_CAPS, 1, true, null),
  e('x_maestro/status.patch', 'status1', 2, false, null),
  e('SendStreamingMessage', 'stream1', 1, true, null),
  e('x_maestro/models.list', 'models1', 1, false, 'modelsList'),
  e('x_maestro/models.chat', 'models1', 1, true, 'modelsChat'),
  e('x_maestro/models.session.close', 'models2', 1, false, 'modelsSessionClose'),
  e('x_maestro/workers.spawn', 'workers1', 1, true, null),
  e('x_maestro/events.emit', 'events1', 1, true, null),
  e('x_maestro/lease.get', 'actions1', 1, false, null),
  e('x_maestro/actions.call', 'actions1', 1, false, null),
  e('x_maestro/files.begin', FILE_CAPS, 1, true, 'filesBegin'),
  e('x_maestro/files.end', FILE_CAPS, 1, true, 'filesEnd'),
  e('x_maestro/files.resume', FILE_CAPS, 1, false, 'filesResume'),
  e('x_maestro/files.abort', FILE_CAPS, 1, false, 'filesAbort'),
]));

/** Rolling 60 s window; every request counts at receipt. */
function createRate({ perMinute = 6, now = Date.now } = {}) {
  let stamps = [];
  return {
    take() {
      const t = now();
      stamps = stamps.filter((s) => t - s < 60000);
      if (stamps.length >= perMinute) return false;
      stamps.push(t);
      return true;
    },
  };
}

/** roster: () => [{ slug, state }], the agents this install shows the link right now (read at every send). onRoster(list): the
 *  roster the peer last sent changed (empty after the connection ended). */
function createHandler({ linkId, kind, serve, call, rate = createRate(), readRate = createRate({ perMinute: 240 }), cancelRate = createRate({ perMinute: 60 }), log, roster, onRoster } = {}) {
  const say = (m) => { try { if (typeof log === 'function') log(m); } catch { /* never throw from logging */ } };
  // The link kind is checked before capability dispatch: an install never takes events (protocol "Events", case 101).
  const kindDenied = (method, ctx) => method === 'x_maestro/events.emit' && ((ctx && ctx.kind) || kind) === 'install';
  const entryOf = (method) => (typeof method === 'string' && Object.prototype.hasOwnProperty.call(METHODS, method) ? METHODS[method] : null);

  /** '' when fine, else the refusal reason. No I/O. */
  function precheck(req, ctx) {
    const entry = entryOf(req && req.method);
    if (kindDenied(req && req.method, ctx)) return { reason: 'denied' };
    if (!entry || !entry.serve || !serve || typeof serve[entry.serve] !== 'function') return { reason: 'unsupported' };
    if (!ctx || !capAllowed(entry, ctx.caps)) return { reason: 'unsupported' };
    // the 6 a minute bound is for task-creating requests only; reads and cancels have their own, wider bounds
    if (entry.name === 'SendMessage') { if (!rate.take()) return { reason: 'busy' }; }
    else if (entry.name === 'CancelTask') { if (!cancelRate.take()) return { reason: 'busy' }; }
    else if (entry.name === 'x_maestro/models.chat') {
      // model calls count against the share's rpm (serve.takeModelRate), not the read bound; without that hook the link rpm applies
      if (typeof serve.takeModelRate === 'function' ? !serve.takeModelRate() : !rate.take()) return { reason: 'busy' };
    }
    else if (!readRate.take()) return { reason: 'busy' };
    const params = req.params;
    if (!params || typeof params !== 'object' || Array.isArray(params)) return { reason: 'invalid_params' };
    const v = serve.validate && serve.validate[entry.serve];
    let bad = 'invalid_params';
    try { bad = typeof v === 'function' ? v(params) : ''; } catch { bad = 'invalid_params'; }
    if (bad) return { reason: bad === true ? 'invalid_params' : String(bad) };
    // with models1 but not files1 only the two model names may begin a transfer
    if (entry.name === 'x_maestro/files.begin' && !ctx.caps.includes('files1') && !MODEL_TRANSFER_NAMES.includes(params.name)) return { reason: 'unsupported' };
    return { entry };
  }

  // status.subscribe: while subscribed, the roster goes out in chunks after the reply and again on pushRoster()
  let subscribed = false;
  let rosterSession = null;
  const received = statusMod.createRosterReceiver({ onChange: onRoster });
  function pushRoster(session) {
    const s = session || rosterSession;
    if (!subscribed || !s || s.phase !== 'ready') return false;
    let list = [];
    try { list = typeof roster === 'function' ? roster() : []; } catch { say(`roster failed on ${linkId}`); return false; }
    statusMod.sendRoster(s, list);
    return true;
  }
  function endStatus() { subscribed = false; rosterSession = null; received.clear(); }

  async function run(entry, params, ctx, id) {
    try {
      // rpcId: the request id a task's streamed updates name as requestId
      const out = await serve[entry.serve](params, Object.assign({}, ctx, { rpcId: id }));
      if (out && out.error) return errorResponse(id, out.error);
      return resultResponse(id, out && out.result !== undefined ? out.result : {});
    } catch (err) {
      say(`rpc ${entry.name} failed on ${linkId}`);   // never the peer's text
      return errorResponse(id, 'internal_error');
    }
  }

  return {
    classify(method) {
      const en = entryOf(method);
      return en ? { lane: en.lane, stored: en.stored, cap: en.cap } : null;
    },
    /** The capability rule of a method (any of its caps) for a negotiated list; used by the session for inbound stored notifications. */
    capAllowed(method, caps) { return capAllowed(entryOf(method), caps); },
    admitStored(req, ctx) {
      const p = precheck(req, ctx);
      if (p.reason) return { decision: 'refused', reply: errorResponse(req && req.id, p.reason) };
      return {
        decision: 'admitted',
        intent: Buffer.from(JSON.stringify({ method: req.method, params: req.params, rpcId: req.id })),
      };
    },
    async dispatch(intent, ctx) {
      let it;
      try { it = JSON.parse(Buffer.isBuffer(intent) ? intent.toString('utf8') : String(intent)); } catch { return errorResponse(null, 'internal_error'); }
      const entry = entryOf(it && it.method);
      if (kindDenied(it && it.method, ctx)) return errorResponse(it && it.rpcId, 'denied');
      if (!entry || !entry.serve) return errorResponse(it && it.rpcId, 'unsupported');
      return run(entry, it.params, ctx, it.rpcId);
    },
    async handleUnstored(req, ctx) {
      const id = req && req.id;
      const p = precheck(req, ctx);
      if (p.reason) return errorResponse(id, p.reason);
      const resp = await run(p.entry, req.params, ctx, id);
      if (p.entry.name === 'x_maestro/status.subscribe' && resp.result) {
        subscribed = resp.result.enabled === true;
        rosterSession = subscribed ? ctx.session : null;
        if (subscribed) setImmediate(() => pushRoster(ctx.session));   // after the reply, a full snapshot
      }
      return resp;
    },
    onLateResponse(body, ctx) {
      try { if (call && typeof call.onLateResponse === 'function') call.onLateResponse(body, ctx); } catch { say(`late reply failed on ${linkId}`); }
    },
    onNotification(req, ctx) {
      if (req && req.method === statusMod.METHOD) {
        if (ctx && Array.isArray(ctx.caps) && ctx.caps.includes('status1')) received.apply(req.params);
        return;
      }
      try { if (call && typeof call.onNotification === 'function') call.onNotification(req, ctx); } catch { say(`notification failed on ${linkId}`); }
    },
    /** Native credit (lane 0) and chunk (lane 3), straight to the serving side's transfer engine; a returned credit body is sent back. */
    onCredit(body, ctx) { return serve && typeof serve.onCredit === 'function' ? serve.onCredit(body, ctx) : undefined; },
    onChunk(body, ctx) { return serve && typeof serve.onChunk === 'function' ? serve.onChunk(body, ctx) : undefined; },
    pushRoster, remoteRoster: () => received.list(), subscribed: () => subscribed,
    onReady(ctx) { fwd('onReady', ctx); },
    onClose(ctx) { endStatus(); fwd('onClose', ctx); },
    onReset(ctx) { endStatus(); fwd('onReset', ctx); },
  };

  function fwd(name, ctx) {
    for (const t of [serve, call]) {
      try { if (t && typeof t[name] === 'function') t[name](ctx); } catch { say(`${name} failed on ${linkId}`); }
    }
  }
}

module.exports = { MODEL_TRANSFER_NAMES, ERRORS, METHODS, errorResponse, resultResponse, createRate, createHandler };
