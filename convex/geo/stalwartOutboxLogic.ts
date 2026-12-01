/**
 * Stalwart `@aitown.tv` outbound queue — pure policy engine (US-003).
 *
 * Deterministic, side-effect-free rules for:
 * 1. Recipient normalization + validation (header-injection and multi-recipient safe).
 * 2. The automated deliverability brake: pause external sends when hard bounces
 *    exceed 3% or spam complaints exceed 0.1% (with a min sample size of 10).
 */

export const BOUNCE_BRAKE_MIN_SAMPLE = 10;
export const MAX_HARD_BOUNCE_RATE = 0.03;
export const MAX_COMPLAINT_RATE = 0.001;
export const MAX_EMAIL_CHARS = 254;
export const MAX_LOCAL_PART_CHARS = 64;

export interface BounceBrakeInput {
  sentCount: number;
  hardBounceCount: number;
  complaintCount: number;
  /** Below this many sends the rate is noise, so the brake never trips. */
  minSampleSize?: number;
}

export interface BounceBrakeResult {
  tripped: boolean;
  /** null when safe; otherwise a short human-readable cause suitable for an operator alert. */
  reason: string | null;
  sentCount: number;
  hardBounceCount: number;
  complaintCount: number;
  hardBounceRate: number;
  complaintRate: number;
  minSampleSize: number;
  /** False when the sample was too small to judge. */
  sampled: boolean;
}

export interface NormalizedRecipient {
  valid: boolean;
  email: string;
  localPart: string;
  domain: string;
  reasons: string[];
}

function sanitizeCount(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

/**
 * Pure bounce brake. Trips only once at least `minSampleSize` messages have been
 * sent, and only on a rate *above* the threshold (exactly 3% / 0.1% stays safe).
 */
export function evaluateBounceBrake(input: BounceBrakeInput): BounceBrakeResult {
  const minSampleSize = sanitizeCount(input.minSampleSize ?? BOUNCE_BRAKE_MIN_SAMPLE);
  const sentCount = sanitizeCount(input.sentCount);
  const hardBounceCount = Math.min(sanitizeCount(input.hardBounceCount), sentCount);
  const complaintCount = Math.min(sanitizeCount(input.complaintCount), sentCount);

  const hardBounceRate = sentCount > 0 ? hardBounceCount / sentCount : 0;
  const complaintRate = sentCount > 0 ? complaintCount / sentCount : 0;
  const sampled = sentCount >= minSampleSize;

  const reasons: string[] = [];
  if (sampled && hardBounceRate > MAX_HARD_BOUNCE_RATE) {
    reasons.push(
      `hard bounce rate ${(hardBounceRate * 100).toFixed(2)}% exceeds ${(
        MAX_HARD_BOUNCE_RATE * 100
      ).toFixed(0)}%`,
    );
  }
  if (sampled && complaintRate > MAX_COMPLAINT_RATE) {
    reasons.push(
      `complaint rate ${(complaintRate * 100).toFixed(2)}% exceeds ${(
        MAX_COMPLAINT_RATE * 100
      ).toFixed(1)}%`,
    );
  }

  return {
    tripped: reasons.length > 0,
    reason: reasons.length > 0 ? reasons.join('; ') : null,
    sentCount,
    hardBounceCount,
    complaintCount,
    hardBounceRate,
    complaintRate,
    minSampleSize,
    sampled,
  };
}

const LOCAL_PART_RE = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * Trim + lowercase an address and validate it. Rejects whitespace/CRLF
 * (header injection), commas/semicolons (multiple recipients), multiple `@`,
 * malformed domains, and over-long addresses.
 */
export function normalizeStalwartRecipient(email: string): NormalizedRecipient {
  const reasons: string[] = [];
  const raw = typeof email === 'string' ? email : '';
  const normalized = raw.trim().toLowerCase();

  if (normalized.length === 0) {
    reasons.push('recipient address is required');
  } else if (normalized.length > MAX_EMAIL_CHARS) {
    reasons.push(`recipient address exceeds ${MAX_EMAIL_CHARS} characters`);
  }
  if (/[\s\u0000-\u001f\u007f]/.test(normalized)) {
    reasons.push('recipient address contains whitespace or control characters');
  }
  if (/[,;]/.test(normalized)) {
    reasons.push('exactly one recipient address is allowed');
  }

  const parts = normalized.split('@');
  if (parts.length !== 2) {
    reasons.push("recipient address must contain exactly one '@'");
  }

  const localPart = parts[0] ?? '';
  const domain = parts[1] ?? '';

  if (parts.length === 2) {
    if (localPart.length === 0) {
      reasons.push('recipient local part is required');
    } else if (localPart.length > MAX_LOCAL_PART_CHARS) {
      reasons.push(`recipient local part exceeds ${MAX_LOCAL_PART_CHARS} characters`);
    } else if (!LOCAL_PART_RE.test(localPart)) {
      reasons.push('recipient local part is malformed');
    }

    const labels = domain.split('.');
    const tld = labels[labels.length - 1] ?? '';
    if (domain.length === 0) {
      reasons.push('recipient domain is required');
    } else if (labels.length < 2) {
      reasons.push('recipient domain must include a dot');
    } else if (!labels.every((label) => DOMAIN_LABEL_RE.test(label))) {
      reasons.push('recipient domain is malformed');
    } else if (!/^[a-z]{2,}$/.test(tld)) {
      reasons.push('recipient top-level domain is malformed');
    }
  }

  return {
    valid: reasons.length === 0,
    email: normalized,
    localPart: reasons.length === 0 ? localPart : '',
    domain: reasons.length === 0 ? domain : '',
    reasons,
  };
}
