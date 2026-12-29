'use strict';
// Tools load on demand (Part 1, lib/lazy-tools): the policy module on its own. No I/O, no install data: the module requires
// nothing and the test requires nothing but the module itself.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const LT = require('../lib/lazy-tools');

// The real names the hub offers (tools-by-size.md plus the rest found in lib/), used across the tests below.
const REAL = [
  'local_model', 'spawn_workers', 'deep_research', 'change_setting', 'addon_setup', 'hand_off', 'ask_user', 'disk_space',
  'behaviour_change', 'generate_image', 'figure_record', 'Grep', 'run_job', 'schedule_task', 'project', 'consult_agent',
  'model_offer', 'connector_access', 'feature_guide', 'team_set', 'request_tools', 'board_create', 'RestartHub', 'for_owner',
  'followups', 'board_members', 'recall', 'Read', 'create_task', 'board_post', 'WebSearch', 'WebFetch', 'Bash', 'board_read',
  'Edit', 'figure_lookup', 'request_agent', 'write_shared_memory', 'query_nvd_cves', 'query_osv', 'Write', 'write_memory',
  'Glob', 'comms_send', 'append_memory', 'compress_context', 'board_list', 'record_write', 'list_tasks',
  'voice_interrupt_reminder', 'hand_off_note', 'read_memory', 'lookup_function_selector', 'defi_llama_tvl_history',
  'defi_llama_protocol', 'team_usage', 'read_shared_memory', 'lookup_event_signature', 'job_status', 'recall_context',
  'defi_llama_hacks', 'hand_off_list', 'hand_off_cancel', 'list_scheduled_tasks', 'rename_me', 'defi_llama_search',
  'nist_pqc_status', 'read_session_notes', 'search_shared_memory', 'comms_channels', 'cancel_task', 'cancel_scheduled_task',
  'record_list', 'write_session_notes', 'job_cancel', 'list_agents', 'list_jobs', 'auth_http_status', 'auth_http_request',
  'create_agent', 'ask_back', 'wallet_status', 'mail_send', 'play_chime', 'approval_advice', 'net_share',
];

// Real-sized definitions (a real one is 200-7000 characters). The plan holds back only when the held tools' JSON
// is at least minSaved (3000 by default), so a pair of 2000-character definitions goes over it while a pair of
// 700-character ones stays under. Both sizes are exercised below.
const fn = (name) => ({ type: 'function', function: { name, description: 'x'.repeat(700), parameters: {} } });
const fnBig = (name) => ({ type: 'function', function: { name, description: 'x'.repeat(2000), parameters: {} } });

// ── bare ────────────────────────────────────────────────────────────────────

test('bare drops a leading mcp__<server>__ prefix', () => {
  assert.equal(LT.bare('mcp__acme__search'), 'search');
  assert.equal(LT.bare('mcp__agent-hub__job_status'), 'job_status');
  assert.equal(LT.bare('mcp__my_server__do_thing'), 'do_thing');   // server names may hold underscores
  assert.equal(LT.bare('search'), 'search');                       // no prefix: unchanged
  assert.equal(LT.bare('mcp__x__'), '');                           // a prefix with no tool part: nothing left
  assert.equal(LT.bare(null), '');
});

// ── isCore ──────────────────────────────────────────────────────────────────

test('CORE, TURN_TOOLS, the load tool and the ALWAYS_PREFIX are core', () => {
  for (const n of ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'WebSearch', 'WebFetch',
    'recall', 'recall_context', 'read_memory', 'append_memory', 'record_write',
    'consult_agent', 'hand_off', 'ask_user', 'run_job', 'write_shared_memory',
    'for_owner', 'ask_back', 'voice_interrupt_reminder', 'change_setting', 'request_additional_rounds',
    'request_tools', 'wallet_status', 'mail_send']) {
    assert.ok(LT.isCore(n), `${n} should be core`);
  }
  assert.ok(LT.isCore('mcp__agent-hub__Read'));                    // through the prefix
  assert.ok(LT.isCore('wallet_send_transaction'));
  assert.ok(LT.isCore('mail_draft'));
  assert.ok(!LT.isCore('job_status'));
  assert.ok(!LT.isCore('deep_research'));
  assert.ok(!LT.isCore('play_chime'));
});

