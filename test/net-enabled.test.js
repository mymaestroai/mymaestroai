'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const settingsPath = require.resolve('../lib/settings.js');
const enabled = require('../lib/net/enabled.js');

function stub(fn) {
  require.cache[settingsPath] = { id: settingsPath, filename: settingsPath, loaded: true, exports: { getSetting: fn } };
}

test('isOn is false when the setting is absent (default null)', () => {
  stub((k, d) => d);
  assert.strictEqual(enabled.isOn(), false);
});

test('isOn is false for other values', () => {
  for (const v of [null, undefined, true, 1, 'yes', [], {}, { enabled: false }, { enabled: 'true' }, { enabled: 1 }]) {
    stub(() => v);
    assert.strictEqual(enabled.isOn(), false, JSON.stringify(v));
  }
});

test('isOn is false when the getter throws', () => {
  stub(() => { throw new Error('boom'); });
  assert.strictEqual(enabled.isOn(), false);
});

test('isOn is true only for enabled === true, and reads each call', () => {
  let v = { enabled: true };
  let asked = null;
  stub((k) => { asked = k; return v; });
  assert.strictEqual(enabled.isOn(), true);
  assert.strictEqual(asked, 'net');
  v = { enabled: false };
  assert.strictEqual(enabled.isOn(), false);
  assert.ok(path.isAbsolute(settingsPath));
});
