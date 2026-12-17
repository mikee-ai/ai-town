import { useMemo, useState } from 'react';
import { dayOf, formatTownTime, minuteOfDay, statusAt } from '../../convex/geo/geometry';
import { formatCh, type HubDetail, type HubWeather, type Resident, type TownEvent } from './types';
import PollsPanel from './PollsPanel';
import EventsPanel from './EventsPanel';
import SponsoredCard from './SponsoredCard';
import TownSquarePanel from './TownSquarePanel';
import { useSponsorship } from './useSponsorship';

type Chat = {
  _id?: string;
  placeName: string;
  hubName: string;
  names: string[];
  transcript: { speaker: string; text: string }[];
  kind: string;
  simMinute: number;
};

function airedAgo(createdAt: number): string {
  const mins = Math.max(0, Math.round((Date.now() - createdAt) / 60_000));
  if (mins < 1) return 'live now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  return hrs < 24 ? `${hrs}h ago` : `${Math.floor(hrs / 24)}d ago`;
}

const KIND_LABEL: Record<string, string> = {
  office: 'downtown',
  cafe: 'coffee',
  restaurant: 'food',
  bar: 'bar',
  park: 'park',
  library: 'library',
  market: 'market',
  grocery: 'market',
  shop: 'shop',
  bookstore: 'books',
  bakery: 'bakery',
  museum: 'museum',
  culture: 'venue',
  gym: 'gym',
  church: 'church',
  school: 'campus',
  hotel: 'hotel',
  attraction: 'landmark',
  community: 'community',
  health: 'pharmacy',
  home: 'homes',
};

const LANDMARK_KINDS = new Set(['church', 'park', 'museum', 'attraction', 'library']);

const VENUE_HOURS: Record<string, { open: number; close: number; label: string }> = {
  hotel: { open: 0, close: 1440, label: 'Open 24h' },
  bar: { open: 960, close: 90, label: '4:00p–1:30a' },
  restaurant: { open: 660, close: 1350, label: '11:00a–10:30p' },
  cafe: { open: 390, close: 1200, label: '6:30a–8:00p' },
  bakery: { open: 360, close: 960, label: '6:00a–4:00p' },
  market: { open: 450, close: 1260, label: '7:30a–9:00p' },
  grocery: { open: 450, close: 1260, label: '7:30a–9:00p' },
  shop: { open: 570, close: 1200, label: '9:30a–8:00p' },
  bookstore: { open: 570, close: 1200, label: '9:30a–8:00p' },
  office: { open: 480, close: 1080, label: '8:00a–6:00p' },
  park: { open: 360, close: 1320, label: '6:00a–10:00p' },
  attraction: { open: 360, close: 1320, label: '6:00a–10:00p' },
  library: { open: 540, close: 1140, label: '9:00a–7:00p' },
  museum: { open: 600, close: 1200, label: '10:00a–8:00p' },
  culture: { open: 600, close: 1260, label: '10:00a–9:00p' },
  church: { open: 450, close: 1140, label: '7:30a–7:00p' },
  gym: { open: 330, close: 1320, label: '5:30a–10:00p' },
  health: { open: 480, close: 1140, label: '8:00a–7:00p' },
  community: { open: 480, close: 1200, label: '8:00a–8:00p' },
  school: { open: 450, close: 1080, label: '7:30a–6:00p' },
};

function isPlaceOpen(kind: string, nowMin: number): { isOpen: boolean; label: string } {
  const spec = VENUE_HOURS[kind] ?? { open: 480, close: 1200, label: '8:00a–8:00p' };
  if (spec.open === 0 && spec.close === 1440) return { isOpen: true, label: spec.label };
  const isOpen =
    spec.open < spec.close
      ? nowMin >= spec.open && nowMin < spec.close
      : nowMin >= spec.open || nowMin < spec.close;
  return { isOpen, label: spec.label };
}

type PlaceFilter = 'all' | 'live' | 'open' | 'landmarks';

