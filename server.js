'use strict';
/*
 * DEFIANT LAN - game server (v0.1: map movement, fog of war, points of interest)
 *
 * The server owns ALL game state. Stations (browser pages) only send inputs
 * and render what the server tells them. That keeps old laptops cheap and
 * makes reconnects trivial: a station that drops just says hello again and
 * gets the whole picture back.
 *
 * Coordinates: world is WORLD x WORLD units, origin top-left, +y is south.
 * Heading: degrees, 0 = north (up), clockwise.
 */

const path = require('path');
const os = require('os');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');

// ---------------------------------------------------------------- tuning
const PORT = Number(process.env.PORT) || 3000;
const TICK_HZ = 10;
const SIM_SPEED = Number(process.env.SIM_SPEED) || 1;   // >1 fast-forwards the simulation (bot playtests only)
const DT = SIM_SPEED / TICK_HZ;                         // simulated seconds per tick

const WORLD = 2400;          // map is WORLD x WORLD units
const CELL = 40;             // fog-of-war cell size
const GRID = WORLD / CELL;   // cells per side
const MAX_SPEED = 16;        // units/sec at full impulse, full engine power
const ACCEL = 6;             // units/sec^2
const TURN_RATE = 50;        // deg/sec at full engine power
const BASE_SENSOR = 240;     // sensor radius in units at full sensor power
const POWER_BUDGET = 250;    // engines + sensors + weapons + shields may not exceed this (raising one squeezes the biggest of the others)
const NEBULA_SENSOR_FACTOR = 0.4;

// ---------------------------------------------------------------- the map
// Handwritten on purpose: a small map with things worth finding beats a big empty one.
const BASE_POIS = [
  { id: 'sb74',   type: 'starbase',  name: 'Starbase 74',          x: 300,  y: 2100, r: 40,  desc: 'Federation outpost. Home port.' },
  { id: 'calder', type: 'nebula',    name: 'Calder Veil',          x: 1000, y: 1500, r: 230, desc: 'Dense ionized gas. Sensor range sharply reduced inside.' },
  { id: 'dross',  type: 'asteroids', name: 'Dross Belt',           x: 1900, y: 1500, r: 300, desc: 'Dense asteroid field. Navigate with care.' },
  { id: 'pathf',  type: 'derelict',  name: 'Wreck of the Pathfinder', x: 1700, y: 1950, r: 30, desc: 'Cold hull, no life signs. Something broke her.' },
  { id: 'ixa',    type: 'nebula',    name: 'Shroud of Ixa',        x: 600,  y: 800,  r: 190, desc: 'Cold, dark nebula. Sensors struggle in here.' },
  { id: 'rift',   type: 'anomaly',   name: 'Subspace Rift',        x: 1300, y: 700,  r: 60,  desc: 'Unstable spatial fold. Readings are nonsense.' },
  { id: 'kessar', type: 'planet',    name: 'Kessar IV',            x: 2000, y: 1000, r: 70,  desc: 'Class M world. Faint artificial signals from the surface.' },
  { id: 'beacon', type: 'beacon',    name: 'Silent Beacon',        x: 2150, y: 300,  r: 25,  desc: 'Automated transmitter at the edge of charted space.' },
];

const POIS = BASE_POIS.slice();      // base map plus whatever the chosen mission adds (rebuilt in newGame)

const TYPE_LABEL = {
  starbase: 'starbase', nebula: 'nebula', asteroids: 'asteroid field', derelict: 'derelict vessel',
  anomaly: 'spatial anomaly', planet: 'planet', beacon: 'beacon',
};

// ---------------------------------------------------------------- game state
const state = {
  time: 0,                                         // seconds of simulated time
  ship: { x: 360, y: 2040, heading: 20, speed: 0 },
  helm: { targetHeading: 20, throttle: 0 },        // throttle 0..1
  power: { engines: 75, sensors: 75, weapons: 50, shields: 50 },   // percent each, total <= POWER_BUDGET
  revealed: new Uint8Array(GRID * GRID),
  discovered: new Set(),
  log: [],
  inNebula: false,
  lastEdgeWarn: -999,
  systems: { engines: 'ok', sensors: 'ok', weapons: 'ok', shields: 'ok' },   // ok | damaged | offline
  shield: 60,                                      // shield points (max SHIELD_MAX); absorbs torpedo hits before anything breaks
  lastShieldHit: -999,
  combat: null,                                    // filled in by newGame()
  tasks: [],                                       // active repair tasks
  nextTaskId: 0,                                   // never reset: task ids stay unique across restarts
  eventCountdown: 60,                              // seconds of "danger time" until the next hit
  hull: 100,                                       // percent; offline systems bleed it, 0 = ship lost
  mission: null,                                   // filled in by newGame()
  difficulty: 'normal',                            // easy | normal | hard; chosen at the briefing, survives restarts
  missionId: 'silent-beacon',                      // chosen at the briefing, survives restarts
};

// ---------------------------------------------------------------- helpers
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const norm = (a) => ((a % 360) + 360) % 360;
const angleDiff = (from, to) => ((to - from + 540) % 360) - 180; // shortest signed turn
const r1 = (v) => Math.round(v * 10) / 10;

// ---------------------------------------------------------------- damage & repair
const CREW = clamp(Math.round(Number(process.env.CREW) || 2), 1, 3);   // players aboard: tunes pacing
const EVENT_SCALE = Number(process.env.EVENT_SCALE) || 1;               // <1 = hits come faster (testing)
const DEBUG = !!process.env.DEBUG;
const CREW_CFG = {
  1: { interval: [75, 110], deadline: 100, maxActive: 1 },  // solo: slower pace, more time to run
  2: { interval: [55, 85], deadline: 75, maxActive: 1 },
  3: { interval: [40, 65], deadline: 60, maxActive: 2 },
}[CREW];
const SYSTEMS = ['engines', 'sensors', 'weapons', 'shields'];
const AMBIENT_SYSTEMS = ['engines', 'sensors'];            // random bumps in the night only hit these; combat hits can hit anything
const EFFICIENCY = { ok: 1, damaged: 0.5, offline: 0 };   // fraction of allocated power that actually works
// Repair puzzles (see engineering.html). Each system draws from its own three, so a shield hit feels different from an engine hit.
//   align     three hidden emitter settings, found by the combined resonance reading
//   sequence  repeat a pattern of pads (memory)
//   freq      tune a wave until it overlays the target (visual matching)
//   wires     connect five conduits to their matching terminals (spatial)
//   purge     vent plasma to hold a pressure gauge in the green band (timing)
const TASK_TYPES = ['align', 'sequence', 'freq', 'wires', 'purge'];
const TASKS_FOR = {
  engines: ['purge', 'align', 'sequence'],
  sensors: ['freq', 'align', 'wires'],
  weapons: ['wires', 'sequence', 'align'],
  shields: ['freq', 'sequence', 'purge'],
};
const HIT_TEXT = [
  'Plasma surge in the {sys} relays.',
  'Subspace shockwave overloads the {sys} grid.',
  'Micrometeoroid impact on the {sys} trunk line.',
  'Coolant leak near the {sys} junction.',
];
const ASTEROID_HIT_TEXT = [
  'Asteroid strike on the {sys} housing!',
  'Rock fragments shred the {sys} conduits!',
];
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// ---------------------------------------------------------------- mission
// Three objectives, in order: scan the wreck, download the beacon, bring it home.
// Lose by running out the clock or by letting the hull bleed out.
const MISSION_SECONDS_ENV = Number(process.env.MISSION_MINUTES) ? Math.round(Number(process.env.MISSION_MINUTES) * 60) : 0;   // testing: overrides every mission's clock
const SCAN_SECONDS = Number(process.env.SCAN_SECONDS) || 30;   // scan time at 100% sensor power
const SCAN_RANGE = 120;        // units from the target
const SCAN_MAX_SPEED = 6;      // must slow down to scan
const DOCK_RANGE = 70;
const DOCK_MAX_SPEED = 2;
const DOCK_SECONDS = 3;
const HULL_DRAIN = 0.4;        // % per second, per offline system
const ASTEROID_HULL_HIT = 5;   // % lost when a hit lands inside the asteroid field

// Difficulty scales the crew-size pacing: how often hits land, how long you get to repair, how fast offline systems bleed hull.
const DIFFS = {
  easy:   { label: 'Easy',   interval: 1.4,  deadline: 1.5,  drain: 0.6, fire: 1.4, torpDmg: 24, salvo: 1 },
  normal: { label: 'Normal', interval: 1,    deadline: 1,    drain: 1,   fire: 1,   torpDmg: 30, salvo: 1 },
  hard:   { label: 'Hard',   interval: 0.75, deadline: 0.75, drain: 1.3, fire: 1.2, torpDmg: 36, salvo: 2 },
};
if (DIFFS[process.env.DIFFICULTY]) state.difficulty = process.env.DIFFICULTY;
function pace() {
  const d = DIFFS[state.difficulty];
  return {
    interval: CREW_CFG.interval.map((v) => v * d.interval),
    deadline: CREW_CFG.deadline * d.deadline,
    drain: HULL_DRAIN * d.drain,
    maxActive: MISSION.maxActive || CREW_CFG.maxActive,
  };
}
const RAIDER_FIRE_EVERY = [6, 9];   // seconds between raider torpedoes on Normal (see the combat section)
const PRESENCE_SECONDS = Number(process.env.PRESENCE_SECONDS) || 15;   // how long an engineering station counts as "manned" after the last touch

const poiById = (id) => POIS.find((p) => p.id === id);
const sectorOf = (p) => ({ col: Math.floor(p.x / 200), row: Math.floor(p.y / 200) });   // matches the bridge's A-L / 1-12 grid
const sectorLabel = (p) => { const s = sectorOf(p); return String.fromCharCode(65 + s.col) + '-' + (s.row + 1); };

