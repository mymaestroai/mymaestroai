'use strict';
const untrustedLib = require(require('node:path').join(__dirname, '..', 'lib', 'untrusted')); untrustedLib.setEnabledForTest(false); require('node:test').after(() => untrustedLib.setEnabledForTest(null));
// Round-2 review fixes of the agent mailboxes, each with a test that fails on the code before the fix:
//  1. an attachment is written through a handle on the checked folder (a swap of the folder's name cannot redirect the write)
//  2. identity is strict (no stored identity, or an agent that cannot be told just now, is not "connected"; sign-in needs both)
//  3. an operation never moves on to another mailbox: a refresh that is thrown away ends it with "changed"
//  4. the watcher retries a message it could not read, pages through the whole window, and works through at most 200 a check
//  5. the approval check is made again right before the request that moves a message out of Spam
//  6. server.js hands the watcher the voice-call state
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startFakeGoogle, makeMessage } = require('./fixtures/fake-google');
const { makeEnv, connectMailbox } = require('./helpers/agent-mail-env');
const { createWatcher } = require('../lib/agent-mail/watcher');
const { createStore } = require('../lib/agent-mail/store');

const T0 = Date.UTC(2026, 11, 4, 12, 0, 0);
const GOOD = 'mx.google.com; dkim=pass header.i=@example.org; spf=pass; dmarc=pass header.from=example.org';
const AGENT = 'agent-a';
const SECRET = 'SECRET-BODY-TEXT';
const SECRET_ID = 'client-id-123456.apps.example.test';
const idOf = (t) => /message id (\S+)\)/.exec(t.text)[1];
const callbackFor = (env, s) => `http://localhost:${env.port}/callback?state=${new URL(s.url).searchParams.get('state')}&code=good-code`;

async function withEnv(fn, opts) {
  const g = await startFakeGoogle();
  const env = await makeEnv(g, opts);
  try { await fn(env, g); } finally { env.cleanup(); await g.close(); }
}

// ── 1. attachments: the folder is held, not re-found by its name ──
function attachmentFixture(g, name = 'a.txt', body = 'zz') {
  g.state.attachments['at1/a1'] = Buffer.from(body);
  return ['agent-a', 'at1', 'a1', name];
}

test('1. the folder is swapped for a link between the check and the open: nothing is written outside, and the save is refused', async () => {
  const hooks = {};
  await withEnv(async (env, g) => {
    await connectMailbox(env, AGENT);
    const dir = path.join(env.filesFor(AGENT), 'mail-attachments');
    fs.mkdirSync(dir, { recursive: true });
    const outside = path.join(env.dir, 'outside');
    fs.mkdirSync(outside);
    let ran = 0;
    hooks.afterCheck = (d) => { ran++; fs.renameSync(d, `${d}-moved`); fs.symlinkSync(outside, d); };
    await assert.rejects(() => env.service.gmail.saveAttachment(...attachmentFixture(g)), (e) => e.code === 'write');
    assert.equal(ran, 1, 'the swap happened between the check and the open');
    assert.deepEqual(fs.readdirSync(outside), [], 'nothing was written outside');
    assert.deepEqual(fs.readdirSync(`${dir}-moved`), [], 'nor into the folder that was moved away');
  }, { hooks });
});

test('1. the folder is replaced by another real folder between the check and the open: it is not the checked one (device and inode), so nothing is written', async () => {
  const hooks = {};
  await withEnv(async (env, g) => {
    await connectMailbox(env, AGENT);
    const dir = path.join(env.filesFor(AGENT), 'mail-attachments');
    fs.mkdirSync(dir, { recursive: true });
    hooks.afterCheck = (d) => { fs.renameSync(d, `${d}-moved`); fs.mkdirSync(d); };
    await assert.rejects(() => env.service.gmail.saveAttachment(...attachmentFixture(g)), (e) => e.code === 'write');
    assert.deepEqual(fs.readdirSync(dir), [], 'the replacement folder got nothing');
    assert.deepEqual(fs.readdirSync(`${dir}-moved`), []);
  }, { hooks });
});

