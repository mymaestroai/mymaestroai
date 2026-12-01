'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const crypto = require('node:crypto');
const { createIdentity } = require('../lib/net/identity');
const { createKeys } = require('../lib/net/keys');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mmnet-keys-'));
function folder(withKey = true) {
  const dir = tmp();
  if (withKey) fs.writeFileSync(path.join(dir, '.auth-key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return dir;
}
const sha = (b) => crypto.createHash('sha256').update(b).digest();
const route = () => `m${crypto.randomBytes(16).toString('hex')}`;
async function makeLink(keys, linkId) {
  const p = await keys.newPending();
  keys.adoptPending(p.pairId, linkId);
  return p;
}

test('identity: id made once with 0600, home is the hash of the real path', () => {
  const dir = tmp();
  const id = createIdentity({ dataDir: dir });
  const a = id.current();
  assert.match(a.install, /^[0-9a-f]{32}$/);
  assert.strictEqual(a.home, crypto.createHash('sha256').update(fs.realpathSync(dir)).digest('hex'));
  assert.deepStrictEqual(createIdentity({ dataDir: dir }).current(), a);
  assert.strictEqual(fs.statSync(path.join(dir, 'install-id')).mode & 0o777, 0o600);
});

test('identity: a damaged install-id throws EINSTALLID and is not overwritten', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'install-id'), 'junk');
  assert.throws(() => createIdentity({ dataDir: dir }).current(), (e) => e.code === 'EINSTALLID');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'install-id'), 'utf8'), 'junk');
});

test('keys: missing .auth-key gives NO_HUB_KEY and creates nothing', async () => {
  const dir = folder(false);
  const keys = createKeys({ dataDir: dir });
  await assert.rejects(() => keys.newPending(), (e) => e.code === 'NO_HUB_KEY');
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  assert.strictEqual(keys.bindingState(), 'none');
});

test('keys: pending -> adopt -> tls() works with tls.createSecureContext; cert SPKI equals spki()', async () => {
  const dir = folder();
  const keys = createKeys({ dataDir: dir });
  const p = await keys.newPending();
  assert.ok(Buffer.isBuffer(p.spki));
  assert.deepStrictEqual(p.fp, sha(p.spki));
  assert.strictEqual(keys.bindingState(), 'none');   // not on newPending
  assert.ok(tls.createSecureContext(keys.pendingTls(p.pairId)));
  keys.adoptPending(p.pairId, 'lk_0123456789abcdef');
  assert.strictEqual(keys.bindingState(), 'ok');
  const t = keys.tls('lk_0123456789abcdef');
  assert.ok(tls.createSecureContext(t));
  const cert = new crypto.X509Certificate(t.cert);
  assert.deepStrictEqual(cert.publicKey.export({ type: 'spki', format: 'der' }), keys.spki('lk_0123456789abcdef'));
  assert.deepStrictEqual(keys.spki('lk_0123456789abcdef'), p.spki);
  assert.deepStrictEqual(keys.fp('lk_0123456789abcdef'), p.fp);
  assert.strictEqual(cert.subject, 'CN=MyMaestroNet link');
  assert.strictEqual(cert.ca, false);
  assert.ok(!fs.existsSync(path.join(dir, 'net', 'keys', 'pending', p.pairId)));
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'net', 'keys', 'lk_0123456789abcdef')), ['pair.pem'], 'one file per pair');
  assert.strictEqual(fs.statSync(path.join(dir, 'net', 'keys', 'lk_0123456789abcdef', 'pair.pem')).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(path.join(dir, 'net', 'keys')).mode & 0o777, 0o700);
});

test('keys: dropPending removes the pending files', async () => {
  const dir = folder();
  const keys = createKeys({ dataDir: dir });
  const p = await keys.newPending();
  keys.dropPending(p.pairId);
  assert.throws(() => keys.pendingTls(p.pairId), (e) => e.code === 'NO_KEY');
});

