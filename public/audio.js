/*
 * Tiny WebAudio helper + screen effects shared by all stations. No audio files.
 * Browsers only allow sound after a click or keypress, so the first interaction
 * on each station "unlocks" it; until then everything here is silently skipped.
 *
 *   Sound.tone(freq, seconds, delay, wave, volume)
 *   Sound.alarm() / Sound.success() / Sound.error()
 *   Sound.context()   the shared AudioContext (null if the browser has none); the music engine plays through it
 *   Sound.phaser() / torpedo() / warn() / thud() / boom()   combat sounds
 *   Fx.hit(m)   shake + red flash + alarm (a soft chime instead when m.calm: free play)
 *   Fx.shield()   softer shake + blue flash (a hit the shields absorbed)
 */
(function () {
  var ctx = null;

  function unlock() {
    try {
      if (!ctx) {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        ctx = new AC();
      }
      if (ctx.state === 'suspended') ctx.resume();
    } catch (e) {}
  }
  ['pointerdown', 'keydown', 'touchstart'].forEach(function (ev) {
    window.addEventListener(ev, unlock, { passive: true });
  });
  unlock();   // create the context now: a kiosk browser started with the autoplay flag runs it straight away, otherwise it waits (suspended) for the first click

  // Sound effects make the music duck for a moment so a klaxon or a hit always cuts through.
  function duck(depth, secs) { try { if (window.Music && window.Music.duck) window.Music.duck(depth, secs); } catch (e) {} }

  function tone(freq, dur, delay, wave, vol) {
    try {
      if (!ctx || ctx.state !== 'running') return;
      var t0 = ctx.currentTime + (delay || 0);
      var o = ctx.createOscillator(), g = ctx.createGain();
      o.type = wave || 'sine';
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(vol || 0.1, t0 + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g); g.connect(ctx.destination);
      o.start(t0); o.stop(t0 + dur + 0.03);
    } catch (e) {}
  }

  // a tone whose pitch glides from f0 to f1: phasers, torpedo launches, explosions
  function sweep(f0, f1, dur, wave, vol, delay) {
    try {
      if (!ctx || ctx.state !== 'running') return;
      var t0 = ctx.currentTime + (delay || 0);
      var o = ctx.createOscillator(), g = ctx.createGain();
      o.type = wave || 'sawtooth';
      o.frequency.setValueAtTime(f0, t0);
      o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t0 + dur);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(vol || 0.08, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g); g.connect(ctx.destination);
      o.start(t0); o.stop(t0 + dur + 0.03);
    } catch (e) {}
  }

  window.Sound = {
    tone: tone,
    sweep: sweep,
    phaser: function () { sweep(1800, 380, 0.28, 'sawtooth', 0.06); },
    torpedo: function () { sweep(180, 720, 0.45, 'sine', 0.12); tone(90, 0.3, 0, 'sine', 0.1); },
    warn: function () { tone(1040, 0.09, 0, 'square', 0.06); tone(1040, 0.09, 0.16, 'square', 0.06); },
    thud: function () { duck(0.7, 0.3); sweep(140, 45, 0.35, 'sine', 0.2); },
    boom: function () { duck(0.5, 1.1); sweep(260, 40, 0.9, 'sawtooth', 0.12); sweep(90, 30, 1.1, 'sine', 0.18); },
    context: function () { return ctx; },
    alarm: function () {
      duck(0.45, 1.3);
      for (var i = 0; i < 3; i++) {
        tone(880, 0.2, i * 0.45, 'square', 0.07);
        tone(620, 0.2, i * 0.45 + 0.22, 'square', 0.07);
      }
    },
    success: function () {
      tone(660, 0.12, 0, 'sine', 0.1);
      tone(880, 0.12, 0.12, 'sine', 0.1);
      tone(1320, 0.25, 0.24, 'sine', 0.1);
    },
    error: function () { tone(160, 0.3, 0, 'sawtooth', 0.09); }
  };

  window.Fx = {
    hit: function (m) {
      if (m && m.calm) { window.Sound.warn(); return; }   // a practice fault in free play: a chime, no shake and no klaxon
      var shell = document.querySelector('.lcars');
      document.body.classList.remove('hit');
      if (shell) shell.classList.remove('shake');
      void document.body.offsetWidth;            // restart the animations
      document.body.classList.add('hit');
      if (shell) shell.classList.add('shake');
      setTimeout(function () {
        document.body.classList.remove('hit');
        if (shell) shell.classList.remove('shake');
      }, 1000);
      window.Sound.alarm();
    },
    shield: function () {
      var shell = document.querySelector('.lcars');
      document.body.classList.remove('shieldhit');
      if (shell) shell.classList.remove('shake-soft');
      void document.body.offsetWidth;
      document.body.classList.add('shieldhit');
      if (shell) shell.classList.add('shake-soft');
      setTimeout(function () {
        document.body.classList.remove('shieldhit');
        if (shell) shell.classList.remove('shake-soft');
      }, 700);
      window.Sound.thud();
    }
  };
})();
