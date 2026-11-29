'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

test('mobile.html links the manifest and has the two tabs; Activity is in the ⋮ menu', () => {
  const html = read('mobile.html');
  assert.match(html, /<link rel="manifest" href="\/manifest\.json">/);
  const bar = html.slice(html.indexOf('<nav id="tabbar">'), html.indexOf('</nav>', html.indexOf('<nav id="tabbar">')));
  assert.deepStrictEqual([...bar.matchAll(/<button id="(tab-[a-z]+)"/g)].map(m => m[1]), ['tab-agents', 'tab-chat'], 'Agents and Chat only: Activity was easy to tap by accident');
  const menu = html.slice(html.indexOf('<div id="menu">'), html.indexOf('</div>', html.indexOf('id="menu-restart"')));
  assert.ok(menu.includes('<a id="menu-activity" href="#activity"><span>&#x26A1; Activity</span><span class="menu-count" id="act-unread"></span></a>'), 'Activity, with its count of new events: a plain #activity link, which a script from before the move follows too');
  assert.ok(menu.indexOf('id="menu-activity"') > menu.indexOf('id="menu-files"'));   // phone-menu reorder: Files is in the top group, Activity under Advanced > Tools
  assert.ok(html.includes('</nav>\n  <!-- Activity moved into the ⋮ menu.') && html.includes('<button id="tab-activity" hidden aria-hidden="true" tabindex="-1"></button>'), 'an invisible stand-in for scripts from before the move, outside the bar');
  assert.ok(html.includes('src="mobile.js"'));
  const js = read('mobile.js');
  assert.ok(js.includes("$('menu-activity')?.addEventListener('click', (e) => { e.preventDefault(); navigate('activity'); });"), 'the current script handles the tap itself: one history entry');
  assert.ok(js.includes("window.addEventListener('popstate', (e) => applyRoute(e.state || routeFromHash()));") && js.includes("const h = location.hash || '';"), 'every history step is routed from the hash (how an older script reaches the link)');
  assert.ok(js.includes("$(`tab-${s}`)?.classList.toggle('active', s === name);"), 'switching screens copes with Activity having no tab');
});

test('server.js maps /mobile to mobile.html and serves .webmanifest', () => {
  const src = read('server.js');
  assert.match(src, /pathname === '\/mobile'\)\s*\{\s*filePath = path\.join\(__dirname, 'mobile\.html'\)/);
  assert.match(src, /'\.webmanifest': 'application\/manifest\+json'/);
  assert.match(src, /'\.png': 'image\/png'/);
});

test('manifest parses and starts at /mobile with both icons present', () => {
  const m = JSON.parse(read('manifest.json'));
  assert.strictEqual(m.start_url, '/mobile.html');
  assert.strictEqual(m.display, 'standalone');
  for (const icon of m.icons) assert.ok(fs.existsSync(path.join(root, icon.src)), icon.src);
  assert.deepStrictEqual(m.icons.map(i => i.sizes).sort(), ['192x192', '512x512']);
});

test('service worker has a version and never caches /api/', () => {
  const sw = read('sw.js');
  assert.match(sw, /const VERSION = '[^']+'/);
  assert.ok(sw.includes("startsWith('/api/')"));
  const shell = sw.match(/const SHELL = \[([^\]]*)\]/)[1];
  assert.ok(!shell.includes('/api/'));
  assert.ok(shell.includes("'/mobile.html'") && shell.includes("'/mobile.js'") && !shell.includes("manifest") && !shell.includes("icons"));
});

