import { makeFunctionReference, type HttpRouter } from 'convex/server';
import { httpAction } from '../_generated/server';

/**
 * The generated `api` object is too deeply typed to pass through tsc's
 * instantiation limit from this module (TS2589), so the functions are referenced
 * by their registered names instead. The names are the module path and export
 * that `convex dev` generates, and a wrong one fails loudly on the first call.
 */
const ref = (type: 'query' | 'mutation', name: string) => makeFunctionReference<any, any, any>(name);

const signupRef = ref('mutation', 'ads/manage:signup');
const topupRef = ref('mutation', 'ads/manage:topup');
const createCampaignRef = ref('mutation', 'ads/manage:createCampaign');
const createCreativeRef = ref('mutation', 'ads/manage:createCreative');
const setCampaignStatusRef = ref('mutation', 'ads/manage:setCampaignStatus');
const myStatsRef = ref('query', 'ads/manage:myStats');
const serveSlotRef = ref('mutation', 'ads/serve:serveSlot');
const recordClickRef = ref('mutation', 'ads/serve:recordClick');

/**
 * Self-serve JSON API at `/api/ads/*`, so a business can run ads from curl, a
 * script, or the AdsPanel. The API key travels in `Authorization: Bearer` only —
 * a key in a query string would land in access logs and browser history.
 */

const JSON_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function bearer(request: Request): string {
  const url = new URL(request.url);
  if (url.searchParams.has('api_key') || url.searchParams.has('token')) {
    throw new Error('do not pass the api key in the URL; use Authorization: Bearer <key>');
  }
  const header = request.headers.get('authorization') ?? '';
  const match = /^bearer\s+(.+)$/i.exec(header.trim());
  if (!match) throw new Error('missing api key');
  return match[1].trim();
}

function statusFor(message: string): number {
  if (/do not pass|missing api key/i.test(message)) return 400;
  if (/invalid api key|suspended/i.test(message)) return 401;
  if (/not found/i.test(message)) return 404;
  if (/already registered/i.test(message)) return 409;
  return 400;
}

function failure(err: unknown): Response {
  const raw = err instanceof Error ? err.message : String(err);
  const message = raw
    .replace(/^\[CONVEX [^\]]+\]\s*/i, '')
    .replace(/^Uncaught Error:\s*/i, '')
    .split('\n')[0]
    .trim();
  return json(statusFor(message), { ok: false, error: message });
}

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad body');
    return parsed as Record<string, unknown>;
  } catch {
    throw new Error('body must be a JSON object');
  }
}

/**
 * The full schema makes Convex's generic instantiation too deep for tsc when the
 * function reference is passed directly (TS2589). These two wrappers are the
 * boundary: the handler code stays readable, and the args are validated by the
 * Convex function itself at call time.
 */
function runMutation(ctx: any, fn: unknown, args: Record<string, unknown>): Promise<any> {
  return ctx.runMutation(fn, args);
}

function runQuery(ctx: any, fn: unknown, args: Record<string, unknown>): Promise<any> {
  return ctx.runQuery(fn, args);
}

const num = (value: unknown, fallback = 0): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const str = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback);
const strList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

