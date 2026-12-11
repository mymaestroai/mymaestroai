// Owner-facing update texts use plain words (change/changes), not developer words (commit/commit/push).
// Reads app.js and mobile.js as text and pins the replacement set from the "update wording" change.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '..');
const appJs = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
const mobileJs = fs.readFileSync(path.join(dir, 'mobile.js'), 'utf8');
const gitSyncJs = fs.readFileSync(path.join(dir, 'lib', 'git-sync.js'), 'utf8');

const oldPhrases = [
  'new commit$',
  'Incoming commits',
  'incoming commit$',
  "of its own that GitHub doesn't have",
  'push it first',
  'under new ids',
];

for (const file of ['app.js', 'mobile.js']) {
  test(`${file}: old developer-word phrases are absent`, () => {
    const src = file === 'app.js' ? appJs : mobileJs;
    for (const phrase of oldPhrases) {
      assert.ok(!src.includes(phrase), `${file} still contains ${JSON.stringify(phrase)}`);
    }
  });
}

test('app.js: new plain phrases present', () => {
  assert.ok(appJs.includes('new change$'), 'app.js: missing new change$');
  assert.ok(appJs.includes('<h4>New changes</h4>'), 'app.js: missing <h4>New changes</h4>');
  assert.ok(appJs.includes('of its own that ${s.ahead === 1'), 'app.js: missing of its own that ${s.ahead === 1');
});

test('mobile.js: new plain phrases present', () => {
  assert.ok(mobileJs.includes('new change$'), 'mobile.js: missing new change$');
  assert.ok(mobileJs.includes('new change${s.commits.length'), 'mobile.js: missing new change${s.commits.length');
  assert.ok(mobileJs.includes('of its own that ${s.ahead === 1'), 'mobile.js: missing of its own that ${s.ahead === 1');
});

test('update flow: no developer words (push/commit/stash) in owner-visible update texts', () => {
  for (const [file, src] of [['app.js', appJs], ['mobile.js', mobileJs]]) {
    assert.ok(!src.includes('push or save them first'), `${file}: still contains "push or save them first"`);
    assert.ok(!src.includes('Commit or save these first'), `${file}: still contains "Commit or save these first"`);
    assert.ok(!src.includes('git stash list'), `${file}: still contains "git stash list"`);
  }
  assert.ok(!gitSyncJs.includes('new commit'), 'lib/git-sync.js: still contains "new commit"');
});
