'use strict';
// Memory-tidying page follow-ups, round 2:
//  1. a held outside message is drawn right after the "✓ Memory tidied" line (live matches a reload), in arrival order
//  2. a waiting message is saved with the time it was SENT (the hub's own clock), not the time it ran
//  3. Simple: "✓ Memory tidied" only when the prompt has a reply; a lone tidying prompt is hidden
//  4. no browser-vs-server clock comparison in compactionDrawHeld (id decides; the hub's own start time is the only time compared)
//  5. an outside message is not drawn as the person's own (muted, neutral side)
// Neutral names throughout (owner, sam, scribe).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('tidy-followups-2-');
const simple = require('../lib/ui-simple.js');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const app = read('app.js');
const mob = read('mobile.js');
const mobHtml = read('mobile.html');
const idxHtml = read('index.html');
const sdkSrc = read('lib/sdk-chat.js');
const compSrc = read('lib/compaction.js');

function fnSource(src, name) {
  const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
  assert.ok(m, `${name} found`);
  let depthParen = 1, p = m.index + m[0].length;
  for (; p < src.length && depthParen > 0; p++) { if (src[p] === '(') depthParen++; else if (src[p] === ')') depthParen--; }
  const i = src.indexOf('{', p);
  let depth = 0, j = i;
  for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}') { depth--; if (depth === 0) break; } }
  return src.slice(m.index, j + 1);
}

const TIDY = '[Context compression, from the hub] Write your Records, then the brief.';

// ── 1. placement ─────────────────────────────────────────────────────────────────────────────────
test('1: the settled "✓ Memory tidied" line is remembered and held messages are placed after it (both pages)', () => {
  const settle = fnSource(app, 'settleCompactionNotice');
  assert.match(settle, /chat\.compactionDone = mine/);
  assert.match(settle, /chat\.compactionDone = appendSystemNotice/);
  const draw = fnSource(app, 'compactionDrawHeld');
  assert.match(draw, /chat\.compactionDone && chat\.compactionDone\.isConnected/);
  assert.match(draw, /at\.after\(el\); at = el;/);
  const mSettle = fnSource(mob, 'settleCompactionNote');
  assert.match(mSettle, /compactionDone\.set\(agent, mine\)/);
  assert.match(mSettle, /compactionDone\.set\(agent, addNote\(text\)\)/);
  const mDraw = fnSource(mob, 'compactionDrawHeld');
  assert.match(mDraw, /line && line\.isConnected/);
  assert.match(mDraw, /at\.after\(el\); at = el;/);
});

// a tiny DOM stand-in to run the placement loop of the phone's compactionDrawHeld
function makeHost() {
  const kids = [];
  const mk = (name) => ({
    name, isConnected: true, classList: { add() {} },
    after(el) { const k = kids.indexOf(el); if (k >= 0) kids.splice(k, 1); kids.splice(kids.indexOf(this) + 1, 0, el); },
  });
  return { kids, mk, push(el) { kids.push(el); return el; } };
}
test('1: phone placement: held messages land after the tidy line in arrival order, before the answers; without the line they stay at the end', async () => {
  const src = fnSource(mob, 'compactionDrawHeld');
  const run = async (withLine) => {
    const host = makeHost();
    const line = host.push(host.mk('✓ Memory tidied'));
    host.push(host.mk('sam waiting')); host.push(host.mk('answer'));
    const hist = [
      { role: 'user', content: '[OPERATOR INTERJECTION]: one', ts: '2026-11-28T19:00:05Z', interjection: { id: 'a', transport: 'after-compression' } },
      { role: 'user', content: '[OPERATOR INTERJECTION]: two', ts: '2026-11-28T19:00:06Z', interjection: { id: 'b', transport: 'after-compression' } },
    ];
    const env = {
      api: async () => ({ ok: true, json: async () => ({ history: hist }) }),
      AbortSignal, encodeURIComponent, Number, Date,
      interjectionHeld: (e) => ({ text: e.content.replace(/^[^:]*: /, ''), label: 'x' }),
      compactionServerStart: new Map([['owner', Date.parse('2026-11-28T19:00:00Z')]]),
      compactionDone: new Map(withLine ? [['owner', line]] : []),
      heldDrawn: new Set(),
      chatOpenFor: () => true,
      addNote: (t) => host.push(host.mk('note:' + t)),
      heldInterjectionNote: (v) => v.label,
      addUserBubble: (t) => host.push(host.mk('msg:' + t)),
      savedImageUrls: () => [],
      setBubbleTime() {}, msgTimeLabel: () => '', scrollChat() {},
    };
    const f = new Function(...Object.keys(env), `return (${src});`)(...Object.values(env));
    await f('owner');
    return host.kids.map(k => k.name);
  };
  assert.deepStrictEqual(await run(true), ['✓ Memory tidied', 'note:x', 'msg:one', 'note:x', 'msg:two', 'sam waiting', 'answer']);
  assert.deepStrictEqual(await run(false), ['✓ Memory tidied', 'sam waiting', 'answer', 'note:x', 'msg:one', 'note:x', 'msg:two']);
});

