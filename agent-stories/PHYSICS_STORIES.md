# aitown.tv — Game Physics Backlog (vehicles · ragdolls · destruction · ballistics)

Story backlog for **AI Town · Carolinas** (`https://aitown.tv/`), scoped to *dynamic world
physics*: how things **drive** (vehicles), **fall** (ragdolls), **break** (destruction),
**hit** (collisions), and **fly** (ballistics). Written so an agent can pick up one story
cold, without reading the whole repo.

Companion backlogs (do not duplicate across files):
`CHARACTER_STORIES.md` (Epics F–I — on-screen people, walkable surfaces, secondary motion)
and `STORIES.md` (Epics A–E — backend/life/showbiz). This file owns everything with a
mass, a velocity, and an opinion about gravity that is not a walking resident. Epic G
(walkable surfaces, station slots, crowd separation) stays in `CHARACTER_STORIES.md`;
if a story here needs `groundYAt`, it imports the same contract, it does not re-implement it.

Legend: 🟢 one session · 🟡 1–2 sessions · 🔴 plan sub-tasks first
Priority: **P0** first · **P1** · **P2**

---

## 0. Ground truth (read before coding)

- **The engine is hand-rolled. Zero external dependencies.** `src/geo/stage3d/physics.ts`
  exports `StagePhysicsWorld` (actors map, particle pool, fixed-timestep accumulator,
  LCG-seeded `rand()`), `resolveCircleAABB2D`, `VerletChain`, `Pendulum2D`,
  `stepCriticalSpring`. No cannon-es, no Rapier, no ammo — and no ticket below may add one.
  If a story seems to need a full rigid-body solver, it is scoped wrong: re-scope to
  position-based dynamics or impulse exchange.
- **Fixed timestep, seeded, deterministic.** The accumulator in `stepActors` steps at 60 Hz
  with `dt` clamped to [0.001, 0.05]. Every new system steps inside the same accumulator and
  must produce identical state for identical seeds. Jest tests assert against seeded runs,
  never wall-clock.
- **Frame budget.** `physics.ts` header promises `< 0.4 ms/frame` at 60 FPS for P1–P6.
  Each story below carries its own budget line; keep it measured in the jest test named in
  **Accept**. Dormant state (ragdolls asleep, debris settled, projectiles despawned) must
  cost near zero — pool everything, never allocate per frame.
- **Perf targets the frame, not the town.** A frame renders ~1–12 actors plus scene props
  (`StageFrameInput.characters`). Physics lives per frame in `renderer.ts`
  (`private physics = new StagePhysicsWorld(420)`, `stepActors` call ~line 924) — every new
  system hooks there and nowhere else.
- **Units:** metres, Y up, origin at the actor's feet, floor y = 0 unless a scene surface
  says otherwise. Same conventions as the character backlog.
- **Tests:** `npm test -- src/geo/stage3d/stage3d.test.ts` (the physics section is around
  line 1080 — read it before adding to it). `npx tsc --noEmit` is mandatory. Live checks
  are manual on the site: `https://aitown.tv/?mode=tv&ch=<N>`, camera pills
  Cinema / Diorama / Close.
- **Deploy:** frontend-only like the character backlog — see `STORIES.md` § Deployment
  runbook (`rsync src/geo/` → spark, `npm run build`, restart `aitown-web.service`). No
  Convex deploy or migration unless a story says so.
- **The stream is live.** Never restart the production containers to test. Every story here
  ships **dormant by default**: a disabled-off flag, an empty manifest, or a zero-probability
  event, so a merged story changes nothing a viewer can see until a later story turns it on.
- **Shared tree.** Several agents work the same checkout (see the last ~80 lines of
  `PROGRESS.md` for in-flight races). Before editing, check `git status` for peer WIP in
  `src/geo/stage3d/` and never commit another story's half-finished file. One story per
  session: claim it in `PROGRESS.md`, ship it, record it, stop.

---

## Epic P — Foundations (collisions + dynamic bodies)

