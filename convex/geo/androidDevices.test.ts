import { selectHandsetProfile } from './calendarAndPhotosLogic';
import {
  buildCharacterAndroidDeviceSpec,
  buildRedroidInstanceBundle,
  evaluateDeviceSessionGuard,
  ipv4MatchesCidr,
  isStrictPublicIpv4Cidr,
  isValidLuhnImei,
  maskIpAddress,
  maskProxyEndpoint,
  parseSocks5Endpoint,
  resolveCarrierTelephony,
} from './androidDevicesLogic';
import { redactAuditDetails } from './identityVault';
import { adminHandlers } from './admin';
import { androidDevicesHandlers } from './androidDevices';

describe('DEV-1 & DEV-2: 1:1 Character Android Emulator, Real SIM Bridge & Sticky-IP / Geo-Area Lock', () => {
  const hub = {
    _id: 'hubs:1',
    slug: 'ballantyne',
    order: 2,
    name: 'Ballantyne',
    city: 'Charlotte',
    state: 'NC',
    lat: 35.0535,
    lng: -80.8489,
    agentCount: 1,
  };

  const resident = {
    _id: 'townsfolk:110',
    hubSlug: 'ballantyne',
    hubName: 'Ballantyne',
    idx: 1,
    channelNumber: 110,
    name: 'Luca Floyd',
    homeName: '147 Ballantyne Crossing Avenue',
    homeLat: 35.06008,
    homeLng: -80.8521,
  };

  test('provisions deterministic 1:1 Android 14 handset matching EXIF camera profile, Luhn-valid IMEI, and SIM MCC/MNC', () => {
    const spec = buildCharacterAndroidDeviceSpec({
      resident,
      hub,
      carrier: 'US Mobile (Warp)',
    });
    const exifHandset = selectHandsetProfile(110);

    expect(spec.deviceId).toBe('and-ch0110');
    expect(spec.make).toBe(exifHandset.make);
    expect(spec.model).toBe(exifHandset.model);
    expect(spec.imei).toHaveLength(15);
    expect(isValidLuhnImei(spec.imei)).toBe(true);
    expect(spec.androidId).toMatch(/^[0-9a-f]{16}$/);
    expect(spec.wifiMac).toMatch(/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i);
    expect(spec.mccMnc).toBe('311480');
    expect(spec.timezone).toBe('America/New_York');
    expect(spec.geoLock.hubSlug).toBe('ballantyne');
    expect(spec.geoLock.latMin).toBeLessThan(resident.homeLat);
    expect(spec.geoLock.latMax).toBeGreaterThan(resident.homeLat);
    expect(spec.geoLock.lngMin).toBeLessThan(resident.homeLng);
    expect(spec.geoLock.lngMax).toBeGreaterThan(resident.homeLng);

    expect(resolveCarrierTelephony('Tello').mccMnc).toBe('310260');
    expect(resolveCarrierTelephony('Cricket Wireless').mccMnc).toBe('310410');
  });

  test('enforces L3 one-device lock, P8 bogon/private IP refusal, sticky-IP continuity, and L6 Carolinas metro geo-fence', () => {
    const spec = buildCharacterAndroidDeviceSpec({
      resident,
      hub,
      carrier: 'US Mobile (Warp)',
    });

    const deviceDoc = {
      ...spec,
      pinnedExitIp: '174.196.42.88',
      stickyIpCidr: '174.196.42.0/24',
      expectedAsn: 'AS6167',
      ipLockPolicy: 'strict_sticky' as const,
    };

    // 1. Valid login from bound device + same sticky IP/CIDR + inside Ballantyne/Charlotte metro + America/New_York
    const cleanVerdict = evaluateDeviceSessionGuard(deviceDoc, {
      deviceId: 'and-ch0110',
      observedIp: '174.196.42.88',
      observedAsn: 'AS6167',
      lat: 35.05603,
      lng: -80.85403,
      ipRegionState: 'NC',
      timezone: 'America/New_York',
    });
    expect(cleanVerdict.allowed).toBe(true);
    expect(cleanVerdict.status).toBe('verified_locked');

    // 2. Cross-device login attempt -> blocked_device_mismatch (L3)
    const wrongDevice = evaluateDeviceSessionGuard(deviceDoc, {
      deviceId: 'and-ch0217',
      observedIp: '174.196.42.88',
      lat: 35.05603,
      lng: -80.85403,
      timezone: 'America/New_York',
    });
    expect(wrongDevice.allowed).toBe(false);
    expect(wrongDevice.status).toBe('blocked_device_mismatch');

    // 3. Different IP outside sticky /24 -> blocked_ip_mismatch
    const changedIp = evaluateDeviceSessionGuard(deviceDoc, {
      deviceId: 'and-ch0110',
      observedIp: '98.24.110.15',
      lat: 35.05603,
      lng: -80.85403,
      timezone: 'America/New_York',
    });
    expect(changedIp.allowed).toBe(false);
    expect(changedIp.status).toBe('blocked_ip_mismatch');

    // 4. Private/loopback/radioactive exit IP -> blocked_ip_mismatch (P8)
    const privateIp = evaluateDeviceSessionGuard(
      { ...deviceDoc, pinnedExitIp: undefined, stickyIpCidr: undefined },
      {
        deviceId: 'and-ch0110',
        observedIp: '192.168.0.111',
        lat: 35.05603,
        lng: -80.85403,
        timezone: 'America/New_York',
      },
    );
    expect(privateIp.allowed).toBe(false);
    expect(privateIp.status).toBe('blocked_ip_mismatch');

    // 5. Out-of-metro GPS (Phoenix, AZ) or wrong IP state -> blocked_geo_drift (L6)
    const geoDrift = evaluateDeviceSessionGuard(deviceDoc, {
      deviceId: 'and-ch0110',
      observedIp: '174.196.42.88',
      lat: 33.4484,
      lng: -112.074,
      timezone: 'America/New_York',
    });
    expect(geoDrift.allowed).toBe(false);
    expect(geoDrift.status).toBe('blocked_geo_drift');

    const tzDrift = evaluateDeviceSessionGuard(deviceDoc, {
      deviceId: 'and-ch0110',
      observedIp: '174.196.42.88',
      lat: 35.05603,
      lng: -80.85403,
      timezone: 'America/Los_Angeles',
    });
    expect(tzDrift.allowed).toBe(false);
    expect(tzDrift.status).toBe('blocked_geo_drift');

    // 6. Cloud datacenter ASN (AWS AS16509) is rejected even with valid Carolinas coords
    const awsAsn = evaluateDeviceSessionGuard(
      { ...deviceDoc, pinnedExitIp: undefined, stickyIpCidr: undefined, expectedAsn: undefined },
      {
        deviceId: 'and-ch0110',
        observedIp: '54.198.20.11',
        observedAsn: 'AS16509',
        lat: 35.05603,
        lng: -80.85403,
        ipRegionState: 'NC',
        timezone: 'America/New_York',
      },
    );
    expect(awsAsn.allowed).toBe(false);
    expect(awsAsn.status).toBe('blocked_ip_mismatch');

    // 7. Strict CIDR parser rejects trailing slashes, leading zeros, and bare IPs
    expect(isStrictPublicIpv4Cidr('174.196.42.0/24')).toBe(true);
    expect(isStrictPublicIpv4Cidr('174.196.42.0/24/extra')).toBe(false);
    expect(ipv4MatchesCidr('174.196.42.88', '174.196.42.0/24/extra')).toBe(false);
    expect(isStrictPublicIpv4Cidr('174.196.042.0/24')).toBe(false);
    expect(isStrictPublicIpv4Cidr('174.196.42.88')).toBe(false);
  });

  test('renders declarative Redroid ARM64 + netguard bundle, masks proxy URLs, and redacts audit details', () => {
    const spec = buildCharacterAndroidDeviceSpec({
      resident,
      hub,
      carrier: 'Tello',
    });
    const bundle = buildRedroidInstanceBundle({
      device: {
        ...spec,
        pinnedExitIp: '172.56.21.44',
        stickyIpCidr: '172.56.21.0/24',
        egressMode: 'lte_modem_netns',
        modemSlot: 'modem-ch0110',
      },
      liveLat: 35.056027,
      liveLng: -80.854027,
    });

    expect(bundle.files['redroid.prop']).toContain(`ro.product.model=${spec.model}`);
    expect(bundle.files['redroid.prop']).toContain('persist.sys.timezone=America/New_York');
    expect(bundle.files['egress-policy.json']).toContain('172.56.21.0/24');
    expect(bundle.files['netns-guard.py']).toContain('/tmp/netguard.ready');
    expect(bundle.files['docker-compose.redroid.yml']).toContain('redroid/redroid:14.0.0_64only-latest');
    expect(bundle.files['docker-compose.redroid.yml']).toContain('condition: service_healthy');
    expect(bundle.files['docker-compose.redroid.yml']).toContain('./data:/data');

    expect(maskIpAddress('172.56.21.44')).toBe('172.56.*.*');
    expect(maskProxyEndpoint('socks5://:onlypass@127.0.0.1:1080')).toBe('socks5://***@127.0.0.1:1080');
    expect(maskProxyEndpoint('socks5://tokensecret@127.0.0.1:1080')).toBe('socks5://***@127.0.0.1:1080');

    const redacted = redactAuditDetails({
      imei: spec.imei,
      androidId: spec.androidId,
      wifiMac: spec.wifiMac,
      pinnedExitIp: '172.56.21.44',
      proxyEndpoint: 'socks5://user:pass@127.0.0.1:1080',
    });
    expect(redacted.has_androidId).toBe(true);
    expect(redacted.androidId).toBeUndefined();
    expect(String(redacted.imei)).toContain('*****');
    expect(redacted.pinnedExitIp).toBe('172.56.*.*');
    expect(redacted.proxyEndpoint).toBe('socks5://***@127.0.0.1:1080');

    const socks = parseSocks5Endpoint('socks5://char0110:secretpass@[::1]:1080');
    expect(socks).toEqual({
      host: '::1',
      port: 1080,
      username: 'char0110',
      password: 'secretpass',
    });
  });

  test('attaches 1:1 characterDevices across hub, enforces sticky IP pinning on heartbeat, and isolates public townsfolk fields', async () => {
    const rows: Record<string, any[]> = {
      hubs: [{ ...hub }],
      townsfolk: [{ ...resident }],
      characterEsims: [
        {
          _id: 'characterEsims:1',
          hubSlug: 'ballantyne',
          idx: 1,
          channelNumber: 110,
          carrier: 'US Mobile (Warp)',
          phoneNumber: '+17043428819',
          deviceId: 'modem-1',
          status: 'active',
        },
      ],
      characterGmails: [],
      characterDevices: [],
      adminAuditLog: [],
    };
    const fakeDb: any = {
      query: (t: string) => ({
        withIndex: (_idx: string, fn?: any) => {
          const preds: any[] = [];
          if (fn) {
            const b = {
              eq: (k: string, v: any) => {
                preds.push((r: any) => r[k] === v);
                return b;
              },
            };
            fn(b);
          }
          const filtered = (rows[t] ?? []).filter((r) => preds.every((p) => p(r)));
          return {
            collect: async () => filtered,
            first: async () => filtered[0] ?? null,
            unique: async () => filtered[0] ?? null,
            order: () => ({ take: async (n: number) => filtered.slice(0, n) }),
          };
        },
        collect: async () => rows[t] ?? [],
      }),
      patch: async (id: string, patch: any) => {
        for (const list of Object.values(rows)) {
          const hit = list.find((r) => r._id === id);
          if (hit) {
            for (const [k, v] of Object.entries(patch)) {
              if (v === undefined) delete hit[k];
              else hit[k] = v;
            }
          }
        }
      },
      insert: async (t: string, doc: any) => {
        const id = `${t}:${(rows[t]?.length ?? 0) + 1}`;
        rows[t] = rows[t] ?? [];
        rows[t].push({ _id: id, ...doc });
        return id;
      },
      get: async (id: string) => {
        for (const list of Object.values(rows)) {
          const hit = list.find((r) => r._id === id);
          if (hit) return { ...hit };
        }
        return null;
      },
    };

    const attached = await androidDevicesHandlers.attachHubCharacterDevices(fakeDb, {
      hubSlug: 'ballantyne',
      actor: 'admin',
      nowMs: 1_760_010_000_000,
    });
    expect(attached.residentsAttached).toBe(1);
    expect(rows.hubs[0].deviceCount).toBe(1);
    expect(rows.townsfolk[0].androidDeviceAttached).toBe(true);
    expect(rows.townsfolk[0].handsetModel).toBeTruthy();
    // Public townsfolk row NEVER carries IMEI, ANDROID_ID, or IP
    expect(rows.townsfolk[0].imei).toBeUndefined();
    expect(rows.townsfolk[0].pinnedExitIp).toBeUndefined();

    // First clean Carolinas LTE heartbeat auto-pins the character's sticky exit IP
    const hbOk = await androidDevicesHandlers.recordDeviceSessionHeartbeat(fakeDb, {
      channelNumber: 110,
      deviceId: 'and-ch0110',
      observedIp: '174.196.88.14',
      observedAsn: 'AS6167',
      lat: 35.05603,
      lng: -80.85403,
      ipRegionState: 'NC',
      timezone: 'America/New_York',
      powerState: 'booted',
      nowMs: 1_760_010_050_000,
    });
    expect(hbOk.allowed).toBe(true);
    expect(hbOk.status).toBe('verified_locked');
    expect(rows.characterDevices[0].pinnedExitIp).toBe('174.196.88.14');

    // Subsequent heartbeat from a different IP/subnet is blocked (`blocked_ip_mismatch`)
    const hbBadIp = await androidDevicesHandlers.recordDeviceSessionHeartbeat(fakeDb, {
      channelNumber: 110,
      deviceId: 'and-ch0110',
      observedIp: '64.233.160.10',
      lat: 35.05603,
      lng: -80.85403,
      ipRegionState: 'NC',
      timezone: 'America/New_York',
      nowMs: 1_760_010_090_000,
    });
    expect(hbBadIp.allowed).toBe(false);
    expect(hbBadIp.status).toBe('blocked_ip_mismatch');

    // Masked admin view hides raw IMEI, ANDROID_ID, MAC, proxy credentials, and full IP
    const maskedView = await androidDevicesHandlers.getAdminCharacterDevice(fakeDb, {
      channelNumber: 110,
      includeSecrets: false,
    });
    expect(maskedView.device.imei).toBeUndefined();
    expect(maskedView.device.maskedImei).toMatch(/\*\*\*/);
    expect(maskedView.device.pinnedExitIp).toBeUndefined();
    expect(maskedView.device.maskedPinnedExitIp).toBe('174.196.*.*');

    // Connecting a new carrier eSIM + Gmail proxy syncs characterDevices carrier ASN & proxyEndpoint
    await adminHandlers.connectEsim(fakeDb, {
      channelNumber: 110,
      carrier: 'Cricket Wireless',
      phoneNumber: '+17043427788',
      deviceId: 'modem-att-2',
      reassign: true,
      nowMs: 1_760_010_120_000,
    });
    expect(rows.characterDevices[0].mccMnc).toBe('310410');
    expect(rows.characterDevices[0].expectedAsn).toBe('AS20057');
    expect(rows.characterDevices[0].modemSlot).toBe('modem-att-2');

    await adminHandlers.connectGmail(fakeDb, {
      channelNumber: 110,
      email: 'luca.floyd@gmail.com',
      appPassword: 'abcd efgh ijkl mnop',
      proxyEndpoint: 'socks5://127.0.0.1:1080',
      nowMs: 1_760_010_130_000,
    });
    expect(rows.characterDevices[0].proxyEndpoint).toBe('socks5://127.0.0.1:1080');
    expect(rows.characterDevices[0].egressMode).toBe('socks5_tun2socks');
  });
});
