import { describe, expect, test } from 'bun:test';
import {
  deriveVoiceProfile,
  lintAuthenticCopy,
  runPrePostSelfCheck,
  shouldPostForVisit,
  type LoggedVisit,
  type LocationContext,
} from './groundedPresenceLogic';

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
});
