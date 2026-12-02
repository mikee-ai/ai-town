import { CHARACTER_COUNT } from './characterComputersLogic';

export type ReadinessDimension =
  | 'device'
  | 'ipLock'
  | 'locationHistory'
  | 'calendar'
  | 'computer'
  | 'mailbox'
  | 'proxySlot';

export interface ResidentReadinessInput {
  channelNumber: number;
  hubSlug: string;
  idx: number;
  name: string;
  locationHistoryAttached?: boolean;
  googleCalendarId?: string;
  contactEmail?: string;
  androidDeviceAttached?: boolean;
  computer?: { status?: string } | null;
  device?: {
    deviceId?: string;
    lockComplianceStatus?: string;
    proxyEndpoint?: string;
  } | null;
  gmail?: {
    warmupStatus?: string;
    proxyEndpoint?: string;
  } | null;
  hasStalwartOutbox?: boolean;
  hasChannelComm?: boolean;
}

export interface ResidentReadinessReport {
  channelNumber: number;
  hubSlug: string;
  idx: number;
  name: string;
  deviceReady: boolean;
  ipLocked: boolean;
  locationHistoryReady: boolean;
  calendarReady: boolean;
  computerReady: boolean;
  mailboxReady: boolean;
  proxySlotAssigned: boolean;
  missingDimensions: ReadinessDimension[];
  ready: boolean;
}

export interface HubReadinessSummary {
  slug: string;
  name: string;
  total: number;
  computersProvisioned: number;
  mailboxesReady: number;
  devicesReady: number;
  ipLocked: number;
  locationHistoryReady: number;
  calendarReady: number;
  proxySlotAssigned: number;
  fullyReady: number;
}

/**
 * Atomically validates a non-empty cohort channel list (`1..1620` integers).
 * Rejects non-arrays, empty arrays, booleans, floats, NaN, and out-of-range numbers.
 */
