import { describe, expect, test } from 'bun:test';
import hubData from '../../data/geo/hubs.json';
import { classifyAdminHttpError } from './adminHttp';
import { CAROLINAS_HUB_LOCATIONS } from './localFeedsLogic';
import { peerEmailGraphHandlers } from './peerEmailGraph';
import {
  CHANNEL_EMAIL_RE,
  DEFAULT_PEER_LIMIT,
  HUB_NEIGHBORS,
  MAX_CHANNEL_NUMBER,
  MAX_PEER_LIMIT,
  PEER_EMAIL_COOLDOWN_MS,
  clampPeerLimit,
  formatInternalChannelEmail,
  isChannelAitownEmail,
  isInternalAitownEmail,
  isNeighborHub,
  parseChannelEmail,
  scoreAndRankPeers,
  type PeerResidentInput,
} from './peerEmailGraphLogic';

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
}

class FakeDb {
  private seq = 1;
  public tables: Record<string, Doc[]> = {
    hubs: [],
    townsfolk: [],
    relationships: [],
    characterComputers: [],
    stalwartOutbox: [],
    characterComms: [],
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
    },
    characterComms: {
      character: ['hubSlug', 'idx', 'createdAt'],
      channelNum: ['channelNumber', 'createdAt'],
      statusTime: ['status', 'createdAt'],
    },
  };

  query(table: string) {
    if (!this.tables[table]) this.tables[table] = [];
    return new FakeQuery(this.tables[table], this.indexes[table] ?? {});
  }

  async insert(table: string, value: Record<string, any>): Promise<string> {
    if (!this.tables[table]) this.tables[table] = [];
    const _id = `${table}:${this.seq++}`;
    const doc: Doc = { _id };
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) doc[k] = v;
    }
    this.tables[table].push(doc);
    return _id;
  }
}

