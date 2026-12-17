import { v } from 'convex/values';
import { mutation, query, type DatabaseReader, type DatabaseWriter } from '../_generated/server';
import {
  ESIM_STATUSES,
  GMAIL_WARMUP_STATUSES,
  constantTimeEqual,
  generateTotpCode,
  maskEmail,
  maskIccid,
  maskLpaUri,
  maskPhone,
  normalizeAppPassword,
  normalizeEid,
  normalizeGmailAddress,
  normalizeIccid,
  normalizeNanpPhone,
  normalizeTotpSecret,
  parseOrBuildLpa,
  redactAuditDetails,
  validateCarrier,
  type EsimStatus,
  type GmailWarmupStatus,
} from './identityVault';
import { computeLiveGpsFix } from './locationHistoryLogic';
import {
  maskIpAddress,
  maskProxyEndpoint,
  parseSocks5Endpoint,
  resolveCarrierTelephony,
  sanitizeSlotIdentifier,
} from './androidDevicesLogic';
import { formatAdminDeviceView } from './androidDevices';
import { easternMinute } from './sim';
import { decryptVaultSecret, encryptVaultSecret } from './vaultCrypto';
import { MAX_CONCURRENT_COMPUTERS, preserveMarkdownSecrets } from './characterComputersLogic';
import { stalwartOutboxHandlers } from './stalwartOutbox';
import { deliverabilityHandlers } from './deliverability';
import { llmTelemetryHandlers } from './llmTelemetry';

/**
 * AI Town · Carolinas - Character Identity Vault & Admin Backend.
 *
 * Connects each of the 1,620 residents to:
 *   1. A real MNO/MVNO eSIM (`characterEsims`: NANP E.164 mobile line, ICCID,
 *      GSMA `LPA:1$` activation URI, SM-DP+ host, matching ID, device slot, refill window).
 *   2. A real Google / Gmail account (`characterGmails`: email, canonical inbox key,
 *      password, 16-char app password, RFC 6238 Base32 TOTP seed, recovery email/phone,
 *      OAuth refresh token, warmup/challenge telemetry).
 *
 * Public isolation guarantee:
 *   `watchChannel`, `hub`, and `channelsChunk` only read `townsfolk`. Sensitive credentials
 *   and unmasked PII live exclusively in `characterEsims` and `characterGmails`, gated by
 *   constant-time `ADMIN_TOKEN` verification on every read and write.
 */

const DAY_MS = 86_400_000;

const profilePatch = v.object({
  contactEmail: v.optional(v.string()),
  phone: v.optional(v.string()),
  googleEmail: v.optional(v.string()),
  googleAttached: v.optional(v.boolean()),
  googleCalendarId: v.optional(v.string()),
  website: v.optional(v.string()),
  adminNotes: v.optional(v.string()),
  socials: v.optional(
    v.array(v.object({ network: v.string(), handle: v.string(), url: v.optional(v.string()) })),
  ),
  persona: v.optional(
    v.object({
      characterfile: v.object({
        bio: v.array(v.string()),
        lore: v.array(v.string()),
        knowledge: v.array(v.string()),
        style: v.object({ all: v.array(v.string()), chat: v.array(v.string()) }),
        secrets: v.array(v.string()),
      }),
      protocolMarkdown: v.string(),
      bigFive: v.object({
        openness: v.number(),
        conscientiousness: v.number(),
        extraversion: v.number(),
        agreeableness: v.number(),
        neuroticism: v.number(),
      }),
      aspects: v.array(v.object({ name: v.string(), score: v.number() })),
      revisions: v.array(v.object({ at: v.number(), note: v.string() })),
      generatedAt: v.number(),
      generatedBy: v.string(),
    }),
  ),
});

export function requireAdminToken(token: string, expectedOverride?: string): void {
  const expected = expectedOverride !== undefined ? expectedOverride : process.env.ADMIN_TOKEN;
  if (!expected) {
    throw new Error(
      'No ADMIN_TOKEN set on this deployment. Run: npx convex env set ADMIN_TOKEN <secret>',
    );
  }
  if (!constantTimeEqual(token, expected)) {
    throw new Error('Admin token rejected');
  }
}

type CharacterLocator = {
  channelNumber?: number;
  hubSlug?: string;
  idx?: number;
};

function charKey(hubSlug: string, idx: number): string {
  return `${hubSlug}:${idx}`;
}

function cleanOptionalText(raw: string | undefined, max = 240): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().slice(0, max);
  return trimmed || undefined;
}

function parseEsimStatus(raw: string | undefined, fallback: EsimStatus): EsimStatus {
  if (!raw) return fallback;
  const normalized = raw.trim().toLowerCase() as EsimStatus;
  if (!(ESIM_STATUSES as readonly string[]).includes(normalized)) {
    throw new Error(`Invalid eSIM status "${raw}". Expected one of: ${ESIM_STATUSES.join(', ')}`);
  }
  return normalized;
}

function parseGmailStatus(raw: string | undefined, fallback: GmailWarmupStatus): GmailWarmupStatus {
  if (!raw) return fallback;
  const normalized = raw.trim().toLowerCase() as GmailWarmupStatus;
  if (!(GMAIL_WARMUP_STATUSES as readonly string[]).includes(normalized)) {
    throw new Error(
      `Invalid Gmail warmupStatus "${raw}". Expected one of: ${GMAIL_WARMUP_STATUSES.join(', ')}`,
    );
  }
  return normalized;
}

function isEsimBound(doc: any): boolean {
  return (
    Boolean(doc) &&
    doc.hubSlug !== undefined &&
    doc.idx !== undefined &&
    doc.status !== 'unassigned' &&
    doc.status !== 'retired' &&
    doc.status !== 'recycled'
  );
}

function isGmailBound(doc: any): boolean {
  return (
    Boolean(doc) &&
    doc.hubSlug !== undefined &&
    doc.idx !== undefined &&
    doc.warmupStatus !== 'unassigned' &&
    doc.warmupStatus !== 'retired'
  );
}

function isEsimRecycleRisk(doc: any, nowMs: number): boolean {
  if (!isEsimBound(doc)) return false;
  if (typeof doc.nextRefillAt === 'number' && doc.nextRefillAt <= nowMs + 7 * DAY_MS) {
    return true;
  }
  if (typeof doc.lastActivityAt === 'number' && nowMs - doc.lastActivityAt >= 80 * DAY_MS) {
    return true;
  }
  return false;
}

function needsAttention(
  esim: any | undefined,
  gmail: any | undefined,
  nowMs: number,
  dev?: any,
): boolean {
  if (dev && String(dev.lockComplianceStatus ?? '').startsWith('blocked_')) {
    return true;
  }
  if (esim && (esim.status === 'suspended' || isEsimRecycleRisk(esim, nowMs))) {
    return true;
  }
  if (
    gmail &&
    (gmail.warmupStatus === 'challenged' ||
      gmail.warmupStatus === 'suspended' ||
      (typeof gmail.challengeCount === 'number' && gmail.challengeCount > 0))
  ) {
    return true;
  }
  return false;
}

function isDeviceConfigured(dev: any): boolean {
  if (!dev) return false;
  const chPad = String(dev.channelNumber ?? 0).padStart(4, '0');
  const defaultModemSlot = `modem-ch${chPad}`;
  return Boolean(
    dev.pinnedExitIp ||
      dev.stickyIpCidr ||
      dev.proxyEndpoint ||
      dev.lastObservedIp ||
      (dev.lockComplianceStatus && dev.lockComplianceStatus !== 'pending_egress') ||
      (dev.powerState && dev.powerState !== 'hibernated') ||
      (dev.runtimeKind && dev.runtimeKind !== 'redroid_arm64') ||
      (dev.egressMode && dev.egressMode !== 'lte_modem_netns') ||
      (dev.modemSlot && dev.modemSlot !== defaultModemSlot),
  );
}

function formatCharacterListDevice(dev: any) {
  if (!dev) return null;
  return {
    deviceId: dev.deviceId as string,
    lockComplianceStatus: dev.lockComplianceStatus as string,
    powerState: dev.powerState as string,
    maskedPinnedExitIp: maskIpAddress(dev.pinnedExitIp),
  };
}

export interface EsimView {
  _id: string;
  hubSlug: string | undefined;
  idx: number | undefined;
  channelNumber: number | undefined;
  carrier: string;
  maskedPhone: string;
  maskedIccid: string | undefined;
  maskedLpaUri: string | undefined;
  smdpAddress: string | undefined;
  hasActivationCode: boolean;
  hasConfirmationCode: boolean;
  deviceId: string | undefined;
  planName: string | undefined;
  status: EsimStatus;
  refillIntervalDays: number | undefined;
  nextRefillAt: number | undefined;
  lastActivityAt: number | undefined;
  activatedAt: number | undefined;
  notes: string | undefined;
  updatedAt: number;
  phoneNumber?: string;
  iccid?: string;
  matchingId?: string;
  lpaUri?: string;
  confirmationCode?: string;
  eid?: string;
}

export function formatEsimView(doc: any, includeSecrets = false): EsimView | null {
  if (!doc) return null;
  const base: EsimView = {
    _id: String(doc._id),
    hubSlug: doc.hubSlug as string | undefined,
    idx: doc.idx as number | undefined,
    channelNumber: doc.channelNumber as number | undefined,
    carrier: doc.carrier as string,
    maskedPhone: maskPhone(doc.phoneNumber) ?? '',
    maskedIccid: maskIccid(doc.iccid),
    maskedLpaUri: maskLpaUri(doc.lpaUri),
    smdpAddress: doc.smdpAddress as string | undefined,
    hasActivationCode: Boolean(doc.lpaUri || (doc.smdpAddress && doc.matchingId)),
    hasConfirmationCode: Boolean(doc.confirmationCode),
    deviceId: doc.deviceId as string | undefined,
    planName: doc.planName as string | undefined,
    status: doc.status as EsimStatus,
    refillIntervalDays: doc.refillIntervalDays as number | undefined,
    nextRefillAt: doc.nextRefillAt as number | undefined,
    lastActivityAt: doc.lastActivityAt as number | undefined,
    activatedAt: doc.activatedAt as number | undefined,
    notes: doc.notes as string | undefined,
    updatedAt: doc.updatedAt as number,
  };
  if (!includeSecrets) return base;
  return {
    ...base,
    phoneNumber: doc.phoneNumber as string,
    iccid: doc.iccid as string | undefined,
    matchingId: doc.matchingId as string | undefined,
    lpaUri: doc.lpaUri as string | undefined,
    confirmationCode: doc.confirmationCode as string | undefined,
    eid: doc.eid as string | undefined,
  };
}

export interface GmailView {
  _id: string;
  hubSlug: string | undefined;
  idx: number | undefined;
  channelNumber: number | undefined;
  email: string;
  maskedEmail: string;
  inboxKey: string;
  hasPassword: boolean;
  hasAppPassword: boolean;
  hasTotpSecret: boolean;
  hasOauthRefreshToken: boolean;
  maskedRecoveryEmail: string | undefined;
  maskedRecoveryPhone: string | undefined;
  oauthScopes: string[] | undefined;
  localGuideLevel: number | undefined;
  warmupStatus: GmailWarmupStatus;
  challengeCount: number;
  maskedProxyEndpoint: string | undefined;
  deviceId: string | undefined;
  lastVerifiedAt: number | undefined;
  verificationState: string | undefined;
  lastInboxPollAt: number | undefined;
  lastInboxPollStatus: string | undefined;
  signupState?: string;
  signupHomeLat?: number;
  signupHomeLng?: number;
  signupHomeAddress?: string;
  signupHubSlug?: string;
  signupCity?: string;
  signupRegionState?: string;
  signupTimezone?: string;
  maskedSignupExitIp?: string;
  signupStickyCidr?: string;
  signupAsn?: string;
  signupDeviceId?: string;
  signupCompletedAt?: number;
  notes: string | undefined;
  updatedAt: number;
  proxyEndpoint?: string;
  signupExitIp?: string;
  password?: string;
  appPassword?: string;
  totpSecret?: string;
  recoveryEmail?: string;
  recoveryPhone?: string;
  oauthRefreshToken?: string;
}

