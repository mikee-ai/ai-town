#!/usr/bin/env node
/**
 * Headless channel check for the consequence engine.
 *
 * It answers one question with a real channel: after a due beat writes an
 * intent, is the resident actually at the beat's venue?
 *
 * The check is read-only and needs no deployment, so it runs before the schema
 * or the cron changes reach production:
 *   1. read the channel payload (resident, hub, places) and the live town clock
 *      from the query API, so the check runs at the minute the screen renders,
 *   2. take a real active storyline beat's venue as the intent,
 *   3. bundle the real `statusAt` / `positionAt` / `buildBeatIntent` code,
 *   4. render the before/after in headless Chrome and assert the DOM.
 *
 * Usage:
 *   node scripts/intent-channel-check.mjs [--channel 541] [--url https://aitown.tv]
 *
 * Exit 0 only when the resident walks toward the beat venue and then stands at
 * it, the plan is a different place, and the rendered body position moves.
 */

import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

const CHANNEL = Number(arg('channel', '541'));
const BASE_URL = arg('url', 'https://aitown.tv');
const CHROME =
  process.env.GOOGLE_CHROME ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

async function query(path, args) {
  const response = await fetch(`${BASE_URL}/api/query`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path, args, format: 'json' }),
  });
  if (!response.ok) throw new Error(`${path} answered HTTP ${response.status}`);
  const body = await response.json();
  if (body.status !== 'success') throw new Error(`${path} failed: ${body.errorMessage ?? 'unknown'}`);
  return body.value;
}

/** The live town clock the screen renders with: anchored or paused wins over the wall clock. */
async function queryClock() {
  const clock = await query('geo/sim:clock', {});
  if (!clock || !Number.isFinite(clock.minute)) throw new Error('the town clock has no minute');
  return clock;
}

/** The venue the beat names, resolved against the hub's real places. */
function pickVenue(payload) {
  const places = payload.hub?.places ?? [];
  const beat = (payload.events ?? []).find(
    (event) => event.kind === 'storyline' && event.placeName,
  );
  const fromBeat = beat ? places.find((place) => place.name === beat.placeName) : undefined;
  if (fromBeat) return { place: fromBeat, beat };
  // No active beat on this channel right now: use a real place that is not the
  // resident's planned stop, so the check still exercises the same path.
  const fallback = places.find((place) => place.name && place.name !== payload.resident?.homeName);
  return fallback ? { place: fallback, beat: null } : null;
}

const entry = `
import { statusAt, positionAt } from ${JSON.stringify(join(root, 'convex/geo/geometry.ts'))};
import { WALK_IN_MINUTES, buildBeatIntent } from ${JSON.stringify(join(root, 'convex/geo/intentLogic.ts'))};

const data = window.__AITOWN__;
const simMinute = data.simMinute;
const minute = ((simMinute % 1440) + 1440) % 1440;
const day = Math.floor(simMinute / 1440);
// The plan baseline is the day plan, never the intent the live row may carry.
const planAgent = { ...data.resident, currentIntent: undefined };
const plan = statusAt(planAgent, minute, day);
const planPos = positionAt(planAgent, data.hub, minute, day);
const beat = (sourceId, startSimMinute) =>
  buildBeatIntent({
    kind: 'storyline-beat',
    placeName: data.venue.name,
    placeId: data.venue.id,
    placeKind: data.venue.kind,
    reason: data.reason,
    sourceId,
    simMinute: startSimMinute,
    now: Date.now(),
  });
// An intent that started a full walk ago: the cast has arrived.
const intent = beat('storyline:headless-check', simMinute - WALK_IN_MINUTES);
const moved = intent ? statusAt({ ...planAgent, currentIntent: intent }, minute, day) : plan;
const movedPos = intent
  ? positionAt({ ...planAgent, currentIntent: intent }, data.hub, minute, day)
  : planPos;
// An intent that started five minutes ago: the cast is on the street.
const walkStart = simMinute - 5;
const walkIntent = beat('storyline:headless-walk', walkStart);
const walking = walkIntent
  ? statusAt({ ...planAgent, currentIntent: walkIntent }, minute, day)
  : plan;
const walkingPos = walkIntent
  ? positionAt({ ...planAgent, currentIntent: walkIntent }, data.hub, minute, day)
  : planPos;
const walkStartMinute = ((walkStart % 1440) + 1440) % 1440;
const walkStartDay = Math.floor(walkStart / 1440);
const walkStartPos = positionAt(planAgent, data.hub, walkStartMinute, walkStartDay);

const cell = (id, value) => {
  const el = document.getElementById(id);
  if (el) el.textContent = String(value);
};
const round = (n) => Number(n).toFixed(5);

cell('resident', data.resident.name);
cell('channel', data.channel);
cell('venue', data.venue.name);
cell('reason', data.reason);
cell('town-clock', data.clockLabel);
cell('town-minute', \`\${day}:\${String(Math.floor(minute / 60)).padStart(2, '0')}:\${String(minute % 60).padStart(2, '0')}\`);
cell('plan-place', plan.state === 'at' ? plan.placeName : plan.state === 'walking' ? 'walking to ' + plan.toName : 'home');
cell('moved-place', moved.state === 'at' ? moved.placeName : moved.state);
cell('moved-activity', moved.state === 'at' ? (moved.activity ?? '') : '');
cell('plan-pos', \`\${round(planPos.lat)},\${round(planPos.lng)}\`);
cell('moved-pos', \`\${round(movedPos.lat)},\${round(movedPos.lng)}\`);
cell('venue-pos', \`\${round(data.venue.lat)},\${round(data.venue.lng)}\`);
cell('walk-place', walking.state === 'walking' ? \`walking from \${walking.fromName} to \${walking.toName}\` : walking.state);
cell('walk-progress', walking.state === 'walking' ? Number(walking.progress).toFixed(3) : '');
cell('walk-start-pos', \`\${round(walkStartPos.lat)},\${round(walkStartPos.lng)}\`);
cell('walk-pos', \`\${round(walkingPos.lat)},\${round(walkingPos.lng)}\`);
document.title = 'intent-check-ready';
`;

