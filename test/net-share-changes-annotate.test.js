'use strict';
// The Links screen's list of sharing changes (GET /api/net/share-changes): each logged change gains words (the card's words for it)
// and canUndo (advice from the same gate undo() uses). These tests hold the advice against what undo() then does.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const settingsPath = require.resolve('../lib/settings.js');
require.cache[settingsPath] = { id: settingsPath, filename: settingsPath, loaded: true, exports: { getSetting: (k, d) => d } };

const shares = require('../lib/net/shares.js');
require('../lib/net/accounts.js');
const removal = require('../lib/net/removal.js');
const st = require('../lib/net/share-tool.js');

shares.setAgentsLoaderForTests(() => [{ name: 'helper' }, { name: 'scout' }]);
const LABELS = { helper: 'Helper', scout: 'Scout' };
let dir; let now = 1000000;
function fresh() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-share-annotate-'));
  shares.setDirForTests(dir);
  st.setLogDirForTests(null);
  now = 1000000;
  removal.clearForTests();
  removal.setLogForTests(() => {});
}
test.after(() => { shares.setDirForTests(null); });
const LINK = { id: 'lake-house-01', name: 'Lake house', kind: 'install', userId: 'sam', role: 'dialer', state: 'active' };
const setup = (share) => { shares.saveLink(LINK); shares.setShare(LINK.id, share); };
const tool = () => st.createShareTool({ now: () => now, agentLabel: (n) => LABELS[n] || n });
const ctx = (answer = 'Confirm') => ({ agentName: 'lead', personKey: 'owner-1', stillOffered: () => true, ask: async () => answer });
const logLines = () => { try { return fs.readFileSync(path.join(dir, 'share-changes.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const annotated = (t) => t.annotate(logLines());
const byId = (t, id) => annotated(t).find((e) => e.id === id);

test('annotate keeps every logged field and adds words and canUndo', async () => {
  fresh(); setup({ agents: [{ agent: 'helper', level: 'look' }] });
  const t = tool();
  await t.run({ action: 'narrow', link: LINK.id, agent: 'helper', level: 'answer' }, ctx());
  const [raw] = logLines(); const [a] = annotated(t);
  for (const k of Object.keys(raw)) assert.deepStrictEqual(a[k], raw[k], k);
  assert.ok(Array.isArray(a.words)); assert.strictEqual(typeof a.canUndo, 'boolean');
  assert.deepStrictEqual(t.annotate(null), []);
});

test('words: a narrowing says what the tool\'s own result says, with the display name as on the card', async () => {
  fresh(); setup({ agents: [{ agent: 'helper', level: 'look', connectors: ['calendar'] }, { agent: 'scout' }] });
  const t = tool();
  const out = await t.run({ action: 'narrow', link: LINK.id, agent: 'helper', level: 'answer', connectors: [] }, ctx());
  const said = out.replace(/^Applied at once: /, '').replace(/\. The owner can undo it for 24 hours\.$/, '');
  const [a] = annotated(t);
  assert.strictEqual(a.words.join('; '), said);
  assert.match(a.words[0], /^Helper \(agent: helper\), what it may do: /);
});

test('words: a share confirmed on its card says what the tool\'s result says', async () => {
  fresh(); setup({ agents: [] });
  const t = tool();
  const out = await t.run({ action: 'propose', link: LINK.id, agent: 'helper', level: 'answer' }, ctx('Confirm'));
  const said = out.replace(/^Applied: /, '').replace(/\. The owner was notified\.$/, '');
  const a = annotated(t).find((x) => x.action === 'propose');
  assert.strictEqual(a.words.join('; '), said);
  assert.strictEqual(a.canUndo, true, 'a share made on a card can be undone from the list (it only takes access away)');
});

test('canUndo agrees with undo(): within the window yes; then already undone no', async () => {
  fresh(); setup({ agents: [{ agent: 'helper', level: 'look' }, { agent: 'scout' }] });
  const t = tool();
  await t.run({ action: 'narrow', link: LINK.id, agent: 'scout', dropAgent: true }, ctx());
  const id = logLines()[0].id;
  assert.strictEqual(byId(t, id).canUndo, true);
  const u = await t.undo(id, { person: 'p', steppedUp: true });
  assert.strictEqual(u.ok, true, u.text);
  assert.strictEqual(byId(t, id).canUndo, false);
  assert.strictEqual((await t.undo(id, { person: 'p', steppedUp: true })).ok, false);
  const back = annotated(t).find((x) => x.action === 'undo');
  assert.match(back.words[0], /^Put back: /);
  assert.strictEqual(back.canUndo, false, 'an undo is not undone again');
});

test('canUndo agrees with undo(): after the 24 hours no', async () => {
  fresh(); setup({ agents: [{ agent: 'helper', level: 'look' }] });
  const t = tool();
  await t.run({ action: 'narrow', link: LINK.id, agent: 'helper', level: 'answer' }, ctx());
  const id = logLines()[0].id;
  now += 24 * 3600 * 1000 + 1;
  assert.strictEqual(byId(t, id).canUndo, false);
  assert.deepStrictEqual(await t.undo(id, { person: 'p', steppedUp: true }), { ok: false, text: 'The time to undo it (24 hours) has passed.' });
});

test('canUndo agrees with undo(): after a later change on the same link no', async () => {
  fresh(); setup({ agents: [{ agent: 'helper', level: 'look' }] });
  const t = tool();
  await t.run({ action: 'narrow', link: LINK.id, agent: 'helper', level: 'answer' }, ctx());
  const id = logLines()[0].id;
  shares.setShare(LINK.id, { agents: [{ agent: 'helper' }, { agent: 'scout' }] });
  assert.strictEqual(byId(t, id).canUndo, false);
  assert.deepStrictEqual(await t.undo(id, { person: 'p', steppedUp: true }), { ok: false, text: 'It changed since, so it was not undone.' });
});

test('canUndo agrees with undo(): a pause yes, and its words; a resume or a removal no', async () => {
  fresh(); setup({ agents: [{ agent: 'helper' }] });
  const t = tool();
  await t.run({ action: 'pause', link: LINK.id }, ctx());
  const p = logLines()[0];
  const a = byId(t, p.id);
  assert.deepStrictEqual(a.words, ['The link was paused.']);
  assert.strictEqual(a.canUndo, true);
  assert.strictEqual((await t.undo(p.id, { person: 'p' })).ok, true);
  assert.deepStrictEqual(annotated(t).find((x) => x.action === 'undo').words, ['Put back: the link is active again.']);
  await t.run({ action: 'pause', link: LINK.id }, ctx());
  await t.run({ action: 'resume', link: LINK.id }, ctx('Confirm'));
  const r = annotated(t).find((x) => x.action === 'resume');
  assert.deepStrictEqual(r.words, ['The link was resumed.']);
  assert.strictEqual(r.canUndo, false);
  assert.strictEqual((await t.undo(r.id, { person: 'p' })).ok, false);
  await t.run({ action: 'remove', link: LINK.id }, ctx('Confirm'));
  const rm = annotated(t).find((x) => x.action === 'remove');
  assert.deepStrictEqual(rm.words, ['The link was removed.']);
  assert.strictEqual(rm.canUndo, false);
});

test('canUndo is advice only: an undo that needs the account check is still canUndo, and undo() asks for it', async () => {
  fresh(); setup({ agents: [{ agent: 'helper', level: 'look', connectors: ['calendar'] }] });
  const t = tool();
  await t.run({ action: 'narrow', link: LINK.id, agent: 'helper', level: 'answer', connectors: [] }, ctx());
  const id = logLines()[0].id;
  assert.strictEqual(byId(t, id).canUndo, true);
  const need = await t.undo(id, { person: 'p' });
  assert.strictEqual(need.needsStepUp, true);
});

test('the list route adds words and canUndo through annotate, with display names from the agent list', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /return jsonResponse\(res, 200, \{ entries: require\('\.\/lib\/net\/share-tool'\)\.createShareTool\(\{ agentLabel: display \}\)\.annotate\(entries\) \}\);/);
});

test('a change id that is not unique in the log is refused by undo() and never offered (a damaged or copied log)', async () => {
  fresh(); setup({ agents: [{ agent: 'helper', level: 'look' }, { agent: 'scout' }] });
  const t = tool();
  await t.run({ action: 'narrow', link: LINK.id, agent: 'scout', dropAgent: true }, ctx());
  const [first] = logLines();
  fs.appendFileSync(path.join(dir, 'share-changes.jsonl'), JSON.stringify({ ...first, link: 'other-link-02' }) + '\n');
  assert.ok(annotated(t).every((x) => x.canUndo === false));
  assert.deepStrictEqual(await t.undo(first.id, { person: 'p', steppedUp: true }), { ok: false, text: 'No such change.' });
});

test('annotate survives a line whose "by" is not a string', () => {
  fresh(); setup({ agents: [] });
  const t = tool();
  const out = t.annotate([{ id: 'x1', by: { toString: null }, action: 'narrow', link: LINK.id }, { id: 'x2', by: 'helper', action: 'pause', link: LINK.id }]);
  assert.strictEqual(out[0].byDisplay, '');
  assert.strictEqual(out[1].byDisplay, 'Helper');
});

test('undoWords: what an undo would put back, only while it can be undone', async () => {
  fresh(); setup({ agents: [{ agent: 'helper', level: 'look' }] });
  const t = tool();
  await t.run({ action: 'narrow', link: LINK.id, agent: 'helper', level: 'answer' }, ctx());
  const [a] = annotated(t);
  assert.deepStrictEqual(a.undoWords, ['Helper (agent: helper), what it may do: answer questions only -> answer questions and look things up (read-only tools)']);
  now += 24 * 3600 * 1000 + 1;
  assert.deepStrictEqual(annotated(t)[0].undoWords, [], 'past the window: nothing to put back');
});