// ---- the missions. Each one is standalone: its own start, clock, extra map objects, pacing tweaks and orders.
// Stage kinds:  scan (fly to a target, slow down, hold sensors on it)   combat (waves; default WAVES unless the stage has its own)
//               dock (get close, nearly stop, hold)
// Stage options: scanMul (scan time multiplier)  dockSeconds  range (scan/dock range override)
//               hidden {id,name,type,desc,r,spots}  the target is placed at a random spot each run and never shown on the sector map:
//                    the bridge gets a signal-strength reading instead (hot/cold)
// Mission options: start, seconds, hitRate (ambient damage rate multiplier), ambient (systems ambient hits may break), sensorMul
const MISSIONS = [
  {
    id: 'silent-beacon', name: 'Operation Silent Beacon', tagline: 'Investigate a lure at the edge of charted space', tags: ['Scans', 'Ambush'],
    seconds: 1200,
    briefing: 'Three weeks ago the USS Pathfinder went silent at the edge of charted space. This morning an unregistered beacon in the same region began broadcasting her recall code. Starfleet wants answers, and the window to get them is closing. Whoever set that beacon may still be listening.',
    outro: { won: 'The Defiant is home, and the Silent Beacon’s data is in Starfleet’s hands.', hull: 'The hull gave out with systems still offline. Faster repairs would have saved her.', time: 'The window closed before the data got home. Starfleet has recalled the Defiant.' },
    stages: [
      { poi: 'pathf',  kind: 'scan', title: 'Scan the wreck of the USS Pathfinder',
        done: 'Pathfinder scan complete. Her logs show she answered a distress call from the north-east and never came back.' },
      { poi: 'beacon', kind: 'scan', title: 'Download the Silent Beacon data log',
        done: 'Beacon log downloaded. The transmission was a lure, and Pathfinder was not its first victim. Bring the data home.' },
      { poi: null,     kind: 'combat', title: 'Destroy the hostile ships',
        done: 'Hostiles destroyed. The way home is clear.' },
      { poi: 'sb74',   kind: 'dock', title: 'Return to Starbase 74 and dock', done: '' },
    ],
  },
  {
    id: 'stormfront', flavor: 'storm', name: 'Stormfront', tagline: 'Run an ion storm to rescue a cut-off colony', tags: ['Repairs', 'Racing the clock'],
    seconds: 420, hitRate: 2.6, maxActive: 2, ambient: ['engines', 'sensors', 'weapons', 'shields'], sensorMul: 0.8,
    briefing: 'An ion storm has swallowed the Kessar sector. The colony on Kessar IV is cut off, its transporters are down, and a medical team is waiting in the landing bay with the sickest patients. The Defiant is fast and has the best engineers in the fleet. Run the storm, take the evacuees aboard, and get them back to Starbase 74 before the front closes the lane. The storm will batter every system the whole way. Expect damage, and expect to be repairing while you fly.',
    outro: { won: 'The patients are in sickbay at Starbase 74, and the doctor has not stopped thanking you. The engineers have not stopped swearing.', hull: 'The storm won. The Defiant broke up with the evacuees still aboard.', time: 'The lane closed behind the storm front. The colony will have to wait for a ship that was never going to come in time.' },
    stages: [
      { poi: 'kessar', kind: 'dock', title: 'Reach Kessar IV and take the evacuees aboard', dockSeconds: 8, range: 120,
        done: 'Evacuees aboard: eleven patients and a very tired doctor. Now get them home through the same storm.' },
      { poi: 'sb74',   kind: 'dock', title: 'Run the storm back to Starbase 74 and dock', done: '' },
    ],
  },
  {
    id: 'kessar-defense', name: 'Kessar Defense', tagline: 'Hold a colony against a raiding squadron', tags: ['Combat', 'Waves'],
    seconds: 960,
    briefing: 'A raiding squadron is closing on Kessar IV and the colony’s planetary shields are failing. The Defiant is the only ship in range. Get there, link up with the colony’s defense grid, and break the raid. This is a straight fight: more ships than you would like, arriving in waves. Shields up, weapons hot, and keep the engineer busy.',
    outro: { won: 'The raid is broken and Kessar IV is still standing. The colonists are already rebuilding their shield grid.', hull: 'The Defiant was lost defending the colony. The raiders did not stop.', time: 'The colony fell before the raid could be broken. Starfleet has recalled the Defiant.' },
    stages: [
      { poi: 'kessar', kind: 'scan', title: 'Reach Kessar IV and link up with the defense grid', scanMul: 0.5, range: 140,
        done: 'Defense grid linked. Raiders are dropping out of warp to the north-east. All hands to battle stations!' },
      { poi: null,     kind: 'combat', title: 'Break the raid on Kessar IV',
        waves: {
          easy:   [['raider', 0], ['raider', 50], ['interceptor', 90]],
          normal: [['raider', 0], ['interceptor', 30], ['raider', 80], ['interceptor', 125]],
          hard:   [['raider', 0], ['interceptor', 20], ['raider', 55], ['interceptor', 90], ['warden', 110]],
        },
        done: 'The last raider breaks apart. The colony is safe, and the colonists are calling for the wounded to be taken aboard.' },
      { poi: 'kessar', kind: 'dock', title: 'Enter orbit and take the wounded aboard', dockSeconds: 6, range: 120, done: '' },
    ],
  },
  {
    id: 'ghost-signal', flavor: 'ghost', name: 'Ghost Signal', tagline: 'Hunt a transmitter nobody wants found', tags: ['Exploration', 'Search'],
    seconds: 960, sensorMul: 1,
    briefing: 'A repeating signal is coming from somewhere in the northern sectors, in a dialect no one aboard can read. Sensors give a strength reading but no bearing: the stronger it gets, the closer you are. Follow it, find the transmitter, scan it, and see what it is hiding. The source changes every time you fly this mission. Whoever is broadcasting may not want to be found.',
    outro: { won: 'The signal is mapped and the listening post is silent. Starfleet will be reading its logs for a month.', hull: 'The Defiant was lost in the dark, chasing a signal. The listening post is still broadcasting.', time: 'The trail went cold. The signal is still out there, and so are the people sending it.' },
    stages: [
      { kind: 'scan', title: 'Find and scan the source of the signal', scanMul: 0.7, range: 110,
        hidden: { id: 'ghost-relay', name: 'Drifting Relay', type: 'derelict', desc: 'A hull-less transmitter, tumbling slowly. Its carrier wave points further east.', r: 22, spots: [[500, 650], [760, 520], [420, 1000], [900, 980]] },
        done: 'First transmitter scanned. It is a decoy relaying a second signal from further north-east. Follow the new carrier wave.' },
      { kind: 'scan', title: 'Trace the carrier wave to its source', scanMul: 0.7, range: 110,
        hidden: { id: 'ghost-post', name: 'Cloaked Listening Post', type: 'beacon', desc: 'A cloaked installation. Its guardians are waking up.', r: 25, spots: [[1500, 300], [1250, 450], [1650, 650], [1100, 1150]] },
        done: 'The second source is a cloaked listening post, and its guardians have noticed us. Battle stations!' },
      { kind: 'combat', title: 'Destroy the listening post’s guardians',
        waves: {
          easy:   [['interceptor', 0]],
          normal: [['interceptor', 0], ['interceptor', 8]],
          hard:   [['interceptor', 0], ['interceptor', 8], ['raider', 25]],
        },
        done: 'Guardians destroyed. The listening post has gone dark. Take its logs home.' },
      { poi: 'sb74', kind: 'dock', title: 'Return to Starbase 74 and dock', done: '' },
    ],
  },
  {
    id: 'shakedown', name: 'Shakedown Cruise', tagline: 'Free play: no clock, no pressure. Learn the stations, then explore', tags: ['Tutorial', 'Free roam'],
    untimed: true, calm: true, seconds: 0, sensorMul: 1.15,
    // extra map objects for this mission (the base chart is always there too)
    pois: [
      { id: 'buoy', type: 'beacon', name: 'Training Buoy', x: 470, y: 1915, r: 20, desc: 'A navigation buoy anchored for helm practice.' },
      { id: 'hulk', type: 'derelict', name: 'Test Hulk', x: 710, y: 1640, r: 24, desc: 'A decommissioned hull towed out here for sensor practice.' },
    ],
    briefing: 'Nothing is chasing you today. There is no clock, nothing can sink the ship, and nobody is keeping score. Five short lessons teach each station in turn, then the whole sector is yours. Every station gets coaching tips, and the captain can skip a lesson with N. Dock at Starbase 74 whenever you want to call it a day.',
    outro: { won: 'Shakedown complete. The Defiant is tied up at Starbase 74, and the crew knows which end of her is which.' },
    stages: [
      { poi: 'buoy', kind: 'dock', title: 'Fly to the buoy and stop beside it', range: 60, dockSeconds: 3, lesson: 'Helm',
        coach: {
          bridge: 'Steer with A / D or the arrow keys (Shift = fine) or click the map to set a course. W / S change impulse, X stops dead. Get within 60 units of the buoy and slow to 2 or less.',
          engineering: 'Engine power sets top speed and turn rate. Nudge the Engines slider while the bridge flies and watch what changes.',
          tactical: 'Nothing to shoot yet. On the radar, the blue cone is the phaser arc and the two orange wedges are the torpedo tubes.',
        },
        done: 'Nicely flown. Lesson 2: power.' },
      { kind: 'power', system: 'sensors', min: 90, hold: 3, title: 'Give the sensors 90% power', lesson: 'Power',
        coach: {
          bridge: 'Engineering is rebalancing power. Sensors set how far you see and how fast scans run, but the reactor budget is shared, so something else loses power. Watch the engine readout.',
          engineering: 'Drag Sensors up to 90% and hold it a few seconds. The budget is shared, so the biggest other system pays for it.',
          tactical: 'Your sliders are weapons and shields only. All four systems share one reactor budget.',
        },
        done: 'Sensors at full tilt. Lesson 3: scanning.' },
      { poi: 'hulk', kind: 'scan', title: 'Scan the Test Hulk', scanMul: 0.5, range: 100, lesson: 'Sensors',
        coach: {
          bridge: 'The hulk is not on your map yet: fly to the sector in the objective and sensors will find it. To scan, get within 100 units, slow to 6 or less and hold.',
          engineering: 'More sensor power scans faster and sees further. Drop it to nothing and the scan stalls.',
          tactical: 'Sensor range is the dim ring on the bridge map. Anything inside it gets charted.',
        },
        done: 'Scan complete: a retired survey hull, stripped for parts. Lesson 4: repairs.' },
      { kind: 'drill', system: 'weapons', puzzle: 'sequence', title: 'Fix a simulated weapons fault', lesson: 'Repairs',
        coach: {
          bridge: 'A simulated fault is on the weapons array. In a real mission the klaxon sounds and the engineer runs for it while you keep flying. Today there is no clock.',
          engineering: 'A repair is open below. Watch the pads light up and repeat the pattern; a mistake just replays it. Take your time.',
          tactical: 'A damaged system runs at half power. Weapons stay at half until engineering fixes them.',
        },
        done: 'Weapons array repaired. Lesson 5: target practice.' },
      { kind: 'combat', title: 'Destroy the target drones', lesson: 'Weapons',
        waves: { easy: [['drone', 0], ['drone', 25]], normal: [['drone', 0], ['drone', 25]], hard: [['drone', 0], ['drone', 25]] },
        coach: {
          bridge: 'Phasers cover 100\u00b0 either side of the bow, torpedo tubes 45\u00b0 fore and aft. Turn so the drone sits inside an arc, and keep moving.',
          engineering: 'Weapons power speeds phaser recharge and tube reload. With no tactical station this screen fires: Tab target, Q phaser, E torpedo, R point defense.',
          tactical: 'Tab picks a target (C releases). Q phasers, E torpedo, R shoots down an incoming torpedo. Drones throw harmless practice rounds so you can learn to dodge.',
        },
        done: 'Both drones are scrap. That is the lot: the sector is yours.' },
      { poi: 'sb74', kind: 'dock', title: 'Explore, then dock at Starbase 74 when done', roam: true, lesson: 'Free roam',
        coach: {
          bridge: 'Try the Calder Veil nebula, the Dross Belt, the Shroud of Ixa, the Subspace Rift, Kessar IV, the Silent Beacon and the Pathfinder wreck. Z switches map views.',
          engineering: 'Now and then the ship throws a practice fault. They never have a deadline and never cost anything. Fix them when you like.',
          tactical: 'Nothing hostile out here. A good time to practise reading the radar plot.',
        },
        done: '' },
    ],
  },
];
const missionById = (id) => MISSIONS.find((m) => m.id === id);

