/**
 * Pure Carolinas Local Feeds Engine (zero Convex runtime imports).
 *
 * Normalizes NWS weather alerts, NCDOT / SCDOT traffic incidents, and Carolinas
 * local RSS / Atom feeds with strict XSS/HTML sanitization, http/https-only URL
 * validation, Carolinas hub matching, and severity classification.
 */

export const FEED_SOURCES = ['nws', 'ncdot', 'scdot', 'rss'] as const;
export type FeedSource = (typeof FEED_SOURCES)[number];

export type FeedSeverity = 'extreme' | 'severe' | 'high' | 'moderate' | 'minor' | 'info';

export interface CarolinasHubLocation {
  slug: string;
  state: 'NC' | 'SC';
  city: string;
  counties: string[];
  lat: number;
  lng: number;
}

export interface NormalizedLocalFeedItem {
  externalId: string;
  source: FeedSource;
  hubSlug: string;
  title: string;
  summary: string;
  severity: FeedSeverity;
  url: string;
  publishedAt: number;
  expiresAt: number;
}

/**
 * The 15 seeded Carolinas hubs from `data/geo/hubs.json`, plus regional reference points
 * used to *exclude* alerts from elsewhere (e.g. the NWS Newport/Morehead City office covers
 * the Outer Banks, which is 400 km from the nearest hub).
 */
export const CAROLINAS_HUB_LOCATIONS: readonly CarolinasHubLocation[] = [
  {
    slug: 'asheville',
    state: 'NC',
    city: 'Asheville',
    counties: ['buncombe', 'henderson', 'haywood', 'madison'],
    lat: 35.593895,
    lng: -82.551281,
  },
  {
    slug: 'ballantyne',
    state: 'NC',
    city: 'Ballantyne',
    counties: ['mecklenburg'],
    lat: 35.0592683,
    lng: -80.8521176,
  },
  {
    slug: 'beaufort',
    state: 'SC',
    city: 'Beaufort',
    counties: ['beaufort'],
    lat: 32.430789,
    lng: -80.6691985,
  },
  {
    slug: 'bluffton',
    state: 'SC',
    city: 'Bluffton',
    counties: ['beaufort', 'jasper'],
    lat: 32.2371465,
    lng: -80.8603868,
  },
  {
    slug: 'charleston',
    state: 'SC',
    city: 'Charleston',
    counties: ['charleston', 'berkeley'],
    lat: 32.7797317,
    lng: -79.9312545,
  },
  {
    slug: 'dilworth',
    state: 'NC',
    city: 'Dilworth',
    counties: ['mecklenburg'],
    lat: 35.2108302,
    lng: -80.8568018,
  },
  {
    slug: 'columbia',
    state: 'SC',
    city: 'Columbia',
    counties: ['richland', 'lexington'],
    lat: 34.0037534,
    lng: -81.0338482,
  },
  {
    slug: 'fort-mill',
    state: 'SC',
    city: 'Fort Mill',
    counties: ['york', 'lancaster'],
    lat: 35.0073697,
    lng: -80.9450759,
  },
  {
    slug: 'greenville',
    state: 'SC',
    city: 'Greenville',
    counties: ['greenville', 'pickens', 'anderson'],
    lat: 34.8522167,
    lng: -82.3969499,
  },
  {
    slug: 'lake-norman',
    state: 'NC',
    city: 'Cornelius',
    counties: ['iredell', 'catawba', 'lincoln', 'mecklenburg'],
    lat: 35.4738931,
    lng: -80.8919154,
  },
  {
    slug: 'monroe',
    state: 'NC',
    city: 'Monroe',
    counties: ['union', 'anson'],
    lat: 34.9814794,
    lng: -80.550187,
  },
  {
    slug: 'mount-pleasant',
    state: 'SC',
    city: 'Mount Pleasant',
    counties: ['charleston'],
    lat: 32.7925908,
    lng: -79.879182,
  },
  {
    slug: 'spartanburg',
    state: 'SC',
    city: 'Spartanburg',
    counties: ['spartanburg', 'cherokee'],
    lat: 34.9504967,
    lng: -81.9316593,
  },
  {
    slug: 'summerville',
    state: 'SC',
    city: 'Summerville',
    counties: ['dorchester', 'berkeley', 'charleston'],
    lat: 33.02136,
    lng: -80.1727666,
  },
  {
    slug: 'weddington',
    state: 'NC',
    city: 'Weddington',
    counties: ['union', 'mecklenburg'],
    lat: 35.0265108,
    lng: -80.7631713,
  },
  // Regional reference points. Never a home for an item: text can name one of these
  // (e.g. "Raleigh" in a wire story) to prove the story is not about a hub town.
  {
    slug: 'charlotte',
    state: 'NC',
    city: 'Charlotte',
    counties: ['mecklenburg'],
    lat: 35.2271,
    lng: -80.8431,
  },
  {
    slug: 'raleigh',
    state: 'NC',
    city: 'Raleigh',
    counties: ['wake', 'durham'],
    lat: 35.7796,
    lng: -78.6382,
  },
];

