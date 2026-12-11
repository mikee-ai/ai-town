/**
 * WORLD_STREAMING W-S5 — Persistent City Chunk Manifest (`manifest.ts`).
 *
 * Assigns every venue of a Carolinas hub (`data/geo/hubs.json` + optional
 * `VenueBlueprintsManifest` / `getVenueBlueprintsSync()` enrichment) to its
 * deterministic 48 m chunk tile in persistent world space (`worldSpace.ts`),
 * connects occupied venue + neighbourhood tiles into a continuous block graph,
 * emits vertex-exact 24 m N/S and E/W street spine segments sharing 48 m tile
 * border endpoints, and populates deterministic seeded sidewalk prop pools.
 *
 * Pure, immutable, frontend-only: zero GL, zero DOM, zero clock/randomness.
 */

import hubsJson from '../../../../data/geo/hubs.json';
import neighborhoodsJson from '../../../../data/geo/neighborhoods.json';
import { CHUNK_TILE_M } from './chunkKey';
import { hubBounds, TILE_M, worldPosForHood, worldPosForPlace } from './worldSpace';
import {
  getRealWorldManifestSync,
  getVenueBlueprintsSync,
  type VenueBlueprint,
  type VenueBlueprintsManifest,
} from '../realworld';

export const STREET_GRID_M = TILE_M; // 24 m N/S and E/W grid spacing
export const DEFAULT_STREET_WIDTH_M = 8.0;

export type PropKind = 'tree' | 'lamp' | 'hydrant' | 'bench';