// ── namedIn ─────────────────────────────────────────────────────────────────

test('namedIn: a name with an underscore counts when it stands alone', () => {
  const names = ['job_status', 'Read'];
  assert.deepEqual(LT.namedIn('call job_status now', names), ['job_status']);
  assert.deepEqual(LT.namedIn('my_job_status2', names), []);       // letters/digits/_ on either side: no hit
  assert.deepEqual(LT.namedIn('job_statusx', names), []);
  assert.deepEqual(LT.namedIn('xjob_status', names), []);
  assert.deepEqual(LT.namedIn('job_status, job_status', names), ['job_status']);   // the name once, however often it appears
  assert.deepEqual(LT.namedIn('use mcp__agent-hub__job_status', names), ['job_status']);  // an mcp prefix before it is fine
  assert.deepEqual(LT.namedIn('(job_status)', names), ['job_status']);             // punctuation is a boundary
});

test('namedIn: a name without an underscore counts only inside backticks', () => {
  const names = ['project', 'Read', 'followups'];
  assert.deepEqual(LT.namedIn('the project is on', names), []);     // ordinary word: no hit
  assert.deepEqual(LT.namedIn('use `project` for this', names), ['project']);
  assert.deepEqual(LT.namedIn('`Read` the file', names), ['Read']);
  assert.deepEqual(LT.namedIn('read the Read file', names), []);    // not in backticks
});

test('namedIn: not a string -> []', () => {
  assert.deepEqual(LT.namedIn(null, ['job_status']), []);
  assert.deepEqual(LT.namedIn(undefined, ['job_status']), []);
  assert.deepEqual(LT.namedIn(42, ['job_status']), []);
  assert.deepEqual(LT.namedIn({}, ['job_status']), []);
});

// ── upFront ─────────────────────────────────────────────────────────────────

test('upFront: core + named in texts + recent + extra, only names that are offered', () => {
  const names = ['Read', 'job_status', 'deep_research', 'spawn_workers', 'list_jobs'];
  const up = LT.upFront({ names, texts: ['the hub notice names job_status'], recent: ['list_jobs'], extra: ['mcp__agent-hub__spawn_workers', 'not_offered'] });
  assert.ok(up.has('Read'));                          // core
  assert.ok(up.has('job_status'));                    // named in the text
  assert.ok(up.has('list_jobs'));                     // recent
  assert.ok(up.has('spawn_workers'));                 // extra, through the prefix
  assert.ok(!up.has('deep_research'));                // neither named nor recent
  assert.ok(!up.has('not_offered'));                  // not offered on this turn
});

test('upFront: create_task brings schedule_task along; schedule_task alone brings nothing; an unoffered twin is not added', () => {
  const both = ['Read', 'create_task', 'schedule_task'];
  const up1 = LT.upFront({ names: both, texts: ['please create_task a reminder'] });
  assert.ok(up1.has('create_task'));
  assert.ok(up1.has('schedule_task'));            // brought along by create_task
  assert.ok(up1.has('Read'));                     // core
  // schedule_task named, create_task not offered: no bring-back in that direction.
  const up2 = LT.upFront({ names: ['Read', 'schedule_task'], texts: ['use schedule_task now'] });
  assert.ok(up2.has('schedule_task'));
  assert.ok(!up2.has('create_task'));
  // create_task offered, schedule_task not among the offered names: the twin is not added.
  const up3 = LT.upFront({ names: ['Read', 'create_task'], texts: ['create_task please'] });
  assert.ok(up3.has('create_task'));
  assert.ok(!up3.has('schedule_task'));
});

