import 'leaflet/dist/leaflet.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import {
  dayOf,
  formatTownTime,
  minuteOfDay,
  positionAt,
  statusAt,
  type AgentStatus,
} from '../../convex/geo/geometry';
import {
  getRealWorldManifestSync,
  loadRealWorldManifest,
  resolveRealLocation,
  subscribeRealWorldManifest,
  type RealWorldManifest,
} from './stage3d/realworld';
import {
  formatCh,
  type HubDetail,
  type HubSummary,
  type HubWeather,
  type NeighborLite,
  type Place,
  type Resident,
} from './types';

export type { HubDetail, HubSummary, Place, Leg, Resident } from './types';

const PLACE_KIND_LABEL: Record<string, string> = {
  office: 'downtown',
  cafe: 'coffee',
  bakery: 'bakery',
  restaurant: 'dining',
  bar: 'nightlife',
  park: 'park',
  library: 'library',
  market: 'market',
  grocery: 'market',
  shop: 'shop',
  bookstore: 'books',
  museum: 'museum',
  culture: 'venue',
  gym: 'gym',
  church: 'church',
  school: 'campus',
  hotel: 'hotel',
  attraction: 'landmark',
  community: 'community',
  health: 'clinic',
};

const LANDMARK_KINDS = new Set(['church', 'park', 'museum', 'attraction', 'library']);

type HoursSpec = { open: number; close: number; label: string; tone: 'lime' | 'amber' };

const VENUE_HOURS: Record<string, HoursSpec> = {
  hotel: { open: 0, close: 1440, label: 'Open 24h', tone: 'amber' },
  bar: { open: 960, close: 90, label: '4:00p–1:30a', tone: 'amber' },
  restaurant: { open: 660, close: 1350, label: '11:00a–10:30p', tone: 'amber' },
  cafe: { open: 390, close: 1200, label: '6:30a–8:00p', tone: 'amber' },
  bakery: { open: 360, close: 960, label: '6:00a–4:00p', tone: 'amber' },
  market: { open: 450, close: 1260, label: '7:30a–9:00p', tone: 'amber' },
  grocery: { open: 450, close: 1260, label: '7:30a–9:00p', tone: 'amber' },
  shop: { open: 570, close: 1200, label: '9:30a–8:00p', tone: 'amber' },
  bookstore: { open: 570, close: 1200, label: '9:30a–8:00p', tone: 'amber' },
  office: { open: 480, close: 1080, label: '8:00a–6:00p', tone: 'lime' },
  park: { open: 360, close: 1320, label: '6:00a–10:00p', tone: 'lime' },
  attraction: { open: 360, close: 1320, label: '6:00a–10:00p', tone: 'lime' },
  library: { open: 540, close: 1140, label: '9:00a–7:00p', tone: 'lime' },
  museum: { open: 600, close: 1200, label: '10:00a–8:00p', tone: 'lime' },
  culture: { open: 600, close: 1260, label: '10:00a–9:00p', tone: 'lime' },
  church: { open: 450, close: 1140, label: '7:30a–7:00p', tone: 'lime' },
  gym: { open: 330, close: 1320, label: '5:30a–10:00p', tone: 'lime' },
  health: { open: 480, close: 1140, label: '8:00a–7:00p', tone: 'lime' },
  community: { open: 480, close: 1200, label: '8:00a–8:00p', tone: 'lime' },
  school: { open: 450, close: 1080, label: '7:30a–6:00p', tone: 'lime' },
};

const DEFAULT_HOURS: HoursSpec = { open: 480, close: 1200, label: '8:00a–8:00p', tone: 'lime' };

function venueStatusAt(kind: string, nowMin: number): { isOpen: boolean; label: string; tone: 'lime' | 'amber' } {
  const spec = VENUE_HOURS[kind] ?? DEFAULT_HOURS;
  if (spec.open === 0 && spec.close === 1440) {
    return { isOpen: true, label: spec.label, tone: spec.tone };
  }
  const isOpen =
    spec.open < spec.close
      ? nowMin >= spec.open && nowMin < spec.close
      : nowMin >= spec.open || nowMin < spec.close;
  return { isOpen, label: spec.label, tone: spec.tone };
}

function kindGlyphSvg(kind: string): string {
  switch (kind) {
    case 'cafe':
    case 'bakery':
      return '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4h6v3.5a2.5 2.5 0 0 1-2.5 2.5h-1A2.5 2.5 0 0 1 2 7.5V4Z"/><path d="M8 4.8h1.2a1.3 1.3 0 0 1 0 2.6H8"/></svg>';
    case 'restaurant':
      return '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3.5 2v4M2.2 2v2.2a1.3 1.3 0 0 0 2.6 0V2M3.5 6v4M8.8 2v8M8.8 2c-1.4 0-2 .9-2 2.4V6h2"/></svg>';
    case 'bar':
      return '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.2 2.5h7.6L6 6.8 2.2 2.5Z"/><path d="M6 6.8V10M4 10h4"/></svg>';
    case 'park':
    case 'attraction':
      return '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 1.6 7.3 4.7 10.4 6 7.3 7.3 6 10.4 4.7 7.3 1.6 6 4.7 4.7 6 1.6Z"/></svg>';
    case 'church':
      return '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 1.5v3M4.7 2.8h2.6M3 10.5V6.2L6 4.5l3 1.7v4.3H3Z"/></svg>';
    case 'library':
    case 'bookstore':
      return '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M1.8 3h3.4a1 1 0 0 1 .8.4.9.9 0 0 1 .8-.4h3.4v6.6H6.8a.9.9 0 0 0-.8.4 1 1 0 0 0-.8-.4H1.8V3Z"/><path d="M6 3.4v6.4"/></svg>';
    case 'museum':
    case 'culture':
      return '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M1.8 4.5 6 2l4.2 2.5H1.8ZM2.2 10h7.6M3.5 4.5V10M6 4.5V10M8.5 4.5V10"/></svg>';
    case 'market':
    case 'grocery':
    case 'shop':
      return '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4.5h7l-.6 5.5H3.1l-.6-5.5Z"/><path d="M4.3 4.5V3.4a1.7 1.7 0 0 1 3.4 0v1.1"/></svg>';
    case 'gym':
    case 'health':
      return '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M1.6 6h2.2l1.2-2.6 2 5.2L8.2 6h2.2"/></svg>';
    case 'office':
      return '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="2" width="7" height="8.5" rx="1"/><path d="M4.6 4.4h.8M6.6 4.4h.8M4.6 6.6h.8M6.6 6.6h.8"/></svg>';
    default:
      return '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="6" cy="6" r="3.2"/></svg>';
  }
}