export function validateCohortChannels(channels: unknown): number[] {
  if (!Array.isArray(channels) || channels.length === 0) {
    throw new Error(`channels must be a non-empty array of integers in 1..${CHARACTER_COUNT}`);
  }
  const seen = new Set<number>();
  const out: number[] = [];
  for (let i = 0; i < channels.length; i++) {
    const raw = channels[i];
    if (
      typeof raw !== 'number' ||
      !Number.isInteger(raw) ||
      raw < 1 ||
      raw > CHARACTER_COUNT
    ) {
      throw new Error(
        `Invalid channel at index ${i}: expected integer in 1..${CHARACTER_COUNT} (received ${String(raw)})`,
      );
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

export function evaluateResidentReadiness(input: ResidentReadinessInput): ResidentReadinessReport {
  const deviceReady = Boolean(input.device?.deviceId || input.androidDeviceAttached);
  const ipLocked = input.device?.lockComplianceStatus === 'verified_locked';
  const locationHistoryReady = Boolean(input.locationHistoryAttached);
  const calendarReady = Boolean(input.googleCalendarId);
  const computerReady = Boolean(input.computer && input.computer.status !== 'quarantined');
  const hasBoundGmail = Boolean(
    input.gmail &&
      input.gmail.warmupStatus !== 'unassigned' &&
      input.gmail.warmupStatus !== 'retired' &&
      input.gmail.warmupStatus !== 'suspended',
  );
  const mailboxReady = Boolean(
    hasBoundGmail ||
      input.hasStalwartOutbox ||
      input.hasChannelComm ||
      (typeof input.contactEmail === 'string' && /@/.test(input.contactEmail)),
  );
  const proxySlotAssigned = Boolean(input.device?.proxyEndpoint || input.gmail?.proxyEndpoint);

  const missingDimensions: ReadinessDimension[] = [];
  if (!deviceReady) missingDimensions.push('device');
  if (!ipLocked) missingDimensions.push('ipLock');
  if (!locationHistoryReady) missingDimensions.push('locationHistory');
  if (!calendarReady) missingDimensions.push('calendar');
  if (!computerReady) missingDimensions.push('computer');
  if (!mailboxReady) missingDimensions.push('mailbox');
  if (!proxySlotAssigned) missingDimensions.push('proxySlot');

  return {
    channelNumber: input.channelNumber,
    hubSlug: input.hubSlug,
    idx: input.idx,
    name: input.name,
    deviceReady,
    ipLocked,
    locationHistoryReady,
    calendarReady,
    computerReady,
    mailboxReady,
    proxySlotAssigned,
    missingDimensions,
    ready: missingDimensions.length === 0,
  };
}

export function summarizeCohortStatus(args: {
  hubs: Array<{ slug: string; name: string; order?: number }>;
  residents: ResidentReadinessInput[];
  computers: Array<{ channelNumber: number; status?: string }>;
  includePerChannel?: boolean;
}) {
  const reports = args.residents.map(evaluateResidentReadiness);
  const computerByChannel = new Map<number, { channelNumber: number; status?: string }>();
  for (const c of args.computers) {
    computerByChannel.set(c.channelNumber, c);
  }

  let computersProvisioned = 0;
  let activeComputers = 0;
  let idleComputers = 0;
  let pausedComputers = 0;
  let quarantinedComputers = 0;
  const residentChannels = new Set(reports.map((r) => r.channelNumber));

  for (const c of args.computers) {
    if (residentChannels.size > 0 && !residentChannels.has(c.channelNumber)) continue;
    computersProvisioned += 1;
    const st = String(c.status ?? 'idle').toLowerCase();
    if (st === 'running') activeComputers += 1;
    else if (st === 'quarantined') quarantinedComputers += 1;
    else if (st === 'paused') pausedComputers += 1;
    else idleComputers += 1;
  }

  const byHubMap = new Map<string, HubReadinessSummary>();
  for (const h of [...args.hubs].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))) {
    byHubMap.set(h.slug, {
      slug: h.slug,
      name: h.name,
      total: 0,
      computersProvisioned: 0,
      mailboxesReady: 0,
      devicesReady: 0,
      ipLocked: 0,
      locationHistoryReady: 0,
      calendarReady: 0,
      proxySlotAssigned: 0,
      fullyReady: 0,
    });
  }

  const missingChannels: number[] = [];
  let mailboxesReady = 0;
  let deviceReady = 0;
  let ipLocked = 0;
  let locationHistoryReady = 0;
  let calendarReady = 0;
  let computerReady = 0;
  let proxySlotAssigned = 0;
  let fullyReady = 0;

  for (const r of reports) {
    const hasComputer = computerByChannel.has(r.channelNumber);
    if (!hasComputer) missingChannels.push(r.channelNumber);

    if (r.mailboxReady) mailboxesReady += 1;
    if (r.deviceReady) deviceReady += 1;
    if (r.ipLocked) ipLocked += 1;
    if (r.locationHistoryReady) locationHistoryReady += 1;
    if (r.calendarReady) calendarReady += 1;
    if (r.computerReady) computerReady += 1;
    if (r.proxySlotAssigned) proxySlotAssigned += 1;
    if (r.ready) fullyReady += 1;

    let hubEntry = byHubMap.get(r.hubSlug);
    if (!hubEntry) {
      hubEntry = {
        slug: r.hubSlug,
        name: r.hubSlug,
        total: 0,
        computersProvisioned: 0,
        mailboxesReady: 0,
        devicesReady: 0,
        ipLocked: 0,
        locationHistoryReady: 0,
        calendarReady: 0,
        proxySlotAssigned: 0,
        fullyReady: 0,
      };
      byHubMap.set(r.hubSlug, hubEntry);
    }
    hubEntry.total += 1;
    if (hasComputer) hubEntry.computersProvisioned += 1;
    if (r.mailboxReady) hubEntry.mailboxesReady += 1;
    if (r.deviceReady) hubEntry.devicesReady += 1;
    if (r.ipLocked) hubEntry.ipLocked += 1;
    if (r.locationHistoryReady) hubEntry.locationHistoryReady += 1;
    if (r.calendarReady) hubEntry.calendarReady += 1;
    if (r.proxySlotAssigned) hubEntry.proxySlotAssigned += 1;
    if (r.ready) hubEntry.fullyReady += 1;
  }

  missingChannels.sort((a, b) => a - b);

  const byHub: Record<string, HubReadinessSummary> = {};
  for (const h of byHubMap.values()) {
    if (h.total > 0 || args.hubs.some((hb) => hb.slug === h.slug)) {
      byHub[h.slug] = h;
    }
  }

  return {
    ok: true as const,
    totalResidents: reports.length,
    computersProvisioned,
    mailboxesReady,
    activeComputers,
    quarantinedComputers,
    byHub,
    missingChannels,
    readiness: {
      total: reports.length,
      computerReady,
      idleComputers,
      runningComputers: activeComputers,
      pausedComputers,
      mailboxReady: mailboxesReady,
      deviceReady,
      ipLocked,
      locationHistoryReady,
      calendarReady,
      proxySlotAssigned,
      fullyReady,
      ...(args.includePerChannel ? { channels: reports } : {}),
    },
  };
}
