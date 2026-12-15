import { useAction, useMutation, useQuery } from 'convex/react';
import { makeFunctionReference } from 'convex/server';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Doc } from '../../convex/_generated/dataModel';
import { dayOf, dayScheduleFor, effectiveVitals, formatTownTime, minuteOfDay, statusAt } from '../../convex/geo/geometry';
import { buildCharacterDayLocationHistory, computeLiveGpsFix } from '../../convex/geo/locationHistoryLogic';
import { AmbientSoundEngine, isStormWeather, resolveAmbientKind } from './ambient';
import { environmentSnapshot, solarCaptionFor } from './environment';
import FaceImage from './FaceImage';
import SimsStage from './SimsStage';

const AdminPanel = lazy(() => import('./AdminPanel'));
const MapCanvas = lazy(() => import('./MapCanvas'));
import { useSponsorship } from './useSponsorship';
import StreamChat from './StreamChat';
import TeaserCard from './TeaserCard';
import Timeline from './Timeline';
import { resolveCharacterStory } from './characterStories';
import type { BubbleLine } from './stage3d/chatter';
import { saveViewerHandle, storedViewerHandle, viewerSessionId } from './episodeFallback';
import ProfileCard from './ProfileCard';
import { resolveSocialUrl } from './social';
import { updateChannelSocialMeta } from './socialMeta';
import {
  getRealWorldManifestSync,
  loadRealWorldManifest,
  resolveRealLocation,
  subscribeRealWorldManifest,
  type RealWorldManifest,
} from './stage3d/realworld';
import {
  formatCh,
  type ChannelEntry,
  type HubSummary,
  type WatchChannelPayload,
} from './types';

type LiveWatchPayload = Omit<WatchChannelPayload, 'chats'> & {
  chats: Doc<'geoChats'>[];
  episode?: { seasonLabel: string; day: number; title: string; subtitle?: string } | null;
  viewers?: { count: number; peakViewers: number };
};

type ResidentArcItem = {
  key: string;
  kind: string;
  emoji: string;
  color: string;
  title: string;
  stageName: string;
  beat: string;
  beatReady: boolean;
  progress: number;
  status: string;
  otherName: string | null;
  hubName: string;
  updatedAt: number;
};

const watchChannelQuery = makeFunctionReference<
  'query',
  { channelNumber: number },
  LiveWatchPayload | null
>('geo/queries:watchChannel');

const arcsForResidentQuery = makeFunctionReference<
  'query',
  { hubSlug: string; idx: number },
  ResidentArcItem[]
>('geo/arc:arcsForResident');

const tuneInMutation = makeFunctionReference<
  'mutation',
  { channelNumber: number; sessionId?: string },
  unknown
>('geo/life:tuneIn');

const askAgentAction = makeFunctionReference<
  'action',
  { hubSlug: string; idx: number; question: string },
  { reply: string }
>('geo/chat:askAgent');

const producerNudgeAction = makeFunctionReference<
  'action',
  { token: string; hubSlug: string; idx: number; prompt: string },
  unknown
>('geo/life:producerNudge');

const channelViewersQuery = makeFunctionReference<
  'query',
  { channelNumber: number },
  { viewers: number; peakViewers: number }
>('geo/viewers:channelViewers');

const viewerChatQuery = makeFunctionReference<
  'query',
  { channelNumber: number },
  Doc<'geoViewerChat'>[]
>('geo/showbiz:viewerChat');

const postViewerChatMutation = makeFunctionReference<
  'mutation',
  {
    channelNumber: number;
    sessionId: string;
    handle?: string;
    text?: string;
    reaction?: string;
    partyCode?: string;
  },
  { ok: boolean; handle?: string; error?: string }
>('geo/showbiz:postViewerChat');

type Props = {
  channelNumber: number;
  channels: ChannelEntry[];
  hubs: HubSummary[];
  minute: number;
  /** QA preview clock chip (e.g. "PREVIEW 09:20"); null in normal real-time playback. */
  previewLabel?: string | null;
  pinnedChannels: number[];
  activeKeys: Set<string>;
  onTuneChannel: (ch: number) => void;
  onTogglePin: (ch: number) => void;
  onOpenTownMap: (slug: string, idx: number) => void;
  onNowPlaying?: (info: {
    channelNumber: number;
    name: string;
    showTitle?: string;
    role: string;
    hubSlug: string;
    hubName: string;
    weather: { tempF: number; condition: string; isRaining: boolean; isDaylight: boolean } | null;
  }) => void;
};

type Tab = 'live' | 'social' | 'dossier' | 'interact';

