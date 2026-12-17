import { useQuery } from 'convex/react';
import { makeFunctionReference } from 'convex/server';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  dayOf,
  dayScheduleFor,
  effectiveVitals,
  formatTownTime,
  minuteOfDay,
  statusAt,
} from '../../convex/geo/geometry';
import { seasonForHub, venueOpenAt } from './environment';
import { fallbackEpisodeTitle } from './episodeFallback';
import FaceImage from './FaceImage';
import { shapeFor } from '../../convex/geo/lifeShapes';
import { sunriseMinute, sunsetMinute } from './stage3d/solar';
import { formatCh, type ChannelsDirectory, type HubSummary } from './types';

type Props = {
  directory: ChannelsDirectory | undefined;
  hubs: HubSummary[];
  minute: number;
  pinnedChannels: number[];
  onTuneChannel: (ch: number) => void;
  onTogglePin: (ch: number) => void;
};

type StatusFilter = 'all' | 'hot' | 'walking' | 'out' | 'home';
type PlaceCategory =
  | 'all'
  | 'cafes'
  | 'landmarks'
  | 'markets'
  | 'dining'
  | 'culture'
  | 'civic'
  | 'wellness';

const PLACE_CATEGORY_KINDS: Record<Exclude<PlaceCategory, 'all'>, Set<string>> = {
  cafes: new Set(['cafe', 'bakery']),
  landmarks: new Set(['church', 'park', 'museum', 'attraction', 'library']),
  markets: new Set(['market', 'grocery', 'shop', 'bookstore']),
  dining: new Set(['restaurant', 'bar', 'hotel']),
  culture: new Set(['library', 'museum', 'culture', 'bookstore']),
  civic: new Set(['office', 'community', 'school', 'church']),
  wellness: new Set(['gym', 'park', 'health']),
};

const INITIAL_BATCH = 24;
const SCROLL_BATCH = 24;

