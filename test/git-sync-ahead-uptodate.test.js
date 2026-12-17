'use strict';
// An install that is AHEAD of GitHub and not behind has nothing to update and nothing blocked: the Update panel
// (desktop and phone) says so calmly; with new commits upstream AND its own changes it says so in plain words.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'lib', 'git-sync.js');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ahead-uptodate-')));
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: TMP,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
});
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const g = (cwd, ...args) => execFileSync('git', args, { cwd, env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (dir, rel, text, msg) => { fs.writeFileSync(path.join(dir, rel), text); g(dir, 'add', rel); g(dir, 'commit', '-q', '-m', msg); };

let n = 0;
function scenario() {
  const root = path.join(TMP, `s${++n}`);
  const origin = path.join(root, 'origin.git'), work = path.join(root, 'work'), other = path.join(root, 'other');
  fs.mkdirSync(work, { recursive: true });
  g(root, 'init', '-q', '--bare', '-b', 'main', origin);
  g(work, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(work, 'lib'));
  fs.copyFileSync(SRC, path.join(work, 'lib', 'git-sync.js'));
  g(work, 'add', 'lib');
  commit(work, 'a.txt', 'one\n', 'init');
  g(work, 'remote', 'add', 'origin', origin);
  g(work, 'push', '-q', '-u', 'origin', 'main');
  g(root, 'clone', '-q', origin, other);
  const sync = require(path.join(work, 'lib', 'git-sync.js'));
  const publish = (rel, text, msg) => { commit(other, rel, text, msg); g(other, 'push', '-q', 'origin', 'main'); };
  return { work, sync, publish };
}

test('ahead 2, behind 0: nothing is blocked, ownChanges says 2, and update has nothing to do', async () => {
  const s = scenario();
  commit(s.work, 'l1.txt', '1\n', 'local one');
  commit(s.work, 'l2.txt', '2\n', 'local two');
  const r = await s.sync.getSyncStatus();
  assert.deepStrictEqual([r.ahead, r.behind, r.upToDate, r.ownChanges], [2, 0, true, 2]);
  assert.deepStrictEqual(r.blockers, []);
  assert.strictEqual(r.canUpdate, false);
  const before = g(s.work, 'rev-parse', 'HEAD');
  assert.deepStrictEqual(await s.sync.runUpdate(), { success: false, error: 'Already up to date.' });
  assert.strictEqual(g(s.work, 'rev-parse', 'HEAD'), before);
});

test('ahead 2, behind 1 (unrelated work, not a rewrite): one blocker in plain words, the update is refused', async () => {
  const s = scenario();
  commit(s.work, 'l1.txt', '1\n', 'local one');
  commit(s.work, 'l2.txt', '2\n', 'local two');
  s.publish('z.txt', 'z\n', 'upstream');
  const r = await s.sync.getSyncStatus();
  assert.deepStrictEqual([r.ahead, r.behind, r.rewritten, r.canUpdate], [2, 1, false, false]);
  assert.deepStrictEqual(r.blockers, ["This copy has 2 changes of its own that aren't on GitHub, so the update can't be applied over them."]);
  const before = g(s.work, 'rev-parse', 'HEAD');
  const u = await s.sync.runUpdate();
  assert.strictEqual(u.success, false);
  assert.strictEqual(u.error, "Cannot update: This copy has 2 changes of its own that aren't on GitHub, so the update can't be applied over them.");
  assert.strictEqual(g(s.work, 'rev-parse', 'HEAD'), before);
});

test('ahead 1, behind 1: singular wording', async () => {
  const s = scenario();
  commit(s.work, 'l1.txt', '1\n', 'local one');
  s.publish('z.txt', 'z\n', 'upstream');
  const r = await s.sync.getSyncStatus();
  assert.match(r.blockers[0], /^This copy has 1 change of its own that aren't on GitHub, so the update can't be applied over it\.$/);
});

// ── The panels. The real render functions are cut out of app.js / mobile.js and run against a stub page. ──
function cutFunction(file, startRe, endLine) {
  const lines = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n');
  const from = lines.findIndex(l => startRe.test(l));
  assert.ok(from >= 0, `${file}: function start found`);
  let to = from + 1;
  while (lines[to] !== endLine) to++;
  return lines.slice(from, to + 1).join('\n');
}
const esc = (s) => String(s).replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

const baseStatus = (o) => Object.assign({ ok: true, branch: 'main', channel: 'stable', channels: null, behind: 0, ahead: 0, ownChanges: 0, dirty: [], localChanges: [],
  canPutAside: false, commits: [], files: [], blockers: [], upToDate: true, canUpdate: false, rewritten: false, canRewriteUpdate: false, localOnly: [], localOnlyCount: 0, needsInstall: false }, o);

async function desktopPanel(status) {
  const src = cutFunction('app.js', /^ {4}async function openGitSync\(\) \{/, '    }');
  let html = '';
  const ctx = vm.createContext({ gsModal: (h) => { html = h; }, fetch: async () => ({ json: async () => status }), esc, gsClose: '<button>Close</button>', gsStatus: null });
  vm.runInContext(`${src}\nthis.run = openGitSync;`, ctx);
  await ctx.run();
  return html;
}

async function phonePanel(status) {
  const src = cutFunction('mobile.js', /^async function openUpdateSheet\(\) \{/, '}');
  const el = () => ({ addEventListener() {}, classList: { remove() {} }, querySelector: () => null, querySelectorAll: () => [], parentNode: { insertAdjacentHTML() {} }, showModal() {}, close() {}, open: false, innerHTML: '' });
  const els = {};
  const $ = (id) => els[id] || (els[id] = el());
  const ctx = vm.createContext({ $, api: async () => ({ json: async () => status }), esc, confirm: () => true, walletIsSetUp: async () => false, WALLET_RESTART_LINE: '', runUpdateFromPhone() {} });
  vm.runInContext(`${src}\nthis.run = openUpdateSheet;`, ctx);
  await ctx.run();
  return els['update-sheet'].innerHTML;
}

const OWN = (k) => `This copy has ${k === 1 ? '1 change' : `${k} changes`} of its own that aren't on GitHub yet. Nothing new to get.`;
const BLOCK = "This copy has 82 changes of its own that aren't on GitHub, so the update can't be applied over them.";

test('desktop: up to date and 82 own changes -> calm line under the green box, no red "Update blocked"', async () => {
  const html = await desktopPanel(baseStatus({ ahead: 82, ownChanges: 82 }));
  assert.match(html, /gs-ok">✓ Already up to date on this channel/);
  assert.ok(text(html).includes(OWN(82)), text(html));
  assert.ok(!html.includes('Update blocked'));
  assert.ok(!html.includes('gs-blocker'));
  assert.ok(text(await desktopPanel(baseStatus({ ahead: 1, ownChanges: 1 }))).includes(OWN(1)));
  assert.ok(!(await desktopPanel(baseStatus())).includes('of its own'));
});

test('desktop: a real block names the own changes and says who sorts it out', async () => {
  const html = await desktopPanel(baseStatus({ behind: 3, ahead: 82, ownChanges: 82, upToDate: false, blockers: [BLOCK] }));
  assert.match(html, /<strong>Update blocked<\/strong>/);
  assert.ok(text(html).includes(BLOCK));
  assert.ok(text(html).includes('Nothing was changed. Ask your Maestro to sort this out before updating.'));
  assert.ok(!html.includes('Commit or save'));
});

test('phone: up to date and 82 own changes -> calm line, no "Update blocked"', async () => {
  const html = await phonePanel(baseStatus({ ahead: 82, ownChanges: 82 }));
  assert.ok(text(html).includes(OWN(82)), text(html));
  assert.ok(!html.includes('Update blocked'));
  assert.ok(!html.includes('upd-err'));
  assert.ok(text(await phonePanel(baseStatus({ ahead: 1, ownChanges: 1 }))).includes(OWN(1)));
});

test('phone: a real block names the own changes and says who sorts it out', async () => {
  const html = await phonePanel(baseStatus({ behind: 3, ahead: 82, ownChanges: 82, upToDate: false, blockers: [BLOCK] }));
  assert.ok(text(html).includes(`Update blocked: ${BLOCK}`));
  assert.ok(text(html).includes('Nothing was changed. Ask your Maestro to sort this out before updating.'));
});

test('channel notes read the same on desktop and phone', async () => {
  const ch = (adds, drops) => ({ current: 'stable', channels: [
    { id: 'stable', label: 'Stable', branch: 'main', blurb: 'b', available: true, current: true },
    { id: 'experimental', label: 'Experimental', branch: 'dev', blurb: 'b', available: true, current: false, adds, drops }] });
  const cases = [[0, 1242, 'older than what you run now; switching would drop 1242 newer changes'], [5, 0, '5 newer changes'], [1, 0, '1 newer change'],
    [4, 7, '4 newer changes, but switching would drop 7 changes you have now'], [0, 0, 'same as now']];
  for (const [adds, drops, want] of cases) {
    const st = baseStatus({ channels: ch(adds, drops) });
    assert.ok(text(await desktopPanel(st)).includes(`; ${want}`), `desktop ${adds}/${drops}: ${text(await desktopPanel(st))}`);
    assert.ok(text(await phonePanel(st)).includes(`; ${want}`), `phone ${adds}/${drops}`);
  }
});