/** Hub slugs that may own an item; the reference points above are excluded. */
export const PRIMARY_HUB_SLUGS = new Set(CAROLINAS_HUB_LOCATIONS.slice(0, 15).map((h) => h.slug));

const HUB_BY_SLUG = new Map(CAROLINAS_HUB_LOCATIONS.map((h) => [h.slug, h]));

const CITY_ALIASES: ReadonlyArray<{ pattern: RegExp; slug: string }> = [
  { pattern: /\bballantyne\b/i, slug: 'ballantyne' },
  { pattern: /\bdilworth\b|\bsouth end\b/i, slug: 'dilworth' },
  { pattern: /\blake[\s-]?norman\b|\bcornelius\b|\bdavidson\b|\bhuntersville\b|\bmooresville\b/i, slug: 'lake-norman' },
  { pattern: /\bmount[\s-]?pleasant\b|\bmt\.?\s*pleasant\b/i, slug: 'mount-pleasant' },
  { pattern: /\bfort[\s-]?mill\b|\brock hill\b/i, slug: 'fort-mill' },
  { pattern: /\basheville\b/i, slug: 'asheville' },
  { pattern: /\bbeaufort\b/i, slug: 'beaufort' },
  { pattern: /\bbluffton\b|\bhilton head\b/i, slug: 'bluffton' },
  { pattern: /\bcharleston\b/i, slug: 'charleston' },
  { pattern: /\bcolumbia\b|\bwest columbia\b/i, slug: 'columbia' },
  { pattern: /\bgreenville\b/i, slug: 'greenville' },
  { pattern: /\bmonroe\b/i, slug: 'monroe' },
  { pattern: /\bspartanburg\b/i, slug: 'spartanburg' },
  { pattern: /\bsummerville\b/i, slug: 'summerville' },
  { pattern: /\bweddington\b|\bmatthews\b|\bwaxhaw\b/i, slug: 'weddington' },
  { pattern: /\bcharlotte\b/i, slug: 'charlotte' },
  { pattern: /\braleigh\b|\bdurham\b/i, slug: 'raleigh' },
];

const COUNTY_ALIASES: ReadonlyArray<{ pattern: RegExp; slug: string }> = [
  { pattern: /\bbuncombe\b|\bhenderson\b|\bhaywood\b|\bmadison\b/i, slug: 'asheville' },
  { pattern: /\bmecklenburg\b/i, slug: 'ballantyne' },
  { pattern: /\bunion\b|\banson\b/i, slug: 'monroe' },
  { pattern: /\biredell\b|\bcatawba\b|\blincoln\b/i, slug: 'lake-norman' },
  { pattern: /\byork\b|\blancaster\b/i, slug: 'fort-mill' },
  { pattern: /\brichland\b|\blexington\b/i, slug: 'columbia' },
  { pattern: /\bgreenville county\b|\bpickens\b|\banderson\b/i, slug: 'greenville' },
  { pattern: /\bspartanburg\b|\bcherokee\b/i, slug: 'spartanburg' },
  { pattern: /\bdorchester\b|\bberkeley\b/i, slug: 'summerville' },
  { pattern: /\bcharleston county\b/i, slug: 'charleston' },
  { pattern: /\bbeaufort county\b|\bjasper\b/i, slug: 'beaufort' },
  { pattern: /\bwake\b|\bdurham\b/i, slug: 'raleigh' },
];