### P1 🟡 P0 — Broadphase, collision layers, collider manifest
**Needs:** none (start immediately).
**Why:** every `stepActors` call walks the full `sc.colliders` array per actor per frame
through `resolveCircleAABB2D`. With ~420 colliders in a cloned venue interior that is the
engine's hottest loop, and every later story (props, vehicles, debris, projectiles) adds
bodies to it. There are also no collision *layers* — a resident, a thrown ball, and a
delivery van all answer to the same wall. Fix the plumbing before adding bodies.
**Files:** `physics.ts` (new `Broadphase` class + `CollisionLayer` enum),
`renderer.ts` (`stepActors` call site ~line 924), `scenes.ts` (collider construction).
**Build:**
1. `CollisionLayer` flags: `WALL`, `FURNITURE`, `PROP`, `ACTOR`, `VEHICLE`, `DEBRIS`, with a
   per-collider `layer` + `mask` (who collides with whom). Default every existing collider
   to `WALL | FURNITURE` colliding with `ACTOR` only — behaviour today is bit-identical.
2. Uniform-grid `Broadphase` over the x/z plane (cell ~1.5 m): static colliders cached,
   dynamic bodies inserted per frame, queried by every circle test. It is an index over
   `sc.colliders`, not a second copy.
3. Extend the circle resolver to honour `layer`/`mask` and return the contact normal, not
   just a hit boolean — later stories need the normal for impulse exchange.
4. Keep `sc.colliders` as the source of truth.
**Accept:**
- [ ] Same pushout positions as today for identical inputs (old array path vs broadphase on
      500 randomized queries — assert equality).
- [ ] Frame budget: `stepActors` over 64 actors × 420 colliders × 120 frames stays under its
      existing wall time with the broadphase on.
- [ ] Jest: layer mask test — a `PROP` body collides with a `WALL` but ignores an `ACTOR`
      collider that the mask excludes.
- [ ] No visible change in the stream (this story is invisible by design).

### P2 🟢 P0 — Dynamic props: pushable, frictionful, sleepable
**Needs:** P1.
**Why:** the world is a movie set — residents glide past crates that might as well be
painted on the floor. Dynamic props are the substrate for debris (S1), the throwable ball
(T3), and impulse exchange into ragdolls (R2), and the first "is this place real?" tell a
viewer can see.
**Files:** `physics.ts` (new `PropBody` + `stepProps`), `scenes.ts` (blueprint props tagged
dynamic by kind: crates, balls, trash cans, buckets), `renderer.ts` (prop meshes offset from
physics state).
**Build:**
1. `PropBody`: 2D circle with `y`/`vy` (can drop off a step and land), `vx/vz`, `mass`,
   `radius`, `friction`, `restitution`, and a 4-state machine
   `resting → nudged → sliding → settling`. Fixed-size pool (start at 64), one body per
   eligible blueprint prop.
2. Step inside the shared accumulator: gravity until grounded, then planar friction decel;
   circle-vs-static-AABB through the P1 broadphase; circle-vs-circle between props.
3. Resident nudge: actor capsule overlapping a prop transfers an impulse proportional to
   actor speed and prop mass. The prop moves, not the resident — no tunnelling.
4. Sleep: under both velocity thresholds for 30 frames → stop integrating, wake on next
   contact. Sleeping bodies are masked out of the pool walk.
5. Draw: renderer reads prop positions from `StagePhysicsWorld`; draw-call count unchanged.
**Budget:** ≤ 0.05 ms/frame with 64 props, ≤ 8 awake.
**Accept:**
- [ ] Jest: actor driven through a crate over 120 frames — crate ends ≥ 0.3 m from start,
      actor final position matches the no-crate case within 1 cm.
- [ ] Determinism: same seed twice → byte-identical prop states.
- [ ] Sleep: settled prop's state object is unchanged over 600 frames.
- [ ] Budget test as above.
- [ ] Verify in browser (CH 110 kitchen / grocery aisles).

---

## Epic Q — Vehicles

### Q1 🟢 DONE — Delivery vans that actually drive
**Needs:** P1.
**Why:** hub street scenes show buildings with real street names (`realworld.ts`) but the
roads are empty. A town with driving, braking, parking delivery vans reads as a living
economy, and it is the on-ramp for actor yielding (Q2) and vehicle knockdowns (R2). This
story is the whole vehicle: drive, path, collide, park.
**Files:** `physics.ts` (new `VehicleBody` + `stepVehicles`), `scenes.ts` (per-hub lane
polylines derived from the `realworld.ts` street data; loading docks), `renderer.ts`
(van mesh: box body + 4 rotating wheels + brake/tail emissive quads).
**Build:**
1. Kinematic bicycle model: `pos (x,z)`, `heading`, `speed`, `steerAngle`, `wheelBase`,
   `maxSpeed`, `accel`, `brake`, `steerRate`, integrated at the fixed timestep — no drifting,
   no hand-of-god rotation.