export function registerAdsHttpRoutes(http: HttpRouter): void {
  http.route({
    pathPrefix: '/api/ads/',
    method: 'OPTIONS',
    handler: httpAction(async () => new Response(null, { status: 204, headers: JSON_HEADERS })),
  });

  http.route({
    path: '/api/ads/signup',
    method: 'POST',
    handler: httpAction(async (ctx, request) => {
      try {
        const input = await body(request);
        const result = await runMutation(ctx, signupRef, {
          name: str(input.name),
          email: str(input.email),
        });
        return json(201, { ok: true, ...result });
      } catch (err) {
        return failure(err);
      }
    }),
  });

  http.route({
    path: '/api/ads/topup',
    method: 'POST',
    handler: httpAction(async (ctx, request) => {
      try {
        const input = await body(request);
        const result = await runMutation(ctx, topupRef, {
          apiKey: bearer(request),
          amountMicros: num(input.amountMicros),
        });
        return json(200, { ok: true, ...result });
      } catch (err) {
        return failure(err);
      }
    }),
  });

  http.route({
    path: '/api/ads/campaign',
    method: 'POST',
    handler: httpAction(async (ctx, request) => {
      try {
        const input = await body(request);
        const result = await runMutation(ctx, createCampaignRef, {
          apiKey: bearer(request),
          name: str(input.name),
          objective: input.objective === 'cpc' ? 'cpc' : 'cpm',
          bidMicros: num(input.bidMicros),
          dailyBudgetMicros: num(input.dailyBudgetMicros),
          totalBudgetMicros: num(input.totalBudgetMicros),
          startAtMs: num(input.startAtMs),
          endAtMs: num(input.endAtMs),
          hubSlugs: strList(input.hubSlugs),
          placementKinds: strList(input.placementKinds) as never,
        });
        return json(201, { ok: true, ...result });
      } catch (err) {
        return failure(err);
      }
    }),
  });

  http.route({
    path: '/api/ads/creative',
    method: 'POST',
    handler: httpAction(async (ctx, request) => {
      try {
        const input = await body(request);
        const result = await runMutation(ctx, createCreativeRef, {
          apiKey: bearer(request),
          campaignId: str(input.campaignId) as never,
          headline: str(input.headline),
          body: str(input.body),
          ctaLabel: str(input.ctaLabel),
          ctaUrl: str(input.ctaUrl),
          accentColor: str(input.accentColor),
          productName: str(input.productName) || undefined,
        });
        return json(201, { ok: true, ...result });
      } catch (err) {
        return failure(err);
      }
    }),
  });

  http.route({
    path: '/api/ads/status',
    method: 'POST',
    handler: httpAction(async (ctx, request) => {
      try {
        const input = await body(request);
        const wanted = str(input.status);
        const status = wanted === 'paused' || wanted === 'ended' || wanted === 'draft' ? wanted : 'active';
        const result = await runMutation(ctx, setCampaignStatusRef, {
          apiKey: bearer(request),
          campaignId: str(input.campaignId) as never,
          status,
        });
        return json(200, { ok: true, ...result });
      } catch (err) {
        return failure(err);
      }
    }),
  });

  http.route({
    path: '/api/ads/stats',
    method: 'POST',
    handler: httpAction(async (ctx, request) => {
      try {
        const result = await runQuery(ctx, myStatsRef, { apiKey: bearer(request) });
        return json(200, { ok: true, ...result });
      } catch (err) {
        return failure(err);
      }
    }),
  });

  /** Public: a viewer clicked a creative's button. Charges a cpc bid once. */
  http.route({
    path: '/api/ads/click',
    method: 'POST',
    handler: httpAction(async (ctx, request) => {
      try {
        const input = await body(request);
        const result = await runMutation(ctx, recordClickRef, {
          creativeId: str(input.creativeId) as never,
          viewerKey: str(input.viewerKey, 'anonymous'),
        });
        return json(200, { ok: true, ...result });
      } catch (err) {
        return failure(err);
      }
    }),
  });

  /** Public: a surface asks for a slot and is billed once for the impression. */
  http.route({
    path: '/api/ads/serve',
    method: 'POST',
    handler: httpAction(async (ctx, request) => {
      try {
        const input = await body(request);
        const placementKind = str(input.placementKind, 'billboard');
        const result = await runMutation(ctx, serveSlotRef, {
          placementKind: placementKind as never,
          hubSlug: str(input.hubSlug),
          venueKind: str(input.venueKind) || undefined,
          placeId: str(input.placeId) || undefined,
          viewerKey: str(input.viewerKey) || undefined,
          // The slot token is the auth on serve: billing needs the preview's
          // signature, so no api key or viewer key alone can bill a campaign.
          slotToken: str(input.slotToken) || undefined,
        });
        // A no-fill is a successful request with no ad. It must carry its
        // reason, and a 204 response may not have a body.
        return json(200, result);
      } catch (err) {
        return failure(err);
      }
    }),
  });
}
