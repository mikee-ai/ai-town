import { afterEach, describe, expect, test } from 'bun:test';
import hubData from '../../data/geo/hubs.json';
import { context as chatContext, run as chatRun } from './chat';
import { pulseContext, pulseResidents } from './life';
import { listAdminFeeds, localFeedsHandlers, syncAdminFeeds, syncAll } from './localFeeds';
import {
  CAROLINAS_HUB_LOCATIONS,
  FEED_SOURCES,
  isSevereFeedItem,
  matchCarolinasHub,
  normalizeSeverity,
  parseDotIncidents,
  parseNwsAlerts,
  parseRssOrAtom,
  sanitizeFeedUrl,
  stripHtmlXss,
} from './localFeedsLogic';
import { networkFeed } from './queries';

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
    this.indexFields = this.indexDefs[name] ?? [];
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

  filter(fn: (q: any) => any) {
    const q = {
      eq: (lhs: any, rhs: any) => (d: Doc) => (typeof lhs === 'function' ? lhs(d) : d[lhs]) === rhs,
      field: (name: string) => (d: Doc) => d[name],
    };
    const pred = fn(q);
    if (typeof pred === 'function') this.predicates.push(pred);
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
    const all = this.evaluate();
    if (all.length > 1) throw new Error('Expected unique row');
    return all[0] ?? null;
  }
}

class FakeDb {
  private seq = 1;
  public tables: Record<string, Doc[]> = {
    localFeedItems: [],
    townEvents: [],
    geoMemories: [],
    hubs: [],
    townsfolk: [],
    hubWeather: [],
    geoChats: [],
    feedPosts: [],
    residentState: [],
    relationships: [],
    geoArcs: [],
  };

  private indexes: Record<string, Record<string, string[]>> = {
    localFeedItems: {
      externalId: ['externalId'],
      sourceTime: ['source', 'publishedAt'],
      hubTime: ['hubSlug', 'publishedAt'],
      publishedAt: ['publishedAt'],
    },
    townEvents: {
      externalId: ['externalId'],
      hub: ['hubSlug', 'activeUntil'],
      recent: ['createdAt'],
    },
    geoMemories: {
      resident: ['hubSlug', 'idx', 'createdAt'],
      recent: ['createdAt'],
    },
    hubs: {
      slug: ['slug'],
    },
    townsfolk: {
      hub: ['hubSlug'],
      hubIdx: ['hubSlug', 'idx'],
    },
    hubWeather: {
      hub: ['hubSlug'],
    },
    geoChats: {
      statusRecent: ['status', 'createdAt'],
      hub: ['hubSlug', 'createdAt'],
    },
    feedPosts: {
      recent: ['createdAt'],
    },
    residentState: {
      hubIdx: ['hubSlug', 'idx'],
    },
    relationships: {
      hub: ['hubSlug', 'lastChatAt'],
      pair: ['hubSlug', 'aIdx', 'bIdx'],
    },
    geoArcs: {
      resident: ['hubSlug', 'aIdx', 'status'],
      pair: ['hubSlug', 'aIdx', 'bIdx'],
    },
  };

  query(table: string) {
    if (!this.tables[table]) this.tables[table] = [];
    return new FakeQuery(this.tables[table], this.indexes[table] ?? {});
  }

