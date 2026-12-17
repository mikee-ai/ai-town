import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { groundedPresenceHandlers } from './groundedPresence';
import {
  deriveVoiceProfile,
  extractEligibleVisitsFromLocationHistory,
  lintAuthenticCopy,
  resolveHubSubreddits,
  runPrePostSelfCheck,
  shouldPostForVisit,
  type LoggedVisit,
  type LocationContext,
} from './groundedPresenceLogic';
import { townMinuteToEasternTime } from './locationHistoryLogic';
import { easternMinute } from './sim';

const BASE_VISIT: LoggedVisit = {
  visitId: 'visit-ballantyne-cafe-001',
  placeKey: 'osm:node:123456',
  placeName: 'Corner Roast Coffee',
  category: 'cafe',
  startedAt: 1_700_000_000_000,
  endedAt: 1_700_000_000_000 + 25 * 60_000, // 25 min dwell
  lat: 35.052,
  lng: -80.848,
  activityDetail: 'ordered cortado at 9am, long line by the pastry case',
};

const HOME_LOC: LocationContext = {
  ipClass: 'residential_home',
  originMode: 'home',
  gpsLat: 35.052,
  gpsLng: -80.848,
  homeLat: 35.052,
  homeLng: -80.848,
};

describe('Grounded Local Presence (# A)', () => {
  test('approves a grounded, authentic draft posted hours after a real visit from home IP', () => {
    const voice = deriveVoiceProfile(110, 'ballantyne');
    const res = runPrePostSelfCheck({
      channelNumber: 110,
      platform: 'local_feed',
      visit: BASE_VISIT,
      draftText: 'stopped by corner roast around 9am for a cortado, line was out past the pastry case but moved quick',
      scheduledPostAt: BASE_VISIT.endedAt + 5 * 3_600_000,
      localHour: voice.activeHourStart + 1,
      location: HOME_LOC,
      voice,
      bypassSamplingForTest: true,
    });
    expect(res.pass).toBe(true);
    expect(res.decision).toBe('approve_draft');
  });

  test('skips when there is no logged visit or dwell time is too short', () => {
    const voice = deriveVoiceProfile(110, 'ballantyne');
    const noVisit = runPrePostSelfCheck({
      channelNumber: 110,
      platform: 'review_draft',
      visit: null,
      draftText: 'pretty good coffee shop near ballantyne',
      scheduledPostAt: BASE_VISIT.endedAt + 5 * 3_600_000,
      localHour: voice.activeHourStart + 1,
      location: HOME_LOC,
      voice,
      bypassSamplingForTest: true,
    });
    expect(noVisit.pass).toBe(false);
    expect(noVisit.decision).toBe('skip');

    const shortVisit = runPrePostSelfCheck({
      channelNumber: 110,
      platform: 'review_draft',
      visit: { ...BASE_VISIT, endedAt: BASE_VISIT.startedAt + 4 * 60_000 },
      draftText: 'pretty good coffee shop near ballantyne',
      scheduledPostAt: BASE_VISIT.endedAt + 5 * 3_600_000,
      localHour: voice.activeHourStart + 1,
      location: HOME_LOC,
      voice,
      bypassSamplingForTest: true,
    });
    expect(shortVisit.pass).toBe(false);
    expect(shortVisit.decision).toBe('skip');
  });

  test('rejects marketing slop, aitown.tv links, and cross-character phrasing overlap', () => {
    const slop = lintAuthenticCopy('This place is a hidden gem!! Must-visit in Charlotte, check aitown.tv');
    expect(slop.ok).toBe(false);
    expect(slop.reasons.length).toBeGreaterThanOrEqual(3);

    const overlap = lintAuthenticCopy(
      'stopped by corner roast around nine for a cortado and the line moved quick',
      ['stopped by corner roast around nine for a cortado and the line moved really quick'],
    );
    expect(overlap.ok).toBe(false);
  });

  test('blocks datacenter IPs and enforces 14-day cross-character business cooldown', () => {
    const voice = deriveVoiceProfile(110, 'ballantyne');
    const dcRes = runPrePostSelfCheck({
      channelNumber: 110,
      platform: 'reddit_comment',
      visit: BASE_VISIT,
      draftText: 'grabbed a cortado there this morning before the rain started',
      scheduledPostAt: BASE_VISIT.endedAt + 4 * 3_600_000,
      localHour: voice.activeHourStart + 1,
      location: { ...HOME_LOC, ipClass: 'datacenter' },
      voice,
      bypassSamplingForTest: true,
    });
    expect(dcRes.pass).toBe(false);
    expect(dcRes.checks.timestampAndLocationMatch).toBe(false);

    const cooldownRes = runPrePostSelfCheck({
      channelNumber: 110,
      platform: 'review_draft',
      visit: BASE_VISIT,
      draftText: 'grabbed a cortado there this morning before the rain started',
      scheduledPostAt: BASE_VISIT.endedAt + 4 * 3_600_000,
      localHour: voice.activeHourStart + 1,
      lastFleetBusinessTouchAt: BASE_VISIT.endedAt - 3 * 24 * 3_600_000, // 3 days ago
      location: HOME_LOC,
      voice,
      bypassSamplingForTest: true,
    });
    expect(cooldownRes.pass).toBe(false);
    expect(cooldownRes.decision).toBe('skip');
  });

  test('natural ~1-in-9 sampling gate skips most visits', () => {
    let passed = 0;
    for (let i = 0; i < 90; i++) {
      if (shouldPostForVisit(110, `visit-${i}`)) passed++;
    }
    expect(passed).toBeGreaterThan(2);
    expect(passed).toBeLessThan(20);
  });

  test('maps all 15 Carolinas hubs to state-accurate subreddits without bogus r/ballantyne or dual NC+SC tags', () => {
    const ncHubs = ['asheville', 'ballantyne', 'dilworth', 'lake-norman', 'monroe', 'weddington'];
    const scHubs = [
      'beaufort',
      'bluffton',
      'charleston',
      'columbia',
      'fort-mill',
      'greenville',
      'mount-pleasant',
      'spartanburg',
      'summerville',
    ];
    for (const h of ncHubs) {
      const subs = resolveHubSubreddits(h);
      expect(subs).toContain('r/NorthCarolina');
      expect(subs).not.toContain('r/SouthCarolina');
      expect(subs).not.toContain('r/ballantyne');
    }
    for (const h of scHubs) {
      const subs = resolveHubSubreddits(h);
      expect(subs).toContain('r/SouthCarolina');
      expect(subs).not.toContain('r/NorthCarolina');
    }
    expect(resolveHubSubreddits('ballantyne')).toEqual(['r/Charlotte', 'r/NorthCarolina']);
    expect(resolveHubSubreddits('columbia')).toEqual(['r/ColumbiYEAH', 'r/SouthCarolina']);
    expect(resolveHubSubreddits('fort-mill')).toEqual(['r/fortmill', 'r/Charlotte', 'r/SouthCarolina']);
  });

  test('validates review rating 1..5, voice casing/lengthStyle, same-char dedupe, and grounding tokens', () => {
    const voice = {
      ...deriveVoiceProfile(110, 'ballantyne'),
      casing: 'lowercase' as const,
      lengthStyle: 'short' as const,
    };

    const badRating = runPrePostSelfCheck({
      channelNumber: 110,
      platform: 'review_draft',
      visit: BASE_VISIT,
      draftText: 'stopped by corner roast coffee for a cortado',
      rating: 6,
      scheduledPostAt: BASE_VISIT.endedAt + 4 * 3_600_000,
      localHour: voice.activeHourStart + 1,
      location: HOME_LOC,
      voice,
      bypassSamplingForTest: true,
    });
    expect(badRating.pass).toBe(false);
    expect(badRating.checks.authenticLocalVoice).toBe(false);

    const badCasing = runPrePostSelfCheck({
      channelNumber: 110,
      platform: 'local_feed',
      visit: BASE_VISIT,
      draftText: 'BEST CORTADO AT CORNER ROAST COFFEE TODAY',
      scheduledPostAt: BASE_VISIT.endedAt + 4 * 3_600_000,
      localHour: voice.activeHourStart + 1,
      location: HOME_LOC,
      voice,
      bypassSamplingForTest: true,
    });
    expect(badCasing.pass).toBe(false);
    expect(badCasing.checks.authenticLocalVoice).toBe(false);

    const tooLong = runPrePostSelfCheck({
      channelNumber: 110,
      platform: 'local_feed',
      visit: BASE_VISIT,
      draftText: 'stopped by corner roast coffee '.repeat(12),
      scheduledPostAt: BASE_VISIT.endedAt + 4 * 3_600_000,
      localHour: voice.activeHourStart + 1,
      location: HOME_LOC,
      voice,
      bypassSamplingForTest: true,
    });
    expect(tooLong.pass).toBe(false);
    expect(tooLong.reasons.some((r) => r.includes('short limit'))).toBe(true);

    const sameCharVenue = runPrePostSelfCheck({
      channelNumber: 110,
      platform: 'local_feed',
      visit: BASE_VISIT,
      draftText: 'stopped by corner roast coffee for a cortado',
      scheduledPostAt: BASE_VISIT.endedAt + 4 * 3_600_000,
      localHour: voice.activeHourStart + 1,
      lastCharacterBusinessTouchAt: BASE_VISIT.endedAt - 2 * 86_400_000,
      location: HOME_LOC,
      voice,
      bypassSamplingForTest: true,
    });
    expect(sameCharVenue.pass).toBe(false);
    expect(sameCharVenue.decision).toBe('skip');
    expect(sameCharVenue.checks.noSpamAnomalies).toBe(false);

    const dupVisit = runPrePostSelfCheck({
      channelNumber: 110,
      platform: 'local_feed',
      visit: BASE_VISIT,
      draftText: 'stopped by corner roast coffee for a cortado',
      scheduledPostAt: BASE_VISIT.endedAt + 4 * 3_600_000,
      localHour: voice.activeHourStart + 1,
      duplicateVisitId: true,
      location: HOME_LOC,
      voice,
      bypassSamplingForTest: true,
    });
    expect(dupVisit.pass).toBe(false);
    expect(dupVisit.decision).toBe('skip');

    // Grounding tokens enforced when requireGroundingTokens=true, skipped when false (T2-R1.3-06 inline compat)
    const ungroundedRequired = runPrePostSelfCheck({
      channelNumber: 110,
      platform: 'local_feed',
      visit: { ...BASE_VISIT, placeName: 'Not Just Coffee', activityDetail: 'Worked on portfolio sketches for half an hour' },
      draftText: 'quiet espresso stop near providence before errands',
      scheduledPostAt: BASE_VISIT.endedAt + 4 * 3_600_000,
      localHour: voice.activeHourStart + 1,
      location: HOME_LOC,
      voice,
      requireGroundingTokens: true,
      bypassSamplingForTest: true,
    });
    expect(ungroundedRequired.pass).toBe(false);

    const inlineAllowed = runPrePostSelfCheck({
      channelNumber: 110,
      platform: 'local_feed',
      visit: { ...BASE_VISIT, placeName: 'Not Just Coffee', activityDetail: 'Worked on portfolio sketches for half an hour' },
      draftText: 'quiet espresso stop near providence before errands',
      scheduledPostAt: BASE_VISIT.endedAt + 4 * 3_600_000,
      localHour: voice.activeHourStart + 1,
      location: HOME_LOC,
      voice,
      bypassSamplingForTest: true,
    });
    expect(inlineAllowed.pass).toBe(true);
  });

  test('extractEligibleVisitsFromLocationHistory builds deterministic LoggedVisits and grounded drafts', () => {
    const dayNumber = 25;
    const tArrive = townMinuteToEasternTime(dayNumber, 9 * 60).epochMs;
    const tDepart = townMinuteToEasternTime(dayNumber, 9 * 60 + 40).epochMs;
    const nowMs = tDepart + 3 * 3_600_000;

    const hub = {
      slug: 'ballantyne',
      name: 'Ballantyne',
      city: 'Charlotte',
      state: 'NC',
      lat: 35.052,
      lng: -80.848,
      places: [
        {
          id: 'njc-ballantyne',
          name: 'Not Just Coffee',
          kind: 'cafe',
          address: '14835 Ballantyne Village Way, Charlotte, NC',
          lat: 35.053,
          lng: -80.849,
        },
      ],
      legs: [],
    };
    const resident = {
      idx: 1,
      channelNumber: 110,
      hubSlug: 'ballantyne',
      name: 'Elena Vance',
      homeName: 'Ballantyne Commons',
      homeLat: 35.052,
      homeLng: -80.848,
      day: [
        {
          placeId: 'njc-ballantyne',
          placeName: 'Not Just Coffee',
          kind: 'cafe',
          arrive: 9 * 60,
          depart: 9 * 60 + 40,
          leg: -1,
          activity: 'sketched elevations over an iced latte',
        },
      ],
    };

    const candidates = extractEligibleVisitsFromLocationHistory({
      resident,
      hub,
      recordedRows: [
        {
          timestampMs: tArrive - 600_000,
          lat: 35.052,
          lng: -80.848,
          placeName: 'Ballantyne Commons',
          semanticType: 'TYPE_HOME',
          activityType: 'STILL',
        },
        {
          timestampMs: tArrive + 60_000,
          lat: 35.053,
          lng: -80.849,
          placeName: 'Not Just Coffee',
          semanticType: 'TYPE_VISIT',
          activityType: 'STILL',
        },
        {
          timestampMs: tDepart - 60_000,
          lat: 35.053,
          lng: -80.849,
          placeName: 'Not Just Coffee',
          semanticType: 'TYPE_VISIT',
          activityType: 'STILL',
        },
      ],
      nowMs,
      simMin: easternMinute(nowMs),
    });

    expect(candidates).toHaveLength(1);
    const cand = candidates[0];
    expect(cand.visit.placeKey).toBe('njc-ballantyne');
    expect(cand.visit.visitId).toBe(`lh:110:njc-ballantyne:${cand.visit.startedAt}`);
    expect(cand.visit.activityDetail.toLowerCase()).toContain('not just coffee');
    expect(cand.draftText.toLowerCase()).toContain('not just coffee');
  });
});

