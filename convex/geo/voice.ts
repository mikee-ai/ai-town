/**
 * Voice-lint plumbing from the ticket: allowlist built from `data/geo/hubs.json`,
 * per-shape banned tokens derived from `lifeShapes.ts`, and the hub-line
 * selectors that feed contract checks 6 and 8 (see stories/work/04-agent-backlog.md).
 *
 * The validators themselves live in `tinyLlm.validateVoice`; this module builds
 * their inputs and keeps the selection rules pure and testable.
 */

import hubData from '../../data/geo/hubs.json';
import { LifeShape } from './lifeShapes';

/** Brands a Carolinas resident can plausibly name (contract check 5 allowlist). */
export const COMMON_BRANDS = [
  'Walmart', 'Target', 'Costco', 'Aldi', 'Food Lion', 'Ingles', 'Harris Teeter',
  'Publix', 'Kroger', 'Lowes', 'Home Depot', 'Sheetz', 'Circle K', 'Exxon',
  'Shell', 'Dunkin', 'Starbucks', 'McDonalds', 'Chick-fil-A', 'Bojangles',
  'Cook Out', 'Waffle House', 'Applebees', 'Olive Garden', 'UPS', 'FedEx',
  'CVS', 'Walgreens', 'Burger King', 'Taco Bell', 'Papa Johns', 'Dominos',
];

type HubPlace = { id: string; name: string; kind: string; label?: string };

type Hub = {
  slug: string;
  name: string;
  city: string;
  state: string;
  region: string;
  places: HubPlace[];
};

const HUBS = ((hubData as { hubs?: Hub[] }).hubs ?? (hubData as unknown as Hub[])) as Hub[];

/** Proper-noun allowlist for one hub: hub labels, city/state, every real place name, brands. */
export function hubProperAllowlist(hubSlug: string): string[] {
  const hub = HUBS.find((h) => h.slug === hubSlug);
  if (!hub) return [...COMMON_BRANDS];
  const entries: string[] = [
    hub.name,
    hub.city,
    hub.state,
    hub.region,
    ...hub.places.map((p) => p.name),
  ];
  return [...new Set(entries.filter(Boolean).map((s) => s.trim()).filter(Boolean)), ...COMMON_BRANDS];
}

/**
 * Tokens this shape's voice must never use (check 5 extension): the verbatim
 * `cantSay` secret, plus its salient words - but never a token that appears in
 * the shape's own canned beats or distractions, so our fallback can never trip
 * its own validator.
 */
export function shapeBannedTokens(shape: LifeShape): string[] {
  const secret = shape.cantSay.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const ownWords = `${shape.cannedBeats.join(' ')} ${shape.distractions.join(' ')}`.toLowerCase();
  const tokens = secret
    .split(' ')
    .filter((t) => /^[a-z]{6,}$/.test(t) && !ownWords.includes(t));
  return [...new Set([secret, ...tokens])];
}

export type HubLine = { idx: number; text: string; at: number };

/** This resident's own last lines, newest first (contract check 6 novelty pool). */
export function recentLinesFor(
  speakerIdx: number,
  thoughts: HubLine[],
  posts: HubLine[],
  cap = 8,
): string[] {
  const own = [...thoughts, ...posts]
    .filter((l) => l.idx === speakerIdx && l.text.trim())
    .sort((a, b) => b.at - a.at)
    .map((l) => l.text.trim());
  return [...new Set(own)].slice(0, cap);
}

/**
 * The most recent line spoken by anyone else in the hub (contract check 8).
 * Empty string when nobody else has spoken - nothing to be a duplicate of.
 */
export function hubLastLineFor(
  speakerIdx: number,
  thoughts: HubLine[],
  posts: HubLine[],
): string {
  const others = [...thoughts, ...posts]
    .filter((l) => l.idx !== speakerIdx && l.text.trim())
    .sort((a, b) => b.at - a.at);
  return others[0]?.text.trim() ?? '';
}
