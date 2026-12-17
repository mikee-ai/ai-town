/**
 * Pure 21-Day Organic Gmail Warmup State Machine & Auto-Quarantine Classifier.
 *
 * Ensures newly home-sealed Gmail accounts ramp naturally over 21 days instead of
 * bursting outbound mail on Day 1, and immediately quarantines any account that hits
 * a Google challenge or IP/geo drift error.
 */

const DAY_MS = 86_400_000;

export type WarmupStageName =
  | 'quarantined'
  | 'passive_observe'
  | 'allowlist_replies'
  | 'local_ramp'
  | 'steady_ramp'
  | 'ready_to_graduate'
  | 'active';

export interface GmailWarmupPlanView {
  stage: WarmupStageName;
  dayNumber: number;
  totalWarmupDays: number;
  maxOutboundPerDay: number;
  requireAllowlist: boolean;
  allowInboxPoll: boolean;
  shouldGraduate: boolean;
  guidance: string;
}

export function evaluateGmailWarmupStage(opts: {
  warmupStatus: string;
  signupCompletedAt?: number;
  createdAt?: number;
  challengeCount?: number;
  nowMs?: number;
}): GmailWarmupPlanView {
  const nowMs = opts.nowMs ?? Date.now();
  const status = (opts.warmupStatus || 'warming').toLowerCase();
  const anchorMs = opts.signupCompletedAt ?? opts.createdAt ?? nowMs;
  const dayNumber = Math.max(1, Math.floor((nowMs - anchorMs) / DAY_MS) + 1);
  const challenges = opts.challengeCount ?? 0;

  if (
    status === 'challenged' ||
    status === 'suspended' ||
    status === 'retired' ||
    status === 'unassigned'
  ) {
    return {
      stage: 'quarantined',
      dayNumber,
      totalWarmupDays: 21,
      maxOutboundPerDay: 0,
      requireAllowlist: true,
      allowInboxPoll: false,
      shouldGraduate: false,
      guidance: 'Account quarantined: resolve challenge on bound handset via scrcpy before resuming.',
    };
  }

  if (status === 'active') {
    return {
      stage: 'active',
      dayNumber,
      totalWarmupDays: 21,
      maxOutboundPerDay: 25,
      requireAllowlist: false,
      allowInboxPoll: true,
      shouldGraduate: false,
      guidance: 'Graduated active account (up to 25 outbound emails/day).',
    };
  }

  if (dayNumber <= 3) {
    return {
      stage: 'passive_observe',
      dayNumber,
      totalWarmupDays: 21,
      maxOutboundPerDay: 0,
      requireAllowlist: true,
      allowInboxPoll: true,
      shouldGraduate: false,
      guidance: 'Days 1-3: passive inbox read and handset browsing only (0 outbound emails/day).',
    };
  }

  if (dayNumber <= 7) {
    return {
      stage: 'allowlist_replies',
      dayNumber,
      totalWarmupDays: 21,
      maxOutboundPerDay: 2,
      requireAllowlist: true,
      allowInboxPoll: true,
      shouldGraduate: false,
      guidance: 'Days 4-7: up to 2 replies/day to allowlisted local contacts only.',
    };
  }

  if (dayNumber <= 14) {
    return {
      stage: 'local_ramp',
      dayNumber,
      totalWarmupDays: 21,
      maxOutboundPerDay: 5,
      requireAllowlist: false,
      allowInboxPoll: true,
      shouldGraduate: false,
      guidance: 'Days 8-14: up to 5 natural local emails/day.',
    };
  }

  if (dayNumber <= 21) {
    return {
      stage: 'steady_ramp',
      dayNumber,
      totalWarmupDays: 21,
      maxOutboundPerDay: 12,
      requireAllowlist: false,
      allowInboxPoll: true,
      shouldGraduate: false,
      guidance: 'Days 15-21: up to 12 emails/day; ready to graduate on Day 22.',
    };
  }

  return {
    stage: 'ready_to_graduate',
    dayNumber,
    totalWarmupDays: 21,
    maxOutboundPerDay: 25,
    requireAllowlist: false,
    allowInboxPoll: true,
    shouldGraduate: challenges === 0,
    guidance:
      challenges === 0
        ? 'Day 22+: eligible to graduate to active.'
        : 'Day 22+: resolve prior challenges before graduating to active.',
  };
}

export function isQuarantineTriggerError(errorMessage: string): boolean {
  if (!errorMessage) return false;
  return /\b535\b|webloginrequired|application-specific password|authentication failed|blocked_ip_mismatch|blocked_geo_drift|immutable origin seal|outside signup subnet|outside sticky/i.test(
    errorMessage,
  );
}
