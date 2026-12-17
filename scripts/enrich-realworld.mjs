#!/usr/bin/env node
/**
 * Real-World Geospatial & Street-Level Imagery Enrichment Pipeline
 * for AI Town TV · Carolinas (15 hubs, 282 real venues).
 *
 * Harvests 100% open-licensed, API-key-free real-world data:
 *  1. OpenStreetMap API v0.6 (/map.json): real building footprints, heights/levels,
 *     facade materials & colors, roof shapes, streets, and neighboring shops.
 *  2. Panoramax STAC API (CC BY-SA / Etalab): real street-level photos & 360° panos.
 *  3. KartaView v2 API (CC BY-SA): real street-level dashcam / street photos.
 *  4. Wikimedia Commons Geosearch & Search API (CC / PD): real high-res landscape
 *     photographs of Carolinas venues, streets, parks, landmarks, and historic districts.
 *
 * Outputs self-hosted, same-origin WebGL2-ready assets to public/realview/
 * with full CC attribution in public/realview/manifest.json.
 */

import { mkdir, writeFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const ROOT = resolve(process.cwd());
const OUT_DIR = join(ROOT, 'public', 'realview');
const IMG_DIR = join(OUT_DIR, 'img');
const CONVEX_URL = process.env.CONVEX_SELF_HOSTED_URL || 'http://127.0.0.1:3210';
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const UA = 'AITownTV-Carolinas/1.0 (https://aitown.tv; open-data geospatial enrichment)';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toR = (d) => (d * Math.PI) / 180;
  const dLat = toR(lat2 - lat1);
  const dLon = toR(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toR(lat1)) * Math.cos(toR(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function normColor(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{3}$/.test(s)) {
    return '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
  }
  const MAP = {
    red: '#9e4738', brick: '#8e4535', terracotta: '#b85d43', brown: '#75533e',
    tan: '#c4ab89', beige: '#d6c6ac', cream: '#e6dcc8', ivory: '#ece5d5',
    white: '#e6e2da', offwhite: '#dfd9ce', grey: '#8c8f94', gray: '#8c8f94',
    lightgrey: '#b5b8bc', darkgrey: '#585c62', charcoal: '#3d4147', black: '#2d3036',
    yellow: '#d8be74', ochre: '#c79b54', gold: '#c9a358', pink: '#d9a39b',
    salmon: '#d48d7a', peach: '#dfb398', blue: '#6e8ba8', lightblue: '#9ab3c9',
    green: '#6e8a70', sage: '#8da38c', mint: '#9ab8a4', teal: '#5d8a8a',
    sandstone: '#c9b18f', limestone: '#cfc8b8', granite: '#8f8c86',
  };
  for (const [k, v] of Object.entries(MAP)) {
    if (s.includes(k)) return v;
  }
  return null;
}

function normMaterial(raw, bldgType) {
  const s = String(raw || '').toLowerCase();
  if (s.includes('brick')) return 'brick';
  if (s.includes('stone') || s.includes('granite') || s.includes('limestone') || s.includes('sandstone')) return 'stone';
  if (s.includes('glass') || s.includes('mirror')) return 'glass';
  if (s.includes('wood') || s.includes('timber') || s.includes('clapboard') || s.includes('shingle')) return 'wood';
  if (s.includes('stucco') || s.includes('plaster') || s.includes('render')) return 'stucco';
  if (s.includes('concrete') || s.includes('cement') || s.includes('panel')) return 'concrete';
  if (s.includes('metal') || s.includes('steel') || s.includes('aluminum')) return 'metal';
  if (bldgType === 'house' || bldgType === 'residential' || bldgType === 'detached') return 'wood';
  return null;
}

function normRoof(raw) {
  const s = String(raw || '').toLowerCase();
  if (s.includes('gabl')) return 'gabled';
  if (s.includes('hip') || s.includes('pyram')) return 'hipped';
  if (s.includes('dome') || s.includes('onion')) return 'dome';
  if (s.includes('mansard')) return 'mansard';
  if (s.includes('skillion') || s.includes('shed')) return 'skillion';
  if (s.includes('flat')) return 'flat';
  return null;
}

const REGIONAL_ARCH = {
  asheville:       { style: 'appalachian_brick', defaultMat: 'brick',  palette: ['#8f4938', '#a8644a', '#7c6a58', '#c8b89e'] },
  greenville:      { style: 'mill_brick',        defaultMat: 'brick',  palette: ['#8a3f32', '#a35844', '#b89f82', '#6f5c4e'] },
  spartanburg:     { style: 'mill_brick',        defaultMat: 'brick',  palette: ['#8c4436', '#a8624b', '#c2b097', '#6c5a4c'] },
  charleston:      { style: 'lowcountry_pastel', defaultMat: 'stucco', palette: ['#e5c5b8', '#d9d3a8', '#bfd2cb', '#e8d8c0', '#c9a690'] },
  beaufort:        { style: 'lowcountry_pastel', defaultMat: 'wood',   palette: ['#e4dccb', '#cfd8cc', '#d8c5a8', '#c7d3db'] },
  bluffton:        { style: 'coastal_cottage',   defaultMat: 'wood',   palette: ['#e2dac8', '#c6d1c4', '#d4c2a6', '#b8c7ce'] },
  'mount-pleasant':{ style: 'coastal_cottage',   defaultMat: 'wood',   palette: ['#ded6c4', '#c5d0c8', '#cbb59c', '#b4c2cb'] },
  summerville:     { style: 'southern_porch',    defaultMat: 'wood',   palette: ['#e3d9c5', '#b98f70', '#cdd4c6', '#9e5642'] },
  columbia:        { style: 'southern_brick',    defaultMat: 'brick',  palette: ['#934c3a', '#c9baa0', '#7e6f60', '#a6654d'] },
  dilworth:        { style: 'piedmont_craftsman',defaultMat: 'brick',  palette: ['#8f4a3a', '#c4b49a', '#7e8e7a', '#a87d5a'] },
  ballantyne:      { style: 'uptown_modern',     defaultMat: 'stone',  palette: ['#b8b2a6', '#8d969e', '#c9bfa8', '#7a848e'] },
  'fort-mill':     { style: 'piedmont_mainst',   defaultMat: 'brick',  palette: ['#8e4838', '#bfa98e', '#a4644c', '#d4c9b4'] },
  'lake-norman':   { style: 'lakefront_timber',  defaultMat: 'wood',   palette: ['#c7b69c', '#98a69a', '#8c694e', '#d6cfc0'] },
  monroe:          { style: 'piedmont_mainst',   defaultMat: 'brick',  palette: ['#8c4637', '#b56e52', '#c8b89e', '#785f4e'] },
  weddington:      { style: 'estate_brick',      defaultMat: 'brick',  palette: ['#9e5846', '#d6cbb8', '#b5a28c', '#827364'] },
};

async function convexQuery(path, args = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (ADMIN_KEY) headers.Authorization = 'Convex ' + ADMIN_KEY;
  const r = await fetch(`${CONVEX_URL}/api/query`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ path, args, format: 'json' }),
  });
  const j = await r.json();
  if (j.status !== 'success') throw new Error(`Convex query ${path} failed: ${JSON.stringify(j)}`);
  return j.value;
}

