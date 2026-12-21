'use strict';
// The page talks to the module only through POST /api/modules/app-rooms/action/<name> (see modules/README.md). Text goes in with textContent, never as HTML.
(function () {
  var base = '/api/modules/app-rooms/action/';
  var msg = document.getElementById('msg');
  var box = document.getElementById('rooms');
  var shareFolder = 'the share folder of your Maestro';
  var timer = null;

  function call(name, args) {
    return fetch(base + name, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ args: args || {} }) })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok || j.error) throw new Error((j.error && j.error.message) || (typeof j.error === 'string' ? j.error : '') || 'The request failed.'); return j.result; }); });
  }
  function say(text, bad) { msg.textContent = text; msg.className = bad ? 'bad' : 'muted'; }
  function fail(e) { say(e && e.message ? e.message : 'The request failed.', true); }
  function list(text) { return String(text || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean); }
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; }
  function btn(text, cls, fn) { var b = el('button', cls || '', text); b.type = 'button'; b.addEventListener('click', function () { b.disabled = true; Promise.resolve(fn()).then(function () { b.disabled = !!b.getAttribute('data-off'); }, function () { b.disabled = !!b.getAttribute('data-off'); }); }); return b; }

  // State in plain words: Running (room up, program not), Program running, Stopped, Unknown.
  function stateOf(r) {
    if (!r.running) return { text: 'Stopped', cls: 'off' };
    if (r.appRunning === 'unknown') return { text: 'Unknown', cls: 'unk' };
    return r.appRunning ? { text: 'Program running', cls: 'on' } : { text: 'Running', cls: 'idle' };
  }
  function jobText(j) {
    if (!j) return '';
    if (j.state === 'working') return j.what + ' in progress';
    if (j.state === 'failed') return j.what + ' failed: ' + j.message;
    return '';
  }
  function networkText(r) { return (r.allow && r.allow.length) ? r.allow.join(', ') : 'No network'; }

  // What the two action buttons look like for a room's state text. The blue primary goes to the one live choice:
  // Start while the program is not running, Stop while it runs; when the state is Unknown both are plain and live.
  function actionButtons(stateText) {
    var running = stateText === 'Program running', idle = stateText === 'Running' || stateText === 'Stopped';
    // Start takes the blue primary only when the program is not running (Running or Stopped); while it runs or the state is Unknown the button stays plain.
    return {
      start: { cls: idle ? 'primary' : '', off: running, enabled: !running },
      stop: { cls: '', off: idle, enabled: !idle }
    };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { actionButtons: actionButtons }; // For node:test; the page loads the script without it.

  // One small form inside a folded section: a field, its help line and a button.
  function section(title, build) {
    var d = el('details', 'more'); d.appendChild(el('summary', '', title));
    var inner = el('div', 'inner'); build(inner); d.appendChild(inner); return d;
  }
  function field(parent, id, label, help, attrs) {
    parent.appendChild(Object.assign(el('label', '', label), { htmlFor: id }));
    var i = el('input'); i.id = id; Object.keys(attrs || {}).forEach(function (k) { i.setAttribute(k, attrs[k]); });
    parent.appendChild(i); parent.appendChild(el('p', 'help', help)); return i;
  }

  function card(r) {
    var c = el('article', 'card room'); c.setAttribute('data-room', r.id);
    var head = el('div', 'head');
    var t = el('div'); t.appendChild(el('h3', '', r.name)); t.appendChild(el('code', '', r.id)); head.appendChild(t);
    var s = stateOf(r); head.appendChild(el('span', 'badge ' + s.cls, s.text));
    c.appendChild(head);
    if (r.imageStale) c.appendChild(el('p', 'warn', 'Image out of date. The room is rebuilt the next time its program is stopped and started.'));
    var jt = jobText(r.job);
    if (jt) c.appendChild(el('p', r.job.state === 'failed' ? 'bad' : 'muted', jt));
    var facts = el('dl', 'facts');
    function fact(k, v) { facts.appendChild(el('dt', '', k)); facts.appendChild(el('dd', '', v)); }
    fact('Screen', r.screen ? r.screen.width + ' x ' + r.screen.height : 'not known');
    fact('Network', networkText(r));
    c.appendChild(facts);

    var row = el('div', 'actions');
    var watch = el('a', 'button', 'Watch'); watch.href = 'view.html?room=' + encodeURIComponent(r.id); watch.title = 'See the room\u2019s screen live';
    row.appendChild(watch);
    // The buttons follow the state: the blue primary marks the one live choice (Start while the program is not running, Stop while it runs); while the state is Unknown both are plain and on.
    var acts = actionButtons(s.text);
    var startBtn = btn('Start program', acts.start.cls, function () {
      say('Starting the program\u2026');
      return call('start_app', { id: r.id }).then(function (x) { say(x.message); return refresh(); }).catch(fail);
    });
    var stopBtn = btn('Stop program', acts.stop.cls, function () {
      return call('stop_app', { id: r.id }).then(function (x) { say(x.message); return refresh(); }).catch(fail);
    });
    startBtn.setAttribute('data-off', acts.start.off ? '1' : ''); startBtn.disabled = !acts.start.enabled;
    stopBtn.setAttribute('data-off', acts.stop.off ? '1' : ''); stopBtn.disabled = !acts.stop.enabled;
    row.appendChild(startBtn);
    row.appendChild(stopBtn);
    c.appendChild(row);
    c.appendChild(el('p', 'help', 'Watch shows the screen live and lets you take over. Start program starts the room if it is stopped, then its program. Stop program stops only the program; the room and its files stay.'));

    c.appendChild(section('Install a program', function (d) {
      var f = field(d, 'i-' + r.id, 'File path', 'The full path of an .AppImage or .deb file inside ' + shareFolder + ' (no links). Nothing else is read. The program runs sealed, but it is still a program you chose: install only what you trust.', { maxlength: '1000', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', placeholder: shareFolder + 'program.AppImage' });
      d.appendChild(btn('Install', '', function () {
        return call('install_app', { id: r.id, file: f.value.trim() }).then(function (x) { say(x.message); return refresh(); }).catch(fail);
      }));
    }));
    c.appendChild(section('Network', function (d) {
      var f = field(d, 'w-' + r.id, 'Allowed addresses', 'Off by default. Each address you add lets the program reach that one server; nothing else. Comma separated, host or host:port. Empty means no network at all. This replaces the whole list. Risk: the program, and an agent using it, can send data to every address you list.', { autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', placeholder: 'example.com, example.org:443' });
      f.value = (r.allow || []).join(', ');
      d.appendChild(btn('Save the list', '', function () {
        return call('set_allow', { id: r.id, allow: list(f.value) }).then(function (x) { say(x.message); return refresh(); }).catch(fail);
      }));
    }));
    c.appendChild(section('Remove', function (d) {
      d.appendChild(el('p', 'help', 'The room\u2019s container is removed; its files stay unless you also tick Delete its files. Deleting files cannot be undone.'));
      var lab = el('label', 'tick'); var cb = el('input'); cb.type = 'checkbox'; lab.appendChild(cb); lab.appendChild(document.createTextNode(' Delete its files')); d.appendChild(lab);
      d.appendChild(btn('Remove the room', 'danger', function () {
        var text = 'Remove the room "' + r.name + '"?\n\nThe room\u2019s container is removed; its files stay unless you also tick Delete its files.' + (cb.checked ? '\n\nYou ticked Delete its files: they will be deleted and cannot be brought back.' : '');
        if (!window.confirm(text)) return;
        return call('remove_room', { id: r.id, wipe: cb.checked }).then(function (x) { say(x.message); return refresh(); }).catch(fail);
      }));
    }));
    return c;
  }

  // The Add form's id help line names removed rooms whose files are kept: adding one of those ids brings its files and program back.
  function removedHelp(ids) {
    var idEl = document.getElementById('a-id'); if (!idEl) return;
    var h = document.getElementById('a-id-removed');
    if (!h) { h = el('p', 'help'); h.id = 'a-id-removed'; idEl.nextElementSibling ? idEl.parentNode.insertBefore(h, idEl.nextElementSibling.nextSibling) : idEl.parentNode.appendChild(h); }
    ids = Array.isArray(ids) ? ids : [];
    h.hidden = !ids.length;
    h.textContent = ids.length ? 'These ids belong to removed rooms whose files are kept; using one brings its files and program back: ' + ids.join(', ') : '';
  }

  function refresh() {
    clearTimeout(timer);
    return call('list_rooms').then(function (res) {
      var rooms = res.rooms || [];
      if (res.shareFolder) shareFolder = res.shareFolder;
      removedHelp(res.removed);
      document.getElementById('none').hidden = rooms.length > 0;
      var busy = rooms.some(function (r) { return r.job && r.job.state === 'working'; });
      // Do not rebuild the cards under someone who is typing or has a section open; try again a little later.
      var editing = box.contains(document.activeElement) && document.activeElement !== box && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
      if (!editing) {
        var open = {}; box.querySelectorAll('details[open]').forEach(function (d) { var a = d.closest('[data-room]'); if (a) open[a.getAttribute('data-room') + '|' + d.firstChild.textContent] = true; });
        box.textContent = '';
        rooms.forEach(function (r) {
          var c = card(r); box.appendChild(c);
          c.querySelectorAll('details').forEach(function (d) { if (open[r.id + '|' + d.firstChild.textContent]) d.open = true; });
        });
      }
      timer = setTimeout(refresh, busy || editing ? 4000 : 15000);
    }).catch(function (e) { fail(e); timer = setTimeout(refresh, 15000); });
  }

  document.getElementById('add').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var f = ev.target;
    call('add_room', { id: f.id.value.trim(), name: f.name.value.trim(), launch: f.launch.value.trim(), width: Number(f.width.value), height: Number(f.height.value), allow: list(f.allow.value) })
      .then(function (x) { say(x.message); f.reset(); return refresh(); }).catch(fail);
  });
  refresh();
})();
