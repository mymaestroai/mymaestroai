'use strict';
// The settings journal for local models (store "localmodels", key "localmodels.<id>", value: the validated model record): the lead's
// local_model tool journals each change (pending, write, commit); Undo puts the registry back and rewrites the proxy config;
// env lines are never kept (names only) and such an entry cannot be put back; members never restore one; an admin needs their own
// browser session. Runs against a throwaway install copy (test/helpers/isolated-install.js); nothing of the real install is touched.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('sj-lm-');
const L = (m) => require(path.join(inst.lib, m));
const journal = L('settings-journal');
const LM = L('local-models');
const discoveryRuns = [];
L('model-discovery')._setRunForTest(async () => { discoveryRuns.push(Date.now()); return []; });
const JOURNAL_FILE = path.join(inst.data, 'settings-journal.jsonl');
const STATE_FILE = path.join(inst.data, 'local-models.json');
const lm = LM.getLocalModels();
const CONFIG_FILE = lm.files.configFile;

const ADMIN = { user: 'u_owner', isAdmin: true, isAdminSession: true };
const model = (id, over = {}) => ({ id, engine: 'command', cmd: 'tiny-server --port ${PORT} --model /models/' + id + '.gguf', ...over });
const tick = () => new Promise((r) => setTimeout(r, 20));

/** What the lead's local_model tool does: journal pending, write through the registry, commit. next null = remove. */
function change(id, next, why = 'the owner asked') {
  const before = lm.models.get(id) || undefined;
  const after = next === null ? undefined : LM.validateModel(next);
  const [e] = journal.recordChange('localmodels', [{ key: 'localmodels.' + id, before, after }], { actor: { kind: 'lead', user: 'u_owner' }, why, pending: true });
  if (after === undefined) lm.models.remove(id); else lm.models.upsert(after);
  lm.writeConfig();
  journal.commit([e]);
  return journal.get(e.id);
}
const fileModels = () => JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).models;
const inConfig = (id) => fs.readFileSync(CONFIG_FILE, 'utf8').includes(JSON.stringify(id) + ':');

test('add, then restore: the model leaves the registry and the proxy config, the restore is journaled, discovery runs again', async () => {
  const e = change('tiny-add', model('tiny-add'));
  assert.equal(e.store, 'localmodels'); assert.equal(e.key, 'localmodels.tiny-add');
  assert.equal(e.before, undefined); assert.equal(e.after.id, 'tiny-add'); assert.equal(e.restorable, true);
  assert.ok(inConfig('tiny-add'));
  const runs = discoveryRuns.length;
  const r = journal.restoreFor(e.id, ADMIN);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(lm.models.get('tiny-add'), null);
  assert.ok(!fileModels().some((m) => m.id === 'tiny-add'), 'the state file is rewritten');
  assert.ok(!inConfig('tiny-add'), 'the proxy config is rewritten');
  const back = journal.list({ limit: 1 })[0];
  assert.equal(back.who.kind, 'restore'); assert.equal(back.why, `restored ${e.id}`); assert.equal(back.key, 'localmodels.tiny-add');
  assert.equal(back.after, undefined); assert.equal(back.before.id, 'tiny-add');
  assert.ok(journal.restoredIds().has(e.id), 'the strip shows Put back.');
  await tick();
  assert.ok(discoveryRuns.length > runs, 'the model list is rebuilt');
});

test('edit, then restore: the old record is back', () => {
  change('tiny-edit', model('tiny-edit', { ctx: 4096 }));
  const old = lm.models.get('tiny-edit');
  const e = change('tiny-edit', { ...old, ctx: 32768, enabled: false });
  assert.equal(lm.models.get('tiny-edit').ctx, 32768);
  const r = journal.restoreFor(e.id, ADMIN);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(lm.models.get('tiny-edit'), old);
  assert.deepEqual(fileModels().find((m) => m.id === 'tiny-edit'), old);
  assert.ok(inConfig('tiny-edit'), 'enabled again: back in the proxy config');
});

