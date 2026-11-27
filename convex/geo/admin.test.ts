import { adminHandlers, requireAdminToken } from './admin';
import { classifyAdminHttpError, extractAdminTokenFromRequest } from './adminHttp';

type Doc = Record<string, any> & { _id: string };

class FakeQuery {
  private predicates: Array<(doc: Doc) => boolean> = [];
  private sortDir: 'asc' | 'desc' = 'asc';
  private indexFields: string[] = [];

  constructor(
    private readonly docs: Doc[],
    private readonly indexDefs: Record<string, string[]>,
  ) {}

  withIndex(name: string, build?: (q: any) => any) {
    this.indexFields = this.indexDefs[name] ?? [];
    if (build) {
      const builder = {
        eq: (field: string, val: unknown) => {
          this.predicates.push((d) => d[field] === val);
          return builder;
        },
        gt: (field: string, val: any) => {
          this.predicates.push((d) => d[field] !== undefined && d[field] > val);
          return builder;
        },
        gte: (field: string, val: any) => {
          this.predicates.push((d) => d[field] !== undefined && d[field] >= val);
          return builder;
        },
        lt: (field: string, val: any) => {
          this.predicates.push((d) => d[field] !== undefined && d[field] < val);
          return builder;
        },
        lte: (field: string, val: any) => {
          this.predicates.push((d) => d[field] !== undefined && d[field] <= val);
          return builder;
        },
      };
      build(builder);
    }
    return this;
  }

  order(dir: 'asc' | 'desc') {
    this.sortDir = dir;
    return this;
  }

  private evaluate(): Doc[] {
    const matched = this.docs.filter((d) => this.predicates.every((fn) => fn(d)));
    const fields = this.indexFields.length > 0 ? this.indexFields : ['_id'];
    matched.sort((a, b) => {
      for (const f of fields) {
        const av = a[f];
        const bv = b[f];
        if (av === bv) continue;
        if (av === undefined) return -1;
        if (bv === undefined) return 1;
        return av < bv ? -1 : 1;
      }
      return 0;
    });
    if (this.sortDir === 'desc') matched.reverse();
    return matched.map((d) => ({ ...d }));
  }

  async collect(): Promise<Doc[]> {
    return this.evaluate();
  }

  async take(n: number): Promise<Doc[]> {
    return this.evaluate().slice(0, n);
  }

  async first(): Promise<Doc | null> {
    return this.evaluate()[0] ?? null;
  }

  async unique(): Promise<Doc | null> {
    const res = this.evaluate();
    if (res.length > 1) {
      throw new Error(`Expected unique document, found ${res.length}`);
    }
    return res[0] ?? null;
  }
}

class FakeDb {
  private seq = 1;
  public tables: Record<string, Doc[]> = {
    hubs: [],
    townsfolk: [],
    characterEsims: [],
    characterGmails: [],
    adminAuditLog: [],
  };

  private readonly indexes: Record<string, Record<string, string[]>> = {
    hubs: { slug: ['slug'] },
    townsfolk: {
      hub: ['hubSlug'],
      hubIdx: ['hubSlug', 'idx'],
      channel: ['channelNumber'],
    },
    characterEsims: {
      character: ['hubSlug', 'idx'],
      channel: ['channelNumber'],
      phone: ['phoneNumber'],
      iccid: ['iccid'],
      status: ['status', 'updatedAt'],
    },
    characterGmails: {
      character: ['hubSlug', 'idx'],
      channel: ['channelNumber'],
      email: ['email'],
      inboxKey: ['inboxKey'],
      status: ['warmupStatus', 'updatedAt'],
    },
    adminAuditLog: {
      recent: ['createdAt'],
      character: ['hubSlug', 'idx', 'createdAt'],
      channel: ['channelNumber', 'createdAt'],
    },
  };

  query(table: string) {
    if (!this.tables[table]) this.tables[table] = [];
    return new FakeQuery(this.tables[table], this.indexes[table] ?? {});
  }

  async get(id: string): Promise<Doc | null> {
    for (const rows of Object.values(this.tables)) {
      const hit = rows.find((r) => r._id === id);
      if (hit) return { ...hit };
    }
    return null;
  }

