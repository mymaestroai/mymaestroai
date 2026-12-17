'use strict';
// welcome.html step 2: "Sign in with Claude" / "Sign in with ChatGPT" are one button each; there are no terminal steps on the
// first-run page at all. Reads the page source: nothing is run, no program is started.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const page = fs.readFileSync(path.join(__dirname, '..', 'welcome.html'), 'utf8');
const aiSection = page.slice(page.indexOf('<section id="s-ai">'), page.indexOf('<section id="s-meet"') > 0 ? page.indexOf('<section id="s-meet"') : undefined);
const script = page.slice(page.indexOf('<script>\n(() => {'));

test('no terminal steps on the first-run page: no "For experts" sections and no check buttons', () => {
  assert.ok(!page.includes('For experts'), 'no "For experts" anywhere');
  assert.ok(!page.includes('so-hand'), 'no so-hand markup or CSS');
  assert.ok(!page.includes('Open a terminal'), 'no terminal button');
  assert.ok(!page.includes('mymaestro connect'), 'no connect command');
  assert.ok(!page.includes('install.sh'), 'no install command');
  assert.ok(!aiSection.includes('id="claude-check"') && !aiSection.includes('id="chatgpt-check"'), 'no Check buttons in the cards');
  assert.ok(!/<details[^>]*\sopen/.test(aiSection), 'collapsed by default');
});

test('the two buttons, and the old "takes over this page" hint is gone', () => {
  assert.match(aiSection, /<button class="primary so-start" id="c-start" type="button">Sign in with Claude<\/button>/);
  assert.match(aiSection, /<button class="primary so-start" id="g-start" type="button">Sign in with ChatGPT<\/button>/);
  assert.ok(!page.includes('take over this page'));
  assert.ok(!/\bhub\b/i.test(aiSection.replace(/<[^>]+>/g, ' ')), 'plain words: your Maestro, never hub');
});

test('the routes the buttons use', () => {
  for (const r of ["base: '/api/claude-signin'", "base: '/api/codex-signin'", "o.base + '/start'", "o.base + '/cancel'", "o.base + '/code'"]) assert.ok(script.includes(r), r);
  assert.ok(script.includes("api('GET', o.base)"), 'polling');
  assert.ok(/setTimeout\([\s\S]{0,300}\}, 1500\)/.test(script), 'every 1.5 s');
  assert.ok(script.includes('{ code, id: attemptId }'), 'the code goes with the attempt id');
  assert.ok(script.includes('check: () => claudeCheck()') && script.includes('check: () => chatgptCheck()'), 'done calls the existing checks');
});

