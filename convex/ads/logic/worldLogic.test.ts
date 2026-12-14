import { describe, expect, test } from 'bun:test';
import type { AdCandidate, SlotContext } from './auction';
import {
  SPONSOR_LABEL,
  STICKY_MINUTES,
  billboardSlotId,
  productSeedFor,
  productSeedLine,
  slotBucket,
  stickySponsorFor,
  tickerSlotId,
  type StickyPlacement,
} from './worldLogic';

const NOW = Date.UTC(2026, 11, 14, 15, 0, 0);
const HOUR = 60 * 60 * 1000;

function candidate(over: Partial<AdCandidate> = {}): AdCandidate {
  return {
    campaignId: 'camp-a',
    creativeId: 'creative-a',
    advertiserId: 'adv-a',
    objective: 'cpm',
    bidMicros: 2_000_000,
    dailyBudgetMicros: 1_000_000,
    totalBudgetMicros: 10_000_000,
    spentMicros: 0,
    spentTodayMicros: 0,
    balanceMicros: 5_000_000,
    status: 'active',
    startAtMs: NOW - HOUR,
    endAtMs: NOW + 24 * HOUR,
    hubSlugs: [],
    placementKinds: [],
    ...over,
  };
}

function slot(over: Partial<SlotContext> = {}): SlotContext {
  return {
    placementKind: 'venue_sign',
    hubSlug: 'asheville',
    venueKind: 'cafe',
    nowMs: NOW,
    viewerKey: 'venue:dripolator',
    lastSeenMsByCreative: {},
    ...over,
  };
}

describe('world — slot ids', () => {
  test('a billboard slot is keyed by hub and place, so one venue has one sign', () => {
    expect(billboardSlotId('asheville', 'node-1234')).toBe('billboard:asheville:node-1234');
    expect(billboardSlotId('asheville', 'node-1234')).toBe(billboardSlotId('asheville', 'node-1234'));
    expect(billboardSlotId('asheville', 'node-1234')).not.toBe(billboardSlotId('boone', 'node-1234'));
  });

  test('a ticker slot rotates on a fixed bucket so it is stable within the bucket', () => {
    expect(slotBucket(NOW, 15)).toBe(slotBucket(NOW + 60 * 1000, 15));
    expect(slotBucket(NOW, 15)).not.toBe(slotBucket(NOW + 16 * 60 * 1000, 15));
    expect(tickerSlotId('asheville', NOW, 15)).toBe(`ticker:asheville:${slotBucket(NOW, 15)}`);
  });

  test('sponsorship is disclosed', () => {
    expect(SPONSOR_LABEL).toBe('SPONSORED');
  });
});

describe('world — sticky venue sponsor', () => {
  test('a venue keeps its sponsor for the sticky window', () => {
    expect(STICKY_MINUTES).toBe(360);
    const assignments: StickyPlacement[] = [
      {
        slotId: billboardSlotId('asheville', 'node-1234'),
        campaignId: 'camp-kept',
        creativeId: 'creative-kept',
        assignedAtMs: NOW - HOUR,
        expiresAtMs: NOW + 5 * HOUR,
      },
    ];
    const result = stickySponsorFor({
      assignments,
      // A richer campaign arrives, but the venue already has a live contract.
      candidates: [
        candidate({ campaignId: 'camp-kept', creativeId: 'creative-kept', bidMicros: 2_000_000 }),
        candidate({ campaignId: 'camp-greedy', creativeId: 'creative-greedy', bidMicros: 9_000_000 }),
      ],
      slot: slot(),
      slotId: billboardSlotId('asheville', 'node-1234'),
    });
    if (!result.ok) throw new Error('expected a sponsor');
    expect(result.reused).toBe(true);
    expect(result.assignment.campaignId).toBe('camp-kept');
  });

  test('an expired assignment goes back to auction', () => {
    const assignments: StickyPlacement[] = [
      {
        slotId: billboardSlotId('asheville', 'node-1234'),
        campaignId: 'camp-old',
        creativeId: 'creative-old',
        assignedAtMs: NOW - 8 * HOUR,
        expiresAtMs: NOW - 2 * HOUR,
      },
    ];
    const result = stickySponsorFor({
      assignments,
      candidates: [candidate({ campaignId: 'camp-new', creativeId: 'creative-new' })],
      slot: slot(),
      slotId: billboardSlotId('asheville', 'node-1234'),
    });
    if (!result.ok) throw new Error('expected a sponsor');
    expect(result.reused).toBe(false);
    expect(result.assignment.campaignId).toBe('camp-new');
    expect(result.assignment.expiresAtMs).toBe(NOW + STICKY_MINUTES * 60 * 1000);
  });

  test('a kept sponsor whose campaign was paused loses the sign', () => {
    const assignments: StickyPlacement[] = [
      {
        slotId: billboardSlotId('asheville', 'node-1234'),
        campaignId: 'camp-paused',
        creativeId: 'creative-paused',
        assignedAtMs: NOW - HOUR,
        expiresAtMs: NOW + 5 * HOUR,
      },
    ];
    const result = stickySponsorFor({
      assignments,
      candidates: [candidate({ campaignId: 'camp-paused', creativeId: 'creative-paused', status: 'paused' })],
      slot: slot(),
      slotId: billboardSlotId('asheville', 'node-1234'),
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected no sponsor');
    expect(result.reason).toBe('not_active');
  });

  test('no eligible campaign leaves the venue exactly as it is today', () => {
    const result = stickySponsorFor({
      assignments: [],
      candidates: [],
      slot: slot(),
      slotId: billboardSlotId('asheville', 'node-1234'),
    });
    expect(result.ok).toBe(false);
  });
});

describe('world — resident product seed', () => {
  test('a resident gets one product seed per town day', () => {
    const first = productSeedFor({
      candidates: [candidate()],
      slot: slot({ placementKind: 'product_seed' }),
      seedsToday: 0,
      productName: 'Plant Street Coffee',
    });
    expect(first.ok).toBe(true);
    const second = productSeedFor({
      candidates: [candidate()],
      slot: slot({ placementKind: 'product_seed' }),
      seedsToday: 1,
      productName: 'Plant Street Coffee',
    });
    expect(second).toEqual({ ok: false, reason: 'daily_seed_used', refused: [] });
  });

  test('the seed line is short, quoted and attributable to the venue', () => {
    const line = productSeedLine({
      productName: 'Plant Street Coffee',
      headline: 'Coffee that knows your name',
      placeName: 'Dripolator',
    });
    expect(line).toBe('sponsor="Plant Street Coffee — Coffee that knows your name" at "Dripolator"');
    expect(line.length).toBeLessThanOrEqual(220);
  });

  test('an over-long seed is cut, never dropped mid-word into broken markup', () => {
    const line = productSeedLine({
      productName: 'Plant Street Coffee',
      headline: 'x'.repeat(400),
      placeName: 'Dripolator',
    });
    expect(line.length).toBeLessThanOrEqual(220);
    expect(line.endsWith('"')).toBe(true);
  });

  test('a blank product name yields no seed at all', () => {
    expect(productSeedLine({ productName: '   ', headline: 'Hello', placeName: 'Dripolator' })).toBeNull();
  });
});
