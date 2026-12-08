import { v } from 'convex/values';
import {
  internalMutation,
  mutation,
  query,
  type DatabaseReader,
  type DatabaseWriter,
} from '../_generated/server';
import { requireAdminToken, resolveResident } from './admin';
import { characterWorkspacePaths } from './characterComputersLogic';
import {
  evaluateBounceBrake,
  normalizeStalwartRecipient,
  type BounceBrakeResult,
} from './stalwartOutboxLogic';

/**
 * Stalwart `@aitown.tv` outbound queue — Convex handlers (US-004).
 *
 * Flow: enqueue -> claim (mail daemon) -> ack. The bounce brake is evaluated on
 * every claim and every ack: when hard bounces exceed 3% (or complaints 0.1%),
 * an `operatorAlerts` row is upserted and further claims are refused. Queued
 * mail stays queued so nothing is lost while the brake is engaged.
 */

export const BRAKE_ALERT_CATEGORY = 'stalwart_bounce_brake';
export const BRAKE_REMEDIATION_CMD =
  'curl -s https://aitown.tv/admin-api/comms/stalwart/health -H "x-admin-token: $ADMIN_TOKEN"';
const MAX_SUBJECT_CHARS = 200;
const MAX_BODY_CHARS = 50_000;
const MAX_SMTP_RESPONSE_CHARS = 500;
const MAX_ERROR_CHARS = 1000;
/** A claim with no ack inside this window is considered abandoned by the mail daemon. */
export const STALE_CLAIM_MS = 10 * 60_000;
/** Singleton row key in `stalwartBrakeState` holding the operator reset cutoff & counters. */
export const BRAKE_STATE_KEY = 'stalwart_outbox_brake';
export const BRAKE_COUNTERS_VERSION = 1;

const ACK_STATUSES = ['sent', 'bounced', 'complained', 'failed', 'cancelled'] as const;
type AckStatus = (typeof ACK_STATUSES)[number];
const BOUNCE_TYPES = ['hard', 'soft'] as const;

type BrakeCounterSnapshot = {
  queuedCount: number;
  claimedCount: number;
  sentCount: number;
  bouncedCount: number;
  complainedCount: number;
  failedCount: number;
  cancelledCount: number;
  windowSentCount: number;
  windowBouncedCount: number;
  windowHardBounceCount: number;
  windowComplainedCount: number;
};

const STATUS_COUNTER_FIELD: Record<string, keyof BrakeCounterSnapshot> = {
  queued: 'queuedCount',
  claimed: 'claimedCount',
  sent: 'sentCount',
  bounced: 'bouncedCount',
  complained: 'complainedCount',
  failed: 'failedCount',
  cancelled: 'cancelledCount',
};

async function rowsByStatus(db: DatabaseReader, status: string): Promise<any[]> {
  return await db
    .query('stalwartOutbox')
    .withIndex('status', (q) => q.eq('status', status))
    .collect();
}

async function computeBrakeCountersFromDb(
  db: DatabaseReader,
  brakeResetAt: number,
): Promise<BrakeCounterSnapshot> {
  const [queued, claimed, sent, bounced, complained, failed, cancelled] = await Promise.all([
    rowsByStatus(db, 'queued'),
    rowsByStatus(db, 'claimed'),
    rowsByStatus(db, 'sent'),
    rowsByStatus(db, 'bounced'),
    rowsByStatus(db, 'complained'),
    rowsByStatus(db, 'failed'),
    rowsByStatus(db, 'cancelled'),
  ]);
  const inWindow = (r: any) => Number(r.updatedAt ?? 0) >= brakeResetAt;
  const sentInWindow = sent.filter(inWindow);
  const bouncedInWindow = bounced.filter(inWindow);
  const complainedInWindow = complained.filter(inWindow);
  return {
    queuedCount: queued.length,
    claimedCount: claimed.length,
    sentCount: sent.length,
    bouncedCount: bounced.length,
    complainedCount: complained.length,
    failedCount: failed.length,
    cancelledCount: cancelled.length,
    windowSentCount: sentInWindow.length,
    windowBouncedCount: bouncedInWindow.length,
    windowHardBounceCount: bouncedInWindow.filter((r) => r.bounceType === 'hard').length,
    windowComplainedCount: complainedInWindow.length,
  };
}

function brakeFromStateRow(row: Partial<BrakeCounterSnapshot>): BounceBrakeResult {
  const windowSent = Number(row.windowSentCount ?? 0);
  const windowBounced = Number(row.windowBouncedCount ?? 0);
  const windowHardBounce = Number(row.windowHardBounceCount ?? 0);
  const windowComplained = Number(row.windowComplainedCount ?? 0);
  return evaluateBounceBrake({
    sentCount: windowSent + windowBounced + windowComplained,
    hardBounceCount: windowHardBounce,
    complaintCount: windowComplained,
  });
}

