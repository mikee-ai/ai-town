import { describe, expect, test } from 'bun:test';
import {
  BOUNCE_BRAKE_MIN_SAMPLE,
  MAX_COMPLAINT_RATE,
  MAX_HARD_BOUNCE_RATE,
  evaluateBounceBrake,
  normalizeStalwartRecipient,
} from './stalwartOutboxLogic';

describe('normalizeStalwartRecipient', () => {
  test('accepts a plain @aitown.tv recipient and lowercases/trims it', () => {
    const res = normalizeStalwartRecipient('  Luca.Floyd@AI.Town.TV  ');
    expect(res.valid).toBe(true);
    expect(res.email).toBe('luca.floyd@ai.town.tv');
    expect(res.localPart).toBe('luca.floyd');
    expect(res.domain).toBe('ai.town.tv');
    expect(res.reasons).toEqual([]);
  });

  test('accepts plus addressing and hyphenated domains', () => {
    expect(normalizeStalwartRecipient('ch0001+outreach@mail.aitown.tv').valid).toBe(true);
    expect(normalizeStalwartRecipient("o'brien@my-mail.co").valid).toBe(true);
    // Surrounding whitespace is normalized, not treated as an error.
    expect(normalizeStalwartRecipient(' luca@aitown.tv ').email).toBe('luca@aitown.tv');
    const newlineTrimmed = normalizeStalwartRecipient('luca@aitown.tv\n');
    expect(newlineTrimmed.email).toBe('luca@aitown.tv');
    expect(/[\s\u0000-\u001f\u007f]/.test(newlineTrimmed.email)).toBe(false);
  });

  test('rejects empty, malformed, and injection-shaped addresses', () => {
    for (const bad of [
      '',
      '   ',
      'no-at-sign',
      '@aitown.tv',
      'luca@',
      'a@@aitown.tv',
      'luca@@aitown.tv',
      'luca@aitown',
      'luca@aitown..tv',
      'luca@-aitown.tv',
      'luca smith@aitown.tv',
      'luca@aitown.tv\r\nBcc: victim@example.com',
      'a@b.com,c@d.com',
      'a@b.com; c@d.com',
      '.luca@aitown.tv',
      'luca.@aitown.tv',
      'lu..ca@aitown.tv',
      'luca@aitown.t',
    ]) {
      const res = normalizeStalwartRecipient(bad);
      expect(res.valid).toBe(false);
      expect(res.reasons.length).toBeGreaterThan(0);
    }
  });

  test('rejects over-long local parts and addresses', () => {
    expect(normalizeStalwartRecipient(`${'a'.repeat(65)}@aitown.tv`).valid).toBe(false);
    expect(
      normalizeStalwartRecipient(`${'a'.repeat(60)}@${`${'b'.repeat(60)}.`.repeat(4)}tv`).valid,
    ).toBe(false);
  });
});

describe('evaluateBounceBrake', () => {
  test('thresholds are 3% hard bounce / 0.1% complaint with a 10-send floor', () => {
    expect(MAX_HARD_BOUNCE_RATE).toBe(0.03);
    expect(MAX_COMPLAINT_RATE).toBe(0.001);
    expect(BOUNCE_BRAKE_MIN_SAMPLE).toBe(10);
  });

  test('a clean send history stays safe', () => {
    const res = evaluateBounceBrake({ sentCount: 500, hardBounceCount: 5, complaintCount: 0 });
    expect(res.tripped).toBe(false);
    expect(res.reason).toBeNull();
    expect(res.sampled).toBe(true);
    expect(res.hardBounceRate).toBeCloseTo(0.01, 6);
    expect(res.complaintRate).toBe(0);
  });

  test('empty history is safe, not sampled, and divides by zero safely', () => {
    const res = evaluateBounceBrake({ sentCount: 0, hardBounceCount: 0, complaintCount: 0 });
    expect(res.tripped).toBe(false);
    expect(res.sampled).toBe(false);
    expect(res.hardBounceRate).toBe(0);
    expect(res.complaintRate).toBe(0);
  });

  test('trips when hard bounces exceed 3%', () => {
    const res = evaluateBounceBrake({ sentCount: 100, hardBounceCount: 4, complaintCount: 0 });
    expect(res.tripped).toBe(true);
    expect(res.reason).toContain('hard bounce rate');
    expect(res.hardBounceRate).toBeCloseTo(0.04, 6);
  });

  test('exactly 3% hard bounces stays safe (strictly greater-than threshold)', () => {
    expect(
      evaluateBounceBrake({ sentCount: 100, hardBounceCount: 3, complaintCount: 0 }).tripped,
    ).toBe(false);
    expect(
      evaluateBounceBrake({ sentCount: 1000, hardBounceCount: 30, complaintCount: 0 }).tripped,
    ).toBe(false);
  });

  test('trips when complaints exceed 0.1%, even with no hard bounces', () => {
    const res = evaluateBounceBrake({ sentCount: 1000, hardBounceCount: 0, complaintCount: 2 });
    expect(res.tripped).toBe(true);
    expect(res.reason).toContain('complaint rate');
    expect(res.complaintRate).toBeCloseTo(0.002, 6);

    expect(
      evaluateBounceBrake({ sentCount: 1000, hardBounceCount: 0, complaintCount: 1 }).tripped,
    ).toBe(false);
  });

  test('reports both causes when both thresholds are breached', () => {
    const res = evaluateBounceBrake({ sentCount: 100, hardBounceCount: 10, complaintCount: 5 });
    expect(res.tripped).toBe(true);
    expect(res.reason).toContain('hard bounce rate');
    expect(res.reason).toContain('complaint rate');
  });

  test('minSampleSize guard: a tiny sample with a 100% bounce rate stays safe', () => {
    const res = evaluateBounceBrake({ sentCount: 9, hardBounceCount: 9, complaintCount: 9 });
    expect(res.sampled).toBe(false);
    expect(res.tripped).toBe(false);
    expect(res.reason).toBeNull();

    expect(
      evaluateBounceBrake({ sentCount: 9, hardBounceCount: 9, complaintCount: 9, minSampleSize: 5 })
        .tripped,
    ).toBe(true);
  });

  test('sanitizes negative, fractional, and over-reported counts', () => {
    const res = evaluateBounceBrake({
      sentCount: 100,
      hardBounceCount: -5,
      complaintCount: 250,
    });
    expect(res.hardBounceCount).toBe(0);
    expect(res.complaintCount).toBe(100);
    expect(res.complaintRate).toBe(1);
    expect(res.tripped).toBe(true);
  });
});
