import { v } from 'convex/values';
import {
  internalMutation,
  internalQuery,
  query,
  type DatabaseReader,
  type DatabaseWriter,
} from '../_generated/server';
import { adminHandlers, requireAdminToken, resolveResident, writeAudit } from './admin';
import { androidDevicesHandlers } from './androidDevices';
import {
  buildCharacterAndroidDeviceSpec,
  maskIpAddress,
  maskProxyEndpoint,
  parseSocks5Endpoint,
} from './androidDevicesLogic';
import { checkFleetNetworkCollision } from './fleetCollisionLogic';
import {
  buildCharacterGmailSignupProfile,
  evaluateHomeSignupPreflight,
  type CharacterGmailSignupProfile,
} from './gmailSignupLogic';
import { maskBssid, maskPhone } from './identityVault';
import { roundCoord, toE7 } from './locationHistoryLogic';

type CharacterLocator = {
  channelNumber?: number;
  hubSlug?: string;
  idx?: number;
};

async function ensureCharacterDeviceDoc(
  db: DatabaseWriter,
  resident: any,
  actor: string,
  nowMs: number,
) {
  let dev = await db
    .query('characterDevices')
    .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
    .first();
  if (!dev) {
    await androidDevicesHandlers.attachHubCharacterDevices(db, {
      hubSlug: resident.hubSlug,
      actor,
      nowMs,
    });
    dev = await db
      .query('characterDevices')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .first();
  }
  if (!dev) {
    throw new Error(`Android device record missing for ${resident.name}`);
  }
  return dev;
}

async function loadCharacterSignupContext(db: DatabaseReader, args: CharacterLocator) {
  const resident = await resolveResident(db, args);
  const hub = await db
    .query('hubs')
    .withIndex('slug', (q) => q.eq('slug', resident.hubSlug))
    .unique();
  if (!hub) throw new Error(`Hub not found: ${resident.hubSlug}`);

  const [deviceDoc, esims, gmails] = await Promise.all([
    db
      .query('characterDevices')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .first(),
    db
      .query('characterEsims')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .collect(),
    db
      .query('characterGmails')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .collect(),
  ]);

  const activeEsim = esims.find(
    (e) => e.status !== 'unassigned' && e.status !== 'retired' && e.status !== 'recycled',
  );
  const activeGmail = gmails.find(
    (g) => g.warmupStatus !== 'unassigned' && g.warmupStatus !== 'retired',
  );
  const alreadySealed = gmails.find((g) => g.signupState === 'sealed');

  const fallbackSpec = buildCharacterAndroidDeviceSpec({
    resident,
    hub,
    carrier: activeEsim?.carrier ?? resident.esimCarrier,
    modemSlot: activeEsim?.deviceId,
  });
  const dev = deviceDoc ?? fallbackSpec;

  const profile: CharacterGmailSignupProfile = buildCharacterGmailSignupProfile({
    resident,
    hub,
    device: {
      deviceId: dev.deviceId,
      marketingName: dev.marketingName,
      wifiSsid: dev.wifiSsid,
      wifiBssid: dev.wifiBssid,
    },
    esimPhone: activeEsim?.phoneNumber,
  });

  return {
    resident,
    hub,
    deviceDoc,
    dev,
    activeEsim,
    activeGmail,
    alreadySealed,
    profile,
  };
}

function sanitizeSignupProfileForClient(
  profile: CharacterGmailSignupProfile,
  includeSecrets: boolean,
) {
  return {
    ...profile,
    wifiSsid: includeSecrets ? profile.wifiSsid : undefined,
    wifiBssid: includeSecrets ? profile.wifiBssid : undefined,
    maskedWifiBssid: maskBssid(profile.wifiBssid),
    recoveryPhone: includeSecrets ? profile.recoveryPhone : undefined,
    maskedRecoveryPhone: maskPhone(profile.recoveryPhone),
  };
}