test('upFront: a tool named like an inherited object property (constructor, toString) is an ordinary tool', () => {
  const up = LT.upFront({ names: ['constructor', 'toString', 'create_task', 'schedule_task'], recent: ['constructor', 'toString', 'create_task'] });
  assert.deepEqual([...up].sort(), ['constructor', 'create_task', 'schedule_task', 'toString']);
});

// ── wallet_, hl_, mail_ and TURN_TOOLS are never held ────────────────────────────

test('wallet_, hl_, mail_ and TURN_TOOLS never held back, whatever the turn', () => {
  const names = ['wallet_status', 'wallet_swap', 'hl_order', 'hl_cancel', 'mail_send', 'mail_read', 'for_owner', 'ask_back',
    'voice_interrupt_reminder', 'change_setting', 'request_additional_rounds', 'job_status', 'deep_research'];
  // Over the threshold: job_status and deep_research are held; everything core/TURN_TOOLS stays visible.
  const p = LT.plan(names.map(fnBig), { texts: [], recent: [], extra: [] });
  const visibleNames = p.visible.map((t) => t.function.name);
  for (const n of ['wallet_status', 'wallet_swap', 'hl_order', 'hl_cancel', 'mail_send', 'mail_read', 'for_owner', 'ask_back',
    'voice_interrupt_reminder', 'change_setting', 'request_additional_rounds']) {
    assert.ok(visibleNames.includes(n), `${n} must be visible`);
  }
  assert.deepEqual(p.held.map((t) => t.function.name).sort(), ['deep_research', 'job_status']);
  // Under the threshold (the small fn definitions): nothing is held back, everything stays visible.
  const pSmall = LT.plan(names.map(fn), { texts: [], recent: [], extra: [] });
  assert.deepEqual(pSmall.held, []);
  assert.equal(pSmall.visible.length, names.length);
  // With a threshold the held JSON cannot reach: nothing is held back either.
  const pBig = LT.plan(names.map(fnBig), { texts: [], recent: [], extra: [], minSaved: 100000 });
  assert.deepEqual(pBig.held, []);
  assert.equal(pBig.visible.length, names.length);
});

// ── plan: order, one list, the load tool left out, the threshold ────────────

test('plan keeps the order, every tool in exactly one of visible/held, request_tools out of both', () => {
  const names = ['Bash', 'job_status', 'Read', 'deep_research', 'request_tools', 'play_chime', 'list_jobs'];
  const tools = names.map(fn);
  const p = LT.plan(tools, { texts: [], recent: [], extra: [] });
  assert.ok(!p.visible.some((t) => t.function.name === 'request_tools'));
  assert.ok(!p.held.some((t) => t.function.name === 'request_tools'));
  const all = [...p.visible, ...p.held].map((t) => t.function.name);
  assert.equal(all.length, names.length - 1);                       // request_tools left out
  assert.equal(new Set(all).size, all.length);                      // exactly one list each
  // Order kept within visible and within held.
  const orderOf = (list) => list.map((t) => names.indexOf(t.function.name));
  const vOrder = orderOf(p.visible);
  assert.deepEqual(vOrder, [...vOrder].sort((a, b) => a - b));
  const hOrder = orderOf(p.held);
  assert.deepEqual(hOrder, [...hOrder].sort((a, b) => a - b));
  assert.ok(p.visible.map((t) => t.function.name).includes('Bash'));
  assert.ok(p.visible.map((t) => t.function.name).includes('Read'));
  assert.ok(p.held.map((t) => t.function.name).includes('job_status'));
  assert.ok(p.held.map((t) => t.function.name).includes('deep_research'));
});

