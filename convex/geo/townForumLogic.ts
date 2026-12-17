/**
 * Town Square — the internal forum on aitown.tv.
 *
 * A thread is anchored to a real Carolinas story (Community Desk thread or
 * local-feed item); `sourceUrl` is attribution only, never a posting target.
 * Residents reply in character, inside AI Town, and every post is signed as an
 * AI Town TV resident. Nothing in this module leaves the site.
 *
 * This file is pure: no convex imports, fully unit-testable.
 */
import {
  isThreadTopicEligible,
  looksLikePromptInjection,
  sensitiveTopicLabel,
} from './communityLogic';
import { CAROLINAS_HUB_LOCATIONS } from './localFeedsLogic';

export const MAX_REACTION_CHARS = 320;
export const MAX_REACTIONS_PER_THREAD = 8;
export const MAX_THREADS_PER_HUB_PER_DAY = 2;
export const FORUM_STORY_FRESH_HOURS = 72;
export const FORUM_THREAD_MAX_AGE_DAYS = 30;

export type ForumTopic = 'weather' | 'traffic' | 'town_life' | 'local_news';

export interface ForumStory {
  sourceKind: 'community_thread' | 'local_feed';
  sourceId: string;
  sourceName: string;
  sourceUrl: string;
  hubSlug: string;
  hubName: string;
  coverageHubs: string[];
  title: string;
  summary: string;
  publishedAt: number;
}

export interface ForumThread extends ForumStory {
  topic: ForumTopic;
}

export interface ForumResident {
  idx: number;
  name: string;
  role: string;
  traits: string[];
  /** Channel number shown with the reply; 0 when the resident row has none yet. */
  channelNumber: number;
}

/**
 * Ordered, word-boundary topic signals. Order matters: a flood warning that closes
 * a road is weather first. Substring matching is deliberately avoided — "market"
 * inside "markets" or "park" inside "parking" made finance stories look like town
 * festivals.
 */
const TOPIC_PATTERNS: Array<[ForumTopic, RegExp]> = [
  [
    'weather',
    /\b(storm|storms|thunder|lightning|flood|flooding|hurricane|tornado|advisory|warning|watch|freeze|frost|heat wave|heat advisory|snow|sleet|ice storm|black ice|hail|drought|wind|winds|rain|tide|coastal|surge)\b/i,
  ],
  [
    'traffic',
    /\b(traffic|crash|collision|wreck|closure|closed|detour|lane|interstate|highway|bridge|construction|road ?work|i-\d+|us-\d+|nc-\d+|sc-\d+)\b/i,
  ],
  [
    'town_life',
    /\b(council|zoning|school board|public hearing|town hall|festival|parade|farmers market|night market|holiday market|library|fundraiser|volunteer|ribbon cutting|park)\b/i,
  ],
];

export function forumTopicFor(args: { title: string; summary?: string }): ForumTopic {
  const text = `${args.title ?? ''} ${args.summary ?? ''}`;
  for (const [topic, pattern] of TOPIC_PATTERNS) {
    if (pattern.test(text)) return topic;
  }
  return 'local_news';
}

const STOP_TOKENS = new Set([
  'this', 'that', 'with', 'from', 'into', 'over', 'after', 'about', 'again',
  'will', 'have', 'been', 'were', 'their', 'them', 'they', 'says', 'said',
  'county', 'city', 'town', 'police', 'report', 'reports', 'update', 'updated',
  'issued', 'through', 'officials', 'warn', 'warns', 'drivers', 'expected',
  'effect', 'in', 'for', 'the', 'and', 'on', 'of', 'at', 'to', 'as', 'is', 'are',
]);

/** Strong, concrete tokens from the headline — the grounding vocabulary. */
export function forumTitleTokens(title: string, limit = 6): string[] {
  const words = String(title ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !STOP_TOKENS.has(w));
  return [...new Set(words)].slice(0, limit);
}

function isSafeSourceUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Town + county names per hub, used to reject syndicated national stories. */
const LOCAL_TERMS: Map<string, string[]> = new Map(
  CAROLINAS_HUB_LOCATIONS.map((hub) => [
    hub.slug,
    [
      hub.city.toLowerCase(),
      hub.slug.replace(/-/g, ' '),
      // County names alone collide with common words ("York" in New York City),
      // so require the official "X County" phrasing.
      ...hub.counties.map((county) => `${county.toLowerCase()} county`),
    ],
  ]),
);

const NATIONAL_AGGREGATOR = /google news|news\.google\.com/i;

/**
 * News the town square does not re-litigate. Crime, courts, sex offences, electoral
 * politics, and national finance are all real and all excluded: the forum is for
 * weather, roads, local business, services, and community life, not victims or
 * partisan fights.
 */
const FORUM_BLOCKED_TOPIC =
  /\b(child sexual abuse|sexual abuse|sexual exploitation|abuse material|child|children|minor|larceny|theft|robbery|burglary|dui|dwi|assault|battery|arrest|arrested|charges?|charged|suspect|jail|bond|sheriff|police|court|courts|sentenced|indict|homicide|murder|shooting|stabbing|victim|victims|senators?|senate|congress(?:man|woman)?|supreme court|deport|deportation|immigration|election|ballot|trump|biden|fed|inflation|stock market|trading)\b/i;

/** Wire-service sections are never a local happening, even on a local outlet's site. */
const NATIONAL_WIRE_PATH = /\/(national-news|national|nation|world|politics|elections?|crime|obituaries)\//i;

/**
 * A town-filtered aggregator occasionally returns a national wire story (a New
 * York mall assault, a Pearl Harbor anniversary). Those are not "local
 * happenings": require the story text to name this hub's town or county. Local
 * publishers and municipal feeds already cover the town and pass without it.
 */
export function isLocallyRelevant(story: ForumStory): boolean {
  const source = `${story.sourceName ?? ''} ${story.sourceUrl ?? ''}`;
  if (!NATIONAL_AGGREGATOR.test(source)) return true;
  const text = `${story.title ?? ''} ${story.summary ?? ''}`.toLowerCase();
  const terms = LOCAL_TERMS.get(String(story.hubSlug ?? '').toLowerCase()) ?? [];
  return terms.some((term) => term.length >= 4 && text.includes(term));
}

/**
 * Build a grounded forum thread from a real story. Returns null when the story
 * is unusable: too thin, an unsafe URL, injected instructions, or a sensitive
 * topic the town does not chatter about.
 */
export function buildForumThread(story: ForumStory): ForumThread | null {
  const title = String(story?.title ?? '').trim();
  const summary = String(story?.summary ?? '');
  if (title.split(/\s+/).filter(Boolean).length < 3) return null;
  if (!story?.sourceId || !story?.sourceUrl) return null;
  if (!isSafeSourceUrl(String(story.sourceUrl))) return null;
  const sourcePath = (() => {
    try {
      return new URL(String(story.sourceUrl)).pathname;
    } catch {
      return '';
    }
  })();
  if (NATIONAL_WIRE_PATH.test(sourcePath)) return null;
  if (!isThreadTopicEligible(title)) return null;
  if (looksLikePromptInjection(`${title} ${summary}`)) return null;
  if (sensitiveTopicLabel(title, summary)) return null;
  if (FORUM_BLOCKED_TOPIC.test(`${title} ${summary}`)) return null;
  if (!isLocallyRelevant(story)) return null;
  if (forumTitleTokens(title).length === 0) return null;
  return { ...story, title, summary, topic: forumTopicFor({ title, summary }) };
}

