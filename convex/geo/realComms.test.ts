import { adminHandlers } from './admin';
import { realCommsHandlers, scrubPublicCommsSummary } from './realComms';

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
    await expect(
      realCommsHandlers.queueCharacterSms(db, {
        channelNumber: 110,
        toPhone: '+17043429911',
        body: 'Hey neighbor, are we still meeting at the studio?',
        nowMs,
      }),
    ).rejects.toThrow(/No active eSIM/i);

    await adminHandlers.connectEsim(db, {
      channelNumber: 110,
      carrier: 'US Mobile (Warp)',
      phoneNumber: '+17043428819',
      deviceId: 'phone-1',
      status: 'active',
      nowMs,
    });

    // Rejects fictional 555-01xx recipient and self-texting
    await expect(
      realCommsHandlers.queueCharacterSms(db, {
        channelNumber: 110,
        toPhone: '+17045550142',
        body: 'Test',
        nowMs,
      }),
    ).rejects.toThrow(/555-01xx/i);

    await expect(
      realCommsHandlers.queueCharacterSms(db, {
        channelNumber: 110,
        toPhone: '+17043428819',
        body: 'Self text',
        nowMs,
      }),
    ).rejects.toThrow(/own eSIM/i);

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
});