type TodPhase = 'dawn' | 'day' | 'dusk' | 'night';

function todPhaseAt(nowMin: number, weather?: HubWeather | null): TodPhase {
  if (nowMin >= 1230 || nowMin < 330) return 'night';
  if (nowMin >= 1035 && nowMin < 1230) return 'dusk';
  if (nowMin >= 330 && nowMin < 465) return 'dawn';
  if (weather && !weather.isDaylight) return 'night';
  return 'day';
}

const LEVEL_MAP_CSS = `
.geo-map-wrap { position: relative; }
.geo-map-wrap.tod-day .leaflet-tile-pane {
  filter: sepia(0.10) saturate(1.06) brightness(0.98) contrast(1.02);
  transition: filter 0.6s ease;
}
.geo-map-wrap.tod-dawn .leaflet-tile-pane {
  filter: sepia(0.24) hue-rotate(-8deg) saturate(1.14) brightness(0.90) contrast(1.04);
  transition: filter 0.6s ease;
}
.geo-map-wrap.tod-dusk .leaflet-tile-pane {
  filter: sepia(0.32) hue-rotate(-14deg) saturate(1.22) brightness(0.82) contrast(1.08);
  transition: filter 0.6s ease;
}
.geo-map-wrap.tod-night .leaflet-tile-pane {
  filter: brightness(0.56) saturate(0.78) hue-rotate(188deg) contrast(1.14);
  transition: filter 0.6s ease;
}
.lvl-tod-tint {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 401;
  transition: background 0.6s ease;
}
.lvl-tod-tint.tod-day {
  background: radial-gradient(circle at 50% 35%, rgba(255, 236, 179, 0.08), rgba(216, 255, 62, 0.03) 70%, transparent 100%);
}
.lvl-tod-tint.tod-dawn {
  background: linear-gradient(180deg, rgba(251, 191, 36, 0.14) 0%, rgba(244, 114, 182, 0.07) 55%, rgba(15, 23, 42, 0.12) 100%);
}
.lvl-tod-tint.tod-dusk {
  background: linear-gradient(180deg, rgba(245, 158, 11, 0.18) 0%, rgba(180, 83, 9, 0.14) 55%, rgba(30, 27, 75, 0.18) 100%);
}
.lvl-tod-tint.tod-night {
  background: radial-gradient(circle at 50% 45%, rgba(30, 41, 99, 0.18) 0%, rgba(12, 19, 54, 0.34) 100%);
}
.pin-place.lvl-pin {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  transform: translate(-11px, -11px);
  cursor: pointer;
}
.pin-place.lvl-pin.is-landmark {
  transform: translate(-14px, -14px);
}
.lvl-pin-core {
  position: relative;
  width: 22px;
  height: 22px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: rgba(12, 15, 20, 0.92);
  border: 1.5px solid #475569;
  color: #64748b;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.55);
  transition: transform 0.14s ease, border-color 0.2s ease, color 0.2s ease, box-shadow 0.2s ease;
  flex-shrink: 0;
}
.pin-place.lvl-pin.is-landmark .lvl-pin-core {
  width: 27px;
  height: 27px;
  border-radius: 8px;
}
.lvl-landmark-ring {
  position: absolute;
  inset: -4px;
  border: 1.5px solid currentColor;
  border-radius: 5px;
  transform: rotate(45deg);
  opacity: 0.65;
  pointer-events: none;
}
.lvl-landmark-star {
  position: absolute;
  top: -6px;
  left: -5px;
  font-size: 9px;
  line-height: 1;
  color: currentColor;
  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.9);
  pointer-events: none;
}
.pin-place.lvl-pin.is-open.tone-lime .lvl-pin-core {
  border-color: #d8ff3e;
  color: #d8ff3e;
  box-shadow: 0 0 0 2px rgba(216, 255, 62, 0.20), 0 3px 10px rgba(0, 0, 0, 0.6);
}
.pin-place.lvl-pin.is-open.tone-amber .lvl-pin-core {
  border-color: #fbbf24;
  color: #fbbf24;
  box-shadow: 0 0 0 2px rgba(251, 191, 36, 0.20), 0 3px 10px rgba(0, 0, 0, 0.6);
}
.pin-place.lvl-pin.is-closed .lvl-pin-core {
  background: rgba(15, 20, 28, 0.84);
  border-color: rgba(100, 116, 139, 0.55);
  color: #64748b;
  opacity: 0.82;
}
.pin-place.lvl-pin:hover .lvl-pin-core,
.pin-place.lvl-pin.is-selected .lvl-pin-core {
  transform: scale(1.14);
  border-color: #d8ff3e;
  color: #d8ff3e;
  box-shadow: 0 0 0 3px rgba(216, 255, 62, 0.36), 0 4px 14px rgba(0, 0, 0, 0.75);
  opacity: 1;
}
.lvl-live-badge {
  position: absolute;
  top: -8px;
  right: -14px;
  padding: 1px 5px;
  border-radius: 999px;
  background: #d8ff3e;
  color: #0b0d10;
  font-size: 9px;
  font-weight: 800;
  letter-spacing: 0.02em;
  line-height: 1.25;
  white-space: nowrap;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.65);
  pointer-events: none;
}
.lvl-live-badge.is-empty {
  display: none;
}
.lvl-venue-card {
  position: absolute;
  top: 12px;
  right: 12px;
  width: min(320px, calc(100% - 24px));
  max-height: calc(100% - 64px);
  overflow-y: auto;
  z-index: 650;
  background: rgba(12, 15, 20, 0.95);
  backdrop-filter: blur(10px);
  border: 1px solid rgba(216, 255, 62, 0.38);
  border-radius: 12px;
  padding: 12px 13px;
  color: #f1f5f9;
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65);
}
.lvl-venue-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.lvl-venue-tags {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}
.lvl-tag {
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  padding: 2px 6px;
  border-radius: 5px;
  background: rgba(148, 163, 184, 0.14);
  color: #cbd5e1;
}
.lvl-tag.landmark {
  background: rgba(216, 255, 62, 0.14);
  color: #d8ff3e;
  border: 1px solid rgba(216, 255, 62, 0.32);
}
.lvl-tag.open-lime {
  background: rgba(216, 255, 62, 0.16);
  color: #d8ff3e;
}
.lvl-tag.open-amber {
  background: rgba(251, 191, 36, 0.16);
  color: #fbbf24;
}
.lvl-tag.closed {
  background: rgba(100, 116, 139, 0.18);
  color: #94a3b8;
}
.lvl-close-btn {
  background: transparent;
  border: 1px solid rgba(148, 163, 184, 0.25);
  color: #94a3b8;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  cursor: pointer;
  line-height: 1;
  font-size: 13px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.lvl-close-btn:hover {
  border-color: #d8ff3e;
  color: #d8ff3e;
}
.lvl-venue-name {
  margin-top: 7px;
  font-size: 15px;
  font-weight: 700;
  line-height: 1.25;
  color: #f8fafc;
}
.lvl-venue-addr {
  margin-top: 2px;
  font-size: 11px;
  color: #94a3b8;
}
.lvl-venue-sec {
  margin-top: 10px;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: #94a3b8;
}
.lvl-pill-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}
.lvl-res-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 9px;
  border-radius: 8px;
  border: 1px solid rgba(148, 163, 184, 0.24);
  background: rgba(24, 30, 40, 0.92);
  color: #f1f5f9;
  font-size: 11px;
  cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease, transform 0.12s ease;
}
.lvl-res-pill:hover {
  border-color: #d8ff3e;
  background: rgba(216, 255, 62, 0.12);
  transform: translateY(-1px);
}
.lvl-res-pill.is-onair {
  border-color: rgba(216, 255, 62, 0.72);
  background: rgba(216, 255, 62, 0.14);
}
.lvl-arch-box {
  margin-top: 9px;
  padding: 8px 10px;
  border-radius: 9px;
  background: rgba(18, 23, 32, 0.88);
  border: 1px solid rgba(148, 163, 184, 0.18);
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.lvl-arch-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.lvl-arch-chip {
  font-size: 9.5px;
  font-weight: 600;
  letter-spacing: 0.03em;
  padding: 2px 6px;
  border-radius: 5px;
  background: rgba(148, 163, 184, 0.12);
  color: #cbd5e1;
}
.lvl-arch-chip.accent {
  background: rgba(216, 255, 62, 0.14);
  color: #d8ff3e;
  border: 1px solid rgba(216, 255, 62, 0.28);
}
.lvl-arch-spec {
  font-size: 10.5px;
  color: #94a3b8;
  line-height: 1.35;
}
.pin-person {
  position: relative;
}
.pin-onair-ring,
.pin-onair-tag {
  display: none;
  pointer-events: none;
}
.pin-person.is-onair {
  transform: scale(1.28);
  border-color: #d8ff3e;
  box-shadow: 0 0 0 3px rgba(216, 255, 62, 0.55), 0 3px 12px rgba(0, 0, 0, 0.8);
  z-index: 950;
}
.pin-person.is-onair .pin-onair-ring {
  display: block;
  position: absolute;
  inset: -8px;
  border-radius: 999px;
  border: 2px solid #d8ff3e;
  animation: lvlOnAirPulse 1.7s ease-out infinite;
}
.pin-person.is-onair .pin-onair-tag {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  position: absolute;
  bottom: calc(100% + 5px);
  left: 50%;
  transform: translateX(-50%);
  padding: 1px 5px;
  border-radius: 999px;
  background: #0b0e13;
  border: 1px solid #d8ff3e;
  color: #d8ff3e;
  font-size: 8px;
  font-weight: 800;
  letter-spacing: 0.08em;
  white-space: nowrap;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.75);
}
.pin-person.is-onair .pin-onair-tag::before {
  content: '';
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #ff4d4f;
}
@keyframes lvlOnAirPulse {
  0% { transform: scale(0.82); opacity: 0.95; }
  75% { transform: scale(1.42); opacity: 0; }
  100% { transform: scale(1.42); opacity: 0; }
}
.leaflet-interactive.lvl-walk-ahead {
  animation: lvlWalkDash 1.4s linear infinite;
}
@keyframes lvlWalkDash {
  from { stroke-dashoffset: 22; }
  to { stroke-dashoffset: 0; }
}
@media (prefers-reduced-motion: reduce) {
  .pin-person.is-onair .pin-onair-ring,
  .leaflet-interactive.lvl-walk-ahead {
    animation: none !important;
  }
}
html[data-reduce-motion='1'] .pin-person.is-onair .pin-onair-ring,
html[data-reduce-motion='1'] .leaflet-interactive.lvl-walk-ahead {
  animation: none !important;
}
`;

