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

// ---- "Full control of their own agents": the picker is for the agents they OWN (their models only) ---------------------------------
test('own agents, desktop: a member with control keeps the picker on an agent they own and has none on one only shared with them; without control nothing changes', () => {
  const paintText = fnText(APP, 'function ownerOnlyPaint(');
  const run = ({ locked, control, hiddenBefore }) => {
    const m = { disabled: false, title: '', hidden: false, dataset: hiddenBefore ? { ownHidden: '1' } : {} };
    if (hiddenBefore) m.hidden = true;
    const els = { 'owner-only-line-c1': { hidden: true, textContent: '' }, 'model-pick-c1': m, 'effort-pick-c1': { disabled: false, title: '' } };
    const fn = new Function('chats', 'canChangeAgent', 'document', 'OWNER_ONLY_TEXT', 'MODEL_OWNER_ONLY_TEXT', 'AUTO_TIP', 'ownControlOn', paintText + '\nreturn ownerOnlyPaint("c1");');
    fn({ c1: { agent: 'a1', autoModel: false } }, () => !locked, { getElementById: (id) => els[id] || null }, "Only this agent's owner or an admin can change it.", MODEL_TEXT, 'auto tip', () => control);
    return m;
  };
  const shared = run({ locked: true, control: true });
  assert.strictEqual(shared.hidden, true, 'control, shared agent: no picker');
  const owned = run({ locked: false, control: true });
  assert.ok(owned.hidden !== true && owned.disabled === false, 'control, own agent: the picker is there and live');
  const none = run({ locked: true, control: false });
  assert.ok(none.hidden !== true && none.disabled === true && none.title === MODEL_TEXT, 'no control, shared agent: disabled with the model sentence, as before');
  const back = run({ locked: true, control: false, hiddenBefore: true });
  assert.ok(back.hidden === false && !back.dataset.ownHidden, 'the switch went off: the picker we hid comes back');
  const memberOwner = run({ locked: false, control: false });
  assert.ok(memberOwner.hidden !== true && memberOwner.disabled === false, 'no control, owner member: as before');
});

test('own agents, pages: the models come from /api/my-models on desktop, phone and Simple; the phone keeps its admin line and gets its own branch before it', () => {
  const ml = fnText(APP, 'async function modelList(');
  assert.ok(ml.indexOf('ownControlOn()') >= 0 && ml.indexOf('hubOwnAgents.loadModels') > ml.indexOf('ownControlOn()') && ml.indexOf('hubOwnAgents.loadModels') < ml.indexOf("fetch('/api/models'"), 'desktop: the member list is asked before /api/models');
  const fill = fnText(MOB, 'async function fillModelPick(');
  assert.ok(fill.indexOf('ownsAgent(a)') >= 0 && fill.indexOf('ownsAgent(a)') < fill.indexOf('!isAdmin() || !canChangeAgent(a)'), 'phone: the own branch comes first; the admin line is as it was');
  assert.ok(!MOB.includes("'/api/my-models'") && MOB.includes('hubOwnAgents.loadModels((u, i) => api(u, i))'), 'phone: the list through the shared file');
  assert.match(APP, /function simpleModelPickPaint\(pill, who\) \{[\s\S]*?ownsAgent\(rec\)[\s\S]*?modelList\(\)/, 'Simple (desktop): a picker beside the pill for an owned agent');
  assert.match(APP, /queueModelChange\(chat\.id, sel\.value\)/, 'Simple (desktop): the same change route as the header');
  assert.match(MOB, /function simpleOwnModelPaint\(a\) \{[\s\S]*?ownsAgent\(a\)[\s\S]*?queueModelChange\(name, sel\.value\)/, 'Simple (phone): the same');
  assert.ok(INDEX.includes('html.mm-simple #simple-talk .st-model'), 'Simple (desktop) style, under html.mm-simple');
  assert.ok(read('mobile.html').includes('html.mm-simple #simple-top #simple-model-pick'), 'Simple (phone) style');
  assert.match(APP, /async function testBeforeSwitch\(model\) \{[^}]*?if \(typeof ownControlOn === 'function' && ownControlOn\(\)\) return true;/, 'no admin-only model test for them (desktop)');
  assert.match(MOB, /async function testBeforeSwitch\(model\) \{[^}]*?if \(typeof ownControlOn === 'function' && ownControlOn\(\)\) return true;/, 'no admin-only model test for them (phone)');
});