  async get(id: string) {
    for (const rows of Object.values(this.tables)) {
      const hit = rows.find((r) => r._id === id);
      if (hit) return { ...hit };
    }
    return null;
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

  async patch(id: string, fields: Record<string, any>): Promise<void> {
    for (const rows of Object.values(this.tables)) {
      const hit = rows.find((r) => r._id === id);
      if (hit) {
        for (const [k, v] of Object.entries(fields)) {
          if (v === undefined) delete hit[k];
          else hit[k] = v;
        }
        return;
      }
    }
  }
}

describe('localFeedsLogic', () => {
  test('includes all 15 hubs from data/geo/hubs.json plus charlotte and raleigh aliases', () => {
    expect(FEED_SOURCES).toEqual(['nws', 'ncdot', 'scdot', 'rss']);
    const seededSlugs = ((hubData as any).hubs as any[]).map((h) => h.slug);
    const locSlugs = new Set(CAROLINAS_HUB_LOCATIONS.map((h) => h.slug));
    for (const slug of seededSlugs) {
      expect(locSlugs.has(slug)).toBe(true);
    }
    expect(locSlugs.has('charlotte')).toBe(true);
    expect(locSlugs.has('raleigh')).toBe(true);
  });

  test('matchCarolinasHub resolves exact slug -> haversine <=65km -> county/city -> state -> network', () => {
    expect(matchCarolinasHub({ explicitHub: 'charlotte' })).toBe('charlotte');
    expect(matchCarolinasHub({ explicitHub: 'Mount Pleasant' })).toBe('mount-pleasant');
    // Coordinates near Asheville
    expect(matchCarolinasHub({ lat: 35.60, lng: -82.55 })).toBe('asheville');
    // Reference cities are never a home: Raleigh is 200+ km from every town.
    expect(matchCarolinasHub({ lat: 35.78, lng: -78.64 })).toBe('network');
    expect(matchCarolinasHub({ text: 'Raleigh-based company opens Charlotte office' })).toBe('charlotte');
    // An Outer Banks alert (NWS Newport/Morehead City office, ~400 km away) belongs
    // to no town here — not to the fallback hub and not to whatever is nearest.
    expect(
      matchCarolinasHub({
        lat: 34.74,
        lng: -76.75,
        text: 'Coastal Flood Advisory issued December 8 by NWS Newport/Morehead City NC',
        defaultHub: 'ballantyne',
      }),
    ).toBe('network');
    // Coordinates far outside Carolinas (>65 km) fall back to text/state/network
    expect(matchCarolinasHub({ lat: 40.71, lng: -74.0 })).toBe('network');
    // County / city keyword match
    expect(matchCarolinasHub({ text: 'Severe thunderstorm in Buncombe County' })).toBe('asheville');
    expect(matchCarolinasHub({ text: 'Crash near Richland County exit' })).toBe('columbia');
    // State fallback
    expect(matchCarolinasHub({ text: 'Statewide advisory across NC highways' })).toBe('ballantyne');
    expect(matchCarolinasHub({ text: 'Coastal advisory across SC coast' })).toBe('columbia');
    // Network fallback
    expect(matchCarolinasHub({ text: 'General national bulletin' })).toBe('network');
  });

  test('stripHtmlXss strips script/style/HTML tags, decodes entities, and truncates with ...', () => {
    expect(
      stripHtmlXss('<script>alert(1)</script><style>.x{color:red}</style><b>Storm &amp; Hail</b>'),
    ).toBe('Storm & Hail');
    expect(stripHtmlXss('&lt;script&gt;window.pwn=1&lt;/script&gt;Safe &#39;Alert&#39;')).toBe(
      "Safe 'Alert'",
    );
    const long = stripHtmlXss(`<script>evil()</script>${'A'.repeat(1024)}`, 400);
    expect(long.length).toBeLessThanOrEqual(400);
    expect(long.endsWith('...')).toBe(true);
    expect(long).not.toContain('evil()');
  });

  test('sanitizeFeedUrl allows only http/https and rejects javascript/data/file schemes', () => {
    expect(sanitizeFeedUrl('https://api.weather.gov/alerts/active?area=NC,SC')).toBe(
      'https://api.weather.gov/alerts/active?area=NC,SC',
    );
    expect(sanitizeFeedUrl('http://127.0.0.1:8080/feed')).toBe('http://127.0.0.1:8080/feed');
    expect(sanitizeFeedUrl('javascript:alert(1)')).toBe('');
    expect(sanitizeFeedUrl('data:text/html,<script>alert(1)</script>')).toBe('');
    expect(sanitizeFeedUrl('file:///etc/passwd')).toBe('');
    expect(sanitizeFeedUrl('javascript:alert(1)', 'https://local.example.org/news')).toBe(
      'https://local.example.org/news',
    );
  });

  test('parseNwsAlerts parses both E2E mock GeoJSON and real api.weather.gov ISO GeoJSON', () => {
    const nowMs = 1_760_000_000_000;
    const mockRaw = JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          id: 'nws-clt-001',
          properties: {
            id: 'nws-clt-001',
            hubSlug: 'ballantyne',
            event: 'Severe Thunderstorm Warning',
            headline: 'Severe Thunderstorm Warning for Mecklenburg County',
            description: '<script>alert(1)</script><b>Storm Watch</b> near Ballantyne',
            severity: 'Severe',
            publishedAt: nowMs,
            expiresAt: nowMs + 3_600_000,
          },
        },
      ],
    });
    const mockItems = parseNwsAlerts(mockRaw, 'https://api.weather.gov/alerts/active?area=NC,SC', nowMs);
    expect(mockItems).toHaveLength(1);
    expect(mockItems[0].hubSlug).toBe('ballantyne');
    expect(mockItems[0].severity).toBe('severe');
    expect(mockItems[0].summary).toBe('Storm Watch near Ballantyne');
    expect(isSevereFeedItem(mockItems[0])).toBe(true);