export function formatGmailView(doc: any, includeSecrets = false): GmailView | null {
  if (!doc) return null;
  const base = {
    _id: String(doc._id),
    hubSlug: doc.hubSlug as string | undefined,
    idx: doc.idx as number | undefined,
    channelNumber: doc.channelNumber as number | undefined,
    email: doc.email as string,
    maskedEmail: maskEmail(doc.email) ?? '',
    inboxKey: doc.inboxKey as string,
    hasPassword: Boolean(doc.password),
    hasAppPassword: Boolean(doc.appPassword),
    hasTotpSecret: Boolean(doc.totpSecret),
    hasOauthRefreshToken: Boolean(doc.oauthRefreshToken),
    maskedRecoveryEmail: maskEmail(doc.recoveryEmail),
    maskedRecoveryPhone: maskPhone(doc.recoveryPhone),
    oauthScopes: doc.oauthScopes as string[] | undefined,
    localGuideLevel: doc.localGuideLevel as number | undefined,
    warmupStatus: doc.warmupStatus as GmailWarmupStatus,
    challengeCount: doc.challengeCount as number,
    maskedProxyEndpoint: maskProxyEndpoint(doc.proxyEndpoint),
    deviceId: doc.deviceId as string | undefined,
    lastVerifiedAt: doc.lastVerifiedAt as number | undefined,
    verificationState: doc.verificationState as string | undefined,
    lastInboxPollAt: doc.lastInboxPollAt as number | undefined,
    lastInboxPollStatus: doc.lastInboxPollStatus as string | undefined,
    signupState: doc.signupState as string | undefined,
    signupHomeLat: doc.signupHomeLat as number | undefined,
    signupHomeLng: doc.signupHomeLng as number | undefined,
    signupHomeAddress: doc.signupHomeAddress as string | undefined,
    signupHubSlug: doc.signupHubSlug as string | undefined,
    signupCity: doc.signupCity as string | undefined,
    signupRegionState: doc.signupRegionState as string | undefined,
    signupTimezone: doc.signupTimezone as string | undefined,
    maskedSignupExitIp: maskIpAddress(doc.signupExitIp),
    signupStickyCidr: doc.signupStickyCidr as string | undefined,
    signupAsn: doc.signupAsn as string | undefined,
    signupDeviceId: doc.signupDeviceId as string | undefined,
    signupCompletedAt: doc.signupCompletedAt as number | undefined,
    notes: doc.notes as string | undefined,
    updatedAt: doc.updatedAt as number,
  };
  if (!includeSecrets) return base;
  return {
    ...base,
    proxyEndpoint: doc.proxyEndpoint as string | undefined,
    signupExitIp: doc.signupExitIp as string | undefined,
    password: doc.password as string | undefined,
    appPassword: doc.appPassword as string | undefined,
    totpSecret: doc.totpSecret as string | undefined,
    recoveryEmail: doc.recoveryEmail as string | undefined,
    recoveryPhone: doc.recoveryPhone as string | undefined,
    oauthRefreshToken: doc.oauthRefreshToken as string | undefined,
  };
}

export async function decryptGmailSecrets(doc: any): Promise<any> {
  if (!doc) return doc;
  const [password, appPassword, totpSecret, oauthRefreshToken] = await Promise.all([
    decryptVaultSecret(doc.password),
    decryptVaultSecret(doc.appPassword),
    decryptVaultSecret(doc.totpSecret),
    decryptVaultSecret(doc.oauthRefreshToken),
  ]);
  return {
    ...doc,
    password,
    appPassword,
    totpSecret,
    oauthRefreshToken,
  };
}

function formatCharacterSummary(resident: any, hub?: any, simMin?: number) {
  const liveFix =
    hub && Array.isArray(hub.places) && Array.isArray(hub.legs) && simMin !== undefined
      ? computeLiveGpsFix(resident, hub, simMin)
      : null;
  return {
    _id: String(resident._id),
    channelNumber: resident.channelNumber as number | undefined,
    hubSlug: resident.hubSlug as string,
    hubName: resident.hubName as string,
    idx: resident.idx as number,
    name: resident.name as string,
    age: resident.age as number,
    role: resident.role as string,
    workplace: resident.workplace as string,
    color: resident.color as string,
    avatar: resident.avatar as string,
    esimAttached: Boolean(resident.esimAttached),
    esimCarrier: resident.esimCarrier as string | undefined,
    esimMaskedPhone: resident.esimMaskedPhone as string | undefined,
    androidDeviceAttached: Boolean(resident.androidDeviceAttached),
    handsetModel: resident.handsetModel as string | undefined,
    googleAttached: Boolean(resident.googleAttached),
    locationHistoryAttached: Boolean(resident.locationHistoryAttached),
    lastGpsLat: liveFix?.lat ?? (resident.lastGpsLat as number | undefined) ?? (resident.homeLat as number),
    lastGpsLng: liveFix?.lng ?? (resident.lastGpsLng as number | undefined) ?? (resident.homeLng as number),
    lastGpsPlace: liveFix?.placeName ?? (resident.lastGpsPlace as string | undefined) ?? (resident.homeName as string),
    lastGpsAt: resident.lastGpsAt as number | undefined,
    profileUpdatedAt: resident.profileUpdatedAt as number | undefined,
  };
}

export async function resolveResident(db: DatabaseReader, loc: CharacterLocator) {
  if (loc.channelNumber !== undefined) {
    const ch = Math.floor(loc.channelNumber);
    const hit = await db
      .query('townsfolk')
      .withIndex('channel', (q) => q.eq('channelNumber', ch))
      .first();
    if (!hit) throw new Error(`Character not found for channel ${ch}`);
    return hit;
  }
  if (loc.hubSlug !== undefined && loc.idx !== undefined) {
    const idx = Math.floor(loc.idx);
    const hit = await db
      .query('townsfolk')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', loc.hubSlug!).eq('idx', idx))
      .unique();
    if (!hit) throw new Error(`Character not found for ${loc.hubSlug}#${idx}`);
    return hit;
  }
  throw new Error('Provide either channelNumber or both hubSlug and idx to select a character');
}

export async function writeAudit(
  db: DatabaseWriter,
  entry: {
    action: string;
    actor?: string;
    hubSlug?: string;
    idx?: number;
    channelNumber?: number;
    characterName?: string;
    details: Record<string, unknown>;
    nowMs: number;
  },
) {
  await db.insert('adminAuditLog', {
    action: entry.action,
    actor: entry.actor ?? 'admin',
    hubSlug: entry.hubSlug,
    idx: entry.idx,
    channelNumber: entry.channelNumber,
    characterName: entry.characterName,
    details: redactAuditDetails(entry.details),
    createdAt: entry.nowMs,
  });
}

async function resetDetachedEsimOnDevice(
  db: DatabaseWriter,
  hubSlug: string,
  idx: number,
  fallbackChNum: number | undefined,
  actor: string | undefined,
  nowMs: number,
): Promise<void> {
  const dev = await db
    .query('characterDevices')
    .withIndex('character', (q) => q.eq('hubSlug', hubSlug).eq('idx', idx))
    .first();
  if (!dev) return;
  const charGmails = await db
    .query('characterGmails')
    .withIndex('character', (q) => q.eq('hubSlug', hubSlug).eq('idx', idx))
    .collect();
  const sealedGmail = charGmails.find((g) => g.signupState === 'sealed');
  const defaultTel = resolveCarrierTelephony(undefined);
  const chPad = String(dev.channelNumber ?? fallbackChNum ?? 1).padStart(4, '0');
  await db.patch(dev._id, {
    mccMnc: defaultTel.mccMnc,
    simOperatorName: defaultTel.operatorAlpha,
    expectedAsn: sealedGmail?.signupAsn ?? defaultTel.defaultAsn,
    modemSlot: `modem-ch${chPad}`,
    updatedAt: nowMs,
    updatedBy: actor ?? 'admin',
  });
}

async function resetDetachedGmailOnDevice(
  db: DatabaseWriter,
  hubSlug: string,
  idx: number,
  detachedProxyEndpoints: Array<string | undefined>,
  actor: string | undefined,
  nowMs: number,
): Promise<void> {
  const matchingSet = new Set(
    detachedProxyEndpoints.map((p) => p?.trim()).filter((p): p is string => Boolean(p)),
  );
  if (!matchingSet.size) return;
  const dev = await db
    .query('characterDevices')
    .withIndex('character', (q) => q.eq('hubSlug', hubSlug).eq('idx', idx))
    .first();
  if (!dev || !dev.proxyEndpoint || !matchingSet.has(dev.proxyEndpoint.trim())) return;
  await db.patch(dev._id, {
    proxyEndpoint: undefined,
    egressMode: dev.egressMode === 'socks5_tun2socks' ? 'lte_modem_netns' : dev.egressMode,
    updatedAt: nowMs,
    updatedBy: actor ?? 'admin',
  });
}

async function detachPreviousCharacterEsim(
  db: DatabaseWriter,
  esimDoc: any,
  nowMs: number,
): Promise<void> {
  if (esimDoc.hubSlug === undefined || esimDoc.idx === undefined) return;
  const prevResident = await db
    .query('townsfolk')
    .withIndex('hubIdx', (q) => q.eq('hubSlug', esimDoc.hubSlug).eq('idx', esimDoc.idx))
    .unique();
  if (prevResident) {
    await db.patch(prevResident._id, {
      esimAttached: false,
      profileUpdatedAt: nowMs,
      profileUpdatedBy: 'admin',
    });
  }
  await resetDetachedEsimOnDevice(
    db,
    esimDoc.hubSlug,
    esimDoc.idx,
    prevResident?.channelNumber ?? esimDoc.channelNumber,
    'admin',
    nowMs,
  );
}

async function detachPreviousCharacterGmail(
  db: DatabaseWriter,
  gmailDoc: any,
  nowMs: number,
): Promise<void> {
  if (gmailDoc.hubSlug === undefined || gmailDoc.idx === undefined) return;
  const prevResident = await db
    .query('townsfolk')
    .withIndex('hubIdx', (q) => q.eq('hubSlug', gmailDoc.hubSlug).eq('idx', gmailDoc.idx))
    .unique();
  if (prevResident) {
    await db.patch(prevResident._id, {
      googleAttached: false,
      profileUpdatedAt: nowMs,
      profileUpdatedBy: 'admin',
    });
  }
  await resetDetachedGmailOnDevice(
    db,
    gmailDoc.hubSlug,
    gmailDoc.idx,
    [gmailDoc.proxyEndpoint],
    'admin',
    nowMs,
  );
}

function computeGmailVerificationState(doc: {
  password?: string;
  appPassword?: string;
  totpSecret?: string;
  oauthRefreshToken?: string;
}): string {
  const hasTotp = Boolean(doc.totpSecret);
  const hasSecretAuth = Boolean(doc.appPassword || doc.password || doc.oauthRefreshToken);
  if (hasTotp && hasSecretAuth) return 'totp_and_auth_ready';
  if (doc.oauthRefreshToken) return 'oauth_ready';
  if (doc.appPassword) return 'app_password_ready';
  if (doc.password) return 'password_only';
  return 'address_only';
}

