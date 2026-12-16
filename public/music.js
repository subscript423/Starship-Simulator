/*
 * Adaptive music, made entirely in the browser with WebAudio. No audio files.
 *
 * Every station runs its own copy and works out the mood from the same ship state, so all the machines
 * stay in step without any extra network traffic. The score follows the situation:
 *
 *   briefing   calm pads and a few drifting notes
 *   explore    the same bed, a little brighter; it tightens up as the clock runs down or the ship takes damage
 *   search     hollow, modal pads for a hunt (Ghost Signal); a sonar ping speeds up and climbs as the signal gets hot
 *   tense      slow heartbeat, minor chords: something is broken, or a wave of enemies has not arrived yet
 *   combat     128 bpm drive, bass and a pulsing arpeggio; hull damage and extra enemies push the intensity up
 *   victory / defeat   a short fanfare or a slow fall, then a bed that fits
 *
 * Short stingers mark contact, kills, finished objectives, victory and defeat. The Stormfront mission adds wind
 * and distant thunder. Sound effects duck the music for a moment so klaxons and hits always cut through.
 *
 * Controls: the Music button in the top bar (or the M key) cycles Off / Low / Med / High. The choice is remembered
 * per station in localStorage.
 *
 * Structure
 *   Engine(ctx, dest, opts)   the synth and sequencer. Every parameter change takes an explicit time, so the very
 *                             same engine can be driven by an OfflineAudioContext (that is how it is tested).
 *   moodFor(m, info)          pure: server state -> { mood, level, ... }
 *   Music.attach(role) / init(missionInfo) / state(m)   the hooks MissionUI calls on every station
 */