2. Lane following: authored lane polylines (one per direction) per hub; pure-pursuit
   controller toward a lookahead point (lookahead ∝ speed); speed profile slows before
   turns and stops at flagged intersections while the crossing is occupied.
3. Intersections: a reservation rule — stop if any actor capsule, prop, or vehicle overlaps
   the rectangle 3 m ahead of the front bumper. No path planning, no traffic lights.
4. Collisions: vehicle-vs-static through P1; vehicle-vs-vehicle impulse exchange
   (restitution 0.2); vehicle-vs-actor emits a `nearMiss`/contact event for Q2 and R2.
5. Schedules: 1–3 delivery runs per hub — spawn at the edge, drive the lane, dwell at a
   flagged dock 20–40 s, despawn. Nothing allocated between spawns.
**Budget:** ≤ 0.03 ms/frame with 3 vans live.
**Accept:**
- [x] Pure-pursuit: van on a fixed lane polyline converges to ≤ 0.2 m cross-track error
      within 3 s. — `vehicles.test.ts` starts 1.5 m off the centre-line and reaches ≤ 0.2 m
      in 180 frames (3 s).
- [x] Bicycle model: steering radius ≈ `wheelBase / tan(steerAngle)` within 5%; yaw
      increases monotonically for a held left steer. — `vehicles.test.ts` holds 0.35 rad
      for 300 frames: radius matches within 5 %, yaw strictly increases every frame.
- [x] Stop test: van halts fully behind an actor crossing its lane and resumes after the
      lane clears. — `vehicles.test.ts`: bumper stops ≥ 0.1 m short of the walker, speed
      < 0.05 m/s, then > 1 m/s within 2 s of the lane clearing.
- [x] Determinism over 10 simulated seconds. — `vehicles.test.ts` replays 600 frames with a
      walker obstacle and compares the full body JSON; the fleet test replays 10 s too.
- [x] Verify in browser (any hub street scene, Cinema camera). — headless Chrome 158 on CH 0541
      (Dilworth, `?minute=1273&day=0`, walking → street scene, Cinema): `builtScene.kind =
      street`, lane `street_dilworth_east` z = 2.85 with docks `[-15, 6.5, 27.5]`, fleet 2 runs;
      the second run dwelled at dock 6.5 (arc 54.5) at speed 0. The drawn mesh and its collider
      both sit at world x = 16.88, z = 2.85, so the van is parked on its own collider. Proof:
      `agent-stories/proof/q1/q1-van-dwell-cinema-2026-12-11.png` (+ `.json`); 0 console errors.

**Landed:** `vehicles.ts` (lane sampling, bicycle model, pure pursuit, clearance braking,
impulse exchange, `DeliveryFleet`), `scenes.ts` (authored lane + 1–3 flagged docks per hub,
painted bays and loading platforms), `renderer.ts` (`appendCar3D` van) and
`StageNextRenderer.ts` (procedural van with spinning wheels and brake/tail emissive quads).
`npm test -- src/geo/stage3d/stage3d.test.ts` = 78/78, `vehicles.test.ts` = 6/6,
`npx tsc --noEmit` = 0, `npm run build` = OK.

### Q2 🟢 P1 — Street life: yielding, curb waits, near-miss events
**Needs:** Q1, P1.
**Why:** Q1 made vans physical but socially invisible — residents cross in front of them
like it's a parade float. A resident who *steps back* from a moving van is the cheapest
believability payoff in this backlog.
**Files:** `physics.ts` (`stepActors` steering block — vehicle-avoidance term),
`behavior.ts` (waypoint routes cross lanes; both sides read the same lane polylines).
**Build:**
1. Avoidance: an actor inside a danger cone ahead of a moving vehicle (cone widens with
   vehicle speed) gets a lateral steering force away from the lane plus a forward pause.
   Priority: vehicle > actor below speed threshold, so a jogger can still beat a docking van.
2. Curb waits: when a resident's route crosses a vehicle lane, insert a curb waypoint whose
   dwell ends when the lane's nearest vehicle is beyond a ~2.5 s time gap at closing speed.
   If the wait exceeds ~6 s they walk anyway — hesitation, then commitment.
3. `nearMiss`: vehicle passes within 1.2 m of an actor without contact → one-shot event on
   the world's event list. R2 consumes it; character-layer flavour is out of scope here.
