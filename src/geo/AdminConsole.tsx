import './admin.css';
import { useAction, useConvex, useMutation, useQuery } from 'convex/react';
import { makeFunctionReference } from 'convex/server';
import { useEffect, useMemo, useState } from 'react';
import { api } from '../../convex/_generated/api';
import {
  base64ToUint8Array,
  resolvePublicCalendarUrl,
  type CameraRollShot,
  type HandsetProfile,
} from '../../convex/geo/calendarAndPhotosLogic';
import { generateTotpCode } from '../../convex/geo/identityVault';
import { evaluateGmailWarmupStage } from '../../convex/geo/warmupLogic';
import {
  formatGpsPair,
  type DayLocationHistory,
  type LiveGpsFix,
} from '../../convex/geo/locationHistoryLogic';
import AutonomyMailPanel from './AutonomyMailPanel';
import CommunityPanel from './CommunityPanel';
import {
  buildStalwartReplyPayload,
  formatReplySubject,
  isInboundEmailComm,
  isMirroredComm,
} from './autonomyOverviewHelpers';
import FaceImage from './FaceImage';
import { formatCh } from './types';

const API_BASE = ((import.meta.env.VITE_CONVEX_SITE_URL as string | undefined) ?? '').replace(
  /\/$/,
  '',
);

type CommHistoryItem = {
  _id: string;
  commId?: string;
  channelNumber?: number;
  characterName?: string;
  channel: string;
  direction: string;
  status: string;
  peerAddress?: string;
  maskedPeerAddress: string;
  fromAddress?: string;
  toAddress?: string;
  maskedFromAddress?: string;
  deviceId?: string;
  externalId?: string;
  senderAuthenticated?: boolean;
  mirroredAt?: number;
  imapUid?: number;
  mailbox?: string;
  mailId?: string;
  replyToCommId?: string;
  inReplyTo?: string;
  references?: string;
  summary?: string;
  createdAt: number;
  updatedAt?: number;
  subject?: string;
  body: string;
  error?: string;
};

const listCharacterCommsRef = makeFunctionReference<
  'query',
  { token: string; channelNumber: number; limit?: number; includeSecrets?: boolean },
  { items: CommHistoryItem[] }
>('geo/realComms:listCharacterComms');

const queueCharacterSmsRef = makeFunctionReference<
  'mutation',
  { token: string; channelNumber: number; toPhone: string; body: string },
  { maskedPeerAddress: string }
>('geo/realComms:queueCharacterSms');

const sendCharacterGmailRef = makeFunctionReference<
  'action',
  {
    token: string;
    channelNumber: number;
    toEmail: string;
    subject?: string;
    body?: string;
    draftWithLlm?: boolean;
    prompt?: string;
    dryRun?: boolean;
  },
  { dryRun?: boolean; subject?: string; body?: string; email?: string; messageId?: string }
>('geo/realCommsNode:sendCharacterGmail');

const pollCharacterGmailInboxRef = makeFunctionReference<
  'action',
  { token: string; channelNumber: number; maxMessages?: number },
  { email: string; ingested: number; unseenTotal: number }
>('geo/realCommsNode:pollCharacterGmailInbox');

type GmailLiveTestResult = {
  ok?: boolean;
  email?: string;
  verificationState?: string;
  latencyMs?: number;
  totalLatencyMs?: number;
  imapLatencyMs?: number;
  smtpLatencyMs?: number;
  unseenCount?: number;
  unseenTotal?: number;
  maskedExitIp?: string;
  exitIp?: string;
  imap?: { latencyMs?: number; unseenCount?: number; unseenTotal?: number };
  smtp?: { latencyMs?: number };
  exit?: { maskedIp?: string; maskedExitIp?: string };
  totp?: { code: string; periodSeconds: number; remainingSeconds: number } | null;
};

const testGmailConnectionRef = makeFunctionReference<
  'action',
  {
    token: string;
    channelNumber?: number;
    hubSlug?: string;
    idx?: number;
    includeSecrets?: boolean;
  },
  GmailLiveTestResult
>('geo/realCommsNode:testGmailConnection');

type RecordedGpsFixView = {
  _id: string;
  lat: number;
  lng: number;
  timestampMs: number;
  placeName: string;
  source: string;
};

type AdminLocationHistoryPayload = {
  attached: boolean;
  channelNumber: number;
  characterName: string;
  liveFix: LiveGpsFix;
  days: DayLocationHistory[];
  recordedFixes: RecordedGpsFixView[];
  stats: {
    daysCount: number;
    totalDistanceMeters: number;
    totalVisits: number;
    recordedFixCount: number;
  };
};

const getAdminCharacterLocationHistoryRef = makeFunctionReference<
  'query',
  { token: string; channelNumber: number; daysCount?: number },
  AdminLocationHistoryPayload
>('geo/locationHistory:getAdminCharacterLocationHistory');

const exportCharacterLocationHistoryRef = makeFunctionReference<
  'query',
  { token: string; channelNumber: number; daysCount?: number; format?: string },
  { format: 'gpx' | 'timeline'; filename: string; contentType: string; body: string }
>('geo/locationHistory:exportCharacterLocationHistory');

const importLocationHistoryRef = makeFunctionReference<
  'mutation',
  { token: string; channelNumber: number; payload: string; source?: string; deviceId?: string },
  { channelNumber: number; characterName: string; format: string; importedCount: number }
>('geo/locationHistory:importLocationHistory');

const attachAllLocationHistoryRef = makeFunctionReference<
  'action',
  { token: string; seedCheckpoints?: boolean },
  { hubsProcessed: number; residentsAttached: number; checkpointsSeeded: number }
>('geo/locationHistory:attachAllLocationHistory');

const listPendingRepliesRef = makeFunctionReference<
  'query',
  { token: string; channelNumber?: number; limit?: number; includeSecrets?: boolean },
  { count: number; items: CommHistoryItem[] }
>('geo/realComms:listPendingReplies');

const approveAndSendCharacterReplyRef = makeFunctionReference<
  'action',
  { token: string; commId: string; subject?: string; body?: string },
  { channel: string; status: string; comm: CommHistoryItem }
>('geo/realCommsNode:approveAndSendCharacterReply');

const rejectCharacterReplyRef = makeFunctionReference<
  'mutation',
  { token: string; commId: string; reason?: string },
  CommHistoryItem
>('geo/realComms:rejectCharacterReply');

const getCharacterReplyAllowlistRef = makeFunctionReference<
  'query',
  { token: string; channelNumber?: number; hubSlug?: string; idx?: number; includeSecrets?: boolean },
  {
    channelNumber: number;
    count: number;
    maskedAllowlist: string[];
    allowlist?: string[];
  }
>('geo/realComms:getCharacterReplyAllowlist');

const setCharacterReplyAllowlistRef = makeFunctionReference<
  'mutation',
  { token: string; channelNumber?: number; hubSlug?: string; idx?: number; allowlist: string[] },
  {
    channelNumber: number;
    allowlistCount: number;
    maskedAllowlist: string[];
  }
>('geo/realComms:setCharacterReplyAllowlist');

const getAdminCharacterCameraRollRef = makeFunctionReference<
  'query',
  { token: string; channelNumber: number; count?: number },
  {
    channelNumber: number;
    characterName: string;
    hubSlug?: string;
    handset: HandsetProfile;
    calendarUrl: string;
    shots: CameraRollShot[];
  }
>('geo/calendarAndPhotos:getAdminCharacterCameraRoll');

const renderAdminCharacterPhotoJpegRef = makeFunctionReference<
  'query',
  { token: string; channelNumber: number; shotIndex?: number },
  {
    channelNumber: number;
    characterName: string;
    filename: string;
    byteLength: number;
    base64Jpeg: string;
  }
>('geo/calendarAndPhotos:renderAdminCharacterPhotoJpeg');

const getPublicCharacterIcsRef = makeFunctionReference<
  'query',
  { channelNumber: number; daysCount?: number },
  { channelNumber: number; characterName: string; filename: string; calendarUrl: string; ics: string }
>('geo/calendarAndPhotos:getPublicCharacterIcs');

const attachAllCalendarsRef = makeFunctionReference<
  'action',
  { token: string; overwrite?: boolean },
  { hubsProcessed: number; residentsTotal: number; residentsUpdated: number }
>('geo/calendarAndPhotos:attachAllCalendars');

type AdminCharacterDeviceView = {
  _id: string;
  channelNumber: number;
  deviceId: string;
  runtimeKind: string;
  powerState: string;
  make: string;
  model: string;
  marketingName: string;
  buildFingerprint: string;
  maskedImei: string;
  imei?: string;
  androidId?: string;
  wifiMac?: string;
  wifiSsid?: string;
  mccMnc: string;
  simOperatorName: string;
  modemSlot: string;
  adbPort: number;
  timezone: string;
  egressMode: string;
  maskedPinnedExitIp?: string;
  pinnedExitIp?: string;
  stickyIpCidr?: string;
  expectedAsn?: string;
  maskedProxyEndpoint?: string;
  proxyEndpoint?: string;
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
  lastLockReason?: string;
  maskedLastObservedIp?: string;
  lastSessionCheckAt?: number;
  updatedAt: number;
};

const getAdminCharacterDeviceRef = makeFunctionReference<
  'query',
  { token: string; channelNumber: number; includeSecrets?: boolean },
  { attached: boolean; channelNumber: number; characterName: string; device: AdminCharacterDeviceView }
>('geo/androidDevices:getAdminCharacterDevice');

const configureCharacterDeviceRef = makeFunctionReference<
  'mutation',
  {
    token: string;
    channelNumber: number;
    runtimeKind?: string;
    egressMode?: string;
    pinnedExitIp?: string;
    stickyIpCidr?: string;
    expectedAsn?: string;
    proxyEndpoint?: string;
    modemSlot?: string;
  },
  AdminCharacterDeviceView
>('geo/androidDevices:configureCharacterDevice');

const exportBindingsWithSecretsRef = makeFunctionReference<
  'mutation',
  { token: string; hubSlug?: string; onlyConnected?: boolean },
  any
>('geo/admin:exportBindingsWithSecrets');

const exportAdminDeviceBundleRef = makeFunctionReference<
  'mutation',
  { token: string; channelNumber: number },
  {
    channelNumber: number;
    characterName: string;
    deviceId: string;
    instanceDirName: string;
    liveLat: number;
    liveLng: number;
    device: AdminCharacterDeviceView;
    files: Record<string, string>;
  }
>('geo/androidDevices:exportAdminDeviceBundle');

const attachAllCharacterDevicesRef = makeFunctionReference<
  'action',
  { token: string; overwrite?: boolean },
  { hubsProcessed: number; residentsAttached: number; created: number; updated: number }
>('geo/androidDevices:attachAllCharacterDevices');

const recordDeviceSessionHeartbeatRef = makeFunctionReference<
  'mutation',
  {
    token: string;
    channelNumber: number;
    deviceId: string;
    observedIp: string;
    observedAsn?: string;
    lat: number;
    lng: number;
    ipRegionState?: string;
    timezone?: string;
  },
  { allowed: boolean; status: string; reason: string; deviceId: string }
>('geo/androidDevices:recordDeviceSessionHeartbeat');

type AdminGmailSignupPlan = {
  channelNumber: number;
  characterName: string;
  profile: {
    channelNumber: number;
    characterName: string;
    firstName: string;
    lastName: string;
    birthDate: string;
    hubSlug: string;
    city: string;
    state: 'NC' | 'SC';
    postal: string;
    homeAddress: string;
    homeLat: number;
    homeLng: number;
    signupLat: number;
    signupLng: number;
    distanceFromHomeM: number;
    timezone: string;
    deviceId: string;
    handsetMarketingName: string;
    wifiSsid?: string;
    wifiBssid?: string;
    maskedWifiBssid?: string;
    candidateEmails: string[];
    recoveryEmail?: string;
    recoveryPhone?: string;
    maskedRecoveryPhone?: string;
    operatorSteps: string[];
  };
  deviceLock: {
    deviceId: string;
    runtimeKind: string;
    egressMode: string;
    lockComplianceStatus: string;
    stickyIpCidr?: string;
    maskedPinnedExitIp?: string;
    expectedAsn?: string;
    maskedProxyEndpoint?: string;
    proxyEndpoint?: string;
  };
  prepared: {
    preparedAt: number;
    signupLat: number;
    signupLng: number;
    stickyIpCidr?: string;
    maskedExitIp?: string;
    exitIp?: string;
    asn?: string;
    maskedProxyEndpoint?: string;
    proxyEndpoint?: string;
  } | null;
  sealed: {
    email: string;
    signupState: 'sealed';
    signupDeviceId: string;
    signupHomeAddress: string;
    signupHomeLat: number;
    signupHomeLng: number;
    signupHubSlug: string;
    signupCity: string;
    signupRegionState: string;
    signupTimezone: string;
    signupStickyCidr: string;
    maskedSignupExitIp?: string;
    signupExitIp?: string;
    signupAsn?: string;
    signupCompletedAt?: number;
  } | null;
};

const getAdminGmailSignupPlanRef = makeFunctionReference<
  'query',
  { token: string; channelNumber: number; includeSecrets?: boolean },
  AdminGmailSignupPlan
>('geo/gmailSignup:getAdminGmailSignupPlan');

const prepareCharacterGmailSignupRef = makeFunctionReference<
  'action',
  {
    token: string;
    channelNumber: number;
    proxyEndpoint?: string;
    observedIp?: string;
    observedAsn?: string;
    ipRegionState?: string;
    timezone?: string;
  },
  {
    ok: boolean;
    channelNumber: number;
    characterName: string;
    deviceId: string;
    stickyIpCidr: string;
    maskedExitIp?: string;
    asn?: string;
    signupLat: number;
    signupLng: number;
    distanceFromHomeM: number;
    profile: AdminGmailSignupPlan['profile'];
  }
>('geo/realCommsNode:prepareCharacterGmailSignup');

const completeCharacterGmailSignupRef = makeFunctionReference<
  'action',
  {
    token: string;
    channelNumber: number;
    email: string;
    password?: string;
    appPassword?: string;
    totpSecret?: string;
    recoveryEmail?: string;
    recoveryPhone?: string;
    oauthRefreshToken?: string;
    proxyEndpoint?: string;
    observedIp?: string;
    observedAsn?: string;
    ipRegionState?: string;
    notes?: string;
  },
  {
    ok: boolean;
    channelNumber: number;
    characterName: string;
    gmail: {
      email: string;
      signupState?: string;
      signupStickyCidr?: string;
      signupDeviceId?: string;
      maskedSignupExitIp?: string;
    };
    liveVerification?: {
      ok: boolean;
      verificationState: string;
      unseenCount?: number;
      latencyMs?: number;
      maskedExitIp?: string;
      error?: string;
    } | null;
  }
>('geo/realCommsNode:completeCharacterGmailSignup');

type OperatorAlertItem = {
  _id: string;
  channelNumber?: number;
  characterName?: string;
  category: string;
  severity: string;
  status: string;
  message: string;
  remediationCmd?: string;
  occurrences: number;
  updatedAt: number;
};

const listOperatorAlertsRef = makeFunctionReference<
  'query',
  { token: string; status?: string; limit?: number },
  { status: string; count: number; items: OperatorAlertItem[] }
>('geo/operatorAlerts:listOperatorAlerts');

const resolveOperatorAlertRef = makeFunctionReference<
  'mutation',
  { token: string; alertId: string },
  { ok: boolean; alertId: string; status: string }
>('geo/operatorAlerts:resolveOperatorAlert');

type RosterFilter =
  | 'all'
  | 'fully_connected'
  | 'missing_esim'
  | 'missing_gmail'
  | 'unconnected'
  | 'attention'
  | 'ip_locked'
  | 'ip_unlocked'
  | 'blocked';

type ReplyEditEntry = {
  subject: string;
  body: string;
  subjectEdited: boolean;
  bodyEdited: boolean;
};

function maskIpv4Display(ip?: string): string | undefined {
  if (!ip) return undefined;
  const trimmed = ip.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes('*') || trimmed.includes('x')) return trimmed;
  const parts = trimmed.split('.');
  if (parts.length === 4) return `${parts[0]}.${parts[1]}.${parts[2]}.xxx`;
  return '***';
}

const PAGE_SIZE = 50;

function parseCsvRow(line: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseCsvLines(text: string): string[][] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map(parseCsvRow);
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(href);
}

