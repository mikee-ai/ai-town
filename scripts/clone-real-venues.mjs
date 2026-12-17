#!/usr/bin/env node
/**
 * Zero-API-Key Real-World Venue Discovery, Brand Logo, Photo, Menu & Review Harvester
 * for all 282 Carolinas Places across 15 Towns (`data/geo/hubs.json`).
 *
 * Strictly polite & compliant:
 *  - Uses existing 101+ OSM `website` tags + Wikidata P856/P154 + OSM live v0.6 lookup
 *    + polite DuckDuckGo Lite domain discovery.
 *  - Immediately skips any page returning anti-bot challenges, CAPTCHAs, or 403/429.
 *  - Extracts schema.org JSON-LD (`LocalBusiness`, `Restaurant`, `CafeOrCoffeeShop`, etc.),
 *    official SVG/PNG logos, CSS brand hex colors, real signature menu items, public review
 *    snippets, and candidate interior & exterior photographs.
 */

import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve('/Users/mikee/ai-town');
const OUT_DIR = join(ROOT, 'data', 'geo', 'venues');
const LOGO_RAW_DIR = join(OUT_DIR, 'raw_logos');
const PHOTO_RAW_DIR = join(OUT_DIR, 'raw_photos');
const UA = 'Mozilla/5.0 (compatible; AITownCarolinasGeo/1.0; +https://aitown.tv)';

const BLOCKED_DOMAINS = new Set([
  'facebook.com', 'www.facebook.com', 'instagram.com', 'www.instagram.com',
  'twitter.com', 'x.com', 'tiktok.com', 'linkedin.com', 'pinterest.com',
  'yelp.com', 'www.yelp.com', 'tripadvisor.com', 'www.tripadvisor.com',
  'doordash.com', 'ubereats.com', 'grubhub.com', 'mapquest.com', 'yellowpages.com',
  'foursquare.com', 'google.com', 'www.google.com', 'maps.google.com',
]);

const ANTI_BOT_RE = /cf-chl-bypass|turnstile|g-recaptcha|hcaptcha|verify you are human|just a moment\.\.\./i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function safeKey(hubSlug, placeId) {
  return `${hubSlug}__${placeId}`.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function resolveUrl(href, base) {
  if (!href || typeof href !== 'string') return null;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('javascript:') || trimmed.startsWith('mailto:')) {
    return null;
  }
  try {
    return new URL(trimmed, base).toString();
  } catch {
    return null;
  }
}

async function fetchTextSafe(url, timeoutMs = 6500) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('html') && !ct.includes('json') && !ct.includes('xml') && !ct.includes('svg')) {
      return null;
    }
    const text = await res.text();
    if (ANTI_BOT_RE.test(text.slice(0, 4000))) return null;
    return { text, finalUrl: res.url || url, contentType: ct };
  } catch {
    return null;
  }
}

async function downloadBinarySafe(url, destBase, maxBytes = 6_500_000) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'image/avif,image/webp,image/png,image/svg+xml,image/*,*/*;q=0.8' },
      redirect: 'follow',
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    let ext = '.jpg';
    if (ct.includes('svg') || url.toLowerCase().endsWith('.svg')) ext = '.svg';
    else if (ct.includes('png') || url.toLowerCase().endsWith('.png')) ext = '.png';
    else if (ct.includes('webp') || url.toLowerCase().endsWith('.webp')) ext = '.webp';
    else if (!ct.includes('image')) return null;

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 450 || buf.length > maxBytes) return null;
    const outPath = `${destBase}${ext}`;
    await writeFile(outPath, buf);
    return outPath;
  } catch {
    return null;
  }
}

