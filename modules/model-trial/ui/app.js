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

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
  // The real requests and every model's answer side by side. Only this page gets them (the lead agent's tool result has counts only).
  // Text goes in with textContent; the page's CSP allows no inline style, so the look is in style.css.
  // note: the sentence shown when the sealed requests and answers are gone; canDismiss: show the button that removes them.
  function showSamples(list, note, canDismiss, file) {
    var box = document.getElementById('samples');
    box.textContent = '';
    box.hidden = !list.length && !note;
    if (note) box.appendChild(el('p', 'muted', note));
    if (!list.length) return;
    if (canDismiss) {
      var d = el('button', '', 'Dismiss requests and answers'); d.type = 'button';
      d.addEventListener('click', function () {
        call('dismiss', { file: file }).then(function (r) { showSamples([], (r && r.samplesNote) || '', false, file); })
          .catch(function (e) { msg.textContent = e.message; });
      });
      box.appendChild(d);
    }
    box.appendChild(el('h2', '', 'Real requests (you judge)'));
    box.appendChild(el('p', 'muted', 'Your own recent requests, answered by each model with its tools switched off. Nothing here is graded or counted in the verdict.'));
    list.forEach(function (s) {
      var wrap = el('div', 'sample');
      var req = el('div', 'request'); req.appendChild(el('span', 'muted', 'Request ' + s.n)); req.appendChild(el('div', 'text', s.request)); wrap.appendChild(req);
      var row = el('div', 'answers');
      (s.answers || []).forEach(function (a) {
        var c = el('div', 'answer'); c.appendChild(el('b', '', a.model));
        if (a.notRun) c.appendChild(el('div', 'muted', 'not run'));
        else {
          c.appendChild(el('div', 'text', a.answer && a.answer.trim() ? a.answer : '(no answer)'));
          c.appendChild(el('div', 'muted', a.tried + ' | work ' + (a.ms / 1000).toFixed(1) + ' s' + (a.status === 'error' ? ' | ERROR' : '') + (a.detail ? ' | ' + a.detail : '')));
        }
        row.appendChild(c);
      });
      wrap.appendChild(row); box.appendChild(wrap);
    });
  }

  function show(file) {
    call('scorecard', { file: file }).then(function (r) {
      document.getElementById('verdict').textContent = r.verdict;
      document.getElementById('summary').textContent = r.summary;
      showSamples(r.samples || [], r.samplesNote || '', !!r.canDismiss, file);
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
