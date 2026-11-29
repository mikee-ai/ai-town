import { v } from 'convex/values';
import { api } from '../_generated/api';
import {
  action,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type DatabaseReader,
  type DatabaseWriter,
} from '../_generated/server';
import { requireAdminToken, resolveResident, writeAudit } from './admin';
import {
  buildCharacterAndroidDeviceSpec,
  buildRedroidInstanceBundle,
  deriveDefaultStickyCidr24,
  evaluateDeviceSessionGuard,
  ipv4MatchesCidr,
  isDatacenterAsn,
  isPublicAssignableIpv4,
  isStrictPublicIpv4Cidr,
  maskImei,
  maskIpAddress,
  maskProxyEndpoint,
  parseSocks5Endpoint,
  resolveCarrierTelephony,
  sanitizeSlotIdentifier,
  type AndroidEgressMode,
  type AndroidRuntimeKind,
} from './androidDevicesLogic';
import { checkFleetNetworkCollision } from './fleetCollisionLogic';
import { evaluateGmailOriginAccessGuard } from './gmailSignupLogic';
import { computeLiveGpsFix } from './locationHistoryLogic';
import { easternMinute } from './sim';

const ALLOWED_RUNTIMES: readonly AndroidRuntimeKind[] = [
  'redroid_arm64',
  'waydroid_arm64',
  'qemu_kvm_arm64',
  'physical_adb',
];

const ALLOWED_EGRESS: readonly AndroidEgressMode[] = [
  'lte_modem_netns',
  'wireguard_sticky',
  'socks5_tun2socks',
];

export interface AdminDeviceView {
  _id: string;
  hubSlug: string;
  idx: number;
  channelNumber: number;
  deviceId: string;
  runtimeKind: AndroidRuntimeKind;
  powerState: string;
  make: string;
  model: string;
  marketingName: string;
  buildFingerprint: string;
  maskedImei: string;
  mccMnc: string;
  simOperatorName: string;
  modemSlot: string;
  adbPort: number;
  widthPx: number;
  heightPx: number;
  dpi: number;
  timezone: string;
  locale: string;
  egressMode: AndroidEgressMode;
  ipLockPolicy: string;
  maskedPinnedExitIp: string | undefined;
  stickyIpCidr: string | undefined;
  expectedAsn: string | undefined;
  maskedProxyEndpoint: string | undefined;
  geoLock: {
    hubSlug: string;
    state: string;
    latMin: number;
    latMax: number;
    lngMin: number;
    lngMax: number;
    homeLat: number;
    homeLng: number;
  };
  lockComplianceStatus: string;
  lastLockReason: string | undefined;
  maskedLastObservedIp: string | undefined;
  lastObservedAsn: string | undefined;
  lastObservedLat: number | undefined;
  lastObservedLng: number | undefined;
  lastSessionCheckAt: number | undefined;
  updatedAt: number;
  imei?: string;
  androidId?: string;
  wifiMac?: string;
  wifiBssid?: string;
  wifiSsid?: string;
  pinnedExitIp?: string;
  lastObservedIp?: string;
  proxyEndpoint?: string;
}