let lastDdgMs = 0;
async function discoverOfficialWebsite(name, city, state) {
  const now = Date.now();
  const wait = Math.max(0, 950 - (now - lastDdgMs));
  if (wait > 0) await sleep(wait);
  lastDdgMs = Date.now();

  const q = encodeURIComponent(`"${name}" ${city} ${state}`);
  const page = await fetchTextSafe(`https://lite.duckduckgo.com/lite/?q=${q}`, 5500);
  if (!page) return null;

  const linkRe = /href=["'](https?:\/\/[^"'>\s]+)["']/gi;
  let m;
  while ((m = linkRe.exec(page.text)) !== null) {
    try {
      const u = new URL(m[1]);
      const host = u.hostname.toLowerCase();
      if (host.includes('duckduckgo.com')) continue;
      if ([...BLOCKED_DOMAINS].some((b) => host === b || host.endsWith('.' + b))) continue;
      return `${u.protocol}//${u.host}${u.pathname}`;
    } catch {
      /* skip */
    }
  }
  return null;
}

async function fetchWikidataAssets(qid) {
  if (!qid || !/^Q\d+$/.test(qid)) return {};
  const page = await fetchTextSafe(`https://www.wikidata.org/wiki/Special:EntityData/${qid}.json`, 5000);
  if (!page) return {};
  try {
    const j = JSON.parse(page.text);
    const ent = j?.entities?.[qid];
    const claims = ent?.claims || {};
    const website = claims?.P856?.[0]?.mainsnak?.datavalue?.value || null;
    const logoFile = claims?.P154?.[0]?.mainsnak?.datavalue?.value || null;
    const imgFile = claims?.P18?.[0]?.mainsnak?.datavalue?.value || null;
    const commonsUrl = (fn) =>
      fn ? `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(fn)}?width=800` : null;
    return {
      website,
      logoUrl: commonsUrl(logoFile),
      photoUrl: commonsUrl(imgFile),
    };
  } catch {
    return {};
  }
}