export default function TvChannelView({
  channelNumber,
  channels,
  hubs,
  minute,
  previewLabel = null,
  pinnedChannels,
  activeKeys,
  onTuneChannel,
  onTogglePin,
  onOpenTownMap,
  onNowPlaying,
}: Props) {
  const livePayload = useQuery(watchChannelQuery, { channelNumber });
  const cacheKey = `aitown_ch_v1_${channelNumber}`;
  const cachedPayload = useMemo(() => {
    if (typeof localStorage === 'undefined') return undefined;
    try {
      const raw = localStorage.getItem(cacheKey);
      return raw ? (JSON.parse(raw) as typeof livePayload) : undefined;
    } catch {
      return undefined;
    }
  }, [cacheKey]);
  useEffect(() => {
    if (!livePayload || typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(cacheKey, JSON.stringify(livePayload));
    } catch {
      /* quota exceeded — evict old channel caches and retry once */
      try {
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const k = localStorage.key(i);
          if (k && k.startsWith('aitown_ch_v1_') && k !== cacheKey) localStorage.removeItem(k);
        }
        localStorage.setItem(cacheKey, JSON.stringify(livePayload));
      } catch {
        /* ignore */
      }
    }
  }, [cacheKey, livePayload]);
  const payload = livePayload ?? cachedPayload;
  useEffect(() => {
    if (!payload || !onNowPlaying) return;
    onNowPlaying({
      channelNumber: payload.resident.channelNumber,
      name: payload.resident.name,
      showTitle: payload.resident.showTitle,
      role: payload.resident.role,
      hubSlug: payload.hub.slug,
      hubName: payload.hub.name,
      weather: payload.weather
        ? {
            tempF: payload.weather.tempF,
            condition: payload.weather.condition,
            isRaining: payload.weather.isRaining,
            isDaylight: payload.weather.isDaylight,
          }
        : null,
    });
  }, [payload, onNowPlaying]);
  const tuneIn = useMutation(tuneInMutation);
  const askAgent = useAction(askAgentAction);
  const nudgeResident = useAction(producerNudgeAction);
  // C2 viewer chip + D1 viewer chat.
  const viewerCounts = useQuery(channelViewersQuery, { channelNumber });
  const viewerChatRows = useQuery(viewerChatQuery, { channelNumber });
  const postViewerChat = useMutation(postViewerChatMutation);

  const [tab, setTab] = useState<Tab>('live');
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [camMode, setCamMode] = useState<'sims' | 'map'>('sims');
  const [showPipMap, setShowPipMap] = useState(true);
  const [autoDirector, setAutoDirector] = useState(false);
  const [audioOn, setAudioOn] = useState(false);
  const [liveLine, setLiveLine] = useState<BubbleLine | null>(null);
  const [skipBumper, setSkipBumper] = useState<boolean>(() => {
    try {
      return localStorage.getItem('aitown_skip_bumper') === '1';
    } catch {
      return false;
    }
  });
  const [bumperKey, setBumperKey] = useState<number>(0);
  // 0 = nothing rendered yet (first tune shows no bumper); otherwise the last channel shown.
  const prevBumperChRef = useRef<number>(0);
  const [showAdmin, setShowAdmin] = useState(false);
  const [chDraft, setChDraft] = useState(String(channelNumber));
  const [profileCardOpen, setProfileCardOpen] = useState(false);

  /* Livestream-UX layer (Twitch/Kick vernacular): theater mode, follows,
   * reduce-motion switch, channel-change settle juice, event toast, uptime. */
  const [theater, setTheater] = useState<boolean>(() => {
    try {
      return localStorage.getItem('aitown_theater') === '1';
    } catch {
      return false;
    }
  });
  const [follows, setFollows] = useState<number[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('aitown_follows') ?? '[]') as number[];
    } catch {
      return [];
    }
  });
  const [reduceMotion, setReduceMotion] = useState<boolean>(() => {
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return true;
    try {
      return localStorage.getItem('aitown_reduce_motion') === '1';
    } catch {
      return false;
    }
  });
  const [swapping, setSwapping] = useState(false);
  const [uptimeStart, setUptimeStart] = useState<number>(() => Date.now());
  const [uptimeNow, setUptimeNow] = useState<number>(() => Date.now());
  const [floatReactions, setFloatReactions] = useState<{ uid: string; emoji: string; left: number }[]>([]);
  const [chipPulse, setChipPulse] = useState(false);
  const prevViewersRef = useRef<number | null>(null);
  // Auto-hiding player controls (Twitch/YouTube style): visible on mouse move
  // over the video, fade after ~2.6s idle, stay while the Overlays menu is open.
  const [ctrlVis, setCtrlVis] = useState(true);
  const lastMoveRef = useRef(Date.now());
  const [ovMenuOpen, setOvMenuOpen] = useState(false);
  const [overlays, setOverlays] = useState<{ action: boolean; mind: boolean; captions: boolean; radar: boolean; chyron: boolean; nowplaying: boolean }>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('aitown_overlays') ?? 'null');
      // Clean stage by default: identity topline + lower-third stay on.
      return { action: false, mind: false, captions: false, radar: false, chyron: true, nowplaying: true, ...(saved ?? {}) };
    } catch {
      return { action: false, mind: false, captions: false, radar: false, chyron: true, nowplaying: true };
    }
  });

  function setOverlay(key: keyof typeof overlays, value: boolean) {
    setOverlays((prev) => {
      const next = { ...prev, [key]: value };
      try {
        localStorage.setItem('aitown_overlays', JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  }
  const seenReactionIdRef = useRef<Set<string>>(new Set());
  const prevRenderedChRef = useRef<number>(0);
  const chDraftRef = useRef('');
  const toggleAudioRef = useRef<() => void>(() => {});
  const chDraftTimerRef = useRef<number>(0);

  // Drive html[data-reduce-motion] so every animation layer (juice, bumper,
  // ken-burns, dissolves) honors one switch — game-feel accessibility rule.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (reduceMotion) document.documentElement.dataset.reduceMotion = '1';
    else delete document.documentElement.dataset.reduceMotion;
  }, [reduceMotion]);

  // Persist theater mode across reloads.
  useEffect(() => {
    try {
      localStorage.setItem('aitown_theater', theater ? '1' : '0');
    } catch {
      /* ignore */
    }
  }, [theater]);


  const [question, setQuestion] = useState('');
  const [askLog, setAskLog] = useState<{ q: string; a: string }[]>([]);
  const [askBusy, setAskBusy] = useState(false);
  const [askErr, setAskErr] = useState<string | null>(null);

  const [nudge, setNudge] = useState('');
  const [nudgeBusy, setNudgeBusy] = useState(false);
  const [nudgeMsg, setNudgeMsg] = useState<string | null>(null);

  const lastSpokenRef = useRef<string>('');
  const ambientRef = useRef<AmbientSoundEngine | null>(null);
  const handleLiveLine = useCallback((line: BubbleLine | null) => setLiveLine(line), []);

  // C2 — one stable sessionId per tab: two tabs on the same channel = 2 viewers.
  const sessionId = useMemo(() => viewerSessionId(), []);

  // D1 — viewer comment state (server assigns the alias once, then we persist it).
  const [viewerDraft, setViewerDraft] = useState('');
  const [viewerHandle, setViewerHandle] = useState<string | undefined>(() => storedViewerHandle());
  const [viewerBusy, setViewerBusy] = useState(false);
  const [viewerErr, setViewerErr] = useState<string | null>(null);
  const [lastPostAt, setLastPostAt] = useState(0);
  const [nowTick, setNowTick] = useState(Date.now());

  useEffect(() => {
    if (lastPostAt <= 0) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [lastPostAt > 0]); // eslint-disable-line react-hooks/exhaustive-deps

  const viewerCooldownMs = Math.max(0, 10_000 - (nowTick - lastPostAt));
  const viewerRateLimited = lastPostAt > 0 && viewerCooldownMs > 0;

  useEffect(() => {
    setChDraft(String(channelNumber));
    setAskLog([]);
    setAskErr(null);
    setShowAdmin(false);
    if (typeof sessionStorage !== 'undefined') {
      try {
        sessionStorage.setItem('aitown_active_channel', String(channelNumber));
      } catch {
        /* ignore */
      }
    }
  }, [channelNumber]);

  const [realManifest, setRealManifest] = useState<RealWorldManifest | null>(() =>
    getRealWorldManifestSync(),
  );
  useEffect(() => {
    void loadRealWorldManifest().then((m) => {
      if (m) setRealManifest(m);
    });
    return subscribeRealWorldManifest(() => {
      setRealManifest(getRealWorldManifestSync());
    });
  }, []);

  // 1.2s broadcast bumper when the *rendered* channel actually changes (skippable, Story A5).
  // Keyed on the resolved payload channel — not the requested prop — so the card lands with
  // the new scene instead of burning its 1.25s while the next channel is still tuning in.
  const renderedCh = payload?.resident?.channelNumber ?? null;
  useEffect(() => {
    if (renderedCh == null) return;
    if (prevBumperChRef.current === renderedCh) return;
    const isFirstTune = prevBumperChRef.current === 0;
    prevBumperChRef.current = renderedCh;
    if (isFirstTune || skipBumper) {
      setBumperKey(0);
      return;
    }
    setBumperKey((k) => k + 1);
    const tid = window.setTimeout(() => setBumperKey(0), 1250);
    return () => window.clearTimeout(tid);
  }, [renderedCh, skipBumper]);

  // Channel-change settle juice — keyed on the RENDERED channel (not the prop)
  // so the card lands with the new scene (same lesson as the A5 bumper fix).
  useEffect(() => {
    if (renderedCh == null) return;
    if (prevRenderedChRef.current === renderedCh) return;
    prevRenderedChRef.current = renderedCh;
    setSwapping(true);
    setUptimeStart(Date.now());
    const tid = window.setTimeout(() => setSwapping(false), 480);
    return () => window.clearTimeout(tid);
  }, [renderedCh]);

  // Twitch-style uptime chip — ticks in real seconds while the cam is on.
  useEffect(() => {
    const id = window.setInterval(() => setUptimeNow(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, []);
  const uptimeLabel = useMemo(() => {
    const s = Math.max(0, Math.floor((uptimeNow - uptimeStart) / 1000));
    return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }, [uptimeNow, uptimeStart]);

  // Viewer-count chip pulses only when the count actually changes (event-driven).
  useEffect(() => {
    const n = viewerCounts?.viewers;
    if (n == null) return;
    if (prevViewersRef.current !== null && prevViewersRef.current !== n) {
      setChipPulse(true);
      const tid = window.setTimeout(() => setChipPulse(false), 380);
      prevViewersRef.current = n;
      return () => window.clearTimeout(tid);
    }
    prevViewersRef.current = n;
  }, [viewerCounts?.viewers]);

  // Floating emoji reactions over the video: each NEW reaction row on this
  // channel spawns one capped drifting emote (game-feel small tier).
  useEffect(() => {
    for (const row of viewerChatRows ?? []) {
      if (!row.reaction || seenReactionIdRef.current.has(row._id)) continue;
      seenReactionIdRef.current.add(row._id);
      const uid = `${row._id}`;
      const left = 12 + ((Math.abs(row.createdAt) % 76));
      setFloatReactions((prev) => [...prev.slice(-7), { uid, emoji: row.reaction as string, left }]);
      window.setTimeout(() => {
        setFloatReactions((prev) => prev.filter((f) => f.uid !== uid));
      }, 3_400);
    }
  }, [viewerChatRows]);

  // Couch/keyboard navigation (game-ui-ux: every screen operable without a
  // mouse). Guarded so typing in chat/inputs never tunes the channel.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const key = e.key;
      if (
        typeof document !== 'undefined' &&
        document.documentElement.dataset.roamActive === '1' &&
        (key.startsWith('Arrow') || key === 'Escape')
      ) {
        return;
      }
      if (key === 'ArrowLeft') {
        e.preventDefault();
        onTuneChannel(channelNumber <= 1 ? 1620 : channelNumber - 1);
      } else if (key === 'ArrowRight') {
        e.preventDefault();
        onTuneChannel(channelNumber >= 1620 ? 1 : channelNumber + 1);
      } else if (key === 'PageUp' || key === 'ArrowUp') {
        e.preventDefault();
        onTuneChannel(((channelNumber - 11 + 1619) % 1620) + 1);
      } else if (key === 'PageDown' || key === 'ArrowDown') {
        e.preventDefault();
        onTuneChannel(((channelNumber + 9) % 1620) + 1);
      } else if (key.toLowerCase() === 'm') {
        toggleAudioRef.current();
      } else if (key.toLowerCase() === 't') {
        setTheater((v) => !v);
      } else if (key === 'Escape') {
        if (ovMenuOpen) setOvMenuOpen(false);
        else if (showAdmin) setShowAdmin(false);
        else setTheater(false);
      } else if (/^[0-9]$/.test(key)) {
        chDraftRef.current = (chDraftRef.current + key).slice(-4);
        if (chDraftTimerRef.current) window.clearTimeout(chDraftTimerRef.current);
        chDraftTimerRef.current = window.setTimeout(() => {
          const n = Number(chDraftRef.current);
          if (n >= 1 && n <= 1620) onTuneChannel(n);
          chDraftRef.current = '';
        }, 900);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [channelNumber, onTuneChannel, showAdmin, ovMenuOpen]);

  // Auto-hide the on-video player controls when the mouse idles.
  useEffect(() => {
    const id = window.setInterval(() => {
      if (ovMenuOpen) {
        lastMoveRef.current = Date.now();
        return;
      }
      if (Date.now() - lastMoveRef.current > 2600) setCtrlVis(false);
    }, 700);
    return () => window.clearInterval(id);
  }, [ovMenuOpen]);

  function pokeControls() {
    lastMoveRef.current = Date.now();
    setCtrlVis(true);
  }

  // Observer effect heartbeat: tells backend this channel is actively watched.
  useEffect(() => {
    let alive = true;
    const ping = () => {
      if (!alive) return;
      tuneIn({ channelNumber, sessionId }).catch(() => {});
    };
    ping();
    const id = window.setInterval(ping, 40_000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [channelNumber, tuneIn]);

  // Auto-Director mode: flips every 22s to an active resident across the Carolinas.
  useEffect(() => {
    if (!autoDirector || !channels.length) return;
    const id = window.setInterval(() => {
      const m = minuteOfDay(minute);
      const d = dayOf(minute);
      const hotPool = channels.filter(
        (c) => activeKeys.has(`${c.hubSlug}:${c.idx}`) || statusAt(c as never, m, d).state !== 'home',
      );
      const pool = hotPool.length ? hotPool : channels;
      const pick = pool[Math.floor(Math.random() * pool.length)];
      if (pick) onTuneChannel(pick.channelNumber);
    }, 22_000);
    return () => window.clearInterval(id);
  }, [autoDirector, channels, activeKeys, minute, onTuneChannel]);

  const resident = payload?.resident ?? null;

  const isFollowing = follows.includes(resident?.channelNumber ?? channelNumber);
  function toggleFollow() {
    const ch = resident?.channelNumber ?? channelNumber;
    setFollows((prev) => {
      const next = prev.includes(ch) ? prev.filter((c) => c !== ch) : [...prev, ch].slice(-50);
      try {
        localStorage.setItem('aitown_follows', JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  }
  const hub = payload?.hub ?? null;
  // Paid overlay slots: one lower third per town, and the TV bumper painted
  // only while the channel-change bumper card is actually on screen.
  const hubSlugForAds = (hub as { slug?: string } | null)?.slug ?? '';
  const lowerThird = useSponsorship('lower_third', hubSlugForAds, { enabled: Boolean(hub) });
  const bumper = useSponsorship('tv_bumper', hubSlugForAds, {
    enabled: Boolean(hub) && bumperKey > 0,
  });
  const weather = payload?.weather ?? null;
  const stateDoc = payload?.state ?? null;
  const arcs = useQuery(
    arcsForResidentQuery,
    hub && resident ? { hubSlug: hub.slug, idx: resident.idx } : 'skip',
  );
  const activeArc = useMemo(
    () => arcs?.find((a) => a.status === 'active') ?? arcs?.[0] ?? null,
    [arcs],
  );

  const nowMin = minuteOfDay(minute);
  const day = dayOf(minute);
  const status = useMemo(
    () => (resident ? statusAt(resident as never, nowMin, day) : null),
    [resident, nowMin, day],
  );
  const vitals = useMemo(() => {
    if (!resident || !status) return null;
    return effectiveVitals(resident, status, nowMin, weather, stateDoc);
  }, [resident, status, nowMin, weather, stateDoc]);

  const storyBucket = Math.floor(nowMin / 5);
  const story = useMemo(() => {
    if (!resident || !hub || !status) return null;
    return resolveCharacterStory({
      resident: {
        ...resident,
        hubSlug: hub.slug,
        hubName: hub.name,
        city: hub.city,
        state: hub.state,
      },
      neighbors: payload?.neighbors ?? [],
      hubPlaces: hub.places,
      day,
      nowMin,
      status,
      weather,
      liveArc: activeArc,
      liveEpisode:
        (payload as { episode?: { day: number; title: string; subtitle?: string } | null } | undefined)?.episode ??
        null,
    });
  }, [resident, payload?.neighbors, hub, day, storyBucket, status, weather, activeArc, payload]);

  const townMonth = useMemo(
    () => new Date(Date.UTC(2026, 10, 2) + day * 86_400_000).getUTCMonth() + 1,
    [day],
  );

  const envSnap = useMemo(() => {
    const kind = resolveAmbientKind(status, hub?.places);
    const placeId = status?.state === 'at' ? status.placeId : undefined;
    const moodLow = vitals?.mood.toLowerCase() ?? '';
    const sleeping = moodLow === 'asleep';
    const bedtimePrep = kind === 'home' && !sleeping && /bed|wind|sleepy|tired/.test(moodLow);
    return environmentSnapshot({
      hubSlug: hub?.slug ?? 'charlotte',
      kind,
      placeId,
      residentIdx: resident?.idx ?? 0,
      minOfDay: Math.floor(nowMin),
      month: townMonth,
      tempF: weather?.tempF,
      isRaining: Boolean(weather?.isRaining),
      windMph: weather?.windMph,
      sleeping,
      bedtimePrep,
    });
  }, [
    status,
    hub?.places,
    hub?.slug,
    resident?.idx,
    nowMin,
    townMonth,
    weather?.tempF,
    weather?.isRaining,
    weather?.windMph,
    vitals?.mood,
  ]);

  const ambientParams = useMemo(() => {
    const isRaining = Boolean(weather?.isRaining);
    const isDaylight = weather ? weather.isDaylight && envSnap.daylight > 0.25 : envSnap.isDaylight;
    return {
      kind: envSnap.kind,
      isRaining,
      isDaylight,
      daylightLevel: envSnap.daylight,
      windMph: weather?.windMph ?? 5,
      isAsleep: vitals?.mood.toLowerCase() === 'asleep',
      isClosed: !envSnap.venue.isOpen,
      fogLevel: envSnap.fogLevel,
      stormActive: isStormWeather(weather?.weatherCode, weather?.condition),
      dawnBirds: envSnap.dawnBirds,
    };
  }, [envSnap, weather, vitals?.mood]);

  // Update procedural WebAudio ambience when channel, venue, weather, or daylight shifts.
  useEffect(() => {
    if (!audioOn) {
      ambientRef.current?.stop();
      return;
    }
    ambientRef.current?.update(ambientParams);
  }, [audioOn, ambientParams]);

  /** Shared audio toggle (hover-controls button + 'm' keyboard shortcut). */
  function toggleAudio() {
    setAudioOn((prev) => {
      if (!prev) {
        if (!ambientRef.current) ambientRef.current = new AmbientSoundEngine();
        ambientRef.current.start(ambientParams);
      } else {
        ambientRef.current?.stop();
        if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
          window.speechSynthesis.cancel();
        }
        void import('./voice/tts').then(({ cancelTownVoice }) => cancelTownVoice());
      }
      if (!prev) {
        void import('./voice/tts').then(({ primeTownVoice }) => primeTownVoice());
      }
      return !prev;
    });
  }
  toggleAudioRef.current = toggleAudio;

  // Stage voice: SimsStage reports each line as it starts (a live transcript
  // or an ambient exchange). The api.mikee.ai voice proxy is tried first;
  // browser speech covers a missing key or an offline voice service. Imported
  // on demand so the first paint stays light.
  useEffect(() => {
    if (!audioOn) return;
    if (!liveLine) {
      void import('./voice/tts').then(({ cancelTownVoice }) => cancelTownVoice());
      return;
    }
    if (lastSpokenRef.current === liveLine.signature) return;
    lastSpokenRef.current = liveLine.signature;
    let cancelled = false;
    void import('./voice/tts').then(({ speakTownLine }) => {
      if (!cancelled) void speakTownLine({ text: liveLine.text, channelNumber: liveLine.channelNumber });
    });
    return () => {
      cancelled = true;
    };
  }, [audioOn, liveLine]);

  // Map mode has no 3D stage: keep the selected channel audible with its last
  // transcript line, then fall back to the resident's current thought.
  useEffect(() => {
    if (!audioOn || camMode === 'sims' || !resident) return;
    const latestChat = payload?.chats?.[0];
    const latestLine = latestChat?.transcript?.[latestChat.transcript.length - 1];
    const fresh = Boolean(latestChat && Date.now() - (latestChat.createdAt ?? 0) < 120_000);
    const text = fresh && latestLine ? latestLine.text : vitals?.thought;
    if (!text) return;
    const channelNumber = resident.channelNumber;
    const sig = `map:${channelNumber}:${text}`;
    if (lastSpokenRef.current === sig) return;
    lastSpokenRef.current = sig;
    // No cleanup cancellation here: this effect re-runs on every query update,
    // and an in-flight dynamic import must still reach the speaker.
    void import('./voice/tts').then(({ speakTownLine }) => {
      void speakTownLine({ text, channelNumber });
    });
  }, [audioOn, camMode, payload?.chats, resident, vitals?.thought]);

  // A channel change must not speak the previous resident's last line. Keep
  // the current line across an audio toggle so unmuting speaks right away.
  useEffect(() => {
    setLiveLine(null);
    void import('./voice/tts').then(({ cancelTownVoice }) => cancelTownVoice());
  }, [resident?.channelNumber]);

  useEffect(() => {
    return () => {
      ambientRef.current?.dispose();
      ambientRef.current = null;
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
      void import('./voice/tts').then(({ cancelTownVoice }) => cancelTownVoice());
    };
  }, []);

  const nearbyNow = useMemo(() => {
    if (!payload?.neighbors || !resident || !status) return [];
    const targetName =
      status.state === 'at' ? status.placeName : status.state === 'home' ? resident.homeName.split('·')[1]?.trim() : null;
    return payload.neighbors
      .filter((n) => n.idx !== resident.idx)
      .filter((n) => {
        const ns = statusAt(n as never, nowMin, day);
        if (status.state === 'at' && ns.state === 'at') return ns.placeName === status.placeName;
        if (status.state === 'home' && ns.state === 'home') {
          return (n.homeName.split('·')[1]?.trim() ?? '') === (targetName ?? '');
        }
        return ns.state === 'walking';
      })
      .slice(0, 8);
  }, [payload?.neighbors, resident, status, nowMin, day]);

  function surfRandom() {
    if (!channels.length) {
      let next = Math.floor(Math.random() * 1620) + 1;
      if (next === channelNumber) next = (next % 1620) + 1;
      onTuneChannel(next);
      return;
    }
    const hot = channels.filter(
      (c) => activeKeys.has(`${c.hubSlug}:${c.idx}`) || statusAt(c as never, nowMin, day).state !== 'home',
    );
    const pool = hot.length > 4 ? hot : channels;
    const pick = pool[Math.floor(Math.random() * pool.length)];
    if (pick) onTuneChannel(pick.channelNumber);
  }

  async function submitAsk(e: React.FormEvent) {
    e.preventDefault();
    if (!resident || !hub || !question.trim() || askBusy) return;
    const q = question.trim();
    setAskBusy(true);
    setAskErr(null);
    try {
      const res = await askAgent({ hubSlug: hub.slug, idx: resident.idx, question: q });
      setAskLog((prev) => [{ q, a: res.reply }, ...prev]);
      setQuestion('');
    } catch (err) {
      setAskErr(String(err instanceof Error ? err.message : err).slice(0, 200));
    } finally {
      setAskBusy(false);
    }
  }

  async function submitNudge(e: React.FormEvent) {
    e.preventDefault();
    if (!resident || !hub || !nudge.trim() || nudgeBusy) return;
    const token = localStorage.getItem('aitown_admin_token') ?? '';
    if (!token) {
      setNudgeMsg('Unlock Admin inside the Dossier tab first to send Producer Cues.');
      return;
    }
    setNudgeBusy(true);
    setNudgeMsg(null);
    try {
      await nudgeResident({ token, hubSlug: hub.slug, idx: resident.idx, prompt: nudge.trim() });
      setNudgeMsg('Producer cue sent — updating live thought & reaction now.');
      setNudge('');
    } catch (err) {
      setNudgeMsg(String(err instanceof Error ? err.message : err).slice(0, 200));
    } finally {
      setNudgeBusy(false);
    }
  }

  async function submitViewerChat(e: React.FormEvent) {
    e.preventDefault();
    if (!viewerDraft.trim() || viewerBusy || viewerRateLimited) return;
    setViewerBusy(true);
    setViewerErr(null);
    try {
      const res = await postViewerChat({
        channelNumber,
        sessionId,
        handle: viewerHandle,
        text: viewerDraft.trim().slice(0, 240),
      });
      if (res?.ok && res.handle) {
        setViewerHandle(res.handle);
        saveViewerHandle(res.handle);
      }
      if (res?.ok) {
        setLastPostAt(Date.now());
        setNowTick(Date.now());
        setViewerDraft('');
      } else {
        setViewerErr(
          res?.error === 'slow down'
            ? 'Easy — one comment every 10 seconds.'
            : (res?.error ?? 'Blocked by the spam filter.'),
        );
      }
    } catch (err) {
      setViewerErr(String(err instanceof Error ? err.message : err).slice(0, 140));
    } finally {
      setViewerBusy(false);
    }
  }

  async function reactToLatest(emoji: string) {
    if (viewerBusy || viewerRateLimited) return;
    setViewerBusy(true);
    setViewerErr(null);
    try {
      const res = await postViewerChat({
        channelNumber,
        sessionId,
        handle: viewerHandle,
        reaction: emoji,
      });
      if (res?.ok && res.handle) {
        setViewerHandle(res.handle);
        saveViewerHandle(res.handle);
      }
      if (res?.ok) {
        setLastPostAt(Date.now());
        setNowTick(Date.now());
      } else {
        setViewerErr(
          res?.error === 'slow down'
            ? 'Easy — one reaction every 10 seconds.'
            : (res?.error ?? 'Blocked by the spam filter.'),
        );
      }
    } catch (err) {
      setViewerErr(String(err instanceof Error ? err.message : err).slice(0, 140));
    } finally {
      setViewerBusy(false);
    }
  }

  const nextStop = useMemo(
    () => (resident ? dayScheduleFor(resident, day).find((s) => s.arrive > nowMin && s.kind !== 'home') : undefined),
    [resident, day, nowMin],
  );

  const liveActivity = !status
    ? ''
    : status.state === 'at'
      ? (status.activity ?? `at ${status.placeName}`)
      : status.state === 'walking'
        ? `walking to ${status.toName}`
        : 'at home';
  const liveLocation = !status || !hub
    ? ''
    : status.state === 'at'
      ? status.placeName
      : status.state === 'walking'
        ? `${status.fromName} → ${status.toName}`
        : `Home · ${hub.name}`;

  useEffect(() => {
    if (!resident || !hub || !status) return;
    updateChannelSocialMeta({
      channelNumber: resident.channelNumber ?? channelNumber,
      name: resident.name,
      age: resident.age,
      role: resident.role,
      archetype: resident.archetype ?? 'resident',
      townName: hub.name,
      activity: liveActivity,
      location: liveLocation,
      weather: weather ? `${Math.round(weather.tempF)}°F ${weather.condition}` : null,
    });
  }, [
    channelNumber,
    resident?.channelNumber,
    resident?.name,
    resident?.age,
    resident?.role,
    resident?.archetype,
    hub?.name,
    status,
    liveActivity,
    liveLocation,
    weather?.tempF,
    weather?.condition,
  ]);

  if (!payload || !resident || !hub || !status || !vitals) {
    return (
      <div className="tv-loading">
        <div className="tv-loading-card">
          <span className="dot" /> Tuning into {formatCh(channelNumber)}…
        </div>
      </div>
    );
  }

  const isPinned = pinnedChannels.includes(resident.channelNumber);
  const latestChat = payload.chats[0] ?? null;
  const firstName = resident.name.split(' ')[0];

  const whereText =
    status.state === 'at'
      ? `At ${status.placeName} · until ${formatTownTime(status.until)}`
      : status.state === 'walking'
        ? `Walking → ${status.toName} (${Math.max(1, Math.round(status.etaMinutes))} min out)`
        : `Home · ${resident.homeName}`;

  const sceneIcon =
    status.state === 'walking'
      ? '🚶'
      : status.state === 'home'
        ? '🏠'
        : status.kind === 'cafe' || status.kind === 'bakery'
          ? '☕'
          : status.kind === 'bar'
            ? '🍺'
            : status.kind === 'restaurant'
              ? '🍽️'
              : status.kind === 'park'
                ? '🌳'
                : status.kind === 'library' || status.kind === 'bookstore'
                  ? '📚'
                  : '📍';

  const solarCaption = solarCaptionFor(hub.slug, nowMin, townMonth);
  const solarIcon = envSnap.isDaylight ? '☀' : '☾';

  return (
    <div className={`tv-shell${theater ? ' tv-theater' : ''}`}>
      {/* Main Broadcast Stage + Companion Drawer */}
      <div className={`tv-stage-grid${drawerOpen ? '' : ' tv-stage-full'}`}>
        <div className={`tv-viewport${swapping ? ' tv-channel-swap' : ''}${overlays.action ? '' : ' tv-ov-action-off'}`}>
          {/* Now-playing topline over the video (part of the ONE nav: identity lives here; tappable on mobile to open details) */}
          {overlays.nowplaying ? (
            <div
              className="tv-video-topline"
              role="button"
              tabIndex={0}
              aria-label={`${resident.name}, ${formatCh(resident.channelNumber)} — tap for live details`}
              onClick={() => setDrawerOpen((v) => !v)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setDrawerOpen((v) => !v);
                }
              }}
              title="Tap to view resident live feed, storyline & map location"
            >
              <span className="onair mono">
                <span className="rec-dot" /> <span className="onair-lbl">ON AIR</span>
              </span>
              <span className="np-ch mono">{formatCh(resident.channelNumber)}</span>
              <span className="np-name">{resident.name}</span>
              <span className="np-show">
                {resident.showTitle ?? resident.role} · {hub.name}, {hub.state} · {solarIcon} {solarCaption}
              </span>
              {previewLabel ? <span className="tv-preview-chip mono">{previewLabel}</span> : null}
            </div>
          ) : null}

          {/* Hover-revealed player controls (auto-hide; the ONE nav stays in the header) */}
          <div
            className={`tv-video-controls${ctrlVis ? '' : ' tv-ctrl-hidden'}`}
            onMouseMove={pokeControls}
            onMouseLeave={pokeControls}
          >
            <button className="geo-btn ctrl-btn" onClick={surfRandom} title="Channel surf (random live cam)">
              🔀
            </button>
            <button
              className={`geo-btn ctrl-btn${autoDirector ? ' active' : ''}`}
              onClick={() => setAutoDirector((v) => !v)}
              title="Auto-Director (switches cams every 22s)"
            >
              🎬
            </button>
            <button
              className={`geo-btn ctrl-btn${profileCardOpen ? ' active' : ''}`}
              onClick={() => setProfileCardOpen(true)}
              title="Character Profile Card & Share"
            >
              🪪
            </button>
            <button
              className={`geo-btn ctrl-btn${isPinned ? ' active' : ''}`}
              onClick={() => onTogglePin(resident.channelNumber)}
              title="Pin to Multi-Cam wall"
            >
              {isPinned ? '★' : '☆'}
            </button>
            <button
              className={`geo-btn ctrl-btn${camMode === 'sims' ? ' active' : ''}`}
              onClick={() => setCamMode(camMode === 'sims' ? 'map' : 'sims')}
              title={camMode === 'sims' ? 'Switch to street map cam' : 'Switch to Sims POV'}
            >
              {camMode === 'sims' ? '🎥' : '🗺'}
            </button>
            <button
              className={`geo-btn ctrl-btn${audioOn ? ' active' : ''}`}
              onClick={toggleAudio}
              title={`Scene ambience & live voice (${ambientParams.kind}${ambientParams.isRaining ? ' + rain' : ''}) — M`}
            >
              {audioOn ? '🔊' : '🔇'}
            </button>
            <button
              className={`geo-btn ctrl-btn${!skipBumper ? ' active' : ''}`}
              onClick={() => {
                setSkipBumper((prev) => {
                  const next = !prev;
                  try {
                    localStorage.setItem('aitown_skip_bumper', next ? '1' : '0');
                  } catch {
                    /* ignore */
                  }
                  return next;
                });
              }}
              title="Broadcast bumper on channel changes"
            >
              {skipBumper ? '🎞' : '🎬'}
            </button>
            <button
              className={`geo-btn ctrl-btn tv-follow-btn${isFollowing ? ' following' : ''}`}
              onClick={toggleFollow}
              title={isFollowing ? `Following ${firstName}` : `Follow ${firstName}`}
            >
              {isFollowing ? '♥' : '♡'}
            </button>
            <button
              className={`geo-btn ctrl-btn${theater ? ' active' : ''}`}
              onClick={() => setTheater((v) => !v)}
              title="Theater mode (T)"
            >
              ⤢
            </button>
            <button
              className={`geo-btn ctrl-btn${reduceMotion ? ' active' : ''}`}
              onClick={() => setReduceMotion((v) => !v)}
              title="Reduce motion (accessibility)"
            >
              {reduceMotion ? '🦥' : '🎞'}
            </button>
            <button
              className={`geo-btn ctrl-btn${ovMenuOpen ? ' active' : ''}`}
              onClick={() => setOvMenuOpen((v) => !v)}
              title="Screen overlays"
            >
              🅞
            </button>
            {ovMenuOpen ? (
              <div className="tv-ov-menu">
                <div className="menu-title">screen overlays</div>
                {(
                  [
                    ['nowplaying', '🔴 Now-playing topline'],
                    ['action', '⚡ Action card & neighbors'],
                    ['mind', '🧠 Mind cam · inner monologue'],
                    ['captions', '💬 Closed captions'],
                    ['radar', '🗺️ Street radar (PiP map)'],
                    ['chyron', '📺 Lower-third & location strip'],
                  ] as [keyof typeof overlays, string][]
                ).map(([key, label]) => (
                  <label key={key}>
                    <input
                      type="checkbox"
                      checked={overlays[key]}
                      onChange={(e) => setOverlay(key, e.target.checked)}
                    />
                    {label}
                  </label>
                ))}
              </div>
            ) : null}
            <button
              className="geo-btn ctrl-btn"
              onClick={() => onOpenTownMap(hub.slug, resident.idx)}
              title="Open this town's full map"
            >
              🗺
            </button>
          </div>

          {/* Twitch-style metadata chips over the video */}
          <div className="tv-stream-meta">
            <span className="meta-chip mono tv-live-uptime-chip">
              <span className="live-dot" /> LIVE {uptimeLabel}
            </span>
            <span className="meta-chip mono tv-viewer-count-chip">👁 {viewerCounts?.viewers ?? '…'}</span>
            <button
              type="button"
              className={`meta-chip mono tv-mobile-audio-chip${audioOn ? ' active' : ''}`}
              onClick={toggleAudio}
              aria-label={audioOn ? 'Mute ambience and voice' : 'Unmute ambience and voice'}
              title={audioOn ? 'Mute audio' : 'Unmute scene ambience & voice'}
            >
              {audioOn ? '🔊' : '🔇'}
            </button>
            {!drawerOpen ? (
              <button
                type="button"
                className="meta-chip mono tv-companion-chip"
                onClick={() => setDrawerOpen(true)}
                title="Open Live & Day companion panel"
              >
                🧩 Companion
              </button>
            ) : null}
          </div>

          {/* Floating emoji reactions (Kick/Twitch emote overlay) */}
          <div className="tv-reactions-float" aria-hidden="true">
            {floatReactions.map((f) => (
              <span
                key={f.uid}
                className="tv-float-emoji"
                style={{ left: `${f.left}%`, ['--sway' as string]: `${(f.uid.length % 2 ? 1 : -1) * (6 + (f.uid.length % 9))}deg` }}
              >
                {f.emoji}
              </span>
            ))}
          </div>

          {bumperKey > 0 ? (
            <div key={`bumper-${bumperKey}`} className="tv-bumper-overlay">
              <div className="bumper-brand mono" aria-hidden="true">
                AI TOWN · CAROLINAS
              </div>
              <div className="bumper-ch mono" aria-hidden="true">
                {formatCh(resident.channelNumber)} · {hub.name.toUpperCase()}
              </div>
              {bumper ? (
                <div
                  className="tv-sponsored-bumper"
                  role="note"
                  aria-label="Sponsored"
                  style={{ borderLeftColor: bumper.accentColor }}
                >
                  <span className="sponsored-tag mono">{bumper.label}</span>
                  <span className="sponsored-head">{bumper.headline}</span>
                  {bumper.body ? <span className="sponsored-body">{bumper.body}</span> : null}
                </div>
              ) : null}
            </div>
          ) : null}
          {lowerThird ? (
            <div className="tv-sponsored-lower-third" aria-label="Sponsored">
              <span className="sponsored-tag mono">{lowerThird.label}</span>
              <span className="sponsored-head">{lowerThird.headline}</span>
              {lowerThird.body ? <span className="sponsored-body">{lowerThird.body}</span> : null}
              <a
                className="sponsored-cta mono"
                href={lowerThird.ctaUrl}
                target="_blank"
                rel="noopener noreferrer nofollow sponsored"
                style={{ borderColor: lowerThird.accentColor, color: lowerThird.accentColor }}
                onClick={() => {
                  // A click is the only billable event for a cpc campaign.
                  void fetch('/api/ads/click', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      creativeId: lowerThird.creativeId,
                      // The click only counts if this viewer saw the creative.
                      viewerKey:
                        (typeof window !== 'undefined' &&
                          localStorage.getItem('aitown_ads_viewer')) ||
                        'anonymous',
                    }),
                  }).catch(() => undefined);
                }}
              >
                {lowerThird.ctaLabel}
              </a>
            </div>
          ) : null}
          {camMode === 'sims' ? (
            <div key={`pov-${resident.channelNumber}`} className="tv-pov-stage sims-ken-burns">
              <SimsStage
                resident={resident}
                hub={hub}
                status={status}
                vitals={vitals}
                minute={minute}
                weather={weather}
                neighbors={payload.neighbors}
                latestChat={latestChat}
                nextStop={nextStop}
                onSelectChannel={onTuneChannel}
                onLiveLine={handleLiveLine}
              />
            </div>
          ) : (
            <Suspense fallback={<div className="tv-loading"><div className="tv-loading-card">Loading map…</div></div>}>
              <MapCanvas
                hubs={hubs}
                hub={hub}
                residents={payload.neighbors}
                minute={minute}
                selectedIdx={resident.idx}
                watchedChannel={resident.channelNumber}
                weather={weather}
                followMode
                activeKeys={activeKeys}
                onSelectHub={() => {}}
                onSelectChannel={onTuneChannel}
                onSelectAgent={(idx) => {
                  const found = payload.neighbors.find((n) => n.idx === idx);
                  if (found) onTuneChannel(found.channelNumber);
                }}
              />
            </Suspense>
          )}

          {/* Top-Left Broadcast Camera Badge (map mode; SimsStage draws its own action queue) */}
          {camMode === 'map' ? (
            <div className="tv-hud-tl">
              <div className="tv-cam-tag mono">
                CAM-{String(resident.channelNumber).padStart(4, '0')} · {hub.name.toUpperCase()}
              </div>
              <div className="tv-loc-pill">
                <span>{sceneIcon}</span>
                <span>{whereText}</span>
              </div>
              {payload.events.length ? (
                <div className="tv-event-pill">⚡ {payload.events[0].title}</div>
              ) : null}
              <div style={{ display: 'flex', gap: 6, pointerEvents: 'auto' }}>
                <button
                  type="button"
                  className="geo-btn active"
                  style={{ fontSize: 11, padding: '4px 9px' }}
                  onClick={() => setCamMode('sims')}
                >
                  🎥 3D Stage
                </button>
                <button
                  type="button"
                  className="geo-btn"
                  style={{ fontSize: 11, padding: '4px 9px' }}
                  onClick={() => onOpenTownMap(hub.slug, resident.idx)}
                >
                  📍 Full Town Map ↗
                </button>
              </div>
            </div>
          ) : null}

          {/* Floating Mind Cam (Live Inner Thought) — toggle via Overlays menu */}
          {overlays.mind ? (
          <div className="tv-mind-cam">
            <div className="tv-mind-head">
              <span>MIND CAM · INNER MONOLOGUE</span>
              <span className="tv-mood-badge">{vitals.mood}</span>
            </div>
            <div className="tv-mind-quote">“{vitals.thought}”</div>
          </div>
          ) : null}

          {/* Picture-in-Picture Real Map Radar inside Sims POV mode */}
          {camMode === 'sims' && overlays.radar ? (
            showPipMap ? (
              <div className="tv-pip-map">
                <div className="tv-pip-head">
                  <span className="mono">STREET RADAR</span>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button
                      type="button"
                      className="tv-pip-btn"
                      onClick={() => setCamMode('map')}
                      title="Expand street map"
                    >
                      ⤢
                    </button>
                    <button
                      type="button"
                      className="tv-pip-btn"
                      onClick={() => setShowPipMap(false)}
                      title="Hide mini map"
                    >
                      −
                    </button>
                  </div>
                </div>
                <div className="tv-pip-body">
                  <Suspense fallback={null}>
                    <MapCanvas
                      hubs={hubs}
                      hub={hub}
                      residents={payload.neighbors}
                      minute={minute}
                      selectedIdx={resident.idx}
                      watchedChannel={resident.channelNumber}
                      weather={weather}
                      followMode
                      activeKeys={activeKeys}
                      onSelectHub={() => {}}
                      onSelectChannel={onTuneChannel}
                      onSelectAgent={(idx) => {
                        const found = payload.neighbors.find((n) => n.idx === idx);
                        if (found) onTuneChannel(found.channelNumber);
                      }}
                    />
                  </Suspense>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="geo-btn tv-pip-restore"
                onClick={() => setShowPipMap(true)}
              >
                🗺️ Show Street Radar
              </button>
            )
          ) : null}

          {/* Optional Closed Captions above the sticky bottom card */}
          {overlays.captions && latestChat?.transcript?.length ? (
            <div className="tv-lower-wrap">
              <div className="tv-captions" key={latestChat._id}>
                <div className="tv-cap-meta">
                  <span>
                    OVERHEARD AT {latestChat.placeName.toUpperCase()} · {formatTownTime(minuteOfDay(latestChat.simMinute))}
                  </span>
                </div>
                {latestChat.transcript.slice(-2).map((line, i, arr) => (
                  <div className={`tv-cap-line${i === arr.length - 1 ? ' tv-cap-new' : ''}`} key={i}>
                    <b>{line.speaker}:</b> {line.text}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>

        {/* Consolidated Sticky Bottom Channel & Resident Card — click to toggle side panel + 1-click Locate on Map */}
        {overlays.chyron ? (() => {
          const liveEvent = payload.events.find((e) => !/season\s+recap|s\d+\s*[·\-]\s*e\d+/i.test(e.title)) ?? null;
          const episodeInfo = (payload as { episode?: { seasonLabel: string; day: number; title: string; subtitle?: string } | null }).episode ?? null;
          const activePlaceObj =
            status.state === 'at'
              ? hub.places.find((p) => p.id === status.placeId || p.name === status.placeName)
              : status.state === 'walking'
                ? hub.places.find((p) => p.id === status.toPlaceId || p.name === status.toName)
                : undefined;
          const realSpot = resolveRealLocation(
            realManifest,
            hub.slug,
            activePlaceObj?.id,
            activePlaceObj?.name ?? (status.state === 'home' ? resident.homeName.split('·')[0].trim() : hub.name),
            activePlaceObj?.lat ?? resident.homeLat,
            activePlaceObj?.lng ?? resident.homeLng,
            resident.idx,
          );
          const streetShort =
            activePlaceObj?.address?.split(',')[0]?.trim() ||
            realSpot?.place?.address?.split(',')[0]?.trim() ||
            realSpot?.streetName ||
            resident.homeName.split('·')[0]?.trim() ||
            '';
          const neighborhood = resident.homeName.split('·')[1]?.trim();
          const workplaceSuffix =
            resident.workplace && !resident.role.toLowerCase().includes(resident.workplace.toLowerCase())
              ? ` @ ${resident.workplace}`
              : '';

          return (
            <div
              className={`tv-sticky-card${swapping ? ' tv-chyron-pop' : ''}${drawerOpen ? ' is-open' : ''}`}
              role="region"
              aria-label={`${resident.name} live broadcast lower-third`}
            >
              <div
                className="tv-sticky-main"
                role="button"
                tabIndex={0}
                aria-expanded={drawerOpen}
                onClick={() => setDrawerOpen((v) => !v)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setDrawerOpen((v) => !v);
                  }
                }}
                title={drawerOpen ? 'Close companion side panel' : 'Click to open Live, Storyline & Dossier side panel'}
              >
                <FaceImage
                  channelNumber={resident.channelNumber}
                  fallback={resident.avatar}
                  color={resident.color}
                  size={42}
                  className="tv-chyron-avatar"
                  style={{ borderRadius: '50%' }}
                />
                <div className="tv-sticky-body">
                  <div className="tv-sticky-top">
                    <span className="mono ch-pill">{formatCh(resident.channelNumber)}</span>
                    <span className="name serif">{resident.name}</span>
                    <span className="role">
                      {resident.age} · {resident.role}
                      {workplaceSuffix}
                    </span>
                    <span className="town">
                      {neighborhood ? `${neighborhood} · ` : ''}
                      {hub.name}, {hub.state}
                    </span>
                    <span
                      className="role mono"
                      style={{ fontSize: 11, opacity: 0.86 }}
                      title={`Solar status in ${hub.name}: ${solarCaption}`}
                    >
                      {solarIcon} {solarCaption}
                    </span>
                    <span className="tv-mood-badge">{vitals.mood}</span>
                    <span className="tv-energy-chip mono" title={`Energy ${vitals.energy}% · Social ${vitals.social}%`}>
                      ⚡ {vitals.energy}%
                    </span>
                    {story ? (
                      <>
                        <span
                          className="tv-arc-chip"
                          title={story.primaryArc.latestBeat}
                        >
                          {story.primaryArc.emoji} {story.primaryArc.title} · {story.primaryArc.stageName}
                        </span>
                        <span className="tv-arc-chip" title={story.episode.subtitle}>
                          📺 {story.episode.code}: {story.episode.title}
                        </span>
                      </>
                    ) : activeArc ? (
                      <span
                        className="tv-arc-chip"
                        title={activeArc.beat || `${activeArc.title} (${activeArc.stageName})`}
                      >
                        {activeArc.emoji} {activeArc.title} · {activeArc.stageName}
                      </span>
                    ) : episodeInfo ? (
                      <span className="tv-arc-chip" title={episodeInfo.subtitle ?? episodeInfo.title}>
                        📺 {episodeInfo.seasonLabel}·E{episodeInfo.day}: {episodeInfo.title}
                      </span>
                    ) : null}
                    {previewLabel ? <span className="tv-preview-badge mono">🧪 {previewLabel}</span> : null}
                  </div>
                  <div className="tv-sticky-sub">
                    <span className="loc">
                      {sceneIcon} {whereText}
                      {streetShort && status.state !== 'home' ? ` (${streetShort})` : ''}
                    </span>
                    <span className="sep">·</span>
                    <span className="act">
                      <span className="live-word">RIGHT NOW:</span> {vitals.activity}
                    </span>
                    {story ? (
                      <span className="tv-goal-inline" title={story.primaryArc.latestBeat}>
                        ✦ {story.primaryArc.latestBeat}
                      </span>
                    ) : activeArc?.beat ? (
                      <span className="tv-goal-inline" title={activeArc.beat}>
                        ✦ {activeArc.beat}
                      </span>
                    ) : resident.currentGoal ? (
                      <span className="tv-goal-inline" title={resident.currentGoal}>
                        🎯 {resident.currentGoal}
                      </span>
                    ) : null}
                    {liveEvent ? <span className="ev">⚡ {liveEvent.title}</span> : null}
                  </div>
                </div>
              </div>

              <div className="tv-sticky-actions">
                <button
                  type="button"
                  className="tv-locate-btn mono"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenTownMap(hub.slug, resident.idx);
                  }}
                  title={`Locate ${resident.name} on the real ${hub.name}, ${hub.state} street map`}
                >
                  📍 Locate on Map
                </button>
                <button
                  type="button"
                  className="tv-sticky-cta mono"
                  onClick={() => setDrawerOpen((v) => !v)}
                  aria-expanded={drawerOpen}
                >
                  {drawerOpen ? 'Close ✕' : 'Details ▸'}
                </button>
              </div>
            </div>
          );
        })() : null}

        {/* Right Companion Drawer — collapsible, starts collapsed; mobile renders as rounded bottom sheet with backdrop */}
        {drawerOpen ? (
          <>
            <div
              className="tv-drawer-backdrop"
              onClick={() => setDrawerOpen(false)}
              aria-hidden="true"
            />
            <aside className="tv-drawer">
              <div className="tv-drawer-grabber" onClick={() => setDrawerOpen(false)} aria-hidden="true">
                <span />
              </div>
              <div className="tv-tabs">
                {(
                  [
                    ['live', 'Live & Day'],
                    ['social', 'Mind & Social'],
                    ['dossier', 'Dossier'],
                    ['interact', 'Talk / Produce'],
                  ] as [Tab, string][]
                ).map(([k, label]) => (
                  <button
                    key={k}
                    className={`tv-tab${tab === k ? ' active' : ''}`}
                    onClick={() => {
                      setTab(k);
                      setShowAdmin(false);
                    }}
                  >
                    {label}
                  </button>
                ))}
                <button
                  className="tv-tab tv-drawer-collapse"
                  aria-label="Collapse companion panel"
                  title="Collapse panel"
                  onClick={() => setDrawerOpen(false)}
                >
                  <span className="collapse-desktop">▶</span>
                  <span className="collapse-mobile">✕</span>
                </button>
              </div>

          <div className="geo-panel-scroll">
            {showAdmin ? (
              <Suspense fallback={null}>
                <AdminPanel resident={resident} hub={hub} onClose={() => setShowAdmin(false)} />
              </Suspense>
            ) : tab === 'live' ? (
              <div>
                {/* Resident Human Life, Storyline Arc & Real Carolinas Street Card */}
                {(() => {
                  const curPlace =
                    status.state === 'at'
                      ? hub.places.find((p) => p.id === status.placeId || p.name === status.placeName)
                      : status.state === 'walking'
                        ? hub.places.find((p) => p.id === status.toPlaceId || p.name === status.toName)
                        : undefined;
                  const episodeInfo =
                    (payload as {
                      episode?: { seasonLabel: string; day: number; title: string; subtitle?: string } | null;
                    }).episode ?? null;
                  const workLabel =
                    resident.workplace &&
                    !resident.role.toLowerCase().includes(resident.workplace.toLowerCase())
                      ? `${resident.role} · ${resident.workplace}`
                      : resident.role;
                  return (
                    <div className="tv-life-card">
                      <div className="tv-life-head">
                        <div>
                          <div className="geo-kicker">
                            human life{story ? ` · ${story.lifeShape.label}` : ''} · {hub.city}, {hub.state}
                          </div>
                          <div className="tv-life-role">{workLabel}</div>
                        </div>
                        <button
                          type="button"
                          className="geo-btn active"
                          style={{ fontSize: 11, padding: '5px 10px', flexShrink: 0 }}
                          onClick={() => onOpenTownMap(hub.slug, resident.idx)}
                        >
                          📍 Locate on Map
                        </button>
                      </div>

                      <div className="tv-life-meta">
                        <div>
                          <b>Street now:</b>{' '}
                          {curPlace
                            ? `${curPlace.name} (${curPlace.address})`
                            : `Home · ${resident.homeName}`}
                        </div>
                        <div>
                          <b>Home block:</b> {resident.homeName}
                          {resident.favoritePlaceName ? ` · Regular at ${resident.favoritePlaceName}` : ''}
                        </div>
                        {story?.nightDuty ? (
                          <div style={{ color: '#93c5fd', marginTop: 2 }}>
                            <b>3 AM Night Roster:</b> {story.nightDuty.cause}
                          </div>
                        ) : null}
                      </div>

                      {story ? (
                        <>
                          {/* Today's Broadcast Episode */}
                          <div className="tv-arc-box" style={{ marginBottom: 8 }}>
                            <div className="tv-arc-top">
                              <span>
                                📺 <b className="serif">{story.episode.title}</b>
                              </span>
                              <span className="mono tv-arc-stage">
                                {story.episode.code} · {story.episode.actLabel}
                              </span>
                            </div>
                            <div className="tv-arc-beat">{story.episode.subtitle}</div>
                          </div>

                          {/* Primary Multi-Chapter Storyline Arc */}
                          <div className="tv-arc-box">
                            <div className="tv-arc-top">
                              <span>
                                {story.primaryArc.emoji} <b className="serif">{story.primaryArc.title}</b>
                              </span>
                              <span className="mono tv-arc-stage">
                                Ch. {story.primaryArc.stage + 1}/{story.primaryArc.totalStages} · {story.primaryArc.stageName}
                              </span>
                            </div>
                            <div className="tv-arc-beat">{story.primaryArc.latestBeat}</div>
                            {story.primaryArc.partner ? (
                              <div className="tv-arc-with" style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 }}>
                                <span>with</span>
                                <button
                                  type="button"
                                  className="geo-btn"
                                  style={{ fontSize: 10.5, padding: '1px 7px' }}
                                  onClick={() => onTuneChannel(story.primaryArc.partner!.channelNumber)}
                                >
                                  {story.primaryArc.partner.name} · {formatCh(story.primaryArc.partner.channelNumber)} →
                                </button>
                              </div>
                            ) : null}
                            <div className="tv-arc-bar">
                              <div
                                className="tv-arc-bar-fill"
                                style={{ width: `${story.primaryArc.progressPct}%`, background: story.primaryArc.color }}
                              />
                            </div>
                          </div>

                          {/* Secondary Subplot & Weekly Rhythm Anchor */}
                          <div
                            style={{
                              marginTop: 8,
                              padding: '8px 10px',
                              borderRadius: 8,
                              border: '1px solid rgba(255,255,255,0.08)',
                              background: 'rgba(255,255,255,0.025)',
                              fontSize: 11.5,
                              display: 'grid',
                              gap: 4,
                            }}
                          >
                            <div>
                              <span className="mono" style={{ color: story.subplotArc.color, fontSize: 10.5 }}>
                                {story.subplotArc.emoji} SUBPLOT · {story.subplotArc.stageName.toUpperCase()}
                              </span>{' '}
                              <b>{story.subplotArc.title}:</b>{' '}
                              <span style={{ color: 'var(--muted)' }}>{story.subplotArc.latestBeat}</span>
                            </div>
                            <div>
                              <span className="mono" style={{ color: 'var(--accent)', fontSize: 10.5 }}>
                                📅 {story.weeklyAnchor.dayLabel.toUpperCase()} ANCHOR
                              </span>{' '}
                              <b>{story.weeklyAnchor.title}:</b>{' '}
                              <span style={{ color: 'var(--muted)' }}>{story.weeklyAnchor.detail}</span>
                            </div>
                          </div>
                        </>
                      ) : activeArc ? (
                        <div className="tv-arc-box">
                          <div className="tv-arc-top">
                            <span>
                              {activeArc.emoji} <b className="serif">{activeArc.title}</b>
                            </span>
                            <span className="mono tv-arc-stage">
                              {activeArc.status === 'complete' ? 'ongoing' : activeArc.stageName}
                            </span>
                          </div>
                          {activeArc.beat ? <div className="tv-arc-beat">{activeArc.beat}</div> : null}
                          {activeArc.otherName ? (
                            <div className="tv-arc-with">with {activeArc.otherName}</div>
                          ) : null}
                          <div className="tv-arc-bar">
                            <div
                              className="tv-arc-bar-fill"
                              style={{ width: `${activeArc.progress}%`, background: activeArc.color }}
                            />
                          </div>
                        </div>
                      ) : episodeInfo ? (
                        <div className="tv-arc-box">
                          <div className="tv-arc-top">
                            <span>
                              📺 <b className="serif">{episodeInfo.title}</b>
                            </span>
                            <span className="mono tv-arc-stage">
                              {episodeInfo.seasonLabel}·E{episodeInfo.day}
                            </span>
                          </div>
                          {episodeInfo.subtitle ? (
                            <div className="tv-arc-beat">{episodeInfo.subtitle}</div>
                          ) : null}
                        </div>
                      ) : null}

                      {story?.groundedGoal || resident.currentGoal ? (
                        <div className="tv-life-goal">
                          <span className="mono lbl">GOAL</span>
                          <span>{story?.groundedGoal ?? resident.currentGoal}</span>
                        </div>
                      ) : null}

                      <div className="tv-life-thought">“{vitals.thought}”</div>
                    </div>
                  );
                })()}

                <div className="geo-kicker" style={{ marginTop: 14 }}>live vitals & needs</div>
                <div className="tv-vitals">
                  {(
                    [
                      ['Energy', vitals.energy, '#d8ff3e'],
                      ['Hunger', vitals.hunger, '#e9b949'],
                      ['Social', vitals.social, '#5bc0eb'],
                      ['Focus', vitals.focus, '#b98cff'],
                    ] as [string, number, string][]
                  ).map(([label, val, col]) => (
                    <div className="tv-vital-row" key={label}>
                      <div className="lbl">
                        <span>{label}</span>
                        <span className="mono">{val}%</span>
                      </div>
                      <div className="bar">
                        <div className="fill" style={{ width: `${val}%`, background: col }} />
                      </div>
                    </div>
                  ))}
                </div>

                {/* Stream chat — merged overheard dialogue + viewer comments,
                    Twitch/Kick style, with reactions & input as the footer. */}
                <StreamChat
                  firstName={firstName}
                  residentColor={resident.color}
                  chats={payload.chats}
                  viewerRows={viewerChatRows ?? []}
                  footer={
                    <>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                        <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                          react to {firstName}&apos;s last words:
                        </span>
                        {['😂', '❤️', '😮', '👍', '🔥'].map((emoji) => (
                          <button
                            key={emoji}
                            className="geo-btn"
                            style={{ fontSize: 13, padding: '2px 7px' }}
                            disabled={viewerBusy || viewerRateLimited}
                            title={
                              viewerRateLimited
                                ? `Wait ${(viewerCooldownMs / 1000).toFixed(0)}s`
                                : `${emoji} reacted to ${firstName}'s last words`
                            }
                            onClick={() => reactToLatest(emoji)}
                          >
                            {emoji}
                          </button>
                        ))}
                      </div>
                      <form className="geo-ask" onSubmit={submitViewerChat}>
                        <input
                          value={viewerDraft}
                          onChange={(e) => setViewerDraft(e.target.value)}
                          placeholder={
                            viewerRateLimited
                              ? `Wait ${(viewerCooldownMs / 1000).toFixed(0)}s…`
                              : viewerHandle
                                ? `Comment as ${viewerHandle}…`
                                : 'Say something to the crowd watching this cam…'
                          }
                          maxLength={240}
                          disabled={viewerBusy || viewerRateLimited}
                        />
                        <button type="submit" disabled={viewerBusy || viewerRateLimited || !viewerDraft.trim()}>
                          {viewerRateLimited ? `${(viewerCooldownMs / 1000).toFixed(0)}s` : viewerBusy ? '…' : 'Post'}
                        </button>
                      </form>
                      {viewerErr ? (
                        <div className="geo-hint" style={{ color: '#f08c7a' }}>
                          {viewerErr}
                        </div>
                      ) : null}
                    </>
                  }
                />

                {nearbyNow.length ? (
                  <>
                    <div className="geo-section-title">nearby right now (click to switch cam)</div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {nearbyNow.map((n) => (
                        <button
                          key={n.idx}
                          className="geo-btn"
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11 }}
                          onClick={() => onTuneChannel(n.channelNumber)}
                        >
                          <span
                            style={{
                              width: 8,
                              height: 8,
                              borderRadius: 99,
                              background: n.color,
                              display: 'inline-block',
                            }}
                          />
                          {n.name.split(' ')[0]} <span className="mono muted">#{n.channelNumber}</span>
                        </button>
                      ))}
                    </div>
                  </>
                ) : null}

                {story && story.dayChapters.length ? (
                  <>
                    <div className="geo-section-title">today&apos;s living day · dawn to lights out</div>
                    <div style={{ display: 'grid', gap: 7 }}>
                      {story.dayChapters.map((ch) => (
                        <div
                          key={ch.id}
                          style={{
                            padding: '8px 10px',
                            borderRadius: 9,
                            border: ch.isCurrent
                              ? '1px solid rgba(216, 255, 62, 0.45)'
                              : '1px solid rgba(255, 255, 255, 0.08)',
                            background: ch.isCurrent
                              ? 'rgba(216, 255, 62, 0.07)'
                              : 'rgba(255, 255, 255, 0.02)',
                            opacity: ch.isPast ? 0.68 : 1,
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <span style={{ fontSize: 12, fontWeight: 600 }}>
                              <span className="mono" style={{ fontSize: 10, color: ch.isCurrent ? 'var(--accent)' : 'var(--muted)', marginRight: 6 }}>
                                {ch.isCurrent ? '● LIVE NOW' : ch.isPast ? '✓ EARLIER' : ch.periodLabel.toUpperCase()}
                              </span>
                              {ch.headline}
                            </span>
                            <span className="mono" style={{ fontSize: 10.5, color: 'var(--muted)' }}>
                              {ch.timeRangeLabel}
                            </span>
                          </div>
                          <div style={{ fontSize: 11.5, color: '#d6d4ce', marginTop: 3, lineHeight: 1.4 }}>
                            {ch.narrative}
                          </div>
                          {ch.isCurrent ? (
                            <div className="epg-card-progress" style={{ marginTop: 6 }} aria-label="Chapter progress">
                              <div className="epg-card-progress-fill" style={{ width: `${ch.progressPct}%` }} />
                            </div>
                          ) : null}
                          {ch.crossingPaths.length ? (
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginTop: 6, alignItems: 'center' }}>
                              <span className="mono" style={{ fontSize: 10, color: 'var(--muted)' }}>
                                CROSSING PATHS:
                              </span>
                              {ch.crossingPaths.map((cp) => (
                                <button
                                  key={cp.channelNumber}
                                  type="button"
                                  className="geo-btn"
                                  style={{ fontSize: 10.5, padding: '1px 7px', display: 'inline-flex', alignItems: 'center', gap: 5 }}
                                  onClick={() => onTuneChannel(cp.channelNumber)}
                                  title={`${cp.name} (${cp.role}) — ${cp.relationHint}`}
                                >
                                  <span style={{ width: 6, height: 6, borderRadius: 99, background: cp.color, display: 'inline-block' }} />
                                  {cp.name.split(' ')[0]} <span className="mono muted">#{cp.channelNumber}</span>
                                </button>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  </>
                ) : null}

                <div className="geo-section-title">google location history · gps timeline</div>
                <Timeline resident={resident} hub={hub} minute={minute} />
              </div>
            ) : tab === 'social' ? (
              <div>
                <div className="geo-kicker">texts, town pulse & diary</div>
                {payload.feed.length ? (
                  payload.feed.map((f) => (
                    <div className="geo-chat" key={f._id} style={{ marginTop: 8 }}>
                      <div className="who">
                        <span>
                          <b>{f.kind.toUpperCase()}</b>
                          {f.targetName ? ` → ${f.targetName}` : ''} · {f.placeName}
                        </span>
                        <span>{formatTownTime(minuteOfDay(f.simMinute))}</span>
                      </div>
                      <div className="geo-line">{f.text}</div>
                    </div>
                  ))
                ) : story?.ambientJournal.length ? (
                  story.ambientJournal.map((j) => (
                    <div className="geo-chat" key={j.id} style={{ marginTop: 8 }}>
                      <div className="who">
                        <span>
                          <b>{j.badgeLabel}</b> · {j.placeName}
                        </span>
                        <span>{j.timeLabel}</span>
                      </div>
                      <div className="geo-line">{j.text}</div>
                      {j.withChannel ? (
                        <div style={{ marginTop: 4 }}>
                          <button
                            type="button"
                            className="geo-btn"
                            style={{ fontSize: 10.5, padding: '2px 7px' }}
                            onClick={() => onTuneChannel(j.withChannel!)}
                          >
                            Switch to {j.withName} ({formatCh(j.withChannel)}) →
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ))
                ) : (
                  <div className="geo-empty" style={{ marginTop: 8 }}>
                    Waiting for {firstName}&apos;s next post, text, or diary note…
                  </div>
                )}

                {story ? (
                  <>
                    <div className="geo-section-title">inner life & recurring stories</div>
                    <div
                      style={{
                        padding: '9px 11px',
                        borderRadius: 9,
                        border: '1px solid rgba(255,255,255,0.09)',
                        background: 'rgba(255,255,255,0.025)',
                        fontSize: 12,
                        display: 'grid',
                        gap: 5,
                      }}
                    >
                      <div>
                        <span className="mono muted" style={{ fontSize: 10 }}>QUIET WANT: </span>
                        {story.lifeShape.want}
                      </div>
                      <div>
                        <span className="mono muted" style={{ fontSize: 10 }}>UNFINISHED AT HOME: </span>
                        {story.lifeShape.unfinished}
                      </div>
                      <div>
                        <span className="mono muted" style={{ fontSize: 10 }}>DAILY FRICTION: </span>
                        {story.lifeShape.friction}
                      </div>
                      <div style={{ marginTop: 3 }}>
                        <div className="mono muted" style={{ fontSize: 10, marginBottom: 3 }}>
                          FOUR STORIES {firstName.toUpperCase()} KEEPS RETURNING TO:
                        </div>
                        <ul className="tv-bullet-list" style={{ margin: 0 }}>
                          {story.lifeShape.fourStories.map((stLine, idx) => (
                            <li key={idx}>{stLine}</li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  </>
                ) : null}

                <div className="geo-section-title">social circle</div>
                {payload.relationships.length ? (
                  payload.relationships.map((rel) => (
                    <button
                      key={rel._id}
                      className="tv-rel-row"
                      onClick={() => onTuneChannel(rel.otherChannel)}
                    >
                      <FaceImage
                        channelNumber={rel.otherChannel}
                        fallback={rel.otherAvatar}
                        color={rel.otherColor}
                        size={34}
                        style={{ borderRadius: '50%' }}
                      />
                      <div style={{ flex: 1, textAlign: 'left' }}>
                        <div style={{ fontWeight: 600, fontSize: 13 }}>
                          {rel.otherName} <span className="geo-kind">{rel.label}</span>
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--muted)' }}>{rel.summary}</div>
                      </div>
                      <div className="mono" style={{ fontSize: 11, color: 'var(--accent)' }}>
                        {formatCh(rel.otherChannel)} →
                      </div>
                    </button>
                  ))
                ) : story ? (
                  (() => {
                    const seen = new Set<number>();
                    const coCast = story.dayChapters
                      .flatMap((c) => c.crossingPaths)
                      .filter((p) => {
                        if (seen.has(p.channelNumber)) return false;
                        seen.add(p.channelNumber);
                        return true;
                      })
                      .slice(0, 5);
                    return coCast.length ? (
                      coCast.map((cp) => (
                        <button
                          key={cp.channelNumber}
                          className="tv-rel-row"
                          onClick={() => onTuneChannel(cp.channelNumber)}
                        >
                          <FaceImage
                            channelNumber={cp.channelNumber}
                            fallback={cp.name.slice(0, 2).toUpperCase()}
                            color={cp.color}
                            size={34}
                            style={{ borderRadius: '50%' }}
                          />
                          <div style={{ flex: 1, textAlign: 'left' }}>
                            <div style={{ fontWeight: 600, fontSize: 13 }}>
                              {cp.name} <span className="geo-kind">{cp.overlapMinutes}m/day</span>
                            </div>
                            <div style={{ fontSize: 11, color: 'var(--muted)' }}>{cp.relationHint}</div>
                          </div>
                          <div className="mono" style={{ fontSize: 11, color: 'var(--accent)' }}>
                            {formatCh(cp.channelNumber)} →
                          </div>
                        </button>
                      ))
                    ) : (
                      <div className="geo-empty">Building social links in {hub.name}…</div>
                    );
                  })()
                ) : (
                  <div className="geo-empty">Building social links in {hub.name}…</div>
                )}

                <div className="geo-section-title">memory stream</div>
                {payload.memories.length ? (
                  payload.memories.map((m) => (
                    <div className="geo-place-row" key={m._id}>
                      <span className="geo-kind">{m.kind}</span>
                      <div>
                        <div className="name" style={{ fontWeight: 400 }}>{m.text}</div>
                        <div className="sub">
                          {m.placeName ? `${m.placeName} · ` : ''}
                          {formatTownTime(minuteOfDay(m.simMinute))}
                        </div>
                      </div>
                    </div>
                  ))
                ) : (
                  <div className="geo-empty">No recent memories logged yet.</div>
                )}

                <div className="geo-section-title">recent conversations</div>
                {payload.chats.length ? (
                  payload.chats.map((c) => (
                    <div className="geo-chat" key={c._id ?? c.simMinute}>
                      <div className="who">
                        <span>
                          <b>{c.names.join(' & ')}</b> · {c.placeName}
                        </span>
                        <span>{formatTownTime(minuteOfDay(c.simMinute))}</span>
                      </div>
                      {c.transcript.map((line, i) => (
                        <div className="geo-line" key={i}>
                          <span className="sp">{line.speaker}</span>
                          {line.text}
                        </div>
                      ))}
                    </div>
                  ))
                ) : (
                  <div className="geo-empty">No overheard conversations yet for {firstName}.</div>
                )}
              </div>
            ) : tab === 'dossier' ? (
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div className="geo-kicker">character dossier</div>
                  <button className="geo-btn" onClick={() => setShowAdmin(true)}>
                    Admin Edit
                  </button>
                </div>
                <p className="geo-blurb">{resident.bio}</p>
                <TeaserCard channelNumber={resident.channelNumber} />
                {resident.householdNote ? (
                  <div className="geo-hint">🏠 {resident.homeName} — {resident.householdNote}</div>
                ) : null}

                <div className="geo-tags">
                  {resident.traits.map((t) => (
                    <span className="geo-tag" key={t}>
                      {t}
                    </span>
                  ))}
                </div>

                {resident.persona ? (
                  <>
                    <div className="geo-section-title">lore & knowledge</div>
                    <ul className="tv-bullet-list">
                      {resident.persona.characterfile.lore.map((l, i) => (
                        <li key={`l-${i}`}>{l}</li>
                      ))}
                      {resident.persona.characterfile.knowledge.map((k, i) => (
                        <li key={`k-${i}`}>{k}</li>
                      ))}
                    </ul>

                    <div className="geo-section-title">unspoken pressure & private note</div>
                    <div className="geo-empty" style={{ borderStyle: 'solid', color: '#eae8e3' }}>
                      🤫 {story?.groundedSecret ?? resident.persona.characterfile.secrets[0] ?? 'Keeps a quiet journal.'}
                    </div>

                    {story?.topFacets.length ? (
                      <>
                        <div className="geo-section-title">defining temperament facets</div>
                        <div className="geo-tags">
                          {story.topFacets.map((f) => (
                            <span className="geo-tag" key={f.name}>
                              {f.name} · {f.score}
                            </span>
                          ))}
                        </div>
                      </>
                    ) : null}

                    <div className="geo-section-title">big five personality</div>
                    <div className="tv-vitals">
                      {Object.entries(resident.persona.bigFive).map(([k, val]) => (
                        <div className="tv-vital-row" key={k}>
                          <div className="lbl">
                            <span style={{ textTransform: 'capitalize' }}>{k}</span>
                            <span className="mono">{Math.round(val)}</span>
                          </div>
                          <div className="bar">
                            <div className="fill" style={{ width: `${Math.min(100, Math.round(val))}%`, background: 'var(--accent)' }} />
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                ) : null}

                <div className="geo-section-title">real-world accounts</div>
                {resident.googleEmail || resident.phone || resident.socials?.length || resident.website ? (
                  <div className="geo-links">
                    {resident.googleEmail ? (
                      <div className="geo-link-row">
                        <span className="geo-kind">google</span>
                        <span>{resident.googleEmail}</span>
                      </div>
                    ) : null}
                    {resident.phone ? (
                      <div className="geo-link-row">
                        <span className="geo-kind">phone</span>
                        <span>{resident.phone}</span>
                      </div>
                    ) : null}
                    {(resident.socials ?? []).map((s) => {
                      const href = resolveSocialUrl(s.network, s.handle, s.url);
                      return (
                        <div className="geo-link-row" key={`${s.network}-${s.handle}`}>
                          <span className="geo-kind">{s.network}</span>
                          {href ? (
                            <a href={href} target="_blank" rel="noreferrer">
                              {s.handle}
                            </a>
                          ) : (
                            <span>{s.handle}</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="geo-hint">No real-world accounts linked yet. Click Admin Edit to attach them.</div>
                )}
              </div>
            ) : (
              <div>
                <div className="geo-kicker">call in · speak directly to {firstName}</div>
                <form className="geo-ask" onSubmit={submitAsk}>
                  <input
                    value={question}
                    onChange={(e) => setQuestion(e.target.value)}
                    placeholder={`Ask ${firstName} what's happening in ${hub.name}…`}
                    maxLength={400}
                    disabled={askBusy}
                  />
                  <button type="submit" disabled={askBusy || !question.trim()}>
                    {askBusy ? '…' : 'Send'}
                  </button>
                </form>
                {askErr ? (
                  <div className="geo-hint" style={{ color: '#f08c7a' }}>
                    {askErr}
                  </div>
                ) : null}
                {askLog.map((item, i) => (
                  <div className="geo-chat" style={{ marginTop: 10 }} key={i}>
                    <div className="geo-line human">
                      <span className="sp">You</span>
                      {item.q}
                    </div>
                    <div className="geo-line">
                      <span className="sp">{firstName}</span>
                      {item.a}
                    </div>
                  </div>
                ))}

                <div className="geo-section-title">director / producer whisper (admin)</div>
                <p className="geo-hint" style={{ marginTop: 0 }}>
                  Like Christof in the control room: cue a real-time event or surprise in {firstName}&apos;s life (requires
                  Admin token).
                </p>
                <form className="geo-ask" onSubmit={submitNudge}>
                  <input
                    value={nudge}
                    onChange={(e) => setNudge(e.target.value)}
                    placeholder="e.g. You spot an old college friend across the street…"
                    maxLength={240}
                    disabled={nudgeBusy}
                  />
                  <button type="submit" disabled={nudgeBusy || !nudge.trim()}>
                    {nudgeBusy ? '…' : 'Cue'}
                  </button>
                </form>
                {nudgeMsg ? <div className="geo-hint">{nudgeMsg}</div> : null}
              </div>
            )}
          </div>
        </aside>
        </>
        ) : null}
      </div>
      {profileCardOpen ? (
        (() => {
          const cardFix = computeLiveGpsFix(resident, hub, minute);
          const cardDay = buildCharacterDayLocationHistory({
            resident,
            hub,
            dayNumber: dayOf(minute),
          });
          return (
            <ProfileCard
              channelNumber={resident.channelNumber ?? channelNumber}
              name={resident.name}
              age={resident.age}
              role={resident.role}
              archetype={resident.archetype ?? 'resident'}
              color={resident.color}
              traits={resident.traits}
              townName={hub.name}
              activity={liveActivity}
              location={liveLocation}
              lat={cardFix.lat}
              lng={cardFix.lng}
              address={cardFix.address}
              walkedMeters={cardDay.summary.totalDistanceMeters}
              bearingLabel={`${cardFix.bearingDeg}° ${cardFix.compass}`}
              localTime={formatTownTime(minute)}
              weather={weather ? `${Math.round(weather.tempF)}°F ${weather.condition}` : null}
              onClose={() => setProfileCardOpen(false)}
            />
          );
        })()
      ) : null}
    </div>
  );
}
