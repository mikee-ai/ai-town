/**
 * Verify every Carolinas RSS feed in the registry against the live network.
 *
 *   bun scripts/verify-carolinas-feeds.ts
 *
 * Prints per-feed status, item count, a hub sample and a coverage summary for the
 * 15 hubs. Exit code 1 if any feed fails, 2 if a hub has no working feed.
 */
import { CAROLINAS_LOCAL_RSS_FEEDS } from '../convex/geo/localFeeds';
import { parseRssOrAtom, sanitizeFeedUrl } from '../convex/geo/localFeedsLogic';

const HUB_SLUGS = [
  'asheville', 'ballantyne', 'beaufort', 'bluffton', 'charleston', 'dilworth', 'columbia',
  'fort-mill', 'greenville', 'lake-norman', 'monroe', 'mount-pleasant', 'spartanburg',
  'summerville', 'weddington',
];

async function main() {
  const nowMs = Date.now();
  const hubsWithItems = new Set<string>();
  let failures = 0;

  for (const feed of CAROLINAS_LOCAL_RSS_FEEDS) {
    const url = sanitizeFeedUrl(feed.url);
    if (!url) {
      console.log(`FAIL  ${feed.name}: invalid URL`);
      failures += 1;
      continue;
    }
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'aitown.tv (ops@aitown.tv)', Accept: 'application/rss+xml, application/xml, text/xml' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const items = parseRssOrAtom(await res.text(), url, nowMs, { defaultHub: feed.hubSlug });
      const hubs = [...new Set(items.map((item) => item.hubSlug))];
      for (const hub of hubs) hubsWithItems.add(hub);
      console.log(
        `OK    ${feed.name.padEnd(30)} items=${String(items.length).padStart(2)} hub=${feed.hubSlug.padEnd(15)} routed=[${hubs.slice(0, 4).join(', ')}]`,
      );
    } catch (err) {
      failures += 1;
      console.log(`FAIL  ${feed.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const uncovered = HUB_SLUGS.filter((hub) => !hubsWithItems.has(hub));
  console.log(`\n${CAROLINAS_LOCAL_RSS_FEEDS.length - failures}/${CAROLINAS_LOCAL_RSS_FEEDS.length} feeds ok; hubs covered ${HUB_SLUGS.length - uncovered.length}/${HUB_SLUGS.length}`);
  if (uncovered.length > 0) console.log(`hubs with no routed items yet: ${uncovered.join(', ')}`);
  process.exit(uncovered.length > 0 ? 2 : failures > 0 ? 1 : 0);
}

await main();