(function () {
  'use strict';

  // ------------------------------------------------------------------ small helpers
  function hz(n) { return 440 * Math.pow(2, (n - 69) / 12); }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function rng(seed) {                       // mulberry32: a small seeded generator so renders are repeatable
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ------------------------------------------------------------------ the harmony (everything sits around D)
  //   r  bass root (MIDI)    p  four pad voices    a  notes the arpeggio / bells may use
  var PROG = {
    calm: { bars: 4, glide: 0.55, chords: [
      { r: 38, p: [50, 57, 64, 66], a: [74, 78, 81, 76, 69, 86] },   // Dadd9
      { r: 43, p: [55, 62, 66, 71], a: [74, 79, 81, 83, 78, 86] },   // Gmaj7
      { r: 47, p: [59, 62, 69, 73], a: [73, 74, 78, 81, 85, 86] },   // Bm9
      { r: 45, p: [57, 62, 64, 71], a: [74, 76, 81, 83, 78, 88] }    // Asus
    ] },
    search: { bars: 4, glide: 0.75, chords: [
      { r: 38, p: [50, 57, 64, 69], a: [74, 76, 81, 86, 69, 88] },   // Dsus2
      { r: 36, p: [60, 62, 66, 70], a: [72, 74, 78, 82, 86, 84] },   // C D F# Bb, whole-tone
      { r: 39, p: [58, 62, 67, 70], a: [70, 74, 79, 82, 86, 91] },   // Ebmaj7
      { r: 38, p: [50, 55, 57, 64], a: [74, 79, 81, 76, 69, 88] }    // Dsus4
    ] },
    tense: { bars: 2, glide: 0.3, chords: [
      { r: 38, p: [53, 57, 60, 64], a: [74, 77, 81, 76, 84, 72] },   // Dm9
      { r: 46, p: [57, 62, 65, 70], a: [74, 77, 81, 86, 82, 70] },   // Bbmaj7
      { r: 43, p: [55, 58, 62, 67], a: [74, 79, 82, 86, 70, 77] },   // Gm
      { r: 45, p: [55, 58, 61, 64], a: [73, 76, 79, 82, 85, 70] }    // A7b9
    ] },
    combat: { bars: 2, glide: 0.05, chords: [
      { r: 38, p: [53, 57, 62, 65], a: [74, 77, 81, 86] },           // Dm
      { r: 46, p: [53, 58, 62, 65], a: [74, 77, 82, 86] },           // Bb
      { r: 48, p: [55, 60, 64, 67], a: [72, 76, 79, 84] },           // C
      { r: 45, p: [52, 57, 61, 64], a: [73, 76, 81, 85] }            // A
    ] },
    victory: { bars: 4, glide: 0.25, chords: [
      { r: 38, p: [54, 57, 62, 66], a: [69, 74, 78, 81, 86, 90] },   // D
      { r: 47, p: [54, 59, 62, 66], a: [71, 74, 78, 83, 86, 90] },   // Bm
      { r: 43, p: [55, 59, 62, 67], a: [71, 74, 79, 83, 86, 91] },   // G
      { r: 45, p: [57, 61, 64, 69], a: [69, 73, 76, 81, 85, 88] }    // A
    ] }
  };
  PROG.defeat = { bars: 4, glide: 0.85, chords: PROG.tense.chords };

  // ------------------------------------------------------------------ mood -> how the music is built
  // fields: prog, bpm, pad/sub (levels), bass ('' | soft | throb | drive), arp ('' | drift | lone | ost | rise),
  //         arpP (chance per step), drums (0 none, 1 heartbeat, 2 combat, 3 combat + fills), cut (pad filter Hz)
  function plan(t) {
    var L = clamp(t.level == null ? 0.3 : t.level, 0, 1), sig = typeof t.sig === 'number' ? clamp(t.sig, 0, 1) : 0, p;
    switch (t.mood) {
      case 'combat':
        p = { prog: 'combat', bpm: Math.round(128 + 10 * L), pad: 0.55, sub: 0.8, bass: 'drive', bassV: 0.8,
              arp: 'ost', arpV: 0.55 + 0.3 * L, arpP: 1, drums: L > 0.8 ? 3 : 2, cut: 2200 + 2600 * L };
        break;
      case 'tense':
        p = { prog: 'tense', bpm: Math.round(90 + 8 * L), pad: 0.75, sub: 0.75, bass: 'throb', bassV: 0.6,
              arp: 'lone', arpV: 0.45, arpP: 0.5, drums: 1, cut: 1000 + 1500 * L };
        break;
      case 'search':
        p = { prog: 'search', bpm: Math.round(60 + 8 * L), pad: 0.85, sub: 0.55, bass: '', bassV: 0,
              arp: 'drift', arpV: 0.4, arpP: 0.12 + 0.08 * L, drums: 0, cut: 800 + 1700 * sig };
        break;
      case 'explore':
        p = { prog: 'calm', bpm: Math.round(74 + 10 * L), pad: 0.85, sub: 0.5, bass: L > 0.4 ? 'soft' : '', bassV: 0.55,
              arp: 'drift', arpV: 0.5 + 0.3 * L, arpP: 0.2 + 0.3 * L, drums: 0, cut: 1600 + 1800 * L };
        break;
      case 'victory':
        p = { prog: 'victory', bpm: 96, pad: 0.9, sub: 0.55, bass: 'soft', bassV: 0.5,
              arp: 'rise', arpV: 0.7, arpP: 1, drums: 0, cut: 3600 };
        break;
      case 'defeat':
        p = { prog: 'defeat', bpm: 56, pad: 0.85, sub: 0.9, bass: '', bassV: 0,
              arp: 'lone', arpV: 0.3, arpP: 0.3, drums: 0, cut: 650 };
        break;
      default:                                   // briefing
        p = { prog: 'calm', bpm: 64, pad: 0.9, sub: 0.4, bass: '', bassV: 0,
              arp: 'drift', arpV: 0.5, arpP: 0.22, drums: 0, cut: 1500 };
    }
    p.loud = { combat: 1.15 + 0.45 * L, tense: 0.85 + 0.25 * L, victory: 1.0, defeat: 0.8, search: 0.75 + 0.1 * L, explore: 0.75 + 0.3 * L }[t.mood] || 0.7;
    p.mood = t.mood || 'briefing';
    p.level = L;
    p.style = t.style || '';
    p.paused = !!t.paused;
    p.ping = !!t.ping && !p.paused;
    p.wind = t.style === 'storm' ? (p.mood === 'victory' ? 0.1 : p.mood === 'defeat' ? 0.15 : 0.3 + 0.5 * L) : 0;
    if (p.paused) p.cut = 380;
    return p;
  }

  // ------------------------------------------------------------------ the engine
  function Engine(ctx, dest, opts) {
    opts = opts || {};
    var rand = rng(opts.seed || 20260);
    var sr = ctx.sampleRate;
    var t0 = opts.start != null ? opts.start : ctx.currentTime;
    var dead = false;

    // output chain: bus -> duck -> master -> compressor -> destination, with a reverb and a delay on the side
    var comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -12; comp.knee.value = 10; comp.ratio.value = 4; comp.attack.value = 0.01; comp.release.value = 0.28;
    var master = ctx.createGain(); master.gain.value = 0;
    var duckN = ctx.createGain();
    var bus = ctx.createGain(), moodG = ctx.createGain();          // moodG: overall loudness follows mood and intensity
    moodG.gain.value = 0.8;
    bus.connect(moodG); moodG.connect(duckN); duckN.connect(master); master.connect(comp); comp.connect(dest);

    var rvSend = ctx.createGain(), conv = ctx.createConvolver(), rvRet = ctx.createGain();
    conv.buffer = makeIR(2.4);
    rvRet.gain.value = 0.55;
    rvSend.connect(conv); conv.connect(rvRet); rvRet.connect(moodG);

    var dlSend = ctx.createGain(), dl = ctx.createDelay(2), fb = ctx.createGain(), dlLp = ctx.createBiquadFilter(), dlRet = ctx.createGain();
    dl.delayTime.value = 0.4; fb.gain.value = 0.38; dlLp.type = 'lowpass'; dlLp.frequency.value = 2400; dlRet.gain.value = 0.5;
    dlSend.connect(dl); dl.connect(dlLp); dlLp.connect(fb); fb.connect(dl); dlLp.connect(dlRet); dlRet.connect(moodG);

    var noise = ctx.createBuffer(1, sr * 2, sr);
    (function () { var d = noise.getChannelData(0); for (var i = 0; i < d.length; i++) d[i] = rand() * 2 - 1; })();

    function makeIR(secs) {
      var len = Math.floor(sr * secs), buf = ctx.createBuffer(2, len, sr);
      for (var c = 0; c < 2; c++) {
        var d = buf.getChannelData(c), lp = 0;
        for (var i = 0; i < len; i++) {
          var x = (rand() * 2 - 1) * Math.pow(1 - i / len, 2.6);
          lp += (x - lp) * 0.35;                // one-pole low-pass: a dark, soft tail
          d[i] = lp;
        }
      }
      return buf;
    }

    // the pad: four voices, each a detuned saw + triangle pair, through a slowly breathing low-pass
    var padFilter = ctx.createBiquadFilter(); padFilter.type = 'lowpass'; padFilter.Q.value = 0.8; padFilter.frequency.value = 1200;
    var padGain = ctx.createGain(); padGain.gain.value = 0;
    var padRv = ctx.createGain(); padRv.gain.value = 0.35;
    padFilter.connect(padGain); padGain.connect(bus); padGain.connect(padRv); padRv.connect(rvSend);
    var lfo = ctx.createOscillator(), lfoG = ctx.createGain();
    lfo.frequency.value = 0.09; lfoG.gain.value = 450; lfo.connect(lfoG); lfoG.connect(padFilter.frequency); lfo.start(t0);
    var voices = [], forever = [lfo];
    for (var vi = 0; vi < 4; vi++) {
      var vg = ctx.createGain(); vg.gain.value = 0.13; vg.connect(padFilter);
      var pair = [['sawtooth', 7, 0.5], ['triangle', -7, 1]].map(function (d) {
        var o = ctx.createOscillator(), g = ctx.createGain();
        o.type = d[0]; o.detune.value = d[1]; o.frequency.value = hz(60); g.gain.value = d[2];
        o.connect(g); g.connect(vg); o.start(t0); forever.push(o);
        return o;
      });
      voices.push(pair);
    }
    var subOsc = ctx.createOscillator(), subGain = ctx.createGain();
    subOsc.type = 'sine'; subOsc.frequency.value = hz(38); subGain.gain.value = 0;
    subOsc.connect(subGain); subGain.connect(bus); subOsc.start(t0); forever.push(subOsc);

    // wind for the Stormfront mission: built the first time it is wanted
    var wind = null;
    function ensureWind(at) {
      if (wind) return wind;
      var src = ctx.createBufferSource(); src.buffer = noise; src.loop = true;
      var bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 600; bp.Q.value = 0.7;
      var gust = ctx.createGain(), level = ctx.createGain();
      gust.gain.value = 1; level.gain.value = 0;
      var l1 = ctx.createOscillator(), g1 = ctx.createGain(), l2 = ctx.createOscillator(), g2 = ctx.createGain();
      l1.frequency.value = 0.05; g1.gain.value = 300; l1.connect(g1); g1.connect(bp.frequency);
      l2.frequency.value = 0.13; g2.gain.value = 0.35; l2.connect(g2); g2.connect(gust.gain);
      src.connect(bp); bp.connect(gust); gust.connect(level); level.connect(bus);
      var s = Math.max(at, t0);
      src.start(s); l1.start(s); l2.start(s);
      forever.push(src, l1, l2);
      wind = { level: level };
      return wind;
    }

    // ---- one-shot voices
    function env(g, t, a, peak, d) {
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(Math.max(peak, 0.0002), t + a);
      g.gain.exponentialRampToValueAtTime(0.0001, t + a + d);
    }
    function out(node, rv, dly) {
      node.connect(bus);
      if (rv) { var a = ctx.createGain(); a.gain.value = rv; node.connect(a); a.connect(rvSend); }
      if (dly) { var b = ctx.createGain(); b.gain.value = dly; node.connect(b); b.connect(dlSend); }
    }
    function noiseSrc(t, dur) {
      var s = ctx.createBufferSource(); s.buffer = noise;
      s.start(t, rand() * 1.5); s.stop(t + dur + 0.05);
      return s;
    }
    function pluck(t, midi, vel, o) {
      o = o || {};
      var f = hz(midi), dur = o.dur || 0.7;
      var osc = ctx.createOscillator(), lp = ctx.createBiquadFilter(), g = ctx.createGain();
      osc.type = o.wave || 'triangle'; osc.frequency.value = f;
      lp.type = 'lowpass'; lp.Q.value = 1;
      lp.frequency.setValueAtTime(Math.min(8000, f * (o.bright || 6)), t);
      lp.frequency.exponentialRampToValueAtTime(Math.max(300, f * 1.4), t + dur);
      env(g, t, 0.004, vel, dur);
      osc.connect(lp); lp.connect(g); out(g, o.rv, o.dl);
      osc.start(t); osc.stop(t + dur + 0.1);
    }
    function bell(t, midi, vel, dur, rv) {
      var f = hz(midi);
      [[1, 1], [2.76, 0.28], [5.4, 0.09]].forEach(function (pt) {
        var o = ctx.createOscillator(), g = ctx.createGain();
        o.type = 'sine'; o.frequency.value = f * pt[0];
        env(g, t, 0.004, vel * pt[1], dur / pt[0] + 0.15);
        o.connect(g); out(g, rv == null ? 0.6 : rv, 0.25);
        o.start(t); o.stop(t + dur + 0.3);
      });
    }
    function bassNote(t, midi, dur, vel, bright) {
      var f = hz(midi);
      var o1 = ctx.createOscillator(), o2 = ctx.createOscillator(), lp = ctx.createBiquadFilter(), g = ctx.createGain();
      o1.type = 'sawtooth'; o2.type = 'triangle'; o1.frequency.value = f; o2.frequency.value = f;
      lp.type = 'lowpass'; lp.Q.value = 2.5;
      lp.frequency.setValueAtTime(bright, t); lp.frequency.exponentialRampToValueAtTime(Math.max(120, bright * 0.35), t + dur);
      env(g, t, 0.008, vel * 0.28, dur);
      o1.connect(lp); o2.connect(lp); lp.connect(g); out(g, 0.05, 0);
      o1.start(t); o2.start(t); o1.stop(t + dur + 0.1); o2.stop(t + dur + 0.1);
    }
    function kick(t, vel, pitch) {
      var o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine';
      o.frequency.setValueAtTime(150 * (pitch || 1), t); o.frequency.exponentialRampToValueAtTime(44 * (pitch || 1), t + 0.13);
      env(g, t, 0.003, vel * 0.55, 0.24);
      o.connect(g); out(g, 0.04, 0);
      o.start(t); o.stop(t + 0.3);
    }
    function tom(t, vel, f0, f1, d) {
      var o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine'; o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(f1, t + 0.2);
      env(g, t, 0.004, vel * 0.5, d || 0.5);
      o.connect(g); out(g, 0.35, 0);
      o.start(t); o.stop(t + (d || 0.5) + 0.1);
    }
    function snare(t, vel) {
      var s = noiseSrc(t, 0.16), bp = ctx.createBiquadFilter(), g = ctx.createGain();
      bp.type = 'bandpass'; bp.frequency.value = 1900; bp.Q.value = 0.7;
      env(g, t, 0.002, vel * 0.4, 0.14);
      s.connect(bp); bp.connect(g); out(g, 0.12, 0);
      var o = ctx.createOscillator(), g2 = ctx.createGain();
      o.type = 'triangle'; o.frequency.setValueAtTime(200, t); o.frequency.exponentialRampToValueAtTime(150, t + 0.08);
      env(g2, t, 0.002, vel * 0.22, 0.09);
      o.connect(g2); out(g2, 0.05, 0);
      o.start(t); o.stop(t + 0.15);
    }
    function hat(t, vel, open) {
      var d = open ? 0.14 : 0.04, s = noiseSrc(t, d), hp = ctx.createBiquadFilter(), g = ctx.createGain();
      hp.type = 'highpass'; hp.frequency.value = 7200;
      env(g, t, 0.001, vel * 0.3, d);
      s.connect(hp); hp.connect(g); out(g, 0.06, 0);
    }
    function stab(t, notes, vel, a, d, cut) {         // a short held chord (brass-ish), for stingers
      var lp = ctx.createBiquadFilter(), g = ctx.createGain();
      lp.type = 'lowpass'; lp.Q.value = 1;
      lp.frequency.setValueAtTime(cut * 0.4, t); lp.frequency.linearRampToValueAtTime(cut, t + a + 0.05);
      lp.frequency.exponentialRampToValueAtTime(cut * 0.35, t + a + d);
      env(g, t, a, vel, d);
      lp.connect(g); out(g, 0.5, 0.15);
      notes.forEach(function (n) {
        [-6, 6].forEach(function (dt) {
          var o = ctx.createOscillator();
          o.type = 'sawtooth'; o.frequency.value = hz(n); o.detune.value = dt; o.connect(lp);
          o.start(t); o.stop(t + a + d + 0.1);
        });
      });
    }
    function thunder(t) {
      var s = noiseSrc(t, 3.6), lp = ctx.createBiquadFilter(), g = ctx.createGain();
      lp.type = 'lowpass'; lp.frequency.setValueAtTime(220, t); lp.frequency.exponentialRampToValueAtTime(70, t + 3);
      env(g, t, 0.5, 0.45, 3);
      s.connect(lp); lp.connect(g); out(g, 0.3, 0);
    }
    function ping(t, sig, dir) {                       // sonar: warmer = higher and faster
      var target = 71 + clamp(sig, 0, 1) * 19, best = 71, bd = 99;
      for (var n = 70; n <= 92; n++) {                 // snap to D major pentatonic (D E F# A B) so it sits inside the music
        var pc = n % 12;
        if ([2, 4, 6, 9, 11].indexOf(pc) < 0) continue;
        if (Math.abs(n - target) < bd) { bd = Math.abs(n - target); best = n; }
      }
      blip(t, best, 0.45);
      if (dir) blip(t + 0.11, best + 7 > 94 ? best : best + 7, 0.33);   // a double blip once the bearing is known
    }
    function blip(t, midi, vel) {
      var f = hz(midi), o = ctx.createOscillator(), o2 = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine'; o.frequency.setValueAtTime(f * 1.02, t); o.frequency.exponentialRampToValueAtTime(f, t + 0.05);
      o2.type = 'sine'; o2.frequency.value = f * 2;
      var g2 = ctx.createGain(); g2.gain.value = 0.25;
      env(g, t, 0.004, vel, 0.6);
      o.connect(g); o2.connect(g2); g2.connect(g); out(g, 0.7, 0.35);
      o.start(t); o2.start(t); o.stop(t + 0.7); o2.stop(t + 0.7);
    }

    // ---- sequencer
    var P = null, T = null;                 // the plan in force and the raw target it came from
    var step = 0, bar = -1, progKey = '', chordIdx = -1, barBpm = 70, chord = null, chordsSet = 0, restart = false;
    var nextT = t0 + 0.05, pingNext = t0, lastArp = -1;
    var OST = [0, 2, 1, 2, 0, 2, 1, 3, 0, 2, 1, 2, 3, 2, 1, 2];

    function setChord(t, c, glide) {
      var snap = chordsSet === 0;
      chordsSet++;
      for (var i = 0; i < 4; i++) {
        var f = hz(c.p[i]);
        voices[i].forEach(function (o) {
          if (snap) o.frequency.setValueAtTime(f, t); else o.frequency.setTargetAtTime(f, t, glide / 3);
        });
      }
      if (snap) subOsc.frequency.setValueAtTime(hz(c.r), t); else subOsc.frequency.setTargetAtTime(hz(c.r), t, glide / 3);
    }

    function stepAt(t) {
      var pl = P;
      if (!pl) return;
      if (restart) { restart = false; step = 0; }
      var s = step;
      if (s === 0) {                                              // a new bar
        if (pl.prog !== progKey) { progKey = pl.prog; bar = 0; } else bar++;
        barBpm = pl.bpm;
        var pr0 = PROG[progKey], ci = Math.floor(bar / pr0.bars) % pr0.chords.length;
        if (ci !== chordIdx || bar === 0) { chordIdx = ci; chord = pr0.chords[ci]; setChord(t, chord, pr0.glide); }
        dl.delayTime.setTargetAtTime(60 / barBpm * 0.75, t, 0.1);
        if (pl.style === 'storm' && bar % 2 === 0 && rand() < 0.1) thunder(t + rand() * 1.5);
      }
      step = (s + 1) % 16;
      if (pl.paused || !chord) return;

      var pr = PROG[progKey], sd = 60 / barBpm / 4;
      var loop = pr.bars * pr.chords.length, lastBar = (bar % loop) === loop - 1;

      // drums
      if (pl.drums === 1) {                                       // heartbeat: lub-dub, twice a bar
        if (s === 0 || s === 8) kick(t, 0.5, 0.9);
        if (s === 2 || s === 10) kick(t, 0.3, 1.1);
      } else if (pl.drums >= 2) {
        if (s % 4 === 0) kick(t, s === 0 ? 0.95 : 0.8);
        if (pl.drums >= 3 && (s === 10 || s === 14)) kick(t, 0.5);
        if (s === 4 || s === 12) snare(t, pl.drums >= 3 ? 0.65 : 0.55);
        if (pl.drums >= 3 && lastBar && s >= 12) snare(t, 0.3 + 0.07 * (s - 12));
        if (pl.drums >= 3 && lastBar && s === 15) tom(t, 0.5, 190, 110, 0.4);
        if (s % 2 === 0) hat(t, s % 4 === 2 ? 0.24 : 0.13, pl.drums >= 3 && s === 14);
        else if (pl.drums >= 3) hat(t, 0.08, false);
      }

      // bass
      if (pl.bass === 'soft') {
        if (s === 0 || s === 8) bassNote(t, chord.r + 12, sd * 7, pl.bassV * (s === 0 ? 0.8 : 0.55), 520);
      } else if (pl.bass === 'throb') {
        if (s === 0 || s === 8) bassNote(t, chord.r + 12, sd * 5, pl.bassV, 420);
        if (s === 2 || s === 10) bassNote(t, chord.r + 12, sd * 3, pl.bassV * 0.6, 380);
      } else if (pl.bass === 'drive' && s % 2 === 0) {
        var off = [0, 0, 12, 0, 0, 7, 12, 0][s / 2];
        bassNote(t, chord.r + 12 + off, sd * 1.7, pl.bassV * (s === 0 ? 1 : 0.8), 950);
      }

      // arpeggio / melody
      var a = chord.a, v = pl.arpV;
      if (pl.arp === 'drift') {
        if (s % 2 === 0 && rand() < pl.arpP) {
          var k = Math.floor(rand() * a.length); if (k === lastArp) k = (k + 1) % a.length; lastArp = k;
          pluck(t, a[k], v * 0.2, { wave: 'triangle', dur: 0.9 + rand() * 0.7, bright: 5, rv: 0.7, dl: 0.5 });
        }
      } else if (pl.arp === 'lone') {
        if ((s === 0 && rand() < pl.arpP) || (s === 8 && rand() < pl.arpP * 0.6)) {
          var k2 = 2 + Math.floor(rand() * (a.length - 2));
          pluck(t, a[k2], v * 0.2, { wave: 'sine', dur: 1.5, bright: 3, rv: 0.9, dl: 0.6 });
        }
      } else if (pl.arp === 'ost') {
        if (s % 2 === 0 || pl.level > 0.7) {
          pluck(t, a[OST[s]], v * (s % 4 === 0 ? 0.2 : 0.14), { wave: 'sawtooth', dur: 0.15, bright: 3.5, rv: 0.15, dl: 0.25 });
        }
      } else if (pl.arp === 'rise') {
        if (s % 2 === 0) pluck(t, a[[0, 1, 2, 3, 4, 3, 2, 1][s / 2]], v * 0.22, { wave: 'triangle', dur: 0.55, bright: 5, rv: 0.5, dl: 0.4 });
      }
    }

    // ---- public
    function setTarget(tgt, at) {
      if (dead) return;
      at = at == null ? ctx.currentTime : at;
      var prev = P, np = plan(tgt), vol = np.paused ? 0.4 : 1;
      P = np; T = tgt;
      padGain.gain.setTargetAtTime(np.pad * vol, at, 0.9);
      subGain.gain.setTargetAtTime(np.sub * vol * 0.2, at, 0.9);
      padFilter.frequency.setTargetAtTime(np.cut, at, 0.8);
      moodG.gain.setTargetAtTime(np.loud, at, 1.2);
      if (np.wind > 0 || wind) ensureWind(at).level.gain.setTargetAtTime(np.wind * vol * 0.4, at, 1.6);
      var urgent = np.mood === 'combat' || np.mood === 'victory' || np.mood === 'defeat';
      if (urgent && (!prev || prev.mood !== np.mood)) restart = true;       // the new section starts on the next step, not at the end of the bar
      if (np.ping && !(prev && prev.ping)) pingNext = Math.max(pingNext, at + 0.3);
    }
    function setVolume(v, at) {
      if (dead) return;
      master.gain.setTargetAtTime(v, at == null ? ctx.currentTime : at, 0.35);
    }
    function duck(at, depth, hold) {
      if (dead) return;
      at = at == null ? ctx.currentTime : at;
      duckN.gain.cancelScheduledValues(at);
      duckN.gain.setTargetAtTime(depth, at, 0.015);
      duckN.gain.setTargetAtTime(1, at + hold, 0.3);
    }
    function schedule(until) {
      if (dead) return;
      var now = ctx.currentTime;
      if (nextT < now - 0.08) nextT = now + 0.05;               // fell behind (tab was throttled): resync rather than burst
      var guard = 0;
      while (nextT < until && guard++ < 400) { stepAt(nextT); nextT += 60 / barBpm / 4; }
      if (P && P.ping && !P.paused) {
        if (pingNext < now) pingNext = now + 0.05;
        guard = 0;
        while (pingNext < until && guard++ < 60) {
          ping(pingNext, T.sig || 0, !!T.dir);
          pingNext += 3.0 - 2.6 * clamp(T.sig || 0, 0, 1);
        }
      }
    }
    function stinger(name, at) {
      if (dead) return;
      var t = at == null ? ctx.currentTime : at, K = 2.6;      // stingers sit well above the bed
      if (name === 'contact') {
        duck(t, 0.55, 0.7);
        tom(t, 1.1 * K, 110, 48, 0.9);
        stab(t, [50, 53, 57], 0.3 * K, 0.01, 0.9, 1500);
        tom(t + 0.3, 0.6 * K, 100, 46, 0.7);
      } else if (name === 'reinforce') {
        tom(t, 0.7 * K, 120, 52, 0.7);
        stab(t, [57, 58], 0.2 * K, 0.01, 0.6, 1100);
      } else if (name === 'kill') {
        pluck(t, 81, 0.2 * 4, { wave: 'triangle', dur: 0.4, bright: 6, rv: 0.4, dl: 0.3 });
        pluck(t + 0.07, 86, 0.2 * 4, { wave: 'triangle', dur: 0.5, bright: 6, rv: 0.4, dl: 0.3 });
      } else if (name === 'stage') {
        [74, 78, 81, 86].forEach(function (n, i) { bell(t + i * 0.12, n, 0.22 * K, 1.2); });
      } else if (name === 'victory') {
        duck(t, 0.6, 1.2);
        [62, 69, 74, 78, 81, 86].forEach(function (n, i) { bell(t + i * 0.16, n, 0.24 * K, 1.6); });
        stab(t + 0.4, [50, 54, 57, 62], 0.24 * K, 0.3, 3, 2600);
      } else if (name === 'defeat') {
        duck(t, 0.6, 1.2);
        tom(t, 1.1 * K, 90, 36, 1.6);
        [69, 65, 62, 57].forEach(function (n, i) { pluck(t + 0.25 + i * 0.4, n, 0.26 * K, { wave: 'triangle', dur: 1.6, bright: 3, rv: 0.85, dl: 0.4 }); });
      }
    }
    function dispose(at) {
      if (dead) return;
      var t = at == null ? ctx.currentTime : at;
      master.gain.cancelScheduledValues(t);
      master.gain.setTargetAtTime(0, t, 0.12);
      dead = true;
      forever.forEach(function (o) { try { o.stop(t + 0.7); } catch (e) {} });
      forever[0].onended = function () { try { comp.disconnect(); } catch (e) {} };
    }

    return {
      setTarget: setTarget, setVolume: setVolume, schedule: schedule, stinger: stinger, duck: duck, dispose: dispose,
      get nextT() { return nextT; }, get dead() { return dead; }
    };
  }

  // ------------------------------------------------------------------ server state -> mood (pure)
  function moodFor(m, info) {
    var ms = (m && m.mission) || {};
    var out = { mood: 'briefing', level: 0.2, style: (info && info.flavor) || '', paused: false, ping: false, sig: null, dir: false };
    if (ms.status === 'won') { out.mood = 'victory'; out.level = 0.5; return out; }
    if (ms.status === 'lost') { out.mood = 'defeat'; out.level = 0.4; return out; }
    if (ms.status !== 'active') return out;
    out.paused = !!ms.paused;

    var sys = m.systems || {}, damaged = 0, k;
    for (k in sys) if (sys[k] !== 'ok') damaged++;
    var hull = typeof m.hull === 'number' ? clamp(m.hull / 100, 0, 1) : 1;
    var enemies = m.combat && m.combat.enemies ? m.combat.enemies.length : 0;
    var stages = (info && info.stages) || [];
    var stage = stages.length ? stages[Math.min(ms.stage || 0, stages.length - 1)] : null;
    var searching = !!(stage && stage.locate && typeof ms.signal === 'number');
    var pressure = (info && info.seconds && typeof ms.timeLeft === 'number') ? clamp((0.3 - ms.timeLeft / info.seconds) / 0.3, 0, 1) : 0;

    var calm = !!(info && info.calm);      // free play: practice faults and target drones are not emergencies, so the music never gets tense
    if (enemies > 0) {
      out.mood = 'combat';
      out.level = clamp(0.55 + 0.1 * Math.min(enemies - 1, 3) + (1 - hull) * 0.25 + ((typeof m.shield === 'number' && m.shield <= 0) ? 0.12 : 0), 0, 1);
      if (calm) out.level = Math.min(out.level, 0.45);
    } else {
      out.level = calm ? 0.2 : clamp(0.15 + 0.2 * damaged + (1 - hull) * 0.4 + 0.3 * pressure + (out.style === 'storm' ? 0.2 : 0), 0, 1);
      if (!calm && (m.combat || damaged > 0 || hull < 0.6)) out.mood = 'tense';      // a lull between waves, or something is broken
      else if (searching) out.mood = 'search';
      else out.mood = 'explore';
    }
    if (searching && enemies === 0) {
      out.ping = true;
      out.sig = clamp(ms.signal, 0, 1);
      out.dir = ms.signalDir !== null && ms.signalDir !== undefined;
    }
    return out;
  }

  // ------------------------------------------------------------------ runtime: button, key, scheduler, state hooks
  var NAMES = ['Off', 'Low', 'Med', 'High'], VOLS = [0, 0.5, 1, 1.6], BASE = 0.13;
  var rt = { role: '', level: 2, eng: null, tgt: null, tgtKey: '', info: null, sm: null, mood: '', pend: '', pendSince: 0, prev: null, btn: null, timer: 0, lastSting: {} };

  function load() {
    try {
      var v = parseInt(localStorage.getItem('defiant.music.' + rt.role), 10);
      if (v >= 0 && v <= 3) return v;
    } catch (e) {}
    return 2;
  }
  function save() { try { localStorage.setItem('defiant.music.' + rt.role, String(rt.level)); } catch (e) {} }
  function ctxNow() { return (window.Sound && window.Sound.context && window.Sound.context()) || null; }

  function paint(waiting) {
    if (rt.cb) {                                   // screens without a button (the main viewer) get told when level or sound-ready changes
      var k = rt.level + '|' + !!waiting;
      if (k !== rt.cbKey) { rt.cbKey = k; try { rt.cb({ level: rt.level, name: NAMES[rt.level], waiting: !!waiting }); } catch (e) {} }
    }
    var b = rt.btn;
    if (!b) return;
    b.textContent = 'Music: ' + NAMES[rt.level];
    b.classList.toggle('off', rt.level === 0);
    b.classList.toggle('wait', !!waiting);
    b.title = waiting ? 'Click anywhere on this page to let the browser start the sound' : 'Music volume (M)';
  }

  function startEngine(c) {
    rt.eng = Engine(c, c.destination, { seed: 20260 + Math.floor(Math.random() * 1000) });
    rt.eng.setVolume(BASE * VOLS[rt.level], c.currentTime);
    rt.eng.setTarget(rt.tgt || { mood: 'briefing', level: 0.2 }, c.currentTime);
  }
  function stopEngine() {
    var c = ctxNow();
    if (rt.eng) { try { rt.eng.dispose(c ? c.currentTime : 0); } catch (e) {} }
    rt.eng = null;
  }
  function tick() {
    var c = ctxNow(), running = !!c && c.state === 'running';
    if (rt.level === 0) { if (rt.eng) stopEngine(); paint(false); return; }
    if (running) {
      if (!rt.eng) startEngine(c);
      rt.eng.schedule(c.currentTime + (document.hidden ? 1.6 : 0.4));
    }
    paint(!running);
  }
  function cycle() {
    rt.level = (rt.level + 1) % 4;
    save();
    var c = ctxNow();
    if (rt.eng && c) rt.eng.setVolume(BASE * VOLS[rt.level], c.currentTime);
    tick();
  }

  function attach(role, opts) {
    if (rt.attached) return;
    rt.attached = true;
    rt.role = role || 'station';
    rt.level = load();
    if (!(opts && opts.button === false)) {          // the main viewer has no top bar: it shows its own toast (see onChange)
      var b = document.createElement('button');
      b.className = 'pill-btn mus';
      b.type = 'button';
      var top = document.querySelector('.top');
      if (top) top.insertBefore(b, top.querySelector('.pill-status'));
      b.addEventListener('click', function () { cycle(); b.blur(); });        // blur so Space (throttle stop, vent) never re-presses the button
      rt.btn = b;
    }
    window.addEventListener('keydown', function (e) {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      var tag = e.target && e.target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (e.key === 'm' || e.key === 'M') cycle();
    });
    paint(false);
    rt.timer = setInterval(tick, 100);
  }

  function init(info) {
    rt.info = info || null;
    rt.prev = null; rt.sm = null; rt.mood = ''; rt.pend = ''; rt.tgtKey = '';
  }

  function sting(name) {
    var c = ctxNow();
    if (!rt.eng || !c || c.state !== 'running' || rt.level === 0) return;
    var now = Date.now();
    if (rt.lastSting[name] && now - rt.lastSting[name] < 700) return;      // never machine-gun a stinger
    rt.lastSting[name] = now;
    rt.eng.stinger(name, c.currentTime + 0.03);
  }

  function state(m) {
    if (!m || !m.mission) return;
    var raw = moodFor(m, rt.info), now = Date.now(), ms = m.mission;

    // stingers come from changes between two consecutive states
    var enemies = m.combat && m.combat.enemies ? m.combat.enemies.length : 0;
    var kills = ms.stats ? ms.stats.kills : 0;
    var pv = rt.prev;
    if (pv && pv.status === 'active') {
      if (ms.status === 'won') sting('victory');
      else if (ms.status === 'lost') sting('defeat');
      else if (!ms.paused && !pv.paused) {
        if (ms.stage > pv.stage) sting('stage');
        else if (kills > pv.kills) sting('kill');
        if (enemies > pv.enemies) sting(pv.enemies === 0 ? 'contact' : 'reinforce');
      }
    }
    rt.prev = { status: ms.status, paused: !!ms.paused, stage: ms.stage || 0, kills: kills, enemies: enemies };

    // intensity glides: it rises quickly and falls slowly
    var urgent = raw.mood === 'victory' || raw.mood === 'defeat' || raw.mood === 'briefing' || (raw.mood === 'combat' && rt.mood !== 'combat');
    if (rt.sm === null || urgent) rt.sm = raw.level;
    else rt.sm += (raw.level - rt.sm) * (raw.level > rt.sm ? 0.12 : 0.025);

    // the mood itself: escalate at once, relax only after it has held for a moment (so a wave gap does not flicker)
    if (!rt.mood || raw.mood === 'combat' || urgent || rt.mood === 'briefing') { rt.mood = raw.mood; rt.pend = ''; }
    else if (raw.mood !== rt.mood) {
      if (raw.mood !== rt.pend) { rt.pend = raw.mood; rt.pendSince = now; }
      if (now - rt.pendSince >= (rt.mood === 'combat' ? 3500 : 1500)) { rt.mood = raw.mood; rt.pend = ''; }
    } else rt.pend = '';

    var tgt = { mood: rt.mood, level: rt.sm, style: raw.style, paused: raw.paused, ping: raw.ping, sig: raw.sig, dir: raw.dir };
    var key = [tgt.mood, Math.round(tgt.level * 25), tgt.paused, tgt.ping, tgt.sig === null ? '' : Math.round(tgt.sig * 50), tgt.dir].join('|');
    if (key === rt.tgtKey) return;
    rt.tgtKey = key; rt.tgt = tgt;
    var c = ctxNow();
    if (rt.eng && c) rt.eng.setTarget(tgt, c.currentTime);
  }

  function duckNow(depth, secs) {
    var c = ctxNow();
    if (rt.eng && c && c.state === 'running') rt.eng.duck(c.currentTime, depth, secs);
  }

  window.Music = {
    attach: attach, init: init, state: state, duck: duckNow,
    onChange: function (cb) { rt.cb = cb; rt.cbKey = ''; },
    active: function () { return !!rt.eng && rt.level > 0; },
    moodFor: moodFor, plan: plan, Engine: Engine, PROG: PROG, _rt: rt
  };
})();