test('remove, then restore: the model is added again', () => {
  change('tiny-rm', model('tiny-rm', { notes: 'kept' }));
  const old = lm.models.get('tiny-rm');
  const e = change('tiny-rm', null);
  assert.equal(lm.models.get('tiny-rm'), null);
  assert.ok(!inConfig('tiny-rm'));
  const r = journal.restoreFor(e.id, ADMIN);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(lm.models.get('tiny-rm'), old);
  assert.ok(inConfig('tiny-rm'));
});

test('a model changed since is left as it is (409); a record compares field by field, not by its key order', () => {
  const e = change('tiny-since', model('tiny-since'));
  change('tiny-since', { ...lm.models.get('tiny-since'), ctx: 2048 });
  const r = journal.restoreFor(e.id, ADMIN);
  assert.equal(r.ok, false); assert.equal(r.status, 409);
  assert.equal(lm.models.get('tiny-since').ctx, 2048, 'untouched');
  // An entry whose "after" was written with another key order still matches the live record.
  const rec = LM.validateModel(model('tiny-order'));
  const reversed = Object.fromEntries(Object.entries(rec).reverse());
  const [p] = journal.recordChange('localmodels', [{ key: 'localmodels.tiny-order', before: undefined, after: reversed }], { actor: { kind: 'lead' }, pending: true });
  lm.models.upsert(rec); journal.commit([p]);
  assert.equal(journal.restoreFor(p.id, ADMIN).ok, true);
  assert.equal(lm.models.get('tiny-order'), null);
});

test('env lines: only the names are journaled, the values are nowhere in the journal file, and the entry cannot be restored', () => {
  const e = change('tiny-env', model('tiny-env', { env: ['HF_TOKEN=hf_SECRETVALUE_0001', 'CUDA_VISIBLE_DEVICES=7'] }));
  assert.deepEqual(e.after.env, ['HF_TOKEN', 'CUDA_VISIBLE_DEVICES']);
  assert.equal(e.restorable, false); assert.equal(e.exactEvidence, false);
  const text = fs.readFileSync(JOURNAL_FILE, 'utf8');
  assert.ok(!text.includes('SECRETVALUE') && !text.includes('CUDA_VISIBLE_DEVICES=7'), 'no env value in the journal');
  const r = journal.restoreFor(e.id, ADMIN);
  assert.equal(r.ok, false); assert.equal(r.status, 400);
  assert.ok(lm.models.get('tiny-env'), 'nothing changed');
  // Removing it later: the before side has env, so that entry is not restorable either.
  const rm = change('tiny-env', null);
  assert.equal(rm.restorable, false); assert.deepEqual(rm.before.env, ['HF_TOKEN', 'CUDA_VISIBLE_DEVICES']);
  // A key in the command line is scrubbed too, and that entry cannot be put back.
  const k = change('tiny-key', model('tiny-key', { cmd: 'srv --port ${PORT} --api-key sk-abcdefgh12345678 --hf-token=hfTOKEN0002' }));
  assert.equal(k.restorable, false);
  const t2 = fs.readFileSync(JOURNAL_FILE, 'utf8');
  assert.ok(!t2.includes('sk-abcdefgh12345678') && !t2.includes('hfTOKEN0002'), 'no key from the command in the journal');
  // An ordinary model file name with a long token is not mistaken for a secret.
  const ok = change('tiny-long', model('tiny-long', { cmd: 'srv --port ${PORT} -m /m/Qwen3-30B-A3B-Instruct-2507-Q4_K_M.gguf' }));
  assert.equal(ok.restorable, true);
});

