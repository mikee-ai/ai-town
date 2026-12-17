import { httpRouter } from 'convex/server';
import { httpAction } from './_generated/server';
import { api } from './_generated/api';
import { registerAdsHttpRoutes } from './ads/httpApi';
import { registerAdminHttpRoutes } from './geo/adminHttp';
import { voiceTts, voiceTtsOptions } from './geo/voiceHttp';
import { handleReplicateWebhook } from './music';

const http = httpRouter();
registerAdminHttpRoutes(http);

// Town dialogue voice: short lines, proxy-held key, browser speech fallback.
http.route({ path: '/voice/tts', method: 'OPTIONS', handler: voiceTtsOptions });
http.route({ path: '/voice/tts', method: 'POST', handler: voiceTts });

// Self-serve ad platform: a business runs real placements inside the town.
registerAdsHttpRoutes(http);
http.route({
  path: '/replicate_webhook',
  method: 'POST',
  handler: handleReplicateWebhook,
});

http.route({
  path: '/channel-meta',
  method: 'GET',
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    const ch = Number(url.searchParams.get('ch') ?? '1');
    const clock = await ctx.runQuery(api.geo.sim.clock, {});
    const meta = await ctx.runQuery(api.geo.queries.channelShareMeta, {
      channelNumber: Number.isFinite(ch) ? ch : 1,
      minute: Math.floor(clock.minute),
    });
    if (meta) (meta as Record<string, unknown>).localTime = clock.label;
    if (!meta) {
      return new Response(JSON.stringify({ error: 'not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify(meta), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=15',
      },
    });
  }),
});

http.route({
  path: '/calendar-ics',
  method: 'GET',
  handler: httpAction(async (ctx, request) => {
    try {
      const url = new URL(request.url);
      const ch = Number(url.searchParams.get('ch') ?? '1');
      const days = Number(url.searchParams.get('days') ?? '7');
      if (!Number.isFinite(ch) || ch < 1 || ch > 1620) {
        return new Response('Invalid channel number', { status: 400 });
      }
      const res = await ctx.runQuery(api.geo.calendarAndPhotos.getPublicCharacterIcs, {
        channelNumber: Math.floor(ch),
        daysCount: Number.isFinite(days) ? Math.floor(days) : 7,
      });
      return new Response(res.ics, {
        status: 200,
        headers: {
          'Content-Type': 'text/calendar; charset=utf-8',
          'Content-Disposition': `inline; filename="${res.filename}"`,
          'Cache-Control': 'public, max-age=300',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/not found/i.test(msg)) {
        return new Response('Calendar feed not found', { status: 404 });
      }
      console.error('[calendar-ics] unexpected error:', msg);
      return new Response('Internal calendar error', { status: 500 });
    }
  }),
});

export default http;