function html(bundle, data) {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>intent-check</title></head>
<body>
  <h1 id="title">Consequence check</h1>
  <dl>
    <dt>channel</dt><dd id="channel"></dd>
    <dt>resident</dt><dd id="resident"></dd>
    <dt>town clock</dt><dd id="town-clock"></dd>
    <dt>town minute</dt><dd id="town-minute"></dd>
    <dt>beat venue</dt><dd id="venue"></dd>
    <dt>beat activity</dt><dd id="reason"></dd>
    <dt>plan place</dt><dd id="plan-place"></dd>
    <dt>place with intent</dt><dd id="moved-place"></dd>
    <dt>activity with intent</dt><dd id="moved-activity"></dd>
    <dt>plan position</dt><dd id="plan-pos"></dd>
    <dt>position with intent</dt><dd id="moved-pos"></dd>
    <dt>venue position</dt><dd id="venue-pos"></dd>
    <dt>walk-in status</dt><dd id="walk-place"></dd>
    <dt>walk-in progress</dt><dd id="walk-progress"></dd>
    <dt>walk-in start position</dt><dd id="walk-start-pos"></dd>
    <dt>walk-in position</dt><dd id="walk-pos"></dd>
  </dl>
  <script>window.__AITOWN__ = ${JSON.stringify(data)};</script>
  <script>${bundle}</script>
</body></html>`;
}

function listen(server) {
  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => resolvePromise(server.address().port));
  });
}

function textBetween(dom, id) {
  const pattern = new RegExp(`id="${id}"[^>]*>([^<]*)<`);
  return dom.match(pattern)?.[1] ?? '';
}

async function main() {
  if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME}`);

  const [payload, clock] = await Promise.all([query('geo/queries:watchChannel', { channelNumber: CHANNEL }), queryClock()]);
  if (!payload?.resident || !payload?.hub) throw new Error('channel payload has no resident or hub');
  const venue = pickVenue(payload);
  if (!venue?.place) throw new Error('no real hub place available for the intent');

  // The same minute the live screen renders, so the check proves the live channel.
  const simMinute = Math.floor(clock.minute);
  const reason = venue.beat
    ? venue.beat.title
    : `Heading to ${venue.place.name} for the afternoon`;
  const data = {
    channel: payload.resident.channelNumber ?? CHANNEL,
    resident: payload.resident,
    hub: payload.hub,
    simMinute,
    clockLabel: clock.label ?? '',
    venue: venue.place,
    reason,
  };

  const bundled = await esbuild.build({
    stdin: { contents: entry, resolveDir: root, loader: 'ts' },
    bundle: true,
    format: 'iife',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
  });
  const bundle = bundled.outputFiles[0].text;

  const page = html(bundle, data);
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(page);
  });
  const port = await listen(server);
  const profile = await mkdtemp(join(tmpdir(), 'aitown-intent-check-'));

  let dom = '';
  try {
    const { stdout } = await run(
      CHROME,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        `--user-data-dir=${profile}`,
        '--virtual-time-budget=4000',
        '--dump-dom',
        `http://127.0.0.1:${port}/`,
      ],
      { maxBuffer: 20 * 1024 * 1024 },
    );
    dom = stdout;
  } finally {
    server.close();
    await rm(profile, { recursive: true, force: true });
  }

  const observed = {
    channel: textBetween(dom, 'channel'),
    resident: textBetween(dom, 'resident'),
    venue: textBetween(dom, 'venue'),
    planPlace: textBetween(dom, 'plan-place'),
    movedPlace: textBetween(dom, 'moved-place'),
    movedActivity: textBetween(dom, 'moved-activity'),
    planPos: textBetween(dom, 'plan-pos'),
    movedPos: textBetween(dom, 'moved-pos'),
    venuePos: textBetween(dom, 'venue-pos'),
    walkPlace: textBetween(dom, 'walk-place'),
    walkProgress: textBetween(dom, 'walk-progress'),
    walkStartPos: textBetween(dom, 'walk-start-pos'),
    walkPos: textBetween(dom, 'walk-pos'),
  };

  const failures = [];
  if (!dom.includes('intent-check-ready')) failures.push('page did not finish computing the status');
  if (!observed.resident) failures.push('no resident rendered');
  if (observed.movedPlace !== data.venue.name) {
    failures.push(`intent place ${observed.movedPlace || '(none)'} != venue ${data.venue.name}`);
  }
  if (observed.planPlace === data.venue.name) {
    failures.push('the plan already put the resident at the venue, so the check proves nothing');
  }
  if (!observed.movedActivity) failures.push('the beat activity did not reach the status');
  if (observed.movedPos === observed.planPos) failures.push('the rendered position did not move');
  // The name is not enough: the body must render at the venue's own coordinates.
  const [movedLat, movedLng] = observed.movedPos.split(',').map(Number);
  const [venueLat, venueLng] = observed.venuePos.split(',').map(Number);
  if (!Number.isFinite(movedLat) || !Number.isFinite(movedLng)) {
    failures.push(`the moved position is not a coordinate pair: ${observed.movedPos || '(none)'}`);
  } else if (Math.abs(movedLat - venueLat) > 0.001 || Math.abs(movedLng - venueLng) > 0.001) {
    failures.push(`the body moved to ${observed.movedPos}, not the venue at ${observed.venuePos}`);
  }
  // The walk-in: five minutes in, the body is between the plan and the venue.
  if (!observed.walkPlace.startsWith('walking from')) {
    failures.push(`the walk-in is not a walk: ${observed.walkPlace || '(none)'}`);
  }
  if (!observed.walkPlace.includes(data.venue.name)) {
    failures.push(`the walk-in does not head for ${data.venue.name}: ${observed.walkPlace || '(none)'}`);
  }
  // Five minutes into a fifteen-minute walk is one third of the way.
  const progress = Number(observed.walkProgress);
  if (!Number.isFinite(progress) || Math.abs(progress - 1 / 3) > 0.01) {
    failures.push(`the walk progress ${observed.walkProgress || '(none)'} is not 5/15`);
  }
  const [walkLat, walkLng] = observed.walkPos.split(',').map(Number);
  const [walkStartLat, walkStartLng] = observed.walkStartPos.split(',').map(Number);
  if (![walkLat, walkLng, walkStartLat, walkStartLng].every(Number.isFinite)) {
    failures.push(`the walk-in positions are not coordinate pairs: ${observed.walkStartPos} -> ${observed.walkPos}`);
  } else {
    if (Math.hypot(walkLat - walkStartLat, walkLng - walkStartLng) <= 0.00001) {
      failures.push(`the walk-in starts at the venue already: ${observed.walkPos}`);
    }
    if (Math.hypot(walkLat - venueLat, walkLng - venueLng) <= 0.00001) {
      failures.push(`the walk-in has already arrived: ${observed.walkPos}`);
    }
  }

  console.log(`channel ${observed.channel} — ${observed.resident}`);
  console.log(`town clock: ${data.clockLabel} (minute ${simMinute})`);
  console.log(`beat venue: ${observed.venue} (${observed.venuePos})`);
  console.log(`plan place: ${observed.planPlace} at ${observed.planPos}`);
  console.log(`with intent: ${observed.movedPlace} at ${observed.movedPos}`);
  console.log(`activity: ${observed.movedActivity}`);
  console.log(`walk-in (5 min in): ${observed.walkPlace} at ${observed.walkPos} (progress ${observed.walkProgress})`);
  console.log(`walk-in started at ${observed.walkStartPos}`);
  if (failures.length) {
    console.error(`FAIL: ${failures.join('; ')}`);
    process.exit(1);
  }
  console.log('PASS: the cast walks toward the beat venue and arrives at it');
}

main().catch((error) => {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