test('keys: the key on disk is encrypted; an unencrypted replacement is refused', async () => {
  const dir = folder();
  const keys = createKeys({ dataDir: dir });
  await makeLink(keys, 'lk_aaaaaaaaaaaaaaaa');
  const f = path.join(dir, 'net', 'keys', 'lk_aaaaaaaaaaaaaaaa', 'pair.pem');
  const pem = fs.readFileSync(f, 'utf8');
  assert.match(pem, /^-----BEGIN ENCRYPTED PRIVATE KEY-----/);
  assert.match(pem, /-----BEGIN CERTIFICATE-----/, 'the certificate is in the same file');
  const plain = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  fs.writeFileSync(f, plain);
  assert.throws(() => keys.tls('lk_aaaaaaaaaaaaaaaa'), (e) => e.code === 'KEY_NOT_ENCRYPTED');
  assert.throws(() => keys.signWith('lk_aaaaaaaaaaaaaaaa', 'current', Buffer.from('x')), (e) => e.code === 'KEY_NOT_ENCRYPTED');
});

test('keys: a wrong .auth-key cannot open the keys; errors hold no path', async () => {
  const dir = folder();
  const keys = createKeys({ dataDir: dir });
  await makeLink(keys, 'lk_bbbbbbbbbbbbbbbb');
  fs.writeFileSync(path.join(dir, '.auth-key'), crypto.randomBytes(32).toString('hex'));
  let err;
  try { keys.tls('lk_bbbbbbbbbbbbbbbb'); } catch (e) { err = e; }
  assert.strictEqual(err.code, 'KEY_SECRET_WRONG');
  assert.ok(!err.message.includes(dir));
  assert.throws(() => keys.signWith('lk_bbbbbbbbbbbbbbbb', 'current', Buffer.from('x')), (e) => e.code === 'KEY_SECRET_WRONG');
});

test('keys: made in-process (no child process): encrypted on disk, the certificate verifies, CA false, no expiry', async () => {
  const dir = folder();
  const cp = require('node:child_process');
  const saved = { execFile: cp.execFile, spawn: cp.spawn };
  let started = 0;
  cp.execFile = () => { started += 1; throw new Error('no child process'); };
  cp.spawn = () => { started += 1; throw new Error('no child process'); };
  let p;
  try { p = await createKeys({ dataDir: dir }).newPending(); } finally { Object.assign(cp, saved); }
  assert.strictEqual(started, 0);
  const text = fs.readFileSync(path.join(dir, 'net', 'keys', 'pending', p.pairId, 'pair.pem'), 'utf8');
  assert.match(text, /^-----BEGIN ENCRYPTED PRIVATE KEY-----/);
  assert.doesNotMatch(text, /BEGIN (EC )?PRIVATE KEY/);
  const x = new crypto.X509Certificate(text.slice(text.indexOf('-----BEGIN CERTIFICATE-----')));
  assert.ok(x.verify(x.publicKey));
  assert.strictEqual(x.ca, false);
  assert.strictEqual(new Date(x.validTo).getUTCFullYear(), 9999);
  assert.deepStrictEqual(x.publicKey.export({ type: 'spki', format: 'der' }), p.spki);
});

test('keys: replace: signWith current/next verify; finishReplace switches; abortReplace keeps the old', async () => {
  const dir = folder();
  const keys = createKeys({ dataDir: dir });
  const id = 'lk_cccccccccccccccc';
  const p = await makeLink(keys, id);
  const data = Buffer.from('hello');
  const { spki: next } = await keys.beginReplace(id);
  assert.notDeepStrictEqual(next, p.spki);
  const pub = (s) => crypto.createPublicKey({ key: s, format: 'der', type: 'spki' });
  const sigOld = keys.signWith(id, 'current', data);
  const sigNew = keys.signWith(id, 'next', data);
  assert.ok(crypto.verify('sha256', data, pub(p.spki), sigOld));
  assert.ok(crypto.verify('sha256', data, pub(next), sigNew));
  assert.ok(!crypto.verify('sha256', data, pub(next), sigOld));
  assert.deepStrictEqual(keys.spki(id), p.spki);

  keys.abortReplace(id);
  assert.deepStrictEqual(keys.spki(id), p.spki);
  assert.ok(!fs.existsSync(path.join(dir, 'net', 'keys', id, 'next.pair.pem')));
  assert.throws(() => keys.signWith(id, 'next', data), (e) => e.code === 'NO_KEY');

  const again = await keys.beginReplace(id);
  keys.setPin(id, { peer: sha(Buffer.from(id)).toString('hex'), route: route() });
  await keys.confirmLive();
  assert.strictEqual(keys.pin(id).rekeyDue, true);
  keys.finishReplace(id);
  assert.strictEqual(keys.pin(id).rekeyDue, false, 'finishReplace clears rekeyDue');
  assert.deepStrictEqual(keys.spki(id), again.spki);
  assert.ok(tls.createSecureContext(keys.tls(id)));
  assert.ok(crypto.verify('sha256', data, pub(again.spki), keys.signWith(id, 'current', data)));
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'net', 'keys', id)).sort(), ['pair.pem']);
});