describe('Grounded Presence Convex Handlers (F6 + /boost fixes)', () => {
  function createFakeDb() {
    const tables: Record<string, any[]> = {
      hubs: [
        {
          _id: 'hubs:1',
          slug: 'ballantyne',
          order: 1,
          name: 'Ballantyne',
          city: 'Charlotte',
          state: 'NC',
          lat: 35.052,
          lng: -80.848,
          places: [
            {
              id: 'njc-ballantyne',
              name: 'Not Just Coffee',
              kind: 'cafe',
              address: '14835 Ballantyne Village Way, Charlotte, NC',
              lat: 35.053,
              lng: -80.849,
            },
          ],
          legs: [],
        },
      ],
      townsfolk: [
        {
          _id: 'townsfolk:1',
          hubSlug: 'ballantyne',
          hubName: 'Ballantyne',
          idx: 1,
          channelNumber: 110,
          name: 'Elena Vance',
          homeName: 'Ballantyne Commons',
          homeLat: 35.052,
          homeLng: -80.848,
          day: [
            {
              placeId: 'njc-ballantyne',
              placeName: 'Not Just Coffee',
              kind: 'cafe',
              arrive: 9 * 60,
              depart: 9 * 60 + 40,
              leg: -1,
              activity: 'sketched courtyard notes with a cortado',
            },
          ],
        },
        {
          _id: 'townsfolk:2',
          hubSlug: 'ballantyne',
          hubName: 'Ballantyne',
          idx: 2,
          channelNumber: 111,
          name: 'Marcus Cole',
          homeName: 'Ballantyne Commons',
          homeLat: 35.0525,
          homeLng: -80.8485,
          day: [],
        },
      ],
      characterLocationHistory: [],
      groundedPresenceDrafts: [],
    };
    let seq = 10;

    const makeFilterHelper = () => ({
      eq: (lhs: any, rhs: any) => (doc: any) =>
        (typeof lhs === 'function' ? lhs(doc) : lhs) === rhs,
      field: (name: string) => (doc: any) => doc[name],
    });

    const db: any = {
      tables,
      query(table: string) {
        let list = [...(tables[table] ?? [])];
        let dir: 'asc' | 'desc' = 'asc';
        const qObj: any = {
          withIndex(_idx: string, fn?: (q: any) => any) {
            if (fn) {
              const preds: Array<(r: any) => boolean> = [];
              const b = {
                eq: (k: string, v: any) => { preds.push((r) => r[k] === v); return b; },
                gte: (k: string, v: any) => { preds.push((r) => r[k] >= v); return b; },
                lt: (k: string, v: any) => { preds.push((r) => r[k] < v); return b; },
              };
              fn(b);
              list = list.filter((r) => preds.every((p) => p(r)));
            }
            return qObj;
          },
          order(d: 'asc' | 'desc') {
            dir = d;
            list.sort((a, b) => {
              const av = a.createdAt ?? a.timestampMs ?? 0;
              const bv = b.createdAt ?? b.timestampMs ?? 0;
              return dir === 'desc' ? bv - av : av - bv;
            });
            return qObj;
          },
          filter(fn: (q: any) => (doc: any) => boolean) {
            const pred = fn(makeFilterHelper());
            list = list.filter(pred);
            return qObj;
          },
          take: async (n: number) => list.slice(0, n).map((d) => ({ ...d })),
          collect: async () => list.map((d) => ({ ...d })),
          first: async () => (list[0] ? { ...list[0] } : null),
          unique: async () => (list[0] ? { ...list[0] } : null),
        };
        return qObj;
      },
      async get(id: string) {
        for (const rows of Object.values(tables)) {
          const hit = rows.find((r) => r._id === id);
          if (hit) return { ...hit };
        }
        return null;
      },
      async insert(table: string, doc: any) {
        const _id = `${table}:${seq++}`;
        tables[table].push({ _id, ...doc });
        return _id;
      },
      async patch(id: string, patch: any) {
        for (const rows of Object.values(tables)) {
          const hit = rows.find((r) => r._id === id);
          if (hit) Object.assign(hit, patch);
        }
      },
    };
    return db;
  }

  test('enforces 24h cap & 14-day fleet cooldown even after 25 skipped drafts (no pre-filter .take)', async () => {
    const gpSrc = readFileSync(join(import.meta.dir, 'groundedPresence.ts'), 'utf8');
    expect(gpSrc).not.toMatch(/\.take\(\s*(?:10|20)\s*\)\s*;[\s\S]{0,200}d\.passed/);

    const db = createFakeDb();
    const nowMs = 1_764_300_000_000;
    const v110 = deriveVoiceProfile(110, 'ballantyne');
    const v111 = deriveVoiceProfile(111, 'ballantyne');

    const first = await groundedPresenceHandlers.evaluateAndQueueDraft(db, {
      channelNumber: 110,
      platform: 'local_feed',
      draftText: 'stopped by not just coffee for a cortado before errands',
      localHour: v110.activeHourStart,
      scheduledPostAt: nowMs,
      visit: {
        visitId: 'v-first',
        placeKey: 'njc-ballantyne',
        placeName: 'Not Just Coffee',
        category: 'cafe',
        startedAt: nowMs - 4 * 3_600_000,
        endedAt: nowMs - 3 * 3_600_000,
        lat: 35.053,
        lng: -80.849,
        activityDetail: 'Sketched layouts over an iced cortado',
      },
      location: { ipClass: 'residential_home', originMode: 'home', gpsLat: 35.052, gpsLng: -80.848 },
      bypassSamplingForTest: true,
      nowMs,
    });
    expect(first.passed).toBe(true);

    // Seed 25 skipped drafts afterward (more than old .take(20) / .take(10))
    for (let i = 0; i < 25; i++) {
      const sk = await groundedPresenceHandlers.evaluateAndQueueDraft(db, {
        channelNumber: 110,
        platform: 'local_feed',
        draftText: `quick coffee run number ${i} before work`,
        localHour: v110.activeHourStart,
        scheduledPostAt: nowMs + (i + 1) * 1000,
        visit: {
          visitId: `v-skip-${i}`,
          placeKey: 'njc-ballantyne',
          placeName: 'Not Just Coffee',
          category: 'cafe',
          startedAt: nowMs - 10 * 60_000,
          endedAt: nowMs - 5 * 60_000, // 5m < 15m min -> skipped
          lat: 35.053,
          lng: -80.849,
          activityDetail: 'Brief counter stop for water only',
        },
        location: { ipClass: 'residential_home', originMode: 'home', gpsLat: 35.052, gpsLng: -80.848 },
        bypassSamplingForTest: true,
        nowMs: nowMs + (i + 1) * 1000,
      });
      expect(sk.passed).toBe(false);
    }

    // 24h cap still holds for CH 110
    const sameChar = await groundedPresenceHandlers.evaluateAndQueueDraft(db, {
      channelNumber: 110,
      platform: 'local_feed',
      draftText: 'picked up sourdough loaves at the corner bakery',
      localHour: v110.activeHourStart,
      scheduledPostAt: nowMs + 4 * 3_600_000,
      visit: {
        visitId: 'v-second-biz',
        placeKey: 'corner-bakery-2',
        placeName: 'Corner Bakery',
        category: 'shop',
        startedAt: nowMs - 30 * 60_000,
        endedAt: nowMs,
        lat: 35.053,
        lng: -80.849,
        activityDetail: 'Picked up sourdough boule and rolls',
      },
      location: { ipClass: 'residential_home', originMode: 'home', gpsLat: 35.052, gpsLng: -80.848 },
      bypassSamplingForTest: true,
      nowMs: nowMs + 50_000,
    });
    expect(sameChar.passed).toBe(false);
    expect(sameChar.checks.noSpamAnomalies).toBe(false);

    // Same-character venue cooldown still holds 3 days later
    const sameCharSameBiz = await groundedPresenceHandlers.evaluateAndQueueDraft(db, {
      channelNumber: 110,
      platform: 'local_feed',
      draftText: 'went back for another espresso at not just coffee',
      localHour: v110.activeHourStart,
      scheduledPostAt: nowMs + 3 * 86_400_000,
      visit: {
        visitId: 'v-same-biz-3d',
        placeKey: 'njc-ballantyne',
        placeName: 'Not Just Coffee',
        category: 'cafe',
        startedAt: nowMs + 2 * 86_400_000,
        endedAt: nowMs + 2 * 86_400_000 + 30 * 60_000,
        lat: 35.053,
        lng: -80.849,
        activityDetail: 'Afternoon espresso at the patio table',
      },
      location: { ipClass: 'residential_home', originMode: 'home', gpsLat: 35.052, gpsLng: -80.848 },
      bypassSamplingForTest: true,
      nowMs: nowMs + 60_000,
    });
    expect(sameCharSameBiz.passed).toBe(false);
    expect(sameCharSameBiz.reasons.some((r) => r.includes('14 days'))).toBe(true);

    // 14-day fleet cooldown still holds for CH 111
    const fleetDup = await groundedPresenceHandlers.evaluateAndQueueDraft(db, {
      channelNumber: 111,
      platform: 'local_feed',
      draftText: 'grabbed a cold brew on the patio this afternoon',
      localHour: v111.activeHourStart,
      scheduledPostAt: nowMs + 3 * 86_400_000,
      visit: {
        visitId: 'v-fleet-111',
        placeKey: 'njc-ballantyne',
        placeName: 'Not Just Coffee',
        category: 'cafe',
        startedAt: nowMs + 2 * 86_400_000,
        endedAt: nowMs + 2 * 86_400_000 + 30 * 60_000,
        lat: 35.053,
        lng: -80.849,
        activityDetail: 'Afternoon cold brew outside',
      },
      location: { ipClass: 'residential_home', originMode: 'home', gpsLat: 35.0525, gpsLng: -80.8485 },
      bypassSamplingForTest: true,
      nowMs: nowMs + 70_000,
    });
    expect(fleetDup.passed).toBe(false);
    expect(fleetDup.checks.noSpamAnomalies).toBe(false);
    expect(fleetDup.reasons.some((r) => r.includes('14-day fleet business cooldown'))).toBe(true);
  });

  test('verifies visitId against characterLocationHistory when requireRecordedVisit=true or lh: prefix', async () => {
    const db = createFakeDb();
    const nowMs = 1_764_300_000_000;
    const v110 = deriveVoiceProfile(110, 'ballantyne');

    const spoofed = await groundedPresenceHandlers.evaluateAndQueueDraft(db, {
      channelNumber: 110,
      platform: 'local_feed',
      draftText: 'stopped by not just coffee for an espresso today',
      localHour: v110.activeHourStart,
      scheduledPostAt: nowMs,
      visit: {
        visitId: 'lh:110:njc-ballantyne:1764280000000',
        placeKey: 'njc-ballantyne',
        placeName: 'Not Just Coffee',
        category: 'cafe',
        startedAt: nowMs - 4 * 3_600_000,
        endedAt: nowMs - 3 * 3_600_000,
        lat: 35.053,
        lng: -80.849,
        activityDetail: 'Sketched layouts at the window counter',
      },
      location: { ipClass: 'residential_home', originMode: 'home', gpsLat: 35.052, gpsLng: -80.848 },
      bypassSamplingForTest: true,
      requireRecordedVisit: true,
      nowMs,
    });
    expect(spoofed.passed).toBe(false);
    expect(spoofed.decision).toBe('skip');
    expect(spoofed.reasons.some((r) => r.includes('characterLocationHistory'))).toBe(true);
  });

  test('extractGroundedDrafts, approveGroundedDraft, rejectGroundedDraft, and listGroundedDrafts enforce full operator lifecycle', async () => {
    const db = createFakeDb();
    const dayNumber = 25;
    const tArrive = townMinuteToEasternTime(dayNumber, 9 * 60).epochMs;
    const tDepart = townMinuteToEasternTime(dayNumber, 9 * 60 + 40).epochMs;
    const nowMs = tDepart + 3 * 3_600_000;

    await db.insert('characterLocationHistory', {
      hubSlug: 'ballantyne',
      idx: 1,
      channelNumber: 110,
      timestampMs: tArrive,
      lat: 35.053,
      lng: -80.849,
      latE7: 350530000,
      lngE7: -808490000,
      accuracyM: 5,
      placeName: 'Not Just Coffee',
      semanticType: 'TYPE_VISIT',
      activityType: 'STILL',
      source: 'google_timeline_sim',
      createdAt: tArrive,
    });
    await db.insert('characterLocationHistory', {
      hubSlug: 'ballantyne',
      idx: 1,
      channelNumber: 110,
      timestampMs: tDepart,
      lat: 35.053,
      lng: -80.849,
      latE7: 350530000,
      lngE7: -808490000,
      accuracyM: 5,
      placeName: 'Not Just Coffee',
      semanticType: 'TYPE_VISIT',
      activityType: 'STILL',
      source: 'google_timeline_sim',
      createdAt: tDepart,
    });

    const extracted = await groundedPresenceHandlers.extractGroundedDrafts(db, {
      ch: 110,
      limit: 10,
      bypassSamplingForTest: true,
      nowMs,
    });
    expect(extracted.ok).toBe(true);
    expect(extracted.extractedCount).toBe(1);
    expect(extracted.created[0].operatorStatus).toBe('pending');
    expect(extracted.created[0].passed).toBe(true);
    expect(extracted.created[0].decision).toBe('approve_draft');
    expect(extracted.created[0].sourceVisitId).toMatch(/^lh:110:njc-ballantyne:/);

    // Repeat extract is idempotent (same visitId already extracted)
    const repeat = await groundedPresenceHandlers.extractGroundedDrafts(db, {
      ch: 110,
      limit: 10,
      bypassSamplingForTest: true,
      nowMs: nowMs + 1000,
    });
    expect(repeat.extractedCount).toBe(0);

    const listed = await groundedPresenceHandlers.listGroundedDrafts(db, { channelNumber: 110 });
    expect(listed).toHaveLength(1);
    expect(listed[0].draftId).toBe(extracted.created[0].draftId);
    expect(listed[0].operatorStatus).toBe('pending');

    // 404 on unknown draftId
    await expect(
      groundedPresenceHandlers.approveGroundedDraft(db, { draftId: 'draft-missing-999' }),
    ).rejects.toThrow(/not found/i);
    await expect(
      groundedPresenceHandlers.rejectGroundedDraft(db, { draftId: 'draft-missing-999' }),
    ).rejects.toThrow(/not found/i);

    // 400 on blank editedText
    await expect(
      groundedPresenceHandlers.approveGroundedDraft(db, {
        draftId: listed[0].draftId,
        editedText: '   ',
      }),
    ).rejects.toThrow(/empty/i);

    // Approve with editedText
    const approved = await groundedPresenceHandlers.approveGroundedDraft(db, {
      draftId: listed[0].draftId,
      editedText: 'quiet morning espresso at not just coffee',
      reviewedBy: 'op1',
      nowMs: nowMs + 2000,
    });
    expect(approved.ok).toBe(true);
    expect(approved.draft.operatorStatus).toBe('approved');
    expect(approved.draft.editedText).toBe('quiet morning espresso at not just coffee');
    expect(approved.draft.reviewedBy).toBe('op1');
    expect(approved.draft.reviewedAt).toBe(nowMs + 2000);

    // 409 on approved -> rejected
    await expect(
      groundedPresenceHandlers.rejectGroundedDraft(db, { draftId: listed[0].draftId }),
    ).rejects.toThrow(/already approved/i);

    // Create a second draft and reject -> verify 409 on rejected -> approved
    const v111 = deriveVoiceProfile(111, 'ballantyne');
    const second = await groundedPresenceHandlers.evaluateAndQueueDraft(db, {
      channelNumber: 111,
      platform: 'local_feed',
      draftText: 'picked up fresh bread near ballantyne commons',
      localHour: v111.activeHourStart,
      scheduledPostAt: nowMs + 3 * 3_600_000,
      visit: {
        visitId: 'v-reject-test',
        placeKey: 'bakery-test',
        placeName: 'Ballantyne Bakery',
        category: 'shop',
        startedAt: nowMs - 30 * 60_000,
        endedAt: nowMs,
        lat: 35.053,
        lng: -80.849,
        activityDetail: 'Picked up fresh sourdough loaf',
      },
      location: { ipClass: 'residential_home', originMode: 'home', gpsLat: 35.0525, gpsLng: -80.8485 },
      bypassSamplingForTest: true,
      nowMs: nowMs + 3000,
    });
    const rejected = await groundedPresenceHandlers.rejectGroundedDraft(db, {
      draftId: second.draftId,
      reviewNote: 'too generic',
      reviewedBy: 'op2',
      nowMs: nowMs + 4000,
    });
    expect(rejected.ok).toBe(true);
    expect(rejected.draft.operatorStatus).toBe('rejected');
    expect(rejected.draft.reviewNote).toBe('too generic');
    await expect(
      groundedPresenceHandlers.approveGroundedDraft(db, { draftId: second.draftId }),
    ).rejects.toThrow(/already rejected/i);
  });
});
