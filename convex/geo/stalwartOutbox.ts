import { v } from 'convex/values';
import { mutation, query, type DatabaseReader, type DatabaseWriter } from '../_generated/server';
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

const ACK_STATUSES = ['sent', 'bounced', 'complained', 'failed'] as const;
type AckStatus = (typeof ACK_STATUSES)[number];
const BOUNCE_TYPES = ['hard', 'soft'] as const;

async function rowsByStatus(db: DatabaseReader, status: string): Promise<any[]> {
  return await db
    .query('stalwartOutbox')
    .withIndex('status', (q) => q.eq('status', status))
    .collect();
}

/** Brake inputs: terminal attempts = sent + bounced + complained. */
async function loadBrake(db: DatabaseReader): Promise<BounceBrakeResult> {
  const [sent, bounced, complained] = await Promise.all([
    rowsByStatus(db, 'sent'),
    rowsByStatus(db, 'bounced'),
    rowsByStatus(db, 'complained'),
  ]);
  return evaluateBounceBrake({
    sentCount: sent.length + bounced.length + complained.length,
    hardBounceCount: bounced.filter((r) => r.bounceType === 'hard').length,
    complaintCount: complained.length,
  });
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

export const stalwartOutboxHandlers = {
  async enqueueStalwartMail(
    db: DatabaseWriter,
    args: {
      channelNumber: number;
      toAddress: string;
      subject: string;
      body: string;
      fromAddress?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const recipient = normalizeStalwartRecipient(args.toAddress);
    if (!recipient.valid) {
      return {
        ok: false as const,
        error: recipient.reasons.join('; '),
        reasons: recipient.reasons,
      };
    }

    const subject = (args.subject ?? '').trim();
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

    const existing = await db
      .query('stalwartOutbox')
      .withIndex('channelNumber', (q) => q.eq('channelNumber', chNum))
      .collect();
    const mailId = `${workspace.slug}-mail-${String(existing.length + 1).padStart(4, '0')}`;

    await db.insert('stalwartOutbox', {
      mailId,
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: chNum,
      characterName: resident.name,
      fromAddress: fromAddress.email,
      toAddress: recipient.email,
      subject: subject.slice(0, MAX_SUBJECT_CHARS),
      body: bodyText.slice(0, MAX_BODY_CHARS),
      status: 'queued',
      attempts: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    return {
      ok: true as const,
      mailId,
      channelNumber: chNum,
      characterName: resident.name,
      fromAddress: fromAddress.email,
      toAddress: recipient.email,
      subject: subject.slice(0, MAX_SUBJECT_CHARS),
      status: 'queued' as const,
      createdAt: nowMs,
    };
  },

  async claimStalwartOutbox(
    db: DatabaseWriter,
    args: { workerId: string; channelNumber?: number; nowMs?: number },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const brake = await loadBrake(db);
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
        .withIndex('channelNumber', (q) => q.eq('channelNumber', chNum))
        .collect();
      candidate =
        rows.filter((r) => r.status === 'queued').sort((a, b) => a.createdAt - b.createdAt)[0] ??
        null;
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

    let row: any = null;
    if (args.channelNumber !== undefined) {
      const rows = await db
        .query('stalwartOutbox')
        .withIndex('channelNumber', (q) => q.eq('channelNumber', Math.floor(args.channelNumber!)))
        .collect();
      row = rows.find((r) => r.mailId === mailId) ?? null;
    } else {
      for (const candidateStatus of ['claimed', 'queued']) {
        const rows = await rowsByStatus(db, candidateStatus);
        row = rows.find((r) => r.mailId === mailId) ?? null;
        if (row) break;
      }
    }
    if (!row) {
      return { ok: false as const, error: `Stalwart mail not found: ${mailId}` };
    }

    await db.patch(row._id, {
      status,
      bounceType,
      sentAt: status === 'sent' || status === 'complained' ? nowMs : undefined,
      smtpCode: args.smtpCode,
      smtpResponse: args.smtpResponse?.slice(0, MAX_SMTP_RESPONSE_CHARS),
      error: args.error?.slice(0, MAX_ERROR_CHARS),
      workerId: args.workerId ?? row.workerId,
      updatedAt: nowMs,
    });

    const brake = await loadBrake(db);
    const alertId = brake.tripped ? await raiseBrakeAlert(db, brake, nowMs) : undefined;

    return {
      ok: true as const,
      mailId,
      channelNumber: row.channelNumber as number,
      status,
      bounceType: bounceType ?? null,
      brake,
      alertId,
    };
  },

  async getStalwartHealth(db: DatabaseReader) {
    const brake = await loadBrake(db);
    const [queued, claimed, failed, cancelled] = await Promise.all([
      rowsByStatus(db, 'queued'),
      rowsByStatus(db, 'claimed'),
      rowsByStatus(db, 'failed'),
      rowsByStatus(db, 'cancelled'),
    ]);

    return {
      ok: true as const,
      tripped: brake.tripped,
      reason: brake.reason,
      queue: {
        queued: queued.length,
        claimed: claimed.length,
        failed: failed.length,
        cancelled: cancelled.length,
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
};

export const enqueueStalwartMail = mutation({
  args: {
    token: v.string(),
    channelNumber: v.number(),
    toAddress: v.string(),
    subject: v.string(),
    body: v.string(),
    fromAddress: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await stalwartOutboxHandlers.enqueueStalwartMail(ctx.db, args);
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
