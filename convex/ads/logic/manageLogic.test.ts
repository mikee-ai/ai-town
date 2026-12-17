import { describe, expect, test } from 'bun:test';
import type { PlacementKind } from './pricing';
import {
  MIN_TOPUP_MICROS,
  STARTER_CREDIT_MICROS,
  hashApiKey,
  mintApiKey,
  sanitizeText,
  validateCampaign,
  validateCreative,
  validateSignup,
} from './manageLogic';

describe('manage — advertiser signup', () => {
  test('every advertiser starts with $5.00 of credit', () => {
    expect(STARTER_CREDIT_MICROS).toBe(5_000_000);
    expect(MIN_TOPUP_MICROS).toBe(5_000_000);
  });

  test('a name and a plain email are accepted', () => {
    expect(validateSignup({ name: 'Plant Street Coffee', email: 'owner@plantstreet.coffee' })).toEqual({
      ok: true,
      name: 'Plant Street Coffee',
      email: 'owner@plantstreet.coffee',
    });
  });

  test('the name is trimmed and collapsed, and control characters are removed', () => {
    expect(sanitizeText('  Plant\t Street\n Coffee  ')).toBe('Plant Street Coffee');
    expect(sanitizeText('Cafe\u0000Aurora')).toBe('CafeAurora');
  });

  test('a missing name or a malformed email is refused by code', () => {
    expect(validateSignup({ name: '   ', email: 'a@b.co' })).toEqual({ ok: false, error: 'invalid_name' });
    expect(validateSignup({ name: 'Ads', email: 'not-an-email' })).toEqual({ ok: false, error: 'invalid_email' });
    expect(validateSignup({ name: 'Ads', email: 'a@b' })).toEqual({ ok: false, error: 'invalid_email' });
  });

  test('an over-long name is refused rather than truncated silently', () => {
    expect(validateSignup({ name: 'x'.repeat(81), email: 'a@b.co' })).toEqual({
      ok: false,
      error: 'invalid_name',
    });
  });
});

describe('manage — API keys', () => {
  test('a minted key is returned once with its hash and a display prefix', async () => {
    const key = await mintApiKey();
    expect(key.token.startsWith('aitown_ads_')).toBe(true);
    expect(key.token.length).toBe('aitown_ads_'.length + 32);
    expect(key.prefix).toBe(key.token.slice(0, 'aitown_ads_'.length + 4));
    expect(key.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashApiKey(key.token)).toBe(key.hash);
  });

  test('two keys never collide', async () => {
    const a = await mintApiKey();
    const b = await mintApiKey();
    expect(a.token).not.toBe(b.token);
  });

  test('a key hashes to the same value twice, so lookup is stable', async () => {
    expect(await hashApiKey('aitown_ads_deadbeef')).toBe(await hashApiKey('aitown_ads_deadbeef'));
    expect(await hashApiKey('aitown_ads_deadbeef')).not.toBe(await hashApiKey('aitown_ads_deadbeee'));
  });
});

describe('manage — campaign validation', () => {
  const base = {
    name: 'Plant Street Coffee — March',
    objective: 'cpm' as const,
    bidMicros: 2_000_000,
    dailyBudgetMicros: 200_000,
    totalBudgetMicros: 2_000_000,
    startAtMs: Date.UTC(2026, 11, 14),
    endAtMs: Date.UTC(2026, 11, 21),
    hubSlugs: ['asheville'],
    placementKinds: ['billboard', 'ticker'] as PlacementKind[],
  };

  test('a well-formed campaign is accepted', () => {
    const result = validateCampaign({ ...base });
    expect(result.ok).toBe(true);
  });

  test('a bid under the reserve is refused', () => {
    expect(validateCampaign({ ...base, bidMicros: 1 }).ok).toBe(false);
  });

  test('a daily budget above the total budget is refused', () => {
    expect(validateCampaign({ ...base, dailyBudgetMicros: 3_000_000 })).toEqual({
      ok: false,
      error: 'daily_over_total',
    });
  });

  test('an end date at or before the start is refused', () => {
    expect(validateCampaign({ ...base, endAtMs: base.startAtMs })).toEqual({
      ok: false,
      error: 'invalid_window',
    });
  });

  test('an unknown hub or placement kind is refused by name', () => {
    expect(validateCampaign({ ...base, hubSlugs: ['atlantis'] })).toEqual({
      ok: false,
      error: 'unknown_hub',
    });
    expect(validateCampaign({ ...base, placementKinds: ['blimp'] as never })).toEqual({
      ok: false,
      error: 'unknown_placement',
    });
  });

  test('an unknown objective is refused', () => {
    expect(validateCampaign({ ...base, objective: 'cpv' as never })).toEqual({
      ok: false,
      error: 'invalid_objective',
    });
  });
});

describe('manage — creative validation', () => {
  const base = {
    headline: 'Coffee that knows your name',
    body: 'Small-batch roast on Plant Street. Open at 6.',
    ctaLabel: 'Visit',
    ctaUrl: 'https://plantstreet.coffee',
    accentColor: '#d8ff3e',
  };

  test('a well-formed creative is accepted', () => {
    expect(validateCreative({ ...base }).ok).toBe(true);
  });

  test('an over-long headline or body is refused', () => {
    expect(validateCreative({ ...base, headline: 'x'.repeat(61) })).toEqual({
      ok: false,
      error: 'invalid_headline',
    });
    expect(validateCreative({ ...base, body: 'x'.repeat(141) })).toEqual({
      ok: false,
      error: 'invalid_body',
    });
  });

  test('a non-https URL is refused', () => {
    expect(validateCreative({ ...base, ctaUrl: 'http://plantstreet.coffee' })).toEqual({
      ok: false,
      error: 'unsafe_url',
    });
    expect(validateCreative({ ...base, ctaUrl: 'javascript:alert(1)' })).toEqual({
      ok: false,
      error: 'unsafe_url',
    });
  });

  test('an accent colour must be a six digit hex', () => {
    expect(validateCreative({ ...base, accentColor: 'lime' })).toEqual({
      ok: false,
      error: 'invalid_accent',
    });
  });

  test('markup is stripped so a creative cannot inject HTML into the ticker', () => {
    const result = validateCreative({ ...base, headline: '<b>Coffee</b> near <i>you</i>' });
    if (!result.ok) throw new Error('expected a creative');
    expect(result.creative.headline).toBe('Coffee near you');
  });
});