// ── 2. a waiting message keeps the time it was sent ──────────────────────────────────────────────
test('2: ownerSentTs gives the hold time of a released waiting message, nothing else', () => {
  const sdk = require(path.join(ISO.lib, 'sdk-chat'));
  const now = Date.parse('2026-11-28T19:10:00Z');
  assert.strictEqual(sdk.ownerSentTs({ ownerReleased: true, ownerQueuedAt: '2026-11-28T19:05:00.000Z' }, now), '2026-11-28T19:05:00.000Z');
  assert.strictEqual(sdk.ownerSentTs({ ownerQueuedAt: '2026-11-28T19:05:00.000Z' }, now), null, 'not a released waiting message');
  assert.strictEqual(sdk.ownerSentTs({ ownerReleased: true, ownerQueuedAt: '2026-11-28T19:20:00.000Z' }, now), null, 'never a future time');
  assert.strictEqual(sdk.ownerSentTs({ ownerReleased: true, ownerQueuedAt: 'soon' }, now), null);
  assert.strictEqual(sdk.ownerSentTs({ ownerReleased: true }, now), null);
  assert.strictEqual(sdk.ownerSentTs(null, now), null);
});
test('2: the hold stamps the time, the release hands it to the turn, the saved entry keeps it as sentAt (its ts stays the save time: the log pages by ts)', () => {
  assert.match(fnSource(sdkSrc, 'holdOwnerRequest'), /queuedAt: new Date\(\)\.toISOString\(\)/);
  assert.match(fnSource(sdkSrc, 'pumpOwnerWaiters'), /ctx = \{ \.\.\.ctx, ownerQueuedAt: w\.queuedAt \}/);
  assert.match(sdkSrc, /const sentTs = ownerSentTs\(ctx\);/);
  assert.match(sdkSrc, /\.\.\.\(sentTs \? \{ sentAt: sentTs \} : \{\}\)/);
  assert.doesNotMatch(sdkSrc, /sentTs \? \{ ts: sentTs \}/);
  // the page never supplies it: it comes from ctx, not the request body
  assert.doesNotMatch(sdkSrc, /body\.queued_at|body\.ownerQueuedAt/);
});

// ── 3. Simple never shows a check for a tidy that did not finish ────────────────────────────────
test('3: autoNote says "✓ Memory tidied" only with a reply after the prompt; otherwise the prompt is hidden', () => {
  assert.deepStrictEqual(simple.autoNote(TIDY, { replied: true }), { label: '✓ Memory tidied' });
  assert.deepStrictEqual(simple.autoNote('[Context compression, part 1 of 3, from the hub] s', { replied: true }), { label: '✓ Memory tidied' });
  assert.deepStrictEqual(simple.autoNote(TIDY), { label: null, hide: true });
  assert.deepStrictEqual(simple.autoNote(TIDY, { replied: false }), { label: null, hide: true });
  assert.deepStrictEqual(simple.autoNote('[Scheduled task] x'), { label: 'Reminder' }, 'other prompts unchanged');
  assert.equal(simple.autoNote('hello'), null);
});

