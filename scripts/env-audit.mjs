#!/usr/bin/env node
/**
 * EH1 — Executable 3AM Truth Pass (`scripts/env-audit.mjs`)
 *
 * Pure Node ESM acceptance harness (zero network calls, zero Convex calls):
 *  - Loads `src/geo/environment.ts`, `src/geo/ambient.ts`, and `src/geo/crowd.ts`
 *    directly from source via TypeScript in-memory transpilation.
 *  - Samples 40 deterministic channels spanning all 15 Carolinas hubs × 13 night
 *    timepoints (`21:00 -> 06:00` every 45m = 520 channel-timepoint samples).
 *  - Verifies:
 *    R1: Sleeping-room curtains (`closed` or `ajar`, exact 85%/15% over 20 homes) & `lights_out` regime + EH2 garnish rates
 *    R2: Closed-venue darkness (`interiorGain === 0`, `curtainState === 'closed'`, `roomLighting === 'dark'`)
 *    R3: Bakery/cafe pre-open prep glow (`preOpenPrep === true`, `interiorGain === 0.45` in `[openMin - 60, openMin)`)
 *    R4: Bar overnight operating wrap + after-hours `ajar` curtain & `0` interior gain
 *    R5: Zero outdoor night crowd (`pickIncidentalCrowd` returns `[]` whenever `daylight < 0.25`)
 *    R6: Ambient silence on closed venues & sleeping rooms (`murmurGain === 0`, `hissGain === 0`, `clinksActive === false`)
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import url from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');
const nodeRequire = createRequire(import.meta.url);
const tsModuleCache = new Map();

function loadTsModule(absFile) {
  const resolved = fs.existsSync(absFile)
    ? absFile
    : fs.existsSync(`${absFile}.ts`)
      ? `${absFile}.ts`
      : null;
  if (!resolved) {
    throw new Error(`Cannot resolve TypeScript module: ${absFile}`);
  }
  if (tsModuleCache.has(resolved)) {
    return tsModuleCache.get(resolved).exports;
  }

  const source = fs.readFileSync(resolved, 'utf8');
  const transpiled = ts.transpileModule(source, {
    fileName: resolved,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      isolatedModules: true,
    },
  });

  const mod = { exports: {} };
  tsModuleCache.set(resolved, mod);

  const localRequire = (specifier) => {
    if (specifier.startsWith('.')) {
      return loadTsModule(path.resolve(path.dirname(resolved), specifier));
    }
    return nodeRequire(specifier);
  };

  const wrapper = vm.runInThisContext(
    `(function (exports, require, module, __filename, __dirname) {\n${transpiled.outputText}\n})`,
    { filename: resolved },
  );
  wrapper(mod.exports, localRequire, mod, resolved, path.dirname(resolved));
  return mod.exports;
}

const env = loadTsModule(path.join(ROOT, 'src/geo/environment.ts'));
const ambient = loadTsModule(path.join(ROOT, 'src/geo/ambient.ts'));
const crowd = loadTsModule(path.join(ROOT, 'src/geo/crowd.ts'));

const hubsRaw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/geo/hubs.json'), 'utf8'));
const hubsList = Array.isArray(hubsRaw.hubs) ? hubsRaw.hubs : hubsRaw;
const HUB_SLUGS = hubsList.map((h) => h.slug);

if (HUB_SLUGS.length !== 15) {
  console.error(`Expected 15 hubs in data/geo/hubs.json, found ${HUB_SLUGS.length}`);
  process.exit(2);
}

// 13 night timepoints: 21:00 (1260) -> 06:00 (360) every 45 minutes
const NIGHT_MINUTES = Array.from({ length: 13 }, (_, i) => (21 * 60 + i * 45) % 1440);

function formatClock(min) {
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

// Build 40 deterministic channels covering all 15 hubs:
//  - Channels 1..20: 20 residential sleeper homes (indices 0..19 across hubs 0..14)
//  - Channels 21..24: 4 bakeries & cafes (pre-open prep verification)
//  - Channels 25..28: 4 bars (overnight wrap + ajar curtain after 02:00)
//  - Channels 29..34: 6 daytime venues (library, grocery, office, museum, bookstore, gym)
//  - Channels 35..40: 6 outdoor night scenes (street, park, attraction)
const CHANNELS = [];
for (let i = 0; i < 20; i++) {
  CHANNELS.push({
    ch: i + 1,
    hubSlug: HUB_SLUGS[i % HUB_SLUGS.length],
    kind: 'home',
    residentIdx: i,
    archetype: 'sleeper_home',
  });
}
for (let i = 0; i < 4; i++) {
  CHANNELS.push({
    ch: 21 + i,
    hubSlug: HUB_SLUGS[(i + 3) % HUB_SLUGS.length],
    kind: i % 2 === 0 ? 'bakery' : 'cafe',
    residentIdx: 30 + i,
    archetype: 'early_prep_venue',
  });
}
for (let i = 0; i < 4; i++) {
  CHANNELS.push({
    ch: 25 + i,
    hubSlug: HUB_SLUGS[(i + 7) % HUB_SLUGS.length],
    kind: 'bar',
    residentIdx: 40 + i,
    archetype: 'nightlife_bar',
  });
}
const DAY_VENUES = ['library', 'grocery', 'office', 'museum', 'bookstore', 'gym'];
for (let i = 0; i < DAY_VENUES.length; i++) {
  CHANNELS.push({
    ch: 29 + i,
    hubSlug: HUB_SLUGS[(i + 11) % HUB_SLUGS.length],
    kind: DAY_VENUES[i],
    residentIdx: 50 + i,
    archetype: 'day_venue',
  });
}
const OUTDOOR_KINDS = ['street', 'park', 'attraction', 'street', 'park', 'street'];
for (let i = 0; i < OUTDOOR_KINDS.length; i++) {
  CHANNELS.push({
    ch: 35 + i,
    hubSlug: HUB_SLUGS[(i + 5) % HUB_SLUGS.length],
    kind: OUTDOOR_KINDS[i],
    residentIdx: 60 + i,
    archetype: 'outdoor_night',
  });
}

const candidatePool = Array.from({ length: 24 }, (_, k) => ({
  idx: 100 + k,
  channelNumber: 200 + k,
  name: `Neighbor ${k + 1}`,
  color: '#d8ff3e',
  state: k % 3 === 0 ? 'at' : 'walking',
}));

const rules = {
  R1_sleeping_curtains_and_lights: { checked: 0, violations: [] },
  R2_closed_venue_darkness: { checked: 0, violations: [] },
  R3_bakery_preopen_prep_glow: { checked: 0, violations: [] },
  R4_bar_overnight_and_ajar: { checked: 0, violations: [] },
  R5_no_outdoor_night_crowd: { checked: 0, violations: [] },
  R6_ambient_silence_when_closed: { checked: 0, violations: [] },
};

const visitedHubs = new Set();
let totalSamples = 0;
let prepGlowHits = 0;

for (const chan of CHANNELS) {
  visitedHubs.add(chan.hubSlug);
  for (const minOfDay of NIGHT_MINUTES) {
    totalSamples++;
    const sleeping =
      chan.kind === 'home' && (minOfDay >= 22 * 60 + 30 || minOfDay < 6 * 60);
    const bedtimePrep = chan.kind === 'home' && minOfDay === 21 * 60 + 45;

    const snap = env.environmentSnapshot({
      hubSlug: chan.hubSlug,
      kind: chan.kind,
      residentIdx: chan.residentIdx,
      minOfDay,
      month: 3,
      tempF: 52,
      isRaining: false,
      windMph: 3,
      sleeping,
      bedtimePrep,
    });

    const isClosed = !snap.venue.isOpen;
    const mix = ambient.computeAmbientMix({
      kind: chan.kind,
      isRaining: false,
      isDaylight: snap.isDaylight,
      daylightLevel: snap.daylight,
      windMph: 3,
      isAsleep: sleeping,
      isClosed,
      fogLevel: snap.fogLevel,
      dawnBirds: snap.dawnBirds,
    });

    const tag = `CH${String(chan.ch).padStart(2, '0')}(${chan.hubSlug}/${chan.kind}@${formatClock(minOfDay)})`;

    // R1: Sleeping homes must have closed/ajar curtains & lights_out
    if (chan.kind === 'home' && (sleeping || bedtimePrep)) {
      rules.R1_sleeping_curtains_and_lights.checked++;
      if (snap.curtainState === 'open') {
        rules.R1_sleeping_curtains_and_lights.violations.push(`${tag}: curtainState='open' while sleeping/prep`);
      }
      if (sleeping && snap.roomLighting !== 'lights_out') {
        rules.R1_sleeping_curtains_and_lights.violations.push(`${tag}: roomLighting='${snap.roomLighting}' != 'lights_out'`);
      }
      if (bedtimePrep && snap.roomLighting !== 'bedside') {
        rules.R1_sleeping_curtains_and_lights.violations.push(`${tag}: roomLighting='${snap.roomLighting}' != 'bedside'`);
      }
    }

    // R2: Closed non-prep, non-bar venues must be completely dark & curtains closed
    if (chan.archetype === 'day_venue' && !snap.venue.isOpen) {
      rules.R2_closed_venue_darkness.checked++;
      if (snap.venue.interiorGain !== 0) {
        rules.R2_closed_venue_darkness.violations.push(`${tag}: interiorGain=${snap.venue.interiorGain} != 0`);
      }
      if (snap.curtainState !== 'closed') {
        rules.R2_closed_venue_darkness.violations.push(`${tag}: curtainState='${snap.curtainState}' != 'closed'`);
      }
      if (snap.roomLighting !== 'dark') {
        rules.R2_closed_venue_darkness.violations.push(`${tag}: roomLighting='${snap.roomLighting}' != 'dark'`);
      }
    }

    // R3: Bakery/cafe pre-open prep glow in [04:30, 05:30), dark before 04:30
    if (chan.archetype === 'early_prep_venue') {
      rules.R3_bakery_preopen_prep_glow.checked++;
      if (minOfDay === 270 || minOfDay === 315) {
        if (!snap.venue.preOpenPrep || snap.venue.interiorGain !== 0.45) {
          rules.R3_bakery_preopen_prep_glow.violations.push(
            `${tag}: expected preOpenPrep=true & interiorGain=0.45, got preOpenPrep=${snap.venue.preOpenPrep}, gain=${snap.venue.interiorGain}`,
          );
        } else {
          prepGlowHits++;
        }
      } else if (!snap.venue.isOpen && snap.venue.interiorGain !== 0) {
        rules.R3_bakery_preopen_prep_glow.violations.push(
          `${tag}: expected dark (0) outside prep/open window, got ${snap.venue.interiorGain}`,
        );
      }
    }

    // R4: Bar open across midnight (21:00..01:30), closingFade at 01:30, closed with 'ajar' curtain at 02:15..06:00
    if (chan.archetype === 'nightlife_bar') {
      rules.R4_bar_overnight_and_ajar.checked++;
      const inOpenSpan = minOfDay >= 16 * 60 || minOfDay < 2 * 60;
      if (inOpenSpan && !snap.venue.isOpen) {
        rules.R4_bar_overnight_and_ajar.violations.push(`${tag}: expected bar open before 02:00`);
      }
      if (minOfDay === 90 && snap.venue.closingFade !== 0.6) {
        rules.R4_bar_overnight_and_ajar.violations.push(`${tag}: expected closingFade=0.6 at 01:30, got ${snap.venue.closingFade}`);
      }
      if (!inOpenSpan) {
        if (snap.venue.isOpen || snap.venue.interiorGain !== 0) {
          rules.R4_bar_overnight_and_ajar.violations.push(`${tag}: expected bar closed & dark after 02:00`);
        }
        if (snap.curtainState !== 'ajar') {
          rules.R4_bar_overnight_and_ajar.violations.push(`${tag}: expected bar curtain 'ajar' after hours, got '${snap.curtainState}'`);
        }
      }
    }

    // R5: No outdoor crowd when night (daylight < 0.25)
    if (chan.archetype === 'outdoor_night' && snap.daylight < 0.25) {
      rules.R5_no_outdoor_night_crowd.checked++;
      const picked = crowd.pickIncidentalCrowd({
        candidates: candidatePool,
        selfIdx: chan.residentIdx,
        daylight: snap.daylight,
        sceneKind: chan.kind,
        sceneState: chan.kind === 'street' ? 'walking' : 'at',
        nowMin: minOfDay,
      });
      if (picked.length > 0) {
        rules.R5_no_outdoor_night_crowd.violations.push(`${tag}: expected 0 night crowd, got ${picked.length}`);
      }
    }

    // R6: Closed venues & sleeping homes must have zero interior murmur/hiss/clinks
    if (isClosed || sleeping) {
      rules.R6_ambient_silence_when_closed.checked++;
      if (mix.murmurGain !== 0 || mix.hissGain !== 0 || mix.clinksActive || mix.gymPulseActive) {
        rules.R6_ambient_silence_when_closed.violations.push(
          `${tag}: expected silent interior, got murmur=${mix.murmurGain}, hiss=${mix.hissGain}, clinks=${mix.clinksActive}`,
        );
      }
    }
  }
}

// Verify aggregate sleeping-home curtain & EH2 garnish distributions over the 20 home channels at 03:00
let ajarSleepers = 0;
let clockLeds = 0;
let nightlights = 0;
let tvSleepers = 0;
for (let idx = 0; idx < 20; idx++) {
  const c = env.curtainStateFor({ kind: 'home', residentIdx: idx, minOfDay: 180, sleeping: true });
  if (c === 'ajar') ajarSleepers++;
  const g = env.nightGarnishFor(idx, 180);
  if (g.hasAlarmClockLed) clockLeds++;
  if (g.hasNightlight) nightlights++;
  if (g.sleepsWithTvOn) tvSleepers++;
}
if (ajarSleepers !== 3) {
  rules.R1_sleeping_curtains_and_lights.violations.push(
    `Expected exact 3/20 (15%) ajar sleeping homes, got ${ajarSleepers}/20`,
  );
}
if (clockLeds < 10 || clockLeds > 14) {
  rules.R1_sleeping_curtains_and_lights.violations.push(`Clock LED count ${clockLeds}/20 outside 60% ±10%`);
}
if (nightlights < 2 || nightlights > 6) {
  rules.R1_sleeping_curtains_and_lights.violations.push(`Nightlight count ${nightlights}/20 outside 20% ±10%`);
}
if (tvSleepers < 1 || tvSleepers > 4) {
  rules.R1_sleeping_curtains_and_lights.violations.push(`Sleeps-with-TV count ${tvSleepers}/20 outside 10% ±10%`);
}
if (visitedHubs.size !== 15) {
  rules.R2_closed_venue_darkness.violations.push(`Visited ${visitedHubs.size}/15 hubs`);
}
if (prepGlowHits < 8) {
  rules.R3_bakery_preopen_prep_glow.violations.push(`Expected >= 8 bakery/cafe pre-open prep hits, got ${prepGlowHits}`);
}

const totalViolations = Object.values(rules).reduce((acc, r) => acc + r.violations.length, 0);

console.log('=== AI Town · EH1 3AM Environment Truth Pass ===');
console.log(
  `Channels: ${CHANNELS.length} · Hubs: ${visitedHubs.size}/15 · Night Timepoints: ${NIGHT_MINUTES.length} (21:00->06:00 @ 45m) · Samples: ${totalSamples}`,
);
for (const [name, r] of Object.entries(rules)) {
  const status = r.violations.length === 0 ? 'PASS' : `FAIL (${r.violations.length})`;
  console.log(`  [${status}] ${name} (${r.checked} checks)`);
  for (const v of r.violations.slice(0, 5)) {
    console.error(`    - ${v}`);
  }
}
console.log(
  `  [DIST] 3AM Homes (N=20): closed=${20 - ajarSleepers}/20 (85%) · ajar=${ajarSleepers}/20 (15%) · clockLED=${clockLeds}/20 · nightlight=${nightlights}/20 · tvOn=${tvSleepers}/20 · prepGlowHits=${prepGlowHits}`,
);

if (totalViolations > 0) {
  console.error(`EH1 AUDIT FAILED with ${totalViolations} violation(s).`);
  process.exit(1);
}
console.log('EH1 AUDIT PASSED: 0 violations across all 520 night samples.');
process.exit(0);