test('a quoted multi-word credential: the whole field is left out of the journal (no word of it in the file), and the entry cannot be restored', () => {
  const e = change('tiny-quoted', model('tiny-quoted', {
    cmd: "srv --port ${PORT} --api-key 'QUOTEDWORDONE QUOTEDWORDTWO' --ctx 4",
    extraArgs: '--password "PWALPHA PWBETA PWGAMMA"',
    notes: 'plain note',
  }));
  assert.equal(e.restorable, false);
  assert.equal(e.after.cmd, '(left out: it held a credential)');
  assert.equal(e.after.extraArgs, '(left out: it held a credential)');
  assert.equal(e.after.notes, 'plain note', 'a field without a credential is kept');
  const text = fs.readFileSync(JOURNAL_FILE, 'utf8');
  for (const w of ['QUOTEDWORDONE', 'QUOTEDWORDTWO', 'PWALPHA', 'PWBETA', 'PWGAMMA']) assert.ok(!text.includes(w), `${w} is not in the journal file`);
  const r = journal.restoreFor(e.id, ADMIN);
  assert.equal(r.ok, false);
  assert.ok(lm.models.get('tiny-quoted'), 'nothing changed');
});

test('a URL with an embedded username:password (or a credential query parameter) in cmd, extraArgs, draftArgs or notes: the field is left out whole, neither part is in the journal file, the entry cannot be restored', () => {
  const e = change('tiny-urlcred', model('tiny-urlcred', {
    cmd: 'srv --port ${PORT} --model-url https://URLUSERONE:URLPASSONE@models.example/model.gguf',
    extraArgs: '--mmproj-url https://URLUSERTWO:URLPASSTWO@models.example/mm.gguf',
    notes: 'from https://URLUSERTHREE:URLPASSTHREE@host.example/x and https://host.example/y?access_token=URLQUERYSECRET',
  }));
  assert.equal(e.restorable, false);
  assert.equal(e.after.cmd, '(left out: it held a credential)');
  assert.equal(e.after.extraArgs, '(left out: it held a credential)');
  assert.equal(e.after.notes, '(left out: it held a credential)');
  const text = fs.readFileSync(JOURNAL_FILE, 'utf8');
  for (const w of ['URLUSERONE', 'URLPASSONE', 'URLUSERTWO', 'URLPASSTWO', 'URLUSERTHREE', 'URLPASSTHREE', 'URLQUERYSECRET']) assert.ok(!text.includes(w), `${w} is not in the journal file`);
  assert.equal(journal.restoreFor(e.id, ADMIN).ok, false);
  // draftArgs too (a llama.cpp entry)
  const d = change('tiny-urlcred-draft', { id: 'tiny-urlcred-draft', engine: 'llama.cpp', path: '/models/a.gguf', draft: '/models/d.gguf', draftArgs: '--x https://DRAFTUSER:DRAFTPASS@h.example/d' });
  assert.equal(d.restorable, false);
  assert.equal(d.after.draftArgs, '(left out: it held a credential)');
  const text2 = fs.readFileSync(JOURNAL_FILE, 'utf8');
  assert.ok(!text2.includes('DRAFTUSER') && !text2.includes('DRAFTPASS'));
  // a plain URL with no credential is kept as it is, and the entry stays restorable
  const p = change('tiny-url-plain', model('tiny-url-plain', { notes: 'from https://models.example/model.gguf?revision=main' }));
  assert.equal(p.restorable, true);
  assert.equal(p.after.notes, 'from https://models.example/model.gguf?revision=main');
});

test('members never restore a local model; an admin needs their own browser session; needsOwnSession is true', () => {
  const e = change('tiny-who', model('tiny-who'));
  assert.equal(journal.needsOwnSession('localmodels', e.key, null), true);
  const m = journal.restoreFor(e.id, { user: 'u_member', isAdmin: false, isAdminSession: false });
  assert.equal(m.ok, false); assert.equal(m.status, 403);
  const a = journal.restoreFor(e.id, { user: 'u_owner', isAdmin: true, isAdminSession: false });
  assert.equal(a.ok, false); assert.equal(a.status, 403);
  assert.ok(lm.models.get('tiny-who'), 'still there');
  assert.equal(journal.listFor({ user: 'u_member', isAdmin: false }).some((x) => x.id === e.id), false, 'a member does not see it');
});