  async insert(table: string, value: Record<string, any>): Promise<string> {
    if (!this.tables[table]) this.tables[table] = [];
    const _id = `${table}:${this.seq++}`;
    const clean: Doc = { _id };
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) clean[k] = v;
    }
    this.tables[table].push(clean);
    return _id;
  }

  async patch(id: string, patch: Record<string, any>): Promise<void> {
    for (const rows of Object.values(this.tables)) {
      const hit = rows.find((r) => r._id === id);
      if (hit) {
        for (const [k, v] of Object.entries(patch)) {
          if (v === undefined) delete hit[k];
          else hit[k] = v;
        }
        return;
      }
    }
    throw new Error(`Document ${id} not found`);
  }

  async delete(id: string): Promise<void> {
    for (const [table, rows] of Object.entries(this.tables)) {
      const idx = rows.findIndex((r) => r._id === id);
      if (idx >= 0) {
        this.tables[table].splice(idx, 1);
        return;
      }
    }
  }
}

function seedFixtureDb(): FakeDb {
  const db = new FakeDb();
  void db.insert('hubs', {
    slug: 'charlotte-nc',
    order: 1,
    name: 'Charlotte',
    city: 'Charlotte',
    state: 'NC',
    agentCount: 2,
  });
  void db.insert('hubs', {
    slug: 'raleigh-nc',
    order: 2,
    name: 'Raleigh',
    city: 'Raleigh',
    state: 'NC',
    agentCount: 1,
  });
  void db.insert('townsfolk', {
    hubSlug: 'charlotte-nc',
    hubName: 'Charlotte',
    idx: 0,
    channelNumber: 1,
    name: 'Maya Lin',
    age: 29,
    role: 'Architect',
    workplace: 'Tryon Studio',
    bio: 'Designs adaptive reuse lofts.',
    traits: ['curious', 'methodical'],
    color: '#d8ff3e',
    avatar: 'f01',
    day: [],
    homeName: 'Fourth Ward',
    homeLat: 35.23,
    homeLng: -80.84,
    createdAt: 1_700_000_000_000,
  });
  void db.insert('townsfolk', {
    hubSlug: 'charlotte-nc',
    hubName: 'Charlotte',
    idx: 1,
    channelNumber: 2,
    name: 'Caleb Vance',
    age: 34,
    role: 'Roaster',
    workplace: 'NoDa Roastery',
    bio: 'Roasts single-origin beans.',
    traits: ['warm'],
    color: '#38bdf8',
    avatar: 'm02',
    day: [],
    homeName: 'NoDa',
    homeLat: 35.24,
    homeLng: -80.82,
    createdAt: 1_700_000_000_000,
  });
  void db.insert('townsfolk', {
    hubSlug: 'raleigh-nc',
    hubName: 'Raleigh',
    idx: 0,
    channelNumber: 109,
    name: 'Elena Brooks',
    age: 41,
    role: 'Botanist',
    workplace: 'JC Raulston',
    bio: 'Catalogs Piedmont flora.',
    traits: ['patient'],
    color: '#fb7185',
    avatar: 'f03',
    day: [],
    homeName: 'Oakwood',
    homeLat: 35.78,
    homeLng: -78.63,
    createdAt: 1_700_000_000_000,
  });
  return db;
}

