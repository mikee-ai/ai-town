import './geo.css';
import './juice.css';
import { Component, lazy, Suspense, type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery } from 'convex/react';
import { makeFunctionReference } from 'convex/server';
import { api } from '../../convex/_generated/api';
import { formatTownTime, minuteOfDay, statusAt, dayOf, townDate, MINUTES_PER_DAY } from '../../convex/geo/geometry';
import NetworkTicker from './NetworkTicker';
import SponsoredCard from './SponsoredCard';
import { useSponsorship, type Sponsorship } from './useSponsorship';
import TvChannelView from './TvChannelView';
import { formatCh, type HubSummary, type ViewMode } from './types';

const AdminConsole = lazy(() => import('./AdminConsole'));
const TownForum = lazy(() => import('./TownForum'));
const WebApp = lazy(() => import('./WebApp'));
const ChannelGuide = lazy(() => import('./ChannelGuide'));
const MapCanvas = lazy(() => import('./MapCanvas'));
const MultiCamView = lazy(() => import('./MultiCamView'));
const ResidentPanel = lazy(() => import('./ResidentPanel'));
const RecapsPanel = lazy(() => import('./RecapsPanel'));
const TownPanel = lazy(() => import('./TownPanel'));
const AdsPanel = lazy(() => import('./AdsPanel'));

const hubsQueryRef = makeFunctionReference<'query', Record<string, never>, HubSummary[]>('geo/queries:hubs');

function readInitialUrl(): { mode: ViewMode; ch: number; town: string | null } {
  if (typeof window === 'undefined') return { mode: 'tv', ch: 1, town: null };
  const sp = new URLSearchParams(window.location.search);
  const pathIsAdmin =
    window.location.pathname === '/admin' || window.location.pathname.startsWith('/admin/');
  const pathIsForum =
    window.location.pathname === '/forum' || window.location.pathname.startsWith('/forum/');
  const rawMode = sp.get('mode');
  const mode: ViewMode = pathIsAdmin
    ? 'admin'
    : pathIsForum || rawMode === 'forum'
      ? 'forum'
      : rawMode === 'admin' ||
          rawMode === 'multicam' ||
          rawMode === 'guide' ||
          rawMode === 'map' ||
          rawMode === 'web' ||
          rawMode === 'ads' ||
          rawMode === 'tv'
        ? rawMode
        : 'tv';
  const ch = Math.max(1, Math.min(1620, Number(sp.get('ch')) || 1));
  const town = sp.get('town') || null;
  return { mode, ch, town };
}

type PreviewClock = { minuteOfDay: number | null; day: number | null };

/**
 * QA-only visual clock override: `?minute=<0-1439>` (minute of day) and optional
 * `?day=<n>` (absolute town day). Display only — real town time still drives
 * tuneIn heartbeats and every mutation; nothing here is ever sent to the backend.
 */
function readPreviewClock(): PreviewClock {
  if (typeof window === 'undefined') return { minuteOfDay: null, day: null };
  const sp = new URLSearchParams(window.location.search);
  const rawMin = sp.get('minute');
  const rawDay = sp.get('day');
  const min = rawMin == null || rawMin.trim() === '' ? NaN : Number(rawMin);
  const day = rawDay == null || rawDay.trim() === '' ? NaN : Number(rawDay);
  return {
    minuteOfDay:
      Number.isFinite(min) && min >= 0 && min < MINUTES_PER_DAY ? Math.floor(min) : null,
    day: Number.isFinite(day) && day >= 0 ? Math.floor(day) : null,
  };
}