export const adminHandlers = {
  async overview(db: DatabaseReader, nowMs: number = Date.now()) {
    const [
      hubs,
      esims,
      gmails,
      pendingReplies,
      allDevices,
      openAlerts,
      allComputers,
      queuedJobs,
      claimedJobs,
      runningJobs,
      completedJobs,
      failedJobs,
      cancelledJobs,
      stalwartHealth,
      pendingStalwartMirrors,
      presenceDrafts,
      deliverabilitySummary,
      llmSummary,
    ] = await Promise.all([
      db.query('hubs').collect(),
      db.query('characterEsims').collect(),
      db.query('characterGmails').collect(),
      db
        .query('characterComms')
        .withIndex('statusTime', (q) => q.eq('status', 'pending_approval'))
        .collect(),
      db.query('characterDevices').collect(),
      db
        .query('operatorAlerts')
        .withIndex('statusTime', (q) => q.eq('status', 'open'))
        .collect(),
      db.query('characterComputers').collect(),
      db.query('characterComputerJobs').withIndex('status', (q) => q.eq('status', 'queued')).collect(),
      db.query('characterComputerJobs').withIndex('status', (q) => q.eq('status', 'claimed')).collect(),
      db.query('characterComputerJobs').withIndex('status', (q) => q.eq('status', 'running')).collect(),
      db.query('characterComputerJobs').withIndex('status', (q) => q.eq('status', 'completed')).collect(),
      db.query('characterComputerJobs').withIndex('status', (q) => q.eq('status', 'failed')).collect(),
      db.query('characterComputerJobs').withIndex('status', (q) => q.eq('status', 'cancelled')).collect(),
      stalwartOutboxHandlers.getStalwartHealth(db),
      db
        .query('characterComms')
        .withIndex('mirrorStatus', (q) =>
          q.eq('direction', 'inbound').eq('mirrorStatus', 'pending'),
        )
        .take(500),
      db.query('groundedPresenceDrafts').collect(),
      deliverabilityHandlers.getDeliverabilitySummary(db, { sinceMs: nowMs - 30 * DAY_MS }),
      llmTelemetryHandlers.getSummary(db, { windowMs: DAY_MS, nowMs }),
    ]);

    let ipGeoLockedCount = 0;
    let blockedDevicesCount = 0;
    for (const d of allDevices) {
      if (d.lockComplianceStatus === 'verified_locked') ipGeoLockedCount++;
      else if (String(d.lockComplianceStatus ?? '').startsWith('blocked_')) blockedDevicesCount++;
    }

    const sortedHubs = [...hubs].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const totalCharacters = sortedHubs.reduce((sum, h) => sum + (h.agentCount ?? 0), 0);

    const esimSet = new Set<string>();
    const gmailSet = new Set<string>();
    const esimByHub = new Map<string, Set<string>>();
    const gmailByHub = new Map<string, Set<string>>();

    let esimPoolUnassigned = 0;
    let recycleRiskEsims = 0;
    for (const e of esims) {
      if (e.hubSlug === undefined || e.status === 'unassigned') {
        if (e.status === 'unassigned') esimPoolUnassigned++;
        continue;
      }
      if (isEsimBound(e)) {
        const key = charKey(e.hubSlug, e.idx!);
        esimSet.add(key);
        if (!esimByHub.has(e.hubSlug)) esimByHub.set(e.hubSlug, new Set());
        esimByHub.get(e.hubSlug)!.add(key);
        if (isEsimRecycleRisk(e, nowMs)) recycleRiskEsims++;
      }
    }

    let gmailPoolUnassigned = 0;
    let challengedGmails = 0;
    for (const g of gmails) {
      if (g.hubSlug === undefined || g.warmupStatus === 'unassigned') {
        if (g.warmupStatus === 'unassigned') gmailPoolUnassigned++;
        continue;
      }
      if (isGmailBound(g)) {
        const key = charKey(g.hubSlug, g.idx!);
        gmailSet.add(key);
        if (!gmailByHub.has(g.hubSlug)) gmailByHub.set(g.hubSlug, new Set());
        gmailByHub.get(g.hubSlug)!.add(key);
        if (
          g.warmupStatus === 'challenged' ||
          g.warmupStatus === 'suspended' ||
          g.challengeCount > 0
        ) {
          challengedGmails++;
        }
      }
    }

    let fullyConnected = 0;
    for (const key of esimSet) {
      if (gmailSet.has(key)) fullyConnected++;
    }

    const byHub = sortedHubs.map((h) => {
      const hEsims = esimByHub.get(h.slug) ?? new Set<string>();
      const hGmails = gmailByHub.get(h.slug) ?? new Set<string>();
      let hFull = 0;
      for (const k of hEsims) {
        if (hGmails.has(k)) hFull++;
      }
      const hLocHist = h.locationHistoryCount ?? 0;
      const hCal = h.calendarCount ?? 0;
      const hDev = h.deviceCount ?? 0;
      return {
        slug: h.slug,
        name: h.name,
        city: h.city,
        state: h.state,
        total: h.agentCount ?? 0,
        esimConnected: hEsims.size,
        gmailConnected: hGmails.size,
        fullyConnected: hFull,
        locationHistoryConnected: hLocHist,
        calendarConnected: hCal,
        androidDevicesConnected: hDev,
      };
    });

    const locationHistoryConnected = byHub.reduce(
      (sum, h) => sum + h.locationHistoryConnected,
      0,
    );
    const calendarConnected = byHub.reduce((sum, h) => sum + h.calendarConnected, 0);
    const androidDevicesConnected = byHub.reduce(
      (sum, h) => sum + h.androidDevicesConnected,
      0,
    );

    const bySeverity: Record<string, number> = {};
    const byCategory: Record<string, number> = {};
    for (const a of openAlerts as any[]) {
      const sev = String(a.severity ?? 'medium').toLowerCase();
      bySeverity[sev] = (bySeverity[sev] ?? 0) + 1;
      const cat = String(a.category ?? 'unknown');
      byCategory[cat] = (byCategory[cat] ?? 0) + 1;
    }
    const highCount = bySeverity.high ?? 0;
    const mediumCount = bySeverity.medium ?? 0;
    const criticalCount = (bySeverity.critical ?? 0) + highCount;

    let idleComputers = 0;
    let runningComputers = 0;
    let pausedComputers = 0;
    let quarantinedComputers = 0;
    for (const c of allComputers as any[]) {
      const st = String(c.status ?? 'idle').toLowerCase();
      if (st === 'running') runningComputers++;
      else if (st === 'paused') pausedComputers++;
      else if (st === 'quarantined') quarantinedComputers++;
      else idleComputers++;
    }
    const jobsSummary = {
      queued: queuedJobs.length,
      claimed: claimedJobs.length,
      running: runningJobs.length,
      completed: completedJobs.length,
      failed: failedJobs.length,
      cancelled: cancelledJobs.length,
    };
    const activeJobs = jobsSummary.claimed + jobsSummary.running;

    const stalwartQueue = {
      queued: stalwartHealth.queue.queued,
      claimed: stalwartHealth.queue.claimed,
      sent: stalwartHealth.queue.sent,
      bounced: stalwartHealth.queue.bounced,
      complained: stalwartHealth.queue.complained,
      failed: stalwartHealth.queue.failed,
      cancelled: stalwartHealth.queue.cancelled,
    };

    let approveDraft = 0;
    let delayDraft = 0;
    let rewriteDraft = 0;
    let skipDraft = 0;
    let passedCount = 0;
    let pending = 0;
    let approved = 0;
    let rejected = 0;
    let pendingOperatorReview = 0;
    for (const d of presenceDrafts as any[]) {
      if (d.decision === 'approve_draft') approveDraft++;
      else if (d.decision === 'delay') delayDraft++;
      else if (d.decision === 'rewrite') rewriteDraft++;
      else if (d.decision === 'skip') skipDraft++;
      if (d.passed) passedCount++;
      const opStatus = d.operatorStatus ?? 'pending';
      if (opStatus === 'approved') approved++;
      else if (opStatus === 'rejected') rejected++;
      else pending++;
      if ((d.passed || d.decision === 'approve_draft') && opStatus === 'pending') {
        pendingOperatorReview++;
      }
    }

    return {
      totalCharacters,
      esimConnected: esimSet.size,
      gmailConnected: gmailSet.size,
      fullyConnected,
      locationHistoryConnected,
      calendarConnected,
      androidDevicesConnected,
      ipGeoLockedCount,
      blockedDevicesCount,
      pendingRepliesCount: pendingReplies.length,
      esimPoolUnassigned,
      gmailPoolUnassigned,
      challengedGmails,
      recycleRiskEsims,
      byHub,
      alerts: {
        openCount: openAlerts.length,
        criticalCount,
        highCount,
        mediumCount,
        bySeverity,
        byCategory,
      },
      computers: {
        totalComputers: allComputers.length,
        provisioned: allComputers.length,
        idle: idleComputers,
        running: runningComputers,
        paused: pausedComputers,
        quarantined: quarantinedComputers,
        maxConcurrent: MAX_CONCURRENT_COMPUTERS,
        activeRunning: activeJobs,
        activeJobs,
        queued: jobsSummary.queued,
        claimed: jobsSummary.claimed,
        completed: jobsSummary.completed,
        failed: jobsSummary.failed,
        cancelled: jobsSummary.cancelled,
        jobs: jobsSummary,
      },
      stalwart: {
        tripped: stalwartHealth.tripped,
        reason: stalwartHealth.reason,
        ...stalwartQueue,
        mirrorPendingCount: pendingStalwartMirrors.length,
        queue: stalwartQueue,
        deliverability: stalwartHealth.deliverability,
      },
      groundedPresence: {
        totalDrafts: presenceDrafts.length,
        pending,
        approved,
        rejected,
        approveDraft,
        delay: delayDraft,
        rewrite: rewriteDraft,
        skip: skipDraft,
        passedCount,
        pendingReview: pendingOperatorReview,
        pendingOperatorReview,
      },
      deliverability: {
        reportCount: deliverabilitySummary.reportCount,
        dmarcReportCount: deliverabilitySummary.dmarcReportCount,
        tlsReportCount: deliverabilitySummary.tlsReportCount,
        totalMessages: deliverabilitySummary.totalMessages,
        spfPassRate: deliverabilitySummary.spfPassRate,
        dkimPassRate: deliverabilitySummary.dkimPassRate,
        dmarcPassRate: deliverabilitySummary.dmarcAlignedRate,
        dmarcAlignedRate: deliverabilitySummary.dmarcAlignedRate,
        tlsSessionCount: deliverabilitySummary.tlsSessionCount,
        tlsSuccessRate: deliverabilitySummary.tlsSuccessRate,
        healthGrade: deliverabilitySummary.healthGrade,
        reasons: deliverabilitySummary.reasons,
        hasData: deliverabilitySummary.hasData,
      },
      llmTelemetry: {
        windowMs: llmSummary.windowMs ?? DAY_MS,
        totalCalls: llmSummary.totalCalls,
        okCount: llmSummary.okCount,
        errorCount: llmSummary.errorCount,
        errorRate: llmSummary.errorRate,
        fallbackCount: llmSummary.fallbackCount,
        fallbackRate: llmSummary.fallbackRate,
        p50LatencyMs: llmSummary.p50LatencyMs,
        p95LatencyMs: llmSummary.p95LatencyMs,
        avgLatencyMs: llmSummary.avgLatencyMs,
        maxLatencyMs: llmSummary.maxLatencyMs,
        byTier: llmSummary.byTier,
        bySource: llmSummary.bySource,
        errorBreakdown: llmSummary.errorBreakdown,
        lastCallAt: llmSummary.lastCallAt,
      },
    };
  },

  async listCharacters(
    db: DatabaseReader,
    args: {
      hubSlug?: string;
      search?: string;
      filter?: string;
      limit?: number;
      offset?: number;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const limit = Math.min(Math.max(Math.floor(args.limit ?? 50), 1), 200);
    const offset = Math.max(Math.floor(args.offset ?? 0), 0);
    const filter = (args.filter ?? 'all').trim().toLowerCase();
    const qRaw = (args.search ?? '').trim().toLowerCase();

    const [esims, gmails, devices, hubs] = await Promise.all([
      db.query('characterEsims').collect(),
      db.query('characterGmails').collect(),
      db.query('characterDevices').collect(),
      db.query('hubs').collect(),
    ]);
    const hubBySlug = new Map(hubs.map((h) => [h.slug, h]));
    const simMin = easternMinute(nowMs);

    const esimByKey = new Map<string, any>();
    for (const e of esims) {
      if (isEsimBound(e)) {
        esimByKey.set(charKey(e.hubSlug!, e.idx!), e);
      }
    }
    const gmailByKey = new Map<string, any>();
    for (const g of gmails) {
      if (isGmailBound(g)) {
        gmailByKey.set(charKey(g.hubSlug!, g.idx!), g);
      }
    }
    const deviceByKey = new Map<string, any>();
    for (const d of devices) {
      if (d.hubSlug !== undefined && d.idx !== undefined) {
        deviceByKey.set(charKey(d.hubSlug, d.idx), d);
      }
    }

    // Fast path: unfiltered browse across all 15 hubs uses bounded channel-index window
    // so initial page load reads <= `limit` townsfolk docs instead of all 1,620.
    if (!args.hubSlug && !qRaw && filter === 'all') {
      const expectedTotal = hubs.reduce((sum, h) => sum + (h.agentCount ?? 0), 0);
      if (expectedTotal > 450) {
        const pageDocs = await db
          .query('townsfolk')
          .withIndex('channel', (q) => q.gte('channelNumber', offset + 1))
          .order('asc')
          .take(limit);
        return {
          total: expectedTotal,
          offset,
          limit,
          items: pageDocs.map((r) => {
            const key = charKey(r.hubSlug, r.idx);
            const esim = esimByKey.get(key);
            const gmail = gmailByKey.get(key);
            const dev = deviceByKey.get(key);
            return {
              character: formatCharacterSummary(r, hubBySlug.get(r.hubSlug), simMin),
              channelNumber: r.channelNumber,
              esim: formatEsimView(esim, false),
              gmail: formatGmailView(gmail, false),
              device: formatCharacterListDevice(dev),
              fullyConnected: Boolean(esim && gmail),
              attention: needsAttention(esim, gmail, nowMs, dev),
            };
          }),
        };
      }
    }

    let residents: any[];
    if (args.hubSlug) {
      residents = await db
        .query('townsfolk')
        .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug!))
        .collect();
    } else if (
      !qRaw &&
      (filter === 'fully_connected' ||
        filter === 'attention' ||
        filter === 'ip_locked' ||
        filter === 'blocked')
    ) {
      const candidateKeys = new Set<string>();
      if (filter === 'fully_connected') {
        for (const k of esimByKey.keys()) {
          if (gmailByKey.has(k)) candidateKeys.add(k);
        }
      } else if (filter === 'ip_locked') {
        for (const [k, d] of deviceByKey.entries()) {
          if (d.lockComplianceStatus === 'verified_locked') candidateKeys.add(k);
        }
      } else if (filter === 'blocked') {
        for (const [k, d] of deviceByKey.entries()) {
          if (String(d.lockComplianceStatus ?? '').startsWith('blocked_')) candidateKeys.add(k);
        }
      } else {
        for (const [k, e] of esimByKey.entries()) {
          if (needsAttention(e, gmailByKey.get(k), nowMs, deviceByKey.get(k))) candidateKeys.add(k);
        }
        for (const [k, g] of gmailByKey.entries()) {
          if (needsAttention(esimByKey.get(k), g, nowMs, deviceByKey.get(k))) candidateKeys.add(k);
        }
        for (const [k, d] of deviceByKey.entries()) {
          if (needsAttention(esimByKey.get(k), gmailByKey.get(k), nowMs, d)) candidateKeys.add(k);
        }
      }
      const docs = await Promise.all(
        [...candidateKeys].map((k) => {
          const [hubSlug, idxStr] = k.split(':');
          return db
            .query('townsfolk')
            .withIndex('hubIdx', (q) => q.eq('hubSlug', hubSlug).eq('idx', Number(idxStr)))
            .unique();
        }),
      );
      residents = docs.filter(Boolean);
    } else {
      residents = await db.query('townsfolk').withIndex('channel').order('asc').collect();
    }

    residents.sort((a, b) => (a.channelNumber ?? 999999) - (b.channelNumber ?? 999999));

    const matched: Array<{
      character: ReturnType<typeof formatCharacterSummary>;
      channelNumber: number | undefined;
      esim: ReturnType<typeof formatEsimView>;
      gmail: ReturnType<typeof formatGmailView>;
      device: ReturnType<typeof formatCharacterListDevice>;
      fullyConnected: boolean;
      attention: boolean;
    }> = [];

    const chExactMatch = qRaw.match(/^(?:ch\s*#?|#)(\d{1,4})$/i);
    const exactChNum = chExactMatch ? Number(chExactMatch[1]) : null;
    const qDigits = qRaw.replace(/\D+/g, '');

    for (const r of residents) {
      const key = charKey(r.hubSlug, r.idx);
      const esim = esimByKey.get(key);
      const gmail = gmailByKey.get(key);
      const dev = deviceByKey.get(key);
      const hasEsim = Boolean(esim);
      const hasGmail = Boolean(gmail);
      const full = hasEsim && hasGmail;
      const attn = needsAttention(esim, gmail, nowMs, dev);
      const lockStatus = String(dev?.lockComplianceStatus ?? 'pending_egress');

      if (filter === 'fully_connected' && !full) continue;
      if (filter === 'missing_esim' && hasEsim) continue;
      if (filter === 'missing_gmail' && hasGmail) continue;
      if (filter === 'unconnected' && (hasEsim || hasGmail)) continue;
      if (filter === 'attention' && !attn) continue;
      if (filter === 'ip_locked' && lockStatus !== 'verified_locked') continue;
      if (filter === 'ip_unlocked' && lockStatus !== 'pending_egress') continue;
      if (filter === 'blocked' && !lockStatus.startsWith('blocked_')) continue;

      if (qRaw) {
        if (exactChNum !== null) {
          if (r.channelNumber !== exactChNum) continue;
        } else {
          const chPadded = r.channelNumber ? String(r.channelNumber).padStart(4, '0') : '';
          const chPlain = r.channelNumber ? String(r.channelNumber) : '';
          const hay = [
            r.name,
            r.role,
            r.workplace,
            r.hubName,
            r.hubSlug,
            chPlain,
            `ch ${chPlain}`,
            `ch ${chPadded}`,
            esim?.carrier,
            esim?.deviceId,
            gmail?.email,
            gmail?.inboxKey,
            gmail?.deviceId,
            dev?.deviceId,
            dev?.modemSlot,
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          const phoneMatch =
            qDigits.length >= 3 &&
            ((esim?.phoneNumber && esim.phoneNumber.includes(qDigits)) ||
              (esim?.iccid && esim.iccid.includes(qDigits)));
          if (!hay.includes(qRaw) && !phoneMatch) continue;
        }
      }

      matched.push({
        character: formatCharacterSummary(r, hubBySlug.get(r.hubSlug), simMin),
        channelNumber: r.channelNumber,
        esim: formatEsimView(esim, false),
        gmail: formatGmailView(gmail, false),
        device: formatCharacterListDevice(dev),
        fullyConnected: full,
        attention: attn,
      });
    }

    return {
      total: matched.length,
      offset,
      limit,
      items: matched.slice(offset, offset + limit),
    };
  },

  async getCharacterConnection(
    db: DatabaseReader,
    args: CharacterLocator & { includeSecrets?: boolean; nowMs?: number },
  ) {
    const resident = await resolveResident(db, args);
    const includeSecrets = Boolean(args.includeSecrets);
    const nowMs = args.nowMs ?? Date.now();

    const [hub, esimRows, gmailRows, deviceDoc, auditRows] = await Promise.all([
      db
        .query('hubs')
        .withIndex('slug', (q) => q.eq('slug', resident.hubSlug))
        .unique(),
      db
        .query('characterEsims')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .collect(),
      db
        .query('characterGmails')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .collect(),
      db
        .query('characterDevices')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .first(),
      db
        .query('adminAuditLog')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .order('desc')
        .take(20),
    ]);

    const activeEsim = esimRows.find((e) => isEsimBound(e)) ?? esimRows[0] ?? null;
    const activeGmailRaw = gmailRows.find((g) => isGmailBound(g)) ?? gmailRows[0] ?? null;
    const activeGmail =
      includeSecrets && activeGmailRaw ? await decryptGmailSecrets(activeGmailRaw) : activeGmailRaw;

    let totp: { code: string; periodSeconds: number; remainingSeconds: number } | null = null;
    if (includeSecrets && activeGmail?.totpSecret) {
      totp = generateTotpCode(activeGmail.totpSecret, nowMs);
    }

    return {
      character: {
        ...formatCharacterSummary(resident, hub, easternMinute(nowMs)),
        bio: resident.bio,
        contactEmail: resident.contactEmail,
        phone: resident.phone,
        googleEmail: resident.googleEmail,
        googleAttached: Boolean(resident.googleAttached),
        googleCalendarId: resident.googleCalendarId,
        website: resident.website,
        socials: resident.socials ?? [],
        adminNotes: resident.adminNotes,
      },
      esim: formatEsimView(activeEsim, includeSecrets),
      gmail: formatGmailView(activeGmail, includeSecrets),
      device: formatAdminDeviceView(deviceDoc, includeSecrets),
      totp,
      auditLog: auditRows.map((a) => ({
        _id: String(a._id),
        action: a.action,
        actor: a.actor,
        details: a.details,
        createdAt: a.createdAt,
      })),
    };
  },

  async generateTotp(db: DatabaseReader, args: CharacterLocator & { nowMs?: number }) {
    const resident = await resolveResident(db, args);
    const gmailRows = await db
      .query('characterGmails')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .collect();
    const activeGmail = gmailRows.find((g) => isGmailBound(g)) ?? gmailRows[0];
    if (!activeGmail) {
      throw new Error(`No Gmail account connected to ${resident.name}`);
    }
    if (!activeGmail.totpSecret) {
      throw new Error(`No Base32 TOTP secret stored for ${activeGmail.email}`);
    }
    const plainTotpSecret = await decryptVaultSecret(activeGmail.totpSecret);
    if (!plainTotpSecret) {
      throw new Error(`No Base32 TOTP secret stored for ${activeGmail.email}`);
    }
    const totp = generateTotpCode(plainTotpSecret, args.nowMs ?? Date.now());
    return {
      channelNumber: resident.channelNumber,
      characterName: resident.name,
      email: activeGmail.email,
      ...totp,
    };
  },

  async connectEsim(
    db: DatabaseWriter,
    args: CharacterLocator & {
      carrier: string;
      phoneNumber: string;
      iccid?: string;
      lpaUri?: string;
      smdpAddress?: string;
      matchingId?: string;
      confirmationCode?: string;
      eid?: string;
      deviceId?: string;
      planName?: string;
      status?: string;
      refillIntervalDays?: number;
      nextRefillAt?: number;
      lastActivityAt?: number;
      notes?: string;
      reassign?: boolean;
      syncGmailRecoveryPhone?: boolean;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const resident = await resolveResident(db, args);
    const carrier = validateCarrier(args.carrier);
    const phoneNumber = normalizeNanpPhone(args.phoneNumber);
    const iccid = normalizeIccid(args.iccid);
    const eid = normalizeEid(args.eid);

    const hasLpaInput =
      (args.lpaUri !== undefined && args.lpaUri !== '') ||
      (args.smdpAddress !== undefined && args.smdpAddress !== '') ||
      (args.matchingId !== undefined && args.matchingId !== '');
    const parsedLpa = hasLpaInput
      ? parseOrBuildLpa({
          lpaUri: args.lpaUri,
          smdpAddress: args.smdpAddress,
          matchingId: args.matchingId,
        })
      : {};

    const desiredStatus = parseEsimStatus(args.status, 'active');
    if (desiredStatus === 'unassigned') {
      throw new Error('Use disconnectEsim to move a connected eSIM back to the unassigned pool');
    }

    // Check phone uniqueness
    const phoneHits = await db
      .query('characterEsims')
      .withIndex('phone', (q) => q.eq('phoneNumber', phoneNumber))
      .collect();
    for (const hit of phoneHits) {
      const sameChar = hit.hubSlug === resident.hubSlug && hit.idx === resident.idx;
      const inPool = hit.hubSlug === undefined || hit.status === 'unassigned';
      if (!sameChar && !inPool) {
        if (!args.reassign) {
          throw new Error(
            `Phone number ${maskPhone(phoneNumber)} is already connected to CH ${hit.channelNumber ?? '?'} (${hit.hubSlug}#${hit.idx}). Pass reassign=true to transfer it.`,
          );
        }
        await detachPreviousCharacterEsim(db, hit, nowMs);
      }
    }

    // Check ICCID uniqueness when provided
    let iccidHits: any[] = [];
    if (iccid) {
      iccidHits = await db
        .query('characterEsims')
        .withIndex('iccid', (q) => q.eq('iccid', iccid))
        .collect();
      for (const hit of iccidHits) {
        const sameChar = hit.hubSlug === resident.hubSlug && hit.idx === resident.idx;
        const inPool = hit.hubSlug === undefined || hit.status === 'unassigned';
        if (!sameChar && !inPool) {
          if (!args.reassign) {
            throw new Error(
              `ICCID ${maskIccid(iccid)} is already connected to CH ${hit.channelNumber ?? '?'} (${hit.hubSlug}#${hit.idx}). Pass reassign=true to transfer it.`,
            );
          }
          await detachPreviousCharacterEsim(db, hit, nowMs);
        }
      }
    }

    // Find any existing eSIM bound to this character
    const existingCharEsims = await db
      .query('characterEsims')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .collect();

    const reusableRecord = phoneHits[0] ?? iccidHits[0] ?? existingCharEsims[0] ?? null;

    // Detach any other stale eSIM rows previously attached to this character
    for (const old of existingCharEsims) {
      if (!reusableRecord || old._id !== reusableRecord._id) {
        await db.patch(old._id, {
          hubSlug: undefined,
          idx: undefined,
          channelNumber: undefined,
          status: 'unassigned',
          updatedAt: nowMs,
          updatedBy: args.actor ?? 'admin',
        });
      }
    }
    // Also clean up if phoneHits[0] and iccidHits[0] were two distinct unassigned rows
    if (phoneHits[0] && iccidHits[0] && phoneHits[0]._id !== iccidHits[0]._id) {
      await db.delete(iccidHits[0]._id);
    }

    const refillIntervalDays =
      args.refillIntervalDays !== undefined && Number.isFinite(args.refillIntervalDays)
        ? Math.max(1, Math.min(365, Math.floor(args.refillIntervalDays)))
        : reusableRecord?.refillIntervalDays;
    const nextRefillAt =
      args.nextRefillAt !== undefined
        ? args.nextRefillAt
        : refillIntervalDays && !reusableRecord?.nextRefillAt
          ? nowMs + refillIntervalDays * DAY_MS
          : reusableRecord?.nextRefillAt;

    const clearLpa = args.lpaUri === '' && !args.smdpAddress && !args.matchingId;
    const lpaUri = clearLpa
      ? undefined
      : hasLpaInput
        ? parsedLpa.lpaUri
        : reusableRecord?.lpaUri;
    const smdpAddress = clearLpa
      ? undefined
      : hasLpaInput
        ? parsedLpa.smdpAddress
        : reusableRecord?.smdpAddress;
    const matchingId = clearLpa
      ? undefined
      : hasLpaInput
        ? parsedLpa.matchingId
        : reusableRecord?.matchingId;
    const confirmationCode =
      args.confirmationCode === ''
        ? undefined
        : cleanOptionalText(args.confirmationCode, 64) ?? reusableRecord?.confirmationCode;

    const recordPayload = {
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: resident.channelNumber,
      carrier,
      phoneNumber,
      iccid: args.iccid === '' ? undefined : iccid ?? reusableRecord?.iccid,
      smdpAddress,
      matchingId,
      lpaUri,
      confirmationCode,
      eid: args.eid === '' ? undefined : eid ?? reusableRecord?.eid,
      deviceId:
        args.deviceId === ''
          ? undefined
          : cleanOptionalText(args.deviceId, 80) ?? reusableRecord?.deviceId,
      planName:
        args.planName === ''
          ? undefined
          : cleanOptionalText(args.planName, 120) ?? reusableRecord?.planName,
      status: desiredStatus,
      refillIntervalDays,
      nextRefillAt,
      lastActivityAt: args.lastActivityAt ?? reusableRecord?.lastActivityAt ?? nowMs,
      activatedAt:
        desiredStatus === 'active'
          ? reusableRecord?.activatedAt ?? nowMs
          : reusableRecord?.activatedAt,
      notes:
        args.notes === ''
          ? undefined
          : cleanOptionalText(args.notes, 2000) ?? reusableRecord?.notes,
      updatedAt: nowMs,
      updatedBy: args.actor ?? 'admin',
    };

    let esimId: any;
    if (reusableRecord) {
      await db.patch(reusableRecord._id, recordPayload);
      esimId = reusableRecord._id;
    } else {
      esimId = await db.insert('characterEsims', {
        ...recordPayload,
        createdAt: nowMs,
      });
    }

    const attached = isEsimBound({ ...recordPayload, hubSlug: resident.hubSlug, idx: resident.idx });
    await db.patch(resident._id, {
      esimAttached: attached,
      profileUpdatedAt: nowMs,
      profileUpdatedBy: 'admin',
    });

    const existingDevice = await db
      .query('characterDevices')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .first();
    if (existingDevice) {
      const charGmailsForAsn = await db
        .query('characterGmails')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .collect();
      const sealedGmailForAsn = charGmailsForAsn.find((g) => g.signupState === 'sealed');
      const tel = resolveCarrierTelephony(carrier);
      let safeSlot = existingDevice.modemSlot;
      if (recordPayload.deviceId) {
        try {
          safeSlot = sanitizeSlotIdentifier(recordPayload.deviceId, existingDevice.modemSlot);
        } catch {
          safeSlot = existingDevice.modemSlot;
        }
      }
      await db.patch(existingDevice._id, {
        mccMnc: tel.mccMnc,
        simOperatorName: tel.operatorAlpha,
        expectedAsn: sealedGmailForAsn?.signupAsn ?? tel.defaultAsn,
        modemSlot: safeSlot,
        updatedAt: nowMs,
        updatedBy: args.actor ?? 'admin',
      });
    }

    // Keep character's connected Gmail recoveryPhone synced if unset or explicitly requested
    if (args.syncGmailRecoveryPhone !== false) {
      const charGmails = await db
        .query('characterGmails')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .collect();
      const boundGmail = charGmails.find((g) => isGmailBound(g));
      if (boundGmail && (!boundGmail.recoveryPhone || args.syncGmailRecoveryPhone === true)) {
        await db.patch(boundGmail._id, {
          recoveryPhone: phoneNumber,
          updatedAt: nowMs,
          updatedBy: args.actor ?? 'admin',
        });
      }
    }

    await writeAudit(db, {
      action: 'connect_esim',
      actor: args.actor,
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: resident.channelNumber,
      characterName: resident.name,
      details: {
        carrier,
        phoneNumber,
        iccid,
        lpaUri,
        matchingId,
        confirmationCode,
        deviceId: recordPayload.deviceId,
        status: desiredStatus,
      },
      nowMs,
    });

    const saved = await db.get(esimId);
    return {
      ok: true,
      character: formatCharacterSummary({
        ...resident,
        esimAttached: attached,
      }),
      esim: formatEsimView(saved, false)!,
    };
  },

  async disconnectEsim(
    db: DatabaseWriter,
    args: CharacterLocator & {
      mode?: 'pool' | 'retire' | 'delete';
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const mode = args.mode ?? 'pool';
    const resident = await resolveResident(db, args);
    const rows = await db
      .query('characterEsims')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .collect();

    for (const row of rows) {
      if (mode === 'delete') {
        await db.delete(row._id);
      } else {
        await db.patch(row._id, {
          hubSlug: undefined,
          idx: undefined,
          channelNumber: undefined,
          status: mode === 'retire' ? 'retired' : 'unassigned',
          updatedAt: nowMs,
          updatedBy: args.actor ?? 'admin',
        });
      }
    }

    await db.patch(resident._id, {
      esimAttached: false,
      profileUpdatedAt: nowMs,
      profileUpdatedBy: 'admin',
    });

    await resetDetachedEsimOnDevice(
      db,
      resident.hubSlug,
      resident.idx,
      resident.channelNumber,
      args.actor,
      nowMs,
    );

    await writeAudit(db, {
      action: 'disconnect_esim',
      actor: args.actor,
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: resident.channelNumber,
      characterName: resident.name,
      details: {
        mode,
        disconnectedCount: rows.length,
        phoneNumber: rows[0]?.phoneNumber,
      },
      nowMs,
    });

    return { ok: true, disconnected: rows.length, mode };
  },

  async connectGmail(
    db: DatabaseWriter,
    args: CharacterLocator & {
      email: string;
      password?: string;
      appPassword?: string;
      totpSecret?: string;
      recoveryEmail?: string;
      recoveryPhone?: string;
      oauthRefreshToken?: string;
      oauthScopes?: string[];
      localGuideLevel?: number;
      warmupStatus?: string;
      challengeCount?: number;
      proxyEndpoint?: string;
      deviceId?: string;
      notes?: string;
      reassign?: boolean;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const resident = await resolveResident(db, args);
    const normalizedEmail = normalizeGmailAddress(args.email);
    const desiredStatus = parseGmailStatus(args.warmupStatus, 'active');
    if (desiredStatus === 'unassigned') {
      throw new Error('Use disconnectGmail to return a Gmail account to the unassigned pool');
    }

    const appPassword =
      args.appPassword === undefined || args.appPassword === ''
        ? undefined
        : normalizeAppPassword(args.appPassword);
    const totpSecret =
      args.totpSecret === undefined || args.totpSecret === ''
        ? undefined
        : normalizeTotpSecret(args.totpSecret);
    const recoveryEmail =
      args.recoveryEmail === undefined || args.recoveryEmail === ''
        ? undefined
        : normalizeGmailAddress(args.recoveryEmail).email;
    const recoveryPhoneInput =
      args.recoveryPhone === undefined || args.recoveryPhone === ''
        ? undefined
        : normalizeNanpPhone(args.recoveryPhone);

    // Enforce uniqueness across both exact email and canonical Gmail inboxKey
    const [emailHits, inboxHits] = await Promise.all([
      db
        .query('characterGmails')
        .withIndex('email', (q) => q.eq('email', normalizedEmail.email))
        .collect(),
      db
        .query('characterGmails')
        .withIndex('inboxKey', (q) => q.eq('inboxKey', normalizedEmail.inboxKey))
        .collect(),
    ]);

    const seenHitIds = new Set<string>();
    const allConflicts: any[] = [];
    for (const h of [...emailHits, ...inboxHits]) {
      const idStr = String(h._id);
      if (seenHitIds.has(idStr)) continue;
      seenHitIds.add(idStr);
      allConflicts.push(h);
    }

    for (const hit of allConflicts) {
      const sameChar = hit.hubSlug === resident.hubSlug && hit.idx === resident.idx;
      if (hit.signupState === 'sealed' && !sameChar) {
        throw new Error(
          `Immutable Origin Seal: Gmail ${hit.email} was created at CH ${hit.channelNumber ?? '?'} home origin and cannot be transferred to another character`,
        );
      }
      const inPool = hit.hubSlug === undefined || hit.warmupStatus === 'unassigned';
      if (!sameChar && !inPool) {
        if (!args.reassign) {
          throw new Error(
            `Gmail account ${hit.email} (inbox ${hit.inboxKey}) is already connected to CH ${hit.channelNumber ?? '?'} (${hit.hubSlug}#${hit.idx}). Pass reassign=true to transfer it.`,
          );
        }
        await detachPreviousCharacterGmail(db, hit, nowMs);
      }
    }

    const existingCharGmails = await db
      .query('characterGmails')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .collect();

    const existingSealed = existingCharGmails.find((g) => g.signupState === 'sealed');
    if (existingSealed && existingSealed.inboxKey !== normalizedEmail.inboxKey) {
      throw new Error(
        `Immutable Origin Seal: ${resident.name} is permanently bound to home-sealed Gmail ${existingSealed.email} and cannot swap to ${normalizedEmail.email}`,
      );
    }

    const reusableRecord = existingSealed ?? allConflicts[0] ?? existingCharGmails[0] ?? null;

    for (const old of existingCharGmails) {
      if (!reusableRecord || old._id !== reusableRecord._id) {
        if (old.signupState === 'sealed') {
          throw new Error(
            `Immutable Origin Seal: cannot unassign home-sealed Gmail ${old.email}`,
          );
        }
        await db.patch(old._id, {
          hubSlug: undefined,
          idx: undefined,
          channelNumber: undefined,
          warmupStatus: 'unassigned',
          updatedAt: nowMs,
          updatedBy: args.actor ?? 'admin',
        });
      }
    }

    // Auto-link recoveryPhone from character's connected eSIM when omitted
    let autoRecoveryPhone: string | undefined;
    if (args.recoveryPhone === undefined && !reusableRecord?.recoveryPhone) {
      const charEsims = await db
        .query('characterEsims')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .collect();
      const activeEsim = charEsims.find((e) => isEsimBound(e));
      if (activeEsim) autoRecoveryPhone = activeEsim.phoneNumber;
    }

    const resolvedPassword =
      args.password === ''
        ? undefined
        : args.password !== undefined
          ? args.password.trim() || undefined
          : reusableRecord?.password;
    const resolvedAppPassword =
      args.appPassword === ''
        ? undefined
        : appPassword !== undefined
          ? appPassword
          : reusableRecord?.appPassword;
    const resolvedTotpSecret =
      args.totpSecret === ''
        ? undefined
        : totpSecret !== undefined
          ? totpSecret
          : reusableRecord?.totpSecret;
    const resolvedOauthToken =
      args.oauthRefreshToken === ''
        ? undefined
        : args.oauthRefreshToken !== undefined
          ? args.oauthRefreshToken.trim() || undefined
          : reusableRecord?.oauthRefreshToken;
    const resolvedRecoveryEmail =
      args.recoveryEmail === ''
        ? undefined
        : recoveryEmail ?? reusableRecord?.recoveryEmail;
    const resolvedRecoveryPhone =
      args.recoveryPhone === ''
        ? undefined
        : recoveryPhoneInput ?? reusableRecord?.recoveryPhone ?? autoRecoveryPhone;

    const verificationState = computeGmailVerificationState({
      password: resolvedPassword,
      appPassword: resolvedAppPassword,
      totpSecret: resolvedTotpSecret,
      oauthRefreshToken: resolvedOauthToken,
    });

    const resolvedProxyEndpoint =
      args.proxyEndpoint === ''
        ? undefined
        : cleanOptionalText(args.proxyEndpoint, 200) ?? reusableRecord?.proxyEndpoint;
    if (resolvedProxyEndpoint && !parseSocks5Endpoint(resolvedProxyEndpoint)) {
      throw new Error('proxyEndpoint must be a valid socks5://host:port URL');
    }

    const existingDevice = await db
      .query('characterDevices')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .first();

    const explicitDeviceId = cleanOptionalText(args.deviceId, 80);
    if (reusableRecord?.signupState === 'sealed') {
      if (args.deviceId === '') {
        throw new Error(
          `Immutable Origin Seal: cannot clear deviceId on sealed Gmail ${normalizedEmail.email}`,
        );
      }
      if (
        reusableRecord.signupDeviceId &&
        explicitDeviceId &&
        explicitDeviceId !== reusableRecord.signupDeviceId
      ) {
        throw new Error(
          `Immutable Origin Seal: Gmail ${normalizedEmail.email} is permanently bound to handset "${reusableRecord.signupDeviceId}"`,
        );
      }
      if (
        reusableRecord.proxyEndpoint &&
        args.proxyEndpoint !== undefined &&
        resolvedProxyEndpoint !== reusableRecord.proxyEndpoint
      ) {
        throw new Error(
          `Immutable Origin Seal: cannot clear or swap proxyEndpoint on home-sealed Gmail ${normalizedEmail.email}`,
        );
      }
    }
    if (existingDevice && explicitDeviceId && explicitDeviceId !== existingDevice.deviceId) {
      throw new Error(
        `One-Device Law (L3): Gmail deviceId "${explicitDeviceId}" mismatches character handset "${existingDevice.deviceId}"`,
      );
    }
    const resolvedDeviceId =
      explicitDeviceId ??
      existingDevice?.deviceId ??
      (args.deviceId === '' ? undefined : reusableRecord?.deviceId);

    const recordPayload = {
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: resident.channelNumber,
      email: normalizedEmail.email,
      inboxKey: normalizedEmail.inboxKey,
      password: await encryptVaultSecret(resolvedPassword),
      appPassword: await encryptVaultSecret(resolvedAppPassword),
      totpSecret: await encryptVaultSecret(resolvedTotpSecret),
      recoveryEmail: resolvedRecoveryEmail,
      recoveryPhone: resolvedRecoveryPhone,
      oauthRefreshToken: await encryptVaultSecret(resolvedOauthToken),
      oauthScopes:
        args.oauthScopes !== undefined
          ? args.oauthScopes.map((s) => s.trim()).filter(Boolean).slice(0, 20)
          : reusableRecord?.oauthScopes,
      localGuideLevel:
        args.localGuideLevel !== undefined && Number.isFinite(args.localGuideLevel)
          ? Math.max(0, Math.min(10, Math.floor(args.localGuideLevel)))
          : reusableRecord?.localGuideLevel,
      warmupStatus: desiredStatus,
      challengeCount:
        args.challengeCount !== undefined && Number.isFinite(args.challengeCount)
          ? Math.max(0, Math.floor(args.challengeCount))
          : reusableRecord?.challengeCount ?? 0,
      proxyEndpoint: resolvedProxyEndpoint,
      deviceId: resolvedDeviceId,
      lastVerifiedAt: reusableRecord?.lastVerifiedAt,
      verificationState,
      signupState: reusableRecord?.signupState,
      signupHomeLat: reusableRecord?.signupHomeLat,
      signupHomeLng: reusableRecord?.signupHomeLng,
      signupHomeAddress: reusableRecord?.signupHomeAddress,
      signupHubSlug: reusableRecord?.signupHubSlug,
      signupCity: reusableRecord?.signupCity,
      signupRegionState: reusableRecord?.signupRegionState,
      signupTimezone: reusableRecord?.signupTimezone,
      signupExitIp: reusableRecord?.signupExitIp,
      signupStickyCidr: reusableRecord?.signupStickyCidr,
      signupAsn: reusableRecord?.signupAsn,
      signupDeviceId: reusableRecord?.signupDeviceId,
      signupCompletedAt: reusableRecord?.signupCompletedAt,
      notes:
        args.notes === ''
          ? undefined
          : cleanOptionalText(args.notes, 2000) ?? reusableRecord?.notes,
      updatedAt: nowMs,
      updatedBy: args.actor ?? 'admin',
    };

    let gmailId: any;
    if (reusableRecord) {
      await db.patch(reusableRecord._id, recordPayload);
      gmailId = reusableRecord._id;
    } else {
      gmailId = await db.insert('characterGmails', {
        ...recordPayload,
        createdAt: nowMs,
      });
    }

    const attached = desiredStatus !== 'retired' && desiredStatus !== 'suspended';
    await db.patch(resident._id, {
      googleAttached: attached,
      profileUpdatedAt: nowMs,
      profileUpdatedBy: 'admin',
    });

    if (existingDevice && (resolvedProxyEndpoint !== undefined || args.proxyEndpoint === '')) {
      await db.patch(existingDevice._id, {
        proxyEndpoint: resolvedProxyEndpoint,
        egressMode: resolvedProxyEndpoint
          ? 'socks5_tun2socks'
          : existingDevice.egressMode === 'socks5_tun2socks'
            ? 'lte_modem_netns'
            : existingDevice.egressMode,
        updatedAt: nowMs,
        updatedBy: args.actor ?? 'admin',
      });
    }

    await writeAudit(db, {
      action: 'connect_gmail',
      actor: args.actor,
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: resident.channelNumber,
      characterName: resident.name,
      details: {
        email: normalizedEmail.email,
        password: resolvedPassword,
        appPassword: resolvedAppPassword,
        totpSecret: resolvedTotpSecret,
        oauthRefreshToken: resolvedOauthToken,
        recoveryEmail: resolvedRecoveryEmail,
        recoveryPhone: resolvedRecoveryPhone,
        warmupStatus: desiredStatus,
        verificationState,
      },
      nowMs,
    });

    const saved = await db.get(gmailId);
    return {
      ok: true,
      character: formatCharacterSummary({
        ...resident,
        googleAttached: attached,
      }),
      gmail: formatGmailView(saved, false)!,
    };
  },

  async disconnectGmail(
    db: DatabaseWriter,
    args: CharacterLocator & {
      mode?: 'pool' | 'retire' | 'delete';
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const mode = args.mode ?? 'pool';
    const resident = await resolveResident(db, args);
    const rows = await db
      .query('characterGmails')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .collect();

    for (const row of rows) {
      if (mode === 'pool' && row.signupState === 'sealed') {
        throw new Error(
          `Immutable Origin Seal: home-created Gmail ${row.email} cannot return to the shared pool; use mode="retire" or "delete"`,
        );
      }
      if (mode === 'delete') {
        await db.delete(row._id);
      } else {
        await db.patch(row._id, {
          hubSlug: undefined,
          idx: undefined,
          channelNumber: undefined,
          warmupStatus: mode === 'retire' ? 'retired' : 'unassigned',
          updatedAt: nowMs,
          updatedBy: args.actor ?? 'admin',
        });
      }
    }

    await db.patch(resident._id, {
      googleAttached: false,
      profileUpdatedAt: nowMs,
      profileUpdatedBy: 'admin',
    });

    await resetDetachedGmailOnDevice(
      db,
      resident.hubSlug,
      resident.idx,
      rows.map((r) => r.proxyEndpoint as string | undefined),
      args.actor,
      nowMs,
    );

    await writeAudit(db, {
      action: 'disconnect_gmail',
      actor: args.actor,
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: resident.channelNumber,
      characterName: resident.name,
      details: {
        mode,
        disconnectedCount: rows.length,
        email: rows[0]?.email,
      },
      nowMs,
    });

    return { ok: true, disconnected: rows.length, mode };
  },

  async verifyGmailConnection(
    db: DatabaseWriter,
    args: CharacterLocator & { includeSecrets?: boolean; actor?: string; nowMs?: number },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const resident = await resolveResident(db, args);
    const rows = await db
      .query('characterGmails')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .collect();
    const activeGmail = rows.find((g) => isGmailBound(g)) ?? rows[0];
    if (!activeGmail) {
      throw new Error(`No Gmail account connected to ${resident.name}`);
    }

    let generatedTotp: { code: string; periodSeconds: number; remainingSeconds: number } | null =
      null;
    if (activeGmail.totpSecret) {
      const plainTotpSecret = await decryptVaultSecret(activeGmail.totpSecret);
      if (plainTotpSecret) {
        generatedTotp = generateTotpCode(plainTotpSecret, nowMs);
      }
    }

    const verificationState = computeGmailVerificationState(activeGmail);
    const checks = {
      emailSyntaxValid: true,
      hasPassword: Boolean(activeGmail.password),
      hasAppPassword: Boolean(activeGmail.appPassword),
      hasTotpSecret: Boolean(activeGmail.totpSecret),
      totpCodeGenerated: Boolean(generatedTotp?.code),
      hasOauthRefreshToken: Boolean(activeGmail.oauthRefreshToken),
      hasRecoveryPhone: Boolean(activeGmail.recoveryPhone),
      hasRecoveryEmail: Boolean(activeGmail.recoveryEmail),
    };

    await db.patch(activeGmail._id, {
      lastVerifiedAt: nowMs,
      verificationState,
      updatedAt: nowMs,
      updatedBy: args.actor ?? 'admin',
    });

    await writeAudit(db, {
      action: 'verify_gmail',
      actor: args.actor,
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: resident.channelNumber,
      characterName: resident.name,
      details: {
        email: activeGmail.email,
        verificationState,
        totpReady: Boolean(generatedTotp),
      },
      nowMs,
    });

    return {
      ok: true,
      email: activeGmail.email,
      verificationState,
      verifiedAt: nowMs,
      checks,
      totp: args.includeSecrets ? generatedTotp : null,
    };
  },

  async listPool(db: DatabaseReader) {
    const [esims, gmails] = await Promise.all([
      db
        .query('characterEsims')
        .withIndex('status', (q) => q.eq('status', 'unassigned'))
        .order('asc')
        .collect(),
      db
        .query('characterGmails')
        .withIndex('status', (q) => q.eq('warmupStatus', 'unassigned'))
        .order('asc')
        .collect(),
    ]);

    return {
      esims: esims
        .filter((e) => e.hubSlug === undefined)
        .map((e) => formatEsimView(e, false)!),
      gmails: gmails
        .filter((g) => g.hubSlug === undefined)
        .map((g) => formatGmailView(g, false)!),
    };
  },

  async importPool(
    db: DatabaseWriter,
    args: {
      esims?: Array<{
        channelNumber?: number;
        hubSlug?: string;
        idx?: number;
        carrier: string;
        phoneNumber: string;
        iccid?: string;
        lpaUri?: string;
        smdpAddress?: string;
        matchingId?: string;
        confirmationCode?: string;
        eid?: string;
        deviceId?: string;
        planName?: string;
        status?: string;
        refillIntervalDays?: number;
        nextRefillAt?: number;
        lastActivityAt?: number;
        activatedAt?: number;
        notes?: string;
      }>;
      gmails?: Array<{
        channelNumber?: number;
        hubSlug?: string;
        idx?: number;
        email: string;
        password?: string;
        appPassword?: string;
        totpSecret?: string;
        recoveryEmail?: string;
        recoveryPhone?: string;
        oauthRefreshToken?: string;
        localGuideLevel?: number;
        challengeCount?: number;
        warmupStatus?: string;
        proxyEndpoint?: string;
        deviceId?: string;
        notes?: string;
      }>;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const esimItems = args.esims ?? [];
    const gmailItems = args.gmails ?? [];
    if (esimItems.length + gmailItems.length > 250) {
      throw new Error('Batch import is capped at 250 records per call');
    }

    let esimsImported = 0;
    let gmailsImported = 0;
    const boundCharKeys = new Set<string>();

    for (const item of esimItems) {
      const hasTarget =
        item.channelNumber !== undefined || (item.hubSlug !== undefined && item.idx !== undefined);
      if (hasTarget) {
        const res = await adminHandlers.connectEsim(db, {
          ...item,
          status: item.status ?? 'active',
          actor: args.actor,
          nowMs,
        });
        boundCharKeys.add(charKey(res.character.hubSlug, res.character.idx));
        esimsImported++;
        continue;
      }

      const carrier = validateCarrier(item.carrier);
      const phoneNumber = normalizeNanpPhone(item.phoneNumber);
      const iccid = normalizeIccid(item.iccid);
      const eid = normalizeEid(item.eid);
      const parsedLpa = parseOrBuildLpa({
        lpaUri: item.lpaUri,
        smdpAddress: item.smdpAddress,
        matchingId: item.matchingId,
      });

      const existing = await db
        .query('characterEsims')
        .withIndex('phone', (q) => q.eq('phoneNumber', phoneNumber))
        .first();
      if (existing && existing.hubSlug !== undefined && existing.status !== 'unassigned') {
        throw new Error(
          `Cannot import ${maskPhone(phoneNumber)} into pool: already bound to CH ${existing.channelNumber ?? '?'}`,
        );
      }

      const refillIntervalDays =
        item.refillIntervalDays !== undefined && Number.isFinite(item.refillIntervalDays)
          ? Math.max(1, Math.min(365, Math.floor(item.refillIntervalDays)))
          : existing?.refillIntervalDays;

      const payload = {
        hubSlug: undefined,
        idx: undefined,
        channelNumber: undefined,
        carrier,
        phoneNumber,
        iccid: iccid ?? existing?.iccid,
        smdpAddress: parsedLpa.smdpAddress ?? existing?.smdpAddress,
        matchingId: parsedLpa.matchingId ?? existing?.matchingId,
        lpaUri: parsedLpa.lpaUri ?? existing?.lpaUri,
        confirmationCode:
          cleanOptionalText(item.confirmationCode, 64) ?? existing?.confirmationCode,
        eid: eid ?? existing?.eid,
        deviceId: cleanOptionalText(item.deviceId, 80) ?? existing?.deviceId,
        planName: cleanOptionalText(item.planName, 120) ?? existing?.planName,
        status: 'unassigned' as const,
        refillIntervalDays,
        nextRefillAt: item.nextRefillAt ?? existing?.nextRefillAt,
        lastActivityAt: item.lastActivityAt ?? existing?.lastActivityAt,
        activatedAt: item.activatedAt ?? existing?.activatedAt,
        notes: cleanOptionalText(item.notes, 2000) ?? existing?.notes,
        updatedAt: nowMs,
        updatedBy: args.actor ?? 'admin',
      };

      if (existing) {
        await db.patch(existing._id, payload);
      } else {
        await db.insert('characterEsims', { ...payload, createdAt: nowMs });
      }
      esimsImported++;
    }

    for (const item of gmailItems) {
      const hasTarget =
        item.channelNumber !== undefined || (item.hubSlug !== undefined && item.idx !== undefined);
      if (hasTarget) {
        const res = await adminHandlers.connectGmail(db, {
          ...item,
          warmupStatus: item.warmupStatus ?? 'active',
          actor: args.actor,
          nowMs,
        });
        boundCharKeys.add(charKey(res.character.hubSlug, res.character.idx));
        gmailsImported++;
        continue;
      }

      const normalized = normalizeGmailAddress(item.email);
      const appPassword = normalizeAppPassword(item.appPassword);
      const totpSecret = normalizeTotpSecret(item.totpSecret);
      const recoveryEmail = item.recoveryEmail
        ? normalizeGmailAddress(item.recoveryEmail).email
        : undefined;
      const recoveryPhone = item.recoveryPhone ? normalizeNanpPhone(item.recoveryPhone) : undefined;

      const existing = await db
        .query('characterGmails')
        .withIndex('inboxKey', (q) => q.eq('inboxKey', normalized.inboxKey))
        .first();
      if (existing?.signupState === 'sealed') {
        throw new Error(
          `Immutable Origin Seal: cannot import or return home-sealed Gmail ${maskEmail(normalized.email)} into shared pool`,
        );
      }
      if (existing && existing.hubSlug !== undefined && existing.warmupStatus !== 'unassigned') {
        throw new Error(
          `Cannot import ${maskEmail(normalized.email)} into pool: already bound to CH ${existing.channelNumber ?? '?'}`,
        );
      }

      const password = item.password?.trim() || existing?.password;
      const resolvedAppPassword = appPassword ?? existing?.appPassword;
      const resolvedTotp = totpSecret ?? existing?.totpSecret;
      const resolvedOauth = item.oauthRefreshToken?.trim() || existing?.oauthRefreshToken;

      const payload = {
        hubSlug: undefined,
        idx: undefined,
        channelNumber: undefined,
        email: normalized.email,
        inboxKey: normalized.inboxKey,
        password: await encryptVaultSecret(password),
        appPassword: await encryptVaultSecret(resolvedAppPassword),
        totpSecret: await encryptVaultSecret(resolvedTotp),
        recoveryEmail: recoveryEmail ?? existing?.recoveryEmail,
        recoveryPhone: recoveryPhone ?? existing?.recoveryPhone,
        oauthRefreshToken: await encryptVaultSecret(resolvedOauth),
        oauthScopes: existing?.oauthScopes,
        localGuideLevel:
          item.localGuideLevel !== undefined
            ? Math.max(0, Math.min(10, Math.floor(item.localGuideLevel)))
            : existing?.localGuideLevel,
        warmupStatus: 'unassigned' as const,
        challengeCount:
          item.challengeCount !== undefined && Number.isFinite(item.challengeCount)
            ? Math.max(0, Math.floor(item.challengeCount))
            : (existing?.challengeCount ?? 0),
        proxyEndpoint: cleanOptionalText(item.proxyEndpoint, 200) ?? existing?.proxyEndpoint,
        deviceId: cleanOptionalText(item.deviceId, 80) ?? existing?.deviceId,
        lastVerifiedAt: existing?.lastVerifiedAt,
        verificationState: computeGmailVerificationState({
          password,
          appPassword: resolvedAppPassword,
          totpSecret: resolvedTotp,
          oauthRefreshToken: resolvedOauth,
        }),
        notes: cleanOptionalText(item.notes, 2000) ?? existing?.notes,
        updatedAt: nowMs,
        updatedBy: args.actor ?? 'admin',
      };

      if (existing) {
        await db.patch(existing._id, payload);
      } else {
        await db.insert('characterGmails', { ...payload, createdAt: nowMs });
      }
      gmailsImported++;
    }

    await writeAudit(db, {
      action: 'import_pool',
      actor: args.actor,
      details: {
        esimsImported,
        gmailsImported,
        boundCharacters: boundCharKeys.size,
      },
      nowMs,
    });

    return {
      ok: true,
      esimsImported,
      gmailsImported,
      boundCharacters: boundCharKeys.size,
    };
  },

  async assignFromPool(
    db: DatabaseWriter,
    args: CharacterLocator & {
      esimId?: string;
      gmailId?: string;
      autoPick?: boolean;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const resident = await resolveResident(db, args);

    let esimDoc: any = null;
    let gmailDoc: any = null;

    if (args.esimId) {
      esimDoc = await db.get(args.esimId as any);
      if (!esimDoc) throw new Error('Selected pool eSIM not found');
      if (esimDoc.hubSlug !== undefined && esimDoc.status !== 'unassigned') {
        throw new Error('Selected eSIM is already assigned to a character');
      }
    } else if (args.autoPick) {
      const existingEsims = await db
        .query('characterEsims')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .collect();
      if (!existingEsims.some((e) => isEsimBound(e))) {
        const poolEsims = await db
          .query('characterEsims')
          .withIndex('status', (q) => q.eq('status', 'unassigned'))
          .order('asc')
          .collect();
        esimDoc = poolEsims.find((e) => e.hubSlug === undefined) ?? null;
      }
    }

    if (args.gmailId) {
      const charGmails = await db
        .query('characterGmails')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .collect();
      if (charGmails.some((g) => g.signupState === 'sealed')) {
        throw new Error(
          `Immutable Origin Seal: ${resident.name} already has a home-sealed Gmail account`,
        );
      }
      gmailDoc = await db.get(args.gmailId as any);
      if (!gmailDoc) throw new Error('Selected pool Gmail not found');
      if (gmailDoc.hubSlug !== undefined && gmailDoc.warmupStatus !== 'unassigned') {
        throw new Error('Selected Gmail is already assigned to a character');
      }
    } else if (args.autoPick) {
      const existingGmails = await db
        .query('characterGmails')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .collect();
      if (!existingGmails.some((g) => isGmailBound(g))) {
        const poolGmails = await db
          .query('characterGmails')
          .withIndex('status', (q) => q.eq('warmupStatus', 'unassigned'))
          .order('asc')
          .collect();
        gmailDoc = poolGmails.find((g) => g.hubSlug === undefined) ?? null;
      }
    }

    if (!esimDoc && !gmailDoc) {
      throw new Error('No unassigned pool eSIM or Gmail available to assign');
    }

    let boundEsim: ReturnType<typeof formatEsimView> = null;
    let boundGmail: ReturnType<typeof formatGmailView> = null;

    if (esimDoc) {
      const res = await adminHandlers.connectEsim(db, {
        hubSlug: resident.hubSlug,
        idx: resident.idx,
        carrier: esimDoc.carrier,
        phoneNumber: esimDoc.phoneNumber,
        iccid: esimDoc.iccid,
        lpaUri: esimDoc.lpaUri,
        smdpAddress: esimDoc.smdpAddress,
        matchingId: esimDoc.matchingId,
        confirmationCode: esimDoc.confirmationCode,
        eid: esimDoc.eid,
        deviceId: esimDoc.deviceId,
        planName: esimDoc.planName,
        status: 'active',
        refillIntervalDays: esimDoc.refillIntervalDays,
        notes: esimDoc.notes,
        actor: args.actor,
        nowMs,
      });
      boundEsim = res.esim;
    }

    if (gmailDoc) {
      const decryptedPoolGmail = await decryptGmailSecrets(gmailDoc);
      const res = await adminHandlers.connectGmail(db, {
        hubSlug: resident.hubSlug,
        idx: resident.idx,
        email: gmailDoc.email,
        password: decryptedPoolGmail.password,
        appPassword: decryptedPoolGmail.appPassword,
        totpSecret: decryptedPoolGmail.totpSecret,
        recoveryEmail: gmailDoc.recoveryEmail,
        recoveryPhone: gmailDoc.recoveryPhone,
        oauthRefreshToken: decryptedPoolGmail.oauthRefreshToken,
        oauthScopes: gmailDoc.oauthScopes,
        localGuideLevel: gmailDoc.localGuideLevel,
        warmupStatus: 'active',
        proxyEndpoint: gmailDoc.proxyEndpoint,
        deviceId: gmailDoc.deviceId,
        notes: gmailDoc.notes,
        actor: args.actor,
        nowMs,
      });
      boundGmail = res.gmail;
    }

    return {
      ok: true,
      character: formatCharacterSummary(await resolveResident(db, { hubSlug: resident.hubSlug, idx: resident.idx })),
      esim: boundEsim,
      gmail: boundGmail,
    };
  },

  async exportBindings(
    db: DatabaseReader | DatabaseWriter,
    args: {
      hubSlug?: string;
      onlyConnected?: boolean;
      includeSecrets?: boolean;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const onlyConnected = args.onlyConnected !== false;
    const includeSecrets = Boolean(args.includeSecrets);

    const [esims, gmails, devices, replyPolicies, hubs] = await Promise.all([
      db.query('characterEsims').collect(),
      db.query('characterGmails').collect(),
      db.query('characterDevices').collect(),
      db.query('characterReplyPolicies').collect(),
      db.query('hubs').collect(),
    ]);
    const hubBySlug = new Map(hubs.map((h) => [h.slug, h]));
    const simMin = easternMinute(nowMs);

    const esimByKey = new Map<string, any>();
    for (const e of esims) {
      if (isEsimBound(e) && (!args.hubSlug || e.hubSlug === args.hubSlug)) {
        esimByKey.set(charKey(e.hubSlug!, e.idx!), e);
      }
    }
    const gmailByKey = new Map<string, any>();
    for (const g of gmails) {
      if (isGmailBound(g) && (!args.hubSlug || g.hubSlug === args.hubSlug)) {
        gmailByKey.set(charKey(g.hubSlug!, g.idx!), g);
      }
    }
    const deviceByKey = new Map<string, any>();
    const configuredDeviceKeys = new Set<string>();
    for (const d of devices) {
      if (d.hubSlug !== undefined && d.idx !== undefined && (!args.hubSlug || d.hubSlug === args.hubSlug)) {
        const key = charKey(d.hubSlug, d.idx);
        deviceByKey.set(key, d);
        if (isDeviceConfigured(d)) {
          configuredDeviceKeys.add(key);
        }
      }
    }
    const policyByKey = new Map<string, any>();
    for (const p of replyPolicies) {
      if (p.hubSlug !== undefined && p.idx !== undefined && (!args.hubSlug || p.hubSlug === args.hubSlug)) {
        policyByKey.set(charKey(p.hubSlug, p.idx), p);
      }
    }

    let residents: any[];
    if (onlyConnected) {
      const keys = new Set<string>([
        ...esimByKey.keys(),
        ...gmailByKey.keys(),
        ...configuredDeviceKeys,
      ]);
      const docs = await Promise.all(
        [...keys].map((k) => {
          const [hubSlug, idxStr] = k.split(':');
          return db
            .query('townsfolk')
            .withIndex('hubIdx', (q) => q.eq('hubSlug', hubSlug).eq('idx', Number(idxStr)))
            .unique();
        }),
      );
      residents = docs.filter(Boolean);
    } else if (args.hubSlug) {
      residents = await db
        .query('townsfolk')
        .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug!))
        .collect();
    } else {
      residents = await db.query('townsfolk').withIndex('channel').order('asc').collect();
    }

    residents.sort((a, b) => (a.channelNumber ?? 999999) - (b.channelNumber ?? 999999));

    if (includeSecrets && typeof (db as any).insert === 'function') {
      await writeAudit(db as DatabaseWriter, {
        action: 'export_bindings_secrets',
        actor: args.actor ?? 'admin',
        hubSlug: args.hubSlug,
        details: {
          count: residents.length,
          onlyConnected,
          includeSecrets: true,
        },
        nowMs,
      });
    }

    const bindings = await Promise.all(
      residents.map(async (r) => {
        const key = charKey(r.hubSlug, r.idx);
        const summary = formatCharacterSummary(r, hubBySlug.get(r.hubSlug), simMin);
        const rawAllowlist: string[] = policyByKey.get(key)?.allowlist ?? [];
        const rawGmail = gmailByKey.get(key);
        const gmailDoc = includeSecrets && rawGmail ? await decryptGmailSecrets(rawGmail) : rawGmail;
        return {
          channelNumber: r.channelNumber,
          hubSlug: r.hubSlug,
          hubName: r.hubName,
          idx: r.idx,
          name: r.name,
          role: r.role,
          locationHistoryAttached: summary.locationHistoryAttached,
          lastGpsLat: summary.lastGpsLat,
          lastGpsLng: summary.lastGpsLng,
          lastGpsPlace: summary.lastGpsPlace,
          googleCalendarId: r.googleCalendarId as string | undefined,
          androidDeviceAttached: summary.androidDeviceAttached,
          handsetModel: summary.handsetModel,
          esim: formatEsimView(esimByKey.get(key), includeSecrets),
          gmail: formatGmailView(gmailDoc, includeSecrets),
          device: formatAdminDeviceView(deviceByKey.get(key), includeSecrets),
          replyAllowlist: includeSecrets
            ? rawAllowlist
            : rawAllowlist.map(
                (entry) => (entry.includes('@') ? maskEmail(entry) : maskPhone(entry)) ?? '***',
              ),
        };
      }),
    );

    return {
      exportedAt: nowMs,
      includeSecrets,
      count: residents.length,
      bindings,
    };
  },
};

/* ============================================================================
 * Convex Public / Authenticated Function Exports
 * ========================================================================== */

export const checkToken = query({
  args: { token: v.string() },
  handler: (_ctx, args) => {
    const expected = process.env.ADMIN_TOKEN;
    if (!expected) return { ok: false, reason: 'No ADMIN_TOKEN configured on the deployment.' };
    const matched = constantTimeEqual(args.token, expected);
    return { ok: matched, reason: matched ? null : 'Wrong token.' };
  },
});

export const updateProfile = mutation({
  args: {
    token: v.string(),
    hubSlug: v.string(),
    idx: v.number(),
    patch: profilePatch,
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    const resident = await ctx.db
      .query('townsfolk')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', args.hubSlug).eq('idx', args.idx))
      .unique();
    if (!resident) throw new Error('Resident not found');

    const clean = (s: string | undefined, max = 200) =>
      s === undefined ? undefined : s.trim().slice(0, max) || undefined;

    const patch: Record<string, unknown> = {
      profileUpdatedAt: Date.now(),
      profileUpdatedBy: 'admin',
    };
    for (const key of ['contactEmail', 'phone', 'googleEmail', 'googleCalendarId', 'website'] as const) {
      const value = clean(args.patch[key]);
      if (value !== undefined) patch[key] = value;
      else if (args.patch[key] === '') patch[key] = undefined;
    }
    if (args.patch.googleAttached !== undefined) {
      patch.googleAttached = args.patch.googleAttached;
    }
    if (args.patch.adminNotes !== undefined) {
      patch.adminNotes = clean(args.patch.adminNotes, 2000);
    }
    if (args.patch.socials !== undefined) {
      patch.socials = args.patch.socials
        .map((s) => ({
          network: s.network.trim().slice(0, 40),
          handle: s.handle.trim().slice(0, 80),
          url: s.url?.trim().slice(0, 300) || undefined,
        }))
        .filter((s) => s.network && s.handle)
        .slice(0, 8);
    }
    if (args.patch.persona !== undefined) {
      const existingSecrets = resident.persona?.characterfile?.secrets ?? [];
      const incomingSecrets = args.patch.persona.characterfile.secrets;
      const protocolMarkdown =
        incomingSecrets.length === 0
          ? preserveMarkdownSecrets(
              args.patch.persona.protocolMarkdown,
              resident.persona?.protocolMarkdown,
            )
          : args.patch.persona.protocolMarkdown;
      patch.persona = {
        ...args.patch.persona,
        protocolMarkdown,
        characterfile: {
          ...args.patch.persona.characterfile,
          secrets: incomingSecrets.length > 0 ? incomingSecrets : existingSecrets,
        },
      };
    }
    await ctx.db.patch(resident._id, patch);
    return { ok: true };
  },
});

export const overview = query({
  args: { token: v.string() },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return adminHandlers.overview(ctx.db);
  },
});

export const listCharacters = query({
  args: {
    token: v.string(),
    hubSlug: v.optional(v.string()),
    search: v.optional(v.string()),
    filter: v.optional(v.string()),
    limit: v.optional(v.number()),
    offset: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return adminHandlers.listCharacters(ctx.db, args);
  },
});

export const getCharacterConnection = query({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    includeSecrets: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return adminHandlers.getCharacterConnection(ctx.db, args);
  },
});

export const generateTotp = query({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return adminHandlers.generateTotp(ctx.db, args);
  },
});

export const connectEsim = mutation({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    carrier: v.string(),
    phoneNumber: v.string(),
    iccid: v.optional(v.string()),
    lpaUri: v.optional(v.string()),
    smdpAddress: v.optional(v.string()),
    matchingId: v.optional(v.string()),
    confirmationCode: v.optional(v.string()),
    eid: v.optional(v.string()),
    deviceId: v.optional(v.string()),
    planName: v.optional(v.string()),
    status: v.optional(v.string()),
    refillIntervalDays: v.optional(v.number()),
    nextRefillAt: v.optional(v.number()),
    lastActivityAt: v.optional(v.number()),
    notes: v.optional(v.string()),
    reassign: v.optional(v.boolean()),
    syncGmailRecoveryPhone: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return adminHandlers.connectEsim(ctx.db, args);
  },
});

export const disconnectEsim = mutation({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    mode: v.optional(v.union(v.literal('pool'), v.literal('retire'), v.literal('delete'))),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return adminHandlers.disconnectEsim(ctx.db, args);
  },
});

export const connectGmail = mutation({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    email: v.string(),
    password: v.optional(v.string()),
    appPassword: v.optional(v.string()),
    totpSecret: v.optional(v.string()),
    recoveryEmail: v.optional(v.string()),
    recoveryPhone: v.optional(v.string()),
    oauthRefreshToken: v.optional(v.string()),
    oauthScopes: v.optional(v.array(v.string())),
    localGuideLevel: v.optional(v.number()),
    warmupStatus: v.optional(v.string()),
    challengeCount: v.optional(v.number()),
    proxyEndpoint: v.optional(v.string()),
    deviceId: v.optional(v.string()),
    notes: v.optional(v.string()),
    reassign: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return adminHandlers.connectGmail(ctx.db, args);
  },
});

export const disconnectGmail = mutation({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    mode: v.optional(v.union(v.literal('pool'), v.literal('retire'), v.literal('delete'))),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return adminHandlers.disconnectGmail(ctx.db, args);
  },
});

