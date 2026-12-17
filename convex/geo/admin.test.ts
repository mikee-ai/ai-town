import { adminHandlers, requireAdminToken, updateProfile } from './admin';
import {
  classifyAdminHttpError,
  extractAdminTokenFromRequest,
  registerAdminHttpRoutes,
} from './adminHttp';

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
    characterDevices: [],
    characterComms: [],
    characterReplyPolicies: [],
    adminAuditLog: [],
    operatorAlerts: [],
    characterComputers: [],
    characterComputerJobs: [],
    stalwartOutbox: [],
    stalwartBrakeState: [],
    groundedPresenceDrafts: [],
    emailDeliverabilityReports: [],
    llmTelemetry: [],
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
      deviceId: ['deviceId'],
      status: ['status', 'updatedAt'],
    },
    characterGmails: {
      character: ['hubSlug', 'idx'],
      channel: ['channelNumber'],
      email: ['email'],
      inboxKey: ['inboxKey'],
      status: ['warmupStatus', 'updatedAt'],
    },
    characterDevices: {
      character: ['hubSlug', 'idx'],
      channel: ['channelNumber'],
      deviceId: ['deviceId'],
      modemSlot: ['modemSlot'],
      imei: ['imei'],
      lockStatus: ['lockComplianceStatus', 'updatedAt'],
    },
    characterComms: {
      statusTime: ['status', 'createdAt'],
      mirrorStatus: ['direction', 'mirrorStatus', 'createdAt'],
    },
    characterReplyPolicies: {
      character: ['hubSlug', 'idx'],
      channel: ['channelNumber'],
    },
    adminAuditLog: {
      recent: ['createdAt'],
      character: ['hubSlug', 'idx', 'createdAt'],
      channel: ['channelNumber', 'createdAt'],
    },
    operatorAlerts: {
      statusTime: ['status', 'updatedAt'],
      channelCategory: ['channelNumber', 'category', 'status'],
    },
    characterComputers: {
      channelNumber: ['channelNumber'],
      status: ['status'],
    },
    characterComputerJobs: {
      channelNumber: ['channelNumber'],
      status: ['status'],
      createdAt: ['createdAt'],
      statusCreatedAt: ['status', 'createdAt'],
    },
    stalwartOutbox: {
      status: ['status'],
      channelNumber: ['channelNumber'],
      createdAt: ['createdAt'],
      statusCreatedAt: ['status', 'createdAt'],
      mailId: ['mailId'],
      channelCreatedAt: ['channelNumber', 'createdAt'],
    },
    stalwartBrakeState: {
      key: ['key'],
    },
    groundedPresenceDrafts: {
      character: ['channelNumber', 'createdAt'],
      placeKey: ['placeKey', 'createdAt'],
      decision: ['decision', 'createdAt'],
    },
    emailDeliverabilityReports: {
      reportType: ['reportType'],
      receivedAt: ['receivedAt'],
    },
    llmTelemetry: {
      createdAt: ['createdAt'],
      sourceTime: ['source', 'createdAt'],
      tierTime: ['tier', 'createdAt'],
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
      recoveryEmail: 'recovery.ch1@example.com',
      proxyEndpoint: 'socks5://user1:secretpass@198.51.100.10:1080',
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
    expect((maskedView.gmail as any)?.proxyEndpoint).toBeUndefined();
    expect(maskedView.gmail?.maskedProxyEndpoint).toBe('socks5://***@198.51.100.10:1080');
    expect(maskedView.totp).toBeNull();

    const secretView = await adminHandlers.getCharacterConnection(db as any, {
      channelNumber: 1,
      includeSecrets: true,
      nowMs: 59_000,
    });
    expect(secretView.esim?.phoneNumber).toBe('+17045550244');
    expect(secretView.esim?.lpaUri).toBe('LPA:1$rsp.truphone.com$MATCH-CH0001-XYZ');
    expect(secretView.gmail?.password).toBe('RealPassword!99');
    expect(secretView.gmail?.proxyEndpoint).toBe('socks5://user1:secretpass@198.51.100.10:1080');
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

    // Verify readiness gates live 6-digit TOTP behind includeSecrets while still computing readiness state
    const verifiedMasked = await adminHandlers.verifyGmailConnection(db as any, {
      channelNumber: 2,
      includeSecrets: false,
      nowMs: now + 2900,
    });
    expect(verifiedMasked.totp).toBeNull();
    expect(verifiedMasked.checks.totpCodeGenerated).toBe(true);

    const verified = await adminHandlers.verifyGmailConnection(db as any, {
      channelNumber: 2,
      includeSecrets: true,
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
    expect(stats.computers.provisioned).toBe(0);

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

  test('FG-3: enforces L3 Gmail deviceId binding, resets device state on disconnect/reassign, enriches exportBindings & device filters, and wires HTTP routes', async () => {
    const db = seedFixtureDb();
    const now = 1_760_050_000_000;

    // Provision 1:1 characterDevices on CH 1 (verified_locked), CH 2 (pending_egress), CH 109 (blocked_ip_mismatch)
    await db.insert('characterDevices', {
      hubSlug: 'charlotte-nc',
      idx: 0,
      channelNumber: 1,
      deviceId: 'and-ch0001',
      runtimeKind: 'redroid_arm64',
      powerState: 'booted',
      make: 'Google',
      model: 'Pixel 7a',
      marketingName: 'Google Pixel 7a',
      buildFingerprint: 'google/lynx/lynx:14',
      imei: '357729101234568',
      androidId: '0123456789abcdef',
      wifiMac: '3c:28:6d:01:02:03',
      wifiBssid: '70:3a:cb:01:02:03',
      wifiSsid: 'FourthWard-5G',
      widthPx: 1080,
      heightPx: 2400,
      dpi: 420,
      mccMnc: '311480',
      simOperatorName: 'Verizon',
      modemSlot: 'modem-slot-a',
      adbPort: 16001,
      timezone: 'America/New_York',
      locale: 'en-US',
      egressMode: 'lte_modem_netns',
      ipLockPolicy: 'strict_sticky',
      pinnedExitIp: '174.196.42.88',
      stickyIpCidr: '174.196.42.0/24',
      expectedAsn: 'AS6167',
      geoLock: {
        hubSlug: 'charlotte-nc',
        state: 'NC',
        latMin: 34.9,
        latMax: 35.42,
        lngMin: -81.08,
        lngMax: -80.62,
        homeLat: 35.23,
        homeLng: -80.84,
      },
      lockComplianceStatus: 'verified_locked',
      createdAt: now,
      updatedAt: now,
      updatedBy: 'admin',
    });

    await db.insert('characterDevices', {
      hubSlug: 'charlotte-nc',
      idx: 1,
      channelNumber: 2,
      deviceId: 'and-ch0002',
      runtimeKind: 'redroid_arm64',
      powerState: 'hibernated',
      make: 'Samsung',
      model: 'SM-A546U',
      marketingName: 'Samsung Galaxy A54 5G',
      buildFingerprint: 'samsung/a54x:14',
      imei: '352841901234562',
      androidId: 'abcdef0123456789',
      wifiMac: '24:fc:e5:01:02:03',
      wifiBssid: '70:3a:cb:04:05:07',
      wifiSsid: 'NoDa-5G',
      widthPx: 1080,
      heightPx: 2340,
      dpi: 450,
      mccMnc: '310260',
      simOperatorName: 'T-Mobile',
      modemSlot: 'modem-ch0002',
      adbPort: 16002,
      timezone: 'America/New_York',
      locale: 'en-US',
      egressMode: 'lte_modem_netns',
      ipLockPolicy: 'strict_sticky',
      geoLock: {
        hubSlug: 'charlotte-nc',
        state: 'NC',
        latMin: 34.9,
        latMax: 35.42,
        lngMin: -81.08,
        lngMax: -80.62,
        homeLat: 35.24,
        homeLng: -80.82,
      },
      lockComplianceStatus: 'pending_egress',
      createdAt: now,
      updatedAt: now,
      updatedBy: 'admin',
    });

    await db.insert('characterDevices', {
      hubSlug: 'raleigh-nc',
      idx: 0,
      channelNumber: 109,
      deviceId: 'and-ch0109',
      runtimeKind: 'redroid_arm64',
      powerState: 'hibernated',
      make: 'Google',
      model: 'Pixel 6a',
      marketingName: 'Google Pixel 6a',
      buildFingerprint: 'google/bluejay:14',
      imei: '351908721234560',
      androidId: 'fedcba9876543210',
      wifiMac: '94:eb:2c:01:02:03',
      wifiBssid: '70:3a:cb:08:09:0b',
      wifiSsid: 'Oakwood-5G',
      widthPx: 1080,
      heightPx: 2400,
      dpi: 420,
      mccMnc: '310260',
      simOperatorName: 'T-Mobile',
      modemSlot: 'modem-ch0109',
      adbPort: 16109,
      timezone: 'America/New_York',
      locale: 'en-US',
      egressMode: 'lte_modem_netns',
      ipLockPolicy: 'strict_sticky',
      geoLock: {
        hubSlug: 'raleigh-nc',
        state: 'NC',
        latMin: 35.62,
        latMax: 35.98,
        lngMin: -78.85,
        lngMax: -78.45,
        homeLat: 35.78,
        homeLng: -78.63,
      },
      lockComplianceStatus: 'blocked_ip_mismatch',
      lastLockReason: 'Exit IP outside pinned CIDR',
      createdAt: now,
      updatedAt: now,
      updatedBy: 'admin',
    });

    // 1. connectGmail defaults blank/omitted deviceId to existingDevice.deviceId, and rejects mismatched deviceId (One-Device Law L3)
    await expect(
      adminHandlers.connectGmail(db as any, {
        channelNumber: 1,
        email: 'maya.lin@gmail.com',
        deviceId: 'and-ch9999',
        nowMs: now + 1000,
      }),
    ).rejects.toThrow(/One-Device Law \(L3\)/i);

    const connectedGmail = await adminHandlers.connectGmail(db as any, {
      channelNumber: 1,
      email: 'maya.lin@gmail.com',
      appPassword: 'abcd efgh ijkl mnop',
      proxyEndpoint: 'socks5://127.0.0.1:1081',
      deviceId: '',
      nowMs: now + 2000,
    });
    expect(connectedGmail.gmail.deviceId).toBe('and-ch0001');
    expect(db.tables.characterDevices[0].proxyEndpoint).toBe('socks5://127.0.0.1:1081');
    expect(db.tables.characterDevices[0].egressMode).toBe('socks5_tun2socks');

    // 2. disconnectGmail clears matching proxyEndpoint and reverts egressMode to lte_modem_netns
    await adminHandlers.disconnectGmail(db as any, {
      channelNumber: 1,
      mode: 'pool',
      nowMs: now + 3000,
    });
    expect(db.tables.characterDevices[0].proxyEndpoint).toBeUndefined();
    expect(db.tables.characterDevices[0].egressMode).toBe('lte_modem_netns');

    // 3. connectEsim + disconnectEsim resets characterDevices carrier/ASN/modemSlot to defaults + modem-ch0001
    await adminHandlers.connectEsim(db as any, {
      channelNumber: 1,
      carrier: 'US Mobile (Warp)',
      phoneNumber: '+17045550244',
      deviceId: 'usb-slot-7',
      nowMs: now + 4000,
    });
    expect(db.tables.characterDevices[0].mccMnc).toBe('311480');
    expect(db.tables.characterDevices[0].modemSlot).toBe('usb-slot-7');

    await adminHandlers.disconnectEsim(db as any, {
      channelNumber: 1,
      mode: 'pool',
      nowMs: now + 5000,
    });
    expect(db.tables.characterDevices[0].mccMnc).toBe('310260');
    expect(db.tables.characterDevices[0].simOperatorName).toBe('T-Mobile');
    expect(db.tables.characterDevices[0].expectedAsn).toBe('AS21928');
    expect(db.tables.characterDevices[0].modemSlot).toBe('modem-ch0001');

    // 4. overview blockedDevicesCount + listCharacters ip_locked / ip_unlocked / blocked / attention + device summary
    const ov = await adminHandlers.overview(db as any, now + 6000);
    expect((ov as any).blockedDevicesCount).toBe(1);
    expect(ov.ipGeoLockedCount).toBe(1);

    const lockedList = await adminHandlers.listCharacters(db as any, { filter: 'ip_locked' });
    expect(lockedList.total).toBe(1);
    expect(lockedList.items[0].channelNumber).toBe(1);
    expect((lockedList.items[0] as any).device).toEqual({
      deviceId: 'and-ch0001',
      lockComplianceStatus: 'verified_locked',
      powerState: 'booted',
      maskedPinnedExitIp: '174.196.*.*',
    });

    const unlockedList = await adminHandlers.listCharacters(db as any, { filter: 'ip_unlocked' });
    expect(unlockedList.total).toBe(1);
    expect(unlockedList.items[0].channelNumber).toBe(2);

    const blockedList = await adminHandlers.listCharacters(db as any, { filter: 'blocked' });
    expect(blockedList.total).toBe(1);
    expect(blockedList.items[0].channelNumber).toBe(109);
    expect(blockedList.items[0].attention).toBe(true);

    const attnList = await adminHandlers.listCharacters(db as any, { filter: 'attention' });
    expect(attnList.items.some((i) => i.channelNumber === 109)).toBe(true);

    // 5. exportBindings includes configured characterDevices (even when no eSIM/Gmail bound), GPS/calendar/handset fields, and masked/unmasked replyAllowlist
    await db.patch(db.tables.townsfolk[0]._id, {
      locationHistoryAttached: true,
      lastGpsLat: 35.2301,
      lastGpsLng: -80.8402,
      lastGpsPlace: 'Tryon Studio',
      googleCalendarId: 'https://aitown.tv/calendar/ch0001.ics',
      androidDeviceAttached: true,
      handsetModel: 'Google Pixel 7a',
    });
    await db.insert('characterReplyPolicies', {
      hubSlug: 'charlotte-nc',
      idx: 0,
      channelNumber: 1,
      allowlist: ['+17043429911', 'friend@gmail.com'],
      updatedAt: now + 7000,
      updatedBy: 'admin',
    });

    const exportedMasked = await adminHandlers.exportBindings(db as any, {
      onlyConnected: true,
      includeSecrets: false,
      nowMs: now + 8000,
    });
    const ch1Export: any = exportedMasked.bindings.find((b) => b.channelNumber === 1);
    expect(ch1Export).toBeDefined();
    expect(ch1Export.locationHistoryAttached).toBe(true);
    expect(ch1Export.lastGpsLat).toBe(35.2301);
    expect(ch1Export.lastGpsPlace).toBe('Tryon Studio');
    expect(ch1Export.googleCalendarId).toBe('https://aitown.tv/calendar/ch0001.ics');
    expect(ch1Export.androidDeviceAttached).toBe(true);
    expect(ch1Export.handsetModel).toBe('Google Pixel 7a');
    expect(ch1Export.device?.deviceId).toBe('and-ch0001');
    expect(ch1Export.device?.imei).toBeUndefined();
    expect(ch1Export.replyAllowlist).toEqual(['+1 (704) ***-9911', 'fr***d@gmail.com']);

    const auditCountBeforeExport = db.tables.adminAuditLog.length;
    const exportedSecrets = await adminHandlers.exportBindings(db as any, {
      onlyConnected: true,
      includeSecrets: true,
      nowMs: now + 8000,
    });
    const ch1Secret: any = exportedSecrets.bindings.find((b) => b.channelNumber === 1);
    expect(ch1Secret.device?.imei).toBe('357729101234568');
    expect(ch1Secret.replyAllowlist).toEqual(['+17043429911', 'friend@gmail.com']);
    expect(db.tables.adminAuditLog.length).toBe(auditCountBeforeExport + 1);
    expect(db.tables.adminAuditLog.at(-1)?.action).toBe('export_bindings_secrets');

    // 6. adminHttp route table registers GET reply-allowlist, POST sms-recover, deviceId inbound, and offlineOnly vs live gmail/verify
    const registered: Array<{ path: string; method: string; handler: any }> = [];
    registerAdminHttpRoutes({
      route: (spec: any) => registered.push(spec),
    } as any);
    expect(
      registered.some((r) => r.path === '/admin-api/comms/reply-allowlist' && r.method === 'GET'),
    ).toBe(true);
    expect(
      registered.some((r) => r.path === '/admin-api/comms/sms-recover' && r.method === 'POST'),
    ).toBe(true);

    const calls: Array<{ kind: string; args: any }> = [];
    const fakeHttpCtx = {
      runQuery: async (_fn: any, qArgs: any) => {
        calls.push({ kind: 'query', args: qArgs });
        return { ok: true };
      },
      runMutation: async (_fn: any, mArgs: any) => {
        calls.push({ kind: 'mutation', args: mArgs });
        return { ok: true, mode: 'offline' };
      },
      runAction: async (_fn: any, aArgs: any) => {
        calls.push({ kind: 'action', args: aArgs });
        return { ok: true, mode: 'live' };
      },
    };

    const verifyRoute = registered.find(
      (r) => r.path === '/admin-api/characters/gmail/verify' && r.method === 'POST',
    )!;
    const liveResp = await verifyRoute.handler._handler(
      fakeHttpCtx,
      new Request('https://aitown.tv/admin-api/characters/gmail/verify?ch=1', {
        method: 'POST',
        headers: { Authorization: 'Bearer op-tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );
    expect(liveResp.status).toBe(200);
    expect(calls.at(-1)?.kind).toBe('action');

    const offlineResp = await verifyRoute.handler._handler(
      fakeHttpCtx,
      new Request('https://aitown.tv/admin-api/characters/gmail/verify?ch=1', {
        method: 'POST',
        headers: { Authorization: 'Bearer op-tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({ offlineOnly: true }),
      }),
    );
    expect(offlineResp.status).toBe(200);
    expect(calls.at(-1)?.kind).toBe('mutation');

    const exportRoute = registered.find((r) => r.path === '/admin-api/export' && r.method === 'GET')!;
    await exportRoute.handler._handler(
      fakeHttpCtx,
      new Request('https://aitown.tv/admin-api/export?secrets=1', {
        method: 'GET',
        headers: { Authorization: 'Bearer op-tok' },
      }),
    );
    expect(calls.at(-1)?.kind).toBe('mutation');

    const bundleRoute = registered.find(
      (r) => r.path === '/admin-api/devices/bundle' && r.method === 'GET',
    )!;
    await bundleRoute.handler._handler(
      fakeHttpCtx,
      new Request('https://aitown.tv/admin-api/devices/bundle?ch=1', {
        method: 'GET',
        headers: { Authorization: 'Bearer op-tok' },
      }),
    );
    expect(calls.at(-1)?.kind).toBe('mutation');

    const recoverRoute = registered.find(
      (r) => r.path === '/admin-api/comms/sms-recover' && r.method === 'POST',
    )!;
    await recoverRoute.handler._handler(
      fakeHttpCtx,
      new Request('https://aitown.tv/admin-api/comms/sms-recover', {
        method: 'POST',
        headers: { Authorization: 'Bearer op-tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({ staleAfterMs: 120000, maxAttempts: 5 }),
      }),
    );
    expect(calls.at(-1)?.args).toMatchObject({ staleAfterMs: 120000, maxAttempts: 5 });
  });

  test('M1 F3: unified overview preserves Wave 2 keys and aggregates alerts, computers, stalwart, groundedPresence, deliverability, and llmTelemetry + telemetry HTTP routes', async () => {
    const db = seedFixtureDb();
    const now = 1_760_100_000_000;

    await db.insert('operatorAlerts', {
      channelNumber: 1,
      category: 'gmail_challenge',
      severity: 'high',
      status: 'open',
      message: 'Challenge on CH 0001',
      occurrences: 1,
      createdAt: now - 5_000,
      updatedAt: now - 5_000,
    });
    await db.insert('operatorAlerts', {
      channelNumber: 2,
      category: 'sim_refill',
      severity: 'medium',
      status: 'open',
      message: 'Refill due soon',
      occurrences: 1,
      createdAt: now - 4_000,
      updatedAt: now - 4_000,
    });
    await db.insert('operatorAlerts', {
      channelNumber: 109,
      category: 'sim_refill',
      severity: 'high',
      status: 'resolved',
      message: 'Already resolved',
      occurrences: 1,
      createdAt: now - 10_000,
      updatedAt: now - 10_000,
    });

    await db.insert('characterComputers', {
      channelNumber: 1,
      status: 'running',
    });
    await db.insert('characterComputers', {
      channelNumber: 2,
      status: 'idle',
    });
    await db.insert('characterComputers', {
      channelNumber: 109,
      status: 'quarantined',
    });

    await db.insert('characterComputerJobs', {
      jobId: 'j-queued',
      channelNumber: 2,
      status: 'queued',
      createdAt: now - 2_000,
    });
    await db.insert('characterComputerJobs', {
      jobId: 'j-running',
      channelNumber: 1,
      status: 'running',
      createdAt: now - 1_500,
    });
    await db.insert('characterComputerJobs', {
      jobId: 'j-done',
      channelNumber: 1,
      status: 'completed',
      createdAt: now - 50_000,
    });

    await db.insert('stalwartOutbox', {
      mailId: 'm-1',
      channelNumber: 1,
      status: 'queued',
      createdAt: now - 3_000,
      updatedAt: now - 3_000,
    });
    await db.insert('stalwartOutbox', {
      mailId: 'm-2',
      channelNumber: 2,
      status: 'sent',
      createdAt: now - 2_000,
      updatedAt: now - 2_000,
    });

    await db.insert('groundedPresenceDrafts', {
      channelNumber: 1,
      decision: 'approve_draft',
      passed: true,
      createdAt: now - 2_000,
    });
    await db.insert('groundedPresenceDrafts', {
      channelNumber: 2,
      decision: 'delay',
      passed: false,
      createdAt: now - 1_000,
    });

    await db.insert('emailDeliverabilityReports', {
      reportId: 'dmarc-1',
      reportType: 'dmarc_aggregate',
      orgName: 'Fastmail',
      domain: 'aitown.tv',
      totalMessages: 100,
      spfPassCount: 100,
      dkimPassCount: 100,
      dmarcAlignedCount: 100,
      tlsSuccessCount: 0,
      tlsFailureCount: 0,
      receivedAt: now - 1_000,
      createdAt: now - 1_000,
      updatedAt: now - 1_000,
    });
    await db.insert('emailDeliverabilityReports', {
      reportId: 'tls-1',
      reportType: 'tls_rpt',
      orgName: 'Google',
      domain: 'aitown.tv',
      totalMessages: 0,
      spfPassCount: 0,
      dkimPassCount: 0,
      dmarcAlignedCount: 0,
      tlsSuccessCount: 50,
      tlsFailureCount: 0,
      receivedAt: now - 1_000,
      createdAt: now - 1_000,
      updatedAt: now - 1_000,
    });

    await db.insert('llmTelemetry', {
      source: 'convex',
      tier: 'fast',
      model: 'RadixArk/Qwen3.8-Flash-Next-NVFP4',
      latencyMs: 110,
      fallbackUsed: false,
      ok: true,
      createdAt: now - 2_000,
    });
    await db.insert('llmTelemetry', {
      source: 'computer_worker',
      tier: 'bridge',
      model: 'RadixArk/Qwen3.8-Flash-Next-NVFP4',
      latencyMs: 390,
      fallbackUsed: true,
      ok: true,
      createdAt: now - 1_000,
    });

    const ov = await adminHandlers.overview(db as any, now);
    // Preserve Wave 2 keys
    expect(ov.totalCharacters).toBe(3);
    expect(ov.byHub).toHaveLength(2);
    expect(ov.esimConnected).toBe(0);
    // New M1 sub-objects
    expect(ov.alerts.openCount).toBe(2);
    expect(ov.alerts.highCount).toBe(1);
    expect(ov.alerts.mediumCount).toBe(1);
    expect(ov.alerts.criticalCount).toBe(1);
    expect(ov.computers.totalComputers).toBe(3);
    expect(ov.computers.activeRunning).toBe(1);
    expect(ov.computers.queued).toBe(1);
    expect(ov.computers.completed).toBe(1);
    expect(ov.computers.quarantined).toBe(1);
    expect(ov.computers.maxConcurrent).toBe(15);
    expect(ov.stalwart.tripped).toBe(false);
    expect(ov.stalwart.queued).toBe(1);
    expect(ov.stalwart.sent).toBe(1);
    expect(ov.groundedPresence.totalDrafts).toBe(2);
    expect(ov.groundedPresence.pending).toBe(2);
    expect(ov.groundedPresence.approved).toBe(0);
    expect(ov.groundedPresence.rejected).toBe(0);
    expect(ov.groundedPresence.approveDraft).toBe(1);
    expect(ov.groundedPresence.delay).toBe(1);
    expect(ov.groundedPresence.pendingOperatorReview).toBe(1);
    expect(ov.deliverability.healthGrade).toBe('healthy');
    expect(ov.deliverability.dmarcPassRate).toBe(1);
    expect(ov.llmTelemetry.totalCalls).toBe(2);
    expect(ov.llmTelemetry.p50LatencyMs).toBe(110);
    expect(ov.llmTelemetry.p95LatencyMs).toBe(390);
    expect(ov.llmTelemetry.fallbackCount).toBe(1);

    // HTTP routes /admin-api/llm/telemetry POST + GET
    const prevAdminToken = process.env.ADMIN_TOKEN;
    process.env.ADMIN_TOKEN = 'op-tok';
    try {
      const registered: Array<{ path: string; method: string; handler: any }> = [];
      registerAdminHttpRoutes({ route: (spec: any) => registered.push(spec) } as any);

      const postRoute = registered.find(
        (r) => r.path === '/admin-api/llm/telemetry' && r.method === 'POST',
      )!;
      const getRoute = registered.find(
        (r) => r.path === '/admin-api/llm/telemetry' && r.method === 'GET',
      )!;
      expect(postRoute).toBeDefined();
      expect(getRoute).toBeDefined();

      const calls: any[] = [];
      const fakeHttpCtx: any = {
        runMutation: async (_ref: any, args: any) => {
          calls.push({ kind: 'mutation', args });
          return { ok: true, id: 'llmTelemetry:1' };
        },
        runQuery: async (_ref: any, args: any) => {
          calls.push({ kind: 'query', args });
          return { ok: true, totalCalls: 1 };
        },
      };

      const unauthResp = await postRoute.handler._handler(
        fakeHttpCtx,
        new Request('https://aitown.tv/admin-api/llm/telemetry', {
          method: 'POST',
          body: JSON.stringify({}),
        }),
      );
      expect(unauthResp.status).toBe(401);

      const queryLeakResp = await getRoute.handler._handler(
        fakeHttpCtx,
        new Request('https://aitown.tv/admin-api/llm/telemetry?token=leak'),
      );
      expect(queryLeakResp.status).toBe(400);

      const postOk = await postRoute.handler._handler(
        fakeHttpCtx,
        new Request('https://aitown.tv/admin-api/llm/telemetry?ch=110', {
          method: 'POST',
          headers: { Authorization: 'Bearer op-tok', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source: 'computer_worker',
            tier: 'bridge',
            model: 'RadixArk/Qwen3.8-Flash-Next-NVFP4',
            latencyMs: 245,
            fallbackUsed: false,
            ok: true,
          }),
        }),
      );
      expect(postOk.status).toBe(200);
      expect(calls.at(-1)).toMatchObject({
        kind: 'mutation',
        args: {
          source: 'computer_worker',
          tier: 'bridge',
          latencyMs: 245,
          channelNumber: 110,
        },
      });

      const getOk = await getRoute.handler._handler(
        fakeHttpCtx,
        new Request('https://aitown.tv/admin-api/llm/telemetry?hours=12&source=convex', {
          method: 'GET',
          headers: { 'X-Admin-Token': 'op-tok' },
        }),
      );
      expect(getOk.status).toBe(200);
      expect(calls.at(-1)).toMatchObject({
        kind: 'query',
        args: {
          windowMs: 12 * 3_600_000,
          source: 'convex',
        },
      });
    } finally {
      if (prevAdminToken === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = prevAdminToken;
    }
  });

  test('updateProfile preserves characterfile.secrets and ## Secrets / ### Secrets in protocolMarkdown when omitted', async () => {
    const prevAdminToken = process.env.ADMIN_TOKEN;
    process.env.ADMIN_TOKEN = 'op-tok';
    try {
      const db = seedFixtureDb();
      await db.insert('townsfolk', {
        hubSlug: 'ballantyne',
        hubName: 'Ballantyne',
        idx: 9,
        channelNumber: 118,
        name: 'Elena Voss',
        age: 31,
        role: 'Baker',
        workplace: 'Tryon Bakery',
        bio: 'Bakes bread.',
        traits: ['warm'],
        color: '#d8ff3e',
        avatar: 'EV',
        day: [],
        homeName: 'Ballantyne',
        homeLat: 35.05,
        homeLng: -80.85,
        createdAt: 1_760_000_000_000,
        persona: {
          characterfile: {
            bio: ['Bakes bread'],
            lore: ['Local since 2019'],
            knowledge: ['Sourdough'],
            style: { all: ['Warm'], chat: ['Brief'] },
            secrets: ['EXISTING_SECRET_LINE'],
          },
          protocolMarkdown: [
            '# Persona protocol · Elena Voss',
            '## Bio',
            '- Bakes bread',
            '## Secrets',
            '- EXISTING_SECRET_LINE',
            '## Rules',
            '- Stay in character.',
          ].join('\n'),
          bigFive: { openness: 70, conscientiousness: 80, extraversion: 60, agreeableness: 75, neuroticism: 20 },
          aspects: [],
          revisions: [],
          generatedAt: 1_760_000_000_000,
          generatedBy: 'llm',
        },
      });

      const basePersona = {
        characterfile: {
          bio: ['Bakes artisan sourdough'],
          lore: ['Local since 2019'],
          knowledge: ['Sourdough'],
          style: { all: ['Warm'], chat: ['Brief'] },
          secrets: [] as string[],
        },
        protocolMarkdown: [
          '# Persona protocol · Elena Voss',
          '## Bio',
          '- Bakes artisan sourdough',
          '## Rules',
          '- Stay in character.',
        ].join('\n'),
        bigFive: { openness: 70, conscientiousness: 80, extraversion: 60, agreeableness: 75, neuroticism: 20 },
        aspects: [],
        revisions: [],
        generatedAt: 1_760_000_001_000,
        generatedBy: 'admin',
      };

      await (updateProfile as any)._handler(
        { db },
        {
          token: 'op-tok',
          hubSlug: 'ballantyne',
          idx: 9,
          patch: { persona: basePersona },
        },
      );

      const updated = db.tables.townsfolk.find((r) => r.hubSlug === 'ballantyne' && r.idx === 9)!;
      expect(updated.persona.characterfile.secrets).toEqual(['EXISTING_SECRET_LINE']);
      expect(updated.persona.protocolMarkdown).toContain('## Bio');
      expect(updated.persona.protocolMarkdown).toContain('- Bakes artisan sourdough');
      expect(updated.persona.protocolMarkdown).toContain('## Secrets');
      expect(updated.persona.protocolMarkdown).toContain('- EXISTING_SECRET_LINE');

      // Also preserves ### Secrets and does not duplicate when incoming already includes Secrets
      await db.patch(updated._id, {
        persona: {
          ...updated.persona,
          protocolMarkdown: '## Bio\n- Old\n### Secrets\n- H3_SECRET\n## Rules\n- Ok',
        },
      });
      await (updateProfile as any)._handler(
        { db },
        {
          token: 'op-tok',
          hubSlug: 'ballantyne',
          idx: 9,
          patch: {
            persona: {
              ...basePersona,
              protocolMarkdown: '## Bio\n- Updated again\n## Rules\n- Ok',
            },
          },
        },
      );
      const updatedH3 = db.tables.townsfolk.find((r) => r.hubSlug === 'ballantyne' && r.idx === 9)!;
      expect(updatedH3.persona.protocolMarkdown).toContain('### Secrets');
      expect(updatedH3.persona.protocolMarkdown).toContain('- H3_SECRET');
    } finally {
      if (prevAdminToken === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = prevAdminToken;
    }
  });

  test('overview aggregates pending/approved/rejected groundedPresence and getCharacterConnection computes live GPS from hub schedule', async () => {
    const db = new FakeDb();
    await db.insert('hubs', {
      slug: 'charlotte-nc',
      order: 1,
      name: 'Charlotte',
      city: 'Charlotte',
      state: 'NC',
      lat: 35.227,
      lng: -80.843,
      places: [
        {
          id: 'cafe-1',
          name: 'Queen City Espresso',
          kind: 'cafe',
          address: '214 N Tryon St, Charlotte, NC',
          lat: 35.2284,
          lng: -80.8419,
        },
      ],
      legs: [],
    });
    await db.insert('townsfolk', {
      hubSlug: 'charlotte-nc',
      hubName: 'Charlotte',
      idx: 0,
      channelNumber: 1,
      name: 'Maya Lin',
      age: 29,
      role: 'Architect',
      workplace: 'Tryon Studio',
      bio: 'Designs adaptive reuse lofts.',
      traits: ['curious'],
      color: '#d8ff3e',
      avatar: 'f01',
      day: [
        {
          placeId: 'cafe-1',
          placeName: 'Queen City Espresso',
          kind: 'cafe',
          arrive: 8 * 60,
          depart: 11 * 60,
          leg: -1,
          activity: 'morning cortado',
        },
      ],
      homeName: 'Fourth Ward',
      homeLat: 35.23,
      homeLng: -80.84,
      lastGpsLat: 35.23,
      lastGpsLng: -80.84,
      lastGpsPlace: 'Fourth Ward',
      createdAt: 1_700_000_000_000,
    });

    const nowMs = Date.UTC(2026, 10, 25, 14, 30, 0); // 9:30 AM EST -> at Queen City Espresso
    await db.insert('groundedPresenceDrafts', {
      channelNumber: 1,
      decision: 'approve_draft',
      passed: true,
      operatorStatus: 'approved',
      createdAt: nowMs - 3_000,
    });
    await db.insert('groundedPresenceDrafts', {
      channelNumber: 1,
      decision: 'approve_draft',
      passed: true,
      operatorStatus: 'rejected',
      createdAt: nowMs - 2_000,
    });
    await db.insert('groundedPresenceDrafts', {
      channelNumber: 1,
      decision: 'approve_draft',
      passed: true,
      createdAt: nowMs - 1_000,
    });

    const ov = await adminHandlers.overview(db as any, nowMs);
    expect(ov.groundedPresence.totalDrafts).toBe(3);
    expect(ov.groundedPresence.approved).toBe(1);
    expect(ov.groundedPresence.rejected).toBe(1);
    expect(ov.groundedPresence.pending).toBe(1);
    expect(ov.groundedPresence.pendingOperatorReview).toBe(1);

    const conn = await adminHandlers.getCharacterConnection(db as any, {
      channelNumber: 1,
      nowMs,
    });
    expect(conn.character.lastGpsPlace).toBe('Queen City Espresso');
    expect(conn.character.lastGpsLat).toBeCloseTo(35.2284, 3);
  });

  test('F8: overview uses incremental stalwartBrakeState counters and reports mirrorPendingCount; adminHttp F8 routes enforce status codes & args', async () => {
    const db = seedFixtureDb();
    const now = 1_764_320_000_000;

    await db.insert('stalwartBrakeState', {
      key: 'stalwart_outbox_brake',
      brakeResetAt: 0,
      updatedAt: now,
      updatedBy: 'system-bootstrap',
      queuedCount: 2,
      claimedCount: 1,
      sentCount: 15,
      bouncedCount: 1,
      complainedCount: 0,
      failedCount: 0,
      cancelledCount: 0,
      windowSentCount: 15,
      windowBouncedCount: 1,
      windowHardBounceCount: 0,
      windowComplainedCount: 0,
      countersVersion: 1,
    });

    await db.insert('characterComms', {
      hubSlug: 'charlotte-nc',
      idx: 0,
      channelNumber: 1,
      characterName: 'Maya Lin',
      direction: 'inbound',
      channel: 'gmail',
      peerAddress: 'ch0002@aitown.tv',
      fromAddress: 'ch0002@aitown.tv',
      toAddress: 'ch0001@aitown.tv',
      body: 'Pending mirror item',
      status: 'received',
      mirrorStatus: 'pending',
      createdAt: now - 1000,
      updatedAt: now - 1000,
    });

    const queriedTables: string[] = [];
    const origQuery = db.query.bind(db);
    db.query = (table: string) => {
      queriedTables.push(table);
      return origQuery(table);
    };

    const ov = await adminHandlers.overview(db as any, now);
    expect(ov.stalwart.queued).toBe(2);
    expect(ov.stalwart.claimed).toBe(1);
    expect(ov.stalwart.sent).toBe(15);
    expect(ov.stalwart.bounced).toBe(1);
    expect(ov.stalwart.mirrorPendingCount).toBe(1);
    // Zero stalwartOutbox table queries when stalwartBrakeState countersVersion === 1
    expect(queriedTables).not.toContain('stalwartOutbox');

    // HTTP routes for F8
    const prevAdminToken = process.env.ADMIN_TOKEN;
    process.env.ADMIN_TOKEN = 'f8-http-tok';
    try {
      const registered: Array<{ path: string; method: string; handler: any }> = [];
      registerAdminHttpRoutes({ route: (spec: any) => registered.push(spec) } as any);
      const findRoute = (path: string, method: string) => {
        const hit = registered.find((r) => r.path === path && r.method === method);
        expect(hit).toBeDefined();
        return hit!;
      };

      const mirrorPendingRoute = findRoute('/admin-api/comms/stalwart/mirror/pending', 'GET');
      const mirrorAckRoute = findRoute('/admin-api/comms/stalwart/mirror/ack', 'POST');
      const outboxListRoute = findRoute('/admin-api/comms/stalwart/outbox', 'GET');
      const enqueueRoute = findRoute('/admin-api/comms/stalwart/enqueue', 'POST');
      const ackRoute = findRoute('/admin-api/comms/stalwart/ack', 'POST');
      const ingestDelivRoute = findRoute('/admin-api/email/deliverability/ingest', 'POST');
      const historyRoute = findRoute('/admin-api/comms/history', 'GET');

      const calls: any[] = [];
      const fakeCtx: any = {
        runQuery: async (_ref: any, args: any) => {
          calls.push({ kind: 'query', args });
          return { ok: true, items: [], count: 0 };
        },
        runMutation: async (_ref: any, args: any) => {
          calls.push({ kind: 'mutation', args });
          if (args.commId === 'comm-does-not-exist-999') {
            throw new Error('Comm not found: comm-does-not-exist-999');
          }
          if (args.toAddress === 'bad-multi,other@aitown.tv') {
            return { ok: false, error: 'exactly one recipient address is allowed' };
          }
          if (args.replyToCommId === 'missing-parent') {
            return { ok: false, error: 'Parent comm not found: missing-parent' };
          }
          if (args.mailId === 'missing-mail') {
            return { ok: false, error: 'Stalwart mail not found: missing-mail' };
          }
          if (args.reportType === 'invalid_type') {
            return { ok: false, error: 'reportType must be one of dmarc_aggregate, tls_rpt' };
          }
          return { ok: true };
        },
      };

      const headers = {
        Authorization: 'Bearer f8-http-tok',
        'Content-Type': 'application/json',
      };

      // mirror/pending & outbox & history without ?ch=
      const mpResp = await mirrorPendingRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/mirror/pending?ch=1&limit=15', {
          headers: { Authorization: 'Bearer f8-http-tok' },
        }),
      );
      expect(mpResp.status).toBe(200);
      expect(calls.at(-1)?.args).toMatchObject({ channelNumber: 1, limit: 15 });

      const obResp = await outboxListRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/outbox?status=queued&limit=20', {
          headers: { Authorization: 'Bearer f8-http-tok' },
        }),
      );
      expect(obResp.status).toBe(200);
      expect(calls.at(-1)?.args).toMatchObject({ status: 'queued', limit: 20 });

      const histResp = await historyRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/history?limit=25', {
          headers: { Authorization: 'Bearer f8-http-tok' },
        }),
      );
      expect(histResp.status).toBe(200);
      expect(calls.at(-1)?.args.channelNumber).toBeUndefined();
      expect(calls.at(-1)?.args.limit).toBe(25);

      // mirror/ack returns 400 on missing commId, 404 on unknown commId, 200 on valid
      const ackMissing = await mirrorAckRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/mirror/ack', {
          method: 'POST',
          headers,
          body: JSON.stringify({}),
        }),
      );
      expect(ackMissing.status).toBe(400);

      const ack404 = await mirrorAckRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/mirror/ack', {
          method: 'POST',
          headers,
          body: JSON.stringify({ commId: 'comm-does-not-exist-999', imapUid: 1 }),
        }),
      );
      expect(ack404.status).toBe(404);

      const ack200 = await mirrorAckRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/mirror/ack', {
          method: 'POST',
          headers,
          body: JSON.stringify({ commId: 'characterComms:1', imapUid: 42, mailbox: 'INBOX' }),
        }),
      );
      expect(ack200.status).toBe(200);

      // /stalwart/enqueue maps ok:false to 400/404 and forwards threading with omitted toAddress
      const enq400 = await enqueueRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/enqueue', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            channelNumber: 1,
            toAddress: 'bad-multi,other@aitown.tv',
            subject: 'Hi',
            body: 'Body',
          }),
        }),
      );
      expect(enq400.status).toBe(400);

      const enq404 = await enqueueRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/enqueue', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            channelNumber: 1,
            body: 'Body',
            replyToCommId: 'missing-parent',
          }),
        }),
      );
      expect(enq404.status).toBe(404);

      const enq200 = await enqueueRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/enqueue', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            channelNumber: 1,
            body: 'Reply body',
            replyToCommId: 'characterComms:1',
            inReplyTo: '<msg1@aitown.tv>',
            references: '<msg1@aitown.tv>',
          }),
        }),
      );
      expect(enq200.status).toBe(200);
      expect(calls.at(-1)?.args).toMatchObject({
        channelNumber: 1,
        toAddress: undefined,
        replyToCommId: 'characterComms:1',
        inReplyTo: '<msg1@aitown.tv>',
        references: '<msg1@aitown.tv>',
      });

      // /stalwart/ack & /deliverability/ingest return 404/400 on ok:false
      const stalwartAck404 = await ackRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/comms/stalwart/ack', {
          method: 'POST',
          headers,
          body: JSON.stringify({ mailId: 'missing-mail', status: 'sent' }),
        }),
      );
      expect(stalwartAck404.status).toBe(404);

      const deliv400 = await ingestDelivRoute.handler._handler(
        fakeCtx,
        new Request('https://aitown.tv/admin-api/email/deliverability/ingest', {
          method: 'POST',
          headers,
          body: JSON.stringify({ reportType: 'invalid_type' }),
        }),
      );
      expect(deliv400.status).toBe(400);
    } finally {
      if (prevAdminToken === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = prevAdminToken;
    }
  });
});
