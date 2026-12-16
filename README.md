# Defiant LAN

Cooperative LAN starship sim. One Node server holds all game state; every station
(bridge, engineering, ...) is just a browser page, so old laptops are fine.

## Run it

```bash
npm install
npm start
```

The server prints the LAN address(es), e.g. `http://192.168.1.20:3000`. On each machine
open that address and pick a station, or go straight to:

- `/bridge.html` - helm, navigation, stellar cartography
- `/engineering.html` - power distribution, damage control, repairs
- `/tactical.html` - weapons and the radar plot (optional third station)
- `/viewer.html` - the main viewer: a passive forward viewscreen for a TV or spare monitor (nobody plays it)

If other machines can't connect, check the firewall on the host: `sudo ufw allow 3000/tcp`.

Kiosk mode for extra immersion (any station):

```bash
chromium --kiosk http://HOST:3000/bridge.html
firefox --kiosk http://HOST:3000/engineering.html
```

Or press **F** on any station page for fullscreen. Needs Node 12+.

## Two-player setup

The game is tuned for two people: a captain on the bridge and an engineer.

1. **Host:** run `npm start` on any machine (it can be the bridge machine). It prints a ready-to-open
   bridge URL and engineering URL for every network address it has.
2. **Each station:** `./kiosk.sh bridge HOST:3000` on the bridge machine,
   `./kiosk.sh engineering HOST:3000` on the engineering machine (or just open the URLs in any
   browser). The script goes fullscreen, stops the screen from blanking, hides the pointer, and
   (Chromium) lets the page play sound before anyone clicks, which the repair klaxon needs.
   Leave kiosk mode with Alt+F4.
3. **Two ways to play it:** the engineer *stays* in the engineering room (calm, cooperative), or you
   both start on the bridge and the engineer *sprints* to the other room whenever the klaxon goes
   off (frantic, and the real point of the game). Hits land whenever an engineering station is
   connected, whether or not anyone is standing at it.
4. **Knowing who's where:** while a repair is open, the bridge banner says **ENGINEERING UNMANNED**
   until someone touches the engineering console (mouse, key or touch counts for 15 seconds), then
   switches to a calm *engineer on station*. If nobody shows up, the engineering machine sounds the
   klaxon every 9 seconds so it carries through the house.
5. **Talking:** browsers won't open a microphone on a plain `http://` LAN address, so voice chat is
   not built in. Use phones, walkie-talkies, or a raised voice. It suits the theme.
6. **Pausing:** `P` or the Pause button on either station freezes the ship, the clock and incoming
   hits (answer the door, feed the cats). If a station drops off the network mid-mission (laptop
   sleeps, wifi blip) the game pauses itself and waits for someone to press Resume.
7. **Difficulty:** the captain picks Easy, Normal or Hard on the briefing screen. It changes how
   often hits land, how long you get to repair, and how fast offline systems bleed hull. Hard is
   about 25% faster hits with a 25% shorter repair window; Easy is about 40% rarer hits with 50% longer.

**Keep the machines awake.** XFCE's power manager can override what the launcher sets. On each
station: Settings, Power Manager, Display tab: turn off blanking, sleep and switch-off; General tab:
set the lid-closed action to nothing; and turn off the screensaver / Light Locker. Using Firefox
instead of Chromium: Preferences, Privacy & Security, Permissions, Autoplay, Settings, then
allow audio and video for the server's address.

### Third station: Tactical (optional)

