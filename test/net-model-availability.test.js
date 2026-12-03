'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { availability } = require('../lib/net/model-availability');

test('availability: a missing model file is unavailable; present, unknown and other-provider ids are available', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-avail-'));
  const real = path.join(dir, 'real.gguf'); fs.writeFileSync(real, 'x');
  const gone = path.join(dir, 'gone.gguf');
  const models = [
    { id: 'real', engine: 'llama.cpp', path: real, aliases: ['r'] },
    { id: 'gone', engine: 'llama.cpp', path: gone, aliases: [] },
    { id: 'off', engine: 'llama.cpp', path: real, enabled: false },
    { id: 'cmd', engine: 'command', cmd: 'x --port ${PORT}', path: '' },
    { id: 'rel', engine: 'llama.cpp', path: 'rel.gguf' },
  ];
  const r = availability(['local/real', 'local/r', 'local/gone', 'local/off', 'local/cmd', 'local/rel', 'local/unlisted', 'ollama/x', 'ninfer/y', 'lmstudio/z'], { models });
  assert.deepStrictEqual(r.get('local/real'), { available: true });
  assert.deepStrictEqual(r.get('local/r'), { available: true });
  assert.strictEqual(r.get('local/gone').available, false);
  assert.match(r.get('local/gone').why, /gone\.gguf/);
  assert.strictEqual(r.get('local/off').available, false);
  for (const k of ['local/cmd', 'local/rel', 'local/unlisted', 'ollama/x', 'ninfer/y', 'lmstudio/z']) assert.deepStrictEqual(r.get(k), { available: true }, k);
  // a registry that fails to read blocks nothing
  assert.strictEqual(availability(['local/gone'], { models: () => { throw new Error('x'); } }).get('local/gone').available, true);
});
