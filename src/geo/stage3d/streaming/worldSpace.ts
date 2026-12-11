/**
 * WORLD_STREAMING S4 — Persistent world space: every venue gets fixed world
 * coordinates.
 *
 * A streamed city needs ONE world where Ballantyne is always 1.4 km east of
 * Charlotte and the same café is always at the same tile. Today venue geometry
 * is built at origin in relative coordinates; this story only *creates the
 * persistent index* — existing per-scene local coordinates are untouched
 * (S10 translates at draw time).
 *
 * Units and projection (documented, in code, per story acceptance):
 *   - 1 world unit = 1 metre.
 *   - Projection: equirectangular, relative to each hub's fixed anchor
 *     (`data/geo/hubs.json` hub lat/lng — the office address row):
 *       worldX = (lng - anchorLng) * METERS_PER_DEG_LAT * cos(anchorLat)
 *       worldZ = -(lat - anchorLat) * METERS_PER_DEG_LAT        (Y up; +Z south)
 *     METERS_PER_DEG_LAT = 111320 m (WGS84 mean meridian metre).
 *   - Each hub is placed at a deterministic origin on a fixed 4 km grid so
 *     hubs can never overlap: hub i (sorted by slug) sits at
 *     (col * HUB_GRID_M, row * HUB_GRID_M), col = i % 5, row = floor(i / 5).
 *
 * Deterministic by construction: same data ⇒ same coordinates, no clock, no
 * randomness, no mutation. All functions pure; the manifest is memoized once
 * per process (S5/S10 consume it read-only).
 */

import hubsJson from '../../../../data/geo/hubs.json';
import neighborhoodsJson from '../../../../data/geo/neighborhoods.json';

/** Metres per degree of latitude (WGS84 mean). */
export const METERS_PER_DEG_LAT = 111320;

/** World-grid spacing between hub origins (each hub spans < 2 km). */
export const HUB_GRID_M = 4000;

/** Integer tile edge for venue/hood placement (matches the S5 street grid). */
export const TILE_M = 24;

/** Number of hub-origin grid columns before wrapping rows. */
const HUB_GRID_COLS = 5;

type LatLng = { lat: number; lng: number };

type HubPlace = { id: string; kind: string; name: string; lat: number; lng: number };

type HubData = {
  slug: string;
  name: string;
  lat: number;
  lng: number;
  places: HubPlace[];
};

type HubGeoFile = { generatedAt?: string; attribution?: string; hubs: HubData[] };

type NeighborhoodsFile = Record<string, { home: LatLng; hoods: (LatLng & { name: string })[] }>;

const hubs = (hubsJson as HubGeoFile).hubs ?? [];
const neighborhoods = neighborhoodsJson as NeighborhoodsFile;

/** Deterministic hub order: sorted by slug. */
const HUBS_BY_SLUG = [...hubs].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));

/** Hub index on the world grid, from the sorted-slug order. */
function hubIndex(hubSlug: string): number {
  const i = HUBS_BY_SLUG.findIndex((h) => h.slug === hubSlug);
  if (i < 0) throw new Error(`worldSpace: unknown hub "${hubSlug}"`);
  return i;
}

/** Deterministic world origin (metres) for a hub's anchor point. */
export function hubOrigin(hubSlug: string): { x: number; z: number } {
  const i = hubIndex(hubSlug);
  const col = i % HUB_GRID_COLS;
  const row = Math.floor(i / HUB_GRID_COLS);
  return { x: col * HUB_GRID_M, z: row * HUB_GRID_M };
}

/** Equirectangular projection of a lat/lng onto metres relative to an anchor. */
function projectDelta(lat: number, lng: number, anchor: LatLng): { dx: number; dz: number } {
  const dx = (lng - anchor.lng) * METERS_PER_DEG_LAT * Math.cos((anchor.lat * Math.PI) / 180);
  const dz = -(lat - anchor.lat) * METERS_PER_DEG_LAT;
  return { dx, dz };
}

export type WorldPos = {
  hubSlug: string;
  /** Persistent world coordinates in metres (1 unit = 1 m). */
  worldX: number;
  worldZ: number;
  /** Coordinates relative to the hub anchor (the value scene code consumes). */
  localX: number;
  localZ: number;
  /** Integer tile on the 24 m grid (shared with the S5 street layout). */
  tileX: number;
  tileZ: number;
};

function toWorld(hubSlug: string, lat: number, lng: number): WorldPos {
  const hub = HUBS_BY_SLUG[hubIndex(hubSlug)];
  const { dx, dz } = projectDelta(lat, lng, { lat: hub.lat, lng: hub.lng });
  const origin = hubOrigin(hubSlug);
  const worldX = origin.x + dx;
  const worldZ = origin.z + dz;
  return {
    hubSlug,
    worldX,
    worldZ,
    localX: dx,
    localZ: dz,
    tileX: Math.floor(worldX / TILE_M),
    tileZ: Math.floor(worldZ / TILE_M),
  };
}

/** Persistent world position of a venue (hub place by id). Deterministic. */
export function worldPosForPlace(hubSlug: string, placeId: string): WorldPos | null {
  const hub = HUBS_BY_SLUG.find((h) => h.slug === hubSlug);
  if (!hub) return null;
  const place = hub.places?.find((p) => p.id === placeId);
  if (!place) return null;
  return toWorld(hubSlug, place.lat, place.lng);
}

/** Every venue of the hub, in deterministic (slug, placeId) order. */
export function worldPosForAllPlaces(hubSlug: string): WorldPos[] {
  const hub = HUBS_BY_SLUG.find((h) => h.slug === hubSlug);
  if (!hub?.places) return [];
  return [...hub.places]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((p) => toWorld(hubSlug, p.lat, p.lng));
}

/** Persistent world position of a neighbourhood centre by name. */
export function worldPosForHood(hubSlug: string, hoodName: string): WorldPos | null {
  const hood = findHood(hubSlug, hoodName);
  return hood ? toWorld(hubSlug, hood.lat, hood.lng) : null;
}

/** Every hood of the hub from `data/geo/neighborhoods.json`. */
export function worldPosForAllHoods(hubSlug: string): WorldPos[] {
  const entry = neighborhoods[hubSlug];
  if (!entry?.hoods) return [];
  return [...entry.hoods]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((h) => toWorld(hubSlug, h.lat, h.lng));
}

function findHood(hubSlug: string, hoodName: string): (LatLng & { name: string }) | null {
  const entry = neighborhoods[hubSlug];
  if (!entry?.hoods) return null;
  const name = hoodName.trim().toLowerCase();
  return entry.hoods.find((h) => h.name.trim().toLowerCase() === name) ?? null;
}

/**
 * Per-hub boundary box (world metres), padded by 128 m so chunk queries near
 * the edge behave past the last venue. Deterministic from the data.
 */
export function hubBounds(hubSlug: string): {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
} {
  const PAD = 128;
  const all = [...worldPosForAllPlaces(hubSlug), ...worldPosForAllHoods(hubSlug)];
  if (!all.length) {
    const o = hubOrigin(hubSlug);
    return { minX: o.x, maxX: o.x, minZ: o.z, maxZ: o.z };
  }
  return {
    minX: Math.min(...all.map((p) => p.worldX)) - PAD,
    maxX: Math.max(...all.map((p) => p.worldX)) + PAD,
    minZ: Math.min(...all.map((p) => p.worldZ)) - PAD,
    maxZ: Math.max(...all.map((p) => p.worldZ)) + PAD,
  };
}