test('plan: { name } form works too', () => {
  // { name } with no definition: the held JSON is tiny, so minSaved: 0 forces the hold to show the form works.
  const p = LT.plan([{ name: 'Read' }, { name: 'job_status' }, { name: 'deep_research' }], { texts: [], recent: [], extra: [], minSaved: 0 });
  assert.deepEqual(p.visible.map((t) => t.name), ['Read']);
  assert.deepEqual(p.held.map((t) => t.name).sort(), ['deep_research', 'job_status']);
});

test('plan: the threshold - when the held tools are under minSaved nothing is held back', () => {
  const names = ['Read', 'job_status', 'deep_research'];
  // With the default minSaved (3000) the held pair IS held back (its JSON is over 3000 characters with these definitions).
  const p = LT.plan(names.map(fnBig), { texts: [], recent: [], extra: [] });
  assert.deepEqual(p.held.map((t) => t.function.name).sort(), ['deep_research', 'job_status']);
  assert.ok(p.groups.length > 0);
  // With the same names but small definitions the held JSON is under 3000: nothing is held back.
  const pSmall = LT.plan(names.map(fn), { texts: [], recent: [], extra: [] });
  assert.deepEqual(pSmall.held, []);
  assert.deepEqual(pSmall.groups, []);
  // With a minSaved over even the big JSON: nothing is held back, everything visible, no groups.
  const p2 = LT.plan(names.map(fnBig), { texts: [], recent: [], extra: [], minSaved: 100000 });
  assert.deepEqual(p2.held, []);
  assert.deepEqual(p2.groups, []);
  assert.deepEqual(p2.visible.map((t) => t.function.name), names);
  // request_tools is out of visible in both cases.
  const p3 = LT.plan([...names, 'request_tools'].map(fn), { texts: [], recent: [], extra: [], minSaved: 100000 });
  assert.ok(!p3.visible.some((t) => t.function.name === 'request_tools'));
});

// ── groups: first match wins, hand_off itself is not in hand_offs ───────────

test('every real tool name lands in one group only', () => {
  const groups = LT.plan(REAL.map(fn), { texts: [], recent: [], extra: [], minSaved: 0 });
  const counts = new Map();
  for (const g of groups.groups) for (const n of g.names) {
    counts.set(n, (counts.get(n) || 0) + 1);
  }
  for (const [n, c] of counts) assert.equal(c, 1, `${n} is in ${c} groups`);
  // Every held name is counted exactly once across all groups.
  const heldNames = groups.held.map((t) => LT.bare(t.function.name)).filter((n) => n !== 'request_tools');
  assert.equal(counts.size, heldNames.length);
  for (const n of heldNames) assert.ok(counts.has(n), `${n} missing from the groups`);
});

test('group membership: the fixed groups and their real names', () => {
  const expect = {
    memory: ['read_session_notes', 'write_session_notes', 'write_memory', 'read_shared_memory', 'search_shared_memory', 'record_list', 'compress_context'],
    agents: ['list_agents', 'spawn_workers', 'create_agent', 'request_agent', 'rename_me', 'team_usage', 'followups'],
    hand_offs: ['hand_off_note', 'hand_off_list', 'hand_off_cancel', 'project'],
    jobs: ['job_status', 'job_cancel', 'list_jobs'],
    schedule: ['schedule_task', 'list_scheduled_tasks', 'cancel_scheduled_task', 'create_task', 'list_tasks', 'cancel_task'],
    research: ['deep_research'],
    pictures: ['generate_image'],
    figures: ['figure_record', 'figure_lookup'],
    boards: ['board_create', 'board_members', 'board_post', 'board_read', 'board_list'],
    channels: ['comms_send', 'comms_channels'],
    browser: ['browser_open', 'browser_click'],
    setup: ['RestartHub', 'connector_access', 'behaviour_change', 'model_offer', 'team_plan', 'team_set', 'feature_guide', 'approval_advice', 'local_model', 'disk_space', 'addon_setup', 'net_share'],
    tiger_team: ['start_tiger_team', 'read_tiger_team_archive'],
    sounds: ['play_chime'],
    slack: ['slack_post'],
    gmail: ['google_workspace__search_gmail'],
    google_tasks: ['google_workspace__google_tasks_list'],
    github: ['github__list_issues'],
    jira: ['jira__get_issue'],
    playwright: ['playwright__click'],
    auth_http: ['auth_http_status', 'auth_http_request'],
    sequential_thinking: ['sequential_thinking__think'],
    security_research: ['defi_llama_protocol', 'defi_llama_tvl_history', 'defi_llama_hacks', 'defi_llama_search', 'query_nvd_cves', 'query_osv', 'nist_pqc_status'],
  };
  const p = LT.plan(Object.keys(expect).flatMap((g) => expect[g]).map(fn), { texts: [], recent: [], extra: [], minSaved: 0 });
  const byId = new Map(p.groups.map((g) => [g.id, g.names]));
  for (const [id, names] of Object.entries(expect)) {
    assert.deepEqual((byId.get(id) || []).slice().sort(), names.slice().sort(), `group ${id}`);
  }
  // hand_off itself is core (never held); it is NOT in hand_offs.
  assert.ok(!byId.get('hand_offs').includes('hand_off'));
});

