'use strict';
// The page talks to the module only through POST /api/modules/model-trial/action/<name> (see modules/README.md).
(function () {
  var base = '/api/modules/model-trial/action/';
  var msg = document.getElementById('msg');
  var body = document.querySelector('#trials tbody');

  function call(name, args) {
    return fetch(base + name, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ args: args || {} }) })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok || j.error) throw new Error(j.error || 'The request failed.'); return j.result; }); });
  }
  function cell(tr, text) { var td = document.createElement('td'); td.textContent = text; tr.appendChild(td); return td; }

  function show(file) {
    call('scorecard', { file: file }).then(function (r) {
      document.getElementById('verdict').textContent = r.verdict;
      document.getElementById('summary').textContent = r.summary;
      document.getElementById('card').hidden = false;
    }).catch(function (e) { msg.textContent = e.message; });
  }

  call('list').then(function (r) {
    var rows = (r && r.trials) || [];
    msg.textContent = rows.length ? '' : 'No trials yet.';
    rows.forEach(function (t) {
      var tr = document.createElement('tr');
      cell(tr, t.date ? String(t.date).slice(0, 16).replace('T', ' ') : '');
      cell(tr, t.agent || '');
      cell(tr, (t.models || []).join(', '));
      cell(tr, t.verdict || '');
      var td = document.createElement('td');
      var b = document.createElement('button');
      b.type = 'button'; b.textContent = 'Show';
      b.addEventListener('click', function () { show(t.file); });
      td.appendChild(b); tr.appendChild(td);
      body.appendChild(tr);
    });
  }).catch(function (e) { msg.textContent = e.message; });
})();
