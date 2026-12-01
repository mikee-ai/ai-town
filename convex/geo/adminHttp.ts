import type { HttpRouter } from 'convex/server';
import { api } from '../_generated/api';
import { httpAction } from '../_generated/server';
import { requireAdminToken } from './admin';
import { base64ToUint8Array } from './calendarAndPhotosLogic';

/**
 * Authenticated HTTP REST API (`/admin-api/*`) for connecting AI Town characters
 * to real eSIMs and Gmail accounts from CLI scripts, phone-farm automation, or curl.
 *
 * Security invariants:
 *   - Admin token MUST arrive in `Authorization: Bearer <token>` or `X-Admin-Token` header.
 *   - Tokens in URL query strings (`?token=...`) are rejected with HTTP 400 so credentials
 *     never leak into access logs, proxy traces, or browser history.
 *   - Every response sets `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
 */

const JSON_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

export function jsonAdminResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: JSON_HEADERS,
  });
}

export function extractAdminTokenFromRequest(
  request: Request,
): { ok: true; token: string } | { ok: false; status: number; error: string } {
  const url = new URL(request.url);
  if (url.searchParams.has('token') || url.searchParams.has('admin_token')) {
    return {
      ok: false,
      status: 400,
      error:
        'Do not pass admin token in URL query parameters; use Authorization: Bearer <token> or X-Admin-Token header.',
    };
  }
  const authHeader = request.headers.get('authorization') ?? '';
  if (/^bearer\s+/i.test(authHeader)) {
    const bearer = authHeader.replace(/^bearer\s+/i, '').trim();
    if (bearer) return { ok: true, token: bearer };
  }
  const headerToken = (request.headers.get('x-admin-token') ?? '').trim();
  if (headerToken) {
    return { ok: true, token: headerToken };
  }
  return {
    ok: false,
    status: 401,
    error: 'Missing admin token. Pass Authorization: Bearer <token> or X-Admin-Token header.',
  };
}

export function classifyAdminHttpError(err: unknown): { status: number; error: string } {
  const raw = err instanceof Error ? err.message : String(err);
  const cleaned = raw
    .replace(/^\[CONVEX [^\]]+\]\s*/i, '')
    .replace(/^Uncaught Error:\s*/i, '')
    .split('\n')[0]
    .trim();

  if (/No ADMIN_TOKEN set/i.test(cleaned)) {
    return { status: 503, error: cleaned };
  }
  if (/Admin token rejected/i.test(cleaned)) {
    return { status: 401, error: 'Admin token rejected' };
  }
  if (/not found/i.test(cleaned)) {
    return { status: 404, error: cleaned };
  }
  if (/already (connected|bound|assigned|has a home-sealed)/i.test(cleaned)) {
    return { status: 409, error: cleaned };
  }
  return { status: 400, error: cleaned || 'Invalid admin request' };
}

function parseLocatorFromUrl(url: URL): {
  channelNumber?: number;
  hubSlug?: string;
  idx?: number;
} {
  const chRaw = url.searchParams.get('ch') ?? url.searchParams.get('channelNumber');
  const hubSlug = url.searchParams.get('hub') ?? url.searchParams.get('hubSlug') ?? undefined;
  const idxRaw = url.searchParams.get('idx');
  const out: { channelNumber?: number; hubSlug?: string; idx?: number } = {};
  if (chRaw !== null && chRaw.trim() !== '') {
    const ch = Number(chRaw);
    if (!Number.isFinite(ch)) throw new Error(`Invalid channel number "${chRaw}"`);
    out.channelNumber = Math.floor(ch);
  }
  if (hubSlug) out.hubSlug = hubSlug.trim();
  if (idxRaw !== null && idxRaw.trim() !== '') {
    const idx = Number(idxRaw);
    if (!Number.isFinite(idx)) throw new Error(`Invalid resident idx "${idxRaw}"`);
    out.idx = Math.floor(idx);
  }
  return out;
}

async function parseJsonBody(request: Request): Promise<Record<string, any>> {
  const text = await request.text();
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Request body must be valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Request JSON body must be an object');
  }
  const obj = { ...(parsed as Record<string, any>) };
  delete obj.token;
  return obj;
}

function withAdminAuth(
  fn: (ctx: any, request: Request, token: string, url: URL) => Promise<unknown>,
) {
  return httpAction(async (ctx, request) => {
    const auth = extractAdminTokenFromRequest(request);
    if (!auth.ok) {
      return jsonAdminResponse(auth.status, { ok: false, error: auth.error });
    }
    try {
      const url = new URL(request.url);
      const result = await fn(ctx, request, auth.token, url);
      return jsonAdminResponse(200, result);
    } catch (err) {
      const mapped = classifyAdminHttpError(err);
      return jsonAdminResponse(mapped.status, { ok: false, error: mapped.error });
    }
  });
}

function withAdminRawHttp(
  fn: (ctx: any, request: Request, token: string, url: URL) => Promise<Response>,
) {
  return httpAction(async (ctx, request) => {
    const auth = extractAdminTokenFromRequest(request);
    if (!auth.ok) {
      return jsonAdminResponse(auth.status, { ok: false, error: auth.error });
    }
    try {
      requireAdminToken(auth.token);
      const url = new URL(request.url);
      return await fn(ctx, request, auth.token, url);
    } catch (err) {
      const mapped = classifyAdminHttpError(err);
      return jsonAdminResponse(mapped.status, { ok: false, error: mapped.error });
    }
  });
}