type MapPerson = Pick<
  Resident | NeighborLite,
  'idx' | 'name' | 'role' | 'color' | 'avatar' | 'day' | 'weekendDay' | 'homeName' | 'homeLat' | 'homeLng'
> & { channelNumber?: number };

type Props = {
  hubs: HubSummary[];
  hub: HubDetail | null;
  residents: MapPerson[];
  minute: number;
  selectedIdx: number | null;
  watchedChannel?: number | null;
  weather?: HubWeather | null;
  followMode?: boolean;
  activeKeys?: Set<string>;
  onSelectHub: (slug: string) => void;
  onSelectAgent: (idx: number) => void;
  onSelectChannel?: (ch: number) => void;
  onWatchChannel?: (ch: number) => void;
};

type WalkVectorEntry = {
  wake: L.Polyline;
  ahead: L.Polyline;
  dest: L.CircleMarker;
};

function resolveMapStopCoords(
  placeId: string,
  placeName: string,
  person: { homeLat: number; homeLng: number },
  hub: HubDetail,
): [number, number] {
  if (placeId === 'home') return [person.homeLat, person.homeLng];
  const byId = hub.places.find((p) => p.id === placeId);
  if (byId) return [byId.lat, byId.lng];
  const byName = hub.places.find((p) => p.name === placeName);
  if (byName) return [byName.lat, byName.lng];
  return [person.homeLat, person.homeLng];
}

function computeWalkSegments(
  hub: HubDetail,
  st: Extract<AgentStatus, { state: 'walking' }>,
  person: { homeLat: number; homeLng: number },
  pos: { lat: number; lng: number },
): {
  wakeCoords: [number, number][];
  aheadCoords: [number, number][];
  destCoord: [number, number];
} {
  const fromPt = resolveMapStopCoords(st.fromPlaceId, st.fromName, person, hub);
  const toPt = resolveMapStopCoords(st.toPlaceId, st.toName, person, hub);
  const curPt: [number, number] = [pos.lat, pos.lng];

  const leg = st.legIndex >= 0 ? hub.legs[st.legIndex] : undefined;
  if (leg && leg.shape && leg.shape.length >= 2) {
    const ordered = (st.reverse ? [...leg.shape].reverse() : leg.shape) as [number, number][];
    const splitIdx = Math.max(
      0,
      Math.min(ordered.length - 1, Math.floor(st.progress * (ordered.length - 1))),
    );
    const wakeSlice = ordered.slice(0, splitIdx + 1);
    const aheadSlice = ordered.slice(splitIdx + 1);
    const destCoord = ordered[ordered.length - 1] ?? toPt;
    return {
      wakeCoords: [...wakeSlice, curPt],
      aheadCoords: [curPt, ...(aheadSlice.length ? aheadSlice : [destCoord])],
      destCoord,
    };
  }

  return {
    wakeCoords: [fromPt, curPt],
    aheadCoords: [curPt, toPt],
    destCoord: toPt,
  };
}