/** Fetch OSM /api/0.6/map.json for a bounding box and parse buildings, streets, POIs. */
async function fetchOsmBox(lat, lng, halfDeg = 0.0036) {
  const bbox = `${(lng - halfDeg).toFixed(5)},${(lat - halfDeg).toFixed(5)},${(lng + halfDeg).toFixed(5)},${(lat + halfDeg).toFixed(5)}`;
  const url = `https://api.openstreetmap.org/api/0.6/map.json?bbox=${bbox}`;
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(14000),
    });
    if (!r.ok) return { buildings: [], streets: [], pois: [] };
    const j = await r.json();
    const els = j?.elements || [];
    const nodes = new Map();
    for (const e of els) {
      if (e.type === 'node') nodes.set(e.id, [e.lat, e.lon]);
    }
    const buildings = [];
    const streets = [];
    const pois = [];

    for (const e of els) {
      const t = e.tags || {};
      if (e.type === 'way' && t.building && Array.isArray(e.nodes) && e.nodes.length >= 3) {
        let sumLat = 0, sumLng = 0, cnt = 0;
        let minLat = 90, maxLat = -90, minLng = 180, maxLng = -180;
        for (const nid of e.nodes) {
          const pt = nodes.get(nid);
          if (!pt) continue;
          sumLat += pt[0]; sumLng += pt[1]; cnt++;
          if (pt[0] < minLat) minLat = pt[0];
          if (pt[0] > maxLat) maxLat = pt[0];
          if (pt[1] < minLng) minLng = pt[1];
          if (pt[1] > maxLng) maxLng = pt[1];
        }
        if (!cnt) continue;
        const cLat = sumLat / cnt;
        const cLng = sumLng / cnt;
        const wM = Math.max(4, Math.min(45, haversineM(cLat, minLng, cLat, maxLng)));
        const dM = Math.max(4, Math.min(45, haversineM(minLat, cLng, maxLat, cLng)));
        let levels = parseFloat(t['building:levels'] || '');
        const heightM = parseFloat(String(t.height || '').replace(/[^0-9.]/g, ''));
        if (!Number.isFinite(levels) && Number.isFinite(heightM) && heightM > 2) {
          levels = Math.max(1, Math.round(heightM / 3.4));
        }
        buildings.push({
          id: `way/${e.id}`,
          lat: cLat,
          lng: cLng,
          wM: Math.round(wM * 10) / 10,
          dM: Math.round(dM * 10) / 10,
          levels: Number.isFinite(levels) ? Math.max(1, Math.min(18, Math.round(levels))) : null,
          heightM: Number.isFinite(heightM) ? Math.round(heightM * 10) / 10 : null,
          material: normMaterial(t['building:material'] || t['building:cladding'], t.building),
          color: normColor(t['building:colour']),
          roofShape: normRoof(t['roof:shape']),
          roofColor: normColor(t['roof:colour']),
          historic: Boolean(t.historic || t['heritage'] || t['start_date']),
          name: t.name || null,
          bldgType: t.building,
          cuisine: t.cuisine || null,
          outdoorSeating: t.outdoor_seating === 'yes',
        });
      } else if (e.type === 'way' && t.highway && t.name && Array.isArray(e.nodes) && e.nodes.length >= 2) {
        const mid = nodes.get(e.nodes[Math.floor(e.nodes.length / 2)]);
        if (mid) streets.push({ name: t.name, lat: mid[0], lng: mid[1], highway: t.highway });
      }
      if (t.name && (t.amenity || t.shop || t.tourism || t.leisure)) {
        let pLat = e.lat, pLng = e.lon;
        if (e.type === 'way' && Array.isArray(e.nodes)) {
          const pt = nodes.get(e.nodes[0]);
          if (pt) { pLat = pt[0]; pLng = pt[1]; }
        }
        if (Number.isFinite(pLat) && Number.isFinite(pLng)) {
          pois.push({
            id: `${e.type}/${e.id}`,
            name: t.name,
            lat: pLat,
            lng: pLng,
            kind: t.amenity || t.shop || t.tourism || t.leisure,
            cuisine: t.cuisine || null,
            outdoorSeating: t.outdoor_seating === 'yes',
            historic: Boolean(t.historic),
            wikipedia: t.wikipedia || null,
            commons: t.wikimedia_commons || null,
          });
        }
      }
    }
    return { buildings, streets, pois };
  } catch {
    return { buildings: [], streets: [], pois: [] };
  }
}

