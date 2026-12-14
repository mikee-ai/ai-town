import { useEffect, useMemo, useState } from 'react';
import { positionAt, type AgentStatus } from '../../convex/geo/geometry';
import type { RealWorldManifest, ResolvedRealLocation } from './stage3d/realworld';
import { formatCh, type HubDetail, type NeighborLite, type Place, type Resident } from './types';

export type GeoRadarMiniMapProps = {
  resident: Resident & { channelNumber: number };
  hub: HubDetail;
  status: AgentStatus;
  nowMin: number;
  day: number;
  neighbors: NeighborLite[];
  realLoc: ResolvedRealLocation | null;
  realManifest: RealWorldManifest | null;
  getCameraAzimuth: () => number;
  onSelectChannel: (ch: number) => void;
  onOpenRealView: () => void;
};

const RADAR_RADIUS_M = 260;
const SVG_SIZE = 164;
const HALF = SVG_SIZE / 2;
const PLOT_R = HALF - 9;
const FOV_HALF_RAD = (27 * Math.PI) / 180;

function venueDotColor(kind: string): string {
  switch (kind) {
    case 'cafe':
    case 'bakery':
    case 'restaurant':
    case 'bar':
      return '#fbbf24';
    case 'park':
    case 'attraction':
      return '#4ade80';
    case 'museum':
    case 'culture':
    case 'library':
    case 'bookstore':
      return '#38bdf8';
    case 'market':
    case 'grocery':
    case 'shop':
      return '#f472b6';
    default:
      return '#94a3b8';
  }
}

function resolveEndpointCoords(
  placeId: string,
  placeName: string,
  resident: { homeLat: number; homeLng: number },
  hub: HubDetail,
): { lat: number; lng: number } {
  if (placeId === 'home') return { lat: resident.homeLat, lng: resident.homeLng };
  const byId = hub.places.find((p) => p.id === placeId);
  if (byId) return { lat: byId.lat, lng: byId.lng };
  const byName = hub.places.find((p) => p.name === placeName);
  if (byName) return { lat: byName.lat, lng: byName.lng };
  return { lat: resident.homeLat, lng: resident.homeLng };
}