export const gmailSignupHandlers = {
  async getGmailSignupPlan(
    db: DatabaseReader,
    args: CharacterLocator & { includeSecrets?: boolean },
  ) {
    const includeSecrets = Boolean(args.includeSecrets);
    const { deviceDoc, dev, activeGmail, profile } = await loadCharacterSignupContext(db, args);

    const prepared = deviceDoc?.homeSignupPreparedAt
      ? {
          preparedAt: deviceDoc.homeSignupPreparedAt as number,
          signupLat: (deviceDoc.homeSignupLat as number | undefined) ?? profile.signupLat,
          signupLng: (deviceDoc.homeSignupLng as number | undefined) ?? profile.signupLng,
          stickyIpCidr: deviceDoc.homeSignupStickyCidr as string | undefined,
          maskedExitIp: maskIpAddress(deviceDoc.homeSignupExitIp as string | undefined),
          asn: deviceDoc.homeSignupAsn as string | undefined,
          maskedProxyEndpoint: maskProxyEndpoint(deviceDoc.proxyEndpoint as string | undefined),
          ...(includeSecrets
            ? {
                exitIp: deviceDoc.homeSignupExitIp as string | undefined,
                proxyEndpoint: deviceDoc.proxyEndpoint as string | undefined,
              }
            : {}),
        }
      : null;

    const sealed =
      activeGmail?.signupState === 'sealed'
        ? {
            email: activeGmail.email as string,
            signupState: 'sealed' as const,
            signupDeviceId: activeGmail.signupDeviceId as string,
            signupHomeAddress: activeGmail.signupHomeAddress as string,
            signupHomeLat: activeGmail.signupHomeLat as number,
            signupHomeLng: activeGmail.signupHomeLng as number,
            signupHubSlug: activeGmail.signupHubSlug as string,
            signupCity: activeGmail.signupCity as string,
            signupRegionState: activeGmail.signupRegionState as string,
            signupTimezone: activeGmail.signupTimezone as string,
            signupStickyCidr: activeGmail.signupStickyCidr as string,
            maskedSignupExitIp: maskIpAddress(activeGmail.signupExitIp as string | undefined),
            signupAsn: activeGmail.signupAsn as string | undefined,
            signupCompletedAt: activeGmail.signupCompletedAt as number | undefined,
            ...(includeSecrets
              ? { signupExitIp: activeGmail.signupExitIp as string | undefined }
              : {}),
          }
        : null;

    return {
      channelNumber: profile.channelNumber,
      characterName: profile.characterName,
      profile: sanitizeSignupProfileForClient(profile, includeSecrets),
      deviceLock: {
        deviceId: dev.deviceId as string,
        runtimeKind: dev.runtimeKind as string,
        egressMode: dev.egressMode as string,
        lockComplianceStatus:
          (deviceDoc?.lockComplianceStatus as string | undefined) ?? 'pending_egress',
        stickyIpCidr: deviceDoc?.stickyIpCidr as string | undefined,
        maskedPinnedExitIp: maskIpAddress(deviceDoc?.pinnedExitIp as string | undefined),
        expectedAsn: dev.expectedAsn as string | undefined,
        maskedProxyEndpoint: maskProxyEndpoint(deviceDoc?.proxyEndpoint as string | undefined),
        ...(includeSecrets
          ? { proxyEndpoint: deviceDoc?.proxyEndpoint as string | undefined }
          : {}),
      },
      prepared,
      sealed,
    };
  },

  async prepareHomeGmailSignup(
    db: DatabaseWriter,
    args: CharacterLocator & {
      proxyEndpoint?: string;
      observedIp: string;
      observedAsn?: string;
      ipRegionState?: string;
      timezone?: string;
      lat?: number;
      lng?: number;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const { resident, hub, alreadySealed, profile: signupProfile } =
      await loadCharacterSignupContext(db, args);

    if (alreadySealed) {
      throw new Error(
        `Immutable Origin Seal: ${resident.name} already has a home-sealed Gmail (${alreadySealed.email} on ${alreadySealed.signupStickyCidr})`,
      );
    }

    const dev = await ensureCharacterDeviceDoc(db, resident, args.actor ?? 'gmail-signup', nowMs);

    let resolvedProxy = dev.proxyEndpoint as string | undefined;
    if (args.proxyEndpoint !== undefined) {
      const pTrim = args.proxyEndpoint.trim();
      if (pTrim) {
        if (!parseSocks5Endpoint(pTrim)) {
          throw new Error('proxyEndpoint must be a valid socks5://host:port URL');
        }
        resolvedProxy = pTrim;
      } else {
        resolvedProxy = undefined;
      }
    }

    const hasLiveBootedCoords =
      dev.powerState === 'booted' &&
      typeof dev.lastObservedLat === 'number' &&
      typeof dev.lastObservedLng === 'number';

    const probeLat =
      args.lat !== undefined
        ? args.lat
        : hasLiveBootedCoords
          ? (dev.lastObservedLat as number)
          : signupProfile.signupLat;
    const probeLng =
      args.lng !== undefined
        ? args.lng
        : hasLiveBootedCoords
          ? (dev.lastObservedLng as number)
          : signupProfile.signupLng;

    const isAsnAlreadyLocked = Boolean(
      dev.stickyIpCidr || dev.pinnedExitIp || dev.homeSignupPreparedAt,
    );
    const verdict = evaluateHomeSignupPreflight(
      {
        deviceId: dev.deviceId,
        hubSlug: hub.slug,
        city: hub.city,
        state: signupProfile.state,
        homeAddress: signupProfile.homeAddress,
        homeLat: resident.homeLat,
        homeLng: resident.homeLng,
        timezone: dev.timezone || 'America/New_York',
        pinnedExitIp: dev.pinnedExitIp,
        stickyIpCidr: dev.stickyIpCidr,
        expectedAsn: isAsnAlreadyLocked ? dev.expectedAsn : undefined,
      },
      {
        deviceId: dev.deviceId,
        observedIp: args.observedIp,
        observedAsn: args.observedAsn,
        ipRegionState: args.ipRegionState,
        timezone: args.timezone ?? 'America/New_York',
        lat: probeLat,
        lng: probeLng,
      },
    );

    if (!verdict.allowed || !verdict.sealedOrigin) {
      await db.patch(dev._id, {
        lockComplianceStatus: verdict.status,
        lastLockReason: verdict.reason,
        lastObservedIp: args.observedIp.trim(),
        lastObservedAsn: args.observedAsn?.trim().toUpperCase() || dev.lastObservedAsn,
        lastObservedLat: roundCoord(probeLat),
        lastObservedLng: roundCoord(probeLng),
        lastSessionCheckAt: nowMs,
        updatedAt: nowMs,
        updatedBy: args.actor ?? 'gmail-signup',
      });
      throw new Error(`Home Gmail signup preflight blocked (${verdict.status}): ${verdict.reason}`);
    }

    const origin = verdict.sealedOrigin;

    // Fleet-wide IP/subnet/proxy collision firewall (P8)
    const allDevices = await db.query('characterDevices').collect();
    const collision = checkFleetNetworkCollision({
      targetChannel: signupProfile.channelNumber,
      targetHomeAddress: signupProfile.homeAddress,
      pinnedExitIp: dev.pinnedExitIp ?? origin.signupExitIp,
      stickyIpCidr: origin.signupStickyCidr,
      proxyEndpoint: resolvedProxy,
      peers: allDevices
        .filter((d) => d.channelNumber !== signupProfile.channelNumber)
        .map((d) => ({
          channelNumber: d.channelNumber as number,
          pinnedExitIp: d.pinnedExitIp as string | undefined,
          stickyIpCidr: d.stickyIpCidr as string | undefined,
          proxyEndpoint: d.proxyEndpoint as string | undefined,
        })),
    });
    if (!collision.ok) {
      throw new Error(collision.reason);
    }

    await db.patch(dev._id, {
      egressMode: resolvedProxy ? 'socks5_tun2socks' : dev.egressMode,
      proxyEndpoint: resolvedProxy,
      pinnedExitIp: dev.pinnedExitIp ?? origin.signupExitIp,
      stickyIpCidr: origin.signupStickyCidr,
      expectedAsn: origin.signupAsn ?? dev.expectedAsn,
      lockComplianceStatus: 'verified_locked',
      lastLockReason: verdict.reason,
      lastObservedIp: origin.signupExitIp,
      lastObservedAsn: origin.signupAsn ?? dev.lastObservedAsn,
      lastObservedLat: roundCoord(probeLat),
      lastObservedLng: roundCoord(probeLng),
      lastSessionCheckAt: nowMs,
      homeSignupPreparedAt: nowMs,
      homeSignupLat: roundCoord(probeLat),
      homeSignupLng: roundCoord(probeLng),
      homeSignupStickyCidr: origin.signupStickyCidr,
      homeSignupExitIp: origin.signupExitIp,
      homeSignupAsn: origin.signupAsn,
      updatedAt: nowMs,
      updatedBy: args.actor ?? 'gmail-signup',
    });

    await db.insert('characterLocationHistory', {
      hubSlug: hub.slug,
      idx: resident.idx,
      channelNumber: signupProfile.channelNumber,
      timestampMs: nowMs,
      lat: roundCoord(probeLat),
      lng: roundCoord(probeLng),
      latE7: toE7(probeLat),
      lngE7: toE7(probeLng),
      accuracyM: 4.5,
      speedMps: 0,
      bearingDeg: 0,
      placeName: resident.homeName,
      address: signupProfile.homeAddress,
      semanticType: 'TYPE_HOME',
      activityType: 'STILL',
      source: 'home_gmail_signup',
      deviceId: dev.deviceId,
      createdAt: nowMs,
    });

    await db.patch(resident._id, {
      locationHistoryAttached: true,
      lastGpsLat: roundCoord(probeLat),
      lastGpsLng: roundCoord(probeLng),
      lastGpsPlace: resident.homeName,
      lastGpsAt: nowMs,
    });

    await writeAudit(db, {
      action: 'gmail_signup.prepare_home',
      actor: args.actor ?? 'admin',
      hubSlug: hub.slug,
      idx: resident.idx,
      channelNumber: signupProfile.channelNumber,
      characterName: resident.name,
      details: {
        deviceId: dev.deviceId,
        homeAddress: signupProfile.homeAddress,
        lat: roundCoord(probeLat),
        lng: roundCoord(probeLng),
        distanceFromHomeM: verdict.distanceFromHomeM,
        stickyIpCidr: origin.signupStickyCidr,
        maskedExitIp: maskIpAddress(origin.signupExitIp),
        asn: origin.signupAsn,
      },
      nowMs,
    });

    return {
      ok: true,
      allowed: true,
      channelNumber: signupProfile.channelNumber,
      characterName: resident.name,
      deviceId: dev.deviceId as string,
      stickyIpCidr: origin.signupStickyCidr,
      maskedExitIp: maskIpAddress(origin.signupExitIp),
      asn: origin.signupAsn,
      signupLat: roundCoord(probeLat),
      signupLng: roundCoord(probeLng),
      distanceFromHomeM: verdict.distanceFromHomeM,
      profile: sanitizeSignupProfileForClient(signupProfile, false),
    };
  },

  async sealHomeGmailSignup(
    db: DatabaseWriter,
    args: CharacterLocator & {
      email: string;
      password?: string;
      appPassword?: string;
      totpSecret?: string;
      recoveryEmail?: string;
      recoveryPhone?: string;
      oauthRefreshToken?: string;
      proxyEndpoint?: string;
      observedIp: string;
      observedAsn?: string;
      ipRegionState?: string;
      timezone?: string;
      lat?: number;
      lng?: number;
      notes?: string;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const { resident, hub, alreadySealed, profile: signupProfile } =
      await loadCharacterSignupContext(db, args);

    if (alreadySealed) {
      throw new Error(
        `Immutable Origin Seal: ${resident.name} already has a home-sealed Gmail (${alreadySealed.email} on ${alreadySealed.signupStickyCidr})`,
      );
    }

    const dev = await ensureCharacterDeviceDoc(db, resident, args.actor ?? 'gmail-signup', nowMs);
    if (!dev.homeSignupPreparedAt || !dev.homeSignupStickyCidr) {
      throw new Error(
        `Prepare & lock ${resident.name}'s home origin first before sealing a newly signed-up Gmail account`,
      );
    }

    const probeLat =
      args.lat !== undefined
        ? args.lat
        : ((dev.lastObservedLat as number | undefined) ??
          (dev.homeSignupLat as number | undefined) ??
          signupProfile.signupLat);
    const probeLng =
      args.lng !== undefined
        ? args.lng
        : ((dev.lastObservedLng as number | undefined) ??
          (dev.homeSignupLng as number | undefined) ??
          signupProfile.signupLng);

    const verdict = evaluateHomeSignupPreflight(
      {
        deviceId: dev.deviceId,
        hubSlug: hub.slug,
        city: hub.city,
        state: signupProfile.state,
        homeAddress: signupProfile.homeAddress,
        homeLat: resident.homeLat,
        homeLng: resident.homeLng,
        timezone: dev.timezone || 'America/New_York',
        stickyIpCidr: dev.homeSignupStickyCidr,
        expectedAsn: dev.homeSignupAsn ?? dev.expectedAsn,
      },
      {
        deviceId: dev.deviceId,
        observedIp: args.observedIp,
        observedAsn: args.observedAsn,
        ipRegionState: args.ipRegionState,
        timezone: args.timezone ?? 'America/New_York',
        lat: probeLat,
        lng: probeLng,
      },
    );

    if (!verdict.allowed || !verdict.sealedOrigin) {
      throw new Error(`Cannot seal Gmail signup (${verdict.status}): ${verdict.reason}`);
    }

    const resolvedProxy =
      args.proxyEndpoint !== undefined
        ? args.proxyEndpoint.trim() || undefined
        : (dev.proxyEndpoint as string | undefined);

    const connected = await adminHandlers.connectGmail(db, {
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      email: args.email,
      password: args.password,
      appPassword: args.appPassword,
      totpSecret: args.totpSecret,
      recoveryEmail: args.recoveryEmail,
      recoveryPhone: args.recoveryPhone,
      oauthRefreshToken: args.oauthRefreshToken,
      warmupStatus: 'warming',
      proxyEndpoint: resolvedProxy,
      deviceId: dev.deviceId,
      notes: args.notes ?? `Home-sealed at ${signupProfile.homeAddress}`,
      actor: args.actor ?? 'gmail-signup',
      nowMs,
    });

    const gmailRows = await db
      .query('characterGmails')
      .withIndex('character', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .collect();
    const targetRow = gmailRows.find((g) => String(g._id) === connected.gmail._id) ?? gmailRows[0];
    if (!targetRow) {
      throw new Error('Failed to locate connected characterGmails row during origin seal');
    }

    const origin = verdict.sealedOrigin;
    await db.patch(targetRow._id, {
      signupState: 'sealed',
      signupHomeLat: origin.signupHomeLat,
      signupHomeLng: origin.signupHomeLng,
      signupHomeAddress: origin.signupHomeAddress,
      signupHubSlug: origin.signupHubSlug,
      signupCity: origin.signupCity,
      signupRegionState: origin.signupRegionState,
      signupTimezone: origin.signupTimezone,
      signupExitIp: origin.signupExitIp,
      signupStickyCidr: origin.signupStickyCidr,
      signupAsn: origin.signupAsn,
      signupDeviceId: origin.signupDeviceId,
      signupCompletedAt: nowMs,
      updatedAt: nowMs,
      updatedBy: args.actor ?? 'gmail-signup',
    });

    await writeAudit(db, {
      action: 'gmail_signup.seal_home',
      actor: args.actor ?? 'admin',
      hubSlug: hub.slug,
      idx: resident.idx,
      channelNumber: signupProfile.channelNumber,
      characterName: resident.name,
      details: {
        email: connected.gmail.email,
        deviceId: origin.signupDeviceId,
        homeAddress: origin.signupHomeAddress,
        signupStickyCidr: origin.signupStickyCidr,
        maskedSignupExitIp: maskIpAddress(origin.signupExitIp),
        signupAsn: origin.signupAsn,
      },
      nowMs,
    });

    const refreshedConn = await adminHandlers.getCharacterConnection(db, {
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      includeSecrets: false,
    });

    return {
      ok: true,
      channelNumber: signupProfile.channelNumber,
      characterName: resident.name,
      gmail: refreshedConn.gmail!,
    };
  },
};

/* ==================== CONVEX QUERIES & INTERNAL MUTATIONS ==================== */

export const getAdminGmailSignupPlan = query({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    includeSecrets: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return gmailSignupHandlers.getGmailSignupPlan(ctx.db, args);
  },
});

export const getGmailSignupContextInternal = internalQuery({
  args: {
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return gmailSignupHandlers.getGmailSignupPlan(ctx.db, {
      ...args,
      includeSecrets: true,
    });
  },
});

export const prepareHomeGmailSignupInternal = internalMutation({
  args: {
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    proxyEndpoint: v.optional(v.string()),
    observedIp: v.string(),
    observedAsn: v.optional(v.string()),
    ipRegionState: v.optional(v.string()),
    timezone: v.optional(v.string()),
    lat: v.optional(v.number()),
    lng: v.optional(v.number()),
    actor: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return gmailSignupHandlers.prepareHomeGmailSignup(ctx.db, args);
  },
});

export const sealHomeGmailSignupInternal = internalMutation({
  args: {
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    email: v.string(),
    password: v.optional(v.string()),
    appPassword: v.optional(v.string()),
    totpSecret: v.optional(v.string()),
    recoveryEmail: v.optional(v.string()),
    recoveryPhone: v.optional(v.string()),
    oauthRefreshToken: v.optional(v.string()),
    proxyEndpoint: v.optional(v.string()),
    observedIp: v.string(),
    observedAsn: v.optional(v.string()),
    ipRegionState: v.optional(v.string()),
    timezone: v.optional(v.string()),
    lat: v.optional(v.number()),
    lng: v.optional(v.number()),
    notes: v.optional(v.string()),
    actor: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return gmailSignupHandlers.sealHomeGmailSignup(ctx.db, args);
  },
});