test('the Claude code field is cleared right after it is read, before the request, and never kept', () => {
  assert.match(script, /const code = field\.value\.trim\(\); field\.value = '';\s*\n\s*if \(!code \|\| !attemptId\) return;\s*\n\s*const res = await api\('POST', o\.base \+ '\/code'/);
  assert.ok(!/localStorage|sessionStorage/.test(script.slice(script.indexOf('function oneButton'), script.indexOf('const claudeSignIn'))), 'nothing stored');
});

test('the other-device link and QR sit only inside the collapsed "didn\'t work" details; the QR uses the page\'s loader', () => {
  for (const [p, name] of [['c', 'Claude'], ['g', 'ChatGPT']]) {
    const m = aiSection.match(new RegExp(`<details class="so-other" id="${p}-other" hidden><summary>The sign-in window didn't work, or you're on another computer\\?</summary>[\\s\\S]*?</details>`));
    assert.ok(m, 'collapsed details for ' + p);
    assert.ok(!/\sopen[\s>]/.test(m[0].split('>')[0]), 'collapsed');
    assert.ok(m[0].includes(`<a class="so-link" id="${p}-link" target="_blank" rel="noopener">Open ${name}'s sign-in</a>`));
    assert.ok(m[0].includes(`id="${p}-qr"`) && m[0].includes('Or scan this with your phone'));
    assert.ok(!aiSection.replace(m[0], '').includes(`id="${p}-qr"`), 'the QR is nowhere else');
    assert.ok(m[0].indexOf(`id="${p}-usecode"`) > 0 && m[0].indexOf(`id="${p}-usecode"`) < m[0].indexOf(`id="${p}-qr"`), 'the QR comes after the code steps');
  }
  assert.ok(script.includes('await loadQr();') && script.includes("window.qrcode.svg(link, { size: 160"), 'the existing qrcode loader, 160 px');
  assert.ok(page.includes("s.src = '/vendor/qrcode.min.js'"));
  assert.ok(script.includes("el('otherrow').hidden = !(a.state === 'link' && link && a.finishesByItself !== true);"), 'the link and QR only for an attempt another device can finish');
});

test('Use a code instead: the details is there in every mode while an attempt runs or after it fails, and restarts with { useCode: true }', () => {
  const block = script.slice(script.indexOf('function oneButton'), script.indexOf('const claudeSignIn'));
  for (const [p, label] of [['c', 'Claude'], ['g', 'ChatGPT']]) {
    assert.ok(aiSection.includes(`<button class="secondary" id="${p}-usecode" type="button">Use a code instead</button>`), label);
  }
  // visible whatever the mode: not tied to the attempt's link or finishesByItself
  assert.ok(block.includes("el('other').hidden = false;"), 'shown while an attempt runs');
  assert.ok(/el\('other'\)\.hidden = false;\s*\/\/ after a failure/.test(block), 'and after it fails');
  assert.ok(block.includes("el('other').hidden = true; el('otherrow').hidden = true; el('cancel').hidden = true; flowText('');"), 'gone once done');
  // the restart: cancel the running attempt first, then start with useCode: true; the paste / device-code steps are the existing ones
  const start = block.slice(block.indexOf('async function start(forceCode)'));
  assert.ok(start.indexOf("o.base + '/cancel', { id: oldId }") > 0 && start.indexOf("o.base + '/cancel'") < start.indexOf("o.base + '/start'"), 'cancel first');
  assert.ok(start.includes("useCode ? { useCode: true } : {}"), 'the body');
  assert.ok(block.includes("el('usecode').addEventListener('click', () => start(true));"));
  assert.ok(!/useCode:\s*false/.test(block), 'the page never asks for the other way round');
  assert.ok(/el\('retry'\)\.addEventListener\('click', start\)/.test(block) && block.includes("api('POST', o.base + '/start', useCode"), 'a plain start sends {}');
});

test('hub_update before an account exists: a network error or a 503 restarting:true on a setup call starts the boot-id wait', () => {
  // changed on purpose (restart pick-up): a network error or a 503 restarting on ANY setup call shows the bar and the call is sent again
  // by the shared retry (lib/ui-restart-wait.js) until My Maestro answers; the boot-id wait remains for the hub_update event
  // changed on purpose (restart pick-up review): a one-time call (account, two-factor code) is not re-sent after a network error, and a GET reads its JSON inside the retry
  assert.ok(script.includes("try { r = await retryFetchHub(url, init, { noResend: url === '/api/chat' || !!once, parseJson: method === 'GET' }); }"), 'network error and 503 restarting: waited out and sent again');
  assert.ok(script.includes("return RW.retryFetch(url, init, { noResend: !!o.noResend, parseJson: !!o.parseJson, onProbe: awayPaint, onBack: awayBack });"));   // changed on purpose (unreachable vs restarting): the words are chosen on every failed try, not once per spell
  assert.ok(script.includes("const words = RW ? RW.awayWords(info) : HUB_UPDATE_WORDS.restarting;\n    hubUpdateShow(words);"), 'the bar says Restarting only when a reliable signal says so (else the unreachable words)');   // changed on purpose: a network error alone is no longer "Restarting"

  assert.ok(script.includes("restarting: 'Restarting… this takes a few seconds.'"));
  assert.ok(script.includes("fetch('/api/health'") && script.includes('h.bootId !== before'), 'waits for a new boot id');
  // the answer still reaches the caller, with its words
  assert.ok(/return \{ status: r\.status, body: j, resent: r\.hubResent === true \};/.test(script));   // resent: only for the "already done after a re-send" check (test/welcome-resend.test.js)
});

test('a 503 restarting answer keeps what the person typed: the pasted code goes back, other forms never clear on failure', () => {
  assert.ok(script.includes("if (res.status === 503 && res.body.restarting === true) field.value = code;"));
  assert.ok(/say\(o\.msg, res\.body\.error \|\| res\.body\.words/.test(script), 'its error text is shown');
  assert.ok(script.includes("say('account-msg', errText(res, 'Could not create the account.'))"), 'errText reads body.error');
  // the API-key box is only emptied after success
  assert.ok(/if \(res\.body && res\.body\.ok\) \{ \$\('k-key'\)\.value = '';/.test(script));
});

test('the words of each step: numbered, one action per line', () => {
  // Three lines, each an action or what happens next; the kiosk's way back is part of the last line (shown only in the kiosk).
  const last = 'The window closes by itself and this page carries on.<span class="so-kiosk" hidden> If it does not, press Back to My Maestro.</span>';
  const claudeSteps = ['In the window that opens, sign in with your Claude account (the one with your Pro or Max plan).', 'Press the orange "Authorize" button.', last];
  const chatgptSteps = ['In the window that opens, sign in with your ChatGPT account (the one with your paid plan).', 'Press the button that allows access.', last];
  const list = (id) => (aiSection.match(new RegExp(`<ol class="so-steps" id="${id}">([\\s\\S]*?)</ol>`)) || [])[1] || '';
  for (const [id, steps] of [['c-steps', claudeSteps], ['g-steps', chatgptSteps]]) {
    const items = (list(id).match(/<li>[\s\S]*?<\/li>/g) || []).map((s) => s.replace(/<\/?li>/g, ''));
    assert.deepStrictEqual(items, steps, id);
  }
  // the manual (paste) steps
  const claudeBox = aiSection.slice(aiSection.indexOf('id="c-linkbox"'), aiSection.indexOf('id="c-other"'));
  for (const s of ['In the sign-in window, press the Copy button next to the code.', 'Come back to this page.', 'Press and hold in the box below (or click it) and choose Paste.', 'Press the blue Finish button.']) assert.ok(claudeBox.includes('<li>' + s + '</li>'), s);
  const chatgptBox = aiSection.slice(aiSection.indexOf('id="g-linkbox"'), aiSection.indexOf('id="g-other"'));
  for (const s of ['Press Copy.', 'In the sign-in window, click in the code box and paste.', 'Press Continue.']) assert.ok(chatgptBox.includes('<li>' + s + '</li>'), s);
  assert.ok(/id="g-usercode"/.test(chatgptBox) && /<button class="primary" id="g-copy"/.test(chatgptBox), 'the device code and a blue Copy button');
  for (const s of ['Try again', 'Cancel', 'Open the sign-in window']) assert.ok(aiSection.includes(s), s);
  for (const s of ['Getting Claude ready…', 'Checking that Claude answers…', 'Getting ChatGPT ready…', 'Checking that ChatGPT answers…']) assert.ok(script.includes(s), s);
  // while the window finishes by itself the page says it is waiting, and the sentence is empty while the blocked box shows
  assert.ok(script.includes("flowText(manual || !el('blocked').hidden ? '' : 'Waiting for you to finish signing in…')"));
  // the short lead-in, hidden once the flow runs; the card's message sits above the flow (the reason before Try again)
  assert.strictEqual((aiSection.match(/<p class="hint so-lead"[^>]*>Press the button and sign in\. That is all\.<\/p>/g) || []).length, 2);
  assert.ok(page.includes('.body:has(> .so-flow:not([hidden])) > .so-lead { display: none; }'));
  assert.ok(aiSection.includes('id="c-start" type="button">Sign in with Claude</button>\n          <div class="msg" id="claude-msg"></div>\n          <div class="so-flow" id="c-flow" hidden>'));
  assert.ok(aiSection.includes('id="g-start" type="button">Sign in with ChatGPT</button>\n          <div class="msg" id="chatgpt-msg"></div>\n          <div class="so-flow" id="g-flow" hidden>'));
  assert.ok(!/Nothing to type in a terminal/.test(aiSection));
});

test('the automatic check on arrival is quiet when nothing is signed in yet: no red box before the person did anything', () => {
  assert.ok(script.includes("claudeCheck('Claude Code is on this computer: checking that it is signed in…', true);"));
  assert.ok(script.includes("chatgptCheck('ChatGPT is on this computer: checking that it is signed in…', true);"));
  assert.ok(script.includes("else if (quiet && res.body && ['missing', 'signed-out'].includes(res.body.state)) clear('claude-msg');"));
  assert.ok(script.includes("else if (quiet && res.body && ['missing', 'signed-out'].includes(res.body.state)) clear('chatgpt-msg');"));
  assert.ok(!script.includes("$('claude-check').addEventListener"), 'no Check button left to wire');
});

test('the second window opens inside the click handler, before any await', () => {
  const block = script.slice(script.indexOf('function oneButton'), script.indexOf('const claudeSignIn'));
  assert.ok(block.includes("window.open('', 'mm-signin', 'popup,width=560,height=760')"));
  const start = block.slice(block.indexOf('async function start(forceCode)'));
  assert.ok(start.indexOf('openWin()') > 0 && start.indexOf('openWin()') < start.indexOf('await '), 'openWin() before the first await in start()');
  assert.ok(start.indexOf('openWin()') < start.indexOf('clear(o.msg)'), 'the very first thing');
  assert.ok(block.includes("el('start').addEventListener('click', start);") && block.includes("el('retry').addEventListener('click', start);"), 'start is the click handler itself');
  assert.ok(block.includes('Opening \' + o.name'), 'a short plain page while it waits');
});

test('the window location is set only to https or localhost links, and the window is closed on done/failed/cancelled', () => {
  const block = script.slice(script.indexOf('function oneButton'), script.indexOf('const claudeSignIn'));
  const sets = block.match(/\bwin\.location\.href\s*=\s*[^;]*/g) || [];
  assert.deepStrictEqual(sets, ['win.location.href = link']);
  assert.ok(/function sendWin\(link\) \{\s*if \(!winOpen\(\) \|\| !safeLink\(link\)/.test(block), 'guarded by safeLink');
  assert.ok(block.includes('/^https:\\/\\//i.test(l)') && block.includes('/^http:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?(\\/|$)/i.test(l)'), 'https, or http on localhost / 127.0.0.1 only');
  assert.ok(!block.includes('a.link') || block.includes('const link = safeLink(a.link)'), 'the attempt link always passes safeLink');
  assert.match(block, /state === 'done'\) \{\s*gen\+\+; clearTimeout\(polling\); closeWin\(\);[\s\S]*?o\.check\(\);/);
  assert.match(block, /state === 'failed' \|\| a\.state === 'cancelled'\) \{\s*gen\+\+; clearTimeout\(polling\); closeWin\(\);/);
  assert.ok(/function closeWin\(\) \{ try \{ if \(win && !win\.closed\) win\.close\(\); \}/.test(block), 'close in a try');
  assert.ok(/function reset\(\) \{ gen\+\+; clearTimeout\(polling\); closeWin\(\);/.test(block), 'a reset (cancel, start error) closes it too');
});

test('a blocked pop-up: one big button opens the window from that press', () => {
  const block = script.slice(script.indexOf('function oneButton'), script.indexOf('const claudeSignIn'));
  for (const p of ['c', 'g']) assert.ok(aiSection.includes(`<button class="primary so-big" id="${p}-open" type="button">Open the sign-in window</button>`), p);
  assert.ok(block.includes("if (!w) { win = null; winLink = null; return false; }"), 'window.open returning null is handled');
  assert.ok(block.includes("el('blocked').hidden = opened;"), 'shown right after the press when blocked');
  assert.ok(block.includes("el('blocked').hidden = !waiting || winOpen();"), 'also shown when the window is gone');
  assert.ok(block.includes("el('open').addEventListener('click', openFromButton);"));
  assert.ok(/function openFromButton\(\) \{\s*if \(!openWin\(\)\)/.test(block), 'the button opens it from its own press');
});

// The one decision for the "Your browser did not open the sign-in window by itself." notice (both cards): the browser blocked
// the pop-up only when window.open came back with nothing, or the window is already closed. A window object that came back and
// is not closed is open even in an app window (where w.opener, w.location and w.document are all unreadable), so the notice must
// never show for it. Extract the page's function and evaluate it, the same way the other tests pull page functions out.
function signinWindowBlockedFromPage() {
  const s = script.indexOf('function signinWindowBlocked(w)');
  assert.ok(s >= 0, 'the decision is a named function inside the page');
  const end = script.indexOf('\n    }', s);
  assert.ok(end > s, 'the function closes');
  return new Function('return (' + script.slice(s, end + 6) + ')')();
}

test('signinWindowBlocked: only a missing window or one already closed counts as blocked', () => {
  const f = signinWindowBlockedFromPage();
  assert.strictEqual(f(null), true, 'null (blocked by the browser)');
  assert.strictEqual(f(undefined), true, 'undefined (window.open never ran / threw)');
  assert.strictEqual(f({ closed: true }), true, 'closed right after opening');
  assert.strictEqual(f({ closed: false }), false, 'a window that came back and is not closed');
  // A window in an app window (cross-origin from the opener): .location throws to read it, but .closed is readable and false.
  const crossOrigin = {};
  Object.defineProperty(crossOrigin, 'location', { get() { throw new Error('not allowed to read location from a different origin'); } });
  crossOrigin.closed = false;
  assert.strictEqual(f(crossOrigin), false, 'a location that throws to read is still an open window');
  // The page reveals the blocked notice through this result only: openWin reports it, and winOpen (the draw-time check) is built
  // from it; nowhere else is "blocked" computed from the window.
  const block = script.slice(script.indexOf('function oneButton'), script.indexOf('const claudeSignIn'));
  assert.ok(block.includes('if (signinWindowBlocked(w)) { win = null; winLink = null; return false; }'), 'openWin asks the function for the window it just opened');
  assert.ok(block.includes('const winOpen = () => (win === null ? false : !signinWindowBlocked(win));'), 'winOpen is the function applied to the window');
  assert.deepStrictEqual(block.match(/el\('blocked'\)\.hidden = opened;/g) || [], [ "el('blocked').hidden = opened;" ], "the post-press reveal is openWin's result only");
  assert.deepStrictEqual(block.match(/el\('blocked'\)\.hidden = !waiting \|\| winOpen\(\);/g) || [], [ "el('blocked').hidden = !waiting || winOpen();" ], "the draw-time reveal is winOpen only (the function)");
});

test('the paste field and its steps appear only for a manual attempt (finishesByItself !== true)', () => {
  const block = script.slice(script.indexOf('function oneButton'), script.indexOf('const claudeSignIn'));
  assert.ok(block.includes("const manual = a.state === 'link' && !!link && a.finishesByItself !== true;"));
  assert.ok(block.includes("el('linkbox').hidden = !manual;") && block.includes("el('steps').hidden = !waiting || manual;"));
  // the paste field lives only in the manual box
  assert.strictEqual((aiSection.match(/id="c-code"/g) || []).length, 1);
  assert.ok(claudeBoxOf().includes('id="c-code"') && claudeBoxOf().includes('id="c-finish"'));
  function claudeBoxOf() { return aiSection.slice(aiSection.indexOf('id="c-linkbox"'), aiSection.indexOf('id="c-other"')); }
  assert.ok(!/id="c-code"/.test(aiSection.slice(aiSection.indexOf('id="c-steps"'), aiSection.indexOf('id="c-linkbox"'))), 'not in the automatic steps');
});

test('every server string goes in with textContent (no innerHTML from the attempt, only the QR svg of our own library)', () => {
  const block = script.slice(script.indexOf('function oneButton'), script.indexOf('const claudeSignIn'));
  const inner = block.match(/innerHTML[^\n]*/g) || [];
  assert.strictEqual(inner.length, 1);
  assert.ok(inner[0].includes('window.qrcode.svg('));
  assert.ok(block.includes("/^https:\\/\\//i.test(l)"), 'only an https (or localhost) link is ever set as href');
  assert.ok(block.includes("el('usercode').textContent"));
});

test('phone width: full-width link button and a 160 px QR under 600 px', () => {
  assert.match(page, /@media \(max-width: 600px\) \{ \.so-link \{ display: block; text-align: center; width: 100%; \}/);
  assert.ok(page.includes('.so-qr .box svg { width: 160px; height: 160px; }'));
});

test('the came-back re-check still works, and waits while the card\'s own sign-in runs', () => {
  assert.ok(page.includes("cardOpen('o-claude') && $('c-flow').hidden ? claudeCheck : cardOpen('o-chatgpt') && $('g-flow').hidden ? chatgptCheck : null"));
  assert.ok(page.includes("const b = $('claude-check'); if (b) b.disabled = true;"), 'the check no longer needs the removed button');
});

// ── First run, part 2 (page): at the machine, one account screen, two-factor later, kiosk, links ──
test('the setup code is required again: no localSetup branch, the code screen shows when the link has no token', () => {
  assert.ok(!page.includes('localSetup'), 'no localSetup anywhere on the page');
  assert.ok(script.includes("if (!state.accounts) return state.codeOk ? show('s-account', 1) : show('s-code', 0);"));
  assert.ok(script.includes("show('s-account', 1); }"), 'a right code also goes to the account form');
});

test('no "Start fresh or restore" screen: the account form shows first, restore is a small link under it', () => {
  assert.ok(!page.includes('id="s-start"') && !page.includes("'s-start'") && !page.includes('id="start-new"'));
  const account = page.slice(page.indexOf('<section id="s-account">'), page.indexOf('<section id="s-totp">'));
  assert.match(account, /<a href="#" class="link" id="start-restore">Restore from a backup instead<\/a>/);
  assert.ok(account.indexOf('id="f-account"') < account.indexOf('id="start-restore"'), 'under the form');
  assert.ok(script.includes("$('start-restore').addEventListener('click', (e) => { e.preventDefault(); show('s-restore', 0); });"), 'opens the restore screen as before');
  assert.ok(script.includes("$('r-back').addEventListener('click', () => show('s-account', 1));"));
  assert.ok(page.includes('id="s-restore"') && page.includes('/api/welcome/restore/prepare') && page.includes('/api/welcome/restore/confirm'), 'the restore code path stays');
});

test("firstRunTwoFactor 'later': account goes straight to s-ai, skipping s-totp and s-recovery; otherwise today's flow", () => {
  const submit = script.slice(script.indexOf("$('f-account').addEventListener"), script.indexOf('// ── Step 1b: two-factor'));
  assert.match(submit, /state\.firstRunTwoFactor === 'later'[\s\S]{0,200}return startAi\(\);[\s\S]*startTotp\(\);/);
  assert.ok(script.includes("state.admin2faRequired !== false && state.firstRunTwoFactor !== 'later') return startTotp();"), 'a reload does not send it back to two-factor');
});

test('Meet Maestro is one screen: the team offer is ticked by default, Start creates it unless it was skipped', () => {
  const meet = page.slice(page.indexOf('<section id="s-meet">'), page.indexOf('<section id="s-done">'));
  assert.ok(meet.includes('id="team-create" checked') && meet.includes('id="team-skip"') && meet.includes('id="hello"'));
  assert.ok(script.includes("if (!$('team-create').checked) {") && script.includes('return createTeamNow();'));
  assert.ok(script.includes('try { teamOutcome = await setUpTeam(); }'), 'Start runs the team step');
});

test("kiosk: ?kiosk=1 (remembered as 'mm-kiosk') uses the same window flow, no QR-first layout, with the way back", () => {
  assert.ok(script.includes("params.get('kiosk') === '1'") && script.includes("localStorage.setItem('mm-kiosk', '1')") && script.includes("localStorage.getItem('mm-kiosk') === '1'"));
  assert.ok(!script.includes('Finish on your phone') && !script.includes("'Open here: '") && !script.includes('row.insertBefore(qr, main)'), 'the QR-first layout is gone');
  assert.ok(script.includes("document.querySelectorAll('.so-kiosk').forEach((el) => { el.hidden = false; });"), 'the way back in both cards');
  assert.ok(script.includes("$('resume').textContent = 'If this page ever disappears, press Back to My Maestro.';"), 'no bookmark advice in the kiosk');
  assert.strictEqual((aiSection.match(/<span class="so-kiosk" hidden> If it does not, press Back to My Maestro\.<\/span>/g) || []).length, 2);
  // the QR is only ever inside the collapsed details, in the page markup for every mode
  const rows = aiSection.match(/<details class="so-other"[^>]*>[\s\S]*?<\/details>/g) || [];
  assert.strictEqual(rows.length, 2);
  assert.strictEqual((aiSection.match(/class="so-qr"/g) || []).length, 2, 'one QR per card, both inside the details');
});

test('every link to another site opens in a new tab; no script sends this page to another site', () => {
  for (const m of page.match(/<a\b[^>]*>/g) || []) {
    const href = (m.match(/\shref="([^"]*)"/) || [])[1];
    if (href && /^(https?:)?\/\//i.test(href)) assert.ok(/target="_blank"/.test(m) && /rel="noopener"/.test(m), 'external link needs target and rel: ' + m);
  }
  // links whose href a script sets carry target and rel in their markup
  for (const id of ['c-link', 'g-link', 'k-where']) assert.match(page, new RegExp(`<a[^>]*id="${id}"[^>]*target="_blank" rel="noopener"|<a[^>]*target="_blank" rel="noopener"[^>]*id="${id}"`), id);
  assert.ok(script.includes("a.target = '_blank'; a.rel = 'noopener'"), 'the Change link');
  // navigation: every location.href=/assign/replace of THIS page goes to a path on this site; the one exception is the sign-in
  // window (win.location.href = link, guarded by safeLink, tested above)
  const navs = (script.match(/(?<!\bwin\.)\blocation\.(?:href\s*=|assign\(|replace\()\s*[^;\n]*/g) || []);
  assert.ok(navs.length > 0);
  for (const n of navs) assert.match(n, /^location\.(?:href\s*=|assign\(|replace\()\s*['"`]\//, 'on-site only: ' + n);
  assert.strictEqual((script.match(/window\.open\(/g) || []).length, 1, 'one window.open: the sign-in window');
  assert.ok(!/\bwindow\.location\b|top\.location/.test(script));
  for (const m of page.match(/onclick="[^"]*"/g) || []) assert.ok(!/location\.href\s*=\s*['"]https?:/i.test(m), m);
  assert.ok(!/\.href\s*=\s*['"`]https?:/.test(script), 'no hard-coded external href set by script');
});

test('the setup code never stays visible: read once from the link, kept in sessionStorage for this tab, removed from the address bar at once and dropped when the account exists', () => {
  const fs = require('node:fs');
  const page = fs.readFileSync(require('node:path').join(__dirname, '..', 'welcome.html'), 'utf8');
  assert.match(page, /sessionStorage\.setItem\('mm-setup-code', setupCode\)/);
  assert.match(page, /if \(params\.has\('token'\)\) \{ params\.delete\('token'\);[^\n]*history\.replaceState\(/);
  assert.match(page, /sessionStorage\.removeItem\('mm-setup-code'\)/);
  assert.doesNotMatch(page, /replaceState\([^)]*token=/, 'never written back into the address');
});

test("a fresh page: the Claude routes answer with the engine's 'idle' attempt, and the Sign in button still shows (resume draws running attempts only)", async () => {
  const vm = require('vm');
  const start = page.indexOf('  function oneButton(o) {');
  const end = page.indexOf('return { resume };', start);
  assert.ok(start > 0 && end > start, 'oneButton is in the page');
  const src = page.slice(start, page.indexOf('\n  }', end) + 4);
  const els = {};
  const $ = (id) => (els[id] = els[id] || { id, hidden: false, disabled: false, open: false, textContent: '', dataset: {}, href: '', addEventListener() {} });
  async function run(attempt) {
    for (const k of Object.keys(els)) delete els[k];
    $('c-start').hidden = false; $('c-flow').hidden = true;
    const ctx = { $, window: {}, setTimeout: () => 0, clearTimeout: () => {}, clear() {}, say() {}, loadQr: async () => {},
      api: async () => ({ status: 200, body: { canSignIn: true, signedIn: false, attempt } }) };
    vm.createContext(ctx);
    const ob = vm.runInContext(src + '\noneButton({ p: "c", name: "Claude", base: "/api/claude-signin", msg: "m", getting: "", checking: "", failed: "" })', ctx);
    await ob.resume();
    return { start: !$('c-start').hidden, flow: !$('c-flow').hidden };
  }
  for (const state of ['idle', 'done', 'failed', 'cancelled']) {
    assert.deepStrictEqual(await run({ state, id: null }), { start: true, flow: false }, `attempt '${state}': the button shows`);
  }
  assert.deepStrictEqual(await run(null), { start: true, flow: false }, 'no attempt: the button shows');
  for (const state of ['starting', 'checking']) {
    assert.deepStrictEqual(await run({ state, id: 'a1' }), { start: false, flow: true }, `attempt '${state}': the running flow shows`);
  }
});

test('no sign-in message sends the person to a terminal (no commands in the Claude or ChatGPT words)', () => {
  const words = [require('../lib/claude-signin').WORDS, require('../lib/codex-signin').WORDS];
  const all = [];
  const walk = (v) => { if (typeof v === 'string') all.push(v); else if (v && typeof v === 'object') Object.values(v).forEach(walk); };
  words.forEach(walk);
  assert.ok(all.length > 10, 'the words were read');
  for (const t of all) assert.doesNotMatch(t, /mymaestro |curl |\| *bash|`|run:|terminal/i, t);
});

test("the checks' answers on this page never name a command: missing, signed out and API key point to the card's blue button", () => {
  const vm = require('vm');
  const pick = (name) => { const s = page.indexOf('  function ' + name + '('); return page.slice(s, page.indexOf('\n  }', s) + 4); };
  const one = (name) => { const s = page.indexOf('  function ' + name + '('); return page.slice(s, page.indexOf('\n', s)); };
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(one('adviceText') + '\n' + pick('checkAdvice'), ctx);
  const welcome = fs.readFileSync(path.join(__dirname, '..', 'lib', 'welcome.js'), 'utf8');
  const errors = [...welcome.matchAll(/state: '([a-z-]+)', error: '((?:[^'\\]|\\.)*)'/g)].map(m => ({ state: m[1], error: m[2].replace(/\\'/g, "'") }));
  assert.ok(errors.some(e => /mymaestro|command above/.test(e.error)), 'the shared answers do name commands (for the command line)');
  for (const who of ['Claude', 'ChatGPT']) {
    for (const body of errors) {
      const t = ctx.checkAdvice({ body: { ok: false, ...body } }, who, who + ' did not answer.');
      assert.doesNotMatch(t, /mymaestro|command above|terminal|\bRun:|curl /i, `${who} ${body.state}: ${t}`);
    }
    assert.match(ctx.checkAdvice({ body: { ok: false, state: 'missing', error: 'x' } }, who, ''), new RegExp('Press the blue Sign in with ' + who + ' button'));
  }
  assert.strictEqual(ctx.checkAdvice({ body: { ok: false, state: 'limit', error: 'Plan limit reached.' } }, 'Claude', ''), 'Plan limit reached.');
});

// ── "Codex" is the client's name, not the person's: the page and the shared check words say ChatGPT ──
test('welcome.html says ChatGPT, never Codex, anywhere on the page', () => {
  assert.ok(!/Codex/.test(page), 'no "Codex" anywhere on the page: ' + ((page.match(/.{0,40}Codex.{0,40}/) || [''])[0]));
  assert.ok(page.includes('<span class="d">Uses your paid ChatGPT plan. No per-message charges.</span>'));
  assert.ok(page.includes("chatgptCheck('ChatGPT is on this computer: checking that it is signed in…', true);"));
});

test('the check words people read (lib/welcome.js) and the ChatGPT sign-in words (lib/codex-signin.js) never say Codex', () => {
  const welcomeSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'welcome.js'), 'utf8');
  // every string that goes to a person: the error: '...' answers
  const answers = [...welcomeSrc.matchAll(/error: (['"])((?:(?!\1)[^\\]|\\.)*)\1/g)].map(m => m[2]);   // single- or double-quoted
  assert.ok(answers.length > 20);
  for (const a of answers) assert.ok(!/Codex/.test(a), a);
  assert.ok(answers.includes("ChatGPT is signed in but isn't ready yet. Wait a minute, then press the blue Sign in with ChatGPT button again."));
  const walk = (v, out) => { if (typeof v === 'string') out.push(v); else if (v && typeof v === 'object') Object.values(v).forEach(x => walk(x, out)); return out; };
  for (const t of walk(require('../lib/codex-signin').WORDS, [])) assert.ok(!/Codex/.test(t), t);
});

// ── installed but won't start: 'broken' ──
test("a check that found the client but could not start it is 'broken': one sentence, with the card's blue button", () => {
  const vm = require('vm');
  const pick = (name) => { const s = page.indexOf('  function ' + name + '('); return page.slice(s, page.indexOf('\n  }', s) + 4); };
  const one = (name) => { const s = page.indexOf('  function ' + name + '('); return page.slice(s, page.indexOf('\n', s)); };
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(one('adviceText') + '\n' + pick('checkAdvice'), ctx);
  assert.strictEqual(ctx.checkAdvice({ body: { ok: false, state: 'broken', error: 'x' } }, 'Claude', ''), "Claude isn't working on this computer yet. Press the blue Sign in with Claude button to fix it.");
  assert.strictEqual(ctx.checkAdvice({ body: { ok: false, state: 'broken', error: 'x' } }, 'ChatGPT', ''), "ChatGPT isn't working on this computer yet. Press the blue Sign in with ChatGPT button to fix it.");
  // the quiet check on arrival still hides only "missing" and "signed-out": a broken client is shown, with its way out
  assert.ok(script.includes("['missing', 'signed-out'].includes(res.body.state)) clear('claude-msg')"));
});

test("lib/welcome.js answers 'broken' (not 'missing') for a client that is there but cannot start, in the sign-in's own words", () => {
  const { createWelcome } = require('../lib/welcome');
  const w = createWelcome({ dataDir: fs.mkdtempSync(path.join(require('os').tmpdir(), 'wob-')), env: {}, settings: { getSettings: () => ({}), updateSettings: () => {} }, claudeAuth: { getClaudeAuthStatus: () => ({}) } });
  const claude = w.classifyClaude('spawn claude ENOENT');
  const gpt = w.classifyChatGPT('spawn codex ENOENT');
  assert.deepStrictEqual([claude.state, gpt.state], ['broken', 'broken']);
  // the check names the card's blue button (on screen there); the sign-in's own words say to start the sign-in again (its button differs per page)
  assert.strictEqual(claude.error, "Claude isn't working on this computer yet. Press the blue Sign in with Claude button to fix it.");
  assert.strictEqual(gpt.error, "ChatGPT isn't working on this computer yet. Press the blue Sign in with ChatGPT button to fix it.");
  assert.strictEqual(require('../lib/claude-signin').WORDS.failed.broken, "Claude isn't working on this computer yet. Start the sign-in again to fix it.");
  assert.strictEqual(require('../lib/codex-signin').WORDS.failed.broken, "ChatGPT isn't working on this computer yet. Start the sign-in again to fix it.");
});

// ── The blocked box says the right thing for its two cases ──
// The sign-in pop-up opens and then the person closes it: the box must say the window was closed (not "the browser did not
// open it"). A flag winEverOpened remembers a window object ever came back open. The default wording is the browser-blocked one.
test('the blocked box has a stable element for its sentence and button, and both wordings exist on the page', () => {
  // the markup: each card's sentence has a stable id so the script can rewrite it; the existing button stays
  for (const p of ['c', 'g']) {
    assert.ok(aiSection.includes(`<p class="so-step" id="${p}-blocked-text">Your browser did not open the sign-in window by itself.</p>`), p + ' sentence element');
    assert.ok(aiSection.includes(`<button class="primary so-big" id="${p}-open" type="button">Open the sign-in window</button>`), p + ' button stays');
  }
  // the four strings the script switches between, all set with textContent (both live in the script, none in the markup twice)
  for (const s of [
    'Your browser did not open the sign-in window by itself.',
    'The sign-in window was closed before you finished.',
    'Open the sign-in window',
    'Open the sign-in window again',
  ]) assert.ok(script.includes("'" + s + "'"), 'wording present: ' + s);
});

test('the closed wording is chosen only when winEverOpened is true; the browser-blocked wording is the default', () => {
  const block = script.slice(script.indexOf('function oneButton'), script.indexOf('const claudeSignIn'));
  assert.ok(block.includes('let polling = 0, gen = 0, attemptId = null, shownLink = null, win = null, winLink = null, winEverOpened = false;'), 'flag defaults to false');
  // one helper owns both wordings: the closed sentence and the "again" button come from winEverOpened === true only
  const bw = block.slice(block.indexOf('function blockedWords()'), block.indexOf('function closeWin()'));
  assert.match(bw, /if \(winEverOpened\) \{ el\('blocked-text'\)\.textContent = 'The sign-in window was closed before you finished\.'; el\('open'\)\.textContent = 'Open the sign-in window again'; \}/);
  assert.match(bw, /else \{ el\('blocked-text'\)\.textContent = 'Your browser did not open the sign-in window by itself\.'; el\('open'\)\.textContent = 'Open the sign-in window'; \}/);
  // and it is applied wherever the box is shown: the post-press reveal and the draw-time (window gone) reveal
  assert.ok(block.includes("el('blocked').hidden = opened; blockedWords();"), 'post-press reveal sets the words');
  assert.ok(block.includes("el('blocked').hidden = !waiting || winOpen(); blockedWords();"), 'the draw-time reveal sets the words');
});

test('openWin sets winEverOpened only when a window came back and was not blocked/closed; reset() clears it and restores the default wording', () => {
  const block = script.slice(script.indexOf('function oneButton'), script.indexOf('const claudeSignIn'));
  // both failure guards (window.open returned nothing; the window is already closed) come back before the flag is set
  assert.match(block, /if \(!w\) \{ win = null; winLink = null; return false; \}\s*\n\s*if \(signinWindowBlocked\(w\)\) \{ win = null; winLink = null; return false; \}\s*\n\s*win = w; winLink = null; winEverOpened = true;/);
  assert.strictEqual((block.match(/winEverOpened = true/g) || []).length, 1, 'set only in openWin');
  assert.ok(block.includes('closeWin(); winEverOpened = false; blockedWords();'), 'reset clears the flag and restores the default wording');
});

test('reset (an idle or gone attempt) leaves the blocked box in its default browser-blocked wording', async () => {
  const vm = require('vm');
  const start = page.indexOf('  function oneButton(o) {');
  const end = page.indexOf('return { resume };', start);
  assert.ok(start > 0 && end > start, 'oneButton is in the page');
  const src = page.slice(start, page.indexOf('\n  }', end) + 4);
  const els = {};
  const $ = (id) => (els[id] = els[id] || { id, hidden: false, disabled: false, open: false, textContent: '', dataset: {}, href: '', addEventListener() {} });
  const ctx = { $, window: {}, setTimeout: () => 0, clearTimeout: () => {}, clear() {}, say() {}, loadQr: async () => {},
    api: async () => ({ status: 200, body: { canSignIn: true, signedIn: false, attempt: { state: 'starting', id: 'a1' } } }) };
  vm.createContext(ctx);
  const ob = vm.runInContext(src + '\noneButton({ p: "c", name: "Claude", base: "/api/claude-signin", msg: "m", getting: "", checking: "", failed: "" })', ctx);
  // a running attempt with no window (resume never opens one): the box words fall back to the browser-blocked sentence and the original button
  await ob.resume();
  assert.strictEqual(els['c-blocked-text'].textContent, 'Your browser did not open the sign-in window by itself.');
  assert.strictEqual(els['c-open'].textContent, 'Open the sign-in window');
});

test('the waiting sentence is empty while the blocked box is showing (the window was closed)', () => {
  const block = script.slice(script.indexOf('function oneButton'), script.indexOf('const claudeSignIn'));
  assert.ok(block.includes("flowText(manual || !el('blocked').hidden ? '' : 'Waiting for you to finish signing in…')"), 'the draw() line');
  assert.ok(block.includes("el('blocked').hidden = !waiting || winOpen(); blockedWords();"), 'draw runs on every poll, so the sentence comes back once the box hides');
});

test('the page script parses', () => {
  const m = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(m.length > 0, 'at least one inline script');
  m.forEach((x) => { new Function(x[1]); });
});