export default function AdminConsole({
  initialChannel,
  onSelectChannel,
  onTuneChannel,
  onExit,
}: {
  initialChannel: number;
  onSelectChannel: (ch: number) => void;
  onTuneChannel: (ch: number) => void;
  onExit: () => void;
}) {
  const convex = useConvex();
  const [token, setToken] = useState(() => localStorage.getItem('aitown_admin_token') ?? '');
  const [tokenDraft, setTokenDraft] = useState(token);
  const tokenCheck = useQuery(api.geo.admin.checkToken, token ? { token } : 'skip');
  const unlocked = tokenCheck?.ok === true;

  const [hubFilter, setHubFilter] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<RosterFilter>('all');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [selectedCh, setSelectedCh] = useState<number>(initialChannel || 1);
  const [revealSecrets, setRevealSecrets] = useState(false);

  const [showImportModal, setShowImportModal] = useState(false);
  const [showGpsImportModal, setShowGpsImportModal] = useState(false);
  const [showApiModal, setShowApiModal] = useState(false);
  const [selectedDayIdx, setSelectedDayIdx] = useState<number>(6);
  const [replyEdits, setReplyEdits] = useState<Record<string, ReplyEditEntry>>({});
  const [stalwartReplyOpen, setStalwartReplyOpen] = useState<Record<string, boolean>>({});
  const [stalwartReplyDrafts, setStalwartReplyDrafts] = useState<
    Record<string, { subject: string; body: string }>
  >({});
  const [stalwartReplyFeedback, setStalwartReplyFeedback] = useState<
    Record<string, { kind: 'ok' | 'err'; text: string }>
  >({});
  const [refreshedComms, setRefreshedComms] = useState<{ items: CommHistoryItem[] } | null>(null);
  const [allowlistDraft, setAllowlistDraft] = useState('');
  const [flash, setFlash] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [adminView, setAdminView] = useState<'identity' | 'autonomy' | 'community'>('identity');

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setOffset(0);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    setOffset(0);
  }, [hubFilter, statusFilter]);

  const overview = useQuery(api.geo.admin.overview, unlocked ? { token } : 'skip');
  const roster = useQuery(
    api.geo.admin.listCharacters,
    unlocked
      ? {
          token,
          hubSlug: hubFilter || undefined,
          search: debouncedSearch || undefined,
          filter: statusFilter,
          limit: PAGE_SIZE,
          offset,
        }
      : 'skip',
  );
  const pool = useQuery(api.geo.admin.listPool, unlocked ? { token } : 'skip');
  const detail = useQuery(
    api.geo.admin.getCharacterConnection,
    unlocked
      ? {
          token,
          channelNumber: selectedCh,
          includeSecrets: revealSecrets,
        }
      : 'skip',
  );
  const commsHistory = useQuery(
    listCharacterCommsRef,
    unlocked
      ? {
          token,
          channelNumber: selectedCh,
          limit: 20,
          includeSecrets: revealSecrets,
        }
      : 'skip',
  );
  const locHistory = useQuery(
    getAdminCharacterLocationHistoryRef,
    unlocked
      ? {
          token,
          channelNumber: selectedCh,
          daysCount: 7,
        }
      : 'skip',
  );
  const pendingReplies = useQuery(
    listPendingRepliesRef,
    unlocked
      ? {
          token,
          limit: 25,
          includeSecrets: revealSecrets,
        }
      : 'skip',
  );
  const replyAllowlist = useQuery(
    getCharacterReplyAllowlistRef,
    unlocked
      ? {
          token,
          channelNumber: selectedCh,
          includeSecrets: revealSecrets,
        }
      : 'skip',
  );
  const cameraRoll = useQuery(
    getAdminCharacterCameraRollRef,
    unlocked
      ? {
          token,
          channelNumber: selectedCh,
          count: 5,
        }
      : 'skip',
  );
  const androidDevice = useQuery(
    getAdminCharacterDeviceRef,
    unlocked
      ? {
          token,
          channelNumber: selectedCh,
          includeSecrets: revealSecrets,
        }
      : 'skip',
  );
  const gmailSignupPlan = useQuery(
    getAdminGmailSignupPlanRef,
    unlocked
      ? {
          token,
          channelNumber: selectedCh,
          includeSecrets: revealSecrets,
        }
      : 'skip',
  );
  const openAlerts = useQuery(
    listOperatorAlertsRef,
    unlocked ? { token, status: 'open', limit: 25 } : 'skip',
  );

  const connectEsimMut = useMutation(api.geo.admin.connectEsim);
  const disconnectEsimMut = useMutation(api.geo.admin.disconnectEsim);
  const connectGmailMut = useMutation(api.geo.admin.connectGmail);
  const disconnectGmailMut = useMutation(api.geo.admin.disconnectGmail);
  const verifyGmailMut = useMutation(api.geo.admin.verifyGmailConnection);
  const importPoolMut = useMutation(api.geo.admin.importPool);
  const assignFromPoolMut = useMutation(api.geo.admin.assignFromPool);
  const queueSmsMut = useMutation(queueCharacterSmsRef);
  const sendGmailAct = useAction(sendCharacterGmailRef);
  const pollGmailAct = useAction(pollCharacterGmailInboxRef);
  const testGmailAct = useAction(testGmailConnectionRef);
  const importLocHistoryMut = useMutation(importLocationHistoryRef);
  const attachAllLocHistoryAct = useAction(attachAllLocationHistoryRef);
  const approveReplyAct = useAction(approveAndSendCharacterReplyRef);
  const rejectReplyMut = useMutation(rejectCharacterReplyRef);
  const setReplyAllowlistMut = useMutation(setCharacterReplyAllowlistRef);
  const attachAllCalendarsAct = useAction(attachAllCalendarsRef);
  const configureDeviceMut = useMutation(configureCharacterDeviceRef);
  const attachAllDevicesAct = useAction(attachAllCharacterDevicesRef);
  const recordDeviceHeartbeatMut = useMutation(recordDeviceSessionHeartbeatRef);
  const prepareGmailSignupAct = useAction(prepareCharacterGmailSignupRef);
  const completeGmailSignupAct = useAction(completeCharacterGmailSignupRef);
  const resolveAlertMut = useMutation(resolveOperatorAlertRef);

  // Selected character form state - eSIM
  const [esimForm, setEsimForm] = useState({
    carrier: '',
    phoneNumber: '',
    iccid: '',
    lpaUri: '',
    smdpAddress: '',
    matchingId: '',
    confirmationCode: '',
    eid: '',
    deviceId: '',
    planName: '',
    status: 'active',
    refillIntervalDays: '30',
    notes: '',
    reassign: false,
  });

  // Selected character form state - Gmail
  const [gmailForm, setGmailForm] = useState({
    email: '',
    warmupStatus: 'active',
    password: '',
    appPassword: '',
    totpSecret: '',
    recoveryEmail: '',
    recoveryPhone: '',
    oauthRefreshToken: '',
    localGuideLevel: '0',
    challengeCount: '0',
    proxyEndpoint: '',
    deviceId: '',
    notes: '',
    reassign: false,
  });

  const [emailDraft, setEmailDraft] = useState({
    toEmail: '',
    subject: '',
    body: '',
    prompt: '',
  });
  const [smsDraft, setSmsDraft] = useState({
    toPhone: '',
    body: '',
  });
  const [deviceForm, setDeviceForm] = useState({
    runtimeKind: 'redroid_arm64',
    egressMode: 'lte_modem_netns',
    pinnedExitIp: '',
    stickyIpCidr: '',
    expectedAsn: '',
    proxyEndpoint: '',
    modemSlot: '',
  });
  const [guardProbeIp, setGuardProbeIp] = useState('');
  const [signupProbeOverride, setSignupProbeOverride] = useState({
    observedIp: '',
    observedAsn: '',
    ipRegionState: '',
  });

  // Reset secret reveal & clear flash when switching characters
  useEffect(() => {
    setRevealSecrets(false);
    setFlash(null);
    setSelectedDayIdx(6);
    setEmailDraft({ toEmail: '', subject: '', body: '', prompt: '' });
    setSmsDraft({ toPhone: '', body: '' });
    setAllowlistDraft('');
    setSignupProbeOverride({ observedIp: '', observedAsn: '', ipRegionState: '' });
  }, [selectedCh]);

  // Populate forms when detail changes
  useEffect(() => {
    if (!detail) return;
    const e = detail.esim;
    setEsimForm({
      carrier: e?.carrier ?? '',
      phoneNumber: e?.phoneNumber ?? '',
      iccid: e?.iccid ?? '',
      lpaUri: e?.lpaUri ?? '',
      smdpAddress: e?.smdpAddress ?? '',
      matchingId: e?.matchingId ?? '',
      confirmationCode: e?.confirmationCode ?? '',
      eid: e?.eid ?? '',
      deviceId: e?.deviceId ?? '',
      planName: e?.planName ?? '',
      status: e?.status ?? 'active',
      refillIntervalDays: e?.refillIntervalDays ? String(e.refillIntervalDays) : '30',
      notes: e?.notes ?? '',
      reassign: false,
    });

    const g = detail.gmail;
    setGmailForm({
      email: g?.email ?? '',
      warmupStatus: g?.warmupStatus ?? 'active',
      password: g?.password ?? '',
      appPassword: g?.appPassword ?? '',
      totpSecret: g?.totpSecret ?? '',
      recoveryEmail: g?.recoveryEmail ?? '',
      recoveryPhone: g?.recoveryPhone ?? '',
      oauthRefreshToken: g?.oauthRefreshToken ?? '',
      localGuideLevel: g?.localGuideLevel !== undefined ? String(g.localGuideLevel) : '0',
      challengeCount: g?.challengeCount !== undefined ? String(g.challengeCount) : '0',
      proxyEndpoint: g?.proxyEndpoint ?? '',
      deviceId: g?.deviceId ?? '',
      notes: g?.notes ?? '',
      reassign: false,
    });
  }, [
    detail?.character._id,
    detail?.esim?.updatedAt,
    detail?.gmail?.updatedAt,
    revealSecrets,
  ]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!androidDevice?.device) return;
    const d = androidDevice.device;
    setDeviceForm({
      runtimeKind: d.runtimeKind || 'redroid_arm64',
      egressMode: d.egressMode || 'lte_modem_netns',
      pinnedExitIp: d.pinnedExitIp ?? '',
      stickyIpCidr: d.stickyIpCidr ?? '',
      expectedAsn: d.expectedAsn ?? '',
      proxyEndpoint: d.proxyEndpoint ?? '',
      modemSlot: d.modemSlot ?? '',
    });
  }, [androidDevice?.device.deviceId, androidDevice?.device.updatedAt, revealSecrets]); // eslint-disable-line react-hooks/exhaustive-deps

  // Live 1-second TOTP ticker when TOTP secret is revealed or fetched via verify/totp
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [serverTotp, setServerTotp] = useState<{
    code: string;
    remainingSeconds: number;
    fetchedAt: number;
  } | null>(null);

  useEffect(() => {
    setServerTotp(null);
  }, [selectedCh, revealSecrets]);

  useEffect(() => {
    if (!detail?.gmail?.hasTotpSecret && !gmailForm.totpSecret.trim()) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [detail?.gmail?.hasTotpSecret, gmailForm.totpSecret]);

  const liveTotp = useMemo(() => {
    const candidateSecret = gmailForm.totpSecret.trim() || detail?.gmail?.totpSecret;
    if (candidateSecret) {
      try {
        return generateTotpCode(candidateSecret, nowTick);
      } catch {
        return null;
      }
    }
    if (serverTotp) {
      const elapsed = Math.floor((nowTick - serverTotp.fetchedAt) / 1000);
      const rem = serverTotp.remainingSeconds - elapsed;
      if (rem > 0) {
        return { code: serverTotp.code, periodSeconds: 30, remainingSeconds: rem };
      }
    }
    return null;
  }, [gmailForm.totpSecret, detail?.gmail?.totpSecret, nowTick, serverTotp]);

  async function handleFetchTotpOnce() {
    setBusyAction('totp');
    setFlash(null);
    try {
      const res = await convex.query(api.geo.admin.generateTotp, {
        token,
        channelNumber: selectedCh,
        nowMs: Date.now(),
      });
      setServerTotp({
        code: res.code,
        remainingSeconds: res.remainingSeconds,
        fetchedAt: Date.now(),
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSaveEsim(e: React.FormEvent) {
    e.preventDefault();
    setBusyAction('esim');
    setFlash(null);
    try {
      const refill = Number(esimForm.refillIntervalDays);
      await connectEsimMut({
        token,
        channelNumber: selectedCh,
        carrier: esimForm.carrier,
        phoneNumber: esimForm.phoneNumber,
        iccid: esimForm.iccid || undefined,
        lpaUri: esimForm.lpaUri || undefined,
        smdpAddress: esimForm.smdpAddress || undefined,
        matchingId: esimForm.matchingId || undefined,
        confirmationCode: esimForm.confirmationCode || undefined,
        eid: esimForm.eid || undefined,
        deviceId: esimForm.deviceId || undefined,
        planName: esimForm.planName || undefined,
        status: esimForm.status,
        refillIntervalDays: Number.isFinite(refill) && refill > 0 ? refill : undefined,
        notes: esimForm.notes || undefined,
        reassign: esimForm.reassign,
      });
      setFlash({ kind: 'ok', text: `Connected real eSIM to ${formatCh(selectedCh)}.` });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDisconnectEsim(mode: 'pool' | 'retire' | 'delete') {
    setBusyAction('esim-disc');
    setFlash(null);
    try {
      await disconnectEsimMut({ token, channelNumber: selectedCh, mode });
      setFlash({
        kind: 'ok',
        text:
          mode === 'pool'
            ? `Returned ${formatCh(selectedCh)} eSIM to unassigned pool.`
            : mode === 'retire'
              ? `Retired ${formatCh(selectedCh)} eSIM.`
              : `Deleted ${formatCh(selectedCh)} eSIM record.`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSaveGmail(e: React.FormEvent) {
    e.preventDefault();
    setBusyAction('gmail');
    setFlash(null);
    try {
      const guideLvl = Number(gmailForm.localGuideLevel);
      const challenges = Number(gmailForm.challengeCount);
      await connectGmailMut({
        token,
        channelNumber: selectedCh,
        email: gmailForm.email,
        warmupStatus: gmailForm.warmupStatus,
        password: gmailForm.password ? gmailForm.password : undefined,
        appPassword: gmailForm.appPassword ? gmailForm.appPassword : undefined,
        totpSecret: gmailForm.totpSecret ? gmailForm.totpSecret : undefined,
        recoveryEmail: gmailForm.recoveryEmail || undefined,
        recoveryPhone: gmailForm.recoveryPhone || undefined,
        oauthRefreshToken: gmailForm.oauthRefreshToken ? gmailForm.oauthRefreshToken : undefined,
        localGuideLevel: Number.isFinite(guideLvl) ? guideLvl : undefined,
        challengeCount: Number.isFinite(challenges) ? challenges : undefined,
        proxyEndpoint: gmailForm.proxyEndpoint || undefined,
        deviceId: gmailForm.deviceId || undefined,
        notes: gmailForm.notes || undefined,
        reassign: gmailForm.reassign,
      });
      setFlash({ kind: 'ok', text: `Connected real Gmail account to ${formatCh(selectedCh)}.` });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDisconnectGmail(mode: 'pool' | 'retire' | 'delete') {
    setBusyAction('gmail-disc');
    setFlash(null);
    try {
      await disconnectGmailMut({ token, channelNumber: selectedCh, mode });
      setFlash({
        kind: 'ok',
        text:
          mode === 'pool'
            ? `Returned ${formatCh(selectedCh)} Gmail to unassigned pool.`
            : mode === 'retire'
              ? `Retired ${formatCh(selectedCh)} Gmail.`
              : `Deleted ${formatCh(selectedCh)} Gmail record.`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handlePrepareHomeSignup() {
    setBusyAction('gmail-signup-prepare');
    setFlash(null);
    try {
      const proxyCandidate =
        gmailForm.proxyEndpoint.trim() || deviceForm.proxyEndpoint.trim() || undefined;
      const res = await prepareGmailSignupAct({
        token,
        channelNumber: selectedCh,
        proxyEndpoint: proxyCandidate,
        observedIp: signupProbeOverride.observedIp.trim() || undefined,
        observedAsn: signupProbeOverride.observedAsn.trim() || undefined,
        ipRegionState: signupProbeOverride.ipRegionState.trim() || undefined,
      });
      setGmailForm((prev) => ({
        ...prev,
        email: prev.email.trim() || res.profile?.candidateEmails?.[0] || '',
        recoveryEmail: prev.recoveryEmail.trim() || res.profile?.recoveryEmail || '',
        deviceId: res.deviceId || prev.deviceId,
        proxyEndpoint: proxyCandidate ?? prev.proxyEndpoint,
      }));
      setFlash({
        kind: 'ok',
        text: `Home origin locked for ${formatCh(selectedCh)} on ${res.stickyIpCidr} (${res.distanceFromHomeM}m from home). Complete signup on ${res.deviceId} via scrcpy, then click Seal Signed-Up Gmail to Home Origin.`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCompleteHomeSignup() {
    if (!gmailForm.email.trim()) {
      setFlash({
        kind: 'err',
        text: 'Enter the newly signed-up Gmail address (or pick a candidate handle) before sealing.',
      });
      return;
    }
    setBusyAction('gmail-signup-seal');
    setFlash(null);
    try {
      const proxyCandidate =
        gmailForm.proxyEndpoint.trim() || deviceForm.proxyEndpoint.trim() || undefined;
      const res = await completeGmailSignupAct({
        token,
        channelNumber: selectedCh,
        email: gmailForm.email.trim(),
        password: gmailForm.password || undefined,
        appPassword: gmailForm.appPassword || undefined,
        totpSecret: gmailForm.totpSecret || undefined,
        recoveryEmail: gmailForm.recoveryEmail.trim() || undefined,
        recoveryPhone: gmailForm.recoveryPhone.trim() || undefined,
        oauthRefreshToken: gmailForm.oauthRefreshToken || undefined,
        proxyEndpoint: proxyCandidate,
        observedIp: signupProbeOverride.observedIp.trim() || undefined,
        observedAsn: signupProbeOverride.observedAsn.trim() || undefined,
        ipRegionState: signupProbeOverride.ipRegionState.trim() || undefined,
        notes: gmailForm.notes.trim() || undefined,
      });
      const liveNote = res.liveVerification
        ? res.liveVerification.ok
          ? ` Live IMAPS/SMTPS verified (${res.liveVerification.latencyMs}ms).`
          : ` Live auth note: ${res.liveVerification.error ?? 'check App Password'}.`
        : '';
      setFlash({
        kind: res.liveVerification && !res.liveVerification.ok ? 'err' : 'ok',
        text: `Sealed ${res.gmail.email} permanently to ${res.gmail.signupDeviceId} on ${res.gmail.signupStickyCidr}.${liveNote}`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleVerifyGmail() {
    setBusyAction('verify');
    setFlash(null);
    try {
      const res = await verifyGmailMut({
        token,
        channelNumber: selectedCh,
        includeSecrets: revealSecrets,
      });
      if (revealSecrets && res.totp) {
        setServerTotp({
          code: res.totp.code,
          remainingSeconds: res.totp.remainingSeconds,
          fetchedAt: Date.now(),
        });
      }
      setFlash({
        kind: 'ok',
        text: `Verified ${res.email}: state = ${res.verificationState}.`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleTestLiveGmail() {
    setBusyAction('gmail-live-test');
    setFlash(null);
    const startedAt = Date.now();
    try {
      const res = await testGmailAct({
        token,
        channelNumber: selectedCh,
        includeSecrets: revealSecrets,
      });
      if (revealSecrets && res?.totp) {
        setServerTotp({
          code: res.totp.code,
          remainingSeconds: res.totp.remainingSeconds,
          fetchedAt: Date.now(),
        });
      }
      const emailLabel = res?.email ?? detail?.gmail?.email ?? formatCh(selectedCh);
      const latencyMs =
        res?.latencyMs ??
        res?.totalLatencyMs ??
        (typeof res?.imapLatencyMs === 'number'
          ? res.imapLatencyMs + (res?.smtpLatencyMs ?? 0)
          : undefined) ??
        (typeof res?.imap?.latencyMs === 'number'
          ? res.imap.latencyMs + (res?.smtp?.latencyMs ?? 0)
          : undefined) ??
        Math.max(1, Date.now() - startedAt);
      const unseen =
        res?.unseenCount ??
        res?.unseenTotal ??
        res?.imap?.unseenCount ??
        res?.imap?.unseenTotal ??
        0;
      const exitLabel =
        res?.maskedExitIp ??
        res?.exit?.maskedExitIp ??
        res?.exit?.maskedIp ??
        maskIpv4Display(res?.exitIp) ??
        androidDevice?.device.maskedPinnedExitIp ??
        'tunnel';
      setFlash({
        kind: 'ok',
        text: `Live IMAPS/SMTPS verified for ${emailLabel} in ${latencyMs}ms (${unseen} unseen in inbox · exit IP ${exitLabel}).`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleAssignFromPool(opts: {
    esimId?: string;
    gmailId?: string;
    autoPick?: boolean;
  }) {
    setBusyAction('pool-assign');
    setFlash(null);
    try {
      const res = await assignFromPoolMut({
        token,
        channelNumber: selectedCh,
        ...opts,
      });
      const parts: string[] = [];
      if (res.esim) parts.push(`eSIM ${res.esim.maskedPhone}`);
      if (res.gmail) parts.push(`Gmail ${res.gmail.email}`);
      setFlash({
        kind: 'ok',
        text: `Assigned ${parts.join(' + ')} to ${formatCh(selectedCh)}.`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleExportJson(withSecrets: boolean) {
    setBusyAction('export');
    setFlash(null);
    try {
      const bundle = withSecrets
        ? await convex.mutation(exportBindingsWithSecretsRef, {
            token,
            hubSlug: hubFilter || undefined,
            onlyConnected: true,
          })
        : await convex.query(api.geo.admin.exportBindings, {
            token,
            hubSlug: hubFilter || undefined,
            onlyConnected: true,
            includeSecrets: false,
          });
      const blob = new Blob([JSON.stringify(bundle, null, 2)], {
        type: 'application/json',
      });
      const stamp = new Date().toISOString().slice(0, 10);
      triggerBrowserDownload(
        blob,
        `aitown-identities-${withSecrets ? 'secrets' : 'masked'}-${stamp}.json`,
      );
      setFlash({
        kind: 'ok',
        text: `Exported ${bundle.count} connected character bindings (${withSecrets ? 'unmasked' : 'masked'}).`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function copyText(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setFlash({ kind: 'ok', text: `Copied ${label} to clipboard.` });
    } catch {
      setFlash({ kind: 'err', text: `Clipboard write blocked by browser.` });
    }
  }

  async function handleSendGmail(mode: 'send' | 'llm-send' | 'dry-run') {
    if (!emailDraft.toEmail.trim()) {
      setFlash({ kind: 'err', text: 'Enter a recipient email address first.' });
      return;
    }
    setBusyAction(`email-${mode}`);
    setFlash(null);
    try {
      const res: any = await sendGmailAct({
        token,
        channelNumber: selectedCh,
        toEmail: emailDraft.toEmail.trim(),
        subject: emailDraft.subject.trim() || undefined,
        body: emailDraft.body.trim() || undefined,
        draftWithLlm: mode === 'llm-send' || mode === 'dry-run',
        prompt: emailDraft.prompt.trim() || undefined,
        dryRun: mode === 'dry-run',
      });
      if (res.dryRun) {
        setEmailDraft((prev) => ({
          ...prev,
          subject: res.subject ?? prev.subject,
          body: res.body ?? prev.body,
        }));
        setFlash({
          kind: 'ok',
          text: `Drafted email in ${detail?.character.name ?? formatCh(selectedCh)}'s voice. Review and click Send Real Email.`,
        });
      } else {
        setEmailDraft((prev) => ({ ...prev, body: '', prompt: '' }));
        setFlash({
          kind: 'ok',
          text: `Sent real Gmail from ${detail?.gmail?.email ?? formatCh(selectedCh)}.`,
        });
      }
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handlePollGmail() {
    setBusyAction('email-poll');
    setFlash(null);
    try {
      const res: any = await pollGmailAct({
        token,
        channelNumber: selectedCh,
        maxMessages: 5,
      });
      setFlash({
        kind: 'ok',
        text: `Polled ${res.email}: ${res.ingested} new unseen emails ingested (${res.unseenTotal} unseen in inbox).`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleQueueSms(e: React.FormEvent) {
    e.preventDefault();
    setBusyAction('sms-send');
    setFlash(null);
    try {
      const res = await queueSmsMut({
        token,
        channelNumber: selectedCh,
        toPhone: smsDraft.toPhone,
        body: smsDraft.body,
      });
      setSmsDraft((prev) => ({ ...prev, body: '' }));
      setFlash({
        kind: 'ok',
        text: `Queued real SMS to ${res.maskedPeerAddress} for phone-farm Gammu dispatch.`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleExportLocationHistory(format: 'timeline' | 'gpx') {
    setBusyAction(`gps-export-${format}`);
    setFlash(null);
    try {
      const exported = await convex.query(exportCharacterLocationHistoryRef, {
        token,
        channelNumber: selectedCh,
        daysCount: 7,
        format,
      });
      const blob = new Blob([exported.body], { type: exported.contentType });
      triggerBrowserDownload(blob, exported.filename);
      setFlash({
        kind: 'ok',
        text: `Downloaded 7-day ${format === 'gpx' ? 'GPX 1.1 GPS track' : 'Google Timeline.json'} for ${formatCh(selectedCh)}.`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSyncAllLocationHistory() {
    setBusyAction('gps-sync-all');
    setFlash(null);
    try {
      const res = await attachAllLocHistoryAct({ token, seedCheckpoints: true });
      setFlash({
        kind: 'ok',
        text: `Synced Google Location History across ${res.residentsAttached} characters in ${res.hubsProcessed} hubs (${res.checkpointsSeeded} new GPS fixes recorded).`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSyncAllCalendars() {
    setBusyAction('cal-sync-all');
    setFlash(null);
    try {
      const res = await attachAllCalendarsAct({ token, overwrite: false });
      setFlash({
        kind: 'ok',
        text: `Attached live RFC 5545 .ics calendar feeds across ${res.residentsTotal} characters in ${res.hubsProcessed} hubs.`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSyncAllDevices() {
    setBusyAction('dev-sync-all');
    setFlash(null);
    try {
      const res = await attachAllDevicesAct({ token, overwrite: false });
      setFlash({
        kind: 'ok',
        text: `Provisioned 1:1 Android phone & sticky-IP/geo-lock profiles across ${res.residentsAttached} characters in ${res.hubsProcessed} hubs.`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSaveDeviceLock(e: React.FormEvent) {
    e.preventDefault();
    setBusyAction('dev-save');
    setFlash(null);
    try {
      const hasHiddenIp = !revealSecrets && Boolean(androidDevice?.device.maskedPinnedExitIp);
      const hasHiddenProxy = !revealSecrets && Boolean(androidDevice?.device.maskedProxyEndpoint);
      const saved = await configureDeviceMut({
        token,
        channelNumber: selectedCh,
        runtimeKind: deviceForm.runtimeKind,
        egressMode: deviceForm.egressMode,
        pinnedExitIp:
          hasHiddenIp && !deviceForm.pinnedExitIp.trim()
            ? undefined
            : deviceForm.pinnedExitIp.trim(),
        stickyIpCidr: deviceForm.stickyIpCidr.trim(),
        expectedAsn: deviceForm.expectedAsn.trim(),
        proxyEndpoint:
          hasHiddenProxy && !deviceForm.proxyEndpoint.trim()
            ? undefined
            : deviceForm.proxyEndpoint.trim(),
        modemSlot: deviceForm.modemSlot.trim() || undefined,
      });
      setFlash({
        kind: 'ok',
        text: `Saved 1:1 Android device & sticky-IP/geo lock for ${saved.deviceId} (${saved.marketingName}).`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleTestSessionGuard() {
    if (!androidDevice?.device || !detail) return;
    const ipCandidate = guardProbeIp.trim();
    if (!ipCandidate) {
      setFlash({ kind: 'err', text: 'Enter an observed public IPv4 address to test the session guard.' });
      return;
    }
    setBusyAction('dev-guard-test');
    setFlash(null);
    try {
      const lat =
        locHistory?.liveFix.lat ??
        detail.character.lastGpsLat ??
        androidDevice.device.geoLock.homeLat;
      const lng =
        locHistory?.liveFix.lng ??
        detail.character.lastGpsLng ??
        androidDevice.device.geoLock.homeLng;
      const res = await recordDeviceHeartbeatMut({
        token,
        channelNumber: selectedCh,
        deviceId: androidDevice.device.deviceId,
        observedIp: ipCandidate,
        observedAsn: androidDevice.device.expectedAsn,
        lat,
        lng,
        ipRegionState: androidDevice.device.geoLock.state,
        timezone: androidDevice.device.timezone,
      });
      setFlash({
        kind: res.allowed ? 'ok' : 'err',
        text: `${res.status}: ${res.reason}`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDownloadDeviceBundle() {
    setBusyAction('dev-bundle');
    setFlash(null);
    try {
      const bundle = await convex.mutation(exportAdminDeviceBundleRef, {
        token,
        channelNumber: selectedCh,
      });
      const blob = new Blob([JSON.stringify(bundle, null, 2)], {
        type: 'application/json; charset=utf-8',
      });
      triggerBrowserDownload(blob, `${bundle.deviceId}-redroid-killswitch-bundle.json`);
      setFlash({
        kind: 'ok',
        text: `Downloaded Redroid ARM64 + iptables sticky-IP kill-switch bundle for ${bundle.deviceId}.`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDownloadCalendarIcs() {
    setBusyAction('cal-dl');
    setFlash(null);
    try {
      const cal = await convex.query(getPublicCharacterIcsRef, {
        channelNumber: selectedCh,
        daysCount: 7,
      });
      const blob = new Blob([cal.ics], { type: 'text/calendar; charset=utf-8' });
      triggerBrowserDownload(blob, cal.filename);
      setFlash({
        kind: 'ok',
        text: `Downloaded 7-day .ics schedule (${cal.filename}) for ${formatCh(selectedCh)}.`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDownloadExifPhoto(shotIndex: number) {
    setBusyAction(`photo-${shotIndex}`);
    setFlash(null);
    try {
      const rendered = await convex.query(renderAdminCharacterPhotoJpegRef, {
        token,
        channelNumber: selectedCh,
        shotIndex,
      });
      const bytes = base64ToUint8Array(rendered.base64Jpeg);
      const blob = new Blob([bytes as unknown as BlobPart], { type: 'image/jpeg' });
      triggerBrowserDownload(blob, rendered.filename);
      setFlash({
        kind: 'ok',
        text: `Downloaded EXIF-geotagged JPEG ${rendered.filename} (${rendered.byteLength} bytes).`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleAddAllowlistSender(e: React.FormEvent) {
    e.preventDefault();
    const candidate = allowlistDraft.trim();
    if (!candidate) return;
    setBusyAction('allowlist-add');
    setFlash(null);
    try {
      const existing =
        revealSecrets && replyAllowlist?.allowlist
          ? replyAllowlist.allowlist
          : ((
              await convex.query(getCharacterReplyAllowlistRef, {
                token,
                channelNumber: selectedCh,
                includeSecrets: true,
              })
            ).allowlist ?? []);
      const res = await setReplyAllowlistMut({
        token,
        channelNumber: selectedCh,
        allowlist: [...existing, candidate],
      });
      setAllowlistDraft('');
      setFlash({
        kind: 'ok',
        text: `Updated ${formatCh(selectedCh)} auto-reply allowlist (${res.allowlistCount} trusted senders).`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRemoveAllowlistSender(sender: string) {
    if (!revealSecrets || !replyAllowlist?.allowlist) return;
    setBusyAction(`allowlist-rm-${sender}`);
    setFlash(null);
    try {
      const next = replyAllowlist.allowlist.filter((item) => item !== sender);
      const res = await setReplyAllowlistMut({
        token,
        channelNumber: selectedCh,
        allowlist: next,
      });
      setFlash({
        kind: 'ok',
        text: `Removed trusted sender from ${formatCh(selectedCh)} allowlist (${res.allowlistCount} remaining).`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleApproveReply(draft: CommHistoryItem, addSenderToAllowlist = false) {
    setBusyAction(addSenderToAllowlist ? `approve-allow-${draft._id}` : `approve-${draft._id}`);
    setFlash(null);
    try {
      const edited = replyEdits[draft._id];
      const operatorEditedBody = Boolean(edited?.bodyEdited);
      const operatorEditedSubject = Boolean(edited?.subjectEdited);
      const approveArgs: { token: string; commId: string; subject?: string; body?: string } = {
        token,
        commId: draft._id,
      };
      if (operatorEditedBody) {
        approveArgs.body = edited!.body.trim();
      } else if (revealSecrets) {
        approveArgs.body = draft.body;
      }
      if (draft.channel === 'gmail') {
        if (operatorEditedSubject && (revealSecrets || operatorEditedBody)) {
          approveArgs.subject = edited!.subject.trim() || undefined;
        } else if (revealSecrets) {
          approveArgs.subject = draft.subject || undefined;
        }
      }
      const res = await approveReplyAct(approveArgs);

      let allowlistedCh: number | null = null;
      if (addSenderToAllowlist && revealSecrets && draft.peerAddress) {
        const targetCh = draft.channelNumber ?? selectedCh;
        const currentList =
          targetCh === selectedCh && replyAllowlist?.allowlist
            ? replyAllowlist.allowlist
            : ((
                await convex.query(getCharacterReplyAllowlistRef, {
                  token,
                  channelNumber: targetCh,
                  includeSecrets: true,
                })
              ).allowlist ?? []);
        await setReplyAllowlistMut({
          token,
          channelNumber: targetCh,
          allowlist: [...currentList, draft.peerAddress],
        });
        allowlistedCh = targetCh;
      }

      setReplyEdits((prev) => {
        const copy = { ...prev };
        delete copy[draft._id];
        return copy;
      });
      setFlash({
        kind: 'ok',
        text: allowlistedCh
          ? `Approved ${res.channel === 'sms' ? 'SMS' : 'Gmail'} reply and added ${draft.maskedPeerAddress} to ${formatCh(allowlistedCh)} allowlist.`
          : res.channel === 'sms'
            ? 'Approved SMS reply and moved to Gammu outbox queue.'
            : 'Approved and sent real Gmail reply via SMTPS.',
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRejectReply(commId: string) {
    setBusyAction(`reject-${commId}`);
    setFlash(null);
    try {
      await rejectReplyMut({ token, commId, reason: 'Rejected in AdminConsole' });
      setReplyEdits((prev) => {
        const copy = { ...prev };
        delete copy[commId];
        return copy;
      });
      setFlash({ kind: 'ok', text: 'Rejected pending reply draft.' });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  useEffect(() => {
    setRefreshedComms(null);
  }, [commsHistory, selectedCh, revealSecrets]);

  useEffect(() => {
    setStalwartReplyOpen({});
    setStalwartReplyDrafts({});
    setStalwartReplyFeedback({});
  }, [selectedCh]);

  async function handleSendStalwartReply(msg: CommHistoryItem) {
    const rowId = (msg.commId ?? msg._id).trim();
    if (!rowId) return;
    const draft = stalwartReplyDrafts[rowId] ?? {
      subject: formatReplySubject(msg.subject),
      body: '',
    };
    if (!draft.body.trim()) {
      setStalwartReplyFeedback((prev) => ({
        ...prev,
        [rowId]: { kind: 'err', text: 'Reply body is required.' },
      }));
      return;
    }
    setBusyAction(`stalwart-reply-${rowId}`);
    setStalwartReplyFeedback((prev) => {
      const next = { ...prev };
      delete next[rowId];
      return next;
    });
    try {
      const payload = buildStalwartReplyPayload({
        item: msg,
        fallbackChannelNumber: selectedCh,
        subject: draft.subject,
        body: draft.body,
        allowUnmaskedToAddress: revealSecrets,
      });
      const res = await fetch(`${API_BASE}/admin-api/comms/stalwart/enqueue`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const text = await res.text();
      let parsed: { ok?: boolean; mailId?: string; error?: string; message?: string } | null = null;
      try {
        parsed = text
          ? (JSON.parse(text) as {
              ok?: boolean;
              mailId?: string;
              error?: string;
              message?: string;
            })
          : null;
      } catch {
        parsed = null;
      }
      if (!res.ok || (parsed && parsed.ok === false)) {
        throw new Error(parsed?.error ?? parsed?.message ?? `HTTP ${res.status}`);
      }
      const mailId = String(parsed?.mailId ?? 'queued');
      setStalwartReplyFeedback((prev) => ({
        ...prev,
        [rowId]: {
          kind: 'ok',
          text: `Queued reply via @aitown.tv (mailId: ${mailId})`,
        },
      }));
      setStalwartReplyOpen((prev) => ({ ...prev, [rowId]: false }));
      setStalwartReplyDrafts((prev) => {
        const next = { ...prev };
        delete next[rowId];
        return next;
      });
      try {
        const latest = await convex.query(listCharacterCommsRef, {
          token,
          channelNumber: selectedCh,
          limit: 20,
          includeSecrets: revealSecrets,
        });
        setRefreshedComms(latest);
      } catch {
        // Reactive useQuery subscription will also refresh commsHistory.
      }
    } catch (err) {
      setStalwartReplyFeedback((prev) => ({
        ...prev,
        [rowId]: { kind: 'err', text: formatErr(err) },
      }));
    } finally {
      setBusyAction(null);
    }
  }

  const effectiveCommsHistory = refreshedComms ?? commsHistory;

  if (!unlocked) {
    return (
      <div className="adm-shell">
        <div className="adm-lock-wrap">
          <div className="adm-lock-card">
            <div className="geo-kicker">aitown.tv · operator backend</div>
            <h2 className="geo-h2 serif" style={{ marginTop: 6 }}>
              Character eSIM &amp; Gmail Vault
            </h2>
            <p className="geo-blurb" style={{ fontSize: 13 }}>
              Connect each of the 1,620 Carolinas residents to a dedicated MNO/MVNO eSIM and a real
              Gmail account. Credentials live in isolated admin tables and are never returned to
              public TV viewers.
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const trimmed = tokenDraft.trim();
                if (!trimmed) return;
                localStorage.setItem('aitown_admin_token', trimmed);
                setToken(trimmed);
              }}
              style={{ display: 'flex', gap: 8, marginTop: 14 }}
            >
              <input
                type="password"
                className="adm-input mono"
                value={tokenDraft}
                onChange={(e) => setTokenDraft(e.target.value)}
                placeholder="ADMIN_TOKEN"
                autoComplete="off"
              />
              <button
                type="submit"
                className="geo-btn active"
                disabled={!tokenDraft.trim()}
                style={{ whiteSpace: 'nowrap' }}
              >
                Unlock Vault
              </button>
            </form>
            {tokenCheck && !tokenCheck.ok ? (
              <div className="adm-banner-msg err">{tokenCheck.reason}</div>
            ) : null}
            <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 16 }}>
              <span className="geo-hint" style={{ margin: 0 }}>
                Constant-time token check via Convex &amp; <span className="mono">/admin-api/*</span>
              </span>
              <button type="button" className="geo-btn" onClick={onExit}>
                Back to Live TV
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const esimEditing = !detail?.esim || revealSecrets;
  const gmailEditing = !detail?.gmail || revealSecrets;
  const totalRows = roster?.total ?? 0;
  const showingFrom = totalRows === 0 ? 0 : offset + 1;
  const showingTo = Math.min(offset + PAGE_SIZE, totalRows);

  return (
    <div className="adm-shell">
      <div className="adm-topbar">
        <div className="adm-kpis">
          <div className="adm-kpi accent">
            <span className="lbl">Paired (eSIM + Gmail)</span>
            <span className="val mono">
              {overview ? overview.fullyConnected : '...'}
              <span className="sub">/ {overview ? overview.totalCharacters : '...'}</span>
            </span>
          </div>
          <div className="adm-kpi">
            <span className="lbl">Real eSIMs Bound</span>
            <span className="val mono">
              {overview?.esimConnected ?? 0}
              {overview?.recycleRiskEsims ? (
                <span className="sub" style={{ color: 'var(--warm)' }}>
                  {overview.recycleRiskEsims} refill due
                </span>
              ) : null}
            </span>
          </div>
          <div className="adm-kpi">
            <span className="lbl">Real Gmails Bound</span>
            <span className="val mono">
              {overview?.gmailConnected ?? 0}
              {overview?.challengedGmails ? (
                <span className="sub" style={{ color: '#f08c7a' }}>
                  {overview.challengedGmails} challenged
                </span>
              ) : null}
            </span>
          </div>
          <div className="adm-kpi accent">
            <span className="lbl">Android Phones (1:1)</span>
            <span className="val mono">
              {overview ? overview.androidDevicesConnected : '...'}
              <span className="sub">/ {overview ? overview.totalCharacters : '...'}</span>
              <span className="sub">· {overview ? overview.ipGeoLockedCount : 0} verified</span>
              {((overview as any)?.blockedDevicesCount ?? 0) > 0 ? (
                <span className="sub" style={{ color: '#f08c7a' }}>
                  · {(overview as any).blockedDevicesCount} blocked
                </span>
              ) : null}
            </span>
          </div>
          <div className="adm-kpi accent">
            <span className="lbl">Google Location History</span>
            <span className="val mono">
              {overview ? overview.locationHistoryConnected : '...'}
              <span className="sub">/ {overview ? overview.totalCharacters : '...'} GPS</span>
            </span>
          </div>
          <div className="adm-kpi accent">
            <span className="lbl">Calendars &amp; Replies</span>
            <span className="val mono">
              {overview ? overview.calendarConnected : '...'}
              <span className="sub">/ {overview ? overview.totalCharacters : '...'} .ics</span>
              <span
                className="sub"
                style={overview?.pendingRepliesCount ? { color: 'var(--warm)' } : undefined}
              >
                · {overview?.pendingRepliesCount ?? 0} pending
              </span>
            </span>
          </div>
          <div className="adm-kpi">
            <span className="lbl">Unassigned Pool</span>
            <span className="val mono">
              {overview?.esimPoolUnassigned ?? 0}
              <span className="sub">eSIM ·</span>
              {overview?.gmailPoolUnassigned ?? 0}
              <span className="sub">Gmail</span>
            </span>
          </div>
        </div>

        <div className="adm-actions">
          <button
            type="button"
            className={`geo-btn${adminView === 'identity' ? ' active' : ''}`}
            onClick={() => setAdminView('identity')}
          >
            Identity Vault
          </button>
          <button
            type="button"
            className={`geo-btn${adminView === 'autonomy' ? ' active' : ''}`}
            onClick={() => setAdminView('autonomy')}
          >
            Autonomy &amp; Mail
            {((overview as any)?.alerts?.openCount ?? 0) > 0
              ? ` · ${(overview as any).alerts.openCount} alert${
                  (overview as any).alerts.openCount === 1 ? '' : 's'
                }`
              : ''}
          </button>
          <button
            type="button"
            className={`geo-btn${adminView === 'community' ? ' active' : ''}`}
            onClick={() => setAdminView('community')}
            title="Real Carolinas stories, in-voice drafts, and approved comments from each resident’s @aitown.tv mailbox"
          >
            Community Desk
          </button>
          <button
            type="button"
            className="geo-btn"
            disabled={busyAction !== null}
            onClick={handleSyncAllDevices}
            title="Provision 1:1 dedicated Android 14 phone identities and Carolinas sticky-IP/geo-fence locks across all 1,620 residents"
          >
            {busyAction === 'dev-sync-all' ? 'Syncing 1,620 Phones...' : 'Sync All 1,620 Phones'}
          </button>
          <button
            type="button"
            className="geo-btn"
            disabled={busyAction !== null}
            onClick={handleSyncAllLocationHistory}
            title="Refresh live GPS coordinates and Google Location History checkpoints across all 1,620 residents"
          >
            {busyAction === 'gps-sync-all' ? 'Syncing 1,620 GPS...' : 'Sync All 1,620 GPS'}
          </button>
          <button
            type="button"
            className="geo-btn"
            disabled={busyAction !== null}
            onClick={handleSyncAllCalendars}
            title="Attach live RFC 5545 .ics calendar feeds across all 1,620 residents"
          >
            {busyAction === 'cal-sync-all' ? 'Syncing 1,620 .ics...' : 'Sync All 1,620 .ics'}
          </button>
          <button
            type="button"
            className="geo-btn active"
            onClick={() => setShowImportModal(true)}
          >
            Bulk Import Pool
          </button>
          <button
            type="button"
            className="geo-btn"
            disabled={busyAction === 'export'}
            onClick={() => handleExportJson(false)}
          >
            Export Masked JSON
          </button>
          <button
            type="button"
            className="geo-btn"
            onClick={() => setShowApiModal(true)}
          >
            REST API
          </button>
          <button
            type="button"
            className="geo-btn"
            onClick={() => {
              localStorage.removeItem('aitown_admin_token');
              setToken('');
              setTokenDraft('');
            }}
          >
            Lock
          </button>
          <button type="button" className="geo-btn" onClick={onExit}>
            Exit to TV
          </button>
        </div>
      </div>

      {adminView === 'autonomy' ? (
        <AutonomyMailPanel token={token} initialChannel={selectedCh} />
      ) : adminView === 'community' ? (
        <CommunityPanel token={token} />
      ) : (
      <div className="adm-workspace">
        {/* Left pane: 1,620-resident searchable/filterable roster */}
        <aside className="adm-roster">
          <div className="adm-roster-controls">
            <input
              className="adm-input"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search CH 0110, name, +1 phone, ICCID, Gmail..."
            />
            <select
              className="adm-select"
              value={hubFilter}
              onChange={(e) => setHubFilter(e.target.value)}
            >
              <option value="">
                All 15 towns ({overview ? `${overview.fullyConnected}/${overview.totalCharacters}` : '...'}{' '}
                paired)
              </option>
              {(overview?.byHub ?? []).map((h) => (
                <option key={h.slug} value={h.slug}>
                  {h.name}, {h.state} - {h.fullyConnected}/{h.total} paired ({h.esimConnected} eSIM ·{' '}
                  {h.gmailConnected} Gmail)
                </option>
              ))}
            </select>
            <div className="adm-pills">
              {(
                [
                  ['all', 'All'],
                  ['fully_connected', 'Paired'],
                  ['missing_esim', 'No eSIM'],
                  ['missing_gmail', 'No Gmail'],
                  ['unconnected', 'Unconnected'],
                  ['attention', 'Attention'],
                  ['ip_locked', 'IP Locked'],
                  ['ip_unlocked', 'IP Pending'],
                  ['blocked', 'Blocked'],
                ] as [RosterFilter, string][]
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`adm-pill${statusFilter === key ? ' active' : ''}`}
                  onClick={() => setStatusFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="adm-roster-list">
            {roster === undefined ? (
              <div className="geo-empty">Loading resident roster...</div>
            ) : roster.items.length === 0 ? (
              <div className="geo-empty">No characters match this filter.</div>
            ) : (
              roster.items.map((item) => {
                const ch = item.channelNumber ?? 1;
                const isSelected = ch === selectedCh;
                return (
                  <button
                    key={item.character._id}
                    type="button"
                    className={`adm-row${isSelected ? ' selected' : ''}`}
                    onClick={() => {
                      setSelectedCh(ch);
                      onSelectChannel(ch);
                    }}
                  >
                    <FaceImage
                      channelNumber={ch}
                      fallback={item.character.avatar}
                      color={item.character.color}
                      size={38}
                    />
                    <div className="adm-row-main">
                      <div className="adm-row-top">
                        <span className="adm-row-name">{item.character.name}</span>
                        <span className="adm-row-ch mono">{formatCh(ch)}</span>
                      </div>
                      <div className="adm-row-sub">
                        {item.character.hubName} · {item.character.role}
                      </div>
                      <div className="adm-row-badges">
                        {item.esim ? (
                          <span
                            className={`adm-badge ${item.esim.status === 'active' || item.esim.status === 'provisioned' ? 'ok' : 'warn'}`}
                          >
                            eSIM · {item.esim.maskedPhone}
                          </span>
                        ) : (
                          <span className="adm-badge">No eSIM</span>
                        )}
                        {item.gmail ? (
                          <span
                            className={`adm-badge ${
                              item.gmail.warmupStatus === 'active' ||
                              item.gmail.warmupStatus === 'warming'
                                ? 'ok'
                                : 'err'
                            }`}
                          >
                            Gmail · {item.gmail.maskedEmail}
                          </span>
                        ) : (
                          <span className="adm-badge">No Gmail</span>
                        )}
                        <span
                          className={`adm-badge ${item.character.locationHistoryAttached ? 'ok' : ''} mono`}
                        >
                          GPS ·{' '}
                          {item.character.lastGpsLat !== undefined &&
                          item.character.lastGpsLng !== undefined
                            ? `${item.character.lastGpsLat.toFixed(4)},${item.character.lastGpsLng.toFixed(4)}`
                            : item.character.locationHistoryAttached
                              ? 'Attached'
                              : 'Pending'}
                        </span>
                        {(() => {
                          const devStatus = String((item as any).device?.lockComplianceStatus ?? '');
                          const hasPhone =
                            item.character.androidDeviceAttached || Boolean((item as any).device);
                          if (!hasPhone) return null;
                          const phoneTone =
                            devStatus === 'verified_locked'
                              ? 'ok'
                              : devStatus.startsWith('blocked_')
                                ? 'err'
                                : 'warn';
                          const phoneLabel =
                            devStatus === 'verified_locked'
                              ? 'Locked'
                              : devStatus.startsWith('blocked_')
                                ? 'Blocked'
                                : 'Pending';
                          return (
                            <span className={`adm-badge ${phoneTone} mono`}>
                              Phone · {item.character.handsetModel ?? 'Android 14'} · {phoneLabel}
                            </span>
                          );
                        })()}
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          <div className="adm-roster-foot">
            <span className="mono">
              {showingFrom}–{showingTo} of {totalRows}
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="geo-btn"
                disabled={offset === 0}
                onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
              >
                Prev
              </button>
              <button
                type="button"
                className="geo-btn"
                disabled={offset + PAGE_SIZE >= totalRows}
                onClick={() => setOffset(offset + PAGE_SIZE)}
              >
                Next
              </button>
            </div>
          </div>
        </aside>

        {/* Right pane: Selected character eSIM + Gmail connection inspector */}
        <section className="adm-detail">
          {!detail ? (
            <div className="geo-empty">Loading {formatCh(selectedCh)} connection vault...</div>
          ) : (
            <>
              <div className="adm-char-banner">
                <div className="adm-char-id">
                  <FaceImage
                    channelNumber={selectedCh}
                    fallback={detail.character.avatar}
                    color={detail.character.color}
                    size={56}
                  />
                  <div>
                    <div className="geo-kicker">
                      {formatCh(selectedCh)} · {detail.character.hubName} (idx{' '}
                      {detail.character.idx})
                    </div>
                    <h2 className="adm-char-title serif">{detail.character.name}</h2>
                    <div className="geo-sub">
                      {detail.character.age} · {detail.character.role} at{' '}
                      {detail.character.workplace}
                    </div>
                  </div>
                </div>

                <div className="adm-banner-btns">
                  <button
                    type="button"
                    className={`geo-btn${revealSecrets ? ' active' : ''}`}
                    onClick={() => setRevealSecrets((v) => !v)}
                  >
                    {revealSecrets ? 'Hide Secrets' : 'Reveal & Edit Secrets'}
                  </button>
                  <button
                    type="button"
                    className="geo-btn"
                    disabled={
                      busyAction === 'pool-assign' ||
                      (Boolean(detail.esim) && Boolean(detail.gmail)) ||
                      ((pool?.esims.length ?? 0) === 0 && (pool?.gmails.length ?? 0) === 0)
                    }
                    onClick={() => handleAssignFromPool({ autoPick: true })}
                    title="Bind oldest unassigned eSIM and/or Gmail from pool"
                  >
                    Auto-Assign from Pool
                  </button>
                  <button
                    type="button"
                    className="geo-btn"
                    onClick={() => onTuneChannel(selectedCh)}
                  >
                    Watch {formatCh(selectedCh)} Live
                  </button>
                </div>
              </div>

              {flash ? <div className={`adm-banner-msg ${flash.kind}`}>{flash.text}</div> : null}

              <div className="adm-cards-grid">
                {/* ==================== REAL ESIM CARD ==================== */}
                <div className="adm-card">
                  <div className="adm-card-head">
                    <div>
                      <div className="adm-card-title">Real eSIM Line</div>
                      <div className="geo-hint" style={{ margin: 0 }}>
                        NANP E.164 mobile number + GSMA LPA activation profile (VOIP blocked)
                      </div>
                    </div>
                    {detail.esim ? (
                      <span
                        className={`adm-badge ${
                          detail.esim.status === 'active' || detail.esim.status === 'provisioned'
                            ? 'ok'
                            : 'warn'
                        }`}
                      >
                        {detail.esim.status}
                      </span>
                    ) : (
                      <span className="adm-badge">unconnected</span>
                    )}
                  </div>

                  {!detail.esim && pool && pool.esims.length > 0 ? (
                    <div className="adm-field">
                      <label>Quick-assign from unassigned eSIM pool ({pool.esims.length})</label>
                      <select
                        className="adm-select"
                        defaultValue=""
                        onChange={(ev) => {
                          if (ev.target.value) {
                            void handleAssignFromPool({ esimId: ev.target.value });
                            ev.target.value = '';
                          }
                        }}
                      >
                        <option value="">Choose pooled eSIM...</option>
                        {pool.esims.map((pe) => (
                          <option key={pe._id} value={pe._id}>
                            {pe.carrier} · {pe.maskedPhone}
                            {pe.maskedIccid ? ` · ${pe.maskedIccid}` : ''}
                            {pe.planName ? ` (${pe.planName})` : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : null}

                  {detail.esim && !esimEditing ? (
                    <>
                      <div className="adm-summary-box">
                        <div className="adm-kv">
                          <span className="k">Carrier</span>
                          <span className="v">{detail.esim.carrier}</span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Mobile Number</span>
                          <span className="v mono">{detail.esim.maskedPhone}</span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">ICCID</span>
                          <span className="v mono">{detail.esim.maskedIccid ?? '-'}</span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">LPA Profile</span>
                          <span className="v mono">{detail.esim.maskedLpaUri ?? '-'}</span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Device / Slot</span>
                          <span className="v mono">{detail.esim.deviceId ?? '-'}</span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Plan / Refill</span>
                          <span className="v">
                            {detail.esim.planName ?? '-'}
                            {detail.esim.refillIntervalDays
                              ? ` · every ${detail.esim.refillIntervalDays}d`
                              : ''}
                          </span>
                        </div>
                      </div>
                      <div className="adm-btn-row">
                        <button
                          type="button"
                          className="geo-btn active"
                          onClick={() => setRevealSecrets(true)}
                        >
                          Unlock Fields to Edit
                        </button>
                        <button
                          type="button"
                          className="geo-btn"
                          disabled={busyAction === 'esim-disc'}
                          onClick={() => handleDisconnectEsim('pool')}
                        >
                          Return to Pool
                        </button>
                        <button
                          type="button"
                          className="adm-btn-danger"
                          disabled={busyAction === 'esim-disc'}
                          onClick={() => handleDisconnectEsim('retire')}
                        >
                          Retire Line
                        </button>
                      </div>
                    </>
                  ) : (
                    <form onSubmit={handleSaveEsim} className="adm-field-grid">
                      <div className="adm-field">
                        <label>Carrier (MNO / MVNO) *</label>
                        <input
                          className="adm-input"
                          required
                          value={esimForm.carrier}
                          onChange={(e) => setEsimForm({ ...esimForm, carrier: e.target.value })}
                          placeholder="US Mobile (Warp), T-Mobile, Mint..."
                        />
                      </div>
                      <div className="adm-field">
                        <label>Mobile Number (+1 NANP) *</label>
                        <input
                          className="adm-input mono"
                          required
                          value={esimForm.phoneNumber}
                          onChange={(e) =>
                            setEsimForm({ ...esimForm, phoneNumber: e.target.value })
                          }
                          placeholder="+17045550244"
                        />
                      </div>
                      <div className="adm-field">
                        <label>ICCID (18–22 digits, starts with 89)</label>
                        <input
                          className="adm-input mono"
                          value={esimForm.iccid}
                          onChange={(e) => setEsimForm({ ...esimForm, iccid: e.target.value })}
                          placeholder="89014103211118910720"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Status</label>
                        <select
                          className="adm-select"
                          value={esimForm.status}
                          onChange={(e) => setEsimForm({ ...esimForm, status: e.target.value })}
                        >
                          <option value="active">active</option>
                          <option value="provisioned">provisioned</option>
                          <option value="suspended">suspended</option>
                          <option value="recycled">recycled</option>
                          <option value="retired">retired</option>
                        </select>
                      </div>
                      <div className="adm-field full">
                        <label>
                          GSMA LPA Activation URI (LPA:1$&lt;smdp&gt;$&lt;matchingId&gt;)
                        </label>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <input
                            className="adm-input mono"
                            value={esimForm.lpaUri}
                            onChange={(e) => setEsimForm({ ...esimForm, lpaUri: e.target.value })}
                            placeholder="LPA:1$rsp.truphone.com$MATCH-CODE"
                          />
                          {esimForm.lpaUri ? (
                            <button
                              type="button"
                              className="geo-btn"
                              onClick={() => copyText('LPA URI', esimForm.lpaUri)}
                            >
                              Copy
                            </button>
                          ) : null}
                        </div>
                      </div>
                      <div className="adm-field">
                        <label>SM-DP+ Host (if no full LPA URI)</label>
                        <input
                          className="adm-input mono"
                          value={esimForm.smdpAddress}
                          onChange={(e) =>
                            setEsimForm({ ...esimForm, smdpAddress: e.target.value })
                          }
                          placeholder="rsp.truphone.com"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Matching ID (if no full LPA URI)</label>
                        <input
                          className="adm-input mono"
                          value={esimForm.matchingId}
                          onChange={(e) =>
                            setEsimForm({ ...esimForm, matchingId: e.target.value })
                          }
                          placeholder="Activation matching ID"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Confirmation Code (optional)</label>
                        <input
                          className="adm-input mono"
                          value={esimForm.confirmationCode}
                          onChange={(e) =>
                            setEsimForm({ ...esimForm, confirmationCode: e.target.value })
                          }
                          placeholder="PIN / confirmation code"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Device Slot / Hardware ID</label>
                        <input
                          className="adm-input mono"
                          value={esimForm.deviceId}
                          onChange={(e) => setEsimForm({ ...esimForm, deviceId: e.target.value })}
                          placeholder="pixel7-slot04"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Plan Name</label>
                        <input
                          className="adm-input"
                          value={esimForm.planName}
                          onChange={(e) => setEsimForm({ ...esimForm, planName: e.target.value })}
                          placeholder="Unlimited Starter / Light Plan"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Refill Cycle (days)</label>
                        <input
                          className="adm-input mono"
                          type="number"
                          min={1}
                          max={365}
                          value={esimForm.refillIntervalDays}
                          onChange={(e) =>
                            setEsimForm({ ...esimForm, refillIntervalDays: e.target.value })
                          }
                        />
                      </div>
                      <div className="adm-field full">
                        <label>32-Digit eUICC EID (optional)</label>
                        <input
                          className="adm-input mono"
                          value={esimForm.eid}
                          onChange={(e) => setEsimForm({ ...esimForm, eid: e.target.value })}
                          placeholder="89049032..."
                        />
                      </div>
                      <div className="adm-field full">
                        <label>Operator Notes</label>
                        <input
                          className="adm-input"
                          value={esimForm.notes}
                          onChange={(e) => setEsimForm({ ...esimForm, notes: e.target.value })}
                          placeholder="Port-in details, PIN, carrier account email..."
                        />
                      </div>
                      <div className="adm-field full">
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <input
                            type="checkbox"
                            checked={esimForm.reassign}
                            onChange={(e) =>
                              setEsimForm({ ...esimForm, reassign: e.target.checked })
                            }
                          />
                          Transfer line if currently attached to another character
                        </label>
                      </div>
                      <div className="adm-field full adm-btn-row">
                        <button
                          type="submit"
                          className="geo-btn active"
                          disabled={busyAction === 'esim'}
                        >
                          {busyAction === 'esim'
                            ? 'Saving eSIM...'
                            : detail.esim
                              ? 'Update eSIM'
                              : 'Connect eSIM'}
                        </button>
                        {detail.esim ? (
                          <>
                            <button
                              type="button"
                              className="geo-btn"
                              disabled={busyAction === 'esim-disc'}
                              onClick={() => handleDisconnectEsim('pool')}
                            >
                              Return to Pool
                            </button>
                            <button
                              type="button"
                              className="adm-btn-danger"
                              disabled={busyAction === 'esim-disc'}
                              onClick={() => handleDisconnectEsim('delete')}
                            >
                              Delete Record
                            </button>
                          </>
                        ) : null}
                      </div>
                    </form>
                  )}
                </div>

                {/* ==================== REAL GMAIL CARD ==================== */}
                <div className="adm-card">
                  <div className="adm-card-head">
                    <div>
                      <div className="adm-card-title">Real Gmail / Google Account</div>
                      <div className="geo-hint" style={{ margin: 0 }}>
                        Inbox uniqueness, RFC 6238 2FA TOTP generator, app password &amp; recovery
                      </div>
                    </div>
                    {detail.gmail ? (
                      <span
                        className={`adm-badge ${
                          detail.gmail.warmupStatus === 'active' ||
                          detail.gmail.warmupStatus === 'warming'
                            ? 'ok'
                            : 'err'
                        }`}
                      >
                        {detail.gmail.warmupStatus}
                      </span>
                    ) : (
                      <span className="adm-badge">unconnected</span>
                    )}
                  </div>

                  {detail.gmail?.hasTotpSecret || liveTotp ? (
                    <div className="adm-totp-box">
                      <div>
                        <div className="geo-kicker">2FA Authenticator (RFC 6238)</div>
                        {liveTotp ? (
                          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
                            <span className="adm-totp-code mono">{liveTotp.code}</span>
                            <span className="geo-hint mono" style={{ margin: 0 }}>
                              refreshes in {liveTotp.remainingSeconds}s
                            </span>
                          </div>
                        ) : (
                          <div className="geo-hint" style={{ margin: 0 }}>
                            TOTP seed stored - generate current 6-digit code on demand
                          </div>
                        )}
                      </div>
                      <div style={{ display: 'flex', gap: 6 }}>
                        {liveTotp ? (
                          <button
                            type="button"
                            className="geo-btn active"
                            onClick={() => copyText('6-digit TOTP code', liveTotp.code)}
                          >
                            Copy Code
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="geo-btn active"
                            disabled={busyAction === 'totp'}
                            onClick={handleFetchTotpOnce}
                          >
                            Get 2FA Code
                          </button>
                        )}
                      </div>
                    </div>
                  ) : null}

                  {detail.gmail ? (
                    (() => {
                      const wp = evaluateGmailWarmupStage({
                        warmupStatus: detail.gmail.warmupStatus,
                        signupCompletedAt: detail.gmail.signupCompletedAt,
                        createdAt: detail.gmail.updatedAt,
                        challengeCount: detail.gmail.challengeCount,
                      });
                      return (
                        <div className="adm-kv" style={{ marginBottom: 8 }}>
                          <span className="k">21-Day Warmup</span>
                          <span className="v mono">
                            Day {wp.dayNumber}/{wp.totalWarmupDays} · {wp.stage} (max{' '}
                            {wp.maxOutboundPerDay}/day)
                          </span>
                        </div>
                      );
                    })()
                  ) : null}

                  {openAlerts && openAlerts.count > 0 ? (
                    <div
                      className="adm-summary-box"
                      data-testid="operator-alerts-panel"
                      style={{ marginBottom: 12, borderColor: 'rgba(255, 107, 107, 0.45)' }}
                    >
                      <div className="geo-kicker" style={{ marginBottom: 6 }}>
                        Open Operator Alerts ({openAlerts.count})
                      </div>
                      {openAlerts.items.slice(0, 4).map((al) => (
                        <div
                          key={al._id}
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: 8,
                            padding: '6px 0',
                            borderTop: '1px solid var(--line)',
                          }}
                        >
                          <div style={{ fontSize: 12 }}>
                            <span className="mono" style={{ opacity: 0.8 }}>
                              [{al.category}]
                              {al.channelNumber ? ` ${formatCh(al.channelNumber)}` : ''} (x
                              {al.occurrences})
                            </span>{' '}
                            {al.message}
                          </div>
                          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                            {al.remediationCmd ? (
                              <button
                                type="button"
                                className="geo-btn"
                                onClick={() => copyText('remediation command', al.remediationCmd!)}
                              >
                                Copy Fix
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="geo-btn"
                              onClick={async () => {
                                await resolveAlertMut({ token, alertId: al._id });
                                setFlash({ kind: 'ok', text: `Resolved alert (${al.category}).` });
                              }}
                            >
                              Resolve
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : null}

                  {/* Home-Locked Gmail Signup & Immutable Lifetime Origin Seal */}
                  <div
                    className="adm-summary-box"
                    data-testid="home-gmail-signup-panel"
                    style={{ marginBottom: 12 }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                        marginBottom: 8,
                      }}
                    >
                      <div>
                        <div className="geo-kicker">Home-Origin Signup &amp; Lifetime Lock</div>
                        <div className="geo-hint" style={{ margin: 0 }}>
                          Sign up inside 75m of character residence; every future login must match
                          handset, sticky /24 subnet, ASN, and 25km home town fence.
                        </div>
                      </div>
                      {gmailSignupPlan === undefined ? (
                        <span
                          className="adm-badge"
                          style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                        >
                          loading
                        </span>
                      ) : gmailSignupPlan.sealed || detail.gmail?.signupState === 'sealed' ? (
                        <span
                          className="adm-badge ok"
                          style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                        >
                          sealed at home
                        </span>
                      ) : gmailSignupPlan.prepared ? (
                        <span
                          className="adm-badge ok"
                          style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                        >
                          home origin locked
                        </span>
                      ) : (
                        <span
                          className="adm-badge"
                          style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                        >
                          awaiting home lock
                        </span>
                      )}
                    </div>

                    {gmailSignupPlan === undefined ? (
                      <div className="geo-hint" style={{ margin: 0 }}>
                        Loading character home GPS, Wi-Fi router, and handset signup dossier...
                      </div>
                    ) : gmailSignupPlan.sealed ? (
                      <>
                        <div className="adm-kv">
                          <span className="k">Sealed Birthplace</span>
                          <span className="v">
                            {gmailSignupPlan.sealed.signupHomeAddress} (
                            <span className="mono">
                              {formatGpsPair(
                                gmailSignupPlan.sealed.signupHomeLat,
                                gmailSignupPlan.sealed.signupHomeLng,
                              )}
                            </span>
                            )
                          </span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Immutable Handset</span>
                          <span className="v mono">
                            {gmailSignupPlan.sealed.signupDeviceId} ·{' '}
                            {gmailSignupPlan.profile.handsetMarketingName}
                          </span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Sealed Subnet / ASN</span>
                          <span className="v mono">
                            {gmailSignupPlan.sealed.signupStickyCidr} ·{' '}
                            {(revealSecrets
                              ? gmailSignupPlan.sealed.signupExitIp
                              : gmailSignupPlan.sealed.maskedSignupExitIp) ?? 'masked'}{' '}
                            · {gmailSignupPlan.sealed.signupAsn ?? 'carrier'} ·{' '}
                            {gmailSignupPlan.sealed.signupTimezone}
                          </span>
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="adm-kv">
                          <span className="k">Home Signup GPS</span>
                          <span className="v">
                            {gmailSignupPlan.profile.homeAddress} ·{' '}
                            <span className="mono" style={{ whiteSpace: 'nowrap' }}>
                              {formatGpsPair(
                                gmailSignupPlan.profile.signupLat,
                                gmailSignupPlan.profile.signupLng,
                              )}
                            </span>{' '}
                            ({gmailSignupPlan.profile.distanceFromHomeM}m from centroid)
                          </span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Handset &amp; Home Wi-Fi</span>
                          <span className="v mono">
                            {gmailSignupPlan.profile.deviceId} ·{' '}
                            {gmailSignupPlan.profile.handsetMarketingName} ·{' '}
                            {gmailSignupPlan.profile.wifiSsid
                              ? `SSID ${gmailSignupPlan.profile.wifiSsid}`
                              : `BSSID ${gmailSignupPlan.profile.maskedWifiBssid ?? 'masked'}`}
                          </span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Dossier (DOB / SIM 2FA)</span>
                          <span className="v mono">
                            DOB {gmailSignupPlan.profile.birthDate} ·{' '}
                            {gmailSignupPlan.profile.maskedRecoveryPhone
                              ? `SIM ${gmailSignupPlan.profile.maskedRecoveryPhone}`
                              : 'SIM + RFC 6238 TOTP'}
                          </span>
                        </div>
                        {gmailSignupPlan.prepared ? (
                          <div className="adm-kv">
                            <span className="k">Locked Home Exit</span>
                            <span className="v mono">
                              {gmailSignupPlan.prepared.stickyIpCidr ?? '-'} ·{' '}
                              {(revealSecrets
                                ? gmailSignupPlan.prepared.exitIp
                                : gmailSignupPlan.prepared.maskedExitIp) ?? '-'}{' '}
                              · {gmailSignupPlan.prepared.asn ?? 'residential/carrier'}
                            </span>
                          </div>
                        ) : null}

                        <div style={{ marginTop: 8 }}>
                          <div className="geo-hint" style={{ margin: '0 0 6px' }}>
                            Candidate handles (click to fill form below):
                          </div>
                          <div className="adm-pills">
                            {gmailSignupPlan.profile.candidateEmails.map((cand) => (
                              <button
                                key={cand}
                                type="button"
                                className={`adm-pill mono${gmailForm.email === cand ? ' active' : ''}`}
                                onClick={() =>
                                  setGmailForm((prev) => ({
                                    ...prev,
                                    email: cand,
                                    deviceId: gmailSignupPlan.profile.deviceId,
                                  }))
                                }
                              >
                                {cand}
                              </button>
                            ))}
                          </div>
                        </div>

                        {!(
                          gmailForm.proxyEndpoint.trim() ||
                          deviceForm.proxyEndpoint.trim() ||
                          gmailSignupPlan.deviceLock.maskedProxyEndpoint
                        ) ? (
                          <div className="adm-field-grid" style={{ marginTop: 8 }}>
                            <div className="adm-field">
                              <label htmlFor={`signup-obs-ip-${selectedCh}`}>
                                Modem Exit IPv4 (when not using socks5://)
                              </label>
                              <input
                                id={`signup-obs-ip-${selectedCh}`}
                                className="adm-input mono"
                                value={signupProbeOverride.observedIp}
                                onChange={(e) =>
                                  setSignupProbeOverride((prev) => ({
                                    ...prev,
                                    observedIp: e.target.value,
                                  }))
                                }
                                placeholder="174.196.99.42"
                              />
                            </div>
                            <div className="adm-field">
                              <label htmlFor={`signup-obs-state-${selectedCh}`}>
                                Verified Exit State (NC / SC)
                              </label>
                              <input
                                id={`signup-obs-state-${selectedCh}`}
                                className="adm-input mono"
                                value={signupProbeOverride.ipRegionState}
                                onChange={(e) =>
                                  setSignupProbeOverride((prev) => ({
                                    ...prev,
                                    ipRegionState: e.target.value,
                                  }))
                                }
                                placeholder={gmailSignupPlan.profile.state}
                              />
                            </div>
                          </div>
                        ) : null}

                        <div className="adm-btn-row" style={{ marginTop: 10 }}>
                          <button
                            type="button"
                            className="geo-btn active"
                            disabled={busyAction !== null}
                            onClick={handlePrepareHomeSignup}
                          >
                            {busyAction === 'gmail-signup-prepare'
                              ? 'Probing & Locking Home Origin...'
                              : gmailSignupPlan.prepared
                                ? 'Re-Verify Home Origin Lock'
                                : '1. Prepare & Lock Home Origin'}
                          </button>
                          <button
                            type="button"
                            className="geo-btn"
                            onClick={() =>
                              copyText(
                                'spark handset signup command',
                                `python3 scripts/android_emulator_manager.py prepare-gmail-signup --channel ${selectedCh} --apply`,
                              )
                            }
                          >
                            Copy Handset Launch Cmd
                          </button>
                          <button
                            type="button"
                            className="geo-btn"
                            onClick={() =>
                              copyText('character birth date', gmailSignupPlan.profile.birthDate)
                            }
                          >
                            Copy DOB
                          </button>
                          <button
                            type="button"
                            className="geo-btn active"
                            disabled={
                              busyAction !== null ||
                              !gmailSignupPlan.prepared ||
                              !gmailForm.email.trim()
                            }
                            onClick={handleCompleteHomeSignup}
                          >
                            {busyAction === 'gmail-signup-seal'
                              ? 'Sealing Home Origin...'
                              : '2. Seal Signed-Up Gmail to Home Origin'}
                          </button>
                        </div>
                      </>
                    )}
                  </div>

                  {!detail.gmail && !gmailSignupPlan?.sealed && pool && pool.gmails.length > 0 ? (
                    <div className="adm-field">
                      <label>Quick-assign from unassigned Gmail pool ({pool.gmails.length})</label>
                      <select
                        className="adm-select"
                        defaultValue=""
                        onChange={(ev) => {
                          if (ev.target.value) {
                            void handleAssignFromPool({ gmailId: ev.target.value });
                            ev.target.value = '';
                          }
                        }}
                      >
                        <option value="">Choose pooled Gmail...</option>
                        {pool.gmails.map((pg) => (
                          <option key={pg._id} value={pg._id}>
                            {pg.email} · {pg.verificationState ?? 'unverified'}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : null}

                  {detail.gmail && !gmailEditing ? (
                    <>
                      <div className="adm-summary-box">
                        <div className="adm-kv">
                          <span className="k">Gmail Address</span>
                          <span className="v mono">{detail.gmail.email}</span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Canonical Inbox</span>
                          <span className="v mono">{detail.gmail.inboxKey}</span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Stored Credentials</span>
                          <span className="v">
                            {[
                              detail.gmail.hasPassword ? 'Password' : null,
                              detail.gmail.hasAppPassword ? 'App Password' : null,
                              detail.gmail.hasTotpSecret ? 'TOTP 2FA' : null,
                              detail.gmail.hasOauthRefreshToken ? 'OAuth Token' : null,
                            ]
                              .filter(Boolean)
                              .join(' · ') || 'Address only'}
                          </span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Recovery Phone</span>
                          <span className="v mono">{detail.gmail.maskedRecoveryPhone ?? '-'}</span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Recovery Email</span>
                          <span className="v mono">{detail.gmail.maskedRecoveryEmail ?? '-'}</span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Readiness / Proxy</span>
                          <span className="v mono">
                            {detail.gmail.verificationState ?? 'unverified'}
                            {(revealSecrets
                              ? detail.gmail.proxyEndpoint
                              : detail.gmail.maskedProxyEndpoint)
                              ? ` · ${
                                  revealSecrets
                                    ? detail.gmail.proxyEndpoint
                                    : detail.gmail.maskedProxyEndpoint
                                }`
                              : ''}
                          </span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">IMAPS Auto-Poll</span>
                          <span className="v mono">
                            {detail.gmail.lastInboxPollAt
                              ? `${new Date(detail.gmail.lastInboxPollAt).toLocaleTimeString()} · ${detail.gmail.lastInboxPollStatus ?? 'ok'}`
                              : '5m cron armed'}
                          </span>
                        </div>
                      </div>
                      <div className="adm-btn-row">
                        <button
                          type="button"
                          className="geo-btn active"
                          onClick={() => setRevealSecrets(true)}
                        >
                          Unlock Fields to Edit
                        </button>
                        <button
                          type="button"
                          className="geo-btn"
                          disabled={busyAction !== null}
                          onClick={handleVerifyGmail}
                        >
                          Verify Readiness
                        </button>
                        <button
                          type="button"
                          className="geo-btn"
                          disabled={busyAction !== null}
                          onClick={handleTestLiveGmail}
                        >
                          {busyAction === 'gmail-live-test'
                            ? 'Testing IMAPS/SMTPS...'
                            : 'Test Live IMAPS/SMTPS'}
                        </button>
                        {detail.gmail.signupState !== 'sealed' ? (
                          <button
                            type="button"
                            className="geo-btn"
                            disabled={busyAction === 'gmail-disc'}
                            onClick={() => handleDisconnectGmail('pool')}
                          >
                            Return to Pool
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="adm-btn-danger"
                          disabled={busyAction === 'gmail-disc'}
                          onClick={() => handleDisconnectGmail('retire')}
                        >
                          Retire
                        </button>
                      </div>
                    </>
                  ) : (
                    <form onSubmit={handleSaveGmail} className="adm-field-grid">
                      <div className="adm-field">
                        <label>Gmail / Workspace Address *</label>
                        <input
                          className="adm-input mono"
                          type="email"
                          required
                          value={gmailForm.email}
                          onChange={(e) => setGmailForm({ ...gmailForm, email: e.target.value })}
                          placeholder="character.handle@gmail.com"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Warmup / Health Status</label>
                        <select
                          className="adm-select"
                          value={gmailForm.warmupStatus}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, warmupStatus: e.target.value })
                          }
                        >
                          <option value="active">active</option>
                          <option value="warming">warming</option>
                          <option value="challenged">challenged</option>
                          <option value="suspended">suspended</option>
                          <option value="retired">retired</option>
                        </select>
                      </div>
                      <div className="adm-field">
                        <label>
                          Account Password {detail.gmail?.hasPassword ? '(blank keeps current)' : ''}
                        </label>
                        <input
                          className="adm-input mono"
                          type={revealSecrets ? 'text' : 'password'}
                          value={gmailForm.password}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, password: e.target.value })
                          }
                          placeholder="Account password"
                          autoComplete="off"
                        />
                      </div>
                      <div className="adm-field">
                        <label>
                          16-Char App Password{' '}
                          {detail.gmail?.hasAppPassword ? '(blank keeps current)' : ''}
                        </label>
                        <input
                          className="adm-input mono"
                          type={revealSecrets ? 'text' : 'password'}
                          value={gmailForm.appPassword}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, appPassword: e.target.value })
                          }
                          placeholder="abcd efgh ijkl mnop"
                          autoComplete="off"
                        />
                      </div>
                      <div className="adm-field full">
                        <label>
                          Base32 2FA TOTP Secret (A–Z, 2–7; min 16 chars){' '}
                          {detail.gmail?.hasTotpSecret ? '(blank keeps current)' : ''}
                        </label>
                        <input
                          className="adm-input mono"
                          value={gmailForm.totpSecret}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, totpSecret: e.target.value })
                          }
                          placeholder="JBSWY3DPEHPK3PXP..."
                          autoComplete="off"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Recovery Phone (blank auto-links character eSIM)</label>
                        <input
                          className="adm-input mono"
                          value={gmailForm.recoveryPhone}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, recoveryPhone: e.target.value })
                          }
                          placeholder={
                            detail.esim ? `Auto: ${detail.esim.maskedPhone}` : '+17045550244'
                          }
                        />
                      </div>
                      <div className="adm-field">
                        <label>Recovery Email</label>
                        <input
                          className="adm-input mono"
                          type="email"
                          value={gmailForm.recoveryEmail}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, recoveryEmail: e.target.value })
                          }
                          placeholder="recovery@domain.com"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Residential Proxy / Exit</label>
                        <input
                          className="adm-input mono"
                          value={gmailForm.proxyEndpoint}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, proxyEndpoint: e.target.value })
                          }
                          placeholder="socks5://192.168.0.111:1080"
                        />
                      </div>
                      <div className="adm-field">
                        <label>
                          Device ID / Browser Profile{' '}
                          {detail.gmail?.signupState === 'sealed' ? '(sealed 1:1)' : ''}
                        </label>
                        <input
                          className="adm-input mono"
                          value={gmailForm.deviceId}
                          readOnly={detail.gmail?.signupState === 'sealed'}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, deviceId: e.target.value })
                          }
                          placeholder="and-ch0110 (auto-bound)"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Local Guide Level (0–10)</label>
                        <input
                          className="adm-input mono"
                          type="number"
                          min={0}
                          max={10}
                          value={gmailForm.localGuideLevel}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, localGuideLevel: e.target.value })
                          }
                        />
                      </div>
                      <div className="adm-field">
                        <label>Challenge Count</label>
                        <input
                          className="adm-input mono"
                          type="number"
                          min={0}
                          value={gmailForm.challengeCount}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, challengeCount: e.target.value })
                          }
                        />
                      </div>
                      <div className="adm-field full">
                        <label>OAuth Refresh Token (optional)</label>
                        <input
                          className="adm-input mono"
                          value={gmailForm.oauthRefreshToken}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, oauthRefreshToken: e.target.value })
                          }
                          placeholder="1//0g..."
                          autoComplete="off"
                        />
                      </div>
                      <div className="adm-field full">
                        <label>Operator Notes</label>
                        <input
                          className="adm-input"
                          value={gmailForm.notes}
                          onChange={(e) => setGmailForm({ ...gmailForm, notes: e.target.value })}
                          placeholder="Warmup history, creation date, YouTube/Maps status..."
                        />
                      </div>
                      {detail.gmail?.signupState !== 'sealed' ? (
                        <div className="adm-field full">
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                            <input
                              type="checkbox"
                              checked={gmailForm.reassign}
                              onChange={(e) =>
                                setGmailForm({ ...gmailForm, reassign: e.target.checked })
                              }
                            />
                            Transfer account if currently attached to another character
                          </label>
                        </div>
                      ) : null}
                      <div className="adm-field full adm-btn-row">
                        <button
                          type="submit"
                          className="geo-btn active"
                          disabled={busyAction === 'gmail'}
                        >
                          {busyAction === 'gmail'
                            ? 'Saving Gmail...'
                            : detail.gmail
                              ? 'Update Gmail'
                              : 'Connect Gmail'}
                        </button>
                        {detail.gmail ? (
                          <>
                            <button
                              type="button"
                              className="geo-btn"
                              disabled={busyAction !== null}
                              onClick={handleVerifyGmail}
                            >
                              Verify Readiness
                            </button>
                            <button
                              type="button"
                              className="geo-btn"
                              disabled={busyAction !== null}
                              onClick={handleTestLiveGmail}
                            >
                              {busyAction === 'gmail-live-test'
                                ? 'Testing IMAPS/SMTPS...'
                                : 'Test Live IMAPS/SMTPS'}
                            </button>
                            {detail.gmail.signupState !== 'sealed' ? (
                              <button
                                type="button"
                                className="geo-btn"
                                disabled={busyAction === 'gmail-disc'}
                                onClick={() => handleDisconnectGmail('pool')}
                              >
                                Return to Pool
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="adm-btn-danger"
                              disabled={busyAction === 'gmail-disc'}
                              onClick={() => handleDisconnectGmail('delete')}
                            >
                              Delete Record
                            </button>
                          </>
                        ) : null}
                      </div>
                    </form>
                  )}
                </div>
              </div>

              {/* ==================== GOOGLE LOCATION HISTORY (REAL GPS TIMELINE) ==================== */}
              <div className="adm-card adm-gps-card">
                <div className="adm-card-head">
                  <div>
                    <div className="adm-card-title">
                      Google Location History (Real WGS84 GPS &amp; OSRM Street Timeline)
                    </div>
                    <div className="geo-hint" style={{ margin: 0 }}>
                      Attached to {detail.character.name}: real Carolinas residential, workplace,
                      and OpenStreetMap venue GPS coordinates plus street-routed waypoints.
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    <button
                      type="button"
                      className="geo-btn"
                      disabled={busyAction !== null}
                      onClick={() => handleExportLocationHistory('timeline')}
                    >
                      {busyAction === 'gps-export-timeline'
                        ? 'Exporting...'
                        : 'Download Timeline.json'}
                    </button>
                    <button
                      type="button"
                      className="geo-btn"
                      disabled={busyAction !== null}
                      onClick={() => handleExportLocationHistory('gpx')}
                    >
                      {busyAction === 'gps-export-gpx' ? 'Exporting...' : 'Download .gpx'}
                    </button>
                    <button
                      type="button"
                      className="geo-btn active"
                      onClick={() => setShowGpsImportModal(true)}
                    >
                      Import Takeout / GPX
                    </button>
                  </div>
                </div>

                {locHistory === undefined ? (
                  <div className="geo-hint" style={{ margin: 0 }}>
                    Loading 7-day Google Location History and live GPS fix...
                  </div>
                ) : (
                  <>
                    <div className="adm-gps-live">
                      <div>
                        <div className="geo-kicker">Live GPS Fix (WGS84 / E7)</div>
                        <div className="mono" style={{ fontSize: 15, fontWeight: 700, color: 'var(--accent)', marginTop: 2 }}>
                          {formatGpsPair(locHistory.liveFix.lat, locHistory.liveFix.lng, 6)}
                          <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--text)', marginLeft: 10 }}>
                            ±{locHistory.liveFix.accuracyM}m ·{' '}
                            {locHistory.liveFix.activityType === 'WALKING'
                              ? `WALKING ${locHistory.liveFix.speedMps} m/s (${locHistory.liveFix.bearingDeg}° ${locHistory.liveFix.compass})`
                              : 'STILL'}
                          </span>
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                          {locHistory.liveFix.placeName} · {locHistory.liveFix.address} ·{' '}
                          <span className="mono">
                            E7 ({locHistory.liveFix.latE7}, {locHistory.liveFix.lngE7})
                          </span>
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="geo-btn"
                          onClick={() =>
                            copyText(
                              'GPS coordinates',
                              formatGpsPair(locHistory.liveFix.lat, locHistory.liveFix.lng, 6),
                            )
                          }
                        >
                          Copy GPS
                        </button>
                        <a
                          href={locHistory.liveFix.osmUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="geo-btn active"
                          style={{ textDecoration: 'none' }}
                        >
                          OpenStreetMap ↗
                        </a>
                      </div>
                    </div>

                    <div className="adm-pills">
                      {locHistory.days.map((d, idx) => {
                        const activeIdx = Math.min(selectedDayIdx, locHistory.days.length - 1);
                        const isLatest = idx === locHistory.days.length - 1;
                        return (
                          <button
                            key={d.dayNumber}
                            type="button"
                            className={`adm-pill${activeIdx === idx ? ' active' : ''}`}
                            onClick={() => setSelectedDayIdx(idx)}
                          >
                            {isLatest ? `Today (${d.shortDate})` : `${d.dateLabel.slice(0, 3)} ${d.shortDate}`}
                          </button>
                        );
                      })}
                    </div>

                    {(() => {
                      const activeDay =
                        locHistory.days[Math.min(selectedDayIdx, locHistory.days.length - 1)];
                      if (!activeDay) return null;
                      return (
                        <div className="adm-gps-grid">
                          <GpsRoutePlot
                            day={activeDay}
                            liveFix={
                              selectedDayIdx >= locHistory.days.length - 1
                                ? locHistory.liveFix
                                : null
                            }
                          />
                          <div className="adm-gps-segments">
                            <div
                              style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'baseline',
                                gap: 8,
                                flexWrap: 'wrap',
                              }}
                            >
                              <span className="geo-kicker">
                                {activeDay.dateLabel} · {activeDay.dateIso} ·{' '}
                                {activeDay.visits.length} visits ·{' '}
                                {(activeDay.summary.totalDistanceMeters / 1000).toFixed(2)} km
                                walked
                              </span>
                              <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                                {locHistory.stats.recordedFixCount} stored DB fixes
                              </span>
                            </div>

                            {activeDay.visits.length === 0 ? (
                              <div className="geo-hint" style={{ margin: 0 }}>
                                No location visits recorded for {activeDay.dateIso}.
                              </div>
                            ) : null}

                            {activeDay.visits.map((v, i) => {
                              const walkBefore = activeDay.activities.find(
                                (a) => Math.abs(a.endMinute - v.startMinute) <= 2,
                              );
                              return (
                                <div key={`${v.placeId}-${i}`} className="adm-gps-seg">
                                  {walkBefore ? (
                                    <div
                                      className="mono"
                                      style={{
                                        fontSize: 11,
                                        color: 'var(--accent)',
                                        paddingBottom: 4,
                                        borderBottom: '1px solid rgba(255,255,255,0.05)',
                                      }}
                                    >
                                      WALKING · {walkBefore.distanceMeters}m ({walkBefore.durationMinutes}{' '}
                                      min, {walkBefore.avgSpeedMps} m/s, {walkBefore.bearingDeg}°{' '}
                                      {walkBefore.compass}) · {walkBefore.waypoints.length} OSRM GPS
                                      pts
                                    </div>
                                  ) : null}
                                  <div
                                    style={{
                                      display: 'flex',
                                      justifyContent: 'space-between',
                                      gap: 8,
                                      flexWrap: 'wrap',
                                    }}
                                  >
                                    <b>{v.placeName}</b>
                                    <span className="adm-badge ok mono">{v.semanticType}</span>
                                  </div>
                                  <div className="mono" style={{ fontSize: 11.5, color: '#eae8e3' }}>
                                    GPS {formatGpsPair(v.lat, v.lng, 6)} (±{v.accuracyM}m) ·{' '}
                                    <a
                                      href={v.osmUrl}
                                      target="_blank"
                                      rel="noreferrer"
                                      style={{ color: 'var(--accent)' }}
                                    >
                                      OSM ↗
                                    </a>
                                  </div>
                                  <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                                    {v.address} · {v.startTimeIso.slice(11, 16)} to{' '}
                                    {v.endTimeIso.slice(11, 16)} ({v.durationMinutes} min)
                                  </div>
                                </div>
                              );
                            })}

                            {locHistory.recordedFixes.length > 0 ? (
                              <div style={{ borderTop: '1px solid var(--line)', paddingTop: 8 }}>
                                <div className="geo-kicker" style={{ marginBottom: 4 }}>
                                  Recorded / Imported Hardware GPS Fixes (
                                  {locHistory.recordedFixes.length})
                                </div>
                                {locHistory.recordedFixes.slice(0, 6).map((fx) => (
                                  <div
                                    key={fx._id}
                                    className="mono"
                                    style={{
                                      fontSize: 11,
                                      color: 'var(--muted)',
                                      padding: '3px 0',
                                      display: 'flex',
                                      justifyContent: 'space-between',
                                      gap: 8,
                                      flexWrap: 'wrap',
                                    }}
                                  >
                                    <span>
                                      [{fx.source}] {formatGpsPair(fx.lat, fx.lng, 6)} ·{' '}
                                      {fx.placeName}
                                    </span>
                                    <span>{new Date(fx.timestampMs).toLocaleString()}</span>
                                  </div>
                                ))}
                              </div>
                            ) : null}
                          </div>
                        </div>
                      );
                    })()}
                  </>
                )}
              </div>

              {/* ==================== DEDICATED 1:1 ANDROID PHONE + REAL SIM + STICKY IP / GEO LOCK ==================== */}
              <div className="adm-card" style={{ marginTop: 16 }}>
                <div className="adm-card-head">
                  <div>
                    <div className="adm-card-title">
                      Dedicated Android Phone (1:1 Redroid ARM64), Real SIM Bridge &amp; Sticky IP /
                      Geo-Fence Lock
                    </div>
                    <div className="geo-hint" style={{ margin: 0 }}>
                      Immutable handset IMEI/ANDROID_ID, physical SIM carrier MCC/MNC, and
                      fail-closed iptables kill-switch so every login stays on one device, one
                      sticky IP, and one Carolinas metro area.
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    {androidDevice?.device ? (
                      <span
                        className={`adm-badge mono ${
                          androidDevice.device.lockComplianceStatus === 'verified_locked'
                            ? 'ok'
                            : androidDevice.device.lockComplianceStatus.startsWith('blocked_')
                              ? 'err'
                              : 'warn'
                        }`}
                      >
                        {androidDevice.device.lockComplianceStatus}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      className="geo-btn active"
                      disabled={busyAction !== null}
                      onClick={handleDownloadDeviceBundle}
                    >
                      {busyAction === 'dev-bundle'
                        ? 'Packaging...'
                        : 'Download Redroid + Kill-Switch'}
                    </button>
                  </div>
                </div>

                {androidDevice === undefined ? (
                  <div className="geo-hint" style={{ margin: 0 }}>
                    Loading 1:1 Android phone &amp; sticky-IP lock profile...
                  </div>
                ) : (
                  <>
                    <div className="adm-summary-box">
                      <div className="adm-kv">
                        <span className="k">1:1 Device ID &amp; OEM</span>
                        <span className="v mono">
                          {androidDevice.device.deviceId} · {androidDevice.device.marketingName} (
                          {androidDevice.device.model}) · ADB 127.0.0.1:
                          {androidDevice.device.adbPort}
                        </span>
                      </div>
                      <div className="adm-kv">
                        <span className="k">IMEI &amp; SIM Baseband</span>
                        <span className="v mono">
                          IMEI{' '}
                          {revealSecrets && androidDevice.device.imei
                            ? androidDevice.device.imei
                            : androidDevice.device.maskedImei}{' '}
                          · {androidDevice.device.simOperatorName} ({androidDevice.device.mccMnc}) ·
                          slot {androidDevice.device.modemSlot}
                        </span>
                      </div>
                      <div className="adm-kv">
                        <span className="k">Carolinas Metro Lock</span>
                        <span className="v mono">
                          {androidDevice.device.geoLock.hubSlug} (
                          {androidDevice.device.geoLock.state}) [
                          {androidDevice.device.geoLock.latMin.toFixed(2)}..
                          {androidDevice.device.geoLock.latMax.toFixed(2)},{' '}
                          {androidDevice.device.geoLock.lngMin.toFixed(2)}..
                          {androidDevice.device.geoLock.lngMax.toFixed(2)}] ·{' '}
                          {androidDevice.device.timezone}
                        </span>
                      </div>
                      <div className="adm-kv">
                        <span className="k">Sticky IP &amp; Egress</span>
                        <span className="v mono">
                          {androidDevice.device.egressMode} ·{' '}
                          {androidDevice.device.stickyIpCidr ||
                            (revealSecrets && androidDevice.device.pinnedExitIp
                              ? androidDevice.device.pinnedExitIp
                              : androidDevice.device.maskedPinnedExitIp) ||
                            'Auto-pins on first Carolinas LTE session'}
                          {androidDevice.device.expectedAsn
                            ? ` · ${androidDevice.device.expectedAsn}`
                            : ''}
                        </span>
                      </div>
                      {androidDevice.device.lastLockReason ? (
                        <div className="adm-kv">
                          <span className="k">Last Guard Check</span>
                          <span className="v mono">{androidDevice.device.lastLockReason}</span>
                        </div>
                      ) : null}
                    </div>

                    <form onSubmit={handleSaveDeviceLock} className="adm-field-grid">
                      <div className="adm-field">
                        <label htmlFor="adm-dev-runtime">Android Runtime</label>
                        <select
                          id="adm-dev-runtime"
                          className="adm-select mono"
                          value={deviceForm.runtimeKind}
                          onChange={(e) =>
                            setDeviceForm({ ...deviceForm, runtimeKind: e.target.value })
                          }
                        >
                          <option value="redroid_arm64">redroid_arm64 (spark Android 14)</option>
                          <option value="waydroid_arm64">waydroid_arm64 (LXC Android)</option>
                          <option value="qemu_kvm_arm64">qemu_kvm_arm64 (KVM Cuttlefish)</option>
                          <option value="physical_adb">physical_adb (USB Handset P4)</option>
                        </select>
                      </div>
                      <div className="adm-field">
                        <label htmlFor="adm-dev-egress">Sticky Egress Mode</label>
                        <select
                          id="adm-dev-egress"
                          className="adm-select mono"
                          value={deviceForm.egressMode}
                          onChange={(e) =>
                            setDeviceForm({ ...deviceForm, egressMode: e.target.value })
                          }
                        >
                          <option value="lte_modem_netns">lte_modem_netns (Real SIM CGNAT)</option>
                          <option value="wireguard_sticky">wireguard_sticky (Carolinas WG)</option>
                          <option value="socks5_tun2socks">socks5_tun2socks (Sticky SOCKS5)</option>
                        </select>
                      </div>
                      <div className="adm-field">
                        <label htmlFor="adm-dev-ip">Pinned Exit IPv4 (optional)</label>
                        <input
                          id="adm-dev-ip"
                          className="adm-input mono"
                          value={deviceForm.pinnedExitIp}
                          onChange={(e) =>
                            setDeviceForm({ ...deviceForm, pinnedExitIp: e.target.value })
                          }
                          placeholder={
                            androidDevice.device.maskedPinnedExitIp
                              ? `${androidDevice.device.maskedPinnedExitIp} (configured)`
                              : '174.196.88.14'
                          }
                        />
                      </div>
                      <div className="adm-field">
                        <label htmlFor="adm-dev-cidr">Sticky IPv4 CIDR Lock</label>
                        <input
                          id="adm-dev-cidr"
                          className="adm-input mono"
                          value={deviceForm.stickyIpCidr}
                          onChange={(e) =>
                            setDeviceForm({ ...deviceForm, stickyIpCidr: e.target.value })
                          }
                          placeholder="174.196.88.0/24"
                        />
                      </div>
                      <div className="adm-field">
                        <label htmlFor="adm-dev-asn">Expected Carrier / ISP ASN</label>
                        <input
                          id="adm-dev-asn"
                          className="adm-input mono"
                          value={deviceForm.expectedAsn}
                          onChange={(e) =>
                            setDeviceForm({ ...deviceForm, expectedAsn: e.target.value })
                          }
                          placeholder="AS6167"
                        />
                      </div>
                      <div className="adm-field">
                        <label htmlFor="adm-dev-modem">Bound SIM / Modem Slot</label>
                        <input
                          id="adm-dev-modem"
                          className="adm-input mono"
                          value={deviceForm.modemSlot}
                          onChange={(e) =>
                            setDeviceForm({ ...deviceForm, modemSlot: e.target.value })
                          }
                          placeholder="modem-ch0110"
                        />
                      </div>
                      <div className="adm-field full">
                        <label htmlFor="adm-dev-proxy">
                          Sticky Carolinas SOCKS5 Tunnel (used by both tun2socks &amp; Gmail
                          SMTPS/IMAPS)
                        </label>
                        <input
                          id="adm-dev-proxy"
                          type={revealSecrets ? 'text' : 'password'}
                          autoComplete="off"
                          className="adm-input mono"
                          value={deviceForm.proxyEndpoint}
                          onChange={(e) =>
                            setDeviceForm({ ...deviceForm, proxyEndpoint: e.target.value })
                          }
                          placeholder={
                            androidDevice.device.maskedProxyEndpoint
                              ? `${androidDevice.device.maskedProxyEndpoint} (configured)`
                              : 'socks5://198.51.100.10:1080'
                          }
                        />
                      </div>
                      <div className="adm-btn-row full">
                        <button
                          type="submit"
                          className="geo-btn active"
                          disabled={busyAction !== null}
                        >
                          {busyAction === 'dev-save'
                            ? 'Saving Lock...'
                            : 'Save Phone & Sticky IP Lock'}
                        </button>
                      </div>
                    </form>

                    <div
                      style={{
                        display: 'flex',
                        gap: 8,
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        marginTop: 8,
                      }}
                    >
                      <input
                        aria-label="Observed exit IPv4 for session guard check"
                        className="adm-input mono"
                        style={{ maxWidth: 240 }}
                        value={guardProbeIp}
                        onChange={(e) => setGuardProbeIp(e.target.value)}
                        placeholder="Test exit IP (e.g. 174.196.88.14)"
                      />
                      <button
                        type="button"
                        className="geo-btn"
                        disabled={busyAction !== null || !guardProbeIp.trim()}
                        onClick={handleTestSessionGuard}
                      >
                        {busyAction === 'dev-guard-test'
                          ? 'Verifying Lock...'
                          : 'Test Session Guard'}
                      </button>
                    </div>
                  </>
                )}
              </div>

              {/* ==================== CALENDAR (.ICS) & GEOTAGGED CAMERA ROLL ==================== */}
              {(() => {
                const publicCalendarUrl = resolvePublicCalendarUrl(
                  selectedCh,
                  detail.character.googleCalendarId,
                );
                return (
                  <div className="adm-card" style={{ marginTop: 16 }}>
                    <div className="adm-card-head">
                      <div>
                        <div className="adm-card-title">
                          Google Calendar (.ics / CalDAV) &amp; Geotagged Camera Roll (EXIF)
                        </div>
                        <div className="geo-hint" style={{ margin: 0 }}>
                          Live RFC 5545 schedule feed for DAVx5 / Google Calendar plus
                          handset-matched EXIF GPS camera-roll stills for Google Photos backup.
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                        <button
                          type="button"
                          className="geo-btn"
                          disabled={busyAction !== null}
                          onClick={() => copyText('character .ics URL', publicCalendarUrl)}
                        >
                          Copy .ics URL
                        </button>
                        <button
                          type="button"
                          className="geo-btn active"
                          disabled={busyAction !== null}
                          onClick={handleDownloadCalendarIcs}
                        >
                          {busyAction === 'cal-dl' ? 'Building .ics...' : 'Download .ics'}
                        </button>
                      </div>
                    </div>

                    <div className="adm-summary-box">
                      <div className="adm-kv">
                        <span className="k">Calendar Feed</span>
                        <span className="v mono">
                          <a
                            href={publicCalendarUrl}
                            target="_blank"
                            rel="noreferrer"
                            style={{ color: 'var(--accent)' }}
                          >
                            {publicCalendarUrl}
                          </a>
                        </span>
                      </div>
                      <div className="adm-kv">
                        <span className="k">Assigned Handset</span>
                        <span className="v mono">
                          {cameraRoll
                            ? `${cameraRoll.handset.make} ${cameraRoll.handset.model} (${(cameraRoll.handset.focalLengthHundredthsMm / 100).toFixed(2)}mm f/${(cameraRoll.handset.fNumberTenths / 10).toFixed(1)})`
                            : 'Loading handset EXIF profile...'}
                        </span>
                      </div>
                    </div>

                    {cameraRoll === undefined ? (
                      <div className="geo-hint" style={{ margin: 0 }}>
                        Loading geotagged camera-roll EXIF manifest...
                      </div>
                    ) : cameraRoll.shots.length === 0 ? (
                      <div className="geo-hint" style={{ margin: 0 }}>
                        No geotagged camera-roll stills generated for {detail.character.name} yet.
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <div className="geo-kicker">
                          Recent Lived Camera-Roll Stills ({cameraRoll.shots.length} EXIF GPS JPEGs)
                        </div>
                        {cameraRoll.shots.map((shot) => (
                          <div
                            key={shot.filename}
                            className="adm-gps-seg"
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              gap: 10,
                              flexWrap: 'wrap',
                            }}
                          >
                            <div>
                              <div className="mono" style={{ fontSize: 12, color: '#eae8e3' }}>
                                <b>{shot.filename}</b> · {shot.placeName}
                              </div>
                              <div className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                                EXIF {shot.exifDateTimeLocal} · GPS {formatGpsPair(shot.lat, shot.lng, 5)}{' '}
                                · {shot.make} {shot.model} ISO {shot.iso}
                              </div>
                            </div>
                            <button
                              type="button"
                              className="geo-btn"
                              disabled={busyAction !== null}
                              aria-label={`Download EXIF JPEG ${shot.filename}`}
                              onClick={() => handleDownloadExifPhoto(shot.index)}
                            >
                              {busyAction === `photo-${shot.index}`
                                ? 'Encoding...'
                                : 'Download EXIF .jpg'}
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* ==================== LIVE REAL GMAIL & SMS COMMS ==================== */}
              <div className="adm-card adm-comms-card">
                <div className="adm-card-head">
                  <div>
                    <div className="adm-card-title">
                      Live Character Comms (Real Gmail SMTPS/IMAPS &amp; Phone-Farm SMS)
                    </div>
                    <div className="geo-hint" style={{ margin: 0 }}>
                      Outbound and inbound messages update character memories with automatic PII/OTP
                      scrubbing on public TV fields.
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    {detail.gmail ? (
                      <button
                        type="button"
                        className="geo-btn"
                        disabled={busyAction === 'email-poll'}
                        onClick={handlePollGmail}
                      >
                        {busyAction === 'email-poll' ? 'Polling IMAPS...' : 'Poll Gmail Inbox'}
                      </button>
                    ) : null}
                    <span className="adm-badge mono">
                      {(effectiveCommsHistory?.items.length ?? 0)} messages
                    </span>
                  </div>
                </div>

                <div className="adm-comms-split">
                  {/* Gmail composer */}
                  <div className="adm-comms-pane">
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <b style={{ fontSize: 12.5 }}>Send Real Gmail</b>
                      <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                        {detail.gmail ? detail.gmail.email : 'Connect Gmail first'}
                      </span>
                    </div>
                    <div className="adm-field">
                      <label htmlFor="adm-email-to">To Email</label>
                      <input
                        id="adm-email-to"
                        className="adm-input mono"
                        type="email"
                        disabled={!detail.gmail}
                        value={emailDraft.toEmail}
                        onChange={(e) => setEmailDraft({ ...emailDraft, toEmail: e.target.value })}
                        placeholder="recipient@domain.com"
                      />
                    </div>
                    <div className="adm-field">
                      <label htmlFor="adm-email-subject">Subject</label>
                      <input
                        id="adm-email-subject"
                        className="adm-input"
                        disabled={!detail.gmail}
                        value={emailDraft.subject}
                        onChange={(e) => setEmailDraft({ ...emailDraft, subject: e.target.value })}
                        placeholder={`Note from ${detail.character.name}`}
                      />
                    </div>
                    <div className="adm-field">
                      <label htmlFor="adm-email-prompt">
                        Optional Character Prompt (for AI voice draft)
                      </label>
                      <input
                        id="adm-email-prompt"
                        className="adm-input"
                        disabled={!detail.gmail}
                        value={emailDraft.prompt}
                        onChange={(e) => setEmailDraft({ ...emailDraft, prompt: e.target.value })}
                        placeholder="Confirm Tuesday coffee meetup in Charlotte..."
                      />
                    </div>
                    <div className="adm-field">
                      <label htmlFor="adm-email-body">Body</label>
                      <textarea
                        id="adm-email-body"
                        className="adm-textarea"
                        rows={3}
                        disabled={!detail.gmail}
                        value={emailDraft.body}
                        onChange={(e) => setEmailDraft({ ...emailDraft, body: e.target.value })}
                        placeholder="Plain-text message sent via smtp.gmail.com:465..."
                      />
                    </div>
                    <div className="adm-btn-row">
                      <button
                        type="button"
                        className="geo-btn active"
                        disabled={
                          !detail.gmail ||
                          !emailDraft.toEmail.trim() ||
                          !emailDraft.body.trim() ||
                          busyAction !== null
                        }
                        onClick={() => handleSendGmail('send')}
                      >
                        {busyAction === 'email-send' ? 'Sending SMTPS...' : 'Send Real Email'}
                      </button>
                      <button
                        type="button"
                        className="geo-btn"
                        disabled={!detail.gmail || !emailDraft.toEmail.trim() || busyAction !== null}
                        onClick={() => handleSendGmail('dry-run')}
                      >
                        {busyAction === 'email-dry-run' ? 'Drafting...' : 'Draft in Voice'}
                      </button>
                      <button
                        type="button"
                        className="geo-btn"
                        disabled={
                          !detail.gmail ||
                          !emailDraft.toEmail.trim() ||
                          !emailDraft.prompt.trim() ||
                          busyAction !== null
                        }
                        onClick={() => handleSendGmail('llm-send')}
                      >
                        {busyAction === 'email-llm-send' ? 'Drafting & Sending...' : 'Draft & Send'}
                      </button>
                    </div>
                  </div>

                  {/* Real SMS composer */}
                  <form onSubmit={handleQueueSms} className="adm-comms-pane">
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <b style={{ fontSize: 12.5 }}>Queue Real eSIM SMS</b>
                      <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                        {detail.esim ? detail.esim.maskedPhone : 'Connect eSIM first'}
                      </span>
                    </div>
                    <div className="adm-field">
                      <label htmlFor="adm-sms-to">Recipient Mobile (+1 NANP, non-VOIP)</label>
                      <input
                        id="adm-sms-to"
                        className="adm-input mono"
                        required
                        disabled={!detail.esim}
                        value={smsDraft.toPhone}
                        onChange={(e) => setSmsDraft({ ...smsDraft, toPhone: e.target.value })}
                        placeholder="+17043429911"
                      />
                    </div>
                    <div className="adm-field">
                      <label htmlFor="adm-sms-body">
                        SMS Text (max 459 chars / 3 GSM-7 segments)
                      </label>
                      <textarea
                        id="adm-sms-body"
                        className="adm-textarea"
                        rows={5}
                        required
                        maxLength={459}
                        disabled={!detail.esim}
                        value={smsDraft.body}
                        onChange={(e) => setSmsDraft({ ...smsDraft, body: e.target.value })}
                        placeholder="Queued to /admin-api/comms/sms-outbox for phone-farm Gammu modem..."
                      />
                    </div>
                    <div className="adm-btn-row">
                      <button
                        type="submit"
                        className="geo-btn active"
                        disabled={
                          !detail.esim ||
                          !smsDraft.toPhone.trim() ||
                          !smsDraft.body.trim() ||
                          busyAction !== null
                        }
                      >
                        {busyAction === 'sms-send' ? 'Queueing...' : 'Queue Real SMS'}
                      </button>
                      <span className="geo-hint mono" style={{ margin: 0 }}>
                        {smsDraft.body.length}/459
                      </span>
                    </div>
                  </form>
                </div>

                {/* Auto-Reply Allowlist (US-007) */}
                <div className="adm-comms-pane">
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 8,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div>
                      <b style={{ fontSize: 12.5 }}>Auto-Reply Allowlist (US-007)</b>
                      <div className="geo-hint" style={{ margin: 0 }}>
                        Trusted +1 mobile numbers and authenticated email senders bypass manual hold
                        for {formatCh(selectedCh)}.
                      </div>
                    </div>
                    <span className="adm-badge mono">
                      {replyAllowlist?.count ?? 0} trusted
                    </span>
                  </div>

                  {(replyAllowlist?.count ?? 0) === 0 ? (
                    <div className="geo-hint" style={{ margin: 0 }}>
                      No allowlisted senders yet. Inbound replies require operator approval by
                      default.
                    </div>
                  ) : (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                      {(revealSecrets && replyAllowlist?.allowlist
                        ? replyAllowlist.allowlist
                        : replyAllowlist?.maskedAllowlist ?? []
                      ).map((entry, idx) => (
                        <span
                          key={`${entry}-${idx}`}
                          className="adm-badge ok mono"
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                            textTransform: 'none',
                            fontSize: 11,
                          }}
                        >
                          <span>{entry}</span>
                          {revealSecrets && replyAllowlist?.allowlist ? (
                            <button
                              type="button"
                              className="adm-btn-danger"
                              style={{ padding: '1px 5px', fontSize: 10 }}
                              disabled={busyAction !== null}
                              aria-label={`Remove trusted sender ${entry}`}
                              onClick={() => handleRemoveAllowlistSender(entry)}
                            >
                              Remove
                            </button>
                          ) : null}
                        </span>
                      ))}
                      {!revealSecrets ? (
                        <span className="geo-hint" style={{ margin: 0 }}>
                          Reveal secrets to view full addresses or remove entries.
                        </span>
                      ) : null}
                    </div>
                  )}

                  <form
                    onSubmit={handleAddAllowlistSender}
                    style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}
                  >
                    <input
                      aria-label={`Trusted sender for ${formatCh(selectedCh)}`}
                      className="adm-input mono"
                      style={{ flex: '1 1 220px' }}
                      value={allowlistDraft}
                      onChange={(e) => setAllowlistDraft(e.target.value)}
                      placeholder="+17045550199 or trusted@domain.com"
                    />
                    <button
                      type="submit"
                      className="geo-btn active"
                      disabled={busyAction !== null || !allowlistDraft.trim()}
                    >
                      {busyAction === 'allowlist-add' ? 'Adding...' : 'Add Trusted Sender'}
                    </button>
                  </form>
                </div>

                {pendingReplies && pendingReplies.items.length > 0 ? (
                  <div
                    style={{
                      border: '1px solid rgba(233, 185, 73, 0.45)',
                      background: 'rgba(233, 185, 73, 0.07)',
                      borderRadius: 10,
                      padding: 12,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    }}
                  >
                    <div className="geo-kicker" style={{ color: 'var(--warm)' }}>
                      Pending Character Replies Awaiting Approval ({pendingReplies.count})
                    </div>
                    {pendingReplies.items.map((draft) => {
                      const chLabel = `CH ${String(draft.channelNumber ?? selectedCh).padStart(4, '0')}`;
                      const editState: ReplyEditEntry = replyEdits[draft._id] ?? {
                        subject: draft.subject ?? '',
                        body: draft.body,
                        subjectEdited: false,
                        bodyEdited: false,
                      };
                      const canApproveBody = editState.bodyEdited
                        ? Boolean(editState.body.trim())
                        : Boolean(draft.body.trim());
                      return (
                        <div key={draft._id} className="adm-comm-row">
                          <div className="adm-comm-meta">
                            <span className="adm-badge warn mono">
                              {chLabel} · {draft.channel} reply to{' '}
                              {revealSecrets && draft.peerAddress
                                ? draft.peerAddress
                                : draft.maskedPeerAddress}
                            </span>
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                className="geo-btn active"
                                disabled={busyAction !== null || !canApproveBody}
                                aria-label={`Approve ${draft.channel} reply for ${chLabel}`}
                                onClick={() => handleApproveReply(draft, false)}
                              >
                                {busyAction === `approve-${draft._id}`
                                  ? 'Sending...'
                                  : draft.channel === 'sms'
                                    ? 'Approve & Queue SMS'
                                    : 'Approve & Send Email'}
                              </button>
                              {revealSecrets && draft.peerAddress ? (
                                <button
                                  type="button"
                                  className="geo-btn"
                                  disabled={busyAction !== null || !canApproveBody}
                                  aria-label={`Approve and allowlist ${draft.channel} sender for ${chLabel}`}
                                  onClick={() => handleApproveReply(draft, true)}
                                >
                                  {busyAction === `approve-allow-${draft._id}`
                                    ? 'Allowlisting...'
                                    : 'Approve & Allowlist'}
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="adm-btn-danger"
                                disabled={busyAction !== null}
                                aria-label={`Reject ${draft.channel} reply for ${chLabel}`}
                                onClick={() => handleRejectReply(draft._id)}
                              >
                                Reject
                              </button>
                            </div>
                          </div>
                          {draft.channel === 'gmail' ? (
                            <input
                              className="adm-input"
                              aria-label={`Subject for ${chLabel} reply`}
                              value={editState.subject}
                              onChange={(e) =>
                                setReplyEdits((prev) => {
                                  const cur = prev[draft._id];
                                  return {
                                    ...prev,
                                    [draft._id]: {
                                      subject: e.target.value,
                                      body: cur ? cur.body : draft.body,
                                      subjectEdited: true,
                                      bodyEdited: cur?.bodyEdited ?? false,
                                    },
                                  };
                                })
                              }
                            />
                          ) : null}
                          <textarea
                            className="adm-textarea"
                            rows={2}
                            maxLength={draft.channel === 'sms' ? 459 : 4000}
                            aria-label={`Reply body for ${chLabel}`}
                            value={editState.body}
                            onChange={(e) =>
                              setReplyEdits((prev) => {
                                const cur = prev[draft._id];
                                return {
                                  ...prev,
                                  [draft._id]: {
                                    subject: cur ? cur.subject : (draft.subject ?? ''),
                                    body: e.target.value,
                                    subjectEdited: cur?.subjectEdited ?? false,
                                    bodyEdited: true,
                                  },
                                };
                              })
                            }
                          />
                        </div>
                      );
                    })}
                  </div>
                ) : null}

                <div className="adm-comms-log">
                  <div className="geo-kicker">
                    Recent Real-World Messages ({revealSecrets ? 'Unmasked' : 'PII Masked'})
                  </div>
                  {effectiveCommsHistory === undefined ? (
                    <div className="geo-hint" style={{ margin: 0 }}>
                      Loading real-world message history...
                    </div>
                  ) : effectiveCommsHistory.items.length === 0 ? (
                    <div className="geo-hint" style={{ margin: 0 }}>
                      No real emails or SMS messages recorded for {detail.character.name} yet.
                    </div>
                  ) : (
                    effectiveCommsHistory.items.map((msg) => {
                      const rowId = (msg.commId ?? msg._id).trim();
                      const isInboundEmail = isInboundEmailComm(msg);
                      const mirrored = isMirroredComm(msg);
                      const isReplyOpen = Boolean(stalwartReplyOpen[rowId]);
                      const replyDraft = stalwartReplyDrafts[rowId] ?? {
                        subject: formatReplySubject(msg.subject),
                        body: '',
                      };
                      const feedback = stalwartReplyFeedback[rowId];
                      return (
                        <div key={msg._id} className="adm-comm-row">
                          <div className="adm-comm-meta">
                            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                              <span
                                className={`adm-badge ${
                                  msg.status === 'sent' || msg.status === 'received'
                                    ? 'ok'
                                    : msg.status === 'failed'
                                      ? 'err'
                                      : 'warn'
                                }`}
                              >
                                {msg.channel} · {msg.direction} · {msg.status}
                              </span>
                              {isInboundEmail ? (
                                <>
                                  <span
                                    className={`adm-badge ${
                                      msg.senderAuthenticated ? 'ok' : 'warn'
                                    }`}
                                  >
                                    {msg.senderAuthenticated ? 'auth pass' : 'unauthenticated'}
                                  </span>
                                  <span
                                    className={`adm-badge ${mirrored ? 'ok' : 'warn'}`}
                                    title={
                                      msg.mirroredAt
                                        ? `Mirrored at ${new Date(msg.mirroredAt).toLocaleString()}`
                                        : 'Awaiting Stalwart IMAP mirror'
                                    }
                                  >
                                    {mirrored
                                      ? `IMAP mirrored${
                                          typeof msg.imapUid === 'number' ? ` #${msg.imapUid}` : ''
                                        }`
                                      : 'mirror pending'}
                                  </span>
                                </>
                              ) : null}
                              <span className="mono">
                                {revealSecrets && msg.peerAddress
                                  ? msg.peerAddress
                                  : msg.maskedPeerAddress}
                              </span>
                              {msg.deviceId ? (
                                <span className="mono" style={{ color: 'var(--muted)', fontSize: 11 }}>
                                  ({msg.deviceId})
                                </span>
                              ) : null}
                              {msg.mailId ? (
                                <span className="mono" style={{ color: 'var(--muted)', fontSize: 11 }}>
                                  mailId: {msg.mailId}
                                </span>
                              ) : null}
                            </div>
                            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                              {isInboundEmail ? (
                                <button
                                  type="button"
                                  className="geo-btn"
                                  disabled={busyAction !== null || !rowId}
                                  onClick={() => {
                                    setStalwartReplyDrafts((prev) =>
                                      prev[rowId]
                                        ? prev
                                        : {
                                            ...prev,
                                            [rowId]: {
                                              subject: formatReplySubject(msg.subject),
                                              body: '',
                                            },
                                          },
                                    );
                                    setStalwartReplyOpen((prev) => ({
                                      ...prev,
                                      [rowId]: !prev[rowId],
                                    }));
                                  }}
                                >
                                  {isReplyOpen ? 'Close Reply' : 'Reply via @aitown.tv'}
                                </button>
                              ) : null}
                              <span className="mono" style={{ color: 'var(--muted)', fontSize: 11 }}>
                                {new Date(msg.createdAt).toLocaleString()}
                              </span>
                            </div>
                          </div>
                          {msg.subject ? (
                            <div style={{ fontWeight: 600 }}>{msg.subject}</div>
                          ) : null}
                          <div style={{ color: 'var(--muted)', whiteSpace: 'pre-wrap' }}>
                            {msg.body}
                          </div>
                          {msg.error ? (
                            <div className="mono" style={{ color: '#f08c7a', fontSize: 11 }}>
                              Error: {msg.error}
                            </div>
                          ) : null}
                          {isReplyOpen ? (
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                void handleSendStalwartReply(msg);
                              }}
                              style={{
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 6,
                                marginTop: 6,
                                paddingTop: 6,
                                borderTop: '1px solid var(--line)',
                              }}
                            >
                              <div className="geo-hint" style={{ margin: 0 }}>
                                Reply via <span className="mono">@aitown.tv</span> to{' '}
                                <span className="mono">
                                  {revealSecrets && (msg.fromAddress ?? msg.peerAddress)
                                    ? (msg.fromAddress ?? msg.peerAddress)
                                    : `${msg.maskedPeerAddress} (resolved server-side via replyToCommId)`}
                                </span>
                              </div>
                              <input
                                className="adm-input"
                                aria-label={`Stalwart reply subject for ${rowId}`}
                                value={replyDraft.subject}
                                disabled={busyAction !== null}
                                onChange={(e) =>
                                  setStalwartReplyDrafts((prev) => ({
                                    ...prev,
                                    [rowId]: { ...replyDraft, subject: e.target.value },
                                  }))
                                }
                                placeholder="Re: Subject"
                              />
                              <textarea
                                className="adm-textarea"
                                rows={2}
                                aria-label={`Stalwart reply body for ${rowId}`}
                                value={replyDraft.body}
                                disabled={busyAction !== null}
                                onChange={(e) =>
                                  setStalwartReplyDrafts((prev) => ({
                                    ...prev,
                                    [rowId]: { ...replyDraft, body: e.target.value },
                                  }))
                                }
                                placeholder="Write reply to enqueue in Stalwart @aitown.tv outbox..."
                              />
                              <div className="adm-btn-row" style={{ marginTop: 0 }}>
                                <button
                                  type="submit"
                                  className="geo-btn active"
                                  disabled={busyAction !== null || !replyDraft.body.trim()}
                                >
                                  {busyAction === `stalwart-reply-${rowId}`
                                    ? 'Queueing...'
                                    : 'Send via @aitown.tv'}
                                </button>
                                <button
                                  type="button"
                                  className="geo-btn"
                                  disabled={busyAction !== null}
                                  onClick={() =>
                                    setStalwartReplyOpen((prev) => ({ ...prev, [rowId]: false }))
                                  }
                                >
                                  Cancel
                                </button>
                              </div>
                            </form>
                          ) : null}
                          {feedback ? (
                            <div
                              className={`adm-banner-msg ${feedback.kind}`}
                              style={{ marginTop: 4 }}
                            >
                              {feedback.text}
                            </div>
                          ) : null}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Redacted Character Audit Trail */}
              <div className="adm-audit-list">
                <div className="geo-kicker" style={{ marginBottom: 8 }}>
                  Audit Trail (Secrets Redacted) · {detail.auditLog.length} events
                </div>
                {detail.auditLog.length === 0 ? (
                  <div className="geo-hint" style={{ margin: 0 }}>
                    No identity changes recorded for {detail.character.name} yet.
                  </div>
                ) : (
                  detail.auditLog.map((entry) => (
                    <div key={entry._id} className="adm-audit-item">
                      <div>
                        <b className="mono">{entry.action}</b>{' '}
                        <span className="mono" style={{ color: 'var(--muted)', fontSize: 11 }}>
                          {JSON.stringify(entry.details)}
                        </span>
                      </div>
                      <span className="mono" style={{ color: 'var(--muted)', whiteSpace: 'nowrap' }}>
                        {new Date(entry.createdAt).toLocaleString()}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </>
          )}
        </section>
      </div>
      )}

      {showImportModal ? (
        <BulkImportModal
          onClose={() => setShowImportModal(false)}
          onSubmit={async (payload) => {
            const res = await importPoolMut({ token, ...payload });
            setFlash({
              kind: 'ok',
              text: `Imported ${res.esimsImported} eSIMs and ${res.gmailsImported} Gmails (${res.boundCharacters} directly bound to characters).`,
            });
            setShowImportModal(false);
          }}
        />
      ) : null}

      {showGpsImportModal ? (
        <LocationHistoryImportModal
          channelNumber={selectedCh}
          characterName={detail?.character.name ?? formatCh(selectedCh)}
          onClose={() => setShowGpsImportModal(false)}
          onSubmit={async (payload, source) => {
            const res = await importLocHistoryMut({
              token,
              channelNumber: selectedCh,
              payload,
              source,
            });
            setFlash({
              kind: 'ok',
              text: `Imported ${res.importedCount} real GPS fixes (${res.format}) into ${res.characterName}'s Google Location History.`,
            });
            setShowGpsImportModal(false);
          }}
        />
      ) : null}

      {showApiModal ? (
        <ApiReferenceModal
          selectedCh={selectedCh}
          onExportWithSecrets={() => {
            setShowApiModal(false);
            void handleExportJson(true);
          }}
          onClose={() => setShowApiModal(false)}
        />
      ) : null}
    </div>
  );
}

function GpsRoutePlot({
  day,
  liveFix,
}: {
  day: DayLocationHistory;
  liveFix: LiveGpsFix | null;
}) {
  const width = 320;
  const height = 220;
  const pad = 22;
  const bb = day.summary.boundingBox;
  const latSpan = Math.max(0.0025, bb.maxLat - bb.minLat);
  const lngSpan = Math.max(0.0025, bb.maxLng - bb.minLng);
  const minLat = bb.minLat - latSpan * 0.12;
  const maxLat = bb.maxLat + latSpan * 0.12;
  const minLng = bb.minLng - lngSpan * 0.12;
  const maxLng = bb.maxLng + lngSpan * 0.12;

  const project = (lat: number, lng: number): [number, number] => {
    const x = pad + ((lng - minLng) / (maxLng - minLng)) * (width - pad * 2);
    const y = height - pad - ((lat - minLat) / (maxLat - minLat)) * (height - pad * 2);
    return [Math.round(x * 10) / 10, Math.round(y * 10) / 10];
  };

  const polyPoints = day.fixes.map((f) => project(f.lat, f.lng).join(',')).join(' ');
  const livePt = liveFix ? project(liveFix.lat, liveFix.lng) : null;

  return (
    <div className="adm-gps-map-box">
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11 }}>
        <span className="geo-kicker">WGS84 GPS Track Plot</span>
        <span className="mono" style={{ color: 'var(--muted)' }}>
          {day.fixes.length} GPS pts
        </span>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        style={{ width: '100%', height: 'auto', borderRadius: 7, background: '#07090b' }}
        role="img"
        aria-label={`GPS route plot for ${day.dateIso}`}
      >
        <line x1={pad} y1={height / 2} x2={width - pad} y2={height / 2} stroke="#171d22" strokeDasharray="3 3" />
        <line x1={width / 2} y1={pad} x2={width / 2} y2={height - pad} stroke="#171d22" strokeDasharray="3 3" />
        {polyPoints ? (
          <polyline
            fill="none"
            stroke="rgba(216, 255, 62, 0.55)"
            strokeWidth={2.2}
            strokeLinejoin="round"
            strokeLinecap="round"
            points={polyPoints}
          />
        ) : null}
        {day.visits.map((v, idx) => {
          const [cx, cy] = project(v.lat, v.lng);
          const isHome = v.semanticType === 'TYPE_HOME';
          return (
            <g key={`${v.placeId}-${idx}`}>
              <circle
                cx={cx}
                cy={cy}
                r={isHome ? 5 : 4}
                fill={isHome ? '#6ec8ff' : '#eae8e3'}
                stroke="#07090b"
                strokeWidth={1.5}
              />
            </g>
          );
        })}
        {livePt ? (
          <g>
            <circle cx={livePt[0]} cy={livePt[1]} r={9} fill="rgba(216, 255, 62, 0.22)" />
            <circle cx={livePt[0]} cy={livePt[1]} r={4.5} fill="#d8ff3e" stroke="#07090b" strokeWidth={1.5} />
          </g>
        ) : null}
      </svg>
      <div
        className="mono"
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          fontSize: 10,
          color: 'var(--muted)',
        }}
      >
        <span>
          SW {bb.minLat.toFixed(4)}, {bb.minLng.toFixed(4)}
        </span>
        <span>
          NE {bb.maxLat.toFixed(4)}, {bb.maxLng.toFixed(4)}
        </span>
      </div>
    </div>
  );
}

type TelemetrySource = 'google_takeout' | 'phone_farm_gps' | 'operator';

function parseTelemetrySource(val: string): TelemetrySource {
  if (val === 'phone_farm_gps' || val === 'operator') return val;
  return 'google_takeout';
}

function LocationHistoryImportModal({
  channelNumber,
  characterName,
  onClose,
  onSubmit,
}: {
  channelNumber: number;
  characterName: string;
  onClose: () => void;
  onSubmit: (payload: string, source: TelemetrySource) => Promise<void>;
}) {
  const [source, setSource] = useState<TelemetrySource>('google_takeout');
  const [raw, setRaw] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      await onSubmit(raw, source);
    } catch (ex) {
      setErr(formatErr(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="adm-modal-scrim"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`Import Google Location History for ${characterName}`}
    >
      <div className="adm-modal" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <div className="geo-kicker">
              {formatCh(channelNumber)} · {characterName}
            </div>
            <h3 className="geo-h2 serif" style={{ margin: '4px 0 0' }}>
              Import Google Location History / GPX Fixes
            </h3>
          </div>
          <button type="button" className="geo-btn" onClick={onClose}>
            Close
          </button>
        </div>
        <p className="geo-hint">
          Paste Google Maps <span className="mono">Timeline.json</span> (
          <span className="mono">semanticSegments</span>), Takeout{' '}
          <span className="mono">Records.json</span> (<span className="mono">latitudeE7</span>),
          phone-farm <span className="mono">gps_fix</span> JSON, or <span className="mono">GPX 1.1</span>{' '}
          XML.
        </p>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="adm-field">
            <label htmlFor="adm-gps-source">Telemetry Source</label>
            <select
              id="adm-gps-source"
              className="adm-select"
              value={source}
              onChange={(e) => setSource(parseTelemetrySource(e.target.value))}
            >
              <option value="google_takeout">Google Takeout / Timeline.json</option>
              <option value="phone_farm_gps">Phone-Farm Android GPS Fix Stream</option>
              <option value="operator">Operator Manual GPS Trace</option>
            </select>
          </div>
          <div className="adm-field">
            <label htmlFor="adm-gps-payload">Timeline JSON or GPX 1.1 Track</label>
            <textarea
              id="adm-gps-payload"
              className="adm-textarea mono"
              rows={10}
              required
              value={raw}
              onChange={(e) => setRaw(e.target.value)}
              placeholder={`{\n  "locations": [\n    { "latitudeE7": 352270850, "longitudeE7": -808431240, "accuracy": 6, "timestamp": "2026-11-27T14:00:00Z" }\n  ]\n}`}
            />
          </div>
          {err ? <div className="adm-banner-msg err">{err}</div> : null}
          <div className="adm-btn-row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="geo-btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="geo-btn active" disabled={busy || !raw.trim()}>
              {busy ? 'Importing GPS...' : 'Validate & Attach GPS'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function BulkImportModal({
  onClose,
  onSubmit,
}: {
  onClose: () => void;
  onSubmit: (payload: { esims?: any[]; gmails?: any[] }) => Promise<void>;
}) {
  const [format, setFormat] = useState<'json' | 'esim_csv' | 'gmail_csv'>('json');
  const [raw, setRaw] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function handleRun(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      if (format === 'json') {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
          throw new Error('JSON root must be { "esims": [...], "gmails": [...] }');
        }
        await onSubmit({
          esims: Array.isArray(parsed.esims) ? parsed.esims : undefined,
          gmails: Array.isArray(parsed.gmails) ? parsed.gmails : undefined,
        });
      } else if (format === 'esim_csv') {
        const rows = parseCsvLines(raw);
        const esims = rows
          .filter((r) => r[0]?.toLowerCase() !== 'carrier')
          .map((r) => ({
            carrier: r[0] ?? '',
            phoneNumber: r[1] ?? '',
            iccid: r[2] || undefined,
            lpaUri: r[3] || undefined,
            deviceId: r[4] || undefined,
            channelNumber: r[5] ? Number(r[5]) : undefined,
          }));
        await onSubmit({ esims });
      } else {
        const rows = parseCsvLines(raw);
        const gmails = rows
          .filter((r) => r[0]?.toLowerCase() !== 'email')
          .map((r) => ({
            email: r[0] ?? '',
            password: r[1] || undefined,
            appPassword: r[2] || undefined,
            totpSecret: r[3] || undefined,
            recoveryEmail: r[4] || undefined,
            channelNumber: r[5] ? Number(r[5]) : undefined,
          }));
        await onSubmit({ gmails });
      }
    } catch (ex) {
      setErr(formatErr(ex));
    } finally {
      setBusy(false);
    }
  }

  const placeholder =
    format === 'json'
      ? `{\n  "esims": [\n    { "carrier": "US Mobile (Warp)", "phoneNumber": "+17045550244", "iccid": "89014103211118910720", "lpaUri": "LPA:1$rsp.truphone.com$MATCH-01", "channelNumber": 110 }\n  ],\n  "gmails": [\n    { "email": "resident.ch110@gmail.com", "password": "...", "totpSecret": "JBSWY3DPEHPK3PXP", "channelNumber": 110 }\n  ]\n}`
      : format === 'esim_csv'
        ? `# carrier,phoneNumber,iccid,lpaUri,deviceId,channelNumber(optional)\nUS Mobile (Warp),+17045550244,89014103211118910720,LPA:1$rsp.truphone.com$MATCH1,pixel7-01,110`
        : `# email,password,appPassword,totpSecret,recoveryEmail,channelNumber(optional)\nresident.ch110@gmail.com,Pass123,abcd efgh ijkl mnop,JBSWY3DPEHPK3PXP,recovery.ch110@example.com,110`;

  return (
    <div className="adm-modal-scrim" onClick={onClose}>
      <div className="adm-modal" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <div className="geo-kicker">Batch Provisioning (up to 250 items / call)</div>
            <h3 className="geo-h2 serif" style={{ margin: '4px 0 0' }}>
              Import Real eSIMs &amp; Gmails
            </h3>
          </div>
          <button type="button" className="geo-btn" onClick={onClose}>
            Close
          </button>
        </div>
        <p className="geo-hint">
          Omit <span className="mono">channelNumber</span> to load inventory into the unassigned
          pool, or include <span className="mono">channelNumber</span> (1–1620) to bind directly.
        </p>

        <div className="adm-pills" style={{ marginBottom: 10 }}>
          <button
            type="button"
            className={`adm-pill${format === 'json' ? ' active' : ''}`}
            onClick={() => setFormat('json')}
          >
            JSON Bundle
          </button>
          <button
            type="button"
            className={`adm-pill${format === 'esim_csv' ? ' active' : ''}`}
            onClick={() => setFormat('esim_csv')}
          >
            eSIM CSV
          </button>
          <button
            type="button"
            className={`adm-pill${format === 'gmail_csv' ? ' active' : ''}`}
            onClick={() => setFormat('gmail_csv')}
          >
            Gmail CSV
          </button>
        </div>

        <form onSubmit={handleRun}>
          <textarea
            className="adm-textarea mono"
            rows={11}
            required
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            placeholder={placeholder}
          />
          {err ? <div className="adm-banner-msg err">{err}</div> : null}
          <div className="adm-btn-row" style={{ marginTop: 12, justifyContent: 'flex-end' }}>
            <button type="button" className="geo-btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="geo-btn active" disabled={busy || !raw.trim()}>
              {busy ? 'Importing...' : 'Validate & Import'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function ApiReferenceModal({
  selectedCh,
  onExportWithSecrets,
  onClose,
}: {
  selectedCh: number;
  onExportWithSecrets: () => void;
  onClose: () => void;
}) {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://aitown.tv';
  const chPad = String(selectedCh).padStart(4, '0');
  const snippet = `# 1. Health, fleet overview, roster, pool & bindings export
curl -sS "${origin}/admin-api/health"
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/overview"
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/characters?filter=ip_locked&limit=50"
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/characters/detail?ch=${selectedCh}"
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/pool"
curl -sS -X POST "${origin}/admin-api/pool/import" -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" -d '{"esims":[],"gmails":[]}'
curl -sS -X POST "${origin}/admin-api/pool/assign" -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" -d '{"channelNumber":${selectedCh},"autoPick":true}'
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/export?onlyConnected=1"

# 2. Connect/disconnect real eSIM & Gmail + live IMAPS/SMTPS verification + TOTP for CH ${selectedCh}
curl -sS -X POST "${origin}/admin-api/characters/esim" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \\
  -d '{"channelNumber":${selectedCh},"carrier":"US Mobile (Warp)","phoneNumber":"+17045550244","lpaUri":"LPA:1$rsp.truphone.com$MATCH"}'
curl -sS -X POST "${origin}/admin-api/characters/esim/disconnect?ch=${selectedCh}" -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" -d '{"mode":"pool"}'
curl -sS -X DELETE "${origin}/admin-api/characters/esim?ch=${selectedCh}" -H "Authorization: Bearer $ADMIN_TOKEN"
curl -sS -X POST "${origin}/admin-api/characters/gmail" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \\
  -d '{"channelNumber":${selectedCh},"email":"resident@gmail.com","appPassword":"abcd efgh ijkl mnop","totpSecret":"JBSWY3DPEHPK3PXP","proxyEndpoint":"socks5://198.51.100.10:1080"}'
curl -sS -X POST "${origin}/admin-api/characters/gmail/disconnect?ch=${selectedCh}" -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" -d '{"mode":"pool"}'
curl -sS -X DELETE "${origin}/admin-api/characters/gmail?ch=${selectedCh}" -H "Authorization: Bearer $ADMIN_TOKEN"
curl -sS -X POST "${origin}/admin-api/characters/gmail/verify?ch=${selectedCh}" -H "Authorization: Bearer $ADMIN_TOKEN"
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/characters/totp?ch=${selectedCh}"

# 3. Dedicated 1:1 Android phone, power state, sticky-IP/geo-fence lock & Redroid kill-switch bundle
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/devices?ch=${selectedCh}"
curl -sS -X POST "${origin}/admin-api/devices/configure" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \\
  -d '{"channelNumber":${selectedCh},"runtimeKind":"redroid_arm64","egressMode":"socks5_tun2socks","proxyEndpoint":"socks5://198.51.100.10:1080"}'
curl -sS -X POST "${origin}/admin-api/devices/heartbeat" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \\
  -d '{"channelNumber":${selectedCh},"deviceId":"and-ch${chPad}","observedIp":"174.196.88.14","lat":35.2271,"lng":-80.8431,"ipRegionState":"NC","timezone":"America/New_York"}'
curl -sS -X POST "${origin}/admin-api/devices/power" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \\
  -d '{"channelNumber":${selectedCh},"powerState":"booted"}'
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/devices/bundle?ch=${selectedCh}" -o and-ch${chPad}-bundle.json
curl -sS -X POST "${origin}/admin-api/devices/attach-all" -H "Authorization: Bearer $ADMIN_TOKEN"

# 4. Calendar (.ics) feeds & EXIF-geotagged camera-roll stills
curl -sS "${origin}/calendar/ch${chPad}.ics" -o ch${chPad}.ics
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/calendar/ics?ch=${selectedCh}&days=7" -o ch${chPad}-admin.ics
curl -sS -X POST "${origin}/admin-api/calendar/attach-all" -H "Authorization: Bearer $ADMIN_TOKEN"
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/photos/manifest?ch=${selectedCh}&count=5"
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/photos/jpeg?ch=${selectedCh}&index=0" -o shot0.jpg

# 5. Real Gmail SMTPS/IMAPS, Gammu SMS outbox, inbound webhooks & US-007 reply allowlist
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/comms/history?ch=${selectedCh}&limit=20"
curl -sS -X POST "${origin}/admin-api/comms/email/send" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \\
  -d '{"channelNumber":${selectedCh},"toEmail":"peer@domain.com","subject":"Hello","body":"Hi from AI Town"}'
curl -sS -X POST "${origin}/admin-api/comms/email/poll?ch=${selectedCh}" -H "Authorization: Bearer $ADMIN_TOKEN"
curl -sS -X POST "${origin}/admin-api/comms/sms/send" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \\
  -d '{"channelNumber":${selectedCh},"toPhone":"+17043429911","body":"On my way"}'
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/comms/sms-outbox?limit=20"
curl -sS -X POST "${origin}/admin-api/comms/sms-claim" -H "Authorization: Bearer $ADMIN_TOKEN"
curl -sS -X POST "${origin}/admin-api/comms/sms-ack" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" -d '{"commId":"<commId>","status":"sent","externalId":"gammu-1"}'
curl -sS -X POST "${origin}/admin-api/comms/sms-recover" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" -d '{"staleAfterMs":300000,"maxAttempts":3}'
curl -sS -X POST "${origin}/admin-api/comms/inbound" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \\
  -d '{"channel":"sms","channelNumber":${selectedCh},"fromAddress":"+17045550199","body":"Running 5 min late"}'
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/comms/pending-replies?ch=${selectedCh}"
curl -sS -X POST "${origin}/admin-api/comms/approve-reply" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" -d '{"commId":"<commId>"}'
curl -sS -X POST "${origin}/admin-api/comms/reject-reply" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" -d '{"commId":"<commId>","reason":"declined"}'
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/comms/reply-allowlist?ch=${selectedCh}"
curl -sS -X POST "${origin}/admin-api/comms/reply-allowlist" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \\
  -d '{"channelNumber":${selectedCh},"allowlist":["+17045550199","trusted@domain.com"]}'

# 6. Google Location History (Timeline.json / GPX 1.1), live ADB GPS fixes & Takeout import
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/location-history?ch=${selectedCh}&days=7"
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/location-history/export?ch=${selectedCh}&format=timeline" -o Timeline.json
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/location-history/export?ch=${selectedCh}&format=gpx" -o track.gpx
curl -sS -X POST "${origin}/admin-api/location-history/fix" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \\
  -d '{"channelNumber":${selectedCh},"deviceId":"and-ch${chPad}","lat":35.2271,"lng":-80.8431,"accuracyM":6,"source":"phone_farm_gps"}'
curl -sS -X POST "${origin}/admin-api/location-history/import" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \\
  -d '{"channelNumber":${selectedCh},"source":"google_takeout","fixes":[{"lat":35.2271,"lng":-80.8431,"timestampMs":1764262800000}]}'
curl -sS -X POST "${origin}/admin-api/location-history/attach-all" -H "Authorization: Bearer $ADMIN_TOKEN"

# 7. Home-locked Gmail signup (<=75m of character home) & immutable lifetime origin seal
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/gmail-signup/plan?ch=${selectedCh}"
curl -sS -X POST "${origin}/admin-api/gmail-signup/prepare" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \\
  -d @~/.aitown-ch${chPad}-proxy.json
python3 scripts/android_emulator_manager.py prepare-gmail-signup --channel ${selectedCh} --apply
curl -sS -X POST "${origin}/admin-api/gmail-signup/complete" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \\
  -d @~/.aitown-ch${chPad}-gmail.json
python3 scripts/android_emulator_manager.py seal-gmail-signup --channel ${selectedCh} --credentials-file ~/.aitown-ch${chPad}-gmail.json`;

  return (
    <div className="adm-modal-scrim" onClick={onClose}>
      <div className="adm-modal" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <div className="geo-kicker">Phone-Farm &amp; CLI Automation</div>
            <h3 className="geo-h2 serif" style={{ margin: '4px 0 0' }}>
              Authenticated REST Endpoints
            </h3>
          </div>
          <button type="button" className="geo-btn" onClick={onClose}>
            Close
          </button>
        </div>
        <pre
          className="mono"
          style={{
            background: '#0b0d0f',
            border: '1px solid var(--line)',
            borderRadius: 10,
            padding: 14,
            fontSize: 11.5,
            overflowX: 'auto',
            lineHeight: 1.55,
            marginTop: 12,
          }}
        >
          {snippet}
        </pre>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginTop: 14,
          }}
        >
          <button type="button" className="adm-btn-danger" onClick={onExportWithSecrets}>
            Download Full Backup JSON (Includes Secrets)
          </button>
          <button type="button" className="geo-btn active" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

function formatErr(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/^\[CONVEX [^\]]+\]\s*/i, '')
    .replace(/^Uncaught Error:\s*/i, '')
    .split('\n')[0]
    .slice(0, 260);
}