export interface ChunkBounds2D {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface VenuePlacement {
  readonly placeId: string;
  readonly name: string;
  readonly kind: string;
  readonly blueprintKey: string | null;
  readonly worldX: number;
  readonly worldZ: number;
  readonly tileX: number;
  readonly tileZ: number;
  readonly tileKey: string;
  readonly yaw: number;
  readonly seed: number;
  readonly interiorRgbdPath: string | null;
  readonly exteriorRgbdPath: string | null;
  readonly logoPath: string | null;
}

export interface StreetSpineSegment {
  readonly id: string;
  readonly axis: 'NS' | 'EW';
  readonly bandIndex: number;
  readonly streetName: string;
  readonly x0: number;
  readonly z0: number;
  readonly x1: number;
  readonly z1: number;
  readonly widthM: number;
}

export interface PropPlacement {
  readonly id: string;
  readonly kind: PropKind;
  readonly worldX: number;
  readonly worldZ: number;
  readonly yaw: number;
  readonly scale: number;
  readonly seed: number;
}

export interface ChunkContent {
  readonly tileX: number;
  readonly tileZ: number;
  readonly tileKey: string;
  readonly seed: number;
  readonly bounds: ChunkBounds2D;
  readonly venues: readonly VenuePlacement[];
  readonly streets: readonly StreetSpineSegment[];
  readonly props: readonly PropPlacement[];
}

export interface CityManifest {
  readonly hubSlug: string;
  readonly tileSizeM: number;
  readonly bounds: ChunkBounds2D;
  readonly hubBounds: ChunkBounds2D;
  readonly streetNames: readonly string[];
  readonly chunks: readonly ChunkContent[];
  readonly chunksByKey: Readonly<Record<string, ChunkContent>>;
  readonly venues: readonly VenuePlacement[];
  readonly venueByPlaceId: Readonly<Record<string, VenuePlacement>>;
}

type RawHubPlace = {
  id: string;
  name: string;
  kind: string;
  lat: number;
  lng: number;
};

type RawHub = {
  slug: string;
  name: string;
  street?: string;
  places: RawHubPlace[];
};

type RawHubsFile = {
  hubs: RawHub[];
};

type RawNeighborhoodsFile = Record<
  string,
  {
    home?: { lat: number; lng: number; name?: string };
    hoods?: Array<{ lat: number; lng: number; name: string }>;
  }
>;

const HUBS_LIST: readonly RawHub[] = (hubsJson as RawHubsFile).hubs ?? [];
const NEIGHBORHOODS_MAP: RawNeighborhoodsFile = neighborhoodsJson as RawNeighborhoodsFile;

/**
 * Ground-truth OpenStreetMap street rosters per Carolinas hub (mirrors
 * `/realview/manifest.json` so headless/SSR builds before `fetch` resolve the
 * exact real streets with zero invented names).
 */
const FALLBACK_HUB_STREETS: Readonly<Record<string, readonly string[]>> = {
  asheville: [
    'Biltmore Avenue',
    'Court Plaza',
    'Eagle Street',
    'Wall Street',
    'Church Street',
    'West Pack Square',
    'Marjorie Street',
    'Carolina Lane',
    'Haywood Street',
    'Ravenscroft Drive',
    'Tingle Alley',
    'South Market Street',
  ],
  ballantyne: [
    'Brixham Hill Avenue',
    'Conlan Circle',
    'Ballantyne Medical Place',
    'Huffines Lane',
    'Johnston Road',
    'Don Lochman Lane',
    'John J Delaney Drive',
    'Durant Boulevard',
    'Ballantyne Corporate Place',
    'Ballantyne Commons Parkway',
  ],
  beaufort: [
    'Bay Street',
    'North Street',
    'Port Republic Street',
    'Craven Street',
    'West Street',
    'Charles Street',
    'East Street',
    'Federal Street',
    'New Street',
    'King Street',
  ],
  bluffton: [
    'Traders Cross',
    'Pritchard Street',
    'Dubois Lane',
    'Church Street',
    'Bruin Road',
    'Calhoun Street',
    'Boundary Street',
    'Bluffton Road',
    'Lawton Street',
    'Green Street',
  ],
  charleston: [
    'Meeting Street',
    'Archdale Street',
    'Magazine Street',
    'South Market Street',
    'North Market Street',
    'Orange Street',
    'Legare Street',
    'Queen Street',
    'Princess Street',
    'Clifford Street',
  ],
  columbia: [
    'Main Street',
    'Lady Street',
    'Marion Street',
    'Washington Street',
    'Gervais Street',
    'Bull Street',
    'Hampton Street',
    'Senate Street',
    'Taylor Street',
    'Assembly Street',
  ],
  dilworth: [
    'East Boulevard',
    'Lyndhurst Avenue',
    'West Worthington Avenue',
    'West Kingston Avenue',
    'West Tremont Avenue',
    'East Tremont Avenue',
    'Winthrop Avenue',
    'Camden Road',
  ],
  'fort-mill': [
    'Market Street',
    'Monroe White Street',
    'Faile Street',
    'Parks Street',
    'Spratt Street',
    'Springs Street',
    'Ardrey Street',
    'Railroad Avenue',
  ],
  greenville: [
    'East North Street',
    'South Main Street',
    'North Main Street',
    'West Court Street',
    'Heldman Street',
    'South Irvine Street',
    'South Laurens Street',
    'North Church Street',
  ],
  'lake-norman': [
    'West Catawba Avenue',
    'Jetton Road',
    'Old Jetton Road',
    'Beaufain Street',
    'Juanita Lane',
    'Harbor View Drive',
    'North Cove Road',
    'Nantz Road',
  ],
  monroe: [
    'North Main Street',
    'South Main Street',
    'North Charlotte Avenue',
    'South Charlotte Avenue',
    'Alton Street',
    'West Talleyrand Avenue',
    'Gordon Street',
    'Winchester Avenue',
  ],
  'mount-pleasant': [
    'Mill Street',
    'Rivers Street',
    'Patjens Lane',
    'May Lane',
    'Rose Lane',
    'Bennett Street',
    'Pelzer Drive',
    'Haddrell Street',
  ],
  spartanburg: [
    'North Church Street',
    'East Main Street',
    'West Main Street',
    'North Liberty Street',
    'South Liberty Street',
    'North Converse Street',
    'West Kennedy Street',
    'Magnolia Street',
  ],
  summerville: [
    'East 1st North Street',
    'East 3rd North Street',
    'East Richardson Avenue',
    'West Luke Street',
    'South Gum Street',
    'North Magnolia Street',
    'Berlin G Myers Parkway',
    'West 2nd North Street',
  ],
  weddington: [
    'Providence Road',
    'Weddington Matthews Road',
    'Blossom Hill Drive',
    'Pearlstone Lane',
    'Stirrup Court',
    'Shagbark Lane',
  ],
};

const PROP_KINDS: readonly PropKind[] = ['tree', 'lamp', 'hydrant', 'bench'];

interface CacheEntry {
  readonly bpRef: Record<string, VenueBlueprint> | null;
  readonly rwStreetsKey: string;
  readonly manifest: CityManifest;
}

const manifestCache = new Map<string, CacheEntry>();

export function clearCityManifestCache(): void {
  manifestCache.clear();
}

function cleanZero(n: number): number {
  return n === 0 ? 0 : n;
}

/** Deterministic 32-bit FNV-1a hash (unsigned integer). */
export function fnv1a32(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Deterministic Mulberry32 PRNG returning floats in [0, 1). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function posMod(n: number, mod: number): number {
  return ((n % mod) + mod) % mod;
}

function normLabel(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function stripStreetAddress(addr: string | undefined, fallbackName: string): string {
  if (!addr) return fallbackName;
  const firstClause = addr.split(',')[0]?.trim() ?? '';
  const withoutNumber = firstClause.replace(/^\d+[A-Za-z-]*\s+/, '').trim();
  return withoutNumber || firstClause || fallbackName;
}

function resolveHubStreetRoster(hub: RawHub): readonly string[] {
  const rw = getRealWorldManifestSync();
  const rwStreets = rw?.hubs?.[hub.slug]?.streetNames;
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string | undefined): void => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };

  if (rwStreets && rwStreets.length > 0) {
    for (const s of rwStreets) push(s);
  }
  const fallback = FALLBACK_HUB_STREETS[hub.slug];
  if (fallback) {
    for (const s of fallback) push(s);
  }
  push(stripStreetAddress(hub.street, hub.name));
  if (out.length === 0) push(hub.name);
  return out;
}

/** Signed 48 m chunk tile coordinate matching worldSpace signed metres. */
export function signedTileCoord(worldAxisM: number): number {
  if (!Number.isFinite(worldAxisM)) return 0;
  return Math.floor(worldAxisM / CHUNK_TILE_M);
}

export function formatTileKey(tileX: number, tileZ: number): string {
  return `${cleanZero(tileX)}:${cleanZero(tileZ)}:full`;
}

/**
 * Deterministic cardinal storefront yaw facing the closest 24 m street spine
 * (`24 * k + 12` on X or Z).
 */
function computeStorefrontYaw(worldX: number, worldZ: number): number {
  const nearestStreetX = Math.floor(worldX / STREET_GRID_M) * STREET_GRID_M + STREET_GRID_M * 0.5;
  const nearestStreetZ = Math.floor(worldZ / STREET_GRID_M) * STREET_GRID_M + STREET_GRID_M * 0.5;
  const dx = nearestStreetX - worldX;
  const dz = nearestStreetZ - worldZ;
  if (Math.abs(dz) <= Math.abs(dx)) {
    return dz >= 0 ? 0 : Math.PI;
  }
  return dx >= 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
}

function findBlueprintForPlace(
  bpMap: Record<string, VenueBlueprint> | null,
  hubSlug: string,
  placeId: string,
  placeName: string,
): VenueBlueprint | null {
  if (!bpMap) return null;
  const direct = bpMap[`${hubSlug}:${placeId}`];
  if (direct) return direct;
  const target = normLabel(placeName);
  if (!target) return null;
  const keys = Object.keys(bpMap).sort();
  for (let i = 0; i < keys.length; i++) {
    const candidate = bpMap[keys[i]];
    if (candidate.hubSlug === hubSlug && normLabel(candidate.name) === target) {
      return candidate;
    }
  }
  return null;
}

function buildChunkStreets(
  tileX: number,
  tileZ: number,
  bounds: ChunkBounds2D,
  nsStreets: readonly string[],
  ewStreets: readonly string[],
): StreetSpineSegment[] {
  const segments: StreetSpineSegment[] = [];
  const midX = cleanZero(bounds.minX + STREET_GRID_M);
  const midZ = cleanZero(bounds.minZ + STREET_GRID_M);

  // Two 24 m E/W bands per 48 m chunk at z = minZ + 12 and z = minZ + 36.
  // Each band splits into two 24 m segments meeting at midX and terminating on
  // exact 48 m vertical borders minX / maxX so horizontally adjacent tiles
  // share bit-identical [seamX, z] endpoints and streetName.
  for (let sub = 0; sub < 2; sub++) {
    const bandZ = tileZ * 2 + sub;
    const z = cleanZero(bounds.minZ + sub * STREET_GRID_M + STREET_GRID_M * 0.5);
    const streetName = ewStreets[posMod(bandZ, ewStreets.length)];
    segments.push({
      id: `ew:${tileX}:${tileZ}:${sub}:0`,
      axis: 'EW',
      bandIndex: bandZ,
      streetName,
      x0: bounds.minX,
      z0: z,
      x1: midX,
      z1: z,
      widthM: DEFAULT_STREET_WIDTH_M,
    });
    segments.push({
      id: `ew:${tileX}:${tileZ}:${sub}:1`,
      axis: 'EW',
      bandIndex: bandZ,
      streetName,
      x0: midX,
      z0: z,
      x1: bounds.maxX,
      z1: z,
      widthM: DEFAULT_STREET_WIDTH_M,
    });
  }

  // Two 24 m N/S bands per 48 m chunk at x = minX + 12 and x = minX + 36.
  // Terminate on exact 48 m horizontal borders minZ / maxZ so vertically
  // adjacent tiles share bit-identical [x, seamZ] endpoints and streetName.
  for (let sub = 0; sub < 2; sub++) {
    const bandX = tileX * 2 + sub;
    const x = cleanZero(bounds.minX + sub * STREET_GRID_M + STREET_GRID_M * 0.5);
    const streetName = nsStreets[posMod(bandX, nsStreets.length)];
    segments.push({
      id: `ns:${tileX}:${tileZ}:${sub}:0`,
      axis: 'NS',
      bandIndex: bandX,
      streetName,
      x0: x,
      z0: bounds.minZ,
      x1: x,
      z1: midZ,
      widthM: DEFAULT_STREET_WIDTH_M,
    });
    segments.push({
      id: `ns:${tileX}:${tileZ}:${sub}:1`,
      axis: 'NS',
      bandIndex: bandX,
      streetName,
      x0: x,
      z0: midZ,
      x1: x,
      z1: bounds.maxZ,
      widthM: DEFAULT_STREET_WIDTH_M,
    });
  }

  return segments;
}

function buildChunkProps(
  hubSlug: string,
  tileX: number,
  tileZ: number,
  bounds: ChunkBounds2D,
  chunkSeed: number,
): PropPlacement[] {
  const rand = mulberry32(chunkSeed);
  const props: PropPlacement[] = [];

  // Eight deterministic sidewalk anchor slots (4 quadrants × 2 street verges),
  // strictly inset from 48 m borders and clear of 12 m / 36 m carriageway centrelines.
  const vergeOffsets: ReadonlyArray<readonly [number, number, number]> = [
    [6.2, 5.5, 0],
    [17.8, 18.5, Math.PI],
    [30.2, 5.5, 0],
    [41.8, 18.5, Math.PI],
    [5.5, 29.8, Math.PI * 0.5],
    [18.5, 42.2, -Math.PI * 0.5],
    [29.8, 29.8, 0],
    [42.2, 42.2, Math.PI],
  ];

  for (let i = 0; i < vergeOffsets.length; i++) {
    const [ox, oz, baseYaw] = vergeOffsets[i];
    // Guarantee all 4 prop kinds appear across the city deterministically.
    const kind = PROP_KINDS[(i + posMod(tileX * 3 + tileZ * 5, PROP_KINDS.length)) % PROP_KINDS.length];
    const jitterX = (rand() - 0.5) * 1.2;
    const jitterZ = (rand() - 0.5) * 1.2;
    const worldX = Math.round((bounds.minX + ox + jitterX) * 1000) / 1000;
    const worldZ = Math.round((bounds.minZ + oz + jitterZ) * 1000) / 1000;
    const scale = Math.round((0.9 + rand() * 0.25) * 1000) / 1000;
    const propSeed = fnv1a32(`${hubSlug}:prop:${tileX}:${tileZ}:${i}`);
    props.push({
      id: `${tileX}:${tileZ}:prop:${i}`,
      kind,
      worldX: cleanZero(worldX),
      worldZ: cleanZero(worldZ),
      yaw: cleanZero(baseYaw),
      scale,
      seed: propSeed,
    });
  }

  return props;
}

export function buildCityManifest(
  hubSlug: string,
  opts?: { blueprints?: VenueBlueprintsManifest | null },
): CityManifest {
  const hub = HUBS_LIST.find((h) => h.slug === hubSlug);
  if (!hub) {
    throw new Error(`manifest: unknown hub "${hubSlug}"`);
  }

  const hasExplicitBpOpt = opts?.blueprints !== undefined;
  const globalBp = getVenueBlueprintsSync();
  const rwSync = getRealWorldManifestSync();
  const rwStreetsKey = rwSync?.hubs?.[hubSlug]?.streetNames?.join('|') ?? '';

  if (!hasExplicitBpOpt) {
    const hit = manifestCache.get(hubSlug);
    if (hit && hit.bpRef === globalBp && hit.rwStreetsKey === rwStreetsKey) {
      return hit.manifest;
    }
  }

  const bpMap: Record<string, VenueBlueprint> | null = hasExplicitBpOpt
    ? opts?.blueprints?.venues ?? null
    : globalBp;
  const explicitNullBp = hasExplicitBpOpt && opts?.blueprints === null;

  const streetNames = resolveHubStreetRoster(hub);
  const ewStreets: string[] = [];
  const nsStreets: string[] = [];
  for (let i = 0; i < streetNames.length; i++) {
    if (i % 2 === 0) ewStreets.push(streetNames[i]);
    else nsStreets.push(streetNames[i]);
  }
  if (nsStreets.length === 0) nsStreets.push(streetNames[0]);
  if (ewStreets.length === 0) ewStreets.push(streetNames[0]);

  const sortedPlaces = [...(hub.places ?? [])].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );

  const venues: VenuePlacement[] = [];
  const venueByPlaceId: Record<string, VenuePlacement> = {};
  const venuesByCoordKey = new Map<string, VenuePlacement[]>();
  const occupiedCoords = new Map<string, { tileX: number; tileZ: number }>();

  const markTile = (tileX: number, tileZ: number): void => {
    const ck = `${cleanZero(tileX)}:${cleanZero(tileZ)}`;
    if (!occupiedCoords.has(ck)) {
      occupiedCoords.set(ck, { tileX: cleanZero(tileX), tileZ: cleanZero(tileZ) });
    }
  };

  for (let i = 0; i < sortedPlaces.length; i++) {
    const place = sortedPlaces[i];
    const pos = worldPosForPlace(hubSlug, place.id);
    if (!pos) continue;

    const tileX = cleanZero(signedTileCoord(pos.worldX));
    const tileZ = cleanZero(signedTileCoord(pos.worldZ));
    const tileKey = formatTileKey(tileX, tileZ);

    const matchedBp = findBlueprintForPlace(bpMap, hubSlug, place.id, place.name);
    const blueprintKey = explicitNullBp
      ? null
      : bpMap !== null
        ? matchedBp?.key ?? null
        : `${hubSlug}:${place.id}`;

    const placement: VenuePlacement = {
      placeId: place.id,
      name: matchedBp?.name || place.name,
      kind: matchedBp?.kind || place.kind,
      blueprintKey,
      worldX: cleanZero(pos.worldX),
      worldZ: cleanZero(pos.worldZ),
      tileX,
      tileZ,
      tileKey,
      yaw: cleanZero(computeStorefrontYaw(pos.worldX, pos.worldZ)),
      seed: fnv1a32(`${hubSlug}:venue:${place.id}`),
      interiorRgbdPath: matchedBp?.interior.interiorRgbdPath ?? null,
      exteriorRgbdPath: matchedBp?.interior.exteriorRgbdPath ?? null,
      logoPath: matchedBp?.brand.logoPath ?? null,
    };

    venues.push(placement);
    venueByPlaceId[placement.placeId] = placement;

    const coordKey = `${tileX}:${tileZ}`;
    let bucket = venuesByCoordKey.get(coordKey);
    if (!bucket) {
      bucket = [];
      venuesByCoordKey.set(coordKey, bucket);
    }
    bucket.push(placement);

    // Mark the venue's own chunk plus its 4 cardinal street-adjacent neighbours.
    markTile(tileX, tileZ);
    markTile(tileX - 1, tileZ);
    markTile(tileX + 1, tileZ);
    markTile(tileX, tileZ - 1);
    markTile(tileX, tileZ + 1);
  }

