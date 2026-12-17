'use strict';
// Source-level checks: streamViaGateway fits every model call into the window and survives an engine "too long" error.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
const gw = src.slice(src.indexOf('async function streamViaGateway('));

test('fitTurn runs inside the loop before the model call', () => {
  const loop = gw.indexOf('while (true) {');
  const fit = gw.indexOf('tbFit();', loop);
  const call = gw.indexOf('chatCompletionStream(', loop);
  assert.ok(loop > 0 && fit > loop && call > fit, 'tbFit() sits between the loop start and chatCompletionStream');
  assert.ok(gw.includes('turnBudget.fitTurn({'));
  assert.ok(/turnStart/.test(gw) && /charsPerToken: tbRatio/.test(gw));
});

test('max_tokens uses the fitted reserve', () => {
  assert.ok(/maxTokens = \(tbLocal \|\| c\.reserveLowered\) \? f\.reserve : maxTokens/.test(gw), 'a local model, or a lowered reserve, takes the fitted reserve');
  assert.ok(/max_tokens: maxTokens/.test(gw));
  assert.ok(/tbReserve = tbLocal \? \(agentConfig && agentConfig\.maxOutputTokens \? maxTokens : Math\.min\(maxTokens, Math\.max\(1024, Math\.floor\(ctxPlan\.window \/ 4\)\)\)\) : Math\.min\(maxTokens, 16000\)/.test(gw), 'a hosted model holds back at most 16K for the fit; a local one its own Max output tokens, else a quarter of the window');
  assert.ok(/reserve: tbReserve/.test(gw));
});

test('a context-overflow error retries at most twice with a tighter fit', () => {
  assert.ok(/turnBudget\.isContextOverflow\(err\)/.test(gw));
  assert.ok(/if \(tbRetries >= 2\)/.test(gw));
  assert.ok(/tbRatio \*= 0\.8; tbMargin \+= 0\.06/.test(gw));
});

test('calibration uses the provider prompt tokens', () => {
  assert.ok(/turnBudget\.calibrate\(tbRatio, \{ promptTokensReported: inT/.test(gw));
});

test('the plain too-long sentence replaces the raw engine error, and compaction is requested', () => {
  const s = "This reply got too long for the model's memory. Everything so far is kept; send continue and it picks up from here.";
  const at = gw.indexOf(s);
  assert.ok(at > 0, 'sentence present');
  assert.ok(/compaction\.request\(agentName, 'agent'\)/.test(gw.slice(at, at + 400)));
});

test('one log line per shrink', () => {
  assert.ok(/\[turn-budget\] \$\{agentName\} step \$\{turns\}: trimmed/.test(gw));
});