describe('peerEmailGraphLogic', () => {
  test('HUB_NEIGHBORS covers all 15 Carolinas hubs plus charlotte/raleigh aliases with no self-loops', () => {
    const seededSlugs = ((hubData as any).hubs as any[]).map((h) => String(h.slug));
    expect(seededSlugs.length).toBe(15);
    for (const slug of seededSlugs) {
      expect(Array.isArray(HUB_NEIGHBORS[slug])).toBe(true);
      expect(HUB_NEIGHBORS[slug].length).toBeGreaterThanOrEqual(2);
      expect(HUB_NEIGHBORS[slug]).not.toContain(slug);
    }
    for (const alias of ['charlotte', 'raleigh']) {
      expect(Array.isArray(HUB_NEIGHBORS[alias])).toBe(true);
      expect(HUB_NEIGHBORS[alias].length).toBeGreaterThanOrEqual(2);
      expect(HUB_NEIGHBORS[alias]).not.toContain(alias);
    }
    expect(CAROLINAS_HUB_LOCATIONS.length).toBe(17);
  });

  test('formatInternalChannelEmail and email guards enforce strict ^ch\\d{4}@aitown\\.tv$ and block external/spoofed addresses', () => {
    expect(formatInternalChannelEmail(1)).toBe('ch0001@aitown.tv');
    expect(formatInternalChannelEmail(110)).toBe('ch0110@aitown.tv');
    expect(formatInternalChannelEmail(1620)).toBe('ch1620@aitown.tv');

    expect(() => formatInternalChannelEmail(0)).toThrow();
    expect(() => formatInternalChannelEmail(-5)).toThrow();
    expect(() => formatInternalChannelEmail(1.5)).toThrow();
    expect(() => formatInternalChannelEmail(Number.NaN)).toThrow();

    expect(isInternalAitownEmail('ch0110@aitown.tv')).toBe(true);
    expect(isChannelAitownEmail('ch0110@aitown.tv')).toBe(true);
    expect(isInternalAitownEmail('resident@aitown.tv')).toBe(true);
    expect(isChannelAitownEmail('resident@aitown.tv')).toBe(false);

    const rejected = [
      '',
      '@aitown.tv',
      'ch0110@gmail.com',
      'ch0110@aitown.tv.evil.com',
      'ch0110@aitown.tv, evil@gmail.com',
      'ch0110@aitown.tv; evil@gmail.com',
      'ch0110@aitown.tv <evil@gmail.com>',
      'ch0110@aitown.tv\nBcc: evil@gmail.com',
      'ch0110@aitown.tv\r\nSubject: pwn',
      ' ch0110@aitown.tv',
    ];
    for (const addr of rejected) {
      expect(isInternalAitownEmail(addr)).toBe(false);
      expect(isChannelAitownEmail(addr)).toBe(false);
    }

    expect(parseChannelEmail('ch0110@aitown.tv')).toBe(110);
    expect(parseChannelEmail('alex.ch0442@aitown.tv')).toBe(442);
    expect(parseChannelEmail('ch9999@aitown.tv')).toBeNull();
    expect(parseChannelEmail('ch0110@gmail.com')).toBeNull();
  });

  test('scores same-hub > neighbor-hub > distant cross-hub and weights affinity + 0.5*familiarity', () => {
    const src: PeerResidentInput = {
      channelNumber: 110,
      idx: 1,
      hubSlug: 'ballantyne',
      name: 'Maya Chen',
    };
    const residents: PeerResidentInput[] = [
      src,
      { channelNumber: 111, idx: 2, hubSlug: 'ballantyne', name: 'Owen Brooks' },
      { channelNumber: 112, idx: 3, hubSlug: 'ballantyne', name: 'Nora Hayes' },
      { channelNumber: 545, idx: 4, hubSlug: 'dilworth', name: 'Leo Park' },
      { channelNumber: 442, idx: 9, hubSlug: 'charleston', name: 'Elena Vance' },
    ];
    const result = scoreAndRankPeers({
      sourceResident: src,
      residents,
      relationships: [
        { hubSlug: 'ballantyne', aIdx: 1, bIdx: 2, label: 'close friend', affinity: 12, familiarity: 8 },
      ],
      nowMs: 1_700_000_000_000,
    });

    expect(result.peers.map((p) => p.channelNumber)).toEqual([111, 112, 545, 442]);
    // 111: sameHub(40) + 12 + 0.5*8 = 56
    expect(result.peers[0]).toMatchObject({
      channelNumber: 111,
      email: 'ch0111@aitown.tv',
      sameHub: true,
      score: 56,
      relationshipLabel: 'close friend',
      reason: 'same_hub_relationship',
      cooldownRemainingMs: 0,
    });
    // 112: sameHub(40)
    expect(result.peers[1]).toMatchObject({
      channelNumber: 112,
      sameHub: true,
      score: 40,
      relationshipLabel: 'resident',
      reason: 'same_hub',
    });
    // 545: neighborHub(20)
    expect(result.peers[2]).toMatchObject({
      channelNumber: 545,
      sameHub: false,
      score: 20,
      reason: 'neighbor_hub',
    });
    // 442: distant crossHub(5)
    expect(result.peers[3]).toMatchObject({
      channelNumber: 442,
      sameHub: false,
      score: 5,
      reason: 'cross_hub',
    });

    for (const p of result.peers) {
      expect(CHANNEL_EMAIL_RE.test(p.email)).toBe(true);
    }
  });

  test('isNeighborHub supports haversine <= 110km fallback for custom hubs not in HUB_NEIGHBORS', () => {
    expect(
      isNeighborHub('custom-north', 'custom-south', [
        { slug: 'custom-north', lat: 35.0, lng: -80.8 },
        { slug: 'custom-south', lat: 35.4, lng: -80.8 }, // ~44 km
      ]),
    ).toBe(true);
    expect(
      isNeighborHub('custom-north', 'custom-far', [
        { slug: 'custom-north', lat: 35.0, lng: -80.8 },
        { slug: 'custom-far', lat: 32.7, lng: -79.9 }, // ~269 km
      ]),
    ).toBe(false);
  });

  test('ties break deterministically by ascending channelNumber', () => {
    const src: PeerResidentInput = { channelNumber: 110, idx: 1, hubSlug: 'ballantyne', name: 'Src' };
    const result = scoreAndRankPeers({
      sourceResident: src,
      residents: [
        src,
        { channelNumber: 120, idx: 11, hubSlug: 'ballantyne', name: 'Peer 120' },
        { channelNumber: 111, idx: 2, hubSlug: 'ballantyne', name: 'Peer 111' },
        { channelNumber: 115, idx: 6, hubSlug: 'ballantyne', name: 'Peer 115' },
      ],
    });
    expect(result.peers.map((p) => p.channelNumber)).toEqual([111, 115, 120]);
  });

  test('excludes self, retired/inactive residents, quarantined computers, and cross-hub when includeCrossHub=false', () => {
    const src: PeerResidentInput = { channelNumber: 110, idx: 1, hubSlug: 'ballantyne', name: 'Src' };
    const result = scoreAndRankPeers({
      sourceResident: src,
      residents: [
        src,
        { channelNumber: 111, idx: 2, hubSlug: 'ballantyne', name: 'Quarantined' },
        { channelNumber: 112, idx: 3, hubSlug: 'ballantyne', name: 'Retired', status: 'retired' },
        { channelNumber: 113, idx: 4, hubSlug: 'ballantyne', name: 'Inactive', status: 'inactive' },
        { channelNumber: 114, idx: 5, hubSlug: 'ballantyne', name: 'Healthy' },
        { channelNumber: 545, idx: 6, hubSlug: 'dilworth', name: 'Neighbor' },
        { channelNumber: 442, idx: 7, hubSlug: 'charleston', name: 'Distant' },
      ],
      quarantinedChannels: new Set([111]),
      includeCrossHub: false,
    });
    expect(result.peers.map((p) => p.channelNumber)).toEqual([114]);
  });

  test('enforces bidirectional 24h cooldown across stalwartOutbox and characterComms and lifts after expiry', () => {
    const nowMs = 1_700_100_000_000;
    const src: PeerResidentInput = { channelNumber: 110, idx: 1, hubSlug: 'ballantyne', name: 'Src' };
    const residents: PeerResidentInput[] = [
      src,
      { channelNumber: 111, idx: 2, hubSlug: 'ballantyne', name: 'Outbox Fwd' },
      { channelNumber: 112, idx: 3, hubSlug: 'ballantyne', name: 'Outbox Rev' },
      { channelNumber: 113, idx: 4, hubSlug: 'ballantyne', name: 'Comms Fwd' },
      { channelNumber: 114, idx: 5, hubSlug: 'ballantyne', name: 'Comms Rev' },
      { channelNumber: 115, idx: 6, hubSlug: 'ballantyne', name: 'Expired Cooldown' },
      { channelNumber: 116, idx: 7, hubSlug: 'ballantyne', name: 'Cancelled Outbox' },
    ];

    const res = scoreAndRankPeers({
      sourceResident: src,
      residents,
      outboxRows: [
        { channelNumber: 110, toAddress: 'ch0111@aitown.tv', createdAt: nowMs - 1_000, status: 'queued' },
        { channelNumber: 112, toAddress: 'ch0110@aitown.tv', createdAt: nowMs - 60_000, status: 'sent' },
        {
          channelNumber: 115,
          toAddress: 'ch0110@aitown.tv',
          createdAt: nowMs - PEER_EMAIL_COOLDOWN_MS,
          status: 'sent',
        },
        {
          channelNumber: 116,
          toAddress: 'ch0110@aitown.tv',
          createdAt: nowMs - 1_000,
          status: 'cancelled',
        },
      ],
      commsRows: [
        { channelNumber: 110, peerAddress: 'ch0113@aitown.tv', createdAt: nowMs - 120_000 },
        { channelNumber: 114, fromAddress: 'ch0110@aitown.tv', createdAt: nowMs - 180_000 },
      ],
      nowMs,
    });

    expect(res.peers.map((p) => p.channelNumber)).toEqual([115, 116]);
    expect(res.blockedByCooldown.map((b) => b.channelNumber)).toEqual([111, 112, 113, 114]);
    for (const b of res.blockedByCooldown) {
      expect(CHANNEL_EMAIL_RE.test(b.email)).toBe(true);
      expect(b.reason).toBe('pair_cooldown_active');
      expect(b.cooldownRemainingMs).toBeGreaterThan(0);
    }
  });

  test('clamps limit strictly to [1, 50] with default 10', () => {
    expect(clampPeerLimit(undefined)).toBe(DEFAULT_PEER_LIMIT);
    expect(clampPeerLimit(Number.NaN)).toBe(DEFAULT_PEER_LIMIT);
    expect(clampPeerLimit(0)).toBe(1);
    expect(clampPeerLimit(-20)).toBe(1);
    expect(clampPeerLimit(1000)).toBe(MAX_PEER_LIMIT);
    expect(clampPeerLimit(25.9)).toBe(25);
  });
});