  // Anchor neighbourhood centres via `worldPosForHood` so hood plazas join the chunk graph.
  const hoodEntries = [...(NEIGHBORHOODS_MAP[hubSlug]?.hoods ?? [])].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  const anchorTiles: Array<{ tileX: number; tileZ: number }> = [];
  for (let i = 0; i < venues.length; i++) {
    anchorTiles.push({ tileX: venues[i].tileX, tileZ: venues[i].tileZ });
  }
  for (let i = 0; i < hoodEntries.length; i++) {
    const hoodPos = worldPosForHood(hubSlug, hoodEntries[i].name);
    if (!hoodPos) continue;
    const htx = cleanZero(signedTileCoord(hoodPos.worldX));
    const htz = cleanZero(signedTileCoord(hoodPos.worldZ));
    markTile(htx, htz);
    anchorTiles.push({ tileX: htx, tileZ: htz });
  }

  // Sort anchors deterministically and connect consecutive anchors with L-shaped
  // Manhattan tile corridors so all occupied tiles form one continuous street graph.
  anchorTiles.sort((a, b) => a.tileZ - b.tileZ || a.tileX - b.tileX);
  for (let i = 1; i < anchorTiles.length; i++) {
    const prev = anchorTiles[i - 1];
    const curr = anchorTiles[i];
    let cx = prev.tileX;
    let cz = prev.tileZ;
    const stepX = curr.tileX >= cx ? 1 : -1;
    while (cx !== curr.tileX) {
      cx += stepX;
      markTile(cx, cz);
    }
    const stepZ = curr.tileZ >= cz ? 1 : -1;
    while (cz !== curr.tileZ) {
      cz += stepZ;
      markTile(cx, cz);
    }
  }

