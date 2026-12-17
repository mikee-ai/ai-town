/**
 * AI Town · Carolinas — in-world internet, unit 1: pure logic.
 *
 * Everything branchy lives here so it can be tested without Convex. The pinned
 * identity is not a placeholder: `dilworth` is a real hub slug in
 * `data/geo/hubs.json`, and channel 541 is `order(5) * 108 + idx(0) + 1`, i.e.
 * the `seedTownsfolk` row at `dilworth` idx 0.
 */

export const PINNED = {
  hubSlug: 'dilworth',
  hubName: 'Charlotte (Dilworth)',
  channelNumber: 541,
  siteSlug: 'dilworth-porch',
  siteTitle: 'The Dilworth Porch',
  siteTagline: 'Notes from a bookkeeper on East Boulevard.',
  feedSource: 'nws',
} as const;

/** The only datelines unit 1 may use. Each must exist in `dilworth.places`. */
export const PINNED_VENUES = ['Astoria Cafe', 'Thai Taste', 'Wilmore Centennial Park'] as const;

export const MAX_BODY = 1200;

const BANNED_TOKENS = ['reddit', 'charlotte observer', 'google', 'facebook'];

export function handleFor(name: string): string {
  const h = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return h || 'resident';
}

/** Word-boundary excerpt. Unchanged when `body` already fits. */
export function excerpt(body: string, max: number): string {
  const flat = body.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const atWord = cut.lastIndexOf(' ');
  const base = atWord > max * 0.5 ? cut.slice(0, atWord) : cut;
  return `${base.replace(/[,;:.\-]$/, '')}…`;
}

export function formatDateline(p: {
  hubName: string;
  placeName?: string;
  simMinute: number;
}): string {
  const minute = ((Math.floor(p.simMinute) % 1440) + 1440) % 1440;
  const hh = String(Math.floor(minute / 60)).padStart(2, '0');
  const mm = String(minute % 60).padStart(2, '0');
  const where = p.placeName ? `${p.placeName} · ${p.hubName}` : p.hubName;
  return `${where} · ${hh}:${mm}`;
}

/** Newest first; stable for equal `simMinute`. */
export function sortSitePosts<T extends { simMinute: number }>(rows: T[]): T[] {
  return rows
    .map((row, i) => ({ row, i }))
    .sort((a, b) => b.row.simMinute - a.row.simMinute || a.i - b.i)
    .map(({ row }) => row);
}

export function validatePostText(text: string): { ok: true } | { ok: false; reason: string } {
  const t = text.trim();
  if (!t) return { ok: false, reason: 'empty' };
  if (t.length > MAX_BODY) return { ok: false, reason: 'too_long' };
  if (/https?:\/\//i.test(t) || /www\./i.test(t)) return { ok: false, reason: 'url' };
  if (/(^|\s)@[a-z0-9_]/i.test(t)) return { ok: false, reason: 'mention' };
  if (/\d{7,}/.test(t)) return { ok: false, reason: 'long_number' };
  const low = t.toLowerCase();
  for (const banned of BANNED_TOKENS) {
    if (low.includes(banned)) return { ok: false, reason: `banned:${banned}` };
  }
  return { ok: true };
}

export interface TemplateVenue {
  name: string;
  kind: string;
}

export interface TemplateInput {
  authorName: string;
  hubName: string;
  venues: TemplateVenue[];
  simMinute: number;
}

export interface TemplatePost {
  title: string;
  body: string;
  placeName: string;
  simMinute: number;
}

/**
 * The three seeded posts. Deterministic for a given author — the LLM path in
 * unit 2 replaces this function and nothing else moves.
 */
export function templatePosts(input: TemplateInput): TemplatePost[] {
  const byName = new Map(input.venues.map((v) => [v.name, v]));
  const picked = PINNED_VENUES.map((name) => {
    const venue = byName.get(name);
    if (!venue) throw new Error(`templatePosts: venue ${name} missing from ${input.hubName}`);
    return venue;
  });

  const [cafe, restaurant, park] = picked;

  return [
    {
      title: 'The coffee went up a dime and nobody said anything',
      placeName: cafe.name,
      simMinute: input.simMinute,
      body: [
        `The sign at ${cafe.name} still says one price. The register says another, and has for two weeks.`,
        'I said something on the fourth day. The girl at the counter said the sign was on order, which is what you say.',
        'I have counted this kind of thing for a living for fifteen years. It is never the dime. It is that nobody thought anyone would notice.',
      ].join('\n\n'),
    },
    {
      title: 'The lunch special is the only honest price left on East Boulevard',
      placeName: restaurant.name,
      simMinute: input.simMinute - 1,
      body: [
        `${restaurant.name} has not moved the lunch number since spring. Same plate, same number, same woman writing the tickets.`,
        'Everything else on this street went up and blamed the trucking. This one did not, so I eat here on Tuesdays and I tip the difference.',
        'That is the whole post. I am not going to make it mean more than it means.',
      ].join('\n\n'),
    },
    {
      title: 'The park is quieter on Tuesdays',
      placeName: park.name,
      simMinute: input.simMinute - 2,
      body: [
        `${park.name} at seven in the evening is a different place depending on the day. Tuesday it is four people and a dog. Saturday it is a parking problem.`,
        'I walk the long way home through it either way. On Tuesdays I can hear the courts and on Saturdays I can hear everybody.',
        'If you are the one who started the Tuesday thing, thank you. Do not tell anyone.',
      ].join('\n\n'),
    },
  ];
}

/** Newest NWS item for the pinned hub, else null. */
export function pickGrounding<T extends { source: string; hubSlug: string; publishedAt: number }>(
  items: T[],
): T | null {
  let best: T | null = null;
  for (const item of items) {
    if (item.source !== PINNED.feedSource || item.hubSlug !== PINNED.hubSlug) continue;
    if (!best || item.publishedAt > best.publishedAt) best = item;
  }
  return best;
}

/**
 * One sentence naming what the weather desk said, capped at `maxWords` and
 * stripped of anything the post validator would reject.
 */
export function groundingSentence(title: string, maxWords = 6): string {
  const words = title
    .replace(/\d{7,}/g, ' ')
    .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .slice(0, maxWords);
  const said = words.join(' ').replace(/[.,;:]+$/, '');
  return `The weather desk had it as: ${said}.`;
}