export function formatAdminDeviceView(doc: any, includeSecrets = false): AdminDeviceView | null {
  if (!doc) return null;
  const base = {
    _id: String(doc._id),
    hubSlug: doc.hubSlug as string,
    idx: doc.idx as number,
    channelNumber: doc.channelNumber as number,
    deviceId: doc.deviceId as string,
    runtimeKind: doc.runtimeKind as AndroidRuntimeKind,
    powerState: doc.powerState as string,
    make: doc.make as string,
    model: doc.model as string,
    marketingName: doc.marketingName as string,
    buildFingerprint: doc.buildFingerprint as string,
    maskedImei: maskImei(doc.imei) ?? '***',
    mccMnc: doc.mccMnc as string,
    simOperatorName: doc.simOperatorName as string,
    modemSlot: doc.modemSlot as string,
    adbPort: doc.adbPort as number,
    widthPx: doc.widthPx as number,
    heightPx: doc.heightPx as number,
    dpi: doc.dpi as number,
    timezone: doc.timezone as string,
    locale: doc.locale as string,
    egressMode: doc.egressMode as AndroidEgressMode,
    ipLockPolicy: doc.ipLockPolicy as string,
    maskedPinnedExitIp: maskIpAddress(doc.pinnedExitIp),
    stickyIpCidr: doc.stickyIpCidr as string | undefined,
    expectedAsn: doc.expectedAsn as string | undefined,
    maskedProxyEndpoint: maskProxyEndpoint(doc.proxyEndpoint),
    geoLock: doc.geoLock as {
      hubSlug: string;
      state: string;
      latMin: number;
      latMax: number;
      lngMin: number;
      lngMax: number;
      homeLat: number;
      homeLng: number;
    },
    lockComplianceStatus: doc.lockComplianceStatus as string,
    lastLockReason: doc.lastLockReason as string | undefined,
    maskedLastObservedIp: maskIpAddress(doc.lastObservedIp),
    lastObservedAsn: doc.lastObservedAsn as string | undefined,
    lastObservedLat: doc.lastObservedLat as number | undefined,
    lastObservedLng: doc.lastObservedLng as number | undefined,
    lastSessionCheckAt: doc.lastSessionCheckAt as number | undefined,
    updatedAt: doc.updatedAt as number,
  };
  if (!includeSecrets) return base;
  return {
    ...base,
    imei: doc.imei as string,
    androidId: doc.androidId as string,
    wifiMac: doc.wifiMac as string,
    wifiBssid: doc.wifiBssid as string,
    wifiSsid: doc.wifiSsid as string,
    pinnedExitIp: doc.pinnedExitIp as string | undefined,
    lastObservedIp: doc.lastObservedIp as string | undefined,
    proxyEndpoint: doc.proxyEndpoint as string | undefined,
  };
}