test('1. the folder is swapped for a link after it was opened: the file still lands in the folder that was checked, nothing outside', async () => {
  const hooks = {};
  await withEnv(async (env, g) => {
    await connectMailbox(env, AGENT);
    const dir = path.join(env.filesFor(AGENT), 'mail-attachments');
    fs.mkdirSync(dir, { recursive: true });
    const outside = path.join(env.dir, 'outside');
    fs.mkdirSync(outside);
    let ran = 0;
    hooks.afterPin = (d) => { ran++; fs.renameSync(d, `${d}-held`); fs.symlinkSync(outside, d); };
    await env.service.gmail.saveAttachment(...attachmentFixture(g, 'a.txt', 'pinned'));
    assert.equal(ran, 1);
    assert.deepEqual(fs.readdirSync(outside), [], 'nothing was written outside');
    assert.equal(fs.readFileSync(path.join(`${dir}-held`, 'a.txt'), 'utf8'), 'pinned', 'the file is in the checked folder');
    assert.equal(fs.statSync(path.join(`${dir}-held`, 'a.txt')).mode & 0o777, 0o600);
  }, { hooks });
});

test('1. the folder is renamed (still inside the Files folder) after it was opened: the returned path is where the file really is', async () => {
  const hooks = {};
  await withEnv(async (env, g) => {
    await connectMailbox(env, AGENT);
    fs.mkdirSync(env.filesFor(AGENT), { recursive: true });
    const root = fs.realpathSync(env.filesFor(AGENT));
    const dir = path.join(root, 'mail-attachments');
    fs.mkdirSync(dir, { recursive: true });
    hooks.afterPin = (d) => fs.renameSync(d, path.join(root, 'renamed-attachments'));
    const shown = await env.service.gmail.saveAttachment(...attachmentFixture(g, 'a.txt', 'moved'));
    assert.equal(shown, path.join(root, 'renamed-attachments', 'a.txt'));
    assert.equal(fs.readFileSync(shown, 'utf8'), 'moved', 'the returned path exists on disk');
  }, { hooks });
});

test('1. the folder is moved outside the Files folder after it was opened: only the plain mail-attachments/<name> is returned', async () => {
  const hooks = {};
  await withEnv(async (env, g) => {
    await connectMailbox(env, AGENT);
    fs.mkdirSync(env.filesFor(AGENT), { recursive: true });
    const root = fs.realpathSync(env.filesFor(AGENT));
    fs.mkdirSync(path.join(root, 'mail-attachments'), { recursive: true });
    const elsewhere = path.join(env.dir, 'elsewhere');
    hooks.afterPin = (d) => fs.renameSync(d, elsewhere);
    const shown = await env.service.gmail.saveAttachment(...attachmentFixture(g, 'a.txt', 'out'));
    assert.equal(shown, path.join('mail-attachments', 'a.txt'));
    assert.ok(!path.isAbsolute(shown), 'no path outside the Files folder is shown');
  }, { hooks });
});

test('1. a normal save works and returns the path in the folder; a taken name gets the next free one', async () => {
  await withEnv(async (env, g) => {
    await connectMailbox(env, AGENT);
    const dir = path.join(env.filesFor(AGENT), 'mail-attachments');
    const first = await env.service.gmail.saveAttachment(...attachmentFixture(g, 'a.txt', 'one'));
    const second = await env.service.gmail.saveAttachment(...attachmentFixture(g, 'a.txt', 'two'));
    assert.equal(first, path.join(dir, 'a.txt'));
    assert.equal(second, path.join(dir, 'a-1.txt'));
    assert.equal(fs.readFileSync(first, 'utf8'), 'one');
    assert.equal(fs.readFileSync(second, 'utf8'), 'two');
  });
});

test('1. a write that fails empties the file through its own descriptor and never unlinks by name: another file put at that name meanwhile survives', async () => {
  const hooks = {};
  const realUnlink = fs.unlinkSync;
  let unlinks = 0;
  fs.unlinkSync = (...a) => { unlinks++; return realUnlink(...a); };
  try {
    await withEnv(async (env, g) => {
      await connectMailbox(env, AGENT);
      const dir = path.join(env.filesFor(AGENT), 'mail-attachments');
      hooks.beforeWrite = (fd, name, d) => {
        fs.writeSync(fd, Buffer.from('partial data'));                            // some data is already in the file ...
        fs.renameSync(path.join(d, name), path.join(d, 'moved-away.txt'));        // ... then the entry is moved away and another file takes the name
        fs.writeFileSync(path.join(d, name), 'someone else\'s file');
        throw new Error('disk full');
      };
      await assert.rejects(() => env.service.gmail.saveAttachment(...attachmentFixture(g, 'a.txt', 'zz')), (e) => e.code === 'write' && e.message === 'The attachment could not be saved.');
      assert.equal(unlinks, 0, 'nothing was unlinked by name');
      assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'someone else\'s file', 'the other file is untouched');
      assert.equal(fs.statSync(path.join(dir, 'moved-away.txt')).size, 0, 'the file that was made holds no data any more');
    }, { hooks });
  } finally { fs.unlinkSync = realUnlink; }
});

