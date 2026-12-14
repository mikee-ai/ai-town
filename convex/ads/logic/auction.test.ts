import { describe, expect, test } from 'bun:test';
import { FREQ_CAP_MINUTES, auctionFor, eligibilityFor, type AdCandidate, type SlotContext } from './auction';

const NOW = Date.UTC(2026, 11, 14, 15, 0, 0);
const HOUR = 60 * 60 * 1000;

function candidate(over: Partial<AdCandidate> = {}): AdCandidate {
  return {
    campaignId: 'camp-a',
    creativeId: 'creative-a',
    advertiserId: 'adv-a',
    objective: 'cpm',
    bidMicros: 2_000_000, // $2.00 CPM -> 2_000 micros per impression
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
    placementKind: 'billboard',
    hubSlug: 'asheville',
    venueKind: 'cafe',
    nowMs: NOW,
    viewerKey: 'viewer-1',
    lastSeenMsByCreative: {},
    ...over,
  };
}

describe('auction — eligibility', () => {
  test('an active, in-window, in-budget campaign is eligible', () => {
    expect(eligibilityFor(candidate(), slot())).toEqual({
      ok: true,
      ecpmMicros: 2_000_000,
      costMicros: 2_000,
    });
  });

  test('a paused campaign is refused by reason', () => {
    expect(eligibilityFor(candidate({ status: 'paused' }), slot())).toEqual({
      ok: false,
      reason: 'not_active',
    });
  });

  test('a campaign outside its date window is refused', () => {
    expect(eligibilityFor(candidate({ startAtMs: NOW + HOUR }), slot())).toEqual({
      ok: false,
      reason: 'not_scheduled',
    });
    expect(eligibilityFor(candidate({ endAtMs: NOW - 1 }), slot())).toEqual({
      ok: false,
      reason: 'not_scheduled',
    });
  });

  test('a hub-targeted campaign is refused outside its hubs', () => {
    expect(eligibilityFor(candidate({ hubSlugs: ['boone'] }), slot())).toEqual({
      ok: false,
      reason: 'targeting_mismatch',
    });
    expect(eligibilityFor(candidate({ hubSlugs: ['boone', 'asheville'] }), slot()).ok).toBe(true);
  });

  test('a placement-targeted campaign is refused on a slot it did not buy', () => {
    expect(eligibilityFor(candidate({ placementKinds: ['ticker'] }), slot())).toEqual({
      ok: false,
      reason: 'targeting_mismatch',
    });
  });

  test('an empty targeting list means the whole network', () => {
    expect(eligibilityFor(candidate({ hubSlugs: [], placementKinds: [] }), slot({ hubSlug: 'boone' })).ok).toBe(true);
  });

  test('a campaign over its daily budget is refused', () => {
    expect(
      eligibilityFor(candidate({ spentTodayMicros: 1_000_000 }), slot()),
    ).toEqual({ ok: false, reason: 'daily_budget_exhausted' });
  });

  test('a campaign that cannot afford one more impression from its total is refused', () => {
    expect(
      eligibilityFor(candidate({ totalBudgetMicros: 2_000, spentMicros: 1_000 }), slot()),
    ).toEqual({ ok: false, reason: 'total_budget_exhausted' });
  });

  test('an advertiser without the balance is refused', () => {
    expect(eligibilityFor(candidate({ balanceMicros: 1_999 }), slot())).toEqual({
      ok: false,
      reason: 'balance_exhausted',
    });
  });

  test('a viewer who saw this creative inside the cap window is refused', () => {
    expect(FREQ_CAP_MINUTES).toBe(60);
    expect(
      eligibilityFor(candidate(), slot({ lastSeenMsByCreative: { 'creative-a': NOW - 30 * 60 * 1000 } })),
    ).toEqual({ ok: false, reason: 'frequency_cap' });
  });

  test('the same creative is allowed again after the cap window', () => {
    expect(
      eligibilityFor(candidate(), slot({ lastSeenMsByCreative: { 'creative-a': NOW - 61 * 60 * 1000 } })).ok,
    ).toBe(true);
  });
});

describe('auction — ranking', () => {
  test('the highest eCPM wins', () => {
    const cheap = candidate({ campaignId: 'camp-cheap', creativeId: 'creative-cheap', bidMicros: 1_000_000 });
    const rich = candidate({ campaignId: 'camp-rich', creativeId: 'creative-rich', bidMicros: 5_000_000 });
    const result = auctionFor([cheap, rich], slot());
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected a winner');
    expect(result.winner.campaignId).toBe('camp-rich');
    expect(result.winner.ecpmMicros).toBe(5_000_000);
    expect(result.winner.costMicros).toBe(5_000);
  });

  test('a tie is broken by campaign id so the winner never depends on row order', () => {
    const first = candidate({ campaignId: 'camp-a', creativeId: 'creative-a' });
    const second = candidate({ campaignId: 'camp-b', creativeId: 'creative-b' });
    expect(auctionFor([second, first], slot()).ok).toBe(true);
    const forward = auctionFor([first, second], slot());
    const backward = auctionFor([second, first], slot());
    if (!forward.ok || !backward.ok) throw new Error('expected a winner');
    expect(forward.winner.campaignId).toBe(backward.winner.campaignId);
    expect(forward.winner.campaignId).toBe('camp-a');
  });

  test('a cheaper slot bills less for the same bid', () => {
    const ticker = auctionFor([candidate()], slot({ placementKind: 'ticker' }));
    const billboard = auctionFor([candidate()], slot({ placementKind: 'billboard' }));
    if (!ticker.ok || !billboard.ok) throw new Error('expected a winner');
    // $2 CPM is ranked at half price on a 0.5x ticker slot and billed on that value.
    expect(ticker.winner.ecpmMicros).toBe(1_000_000);
    expect(ticker.winner.costMicros).toBe(1_000);
    expect(billboard.winner.ecpmMicros).toBe(2_000_000);
    expect(billboard.winner.costMicros).toBe(2_000);
  });

  test('every refused candidate is reported with its reason', () => {
    const result = auctionFor(
      [candidate({ campaignId: 'camp-paused', status: 'paused' }), candidate({ campaignId: 'camp-live' })],
      slot(),
    );
    if (!result.ok) throw new Error('expected a winner');
    expect(result.winner.campaignId).toBe('camp-live');
    expect(result.refused).toEqual([{ campaignId: 'camp-paused', reason: 'not_active' }]);
  });

  test('an empty slate reports no_campaigns', () => {
    expect(auctionFor([], slot())).toEqual({ ok: false, reason: 'no_campaigns', refused: [] });
  });

  test('every eligible bid under the reserve loses to the reserve, not to each other', () => {
    const tiny = candidate({ campaignId: 'camp-tiny', bidMicros: 10_000 }); // $0.01 CPM
    const result = auctionFor([tiny], slot());
    expect(result).toEqual({
      ok: false,
      reason: 'below_reserve',
      refused: [{ campaignId: 'camp-tiny', reason: 'below_reserve' }],
    });
  });
});