/** Check if a Wikimedia filename looks like a clean real-world outdoor/indoor photograph. */
function isGoodPhotoTitle(title) {
  const s = title.toLowerCase();
  if (!/\.(jpe?g)$/.test(s)) return false;
  if (/(logo|flag|seal|map|locator|diagram|chart|plaque|sign_only|grave|tomb|headstone|document|letter|stamp|coin|portrait_of|mugshot|blueprint|floorplan|newspaper|poster|ticket|menu_card|receipt|certificate)/i.test(s)) {
    return false;
  }
  return true;
}

function stripHtml(s) {
  return String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

/** Query Panoramax STAC API for street-level photos around a hub. */
async function fetchPanoramaxPhotos(lat, lng, delta = 0.010, limit = 12) {
  const url = `https://api.panoramax.xyz/api/search?bbox=${(lng - delta).toFixed(5)},${(lat - delta).toFixed(5)},${(lng + delta).toFixed(5)},${(lat + delta).toFixed(5)}&limit=${limit}`;
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(9000) });
    if (!r.ok) return [];
    const j = await r.json();
    const out = [];
    for (const f of j?.features || []) {
      const imgUrl = f.assets?.sd?.href || f.assets?.hd?.href;
      const coords = f.geometry?.coordinates;
      if (!imgUrl || !Array.isArray(coords)) continue;
      const fov = f.properties?.['pers:interior_orientation']?.field_of_view;
      out.push({
        source: 'Panoramax',
        url: imgUrl,
        lat: coords[1],
        lng: coords[0],
        isPano: fov === 360 || f.properties?.['geovisio:image_type'] === 'equirectangular',
        heading: f.properties?.['view:azimuth'] ?? null,
        caption: `Street-level view (${f.properties?.['geovisio:producer'] || 'OpenStreetMap Panoramax'})`,
        author: f.properties?.['geovisio:producer'] || 'Panoramax Contributor',
        license: f.properties?.license || 'CC-BY-SA-4.0',
        sourceUrl: f.links?.find((l) => l.rel === 'self')?.href || 'https://panoramax.xyz',
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Query KartaView v2 API for street-level photos around a coordinate. */
async function fetchKartaViewPhotos(lat, lng, radius = 250, limit = 8) {
  const url = `https://api.kartaview.org/2.0/photo/?lat=${lat.toFixed(5)}&lng=${lng.toFixed(5)}&radius=${radius}&itemsPerPage=${limit}`;
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(7000) });
    if (!r.ok) return [];
    const j = await r.json();
    const out = [];
    for (const row of j?.result?.data || []) {
      const imgUrl = row.fileurlLTh || row.fileurlProc;
      if (!imgUrl || !Number.isFinite(Number(row.lat)) || !Number.isFinite(Number(row.lng))) continue;
      out.push({
        source: 'KartaView',
        url: imgUrl,
        lat: Number(row.lat),
        lng: Number(row.lng),
        isPano: row.projection && row.projection !== 'PLANE',
        heading: Number.isFinite(Number(row.heading)) ? Math.round(Number(row.heading)) : null,
        caption: `Street-level capture (${row.shotDate?.slice(0, 10) || 'KartaView'})`,
        author: row.username || 'KartaView Contributor',
        license: 'CC-BY-SA-4.0',
        sourceUrl: `https://kartaview.org/details/${row.sequenceId}/${row.sequenceIndex}`,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Query Wikimedia Commons geotagged landscape photographs near a coordinate. */
async function fetchWikimediaGeoPhotos(lat, lng, radius = 1400, limit = 16) {
  const url =
    `https://commons.wikimedia.org/w/api.php?action=query&generator=geosearch` +
    `&ggscoord=${lat.toFixed(5)}|${lng.toFixed(5)}&ggsradius=${radius}&ggsnamespace=6&ggslimit=${limit}` +
    `&prop=imageinfo|coordinates&iiprop=url|size|extmetadata&iiurlwidth=1024&format=json`;
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(9000) });
    if (!r.ok) return [];
    const j = await r.json();
    const pages = Object.values(j?.query?.pages || {});
    const out = [];
    for (const p of pages) {
      if (!isGoodPhotoTitle(p.title || '')) continue;
      const ii = p.imageinfo?.[0];
      if (!ii || !ii.thumburl) continue;
      const w = ii.thumbwidth || ii.width || 0;
      const h = ii.thumbheight || ii.height || 1;
      if (w < 600 || w / h < 1.05 || w / h > 3.2) continue;
      const coord = p.coordinates?.[0];
      const meta = ii.extmetadata || {};
      const cleanTitle = (p.title || '').replace(/^File:/i, '').replace(/\.[^.]+$/, '').replace(/_/g, ' ');
      out.push({
        source: 'Wikimedia Commons',
        url: ii.thumburl,
        lat: coord?.lat ?? lat,
        lng: coord?.lon ?? lng,
        isPano: w / h >= 2.2,
        heading: null,
        caption: cleanTitle.slice(0, 100),
        author: stripHtml(meta.Artist?.value || 'Wikimedia Commons Contributor').slice(0, 60),
        license: stripHtml(meta.LicenseShortName?.value || 'CC BY-SA').slice(0, 32),
        sourceUrl: ii.descriptionurl || `https://commons.wikimedia.org/wiki/${encodeURIComponent(p.title)}`,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Query Wikimedia Commons by text search (fallback for suburban towns like Lake Norman / Summerville / Weddington). */
async function fetchWikimediaSearchPhotos(queryStr, fallbackLat, fallbackLng, limit = 8) {
  const url =
    `https://commons.wikimedia.org/w/api.php?action=query&generator=search` +
    `&gsrsearch=${encodeURIComponent(queryStr)}&gsrnamespace=6&gsrlimit=${limit}` +
    `&prop=imageinfo|coordinates&iiprop=url|size|extmetadata&iiurlwidth=1024&format=json`;
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(9000) });
    if (!r.ok) return [];
    const j = await r.json();
    const pages = Object.values(j?.query?.pages || {});
    const out = [];
    for (const p of pages) {
      if (!isGoodPhotoTitle(p.title || '')) continue;
      const ii = p.imageinfo?.[0];
      if (!ii || !ii.thumburl) continue;
      const w = ii.thumbwidth || ii.width || 0;
      const h = ii.thumbheight || ii.height || 1;
      if (w < 600 || w / h < 1.08 || w / h > 3.2) continue;
      const coord = p.coordinates?.[0];
      const meta = ii.extmetadata || {};
      const cleanTitle = (p.title || '').replace(/^File:/i, '').replace(/\.[^.]+$/, '').replace(/_/g, ' ');
      out.push({
        source: 'Wikimedia Commons',
        url: ii.thumburl,
        lat: coord?.lat ?? fallbackLat,
        lng: coord?.lon ?? fallbackLng,
        isPano: w / h >= 2.2,
        heading: null,
        caption: cleanTitle.slice(0, 100),
        author: stripHtml(meta.Artist?.value || 'Wikimedia Commons Contributor').slice(0, 60),
        license: stripHtml(meta.LicenseShortName?.value || 'CC BY-SA').slice(0, 32),
        sourceUrl: ii.descriptionurl || `https://commons.wikimedia.org/wiki/${encodeURIComponent(p.title)}`,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Download an image to local disk with strict content-type & size verification. */
async function downloadImage(url, destPath) {
  try {
    const s = await stat(destPath).catch(() => null);
    if (s && s.size > 8000) return true;
    const r = await fetch(url, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return false;
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('image/')) return false;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 8000 || buf.length > 3_500_000) return false;
    // Basic JPEG magic check (FFD8FF) or WebP/PNG
    const isJpg = buf[0] === 0xff && buf[1] === 0xd8;
    const isPng = buf[0] === 0x89 && buf[1] === 0x50;
    const isWebp = buf.slice(0, 4).toString() === 'RIFF';
    if (!isJpg && !isPng && !isWebp) return false;
    await writeFile(destPath, buf);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  await mkdir(IMG_DIR, { recursive: true });
  const hubsSummary = await convexQuery('geo/queries:hubs', {});
  console.log(`Enriching ${hubsSummary.length} Carolinas hubs & all real venues...`);

  const manifest = {
    generatedAt: new Date().toISOString(),
    hubs: {},
    places: {},
    photos: {},
  };

  let totalPlaces = 0;
  let totalPhotos = 0;
  let totalOsmMatched = 0;

  for (const hSum of hubsSummary) {
    const hubRaw = await convexQuery('geo/queries:hub', { slug: hSum.slug });
    const hub = hubRaw?.hub ?? hubRaw;
    if (!hub || !Array.isArray(hub.places)) continue;
    const arch = REGIONAL_ARCH[hub.slug] || REGIONAL_ARCH.greenville;
    console.log(`\n=== [${hub.slug}] ${hub.name} (${hub.city}, ${hub.state}) — ${hub.places.length} places ===`);

    // 1. Fetch OSM buildings, streets, POIs covering the hub core + spread
    const osm = await fetchOsmBox(hub.lat, hub.lng, 0.0038);
    await sleep(350);

    // If any place is >380m from hub center, fetch a small second OSM box around the centroid of outliers
    const farPlaces = hub.places.filter((p) => haversineM(hub.lat, hub.lng, p.lat, p.lng) > 360);
    if (farPlaces.length) {
      const fLat = farPlaces.reduce((s, p) => s + p.lat, 0) / farPlaces.length;
      const fLng = farPlaces.reduce((s, p) => s + p.lng, 0) / farPlaces.length;
      const osm2 = await fetchOsmBox(fLat, fLng, 0.0032);
      const seenB = new Set(osm.buildings.map((b) => b.id));
      for (const b of osm2.buildings) if (!seenB.has(b.id)) osm.buildings.push(b);
      osm.streets.push(...osm2.streets);
      osm.pois.push(...osm2.pois);
      await sleep(300);
    }

    // 2. Harvest real open-licensed street-level & landmark photographs (Panoramax + KartaView + Wikimedia)
    const candidates = [];
    const [pxList, kvList, wmGeo] = await Promise.all([
      fetchPanoramaxPhotos(hub.lat, hub.lng, 0.010, 8),
      fetchKartaViewPhotos(hub.lat, hub.lng, 300, 6),
      fetchWikimediaGeoPhotos(hub.lat, hub.lng, 1600, 14),
    ]);
    candidates.push(...pxList, ...kvList, ...wmGeo);

    // Ensure every single hub gets rich local landscape photos (even suburban towns)
    if (candidates.length < 5) {
      const queries = [
        `${hub.name} ${hub.state} street downtown`,
        `${hub.city} ${hub.state} park building`,
      ];
      for (const q of queries) {
        const extra = await fetchWikimediaSearchPhotos(q, hub.lat, hub.lng, 8);
        candidates.push(...extra);
        await sleep(250);
      }
    }

    // Deduplicate & spatially diversify up to 7 downloaded real images per hub (prioritize Panoramax street-level, then KartaView, then closest Wikimedia)
    const seenUrl = new Set();
    const uniqueCands = candidates.filter((c) => {
      if (seenUrl.has(c.url)) return false;
      seenUrl.add(c.url);
      return true;
    });

    // Sort: Panoramax first (true street view), then Wikimedia landmarks near places, then KartaView
    const scored = uniqueCands.map((c) => {
      let minDist = haversineM(hub.lat, hub.lng, c.lat, c.lng);
      for (const p of hub.places) {
        const d = haversineM(p.lat, p.lng, c.lat, c.lng);
        if (d < minDist) minDist = d;
      }
      const srcBonus = c.source === 'Panoramax' ? -180 : c.source === 'KartaView' ? -60 : 0;
      return { ...c, minDist: Math.round(minDist), score: minDist + srcBonus };
    });
    scored.sort((a, b) => a.score - b.score);

    const savedHubPhotoIds = [];
    let photoIdx = 0;
    for (const cand of scored) {
      if (savedHubPhotoIds.length >= 6) break;
      // Avoid 4 nearly-identical photos from the exact same 15m spot unless we have few total
      const tooClose = savedHubPhotoIds.some((pid) => {
        const prev = manifest.photos[pid];
        return prev && prev.source === cand.source && haversineM(prev.lat, prev.lng, cand.lat, cand.lng) < 25;
      });
      if (tooClose && scored.length > 8) continue;

      const photoId = `${hub.slug}_${photoIdx}`;
      const filename = `${photoId}.jpg`;
      const ok = await downloadImage(cand.url, join(IMG_DIR, filename));
      if (ok) {
        manifest.photos[photoId] = {
          id: photoId,
          path: `/realview/img/${filename}`,
          source: cand.source,
          caption: cand.caption,
          author: cand.author,
          license: cand.license,
          sourceUrl: cand.sourceUrl,
          lat: Math.round(cand.lat * 1e5) / 1e5,
          lng: Math.round(cand.lng * 1e5) / 1e5,
          isPano: Boolean(cand.isPano),
          heading: cand.heading,
        };
        savedHubPhotoIds.push(photoId);
        photoIdx++;
        totalPhotos++;
      }
    }

    // Compute hub dominant OSM architectural DNA
    const matCounts = {};
    const colorSamples = [];
    for (const b of osm.buildings) {
      if (b.material) matCounts[b.material] = (matCounts[b.material] || 0) + 1;
      if (b.color) colorSamples.push(b.color);
    }
    const domMat =
      Object.entries(matCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || arch.defaultMat;
    const domColors = [...new Set([...colorSamples.slice(0, 4), ...arch.palette])].slice(0, 5);

    // Store hub entry
    manifest.hubs[hub.slug] = {
      slug: hub.slug,
      name: hub.name,
      city: hub.city,
      state: hub.state,
      lat: hub.lat,
      lng: hub.lng,
      archStyle: arch.style,
      dominantMaterial: domMat,
      palette: domColors,
      osmBuildingCount: osm.buildings.length,
      photoIds: savedHubPhotoIds,
      streetNames: [...new Set(osm.streets.map((s) => s.name))].slice(0, 12),
    };

    // Match EVERY SINGLE REAL PLACE in this hub!
    for (let pi = 0; pi < hub.places.length; pi++) {
      const p = hub.places[pi];
      totalPlaces++;

      // Nearest buildings sorted by distance
      const nearBldgs = osm.buildings
        .map((b) => ({ ...b, dist: haversineM(p.lat, p.lng, b.lat, b.lng) }))
        .sort((a, b) => a.dist - b.dist);

      const selfBldg = nearBldgs[0] && nearBldgs[0].dist < 55 ? nearBldgs[0] : null;
      if (selfBldg) totalOsmMatched++;

      // Nearest street name
      let streetName = '';
      if (osm.streets.length) {
        let bestS = null, bestD = 99999;
        for (const st of osm.streets) {
          const d = haversineM(p.lat, p.lng, st.lat, st.lng);
          if (d < bestD) { bestD = d; bestS = st.name; }
        }
        if (bestS && bestD < 180) streetName = bestS;
      }
      if (!streetName && p.address) {
        streetName = p.address.split(',')[0].replace(/^\d+\s+/, '').trim();
      }

      // Real adjacent businesses within 140m (excluding self)
      const pLow = p.name.toLowerCase();
      const adjPois = osm.pois
        .filter((o) => o.name.toLowerCase() !== pLow)
        .map((o) => ({ ...o, dist: haversineM(p.lat, p.lng, o.lat, o.lng) }))
        .filter((o) => o.dist < 160)
        .sort((a, b) => a.dist - b.dist);
      const adjacentShops = [...new Set(adjPois.map((o) => o.name))].slice(0, 5);

      // Up to 5 real neighboring buildings along the block for 3D streetscape extrusion!
      const neighborBuildings = nearBldgs
        .slice(selfBldg ? 1 : 0, 8)
        .filter((b) => b.dist < 160)
        .slice(0, 5)
        .map((b, bi) => ({
          levels: b.levels ?? (hub.slug === 'ballantyne' || hub.slug === 'columbia' ? 3 : 2),
          material: b.material || domMat,
          color: b.color || domColors[(pi + bi) % domColors.length],
          roofShape: b.roofShape || (arch.style.includes('cottage') || arch.style.includes('porch') ? 'gabled' : 'flat'),
          widthM: b.wM,
          label: b.name || adjacentShops[bi] || null,
        }));

      // Pick the best real photo for this place (closest within 220m, otherwise rotate cleanly across hub photos)
      let photoId = null;
      let altPhotoIds = [];
      if (savedHubPhotoIds.length) {
        const byDist = savedHubPhotoIds
          .map((pid) => ({
            pid,
            dist: haversineM(p.lat, p.lng, manifest.photos[pid].lat, manifest.photos[pid].lng),
          }))
          .sort((a, b) => a.dist - b.dist);
        if (byDist[0].dist < 220) {
          photoId = byDist[0].pid;
        } else {
          photoId = savedHubPhotoIds[pi % savedHubPhotoIds.length];
        }
        altPhotoIds = savedHubPhotoIds.filter((id) => id !== photoId).slice(0, 3);
      }

      const key = `${hub.slug}:${p.id}`;
      manifest.places[key] = {
        id: p.id,
        hubSlug: hub.slug,
        name: p.name,
        kind: p.kind,
        address: p.address,
        lat: Math.round(p.lat * 1e5) / 1e5,
        lng: Math.round(p.lng * 1e5) / 1e5,
        streetName: streetName || hub.street || hub.name,
        levels: selfBldg?.levels ?? (p.kind === 'office' ? 4 : p.kind === 'home' ? 2 : 2),
        material: selfBldg?.material || domMat,
        color: selfBldg?.color || domColors[pi % domColors.length],
        roofShape: selfBldg?.roofShape || (arch.style.includes('cottage') ? 'gabled' : 'flat'),
        historic: Boolean(selfBldg?.historic || hub.slug === 'charleston' || hub.slug === 'beaufort'),
        outdoorSeating: Boolean(selfBldg?.outdoorSeating),
        adjacentShops,
        neighborBuildings,
        photoId,
        altPhotoIds,
      };
    }

    console.log(
      `  -> OSM buildings=${osm.buildings.length}, domMat=${domMat}, downloaded real photos=${savedHubPhotoIds.length} [${savedHubPhotoIds.map((id) => manifest.photos[id].source).join(', ')}]`,
    );
  }

  const manifestPath = join(OUT_DIR, 'manifest.json');
  await writeFile(manifestPath, JSON.stringify(manifest));
  console.log(`\n=== DONE ===`);
  console.log(`Hubs: ${Object.keys(manifest.hubs).length} | Places: ${totalPlaces} | OSM exact building hits: ${totalOsmMatched} | Self-hosted real photos: ${totalPhotos}`);
  console.log(`Manifest written to ${manifestPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
