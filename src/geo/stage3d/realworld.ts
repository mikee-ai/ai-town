/**
 * Real-World Geospatial, Brand Blueprint & RGBD Depth Manifest Loader
 * Connects AI Town TV · Carolinas' WebGL2 3D scenes to:
 *  1. Real OpenStreetMap building architecture (`/realview/manifest.json`)
 *  2. Per-venue cloned interior blueprints, real logos, brand palettes, menus,
 *     reviews, and Depth-Anything-V2 RGBD textures (`/realview/blueprints.json`).
 */

export type RealPhotoMeta = {
  id: string;
  path: string;
  source: string;
  caption: string;
  author: string;
  license: string;
  sourceUrl: string;
  lat: number;
  lng: number;
  isPano: boolean;
  heading: number | null;
};

export type RealNeighborBuilding = {
  levels: number;
  material: string;
  color: string;
  roofShape: string;
  widthM: number;
  label: string | null;
};

export type RealPlaceMeta = {
  id: string;
  hubSlug: string;
  name: string;
  kind: string;
  address: string;
  lat: number;
  lng: number;
  streetName: string;
  levels: number;
  material: string;
  color: string;
  roofShape: string;
  historic: boolean;
  outdoorSeating: boolean;
  adjacentShops: string[];
  neighborBuildings: RealNeighborBuilding[];
  photoId: string | null;
  altPhotoIds: string[];
};

export type RealHubMeta = {
  slug: string;
  name: string;
  city: string;
  state: string;
  lat: number;
  lng: number;
  archStyle: string;
  dominantMaterial: string;
  palette: string[];
  osmBuildingCount: number;
  photoIds: string[];
  streetNames: string[];
};

export type RealWorldManifest = {
  generatedAt: string;
  hubs: Record<string, RealHubMeta>;
  places: Record<string, RealPlaceMeta>;
  photos: Record<string, RealPhotoMeta>;
};

export type VenueBrandSpec = {
  logoPath: string | null;
  wordmarkFont: 'serif' | 'sans' | 'slab' | 'script' | 'mono';
  primaryHex: string;
  secondaryHex: string;
  cupHex: string;
  apronHex: string;
  signStyle: 'backlit_plaque' | 'exposed_neon' | 'gilt_wood' | 'industrial_stencil' | 'awning_script';
  tagline?: string | null;
  rating?: number;
  signatureItems: string[];
  reviewQuotes: { author: string; text: string }[];
};

export type VenueLayoutVariant =
  | 'counter_left_bistro'
  | 'counter_back_booths'
  | 'island_bar'
  | 'alley_brick_narrow'
  | 'open_hearth'
  | 'booth_diner'
  | 'fine_linen'
  | 'noodle_ramen_bar'
  | 'taproom_tanks'
  | 'whiskey_mirror_bar'
  | 'concert_stage_hall'
  | 'power_iron_gym'
  | 'boutique_mirror_turf'
  | 'coop_aisles'
  | 'artisan_boutique'
  | 'indie_stacks'
  | 'gallery_plinths'
  | 'sanctuary_nave'
  | 'civic_hall'
  | 'apothecary_clinic'
  | 'studio_office'
  | 'grand_lobby';

export type VenueInteriorSpec = {
  layoutVariant: VenueLayoutVariant;
  roomWidthM: number;
  ceilingHeightM: number;
  wallMat: number;
  wallHex: string;
  accentWallMat: number;
  accentWallHex: string;
  floorMat: number;
  floorHex: string;
  ceilingStyle: 'timber_beams' | 'exposed_duct' | 'pressed_tin' | 'coffered' | 'acoustic';
  ceilingHex: string;
  trimHex: string;
  windowStyle: 'historic_arch' | 'steel_grid' | 'storefront_plate' | 'clerestory' | 'stained_rose';
  lightingFixture: 'edison_pendant' | 'brass_globe' | 'industrial_dome' | 'track_spot' | 'chandelier' | 'neon_tube';
  lightKelvin: number;
  heroProps: string[];
  interiorRgbdPath: string | null;
  exteriorRgbdPath: string | null;
};

export type VenueBlueprint = {
  key: string;
  hubSlug: string;
  placeId: string;
  name: string;
  kind: string;
  city: string;
  state: string;
  address: string;
  website?: string | null;
  brand: VenueBrandSpec;
  interior: VenueInteriorSpec;
};

export type VenueBlueprintsManifest = {
  version: number;
  count: number;
  venues: Record<string, VenueBlueprint>;
};

export type ResolvedRealLocation = {
  hub: RealHubMeta;
  place: RealPlaceMeta | null;
  blueprint: VenueBlueprint | null;
  lat: number;
  lng: number;
  streetName: string;
  archStyle: string;
  material: string;
  color: string;
  levels: number;
  roofShape: string;
  historic: boolean;
  outdoorSeating: boolean;
  adjacentShops: string[];
  neighborBuildings: RealNeighborBuilding[];
  primaryPhoto: RealPhotoMeta | null;
  artPhoto: RealPhotoMeta | null;
  gallery: RealPhotoMeta[];
  googleStreetViewUrl: string;
  googleMapsPlaceUrl: string;
};

let cachedManifest: RealWorldManifest | null = null;
let cachedBlueprints: Record<string, VenueBlueprint> | null = null;
let loadPromise: Promise<RealWorldManifest | null> | null = null;
const listeners = new Set<() => void>();

export function getRealWorldManifestSync(): RealWorldManifest | null {
  return cachedManifest;
}

export function getVenueBlueprintsSync(): Record<string, VenueBlueprint> | null {
  return cachedBlueprints;
}

