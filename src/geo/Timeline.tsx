import { useQuery } from 'convex/react';
import { makeFunctionReference } from 'convex/server';
import { useMemo } from 'react';
import { dayOf, formatTownTime, minuteOfDay } from '../../convex/geo/geometry';
import {
  buildCharacterDayLocationHistory,
  computeLiveGpsFix,
  formatGpsPair,
} from '../../convex/geo/locationHistoryLogic';
import type { HubDetail, Resident } from './types';

const publicLocationHistoryRef = makeFunctionReference<
  'query',
  { hubSlug?: string; idx?: number; daysCount?: number },
  {
    attached: boolean;
    recordedFixes: Array<{
      _id: string;
      lat: number;
      lng: number;
      timestampMs: number;
      placeName: string;
      source: string;
      osmUrl: string;
    }>;
  }
>('geo/locationHistory:getPublicCharacterLocationHistory');

const KIND_LABEL: Record<string, string> = {
  home: 'home',
  office: 'downtown',
  cafe: 'coffee',
  restaurant: 'restaurant',
  bar: 'bar',
  park: 'park',
  library: 'library',
  market: 'market',
  grocery: 'market',
  shop: 'shop',
  bookstore: 'book shop',
  bakery: 'bakery',
  museum: 'museum',
  culture: 'venue',
  gym: 'gym',
  church: 'church',
  school: 'campus',
  hotel: 'hotel',
  attraction: 'landmark',
  community: 'community center',
  health: 'pharmacy',
};

const SEMANTIC_BADGE: Record<string, string> = {
  TYPE_HOME: 'HOME',
  TYPE_WORK: 'WORK',
  TYPE_VISIT: 'VISIT',
};

/** Real-GPS Google Location History (Google Maps Timeline) for a resident's current day. */
export default function Timeline({
  resident,
  hub,
  minute,
}: {
  resident: Resident;
  hub: HubDetail;
  minute: number;
}) {
  const nowMin = minuteOfDay(minute);
  const day = dayOf(minute);
  const persisted = useQuery(publicLocationHistoryRef, {
    hubSlug: hub.slug,
    idx: resident.idx,
    daysCount: 1,
  });

  const liveFix = useMemo(
    () => computeLiveGpsFix(resident, hub, minute),
    [resident, hub, minute],
  );
  const fullDay = useMemo(
    () =>
      buildCharacterDayLocationHistory({
        resident,
        hub,
        dayNumber: day,
      }),
    [resident, hub, day],
  );
  const isAttached = persisted?.attached ?? Boolean(resident.locationHistoryAttached);

  return (
    <div className="geo-timeline">
      <div
        style={{
          border: '1px solid rgba(216, 255, 62, 0.32)',
          background: 'rgba(216, 255, 62, 0.06)',
          borderRadius: 9,
          padding: '8px 10px',
          marginBottom: 10,
          fontSize: 11.5,
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <b style={{ color: 'var(--accent)', fontSize: 11, letterSpacing: '0.06em' }}>
            {isAttached
              ? 'GOOGLE LOCATION HISTORY · GPS ATTACHED'
              : 'GOOGLE LOCATION HISTORY · LIVE GPS'}
          </b>
          <a
            href={liveFix.osmUrl}
            target="_blank"
            rel="noreferrer"
            className="mono"
            style={{ color: 'var(--accent)', fontSize: 11, textDecoration: 'underline' }}
          >
            OSM Map ↗
          </a>
        </div>
        <div className="mono" style={{ marginTop: 4, color: '#eae8e3', fontSize: 12 }}>
          {formatGpsPair(liveFix.lat, liveFix.lng, 6)} · ±{liveFix.accuracyM}m
          {liveFix.activityType === 'WALKING'
            ? ` · WALKING ${liveFix.speedMps} m/s (${liveFix.bearingDeg}° ${liveFix.compass})`
            : ' · STILL'}
        </div>
        <div style={{ color: 'var(--muted)', marginTop: 2, fontSize: 11 }}>
          {liveFix.placeName} · {liveFix.address} ·{' '}
          {(fullDay.summary.totalDistanceMeters / 1000).toFixed(2)} km walked today
          {persisted?.recordedFixes?.length
            ? ` · ${persisted.recordedFixes.length} recorded GPS check-ins`
            : ''}
        </div>
      </div>

      {fullDay.visits.length === 0 ? (
        <div className="geo-empty">No location visits scheduled for this day yet.</div>
      ) : null}

      {fullDay.visits.map((visit, i) => {
        const isNow = nowMin >= visit.startMinute && nowMin < visit.endMinute;
        const passed = nowMin >= visit.endMinute;
        const priorWalk = fullDay.activities.find(
          (a) => Math.abs(a.endMinute - visit.startMinute) <= 2,
        );
        return (
          <div className={`geo-tl-row${isNow ? ' current' : ''}`} key={`${visit.placeId}-${i}`}>
            <div className="geo-tl-time">{formatTownTime(visit.startMinute)}</div>
            <div className="geo-tl-spine">
              <div className="geo-tl-dot" />
            </div>
            <div className="geo-tl-body" style={{ opacity: passed && !isNow ? 0.65 : 1 }}>
              <div className="geo-tl-place" style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <span>{visit.placeName}</span>
                <span
                  className="mono"
                  style={{
                    fontSize: 9.5,
                    padding: '1px 5px',
                    borderRadius: 4,
                    border: '1px solid var(--line)',
                    color: 'var(--muted)',
                  }}
                >
                  {SEMANTIC_BADGE[visit.semanticType] ?? 'VISIT'}
                </span>
                {isNow ? <span className="geo-tl-badge">now</span> : null}
              </div>
              <div className="geo-tl-meta">
                {(KIND_LABEL[visit.kind] ?? visit.kind) + ' · '}
                {visit.durationMinutes} min
                {visit.activity ? ` · ${visit.activity}` : ''}
              </div>
              <div className="mono" style={{ fontSize: 10.5, color: 'var(--muted)', marginTop: 2 }}>
                GPS {formatGpsPair(visit.lat, visit.lng, 5)} (±{visit.accuracyM}m) ·{' '}
                <a
                  href={visit.osmUrl}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: 'inherit', textDecoration: 'underline' }}
                >
                  {visit.address}
                </a>
              </div>
              {priorWalk ? (
                <div className="geo-tl-walk">
                  walked {priorWalk.distanceMeters.toLocaleString()} m ({priorWalk.durationMinutes}{' '}
                  min, {priorWalk.bearingDeg}° {priorWalk.compass} · {priorWalk.waypoints.length} GPS
                  pts) from {priorWalk.fromPlaceName}
                </div>
              ) : i === 0 ? (
                <div className="geo-tl-walk">overnight home GPS anchor</div>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}
