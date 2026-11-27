import { httpRouter } from 'convex/server';
import { httpAction } from './_generated/server';
import { api } from './_generated/api';
import { registerAdminHttpRoutes } from './geo/adminHttp';
import { handleReplicateWebhook } from './music';

const http = httpRouter();
registerAdminHttpRoutes(http);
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

export default http;