  const sortedCoords = [...occupiedCoords.values()].sort(
    (a, b) => a.tileZ - b.tileZ || a.tileX - b.tileX,
  );

  let minTileX = Infinity;
  let maxTileX = -Infinity;
  let minTileZ = Infinity;
  let maxTileZ = -Infinity;

  const chunks: ChunkContent[] = [];
  const chunksByKey: Record<string, ChunkContent> = {};

  for (let i = 0; i < sortedCoords.length; i++) {
    const { tileX, tileZ } = sortedCoords[i];
    if (tileX < minTileX) minTileX = tileX;
    if (tileX > maxTileX) maxTileX = tileX;
    if (tileZ < minTileZ) minTileZ = tileZ;
    if (tileZ > maxTileZ) maxTileZ = tileZ;

    const bounds: ChunkBounds2D = {
      minX: cleanZero(tileX * CHUNK_TILE_M),
      maxX: cleanZero((tileX + 1) * CHUNK_TILE_M),
      minZ: cleanZero(tileZ * CHUNK_TILE_M),
      maxZ: cleanZero((tileZ + 1) * CHUNK_TILE_M),
    };
    const tileKey = formatTileKey(tileX, tileZ);
    const chunkSeed = fnv1a32(`${hubSlug}:chunk:${tileX}:${tileZ}`);
    const coordKey = `${tileX}:${tileZ}`;
    const chunkVenues = venuesByCoordKey.get(coordKey) ?? [];
    const streets = buildChunkStreets(tileX, tileZ, bounds, nsStreets, ewStreets);
    const props = buildChunkProps(hubSlug, tileX, tileZ, bounds, chunkSeed);

    const chunk: ChunkContent = {
      tileX,
      tileZ,
      tileKey,
      seed: chunkSeed,
      bounds,
      venues: chunkVenues,
      streets,
      props,
    };
    chunks.push(chunk);
    chunksByKey[tileKey] = chunk;
  }

  const outerHubBounds = hubBounds(hubSlug);
  const manifestBounds: ChunkBounds2D =
    chunks.length > 0
      ? {
          minX: cleanZero(minTileX * CHUNK_TILE_M),
          maxX: cleanZero((maxTileX + 1) * CHUNK_TILE_M),
          minZ: cleanZero(minTileZ * CHUNK_TILE_M),
          maxZ: cleanZero((maxTileZ + 1) * CHUNK_TILE_M),
        }
      : outerHubBounds;

  const manifest: CityManifest = {
    hubSlug,
    tileSizeM: CHUNK_TILE_M,
    bounds: manifestBounds,
    hubBounds: outerHubBounds,
    streetNames,
    chunks,
    chunksByKey,
    venues,
    venueByPlaceId,
  };

  if (!hasExplicitBpOpt) {
    manifestCache.set(hubSlug, {
      bpRef: globalBp,
      rwStreetsKey,
      manifest,
    });
  }

  return manifest;
}