let MISSION = missionById(process.env.MISSION) || MISSIONS[0];
let STAGES = MISSION.stages;
let UNTIMED = !!MISSION.untimed;     // free play: no clock at all
let MISSION_SECONDS = UNTIMED ? 0 : (MISSION_SECONDS_ENV || MISSION.seconds);
let MISSION_INFO = null;

// Called when the captain picks a mission and at boot: rebuild everything derived from the definition. newGame() places the ship and the hidden targets.
function applyMission(def) {
  MISSION = def;
  STAGES = def.stages;
  for (const st of STAGES) if (st.hidden) st.poi = st.hidden.id;
  UNTIMED = !!def.untimed;
  MISSION_SECONDS = UNTIMED ? 0 : (MISSION_SECONDS_ENV || def.seconds);
  state.missionId = def.id;
}

function buildInfo() {
  return {
    id: MISSION.id,
    flavor: MISSION.flavor || '',
    name: MISSION.name,
    tagline: MISSION.tagline,
    briefing: MISSION.briefing,
    outro: MISSION.outro,
    seconds: MISSION_SECONDS,
    untimed: UNTIMED,
    calm: !!MISSION.calm,
    crew: CREW,
    scanSeconds: SCAN_SECONDS,
    missions: MISSIONS.map((m) => ({ id: m.id, name: m.name, tagline: m.tagline, tags: m.tags, minutes: m.untimed ? 0 : Math.round((MISSION_SECONDS_ENV || m.seconds) / 60), untimed: !!m.untimed })),
    difficulties: Object.fromEntries(Object.entries(DIFFS).map(([k, d]) => [k, {
      label: d.label,
      interval: CREW_CFG.interval.map((v) => Math.round(v * d.interval / (MISSION.hitRate || 1))),
      deadline: Math.round(CREW_CFG.deadline * d.deadline),
      torpDmg: d.torpDmg,
      salvo: d.salvo,
      torpEvery: [Math.round(RAIDER_FIRE_EVERY[0] * d.fire), Math.round(RAIDER_FIRE_EVERY[1] * d.fire)],
    }])),
    scanRange: SCAN_RANGE,
    scanMaxSpeed: SCAN_MAX_SPEED,
    dockRange: DOCK_RANGE,
    dockMaxSpeed: DOCK_MAX_SPEED,
    stages: STAGES.map((s, i) => {
      const p = s.poi && !s.hidden ? poiById(s.poi) : null;
      return {
        title: s.title, kind: s.kind, poi: s.poi, poiName: p ? p.name : (s.hidden ? 'the source' : ''),
        sector: p ? sectorOf(p) : null, sectorLabel: p ? sectorLabel(p) : '???', locate: !!s.hidden,
        range: s.range || (s.kind === 'dock' ? DOCK_RANGE : SCAN_RANGE),
        lesson: s.lesson || '', lessonNo: STAGES.slice(0, i + 1).filter((x) => x.lesson && !x.roam).length, lessonTotal: STAGES.filter((x) => x.lesson && !x.roam).length,
        coach: s.coach || null, roam: !!s.roam,
        system: s.system || '', min: s.min || 0,
      };
    }),
  };
}

function inAsteroids() {
  return POIS.some((p) => p.type === 'asteroids' && Math.hypot(p.x - state.ship.x, p.y - state.ship.y) < p.r);
}

function resetEventCountdown(grace) {
  const [lo, hi] = pace().interval.map((v) => v / (MISSION.hitRate || 1));
  state.eventCountdown = Math.max(grace || 0, lo + Math.random() * (hi - lo)) * EVENT_SCALE;
}

const CALM_HIT_TEXT = [
  'Practice fault: a simulated {sys} failure.',
  'Drill: the {sys} grid reports a simulated fault.',
  'Training scenario: the {sys} relays have gone quiet.',
];

function newTask(system, deadline, forceType) {
  const type = TASK_TYPES.includes(forceType) ? forceType : pick(TASKS_FOR[system] || TASK_TYPES);
  const ri = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));
  let params;
  if (type === 'align') {
    const targets = [0, 1, 2].map(() => 15 + Math.floor(Math.random() * 71));
    // start well away from the target so it is never solved by accident
    const start = targets.map((t) => clamp(Math.round(t + (Math.random() < 0.5 ? -1 : 1) * (25 + Math.random() * 30)), 0, 100));
    params = { targets, start, tolerance: 4 };
  } else if (type === 'sequence') {
    params = { seq: Array.from({ length: 5 }, () => Math.floor(Math.random() * 4)) };
  } else if (type === 'freq') {
    // target wave and where the dials start: every dial at least 25 points off so it is never solved by accident
    const targets = [ri(15, 85), ri(25, 90), ri(10, 90)];                     // frequency, amplitude, phase (0-100 each)
    const start = targets.map((t) => clamp(Math.round(t + (t > 50 ? -1 : 1) * (25 + Math.random() * 25)), 0, 100));
    params = { targets, start, tolerance: 4 };
  } else if (type === 'wires') {
    const n = 5, order = Array.from({ length: n }, (_, i) => i);
    do { for (let i = n - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; } }
    while (order.every((v, i) => v === i) || order.filter((v, i) => v === i).length > 1);   // never already sorted, at most one terminal in place
    params = { n, order };                                                      // right-hand terminal k holds wire order[k]
  } else {
    params = { rise: 7 + Math.random() * 3, vent: 20 + Math.random() * 4, band: [38, 62], hold: 6, seed: Math.floor(Math.random() * 1e6) };
  }
  const calm = !!MISSION.calm;   // practice repairs: the deadline is a placeholder, nothing ever runs out
  return {
    id: ++state.nextTaskId, system, type, params, calm,
    startedAt: r1(state.time), deadlineAt: r1(state.time + (calm ? 3600 : deadline)), status: 'active',
  };
}

function tasksMessage() {
  return { t: 'tasks', tasks: state.tasks };
}

function triggerDamage(system, deadline, texts, forceType) {
  if (state.systems[system] !== 'ok') return false;
  state.systems[system] = 'damaged';
  const task = newTask(system, deadline || pace().deadline, forceType);
  state.tasks.push(task);
  state.mission.stats.hits++;
  const calm = !!MISSION.calm;
  const rocks = !texts && !calm && inAsteroids();
  if (rocks) state.hull = Math.max(0, state.hull - ASTEROID_HULL_HIT);
  const text = pick(calm ? CALM_HIT_TEXT : (texts || (rocks ? ASTEROID_HIT_TEXT : HIT_TEXT))).replace('{sys}', system);
  broadcast({ t: 'hit', system, text, calm });
  addLog(calm ? `${text} ${cap(system)} runs at half power until it is fixed. No rush.` : `${text} ${cap(system)} damaged.${rocks ? ' Hull plating breached.' : ''} Send an engineer!`, calm ? 'info' : 'warn');
  broadcast(tasksMessage());
  return task;
}

function publicPoi(p) {
  return { id: p.id, type: p.type, name: p.name, x: p.x, y: p.y, r: p.r, desc: p.desc };
}

function sensorStatus() {
  const sensPct = state.power.sensors * EFFICIENCY[state.systems.sensors];   // damage cuts what the power can do
  const base = BASE_SENSOR * (MISSION.sensorMul || 1) * (0.4 + 0.6 * (sensPct / 100));
  let inNebula = false;
  for (const p of POIS) {
    if (p.type === 'nebula' && Math.hypot(p.x - state.ship.x, p.y - state.ship.y) < p.r) {
      inNebula = true;
      break;
    }
  }
  return { range: inNebula ? base * NEBULA_SENSOR_FACTOR : base, inNebula };
}

function revealedString() {
  let s = '';
  for (let i = 0; i < state.revealed.length; i++) s += state.revealed[i] ? '1' : '0';
  return s;
}

