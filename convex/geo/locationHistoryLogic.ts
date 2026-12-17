import {
  MINUTES_PER_DAY,
  TOWN_EPOCH,
  dayOf,
  dayScheduleFor,
  dayShift,
  isWorkingAtVenue,
  minuteOfDay,
  pointAlong,
  statusAt,
  townDate,
} from './geometry';

/**
 * Pure WGS84 GPS Mathematics, OSRM Polyline Breadcrumb Synthesizer, and
 * Google Location History (`Timeline.json`, `Records.json`, `GPX 1.1`) Codecs.
 *
 * Zero Node-only or Convex-server imports so this module runs identically in
 * Convex V8 queries/mutations, HTTP routes, browser React views, and Jest.
 */

export const WGS84_EARTH_RADIUS_M = 6_371_008.8;

export type SemanticLocationType = 'TYPE_HOME' | 'TYPE_WORK' | 'TYPE_VISIT';
export type TimelineActivityType = 'WALKING' | 'STILL' | 'IN_VEHICLE';
export type LocationHistorySource =
  | 'google_timeline_sim'
  | 'google_takeout'
  | 'phone_farm_gps'
  | 'operator';

export interface GpsWaypoint {
  lat: number;
  lng: number;
  latE7: number;
  lngE7: number;
  timestampMs: number;
  timestampIso: string;
  accuracyM: number;
  speedMps: number;
  bearingDeg: number;
  placeName: string;
  address?: string;
  semanticType: SemanticLocationType | 'WALKING';
  activityType: TimelineActivityType;
  source: LocationHistorySource;
}

export interface LocationVisitSegment {
  placeId: string;
  placeName: string;
  kind: string;
  semanticType: SemanticLocationType;
  address: string;
  osmId?: string;
  lat: number;
  lng: number;
  latE7: number;
  lngE7: number;
  accuracyM: number;
  confidence: number;
  startMinute: number;
  endMinute: number;
  durationMinutes: number;
  startTimeMs: number;
  endTimeMs: number;
  startTimeIso: string;
  endTimeIso: string;
  activity?: string;
  osmUrl: string;
}

export interface LocationActivitySegment {
  activityType: TimelineActivityType;
  fromPlaceName: string;
  toPlaceName: string;
  startLat: number;
  startLng: number;
  endLat: number;
  endLng: number;
  distanceMeters: number;
  durationMinutes: number;
  avgSpeedMps: number;
  bearingDeg: number;
  compass: string;
  startMinute: number;
  endMinute: number;
  startTimeMs: number;
  endTimeMs: number;
  startTimeIso: string;
  endTimeIso: string;
  waypoints: GpsWaypoint[];
}

export interface DayLocationHistory {
  dayNumber: number;
  dateIso: string;
  dateLabel: string;
  shortDate: string;
  visits: LocationVisitSegment[];
  activities: LocationActivitySegment[];
  fixes: GpsWaypoint[];
  summary: {
    totalDistanceMeters: number;
    visitCount: number;
    walkingMinutes: number;
    boundingBox: {
      minLat: number;
      maxLat: number;
      minLng: number;
      maxLng: number;
    };
  };
}

export interface LiveGpsFix extends GpsWaypoint {
  compass: string;
  osmUrl: string;
  geoUri: string;
}

export interface LocationResidentInput {
  idx: number;
  channelNumber?: number;
  name: string;
  role?: string;
  workplace?: string;
  homeName: string;
  homeLat: number;
  homeLng: number;
  day: Array<{
    placeId: string;
    placeName: string;
    kind: string;
    arrive: number;
    depart: number;
    leg: number;
    reverse?: boolean;
    activity?: string;
  }>;
  weekendDay?: Array<{
    placeId: string;
    placeName: string;
    kind: string;
    arrive: number;
    depart: number;
    leg: number;
    reverse?: boolean;
    activity?: string;
  }>;
}

export interface LocationHubInput {
  slug: string;
  name: string;
  city: string;
  state: string;
  lat: number;
  lng: number;
  places: Array<{
    id: string;
    name: string;
    kind: string;
    address: string;
    lat: number;
    lng: number;
    osm?: string;
  }>;
  legs: Array<{
    from: number;
    to: number;
    distanceM: number;
    durationS: number;
    shape: number[][];
  }>;
}

export function toE7(deg: number): number {
  return Math.round(deg * 1e7);
}

export function roundCoord(deg: number): number {
  return Math.round(deg * 1_000_000) / 1_000_000;
}

export function validateGpsCoord(lat: number, lng: number): void {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new Error('GPS coordinates must be finite numbers');
  }
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new Error(`Out-of-range GPS coordinate (${lat}, ${lng})`);
  }
  if (Math.abs(lat) < 1e-5 && Math.abs(lng) < 1e-5) {
    throw new Error('Refusing (0, 0) Null Island coordinate; expected a real GPS fix');
  }
}

/** Exact WGS84 great-circle distance in meters. */
export function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = Math.PI / 180;
  const rLat1 = lat1 * toRad;
  const rLat2 = lat2 * toRad;
  const dLat = (lat2 - lat1) * toRad;
  const dLng = (lng2 - lng1) * toRad;
  const h =
    Math.sin(dLat * 0.5) * Math.sin(dLat * 0.5) +
    Math.cos(rLat1) * Math.cos(rLat2) * Math.sin(dLng * 0.5) * Math.sin(dLng * 0.5);
  return 2 * WGS84_EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial forward azimuth `[0, 360)` degrees clockwise from true north. */
export function bearingDegrees(lat1: number, lng1: number, lat2: number, lng2: number): number {
  if (Math.abs(lat1 - lat2) < 1e-9 && Math.abs(lng1 - lng2) < 1e-9) return 0;
  const toRad = Math.PI / 180;
  const p1 = lat1 * toRad;
  const p2 = lat2 * toRad;
  const dLon = (lng2 - lng1) * toRad;
  const y = Math.sin(dLon) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dLon);
  const deg = (Math.atan2(y, x) * 180) / Math.PI;
  return Math.round((((deg + 360) % 360) + Number.EPSILON) * 10) / 10;
}