export function registerAdminHttpRoutes(http: HttpRouter): void {
  http.route({
    path: '/admin-api/health',
    method: 'GET',
    handler: httpAction(async (_ctx, request) => {
      const url = new URL(request.url);
      if (url.searchParams.has('token') || url.searchParams.has('admin_token')) {
        return jsonAdminResponse(400, {
          ok: false,
          error: 'Do not pass admin token in URL query parameters.',
        });
      }
      return jsonAdminResponse(200, {
        ok: true,
        service: 'aitown-admin-backend',
        authRequired: true,
      });
    }),
  });

  http.route({
    path: '/admin-api/overview',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token) =>
      ctx.runQuery(api.geo.admin.overview, { token }),
    ),
  });

  http.route({
    path: '/admin-api/characters',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token, url) => {
      const hubSlug = url.searchParams.get('hub') ?? url.searchParams.get('hubSlug') ?? undefined;
      const search = url.searchParams.get('q') ?? url.searchParams.get('search') ?? undefined;
      const filter = url.searchParams.get('filter') ?? undefined;
      const limitRaw = url.searchParams.get('limit');
      const offsetRaw = url.searchParams.get('offset');
      return ctx.runQuery(api.geo.admin.listCharacters, {
        token,
        hubSlug: hubSlug || undefined,
        search: search || undefined,
        filter: filter || undefined,
        limit: limitRaw ? Number(limitRaw) : undefined,
        offset: offsetRaw ? Number(offsetRaw) : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/characters/detail',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const secretsParam = url.searchParams.get('secrets') ?? url.searchParams.get('includeSecrets');
      const includeSecrets = secretsParam === '1' || secretsParam === 'true';
      return ctx.runQuery(api.geo.admin.getCharacterConnection, {
        token,
        ...loc,
        includeSecrets,
      });
    }),
  });

  http.route({
    path: '/admin-api/characters/totp',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      return ctx.runQuery(api.geo.admin.generateTotp, {
        token,
        ...loc,
      });
    }),
  });

  http.route({
    path: '/admin-api/characters/esim',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      return ctx.runMutation(api.geo.admin.connectEsim, {
        token,
        ...(body as any),
      });
    }),
  });

  const disconnectEsimAction = withAdminAuth(async (ctx, req, token, url) => {
    const loc = parseLocatorFromUrl(url);
    const body = await parseJsonBody(req);
    return ctx.runMutation(api.geo.admin.disconnectEsim, {
      token,
      ...loc,
      ...(body as any),
    });
  });

  http.route({
    path: '/admin-api/characters/esim/disconnect',
    method: 'POST',
    handler: disconnectEsimAction,
  });

  http.route({
    path: '/admin-api/characters/esim',
    method: 'DELETE',
    handler: disconnectEsimAction,
  });

  http.route({
    path: '/admin-api/characters/gmail',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      return ctx.runMutation(api.geo.admin.connectGmail, {
        token,
        ...(body as any),
      });
    }),
  });

  const disconnectGmailAction = withAdminAuth(async (ctx, req, token, url) => {
    const loc = parseLocatorFromUrl(url);
    const body = await parseJsonBody(req);
    return ctx.runMutation(api.geo.admin.disconnectGmail, {
      token,
      ...loc,
      ...(body as any),
    });
  });

  http.route({
    path: '/admin-api/characters/gmail/disconnect',
    method: 'POST',
    handler: disconnectGmailAction,
  });

  http.route({
    path: '/admin-api/characters/gmail',
    method: 'DELETE',
    handler: disconnectGmailAction,
  });

  http.route({
    path: '/admin-api/characters/gmail/verify',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const body = await parseJsonBody(req);
      const target = {
        channelNumber:
          typeof body.channelNumber === 'number' ? body.channelNumber : loc.channelNumber,
        hubSlug: typeof body.hubSlug === 'string' ? body.hubSlug : loc.hubSlug,
        idx: typeof body.idx === 'number' ? body.idx : loc.idx,
      };
      const secretsParam =
        url.searchParams.get('secrets') ?? url.searchParams.get('includeSecrets');
      const includeSecrets =
        body.includeSecrets === true || secretsParam === '1' || secretsParam === 'true';
      if (body.offlineOnly === true) {
        return ctx.runMutation(api.geo.admin.verifyGmailConnection, {
          token,
          ...target,
          includeSecrets,
        });
      }
      return ctx.runAction(api.geo.realCommsNode.testGmailConnection, {
        token,
        ...target,
        includeSecrets,
      });
    }),
  });

  http.route({
    path: '/admin-api/pool',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token) =>
      ctx.runQuery(api.geo.admin.listPool, { token }),
    ),
  });

  http.route({
    path: '/admin-api/pool/import',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      return ctx.runMutation(api.geo.admin.importPool, {
        token,
        ...(body as any),
      });
    }),
  });

  http.route({
    path: '/admin-api/pool/assign',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      return ctx.runMutation(api.geo.admin.assignFromPool, {
        token,
        ...(body as any),
      });
    }),
  });

  http.route({
    path: '/admin-api/export',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token, url) => {
      const hubSlug = url.searchParams.get('hub') ?? url.searchParams.get('hubSlug') ?? undefined;
      const onlyConnectedParam = url.searchParams.get('onlyConnected');
      const onlyConnected =
        onlyConnectedParam === null
          ? true
          : onlyConnectedParam !== '0' && onlyConnectedParam !== 'false';
      const secretsParam = url.searchParams.get('secrets') ?? url.searchParams.get('includeSecrets');
      const includeSecrets = secretsParam === '1' || secretsParam === 'true';
      if (includeSecrets) {
        return ctx.runMutation(api.geo.admin.exportBindingsWithSecrets, {
          token,
          hubSlug: hubSlug || undefined,
          onlyConnected,
        });
      }
      return ctx.runQuery(api.geo.admin.exportBindings, {
        token,
        hubSlug: hubSlug || undefined,
        onlyConnected,
        includeSecrets: false,
      });
    }),
  });

  /* ==================== REAL GMAIL & SMS COMMS ROUTES ==================== */

  http.route({
    path: '/admin-api/comms/history',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const limitRaw = url.searchParams.get('limit');
      const secretsParam = url.searchParams.get('secrets') ?? url.searchParams.get('includeSecrets');
      return ctx.runQuery(api.geo.realComms.listCharacterComms, {
        token,
        ...loc,
        limit: limitRaw ? Number(limitRaw) : undefined,
        includeSecrets: secretsParam === '1' || secretsParam === 'true',
      });
    }),
  });

  http.route({
    path: '/admin-api/comms/sms/send',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const body = await parseJsonBody(req);
      return ctx.runMutation(api.geo.realComms.queueCharacterSms, {
        token,
        ...loc,
        ...(body as any),
      });
    }),
  });

  http.route({
    path: '/admin-api/comms/sms-outbox',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token, url) => {
      const deviceId = url.searchParams.get('deviceId') ?? undefined;
      const limitRaw = url.searchParams.get('limit');
      const secretsParam = url.searchParams.get('secrets') ?? url.searchParams.get('includeSecrets');
      return ctx.runQuery(api.geo.realComms.listSmsOutbox, {
        token,
        deviceId: deviceId || undefined,
        limit: limitRaw ? Number(limitRaw) : undefined,
        includeSecrets: secretsParam === '1' || secretsParam === 'true',
      });
    }),
  });

  http.route({
    path: '/admin-api/comms/sms-claim',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token, url) => {
      const body = await parseJsonBody(req);
      const deviceId = (body.deviceId as string | undefined) ?? url.searchParams.get('deviceId') ?? undefined;
      const limitRaw = body.limit ?? url.searchParams.get('limit');
      return ctx.runMutation(api.geo.realComms.claimSmsOutbox, {
        token,
        deviceId: deviceId || undefined,
        limit: limitRaw !== undefined && limitRaw !== null ? Number(limitRaw) : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/comms/sms-ack',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      return ctx.runMutation(api.geo.realComms.ackSmsDelivery, {
        token,
        ...(body as any),
      });
    }),
  });

  http.route({
    path: '/admin-api/comms/sms-recover',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      return ctx.runMutation(api.geo.realComms.recoverStaleComms, {
        token,
        staleAfterMs:
          body.staleAfterMs !== undefined && body.staleAfterMs !== null
            ? Number(body.staleAfterMs)
            : undefined,
        maxAttempts:
          body.maxAttempts !== undefined && body.maxAttempts !== null
            ? Number(body.maxAttempts)
            : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/comms/inbound',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const body = await parseJsonBody(req);
      const deviceId =
        typeof body.deviceId === 'string' && body.deviceId.trim()
          ? body.deviceId.trim()
          : url.searchParams.get('deviceId')?.trim() || undefined;
      return ctx.runMutation(api.geo.realComms.ingestInboundComm, {
        token,
        ...loc,
        ...(body as any),
        ...(deviceId ? { deviceId } : {}),
      });
    }),
  });

  http.route({
    path: '/admin-api/comms/email/send',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const body = await parseJsonBody(req);
      return ctx.runAction(api.geo.realCommsNode.sendCharacterGmail, {
        token,
        ...loc,
        ...(body as any),
      });
    }),
  });

  http.route({
    path: '/admin-api/comms/email/poll',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const body = await parseJsonBody(req);
      return ctx.runAction(api.geo.realCommsNode.pollCharacterGmailInbox, {
        token,
        channelNumber:
          typeof body.channelNumber === 'number' ? body.channelNumber : loc.channelNumber,
        hubSlug: typeof body.hubSlug === 'string' ? body.hubSlug : loc.hubSlug,
        idx: typeof body.idx === 'number' ? body.idx : loc.idx,
        maxMessages: body.maxMessages !== undefined ? Number(body.maxMessages) : undefined,
        markSeen: typeof body.markSeen === 'boolean' ? body.markSeen : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/comms/pending-replies',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const limitRaw = url.searchParams.get('limit');
      const secretsParam = url.searchParams.get('secrets') ?? url.searchParams.get('includeSecrets');
      return ctx.runQuery(api.geo.realComms.listPendingReplies, {
        token,
        ...loc,
        limit: limitRaw ? Number(limitRaw) : undefined,
        includeSecrets: secretsParam === '1' || secretsParam === 'true',
      });
    }),
  });

  http.route({
    path: '/admin-api/comms/approve-reply',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      return ctx.runAction(api.geo.realCommsNode.approveAndSendCharacterReply, {
        token,
        commId: String(body.commId ?? ''),
        subject: typeof body.subject === 'string' ? body.subject : undefined,
        body: typeof body.body === 'string' ? body.body : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/comms/reject-reply',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      return ctx.runMutation(api.geo.realComms.rejectCharacterReply, {
        token,
        commId: String(body.commId ?? ''),
        reason: typeof body.reason === 'string' ? body.reason : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/comms/reply-allowlist',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const secretsParam = url.searchParams.get('secrets') ?? url.searchParams.get('includeSecrets');
      return ctx.runQuery(api.geo.realComms.getCharacterReplyAllowlist, {
        token,
        ...loc,
        includeSecrets: secretsParam === '1' || secretsParam === 'true',
      });
    }),
  });

  http.route({
    path: '/admin-api/comms/reply-allowlist',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const body = await parseJsonBody(req);
      const allowlist = Array.isArray(body.allowlist)
        ? body.allowlist.map((v: unknown) => String(v))
        : [];
      return ctx.runMutation(api.geo.realComms.setCharacterReplyAllowlist, {
        token,
        channelNumber:
          typeof body.channelNumber === 'number' ? body.channelNumber : loc.channelNumber,
        hubSlug: typeof body.hubSlug === 'string' ? body.hubSlug : loc.hubSlug,
        idx: typeof body.idx === 'number' ? body.idx : loc.idx,
        allowlist,
      });
    }),
  });

  /* ==================== GOOGLE LOCATION HISTORY & REAL GPS ROUTES ==================== */

  http.route({
    path: '/admin-api/location-history',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const daysRaw = url.searchParams.get('days') ?? url.searchParams.get('daysCount');
      return ctx.runQuery(api.geo.locationHistory.getAdminCharacterLocationHistory, {
        token,
        ...loc,
        daysCount: daysRaw ? Number(daysRaw) : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/location-history/export',
    method: 'GET',
    handler: withAdminRawHttp(async (ctx, _req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const daysRaw = url.searchParams.get('days') ?? url.searchParams.get('daysCount');
      const format = url.searchParams.get('format') ?? 'timeline';
      const exported = await ctx.runQuery(
        api.geo.locationHistory.exportCharacterLocationHistory,
        {
          token,
          ...loc,
          daysCount: daysRaw ? Number(daysRaw) : undefined,
          format,
        },
      );
      return new Response(exported.body, {
        status: 200,
        headers: {
          'Content-Type': exported.contentType,
          'Content-Disposition': `attachment; filename="${exported.filename}"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }),
  });

  http.route({
    path: '/admin-api/location-history/import',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const body = await parseJsonBody(req);
      const payloadStr =
        typeof body.payload === 'string'
          ? body.payload
          : JSON.stringify(body.fixes ?? body.timeline ?? body);
      return ctx.runMutation(api.geo.locationHistory.importLocationHistory, {
        token,
        ...loc,
        channelNumber: body.channelNumber ?? loc.channelNumber,
        hubSlug: body.hubSlug ?? loc.hubSlug,
        idx: body.idx ?? loc.idx,
        payload: payloadStr,
        source: body.source,
        deviceId: body.deviceId,
      });
    }),
  });

  http.route({
    path: '/admin-api/location-history/fix',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const body = await parseJsonBody(req);
      return ctx.runMutation(api.geo.locationHistory.recordCharacterGpsFix, {
        token,
        channelNumber:
          typeof body.channelNumber === 'number' ? body.channelNumber : loc.channelNumber,
        hubSlug: typeof body.hubSlug === 'string' ? body.hubSlug : loc.hubSlug,
        idx: typeof body.idx === 'number' ? body.idx : loc.idx,
        lat: Number(body.lat),
        lng: Number(body.lng),
        accuracyM: body.accuracyM !== undefined ? Number(body.accuracyM) : undefined,
        speedMps: body.speedMps !== undefined ? Number(body.speedMps) : undefined,
        bearingDeg: body.bearingDeg !== undefined ? Number(body.bearingDeg) : undefined,
        placeName: typeof body.placeName === 'string' ? body.placeName : undefined,
        address: typeof body.address === 'string' ? body.address : undefined,
        source: typeof body.source === 'string' ? body.source : undefined,
        deviceId: typeof body.deviceId === 'string' ? body.deviceId : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/location-history/attach-all',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      if (typeof body.hubSlug === 'string' && body.hubSlug.trim()) {
        return ctx.runMutation(api.geo.locationHistory.attachHubLocationHistory, {
          token,
          hubSlug: body.hubSlug.trim(),
          seedCheckpoints: body.seedCheckpoints !== false,
        });
      }
      return ctx.runAction(api.geo.locationHistory.attachAllLocationHistory, {
        token,
        seedCheckpoints: body.seedCheckpoints !== false,
      });
    }),
  });

  /* ==================== CALENDAR (.ICS) & GEOTAGGED CAMERA-ROLL ROUTES ==================== */

  http.route({
    path: '/admin-api/calendar/ics',
    method: 'GET',
    handler: withAdminRawHttp(async (ctx, _req, _token, url) => {
      const loc = parseLocatorFromUrl(url);
      const daysRaw = url.searchParams.get('days');
      const res = await ctx.runQuery(api.geo.calendarAndPhotos.getPublicCharacterIcs, {
        ...loc,
        daysCount: daysRaw ? Number(daysRaw) : 7,
      });
      return new Response(res.ics, {
        status: 200,
        headers: {
          'Content-Type': 'text/calendar; charset=utf-8',
          'Content-Disposition': `attachment; filename="${res.filename}"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }),
  });

  http.route({
    path: '/admin-api/calendar/attach-all',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      if (typeof body.hubSlug === 'string' && body.hubSlug.trim()) {
        return ctx.runMutation(api.geo.calendarAndPhotos.attachHubCalendars, {
          token,
          hubSlug: body.hubSlug.trim(),
          overwrite: Boolean(body.overwrite),
        });
      }
      return ctx.runAction(api.geo.calendarAndPhotos.attachAllCalendars, {
        token,
        overwrite: Boolean(body.overwrite),
      });
    }),
  });

  http.route({
    path: '/admin-api/photos/manifest',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const countRaw = url.searchParams.get('count');
      return ctx.runQuery(api.geo.calendarAndPhotos.getAdminCharacterCameraRoll, {
        token,
        ...loc,
        count: countRaw ? Number(countRaw) : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/photos/jpeg',
    method: 'GET',
    handler: withAdminRawHttp(async (ctx, _req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const shotIdxRaw = url.searchParams.get('index') ?? url.searchParams.get('shotIndex');
      const rendered = await ctx.runQuery(
        api.geo.calendarAndPhotos.renderAdminCharacterPhotoJpeg,
        {
          token,
          ...loc,
          shotIndex: shotIdxRaw ? Number(shotIdxRaw) : 0,
        },
      );
      const bytes = base64ToUint8Array(rendered.base64Jpeg);
      return new Response(bytes as unknown as BodyInit, {
        status: 200,
        headers: {
          'Content-Type': 'image/jpeg',
          'Content-Disposition': `attachment; filename="${rendered.filename}"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }),
  });

  /* ==================== DEDICATED ANDROID EMULATOR + SIM + STICKY IP / GEO LOCK ==================== */

  http.route({
    path: '/admin-api/devices',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const secParam = (
        url.searchParams.get('secrets') ??
        url.searchParams.get('includeSecrets') ??
        ''
      ).toLowerCase();
      const includeSecrets = secParam === '1' || secParam === 'true';
      return ctx.runQuery(api.geo.androidDevices.getAdminCharacterDevice, {
        token,
        ...loc,
        includeSecrets,
      });
    }),
  });

  http.route({
    path: '/admin-api/devices/power',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const body = await parseJsonBody(req);
      return ctx.runMutation(api.geo.androidDevices.setDevicePowerState, {
        token,
        channelNumber:
          typeof body.channelNumber === 'number' ? body.channelNumber : loc.channelNumber,
        hubSlug: typeof body.hubSlug === 'string' ? body.hubSlug : loc.hubSlug,
        idx: typeof body.idx === 'number' ? body.idx : loc.idx,
        powerState: String(body.powerState ?? ''),
      });
    }),
  });

  http.route({
    path: '/admin-api/devices/bundle',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      return ctx.runMutation(api.geo.androidDevices.exportAdminDeviceBundle, {
        token,
        ...loc,
      });
    }),
  });

  http.route({
    path: '/admin-api/devices/configure',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const body = await parseJsonBody(req);
      return ctx.runMutation(api.geo.androidDevices.configureCharacterDevice, {
        token,
        channelNumber:
          typeof body.channelNumber === 'number' ? body.channelNumber : loc.channelNumber,
        hubSlug: typeof body.hubSlug === 'string' ? body.hubSlug : loc.hubSlug,
        idx: typeof body.idx === 'number' ? body.idx : loc.idx,
        runtimeKind: typeof body.runtimeKind === 'string' ? body.runtimeKind : undefined,
        egressMode: typeof body.egressMode === 'string' ? body.egressMode : undefined,
        pinnedExitIp: typeof body.pinnedExitIp === 'string' ? body.pinnedExitIp : undefined,
        stickyIpCidr: typeof body.stickyIpCidr === 'string' ? body.stickyIpCidr : undefined,
        expectedAsn: typeof body.expectedAsn === 'string' ? body.expectedAsn : undefined,
        proxyEndpoint: typeof body.proxyEndpoint === 'string' ? body.proxyEndpoint : undefined,
        modemSlot: typeof body.modemSlot === 'string' ? body.modemSlot : undefined,
        carrier: typeof body.carrier === 'string' ? body.carrier : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/devices/heartbeat',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const body = await parseJsonBody(req);
      return ctx.runMutation(api.geo.androidDevices.recordDeviceSessionHeartbeat, {
        token,
        channelNumber:
          typeof body.channelNumber === 'number' ? body.channelNumber : loc.channelNumber,
        hubSlug: typeof body.hubSlug === 'string' ? body.hubSlug : loc.hubSlug,
        idx: typeof body.idx === 'number' ? body.idx : loc.idx,
        deviceId: String(body.deviceId ?? ''),
        observedIp: String(body.observedIp ?? ''),
        observedAsn: typeof body.observedAsn === 'string' ? body.observedAsn : undefined,
        lat: Number(body.lat),
        lng: Number(body.lng),
        ipRegionState: typeof body.ipRegionState === 'string' ? body.ipRegionState : undefined,
        timezone: typeof body.timezone === 'string' ? body.timezone : undefined,
        powerState: typeof body.powerState === 'string' ? body.powerState : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/devices/attach-all',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      if (typeof body.hubSlug === 'string' && body.hubSlug.trim()) {
        return ctx.runMutation(api.geo.androidDevices.attachHubCharacterDevices, {
          token,
          hubSlug: body.hubSlug.trim(),
          overwrite: Boolean(body.overwrite),
        });
      }
      return ctx.runAction(api.geo.androidDevices.attachAllCharacterDevices, {
        token,
        overwrite: Boolean(body.overwrite),
      });
    }),
  });

  /* ==================== HOME-LOCKED GMAIL SIGNUP & LIFETIME ORIGIN SEAL ==================== */

  http.route({
    path: '/admin-api/gmail-signup/plan',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const secParam = (
        url.searchParams.get('include_secrets') ??
        url.searchParams.get('includeSecrets') ??
        ''
      ).toLowerCase();
      const includeSecrets = secParam === '1' || secParam === 'true';
      return ctx.runQuery((api.geo as any).gmailSignup.getAdminGmailSignupPlan, {
        token,
        ...loc,
        includeSecrets,
      });
    }),
  });

  http.route({
    path: '/admin-api/gmail-signup/prepare',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const body = await parseJsonBody(req);
      return ctx.runAction((api.geo.realCommsNode as any).prepareCharacterGmailSignup, {
        token,
        channelNumber:
          typeof body.channelNumber === 'number' ? body.channelNumber : loc.channelNumber,
        hubSlug: typeof body.hubSlug === 'string' ? body.hubSlug : loc.hubSlug,
        idx: typeof body.idx === 'number' ? body.idx : loc.idx,
        proxyEndpoint: typeof body.proxyEndpoint === 'string' ? body.proxyEndpoint : undefined,
        observedIp: typeof body.observedIp === 'string' ? body.observedIp : undefined,
        observedAsn: typeof body.observedAsn === 'string' ? body.observedAsn : undefined,
        ipRegionState: typeof body.ipRegionState === 'string' ? body.ipRegionState : undefined,
        timezone: typeof body.timezone === 'string' ? body.timezone : undefined,
        lat: typeof body.lat === 'number' ? body.lat : undefined,
        lng: typeof body.lng === 'number' ? body.lng : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/gmail-signup/complete',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token, url) => {
      const loc = parseLocatorFromUrl(url);
      const body = await parseJsonBody(req);
      return ctx.runAction((api.geo.realCommsNode as any).completeCharacterGmailSignup, {
        token,
        channelNumber:
          typeof body.channelNumber === 'number' ? body.channelNumber : loc.channelNumber,
        hubSlug: typeof body.hubSlug === 'string' ? body.hubSlug : loc.hubSlug,
        idx: typeof body.idx === 'number' ? body.idx : loc.idx,
        email: String(body.email ?? ''),
        password: typeof body.password === 'string' ? body.password : undefined,
        appPassword: typeof body.appPassword === 'string' ? body.appPassword : undefined,
        totpSecret: typeof body.totpSecret === 'string' ? body.totpSecret : undefined,
        recoveryEmail: typeof body.recoveryEmail === 'string' ? body.recoveryEmail : undefined,
        recoveryPhone: typeof body.recoveryPhone === 'string' ? body.recoveryPhone : undefined,
        oauthRefreshToken:
          typeof body.oauthRefreshToken === 'string' ? body.oauthRefreshToken : undefined,
        proxyEndpoint: typeof body.proxyEndpoint === 'string' ? body.proxyEndpoint : undefined,
        observedIp: typeof body.observedIp === 'string' ? body.observedIp : undefined,
        observedAsn: typeof body.observedAsn === 'string' ? body.observedAsn : undefined,
        ipRegionState: typeof body.ipRegionState === 'string' ? body.ipRegionState : undefined,
        timezone: typeof body.timezone === 'string' ? body.timezone : undefined,
        lat: typeof body.lat === 'number' ? body.lat : undefined,
        lng: typeof body.lng === 'number' ? body.lng : undefined,
        notes: typeof body.notes === 'string' ? body.notes : undefined,
        verifyLive: typeof body.verifyLive === 'boolean' ? body.verifyLive : undefined,
      });
    }),
  });

  /* ==================== OPERATOR ALERTS & SIM KEEP-ALIVE ==================== */

  http.route({
    path: '/admin-api/alerts',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token, url) => {
      const status = url.searchParams.get('status') ?? 'open';
      const limitRaw = Number(url.searchParams.get('limit') ?? '50');
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 50;
      return ctx.runQuery((api.geo as any).operatorAlerts.listOperatorAlerts, {
        token,
        status,
        limit,
      });
    }),
  });

  http.route({
    path: '/admin-api/alerts/resolve',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      return ctx.runMutation((api.geo as any).operatorAlerts.resolveOperatorAlert, {
        token,
        alertId: String(body.alertId ?? ''),
      });
    }),
  });

  http.route({
    path: '/admin-api/sim/keepalive-sweep',
    method: 'POST',
    handler: withAdminAuth((ctx, _req, token) => {
      return ctx.runMutation((api.geo as any).operatorAlerts.runSimKeepAliveSweep, {
        token,
      });
    }),
  });

  /* ==================== GROUNDED LOCAL PRESENCE (# A) ==================== */

  http.route({
    path: '/admin-api/presence/profile',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token, url) => {
      const ch = Number(url.searchParams.get('ch') ?? '0');
      return ctx.runQuery((api.geo as any).groundedPresence.getCharacterVoiceProfile, {
        token,
        channelNumber: ch,
      });
    }),
  });

  http.route({
    path: '/admin-api/presence/drafts',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token, url) => {
      const chRaw = url.searchParams.get('ch');
      const decision = url.searchParams.get('decision') ?? undefined;
      const limitRaw = Number(url.searchParams.get('limit') ?? '30');
      return ctx.runQuery((api.geo as any).groundedPresence.listGroundedDrafts, {
        token,
        channelNumber: chRaw ? Number(chRaw) : undefined,
        decision,
        limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 30,
      });
    }),
  });

  http.route({
    path: '/admin-api/presence/evaluate',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      return ctx.runMutation((api.geo as any).groundedPresence.evaluateAndQueueDraft, {
        token,
        channelNumber: Number(body.channelNumber ?? body.ch ?? 0),
        platform: String(body.platform ?? 'local_feed'),
        draftText: String(body.draftText ?? ''),
        rating: body.rating !== undefined ? Number(body.rating) : undefined,
        scheduledPostAt: body.scheduledPostAt !== undefined ? Number(body.scheduledPostAt) : undefined,
        localHour: Number(body.localHour ?? 14),
        visit: body.visit ?? undefined,
        location: body.location,
        bypassSamplingForTest: Boolean(body.bypassSamplingForTest ?? false),
      });
    }),
  });

  /* ==================== PER-CHARACTER HIBERNATING COMPUTERS ==================== */

  http.route({
    path: '/admin-api/computer/status',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token, url) => {
      const chRaw = url.searchParams.get('ch') ?? url.searchParams.get('channelNumber') ?? '0';
      return ctx.runQuery((api.geo as any).characterComputers.getCharacterComputerStatus, {
        token,
        channelNumber: Math.floor(Number(chRaw)),
      });
    }),
  });

  http.route({
    path: '/admin-api/computer/jobs',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token, url) => {
      const chRaw = url.searchParams.get('ch') ?? url.searchParams.get('channelNumber');
      const status = url.searchParams.get('status') ?? undefined;
      const limitRaw = Number(url.searchParams.get('limit') ?? '30');
      return ctx.runQuery((api.geo as any).characterComputers.listComputerJobs, {
        token,
        channelNumber: chRaw ? Math.floor(Number(chRaw)) : undefined,
        status,
        limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 30,
      });
    }),
  });

  http.route({
    path: '/admin-api/computer/run',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      return ctx.runMutation((api.geo as any).characterComputers.enqueueComputerJob, {
        token,
        channelNumber: Math.floor(Number(body.channelNumber ?? body.ch ?? 0)),
        prompt: String(body.prompt ?? ''),
        mode: body.mode !== undefined ? String(body.mode) : undefined,
        timeoutSec: body.timeoutSec !== undefined ? Number(body.timeoutSec) : undefined,
        memoryMb: body.memoryMb !== undefined ? Number(body.memoryMb) : undefined,
        ipClass: body.ipClass !== undefined ? String(body.ipClass) : undefined,
        networkEnabled:
          body.networkEnabled !== undefined ? Boolean(body.networkEnabled) : undefined,
        maxConcurrent: body.maxConcurrent !== undefined ? Number(body.maxConcurrent) : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/computer/claim',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      const chRaw = body.channelNumber ?? body.ch;
      return ctx.runMutation((api.geo as any).characterComputers.claimNextComputerJob, {
        token,
        workerId: String(body.workerId ?? 'orchestrator'),
        channelNumber: chRaw !== undefined && chRaw !== null ? Math.floor(Number(chRaw)) : undefined,
        maxConcurrent: body.maxConcurrent !== undefined ? Number(body.maxConcurrent) : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/computer/complete',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      return ctx.runMutation((api.geo as any).characterComputers.completeComputerJob, {
        token,
        channelNumber: Math.floor(Number(body.channelNumber ?? body.ch ?? 0)),
        jobId: String(body.jobId ?? ''),
        exitCode: body.exitCode !== undefined ? Number(body.exitCode) : undefined,
        output: body.output !== undefined ? String(body.output) : undefined,
        artifacts: Array.isArray(body.artifacts) ? body.artifacts.map(String) : undefined,
        error: body.error !== undefined ? String(body.error) : undefined,
        workerId: body.workerId !== undefined ? String(body.workerId) : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/computer/reclaim-stale',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      return ctx.runMutation((api.geo as any).characterComputers.reclaimStaleComputerJobs, {
        token,
        graceSec: body.graceSec !== undefined ? Number(body.graceSec) : undefined,
        maxAttempts: body.maxAttempts !== undefined ? Number(body.maxAttempts) : undefined,
      });
    }),
  });

  /* ==================== STALWART @aitown.tv OUTBOUND OUTBOX ==================== */

  http.route({
    path: '/admin-api/comms/stalwart/enqueue',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      return ctx.runMutation((api.geo as any).stalwartOutbox.enqueueStalwartMail, {
        token,
        channelNumber: Math.floor(Number(body.channelNumber ?? body.ch ?? 0)),
        toAddress: String(body.toAddress ?? body.to ?? ''),
        subject: String(body.subject ?? ''),
        body: String(body.body ?? body.text ?? ''),
        fromAddress: body.fromAddress !== undefined ? String(body.fromAddress) : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/comms/stalwart/claim',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      const chRaw = body.channelNumber ?? body.ch;
      return ctx.runMutation((api.geo as any).stalwartOutbox.claimStalwartOutbox, {
        token,
        workerId: String(body.workerId ?? 'stalwart-outbox-daemon'),
        channelNumber:
          chRaw !== undefined && chRaw !== null ? Math.floor(Number(chRaw)) : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/comms/stalwart/ack',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      const chRaw = body.channelNumber ?? body.ch;
      return ctx.runMutation((api.geo as any).stalwartOutbox.ackStalwartDelivery, {
        token,
        mailId: String(body.mailId ?? ''),
        status: String(body.status ?? ''),
        channelNumber:
          chRaw !== undefined && chRaw !== null ? Math.floor(Number(chRaw)) : undefined,
        bounceType: body.bounceType !== undefined ? String(body.bounceType) : undefined,
        smtpCode: body.smtpCode !== undefined ? Number(body.smtpCode) : undefined,
        smtpResponse:
          body.smtpResponse !== undefined ? String(body.smtpResponse) : undefined,
        error: body.error !== undefined ? String(body.error) : undefined,
        workerId: body.workerId !== undefined ? String(body.workerId) : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/comms/stalwart/health',
    method: 'GET',
    handler: withAdminAuth((ctx, _req, token) =>
      ctx.runQuery((api.geo as any).stalwartOutbox.getStalwartHealth, { token }),
    ),
  });

  http.route({
    path: '/admin-api/comms/stalwart/reclaim-stale',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      return ctx.runMutation((api.geo as any).stalwartOutbox.reclaimStaleStalwartClaims, {
        token,
        staleAfterMs: body.staleAfterMs !== undefined ? Number(body.staleAfterMs) : undefined,
      });
    }),
  });

  http.route({
    path: '/admin-api/comms/stalwart/reset-brake',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      return ctx.runMutation((api.geo as any).stalwartOutbox.resetStalwartBounceBrake, {
        token,
        resetBy: typeof body.resetBy === 'string' ? body.resetBy : undefined,
      });
    }),
  });

  /* ==================== DMARC / TLS-RPT DELIVERABILITY ==================== */

  http.route({
    path: '/admin-api/email/deliverability/ingest',
    method: 'POST',
    handler: withAdminAuth(async (ctx, req, token) => {
      const body = await parseJsonBody(req);
      const num = (value: unknown) => (value === undefined || value === null ? undefined : Number(value));
      return ctx.runMutation((api.geo as any).deliverability.ingestDeliverabilityReport, {
        token,
        reportType: String(body.reportType ?? body.type ?? ''),
        reportId: body.reportId !== undefined ? String(body.reportId) : undefined,
        orgName: body.orgName !== undefined ? String(body.orgName) : undefined,
        domain: body.domain !== undefined ? String(body.domain) : undefined,
        reporterEmail: body.reporterEmail !== undefined ? String(body.reporterEmail) : undefined,
        dateRangeBegin: num(body.dateRangeBegin),
        dateRangeEnd: num(body.dateRangeEnd),
        totalMessages: num(body.totalMessages),
        spfPassCount: num(body.spfPassCount),
        dkimPassCount: num(body.dkimPassCount),
        dmarcAlignedCount: num(body.dmarcAlignedCount),
        tlsSuccessCount: num(body.tlsSuccessCount),
        tlsFailureCount: num(body.tlsFailureCount),
        receivedAt: num(body.receivedAt),
      });
    }),
  });

  http.route({
    path: '/admin-api/email/deliverability/summary',
    method: 'GET',
    handler: withAdminAuth((ctx, req, token) => {
      const params = new URL(req.url).searchParams;
      const sinceMsRaw = params.get('sinceMs');
      const daysRaw = params.get('days');
      let sinceMs: number | undefined;
      if (sinceMsRaw !== null && Number.isFinite(Number(sinceMsRaw))) {
        sinceMs = Number(sinceMsRaw);
      } else if (daysRaw !== null && Number.isFinite(Number(daysRaw))) {
        sinceMs = Date.now() - Number(daysRaw) * 86_400_000;
      }
      return ctx.runQuery((api.geo as any).deliverability.getDeliverabilitySummary, {
        token,
        sinceMs,
      });
    }),
  });
}
