/*
 * Main viewer: a passive forward viewscreen. Nobody plays it; it never sends anything except "hello".
 *
 * It listens to the same feed as every other station and turns the 2D simulation into a first-person view out of the bow:
 *   - stars on a sphere (so turning really turns the sky), plus speed streaks that follow the throttle
 *   - planets, stations, wrecks, beacons, nebulae, asteroids and rifts that grow as you approach (only ones the crew has discovered)
 *   - raiders, interceptors and wardens as low-poly ships in perspective; phasers, torpedoes, shield flashes and explosions
 *   - an automatic aft camera when the only thing to look at is behind us
 *   - scan / dock / search overlays, edge markers for things off to the side, and an LCARS status frame
 *
 * Keys: M music, S sound effects, H hide the status frame (pure viewscreen), F fullscreen.
 */
(function () {
  'use strict';

  var PI = Math.PI, D2R = PI / 180, FOV = 78, CAMH = 12, NEAR = 4;
  function $(id) { return document.getElementById(id); }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function norm360(a) { return ((a % 360) + 360) % 360; }
  function angDiff(a, b) { return ((b - a + 540) % 360) - 180; }
  function bearing(ax, ay, bx, by) { return norm360(Math.atan2(bx - ax, -(by - ay)) / D2R); }
  function rng(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function hash(str) { var h = 2166136261; for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  function fmt(s) { s = Math.max(0, Math.round(s)); return ('0' + Math.floor(s / 60)).slice(-2) + ':' + ('0' + (s % 60)).slice(-2); }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  function setText(el, txt) { if (el._t !== txt) { el._t = txt; el.textContent = txt; } }
  function setCls(el, cls) { if (el._c !== cls) { el._c = cls; el.className = cls; } }

  // ------------------------------------------------------------------ canvas
  var cv = $('scene'), g = cv.getContext('2d');
  var W = 1280, H = 720, CX = 640, CY = 338, F = 760, vignette = null, scan = null;
  function resize() {
    var w = window.innerWidth || 1280, h = window.innerHeight || 720, sc = Math.min(1, 1280 / w);   // render at most 1280 wide: old machines stay smooth
    W = Math.max(320, Math.round(w * sc)); H = Math.max(180, Math.round(h * sc));
    cv.width = W; cv.height = H;
    CX = W / 2; CY = H * 0.47; F = (W / 2) / Math.tan(FOV / 2 * D2R);
    vignette = document.createElement('canvas'); vignette.width = W; vignette.height = H;
    var v = vignette.getContext('2d'), gr = v.createRadialGradient(W / 2, H / 2, H * 0.35, W / 2, H / 2, Math.hypot(W, H) * 0.56);
    gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(1, 'rgba(0,0,0,0.62)');
    v.fillStyle = gr; v.fillRect(0, 0, W, H);
    scan = document.createElement('canvas'); scan.width = 4; scan.height = 3;
    var s = scan.getContext('2d'); s.fillStyle = 'rgba(0,0,0,0.13)'; s.fillRect(0, 2, 4, 1);
  }
  window.addEventListener('resize', resize);

  // ------------------------------------------------------------------ low-poly models (indexed vertices, flat shaded)
  function Mdl() { this.v = []; this.f = []; this.glows = []; }
  Mdl.prototype.vert = function (x, y, z) { this.v.push(x, y, z); return this.v.length / 3 - 1; };
  Mdl.prototype.face = function (col, idx, em) { this.f.push({ i: idx, c: col, em: em || 0 }); };
  Mdl.prototype.poly = function (col, pts, em) { var self = this; this.face(col, pts.map(function (p) { return self.vert(p[0], p[1], p[2]); }), em); };
  Mdl.prototype.box = function (cx, cy, cz, hx, hy, hz, col, ry, rz, em) {
    var self = this, base = this.v.length / 3, cyw = Math.cos(ry || 0), syw = Math.sin(ry || 0), czr = Math.cos(rz || 0), szr = Math.sin(rz || 0);
    for (var i = 0; i < 8; i++) {
      var x = (i & 4 ? 1 : -1) * hx, y = (i & 2 ? 1 : -1) * hy, z = (i & 1 ? 1 : -1) * hz, t;
      t = x * czr - y * szr; y = x * szr + y * czr; x = t;               // roll
      t = x * cyw + z * syw; z = -x * syw + z * cyw; x = t;                // yaw
      self.vert(cx + x, cy + y, cz + z);
    }
    [[0, 1, 3, 2], [4, 5, 7, 6], [0, 1, 5, 4], [2, 3, 7, 6], [0, 2, 6, 4], [1, 3, 7, 5]].forEach(function (q) { self.face(col, q.map(function (k) { return base + k; }), em); });
  };
  Mdl.prototype.prism = function (pts, y0, y1, col, colTop, em) {   // pts: [x,z] outline; faces: top, bottom, sides
    var self = this, n = pts.length, lo = [], hi = [];
    pts.forEach(function (p) { lo.push(self.vert(p[0], y0, p[1])); hi.push(self.vert(p[0], y1, p[1])); });
    this.face(colTop || col, hi, em); this.face(col, lo, 0);
    for (var i = 0; i < n; i++) { var j = (i + 1) % n; this.face(col, [lo[i], lo[j], hi[j], hi[i]], 0); }
  };
  Mdl.prototype.cone = function (ax, ay, az, bx, by, bz, rad, n, col) {   // apex a, circular base centred b in the x-z plane
    var self = this, apex = this.vert(ax, ay, az), ring = [];
    for (var i = 0; i < n; i++) { var a = i / n * PI * 2; ring.push(self.vert(bx + Math.cos(a) * rad, by, bz + Math.sin(a) * rad)); }
    for (var k = 0; k < n; k++) this.face(col, [apex, ring[k], ring[(k + 1) % n]], 0);
    this.face(col, ring, 0);
  };

  function mkRaider() {
    var m = new Mdl(), hull = [158, 76, 76], wing = [118, 56, 62], dark = [84, 42, 50];
    var N = [0, 0, 1.1], SL = [-0.38, 0, 0.05], SR = [0.38, 0, 0.05], TL = [-1.05, -0.08, -0.75], TR = [1.05, -0.08, -0.75], BK = [0, 0, -0.55], TOP = [0, 0.3, -0.15], KEEL = [0, -0.22, -0.15];
    m.poly(hull, [N, SL, TOP]); m.poly(hull, [N, TOP, SR]); m.poly(hull, [SL, BK, TOP]); m.poly(hull, [TOP, BK, SR]);
    m.poly(wing, [SL, TL, BK]); m.poly(wing, [SR, BK, TR]);
    m.poly(dark, [N, KEEL, SL]); m.poly(dark, [N, SR, KEEL]); m.poly(dark, [SL, KEEL, BK]); m.poly(dark, [KEEL, SR, BK]);
    m.box(-0.3, 0.02, -0.55, 0.1, 0.1, 0.22, dark); m.box(0.3, 0.02, -0.55, 0.1, 0.1, 0.22, dark);
    m.engines = [[-0.3, 0.02, -0.8, 1], [0.3, 0.02, -0.8, 1]]; m.engCol = [255, 110, 60];
    m.navs = [[-1.05, -0.08, -0.75, [255, 70, 70]], [1.05, -0.08, -0.75, [90, 255, 130]]];
    m.fireAt = [0, 0, 1.1];
    return m;
  }
  function mkInterceptor() {
    var m = new Mdl(), hull = [206, 92, 140], wing = [150, 66, 108], dark = [100, 48, 78];
    var N = [0, 0, 1.4], L = [-0.2, 0, 0], R = [0.2, 0, 0], BK = [0, 0, -0.8], TOP = [0, 0.18, -0.1], KEEL = [0, -0.12, -0.05];
    var WL = [-0.72, -0.04, -0.9], WR = [0.72, -0.04, -0.9];
    m.poly(hull, [N, L, TOP]); m.poly(hull, [N, TOP, R]); m.poly(hull, [L, BK, TOP]); m.poly(hull, [TOP, BK, R]);
    m.poly(dark, [N, KEEL, L]); m.poly(dark, [N, R, KEEL]); m.poly(dark, [L, KEEL, BK]); m.poly(dark, [KEEL, R, BK]);
    m.poly(wing, [L, WL, BK]); m.poly(wing, [R, BK, WR]);
    m.poly(wing, [[-0.18, 0.05, -0.45], [-0.2, 0.05, -0.95], [-0.24, 0.5, -1.0]]); m.poly(wing, [[0.18, 0.05, -0.45], [0.2, 0.05, -0.95], [0.24, 0.5, -1.0]]);
    m.engines = [[0, 0.02, -0.9, 1.3]]; m.engCol = [255, 150, 210];
    m.navs = [[-0.72, -0.04, -0.9, [255, 70, 70]], [0.72, -0.04, -0.9, [90, 255, 130]]];
    return m;
  }
  function mkWarden() {
    var m = new Mdl(), hull = [128, 88, 168], deck = [160, 114, 204], dark = [84, 58, 112];
    m.prism([[0, 1.25], [0.5, 0.55], [0.95, -0.1], [0.8, -0.95], [0.3, -1.1], [-0.3, -1.1], [-0.8, -0.95], [-0.95, -0.1], [-0.5, 0.55]], -0.2, 0.12, hull, deck);
    m.prism([[0, 0.8], [0.3, 0.3], [0.55, -0.3], [0.45, -0.8], [-0.45, -0.8], [-0.55, -0.3], [-0.3, 0.3]], 0.12, 0.34, dark, deck);
    m.box(0, 0.5, -0.35, 0.16, 0.16, 0.3, dark);
    m.box(-0.72, -0.02, 0.15, 0.1, 0.1, 0.5, dark); m.box(0.72, -0.02, 0.15, 0.1, 0.1, 0.5, dark);
    m.engines = [[-0.5, 0, -1.12, 1.2], [0, 0, -1.12, 1.4], [0.5, 0, -1.12, 1.2]]; m.engCol = [150, 120, 255];
    m.tips = [[-0.72, -0.02, 0.7, [120, 255, 230]], [0.72, -0.02, 0.7, [120, 255, 230]]];
    m.navs = [[-0.95, -0.1, -0.1, [255, 70, 70]], [0.95, -0.1, -0.1, [90, 255, 130]]];
    return m;
  }
  function mkDrone() {   // a target drone: a flattened teal bipyramid with a glowing core and a stubby mast
    var m = new Mdl(), a = [96, 188, 170], b = [64, 140, 128], d = [44, 96, 90];
    var T = [0, 0.62, 0], B = [0, -0.62, 0], P = [[0.9, 0, 0], [0, 0, 0.9], [-0.9, 0, 0], [0, 0, -0.9]];
    for (var i = 0; i < 4; i++) { var j = (i + 1) % 4; m.poly(i % 2 ? a : b, [T, P[j], P[i]]); m.poly(d, [B, P[i], P[j]]); }
    m.box(0, 0.78, 0, 0.03, 0.2, 0.03, d);
    m.box(0, 0, 0, 1.0, 0.025, 0.07, d, 0.78); m.box(0, 0, 0, 1.0, 0.025, 0.07, d, -0.78);
    m.lights = [[0, 0.1, 0, [150, 255, 230], 0.2], [0, 1.0, 0, [255, 220, 110], 1.4], [0.9, 0, 0, [120, 230, 255], 2.2], [-0.9, 0, 0, [120, 230, 255], 3.1]];
    return m;
  }
  function mkStation() {
    var m = new Mdl(), n = 30, hullA = [150, 158, 176], hullB = [128, 136, 156], t = 0.08, R = 1, r = 0.8;
    for (var i = 0; i < n; i++) {
      var a0 = i / n * PI * 2, a1 = (i + 1) / n * PI * 2, c = (i % 2) ? hullA : hullB;
      var o0 = [Math.cos(a0) * R, Math.sin(a0) * R], o1 = [Math.cos(a1) * R, Math.sin(a1) * R], i0 = [Math.cos(a0) * r, Math.sin(a0) * r], i1 = [Math.cos(a1) * r, Math.sin(a1) * r];
      // the ring lies in the x-z plane (y up)
      m.poly(c, [[o0[0], t, o0[1]], [o1[0], t, o1[1]], [i1[0], t, i1[1]], [i0[0], t, i0[1]]]);
      m.poly(c, [[o0[0], -t, o0[1]], [o1[0], -t, o1[1]], [i1[0], -t, i1[1]], [i0[0], -t, i0[1]]]);
      m.poly(hullB, [[o0[0], t, o0[1]], [o1[0], t, o1[1]], [o1[0], -t, o1[1]], [o0[0], -t, o0[1]]]);
      m.poly(hullA, [[i0[0], t, i0[1]], [i1[0], t, i1[1]], [i1[0], -t, i1[1]], [i0[0], -t, i0[1]]]);
    }
    m.prism((function () { var p = []; for (var k = 0; k < 12; k++) p.push([Math.cos(k / 12 * PI * 2) * 0.2, Math.sin(k / 12 * PI * 2) * 0.2]); return p; })(), -0.55, 0.55, [176, 182, 198], [196, 202, 216]);
    for (var s = 0; s < 3; s++) { var ang = s / 3 * PI * 2 + 0.4; m.box(Math.cos(ang) * 0.5, 0, Math.sin(ang) * 0.5, 0.31, 0.03, 0.035, [120, 128, 148], -ang); }
    m.box(0, 0.7, 0, 0.04, 0.2, 0.04, [196, 202, 216]); m.box(0, -0.7, 0, 0.04, 0.2, 0.04, [196, 202, 216]);
    m.lights = [];
    for (var q = 0; q < 16; q++) { var aq = q / 16 * PI * 2; m.lights.push([Math.cos(aq) * 0.9, 0.09, Math.sin(aq) * 0.9, [255, 214, 130], q * 0.37]); }
    m.lights.push([0, 0.92, 0, [255, 80, 80], 0]);
    return m;
  }
  function mkDerelict(seed) {   // a broken Starfleet-ish saucer: bitten disc, bridge dome, dangling nacelle, loose debris
    var m = new Mdl(), r = rng(seed), hull = [176, 186, 204], plate = [138, 148, 168], dark = [92, 100, 118], burn = [58, 58, 68], i;
    var pts = [], n = 15, cz = 0.3;
    for (i = 0; i <= n; i++) { var a = (75 + i / n * 275) * D2R, rr = 0.78 - (i % 4 === 1 ? 0.05 : 0); pts.push([Math.sin(a) * rr, cz + Math.cos(a) * rr]); }
    pts.push([0.2, 0.95], [0.34, 0.66], [0.52, 0.8]);                                  // the jagged bite
    m.prism(pts, -0.06, 0.06, plate, hull);
    var dome = []; for (i = 0; i < 10; i++) dome.push([Math.cos(i / 10 * PI * 2) * 0.16, 0.3 + Math.sin(i / 10 * PI * 2) * 0.16]);
    m.prism(dome, 0.06, 0.17, hull, [206, 214, 228]);
    m.box(0, -0.06, -0.2, 0.11, 0.1, 0.3, dark, 0.05);                                    // neck
    m.box(0.03, -0.12, -0.72, 0.17, 0.13, 0.5, plate, 0.1, 0.04);                         // engineering hull
    m.box(0.34, -0.06, -0.92, 0.26, 0.025, 0.05, dark, -0.42, 0.1);                       // pylon
    m.box(0.58, 0.02, -1.22, 0.07, 0.07, 0.55, hull, 0.22, 0.05);                         // the nacelle that survived
    m.box(-0.2, -0.04, -0.98, 0.2, 0.025, 0.04, burn, 0.5, -0.5);                         // a snapped stub
    m.box(-1.0, -0.34, -0.1, 0.07, 0.07, 0.5, burn, 0.95, 0.5);                           // the other nacelle, floating free
    for (i = 0; i < 6; i++) m.box((r() - 0.5) * 2.2, (r() - 0.5) * 0.7, (r() - 0.5) * 2.2 - 0.2, 0.03 + r() * 0.06, 0.02 + r() * 0.04, 0.05 + r() * 0.09, i % 2 ? burn : dark, r() * 3, r() * 3);
    m.lights = [[0.1, 0.12, 0.62, [120, 210, 255], 0.5]];
    for (i = 0; i < 7; i++) { var wa = (95 + i * 38) * D2R; m.lights.push([Math.sin(wa) * 0.68, 0.075, cz + Math.cos(wa) * 0.68, [255, 205, 130], r() * 4]); }
    return m;
  }
  function mkBeacon() {
    var m = new Mdl(), steel = [160, 168, 184], dk = [100, 108, 124], oct = [];
    for (var k = 0; k < 8; k++) oct.push([Math.cos(k / 8 * PI * 2) * 0.07, Math.sin(k / 8 * PI * 2) * 0.07]);
    m.prism(oct, -0.1, 1.1, steel, [196, 204, 220]);
    var base = []; for (var b = 0; b < 8; b++) base.push([Math.cos(b / 8 * PI * 2) * 0.32, Math.sin(b / 8 * PI * 2) * 0.32]);
    m.prism(base, -0.15, -0.02, dk, steel);
    m.cone(0, 1.18, 0, 0, 0.9, 0, 0.5, 12, [186, 194, 210]);
    m.box(0, 1.35, 0, 0.02, 0.25, 0.02, steel); m.box(0.3, 0.55, 0, 0.22, 0.015, 0.015, dk, 0, 0.2); m.box(-0.3, 0.55, 0, 0.22, 0.015, 0.015, dk, 0, -0.2);
    m.lights = [[0, 1.62, 0, [255, 110, 70], 0], [0.5, 0.9, 0, [120, 220, 255], 1.3], [-0.5, 0.9, 0, [120, 220, 255], 2.1]];
    return m;
  }
  function mkRock(seed) {
    var m = new Mdl(), r = rng(seed), t = (1 + Math.sqrt(5)) / 2, v = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]];
    var ids = v.map(function (p) { var l = Math.hypot(p[0], p[1], p[2]), s = 0.55 + r() * 0.5; return m.vert(p[0] / l * s, p[1] / l * s, p[2] / l * s); });
    [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8], [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]]
      .forEach(function (f, i) { var tone = 92 + Math.floor(r() * 30); m.face([tone + 10, tone, tone - 14], f.map(function (k) { return ids[k]; })); });
    return m;
  }
  var MODELS = { raider: mkRaider(), interceptor: mkInterceptor(), warden: mkWarden(), drone: mkDrone() };
  var STATION = mkStation(), BEACON = mkBeacon(), ROCKS = [mkRock(11), mkRock(22), mkRock(33), mkRock(44)];
  var SHIP_SCALE = { raider: 21, interceptor: 14, warden: 26, drone: 13 };

  // ------------------------------------------------------------------ glow sprites
  var glowCache = {};
  function glow(col) {
    var k = col.join(',');
    if (glowCache[k]) return glowCache[k];
    var c = document.createElement('canvas'); c.width = c.height = 64;
    var x = c.getContext('2d'), gr = x.createRadialGradient(32, 32, 0, 32, 32, 32);
    gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.18, 'rgba(' + k + ',0.9)'); gr.addColorStop(0.5, 'rgba(' + k + ',0.25)'); gr.addColorStop(1, 'rgba(' + k + ',0)');
    x.fillStyle = gr; x.fillRect(0, 0, 64, 64);
    return (glowCache[k] = c);
  }
  function drawGlow(sx, sy, r, col, a) {
    if (r < 0.6 || a <= 0) return;
    g.globalAlpha = Math.min(1, a); g.drawImage(glow(col), sx - r, sy - r, r * 2, r * 2); g.globalAlpha = 1;
  }

  // ------------------------------------------------------------------ the view
  var world = { maxSpeed: 16, shieldMax: 60 }, info = null, S = null, pois = {}, status = 'briefing';
  var ship = { x: 0, y: 0, h: 0, speed: 0, ready: false };
  var cam = { dir: 0, aft: false, aftT: 0, fwdT: 0, cutT: 0, bh: 0, back: 0, px: 0, py: 0 };
  var E = {}, TQ = {}, fx = [], beams = [], rings = [], bolts = [];
  var shake = 0, flashRed = 0, flashBlue = 0, flashWhite = 0, warp = 0, winAt = 0, lossAt = 0, lastShip = null, nextBolt = 0, nextRing = 0, linkOk = true;
  var fxOn = true, hudOn = true, bufModel = null, winCalm = false;
  try { fxOn = localStorage.getItem('defiant.viewer.fx') !== '0'; hudOn = localStorage.getItem('defiant.viewer.hud') !== '0'; } catch (e) {}
  if (!hudOn) document.body.classList.add('nohud');

  function now() { return performance.now() / 1000; }
  function toCam(wx, wy) {   // world -> camera space: z forward, x right (the camera may hang a little behind the ship, see comfortBack)
    var h = cam.dir * D2R, dx = wx - cam.px, dy = wy - cam.py;
    return { z: dx * Math.sin(h) - dy * Math.cos(h), x: dx * Math.cos(h) + dy * Math.sin(h) };
  }

  // stars (a sphere around the ship) and a few faint gas clouds so a turn is obvious
  var stars = [], hazes = [], dust = [];
  (function () {
    var r = rng(2410);
    for (var i = 0; i < 1100; i++) stars.push({ az: r() * 360, el: (r() + r() + r() - 1.5) * 60, m: Math.pow(r(), 3.2), c: r() < 0.18 ? 1 : r() < 0.35 ? 2 : 0 });
    var cols = [[110, 90, 200], [60, 120, 190], [150, 80, 150], [80, 150, 150], [170, 110, 70], [90, 80, 170], [60, 100, 160]];
    for (var h = 0; h < 9; h++) hazes.push({ az: r() * 360, el: (r() - 0.5) * 40, rad: 9 + r() * 16, c: cols[h % cols.length], a: 0.08 + r() * 0.09 });
    for (var d = 0; d < 240; d++) dust.push({ x: 0, y: 0, z: 0 }), resetDust(dust[d], true, r);
  })();
  function resetDust(d, far, r) {
    r = r || Math.random;
    var a = r() * PI * 2, rad = 30 + r() * 520;
    d.z = far ? 140 + r() * 1060 : 900 + r() * 400; d.x = Math.cos(a) * rad; d.y = Math.sin(a) * rad * 0.6;
  }

  // ------------------------------------------------------------------ planets (painted once per world)
  var planetCache = {};
  function planetSprite(p) {
    if (planetCache[p.id]) return planetCache[p.id];
    var seed = hash(p.id), r = rng(seed), S2 = 768, c = document.createElement('canvas'); c.width = c.height = S2;
    var x = c.getContext('2d'), R = S2 * 0.40, cx = S2 / 2, cy = S2 / 2;
    var pal = [{ o: ['#2a6cb8', '#0a2a5e'], l: ['#4f9a4c', '#9a8a52', '#3c7a3c'], atm: '110,170,255' },
               { o: ['#8a5a2a', '#4a2a10'], l: ['#c99a58', '#a8703c', '#d9b070'], atm: '255,190,120' },
               { o: ['#9ec8e0', '#4a7aa0'], l: ['#eef6fb', '#cfe2ee', '#ffffff'], atm: '170,220,255' }][p.id === 'kessar' ? 0 : seed % 3];
    var gl = x.createRadialGradient(cx, cy, R * 0.92, cx, cy, R * 1.26);
    gl.addColorStop(0, 'rgba(' + pal.atm + ',0.6)'); gl.addColorStop(1, 'rgba(' + pal.atm + ',0)');
    x.fillStyle = gl; x.beginPath(); x.arc(cx, cy, R * 1.26, 0, 7); x.fill();
    x.save(); x.beginPath(); x.arc(cx, cy, R, 0, 7); x.clip();
    var og = x.createRadialGradient(cx - R * 0.3, cy - R * 0.3, R * 0.1, cx, cy, R); og.addColorStop(0, pal.o[0]); og.addColorStop(1, pal.o[1]);
    x.fillStyle = og; x.fillRect(0, 0, S2, S2);
    for (var i = 0; i < 30; i++) {
      var bx = cx + (r() * 2 - 1) * R * 0.92, by = cy + (r() * 2 - 1) * R * 0.92, br = R * (0.05 + r() * 0.15), n = 11;
      x.fillStyle = pal.l[Math.floor(r() * pal.l.length)]; x.beginPath();
      for (var k = 0; k < n; k++) { var a = k / n * PI * 2, rr = br * (0.6 + r() * 0.7); x[k ? 'lineTo' : 'moveTo'](bx + Math.cos(a) * rr, by + Math.sin(a) * rr * 0.8); }
      x.closePath(); x.fill();
    }
    x.strokeStyle = '#fff'; x.lineCap = 'round';
    for (var q = 0; q < 46; q++) { x.globalAlpha = 0.14 + r() * 0.22; x.lineWidth = R * (0.012 + r() * 0.03); var qx = cx + (r() * 2 - 1) * R, qy = cy + (r() * 2 - 1) * R, ql = R * (0.1 + r() * 0.3); x.beginPath(); x.moveTo(qx, qy); x.quadraticCurveTo(qx + ql * 0.5, qy - ql * 0.18, qx + ql, qy + ql * (r() - 0.5) * 0.3); x.stroke(); }
    x.globalAlpha = 1;
    var tg = x.createRadialGradient(cx - R * 0.5, cy - R * 0.5, R * 0.25, cx - R * 0.12, cy - R * 0.12, R * 1.35);
    tg.addColorStop(0, 'rgba(0,0,0,0)'); tg.addColorStop(0.5, 'rgba(0,0,12,0.28)'); tg.addColorStop(1, 'rgba(0,0,12,0.93)');
    x.fillStyle = tg; x.fillRect(0, 0, S2, S2);
    for (var l = 0; l < 90; l++) {                                                  // city lights on the night side
      var lx = cx + (r() * 2 - 1) * R, ly = cy + (r() * 2 - 1) * R;
      if ((lx - cx) + (ly - cy) < R * 0.55 || Math.hypot(lx - cx, ly - cy) > R * 0.94) continue;
      x.fillStyle = 'rgba(255,220,140,' + (0.5 + r() * 0.5) + ')'; x.fillRect(lx, ly, 2 + r() * 2, 2 + r() * 2);
    }
    x.restore();
    return (planetCache[p.id] = c);
  }

  // ------------------------------------------------------------------ model renderer
  var vx = new Float32Array(2048 * 3), vs = new Float32Array(2048 * 3), faceBuf = [];
  var LIGHT = (function () { var l = [-0.45, 0.65, -0.6], m = Math.hypot(l[0], l[1], l[2]); return [l[0] / m, l[1] / m, l[2] / m]; })();
  // o: { s scale, yaw rad relative to the camera, spin, pitch, roll, y height above the plane, alpha, tint }
  function drawModel(m, X, Z, o) {
    var s = o.s, cs = Math.cos(o.spin || 0), ss = Math.sin(o.spin || 0), cp = Math.cos(o.pitch || 0), sp = Math.sin(o.pitch || 0), cr = Math.cos(o.roll || 0), sr = Math.sin(o.roll || 0), cy = Math.cos(o.yaw || 0), sy = Math.sin(o.yaw || 0);
    var n = m.v.length / 3, y0 = (o.y || 0) - CAMH, i, t;
    function xf(x, y, z, out, k) {
      t = x * cs + z * ss; z = -x * ss + z * cs; x = t;
      t = y * cp - z * sp; z = y * sp + z * cp; y = t;
      t = x * cr - y * sr; y = x * sr + y * cr; x = t;
      t = x * cy + z * sy; z = -x * sy + z * cy; x = t;
      out[k] = X + x * s; out[k + 1] = y0 + y * s; out[k + 2] = Z + z * s;
    }
    for (i = 0; i < n; i++) {
      xf(m.v[i * 3], m.v[i * 3 + 1], m.v[i * 3 + 2], vx, i * 3);
      var z3 = vx[i * 3 + 2];
      if (z3 < NEAR) vs[i * 3 + 2] = -1; else { vs[i * 3] = CX + F * vx[i * 3] / z3; vs[i * 3 + 1] = CY - F * vx[i * 3 + 1] / z3; vs[i * 3 + 2] = 1; }
    }
    faceBuf.length = 0;
    for (var fi = 0; fi < m.f.length; fi++) {
      var f = m.f[fi], idx = f.i, ok = true, zs = 0;
      for (i = 0; i < idx.length; i++) { if (vs[idx[i] * 3 + 2] < 0) { ok = false; break; } zs += vx[idx[i] * 3 + 2]; }
      if (ok) faceBuf.push({ d: zs / idx.length, f: f });
    }
    faceBuf.sort(function (a, b) { return b.d - a.d; });
    var alpha = o.alpha == null ? 1 : o.alpha;
    g.globalAlpha = alpha;
    for (var q = 0; q < faceBuf.length; q++) {
      var fc = faceBuf[q].f, id = fc.i, a = id[0] * 3, b = id[1] * 3, c = id[2] * 3;
      var ux = vx[b] - vx[a], uy = vx[b + 1] - vx[a + 1], uz = vx[b + 2] - vx[a + 2], wx = vx[c] - vx[a], wy = vx[c + 1] - vx[a + 1], wz = vx[c + 2] - vx[a + 2];
      var nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx, nl = Math.hypot(nx, ny, nz) || 1;
      nx /= nl; ny /= nl; nz /= nl;
      if (nx * vx[a] + ny * (vx[a + 1]) + nz * vx[a + 2] > 0) { nx = -nx; ny = -ny; nz = -nz; }          // two-sided: face the camera
      var lum = 0.34 + 0.66 * Math.max(0, nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2]), cc = fc.c, em = fc.em * 160;
      var tint = o.tint;
      var rr = Math.min(255, cc[0] * lum + em), gg = Math.min(255, cc[1] * lum + em), bb = Math.min(255, cc[2] * lum + em);
      if (tint) { rr = rr * (1 - tint[3]) + tint[0] * tint[3]; gg = gg * (1 - tint[3]) + tint[1] * tint[3]; bb = bb * (1 - tint[3]) + tint[2] * tint[3]; }
      var col = 'rgb(' + (rr | 0) + ',' + (gg | 0) + ',' + (bb | 0) + ')';
      g.fillStyle = col; g.strokeStyle = col; g.lineWidth = 0.8;
      g.beginPath();
      for (i = 0; i < id.length; i++) { var k = id[i] * 3; if (i) g.lineTo(vs[k], vs[k + 1]); else g.moveTo(vs[k], vs[k + 1]); }
      g.closePath(); g.fill(); g.stroke();
    }
    g.globalAlpha = 1;
    return { vx: vx, X: X, Z: Z, xf: xf, s: s };
  }
  // glow points (engines, lights) transformed with the same pose; drawn additively on top of the hull
  function modelGlows(m, X, Z, o, t) {
    var s = o.s, cs = Math.cos(o.spin || 0), ss = Math.sin(o.spin || 0), cp = Math.cos(o.pitch || 0), sp = Math.sin(o.pitch || 0), cr = Math.cos(o.roll || 0), sr = Math.sin(o.roll || 0), cy = Math.cos(o.yaw || 0), sy = Math.sin(o.yaw || 0);
    var y0 = (o.y || 0) - CAMH, alpha = o.alpha == null ? 1 : o.alpha;
    function pt(p) {
      var x = p[0], y = p[1], z = p[2], tt;
      tt = x * cs + z * ss; z = -x * ss + z * cs; x = tt;
      tt = y * cp - z * sp; z = y * sp + z * cp; y = tt;
      tt = x * cr - y * sr; y = x * sr + y * cr; x = tt;
      tt = x * cy + z * sy; z = -x * sy + z * cy; x = tt;
      return [X + x * s, y0 + y * s, Z + z * s];
    }
    g.globalCompositeOperation = 'lighter';
    var i, p, q;
    if (m.engines && o.engines !== false) {
      var fwd = [Math.sin(o.yaw || 0), Math.cos(o.yaw || 0)], len = Math.hypot(X, Z) || 1, stern = clamp((fwd[0] * X + fwd[1] * Z) / len, 0.12, 1);   // brightest when we are looking at its tail
      for (i = 0; i < m.engines.length; i++) {
        p = pt(m.engines[i]); if (p[2] < NEAR) continue;
        drawGlow(CX + F * p[0] / p[2], CY - F * p[1] / p[2], Math.min(W * 0.045, m.engines[i][3] * s * 0.3 * F / p[2]), m.engCol, stern * alpha * 0.9);
      }
    }
    var lights = (m.navs || []).concat(m.lights || []), tips = m.tips || [];
    for (i = 0; i < lights.length; i++) {
      q = lights[i]; p = pt(q); if (p[2] < NEAR) continue;
      var blink = q[4] != null ? (0.35 + 0.65 * (Math.sin(t * 2.4 + q[4] * 5) > 0.2 ? 1 : 0.15)) : (Math.sin(t * 3.1 + i) > 0.6 ? 1 : 0.35);
      drawGlow(CX + F * p[0] / p[2], CY - F * p[1] / p[2], Math.max(2.2, 0.075 * s * F / p[2]), q[3], blink * alpha);
    }
    for (i = 0; i < tips.length; i++) { p = pt(tips[i]); if (p[2] < NEAR) continue; drawGlow(CX + F * p[0] / p[2], CY - F * p[1] / p[2], Math.max(2.5, 0.09 * s * F / p[2]), tips[i][3], 0.85 * alpha); }
    g.globalCompositeOperation = 'source-over';
  }
  function proj3(X, Y, Z) { return { x: CX + F * X / Z, y: CY - F * (Y - CAMH) / Z }; }

  // ------------------------------------------------------------------ incoming messages
  function addFx(o) { o.born = now(); fx.push(o); return o; }
  function poiAdd(p, fresh) { p.born = fresh ? now() : -10; pois[p.id] = p; }
  function sfx(name) { if (fxOn && window.Sound && window.Sound[name]) window.Sound[name](); }
  function entityNear(x, y, r) {
    var best = null, bd = r;
    for (var id in E) { var d = Math.hypot(E[id].x - x, E[id].y - y); if (d < bd) { bd = d; best = E[id]; } }
    return best;
  }

  var handlers = {
    init: function (m) {
      world = m.world || world; info = m.mission; pois = {}; (m.pois || []).forEach(function (p) { poiAdd(p, false); });
      E = {}; TQ = {}; fx = []; beams = []; rings = []; ship.ready = false; planetCache = {};
      if (window.Music) window.Music.init(m.mission);
      document.title = 'Defiant LAN - Main Viewer';
      setText($('mName'), (info.name || '') + (info.tagline ? '  •  ' + info.tagline : ''));
      lastCardKey = '';
    },
    poi: function (m) { poiAdd(m.poi, true); },
    state: function (m) { onState(m); },
    log: function (m) { showCaption(m.entry); },
    beam: function (m) {
      var t = now(), b = { from: m.from, x1: m.x1, y1: m.y1, x2: m.x2, y2: m.y2, born: t, dur: m.from === 'p' ? 0.38 : 0.5, side: Math.random() < 0.5 ? -1 : 1, ix: CX + (Math.random() - 0.5) * W * 0.3, iy: H * (0.5 + Math.random() * 0.3) };
      if (m.from === 'p') { var e = entityNear(m.x2, m.y2, 40); b.id = e ? e.id : 0; if (e) addFx({ type: 'bubble', id: e.id, life: 0.55, shield: e.shield > 0 }); sfx('phaser'); }
      beams.push(b);
    },
    hit: function (m) {
      if (m && m.calm) { sfx('warn'); return; }   // a practice fault: a chime and nothing else
      shake = Math.max(shake, 1); flashRed = 1; addSparks(34); sfx('alarm');
    },
    cev: function (m) {
      switch (m.ev) {
        case 'contact': if (m.calm) sfx('warn'); else { sfx('alarm'); flashRed = Math.max(flashRed, 0.45); } break;
        case 'enemyLaunch': sfx('warn'); break;
        case 'playerLaunch': sfx('torpedo'); break;
        case 'shieldHit': shake = Math.max(shake, 0.55); flashBlue = 0.8; addFx({ type: 'ripple', life: 0.9, x: 0.3 + Math.random() * 0.4, y: 0.35 + Math.random() * 0.35 }); sfx('thud'); break;
        case 'enemyHit': sfx('thud'); break;
        case 'dodged': case 'intercept': sfx('success'); break;
        case 'kill':
          addFx({ type: 'boom', x: m.x, y: m.y, life: 1.8, big: true, seed: Math.random() * 999 });
          if (ship.ready && Math.hypot(m.x - ship.x, m.y - ship.y) < 320) shake = Math.max(shake, 0.4);
          sfx('boom'); break;
      }
    },
    status: function (ok) { linkOk = ok; $('linkLost').classList.toggle('on', !ok); }
  };
  var net = Net.connect('viewer', handlers);   // we never call net.send: this screen is read-only

  function addSparks(n) {
    var pts = [], r;
    for (var i = 0; i < n; i++) { r = Math.random(); pts.push({ x: Math.random(), y: Math.random() * 0.5, vx: (Math.random() - 0.5) * 0.4, vy: 0.15 + Math.random() * 0.5, l: 0.4 + Math.random() * 0.5 }); }
    addFx({ type: 'sparks', life: 1.1, pts: pts });
  }

  var prevTorps = {}, lastKills = 0, lastLogAt = 0, capTimer = 0;
  function onState(m) {
    S = m;
    var ms = m.mission, st = ms.status, t = now();
    if (window.Music) window.Music.state(m);
    if (!ship.ready) { ship.x = m.ship.x; ship.y = m.ship.y; ship.h = m.ship.heading; cam.bh = m.ship.heading; cam.dir = m.ship.heading; ship.ready = true; }
    ship.tx = m.ship.x; ship.ty = m.ship.y; ship.th = m.ship.heading; ship.speed = m.ship.speed;
    if (status === 'active' && st === 'won') { winAt = t; fxWarpDone = false; var lastStage = info && info.stages ? info.stages[info.stages.length - 1] : null; winCalm = !!(lastStage && lastStage.kind === 'dock'); }
    if (status === 'active' && st === 'lost') { lossAt = t; }
    if (st === 'briefing' || (status !== st && st === 'active')) { winAt = 0; lossAt = 0; warp = 0; }
    status = st;

    // combat entities
    var c = m.combat, seen = {};
    if (c) {
      c.enemies.forEach(function (e) {
        var o = E[e.id];
        if (!o) {
          o = E[e.id] = { id: e.id, x: e.x, y: e.y, h: e.heading, born: t };
          addFx({ type: 'warp', id: e.id, x: e.x, y: e.y, life: 1.0 });
        }
        o.tx = e.x; o.ty = e.y; o.th = e.heading; o.type = e.type; o.name = e.name; o.hull = e.hull; o.hullMax = e.hullMax; o.shield = e.shield; o.shieldMax = e.shieldMax; o.beam = e.beam;
        seen[e.id] = 1;
      });
      var tseen = {};
      c.torps.forEach(function (q) {
        var o = TQ[q.id];
        if (!o) o = TQ[q.id] = { id: q.id, x: q.x, y: q.y, trail: [] };
        o.tx = q.x; o.ty = q.y; o.o = q.o; o.speed = q.speed; o.heading = q.heading; tseen[q.id] = 1;
      });
      for (var tid in TQ) if (!tseen[tid]) { torpGone(TQ[tid]); delete TQ[tid]; }
    } else { for (var tid2 in TQ) delete TQ[tid2]; }
    for (var id in E) if (!seen[id]) delete E[id];

    updateHud(m);
  }
  function torpGone(q) {   // a torpedo vanished: if it was ours and an enemy is close, that was a hit
    if (q.o === 'p') {
      var e = entityNear(q.x, q.y, 55);
      if (e) addFx({ type: 'boom', x: q.x, y: q.y, life: 1.0, big: false, seed: Math.random() * 999 });
    }
  }

  // ------------------------------------------------------------------ HUD (DOM)
  var captionTimer = 0, lastCardKey = '', toastTimer = 0;
  function showCaption(entry) {
    if (!entry || status === 'briefing') return;
    var el = $('caption');
    el.textContent = entry.msg; el.className = 'caption on ' + (entry.level || 'info');
    clearTimeout(captionTimer); captionTimer = setTimeout(function () { el.classList.remove('on'); }, 7500);
  }
  function toast(txt, keep) {
    var el = $('toast'); el.textContent = txt; el.classList.add('on');
    clearTimeout(toastTimer); if (!keep) toastTimer = setTimeout(function () { el.classList.remove('on'); }, 2200);
  }
  function stageOf(m) { return info && info.stages ? info.stages[Math.min(m.mission.stage || 0, info.stages.length - 1)] : null; }

  function updateHud(m) {
    var ms = m.mission, c = m.combat, enemies = c ? c.enemies.length : 0, stage = stageOf(m), sm = world.shieldMax || 60;
    var free = !!(info && info.untimed);
    setText($('clock'), free ? (ms.status === 'briefing' ? 'FREE' : '+' + fmt(ms.elapsed || 0)) : ms.status === 'briefing' ? fmt(info ? info.seconds : 0) : fmt(ms.timeLeft));
    setCls($('clockBox'), 'clock' + (!free && ms.status === 'active' && ms.timeLeft < 60 ? ' low' : ''));
    var hull = clamp(m.hull, 0, 100), sh = clamp(m.shield / sm * 100, 0, 100);
    $('hullM').firstChild.style.width = hull + '%'; setCls($('hullM'), 'meter hull' + (hull < 40 ? ' low' : ''));
    $('shM').firstChild.style.width = sh + '%';
    setText($('hullV'), Math.round(hull) + '%'); setText($('shV'), Math.round(sh) + '%');
    Array.prototype.forEach.call($('pips').children, function (p) { setCls(p, 'pip ' + (m.systems[p.getAttribute('data-s')] || 'ok')); });
    setText($('spd'), Math.round(m.ship.speed / (world.maxSpeed || 16) * 100) + '%');
    setText($('hdg'), ('00' + Math.round(m.ship.heading)).slice(-3));

    // objective line
    var t1 = '', t2 = '', cls = 'obj-s', prog = 0;
    if (ms.status === 'briefing') { t1 = info ? info.name : ''; t2 = 'Awaiting launch order'; }
    else if (ms.status === 'won') { t1 = info && info.calm ? 'Shakedown complete' : 'Mission complete'; t2 = ms.end && ms.end.grade ? ms.end.grade : ''; prog = 1; }
    else if (ms.status === 'lost') { t1 = 'Mission failed'; t2 = ms.end && ms.end.reason === 'hull' ? 'Hull integrity lost' : 'Out of time'; cls += ' bad'; }
    else if (stage) {
      t1 = info.calm ? (stage.roam ? 'Free roam:  ' : 'Lesson ' + stage.lessonNo + '/' + stage.lessonTotal + ', ' + stage.lesson + ':  ') + stage.title : (ms.stage + 1) + '/' + info.stages.length + '  ' + stage.title;
      if (ms.paused) { t2 = 'Mission paused'; cls += ' warn'; }
      else if (stage.kind === 'power') { t2 = ms.activity === 'working' ? 'Holding ' + stage.system + ' power at ' + stage.min + '%+  ' + Math.round(ms.progress * 100) + '%' : 'Engineering: ' + stage.system + ' power to ' + stage.min + '%'; prog = ms.progress; }
      else if (stage.kind === 'drill') { t2 = 'Engineering is on a practice repair'; }
      else if (stage.kind === 'combat') { t2 = enemies ? enemies + ' hostile' + (enemies > 1 ? 's' : '') + ' remaining' + (c.incoming ? ' (+ more inbound)' : '') : (c && c.incoming ? 'Hostiles inbound' : 'Area clear'); cls += enemies ? ' bad' : ' warn'; }
      else if (stage.locate) {
        var sg = ms.signal; t2 = sg == null ? 'Sweeping for a signal' : 'Signal ' + Math.round(sg * 100) + '%' + (ms.signalDir != null ? '  •  bearing about ' + Math.round(ms.signalDir) + '°' : '');
        prog = ms.progress;
      }
      else {
        var verb = stage.kind === 'dock' ? 'Docking' : 'Scanning', pn = stage.poiName || '';
        if (ms.activity === 'working') { t2 = verb + ' ' + Math.round(ms.progress * 100) + '%'; }
        else if (ms.activity === 'slow_down') { t2 = 'Reduce speed to continue ' + verb.toLowerCase(); cls += ' warn'; }
        else if (ms.activity === 'no_power') { t2 = stage.kind === 'dock' ? 'Docking needs engine power' : 'Sensor power too low'; cls += ' warn'; }
        else if (stage.roam) { t2 = 'Explore as long as you like  •  dock at ' + pn + ' to finish'; }
        else { t2 = 'Proceed to ' + pn + (stage.sectorLabel ? '  •  sector ' + stage.sectorLabel : ''); }
        prog = ms.progress;
      }
    }
    setText($('objT'), t1); setText($('objS'), t2); setCls($('objS'), cls);
    $('progF').style.width = Math.round(clamp(prog, 0, 1) * 100) + '%';

    // alert banner and frame
    var ban = $('banner'), ring = $('ring'), dmg = ['engines', 'sensors', 'weapons', 'shields'].filter(function (k) { return m.systems[k] !== 'ok'; });
    var calm = !!(info && info.calm);
    if (ms.status === 'active' && enemies) { ban.textContent = calm ? 'Training drill' : 'Red alert'; setCls(ban, calm ? 'banner on amber' : 'banner on red'); setCls(ring, calm ? '' : 'red'); }
    else if (ms.status === 'active' && c && !calm) { ban.textContent = 'Yellow alert'; setCls(ban, 'banner on amber'); setCls(ring, 'amber'); }
    else if (ms.status === 'active' && dmg.length) {
      ban.textContent = (calm ? 'Practice fault: ' : '') + dmg.map(function (k) { return cap(k) + (m.systems[k] === 'offline' ? ' offline' : ' damaged'); }).join('  •  ');
      setCls(ban, 'banner on amber'); setCls(ring, 'amber');
    } else { setCls(ban, 'banner'); setCls(ring, ''); }
    updateCard(m);
  }

  function updateCard(m) {
    var ms = m.mission, el = $('card'), key = ms.status + '|' + (ms.status === 'active' ? ms.paused + '|' + ms.pausedBy : ms.difficulty + '|' + (info && info.id)) + '|' + (m.stations || []).filter(function (x) { return x !== 'viewer'; }).sort().join(',');
    if (!info) return;
    if (ms.status === 'active' && !ms.paused) { el.classList.remove('on'); lastCardKey = ''; return; }
    if (key === lastCardKey) return;
    lastCardKey = key;
    var html = '', cls = 'card on';
    function row(k, v, c) { return '<span class="k">' + k + '</span><span class="' + (c || '') + '">' + v + '</span>'; }
    function roster(on) {
      function one(name, key, optional) { var y = on.indexOf(key) >= 0; return row(name, y ? 'online' : optional ? 'optional' : 'not connected', y ? 'good' : optional ? '' : 'warn'); }
      return one('Bridge', 'bridge') + one('Engineering', 'engineering') + one('Tactical', 'tactical', true);
    }
    if (ms.status === 'briefing') {
      var orders = info.stages.map(function (s, i) { return '<li><span class="n">' + (i + 1) + '</span><span>' + (s.lesson && !s.roam ? '<b>' + esc(s.lesson) + ':</b> ' : '') + esc(s.title) + '</span></li>'; }).join('');
      var diff = info.difficulties[ms.difficulty];
      html = '<div class="kick">Mission briefing</div><h1>' + esc(info.name) + '</h1><p>' + esc(info.briefing) + '</p>' +
        '<div class="cols"><div><h3>Orders</h3><ol>' + orders + '</ol></div><div><h3>Ship</h3><div class="kv">' +
        row('Time limit', info.untimed ? 'none' : fmt(info.seconds), info.untimed ? 'good' : '') + (info.calm ? '' : row('Difficulty', esc(diff ? diff.label : ms.difficulty))) + roster(m.stations || []) + '</div></div></div>' +
        '<div class="wait">Awaiting the captain’s launch order</div>';
    } else if (ms.status === 'active') {
      html = '<div class="kick">Mission paused</div><h1>Standing by</h1><p>The ship, the clock and any incoming fire are frozen.</p>';
    } else {
      var e = ms.end || {}, won = e.result === 'won', out = info.outro || {};
      cls += won ? ' won' : ' lost';
      var title = won ? (e.grade || 'Mission complete') : (e.reason === 'hull' ? 'Defiant lost' : 'Out of time');
      var text = won ? (out.won || 'Mission accomplished.') : (e.reason === 'hull' ? (out.hull || 'The hull gave out with systems still offline.') : (out.time || 'The window closed. Starfleet has recalled the Defiant.'));
      html = '<div class="kick">' + (won ? (e.calm ? 'Free play' : 'Mission complete') : 'Mission failed') + '</div><h1>' + esc(title) + '</h1><p>' + esc(text) + '</p><div class="cols"><div><div class="kv">' +
        row(e.calm ? 'Time aboard' : 'Time elapsed', fmt(e.elapsed)) + (e.calm ? '' : row('Hull integrity', e.hull + '%', e.hull < 40 ? 'warn' : '') + row('Damage hits taken', e.hits)) + row(e.calm ? 'Practice repairs completed' : 'Repairs completed', e.repairs) +
        ((e.kills || e.enemyTorps) ? row(e.calm ? 'Drones destroyed' : 'Hostiles destroyed', e.kills, e.kills ? 'good' : 'warn') : '') + '</div></div></div><div class="wait">Waiting for the captain to reset the mission</div>';
    }
    el.innerHTML = html;
    el.className = cls;
    if (ms.status === 'won' || ms.status === 'lost') { el.classList.remove('on'); setTimeout(function () { if (lastCardKey === key) el.classList.add('on'); }, ms.status === 'won' ? 3600 : 3200); }
  }

  // ------------------------------------------------------------------ per-frame update
  var last = now();
  function update(dt, t) {
    if (S && ship.ready) {
      var k = 1 - Math.exp(-dt * 14);
      ship.x += (ship.tx - ship.x) * k; ship.y += (ship.ty - ship.y) * k; ship.h = norm360(ship.h + angDiff(ship.h, ship.th) * k);
      for (var id in E) { var e = E[id], ke = k; e.x += (e.tx - e.x) * ke; e.y += (e.ty - e.y) * ke; e.h = norm360(e.h + angDiff(e.h, e.th) * ke); }
      for (var q in TQ) { var o = TQ[q]; o.x += (o.tx - o.x) * Math.min(1, k * 1.4); o.y += (o.ty - o.y) * Math.min(1, k * 1.4); var lt = o.trail[o.trail.length - 1]; if (!lt || Math.hypot(lt[0] - o.x, lt[1] - o.y) > 1.2) { o.trail.push([o.x, o.y]); if (o.trail.length > 9) o.trail.shift(); } }
    }
    director(dt, t);
    shake *= Math.exp(-dt * 3.2); flashRed *= Math.exp(-dt * 3.4); flashBlue *= Math.exp(-dt * 4); flashWhite *= Math.exp(-dt * 2.2); if (cam.cutT > 0) cam.cutT -= dt;
    // cinematics: warp jump on a win, failing systems on a loss
    if (winAt && winCalm) { warp *= Math.exp(-dt * 2); }        // docked: no jump, the camera just drifts back (see comfortBack)
    else if (winAt) { var wt = t - winAt; warp = clamp(wt / 2.4, 0, 1) * 0.85 + (wt > 2.5 ? 0.15 : 0); if (!fxWarpDone && wt > 2.45) { flashWhite = 1; fxWarpDone = true; } }
    else warp *= Math.exp(-dt * 2);
    // dust follows speed (and the warp)
    var frac = S ? clamp(ship.speed / (world.maxSpeed || 16), 0, 1.2) : 0, vz = frac > 0.02 ? frac * 560 : 0;
    vz += warp * 2600;
    var dyaw = angDiff(update.prevDir == null ? cam.dir : update.prevDir, cam.dir) * D2R; update.prevDir = cam.dir;
    var cd = Math.cos(dyaw), sd = Math.sin(dyaw), nd = warp > 0.05 ? dust.length : 100;
    for (var i = 0; i < nd; i++) {
      var d = dust[i], x = d.x * cd - d.z * sd, z = d.x * sd + d.z * cd;
      d.x = x; d.z = z - vz * dt;
      if (d.z < 15 || Math.abs(d.x / d.z) * F > W * 0.62 || Math.abs(d.y / d.z) * F > H * 0.62) resetDust(d, false);
    }
    dust.vz = vz;
    // weather: ion storm lightning (Stormfront)
    if (info && info.flavor === 'storm' && status === 'active' && t > nextBolt) {
      nextBolt = t + 4 + Math.random() * 8;
      var pts = [], bx = W * (0.15 + Math.random() * 0.7), by = 0;
      for (var s2 = 0; s2 < 9; s2++) { pts.push([bx, by]); bx += (Math.random() - 0.5) * W * 0.07; by += H * (0.05 + Math.random() * 0.06); }
      bolts.push({ pts: pts, born: t }); flashWhite = Math.max(flashWhite, 0.45);
    }
    // sonar rings on the screen while hunting a hidden signal
    if (S && S.mission.signal != null && status === 'active' && !S.combat && t > nextRing) {
      nextRing = t + 3.0 - 2.6 * clamp(S.mission.signal, 0, 1); rings.push({ born: t });
    }
    var tn = now();
    fx = fx.filter(function (f) { return tn - f.born < f.life; });
    beams = beams.filter(function (b) { return tn - b.born < b.dur; });
    rings = rings.filter(function (r) { return tn - r.born < 1.9; });
    bolts = bolts.filter(function (b) { return tn - b.born < 0.22; });
  }
  var fxWarpDone = false;

  function nearestPoi() {
    var best = null, bd = 1e9;
    for (var id in pois) { var p = pois[id], d = Math.hypot(p.x - ship.x, p.y - ship.y); var pri = p.type === 'starbase' ? -400 : 0; if (d + pri < bd && p.type !== 'nebula' && p.type !== 'asteroids') { bd = d + pri; best = p; } }
    return best;
  }
  function director(dt, t) {
    var want = cam.aft, enemies = S && S.combat ? S.combat.enemies : [], fwd = false, aft = false, i, rel;
    if (status === 'active' && S && S.combat && !S.mission.paused) {
      for (i = 0; i < enemies.length; i++) { var e = E[enemies[i].id]; if (!e) continue; rel = Math.abs(angDiff(ship.h, bearing(ship.x, ship.y, e.x, e.y))); if (rel < 52) fwd = true; else if (rel > 128) aft = true; }
      for (var q in TQ) if (TQ[q].o === 'e') { rel = Math.abs(angDiff(ship.h, bearing(ship.x, ship.y, TQ[q].x, TQ[q].y))); if (rel < 52) fwd = true; else if (rel > 128) aft = true; }
      if (cam.aft) { cam.fwdT = fwd ? cam.fwdT + dt : 0; if (cam.fwdT > 0.8 || (!aft && !fwd)) want = false; }
      else { cam.aftT = (!fwd && aft) ? cam.aftT + dt : 0; if (cam.aftT > 1.4) want = true; }
    } else want = false;
    if (want !== cam.aft) { cam.aft = want; cam.cutT = 0.3; cam.aftT = 0; cam.fwdT = 0; }
    var desired;
    if (status === 'briefing') {
      var p = nearestPoi(), tgt = p ? bearing(ship.x, ship.y, p.x, p.y) : ship.h;
      cam.bh = norm360(cam.bh + angDiff(cam.bh, tgt) * (1 - Math.exp(-dt * 1.2)));
      desired = cam.bh + 21 + 4 * Math.sin(t * 0.17);        // the briefing card sits on the right, the nearest landmark on the left
      cam.dir = norm360(cam.dir + angDiff(cam.dir, desired) * (1 - Math.exp(-dt * 2)));
    } else {
      desired = ship.h + (cam.aft ? 180 : 0);
      var rate = cam.cutT > 0.25 ? 99 : 18;
      cam.dir = norm360(cam.dir + angDiff(cam.dir, desired) * (1 - Math.exp(-dt * rate)));
      cam.bh = ship.h;
    }
    var back = comfortBack();
    cam.back += (back - cam.back) * (1 - Math.exp(-dt * (back > cam.back ? 3 : 1.6)));
    var hh = cam.dir * D2R; cam.px = ship.x - Math.sin(hh) * cam.back; cam.py = ship.y + Math.cos(hh) * cam.back;
    setText($('camLbl'), status === 'briefing' ? 'Standing by' : cam.aft ? 'Aft view' : 'Forward');
  }
  // How big each landmark looks once drawn, in world units; the camera hangs back so nothing we are approaching ever fills the lens or gets clipped.
  function bodyRadius(p) { return p.r * ({ starbase: 1.35, derelict: 1.5, beacon: 1.7, planet: 1.25, anomaly: 1.3 }[p.type] || 1); }
  function comfortBack() {
    var need = 0, k = status === 'briefing' ? 3.4 : 2.2, h = cam.dir * D2R, sh = Math.sin(h), ch = Math.cos(h);
    for (var id in pois) {
      var p = pois[id]; if (p.type === 'nebula' || p.type === 'asteroids') continue;
      var R = bodyRadius(p), dx = p.x - ship.x, dy = p.y - ship.y, z = dx * sh - dy * ch, x = dx * ch + dy * sh;
      if (z < -R || Math.abs(x) > Math.abs(z) * 1.4 + R) continue;     // behind us, or well off to one side
      need = Math.max(need, k * R - z);
    }
    if (winAt && winCalm) need = Math.max(need, Math.min(230, (now() - winAt) * 38));
    return clamp(need, 0, 260);
  }

  // ------------------------------------------------------------------ drawing
  function drawBackground(t) {
    var gr = g.createLinearGradient(0, 0, 0, H);
    var storm = info && info.flavor === 'storm';
    gr.addColorStop(0, storm ? '#0a0716' : '#01030a'); gr.addColorStop(0.5, storm ? '#1a0f26' : '#040918'); gr.addColorStop(1, storm ? '#0b0710' : '#01030a');
    g.fillStyle = gr; g.fillRect(0, 0, W, H);
    // gas clouds on the celestial sphere
    for (var i = 0; i < hazes.length; i++) {
      var h = hazes[i], a = angDiff(cam.dir, h.az);
      if (Math.abs(a) > FOV / 2 + h.rad) continue;
      var sx = CX + F * Math.tan(a * D2R), sy = CY - F * Math.tan(h.el * D2R), rr = F * Math.tan(h.rad * D2R), col = h.c;
      var gg = g.createRadialGradient(sx, sy, 0, sx, sy, rr);
      gg.addColorStop(0, 'rgba(' + col[0] + ',' + col[1] + ',' + col[2] + ',' + h.a + ')'); gg.addColorStop(1, 'rgba(' + col[0] + ',' + col[1] + ',' + col[2] + ',0)');
      g.fillStyle = gg; g.fillRect(sx - rr, sy - rr, rr * 2, rr * 2);
    }
    // stars
    var buckets = [[], [], []], half = FOV / 2 + 3;
    for (var s = 0; s < stars.length; s++) {
      var st = stars[s], da = angDiff(cam.dir, st.az);
      if (da > half || da < -half) continue;
      var ca = Math.cos(da * D2R), sy2 = CY - F * Math.tan(st.el * D2R) / ca;
      if (sy2 < -4 || sy2 > H + 4) continue;
      buckets[st.c].push(CX + F * Math.tan(da * D2R), sy2, st.m, s);
    }
    var tw = t * 2.2, fogDim = S && S.sensor && S.sensor.nebula ? 0.55 : 1;
    var cols = ['230,236,255', '170,200,255', '255,225,180'];
    for (var b = 0; b < 3; b++) {
      var arr = buckets[b];
      for (var k = 0; k < arr.length; k += 4) {
        var m = arr[k + 2], sz = 0.7 + m * 2.1, al = (0.3 + m * 0.7) * (0.85 + 0.15 * Math.sin(tw + arr[k + 3])) * fogDim;
        g.fillStyle = 'rgba(' + cols[b] + ',' + al.toFixed(2) + ')'; g.fillRect(arr[k] - sz / 2, arr[k + 1] - sz / 2, sz, sz);
        if (m > 0.78) { g.fillRect(arr[k] - sz * 2.2, arr[k + 1] - 0.4, sz * 4.4, 0.8); g.fillRect(arr[k] - 0.4, arr[k + 1] - sz * 2.2, 0.8, sz * 4.4); }
      }
    }
  }

  function drawDust() {
    var vz = dust.vz || 0;
    if (vz < 6) return;
    var n = warp > 0.05 ? dust.length : 100, len = 0.05 + warp * 0.05, a0 = clamp(vz / 520, 0.12, 0.75) + warp * 0.25, maxL = W * (0.04 + warp * 0.3);
    g.lineCap = 'round';
    for (var i = 0; i < n; i++) {
      var d = dust[i], z = d.z, x1 = CX + F * d.x / z, y1 = CY + F * d.y / z, z0 = z + vz * len, x0 = CX + F * d.x / z0, y0 = CY + F * d.y / z0;
      var ddx = x0 - x1, ddy = y0 - y1, dl = Math.hypot(ddx, ddy);
      if (dl > maxL) { x0 = x1 + ddx * maxL / dl; y0 = y1 + ddy * maxL / dl; }       // near particles would otherwise smear across the screen
      var al = a0 * clamp(1.1 - z / 1300, 0.08, 1);
      g.strokeStyle = warp > 0.4 ? 'rgba(190,215,255,' + al.toFixed(2) + ')' : 'rgba(200,220,255,' + (al * 0.8).toFixed(2) + ')';
      g.lineWidth = clamp(240 / z, 0.5, 2);
      g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
    }
  }

  function poiVisibleRadius(p) { return p.r; }
  function drawPois(items, t) {
    for (var id in pois) {
      var p = pois[id], c = toCam(p.x, p.y);
      if (p.type === 'nebula') { drawNebula(p, c, t); continue; }
      if (p.type === 'asteroids') { rocksFor(p, items, t); continue; }
      if (c.z < NEAR + 2) continue;
      var rpx = Math.max(p.r, 25) * 1.7 * F / c.z, sx = CX + F * c.x / c.z;
      if (Math.abs(sx - CX) > W / 2 + rpx) continue;
      (function (p, c) { items.push({ z: c.z, fn: function () { drawPoiBody(p, c, t); } }); })(p, c);
    }
  }
  function drawPoiBody(p, c, t) {
    var z = Math.max(c.z, 8), sx = CX + F * c.x / z, sy = CY + F * CAMH / z, fa = clamp((now() - p.born) / 1.8, 0, 1);   // new contacts fade in
    if (p.type === 'planet') {
      var R = p.r * 1.25 * F / z, sp = planetSprite(p), sc = R / (768 * 0.4);
      g.globalAlpha = fa; if (R > 6) g.drawImage(sp, sx - 384 * sc, sy - 384 * sc, 768 * sc, 768 * sc); g.globalAlpha = 1;
    } else if (p.type === 'starbase') {
      var o = { s: p.r * 1.35, yaw: 0, spin: t * 0.12, pitch: 0.5, roll: 0.0, y: 0, alpha: fa };
      drawModel(STATION, c.x, z, o); modelGlows(STATION, c.x, z, o, t);
    } else if (p.type === 'derelict') {
      var od = { s: p.r * 1.5, yaw: 0, spin: t * 0.07, pitch: Math.sin(t * 0.11) * 0.5 + 0.3, roll: t * 0.05, y: 0, alpha: fa };
      if (!p._m) p._m = mkDerelict(hash(p.id));
      drawModel(p._m, c.x, z, od); modelGlows(p._m, c.x, z, od, t);
    } else if (p.type === 'beacon') {
      var ob = { s: p.r * 1.7, yaw: 0, spin: t * 0.2, pitch: 0.0, roll: 0, y: -p.r * 0.5, alpha: fa };
      drawModel(BEACON, c.x, z, ob); modelGlows(BEACON, c.x, z, ob, t);
      var pr = (t * 0.8) % 1, sr = p.r * 4 * pr * F / z; g.strokeStyle = 'rgba(255,150,100,' + (0.5 * (1 - pr)).toFixed(2) + ')'; g.lineWidth = 1.5; g.beginPath(); g.ellipse(sx, sy - p.r * 0.3 * F / z, sr, sr * 0.45, 0, 0, 7); g.stroke();
    } else if (p.type === 'anomaly') {
      var R2 = p.r * 1.3 * F / z; if (R2 < 4) return;
      g.globalAlpha = fa;
      var gg = g.createRadialGradient(sx, sy, R2 * 0.05, sx, sy, R2);
      gg.addColorStop(0, 'rgba(0,0,0,1)'); gg.addColorStop(0.35, 'rgba(10,4,30,0.9)'); gg.addColorStop(0.6, 'rgba(120,60,220,0.45)'); gg.addColorStop(0.85, 'rgba(80,200,255,0.22)'); gg.addColorStop(1, 'rgba(80,200,255,0)');
      g.fillStyle = gg; g.beginPath(); g.arc(sx, sy, R2, 0, 7); g.fill();
      g.lineWidth = Math.max(1, R2 * 0.03);
      for (var k = 0; k < 4; k++) { g.strokeStyle = 'rgba(' + (k % 2 ? '140,110,255' : '90,210,255') + ',0.55)'; g.beginPath(); g.arc(sx, sy, R2 * (0.3 + k * 0.17), t * (0.7 + k * 0.3) + k, t * (0.7 + k * 0.3) + k + 2.1); g.stroke(); }
      g.globalAlpha = 1;
    }
  }
  function drawNebula(p, c, t) {
    if (!p._b) { var r = rng(hash(p.id)); p._b = []; for (var i = 0; i < 9; i++) { var a = r() * PI * 2, d = Math.sqrt(r()) * p.r * 0.75; p._b.push({ x: p.x + Math.cos(a) * d, y: p.y + Math.sin(a) * d, r: p.r * (0.35 + r() * 0.35), h: r() }); } }
    var cold = p.id === 'ixa', i2;
    g.globalCompositeOperation = 'lighter';
    for (i2 = 0; i2 < p._b.length; i2++) {
      var b = p._b[i2], bc = toCam(b.x, b.y);
      if (bc.z < 20) continue;
      var rr = b.r * F / bc.z, sx = CX + F * bc.x / bc.z, sy = CY + F * CAMH / bc.z;
      if (Math.abs(sx - CX) > W / 2 + rr || rr < 3) continue;
      var col = cold ? (b.h < 0.5 ? '70,90,170' : '110,70,150') : (b.h < 0.5 ? '170,70,140' : '90,110,200');
      var gg = g.createRadialGradient(sx, sy, 0, sx, sy, Math.min(rr, 2400)); gg.addColorStop(0, 'rgba(' + col + ',0.20)'); gg.addColorStop(1, 'rgba(' + col + ',0)');
      g.fillStyle = gg; g.fillRect(sx - rr, sy - rr, rr * 2, rr * 2);
    }
    g.globalCompositeOperation = 'source-over';
  }
  function rocksFor(p, items, t) {
    if (!p._r) { var r = rng(hash(p.id)); p._r = []; for (var i = 0; i < 90; i++) { var a = r() * PI * 2, d = Math.sqrt(r()) * p.r; p._r.push({ x: p.x + Math.cos(a) * d, y: p.y + Math.sin(a) * d, s: 3 + r() * 8, m: Math.floor(r() * 4), sp: (r() - 0.5) * 0.6, yy: (r() - 0.5) * 30, ph: r() * 6 }); } }
    var near = Math.hypot(p.x - ship.x, p.y - ship.y) < p.r + 700;
    if (!near) return;
    for (var k = 0; k < p._r.length; k++) {
      var rk = p._r[k], c = toCam(rk.x, rk.y);
      if (c.z < NEAR + 3 || c.z > 900 || Math.abs(c.x) > c.z * 1.2 + 30) continue;
      (function (rk, c) { items.push({ z: c.z, fn: function () { drawModel(ROCKS[rk.m], c.x, c.z, { s: rk.s, yaw: 0, spin: t * rk.sp + rk.ph, pitch: t * rk.sp * 0.7, roll: rk.ph, y: rk.yy }); } }); })(rk, c);
    }
  }

  var ENEMY_COL = { raider: [255, 110, 110], interceptor: [255, 130, 190], warden: [190, 140, 255], drone: [120, 230, 205] };
  function drawEnemy(e, c, t) {
    var rel = angDiff(cam.dir, e.h), age = t - e.born, a = clamp(age / 0.7, 0, 1), o;
    var sc = SHIP_SCALE[e.type] || 20, m = MODELS[e.type] || MODELS.raider;
    o = { s: sc, yaw: rel * D2R, alpha: a, y: 0 };
    drawModel(m, c.x, c.z, o); modelGlows(m, c.x, c.z, o, t);
    // label + bars above the ship
    var z = Math.max(c.z, 6), sx = CX + F * c.x / z, sy = CY + F * CAMH / z, top = sy - sc * 1.3 * F / z - 10, col = ENEMY_COL[e.type] || ENEMY_COL.raider;
    if (sx < 90 || sx > W - 90) return;       // near the edge the side marker takes over
    var sel = S && S.combat && S.combat.target === e.id, bw = clamp(sc * 2.2 * F / z, 44, 120);
    g.font = Math.round(clamp(W / 90, 11, 16)) + 'px sans-serif'; g.textAlign = 'center'; g.fillStyle = 'rgba(' + col.join(',') + ',' + (0.95 * a).toFixed(2) + ')';
    g.fillText((e.name || e.type).toUpperCase() + '  ' + Math.round(Math.hypot(e.x - ship.x, e.y - ship.y)), sx, top - 12);
    g.fillStyle = 'rgba(30,20,24,0.75)'; g.fillRect(sx - bw / 2, top - 6, bw, 3); g.fillRect(sx - bw / 2, top - 2, bw, 3);
    g.fillStyle = '#99ccff'; g.fillRect(sx - bw / 2, top - 6, bw * clamp(e.shield / (e.shieldMax || 1), 0, 1), 3);
    g.fillStyle = '#ff9900'; g.fillRect(sx - bw / 2, top - 2, bw * clamp(e.hull / (e.hullMax || 1), 0, 1), 3);
    if (sel) {   // target brackets
      var b = Math.max(26, sc * 1.4 * F / z), k2 = b * 0.28, yy = sy - sc * 0.1 * F / z;
      g.strokeStyle = '#ffcc66'; g.lineWidth = 2;
      [[-1, -1], [1, -1], [1, 1], [-1, 1]].forEach(function (q) { g.beginPath(); g.moveTo(sx + q[0] * b, yy + q[1] * (b - k2)); g.lineTo(sx + q[0] * b, yy + q[1] * b); g.lineTo(sx + q[0] * (b - k2), yy + q[1] * b); g.stroke(); });
    }
  }
  function drawTorp(q, c, t) {
    var z = c.z, sx = CX + F * c.x / z, sy = CY + F * CAMH / z, enemy = q.o === 'e', slow = q.speed < 20, col = enemy ? (slow ? [150, 255, 120] : [255, 110, 70]) : [120, 190, 255];
    var r = Math.max(3.5, (slow ? 3.4 : 2.4) * F / z);
    g.globalCompositeOperation = 'lighter';
    var pts = q.trail, i;
    if (pts.length > 1) {
      for (i = 1; i < pts.length; i++) {
        var a = toCam(pts[i - 1][0], pts[i - 1][1]), b = toCam(pts[i][0], pts[i][1]);
        if (a.z < NEAR || b.z < NEAR) continue;
        g.strokeStyle = 'rgba(' + col.join(',') + ',' + (0.55 * i / pts.length).toFixed(2) + ')'; g.lineWidth = Math.max(1, r * 0.5 * i / pts.length);
        g.beginPath(); g.moveTo(CX + F * a.x / a.z, CY + F * CAMH / a.z); g.lineTo(CX + F * b.x / b.z, CY + F * CAMH / b.z); g.stroke();
      }
    }
    drawGlow(sx, sy, r * 3, col, 0.9); drawGlow(sx, sy, r * 1.2, [255, 255, 255], 1);
    g.globalCompositeOperation = 'source-over';
    if (enemy && z < 120) { g.fillStyle = 'rgba(255,120,80,' + (0.6 + 0.4 * Math.sin(t * 14)).toFixed(2) + ')'; g.font = Math.round(clamp(W / 80, 12, 20)) + 'px sans-serif'; g.textAlign = 'center'; g.fillText('TORPEDO', sx, sy - r * 3 - 8); }
  }

  function drawEffects(t, tn) {
    for (var i = 0; i < fx.length; i++) {
      var f = fx[i], age = tn - f.born, u = age / f.life;
      if (f.type === 'boom') {
        var c = toCam(f.x, f.y); if (c.z < NEAR) continue;
        var ez = c.z, sx = CX + F * c.x / ez, sy = CY + F * CAMH / ez, R = Math.min(H * (f.big ? 0.3 : 0.12), (f.big ? 12 + 78 * (1 - Math.pow(1 - u, 2.2)) : 5 + 24 * u) * F / ez);   // a kill at point-blank range must not white out the screen
        var al = Math.pow(1 - u, 1.25);
        g.globalCompositeOperation = 'lighter';
        var gg = g.createRadialGradient(sx, sy, 0, sx, sy, R);
        gg.addColorStop(0, 'rgba(255,250,230,' + al.toFixed(2) + ')'); gg.addColorStop(0.25, 'rgba(255,210,110,' + (al * 0.9).toFixed(2) + ')'); gg.addColorStop(0.6, 'rgba(255,100,30,' + (al * 0.55).toFixed(2) + ')'); gg.addColorStop(1, 'rgba(120,30,10,0)');
        g.fillStyle = gg; g.beginPath(); g.arc(sx, sy, R, 0, 7); g.fill();
        if (f.big) {
          g.strokeStyle = 'rgba(255,230,190,' + (al * 0.5).toFixed(2) + ')'; g.lineWidth = 2 + 4 * (1 - u); g.beginPath(); g.ellipse(sx, sy, R * 1.5, R * 1.5 * 0.35, 0, 0, 7); g.stroke();
          var r2 = rng(Math.floor(f.seed));
          for (var s = 0; s < 26; s++) {
            var ang = r2() * PI * 2, sp = 10 + r2() * 90, el = (r2() - 0.5) * 2, X = c.x + Math.cos(ang) * sp * age, Y = el * sp * age * 0.7 - CAMH * 0 , Z = ez + Math.sin(ang) * sp * age;
            if (Z < NEAR) continue;
            g.fillStyle = 'rgba(255,' + (160 + (s * 7) % 90) + ',90,' + (al * 0.9).toFixed(2) + ')';
            var px = CX + F * X / Z, py = CY - F * (Y - CAMH) / Z, sz = clamp(1.3 * F / Z, 1.2, 5);
            g.fillRect(px - sz / 2, py - sz / 2, sz, sz);
          }
        }
        g.globalCompositeOperation = 'source-over';
      } else if (f.type === 'warp') {
        var wc = toCam(E[f.id] ? E[f.id].x : f.x, E[f.id] ? E[f.id].y : f.y); if (wc.z < NEAR) continue;
        var wsx = CX + F * wc.x / wc.z, wsy = CY + F * CAMH / wc.z, wr = (8 + 44 * Math.sqrt(u)) * F / wc.z;
        g.globalCompositeOperation = 'lighter';
        drawGlow(wsx, wsy, wr * (1.2 - u * 0.4), [170, 210, 255], (1 - u) * 0.95);
        g.strokeStyle = 'rgba(190,225,255,' + ((1 - u) * 0.7).toFixed(2) + ')'; g.lineWidth = 2; g.beginPath(); g.ellipse(wsx, wsy, wr * 1.3, wr * 0.5, 0, 0, 7); g.stroke();
        g.globalCompositeOperation = 'source-over';
      } else if (f.type === 'bubble') {
        var e = E[f.id]; if (!e) continue;
        var bc = toCam(e.x, e.y); if (bc.z < NEAR) continue;
        var br = (SHIP_SCALE[e.type] || 20) * 1.25 * F / bc.z, bx = CX + F * bc.x / bc.z, by = CY + F * CAMH / bc.z, ba = (1 - u) * 0.6;
        var bg = g.createRadialGradient(bx, by, br * 0.55, bx, by, br);
        var col = f.shield ? '120,190,255' : '255,170,90';
        bg.addColorStop(0, 'rgba(' + col + ',0)'); bg.addColorStop(0.85, 'rgba(' + col + ',' + (ba * 0.45).toFixed(2) + ')'); bg.addColorStop(1, 'rgba(' + col + ',' + (ba * 0.9).toFixed(2) + ')');
        g.fillStyle = bg; g.beginPath(); g.arc(bx, by, br, 0, 7); g.fill();
      } else if (f.type === 'ripple') {
        var rx = f.x * W, ry = f.y * H, rr = (0.08 + u * 0.5) * H;
        g.strokeStyle = 'rgba(140,200,255,' + ((1 - u) * 0.65).toFixed(2) + ')'; g.lineWidth = 3;
        g.beginPath(); g.arc(rx, ry, rr, 0, 7); g.stroke(); g.lineWidth = 1.5; g.beginPath(); g.arc(rx, ry, rr * 0.72, 0, 7); g.stroke();
        var rg = g.createRadialGradient(rx, ry, 0, rx, ry, rr); rg.addColorStop(0, 'rgba(120,180,255,' + ((1 - u) * 0.25).toFixed(2) + ')'); rg.addColorStop(1, 'rgba(120,180,255,0)');
        g.fillStyle = rg; g.beginPath(); g.arc(rx, ry, rr, 0, 7); g.fill();
      } else if (f.type === 'sparks') {
        g.lineCap = 'round';
        f.pts.forEach(function (p) {
          if (age > p.l) return;
          var x = (p.x + p.vx * age) * W, y = (p.y + p.vy * age + 0.5 * 0.9 * age * age) * H, a2 = 1 - age / p.l;
          g.strokeStyle = 'rgba(255,' + (170 + Math.random() * 60 | 0) + ',90,' + a2.toFixed(2) + ')'; g.lineWidth = 2; g.beginPath(); g.moveTo(x, y); g.lineTo(x - p.vx * 14 * W / 100, y - p.vy * 14 * H / 100); g.stroke();
        });
      }
    }
  }

  function drawBeams(t, tn) {
    g.lineCap = 'round'; g.globalCompositeOperation = 'lighter';
    for (var i = 0; i < beams.length; i++) {
      var b = beams[i], u = (tn - b.born) / b.dur, life = 1 - u, sx0, sy0, sx1, sy1;
      if (b.from === 'p') {
        var tgt = b.id && E[b.id] ? E[b.id] : null, c = toCam(tgt ? tgt.x : b.x2, tgt ? tgt.y : b.y2);
        if (c.z < NEAR) continue;
        sx0 = CX + b.side * W * 0.14; sy0 = H + 6; sx1 = CX + F * c.x / c.z; sy1 = CY + F * CAMH / c.z;
        strokeBeam(sx0, sy0, sx1, sy1, life, [255, 150, 50], [255, 235, 190]);
        drawGlow(sx1, sy1, (20 + 26 * life) * W / 1280, [255, 190, 110], life);
      } else {
        var c2 = toCam(b.x1, b.y1); if (c2.z < NEAR) continue;
        sx0 = CX + F * c2.x / c2.z; sy0 = CY + F * CAMH / c2.z; sx1 = b.ix; sy1 = b.iy;
        strokeBeam(sx0, sy0, sx1, sy1, life, [255, 50, 50], [255, 190, 170]);
        drawGlow(sx1, sy1, (30 + 40 * life) * W / 1280, [255, 100, 90], life * 0.8);
      }
    }
    g.globalCompositeOperation = 'source-over';
  }
  function strokeBeam(x0, y0, x1, y1, life, col, core) {
    var j = (Math.random() - 0.5) * 1.2, w = (3 + 7 * life) * W / 1280;
    g.strokeStyle = 'rgba(' + col.join(',') + ',' + (0.3 * life).toFixed(2) + ')'; g.lineWidth = w * 2.4 + j; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
    g.strokeStyle = 'rgba(' + col.join(',') + ',' + (0.8 * life).toFixed(2) + ')'; g.lineWidth = w; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
    g.strokeStyle = 'rgba(' + core.join(',') + ',' + life.toFixed(2) + ')'; g.lineWidth = Math.max(1, w * 0.35); g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
  }

  // markers at the screen edge for things we cannot see: enemies, the objective, the signal bearing
  function marker(label, rel, color, slot) {
    var right = rel >= 0, x = right ? W - 18 : 18, y = H * 0.30 + slot * H * 0.075;
    g.fillStyle = color; g.font = Math.round(clamp(W / 80, 12, 18)) + 'px sans-serif'; g.textAlign = right ? 'right' : 'left';
    g.beginPath(); if (right) { g.moveTo(x + 4, y - 9); g.lineTo(x + 4, y + 9); g.lineTo(x + 16, y); } else { g.moveTo(x - 4, y - 9); g.lineTo(x - 4, y + 9); g.lineTo(x - 16, y); } g.closePath(); g.fill();
    g.fillText(label, right ? x - 6 : x + 6, y + 5);
    g.textAlign = 'center';
  }
  function drawMarkers() {
    var slot = 0, i;
    if (!S || status !== 'active') return;
    function offscreen(wx, wy) { var c = toCam(wx, wy); return c.z < NEAR || Math.abs(F * c.x / c.z) > W / 2 - 90; }
    var side = function (wx, wy) { return angDiff(cam.dir, bearing(ship.x, ship.y, wx, wy)); };
    for (var id in E) {
      var e = E[id];
      if (offscreen(e.x, e.y)) marker((e.name || e.type).toUpperCase() + '  ' + Math.round(Math.hypot(e.x - ship.x, e.y - ship.y)), side(e.x, e.y), 'rgba(' + (ENEMY_COL[e.type] || ENEMY_COL.raider).join(',') + ',0.95)', slot++);
    }
    var stage = stageOf(S);
    if (stage && stage.poi && pois[stage.poi] && stage.kind !== 'combat') {
      var p = pois[stage.poi];
      if (offscreen(p.x, p.y)) marker(p.name.toUpperCase() + '  ' + Math.round(Math.hypot(p.x - ship.x, p.y - ship.y)), side(p.x, p.y), 'rgba(153,204,255,0.95)', slot++);
      else drawObjectiveBrackets(p);
    } else if (stage && stage.locate && S.mission.signalDir != null) {
      marker('SIGNAL ~' + Math.round(S.mission.signalDir) + '°', angDiff(cam.dir, S.mission.signalDir), 'rgba(160,255,200,0.95)', slot++);
    }
  }
  function drawObjectiveBrackets(p) {   // scan / dock overlays on the target
    var c = toCam(p.x, p.y), z = Math.max(c.z, 8), sx = CX + F * c.x / z, sy = CY + F * CAMH / z, R = Math.max(p.r, 25) * 1.3 * F / z, ms = S.mission, tt = now();
    var working = ms.activity === 'working';
    var b = clamp(R * 1.05, 24, Math.min(W, H) * 0.33) * (working && S.mission.progress != null ? 1.12 - 0.12 * ms.progress : 1.12), k = b * 0.22;
    var lo = H * 0.21 + b, hi = H * 0.78 - b; sy = lo < hi ? clamp(sy, lo, hi) : (lo + hi) / 2;                 // keep the whole frame inside the picture
    g.strokeStyle = working ? 'rgba(160,255,210,0.95)' : 'rgba(153,204,255,0.7)'; g.lineWidth = 2;
    [[-1, -1], [1, -1], [1, 1], [-1, 1]].forEach(function (q) { g.beginPath(); g.moveTo(sx + q[0] * b, sy + q[1] * (b - k)); g.lineTo(sx + q[0] * b, sy + q[1] * b); g.lineTo(sx + q[0] * (b - k), sy + q[1] * b); g.stroke(); });
    var stage = stageOf(S);
    if (working && stage && stage.kind === 'scan') {   // a sweeping scan line across the target
      var ph = (tt * 0.9) % 2, yy = sy - b + (ph < 1 ? ph : 2 - ph) * 2 * b, ww = Math.sqrt(Math.max(0, b * b - Math.pow(yy - sy, 2))) * 0.95;
      g.strokeStyle = 'rgba(140,255,200,0.55)'; g.lineWidth = 2; g.beginPath(); g.moveTo(sx - ww, yy); g.lineTo(sx + ww, yy); g.stroke();
      g.strokeStyle = 'rgba(140,255,200,0.18)'; g.lineWidth = 7; g.stroke();
    }
    g.fillStyle = 'rgba(153,204,255,0.9)'; g.font = Math.round(clamp(W / 70, 12, 20)) + 'px sans-serif'; g.textAlign = 'center';
    var lbl = p.name.toUpperCase() + '  •  ' + Math.round(Math.hypot(p.x - ship.x, p.y - ship.y));
    if (working) { g.fillStyle = 'rgba(160,255,210,0.95)'; lbl += '  •  ' + (stage && stage.kind === 'dock' ? 'DOCKING ' : 'SCANNING ') + Math.round(ms.progress * 100) + '%'; }
    g.fillText(lbl, sx, sy - b - 10);
  }

  function drawOverlays(t, tn) {
    // sonar rings while hunting a hidden signal
    for (var i = 0; i < rings.length; i++) {
      var u = (tn - rings[i].born) / 1.9;
      g.strokeStyle = 'rgba(150,255,200,' + ((1 - u) * 0.35).toFixed(2) + ')'; g.lineWidth = 2; g.beginPath(); g.ellipse(CX, CY, u * W * 0.5, u * H * 0.34, 0, 0, 7); g.stroke();
    }
    // lightning
    for (var b = 0; b < bolts.length; b++) {
      var bo = bolts[b], a = 1 - (tn - bo.born) / 0.22;
      g.strokeStyle = 'rgba(220,200,255,' + a.toFixed(2) + ')'; g.lineWidth = 2.4; g.beginPath(); bo.pts.forEach(function (p, k) { if (k) g.lineTo(p[0], p[1]); else g.moveTo(p[0], p[1]); }); g.stroke();
      g.strokeStyle = 'rgba(160,120,255,' + (a * 0.35).toFixed(2) + ')'; g.lineWidth = 8; g.stroke();
    }
    // ion storm haze
    if (info && info.flavor === 'storm' && status === 'active') {
      var sg = g.createLinearGradient(0, 0, W, H); sg.addColorStop(0, 'rgba(120,60,170,' + (0.10 + 0.04 * Math.sin(t * 0.7)).toFixed(3) + ')'); sg.addColorStop(1, 'rgba(255,150,70,0.06)');
      g.fillStyle = sg; g.fillRect(0, 0, W, H);
    }
    // inside a nebula: fog
    if (S && S.sensor && S.sensor.nebula) { g.fillStyle = 'rgba(70,60,130,0.22)'; g.fillRect(0, 0, W, H); }
    // flashes
    if (flashBlue > 0.02) { var fb = g.createRadialGradient(CX, CY, H * 0.25, CX, CY, Math.hypot(W, H) * 0.55); fb.addColorStop(0, 'rgba(90,150,255,0)'); fb.addColorStop(1, 'rgba(90,150,255,' + (flashBlue * 0.55).toFixed(2) + ')'); g.fillStyle = fb; g.fillRect(0, 0, W, H); }
    if (flashRed > 0.02) { var fr = g.createRadialGradient(CX, CY, H * 0.2, CX, CY, Math.hypot(W, H) * 0.55); fr.addColorStop(0, 'rgba(255,40,30,' + (flashRed * 0.12).toFixed(2) + ')'); fr.addColorStop(1, 'rgba(255,40,30,' + (flashRed * 0.7).toFixed(2) + ')'); g.fillStyle = fr; g.fillRect(0, 0, W, H); }
    if (flashWhite > 0.02) { g.fillStyle = 'rgba(235,225,255,' + clamp(flashWhite, 0, 1).toFixed(2) + ')'; g.fillRect(0, 0, W, H); }
    // a failing ship: the picture breaks up and goes dark
    if (lossAt) {
      var lt = t - lossAt, fl = Math.random() < clamp(lt * 0.25, 0.05, 0.6);
      if (fl) { g.fillStyle = 'rgba(255,255,255,' + (Math.random() * 0.1).toFixed(2) + ')'; var yy = Math.random() * H; g.fillRect(0, yy, W, 2 + Math.random() * 10); }
      g.fillStyle = 'rgba(160,20,20,' + clamp(lt * 0.06, 0, 0.18).toFixed(2) + ')'; g.fillRect(0, 0, W, H);
      g.fillStyle = 'rgba(0,0,0,' + clamp((lt - 2.2) / 2.2, 0, 0.78).toFixed(2) + ')'; g.fillRect(0, 0, W, H);
    }
    // camera cut: a burst of static
    if (cam.cutT > 0) {
      var cu = cam.cutT / 0.3;
      for (var n = 0; n < 24; n++) { g.fillStyle = 'rgba(255,255,255,' + (Math.random() * 0.45 * cu).toFixed(2) + ')'; g.fillRect(0, Math.random() * H, W, 1 + Math.random() * 7); }
    }
    g.drawImage(vignette, 0, 0);
    g.fillStyle = g.createPattern(scan, 'repeat'); g.fillRect(0, 0, W, H);
  }

  function draw(t) {
    var tn = now();
    g.setTransform(1, 0, 0, 1, 0, 0);
    drawBackground(t);
    if (!S || !ship.ready) {
      g.fillStyle = 'rgba(255,204,153,0.7)'; g.font = Math.round(H * 0.035) + 'px sans-serif'; g.textAlign = 'center'; g.fillText('WAITING FOR THE SHIP’S COMPUTER', CX, CY);
      return;
    }
    // screen shake moves the whole picture
    var sk = shake * Math.min(W, H) * 0.012;
    g.save(); if (sk > 0.2) g.translate((Math.random() - 0.5) * sk * 2, (Math.random() - 0.5) * sk * 2);
    var items = [];
    drawPois(items, t);
    for (var id in E) { var e = E[id], c = toCam(e.x, e.y); if (c.z > NEAR) (function (e, c) { items.push({ z: c.z, fn: function () { drawEnemy(e, c, tn); } }); })(e, c); }
    for (var q in TQ) { var o = TQ[q], tc = toCam(o.x, o.y); if (tc.z > NEAR) (function (o, tc) { items.push({ z: tc.z, fn: function () { drawTorp(o, tc, tn); } }); })(o, tc); }
    items.sort(function (a, b) { return b.z - a.z; });
    drawDust();
    for (var k = 0; k < items.length; k++) items[k].fn();
    drawBeams(t, tn);
    drawEffects(t, tn);
    drawMarkers();
    g.restore();
    drawOverlays(t, tn);
  }

  var errored = false;
  function frame() {
    var t = now(), dt = Math.min(0.05, t - last); last = t;
    try { update(dt, t); draw(t); }
    catch (e) { if (!errored) { errored = true; console.error('viewer frame error', e); } }
    requestAnimationFrame(frame);
  }
  resize();
  requestAnimationFrame(frame);

  // ------------------------------------------------------------------ keys and sound
  if (window.Music) {
    window.Music.attach('viewer', { button: false });
    var first = true;
    window.Music.onChange(function (s) {
      if (s.waiting) toast('Click the screen once to start the sound', true);
      else if (first && s.level > 0) { toast('M music  •  S effects  •  H frame  •  F fullscreen'); }
      else toast('Music: ' + s.name);
      if (!s.waiting) first = false;
    });
  }
  window.addEventListener('keydown', function (e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    var k = e.key.toLowerCase();
    if (k === 's') { fxOn = !fxOn; try { localStorage.setItem('defiant.viewer.fx', fxOn ? '1' : '0'); } catch (x) {} toast('Sound effects: ' + (fxOn ? 'on' : 'off')); }
    else if (k === 'h') { hudOn = !hudOn; document.body.classList.toggle('nohud', !hudOn); try { localStorage.setItem('defiant.viewer.hud', hudOn ? '1' : '0'); } catch (x) {} toast('Status frame: ' + (hudOn ? 'on' : 'hidden')); }
    else if (k === 'f') { var d = document.documentElement; if (document.fullscreenElement) document.exitFullscreen(); else if (d.requestFullscreen) d.requestFullscreen(); }
  });
})();
