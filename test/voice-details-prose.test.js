'use strict';
// 'Read short extra parts aloud' has a fifth choice, All plain speech (detailsReadWords 300): a rest that is plain prose is read in full up to
// 300 words; lists, tables, code and headings still go to the chat; the default (40 words) is unchanged.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
Object.assign(globalThis, require('../lib/ui-voice'));
const V = require('../lib/ui-voice');
const { voiceReplySentences } = require('../lib/ui-voice-call');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

const STORY = [
  'Once upon a time a small dog lived at the edge of a quiet village near the river.',
  'Every morning she walked down to the water to watch the boats drift slowly past the old mill.',
  'One day a heron landed beside her and asked whether she had ever wondered where the river went.',
  'The dog said she had never thought about it, because the village had always been enough for her.',
  'So the heron offered to show her, and together they followed the river all the way to the sea.',
  'When she came home that evening, the village looked smaller, but she loved it even more than before.',
].join(' ');

test('Jon\'s case: a six-sentence story is read in full with All plain speech, and only its first three sentences at the default', () => {
  const full = voiceReplySentences(STORY, true, 300);
  assert.strictEqual(full.sentences.length, 6);
  assert.strictEqual(full.note, '');
  const def = voiceReplySentences(STORY, true);
  assert.strictEqual(def.sentences.length, 3, 'the default (40 words) holds the rest back, as before');
  assert.ok(def.note, 'and says the details are in the chat');
  assert.deepStrictEqual(voiceReplySentences(STORY, true, 40), def, 'the default is 40 words');
});

test('a table after three sentences still gets the note with All plain speech', () => {
  const md = 'The run finished. Two jobs passed. One failed.\n\n| job | result |\n| --- | --- |\n| build | ok |\n| test | failed |\n';
  const r = voiceReplySentences(md, true, 300);
  assert.ok(r.note, 'a table goes to the chat');
  assert.strictEqual(r.sentences.length, 3);
});

test('a long list after the lead still gets the note with All plain speech; code too', () => {
  const list = 'Here is what I found. It took a while. Some of it matters.\n\n' + Array.from({ length: 12 }, (_, i) => `- item number ${i + 1} with a few words of its own`).join('\n');
  assert.ok(voiceReplySentences(list, true, 300).note);
  const code = 'I wrote the script. It is short. Here it is.\n\n```\necho hello\n```\n';
  assert.ok(voiceReplySentences(code, true, 300).note);
});

test('a plain rest of more than 300 words still gets the note with All plain speech', () => {
  const longRest = 'This is the start. It continues. It keeps going. ' + Array.from({ length: 70 }, () => 'The river ran on past the mill.').join(' ');
  const r = voiceReplySentences(longRest, true, 300);
  assert.ok(r.note);
  assert.strictEqual(r.sentences.length, 3);
});

test('a short rest (at most 40 words) is judged as at the default with All plain speech: two list items are still read', () => {
  const md = 'Here are the two checks.\n\n- Check the disk.\n- Check the logs.\n';
  assert.deepStrictEqual(voiceReplySentences(md, true, 300), voiceReplySentences(md, true, 40));
});

test('the choice is kept by the preference cleaner, and both settings pages offer it with the same words', () => {
  assert.ok(V.VOICE_DETAILS_READ_WORDS.includes(300));
  assert.strictEqual(V.voiceCleanPrefs({ detailsReadWords: 300 }).detailsReadWords, 300);
  const mob = read('mobile.js'), app = read('app.js');
  assert.match(mob, /<option value="300">All plain speech<\/option><\/select>/);
  assert.match(app, /\$\{n === 300 \? 'All plain speech' : n \? 'Up to ' \+ n \+ ' words' : 'Off'\}<\/option>/);
  for (const s of [mob, app]) {
    assert.match(s, /const VOICE_DETAILS_READ_WORDS = \[0, 20, 40, 80, 300\];/);
    assert.match(s, /All plain speech reads a story or an explanation in full, up to 300 words\./);
  }
});

test('the phone voice panel offers All plain speech too', () => {
  assert.match(read('mobile.html'), /<select id="vp-details" class="vs-btn">[^\n]*<option value="80">Up to 80 words<\/option><option value="300">All plain speech<\/option><\/select>/);
});
