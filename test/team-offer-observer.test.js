'use strict';
// Build team polish 3d: the desktop suggestion slot (.team-offer-slot-<chatId>) is watched by a ResizeObserver (teamOfferSlotWatch) so the
// card keeps fitting above the message box. Before, the observer was never disconnected: a slot hidden for good, a slot replaced by a new
// one and a closed chat all left it observing. Now app.js keeps chatId -> observer and disconnects it when the slot hides, before a new
// slot of the chat is observed, and when the chat closes. The functions are cut out of app.js and run with a fake ResizeObserver.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
function fnFrom(src, name) {
  const a = src.search(new RegExp(`function ${name}\\(`));
  assert.ok(a >= 0, `${name} exists`);
  const open = src.indexOf('{', src.indexOf(')', a));
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(a, i + 1);
  }
  throw new Error('unbalanced ' + name);
}

function harness() {
  const made = [];   // every observer: { observed: [], disconnects: n }
  class FakeRO {
    constructor(cb) { this.cb = cb; this.observed = []; this.disconnects = 0; made.push(this); }
    observe(el) { this.observed.push(el); }
    disconnect() { this.disconnects++; this.observed = []; }
  }
  const els = {};
  const document = { getElementById: (id) => els[id] || null };
  const mkSlot = (chatId) => {
    const slot = { id: `team-offer-slot-${chatId}`, hidden: false, dataset: {}, innerHTML: '', classList: { contains: () => false } };
    const msgs = { classList: { contains: (c) => c === 'messages' } }, input = { classList: { contains: () => false } };
    slot.parentElement = { children: [msgs, slot, input] };
    els[slot.id] = slot;
    return slot;
  };
  const state = { teamSetup: { lead: { name: 'hazel' }, offer: 'pending' }, undo: '' };   // teamSetup is changed in place (the page reassigns it)
  const fits = [];
  const api = new Function('document', 'ResizeObserver', 'teamOfferSlotFit', 'isHubAdmin', 'teamSetup', 'teamSetupOfferHtml', 'teamSetupUndoHtml',
    `${app.match(/const teamOfferObservers = new Map\(\);/)[0]}
     ${fnFrom(app, 'teamOfferSlotUnwatch')}
     ${fnFrom(app, 'teamOfferSlotWatch')}
     ${fnFrom(app, 'teamSetupChatPaint')}
     return { teamOfferSlotWatch, teamOfferSlotUnwatch, teamSetupChatPaint };`)(
    document, FakeRO, (id) => fits.push(id), () => true, state.teamSetup,
    () => '<div class="team-offer-card" data-team-offer-expand aria-expanded="false"></div>', () => state.undo);
  return { api, made, mkSlot, state, fits };
}

test('3d: one observer per chat; a second watch of the same slot makes none', () => {
  const h = harness();
  const slot = h.mkSlot('c1');
  h.api.teamOfferSlotWatch(slot, 'c1');
  h.api.teamOfferSlotWatch(slot, 'c1');
  assert.strictEqual(h.made.length, 1);
  assert.strictEqual(h.made[0].observed.length, 2, 'the column and the input area (not the slot, not the messages)');
});

test('3d: a new slot of the same chat: the old observer is disconnected before the new one observes', () => {
  const h = harness();
  h.api.teamOfferSlotWatch(h.mkSlot('c1'), 'c1');
  const again = h.mkSlot('c1');   // the panel was drawn again
  h.api.teamOfferSlotWatch(again, 'c1');
  assert.strictEqual(h.made.length, 2);
  assert.strictEqual(h.made[0].disconnects, 1, 'the old one is disconnected');
  assert.strictEqual(h.made[1].disconnects, 0);
});

test('3d: teamSetupChatPaint hiding the slot (the card and the Undo lines went) disconnects its observer; showing again watches anew', () => {
  const h = harness();
  const slot = h.mkSlot('c1');
  const chat = { id: 'c1', agent: 'hazel' };
  h.api.teamSetupChatPaint(chat);
  assert.strictEqual(slot.hidden, false);
  assert.strictEqual(h.made.length, 1, 'painted with a card: watched');
  h.state.teamSetup.offer = 'accepted';
  h.api.teamSetupChatPaint(chat);
  assert.strictEqual(slot.hidden, true);
  assert.strictEqual(h.made[0].disconnects, 1, 'hidden: its observer is disconnected');
  assert.strictEqual(slot._fitWatch, undefined);
  h.state.undo = '<div class="team-undo-line">x</div>';
  h.api.teamSetupChatPaint(chat);
  assert.strictEqual(h.made.length, 2, 'shown again: a new observer');
  assert.strictEqual(h.made[1].disconnects, 0);
});

test('3d: closing the chat disconnects its observer (closeChat calls teamOfferSlotUnwatch before the panel goes)', () => {
  const h = harness();
  h.api.teamOfferSlotWatch(h.mkSlot('c1'), 'c1');
  h.api.teamOfferSlotWatch(h.mkSlot('c2'), 'c2');
  h.api.teamOfferSlotUnwatch('c1');
  h.api.teamOfferSlotUnwatch('c1');   // twice: nothing more
  assert.deepStrictEqual(h.made.map((r) => r.disconnects), [1, 0], 'only that chat\'s observer');
  assert.match(fnFrom(app, 'closeChat'), /teamOfferSlotUnwatch\(chatId\);[^\n]*\n\s*document\.getElementById\(`panel-\$\{chatId\}`\)\?\.remove\(\);/);
});
