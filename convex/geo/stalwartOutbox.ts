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
/** Singleton row key in `stalwartBrakeState` holding the operator reset cutoff. */
export const BRAKE_STATE_KEY = 'stalwart_outbox_brake';

const ACK_STATUSES = ['sent', 'bounced', 'complained', 'failed'] as const;
type AckStatus = (typeof ACK_STATUSES)[number];
const BOUNCE_TYPES = ['hard', 'soft'] as const;

async function rowsByStatus(db: DatabaseReader, status: string): Promise<any[]> {
  return await db
    .query('stalwartOutbox')
    .withIndex('status', (q) => q.eq('status', status))
    .collect();
}

/**
 * Operator-set cutoff: deliveries finished before `brakeResetAt` no longer count
 * toward the brake, so an acknowledged bad batch cannot keep claims frozen.
 */
async function loadBrakeResetAt(db: DatabaseReader): Promise<number> {
  const row = await db
    .query('stalwartBrakeState')
    .withIndex('key', (q) => q.eq('key', BRAKE_STATE_KEY))
    .first();
  return Number(row?.brakeResetAt ?? 0);
}

/** Brake inputs: terminal attempts = sent + bounced + complained since the last reset. */
async function loadBrake(db: DatabaseReader): Promise<BounceBrakeResult> {
  const [sent, bounced, complained, brakeResetAt] = await Promise.all([
    rowsByStatus(db, 'sent'),
    rowsByStatus(db, 'bounced'),
    rowsByStatus(db, 'complained'),
    loadBrakeResetAt(db),
  ]);
  const counted = (rows: any[]) => rows.filter((r) => Number(r.updatedAt ?? 0) >= brakeResetAt);
  const sentInWindow = counted(sent);
  const bouncedInWindow = counted(bounced);
  const complainedInWindow = counted(complained);
  return evaluateBounceBrake({
    sentCount: sentInWindow.length + bouncedInWindow.length + complainedInWindow.length,
    hardBounceCount: bouncedInWindow.filter((r) => r.bounceType === 'hard').length,
    complaintCount: complainedInWindow.length,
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
    const claimedRows = await rowsByStatus(db, 'claimed');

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

    const existing = await db
      .query('stalwartBrakeState')
      .withIndex('key', (q) => q.eq('key', BRAKE_STATE_KEY))
      .first();
    if (existing) {
      await db.patch(existing._id, { brakeResetAt: nowMs, updatedAt: nowMs, updatedBy: resetBy });
    } else {
      await db.insert('stalwartBrakeState', {
        key: BRAKE_STATE_KEY,
        brakeResetAt: nowMs,
        updatedAt: nowMs,
        updatedBy: resetBy,
      });
    }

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

    const brake = await loadBrake(db);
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
