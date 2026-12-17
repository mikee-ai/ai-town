import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { getFunctionName } from 'convex/server';
import hubData from '../../data/geo/hubs.json';
import { requireAdminToken } from './admin';
import { registerAdminHttpRoutes } from './adminHttp';
import { peerEmailGraphHandlers } from './peerEmailGraph';
import { CHANNEL_EMAIL_RE } from './peerEmailGraphLogic';
import { realCommsHandlers } from './realComms';
import { stalwartOutboxHandlers } from './stalwartOutbox';

const TEST_VAULT_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
let savedVaultKey: string | undefined;

beforeAll(() => {
  savedVaultKey = process.env.VAULT_MASTER_KEY;
  process.env.VAULT_MASTER_KEY = TEST_VAULT_KEY;
});

afterAll(() => {
  if (savedVaultKey === undefined) delete process.env.VAULT_MASTER_KEY;
  else process.env.VAULT_MASTER_KEY = savedVaultKey;
});

type Doc = Record<string, any> & { _id: string };

class FakeQuery {
  private predicates: Array<(doc: Doc) => boolean> = [];
  private sortDir: 'asc' | 'desc' = 'asc';
  private indexFields: string[] = [];

  constructor(
    private readonly docs: Doc[],
    private readonly indexDefs: Record<string, string[]>,
  ) {}

  withIndex(name: string, build?: (q: any) => any) {
    if (!this.indexDefs[name]) {
      throw new Error(`Unknown index "${name}" in FakeDb`);
    }
    this.indexFields = this.indexDefs[name];
    if (build) {
      const builder = {
        eq: (field: string, val: unknown) => {
          this.predicates.push((d) => d[field] === val);
          return builder;
        },
        gt: (field: string, val: any) => {
          this.predicates.push((d) => d[field] !== undefined && d[field] > val);
          return builder;
        },
        gte: (field: string, val: any) => {
          this.predicates.push((d) => d[field] !== undefined && d[field] >= val);
          return builder;
        },
        lt: (field: string, val: any) => {
          this.predicates.push((d) => d[field] !== undefined && d[field] < val);
          return builder;
        },
        lte: (field: string, val: any) => {
          this.predicates.push((d) => d[field] !== undefined && d[field] <= val);
          return builder;
        },
      };
      build(builder);
    }
    return this;
  }

  order(dir: 'asc' | 'desc') {
    this.sortDir = dir;
    return this;
  }

  private evaluate(): Doc[] {
    const matched = this.docs.filter((d) => this.predicates.every((fn) => fn(d)));
    const fields = this.indexFields.length > 0 ? this.indexFields : ['_id'];
    matched.sort((a, b) => {
      for (const f of fields) {
        const av = a[f];
        const bv = b[f];
        if (av === bv) continue;
        if (av === undefined) return -1;
        if (bv === undefined) return 1;
        return av < bv ? -1 : 1;
      }
      return 0;
    });
    if (this.sortDir === 'desc') matched.reverse();
    return matched.map((d) => ({ ...d }));
  }

  async take(n: number) {
    return this.evaluate().slice(0, n);
  }

  async collect() {
    return this.evaluate();
  }

  async first() {
    return this.evaluate()[0] ?? null;
  }

  async unique() {
    const rows = this.evaluate();
    if (rows.length > 1) {
      throw new Error(`Expected unique document, found ${rows.length}`);
    }
    return rows[0] ?? null;
  }
}

class FakeDb {
  private seq = 1;
  public tables: Record<string, Doc[]> = {
    hubs: [],
    townsfolk: [],
    relationships: [],
    characterComputers: [],
    stalwartOutbox: [],
    stalwartBrakeState: [],
    characterComms: [],
    adminAuditLog: [],
    operatorAlerts: [],
    residentState: [],
    geoMemories: [],
    characterEsims: [],
    characterGmails: [],
    characterDevices: [],
  };