4. Parked vans are ordinary colliders: while dwelling, the van's furniture-equivalent
   collider goes live and residents route around it with existing machinery.
**Accept:**
- [ ] Curb test: route across an occupied lane pauses ≥ 1.5 s and never intersects the van's
      swept path.
- [ ] Flinch test: actor 0.9 m from a passing van gains lateral velocity away from the lane,
      then resumes.
- [ ] No deadlock: 4 residents at one curb over 60 sim-seconds all eventually cross.
- [ ] Verify in browser.

---

## Epic R — Ragdolls

### R1 🟡 P0 — Scripted ragdoll: stumbles, faints, getting back up
**Needs:** none (start immediately).
**Why:** residents are rigid upright capsules with a hair chain (P2). Anyone who trips,
faints, or drops a load does it off-camera. A cheap scripted ragdoll — dormant almost
always, active for one resident for ~2 s — is the gap between "puppet" and "person" for the
stream's money shots (gym fails, fainting spells, ice).
**Files:** `physics.ts` (new `RagdollState` + `startRagdoll` / `stepRagdolls`),
`humanMesh.ts` (pose read-out while ragdolled), `characters.ts` (trigger plumbing:
scripted intents `stumble`, `faint`, `overload-drop`).
**Build:**
1. Dormant by default: one rig per active event, not per resident.
   `startRagdoll(actorId, kind, seed)` snapshots the pose and builds a 6-particle Verlet
   skeleton (head, pelvis, hands×2, feet×2 — segments via the existing `VerletChain`),
   rooted at the current pelvis position/velocity.
2. Step: gravity + ground friction; distance constraints preserve limb lengths; a soft
   constraint pins the pelvis to a decaying "get-up anchor" that walks the pelvis upright
   over the recovery window.
3. Kinds: `stumble` (2–3 stagger steps, recover standing), `faint` (crumple, stay down
   4–8 s, sit up, stand), `overload-drop` (bend, drop carried item, straighten). Recovery
   blends ragdoll → normal animation over the last 0.4 s so there is no pop.
4. Determinism: the rig takes the seeded RNG — same event and seed, same fall.
**Budget:** ≤ 0.03 ms/frame while one rig is live; ~0 dormant.
**Accept:**
- [x] Segment lengths stay within tolerance across the fall (same invariant the existing
      VerletChain test asserts).
- [x] Recovery: pelvis returns within 3 cm of its pre-event standing position.
- [x] Determinism: two seeded `faint` runs → identical final particle positions.
- [x] Isolation: a second resident's state map is unchanged during the event.
- [x] Verify in browser (CH 110 gym; a restaurant faint). — Live `https://aitown.tv/?mode=tv&ch=110`
      (CH 0110, Odell Latta, Ballantyne kitchen, night): `__ragdoll('faint', 110)` returns true,
      `__ragdollState(110)` climbs t 0.47 → 4.0 s with tilt pitch 0 → 1.55 rad (~89°) and roll
      −1.4 rad, and the captured frame shows the resident flat on the floor before the get-up.
      Restaurant case, live `?mode=tv&ch=169&minute=1140` (CH 0169 Colette Barr, Stone Mountain
      Grill, 19:00): `__ragdoll('faint', 169)` true, t 0.35 → 4.85 s, pitch 1.55 rad, roll
      −0.62 rad; the frame shows her standing at the booth, then flat along the bench, then up.
      Proof: `agent-stories/proof/r1-restaurant-faint/`.

### R2 🟢 P1 — Impulse knockdowns: vehicles, projectiles, props
**Needs:** R1, Q1, T1.
**Why:** Q2 made near-misses *feel* real; this story makes contact *matter*. A van that
clips a resident, a ball that catches someone, a crate shoved at speed — the resident goes
down and gets up. It stitches three tracks (vehicles, ballistics, ragdolls) into one system.
**Files:** `physics.ts` (event consumers `vehicleHit` / `projectileHit` / `propHit` →
`startRagdoll(actorId, 'knockdown', seed, impulse)`), `characters.ts` (`knockdown` kind —
heavier fall, longer recovery than `stumble`).
**Build:**
1. Impulse threshold: contact events carry a normal impulse; below `J_min` → reuse
   `stumble`; above → `knockdown` rig with initial particle velocities seeded from the
   contact impulse direction. One threshold, two outcomes — no continuum to tune.
2. `knockdown` rig: pelvis inherits the contact direction (damped); recovery window scales
   with impact speed (1.5–4 s); the get-up anchor starts displaced in the fall direction so
   the rise reads as effort.
