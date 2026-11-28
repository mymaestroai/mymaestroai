'use strict';
// The guard of the ChatGPT (Codex) sign-in: the same rule as lib/claude-signin-guard. A real program (the Codex client, its
// installer) runs only after the opt-in (claude-signin-guard's allowRealEffects, one call) was given at a real entry point (server.js), which this reuses. Under test
// (or without the opt-in) only a program byte-identical to test/fixtures/fake-codex-client.js, or an injected fake that marks
// itself with __fakeSpawn, may run.
const fs = require('node:fs');
const path = require('node:path');
const base = require('./claude-signin-guard');

const REFUSED = 'codex-signin: refused to run a real program without the explicit opt-in (allowRealEffects)';
const FIXTURE = path.join(__dirname, '..', 'test', 'fixtures', 'fake-codex-client.js');

function allowedProgram(bin) {
  if (typeof bin !== 'string' || !path.isAbsolute(bin)) return false;
  try {
    const real = fs.realpathSync(bin);
    const stat = fs.statSync(real);
    const fixture = fs.statSync(FIXTURE);
    if (!stat.isFile() || !fixture.isFile() || stat.size !== fixture.size) return false;
    return fs.readFileSync(real).equals(fs.readFileSync(FIXTURE));
  } catch { return false; }
}

function isFakeSpawn(spawn) {
  return typeof spawn === 'function' && Object.hasOwn(spawn, '__fakeSpawn') && spawn.__fakeSpawn === true &&
    spawn !== require('node:child_process').spawn;
}

/** Throws unless the opt-in was given, `spawn` is a marked fake, or `bin` is the byte-identical stand-in. */
function guardProgram(bin, spawn) {
  if (base.realAllowed()) return;
  if (isFakeSpawn(spawn)) return;
  if (allowedProgram(bin)) return;
  throw new Error(REFUSED);
}

/** The installer: only with the opt-in, or a marked fake spawn. */
function guardInstaller(spawn) {
  if (base.realAllowed()) return;
  if (isFakeSpawn(spawn)) return;
  throw new Error(REFUSED);
}

module.exports = { REFUSED, FIXTURE, allowedProgram, guardProgram, guardInstaller, realAllowed: base.realAllowed, underTest: base.underTest };