export default function ChannelGuide({
  directory,
  hubs,
  minute,
  pinnedChannels,
  onTuneChannel,
  onTogglePin,
}: Props) {
  const [search, setSearch] = useState('');
  const [townFilter, setTownFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [archetypeFilter, setArchetypeFilter] = useState<string>('all');
  const [placeCategory, setPlaceCategory] = useState<PlaceCategory>('all');
  const [venueFilter, setVenueFilter] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState(INITIAL_BATCH);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  // Livestream-UX: ♥ Following filter (persisted in localStorage by TvChannelView).
  const [followOnly, setFollowOnly] = useState(false);
  const follows = useMemo<number[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('aitown_follows') ?? '[]') as number[];
    } catch {
      return [];
    }
  }, [directory?.channels.length]);

  // C2 trending strip.
  const trending = useQuery(
    makeFunctionReference<
      'query',
      Record<string, never>,
      {
        channelNumber: number;
        name: string;
        hubName: string;
        viewers: number;
        peakViewers: number;
        avatar: string;
        color: string;
      }[]
    >('geo/viewers:trending'),
    {},
  );
  const trendingByCh = useMemo(() => {
    const m = new Map<number, { viewers: number }>();
    for (const t of trending ?? []) m.set(t.channelNumber, { viewers: t.viewers });
    return m;
  }, [trending]);

  const nowMin = minuteOfDay(minute);
  // Bucket to whole minutes for the 1,620-item filter/sort pass so we don't recompute 1,620 rows every 1s tick.
  const minuteBucket = Math.floor(nowMin);
  const day = dayOf(minute);
  const townMonth = useMemo(
    () => new Date(Date.UTC(2026, 10, 2) + day * 86_400_000).getUTCMonth() + 1,
    [day],
  );
  const hubSolarBySlug = useMemo(() => {
    const m = new Map<string, { isDay: boolean; sunrise: number; sunset: number }>();
    for (const h of hubs) {
      const s = seasonForHub(h.slug, townMonth);
      const rise = sunriseMinute(s.latDeg, s.month);
      const set = sunsetMinute(s.latDeg, s.month);
      m.set(h.slug, {
        isDay: minuteBucket >= rise && minuteBucket < set,
        sunrise: rise,
        sunset: set,
      });
    }
    return m;
  }, [hubs, townMonth, minuteBucket]);

  const activeSet = useMemo(() => new Set(directory?.activeKeys ?? []), [directory?.activeKeys]);
  const stateByCh = useMemo(() => {
    const m = new Map<number, ChannelsDirectory['states'][number]>();
    for (const s of directory?.states ?? []) m.set(s.channelNumber, s);
    return m;
  }, [directory?.states]);

  const enriched = useMemo(() => {
    const list = directory?.channels ?? [];
    return list.map((c) => {
      const st = statusAt(c as never, minuteBucket, day);
      const isHot = activeSet.has(`${c.hubSlug}:${c.idx}`);
      const sched = dayScheduleFor(c, day);
      const nextStop = sched.find((s) => s.arrive > minuteBucket && s.kind !== 'home');
      const liveState = stateByCh.get(c.channelNumber);
      const activeVenueName =
        st.state === 'at' ? st.placeName : st.state === 'walking' ? st.toName : null;
      const matchedStop = activeVenueName
        ? sched.find((s) => s.placeName === activeVenueName)
        : undefined;
      const activePlaceKind = matchedStop?.kind ?? (st.state === 'home' ? 'home' : '');
      return { c, st, isHot, nextStop, liveState, activeVenueName, activePlaceKind };
    });
  }, [directory, stateByCh, minuteBucket, day, activeSet]);

  // CL4 — Bustling real venues right now (browse EPG by place).
  const bustlingVenues = useMemo(() => {
    const counts = new Map<string, { key: string; placeName: string; hubName: string; hubSlug: string; count: number; isLandmark: boolean }>();
    for (const item of enriched) {
      if (townFilter !== 'all' && item.c.hubSlug !== townFilter) continue;
      if (item.st.state !== 'at' || !item.activeVenueName) continue;
      const key = `${item.c.hubSlug}::${item.activeVenueName}`;
      const existing = counts.get(key);
      if (existing) {
        existing.count++;
      } else {
        counts.set(key, {
          key,
          placeName: item.activeVenueName,
          hubName: item.c.hubName,
          hubSlug: item.c.hubSlug,
          count: 1,
          isLandmark: PLACE_CATEGORY_KINDS.landmarks.has(item.activePlaceKind),
        });
      }
    }
    return [...counts.values()]
      .sort((a, b) => b.count - a.count || a.placeName.localeCompare(b.placeName))
      .slice(0, 10);
  }, [enriched, townFilter]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();

    return enriched.filter(({ c, st, isHot, activeVenueName, activePlaceKind }) => {
      if (followOnly && !follows.includes(c.channelNumber)) return false;
      if (townFilter !== 'all' && c.hubSlug !== townFilter) return false;
      if (archetypeFilter !== 'all' && c.archetype !== archetypeFilter) return false;
      if (placeCategory !== 'all') {
        if (!activeVenueName || !PLACE_CATEGORY_KINDS[placeCategory].has(activePlaceKind)) return false;
      }
      if (venueFilter) {
        const key = `${c.hubSlug}::${activeVenueName ?? ''}`;
        if (key !== venueFilter) return false;
      }
      if (statusFilter === 'hot' && !isHot) return false;
      if (statusFilter === 'walking' && st.state !== 'walking') return false;
      if (statusFilter === 'out' && st.state === 'home') return false;
      if (statusFilter === 'home' && st.state !== 'home') return false;

      if (q) {
        const chStr = String(c.channelNumber);
        const epTitle = fallbackEpisodeTitle(c.hubName, c, day);
        const shapeLbl = shapeFor(c.idx).label;
        const hay = `${chStr} ch${chStr} ${c.name} ${c.role} ${c.workplace} ${c.hubName} ${epTitle} ${shapeLbl} ${
          st.state === 'at' ? st.placeName : st.state === 'walking' ? st.toName : c.homeName
        }`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    enriched,
    search,
    townFilter,
    statusFilter,
    archetypeFilter,
    placeCategory,
    venueFilter,
    followOnly,
    follows,
  ]);

  // Reset scroll batch when filters change
  useEffect(() => {
    setVisibleCount(INITIAL_BATCH);
  }, [search, townFilter, statusFilter, archetypeFilter, placeCategory, venueFilter, followOnly]);

  // Clear venue chip if user switches to a different town that doesn't match
  useEffect(() => {
    if (venueFilter && townFilter !== 'all' && !venueFilter.startsWith(`${townFilter}::`)) {
      setVenueFilter(null);
    }
  }, [townFilter, venueFilter]);

  // Lazy-load next batch as user scrolls near bottom
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || visibleCount >= rows.length) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisibleCount((prev) => Math.min(rows.length, prev + SCROLL_BATCH));
        }
      },
      { rootMargin: '450px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [visibleCount, rows.length]);

  const visible = rows.slice(0, visibleCount);
  const hasMore = visibleCount < rows.length;

  return (
    <div className="epg-shell">
      <div className="epg-header">
        <div>
          <div className="geo-kicker">ai town tv network · 1,620 channels</div>
          <h2 className="geo-h2 serif" style={{ marginTop: 2 }}>
            Channel Guide (EPG)
          </h2>
        </div>

        <div className="epg-filters">
          <input
            className="epg-search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search CH#, name, job, venue…"
          />

          <select
            className="mc-select"
            value={townFilter}
            onChange={(e) => setTownFilter(e.target.value)}
          >
            <option value="all">All 15 Towns (1,620)</option>
            {hubs.map((h) => (
              <option key={h.slug} value={h.slug}>
                {h.name}, {h.state}
              </option>
            ))}
          </select>

          <select
            className="mc-select"
            value={placeCategory}
            onChange={(e) => setPlaceCategory(e.target.value as PlaceCategory)}
            aria-label="Filter by place type"
          >
            <option value="all">All Places</option>
            <option value="landmarks">✦ Landmarks & Parks</option>
            <option value="cafes">Cafes & Bakeries</option>
            <option value="markets">Markets & Shops</option>
            <option value="dining">Dining & Nightlife</option>
            <option value="culture">Libraries & Museums</option>
            <option value="civic">Workplaces & Civic</option>
            <option value="wellness">Gyms & Wellness</option>
          </select>

          <select
            className="mc-select"
            value={archetypeFilter}
            onChange={(e) => setArchetypeFilter(e.target.value)}
          >
            <option value="all">All Shifts</option>
            <option value="early_craft">Early Craft</option>
            <option value="office_day">Office Day</option>
            <option value="evening_service">Evening / Night Shift</option>
            <option value="community_roamer">Community Roamer</option>
          </select>

          <div className="epg-pills">
            {(
              [
                ['all', 'All'],
                ['hot', '💬 Live Chats'],
                ['out', '📍 Out in Town'],
                ['walking', '🚶 Walking'],
                ['home', '🏠 Home'],
              ] as [StatusFilter, string][]
            ).map(([k, lbl]) => (
              <button
                key={k}
                className={`geo-btn${statusFilter === k ? ' active' : ''}`}
                onClick={() => setStatusFilter(k)}
              >
                {lbl}
              </button>
            ))}
            <button
              className={`geo-btn tv-follow-btn${followOnly ? ' active following' : ''}`}
              onClick={() => setFollowOnly((v) => !v)}
              title={`Channels you follow (${follows.length})`}
            >
              ♥ Following ({follows.length})
            </button>
          </div>
        </div>
      </div>

      <div className="epg-meta">
        <span>
          <span className="epg-live-dot" /> Live Realtime Directory · Showing <b>{visible.length.toLocaleString()}</b> of{' '}
          <b>{rows.length.toLocaleString()}</b> channels · {formatTownTime(nowMin)}
        </span>
        {venueFilter ? (
          <button
            type="button"
            className="geo-btn active"
            style={{ fontSize: 11, padding: '3px 8px' }}
            onClick={() => setVenueFilter(null)}
          >
            📍 {venueFilter.split('::')[1]} ×
          </button>
        ) : null}
        {!directory?.channels?.length ? <span className="muted">Loading channels…</span> : null}
      </div>

      {/* CL4 — Browse by Place: bustling real venues right now */}
      {bustlingVenues.length ? (
        <div
          className="epg-venues"
          style={{ display: 'flex', alignItems: 'center', gap: 6, overflowX: 'auto', padding: '6px 2px' }}
        >
          <span
            style={{
              fontSize: 10,
              letterSpacing: 1,
              whiteSpace: 'nowrap',
              color: '#94a3b8',
              fontWeight: 700,
              textTransform: 'uppercase',
              padding: '4px 4px',
            }}
          >
            Browse by place
          </span>
          {bustlingVenues.map((v) => {
            const active = venueFilter === v.key;
            return (
              <button
                key={v.key}
                type="button"
                className={`geo-btn${active ? ' active' : ''}`}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', fontSize: 11 }}
                onClick={() => setVenueFilter(active ? null : v.key)}
                title={`Filter channels at or walking to ${v.placeName} (${v.hubName})`}
              >
                <span>
                  {v.isLandmark ? '✦ ' : ''}
                  {v.placeName}
                  {townFilter === 'all' ? <span className="muted"> · {v.hubName}</span> : null}
                </span>
                <span
                  className="mono"
                  style={{
                    padding: '1px 5px',
                    borderRadius: 999,
                    background: active ? '#0b0d10' : 'rgba(216,255,62,0.16)',
                    color: '#d8ff3e',
                    fontSize: 10,
                    fontWeight: 700,
                  }}
                >
                  {v.count} live
                </span>
              </button>
            );
          })}
        </div>
      ) : null}

      {/* C2 — 🔥 TRENDING NOW strip (top 8 by live viewers). */}
      {trending && trending.length ? (
        <div className="epg-trending" style={{ display: 'flex', gap: 8, overflowX: 'auto', padding: '8px 2px' }}>
          <span
            style={{
              fontSize: 11,
              letterSpacing: 1,
              whiteSpace: 'nowrap',
              color: 'var(--accent)',
              fontWeight: 700,
              padding: '6px 4px',
            }}
          >
            🔥 TRENDING NOW
          </span>
          {trending.map((t) => (
            <button
              key={t.channelNumber}
              className="geo-btn"
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', fontSize: 11 }}
              onClick={() => onTuneChannel(t.channelNumber)}
              title={`${t.name} · ${t.hubName} · ${t.viewers} live viewers (peak ${t.peakViewers})`}
            >
              <FaceImage
                channelNumber={t.channelNumber}
                fallback={t.avatar}
                color={t.color}
                size={20}
                style={{ borderRadius: '50%' }}
              />
              <span>
                {t.name} <span className="mono muted">{formatCh(t.channelNumber)}</span>
              </span>
              <span className="mono" style={{ color: 'var(--accent)' }}>
                👁{t.viewers}
              </span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="epg-live-grid">
        {visible.map(({ c, isHot, nextStop, liveState, activePlaceKind }) => {
          const isPinned = pinnedChannels.includes(c.channelNumber);
          const wx = directory?.weatherBySlug?.[c.hubSlug];
          const liveSt = statusAt(c as never, nowMin, day);
          const v = effectiveVitals(c, liveSt, nowMin, wx, liveState);
          const hubSolar = hubSolarBySlug.get(c.hubSlug);
          const isHubDay = hubSolar ? hubSolar.isDay : nowMin >= 405 && nowMin < 1080;
          const cardVenueKind =
            liveSt.state === 'at'
              ? liveSt.kind
              : liveSt.state === 'walking'
                ? 'street'
                : activePlaceKind || 'home';
          const isCardVenueOpen = venueOpenAt(cardVenueKind, nowMin);
          const isAsleepCard = v.mood.toLowerCase() === 'asleep';
          const envDotColor =
            liveSt.state === 'at' && !isCardVenueOpen
              ? '#64748b'
              : isAsleepCard
                ? '#818cf8'
                : isHubDay
                  ? '#facc15'
                  : liveSt.state === 'at'
                    ? '#fbbf24'
                    : '#38bdf8';
          const envDotTitle = `${isHubDay ? 'Daylight' : 'Night'}${
            hubSolar
              ? ` (${isHubDay ? `sunset ${formatTownTime(hubSolar.sunset)}` : `sunrise ${formatTownTime(hubSolar.sunrise)}`})`
              : ''
          } · ${
            liveSt.state === 'home'
              ? isAsleepCard
                ? 'Sleeping (lights out)'
                : 'At home'
              : liveSt.state === 'walking'
                ? 'Outdoors'
                : isCardVenueOpen
                  ? `Venue open (${cardVenueKind})`
                  : `Venue closed (${cardVenueKind})`
          }`;
          const nowVenueKey =
            liveSt.state === 'at'
              ? `${c.hubSlug}::${liveSt.placeName}`
              : liveSt.state === 'walking'
                ? `${c.hubSlug}::${liveSt.toName}`
                : null;
          const nowPlace =
            liveSt.state === 'at'
              ? liveSt.placeName
              : liveSt.state === 'walking'
                ? `Walking → ${liveSt.toName}`
                : `Home · ${c.homeName.split('·')[0]}`;
          const stateBadge = isHot
            ? 'LIVE CHAT'
            : liveSt.state === 'walking'
              ? `WALKING · ${Math.round(liveSt.progress * 100)}%`
              : liveSt.state === 'at'
                ? 'OUT IN TOWN'
                : 'AT HOME';
          const vc = trendingByCh.get(c.channelNumber);

          return (
            <article
              className={`epg-card${isHot ? ' hot' : ''}`}
              key={c._id}
              style={{ '--card-accent': c.color || '#d8ff3e' } as React.CSSProperties}
            >
              <div className="epg-card-top" onClick={() => onTuneChannel(c.channelNumber)}>
                <FaceImage
                  channelNumber={c.channelNumber}
                  fallback={c.avatar}
                  color={c.color}
                  size={52}
                  style={{ borderRadius: 12 }}
                />
                <div className="epg-card-id">
                  <div className="epg-card-head">
                    <span
                      className="epg-env-dot"
                      title={envDotTitle}
                      aria-label={envDotTitle}
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: '50%',
                        background: envDotColor,
                        boxShadow:
                          isHubDay || (liveSt.state === 'at' && isCardVenueOpen)
                            ? `0 0 6px ${envDotColor}88`
                            : 'none',
                        display: 'inline-block',
                        flexShrink: 0,
                      }}
                    />
                    <span className="mono ch-num">{formatCh(c.channelNumber)}</span>
                    <span className={`epg-state-pill${isHot ? ' hot' : liveSt.state === 'walking' ? ' walk' : ''}`}>
                      {stateBadge}
                    </span>
                    {vc ? (
                      <span className="mono epg-viewers">👁{vc.viewers}</span>
                    ) : null}
                  </div>
                  <div className="epg-card-name">{c.name}</div>
                  <div className="epg-card-sub">
                    {c.role} · {c.hubName}
                    {wx ? ` · ${Math.round(wx.tempF)}°F` : ''}
                  </div>
                </div>
              </div>

              <div className="epg-card-now">
                <div className="epg-card-loc">
                  {nowVenueKey ? (
                    <button
                      type="button"
                      onClick={() => setVenueFilter((prev) => (prev === nowVenueKey ? null : nowVenueKey))}
                      style={{
                        background: 'none',
                        border: 'none',
                        padding: 0,
                        color: venueFilter === nowVenueKey ? '#d8ff3e' : 'inherit',
                        font: 'inherit',
                        cursor: 'pointer',
                        textAlign: 'left',
                      }}
                      title="Filter EPG to everyone at or walking to this venue"
                    >
                      📍 {nowPlace}
                    </button>
                  ) : (
                    <span>📍 {nowPlace}</span>
                  )}
                  <span className="tv-mood-badge">{v.mood}</span>
                </div>
                <div
                  className="mono"
                  style={{ fontSize: 10.5, color: 'var(--accent)', marginBottom: 3, opacity: 0.92 }}
                >
                  📺 S1·E{Math.max(1, day + 1)}: {fallbackEpisodeTitle(c.hubName, c, day)} ·{' '}
                  <span style={{ color: 'var(--muted)' }}>{shapeFor(c.idx).label}</span>
                </div>
                <div className="epg-card-act">{v.activity}</div>
                {v.thought ? <div className="epg-card-thought">“{v.thought}”</div> : null}
                {liveSt.state === 'walking' ? (
                  <div className="epg-card-progress" aria-label="Walk progress">
                    <div className="epg-card-progress-fill" style={{ width: `${Math.round(liveSt.progress * 100)}%` }} />
                  </div>
                ) : null}
              </div>

              <div className="epg-card-foot">
                <span className="epg-card-next">
                  {nextStop ? (
                    <>
                      Next: <b>{nextStop.placeName}</b>{' '}
                      <span className="mono muted">{formatTownTime(nextStop.arrive)}</span>
                    </>
                  ) : (
                    <span className="muted">Home for the night</span>
                  )}
                </span>
                <div className="epg-act">
                  <button className="geo-btn active" onClick={() => onTuneChannel(c.channelNumber)}>
                    ▶ Watch
                  </button>
                  <button className="geo-btn" onClick={() => onTogglePin(c.channelNumber)} title="Pin to Multi-Cam">
                    {isPinned ? '★' : '☆'}
                  </button>
                </div>
              </div>
            </article>
          );
        })}
      </div>

      {hasMore ? (
        <div ref={sentinelRef} className="epg-sentinel">
          <button
            type="button"
            className="geo-btn"
            onClick={() => setVisibleCount((prev) => Math.min(rows.length, prev + SCROLL_BATCH))}
          >
            Load more ({(rows.length - visibleCount).toLocaleString()} remaining)…
          </button>
        </div>
      ) : null}
    </div>
  );
}
