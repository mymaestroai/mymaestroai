/**
 * ui-agent-card-basics.js — the rows of the agent card's "Basics" and "Role and team" sections (loaded after lib/ui-agent-card.js).
 *
 * Every row is a rowDef registered under its settings record id (see the header of lib/ui-agent-card.js). Saves go through the
 * routes the pages use today, so the server's checks and the settings journal apply:
 *   PATCH /api/agents/<name> (ctx.patch)  POST /api/agents/<name>/model  /display  /icon  POST /api/agents/rename
 *   DELETE /api/agents/<name>  PUT /api/notify/prefs {agent, prefs}
 * Lists the controls need (models, faces, voices, users, notification prefs) are read once, lazily, on the first draw of a row
 * and the card is redrawn when they arrive (loaded(ctx)).
 *
 * Node (tests): module.exports. Text is set by the card with textContent; this file builds only controls through ctx.doc.
 */
(function (root, factory) {
  const isNode = typeof module === 'object' && module && module.exports;
  const card = isNode ? require('./ui-agent-card.js') : (root && root.hubAgentCard) || null;
  const api = factory(card);
  if (isNode) module.exports = api;
  if (root) root.hubAgentCardBasics = api;
})(typeof window !== 'undefined' ? window : null, function (card) {
  'use strict';

  // ── small helpers ────────────────────────────────────────────────────────────────────────────────────────────
  const AUTO = '__auto__';
  const NOTIFY_KINDS = ['questions', 'requested', 'other'];
  const MODE_WORDS = { on: 'On', off: 'Off', away: "Only when I'm away" };
  const PRESETS = [
    { value: 'all', label: 'Everything' },
    { value: 'asks', label: 'Only questions and requests' },
    { value: 'away', label: "Only when I'm away" },
  ];
  // The chat header's effort words (app.js EFFORT_LEVELS / EFFORT_ULTRA).
  const EFFORT_WORDS = { default: 'Default effort', low: 'Low effort', medium: 'Medium effort', high: 'High effort', xhigh: 'Extra high effort', max: 'Max effort', ultra: 'Ultra (uses several helpers; uses much more of the ChatGPT plan)' };
  const CALL_FIXED = [{ value: 'none', label: 'None' }, { value: 'orb', label: 'Orb' }];
  const CLOUD_VOICES = {
    openai: ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse'],
    google: ['Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede', 'Leda', 'Orus', 'Zephyr'],
  };
  const ENGINE_NAMES = { openai: 'OpenAI', google: 'Google', elevenlabs: 'ElevenLabs' };
  const ELEVEN_ID = /^[A-Za-z0-9]{10,40}$/;
  const VD_FACTORY = { endPause: 1200, continueWait: 3000, interruptSensitivity: 50, voiceSpeed: 1 };
  const deleteQuestion = (agent) => 'Delete ' + displayOf(agent) + "? Its files, chats and memory are kept with your Maestro's deleted agents, and its name is free again.";
  const SAVE_FAILED = 'Could not save.';

  const str = (v) => (v == null ? '' : String(v));
  const modelOf = (a) => str(a && a.model);
  const displayOf = (a) => str((a && (a.display || a.name)) || 'this agent');
  const isAdmin = (ctx) => !!(ctx && ctx.isAdmin);
  /** A member with full control, on an agent of their own (ctx.own: lib/ui-agent-card.js). The hub still decides every save. */
  const isOwn = (ctx) => !!(ctx && ctx.own === true);
  const mayEdit = (ctx) => isAdmin(ctx) || isOwn(ctx);
  const PAID_WORDS = 'costs money for each use';
  const hidden = { visible: () => false };

  /** The plain words for a default model: 'Claude (default)' for claude-sdk/default, else 'Default model'. */
  const defaultName = (m) => (m === 'claude-sdk/default' ? 'Claude (default)' : 'Default model');
  /** Who pays, from the model id alone (the same words as the chat header's billingDisplay). */
  function billingDisplay(model, compact) {
    const m = str(model); const p = m.includes('/') ? m.split('/')[0] : ''; const tail = m.includes('/') ? m.slice(m.indexOf('/') + 1) : m; const name = tail === 'default' ? defaultName(m) : tail;
    const full = p === 'claude-sdk' ? 'Subscription (Claude sign-in)' : (p === 'codex-cli' || p === 'codex') ? 'Subscription (ChatGPT)'
      : ['anthropic', 'openai', 'google', 'perplexity', 'openrouter'].includes(p) ? 'API $' : ['lmstudio', 'ollama', 'omlx', 'ninfer', 'local'].includes(p) ? 'Local (' + p + ')' : p === 'linked' ? 'Linked (another computer)' : '?';
    const short = full.startsWith('Subscription') ? 'Subscription' : full.startsWith('Local') ? 'Local' : full.startsWith('Linked') ? 'Linked' : full;
    return name + ' · ' + (compact ? short : full);
  }
  const routeShort = (model) => billingDisplay(model, true).split(' · ')[1] || '';
  /** "claude-sdk/claude-sonnet-4-6" -> "Sonnet"; other ids keep their own name. */
  function modelName(model) {
    const m = str(model); const n = m.includes('/') ? m.slice(m.indexOf('/') + 1) : m;
    const c = /^claude-([a-z]+)(?:-[\d.-]+)?$/i.exec(n);
    if (c) return c[1].charAt(0).toUpperCase() + c[1].slice(1);
    if (n === 'default') return defaultName(m);
    return n || 'no model';
  }
  /** The short words of a model: "Sonnet · Subscription" (the same as the Basics summary). */
  const modelWords = (model, ctx) => (linkedName(model, ctx) || modelName(model)) + (routeShort(model) ? ' · ' + routeShort(model) : '');
  /** A model running on another computer over a link: linked/<link id>/<serving id>. */
  const isLinkedModel = (model) => str(model).startsWith('linked/');
  /** Its display name ("qwen3.8-27b on Workshop Maestro") from the model list's billing entries, '' when there is none. */
  function linkedName(model, ctx) {
    if (!isLinkedModel(model)) return '';
    const d = ctx ? modelsOf(ctx) : null; const b = d && d.billing && d.billing[str(model)];
    return b && typeof b.name === 'string' && / on .+/.test(b.name) ? b.name : '';
  }
  /** The one plain line under the Model control for a linked model, '' for any other. */
  function linkedLine(model, ctx) {
    if (!isLinkedModel(model)) return '';
    const n = linkedName(model, ctx); const i = n.indexOf(' on ');
    return 'Prompts to this model go to ' + (i >= 0 && n.slice(i + 4).trim() ? n.slice(i + 4).trim() + "'s computer" : 'another computer') + ' over your link.';
  }
  const healthNote = (h) => (h && (h.state === 'fail' || h.state === 'warn') && h.short ? ' — ⚠ ' + h.short : '');

  // ── lazy lists ───────────────────────────────────────────────────────────────────────────────────────────────
  const stores = new WeakMap();   // fetch function -> { key -> { at, data, loading } }
  const storeOf = (ctx) => { const k = ctx && ctx.fetch; if (!k) return null; let s = stores.get(k); if (!s) { s = {}; stores.set(k, s); } return s; };
  /** The cached list `key` (null until it has arrived); the first call starts the read, and the card is redrawn when it lands. */
  const RETRY_MS = 10000;   // a list that failed to load is asked for again after this long (at the next draw)
  function lazy(ctx, key, load, maxAge) {
    const s = storeOf(ctx);
    if (!s) return null;
    const e = s[key] || (s[key] = { at: 0, data: null, loading: false, failed: false });
    const stale = !e.at || (e.failed && Date.now() - e.at > Math.min(maxAge || RETRY_MS, RETRY_MS)) || (maxAge && Date.now() - e.at > maxAge);
    if (stale && !e.loading) {
      e.loading = true;
      Promise.resolve().then(load).then((data) => {
        const changed = JSON.stringify(data) !== JSON.stringify(e.data);
        e.data = data; e.at = Date.now(); e.failed = false; e.loading = false;
        // the list is shared by every card of this page: whichever card is open now is redrawn, not only the one that started the read
        const again = ctx.refreshOpen || ctx.refresh;
        if (changed && again) { try { again(); } catch { /* the card is gone */ } }
      }).catch(() => {
        const was = e.failed;
        e.failed = true; e.loading = false; e.at = Date.now();
        // a list that just turned failed: redraw once so rows waiting on it say "Not available" (no loop: a failed list is asked again only after RETRY_MS)
        const again = ctx.refreshOpen || ctx.refresh;
        if (!was && again) { try { again(); } catch { /* the card is gone */ } }
      });
    }
    return e.data;
  }
  const setLazy = (ctx, key, data) => { const s = storeOf(ctx); if (s) s[key] = { at: Date.now(), data, loading: false, failed: false }; };
  async function getJson(ctx, url) {
    const r = await card.request(ctx, url, { credentials: 'include' });   // bounded: headers and body
    if (!r || !r.ok) throw new Error('no answer');
    return r.json;
  }
  async function send(ctx, method, url, body) {
    try {
      const r = await card.request(ctx, url, { method, credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      const j = r.json;
      if (r && r.ok && !(j && (j.success === false || j.ok === false))) return { ok: true, data: j };
      return { ok: false, error: (j && (j.error || j.message || j.detail)) || (SAVE_FAILED.replace(/\.$/, '') + ' (' + (r ? r.status : 'no answer') + ').'), data: j };
    } catch (e) { return { ok: false, error: (e && e.message) || SAVE_FAILED }; }
  }
  // A model save made here holds the page's sends to that agent until it is answered (app.js / mobile.js hubHoldModelChange): a send
  // made meanwhile goes on the new model, or says "Not sent" when the save is refused. The page's release reads the hub's state back
  // before it lets the send go. Outside a page (tests, no hook) it is a no-op. opts.keepAuto: this save leaves Auto as it is.
  function holdModel(name, value, opts) {
    const hold = typeof window !== 'undefined' && window && typeof window.hubHoldModelChange === 'function' ? window.hubHoldModelChange : null;
    if (!hold) return () => {};
    try { const release = hold(name, value, opts); return typeof release === 'function' ? release : () => {}; } catch { return () => {}; }
  }
  // A member with full control lists models from GET /api/my-models (what an admin allowed them), not the admin's /api/models.
  const modelsOf = (ctx) => (isOwn(ctx)
    ? lazy(ctx, 'myModels', () => getJson(ctx, '/api/my-models').then((d) => {
      const list = Array.isArray(d && d.models) ? d.models.filter((m) => m && typeof m.id === 'string') : [];
      return { models: list.map((m) => m.id), billing: Object.fromEntries(list.map((m) => [m.id, m.billing || {}])), health: {}, paid: Object.fromEntries(list.filter((m) => m.paid === true).map((m) => [m.id, true])) };
    }))
    : lazy(ctx, 'models', () => getJson(ctx, '/api/models').then((d) => ({ models: d.models || [], billing: d.billing || {}, health: d.health || {} }))));
  const facesOf = (ctx) => lazy(ctx, 'faces', () => getJson(ctx, '/api/faces').then((d) => ({ packs: Array.isArray(d.packs) ? d.packs : [], available: Array.isArray(d.available) ? d.available : [] })));
  const voicesOf = (ctx) => lazy(ctx, 'voices', () => getJson(ctx, '/api/voice/status').then((d) => ({ voices: Array.isArray(d.voices) ? d.voices : [] })));
  const usersOf = (ctx) => (isAdmin(ctx) ? lazy(ctx, 'users', () => getJson(ctx, '/api/users').then((d) => ({ users: Array.isArray(d.users) ? d.users : [] }))) : null);
  const notifyOf = (ctx) => lazy(ctx, 'notify', () => getJson(ctx, '/api/notify/prefs').then((d) => (d && d.prefs) || {}), 20000);
  const openRouterOf = (ctx) => (isAdmin(ctx) ? lazy(ctx, 'openrouter', () => getJson(ctx, '/api/openrouter').then((d) => ({ models: (d.models || []).map((m) => ({ id: m.id, reasoning: !!m.reasoning })) }))) : null);

  // ── model ────────────────────────────────────────────────────────────────────────────────────────────────────
  /** The admin's list a member may pick from: me.memberModels (the hub's settings.memberModels) when the server sent it. */
  const memberList = (ctx) => (ctx && ctx.me && Array.isArray(ctx.me.memberModels) ? ctx.me.memberModels.filter((m) => typeof m === 'string' && m) : []);
  function modelOptions(agent, ctx) {
    const d = modelsOf(ctx);
    const cur = modelOf(agent);
    let list = d ? d.models.slice() : [];
    if (!isAdmin(ctx)) list = memberList(ctx).filter((m) => !d || d.models.includes(m));
    const out = [];
    if (isAdmin(ctx) || agent.autoModel) out.push({ value: AUTO, label: 'Auto' });
    if (cur && !list.includes(cur)) out.push({ value: cur, label: modelWords(cur, ctx) + (list.length || d ? ' · not offered right now' : '') });
    for (const m of list) out.push({ value: m, label: modelWords(m, ctx) + healthNote(d && d.health[m]) + (d && d.paid && d.paid[m] ? ' · ' + PAID_WORDS : '') });
    // two options with the same words: each of those gets its full model id (provider included: two local servers may offer the same model)
    const count = new Map();
    for (const o of out) if (o.value !== AUTO) count.set(o.label, (count.get(o.label) || 0) + 1);
    for (const o of out) if (o.value !== AUTO && count.get(o.label) > 1) o.label += ' (' + o.value + ')';
    return out;
  }
  const MODEL = {
    members: (agent, ctx) => memberList(ctx).length > 0,
    live: (agent, ctx) => isAdmin(ctx) || memberList(ctx).length > 0,
    get: (agent, ctx) => {
      modelsOf(ctx);
      const v = agent.autoModel ? AUTO : modelOf(agent);
      return { value: v, display: agent.autoModel ? 'Auto' : modelWords(modelOf(agent), ctx) };
    },
    control: { type: 'select', options: modelOptions },
    hint: (agent, ctx) => (agent.autoModel ? '' : linkedLine(modelOf(agent), ctx)),
    desc: (agent, ctx) => {
      const r = routeShort(modelOf(agent));
      const tail = r === 'Subscription' ? ' Subscription means no extra cost per message.' : (r === 'API $' ? ' API means you pay per message.' : (r === 'Local' ? ' Local runs on this computer.' : ''));
      // the current model is not among the models the hub found: say who is not offering it
      const d = modelsOf(ctx);
      const gone = d && modelOf(agent) && !agent.autoModel && !d.models.includes(modelOf(agent))
        ? ' ' + (r === 'Subscription' ? "Your subscription isn't offering this model right now." : "Your provider isn't offering this model right now.") : '';
      return 'What ' + displayOf(agent) + ' thinks with.' + tail + gone;
    },
    save: async (agent, value, ctx) => {
      if (value === AUTO && !isAdmin(ctx)) return { ok: false, error: 'Only an admin can turn Auto on.' };
      const release = holdModel(ctx.name, value);   // released on every way out
      try {
        if (value === AUTO) return await ctx.patch({ autoModel: true });
        if (value !== modelOf(agent)) {
          const r = await send(ctx, 'POST', '/api/agents/' + encodeURIComponent(ctx.name) + '/model', { model: value });
          if (!r.ok) return { ok: false, error: r.error };
        }
        if (agent.autoModel && isAdmin(ctx)) return await ctx.patch({ autoModel: false });
        return { ok: true };
      } finally { release(); }
    },
    summary: (agent, ctx) => (agent.autoModel ? 'Auto' : modelWords(modelOf(agent), ctx)),
  };

  // ── thinking effort (the levels the current model takes: lib/effort.js, same words as the chat header) ────────
  function openaiLevels(name) {
    if (/^gpt-5\.5-pro(?:$|[-.])/.test(name)) return ['medium', 'high', 'xhigh'];
    if (/^(?:gpt-5\.6|gpt-6)(?:$|[-.])/.test(name)) return ['low', 'medium', 'high', 'xhigh', 'max'];
    return ['low', 'medium', 'high', 'xhigh'];
  }
  /** The levels (besides "default") the model takes, [] when it takes none. */
  function effortLevels(model, agent, ctx) {
    const m = str(model); const p = m.includes('/') ? m.split('/')[0] : ''; const n = (m.includes('/') ? m.slice(m.indexOf('/') + 1) : m).toLowerCase();
    let out = [];
    if (p === 'claude-sdk' || p === 'anthropic') out = ['low', 'medium', 'high', 'xhigh', 'max'];
    else if (p === 'codex-cli' || p === 'codex') { out = openaiLevels(n); if (agent && agent.effortUltra === true) out = out.concat('ultra'); }
    else if (p === 'openai') out = /^(gpt-5|gpt-6|o[1-9])/.test(n) ? openaiLevels(n) : [];
    else if (p === 'google') out = /gemini-(2\.5|[3-9])|gemini-(pro|flash)(-lite)?-latest/.test(n) ? ['low', 'medium', 'high'] : [];
    else if (p === 'openrouter') {
      const d = openRouterOf(ctx);
      const hit = d && d.models.find((x) => x.id === m.slice(m.indexOf('/') + 1));
      out = hit && hit.reasoning ? ['low', 'medium', 'high'] : [];
    }
    return out;
  }
  const effortShown = (agent) => { const l = str(agent && agent.effort) || 'default'; return l === 'ultra' && agent.effortUltra !== true ? 'max' : l; };
  function effortOptions(agent, ctx) {
    const levels = effortLevels(modelOf(agent), agent, ctx);
    const vals = ['default'].concat(levels);
    const cur = effortShown(agent);
    if (!vals.includes(cur)) vals.push(cur);
    return vals.map((v) => ({ value: v, label: EFFORT_WORDS[v] || v }));
  }
  const EFFORT = {
    // A member always sees the row (read-only, the stored level as text); the model's levels may be unknown to them.
    visible: (agent, ctx) => (!isAdmin(ctx) && !isOwn(ctx)) || (!agent.autoModel && effortLevels(modelOf(agent), agent, ctx).length > 0),
    live: (agent, ctx) => mayEdit(ctx),
    get: (agent, ctx) => {
      const v = effortShown(agent);
      if (!mayEdit(ctx)) return { value: v, display: str(agent && agent.effort) ? (EFFORT_WORDS[v] || v) : 'Default' };
      return { value: v, display: EFFORT_WORDS[v] || v };
    },
    // Segmented for up to four choices, a select beyond (P3-2): the row builds whichever fits the levels of the current model.
    control: {
      type: 'custom',
      build: ({ mk, agent, ctx, got, label, send: go }) => {
        const opts = effortOptions(agent, ctx);
        if (opts.length > 4) {
          const sel = mk('select', 'ac-select'); sel.setAttribute('aria-label', label);
          for (const op of opts) { const e = mk('option', '', op.label); e.setAttribute('value', op.value); e.value = op.value; sel.appendChild(e); }
          sel.value = str(got.value);
          sel.addEventListener('change', () => go(sel.value));
          return sel;
        }
        const seg = mk('div', 'ac-seg'); seg.setAttribute('role', 'radiogroup'); seg.setAttribute('aria-label', label);
        for (const op of opts) {
          const on = op.value === str(got.value);
          const b = mk('button', 'ac-seg-b' + (on ? ' on' : ''), op.label);
          b.setAttribute('type', 'button'); b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', on ? 'true' : 'false'); b.setAttribute('data-value', op.value);
          b.addEventListener('click', () => { if (!on && !b.disabled) go(op.value); });
          seg.appendChild(b);
        }
        return seg;
      },
    },
    save: (agent, value, ctx) => ctx.patch({ effort: value }),
    summary: (agent, ctx) => (!agent.autoModel && effortLevels(modelOf(agent), agent, ctx).length ? (EFFORT_WORDS[effortShown(agent)] || '') : ''),
  };

  // ── notifications ────────────────────────────────────────────────────────────────────────────────────────────
  const effectiveMode = (prefs, name, kind) => {
    const own = prefs && prefs.agents && prefs.agents[name] ? prefs.agents[name][kind] : undefined;
    if (own === 'on' || own === 'off' || own === 'away') return own;
    const def = prefs && prefs.default ? prefs.default[kind] : undefined;
    return def === 'off' || def === 'away' ? def : 'on';
  };
  /** The three kinds -> { on: this agent notifies at all, preset: 'all'|'asks'|'away'|'custom'|'off' }. */
  function notifyState(prefs, name) {
    const m = NOTIFY_KINDS.map((k) => effectiveMode(prefs, name, k));
    const on = m.some((x) => x !== 'off');
    let preset = 'custom';
    if (!on) preset = 'off';
    else if (m.every((x) => x === 'on')) preset = 'all';
    else if (m[0] === 'on' && m[1] === 'on' && m[2] === 'off') preset = 'asks';
    else if (m.every((x) => x === 'away')) preset = 'away';
    return { on, preset };
  }
  /** The stored kinds a preset means. */
  function presetKinds(preset) {
    if (preset === 'asks') return { questions: 'on', requested: 'on', other: 'off' };
    if (preset === 'away') return { questions: 'away', requested: 'away', other: 'away' };
    if (preset === 'off') return { questions: 'off', requested: 'off', other: 'off' };
    return { questions: 'on', requested: 'on', other: 'on' };
  }
  const presetWord = (preset) => (preset === 'off' ? 'Off' : (preset === 'custom' ? 'Custom' : ((PRESETS.find((x) => x.value === preset) || {}).label || 'Everything')));
  const hasOwnNotify = (prefs, name) => !!(prefs && prefs.agents && prefs.agents[name] && NOTIFY_KINDS.some((k) => prefs.agents[name][k]));
  async function putNotify(ctx, body) {
    const r = await send(ctx, 'PUT', '/api/notify/prefs', body);
    if (!r.ok) return { ok: false, error: r.error };
    if (r.data && r.data.prefs) setLazy(ctx, 'notify', r.data.prefs);
    return { ok: true };
  }
  async function ensureNotify(ctx) {
    let p = notifyOf(ctx);
    if (p) return p;
    try { p = (await getJson(ctx, '/api/notify/prefs')).prefs || {}; setLazy(ctx, 'notify', p); } catch { p = {}; }
    return p;
  }
  /** Has the notification read failed (the row then says "Not available" until a later draw reads it again)? */
  const notifyFailed = (ctx) => { const s = storeOf(ctx); return !!(s && s.notify && s.notify.failed && !s.notify.data); };
  function notifyChoices(ctx) {
    const p = notifyOf(ctx) || {};
    const out = [{ value: '', label: 'Same as all agents (' + presetWord(notifyState({ default: p.default }, ctx.name).preset) + ')' }];
    for (const op of PRESETS) out.push(op);
    out.push({ value: 'off', label: 'Off' });
    if (hasOwnNotify(p, ctx.name) && notifyState(p, ctx.name).preset === 'custom') out.push({ value: 'custom', label: 'Custom (see More)' });
    return out;
  }
  const NOTIFY = {
    perPerson: true,   // this person's own notification choice (PUT /api/notify/prefs), not a change to the agent: a shared member keeps it
    get: (agent, ctx) => {
      const p = notifyOf(ctx);
      // not read yet (or the read failed): say so, never a guessed "Same as all agents (Everything)"
      if (!p) return { value: null, display: notifyFailed(ctx) ? 'Not available' : 'Checking…' };
      const own = hasOwnNotify(p, ctx.name);
      const s = notifyState(p, ctx.name);
      return { value: own ? s.preset : '', display: own ? presetWord(s.preset) : 'Same as all agents (' + presetWord(notifyState({ default: p.default }, ctx.name).preset) + ')', isDefault: !own };
    },
    label: (agent) => 'Notifications for ' + displayOf(agent),
    desc: (agent) => 'Tell me when ' + displayOf(agent) + ' finishes work or needs an answer.',
    control: {
      type: 'custom',
      build: ({ mk, ctx, got, label, send: go }) => {
        if (got.value === null) { const v = mk('span', 'ac-value', got.display); v.setAttribute('aria-live', 'polite'); return v; }
        const sel = mk('select', 'ac-select'); sel.setAttribute('aria-label', label);
        for (const op of notifyChoices(ctx)) { const e = mk('option', '', op.label); e.setAttribute('value', op.value); e.value = op.value; sel.appendChild(e); }
        sel.value = String(got.value);
        sel.addEventListener('change', () => { if (sel.value !== 'custom') go(sel.value); });
        return sel;
      },
    },
    save: async (agent, value, ctx) => {
      await ensureNotify(ctx);
      const preset = typeof value === 'string' ? value : '';
      if (preset === 'custom') return { ok: true };
      if (preset === '') return putNotify(ctx, { agent: ctx.name, prefs: null });   // back to the hub default (no "Use default again" button: this choice is it)
      return putNotify(ctx, { agent: ctx.name, prefs: presetKinds(preset) });
    },
  };
  const kindRow = (kind, label) => ({
    perPerson: true,
    get: (agent, ctx) => {
      const p = notifyOf(ctx) || {};
      const own = p.agents && p.agents[ctx.name] ? p.agents[ctx.name][kind] : '';
      return { value: own || '', display: own ? MODE_WORDS[own] : 'Same as my default (' + MODE_WORDS[effectiveMode({ default: p.default }, ctx.name, kind)] + ')', isDefault: !own };
    },
    label,
    control: { type: 'select', options: () => [{ value: '', label: 'Use my default' }, { value: 'on', label: MODE_WORDS.on }, { value: 'off', label: MODE_WORDS.off }, { value: 'away', label: MODE_WORDS.away }] },
    save: async (agent, value, ctx) => { await ensureNotify(ctx); return putNotify(ctx, { agent: ctx.name, prefs: { [kind]: value || null } }); },
    resetDefault: (agent, ctx) => putNotify(ctx, { agent: ctx.name, prefs: { [kind]: null } }),
  });

  // ── voice ────────────────────────────────────────────────────────────────────────────────────────────────────
  const ownVoiceFlag = new Set();   // agents the person chose "Its own voice" for, before any field is stored
  const voiceOf = (a) => (a && a.voice && typeof a.voice === 'object' ? a.voice : {});
  /** "Its own voice" = any of the four voice fields (voice, stt, tts, cloudVoice) is set. */
  function hasOwnVoice(agent) {
    const v = voiceOf(agent);
    return !!(v.voice || (v.stt && v.stt !== 'local') || (v.tts && v.tts !== 'local') || v.cloudVoice);
  }
  /** The agent as the hub has it right now (ctx.fresh()), or { error }: what a voice save decides on (cloud confirmation, the ElevenLabs id) is read from it. */
  async function freshOf(agent, ctx) {
    if (!ctx || typeof ctx.fresh !== 'function') return { agent };
    const a = await ctx.fresh();
    return a ? { agent: a } : { error: 'Could not read the current settings. Try again.' };
  }
  const ownVoiceNow = (agent) => hasOwnVoice(agent) || ownVoiceFlag.has(agent.name);
  const needOwn = (agent) => ownVoiceNow(agent);
  const ownWord = (agent) => (!hasOwnVoice(agent) && ownVoiceFlag.has(agent.name) ? 'Its own voice (choose below)' : 'Its own voice');
  function voiceBody(agent, change) {
    const v = voiceOf(agent);
    const out = { voice: v.voice || '', stt: v.stt || 'local', tts: v.tts || 'local' };
    if (v.cloudVoice) out.cloudVoice = v.cloudVoice;
    Object.assign(out, change);
    if (out.tts === 'local') delete out.cloudVoice;
    return out;
  }
  const engineList = (engines) => engines.map((e) => ENGINE_NAMES[e] || e).join(' and ');
  /** A question as a card (hubConfirm.yesNo) with the recommendation of hubRecommend.DEFAULTS[key] ({ choice: 'yes' | 'no', why });
   *  without the card (a page or test that does not load it) the window's confirm. Resolves true for yes. */
  async function askYesNo(ctx, q, key, yes) {
    const w = ctx && ctx.win;
    const C = (w && w.hubConfirm) || (typeof hubConfirm !== 'undefined' ? hubConfirm : null);
    if (C && typeof C.yesNo === 'function') {
      const R = (w && w.hubRecommend) || (typeof hubRecommend !== 'undefined' ? hubRecommend : null);
      const d = R && R.DEFAULTS && key ? R.DEFAULTS[key] : null;
      try { return !!(await C.yesNo(q, { yes: yes || 'Yes', no: 'Cancel', recommend: d ? d.choice : undefined, why: d ? d.why : '' })); } catch { return false; }
    }
    return !!(w && typeof w.confirm === 'function' && w.confirm(q));
  }
  /** PATCH {voice}; a cloud engine for an agent kept on this computer needs the owner's confirmation first (as the page asks). */
  async function saveVoice(shown, change, ctx) {
    if (isOwn(ctx)) {   // a member with full control: the voices on this computer only, { stt: 'local', tts: 'local', voice }
      const f0 = await freshOf(shown, ctx);
      if (f0.error) return { ok: false, error: f0.error };
      const voice = change && 'voice' in change ? change.voice : voiceOf(f0.agent).voice;
      return ctx.patch({ voice: { stt: 'local', tts: 'local', voice: voice ? str(voice) : null } });
    }
    const f = await freshOf(shown, ctx);   // what the voice would be (stored + this change) is checked against what the hub has now; only the change is sent
    if (f.error) return { ok: false, error: f.error };
    const agent = f.agent;
    const whole = voiceBody(agent, change);
    const engines = [whole.stt, whole.tts].filter((e, i, a) => e !== 'local' && a.indexOf(e) === i);
    if (whole.tts === 'elevenlabs' && !ELEVEN_ID.test(str(whole.cloudVoice))) return { ok: false, error: 'Enter the ElevenLabs voice ID (10 to 40 letters and digits) to use ElevenLabs.' };
    const body = Object.assign({}, change);   // the server merges the changed keys into the stored voice
    if (change.tts === 'local' && voiceOf(agent).cloudVoice) body.cloudVoice = null;   // local speech has no cloud voice: null removes it
    if (agent.keptOnBox && engines.length) {
      const saved = [voiceOf(agent).stt, voiceOf(agent).tts];
      const added = engines.filter((e) => !saved.includes(e));
      if (added.length || !voiceOf(agent).cloudConfirmedBy) {
        const q = "This agent's data is meant to stay on this computer.\n\nA cloud engine sends what you say, and what the agent says, to " + engineList(engines) + '.\n\nUse it anyway? Only the owner of this Maestro can confirm this.';
        if (!(await askYesNo(ctx, q, 'agentCloudEngine', 'Use it anyway'))) return { ok: true };
      }
      body.cloudConfirm = true;
    }
    const r = await ctx.patch({ voice: body });
    if (!r.ok && r.error === 'owner_confirmation_required') return { ok: false, error: 'Only the owner of this Maestro can choose a cloud engine for this agent.' };
    return r;
  }
  // ── the voice sample: "Play sample" next to the voice, as the agent page had it ────────────────────────────
  const SAMPLE_TEXT = 'This is the voice I will use to read replies to you.';
  const SAMPLE_ENGINES = { local: 'Local (free)', openai: 'OpenAI', google: 'Google', elevenlabs: 'ElevenLabs' };
  const samples = new Map();   // agent name -> { actx, src, busy, text, tone, btn, line }: one sample at a time per agent, kept across the card's redraws
  const sampleOf = (name) => { let s = samples.get(name); if (!s) { s = { actx: null, src: null, busy: false, text: '', tone: '', btn: null, line: null }; samples.set(name, s); } return s; };
  function sampleStop(s) { if (s.src) { try { s.src.stop(); } catch { /* ended */ } s.src = null; } }
  function samplePaint(s, locked) {
    if (s.btn) { s.btn.textContent = s.src ? 'Stop' : 'Play sample'; const off = !!(s.busy || locked); s.btn.disabled = off; if (off) s.btn.setAttribute('disabled', ''); else if (s.btn.removeAttribute) s.btn.removeAttribute('disabled'); }
    if (s.line) s.line.textContent = s.text;
  }
  const sampleSay = (s, tone, text) => { s.tone = tone; s.text = text; samplePaint(s); };
  /** POST /api/voice/tts with the agent and its chosen local voice, play what comes back, and say which engine answered (the agent page's steps and words). */
  async function samplePlay(agent, ctx) {
    const s = sampleOf(ctx.name);
    if (s.src) { sampleStop(s); samplePaint(s); return; }   // a second press stops it
    if (s.busy) return;
    s.busy = true; samplePaint(s);
    const mine = s.attempt = (s.attempt || 0) + 1;   // this press's token: closing the card moves it on, so a late answer is dropped
    const current = () => s.attempt === mine && (typeof ctx.alive !== 'function' || ctx.alive());
    if (!s.closeHooked && typeof ctx.onClose === 'function') {   // once per card, not per press
      s.closeHooked = true;
      ctx.onClose(() => { s.attempt = (s.attempt || 0) + 1; s.closeHooked = false; sampleStop(s); s.busy = false; s.btn = null; s.line = null; });   // the card closed: the sound stops
    }
    try {
      const body = { agent: ctx.name, text: SAMPLE_TEXT };
      const v = voiceOf(agent).voice;
      if (v) body.voice = v;
      const r = await card.requestBytes(ctx, '/api/voice/tts', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });   // bounded, like every request of a row
      if (!r.ok) throw new Error((r.json && r.json.error) || 'HTTP ' + (r.status || 'no answer'));
      if (!current()) return;
      const head = (k) => (r.headers && typeof r.headers.get === 'function' ? r.headers.get(k) : null);
      const engine = head('X-Voice-Engine') || 'local', fallback = head('X-Voice-Fallback');
      const w = ctx.win;
      const AC = w && (w.AudioContext || w.webkitAudioContext);
      if (!AC) throw new Error('this browser can not play sound here');
      if (!s.actx) s.actx = new AC();
      if (s.actx.state === 'suspended') await s.actx.resume();
      if (!current()) return;
      const buf = await s.actx.decodeAudioData(r.bytes);
      if (!current()) return;
      const src = s.actx.createBufferSource();
      src.buffer = buf; src.connect(s.actx.destination);
      src.onended = () => { if (s.src === src) s.src = null; samplePaint(s); };
      s.src = src;
      src.start();
      const name = SAMPLE_ENGINES[engine] || engine;
      sampleSay(s, 'info', fallback ? 'Played with the ' + name + ' engine: the cloud engine failed (' + fallback + '), so the free local engine answered.' : 'Played with the ' + name + ' engine.');
    } catch (e) { if (current()) sampleSay(s, 'error', 'Could not play the sample: ' + ((e && e.message) || 'unknown error')); }
    finally { if (s.attempt === mine) { s.busy = false; samplePaint(s); } }   // an old attempt must not unlock a newer one
  }
  const VOICE_CHOICES = (agent) => [{ value: 'same', label: 'Same as all agents' }, { value: 'own', label: ownWord(agent) }];
  /** The voice row's control: the same select as before, with Play sample and what it said beside it. */
  function voiceBuild({ mk, agent, ctx, got, label, send, busy }) {
    const wrap = mk('div', 'ac-voice');
    const sel = mk('select', 'ac-select'); sel.setAttribute('aria-label', label);
    for (const op of VOICE_CHOICES(agent)) { const e = mk('option', '', op.label); e.setAttribute('value', op.value); e.value = op.value; sel.appendChild(e); }
    sel.value = got.value == null ? '' : String(got.value);
    sel.addEventListener('change', () => send(sel.value));
    wrap.appendChild(sel);
    const s = sampleOf(ctx.name);
    const btn = mk('button', 'ac-action ac-sample', s.src ? 'Stop' : 'Play sample'); btn.setAttribute('type', 'button');
    btn.addEventListener('click', () => { if (!btn.disabled) samplePlay(agent, ctx); });
    const line = mk('div', 'ac-note ac-sample-line', s.text); line.setAttribute('role', 'status'); line.setAttribute('aria-live', 'polite');
    s.btn = btn; s.line = line;
    samplePaint(s, busy);
    wrap.appendChild(btn); wrap.appendChild(line);
    return wrap;
  }
  const VOICE = {
    label: (agent) => 'Voice for ' + displayOf(agent),
    live: (agent, ctx) => mayEdit(ctx),
    desc: (agent) => 'The voice ' + displayOf(agent) + ' speaks with.',
    // "Its own voice" chosen but nothing stored yet says so ("choose below"); it is the stored detail that makes the voice the agent's own
    get: (agent) => { const own = ownVoiceNow(agent); return { value: own ? 'own' : 'same', display: own ? ownWord(agent) : 'Same as all agents', isDefault: !own }; },
    control: { type: 'custom', build: voiceBuild, options: VOICE_CHOICES },   // the select, plus Play sample (POST /api/voice/tts) and what it said
    save: async (agent, value, ctx) => {
      if (value === 'own') { ownVoiceFlag.add(agent.name); if (ctx.openMore) ctx.openMore('basics:voice'); return { ok: true }; }   // the voice options' own box, right under this row
      ownVoiceFlag.delete(agent.name);
      if (!hasOwnVoice(agent) && !agent.voice) return { ok: true };
      return ctx.patch({ voice: null });
    },
    resetDefault: async (agent, ctx) => { ownVoiceFlag.delete(agent.name); return ctx.patch({ voice: null }); },
  };
  const cloudValue = (agent) => { const v = voiceOf(agent); return v.tts === 'openai' || v.tts === 'google' ? v.tts + ':' + (v.cloudVoice || CLOUD_VOICES[v.tts][0]) : (v.tts === 'elevenlabs' ? 'elevenlabs' : 'local'); };
  // The voice detail rows: an admin changes all of them; a member with full control only the ones about voices on this computer (0022, 0024, 0026), never a cloud engine.
  const OWN_VOICE_ROWS = new Set(['OPT-0022', 'OPT-0024', 'OPT-0026']);
  const ownRow = (def, id) => Object.assign({ visible: needOwn, live: (agent, ctx) => (OWN_VOICE_ROWS.has(id) ? mayEdit(ctx) : isAdmin(ctx)) }, def);
  const LOCAL_ONLY = [{ value: 'local', label: 'This computer (free)' }];

  // ── call display, call timing, recordings ────────────────────────────────────────────────────────────────────
  function callOptions(agent, ctx) {
    const f = facesOf(ctx) || { packs: [], available: [] };
    const cur = str(agent.callDisplay) || 'none';
    const out = CALL_FIXED.slice(); const seen = new Set();
    for (const p of f.packs) { if (!p || typeof p.id !== 'string' || seen.has(p.id)) continue; seen.add(p.id); out.push({ value: 'pack:' + p.id, label: p.name || p.id }); }
    for (const p of f.available) {
      if (!p || typeof p.id !== 'string' || seen.has(p.id)) continue; seen.add(p.id);
      const mb = Math.round((Number(p.size) || 0) / 1000000);
      out.push({ value: 'pack:' + p.id, label: (p.name || p.id) + (mb > 0 ? ' · downloads ' + mb + ' MB' : ' · downloads on first use') });
    }
    if (!out.some((o) => o.value === cur)) out.push({ value: cur, label: cur.replace(/^pack:/, '') + ' (not installed)' });
    return out;
  }
  const CALL = {
    label: 'Call display',
    live: (agent, ctx) => isAdmin(ctx),
    desc: (agent) => 'What you see during a call with ' + displayOf(agent) + '.',
    get: (agent, ctx) => {
      facesOf(ctx);
      const v = str(agent.callDisplay) || 'none';
      if (!isAdmin(ctx)) {   // a member: the stored value's label (the faces list may not be readable for them), else the value itself
        const f = CALL_FIXED.find((x) => x.value === v) || ((facesOf(ctx) || { packs: [] }).packs || []).map((p) => p && { value: 'pack:' + p.id, label: p.name || p.id }).find((x) => x && x.value === v);
        return { value: v, display: f ? f.label : v };
      }
      const o = callOptions(agent, ctx).find((x) => x.value === v);
      return { value: v, display: o ? o.label : v };
    },
    control: { type: 'select', options: callOptions },
    save: (agent, value, ctx) => ctx.patch({ callDisplay: value }),
  };
  const vdOf = (a) => (a && a.voiceDefaults && typeof a.voiceDefaults === 'object' ? a.voiceDefaults : null);
  const vdMode = (a) => { const d = vdOf(a); return !d ? 'none' : (d.preset === 'patient' ? 'patient' : 'custom'); };
  /** The four timing numbers (the factory values under whatever is stored), no preset name: the body of a custom call timing. */
  const customTiming = (agent, change) => { const d = Object.assign({}, VD_FACTORY, vdOf(agent) || {}, change || {}); delete d.preset; return d; };
  const vdNumber = (key, label, c) => ({
    label, live: (agent, ctx) => isAdmin(ctx), visible: (agent) => vdMode(agent) === 'custom',
    get: (agent) => { const d = Object.assign({}, VD_FACTORY, vdOf(agent) || {}); return { value: d[key], display: str(d[key]) }; },
    control: Object.assign({ type: 'number' }, c),
    save: (agent, value, ctx) => {   // only the changed number: the server merges it into the stored timing
      const n = Number(value);
      if (c && c.min != null && c.max != null && (!Number.isFinite(n) || n < c.min || n > c.max)) return { ok: false, error: 'Enter a number from ' + c.min + ' to ' + c.max + '.' };   // refused here: the server would clamp it silently
      if (c && c.whole && (String(value).trim() === '' || !Number.isInteger(n))) return { ok: false, error: 'Enter a whole number from ' + c.min + ' to ' + c.max + '.' };
      if (c && c.multipleOf) { const k = n / c.multipleOf; if (Math.abs(k - Math.round(k)) > 1e-6) return { ok: false, error: 'Enter a speed in steps of ' + c.multipleOf + ' (for example 1.05), from ' + c.min + ' to ' + c.max + '.' }; }
      return ctx.patch({ voiceDefaults: { [key]: n } });
    },
  });
  /** A timing the server accepts only from a fixed list (lib/ui-voice VOICE_END_PAUSES / VOICE_CONTINUE_WAITS): a select of exactly those values. */
  const vdChoice = (key, label, choices) => Object.assign(vdNumber(key, label, {}), {
    control: { type: 'select', options: () => choices.map((o) => ({ value: o.value, label: o.label })) },
    save: (agent, value, ctx) => {
      const n = Number(value);
      if (!choices.some((o) => o.value === n)) return { ok: false, error: 'Choose one of: ' + choices.map((o) => o.label).join(', ') + '.' };
      return ctx.patch({ voiceDefaults: { [key]: n } });
    },
  });
  const END_PAUSES = [{ value: 800, label: 'Short (0.8 s)' }, { value: 1200, label: 'Normal (1.2 s)' }, { value: 2000, label: 'Long (2 s)' }, { value: 4000, label: 'Very long (4 s)' }];   // = VOICE_END_PAUSES
  const CONTINUE_WAITS = [{ value: 1500, label: 'Short (1.5 s)' }, { value: 3000, label: 'Normal (3 s)' }, { value: 5000, label: 'Long (5 s)' }, { value: 8000, label: 'Very long (8 s)' }];   // = VOICE_CONTINUE_WAITS
  const recOf = (a) => Object.assign({ keep: false, allowed: [], keepReplies: false, consentLine: '', mic: 'processed', announce: 'first' }, a && a.recordings && typeof a.recordings === 'object' ? a.recordings : {});
  const ownerOnly = (agent, ctx) => !!(ctx && ctx.me && ctx.me.isOwner === true);
  const recRow = (key, control, extra) => Object.assign({
    live: ownerOnly,
    get: (agent) => { const v = recOf(agent)[key]; return { value: v, display: typeof v === 'boolean' ? (v ? 'On' : 'Off') : str(v) }; },
    control,
    save: (agent, value, ctx) => ctx.patch({ recordings: { [key]: value } }),   // the server merges the changed key into the stored object
  }, extra || {});

  // ── models rows under More ───────────────────────────────────────────────────────────────────────────────────
  const modelPickRow = (key, noneLabel, extra) => Object.assign({
    get: (agent, ctx) => { modelsOf(ctx); const v = str(agent[key]); return { value: v, display: v ? billingDisplay(v, true) : noneLabel, isDefault: !v }; },
    control: { type: 'select', options: (agent, ctx) => {
      const d = modelsOf(ctx); const out = [{ value: '', label: noneLabel }];
      if (extra && extra.none) out.push({ value: 'none', label: 'Never switch' });
      const list = d ? d.models : [];
      const cur = str(agent[key]);
      if (cur && cur !== 'none' && !list.includes(cur)) out.push({ value: cur, label: billingDisplay(cur, true) });
      for (const m of list) out.push({ value: m, label: billingDisplay(m, true) });
      return out;
    } },
    save: (agent, value, ctx) => ctx.patch({ [key]: value || null }),
    resetDefault: (agent, ctx) => ctx.patch({ [key]: null }),
  }, {});
  const toggleRow = (key, extra) => Object.assign({
    get: (agent) => ({ value: agent[key] === true || (key !== 'lead' && !!agent[key]), display: agent[key] ? 'On' : 'Off' }),
    control: { type: 'toggle' },
    save: (agent, value, ctx) => ctx.patch({ [key]: !!value }),
  }, extra || {});

  // ── recordings: who may download, storage ───────────────────────────────────────────────────────────────────
  const OWNER_ONLY = 'Only the owner of this Maestro can change this.';
  const listOf = (v) => (Array.isArray(v) ? v.map(String).filter(Boolean) : []);
  const userNameOf = (users, id) => { const u = (users || []).find((x) => String(x.id) === String(id)); return u ? userLabel(u) : String(id); };
  const listFailed = (ctx, key) => { const s = storeOf(ctx); return !!(s && s[key] && s[key].failed && !s[key].data); };
  const recordingsOf = (ctx) => lazy(ctx, 'recordings', () => getJson(ctx, '/api/recordings').then((d) => ({ agents: Array.isArray(d && d.agents) ? d.agents : [] })), 20000);
  function storageLine(ctx) {
    const d = recordingsOf(ctx);
    if (!d) return listFailed(ctx, 'recordings') ? 'Not available' : 'Checking…';
    const mine = d.agents.find((a) => a && a.name === ctx.name);
    if (!mine) return 'Nothing stored';
    const n = Number(mine.sessions) || 0;
    const hours = (Number(mine.speechMs) || 0) / 3600000;
    const mb = (Number(mine.bytes) || 0) / 1048576;
    return n + (n === 1 ? ' call' : ' calls') + ', ' + hours.toFixed(1) + ' hours of speech, ' + mb.toFixed(1) + ' MB on this computer';
  }
  const RECORDINGS_WHO = {
    live: ownerOnly,
    whyNot: () => OWNER_ONLY,
    get: (agent, ctx) => {
      const d = usersOf(ctx);
      const ids = listOf(recOf(agent).allowed);
      return { value: ids, display: ids.length ? ids.map((id) => userNameOf(d && d.users, id)).join(', ') : 'Nobody' };
    },
    control: {
      type: 'custom',
      build: ({ mk, ctx, got, label, send: go }) => {
        const d = usersOf(ctx);
        const wrap = mk('div', 'ac-checks'); wrap.setAttribute('role', 'group'); wrap.setAttribute('aria-label', label);
        const ids = Array.isArray(got.value) ? got.value.map(String) : [];
        const boxes = [];
        for (const u of (d ? d.users : [])) {
          const row = mk('label', 'ac-check');
          const cb = mk('input', ''); cb.setAttribute('type', 'checkbox'); cb.setAttribute('value', String(u.id)); cb.checked = ids.includes(String(u.id));
          row.appendChild(cb); row.appendChild(mk('span', '', userLabel(u)));
          cb.addEventListener('change', () => go(boxes.filter((b) => b.checked).map((b) => b.getAttribute('value'))));
          boxes.push(cb); wrap.appendChild(row);
        }
        // accounts that could not be read: nothing to tick, the people already allowed stay as they are
        if (!boxes.length) wrap.appendChild(mk('span', 'ac-value', d ? 'No accounts yet.' : (listFailed(ctx, 'users') ? "The accounts couldn't be loaded; the people already ticked stay as they are." : 'Checking…')));
        return wrap;
      },
    },
    save: (agent, value, ctx) => ctx.patch({ recordings: { allowed: listOf(value) } }),   // the server merges the changed key into the stored object
  };
  const STORAGE = { get: (agent, ctx) => { const s = storageLine(ctx); return { value: s, display: s }; }, control: { type: 'readonly' } };

  // ── the model: a suggestion, a test ─────────────────────────────────────────────────────────────────────────
  const offerKey = (ctx) => 'offer|' + ctx.name;
  /** { offer } once read ({ offer: null } = none), else null while it is being read or could not be. */
  const offerOf = (ctx) => lazy(ctx, offerKey(ctx), () => getJson(ctx, '/api/agents/' + encodeURIComponent(ctx.name) + '/model-offer').then((d) => ({ offer: d && d.offer && d.offer.to ? d.offer : null })), 15000);
  const currentOffer = (agent, ctx) => { if (!isAdmin(ctx) || (agent && agent.modelPinned)) return null; const d = offerOf(ctx); return d && d.offer ? d.offer : null; };
  const offerTitle = (o) => (o.kind === 'stronger' ? 'A stronger model for second opinions: ' : 'A newer model is available: ') + modelWords(o.to);
  const OFFER = {
    visible: (agent, ctx) => !!currentOffer(agent, ctx),
    live: (agent, ctx) => isAdmin(ctx),
    label: 'Switch to the suggested model?',
    desc: (agent, ctx) => {
      const o = currentOffer(agent, ctx);
      if (!o) return '';
      return offerTitle(o) + (o.why ? '. ' + String(o.why).replace(/\.$/, '') : '') + (o.route ? '; ' + o.route : '') + (o.cost ? ', ' + o.cost : '') + '.';
    },
    get: () => ({ value: '', display: '' }),
    control: {
      type: 'custom',
      build: ({ mk, ctx, label, send: go }) => {
        const wrap = mk('div', 'ac-offer'); wrap.setAttribute('role', 'group'); wrap.setAttribute('aria-label', label);
        const yes = mk('button', 'ac-action ac-switch-now', 'Switch'); yes.setAttribute('type', 'button');
        yes.addEventListener('click', () => { if (!yes.disabled) go('switch'); });
        const no = mk('button', 'ac-action ac-not-now', 'Not now'); no.setAttribute('type', 'button');
        no.addEventListener('click', () => { if (!no.disabled) go('decline'); });
        // the hub's suggestion: Switch, with the offer's own why (one sentence), else the default words; the line comes before the buttons
        if (typeof hubRecommend !== 'undefined') {
          const o = offerOf(ctx), mine = o && o.offer ? o.offer : null;
          const rec = { choice: 'Switch', label: 'Switch', why: hubRecommend.oneSentence(mine && mine.why, hubRecommend.DEFAULTS.modelOffer.why) };
          const line = hubRecommend.el(rec, wrap.ownerDocument);
          if (line) wrap.appendChild(line);
          hubRecommend.mark([yes, no], rec);
        }
        wrap.appendChild(yes); wrap.appendChild(no);
        return wrap;
      },
    },
    save: async (agent, value, ctx) => {
      const o = currentOffer(agent, ctx);
      if (!o) return { ok: false, error: 'That suggestion is no longer there.' };
      const base = '/api/agents/' + encodeURIComponent(ctx.name);
      let r;
      if (value === 'decline') r = await send(ctx, 'POST', base + '/model-offer/decline', { model: o.to });
      else {
        const release = holdModel(ctx.name, o.to, { keepAuto: true });   // the Switch only sets the model; released on every way out
        try { r = await send(ctx, 'POST', base + '/model', { model: o.to }); } finally { release(); }
      }
      if (!r.ok) return { ok: false, error: r.error };
      setLazy(ctx, offerKey(ctx), { offer: null });
      return { ok: true };
    },
  };
  const healthLine = (agent, ctx) => { const d = modelsOf(ctx); const h = d && d.health[modelOf(agent)]; return !h ? 'Not checked yet' : (h.state === 'ok' ? 'Working here' : (h.short || h.state || '')); };
  const testNotes = new Map();   // "<agent>|<model>" -> the last answer of Test, in one line
  const testKey = (agent, ctx) => ctx.name + '|' + modelOf(agent);
  const TEST = {
    live: (agent, ctx) => isAdmin(ctx) && !!modelOf(agent),
    desc: (agent, ctx) => testNotes.get(testKey(agent, ctx)) || healthLine(agent, ctx),
    get: (agent, ctx) => ({ value: '', display: isAdmin(ctx) ? 'Test' : healthLine(agent, ctx) }),
    control: { type: 'action' },
    save: async (agent, value, ctx) => {
      const model = modelOf(agent);
      if (!model) return { ok: false, error: 'This agent has no model to test.' };
      const key = testKey(agent, ctx);
      const r = await send(ctx, 'POST', '/api/models/test', { model });
      const j = r.data || {};
      if (r.ok && j.success && j.toolCall === false) {   // it answered, but did not call the test tool: agents here need tools
        testNotes.delete(key);
        return { ok: false, error: (str(j.title || model) + ' ' + str(j.what) + ' ' + str(j.fix)).replace(/\s+/g, ' ').trim() };
      }
      if (r.ok && j.success !== false) { testNotes.set(key, 'It answered in ' + nfms(j.latency) + (j.response ? ': "' + str(j.response).slice(0, 120) + '"' : '') + '.'); return { ok: true }; }
      testNotes.delete(key);
      return { ok: false, error: str(model) + ': ' + (r.error || j.error || 'it did not answer') };
    },
  };
  const nfms = (ms) => (Number.isFinite(Number(ms)) ? Number(ms) + ' ms' : 'time');

  // ── build team / optimize team (admins; the lead's or reviewer's chat opens afterwards) ─────────────────────────
  const nodeRequire = (typeof module === 'object' && module && typeof require === 'function') ? require : null;
  function teamsLib(ctx) {
    const w = ctx && ctx.win;
    if (w && w.hubTeams && typeof w.hubTeams.hasTeam === 'function') return w.hubTeams;
    try { if (nodeRequire) return nodeRequire('./ui-teams.js'); } catch { /* the plain rule below */ }
    return {
      isMain: (a) => !!(a && (a.category === 'primary' || a.lead === true)),
      hasTeam: (name, list) => (list || []).some((x) => x && x.reportsTo === name),
    };
  }
  const isMainOf = (agent, ctx) => teamsLib(ctx).isMain(agent);
  const hasTeamOf = (agent, ctx) => teamsLib(ctx).hasTeam(agent.name, ctx.agents || []);
  /** Open the chat of the agent that got the work (the page's own way: the desktop's startSoloChat, the phone's navigate). */
  function openChatOf(ctx, name) {
    const w = ctx && ctx.win;
    if (!w || !name) return;
    const a = (ctx.agents || []).find((x) => x && x.name === name);
    try {
      if (typeof w.startSoloChat === 'function') w.startSoloChat(name, (a && a.model) || '');
      else if (typeof w.navigate === 'function') w.navigate('chat', name);
    } catch { /* the chat stays closed */ }
  }
  const estimateOf = (ctx) => lazy(ctx, 'estimate|' + ctx.name, () => getJson(ctx, '/api/agents/' + encodeURIComponent(ctx.name) + '/optimize-team/estimate').then((d) => ({ days: d && d.days, turns: d && d.turns, handOffs: d && d.handOffs })), 20000);
  async function startTeamWork(ctx, kind) {   // kind: 'build' | 'optimize'
    const w = ctx.win;
    const page = w && w[kind === 'build' ? 'buildTeamStart' : 'optimizeTeamStart'];
    if (typeof page === 'function') {   // the page's own function does the request, the busy marks, the messages and opens the chat
      try { await page.call(w, ctx.name); return { ok: true }; } catch (e) { return { ok: false, error: (e && e.message) || 'Could not start.' }; }
    }
    const r = await send(ctx, 'POST', '/api/agents/' + encodeURIComponent(ctx.name) + (kind === 'build' ? '/build-team' : '/optimize-team'), {});
    if (!r.ok) return { ok: false, error: r.error || (kind === 'build' ? 'Could not start building a team.' : 'Could not start the review.') };
    const d = r.data || {};
    openChatOf(ctx, kind === 'build' ? d.lead : d.reviewer);
    return { ok: true };
  }
  const BUILD = {
    visible: (agent, ctx) => isAdmin(ctx) && isMainOf(agent, ctx) && !hasTeamOf(agent, ctx),
    live: (agent, ctx) => isAdmin(ctx),
    desc: 'Asks the lead to suggest a team for this main agent. The proposal arrives in the lead\'s chat.',
    get: () => ({ value: '', display: 'Build team' }),
    control: { type: 'action' },
    save: (agent, value, ctx) => startTeamWork(ctx, 'build'),
  };
  const OPTIMIZE = {
    visible: (agent, ctx) => isAdmin(ctx) && isMainOf(agent, ctx) && hasTeamOf(agent, ctx),
    live: (agent, ctx) => isAdmin(ctx),
    desc: (agent, ctx) => {
      const e = estimateOf(ctx);
      const sub = e ? 'reads ' + (Number(e.days) || 30) + ' days: ' + (Number(e.turns) || 0) + ' turns, ' + (Number(e.handOffs) || 0) + ' hand-offs' : 'reads the last 30 days';
      return 'Asks a reviewer to read the last 30 days of this team\'s work and suggest changes; ' + sub + '.';
    },
    get: () => ({ value: '', display: 'Optimize team' }),
    control: { type: 'action' },
    save: (agent, value, ctx) => startTeamWork(ctx, 'optimize'),
  };

  // ── Role and team ────────────────────────────────────────────────────────────────────────────────────────────
  const CATEGORIES = [{ value: 'primary', label: 'Primary agent' }, { value: 'specialist', label: 'Domain specialist' }, { value: 'worker', label: 'Worker agent' }];
  const agentChoices = (ctx, noneLabel) => {
    const out = [{ value: '', label: noneLabel }];
    for (const a of (ctx.agents || [])) if (a && a.name && a.name !== ctx.name) out.push({ value: a.name, label: a.display || a.name });
    return out;
  };
  /** "Reports to" choices: Nobody, then only the agents this one may report to (lib/ui-reports-to.js: no loops, not itself, same owner, at most three levels).
   *  The boss it has now stays in the list even when the rules would no longer allow it, so the select shows the truth. Without the shared file: every other agent. */
  const bossChoices = (agent, ctx) => {
    let R = ctx && ctx.win && ctx.win.hubReportsTo;
    if (!R) { try { if (nodeRequire) R = nodeRequire('./ui-reports-to.js'); } catch { R = null; } }
    if (!R || typeof R.possibleBosses !== 'function') return isOwn(ctx) ? agentChoices(ctx, 'Nobody').filter((o) => o.value === '' || ((ctx.agents || []).find((a) => a && a.name === o.value) || {}).owner === (ctx.me && ctx.me.user && ctx.me.user.id)) : agentChoices(ctx, 'Nobody');
    const admin = ctx.me && ctx.me.isAdmin === true ? ctx.me : null;
    const me = typeof R.adminIdsFor === 'function' ? (admin ? R.adminIdsFor(ctx.agents || [], admin) : []) : (admin && admin.user && admin.user.id != null ? [String(admin.user.id)] : []);
    const out = [{ value: '', label: typeof R.nobodyLabel === 'function' ? R.nobodyLabel(ctx.name, ctx.agents || []) : 'Nobody' }];
    const mineOnly = isOwn(ctx) ? new Set((ctx.agents || []).filter((a) => a && a.owner != null && ctx.me && ctx.me.user && String(a.owner) === String(ctx.me.user.id)).map((a) => a.name)) : null;   // full control: only their own agents
    for (const b of R.possibleBosses(ctx.name, ctx.agents || [], me)) if (!mineOnly || mineOnly.has(b.name)) out.push({ value: b.name, label: b.label });
    const now = str(agent && agent.reportsTo);
    if (now && !out.some((o) => o.value === now)) { const x = (ctx.agents || []).find((a) => a && a.name === now); out.push({ value: now, label: (x && x.display) || now }); }
    return out;
  };
  const userLabel = (u) => str(u.name || u.login || u.id) + (u.disabled ? ' (disabled)' : '');
  const RENAME_RE = /[^a-z0-9_-]/g;
  async function renameTo(agent, value, ctx) {
    const next = str(value).trim().toLowerCase().replace(RENAME_RE, '');
    if (!next) return { ok: false, error: 'The short name can not be empty.' };
    if (next === ctx.name) return { ok: false, error: 'That is the current short name.' };
    if (!(await askYesNo(ctx, 'Rename agent "' + ctx.name + '" to "' + next + '"?  This renames the workspace folder, conversation file, and config entry.', 'agentRename', 'Rename'))) return { ok: true };
    const r = await send(ctx, 'POST', '/api/agents/rename', { oldName: ctx.name, newName: next });
    if (!r.ok) return { ok: false, error: r.error };
    // The card was open on the old name: reopen it on the new one, at this row.
    if (typeof ctx.open === 'function') { try { await ctx.open(next, { row: 'OPT-0001' }); } catch { /* the page's own list follows */ } }
    return { ok: true };
  }
  async function deleteAgent(agent, value, ctx) {
    const r = await send(ctx, 'DELETE', '/api/agents/' + encodeURIComponent(ctx.name));
    return r.ok ? { ok: true } : { ok: false, error: r.error };
  }

  const ROWS = {
    // ── Basics ──
    'OPT-0047': MODEL,
    'OPT-0057': EFFORT,
    'OPT-0168': NOTIFY,
    'OPT-0023': VOICE,
    'OPT-0063': CALL,
    'OPT-0169': kindRow('questions', 'Questions'),
    'OPT-0170': kindRow('requested', 'Requests you made'),
    'OPT-0171': kindRow('other', 'Everything else'),
    // voice details (under More, shown once "Its own voice" is chosen)
    'OPT-0022': ownRow({
      get: (agent) => { const v = voiceOf(agent).stt || 'local'; return { value: v, display: v === 'local' ? 'This computer (free)' : (ENGINE_NAMES[v] || v) }; },
      control: { type: 'select', options: (agent, ctx) => (isOwn(ctx) ? LOCAL_ONLY : [{ value: 'local', label: 'This computer (free)' }, { value: 'openai', label: 'OpenAI' }, { value: 'google', label: 'Google' }]) },
      save: (agent, value, ctx) => saveVoice(agent, { stt: value }, ctx),
    }, 'OPT-0022'),
    'OPT-0024': ownRow({
      label: 'Speaks with',
      get: (agent) => { const v = cloudValue(agent); return { value: v, display: v === 'local' ? 'This computer (free)' : (v === 'elevenlabs' ? 'ElevenLabs' : v.replace(':', ' · ')) }; },
      control: { type: 'select', options: (agent, ctx) => {
        if (isOwn(ctx)) return LOCAL_ONLY;   // a cloud voice costs money and sends the words away: an admin's choice
        const out = [{ value: 'local', label: 'This computer (free)' }];
        for (const e of ['openai', 'google']) for (const v of CLOUD_VOICES[e]) out.push({ value: e + ':' + v, label: ENGINE_NAMES[e] + ' · ' + v });
        if (voiceOf(agent).tts === 'elevenlabs') out.push({ value: 'elevenlabs', label: 'ElevenLabs (voice ID below)' });
        return out;
      } },
      save: (agent, value, ctx) => {
        if (value === 'elevenlabs') return { ok: true };
        if (value === 'local') return saveVoice(agent, { tts: 'local' }, ctx);
        const [engine, voice] = String(value).split(':');
        return saveVoice(agent, { tts: engine, cloudVoice: voice }, ctx);
      },
    }, 'OPT-0024'),
    'OPT-0025': ownRow({
      get: (agent) => ({ value: voiceOf(agent).tts === 'elevenlabs' ? str(voiceOf(agent).cloudVoice) : '', display: voiceOf(agent).tts === 'elevenlabs' ? str(voiceOf(agent).cloudVoice) : '' }),
      control: { type: 'text', max: 40 },
      save: (agent, value, ctx) => {
        const id = str(value).trim();
        if (!id) return voiceOf(agent).tts === 'elevenlabs' ? saveVoice(agent, { tts: 'local' }, ctx) : { ok: true };
        return saveVoice(agent, { tts: 'elevenlabs', cloudVoice: id }, ctx);
      },
    }),
    'OPT-0026': ownRow({
      get: (agent, ctx) => { voicesOf(ctx); const v = voiceOf(agent).voice || ''; const d = voicesOf(ctx); const hit = d && d.voices.find((x) => x.id === v); return { value: v, display: v ? ((hit && (hit.label || hit.id)) || v) : 'Hub default' }; },
      control: { type: 'select', options: (agent, ctx) => {
        const d = voicesOf(ctx); const out = [{ value: '', label: 'Maestro default' }];
        const cur = voiceOf(agent).voice || '';
        const list = d ? d.voices : [];
        if (cur && !list.some((x) => x.id === cur)) out.push({ value: cur, label: cur });
        for (const v of list) out.push({ value: v.id, label: v.label || v.id });
        return out;
      } },
      save: (agent, value, ctx) => saveVoice(agent, { voice: value }, ctx),
    }, 'OPT-0026'),
    // call timing
    'OPT-0028': {
      live: (agent, ctx) => isAdmin(ctx),
      get: (agent) => { const m = vdMode(agent); return { value: m, display: m === 'none' ? 'Each device decides' : (m === 'patient' ? 'Patient' : 'Custom'), isDefault: m === 'none' }; },
      control: { type: 'select', options: () => [{ value: 'none', label: 'Each device decides' }, { value: 'patient', label: 'Patient' }, { value: 'custom', label: 'Custom' }] },
      save: async (agent, value, ctx) => {
        if (value === 'none') return ctx.patch({ voiceDefaults: null });
        if (value === 'patient') return ctx.patch({ voiceDefaults: { preset: 'patient' } });
        // Custom: the preset name goes (null) and the four numbers are set; they are read from the hub now, so a number another device just set stays
        const f = await freshOf(agent, ctx);
        if (f.error) return { ok: false, error: f.error };
        return ctx.patch({ voiceDefaults: Object.assign({ preset: null }, customTiming(f.agent)) });
      },
      resetDefault: (agent, ctx) => ctx.patch({ voiceDefaults: null }),
    },
    'OPT-0029': vdChoice('endPause', 'Pause before it answers', END_PAUSES),
    'OPT-0030': vdChoice('continueWait', 'Wait if I pause', CONTINUE_WAITS),
    'OPT-0031': vdNumber('interruptSensitivity', 'How easily it is interrupted (0-100)', { min: 0, max: 100, step: 5, whole: true }),
    'OPT-0032': vdNumber('voiceSpeed', 'Voice speed', { min: 0.75, max: 1.5, step: 0.05, multipleOf: 0.05 }),
    // recordings (the route: the owner only)
    'OPT-0033': recRow('keep', { type: 'toggle' }),
    'OPT-0035': recRow('consentLine', { type: 'text', max: 400 }),
    'OPT-0036': recRow('announce', { type: 'select', options: () => [{ value: 'first', label: 'First call with each person' }, { value: 'every', label: 'Every call' }, { value: 'never', label: 'Never' }] }),
    'OPT-0037': recRow('keepReplies', { type: 'toggle' }),
    'OPT-0038': recRow('mic', { type: 'select', options: () => [{ value: 'processed', label: 'Processed (clearer on a speakerphone)' }, { value: 'unprocessed', label: 'Unprocessed (best for a future voice model; use a headset or a quiet room)' }] }),
    // model extras
    'OPT-0049': toggleRow('modelPinned', { live: (agent, ctx) => isAdmin(ctx) }),
    'OPT-0051': toggleRow('autoModel', { live: (agent, ctx) => isAdmin(ctx) }),
    'OPT-0052': {
      visible: (agent) => !!agent.autoModel,
      get: (agent) => ({ value: Array.isArray(agent.autoModelAllowedModels) ? agent.autoModelAllowedModels : [], display: Array.isArray(agent.autoModelAllowedModels) && agent.autoModelAllowedModels.length ? agent.autoModelAllowedModels.join(', ') : 'All models', isDefault: !Array.isArray(agent.autoModelAllowedModels) || !agent.autoModelAllowedModels.length }),
      control: { type: 'list' },
      save: (agent, value, ctx) => ctx.patch({ autoModelAllowedModels: Array.isArray(value) && value.length ? value : null }),
      resetDefault: (agent, ctx) => ctx.patch({ autoModelAllowedModels: null }),
    },
    'OPT-0058': {
      visible: (agent) => Array.isArray(agent.tierOptions) && agent.tierOptions.length > 1,
      desc: (agent, ctx) => {
        if (isOwn(ctx)) return 'Fast answers sooner and costs more; Economy costs less but an answer can take longer. If the provider cannot offer the chosen speed, the answer runs on Standard and says so.';   // per provider, as the old agent page said it: Economy exists (API routes), Fast only (a ChatGPT-plan model), and Gemini's busy-time note
        const opts = Array.isArray(agent.tierOptions) ? agent.tierOptions : [];
        let t = opts.includes('economy')
          ? 'Fast answers sooner for about twice the price; Economy costs half but an answer can take minutes. If the provider cannot offer the chosen speed, the answer runs on Standard and says so. Admins only; members\' turns always run on Standard. The cost record follows the tier the provider reports.'
          : 'Fast answers sooner and uses 2 to 2.5 times as much of the ChatGPT plan. If it is not available, the answer runs on Standard and says so. Admins only; members\' turns always run on Standard.';
        if (opts.includes('economy') && /^google\//.test(String(agent.model || ''))) t += ' Gemini may often run Economy requests at Standard when it is busy.';
        return t;
      },
      get: (agent) => { const saved = str(agent.tier) || 'standard'; const v = Array.isArray(agent.tierOptions) && !agent.tierOptions.includes(saved) ? 'standard' : saved; return { value: v, display: (agent.tierLabels && agent.tierLabels[v]) || v }; },
      control: { type: 'select', options: (agent) => (agent.tierOptions || []).map((v) => ({ value: v, label: (agent.tierLabels && agent.tierLabels[v]) || v })) },
      save: (agent, value, ctx) => ctx.patch({ tier: value }),
    },
    'OPT-0050': TEST,
    'OPT-0048': OFFER,
    'OPT-0034': RECORDINGS_WHO,
    'OPT-0039': STORAGE,
    'OPT-0138': BUILD,
    'OPT-0139': OPTIMIZE,
    'OPT-0066': {
      members: () => true,
      get: (agent) => ({ value: agent.maxOutputTokens || '', display: agent.maxOutputTokens ? str(agent.maxOutputTokens) : 'Default', isDefault: !agent.maxOutputTokens }),
      control: { type: 'number', min: 100, max: 128000, step: 100 },
      save: (agent, value, ctx) => ctx.patch({ maxOutputTokens: value }),
      resetDefault: (agent, ctx) => ctx.patch({ maxOutputTokens: null }),
    },
    'OPT-0075': modelPickRow('minModel', 'No limit'),
    'OPT-0076': modelPickRow('fallbackModel', "Your Maestro's usual substitute", { none: true }),
    // ── Role and team ──
    'OPT-0001': {
      label: 'Short name',
      get: (agent) => ({ value: agent.name, display: agent.name }),
      control: { type: 'text', max: 64 },
      save: renameTo,
    },
    'OPT-0002': {
      get: (agent) => ({ value: str(agent.display), display: str(agent.display) }),
      control: { type: 'text', max: 60 },
      save: async (agent, value, ctx) => {
        const display = str(value).trim();
        if (!display) return { ok: false, error: 'The name can not be empty.' };
        const r = await send(ctx, 'POST', '/api/agents/' + encodeURIComponent(ctx.name) + '/display', { display });
        return r.ok ? { ok: true } : { ok: false, error: r.error };
      },
    },
    'OPT-0003': {
      get: (agent) => { const v = str(agent.category) || 'specialist'; const o = CATEGORIES.find((c) => c.value === v); return { value: v, display: o ? o.label : v }; },
      // a member with full control: a main agent or a specialist (the hub refuses the rest); the kind it has now stays in the list
      control: { type: 'select', options: (agent, ctx) => (isOwn(ctx) ? CATEGORIES.filter((c) => c.value !== 'worker' || str(agent && agent.category) === 'worker') : CATEGORIES) },
      save: (agent, value, ctx) => ctx.patch({ category: value }),
      summary: (agent, ctx) => card.roleLine(agent, ctx.agents),
    },
    'OPT-0004': toggleRow('lead'),
    'OPT-0006': {
      live: (agent, ctx) => isAdmin(ctx) && !!usersOf(ctx),
      get: (agent, ctx) => { const d = usersOf(ctx); const u = d && d.users.find((x) => String(x.id) === String(agent.owner)); return { value: agent.owner ? String(agent.owner) : '', display: agent.owner ? (u ? userLabel(u) : String(agent.owner)) : 'Infrastructure (no owner)' }; },
      control: { type: 'select', options: (agent, ctx) => {
        const d = usersOf(ctx); const out = [{ value: '', label: 'Infrastructure (no owner)' }];
        const list = d ? d.users : [];
        if (agent.owner && !list.some((u) => String(u.id) === String(agent.owner))) out.push({ value: String(agent.owner), label: String(agent.owner) });
        for (const u of list) out.push({ value: String(u.id), label: userLabel(u) });
        return out;
      } },
      save: (agent, value, ctx) => ctx.patch({ owner: value || null }),
    },
    'OPT-0007': {
      live: (agent, ctx) => isAdmin(ctx) && !!usersOf(ctx),
      get: (agent, ctx) => { const d = usersOf(ctx); const ids = Array.isArray(agent.sharedWith) ? agent.sharedWith.map(String) : []; const names = ids.map((id) => { const u = d && d.users.find((x) => String(x.id) === id); return u ? userLabel(u) : id; }); return { value: ids, display: names.length ? names.join(', ') : 'Nobody' }; },
      control: {
        type: 'custom',
        build: ({ mk, agent, ctx, got, label, send: go }) => {
          const d = usersOf(ctx);
          const wrap = mk('div', 'ac-checks'); wrap.setAttribute('role', 'group'); wrap.setAttribute('aria-label', label);
          const ids = Array.isArray(got.value) ? got.value.map(String) : [];
          const boxes = [];
          for (const u of (d ? d.users : [])) {
            const isOwner = agent.owner != null && String(agent.owner) === String(u.id);
            const row = mk('label', 'ac-check');
            const cb = mk('input', ''); cb.setAttribute('type', 'checkbox'); cb.setAttribute('value', String(u.id)); cb.checked = ids.includes(String(u.id));
            if (isOwner) { cb.disabled = true; cb.setAttribute('disabled', ''); }
            row.appendChild(cb); row.appendChild(mk('span', '', userLabel(u) + (isOwner ? ', the owner' : '')));
            cb.addEventListener('change', () => go(boxes.filter((b) => b.checked).map((b) => b.getAttribute('value'))));
            boxes.push(cb); wrap.appendChild(row);
          }
          if (!boxes.length) wrap.appendChild(mk('span', 'ac-value', ids.length ? ids.join(', ') : 'Nobody'));
          return wrap;
        },
      },
      save: (agent, value, ctx) => ctx.patch({ sharedWith: Array.isArray(value) ? value : [] }),
    },
    'OPT-0045': {
      get: (agent) => ({ value: str(agent.icon), display: str(agent.icon) }),
      control: { type: 'text', max: 8 },
      save: async (agent, value, ctx) => {
        const r = await send(ctx, 'POST', '/api/agents/' + encodeURIComponent(ctx.name) + '/icon', { icon: str(value).trim() });   // empty = made automatically
        return r.ok ? { ok: true } : { ok: false, error: r.error };
      },
    },
    'OPT-0059': {
      get: (agent) => { const v = str(agent.teamGuidance) || 'inherit'; return { value: v, display: v === 'inherit' ? 'Use the setting for your whole Maestro' : (v === 'on' ? 'On' : 'Off'), isDefault: v === 'inherit' }; },
      control: { type: 'select', options: () => [{ value: 'inherit', label: 'Use the setting for your whole Maestro' }, { value: 'on', label: 'On' }, { value: 'off', label: 'Off' }] },
      save: (agent, value, ctx) => ctx.patch({ teamGuidance: value }),
      resetDefault: (agent, ctx) => ctx.patch({ teamGuidance: 'inherit' }),
    },
    'OPT-0060': {
      get: (agent) => { const v = str(agent.teamRole); return { value: v, display: v === 'worker' ? 'Worker' : (v === 'challenger' ? 'Challenger' : 'None') }; },
      control: { type: 'select', options: () => [{ value: '', label: 'None' }, { value: 'worker', label: 'Worker' }, { value: 'challenger', label: 'Challenger' }] },
      save: (agent, value, ctx) => ctx.patch({ teamRole: value }),
    },
    'OPT-0061': {
      get: (agent) => ({ value: str(agent.buildPartner), display: str(agent.buildPartner) || 'None' }),
      control: { type: 'select', options: (agent, ctx) => agentChoices(ctx, 'None') },
      save: (agent, value, ctx) => ctx.patch({ buildPartner: value }),
    },
    'OPT-0062': {
      live: (agent, ctx) => mayEdit(ctx) && agent.category !== 'primary',
      get: (agent, ctx) => { const b = (ctx.agents || []).find((a) => a && a.name === agent.reportsTo); return { value: str(agent.reportsTo), display: agent.reportsTo ? ((b && b.display) || agent.reportsTo) : (agent.category === 'primary' ? displayOf(agent) + ' is a primary agent and takes its work from you.' : 'Nobody') }; },
      whyNot: (agent) => (agent.category === 'primary' ? '' : undefined),   // undefined: the card's own "change it elsewhere" line
      desc: 'Who this agent takes work from and appears under in Teams. A main agent you talk to usually reports to nobody.',
      control: { type: 'select', options: (agent, ctx) => bossChoices(agent, ctx) },   // the first row of the card (it is drawn in Basics: lib/ui-agent-card.js CARD_SECTION_OF); the same list as the Teams view's Change picker
      save: (agent, value, ctx) => ctx.patch({ reportsTo: value }),
    },
    'OPT-0074': { bottom: true, label: 'Remove this agent', confirm: (agent) => deleteQuestion(agent), confirmKey: 'agentRemove', confirmYes: 'Remove it', confirmDanger: true, control: { type: 'action' }, get: () => ({ value: '', display: 'Remove this agent' }), save: deleteAgent },
  };
  // ── Your lead (a member with full control, on an agent of their own): POST /api/my-agents/lead { agent } ──
  const isLeadOf = (agent, ctx) => {
    if (!agent) return false;
    const l = ctx && ctx.me && ctx.me.control ? ctx.me.control.lead : null;
    return l ? l === agent.name : agent.personalLead === true;   // /api/me says which agent; the record's own mark when it does not
  };
  ROWS['OWN-LEAD'] = {
    label: (agent, ctx) => (isLeadOf(agent, ctx) ? 'Your lead' : 'Lead agent'),
    visible: (agent, ctx) => isOwn(ctx) && agent.isolated !== true && agent.lead !== true,
    desc: (agent, ctx) => (isLeadOf(agent, ctx) ? str(displayOf(agent)) + ' is the agent you talk to first and the one that can set up your other agents.' : 'Your lead is the agent you talk to first. It can help you set up your other agents.'),
    get: (agent, ctx) => ({ value: isLeadOf(agent, ctx), display: isLeadOf(agent, ctx) ? 'Your lead' : 'Make this my lead' }),
    control: {
      type: 'custom',
      build: ({ mk, got, label, send: go, busy }) => {
        if (got.value) return mk('span', 'ac-value', 'Your lead');
        const b = mk('button', 'ac-action', 'Make this my lead'); b.setAttribute('type', 'button'); b.setAttribute('aria-label', 'Make this my lead');
        b.addEventListener('click', () => { if (!b.disabled) go(true); });
        return b;
      },
    },
    save: async (agent, value, ctx) => {
      const r = await send(ctx, 'POST', '/api/my-agents/lead', { agent: ctx.name });
      if (!r.ok) return { ok: false, error: r.error };
      if (ctx.me && ctx.me.control) ctx.me.control.lead = ctx.name;   // the next draw (and the other cards) say "Your lead" at once
      return { ok: true };
    },
    summary: (agent, ctx) => (isLeadOf(agent, ctx) ? 'your lead' : ''),
  };
  // ── Schedules (a member with full control, on an agent of their own): GET/POST /api/my-agents/schedules ──
  // The list, Pause or Resume, Delete (after a confirm card) and "Add a schedule" are one custom control. What is typed stays in
  // `schedDraft` (per agent), so a redraw of the card never loses it. Everything is set with textContent; the fields are full width.
  const schedDraft = new Map();   // agent name -> { open, when, prompt, label, error, busy }
  const draftOf = (name) => { let d = schedDraft.get(name); if (!d) { d = { open: false, when: '', prompt: '', label: '', error: '', busy: false }; schedDraft.set(name, d); } return d; };
  const schedulesOf = (ctx) => lazy(ctx, 'sched:' + ctx.name, () => getJson(ctx, '/api/my-agents/schedules?agent=' + encodeURIComponent(ctx.name)).then((d) => ({ tasks: Array.isArray(d && d.tasks) ? d.tasks : [] })), 20000);
  async function reloadSchedules(ctx) {
    try { const d = await getJson(ctx, '/api/my-agents/schedules?agent=' + encodeURIComponent(ctx.name)); setLazy(ctx, 'sched:' + ctx.name, { tasks: Array.isArray(d && d.tasks) ? d.tasks : [] }); } catch { /* the next draw asks again */ }
    try { if (ctx.refresh) ctx.refresh(); } catch { /* the card is gone */ }
  }
  async function scheduleDo(ctx, body) {
    const d = draftOf(ctx.name);
    if (d.busy) return { ok: false };
    d.busy = true; d.error = '';
    try {
      const r = await send(ctx, 'POST', '/api/my-agents/schedules', Object.assign({ agent: ctx.name }, body));
      if (!r.ok) d.error = r.error || SAVE_FAILED;
      return r;
    } finally { d.busy = false; await reloadSchedules(ctx); }
  }
  const FULL_WIDTH = 'width:100%;box-sizing:border-box;max-width:100%;';
  function buildSchedules({ mk, ctx }) {
    const d = draftOf(ctx.name), data = schedulesOf(ctx);
    const box = mk('div', 'ac-sched'); box.setAttribute('style', FULL_WIDTH);
    if (!data) { box.appendChild(mk('span', 'ac-value', 'Checking…')); return box; }
    if (!data.tasks.length) box.appendChild(mk('div', 'ac-note', 'No schedules yet.'));
    for (const t of data.tasks) {
      const item = mk('div', 'ac-sched-item'); item.setAttribute('data-sched', str(t.id)); item.setAttribute('style', FULL_WIDTH + 'margin:6px 0;');
      item.appendChild(mk('div', 'ac-label', str(t.label)));
      const paused = t.status === 'paused';
      item.appendChild(mk('div', 'ac-note', str(t.when) + ' · ' + (paused ? 'Paused' : (t.nextRunLocal ? 'Next: ' + str(t.nextRunLocal) : 'No run planned'))));
      if (t.fixed) item.appendChild(mk('div', 'ac-note', 'An admin made this schedule.'));
      else {
        const pr = mk('button', 'ac-action', paused ? 'Resume' : 'Pause'); pr.setAttribute('type', 'button'); pr.setAttribute('aria-label', (paused ? 'Resume ' : 'Pause ') + str(t.label));
        pr.addEventListener('click', () => { if (!d.busy) scheduleDo(ctx, { op: paused ? 'resume' : 'pause', id: t.id }); });
        const del = mk('button', 'ac-action', 'Delete'); del.setAttribute('type', 'button'); del.setAttribute('aria-label', 'Delete ' + str(t.label));
        del.addEventListener('click', async () => {
          if (d.busy) return;
          if (!(await askYesNo(ctx, 'Delete the schedule "' + str(t.label) + '"? It will not run again.', 'agentScheduleDelete', 'Delete it'))) return;
          scheduleDo(ctx, { op: 'delete', id: t.id });
        });
        item.appendChild(pr); item.appendChild(del);
      }
      box.appendChild(item);
    }
    if (!d.open) {
      const add = mk('button', 'ac-action', 'Add a schedule'); add.setAttribute('type', 'button');
      add.addEventListener('click', () => { d.open = true; d.error = ''; try { ctx.refresh(); } catch { /* gone */ } });
      box.appendChild(add);
    } else {
      const form = mk('div', 'ac-sched-form'); form.setAttribute('style', FULL_WIDTH);
      const field = (tag, key, label, placeholder) => {
        form.appendChild(mk('div', 'ac-note', label));
        const el = mk(tag, 'ac-input'); el.setAttribute('aria-label', label); el.setAttribute('style', FULL_WIDTH);
        if (placeholder) el.setAttribute('placeholder', placeholder);
        if (tag === 'input') el.setAttribute('type', 'text'); else el.setAttribute('rows', '3');
        el.value = d[key];
        el.addEventListener('input', () => { d[key] = el.value; });
        el.addEventListener('change', () => { d[key] = el.value; });
        form.appendChild(el);
      };
      field('input', 'when', 'When', 'every day at 8:00 am');
      field('textarea', 'prompt', 'What should it do?', '');
      field('input', 'label', 'Name (optional)', '');
      const ok = mk('button', 'ac-action', 'Add'); ok.setAttribute('type', 'button');
      ok.addEventListener('click', async () => {
        if (d.busy) return;
        const r = await scheduleDo(ctx, { op: 'create', when: d.when, prompt: d.prompt, label: d.label });
        if (r && r.ok) { d.open = false; d.when = ''; d.prompt = ''; d.label = ''; try { ctx.refresh(); } catch { /* gone */ } }
      });
      const cancel = mk('button', 'ac-action', 'Cancel'); cancel.setAttribute('type', 'button');
      cancel.addEventListener('click', () => { d.open = false; d.error = ''; try { ctx.refresh(); } catch { /* gone */ } });
      form.appendChild(ok); form.appendChild(cancel);
      box.appendChild(form);
    }
    if (d.error) { const e = mk('div', 'ac-error', d.error); e.setAttribute('role', 'alert'); box.appendChild(e); }
    return box;
  }
  ROWS['OWN-SCHED'] = {
    label: 'Schedules',
    visible: (agent, ctx) => isOwn(ctx),
    desc: (agent) => 'Things ' + displayOf(agent) + ' does by itself at a set time.',
    get: (agent, ctx) => { const s = schedulesOf(ctx); return { value: s ? s.tasks.length : null, display: s ? (s.tasks.length ? String(s.tasks.length) : 'None') : 'Checking…' }; },
    control: { type: 'custom', build: (o) => buildSchedules(o) },
    save: async () => ({ ok: true }),
    summary: (agent, ctx) => { const s = schedulesOf(ctx); return s && s.tasks.length ? s.tasks.length + (s.tasks.length === 1 ? ' schedule' : ' schedules') : ''; },
  };
  // Records whose control lives elsewhere (a chip, another phone screen, a per-device value) or repeats a row above: not drawn on the card.
  for (const id of ['OPT-0817', 'OPT-0827', 'OPT-0885', 'OPT-0046', 'OPT-0137', 'OPT-0142', 'OPT-0143', 'OPT-0140', 'OPT-0178', 'OPT-0219', 'OPT-0475', 'OPT-0476', 'OPT-0477', 'OPT-0702', 'OPT-0826', 'OPT-0844', 'OPT-0866', 'OPT-0867', 'OPT-0868', 'OPT-0873', 'OPT-0878', 'OPT-0879', 'OPT-0880', 'OPT-1030', 'OPT-1040', 'OPT-1074', 'OPT-1075', 'OPT-1076', 'OPT-1077']) ROWS[id] = hidden;

  // ── Linked agents (shared by another install) and the "May ask linked agents" switch ─────────────────────────────────────────
  // LINKED_STUBS are card records the page adds itself (the hub's records file does not hold them): a linked agent's card shows only
  // 'Lives on <peer>' and, for admins, 'People who may use it'; a normal admin card gets 'May ask linked agents' in Access.
  const LINKED_STUBS = {
    lives: { id: 'LNK-LIVES', name: 'Lives on', home: 'Agent card > Basics', who: 'member', what: 'This agent belongs to another Maestro. Change it there.' },
    people: { id: 'LNK-PEOPLE', name: 'People who may use it', home: 'Agent card > Basics', who: 'admin', what: 'Who on this Maestro may chat with this linked agent. Admins always may.' },
    ask: { id: 'LNK-ASK', name: 'May ask linked agents', home: 'Agent card > Access', who: 'admin', what: 'Lets this agent, whose data stays on this computer, ask agents that other Maestros share with you. What it asks leaves this computer.' },
  };
  const isLinkedAgent = (agent) => !!agent && agent.virtual === 'linked';
  const peerOfAgent = (agent) => (agent && agent.linked && agent.linked.peer) || String((agent && agent.model) || '').replace(/^linked\//, '') || 'the other install';
  const keepsDataHere = (agent) => !!agent && (agent.keptOnBox === true || agent.isolated === true || agent.wallet === true || agent.type === 'wallet');
  /** The card's extra records for this agent: a linked agent gets only its two; a normal one the switch row when it keeps data here (admins only). */
  function linkedRecords(agent, admin) {
    if (isLinkedAgent(agent)) return admin ? [LINKED_STUBS.lives, LINKED_STUBS.people] : [LINKED_STUBS.lives];
    return admin && keepsDataHere(agent) ? [LINKED_STUBS.ask] : [];
  }
  const mayAskOf = (ctx) => lazy(ctx, 'mayAsk', () => getJson(ctx, '/api/net/linked-agents/may-ask').then((d) => {
    const list = d && Array.isArray(d.agents) ? d.agents : [];
    return { list: list.map(String) };
  }), 20000);
  /** The account check as a small dialog: password (and two-factor code), through lib/ui-step-up-card.js. run(given) -> { ok, status, error, stepUp };
   *  a 403 with stepUp keeps the dialog open with the error under the field; resolves { ok:true } done, { ok:true, declined:true } cancelled. */
  function accountDialog(ctx, run, thenText) {
    const doc = ctx && ctx.doc, win = ctx && ctx.win;
    const SU = win && win.hubStepUpCard;
    if (!doc || !doc.body || !SU) return Promise.resolve({ ok: false, error: 'This page cannot ask for your password here.' });
    return new Promise((resolve) => {
      const overlay = doc.createElement('div'); overlay.className = 'question-overlay'; overlay.setAttribute('data-linked-ask', '1'); overlay.setAttribute('role', 'dialog');
      const box = doc.createElement('div'); box.className = 'question-modal';
      const h = doc.createElement('h3'); h.textContent = 'Check it is you'; box.appendChild(h);
      const holder = doc.createElement('div'); box.appendChild(holder);
      try { SU.ensureStyle(doc); } catch { /* cosmetic */ }
      let busy = false;
      const done = (v) => { if (overlay.parentNode) overlay.parentNode.removeChild(overlay); resolve(v); };
      const confirm = doc.createElement('button'); confirm.setAttribute('type', 'button'); confirm.className = 'ac-action'; confirm.textContent = 'Confirm';
      const cancel = doc.createElement('button'); cancel.setAttribute('type', 'button'); cancel.className = 'ac-action'; cancel.textContent = 'Cancel';
      const go = async () => {
        if (busy) return;
        const given = check.read(); check.clear(); busy = true; confirm.disabled = true; check.showError('');
        const r = await run(given);
        busy = false; confirm.disabled = false;
        if (r && r.ok) return done({ ok: true, data: r.data });
        check.failed({ error: (r && r.error) || 'It could not be saved.', stepUp: !!(r && r.stepUp) });   // the dialog stays open, with the hub's sentence
      };
      const check = SU.mount(doc, holder, { totp: SU.totpOn(ctx.me), then: thenText || '', onSubmit: go });
      confirm.addEventListener('click', go);
      cancel.addEventListener('click', () => done({ ok: true, declined: true }));
      box.appendChild(confirm); box.appendChild(cancel); overlay.appendChild(box); doc.body.appendChild(overlay);
      check.focus();
    });
  }
  ROWS['LNK-LIVES'] = {
    get: (agent) => ({ value: peerOfAgent(agent), display: 'Lives on ' + peerOfAgent(agent) }),
    control: { type: 'readonly' },
    visible: (agent) => isLinkedAgent(agent),
  };
  ROWS['LNK-PEOPLE'] = {   // the same member picker as OPT-0007 (sharing), saved with POST /api/net/linked-agents/<name>/people
    visible: (agent, ctx) => isLinkedAgent(agent) && isAdmin(ctx),
    live: (agent, ctx) => isAdmin(ctx) && !!usersOf(ctx),
    get: (agent, ctx) => ROWS['OPT-0007'].get(agent, ctx),
    control: ROWS['OPT-0007'].control,
    save: async (agent, value, ctx) => {
      const r = await send(ctx, 'POST', '/api/net/linked-agents/' + encodeURIComponent(ctx.name) + '/people', { sharedWith: Array.isArray(value) ? value : [] });
      return r.ok ? { ok: true } : { ok: false, error: r.error };
    },
  };
  ROWS['LNK-ASK'] = {   // POST /api/agents/<name>/may-ask-linked { allow, password, code }: turning it ON asks for the account password
    visible: (agent, ctx) => !isLinkedAgent(agent) && isAdmin(ctx) && keepsDataHere(agent),
    get: (agent, ctx) => { const d = mayAskOf(ctx); const on = !!(d && d.list.includes(String(ctx.name || agent.name))); return { value: on, display: on ? 'On' : 'Off' }; },
    control: { type: 'toggle' },
    desc: (agent, ctx) => { const d = mayAskOf(ctx); return d && d.list.includes(String(ctx.name || agent.name)) ? 'On: it may ask the agents other Maestros share with you. What it asks leaves this computer.' : 'Off: it keeps to this computer and cannot ask linked agents.'; },
    save: async (agent, value, ctx) => {
      const allow = value === true;
      const name = String(ctx.name || agent.name);
      const url = '/api/agents/' + encodeURIComponent(name) + '/may-ask-linked';
      const remember = (data) => {
        const d = mayAskOf(ctx) || { list: [] };
        const list = data && Array.isArray(data.mayAskLinked) ? data.mayAskLinked.map(String) : d.list.filter((x) => x !== name).concat(allow ? [name] : []);
        setLazy(ctx, 'mayAsk', { list });
      };
      if (!allow) {   // turning it off needs no check
        const r = await send(ctx, 'POST', url, { allow: false });
        if (r.ok) remember(r.data);
        return r.ok ? { ok: true } : { ok: false, error: r.error };
      }
      const out = await accountDialog(ctx, async (given) => {
        const res = await card.request(ctx, url, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ allow: true, password: given.password, code: given.code }) });
        const j = (res && res.json) || {};
        if (res && res.ok && !(j.success === false || j.ok === false)) return { ok: true, data: j };
        return { ok: false, status: res && res.status, error: j.error || 'It could not be saved.', stepUp: j.stepUp === true || (res && res.status === 403) };
      }, 'Then ' + (agent.display || name) + ' may ask linked agents.');
      if (out.ok && !out.declined) remember(out.data);
      return out;
    },
    summary: (agent, ctx) => { const d = mayAskOf(ctx); return d && d.list.includes(String(ctx.name || agent.name)) ? 'may ask linked agents' : ''; },
  };
  if (card) card.registerMany({ 'LNK-LIVES': ROWS['LNK-LIVES'], 'LNK-PEOPLE': ROWS['LNK-PEOPLE'], 'LNK-ASK': ROWS['LNK-ASK'] });
  if (card && typeof card.setLinkedRecords === 'function') card.setLinkedRecords(linkedRecords);

  const FIRST_ROWS = {
    basics: ['OPT-0062', 'OPT-0047', 'OPT-0057', 'OPT-0168', 'OPT-0023', 'OPT-0063'],   // Reports to (the card's top row), Model, Thinking effort, Notifications, Voice, Call display
    role: ['OPT-0003', 'OPT-0060'],                                          // Role, Its job in the team (rename, owner, sharing: under More); Reports to moved to the top of Basics
  };
  if (card) { card.registerMany(ROWS); card.setFirstRows('basics', FIRST_ROWS.basics); card.setFirstRows('role', FIRST_ROWS.role); }

  /** For the tests: forget the "its own voice" marks (the lists are cached per fetch function). */
  function reset() { ownVoiceFlag.clear(); for (const s of samples.values()) sampleStop(s); samples.clear(); }
  return { ROWS, LINKED_STUBS, linkedRecords, FIRST_ROWS, effortLevels, effortOptions, notifyState, presetKinds, effectiveMode, hasOwnVoice, voiceBody, billingDisplay, modelName, PRESETS, EFFORT_WORDS, reset };
});