// ---------------------------------------------------------------- combat
// A hostile squadron drops out of warp after the beacon download. The pilot flies and dodges; tactical (or engineering,
// when nobody is on tactical) fires, picks targets and moves power between weapons and shields.
const SHIELD_MAX = 60;
const SHIELD_REGEN = 3;        // shield points per second at 100% shield power (starts SHIELD_DELAY seconds after the last hit)
const SHIELD_DELAY = 4;
const LEAK_HULL = 0.35;        // fraction of torpedo damage that gets past the shields and hits the hull (and breaks a system)
const PHASER_RANGE = 260;
const PHASER_COST = 25;        // charge per shot (max 100)
const PHASER_RECHARGE = 16;    // charge per second at 100% weapons power
const PHASER_DAMAGE = 11;      // at point-blank; falls to half at max range
const PHASER_COOLDOWN = 0.8;
const PD_RANGE = 150;          // point defense (all-round): phaser a torpedo that has closed to this range
const PD_COST = 25;            // same as a normal shot, so every intercept is a shot not fired at the enemy
const TUBE_RELOAD = 7;         // seconds between torpedoes at 50% weapons power
const PLAYER_TORPS = 10;
const P_TORP = { speed: 24, turn: 40, life: 12, dmg: 24 };
const TORP_HIT = 11;           // proximity radius

// Firing arcs: the ship has to be pointed at what you want to shoot. ARCS=0 turns this off (all-round fire).
const ARCS_ON = process.env.ARCS !== '0';
const PHASER_ARC = 100;        // phaser arrays cover this many degrees either side of the bow (blind spot astern)
const TORP_ARC = 45;           // forward tube: +-45 of the bow. Aft tube: +-45 of the stern.

// Enemy types. Everything about how one behaves lives here.
//   band: [too-close, too-far] distance it tries to hold; it closes in beyond the far edge and backs off inside the near edge
//   torp: null, or { every:[lo,hi] seconds, grace, speed, turn, life, dmgMul, salvo (number, or 'diff' = follow the difficulty) }
//   beam: null, or { range, dps }
const ENEMY_TYPES = {
  raider: {
    name: 'Vorrak raider', hull: 170, shield: 110, speed: 11, turn: 55, band: [150, 250], retreat: 9, orbitSpeed: 8,
    torp: { every: RAIDER_FIRE_EVERY, grace: 6, speed: 18, turn: 28, life: 14, dmgMul: 1, salvo: 'diff' },
    beam: { range: 150, dps: 3 }, spawn: 300,
    text: 'drops out of warp {d} units off our bow',
  },
  interceptor: {
    name: 'Kess interceptor', hull: 50, shield: 40, speed: 15, turn: 100, band: [80, 130], retreat: 13, orbitSpeed: 13,
    torp: null, beam: { range: 110, dps: 2.2 }, spawn: 280,
    text: 'comes screaming in from {d} units out. It is fast and has no torpedoes, but it bites',
  },
  warden: {
    name: 'Dren warden', hull: 240, shield: 160, speed: 6, turn: 35, band: [285, 335], retreat: 5, orbitSpeed: 4,
    torp: { every: [15, 20], grace: 8, speed: 13, turn: 22, life: 20, dmgMul: 1.2, salvo: 3 },
    beam: null, spawn: 340,
    text: 'decloaks {d} units away. Slow, heavy, and it outranges our phasers',
  },
  // Free play only: a target drone. It cannot hurt anyone; its practice torpedoes just fizzle on the shields.
  drone: {
    name: 'Training drone', hull: 55, shield: 30, speed: 7, turn: 45, band: [120, 190], retreat: 6, orbitSpeed: 5,
    torp: { every: [11, 15], grace: 9, speed: 13, turn: 16, life: 14, dmgMul: 1, salvo: 1 },
    beam: null, spawn: 200,
    text: 'powers up {d} units off our bow',
    calmText: 'A target drone powers up {d} units off our bow. It cannot hurt us: its practice torpedoes are harmless',
  },
};
// Who turns up, and when (seconds after the first contact), by difficulty.
const WAVES = {
  easy: [['raider', 0]],
  normal: [['raider', 0], ['interceptor', 40]],
  hard: [['raider', 0], ['interceptor', 25], ['warden', 50]],
};
const hpOf = (type) => ENEMY_TYPES[type].hull + ENEMY_TYPES[type].shield;
const COMBAT_HIT_TEXT = [
  'Torpedo breaches the shields and hammers the {sys}!',
  'Direct hit! The {sys} takes the blast.',
  'Shields fail and the {sys} buckles under the impact!',
];

const bearingTo = (ax, ay, bx, by) => norm((Math.atan2(bx - ax, -(by - ay)) * 180) / Math.PI);
const alive = (c) => c.enemies.filter((e) => e.hull > 0);

function newCombat() {
  return { active: false, enemies: [], queue: [], torps: [], nextId: 0, charge: 100, phaserCd: 0, tubeCd: 0, stock: PLAYER_TORPS, enemyMax: 0, beamLog: -99, targetId: 0, t: 0 };
}

function nearestEnemy(x, y) {
  let best = null, bd = Infinity;
  for (const e of alive(state.combat)) {
    const d = Math.hypot(e.x - x, e.y - y);
    if (d < bd) { bd = d; best = e; }
  }
  return best;
}

// Bring one ship in from a random bearing (kept inside the map).
function spawnEnemy(type, first) {
  const c = state.combat, s = state.ship, T = ENEMY_TYPES[type];
  let x = s.x, y = s.y;
  for (let i = 0; i < 40; i++) {
    const a = Math.random() * Math.PI * 2;
    x = s.x + Math.sin(a) * T.spawn; y = s.y - Math.cos(a) * T.spawn;
    if (x > 80 && x < WORLD - 80 && y > 80 && y < WORLD - 80) break;
  }
  x = clamp(x, 40, WORLD - 40); y = clamp(y, 40, WORLD - 40);
  const e = {
    id: ++c.nextId, type, name: T.name, x, y, heading: bearingTo(x, y, s.x, s.y),
    hull: T.hull, hullMax: T.hull, shield: T.shield, shieldMax: T.shield,
    torpCd: T.torp ? T.torp.grace : 0, pending: 0, pendCd: 0, orbit: Math.random() < 0.5 ? 1 : -1, orbitFlip: 15, lastHit: -99, beamT: 0,
  };
  c.enemies.push(e);
  const text = T.text.replace('{d}', Math.round(Math.hypot(x - s.x, y - s.y)));
  if (MISSION.calm) {
    addLog(first ? `Drill: ${T.calmText ? T.calmText.replace('{d}', Math.round(Math.hypot(x - s.x, y - s.y))) : `a ${T.name} ${text}`}.` : `Drill: another ${T.name} powers up.`, 'info');
  } else {
    addLog(first ? `RED ALERT. Contact! A ${T.name} ${text}. Raise shields and arm weapons!` : `More company! A ${T.name} ${text}.`, 'warn');
  }
  broadcast({ t: 'cev', ev: 'contact', calm: !!MISSION.calm });
  console.log('[*] combat: ' + type + ' spawned');
  return e;
}

function startCombat() {
  const c = state.combat;
  if (c.active) return;
  c.active = true;
  c.t = 0; c.targetId = 0; c.torps = []; c.enemies = [];
  const stg = state.mission && state.mission.status === 'active' ? STAGES[state.mission.stage] : null;
  let plan = (stg && stg.waves && stg.waves[state.difficulty]) || WAVES[state.difficulty] || WAVES.normal;
  if (process.env.WAVE_SOLO) plan = plan.slice(0, 1);      // testing: first ship only
  c.enemyMax = plan.reduce((a, p) => a + hpOf(p[0]), 0);
  c.queue = plan.slice(1).map((p) => ({ type: p[0], at: p[1] }));
  spawnEnemy(plan[0][0], true);
}

function damageEnemy(e, dmg) {
  e.lastHit = state.time;
  const a = Math.min(e.shield, dmg);
  e.shield -= a;
  e.hull -= dmg - a;
  if (e.hull <= 0) {
    e.hull = 0;
    state.mission.stats.kills++;
    addLog(`${cap(e.name)} destroyed!`, 'discovery');
    broadcast({ t: 'cev', ev: 'kill', x: r1(e.x), y: r1(e.y) });
  }
}

function hitPlayer(dmg) {
  const st = state.mission.stats;
  st.torpsTaken++;
  if (MISSION.calm) {   // a drill: the round fizzles on the shields, nothing is damaged
    addLog('Practice torpedo detonates on the shields. No damage: this is a drill.', 'info');
    broadcast({ t: 'cev', ev: 'shieldHit' });
    return;
  }
  state.lastShieldHit = state.time;
  const absorbed = Math.min(state.shield, dmg);
  state.shield -= absorbed;
  const leak = dmg - absorbed;
  if (leak <= 0.01) {
    addLog(`Torpedo strikes the shields. Shields at ${Math.round((state.shield / SHIELD_MAX) * 100)}%.`, 'warn');
    broadcast({ t: 'cev', ev: 'shieldHit' });
    return;
  }
  state.hull = Math.max(0, state.hull - leak * LEAK_HULL);
  const healthy = SYSTEMS.filter((sys) => state.systems[sys] === 'ok');
  if (healthy.length && state.tasks.length < Math.max(pace().maxActive, 2)) {
    triggerDamage(pick(healthy), undefined, COMBAT_HIT_TEXT);
  } else {
    state.hull = Math.max(0, state.hull - 3);
    const text = 'Torpedo impact! Shields are down and the hull is taking it.';
    addLog(text, 'warn');
    broadcast({ t: 'hit', system: null, text });
  }
}

function launchTorp(owner, x, y, heading, target, spec) {
  const c = state.combat;
  const base = spec || P_TORP;
  const dmg = owner === 'e' ? DIFFS[state.difficulty].torpDmg * (spec.dmgMul || 1) : P_TORP.dmg;
  c.torps.push({ id: ++c.nextId, o: owner, x, y, heading, speed: base.speed, turn: base.turn, life: base.life, dmg, target: target || 0 });
}

function stepShields(dt) {
  if (state.systems.shields === 'offline') { state.shield = 0; return; }
  if (state.time - state.lastShieldHit >= SHIELD_DELAY) {
    const sPct = (state.power.shields / 100) * EFFICIENCY[state.systems.shields];
    state.shield = Math.min(SHIELD_MAX, state.shield + SHIELD_REGEN * sPct * dt);
  }
}

