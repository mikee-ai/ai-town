import { checkFleetNetworkCollision } from './fleetCollisionLogic';
import { operatorAlertsHandlers } from './operatorAlerts';
import {
  decryptVaultSecret,
  encryptVaultSecret,
  isEncryptedVaultSecret,
} from './vaultCrypto';
import { evaluateGmailWarmupStage, isQuarantineTriggerError } from './warmupLogic';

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
    };
    fn(builder);
    this.rows = this.rows.filter((r) => predicates.every((p) => p(r)));
    return this;
  }

  order(dir: 'asc' | 'desc') {
    this.rows.sort((a, b) => {
      const av = a.updatedAt ?? a.createdAt ?? 0;
      const bv = b.updatedAt ?? b.createdAt ?? 0;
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
}

class FakeDb {
  tables: Record<string, any[]> = {
    characterEsims: [],
    characterGmails: [],
    operatorAlerts: [],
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
        Object.assign(hit, fields);
        return;
      }
    }
    throw new Error(`Document not found: ${id}`);
  }
}

describe('Hardening Suite: Vault AES-256-GCM, Fleet Collision Firewall, 21-Day Warmup, Auto-Quarantine, SIM Keep-Alive', () => {
  test('AES-256-GCM vaultCrypto encrypts/decrypts round-trip, is idempotent, and preserves legacy plaintext', async () => {
    const masterKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const raw = 'abcd efgh ijkl mnop';
    const enc = await encryptVaultSecret(raw, masterKey);
    expect(enc).toBeDefined();
    expect(isEncryptedVaultSecret(enc)).toBe(true);
    expect(enc).not.toContain('abcd');

    // Idempotent re-encryption
    expect(await encryptVaultSecret(enc, masterKey)).toBe(enc);

    // Decrypts back to exact plaintext
    expect(await decryptVaultSecret(enc, masterKey)).toBe(raw);

    // Legacy plaintext passes through cleanly
    expect(await decryptVaultSecret('legacy-plain-secret', masterKey)).toBe('legacy-plain-secret');

    // Missing master key refuses to decrypt enc:v1:
    await expect(decryptVaultSecret(enc, '')).rejects.toThrow(/VAULT_MASTER_KEY/i);

    // Missing master key fails closed on encryptVaultSecret (never returns plaintext)
    await expect(encryptVaultSecret(raw, '')).rejects.toThrow(/VAULT_MASTER_KEY/i);
    const prevKey = process.env.VAULT_MASTER_KEY;
    delete process.env.VAULT_MASTER_KEY;
    try {
      await expect(encryptVaultSecret(raw)).rejects.toThrow(/VAULT_MASTER_KEY/i);
    } finally {
      if (prevKey !== undefined) process.env.VAULT_MASTER_KEY = prevKey;
    }
  });

  test('Fleet Correlation Firewall blocks duplicate stickyIpCidr/proxy/IP across unrelated homes and allows household members', () => {
    const peers = [
      {
        channelNumber: 110,
        homeAddress: '147 Ballantyne Crossing Ave, Charlotte, NC 28277',
        pinnedExitIp: '174.196.99.42',
        stickyIpCidr: '174.196.99.0/24',
        proxyEndpoint: 'socks5://u1:p1@198.51.100.10:1080',
      },
    ];

    // Different address sharing the same /24 subnet -> BLOCKED
    const subnetClash = checkFleetNetworkCollision({
      targetChannel: 111,
      targetHomeAddress: '210 Ballantyne Commons Pkwy, Charlotte, NC 28277',
      stickyIpCidr: '174.196.99.0/24',
      peers,
    });
    expect(subnetClash.ok).toBe(false);
    expect(subnetClash.conflictingChannel).toBe(110);

    // Different address sharing the same SOCKS5 gateway -> BLOCKED
    const proxyClash = checkFleetNetworkCollision({
      targetChannel: 111,
      targetHomeAddress: '210 Ballantyne Commons Pkwy, Charlotte, NC 28277',
      proxyEndpoint: 'socks5://u1:p1@198.51.100.10:1080',
      peers,
    });
    expect(proxyClash.ok).toBe(false);

    // Household member at exact same homeAddress -> ALLOWED
    const roommateOk = checkFleetNetworkCollision({
      targetChannel: 112,
      targetHomeAddress: '147 Ballantyne Crossing Ave, Charlotte, NC 28277',
      stickyIpCidr: '174.196.99.0/24',
      proxyEndpoint: 'socks5://u1:p1@198.51.100.10:1080',
      peers,
    });
    expect(roommateOk.ok).toBe(true);
  });

  test('21-day organic warmup stages ramp 0 -> 2 -> 5 -> 12 -> graduate active and classify quarantine errors', () => {
    const t0 = 1_764_300_000_000;
    const dayMs = 86_400_000;

    expect(
      evaluateGmailWarmupStage({ warmupStatus: 'warming', signupCompletedAt: t0, nowMs: t0 + dayMs })
        .maxOutboundPerDay,
    ).toBe(0);
    expect(
      evaluateGmailWarmupStage({
        warmupStatus: 'warming',
        signupCompletedAt: t0,
        nowMs: t0 + 5 * dayMs,
      }),
    ).toMatchObject({ stage: 'allowlist_replies', maxOutboundPerDay: 2, requireAllowlist: true });
    expect(
      evaluateGmailWarmupStage({
        warmupStatus: 'warming',
        signupCompletedAt: t0,
        nowMs: t0 + 10 * dayMs,
      }),
    ).toMatchObject({ stage: 'local_ramp', maxOutboundPerDay: 5 });
    expect(
      evaluateGmailWarmupStage({
        warmupStatus: 'warming',
        signupCompletedAt: t0,
        nowMs: t0 + 18 * dayMs,
      }),
    ).toMatchObject({ stage: 'steady_ramp', maxOutboundPerDay: 12 });
    expect(
      evaluateGmailWarmupStage({
        warmupStatus: 'warming',
        signupCompletedAt: t0,
        challengeCount: 0,
        nowMs: t0 + 22 * dayMs,
      }).shouldGraduate,
    ).toBe(true);

    expect(isQuarantineTriggerError('Gmail SMTP authentication failed (535)')).toBe(true);
    expect(isQuarantineTriggerError('Immutable Origin Seal (P8): outside signup subnet')).toBe(true);
    expect(isQuarantineTriggerError('Temporary DNS timeout')).toBe(false);
  });

  test('auto-quarantine flips Gmail to challenged, deduplicates open alerts, and SIM sweep flags refill + 45d keep-alive', async () => {
    const db = new FakeDb();
    const nowMs = 1_764_400_000_000;
    const dayMs = 86_400_000;

    const g1 = await db.insert('characterGmails', {
      hubSlug: 'ballantyne',
      idx: 1,
      channelNumber: 110,
      email: 'luca.floyd@gmail.com',
      warmupStatus: 'warming',
      challengeCount: 0,
      signupCompletedAt: nowMs - 23 * dayMs,
      createdAt: nowMs - 23 * dayMs,
      updatedAt: nowMs,
      updatedBy: 'admin',
    });

    // Warmup sweep graduates Day 23+ clean account
    const sweepRes = await operatorAlertsHandlers.advanceGmailWarmupSweep(db as any, { nowMs });
    expect(sweepRes.graduated).toBe(1);
    expect((await db.get(g1)).warmupStatus).toBe('active');

    // Auto-quarantine flips it to challenged & opens alert with scrcpy remediation
    const q1 = await operatorAlertsHandlers.quarantineCharacterGmail(db as any, {
      gmailId: g1,
      channelNumber: 110,
      characterName: 'Luca Floyd',
      email: 'luca.floyd@gmail.com',
      reason: 'Gmail SMTP authentication failed (535)',
      nowMs,
    });
    expect(q1.quarantined).toBe(true);
    expect((await db.get(g1)).warmupStatus).toBe('challenged');
    expect((await db.get(g1)).challengeCount).toBe(1);

    // Duplicate quarantine increments occurrences instead of creating a second open alert
    await operatorAlertsHandlers.quarantineCharacterGmail(db as any, {
      gmailId: g1,
      channelNumber: 110,
      characterName: 'Luca Floyd',
      email: 'luca.floyd@gmail.com',
      reason: 'Gmail SMTP authentication failed (535)',
      nowMs: nowMs + 60_000,
    });
    const openAlerts = await operatorAlertsHandlers.listAlerts(db as any, { status: 'open' });
    expect(openAlerts.count).toBe(1);
    expect(openAlerts.items[0].occurrences).toBe(2);
    expect(openAlerts.items[0].remediationCmd).toContain('scrcpy -s 127.0.0.1:16110');

    // SIM keep-alive & refill sweep flags both 5-day refill due and 50-day idle SIM
    await db.insert('characterEsims', {
      hubSlug: 'ballantyne',
      idx: 1,
      channelNumber: 110,
      carrier: 'US Mobile (Warp)',
      phoneNumber: '+17043428819',
      status: 'active',
      nextRefillAt: nowMs + 5 * dayMs,
      lastActivityAt: nowMs - 50 * dayMs,
      createdAt: nowMs - 60 * dayMs,
      updatedAt: nowMs,
    });
    const simRes = await operatorAlertsHandlers.simKeepAliveAndRefillSweep(db as any, { nowMs });
    expect(simRes.refillAlerts).toBe(1);
    expect(simRes.keepAliveAlerts).toBe(1);

    const allOpen = await operatorAlertsHandlers.listAlerts(db as any, { status: 'open' });
    expect(allOpen.count).toBe(3);

    // Resolving an alert removes it from open list
    await operatorAlertsHandlers.resolveAlert(db as any, {
      alertId: allOpen.items[0]._id,
      nowMs: nowMs + 120_000,
    });
    const remaining = await operatorAlertsHandlers.listAlerts(db as any, { status: 'open' });
    expect(remaining.count).toBe(2);
  });
});