  private indexes: Record<string, Record<string, string[]>> = {
    hubs: {
      slug: ['slug'],
    },
    townsfolk: {
      hub: ['hubSlug'],
      hubIdx: ['hubSlug', 'idx'],
      channel: ['channelNumber'],
    },
    relationships: {
      hub: ['hubSlug', 'lastChatAt'],
      pair: ['hubSlug', 'aIdx', 'bIdx'],
    },
    characterComputers: {
      channelNumber: ['channelNumber'],
      status: ['status'],
      createdAt: ['createdAt'],
    },
    stalwartOutbox: {
      status: ['status'],
      channelNumber: ['channelNumber'],
      createdAt: ['createdAt'],
      statusCreatedAt: ['status', 'createdAt'],
      mailId: ['mailId'],
      channelCreatedAt: ['channelNumber', 'createdAt'],
    },
    stalwartBrakeState: {
      key: ['key'],
    },
    characterComms: {
      character: ['hubSlug', 'idx', 'createdAt'],
      channelNum: ['channelNumber', 'createdAt'],
      outbox: ['channel', 'status', 'createdAt'],
      statusTime: ['status', 'createdAt'],
      replyTo: ['replyToCommId'],
      externalId: ['externalId'],
      mirrorStatus: ['direction', 'mirrorStatus', 'createdAt'],
      createdAt: ['createdAt'],
    },
    operatorAlerts: {
      statusTime: ['status', 'updatedAt'],
      channelCategory: ['channelNumber', 'category', 'status'],
    },
    residentState: {
      channel: ['channelNumber'],
      hubIdx: ['hubSlug', 'idx'],
      watched: ['watchedUntil'],
      updated: ['updatedAt'],
    },
    geoMemories: {
      resident: ['hubSlug', 'idx', 'createdAt'],
      dayMin: ['hubSlug', 'idx', 'simMinute'],
      recent: ['createdAt'],
    },
    adminAuditLog: {
      recent: ['createdAt'],
      character: ['hubSlug', 'idx', 'createdAt'],
      channel: ['channelNumber', 'createdAt'],
    },
    characterEsims: {
      character: ['hubSlug', 'idx'],
    },
    characterGmails: {
      character: ['hubSlug', 'idx'],
    },
    characterDevices: {
      character: ['hubSlug', 'idx'],
    },
  };

  normalizeId(table: string, id: string): string | null {
    if (typeof id !== 'string') return null;
    if (!id.startsWith(`${table}:`)) return null;
    return id;
  }

  query(table: string) {
    if (!this.tables[table]) this.tables[table] = [];
    return new FakeQuery(this.tables[table], this.indexes[table] ?? {});
  }

  async insert(table: string, value: Record<string, any>): Promise<string> {
    if (!this.tables[table]) this.tables[table] = [];
    const _id = `${table}:${this.seq++}`;
    const doc: Doc = { _id, _creationTime: Date.now() };
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) doc[k] = v;
    }
    this.tables[table].push(doc);
    return _id;
  }

  async get(id: string): Promise<Doc | null> {
    for (const rows of Object.values(this.tables)) {
      const hit = rows.find((r) => r._id === id);
      if (hit) return { ...hit };
    }
    return null;
  }

  async patch(id: string, patch: Record<string, any>): Promise<void> {
    for (const rows of Object.values(this.tables)) {
      const hit = rows.find((r) => r._id === id);
      if (hit) {
        for (const [k, v] of Object.entries(patch)) {
          if (v === undefined) delete hit[k];
          else hit[k] = v;
        }
        return;
      }
    }
    throw new Error(`Document not found for patch: ${id}`);
  }
}