function stepCombat(dt) {
  const c = state.combat;
  if (!c.active) return;
  const s = state.ship, dm = DIFFS[state.difficulty], st = state.mission.stats;
  const wPct = (state.power.weapons / 100) * EFFICIENCY[state.systems.weapons];
  c.charge = Math.min(100, c.charge + PHASER_RECHARGE * wPct * dt);
  c.phaserCd = Math.max(0, c.phaserCd - dt);
  c.tubeCd = Math.max(0, c.tubeCd - dt * (0.5 + wPct));
  c.t += dt;
  if (MISSION.calm && c.stock < PLAYER_TORPS) {   // drills never run dry: a spare torpedo is loaded every 6 seconds
    c.restock = (c.restock || 0) + dt;
    if (c.restock >= 6) { c.restock = 0; c.stock++; }
  }
  while (c.queue.length && c.t >= c.queue[0].at) spawnEnemy(c.queue.shift().type, false);

  for (const e of alive(c)) {
    const T = ENEMY_TYPES[e.type];
    const dist = Math.hypot(s.x - e.x, s.y - e.y), brg = bearingTo(e.x, e.y, s.x, s.y);
    e.orbitFlip -= dt;
    if (e.orbitFlip <= 0) { e.orbit *= -1; e.orbitFlip = 12 + Math.random() * 10; }
    let want, spd;
    if (dist > T.band[1]) { want = brg; spd = T.speed; }                 // too far: close in
    else if (dist < T.band[0]) { want = norm(brg + 180); spd = T.retreat; }   // too close: back off
    else { want = norm(brg + 90 * e.orbit); spd = T.orbitSpeed; }        // in the band: circle
    const maxT = T.turn * dt;
    e.heading = norm(e.heading + clamp(angleDiff(e.heading, want), -maxT, maxT));
    const rad = (e.heading * Math.PI) / 180;
    e.x = clamp(e.x + Math.sin(rad) * spd * dt, 0, WORLD);
    e.y = clamp(e.y - Math.cos(rad) * spd * dt, 0, WORLD);
    if (state.time - e.lastHit > 4) e.shield = Math.min(e.shieldMax, e.shield + dt);

    if (T.torp) {
      e.torpCd -= dt;
      if (e.torpCd <= 0 && dist < 350) {
        launchTorp('e', e.x, e.y, brg, 0, T.torp);
        st.torpsFired++;
        const [lo, hi] = T.torp.every;
        e.torpCd = (lo + Math.random() * (hi - lo)) * dm.fire;
        e.pending = (T.torp.salvo === 'diff' ? dm.salvo : T.torp.salvo) - 1; e.pendCd = 1.0;
        broadcast({ t: 'cev', ev: 'enemyLaunch' });
      }
      if (e.pending > 0) {                                               // the rest of a salvo, a second apart
        e.pendCd -= dt;
        if (e.pendCd <= 0) {
          launchTorp('e', e.x, e.y, bearingTo(e.x, e.y, s.x, s.y), 0, T.torp);
          st.torpsFired++; e.pending--; e.pendCd = 1.0;
          broadcast({ t: 'cev', ev: 'enemyLaunch' });
        }
      }
    }
    if (T.beam && dist < T.beam.range) {                                 // phaser fire at close range
      const dmg = T.beam.dps * (dm.torpDmg / 30) * dt;
      state.lastShieldHit = state.time;
      if (state.shield > 0) state.shield = Math.max(0, state.shield - dmg);
      else state.hull = Math.max(0, state.hull - dmg * 0.25);
      e.beamT -= dt;
      if (e.beamT <= 0) {
        e.beamT = 0.5;
        broadcast({ t: 'beam', from: 'e', x1: r1(e.x), y1: r1(e.y), x2: r1(s.x), y2: r1(s.y) });
        if (state.time - c.beamLog > 8) { c.beamLog = state.time; addLog(`${cap(T.name)} phasers are raking our shields. Open the range!`, 'warn'); }
      }
    }
  }

  for (const t of c.torps) {
    const tgt = t.o === 'e' ? s : (c.enemies.find((e) => e.id === t.target && e.hull > 0) || nearestEnemy(t.x, t.y));
    if (!tgt) { t.life = 0; continue; }
    const want = bearingTo(t.x, t.y, tgt.x, tgt.y), maxT = t.turn * dt;
    t.heading = norm(t.heading + clamp(angleDiff(t.heading, want), -maxT, maxT));
    const rad = (t.heading * Math.PI) / 180;
    t.x += Math.sin(rad) * t.speed * dt;
    t.y -= Math.cos(rad) * t.speed * dt;
    t.life -= dt;
    if (Math.hypot(tgt.x - t.x, tgt.y - t.y) <= TORP_HIT) {
      t.life = -1; t.hit = true;
      if (t.o === 'e') hitPlayer(t.dmg);
      else { damageEnemy(tgt, t.dmg); broadcast({ t: 'cev', ev: 'enemyHit' }); }
    }
  }
  const keep = [];
  for (const t of c.torps) {
    if (t.life > 0) { keep.push(t); continue; }
    if (!t.hit && !t.shot && t.o === 'e') { st.torpsDodged++; broadcast({ t: 'cev', ev: 'dodged' }); }
  }
  c.torps = keep;
  c.enemies = alive(c);
  if (c.targetId && !c.enemies.some((e) => e.id === c.targetId)) c.targetId = 0;
}

// ---- targeting and arcs
const relBearing = (e) => angleDiff(state.ship.heading, bearingTo(state.ship.x, state.ship.y, e.x, e.y));   // 0 = dead ahead, +right, -left

// null if the weapon can fire at e right now, otherwise 'range' or 'arc'
function shotProblem(weapon, e) {
  const s = state.ship, dist = Math.hypot(e.x - s.x, e.y - s.y), rel = Math.abs(relBearing(e));
  if (weapon === 'phaser') {
    if (dist > PHASER_RANGE) return 'range';
    if (ARCS_ON && rel > PHASER_ARC) return 'arc';
  } else {
    if (dist > P_TORP.speed * P_TORP.life * 0.95) return 'range';
    if (ARCS_ON && rel > TORP_ARC && rel < 180 - TORP_ARC) return 'arc';
  }
  return null;
}

// The selected target wins (so a refusal says why). With nothing selected, take the nearest enemy this weapon can actually hit.
function pickTarget(weapon) {
  const c = state.combat, s = state.ship;
  const list = alive(c).sort((a, b) => Math.hypot(a.x - s.x, a.y - s.y) - Math.hypot(b.x - s.x, b.y - s.y));
  if (!list.length) return null;
  const sel = c.targetId && list.find((e) => e.id === c.targetId);
  if (sel) return sel;
  return list.find((e) => !shotProblem(weapon, e)) || list[0];
}

function selectTarget(m) {
  const c = state.combat, s = state.ship;
  if (!c.active) return;
  const list = alive(c).sort((a, b) => Math.hypot(a.x - s.x, a.y - s.y) - Math.hypot(b.x - s.x, b.y - s.y));
  if (m.next) {
    if (!list.length) return;
    const i = list.findIndex((e) => e.id === c.targetId);
    c.targetId = list[(i + 1) % list.length].id;   // none selected -> the nearest; then walk outwards and wrap to the nearest
  } else if (m.id === 0) c.targetId = 0;
  else if (list.some((e) => e.id === m.id)) c.targetId = m.id;
}

function fire(weapon, ws) {
  const c = state.combat, mm = state.mission;
  const deny = (reason, extra) => send(ws, Object.assign({ t: 'fireDenied', reason, weapon }, extra || {}));
  if (mm.status !== 'active' || mm.paused) return;
  if (!c.active || !alive(c).length) return deny('notarget');
  if (state.systems.weapons === 'offline') return deny('offline');
  const s = state.ship;
  if (weapon === 'defense') {
    let tp = null, td = Infinity;
    for (const t of c.torps) {
      if (t.o !== 'e') continue;
      const d = Math.hypot(t.x - s.x, t.y - s.y);
      if (d < td) { td = d; tp = t; }
    }
    if (!tp || td > PD_RANGE) return deny('notorp');
    if (c.phaserCd > 0) return deny('cooldown');
    if (c.charge < PD_COST) return deny('charge');
    c.charge -= PD_COST;
    c.phaserCd = PHASER_COOLDOWN;
    tp.life = 0; tp.shot = true;                 // removed at the end of this step without counting as a dodge
    mm.stats.torpsShot++;
    broadcast({ t: 'beam', from: 'p', x1: r1(s.x), y1: r1(s.y), x2: r1(tp.x), y2: r1(tp.y) });
    broadcast({ t: 'cev', ev: 'intercept' });
    addLog('Point defense destroys an incoming torpedo.', 'discovery');
    return;
  }
  if (weapon !== 'phaser' && weapon !== 'torpedo') return;
  const e = pickTarget(weapon);
  if (weapon === 'phaser') {
    if (c.phaserCd > 0) return deny('cooldown');
    if (c.charge < PHASER_COST) return deny('charge');
    const bad = shotProblem('phaser', e);
    if (bad) return deny(bad, { rel: Math.round(relBearing(e)), id: e.id });
    const dist = Math.hypot(e.x - s.x, e.y - s.y);
    c.charge -= PHASER_COST;
    c.phaserCd = PHASER_COOLDOWN;
    damageEnemy(e, PHASER_DAMAGE * (1 - 0.5 * (dist / PHASER_RANGE)));
    broadcast({ t: 'beam', from: 'p', x1: r1(s.x), y1: r1(s.y), x2: r1(e.x), y2: r1(e.y) });
  } else {
    if (c.stock <= 0) return deny('stock');
    if (c.tubeCd > 0) return deny('reload');
    const bad = shotProblem('torpedo', e);
    if (bad) return deny(bad, { rel: Math.round(relBearing(e)), id: e.id });
    c.stock--;
    c.tubeCd = TUBE_RELOAD;
    launchTorp('p', s.x, s.y, bearingTo(s.x, s.y, e.x, e.y), e.id);
    broadcast({ t: 'cev', ev: 'playerLaunch' });
  }
}