async function searchWikimediaVenuePhotos(name, city) {
  const q = encodeURIComponent(`${name} ${city}`);
  const url = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${q}&gsrnamespace=6&gsrlimit=3&prop=imageinfo&iiprop=url|size&iiurlwidth=900&format=json`;
  const page = await fetchTextSafe(url, 5000);
  if (!page) return [];
  try {
    const j = JSON.parse(page.text);
    const pages = Object.values(j?.query?.pages || {});
    const out = [];
    for (const p of pages) {
      const ii = p?.imageinfo?.[0];
      const u = ii?.thumburl || ii?.url;
      if (u && (ii?.width || 0) >= 450 && !/\.svg$|\.pdf$|\.tif$/i.test(u)) {
        out.push(u);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function parseSiteSignals(html, baseUrl) {
  const logos = [];
  const photos = [];
  const hexColors = [];
  const menuItems = [];
  const reviews = [];
  let rating = null;
  let tagline = null;
  const subpages = [];

  // 1. Theme & CSS custom property brand colors
  const themeMatch = html.match(/<meta[^>]+name=["']theme-color["'][^>]+content=["'](#[0-9a-fA-F]{3,6})["']/i);
  if (themeMatch) hexColors.push(themeMatch[1]);
  const cssVarRe = /--(?:primary|brand|accent|main|theme|header)[a-z0-9-_]*\s*:\s*(#[0-9a-fA-F]{6})\b/gi;
  let cm;
  while ((cm = cssVarRe.exec(html)) !== null && hexColors.length < 6) {
    hexColors.push(cm[1]);
  }

  // 2. Meta description / OG title tagline + OG image
  const ogDesc = html.match(/<meta[^>]+(?:property=["']og:description["']|name=["']description["'])[^>]+content=["']([^"']{12,220})["']/i);
  if (ogDesc) tagline = ogDesc[1].replace(/\s+/g, ' ').trim();

  const ogImg = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
  if (ogImg) {
    const u = resolveUrl(ogImg[1], baseUrl);
    if (u) {
      if (/logo|brand/i.test(u)) logos.push(u);
      else photos.push(u);
    }
  }

  // 3. JSON-LD structured business, menu, rating & review data
  const ldRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let lm;
  while ((lm = ldRe.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(lm[1].trim());
      const nodes = Array.isArray(parsed) ? parsed : parsed['@graph'] ? parsed['@graph'] : [parsed];
      for (const n of nodes) {
        if (!n || typeof n !== 'object') continue;
        const lg = typeof n.logo === 'string' ? n.logo : n.logo?.url;
        if (lg) {
          const u = resolveUrl(lg, baseUrl);
          if (u) logos.unshift(u);
        }
        const imgs = Array.isArray(n.image) ? n.image : n.image ? [n.image] : [];
        for (const im of imgs) {
          const u = resolveUrl(typeof im === 'string' ? im : im?.url, baseUrl);
          if (u) photos.push(u);
        }
        if (n.aggregateRating?.ratingValue && !rating) {
          const rv = Number(n.aggregateRating.ratingValue);
          if (rv >= 1 && rv <= 5) rating = Math.round(rv * 10) / 10;
        }
        const revs = Array.isArray(n.review) ? n.review : n.review ? [n.review] : [];
        for (const rv of revs) {
          const body = rv?.reviewBody || rv?.description;
          const author = typeof rv?.author === 'string' ? rv.author : rv?.author?.name || 'Local Patron';
          if (typeof body === 'string' && body.length >= 18 && reviews.length < 4) {
            reviews.push({ author: String(author).slice(0, 32), text: body.replace(/\s+/g, ' ').trim().slice(0, 180) });
          }
        }
      }
    } catch {
      /* ignore malformed JSON-LD */
    }
  }

  // 4. HTML <img> & <link> logos and interior/venue gallery photos
  const iconLink = html.match(/<link[^>]+rel=["'](?:apple-touch-icon|icon)["'][^>]+href=["']([^"']+)["']/i);
  if (iconLink) {
    const u = resolveUrl(iconLink[1], baseUrl);
    if (u && !u.endsWith('.ico')) logos.push(u);
  }

  const imgRe = /<img\b([^>]+)>/gi;
  let im;
  while ((im = imgRe.exec(html)) !== null) {
    const attrs = im[1];
    const srcM = attrs.match(/\b(?:src|data-src|data-lazy-src)=["']([^"']+)["']/i);
    if (!srcM) continue;
    const u = resolveUrl(srcM[1], baseUrl);
    if (!u || /pixel|analytics|avatar|gravatar|badge|payment|visa|mastercard|1x1|spinner/i.test(u)) continue;
    const metaBlob = `${attrs} ${u}`.toLowerCase();
    if (/logo|wordmark|brand-mark|navbar-brand|site-title/.test(metaBlob)) {
      if (logos.length < 5) logos.push(u);
    } else if (!/\.svg$/i.test(u) && photos.length < 14) {
      photos.push(u);
    }
  }

  // 5. Internal menu / gallery subpage links + visible menu item lines ($ prices)
  const aRe = /<a[^>]+href=["']([^"']+)["'][^>]*>/gi;
  let am;
  while ((am = aRe.exec(html)) !== null && subpages.length < 3) {
    const u = resolveUrl(am[1], baseUrl);
    if (!u) continue;
    try {
      const pu = new URL(u);
      const bu = new URL(baseUrl);
      if (pu.hostname === bu.hostname && /\/(menu|gallery|space|about|our-story|photos|drink|food)\b/i.test(pu.pathname)) {
        if (!subpages.includes(u)) subpages.push(u);
      }
    } catch {
      /* skip */
    }
  }

  // Strip tags briefly to catch real menu item titles near prices ($4.50, $14, etc.)
  const cleanText = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, '\n');
  const lines = cleanText.split('\n').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
  for (let i = 0; i < lines.length && menuItems.length < 8; i++) {
    const ln = lines[i];
    if (/^\$\d{1,2}(?:\.\d{2})?$/.test(ln) && i > 0) {
      const prev = lines[i - 1];
      if (prev.length >= 4 && prev.length <= 42 && !/total|cart|shipping|tax|gift/i.test(prev)) {
        menuItems.push(`${prev} · ${ln}`);
      }
    } else {
      const inlinePrice = ln.match(/^([A-Z][A-Za-z0-9 &'’-]{3,36})\s+[\-–·]?\s*(\$\d{1,2}(?:\.\d{2})?)$/);
      if (inlinePrice && !/total|cart|shipping|gift/i.test(inlinePrice[1])) {
        menuItems.push(`${inlinePrice[1].trim()} · ${inlinePrice[2]}`);
      }
    }
  }

  return { logos, photos, hexColors, menuItems, reviews, rating, tagline, subpages };
}

async function main() {
  await mkdir(LOGO_RAW_DIR, { recursive: true });
  await mkdir(PHOTO_RAW_DIR, { recursive: true });

  const hubsRaw = JSON.parse(await readFile(join(ROOT, 'data', 'geo', 'hubs.json'), 'utf8'));
  const hubs = Array.isArray(hubsRaw) ? hubsRaw : hubsRaw.hubs || Object.values(hubsRaw);
  const realManifestPath = join(ROOT, 'public', 'realview', 'manifest.json');
  const realManifest = existsSync(realManifestPath)
    ? JSON.parse(await readFile(realManifestPath, 'utf8'))
    : { places: {}, photos: {}, hubs: {} };

  // Build OSM tag map per hub
  const osmTagsByHub = new Map();
  for (const h of hubs) {
    const map = new Map();
    for (const suffix of ['', '-2400', '-6000']) {
      const p = join(ROOT, 'data', 'geo', 'raw', `pois-${h.slug}${suffix}.json`);
      if (!existsSync(p)) continue;
      const rj = JSON.parse(await readFile(p, 'utf8'));
      for (const el of rj.elements || []) {
        map.set(`${el.type}/${el.id}`, el.tags || {});
      }
    }
    osmTagsByHub.set(h.slug, map);
  }

  const allTasks = [];
  for (const h of hubs) {
    const tagMap = osmTagsByHub.get(h.slug) || new Map();
    for (const pl of h.places) {
      allTasks.push({
        hubSlug: h.slug,
        city: h.city,
        state: h.state,
        region: h.region,
        place: pl,
        osmTags: tagMap.get(pl.osm || '') || {},
        realPlace: realManifest.places?.[`${h.slug}:${pl.id}`] || null,
      });
    }
  }

  console.log(`Harvesting real-world branding, websites, photos & menus for ${allTasks.length} places...`);
  const results = {};
  let idx = 0;
  let websitesFound = 0;
  let logosSaved = 0;
  let venuePhotosSaved = 0;

  async function worker() {
    while (true) {
      const myIdx = idx++;
      if (myIdx >= allTasks.length) break;
      const item = allTasks[myIdx];
      const { hubSlug, city, state, place, osmTags, realPlace } = item;
      const key = `${hubSlug}:${place.id}`;
      const fKey = safeKey(hubSlug, place.id);

      let website = osmTags.website || osmTags['contact:website'] || osmTags.url || null;
      const qid = osmTags.wikidata || osmTags['brand:wikidata'] || null;
      const wd = await fetchWikidataAssets(qid);
      if (!website && wd.website) website = wd.website;
      if (!website && place.kind !== 'park') {
        website = await discoverOfficialWebsite(place.name, city, state);
      }

      const logoCandidates = [];
      const photoCandidates = [];
      const hexColors = [];
      const menuItems = [];
      const reviews = [];
      let rating = null;
      let tagline = null;

      if (wd.logoUrl) logoCandidates.push(wd.logoUrl);
      if (wd.photoUrl) photoCandidates.push(wd.photoUrl);
      if (osmTags.image && /^https?:\/\//i.test(osmTags.image)) photoCandidates.push(osmTags.image);

      if (website) {
        const home = await fetchTextSafe(website, 6500);
        if (home) {
          websitesFound++;
          const sig = parseSiteSignals(home.text, home.finalUrl);
          logoCandidates.push(...sig.logos);
          photoCandidates.push(...sig.photos);
          hexColors.push(...sig.hexColors);
          menuItems.push(...sig.menuItems);
          reviews.push(...sig.reviews);
          if (sig.rating) rating = sig.rating;
          if (sig.tagline) tagline = sig.tagline;

          // Visit up to 2 discovered menu/gallery subpages for richer interior photos & real menu items
          for (const sp of sig.subpages.slice(0, 2)) {
            const sub = await fetchTextSafe(sp, 5000);
            if (!sub) continue;
            const subSig = parseSiteSignals(sub.text, sub.finalUrl);
            photoCandidates.push(...subSig.photos);
            menuItems.push(...subSig.menuItems);
            reviews.push(...subSig.reviews);
          }
        }
      }

      // Supplement with Wikimedia Commons venue search when photo candidates < 2
      if (photoCandidates.length < 2) {
        const wmPhotos = await searchWikimediaVenuePhotos(place.name, city);
        photoCandidates.push(...wmPhotos);
      }

      // Download best valid logo
      let savedLogoPath = null;
      const uniqLogos = [...new Set(logoCandidates)];
      for (const lu of uniqLogos.slice(0, 4)) {
        const dl = await downloadBinarySafe(lu, join(LOGO_RAW_DIR, fKey), 2_500_000);
        if (dl) {
          savedLogoPath = dl;
          logosSaved++;
          break;
        }
      }

      // Download up to 4 candidate venue photos
      const savedPhotos = [];
      const uniqPhotos = [...new Set(photoCandidates)];
      for (let pi = 0; pi < uniqPhotos.length && savedPhotos.length < 4; pi++) {
        const dl = await downloadBinarySafe(uniqPhotos[pi], join(PHOTO_RAW_DIR, `${fKey}__${savedPhotos.length}`));
        if (dl && !dl.endsWith('.svg')) {
          savedPhotos.push(dl);
          venuePhotosSaved++;
        }
      }

      // Include existing self-hosted realview photo as backup candidate
      if (realPlace?.photoId && realManifest.photos?.[realPlace.photoId]?.path) {
        const fallbackExisting = join(ROOT, 'public', realManifest.photos[realPlace.photoId].path.replace(/^\//, ''));
        if (existsSync(fallbackExisting)) savedPhotos.push(fallbackExisting);
      }

      results[key] = {
        key,
        hubSlug,
        placeId: place.id,
        name: place.name,
        kind: place.kind,
        city,
        state,
        address: place.address,
        lat: place.lat,
        lng: place.lng,
        website,
        cuisine: osmTags.cuisine || null,
        brand: osmTags.brand || null,
        openingHours: osmTags.opening_hours || null,
        outdoorSeating: osmTags.outdoor_seating === 'yes' || Boolean(realPlace?.outdoorSeating),
        levels: realPlace?.levels || Number(osmTags['building:levels']) || 2,
        osmMaterial: realPlace?.material || osmTags['building:material'] || null,
        osmColor: realPlace?.color || osmTags['building:colour'] || osmTags.colour || null,
        roofShape: realPlace?.roofShape || osmTags['roof:shape'] || 'flat',
        adjacentShops: realPlace?.adjacentShops || [],
        hexColors: [...new Set(hexColors)].slice(0, 5),
        tagline,
        rating,
        menuItems: [...new Set(menuItems)].slice(0, 6),
        reviews: reviews.slice(0, 3),
        rawLogoPath: savedLogoPath,
        rawPhotoPaths: savedPhotos,
      };

      const doneCount = Object.keys(results).length;
      if (doneCount % 40 === 0 || doneCount === allTasks.length) {
        console.log(
          `  [${doneCount}/${allTasks.length}] liveSites=${websitesFound} logos=${logosSaved} photos=${venuePhotosSaved}`,
        );
      }
    }
  }

  await Promise.all(Array.from({ length: 8 }, () => worker()));
  const outPath = join(OUT_DIR, 'harvested.json');
  await writeFile(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), count: Object.keys(results).length, venues: results }, null, 2));
  const st = await stat(outPath);
  console.log(
    `COMPLETE: ${outPath} (${Math.round(st.size / 1024)} KB) | places=${Object.keys(results).length} | liveSites=${websitesFound} | logos=${logosSaved} | photos=${venuePhotosSaved}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