test('keys: pins', async () => {
  const dir = folder();
  const keys = createKeys({ dataDir: dir });
  const id = 'lk_dddddddddddddddd';
  const peer = sha(Buffer.from('peer')).toString('hex');
  const next = sha(Buffer.from('peer2')).toString('hex');
  const r = route();
  assert.strictEqual(keys.pin(id), null);
  keys.setPin(id, { peer, route: r });
  assert.deepStrictEqual(keys.pin(id), { peer, peerNext: null, route: r, rekeyDue: false });
  assert.strictEqual(keys.linkForRoute(r), id);
  assert.strictEqual(keys.linkForRoute(route()), null);
  assert.strictEqual(keys.linkForRoute('nonsense'), null);
  keys.offerPeerNext(id, next);
  assert.strictEqual(keys.pin(id).peerNext, next);
  assert.strictEqual(keys.promotePeerNext(id), true);
  assert.deepStrictEqual(keys.pin(id), { peer: next, peerNext: null, route: r, rekeyDue: false });
  assert.strictEqual(keys.promotePeerNext(id), false);
  assert.throws(() => keys.setPin(id, { peer: 'zz', route: r }), (e) => e.code === 'BAD_PIN');
  assert.throws(() => keys.setPin(id, { peer, route: 'x' }), (e) => e.code === 'BAD_PIN');
  const file = JSON.parse(fs.readFileSync(path.join(dir, 'net', 'keys', 'pins.json'), 'utf8'));
  assert.strictEqual(file.version, 1);
  // another instance sees it
  assert.strictEqual(createKeys({ dataDir: dir }).linkForRoute(r), id);
});

test('keys: dropLink removes files and pin', async () => {
  const dir = folder();
  const keys = createKeys({ dataDir: dir });
  const id = 'lk_eeeeeeeeeeeeeeee';
  await makeLink(keys, id);
  keys.setPin(id, { peer: sha(Buffer.from('a')).toString('hex'), route: route() });
  await keys.beginReplace(id);
  keys.dropLink(id);
  assert.ok(!fs.existsSync(path.join(dir, 'net', 'keys', id)));
  assert.strictEqual(keys.pin(id), null);
  assert.throws(() => keys.tls(id), (e) => e.code === 'NO_KEY');
});

test('keys: dropLink overwrites the key file with zeros before removing it', async () => {
  const dir = folder();
  const keys = createKeys({ dataDir: dir });
  const id = 'lk_ffffffffffffffff';
  await makeLink(keys, id);
  const f = path.join(dir, 'net', 'keys', id, 'pair.pem');
  const held = fs.openSync(f, 'r');   // keeps the inode readable after the unlink
  keys.dropLink(id);
  const buf = Buffer.alloc(4096);
  const n = fs.readSync(held, buf, 0, 4096, 0);
  fs.closeSync(held);
  assert.ok(n > 0);
  assert.ok(buf.subarray(0, n).every((b) => b === 0));
});

