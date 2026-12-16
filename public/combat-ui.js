/*
 * Combat helpers shared by the bridge, engineering and tactical screens: firing arcs, who we can hit,
 * what to tell the pilot, how each enemy type is drawn.
 *
 *   CombatUI.rel(ship, e)                     bearing of e relative to our bow, -180..180 (+ = starboard)
 *   CombatUI.problem(world, ship, e, weapon)  null | 'range' | 'arc'      (mirrors the server's rules)
 *   CombatUI.pick(m, world, weapon)           { e, d, rel, problem } for the selected target, else the nearest we can hit
 *   CombatUI.turnHint(world, rel, weapon)     { deg, dir } the pilot could turn to bring it into the arc, or null
 *   CombatUI.hintText(...)                    "turn 25° to port"
 *   CombatUI.drawArcs(ctx, x, y, sc, rad, world, alpha)
 *   CombatUI.drawEnemy(ctx, e, x, y, opts)    opts: { sc, size, selected, bars, label }
 *   CombatUI.denyText(world, m)               message for a fireDenied
 */
(function () {
  function norm(a) { return ((a % 360) + 360) % 360; }
  function diff(from, to) { return ((to - from + 540) % 360) - 180; }

  var TYPES = {
    raider:      { col: '#cc6666', lab: '#ee9999' },
    interceptor: { col: '#e0709a', lab: '#f0a0c0' },
    warden:      { col: '#aa66cc', lab: '#cc99ee' },
    drone:       { col: '#66bbaa', lab: '#99ddcc' }
  };

  function rel(ship, e) {
    var brg = norm(Math.atan2(e.x - ship.x, -(e.y - ship.y)) * 180 / Math.PI);
    return diff(ship.heading, brg);
  }

  function problem(world, ship, e, weapon) {
    var d = Math.hypot(e.x - ship.x, e.y - ship.y), r = Math.abs(rel(ship, e)), a = world.arcs || { on: false };
    if (weapon === 'torpedo') {
      if (d > world.torpRange) return 'range';
      if (a.on && r > a.torp && r < 180 - a.torp) return 'arc';
    } else {
      if (d > world.phaserRange) return 'range';
      if (a.on && r > a.phaser) return 'arc';
    }
    return null;
  }

  // The selected target wins, even if we cannot hit it, so the panel can say why. Otherwise the nearest ship this weapon can hit.
  function pick(m, world, weapon) {
    var c = m.combat;
    if (!c || !c.enemies.length) return null;
    var list = c.enemies.map(function (e) { return { e: e, d: Math.hypot(e.x - m.ship.x, e.y - m.ship.y) }; })
      .sort(function (a, b) { return a.d - b.d; });
    var chosen = null, selected = false;
    if (c.target) { chosen = list.filter(function (o) { return o.e.id === c.target; })[0] || null; selected = !!chosen; }
    if (!chosen) chosen = list.filter(function (o) { return !problem(world, m.ship, o.e, weapon); })[0] || list[0];
    chosen.rel = rel(m.ship, chosen.e);
    chosen.problem = problem(world, m.ship, chosen.e, weapon);
    chosen.selected = selected;
    return chosen;
  }

  // How far the pilot has to swing the bow to bring a bearing into the arc (a few degrees of margin so it does not twitch at the edge).
  function turnHint(world, r, weapon) {
    var a = world.arcs || { on: false };
    if (!a.on) return null;
    var ar = Math.abs(r), sgn = r >= 0 ? 1 : -1, need, away = false;
    if (weapon === 'torpedo') {
      if (ar <= a.torp || ar >= 180 - a.torp) return null;
      var toFwd = ar - a.torp, toAft = (180 - a.torp) - ar;
      if (toFwd <= toAft) need = toFwd; else { need = toAft; away = true; }
    } else {
      if (ar <= a.phaser) return null;
      need = ar - a.phaser;
    }
    need = Math.ceil(need + 5);
    var toward = away ? -sgn : sgn;
    return { deg: need, dir: toward > 0 ? 'starboard' : 'port' };
  }
  function hintText(world, r, weapon) {
    var h = turnHint(world, r, weapon);
    return h ? 'turn ' + h.deg + '° to ' + h.dir : '';
  }

  // Phaser arc (wide, faint) and torpedo tubes (forward and aft cones) around our heading.
  function drawArcs(ctx, x, y, sc, rad, world, alpha) {
    var a = world.arcs;
    if (!a || !a.on) return;
    var al = alpha === undefined ? 1 : alpha;
    function wedge(half, range, fill, stroke, centre) {
      var r = range * sc, c = rad + centre - Math.PI / 2, h = half * Math.PI / 180;
      ctx.beginPath(); ctx.moveTo(x, y); ctx.arc(x, y, r, c - h, c + h); ctx.closePath();
      ctx.fillStyle = fill; ctx.fill(); ctx.strokeStyle = stroke; ctx.setLineDash([]); ctx.stroke();
    }
    ctx.save();
    ctx.lineWidth = 1;
    wedge(a.phaser, world.phaserRange, 'rgba(153,204,255,' + 0.07 * al + ')', 'rgba(153,204,255,' + 0.38 * al + ')', 0);
    wedge(a.torp, world.torpRange, 'rgba(255,153,0,' + 0.06 * al + ')', 'rgba(255,153,0,' + 0.3 * al + ')', 0);
    wedge(a.torp, world.torpRange, 'rgba(255,153,0,' + 0.06 * al + ')', 'rgba(255,153,0,' + 0.3 * al + ')', Math.PI);
    ctx.restore();
  }

  function shape(ctx, type, s) {
    ctx.beginPath();
    if (type === 'interceptor') {            // slim dart
      ctx.moveTo(0, -13 * s); ctx.lineTo(5 * s, 6 * s); ctx.lineTo(0, 3 * s); ctx.lineTo(-5 * s, 6 * s);
    } else if (type === 'warden') {          // broad, blocky hull with a prow
      ctx.moveTo(0, -11 * s); ctx.lineTo(8 * s, -4 * s); ctx.lineTo(13 * s, 9 * s); ctx.lineTo(0, 5 * s); ctx.lineTo(-13 * s, 9 * s); ctx.lineTo(-8 * s, -4 * s);
    } else if (type === 'drone') {           // small diamond
      ctx.moveTo(0, -9 * s); ctx.lineTo(7 * s, 0); ctx.lineTo(0, 9 * s); ctx.lineTo(-7 * s, 0);
    } else {                                 // raider arrowhead
      ctx.moveTo(0, -12 * s); ctx.lineTo(10 * s, 8 * s); ctx.lineTo(0, 3 * s); ctx.lineTo(-10 * s, 8 * s);
    }
    ctx.closePath();
  }

  function drawEnemy(ctx, e, x, y, o) {
    o = o || {};
    var T = TYPES[e.type] || TYPES.raider, s = o.size || 1;
    ctx.save(); ctx.translate(x, y); ctx.rotate(e.heading * Math.PI / 180);
    ctx.fillStyle = T.col; shape(ctx, e.type, s); ctx.fill();
    ctx.restore();
    if (o.selected) {                         // target brackets
      var b = 17 * s, k = 6;
      ctx.save(); ctx.strokeStyle = '#ffcc66'; ctx.lineWidth = 2;
      [[-1, -1], [1, -1], [1, 1], [-1, 1]].forEach(function (q) {
        ctx.beginPath(); ctx.moveTo(x + q[0] * b, y + q[1] * (b - k)); ctx.lineTo(x + q[0] * b, y + q[1] * b); ctx.lineTo(x + q[0] * (b - k), y + q[1] * b); ctx.stroke();
      });
      ctx.restore();
    }
    if (o.label !== false) {
      ctx.font = (o.font || 12) + 'px sans-serif'; ctx.textAlign = 'center'; ctx.fillStyle = T.lab;
      ctx.fillText(e.name.toUpperCase(), x, y - 26 * s);
    }
    var bw = o.bw || 54, top = y - 22 * s;
    ctx.fillStyle = '#2a1818'; ctx.fillRect(x - bw / 2, top, bw, 4); ctx.fillRect(x - bw / 2, top + 5, bw, 4);
    ctx.fillStyle = '#99ccff'; ctx.fillRect(x - bw / 2, top, bw * e.shield / e.shieldMax, 4);
    ctx.fillStyle = '#ff9900'; ctx.fillRect(x - bw / 2, top + 5, bw * e.hull / e.hullMax, 4);
  }

  function denyText(world, m) {
    var map = {
      range: 'Out of range', charge: 'Capacitors still charging', reload: 'Tube reloading', stock: 'Out of torpedoes',
      offline: 'Weapons offline: engineering has to repair them', notarget: 'No target', notorp: 'No torpedo in point-defense range'
    };
    if (m.reason === 'arc') {
      var h = typeof m.rel === 'number' ? hintText(world, m.rel, m.weapon) : '';
      var side = typeof m.rel === 'number' ? (Math.abs(m.rel) > 135 ? 'astern' : Math.abs(m.rel) > 45 ? (m.rel > 0 ? 'to starboard' : 'to port') : 'ahead') : '';
      return 'Target is ' + (side || 'outside our arc') + ', outside the ' + (m.weapon === 'torpedo' ? 'torpedo' : 'phaser') + ' arc' + (h ? ': tell the pilot to ' + h : '');
    }
    return map[m.reason];
  }

  window.CombatUI = { rel: rel, problem: problem, pick: pick, turnHint: turnHint, hintText: hintText, drawArcs: drawArcs, drawEnemy: drawEnemy, denyText: denyText, colors: TYPES };
})();