const OSM_TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const OSM_ATTR =
  '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors';

export default function MapCanvas({
  hubs,
  hub,
  residents,
  minute,
  selectedIdx,
  watchedChannel,
  weather,
  followMode = false,
  activeKeys,
  onSelectHub,
  onSelectAgent,
  onSelectChannel,
  onWatchChannel,
}: Props) {
  const el = useRef<HTMLDivElement | null>(null);
  const map = useRef<L.Map | null>(null);
  const placeLayer = useRef<L.LayerGroup | null>(null);
  const routeLayer = useRef<L.LayerGroup | null>(null);
  const liveWalkLayer = useRef<L.LayerGroup | null>(null);
  const hubLayer = useRef<L.LayerGroup | null>(null);
  const homeLayer = useRef<L.LayerGroup | null>(null);
  const placeMarkers = useRef<Map<string, { mk: L.Marker; place: Place }>>(new Map());
  const placeSigs = useRef<Map<string, string>>(new Map());
  const agentMarkers = useRef<Map<number, L.Marker>>(new Map());
  const walkVectors = useRef<Map<number, WalkVectorEntry>>(new Map());
  const selectedPath = useRef<L.LayerGroup | null>(null);
  const reticleMarker = useRef<L.Marker | null>(null);
  const lastViewKey = useRef<string>('');
  const [selectedPlaceId, setSelectedPlaceId] = useState<string | null>(null);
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

  const effectiveWatchedCh = useMemo(() => {
    if (watchedChannel != null) return watchedChannel;
    if (typeof sessionStorage !== 'undefined') {
      try {
        const raw = Number(sessionStorage.getItem('aitown_active_channel') || 0);
        if (raw >= 1 && raw <= 1620) return raw;
      } catch {
        /* ignore */
      }
    }
    return null;
  }, [watchedChannel, hub?.slug, selectedIdx]);

  useEffect(() => {
    setSelectedPlaceId(null);
  }, [hub?.slug]);

  // ---- map bootstrap (animations off prevents Leaflet _leaflet_pos detach races) ----
  useEffect(() => {
    if (!el.current || map.current) return;
    const m = L.map(el.current, {
      zoomControl: !followMode,
      scrollWheelZoom: true,
      preferCanvas: false,
      zoomAnimation: false,
      fadeAnimation: false,
      markerZoomAnimation: false,
      minZoom: 4,
      maxZoom: 19,
    }).setView([34.8, -80.9], 7);
    L.tileLayer(OSM_TILES, {
      attribution: OSM_ATTR,
      maxZoom: 19,
      detectRetina: true,
    }).addTo(m);
    placeLayer.current = L.layerGroup().addTo(m);
    routeLayer.current = L.layerGroup().addTo(m);
    liveWalkLayer.current = L.layerGroup().addTo(m);
    homeLayer.current = L.layerGroup().addTo(m);
    hubLayer.current = L.layerGroup().addTo(m);
    selectedPath.current = L.layerGroup().addTo(m);
    map.current = m;
    const syncLabels = () => {
      if (!map.current) return;
      const zoom = m.getZoom();
      m.getContainer().classList.toggle('labels-off', zoom < 16);
      m.getContainer().classList.toggle('minorlabels-off', zoom < 17);
      m.getContainer().classList.toggle('hublabels-off', zoom < 8);
    };
    m.on('zoomend', syncLabels);
    m.on('click', () => setSelectedPlaceId(null));
    syncLabels();
    const timer = window.setTimeout(() => {
      if (map.current) map.current.invalidateSize({ animate: false });
    }, 80);
    const onResize = () => {
      if (map.current) map.current.invalidateSize({ animate: false });
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('resize', onResize);
      try {
        m.stop();
        m.off();
        m.remove();
      } catch {
        /* ignore Leaflet cleanup during fast unmount */
      }
      map.current = null;
      reticleMarker.current = null;
      lastViewKey.current = '';
    };
  }, [followMode]);

  // ---- overview: one pin per office ----
  useEffect(() => {
    const m = map.current;
    const layer = hubLayer.current;
    if (!m || !layer) return;
    layer.clearLayers();
    if (hub) return;
    const bounds: L.LatLngExpression[] = [];
    for (const h of hubs) {
      bounds.push([h.lat, h.lng]);
      const wx = h.weather ? ` · ${Math.round(h.weather.tempF)}°F` : '';
      const icon = L.divIcon({
        className: '',
        html: `<div class="pin-hub-wrap">
            <div class="pin-hub"></div>
            <div class="pin-hub-label">${escapeHtml(h.name)}${wx}</div>
          </div>`,
        iconSize: [0, 0],
        iconAnchor: [0, 0],
      });
      L.marker([h.lat, h.lng], { icon, riseOnHover: true })
        .bindTooltip(
          `<b>${escapeHtml(h.name)}, ${escapeHtml(h.state)}</b><br/>${h.agentCount} residents · ${h.placeCount} real places${
            h.weather ? `<br/>${Math.round(h.weather.tempF)}°F · ${escapeHtml(h.weather.condition)}` : ''
          }`,
          { direction: 'top', offset: [0, -14] },
        )
        .on('click', () => onSelectHub(h.slug))
        .addTo(layer);
    }
    if (bounds.length) m.fitBounds(L.latLngBounds(bounds).pad(0.18), { animate: false });
  }, [hubs, hub, onSelectHub]);

  // ---- a hub is selected: real places, real walks, neighborhood homes, residents ----
  useEffect(() => {
    const m = map.current;
    if (!m || !placeLayer.current || !routeLayer.current || !homeLayer.current || !liveWalkLayer.current) return;
    placeLayer.current.clearLayers();
    routeLayer.current.clearLayers();
    liveWalkLayer.current.clearLayers();
    walkVectors.current.clear();
    homeLayer.current.clearLayers();
    placeMarkers.current.clear();
    placeSigs.current.clear();
    agentMarkers.current.forEach((mk) => mk.remove());
    agentMarkers.current.clear();
    selectedPath.current?.clearLayers();
    reticleMarker.current = null;
    if (!hub) return;

    for (const leg of hub.legs) {
      if (!leg.shape?.length) continue;
      L.polyline(
        leg.shape as [number, number][],
        { color: 'rgba(255,255,255,0.20)', weight: 2.5, opacity: 0.85, interactive: false },
      ).addTo(routeLayer.current);
    }

    const now = minuteOfDay(minute);
    const day = dayOf(minute);
    const liveCounts = new Map<string, number>();
    for (const r of residents) {
      const s = statusAt(r as never, now, day);
      if (s.state === 'at') {
        liveCounts.set(s.placeName, (liveCounts.get(s.placeName) ?? 0) + 1);
      }
    }

    const labelEntries: { mk: L.Marker; lat: number; lng: number; w: number; rank: number }[] = [];
    const layoutLabels = () => {
      if (!map.current) return;
      const zoom = m.getZoom();
      const shown: { x1: number; y1: number; x2: number; y2: number }[] = [];
      for (const e of [...labelEntries].sort((a, b) => a.rank - b.rank)) {
        const elNode = e.mk.getElement()?.querySelector('.lbl') as HTMLElement | null;
        if (!elNode) continue;
        if (zoom < 16 || (zoom < 17 && e.rank >= 1)) {
          elNode.classList.remove('lbl-hidden');
          continue;
        }
        const pt = m.latLngToContainerPoint([e.lat, e.lng]);
        const box = { x1: pt.x + 18, x2: pt.x + 18 + e.w, y1: pt.y - 9, y2: pt.y + 9 };
        const hit = shown.some(
          (b) => box.x1 < b.x2 + 4 && box.x2 > b.x1 - 4 && box.y1 < b.y2 + 2 && box.y2 > b.y1 - 2,
        );
        elNode.classList.toggle('lbl-hidden', hit);
        if (!hit) shown.push(box);
      }
    };
    const relayout = () => layoutLabels();

    for (const [placeIdx, p] of hub.places.entries()) {
      const isLandmark = LANDMARK_KINDS.has(p.kind);
      const hrs = venueStatusAt(p.kind, now);
      const liveHere = liveCounts.get(p.name) ?? 0;
      const cls = [
        'pin-place',
        'lvl-pin',
        placeIdx >= 6 && !isLandmark ? 'minor' : '',
        p.kind === 'office' ? 'office' : '',
        isLandmark ? 'is-landmark' : '',
        hrs.isOpen ? `is-open tone-${hrs.tone}` : 'is-closed',
      ]
        .filter(Boolean)
        .join(' ');
      const landmarkDecor = isLandmark
        ? '<span class="lvl-landmark-ring"></span><span class="lvl-landmark-star">&#10022;</span>'
        : '';
      const badgeCls = liveHere > 0 ? 'lvl-live-badge' : 'lvl-live-badge is-empty';
      const badgeTxt = liveHere > 0 ? `${liveHere} live` : '';
      const icon = L.divIcon({
        className: '',
        html: `<div class="${cls}"><div class="lvl-pin-core">${landmarkDecor}${kindGlyphSvg(
          p.kind,
        )}<span class="${badgeCls}">${escapeHtml(badgeTxt)}</span></div><div class="lbl">${escapeHtml(
          p.name,
        )}</div></div>`,
        iconSize: [0, 0],
        iconAnchor: [0, 0],
      });
      const kindLabel = p.label ?? PLACE_KIND_LABEL[p.kind] ?? p.kind;
      const statusLine = `${hrs.isOpen ? 'Open' : 'Closed'} · ${hrs.label}${
        liveHere > 0 ? ` · ${liveHere} live` : ''
      }`;
      const mk = L.marker([p.lat, p.lng], {
        icon,
        zIndexOffset: p.kind === 'office' ? 720 : isLandmark ? 520 : 240,
      })
        .bindTooltip(
          `<b>${escapeHtml(p.name)}</b>${isLandmark ? ' · ✦ Landmark' : ''}<br/>${escapeHtml(
            kindLabel,
          )} · ${escapeHtml(statusLine)}<br/><span style="color:#97a0a7">${escapeHtml(p.address)}</span>`,
          { direction: 'top', offset: [0, -12], opacity: 1 },
        )
        .on('click', (ev) => {
          L.DomEvent.stopPropagation(ev);
          setSelectedPlaceId((prev) => (prev === p.id ? null : p.id));
        })
        .addTo(placeLayer.current!);
      placeMarkers.current.set(p.id, { mk, place: p });
      placeSigs.current.set(p.id, `${hrs.isOpen ? 1 : 0}:${liveHere}:0`);
      labelEntries.push({
        mk,
        lat: p.lat,
        lng: p.lng,
        w: Math.min(180, 14 + p.name.length * 5.6),
        rank: p.kind === 'office' ? -2 : isLandmark ? 0 : placeIdx,
      });
    }
    layoutLabels();
    m.on('zoomend moveend', relayout);

    for (const r of residents) {
      L.circleMarker([r.homeLat, r.homeLng], {
        radius: 2.2,
        color: 'rgba(185, 140, 255, 0.35)',
        fillColor: '#b98cff',
        fillOpacity: 0.25,
        weight: 1,
        interactive: false,
      }).addTo(homeLayer.current!);

      const pos = positionAt(r as never, hub as never, now, day);
      const ch = r.channelNumber ?? (hub.order ?? 0) * 108 + r.idx + 1;
      const isHot = activeKeys?.has(`${hub.slug}:${r.idx}`);
      const isOnAir = effectiveWatchedCh != null && ch === effectiveWatchedCh;
      const icon = L.divIcon({
        className: '',
        html: `<div class="pin-person${isHot ? ' hot' : ''}${pos.walking ? ' walking' : ''}${isOnAir ? ' is-onair' : ''}" style="background:${r.color}"><span class="pin-onair-ring"></span><span class="pin-onair-tag">ON AIR</span>${escapeHtml(r.avatar)}</div>`,
        iconSize: [22, 22],
        iconAnchor: [11, 11],
      });
      const chBadge = `CH ${String(ch).padStart(4, '0')}${isOnAir ? ' · ON AIR' : ''} · `;
      const mk = L.marker([pos.lat, pos.lng], {
        icon,
        zIndexOffset: isOnAir ? 1600 : 400,
      })
        .bindTooltip(`${chBadge}${escapeHtml(r.name)} — ${escapeHtml(r.role)}`, {
          direction: 'top',
          offset: [0, -12],
        })
        .on('click', (ev) => {
          L.DomEvent.stopPropagation(ev);
          onSelectAgent(r.idx);
        })
        .addTo(m);
      agentMarkers.current.set(r.idx, mk);
    }

    if (!followMode) {
      m.setView([hub.lat, hub.lng], 15, { animate: false });
    }
    m.invalidateSize({ animate: false });
    return () => {
      m.off('zoomend moveend', relayout);
    };
  }, [hub?.slug]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- sync venue open/closed colors & "N live" badges per whole sim-minute ----
  const minuteBucket = Math.floor(minuteOfDay(minute));
  const currentDay = dayOf(minute);
  useEffect(() => {
    if (!hub || !placeMarkers.current.size) return;
    const liveCounts = new Map<string, number>();
    for (const r of residents) {
      const s = statusAt(r as never, minuteBucket, currentDay);
      if (s.state === 'at') {
        liveCounts.set(s.placeName, (liveCounts.get(s.placeName) ?? 0) + 1);
      }
    }
    for (const [id, { mk, place }] of placeMarkers.current.entries()) {
      const hrs = venueStatusAt(place.kind, minuteBucket);
      const liveHere = liveCounts.get(place.name) ?? 0;
      const isSelected = selectedPlaceId === id;
      const sig = `${hrs.isOpen ? 1 : 0}:${liveHere}:${isSelected ? 1 : 0}`;
      if (placeSigs.current.get(id) === sig) continue;
      placeSigs.current.set(id, sig);

      const root = mk.getElement()?.querySelector('.lvl-pin') as HTMLElement | null;
      if (root) {
        root.classList.toggle('is-open', hrs.isOpen);
        root.classList.toggle('is-closed', !hrs.isOpen);
        root.classList.toggle('tone-lime', hrs.isOpen && hrs.tone === 'lime');
        root.classList.toggle('tone-amber', hrs.isOpen && hrs.tone === 'amber');
        root.classList.toggle('is-selected', isSelected);
        const badge = root.querySelector('.lvl-live-badge') as HTMLElement | null;
        if (badge) {
          badge.textContent = liveHere > 0 ? `${liveHere} live` : '';
          badge.classList.toggle('is-empty', liveHere === 0);
        }
      }
      const isLandmark = LANDMARK_KINDS.has(place.kind);
      const kindLabel = place.label ?? PLACE_KIND_LABEL[place.kind] ?? place.kind;
      const statusLine = `${hrs.isOpen ? 'Open' : 'Closed'} · ${hrs.label}${
        liveHere > 0 ? ` · ${liveHere} live` : ''
      }`;
      mk.setTooltipContent(
        `<b>${escapeHtml(place.name)}</b>${isLandmark ? ' · ✦ Landmark' : ''}<br/>${escapeHtml(
          kindLabel,
        )} · ${escapeHtml(statusLine)}<br/><span style="color:#97a0a7">${escapeHtml(place.address)}</span>`,
      );
      mk.setZIndexOffset(
        isSelected ? 1200 : place.kind === 'office' ? 720 : isLandmark ? 520 : liveHere > 0 ? 360 : 240,
      );
    }
  }, [hub, residents, minuteBucket, currentDay, selectedPlaceId]);

  // ---- draw selected resident's route & center camera cleanly when resident changes ----
  useEffect(() => {
    const layer = selectedPath.current;
    const m = map.current;
    if (!hub || !layer || !m) return;
    layer.clearLayers();
    reticleMarker.current = null;
    if (selectedIdx == null) {
      lastViewKey.current = '';
      return;
    }
    const r = residents.find((x) => x.idx === selectedIdx);
    if (!r) return;

    const points: [number, number][] = [[r.homeLat, r.homeLng]];
    const stops = currentDay % 7 >= 5 && r.weekendDay?.length ? r.weekendDay : r.day;
    for (const stop of stops) {
      if (stop.kind === 'home') {
        points.push([r.homeLat, r.homeLng]);
      } else {
        const pl = hub.places.find((p) => p.id === stop.placeId || p.name === stop.placeName);
        if (pl) points.push([pl.lat, pl.lng]);
      }
    }
    if (points.length >= 2) {
      L.polyline(points, { color: r.color, weight: 3, opacity: 0.72, dashArray: '5 5', interactive: false }).addTo(layer);
    }

    L.circleMarker([r.homeLat, r.homeLng], {
      radius: 6,
      color: '#b98cff',
      fillColor: '#b98cff',
      fillOpacity: 0.35,
      weight: 2,
      interactive: false,
    })
      .bindTooltip(`Home: ${escapeHtml(r.homeName)}`)
      .addTo(layer);

    const now = minuteOfDay(minute);
    const pos = positionAt(r as never, hub as never, now, currentDay);
    reticleMarker.current = L.marker([pos.lat, pos.lng], {
      icon: L.divIcon({
        className: '',
        html: `<div class="cam-reticle" style="border-color:${r.color};background:${r.color}22"></div>`,
        iconSize: [44, 44],
        iconAnchor: [22, 22],
      }),
      interactive: false,
      zIndexOffset: 300,
    }).addTo(layer);

    const key = `${hub.slug}:${r.idx}`;
    if (lastViewKey.current !== key) {
      lastViewKey.current = key;
      m.setView([pos.lat, pos.lng], followMode ? 17 : 16, { animate: false });
      window.setTimeout(() => {
        if (map.current) map.current.invalidateSize({ animate: false });
      }, 60);
    }
  }, [selectedIdx, hub?.slug, currentDay, followMode]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- 1Hz tick: move markers, live street transit vectors & reticle smoothly without tearing down layers ----
  useEffect(() => {
    const m = map.current;
    const walkLayer = liveWalkLayer.current;
    if (!hub || !m) return;
    const now = minuteOfDay(minute);
    const day = dayOf(minute);
    const seenWalkers = new Set<number>();

    for (const r of residents) {
      const mk = agentMarkers.current.get(r.idx);
      const ch = r.channelNumber ?? (hub.order ?? 0) * 108 + r.idx + 1;
      const isOnAir = effectiveWatchedCh != null && ch === effectiveWatchedCh;
      const isSelected = selectedIdx === r.idx;
      const isHot = Boolean(activeKeys?.has(`${hub.slug}:${r.idx}`));
      const st = statusAt(r as never, now, day);
      const pos = positionAt(r as never, hub as never, now, day);

      if (mk) {
        mk.setLatLng([pos.lat, pos.lng]);
        const node = mk.getElement()?.querySelector('.pin-person') as HTMLElement | null;
        if (node) {
          node.classList.toggle('walking', pos.walking);
          node.classList.toggle('selected', isSelected);
          node.classList.toggle('hot', isHot);
          node.classList.toggle('is-onair', isOnAir);
        }
        mk.setZIndexOffset(isOnAir ? 1600 : isSelected ? 1400 : pos.walking ? 520 : 400);
      }

      if (walkLayer && st.state === 'walking') {
        seenWalkers.add(r.idx);
        const { wakeCoords, aheadCoords, destCoord } = computeWalkSegments(hub, st, r, pos);
        const emphasis = isOnAir || isSelected || isHot;
        const aheadColor = emphasis ? '#d8ff3e' : '#38bdf8';
        const wakeColor = emphasis ? 'rgba(216, 255, 62, 0.34)' : 'rgba(56, 189, 248, 0.28)';
        const existing = walkVectors.current.get(r.idx);
        if (existing) {
          existing.wake.setLatLngs(wakeCoords);
          existing.wake.setStyle({ color: wakeColor, weight: emphasis ? 2.4 : 1.7 });
          existing.ahead.setLatLngs(aheadCoords);
          existing.ahead.setStyle({
            color: aheadColor,
            weight: emphasis ? 3 : 2,
            opacity: emphasis ? 0.92 : 0.68,
          });
          existing.dest.setLatLng(destCoord);
          existing.dest.setStyle({ color: aheadColor, fillColor: aheadColor });
        } else {
          const wake = L.polyline(wakeCoords, {
            color: wakeColor,
            weight: emphasis ? 2.4 : 1.7,
            dashArray: '3 5',
            interactive: false,
          }).addTo(walkLayer);
          const ahead = L.polyline(aheadCoords, {
            color: aheadColor,
            weight: emphasis ? 3 : 2,
            opacity: emphasis ? 0.92 : 0.68,
            dashArray: '5 6',
            className: 'lvl-walk-ahead',
            interactive: false,
          }).addTo(walkLayer);
          const dest = L.circleMarker(destCoord, {
            radius: emphasis ? 3.8 : 2.6,
            color: aheadColor,
            fillColor: aheadColor,
            fillOpacity: emphasis ? 0.85 : 0.55,
            weight: 1.2,
            interactive: false,
          }).addTo(walkLayer);
          walkVectors.current.set(r.idx, { wake, ahead, dest });
        }
      }

      if (isSelected) {
        reticleMarker.current?.setLatLng([pos.lat, pos.lng]);
        if (followMode && pos.walking) {
          m.panTo([pos.lat, pos.lng], { animate: false });
        }
      }
    }

    for (const [idx, vec] of walkVectors.current.entries()) {
      if (!seenWalkers.has(idx)) {
        vec.wake.remove();
        vec.ahead.remove();
        vec.dest.remove();
        walkVectors.current.delete(idx);
      }
    }
  }, [minute, residents, hub, selectedIdx, effectiveWatchedCh, activeKeys, followMode]);

  const selectedVenueDetail = useMemo(() => {
    if (!hub || !selectedPlaceId) return null;
    const place = hub.places.find((p) => p.id === selectedPlaceId);
    if (!place) return null;
    const hrs = venueStatusAt(place.kind, minuteBucket);
    const isLandmark = LANDMARK_KINDS.has(place.kind);
    const realVenue = resolveRealLocation(
      realManifest,
      hub.slug,
      place.id,
      place.name,
      place.lat,
      place.lng,
      0,
    );
    const atHere: { person: MapPerson; ch: number; activity?: string; isOnAir: boolean }[] = [];
    const walkingHere: { person: MapPerson; ch: number; pct: number; etaMin: number; isOnAir: boolean }[] = [];
    const scheduledLater: { person: MapPerson; ch: number; arrive: number; isOnAir: boolean }[] = [];

    for (const r of residents) {
      const ch = r.channelNumber ?? (hub.order ?? 0) * 108 + r.idx + 1;
      const isOnAir = effectiveWatchedCh != null && ch === effectiveWatchedCh;
      const s = statusAt(r as never, minuteBucket, currentDay);
      if (s.state === 'at' && s.placeName === place.name) {
        atHere.push({ person: r, ch, activity: s.activity, isOnAir });
      } else if (s.state === 'walking' && s.toName === place.name) {
        walkingHere.push({
          person: r,
          ch,
          pct: Math.round(s.progress * 100),
          etaMin: Math.max(1, Math.round(s.etaMinutes)),
          isOnAir,
        });
      } else {
        const stops = currentDay % 7 >= 5 && r.weekendDay?.length ? r.weekendDay : r.day;
        const upcoming = stops.find(
          (st) => st.kind !== 'home' && (st.placeId === place.id || st.placeName === place.name) && st.arrive > minuteBucket,
        );
        if (upcoming) {
          scheduledLater.push({ person: r, ch, arrive: upcoming.arrive, isOnAir });
        }
      }
    }
    scheduledLater.sort((a, b) => a.arrive - b.arrive);
    return {
      place,
      hrs,
      isLandmark,
      realVenue,
      kindLabel: place.label ?? PLACE_KIND_LABEL[place.kind] ?? place.kind,
      atHere,
      walkingHere,
      scheduledLater: scheduledLater.slice(0, 4),
    };
  }, [hub, selectedPlaceId, residents, minuteBucket, currentDay, realManifest, effectiveWatchedCh]);

  const statusChips = useMemo(() => {
    if (!hub) return [];
    const now = minuteOfDay(minute);
    const day = dayOf(minute);
    let walking = 0;
    let outside = 0;
    let home = 0;
    for (const r of residents) {
      const s = statusAt(r as never, now, day);
      if (s.state === 'walking') walking++;
      if (s.state === 'home') home++;
      else outside++;
    }
    const openVenues = hub.places.filter((p) => venueStatusAt(p.kind, now).isOpen).length;
    const wx = weather ? [`${Math.round(weather.tempF)}°F · ${weather.condition}`] : [];
    return [
      ...wx,
      `${openVenues}/${hub.places.length} venues open`,
      `${outside} out · ${walking} walking · ${home} at home`,
    ];
  }, [hub, residents, minute, weather]);

  const nowMin = minuteOfDay(minute);
  const todPhase = todPhaseAt(nowMin, weather);
  const isNight = todPhase === 'night' || (weather ? !weather.isDaylight : nowMin >= 1140 || nowMin < 390);
  const isRaining = Boolean(weather?.isRaining);

  const handleResidentTune = (person: MapPerson, ch: number) => {
    const tune = onSelectChannel ?? onWatchChannel;
    if (tune) {
      tune(ch);
    } else {
      onSelectAgent(person.idx);
    }
  };

  return (
    <div className={`geo-map-wrap tod-${todPhase}${isNight ? ' cam-night' : ''}${isRaining ? ' cam-rain' : ''}`}>
      <style>{LEVEL_MAP_CSS}</style>
      <div className="geo-map" ref={el} />
      <div className={`lvl-tod-tint tod-${todPhase}`} aria-hidden="true" />
      {isRaining ? <div className="cam-rain-fx" aria-hidden="true" /> : null}

      {selectedVenueDetail ? (
        <div
          className="lvl-venue-card"
          role="dialog"
          aria-label={selectedVenueDetail.place.name}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="lvl-venue-top">
            <div className="lvl-venue-tags">
              <span className="lvl-tag">{selectedVenueDetail.kindLabel}</span>
              {selectedVenueDetail.isLandmark ? <span className="lvl-tag landmark">✦ Landmark</span> : null}
              <span
                className={`lvl-tag ${
                  selectedVenueDetail.hrs.isOpen ? `open-${selectedVenueDetail.hrs.tone}` : 'closed'
                }`}
              >
                {selectedVenueDetail.hrs.isOpen ? '● Open' : '○ Closed'} · {selectedVenueDetail.hrs.label}
              </span>
            </div>
            <button
              type="button"
              className="lvl-close-btn"
              onClick={() => setSelectedPlaceId(null)}
              aria-label="Close venue card"
            >
              ×
            </button>
          </div>

          <div className="lvl-venue-name">{selectedVenueDetail.place.name}</div>
          <div className="lvl-venue-addr">{selectedVenueDetail.place.address}</div>

          {selectedVenueDetail.realVenue ? (
            <div className="lvl-arch-box">
              <div className="lvl-arch-chips">
                <span className="lvl-arch-chip accent">
                  {selectedVenueDetail.realVenue.levels}-story {selectedVenueDetail.realVenue.material}
                </span>
                <span className="lvl-arch-chip">
                  {selectedVenueDetail.realVenue.roofShape} roof
                </span>
                {selectedVenueDetail.realVenue.historic ? (
                  <span className="lvl-arch-chip accent">Historic</span>
                ) : null}
                {selectedVenueDetail.realVenue.outdoorSeating ? (
                  <span className="lvl-arch-chip">Outdoor patio</span>
                ) : null}
                {selectedVenueDetail.realVenue.blueprint?.brand.rating ? (
                  <span className="lvl-arch-chip">
                    ★ {selectedVenueDetail.realVenue.blueprint.brand.rating.toFixed(1)}
                  </span>
                ) : null}
              </div>
              {selectedVenueDetail.realVenue.blueprint?.brand.signatureItems?.length ? (
                <div className="lvl-arch-spec">
                  Known for:{' '}
                  <span style={{ color: '#e2e8f0' }}>
                    {selectedVenueDetail.realVenue.blueprint.brand.signatureItems.slice(0, 3).join(' · ')}
                  </span>
                </div>
              ) : (
                <div className="lvl-arch-spec">
                  {selectedVenueDetail.realVenue.archStyle} · {selectedVenueDetail.realVenue.streetName}
                </div>
              )}
            </div>
          ) : null}

          {selectedVenueDetail.atHere.length > 0 ? (
            <>
              <div className="lvl-venue-sec">
                Here right now ({selectedVenueDetail.atHere.length}) — 1-click tune in
              </div>
              <div className="lvl-pill-list">
                {selectedVenueDetail.atHere.map(({ person, ch, isOnAir }) => (
                  <button
                    key={person.idx}
                    type="button"
                    className={`lvl-res-pill${isOnAir ? ' is-onair' : ''}`}
                    onClick={() => handleResidentTune(person, ch)}
                    title={`Tune to ${formatCh(ch)} · ${person.role}`}
                  >
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 99,
                        background: person.color,
                        display: 'inline-block',
                        flexShrink: 0,
                      }}
                    />
                    <span>{person.name}</span>
                    <span className="mono" style={{ color: '#d8ff3e', fontSize: 10, fontWeight: 700 }}>
                      {isOnAir ? '● ON AIR' : `▶ ${formatCh(ch)}`}
                    </span>
                  </button>
                ))}
              </div>
            </>
          ) : null}

          {selectedVenueDetail.walkingHere.length > 0 ? (
            <>
              <div className="lvl-venue-sec">En route ({selectedVenueDetail.walkingHere.length})</div>
              <div className="lvl-pill-list">
                {selectedVenueDetail.walkingHere.map(({ person, ch, pct, etaMin, isOnAir }) => (
                  <button
                    key={person.idx}
                    type="button"
                    className={`lvl-res-pill${isOnAir ? ' is-onair' : ''}`}
                    onClick={() => handleResidentTune(person, ch)}
                    title={`Tune to ${formatCh(ch)} · walking (${pct}%, ${etaMin}m ETA)`}
                  >
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 99,
                        background: person.color,
                        display: 'inline-block',
                        flexShrink: 0,
                      }}
                    />
                    <span>
                      {person.name.split(' ')[0]}{' '}
                      <span style={{ color: '#38bdf8' }}>
                        → {pct}% ({etaMin}m)
                      </span>
                    </span>
                    <span className="mono" style={{ color: '#d8ff3e', fontSize: 10, fontWeight: 700 }}>
                      {isOnAir ? '● ON AIR' : `▶ ${formatCh(ch)}`}
                    </span>
                  </button>
                ))}
              </div>
            </>
          ) : null}

          {selectedVenueDetail.atHere.length === 0 && selectedVenueDetail.walkingHere.length === 0 ? (
            selectedVenueDetail.scheduledLater.length > 0 ? (
              <>
                <div className="lvl-venue-sec">Next regulars arriving today</div>
                <div className="lvl-pill-list">
                  {selectedVenueDetail.scheduledLater.map(({ person, ch, arrive, isOnAir }) => (
                    <button
                      key={person.idx}
                      type="button"
                      className={`lvl-res-pill${isOnAir ? ' is-onair' : ''}`}
                      onClick={() => handleResidentTune(person, ch)}
                      title={`Tune to ${formatCh(ch)} · arrives ${formatTownTime(arrive)}`}
                    >
                      <span
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: 99,
                          background: person.color,
                          display: 'inline-block',
                          flexShrink: 0,
                        }}
                      />
                      <span>
                        {person.name.split(' ')[0]}{' '}
                        <span style={{ color: '#94a3b8' }}>@ {formatTownTime(arrive)}</span>
                      </span>
                      <span className="mono" style={{ color: '#d8ff3e', fontSize: 10, fontWeight: 700 }}>
                        {isOnAir ? '● ON AIR' : `▶ ${formatCh(ch)}`}
                      </span>
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <div className="lvl-venue-addr" style={{ marginTop: 10 }}>
                Quiet right now — no residents are inside or walking over yet.
              </div>
            )
          ) : null}
        </div>
      ) : null}

      {!followMode ? (
        <div className="geo-map-overlay">
          {hub ? (
            statusChips.map((c) => (
              <span className="geo-chip" key={c}>
                {c}
              </span>
            ))
          ) : (
            <span className="geo-chip">pick a town on the left · open the map</span>
          )}
        </div>
      ) : null}
    </div>
  );
}

function escapeHtml(s: string) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