test('keys: binding: copy of the folder needs confirm, original stays ok; confirmLive on the copy', async () => {
  const dir = folder();
  const keys = createKeys({ dataDir: dir });
  const ids = ['lk_1111111111111111', 'lk_2222222222222222'];
  for (const id of ids) { await makeLink(keys, id); keys.setPin(id, { peer: sha(Buffer.from(id)).toString('hex'), route: route() }); }
  assert.strictEqual(keys.bindingState(), 'ok');

  const copy = path.join(tmp(), 'copy');
  fs.cpSync(dir, copy, { recursive: true });
  const k2 = createKeys({ dataDir: copy });
  assert.strictEqual(k2.bindingState(), 'needs-confirm');
  assert.strictEqual(keys.bindingState(), 'ok');

  const before = ids.map((id) => k2.spki(id));
  const done = await k2.confirmLive();
  assert.deepStrictEqual(done.slice().sort(), ids);
  for (const id of ids) {
    assert.ok(!fs.existsSync(path.join(copy, 'net', 'keys', id, 'next.pair.pem')), 'no beginReplace in confirmLive');
    assert.strictEqual(k2.pin(id).rekeyDue, true);
  }
  assert.deepStrictEqual(ids.map((id) => k2.spki(id)), before);
  assert.strictEqual(k2.bindingState(), 'ok');
  assert.strictEqual(keys.bindingState(), 'ok');
  assert.strictEqual(keys.pin(ids[0]).rekeyDue, false);
});

test('keys: a changed install-id gives needs-confirm', async () => {
  const dir = folder();
  const keys = createKeys({ dataDir: dir });
  await makeLink(keys, 'lk_3333333333333333');
  assert.strictEqual(keys.bindingState(), 'ok');
  fs.writeFileSync(path.join(dir, 'install-id'), `${crypto.randomBytes(16).toString('hex')}\n`);
  assert.strictEqual(keys.bindingState(), 'needs-confirm');
  await keys.confirmLive();
  assert.strictEqual(keys.bindingState(), 'ok');
});

test('keys: an identity that throws gives needs-confirm', async () => {
  const dir = folder();
  const keys = createKeys({ dataDir: dir });
  await makeLink(keys, 'lk_4444444444444444');
  const bad = createKeys({ dataDir: dir, identity: { current() { throw Object.assign(new Error('x'), { code: 'EINSTALLID' }); } } });
  assert.strictEqual(bad.bindingState(), 'needs-confirm');
});

test('keys: two instances on two folders do not see each other', async () => {
  const a = createKeys({ dataDir: folder() });
  const b = createKeys({ dataDir: folder() });
  await makeLink(a, 'lk_5555555555555555');
  assert.throws(() => b.tls('lk_5555555555555555'), (e) => e.code === 'NO_KEY');
  assert.strictEqual(b.bindingState(), 'none');
});

test('keys: bad ids are refused (no path tricks)', () => {
  const keys = createKeys({ dataDir: folder() });
  assert.throws(() => keys.tls('../x'), (e) => e.code === 'BAD_ID');
  assert.throws(() => keys.dropLink('a/b'), (e) => e.code === 'BAD_ID');
});

test('keys: the current pair switches atomically: a crash right before finishReplace\'s rename keeps the old pair; after it the new one', async () => {
  const dir = folder();
  const keys = createKeys({ dataDir: dir });
  const id = 'lk_7777777777777777';
  const p = await makeLink(keys, id);
  const { spki: next } = await keys.beginReplace(id);
  const linkDirPath = path.join(dir, 'net', 'keys', id);
  assert.deepStrictEqual(fs.readdirSync(linkDirPath).sort(), ['next.pair.pem', 'pair.pem']);
  // no file holds a certificate without its key
  for (const n of ['next.pair.pem', 'pair.pem']) {
    const t = fs.readFileSync(path.join(linkDirPath, n), 'utf8');
    assert.match(t, /BEGIN ENCRYPTED PRIVATE KEY/); assert.match(t, /BEGIN CERTIFICATE/);
  }
  // the crash: nothing more is called; a new process opens the folder
  const afterCrash = createKeys({ dataDir: dir });
  assert.ok(tls.createSecureContext(afterCrash.tls(id)), 'tls() works');
  assert.deepStrictEqual(afterCrash.spki(id), p.spki, 'with the old key');
  assert.deepStrictEqual(afterCrash.spki(id), spkiOfCertText(afterCrash.tls(id).cert));
  // and the replacement can still be finished
  afterCrash.finishReplace(id);
  const after = createKeys({ dataDir: dir });
  assert.deepStrictEqual(after.spki(id), next, 'the new key after finishReplace');
  assert.ok(tls.createSecureContext(after.tls(id)));
  assert.deepStrictEqual(fs.readdirSync(linkDirPath), ['pair.pem']);
});

