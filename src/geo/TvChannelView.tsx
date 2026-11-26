import { useAction, useMutation, useQuery } from 'convex/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../convex/_generated/api';
import { dayOf, dayScheduleFor, effectiveVitals, formatTownTime, minuteOfDay, statusAt } from '../../convex/geo/geometry';
import AdminPanel from './AdminPanel';
import { AmbientSoundEngine, resolveAmbientKind } from './ambient';
import FaceImage from './FaceImage';
import MapCanvas from './MapCanvas';
import SimsStage from './SimsStage';
import StreamChat from './StreamChat';
import TeaserCard from './TeaserCard';
import Timeline from './Timeline';
import { saveViewerHandle, storedViewerHandle, viewerSessionId } from './episodeFallback';
import ProfileCard from './ProfileCard';
import { resolveSocialUrl } from './social';
import { updateChannelSocialMeta } from './socialMeta';
import { formatCh, type ChannelEntry, type HubSummary } from './types';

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
}: Props) {
  const payload = useQuery(api.geo.queries.watchChannel, { channelNumber });
  const tuneIn = useMutation(api.geo.life.tuneIn);
  const askAgent = useAction(api.geo.chat.askAgent);
  const nudgeResident = useAction(api.geo.life.producerNudge);
  // C2 viewer chip + D1 viewer chat.
  const viewerCounts = useQuery(api.geo.viewers.channelViewers, { channelNumber });
  const viewerChatRows = useQuery(api.geo.showbiz.viewerChat, { channelNumber });
  const postViewerChat = useMutation(api.geo.showbiz.postViewerChat);

  const [tab, setTab] = useState<Tab>('live');
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [camMode, setCamMode] = useState<'sims' | 'map'>('sims');
  const [showPipMap, setShowPipMap] = useState(true);
  const [autoDirector, setAutoDirector] = useState(false);
  const [audioOn, setAudioOn] = useState(false);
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
  }, [channelNumber]);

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
  const weather = payload?.weather ?? null;
  const stateDoc = payload?.state ?? null;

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

  const ambientParams = useMemo(() => {
    const isRaining = Boolean(weather?.isRaining);
    const daylightLevel =
      nowMin >= 360 && nowMin < 470
        ? 0.55
        : nowMin >= 470 && nowMin < 990
          ? isRaining
            ? 0.7
            : 1
          : nowMin >= 990 && nowMin < 1140
            ? 0.45
            : 0;
    const isDaylight = weather ? weather.isDaylight && daylightLevel > 0.25 : daylightLevel > 0.25;
    const kind = resolveAmbientKind(status, hub?.places);
    return {
      kind,
      isRaining,
      isDaylight,
      daylightLevel,
      windMph: weather?.windMph ?? 5,
      isAsleep: vitals?.mood.toLowerCase() === 'asleep',
    };
  }, [status, hub?.places, weather, nowMin, vitals?.mood]);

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
      }
      return !prev;
    });
  }
  toggleAudioRef.current = toggleAudio;

  // Web Speech TTS Broadcast Audio when enabled.
  useEffect(() => {
    if (!audioOn || !resident || !vitals || typeof window === 'undefined' || !('speechSynthesis' in window)) {
      return;
    }
    const latestChat = payload?.chats?.[0];
    const latestLine = latestChat?.transcript?.[latestChat.transcript.length - 1];
    const utteranceText =
      latestChat && Date.now() - (latestChat.createdAt ?? 0) < 120_000 && latestLine
        ? `${latestLine.speaker} says: ${lineOrText(latestLine.text)}`
        : vitals.thought;

    function lineOrText(t: string) {
      return t;
    }

    const sig = `${resident.channelNumber}:${utteranceText}`;
    if (!utteranceText || lastSpokenRef.current === sig) return;
    lastSpokenRef.current = sig;

    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(utteranceText);
      u.volume = 0.78;
      u.rate = 0.96 + (resident.idx % 5) * 0.03;
      u.pitch = 0.85 + (resident.idx % 7) * 0.05;
      window.speechSynthesis.speak(u);
    } catch {
      /* ignore browser speech block */
    }
  }, [audioOn, resident, vitals, payload?.chats]);

  useEffect(() => {
    return () => {
      ambientRef.current?.dispose();
      ambientRef.current = null;
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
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
    if (!channels.length) return;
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

  return (
    <div className={`tv-shell${theater ? ' tv-theater' : ''}`}>
      {/* Main Broadcast Stage + Companion Drawer */}
      <div className={`tv-stage-grid${drawerOpen ? '' : ' tv-stage-full'}`}>
        <div className={`tv-viewport${swapping ? ' tv-channel-swap' : ''}${overlays.action ? '' : ' tv-ov-action-off'}`}>
          {/* Now-playing topline over the video (part of the ONE nav: identity lives here) */}
          {overlays.nowplaying ? (
            <div className="tv-video-topline">
              <span className="onair mono">
                <span className="rec-dot" /> ON AIR
              </span>
              <span className="np-ch mono">{formatCh(resident.channelNumber)}</span>
              <span className="np-name">{resident.name}</span>
              <span className="np-show">
                {resident.showTitle ?? resident.role} · {hub.name}, {hub.state}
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
            <span className="meta-chip mono">
              <span className="live-dot" /> LIVE {uptimeLabel}
            </span>
            <span className="meta-chip mono">👁 {viewerCounts?.viewers ?? '…'}</span>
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
            <div key={`bumper-${bumperKey}`} className="tv-bumper-overlay" aria-hidden="true">
              <div className="bumper-brand mono">AI TOWN · CAROLINAS</div>
              <div className="bumper-ch mono">
                {formatCh(resident.channelNumber)} · {hub.name.toUpperCase()}
              </div>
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
              />
            </div>
          ) : (
            <MapCanvas
              hubs={hubs}
              hub={hub}
              residents={payload.neighbors}
              minute={minute}
              selectedIdx={resident.idx}
              weather={weather}
              followMode
              activeKeys={activeKeys}
              onSelectHub={() => {}}
              onSelectAgent={(idx) => {
                const found = payload.neighbors.find((n) => n.idx === idx);
                if (found) onTuneChannel(found.channelNumber);
              }}
            />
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
                  <MapCanvas
                    hubs={hubs}
                    hub={hub}
                    residents={payload.neighbors}
                    minute={minute}
                    selectedIdx={resident.idx}
                    weather={weather}
                    followMode
                    activeKeys={activeKeys}
                    onSelectHub={() => {}}
                    onSelectAgent={(idx) => {
                      const found = payload.neighbors.find((n) => n.idx === idx);
                      if (found) onTuneChannel(found.channelNumber);
                    }}
                  />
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

        {/* Consolidated Sticky Bottom Channel & Resident Card — click to toggle side panel */}
        {overlays.chyron ? (() => {
          const liveEvent = payload.events.find((e) => !/season\s+recap|s\d+\s*[·\-]\s*e\d+/i.test(e.title)) ?? null;
          return (
            <button
              type="button"
              className={`tv-sticky-card${swapping ? ' tv-chyron-pop' : ''}${drawerOpen ? ' is-open' : ''}`}
              onClick={() => setDrawerOpen((v) => !v)}
              aria-expanded={drawerOpen}
              title={drawerOpen ? 'Close companion side panel' : 'Click to open Live, Mind & Dossier side panel'}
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
                  </span>
                  <span className="town">
                    {hub.name}, {hub.state}
                  </span>
                  <span className="tv-mood-badge">{vitals.mood}</span>
                  {previewLabel ? <span className="tv-preview-badge mono">🧪 {previewLabel}</span> : null}
                </div>
                <div className="tv-sticky-sub">
                  <span className="loc">
                    {sceneIcon} {whereText}
                  </span>
                  <span className="sep">·</span>
                  <span className="act">
                    <span className="live-word">RIGHT NOW:</span> {vitals.activity}
                  </span>
                  {liveEvent ? <span className="ev">⚡ {liveEvent.title}</span> : null}
                </div>
              </div>
              <span className="tv-sticky-cta mono">
                {drawerOpen ? 'Close ✕' : 'Details ▸'}
              </span>
            </button>
          );
        })() : null}

        {/* Right Companion Drawer — collapsible, starts collapsed */}
        {drawerOpen ? (
        <aside className="tv-drawer">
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
              ▶
            </button>
          </div>

          <div className="geo-panel-scroll">
            {showAdmin ? (
              <AdminPanel resident={resident} hub={hub} onClose={() => setShowAdmin(false)} />
            ) : tab === 'live' ? (
              <div>
                <div className="geo-kicker">live vitals & needs</div>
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

                {resident.currentGoal ? (
                  <div className="geo-status" style={{ marginTop: 12 }}>
                    <div className="geo-kicker">current life goal</div>
                    <div style={{ marginTop: 4 }}>{resident.currentGoal}</div>
                  </div>
                ) : null}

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

                <div className="geo-section-title">today&apos;s schedule</div>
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
                ) : (
                  <div className="geo-empty" style={{ marginTop: 8 }}>
                    Waiting for {firstName}&apos;s next post, text, or diary note…
                  </div>
                )}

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

                    <div className="geo-section-title">private secret</div>
                    <div className="geo-empty" style={{ borderStyle: 'solid', color: '#eae8e3' }}>
                      🤫 {resident.persona.characterfile.secrets[0] ?? 'Keeps a quiet journal.'}
                    </div>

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
        ) : null}
      </div>
      {profileCardOpen ? (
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
          localTime={formatTownTime(minute)}
          weather={weather ? `${Math.round(weather.tempF)}°F ${weather.condition}` : null}
          onClose={() => setProfileCardOpen(false)}
        />
      ) : null}
    </div>
  );
}