async function ensureBrakeState(db: DatabaseWriter, nowMs: number): Promise<any> {
  const existing = await db
    .query('stalwartBrakeState')
    .withIndex('key', (q) => q.eq('key', BRAKE_STATE_KEY))
    .first();
  if (existing && existing.countersVersion === BRAKE_COUNTERS_VERSION) {
    return existing;
  }

  const brakeResetAt = Number(existing?.brakeResetAt ?? 0);
  const initial = await computeBrakeCountersFromDb(db, brakeResetAt);
  if (existing) {
    await db.patch(existing._id, {
      ...initial,
      countersVersion: BRAKE_COUNTERS_VERSION,
      updatedAt: nowMs,
    });
    return {
      ...existing,
      ...initial,
      countersVersion: BRAKE_COUNTERS_VERSION,
      updatedAt: nowMs,
    };
  }

  const stateDoc = {
    key: BRAKE_STATE_KEY,
    brakeResetAt: 0,
    updatedAt: nowMs,
    updatedBy: 'system-bootstrap',
    ...initial,
    countersVersion: BRAKE_COUNTERS_VERSION,
  };
  const _id = await db.insert('stalwartBrakeState', stateDoc);
  return { _id, ...stateDoc };
}

/** Brake inputs: terminal attempts = sent + bounced + complained since the last reset. */
async function loadBrake(db: DatabaseReader): Promise<BounceBrakeResult> {
  const row = await db
    .query('stalwartBrakeState')
    .withIndex('key', (q) => q.eq('key', BRAKE_STATE_KEY))
    .first();
  if (row && row.countersVersion === BRAKE_COUNTERS_VERSION) {
    return brakeFromStateRow(row);
  }
  const counters = await computeBrakeCountersFromDb(db, Number(row?.brakeResetAt ?? 0));
  return brakeFromStateRow(counters);
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function generateUniqueMailId(
  db: DatabaseReader,
  chNum: number,
  workspaceSlug: string,
  nowMs: number,
): Promise<string> {
  const recent = await db
    .query('stalwartOutbox')
    .withIndex('channelCreatedAt', (q) => q.eq('channelNumber', chNum))
    .order('desc')
    .take(50);
  const pattern = new RegExp(`^${escapeRegExp(workspaceSlug)}-mail-(\\d+)$`);
  let maxSeq = 0;
  for (const row of recent) {
    const m = pattern.exec(String(row.mailId ?? ''));
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
    }
  }
  for (let offset = 1; offset <= 20; offset++) {
    const candidate = `${workspaceSlug}-mail-${String(maxSeq + offset).padStart(4, '0')}`;
    const dup = await db
      .query('stalwartOutbox')
      .withIndex('mailId', (q) => q.eq('mailId', candidate))
      .first();
    if (!dup) return candidate;
  }
  return `${workspaceSlug}-mail-${nowMs}`;
}

function normalizeHeaderToken(value: string | undefined, field: string): {
  ok: true;
  value: string | undefined;
} | {
  ok: false;
  error: string;
} {
  if (value === undefined) return { ok: true, value: undefined };
  if (/[\r\n\u0000]/.test(value)) {
    return { ok: false, error: `${field} must not contain line breaks` };
  }
  const trimmed = value.trim();
  return { ok: true, value: trimmed === '' ? undefined : trimmed.slice(0, 500) };
}

function mergeReferences(parentRefs?: string, parentExternalId?: string): string | undefined {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const raw of [parentRefs, parentExternalId]) {
    if (!raw) continue;
    for (const part of raw.trim().split(/\s+/)) {
      if (!part || seen.has(part)) continue;
      seen.add(part);
      tokens.push(part);
    }
  }
  return tokens.length > 0 ? tokens.join(' ').slice(0, 500) : undefined;
}

/**
 * Upserts the single global brake alert. `upsertOpenAlert` dedupes per channel, but
 * the brake is fleet-wide, so this keeps one open alert of its own category.
 */
async function raiseBrakeAlert(
  db: DatabaseWriter,
  brake: BounceBrakeResult,
  nowMs: number,
): Promise<string> {
  const message = `Stalwart outbound brake TRIPPED: ${brake.reason}. sent=${brake.sentCount} hard=${brake.hardBounceCount} complaints=${brake.complaintCount}. Claims blocked until rates recover.`.slice(
    0,
    320,
  );
  const openAlerts = await db
    .query('operatorAlerts')
    .withIndex('statusTime', (q) => q.eq('status', 'open'))
    .collect();
  const existing = openAlerts.find((a) => a.category === BRAKE_ALERT_CATEGORY);

  if (existing) {
    await db.patch(existing._id, {
      severity: 'high',
      message,
      occurrences: (existing.occurrences ?? 1) + 1,
      updatedAt: nowMs,
    });
    return String(existing._id);
  }

  const alertId = await db.insert('operatorAlerts', {
    category: BRAKE_ALERT_CATEGORY,
    severity: 'high',
    status: 'open',
    message,
    remediationCmd: BRAKE_REMEDIATION_CMD,
    occurrences: 1,
    createdAt: nowMs,
    updatedAt: nowMs,
  });
  return String(alertId);
}