function spkiOfCertText(cert) { return new crypto.X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' }); }

test('keys: identity holds a machine hash; the same folder with another machine-id file needs confirm; an old binding without machine needs confirm', async () => {
  const dir = folder();
  const m1 = path.join(tmp(), 'machine-id'); fs.writeFileSync(m1, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n');
  const m2 = path.join(tmp(), 'machine-id'); fs.writeFileSync(m2, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n');
  const none = path.join(tmp(), 'missing');
  const cur = createIdentity({ dataDir: dir, machineIdFiles: [m1] }).current();
  assert.strictEqual(cur.machine, crypto.createHash('sha256').update('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa').digest('hex'));
  assert.strictEqual(createIdentity({ dataDir: dir, machineIdFiles: [none, m1] }).current().machine, cur.machine, 'the next readable file is used');
  assert.strictEqual(createIdentity({ dataDir: dir, machineIdFiles: [none], homeMachineFile: null }).current().machine, 'none');
  assert.match(createIdentity({ dataDir: dir }).current().machine, /^([0-9a-f]{64}|none)$/);

  const keys = createKeys({ dataDir: dir, identity: createIdentity({ dataDir: dir, machineIdFiles: [m1] }) });
  await makeLink(keys, 'lk_8888888888888888');
  assert.strictEqual(keys.bindingState(), 'ok');
  assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'net', 'keys', 'binding.json'), 'utf8'))).sort(), ['home', 'install', 'machine']);
  // the same path, restored on another machine
  const other = createKeys({ dataDir: dir, identity: createIdentity({ dataDir: dir, machineIdFiles: [m2] }) });
  assert.strictEqual(other.bindingState(), 'needs-confirm');
  assert.strictEqual(keys.bindingState(), 'ok');
  await other.confirmLive();
  assert.strictEqual(other.bindingState(), 'ok');
  // an old binding.json without machine
  const old = JSON.parse(fs.readFileSync(path.join(dir, 'net', 'keys', 'binding.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'net', 'keys', 'binding.json'), JSON.stringify({ install: old.install, home: old.home }));
  assert.strictEqual(other.bindingState(), 'needs-confirm');
});

test('a missing hub key file is made through ensureHubKey (the accounts code), never by the key store itself', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmnet-ensure-'));
  const keyFile = path.join(dir, '.auth-key');
  let calls = 0;
  const keys = createKeys({ dataDir: dir, ensureHubKey: () => { calls += 1; fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 }); } });
  const p = await keys.newPending();
  assert.strictEqual(calls, 1);
  assert.ok(p.pairId);
  assert.ok(fs.existsSync(keyFile));
  // without ensureHubKey a missing file is still refused and nothing is made
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'mmnet-ensure-'));
  await assert.rejects(() => createKeys({ dataDir: dir2 }).newPending(), (e) => e.code === 'NO_HUB_KEY');
  assert.strictEqual(fs.existsSync(path.join(dir2, '.auth-key')), false);
});

