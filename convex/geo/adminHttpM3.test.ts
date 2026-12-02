import { classifyAdminHttpError, registerAdminHttpRoutes } from './adminHttp';

describe('M3 Admin HTTP Routes (/admin-api/presence/* & /admin-api/feeds*)', () => {
  test('classifyAdminHttpError maps conflict/already-approved/rejected to 409, not-found to 404, validation to 400', () => {
    expect(classifyAdminHttpError(new Error('Conflict: draft d1 already rejected'))).toEqual({
      status: 409,
      error: 'Conflict: draft d1 already rejected',
    });
    expect(classifyAdminHttpError(new Error('Draft already approved'))).toEqual({
      status: 409,
      error: 'Draft already approved',
    });
    expect(classifyAdminHttpError(new Error('Draft not found: missing-1'))).toEqual({
      status: 404,
      error: 'Draft not found: missing-1',
    });
    expect(classifyAdminHttpError(new Error('editedText cannot be empty'))).toEqual({
      status: 400,
      error: 'editedText cannot be empty',
    });
  });

  test('routes enforce header-only auth, security headers, validation, and forward expected args', async () => {
    const prevToken = process.env.ADMIN_TOKEN;
    process.env.ADMIN_TOKEN = 'm3-test-tok';
    try {
      const registered: Array<{ path: string; method: string; handler: any }> = [];
      registerAdminHttpRoutes({ route: (spec: any) => registered.push(spec) } as any);

      const findRoute = (path: string, method: string) => {
        const hit = registered.find((r) => r.path === path && r.method === method);
        expect(hit).toBeDefined();
        return hit!;
      };

      const extractRoute = findRoute('/admin-api/presence/extract', 'POST');
      const approveRoute = findRoute('/admin-api/presence/drafts/approve', 'POST');
      const rejectRoute = findRoute('/admin-api/presence/drafts/reject', 'POST');
      const draftsRoute = findRoute('/admin-api/presence/drafts', 'GET');
      const feedsGetRoute = findRoute('/admin-api/feeds', 'GET');
      const feedsSyncRoute = findRoute('/admin-api/feeds/sync', 'POST');

      const calls: Array<{ kind: string; args: any }> = [];
      const fakeCtx: any = {
        runQuery: async (_ref: any, args: any) => {
          calls.push({ kind: 'query', args });
          return { ok: true, items: [], count: 0, townEvents: [] };
        },
        runMutation: async (_ref: any, args: any) => {
          calls.push({ kind: 'mutation', args });
          if (args.draftId === 'missing-id') {
            throw new Error('Draft not found: missing-id');
          }
          if (args.draftId === 'conflict-id') {
            throw new Error('Conflict: draft conflict-id already rejected');
          }
          if (args.editedText !== undefined && !args.editedText.trim()) {
            throw new Error('editedText cannot be empty');
          }
          return { ok: true };
        },
        runAction: async (_ref: any, args: any) => {
          calls.push({ kind: 'action', args });
          return { ok: true, syncedCount: 1, deduplicatedCount: 0, sourceStatuses: {}, errors: [] };
        },
      };

      const headers = {
        Authorization: 'Bearer m3-test-tok',
        'Content-Type': 'application/json',
      };

      // Auth & security headers on M3 routes
      for (const [route, url, method] of [
        [extractRoute, 'https://aitown.tv/admin-api/presence/extract', 'POST'],
        [approveRoute, 'https://aitown.tv/admin-api/presence/drafts/approve', 'POST'],
        [rejectRoute, 'https://aitown.tv/admin-api/presence/drafts/reject', 'POST'],
        [feedsGetRoute, 'https://aitown.tv/admin-api/feeds', 'GET'],
        [feedsSyncRoute, 'https://aitown.tv/admin-api/feeds/sync', 'POST'],
      ] as const) {
        const unauth = await route.handler._handler(
          fakeCtx,
          new Request(url, { method, ...(method === 'POST' ? { body: '{}' } : {}) }),
        );
        expect(unauth.status).toBe(401);
        expect(unauth.headers.get('cache-control')).toBe('no-store');
        expect(unauth.headers.get('x-content-type-options')).toBe('nosniff');

        const queryTok = await route.handler._handler(
          fakeCtx,
          new Request(`${url}?token=leak`, {
            method,
            ...(method === 'POST' ? { body: '{}' } : {}),
          }),
        );
        expect(queryTok.status).toBe(400);
        expect(queryTok.headers.get('cache-control')).toBe('no-store');
      }

      // POST /admin-api/presence/extract forwards ch/channelNumber, limit, bypassSamplingForTest
      const extResp = await extractRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/presence/extract', {
          method: 'POST',
          headers,
          body: JSON.stringify({ ch: 110, limit: 5, bypassSamplingForTest: false }),
        }),
      );
      expect(extResp.status).toBe(200);
      expect(calls.at(-1)).toMatchObject({
        kind: 'mutation',
        args: { channelNumber: 110, limit: 5, bypassSamplingForTest: false },
      });

      // POST /admin-api/presence/drafts/approve validation + 404 + 409 + 400
      const missingIdResp = await approveRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/presence/drafts/approve', {
          method: 'POST',
          headers,
          body: JSON.stringify({ editedText: 'hello' }),
        }),
      );
      expect(missingIdResp.status).toBe(400);

      const blankEditResp = await approveRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/presence/drafts/approve', {
          method: 'POST',
          headers,
          body: JSON.stringify({ draftId: 'd1', editedText: '   ' }),
        }),
      );
      expect(blankEditResp.status).toBe(400);

      const notFoundResp = await approveRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/presence/drafts/approve', {
          method: 'POST',
          headers,
          body: JSON.stringify({ draftId: 'missing-id', editedText: 'valid copy' }),
        }),
      );
      expect(notFoundResp.status).toBe(404);

      const conflictResp = await approveRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/presence/drafts/approve', {
          method: 'POST',
          headers,
          body: JSON.stringify({ draftId: 'conflict-id', editedText: 'valid copy' }),
        }),
      );
      expect(conflictResp.status).toBe(409);

      const rejectOkResp = await rejectRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/presence/drafts/reject', {
          method: 'POST',
          headers,
          body: JSON.stringify({ draftId: 'd2', reviewNote: 'too generic', reviewedBy: 'op' }),
        }),
      );
      expect(rejectOkResp.status).toBe(200);
      expect(calls.at(-1)?.args).toMatchObject({
        draftId: 'd2',
        reviewNote: 'too generic',
        reviewedBy: 'op',
      });

      // GET /admin-api/presence/drafts forwards operatorStatus
      const draftsResp = await draftsRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/presence/drafts?ch=110&operatorStatus=pending', {
          headers: { Authorization: 'Bearer m3-test-tok' },
        }),
      );
      expect(draftsResp.status).toBe(200);
      expect(calls.at(-1)?.args).toMatchObject({
        channelNumber: 110,
        operatorStatus: 'pending',
      });

      // GET /admin-api/feeds passes undefined on non-numeric limit, parses includeExpired=1
      const feedsBadLimit = await feedsGetRoute.handler._handler(
        fakeCtx,
        new Request(
          'https://aitown.tv/admin-api/feeds?hub=ballantyne&source=nws&includeExpired=1&limit=notanumber',
          { headers: { Authorization: 'Bearer m3-test-tok' } },
        ),
      );
      expect(feedsBadLimit.status).toBe(200);
      expect(feedsBadLimit.headers.get('cache-control')).toBe('no-store');
      expect(calls.at(-1)).toMatchObject({
        kind: 'query',
        args: {
          hubSlug: 'ballantyne',
          source: 'nws',
          includeExpired: true,
          limit: undefined,
        },
      });

      // POST /admin-api/feeds/sync forwards sources + upstreamUrls and rejects invalid upstreamUrls
      const badSync = await feedsSyncRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/feeds/sync', {
          method: 'POST',
          headers,
          body: JSON.stringify({ upstreamUrls: ['not-an-object'] }),
        }),
      );
      expect(badSync.status).toBe(400);

      const goodSync = await feedsSyncRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/feeds/sync', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            sources: ['nws', 'rss'],
            upstreamUrls: { nws: 'http://127.0.0.1:9999/nws' },
          }),
        }),
      );
      expect(goodSync.status).toBe(200);
      expect(calls.at(-1)).toMatchObject({
        kind: 'action',
        args: {
          sources: ['nws', 'rss'],
          upstreamUrls: { nws: 'http://127.0.0.1:9999/nws' },
        },
      });
    } finally {
      if (prevToken === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = prevToken;
    }
  });
});
