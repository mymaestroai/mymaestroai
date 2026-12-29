// The owner's live view of one room. Watching is view only; "Take over" reconnects on the control door and "Hand back" returns to watching.
// The hub only allows this to the signed-in owner. Nothing here is sent anywhere but to the hub's own websocket path.
import RFB from './novnc/core/rfb.js';

const CONFIRM = 'You will control the program directly. Agents keep working unless you stop them.';
const $ = (id) => document.getElementById(id);
const roomId = new URLSearchParams(location.search).get('room') || '';
const screen = $('screen'), statusEl = $('status'), take = $('take'), give = $('give'), note = $('note');
let rfb = null;
let control = false;
let attempt = 0;
let gaveUp = false;

function setStatus(text, cls) { statusEl.textContent = text; statusEl.className = 'status' + (cls ? ' ' + cls : ''); }
function showNote(text) { note.textContent = text || ''; note.hidden = !text; }
function buttons() { take.hidden = !rfb || control; give.hidden = !rfb || !control; }

function leave() {
  if (rfb) { const old = rfb; rfb = null; try { old.disconnect(); } catch (e) { /* already closed */ } }
  while (screen.firstChild) screen.removeChild(screen.firstChild);
}

function connect(wantControl) {
  leave();
  control = !!wantControl;
  gaveUp = false;
  const mine = ++attempt;
  buttons();
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(roomId)) { setStatus('No room chosen. Go back to the rooms list.', 'bad'); return; }
  setStatus('Connecting…');
  const url = (location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host + '/modules/app-rooms/ui/ws/' + encodeURIComponent(roomId) + '?control=' + (control ? '1' : '0');
  let r;
  try { r = new RFB(screen, url, { shared: true }); } catch (e) { setStatus('Could not open the screen.', 'bad'); return; }
  rfb = r;
  r.scaleViewport = true;
  r.resizeSession = false;
  r.clipViewport = false;
  r.viewOnly = !control;
  r.background = '#000';
  r.addEventListener('connect', () => {
    if (mine !== attempt) return;
    setStatus(control ? 'You are in control' : 'Watching (view only)', control ? 'control' : 'live');
    showNote(control ? 'You are controlling the program directly. Agents keep working unless you stop them.' : '');
    buttons();
    try { r.focus(); } catch (e) { /* not needed */ }
  });
  r.addEventListener('disconnect', (ev) => {
    if (mine !== attempt) return;
    rfb = null;
    buttons();
    const clean = ev && ev.detail && ev.detail.clean;
    setStatus(clean ? 'Disconnected.' : 'Could not reach the room. Is it running?', clean ? '' : 'bad');
    if (!clean && !gaveUp) {
      gaveUp = true;
      showNote('The room may be stopped. Start it from the rooms list, then reload this page.');
    }
  });
  r.addEventListener('securityfailure', () => { if (mine === attempt) setStatus('The room refused the connection.', 'bad'); });
}

take.addEventListener('click', () => {
  if (!window.confirm(CONFIRM)) return;
  connect(true);
});
give.addEventListener('click', () => { showNote(''); connect(false); });
document.addEventListener('visibilitychange', () => { /* the screen keeps updating in the background; nothing to do */ });
window.addEventListener('pagehide', leave);

// The room's name comes from the rooms list the page already has an action for; the id is shown if it cannot be read.
$('name').textContent = roomId || 'Room';
(async () => {
  try {
    const r = await fetch('/api/modules/app-rooms/action/list_rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ args: {} }) });
    if (!r.ok) return;
    const j = await r.json();
    const list = (j && j.result && j.result.rooms) || [];
    const me = list.find((x) => x && x.id === roomId);
    if (me && me.name) { $('name').textContent = me.name; document.title = me.name + ' - room screen'; }
  } catch (e) { /* the id is fine */ }
})();
connect(false);