async function prepareStalwartEnqueuePayload(
  db: DatabaseReader,
  args: {
    channelNumber: number;
    toAddress?: string;
    subject?: string;
    body: string;
    fromAddress?: string;
    replyToCommId?: string;
    inReplyTo?: string;
    references?: string;
  },
) {
  const replyToCommId = args.replyToCommId?.trim() || undefined;
  let parentComm: any = null;
  if (replyToCommId) {
    const normParentId =
      typeof (db as any).normalizeId === 'function'
        ? (db as any).normalizeId('characterComms', replyToCommId)
        : replyToCommId;
    if (!normParentId) {
      return {
        ok: false as const,
        error: `Parent comm not found: ${replyToCommId}`,
        reasons: ['parent comm not found'],
      };
    }
    parentComm = await db.get(normParentId as any);
    if (!parentComm) {
      return {
        ok: false as const,
        error: `Parent comm not found: ${replyToCommId}`,
        reasons: ['parent comm not found'],
      };
    }
  }

  const rawToAddress =
    args.toAddress !== undefined
      ? args.toAddress
      : parentComm
        ? String(
            parentComm.direction === 'inbound'
              ? (parentComm.fromAddress || parentComm.peerAddress || '')
              : (parentComm.peerAddress || ''),
          )
        : '';

  const recipient = normalizeStalwartRecipient(rawToAddress);
  if (!recipient.valid) {
    return {
      ok: false as const,
      error: recipient.reasons.join('; '),
      reasons: recipient.reasons,
    };
  }

  if (args.subject !== undefined && /[\r\n\u0000]/.test(args.subject)) {
    return {
      ok: false as const,
      error: 'subject must not contain line breaks',
      reasons: ['subject must not contain line breaks'],
    };
  }
  let subject = (args.subject ?? '').trim();
  if (subject.length === 0 && args.subject === undefined && parentComm) {
    const parentSubj = String(parentComm.subject ?? '').trim();
    subject = parentSubj
      ? /^re:/i.test(parentSubj)
        ? parentSubj
        : `Re: ${parentSubj}`
      : 'Re: Note';
  }
  if (subject.length === 0) {
    return { ok: false as const, error: 'subject is required', reasons: ['subject is required'] };
  }
  if (/[\r\n\u0000]/.test(subject)) {
    return {
      ok: false as const,
      error: 'subject must not contain line breaks',
      reasons: ['subject must not contain line breaks'],
    };
  }

  const bodyText = (args.body ?? '').trim();
  if (bodyText.length === 0) {
    return { ok: false as const, error: 'body is required', reasons: ['body is required'] };
  }

  const inReplyToCheck = normalizeHeaderToken(args.inReplyTo, 'inReplyTo');
  if (!inReplyToCheck.ok) {
    return { ok: false as const, error: inReplyToCheck.error, reasons: [inReplyToCheck.error] };
  }
  const refsCheck = normalizeHeaderToken(args.references, 'references');
  if (!refsCheck.ok) {
    return { ok: false as const, error: refsCheck.error, reasons: [refsCheck.error] };
  }

  const parentInReplyTo = parentComm
    ? normalizeHeaderToken(
        (parentComm.externalId as string | undefined) ||
          (parentComm.inReplyTo as string | undefined),
        'inReplyTo',
      )
    : null;
  const resolvedInReplyTo =
    inReplyToCheck.value ?? (parentInReplyTo?.ok ? parentInReplyTo.value : undefined);
  const resolvedReferences =
    refsCheck.value ??
    (parentComm
      ? mergeReferences(
          parentComm.references as string | undefined,
          parentComm.externalId as string | undefined,
        )
      : undefined);

  const resident = await resolveResident(db, { channelNumber: args.channelNumber });
  const chNum = resident.channelNumber ?? Math.floor(args.channelNumber);
  const workspace = characterWorkspacePaths(chNum);

  const fromAddress = normalizeStalwartRecipient(
    args.fromAddress && args.fromAddress.trim() !== ''
      ? args.fromAddress
      : `${workspace.slug}@aitown.tv`,
  );
  if (!fromAddress.valid) {
    return {
      ok: false as const,
      error: `Invalid fromAddress: ${fromAddress.reasons.join('; ')}`,
      reasons: fromAddress.reasons,
    };
  }

  return {
    ok: true as const,
    resident,
    chNum,
    workspace,
    fromEmail: fromAddress.email,
    toEmail: recipient.email,
    subject: subject.slice(0, MAX_SUBJECT_CHARS),
    body: bodyText.slice(0, MAX_BODY_CHARS),
    replyToCommId,
    inReplyTo: resolvedInReplyTo,
    references: resolvedReferences,
  };
}

