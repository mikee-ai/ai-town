/**
 * Public forum discovery for the Community Desk.
 *
 * City-Data subforum index pages are public HTML (robots.txt allows the forum index, but
 * disallows /forum/search.php). We read only the index page, prefer threads whose title
 * mentions the town, and never crawl member profiles or search endpoints.
 */

import {
  MAX_THREAD_AGE_DAYS,
  isThreadTopicEligible,
  looksLikePromptInjection,
  sensitiveTopicLabel,
} from './communityLogic';

const DAY_MS = 86_400_000;

export interface ForumThreadItem {
  externalId: string;
  title: string;
  summary: string;
  url: string;
  publishedAt: number;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  nbsp: ' ',
};

function decodeEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_m, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[String(name).toLowerCase()] ?? m);
}

function cleanTitle(raw: string): string {
  return decodeEntities(
    raw
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  ).slice(0, 200);
}

/**
 * Parse a City-Data subforum index into real thread items.
 * `query` only reorders results; recent eligible threads are kept as a fallback so a
 * regional forum still feeds a smaller town without inventing content.
 */
export function parseCityDataForumThreads(
  html: string,
  baseUrl: string,
  opts: {
    query?: string;
    limit?: number;
    nowMs?: number;
    requireMatch?: boolean;
  } = {},
): ForumThreadItem[] {
  const nowMs = opts.nowMs ?? Date.now();
  const limit = Math.max(1, Math.min(20, Math.floor(opts.limit ?? 8)));
  const query = (opts.query ?? '').trim().toLowerCase();
  const queryTokens = query.split(/[^a-z0-9]+/).filter((t) => t.length >= 4);

  const seen = new Set<string>();
  const rows: Array<{ title: string; url: string; matched: boolean; publishedAt: number }> = [];
  const anchor = /<a\s+href="([^"]*\/forum\/[^"]+\/\d+-[^"]+\.html)"[^>]*id="thread_title_\d+"[^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchor.exec(html)) !== null) {
    const href = decodeEntities(match[1]);
    const title = cleanTitle(match[2]);
    if (!title || title.length < 12) continue;
    if (looksLikePromptInjection(title)) continue;
    if (sensitiveTopicLabel(title, '')) continue;
    if (!isThreadTopicEligible(title)) continue;
    const rowEnd = html.indexOf('</tr>', match.index);
    const rowHtml = html.slice(match.index, rowEnd > 0 ? rowEnd : match.index + 5_000);
    const date = rowHtml.match(/(\d{2})-(\d{2})-(\d{4})\s*<span class="time"/);
    if (!date) continue; // Never invent a publication date; a missing date is not fresh.
    const publishedAt = Date.UTC(
      Number(date[3]),
      Number(date[1]) - 1,
      Number(date[2]),
      17,
    );
    if (!Number.isFinite(publishedAt) || nowMs - publishedAt > MAX_THREAD_AGE_DAYS * DAY_MS) {
      continue;
    }
    let url: string;
    try {
      url = new URL(href, baseUrl).toString();
    } catch {
      continue;
    }
    if (seen.has(url)) continue;
    seen.add(url);
    const lower = title.toLowerCase();
    const matched =
      queryTokens.length > 0
        ? queryTokens.some((token) => lower.includes(token))
        : lower.includes(query);
    rows.push({ title, url, matched, publishedAt });
  }

  const ordered =
    opts.requireMatch || queryTokens.length === 0
      ? rows.filter((r) => r.matched)
      : [...rows.filter((r) => r.matched), ...rows.filter((r) => !r.matched)];

  return ordered.slice(0, limit).map((row) => ({
    externalId: row.url,
    title: row.title,
    summary: '',
    url: row.url,
    publishedAt: row.publishedAt,
  }));
}
