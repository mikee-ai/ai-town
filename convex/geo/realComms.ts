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

export const COMM_STATUSES = [
  'pending_approval',
  'approved',
  'rejected',
  'queued',
  'sending',
  'sent',
  'received',
  'failed',
] as const;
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
  replyToCommId: string | undefined;
  autoDrafted: boolean;
  approvedBy: string | undefined;
  approvedAt: number | undefined;
  error: string | undefined;
  createdAt: number;
  updatedAt: number;
}

export function normalizeAllowlistAddress(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Allowlist address cannot be empty');
  }
  if (trimmed.includes('@')) {
    return normalizeGmailAddress(trimmed).inboxKey;
  }
  return normalizeNanpPhone(trimmed);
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
    replyToCommId: doc.replyToCommId as string | undefined,
    autoDrafted: Boolean(doc.autoDrafted),
    approvedBy: doc.approvedBy as string | undefined,
    approvedAt: doc.approvedAt as number | undefined,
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
    const [esimRows, devDoc] = await Promise.all([
      db
        .query('characterEsims')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .collect(),
      db
        .query('characterDevices')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .first(),
    ]);
    if (devDoc && String(devDoc.lockComplianceStatus).startsWith('blocked_')) {
      throw new Error(
        `Session guard blocked outbound SMS for ${resident.name} (${devDoc.lockComplianceStatus})`,
      );
    }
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
      senderAuthenticated?: boolean;
      nudgeLive?: boolean;
      autoDraftReply?: boolean;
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
      senderAuthenticated: args.senderAuthenticated,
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

    if (scheduler && args.autoDraftReply === true) {
      await scheduler.runAfter(0, internal.geo.realCommsNode.draftInboundReplyInternal, {
        inboundCommId: String(commId),
      });
    }

    const inserted = await db.get(commId);
    return {
      deduplicated: false,
      comm: formatCommView(inserted, false),
    };
  },

  async setCharacterReplyAllowlist(
    db: DatabaseWriter,
    args: CharacterLocator & {
      allowlist: string[];
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const resident = await resolveResident(db, args);
    const normalized = Array.from(
      new Set(
        args.allowlist
          .map((item) => item.trim())
          .filter(Boolean)
          .map(normalizeAllowlistAddress),
      ),
    ).slice(0, 100);
    const chNum = resident.channelNumber ?? 1;

    const existing = await db
      .query('characterReplyPolicies')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .first();

    if (existing) {
      await db.patch(existing._id, {
        allowlist: normalized,
        updatedAt: nowMs,
        updatedBy: args.actor ?? 'admin',
      });
    } else {
      await db.insert('characterReplyPolicies', {
        hubSlug: resident.hubSlug,
        idx: resident.idx,
        channelNumber: chNum,
        allowlist: normalized,
        updatedAt: nowMs,
        updatedBy: args.actor ?? 'admin',
      });
    }

    await writeAudit(db, {
      action: 'comms.reply_allowlist.set',
      actor: args.actor ?? 'admin',
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: chNum,
      characterName: resident.name,
      details: { allowlistCount: normalized.length },
      nowMs,
    });

    return {
      channelNumber: chNum,
      allowlistCount: normalized.length,
      maskedAllowlist: normalized.map((entry) => maskCommAddress(entry.includes('@') ? 'gmail' : 'sms', entry) ?? '***'),
    };
  },

  async getCharacterReplyAllowlist(
    db: DatabaseReader,
    args: CharacterLocator & { includeSecrets?: boolean },
  ) {
    const resident = await resolveResident(db, args);
    const policy = await db
      .query('characterReplyPolicies')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .first();
    const list = policy?.allowlist ?? [];
    return {
      channelNumber: resident.channelNumber ?? 1,
      count: list.length,
      maskedAllowlist: list.map(
        (entry) => maskCommAddress(entry.includes('@') ? 'gmail' : 'sms', entry) ?? '***',
      ),
      allowlist: args.includeSecrets ? list : undefined,
    };
  },

  async recordAutoReplyDraft(
    db: DatabaseWriter,
    args: {
      inboundCommId: string;
      subject?: string;
      body: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const inbound: any = await db.get(args.inboundCommId as any);
    if (!inbound || inbound.direction !== 'inbound') {
      throw new Error(`Inbound message not found: ${args.inboundCommId}`);
    }

    const existingDraft = await db
      .query('characterComms')
      .withIndex('replyTo', (q) => q.eq('replyToCommId', String(inbound._id)))
      .first();
    if (existingDraft) {
      return formatCommView(existingDraft, false);
    }

    const chKind: CommChannel = inbound.channel === 'sms' ? 'sms' : 'gmail';
    const cleanBody =
      chKind === 'sms'
        ? validateSmsBody(args.body.trim().slice(0, MAX_SMS_CHARS))
        : args.body.trim().slice(0, 3000);
    if (!cleanBody) {
      throw new Error('Draft reply body cannot be empty');
    }

    const policy = await db
      .query('characterReplyPolicies')
      .withIndex('character', (q) => q.eq('hubSlug', inbound.hubSlug).eq('idx', inbound.idx))
      .first();
    const normalizedSender = normalizeAllowlistAddress(String(inbound.peerAddress));
    const senderTrustedForChannel =
      chKind === 'sms' || inbound.senderAuthenticated === true;
    const isAllowlisted =
      senderTrustedForChannel && Boolean(policy?.allowlist?.includes(normalizedSender));

    let fromAddress: string | undefined;
    let deviceId: string | undefined = inbound.deviceId;
    if (chKind === 'sms') {
      const esims = await db
        .query('characterEsims')
        .withIndex('character', (q) => q.eq('hubSlug', inbound.hubSlug).eq('idx', inbound.idx))
        .collect();
      const activeEsim = esims.find((e) => isEsimSendable(e));
      fromAddress = activeEsim?.phoneNumber;
      deviceId = activeEsim?.deviceId ?? deviceId;
    } else {
      const gmails = await db
        .query('characterGmails')
        .withIndex('character', (q) => q.eq('hubSlug', inbound.hubSlug).eq('idx', inbound.idx))
        .collect();
      const activeGmail = gmails.find((g) => isGmailSendable(g));
      fromAddress = activeGmail?.email;
      deviceId = activeGmail?.deviceId ?? deviceId;
    }

    const status: CommStatus = isAllowlisted
      ? chKind === 'sms' && fromAddress
        ? 'queued'
        : chKind === 'gmail' && fromAddress
          ? 'approved'
          : 'pending_approval'
      : 'pending_approval';

    const replySubj =
      chKind === 'gmail'
        ? (args.subject?.trim().slice(0, 180) ||
            (inbound.subject
              ? /^re:/i.test(String(inbound.subject))
                ? String(inbound.subject)
                : `Re: ${inbound.subject}`
              : `Re: Note to ${inbound.characterName}`))
        : undefined;

    const draftId = await db.insert('characterComms', {
      hubSlug: inbound.hubSlug,
      idx: inbound.idx,
      channelNumber: inbound.channelNumber,
      characterName: inbound.characterName,
      direction: 'outbound',
      channel: chKind,
      peerAddress: inbound.peerAddress,
      fromAddress,
      subject: replySubj,
      body: cleanBody,
      status,
      deviceId,
      replyToCommId: String(inbound._id),
      autoDrafted: true,
      approvedBy: isAllowlisted ? 'allowlist' : undefined,
      approvedAt: isAllowlisted ? nowMs : undefined,
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    await writeAudit(db, {
      action: 'comms.reply.drafted',
      actor: isAllowlisted ? 'allowlist-router' : 'auto-drafter',
      hubSlug: inbound.hubSlug,
      idx: inbound.idx,
      channelNumber: inbound.channelNumber,
      characterName: inbound.characterName,
      details: {
        inboundCommId: String(inbound._id),
        channel: chKind,
        status,
        autoApproved: isAllowlisted,
      },
      nowMs,
    });

    const doc = await db.get(draftId);
    return formatCommView(doc, false);
  },

  async listPendingReplies(
    db: DatabaseReader,
    args: CharacterLocator & { limit?: number; includeSecrets?: boolean },
  ) {
    const limit = Math.min(Math.max(Math.floor(args.limit ?? 30), 1), 100);
    const includeSecrets = Boolean(args.includeSecrets);
    const pending = await db
      .query('characterComms')
      .withIndex('statusTime', (q) => q.eq('status', 'pending_approval'))
      .order('desc')
      .collect();

    let filtered = pending;
    if (args.channelNumber !== undefined || (args.hubSlug !== undefined && args.idx !== undefined)) {
      const resident = await resolveResident(db, args);
      filtered = pending.filter(
        (r) => r.hubSlug === resident.hubSlug && r.idx === resident.idx,
      );
    }

    const sliced = filtered.slice(0, limit);
    return {
      count: filtered.length,
      items: sliced.map((r) => formatCommView(r, includeSecrets)),
    };
  },

  async approveCharacterReply(
    db: DatabaseWriter,
    args: {
      commId: string;
      subject?: string;
      body?: string;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const doc: any = await db.get(args.commId as any);
    if (!doc || doc.direction !== 'outbound') {
      throw new Error(`Reply draft not found: ${args.commId}`);
    }
    if (doc.status !== 'pending_approval' && doc.status !== 'approved') {
      throw new Error(`Reply draft is in state "${doc.status}", expected "pending_approval"`);
    }

    const chKind: CommChannel = doc.channel === 'sms' ? 'sms' : 'gmail';
    const nextBody =
      args.body !== undefined
        ? chKind === 'sms'
          ? validateSmsBody(args.body)
          : args.body.trim().slice(0, 3000)
        : (doc.body as string);
    if (!nextBody) {
      throw new Error('Approved reply body cannot be empty');
    }
    const nextSubject =
      chKind === 'gmail'
        ? (args.subject?.trim().slice(0, 180) || doc.subject || `Note from ${doc.characterName}`)
        : undefined;

    const devDoc = await db
      .query('characterDevices')
      .withIndex('character', (q) => q.eq('hubSlug', doc.hubSlug).eq('idx', doc.idx))
      .first();
    if (devDoc && String(devDoc.lockComplianceStatus).startsWith('blocked_')) {
      throw new Error(
        `Session guard blocked outbound reply for ${doc.characterName} (${devDoc.lockComplianceStatus})`,
      );
    }

    if (chKind === 'sms') {
      const esims = await db
        .query('characterEsims')
        .withIndex('character', (q) => q.eq('hubSlug', doc.hubSlug).eq('idx', doc.idx))
        .collect();
      const activeEsim = esims.find((e) => isEsimSendable(e));
      if (!activeEsim) {
        throw new Error(`No active eSIM connected to ${doc.characterName}`);
      }
      await db.patch(doc._id, {
        body: nextBody,
        status: 'queued',
        fromAddress: activeEsim.phoneNumber,
        deviceId: activeEsim.deviceId ?? doc.deviceId,
        approvedBy: args.actor ?? 'admin',
        approvedAt: nowMs,
        updatedAt: nowMs,
      });
      await db.patch(activeEsim._id, {
        lastActivityAt: nowMs,
        updatedAt: nowMs,
      });
      const safeMem = scrubPublicCommsSummary(`I replied by text: "${nextBody}"`, 180);
      await db.insert('geoMemories', {
        hubSlug: doc.hubSlug,
        idx: doc.idx,
        kind: 'event',
        text: safeMem,
        importance: 6,
        placeName: doc.hubSlug,
        simMinute: easternMinute(nowMs),
        createdAt: nowMs,
      });
    } else {
      await db.patch(doc._id, {
        subject: nextSubject,
        body: nextBody,
        status: 'approved',
        approvedBy: args.actor ?? 'admin',
        approvedAt: nowMs,
        updatedAt: nowMs,
      });
    }

    await writeAudit(db, {
      action: 'comms.reply.approve',
      actor: args.actor ?? 'admin',
      hubSlug: doc.hubSlug,
      idx: doc.idx,
      channelNumber: doc.channelNumber,
      characterName: doc.characterName,
      details: {
        commId: String(doc._id),
        channel: chKind,
        nextStatus: chKind === 'sms' ? 'queued' : 'approved',
      },
      nowMs,
    });

    const updated = await db.get(doc._id);
    return formatCommView(updated, false);
  },

  async rejectCharacterReply(
    db: DatabaseWriter,
    args: {
      commId: string;
      reason?: string;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const doc: any = await db.get(args.commId as any);
    if (!doc || doc.direction !== 'outbound') {
      throw new Error(`Reply draft not found: ${args.commId}`);
    }
    if (doc.status !== 'pending_approval') {
      throw new Error(`Cannot reject reply in state "${doc.status}"`);
    }

    await db.patch(doc._id, {
      status: 'rejected',
      error: args.reason?.trim().slice(0, 200) || undefined,
      updatedAt: nowMs,
    });

    await writeAudit(db, {
      action: 'comms.reply.reject',
      actor: args.actor ?? 'admin',
      hubSlug: doc.hubSlug,
      idx: doc.idx,
      channelNumber: doc.channelNumber,
      characterName: doc.characterName,
      details: {
        commId: String(doc._id),
        channel: doc.channel,
      },
      nowMs,
    });

    const updated = await db.get(doc._id);
    return formatCommView(updated, false);
  },

  async listGmailAccountsDueForPoll(
    db: DatabaseReader,
    args: { nowMs?: number; minIntervalMs?: number; limit?: number },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const minIntervalMs = Math.max(30_000, args.minIntervalMs ?? 240_000);
    const limit = Math.min(Math.max(Math.floor(args.limit ?? 3), 1), 10);
    const [gmails, devices] = await Promise.all([
      db.query('characterGmails').collect(),
      db.query('characterDevices').collect(),
    ]);
    const devByKey = new Map<string, any>(
      devices.map((d) => [`${d.hubSlug}:${d.idx}`, d]),
    );

    const eligible = gmails
      .filter((g) => {
        if (
          g.hubSlug === undefined ||
          g.idx === undefined ||
          (g.warmupStatus !== 'active' && g.warmupStatus !== 'warming') ||
          !Boolean(g.appPassword || g.password || g.oauthRefreshToken) ||
          nowMs - (g.lastInboxPollAt ?? 0) < minIntervalMs
        ) {
          return false;
        }
        const dev = devByKey.get(`${g.hubSlug}:${g.idx}`);
        if (!dev) return true;
        if (String(dev.lockComplianceStatus).startsWith('blocked_')) return false;
        const hasTunnel = Boolean(dev.proxyEndpoint || g.proxyEndpoint);
        return hasTunnel || dev.lockComplianceStatus === 'verified_locked';
      })
      .sort((a, b) => (a.lastInboxPollAt ?? 0) - (b.lastInboxPollAt ?? 0))
      .slice(0, limit);

    return eligible.map((g) => ({
      gmailId: String(g._id),
      hubSlug: g.hubSlug as string,
      idx: g.idx as number,
      channelNumber: g.channelNumber,
      email: g.email,
      lastInboxPollAt: g.lastInboxPollAt,
    }));
  },

  async recordGmailInboxPollResult(
    db: DatabaseWriter,
    args: { gmailId: string; status: string; nowMs?: number },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    await db.patch(args.gmailId as any, {
      lastInboxPollAt: nowMs,
      lastInboxPollStatus: args.status.slice(0, 160),
      updatedAt: nowMs,
    });
    return { gmailId: args.gmailId, polledAt: nowMs, status: args.status };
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
    return realCommsHandlers.ingestInboundComm(ctx.db, ctx.scheduler, {
      ...args,
      autoDraftReply: true,
    });
  },
});

export const listPendingReplies = query({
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
    return realCommsHandlers.listPendingReplies(ctx.db, args);
  },
});

export const approveCharacterReply = mutation({
  args: {
    token: v.string(),
    commId: v.string(),
    subject: v.optional(v.string()),
    body: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return realCommsHandlers.approveCharacterReply(ctx.db, {
      commId: args.commId,
      subject: args.subject,
      body: args.body,
      actor: 'admin',
    });
  },
});

export const rejectCharacterReply = mutation({
  args: {
    token: v.string(),
    commId: v.string(),
    reason: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return realCommsHandlers.rejectCharacterReply(ctx.db, {
      commId: args.commId,
      reason: args.reason,
      actor: 'admin',
    });
  },
});

export const setCharacterReplyAllowlist = mutation({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    allowlist: v.array(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return realCommsHandlers.setCharacterReplyAllowlist(ctx.db, {
      ...args,
      actor: 'admin',
    });
  },
});

export const getCharacterReplyAllowlist = query({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    includeSecrets: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return realCommsHandlers.getCharacterReplyAllowlist(ctx.db, args);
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
    const [gmailRows, esimRows, deviceDoc] = await Promise.all([
      ctx.db
        .query('characterGmails')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .collect(),
      ctx.db
        .query('characterEsims')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .collect(),
      ctx.db
        .query('characterDevices')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .first(),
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
            proxyEndpoint: activeGmail.proxyEndpoint,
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
      device: deviceDoc
        ? {
            deviceId: deviceDoc.deviceId,
            lockComplianceStatus: deviceDoc.lockComplianceStatus,
            lastLockReason: deviceDoc.lastLockReason,
            proxyEndpoint: deviceDoc.proxyEndpoint,
            pinnedExitIp: deviceDoc.pinnedExitIp,
            stickyIpCidr: deviceDoc.stickyIpCidr,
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
    senderAuthenticated: v.optional(v.boolean()),
    nudgeLive: v.optional(v.boolean()),
    actor: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return realCommsHandlers.ingestInboundComm(ctx.db, ctx.scheduler, {
      ...args,
      autoDraftReply: true,
    });
  },
});

export const getInboundDraftContextInternal = internalQuery({
  args: { inboundCommId: v.string() },
  handler: async (ctx, args) => {
    const inbound: any = await ctx.db.get(args.inboundCommId as any);
    if (!inbound) return null;
    const resident = await resolveResident(ctx.db, {
      hubSlug: inbound.hubSlug,
      idx: inbound.idx,
    });
    return {
      inbound: {
        _id: String(inbound._id),
        channel: inbound.channel as string,
        peerAddress: inbound.peerAddress as string,
        subject: inbound.subject as string | undefined,
        body: inbound.body as string,
      },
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
    };
  },
});

export const recordAutoReplyDraftInternal = internalMutation({
  args: {
    inboundCommId: v.string(),
    subject: v.optional(v.string()),
    body: v.string(),
  },
  handler: async (ctx, args) => {
    return realCommsHandlers.recordAutoReplyDraft(ctx.db, args);
  },
});

export const getApprovedReplyDispatchContextInternal = internalQuery({
  args: { commId: v.string() },
  handler: async (ctx, args) => {
    const doc: any = await ctx.db.get(args.commId as any);
    if (!doc) return null;
    return {
      _id: String(doc._id),
      hubSlug: doc.hubSlug as string,
      idx: doc.idx as number,
      channelNumber: doc.channelNumber as number,
      characterName: doc.characterName as string,
      channel: doc.channel as string,
      peerAddress: doc.peerAddress as string,
      subject: doc.subject as string | undefined,
      body: doc.body as string,
      status: doc.status as string,
    };
  },
});

export const approveCharacterReplyInternal = internalMutation({
  args: {
    commId: v.string(),
    subject: v.optional(v.string()),
    body: v.optional(v.string()),
    actor: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return realCommsHandlers.approveCharacterReply(ctx.db, args);
  },
});

export const finalizeApprovedGmailSendInternal = internalMutation({
  args: {
    commId: v.string(),
    status: v.string(),
    fromEmail: v.optional(v.string()),
    externalId: v.optional(v.string()),
    error: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const nowMs = Date.now();
    const doc: any = await ctx.db.get(args.commId as any);
    if (!doc) throw new Error(`Comm not found: ${args.commId}`);
    await ctx.db.patch(doc._id, {
      status: args.status,
      fromAddress: args.fromEmail ?? doc.fromAddress,
      externalId: args.externalId ?? doc.externalId,
      error: args.error,
      updatedAt: nowMs,
    });
    if (args.status === 'sent') {
      const safeMem = scrubPublicCommsSummary(
        `I replied by email (${doc.subject ?? 'Re:'}): ${doc.body}`,
        180,
      );
      await ctx.db.insert('geoMemories', {
        hubSlug: doc.hubSlug,
        idx: doc.idx,
        kind: 'event',
        text: safeMem,
        importance: 6,
        placeName: doc.hubSlug,
        simMinute: easternMinute(nowMs),
        createdAt: nowMs,
      });
    }
    const updated = await ctx.db.get(doc._id);
    return formatCommView(updated, false);
  },
});

export const listGmailAccountsDueForPollInternal = internalQuery({
  args: {
    minIntervalMs: v.optional(v.number()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return realCommsHandlers.listGmailAccountsDueForPoll(ctx.db, args);
  },
});

export const recordGmailInboxPollResultInternal = internalMutation({
  args: {
    gmailId: v.string(),
    status: v.string(),
  },
  handler: async (ctx, args) => {
    return realCommsHandlers.recordGmailInboxPollResult(ctx.db, args);
  },
});