function combatMessage() {
  const c = state.combat;
  if (!c || !c.active) return null;
  return {
    enemies: c.enemies.map((e) => ({
      id: e.id, type: e.type, name: e.name, x: r1(e.x), y: r1(e.y), heading: r1(e.heading), hull: Math.round(e.hull), hullMax: e.hullMax,
      shield: Math.round(e.shield), shieldMax: e.shieldMax, beam: ENEMY_TYPES[e.type].beam ? ENEMY_TYPES[e.type].beam.range : 0,
    })),
    torps: c.torps.map((t) => ({ id: t.id, o: t.o, x: r1(t.x), y: r1(t.y), heading: r1(t.heading), speed: t.speed, life: r1(t.life) })),
    charge: Math.round(c.charge), phaserCd: r1(c.phaserCd), tubeCd: r1(c.tubeCd), stock: c.stock,
    target: c.targetId, incoming: c.queue.length,
  };
}

// ---------------------------------------------------------------- network
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}
function broadcast(obj) {
  const msg = JSON.stringify(obj);
  for (const c of wss.clients) if (c.readyState === 1) c.send(msg);
}

function addLog(msg, level = 'info') {
  const entry = { at: r1(state.time), msg, level };
  state.log.push(entry);
  if (state.log.length > 60) state.log.shift();
  broadcast({ t: 'log', entry });
}

function stationsOnline() {
  const set = new Set();
  for (const c of wss.clients) if (c.readyState === 1 && c.station) set.add(c.station);
  return [...set];
}

// Someone is physically at an engineering station if it has seen a touch, key or mouse move recently.
function engineerPresent() {
  const now = Date.now();
  for (const c of wss.clients) {
    if (c.readyState === 1 && c.station === 'engineering' && c.lastActive && now - c.lastActive < PRESENCE_SECONDS * 1000) return true;
  }
  return false;
}

function stateMessage(sensor) {
  const s = state.ship;
  const sigNow = signalNow();
  const mm = state.mission;
  return {
    t: 'state',
    time: r1(state.time),
    hull: r1(state.hull),
    mission: {
      status: mm.status,                                // briefing | active | won | lost
      paused: mm.paused,
      pausedBy: mm.pausedBy,                            // 'bridge' | 'engineering' | 'link:<station>' (a station dropped)
      difficulty: state.difficulty,
      id: MISSION.id,
      signal: sigNow,                                   // 0..1 hot/cold reading while hunting a hidden target, else null
      signalDir: signalBearing(sigNow),                 // coarse bearing once the reading passes 0.7, else null
      stage: mm.stage,
      progress: Math.round(mm.progress * 1000) / 1000,  // 0..1 on the current objective
      activity: mm.activity,                            // far | working | slow_down | no_power
      timeLeft: UNTIMED ? null : Math.max(0, Math.ceil(MISSION_SECONDS - mm.elapsed)),
      elapsed: Math.round(mm.elapsed),
      end: mm.end,
      stats: { hits: mm.stats.hits, repairs: mm.stats.repairs, kills: mm.stats.kills, torpsFired: mm.stats.torpsFired, torpsTaken: mm.stats.torpsTaken, torpsDodged: mm.stats.torpsDodged, torpsShot: mm.stats.torpsShot },
    },
    stations: stationsOnline(),
    engineerPresent: engineerPresent(),
    ship: { x: r1(s.x), y: r1(s.y), heading: r1(s.heading), speed: r1(s.speed) },
    helm: { targetHeading: r1(state.helm.targetHeading), throttle: state.helm.throttle },
    power: { engines: state.power.engines, sensors: state.power.sensors, weapons: state.power.weapons, shields: state.power.shields },
    systems: { engines: state.systems.engines, sensors: state.systems.sensors, weapons: state.systems.weapons, shields: state.systems.shields },
    shield: Math.round(state.shield),
    combat: combatMessage(),
    sensor: { range: Math.round(sensor.range), nebula: sensor.inNebula },
  };
}

// Everything a station needs to (re)build its screen from scratch.
function sendFull(ws) {
  send(ws, {
    t: 'init',
    world: { size: WORLD, cell: CELL, grid: GRID, maxSpeed: MAX_SPEED, powerBudget: POWER_BUDGET, shieldMax: SHIELD_MAX, phaserRange: PHASER_RANGE, phaserCost: PHASER_COST, pdRange: PD_RANGE, pdCost: PD_COST, arcs: { on: ARCS_ON, phaser: PHASER_ARC, torp: TORP_ARC }, torpRange: Math.round(P_TORP.speed * P_TORP.life * 0.95), torpStock: PLAYER_TORPS },
    mission: MISSION_INFO,
    pois: [...state.discovered].map((id) => publicPoi(poiById(id))),
    revealed: revealedString(),
    log: state.log,
  });
  send(ws, stateMessage(sensorStatus()));
  send(ws, tasksMessage());
}

wss.on('connection', (ws) => {
  ws.station = null;

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.t !== 'string') return;

    switch (m.t) {
      case 'hello': {
        ws.station = String(m.station || 'unknown').slice(0, 24);
        sendFull(ws);
        console.log(`[+] ${ws.station} connected (${wss.clients.size} client${wss.clients.size === 1 ? '' : 's'})`);
        break;
      }
      case 'difficulty': {
        if (ws.station !== 'bridge' || state.mission.status !== 'briefing' || !DIFFS[m.value]) return;
        state.difficulty = m.value;
        resetEventCountdown(45);
        console.log(`[*] difficulty set to ${m.value}`);
        break;
      }
      case 'active': {   // an engineering station reports a touch/key/mouse move: somebody is there
        if (ws.station === 'engineering') ws.lastActive = Date.now();
        break;
      }
      case 'pause': {
        const mm = state.mission;
        if (!['bridge', 'engineering', 'tactical'].includes(ws.station) || mm.status !== 'active') return;
        const want = typeof m.paused === 'boolean' ? m.paused : !mm.paused;
        if (want === mm.paused) return;
        mm.paused = want;
        mm.pausedBy = want ? ws.station : null;
        addLog(want ? `${cap(ws.station)} called a pause.` : 'Back on the clock.', 'info');
        console.log(`[*] ${want ? 'paused' : 'resumed'} by ${ws.station}`);
        break;
      }
      case 'start': {
        if (ws.station !== 'bridge' || state.mission.status !== 'briefing') return;
        state.mission.status = 'active';
        addLog('Mission clock running. Good hunting, Captain.', 'info');
        console.log('[*] mission started');
        break;
      }
      case 'mission': {
        if (ws.station !== 'bridge' || state.mission.status !== 'briefing') return;
        const def = missionById(m.id);
        if (!def || def === MISSION) return;
        applyMission(def);
        newGame();
        for (const c of wss.clients) sendFull(c);   // different orders, map and clock: every station rebuilds
        console.log('[*] mission selected: ' + def.id);
        break;
      }
      case 'skip': {   // free play: the captain skips the current lesson
        if (ws.station !== 'bridge' || state.mission.paused) return;
        if (skipStage()) console.log('[*] lesson skipped');
        break;
      }
      case 'restart': {
        if (ws.station !== 'bridge' || !['won', 'lost'].includes(state.mission.status)) return;
        newGame();
        for (const c of wss.clients) sendFull(c);   // every station rebuilds from the fresh state
        console.log('[*] mission reset to briefing');
        break;
      }
      case 'helm': {
        if (ws.station !== 'bridge') return;
        if (Number.isFinite(m.heading)) state.helm.targetHeading = norm(m.heading);
        if (Number.isFinite(m.throttle)) state.helm.throttle = clamp(m.throttle, 0, 1);
        break;
      }
      case 'power': {
        if (ws.station !== 'engineering' && ws.station !== 'tactical') return;
        if (ws.station === 'tactical' && !['weapons', 'shields'].includes(m.system)) return;   // tactical may only touch its own two systems
        if (!SYSTEMS.includes(m.system) || !Number.isFinite(m.value)) return;
        state.power[m.system] = Math.round(clamp(m.value, 0, 100));
        // Budget is shared: raising one squeezes whichever other system currently has the most.
        let excess = SYSTEMS.reduce((a, k) => a + state.power[k], 0) - POWER_BUDGET;
        while (excess > 0) {   // one point at a time from whichever other system is currently biggest, so the squeeze spreads evenly
          const donor = SYSTEMS.filter((k) => k !== m.system && state.power[k] > 0).sort((a, b) => state.power[b] - state.power[a])[0];
          if (!donor) break;
          state.power[donor]--;
          excess--;
        }
        break;
      }
      case 'target': {
        if (ws.station !== 'engineering' && ws.station !== 'tactical') return;
        selectTarget(m);
        break;
      }
      case 'fire': {
        if (ws.station !== 'engineering' && ws.station !== 'tactical') return;   // either can fire: engineering is the fallback when nobody is on tactical
        fire(m.weapon, ws);
        break;
      }
      case 'taskDone': {
        if (ws.station !== 'engineering') return;
        const i = state.tasks.findIndex((t) => t.id === m.id);
        if (i < 0) return;
        const task = state.tasks.splice(i, 1)[0];
        state.systems[task.system] = 'ok';
        state.mission.stats.repairs++;
        addLog(`Repairs complete. ${cap(task.system)} restored.`, 'discovery');
        broadcast(tasksMessage());
        break;
      }
      case 'debug': {   // only with DEBUG=1: lets tests (and you) trigger hits on demand
        if (!DEBUG) return;
        if (m.cmd === 'damage' && SYSTEMS.includes(m.system)) {
          triggerDamage(m.system, Number.isFinite(m.deadline) ? m.deadline : undefined, undefined, m.type);
        } else if (m.cmd === 'teleport' && Number.isFinite(m.x) && Number.isFinite(m.y)) {
          state.ship.x = clamp(m.x, 0, WORLD);
          state.ship.y = clamp(m.y, 0, WORLD);
          state.ship.speed = 0;
          state.helm.throttle = 0;
        } else if (m.cmd === 'goto') {   // fly the ship next to the current objective's target (hidden ones included); dx/dy offset it
          const tp = STAGES[state.mission.stage] && poiById(STAGES[state.mission.stage].poi);
          if (tp) { state.ship.x = clamp(tp.x + (m.dx || 0), 0, WORLD); state.ship.y = clamp(tp.y + (m.dy || 0), 0, WORLD); state.ship.speed = 0; state.helm.throttle = 0; }
        } else if (m.cmd === 'hull' && Number.isFinite(m.value)) {
          state.hull = clamp(m.value, 0, 100);
        } else if (m.cmd === 'elapsed' && Number.isFinite(m.value)) {
          state.mission.elapsed = Math.max(0, m.value);
        } else if (m.cmd === 'spawn') {
          startCombat();
        } else if (m.cmd === 'clearQueue') {
          state.combat.queue = [];
          state.combat.enemyMax = state.combat.enemies.reduce((a, e) => a + e.hullMax + e.shieldMax, 0);
        } else if (m.cmd === 'spawnType' && ENEMY_TYPES[m.type]) {
          state.combat.active = true; spawnEnemy(m.type, false);
          state.combat.enemyMax += hpOf(m.type);
        } else if (m.cmd === 'heading' && Number.isFinite(m.value)) {
          state.ship.heading = norm(m.value); state.helm.targetHeading = norm(m.value);
        } else if (m.cmd === 'stage' && Number.isInteger(m.value) && m.value >= 0 && m.value < STAGES.length) {
          state.mission.stage = m.value; state.mission.progress = 0; state.mission.held = 0; state.mission.drillId = 0;
          enterStage();
        } else if (m.cmd === 'enemy' && state.combat.enemies[0]) {   // set an enemy's hull/shield (the first one, or the one with id m.id)
          const e = state.combat.enemies.find((x) => x.id === m.id) || state.combat.enemies[0];
          if (Number.isFinite(m.hull)) e.hull = clamp(m.hull, 0.1, e.hullMax);
          if (Number.isFinite(m.shield)) e.shield = clamp(m.shield, 0, e.shieldMax);
          if (Number.isFinite(m.torpCd)) e.torpCd = m.torpCd;
          if (m.place) { e.x = state.ship.x + (m.dx || 0); e.y = state.ship.y + (m.dy || 0); }
        } else if (m.cmd === 'shield' && Number.isFinite(m.value)) {
          state.shield = clamp(m.value, 0, SHIELD_MAX);
        }
        break;
      }
    }
  });

  ws.on('close', () => {
    console.log(`[-] ${ws.station || 'unknown'} disconnected`);
    // A laptop sleeping or a wifi blip mid-mission shouldn't cost you the ship: freeze until someone resumes.
    const mm = state.mission;
    if (mm && mm.status === 'active' && !mm.paused && (ws.station === 'bridge' || ws.station === 'engineering')) {
      const stillThere = [...wss.clients].some((c) => c !== ws && c.readyState === 1 && c.station === ws.station);
      if (!stillThere) {
        mm.paused = true;
        mm.pausedBy = 'link:' + ws.station;
        addLog(`Lost contact with ${ws.station}. Mission paused.`, 'warn');
        console.log(`[*] paused: ${ws.station} dropped`);
      }
    }
  });
  ws.on('error', () => {});
});

