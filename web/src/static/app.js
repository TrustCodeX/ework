// Small progressive enhancements. Every page works without this file.
(function () {
  'use strict';

  // Lets CSS hide what only the no-JavaScript path needs.
  document.documentElement.classList.add('js');

  // The server runs in UTC and cannot tell where the reader is: this cookie
  // tells it, so the next page shows times in the reader's own zone.
  try {
    var zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (zone && !document.cookie.split('; ').some(function (c) { return c === 'tz=' + zone; })) {
      document.cookie = 'tz=' + zone + '; path=/; max-age=31536000; samesite=lax' + (location.protocol === 'https:' ? '; secure' : '');
    }
  } catch (e) {
    // An old browser keeps the site's zone.
  }

  // Copy buttons: data-copy="text" or data-copy-target="#id".
  document.addEventListener('click', function (event) {
    var button = event.target.closest('[data-copy], [data-copy-target]');
    if (!button) return;
    var text = button.getAttribute('data-copy');
    if (text === null) {
      var target = document.querySelector(button.getAttribute('data-copy-target'));
      text = target ? target.textContent : '';
    }
    navigator.clipboard.writeText(text.trim()).then(function () {
      var label = button.textContent;
      button.textContent = button.getAttribute('data-copied') || 'Copied';
      setTimeout(function () { button.textContent = label; }, 1400);
    });
  });

  // Tabs over code panels: <div data-tabs> with buttons [data-tab=name] and panels [data-panel=name].
  document.querySelectorAll('[data-tabs]').forEach(function (group) {
    group.addEventListener('click', function (event) {
      var tab = event.target.closest('[data-tab]');
      if (!tab) return;
      var name = tab.getAttribute('data-tab');
      group.querySelectorAll('[data-tab]').forEach(function (t) { t.classList.toggle('active', t === tab); });
      group.querySelectorAll('[data-panel]').forEach(function (p) { p.hidden = p.getAttribute('data-panel') !== name; });
    });
  });

  // Forms that ask first: <form data-confirm="Are you sure?">.
  document.addEventListener('submit', function (event) {
    var form = event.target;
    var message = form.getAttribute('data-confirm');
    if (message && !window.confirm(message)) event.preventDefault();
  });

  // A page sends one form. The button pressed turns into a spinner and the rest
  // of the page waits, so a second click cannot accept, answer or send twice.
  // Left alone: what the page script handles itself (it prevents the default,
  // like a confirm the person declined) and forms that open somewhere else.
  var sending = false;
  document.addEventListener('submit', function (event) {
    if (event.defaultPrevented) return;
    var form = event.target;
    var target = form.getAttribute('target');
    if (target && target !== '_self') return;
    if (sending) {
      event.preventDefault();
      return;
    }
    sending = true;
    var button = event.submitter || form.querySelector('button:not([type=button]), input[type=submit]');
    if (!button) return;
    // Only after the browser has collected the fields: a button disabled any
    // earlier would leave its own name and value out of what is sent.
    setTimeout(function () {
      button.disabled = true;
      button.classList.add('is-loading');
      button.setAttribute('aria-busy', 'true');
    }, 0);
  });
  // Back to a page the browser kept (the back button): it works again.
  window.addEventListener('pageshow', function (event) {
    if (!event.persisted) return;
    sending = false;
    document.querySelectorAll('.is-loading').forEach(function (button) {
      button.disabled = false;
      button.classList.remove('is-loading');
      button.removeAttribute('aria-busy');
    });
  });

  // Six-digit code: submit as soon as it is complete.
  var code = document.querySelector('input[data-autosubmit]');
  if (code) {
    code.addEventListener('input', function () {
      var digits = code.value.replace(/\D/g, '');
      if (digits.length === 6) code.form.requestSubmit();
    });
  }

  // A name checked while it is typed: <input data-check-url> and a [data-check-status] line.
  // The server answers { state, message }; only the latest answer is shown.
  var named = document.querySelector('input[data-check-url]');
  var status = document.querySelector('[data-check-status]');
  if (named && status) {
    var timer = null;
    var latest = 0;
    var show = function (state, message) {
      status.textContent = message || '';
      status.className = 'hint' + (state ? ' check-' + state : '');
    };
    var check = function () {
      var value = named.value.trim().toLowerCase();
      var ticket = ++latest;
      if (!value) return show('', '');
      fetch(named.getAttribute('data-check-url') + '?name=' + encodeURIComponent(value), {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
        .then(function (res) { return res.ok ? res.json() : null; })
        .then(function (out) { if (out && ticket === latest) show(out.state, out.message); })
        .catch(function () {});
    };
    named.addEventListener('input', function () {
      clearTimeout(timer);
      latest++;
      show('', '');
      timer = setTimeout(check, 350);
    });
    // A page sent back with an error already says what is wrong; check only a fresh one.
    if (named.value && !status.textContent.trim()) check();
  }

  // Board: a card moves by drag and drop or with its "Move to" menu, both through
  // one request. The server decides: the card moves at once, and goes back if the
  // move is refused. A column whose status the card cannot reach takes no drop.
  var board = document.querySelector('[data-board]');
  if (board) {
    var toastTimer = null;
    var toast = function (message, ok) {
      var box = document.querySelector('.toast');
      if (!box) {
        box = document.createElement('div');
        box.setAttribute('role', 'status');
        box.setAttribute('aria-live', 'polite');
        document.body.appendChild(box);
      }
      box.className = 'flash toast ' + (ok ? 'ok' : 'error');
      box.textContent = message;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(function () { box.remove(); }, ok ? 3500 : 6000);
    };
    var recount = function () {
      board.querySelectorAll('.board-column').forEach(function (column) {
        var count = column.querySelector('[data-count]');
        if (count) count.textContent = column.querySelectorAll('.board-card').length;
      });
      board.querySelectorAll('.board-group').forEach(function (group) {
        var count = group.querySelector('[data-group-count]');
        if (count) count.textContent = group.querySelectorAll('.board-card').length;
      });
    };
    var targetsOf = function (card) { return (card.getAttribute('data-targets') || '').split(' '); };
    var allowed = function (card, column) { return targetsOf(card).indexOf(column.getAttribute('data-status')) !== -1; };
    // Keeps the card's menu in step with where it is and where it can go.
    var sync = function (card, column) {
      var select = card.querySelector('select[name=column]');
      if (!select) return;
      var targets = targetsOf(card);
      Array.prototype.forEach.call(select.options, function (option) {
        option.disabled = targets.indexOf(option.getAttribute('data-status')) === -1;
      });
      select.value = column.getAttribute('data-column');
    };
    var move = function (card, column) {
      var list = column.querySelector('.board-cards');
      var from = card.parentElement;
      var fromColumn = card.closest('.board-column');
      var next = card.nextElementSibling;
      if (!list || list === from) return;
      list.insertBefore(card, list.firstElementChild);
      card.classList.add('moving');
      recount();
      fetch('/board/move', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ task: card.getAttribute('data-task'), column: column.getAttribute('data-column') }).toString(),
      })
        .then(function (res) { return res.json().catch(function () { return { ok: false }; }); })
        .then(function (out) {
          if (!out.ok) throw new Error(out.message || '');
          card.classList.remove('moving');
          card.setAttribute('data-status', out.status);
          card.setAttribute('data-targets', out.targets.join(' '));
          sync(card, column);
          toast(out.message, true);
        })
        .catch(function (error) {
          card.classList.remove('moving');
          from.insertBefore(card, next && next.parentElement === from ? next : null);
          recount();
          sync(card, fromColumn);
          toast(error.message || board.getAttribute('data-error'), false);
        });
    };

    var dragging = null;
    var columnAt = function (event) { return event.target.closest ? event.target.closest('.board-column') : null; };
    board.addEventListener('dragstart', function (event) {
      var card = event.target.closest ? event.target.closest('.board-card') : null;
      if (!card) return;
      dragging = card;
      card.classList.add('dragging');
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', card.getAttribute('data-task'));
      board.querySelectorAll('.board-column').forEach(function (column) {
        column.classList.toggle('drop-no', !allowed(card, column));
      });
    });
    board.addEventListener('dragend', function () {
      if (dragging) dragging.classList.remove('dragging');
      dragging = null;
      board.querySelectorAll('.drop-ok, .drop-no').forEach(function (el) { el.classList.remove('drop-ok', 'drop-no'); });
    });
    board.addEventListener('dragover', function (event) {
      var column = columnAt(event);
      if (!dragging || !column || !allowed(dragging, column)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      board.querySelectorAll('.drop-ok').forEach(function (el) { if (el !== column) el.classList.remove('drop-ok'); });
      column.classList.add('drop-ok');
    });
    board.addEventListener('drop', function (event) {
      var column = columnAt(event);
      if (!dragging || !column || !allowed(dragging, column)) return;
      event.preventDefault();
      move(dragging, column);
    });
    board.addEventListener('change', function (event) {
      var select = event.target;
      if (!select.matches || !select.matches('select[name=column]')) return;
      var card = select.closest('.board-card');
      var column = board.querySelector('.board-column[data-column="' + select.value + '"]');
      if (card && column) move(card, column);
    });
  }

  // Notifications: one stream per page keeps the bell, a toast and the open page
  // current. Without EventSource or JavaScript the bell still links to the page,
  // and its count is right on every load.
  var bell = document.querySelector('[data-bell]');
  if (bell && window.EventSource) {
    var counter = bell.querySelector('[data-bell-count]');
    var main = document.querySelector('main[data-live-text]');
    var live = main ? main.getAttribute('data-live') : null;
    var list = document.querySelector('[data-notifications]');
    var setCount = function (n) {
      if (!counter) return;
      counter.textContent = n > 99 ? '99+' : String(n);
      counter.hidden = !n;
    };
    // The menu counters ("To do", "Contact requests"), as the server counts them.
    var setMenu = function (menu) {
      if (!menu) return;
      Object.keys(menu).forEach(function (key) {
        var el = document.querySelector('[data-count="' + key + '"]');
        if (!el) return;
        el.textContent = String(menu[key].count);
        el.hidden = !menu[key].count;
        el.classList.toggle('hot', !!menu[key].hot);
      });
    };
    var setState = function (data) {
      setCount(data.unread || 0);
      setMenu(data.menu);
    };
    var noticeTimer = null;
    var notice = function (text, url) {
      document.querySelectorAll('.notification-toast').forEach(function (el) { el.remove(); });
      var box = document.createElement('a');
      box.className = 'flash toast ok notification-toast';
      box.href = url;
      box.setAttribute('role', 'status');
      box.textContent = text;
      document.body.appendChild(box);
      clearTimeout(noticeTimer);
      noticeTimer = setTimeout(function () { box.remove(); }, 6000);
    };
    // A list or a task on screen that the news made stale gets one quiet bar,
    // never a reload in the middle of what the person is typing.
    var stale = function () {
      if (!main || document.querySelector('[data-live-banner]')) return;
      var bar = document.createElement('div');
      bar.className = 'live-banner';
      bar.setAttribute('data-live-banner', '');
      bar.setAttribute('role', 'status');
      var text = document.createElement('span');
      text.textContent = main.getAttribute('data-live-text');
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'button small';
      button.textContent = main.getAttribute('data-live-action');
      button.addEventListener('click', function () { window.location.reload(); });
      bar.appendChild(text);
      bar.appendChild(button);
      var content = main.querySelector('.content') || main;
      content.insertBefore(bar, content.firstChild);
    };
    var source = new EventSource(bell.getAttribute('data-stream'));
    // hello: on every (re)connection; counts: the state changed with no news,
    // such as a task read on another device.
    ['hello', 'counts'].forEach(function (name) {
      source.addEventListener(name, function (event) {
        try { setState(JSON.parse(event.data)); } catch (e) { /* keep what the page shows */ }
      });
    });
    source.addEventListener('notification', function (event) {
      var n;
      try { n = JSON.parse(event.data); } catch (e) { return; }
      setState(n);
      if (list) {
        var empty = document.querySelector('[data-notifications-empty]');
        if (empty) empty.remove();
        var li = document.createElement('li');
        li.className = 'notification unread';
        var a = document.createElement('a');
        a.href = n.url;
        var line = function (className, text) {
          var span = document.createElement('span');
          span.className = className;
          span.textContent = text;
          a.appendChild(span);
        };
        line('notification-text', n.text);
        if (n.body) line('notification-body', n.body);
        line('notification-when', n.when);
        li.appendChild(a);
        list.insertBefore(li, list.firstChild);
        return;
      }
      notice(n.text, n.url);
      if (live && (live === n.task || (n.lists || []).indexOf(live) >= 0)) stale();
    });
  }
})();