3. Cooldown: an actor ragdolled in the last 8 s is immune to new knockdowns (may still
   stagger) — the stream must never become a wipeout reel.
4. Surface `knockedDown(actorId, byKind)` on the event list; downstream flavour elsewhere.
**Accept:**
- [ ] Threshold: identical contact geometry at 0.8× and 1.2× `J_min` yields `stumble` and
      `knockdown` respectively.
- [ ] Impulse: ragdoll initial pelvis velocity matches the contact normal within tolerance.
- [ ] Cooldown: a second contact inside 8 s spawns no second rig.
- [ ] Verify in browser.

---

## Epic S — Destruction

### S1 🟡 P1 — Breakable props and settling debris
**Needs:** P2, T1.
**Why:** venues that can take damage — a knocked-over bin, a shattered storefront window,
splintered crates — sell the town as a place with weather and bad drivers. Destruction is
authored, not simulated: pre-broken states plus debris bodies, which is all that survives
the frame budget at stream fidelity.
**Files:** `physics.ts` (new `Breakable` + `spawnDebris`), `venueCloner.ts` / `scenes.ts`
(blueprint props gain a `breakable` descriptor: debris count, sizes, shard colour),
`renderer.ts` (intact mesh ↔ broken-state mesh + debris instances).
**Build:**
1. `Breakable`: wraps a prop body with an impulse `threshold`, `state: intact|broken`, and a
   pre-authored debris recipe (`n` bodies, radii, restitution, lifetime). Window glass,
   crates, pots, trash-can lids to start.
2. Trigger: any P2/J3/Q1 contact above threshold flips `state → broken`, spawns `n` debris
   `PropBody`s with velocities radiating from the contact, and swaps the draw. Debris are
   just props — friction, sleep, and cleanup reuse P2 wholesale.
3. Shatter flash: 6–10 particles from the existing P4 pool on break — the eye reads
   particles first, physics second.
4. Cleanup: debris despawn after 30–90 s with a shrink-out; the intact prop respawns on a
   60–180 s schedule so the 24/7 stream never accumulates a junkyard. No permanent state.
**Budget:** ≤ 0.05 ms/frame with ≤ 24 debris awake.
**Accept:**
- [ ] Threshold: contact below threshold leaves the prop intact.
- [ ] Recipe: a break spawns exactly `n` debris with total volume within 20% of the intact
      prop's (no disappearing mass).
- [ ] Cleanup: after lifetime all debris are pooled and the intact prop is restored.
- [ ] Determinism over the full break–settle–despawn cycle.
- [ ] Verify in browser.

---

## Epic T — Ballistics

### T1 🟢 P1 — Projectile core: gravity, drag, bounce
**Needs:** P1.
**Why:** nothing in the town can fly, arc, or shatter. The projectile integrator is one
function but it unblocks three consumers: fireworks (T2), thrown balls (T3), and knockdowns
(R2). Ballistics first because it is the cheapest track to make fully correct and testable.
**Files:** `physics.ts` (new `Projectile` + `spawnProjectile` / `stepProjectiles`),
`renderer.ts` (draw via the existing instanced-particle path).
**Build:**
1. `Projectile`: full 3D `pos/vel`, `radius`, `mass`, `dragK`, `restitution`, `life`,
   `bounces`, `payload` tag, pooled, fixed max 128.
2. Integrate explicit Euler at the fixed timestep: quadratic drag (`-dragK·|v|·v`); ground
   bounce with restitution and tangential friction; max 3 bounces → rest → despawn into a
   P4 splash.
