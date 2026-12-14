import { describe, expect, it } from '@jest/globals';
import {
  MAX_BODY,
  PINNED,
  PINNED_VENUES,
  excerpt,
  formatDateline,
  groundingSentence,
  handleFor,
  pickGrounding,
  sortSitePosts,
  templatePosts,
  validatePostText,
} from './webLogic.js';

const VENUES = PINNED_VENUES.map((name) => ({ name, kind: 'venue' }));

const posts = () =>
  templatePosts({
    authorName: 'Lily Hartley',
    hubName: PINNED.hubName,
    venues: VENUES,
    simMinute: 1140,
  });

describe('PINNED identity', () => {
  it('pins the dilworth hub, channel 541 and the porch slug', () => {
    expect(PINNED.hubSlug).toBe('dilworth');
    expect(PINNED.hubName).toBe('Charlotte (Dilworth)');
    expect(PINNED.channelNumber).toBe(541);
    expect(PINNED.siteSlug).toBe('dilworth-porch');
    expect(PINNED.feedSource).toBe('nws');
  });
});

describe('handleFor', () => {
  it('normalises a generated resident name', () => {
    expect(handleFor('Lily Hartley')).toBe('lily-hartley');
    expect(handleFor("  Tim O'Shea  ")).toBe('tim-o-shea');
    expect(handleFor('')).toBe('resident');
  });
});

describe('excerpt', () => {
  it('leaves text that already fits untouched', () => {
    expect(excerpt('short enough', 20)).toBe('short enough');
    expect(excerpt('x'.repeat(20), 20)).toBe('x'.repeat(20));
  });

  it('truncates at a word boundary and marks the cut', () => {
    const out = excerpt('one two three four five', 13);
    expect(out.endsWith('…')).toBe(true);
    expect(out.length).toBeLessThanOrEqual(14);
    expect(out.startsWith('one two')).toBe(true);
  });

  it('collapses whitespace before measuring', () => {
    expect(excerpt('a\n\nb   c', 100)).toBe('a b c');
  });
});

describe('formatDateline', () => {
  it('renders venue, hub and a zero-padded town clock', () => {
    expect(
      formatDateline({ hubName: PINNED.hubName, placeName: 'Astoria Cafe', simMinute: 554 }),
    ).toBe('Astoria Cafe · Charlotte (Dilworth) · 09:14');
    expect(formatDateline({ hubName: PINNED.hubName, simMinute: 0 })).toBe(
      'Charlotte (Dilworth) · 00:00',
    );
  });
});

describe('sortSitePosts', () => {
  it('orders newest first and keeps insertion order for ties', () => {
    const rows = [
      { id: 'a', simMinute: 10 },
      { id: 'b', simMinute: 30 },
      { id: 'c', simMinute: 30 },
      { id: 'd', simMinute: 20 },
    ];
    expect(sortSitePosts(rows).map((r) => r.id)).toEqual(['b', 'c', 'd', 'a']);
  });
});

describe('validatePostText', () => {
  it('accepts every seeded body', () => {
    for (const post of posts()) expect(validatePostText(post.body)).toEqual({ ok: true });
  });

  it('rejects the patterns unit 1 must never publish', () => {
    expect(validatePostText('')).toMatchObject({ ok: false, reason: 'empty' });
    expect(validatePostText('x'.repeat(MAX_BODY + 1))).toMatchObject({ reason: 'too_long' });
    expect(validatePostText('see https://example.com')).toMatchObject({ reason: 'url' });
    expect(validatePostText('see www.example.com')).toMatchObject({ reason: 'url' });
    expect(validatePostText('ask @lily about it')).toMatchObject({ reason: 'mention' });
    expect(validatePostText('call 7045551234')).toMatchObject({ reason: 'long_number' });
    expect(validatePostText('this was on Reddit')).toMatchObject({ reason: 'banned:reddit' });
  });
});

describe('templatePosts', () => {
  it('returns exactly three posts on the three pinned venues', () => {
    const rows = posts();
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.placeName)).toEqual([
      'Astoria Cafe',
      'Thai Taste',
      'Wilmore Centennial Park',
    ]);
    expect(new Set(rows.map((r) => r.title)).size).toBe(3);
  });

  it('is deterministic for the same author', () => {
    expect(JSON.stringify(posts())).toBe(JSON.stringify(posts()));
  });

  it('throws rather than inventing a venue that is not in the hub', () => {
    expect(() =>
      templatePosts({
        authorName: 'Lily Hartley',
        hubName: PINNED.hubName,
        venues: [{ name: 'Astoria Cafe', kind: 'cafe' }],
        simMinute: 600,
      }),
    ).toThrow(/Thai Taste/);
  });
});

describe('pickGrounding', () => {
  const item = (source: string, hubSlug: string, publishedAt: number, externalId: string) => ({
    source,
    hubSlug,
    publishedAt,
    externalId,
  });

  it('returns the newest nws item for the pinned hub', () => {
    const rows = [
      item('rss', 'dilworth', 900, 'rss-1'),
      item('nws', 'dilworth', 700, 'nws-old'),
      item('nws', 'dilworth', 1000, 'nws-new'),
      item('ncdot', 'dilworth', 1200, 'dot-1'),
    ];
    expect(pickGrounding(rows)?.externalId).toBe('nws-new');
  });

  it('ignores other hubs and other sources', () => {
    expect(pickGrounding([item('nws', 'ballantyne', 1000, 'x')])).toBeNull();
    expect(pickGrounding([item('rss', 'dilworth', 1000, 'x')])).toBeNull();
    expect(pickGrounding([])).toBeNull();
  });
});

describe('groundingSentence', () => {
  it('names the alert in at most six words and stays publishable', () => {
    const sentence = groundingSentence(
      'Flood Advisory issued for Mecklenburg County until 9 PM Wednesday evening',
    );
    expect(sentence).toBe('The weather desk had it as: Flood Advisory issued for Mecklenburg County.');
    expect(validatePostText(sentence)).toEqual({ ok: true });
  });

  it('never emits a url or a long digit run', () => {
    const sentence = groundingSentence('See https://example.com for 12345678 details');
    expect(validatePostText(sentence)).toEqual({ ok: true });
  });
});
