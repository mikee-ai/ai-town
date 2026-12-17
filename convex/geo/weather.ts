import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { internalAction, internalMutation, internalQuery } from '../_generated/server';

const WMO_LABELS: Record<number, { label: string; rain: boolean }> = {
  0: { label: 'Clear sky', rain: false },
  1: { label: 'Mostly clear', rain: false },
  2: { label: 'Partly cloudy', rain: false },
  3: { label: 'Overcast', rain: false },
  45: { label: 'Foggy', rain: false },
  48: { label: 'Mist', rain: false },
  51: { label: 'Light drizzle', rain: true },
  53: { label: 'Drizzle', rain: true },
  55: { label: 'Steady drizzle', rain: true },
  61: { label: 'Light rain', rain: true },
  63: { label: 'Rain', rain: true },
  65: { label: 'Heavy rain', rain: true },
  71: { label: 'Light snow', rain: false },
  80: { label: 'Passing showers', rain: true },
  81: { label: 'Rain showers', rain: true },
  82: { label: 'Heavy showers', rain: true },
  95: { label: 'Thunderstorm', rain: true },
  96: { label: 'Storms', rain: true },
};

function decodeWmo(code: number) {
  return WMO_LABELS[code] ?? { label: code >= 50 ? 'Showers' : 'Clear', rain: code >= 51 && code <= 99 };
}

export const hubCoords = internalQuery({
  args: {},
  handler: async (ctx) => {
    const hubs = await ctx.db.query('hubs').collect();
    hubs.sort((a, b) => a.order - b.order);
    return hubs.map((h) => ({ slug: h.slug, name: h.name, lat: h.lat, lng: h.lng }));
  },
});

export const saveWeatherBatch = internalMutation({
  args: {
    rows: v.array(
      v.object({
        hubSlug: v.string(),
        hubName: v.string(),
        tempF: v.number(),
        feelsLikeF: v.number(),
        condition: v.string(),
        weatherCode: v.number(),
        isRaining: v.boolean(),
        windMph: v.number(),
        humidity: v.number(),
        isDaylight: v.boolean(),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    for (const r of args.rows) {
      const existing = await ctx.db
        .query('hubWeather')
        .withIndex('hub', (q) => q.eq('hubSlug', r.hubSlug))
        .unique();
      const rainStarted = r.isRaining && (!existing || !existing.isRaining);
      const doc = {
        hubSlug: r.hubSlug,
        tempF: r.tempF,
        feelsLikeF: r.feelsLikeF,
        condition: r.condition,
        weatherCode: r.weatherCode,
        isRaining: r.isRaining,
        windMph: r.windMph,
        humidity: r.humidity,
        isDaylight: r.isDaylight,
        updatedAt: now,
      };
      if (existing) await ctx.db.patch(existing._id, doc);
      else await ctx.db.insert('hubWeather', doc);

      if (rainStarted) {
        await ctx.db.insert('townEvents', {
          hubSlug: r.hubSlug,
          hubName: r.hubName,
          title: `${r.condition} over ${r.hubName}`,
          description: `${r.condition} moving across downtown (${Math.round(r.tempF)}°F, wind ${Math.round(r.windMph)} mph). Foot traffic is ducking under awnings.`,
          kind: 'weather',
          activeUntil: now + 90 * 60_000,
          createdAt: now,
        });
      }

      // E3 — storm director: seed/complete weather storylines on severe ↔ clear transitions.
      // Appended in its own pass AFTER all rows are upserted so the storm director reads fresh rows.
    }
    await ctx.runMutation(internal.geo.storm.onWeatherBatch, {
      rows: args.rows.map((r) => ({
        hubSlug: r.hubSlug,
        hubName: r.hubName,
        condition: r.condition,
        weatherCode: r.weatherCode,
        isRaining: r.isRaining,
        windMph: r.windMph,
      })),
    });
    return { updated: args.rows.length };
  },
});

/** Sync live Carolinas weather for all 15 towns in a single Open-Meteo batch call. */
export const syncAll = internalAction({
  args: {},
  handler: async (ctx): Promise<{ ok: boolean; count?: number; error?: string }> => {
    const hubs: { slug: string; name: string; lat: number; lng: number }[] = await ctx.runQuery(
      internal.geo.weather.hubCoords,
      {},
    );
    if (!hubs.length) return { ok: false, error: 'no hubs' };

    const lats = hubs.map((h) => h.lat.toFixed(4)).join(',');
    const lngs = hubs.map((h) => h.lng.toFixed(4)).join(',');
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lngs}` +
      `&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day` +
      `&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=America%2FNew_York`;

    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
      const json = await res.json();
      const items = Array.isArray(json) ? json : [json];
      const rows = hubs.map((h, i) => {
        const c = (items[i]?.current ?? {}) as Record<string, number>;
        const code = Number(c.weather_code ?? 0);
        const decoded = decodeWmo(code);
        return {
          hubSlug: h.slug,
          hubName: h.name,
          tempF: Number((c.temperature_2m ?? 58).toFixed(1)),
          feelsLikeF: Number((c.apparent_temperature ?? c.temperature_2m ?? 58).toFixed(1)),
          condition: decoded.label,
          weatherCode: code,
          isRaining: decoded.rain,
          windMph: Number((c.wind_speed_10m ?? 5).toFixed(1)),
          humidity: Number((c.relative_humidity_2m ?? 60).toFixed(0)),
          isDaylight: Boolean(c.is_day ?? 1),
        };
      });
      await ctx.runMutation(internal.geo.weather.saveWeatherBatch, { rows });
      return { ok: true, count: rows.length };
    } catch (err) {
      return { ok: false, error: String(err).slice(0, 200) };
    }
  },
});
