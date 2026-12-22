'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), path = require('path');

describe('agent-mail watcher start-up log', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  it('says "watcher started" only when there is at least one mailbox, and still starts the watcher', () => {
    const at = src.indexOf('watcher started (');
    assert.ok(at > 0);
    const line = src.slice(src.lastIndexOf('\n', at) + 1, src.indexOf('\n', at));
    assert.ok(/if \(\w+ >= 1\) console\.log\(/.test(line), 'the log line is conditional on a count of 1 or more');
    assert.ok(src.slice(0, at).lastIndexOf('watcher.start();') > src.slice(0, at).lastIndexOf('createWatcher') || /watcher\.start\(\);/.test(src.slice(at - 600, at)), 'the watcher starts before the log');
  });
});