export const androidDevicesHandlers = {
  async attachHubCharacterDevices(
    db: DatabaseWriter,
    args: {
      hubSlug: string;
      overwrite?: boolean;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const hub = await db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', args.hubSlug))
      .unique();
    if (!hub) throw new Error(`Hub not found: ${args.hubSlug}`);

    const [residents, existingDevices, esims, gmails] = await Promise.all([
      db
        .query('townsfolk')
        .withIndex('hub', (q) => q.eq('hubSlug', hub.slug))
        .collect(),
      db
        .query('characterDevices')
        .withIndex('character', (q) => q.eq('hubSlug', hub.slug))
        .collect(),
      db
        .query('characterEsims')
        .withIndex('character', (q) => q.eq('hubSlug', hub.slug))
        .collect(),
      db
        .query('characterGmails')
        .withIndex('character', (q) => q.eq('hubSlug', hub.slug))
        .collect(),
    ]);

    const devByIdx = new Map<number, any>(existingDevices.map((d) => [d.idx, d]));
    const esimByIdx = new Map<number, any>();
    for (const e of esims) {
      if (e.idx !== undefined && e.status !== 'retired' && e.status !== 'recycled') {
        esimByIdx.set(e.idx, e);
      }
    }
    const gmailByIdx = new Map<number, any>();
    for (const g of gmails) {
      if (g.idx !== undefined && g.warmupStatus !== 'retired') {
        gmailByIdx.set(g.idx, g);
      }
    }

    let created = 0;
    let updated = 0;

    for (const resident of residents) {
      const boundEsim = esimByIdx.get(resident.idx);
      const boundGmail = gmailByIdx.get(resident.idx);
      const spec = buildCharacterAndroidDeviceSpec({
        resident,
        hub,
        carrier: boundEsim?.carrier ?? resident.esimCarrier,
        modemSlot: boundEsim?.deviceId,
      });

      const current = devByIdx.get(resident.idx);
      if (!current) {
        await db.insert('characterDevices', {
          hubSlug: hub.slug,
          idx: resident.idx,
          channelNumber: spec.channelNumber,
          deviceId: spec.deviceId,
          runtimeKind: spec.runtimeKind,
          powerState: 'hibernated',
          make: spec.make,
          model: spec.model,
          marketingName: spec.marketingName,
          buildFingerprint: spec.buildFingerprint,
          imei: spec.imei,
          androidId: spec.androidId,
          wifiMac: spec.wifiMac,
          wifiBssid: spec.wifiBssid,
          wifiSsid: spec.wifiSsid,
          widthPx: spec.widthPx,
          heightPx: spec.heightPx,
          dpi: spec.dpi,
          mccMnc: spec.mccMnc,
          simOperatorName: spec.simOperatorName,
          modemSlot: spec.modemSlot,
          adbPort: spec.adbPort,
          timezone: spec.timezone,
          locale: spec.locale,
          egressMode: boundGmail?.proxyEndpoint ? 'socks5_tun2socks' : spec.egressMode,
          ipLockPolicy: spec.ipLockPolicy,
          expectedAsn: spec.expectedAsn,
          proxyEndpoint: boundGmail?.proxyEndpoint,
          geoLock: spec.geoLock,
          lockComplianceStatus: 'pending_egress',
          createdAt: nowMs,
          updatedAt: nowMs,
          updatedBy: args.actor ?? 'admin',
        });
        created++;
      } else if (args.overwrite) {
        await db.patch(current._id, {
          mccMnc: spec.mccMnc,
          simOperatorName: spec.simOperatorName,
          expectedAsn: spec.expectedAsn,
          modemSlot: boundEsim?.deviceId
            ? sanitizeSlotIdentifier(boundEsim.deviceId, current.modemSlot)
            : current.modemSlot,
          proxyEndpoint: boundGmail?.proxyEndpoint ?? current.proxyEndpoint,
          egressMode: boundGmail?.proxyEndpoint
            ? 'socks5_tun2socks'
            : current.egressMode,
          geoLock: spec.geoLock,
          updatedAt: nowMs,
          updatedBy: args.actor ?? 'admin',
        });
        updated++;
      }

      if (
        !resident.androidDeviceAttached ||
        resident.handsetModel !== spec.marketingName
      ) {
        await db.patch(resident._id, {
          androidDeviceAttached: true,
          handsetModel: spec.marketingName,
          profileUpdatedAt: nowMs,
          profileUpdatedBy: args.actor ?? 'admin',
        });
      }
    }

    await db.patch(hub._id, {
      deviceCount: residents.length,
    });

    await writeAudit(db, {
      action: 'devices.attach_hub',
      actor: args.actor ?? 'admin',
      hubSlug: hub.slug,
      details: {
        residentsAttached: residents.length,
        created,
        updated,
      },
      nowMs,
    });

    return {
      hubSlug: hub.slug,
      residentsAttached: residents.length,
      created,
      updated,
    };
  },

  async getAdminCharacterDevice(
    db: DatabaseReader,
    args: {
      channelNumber?: number;
      hubSlug?: string;
      idx?: number;
      includeSecrets?: boolean;
    },
  ) {
    const resident = await resolveResident(db, args);
    const hub = await db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', resident.hubSlug))
      .unique();
    if (!hub) throw new Error(`Hub not found: ${resident.hubSlug}`);

    const existing = await db
      .query('characterDevices')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .first();

    if (existing) {
      return {
        attached: true,
        channelNumber: existing.channelNumber as number,
        characterName: resident.name as string,
        device: formatAdminDeviceView(existing, Boolean(args.includeSecrets))!,
      };
    }

    const spec = buildCharacterAndroidDeviceSpec({
      resident,
      hub,
      carrier: resident.esimCarrier,
    });
    const transient = {
      _id: `transient:${spec.deviceId}`,
      ...spec,
      powerState: 'hibernated',
      lockComplianceStatus: 'pending_egress',
      updatedAt: resident.profileUpdatedAt ?? Date.now(),
    };
    return {
      attached: Boolean(resident.androidDeviceAttached),
      channelNumber: spec.channelNumber,
      characterName: resident.name as string,
      device: formatAdminDeviceView(transient, Boolean(args.includeSecrets))!,
    };
  },

  async configureCharacterDevice(
    db: DatabaseWriter,
    args: {
      channelNumber?: number;
      hubSlug?: string;
      idx?: number;
      runtimeKind?: string;
      egressMode?: string;
      pinnedExitIp?: string;
      stickyIpCidr?: string;
      expectedAsn?: string;
      proxyEndpoint?: string;
      modemSlot?: string;
      carrier?: string;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const resident = await resolveResident(db, args);
    const hub = await db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', resident.hubSlug))
      .unique();
    if (!hub) throw new Error(`Hub not found: ${resident.hubSlug}`);

    let existing = await db
      .query('characterDevices')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .first();

    if (!existing) {
      await androidDevicesHandlers.attachHubCharacterDevices(db, {
        hubSlug: resident.hubSlug,
        actor: args.actor ?? 'admin',
        nowMs,
      });
      existing = await db
        .query('characterDevices')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .first();
    }
    if (!existing) {
      throw new Error(`Failed to provision characterDevices row for ${resident.name}`);
    }

    const patch: Record<string, any> = {
      updatedAt: nowMs,
      updatedBy: args.actor ?? 'admin',
    };

    if (args.runtimeKind !== undefined) {
      const rt = args.runtimeKind.trim() as AndroidRuntimeKind;
      if (!ALLOWED_RUNTIMES.includes(rt)) {
        throw new Error(`Invalid runtimeKind "${args.runtimeKind}"`);
      }
      patch.runtimeKind = rt;
    }

    if (args.egressMode !== undefined) {
      const eg = args.egressMode.trim() as AndroidEgressMode;
      if (!ALLOWED_EGRESS.includes(eg)) {
        throw new Error(`Invalid egressMode "${args.egressMode}"`);
      }
      patch.egressMode = eg;
    }

    if (args.pinnedExitIp !== undefined) {
      const ipTrim = args.pinnedExitIp.trim();
      if (!ipTrim) {
        patch.pinnedExitIp = undefined;
      } else {
        if (!isPublicAssignableIpv4(ipTrim)) {
          throw new Error('pinnedExitIp must be a public, non-bogon IPv4 address (P8)');
        }
        patch.pinnedExitIp = ipTrim;
        if (!args.stickyIpCidr && !existing.stickyIpCidr) {
          patch.stickyIpCidr = deriveDefaultStickyCidr24(ipTrim);
        }
      }
    }

    if (args.stickyIpCidr !== undefined) {
      const cidrTrim = args.stickyIpCidr.trim();
      if (!cidrTrim) {
        patch.stickyIpCidr = undefined;
      } else {
        if (!isStrictPublicIpv4Cidr(cidrTrim)) {
          throw new Error('stickyIpCidr must be a valid public IPv4 CIDR (e.g. 174.196.42.0/24)');
        }
        patch.stickyIpCidr = cidrTrim;
      }
    }

    if (args.expectedAsn !== undefined) {
      const asnTrim = args.expectedAsn.trim().toUpperCase();
      if (!asnTrim) {
        patch.expectedAsn = undefined;
      } else {
        if (!/^AS\d{1,10}$/.test(asnTrim) || isDatacenterAsn(asnTrim)) {
          throw new Error(
            'expectedAsn must be a non-datacenter carrier/ISP AS<number> (e.g. AS21928, AS6167)',
          );
        }
        patch.expectedAsn = asnTrim;
      }
    }

    if (args.proxyEndpoint !== undefined) {
      const pTrim = args.proxyEndpoint.trim();
      if (!pTrim) {
        patch.proxyEndpoint = undefined;
      } else {
        if (!parseSocks5Endpoint(pTrim)) {
          throw new Error('proxyEndpoint must be a valid socks5://host:port URL');
        }
        patch.proxyEndpoint = pTrim;
      }
    }

    if (args.modemSlot !== undefined) {
      const mTrim = args.modemSlot.trim();
      if (mTrim) {
        patch.modemSlot = sanitizeSlotIdentifier(mTrim, existing.modemSlot);
      }
    }

    if (args.carrier !== undefined && args.carrier.trim()) {
      const tel = resolveCarrierTelephony(args.carrier);
      patch.mccMnc = tel.mccMnc;
      patch.simOperatorName = tel.operatorAlpha;
      if (args.expectedAsn === undefined && !existing.expectedAsn) {
        patch.expectedAsn = tel.defaultAsn;
      }
    }

    const boundGmails = await db
      .query('characterGmails')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .collect();
    const sealedGmail = boundGmails.find(
      (g) => g.signupState === 'sealed' && g.warmupStatus !== 'retired',
    );
    if (sealedGmail && sealedGmail.signupStickyCidr) {
      if (args.stickyIpCidr !== undefined && patch.stickyIpCidr !== sealedGmail.signupStickyCidr) {
        throw new Error(
          `Immutable Origin Seal: character handset stickyIpCidr is locked to Gmail signup origin ${sealedGmail.signupStickyCidr}`,
        );
      }
      if (
        args.pinnedExitIp !== undefined &&
        (!patch.pinnedExitIp || !ipv4MatchesCidr(patch.pinnedExitIp, sealedGmail.signupStickyCidr))
      ) {
        throw new Error(
          `Immutable Origin Seal: character handset pinnedExitIp must stay inside Gmail signup origin ${sealedGmail.signupStickyCidr}`,
        );
      }
      if (
        args.expectedAsn !== undefined &&
        sealedGmail.signupAsn &&
        patch.expectedAsn !== sealedGmail.signupAsn
      ) {
        throw new Error(
          `Immutable Origin Seal: character handset expectedAsn is locked to Gmail signup origin ${sealedGmail.signupAsn}`,
        );
      }
      const boundProxy = existing.proxyEndpoint ?? sealedGmail.proxyEndpoint;
      if (boundProxy && args.proxyEndpoint !== undefined && patch.proxyEndpoint !== boundProxy) {
        throw new Error(
          'Immutable Origin Seal: character handset proxyEndpoint is locked to Gmail signup tunnel',
        );
      }
    }

    // Fleet-wide IP, subnet, and proxy collision firewall (P8)
    const nextPinnedIp = patch.pinnedExitIp ?? existing.pinnedExitIp;
    const nextStickyCidr = patch.stickyIpCidr ?? existing.stickyIpCidr;
    const nextProxy = patch.proxyEndpoint ?? existing.proxyEndpoint;
    if (nextPinnedIp || nextStickyCidr || nextProxy) {
      const existingCh = existing.channelNumber as number;
      const allDevices = await db.query('characterDevices').collect();
      const peers = allDevices
        .filter((d) => d.channelNumber !== existingCh)
        .map((d) => ({
          channelNumber: d.channelNumber as number,
          homeAddress: undefined,
          pinnedExitIp: d.pinnedExitIp as string | undefined,
          stickyIpCidr: d.stickyIpCidr as string | undefined,
          proxyEndpoint: d.proxyEndpoint as string | undefined,
        }));
      const collision = checkFleetNetworkCollision({
        targetChannel: existingCh,
        targetHomeAddress: resident.homeName,
        pinnedExitIp: nextPinnedIp,
        stickyIpCidr: nextStickyCidr,
        proxyEndpoint: nextProxy,
        peers,
      });
      if (!collision.ok) {
        throw new Error(collision.reason);
      }
    }

    await db.patch(existing._id, patch);

    await writeAudit(db, {
      action: 'devices.configure',
      actor: args.actor ?? 'admin',
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: existing.channelNumber,
      characterName: resident.name,
      details: {
        deviceId: existing.deviceId,
        runtimeKind: patch.runtimeKind ?? existing.runtimeKind,
        egressMode: patch.egressMode ?? existing.egressMode,
        maskedPinnedExitIp: maskIpAddress(patch.pinnedExitIp ?? existing.pinnedExitIp),
        stickyIpCidr: patch.stickyIpCidr ?? existing.stickyIpCidr,
        expectedAsn: patch.expectedAsn ?? existing.expectedAsn,
      },
      nowMs,
    });

    const refreshed = await db
      .query('characterDevices')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .first();
    return formatAdminDeviceView(refreshed, false)!;
  },

  async recordDeviceSessionHeartbeat(
    db: DatabaseWriter,
    args: {
      channelNumber?: number;
      hubSlug?: string;
      idx?: number;
      deviceId: string;
      observedIp: string;
      observedAsn?: string;
      lat: number;
      lng: number;
      ipRegionState?: string;
      timezone?: string;
      powerState?: string;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const resident = await resolveResident(db, args);
    let deviceDoc = await db
      .query('characterDevices')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .first();

    if (!deviceDoc) {
      await androidDevicesHandlers.attachHubCharacterDevices(db, {
        hubSlug: resident.hubSlug,
        actor: args.actor ?? 'device-heartbeat',
        nowMs,
      });
      deviceDoc = await db
        .query('characterDevices')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .first();
    }
    if (!deviceDoc) {
      throw new Error(`Device record missing for ${resident.name}`);
    }

    let verdict = evaluateDeviceSessionGuard(
      {
        deviceId: deviceDoc.deviceId,
        pinnedExitIp: deviceDoc.pinnedExitIp,
        stickyIpCidr: deviceDoc.stickyIpCidr,
        expectedAsn: deviceDoc.expectedAsn,
        timezone: deviceDoc.timezone,
        geoLock: deviceDoc.geoLock as any,
      },
      {
        deviceId: args.deviceId,
        observedIp: args.observedIp,
        observedAsn: args.observedAsn,
        lat: args.lat,
        lng: args.lng,
        ipRegionState: args.ipRegionState,
        timezone: args.timezone,
      },
    );

    if (verdict.allowed) {
      const boundGmails = await db
        .query('characterGmails')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .collect();
      const sealedGmail = boundGmails.find(
        (g) => g.signupState === 'sealed' && g.warmupStatus !== 'retired',
      );
      if (sealedGmail && sealedGmail.signupStickyCidr && sealedGmail.signupDeviceId) {
        const originCheck = evaluateGmailOriginAccessGuard(
          {
            signupDeviceId: sealedGmail.signupDeviceId,
            signupHomeLat: sealedGmail.signupHomeLat ?? resident.homeLat,
            signupHomeLng: sealedGmail.signupHomeLng ?? resident.homeLng,
            signupHomeAddress: sealedGmail.signupHomeAddress ?? resident.homeName,
            signupHubSlug: sealedGmail.signupHubSlug ?? resident.hubSlug,
            signupCity: sealedGmail.signupCity ?? '',
            signupRegionState: sealedGmail.signupRegionState ?? 'NC',
            signupTimezone: sealedGmail.signupTimezone ?? 'America/New_York',
            signupExitIp: sealedGmail.signupExitIp ?? args.observedIp,
            signupStickyCidr: sealedGmail.signupStickyCidr,
            signupAsn: sealedGmail.signupAsn,
          },
          {
            deviceId: args.deviceId,
            observedIp: args.observedIp,
            observedAsn: args.observedAsn,
            ipRegionState: args.ipRegionState,
            timezone: args.timezone,
            lat: args.lat,
            lng: args.lng,
          },
        );
        if (!originCheck.allowed) {
          verdict = {
            allowed: false,
            status: originCheck.status,
            reason: originCheck.reason,
          };
        }
      }
    }

    const nextPowerState =
      verdict.allowed && args.powerState
        ? args.powerState
        : verdict.allowed
          ? deviceDoc.powerState
          : 'hibernated';

    await db.patch(deviceDoc._id, {
      pinnedExitIp: verdict.allowed
        ? verdict.autoPinExitIp ?? deviceDoc.pinnedExitIp
        : deviceDoc.pinnedExitIp,
      stickyIpCidr: verdict.allowed
        ? verdict.autoPinCidr ?? deviceDoc.stickyIpCidr
        : deviceDoc.stickyIpCidr,
      lockComplianceStatus: verdict.status,
      lastLockReason: verdict.reason,
      lastObservedIp: args.observedIp.trim(),
      lastObservedAsn: args.observedAsn?.trim() || deviceDoc.lastObservedAsn,
      lastObservedLat: args.lat,
      lastObservedLng: args.lng,
      lastSessionCheckAt: nowMs,
      powerState: nextPowerState,
      updatedAt: nowMs,
      updatedBy: args.actor ?? 'device-heartbeat',
    });

    await writeAudit(db, {
      action: 'devices.session_heartbeat',
      actor: args.actor ?? 'device-heartbeat',
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: deviceDoc.channelNumber,
      characterName: resident.name,
      details: {
        deviceId: args.deviceId,
        allowed: verdict.allowed,
        status: verdict.status,
        maskedObservedIp: maskIpAddress(args.observedIp),
        lat: Number(args.lat.toFixed(5)),
        lng: Number(args.lng.toFixed(5)),
      },
      nowMs,
    });

    return {
      allowed: verdict.allowed,
      status: verdict.status,
      reason: verdict.reason,
      channelNumber: deviceDoc.channelNumber as number,
      deviceId: deviceDoc.deviceId as string,
      maskedObservedIp: maskIpAddress(args.observedIp),
    };
  },

  async exportAdminDeviceBundle(
    db: DatabaseReader | DatabaseWriter,
    args: {
      channelNumber?: number;
      hubSlug?: string;
      idx?: number;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const resident = await resolveResident(db, args);
    const hub = await db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', resident.hubSlug))
      .unique();
    if (!hub) throw new Error(`Hub not found: ${resident.hubSlug}`);

    const [existing, charGmails] = await Promise.all([
      db
        .query('characterDevices')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .first(),
      db
        .query('characterGmails')
        .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .collect(),
    ]);
    const sealedGmail = charGmails.find(
      (g) => g.signupState === 'sealed' && g.warmupStatus !== 'retired',
    );

    const baseSpec = buildCharacterAndroidDeviceSpec({
      resident,
      hub,
      carrier: resident.esimCarrier,
    });
    const merged = existing ? { ...baseSpec, ...existing } : baseSpec;
    const simMin = easternMinute(nowMs);
    const liveFix =
      Array.isArray(hub.places) && Array.isArray(hub.legs)
        ? computeLiveGpsFix(resident, hub, simMin)
        : { lat: resident.homeLat, lng: resident.homeLng };

    const bundle = buildRedroidInstanceBundle({
      device: merged as any,
      liveLat: liveFix.lat,
      liveLng: liveFix.lng,
    });

    if (typeof (db as any).insert === 'function') {
      await writeAudit(db as DatabaseWriter, {
        action: 'devices.export_bundle',
        actor: args.actor ?? 'admin',
        hubSlug: resident.hubSlug,
        idx: resident.idx,
        channelNumber: merged.channelNumber as number,
        characterName: resident.name as string,
        details: {
          deviceId: merged.deviceId,
          includeSecrets: true,
          egressMode: merged.egressMode,
        },
        nowMs,
      });
    }

    const gmailOriginSeal =
      sealedGmail && sealedGmail.signupStickyCidr && sealedGmail.signupDeviceId
        ? {
            channelNumber: merged.channelNumber as number,
            characterName: resident.name as string,
            email: sealedGmail.email as string,
            signupState: 'sealed' as const,
            signupDeviceId: sealedGmail.signupDeviceId as string,
            signupHomeAddress:
              (sealedGmail.signupHomeAddress as string | undefined) ?? resident.homeName,
            signupHomeLat: (sealedGmail.signupHomeLat as number | undefined) ?? resident.homeLat,
            signupHomeLng: (sealedGmail.signupHomeLng as number | undefined) ?? resident.homeLng,
            signupHubSlug: (sealedGmail.signupHubSlug as string | undefined) ?? resident.hubSlug,
            signupRegionState:
              (sealedGmail.signupRegionState as string | undefined) ??
              (hub.state === 'SC' ? 'SC' : 'NC'),
            signupTimezone:
              (sealedGmail.signupTimezone as string | undefined) ?? 'America/New_York',
            signupStickyCidr: sealedGmail.signupStickyCidr as string,
            maskedSignupExitIp: maskIpAddress(sealedGmail.signupExitIp as string | undefined),
            signupAsn: sealedGmail.signupAsn as string | undefined,
          }
        : null;

    return {
      channelNumber: merged.channelNumber as number,
      characterName: resident.name as string,
      deviceId: merged.deviceId as string,
      instanceDirName: bundle.instanceDirName,
      liveLat: liveFix.lat,
      liveLng: liveFix.lng,
      device: formatAdminDeviceView(existing ?? { _id: `transient:${merged.deviceId}`, ...merged, powerState: 'hibernated', lockComplianceStatus: 'pending_egress', updatedAt: nowMs }, true)!,
      gmailOriginSeal,
      files: bundle.files,
    };
  },

  async setDevicePowerState(
    db: DatabaseWriter,
    args: {
      channelNumber?: number;
      hubSlug?: string;
      idx?: number;
      powerState: string;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const state = args.powerState.trim().toLowerCase();
    if (state !== 'booted' && state !== 'hibernated' && state !== 'offline') {
      throw new Error('powerState must be booted, hibernated, or offline');
    }
    const resident = await resolveResident(db, args);
    const dev = await db
      .query('characterDevices')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .first();
    if (!dev) throw new Error(`Device not provisioned for ${resident.name}`);
    if (state === 'booted' && dev.lockComplianceStatus !== 'verified_locked') {
      throw new Error(
        `Cannot mark ${dev.deviceId} booted while lockComplianceStatus is ${dev.lockComplianceStatus}`,
      );
    }
    await db.patch(dev._id, {
      powerState: state,
      updatedAt: nowMs,
      updatedBy: args.actor ?? 'spark-orchestrator',
    });
    await writeAudit(db, {
      action: 'devices.power_state',
      actor: args.actor ?? 'spark-orchestrator',
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: dev.channelNumber,
      characterName: resident.name,
      details: { deviceId: dev.deviceId, powerState: state },
      nowMs,
    });
    return {
      channelNumber: dev.channelNumber as number,
      deviceId: dev.deviceId as string,
      powerState: state,
    };
  },
};

/* ==================== CONVEX QUERIES, MUTATIONS, & ACTIONS ==================== */

export const getAdminCharacterDevice = query({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    includeSecrets: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return androidDevicesHandlers.getAdminCharacterDevice(ctx.db, args);
  },
});

export const configureCharacterDevice = mutation({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    runtimeKind: v.optional(v.string()),
    egressMode: v.optional(v.string()),
    pinnedExitIp: v.optional(v.string()),
    stickyIpCidr: v.optional(v.string()),
    expectedAsn: v.optional(v.string()),
    proxyEndpoint: v.optional(v.string()),
    modemSlot: v.optional(v.string()),
    carrier: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return androidDevicesHandlers.configureCharacterDevice(ctx.db, {
      ...args,
      actor: 'admin',
    });
  },
});

export const recordDeviceSessionHeartbeat = mutation({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    deviceId: v.string(),
    observedIp: v.string(),
    observedAsn: v.optional(v.string()),
    lat: v.number(),
    lng: v.number(),
    ipRegionState: v.optional(v.string()),
    timezone: v.optional(v.string()),
    powerState: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return androidDevicesHandlers.recordDeviceSessionHeartbeat(ctx.db, {
      ...args,
      actor: 'device-heartbeat',
    });
  },
});

export const exportAdminDeviceBundle = mutation({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return androidDevicesHandlers.exportAdminDeviceBundle(ctx.db, {
      ...args,
      actor: 'admin',
    });
  },
});

export const setDevicePowerState = mutation({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    powerState: v.string(),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return androidDevicesHandlers.setDevicePowerState(ctx.db, {
      ...args,
      actor: 'spark-orchestrator',
    });
  },
});