test('mobile menu can restart the hub through the same endpoint as the desktop button', () => {
  const html = read('mobile.html');
  const js = read('mobile.js');
  assert.ok(html.includes('id="menu-restart"'), 'menu item');
  assert.ok(html.includes('<dialog id="restart-confirm">'), 'confirm dialog');
  assert.match(js, /api\('\/api\/restart', \{ method: 'POST' \}\)/);
  assert.ok(js.includes("$('menu-restart').addEventListener('click', confirmRestart)"));
  assert.ok(js.includes("$('restart-yes').addEventListener('click', restartHub)"));
  // Waits on /api/health and reloads, rather than guessing a fixed delay.
  assert.match(js, /api\('\/api\/health'/);
  assert.ok(read('app.js').includes("fetch('/api/restart', { method: 'POST'"), 'desktop uses the same endpoint');
});

test('mobile composer interjects into a running turn; Stop moves to the header; service worker is v10', () => {
  const js = read('mobile.js');
  const html = read('mobile.html');
  assert.match(js, /api\('\/api\/chat\/interject', \{\s*method: 'POST'/);
  assert.match(js, /setAttribute\('aria-label', interject \? 'Interject' : 'Send'\)/);
  assert.ok(js.includes("'Interject into the running turn…'"), 'composer placeholder while busy');
  assert.ok(js.includes("'delivered mid-turn'") && js.includes("'turn had already ended, sent as a new message'"));
  assert.match(js, /not currently processing/, 'falls back to a normal send when the turn is over');
  assert.match(js, /stopBtn\.hidden = !working && !own/, 'header Stop also covers a stream this phone started');
  assert.ok(js.includes('function stopOwnTurn') && js.includes('function sendInterjection'));
  assert.ok(html.includes('#send-btn.interject') && html.includes('.note.interject'));
  assert.match(read('sw.js'), /const VERSION = 'hub-mobile-v163'/);
  assert.ok(js.includes("addEventListener('controllerchange'"), 'a new build reloads the installed app once it takes control');
});

test('desktop banner is dismissible and shown on phones (by the screen) and narrow windows', () => {
  const app = read('app.js');
  assert.match(app, /window\.innerWidth < 700/);
  assert.ok(app.includes("'hub-mobile-banner'"));
  assert.ok(app.includes('hubPhoneLayout'));
});

test('send button sends on the touch itself (pointerdown preventDefault keeps the keyboard; pointerup sends; the trailing click is ignored)', () => {
  const js = read('mobile.js');
  const fn = js.slice(js.indexOf('function onComposerTap(btn, act)'), js.indexOf('function sendAndClose()'));
  assert.ok(fn.includes("btn.addEventListener('pointerdown', (e) => {\n    e.preventDefault();"), 'pointerdown keeps the box focused');
  assert.ok(fn.includes('actedAt = Date.now(); act();'), 'pointerup acts');
  assert.ok(fn.includes("btn.addEventListener('click', () => { if (Date.now() - actedAt < 700) return; act(); });"), 'click is the keyboard / screen-reader path, ignored right after a press that acted');
  assert.ok(js.includes("onComposerTap($('send-btn'), sendAndClose);"), 'Send uses it, keyboard and TalkBack activation included');
  assert.ok(!js.includes("$('send-btn').addEventListener('click', () => sendMessage());"), 'the old click-only binding is gone');
});

test('mobile push: the phone re-registers when the hub no longer knows its subscription, and can send itself a test', () => {
  const js = read('mobile.js'), html = read('mobile.html');
  assert.ok(js.includes("api('/api/push/status?endpoint=' + encodeURIComponent(sub.endpoint))"), 'asks the hub');
  assert.ok(js.includes("return again.ok ? 'on' : 'lost';"), 're-registers, else reports lost');
  assert.ok(js.includes("lost: '🔕 Notifications: your Maestro lost this phone"), 'menu names the lost state');
  assert.ok(html.includes('id="menu-notify-test"') && js.includes("$('menu-notify-test')?.addEventListener('click', testPush)"), 'test item wired');
  assert.ok(js.includes("api('/api/push/test', { method: 'POST'"), 'test item calls the hub');
});

test('service worker: a forced (test) push shows its banner even when the app is open in front', () => {
  const sw = read('sw.js');
  assert.ok(sw.includes("if (!data.force && list.some(c => c.focused && c.visibilityState === 'visible')) return;"));
  assert.match(sw, /const VERSION = 'hub-mobile-v163'/);
});

test('ask_user dialogs: a click only highlights the choice and a Submit button sends it (desktop and phone)', () => {
  const app = read('app.js'), m = read('mobile.js'), ih = read('index.html'), mh = read('mobile.html');
  assert.ok(app.includes("btn.classList.add('selected');") && app.includes("id=\"question-submit\" disabled>Submit</button>"), 'desktop selects then submits');
  assert.ok(!app.includes("submitAnswers(answers);\n          });\n        });\n\n        // Custom text input"), 'desktop no longer submits on option click');
  assert.ok(m.includes("else { b.classList.add('selected'); selected[i] = opt.label; }") && m.includes('<button class="qsubmit" disabled>Submit</button>'), 'phone selects then submits');
  assert.ok(app.includes('if (was) delete selected[qi];') && m.includes('if (was) delete selected[i];'), 'a second click on the highlighted option clears it');
  assert.ok(ih.includes('.question-option.selected {') && mh.includes('.question button.opt.selected {'), 'selected styles on both pages');
  assert.match(read('sw.js'), /const VERSION = 'hub-mobile-v163'/);
});

test('a pending ask_user question is re-shown from the hub event stream and on turn catch-up, on both pages (dedup by request id)', () => {
  const app = read('app.js'), m = read('mobile.js');
  const sdk = fs.readFileSync(path.join(root, 'lib', 'sdk-chat.js'), 'utf8');
  // changed: the remembered question now also carries adminOnly (spread after questions) so the turn/catch-up view can hide an admin-only question from members.
  // changed: and forUser (a card made for one person: GET .../turn serves it only to that person, access.questionForPerson)
  // changed on purpose (confirm cards say who and why, server side): the remembered question also carries the card context (agent, agentDisplay, reason, ...)
  // changed on purpose (confirm-card polish): a hub choices-only card is remembered with choicesOnly, so a catch-up draws it the same way
  assert.ok(sdk.includes("hubEvents.events.setQuestion(agentName, { request_id: requestId, ...cardContext, questions: event.questions, ...(fixed ? { fixed: true, change } : {}), ...(choicesOnly ? { choicesOnly: true } : {}), ...(args.adminOnly === true ? { adminOnly: true } : {}), ...(askForUser ? { forUser: askForUser } : {}) })"), 'server remembers the question');
  assert.ok(sdk.includes("questions: event.questions });") && sdk.includes("hubEvents.events.setQuestion(agentName, null)"), 'full question on the event stream; cleared when done');
  // changed on purpose (confirm cards say who and why): the card's header fields (agentDisplay, reason, waitSeconds...) are passed too
  assert.ok(app.includes("source.addEventListener('ask_user_done'") && app.includes("showQuestionModal({ request_id: ev.request_id, questions: ev.questions, agent: ev.agent, ...(ev.fixed === true ? { fixed: true, change: ev.change } : {}), ...(typeof cardHeaderFields === 'function' ? cardHeaderFields(ev) : {}) }"), 'desktop shows it from the event stream (a hub-built change card keeps fixed and change, and the header fields)');
  assert.ok(app.includes("if (turn.question && turn.question.request_id && !turn.ended) showQuestionModal(turn.question, chatId)"), 'desktop shows it on catch-up');
  assert.ok(app.includes("if (shownQuestions.has(request_id)) return resolve();"), 'desktop dedups');
  assert.ok(m.includes("if (chatOpenFor(ev.agent)) showQuestion(q);") && m.includes("pendingQuestionsByAgent.set(ev.agent, q);"), 'phone shows or parks it');
  assert.ok(m.includes("toast(`❓ ${displayName(ev.agent)} is asking you something. Tap to answer.`, 8000, () => navigate('chat', ev.agent));"), 'a parked question says so, and the notice opens that chat');
  assert.ok(m.includes("t.onclick = onTap ? () => { t.classList.remove('on'); onTap(); } : null;"), 'the toast can lead somewhere');
  assert.ok(m.includes("if (d.turn.question && d.turn.question.request_id && !d.turn.ended) showQuestion(d.turn.question);"), 'phone shows it on catch-up');
  // Joining a running turn (the app opened mid-turn, or reopened) shows the question that turn waits on: this path
  // used to fetch the turn and drop the question, so a question asked before the phone joined never appeared.
  assert.ok(m.includes("if (!turn.ended && turn.question && turn.question.request_id) {\n    if (chatOpenFor(ra.agent)) showQuestion(turn.question); else pendingQuestionsByAgent.set(ra.agent, turn.question);"), 'phone shows it when re-attaching');
  // Parked questions are shown when their chat opens (the old lookup used the global `name`, so they never were).
  assert.ok(m.includes("const parked = pendingQuestionsByAgent.get(name);\n  if (parked) { pendingQuestionsByAgent.delete(name); showQuestion(parked); }"), 'opening the chat shows a parked question');
  assert.ok(m.includes("const pq = pendingQuestionsByAgent.get(rec.agent);") && !m.includes("const pq = pendingQuestionsByAgent.get(name);"), 'own-stream path looks up its own agent');
  assert.ok(m.includes("on('ask_user_done'") && m.includes("if (shownQuestions.has(request_id)) {"), 'phone closes and dedups');
  // changed on purpose (confirm card design pass P4): putting the box back also repaints the suggestion card and the "for you" bar
  assert.ok(m.includes("if (old && !old.isConnected) { chatEl().appendChild(old); scrollChat(); if (typeof questionCardFoldSync === 'function') questionCardFoldSync(); }"), 'an unanswered question survives the chat being closed and reopened');
  assert.match(read('sw.js'), /const VERSION = 'hub-mobile-v163'/);
});

test('after a hub restart both pages reload themselves: hello carries the boot id, a changed id triggers a reload once nothing streams', () => {
  const he = fs.readFileSync(path.join(root, 'lib', 'hub-events.js'), 'utf8');
  assert.ok(he.includes("replayed: last > 0, boot: bootId }"), 'hello carries boot');
  const { createHubEvents } = require('../lib/hub-events');
  const ev = createHubEvents({ bootId: 'boot-test-1' });
  const writes = []; const res = { write: (s) => writes.push(s), on() {}, once() {}, setHeader() {}, writeHead() {} };
  try { ev.subscribe({ headers: {}, url: '/api/events', on() {} }, res); } catch {}
  assert.ok(writes.some(w => w.includes('"boot":"boot-test-1"')), writes.join('|').slice(0, 300));
  const app = read('app.js'), m = read('mobile.js');
  assert.ok(app.includes("ev.boot !== window.__hubBoot") && app.includes("Object.values(chats).some(c => c && c.controller)") && app.includes('location.reload()'), 'desktop reloads when idle');
  assert.ok(m.includes("ev.boot !== window.__hubBoot") && m.includes("const busy = () => streams.size || (typingNow() && Date.now() - since < 600000) || dialogGuard.hasChanges() || hubDraftExists();") && m.includes("const go = () => { if (busy()) { setTimeout(go, 2000); return; } setTimeout(() => { if (busy()) go(); else location.reload(); }, 800); };"), 'phone reloads when idle and not typing');
  assert.match(read('sw.js'), /const VERSION = 'hub-mobile-v163'/);
});

test('a pasted image with no words is a valid chat message (no HTTP 400)', () => {
  const sdk = fs.readFileSync(path.join(root, 'lib', 'sdk-chat.js'), 'utf8');
  assert.ok(sdk.includes("const message = typeof body.message === 'string' && body.message.trim() ? body.message : (hasAttachment ? '(see the attached image)' : '');"));
  assert.ok(sdk.includes("'Type a message or attach an image'"));
});

test('phone: Update your Maestro in the menu (admins only) asks the channel like the desktop dialog, posts it, then restarts', () => {
  const html = read('mobile.html'), js = read('mobile.js');
  assert.ok(html.includes('<button id="menu-update">') && html.includes('<dialog id="update-sheet"></dialog>'));
  assert.ok(js.includes('async function openUpdateSheet()') && js.includes("$('menu-update').addEventListener('click', openUpdateSheet);"));
  assert.ok(js.includes("const r = await api('/api/git-sync/status');"), 'reads the same status as the desktop dialog');
  assert.ok(js.includes(`name="upd-channel"`) && js.includes('Switch to ${other.label} & restart'), 'channel radios with the switch label');
  assert.ok(js.includes("await api(asideOnly ? '/api/git-sync/put-aside' : force ? '/api/git-sync/force-update' : '/api/git-sync/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(channel && !asideOnly ? { channel } : {}) });"), 'the update, or (after a confirm) put the changes aside and update; the chosen channel is kept (changed with the local-edits rule: nothing is discarded). Was: the update, or with confirmation the discard-and-update');
  assert.ok(js.includes("if (hubMe && !hubMe.isAdmin) { $('menu-restart').hidden = true; $('menu-update').hidden = true; }"), 'members see neither Update nor Restart');
  assert.ok(js.includes('setTimeout(() => { d.close(); restartHub(); }, 800);'), 'reuses the Restart button\'s wait-for-hub path');
});

test('send and notify buttons take the whole touch: touch-action none, touchstart cancelled, pointerup still acts', () => {
  const js = read('mobile.js');
  const html = read('mobile.html');
  // the bell moved to the chat header: its own touch-action rule is there, Send keeps its rule
  assert.match(html, /#send-btn \{ touch-action: none; \}/);
  assert.match(html, /#chat-head \.notify-chip \{[^}]*touch-action: none;/);
  const fn = js.slice(js.indexOf('function onComposerTap(btn, act)'), js.indexOf('function sendAndClose()'));
  assert.ok(fn.includes("btn.addEventListener('touchstart', (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });"));
  assert.ok(js.includes("onComposerTap($('send-btn'), sendAndClose);") && js.includes("onComposerTap($('chat-notify-btn'), onNotifyBellTap);"), 'both buttons');   // changed on purpose: the bell runs onNotifyBellTap (Notify me while a reply runs, else the agent's notification sheet)
});

test('a press only acts as a tap: primary button, same pointer, released near where the button was; a cancel forgets it', () => {
  const js = read('mobile.js');
  const fn = js.slice(js.indexOf('function onComposerTap(btn, act)'), js.indexOf('function sendAndClose()'));
  assert.ok(fn.includes('if (e.button === 0 && e.isPrimary) down = { id: e.pointerId, r: btn.getBoundingClientRect() };'), 'right-click and second fingers do nothing, and do not cancel the first finger');
  assert.ok(fn.includes("btn.addEventListener('pointercancel', (e) => { if (down && e.pointerId === down.id) down = null; });"), 'only the pressing pointer can cancel');
  assert.ok(fn.includes('if (!d || e.pointerId !== d.id) return;\n    down = null;'), 'another pointer lifting leaves the press alone');
  assert.match(fn, /if \(e\.clientX < d\.r\.left - slop \|\| e\.clientX > d\.r\.right \+ slop \|\| e\.clientY < d\.r\.top - slop \|\| e\.clientY > d\.r\.bottom \+ slop\) return;/, 'dragging off the button cancels');
  assert.ok(fn.includes('slop) return;\n    actedAt = Date.now(); act();'), 'it acts only after the checks');
});

test('after a send the message box lets go so the keyboard closes; nothing to send keeps it up', () => {
  const js = read('mobile.js');
  const fn = js.slice(js.indexOf('function sendAndClose()'), js.indexOf('async function sendMessage('));
  assert.ok(fn.includes('sendMessage();'), 'it sends first');
  assert.match(fn, /if \(\(hadText && !input\.value\.trim\(\)\) \|\| \(hadImages && !pendingImages\.length\)\) input\.blur\(\);/);
  assert.ok(fn.indexOf('sendMessage();') < fn.indexOf('input.blur()'), 'the box lets go only after the send has taken the text');
  assert.ok(!js.includes('tapLog') && !js.includes('menu-tapreport'), 'the temporary tap recorder is gone');
});

test('the message box keeps a draft per agent: saved as you type, restored when the chat opens, cleared by a send', () => {
  const js = read('mobile.js');
  assert.ok(js.includes("const DRAFTS_KEY = 'hub-mobile-drafts';") && js.includes('function saveDraft(agent, text)') && js.includes('function restoreDraft(agent)'));
  assert.ok(js.includes('saveDraft(current, input.value); });'), 'every keystroke is kept');
  assert.ok(js.includes('if (!same) restoreDraft(name);'), 'opening a chat brings its draft back (also after a reload)');
  // The whole of sendMessage (to its closing brace at the start of a line), so the check does not break as the function grows.
  const sendStart = js.indexOf('async function sendMessage(');
  const send = js.slice(sendStart, js.indexOf('\n}\n', sendStart) + 2);
  assert.ok(send.includes("input.style.height = 'auto';\n    saveDraft(agent, '');"), 'a send clears the draft');
  assert.ok(js.includes("input.value = text;\n        saveDraft(agent, text);"), 'a refused send (409) puts the text back and keeps it');
  const inter = js.slice(js.indexOf('async function sendInterjection('), js.indexOf('async function sendInterjection(') + 3800);   // (window widened: the refused-by-a-consultation branch was added at the top of the result handling)
  assert.ok(inter.includes("saveDraft(agent, '');") && inter.includes('{ input.value = text; saveDraft(agent, text); }'), 'interjections too');
});

test('the app does not reload itself while the message box is in use (focused or holding text), for up to 10 minutes', () => {
  const js = read('mobile.js');
  assert.ok(js.includes("function typingNow() { const i = $('msg-input'); return !!i && (document.activeElement === i || !!i.value.trim()); }"));
  const reloads = js.split('location.reload()').length - 1;
  // changed on purpose (restart pick-up): a fifth site, the page loaded while your Maestro was away loads again once it is back, never under a draft or while typing
  assert.strictEqual(reloads, 5, 'five reload sites: hub back after Restart, hub restarted, new app version, ⋮ → Reload app (only when the person presses it; the draft is saved first), and a page loaded while away once it is back');
  // changed on purpose (restart pick-up review): the away reload uses the same busy test as the boot-id reload (hubAwayBusy), and only a first check that found My Maestro away reloads
  assert.ok(js.includes("if (hubAwayBusy(since)) { setTimeout(go, 2000); return; } window.__hubReloading = true; location.reload();"), 'the away reload waits while a reply streams, the box is in use or holds a draft');
  assert.ok(js.includes("function hubAwayBusy(since) { return streams.size || reattaches.size || (typingNow() && Date.now() - since < 600000) || dialogGuard.hasChanges() || hubDraftExists(); }"));
  assert.ok(js.includes("go: () => { if (current && $('msg-input')) saveDraft(current, $('msg-input').value); if (reloadKeepChat) reloadStash(); reloadKeepChat = false; location.reload(); },"), 'Reload app saves the draft right before reloading (and, from the ↻ arrows, the open chat)');
  assert.ok(js.includes("const busy = () => streams.size || (typingNow() && Date.now() - since < 600000) || dialogGuard.hasChanges() || hubDraftExists();\n        const go = () => { if (busy()) { setTimeout(go, 2000); return; } setTimeout(() => { if (busy()) go(); else location.reload(); }, 800); };"), 'after a hub restart');
  assert.ok(js.includes("const busy = () => streams.size || reattaches.size || (typingNow() && Date.now() - since < 600000) || dialogGuard.hasChanges() || hubDraftExists();\n      const go = () => { if (busy()) { setTimeout(go, 2000); return; } toast('Updating to the new version…'); setTimeout(() => { if (busy()) go(); else location.reload(); }, 800); };"), 'after a new app version');
});

test('the ⋮ menu never runs past the bottom of the screen: it is capped to the screen and scrolls inside itself', () => {
  const html = read('mobile.html');
  const css = html.slice(html.indexOf('#menu { position: fixed;'), html.indexOf('#menu.open'));
  assert.ok(/max-height: calc\(100dvh - var\(--sat\) - 60px - var\(--sab\)\)/.test(css), 'capped to the visible screen height');
  assert.ok(/max-height: calc\(100vh - /.test(css), 'with a fallback for browsers without dvh');
  assert.ok(/overflow-y: auto/.test(css) && /overscroll-behavior: contain/.test(css), 'scrolls inside itself without moving the page');
});
