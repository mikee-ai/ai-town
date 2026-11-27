import { v } from 'convex/values';
import { internal } from '../_generated/api';
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
  type DatabaseReader,
  type DatabaseWriter,
} from '../_generated/server';
import { requireAdminToken, resolveResident, writeAudit } from './admin';
import {
  maskEmail,
  maskPhone,
  normalizeGmailAddress,
  normalizeNanpPhone,
} from './identityVault';
import { easternMinute } from './sim';

export const COMM_CHANNELS = ['gmail', 'sms'] as const;
export type CommChannel = (typeof COMM_CHANNELS)[number];

export const COMM_DIRECTIONS = ['outbound', 'inbound'] as const;
export type CommDirection = (typeof COMM_DIRECTIONS)[number];

export const COMM_STATUSES = ['queued', 'sending', 'sent', 'received', 'failed'] as const;
export type CommStatus = (typeof COMM_STATUSES)[number];

const MAX_SMS_CHARS = 459;

/**
 * Strip raw emails, phone numbers, URLs (with or without scheme), hyphenated OTPs,
 * and 4-22 digit verification/ICCID numbers before any summary touches public tables.
 */
export function scrubPublicCommsSummary(raw: string, maxLen = 160): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@([a-z0-9-]+\.)+[a-z]{2,63}/gi, '[email]')
    .replace(/\bhttps?:\/\/\S+/gi, '[link]')
    .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,24}\/\S*/gi, '[link]')
    .replace(/(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g, '[phone]')
    .replace(/\b\d{3,4}[-\s]\d{3,4}\b/g, '[code]')
    .replace(/\b\d{4,22}\b/g, '[code]')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...`;
}

export function maskCommAddress(channel: string, addr?: string | null): string | undefined {
  if (!addr) return undefined;
  if (channel === 'gmail' || addr.includes('@')) {
    return maskEmail(addr);
  }
  return maskPhone(addr);
}

export function validateSmsBody(raw: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('SMS body cannot be empty');
  }
  const text = raw.trim();
  if (text.length > MAX_SMS_CHARS) {
    throw new Error(`SMS body exceeds ${MAX_SMS_CHARS} characters (3-segment farm cap)`);
  }
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (text[i] === '\n' || text[i] === '\t') continue;
    if (code < 32 || code === 127) {
      throw new Error('SMS body contains unsupported ASCII control characters');
    }
  }
  return text;
}

type CharacterLocator = {
  channelNumber?: number;
  hubSlug?: string;
  idx?: number;
};

function isEsimSendable(doc: any): boolean {
  return (
    Boolean(doc) &&
    doc.hubSlug !== undefined &&
    doc.idx !== undefined &&
    (doc.status === 'active' || doc.status === 'provisioned')
  );
}

function isGmailSendable(doc: any): boolean {
  return (
    Boolean(doc) &&
    doc.hubSlug !== undefined &&
    doc.idx !== undefined &&
    doc.warmupStatus !== 'unassigned' &&
    doc.warmupStatus !== 'retired' &&
    doc.warmupStatus !== 'suspended'
  );
}

export interface CommEntryView {
  _id: string;
  hubSlug: string;
  idx: number;
  channelNumber: number;
  characterName: string;
  direction: CommDirection;
  channel: CommChannel;
  maskedPeerAddress: string;
  maskedFromAddress: string | undefined;
  peerAddress?: string;
  fromAddress?: string;
  subject: string | undefined;
  body: string;
  status: CommStatus;
  deviceId: string | undefined;
  externalId: string | undefined;
  error: string | undefined;
  createdAt: number;
  updatedAt: number;
}

export function formatCommView(doc: any, includeSecrets = false): CommEntryView {
  const base: CommEntryView = {
    _id: String(doc._id),
    hubSlug: doc.hubSlug as string,
    idx: doc.idx as number,
    channelNumber: doc.channelNumber as number,
    characterName: doc.characterName as string,
    direction: doc.direction as CommDirection,
    channel: doc.channel as CommChannel,
    maskedPeerAddress: maskCommAddress(doc.channel, doc.peerAddress) ?? '***',
    maskedFromAddress: maskCommAddress(doc.channel, doc.fromAddress),
    subject: doc.subject ? scrubPublicCommsSummary(doc.subject, 120) : undefined,
    body: includeSecrets ? (doc.body as string) : scrubPublicCommsSummary(doc.body, 220),
    status: doc.status as CommStatus,
    deviceId: doc.deviceId as string | undefined,
    externalId: doc.externalId as string | undefined,
    error: doc.error as string | undefined,
    createdAt: doc.createdAt as number,
    updatedAt: doc.updatedAt as number,
  };
  if (!includeSecrets) return base;
  return {
    ...base,
    peerAddress: doc.peerAddress as string,
    fromAddress: doc.fromAddress as string | undefined,
    subject: doc.subject as string | undefined,
  };
}

async function nudgeResidentWithScrubbedEvent(
  db: DatabaseWriter,
  scheduler: { runAfter: (delayMs: number, fn: any, args: any) => Promise<any> } | undefined,
  resident: any,
  rawCue: string,
  nowMs: number,
  runPulse = true,
) {
  const safeCue = scrubPublicCommsSummary(rawCue, 200);
  if (!safeCue) return;
  const simMin = easternMinute(nowMs);
  await db.insert('geoMemories', {
    hubSlug: resident.hubSlug,
    idx: resident.idx,
    kind: 'event',
    text: safeCue,
    importance: 8,
    placeName: resident.homeName ?? resident.hubName,
    simMinute: simMin,
    createdAt: nowMs,
  });

  const st = await db
    .query('residentState')
    .withIndex('hubIdx', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
    .unique();
  if (st) {
    await db.patch(st._id, {
      nudgePrompt: safeCue,
      lastThoughtAt: 0,
      updatedAt: nowMs,
    });
  }

  if (scheduler && runPulse) {
    await scheduler.runAfter(0, internal.geo.life.pulseResidents, {
      targets: [{ hubSlug: resident.hubSlug, idx: resident.idx }],
    });
  }
}

export const realCommsHandlers = {
  async listCharacterComms(
    db: DatabaseReader,
    args: CharacterLocator & { limit?: number; includeSecrets?: boolean },
  ) {
    const resident = await resolveResident(db, args);
    const limit = Math.min(Math.max(Math.floor(args.limit ?? 30), 1), 100);
    const includeSecrets = Boolean(args.includeSecrets);
    const rows = await db
      .query('characterComms')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .order('desc')
      .take(limit);
    return {
      channelNumber: resident.channelNumber,
      characterName: resident.name,
      items: rows.map((r) => formatCommView(r, includeSecrets)),
    };
  },

  async queueCharacterSms(
    db: DatabaseWriter,
    args: CharacterLocator & {
      toPhone: string;
      body: string;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const resident = await resolveResident(db, args);
    const esimRows = await db
      .query('characterEsims')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .collect();
    const activeEsim = esimRows.find((e) => isEsimSendable(e));
    if (!activeEsim) {
      throw new Error(`No active eSIM connected to ${resident.name}`);
    }

    const normalizedTo = normalizeNanpPhone(args.toPhone);
    if (normalizedTo === activeEsim.phoneNumber) {
      throw new Error('Cannot send an SMS to the character’s own eSIM number');
    }
    const cleanBody = validateSmsBody(args.body);
    const chNum = resident.channelNumber ?? 1;

    const commId = await db.insert('characterComms', {
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: chNum,
      characterName: resident.name,
      direction: 'outbound',
      channel: 'sms',
      peerAddress: normalizedTo,
      body: cleanBody,
      status: 'queued',
      deviceId: activeEsim.deviceId,
      fromAddress: activeEsim.phoneNumber,
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    await db.patch(activeEsim._id, {
      lastActivityAt: nowMs,
      updatedAt: nowMs,
    });

    const safeMem = scrubPublicCommsSummary(`I sent a text message: "${cleanBody}"`, 180);
    await db.insert('geoMemories', {
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      kind: 'event',
      text: safeMem,
      importance: 6,
      placeName: resident.homeName ?? resident.hubName,
      simMinute: easternMinute(nowMs),
      createdAt: nowMs,
    });

    await writeAudit(db, {
      action: 'comms.sms.queue',
      actor: args.actor,
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: chNum,
      characterName: resident.name,
      details: {
        toPhone: normalizedTo,
        fromPhone: activeEsim.phoneNumber,
        deviceId: activeEsim.deviceId ?? null,
        chars: cleanBody.length,
      },
      nowMs,
    });

    const inserted = await db.get(commId);
    return formatCommView(inserted, false);
  },

  async listSmsOutbox(
    db: DatabaseReader,
    args: { deviceId?: string; limit?: number; includeSecrets?: boolean },
  ) {
    const limit = Math.min(Math.max(Math.floor(args.limit ?? 25), 1), 100);
    const includeSecrets = Boolean(args.includeSecrets);
    const rows = args.deviceId
      ? await db
          .query('characterComms')
          .withIndex('outboxDevice', (q) =>
            q.eq('channel', 'sms').eq('status', 'queued').eq('deviceId', args.deviceId!),
          )
          .order('asc')
          .take(limit)
      : await db
          .query('characterComms')
          .withIndex('outbox', (q) => q.eq('channel', 'sms').eq('status', 'queued'))
          .order('asc')
          .take(limit);

    return {
      count: rows.length,
      items: rows.map((row) => ({
        commId: String(row._id),
        channelNumber: row.channelNumber,
        hubSlug: row.hubSlug,
        idx: row.idx,
        characterName: row.characterName,
        deviceId: row.deviceId,
        maskedFromPhone: maskPhone(row.fromAddress),
        maskedToPhone: maskPhone(row.peerAddress) ?? '***',
        fromPhone: includeSecrets ? (row.fromAddress as string | undefined) : undefined,
        toPhone: includeSecrets ? (row.peerAddress as string) : undefined,
        body: includeSecrets ? (row.body as string) : scrubPublicCommsSummary(row.body, 140),
        createdAt: row.createdAt,
      })),
    };
  },

  async claimSmsOutbox(
    db: DatabaseWriter,
    args: { deviceId?: string; limit?: number; nowMs?: number },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const res = await realCommsHandlers.listSmsOutbox(db, {
      ...args,
      includeSecrets: true,
    });
    for (const item of res.items) {
      await db.patch(item.commId as any, {
        status: 'sending',
        updatedAt: nowMs,
      });
    }
    return res;
  },

  async ackSmsDelivery(
    db: DatabaseWriter,
    args: {
      commId: string;
      status: string;
      externalId?: string;
      error?: string;
      deviceId?: string;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const normalizedStatus = args.status.trim().toLowerCase();
    if (normalizedStatus !== 'sent' && normalizedStatus !== 'failed') {
      throw new Error('ackSmsDelivery status must be "sent" or "failed"');
    }
    const existing: any = await db.get(args.commId as any);
    if (!existing || existing.channel !== 'sms') {
      throw new Error(`SMS outbox entry not found: ${args.commId}`);
    }

    await db.patch(existing._id, {
      status: normalizedStatus,
      externalId: args.externalId?.trim() || existing.externalId,
      error: args.error?.trim().slice(0, 300) || undefined,
      deviceId: args.deviceId?.trim() || existing.deviceId,
      updatedAt: nowMs,
    });

    await writeAudit(db, {
      action: 'comms.sms.ack',
      actor: args.actor ?? 'phone-farm',
      hubSlug: existing.hubSlug,
      idx: existing.idx,
      channelNumber: existing.channelNumber,
      characterName: existing.characterName,
      details: {
        commId: String(existing._id),
        status: normalizedStatus,
        toPhone: existing.peerAddress,
        deviceId: args.deviceId ?? existing.deviceId ?? null,
        error: args.error?.slice(0, 120),
      },
      nowMs,
    });

    const updated = await db.get(existing._id);
    return formatCommView(updated, false);
  },

  async ingestInboundComm(
    db: DatabaseWriter,
    scheduler: { runAfter: (delayMs: number, fn: any, args: any) => Promise<any> } | undefined,
    args: CharacterLocator & {
      channel: string;
      toAddress?: string;
      fromAddress: string;
      subject?: string;
      body: string;
      externalId?: string;
      nudgeLive?: boolean;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const chKind = args.channel.trim().toLowerCase();
    if (chKind !== 'gmail' && chKind !== 'sms') {
      throw new Error('Inbound channel must be "gmail" or "sms"');
    }

    const extId = args.externalId?.trim() || undefined;
    if (extId) {
      const dup = await db
        .query('characterComms')
        .withIndex('externalId', (q) => q.eq('externalId', extId))
        .first();
      if (dup) {
        return {
          deduplicated: true,
          comm: formatCommView(dup, false),
        };
      }
    }

    const cleanBody = (args.body ?? '').trim().slice(0, 4000);
    if (!cleanBody) {
      throw new Error('Inbound message body is empty');
    }
    const cleanSubject = args.subject?.trim().slice(0, 200) || undefined;

    let resident: any = null;
    let matchedEsim: any = null;
    let matchedGmail: any = null;

    if (args.channelNumber !== undefined || (args.hubSlug !== undefined && args.idx !== undefined)) {
      resident = await resolveResident(db, args);
    } else if (args.toAddress) {
      if (chKind === 'sms') {
        const normTo = normalizeNanpPhone(args.toAddress);
        const sims = await db
          .query('characterEsims')
          .withIndex('phone', (q) => q.eq('phoneNumber', normTo))
          .collect();
        matchedEsim = sims.find((e) => isEsimSendable(e));
        if (!matchedEsim) {
          throw new Error(`No character eSIM bound to ${maskPhone(normTo)}`);
        }
        resident = await resolveResident(db, {
          hubSlug: matchedEsim.hubSlug,
          idx: matchedEsim.idx,
        });
      } else {
        const normMail = normalizeGmailAddress(args.toAddress);
        const gmails = await db
          .query('characterGmails')
          .withIndex('inboxKey', (q) => q.eq('inboxKey', normMail.inboxKey))
          .collect();
        matchedGmail = gmails.find((g) => isGmailSendable(g));
        if (!matchedGmail) {
          throw new Error(`No character Gmail bound to ${maskEmail(normMail.email)}`);
        }
        resident = await resolveResident(db, {
          hubSlug: matchedGmail.hubSlug,
          idx: matchedGmail.idx,
        });
      }
    } else {
      throw new Error('Provide character locator or recipient toAddress for inbound routing');
    }

    const cleanFrom =
      chKind === 'sms'
        ? normalizeNanpPhone(args.fromAddress)
        : normalizeGmailAddress(args.fromAddress).email;
    const chNum = resident.channelNumber ?? 1;

    const commId = await db.insert('characterComms', {
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: chNum,
      characterName: resident.name,
      direction: 'inbound',
      channel: chKind,
      peerAddress: cleanFrom,
      fromAddress: cleanFrom,
      subject: cleanSubject,
      body: cleanBody,
      status: 'received',
      externalId: extId,
      deviceId: matchedEsim?.deviceId ?? matchedGmail?.deviceId,
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    if (chKind === 'sms') {
      const esims = matchedEsim
        ? [matchedEsim]
        : await db
            .query('characterEsims')
            .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
            .collect();
      const bound = esims.find((e) => isEsimSendable(e));
      if (bound) {
        await db.patch(bound._id, { lastActivityAt: nowMs, updatedAt: nowMs });
      }
    } else {
      const gmails = matchedGmail
        ? [matchedGmail]
        : await db
            .query('characterGmails')
            .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
            .collect();
      const bound = gmails.find((g) => isGmailSendable(g));
      if (bound) {
        await db.patch(bound._id, { lastVerifiedAt: nowMs, updatedAt: nowMs });
      }
    }

    const cue =
      chKind === 'gmail'
        ? `Received an email${cleanSubject ? ` (${cleanSubject})` : ''}: ${cleanBody}`
        : `Received a text message on my phone: ${cleanBody}`;

    await nudgeResidentWithScrubbedEvent(
      db,
      scheduler,
      resident,
      cue,
      nowMs,
      args.nudgeLive !== false,
    );

    await writeAudit(db, {
      action: `comms.${chKind}.inbound`,
      actor: args.actor ?? 'comms-bridge',
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: chNum,
      characterName: resident.name,
      details: {
        fromAddress: cleanFrom,
        hasSubject: Boolean(cleanSubject),
        externalId: extId,
      },
      nowMs,
    });

    const inserted = await db.get(commId);
    return {
      deduplicated: false,
      comm: formatCommView(inserted, false),
    };
  },
};

/* ==================== PUBLIC ADMIN-GATED QUERIES & MUTATIONS ==================== */

export const listCharacterComms = query({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    limit: v.optional(v.number()),
    includeSecrets: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return realCommsHandlers.listCharacterComms(ctx.db, args);
  },
});

export const queueCharacterSms = mutation({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    toPhone: v.string(),
    body: v.string(),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return realCommsHandlers.queueCharacterSms(ctx.db, args);
  },
});

export const listSmsOutbox = query({
  args: {
    token: v.string(),
    deviceId: v.optional(v.string()),
    limit: v.optional(v.number()),
    includeSecrets: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return realCommsHandlers.listSmsOutbox(ctx.db, args);
  },
});

export const claimSmsOutbox = mutation({
  args: {
    token: v.string(),
    deviceId: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return realCommsHandlers.claimSmsOutbox(ctx.db, args);
  },
});

export const ackSmsDelivery = mutation({
  args: {
    token: v.string(),
    commId: v.string(),
    status: v.string(),
    externalId: v.optional(v.string()),
    error: v.optional(v.string()),
    deviceId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return realCommsHandlers.ackSmsDelivery(ctx.db, args);
  },
});

export const ingestInboundComm = mutation({
  args: {
    token: v.string(),
    channel: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    toAddress: v.optional(v.string()),
    fromAddress: v.string(),
    subject: v.optional(v.string()),
    body: v.string(),
    externalId: v.optional(v.string()),
    nudgeLive: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return realCommsHandlers.ingestInboundComm(ctx.db, ctx.scheduler, args);
  },
});

/* ==================== INTERNAL HELPERS FOR REAL GMAIL NODE ACTIONS ==================== */

export const getCharacterCommsContextInternal = internalQuery({
  args: {
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const resident = await resolveResident(ctx.db, args);
    const [gmailRows, esimRows] = await Promise.all([
      ctx.db
        .query('characterGmails')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .collect(),
      ctx.db
        .query('characterEsims')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .collect(),
    ]);
    const activeGmail = gmailRows.find((g) => isGmailSendable(g)) ?? null;
    const activeEsim = esimRows.find((e) => isEsimSendable(e)) ?? null;
    return {
      resident: {
        hubSlug: resident.hubSlug,
        hubName: resident.hubName,
        idx: resident.idx,
        channelNumber: resident.channelNumber ?? 1,
        name: resident.name,
        age: resident.age,
        role: resident.role,
        workplace: resident.workplace,
        bio: resident.bio,
        traits: resident.traits,
        homeName: resident.homeName,
      },
      gmail: activeGmail
        ? {
            _id: String(activeGmail._id),
            email: activeGmail.email,
            inboxKey: activeGmail.inboxKey,
            password: activeGmail.password,
            appPassword: activeGmail.appPassword,
            oauthRefreshToken: activeGmail.oauthRefreshToken,
            warmupStatus: activeGmail.warmupStatus,
            deviceId: activeGmail.deviceId,
          }
        : null,
      esim: activeEsim
        ? {
            _id: String(activeEsim._id),
            phoneNumber: activeEsim.phoneNumber,
            carrier: activeEsim.carrier,
            deviceId: activeEsim.deviceId,
          }
        : null,
    };
  },
});

export const recordOutboundEmailInternal = internalMutation({
  args: {
    hubSlug: v.string(),
    idx: v.number(),
    channelNumber: v.number(),
    characterName: v.string(),
    fromEmail: v.string(),
    toEmail: v.string(),
    subject: v.string(),
    body: v.string(),
    status: v.string(),
    externalId: v.optional(v.string()),
    deviceId: v.optional(v.string()),
    error: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const nowMs = Date.now();
    const commId = await ctx.db.insert('characterComms', {
      hubSlug: args.hubSlug,
      idx: args.idx,
      channelNumber: args.channelNumber,
      characterName: args.characterName,
      direction: 'outbound',
      channel: 'gmail',
      peerAddress: args.toEmail,
      fromAddress: args.fromEmail,
      subject: args.subject,
      body: args.body,
      status: args.status,
      externalId: args.externalId,
      deviceId: args.deviceId,
      error: args.error,
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    if (args.status === 'sent') {
      const safeMem = scrubPublicCommsSummary(
        `I sent an email (${args.subject}): ${args.body}`,
        180,
      );
      await ctx.db.insert('geoMemories', {
        hubSlug: args.hubSlug,
        idx: args.idx,
        kind: 'event',
        text: safeMem,
        importance: 6,
        placeName: args.hubSlug,
        simMinute: easternMinute(nowMs),
        createdAt: nowMs,
      });
    }

    await writeAudit(ctx.db, {
      action: 'comms.gmail.send',
      actor: 'admin',
      hubSlug: args.hubSlug,
      idx: args.idx,
      channelNumber: args.channelNumber,
      characterName: args.characterName,
      details: {
        fromEmail: args.fromEmail,
        toEmail: args.toEmail,
        status: args.status,
        externalId: args.externalId,
        error: args.error,
      },
      nowMs,
    });

    const doc = await ctx.db.get(commId);
    return formatCommView(doc, false);
  },
});

export const ingestInboundInternal = internalMutation({
  args: {
    channel: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    toAddress: v.optional(v.string()),
    fromAddress: v.string(),
    subject: v.optional(v.string()),
    body: v.string(),
    externalId: v.optional(v.string()),
    nudgeLive: v.optional(v.boolean()),
    actor: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return realCommsHandlers.ingestInboundComm(ctx.db, ctx.scheduler, args);
  },
});