// ---------------------------------------------------------------- simulation
function revealAround(range) {
  const s = state.ship;
  const c0 = clamp(Math.floor((s.x - range) / CELL), 0, GRID - 1);
  const c1 = clamp(Math.floor((s.x + range) / CELL), 0, GRID - 1);
  const r0 = clamp(Math.floor((s.y - range) / CELL), 0, GRID - 1);
  const r1_ = clamp(Math.floor((s.y + range) / CELL), 0, GRID - 1);
  const fresh = [];
  for (let row = r0; row <= r1_; row++) {
    for (let col = c0; col <= c1; col++) {
      const idx = row * GRID + col;
      if (state.revealed[idx]) continue;
      const cx = (col + 0.5) * CELL;
      const cy = (row + 0.5) * CELL;
      if (Math.hypot(cx - s.x, cy - s.y) <= range) {
        state.revealed[idx] = 1;
        fresh.push(idx);
      }
    }
  }
  return fresh;
}

// Hot/cold reading while a hidden target is the current objective: 0 = nothing, 1 = on top of it. Sensor power stretches the range.
function signalNow() {
  const mm = state.mission;
  if (!mm || mm.status !== 'active') return null;
  const stage = STAGES[mm.stage];
  if (!stage || !stage.hidden) return null;
  const p = poiById(stage.poi);
  if (!p) return null;
  const eff = Math.min(1, (state.power.sensors * EFFICIENCY[state.systems.sensors]) / 100);
  const range = 1000 + 1000 * eff;
  return Math.round(clamp(1 - Math.hypot(p.x - state.ship.x, p.y - state.ship.y) / range, 0, 1) * 100) / 100;
}
// Once the reading is strong the signal resolves to a coarse bearing (45 degree steps), so the last stretch is not a guessing game.
function signalBearing(sig) {
  const mm = state.mission;
  if (sig === null || sig < 0.7 || !mm) return null;
  const p = poiById(STAGES[mm.stage].poi);
  return Math.round(bearingTo(state.ship.x, state.ship.y, p.x, p.y) / 45) % 8 * 45;
}

// Called once per tick while the mission is active.
function updateObjective() {
  const mm = state.mission, s = state.ship;
  const stage = STAGES[mm.stage];
  mm.activity = 'far';

  if (stage.kind === 'combat') {
    const c = state.combat;
    if (!c.active) startCombat();
    mm.activity = 'fighting';
    const left = c.enemies.reduce((a, e) => a + e.hull + e.shield, 0) + c.queue.reduce((a, q) => a + hpOf(q.type), 0);
    mm.progress = c.enemies.length || c.queue.length ? clamp(1 - left / c.enemyMax, 0, 0.999) : 1;
    if (mm.progress >= 1) { c.active = false; c.torps = []; }
  } else if (stage.kind === 'power') {
    // free play lesson: hold a system at or above a power level for a few seconds
    if (state.power[stage.system] >= stage.min) { mm.held = (mm.held || 0) + DT; mm.progress = Math.min(1, mm.held / (stage.hold || 3)); mm.activity = 'working'; }
    else { mm.held = 0; mm.progress = 0; }
  } else if (stage.kind === 'drill') {
    // free play lesson: the engineer clears a practice fault (the server raised it when the stage began)
    mm.activity = 'working';
    if (mm.drillId && !state.tasks.some((t) => t.id === mm.drillId)) mm.progress = 1;
  } else if (stage.kind === 'scan') {
    const target = poiById(stage.poi);
    const dist = Math.hypot(target.x - s.x, target.y - s.y);
    if (dist <= (stage.range || SCAN_RANGE)) {
      // scan speed follows what the sensors can actually deliver: engineering can divert power to speed it up
      const sensorPct = (state.power.sensors * EFFICIENCY[state.systems.sensors]) / 100;
      if (s.speed > SCAN_MAX_SPEED) mm.activity = 'slow_down';
      else if (sensorPct <= 0) mm.activity = 'no_power';
      else { mm.activity = 'working'; mm.progress += (sensorPct * DT) / (SCAN_SECONDS * (stage.scanMul || 1)); }
    }
  } else {
    const target = poiById(stage.poi);
    const dist = Math.hypot(target.x - s.x, target.y - s.y);
    if (dist <= (stage.range || DOCK_RANGE)) {
      if (s.speed > DOCK_MAX_SPEED) { mm.activity = 'slow_down'; mm.progress = 0; }
      else { mm.activity = 'working'; mm.progress += DT / (stage.dockSeconds || DOCK_SECONDS); }
    } else {
      mm.progress = 0;
    }
  }

  if (mm.progress >= 1) {
    if (stage.kind === 'scan') mm.stats.scans++;
    if (mm.stage === STAGES.length - 1) { endMission('won'); return; }
    if (stage.done) addLog(stage.done, 'discovery');
    advanceStage();
  }
}

// Move to the next order and run whatever that order needs at its start.
function advanceStage() {
  const mm = state.mission;
  mm.stage++;
  mm.progress = 0; mm.held = 0; mm.drillId = 0;
  mm.activity = 'far';
  enterStage();
}

function enterStage() {
  const mm = state.mission, stage = STAGES[mm.stage];
  if (stage.kind === 'combat') { startCombat(); mm.activity = 'fighting'; }
  else if (stage.kind === 'drill') {
    const t = triggerDamage(stage.system, undefined, undefined, stage.puzzle);
    if (t) mm.drillId = t.id;
    else mm.progress = 1;   // the system was already damaged: nothing to practise on, move along
  }
  if (stage.roam) state.eventCountdown = 90;   // free roam: the first practice fault comes about a minute and a half in
}

// Free play only: the captain can skip the current lesson.
function skipStage() {
  const mm = state.mission;
  if (!MISSION.calm || mm.status !== 'active' || mm.stage >= STAGES.length - 1) return false;
  const stage = STAGES[mm.stage], c = state.combat;
  if (stage.kind === 'combat') { c.active = false; c.enemies = []; c.queue = []; c.torps = []; c.targetId = 0; }
  if (stage.kind === 'drill') {   // clear the practice fault
    for (const t of state.tasks) state.systems[t.system] = 'ok';
    state.tasks = [];
    broadcast(tasksMessage());
  }
  addLog('Lesson skipped.', 'info');
  advanceStage();
  return true;
}