async function seedM4Db(db: FakeDb) {
  const hubs = (hubData as any).hubs as any[];
  for (let i = 0; i < hubs.length; i++) {
    const h = hubs[i];
    await db.insert('hubs', {
      slug: h.slug,
      order: i,
      name: h.name,
      city: h.city,
      state: h.state,
      lat: h.lat,
      lng: h.lng,
    });
  }
  await db.insert('townsfolk', {
    hubSlug: 'ballantyne',
    idx: 1,
    channelNumber: 110,
    name: 'Maya Chen',
    contactEmail: 'ch0110@aitown.tv',
  });
  await db.insert('townsfolk', {
    hubSlug: 'ballantyne',
    idx: 2,
    channelNumber: 111,
    name: 'Owen Brooks',
    contactEmail: 'ch0111@aitown.tv',
  });
  await db.insert('townsfolk', {
    hubSlug: 'ballantyne',
    idx: 3,
    channelNumber: 112,
    name: 'Nora Hayes',
    contactEmail: 'ch0112@aitown.tv',
  });
  await db.insert('townsfolk', {
    hubSlug: 'dilworth',
    idx: 1,
    channelNumber: 542,
    name: 'Leo Park',
    contactEmail: 'ch0542@aitown.tv',
  });
  await db.insert('townsfolk', {
    hubSlug: 'charleston',
    idx: 9,
    channelNumber: 442,
    name: 'Elena Vance',
    contactEmail: 'ch0442@aitown.tv',
  });
  await db.insert('relationships', {
    hubSlug: 'ballantyne',
    aIdx: 1,
    bIdx: 2,
    aName: 'Maya Chen',
    bName: 'Owen Brooks',
    label: 'coffee regular',
    affinity: 15,
    familiarity: 10,
    lastChatAt: Date.now() - 10_000,
  });
}

function createFakeCtx(db: FakeDb, queryCalls: Array<{ fn: string; args: any }>) {
  return {
    runQuery: async (ref: any, args: any) => {
      const fn = getFunctionName(ref);
      queryCalls.push({ fn, args });
      requireAdminToken(args.token);
      if (fn === 'geo/peerEmailGraph:getPeerEmailCandidates') {
        return peerEmailGraphHandlers.getPeerEmailCandidates(db as any, args);
      }
      if (fn === 'geo/peerEmailGraph:suggestPeerEmails') {
        return peerEmailGraphHandlers.suggestPeerEmails(db as any, args);
      }
      if (fn === 'geo/realComms:listPendingStalwartMirrors') {
        return realCommsHandlers.listPendingStalwartMirrors(db as any, args);
      }
      if (fn === 'geo/stalwartOutbox:listStalwartOutbox') {
        return stalwartOutboxHandlers.listStalwartOutbox(db as any, args);
      }
      throw new Error(`Unexpected query in M4 test: ${fn}`);
    },
    runMutation: async (ref: any, args: any) => {
      const fn = getFunctionName(ref);
      queryCalls.push({ fn, args });
      requireAdminToken(args.token);
      if (fn === 'geo/realComms:ackStalwartMirror') {
        return realCommsHandlers.ackStalwartMirror(db as any, args);
      }
      if (fn === 'geo/stalwartOutbox:enqueueStalwartMail') {
        return stalwartOutboxHandlers.enqueueStalwartMail(db as any, args);
      }
      throw new Error(`Unexpected mutation in M4 test: ${fn}`);
    },
  };
}

