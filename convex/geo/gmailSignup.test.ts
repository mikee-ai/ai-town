import { adminHandlers } from './admin';
import { androidDevicesHandlers } from './androidDevices';
import { gmailSignupHandlers } from './gmailSignup';
import {
  HOME_SIGNUP_MAX_RADIUS_M,
  MAX_LIFETIME_ACCESS_RADIUS_M,
  buildCharacterGmailSignupProfile,
  computeHomeJitteredGps,
  evaluateGmailOriginAccessGuard,
  evaluateHomeSignupPreflight,
} from './gmailSignupLogic';
import { haversineMeters } from './locationHistoryLogic';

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
      lt: (field: string, value: any) => {
        predicates.push((r) => r[field] < value);
        return builder;
      },
    };
    fn(builder);
    this.rows = this.rows.filter((r) => predicates.every((p) => p(r)));
    return this;
  }

  order(dir: 'asc' | 'desc') {
    this.rows.sort((a, b) => {
      const av = a.timestampMs ?? a.createdAt ?? a.channelNumber ?? 0;
      const bv = b.timestampMs ?? b.createdAt ?? b.channelNumber ?? 0;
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
    characterDevices: [],
    characterEsims: [],
    characterGmails: [],
    characterLocationHistory: [],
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

  async delete(id: string) {
    for (const key of Object.keys(this.tables)) {
      this.tables[key] = this.tables[key].filter((r) => r._id !== id);
    }
  }
}

const BALLANTYNE_HUB = {
  slug: 'ballantyne',
  order: 1,
  name: 'Ballantyne',
  city: 'Charlotte',
  state: 'NC',
  postal: '28277',
  address: '13840 Ballantyne Corporate Pl, Charlotte, NC 28277',
  lat: 35.0535,
  lng: -80.8489,
  agentCount: 108,
  places: [
    {
      id: 'p-bar',
      name: 'Blow Dry Bar',
      kind: 'bar',
      address: '14825 Ballantyne Village Way, Charlotte, NC',
      lat: 35.0552,
      lng: -80.8461,
    },
  ],
  legs: [],
};

const LUCA_RESIDENT = {
  hubSlug: 'ballantyne',
  hubName: 'Ballantyne',
  idx: 1,
  channelNumber: 110,
  name: 'Luca Floyd',
  age: 57,
  role: 'bartender',
  workplace: 'Blow Dry Bar',
  homeName: '147 Ballantyne Crossing Avenue · Ballantyne',
  homeLat: 35.06008,
  homeLng: -80.8521,
  day: [],
};

describe('GSL-1: Home-Locked Gmail Signup & Lifetime Origin Continuity', () => {
  test('computes <=12m indoor home GPS jitter and realistic resident signup profile', () => {
    const jittered = computeHomeJitteredGps(35.06008, -80.8521, 110);
    const dist = haversineMeters(35.06008, -80.8521, jittered.lat, jittered.lng);
    expect(dist).toBeGreaterThan(0.5);
    expect(dist).toBeLessThanOrEqual(12);

    const profile = buildCharacterGmailSignupProfile({
      resident: LUCA_RESIDENT,
      hub: BALLANTYNE_HUB,
      device: {
        deviceId: 'and-ch0110',
        marketingName: 'Samsung Galaxy S23',
        wifiSsid: '147Ballant-5G',
        wifiBssid: '70:3a:cb:11:22:33',
      },
      esimPhone: '+17045550199',
      referenceYear: 2026,
    });
    expect(profile.birthDate).toMatch(/^1969-\d{2}-\d{2}$/);
    expect(profile.recoveryEmail).toBeUndefined();
    expect(profile.maskedWifiBssid).toBe('70:3a:cb:**:**:**');
    expect(profile.candidateEmails).toHaveLength(3);
    for (const email of profile.candidateEmails) {
      expect(email).toMatch(/^[a-z0-9.]+@gmail\.com$/);
      expect(email).not.toContain('aitown.tv');
    }
    expect(profile.distanceFromHomeM).toBeLessThanOrEqual(HOME_SIGNUP_MAX_RADIUS_M);
  });

  test('evaluateHomeSignupPreflight enforces <=75m home GPS, deviceId, non-datacenter Carolinas IP, and EST/EDT timezone', () => {
    const spec = {
      deviceId: 'and-ch0110',
      hubSlug: 'ballantyne',
      city: 'Charlotte',
      state: 'NC' as const,
      homeAddress: LUCA_RESIDENT.homeName,
      homeLat: LUCA_RESIDENT.homeLat,
      homeLng: LUCA_RESIDENT.homeLng,
      timezone: 'America/New_York',
      expectedAsn: 'AS6167',
    };

    // 1. Valid signup right inside Luca's living room (~6m from homeLat/homeLng) on Verizon NC
    const ok = evaluateHomeSignupPreflight(spec, {
      deviceId: 'and-ch0110',
      observedIp: '174.196.99.42',
      observedAsn: 'AS6167',
      ipRegionState: 'North Carolina',
      timezone: 'America/New_York',
      lat: 35.06012,
      lng: -80.85206,
    });
    expect(ok.allowed).toBe(true);
    expect(ok.sealedOrigin?.signupStickyCidr).toBe('174.196.99.0/24');
    expect(ok.sealedOrigin?.signupRegionState).toBe('NC');

    // 2. Rejects signup if GPS is 600m away down the street (even though still inside Ballantyne metro!)
    const awayFromHome = evaluateHomeSignupPreflight(spec, {
      deviceId: 'and-ch0110',
      observedIp: '174.196.99.42',
      observedAsn: 'AS6167',
      ipRegionState: 'NC',
      timezone: 'America/New_York',
      lat: 35.0545, // ~620m south of homeLat
      lng: -80.8521,
    });
    expect(awayFromHome.allowed).toBe(false);
    expect(awayFromHome.status).toBe('blocked_geo_drift');
    expect(awayFromHome.reason).toMatch(/home/i);

    // 3. Rejects AWS datacenter IP and cross-state SC IP on an NC resident
    const dcVerdict = evaluateHomeSignupPreflight(spec, {
      deviceId: 'and-ch0110',
      observedIp: '54.198.22.10',
      observedAsn: 'AS16509',
      ipRegionState: 'NC',
      timezone: 'America/New_York',
      lat: 35.06008,
      lng: -80.8521,
    });
    expect(dcVerdict.allowed).toBe(false);
    expect(dcVerdict.status).toBe('blocked_ip_mismatch');

    const crossState = evaluateHomeSignupPreflight(spec, {
      deviceId: 'and-ch0110',
      observedIp: '174.196.99.42',
      observedAsn: 'AS6167',
      ipRegionState: 'SC',
      timezone: 'America/New_York',
      lat: 35.06008,
      lng: -80.8521,
    });
    expect(crossState.allowed).toBe(false);
    expect(crossState.status).toBe('blocked_geo_drift');
  });

  test('evaluateGmailOriginAccessGuard allows local town errands on same device/CIDR and blocks any device, subnet, ASN, or out-of-town drift', () => {
    const seal = {
      signupDeviceId: 'and-ch0110',
      signupHomeLat: 35.06008,
      signupHomeLng: -80.8521,
      signupHomeAddress: LUCA_RESIDENT.homeName,
      signupHubSlug: 'ballantyne',
      signupCity: 'Charlotte',
      signupRegionState: 'NC',
      signupTimezone: 'America/New_York',
      signupExitIp: '174.196.99.42',
      signupStickyCidr: '174.196.99.0/24',
      signupAsn: 'AS6167',
    };

    // Walking 800m to Blow Dry Bar in Ballantyne on another IP in the same /24 Verizon tower is ALLOWED
    const atWork = evaluateGmailOriginAccessGuard(seal, {
      deviceId: 'and-ch0110',
      observedIp: '174.196.99.188',
      observedAsn: 'AS6167',
      ipRegionState: 'NC',
      timezone: 'America/New_York',
      lat: 35.0552,
      lng: -80.8461,
    });
    expect(atWork.allowed).toBe(true);

    // Different deviceId -> BLOCKED
    expect(
      evaluateGmailOriginAccessGuard(seal, {
        deviceId: 'and-ch0111',
        observedIp: '174.196.99.188',
        observedAsn: 'AS6167',
        ipRegionState: 'NC',
        timezone: 'America/New_York',
        lat: 35.06008,
        lng: -80.8521,
      }).allowed,
    ).toBe(false);

    // Different /24 subnet -> BLOCKED
    expect(
      evaluateGmailOriginAccessGuard(seal, {
        deviceId: 'and-ch0110',
        observedIp: '174.196.100.12',
        observedAsn: 'AS6167',
        ipRegionState: 'NC',
        timezone: 'America/New_York',
        lat: 35.06008,
        lng: -80.8521,
      }).allowed,
    ).toBe(false);

    // Out-of-town GPS (> 25km away, e.g. Asheville) -> BLOCKED even if IP matches!
    expect(
      MAX_LIFETIME_ACCESS_RADIUS_M,
    ).toBeLessThanOrEqual(25_000);
    expect(
      evaluateGmailOriginAccessGuard(seal, {
        deviceId: 'and-ch0110',
        observedIp: '174.196.99.42',
        observedAsn: 'AS6167',
        ipRegionState: 'NC',
        timezone: 'America/New_York',
        lat: 35.5951,
        lng: -82.5515,
      }).allowed,
    ).toBe(false);
  });

  test('prepare + seal workflow pins home GPS checkpoint, seals characterGmails, and blocks transfer/pool/subnet mutation forever', async () => {
    const db = new FakeDb();
    await db.insert('hubs', BALLANTYNE_HUB);
    await db.insert('townsfolk', { ...LUCA_RESIDENT });
    await db.insert('townsfolk', {
      ...LUCA_RESIDENT,
      idx: 2,
      channelNumber: 111,
      name: 'Jonah Weir',
      homeName: '210 Ballantyne Commons Pkwy',
      homeLat: 35.0521,
      homeLng: -80.8442,
    });
    await androidDevicesHandlers.attachHubCharacterDevices(db as any, {
      hubSlug: 'ballantyne',
      nowMs: 1_764_300_000_000,
    });

    // Default getGmailSignupPlan masks wifiSsid & wifiBssid unless includeSecrets=true
    const maskedPlan = await gmailSignupHandlers.getGmailSignupPlan(db as any, {
      channelNumber: 110,
      includeSecrets: false,
    });
    expect(maskedPlan.profile.wifiSsid).toBeUndefined();
    expect(maskedPlan.profile.wifiBssid).toBeUndefined();
    expect(maskedPlan.profile.maskedWifiBssid).toMatch(/:?\*\*:\*\*:\*\*$/);

    // Cannot seal before prepareHomeGmailSignup!
    await expectRejectsMatch(
      gmailSignupHandlers.sealHomeGmailSignup(db as any, {
        channelNumber: 110,
        email: 'luca.floyd.69@gmail.com',
        appPassword: 'abcd efgh ijkl mnop',
        observedIp: '174.196.99.42',
        observedAsn: 'AS6167',
        ipRegionState: 'NC',
        nowMs: 1_764_300_010_000,
      }),
      /prepare/i,
    );

    // Step 1: Prepare & lock home origin
    const prep = await gmailSignupHandlers.prepareHomeGmailSignup(db as any, {
      channelNumber: 110,
      proxyEndpoint: 'socks5://user:secret@198.51.100.10:1080',
      observedIp: '174.196.99.42',
      observedAsn: 'AS6167',
      ipRegionState: 'North Carolina',
      timezone: 'America/New_York',
      nowMs: 1_764_300_020_000,
    });
    expect(prep.allowed).toBe(true);
    expect(prep.stickyIpCidr).toBe('174.196.99.0/24');
    expect(db.tables.characterLocationHistory).toHaveLength(1);
    expect(db.tables.characterLocationHistory[0].source).toBe('home_gmail_signup');

    // Step 2: Seal signed-up Gmail to that exact home origin
    const sealed = await gmailSignupHandlers.sealHomeGmailSignup(db as any, {
      channelNumber: 110,
      email: 'luca.floyd.69@gmail.com',
      appPassword: 'abcd efgh ijkl mnop',
      totpSecret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
      observedIp: '174.196.99.45',
      observedAsn: 'AS6167',
      ipRegionState: 'NC',
      timezone: 'America/New_York',
      nowMs: 1_764_300_060_000,
    });
    expect(sealed.gmail.signupState).toBe('sealed');
    expect(sealed.gmail.signupStickyCidr).toBe('174.196.99.0/24');
    expect(sealed.gmail.signupDeviceId).toBe('and-ch0110');
    expect(sealed.gmail.maskedSignupExitIp).toBe('174.196.*.*');
    expect((sealed.gmail as any).signupExitIp).toBeUndefined();

    // Audit log masks /24 signupStickyCidr (L10)
    const auditDump = JSON.stringify(db.tables.adminAuditLog);
    expect(auditDump).not.toContain('174.196.99.0/24');
    expect(auditDump).toContain('174.196.*.*/24');

    // Second seal or swapping email / clearing proxyEndpoint on CH 0110 is refused
    await expectRejectsMatch(
      gmailSignupHandlers.sealHomeGmailSignup(db as any, {
        channelNumber: 110,
        email: 'another.handle@gmail.com',
        observedIp: '174.196.99.45',
        observedAsn: 'AS6167',
        ipRegionState: 'NC',
        nowMs: 1_764_300_070_000,
      }),
      /Immutable Origin Seal/i,
    );

    await expectRejectsMatch(
      adminHandlers.connectGmail(db as any, {
        channelNumber: 110,
        email: 'different.person@gmail.com',
        nowMs: 1_764_300_080_000,
      }),
      /Immutable Origin Seal/i,
    );

    await expectRejectsMatch(
      adminHandlers.connectGmail(db as any, {
        channelNumber: 110,
        email: 'luca.floyd.69@gmail.com',
        proxyEndpoint: '',
        nowMs: 1_764_300_090_000,
      }),
      /Immutable Origin Seal/i,
    );

    // 3. Immutable Birthplace Lock: cannot reassign to CH 0111, return to shared pool, or change device stickyIpCidr to a different subnet!
    await expectRejectsMatch(
      adminHandlers.connectGmail(db as any, {
        channelNumber: 111,
        email: 'luca.floyd.69@gmail.com',
        reassign: true,
        nowMs: 1_764_300_100_000,
      }),
      /Immutable Origin Seal/i,
    );

    await expectRejectsMatch(
      adminHandlers.disconnectGmail(db as any, {
        channelNumber: 110,
        mode: 'pool',
        nowMs: 1_764_300_110_000,
      }),
      /Immutable Origin Seal/i,
    );

    await expectRejectsMatch(
      androidDevicesHandlers.configureCharacterDevice(db as any, {
        channelNumber: 110,
        stickyIpCidr: '71.44.88.0/24',
        nowMs: 1_764_300_120_000,
      }),
      /Immutable Origin Seal/i,
    );

    // 4. Device session heartbeat blocks immediately if IP or GPS drifts from Gmail seal
    const badHeartbeat = await androidDevicesHandlers.recordDeviceSessionHeartbeat(db as any, {
      channelNumber: 110,
      deviceId: 'and-ch0110',
      observedIp: '174.196.99.55',
      observedAsn: 'AS6167',
      lat: 35.5951,
      lng: -82.5515,
      ipRegionState: 'NC',
      timezone: 'America/New_York',
      nowMs: 1_764_300_200_000,
    });
    expect(badHeartbeat.allowed).toBe(false);
  });

  test('SOCKS5 Node actions prepareCharacterGmailSignup + completeCharacterGmailSignup seal home origin and block any future subnet or GPS drift before opening IMAP/SMTP', async () => {
    const { execFileSync } = await import('node:child_process');
    const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const net = await import('node:net');
    const tls = await import('node:tls');

    const realCommsNode: any = await import('./realCommsNode');
    const { registerAdminHttpRoutes } = await import('./adminHttp');

    expect(typeof realCommsNode.prepareCharacterGmailSignup).toBe('function');
    expect(typeof realCommsNode.completeCharacterGmailSignup).toBe('function');

    // Verify HTTP routes register cleanly for /admin-api/gmail-signup/{plan,prepare,complete}
    const registeredRoutes: Array<{ path: string; method: string; handler: any }> = [];
    registerAdminHttpRoutes({
      route: (spec: any) => registeredRoutes.push(spec),
    } as any);
    expect(registeredRoutes.some((r) => r.path === '/admin-api/gmail-signup/plan' && r.method === 'GET')).toBe(true);
    expect(registeredRoutes.some((r) => r.path === '/admin-api/gmail-signup/prepare' && r.method === 'POST')).toBe(true);
    expect(registeredRoutes.some((r) => r.path === '/admin-api/gmail-signup/complete' && r.method === 'POST')).toBe(true);

    const certDir = mkdtempSync(join(tmpdir(), 'gsl-tls-'));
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
      ip: '174.196.99.42',
      org: 'AS6167 Cellco Partnership DBA Verizon Wireless',
      region: 'North Carolina',
      timezone: 'America/New_York',
    };
    let imapConnections = 0;
    let smtpConnections = 0;
    const trackedSockets = new Set<any>();
    const trackSocket = (sock: any) => {
      trackedSockets.add(sock);
      sock.once('close', () => trackedSockets.delete(sock));
      return sock;
    };

    const ipinfoServer = tls.createServer({ key: keyPem, cert: certPem }, (sock) => {
      trackSocket(sock);
      sock.once('data', () => {
        const body = JSON.stringify(ipinfoPayload);
        sock.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
      });
    });

    const imapServer = tls.createServer({ key: keyPem, cert: certPem }, (sock) => {
      trackSocket(sock);
      imapConnections++;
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
          if (/LOGIN|AUTHENTICATE/i.test(line)) sock.write(`${tag} OK Authenticated\r\n`);
          else if (/SELECT INBOX/i.test(line)) sock.write(`* 1 EXISTS\r\n${tag} OK INBOX selected\r\n`);
          else if (/SEARCH UNSEEN/i.test(line)) sock.write(`* SEARCH\r\n${tag} OK SEARCH completed\r\n`);
          else if (/LOGOUT/i.test(line)) sock.end(`* BYE LOGOUT\r\n${tag} OK LOGOUT\r\n`);
        }
      });
    });

    const smtpServer = tls.createServer({ key: keyPem, cert: certPem }, (sock) => {
      trackSocket(sock);
      smtpConnections++;
      sock.setEncoding('utf8');
      sock.write('220 smtp.gmail.com ESMTP ready\r\n');
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk;
        while (buf.includes('\r\n')) {
          const idx = buf.indexOf('\r\n');
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (/^EHLO/i.test(line)) sock.write('250-smtp.gmail.com\r\n250 AUTH PLAIN XOAUTH2\r\n');
          else if (/^AUTH/i.test(line)) sock.write('235 2.7.0 Accepted\r\n');
          else if (/^QUIT/i.test(line)) sock.end('221 2.0.0 closing\r\n');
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
          const mappedPort = host === 'ipinfo.io' ? ipinfoPort : port === 993 ? imapPort : smtpPort;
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

    const db = new FakeDb();
    await db.insert('hubs', BALLANTYNE_HUB);
    await db.insert('townsfolk', { ...LUCA_RESIDENT });
    await androidDevicesHandlers.attachHubCharacterDevices(db as any, {
      hubSlug: 'ballantyne',
      nowMs: 1_764_310_000_000,
    });

    const origAdminToken = process.env.ADMIN_TOKEN;
    process.env.ADMIN_TOKEN = 'test-gsl-admin-token';
    realCommsNode.setTestTlsCaCertForTests(certPem);
    realCommsNode.clearSocks5ExitProbeCacheForTests();

    let liveOverrideFix: { lat: number; lng: number } | null = null;

    const fakeActionCtx: any = {
      runQuery: async (_ref: any, qArgs: any) => {
        const { getFunctionName } = await import('convex/server');
        const fnName = typeof _ref === 'string' ? _ref : getFunctionName(_ref);
        if (fnName.includes('getCharacterCommsContextInternal')) {
          const ctxRes = await ((await import('./realComms')).getCharacterCommsContextInternal as any)._handler(
            { db } as any,
            qArgs,
          );
          if (liveOverrideFix) {
            ctxRes.liveFix = { ...liveOverrideFix, placeName: 'Override' };
          }
          return ctxRes;
        }
        return gmailSignupHandlers.getGmailSignupPlan(db as any, {
          ...qArgs,
          includeSecrets: true,
        });
      },
      runMutation: async (_ref: any, mArgs: any) => {
        if (mArgs && 'verificationState' in mArgs) {
          await db.patch(mArgs.gmailId, {
            lastVerifiedAt: Date.now(),
            lastVerificationError: mArgs.error,
          });
          return { ok: true };
        }
        if (mArgs && 'deviceId' in mArgs && 'lat' in mArgs && 'observedIp' in mArgs && !('email' in mArgs)) {
          return androidDevicesHandlers.recordDeviceSessionHeartbeat(db as any, mArgs);
        }
        if (mArgs && 'email' in mArgs && 'observedIp' in mArgs) {
          return gmailSignupHandlers.sealHomeGmailSignup(db as any, mArgs);
        }
        if (mArgs && 'observedIp' in mArgs) {
          return gmailSignupHandlers.prepareHomeGmailSignup(db as any, mArgs);
        }
        return {};
      },
    };

    try {
      const proxyUrl = `socks5://127.0.0.1:${socksPort}`;

      // 1. Live SOCKS5 prepare locks home origin on 174.196.99.0/24 (and ignores any spoofed observedIp when proxyEndpoint is present!)
      const prepRes = await realCommsNode.prepareCharacterGmailSignup._handler(fakeActionCtx, {
        token: 'test-gsl-admin-token',
        channelNumber: 110,
        proxyEndpoint: proxyUrl,
        observedIp: '8.8.8.8',
      });
      expect(prepRes.ok).toBe(true);
      expect(prepRes.stickyIpCidr).toBe('174.196.99.0/24');
      expect(prepRes.distanceFromHomeM).toBeLessThanOrEqual(HOME_SIGNUP_MAX_RADIUS_M);

      // 2. Live SOCKS5 complete seals Gmail AND verifies live IMAPS + SMTPS over that same home tunnel
      ipinfoPayload = {
        ip: '174.196.99.77',
        org: 'AS6167 Cellco Partnership DBA Verizon Wireless',
        region: 'NC',
        timezone: 'America/New_York',
      };
      const sealRes = await realCommsNode.completeCharacterGmailSignup._handler(fakeActionCtx, {
        token: 'test-gsl-admin-token',
        channelNumber: 110,
        email: 'luca.floyd.69@gmail.com',
        appPassword: 'abcd efgh ijkl mnop',
        totpSecret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
      });
      expect(sealRes.ok).toBe(true);
      expect(sealRes.gmail.signupState).toBe('sealed');
      expect(sealRes.gmail.signupStickyCidr).toBe('174.196.99.0/24');
      expect(sealRes.liveVerification?.ok).toBe(true);
      expect(imapConnections).toBe(1);
      expect(smtpConnections).toBe(1);

      // 3. Subsequent access while walking to Blow Dry Bar (~750m from home) on 174.196.99.88 succeeds
      realCommsNode.clearSocks5ExitProbeCacheForTests();
      liveOverrideFix = { lat: 35.0552, lng: -80.8461 };
      ipinfoPayload = {
        ip: '174.196.99.88',
        org: 'AS6167 Cellco Partnership DBA Verizon Wireless',
        region: 'NC',
        timezone: 'America/New_York',
      };
      const okAccess = await realCommsNode.testGmailConnection._handler(fakeActionCtx, {
        token: 'test-gsl-admin-token',
        channelNumber: 110,
      });
      expect(okAccess.ok).toBe(true);
      expect(imapConnections).toBe(2);
      expect(smtpConnections).toBe(2);

      // 4. Even WITH warm SOCKS5 cache, if character GPS drifts >25km from home, access is refused with 0 new IMAP/SMTP sockets!
      liveOverrideFix = { lat: 35.5951, lng: -82.5515 }; // Asheville (>150km away)
      await expectRejectsMatch(
        realCommsNode.testGmailConnection._handler(fakeActionCtx, {
          token: 'test-gsl-admin-token',
          channelNumber: 110,
        }),
        /Immutable Origin Seal|blocked_geo_drift/i,
      );
      expect(imapConnections).toBe(2);
      expect(smtpConnections).toBe(2);

      // 5. Restore home GPS, but SOCKS5 exit IP drifts outside 174.196.99.0/24 -> refused with 0 new IMAP/SMTP sockets!
      liveOverrideFix = { lat: 35.06008, lng: -80.8521 };
      realCommsNode.clearSocks5ExitProbeCacheForTests();
      // Reset device lockComplianceStatus to test fresh SOCKS5 exit subnet drift detection
      await db.patch(db.tables.characterDevices[0]._id, {
        lockComplianceStatus: 'verified_locked',
        lastLockReason: 'reset for subnet drift check',
      });
      ipinfoPayload = {
        ip: '174.196.200.5',
        org: 'AS6167 Cellco Partnership DBA Verizon Wireless',
        region: 'NC',
        timezone: 'America/New_York',
      };
      await expectRejectsMatch(
        realCommsNode.testGmailConnection._handler(fakeActionCtx, {
          token: 'test-gsl-admin-token',
          channelNumber: 110,
        }),
        /outside|Immutable Origin Seal|blocked_ip_mismatch/i,
      );
      expect(imapConnections).toBe(2);
      expect(smtpConnections).toBe(2);
    } finally {
      realCommsNode.setTestTlsCaCertForTests(undefined);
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
});