export const verifyGmailConnection = mutation({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    includeSecrets: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return adminHandlers.verifyGmailConnection(ctx.db, args);
  },
});

export const listPool = query({
  args: { token: v.string() },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return adminHandlers.listPool(ctx.db);
  },
});

export const importPool = mutation({
  args: {
    token: v.string(),
    esims: v.optional(
      v.array(
        v.object({
          channelNumber: v.optional(v.number()),
          hubSlug: v.optional(v.string()),
          idx: v.optional(v.number()),
          carrier: v.string(),
          phoneNumber: v.string(),
          iccid: v.optional(v.string()),
          lpaUri: v.optional(v.string()),
          smdpAddress: v.optional(v.string()),
          matchingId: v.optional(v.string()),
          confirmationCode: v.optional(v.string()),
          eid: v.optional(v.string()),
          deviceId: v.optional(v.string()),
          planName: v.optional(v.string()),
          status: v.optional(v.string()),
          refillIntervalDays: v.optional(v.number()),
          nextRefillAt: v.optional(v.number()),
          lastActivityAt: v.optional(v.number()),
          activatedAt: v.optional(v.number()),
          notes: v.optional(v.string()),
        }),
      ),
    ),
    gmails: v.optional(
      v.array(
        v.object({
          channelNumber: v.optional(v.number()),
          hubSlug: v.optional(v.string()),
          idx: v.optional(v.number()),
          email: v.string(),
          password: v.optional(v.string()),
          appPassword: v.optional(v.string()),
          totpSecret: v.optional(v.string()),
          recoveryEmail: v.optional(v.string()),
          recoveryPhone: v.optional(v.string()),
          oauthRefreshToken: v.optional(v.string()),
          localGuideLevel: v.optional(v.number()),
          challengeCount: v.optional(v.number()),
          warmupStatus: v.optional(v.string()),
          proxyEndpoint: v.optional(v.string()),
          deviceId: v.optional(v.string()),
          notes: v.optional(v.string()),
        }),
      ),
    ),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return adminHandlers.importPool(ctx.db, args);
  },
});

export const assignFromPool = mutation({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    esimId: v.optional(v.string()),
    gmailId: v.optional(v.string()),
    autoPick: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return adminHandlers.assignFromPool(ctx.db, args);
  },
});

export const exportBindings = query({
  args: {
    token: v.string(),
    hubSlug: v.optional(v.string()),
    onlyConnected: v.optional(v.boolean()),
    includeSecrets: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    if (args.includeSecrets) {
      throw new Error('Unmasked secret export requires audited exportBindingsWithSecrets mutation');
    }
    return adminHandlers.exportBindings(ctx.db, {
      ...args,
      includeSecrets: false,
    });
  },
});

export const exportBindingsWithSecrets = mutation({
  args: {
    token: v.string(),
    hubSlug: v.optional(v.string()),
    onlyConnected: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return adminHandlers.exportBindings(ctx.db, {
      hubSlug: args.hubSlug,
      onlyConnected: args.onlyConnected,
      includeSecrets: true,
      actor: 'admin',
    });
  },
});
