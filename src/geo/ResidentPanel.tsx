import { useAction, useQuery } from 'convex/react';
import { useState } from 'react';
import { api } from '../../convex/_generated/api';
import { dayOf, formatTownTime, minuteOfDay, statusAt } from '../../convex/geo/geometry';
import {
  resolvePublicCalendarUrl,
  selectHandsetProfile,
} from '../../convex/geo/calendarAndPhotosLogic';
import {
  buildCharacterDayLocationHistory,
  computeLiveGpsFix,
  formatGpsPair,
  resolveChannelNumber,
} from '../../convex/geo/locationHistoryLogic';
import AdminPanel from './AdminPanel';
import FaceImage from './FaceImage';
import Timeline from './Timeline';
import { resolveSocialUrl } from './social';
import { formatCh, type HubDetail, type Resident } from './types';

export default function ResidentPanel({
  resident,
  hub,
  minute,
  onClose,
  onWatchChannel,
}: {
  resident: Resident;
  hub: HubDetail;
  minute: number;
  onClose: () => void;
  onWatchChannel: (ch: number) => void;
}) {
  const ask = useAction(api.geo.chat.askAgent);
  const arcs = useQuery(api.geo.arc.arcsForResident, { hubSlug: hub.slug, idx: resident.idx });
  const [question, setQuestion] = useState('');
  const [reply, setReply] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [admin, setAdmin] = useState(false);
  const linked = Boolean(
    resident.googleEmail || resident.googleAttached || resident.phone || resident.socials?.length || resident.website,
  );

  if (admin) {
    return <AdminPanel resident={resident} hub={hub} onClose={() => setAdmin(false)} />;
  }

  const ch = resolveChannelNumber(resident, hub);
  const status = statusAt(resident, minuteOfDay(minute), dayOf(minute));
  const liveFix = computeLiveGpsFix(resident, hub, minute);
  const dayHist = buildCharacterDayLocationHistory({
    resident,
    hub,
    dayNumber: dayOf(minute),
  });
  const firstName = resident.name.split(' ')[0];
  const walked = dayHist.summary.totalDistanceMeters;

  const statusLine =
    status.state === 'at' ? (
      <div className="geo-status">
        <div className="big">At {status.placeName}</div>
        <div style={{ color: 'var(--muted)', marginTop: 2 }}>
          since {formatTownTime(status.since)} · leaves around {formatTownTime(status.until)}
        </div>
      </div>
    ) : status.state === 'walking' ? (
      <div className="geo-status">
        <div className="big">Walking to {status.toName}</div>
        <div style={{ color: 'var(--muted)', marginTop: 2 }}>
          from {status.fromName} · {Math.max(1, Math.round(status.etaMinutes))} min out
        </div>
      </div>
    ) : (
      <div className="geo-status">
        <div className="big">Home · {resident.homeName}</div>
        <div style={{ color: 'var(--muted)', marginTop: 2 }}>
          {status.activity ?? 'resting indoors'}
        </div>
      </div>
    );

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const q = question.trim();
    if (!q || busy) return;
    setBusy(true);
    setError(null);
    setReply(null);
    try {
      const res = await ask({ hubSlug: hub.slug, idx: resident.idx, question: q });
      setReply(res.reply);
      setQuestion('');
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err).slice(0, 200));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <div className="geo-kicker">
          {formatCh(ch)} · {hub.name}
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button className="geo-btn" onClick={() => setAdmin(true)} title="Admin profile for this resident">
            admin
          </button>
          <button className="geo-btn" onClick={onClose}>
            ← town
          </button>
        </div>
      </div>

      <div className="geo-resident-head" style={{ marginTop: 10 }}>
        <FaceImage
          channelNumber={resident.channelNumber ?? ch}
          fallback={resident.avatar}
          color={resident.color}
          size={52}
        />
        <div>
          <div className="geo-name serif">{resident.name}</div>
          <div className="geo-sub">
            {resident.age} · {resident.role}
          </div>
        </div>
      </div>

      <div style={{ marginTop: 10 }}>
        <button className="geo-btn active" style={{ width: '100%' }} onClick={() => onWatchChannel(ch)}>
          📺 Tune into {formatCh(ch)} (Live TV View)
        </button>
      </div>

      {statusLine}

      {resident.currentThought ? (
        <div className="geo-hint" style={{ color: '#eae8e3', fontStyle: 'italic' }}>
          💭 “{resident.currentThought}”
        </div>
      ) : null}

      {arcs && arcs.length > 0 ? (
        <div>
          <div className="geo-section-title">storylines</div>
          {arcs.map((a) => (
            <div
              key={a.key}
              style={{
                border: '1px solid var(--line)',
                borderRadius: 8,
                padding: '8px 10px',
                marginTop: 6,
                background: 'rgba(255,255,255,0.03)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'baseline',
                  gap: 8,
                  fontSize: 12,
                }}
              >
                <span>
                  {a.emoji} <b className="serif">{a.title}</b>
                </span>
                <span style={{ color: 'var(--muted)', whiteSpace: 'nowrap' }}>
                  {a.status === 'complete' ? 'finale' : a.stageName}
                </span>
              </div>
              {a.beat ? (
                <div style={{ fontSize: 12, marginTop: 4, color: '#eae8e3' }}>{a.beat}</div>
              ) : null}
              {a.otherName ? (
                <div style={{ fontSize: 11, marginTop: 4, color: 'var(--muted)' }}>
                  with {a.otherName}
                </div>
              ) : null}
              <div style={{ height: 3, borderRadius: 2, background: '#20262b', marginTop: 6 }}>
                <div
                  style={{
                    height: 3,
                    borderRadius: 2,
                    width: `${a.progress}%`,
                    background: a.color,
                  }}
                />
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <div className="geo-tags">
        {resident.traits.map((t) => (
          <span className="geo-tag" key={t}>
            {t}
          </span>
        ))}
        <span className="geo-tag">walks ~{(walked / 1000).toFixed(1)} km/day</span>
      </div>

      <p className="geo-blurb">{resident.bio}</p>

      <div className="geo-section-title">real-world links &amp; gps</div>
      <div className="geo-links">
        <div className="geo-link-row">
          <span className="geo-kind">timeline</span>
          <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <a
              href={liveFix.osmUrl}
              target="_blank"
              rel="noreferrer"
              className="mono"
              title="Open current real-world GPS coordinates on OpenStreetMap"
            >
              {formatGpsPair(liveFix.lat, liveFix.lng, 5)}
            </a>
            <span style={{ fontSize: 11, color: 'var(--muted)' }}>
              {liveFix.address} · {walked.toLocaleString()}m ({liveFix.bearingDeg}° {liveFix.compass})
            </span>
            <span className="geo-kind" style={{ color: 'var(--accent)' }}>
              {resident.locationHistoryAttached ? 'Google Location History attached' : 'Live GPS active'}
            </span>
          </span>
        </div>
        <div className="geo-link-row">
          <span className="geo-kind">calendar</span>
          <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <a
              href={resolvePublicCalendarUrl(ch, resident.googleCalendarId)}
              target="_blank"
              rel="noreferrer"
              className="mono"
              title="Subscribe to live RFC 5545 .ics schedule in Google Calendar, Apple Calendar, or DAVx5"
            >
              ch{String(ch).padStart(4, '0')}.ics
            </a>
            <span style={{ fontSize: 11, color: 'var(--muted)' }}>
              live RFC 5545 schedule feed
            </span>
          </span>
        </div>
        <div className="geo-link-row">
          <span className="geo-kind">handset</span>
          <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span className="mono">
              {resident.handsetModel ??
                `${selectHandsetProfile(ch).make} ${selectHandsetProfile(ch).model}`}
            </span>
            <span className="geo-kind" style={{ color: 'var(--accent)' }}>
              {resident.esimAttached
                ? `${hub.city}, ${hub.state} SIM & metro geo-fence`
                : `${hub.city}, ${hub.state} metro profile assigned`}
            </span>
          </span>
        </div>
        {linked ? (
          <>
            {resident.googleEmail || resident.googleAttached ? (
              <div className="geo-link-row">
                <span className="geo-kind">google</span>
                <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
                  <span>{resident.googleEmail ?? 'account'}</span>
                  <span
                    className="geo-kind"
                    style={{ color: resident.googleAttached ? 'var(--accent)' : undefined }}
                  >
                    {resident.googleAttached ? 'attached' : 'not attached'}
                  </span>
                </span>
              </div>
            ) : null}
            {resident.phone ? (
              <div className="geo-link-row">
                <span className="geo-kind">phone</span>
                <a href={`tel:${resident.phone.replace(/[^+\d]/g, '')}`}>{resident.phone}</a>
              </div>
            ) : null}
            {resident.website ? (
              <div className="geo-link-row">
                <span className="geo-kind">site</span>
                <a href={resident.website} target="_blank" rel="noreferrer">
                  {resident.website.replace(/^https?:\/\//, '')}
                </a>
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
          </>
        ) : null}
      </div>

      <div className="geo-section-title">google location history · gps timeline</div>
      <Timeline resident={resident} hub={hub} minute={minute} />

      <div className="geo-section-title">ask {firstName}</div>
      <form className="geo-ask" onSubmit={submit}>
        <input
          aria-label={`Ask ${firstName} about ${hub.city}`}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder={`Ask ${firstName} about ${hub.city}…`}
          maxLength={400}
          disabled={busy}
        />
        <button type="submit" disabled={busy || !question.trim()}>
          {busy ? '…' : 'Ask'}
        </button>
      </form>
      {busy ? (
        <div className="geo-hint">
          {firstName} is thinking: the town runs on the DeepSeek model on spark, so replies take a few seconds.
        </div>
      ) : null}
      {error ? (
        <div className="geo-hint" style={{ color: '#f08c7a' }}>
          {error}
        </div>
      ) : null}
      {reply ? <div className="geo-reply">{reply}</div> : null}
    </div>
  );
}