test('groups come in GROUPS order', () => {
  const names = ['job_status', 'deep_research', 'job_cancel', 'generate_image', 'figure_lookup', 'play_chime'];
  const p = LT.plan(names.map(fn), { texts: [], recent: [], extra: [], minSaved: 0 });
  const ids = p.groups.map((g) => g.id);
  const order = ['jobs', 'research', 'pictures', 'figures', 'sounds'];
  assert.deepEqual(ids, order);
});

// ── connector-like names: mcp prefix groups, shared first words, other ─────

test('connector-like names: acme__search, acme__get and shop_list, shop_get, single_thing', () => {
  const p = LT.plan(['acme__search', 'acme__get', 'shop_list', 'shop_get', 'single_thing'].map(fn), { texts: [], recent: [], extra: [], minSaved: 0 });
  const byId = new Map(p.groups.map((g) => [g.id, g]));
  // acme__search / acme__get: no mcp__ prefix in these names, so they share the first word "acme" (>= 2) -> group "acme".
  assert.deepEqual(byId.get('acme').names, ['acme__search', 'acme__get']);
  assert.equal(byId.get('acme').about, 'other tools');
  // shop_list / shop_get: shared first word "shop" -> group "shop".
  assert.deepEqual(byId.get('shop').names, ['shop_list', 'shop_get']);
  // single_thing: only one held name starts with "single" -> other.
  assert.deepEqual(byId.get('other').names, ['single_thing']);
  assert.equal(byId.get('other').about, 'other tools');
});

test('an mcp__ prefix groups by the server part', () => {
  const p = LT.plan(['mcp__acme__search', 'mcp__acme__get', 'mcp__other__thing'].map(fn), { texts: [], recent: [], extra: [], minSaved: 0 });
  const byId = new Map(p.groups.map((g) => [g.id, g]));
  assert.deepEqual(byId.get('acme').names, ['search', 'get']);     // the bare names, grouped by the prefix
  assert.equal(byId.get('acme').about, 'other tools');
  assert.deepEqual(byId.get('other').names, ['thing']);
});

// ── loadToolDef: the description lists every held name or counts it ────────