function endMission(result, reason) {
  const mm = state.mission;
  if (mm.status !== 'active') return;
  mm.status = result;
  const timeLeftPct = UNTIMED ? 100 : clamp((MISSION_SECONDS - mm.elapsed) / MISSION_SECONDS, 0, 1) * 100;
  const score = state.hull * 0.6 + timeLeftPct * 0.4;
  mm.end = {
    result,
    reason: reason || null,
    mission: MISSION.name,
    difficulty: state.difficulty,
    elapsed: Math.round(mm.elapsed),
    hull: Math.round(state.hull),
    hits: mm.stats.hits,
    repairs: mm.stats.repairs,
    scans: mm.stats.scans,
    objectives: result === 'won' ? STAGES.length : mm.stage,   // how many of the orders were carried out
    offlineSeconds: Math.round(mm.stats.offlineSeconds),
    kills: mm.stats.kills,
    enemyTorps: mm.stats.torpsFired,
    dodged: mm.stats.torpsDodged,
    shot: mm.stats.torpsShot,
    torpsTaken: mm.stats.torpsTaken,
    grade: result === 'won' ? (MISSION.calm ? 'Shakedown complete' : score >= 80 ? 'Fleet Commendation' : score >= 55 ? 'Mission Success' : 'Narrow Escape') : null,
    calm: !!MISSION.calm,
    untimed: UNTIMED,
  };
  const msg = result === 'won'
    ? (MISSION.calm ? 'Shakedown complete.' : 'Mission accomplished.')
    : reason === 'hull'
      ? 'Hull integrity failed. The Defiant is lost.'
      : 'The mission window has closed. Starfleet recalls the Defiant.';
  addLog(msg, result === 'won' ? 'discovery' : 'warn');
  console.log(`[*] mission ${result}${reason ? ' (' + reason + ')' : ''} after ${mm.end.elapsed}s, hull ${mm.end.hull}%`);
}

function stepShip(dt) {
  const s = state.ship;
  const enginePct = (state.power.engines / 100) * EFFICIENCY[state.systems.engines];

  // turn toward target heading
  const diff = angleDiff(s.heading, state.helm.targetHeading);
  const maxTurn = TURN_RATE * (0.3 + 0.7 * enginePct) * dt;
  s.heading = norm(s.heading + clamp(diff, -maxTurn, maxTurn));

  // accelerate toward target speed (engine power caps top speed)
  const targetSpeed = state.helm.throttle * MAX_SPEED * enginePct;
  const dv = ACCEL * dt;
  s.speed += clamp(targetSpeed - s.speed, -dv, dv);
  if (s.speed < 0.01) s.speed = 0;

  // move
  const rad = (s.heading * Math.PI) / 180;
  s.x += Math.sin(rad) * s.speed * dt;
  s.y -= Math.cos(rad) * s.speed * dt;

  // world edge
  let hitEdge = false;
  if (s.x < 0) { s.x = 0; hitEdge = true; }
  if (s.x > WORLD) { s.x = WORLD; hitEdge = true; }
  if (s.y < 0) { s.y = 0; hitEdge = true; }
  if (s.y > WORLD) { s.y = WORLD; hitEdge = true; }
  if (hitEdge) {
    s.speed *= 0.5;
    if (state.time - state.lastEdgeWarn > 10) {
      state.lastEdgeWarn = state.time;
      addLog('Edge of charted space. Navigation will not take us further.', 'warn');
    }
  }
}

function tick() {
  if (wss.clients.size === 0) return; // nobody home: freeze the universe
  const mm = state.mission;
  if (mm.status !== 'active' || mm.paused) {
    // briefing, debrief or paused: the world is frozen, but stations still get live state (roster, power sliders)
    broadcast(stateMessage(sensorStatus()));
    return;
  }
  state.time += DT;
  mm.elapsed += DT;
  const s = state.ship;

  // Move the ship and run combat in small substeps so fast-forwarded test runs behave like real time.
  const steps = Math.max(1, Math.ceil(DT / 0.1)), sdt = DT / steps;
  for (let k = 0; k < steps; k++) {
    stepShip(sdt);
    stepCombat(sdt);
    stepShields(sdt);
  }

  // sensors, nebula effects, fog of war
  const sensor = sensorStatus();
  if (sensor.inNebula !== state.inNebula) {
    state.inNebula = sensor.inNebula;
    addLog(sensor.inNebula ? 'Entering nebula. Sensor range degraded.' : 'Clear of the nebula. Sensors recovering.', sensor.inNebula ? 'warn' : 'info');
  }
  const fresh = revealAround(sensor.range);
  if (fresh.length) broadcast({ t: 'reveal', cells: fresh });

  // discover points of interest
  for (const p of POIS) {
    if (state.discovered.has(p.id)) continue;
    if (Math.hypot(p.x - s.x, p.y - s.y) <= p.r + sensor.range * 0.8) {
      state.discovered.add(p.id);
      broadcast({ t: 'poi', poi: publicPoi(p) });
      addLog(`Sensors detect ${TYPE_LABEL[p.type]}: ${p.name}. ${p.desc}`, 'discovery');
    }
  }

  // damage: hits only land while someone is in engineering to answer them
  const engineeringStaffed = [...wss.clients].some((c) => c.station === 'engineering');
  if (MISSION.calm) {
    // free play: only during the final free-roam order, an occasional practice fault. No deadline, no hull damage, no asteroid hits.
    if (STAGES[mm.stage].roam && engineeringStaffed && !state.combat.active && state.tasks.length === 0) {
      state.eventCountdown -= DT;
      if (state.eventCountdown <= 0) {
        const healthy = SYSTEMS.filter((sys) => state.systems[sys] === 'ok');
        if (healthy.length) triggerDamage(pick(healthy));
        state.eventCountdown = 150 + Math.random() * 90;
      }
    }
  } else if (engineeringStaffed && !state.combat.active && state.tasks.length < pace().maxActive) {
    state.eventCountdown -= DT * (inAsteroids() ? 3 : 1);   // asteroid fields hurt three times as often
    if (state.eventCountdown <= 0) {
      const healthy = (MISSION.ambient || AMBIENT_SYSTEMS).filter((sys) => state.systems[sys] === 'ok');
      if (healthy.length) triggerDamage(pick(healthy));
      resetEventCountdown();
    }
  }

  // overdue repairs: the system drops fully offline until someone fixes it
  let escalated = false;
  for (const task of state.tasks) {
    if (task.status === 'active' && !task.calm && state.time >= task.deadlineAt) {
      task.status = 'critical';
      state.systems[task.system] = 'offline';
      addLog(`${cap(task.system)} OFFLINE. Repairs overdue!`, 'warn');
      escalated = true;
    }
  }
  if (escalated) broadcast(tasksMessage());

  // hull: every offline system bleeds it
  const offline = SYSTEMS.filter((sys) => state.systems[sys] === 'offline').length;
  if (offline) {
    state.hull = Math.max(0, state.hull - pace().drain * offline * DT);
    mm.stats.offlineSeconds += offline * DT;
  }

  // objectives first, so a docking on the last second still counts as a win
  updateObjective();
  if (mm.status === 'active') {
    if (state.hull <= 0) endMission('lost', 'hull');
    else if (!UNTIMED && mm.elapsed >= MISSION_SECONDS) endMission('lost', 'time');
  }

  broadcast(stateMessage(sensor));
}

// ---------------------------------------------------------------- go
// Put everything back to launch conditions. Used at boot and when the captain restarts the mission.
function newGame() {
  applyMission(MISSION);
  // the map: the base chart, plus this mission's hidden targets dropped at a random one of their candidate spots
  POIS.length = 0;
  POIS.push(...BASE_POIS);
  for (const st of STAGES) {
    if (!st.hidden) continue;
    const h = st.hidden, [x, y] = pick(h.spots);
    POIS.push({ id: h.id, type: h.type, name: h.name, x, y, r: h.r, desc: h.desc });
  }
  for (const p of MISSION.pois || []) POIS.push(Object.assign({}, p));
  MISSION_INFO = buildInfo();
  const start = MISSION.start || { x: 360, y: 2040, heading: 20 };
  state.time = 0;
  Object.assign(state.ship, { x: start.x, y: start.y, heading: start.heading, speed: 0 });
  Object.assign(state.helm, { targetHeading: start.heading, throttle: 0 });
  Object.assign(state.power, { engines: 75, sensors: 75, weapons: 50, shields: 50 });
  for (const sys of SYSTEMS) state.systems[sys] = 'ok';
  state.shield = SHIELD_MAX;
  state.lastShieldHit = -999;
  state.combat = newCombat();
  state.revealed.fill(0);
  state.discovered.clear();
  state.log = [];
  state.inNebula = false;
  state.lastEdgeWarn = -999;
  state.tasks = [];
  state.hull = 100;
  state.mission = {
    status: 'briefing', paused: false, pausedBy: null, stage: 0, progress: 0, elapsed: 0, activity: 'far', end: null,
    stats: { hits: 0, repairs: 0, offlineSeconds: 0, scans: 0, kills: 0, torpsFired: 0, torpsTaken: 0, torpsDodged: 0, torpsShot: 0 },
  };

  // The home port is in sensor range at launch, so mark it known from the start.
  const sensor = sensorStatus();
  revealAround(sensor.range);
  for (const p of POIS) {
    if (Math.hypot(p.x - state.ship.x, p.y - state.ship.y) <= p.r + sensor.range * 0.8) state.discovered.add(p.id);
  }
  state.log.push({ at: 0, msg: 'All stations report ready. Awaiting the captain\'s order to launch.', level: 'info' });
  resetEventCountdown(45);   // quiet start: no hit for the first ~45s of danger time
}

function boot() {
  newGame();
  setInterval(tick, 1000 / TICK_HZ);
  const pc = pace();
  console.log(`Crew size ${CREW}, ${state.difficulty}: a hit every ${Math.round(pc.interval[0])}-${Math.round(pc.interval[1])}s, ${Math.round(pc.deadline)}s to repair, up to ${pc.maxActive} at once${DEBUG ? '  [DEBUG on]' : ''}${SIM_SPEED !== 1 ? '  [SIM_SPEED ' + SIM_SPEED + 'x]' : ''}`);
  console.log(`Mission: ${MISSION_INFO.name} (${MISSIONS.length} available), ${UNTIMED ? 'no time limit' : Math.round(MISSION_SECONDS / 60 * 10) / 10 + ' min limit'}, ${SCAN_SECONDS}s scans at full sensor power`);

  server.listen(PORT, '0.0.0.0', () => {
    console.log('\nDEFIANT LAN online. Open one station per machine:\n');
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const n of nets[name]) {
        if (n.family !== 'IPv4' || n.internal) continue;
        console.log(`  bridge       http://${n.address}:${PORT}/bridge.html   (${name})`);
        console.log(`  engineering  http://${n.address}:${PORT}/engineering.html`);
      }
    }
    console.log(`\n  this machine: http://localhost:${PORT}\n`);
  });
}

boot();
