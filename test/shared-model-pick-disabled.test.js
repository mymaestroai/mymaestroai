'use strict';
// A member who only has an agent shared with them: the desktop header's model picker LOOKS disabled and
// carries the model-specific tooltip; the phone (which hides the picker) puts the same words on the model line.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const INDEX = read('index.html'), APP = read('app.js'), MOB = read('mobile.js');
const MODEL_TEXT = "Only this agent's owner or an admin can change its model.";

function fnText(src, marker) {
  const i = src.indexOf(marker);
  assert.ok(i >= 0, 'marker not found: ' + marker);
  let d = 0, started = false;
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') { d++; started = true; }
    else if (src[j] === '}' && started) { d--; if (d === 0) return src.slice(i, j + 1); }
  }
  throw new Error('unbalanced braces from: ' + marker);
}

test('desktop style: hover only when the picker is enabled; a disabled picker looks disabled (vars only)', () => {
  assert.ok(INDEX.includes('.chat-actions .model-pick:not(:disabled):hover'), 'hover guarded with :not(:disabled)');
  const m = INDEX.match(/\.chat-actions \.model-pick:disabled \{([^}]*)\}/);
  assert.ok(m, 'a .chat-actions .model-pick:disabled rule exists');
  assert.ok(m[1].includes('color: var(--text-dim)'), 'disabled colour is var(--text-dim)');
  assert.ok(m[1].includes('cursor: default'), 'disabled cursor is default');
  assert.ok(!INDEX.includes('.chat-actions .model-pick:hover {'), 'the bare :hover rule is gone');
});

test('both pages define the model-specific sentence, exactly', () => {
  assert.ok(APP.includes('const MODEL_OWNER_ONLY_TEXT = "' + MODEL_TEXT + '";'), 'app.js');
  assert.ok(MOB.includes('const MODEL_OWNER_ONLY_TEXT = "' + MODEL_TEXT + '";'), 'mobile.js');
});

test('ownerOnlyPaint: locked disables the picker with the model sentence; unlocked restores it', () => {
  const paintText = fnText(APP, 'function ownerOnlyPaint(');
  const elsFor = () => ({
    'owner-only-line-c1': { hidden: true, textContent: '' },
    'model-pick-c1': { disabled: false, title: '' },
    'effort-pick-c1': { disabled: false, title: '' },
  });
  const runPaint = (locked, autoModel) => {
    const els = elsFor();
    const fn = new Function('chats', 'canChangeAgent', 'document', 'OWNER_ONLY_TEXT', 'MODEL_OWNER_ONLY_TEXT', 'AUTO_TIP',
      paintText + '\nreturn ownerOnlyPaint("c1");');
    fn({ c1: { agent: 'a1', autoModel: !!autoModel } },
       () => !locked,
       { getElementById: (id) => els[id] || null },
       "Only this agent's owner or an admin can change it.", MODEL_TEXT, 'auto tip');
    return els;
  };
  const lockedEls = runPaint(true, false);
  assert.strictEqual(lockedEls['model-pick-c1'].disabled, true, 'locked: picker is disabled');
  assert.strictEqual(lockedEls['model-pick-c1'].title, MODEL_TEXT, 'locked: the model sentence');
  const freeEls = runPaint(false, false);
  assert.strictEqual(freeEls['model-pick-c1'].disabled, false, 'unlocked: picker stays enabled');
  assert.notStrictEqual(freeEls['model-pick-c1'].title, MODEL_TEXT, 'unlocked: the model sentence is off');
});

test('phone fillModelPick puts the sentence on the model line before hiding the picker', () => {
  const fn = fnText(MOB, 'async function fillModelPick(');
  const i1 = fn.indexOf('nameEl.title = MODEL_OWNER_ONLY_TEXT');
  const i2 = fn.indexOf('sel.hidden = true');
  assert.ok(i1 >= 0, 'the title is set on chat-model');
  assert.ok(i2 >= 0, 'the picker is still hidden for members');
  assert.ok(i1 < i2, 'the title is set before the hide-and-return');
});