// ── 4. no browser-vs-server clock comparison ────────────────────────────────────────────────────
test('4: compactionDrawHeld never compares the saved time with this browser\'s clock', () => {
  for (const [name, src] of [['desktop', fnSource(app, 'compactionDrawHeld')], ['phone', fnSource(mob, 'compactionDrawHeld')]]) {
    assert.doesNotMatch(src, /Date\.now\(\)/, `${name}: no Date.now()`);
    assert.doesNotMatch(src, /compactionStartedAt/, `${name}: the browser-clock start is gone`);
  }
  assert.doesNotMatch(app, /compactionStartedAt/);
  assert.doesNotMatch(mob, /compactionStartedAt/);
  assert.match(fnSource(app, 'onCompactionStart'), /ev\.startedAt/);
  assert.match(fnSource(mob, 'onCompactionStart'), /ev\.startedAt/);
});
test('4: compaction_start carries the hub\'s own clock', async () => {
  const { createCompaction } = require(path.join(ISO.lib, 'compaction'));
  assert.match(compSrc, /emit\('compaction_start', \{[^}]*startedAt: new Date\(runStartedAt\)\.toISOString\(\)/);
  assert.equal(typeof createCompaction, 'function');
});
test('4: a held message already drawn from history is not drawn again (phone: by key)', async () => {
  const src = fnSource(mob, 'compactionDrawHeld');
  const drawn = [];
  const env = {
    api: async () => ({ ok: true, json: async () => ({ history: [{ role: 'user', content: '[OPERATOR INTERJECTION]: hi', ts: '2020-01-01T00:00:00Z', interjection: { id: 'z', transport: 'after-compression' } }] }) }),
    AbortSignal, encodeURIComponent, Number, Date,
    interjectionHeld: (e) => ({ text: 'hi', label: 'x' }),
    compactionServerStart: new Map(), compactionDone: new Map(), heldDrawn: new Set(['owner|z']),
    chatOpenFor: () => true, addNote: () => ({ classList: { add() {} } }), heldInterjectionNote: () => 'x',
    addUserBubble: (t) => { drawn.push(t); return { classList: { add() {} } }; }, savedImageUrls: () => [], setBubbleTime() {}, msgTimeLabel: () => '', scrollChat() {},
  };
  await new Function(...Object.keys(env), `return (${src});`)(...Object.values(env))('owner');
  assert.deepStrictEqual(drawn, []);
});

// ── 5. an outside message is not the person's own ───────────────────────────────────────────────
test('5: a held outside message gets a neutral class on both pages, after a reload and live, and the CSS mutes it', () => {
  assert.match(fnSource(mob, 'renderEntry'), /if \(held\) bubble\.classList\.add\('msg-outside'\)/);
  assert.match(fnSource(mob, 'compactionDrawHeld'), /bubble\.classList\.add\('msg-outside'\)/);
  assert.match(app, /if \(heldView\) document\.getElementById\(hid\)\?\.classList\.add\('message-outside'\)/);
  assert.match(fnSource(app, 'compactionDrawHeld'), /bubble\.classList\.add\('message-outside'\)/);
  const m = /\.msg\.user\.msg-outside \{([^}]*)\}/.exec(mobHtml);
  assert.ok(m && /align-self: flex-start/.test(m[1]) && /var\(--bg-card\)/.test(m[1]) && !/#[0-9a-f]{3,6}\b/i.test(m[1]), 'phone: left, muted, no colour literal');
  const d = /\.message\.user\.message-outside \{([^}]*)\}/.exec(idxHtml);
  assert.ok(d && /var\(--bg-card\)/.test(d[1]) && /var\(--border\)/.test(d[1]) && !/var\(--accent\)/.test(d[1]), 'desktop: no blue bar');
});

test('2: the time line of a message that waited its turn shows when it was sent (sentAt); its reply\'s duration still counts from when it ran', () => {
  const { msgTimeLines } = require('../lib/ui-msg-time');
  const h = [
    { role: 'user', content: 'q', ts: '2026-11-28T19:06:00Z', sentAt: '2026-11-28T19:05:00Z' },
    { role: 'assistant', content: 'a', ts: '2026-11-28T19:06:10Z' },
  ];
  const same = msgTimeLines([{ role: 'user', content: 'q', ts: '2026-11-28T19:05:00Z' }, h[1]], Date.parse('2026-11-28T20:00:00Z'), 'en-US', 'UTC');
  const lines = msgTimeLines(h, Date.parse('2026-11-28T20:00:00Z'), 'en-US', 'UTC');
  assert.strictEqual(lines[0], same[0], 'the sent time');
  assert.match(lines[1], /10s/, 'the reply took 10 s from when it ran');
  for (const f of ['app.js', 'mobile.js', 'lib/ui-msg-time.js']) assert.ok(require('fs').readFileSync(require('path').join(__dirname, '..', f), 'utf8').includes("msgTimeLabel(m.role === 'user' && Number.isFinite(Date.parse(m.sentAt)) ? Date.parse(m.sentAt) : t, now, locale, zone)"), f);
});