const COMPASS_8 = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;

export function compassLabel(bearingDeg: number): string {
  const normalized = ((bearingDeg % 360) + 360) % 360;
  const idx = Math.round(normalized / 45) % 8;
  return COMPASS_8[idx];
}

export function formatGpsPair(lat: number, lng: number, decimals = 6): string {
  return `${lat.toFixed(decimals)}, ${lng.toFixed(decimals)}`;
}

export function openStreetMapUrl(lat: number, lng: number, zoom = 18): string {
  const la = lat.toFixed(6);
  const ln = lng.toFixed(6);
  return `https://www.openstreetmap.org/?mlat=${la}&mlon=${ln}#map=${zoom}/${la}/${ln}`;
}

export function geoIntentUri(lat: number, lng: number, zoom = 19): string {
  return `geo:${lat.toFixed(6)},${lng.toFixed(6)}?z=${zoom}`;
}

export function resolveChannelNumber(
  resident: { idx: number; channelNumber?: number },
  hub?: { order?: number } | null,
): number {
  return resident.channelNumber ?? (hub?.order ?? 0) * 108 + resident.idx + 1;
}

export function classifyMotionBySpeed(speedMps: number): {
  semanticType: SemanticLocationType | 'WALKING';
  activityType: TimelineActivityType;
} {
  const spd = Number.isFinite(speedMps) && speedMps >= 0 ? speedMps : 0;
  if (spd > 5) {
    return { semanticType: 'WALKING', activityType: 'IN_VEHICLE' };
  }
  if (spd > 0.35) {
    return { semanticType: 'WALKING', activityType: 'WALKING' };
  }
  return { semanticType: 'TYPE_VISIT', activityType: 'STILL' };
}

/** Compute US `America/New_York` offset in minutes (`-240` EDT or `-300` EST) for a UTC date. */
function easternUtcOffsetMinutes(year: number, month1: number, dayOfMonth: number): number {
  if (month1 > 3 && month1 < 11) return -240;
  if (month1 < 3 || month1 > 11) return -300;
  if (month1 === 3) {
    // 2nd Sunday in March
    const firstDow = new Date(Date.UTC(year, 2, 1)).getUTCDay();
    const secondSunday = 8 + ((7 - firstDow) % 7);
    return dayOfMonth >= secondSunday ? -240 : -300;
  }
  // 1st Sunday in November
  const firstDowNov = new Date(Date.UTC(year, 10, 1)).getUTCDay();
  const firstSundayNov = 1 + ((7 - firstDowNov) % 7);
  return dayOfMonth < firstSundayNov ? -240 : -300;
}

