import { dayOf, formatTownTime, minuteOfDay, statusAt } from '../../convex/geo/geometry';
import { formatCh, type HubDetail, type HubWeather, type Resident, type TownEvent } from './types';
import PollsPanel from './PollsPanel';
import EventsPanel from './EventsPanel';
import TownSquarePanel from './TownSquarePanel';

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
  const now = minuteOfDay(minute);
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

      <div className="geo-section-title">real places within walking distance</div>
      <div>
        {hub.places.slice(0, 14).map((p) => (
          <div className="geo-place-row" key={p.id}>
            <span className="geo-kind">{KIND_LABEL[p.kind] ?? p.kind}</span>
            <div>
              <div className="name">{p.name}</div>
              <div className="sub">
                {p.address}
                {p.distanceFromOffice ? ` · ${p.distanceFromOffice} m away` : ''}
              </div>
            </div>
          </div>
        ))}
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
