import { defineTable } from 'convex/server';
import { v } from 'convex/values';

/**
 * AI Town · Carolinas - Living Simulation & Truman-Show TV Schema.
 */

export const geoPlace = v.object({
  id: v.string(),
  name: v.string(),
  kind: v.string(),
  label: v.optional(v.string()),
  address: v.string(),
  lat: v.number(),
  lng: v.number(),
  osm: v.optional(v.string()),
  distanceFromOffice: v.optional(v.number()),
});

export const geoLeg = v.object({
  from: v.number(),
  to: v.number(),
  distanceM: v.number(),
  durationS: v.number(),
  shape: v.array(v.array(v.number())),
});

export const geoStop = v.object({
  name: v.string(),
  lat: v.number(),
  lng: v.number(),
});

/** One entry in a resident's day: where they are and when (minutes after town midnight). */
export const geoDayStop = v.object({
  placeId: v.string(),
  placeName: v.string(),
  kind: v.string(),
  arrive: v.number(),
  depart: v.number(),
  leg: v.number(),
  reverse: v.optional(v.boolean()),
  activity: v.optional(v.string()),
});

export const geoTables = {
  hubs: defineTable({
    slug: v.string(),
    order: v.number(),
    name: v.string(),
    city: v.string(),
    state: v.string(),
    region: v.string(),
    street: v.string(),
    postal: v.string(),
    address: v.string(),
    lat: v.number(),
    lng: v.number(),
    blurb: v.string(),
    displayName: v.string(),
    home: v.object({ lat: v.number(), lng: v.number(), name: v.string() }),
    places: v.array(geoPlace),
    stops: v.array(geoStop),
    legs: v.array(geoLeg),
    agentCount: v.number(),
    locationHistoryCount: v.optional(v.number()),
    calendarCount: v.optional(v.number()),
    deviceCount: v.optional(v.number()),
    /** Total metres of the canonical walking loop. */
    loopMeters: v.number(),
  }).index('slug', ['slug']),

  townsfolk: defineTable({
    hubSlug: v.string(),
    hubName: v.string(),
    idx: v.number(),
    channelNumber: v.optional(v.number()),
    name: v.string(),
    age: v.number(),
    role: v.string(),
    workplace: v.string(),
    bio: v.string(),
    traits: v.array(v.string()),
    color: v.string(),
    avatar: v.string(),
    day: v.array(geoDayStop),
    weekendDay: v.optional(v.array(geoDayStop)),
    /** The place/address they live and sleep. */
    homeName: v.string(),
    homeLat: v.number(),
    homeLng: v.number(),
    archetype: v.optional(v.string()),
    showTitle: v.optional(v.string()),
    currentGoal: v.optional(v.string()),
    /** Real ms timestamp of the last goal change (B2 churn cap: ≤1/day). */
    currentGoalSince: v.optional(v.number()),
    favoritePlaceId: v.optional(v.string()),
    favoritePlaceName: v.optional(v.string()),
    /**
     * The consequence engine: a due arc or storyline beat parks this resident at
     * its venue for a window. Optional and additive, so existing rows stay valid
     * and no migration is needed. `statusAt` reads it; `geo/intent.ts` writes it.
     * It expires on its own (the window is absolute town minutes), so a stale row
     * is ignored rather than needing a sweep.
     */
    currentIntent: v.optional(
      v.object({
        kind: v.string(),
        placeName: v.string(),
        placeId: v.optional(v.string()),
        placeKind: v.optional(v.string()),
        reason: v.string(),
        sourceId: v.string(),
        fromSimMinute: v.number(),
        untilSimMinute: v.number(),
        createdAt: v.number(),
      }),
    ),
    householdNote: v.optional(v.string()),
    createdAt: v.number(),

    /* ---- admin-managed real-world identity ---------------------------------- */
    contactEmail: v.optional(v.string()),
    phone: v.optional(v.string()),
    googleEmail: v.optional(v.string()),
    googleAttached: v.optional(v.boolean()),
    locationHistoryAttached: v.optional(v.boolean()),
    lastGpsLat: v.optional(v.number()),
    lastGpsLng: v.optional(v.number()),
    lastGpsPlace: v.optional(v.string()),
    lastGpsAt: v.optional(v.number()),
    esimAttached: v.optional(v.boolean()),
    esimCarrier: v.optional(v.string()),
    esimMaskedPhone: v.optional(v.string()),
    androidDeviceAttached: v.optional(v.boolean()),
    handsetModel: v.optional(v.string()),
    googleCalendarId: v.optional(v.string()),
    website: v.optional(v.string()),
    socials: v.optional(
      v.array(
        v.object({
          network: v.string(),
          handle: v.string(),
          url: v.optional(v.string()),
        }),
      ),
    ),
    adminNotes: v.optional(v.string()),
    profileUpdatedAt: v.optional(v.number()),
    profileUpdatedBy: v.optional(v.string()),

    /** Structured characterfile + Big Five / BFAS personality. */
    persona: v.optional(
      v.object({
        characterfile: v.object({
          bio: v.array(v.string()),
          lore: v.array(v.string()),
          knowledge: v.array(v.string()),
          style: v.object({ all: v.array(v.string()), chat: v.array(v.string()) }),
          secrets: v.array(v.string()),
        }),
        protocolMarkdown: v.string(),
        bigFive: v.object({
          openness: v.number(),
          conscientiousness: v.number(),
          extraversion: v.number(),
          agreeableness: v.number(),
          neuroticism: v.number(),
        }),
        aspects: v.array(v.object({ name: v.string(), score: v.number() })),
        revisions: v.array(v.object({ at: v.number(), note: v.string() })),
        generatedAt: v.number(),
        generatedBy: v.string(),
      }),
    ),
  })
    .index('hub', ['hubSlug'])
    .index('hubIdx', ['hubSlug', 'idx'])
    .index('channel', ['channelNumber']),

  geoChats: defineTable({
    hubSlug: v.string(),
    hubName: v.string(),
    placeId: v.string(),
    placeName: v.string(),
    kind: v.string(), // 'pair' | 'human'
    names: v.array(v.string()),
    agentKeys: v.array(v.string()),
    transcript: v.array(v.object({ speaker: v.string(), text: v.string() })),
    status: v.string(), // 'pending' | 'done' | 'error'
    attempts: v.optional(v.number()),
    simMinute: v.number(),
    createdAt: v.number(),
    error: v.optional(v.string()),
  })
    .index('recent', ['createdAt'])
    .index('statusRecent', ['status', 'createdAt'])
    .index('kindTime', ['kind', 'createdAt'])
    .index('hub', ['hubSlug', 'createdAt'])
    .index('place', ['hubSlug', 'placeId', 'createdAt']),

  sim: defineTable({
    key: v.string(),
    mode: v.optional(v.string()),
    anchorReal: v.number(),
    anchorMinute: v.number(),
    speed: v.number(),
    paused: v.boolean(),
    statsChats: v.optional(v.number()),
    statsPosts: v.optional(v.number()),
    statsMemories: v.optional(v.number()),
    statsUpdatedAt: v.optional(v.number()),
  }).index('key', ['key']),

  /** Real-time weather synced from Open-Meteo for each of the 15 Carolinas hubs. */
  hubWeather: defineTable({
    hubSlug: v.string(),
    tempF: v.number(),
    feelsLikeF: v.number(),
    condition: v.string(),
    weatherCode: v.number(),
    isRaining: v.boolean(),
    windMph: v.number(),
    humidity: v.number(),
    isDaylight: v.boolean(),
    updatedAt: v.number(),
  }).index('hub', ['hubSlug']),

  /** Live physiological/emotional state, current action & inner monologue per resident. */
  residentState: defineTable({
    hubSlug: v.string(),
    idx: v.number(),
    channelNumber: v.number(),
    energy: v.number(),
    hunger: v.number(),
    social: v.number(),
    focus: v.number(),
    mood: v.string(),
    moodScore: v.number(),
    currentActivity: v.string(),
    currentThought: v.string(),
    lastPlaceName: v.string(),
    lastThoughtAt: v.number(),
    watchedUntil: v.number(),
    nudgePrompt: v.optional(v.string()),
    /** Town day number whose prior-day memories were last reflected on (B1). */
    lastReflectDay: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index('channel', ['channelNumber'])
    .index('hubIdx', ['hubSlug', 'idx'])
    .index('watched', ['watchedUntil'])
    .index('updated', ['updatedAt']),

  /** Episodic memory stream per resident (observations, chats, reflections, diary, visitor talks). */
  geoMemories: defineTable({
    hubSlug: v.string(),
    idx: v.number(),
    kind: v.string(), // 'chat' | 'observation' | 'reflection' | 'event' | 'human' | 'diary'
    text: v.string(),
    importance: v.number(),
    withIdx: v.optional(v.number()),
    withName: v.optional(v.string()),
    placeName: v.optional(v.string()),
    simMinute: v.number(),
    createdAt: v.number(),
  })
    .index('resident', ['hubSlug', 'idx', 'createdAt'])
    .index('dayMin', ['hubSlug', 'idx', 'simMinute'])
    .index('recent', ['createdAt']),

  /** Pairwise social graph within a town. */
  relationships: defineTable({
    hubSlug: v.string(),
    aIdx: v.number(),
    bIdx: v.number(),
    aName: v.string(),
    bName: v.string(),
    label: v.string(),
    affinity: v.number(),
    familiarity: v.number(),
    summary: v.string(),
    lastChatAt: v.number(),
  })
    .index('hub', ['hubSlug', 'lastChatAt'])
    .index('pair', ['hubSlug', 'aIdx', 'bIdx']),

  /** Living artifacts: Town Pulse posts, neighbor SMS messages, private diary entries, local news. */
  feedPosts: defineTable({
    hubSlug: v.string(),
    hubName: v.string(),
    idx: v.number(),
    channelNumber: v.number(),
    authorName: v.string(),
    kind: v.string(), // 'post' | 'sms' | 'diary' | 'news'
    targetIdx: v.optional(v.number()),
    targetName: v.optional(v.string()),
    placeName: v.string(),
    text: v.string(),
    mood: v.optional(v.string()),
    simMinute: v.number(),
    createdAt: v.number(),
  })
    .index('recent', ['createdAt'])
    .index('hub', ['hubSlug', 'createdAt'])
    .index('resident', ['hubSlug', 'idx', 'createdAt']),

  /** World Director events (weather shifts, local happenings, producer interventions). */
  townEvents: defineTable({
    externalId: v.optional(v.string()),
    severity: v.optional(v.string()),
    source: v.optional(v.string()),
    hubSlug: v.string(),
    hubName: v.string(),
    title: v.string(),
    description: v.string(),
    kind: v.string(),
    placeName: v.optional(v.string()),
    activeUntil: v.number(),
    createdAt: v.number(),
  })
    .index('hub', ['hubSlug', 'activeUntil'])
    .index('recent', ['createdAt'])
    .index('externalId', ['externalId']),

  /** C1 - One TV episode title per channel-day (season S1, episode = town day). */
  geoEpisodes: defineTable({
    hubSlug: v.string(),
    idx: v.number(),
    day: v.number(),
    title: v.string(),
    subtitle: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index('episode', ['hubSlug', 'idx', 'day'])
    .index('recent', ['createdAt']),

  /** C2 - Individual live viewer tab sessions (one per browser tab). */
  geoViewSessions: defineTable({
    sessionId: v.string(),
    channelNumber: v.number(),
    hubSlug: v.string(),
    idx: v.number(),
    lastSeenAt: v.number(),
  })
    .index('session', ['sessionId'])
    .index('channel', ['channelNumber', 'lastSeenAt'])
    .index('stale', ['lastSeenAt']),

  /** C2 - Aggregate + peak viewership per channel (decayed/updated by tick). */
  geoViewership: defineTable({
    hubSlug: v.string(),
    idx: v.number(),
    channelNumber: v.number(),
    viewers: v.number(),
    peakViewers: v.number(),
    updatedAt: v.number(),
  })
    .index('channel', ['channelNumber'])
    .index('viewers', ['viewers']),

  /** D1 - Public viewer comments & reactions on channels (no auth, rate-limited). */
  geoViewerChat: defineTable({
    channelNumber: v.number(),
    hubSlug: v.string(),
    sessionId: v.string(),
    handle: v.string(),
    text: v.string(),
    reaction: v.optional(v.string()),
    partyCode: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index('channel', ['channelNumber', 'createdAt'])
    .index('session', ['sessionId', 'createdAt']),

  /** E1 - World Director storylines: multi-day, multi-resident scripted arcs. */
  geoStorylines: defineTable({
    hubSlug: v.union(v.string(), v.null()), // null = town-wide network storyline
    hubName: v.string(),
    title: v.string(),
    kind: v.string(), // 'festival' | 'mystery'
    phase: v.string(), // 'active' | 'complete'
    beatIndex: v.number(),
    beats: v.array(
      v.object({
        title: v.string(),
        body: v.string(),
        placeKinds: v.array(v.string()),
        places: v.array(v.string()),
        simMinuteDue: v.number(),
        status: v.string(), // 'due' | 'done' | 'skipped'
        eventId: v.optional(v.id('townEvents')),
        doneAtSimMinute: v.optional(v.number()),
      }),
    ),
    participants: v.array(v.object({ hubSlug: v.string(), idx: v.number(), name: v.string() })),
    startSimMinute: v.number(),
    endSimMinute: v.number(),
    activeUntil: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('active', ['phase', 'activeUntil'])
    .index('hub', ['hubSlug', 'phase']),

  /** D3 - Town polls: audience votes steer the show (producer nudge on close). */
  geoPolls: defineTable({
    hubSlug: v.string(),
    question: v.string(),
    options: v.array(v.object({ text: v.string(), votes: v.number() })),
    voters: v.array(v.string()),
    nudgeIdx: v.optional(v.number()),
    nudgePrompt: v.optional(v.string()),
    nudgeApplied: v.boolean(),
    activeUntil: v.number(),
    winningIdx: v.union(v.number(), v.null()),
    createdAt: v.number(),
  })
    .index('hub', ['hubSlug', 'activeUntil'])
    .index('open', ['activeUntil']),

  /** B3 - Personal storylines: romance/career/rivalry/family arcs with staged beats. */
  geoArcs: defineTable({
    hubSlug: v.string(),
    hubName: v.string(),
    aIdx: v.number(),
    bIdx: v.optional(v.number()),
    aName: v.string(),
    bName: v.optional(v.string()),
    kind: v.string(), // 'romance' | 'career' | 'rivalry' | 'family'
    title: v.string(),
    stage: v.number(),
    stageName: v.string(),
    beat: v.string(),
    beatReady: v.boolean(),
    progress: v.number(),
    status: v.string(), // 'active' | 'complete'
    lastAdvancedAt: v.number(),
    createdAt: v.number(),
  })
    .index('ready', ['beatReady', 'status'])
    .index('pair', ['hubSlug', 'aIdx', 'bIdx'])
    .index('resident', ['hubSlug', 'aIdx', 'status'])
    .index('residentB', ['hubSlug', 'bIdx', 'status'])
    .index('due', ['status', 'lastAdvancedAt']),

  /** D2 - Watch parties: shareable co-viewing rooms (host channel propagates to guests). */
  geoWatchParties: defineTable({
    code: v.string(),
    hostSessionId: v.string(),
    hostHandle: v.string(),
    channelNumber: v.number(),
    hubSlug: v.string(),
    members: v.array(
      v.object({
        sessionId: v.string(),
        handle: v.string(),
        channelNumber: v.number(),
        lastSeenAt: v.number(),
        joinedAt: v.number(),
      }),
    ),
    createdAt: v.number(),
    activeUntil: v.number(),
  })
    .index('code', ['code'])
    .index('expiry', ['activeUntil']),

  /**
   * Admin-only real eSIM vault: connects each character (or unassigned pool slot)
   * to a physical/eUICC mobile line without exposing PII or LPA codes to public viewers.
   */
  characterEsims: defineTable({
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    channelNumber: v.optional(v.number()),
    carrier: v.string(),
    phoneNumber: v.string(),
    iccid: v.optional(v.string()),
    smdpAddress: v.optional(v.string()),
    matchingId: v.optional(v.string()),
    lpaUri: v.optional(v.string()),
    confirmationCode: v.optional(v.string()),
    eid: v.optional(v.string()),
    deviceId: v.optional(v.string()),
    planName: v.optional(v.string()),
    status: v.string(), // 'unassigned' | 'provisioned' | 'active' | 'suspended' | 'recycled' | 'retired'
    refillIntervalDays: v.optional(v.number()),
    nextRefillAt: v.optional(v.number()),
    lastActivityAt: v.optional(v.number()),
    activatedAt: v.optional(v.number()),
    notes: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
    updatedBy: v.string(),
  })
    .index('character', ['hubSlug', 'idx'])
    .index('channel', ['channelNumber'])
    .index('phone', ['phoneNumber'])
    .index('iccid', ['iccid'])
    .index('deviceId', ['deviceId'])
    .index('status', ['status', 'updatedAt']),

  /**
   * Admin-only real Gmail / Google account vault: connects each character (or unassigned
   * pool slot) to a real Google account, 2FA TOTP seed, app password, and recovery bindings.
   */
  characterGmails: defineTable({
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    channelNumber: v.optional(v.number()),
    email: v.string(),
    inboxKey: v.string(),
    password: v.optional(v.string()),
    appPassword: v.optional(v.string()),
    totpSecret: v.optional(v.string()),
    recoveryEmail: v.optional(v.string()),
    recoveryPhone: v.optional(v.string()),
    oauthRefreshToken: v.optional(v.string()),
    oauthScopes: v.optional(v.array(v.string())),
    localGuideLevel: v.optional(v.number()),
    warmupStatus: v.string(), // 'unassigned' | 'warming' | 'active' | 'challenged' | 'suspended' | 'retired'
    challengeCount: v.number(),
    proxyEndpoint: v.optional(v.string()),
    deviceId: v.optional(v.string()),
    lastVerifiedAt: v.optional(v.number()),
    verificationState: v.optional(v.string()),
    lastInboxPollAt: v.optional(v.number()),
    lastInboxPollStatus: v.optional(v.string()),
    signupState: v.optional(v.string()), // 'sealed' | 'legacy_unsealed' | 'blocked_origin_drift'
    signupHomeLat: v.optional(v.number()),
    signupHomeLng: v.optional(v.number()),
    signupHomeAddress: v.optional(v.string()),
    signupHubSlug: v.optional(v.string()),
    signupCity: v.optional(v.string()),
    signupRegionState: v.optional(v.string()),
    signupTimezone: v.optional(v.string()),
    signupExitIp: v.optional(v.string()),
    signupStickyCidr: v.optional(v.string()),
    signupAsn: v.optional(v.string()),
    signupDeviceId: v.optional(v.string()),
    signupCompletedAt: v.optional(v.number()),
    notes: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
    updatedBy: v.string(),
  })
    .index('character', ['hubSlug', 'idx'])
    .index('channel', ['channelNumber'])
    .index('email', ['email'])
    .index('inboxKey', ['inboxKey'])
    .index('status', ['warmupStatus', 'updatedAt']),

  /** Append-only audit trail of admin identity operations (all secrets redacted). */
  adminAuditLog: defineTable({
    action: v.string(),
    actor: v.string(),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    channelNumber: v.optional(v.number()),
    characterName: v.optional(v.string()),
    details: v.any(),
    createdAt: v.number(),
  })
    .index('recent', ['createdAt'])
    .index('character', ['hubSlug', 'idx', 'createdAt'])
    .index('channel', ['channelNumber', 'createdAt']),

  /**
   * Admin-only real-world communications ledger (outbound/inbound Gmail & SMS).
   * Public simulation tables (`geoMemories`, `residentState`) receive only PII-scrubbed
   * summaries; unmasked addresses and message bodies stay strictly inside `characterComms`.
   */
  characterComms: defineTable({
    hubSlug: v.string(),
    idx: v.number(),
    channelNumber: v.number(),
    characterName: v.string(),
    direction: v.string(), // 'outbound' | 'inbound'
    channel: v.string(), // 'gmail' | 'sms'
    peerAddress: v.string(),
    subject: v.optional(v.string()),
    body: v.string(),
    status: v.string(), // 'pending_approval' | 'approved' | 'rejected' | 'queued' | 'sending' | 'sent' | 'received' | 'failed'
    deviceId: v.optional(v.string()),
    fromAddress: v.optional(v.string()),
    toAddress: v.optional(v.string()),
    externalId: v.optional(v.string()),
    senderAuthenticated: v.optional(v.boolean()),
    replyToCommId: v.optional(v.string()),
    mailId: v.optional(v.string()),
    inReplyTo: v.optional(v.string()),
    references: v.optional(v.string()),
    mirrorStatus: v.optional(
      v.union(v.literal('pending'), v.literal('mirrored'), v.literal('skipped')),
    ),
    mirroredAt: v.optional(v.number()),
    imapUid: v.optional(v.number()),
    mailbox: v.optional(v.string()),
    autoDrafted: v.optional(v.boolean()),
    approvedBy: v.optional(v.string()),
    approvedAt: v.optional(v.number()),
    attempts: v.optional(v.number()),
    claimedAt: v.optional(v.number()),
    error: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('character', ['hubSlug', 'idx', 'createdAt'])
    .index('channelNum', ['channelNumber', 'createdAt'])
    .index('outbox', ['channel', 'status', 'createdAt'])
    .index('outboxDevice', ['channel', 'status', 'deviceId', 'createdAt'])
    .index('statusTime', ['status', 'createdAt'])
    .index('replyTo', ['replyToCommId'])
    .index('externalId', ['externalId'])
    .index('mirrorStatus', ['direction', 'mirrorStatus', 'createdAt'])
    .index('createdAt', ['createdAt']),

  /**
   * Admin-only per-character outbound reply allowlist (`US-007` fail-closed policy).
   * Inbound messages default to `pending_approval` unless the normalized sender address
   * matches an entry in this allowlist.
   */
  characterReplyPolicies: defineTable({
    hubSlug: v.string(),
    idx: v.number(),
    channelNumber: v.number(),
    allowlist: v.array(v.string()),
    updatedAt: v.number(),
    updatedBy: v.string(),
  })
    .index('character', ['hubSlug', 'idx'])
    .index('channel', ['channelNumber']),

  /**
   * Operator alerts for auto-quarantined Gmail challenges, subnet drift, SIM refill due,
   * and 45-day SIM keep-alive reminders (deduplicated per channel + category).
   */
  operatorAlerts: defineTable({
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    channelNumber: v.optional(v.number()),
    characterName: v.optional(v.string()),
    category: v.string(),
    severity: v.string(),
    status: v.string(),
    message: v.string(),
    remediationCmd: v.optional(v.string()),
    occurrences: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
    resolvedAt: v.optional(v.number()),
    resolvedBy: v.optional(v.string()),
  })
    .index('statusTime', ['status', 'updatedAt'])
    .index('channelCategory', ['channelNumber', 'category', 'status']),

  /**
   * Real-GPS Google Location History (Google Maps Timeline) checkpoints per character.
   * Stores WGS84 decimal degrees + Google E7 integers, accuracy, speed, bearing,
   * OpenStreetMap address/place, and source (`google_timeline_sim` | `google_takeout` |
   * `phone_farm_gps` | `operator`).
   */
  characterLocationHistory: defineTable({
    hubSlug: v.string(),
    idx: v.number(),
    channelNumber: v.number(),
    timestampMs: v.number(),
    lat: v.number(),
    lng: v.number(),
    latE7: v.number(),
    lngE7: v.number(),
    accuracyM: v.number(),
    speedMps: v.optional(v.number()),
    bearingDeg: v.optional(v.number()),
    placeName: v.string(),
    address: v.optional(v.string()),
    semanticType: v.string(),
    activityType: v.string(),
    source: v.string(),
    deviceId: v.optional(v.string()),
    routeId: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index('characterTime', ['hubSlug', 'idx', 'timestampMs'])
    .index('channelTime', ['channelNumber', 'timestampMs'])
    .index('sourceTime', ['source', 'timestampMs'])
    .index('recent', ['timestampMs']),

  /**
   * Admin-only 1:1 Dedicated Android Emulator / Handset + Real SIM Bridge + Sticky-IP &
   * Carolinas Metro Geo-Fence Vault (`L3`, `L6`, `P8`).
   * Public `townsfolk` never receives `imei`, `androidId`, `wifiMac`, `pinnedExitIp`, or `proxyEndpoint`.
   */
  characterDevices: defineTable({
    hubSlug: v.string(),
    idx: v.number(),
    channelNumber: v.number(),
    deviceId: v.string(),
    runtimeKind: v.string(), // 'redroid_arm64' | 'waydroid_arm64' | 'qemu_kvm_arm64' | 'physical_adb'
    powerState: v.string(), // 'hibernated' | 'booted' | 'offline'
    make: v.string(),
    model: v.string(),
    marketingName: v.string(),
    buildFingerprint: v.string(),
    imei: v.string(),
    androidId: v.string(),
    wifiMac: v.string(),
    wifiBssid: v.string(),
    wifiSsid: v.string(),
    widthPx: v.number(),
    heightPx: v.number(),
    dpi: v.number(),
    mccMnc: v.string(),
    simOperatorName: v.string(),
    modemSlot: v.string(),
    adbPort: v.number(),
    timezone: v.string(),
    locale: v.string(),
    egressMode: v.string(), // 'lte_modem_netns' | 'wireguard_sticky' | 'socks5_tun2socks'
    ipLockPolicy: v.string(), // 'strict_sticky'
    pinnedExitIp: v.optional(v.string()),
    stickyIpCidr: v.optional(v.string()),
    expectedAsn: v.optional(v.string()),
    proxyEndpoint: v.optional(v.string()),
    geoLock: v.object({
      hubSlug: v.string(),
      state: v.string(),
      latMin: v.number(),
      latMax: v.number(),
      lngMin: v.number(),
      lngMax: v.number(),
      homeLat: v.number(),
      homeLng: v.number(),
    }),
    lockComplianceStatus: v.string(), // 'pending_egress' | 'verified_locked' | 'blocked_device_mismatch' | 'blocked_ip_mismatch' | 'blocked_geo_drift'
    lastLockReason: v.optional(v.string()),
    lastObservedIp: v.optional(v.string()),
    lastObservedAsn: v.optional(v.string()),
    lastObservedLat: v.optional(v.number()),
    lastObservedLng: v.optional(v.number()),
    lastSessionCheckAt: v.optional(v.number()),
    homeSignupPreparedAt: v.optional(v.number()),
    homeSignupLat: v.optional(v.number()),
    homeSignupLng: v.optional(v.number()),
    homeSignupStickyCidr: v.optional(v.string()),
    homeSignupExitIp: v.optional(v.string()),
    homeSignupAsn: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
    updatedBy: v.string(),
  })
    .index('character', ['hubSlug', 'idx'])
    .index('channel', ['channelNumber'])
    .index('deviceId', ['deviceId'])
    .index('modemSlot', ['modemSlot'])
    .index('imei', ['imei'])
    .index('lockStatus', ['lockComplianceStatus', 'updatedAt']),

  groundedPresenceDrafts: defineTable({
    hubSlug: v.string(),
    idx: v.number(),
    channelNumber: v.number(),
    characterName: v.string(),
    platform: v.string(), // 'local_feed' | 'reddit_comment' | 'reddit_post' | 'review_draft'
    placeKey: v.optional(v.string()),
    placeName: v.optional(v.string()),
    visitId: v.optional(v.string()),
    sourceVisitId: v.optional(v.string()),
    draftText: v.string(),
    editedText: v.optional(v.string()),
    rating: v.optional(v.number()),
    decision: v.string(), // 'approve_draft' | 'delay' | 'rewrite' | 'skip'
    passed: v.boolean(),
    reasons: v.array(v.string()),
    operatorStatus: v.optional(
      v.union(v.literal('pending'), v.literal('approved'), v.literal('rejected')),
    ),
    reviewedBy: v.optional(v.string()),
    reviewedAt: v.optional(v.number()),
    reviewNote: v.optional(v.string()),
    scheduledPostAt: v.number(),
    createdAt: v.number(),
  })
    .index('character', ['channelNumber', 'createdAt'])
    .index('placeKey', ['placeKey', 'createdAt'])
    .index('decision', ['decision', 'createdAt'])
    .index('operatorStatus', ['operatorStatus', 'createdAt']),

  /**
   * Hibernating per-character Agent Zero computer (US-001). One row per resident;
   * the persistent NVMe workspace lives under /home/mikee/aitown-computers/chXXXX.
   */
  characterComputers: defineTable({
    hubSlug: v.string(),
    idx: v.number(),
    channelNumber: v.number(),
    characterName: v.string(),
    slug: v.string(), // 'ch0001'
    baseDir: v.string(),
    status: v.string(), // 'idle' | 'running' | 'paused' | 'quarantined'
    runtimeKind: v.string(), // 'agent_zero_ephemeral'
    image: v.string(),
    memoryMb: v.number(),
    cpus: v.number(),
    networkEnabled: v.boolean(),
    ipClass: v.string(),
    quarantineReason: v.optional(v.string()),
    activeJobId: v.optional(v.string()),
    lastJobId: v.optional(v.string()),
    lastBootAt: v.optional(v.number()),
    lastJobAt: v.optional(v.number()),
    totalJobs: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('channelNumber', ['channelNumber'])
    .index('status', ['status'])
    .index('createdAt', ['createdAt']),

  /**
   * Stalwart `@aitown.tv` outbound queue (US-003/US-004). One row per mail job:
   * queued -> claimed -> sent | bounced | failed, with bounce type + SMTP evidence.
   * Claims pause while the 3% hard-bounce / 0.1% complaint brake is tripped.
   */
  stalwartOutbox: defineTable({
    mailId: v.string(),
    hubSlug: v.string(),
    idx: v.number(),
    channelNumber: v.number(),
    characterName: v.string(),
    fromAddress: v.string(),
    toAddress: v.string(),
    subject: v.string(),
    body: v.string(),
    replyToCommId: v.optional(v.string()),
    inReplyTo: v.optional(v.string()),
    references: v.optional(v.string()),
    status: v.string(), // 'queued' | 'claimed' | 'sent' | 'bounced' | 'complained' | 'failed' | 'cancelled'
    attempts: v.number(),
    workerId: v.optional(v.string()),
    claimedAt: v.optional(v.number()),
    sentAt: v.optional(v.number()),
    bounceType: v.optional(v.string()), // 'hard' | 'soft'
    smtpCode: v.optional(v.number()),
    smtpResponse: v.optional(v.string()),
    error: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('status', ['status'])
    .index('channelNumber', ['channelNumber'])
    .index('createdAt', ['createdAt'])
    .index('statusCreatedAt', ['status', 'createdAt'])
    .index('mailId', ['mailId'])
    .index('channelCreatedAt', ['channelNumber', 'createdAt']),

  /**
   * Stalwart outbound brake state. Single row (`key = 'stalwart_outbox_brake'`) holding the
   * operator `brakeResetAt` cutoff and incremental queue/brake counters (`countersVersion = 1`).
   */
  stalwartBrakeState: defineTable({
    key: v.string(),
    brakeResetAt: v.number(),
    updatedAt: v.number(),
    updatedBy: v.string(),
    queuedCount: v.optional(v.number()),
    claimedCount: v.optional(v.number()),
    sentCount: v.optional(v.number()),
    bouncedCount: v.optional(v.number()),
    complainedCount: v.optional(v.number()),
    failedCount: v.optional(v.number()),
    cancelledCount: v.optional(v.number()),
    windowSentCount: v.optional(v.number()),
    windowBouncedCount: v.optional(v.number()),
    windowHardBounceCount: v.optional(v.number()),
    windowComplainedCount: v.optional(v.number()),
    countersVersion: v.optional(v.number()),
  }).index('key', ['key']),

  /**
   * Self-hosted DMARC aggregate + TLS-RPT summaries (US-005). One row per ingested
   * report (deduplicated by `reportId`); counters only, never raw report XML.
   */
  emailDeliverabilityReports: defineTable({
    reportId: v.string(),
    reportType: v.string(), // 'dmarc_aggregate' | 'tls_rpt'
    orgName: v.string(),
    domain: v.string(),
    reporterEmail: v.optional(v.string()),
    dateRangeBegin: v.optional(v.number()),
    dateRangeEnd: v.optional(v.number()),
    totalMessages: v.number(),
    spfPassCount: v.number(),
    dkimPassCount: v.number(),
    dmarcAlignedCount: v.number(),
    tlsSuccessCount: v.number(),
    tlsFailureCount: v.number(),
    receivedAt: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('reportType', ['reportType'])
    .index('receivedAt', ['receivedAt']),

  /**
   * Queued/claimed/completed tasks for per-character computers (US-001/US-002).
   * `status` follows queued -> claimed -> running -> completed | failed (see nextJobStatus).
   */
  characterComputerJobs: defineTable({
    jobId: v.string(),
    hubSlug: v.string(),
    idx: v.number(),
    channelNumber: v.number(),
    prompt: v.string(),
    mode: v.string(), // 'task' | 'shell' | 'browser'
    status: v.string(),
    timeoutSec: v.number(),
    memoryMb: v.number(),
    ipClass: v.optional(v.string()),
    networkEnabled: v.optional(v.boolean()),
    workerId: v.optional(v.string()),
    claimedAt: v.optional(v.number()),
    startedAt: v.optional(v.number()),
    finishedAt: v.optional(v.number()),
    exitCode: v.optional(v.number()),
    output: v.optional(v.string()),
    artifacts: v.optional(v.array(v.string())),
    error: v.optional(v.string()),
    attempts: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('channelNumber', ['channelNumber'])
    .index('status', ['status'])
    .index('createdAt', ['createdAt'])
    .index('statusCreatedAt', ['status', 'createdAt']),

  /**
   * Rolling LLM call telemetry from Convex (`llm.ts`/`tinyLlm.ts`) and
   * per-character computer workers (`POST /admin-api/llm/telemetry`).
   */
  llmTelemetry: defineTable({
    source: v.string(), // 'convex' | 'computer_worker'
    tier: v.string(), // 'fast' | 'hero' | 'bridge'
    model: v.string(),
    latencyMs: v.number(),
    fallbackUsed: v.boolean(),
    ok: v.boolean(),
    errorKind: v.optional(v.string()),
    channelNumber: v.optional(v.number()),
    operation: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index('createdAt', ['createdAt'])
    .index('sourceTime', ['source', 'createdAt'])
    .index('tierTime', ['tier', 'createdAt']),

  /**
   * Carolinas local real-world feeds (NWS alerts, NCDOT/SCDOT traffic, local RSS).
   * Deduplicated by `externalId` and filtered by `expiresAt` when displayed.
   */
  localFeedItems: defineTable({
    externalId: v.string(),
    source: v.string(), // 'nws' | 'ncdot' | 'scdot' | 'rss'
    hubSlug: v.string(),
    title: v.string(),
    summary: v.string(),
    severity: v.string(), // 'extreme' | 'severe' | 'high' | 'moderate' | 'minor' | 'info'
    url: v.string(),
    publishedAt: v.number(),
    expiresAt: v.number(),
    fetchedAt: v.number(),
  })
    .index('externalId', ['externalId'])
    .index('sourceTime', ['source', 'publishedAt'])
    .index('hubTime', ['hubSlug', 'publishedAt'])
    .index('publishedAt', ['publishedAt']),

  /**
   * Community Desk: real Carolinas outlets with a verified participation channel.
   * `coverageHubs` lets one metro newsroom serve several town hubs; `['*']` = statewide.
   * `acceptsComments=false` rows are discovery-only feeds that ground drafts.
   */
  communityOutlets: defineTable({
    slug: v.string(),
    name: v.string(),
    hubSlug: v.string(),
    coverageHubs: v.array(v.string()),
    state: v.string(), // 'NC' | 'SC' | 'BOTH'
    kind: v.string(), // 'local_news' | 'alt_weekly' | 'city_government' | 'forum'
    homepageUrl: v.string(),
    feedUrl: v.optional(v.string()),
    feedQuery: v.optional(v.string()),
    commentOutletSlug: v.optional(v.string()),
    forumDiscoveryUrl: v.optional(v.string()),
    forumNewThreadUrl: v.optional(v.string()),
    forumQuery: v.optional(v.string()),
    forumDiscoveryPages: v.optional(v.number()),
    forumRequireMatch: v.optional(v.boolean()),
    watchlistUrl: v.optional(v.string()),
    watchlistQuery: v.optional(v.string()),
    accessStatus: v.optional(v.string()),
    blockedReason: v.optional(v.string()),
    participationMode: v.string(), // 'email' | 'web_form' | 'forum'
    contactEmail: v.optional(v.string()),
    submissionUrl: v.optional(v.string()),
    guidelinesUrl: v.optional(v.string()),
    guidelinesSummary: v.string(),
    maxWords: v.number(),
    cooldownDays: v.number(),
    topics: v.array(v.string()),
    acceptsComments: v.boolean(),
    disclosureRequired: v.boolean(),
    verifiedAt: v.number(),
    enabled: v.boolean(),
    notes: v.string(),
    sourceUrl: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('slug', ['slug'])
    .index('hub', ['hubSlug'])
    .index('enabled', ['enabled']),

  /**
   * Community Desk: real local stories / forum threads, deduped by canonical URL.
   * Kept for 14 days; `coverageHubs` is copied from the outlet at ingest time.
   */
  communityThreads: defineTable({
    externalId: v.string(),
    outletSlug: v.string(),
    outletName: v.string(),
    sourceName: v.optional(v.string()),
    hubSlug: v.string(),
    coverageHubs: v.array(v.string()),
    state: v.string(),
    title: v.string(),
    summary: v.string(),
    url: v.string(),
    sourceUrl: v.optional(v.string()),
    author: v.optional(v.string()),
    publishedAt: v.number(),
    topics: v.array(v.string()),
    status: v.string(), // 'open' | 'closed'
    threadKind: v.optional(v.union(v.literal('reply'), v.literal('new_thread'))),
    fetchedAt: v.number(),
  })
    .index('externalId', ['externalId'])
    .index('hubTime', ['hubSlug', 'publishedAt'])
    .index('outletTime', ['outletSlug', 'publishedAt'])
    .index('publishedAt', ['publishedAt']),

  /**
   * Community Desk: one in-voice comment draft per resident/thread, gated by an operator.
   * Email outlets enqueue through `stalwartOutbox`; web/forum outlets expose copy-ready
   * text and are marked posted by hand. `operatorStatus` is the source of truth.
   */
  communityDrafts: defineTable({
    draftKey: v.string(),
    threadExternalId: v.string(),
    threadTitle: v.string(),
    threadUrl: v.string(),
    outletSlug: v.string(),
    outletName: v.string(),
    sourceName: v.optional(v.string()),
    participationMode: v.string(),
    threadKind: v.optional(v.union(v.literal('reply'), v.literal('new_thread'))),
    sourceUrl: v.optional(v.string()),
    venueName: v.optional(v.string()),
    venueUrl: v.optional(v.string()),
    watchlistUrl: v.optional(v.string()),
    watchlistQuery: v.optional(v.string()),
    venueNote: v.optional(v.string()),
    hubSlug: v.string(),
    idx: v.number(),
    channelNumber: v.number(),
    characterName: v.string(),
    draftText: v.string(),
    editedText: v.optional(v.string()),
    disclosureText: v.string(),
    emailSubject: v.optional(v.string()),
    emailBody: v.optional(v.string()),
    copyText: v.string(),
    wordCount: v.number(),
    decision: v.string(), // 'approve_draft' | 'rewrite' | 'delay' | 'skip'
    passed: v.boolean(),
    reasons: v.array(v.string()),
    operatorStatus: v.string(), // 'pending' | 'approved' | 'rejected' | 'posted' | 'sent' | 'failed'
    hasMail: v.optional(v.boolean()),
    reviewedBy: v.optional(v.string()),
    reviewedAt: v.optional(v.number()),
    reviewNote: v.optional(v.string()),
    approvedBy: v.optional(v.string()),
    approvedAt: v.optional(v.number()),
    sentAt: v.optional(v.number()),
    postedAt: v.optional(v.number()),
    postedBy: v.optional(v.string()),
    mailId: v.optional(v.string()),
    commId: v.optional(v.string()),
    error: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('draftKey', ['draftKey'])
    .index('statusTime', ['operatorStatus', 'createdAt'])
    .index('statusMail', ['operatorStatus', 'hasMail', 'createdAt'])
    .index('character', ['channelNumber', 'createdAt'])
    .index('thread', ['threadExternalId', 'createdAt'])
    .index('outlet', ['outletSlug', 'createdAt'])
    .index('createdAt', ['createdAt']),

  /**
   * Town Square: the internal forum on aitown.tv. A thread is anchored to a real
   * Carolinas story or alert; `sourceUrl` is attribution only, never a posting target.
   * Residents reply in character and nothing here is sent to an external site.
   */
  townForumThreads: defineTable({
    sourceKind: v.string(), // 'community_thread' | 'local_feed'
    sourceId: v.string(),
    sourceName: v.string(),
    sourceUrl: v.string(),
    hubSlug: v.string(),
    hubName: v.string(),
    coverageHubs: v.array(v.string()),
    title: v.string(),
    summary: v.string(),
    topic: v.string(), // 'weather' | 'traffic' | 'local_news' | 'town_life'
    createdAt: v.number(),
    lastPostAt: v.number(),
    postCount: v.number(),
    lastPostPreview: v.optional(v.string()),
  })
    .index('sourceId', ['sourceKind', 'sourceId'])
    .index('lastPost', ['lastPostAt'])
    .index('hubPost', ['hubSlug', 'lastPostAt']),

  townForumPosts: defineTable({
    threadId: v.id('townForumThreads'),
    hubSlug: v.string(),
    idx: v.number(),
    channelNumber: v.number(),
    authorName: v.string(),
    body: v.string(),
    createdAt: v.number(),
  })
    .index('thread', ['threadId', 'createdAt'])
    .index('author', ['channelNumber', 'createdAt']),

  /**
   * In-world internet: a fictional publication. Blogs, the simulated subreddit,
   * the photo feed and the local paper are all sites (kind discriminators).
   * Unit 1 seeds exactly one: the pinned `dilworth-porch` blog.
   */
  webSites: defineTable({
    hubSlug: v.string(),
    hubName: v.string(),
    slug: v.string(),
    kind: v.string(), // 'blog' | 'subreddit' | 'photos' | 'news'
    title: v.string(),
    tagline: v.string(),
    ownerChannelNumber: v.optional(v.number()),
    ownerName: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index('hub', ['hubSlug', 'kind'])
    .index('slug', ['slug'])
    .index('owner', ['ownerChannelNumber']),

  /**
   * One thing published on an in-world site. Comments are a separate table (unit 2),
   * so ranking and counters stay simple. `commentCount`/`score` default to 0 so
   * unit 2 needs no migration of this table.
   */
  webPosts: defineTable({
    siteSlug: v.string(),
    siteKind: v.string(),
    hubSlug: v.string(),
    hubName: v.string(),
    authorChannelNumber: v.number(),
    authorName: v.string(),
    authorHandle: v.string(),
    title: v.optional(v.string()),
    body: v.string(),
    placeKey: v.optional(v.string()),
    placeName: v.optional(v.string()),
    simMinute: v.number(),
    createdAt: v.number(),
    sourceKind: v.optional(v.string()), // 'localFeed' | 'townEvent' | 'geoArc' | 'none'
    sourceId: v.optional(v.string()),
    commentCount: v.number(),
    score: v.number(),
    pinned: v.optional(v.boolean()),
  })
    .index('site', ['siteSlug', 'createdAt'])
    .index('author', ['authorChannelNumber', 'createdAt'])
    .index('hub', ['hubSlug', 'createdAt'])
    .index('by_slug', ['siteSlug', 'simMinute']),
};