describe('peerEmailGraph Convex handlers', () => {
  async function seedHubs(db: FakeDb) {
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
  }

  test('validates channelNumber: 400 on <=0 / NaN / non-integer, 404 on >1620 / missing resident', async () => {
    const db = new FakeDb();
    await seedHubs(db);

    for (const bad of [0, -5, Number.NaN, 1.5, undefined]) {
      let caught: unknown;
      try {
        await peerEmailGraphHandlers.getPeerEmailCandidates(db as any, { channelNumber: bad as any });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(classifyAdminHttpError(caught).status).toBe(400);
    }

    for (const missing of [MAX_CHANNEL_NUMBER + 1, 9999, 110]) {
      let caught: unknown;
      try {
        await peerEmailGraphHandlers.getPeerEmailCandidates(db as any, { channelNumber: missing });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(classifyAdminHttpError(caught).status).toBe(404);
    }
  });

  test('ranks same-hub relationship > same-hub > neighbor-hub > distant cross-hub with bounded DB queries', async () => {
    const db = new FakeDb();
    await seedHubs(db);

    // Ballantyne is order 1 (channels 109..216), Dilworth is order 5 (541..648), Charleston is order 4 (433..540)
    await db.insert('townsfolk', { hubSlug: 'ballantyne', idx: 1, channelNumber: 110, name: 'Maya Chen' });
    await db.insert('townsfolk', { hubSlug: 'ballantyne', idx: 2, channelNumber: 111, name: 'Owen Brooks' });
    await db.insert('townsfolk', { hubSlug: 'ballantyne', idx: 3, channelNumber: 112, name: 'Nora Hayes' });
    await db.insert('townsfolk', { hubSlug: 'ballantyne', idx: 4, channelNumber: 113, name: 'Quarantined Peer' });
    await db.insert('townsfolk', {
      hubSlug: 'ballantyne',
      idx: 5,
      channelNumber: 114,
      name: 'Retired Peer',
      status: 'retired',
    });
    await db.insert('townsfolk', { hubSlug: 'dilworth', idx: 1, channelNumber: 542, name: 'Dilworth Neighbor' });
    await db.insert('townsfolk', { hubSlug: 'charleston', idx: 9, channelNumber: 442, name: 'Charleston Distant' });

    await db.insert('relationships', {
      hubSlug: 'ballantyne',
      aIdx: 1,
      bIdx: 2,
      aName: 'Maya Chen',
      bName: 'Owen Brooks',
      label: 'coffee regular',
      affinity: 15,
      familiarity: 10,
      lastChatAt: 1_700_000_000_000,
    });
    await db.insert('characterComputers', {
      hubSlug: 'ballantyne',
      idx: 4,
      channelNumber: 113,
      characterName: 'Quarantined Peer',
      status: 'quarantined',
    });

    const getRes = await peerEmailGraphHandlers.getPeerEmailCandidates(db as any, {
      channelNumber: 110,
      limit: 10,
    });
    const postRes = await peerEmailGraphHandlers.suggestPeerEmails(db as any, {
      channelNumber: 110,
      limit: 10,
    });

    expect(getRes).toEqual(postRes);
    expect(getRes.ok).toBe(true);
    expect(getRes.channelNumber).toBe(110);
    expect(getRes.count).toBe(4);
    expect(getRes.peers).toEqual(getRes.suggestions);
    expect(getRes.peers.map((p) => p.channelNumber)).toEqual([111, 112, 542, 442]);
    expect(getRes.peers[0].score).toBe(60); // 40 + 15 + 0.5*10
    expect(getRes.peers[0].reason).toBe('same_hub_relationship');
    expect(getRes.peers[2].reason).toBe('neighbor_hub');
    expect(getRes.peers[3].reason).toBe('cross_hub');

    for (const p of getRes.peers) {
      expect(CHANNEL_EMAIL_RE.test(p.email)).toBe(true);
      expect(p.email).not.toContain('gmail.com');
    }
  });

  test('resolves residents lacking explicit channelNumber via hub order and enforces bidirectional cooldown', async () => {
    const db = new FakeDb();
    await seedHubs(db);
    const nowMs = 1_700_500_000_000;

    // Ballantyne has order 1 -> idx 1 => channel 109 + 1 = 110; idx 2 => 111; idx 3 => 112
    await db.insert('townsfolk', { hubSlug: 'ballantyne', idx: 1, name: 'Maya Legacy' });
    await db.insert('townsfolk', { hubSlug: 'ballantyne', idx: 2, name: 'Owen Legacy' });
    await db.insert('townsfolk', { hubSlug: 'ballantyne', idx: 3, name: 'Nora Legacy' });
    await db.insert('townsfolk', { hubSlug: 'charleston', idx: 9, name: 'Charleston Legacy' });

    // Forward stalwartOutbox touch (110 -> 111)
    await db.insert('stalwartOutbox', {
      mailId: 'ch0110-mail-0001',
      hubSlug: 'ballantyne',
      idx: 1,
      channelNumber: 110,
      toAddress: 'ch0111@aitown.tv',
      status: 'queued',
      createdAt: nowMs - 5_000,
      updatedAt: nowMs - 5_000,
    });
    // Reverse characterComms touch (112 -> 110)
    await db.insert('characterComms', {
      hubSlug: 'ballantyne',
      idx: 3,
      channelNumber: 112,
      direction: 'outbound',
      channel: 'gmail',
      peerAddress: 'ch0110@aitown.tv',
      status: 'sent',
      createdAt: nowMs - 10_000,
      updatedAt: nowMs - 10_000,
    });

    const sameHubOnly = await peerEmailGraphHandlers.suggestPeerEmails(db as any, {
      channelNumber: 110,
      includeCrossHub: false,
      limit: 10,
      nowMs,
    });
    expect(sameHubOnly.peers).toEqual([]);
    expect(sameHubOnly.count).toBe(0);
    expect(sameHubOnly.blockedByCooldown.map((b) => b.channelNumber)).toEqual([111, 112]);

    const withCrossHub = await peerEmailGraphHandlers.getPeerEmailCandidates(db as any, {
      channelNumber: 110,
      includeCrossHub: true,
      limit: 10,
      nowMs,
    });
    expect(withCrossHub.peers.map((p) => p.channelNumber)).toEqual([442]);
    expect(withCrossHub.peers[0].email).toBe('ch0442@aitown.tv');
  });

  test('clamps limit=0 to 1 and limit=1000 to 50 across large seeded cohort', async () => {
    const db = new FakeDb();
    await seedHubs(db);

    await db.insert('townsfolk', { hubSlug: 'ballantyne', idx: 0, channelNumber: 109, name: 'Src 109' });
    for (let i = 1; i <= 65; i++) {
      await db.insert('townsfolk', {
        hubSlug: 'ballantyne',
        idx: i,
        channelNumber: 109 + i,
        name: `Peer ${109 + i}`,
      });
    }

    const minRes = await peerEmailGraphHandlers.getPeerEmailCandidates(db as any, {
      channelNumber: 109,
      limit: 0,
    });
    expect(minRes.peers.length).toBe(1);
    expect(minRes.count).toBe(1);

    const maxRes = await peerEmailGraphHandlers.getPeerEmailCandidates(db as any, {
      channelNumber: 109,
      limit: 1000,
    });
    expect(maxRes.peers.length).toBe(50);
    expect(maxRes.count).toBe(50);
  });
});