describe('M4 Admin HTTP Routes (/admin-api/comms/peers* & /admin-api/comms/stalwart/*)', () => {
  test('enforces auth (401/400), security headers, validation (400/404), and 200 responses end-to-end', async () => {
    const prevToken = process.env.ADMIN_TOKEN;
    process.env.ADMIN_TOKEN = 'm4-test-tok';
    try {
      const registered: Array<{ path: string; method: string; handler: any }> = [];
      registerAdminHttpRoutes({ route: (spec: any) => registered.push(spec) } as any);

      const findRoute = (path: string, method: string) => {
        const hit = registered.find((r) => r.path === path && r.method === method);
        expect(hit).toBeDefined();
        return hit!;
      };

      const peersGetRoute = findRoute('/admin-api/comms/peers', 'GET');
      const peersSuggestRoute = findRoute('/admin-api/comms/peers/suggest', 'POST');
      const mirrorPendingRoute = findRoute('/admin-api/comms/stalwart/mirror/pending', 'GET');
      const mirrorAckRoute = findRoute('/admin-api/comms/stalwart/mirror/ack', 'POST');
      const outboxGetRoute = findRoute('/admin-api/comms/stalwart/outbox', 'GET');
      const enqueueRoute = findRoute('/admin-api/comms/stalwart/enqueue', 'POST');

      const db = new FakeDb();
      await seedM4Db(db);
      const calls: Array<{ fn: string; args: any }> = [];
      const fakeCtx = createFakeCtx(db, calls);

      const authHeaders = {
        Authorization: 'Bearer m4-test-tok',
        'Content-Type': 'application/json',
      };

      // 1. Auth & security headers across all 6 M4 routes
      for (const [route, url, method] of [
        [peersGetRoute, 'https://aitown.tv/admin-api/comms/peers?ch=110', 'GET'],
        [peersSuggestRoute, 'https://aitown.tv/admin-api/comms/peers/suggest', 'POST'],
        [mirrorPendingRoute, 'https://aitown.tv/admin-api/comms/stalwart/mirror/pending', 'GET'],
        [mirrorAckRoute, 'https://aitown.tv/admin-api/comms/stalwart/mirror/ack', 'POST'],
        [outboxGetRoute, 'https://aitown.tv/admin-api/comms/stalwart/outbox', 'GET'],
        [enqueueRoute, 'https://aitown.tv/admin-api/comms/stalwart/enqueue', 'POST'],
      ] as const) {
        const missingAuth = await route.handler._handler(
          fakeCtx,
          new Request(url, { method, ...(method === 'POST' ? { body: '{}' } : {}) }),
        );
        expect(missingAuth.status).toBe(401);
        expect(missingAuth.headers.get('cache-control')).toBe('no-store');
        expect(missingAuth.headers.get('x-content-type-options')).toBe('nosniff');

        const queryToken = await route.handler._handler(
          fakeCtx,
          new Request(url.includes('?') ? `${url}&token=leak` : `${url}?token=leak`, {
            method,
            ...(method === 'POST' ? { body: '{}' } : {}),
          }),
        );
        expect(queryToken.status).toBe(400);
        expect(queryToken.headers.get('cache-control')).toBe('no-store');
        expect(queryToken.headers.get('x-content-type-options')).toBe('nosniff');

        const wrongAuth = await route.handler._handler(
          fakeCtx,
          new Request(url, {
            method,
            headers: {
              'X-Admin-Token': 'wrong-token',
              'Content-Type': 'application/json',
            },
            ...(method === 'POST' ? { body: JSON.stringify({ channelNumber: 110, commId: 'x' }) } : {}),
          }),
        );
        expect(wrongAuth.status).toBe(401);
      }

      // 2. GET /admin-api/comms/peers validation (400 / 404) before & after ctx.runQuery
      const callsBeforeBadPeers = calls.length;
      for (const badQs of ['', '?ch=', '?ch=abc', '?ch=110.5', '?ch=0', '?ch=-4']) {
        const badResp = await peersGetRoute.handler._handler(
          fakeCtx,
          new Request(`https://aitown.tv/admin-api/comms/peers${badQs}`, {
            headers: { Authorization: 'Bearer m4-test-tok' },
          }),
        );
        expect(badResp.status).toBe(400);
        const body = await badResp.json();
        expect(body.ok).toBe(false);
        expect(body.error).toContain('Invalid channel number');
      }
      expect(calls.length).toBe(callsBeforeBadPeers);

      for (const missingCh of [9999, 120]) {
        const nfResp = await peersGetRoute.handler._handler(
          fakeCtx,
          new Request(`https://aitown.tv/admin-api/comms/peers?ch=${missingCh}`, {
            headers: { Authorization: 'Bearer m4-test-tok' },
          }),
        );
        expect(nfResp.status).toBe(404);
      }

      // 3. GET /admin-api/comms/peers 200 + limit=invalid / limit=0 / limit=1000 / includeCrossHub
      const peersInvalidLimitResp = await peersGetRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/peers?ch=110&limit=invalid', {
          headers: { 'X-Admin-Token': 'm4-test-tok' },
        }),
      );
      expect(peersInvalidLimitResp.status).toBe(200);
      expect(calls.at(-1)?.args.limit).toBeUndefined();
      const peersInvalidLimitBody = await peersInvalidLimitResp.json();
      expect(peersInvalidLimitBody.ok).toBe(true);
      expect(peersInvalidLimitBody.channelNumber).toBe(110);
      expect(peersInvalidLimitBody.peers.map((p: any) => p.channelNumber)).toEqual([111, 112, 542, 442]);
      for (const p of peersInvalidLimitBody.peers) {
        expect(CHANNEL_EMAIL_RE.test(p.email)).toBe(true);
      }

      const peersMinLimitResp = await peersGetRoute.handler._handler(
        fakeCtx,
        new Request(
          'https://aitown.tv/admin-api/comms/peers?channelNumber=110&limit=0&includeCrossHub=false',
          { headers: { Authorization: 'Bearer m4-test-tok' } },
        ),
      );
      expect(peersMinLimitResp.status).toBe(200);
      expect(calls.at(-1)?.args).toMatchObject({
        channelNumber: 110,
        limit: 0,
        includeCrossHub: false,
      });
      const peersMinLimitBody = await peersMinLimitResp.json();
      expect(peersMinLimitBody.peers.map((p: any) => p.channelNumber)).toEqual([111]);

      const peersMaxLimitResp = await peersGetRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/peers?ch=110&limit=1000&includeCrossHub=0', {
          headers: { Authorization: 'Bearer m4-test-tok' },
        }),
      );
      expect(peersMaxLimitResp.status).toBe(200);
      expect(calls.at(-1)?.args).toMatchObject({
        channelNumber: 110,
        limit: 1000,
        includeCrossHub: false,
      });
      const peersMaxLimitBody = await peersMaxLimitResp.json();
      expect(peersMaxLimitBody.peers.map((p: any) => p.channelNumber)).toEqual([111, 112]);

      // 4. POST /admin-api/comms/peers/suggest validation (400 / 404) & 200
      for (const badBody of [{}, { ch: 0 }, { channelNumber: 'bad' }, { channelNumber: 1.5 }, { ch: true }]) {
        const resp = await peersSuggestRoute.handler._handler(
          fakeCtx,
          new Request('https://aitown.tv/admin-api/comms/peers/suggest', {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify(badBody),
          }),
        );
        expect(resp.status).toBe(400);
      }

      const suggestNotFound = await peersSuggestRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/peers/suggest', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ channelNumber: 1621 }),
        }),
      );
      expect(suggestNotFound.status).toBe(404);

      const suggestOk = await peersSuggestRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/peers/suggest', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            ch: 110,
            limit: 3,
            includeCrossHub: false,
            cooldownMs: 0,
          }),
        }),
      );
      expect(suggestOk.status).toBe(200);
      const suggestJson = await suggestOk.json();
      expect(suggestJson.ok).toBe(true);
      expect(suggestJson.suggestions).toEqual(suggestJson.peers);
      expect(suggestJson.peers.map((p: any) => p.channelNumber)).toEqual([111, 112]);

      // 5. GET /admin-api/comms/stalwart/mirror/pending & POST /admin-api/comms/stalwart/mirror/ack
      const inboundRes = await realCommsHandlers.ingestInboundComm(db as any, undefined, {
        channel: 'gmail',
        toAddress: 'ch0110@aitown.tv',
        fromAddress: 'ch0111@aitown.tv',
        subject: 'Coffee at Amelie?',
        body: 'Want to grab coffee later?',
        externalId: '<inbound-m4-1@aitown.tv>',
        senderAuthenticated: true,
        nudgeLive: false,
        autoDraftReply: false,
      });
      const inboundCommId = inboundRes.comm.commId;

      await realCommsHandlers.ingestInboundComm(db as any, undefined, {
        channel: 'gmail',
        channelNumber: 111,
        toAddress: 'owen@gmail.com',
        fromAddress: 'friend@example.com',
        subject: 'Non-aitown inbound',
        body: 'Should not mirror to Stalwart.',
        externalId: '<inbound-gmail-1@example.com>',
        nudgeLive: false,
        autoDraftReply: false,
      });

      const badPendingResp = await mirrorPendingRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/mirror/pending?ch=abc', {
          headers: { Authorization: 'Bearer m4-test-tok' },
        }),
      );
      expect(badPendingResp.status).toBe(400);

      const pendingResp = await mirrorPendingRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/mirror/pending?ch=110&limit=10', {
          headers: { Authorization: 'Bearer m4-test-tok' },
        }),
      );
      expect(pendingResp.status).toBe(200);
      const pendingBody = await pendingResp.json();
      expect(pendingBody.ok).toBe(true);
      expect(pendingBody.count).toBe(1);
      expect(pendingBody.items[0]).toMatchObject({
        commId: inboundCommId,
        channelNumber: 110,
        toAddress: 'ch0110@aitown.tv',
        fromAddress: 'ch0111@aitown.tv',
        senderAuthenticated: true,
      });

      const ackMissingId = await mirrorAckRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/mirror/ack', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ imapUid: 10 }),
        }),
      );
      expect(ackMissingId.status).toBe(400);

      const ackBadUid = await mirrorAckRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/mirror/ack', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ commId: inboundCommId, imapUid: 'not-a-number' }),
        }),
      );
      expect(ackBadUid.status).toBe(400);

      const ackNotFound = await mirrorAckRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/mirror/ack', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ commId: 'characterComms:99999', imapUid: 10 }),
        }),
      );
      expect(ackNotFound.status).toBe(404);

      const ackOk1 = await mirrorAckRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/mirror/ack', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ commId: inboundCommId, imapUid: 42, mailbox: 'INBOX' }),
        }),
      );
      expect(ackOk1.status).toBe(200);
      expect(await ackOk1.json()).toMatchObject({
        ok: true,
        commId: inboundCommId,
        alreadyMirrored: false,
        imapUid: 42,
        mailbox: 'INBOX',
      });

      const ackOk2 = await mirrorAckRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/mirror/ack', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ commId: inboundCommId, imapUid: 99 }),
        }),
      );
      expect(ackOk2.status).toBe(200);
      expect(await ackOk2.json()).toMatchObject({
        ok: true,
        commId: inboundCommId,
        alreadyMirrored: true,
        imapUid: 42,
      });

      const pendingAfterAck = await mirrorPendingRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/mirror/pending', {
          headers: { Authorization: 'Bearer m4-test-tok' },
        }),
      );
      expect(pendingAfterAck.status).toBe(200);
      expect((await pendingAfterAck.json()).count).toBe(0);

      // 6. POST /admin-api/comms/stalwart/enqueue & GET /admin-api/comms/stalwart/outbox
      const badEnqCh = await enqueueRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/enqueue', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ channelNumber: 0, toAddress: 'ch0111@aitown.tv', body: 'hi' }),
        }),
      );
      expect(badEnqCh.status).toBe(400);

      const badEnqTo = await enqueueRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/enqueue', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            channelNumber: 110,
            toAddress: 'invalid-email',
            subject: 'Test',
            body: 'Hello',
          }),
        }),
      );
      expect(badEnqTo.status).toBe(400);

      const missingParentEnq = await enqueueRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/enqueue', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            channelNumber: 110,
            replyToCommId: 'characterComms:99999',
            body: 'Reply text',
          }),
        }),
      );
      expect(missingParentEnq.status).toBe(404);

      const goodReplyEnq = await enqueueRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/enqueue', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            channelNumber: 110,
            replyToCommId: inboundCommId,
            body: 'Yes! Let us meet at 3pm.',
          }),
        }),
      );
      expect(goodReplyEnq.status).toBe(200);
      const enqJson = await goodReplyEnq.json();
      expect(enqJson).toMatchObject({
        ok: true,
        channelNumber: 110,
        fromAddress: 'ch0110@aitown.tv',
        toAddress: 'ch0111@aitown.tv',
        subject: 'Re: Coffee at Amelie?',
        replyToCommId: inboundCommId,
        inReplyTo: '<inbound-m4-1@aitown.tv>',
      });

      const badOutboxCh = await outboxGetRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/outbox?ch=bad', {
          headers: { Authorization: 'Bearer m4-test-tok' },
        }),
      );
      expect(badOutboxCh.status).toBe(400);

      const outboxOk = await outboxGetRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/outbox?ch=110&status=queued&limit=10', {
          headers: { Authorization: 'Bearer m4-test-tok' },
        }),
      );
      expect(outboxOk.status).toBe(200);
      const outboxJson = await outboxOk.json();
      expect(outboxJson.ok).toBe(true);
      expect(outboxJson.count).toBe(1);
      expect(outboxJson.items[0]).toMatchObject({
        mailId: enqJson.mailId,
        channelNumber: 110,
        toAddress: 'ch0111@aitown.tv',
        status: 'queued',
        replyToCommId: inboundCommId,
        inReplyTo: '<inbound-m4-1@aitown.tv>',
      });
    } finally {
      if (prevToken === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = prevToken;
    }
  });
});