    const realNwsRaw = JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          id: 'https://api.weather.gov/alerts/urn:oid:2.49.0.1.840.0.test1',
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [-82.56, 35.58],
                [-82.54, 35.58],
                [-82.54, 35.60],
                [-82.56, 35.60],
              ],
            ],
          },
          properties: {
            '@id': 'https://api.weather.gov/alerts/urn:oid:2.49.0.1.840.0.test1',
            areaDesc: 'Buncombe, NC',
            sent: '2026-12-02T12:00:00Z',
            expires: '2026-12-02T16:00:00Z',
            severity: 'Extreme',
            headline: 'Flash Flood Emergency issued for Buncombe',
            description: 'Move to higher ground immediately.',
          },
        },
      ],
    });
    const realItems = parseNwsAlerts(realNwsRaw, 'https://api.weather.gov/alerts/active?area=NC,SC', nowMs);
    expect(realItems).toHaveLength(1);
    expect(realItems[0].hubSlug).toBe('asheville');
    expect(realItems[0].severity).toBe('extreme');
    expect(realItems[0].publishedAt).toBe(Date.parse('2026-12-02T12:00:00Z'));
    expect(realItems[0].expiresAt).toBe(Date.parse('2026-12-02T16:00:00Z'));

    // Zone-only alerts carry no geometry and no hub county. "NC" alone must not
    // route an Outer Banks advisory into the Charlotte default.
    const zoneOnlyRaw = JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          id: 'https://api.weather.gov/alerts/urn:oid:hatteras',
          geometry: null,
          properties: {
            id: 'https://api.weather.gov/alerts/urn:oid:hatteras',
            areaDesc: 'Hatteras Island',
            event: 'Coastal Flood Advisory',
            headline: 'Coastal Flood Advisory issued December 8 at 8:24AM EST',
            description: 'Minor coastal flooding is expected around the evening high tide.',
            severity: 'Minor',
            sent: '2026-12-08T13:24:00Z',
            expires: '2026-12-08T21:00:00Z',
          },
        },
      ],
    });
    const zoneOnly = parseNwsAlerts(zoneOnlyRaw, 'https://api.weather.gov/alerts/active?area=NC,SC', nowMs);
    expect(zoneOnly).toHaveLength(1);
    expect(zoneOnly[0].hubSlug).toBe('network');

    expect(() => parseNwsAlerts('{broken-json', 'https://api.weather.gov', nowMs)).toThrow();
    expect(() => parseNwsAlerts('{}', 'https://api.weather.gov', nowMs)).toThrow();
  });

  test('parseDotIncidents supports { incidents }, GeoJSON FeatureCollection, and raw arrays', () => {
    const nowMs = 1_760_000_000_000;
    const objPayload = JSON.stringify({
      incidents: [
        {
          id: 'ncdot-1',
          hubSlug: 'ballantyne',
          title: 'I-485 Lane Closure',
          description: 'Utility repair.',
          severity: 'high',
          publishedAt: nowMs,
          expiresAt: nowMs + 3_600_000,
        },
      ],
    });
    const p1 = parseDotIncidents(objPayload, 'ncdot', 'https://ncdot.gov/inc', nowMs);
    expect(p1).toHaveLength(1);
    expect(p1[0].hubSlug).toBe('ballantyne');
    expect(p1[0].severity).toBe('high');

    const geoPayload = JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          id: 'scdot-geo-1',
          geometry: { type: 'Point', coordinates: [-79.9313, 32.7797] },
          properties: {
            reason: 'Bridge inspection on US-17',
            description: 'Expect 15 min delay.',
            severity: 'moderate',
            url: 'javascript:alert(1)',
          },
        },
      ],
    });
    const p2 = parseDotIncidents(geoPayload, 'scdot', 'https://511sc.org/inc', nowMs);
    expect(p2).toHaveLength(1);
    expect(p2[0].hubSlug).toBe('charleston');
    expect(p2[0].url).toBe('https://511sc.org/inc');

    const arrPayload = JSON.stringify([
      {
        incidentId: 9021,
        countyName: 'Greenville',
        road: 'I-85 Northbound',
        description: 'Left lane blocked.',
        impact: 'minor',
        startDate: '2026-12-02T10:00:00Z',
      },
    ]);
    const p3 = parseDotIncidents(arrPayload, 'scdot', 'https://511sc.org/inc', nowMs);
    expect(p3).toHaveLength(1);
    expect(p3[0].externalId).toBe('9021');
    expect(p3[0].hubSlug).toBe('greenville');
    expect(p3[0].severity).toBe('minor');

    expect(() => parseDotIncidents('not-json', 'ncdot', 'https://ncdot.gov', nowMs)).toThrow();
    expect(() => parseDotIncidents('{"foo":1}', 'ncdot', 'https://ncdot.gov', nowMs)).toThrow();
  });

  test('parseRssOrAtom parses RSS 2.0 & Atom, strips CDATA XSS, and throws on malformed XML', () => {
    const nowMs = 1_760_000_000_000;
    const rssXml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<rss version="2.0"><channel><title>Carolinas Local</title>' +
      '<item><guid>rss-clt-001</guid><category>charlotte</category>' +
      '<title>South End Market Hours</title>' +
      '<description><![CDATA[<script>window.pwn=1</script>Weekend market opens early]]></description>' +
      '<link>https://local.example.org/south-end-market</link></item>' +
      '</channel></rss>';
    const rssItems = parseRssOrAtom(rssXml, 'https://local.example.org/rss', nowMs);
    expect(rssItems).toHaveLength(1);
    expect(rssItems[0].externalId).toBe('rss-clt-001');
    expect(rssItems[0].hubSlug).toBe('charlotte');
    expect(rssItems[0].summary).toBe('Weekend market opens early');
    expect(rssItems[0].url).toBe('https://local.example.org/south-end-market');

    const atomXml =
      '<feed xmlns="http://www.w3.org/2005/Atom"><title>WUNC</title>' +
      '<entry><id>atom-avl-1</id><title>Asheville River Arts Reopening</title>' +
      '<summary>Studios open Saturday in Asheville.</summary>' +
      '<link rel="alternate" href="https://wunc.org/asheville-arts" />' +
      '<updated>2026-12-02T09:00:00Z</updated>' +
      '</entry></feed>';
    const atomItems = parseRssOrAtom(atomXml, 'https://wunc.org/feed', nowMs);
    expect(atomItems).toHaveLength(1);
    expect(atomItems[0].hubSlug).toBe('asheville');
    expect(atomItems[0].url).toBe('https://wunc.org/asheville-arts');

    // A city press feed has no place in its headline: the town default routes it,
    // while a headline that names another Carolinas town still wins.
    const cityXml =
      '<rss version="2.0"><channel><title>City of Charleston news</title>' +
      '<item><title>Holiday events schedule and road closures announced</title>' +
      '<link>https://www.charleston-sc.gov/news/holiday-events</link></item>' +
      '<item><title>Asheville transit route changes start Monday</title>' +
      '<link>https://www.charleston-sc.gov/news/transit</link></item>' +
      '</channel></rss>';
    const cityItems = parseRssOrAtom(cityXml, 'https://www.charleston-sc.gov/rss', nowMs, {
      defaultHub: 'charleston',
    });
    expect(cityItems.map((item) => item.hubSlug)).toEqual(['charleston', 'asheville']);

    expect(() =>
      parseRssOrAtom('<rss><channel><item><title>Unclosed', 'https://x.org/rss', nowMs),
    ).toThrow(/Malformed XML: unclosed/i);
    expect(() =>
      parseRssOrAtom('<rss><channel><item><title>Missing close</item></channel></rss>', 'https://x.org/rss', nowMs),
    ).toThrow(/Malformed XML: unclosed/i);
    expect(normalizeSeverity('CRITICAL')).toBe('high');
  });

  test('parseRssOrAtom handles self-closing Atom/RSS tags without crashing and preserves unclosed errors', () => {
    const nowMs = 1_760_000_000_000;

    // 1. Valid Atom feed with self-closing <category term="charlotte" />, <summary />, <content />, and <entry />
    const atomSelfClosingXml =
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<feed xmlns="http://www.w3.org/2005/Atom">' +
      '<title>Carolinas News</title>' +
      '<entry />' +
      '<entry>' +
      '<id>atom-clt-1</id>' +
      '<title>Transit schedule update</title>' +
      '<summary />' +
      '<content type="html"/>' +
      '<link rel="alternate" href="https://example.org/transit"/>' +
      '<category term="news" />' +
      '<category term="charlotte" />' +
      '<updated>2026-12-02T12:00:00Z</updated>' +
      '</entry>' +
      '</feed>';
    const atomItems = parseRssOrAtom(atomSelfClosingXml, 'https://example.org/atom.xml', nowMs);
    expect(atomItems).toHaveLength(1);
    expect(atomItems[0].externalId).toBe('atom-clt-1');
    expect(atomItems[0].hubSlug).toBe('charlotte');
    expect(atomItems[0].summary).toBe('');
    expect(atomItems[0].url).toBe('https://example.org/transit');

    // 2. Valid RSS feed with self-closing <description />, <guid />, and <item />
    const rssSelfClosingXml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<rss version="2.0"><channel><title>Carolinas RSS</title>' +
      '<item />' +
      '<item>' +
      '<guid />' +
      '<title>Asheville Greenway Reopening</title>' +
      '<description />' +
      '<link>https://example.org/asheville-greenway</link>' +
      '<pubDate />' +
      '</item>' +
      '</channel></rss>';
    const rssItems = parseRssOrAtom(rssSelfClosingXml, 'https://example.org/rss.xml', nowMs);
    expect(rssItems).toHaveLength(1);
    expect(rssItems[0].externalId).toBe('https://example.org/asheville-greenway');
    expect(rssItems[0].hubSlug).toBe('asheville');
    expect(rssItems[0].summary).toBe('');
    expect(rssItems[0].publishedAt).toBe(nowMs);

    // 3. Truly unclosed non-self-closing XML still throws Malformed XML: unclosed ...
    expect(() =>
      parseRssOrAtom('<rss><channel><item><title>Unclosed', 'https://x.org/rss', nowMs),
    ).toThrow(/Malformed XML: unclosed/i);
    expect(() =>
      parseRssOrAtom(
        '<feed xmlns="http://www.w3.org/2005/Atom"><entry><summary /><summary>Unclosed</entry></feed>',
        'https://x.org/atom',
        nowMs,
      ),
    ).toThrow(/Malformed XML: unclosed <summary> tag/i);
  });
});

