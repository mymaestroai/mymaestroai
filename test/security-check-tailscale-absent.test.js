'use strict';
// Security check (lib/security-check): the Tailscale finder. A candidate is checked on the file system alone before anything is
// started, so a computer without Tailscale has no `tailscale version` process at all. Loaded like test/security-check.test.js
// (lib/ from a throwaway install), and the real lib/component-watch's sibling test uses the same require style.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('ts-absent-iso-', { copy: ['scripts/security-check.js'] });
const sc = require(path.join(ISO.lib, 'security-check'));

const tmp = (prefix) => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));   // resolved: on macOS tmpdir is under /var, a symlink to /private/var
const write = (p, text) => { fs.writeFileSync(p, text); fs.chmodSync(p, 0o755); return p; };

test('findExecutable: full path of an executable in a PATH folder, null for a missing one, and a direct path is checked as given', () => {
  const dir = tmp('ts-absent-');
  write(path.join(dir, 'tailscale'), '#!/bin/sh\necho v1');
  assert.equal(sc.findExecutable('tailscale', dir), path.join(dir, 'tailscale'));
  const other = tmp('ts-absent-');
  assert.equal(sc.findExecutable('tailscale', `${dir}:${other}`), path.join(dir, 'tailscale'));
  assert.equal(sc.findExecutable('tailscale', other), null);
  assert.equal(sc.findExecutable('', dir), null);
  assert.equal(sc.findExecutable(path.join(dir, 'tailscale'), other), path.join(dir, 'tailscale'), 'a name with / is checked directly');
  assert.equal(sc.findExecutable(path.join(other, 'tailscale'), dir), null);
});

test('empty PATH folder and a missing absolute candidate: null, and nothing is started', async () => {
  const dir = tmp('ts-absent-');
  const calls = [];
  const run = async (bin, args, opts) => { calls.push([bin, args, opts]); return { stdout: '' }; };
  const r = await sc.findTailscaleBin({ run, envPath: dir, candidates: ['tailscale', path.join(dir, 'Tailscale.app', 'Contents', 'MacOS', 'Tailscale')] });
  assert.equal(r, null);
  assert.deepEqual(calls, []);
});

test('an executable tailscale in a PATH folder is asked for its version and returned by name', async () => {
  const dir = tmp('ts-absent-');
  write(path.join(dir, 'tailscale'), '#!/bin/sh\necho v1');
  const calls = [];
  const run = async (bin, args, opts) => { calls.push([bin, args, opts]); return { stdout: '1.80.0' }; };
  const r = await sc.findTailscaleBin({ run, envPath: dir });
  assert.equal(r, 'tailscale');
  assert.deepEqual(calls, [['tailscale', ['version'], { timeout: 5000 }]]);
});

test('an absolute candidate that exists but whose version fails is skipped, and a later candidate is asked', async () => {
  const dir = tmp('ts-absent-');
  const bin = write(path.join(dir, 'Tailscale'), '#!/bin/sh\nexit 1');
  const calls = [];
  const run = async (b) => { calls.push(b); throw new Error('ENOENT'); };
  const only = await sc.findTailscaleBin({ run, envPath: dir, candidates: [bin] });
  assert.equal(only, null);
  assert.deepEqual(calls, [bin]);
  const two = write(path.join(dir, 'tailscale2'), '#!/bin/sh\nexit 0');
  const both = await sc.findTailscaleBin({ run: async (b) => { calls.push(b); if (b === bin) throw new Error('boom'); return { stdout: '' }; }, envPath: dir, candidates: [bin, two] });
  assert.equal(both, two);
});

test('a file without the execute bit is skipped without starting anything', async () => {
  const dir = tmp('ts-absent-');
  const plain = path.join(dir, 'tailscale');
  fs.writeFileSync(plain, 'not a program');   // mode 644: readable, not executable
  const calls = [];
  const run = async (b, a, o) => { calls.push([b, a, o]); return { stdout: '' }; };
  const r = await sc.findTailscaleBin({ run, envPath: dir });
  assert.equal(r, null);
  assert.deepEqual(calls, []);
  assert.equal(sc.findExecutable('tailscale', dir), null);
});