export default function TownPanel({
  hub,
  residents,
  minute,
  chats,
  weather,
  events,
  onPick,
  onWatchChannel,
  loadingChats,
}: {
  hub: HubDetail;
  residents: Resident[];
  minute: number;
  chats: Chat[];
  weather?: HubWeather | null;
  events?: TownEvent[];
  onPick: (idx: number) => void;
  onWatchChannel: (ch: number) => void;
  loadingChats: boolean;
}) {
  const [placeFilter, setPlaceFilter] = useState<PlaceFilter>('all');
  const [expandedPlaceId, setExpandedPlaceId] = useState<string | null>(null);
  // A paid billboard for this town, billed once per session when it paints.
  const billboard = useSponsorship('billboard', hub.slug);

  const now = minuteOfDay(minute);
  const minuteBucket = Math.floor(now);
  const day = dayOf(minute);
  let outside = 0;
  let walking = 0;
  const atHome: Resident[] = [];
  for (const r of residents) {
    const s = statusAt(r as never, now, day);
    if (s.state === 'walking') walking++;
    if (s.state === 'home') atHome.push(r);
    else outside++;
  }
  const activeFront = [
    ...residents.filter((r) => statusAt(r as never, now, day).state !== 'home'),
    ...atHome,
  ].slice(0, 10);

  // E1/E2 — World Director beats land as real `townEvents` rows, so the marquee is just
  // the storyline subset of the events this town already has active.
  const storylines = (events ?? []).filter((e) => e.kind === 'storyline');
  const otherEvents = (events ?? []).filter((e) => e.kind !== 'storyline');

  // E4 — the mayor's race is a storyline too; read its beats straight off the aired events
  // (announcement names the candidates, the last beat names the winner and the tally).
  const race = storylines.filter((e) => /mayor|votes:|file papers/i.test(e.title));
  const raceAnnounce = race.find((e) => /file papers/i.test(e.title)) ?? null;
  const raceResult = race.find((e) => /votes:/i.test(e.title)) ?? null;
  const raceCandidates = raceAnnounce
    ? (raceAnnounce.title.match(/^(.+?) and (.+?) file papers/i)?.slice(1, 3) ?? null)
    : null;

  const placeDirectory = useMemo(() => {
    const atMap = new Map<string, Resident[]>();
    const toMap = new Map<string, Resident[]>();
    for (const r of residents) {
      const s = statusAt(r as never, minuteBucket, day);
      if (s.state === 'at') {
        const list = atMap.get(s.placeName) ?? [];
        list.push(r);
        atMap.set(s.placeName, list);
      } else if (s.state === 'walking') {
        const list = toMap.get(s.toName) ?? [];
        list.push(r);
        toMap.set(s.toName, list);
      }
    }
    return hub.places.map((p) => {
      const hrs = isPlaceOpen(p.kind, minuteBucket);
      const isLandmark = LANDMARK_KINDS.has(p.kind);
      const atHere = atMap.get(p.name) ?? [];
      const enRoute = toMap.get(p.name) ?? [];
      const activeEvent = (events ?? []).find((ev) => ev.placeName === p.name) ?? null;
      return { p, hrs, isLandmark, atHere, enRoute, activeEvent };
    });
  }, [hub.places, residents, minuteBucket, day, events]);

  const livePlaceCount = placeDirectory.filter((d) => d.atHere.length > 0 || d.enRoute.length > 0).length;
  const openPlaceCount = placeDirectory.filter((d) => d.hrs.isOpen).length;
  const landmarkCount = placeDirectory.filter((d) => d.isLandmark).length;

  const filteredPlaces = useMemo(() => {
    const rows = placeDirectory.filter((d) => {
      if (placeFilter === 'live') return d.atHere.length > 0 || d.enRoute.length > 0;
      if (placeFilter === 'open') return d.hrs.isOpen;
      if (placeFilter === 'landmarks') return d.isLandmark;
      return true;
    });
    return [...rows].sort(
      (a, b) => b.atHere.length - a.atHere.length || b.enRoute.length - a.enRoute.length,
    );
  }, [placeDirectory, placeFilter]);

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div className="geo-kicker">
          {hub.region} · {hub.state}
        </div>
        {weather ? (
          <span className="tv-wx-pill" style={{ padding: '2px 8px', fontSize: 11 }}>
            {weather.isRaining ? '🌧️' : weather.isDaylight ? '☀️' : '🌙'} {Math.round(weather.tempF)}°F ·{' '}
            {weather.condition}
          </span>
        ) : null}
      </div>
      <h2 className="geo-h2 serif">{hub.name}</h2>
      <div className="geo-addr">{hub.address}</div>

      <div className="geo-tiles">
        <div className="geo-tile">
          <b>{residents.length}</b>
          <span>channels</span>
        </div>
        <div className="geo-tile">
          <b>{hub.places.length}</b>
          <span>real places</span>
        </div>
        <div className="geo-tile">
          <b>{(hub.loopMeters / 1000).toFixed(1)} km</b>
          <span>walked loop</span>
        </div>
      </div>

      <p className="geo-blurb">{hub.blurb}</p>
      {billboard ? <SponsoredCard sponsor={billboard} variant="billboard" /> : null}

      {storylines.length ? (
        <div style={{ marginTop: 12 }}>
          <div className="geo-section-title">🎪 on the marquee · storyline</div>
          {storylines.slice(0, 3).map((e) => (
            <div key={e._id} className="geo-status" style={{ marginBottom: 6 }}>
              <div className="big">{e.title}</div>
              <div style={{ color: 'var(--muted)', marginTop: 2 }}>{e.description}</div>
              <div style={{ color: 'var(--muted)', marginTop: 4, fontSize: 11 }}>
                {e.placeName ? `📍 ${e.placeName} · ` : ''}
                {airedAgo(e.createdAt)}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {race.length ? (
        <div style={{ marginTop: 12 }}>
          <div className="geo-section-title">🗳️ mayor's race · {hub.name}</div>
          <div className="geo-status">
            <div className="big">
              {raceResult ? raceResult.title : raceCandidates ? `${raceCandidates[0]} vs ${raceCandidates[1]}` : race[0].title}
            </div>
            <div style={{ color: 'var(--muted)', marginTop: 2 }}>
              {raceResult ? raceResult.description : race[0].description}
            </div>
            <div style={{ color: 'var(--muted)', marginTop: 4, fontSize: 11 }}>
              {raceCandidates ? `On the ballot: ${raceCandidates.join(' · ')} · ` : ''}
              {race.length} beat{race.length === 1 ? '' : 's'} aired · {airedAgo(race[0].createdAt)}
            </div>
          </div>
        </div>
      ) : null}

      {otherEvents.length ? (
        <div className="geo-status" style={{ marginTop: 12 }}>
          <div className="big">⚡ {otherEvents[0].title}</div>
          <div style={{ color: 'var(--muted)', marginTop: 2 }}>{otherEvents[0].description}</div>
        </div>
      ) : null}

      <div className="geo-section-title">right now · {formatTownTime(now)}</div>
      <div className="geo-blurb" style={{ marginTop: 0, color: 'var(--muted)', fontSize: 12 }}>
        {outside} of {residents.length} are out in {hub.name} ({walking} walking real streets). {atHome.length} are at
        home.
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
        {activeFront.map((r) => {
          const s = statusAt(r as never, now, day);
          const label =
            s.state === 'at'
              ? s.placeName
              : s.state === 'walking'
                ? `→ ${s.toName}`
                : r.homeName.split('·')[0].trim();
          const ch = r.channelNumber ?? (hub.order ?? 0) * 108 + r.idx + 1;
          return (
            <button
              key={r.idx}
              className="geo-btn"
              style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 }}
              onClick={() => onPick(r.idx)}
              title={`${formatCh(ch)} · ${r.role}`}
            >
              <span
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 99,
                  background: r.color,
                  display: 'inline-block',
                }}
              />
              {r.name.split(' ')[0]} <span style={{ color: 'var(--muted)' }}>· {label}</span>
            </button>
          );
        })}
      </div>

      <div style={{ marginTop: 10 }}>
        <button
          className="geo-btn active"
          style={{ width: '100%' }}
          onClick={() => {
            const first = activeFront[0] ?? residents[0];
            if (first) onWatchChannel(first.channelNumber ?? (hub.order ?? 0) * 108 + first.idx + 1);
          }}
        >
          📺 Watch Live TV from {hub.name}
        </button>
      </div>

      <div className="geo-section-title">browse by place · level map venues</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginBottom: 8 }}>
        {(
          [
            ['all', `All (${hub.places.length})`],
            ['live', `Live now (${livePlaceCount})`],
            ['open', `Open (${openPlaceCount})`],
            ['landmarks', `✦ Landmarks (${landmarkCount})`],
          ] as [PlaceFilter, string][]
        ).map(([k, lbl]) => (
          <button
            key={k}
            type="button"
            className={`geo-btn${placeFilter === k ? ' active' : ''}`}
            style={{ fontSize: 11, padding: '4px 8px' }}
            onClick={() => setPlaceFilter(k)}
          >
            {lbl}
          </button>
        ))}
      </div>

      <div>
        {filteredPlaces.slice(0, 16).map(({ p, hrs, isLandmark, atHere, enRoute, activeEvent }) => {
          const isExpanded = expandedPlaceId === p.id;
          return (
            <div key={p.id} style={{ borderBottom: '1px solid rgba(148,163,184,0.10)' }}>
              <div
                className="geo-place-row"
                role="button"
                tabIndex={0}
                style={{ cursor: 'pointer', alignItems: 'center' }}
                onClick={() => setExpandedPlaceId(isExpanded ? null : p.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setExpandedPlaceId(isExpanded ? null : p.id);
                  }
                }}
              >
                <span className="geo-kind">
                  {isLandmark ? '✦ ' : ''}
                  {KIND_LABEL[p.kind] ?? p.kind}
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                    <div className="name">{p.name}</div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                      {atHere.length > 0 ? (
                        <span
                          style={{
                            padding: '1px 6px',
                            borderRadius: 999,
                            background: '#d8ff3e',
                            color: '#0b0d10',
                            fontSize: 10,
                            fontWeight: 800,
                          }}
                        >
                          {atHere.length} live
                        </span>
                      ) : null}
                      {enRoute.length > 0 ? (
                        <span style={{ fontSize: 10, color: 'var(--muted)' }}>+{enRoute.length}→</span>
                      ) : null}
                      <span
                        style={{
                          fontSize: 10,
                          color: hrs.isOpen ? '#d8ff3e' : '#64748b',
                          fontWeight: 600,
                        }}
                      >
                        {hrs.isOpen ? 'Open' : 'Closed'}
                      </span>
                    </div>
                  </div>
                  <div className="sub">
                    {hrs.label} · {p.address}
                    {p.distanceFromOffice ? ` · ${p.distanceFromOffice} m` : ''}
                  </div>
                </div>
              </div>

              {isExpanded ? (
                <div style={{ padding: '6px 8px 10px', background: 'rgba(255,255,255,0.02)', borderRadius: 8, marginBottom: 6 }}>
                  {activeEvent ? (
                    <div style={{ fontSize: 11, color: '#d8ff3e', marginBottom: 6 }}>
                      ★ {activeEvent.title}
                    </div>
                  ) : null}
                  {atHere.length > 0 || enRoute.length > 0 ? (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {atHere.map((r) => {
                        const ch = r.channelNumber ?? (hub.order ?? 0) * 108 + r.idx + 1;
                        return (
                          <button
                            key={r.idx}
                            type="button"
                            className="geo-btn"
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11 }}
                            onClick={() => onWatchChannel(ch)}
                            title={`Tune right into ${formatCh(ch)} · ${r.role}`}
                          >
                            <span
                              style={{
                                width: 7,
                                height: 7,
                                borderRadius: 99,
                                background: r.color,
                                display: 'inline-block',
                              }}
                            />
                            <span>{r.name}</span>
                            <span className="mono" style={{ color: '#d8ff3e', fontSize: 10 }}>
                              ▶ {formatCh(ch)}
                            </span>
                          </button>
                        );
                      })}
                      {enRoute.map((r) => {
                        const ch = r.channelNumber ?? (hub.order ?? 0) * 108 + r.idx + 1;
                        return (
                          <button
                            key={r.idx}
                            type="button"
                            className="geo-btn"
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11, opacity: 0.86 }}
                            onClick={() => onWatchChannel(ch)}
                            title={`Walking to ${p.name} · Tune to ${formatCh(ch)}`}
                          >
                            <span
                              style={{
                                width: 7,
                                height: 7,
                                borderRadius: 99,
                                background: r.color,
                                display: 'inline-block',
                              }}
                            />
                            <span>{r.name.split(' ')[0]} →</span>
                            <span className="mono" style={{ color: '#d8ff3e', fontSize: 10 }}>
                              {formatCh(ch)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                      Nobody is inside {p.name} right now ({hrs.isOpen ? `open ${hrs.label}` : `closed · hours ${hrs.label}`}).
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      <div className="geo-section-title">overheard in {hub.name}</div>
      <PollsPanel hubSlug={hub.slug} />
      <EventsPanel hubSlug={hub.slug} onWatchChannel={onWatchChannel} />
      <TownSquarePanel hubSlug={hub.slug} />
      {chats.length ? (
        chats.map((c) => (
          <div className="geo-chat" key={c._id ?? `${c.simMinute}-${c.names.join()}`}>
            <div className="who">
              <span>
                <b>{c.names.join(' & ')}</b> at {c.placeName}
              </span>
              <span>{formatTownTime(minuteOfDay(c.simMinute))}</span>
            </div>
            {c.transcript.map((line, i) => (
              <div className={`geo-line${line.speaker === 'Visitor' || line.speaker === 'Viewer' ? ' human' : ''}`} key={i}>
                <span className="sp">{line.speaker}</span>
                {line.text}
              </div>
            ))}
          </div>
        ))
      ) : (
        <div className="geo-empty">
          {loadingChats
            ? 'Listening in…'
            : 'Nobody has spoken yet here. The town opens a conversation every minute — check back shortly.'}
        </div>
      )}
    </div>
  );
}
