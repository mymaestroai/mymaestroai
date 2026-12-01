'use strict';
/**
 * The serving side of the message layer: what this install answers when a linked install asks (protocol-v1).
 * Answer level only in this phase. Every call re-reads the link and the share (live checks).
 */

const crypto = require('crypto');

const randomId = () => crypto.randomBytes(16).toString('hex');
const HEX32 = /^[0-9a-f]{32}$/;
const PAGE = 16;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const keysOk = (o, required, optional = []) =>
  Object.keys(o).every((k) => required.includes(k) || optional.includes(k)) && required.every((k) => Object.prototype.hasOwnProperty.call(o, k));
const bytes = (s) => Buffer.byteLength(s, 'utf8');
const posInt = (n) => Number.isInteger(n) && n > 0;
const idStr = (s) => typeof s === 'string' && s.length > 0 && s.length <= 128;
const callerOk = (s) => typeof s === 'string' && s.length >= 1 && s.length <= 80 && bytes(s) <= 320;
const wireState = (s) => 'TASK_STATE_' + String(s || '').toUpperCase().replace(/-/g, '_');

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
    if (!isObj(md) || !keysOk(md, ['agent', 'caller'], ['onBusy', 'queueTtlMs', 'runTtlMs'])) return 'invalid_params';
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
};

function createServe({ linkId, kind, shares, rules, tasks, journal, ids = randomId, now = Date.now, bootId, getAgent } = {}) {
  const lookupAgent = getAgent || ((name) => {
    try { return require('../../agents').getAgentsSync().find((a) => a && a.name === name) || null; } catch { return null; }
  });
  let statusOn = false;
  const unavailable = { error: 'unavailable' };

  const activeLink = () => {
    let l = null;
    try { l = shares.getLink(linkId); } catch { l = null; }
    return l && l.state === 'active' ? l : null;
  };

  function buildNet(link, share, caller, contextId, taskId = null) {
    const n = rules.normalizeNet({
      linkId, userId: (link && link.userId) || null, shareId: (share && share.id) || null, caller, taskId, contextId,
      level: 'answer', knowledge: (share && share.knowledge) || 'persona', connectors: [], model: (share && share.model) || null,
    });
    return n.ok ? n.net : null;
  }

  function taskObject(t, taskId, contextId, withArtifacts) {
    const metadata = {};
    if (t.substate) metadata.substate = t.substate;
    if (t.queuePos !== undefined && t.queuePos !== null) metadata.queuePos = t.queuePos;
    if (t.reason) metadata.reason = t.reason;
    const out = { id: taskId, contextId, status: { state: wireState(t.state) }, metadata };
    const text = t.result && typeof t.result === 'object' ? t.result.text : (typeof t.result === 'string' ? t.result : null);
    if (withArtifacts && typeof text === 'string' && text) out.artifacts = [{ artifactId: taskId, parts: [{ text }] }];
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

  function cardOf(agent) {
    const name = String(agent.displayName || agent.display || agent.name || '').slice(0, 80);
    const desc = typeof agent.blurb === 'string' ? agent.blurb : (typeof agent.description === 'string' ? agent.description : '');
    return {
      name, description: desc.slice(0, 400), version: '1',
      supportedInterfaces: [{ url: 'mmnet://paired', protocolBinding: 'urn:mymaestro:net:1', protocolVersion: '1.0' }],
      capabilities: { streaming: false, pushNotifications: false },
      defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'], skills: [],
    };
  }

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
    if (share.level === 'work') return { error: 'denied' };
    return { share, agent };
  }

  async function agentsList(params = {}) {
    if (!activeLink()) return unavailable;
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
    const rest = params.after === undefined ? names : names.filter((n) => n > params.after);
    const page = rest.slice(0, PAGE);
    const result = { agents: page.map((slug) => ({ slug, card: cardOf(lookupAgent(slug)) })) };
    if (rest.length > PAGE) result.next = page[page.length - 1];
    return { result };
  }

  async function sendMessage(params, ctx = {}) {
    const link = activeLink();
    if (!link) return unavailable;
    const { message, metadata } = params;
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
      if (c === 'busy' || c === 'quota') return { error: c };
      throw err;
    }
    if (!r || !r.taskId) throw new Error('no task');
    journal.putContext(linkId, caller, contextId);
    journal.putRoute({
      taskId: r.taskId, linkId, direction: 'serving', generation: ctx.generation, requestId: message.messageId,
      caller, bootId, destination: null, contextId,
    });
    return { result: { task: taskObject(r, r.taskId, contextId, false) } };
  }

  function scoped(id, caller) {
    const link = activeLink();
    if (!link) return { error: 'unavailable' };
    const route = routeFor(id, caller);
    if (!route) return { error: 'not_found' };
    const contextId = route.context_id || null;
    const net = buildNet(link, null, caller, contextId, id);
    if (!net) return { error: 'not_found' };
    return { net, contextId };
  }

  async function getTask(params) {
    const s = scoped(params.id, params.metadata.caller);
    if (s.error) return s;
    const t = await tasks.get(params.id, s.net);
    if (!t) return { error: 'not_found' };
    return { result: taskObject(t, params.id, s.contextId || t.contextId || null, true) };
  }

  async function cancelTask(params) {
    const s = scoped(params.id, params.metadata.caller);
    if (s.error) return s;
    const t = await tasks.cancel(params.id, s.net);
    if (!t) return { error: 'not_found' };
    if (t.error) {
      const st = String(t.state || '');
      const wrong = /^(completed|failed|rejected)$/.test(st) || t.code === 'wrong_state' || t.error === 'wrong_state';
      return { error: wrong ? 'wrong_state' : 'not_found' };
    }
    if (/^(completed|failed|rejected)$/.test(String(t.state || ''))) return { error: 'wrong_state' };
    return { result: taskObject(t, params.id, s.contextId || t.contextId || null, false) };
  }

  async function interject(params) {
    const s = scoped(params.taskId, params.caller);
    if (s.error) return s;
    const r = await tasks.followUp(params.taskId, params.text, s.net);
    return { result: { accepted: !!(r && r.ok) } };
  }

  async function statusSubscribe(params) {
    if (!activeLink()) return unavailable;
    statusOn = params.enabled === true;
    return { result: { enabled: statusOn } };
  }

  return {
    validate, agentsList, sendMessage, getTask, cancelTask, interject, statusSubscribe,
    statusEnabled: () => statusOn,
    onReady() {},
    onClose() { statusOn = false; },
    onReset() { statusOn = false; },
  };
}

module.exports = { createServe, validate };
