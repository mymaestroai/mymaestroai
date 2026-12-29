'use strict';
// The `project` tool (contract: share/common/leads/beacon/tasks-view-2/contract-v3.md): the lead's own word on a project
// (lib/projects), shown by the Tasks view (lib/tasks-view buildProjects). Offered wherever hand_off is (lib/sdk-chat
// handOffOffered: a primary agent's or a lead's own turns). Every argument is optional: with no project given it uses the
// calling turn's project, and a turn the person typed that has none gets a new one (lib/sdk-chat projectForWork).
//
// The guidance for leads (behaviour change 'project-titles') is GUIDANCE below; lib/sdk-chat projectGuidanceFor adds it.

const STATES = ['working', 'waiting_you', 'done', 'failed', 'stopped', 'clear'];

const SPEC = {
  name: 'project',
  description: 'Say how one of your projects (what a person asked for, as the Tasks view shows it) stands, in your own words. Every argument is optional. '
    + 'Leave project out to use this turn\'s project (a turn the person typed that has none starts one). '
    + 'Call it with state "waiting_you" and the decision when you ask the person to decide something, and with the result when you deliver. '
    + 'Returns one line saying what was set.',
  params: {
    project: { type: 'string', description: 'The project id (pj-...). Leave it out to use this turn\'s project', optional: true },
    title: { type: 'string', description: 'The project title in plain words (60 characters at most)', optional: true },
    summary: { type: 'string', description: 'One sentence for the person, in plain words: what is being done and why (200 characters at most)', optional: true },
    state: { type: 'string', description: 'working, waiting_you (the person must decide), done, failed, stopped, or clear (the Tasks view then works it out from the project\'s parts)', optional: true },
    decision: { type: 'string', description: 'What the person must decide, as one plain question (with state waiting_you)', optional: true },
    result: { type: 'string', description: 'The result in one plain sentence (when you deliver)', optional: true },
    eta: { type: 'string', description: 'When you expect it done, as HH:MM in the person\'s time', optional: true },
    design: { type: 'string', description: 'Where this project\'s design record is: the full path of an existing design folder, or "none" for one-off work. Leave it out to keep the folder your Maestro made', optional: true, gate: 'design-records' },
  },
};

const GUIDANCE = `

## PROJECTS
- Give every hand_off, run_job, schedule_task and deep_research a plain \`summary\`: one sentence for the person saying what is being done and why. When the call starts a project, also give it a plain \`title\`.
- When you ask the person to decide something, call \`project\` with \`state: 'waiting_you'\` and the \`decision\` (the question in plain words).
- When you deliver the result, call \`project\` with the \`result\` in one plain sentence.`;

// Added by lib/sdk-chat projectGuidanceFor while the behaviour change 'design-records' is on.
const GUIDANCE_DESIGN = `

## DESIGN RECORDS
- A project's hand-offs share a design record: a design folder with overview.md, current.md, decisions.md and changes.md. Your Maestro makes it at the project's first hand-off, in your Files folder. You keep it: fill in overview.md at the start, add each decision with its reason when it is made, and write in what an agent lists in its report because it can't open the folder.
- For one-off work that leaves nothing lasting, give hand_off \`design: "none"\`. For work that already has a design folder (a repository, say), give its full path.`;

const str = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

/**
 * Run the tool for `agent`. deps: { store (lib/projects), resolve(args) -> { project: id | null } (lib/sdk-chat projectForWork),
 * turnProject() -> id | null, turnPerson() -> the turn's person key | null (lib/sdk-chat turnPersonKeyOf), turnId: the calling turn's
 * id, etaAt(h, m) -> ms, now(), onProject(id) (optional: called with the project's id once it is known and allowed), onDone(id)
 * (optional: called after an update that set state 'done') }. `design` is not handled here (the caller does it from onProject). Always one line of plain text. A project given by id may be changed only when it is the turn's
 * project, or when the caller is its lead and its person is the turn's person (or it has none). A result without a state sets 'done'.
 */
function runTool(args, agent, deps) {
  const a = args && typeof args === 'object' ? args : {};
  try {
    const want = str(a.project);
    const state = str(a.state).toLowerCase();
    if (state && !STATES.includes(state)) return `Unknown state "${state}": use working, waiting_you, done, failed, stopped or clear.`;
    let eta;
    if (str(a.eta)) {
      const m = /^(\d{1,2}):(\d{2})$/.exec(str(a.eta));
      if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return `The eta must be a time as HH:MM, like 14:30.`;
      eta = deps.etaAt(Number(m[1]), Number(m[2]));
      if (!Number.isFinite(eta)) return 'The eta could not be read as a time.';
    }
    if (want.toLowerCase() === 'none' || want.toLowerCase() === 'new') return 'Give a project id (pj-...), or leave project out to use this turn\'s project.';
    let id = null;
    if (want) {
      if (!deps.store.has(want)) return `No project ${want}.`;
      const p = deps.store.get(want);
      // the turn's own project, or one this agent leads for the turn's person (or for nobody in particular); never another person's
      const own = deps.turnProject() === want;
      if (!own && p.lead !== agent) return `Project ${want} is not yours: only its lead (or a turn working on it) may change it.`;
      const pk = p.person && p.person.key ? String(p.person.key) : null;
      let cur = null;
      try { cur = typeof deps.turnPerson === 'function' ? deps.turnPerson() || null : null; } catch { cur = null; }
      if (!own && pk && cur && pk !== cur) return `Project ${want} is another person's: only a turn working on it may change it.`;
      id = want;
    } else {
      const pick = deps.resolve({ title: a.title, summary: a.summary }) || {};
      id = pick.project || null;
      if (!id) return 'This turn has no project, so nothing was set. Give project (pj-...) to change one of yours.';
    }
    if (typeof deps.onProject === 'function') { try { deps.onProject(id); } catch { /* the project tool does not depend on it */ } }
    const ref = { agent, turnId: deps.turnId || null };
    const fields = {};
    const said = [];
    if (str(a.title)) { fields.title = a.title; said.push('title'); }
    if (str(a.summary)) { fields.summary = a.summary; said.push('summary'); }
    if (state) { fields.state = state === 'clear' ? null : state; said.push(state === 'clear' ? 'state cleared' : `state ${state}`); }
    if (str(a.decision)) { fields.decision = { text: a.decision, ref, at: deps.now() }; said.push('decision'); }
    if (str(a.result)) { fields.result = { text: a.result, ref, at: deps.now() }; said.push('result'); }
    // a result delivered without a state ends the project (done)
    if (str(a.result) && !state) { fields.state = 'done'; said.push('state done'); }
    if (eta !== undefined) { fields.eta = eta; said.push(`eta ${str(a.eta)}`); }
    const before = deps.store.get(id);
    if (!said.length && str(a.design) && typeof deps.onProject === 'function') return `Project ${id} ("${before ? before.title : ''}"): nothing else to set.`;
    if (!said.length) return `Project ${id} ("${before ? before.title : ''}"): nothing to set.`;
    const p = deps.store.update(id, fields);
    if (!p) return `Project ${id} was not changed (it could not be saved).`;
    if (fields.state === 'done' && typeof deps.onDone === 'function') { try { deps.onDone(id); } catch { /* as above */ } }
    return `Project ${id} ("${p.title}"): set ${said.join(', ')}.`;
  } catch (e) { return `The project was not changed: ${e && e.message}`; }
}

module.exports = { SPEC, GUIDANCE, GUIDANCE_DESIGN, STATES, runTool };