describe('localFeeds handlers, actions, queries & sim context', () => {
  const origFetch = globalThis.fetch;
  const origEnv = {
    ADMIN_TOKEN: process.env.ADMIN_TOKEN,
    AITOWN_NWS_ALERTS_URL: process.env.AITOWN_NWS_ALERTS_URL,
    AITOWN_NCDOT_FEEDS_URL: process.env.AITOWN_NCDOT_FEEDS_URL,
    AITOWN_SCDOT_FEEDS_URL: process.env.AITOWN_SCDOT_FEEDS_URL,
    AITOWN_LOCAL_RSS_URLS: process.env.AITOWN_LOCAL_RSS_URLS,
    FAST_LLM_API_URL: process.env.FAST_LLM_API_URL,
    LLM_API_URL: process.env.LLM_API_URL,
  };

  afterEach(() => {
    globalThis.fetch = origFetch;
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test('upsertFeedBatch deduplicates, promotes severe townEvents & <=3 geoMemories, and listFeeds filters/clamps', async () => {
    const db = new FakeDb();
    const nowMs = 1_760_000_000_000;

    await db.insert('hubs', { slug: 'ballantyne', name: 'Ballantyne', order: 1 });
    for (let i = 0; i < 5; i++) {
      await db.insert('townsfolk', { hubSlug: 'ballantyne', idx: i, name: `Res ${i}` });
    }

    const batch1 = await localFeedsHandlers.upsertFeedBatch(db as any, {
      nowMs,
      items: [
        {
          externalId: 'nws-sev-1',
          source: 'nws',
          hubSlug: 'ballantyne',
          title: 'Severe Thunderstorm Warning',
          summary: 'High winds and hail expected.',
          severity: 'severe',
          url: 'https://api.weather.gov/alerts/1',
          publishedAt: nowMs - 1000,
          expiresAt: nowMs + 3_600_000,
        },
        {
          externalId: 'net-info-1',
          source: 'rss',
          hubSlug: 'network',
          title: 'Carolinas Statewide Update',
          summary: 'Regional grid stable.',
          severity: 'info',
          url: 'https://wunc.org/1',
          publishedAt: nowMs - 500,
          expiresAt: nowMs + 3_600_000,
        },
        {
          externalId: 'expired-1',
          source: 'ncdot',
          hubSlug: 'asheville',
          title: 'Old I-26 Fog',
          summary: 'Cleared.',
          severity: 'moderate',
          url: 'https://ncdot.gov/old',
          publishedAt: nowMs - 50_000,
          expiresAt: nowMs - 10_000,
        },
      ],
    });

    expect(batch1.syncedCount).toBe(3);
    expect(batch1.deduplicatedCount).toBe(0);
    expect(batch1.promotedEvents).toBe(1);
    expect(batch1.promotedMemories).toBe(3);
    expect(db.tables.townEvents).toHaveLength(1);
    expect(db.tables.townEvents[0].externalId).toBe('nws-sev-1');
    expect(db.tables.townEvents[0].severity).toBe('severe');
    expect(db.tables.geoMemories).toHaveLength(3);
    expect(db.tables.geoMemories[0].kind).toBe('event');
    expect(db.tables.geoMemories[0].importance).toBe(7);

    // Repeat batch deduplicates without duplicating townEvents or geoMemories
    const batch2 = await localFeedsHandlers.upsertFeedBatch(db as any, {
      nowMs: nowMs + 5000,
      items: [
        {
          externalId: 'nws-sev-1',
          source: 'nws',
          hubSlug: 'ballantyne',
          title: 'Severe Thunderstorm Warning',
          summary: 'Updated warning text.',
          severity: 'severe',
          url: 'https://api.weather.gov/alerts/1',
          publishedAt: nowMs - 1000,
          expiresAt: nowMs + 3_600_000,
        },
      ],
    });
    expect(batch2.syncedCount).toBe(0);
    expect(batch2.deduplicatedCount).toBe(1);
    expect(db.tables.townEvents).toHaveLength(1);
    expect(db.tables.geoMemories).toHaveLength(3);

    // listFeeds excludes expired by default and includes 'network' for hub queries
    const activeBallantyne = await localFeedsHandlers.listFeeds(db as any, {
      hubSlug: 'ballantyne',
      nowMs,
    });
    expect(activeBallantyne.ok).toBe(true);
    expect(activeBallantyne.count).toBe(2);
    expect(activeBallantyne.items[0].externalId).toBe('net-info-1');
    expect(activeBallantyne.items[1].externalId).toBe('nws-sev-1');
    expect(activeBallantyne.townEvents.some((e: any) => e.externalId === 'nws-sev-1')).toBe(true);

    // includeExpired: true brings back expired-1
    const allWithExpired = await localFeedsHandlers.listFeeds(db as any, {
      includeExpired: true,
      nowMs,
    });
    expect(allWithExpired.count).toBe(3);

    // Limit clamping: 0 -> 1, -5 -> 1, 9999 -> <=100, NaN -> 30
    expect(
      (await localFeedsHandlers.listFeeds(db as any, { includeExpired: true, limit: 0, nowMs })).count,
    ).toBe(1);
    expect(
      (await localFeedsHandlers.listFeeds(db as any, { includeExpired: true, limit: -5, nowMs })).count,
    ).toBe(1);
    expect(
      (await localFeedsHandlers.listFeeds(db as any, { includeExpired: true, limit: 9999, nowMs })).count,
    ).toBe(3);
    expect(
      (await localFeedsHandlers.listFeeds(db as any, { includeExpired: true, limit: Number.NaN, nowMs })).count,
    ).toBe(3);

    // listAdminFeeds requires valid admin token
    process.env.ADMIN_TOKEN = 'test-admin-secret';
    await expect(
      (listAdminFeeds as any)._handler({ db }, { token: 'wrong' }),
    ).rejects.toThrow(/Admin token rejected/i);
    const adminRes = await (listAdminFeeds as any)._handler(
      { db },
      { token: 'test-admin-secret', hubSlug: 'ballantyne' },
    );
    expect(adminRes.ok).toBe(true);
  });

  test('syncAll & syncAdminFeeds handle partial failure, unconfigured skip, and reject bad URL schemes', async () => {
    process.env.ADMIN_TOKEN = 'test-admin-secret';
    process.env.AITOWN_NWS_ALERTS_URL = 'http://127.0.0.1:9991/nws';
    process.env.AITOWN_NCDOT_FEEDS_URL = 'http://127.0.0.1:9991/ncdot';
    process.env.AITOWN_SCDOT_FEEDS_URL = '';
    process.env.AITOWN_LOCAL_RSS_URLS = 'http://127.0.0.1:9991/rss';

    const db = new FakeDb();
    globalThis.fetch = (async (url: any) => {
      const s = String(url);
      if (s.includes('/nws')) return new Response('upstream error', { status: 500 });
      if (s.includes('/ncdot')) {
        return new Response(
          JSON.stringify({
            incidents: [
              {
                id: 'nc-ok-1',
                hubSlug: 'asheville',
                title: 'I-26 Clear',
                description: 'All lanes open.',
                severity: 'minor',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (s.includes('/rss')) {
        return new Response('<rss><channel><item><title>Unclosed', { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as any;

    const fakeCtx = {
      runMutation: async (_ref: any, args: any) =>
        localFeedsHandlers.upsertFeedBatch(db as any, args),
    };

    const res = await (syncAll as any)._handler(fakeCtx, {});
    expect(res.ok).toBe(true);
    expect(res.syncedCount).toBe(1);
    expect(res.sourceStatuses.nws.ok).toBe(false);
    expect(res.sourceStatuses.ncdot).toEqual({ ok: true, count: 1, items: 1 });
    expect(res.sourceStatuses.scdot).toEqual({ ok: true, skipped: true, reason: 'no_upstream_url' });
    expect(res.sourceStatuses.rss.ok).toBe(false);
    expect(res.errors.length).toBe(2);

    // Admin action rejects disallowed scheme cleanly in sourceStatuses without crashing
    const schemeRes = await (syncAdminFeeds as any)._handler(fakeCtx, {
      token: 'test-admin-secret',
      sources: ['ncdot'],
      upstreamUrls: { ncdot: 'javascript:alert(1)' },
    });
    expect(schemeRes.ok).toBe(true);
    expect(schemeRes.sourceStatuses.ncdot.ok).toBe(false);
    expect(schemeRes.errors[0]).toContain('ncdot');
  });

  test('queries.networkFeed, life.pulseContext/pulseResidents (/boost args + localNews), and chat context/run inject active local feeds', async () => {
    const db = new FakeDb();
    const nowMs = Date.now();
    await db.insert('hubs', {
      slug: 'asheville',
      order: 0,
      name: 'Asheville',
      city: 'Asheville',
      state: 'NC',
      home: { lat: 35.59, lng: -82.55, name: 'South Slope' },
      places: [{ id: 'p1', name: 'The Rhu', kind: 'cafe', address: '10 Biltmore Ave', lat: 35.59, lng: -82.55 }],
    });
    for (const idx of [0, 1]) {
      await db.insert('townsfolk', {
        hubSlug: 'asheville',
        hubName: 'Asheville',
        idx,
        channelNumber: idx + 1,
        name: idx === 0 ? 'Lola Payne' : 'Ada Bailey',
        age: 30,
        role: 'Barista',
        workplace: 'The Rhu',
        bio: 'Lives in Asheville.',
        traits: ['warm'],
        day: [],
        weekendDay: [],
        homeName: 'South Slope',
      });
    }
    await db.insert('localFeedItems', {
      externalId: 'avl-feed-1',
      source: 'ncdot',
      hubSlug: 'asheville',
      title: 'I-26 Fog Advisory near Asheville',
      summary: 'Low visibility.',
      severity: 'moderate',
      url: 'https://ncdot.gov/1',
      publishedAt: nowMs - 1000,
      expiresAt: nowMs + 3_600_000,
      fetchedAt: nowMs,
    });
    await db.insert('localFeedItems', {
      externalId: 'avl-feed-expired',
      source: 'nws',
      hubSlug: 'asheville',
      title: 'Expired Alert',
      summary: 'Expired.',
      severity: 'severe',
      url: 'https://weather.gov/old',
      publishedAt: nowMs - 50_000,
      expiresAt: nowMs - 10_000,
      fetchedAt: nowMs - 50_000,
    });

    // 1. queries.networkFeed surfaces localFeeds (active only)
    const nf = await (networkFeed as any)._handler({ db }, {});
    expect(Array.isArray(nf.localFeeds)).toBe(true);
    expect(nf.localFeeds).toHaveLength(1);
    expect(nf.localFeeds[0].externalId).toBe('avl-feed-1');

    // 2. life.pulseContext & pulseResidents accept verify.ts args (atMinute, dryRun, collect, forceWatched) and inject localNews
    const pCtx = await (pulseContext as any)._handler(
      { db },
      {
        targets: [{ hubSlug: 'asheville', idx: 0 }],
        atMinute: 1000,
        dryRun: true,
        collect: true,
        forceWatched: true,
      },
    );
    expect(pCtx.simMin).toBe(1000);
    expect(pCtx.items[0].localNews).toContain('I-26 Fog Advisory near Asheville');

    process.env.FAST_LLM_API_URL = 'http://127.0.0.1:18888/v1';
    let pulseUserPrompt = '';
    let applyCalled = false;
    globalThis.fetch = (async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      pulseUserPrompt = body.messages[1].content;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify([
                  {
                    id: 'asheville:0',
                    thought: 'I should give myself extra time with the fog on I-26.',
                    activity: 'wiping the espresso bar',
                    mood: 'Alert',
                    feedKind: 'none',
                    feedText: '',
                  },
                ]),
              },
            },
          ],
        }),
        { status: 200 },
      );
    }) as any;

    const pRes = await (pulseResidents as any)._handler(
      {
        runQuery: async (_ref: any, args: any) => (pulseContext as any)._handler({ db }, args),
        runMutation: async (ref: any) => {
          if (String(ref).includes('applyPulseBatch')) applyCalled = true;
        },
      },
      {
        targets: [{ hubSlug: 'asheville', idx: 0 }],
        atMinute: 1000,
        dryRun: true,
        collect: true,
        forceWatched: true,
      },
    );
    expect(pRes.ok).toBe(true);
    expect(pRes.count).toBe(1);
    expect(pRes.ticks).toHaveLength(1);
    expect(pRes.tally.chooseCalls).toBe(1);
    expect(applyCalled).toBe(false);
    expect(pulseUserPrompt).toContain('localNews=');
    expect(pulseUserPrompt).toContain('I-26 Fog Advisory near Asheville');

    // 3. chat.context & chat.run inject Local Carolinas bulletin
    const chatId = await db.insert('geoChats', {
      hubSlug: 'asheville',
      hubName: 'Asheville',
      placeId: 'p1',
      placeName: 'The Rhu',
      kind: 'pair',
      names: ['Lola Payne', 'Ada Bailey'],
      agentKeys: ['asheville:0', 'asheville:1'],
      transcript: [],
      status: 'pending',
      simMinute: 1000,
      createdAt: nowMs,
    });
    const cCtx = await (chatContext as any)._handler({ db }, { chatId });
    expect(cCtx.localFeedHeadlines[0]).toContain('I-26 Fog Advisory near Asheville');

    process.env.LLM_API_URL = 'http://127.0.0.1:18888/v1';
    let chatSystemPrompt = '';
    globalThis.fetch = (async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      chatSystemPrompt = body.messages[0].content;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: 'Lola Payne: Saw that fog advisory on I-26.\nAda Bailey: Glad we walked over early.',
              },
            },
          ],
        }),
        { status: 200 },
      );
    }) as any;

    await (chatRun as any)._handler(
      {
        runQuery: async (_ref: any, args: any) => (chatContext as any)._handler({ db }, args),
        runMutation: async () => {},
      },
      { chatId },
    );
    expect(chatSystemPrompt).toContain('Local Carolinas bulletin:');
    expect(chatSystemPrompt).toContain('I-26 Fog Advisory near Asheville');
  });
});