3. Intersections: sphere-vs-static-AABB through P1 (reflect about the contact normal scaled
   by restitution), sphere-vs-prop (normal impulse by mass ratio), sphere-vs-actor-capsule
   (impulse only — the reaction is R2's job).
4. Determinism: the only entry point is an explicit
   `physics.spawnProjectile({origin, velocity, …})` — ambient code paths never spawn.
**Budget:** ≤ 0.02 ms/frame with 16 live projectiles.
**Accept:**
- [x] Range: a 15 m/s 45° launch on level ground lands within 2% of the analytic vacuum
      range minus a stated drag correction.
- [x] Bounce: energy strictly decreasing; despawn after exactly 3 bounces.
- [x] Wall: sphere-vs-AABB reflection matches the normal-component prediction exactly.
- [x] Determinism: two seeded runs → identical trajectories.
- [x] Budget test as above.

### T2 🟢 P2 — Seeded fireworks and celebration shows
**Needs:** T1.
**Why:** the first thing anyone asks of ballistics is "can we shoot fireworks". Hub
celebrations (Friday fish fry, festival weekends per the town calendar) currently have no
spectacle. This story makes ballistics *visible* without touching any resident's behaviour.
**Files:** `physics.ts` (`FireworkShow` scheduler: queued launches with
`payload: 'shell'`, burst → particle fan), `scenes.ts` (per-hub show definitions: launch
points, start time, count), `renderer.ts` (burst particles get an emissive/colour treatment
through the existing particle shader path).
**Build:**
1. Shell lifecycle: strong upward launch; on apex or timer, despawn and emit 30–60 P4
   particles with per-kind colour recipes (peony, willow, crackle). The burst is pure
   particles — zero collision cost.
2. Seeded shows: `(seed, launchList)`; the same seed replays identically. Shows attach to
   the calendar the town already runs, capped at 1 live show per hub, 4 town-wide.
3. Budget enforcement: at most ~120 live particles and 4 airborne shells at once; the
   scheduler refuses overlapping shows.
4. Muzzle/crackle events go on the event list for the audio layer later — emitted regardless.
**Accept:**
- [ ] Determinism: same-seed show twice → identical trajectories and burst timings.
- [ ] Budget: peak live particles ≤ cap across a full show.
- [ ] Timing: launches align to the schedule within one tick.
- [ ] Verify in browser.

### T3 🟡 P1 — Throwables, the wind field, and the storm pass
**Needs:** P2, T1, R2.
**Why:** closes the loop on all five tracks: residents throw the P2 ball to each other
(collisions), the throw is an T1 projectile (ballistics), a bad throw can stagger the
catcher (R2's threshold), and a global wind field — which T1 explicitly deferred — arrives
here and is consumed by projectiles, rain, and the storm destruction pass (S1 through the
existing system).
**Files:** `physics.ts` (global `wind = {dirX, dirZ, gustMph}` consumed by
`stepProjectiles` and the actors' existing planar wind push; `ThrowIntent` API),
`behavior.ts` (pickup / throw toward a partner with seeded accuracy error),
`characters.ts` (throw pose hooks).
**Build:**
1. Wind field: one source of truth on the world, updated once per step from the same
   upstream weather that already feeds `windMph` into `stepActors`. Projectile drag becomes
   wind-relative: `|v−w|·(v−w)`. Actors' existing push reads the same field.
2. Throws: `physics.throw(actorId, targetPos, itemPropId)` computes a ballistic arc with a
   seeded angular error (σ ≈ 2–4°) and spawns the projectile with `payload: 'ball'`; the
   held prop hides while airborne, its P2 body transfers to the projectile, and re-spawns at
   the rest point. Any resident within pickup radius may pick it up again.
3. Catch: capsule intersecting the descending ball within a catch window → projectile
   despawns into their hold. A miss that hits above R2's `J_min` staggers — that is the
   whole consequence model.
4. Storm pass: when `gustMph` exceeds a hub threshold, the world flags ambient destructibles
   (loose signs, unsecured bins — blueprint-tagged) for the S1 threshold test every few
   seconds, so a storm destroys through the *existing* breakable path. No new code.
**Accept:**
- [ ] Wind: with constant crosswind `w`, a vacuum-range shot lands within 15% of the
      analytic `½·k·|w|·t²`-order displacement (assert against numeric integration).
- [ ] Throw/catch: seeded throw to a stationary catcher 6 m away catches ≥ 80% over 50 seeds.
- [ ] Storm: flagged bins with threshold below gust impulse break within one gust window;
      others don't.
- [ ] Verify in browser.

---

## Working order

```
P1 ──┬── P2 ──┬── S1 ──┐
     │        │        ├── T3
     ├── T1 ──┼── T2 ──┘
     │        └── T3
     └── Q1 ── Q2 ──┐
                    ├── R2
R1 ─────────────────┘
```

Startable now: **P1, Q1, R1** (independent roots). After P1: **P2, T1**. One story per
session — claim in `PROGRESS.md`, ship end-to-end (code, tests, deploy to spark, live check
on aitown.tv), tick the accept boxes, record in `PROGRESS.md`, commit
`<STORY-ID>: <title>`. Never commit a red gate; never tick a box you did not verify.