export const attachHubCharacterDevices = mutation({
  args: {
    token: v.string(),
    hubSlug: v.string(),
    overwrite: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return androidDevicesHandlers.attachHubCharacterDevices(ctx.db, {
      hubSlug: args.hubSlug,
      overwrite: args.overwrite,
      actor: 'admin',
    });
  },
});

export const attachAllCharacterDevices = action({
  args: {
    token: v.string(),
    overwrite: v.optional(v.boolean()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{
    hubsProcessed: number;
    residentsAttached: number;
    created: number;
    updated: number;
  }> => {
    requireAdminToken(args.token);
    const overview: { byHub: Array<{ slug: string }> } = await ctx.runQuery(
      api.geo.admin.overview,
      { token: args.token },
    );
    let residentsAttached = 0;
    let created = 0;
    let updated = 0;

    for (const h of overview.byHub) {
      const res: { residentsAttached: number; created: number; updated: number } =
        await ctx.runMutation(api.geo.androidDevices.attachHubCharacterDevices, {
          token: args.token,
          hubSlug: h.slug,
          overwrite: args.overwrite,
        });
      residentsAttached += res.residentsAttached;
      created += res.created;
      updated += res.updated;
    }

    return {
      hubsProcessed: overview.byHub.length,
      residentsAttached,
      created,
      updated,
    };
  },
});

export const getCharacterDeviceLockInternal = internalQuery({
  args: {
    hubSlug: v.string(),
    idx: v.number(),
  },
  handler: async (ctx, args) => {
    const dev = await ctx.db
      .query('characterDevices')
      .withIndex('character', (q) => q.eq('hubSlug', args.hubSlug).eq('idx', args.idx))
      .first();
    if (!dev) return null;
    return {
      deviceId: dev.deviceId,
      lockComplianceStatus: dev.lockComplianceStatus,
      lastLockReason: dev.lastLockReason,
      proxyEndpoint: dev.proxyEndpoint,
      pinnedExitIp: dev.pinnedExitIp,
      stickyIpCidr: dev.stickyIpCidr,
      egressMode: dev.egressMode,
    };
  },
});

export const recordDeviceSessionHeartbeatInternal = internalMutation({
  args: {
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    deviceId: v.string(),
    observedIp: v.string(),
    observedAsn: v.optional(v.string()),
    lat: v.number(),
    lng: v.number(),
    ipRegionState: v.optional(v.string()),
    timezone: v.optional(v.string()),
    powerState: v.optional(v.string()),
    actor: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return androidDevicesHandlers.recordDeviceSessionHeartbeat(ctx.db, {
      ...args,
      actor: args.actor ?? 'socks5-exit-probe',
    });
  },
});