describe('convex/geo/admin — real eSIM & Gmail identity vault', () => {
  test('requireAdminToken enforces constant-time ADMIN_TOKEN validation', () => {
    expect(() => requireAdminToken('secret', undefined)).toThrow(/No ADMIN_TOKEN/);
    expect(() => requireAdminToken('', 'top-secret-token')).toThrow(/rejected/i);
    expect(() => requireAdminToken('wrong-token-value', 'top-secret-token')).toThrow(/rejected/i);
    expect(() => requireAdminToken('top-secret-token', 'top-secret-token')).not.toThrow();
  });

  test('connects eSIM + Gmail to a character, auto-links recoveryPhone, masks by default, and isolates public townsfolk fields', async () => {
    const db = seedFixtureDb();
    const now = 1_760_000_000_000;

    const esimRes = await adminHandlers.connectEsim(db as any, {
      channelNumber: 1,
      carrier: 'US Mobile (Warp)',
      phoneNumber: '(704) 555-0244',
      iccid: '8901 4103 2111 1891 0720',
      lpaUri: 'LPA:1$rsp.truphone.com$MATCH-CH0001-XYZ',
      confirmationCode: '4829',
      deviceId: 'pixel7-slot01',
      planName: 'Unlimited Starter',
      status: 'active',
      refillIntervalDays: 30,
      nowMs: now,
    });
    expect(esimRes.ok).toBe(true);
    expect(esimRes.esim.maskedPhone).toBe('+1 (704) ***-0244');

    const gmailRes = await adminHandlers.connectGmail(db as any, {
      hubSlug: 'charlotte-nc',
      idx: 0,
      email: 'Maya.Lin+ch1@gmail.com',
      password: 'RealPassword!99',
      appPassword: 'abcd efgh ijkl mnop',
      totpSecret: 'JBSWY3DPEHPK3PXP',
      recoveryEmail: 'ops@mikee.ai',
      warmupStatus: 'active',
      localGuideLevel: 4,
      nowMs: now + 1000,
    });
    expect(gmailRes.ok).toBe(true);
    expect(gmailRes.gmail.email).toBe('maya.lin+ch1@gmail.com');
    expect(gmailRes.gmail.inboxKey).toBe('mayalin@gmail.com');
    expect(gmailRes.gmail.maskedRecoveryPhone).toBe('+1 (704) ***-0244');

    // Public townsfolk row must NEVER contain phone digits, carrier, ICCID, LPA, Gmail address, password, or TOTP
    const publicResident = db.tables.townsfolk.find((t) => t.channelNumber === 1)!;
    expect(publicResident.esimAttached).toBe(true);
    expect(publicResident.esimCarrier).toBeUndefined();
    expect(publicResident.esimMaskedPhone).toBeUndefined();
    expect(publicResident.googleAttached).toBe(true);
    expect(publicResident.phone).toBeUndefined();
    expect(publicResident.googleEmail).toBeUndefined();
    expect(JSON.stringify(publicResident)).not.toContain('0244');
    expect(JSON.stringify(publicResident)).not.toContain('7045550244');
    expect(JSON.stringify(publicResident)).not.toContain('MATCH-CH0001-XYZ');
    expect(JSON.stringify(publicResident)).not.toContain('JBSWY3DPEHPK3PXP');
    expect(JSON.stringify(publicResident)).not.toContain('RealPassword!99');

    // Default connection lookup masks secrets; includeSecrets=true reveals secrets + live TOTP
    const maskedView = await adminHandlers.getCharacterConnection(db as any, {
      channelNumber: 1,
      includeSecrets: false,
      nowMs: 59_000,
    });
    expect(maskedView.esim?.maskedPhone).toBe('+1 (704) ***-0244');
    expect((maskedView.esim as any)?.phoneNumber).toBeUndefined();
    expect((maskedView.gmail as any)?.password).toBeUndefined();
    expect(maskedView.totp).toBeNull();

    const secretView = await adminHandlers.getCharacterConnection(db as any, {
      channelNumber: 1,
      includeSecrets: true,
      nowMs: 59_000,
    });
    expect(secretView.esim?.phoneNumber).toBe('+17045550244');
    expect(secretView.esim?.lpaUri).toBe('LPA:1$rsp.truphone.com$MATCH-CH0001-XYZ');
    expect(secretView.gmail?.password).toBe('RealPassword!99');
    expect(secretView.gmail?.appPassword).toBe('abcdefghijklmnop');
    expect(secretView.gmail?.recoveryPhone).toBe('+17045550244');
    expect(secretView.totp?.code).toMatch(/^\d{6}$/);

    // Partial Gmail update preserves existing password/TOTP when omitted, and clears appPassword when passed ""
    await adminHandlers.connectGmail(db as any, {
      channelNumber: 1,
      email: 'Maya.Lin+ch1@gmail.com',
      appPassword: '',
      notes: 'Rotated app password',
      nowMs: now + 5000,
    });
    const afterUpdate = await adminHandlers.getCharacterConnection(db as any, {
      channelNumber: 1,
      includeSecrets: true,
      nowMs: 59_000,
    });
    expect(afterUpdate.gmail?.password).toBe('RealPassword!99');
    expect(afterUpdate.gmail?.totpSecret).toBe('JBSWY3DPEHPK3PXP');
    expect(afterUpdate.gmail?.appPassword).toBeUndefined();

    // Audit log must never contain raw secrets
    const rawAuditJson = JSON.stringify(db.tables.adminAuditLog);
    expect(rawAuditJson).not.toContain('RealPassword!99');
    expect(rawAuditJson).not.toContain('JBSWY3DPEHPK3PXP');
    expect(rawAuditJson).not.toContain('MATCH-CH0001-XYZ');
    expect(rawAuditJson).not.toContain('7045550244');
  });

  test('enforces uniqueness across characters for phone, ICCID, and Gmail inboxKey unless reassign=true', async () => {
    const db = seedFixtureDb();
    await adminHandlers.connectEsim(db as any, {
      channelNumber: 1,
      carrier: 'T-Mobile Prepaid',
      phoneNumber: '+19195550211',
      iccid: '89012608823100001111',
    });
    await adminHandlers.connectGmail(db as any, {
      channelNumber: 1,
      email: 'maya.lin@gmail.com',
    });

    // Duplicate phone on CH 2 refused
    await expect(
      adminHandlers.connectEsim(db as any, {
        channelNumber: 2,
        carrier: 'T-Mobile Prepaid',
        phoneNumber: '919-555-0211',
      }),
    ).rejects.toThrow(/already connected/i);

    // Duplicate ICCID on CH 2 refused
    await expect(
      adminHandlers.connectEsim(db as any, {
        channelNumber: 2,
        carrier: 'T-Mobile Prepaid',
        phoneNumber: '+19195550299',
        iccid: '89012608823100001111',
      }),
    ).rejects.toThrow(/already connected/i);

    // Equivalent Gmail inboxKey (dot/plus alias) on CH 2 refused
    await expect(
      adminHandlers.connectGmail(db as any, {
        channelNumber: 2,
        email: 'mayalin+alt@googlemail.com',
      }),
    ).rejects.toThrow(/already connected/i);

    // With reassign=true, transfers cleanly from CH 1 to CH 2
    await adminHandlers.connectEsim(db as any, {
      channelNumber: 2,
      carrier: 'T-Mobile Prepaid',
      phoneNumber: '+19195550211',
      iccid: '89012608823100001111',
      reassign: true,
    });
    const ch1 = db.tables.townsfolk.find((t) => t.channelNumber === 1)!;
    const ch2 = db.tables.townsfolk.find((t) => t.channelNumber === 2)!;
    expect(ch1.esimAttached).toBe(false);
    expect(ch2.esimAttached).toBe(true);
  });

  test('supports bulk pool import, auto-pick assignment, overview metrics, filters, verification, and disconnect', async () => {
    const db = seedFixtureDb();
    const now = 1_760_000_000_000;

    const imported = await adminHandlers.importPool(db as any, {
      esims: [
        {
          carrier: 'Mint Mobile',
          phoneNumber: '+17045550301',
          iccid: '89012600000000000301',
          smdpAddress: 'rsp.truphone.com',
          matchingId: 'POOL-301',
        },
        {
          carrier: 'Visible',
          phoneNumber: '+19195550302',
          iccid: '89148000000000000302',
          channelNumber: 109,
        },
      ],
      gmails: [
        {
          email: 'pool.resident.01@gmail.com',
          password: 'PoolPass!01',
          totpSecret: 'JBSWY3DPEHPK3PXP',
        },
      ],
      nowMs: now,
    });
    expect(imported.esimsImported).toBe(2);
    expect(imported.gmailsImported).toBe(1);
    expect(imported.boundCharacters).toBe(1);

    const poolBefore = await adminHandlers.listPool(db as any);
    expect(poolBefore.esims).toHaveLength(1);
    expect(poolBefore.gmails).toHaveLength(1);

    // Auto-assign from pool to CH 2
    const assigned = await adminHandlers.assignFromPool(db as any, {
      channelNumber: 2,
      autoPick: true,
      nowMs: now + 2000,
    });
    expect(assigned.ok).toBe(true);
    expect(assigned.esim?.maskedPhone).toBe('+1 (704) ***-0301');
    expect(assigned.gmail?.email).toBe('pool.resident.01@gmail.com');

    const poolAfter = await adminHandlers.listPool(db as any);
    expect(poolAfter.esims).toHaveLength(0);
    expect(poolAfter.gmails).toHaveLength(0);

    // Verify readiness computes live TOTP and sets totp_and_auth_ready
    const verified = await adminHandlers.verifyGmailConnection(db as any, {
      channelNumber: 2,
      nowMs: now + 3000,
    });
    expect(verified.ok).toBe(true);
    expect(verified.verificationState).toBe('totp_and_auth_ready');
    expect(verified.totp?.code).toMatch(/^\d{6}$/);

    // Overview metrics reflect 3 characters: CH 2 fully connected, CH 109 eSIM only, CH 1 unconnected
    const stats = await adminHandlers.overview(db as any, now + 4000);
    expect(stats.totalCharacters).toBe(3);
    expect(stats.esimConnected).toBe(2);
    expect(stats.gmailConnected).toBe(1);
    expect(stats.fullyConnected).toBe(1);

    const fullyList = await adminHandlers.listCharacters(db as any, {
      filter: 'fully_connected',
    });
    expect(fullyList.total).toBe(1);
    expect(fullyList.items[0].channelNumber).toBe(2);

    const missingGmailList = await adminHandlers.listCharacters(db as any, {
      filter: 'missing_gmail',
    });
    // CH 1 and CH 109 are both missing Gmail
    expect(missingGmailList.total).toBe(2);

    // Disconnect CH 2 eSIM back to pool
    await adminHandlers.disconnectEsim(db as any, {
      channelNumber: 2,
      mode: 'pool',
      nowMs: now + 5000,
    });
    const poolReturned = await adminHandlers.listPool(db as any);
    expect(poolReturned.esims).toHaveLength(1);
    expect(db.tables.townsfolk.find((t) => t.channelNumber === 2)!.esimAttached).toBe(false);
  });

  test('HTTP auth extractor refuses URL query tokens and maps domain errors to HTTP status codes', () => {
    const queryLeakReq = new Request('https://aitown.tv/admin-api/overview?token=secret');
    expect(extractAdminTokenFromRequest(queryLeakReq)).toEqual(
      expect.objectContaining({ ok: false, status: 400 }),
    );

    const missingReq = new Request('https://aitown.tv/admin-api/overview');
    expect(extractAdminTokenFromRequest(missingReq)).toEqual(
      expect.objectContaining({ ok: false, status: 401 }),
    );

    const bearerReq = new Request('https://aitown.tv/admin-api/overview', {
      headers: { Authorization: 'Bearer my-op-token' },
    });
    expect(extractAdminTokenFromRequest(bearerReq)).toEqual({
      ok: true,
      token: 'my-op-token',
    });

    const headerReq = new Request('https://aitown.tv/admin-api/overview', {
      headers: { 'X-Admin-Token': 'alt-token' },
    });
    expect(extractAdminTokenFromRequest(headerReq)).toEqual({
      ok: true,
      token: 'alt-token',
    });

    expect(classifyAdminHttpError(new Error('Admin token rejected')).status).toBe(401);
    expect(classifyAdminHttpError(new Error('No ADMIN_TOKEN set on this deployment')).status).toBe(503);
    expect(classifyAdminHttpError(new Error('Character not found for channel 9999')).status).toBe(404);
    expect(classifyAdminHttpError(new Error('Phone number is already connected to CH 1')).status).toBe(409);
    expect(classifyAdminHttpError(new Error('Invalid ICCID')).status).toBe(400);
  });
});