const MAX_HUB_MATCH_KM = 65;

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function matchCarolinasHub(input: {
  explicitHub?: string;
  lat?: number;
  lng?: number;
  text?: string;
  defaultHub?: string;
  /** Allow "NC"/"SC" alone to pick a default town (off for zone-based NWS alerts). */
  allowStateFallback?: boolean;
}): string {
  const explicitRaw = typeof input.explicitHub === 'string' ? input.explicitHub.trim().toLowerCase() : '';
  if (explicitRaw) {
    const slugNorm = explicitRaw.replace(/\s+/g, '-');
    if (HUB_BY_SLUG.has(slugNorm)) return slugNorm;
    if (HUB_BY_SLUG.has(explicitRaw)) return explicitRaw;
    for (const rule of CITY_ALIASES) {
      if (rule.pattern.test(explicitRaw)) return rule.slug;
    }
  }

  const text = typeof input.text === 'string' ? input.text.trim() : '';
  // A story that names a reference city is about that city, not one of our 15 towns,
  // even if its coordinates sit near a hub (e.g. "Charlotte-based" wire copy).
  const namesReferenceCity = CAROLINAS_HUB_LOCATIONS.slice(15).some((hub) =>
    new RegExp(`\\b${hub.city}\\b`, 'i').test(text),
  );

  if (
    !namesReferenceCity &&
    typeof input.lat === 'number' &&
    typeof input.lng === 'number' &&
    Number.isFinite(input.lat) &&
    Number.isFinite(input.lng)
  ) {
    // Coordinates may route an item only to one of the 15 real towns.
    const primaryHubs = CAROLINAS_HUB_LOCATIONS.slice(0, 15);
    let bestSlug: string | null = null;
    let bestDist = Infinity;
    for (const hub of primaryHubs) {
      const d = haversineKm(input.lat, input.lng, hub.lat, hub.lng);
      if (d <= MAX_HUB_MATCH_KM && d < bestDist) {
        bestDist = d;
        bestSlug = hub.slug;
      }
    }
    if (bestSlug) return bestSlug;
  }

  const hasCoords =
    typeof input.lat === 'number' &&
    typeof input.lng === 'number' &&
    Number.isFinite(input.lat) &&
    Number.isFinite(input.lng);
  // A Carolinas bounding box would still swallow the Outer Banks; use distance to
  // the nearest real town instead.
  const coordsNearAHub =
    hasCoords &&
    CAROLINAS_HUB_LOCATIONS.slice(0, 15).some(
      (hub) => haversineKm(input.lat as number, input.lng as number, hub.lat, hub.lng) <= 120,
    );

  if (text) {
    for (const rule of CITY_ALIASES) {
      if (rule.pattern.test(text)) return rule.slug;
    }
    for (const rule of COUNTY_ALIASES) {
      if (rule.pattern.test(text)) return rule.slug;
    }
    const namesState = /\bNC\b|\bNorth Carolina\b|\bSC\b|\bSouth Carolina\b/i.test(text);
    // "NC" alone is not local enough: an Outer Banks advisory belongs to no town here.
    // Only fall back to a state's default town when the coordinates sit in the Carolinas.
    if (input.allowStateFallback !== false && namesState && (!hasCoords || coordsNearAHub)) {
      if (/\bNC\b|\bNorth Carolina\b/i.test(text)) {
        return input.defaultHub && HUB_BY_SLUG.has(input.defaultHub) ? input.defaultHub : 'ballantyne';
      }
      return 'columbia';
    }
  }

  // A picker default must not drag an out-of-region item into a town.
  if (hasCoords && !coordsNearAHub) return 'network';
  if (typeof input.defaultHub === 'string') {
    const def = input.defaultHub.trim().toLowerCase();
    if (HUB_BY_SLUG.has(def)) return def;
  }
  return 'network';
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_m, dec) => {
      const cp = Number(dec);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    });
}