export function setRealWorldManifestForTest(
  m: RealWorldManifest | null,
  blueprints?: Record<string, VenueBlueprint> | null,
): void {
  cachedManifest = m;
  if (blueprints !== undefined) cachedBlueprints = blueprints;
}

export function subscribeRealWorldManifest(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function loadRealWorldManifest(): Promise<RealWorldManifest | null> {
  if (cachedManifest && cachedBlueprints) return Promise.resolve(cachedManifest);
  if (loadPromise) return loadPromise;
  if (typeof fetch !== 'function' || typeof window === 'undefined') {
    return Promise.resolve(null);
  }
  loadPromise = Promise.all([
    fetch('/realview/manifest.json')
      .then((r) => (r.ok ? (r.json() as Promise<RealWorldManifest>) : null))
      .catch(() => null),
    fetch('/realview/blueprints.json')
      .then((r) => (r.ok ? (r.json() as Promise<VenueBlueprintsManifest>) : null))
      .catch(() => null),
  ]).then(([data, bp]) => {
    if (bp && bp.venues) {
      cachedBlueprints = bp.venues;
    }
    if (data && data.hubs && data.photos) {
      cachedManifest = data;
    }
    listeners.forEach((fn) => fn());
    return cachedManifest;
  });
  return loadPromise;
}

function normName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function resolveVenueBlueprint(
  hubSlug: string,
  placeId?: string,
  placeTitle?: string,
): VenueBlueprint | null {
  if (!cachedBlueprints) return null;
  if (placeId && cachedBlueprints[`${hubSlug}:${placeId}`]) {
    return cachedBlueprints[`${hubSlug}:${placeId}`];
  }
  if (placeTitle) {
    const target = normName(placeTitle);
    if (target) {
      for (const b of Object.values(cachedBlueprints)) {
        if (b.hubSlug === hubSlug && normName(b.name) === target) {
          return b;
        }
      }
    }
  }
  return null;
}

export function resolveRealLocation(
  manifest: RealWorldManifest | null,
  hubSlug: string,
  placeId?: string,
  placeTitle?: string,
  fallbackLat?: number,
  fallbackLng?: number,
  residentIdx = 0,
): ResolvedRealLocation | null {
  if (!manifest) return null;
  const hub = manifest.hubs[hubSlug];
  if (!hub) return null;

  let place: RealPlaceMeta | null = null;
  if (placeId) {
    place = manifest.places[`${hubSlug}:${placeId}`] ?? null;
  }
  if (!place && placeTitle) {
    const target = normName(placeTitle);
    if (target) {
      for (const p of Object.values(manifest.places)) {
        if (p.hubSlug !== hubSlug) continue;
        if (normName(p.name) === target) {
          place = p;
          break;
        }
      }
    }
  }

  const blueprint = resolveVenueBlueprint(hubSlug, place?.id ?? placeId, place?.name ?? placeTitle);

  const hubPhotos = hub.photoIds.map((id) => manifest.photos[id]).filter(Boolean);
  let primaryPhoto: RealPhotoMeta | null = null;
  let gallery: RealPhotoMeta[] = [];

  if (place && place.photoId && manifest.photos[place.photoId]) {
    primaryPhoto = manifest.photos[place.photoId];
    const alts = place.altPhotoIds.map((id) => manifest.photos[id]).filter(Boolean);
    const seen = new Set<string>([primaryPhoto.id]);
    gallery = [primaryPhoto];
    for (const a of [...alts, ...hubPhotos]) {
      if (!seen.has(a.id)) {
        seen.add(a.id);
        gallery.push(a);
      }
    }
  } else if (hubPhotos.length) {
    const pick = Math.abs(residentIdx) % hubPhotos.length;
    primaryPhoto = hubPhotos[pick];
    gallery = [primaryPhoto, ...hubPhotos.filter((_, i) => i !== pick)];
  }

  const artPhoto = gallery.length > 1 ? gallery[1] : primaryPhoto;
  const lat = place?.lat ?? fallbackLat ?? hub.lat;
  const lng = place?.lng ?? fallbackLng ?? hub.lng;
  const queryLabel = place?.name ? `${place.name} ${hub.city} ${hub.state}` : `${placeTitle || hub.name} ${hub.city} ${hub.state}`;

  let neighborBuildings = place?.neighborBuildings ?? [];
  if (!neighborBuildings.length) {
    for (const p of Object.values(manifest.places)) {
      if (p.hubSlug === hubSlug && p.neighborBuildings.length >= 3) {
        neighborBuildings = p.neighborBuildings;
        break;
      }
    }
  }

  return {
    hub,
    place,
    blueprint,
    lat,
    lng,
    streetName: place?.streetName || hub.streetNames[Math.abs(residentIdx) % Math.max(1, hub.streetNames.length)] || hub.name,
    archStyle: hub.archStyle,
    material: place?.material || hub.dominantMaterial || 'brick',
    color: blueprint?.brand.primaryHex || place?.color || hub.palette[Math.abs(residentIdx) % Math.max(1, hub.palette.length)] || '#8f4938',
    levels: place?.levels ?? 2,
    roofShape: place?.roofShape || 'flat',
    historic: place?.historic ?? (hubSlug === 'charleston' || hubSlug === 'beaufort'),
    outdoorSeating: place?.outdoorSeating ?? false,
    adjacentShops: place?.adjacentShops ?? [],
    neighborBuildings,
    primaryPhoto,
    artPhoto,
    gallery: gallery.slice(0, 5),
    googleStreetViewUrl: `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat.toFixed(6)},${lng.toFixed(6)}`,
    googleMapsPlaceUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(queryLabel)}`,
  };
}
