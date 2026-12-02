import { adminHandlers } from './admin';
import { realCommsHandlers, scrubPublicCommsSummary } from './realComms';
import { stalwartOutboxHandlers } from './stalwartOutbox';

const TEST_VAULT_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
let savedVaultKey: string | undefined;

beforeAll(() => {
  savedVaultKey = process.env.VAULT_MASTER_KEY;
  process.env.VAULT_MASTER_KEY = TEST_VAULT_KEY;
});

afterAll(() => {
  if (savedVaultKey === undefined) delete process.env.VAULT_MASTER_KEY;
  else process.env.VAULT_MASTER_KEY = savedVaultKey;
});

async function expectRejectsMatch(promise: Promise<unknown>, pattern: RegExp) {
  let caught: unknown;
  let rejected = false;
  try {
    await promise;
  } catch (err) {
    rejected = true;
    caught = err;
  }
  expect(rejected).toBe(true);
  const msg = caught instanceof Error ? caught.message : String(caught);
  expect(msg).toMatch(pattern);
}

class FakeQuery {
  private rows: any[];

  constructor(rows: any[]) {
    this.rows = [...rows];
  }

  withIndex(_name: string, fn?: (q: any) => any) {
    if (!fn) return this;
    const predicates: Array<(row: any) => boolean> = [];
    const builder = {
      eq: (field: string, value: any) => {
        predicates.push((r) => r[field] === value);
        return builder;
      },
      gte: (field: string, value: any) => {
        predicates.push((r) => r[field] >= value);
        return builder;
      },
      gt: (field: string, value: any) => {
        predicates.push((r) => r[field] > value);
        return builder;
      },
    };
    fn(builder);
    this.rows = this.rows.filter((r) => predicates.every((p) => p(r)));
    return this;
  }

  order(dir: 'asc' | 'desc') {
    this.rows.sort((a, b) => {
      const av = a.createdAt ?? a.channelNumber ?? 0;
      const bv = b.createdAt ?? b.channelNumber ?? 0;
      return dir === 'desc' ? bv - av : av - bv;
    });
    return this;
  }

  async take(n: number) {
    return this.rows.slice(0, n);
  }

  async collect() {
    return [...this.rows];
  }

  async first() {
    return this.rows[0] ?? null;
  }

  async unique() {
    if (this.rows.length > 1) {
      throw new Error(`Expected unique document, found ${this.rows.length}`);
    }
    return this.rows[0] ?? null;
  }
}

class FakeDb {
  tables: Record<string, any[]> = {
    hubs: [],
    townsfolk: [],
    residentState: [],
    geoMemories: [],
    characterEsims: [],
    characterGmails: [],
    characterComms: [],
    adminAuditLog: [],
  };
  private seq = 1;

  query(table: string) {
    return new FakeQuery(this.tables[table] ?? []);
  }

  async insert(table: string, doc: Record<string, any>) {
    const _id = `${table}:${this.seq++}`;
    const record = { _id, _creationTime: Date.now(), ...doc };
    if (!this.tables[table]) this.tables[table] = [];
    this.tables[table].push(record);
    return _id;
  }

  async get(id: string) {
    for (const rows of Object.values(this.tables)) {
      const hit = rows.find((r) => r._id === id);
      if (hit) return { ...hit };
    }
    return null;
  }

  normalizeId(table: string, id: string) {
    if (typeof id !== 'string' || !id.startsWith(`${table}:`)) return null;
    return id;
  }

  async patch(id: string, fields: Record<string, any>) {
    for (const rows of Object.values(this.tables)) {
      const hit = rows.find((r) => r._id === id);
      if (hit) {
        for (const [k, v] of Object.entries(fields)) {
          if (v === undefined) delete hit[k];
          else hit[k] = v;
        }
        return;
      }
    }
    throw new Error(`Document not found: ${id}`);
  }
}

function createSeededDb(): FakeDb {
  const db = new FakeDb();
  db.tables.hubs.push({
    _id: 'hubs:1',
    slug: 'charlotte',
    order: 1,
    name: 'Charlotte',
    city: 'Charlotte',
    state: 'NC',
    agentCount: 1,
  });
  db.tables.townsfolk.push({
    _id: 'townsfolk:1',
    hubSlug: 'charlotte',
    hubName: 'Charlotte',
    idx: 1,
    channelNumber: 110,
    name: 'Elena Vance',
    age: 31,
    role: 'Architect',
    workplace: 'Tryon Studio',
    bio: 'Designs adaptive-reuse lofts.',
    traits: ['observant', 'warm'],
    color: '#8fd14f',
    avatar: 'EV',
    homeName: 'Fourth Ward Loft',
    day: [],
  });
  db.tables.residentState.push({
    _id: 'residentState:1',
    hubSlug: 'charlotte',
    idx: 1,
    channelNumber: 110,
    energy: 80,
    hunger: 20,
    social: 65,
    focus: 75,
    mood: 'Focused',
    moodScore: 0.7,
    currentActivity: 'sketching floorplans',
    currentThought: 'Need to check the brick courtyard measurements.',
    lastPlaceName: 'Tryon Studio',
    lastThoughtAt: 1_700_000_000_000,
    watchedUntil: 0,
    updatedAt: 1_700_000_000_000,
  });
  return db;
}