test('the pages and the chat strip read "Local model <id>" with short summaries, not JSON', () => {
  const e = change('tiny-view', model('tiny-view', { ctx: 8192 }));
  const v = journal.viewEntry(e);
  assert.equal(v.name, 'Local model tiny-view');
  assert.equal(v.before, 'not set');
  assert.equal(v.after, 'command, context 8192, on');
  const e2 = change('tiny-view', { ...lm.models.get('tiny-view'), enabled: false, ctx: 0 });
  const v2 = journal.viewEntry(e2);
  assert.equal(v2.before, 'command, context 8192, on'); assert.equal(v2.after, 'command, default context, off');
  const H = require('../lib/ui-settings-help.js');
  // the strip words it as what Maestro did (the same file serves the desktop and the phone)
  assert.equal(H.changeLine(v), 'Added the local model tiny-view.');
  assert.equal(H.changeLine(v2), 'Changed the local model tiny-view.');
});

test('reconcile: a pending entry with no commit line is committed when local-models.json has its record, failed when it still has the old one', () => {
  const rec = LM.validateModel(model('tiny-rec'));
  const [done] = journal.recordChange('localmodels', [{ key: 'localmodels.tiny-rec', before: undefined, after: rec }], { actor: { kind: 'lead' }, pending: true });
  lm.models.upsert(rec);   // the write happened, the commit line did not (a crash)
  const [lost] = journal.recordChange('localmodels', [{ key: 'localmodels.tiny-lost', before: undefined, after: LM.validateModel(model('tiny-lost')) }], { actor: { kind: 'lead' }, pending: true });
  assert.equal(journal.get(done.id), null); assert.equal(journal.get(lost.id), null);
  const out = journal.reconcile();
  assert.ok(out.committed >= 1 && out.failed >= 1, JSON.stringify(out));
  assert.ok(journal.get(done.id), 'visible now');
  assert.equal(journal.get(lost.id), null, 'marked failed');
  const lines = fs.readFileSync(JOURNAL_FILE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(lines.some((l) => l.failedOf === lost.id));
});

test('a card change: Undo puts the old card (and its label) back; Undo of a first card makes the model automatic again; the journal holds the UUID and label', () => {
  const U1 = 'GPU-11111111-2222-3333-4444-555555555555', U2 = 'GPU-66666666-7777-8888-9999-aaaaaaaaaaaa';
  change('tiny-card', model('tiny-card', { gpu: U1, gpuName: 'GeForce RTX 5090, 32 GB' }));
  assert.equal(lm.models.get('tiny-card').gpu, U1);
  const old = lm.models.get('tiny-card');
  const e = change('tiny-card', { ...old, gpu: U2, gpuName: 'GeForce RTX 4090, 24 GB' });
  assert.equal(e.after.gpu, U2); assert.equal(e.before.gpu, U1); assert.equal(e.before.gpuName, 'GeForce RTX 5090, 32 GB');
  assert.equal(e.restorable, true);
  const r = journal.restoreFor(e.id, ADMIN);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(lm.models.get('tiny-card'), old);
  assert.equal(fileModels().find((m) => m.id === 'tiny-card').gpu, U1);
  // the first card, then automatic: Undo of "automatic" brings the card back; Undo of the card's first choice leaves none
  const e2 = change('tiny-auto', model('tiny-auto'));
  const e3 = change('tiny-auto', { ...lm.models.get('tiny-auto'), gpu: U2, gpuName: 'GeForce RTX 4090, 24 GB' });
  assert.equal(lm.models.get('tiny-auto').gpu, U2);
  assert.equal(journal.restoreFor(e3.id, ADMIN).ok, true);
  assert.equal(lm.models.get('tiny-auto').gpu, undefined); assert.equal(lm.models.get('tiny-auto').gpuName, undefined);
  assert.ok(!('gpu' in fileModels().find((m) => m.id === 'tiny-auto')));
  assert.ok(e2);
});