export const stalwartOutboxHandlers = {
  async enqueueStalwartMail(
    db: DatabaseWriter,
    args: {
      channelNumber: number;
      toAddress?: string;
      subject?: string;
      body: string;
      fromAddress?: string;
      replyToCommId?: string;
      inReplyTo?: string;
      references?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const prep = await prepareStalwartEnqueuePayload(db, args);
    if (!prep.ok) return prep;

    const state = await ensureBrakeState(db, nowMs);
    const mailId = await generateUniqueMailId(db, prep.chNum, prep.workspace.slug, nowMs);

    await db.insert('stalwartOutbox', {
      mailId,
      hubSlug: prep.resident.hubSlug,
      idx: prep.resident.idx,
      channelNumber: prep.chNum,
      characterName: prep.resident.name,
      fromAddress: prep.fromEmail,
      toAddress: prep.toEmail,
      subject: prep.subject,
      body: prep.body,
      ...(prep.replyToCommId ? { replyToCommId: prep.replyToCommId } : {}),
      ...(prep.inReplyTo ? { inReplyTo: prep.inReplyTo } : {}),
      ...(prep.references ? { references: prep.references } : {}),
      status: 'queued',
      attempts: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    await db.patch(state._id, {
      queuedCount: Number(state.queuedCount ?? 0) + 1,
      updatedAt: nowMs,
    });

    const commId = await db.insert('characterComms', {
      hubSlug: prep.resident.hubSlug,
      idx: prep.resident.idx,
      channelNumber: prep.chNum,
      characterName: prep.resident.name,
      direction: 'outbound',
      channel: 'gmail',
      peerAddress: prep.toEmail,
      fromAddress: prep.fromEmail,
      toAddress: prep.toEmail,
      subject: prep.subject,
      body: prep.body,
      status: 'queued',
      mailId,
      ...(prep.replyToCommId ? { replyToCommId: prep.replyToCommId } : {}),
      ...(prep.inReplyTo ? { inReplyTo: prep.inReplyTo } : {}),
      ...(prep.references ? { references: prep.references } : {}),
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    return {
      ok: true as const,
      mailId,
      commId: String(commId),
      channelNumber: prep.chNum,
      hubSlug: prep.resident.hubSlug,
      idx: prep.resident.idx,
      characterName: prep.resident.name,
      fromAddress: prep.fromEmail,
      toAddress: prep.toEmail,
      subject: prep.subject,
      body: prep.body,
      replyToCommId: prep.replyToCommId,
      inReplyTo: prep.inReplyTo,
      references: prep.references,
      status: 'queued' as const,
      createdAt: nowMs,
      updatedAt: nowMs,
    };
  },

  async enqueueStalwartReplyFromComm(
    db: DatabaseWriter,
    args: {
      commId: string;
      channelNumber: number;
      toAddress?: string;
      subject?: string;
      body: string;
      fromAddress?: string;
      replyToCommId?: string;
      inReplyTo?: string;
      references?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const prep = await prepareStalwartEnqueuePayload(db, args);
    if (!prep.ok) return prep;

    const normCommId =
      typeof (db as any).normalizeId === 'function'
        ? (db as any).normalizeId('characterComms', args.commId)
        : args.commId;
    if (!normCommId) {
      return { ok: false as const, error: `Comm not found: ${args.commId}`, reasons: ['comm not found'] };
    }
    const existingComm: any = await db.get(normCommId as any);
    if (!existingComm) {
      return { ok: false as const, error: `Comm not found: ${args.commId}`, reasons: ['comm not found'] };
    }

    const state = await ensureBrakeState(db, nowMs);
    const mailId = await generateUniqueMailId(db, prep.chNum, prep.workspace.slug, nowMs);

    await db.insert('stalwartOutbox', {
      mailId,
      hubSlug: prep.resident.hubSlug,
      idx: prep.resident.idx,
      channelNumber: prep.chNum,
      characterName: prep.resident.name,
      fromAddress: prep.fromEmail,
      toAddress: prep.toEmail,
      subject: prep.subject,
      body: prep.body,
      ...(prep.replyToCommId ? { replyToCommId: prep.replyToCommId } : {}),
      ...(prep.inReplyTo ? { inReplyTo: prep.inReplyTo } : {}),
      ...(prep.references ? { references: prep.references } : {}),
      status: 'queued',
      attempts: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    await db.patch(state._id, {
      queuedCount: Number(state.queuedCount ?? 0) + 1,
      updatedAt: nowMs,
    });

    await db.patch(existingComm._id, {
      status: 'queued',
      fromAddress: prep.fromEmail,
      toAddress: prep.toEmail,
      subject: prep.subject,
      body: prep.body,
      mailId,
      ...(prep.inReplyTo ? { inReplyTo: prep.inReplyTo } : {}),
      ...(prep.references ? { references: prep.references } : {}),
      updatedAt: nowMs,
    });

    return {
      ok: true as const,
      mailId,
      commId: String(existingComm._id),
      channelNumber: prep.chNum,
      hubSlug: prep.resident.hubSlug,
      idx: prep.resident.idx,
      characterName: prep.resident.name,
      fromAddress: prep.fromEmail,
      toAddress: prep.toEmail,
      subject: prep.subject,
      body: prep.body,
      replyToCommId: prep.replyToCommId,
      inReplyTo: prep.inReplyTo,
      references: prep.references,
      status: 'queued' as const,
      createdAt: nowMs,
      updatedAt: nowMs,
    };
  },

  async claimStalwartOutbox(
    db: DatabaseWriter,
    args: { workerId: string; channelNumber?: number; nowMs?: number },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const state = await ensureBrakeState(db, nowMs);
    const brake = brakeFromStateRow(state);
    if (brake.tripped) {
      const alertId = await raiseBrakeAlert(db, brake, nowMs);
      return {
        ok: false as const,
        tripped: true,
        job: null,
        reason: `Outbound brake engaged: ${brake.reason}`,
        alertId,
        brake,
      };
    }

    let candidate: any = null;
    if (args.channelNumber !== undefined) {
      const chNum = Math.floor(args.channelNumber);
      const rows = await db
        .query('stalwartOutbox')
        .withIndex('statusCreatedAt', (q) => q.eq('status', 'queued'))
        .order('asc')
        .take(200);
      candidate = rows.find((r) => r.channelNumber === chNum) ?? null;
    } else {
      candidate = await db
        .query('stalwartOutbox')
        .withIndex('statusCreatedAt', (q) => q.eq('status', 'queued'))
        .order('asc')
        .first();
    }

    if (!candidate) {
      return {
        ok: false as const,
        tripped: false,
        job: null,
        reason: 'No queued Stalwart mail available',
        brake,
      };
    }

    const attempts = (candidate.attempts ?? 0) + 1;
    await db.patch(candidate._id, {
      status: 'claimed',
      workerId: args.workerId,
      claimedAt: nowMs,
      attempts,
      updatedAt: nowMs,
    });

    await db.patch(state._id, {
      queuedCount: Math.max(0, Number(state.queuedCount ?? 0) - 1),
      claimedCount: Number(state.claimedCount ?? 0) + 1,
      updatedAt: nowMs,
    });

    return {
      ok: true as const,
      tripped: false,
      job: {
        mailId: candidate.mailId,
        channelNumber: candidate.channelNumber,
        hubSlug: candidate.hubSlug,
        idx: candidate.idx,
        characterName: candidate.characterName,
        fromAddress: candidate.fromAddress,
        toAddress: candidate.toAddress,
        subject: candidate.subject,
        body: candidate.body,
        replyToCommId: candidate.replyToCommId as string | undefined,
        inReplyTo: candidate.inReplyTo as string | undefined,
        references: candidate.references as string | undefined,
        attempts,
        workerId: args.workerId,
        claimedAt: nowMs,
      },
      brake,
    };
  },

  async ackStalwartDelivery(
    db: DatabaseWriter,
    args: {
      mailId: string;
      status: string;
      channelNumber?: number;
      bounceType?: string;
      smtpCode?: number;
      smtpResponse?: string;
      error?: string;
      workerId?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const mailId = (args.mailId ?? '').trim();
    if (mailId === '') {
      return { ok: false as const, error: 'mailId is required' };
    }

    const status = (args.status ?? '').trim().toLowerCase() as AckStatus;
    if (!ACK_STATUSES.includes(status)) {
      return {
        ok: false as const,
        error: `status must be one of ${ACK_STATUSES.join(', ')}`,
      };
    }

    let bounceType: string | undefined;
    if (status === 'bounced') {
      bounceType = (args.bounceType ?? '').trim().toLowerCase();
      if (!BOUNCE_TYPES.includes(bounceType as (typeof BOUNCE_TYPES)[number])) {
        return { ok: false as const, error: 'bounceType (hard|soft) is required when bounced' };
      }
    }

    const state = await ensureBrakeState(db, nowMs);

    const row = await db
      .query('stalwartOutbox')
      .withIndex('mailId', (q) => q.eq('mailId', mailId))
      .first();
    if (!row || (args.channelNumber !== undefined && row.channelNumber !== Math.floor(args.channelNumber))) {
      return { ok: false as const, error: `Stalwart mail not found: ${mailId}` };
    }
    if (!['claimed', 'queued', 'sent', 'bounced', 'complained'].includes(row.status)) {
      return {
        ok: false as const,
        error: `Cannot ack Stalwart mail ${mailId} in status "${row.status}"`,
      };
    }
    if (status === 'cancelled' && row.status !== 'queued') {
      return {
        ok: false as const,
        error: `Only queued mail can be cancelled; ${mailId} is ${row.status}`,
      };
    }

    const patchFields: Record<string, any> = {
      status,
      bounceType,
      smtpCode: args.smtpCode,
      smtpResponse: args.smtpResponse?.slice(0, MAX_SMTP_RESPONSE_CHARS),
      error: args.error?.slice(0, MAX_ERROR_CHARS),
      workerId: args.workerId ?? row.workerId,
      updatedAt: nowMs,
    };
    if (status === 'sent' && row.sentAt === undefined) {
      patchFields.sentAt = nowMs;
    }
    await db.patch(row._id, patchFields);

    const nextCounters: BrakeCounterSnapshot = {
      queuedCount: Number(state.queuedCount ?? 0),
      claimedCount: Number(state.claimedCount ?? 0),
      sentCount: Number(state.sentCount ?? 0),
      bouncedCount: Number(state.bouncedCount ?? 0),
      complainedCount: Number(state.complainedCount ?? 0),
      failedCount: Number(state.failedCount ?? 0),
      cancelledCount: Number(state.cancelledCount ?? 0),
      windowSentCount: Number(state.windowSentCount ?? 0),
      windowBouncedCount: Number(state.windowBouncedCount ?? 0),
      windowHardBounceCount: Number(state.windowHardBounceCount ?? 0),
      windowComplainedCount: Number(state.windowComplainedCount ?? 0),
    };

    const prevStatus = String(row.status);
    const prevField = STATUS_COUNTER_FIELD[prevStatus];
    const nextField = STATUS_COUNTER_FIELD[status];
    if (prevField && nextField && prevField !== nextField) {
      nextCounters[prevField] = Math.max(0, nextCounters[prevField] - 1);
      nextCounters[nextField] += 1;
    }

    const brakeResetAt = Number(state.brakeResetAt ?? 0);
    const prevInWindow = Number(row.updatedAt ?? 0) >= brakeResetAt;
    if (prevInWindow) {
      if (prevStatus === 'sent') {
        nextCounters.windowSentCount = Math.max(0, nextCounters.windowSentCount - 1);
      } else if (prevStatus === 'bounced') {
        nextCounters.windowBouncedCount = Math.max(0, nextCounters.windowBouncedCount - 1);
        if (row.bounceType === 'hard') {
          nextCounters.windowHardBounceCount = Math.max(0, nextCounters.windowHardBounceCount - 1);
        }
      } else if (prevStatus === 'complained') {
        nextCounters.windowComplainedCount = Math.max(0, nextCounters.windowComplainedCount - 1);
      }
    }

    if (nowMs >= brakeResetAt) {
      if (status === 'sent') {
        nextCounters.windowSentCount += 1;
      } else if (status === 'bounced') {
        nextCounters.windowBouncedCount += 1;
        if (bounceType === 'hard') {
          nextCounters.windowHardBounceCount += 1;
        }
      } else if (status === 'complained') {
        nextCounters.windowComplainedCount += 1;
      }
    }

    await db.patch(state._id, {
      ...nextCounters,
      updatedAt: nowMs,
    });

    const brake = brakeFromStateRow(nextCounters);
    const alertId = brake.tripped ? await raiseBrakeAlert(db, brake, nowMs) : undefined;

    return {
      ok: true as const,
      mailId,
      channelNumber: row.channelNumber as number,
      status,
      bounceType: bounceType ?? null,
      sentAt: patchFields.sentAt ?? row.sentAt ?? null,
      brake,
      alertId,
    };
  },

  /**
   * Crash recovery: requeue rows claimed more than `staleAfterMs` (default 10 min) ago.
   * The mail daemon may have died mid-send, so the row goes back to `queued` with its
   * claim cleared; `attempts` is preserved so poison mail still shows up in the queue.
   */
  async reclaimStaleStalwartClaims(
    db: DatabaseWriter,
    args: { staleAfterMs?: number; nowMs?: number },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const staleAfterMs = Math.max(1000, Math.floor(args.staleAfterMs ?? STALE_CLAIM_MS));
    const state = await ensureBrakeState(db, nowMs);
    const claimedRows = await db
      .query('stalwartOutbox')
      .withIndex('statusCreatedAt', (q) => q.eq('status', 'claimed'))
      .order('asc')
      .take(500);

    const reclaimed: Array<{
      mailId: string;
      channelNumber: number;
      workerId: string | null;
      attempts: number;
      claimedAt: number;
      staleForMs: number;
    }> = [];

    for (const row of claimedRows) {
      const claimedAt = Number(row.claimedAt ?? row.updatedAt ?? row.createdAt ?? 0);
      const staleForMs = nowMs - claimedAt;
      if (!Number.isFinite(staleForMs) || staleForMs < staleAfterMs) continue;

      await db.patch(row._id, {
        status: 'queued',
        workerId: undefined,
        claimedAt: undefined,
        error: `reclaimed stale claim: worker ${
          row.workerId ?? 'unknown'
        } silent for ${Math.round(staleForMs / 1000)}s`.slice(0, MAX_ERROR_CHARS),
        updatedAt: nowMs,
      });

      reclaimed.push({
        mailId: row.mailId,
        channelNumber: row.channelNumber,
        workerId: row.workerId ?? null,
        attempts: row.attempts ?? 0,
        claimedAt,
        staleForMs,
      });
    }

    if (reclaimed.length > 0) {
      await db.patch(state._id, {
        claimedCount: Math.max(0, Number(state.claimedCount ?? 0) - reclaimed.length),
        queuedCount: Number(state.queuedCount ?? 0) + reclaimed.length,
        updatedAt: nowMs,
      });
    }

    return {
      ok: true as const,
      nowMs,
      staleAfterMs,
      reclaimedCount: reclaimed.length,
      reclaimed,
    };
  },

  /**
   * Operator brake reset: resolves every open `stalwart_bounce_brake` alert and records
   * `brakeResetAt`, the cutoff before which prior bounces/complaints no longer count.
   * New bounces after the reset re-trip the brake normally.
   */
  async resetStalwartBounceBrake(
    db: DatabaseWriter,
    args: { nowMs?: number; resetBy?: string },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const resetBy = (args.resetBy ?? 'operator').trim().slice(0, 120) || 'operator';

    const state = await ensureBrakeState(db, nowMs);
    await db.patch(state._id, {
      brakeResetAt: nowMs,
      windowSentCount: 0,
      windowBouncedCount: 0,
      windowHardBounceCount: 0,
      windowComplainedCount: 0,
      updatedAt: nowMs,
      updatedBy: resetBy,
    });

    const openAlerts = await db
      .query('operatorAlerts')
      .withIndex('statusTime', (q) => q.eq('status', 'open'))
      .collect();
    const brakeAlerts = openAlerts.filter((a: any) => a.category === BRAKE_ALERT_CATEGORY);
    for (const alert of brakeAlerts as any[]) {
      await db.patch(alert._id, {
        status: 'resolved',
        resolvedAt: nowMs,
        resolvedBy: resetBy,
        updatedAt: nowMs,
      });
    }

    const brake = brakeFromStateRow({
      windowSentCount: 0,
      windowBouncedCount: 0,
      windowHardBounceCount: 0,
      windowComplainedCount: 0,
    });
    return {
      ok: true as const,
      brakeResetAt: nowMs,
      resetBy,
      resolvedAlerts: brakeAlerts.length,
      alertIds: brakeAlerts.map((a: any) => String(a._id)),
      tripped: brake.tripped,
      brake,
    };
  },

  async getStalwartHealth(db: DatabaseReader) {
    const state = await db
      .query('stalwartBrakeState')
      .withIndex('key', (q) => q.eq('key', BRAKE_STATE_KEY))
      .first();
    const counters: BrakeCounterSnapshot =
      state && state.countersVersion === BRAKE_COUNTERS_VERSION
        ? {
            queuedCount: Number(state.queuedCount ?? 0),
            claimedCount: Number(state.claimedCount ?? 0),
            sentCount: Number(state.sentCount ?? 0),
            bouncedCount: Number(state.bouncedCount ?? 0),
            complainedCount: Number(state.complainedCount ?? 0),
            failedCount: Number(state.failedCount ?? 0),
            cancelledCount: Number(state.cancelledCount ?? 0),
            windowSentCount: Number(state.windowSentCount ?? 0),
            windowBouncedCount: Number(state.windowBouncedCount ?? 0),
            windowHardBounceCount: Number(state.windowHardBounceCount ?? 0),
            windowComplainedCount: Number(state.windowComplainedCount ?? 0),
          }
        : await computeBrakeCountersFromDb(db, Number(state?.brakeResetAt ?? 0));

    const brake = brakeFromStateRow(counters);

    return {
      ok: true as const,
      tripped: brake.tripped,
      reason: brake.reason,
      queue: {
        queued: counters.queuedCount,
        claimed: counters.claimedCount,
        sent: counters.sentCount,
        bounced: counters.bouncedCount,
        complained: counters.complainedCount,
        failed: counters.failedCount,
        cancelled: counters.cancelledCount,
      },
      deliverability: {
        sentCount: brake.sentCount,
        hardBounceCount: brake.hardBounceCount,
        complaintCount: brake.complaintCount,
        hardBounceRate: brake.hardBounceRate,
        complaintRate: brake.complaintRate,
        sampled: brake.sampled,
        minSampleSize: brake.minSampleSize,
      },
      alertCategory: BRAKE_ALERT_CATEGORY,
    };
  },

  async listStalwartOutbox(
    db: DatabaseReader,
    args: { channelNumber?: number; status?: string; limit?: number },
  ) {
    const rawLimit = args.limit;
    const limit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.min(Math.max(Math.floor(rawLimit), 1), 100)
        : 30;
    const statusFilter = args.status?.trim().toLowerCase() || undefined;
    const chFilter =
      typeof args.channelNumber === 'number' && Number.isFinite(args.channelNumber)
        ? Math.floor(args.channelNumber)
        : undefined;

    let rows: any[];
    if (chFilter !== undefined) {
      const fetched = await db
        .query('stalwartOutbox')
        .withIndex('channelCreatedAt', (q) => q.eq('channelNumber', chFilter))
        .order('desc')
        .take(statusFilter ? Math.max(limit * 4, 200) : limit);
      rows = statusFilter ? fetched.filter((r) => r.status === statusFilter).slice(0, limit) : fetched;
    } else if (statusFilter) {
      rows = await db
        .query('stalwartOutbox')
        .withIndex('statusCreatedAt', (q) => q.eq('status', statusFilter))
        .order('desc')
        .take(limit);
    } else {
      rows = await db
        .query('stalwartOutbox')
        .withIndex('createdAt')
        .order('desc')
        .take(limit);
    }

    const items = rows.map((r) => ({
      mailId: r.mailId as string,
      channelNumber: r.channelNumber as number,
      hubSlug: r.hubSlug as string,
      idx: r.idx as number,
      characterName: r.characterName as string,
      fromAddress: r.fromAddress as string,
      toAddress: r.toAddress as string,
      subject: r.subject as string,
      body: r.body as string,
      replyToCommId: r.replyToCommId as string | undefined,
      inReplyTo: r.inReplyTo as string | undefined,
      references: r.references as string | undefined,
      status: r.status as string,
      attempts: Number(r.attempts ?? 0),
      bounceType: r.bounceType as string | undefined,
      smtpCode: r.smtpCode as number | undefined,
      smtpResponse: r.smtpResponse as string | undefined,
      error: r.error as string | undefined,
      claimedAt: r.claimedAt as number | undefined,
      sentAt: r.sentAt as number | undefined,
      createdAt: r.createdAt as number,
      updatedAt: r.updatedAt as number,
    }));

    return {
      ok: true as const,
      items,
      count: items.length,
    };
  },
};

export const enqueueStalwartMail = mutation({
  args: {
    token: v.string(),
    channelNumber: v.number(),
    toAddress: v.optional(v.string()),
    subject: v.optional(v.string()),
    body: v.string(),
    fromAddress: v.optional(v.string()),
    replyToCommId: v.optional(v.string()),
    inReplyTo: v.optional(v.string()),
    references: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await stalwartOutboxHandlers.enqueueStalwartMail(ctx.db, args);
  },
});

export const enqueueStalwartReplyFromCommInternal = internalMutation({
  args: {
    commId: v.string(),
    channelNumber: v.number(),
    toAddress: v.optional(v.string()),
    subject: v.optional(v.string()),
    body: v.string(),
    fromAddress: v.optional(v.string()),
    replyToCommId: v.optional(v.string()),
    inReplyTo: v.optional(v.string()),
    references: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return await stalwartOutboxHandlers.enqueueStalwartReplyFromComm(ctx.db, args);
  },
});

export const claimStalwartOutbox = mutation({
  args: { token: v.string(), workerId: v.string(), channelNumber: v.optional(v.number()) },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await stalwartOutboxHandlers.claimStalwartOutbox(ctx.db, args);
  },
});

export const ackStalwartDelivery = mutation({
  args: {
    token: v.string(),
    mailId: v.string(),
    status: v.string(),
    channelNumber: v.optional(v.number()),
    bounceType: v.optional(v.string()),
    smtpCode: v.optional(v.number()),
    smtpResponse: v.optional(v.string()),
    error: v.optional(v.string()),
    workerId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await stalwartOutboxHandlers.ackStalwartDelivery(ctx.db, args);
  },
});

export const getStalwartHealth = query({
  args: { token: v.string() },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await stalwartOutboxHandlers.getStalwartHealth(ctx.db);
  },
});

export const listStalwartOutbox = query({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    status: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await stalwartOutboxHandlers.listStalwartOutbox(ctx.db, args);
  },
});

export const reclaimStaleStalwartClaims = mutation({
  args: { token: v.string(), staleAfterMs: v.optional(v.number()) },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await stalwartOutboxHandlers.reclaimStaleStalwartClaims(ctx.db, {
      staleAfterMs: args.staleAfterMs,
    });
  },
});

export const resetStalwartBounceBrake = mutation({
  args: { token: v.string(), resetBy: v.optional(v.string()) },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await stalwartOutboxHandlers.resetStalwartBounceBrake(ctx.db, {
      resetBy: args.resetBy,
    });
  },
});

/** Cron entrypoint (convex/crons.ts) — no admin token needed inside the deployment. */
export const reclaimStaleStalwartClaimsInternal = internalMutation({
  args: {},
  handler: async (ctx) => {
    return await stalwartOutboxHandlers.reclaimStaleStalwartClaims(ctx.db, {});
  },
});
