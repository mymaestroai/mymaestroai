'use strict';
// Removing a link (lib/net/tasks.js removeLinkTasks, the 'tasks' removal step): when the budget cannot be written, the step
// throws, so the removal registry keeps it and runs it again; it never reports success with a reservation still open.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('net-removal-budget-');
const L = (p) => require(path.join(ISO.lib, p));
fs.writeFileSync(path.join(ISO.data, 'settings.json'), JSON.stringify({ net: { enabled: true } }));
const TASKS_DIR = fs.mkdtempSync(path.join(ISO.data, 'tasks-'));
const BROKEN = path.join(ISO.data, 'net', 'budget-is-a-folder.db');
fs.mkdirSync(BROKEN, { recursive: true });   // a database path that cannot be opened
process.env.HUB_NET_DATA_DIR = TASKS_DIR;
process.env.HUB_NET_BUDGET_FILE = BROKEN;

test('the tasks removal step throws when the budget cannot close the link, so the registry retries it', () => {
  const T = L('net/tasks');
  assert.throws(() => T.removeLinkTasks('lnk1'));
});

test('the registry keeps a failed tasks step for the next start', async () => {
  const removal = L('net/removal');
  const T = L('net/tasks');
  if (typeof removal.setDirForTests === 'function') removal.setDirForTests(path.join(ISO.data, 'net'));
  const out = await removal.runSteps('lnk1', { id: 'lnk1', state: 'removed' }, ['tasks']);
  assert.ok(T && out && Array.isArray(out.failed));
  assert.deepStrictEqual(out.failed.map((f) => f.step), ['tasks']);
});