test('loadToolDef lists every held name or counts it (14 a line, then "and N more")', () => {
  const names = Array.from({ length: 20 }, (_, i) => `tool_${i}`);
  const def = LT.loadToolDef([{ id: 'other', about: 'other tools', names }]);
  assert.equal(def.type, 'function');
  assert.equal(def.function.name, 'request_tools');
  const desc = def.function.description;
  assert.ok(desc.startsWith('Load more of your tools.'));
  assert.ok(desc.includes('\n\nHeld back, by group:\n'));
  // 14 listed, 6 counted: no name over the line limit is spelled out.
  for (let i = 0; i < 14; i++) assert.ok(desc.includes(`tool_${i}`), `tool_${i} listed`);
  assert.ok(desc.includes('and 6 more'));
  for (let i = 14; i < 20; i++) assert.ok(!desc.includes(`tool_${i}`), `tool_${i} must be counted, not listed`);
  // The parameters: categories and tools, neither required.
  assert.deepEqual(def.function.parameters.properties.categories.items, { type: 'string' });
  assert.deepEqual(def.function.parameters.properties.tools.items, { type: 'string' });
  assert.deepEqual(def.function.parameters.required, []);
});

test('loadToolDef: the plan\'s held names all appear in the description', () => {
  const p = LT.plan(REAL.map(fn), { texts: [], recent: [], extra: [], minSaved: 0 });
  const def = LT.loadToolDef(p.groups);
  const desc = def.function.description;
  for (const g of p.groups) {
    for (const n of g.names) {
      // Either listed, or the group counts "and N more" (then the counted ones need not appear).
      if (g.names.length <= 14) assert.ok(desc.includes(n), `${n} of ${g.id} must be listed`);
    }
  }
  // And every group line names its id and about.
  for (const g of p.groups) {
    assert.ok(desc.includes(`- ${g.id}: ${g.about} (`), `line for ${g.id}`);
  }
});

// ── resolve ─────────────────────────────────────────────────────────────────

const RESOLVE_GROUPS = [
  { id: 'jobs', about: 'background jobs: status, stop, list', names: ['job_status', 'job_cancel', 'list_jobs'] },
  { id: 'schedule', about: 'reminders and work for later or on a repeating schedule', names: ['schedule_task', 'create_task'] },
  { id: 'other', about: 'other tools', names: ['single_thing'] },
];

// Fixed GROUPS order decides the names: hand_offs comes before schedule, which comes before a dynamic group (Big).
const CASE_GROUPS = [
  { id: 'schedule', about: 'reminders', names: ['schedule_task', 'create_task'] },
  { id: 'hand_offs', about: 'hand-offs', names: ['hand_off_list', 'hand_off_note'] },
  { id: 'Big', about: 'big things', names: ['Big_Thing', 'BIG_Other'] },
];

test('resolve: group ids and tool names, in either field, any case, mcp prefixes', () => {
  let r = LT.resolve({ categories: ['jobs'] }, RESOLVE_GROUPS);
  assert.deepEqual(r.names, ['job_status', 'job_cancel', 'list_jobs']);
  assert.deepEqual(r.unknown, []);

  r = LT.resolve({ tools: ['JOB_CANCEL', 'mcp__agent-hub__job_status'] }, RESOLVE_GROUPS);
  assert.deepEqual(r.names.sort(), ['job_cancel', 'job_status']);
  assert.deepEqual(r.unknown, []);

  r = LT.resolve({ categories: 'jobs,schedule', tools: 'list_jobs' }, RESOLVE_GROUPS);
  assert.deepEqual(r.names.sort(), ['create_task', 'job_cancel', 'job_status', 'list_jobs', 'schedule_task']);
  assert.deepEqual(r.unknown, []);

  // Each name once: the same tool named twice.
  r = LT.resolve({ categories: ['jobs'], tools: ['job_status', 'list_jobs'] }, RESOLVE_GROUPS);
  assert.deepEqual(r.names, ['job_status', 'job_cancel', 'list_jobs']);
});