function stripDangerousTags(text: string): string {
  return text
    .replace(/<!\[CDATA\[/gi, '')
    .replace(/\]\]>/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*$/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*$/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
}

export function stripHtmlXss(raw: unknown, maxLen = 400): string {
  if (raw === null || raw === undefined) return '';
  const step1 = stripDangerousTags(String(raw));
  const decoded = decodeHtmlEntities(step1);
  // Second pass catches entity-encoded <script> or HTML tags.
  const step2 = stripDangerousTags(decoded);
  const cleaned = step2.replace(/\s+/g, ' ').trim();
  const limit = Number.isFinite(maxLen) && maxLen > 0 ? Math.floor(maxLen) : 400;
  if (cleaned.length <= limit) return cleaned;
  if (limit <= 3) return cleaned.slice(0, limit);
  return `${cleaned.slice(0, limit - 3).trimEnd()}...`;
}

export function sanitizeFeedUrl(rawUrl: unknown, fallbackUrl?: string): string {
  const tryParse = (candidate: unknown): string | null => {
    if (typeof candidate !== 'string') return null;
    const trimmed = candidate.trim();
    if (!trimmed) return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.toString();
      }
      return null;
    } catch {
      return null;
    }
  };
  return tryParse(rawUrl) ?? (fallbackUrl !== undefined ? tryParse(fallbackUrl) ?? '' : '');
}

export function normalizeSeverity(raw: unknown): FeedSeverity {
  const norm = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (norm === 'extreme') return 'extreme';
  if (norm === 'severe') return 'severe';
  if (norm === 'high' || norm === 'major' || norm === 'critical' || norm === 'warning') {
    return 'high';
  }
  if (norm === 'moderate' || norm === 'medium' || norm === 'advisory') {
    return 'moderate';
  }
  if (norm === 'minor' || norm === 'low') return 'minor';
  return 'info';
}

export function isSevereFeedItem(item: { severity?: string }): boolean {
  return item.severity === 'severe' || item.severity === 'extreme' || item.severity === 'high';
}

export function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return fallbackMs;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
      }
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallbackMs;
}

function extractGeoJsonLatLng(geometry: any): { lat?: number; lng?: number } {
  if (!geometry || typeof geometry !== 'object') return {};
  const coords = geometry.coordinates;
  if (!Array.isArray(coords) || coords.length === 0) return {};
  if (geometry.type === 'Point' && typeof coords[0] === 'number' && typeof coords[1] === 'number') {
    return { lng: coords[0], lat: coords[1] };
  }
  const ring =
    geometry.type === 'Polygon'
      ? coords[0]
      : geometry.type === 'MultiPolygon'
        ? coords[0]?.[0]
        : null;
  if (Array.isArray(ring) && ring.length > 0) {
    let sumLat = 0;
    let sumLng = 0;
    let count = 0;
    for (const pt of ring) {
      if (Array.isArray(pt) && typeof pt[0] === 'number' && typeof pt[1] === 'number') {
        sumLng += pt[0];
        sumLat += pt[1];
        count++;
      }
    }
    if (count > 0) return { lat: sumLat / count, lng: sumLng / count };
  }
  return {};
}

