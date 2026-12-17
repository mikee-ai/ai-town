/**
 * Pure self-serve rules for the AI Town ad platform: advertiser signup, API
 * keys, campaign limits and creative sanity. No Convex runtime imports.
 */

import { CAROLINAS_HUB_LOCATIONS } from '../../geo/localFeedsLogic';
import { MIN_ECPM_MICROS, PLACEMENT_KINDS, isPlacementKind, type PlacementKind } from './pricing';

/** Every new advertiser starts able to run real placements for free. */
export const STARTER_CREDIT_MICROS = 5_000_000;
export const MIN_TOPUP_MICROS = 5_000_000;
export const API_KEY_PREFIX = 'aitown_ads_';

export const DEFAULT_HUB_SLUGS: readonly string[] = CAROLINAS_HUB_LOCATIONS.map((h) => h.slug);

export function sanitizeText(input: string): string {
  return input
    .replace(/<[^>]*>/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[ \t\r\n]+/g, ' ')
    .trim();
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;

export type SignupInput = { name: string; email: string };

export type SignupResult =
  | { ok: true; name: string; email: string }
  | { ok: false; error: 'invalid_name' | 'invalid_email' };

export function validateSignup(input: SignupInput): SignupResult {
  const name = sanitizeText(String(input?.name ?? ''));
  const email = sanitizeText(String(input?.email ?? '')).toLowerCase();
  if (!name || name.length > 80) return { ok: false, error: 'invalid_name' };
  if (!EMAIL_RE.test(email) || email.length > 160) return { ok: false, error: 'invalid_email' };
  return { ok: true, name, email };
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

export async function hashApiKey(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return toHex(new Uint8Array(digest));
}

export type MintedApiKey = { token: string; hash: string; prefix: string };

/** Returns the key once. Only the hash is ever stored. */
export async function mintApiKey(randomBytes?: Uint8Array): Promise<MintedApiKey> {
  const bytes = randomBytes ?? crypto.getRandomValues(new Uint8Array(16));
  if (bytes.length !== 16) throw new Error('api key needs exactly 16 random bytes');
  const token = `${API_KEY_PREFIX}${toHex(bytes)}`;
  return {
    token,
    hash: await hashApiKey(token),
    prefix: token.slice(0, API_KEY_PREFIX.length + 4),
  };
}

export type CampaignInput = {
  name: string;
  objective: 'cpm' | 'cpc';
  bidMicros: number;
  dailyBudgetMicros: number;
  totalBudgetMicros: number;
  startAtMs: number;
  endAtMs: number;
  hubSlugs: string[];
  placementKinds: PlacementKind[];
};

export type CampaignError =
  | 'invalid_name'
  | 'invalid_objective'
  | 'bid_below_reserve'
  | 'invalid_budget'
  | 'daily_over_total'
  | 'invalid_window'
  | 'unknown_hub'
  | 'unknown_placement';

export type CampaignResult =
  | { ok: true; campaign: CampaignInput }
  | { ok: false; error: CampaignError };

export function validateCampaign(
  input: CampaignInput,
  knownHubs: readonly string[] = DEFAULT_HUB_SLUGS,
): CampaignResult {
  const name = sanitizeText(String(input?.name ?? ''));
  if (!name || name.length > 80) return { ok: false, error: 'invalid_name' };
  if (input.objective !== 'cpm' && input.objective !== 'cpc') {
    return { ok: false, error: 'invalid_objective' };
  }

  const isWhole = (n: unknown): n is number =>
    typeof n === 'number' && Number.isFinite(n) && Number.isInteger(n);

  if (!isWhole(input.bidMicros) || input.bidMicros < MIN_ECPM_MICROS) {
    return { ok: false, error: 'bid_below_reserve' };
  }
  if (!isWhole(input.dailyBudgetMicros) || !isWhole(input.totalBudgetMicros)) {
    return { ok: false, error: 'invalid_budget' };
  }
  if (input.dailyBudgetMicros <= 0 || input.totalBudgetMicros <= 0) {
    return { ok: false, error: 'invalid_budget' };
  }
  if (input.dailyBudgetMicros > input.totalBudgetMicros) {
    return { ok: false, error: 'daily_over_total' };
  }
  if (!isWhole(input.startAtMs) || !isWhole(input.endAtMs) || input.endAtMs <= input.startAtMs) {
    return { ok: false, error: 'invalid_window' };
  }

  const hubSlugs = Array.from(new Set((input.hubSlugs ?? []).map((h) => sanitizeText(String(h)))));
  if (hubSlugs.some((h) => !knownHubs.includes(h))) return { ok: false, error: 'unknown_hub' };

  const placementKinds = Array.from(new Set(input.placementKinds ?? []));
  if (placementKinds.some((k) => !isPlacementKind(k))) return { ok: false, error: 'unknown_placement' };

  return {
    ok: true,
    campaign: {
      name,
      objective: input.objective,
      bidMicros: input.bidMicros,
      dailyBudgetMicros: input.dailyBudgetMicros,
      totalBudgetMicros: input.totalBudgetMicros,
      startAtMs: input.startAtMs,
      endAtMs: input.endAtMs,
      hubSlugs,
      placementKinds,
    },
  };
}

export type CreativeInput = {
  headline: string;
  body: string;
  ctaLabel: string;
  ctaUrl: string;
  accentColor: string;
};

export type CreativeError =
  | 'invalid_headline'
  | 'invalid_body'
  | 'invalid_cta'
  | 'unsafe_url'
  | 'invalid_accent';

export type CreativeResult =
  | { ok: true; creative: CreativeInput }
  | { ok: false; error: CreativeError };

export const HEADLINE_MAX = 60;
export const BODY_MAX = 140;
export const CTA_MAX = 20;

export function sanitizeUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return null;
    if (!url.hostname || !url.hostname.includes('.')) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function validateCreative(input: CreativeInput): CreativeResult {
  const headline = sanitizeText(String(input?.headline ?? ''));
  const body = sanitizeText(String(input?.body ?? ''));
  const ctaLabel = sanitizeText(String(input?.ctaLabel ?? ''));
  if (!headline || headline.length > HEADLINE_MAX) return { ok: false, error: 'invalid_headline' };
  if (!body || body.length > BODY_MAX) return { ok: false, error: 'invalid_body' };
  if (!ctaLabel || ctaLabel.length > CTA_MAX) return { ok: false, error: 'invalid_cta' };
  const ctaUrl = sanitizeUrl(String(input?.ctaUrl ?? ''));
  if (!ctaUrl) return { ok: false, error: 'unsafe_url' };
  const accentColor = String(input?.accentColor ?? '').trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(accentColor)) return { ok: false, error: 'invalid_accent' };
  return { ok: true, creative: { headline, body, ctaLabel, ctaUrl, accentColor } };
}

export { PLACEMENT_KINDS };