test('1. a write that fails leaves no data in the file that was made, and the error is the plain one', async () => {
  const hooks = {};
  await withEnv(async (env, g) => {
    await connectMailbox(env, AGENT);
    const dir = path.join(env.filesFor(AGENT), 'mail-attachments');
    hooks.beforeWrite = (fd) => { fs.writeSync(fd, Buffer.from('partial data')); throw new Error('disk full'); };
    await assert.rejects(() => env.service.gmail.saveAttachment(...attachmentFixture(g, 'a.txt', 'zz')), (e) => e.code === 'write');
    for (const n of fs.readdirSync(dir)) assert.equal(fs.statSync(path.join(dir, n)).size, 0, `${n} holds no data`);
  }, { hooks });
});

// ── 1b. the mailbox or the agent changes while the attachment is downloaded ──
test('1. the agent is replaced (its identity changes) while the attachment downloads: MailError changed, nothing is written in the Files folder', async () => {
  const ids = { [AGENT]: `box:${AGENT}` };
  await withEnv(async (env, g) => {
    await connectMailbox(env, AGENT);
    const args = attachmentFixture(g);
    let hit = 0;
    g.state.onRequest = (rec) => { if (/\/attachments\//.test(rec.path)) { hit++; ids[AGENT] = 'box:another-agent-with-the-same-name'; } };
    await assert.rejects(() => env.service.gmail.saveAttachment(...args), (e) => e.code === 'changed' && /changed while this was running/.test(e.message));
    assert.equal(hit, 1, 'the identity changed during the download');
    assert.equal(fs.existsSync(path.join(env.filesFor(AGENT), 'mail-attachments')), false, 'no folder, no file');
  }, { identityOf: (a) => ids[a] || null });
});

test('1. the mailbox is reconnected (a new sign-in) while the attachment downloads: MailError changed, nothing is written in the Files folder', async () => {
  await withEnv(async (env, g) => {
    await connectMailbox(env, AGENT);
    const args = attachmentFixture(g);
    const { store, oauth, gmail } = env.service;
    let done = false;
    g.state.onRequest = async (rec) => {
      if (done || !/\/attachments\//.test(rec.path)) return;
      done = true;
      store.disconnect(AGENT);
      const s2 = await oauth.start({ agent: AGENT, local: false });
      await oauth.paste(AGENT, s2.id, callbackFor(env, s2));
    };
    await assert.rejects(() => gmail.saveAttachment(...args), (e) => e.code === 'changed');
    assert.equal(done, true);
    assert.equal(fs.existsSync(path.join(env.filesFor(AGENT), 'mail-attachments')), false, 'no folder, no file');
  });
});

test('1. where the folder cannot be held (no /proc/self/fd), saving is refused with a plain answer and nothing is fetched or written', async () => {
  await withEnv(async (env, g) => {
    await connectMailbox(env, AGENT);
    const before = g.state.requests.length;
    await assert.rejects(() => env.service.gmail.saveAttachment(...attachmentFixture(g)), (e) => e.code === 'write' && e.message === 'Saving attachments is not available on this computer; read the message with mail_read instead.');
    assert.equal(g.state.requests.length, before, 'no request to Gmail');
    assert.equal(fs.existsSync(path.join(env.filesFor(AGENT), 'mail-attachments')), false);
  }, { pinSupported: false });
});

// ── 2. identity is strict ──
test('2. a mailbox record without a stored identity is not connected (no token, no address, not watched)', async () => {
  await withEnv(async (env) => {
    await connectMailbox(env, AGENT);
    env.service.store.setApproved(AGENT, ['sender@example.org']);
    const doc = JSON.parse(fs.readFileSync(env.file, 'utf8'));
    doc.mailboxes[AGENT].identity = null;
    fs.writeFileSync(env.file, JSON.stringify(doc));
    const store = createStore({ file: env.file, keyFile: env.keyFile, identityOf: (n) => `box:${n}`, zoneFor: () => 'UTC' });
    assert.equal(store.hasMailbox(AGENT), false);
    assert.equal(store.statusOf(AGENT), 'none');
    assert.equal(store.readToken(AGENT), null);
    assert.equal(store.addressOf(AGENT), null);
    assert.deepEqual(store.watchable(), []);
    assert.equal(store.mailboxPublic(AGENT).status, 'none');
  });
});

test('2. an agent that cannot be looked up just now: a retryable refusal for the token, the watcher skips the mailbox for that tick', async () => {
  const ids = { [AGENT]: `box:${AGENT}` };
  await rig(async ({ g, env, store, watcher, add, calls }) => {
    add('m1');
    ids[AGENT] = null;   // the agent list cannot be read
    await assert.rejects(() => env.service.gmail.getAccessToken(AGENT), (e) => e.code === 'unavailable' && e.message === 'This agent could not be looked up just now. Try again in a moment.');
    const n = g.state.requests.length;
    await watcher.tick();
    assert.equal(g.state.requests.length, n, 'no request to Gmail for that mailbox');
    assert.equal(calls.turns.length, 0);
    assert.equal(store.hasMailbox(AGENT), false);
    ids[AGENT] = `box:${AGENT}`;   // readable again: the mailbox is as it was
    await watcher.tick();
    assert.equal(calls.turns.length, 1);
  }, { ids });
});

test('2. a sign-in finished while the agent cannot be looked up connects nothing and says to try again', async () => {
  const ids = { [AGENT]: 'box:one' };
  await withEnv(async (env) => {
    const { store, oauth } = env.service;
    store.setClient({ clientId: SECRET_ID, clientSecret: 'client-secret-value' });
    const s = await oauth.start({ agent: AGENT, local: false });
    ids[AGENT] = null;
    const r = await oauth.paste(AGENT, s.id, callbackFor(env, s));
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'unavailable');
    assert.match(r.message, /could not be looked up just now/);
    assert.match(r.message, /start the sign-in again/i);
    assert.equal(store.mailboxPublic(AGENT).status, 'none');
    assert.equal(oauth.status(AGENT, s.id).state, 'failed');
  }, { identityOf: (a) => ids[a] || null });
});

test('2. a sign-in that began when the agent could not be told (no identity seen) cannot connect it later', async () => {
  const ids = { [AGENT]: null };
  await withEnv(async (env) => {
    const { store, oauth } = env.service;
    store.setClient({ clientId: SECRET_ID, clientSecret: 'client-secret-value' });
    const s = await oauth.start({ agent: AGENT, local: false });
    ids[AGENT] = 'box:one';
    const r = await oauth.paste(AGENT, s.id, callbackFor(env, s));
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'unavailable');
    assert.equal(store.mailboxPublic(AGENT).status, 'none');
  }, { identityOf: (a) => ids[a] || null });
});

// ── 3. one operation, one mailbox ──
test('3. a reconnect while the token is refreshed: the draft is not created in the new mailbox and the operation says it was changed', async () => {
  const g = await startFakeGoogle();
  g.state.expiresIn = 1;   // the token is inside the 60 s margin: the draft needs a refresh first
  const env = await makeEnv(g);
  try {
    await connectMailbox(env, AGENT);
    const { store, oauth, gmail } = env.service;
    let done = false; let reconnected = null;
    g.state.onRequest = async (rec) => {
      if (done || rec.path !== '/token' || !rec.form || rec.form.grant_type !== 'refresh_token') return;
      done = true;
      g.state.expiresIn = 3600; g.state.profileAddress = 'mailbox-b@example.com';
      store.disconnect(AGENT);
      const s2 = await oauth.start({ agent: AGENT, local: false });
      reconnected = (await oauth.paste(AGENT, s2.id, callbackFor(env, s2))).ok;
    };
    await assert.rejects(() => gmail.createDraft(AGENT, { to: ['someone@example.org'], subject: 'Hi', text: 'Hello' }), (e) => e.code === 'changed' && e.message === 'The mailbox was changed while this was running; nothing was done. Try again.');
    assert.equal(reconnected, true, 'the other mailbox was connected while the refresh was out');
    assert.equal(g.state.requests.filter((r) => r.method === 'POST' && /\/drafts$/.test(r.path)).length, 0, 'no draft anywhere');
    assert.equal(store.addressOf(AGENT), 'mailbox-b@example.com');
  } finally { env.cleanup(); await g.close(); }
});

test('3. a read that began before a reconnect also ends with "changed" instead of using the new mailbox', async () => {
  const g = await startFakeGoogle();
  g.state.expiresIn = 1;
  const env = await makeEnv(g);
  try {
    await connectMailbox(env, AGENT);
    g.state.messages.m1 = makeMessage({ id: 'm1', text: 'x' });
    const { store, oauth, gmail } = env.service;
    let done = false;
    g.state.onRequest = async (rec) => {
      if (done || rec.path !== '/token' || !rec.form || rec.form.grant_type !== 'refresh_token') return;
      done = true; g.state.expiresIn = 3600;
      store.disconnect(AGENT);
      const s2 = await oauth.start({ agent: AGENT, local: false });
      await oauth.paste(AGENT, s2.id, callbackFor(env, s2));
    };
    const before = g.state.requests.length;
    await assert.rejects(() => gmail.getMessage(AGENT, 'm1'), (e) => e.code === 'changed');
    assert.equal(g.state.requests.slice(before).filter((r) => /\/messages\/m1$/.test(r.path)).length, 0, 'the message was never asked for');
  } finally { env.cleanup(); await g.close(); }
});

// ── the watcher rig (identity map, a wrapped getMessage that can be made to fail, a log) ──
async function rig(fn, { approved = ['sender@example.org'], ids = { 'agent-a': 'box:agent-a', 'agent-b': 'box:agent-b' } } = {}) {
  const g = await startFakeGoogle();
  const clk = { t: T0 };
  const now = () => clk.t;
  const env = await makeEnv(g, { now, identityOf: (a) => ids[a] || null });
  try {
    await connectMailbox(env, AGENT);
    env.service.store.setApproved(AGENT, approved);
    const calls = { turns: [] };
    const failing = new Set();
    const counts = { reads: 0 };
    const logs = [];
    const real = env.service.gmail;
    const gone = new Set();   // ids Gmail answers 404 for
    const gmail = { ...real, getMessage: async (agent, id, o) => {
      if (gone.has(id)) { counts.reads++; throw Object.assign(new Error(`no such message ${SECRET}`), { code: 'not_found' }); }
      if (failing.has(id)) { counts.reads++; throw Object.assign(new Error(`could not read ${SECRET}`), { code: 'network' }); }
      return real.getMessage(agent, id, o);
    } };
    const watcher = createWatcher({
      service: { store: env.service.store, gmail }, now, pollMs: 15000, log: (m) => logs.push(m),
      startTurn: async (agent, text, opts) => { calls.turns.push({ agent, text, opts }); return { done: Promise.resolve('') }; },
      interject: async () => ({ success: true }), isBusy: () => false, onVoiceCall: () => false, notifyOwner: async () => {},
      ownerName: () => 'Owner', agentDisplay: () => 'Agent A',
    });
    const add = (id, o = {}) => { g.state.messages[id] = makeMessage({ id, text: SECRET, labels: ['INBOX'], internalDate: clk.t, authResults: GOOD, ...o }); return g.state.messages[id]; };
    const modifies = () => g.state.requests.filter((r) => r.method === 'POST' && /\/modify$/.test(r.path));
    await watcher.tick();   // the first check: records since
    clk.t += 1000;
    await fn({ g, env, clk, calls, watcher, add, modifies, store: env.service.store, failing, gone, counts, logs });
  } finally { env.cleanup(); await g.close(); }
}
const MANY = ['s0@example.org', 's1@example.org', 's2@example.org'];

// ── 4. the watcher's retry map, paging and work limit ──
// A watcher over a stand-in Gmail whose list has `total` ids (25 a page, a next page while any are left); every read says "gone".
function cappedWatcher({ env, clk, total, logs, notices, failNotice }) {
  const gmail = {
    getMessage: async () => { throw Object.assign(new Error('gone'), { code: 'not_found' }); },
    modifyLabels: async () => {},
    listIds: async (agent, q, max, token) => {
      const at = token ? Number(token) : 0;
      const out = Array.from({ length: Math.max(0, Math.min(max, total.n - at)) }, (_, i) => ({ id: `c${at + i}`, threadId: 't' }));
      out.nextPageToken = at + max < total.n ? String(at + max) : null;
      return out;
    },
  };
  return createWatcher({
    service: { store: env.service.store, gmail }, now: () => clk.t, log: (m) => logs.push(m),
    startTurn: async () => ({ done: Promise.resolve('') }), interject: async () => ({ success: true }),
    notifyOwner: async (agent, text, opts) => { if (failNotice && failNotice.on) throw new Error('phone down'); notices.push({ agent, text, opts }); },
  });
}

test('4. a capped window (2001 ids, a next page left): one log line and one notice per day; none for exactly 2000; a new one the next day; no sender address or subject in either', async () => {
  await rig(async ({ env, clk, store }) => {
    const logs = []; const notices = []; const total = { n: 2001 };
    const w = cappedWatcher({ env, clk, total, logs, notices });
    const address = store.addressOf(AGENT);
    await w.tick();
    const capLogs = () => logs.filter((l) => /more than 2000 messages/.test(l));
    assert.equal(capLogs().length, 1, 'one log line');
    assert.equal(notices.length, 1, 'one notice');
    assert.equal(notices[0].text, `More than 2,000 messages arrived in ${address} in 2 days; some older ones weren't checked.`);
    for (const s of MANY) { assert.ok(!notices[0].text.includes(s) && !logs.join('\n').includes(s), 'no sender address'); }
    assert.ok(!notices[0].text.includes(SECRET) && !logs.join('\n').includes(SECRET), 'no subject or body');
    assert.match(store.watchOf(AGENT).cappedNotice, /^\d{4}-\d{2}-\d{2}$/, 'the day is remembered in the watch state');
    clk.t += 15000;
    await w.tick();
    assert.equal(notices.length, 1, 'a second check the same day sends no second notice');
    assert.equal(capLogs().length, 1);
    clk.t += 25 * 60 * 60 * 1000;
    await w.tick();
    assert.equal(notices.length, 2, 'the next day: a new notice');
    // exactly 2000 ids and no next page: nothing
    total.n = 2000;
    clk.t += 25 * 60 * 60 * 1000;
    await w.tick();
    assert.equal(notices.length, 2, 'exactly 2000 with no next page: no notice');
  }, { approved: MANY });
});

test('4. a capped-window notice that fails is not marked sent: it is tried again at the next check the same day', async () => {
  await rig(async ({ env, clk, store }) => {
    const logs = []; const notices = []; const total = { n: 2500 }; const failNotice = { on: true };
    const w = cappedWatcher({ env, clk, total, logs, notices, failNotice });
    await w.tick();
    assert.equal(notices.length, 0);
    assert.equal(store.watchOf(AGENT).cappedNotice, '', 'not marked sent');
    failNotice.on = false;
    clk.t += 15000;
    await w.tick();
    assert.equal(notices.length, 1, 'tried again and sent');
    assert.ok(store.watchOf(AGENT).cappedNotice);
  }, { approved: MANY });
});

test('4. a message whose read failed is read again at the next check and delivered, although the first page is all seen', async () => {
  await rig(async ({ g, clk, calls, watcher, add, store, failing, logs }) => {
    for (let i = 1; i <= 25; i++) add(`n${String(i).padStart(2, '0')}`, { from: `s${i % 3}@example.org` });   // 25 newer ones fill the first page
    add('old', { from: 's0@example.org' });                                                                  // the older one is on page 2
    failing.add('old');
    await watcher.tick();
    assert.equal(calls.turns.length, 25, 'the newer messages were delivered');
    assert.equal(store.watchOf(AGENT).seen.old, undefined);
    assert.equal(store.watchOf(AGENT).retry.old.tries, 1, 'the failed read is remembered');
    assert.equal(logs.some((l) => l.includes(SECRET)), false, 'no content in the log');
    failing.clear();
    clk.t += 15000;   // its first wait (15 s) is over
    await watcher.tick();
    assert.equal(calls.turns.length, 26);
    assert.equal(idOf(calls.turns[25]), 'old');
    assert.ok(store.watchOf(AGENT).seen.old);
    assert.deepEqual(store.watchOf(AGENT).retry, {}, 'cleared once delivered');
    void g;
  }, { approved: MANY });
});

test('4. a message that keeps failing is not given up after any number of tries (the waits grow), only after 2 days (and is not found again as new)', async () => {
  await rig(async ({ clk, calls, watcher, add, store, failing, counts, logs }) => {
    add('stuck');
    failing.add('stuck');
    for (let i = 0; i < 40; i++) { await watcher.tick(); clk.t += 15000; }   // 10 minutes of ticks, all failing
    const e = store.watchOf(AGENT).retry.stuck;
    assert.ok(e, 'still waiting to be read');
    assert.ok(e.tries >= 5 && e.tries < 20, `the waits grow, so far fewer tries than ticks: ${e.tries}`);
    assert.equal(counts.reads, e.tries);
    assert.equal(store.watchOf(AGENT).seen.stuck, undefined, 'not given up');
    assert.equal(logs.some((l) => /gave up/.test(l)), false);
    clk.t += 2 * 24 * 60 * 60 * 1000 + 60000;
    await watcher.tick();
    assert.deepEqual(store.watchOf(AGENT).retry, {});
    assert.ok(store.watchOf(AGENT).seen.stuck, 'not found again as a new message');
    assert.equal(logs.filter((l) => /gave up reading a message of agent-a/.test(l)).length, 1);
    const reads = counts.reads;
    await watcher.tick();
    assert.equal(counts.reads, reads, 'not read any more');
    assert.equal(calls.turns.length, 0);
    assert.equal(logs.some((l) => l.includes(SECRET)), false);
  });
});

test('4. a Gmail outage of more than 10 minutes (every check fails) and then recovery: the message is still delivered, once', async () => {
  await rig(async ({ clk, calls, watcher, add, store, failing, logs }) => {
    add('m1');
    failing.add('m1');
    for (let i = 0; i < 45; i++) { await watcher.tick(); clk.t += 15000; }   // 11 minutes, 45 checks, all failing (the old limit of 20 would have given up)
    assert.equal(calls.turns.length, 0);
    assert.ok(store.watchOf(AGENT).retry.m1, 'still remembered');
    assert.equal(store.watchOf(AGENT).seen.m1, undefined);
    failing.clear();   // Gmail is back
    clk.t += 30 * 60 * 1000;   // the longest wait there is
    await watcher.tick();
    assert.equal(calls.turns.length, 1);
    assert.equal(idOf(calls.turns[0]), 'm1');
    assert.ok(store.watchOf(AGENT).seen.m1);
    assert.deepEqual(store.watchOf(AGENT).retry, {});
    await watcher.tick();
    assert.equal(calls.turns.length, 1, 'once');
    assert.equal(logs.some((l) => /gave up/.test(l) || l.includes(SECRET)), false);
  });
});

test('4. the backoff: no attempt before nextTs; each failure doubles the wait from 15 s, up to 30 minutes', async () => {
  await rig(async ({ clk, watcher, add, store, failing, counts }) => {
    add('m1');
    failing.add('m1');
    await watcher.tick();
    assert.equal(counts.reads, 1);
    assert.equal(store.watchOf(AGENT).retry.m1.nextTs, clk.t + 15000, 'first failure: 15 s');
    clk.t += 14000;
    await watcher.tick();
    assert.equal(counts.reads, 1, 'too early: not read');
    assert.equal(store.watchOf(AGENT).retry.m1.tries, 1);
    clk.t += 1000;
    await watcher.tick();
    assert.equal(counts.reads, 2, 'due: read');
    assert.equal(store.watchOf(AGENT).retry.m1.tries, 2);
    assert.equal(store.watchOf(AGENT).retry.m1.nextTs, clk.t + 30000, 'second failure: 30 s');
    clk.t += 29999;
    await watcher.tick();
    assert.equal(counts.reads, 2);
    clk.t += 1;
    await watcher.tick();
    assert.equal(counts.reads, 3);
    assert.equal(store.watchOf(AGENT).retry.m1.nextTs, clk.t + 60000, 'third failure: 60 s');
    for (let i = 0; i < 15; i++) { clk.t = store.watchOf(AGENT).retry.m1.nextTs; await watcher.tick(); }
    assert.equal(store.watchOf(AGENT).retry.m1.nextTs, clk.t + 30 * 60 * 1000, 'never longer than 30 minutes');
  });
});

test('4. Gmail answers 404 for a message: it is dropped at once (not kept, not read again, not found again as new)', async () => {
  await rig(async ({ clk, calls, watcher, add, store, failing, gone, counts, logs }) => {
    add('g1');
    gone.add('g1');
    await watcher.tick();
    assert.equal(counts.reads, 1);
    assert.deepEqual(store.watchOf(AGENT).retry, {});
    assert.ok(store.watchOf(AGENT).seen.g1);
    // one that failed earlier for another reason and is then gone
    add('g2');
    failing.add('g2');
    await watcher.tick();
    assert.ok(store.watchOf(AGENT).retry.g2);
    failing.clear(); gone.add('g2');
    clk.t += 15000;
    const reads = counts.reads;
    await watcher.tick();
    assert.equal(counts.reads, reads + 1);
    assert.deepEqual(store.watchOf(AGENT).retry, {});
    assert.ok(store.watchOf(AGENT).seen.g2);
    await watcher.tick();
    assert.equal(counts.reads, reads + 1, 'not read again');
    assert.equal(calls.turns.length, 0);
    assert.equal(logs.some((l) => l.includes(SECRET)), false);
  });
});

test('4. more than 200 new messages are delivered across several checks, none lost and none twice', async () => {
  const approved = Array.from({ length: 25 }, (_, k) => `u${k}@example.org`);   // 18 each: under the 20-an-hour limit
  await rig(async ({ calls, watcher, add, store }) => {
    for (let i = 1; i <= 450; i++) add(`b${String(i).padStart(3, '0')}`, { from: `u${i % 25}@example.org` });
    await watcher.tick();
    assert.equal(calls.turns.length, 200, 'one check does at most 200');
    assert.equal(Object.keys(store.watchOf(AGENT).seen).length, 200);
    // oldest first: Gmail lists newest first, so the oldest ids (b450 ...) come out first
    assert.deepEqual(calls.turns.slice(0, 3).map(idOf), ['b450', 'b449', 'b448']);
    await watcher.tick();
    assert.equal(calls.turns.length, 400);
    await watcher.tick();
    assert.equal(calls.turns.length, 450);
    const ids = calls.turns.map(idOf);
    assert.equal(new Set(ids).size, 450, 'every message once');
    await watcher.tick();
    assert.equal(calls.turns.length, 450, 'nothing more');
  }, { approved });
});

// ── 5. the approval is checked again right before the request is sent ──
test('5. the sender is un-approved while the token is refreshed for the move out of Spam: no modify request reaches Gmail', async () => {
  await rig(async ({ g, calls, watcher, add, modifies, store }) => {
    add('m1', { labels: ['SPAM'] });
    g.state.onRequest = async (rec) => {
      // the message has been read: now the stored token runs out, so the move needs a refresh ...
      if (rec.method === 'GET' && /\/messages\/m1$/.test(rec.path)) store.writeToken(AGENT, { ...store.readToken(AGENT), expiry_date: 1 });
      // ... and while Google answers that refresh the owner removes the sender
      if (rec.path === '/token' && rec.form && rec.form.grant_type === 'refresh_token') store.setApproved(AGENT, ['someone-else@example.org']);
    };
    await watcher.tick();
    assert.equal(g.state.requests.some((r) => r.path === '/token' && r.form && r.form.grant_type === 'refresh_token'), true, 'the refresh did happen');
    assert.equal(modifies().length, 0, 'the move was never sent');
    assert.deepEqual(g.state.messages.m1.labelIds, ['SPAM']);
    assert.equal(calls.turns.length, 0, 'no notice');
    assert.ok(store.watchOf(AGENT).seen.m1);
  });
});

test('5. modifyLabels with a precheck that says no sends nothing and says it is stale; with yes it is sent', async () => {
  await withEnv(async (env, g) => {
    await connectMailbox(env, AGENT);
    g.state.messages.m1 = makeMessage({ id: 'm1', text: 'x', labels: ['SPAM'] });
    const { gmail } = env.service;
    const modifies = () => g.state.requests.filter((r) => r.method === 'POST' && /\/modify$/.test(r.path));
    let asked = 0;
    await assert.rejects(() => gmail.modifyLabels(AGENT, 'm1', ['INBOX'], ['SPAM'], { precheck: () => { asked++; return false; } }), (e) => e.code === 'stale');
    assert.equal(asked, 1);
    assert.equal(modifies().length, 0);
    await gmail.modifyLabels(AGENT, 'm1', ['INBOX'], ['SPAM'], { precheck: () => true });
    assert.equal(modifies().length, 1);
    assert.deepEqual(g.state.messages.m1.labelIds, ['INBOX']);
  });
});

// ── 6. server.js wires the voice-call state into the watcher ──
test('6. server.js gives the mail watcher an onVoiceCall that asks the hub\'s voice-call registry', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const from = src.indexOf("require('./lib/agent-mail/watcher').createWatcher({");
  assert.ok(from > 0, 'the watcher is built in server.js');
  const block = src.slice(from, src.indexOf('watcher.start()', from));
  assert.match(block, /onVoiceCall:\s*\(agent\)\s*=>/, 'onVoiceCall is passed a function of the agent');
  assert.match(block, /require\('\.\/lib\/voice\/call'\)\.onCall\(agent\)/, 'it asks the voice-call registry');
  const voice = fs.readFileSync(path.join(__dirname, '..', 'lib', 'voice', 'call.js'), 'utf8');
  assert.match(voice, /onCall: \(\.\.\.a\) => getVoiceCalls\(\)\.onCall\(\.\.\.a\)/, 'the registry exports onCall');
});
