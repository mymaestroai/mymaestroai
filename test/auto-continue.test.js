'use strict';
// lib/auto-continue: the stored limit of automatic continuations at the 200-step limit (0..50, default 10).
const test = require('node:test');
const assert = require('node:assert/strict');

const path = require('node:path');
const SETTINGS = require.resolve(path.join(__dirname, '..', 'lib', 'settings'));   // this checkout's own files (it named a builder's clone)
const MOD = require.resolve(path.join(__dirname, '..', 'lib', 'auto-continue'));

function withSetting(getSetting, fn) {
  const had = require.cache[SETTINGS];
  require.cache[SETTINGS] = { id: SETTINGS, filename: SETTINGS, loaded: true, exports: { getSetting } };
  delete require.cache[MOD];
  try { return fn(require(MOD)); }
  finally { if (had) require.cache[SETTINGS] = had; else delete require.cache[SETTINGS]; delete require.cache[MOD]; }
}

test('constants', () => {
  withSetting(() => undefined, (m) => { assert.equal(m.DEFAULT_LIMIT, 10); assert.equal(m.MAX_LIMIT, 50); });
});

test('limit(): a whole number 0..50 is used', () => {
  for (const v of [0, 1, 10, 50]) withSetting((k) => (k === 'autoContinueLimit' ? v : undefined), (m) => assert.equal(m.limit(), v));
});

test('limit(): anything else is the default 10', () => {
  for (const v of [undefined, null, -1, 51, 2.5, '7', 'abc', NaN, true]) withSetting(() => v, (m) => assert.equal(m.limit(), 10, String(v)));
});

test('limit(): 10 when the settings cannot be read', () => {
  withSetting(() => { throw new Error('unreadable'); }, (m) => assert.equal(m.limit(), 10));
});