export function parseNwsAlerts(
  rawText: string,
  upstreamUrl: string,
  nowMs: number,
): NormalizedLocalFeedItem[] {
  let data: any;
  try {
    data = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Invalid NWS JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.features)) {
    throw new Error('Invalid NWS GeoJSON FeatureCollection');
  }

  const out: NormalizedLocalFeedItem[] = [];
  for (const feat of data.features) {
    if (!feat || typeof feat !== 'object') continue;
    const props = (feat.properties && typeof feat.properties === 'object' ? feat.properties : {}) as Record<string, any>;
    const title =
      stripHtmlXss(props.headline || props.event || 'NWS Weather Alert', 180) || 'NWS Weather Alert';
    const summary = stripHtmlXss(
      props.description || props.instruction || props.areaDesc || title,
      400,
    );
    const publishedAt = parseTimestampMs(
      props.publishedAt ?? props.sent ?? props.effective ?? props.onset,
      nowMs,
    );
    const expiresAt = parseTimestampMs(
      props.expiresAt ?? props.expires ?? props.ends,
      publishedAt + 3_600_000,
    );
    const externalId = stripHtmlXss(props.id || feat.id || '', 200) || `nws:${title}:${publishedAt}`;
    const { lat, lng } = extractGeoJsonLatLng(feat.geometry);
    const hubSlug = matchCarolinasHub({
      explicitHub: typeof props.hubSlug === 'string' ? props.hubSlug : undefined,
      lat,
      lng,
      text: [props.areaDesc, props.headline, props.event, props.description]
        .filter((v) => typeof v === 'string')
        .join(' '),
      // A zone-only alert (e.g. "Hatteras Island") names no hub county; "NC" alone
      // must not pull it into the Charlotte default.
      allowStateFallback: false,
    });
    const url = sanitizeFeedUrl(props.uri ?? props['@id'] ?? props.url, upstreamUrl);

    out.push({
      externalId,
      source: 'nws',
      hubSlug,
      title,
      summary,
      severity: normalizeSeverity(props.severity ?? props.urgency),
      url,
      publishedAt,
      expiresAt,
    });
  }
  return out;
}