export default function GeoRadarMiniMap({
  resident,
  hub,
  status,
  nowMin,
  day,
  neighbors,
  realLoc,
  realManifest,
  getCameraAzimuth,
  onSelectChannel,
  onOpenRealView,
}: GeoRadarMiniMapProps) {
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    if (typeof sessionStorage === 'undefined') return false;
    try {
      return sessionStorage.getItem('aitown_gps_radar_collapsed') === '1';
    } catch {
      return false;
    }
  });
  const [camAzimuth, setCamAzimuth] = useState<number>(() => getCameraAzimuth() || 0);
  const [hoveredNpc, setHoveredNpc] = useState<{
    idx: number;
    name: string;
    ch: number;
    walking: boolean;
  } | null>(null);

  // Poll 3D camera azimuth at ~10 Hz on desktop so the live FOV cone tracks orbit smoothly
  // without stage re-renders; skip polling completely on mobile viewports where the radar is hidden.
  useEffect(() => {
    if (collapsed) return;
    if (typeof window !== 'undefined' && window.matchMedia?.('(max-width: 768px)').matches) {
      return;
    }
    const syncAzimuth = () => {
      const raw = getCameraAzimuth();
      const next = Number.isFinite(raw) ? raw : 0;
      setCamAzimuth((prev) => (Math.abs(prev - next) > 0.008 ? next : prev));
    };
    syncAzimuth();
    const id = window.setInterval(syncAzimuth, 100);
    return () => window.clearInterval(id);
  }, [collapsed, getCameraAzimuth]);

  function toggleCollapsed() {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        sessionStorage.setItem('aitown_gps_radar_collapsed', next ? '1' : '0');
      } catch {
        /* ignore storage restrictions */
      }
      return next;
    });
  }

  // Anchor to the active resident's exact real-world GPS coordinate.
  const egoPos = useMemo(
    () => positionAt(resident as never, hub as never, nowMin, day),
    [resident, hub, nowMin, day],
  );
  const cLat = egoPos.lat || realLoc?.lat || hub.lat;
  const cLng = egoPos.lng || realLoc?.lng || hub.lng;
  const cosLat = Math.cos((cLat * Math.PI) / 180);

  const project = useMemo(() => {
    return (lat: number, lng: number) => {
      const dx = (lng - cLng) * 111320 * cosLat;
      const dy = (lat - cLat) * 110540;
      const distM = Math.hypot(dx, dy);
      const px = HALF + (dx / RADAR_RADIUS_M) * PLOT_R;
      const py = HALF - (dy / RADAR_RADIUS_M) * PLOT_R;
      return { dx, dy, distM, px, py };
    };
  }, [cLat, cLng, cosLat]);

  // Project real OpenStreetMap street leg geometry within range so actual Carolina blocks frame the radar.
  const streetPolylines = useMemo(() => {
    const out: string[] = [];
    for (const leg of hub.legs) {
      if (!leg.shape || leg.shape.length < 2) continue;
      let anyNear = false;
      const pts: string[] = [];
      for (let i = 0; i < leg.shape.length; i++) {
        const [lat, lng] = leg.shape[i];
        const p = project(lat, lng);
        if (p.distM <= RADAR_RADIUS_M * 1.45) anyNear = true;
        pts.push(`${p.px.toFixed(1)},${p.py.toFixed(1)}`);
      }
      if (anyNear && pts.length >= 2) {
        out.push(pts.join(' '));
      }
    }
    return out;
  }, [hub.legs, project]);

  // Nearby real Carolinas venues from hub.places within radar range.
  const venueBlips = useMemo(() => {
    const items: {
      place: Place;
      px: number;
      py: number;
      distM: number;
      w: number;
      h: number;
      rot: number;
      isCurrent: boolean;
      isDest: boolean;
      dotColor: string;
    }[] = [];

    for (let i = 0; i < hub.places.length; i++) {
      const place = hub.places[i];
      const p = project(place.lat, place.lng);
      const isCurrent =
        status.state === 'at' && (place.id === status.placeId || place.name === status.placeName);
      const isDest =
        status.state === 'walking' && (place.id === status.toPlaceId || place.name === status.toName);

      if (p.distM > RADAR_RADIUS_M * 1.18 && !isCurrent && !isDest) continue;

      const meta = realManifest?.places[`${hub.slug}:${place.id}`];
      const levels = meta?.levels ?? (place.kind === 'office' || place.kind === 'hotel' ? 3 : 2);
      const w = Math.min(15, 8.5 + levels * 1.4);
      const h = Math.min(12, 6.5 + (i % 3) * 1.4);
      const rot = ((i * 23) % 28) - 14;

      // Clamp distant active destination onto perimeter ring so guidance never disappears.
      let px = p.px;
      let py = p.py;
      if (p.distM > RADAR_RADIUS_M && (isCurrent || isDest)) {
        const scale = (PLOT_R - 2) / Math.max(1, Math.hypot(p.px - HALF, p.py - HALF));
        px = HALF + (p.px - HALF) * scale;
        py = HALF + (p.py - HALF) * scale;
      }

      items.push({
        place,
        px,
        py,
        distM: p.distM,
        w,
        h,
        rot,
        isCurrent,
        isDest,
        dotColor: venueDotColor(place.kind),
      });
    }
    return items;
  }, [hub.places, hub.slug, project, realManifest, status]);

  // Resident's home block when within range.
  const homeBlip = useMemo(() => {
    const p = project(resident.homeLat, resident.homeLng);
    if (p.distM > RADAR_RADIUS_M * 1.1) return null;
    return { ...p, isAtHome: status.state === 'home' };
  }, [project, resident.homeLat, resident.homeLng, status.state]);

  // Live walking route telemetry (fromLat/Lng -> current -> toLat/Lng).
  const walkTelemetry = useMemo(() => {
    if (status.state !== 'walking') return null;
    const fromCoord = resolveEndpointCoords(status.fromPlaceId, status.fromName, resident, hub);
    const toCoord = resolveEndpointCoords(status.toPlaceId, status.toName, resident, hub);
    const fromP = project(fromCoord.lat, fromCoord.lng);
    const toP = project(toCoord.lat, toCoord.lng);

    const leg = status.legIndex >= 0 ? hub.legs[status.legIndex] : undefined;
    let fullPoints = `${fromP.px.toFixed(1)},${fromP.py.toFixed(1)} ${HALF},${HALF} ${toP.px.toFixed(1)},${toP.py.toFixed(1)}`;
    let aheadPoints = `${HALF},${HALF} ${toP.px.toFixed(1)},${toP.py.toFixed(1)}`;

    if (leg && leg.shape && leg.shape.length >= 2) {
      const ordered = status.reverse ? [...leg.shape].reverse() : leg.shape;
      const splitIdx = Math.max(
        0,
        Math.min(ordered.length - 1, Math.floor(status.progress * (ordered.length - 1))),
      );
      fullPoints = ordered
        .map(([lat, lng]) => {
          const pt = project(lat, lng);
          return `${pt.px.toFixed(1)},${pt.py.toFixed(1)}`;
        })
        .join(' ');
      const aheadCoords = ordered.slice(splitIdx + 1);
      aheadPoints = [
        `${HALF},${HALF}`,
        ...aheadCoords.map(([lat, lng]) => {
          const pt = project(lat, lng);
          return `${pt.px.toFixed(1)},${pt.py.toFixed(1)}`;
        }),
      ].join(' ');
    }

    // Clamped edge target if destination is beyond 260m
    let targetX = toP.px;
    let targetY = toP.py;
    const rawR = Math.hypot(toP.px - HALF, toP.py - HALF);
    const clamped = rawR > PLOT_R - 3;
    if (clamped && rawR > 0.001) {
      const s = (PLOT_R - 3) / rawR;
      targetX = HALF + (toP.px - HALF) * s;
      targetY = HALF + (toP.py - HALF) * s;
    }

    const totalM = leg?.distanceM && leg.distanceM > 0 ? leg.distanceM : Math.hypot(toP.dx - fromP.dx, toP.dy - fromP.dy);
    const remM = Math.max(5, Math.round(leg?.distanceM ? totalM * (1 - status.progress) : toP.distM));
    const etaMin = Math.max(1, Math.ceil(status.etaMinutes));

    return {
      fullPoints,
      aheadPoints,
      fromP,
      targetX,
      targetY,
      clamped,
      remM,
      etaMin,
      progressPct: Math.round(status.progress * 100),
      toName: status.toName,
    };
  }, [status, resident, hub, project]);

  // Live neighbors within ~260m plotted at their exact real-world coordinates.
  const neighborBlips = useMemo(() => {
    const list: {
      idx: number;
      ch: number;
      name: string;
      color: string;
      px: number;
      py: number;
      distM: number;
      walking: boolean;
    }[] = [];

    for (const n of neighbors) {
      if (n.idx === resident.idx) continue;
      const pos = positionAt(n as never, hub as never, nowMin, day);
      const p = project(pos.lat, pos.lng);
      if (p.distM > RADAR_RADIUS_M * 0.96) continue;
      list.push({
        idx: n.idx,
        ch: n.channelNumber,
        name: n.name,
        color: n.color,
        px: p.px,
        py: p.py,
        distM: p.distM,
        walking: pos.walking,
      });
    }
    list.sort((a, b) => b.distM - a.distM);
    return list.slice(-24);
  }, [neighbors, resident.idx, hub, nowMin, day, project]);

  // Camera FOV wedge geometry in SVG coordinates (camAzimuth 0 = North/-Y, clockwise).
  const fovPath = useMemo(() => {
    const coneLen = PLOT_R * 0.72;
    const a1 = camAzimuth - FOV_HALF_RAD;
    const a2 = camAzimuth + FOV_HALF_RAD;
    const x1 = HALF + Math.sin(a1) * coneLen;
    const y1 = HALF - Math.cos(a1) * coneLen;
    const x2 = HALF + Math.sin(a2) * coneLen;
    const y2 = HALF - Math.cos(a2) * coneLen;
    return `M ${HALF} ${HALF} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${coneLen.toFixed(1)} ${coneLen.toFixed(1)} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z`;
  }, [camAzimuth]);

  const streetAddress =
    realLoc?.place?.address?.split(',')[0]?.trim() ||
    realLoc?.streetName ||
    (status.state === 'home' ? resident.homeName.split('·')[0]?.trim() : '') ||
    hub.name;

  if (collapsed) {
    return (
      <div className="geo-radar-hud is-collapsed" role="region" aria-label="Real-world GPS street radar">
        <button
          type="button"
          className="geo-radar-pill mono"
          onClick={toggleCollapsed}
          aria-expanded={false}
          title={`Expand GPS Street Radar · ${streetAddress} (${cLat.toFixed(5)}, ${cLng.toFixed(5)})`}
        >
          <span className="geo-radar-dot" />
          <span>GPS ▾</span>
          <span className="geo-radar-pill-street">{streetAddress}</span>
        </button>
      </div>
    );
  }

  return (
    <div
      className="geo-radar-hud"
      role="region"
      aria-label={`Real-world GPS street radar — ${streetAddress}`}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {/* Top Bezel Header */}
      <div className="geo-radar-head">
        <span className="geo-radar-coords mono" title={`Live GPS: ${cLat.toFixed(5)}, ${cLng.toFixed(5)}`}>
          <span className="geo-radar-dot" />
          {cLat.toFixed(4)}°N
        </span>
        <button
          type="button"
          className="geo-radar-toggle mono"
          onClick={toggleCollapsed}
          aria-expanded={true}
          title="Minimize GPS street radar"
        >
          GPS ▾
        </button>
      </div>

      {/* GTA-Style Metric Street Radar Viewport */}
      <div className="geo-radar-screen">
        <svg
          className="geo-radar-svg"
          viewBox={`0 0 ${SVG_SIZE} ${SVG_SIZE}`}
          aria-label="260m Carolina street radar"
        >
          <defs>
            <clipPath id="geo-radar-clip">
              <rect x="3" y="3" width={SVG_SIZE - 6} height={SVG_SIZE - 6} rx="22" ry="22" />
            </clipPath>
            <radialGradient id="geo-radar-fov-grad" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#d8ff3e" stopOpacity="0.34" />
              <stop offset="68%" stopColor="#d8ff3e" stopOpacity="0.09" />
              <stop offset="100%" stopColor="#d8ff3e" stopOpacity="0" />
            </radialGradient>
          </defs>

          <g clipPath="url(#geo-radar-clip)">
            {/* Dark Editorial Urban Ground + Range Rings */}
            <rect x="0" y="0" width={SVG_SIZE} height={SVG_SIZE} fill="#0a0d12" />
            <circle
              cx={HALF}
              cy={HALF}
              r={PLOT_R * 0.5}
              fill="none"
              stroke="rgba(148, 163, 184, 0.11)"
              strokeWidth="0.8"
              strokeDasharray="2 3"
            />
            <circle
              cx={HALF}
              cy={HALF}
              r={PLOT_R}
              fill="none"
              stroke="rgba(216, 255, 62, 0.12)"
              strokeWidth="0.8"
            />
            <line
              x1={HALF}
              y1={6}
              x2={HALF}
              y2={SVG_SIZE - 6}
              stroke="rgba(148, 163, 184, 0.07)"
              strokeWidth="0.7"
            />
            <line
              x1={6}
              y1={HALF}
              x2={SVG_SIZE - 6}
              y2={HALF}
              stroke="rgba(148, 163, 184, 0.07)"
              strokeWidth="0.7"
            />

            {/* Real Carolina Street Corridors */}
            {streetPolylines.map((pts, i) => (
              <g key={`rd-${i}`}>
                <polyline
                  points={pts}
                  fill="none"
                  stroke="rgba(4, 6, 9, 0.95)"
                  strokeWidth="5.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <polyline
                  points={pts}
                  fill="none"
                  stroke="rgba(45, 55, 72, 0.85)"
                  strokeWidth="3.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </g>
            ))}

            {/* Home Block */}
            {homeBlip ? (
              <g transform={`translate(${homeBlip.px.toFixed(1)}, ${homeBlip.py.toFixed(1)})`}>
                <rect
                  x="-4.5"
                  y="-4.5"
                  width="9"
                  height="9"
                  rx="2"
                  fill={homeBlip.isAtHome ? 'rgba(216, 255, 62, 0.25)' : 'rgba(185, 140, 255, 0.18)'}
                  stroke={homeBlip.isAtHome ? '#d8ff3e' : 'rgba(185, 140, 255, 0.65)'}
                  strokeWidth={homeBlip.isAtHome ? 1.4 : 0.9}
                />
              </g>
            ) : null}

            {/* Real Carolinas Venues (Soft Architectural Blocks + Category Micro-Dots) */}
            {venueBlips.map((v) => (
              <g
                key={v.place.id}
                transform={`translate(${v.px.toFixed(1)}, ${v.py.toFixed(1)})`}
              >
                <title>{`${v.place.name} · ${v.place.address} (${Math.round(v.distM)}m)`}</title>
                <rect
                  x={(-v.w / 2).toFixed(1)}
                  y={(-v.h / 2).toFixed(1)}
                  width={v.w.toFixed(1)}
                  height={v.h.toFixed(1)}
                  rx="2"
                  transform={`rotate(${v.rot})`}
                  fill={
                    v.isCurrent
                      ? 'rgba(216, 255, 62, 0.28)'
                      : v.isDest
                        ? 'rgba(216, 255, 62, 0.16)'
                        : 'rgba(28, 36, 48, 0.90)'
                  }
                  stroke={
                    v.isCurrent
                      ? '#d8ff3e'
                      : v.isDest
                        ? 'rgba(216, 255, 62, 0.85)'
                        : 'rgba(148, 163, 184, 0.32)'
                  }
                  strokeWidth={v.isCurrent ? 1.5 : 0.9}
                />
                <circle
                  cx="0"
                  cy="0"
                  r={v.isCurrent ? 2.7 : 1.9}
                  fill={v.isCurrent || v.isDest ? '#d8ff3e' : v.dotColor}
                />
              </g>
            ))}

            {/* Walking Route Polyline + Destination Waypoint */}
            {walkTelemetry ? (
              <g className="geo-radar-route">
                <polyline
                  points={walkTelemetry.fullPoints}
                  fill="none"
                  stroke="rgba(56, 189, 248, 0.34)"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <polyline
                  points={walkTelemetry.aheadPoints}
                  fill="none"
                  stroke="#d8ff3e"
                  strokeWidth="2.2"
                  strokeDasharray="4 3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <circle
                  cx={walkTelemetry.targetX}
                  cy={walkTelemetry.targetY}
                  r="4.2"
                  fill="rgba(12, 15, 20, 0.92)"
                  stroke="#d8ff3e"
                  strokeWidth="1.6"
                />
                <circle cx={walkTelemetry.targetX} cy={walkTelemetry.targetY} r="1.6" fill="#d8ff3e" />
              </g>
            ) : null}

            {/* Live 3D Camera FOV Cone */}
            <path d={fovPath} fill="url(#geo-radar-fov-grad)" pointerEvents="none" />

            {/* Interactive Live Neighbors (Click to Tune Straight to Their 3D Channel) */}
            {neighborBlips.map((n) => {
              const isHovered = hoveredNpc?.idx === n.idx;
              return (
                <g
                  key={n.idx}
                  className="geo-radar-npc"
                  transform={`translate(${n.px.toFixed(1)}, ${n.py.toFixed(1)})`}
                  style={{ cursor: 'pointer' }}
                  onMouseEnter={() =>
                    setHoveredNpc({ idx: n.idx, name: n.name, ch: n.ch, walking: n.walking })
                  }
                  onMouseLeave={() => setHoveredNpc((cur) => (cur?.idx === n.idx ? null : cur))}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectChannel(n.ch);
                  }}
                >
                  <title>{`${n.name} (${formatCh(n.ch)}) — click to tune in`}</title>
                  <circle cx="0" cy="0" r="7" fill="transparent" />
                  {isHovered ? (
                    <circle
                      cx="0"
                      cy="0"
                      r="5.6"
                      fill="none"
                      stroke="#d8ff3e"
                      strokeWidth="1.3"
                    />
                  ) : null}
                  <circle
                    cx="0"
                    cy="0"
                    r={isHovered ? 3.9 : 3.2}
                    fill={n.color}
                    stroke="#090c10"
                    strokeWidth="1.2"
                  />
                </g>
              );
            })}

            {/* Active Resident Center GPS Marker */}
            <g transform={`translate(${HALF}, ${HALF})`} pointerEvents="none">
              <circle cx="0" cy="0" r="6.8" fill="rgba(216, 255, 62, 0.22)" />
              <g transform={`rotate(${((camAzimuth * 180) / Math.PI).toFixed(1)})`}>
                <path
                  d="M 0 -5.4 L 4.1 4.2 L 0 2.2 L -4.1 4.2 Z"
                  fill="#d8ff3e"
                  stroke="#080a0e"
                  strokeWidth="1.2"
                  strokeLinejoin="round"
                />
              </g>
            </g>
          </g>

          {/* Outer Bezel Frame */}
          <rect
            x="2.5"
            y="2.5"
            width={SVG_SIZE - 5}
            height={SVG_SIZE - 5}
            rx="22"
            ry="22"
            fill="none"
            stroke="rgba(216, 255, 62, 0.36)"
            strokeWidth="1.4"
          />
        </svg>

        {/* Compass North Badge */}
        <span className="geo-radar-north mono" aria-hidden="true">
          N
        </span>

        {/* Scale / Neighbor Count Micro-Tag */}
        <span className="geo-radar-scale mono" aria-hidden="true">
          260m{neighborBlips.length > 0 ? ` · ${neighborBlips.length} live` : ''}
        </span>

        {/* Walking Distance / ETA Telemetry Pill */}
        {walkTelemetry ? (
          <div className="geo-radar-eta mono" title={`Walking to ${walkTelemetry.toName} (${walkTelemetry.progressPct}%)`}>
            🚶 {walkTelemetry.remM}m · {walkTelemetry.etaMin}m ETA
          </div>
        ) : null}

        {/* Hovered Neighbor Instant Tooltip */}
        {hoveredNpc ? (
          <div className="geo-radar-tip">
            <span className="name">{hoveredNpc.name.split(' ')[0]}</span>
            <span className="ch mono">{formatCh(hoveredNpc.ch)}</span>
          </div>
        ) : null}
      </div>

      {/* Real Carolina Street / Address Footer + 1-Click Real View Explorer Toggle */}
      <div className="geo-radar-foot">
        <span className="geo-radar-street" title={realLoc?.place?.address || streetAddress}>
          {streetAddress}
        </span>
        <button
          type="button"
          className="geo-radar-realbtn"
          onClick={onOpenRealView}
          title="Open real street-level photo & OpenStreetMap twin explorer"
        >
          Real View
        </button>
      </div>
    </div>
  );
}