test('resolve: group ids in any case, names and order unchanged', () => {
  // "Schedule" in mixed case is the same group as "schedule".
  let r = LT.resolve({ categories: ['Schedule'] }, RESOLVE_GROUPS);
  assert.deepEqual(r.names, ['schedule_task', 'create_task']);
  assert.deepEqual(r.unknown, []);

  // A group id in capitals: asked for in capitals or in lower case.
  r = LT.resolve({ categories: ['HAND_OFFS'] }, CASE_GROUPS);
  assert.deepEqual(r.names, ['hand_off_list', 'hand_off_note']);
  assert.deepEqual(r.unknown, []);
  r = LT.resolve({ categories: ['hand_offs'] }, CASE_GROUPS);
  assert.deepEqual(r.names, ['hand_off_list', 'hand_off_note']);
  assert.deepEqual(r.unknown, []);

  // A group whose id has capitals ("Big"), asked for as "big": its names come back as they are.
  r = LT.resolve({ categories: ['big'] }, CASE_GROUPS);
  assert.deepEqual(r.names, ['Big_Thing', 'BIG_Other']);
  assert.deepEqual(r.unknown, []);

  // Asked in another order, the names still come in the groups' own order, and each name once.
  r = LT.resolve({ categories: ['BIG', 'Hand_Offs', 'schedule'] }, CASE_GROUPS);
  assert.deepEqual(r.names, ['hand_off_list', 'hand_off_note', 'schedule_task', 'create_task', 'Big_Thing', 'BIG_Other']);
  assert.deepEqual(r.unknown, []);
  // A tool name in the tools field still matches, whatever the case.
  r = LT.resolve({ tools: ['hand_off_note'] }, CASE_GROUPS);
  assert.deepEqual(r.names, ['hand_off_note']);
});

test('resolve: unknown names and wrong fields', () => {
  const r = LT.resolve({ categories: ['nope'], tools: ['not_a_tool', 42, null], bogus: ['jobs'] }, RESOLVE_GROUPS);
  assert.deepEqual(r.names, []);
  assert.deepEqual(r.unknown, ['nope', 'not_a_tool', '42']);   // null becomes an empty entry and is dropped
  // Wrong fields ignored: an array under another key does nothing.
  assert.deepEqual(LT.resolve({ categories2: ['jobs'] }, RESOLVE_GROUPS), { names: [], unknown: [] });
  // No args at all.
  assert.deepEqual(LT.resolve(null, RESOLVE_GROUPS), { names: [], unknown: [] });
  assert.deepEqual(LT.resolve({}, RESOLVE_GROUPS), { names: [], unknown: [] });
  // A group that is not held back this turn is unknown.
  assert.deepEqual(LT.resolve({ categories: ['memory'] }, RESOLVE_GROUPS).unknown, ['memory']);
});

// ── the whole turn, end to end ──────────────────────────────────────────────

test('a full turn: visible + load tool, then a load call brings the held names', () => {
  const tools = REAL.map(fn);
  const p = LT.plan(tools, { texts: ['the notice says job_status failed'], recent: [], extra: [] });
  const load = LT.loadToolDef(p.groups);
  const visibleNames = p.visible.map((t) => t.function.name);
  assert.ok(visibleNames.includes('job_status'));              // named in the text
  assert.ok(visibleNames.includes('Read'));
  assert.ok(!visibleNames.includes('request_tools'));
  assert.ok(load.function.description.includes('job_status') === false || p.held.length);   // job_status is not held
  const r = LT.resolve({ categories: ['jobs'] }, p.groups);
  assert.ok(r.names.length > 0);
  assert.ok(r.names.includes('job_cancel') || r.names.includes('list_jobs'));
  assert.ok(!r.names.includes('job_status'));                  // already visible, still resolvable as part of the group
});
test('the load tool tells a model to check the groups when a listed tool only nearly fits', () => {
  const d = LT.loadToolDef([{ id: 'memory', names: ['write_memory'] }]);
  assert.ok(JSON.stringify(d).includes('When a listed tool only nearly fits the task, check the groups below for the right one first.'));
});

test('write_shared_memory stays up front: the private memory tools beside it look close enough to hide it', () => {
  assert.ok(LT.CORE.has('write_shared_memory'));
  assert.ok(LT.isCore('mcp__agent-hub__write_shared_memory'));
});