export function parseDotIncidents(
  rawText: string,
  source: 'ncdot' | 'scdot',
  upstreamUrl: string,
  nowMs: number,
): NormalizedLocalFeedItem[] {
  let data: any;
  try {
    data = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Invalid ${source.toUpperCase()} JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  let rawRecords: any[] | null = null;
  let isGeoJson = false;
  if (Array.isArray(data)) {
    rawRecords = data;
  } else if (data && typeof data === 'object') {
    if (Array.isArray(data.features)) {
      rawRecords = data.features;
      isGeoJson = true;
    } else if (Array.isArray(data.incidents)) {
      rawRecords = data.incidents;
    } else if (Array.isArray(data.items)) {
      rawRecords = data.items;
    } else if (Array.isArray(data.events)) {
      rawRecords = data.events;
    } else if (Array.isArray(data.data)) {
      rawRecords = data.data;
    }
  }
  if (!rawRecords) {
    throw new Error(`Invalid ${source.toUpperCase()} incident payload`);
  }

  const defaultHub = source === 'ncdot' ? 'ballantyne' : 'greenville';
  const out: NormalizedLocalFeedItem[] = [];
  const declaredHub =
    typeof (data as any)?.hubSlug === 'string' ? String((data as any).hubSlug) : undefined;

  for (const rawRec of rawRecords) {
    if (!rawRec || typeof rawRec !== 'object') continue;
    const props =
      isGeoJson && rawRec.properties && typeof rawRec.properties === 'object'
        ? { ...rawRec.properties, id: rawRec.properties.id ?? rawRec.id }
        : rawRec;
    const geoCoords = isGeoJson ? extractGeoJsonLatLng(rawRec.geometry) : {};
    const latNum = Number(props.lat ?? props.latitude ?? props.latDeg ?? geoCoords.lat);
    const lngNum = Number(props.lng ?? props.lon ?? props.longitude ?? props.lngDeg ?? geoCoords.lng);
    const lat = Number.isFinite(latNum) ? latNum : undefined;
    const lng = Number.isFinite(lngNum) ? lngNum : undefined;

    const title =
      stripHtmlXss(
        props.title ||
          props.headline ||
          props.reason ||
          props.incidentType ||
          props.event ||
          props.road ||
          `${source.toUpperCase()} Traffic Incident`,
        180,
      ) || `${source.toUpperCase()} Traffic Incident`;
    const summary = stripHtmlXss(
      props.description || props.summary || props.details || props.location || title,
      400,
    );
    const publishedAt = parseTimestampMs(
      props.publishedAt ?? props.startDate ?? props.startTime ?? props.created ?? props.updated,
      nowMs,
    );
    const expiresAt = parseTimestampMs(
      props.expiresAt ?? props.endDate ?? props.endTime,
      publishedAt + 7_200_000,
    );
    const externalId =
      stripHtmlXss(props.id ?? props.incidentId ?? props.eventId ?? props.externalId ?? '', 200) ||
      `${source}:${title}:${publishedAt}`;

    const textBlob = [
      props.county,
      props.countyName,
      props.city,
      props.road,
      props.route,
      props.location,
      title,
      summary,
    ]
      .filter((v) => typeof v === 'string')
      .join(' ');

    const hubSlug = matchCarolinasHub({
      explicitHub: typeof props.hubSlug === 'string' ? props.hubSlug : undefined,
      lat,
      lng,
      text: textBlob,
      defaultHub: declaredHub ?? defaultHub,
    });

    const url = sanitizeFeedUrl(props.url ?? props.link ?? props.uri, upstreamUrl);

    out.push({
      externalId,
      source,
      hubSlug,
      title,
      summary,
      severity: normalizeSeverity(props.severity ?? props.impact ?? props.priority),
      url,
      publishedAt,
      expiresAt,
    });
  }
  return out;
}

function extractXmlTag(block: string, tagName: string): string {
  const openRe = new RegExp(`<${tagName}(?:\\s+[^>]*)?\\/?>`, 'gi');
  const closeRe = new RegExp(`<\\/${tagName}>`, 'i');
  let openMatch: RegExpExecArray | null;
  while ((openMatch = openRe.exec(block)) !== null) {
    if (openMatch[0].endsWith('/>')) {
      continue;
    }
    const rest = block.slice(openMatch.index + openMatch[0].length);
    const closeMatch = closeRe.exec(rest);
    if (!closeMatch) {
      throw new Error(`Malformed XML: unclosed <${tagName}> tag`);
    }
    let inner = rest.slice(0, closeMatch.index).trim();
    const cdataMatch = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/i.exec(inner);
    if (cdataMatch) inner = cdataMatch[1];
    return inner;
  }
  return '';
}

function extractAtomOrRssLink(block: string): string {
  const attrMatches = [...block.matchAll(/<link\b([^>]*?)(?:\/>|>([\s\S]*?)<\/link>)/gi)];
  for (const m of attrMatches) {
    const attrs = m[1] ?? '';
    const hrefMatch = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (hrefMatch) {
      const relMatch = /\brel\s*=\s*["']([^"']+)["']/i.exec(attrs);
      if (!relMatch || relMatch[1].toLowerCase() === 'alternate') {
        return hrefMatch[1].trim();
      }
    }
    if (m[2] && m[2].trim()) {
      return m[2].trim();
    }
  }
  return '';
}

function extractXmlBlocks(xml: string, tagName: 'item' | 'entry'): string[] {
  const openRe = new RegExp(`<${tagName}(?:\\s+[^>]*)?\\/?>`, 'gi');
  const closeRe = new RegExp(`<\\/${tagName}>`, 'gi');
  const opens = [...xml.matchAll(openRe)].filter((m) => !m[0].endsWith('/>'));
  const closes = [...xml.matchAll(closeRe)];
  if (opens.length !== closes.length) {
    throw new Error(`Malformed XML: mismatched <${tagName}> tags`);
  }
  const blocks: string[] = [];
  for (let i = 0; i < opens.length; i++) {
    const start = (opens[i].index ?? 0) + opens[i][0].length;
    const end = closes[i].index ?? start;
    if (end < start) {
      throw new Error(`Malformed XML: invalid <${tagName}> order`);
    }
    blocks.push(xml.slice(start, end));
  }
  return blocks;
}

export interface RssParseOptions {
  /** Town to use when the item text names no Carolinas place (e.g. a city press feed). */
  defaultHub?: string;
}

export function parseRssOrAtom(
  rawText: string,
  upstreamUrl: string,
  nowMs: number,
  opts: RssParseOptions = {},
): NormalizedLocalFeedItem[] {
  const trimmed = rawText.trim();
  if (!trimmed) throw new Error('Empty RSS/Atom XML payload');

  const rssMatch = /<rss(?:\s+[^>]*)?\/?>/i.exec(trimmed);
  const feedMatch = /<feed(?:\s+[^>]*)?\/?>/i.exec(trimmed);
  const isRss = Boolean(rssMatch);
  const isAtom = Boolean(feedMatch);
  if (!isRss && !isAtom) {
    throw new Error('Malformed XML: expected <rss> or <feed> root element');
  }
  if (rssMatch && !rssMatch[0].endsWith('/>') && !/<\/rss>/i.test(trimmed)) {
    throw new Error('Malformed XML: unclosed <rss> element');
  }
  const channelMatch = /<channel(?:\s+[^>]*)?\/?>/i.exec(trimmed);
  if (isRss && channelMatch && !channelMatch[0].endsWith('/>') && !/<\/channel>/i.test(trimmed)) {
    throw new Error('Malformed XML: unclosed <channel> element');
  }
  if (feedMatch && !feedMatch[0].endsWith('/>') && !/<\/feed>/i.test(trimmed)) {
    throw new Error('Malformed XML: unclosed <feed> element');
  }

  const entryTag = isRss ? 'item' : 'entry';
  const blocks = extractXmlBlocks(trimmed, entryTag);
  const out: NormalizedLocalFeedItem[] = [];

  for (const block of blocks) {
    const rawTitle = extractXmlTag(block, 'title');
    const rawDesc =
      extractXmlTag(block, 'description') ||
      extractXmlTag(block, 'summary') ||
      extractXmlTag(block, 'content');
    const rawGuid = extractXmlTag(block, 'guid') || extractXmlTag(block, 'id');
    const rawLink = extractAtomOrRssLink(block);
    let rawCategory = extractXmlTag(block, 'category');
    if (!rawCategory) {
      const catTerms = [...block.matchAll(/<category\b[^>]*\bterm\s*=\s*["']([^"']+)["'][^>]*\/?>/gi)]
        .map((m) => m[1].trim())
        .filter(Boolean);
      if (catTerms.length > 0) rawCategory = catTerms.join(' ');
    }
    const rawPub =
      extractXmlTag(block, 'pubDate') ||
      extractXmlTag(block, 'published') ||
      extractXmlTag(block, 'updated') ||
      extractXmlTag(block, 'dc:date');
    const rawSev = extractXmlTag(block, 'severity');

    const title = stripHtmlXss(rawTitle, 180) || 'Local Story';
    const summary = stripHtmlXss(rawDesc, 400);
    const url = sanitizeFeedUrl(stripHtmlXss(rawLink, 500), upstreamUrl);
    const externalId = stripHtmlXss(rawGuid, 200) || url || title;
    const categoryClean = stripHtmlXss(rawCategory, 64);
    const publishedAt = parseTimestampMs(rawPub ? stripHtmlXss(rawPub, 64) : undefined, nowMs);
    const expiresAt = publishedAt + 86_400_000;
    const hubSlug = matchCarolinasHub({
      explicitHub: categoryClean || undefined,
      text: `${categoryClean} ${title} ${summary}`,
      defaultHub: opts.defaultHub ?? 'charlotte',
    });

    out.push({
      externalId,
      source: 'rss',
      hubSlug,
      title,
      summary,
      severity: normalizeSeverity(stripHtmlXss(rawSev, 32) || 'info'),
      url,
      publishedAt,
      expiresAt,
    });
  }
  return out;
}