For three people, open `tactical.html` (or `./kiosk.sh tactical HOST:3000`) on a third machine.
Tactical owns the weapons: a big radar plot (north up, 400 units, with firing arcs and torpedo arrival times),
the target's hull and shields, Phaser (Q), Torpedo (E) and Point Defense (R), **Tab / click to pick the
target** (C releases it), plus the weapons and
shield power sliders. It can only touch those two sliders, so engineering keeps engines and sensors
and the repairs. While Tactical is connected, engineering's own Tactical panel steps aside and
shows the Reactor panel instead; if Tactical drops mid-fight, engineering takes the weapons back
automatically and the game does not pause. Tactical sees damage banners ("WEAPONS DAMAGED: tell
engineering!"), the ship's log, and can pause with P. Playing three-up, start the server with
`CREW=3` for the three-player pacing.

### Main viewer (optional, nobody plays it)

For a TV or a spare monitor, open `viewer.html` (or `./kiosk.sh viewer HOST:3000`). It is a forward
viewscreen: a first-person look out of the Defiant's bow at whatever is happening, drawn from the same
feed the other stations get. It has no controls and sends nothing to the server except its hello, so
it can never change the game, and leaving it on or unplugging it does not pause anything.

- **What it shows:** your own stars and drift as you fly, with speed streaks; starbases, wrecks, beacons,
  planets, asteroid fields and nebulae as they come into view; enemy ships with their shield bubbles;
  phaser beams, torpedoes, hits and explosions; the current objective bracketed with its range; a thin
  status frame (hull, shields, systems, orders, clock, speed, heading) and the ship's log as captions.
- **It only shows what the crew has found.** Hidden targets (the Ghost Signal transmitter and the
  listening post) do not appear until the sensors discover them, so the screen cannot spoil a search.
- **The camera follows the situation.** The briefing slowly pans to the nearest landmark. If the only
  hostiles are behind you for a moment, it cuts to an aft view and cuts back when something is ahead
  again. A win ends in a warp jump; a lost hull breaks the ship up.
- **Keys:** **M** music (same Off/Low/Med/High as the stations; there is no button), **S** its own sound
  effects on or off (phasers, torpedoes, hits, klaxon), **H** hide or show the status frame, **F** fullscreen.
  The choices are remembered per browser.
- **Old machines:** it renders at 1280 wide at most and scales up, so a 1080p TV is no heavier than 720p.
  In a headless browser with no GPU it held about 53 fps at 720p in a four-ship fight; on a real machine
  with any graphics acceleration it should do better. If it ever stutters, press H (less drawing) or run
  it on the faster of your machines.

## The missions

The server starts in a **briefing**: the world is frozen so everyone can get to their stations. The
bridge shows which stations are connected, and the captain picks the **mission** from the row of cards at
the top, picks a difficulty, and presses **Begin mission** (or Enter). Choosing a mission rebuilds every
station's screen. The choice survives **Fly again**.

| Mission | Clock | What it is about |
| --- | --- | --- |
| **Operation Silent Beacon** | 20 min | The original. Scan a wreck, download a beacon, survive the ambush, dock. Balanced. |
| **Stormfront** | 7 min | A relief run through an ion storm: no enemies, but hits come about 2.6x as often, can break any of the four systems, up to two at once, and sensors are 20% shorter. Dock at Kessar IV (8 seconds, holding still), then run home. This is the repair mission: keep the engineer busy while the pilot flies. |
| **Kessar Defense** | 16 min | Link up with the colony's defense grid, then break a raid in waves (Normal: raider, interceptor, raider, interceptor; Hard adds a warden), then take the wounded aboard. The combat mission: arcs, targeting, point defense. |
| **Ghost Signal** | 16 min | A hunt. The source of a signal is hidden and **placed at a random one of several spots every flight**. There is no sector to fly to: the bridge gets a signal strength (stronger means closer) and a warmer/colder trend, sensor power stretches the range, and past 70% the signal resolves to a coarse compass bearing. Find and scan two transmitters, fight the guardians (interceptors), and dock. |
| **Shakedown Cruise** | none | Free play and tutorial. Five short lessons, one per skill, then free roam. No clock, nothing can hurt the ship, every station gets coaching tips. See below. |

Missions are data: the `MISSIONS` table in `server.js`. A stage is `scan`, `dock`, `combat`, `power` or
`drill`, with options for scan time, dock time, range, its own waves, or a hidden target with candidate
spots; a mission can set its start position, clock, `hitRate`, `maxActive`, `ambient` systems and
`sensorMul`, or be `untimed` and `calm` (the Shakedown Cruise flags). `MISSION=stormfront npm start`
boots straight into one (handy when testing).

### Shakedown Cruise (free play)

Pick the last card in the briefing, or boot straight into it with `MISSION=shakedown npm start`. It is
meant for a first evening with the ship, or for anyone who just wants to cruise around.

- **No pressure.** There is no clock (the bridge shows elapsed time instead), no hull loss, no
  difficulty setting and no score. Pause any time with P.
- **Five lessons, one per skill**, each with a coach panel on every station (the tip is written for that
  station's job):
  1. *Helm*: fly to the training buoy and stop beside it.
  2. *Power*: engineering gives the sensors 90% and holds it.
  3. *Sensors*: scan the Test Hulk (scans run at double speed here).
  4. *Repairs*: a simulated weapons fault appears on engineering. **This lesson needs an engineering
     station connected**; the captain can press N to skip it if nobody is there.
  5. *Weapons*: two training drones. Their torpedoes are practice rounds that burst harmlessly on the
     shields, so the crew can learn dodging, arcs, targeting and point defense safely. Torpedoes
     restock by themselves.
- **Free roam.** After lesson 5 the sector is yours: nebula, asteroid belt, rift, the beacon, the wreck.
  While an engineering station is connected, it gets a practice fault with no deadline about 90 seconds
  in and then every 150-240 s: the system runs at half power until it is fixed, with no klaxon, no screen
  shake and no penalty. To turn these off,
  delete the `roam` block in `tick()` in `server.js`. Dock at Starbase 74 whenever you like to finish.
- **Coach panel keys**: **T** hides or shows the panel (remembered per station); **N** on the bridge
  skips the current lesson. The main viewer shows the lesson in its objective line.
- **Music** stays in a calm mood the whole way: no tense or combat score, even during the drone fight.
- The end card reports time aboard, practice repairs, scans, drones destroyed and practice torpedoes
  dodged or shot down.

### Silent Beacon in detail

Four orders, in sequence:

1. **Scan the wreck of the USS Pathfinder** (sector I-10)
2. **Download the Silent Beacon data log** (sector K-2)
3. **Destroy the hostile ships** (they find you after the beacon download)
4. **Return to Starbase 74 and dock** (sector B-11)

The current target's sector pulses on the bridge map. To scan, get within 120 units and slow to
6 u/s or less; to dock, get within 70 units and slow to 2 u/s or less. **Scan speed follows
sensor power**, so engineering can divert power to sensors to speed it up (and a damaged or
unpowered sensor array stops it). Progress pauses, not resets, if you drift away.

**You lose if** the clock runs out, or the hull hits 0. Hull only drops when systems
are neglected: every *offline* system bleeds 0.4% per second, and a hit inside the Dross Belt
costs 5%. Fast repairs are what keep the ship alive.

Win or lose, every station shows an after-action report, and the bridge can **Fly again**
(Enter) to reset everything to a fresh briefing without restarting the server.

The route is about 5,700 units, roughly 8 minutes of straight flying at the default power split
plus scan time, so there is slack for repairs and detours. The shortcut from the wreck to the
beacon cuts through the Dross Belt; the way home crosses the Calder Veil nebula.

```bash
MISSION_MINUTES=30 npm start    # override every mission's clock
SCAN_SECONDS=20 npm start       # faster scans (default 30 at full sensor power)
MISSION=ghost-signal npm start  # boot into a particular mission
```

## Combat: the ambush

When the beacon download finishes, hostiles drop out of warp 300 units or so away. What turns up
depends on difficulty, and the rest of the squadron arrives on a timer (the plot says "more ships
inbound" until they do):

| Difficulty | Squadron |
| --- | --- |
| Easy | Vorrak raider |
| Normal | raider, then a Kess interceptor 40s later |
| Hard | raider, interceptor after 25s, Dren warden after 50s |

| Ship | Hull / shield | Behaviour |
| --- | --- | --- |
| **Vorrak raider** | 170 / 110 | The all-rounder. Holds 150-250 out, fires torpedoes (salvo of two on Hard), beam inside 150. |
| **Kess interceptor** | 50 / 40 | Fast and nimble, no torpedoes. Dives to 80-130 and bites with a beam (range 110) that drains shields and stops them regenerating. Fragile. |
| **Dren warden** | 240 / 160 | Slow and heavy. Sits 285-335 out, beyond phaser range, and lobs a **salvo of three** slow torpedoes (13 u/s, hits 1.2x) every 15-20s. No beam: someone has to close in or wait for it to come to you. |

The crew has to decide what dies first. A raider is the torpedo threat, an interceptor is the one that
wrecks shields, the warden is the big salvo. The mission objective completes when all of them are gone.

**Firing arcs.** The ship has to be pointed at what you want to shoot (set `ARCS=0` for all-round fire):

- **Phasers** cover 100 degrees either side of the bow, so there is a blind spot astern.
- **Torpedoes** have a forward tube (45 degrees either side of the bow) and an aft tube (45 degrees either side
  of the stern). They share one reload. Broadside is a dead zone, so the pilot has to swing the bow round for a torpedo.
- **Point defense** is all-round.
- The plot draws the arcs. When a shot is refused for the arc, tactical is told which way the pilot should turn
  ("tell the pilot to turn 40 degrees to port") and the bridge gets the same advice.

**Targeting.** With nothing selected, Q and E go for the nearest enemy that weapon can actually hit.
Tab (or clicking a ship on the tactical plot) locks a specific one; a locked target out of arc is refused
rather than quietly swapped. C releases it. On the Tactical station and, when there is no Tactical station, on
engineering.

The two stations have different jobs:

- **Bridge (pilot):** fly. The map snaps to the close-up view, shows every ship, torpedo and your firing arcs.
  Stay out of enemy beam range (red rings) and keep the bow on whatever tactical is shooting.
  Torpedoes home in but are slower than a ship at full engines and burn out, so **turning and running
  directly away from a raider torpedo works**, at the cost of leaving phaser range; the warden's slow
  torpedoes turn more slowly and can be sidestepped by cutting across their nose. Sitting still gets you hit.
- **Engineering (tactical):** the Tactical panel replaces the Reactor panel while the fight lasts.
  It has a radar (north up, same bearings the bridge uses), the target's hull and shields, your
  shields, and three weapons: **Phaser (Q)** needs charge, range and arc, **Torpedo (E)** reloads slowly, homes in
  and needs the tube arc, and **Defense (R)** shoots down the nearest incoming torpedo once it is within 150 units.
  Call torpedo bearings out loud, because the radar shows them but the pilot is busy.
- **Power is four-way** (budget 250): engines, sensors, weapons, shields. Weapons power speeds
  phaser charge and torpedo reload; shield power speeds shield regeneration. Raising one slider
  takes from whichever of the others is biggest.
- **Shields (60) absorb torpedo hits.** A hit that gets through costs hull and breaks a random
  system, *including weapons and shields*, and the same repair puzzles apply. A broken weapons
  system can't fire, and a broken shield system reads zero.
- Random ambient hits pause during the fight; the enemy is the source of damage.
- **Point defense (R)** costs one phaser shot of charge (25) and has to be fired inside 150 units, so
  every intercept is a shot not fired at the enemy. An engineer who does nothing but defend never
  takes a hit, but the fight drags and shields regenerate. On Hard the raider fires salvos of two
  torpedoes a second apart and the warden three, which default power cannot keep up with: move power to weapons.
- Easy / Normal / Hard changes how often the raider fires (every 8-13s / 6-9s / 7-11s with two at a
  time) and how hard the torpedoes hit (24 / 30 / 36).

## Bridge controls

| Key | Action |
| --- | --- |
| Enter | begin the mission / fly again |
| P | pause / resume (works on every station) |
| M | music volume: Off / Low / Med / High (works on every station) |
| Arrows / A D | change course 5 degrees (hold Shift for 1) |
| W / S | impulse up / down |
| X or Space | all stop |
| Z | toggle sector / local map (auto-switches to local in a fight) |
| N | Shakedown Cruise only: skip the current lesson |
| T | Shakedown Cruise only (any station): hide / show the coach panel |
| F | fullscreen |
| Click map | set course toward that point |

## Music

The score is made live in the browser (WebAudio, no audio files) and follows what is happening on the
ship. Every station works the mood out from the same state, so all the machines stay in step without
any extra network traffic, and each machine keeps its own volume.

| Situation | What you hear |
| --- | --- |
| Briefing | slow, open pads with a few drifting notes |
| Under way | the same bed, a little brighter; it tightens as the clock runs down or the hull takes damage |
| Searching (Ghost Signal) | hollow modal pads, plus a **sonar ping** that speeds up and climbs in pitch as the signal gets hot, and doubles once the bearing shows |
| Something broken, or a lull between waves | slow heartbeat, minor chords |
| Combat | 128 bpm drive: bass, drums and a pulsing arpeggio. More ships, a low hull or dead shields push it up to about 138 bpm with hats and drum fills |
| Victory / defeat | a short fanfare or a slow fall, then a bed to match |

Short stingers mark first contact, reinforcements, a kill, a finished objective, victory and defeat.
Stormfront adds wind and distant thunder. The Shakedown Cruise never goes tense: even the drone fight
stays at a light level, and practice faults get a soft chime instead of an alarm. Klaxons, hits and torpedo blasts duck the music for a moment so
they always cut through.

- **Music button** in the top bar, or the **M** key: Off, Low, Med, High. The choice is remembered per
  station (browser localStorage). The button pulses until the browser lets the page make sound
  (click once anywhere); the kiosk launcher's autoplay flag makes that unnecessary on Chromium.
- It stays reachable on the briefing and pause screens, which is when most of the dead time is.
- The sonar ping belongs to the music: with Music set to Off the ping is silent (the signal bar and the
  status line still show everything).
- Cost: a few dozen oscillators and filters plus one reverb. If an old machine stutters, set that one
  station to Off; the others are unaffected.

Tuning lives at the top of `public/music.js`: the chord tables (`PROG`), how each mood is built
(`plan()`), and the base volume (`BASE`, near the bottom). The main viewer plays the same score through
`Music.attach('viewer', { button: false })`, so it has the M key but no button.

## How it works

- `server.js` - 10 Hz simulation: movement, fog of war, sensors, points of interest, power budget, missions (the `MISSIONS` table), combat (enemy types and waves, firing arcs, torpedoes, phasers, shields).
- `public/net.js` - shared websocket client with auto-reconnect. A station that drops
  (sleeping laptop, wifi blip) says hello again and gets the whole picture back.
- `public/bridge.html`, `public/engineering.html`, `public/tactical.html` - the stations. No game logic client-side.
- `public/coach.js` - the per-station lesson panel for the Shakedown Cruise (created by `mission-ui.js`; hidden in every other mission).
- `public/viewer.html`, `public/viewer.js` - the passive main viewer: a perspective renderer (stars on a sphere, indexed low-poly
  ships and stations, painter's sort) over the same websocket feed. It listens only, and does not use `mission-ui.js`.
- The simulation freezes when nobody is connected.

Engines and sensors share one reactor budget (150): raising one squeezes the other.
Engineering sets power; the bridge feels it in speed, turn rate and sensor range.

Engineering and tactical keys: **Q** phaser, **E** torpedo, **R** point defense, **Tab** next target, **C** release target, **P** pause, **F** fullscreen.

## Damage and repairs

Every so often the ship takes a hit (plasma surge, micrometeoroid, ...). One system, engines
or sensors, goes **damaged** (half output) and a repair task appears on the engineering
station. Everyone gets the shake, red flash and alarm. The bridge sees a damage banner with
the countdown, so someone has to leave their post and run to engineering.

- **Repair in time:** system restored.
- **Too slow:** the system goes **offline** (zero output) until it is fixed.
- Five puzzle types, and each system draws from its own three so a shield hit does not feel like an engine hit:
  - *Realign emitter array* (engines, sensors, weapons): tune three sliders by watching one resonance meter, then hold it.
  - *Restore conduit sequence* (engines, weapons, shields): watch four pads light up, repeat the pattern (a mistake replays it).
  - *Retune the frequency* (sensors, shields): three dials reshape your wave; overlay it on the target and hold the match.
  - *Reroute the conduits* (sensors, weapons): connect five conduits to the terminal with the same colour and symbol. A wrong terminal drops the connection.
  - *Purge the plasma line* (engines, shields): pressure keeps climbing; hold VENT (or the space bar) to keep the gauge in the green band for 6 seconds straight. Hit 100% and the clock restarts.
  - Colour is never the only cue (every wire has a symbol and a name).
  - `DEBUG=1`: `{t:'debug', cmd:'damage', system:'sensors', type:'wires'}` forces a particular puzzle.
- Hits only land while an engineering station is connected, never stack on a damaged
  system, and the whole thing pauses when nobody is connected.
- Flying through the Dross Belt (now a big field, radius 300) triples how fast the next hit arrives, so the shortcut costs about 5% hull and no real time. Going around is slower but clean. Your call.
- Browsers only allow sound after a click or keypress: click once on each station (the Music button pulses until you do).

### Crew size

Pacing scales with how many people are playing:

```bash
CREW=1 npm start    # solo: slower hits, 100s to repair, one at a time
CREW=2 npm start    # default: a hit every 55-85s, 75s to repair, one at a time
CREW=3 npm start    # a hit every 40-65s, 60s to repair, two at once
```

## Tuning

Everything lives at the top of `server.js` (map size, speeds, sensor range, power budget,
`CREW_CFG` pacing) and the `POIS` list (handwritten map objects).
