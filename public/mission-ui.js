/*
 * Briefing / pause / victory / defeat screens, shared by every station.
 *
 *   var mui = MissionUI.create('bridge', function (msg) { net.send(msg); });
 *   handlers:  init(m) { mui.init(m); }   state(m) { mui.state(m); }
 *
 * The overlay covers the whole screen whenever the mission is not running. It also adds a
 * Pause/Resume button to the top bar and a P hotkey. Only the bridge gets the launch,
 * difficulty and fly-again controls; anyone can pause and resume.
 */
(function () {
  function fmt(s) {
    s = Math.max(0, Math.round(s));
    return ('0' + Math.floor(s / 60)).slice(-2) + ':' + ('0' + (s % 60)).slice(-2);
  }
  // What a station's clock shows: time left on a timed mission, time spent (no limit) on free play.
  function clockText(ms) {
    return ms.timeLeft === null || ms.timeLeft === undefined ? '+' + fmt(ms.elapsed || 0) : fmt(ms.timeLeft);
  }
  function clockLow(ms, secs) {
    return ms.status === 'active' && typeof ms.timeLeft === 'number' && ms.timeLeft <= secs;
  }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; });
  }
  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  function tones(list, wave, vol) {
    if (!window.Sound) return;
    list.forEach(function (f, i) { window.Sound.tone(f, 0.28, i * 0.17, wave, vol); });
  }

  function create(role, send) {
    var info = null, prevStatus = null, sig = '', lastState = null;
    var isBridge = role === 'bridge';
    if (window.Music) window.Music.attach(role);      // music button + scheduler; it sits left of Pause in the top bar
    var coach = window.Coach ? window.Coach.create(role, send) : null;   // lesson tips, free play only

    var root = document.createElement('div');
    root.className = 'mo';
    root.innerHTML = '<div class="mo-card"></div>';
    document.body.appendChild(root);
    var card = root.firstChild;

    // Pause / Resume button in the top bar, left of the link indicator
    var pauseBtn = document.createElement('button');
    pauseBtn.className = 'pill-btn';
    pauseBtn.textContent = 'Pause';
    pauseBtn.style.display = 'none';
    var top = document.querySelector('.top');
    if (top) top.insertBefore(pauseBtn, top.querySelector('.pill-status'));

    function togglePause() {
      if (!lastState || lastState.mission.status !== 'active') return;
      send({ t: 'pause', paused: !lastState.mission.paused });
    }
    pauseBtn.onclick = function () { togglePause(); pauseBtn.blur(); };   // blur: Space must not re-press it

    function row(k, v, cls) {
      return '<span class="k">' + k + '</span><span class="v' + (cls ? ' ' + cls : '') + '">' + v + '</span>';
    }
    function roster(on) {
      var b = on.indexOf('bridge') >= 0, e = on.indexOf('engineering') >= 0;
      var t = on.indexOf('tactical') >= 0;
      return row('Bridge', b ? 'online' : 'not connected', b ? 'good' : 'warn') +
             row('Engineering', e ? 'online' : 'not connected', e ? 'good' : 'warn') +
             row('Tactical', t ? 'online' : 'optional', t ? 'good' : '');
    }

    function renderBriefing(m) {
      var on = m.stations || [];
      var engOn = on.indexOf('engineering') >= 0;
      var orders = info.stages.map(function (s, i) {
        var sec = s.locate ? 'search' : s.roam ? 'free' : s.kind === 'combat' ? (info.calm ? 'drill' : 'hostile') : (s.kind === 'power' || s.kind === 'drill') ? 'engineering' : s.sectorLabel;
        return '<li><span class="n">' + (i + 1) + '</span><span>' + (s.lesson && !s.roam ? '<b>' + esc(s.lesson) + ':</b> ' : '') + esc(s.title) + '</span><span class="sec">' + esc(sec) + '</span></li>';
      }).join('');

      var cur = m.mission.difficulty, diffs = info.difficulties, dc = diffs[cur];
      var segs = Object.keys(diffs).map(function (k) {
        var on_ = k === cur ? ' on' : '';
        return isBridge
          ? '<button class="seg' + on_ + '" data-diff="' + k + '">' + esc(diffs[k].label) + '</button>'
          : '<span class="seg' + on_ + '">' + esc(diffs[k].label) + '</span>';
      }).join('');

      // mission picker: the captain chooses on the bridge, everybody else sees which one was picked
      var chips = (info.missions || []).map(function (mi) {
        var on_ = mi.id === info.id ? ' on' : '';
        var inner = '<b>' + esc(mi.name) + '</b><span>' + esc(mi.tagline) + '</span><i>' + (mi.untimed ? 'no time limit' : mi.minutes + ' min') + '  \u2022  ' + esc((mi.tags || []).join(', ')) + '</i>';
        return isBridge ? '<button class="chip' + on_ + '" data-mission="' + mi.id + '">' + inner + '</button>' : '<div class="chip' + on_ + '">' + inner + '</div>';
      }).join('');
      var hasFight = info.stages.some(function (s) { return s.kind === 'combat'; });
      var action;
      if (isBridge) {
        action = '<button class="btn" id="moGo">Begin mission</button><span class="mo-hint">or press Enter</span>' +
          (engOn ? '' : '<span class="mo-hint warn">No engineering station connected yet. Open it on the other machine first.</span>');
      } else {
        action = '<span class="mo-hint">Stand by. The captain will give the launch order from the bridge.</span>';
      }
      card.className = 'mo-card';
      card.innerHTML =
        '<div class="mo-kicker">Mission briefing' + (isBridge ? '  \u2022  choose your orders' : '') + '</div>' +
        (chips ? '<div class="chips" style="--cols:' + Math.min(5, (info.missions || []).length || 4) + '">' + chips + '</div>' : '') +
        '<h1 class="mo-title">' + esc(info.name) + '</h1>' +
        '<p class="mo-text">' + esc(info.briefing) + '</p>' +
        '<div class="mo-cols">' +
          '<div><h3>Orders</h3><ol class="mo-list">' + orders + '</ol></div>' +
          '<div><h3>Ship status</h3><div class="readouts">' + roster(on) +
            row('Time limit', info.untimed ? 'none' : fmt(info.seconds), info.untimed ? 'good' : '') +
          '</div>' +
          (info.calm
            ? '<div class="mo-hint" style="margin-top:12px">Free play: nothing can damage the ship, repairs have no deadline, and there is no score to chase. ' + (isBridge ? 'Press N during a lesson to skip it.' : 'The captain can skip any lesson.') + '</div>'
            : '<h3 style="margin-top:12px">Difficulty' + (isBridge ? '' : ' (captain’s choice)') + '</h3>' +
              '<div class="segs">' + segs + '</div>' +
              '<div class="mo-hint" style="margin-top:6px">A hit every ' + dc.interval[0] + '-' + dc.interval[1] + 's, ' + dc.deadline + 's to repair.' + (hasFight ? ' Enemy torpedoes: ' + dc.torpDmg + ' damage, ' + (dc.salvo > 1 ? 'a salvo of ' + dc.salvo : 'one') + ' every ' + dc.torpEvery[0] + '-' + dc.torpEvery[1] + 's.' : '') + '</div>') +
          '</div>' +
        '</div>' +
        '<div class="mo-actions">' + action + '</div>';
    }

    function renderPaused(m) {
      var by = m.mission.pausedBy || '', on = m.stations || [];
      var link = by.indexOf('link:') === 0, who = link ? by.slice(5) : by;
      var text = link
        ? 'Lost contact with the ' + who + ' station. Check that machine is awake and on the network, then resume.'
        : cap(who || 'someone') + ' called a pause. The ship, the clock and any incoming hits are frozen until you resume.';
      var waiting = link && on.indexOf(who) < 0;
      card.className = 'mo-card paused';
      card.innerHTML =
        '<div class="mo-kicker">Mission paused</div>' +
        '<h1 class="mo-title">Standing by</h1>' +
        '<p class="mo-text">' + esc(text) + '</p>' +
        '<div class="mo-cols one"><div><h3>Ship status</h3><div class="readouts">' + roster(on) + '</div></div></div>' +
        '<div class="mo-actions"><button class="btn" id="moGo">Resume</button><span class="mo-hint">or press P</span>' +
          (waiting ? '<span class="mo-hint warn">Waiting for the ' + esc(who) + ' station to reconnect.</span>' : '') +
        '</div>';
    }

    function renderEnd(m) {
      var e = m.mission.end;
      var won = e.result === 'won';
      var title = won ? e.grade : (e.reason === 'hull' ? 'Defiant lost' : 'Out of time');
      var out = info.outro || {};
      var text = won
        ? (out.won || 'Mission accomplished.')
        : (e.reason === 'hull'
          ? (out.hull || 'The hull gave out with systems still offline. Faster repairs would have saved her.')
          : (out.time || 'The window closed. Starfleet has recalled the Defiant.'));
      var action = isBridge
        ? '<button class="btn" id="moGo">Fly again</button><span class="mo-hint">or press Enter</span>'
        : '<span class="mo-hint">Waiting for the captain to reset the mission.</span>';
      card.className = 'mo-card ' + (won ? 'won' : 'lost');
      card.innerHTML =
        '<div class="mo-kicker">' + (won ? (e.calm ? 'Free play' : 'Mission complete') : 'Mission failed') + '</div>' +
        '<h1 class="mo-title">' + esc(title) + '</h1>' +
        '<p class="mo-text">' + esc(text) + '</p>' +
        '<div class="mo-cols one">' +
          '<div><h3>After-action report</h3><div class="readouts">' +
            row('Mission', esc(e.mission || info.name)) +
            (e.calm ? '' : row('Difficulty', esc(cap(e.difficulty || 'normal')))) +
            row('Objectives completed', e.objectives + ' of ' + info.stages.length) +
            row(e.calm ? 'Time aboard' : 'Time elapsed', fmt(e.elapsed)) +
            (e.calm ? '' : row('Hull integrity', e.hull + '%', e.hull < 40 ? 'warn' : '')) +
            (e.calm ? '' : row('Damage hits taken', e.hits)) +
            row(e.calm ? 'Practice repairs completed' : 'Repairs completed', e.repairs) +
            (e.calm && e.scans ? row('Scans completed', e.scans) : '') +
            ((e.kills || e.enemyTorps) ? row(e.calm ? 'Drones destroyed' : 'Hostile ships destroyed', e.kills, e.kills ? 'good' : 'warn') : '') +
            (e.enemyTorps ? row(e.calm ? 'Practice torpedoes dodged / shot down' : 'Enemy torpedoes dodged / shot down', e.dodged + ' / ' + e.shot + ' of ' + e.enemyTorps) : '') +
            (e.calm ? '' : row('System-seconds offline', e.offlineSeconds + 's', e.offlineSeconds > 0 ? 'warn' : 'good')) +
          '</div></div>' +
        '</div>' +
        '<div class="mo-actions">' + action + '</div>';
    }

    function render(m) {
      var ms = m.mission;
      if (ms.status === 'briefing') renderBriefing(m);
      else if (ms.status === 'active') renderPaused(m);   // only reached while paused
      else renderEnd(m);

      var go = card.querySelector('#moGo');
      if (go) {
        go.onclick = function () {
          if (ms.status === 'briefing') send({ t: 'start' });
          else if (ms.status === 'active') send({ t: 'pause', paused: false });
          else send({ t: 'restart' });
        };
      }
      Array.prototype.forEach.call(card.querySelectorAll('[data-mission]'), function (b) {
        b.onclick = function () { send({ t: 'mission', id: b.getAttribute('data-mission') }); };
      });
      Array.prototype.forEach.call(card.querySelectorAll('[data-diff]'), function (b) {
        b.onclick = function () { send({ t: 'difficulty', value: b.getAttribute('data-diff') }); };
      });
    }

    window.addEventListener('keydown', function (e) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      var tag = e.target && e.target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (e.key === 'p' || e.key === 'P') { togglePause(); return; }
      if (e.key === 'Enter' && isBridge && root.classList.contains('show') && tag !== 'BUTTON') {
        var go = card.querySelector('#moGo');
        if (go) go.click();
      }
    });

    return {
      init: function (m) { info = m.mission; sig = ''; if (window.Music) window.Music.init(m.mission); if (coach) coach.init(m.mission); },   // new init (first connect or restart): redraw on the next state
      state: function (m) {
        if (!info) return;
        lastState = m;
        if (coach) coach.state(m);
        var ms = m.mission, status = ms.status;
        if (window.Music) window.Music.state(m);
        var scored = window.Music && window.Music.active();     // the music has its own victory and defeat stingers
        if (!scored && prevStatus === 'active' && status === 'won') tones([523, 659, 784, 1047], 'sine', 0.11);
        else if (!scored && prevStatus === 'active' && status === 'lost') tones([330, 262, 196], 'sawtooth', 0.09);
        prevStatus = status;

        pauseBtn.style.display = status === 'active' ? '' : 'none';
        pauseBtn.textContent = ms.paused ? 'Resume' : 'Pause';

        if (status === 'active' && !ms.paused) {
          root.classList.remove('show');
          sig = '';
          return;
        }
        var key = status + '|' + (status === 'active' ? ms.pausedBy : '') + '|' + (m.stations || []).join(',') +
                  '|' + (status === 'briefing' ? ms.difficulty : '');
        root.classList.add('show');
        if (key !== sig) { sig = key; render(m); }
      }
    };
  }

  window.MissionUI = { create: create, fmt: fmt, clockText: clockText, clockLow: clockLow };
})();