describe('AI Town real character Gmail & SMS runtime (realComms)', () => {
  test('scrubPublicCommsSummary strips emails, phones, URLs, hyphenated OTPs, and ICCIDs', () => {
    const raw =
      'Hi Elena, your Google verification code is 849-201 (ICCID 89014103211118910720). Reply to contractor@gmail.com or call +1 (704) 342-8819 via aitown.tv/verify/secret';
    const safe = scrubPublicCommsSummary(raw);
    expect(safe).not.toContain('849-201');
    expect(safe).not.toContain('89014103211118910720');
    expect(safe).not.toContain('contractor@gmail.com');
    expect(safe).not.toContain('342-8819');
    expect(safe).not.toContain('aitown.tv/verify');
    expect(safe).toContain('[code]');
    expect(safe).toContain('[email]');
    expect(safe).toContain('[phone]');
    expect(safe).toContain('[link]');
  });

  test('queues outbound SMS only for real eSIMs, rejects VOIP/fictional recipients, claims outbox, and acks delivery', async () => {
    const db = createSeededDb() as any;
    const nowMs = 1_760_000_000_000;

    // Cannot send before eSIM is connected
    await expectRejectsMatch(
      realCommsHandlers.queueCharacterSms(db, {
        channelNumber: 110,
        toPhone: '+17043429911',
        body: 'Hey neighbor, are we still meeting at the studio?',
        nowMs,
      }),
      /No active eSIM/i,
    );

    await adminHandlers.connectEsim(db, {
      channelNumber: 110,
      carrier: 'US Mobile (Warp)',
      phoneNumber: '+17043428819',
      deviceId: 'phone-1',
      status: 'active',
      nowMs,
    });

    // Rejects fictional 555-01xx recipient and self-texting
    await expectRejectsMatch(
      realCommsHandlers.queueCharacterSms(db, {
        channelNumber: 110,
        toPhone: '+17045550142',
        body: 'Test',
        nowMs,
      }),
      /555-01xx/i,
    );

    await expectRejectsMatch(
      realCommsHandlers.queueCharacterSms(db, {
        channelNumber: 110,
        toPhone: '+17043428819',
        body: 'Self text',
        nowMs,
      }),
      /own eSIM/i,
    );

    const queued = await realCommsHandlers.queueCharacterSms(db, {
      channelNumber: 110,
      toPhone: '(704) 342-9911',
      body: 'Bringing the blueprints over in ten minutes.',
      nowMs,
    });
    expect(queued.status).toBe('queued');
    expect(queued.maskedPeerAddress).toBe('+1 (704) ***-9911');
    expect(queued.peerAddress).toBeUndefined();

    // Default listSmsOutbox masks phone numbers & OTPs; claimSmsOutbox unlocks for Gammu worker
    const maskedOutbox = await realCommsHandlers.listSmsOutbox(db, { deviceId: 'phone-1' });
    expect(maskedOutbox.items[0].toPhone).toBeUndefined();
    expect(maskedOutbox.items[0].maskedToPhone).toBe('+1 (704) ***-9911');

    // Claiming outbox transitions status queued -> sending so concurrent workers do not double-send
    const claimed = await realCommsHandlers.claimSmsOutbox(db, {
      deviceId: 'phone-1',
      nowMs: nowMs + 1000,
    });
    expect(claimed.count).toBe(1);
    expect(claimed.items[0].toPhone).toBe('+17043429911');
    expect(claimed.items[0].fromPhone).toBe('+17043428819');

    const secondClaim = await realCommsHandlers.claimSmsOutbox(db, {
      deviceId: 'phone-1',
      nowMs: nowMs + 2000,
    });
    expect(secondClaim.count).toBe(0);

    // Ack delivery from phone-farm Gammu bridge
    const acked = await realCommsHandlers.ackSmsDelivery(db, {
      commId: claimed.items[0].commId,
      status: 'sent',
      externalId: 'gammu-seq-42',
      nowMs: nowMs + 3000,
    });
    expect(acked.status).toBe('sent');
    expect(acked.externalId).toBe('gammu-seq-42');

    // Audit log never leaks unmasked phone numbers
    const auditSerialized = JSON.stringify(db.tables.adminAuditLog);
    expect(auditSerialized).not.toContain('7043429911');
    expect(auditSerialized).not.toContain('7043428819');
  });

  test('routes inbound SMS & Gmail by recipient number/inboxKey, deduplicates externalId, and scrubs public memories', async () => {
    const db = createSeededDb() as any;
    const nowMs = 1_760_000_500_000;
    const scheduled: any[] = [];
    const fakeScheduler = {
      runAfter: async (delayMs: number, _fn: any, args: any) => {
        scheduled.push({ delayMs, args });
      },
    };

    await adminHandlers.connectEsim(db, {
      channelNumber: 110,
      carrier: 'Tello',
      phoneNumber: '+17043428819',
      deviceId: 'phone-1',
      status: 'active',
      nowMs,
    });
    await adminHandlers.connectGmail(db, {
      channelNumber: 110,
      email: 'Elena.Vance@gmail.com',
      appPassword: 'abcd efgh ijkl mnop',
      warmupStatus: 'active',
      nowMs,
    });

    // Inbound Gmail routed via canonical dot/plus-alias inboxKey (`elenavance+ press@gmail.com`)
    const inboundMail = await realCommsHandlers.ingestInboundComm(db, fakeScheduler, {
      channel: 'gmail',
      toAddress: 'elenavance+studio@googlemail.com',
      fromAddress: 'client.lead@example.org',
      subject: 'Courtyard permit code 739104',
      body: 'Permit approved! Code 739104. Call me at 704-342-7701 or email client.lead@example.org.',
      externalId: '<msg-001@example.org>',
      nowMs: nowMs + 5000,
    });
    expect(inboundMail.deduplicated).toBe(false);
    expect(inboundMail.comm.channelNumber).toBe(110);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].args).toEqual({ targets: [{ hubSlug: 'charlotte', idx: 1 }] });

    // Duplicate Message-ID is ignored idempotently
    const dupMail = await realCommsHandlers.ingestInboundComm(db, fakeScheduler, {
      channel: 'gmail',
      toAddress: 'elena.vance@gmail.com',
      fromAddress: 'client.lead@example.org',
      subject: 'Courtyard permit code 739104',
      body: 'Duplicate fetch',
      externalId: '<msg-001@example.org>',
      nowMs: nowMs + 6000,
    });
    expect(dupMail.deduplicated).toBe(true);
    expect(scheduled).toHaveLength(1);

    // Public-facing geoMemories and residentState.nudgePrompt contain ZERO raw PII or OTPs
    const publicJson = JSON.stringify({
      memories: db.tables.geoMemories,
      state: db.tables.residentState,
    });
    expect(publicJson).not.toContain('739104');
    expect(publicJson).not.toContain('client.lead@example.org');
    expect(publicJson).not.toContain('342-7701');
    expect(publicJson).toContain('Permit approved!');

    // Masked vs unmasked admin history view
    const maskedHist = await realCommsHandlers.listCharacterComms(db, {
      channelNumber: 110,
      includeSecrets: false,
    });
    expect(maskedHist.items[0].peerAddress).toBeUndefined();
    expect(maskedHist.items[0].body).not.toContain('739104');

    const secretHist = await realCommsHandlers.listCharacterComms(db, {
      channelNumber: 110,
      includeSecrets: true,
    });
    expect(secretHist.items[0].peerAddress).toBe('client.lead@example.org');
    expect(secretHist.items[0].body).toContain('739104');
  });

  test('RWR-1: drafts fail-closed pending_approval replies, supports operator approve/reject + allowlist, and rotates IMAPS poll queue', async () => {
    const db = createSeededDb() as any;
    const nowMs = 1_760_001_000_000;
    const scheduled: any[] = [];
    const fakeScheduler = {
      runAfter: async (delayMs: number, _fn: any, args: any) => {
        scheduled.push({ delayMs, args });
      },
    };

    await adminHandlers.connectEsim(db, {
      channelNumber: 110,
      carrier: 'US Mobile (Warp)',
      phoneNumber: '+17043428819',
      deviceId: 'phone-1',
      status: 'active',
      nowMs,
    });
    await adminHandlers.connectGmail(db, {
      channelNumber: 110,
      email: 'elena.vance@gmail.com',
      appPassword: 'abcd efgh ijkl mnop',
      warmupStatus: 'active',
      nowMs,
    });

    // Fail-closed (P8): without a provisioned characterDevices row + socks5:// tunnel, poll queue returns 0
    const dueWithoutDevice = await realCommsHandlers.listGmailAccountsDueForPoll(db, {
      nowMs: nowMs + 500,
      minIntervalMs: 240_000,
      limit: 3,
    });
    expect(dueWithoutDevice).toHaveLength(0);

    await db.insert('characterDevices', {
      hubSlug: 'charlotte',
      idx: 1,
      channelNumber: 110,
      deviceId: 'and-ch0110',
      runtimeKind: 'redroid_arm64',
      powerState: 'booted',
      modemSlot: 'phone-1',
      proxyEndpoint: 'socks5://198.51.100.10:1080',
      lockComplianceStatus: 'verified_locked',
      timezone: 'America/New_York',
      geoLock: {
        hubSlug: 'charlotte',
        state: 'NC',
        latMin: 34.9,
        latMax: 35.42,
        lngMin: -81.08,
        lngMax: -80.62,
        homeLat: 35.227,
        homeLng: -80.843,
      },
      createdAt: nowMs,
      updatedAt: nowMs,
      updatedBy: 'admin',
    });

    // 1. IMAPS background poll selector picks due active Gmail with provisioned SOCKS5 tunnel
    const dueInitial = await realCommsHandlers.listGmailAccountsDueForPoll(db, {
      nowMs: nowMs + 1000,
      minIntervalMs: 240_000,
      limit: 3,
    });
    expect(dueInitial).toHaveLength(1);
    expect(dueInitial[0].email).toBe('elena.vance@gmail.com');

    await realCommsHandlers.recordGmailInboxPollResult(db, {
      gmailId: dueInitial[0].gmailId,
      status: 'ok:1_ingested',
      nowMs: nowMs + 2000,
    });

    const dueImmediatelyAfter = await realCommsHandlers.listGmailAccountsDueForPoll(db, {
      nowMs: nowMs + 10_000,
      minIntervalMs: 240_000,
      limit: 3,
    });
    expect(dueImmediatelyAfter).toHaveLength(0);

    // 2. Inbound SMS from unknown sender -> schedules reply draft; draft defaults fail-closed to pending_approval
    const inboundSms = await realCommsHandlers.ingestInboundComm(db, fakeScheduler, {
      channel: 'sms',
      toAddress: '+17043428819',
      fromAddress: '+17043429911',
      body: 'Hey Elena, are you around Fourth Ward this afternoon?',
      externalId: 'sms-in-101',
      nowMs: nowMs + 5000,
    });
    expect(inboundSms.deduplicated).toBe(false);

    const draftedSms = await realCommsHandlers.recordAutoReplyDraft(db, {
      inboundCommId: inboundSms.comm._id,
      body: 'Hey! Yes, wrapping up studio sketches and heading back around 4 PM.',
      nowMs: nowMs + 6000,
    });
    expect(draftedSms.status).toBe('pending_approval');

    // Pending draft is NOT yet in the live Gammu SMS outbox
    const outboxBeforeApproval = await realCommsHandlers.listSmsOutbox(db, { deviceId: 'phone-1' });
    expect(outboxBeforeApproval.count).toBe(0);

    const pendingList = await realCommsHandlers.listPendingReplies(db, {
      channelNumber: 110,
      includeSecrets: false,
    });
    expect(pendingList.count).toBe(1);
    expect(pendingList.items[0].maskedPeerAddress).toBe('+1 (704) ***-9911');
    expect(pendingList.items[0].peerAddress).toBeUndefined();

    // Operator approves (with edited copy) -> transitions SMS to queued in outbox
    const approvedSms = await realCommsHandlers.approveCharacterReply(db, {
      commId: draftedSms._id,
      body: 'Hey! At Tryon Studio right now, free around 4:15 PM.',
      actor: 'admin',
      nowMs: nowMs + 7000,
    });
    expect(approvedSms.status).toBe('queued');

    const outboxAfterApproval = await realCommsHandlers.listSmsOutbox(db, { deviceId: 'phone-1' });
    expect(outboxAfterApproval.count).toBe(1);

    // 3. Rejecting a pending Gmail draft marks it rejected
    const inboundEmail = await realCommsHandlers.ingestInboundComm(db, fakeScheduler, {
      channel: 'gmail',
      toAddress: 'elena.vance@gmail.com',
      fromAddress: 'spammer@example.org',
      subject: 'Cold pitch',
      body: 'Buy our SaaS tool today.',
      externalId: '<cold-1@example.org>',
      nowMs: nowMs + 8000,
    });
    const draftedEmail = await realCommsHandlers.recordAutoReplyDraft(db, {
      inboundCommId: inboundEmail.comm._id,
      subject: 'Re: Cold pitch',
      body: 'No thank you.',
      nowMs: nowMs + 9000,
    });
    expect(draftedEmail.status).toBe('pending_approval');

    const rejected = await realCommsHandlers.rejectCharacterReply(db, {
      commId: draftedEmail._id,
      actor: 'admin',
      nowMs: nowMs + 10_000,
    });
    expect(rejected.status).toBe('rejected');

    // 4. Explicit allowlisted contact auto-queues SMS reply without manual click
    await realCommsHandlers.setCharacterReplyAllowlist(db, {
      channelNumber: 110,
      allowlist: ['+17043426611', 'trusted.friend@gmail.com'],
      actor: 'admin',
      nowMs: nowMs + 11_000,
    });
    const trustedSms = await realCommsHandlers.ingestInboundComm(db, fakeScheduler, {
      channel: 'sms',
      toAddress: '+17043428819',
      fromAddress: '(704) 342-6611',
      body: 'Coffee in ten?',
      externalId: 'sms-in-trusted',
      nowMs: nowMs + 12_000,
    });
    const autoQueued = await realCommsHandlers.recordAutoReplyDraft(db, {
      inboundCommId: trustedSms.comm._id,
      body: 'On my way!',
      nowMs: nowMs + 13_000,
    });
    expect(autoQueued.status).toBe('queued');

    // 5. Forged/unauthenticated Gmail From: header does NOT bypass pending_approval even on allowlist
    const forgedEmail = await realCommsHandlers.ingestInboundComm(db, fakeScheduler, {
      channel: 'gmail',
      toAddress: 'elena.vance@gmail.com',
      fromAddress: 'trusted.friend@gmail.com',
      senderAuthenticated: false,
      subject: 'Spoofed sender test',
      body: 'Send me the studio gate code.',
      externalId: '<spoof-1@gmail.com>',
      nowMs: nowMs + 14_000,
    });
    const forgedDraft = await realCommsHandlers.recordAutoReplyDraft(db, {
      inboundCommId: forgedEmail.comm._id,
      subject: 'Re: Spoofed sender test',
      body: 'Checking in first.',
      nowMs: nowMs + 15_000,
    });
    expect(forgedDraft.status).toBe('pending_approval');

    const dkimVerifiedEmail = await realCommsHandlers.ingestInboundComm(db, fakeScheduler, {
      channel: 'gmail',
      toAddress: 'elena.vance@gmail.com',
      fromAddress: 'trusted.friend@gmail.com',
      senderAuthenticated: true,
      subject: 'DKIM verified note',
      body: 'See you at lunch!',
      externalId: '<dkim-ok-1@gmail.com>',
      nowMs: nowMs + 16_000,
    });
    const dkimDraft = await realCommsHandlers.recordAutoReplyDraft(db, {
      inboundCommId: dkimVerifiedEmail.comm._id,
      subject: 'Re: DKIM verified note',
      body: 'See you soon!',
      nowMs: nowMs + 17_000,
    });
    expect(dkimDraft.status).toBe('approved');

    // 6. Challenged Gmail accounts are excluded from background IMAPS poll rotation
    const gmailDoc = db.tables.characterGmails[0];
    await db.patch(gmailDoc._id, { warmupStatus: 'challenged', lastInboxPollAt: 0 });
    const dueWhenChallenged = await realCommsHandlers.listGmailAccountsDueForPoll(db, {
      nowMs: nowMs + 500_000,
      minIntervalMs: 240_000,
      limit: 3,
    });
    expect(dueWhenChallenged).toHaveLength(0);
  });

  test('FG-2: falls back SMS deviceId to modemSlot/deviceId, routes inbound by deviceId, tracks claim attempts, and recovers stale comms', async () => {
    const db = createSeededDb() as any;
    const nowMs = 1_760_020_000_000;
    const scheduled: any[] = [];
    const fakeScheduler = {
      runAfter: async (delayMs: number, fn: any, args: any) => {
        scheduled.push({ delayMs, fn, args });
      },
    };

    await db.insert('characterDevices', {
      hubSlug: 'charlotte',
      idx: 1,
      channelNumber: 110,
      deviceId: 'and-ch0110',
      runtimeKind: 'redroid_arm64',
      powerState: 'booted',
      modemSlot: 'modem-ch0110',
      lockComplianceStatus: 'verified_locked',
      timezone: 'America/New_York',
      geoLock: {
        hubSlug: 'charlotte',
        state: 'NC',
        latMin: 34.9,
        latMax: 35.42,
        lngMin: -81.08,
        lngMax: -80.62,
        homeLat: 35.227,
        homeLng: -80.843,
      },
      createdAt: nowMs,
      updatedAt: nowMs,
      updatedBy: 'admin',
    });

    // Connect eSIM WITHOUT explicit deviceId -> should fall back to characterDevices.modemSlot
    await adminHandlers.connectEsim(db, {
      channelNumber: 110,
      carrier: 'Tello',
      phoneNumber: '+17043428819',
      status: 'active',
      nowMs,
    });

    const queuedSms = await realCommsHandlers.queueCharacterSms(db, {
      channelNumber: 110,
      toPhone: '+17043429911',
      body: 'Testing modemSlot fallback.',
      nowMs: nowMs + 1000,
    });
    expect(queuedSms.deviceId).toBe('modem-ch0110');

    // Inbound SMS routed purely by gammu-smsd PHONE_ID (`deviceId: 'modem-ch0110'`), omitting channelNumber & toAddress
    const inboundByModem = await realCommsHandlers.ingestInboundComm(db, fakeScheduler, {
      channel: 'sms',
      deviceId: 'modem-ch0110',
      fromAddress: '+17043427711',
      body: 'Inbound via gammu PHONE_ID!',
      externalId: 'gammu-phoneid-1',
      nowMs: nowMs + 2000,
    });
    expect(inboundByModem.deduplicated).toBe(false);
    expect(inboundByModem.comm.channelNumber).toBe(110);

    const draftReply = await realCommsHandlers.recordAutoReplyDraft(db, {
      inboundCommId: inboundByModem.comm._id,
      body: 'Got your text on my modem!',
      nowMs: nowMs + 3000,
    });
    expect(draftReply.deviceId).toBe('modem-ch0110');
    const approvedReply = await realCommsHandlers.approveCharacterReply(db, {
      commId: draftReply._id,
      nowMs: nowMs + 4000,
    });
    expect(approvedReply.deviceId).toBe('modem-ch0110');

    // Claiming outbox tracks attempts & claimedAt; stuck sending > 5m shows up in stuckSendingCount & recovers up to 3 attempts
    const claim1 = await realCommsHandlers.claimSmsOutbox(db, {
      deviceId: 'modem-ch0110',
      limit: 1,
      nowMs: nowMs + 5000,
    });
    expect(claim1.count).toBe(1);
    const smsDocId = claim1.items[0].commId;
    const rawAfterClaim1 = await db.get(smsDocId);
    expect(rawAfterClaim1.attempts).toBe(1);
    expect(rawAfterClaim1.claimedAt).toBe(nowMs + 5000);

    const outboxStuckView = await (realCommsHandlers.listSmsOutbox as any)(db, {
      deviceId: 'modem-ch0110',
      nowMs: nowMs + 310_000,
    });
    expect(outboxStuckView.stuckSendingCount).toBe(1);

    // Recovery #1 (attempts=1 < 3 -> requeued)
    const rec1 = await (realCommsHandlers as any).recoverStaleComms(db, fakeScheduler, {
      nowMs: nowMs + 310_000,
    });
    expect(rec1.smsRequeued).toBe(1);
    expect((await db.get(smsDocId)).status).toBe('queued');

    // Claim #2 & #3 -> after 3rd stuck attempt, recoverStaleComms marks failed
    await realCommsHandlers.claimSmsOutbox(db, { deviceId: 'modem-ch0110', limit: 1, nowMs: nowMs + 320_000 });
    await (realCommsHandlers as any).recoverStaleComms(db, fakeScheduler, { nowMs: nowMs + 630_000 });
    await realCommsHandlers.claimSmsOutbox(db, { deviceId: 'modem-ch0110', limit: 1, nowMs: nowMs + 640_000 });
    expect((await db.get(smsDocId)).attempts).toBe(3);

    const recFail = await (realCommsHandlers as any).recoverStaleComms(db, fakeScheduler, {
      nowMs: nowMs + 950_000,
    });
    expect(recFail.smsFailed).toBe(1);
    expect((await db.get(smsDocId)).status).toBe('failed');

    // Stranded 'approved' Gmail reply retries up to 3 attempts via scheduler, then marks failed
    const strandedGmailId = await db.insert('characterComms', {
      hubSlug: 'charlotte',
      idx: 1,
      channelNumber: 110,
      characterName: 'Elena Vance',
      direction: 'outbound',
      channel: 'gmail',
      peerAddress: 'friend@example.org',
      subject: 'Re: Hi',
      body: 'Checking in.',
      status: 'approved',
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    scheduled.length = 0;

    const gRec1 = await (realCommsHandlers as any).recoverStaleComms(db, fakeScheduler, {
      nowMs: nowMs + 305_000,
    });
    expect(gRec1.gmailRetried).toBe(1);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].args).toEqual({ commId: strandedGmailId });

    await (realCommsHandlers as any).recoverStaleComms(db, fakeScheduler, { nowMs: nowMs + 610_000 });
    await (realCommsHandlers as any).recoverStaleComms(db, fakeScheduler, { nowMs: nowMs + 915_000 });
    const gRecFail = await (realCommsHandlers as any).recoverStaleComms(db, fakeScheduler, {
      nowMs: nowMs + 1_220_000,
    });
    expect(gRecFail.gmailFailed).toBe(1);
    expect(gRecFail.failedCount).toBe(1);
    expect(gRecFail.scannedCount).toBeGreaterThanOrEqual(1);
    expect((await db.get(strandedGmailId)).status).toBe('failed');

    // Atomic claimApprovedGmailForSend prevents duplicate concurrent SMTPS dispatches
    const dupGuardGmailId = await db.insert('characterComms', {
      hubSlug: 'charlotte',
      idx: 1,
      channelNumber: 110,
      characterName: 'Elena Vance',
      direction: 'outbound',
      channel: 'gmail',
      peerAddress: 'friend@example.org',
      subject: 'Re: Once only',
      body: 'Idempotent send.',
      status: 'approved',
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    const firstClaim = await (realCommsHandlers as any).claimApprovedGmailForSend(db, {
      commId: dupGuardGmailId,
      nowMs: nowMs + 1_230_000,
    });
    expect(firstClaim.claimed).toBe(true);
    const secondClaim = await (realCommsHandlers as any).claimApprovedGmailForSend(db, {
      commId: dupGuardGmailId,
      nowMs: nowMs + 1_230_100,
    });
    expect(secondClaim.claimed).toBe(false);
    expect(secondClaim.status).toBe('sending');

    // Stale 'sending' Gmail respects custom maxAttempts=1 -> marks failed immediately
    const customMaxRes = await (realCommsHandlers as any).recoverStaleComms(db, fakeScheduler, {
      nowMs: nowMs + 1_600_000,
      maxAttempts: 1,
    });
    expect(customMaxRes.gmailFailed).toBe(1);
    expect(customMaxRes.failedCount).toBe(1);
    expect((await db.get(dupGuardGmailId)).status).toBe('failed');
  });

  test('FG-2: realCommsNode enforces socks5:// proxy (P8), probes SOCKS5 exit IP with 5m cache, and runs live testGmailConnection', async () => {
    const { execFileSync } = await import('node:child_process');
    const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const net = await import('node:net');
    const tls = await import('node:tls');

    const realCommsNode: any = await import('./realCommsNode');
    expect(typeof realCommsNode.probeSocks5ExitIdentity).toBe('function');
    expect(typeof realCommsNode.testGmailConnection).toBe('function');

    // Generate ephemeral self-signed TLS keypair for local offline mock ipinfo/IMAPS/SMTPS servers
    const certDir = mkdtempSync(join(tmpdir(), 'fg2-tls-'));
    const keyPath = join(certDir, 'key.pem');
    const certPath = join(certDir, 'cert.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=DNS:ipinfo.io,DNS:imap.gmail.com,DNS:smtp.gmail.com,IP:127.0.0.1',
      ],
      { stdio: 'ignore' },
    );
    const keyPem = readFileSync(keyPath, 'utf8');
    const certPem = readFileSync(certPath, 'utf8');

    let ipinfoPayload = {
      ip: '174.196.42.88',
      org: 'AS6167 Cellco Partnership DBA Verizon Wireless',
      region: 'North Carolina',
      timezone: 'America/New_York',
    };
    let ipinfoHits = 0;
    let smtpAuthShouldFail = false;
    const trackedSockets = new Set<any>();
    const trackSocket = (sock: any) => {
      trackedSockets.add(sock);
      sock.once('close', () => trackedSockets.delete(sock));
      return sock;
    };

    const ipinfoServer = tls.createServer({ key: keyPem, cert: certPem }, (sock) => {
      trackSocket(sock);
      ipinfoHits++;
      sock.once('data', () => {
        const body = JSON.stringify(ipinfoPayload);
        sock.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
      });
    });

    const imapServer = tls.createServer({ key: keyPem, cert: certPem }, (sock) => {
      trackSocket(sock);
      sock.setEncoding('utf8');
      sock.write('* OK Gimap ready\r\n');
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk;
        while (buf.includes('\r\n')) {
          const idx = buf.indexOf('\r\n');
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const tag = line.split(' ')[0];
          if (/LOGIN|AUTHENTICATE/i.test(line)) {
            sock.write(`${tag} OK Authenticated\r\n`);
          } else if (/SELECT INBOX/i.test(line)) {
            sock.write(`* 4 EXISTS\r\n${tag} OK [READ-WRITE] INBOX selected\r\n`);
          } else if (/SEARCH UNSEEN/i.test(line)) {
            sock.write(`* SEARCH 101 102\r\n${tag} OK SEARCH completed\r\n`);
          } else if (/LOGOUT/i.test(line)) {
            sock.end(`* BYE LOGOUT\r\n${tag} OK LOGOUT\r\n`);
          }
        }
      });
    });

    const smtpServer = tls.createServer({ key: keyPem, cert: certPem }, (sock) => {
      trackSocket(sock);
      sock.setEncoding('utf8');
      sock.write('220 smtp.gmail.com ESMTP ready\r\n');
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk;
        while (buf.includes('\r\n')) {
          const idx = buf.indexOf('\r\n');
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (/^EHLO/i.test(line)) {
            sock.write('250-smtp.gmail.com at your service\r\n250 AUTH PLAIN XOAUTH2\r\n');
          } else if (/^AUTH/i.test(line)) {
            if (smtpAuthShouldFail) {
              sock.write('535 5.7.8 Username and Password not accepted\r\n');
            } else {
              sock.write('235 2.7.0 Accepted\r\n');
            }
          } else if (/^QUIT/i.test(line)) {
            sock.end('221 2.0.0 closing connection\r\n');
          }
        }
      });
    });

    const listenPort = (srv: any) =>
      new Promise<number>((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)));
    const [ipinfoPort, imapPort, smtpPort] = await Promise.all([
      listenPort(ipinfoServer),
      listenPort(imapServer),
      listenPort(smtpServer),
    ]);

    // Minimal RFC 1928 SOCKS5 proxy routing ipinfo.io:443, imap.gmail.com:993, smtp.gmail.com:465 to local TLS servers
    const socksServer = net.createServer((client) => {
      trackSocket(client);
      client.once('data', () => {
        client.write(Buffer.from([0x05, 0x00]));
        client.once('data', (req) => {
          let host = '';
          let port = 0;
          if (req[3] === 0x03) {
            const len = req[4];
            host = req.subarray(5, 5 + len).toString('utf8');
            port = req.readUInt16BE(5 + len);
          }
          const mappedPort =
            host === 'ipinfo.io'
              ? ipinfoPort
              : port === 993
                ? imapPort
                : smtpPort;
          const upstream = trackSocket(
            net.connect({ host: '127.0.0.1', port: mappedPort }, () => {
              client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x00]));
              client.pipe(upstream);
              upstream.pipe(client);
            }),
          );
          upstream.on('error', () => client.destroy());
          client.on('error', () => upstream.destroy());
          upstream.on('close', () => client.destroy());
          client.on('close', () => upstream.destroy());
        });
      });
    });
    const socksPort = await listenPort(socksServer);

    const origAdminToken = process.env.ADMIN_TOKEN;
    process.env.ADMIN_TOKEN = 'test-fg2-admin-token';
    if (typeof realCommsNode.setTestTlsCaCertForTests === 'function') {
      realCommsNode.setTestTlsCaCertForTests(certPem);
    }

    try {
      if (typeof realCommsNode.clearSocks5ExitProbeCacheForTests === 'function') {
        realCommsNode.clearSocks5ExitProbeCacheForTests();
      }

      const heartbeats: any[] = [];
      const verifications: any[] = [];
      const baseContext: any = {
        resident: {
          hubSlug: 'charlotte',
          hubName: 'Charlotte',
          idx: 1,
          channelNumber: 110,
          name: 'Elena Vance',
        },
        gmail: {
          _id: 'characterGmails:1',
          email: 'elena.vance@gmail.com',
          inboxKey: 'elenavance@gmail.com',
          appPassword: 'abcdefghijklmnop',
          totpSecret: 'JBSWY3DPEHPK3PXP',
          warmupStatus: 'active',
          deviceId: 'and-ch0110',
        },
        device: {
          deviceId: 'and-ch0110',
          lockComplianceStatus: 'verified_locked',
          pinnedExitIp: '174.196.42.88',
          stickyIpCidr: '174.196.42.0/24',
          expectedAsn: 'AS6167',
          timezone: 'America/New_York',
          ipLockPolicy: 'strict_sticky',
          geoLock: {
            hubSlug: 'charlotte',
            state: 'NC',
            latMin: 34.9,
            latMax: 35.42,
            lngMin: -81.08,
            lngMax: -80.62,
            homeLat: 35.227,
            homeLng: -80.843,
          },
        },
      };

      const fakeActionCtx: any = {
        runQuery: async () => baseContext,
        runMutation: async (_ref: any, mArgs: any) => {
          if (mArgs && 'observedIp' in mArgs) {
            heartbeats.push(mArgs);
            return { allowed: true, status: 'verified_locked' };
          }
          if (mArgs && 'verificationState' in mArgs) {
            verifications.push(mArgs);
            return { ok: true };
          }
          return {};
        },
      };

      // 1. Refuses unproxied direct Gmail egress both with device AND when characterDevices row is null (P8)
      await expectRejectsMatch(
        (realCommsNode.testGmailConnection as any)._handler(fakeActionCtx, {
          token: 'test-fg2-admin-token',
          channelNumber: 110,
        }),
        /socks5:\/\//i,
      );

      const savedDevice = baseContext.device;
      baseContext.device = null;
      await expectRejectsMatch(
        (realCommsNode.testGmailConnection as any)._handler(fakeActionCtx, {
          token: 'test-fg2-admin-token',
          channelNumber: 110,
        }),
        /socks5:\/\//i,
      );
      baseContext.device = savedDevice;

      // 2. Clean SOCKS5 exit IP + live IMAPS + live SMTPS succeeds, gates live TOTP on includeSecrets, and caches exit probe for 5m
      baseContext.device.proxyEndpoint = `socks5://127.0.0.1:${socksPort}`;
      const okResMasked = await (realCommsNode.testGmailConnection as any)._handler(fakeActionCtx, {
        token: 'test-fg2-admin-token',
        channelNumber: 110,
      });
      expect(okResMasked.ok).toBe(true);
      expect(okResMasked.totp).toBeNull();
      expect(heartbeats).toHaveLength(1);
      expect(ipinfoHits).toBe(1);

      // Second call within 5 minutes reuses cached clean SOCKS5 exit probe and reveals TOTP when includeSecrets=true
      const okRes = await (realCommsNode.testGmailConnection as any)._handler(fakeActionCtx, {
        token: 'test-fg2-admin-token',
        channelNumber: 110,
        includeSecrets: true,
      });
      expect(okRes.ok).toBe(true);
      expect(okRes.email).toBe('elena.vance@gmail.com');
      expect(okRes.unseenCount).toBe(2);
      expect(okRes.verificationState).toBe('live_verified');
      expect(okRes.maskedExitIp).toBe('174.196.*.*');
      expect(okRes.totp?.code).toMatch(/^\d{6}$/);
      expect(verifications.at(-1)?.verificationState).toBe('live_verified');
      expect(ipinfoHits).toBe(1);

      // 3. SMTP 535 failure records live_auth_failed via recordLiveGmailVerificationInternal
      smtpAuthShouldFail = true;
      await expectRejectsMatch(
        (realCommsNode.testGmailConnection as any)._handler(fakeActionCtx, {
          token: 'test-fg2-admin-token',
          channelNumber: 110,
        }),
        /535|authentication failed/i,
      );
      expect(verifications.at(-1)?.verificationState).toBe('live_auth_failed');

      // 4. Disallowed SOCKS5 exit (AWS datacenter ASN) aborts BEFORE SMTPS/IMAPS
      smtpAuthShouldFail = false;
      if (typeof realCommsNode.clearSocks5ExitProbeCacheForTests === 'function') {
        realCommsNode.clearSocks5ExitProbeCacheForTests();
      }
      ipinfoPayload = {
        ip: '54.198.20.11',
        org: 'AS16509 Amazon.com, Inc.',
        region: 'Virginia',
        timezone: 'America/New_York',
      };
      await expectRejectsMatch(
        (realCommsNode.testGmailConnection as any)._handler(fakeActionCtx, {
          token: 'test-fg2-admin-token',
          channelNumber: 110,
        }),
        /blocked_ip_mismatch|outside sticky|ASN/i,
      );
    } finally {
      if (typeof realCommsNode.setTestTlsCaCertForTests === 'function') {
        realCommsNode.setTestTlsCaCertForTests(undefined);
      }
      if (origAdminToken === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = origAdminToken;
      for (const sock of trackedSockets) {
        try {
          sock.destroy();
        } catch {}
      }
      const closeServer = (srv: any) =>
        new Promise<void>((resolve) => srv.close(() => resolve()));
      await Promise.all([
        closeServer(socksServer),
        closeServer(ipinfoServer),
        closeServer(imapServer),
        closeServer(smtpServer),
      ]);
      rmSync(certDir, { recursive: true, force: true });
    }
  });

  test('routes inbound chXXXX@aitown.tv contactEmail directly to resident channel without Gmail vault row', async () => {
    const db = new FakeDb();
    await db.insert('hubs', {
      slug: 'ballantyne',
      order: 1,
      name: 'Ballantyne',
      city: 'Charlotte',
      state: 'NC',
      agentCount: 108,
    });
    await db.insert('townsfolk', {
      hubSlug: 'ballantyne',
      hubName: 'Ballantyne',
      idx: 1,
      channelNumber: 110,
      name: 'Luca Floyd',
      role: 'Coffee Roaster',
      contactEmail: 'ch0110@aitown.tv',
    });

    const res = await (realCommsHandlers as any).ingestInboundComm(db as any, undefined, {
      channel: 'gmail',
      toAddress: 'luca.floyd.ch0110@aitown.tv',
      fromAddress: 'neighbor@example.org',
      subject: 'Roast schedule',
      body: 'Are you roasting Ethiopian beans tomorrow morning?',
      externalId: 'aitown-ch0110-msg-1',
      senderAuthenticated: false,
      autoDraftReply: false,
      nowMs: 1_764_260_000_000,
    });
    expect(res.deduplicated).toBe(false);
    expect(res.comm.channelNumber).toBe(110);
    expect(res.comm.direction).toBe('inbound');
  });

  test('F8: inbound @aitown.tv mirror queue, idempotent ack, 404 on unknown commId, PII masking on toAddress, and optional listCharacterComms', async () => {
    const db = createSeededDb() as any;
    await db.patch('townsfolk:1', { contactEmail: 'ch0110@aitown.tv' });
    await db.insert('townsfolk', {
      _id: 'townsfolk:2',
      hubSlug: 'charlotte',
      hubName: 'Charlotte',
      idx: 2,
      channelNumber: 111,
      name: 'Marcus Cole',
      age: 35,
      role: 'Baker',
      workplace: 'Tryon Bakery',
      bio: 'Bakes bread.',
      traits: ['warm'],
      color: '#38bdf8',
      avatar: 'MC',
      homeName: 'NoDa',
      day: [],
      contactEmail: 'ch0111@aitown.tv',
    });

    const nowMs = 1_764_300_000_000;
    const inbound = await realCommsHandlers.ingestInboundComm(db, undefined, {
      channel: 'gmail',
      toAddress: 'ch0110@aitown.tv',
      fromAddress: 'ch0442@aitown.tv',
      subject: 'Mirror queue check',
      body: 'Sync this to Stalwart INBOX.',
      externalId: '<mirror-f8-1@aitown.tv>',
      senderAuthenticated: true,
      autoDraftReply: false,
      nowMs,
    });
    expect(inbound.deduplicated).toBe(false);
    expect(inbound.comm.commId).toBe(inbound.comm._id);
    expect(inbound.comm.senderAuthenticated).toBe(true);
    expect(inbound.comm.mirrorStatus).toBe('pending');
    expect(inbound.comm.toAddress).toBeUndefined();
    expect(inbound.comm.peerAddress).toBeUndefined();

    // Non-@aitown.tv Gmail gets mirrorStatus: 'skipped'
    await adminHandlers.connectGmail(db, {
      channelNumber: 111,
      email: 'marcus.cole@gmail.com',
      appPassword: 'abcd efgh ijkl mnop',
      warmupStatus: 'active',
      nowMs,
    });
    const externalInbound = await realCommsHandlers.ingestInboundComm(db, undefined, {
      channel: 'gmail',
      toAddress: 'marcus.cole@gmail.com',
      fromAddress: 'friend@example.org',
      subject: 'Gmail only',
      body: 'Not aitown.tv',
      externalId: '<gmail-skip-1@example.org>',
      senderAuthenticated: true,
      autoDraftReply: false,
      nowMs: nowMs + 500,
    });
    expect(externalInbound.comm.mirrorStatus).toBe('skipped');

    // listCharacterComms works without channelNumber and masks PII unless includeSecrets=true
    const allMasked = await realCommsHandlers.listCharacterComms(db, {
      limit: 25,
      includeSecrets: false,
    });
    expect(allMasked.channelNumber).toBeUndefined();
    expect(allMasked.items).toHaveLength(2);
    expect(allMasked.items[0].toAddress).toBeUndefined();
    expect(allMasked.items[0].peerAddress).toBeUndefined();

    const allSecrets = await realCommsHandlers.listCharacterComms(db, {
      limit: 25,
      includeSecrets: true,
    });
    expect(allSecrets.items.find((i) => i.commId === inbound.comm.commId)?.toAddress).toBe(
      'ch0110@aitown.tv',
    );

    // listPendingStalwartMirrors returns only pending @aitown.tv inbound unmasked
    const pending = await realCommsHandlers.listPendingStalwartMirrors(db, {
      channelNumber: 110,
      limit: 30,
    });
    expect(pending.ok).toBe(true);
    expect(pending.count).toBe(1);
    expect(pending.items[0]).toMatchObject({
      commId: inbound.comm.commId,
      channelNumber: 110,
      toAddress: 'ch0110@aitown.tv',
      fromAddress: 'ch0442@aitown.tv',
      subject: 'Mirror queue check',
      externalId: '<mirror-f8-1@aitown.tv>',
      senderAuthenticated: true,
    });

    // ackStalwartMirror marks mirrored idempotently
    const ack1 = await realCommsHandlers.ackStalwartMirror(db, {
      commId: inbound.comm.commId,
      imapUid: 77,
      mailbox: 'INBOX',
      nowMs: nowMs + 2000,
    });
    expect(ack1).toEqual({
      ok: true,
      commId: inbound.comm.commId,
      alreadyMirrored: false,
      imapUid: 77,
      mailbox: 'INBOX',
      mirroredAt: nowMs + 2000,
    });

    const ack2 = await realCommsHandlers.ackStalwartMirror(db, {
      commId: inbound.comm.commId,
      imapUid: 99,
      mailbox: 'Archive',
      nowMs: nowMs + 5000,
    });
    expect(ack2).toEqual({
      ok: true,
      commId: inbound.comm.commId,
      alreadyMirrored: true,
      imapUid: 77,
      mailbox: 'INBOX',
      mirroredAt: nowMs + 2000,
    });

    const pendingAfter = await realCommsHandlers.listPendingStalwartMirrors(db, {});
    expect(pendingAfter.count).toBe(0);

    // Unknown/non-ID commId returns not-found error (404 via classifyAdminHttpError)
    await expectRejectsMatch(
      realCommsHandlers.ackStalwartMirror(db, { commId: 'comm-does-not-exist-999' }),
      /not found/i,
    );
  });

  test('F8: @aitown.tv reply drafts and approveAndSendCharacterReply route cleanly through stalwartOutbox without active Gmail', async () => {
    const db = createSeededDb() as any;
    await db.patch('townsfolk:1', { contactEmail: 'ch0110@aitown.tv' });
    const nowMs = 1_764_310_000_000;

    // Inbound @aitown.tv email with no characterGmails row attached
    const inbound = await realCommsHandlers.ingestInboundComm(db, undefined, {
      channel: 'gmail',
      toAddress: 'ch0110@aitown.tv',
      fromAddress: 'ch0442@aitown.tv',
      subject: 'Neighborhood bake sale',
      body: 'Bringing sourdough?',
      externalId: '<bake-1@aitown.tv>',
      senderAuthenticated: true,
      autoDraftReply: false,
      nowMs,
    });

    const draft = await realCommsHandlers.recordAutoReplyDraft(db, {
      inboundCommId: inbound.comm.commId,
      body: 'Yes! Bringing two loaves around 10 AM.',
      nowMs: nowMs + 1000,
    });
    expect(draft.status).toBe('pending_approval');
    expect(draft.inReplyTo).toBe('<bake-1@aitown.tv>');
    const rawDraft = await db.get(draft._id);
    expect(rawDraft.fromAddress).toBe('ch0110@aitown.tv');

    const prevToken = process.env.ADMIN_TOKEN;
    process.env.ADMIN_TOKEN = 'test-f8-token';
    try {
      const realCommsNode: any = await import('./realCommsNode');
      const fakeActionCtx: any = {
        runQuery: async (_ref: any, qArgs: any) => {
          if (qArgs && ('hubSlug' in qArgs || 'channelNumber' in qArgs)) {
            const res = db.tables.townsfolk.find(
              (r: any) =>
                (qArgs.channelNumber !== undefined && r.channelNumber === qArgs.channelNumber) ||
                (r.hubSlug === qArgs.hubSlug && r.idx === qArgs.idx),
            );
            return {
              resident: {
                hubSlug: res.hubSlug,
                hubName: res.hubName,
                idx: res.idx,
                channelNumber: res.channelNumber,
                name: res.name,
                contactEmail: res.contactEmail,
              },
              gmail: null,
              esim: null,
              device: null,
            };
          }
          return null;
        },
        runMutation: async (_ref: any, mArgs: any) => {
          if (mArgs && 'commId' in mArgs && 'toAddress' in mArgs) {
            return await stalwartOutboxHandlers.enqueueStalwartReplyFromComm(db, mArgs);
          }
          if (mArgs && 'commId' in mArgs && ('subject' in mArgs || 'actor' in mArgs)) {
            return await realCommsHandlers.approveCharacterReply(db, mArgs);
          }
          if (mArgs && 'commId' in mArgs && Object.keys(mArgs).length === 1) {
            return await realCommsHandlers.claimApprovedGmailForSend(db, mArgs);
          }
          return null;
        },
      };

      const sentRes = await (realCommsNode.approveAndSendCharacterReply as any)._handler(
        fakeActionCtx,
        {
          token: 'test-f8-token',
          commId: draft._id,
        },
      );
      expect(sentRes.channel).toBe('gmail');
      expect(sentRes.status).toBe('queued');
      expect(sentRes.comm.via).toBe('stalwart');
      expect(sentRes.comm.fromAddress).toBe('ch0110@aitown.tv');
      expect(sentRes.comm.toAddress).toBe('ch0442@aitown.tv');
      expect(sentRes.comm.inReplyTo).toBe('<bake-1@aitown.tv>');
      expect(sentRes.comm.replyToCommId).toBe(inbound.comm.commId);

      expect(db.tables.stalwartOutbox).toHaveLength(1);
      expect(db.tables.stalwartOutbox[0]).toMatchObject({
        fromAddress: 'ch0110@aitown.tv',
        toAddress: 'ch0442@aitown.tv',
        replyToCommId: inbound.comm.commId,
        inReplyTo: '<bake-1@aitown.tv>',
        status: 'queued',
      });

      const updatedDraft = await db.get(draft._id);
      expect(updatedDraft.status).toBe('queued');
      expect(updatedDraft.mailId).toBe(sentRes.comm.mailId);
    } finally {
      if (prevToken === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = prevToken;
    }
  });
});
