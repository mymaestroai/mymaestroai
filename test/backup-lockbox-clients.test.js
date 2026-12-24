'use strict';
// A restore or an undo never brings a command-lockbox client grant (lockboxClients) in (lib/backup/apply.js keepLockboxClients):
// an agent in both lists gets today's grant (or none), an agent only in the backup gets none. No agent here has recordings.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const keys = require('../lib/backup/keys');
const places = require('../lib/backup/places');
const { createBackup } = require('../lib/backup/create');
const restore = require('../lib/backup/restore');
const apply = require('../lib/backup/apply');
const { mergeRecordings } = require('../lib/backup/recordings-merge');
const { deriveKey } = require('../lib/recordings/crypt');
const { createStore } = require('../lib/recordings/store');
const { RECORDINGS } = require('../lib/hub-home');
const { makeInstall, memSettings } = require('./helpers/backup-fixture');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-lockbox-clients-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const PW = 'recordings fix test passphrase';

function wav(n = 160, rate = 8000) {
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8, 'latin1'); b.write('fmt ', 12, 'latin1');
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36, 'latin1'); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE((i * 37) % 2000 - 1000, 44 + i * 2);
  return b;
}
const keyPath = (inst) => path.join(inst.root, 'data', '.auth-key');
const keyHex = (inst) => fs.readFileSync(keyPath(inst), 'utf8').trim();
const storeAt = (root, hex) => createStore({ root, key: deriveKey(Buffer.from(hex, 'hex')) });
const liveStore = (inst, hex = keyHex(inst)) => storeAt(path.join(inst.hubHome, RECORDINGS), hex);
async function record(inst, agent = 'biographer') {
  const s = liveStore(inst);
  const { sessionId } = await s.createSession(agent, { userId: 'owner' });
  await s.addSegment(agent, sessionId, { speaker: 'person', wav: wav(), startedAt: new Date().toISOString() });
  await s.finish(agent, sessionId);
  return sessionId;
}
const agentsFile = (inst) => path.join(inst.root, 'data', 'agents.json');
const readAgents = (inst) => JSON.parse(fs.readFileSync(agentsFile(inst), 'utf8'));
const writeAgents = (inst, list) => fs.writeFileSync(agentsFile(inst), JSON.stringify(list, null, 2));
const REC = (o = {}) => ({ keep: true, allowed: ['u1'], keepReplies: false, consentLine: 'This conversation is being recorded for the family.', mic: 'processed', ...o });

async function backupOf(name, agents, { beforeBackup } = {}) {
  const inst = makeInstall(TMP, name);
  const settings = memSettings();
  await keys.setup(PW, { settings, logN: 15 });
  if (agents) writeAgents(inst, agents);
  const sid = await record(inst);
  if (beforeBackup) beforeBackup(inst);
  const r = await createBackup({ ...inst, platform: 'linux', _holdBoxes: () => () => {}, settings, places: [places.localPlace(inst.hubHome)], hub: { version: '5.8.1', channel: 'experimental' } });
  return { inst, file: r.places[0].file, sid };
}
async function restoreAndApply(inst, file) {
  const p = await restore.prepare({ file, password: PW, ...inst, platform: 'linux', mode: 'existing' });
  apply.confirm({ ...inst, platform: 'linux', id: p.id });
  const r = apply.applyAtBoot({ root: inst.root });
  assert.strictEqual(r.state, 'applied');
  return { prepared: p, applied: r };
}

const grants = (inst) => Object.fromEntries(readAgents(inst).map(a => [a.name, a.lockboxClients]));

test('restore: agents in both lists keep today\'s lockboxClients (or none); an agent only in the backup gets none', async () => {
  const { inst, file } = await backupOf('lbc-restore', [
    { name: 'builder', lockboxClients: ['claude', 'codex'] },
    { name: 'sam', lockboxClients: ['codex'] },
    { name: 'plain', lockboxClients: ['claude'] },
    { name: 'gone', lockboxClients: ['claude'] },
    { name: 'none' },
  ]);
  writeAgents(inst, [
    { name: 'builder', lockboxClients: ['claude'] },   // today's grant differs
    { name: 'sam' },                                    // today has none
    { name: 'plain', lockboxClients: [] },
    { name: 'none', lockboxClients: ['codex'] },        // the backup had none, today has one
    { name: 'newer', lockboxClients: ['claude'] },
  ]);
  await restoreAndApply(inst, file);
  const g = grants(inst);
  assert.deepStrictEqual(g.builder, ['claude'], 'today\'s grant');
  assert.strictEqual(g.sam, undefined, 'today has none: none');
  assert.deepStrictEqual(g.plain, [], 'today\'s empty list');
  assert.deepStrictEqual(g.none, ['codex'], 'today\'s grant on an agent the backup had without');
  assert.ok(!('lockboxClients' in readAgents(inst).find(a => a.name === 'gone')), 'only in the backup: none');
});

test('undo: agents keep the grant they had just before the undo; an agent only in the undone side gets none', async () => {
  const { inst, file } = await backupOf('lbc-undo', [{ name: 'builder' }]);
  await restoreAndApply(inst, file);
  assert.ok(apply.markHealthy({ root: inst.root }));
  writeAgents(inst, [{ name: 'builder', lockboxClients: ['codex'] }, { name: 'newcomer', lockboxClients: ['claude'] }]);
  apply.confirmUndo({ root: inst.root });
  const r = apply.applyAtBoot({ root: inst.root });
  assert.strictEqual(r.kind, 'undo');
  const g = grants(inst);
  assert.deepStrictEqual(g.builder, ['codex']);
  if ('newcomer' in g) assert.strictEqual(g.newcomer, undefined);
});
