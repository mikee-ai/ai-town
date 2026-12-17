import { describe, expect, test } from 'bun:test';
import { CAROLINAS_LOCAL_RSS_FEEDS, resolveRssHubDefault } from './localFeeds';

const SHIPPED_FEED_HOSTS = [
  'mountainx.com',
  'charlestoncitypaper.com',
  'greenvillejournal.com',
  'www.counton2.com',
];

describe('Carolinas local RSS registry', () => {
  test('every verified feed carries provenance and a real town default', () => {
    expect(CAROLINAS_LOCAL_RSS_FEEDS.length).toBeGreaterThanOrEqual(12);
    for (const feed of CAROLINAS_LOCAL_RSS_FEEDS) {
      expect(feed.url).toMatch(/^https:\/\//);
      expect(feed.name.trim().length).toBeGreaterThan(0);
      expect(feed.hubSlug).toMatch(/^[a-z-]+$/);
      expect(resolveRssHubDefault(feed.url)).toBe(feed.hubSlug);
    }
    const names = CAROLINAS_LOCAL_RSS_FEEDS.map((f) => f.name);
    expect(new Set(names).size).toBe(names.length);
  });

  test('the shipped registry still carries every feed the previous default list relied on', () => {
    const hosts = CAROLINAS_LOCAL_RSS_FEEDS.map((f) => new URL(f.url).host);
    for (const host of SHIPPED_FEED_HOSTS) {
      expect(hosts).toContain(host);
    }
  });

  test('resolves hub defaults by upstream URL and falls back to the network', () => {
    expect(resolveRssHubDefault('https://www.wspa.com/feed/')).toBe('spartanburg');
    expect(
      resolveRssHubDefault('https://www.charleston-sc.gov/RSSFeed.aspx?ModID=1&CID=All-News'),
    ).toBe('charleston');
    expect(resolveRssHubDefault('https://unknown.example.org/feed')).toBe('network');
    expect(resolveRssHubDefault('')).toBe('network');
  });
});