/** Convert town day + Eastern minute-of-day into epoch ms and `America/New_York` ISO-8601 timestamp. */
export function townMinuteToEasternTime(
  dayNumber: number,
  minOfDay: number,
): { epochMs: number; iso: string } {
  const clampedMin = Math.max(0, Math.min(MINUTES_PER_DAY, minOfDay));
  const localMs = TOWN_EPOCH + dayNumber * 86_400_000 + clampedMin * 60_000;
  const d = new Date(localMs);
  const offsetMin = easternUtcOffsetMinutes(
    d.getUTCFullYear(),
    d.getUTCMonth() + 1,
    d.getUTCDate(),
  );
  const utcMs = localMs - offsetMin * 60_000;
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const absOff = Math.abs(offsetMin);
  const sign = offsetMin <= 0 ? '-' : '+';
  const tzSuffix = `${sign}${pad2(Math.floor(absOff / 60))}:${pad2(absOff % 60)}`;
  const iso = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(
    d.getUTCHours(),
  )}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}${tzSuffix}`;
  return { epochMs: Math.round(utcMs), iso };
}

function detAccuracyMeters(idx: number, salt: number, indoor: boolean): number {
  const h = Math.abs(Math.sin((idx + 1) * 17.13 + salt * 31.7) * 43758.5453);
  const frac = h - Math.floor(h);
  const base = indoor ? 6.2 + frac * 4.6 : 3.8 + frac * 3.4;
  return Math.round(base * 10) / 10;
}

function venuePatronJitter(idx: number): { dLat: number; dLng: number } {
  const angle = ((idx * 137.5) % 360) * (Math.PI / 180);
  const r = 0.000045 * (1 + (idx % 3) * 0.3);
  return { dLat: Math.sin(angle) * r, dLng: Math.cos(angle) * r };
}

function formatHomeAddress(homeName: string, hub: Pick<LocationHubInput, 'city' | 'state'>): string {
  const street = homeName.split('·')[0]?.trim() || homeName;
  if (street.toLowerCase().includes(hub.city.toLowerCase())) return street;
  return `${street}, ${hub.city}, ${hub.state}`;
}

function resolvePlaceInfo(
  placeId: string,
  placeName: string,
  kind: string,
  resident: LocationResidentInput,
  hub: LocationHubInput,
): {
  lat: number;
  lng: number;
  address: string;
  osmId?: string;
  semanticType: SemanticLocationType;
} {
  if (placeId === 'home' || kind === 'home') {
    return {
      lat: roundCoord(resident.homeLat),
      lng: roundCoord(resident.homeLng),
      address: formatHomeAddress(resident.homeName, hub),
      semanticType: 'TYPE_HOME',
    };
  }
  const found =
    hub.places.find((p) => p.id === placeId) ??
    hub.places.find((p) => p.name === placeName);
  const jitter = venuePatronJitter(resident.idx);
  const lat = roundCoord((found ? found.lat : resident.homeLat) + jitter.dLat);
  const lng = roundCoord((found ? found.lng : resident.homeLng) + jitter.dLng);
  const address =
    found?.address || `${placeName}, ${hub.city}, ${hub.state}`;
  const isWork = isWorkingAtVenue(
    { role: resident.role, workplace: resident.workplace },
    placeName,
    kind,
  );
  return {
    lat,
    lng,
    address,
    osmId: found?.osm,
    semanticType: isWork ? 'TYPE_WORK' : 'TYPE_VISIT',
  };
}

function findBestHubLeg(
  hub: LocationHubInput,
  legIndex: number,
  reverse: boolean,
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
): { shape: number[][]; distanceM: number; durationS: number; reverse: boolean } | null {
  if (legIndex >= 0 && hub.legs[legIndex]?.shape?.length >= 2) {
    const l = hub.legs[legIndex];
    return { shape: l.shape, distanceM: l.distanceM, durationS: l.durationS, reverse };
  }
  let best: { shape: number[][]; distanceM: number; durationS: number; reverse: boolean } | null =
    null;
  let bestErr = Infinity;
  for (const l of hub.legs) {
    if (!l.shape || l.shape.length < 2) continue;
    const s0 = l.shape[0];
    const sEnd = l.shape[l.shape.length - 1];
    const fwdErr =
      haversineMeters(fromLat, fromLng, s0[0], s0[1]) +
      haversineMeters(toLat, toLng, sEnd[0], sEnd[1]);
    if (fwdErr < bestErr) {
      bestErr = fwdErr;
      best = { shape: l.shape, distanceM: l.distanceM, durationS: l.durationS, reverse: false };
    }
    const revErr =
      haversineMeters(fromLat, fromLng, sEnd[0], sEnd[1]) +
      haversineMeters(toLat, toLng, s0[0], s0[1]);
    if (revErr < bestErr) {
      bestErr = revErr;
      best = { shape: l.shape, distanceM: l.distanceM, durationS: l.durationS, reverse: true };
    }
  }
  return best;
}

function polylineDistanceMeters(points: Array<[number, number]>): number {
  let sum = 0;
  for (let i = 1; i < points.length; i++) {
    sum += haversineMeters(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1]);
  }
  return sum;
}

/** Build live real-time GPS fix for a resident at `simMin`. */
export function computeLiveGpsFix(
  resident: LocationResidentInput,
  hub: LocationHubInput,
  simMin: number,
): LiveGpsFix {
  const d = dayOf(simMin);
  const m = minuteOfDay(simMin);
  const st = statusAt(resident, m, d);
  const { epochMs, iso } = townMinuteToEasternTime(d, m);

  if (st.state === 'home') {
    const lat = roundCoord(resident.homeLat);
    const lng = roundCoord(resident.homeLng);
    const address = formatHomeAddress(resident.homeName, hub);
    return {
      lat,
      lng,
      latE7: toE7(lat),
      lngE7: toE7(lng),
      timestampMs: epochMs,
      timestampIso: iso,
      accuracyM: detAccuracyMeters(resident.idx, d, true),
      speedMps: 0,
      bearingDeg: 0,
      compass: 'N',
      placeName: resident.homeName,
      address,
      semanticType: 'TYPE_HOME',
      activityType: 'STILL',
      source: 'google_timeline_sim',
      osmUrl: openStreetMapUrl(lat, lng),
      geoUri: geoIntentUri(lat, lng),
    };
  }

  if (st.state === 'at') {
    const info = resolvePlaceInfo(st.placeId, st.placeName, st.kind, resident, hub);
    return {
      lat: info.lat,
      lng: info.lng,
      latE7: toE7(info.lat),
      lngE7: toE7(info.lng),
      timestampMs: epochMs,
      timestampIso: iso,
      accuracyM: detAccuracyMeters(resident.idx, d + 7, true),
      speedMps: 0,
      bearingDeg: 0,
      compass: 'N',
      placeName: st.placeName,
      address: info.address,
      semanticType: info.semanticType,
      activityType: 'STILL',
      source: 'google_timeline_sim',
      osmUrl: openStreetMapUrl(info.lat, info.lng),
      geoUri: geoIntentUri(info.lat, info.lng),
    };
  }

  // Walking along OSRM street leg
  const fromInfo = resolvePlaceInfo(st.fromPlaceId, st.fromName, 'stop', resident, hub);
  const toInfo = resolvePlaceInfo(st.toPlaceId, st.toName, 'stop', resident, hub);
  const resolvedLeg = findBestHubLeg(
    hub,
    st.legIndex,
    st.reverse,
    fromInfo.lat,
    fromInfo.lng,
    toInfo.lat,
    toInfo.lng,
  );

  let lat: number;
  let lng: number;
  let nextLat: number;
  let nextLng: number;
  let distM: number;

  if (resolvedLeg) {
    const prog = resolvedLeg.reverse ? 1 - st.progress : st.progress;
    const ahead = resolvedLeg.reverse
      ? Math.max(0, prog - 0.05)
      : Math.min(0.9999, prog + 0.05);
    const pNow = pointAlong(resolvedLeg.shape, prog);
    const pAhead = pointAlong(resolvedLeg.shape, ahead);
    lat = roundCoord(pNow.lat);
    lng = roundCoord(pNow.lng);
    nextLat = pAhead.lat;
    nextLng = pAhead.lng;
    distM =
      resolvedLeg.distanceM ||
      haversineMeters(fromInfo.lat, fromInfo.lng, toInfo.lat, toInfo.lng);
  } else {
    lat = roundCoord(fromInfo.lat + (toInfo.lat - fromInfo.lat) * st.progress);
    lng = roundCoord(fromInfo.lng + (toInfo.lng - fromInfo.lng) * st.progress);
    nextLat = toInfo.lat;
    nextLng = toInfo.lng;
    distM = haversineMeters(fromInfo.lat, fromInfo.lng, toInfo.lat, toInfo.lng);
  }

  const brg = bearingDegrees(lat, lng, nextLat, nextLng);
  const speed =
    Math.round(
      Math.min(1.65, Math.max(1.12, distM / Math.max(60, resolvedLeg?.durationS ?? 420))) * 100,
    ) / 100;

  return {
    lat,
    lng,
    latE7: toE7(lat),
    lngE7: toE7(lng),
    timestampMs: epochMs,
    timestampIso: iso,
    accuracyM: detAccuracyMeters(resident.idx, Math.floor(m), false),
    speedMps: speed,
    bearingDeg: brg,
    compass: compassLabel(brg),
    placeName: `En route to ${st.toName}`,
    address: `${hub.city}, ${hub.state}`,
    semanticType: 'WALKING',
    activityType: 'WALKING',
    source: 'google_timeline_sim',
    osmUrl: openStreetMapUrl(lat, lng),
    geoUri: geoIntentUri(lat, lng),
  };
}

function buildWalkSegment(opts: {
  resident: LocationResidentInput;
  hub: LocationHubInput;
  dayNumber: number;
  startMinute: number;
  endMinute: number;
  fromName: string;
  toName: string;
  fromLat: number;
  fromLng: number;
  toLat: number;
  toLng: number;
  legIndex: number;
  reverse: boolean;
}): LocationActivitySegment {
  const { resident, hub, dayNumber, startMinute, endMinute } = opts;
  const durationMinutes = Math.max(1, Math.round(endMinute - startMinute));
  const resolvedLeg = findBestHubLeg(
    hub,
    opts.legIndex,
    opts.reverse,
    opts.fromLat,
    opts.fromLng,
    opts.toLat,
    opts.toLng,
  );

  let pathCoords: Array<[number, number]>;
  if (resolvedLeg) {
    const ordered = resolvedLeg.reverse ? [...resolvedLeg.shape].reverse() : resolvedLeg.shape;
    pathCoords = [
      [opts.fromLat, opts.fromLng],
      ...ordered.map((pt): [number, number] => [pt[0], pt[1]]),
      [opts.toLat, opts.toLng],
    ];
  } else {
    const midLat = (opts.fromLat + opts.toLat) * 0.5;
    const midLng = (opts.fromLng + opts.toLng) * 0.5;
    pathCoords = [
      [opts.fromLat, opts.fromLng],
      [midLat, midLng],
      [opts.toLat, opts.toLng],
    ];
  }

  const rawDist = polylineDistanceMeters(pathCoords) || resolvedLeg?.distanceM || 0;
  const distanceMeters = Math.max(25, Math.round(rawDist));
  const avgSpeedMps =
    Math.round((distanceMeters / Math.max(60, durationMinutes * 60)) * 100) / 100;
  const overallBearing = bearingDegrees(opts.fromLat, opts.fromLng, opts.toLat, opts.toLng);

  const sampleCount = Math.min(10, Math.max(3, Math.floor(durationMinutes / 2) + 1));
  const waypoints: GpsWaypoint[] = [];
  for (let s = 0; s < sampleCount; s++) {
    const frac = sampleCount === 1 ? 1 : s / (sampleCount - 1);
    const pt = pointAlong(pathCoords, frac);
    const nextPt = pointAlong(pathCoords, Math.min(0.9999, frac + 0.08));
    const minAt = startMinute + (endMinute - startMinute) * frac;
    const tm = townMinuteToEasternTime(dayNumber, minAt);
    const lat = roundCoord(pt.lat);
    const lng = roundCoord(pt.lng);
    waypoints.push({
      lat,
      lng,
      latE7: toE7(lat),
      lngE7: toE7(lng),
      timestampMs: tm.epochMs,
      timestampIso: tm.iso,
      accuracyM: detAccuracyMeters(resident.idx, dayNumber * 31 + s, false),
      speedMps: avgSpeedMps,
      bearingDeg:
        s < sampleCount - 1
          ? bearingDegrees(lat, lng, nextPt.lat, nextPt.lng)
          : overallBearing,
      placeName: `${opts.fromName} -> ${opts.toName}`,
      address: `${hub.city}, ${hub.state}`,
      semanticType: 'WALKING',
      activityType: 'WALKING',
      source: 'google_timeline_sim',
    });
  }

  const startT = townMinuteToEasternTime(dayNumber, startMinute);
  const endT = townMinuteToEasternTime(dayNumber, endMinute);

  return {
    activityType: 'WALKING',
    fromPlaceName: opts.fromName,
    toPlaceName: opts.toName,
    startLat: opts.fromLat,
    startLng: opts.fromLng,
    endLat: opts.toLat,
    endLng: opts.toLng,
    distanceMeters,
    durationMinutes,
    avgSpeedMps,
    bearingDeg: overallBearing,
    compass: compassLabel(overallBearing),
    startMinute: Math.round(startMinute),
    endMinute: Math.round(endMinute),
    startTimeMs: startT.epochMs,
    endTimeMs: endT.epochMs,
    startTimeIso: startT.iso,
    endTimeIso: endT.iso,
    waypoints,
  };
}

/**
 * Synthesize one full day of real-GPS Google Location History (`placeVisit` + `WALKING` segments)
 * for any AI Town resident, optionally clamped to `upToMinuteOfDay` for the current day.
 */
export function buildCharacterDayLocationHistory(opts: {
  resident: LocationResidentInput;
  hub: LocationHubInput;
  dayNumber: number;
  upToMinuteOfDay?: number;
}): DayLocationHistory {
  const { resident, hub, dayNumber } = opts;
  const horizon =
    opts.upToMinuteOfDay !== undefined
      ? Math.max(1, Math.min(MINUTES_PER_DAY, Math.floor(opts.upToMinuteOfDay)))
      : MINUTES_PER_DAY;
  const dateMeta = townDate(dayNumber);
  const shift = dayShift(resident.idx ?? 0, dayNumber);
  const rawStops = dayScheduleFor(resident, dayNumber);

  // Convert shifted schedule stops into real-wall-minute intervals [arrive, depart] within [0, 1440]
  const stops = rawStops
    .map((s) => ({
      ...s,
      realArrive: Math.max(0, Math.min(MINUTES_PER_DAY, s.arrive + shift)),
      realDepart: Math.max(0, Math.min(MINUTES_PER_DAY, s.depart + shift)),
    }))
    .filter((s) => s.realDepart > s.realArrive)
    .sort((a, b) => a.realArrive - b.realArrive);

  const visits: LocationVisitSegment[] = [];
  const activities: LocationActivitySegment[] = [];
  const fixes: GpsWaypoint[] = [];

  const homeInfo = resolvePlaceInfo('home', resident.homeName, 'home', resident, hub);

  const pushVisit = (
    placeId: string,
    placeName: string,
    kind: string,
    startMin: number,
    endMin: number,
    activity?: string,
  ) => {
    if (startMin >= horizon) return;
    const clippedEnd = Math.min(endMin, horizon);
    if (clippedEnd <= startMin) return;
    const info = resolvePlaceInfo(placeId, placeName, kind, resident, hub);
    const t0 = townMinuteToEasternTime(dayNumber, startMin);
    const t1 = townMinuteToEasternTime(dayNumber, clippedEnd);
    const acc = detAccuracyMeters(resident.idx, dayNumber + Math.round(startMin), true);
    visits.push({
      placeId,
      placeName,
      kind,
      semanticType: info.semanticType,
      address: info.address,
      osmId: info.osmId,
      lat: info.lat,
      lng: info.lng,
      latE7: toE7(info.lat),
      lngE7: toE7(info.lng),
      accuracyM: acc,
      confidence: info.semanticType === 'TYPE_HOME' ? 0.99 : 0.95,
      startMinute: Math.round(startMin),
      endMinute: Math.round(clippedEnd),
      durationMinutes: Math.max(1, Math.round(clippedEnd - startMin)),
      startTimeMs: t0.epochMs,
      endTimeMs: t1.epochMs,
      startTimeIso: t0.iso,
      endTimeIso: t1.iso,
      activity,
      osmUrl: openStreetMapUrl(info.lat, info.lng),
    });
    fixes.push({
      lat: info.lat,
      lng: info.lng,
      latE7: toE7(info.lat),
      lngE7: toE7(info.lng),
      timestampMs: t0.epochMs,
      timestampIso: t0.iso,
      accuracyM: acc,
      speedMps: 0,
      bearingDeg: 0,
      placeName,
      address: info.address,
      semanticType: info.semanticType,
      activityType: 'STILL',
      source: 'google_timeline_sim',
    });
  };

  if (stops.length === 0) {
    pushVisit('home', resident.homeName, 'home', 0, horizon, 'at home');
  } else {
    const first = stops[0];
    if (first.realArrive > 0) {
      pushVisit('home', resident.homeName, 'home', 0, first.realArrive, 'overnight & morning at home');
    }

    for (let i = 0; i < stops.length; i++) {
      const cur = stops[i];
      if (cur.realArrive >= horizon) break;
      const curName = cur.kind === 'home' ? resident.homeName : cur.placeName;
      pushVisit(cur.placeId, curName, cur.kind, cur.realArrive, cur.realDepart, cur.activity);

      const next = stops[i + 1];
      if (next && cur.realDepart < horizon && next.realArrive > cur.realDepart) {
        const curInfo = resolvePlaceInfo(cur.placeId, curName, cur.kind, resident, hub);
        const nextName = next.kind === 'home' ? resident.homeName : next.placeName;
        const nextInfo = resolvePlaceInfo(next.placeId, nextName, next.kind, resident, hub);
        const walkEnd = Math.min(next.realArrive, horizon);
        const seg = buildWalkSegment({
          resident,
          hub,
          dayNumber,
          startMinute: cur.realDepart,
          endMinute: walkEnd,
          fromName: curName,
          toName: nextName,
          fromLat: curInfo.lat,
          fromLng: curInfo.lng,
          toLat: nextInfo.lat,
          toLng: nextInfo.lng,
          legIndex: next.leg,
          reverse: Boolean(next.reverse),
        });
        activities.push(seg);
        fixes.push(...seg.waypoints);
      }
    }

    const last = stops[stops.length - 1];
    if (last.realDepart < horizon) {
      pushVisit('home', resident.homeName, 'home', last.realDepart, horizon, 'evening & overnight at home');
    }
  }

  fixes.sort((a, b) => a.timestampMs - b.timestampMs);

  let minLat = resident.homeLat;
  let maxLat = resident.homeLat;
  let minLng = resident.homeLng;
  let maxLng = resident.homeLng;
  for (const fx of fixes) {
    if (fx.lat < minLat) minLat = fx.lat;
    if (fx.lat > maxLat) maxLat = fx.lat;
    if (fx.lng < minLng) minLng = fx.lng;
    if (fx.lng > maxLng) maxLng = fx.lng;
  }

  const totalDistanceMeters = activities.reduce((sum, a) => sum + a.distanceMeters, 0);
  const walkingMinutes = activities.reduce((sum, a) => sum + a.durationMinutes, 0);

  return {
    dayNumber,
    dateIso: dateMeta.iso,
    dateLabel: dateMeta.label,
    shortDate: dateMeta.short,
    visits,
    activities,
    fixes,
    summary: {
      totalDistanceMeters,
      visitCount: visits.length,
      walkingMinutes,
      boundingBox: { minLat, maxLat, minLng, maxLng },
    },
  };
}

/** Build multi-day Google Location History (`daysCount` days ending at `simMin`). */
export function buildCharacterMultiDayHistory(opts: {
  resident: LocationResidentInput;
  hub: LocationHubInput;
  simMin: number;
  daysCount?: number;
}): DayLocationHistory[] {
  const daysCount = Math.min(Math.max(Math.floor(opts.daysCount ?? 7), 1), 30);
  const currentDay = dayOf(opts.simMin);
  const currentMin = minuteOfDay(opts.simMin);
  const out: DayLocationHistory[] = [];
  for (let offset = daysCount - 1; offset >= 0; offset--) {
    const d = currentDay - offset;
    out.push(
      buildCharacterDayLocationHistory({
        resident: opts.resident,
        hub: opts.hub,
        dayNumber: d,
        upToMinuteOfDay: offset === 0 ? Math.max(15, currentMin) : MINUTES_PER_DAY,
      }),
    );
  }
  return out;
}

function formatDegreeLatLng(lat: number, lng: number): string {
  return `${lat.toFixed(6)}°, ${lng.toFixed(6)}°`;
}

/**
 * Export Google Maps Semantic Location History (`Timeline.json` v2024+ schema)
 * containing `semanticSegments` (`visit` + `activity` + `timelinePath`) and `rawSignals`.
 */
export function buildGoogleSemanticTimelineJson(
  characterName: string,
  channelNumber: number,
  days: DayLocationHistory[],
  recordedFixes: GpsWaypoint[] = [],
) {
  const semanticSegments: Array<Record<string, unknown>> = [];
  const rawSignals: Array<Record<string, unknown>> = [];

  for (const day of days) {
    const mergedEvents: Array<
      | { kind: 'visit'; startMs: number; v: LocationVisitSegment }
      | { kind: 'act'; startMs: number; a: LocationActivitySegment }
    > = [
      ...day.visits.map((v) => ({ kind: 'visit' as const, startMs: v.startTimeMs, v })),
      ...day.activities.map((a) => ({ kind: 'act' as const, startMs: a.startTimeMs, a })),
    ].sort((x, y) => x.startMs - y.startMs);

    for (const ev of mergedEvents) {
      if (ev.kind === 'visit') {
        const v = ev.v;
        semanticSegments.push({
          startTime: v.startTimeIso,
          endTime: v.endTimeIso,
          visit: {
            hierarchyLevel: 0,
            probability: v.confidence,
            topCandidate: {
              placeId: v.osmId ?? v.placeId,
              semanticType: v.semanticType,
              probability: v.confidence,
              placeLocation: {
                latLng: formatDegreeLatLng(v.lat, v.lng),
                name: v.placeName,
                address: v.address,
              },
            },
          },
        });
      } else {
        const a = ev.a;
        semanticSegments.push({
          startTime: a.startTimeIso,
          endTime: a.endTimeIso,
          activity: {
            start: { latLng: formatDegreeLatLng(a.startLat, a.startLng) },
            end: { latLng: formatDegreeLatLng(a.endLat, a.endLng) },
            distanceMeters: a.distanceMeters,
            topCandidate: {
              type: a.activityType,
              probability: 0.96,
            },
          },
          timelinePath: a.waypoints.map((wp) => ({
            point: formatDegreeLatLng(wp.lat, wp.lng),
            time: wp.timestampIso,
          })),
        });
      }
    }

    for (const fx of day.fixes) {
      rawSignals.push({
        position: {
          LatLng: formatDegreeLatLng(fx.lat, fx.lng),
          latitudeE7: fx.latE7,
          longitudeE7: fx.lngE7,
          accuracyMeters: fx.accuracyM,
          speedMetersPerSecond: fx.speedMps,
          headingDegrees: fx.bearingDeg,
          timestamp: fx.timestampIso,
          source: fx.source === 'phone_farm_gps' ? 'GPS' : 'FUSED',
        },
      });
    }
  }

  for (const rec of recordedFixes) {
    rawSignals.push({
      position: {
        LatLng: formatDegreeLatLng(rec.lat, rec.lng),
        latitudeE7: rec.latE7,
        longitudeE7: rec.lngE7,
        accuracyMeters: rec.accuracyM,
        speedMetersPerSecond: rec.speedMps,
        headingDegrees: rec.bearingDeg,
        timestamp: rec.timestampIso,
        placeName: rec.placeName,
        source: rec.source,
      },
    });
  }

  return {
    metadata: {
      schema: 'google.maps.timeline.v2',
      characterName,
      channelNumber,
      exportedAt: new Date().toISOString(),
    },
    semanticSegments,
    rawSignals,
  };
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Export standard GPX 1.1 track (`<trkpt>`) compatible with `phone-farm`, FakeTraveler, and OsmAnd. */
export function buildCharacterGpxTrack(
  characterName: string,
  channelNumber: number,
  days: DayLocationHistory[],
  recordedFixes: GpsWaypoint[] = [],
): string {
  const allFixes = [...days.flatMap((d) => d.fixes), ...recordedFixes].sort(
    (a, b) => a.timestampMs - b.timestampMs,
  );
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="aitown.tv-google-location-history" xmlns="http://www.topografix.com/GPX/1/1">',
    `  <metadata><name>${escapeXml(characterName)} (CH ${String(channelNumber).padStart(4, '0')})</name></metadata>`,
    '  <trk>',
    `    <name>${escapeXml(characterName)} GPS Location History</name>`,
    '    <trkseg>',
  ];
  for (const fx of allFixes) {
    const utcIso = new Date(fx.timestampMs).toISOString();
    lines.push(
      `      <trkpt lat="${fx.lat.toFixed(6)}" lon="${fx.lng.toFixed(6)}"><time>${utcIso}</time><name>${escapeXml(
        fx.placeName,
      )}</name><speed>${fx.speedMps.toFixed(2)}</speed><course>${fx.bearingDeg.toFixed(1)}</course></trkpt>`,
    );
  }
  lines.push('    </trkseg>', '  </trk>', '</gpx>');
  return lines.join('\n');
}

function parseDegreePair(raw: string): { lat: number; lng: number } | null {
  const cleaned = raw.replace(/°/g, '').trim();
  const parts = cleaned.split(',');
  if (parts.length < 2) return null;
  const lat = Number(parts[0].trim());
  const lng = Number(parts[1].trim());
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}

export interface ImportedFixInput {
  timestampMs: number;
  lat: number;
  lng: number;
  accuracyM: number;
  speedMps?: number;
  bearingDeg?: number;
  placeName: string;
  address?: string;
  semanticType: SemanticLocationType | 'WALKING';
  activityType: TimelineActivityType;
  source: LocationHistorySource;
  deviceId?: string;
  routeId?: string;
}

/**
 * Parse Google Maps `Timeline.json` (`semanticSegments`/`rawSignals`), classic Google Takeout
 * `Records.json` (`locations[].latitudeE7/longitudeE7`), `phone-farm` `gps_fix` JSON, or `GPX 1.1` XML.
 */
export function parseLocationHistoryImport(
  rawText: string,
  defaultSource: LocationHistorySource = 'google_takeout',
  maxPoints = 500,
): {
  format: 'google_timeline_semantic' | 'google_takeout_records' | 'phone_farm_fixes' | 'gpx';
  fixes: ImportedFixInput[];
} {
  const trimmed = (rawText ?? '').trim();
  if (!trimmed) {
    throw new Error('Location history payload is empty');
  }

  // 1. GPX 1.1 XML
  if (trimmed.startsWith('<') && /<trkpt\b/i.test(trimmed)) {
    const fixes: ImportedFixInput[] = [];
    const trkptRe = /<trkpt\b([^>]*)>([\s\S]*?)<\/trkpt>/gi;
    let m: RegExpExecArray | null;
    while ((m = trkptRe.exec(trimmed)) !== null && fixes.length < maxPoints) {
      const attrs = m[1];
      const inner = m[2];
      const latMatch = attrs.match(/\blat=["']([^"']+)["']/i);
      const lonMatch = attrs.match(/\blon=["']([^"']+)["']/i);
      if (!latMatch || !lonMatch) continue;
      const lat = Number(latMatch[1]);
      const lng = Number(lonMatch[1]);
      validateGpsCoord(lat, lng);
      const timeMatch = inner.match(/<time>([^<]+)<\/time>/i);
      const nameMatch = inner.match(/<name>([^<]+)<\/name>/i);
      const speedMatch = inner.match(/<speed>([^<]+)<\/speed>/i);
      const courseMatch = inner.match(/<course>([^<]+)<\/course>/i);
      const ts = timeMatch ? Date.parse(timeMatch[1].trim()) : Date.now();
      const spd = speedMatch ? Number(speedMatch[1]) : 0;
      const cleanSpd = Number.isFinite(spd) && spd >= 0 ? spd : 0;
      const motion = classifyMotionBySpeed(cleanSpd);
      fixes.push({
        timestampMs: Number.isFinite(ts) ? ts : Date.now(),
        lat: roundCoord(lat),
        lng: roundCoord(lng),
        accuracyM: 5.5,
        speedMps: cleanSpd,
        bearingDeg: courseMatch && Number.isFinite(Number(courseMatch[1])) ? Number(courseMatch[1]) : 0,
        placeName: nameMatch ? nameMatch[1].trim().slice(0, 140) : 'GPX Trackpoint',
        semanticType: motion.semanticType,
        activityType: motion.activityType,
        source: defaultSource,
      });
    }
    if (fixes.length === 0) {
      throw new Error('GPX file contained no valid <trkpt> GPS coordinates');
    }
    fixes.sort((a, b) => a.timestampMs - b.timestampMs);
    return { format: 'gpx', fixes };
  }

  let parsed: any;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('Expected valid Google Timeline.json, Takeout Records.json, or GPX 1.1 XML');
  }

  // 2. Modern Google Maps Semantic Location History (`semanticSegments` / `rawSignals`)
  if (parsed && (Array.isArray(parsed.semanticSegments) || Array.isArray(parsed.rawSignals))) {
    const fixes: ImportedFixInput[] = [];
    const seenKeys = new Set<string>();
    for (const seg of parsed.semanticSegments ?? []) {
      if (fixes.length >= maxPoints) break;
      const visitCand = seg?.visit?.topCandidate;
      if (visitCand?.placeLocation?.latLng) {
        const pair = parseDegreePair(String(visitCand.placeLocation.latLng));
        if (pair) {
          validateGpsCoord(pair.lat, pair.lng);
          const ts = Date.parse(String(seg.startTime ?? '')) || Date.now();
          const rawType = String(visitCand.semanticType ?? 'TYPE_VISIT');
          const semType: SemanticLocationType =
            rawType === 'TYPE_HOME' || rawType === 'TYPE_WORK' ? rawType : 'TYPE_VISIT';
          const lat = roundCoord(pair.lat);
          const lng = roundCoord(pair.lng);
          seenKeys.add(`${ts}:${lat}:${lng}`);
          fixes.push({
            timestampMs: ts,
            lat,
            lng,
            accuracyM: 6.0,
            speedMps: 0,
            bearingDeg: 0,
            placeName: String(visitCand.placeLocation.name || 'Google Timeline Place').slice(0, 140),
            address: visitCand.placeLocation.address
              ? String(visitCand.placeLocation.address).slice(0, 200)
              : undefined,
            semanticType: semType,
            activityType: 'STILL',
            source: defaultSource,
          });
        }
      }
      for (const tp of seg?.timelinePath ?? []) {
        if (fixes.length >= maxPoints) break;
        const pair = tp?.point ? parseDegreePair(String(tp.point)) : null;
        if (!pair) continue;
        validateGpsCoord(pair.lat, pair.lng);
        const ts = Date.parse(String(tp.time ?? seg.startTime ?? '')) || Date.now();
        const lat = roundCoord(pair.lat);
        const lng = roundCoord(pair.lng);
        seenKeys.add(`${ts}:${lat}:${lng}`);
        fixes.push({
          timestampMs: ts,
          lat,
          lng,
          accuracyM: 4.8,
          speedMps: 1.3,
          bearingDeg: 0,
          placeName: 'Timeline Route Waypoint',
          semanticType: 'WALKING',
          activityType: 'WALKING',
          source: defaultSource,
        });
      }
    }

    for (const sig of parsed.rawSignals ?? []) {
      if (fixes.length >= maxPoints) break;
      const pos = sig?.position;
      if (!pos) continue;
      // Always ingest non-FUSED recorded signals, or all rawSignals if semanticSegments had none
      if (fixes.length > 0 && pos.source === 'FUSED') continue;
      const pair = pos.LatLng
        ? parseDegreePair(String(pos.LatLng))
        : pos.latitudeE7 !== undefined && pos.longitudeE7 !== undefined
          ? { lat: Number(pos.latitudeE7) / 1e7, lng: Number(pos.longitudeE7) / 1e7 }
          : null;
      if (!pair) continue;
      validateGpsCoord(pair.lat, pair.lng);
      const ts = Date.parse(String(pos.timestamp ?? '')) || Date.now();
      const lat = roundCoord(pair.lat);
      const lng = roundCoord(pair.lng);
      const key = `${ts}:${lat}:${lng}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      fixes.push({
        timestampMs: ts,
        lat,
        lng,
        accuracyM: Number(pos.accuracyMeters) > 0 ? Number(pos.accuracyMeters) : 6.0,
        speedMps: Number(pos.speedMetersPerSecond) >= 0 ? Number(pos.speedMetersPerSecond) : 0,
        bearingDeg: Number(pos.headingDegrees) >= 0 ? Number(pos.headingDegrees) : 0,
        placeName: String(pos.placeName || 'Raw GPS Signal').slice(0, 140),
        semanticType: 'TYPE_VISIT',
        activityType: 'STILL',
        source: defaultSource,
      });
    }

    if (fixes.length === 0) {
      throw new Error('Timeline.json contained no valid GPS coordinates');
    }
    fixes.sort((a, b) => a.timestampMs - b.timestampMs);
    return { format: 'google_timeline_semantic', fixes };
  }

  // 3. Classic Google Takeout `Records.json` (`locations: [{ latitudeE7, longitudeE7 }]`)
  if (parsed && Array.isArray(parsed.locations)) {
    const fixes: ImportedFixInput[] = [];
    for (const loc of parsed.locations) {
      if (fixes.length >= maxPoints) break;
      const lat =
        loc.latitudeE7 !== undefined ? Number(loc.latitudeE7) / 1e7 : Number(loc.lat);
      const lng =
        loc.longitudeE7 !== undefined ? Number(loc.longitudeE7) / 1e7 : Number(loc.lng);
      validateGpsCoord(lat, lng);
      const ts = loc.timestampMs
        ? Number(loc.timestampMs)
        : loc.timestamp
          ? Date.parse(String(loc.timestamp))
          : Date.now();
      const vel = Number(loc.velocity ?? 0);
      const cleanVel = Number.isFinite(vel) && vel >= 0 ? vel : 0;
      const motion = classifyMotionBySpeed(cleanVel);
      fixes.push({
        timestampMs: Number.isFinite(ts) ? ts : Date.now(),
        lat: roundCoord(lat),
        lng: roundCoord(lng),
        accuracyM: Number(loc.accuracy) > 0 ? Number(loc.accuracy) : 8.0,
        speedMps: cleanVel,
        bearingDeg: Number.isFinite(Number(loc.heading)) ? Number(loc.heading) : 0,
        placeName: String(loc.placeName || 'Google Takeout GPS Fix').slice(0, 140),
        semanticType: motion.semanticType,
        activityType: motion.activityType,
        source: defaultSource,
      });
    }
    if (fixes.length === 0) {
      throw new Error('Takeout Records.json contained no valid GPS coordinates');
    }
    fixes.sort((a, b) => a.timestampMs - b.timestampMs);
    return { format: 'google_takeout_records', fixes };
  }

  // 4. Phone-farm `gps_fix` array (`[{ lat, lon/lng, t_ms/timestampMs, accuracy_m, speed_mps, bearing_deg, road }]`)
  const fixArr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.fixes) ? parsed.fixes : null;
  if (fixArr) {
    const fixes: ImportedFixInput[] = [];
    for (const row of fixArr) {
      if (fixes.length >= maxPoints) break;
      const lat = Number(row.lat);
      const lng = Number(row.lng ?? row.lon);
      validateGpsCoord(lat, lng);
      const ts = Number(row.timestampMs ?? row.t_ms ?? Date.now());
      const spd = Number(row.speedMps ?? row.speed_mps ?? 0);
      const cleanSpd = Number.isFinite(spd) && spd >= 0 ? spd : 0;
      const motion = classifyMotionBySpeed(cleanSpd);
      fixes.push({
        timestampMs: ts > 1_000_000_000_000 ? ts : Date.now(),
        lat: roundCoord(lat),
        lng: roundCoord(lng),
        accuracyM: Number(row.accuracyM ?? row.accuracy_m ?? 4.5),
        speedMps: cleanSpd,
        bearingDeg: Number(row.bearingDeg ?? row.bearing_deg ?? 0),
        placeName: String(row.placeName ?? row.road ?? 'Phone-Farm GPS Fix').slice(0, 140),
        address: row.address ? String(row.address).slice(0, 200) : undefined,
        semanticType: motion.semanticType,
        activityType: motion.activityType,
        source: 'phone_farm_gps',
        deviceId: row.deviceId ?? row.device_id,
        routeId: row.routeId ?? row.route_id,
      });
    }
    if (fixes.length === 0) {
      throw new Error('GPS fix array contained no valid coordinates');
    }
    fixes.sort((a, b) => a.timestampMs - b.timestampMs);
    return { format: 'phone_farm_fixes', fixes };
  }

  throw new Error('Unrecognized location history format');
}