test('identity: without system machine files a random id is made once OUTSIDE the data folder (0600 in a 0700 folder); another home file is another machine', async () => {
  const dir = folder();
  const none = path.join(tmp(), 'missing');
  const home1 = path.join(tmp(), 'home1', '.config', 'mymaestro', 'machine-id');
  const home2 = path.join(tmp(), 'home2', '.config', 'mymaestro', 'machine-id');
  const a = createIdentity({ dataDir: dir, machineIdFiles: [none], homeMachineFile: home1 }).current();
  assert.match(fs.readFileSync(home1, 'utf8').trim(), /^[0-9a-f]{32}$/);
  assert.strictEqual(fs.statSync(home1).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(path.dirname(home1)).mode & 0o777, 0o700);
  assert.strictEqual(a.machine, crypto.createHash('sha256').update(fs.readFileSync(home1, 'utf8').trim()).digest('hex'));
  assert.strictEqual(createIdentity({ dataDir: dir, machineIdFiles: [none], homeMachineFile: home1 }).current().machine, a.machine, 'made once, then read');
  assert.ok(!home1.startsWith(dir), 'not inside the data folder');
  // a system file still wins over the home file
  const sys = path.join(tmp(), 'machine-id'); fs.writeFileSync(sys, 'cccccccccccccccccccccccccccccccc\n');
  assert.notStrictEqual(createIdentity({ dataDir: dir, machineIdFiles: [sys], homeMachineFile: home1 }).current().machine, a.machine);

  const keys = createKeys({ dataDir: dir, identity: createIdentity({ dataDir: dir, machineIdFiles: [none], homeMachineFile: home1 }) });
  await makeLink(keys, 'lk_9999999999999999');
  assert.strictEqual(keys.bindingState(), 'ok');
  // the same data folder path (restored or copied) on a machine with another home file
  const copy = createKeys({ dataDir: dir, identity: createIdentity({ dataDir: dir, machineIdFiles: [none], homeMachineFile: home2 }) });
  assert.notStrictEqual(createIdentity({ dataDir: dir, machineIdFiles: [none], homeMachineFile: home2 }).current().machine, a.machine);
  assert.strictEqual(copy.bindingState(), 'needs-confirm');
  assert.strictEqual(keys.bindingState(), 'ok');
});

test('keys: when no machine id can be had at all (machine none) bindingState is needs-confirm, even for a binding made the same way', async () => {
  const dir = folder();
  const none = path.join(tmp(), 'missing');
  const keys = createKeys({ dataDir: dir, identity: createIdentity({ dataDir: dir, machineIdFiles: [none], homeMachineFile: null }) });
  assert.strictEqual(keys.bindingState(), 'none');
  await makeLink(keys, 'lk_aaaaaaaaaaaaaaaa');
  assert.strictEqual(createIdentity({ dataDir: dir, machineIdFiles: [none], homeMachineFile: null }).current().machine, 'none');
  assert.strictEqual(keys.bindingState(), 'needs-confirm');
});

test('identity: a placeholder machine id (uninitialized, all zero, short) does not count: the fallback outside the data folder is used', async () => {
  const dir = folder();
  const home = path.join(tmp(), 'cfg', 'machine-id');
  for (const text of ['uninitialized\n', '00000000000000000000000000000000\n', 'abc\n']) {
    const f = path.join(tmp(), 'machine-id'); fs.writeFileSync(f, text);
    const m = createIdentity({ dataDir: dir, machineIdFiles: [f], homeMachineFile: home }).current().machine;
    assert.strictEqual(m, crypto.createHash('sha256').update(fs.readFileSync(home, 'utf8').trim()).digest('hex'), JSON.stringify(text));
  }
  const nohome = path.join(tmp(), 'machine-id'); fs.writeFileSync(nohome, 'uninitialized\n');
  assert.strictEqual(createIdentity({ dataDir: dir, machineIdFiles: [nohome], homeMachineFile: null }).current().machine, 'none');
});

test('identity: an upper-case machine id counts and is hashed as written (bindings made before keep their value)', () => {
  const dir = folder();
  const f = path.join(tmp(), 'machine-id'); fs.writeFileSync(f, 'ABCDEF0123456789ABCDEF0123456789\n');
  const m = createIdentity({ dataDir: dir, machineIdFiles: [f], homeMachineFile: null }).current().machine;
  assert.strictEqual(m, crypto.createHash('sha256').update('ABCDEF0123456789ABCDEF0123456789').digest('hex'));
});
