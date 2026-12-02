import { v } from 'convex/values';
import {
  internalMutation,
  mutation,
  query,
  type DatabaseReader,
  type DatabaseWriter,
} from '../_generated/server';
import { requireAdminToken, writeAudit } from './admin';
import { maskEmail, maskPhone } from './identityVault';
import { evaluateGmailWarmupStage } from './warmupLogic';

const DAY_MS = 86_400_000;
const SIM_REFILL_WARN_DAYS = 7;
const SIM_KEEPALIVE_DAYS = 45;

export const operatorAlertsHandlers = {
  async upsertOpenAlert(
    db: DatabaseWriter,
    args: {
      hubSlug?: string;
      idx?: number;
      channelNumber?: number;
      characterName?: string;
      category: string;
      severity: 'high' | 'medium';
      message: string;
      remediationCmd?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const existing =
      args.channelNumber !== undefined
        ? await db
            .query('operatorAlerts')
            .withIndex('channelCategory', (q) =>
              q
                .eq('channelNumber', args.channelNumber)
                .eq('category', args.category)
                .eq('status', 'open'),
            )
            .first()
        : null;

    if (existing) {
      await db.patch(existing._id, {
        severity: args.severity,
        message: args.message.slice(0, 320),
        remediationCmd: args.remediationCmd ?? existing.remediationCmd,
        occurrences: (existing.occurrences ?? 1) + 1,
        updatedAt: nowMs,
      });
      return { alertId: String(existing._id), deduplicated: true };
    }

    const alertId = await db.insert('operatorAlerts', {
      hubSlug: args.hubSlug,
      idx: args.idx,
      channelNumber: args.channelNumber,
      characterName: args.characterName,
      category: args.category,
      severity: args.severity,
      status: 'open',
      message: args.message.slice(0, 320),
      remediationCmd: args.remediationCmd,
      occurrences: 1,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    return { alertId: String(alertId), deduplicated: false };
  },

  async listAlerts(
    db: DatabaseReader,
    args: { status?: string; limit?: number },
  ) {
    const status = (args.status ?? 'open').trim().toLowerCase();
    const limit = Math.min(Math.max(Math.floor(args.limit ?? 50), 1), 200);
    const rows = await db
      .query('operatorAlerts')
      .withIndex('statusTime', (q) => q.eq('status', status))
      .order('desc')
      .take(limit);
    return {
      status,
      count: rows.length,
      items: rows.map((r) => ({
        _id: String(r._id),
        hubSlug: r.hubSlug,
        idx: r.idx,
        channelNumber: r.channelNumber,
        characterName: r.characterName,
        category: r.category,
        severity: r.severity,
        status: r.status,
        message: r.message,
        remediationCmd: r.remediationCmd,
        occurrences: r.occurrences,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        resolvedAt: r.resolvedAt,
        resolvedBy: r.resolvedBy,
      })),
    };
  },

  async resolveAlert(
    db: DatabaseWriter,
    args: { alertId: string; actor?: string; nowMs?: number },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const row: any = await db.get(args.alertId as any);
    if (!row) throw new Error('Operator alert not found');
    await db.patch(row._id, {
      status: 'resolved',
      resolvedAt: nowMs,
      resolvedBy: args.actor ?? 'admin',
      updatedAt: nowMs,
    });
    return { ok: true, alertId: String(row._id), status: 'resolved' };
  },

  async quarantineCharacterGmail(
    db: DatabaseWriter,
    args: {
      gmailId: string;
      hubSlug?: string;
      idx?: number;
      channelNumber?: number;
      characterName?: string;
      email?: string;
      reason: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const gmailDoc: any = await db.get(args.gmailId as any);
    if (!gmailDoc) return { ok: false, reason: 'gmail_not_found' };

    const nextChallenges = (gmailDoc.challengeCount ?? 0) + 1;
    await db.patch(gmailDoc._id, {
      warmupStatus: 'challenged',
      challengeCount: nextChallenges,
      verificationState: 'challenged_quarantined',
      notes: args.reason.slice(0, 240),
      updatedAt: nowMs,
      updatedBy: 'auto-quarantine',
    });

    const chNum = args.channelNumber ?? gmailDoc.channelNumber;
    const adbPort = chNum ? 16_000 + chNum : 16_001;
    const isDrift = /subnet|sticky|geo_drift|ip_mismatch|origin seal/i.test(args.reason);
    const category = isDrift ? 'subnet_drift' : 'gmail_challenge';
    const remediationCmd = chNum
      ? `python3 scripts/android_emulator_manager.py boot --channel ${chNum} --apply && scrcpy -s 127.0.0.1:${adbPort}`
      : undefined;

    await operatorAlertsHandlers.upsertOpenAlert(db, {
      hubSlug: args.hubSlug ?? gmailDoc.hubSlug,
      idx: args.idx ?? gmailDoc.idx,
      channelNumber: chNum,
      characterName: args.characterName,
      category,
      severity: 'high',
      message: `Quarantined ${maskEmail(args.email ?? gmailDoc.email) ?? 'Gmail'} (${category}): ${args.reason.slice(0, 180)}`,
      remediationCmd,
      nowMs,
    });

    await writeAudit(db, {
      action: 'gmail.auto_quarantine',
      actor: 'auto-quarantine',
      hubSlug: args.hubSlug ?? gmailDoc.hubSlug,
      idx: args.idx ?? gmailDoc.idx,
      channelNumber: chNum,
      characterName: args.characterName,
      details: {
        email: args.email ?? gmailDoc.email,
        category,
        challengeCount: nextChallenges,
        error: args.reason.slice(0, 180),
      },
      nowMs,
    });

    return { ok: true, quarantined: true, category, challengeCount: nextChallenges };
  },

  async advanceGmailWarmupSweep(db: DatabaseWriter, args: { nowMs?: number }) {
    const nowMs = args.nowMs ?? Date.now();
    const warmingRows = await db
      .query('characterGmails')
      .withIndex('status', (q) => q.eq('warmupStatus', 'warming'))
      .collect();

    let graduated = 0;
    for (const row of warmingRows) {
      const stage = evaluateGmailWarmupStage({
        warmupStatus: row.warmupStatus,
        signupCompletedAt: row.signupCompletedAt,
        createdAt: row.createdAt,
        challengeCount: row.challengeCount,
        nowMs,
      });
      if (stage.shouldGraduate) {
        await db.patch(row._id, {
          warmupStatus: 'active',
          updatedAt: nowMs,
          updatedBy: 'warmup-cron',
        });
        graduated++;
      }
    }
    return { scanned: warmingRows.length, graduated };
  },

  async simKeepAliveAndRefillSweep(db: DatabaseWriter, args: { nowMs?: number }) {
    const nowMs = args.nowMs ?? Date.now();
    const activeEsims = await db
      .query('characterEsims')
      .withIndex('status', (q) => q.eq('status', 'active'))
      .collect();

    let refillAlerts = 0;
    let keepAliveAlerts = 0;

    for (const esim of activeEsims) {
      const chNum = esim.channelNumber;
      const masked = maskPhone(esim.phoneNumber) ?? 'SIM';
      if (
        typeof esim.nextRefillAt === 'number' &&
        esim.nextRefillAt <= nowMs + SIM_REFILL_WARN_DAYS * DAY_MS
      ) {
        const daysLeft = Math.max(0, Math.ceil((esim.nextRefillAt - nowMs) / DAY_MS));
        await operatorAlertsHandlers.upsertOpenAlert(db, {
          hubSlug: esim.hubSlug,
          idx: esim.idx,
          channelNumber: chNum,
          category: 'sim_refill_due',
          severity: daysLeft <= 2 ? 'high' : 'medium',
          message: `SIM ${masked} (${esim.carrier}) refill due in ${daysLeft}d; top up to prevent number recycle.`,
          remediationCmd: chNum
            ? `Refill ${esim.carrier} plan for CH ${String(chNum).padStart(4, '0')} and update nextRefillAt in /admin?ch=${chNum}`
            : undefined,
          nowMs,
        });
        refillAlerts++;
      }

      const lastAct = esim.lastActivityAt ?? esim.activatedAt ?? esim.createdAt;
      if (typeof lastAct === 'number' && nowMs - lastAct >= SIM_KEEPALIVE_DAYS * DAY_MS) {
        const idleDays = Math.floor((nowMs - lastAct) / DAY_MS);
        await operatorAlertsHandlers.upsertOpenAlert(db, {
          hubSlug: esim.hubSlug,
          idx: esim.idx,
          channelNumber: chNum,
          category: 'sim_keepalive_due',
          severity: idleDays >= 70 ? 'high' : 'medium',
          message: `SIM ${masked} (${esim.carrier}) idle for ${idleDays}d; send 1 keep-alive SMS to prevent carrier recycle.`,
          remediationCmd: chNum
            ? `python3 scripts/phone-farm-sync.py run-tick --live-sms`
            : undefined,
          nowMs,
        });
        keepAliveAlerts++;
      }
    }

    return {
      scanned: activeEsims.length,
      refillAlerts,
      keepAliveAlerts,
    };
  },
};

/* ==================== CONVEX QUERIES & MUTATIONS ==================== */

export const listOperatorAlerts = query({
  args: {
    token: v.string(),
    status: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return operatorAlertsHandlers.listAlerts(ctx.db, args);
  },
});

export const resolveOperatorAlert = mutation({
  args: {
    token: v.string(),
    alertId: v.string(),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return operatorAlertsHandlers.resolveAlert(ctx.db, {
      alertId: args.alertId,
      actor: 'admin',
    });
  },
});

export const quarantineCharacterGmailInternal = internalMutation({
  args: {
    gmailId: v.string(),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    channelNumber: v.optional(v.number()),
    characterName: v.optional(v.string()),
    email: v.optional(v.string()),
    reason: v.string(),
  },
  handler: async (ctx, args) => {
    return operatorAlertsHandlers.quarantineCharacterGmail(ctx.db, args);
  },
});

export const advanceGmailWarmupTick = internalMutation({
  args: {},
  handler: async (ctx) => {
    return operatorAlertsHandlers.advanceGmailWarmupSweep(ctx.db, {});
  },
});

export const simKeepAliveAndRefillTick = internalMutation({
  args: {},
  handler: async (ctx) => {
    return operatorAlertsHandlers.simKeepAliveAndRefillSweep(ctx.db, {});
  },
});

export const runSimKeepAliveSweep = mutation({
  args: { token: v.string() },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return operatorAlertsHandlers.simKeepAliveAndRefillSweep(ctx.db, {});
  },
});
