import { v } from 'convex/values';
import { internalMutation } from '../_generated/server';
import { Doc } from '../_generated/dataModel';
import { easternMinute } from './sim';

/**
 * E3 — Storm director (weather-driven storylines).
 *
 * Real Open-Meteo rows already flow into `hubWeather` every 30 minutes
 * (`geo/weather.ts syncAll`). When a hub's weather turns severe (thunderstorm
 * code or gusts > 25 mph) this module seeds a short storm storyline in the
 * SAME `geoStorylines` engine the World Director uses — so the ticker,
 * TownPanel, chat context and schedules all read it like any other arc:
 *
 *   severe weather  → warning beat + shelter-in-place beat at a REAL indoor
 *                     venue + grounded `event` memories for the cast whose
 *                     real schedules put them outdoors,
 *   skies clearing  → post-storm cleanup beat at a real waterfront/greenway
 *                     place + memories, storyline completes.
 *
 * Cost discipline: zero LLM calls — deterministic templates over real rows.
 * Nothing triggers during clear weather (covered by storm.test.ts).
 */

type WeatherRow = {
  hubSlug: string;
  hubName: string;
  condition: string;
  weatherCode: number;
  isRaining: boolean;
  windMph: number;
};

type Place = { name: string; kind: string; lat: number; lng: number };

const THUNDER_CODES = new Set([95, 96, 97]);
const SEVERE_WIND_MPH = 25;
const OUTDOOR_KINDS = new Set(['park', 'attraction', 'community']);
const INDOOR_KIND_PRIORITY = ['office', 'community', 'culture', 'market', 'library', 'cafe'];
const WATERFRONT = /water|creek|harbor|harbour|river|battery|pier|marsh|bay|landing|greenway/i;
const STORM_LIVE_MS = 4 * 60 * 60_000;

export function isSevere(w: Pick<WeatherRow, 'weatherCode' | 'windMph'>): boolean {
  return THUNDER_CODES.has(w.weatherCode) || w.windMph > SEVERE_WIND_MPH;
}

/** Nearest real indoor venue (straight-line distance) to an outdoor stop. */
export function nearestIndoor(hubPlaces: Place[], stop: { lat: number; lng: number }): Place | null {
  let best: Place | null = null;
  let bestD = Infinity;
  for (const p of hubPlaces) {
    if (!INDOOR_KIND_PRIORITY.includes(p.kind)) continue;
    const d = (p.lat - stop.lat) ** 2 + (p.lng - stop.lng) ** 2;
    if (d < bestD) {
      bestD = d;
      best = p;
    }
  }
  return best;
}

/** Real outdoor places a storm would clear — used by the post-storm cleanup beat. */
export function waterfrontPlace(hubPlaces: Place[]): Place | null {
  return hubPlaces.find((p) => WATERFRONT.test(p.name) || p.kind === 'park') ?? hubPlaces[0] ?? null;
}

/** Residents whose REAL schedule puts them outdoors today/weekend — the storm cast. */
export function outdoorCast(
  roster: Pick<Doc<'townsfolk'>, 'idx' | 'name' | 'day' | 'weekendDay'>[],
  max = 6,
): { hubSlug: string; idx: number; name: string }[] {
  const cast: { hubSlug: string; idx: number; name: string }[] = [];
  for (const r of roster) {
    const stops = [...r.day, ...(r.weekendDay ?? [])];
    const outdoors = stops.some((s) => OUTDOOR_KINDS.has(s.kind));
    if (outdoors) cast.push({ hubSlug: '', idx: r.idx, name: r.name });
    if (cast.length >= max) break;
  }
  return cast;
}

function stormBeats(
  shelter: { name: string },
  town: string,
  severeLabel: string,
  startSimMinute: number,
): Doc<'geoStorylines'>['beats'] {
  return [
    {
      title: `${severeLabel} warning for ${town}`,
      body: `${severeLabel} conditions moving in — foot traffic is heading for cover. Outdoor plans around ${town} are on hold until it passes.`,
      placeKinds: INDOOR_KIND_PRIORITY.slice(0, 3),
      places: [shelter.name],
      simMinuteDue: startSimMinute,
      status: 'due',
    },
    {
      title: `Riding it out at ${shelter.name}`,
      body: `The regulars are holed up at ${shelter.name} watching the rain hammer the windows; nobody is in a hurry to leave.`,
      placeKinds: INDOOR_KIND_PRIORITY.slice(0, 3),
      places: [shelter.name],
      simMinuteDue: startSimMinute + 90,
      status: 'due',
    },
  ];
}

function cleanupBeat(
  waterfront: { name: string },
  startSimMinute: number,
): Doc<'geoStorylines'>['beats'][number] {
  return {
    title: `After the storm — ${waterfront.name}`,
    body: `Skies are clearing and the block is checking on ${waterfront.name}: puddles to dodge, branches to clear, and the usual Carolina afternoon coming back.`,
    placeKinds: ['park', 'attraction'],
    places: [waterfront.name],
    simMinuteDue: startSimMinute + 240,
    status: 'due',
  };
}