/** 24h wall label for the preview chip, e.g. 09:20 (matches the ?minute input). */
function formatPreviewClock(simMin: number) {
  const m = minuteOfDay(simMin);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(Math.floor(m % 60)).padStart(2, '0')}`;
}

class AppBoundary extends Component<{ children: ReactNode }, { err: string | null }> {
  state = { err: null as string | null };
  static getDerivedStateFromError(e: unknown) {
    return { err: e instanceof Error ? e.message : String(e) };
  }
  render() {
    if (this.state.err) {
      return (
        <div className="geo-app">
          <div className="tv-loading">
            <div className="tv-loading-card">
              <span>Stream hiccup: {this.state.err}</span>
              <button className="geo-btn active" onClick={() => window.location.reload()}>
                Reload
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function GeoApp() {
  return (
    <AppBoundary>
      <GeoAppInner />
    </AppBoundary>
  );
}

function GeoAppInner() {
  const initial = useMemo(() => readInitialUrl(), []);
  const [mode, setMode] = useState<ViewMode>(initial.mode);
  const [showRecaps, setShowRecaps] = useState(false);
  const [channel, setChannel] = useState<number>(initial.ch);
  const [slug, setSlug] = useState<string | null>(initial.town);
  const [selected, setSelected] = useState<number | null>(null);
  const [autoPickedInitial, setAutoPickedInitial] = useState(
    typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('ch'),
  );
  const [tvNowPlaying, setTvNowPlaying] = useState<{
    channelNumber: number;
    name: string;
    showTitle?: string;
    role: string;
    hubSlug: string;
    hubName: string;
    weather: { tempF: number; condition: string; isRaining: boolean; isDaylight: boolean } | null;
  } | null>(null);

  const needDirectory =
    mode !== 'web' &&
    mode !== 'forum' &&
    (mode === 'guide' || mode === 'multicam' || (!autoPickedInitial && mode !== 'admin'));
  const needHubs = (mode !== 'tv' && mode !== 'admin' && mode !== 'web') || showRecaps;

  const hubsQ = useQuery(hubsQueryRef, needHubs ? {} : 'skip');
  const stats = useQuery(api.geo.queries.stats, mode === 'map' ? {} : 'skip');
  const clock = useQuery(api.geo.sim.clock);
  // Split 1,620-channel directory into 4 indexed parallel chunks (~90ms each, never hits Convex 1s cap)
  // and only subscribe when Guide/Multi-Cam or initial auto-pick actually needs the full directory.
  const chunk1 = useQuery(api.geo.queries.channelsChunk, needDirectory ? { start: 1, end: 405 } : 'skip');
  const chunk2 = useQuery(api.geo.queries.channelsChunk, needDirectory ? { start: 406, end: 810 } : 'skip');
  const chunk3 = useQuery(api.geo.queries.channelsChunk, needDirectory ? { start: 811, end: 1215 } : 'skip');
  const chunk4 = useQuery(api.geo.queries.channelsChunk, needDirectory ? { start: 1216, end: 1620 } : 'skip');
  const chMeta = useQuery(
    api.geo.queries.channelMeta,
    needDirectory ? { includeStates: mode === 'guide' } : 'skip',
  );
  const directory = useMemo(() => {
    if (!chunk1 && !chunk2 && !chunk3 && !chunk4 && !chMeta) return undefined;
    return {
      channels: [
        ...(chunk1 ?? []),
        ...(chunk2 ?? []),
        ...(chunk3 ?? []),
        ...(chunk4 ?? []),
      ],
      states: chMeta?.states ?? [],
      weatherBySlug: chMeta?.weatherBySlug ?? {},
      activeKeys: chMeta?.activeKeys ?? [],
    };
  }, [chunk1, chunk2, chunk3, chunk4, chMeta]);
  const netFeed = useQuery(api.geo.queries.networkFeed, mode !== 'admin' ? {} : 'skip');

  const [pinnedChannels, setPinnedChannels] = useState<number[]>(() => {
    try {
      const saved = localStorage.getItem('aitown_pinned_channels');
      const parsed = saved ? (JSON.parse(saved) as number[]) : [];
      return Array.isArray(parsed) && parsed.length ? parsed : [1, 115, 442, 881];
    } catch {
      return [1, 115, 442, 881];
    }
  });

  const hubQ = useQuery(api.geo.queries.hub, mode === 'map' && slug ? { slug } : 'skip');
  const chatsQ = useQuery(api.geo.queries.recentChats, mode === 'map' && slug ? { slug, limit: 8 } : 'skip');
  // ONE-nav consolidation: header carries the per-channel identity + live chips.
  const headerViewers = useQuery(api.geo.viewers.channelViewers, mode === 'tv' ? { channelNumber: channel } : 'skip');
  const currentEntry = useMemo(() => {
    const fromDir = directory?.channels?.find((c) => c.channelNumber === channel);
    if (fromDir) return fromDir;
    if (tvNowPlaying && tvNowPlaying.channelNumber === channel) return tvNowPlaying;
    return null;
  }, [directory, channel, tvNowPlaying]);
  const headerWeather = useMemo(() => {
    if (tvNowPlaying && tvNowPlaying.channelNumber === channel && tvNowPlaying.weather) {
      return tvNowPlaying.weather;
    }
    const fromDir = directory?.channels?.find((c) => c.channelNumber === channel);
    return fromDir ? directory?.weatherBySlug?.[fromDir.hubSlug] ?? null : null;
  }, [tvNowPlaying, channel, directory]);
  const handleNowPlaying = useCallback(
    (info: {
      channelNumber: number;
      name: string;
      showTitle?: string;
      role: string;
      hubSlug: string;
      hubName: string;
      weather: { tempF: number; condition: string; isRaining: boolean; isDaylight: boolean } | null;
    }) => {
      setTvNowPlaying((prev) =>
        prev && prev.channelNumber === info.channelNumber && prev.name === info.name && prev.weather?.tempF === info.weather?.tempF
          ? prev
          : info,
      );
    },
    [],
  );
  const [navChDraft, setNavChDraft] = useState(String(initial.ch));
  useEffect(() => setNavChDraft(String(channel)), [channel]);

  // `minute` is always REAL town time; the ?minute/?day preview below only overrides
  // what is rendered (minuteOfDay/statusAt/computeSkyState), never this value.
  const [minute, setMinute] = useState(7 * 60 + 30);
  useEffect(() => {
    if (!clock) return;
    const base = clock.minute;
    const started = Date.now();
    const tick = () => {
      const realMinutes = (Date.now() - started) / 60_000;
      if (clock.mode === 'realtime') setMinute(base + realMinutes);
      else if (clock.paused) setMinute(clock.anchorMinute);
      else setMinute(base + realMinutes * clock.speed);
    };
    tick();
    const id = window.setInterval(tick, 1000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [clock]);

  // QA preview clock (?minute / ?day): a VISUAL override only. `minute` above stays
  // real town time, so tuneIn heartbeats and mutations never see the override.
  const previewClock = useMemo(() => readPreviewClock(), []);
  const previewActive = previewClock.minuteOfDay != null || previewClock.day != null;
  const viewMinute = useMemo(() => {
    if (!previewActive) return null;
    const anchor = clock?.minute ?? minute;
    const day = previewClock.day ?? dayOf(anchor);
    const mod = previewClock.minuteOfDay ?? minuteOfDay(anchor);
    return day * MINUTES_PER_DAY + mod;
  }, [previewActive, previewClock, clock?.minute, minute]);
  const shownMinute = viewMinute ?? minute;
  const previewLabel =
    viewMinute != null
      ? `PREVIEW ${formatPreviewClock(viewMinute)}${previewClock.day != null ? ` · DAY ${dayOf(viewMinute)}` : ''}`
      : null;

  // If user landed with no explicit ?ch=, auto-tune to a live active/talking channel!
  useEffect(() => {
    if (autoPickedInitial || !directory?.channels?.length) return;
    setAutoPickedInitial(true);
    const activeSet = new Set(directory.activeKeys);
    const m = minuteOfDay(shownMinute);
    const d = dayOf(shownMinute);
    const hit =
      directory.channels.find((c) => activeSet.has(`${c.hubSlug}:${c.idx}`)) ??
      directory.channels.find((c) => statusAt(c as never, m, d).state !== 'home') ??
      directory.channels[0];
    if (hit) setChannel(hit.channelNumber);
  }, [autoPickedInitial, directory, shownMinute]);

  // Keep URL cleanly shareable for any channel or view mode.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onAdminPath =
      window.location.pathname === '/admin' || window.location.pathname.startsWith('/admin/');
    const sp = new URLSearchParams();
    if (mode === 'admin') {
      if (!onAdminPath) sp.set('mode', 'admin');
      sp.set('ch', String(channel));
      const qs = sp.toString();
      window.history.replaceState(null, '', `${onAdminPath ? '/admin' : ''}${qs ? `?${qs}` : ''}`);
      return;
    }
    if (mode === 'forum') {
      window.history.replaceState(null, '', '/forum');
      return;
    }
    sp.set('mode', mode);
    if (mode === 'tv') sp.set('ch', String(channel));
    if (mode === 'map' && slug) sp.set('town', slug);
    // In-world web: the open publication is part of the shareable URL.
    if (mode === 'web') {
      const site = new URLSearchParams(window.location.search).get('site');
      if (site) sp.set('site', site);
    }
    // I3: keep the visual override shareable/reloadable on every nav.
    if (previewClock.minuteOfDay != null) sp.set('minute', String(previewClock.minuteOfDay));
    if (previewClock.day != null) sp.set('day', String(previewClock.day));
    if (new URLSearchParams(window.location.search).get('perf') === '1') sp.set('perf', '1');
    // Keep the renderer switch: dropping it made ?engine=legacy unreachable (the URL rewrite
    // ran before SimsStage read the param), so the legacy WebGL2 path could not be opened.
    if (new URLSearchParams(window.location.search).get('engine') === 'legacy') sp.set('engine', 'legacy');
    window.history.replaceState(null, '', `/?${sp.toString()}`);
  }, [mode, channel, slug, previewClock]);

  function togglePin(ch: number) {
    setPinnedChannels((prev) => {
      const next = prev.includes(ch) ? prev.filter((x) => x !== ch) : [...prev, ch].slice(-12);
      try {
        localStorage.setItem('aitown_pinned_channels', JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  }

  function tuneToChannel(ch: number) {
    setChannel(ch);
    setMode('tv');
  }

  const hubs: HubSummary[] = useMemo(() => (hubsQ ?? []) as unknown as HubSummary[], [hubsQ]);
  // The ticker carries one paid line for the town on screen, so an Asheville
  // sponsor is not shown to a Boone viewer.
  const tickerHubSlug =
    (currentEntry as { hubSlug?: string } | null)?.hubSlug ?? hubs[0]?.slug ?? '';
  const tickerSponsor = useSponsorship('ticker', tickerHubSlug, { enabled: mode !== 'admin' });
  // The sponsored feed post rides the map's network feed, so it only previews
  // while that feed is on screen.
  const feedSponsor = useSponsorship('feed_post', tickerHubSlug, {
    enabled: mode === 'map' && !slug && Boolean(tickerHubSlug),
  });
  const activeKeys = useMemo(() => new Set(directory?.activeKeys ?? []), [directory?.activeKeys]);
  const hub = hubQ?.hub ?? null;
  const residents = hubQ?.residents ?? [];
  const resident = selected != null ? residents.find((r) => r.idx === selected) ?? null : null;
  const timeLabel = formatTownTime(minuteOfDay(shownMinute));
  const shownDate = previewActive && previewClock.day != null ? townDate(dayOf(shownMinute)) : clock?.date;
  const dateLabel = shownDate ? `${shownDate.label} · ${shownDate.short}` : '';

  function surfRandomHeader() {
    const list = directory?.channels;
    if (!list?.length) {
      const next = ((channel + 37) % 1620) + 1;
      tuneToChannel(next);
      return;
    }
    const m = minuteOfDay(shownMinute);
    const d = dayOf(shownMinute);
    const hot = list.filter(
      (c) => activeKeys.has(`${c.hubSlug}:${c.idx}`) || statusAt(c as never, m, d).state !== 'home',
    );
    const pool = hot.length > 4 ? hot : list;
    const pick = pool[Math.floor(Math.random() * pool.length)];
    if (pick) tuneToChannel(pick.channelNumber);
  }

  return (
    <div className={`geo-app geo-mode-${mode}`}>
      <header className="geo-header geo-header-one">
        <div className="geo-brand">
          <h1 className="serif">
            <span className="dot" />
            AI Town TV
            <span style={{ color: 'var(--muted)', fontWeight: 400 }}> · Carolinas</span>
          </h1>
        </div>

        {/* Channel cluster — the tuner lives in the ONE nav. */}
        <div className="geo-navch">
          <button
            type="button"
            className="geo-btn"
            onClick={() => tuneToChannel(channel <= 1 ? 1620 : channel - 1)}
            title="Previous channel (←)"
            aria-label="Previous channel"
          >
            ◀
          </button>
          <form
            className="tv-ch-jump"
            onSubmit={(e) => {
              e.preventDefault();
              const n = Number(navChDraft.replace(/[^\d]/g, ''));
              if (n >= 1 && n <= 1620) tuneToChannel(n);
              if (document.activeElement instanceof HTMLElement) {
                document.activeElement.blur();
              }
            }}
          >
            <span className="mono">CH</span>
            <input
              className="mono"
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              enterKeyHint="go"
              autoComplete="off"
              autoCorrect="off"
              value={navChDraft}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => setNavChDraft(e.target.value)}
              aria-label="Channel number"
            />
          </form>
          <button
            type="button"
            className="geo-btn"
            onClick={() => tuneToChannel(channel >= 1620 ? 1 : channel + 1)}
            title="Next channel (→)"
            aria-label="Next channel"
          >
            ▶
          </button>
          <button
            type="button"
            className="geo-btn geo-surf-mobile"
            onClick={surfRandomHeader}
            title="Surf to random live channel"
            aria-label="Random live channel"
          >
            🔀
          </button>
        </div>

        {/* Now playing (TV mode): who is on this cam. */}
        {mode === 'tv' && currentEntry ? (
          <div className="geo-np">
            <b>{currentEntry.name}</b>
            <span className="muted">
              {currentEntry.showTitle ?? currentEntry.role} · {currentEntry.hubName}
            </span>
          </div>
        ) : null}

        {/* View tabs — the ONE nav row. */}
        <nav className="geo-tabs" aria-label="View mode">
          {(
            [
              ['tv', `📺 TV`],
              ['multicam', '🎛️ Multi-Cam'],
              ['guide', '🗂️ Guide'],
              ['map', '🗺️ Map'],
              ['web', '🌐 Web'],
              ['forum', '🏘️ Forum'],
              ['ads', '📣 Ads'],
            ] as [ViewMode, string][]
          ).map(([k, lbl]) => (
            <button
              key={k}
              className={`geo-btn${mode === k ? ' active' : ''}`}
              onClick={() => setMode(k)}
            >
              {lbl}
            </button>
          ))}
          <button
            className={`geo-btn${showRecaps ? ' active' : ''}`}
            onClick={() => setShowRecaps((s) => !s)}
            title="Season recaps (catch-up)"
          >
            🎞️ Recaps
          </button>
          {mode === 'admin' ||
          (typeof window !== 'undefined' && Boolean(localStorage.getItem('aitown_admin_token'))) ? (
            <button
              className={`geo-btn${mode === 'admin' ? ' active' : ''}`}
              onClick={() => setMode('admin')}
              title="Operator eSIM & Gmail Vault"
            >
              Vault
            </button>
          ) : null}
        </nav>

        <div className="geo-right">
          {previewLabel ? (
            <div
              className="tv-wx-pill tv-preview-chip mono"
              title={`Visual preview only — live town time is ${formatTownTime(minuteOfDay(minute))}. Watching and mutations still use real time.`}
            >
              <span>🧪</span>
              <span>{previewLabel}</span>
            </div>
          ) : null}
          {mode === 'tv' && headerViewers ? (
            <div className="tv-wx-pill tv-viewers-chip" title="Live viewers on this cam">
              <span>👁️</span>
              <span>
                <b className="mono">{headerViewers.viewers}</b> watching
              </span>
            </div>
          ) : null}
          {headerWeather ? (
            <div className="tv-wx-pill" title="Live weather at this town">
              <span>{headerWeather.isRaining ? '🌧️' : headerWeather.isDaylight ? '☀️' : '🌙'}</span>
              <span>
                {Math.round(headerWeather.tempF)}°F · {headerWeather.condition}
              </span>
            </div>
          ) : null}
          <div
            className="geo-now"
            title="Real local time in the Carolinas (Eastern) — the town runs on this clock"
          >
            <span className="time mono">
              {timeLabel}
              <span className="tz">ET</span>
            </span>
            <span className="date">{dateLabel}</span>
          </div>
        </div>
      </header>

      <div className="tv-body">
        {mode === 'tv' ? (
          <TvChannelView
            channelNumber={channel}
            channels={directory?.channels ?? []}
            hubs={hubs}
            minute={shownMinute}
            previewLabel={previewLabel}
            pinnedChannels={pinnedChannels}
            activeKeys={activeKeys}
            onTuneChannel={tuneToChannel}
            onTogglePin={togglePin}
            onNowPlaying={handleNowPlaying}
            onOpenTownMap={(s, idx) => {
              setSlug(s);
              setSelected(idx);
              setMode('map');
            }}
          />
        ) : (
          <Suspense fallback={<div className="tv-loading"><div className="tv-loading-card">Loading view…</div></div>}>
            {mode === 'multicam' ? (
              <MultiCamView
                channels={directory?.channels ?? []}
                hubs={hubs}
                minute={shownMinute}
                pinnedChannels={pinnedChannels}
                activeKeys={activeKeys}
                onTuneChannel={tuneToChannel}
                onTogglePin={togglePin}
              />
            ) : mode === 'guide' ? (
              <ChannelGuide
                directory={directory}
                hubs={hubs}
                minute={shownMinute}
                pinnedChannels={pinnedChannels}
                onTuneChannel={tuneToChannel}
                onTogglePin={togglePin}
              />
            ) : mode === 'admin' ? (
              <AdminConsole
                initialChannel={channel}
                onSelectChannel={(ch) => setChannel(ch)}
                onTuneChannel={tuneToChannel}
                onExit={() => setMode('tv')}
              />
            ) : mode === 'web' ? (
              <WebApp />
            ) : mode === 'forum' ? (
              <TownForum hubs={hubs} />
            ) : mode === 'ads' ? (
              <AdsPanel />
            ) : (
              <div className="geo-main">
                <aside className="geo-rail">
                  <div className="geo-rail-head">
                    <span>{hubs.length || 15} towns · the Carolinas</span>
                    {slug ? (
                      <button
                        className="geo-btn"
                        style={{ padding: '2px 7px' }}
                        onClick={() => {
                          setSlug(null);
                          setSelected(null);
                        }}
                      >
                        map
                      </button>
                    ) : null}
                  </div>
                  <div className="geo-hub-list">
                    {hubs.map((h) => (
                      <button
                        key={h.slug}
                        className={`geo-hub${slug === h.slug ? ' selected' : ''}`}
                        onClick={() => {
                          setSlug(h.slug);
                          setSelected(null);
                        }}
                      >
                        <div className="n">
                          {h.name}
                          <span className="count">{h.agentCount}</span>
                        </div>
                        <div className="s">
                          {h.city}, {h.state} · {h.placeCount} places
                          {h.weather ? ` · ${Math.round(h.weather.tempF)}°F` : ''}
                        </div>
                      </button>
                    ))}
                    {!hubs.length ? (
                      <div className="geo-empty" style={{ margin: 8 }}>
                        Connecting to the town…
                      </div>
                    ) : null}
                  </div>
                </aside>

                <MapCanvas
                  hubs={hubs}
                  hub={hub}
                  residents={residents}
                  minute={shownMinute}
                  selectedIdx={selected}
                  weather={hubQ?.weather ?? null}
                  activeKeys={activeKeys}
                  onSelectHub={(s) => {
                    setSlug(s);
                    setSelected(null);
                  }}
                  onSelectAgent={(idx) => setSelected(idx)}
                />

                <aside className="geo-panel">
                  <div className="geo-panel-scroll">
                    {resident && hub ? (
                      <ResidentPanel
                        resident={resident}
                        hub={hub}
                        minute={shownMinute}
                        onClose={() => setSelected(null)}
                        onWatchChannel={tuneToChannel}
                      />
                    ) : hub ? (
                      <TownPanel
                        hub={hub}
                        residents={residents}
                        minute={shownMinute}
                        chats={(chatsQ ?? []) as never}
                        weather={hubQ?.weather ?? null}
                        events={hubQ?.events ?? []}
                        onPick={(idx) => setSelected(idx)}
                        onWatchChannel={tuneToChannel}
                        loadingChats={chatsQ === undefined}
                      />
                    ) : (
                      <Overview
                        stats={stats}
                        live={netFeed?.chats ?? []}
                        posts={netFeed?.posts ?? []}
                        feedSponsor={feedSponsor}
                        onPick={(s) => setSlug(s)}
                        onTuneChannel={tuneToChannel}
                      />
                    )}
                  </div>
                </aside>
              </div>
            )}
          </Suspense>
        )}
      </div>

      {showRecaps ? (
        <Suspense fallback={null}>
          <RecapsPanel
            hubs={hubs}
            onClose={() => setShowRecaps(false)}
            onTuneChannel={(ch) => {
              setShowRecaps(false);
              tuneToChannel(ch);
            }}
          />
        </Suspense>
      ) : null}

      {mode !== 'admin' && netFeed ? (
        <NetworkTicker
          sponsor={tickerSponsor}
          chats={netFeed.chats ?? []}
          posts={netFeed.posts ?? []}
          events={netFeed.events ?? []}
          weather={netFeed.weather ?? []}
          localFeeds={netFeed.localFeeds ?? []}
          channels={directory?.channels ?? []}
          onTuneChannel={tuneToChannel}
        />
      ) : null}

      <footer className="geo-footer" />
    </div>
  );
}

function Overview({
  stats,
  live,
  posts,
  feedSponsor,
  onPick,
  onTuneChannel,
}: {
  stats?: { hubs: number; residents: number; places: number; chats: number; meters: number; posts?: number };
  feedSponsor: Sponsorship | null;
  live: {
    _id?: string;
    hubName: string;
    placeName: string;
    names: string[];
    transcript: { speaker: string; text: string }[];
    simMinute: number;
  }[];
  posts: {
    _id: string;
    channelNumber: number;
    authorName: string;
    hubName: string;
    kind: string;
    text: string;
    simMinute: number;
  }[];
  onPick: (slug: string | null) => void;
  onTuneChannel: (ch: number) => void;
}) {
  return (
    <div>
      <div className="geo-kicker">a live simulation of the Carolinas</div>
      <h2 className="geo-h2 serif">15 towns, 1,620 channels.</h2>
      <div className="geo-tiles">
        <div className="geo-tile">
          <b>{(stats?.residents ?? 0).toLocaleString()}</b>
          <span>channels</span>
        </div>
        <div className="geo-tile">
          <b>{stats?.places ?? 0}</b>
          <span>osm places</span>
        </div>
        <div className="geo-tile">
          <b>{((stats?.meters ?? 0) / 1000).toFixed(0)} km</b>
          <span>of real walks</span>
        </div>
      </div>

      <div className="geo-section-title">live across the network</div>
      {feedSponsor ? <SponsoredCard sponsor={feedSponsor} variant="feed" /> : null}
      {posts.slice(0, 4).map((p) => (
        <button
          key={p._id}
          className="geo-chat"
          style={{ width: '100%', textAlign: 'left', cursor: 'pointer' }}
          onClick={() => onTuneChannel(p.channelNumber)}
        >
          <div className="who">
            <span>
              <b>{p.authorName}</b> · {formatCh(p.channelNumber)} · {p.hubName}
            </span>
            <span>{formatTownTime(minuteOfDay(p.simMinute))}</span>
          </div>
          <div className="geo-line">{p.text}</div>
        </button>
      ))}

      <div className="geo-section-title">heard across the Carolinas</div>
      {live.length ? (
        live.map((c) => (
          <div className="geo-chat" key={c._id ?? `${c.hubName}-${c.simMinute}`}>
            <div className="who">
              <span>
                <b>{c.names.join(' & ')}</b> · {c.placeName}, {c.hubName}
              </span>
              <span>{formatTownTime(minuteOfDay(c.simMinute))}</span>
            </div>
            {c.transcript.slice(0, 2).map((line, i) => (
              <div className="geo-line" key={i}>
                <span className="sp">{line.speaker}</span>
                {line.text}
              </div>
            ))}
          </div>
        ))
      ) : (
        <div className="geo-empty">
          No conversations yet — choose a town on the left or switch to Live TV above.
        </div>
      )}
    </div>
  );
}
