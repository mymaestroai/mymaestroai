'use strict';
// The page talks to the module only through POST /api/modules/app-rooms/action/<name> (see modules/README.md). Text goes in with textContent.
(function () {
  var base = '/api/modules/app-rooms/action/';
  var msg = document.getElementById('msg');
  var body = document.querySelector('#rooms tbody');

  function call(name, args) {
    return fetch(base + name, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ args: args || {} }) })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok || j.error) throw new Error(j.error || 'The request failed.'); return j.result; }); });
  }
  function say(text, bad) { msg.textContent = text; msg.className = bad ? 'bad' : 'muted'; }
  function fail(e) { say(e && e.message ? e.message : 'The request failed.', true); }
  function cell(tr, text) { var td = document.createElement('td'); td.textContent = text; tr.appendChild(td); return td; }
  function list(text) { return String(text || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean); }

  function state(r) {
    var s = r.running ? (r.appRunning ? 'running, program running' : 'running, program stopped') : 'stopped';
    if (r.job && r.job.state === 'working') s += ' (' + r.job.what + ' in progress)';
    else if (r.job && r.job.state === 'failed') s += ' (' + r.job.what + ' failed: ' + r.job.message + ')';
    return s;
  }
  function refresh() {
    return call('list_rooms').then(function (res) {
      body.textContent = '';
      var rooms = res.rooms || [];
      document.getElementById('none').hidden = rooms.length > 0;
      if (res.shareFolder) document.getElementById('share').textContent = res.shareFolder;
      var busy = false;
      rooms.forEach(function (r) {
        var tr = document.createElement('tr');
        cell(tr, r.name); cell(tr, r.id); cell(tr, state(r));
        cell(tr, (r.allow && r.allow.length) ? r.allow.join(', ') : 'none (no network)');
        var td = document.createElement('td');
        var b = document.createElement('button'); b.type = 'button'; b.textContent = 'Remove';
        b.addEventListener('click', function () {
          if (!window.confirm('Remove the room "' + r.name + '"? Its program stops. Its files are kept.')) return;
          call('remove_room', { id: r.id }).then(function (x) { say(x.message); return refresh(); }).catch(fail);
        });
        td.appendChild(b); tr.appendChild(td); body.appendChild(tr);
        if (r.job && r.job.state === 'working') busy = true;
      });
      if (busy) setTimeout(refresh, 4000);
    }).catch(fail);
  }

  document.getElementById('add').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var f = ev.target;
    call('add_room', { id: f.id.value.trim(), name: f.name.value.trim(), launch: f.launch.value.trim(), width: Number(f.width.value), height: Number(f.height.value), allow: list(f.allow.value) })
      .then(function (x) { say(x.message); f.reset(); return refresh(); }).catch(fail);
  });
  document.getElementById('install').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var f = ev.target;
    call('install_app', { id: f.id.value.trim(), file: f.file.value.trim() })
      .then(function (x) { say(x.message); return refresh(); }).catch(fail);
  });
  document.getElementById('allow').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var f = ev.target;
    call('set_allow', { id: f.id.value.trim(), allow: list(f.allow.value) })
      .then(function (x) { say(x.message); return refresh(); }).catch(fail);
  });
  refresh();
})();