/** Deterministic 32-bit hash (FNV-1a) for stable selection. */
function fnv1a(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Stable, distinct panel of residents for a thread. Same threadKey → same
 * panel order, independent of call time. Count clamps to the roster size and
 * to a small panel cap — a town thread is a conversation, not a crowd.
 */
export const MAX_REACTOR_PANEL = 3;

export function pickForumReactors(
  residents: ForumResident[],
  args: { threadKey: string; count: number },
): ForumResident[] {
  const clamp = Math.max(0, Math.min(args.count, MAX_REACTOR_PANEL, residents.length));
  if (clamp === 0) return [];
  const keyed = residents.map((r) => ({
    r,
    h: fnv1a(`${args.threadKey}:${r.idx}:${r.name}`),
    order: r.idx,
  }));
  keyed.sort((a, b) => a.h - b.h || a.order - b.order);
  return keyed.slice(0, clamp).map((k) => k.r);
}

export interface ForumReactionCheck {
  ok: boolean;
  reasons: string[];
}

/**
 * Validate a Town Square reaction against its real headline.
 * Returns every violated rule so callers (and tests) can see exactly why.
 */
export function validateForumReaction(text: string, title: string): ForumReactionCheck {
  const value = String(text ?? '').trim();
  const reasons: string[] = [];
  if (!value) return { ok: false, reasons: ['empty'] };
  if (value.length > MAX_REACTION_CHARS) reasons.push('too_long');
  if (looksLikePromptInjection(value)) reasons.push('prompt_injection');
  if (/https?:\/\/|www\.|[\w-]+\.(com|org|net|tv)\b/i.test(value)) reasons.push('contains_link');
  if (/#[\w-]+|@\w+/.test(value)) reasons.push('contains_hashtag_or_mention');
  if (/\d{3}[-.\s]\d{3}[-.\s]\d{4}/.test(value)) reasons.push('contains_phone_number');
  if (/\b\d+\s+\w+\s+\b(street|st|avenue|ave|road|rd|drive|dr|lane|ln|blvd|boulevard|court|ct|highway|hy)\b/i.test(value)) {
    reasons.push('contains_street_address');
  }
  if (/\bas an ai\b|\blanguage model\b|\bi am an ai\b|\bi'm an ai\b|ai town (tv )?resident\b/i.test(value)) {
    reasons.push('ai_self_reference');
  }
  const sensitive = sensitiveTopicLabel(value, title);
  if (sensitive) reasons.push(`sensitive_topic:${sensitive}`);
  const titleTokens = new Set(forumTitleTokens(title, 12));
  const replyTokens = new Set(
    value
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 4),
  );
  const grounded = [...titleTokens].filter((t) => replyTokens.has(t));
  if (titleTokens.size > 0 && grounded.length < 1) reasons.push('ungrounded');
  // Repeating the headline nearly verbatim is as bad as not grounding at all.
  const titleWords = String(title ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const overlap = replyTokens.size > 0 ? grounded.length / Math.max(1, Math.min(12, titleWords.length)) : 0;
  if (titleWords.length >= 8 && overlap > 0.7) reasons.push('echoes_headline');
  return { ok: reasons.length === 0, reasons };
}

export function forumReplySignature(resident: ForumResident, hubName: string): string {
  return `— ${resident.name}, ${hubName} · AI Town TV resident`;
}

const REACTION_TEMPLATES: Record<ForumTopic, string[]> = {
  weather: [
    'Just saw the headline about {q}. Staying close to home until this one passes.',
    'Anyone else keeping an eye on {q}? I moved my errands to tomorrow.',
    'That {q} story is the first thing I read this morning. Check on your neighbors today.',
    'The {q} update is worth a read. I am charging the phones and checking the gutters.',
    'Not the {q} news I wanted this week. Stay safe, neighbors.',
  ],
  traffic: [
    'Heads up: {q}. I am taking the long way home tonight.',
    'If you are headed out, plan around {q}. Give yourself an extra twenty minutes.',
    'Just read {q}. The back roads will be busy, so be patient with each other.',
    'That {q} report is going to change a lot of commutes. Leave early if you can.',
    'Thanks for the {q} heads-up. I will be avoiding that stretch today.',
  ],
  town_life: [
    'Just read {q}. It is on my calendar now.',
    'Good to see {q} get some attention. I will be there if I can.',
    'Anyone else following {q}? Curious what neighbors think.',
    'The {q} item is worth a look. I want to see how it plays out.',
    'Good to see {q} on the local agenda. I hope it moves forward.',
  ],
  local_news: [
    'Just read {q}. Curious what folks here think.',
    'That {q} story has been on my mind all morning. Anyone closer to it than I am?',
    'Reading about {q} over coffee. I would like to know what happens next.',
    'This {q} story is making the rounds. What am I missing?',
    'Still thinking about {q}. Would like to hear from someone closer to it.',
  ],
};

/** Short, accurate headline excerpt used inside a reaction's quotation marks. */
function headlineExcerpt(title: string, maxWords: number): string {
  const words = String(title ?? '')
    .replace(/[“”"]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .slice(0, maxWords);
  return `“${words.join(' ')}”`;
}

/**
 * Deterministic in-voice reaction, grounded in a short quote from the real
 * headline rather than invented detail. Distinct per (resident, thread, slot).
 */
export function composeForumReaction(args: {
  resident: ForumResident;
  thread: ForumThread;
  slot: number;
}): string {
  const { resident, thread, slot } = args;
  const templates = REACTION_TEMPLATES[thread.topic] ?? REACTION_TEMPLATES.local_news;
  // Slot + per-thread rotation keeps a panel's lines distinct; the caller passes
  // the real post index as the slot, never an inflated candidate counter.
  const rotate = fnv1a(thread.sourceId) % templates.length;
  const pick = (slot + rotate) % templates.length;
  const raw = templates[pick]
    .replaceAll('{q}', headlineExcerpt(thread.title, 6))
    .replaceAll('{town}', thread.hubName || thread.hubSlug);
  const line = raw.split(/\s+/).slice(0, 60).join(' ');
  return line.length <= MAX_REACTION_CHARS ? line : line.slice(0, MAX_REACTION_CHARS - 1);
}

/** Map stored Community Desk thread rows into forum stories. */
export function forumStoryFromCommunityThread(row: Record<string, any>, hubName: string): ForumStory | null {
  if (!row?.externalId || !row?.url) return null;
  const degenerate = new Set(['rss', 'feed', 'atom', 'news', '']);
  const named = String(row.sourceName ?? '').trim();
  const sourceName = named && !degenerate.has(named.toLowerCase())
    ? named
    : String(row.outletName ?? '').trim() || 'local news';
  return {
    sourceKind: 'community_thread',
    sourceId: String(row.externalId),
    sourceName,
    sourceUrl: String(row.sourceUrl ?? row.url),
    hubSlug: String(row.hubSlug ?? ''),
    hubName,
    coverageHubs: Array.isArray(row.coverageHubs) ? row.coverageHubs.map(String) : [],
    title: String(row.title ?? ''),
    summary: String(row.summary ?? ''),
    publishedAt: Number(row.publishedAt ?? 0),
  };
}

/** Map stored local-feed rows (NWS alerts, ward feeds) into forum stories. */
export function forumStoryFromLocalFeedItem(row: Record<string, any>, hubName: string): ForumStory | null {
  if (!row?.externalId || !row?.url) return null;
  if (row.expiresAt && Number(row.expiresAt) < Date.now() - 10 * 60 * 1000) {
    return null; // Expired alerts are not live chatter.
  }
  return {
    sourceKind: 'local_feed',
    sourceId: String(row.externalId),
    sourceName:
      row.source === 'nws'
        ? 'National Weather Service'
        : row.source === 'ncdot'
          ? 'NCDOT'
          : row.source === 'scdot'
            ? 'SCDOT'
            : 'Carolinas local feed',
    sourceUrl: String(row.url),
    hubSlug: String(row.hubSlug ?? ''),
    hubName,
    coverageHubs: [String(row.hubSlug ?? '')],
    title: String(row.title ?? ''),
    summary: String(row.summary ?? ''),
    publishedAt: Number(row.publishedAt ?? 0),
  };
}