async function activeStormFor(
  ctx: { db: any },
  hubSlug: string,
): Promise<Doc<'geoStorylines'> | null> {
  const storms = await ctx.db
    .query('geoStorylines')
    .withIndex('hub', (q: any) => q.eq('hubSlug', hubSlug).eq('phase', 'active'))
    .collect();
  return storms.find((s: Doc<'geoStorylines'>) => s.kind === 'storm') ?? null;
}

/**
 * Called by `geo/weather.saveWeatherBatch` after each 30-minute sync. Two
 * transitions are handled per hub, both idempotent:
 *   severe + no active storm → seed the storm storyline + warning event + memories
 *   clear   + active storm   → cleanup beat + memories + storyline completes
 */
export const onWeatherBatch = internalMutation({
  args: { rows: v.array(v.object({ hubSlug: v.string(), hubName: v.string(), condition: v.string(), weatherCode: v.number(), isRaining: v.boolean(), windMph: v.number() })) },
  handler: async (ctx, args) => {
    let seeded = 0;
    let cleared = 0;
    const now = Date.now();
    const simMin = easternMinute(now);

    for (const row of args.rows) {
      const hub = await ctx.db.query('hubs').withIndex('slug', (q: any) => q.eq('slug', row.hubSlug)).unique();
      if (!hub) continue;
      const severe = isSevere(row);

      if (severe) {
        const existing = await activeStormFor(ctx, row.hubSlug);
        if (existing) continue;

        const shelter = nearestIndoor(hub.places as Place[], { lat: hub.home.lat, lng: hub.home.lng });
        if (!shelter) continue;
        const roster: Doc<'townsfolk'>[] = await ctx.db
          .query('townsfolk')
          .withIndex('hub', (q: any) => q.eq('hubSlug', row.hubSlug))
          .take(120);
        if (roster.length < 3) continue;
        const cast = outdoorCast(roster).map((c) => ({ ...c, hubSlug: row.hubSlug }));

        const beats = stormBeats(shelter, hub.name, row.condition || 'Storm', simMin);
        const warningEvent = await ctx.db.insert('townEvents', {
          hubSlug: row.hubSlug,
          hubName: row.hubName,
          title: `${row.condition || 'Storm'} warning · ${hub.name}`,
          description: `${row.condition || 'Storm'} with wind ${Math.round(row.windMph)} mph — outdoor stops are on hold; the block is ducking into ${shelter.name}.`,
          kind: 'weather',
          activeUntil: now + STORM_LIVE_MS,
          createdAt: now,
        });
        beats[0].eventId = warningEvent;

        await ctx.db.insert('geoStorylines', {
          hubSlug: row.hubSlug,
          hubName: row.hubName,
          title: `${row.condition || 'Storm'} over ${hub.name}`,
          kind: 'storm',
          phase: 'active',
          beatIndex: 0,
          beats,
          participants: cast,
          startSimMinute: simMin,
          endSimMinute: simMin + 480,
          activeUntil: now + STORM_LIVE_MS,
          createdAt: now,
          updatedAt: now,
        });
        seeded++;

        // Grounded memories: only residents with real outdoor stops get one.
        for (const p of cast.slice(0, 4)) {
          await ctx.db.insert('geoMemories', {
            hubSlug: row.hubSlug,
            idx: p.idx,
            kind: 'event',
            text: `${row.condition || 'Storm'} rolled over ${hub.name} — I made for ${shelter.name} and let the rain do its thing outside.`,
            importance: 6,
            placeName: shelter.name,
            simMinute: simMin,
            createdAt: now,
          });
        }
      } else if (row.weatherCode < 51 && row.windMph <= SEVERE_WIND_MPH) {
        const storm = await activeStormFor(ctx, row.hubSlug);
        if (!storm) continue;

        const waterfront = waterfrontPlace(hub.places as Place[]);
        if (!waterfront) continue;

        const cleanupEvent = await ctx.db.insert('townEvents', {
          hubSlug: row.hubSlug,
          hubName: row.hubName,
          title: `After the storm — ${hub.name}`,
          description: `Skies cleared over ${hub.name}; the block is out checking on ${waterfront.name} — branches down, puddles everywhere, but the afternoon is back on.`,
          kind: 'weather',
          activeUntil: now + 2 * 60 * 60_000,
          createdAt: now,
        });

        await ctx.db.patch(storm._id, {
          beats: [...storm.beats, cleanupBeat(waterfront, simMin)],
          phase: 'complete',
          endSimMinute: simMin,
          activeUntil: now,
          updatedAt: now,
        });
        cleared++;
        void cleanupEvent;

        for (const p of storm.participants.slice(0, 4)) {
          await ctx.db.insert('geoMemories', {
            hubSlug: row.hubSlug,
            idx: p.idx,
            kind: 'event',
            text: `Storm finally blew through ${hub.name} — walked past ${waterfront.name} after; wet but glad to be out again.`,
            importance: 6,
            placeName: waterfront.name,
            simMinute: simMin,
            createdAt: now,
          });
        }
      }
    }
    return { ok: true, seeded, cleared };
  },
});
