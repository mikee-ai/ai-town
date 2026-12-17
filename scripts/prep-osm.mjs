#!/usr/bin/env node
/**
 * AI Town · Carolinas — OSM data preparation.
 *
 * For each of the 15 real offices:
 *   1. Geocode the street address with Nominatim (real OSM coordinates).
 *   2. Pull named POIs from the Overpass API within ~1.2km (real OSM places).
 *   3. Pick a walkable "day loop" of real places around the office.
 *   4. Route every leg of that loop for pedestrians with Valhalla and keep the
 *      real street geometry.
 *
 * Output: data/geo/hubs.json (checked in, so seeding is deterministic and the
 * public APIs are only hit once). Raw responses are cached in data/geo/raw/.
 *
 * Data © OpenStreetMap contributors, ODbL 1.0.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const UA = "ai-town-carolinas/1.0 (self-hosted AI Town; mikee@mikee.ai)";
const ROOT = path.resolve(import.meta.dirname, "..");
const RAW = path.join(ROOT, "data/geo/raw");
const OUT = path.join(ROOT, "data/geo/hubs.json");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const HUBS = [
  {
    slug: "asheville",
    name: "Asheville",
    city: "Asheville",
    state: "NC",
    street: "16 Biltmore Ave, Suite 300",
    postal: "28801",
    region: "Western North Carolina",
    blurb:
      "Asheville sits where the French Broad River bends under the Blue Ridge, a mountain city of brick storefronts, buskers and brewery patios. Biltmore Avenue opens onto Pack Square and the South Slope, a short walk from the Basilica of Saint Lawrence and the River Arts District, and everyone here measures a day by whether they got a seat at a coffee bar before the afternoon storms roll over Beaucatcher Mountain.",
  },
  {
    slug: "ballantyne",
    name: "Ballantyne",
    city: "Charlotte",
    state: "NC",
    street: "15720 Brixham Hill Ave",
    postal: "28277",
    region: "South Charlotte",
    blurb:
      "Ballantyne is Charlotte's polished southern edge: wide sidewalks off Ballantyne Commons Parkway, a golf course, and the Ballantyne Bowl where people walk laps after work. Neighbors here know the greenway behind the hotel and the row of lunch places on Brixham Hill Avenue, and the commute is measured in traffic lights on Johnston Road rather than miles.",
  },
  {
    slug: "beaufort",
    name: "Beaufort",
    city: "Beaufort",
    state: "SC",
    street: "611 Bay Street",
    postal: "29902",
    region: "South Carolina Lowcountry",
    blurb:
      "Beaufort is a Lowcountry town of tabby walls, live oaks and salt air, where Bay Street faces the Beaufort River and shrimp boats tie up a few blocks from the courthouse. People here walk the Spanish Moss Trail, watch the sun drop behind the Woods Memorial Bridge, and treat a trip to the waterfront park as the real end of the workday.",
  },
  {
    slug: "bluffton",
    name: "Bluffton",
    city: "Bluffton",
    state: "SC",
    street: "110 Traders Cross, 1st Floor",
    postal: "29909",
    region: "Hilton Head gateway",
    blurb:
      "Bluffton spreads along the May River between moss-draped Old Town and the new town center at Buckwalter Place, with golf cart paths running behind the shops. Residents juggle the bridge traffic to Hilton Head, oysters on the May River sandbar, and a farmers market that turns the town square into the busiest place in Beaufort County on a Thursday afternoon.",
  },
  {
    slug: "charleston",
    name: "Charleston",
    city: "Charleston",
    state: "SC",
    street: "170 Meeting St, Suite 110",
    postal: "29401",
    region: "Charleston peninsula",
    blurb:
      "On the peninsula, Meeting Street runs past the Four Corners of Law and the market, and Marion Square is a block off the street. Charleston people navigate by church steeples, know which side streets flood on a king tide, and will argue about shrimp and grits the way other cities argue about sports.",
  },
  {
    slug: "dilworth",
    name: "Charlotte (Dilworth)",
    city: "Charlotte",
    state: "NC",
    street: "228 East Blvd",
    postal: "28203",
    region: "Dilworth, Charlotte",
    blurb:
      "Dilworth is Charlotte's first streetcar suburb: bungalows with deep porches, brick sidewalks under willow oaks, and East Boulevard running toward Freedom Park. The neighborhood opens onto the strip of cafes and shops along East Boulevard, and the whole area walks to the park's lake and the rail trail on a warm evening.",
  },
  {
    slug: "columbia",
    name: "Columbia",
    city: "Columbia",
    state: "SC",
    street: "1332 Main Street, Suite 201",
    postal: "29201",
    region: "Midlands, South Carolina",
    blurb:
      "Columbia's Main Street climbs from the State House toward the university, past the Columbia Museum of Art and a stretch of restaurants that fill up when the legislature is in session. It is a river city that pretends not to be one: people here know the Riverwalk along the Congaree and the way the whole downtown empties out on a July afternoon.",
  },
  {
    slug: "fort-mill",
    name: "Fort Mill",
    city: "Fort Mill",
    state: "SC",
    street: "975 Market Street, Suite 103",
    postal: "29708",
    region: "York County, South Carolina",
    blurb:
      "Fort Mill grew up along the old rail line and now spreads through Baxter Village and the Kingsley town center, where Market Street is a grid of shops, green space and wide sidewalks. Locals walk the Anne Springs Close Greenway on weekends, and the state line at the Catawba is just a short drive toward Charlotte.",
  },
  {
    slug: "greenville",
    name: "Greenville",
    city: "Greenville",
    state: "SC",
    street: "109 E. North Street",
    postal: "29601",
    region: "Upstate South Carolina",
    blurb:
      "Downtown Greenville is built around Main Street and the Reedy River, with Falls Park's suspension bridge hanging over the water and a row of restaurants spilling onto the sidewalks. East North Street is a few blocks from NOMA Square, and people here plan their evenings around a walk through the park and a table outside before the heat breaks.",
  },
  {
    slug: "lake-norman",
    name: "Lake Norman",
    city: "Cornelius",
    state: "NC",
    street: "19109 West Catawba Avenue, Suite 200",
    postal: "28031",
    region: "Lake Norman, north of Charlotte",
    blurb:
      "Lake Norman is a shoreline of coves and boat docks wrapped around the biggest man-made lake in the Carolinas, with Cornelius, Davidson and Mooresville sharing the water. West Catawba Avenue runs the length of it past marinas and low boathouses, and a normal week here includes a greenway walk, a boat on the lake, and dinner somewhere with a patio facing the water.",
  },
  {
    slug: "monroe",
    name: "Monroe",
    city: "Monroe",
    state: "NC",
    street: "112 N. Main Street",
    postal: "28112",
    region: "Union County, North Carolina",
    blurb:
      "Monroe keeps a courthouse square at the center of town, with Main Street shops, the old county jail and a train that still cuts through on its way east. It is the kind of place where the diner knows your order, the park fills up for Friday night football, and everyone has an opinion about the drive into Charlotte.",
  },
  {
    slug: "mount-pleasant",
    name: "Mount Pleasant",
    city: "Mt. Pleasant",
    state: "SC",
    street: "410 Mill St, Building 2, Suite 402",
    postal: "29464",
    region: "East Cooper, South Carolina",
    blurb:
      "Mount Pleasant faces Charleston across the harbor from Shem Creek, where shrimp boats and paddleboards share the water and the restaurants stack their decks toward the sunset. The old village has live oaks and a waterfront memorial park, and the Ravenel Bridge path is the town's unofficial gym.",
  },
  {
    slug: "spartanburg",
    name: "Spartanburg",
    city: "Spartanburg",
    state: "SC",
    street: "135 North Church Street, Suite 121",
    postal: "29306",
    region: "Upstate South Carolina",
    blurb:
      "Spartanburg's Morgan Square is the anchor of a downtown that has quietly filled back in with coffee shops, a bookstore and a music hall, with the headquarters of a bike race and a college campus a few streets over. People here walk from Church Street to the square for lunch and take the Rail Trail when they want a longer loop.",
  },
  {
    slug: "summerville",
    name: "Summerville",
    city: "Summerville",
    state: "SC",
    street: "133 East 1st North Street, Suite 9",
    postal: "29483",
    region: "Dorchester County, South Carolina",
    blurb:
      "Summerville calls itself the Flowertown in the Pines, and the old downtown still has azaleas, a wooden train depot and a main street that ends at a park. It is a commuter town for Charleston that keeps its own rhythm: sweet tea at the diner, a Friday night at the amphitheater, and a shortcut through the pines that only locals know.",
  },
  {
    slug: "weddington",
    name: "Weddington",
    city: "Weddington",
    state: "NC",
    street: "13657 Providence Road",
    postal: "28104",
    region: "Union County, North Carolina",
    blurb:
      "Weddington is a green, low-slung town on Providence Road south of Charlotte, all horse pastures, new neighborhoods and a town hall that still feels like a farmhouse. Residents drive to the shops at Wesley Chapel and Rea Road, walk the trails at Cuthbertson, and treat a Saturday farmers market as the social calendar.",
  },
];

const NOMINATIM = "https://nominatim.openstreetmap.org/search";
const OVERPASS = "https://overpass-api.de/api/interpreter";
const VALHALLA = "https://valhalla1.openstreetmap.de/route";

async function cached(name, fn) {
  const file = path.join(RAW, name + ".json");
  if (existsSync(file)) {
    return JSON.parse(await readFile(file, "utf8"));
  }
  const data = await fn();
  await writeFile(file, JSON.stringify(data));
  return data;
}

async function geocode(hub) {
  return cached(`geocode-${hub.slug}`, async () => {
    // Nominatim matches structured street addresses best without unit suffixes.
    const street = hub.street.replace(/,\s*(suite|ste|building|1st floor).*$/i, "").trim();
    const attempts = [
      new URLSearchParams({
        street,
        city: hub.city,
        state: hub.state,
        postalcode: hub.postal,
        format: "json",
        limit: "3",
        addressdetails: "1",
      }),
      new URLSearchParams({
        q: `${street}, ${hub.city}, ${hub.state} ${hub.postal}`,
        format: "json",
        limit: "3",
        addressdetails: "1",
      }),
      new URLSearchParams({
        q: `${street}, ${hub.city}, ${hub.state}`,
        format: "json",
        limit: "3",
        addressdetails: "1",
      }),
      // Last resort: the town itself. The office pin is approximate but every
      // place, address and route around it is still real OSM data.
      new URLSearchParams({
        q: `${hub.city}, ${hub.state}, USA`,
        format: "json",
        limit: "1",
        addressdetails: "1",
      }),
    ];
    for (const params of attempts) {
      const url = NOMINATIM + "?" + params;
      for (let attempt = 0; attempt < 4; attempt++) {
        const res = await fetch(url, {
          headers: { "User-Agent": UA, Accept: "application/json" },
        });
        if (res.ok) {
          const json = await res.json();
          await sleep(1200);
          if (json.length) return json[0];
          break;
        }
        console.warn(`  geocode ${hub.slug}: HTTP ${res.status}, retrying`);
        await sleep(4000 * (attempt + 1));
      }
    }
    throw new Error(`geocode failed for ${hub.slug}`);
  });
}

async function overpassPlaces(hub, lat, lng, radius = 1000) {
  const cacheKey = radius === 1000 ? `pois-${hub.slug}` : `pois-${hub.slug}-${radius}`;
  return cached(cacheKey, async () => {
    // Deliberately narrow: the public Overpass instance 502s on an all-tags
    // scan, but this is a light, well-indexed query that stays inside its limits.
    const q = `[out:json][timeout:90];
(
  nwr(around:${radius},${lat},${lng})[amenity~"^(cafe|restaurant|fast_food|bar|pub|biergarten|library|marketplace|museum|theatre|arts_centre|cinema|community_centre|place_of_worship|school|university|college|gym|pharmacy|hospital)$"];
  nwr(around:${radius},${lat},${lng})[shop~"^(bakery|books|supermarket|greengrocer|convenience|coffee)$"];
  nwr(around:${radius},${lat},${lng})[leisure~"^(park|garden|nature_reserve|playground|fitness_centre|sports_centre)$"];
  nwr(around:${radius},${lat},${lng})[tourism~"^(hotel|motel|guest_house|attraction|viewpoint)$"];
  nwr(around:${radius},${lat},${lng})[place~"^(neighbourhood|suburb|quarter)$"];
);
out center tags;`;
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = await fetch(OVERPASS, {
        method: "POST",
        headers: {
          "User-Agent": UA,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({ data: q }).toString(),
      });
      if (res.ok) {
        const json = await res.json();
        await sleep(6000);
        return json;
      }
      console.warn(`  overpass ${hub.slug}: HTTP ${res.status}, backing off`);
      await sleep(15000 * (attempt + 1));
    }
    throw new Error(`overpass failed for ${hub.slug}`);
  });
}

const norm = (e) => {
  const lat = e.lat ?? e.center?.lat;
  const lon = e.lon ?? e.center?.lon;
  if (lat == null || lon == null) return null;
  const t = e.tags ?? {};
  return {
    osm: `${e.type}/${e.id}`,
    name: t.name,
    lat,
    lon,
    amenity: t.amenity,
    shop: t.shop,
    leisure: t.leisure,
    tourism: t.tourism,
    place: t.place,
    address: [t["addr:housenumber"], t["addr:street"]].filter(Boolean).join(" "),
    website: t.website,
    cuisine: t.cuisine,
  };
};

const haversine = (a, b) => {
  const R = 6371000;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lng - a.lng) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
};

const KIND_OF = (p) => {
  if (p.place === "neighbourhood" || p.place === "suburb" || p.place === "quarter") return "neighbourhood";
  if (p.amenity === "cafe") return "cafe";
  if (p.amenity === "restaurant" || p.amenity === "fast_food") return "restaurant";
  if (p.amenity === "bar" || p.amenity === "pub" || p.amenity === "biergarten") return "bar";
  if (p.amenity === "library") return "library";
  if (p.amenity === "marketplace") return "market";
  if (p.amenity === "museum") return "museum";
  if (p.amenity === "theatre" || p.amenity === "arts_centre" || p.amenity === "cinema") return "culture";
  if (p.amenity === "community_centre") return "community";
  if (p.amenity === "place_of_worship") return "church";
  if (p.amenity === "school" || p.amenity === "university" || p.amenity === "college") return "school";
  if (p.amenity === "gym" || p.leisure === "fitness_centre") return "gym";
  if (p.amenity === "pharmacy" || p.amenity === "hospital") return "health";
  if (p.shop === "bakery") return "bakery";
  if (p.shop === "books") return "bookstore";
  if (p.shop === "supermarket" || p.shop === "greengrocer" || p.shop === "convenience") return "grocery";
  if (p.shop === "coffee") return "cafe";
  if (p.leisure === "park" || p.leisure === "garden" || p.leisure === "nature_reserve") return "park";
  if (p.leisure === "playground" || p.leisure === "pitch" || p.leisure === "sports_centre") return "park";
  if (p.tourism === "hotel" || p.tourism === "motel" || p.tourism === "guest_house") return "hotel";
  if (p.tourism === "attraction" || p.tourism === "viewpoint") return "attraction";
  if (p.shop) return "shop";
  return null;
};

/** Preferred day loop kinds, in walking order. */
const LOOP = ["cafe", "shop", "restaurant", "park", "cafe", "restaurant", "bar"];
const KIND_LABEL = {
  cafe: "coffee",
  restaurant: "lunch spot",
  bar: "bar",
  park: "park",
  library: "library",
  market: "market",
  museum: "museum",
  culture: "venue",
  community: "community center",
  church: "church",
  school: "campus",
  gym: "gym",
  health: "pharmacy",
  bakery: "bakery",
  bookstore: "bookshop",
  grocery: "market",
  hotel: "hotel",
  attraction: "landmark",
  shop: "shop",
  neighbourhood: "neighborhood",
};

// National chains make a town feel like a strip mall; real neighborhoods have
// independents. Prefer those, but keep everything as a fallback.
const CHAINS =
  /^(subway|domino'?s|mcdonald'?s|wendy'?s|burger king|taco bell|chick-?fil-?a|zaxby'?s|bojangles|waffle house|sonic|arby'?s|hardee'?s|kfc|pizza hut|papa john'?s|little caesars|starbucks|dunkin|krispy kreme|circle k|shell|bp|exxon|sunoco|speedway|chevron|7-eleven|cvs|walgreens|rite aid|dollar general|family dollar|dollar tree|harris teeter|publix|food lion|kroger|aldi|walmart|target|lowes|home depot|autozone|advance auto|o'?reilly|sheetz|planet fitness|anytime fitness|ups store|fedex|usps)/i;

function pickPlaces(hub, center, pois, office, reach = 2400) {
  const named = pois
    .map(norm)
    .filter((p) => p && p.name && p.name.length > 1)
    .map((p) => ({ ...p, kind: KIND_OF(p) }))
    .filter((p) => p.kind && p.kind !== "neighbourhood")
    .map((p) => ({ ...p, distance: Math.round(haversine(center, { lat: p.lat, lng: p.lon })) }))
    // real and walkable; independents ahead of national chains
    .filter((p) => p.distance > 60)
    .sort(
      (a, b) =>
        Number(CHAINS.test(a.name)) - Number(CHAINS.test(b.name)) || a.distance - b.distance,
    );

  const seen = new Set();
  const unique = [];
  for (const p of named) {
    const key = p.name.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(p);
  }

  const used = new Set();
  const chosen = [];
  const take = (kind, maxDistance = reach) => {
    const pool = unique
      .filter((p) => p.kind === kind && !used.has(p.osm) && p.distance <= maxDistance)
      .sort(
        (a, b) =>
          Number(CHAINS.test(a.name)) - Number(CHAINS.test(b.name)) || a.distance - b.distance,
      );
    // Prefer something that isn't right on top of the office, but keep them walkable.
    const pool2 = pool.filter((p) => p.distance > 120);
    const pick = (pool2.length ? pool2 : pool)[0];
    if (pick) {
      used.add(pick.osm);
      chosen.push(pick);
      return pick;
    }
    return null;
  };

  const loop = [];
  for (const kind of LOOP) {
    let p = take(kind);
    if (!p && kind === "shop") p = take("bookstore") || take("grocery") || take("market");
    if (!p && kind === "cafe") p = take("bakery");
    if (p) loop.push(p);
  }
  // A few more real places so the town has texture (and residents have variety).
  for (const kind of ["park", "library", "gym", "market", "museum", "hotel", "church", "school", "attraction", "bakery", "bookstore", "grocery", "culture", "community", "health", "cafe", "restaurant"]) {
    take(kind);
  }

  const places = [
    {
      id: "office",
      name: hub.name,
      kind: "office",
      address: `${hub.street}, ${hub.city}, ${hub.state} ${hub.postal}`,
      lat: center.lat,
      lng: center.lng,
      osm: office.osm_id ? `way/${office.osm_id}` : undefined,
    },
    ...chosen.map((p, i) => ({
      id: `${p.kind}-${i + 1}`,
      name: p.name,
      kind: p.kind,
      label: KIND_LABEL[p.kind] ?? p.kind,
      address: p.address || `${hub.city}, ${hub.state}`,
      lat: p.lat,
      lng: p.lon,
      osm: p.osm,
      distanceFromOffice: p.distance,
    })),
  ];
  const loopIds = loop.map((p) => places.find((x) => x.osm === p.osm)?.id).filter(Boolean);
  return { places, loopIds };
}

function selectHome(hub, center, pois) {
  // (neighbourhood centroid, used as where everyone sleeps)
  const neigh = pois
    .map(norm)
    .filter((p) => p && p.place)
    .map((p) => ({ ...p, distance: haversine(center, { lat: p.lat, lng: p.lon }) }))
    .sort((a, b) => a.distance - b.distance)[0];
  if (neigh && neigh.distance < 2500) {
    return {
      lat: neigh.lat,
      lng: neigh.lon,
      name: neigh.name || `${hub.city} neighborhood`,
    };
  }
  // Fall back to a point a few hundred metres from the office, on the street grid.
  const bearing = Math.random() * Math.PI * 2;
  const d = 0.004;
  return {
    lat: center.lat + Math.sin(bearing) * d,
    lng: center.lng + Math.cos(bearing) * d,
    name: `${hub.city} residential streets`,
  };
}

function decodePolyline6(str) {
  const points = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < str.length) {
    let result = 1;
    let shift = 0;
    let b;
    do {
      b = str.charCodeAt(index++) - 63 - 1;
      result += b << shift;
      shift += 5;
    } while (b >= 0x1f);
    lat += result & 1 ? ~(result >> 1) : result >> 1;

    result = 1;
    shift = 0;
    do {
      b = str.charCodeAt(index++) - 63 - 1;
      result += b << shift;
      shift += 5;
    } while (b >= 0x1f);
    lng += result & 1 ? ~(result >> 1) : result >> 1;

    points.push([lat / 1e6, lng / 1e6]);
  }
  return points;
}

async function route(a, b) {
  const res = await fetch(VALHALLA, {
    method: "POST",
    headers: { "User-Agent": UA, "Content-Type": "application/json" },
    body: JSON.stringify({
      locations: [
        { lat: a.lat, lon: a.lng },
        { lat: b.lat, lon: b.lng },
      ],
      costing: "pedestrian",
      units: "kilometers",
      directions_options: { units: "kilometers" },
    }),
  });
  if (!res.ok) throw new Error(`valhalla HTTP ${res.status}`);
  const json = await res.json();
  const leg = json.trip?.legs?.[0];
  if (!leg) throw new Error("valhalla: no leg");
  const shape = decodePolyline6(leg.shape);
  // Thin long shapes a little; the map doesn't need every vertex.
  const thin = shape.filter((_, i) => i === 0 || i === shape.length - 1 || i % 2 === 0);
  return {
    distanceM: Math.round(leg.summary.length * 1000),
    durationS: Math.round(leg.summary.time),
    shape: thin.map(([la, ln]) => [Number(la.toFixed(6)), Number(ln.toFixed(6))]),
  };
}

async function main() {
  await mkdir(RAW, { recursive: true });
  await mkdir(path.dirname(OUT), { recursive: true });
  const onlyArg = process.argv.find((a) => a.startsWith('--only='));
  const only = onlyArg ? new Set(onlyArg.slice('--only='.length).split(',')) : null;
  // Rural hubs have too few POIs inside the default 1km Overpass search;
  // --radius widens the Overpass query so pickPlaces has a bigger pool, while
  // picks themselves stay capped at --pick-radius (default 2400m) so the day
  // loop remains walkable.
  const radiusArg = process.argv.find((a) => a.startsWith('--radius='));
  const reach = radiusArg ? Number(radiusArg.slice('--radius='.length)) : null;
  const pickArg = process.argv.find((a) => a.startsWith('--pick-radius='));
  const pickReach = pickArg ? Number(pickArg.slice('--pick-radius='.length)) : (reach ?? 2400);
  const hubs = [];
  for (const hub of HUBS) {
    if (only && !only.has(hub.slug)) continue;
    console.log(`\n== ${hub.name}, ${hub.state}`);
    const geo = await geocode(hub);
    const center = { lat: Number(geo.lat), lng: Number(geo.lon) };
    console.log(`   geocoded: ${center.lat},${center.lng} — ${geo.display_name}`);
    let pois = await overpassPlaces(hub, center.lat, center.lng, reach ?? 1000);
    console.log(`   overpass: ${pois.elements.length} elements (${reach ?? 1000}m)`);
    let picked = pickPlaces(hub, center, pois.elements, geo, pickReach);
    // Suburban hubs can be thin inside 1km; widen once before settling for it.
    if (!reach && picked.places.length < 15) {
      const wide = await overpassPlaces(hub, center.lat, center.lng, 2400);
      console.log(`   sparse area — widened to 2.4km (${wide.elements.length} elements)`);
      pois = { elements: [...pois.elements, ...wide.elements] };
      picked = pickPlaces(hub, center, pois.elements, geo);
    }
    const { places, loopIds } = picked;
    const home = selectHome(hub, center, pois.elements);
    console.log(`   places: ${places.length} (loop ${loopIds.length}): ${places.map((p) => p.name).join(" · ")}`);

    // A real walking day: home -> the office -> the loop of real places -> home.
    const officePlace = places.find((p) => p.id === 'office');
    const stops = [
      home,
      officePlace,
      ...loopIds.map((id) => places.find((p) => p.id === id)),
      home,
    ];
    const legs = [];
    for (let i = 0; i < stops.length - 1; i++) {
      const from = stops[i];
      const to = stops[i + 1];
      if (!from || !to) continue;
      try {
        // Cache key carries the endpoints, so changing a stop can't reuse a
        // stale walk that was routed between the old pair.
        const r = await cached(
          `route-${hub.slug}-${i}-${from.lat.toFixed(4)}-${from.lng.toFixed(4)}-${to.lat.toFixed(4)}-${to.lng.toFixed(4)}`,
          () => route(from, to),
        );
        legs.push({ from: i, to: i + 1, ...r });
        console.log(`   leg ${i}→${i + 1}: ${r.distanceM}m ${Math.round(r.durationS / 60)}min`);
      } catch (e) {
        console.warn(`   leg ${i}→${i + 1} failed: ${e.message}`);
        legs.push({
          from: i,
          to: i + 1,
          distanceM: Math.round(haversine(from, to)),
          durationS: Math.round((haversine(from, to) / 1.35) | 0),
          shape: [
            [from.lat, from.lng],
            [to.lat, to.lng],
          ],
        });
      }
      await sleep(1100);
    }
    hubs.push({
      ...hub,
      lat: center.lat,
      lng: center.lng,
      displayName: geo.display_name,
      home,
      places,
      loopIds,
      stops: stops.map((s) => ({ name: s.name, lat: s.lat, lng: s.lng })),
      legs,
    });
  }

  let finalHubs = hubs;
  if (only) {
    // Re-running a subset keeps every other hub in hubs.json.
    const prev = JSON.parse(await readFile(OUT, "utf8"));
    const bySlug = new Map(prev.hubs.map((h) => [h.slug, h]));
    for (const h of hubs) bySlug.set(h.slug, h);
    finalHubs = HUBS.map((h) => bySlug.get(h.slug)).filter(Boolean);
  }

  const out = {
    generatedAt: new Date().toISOString(),
    attribution:
      "© OpenStreetMap contributors (ODbL 1.0). Geocoding: Nominatim. POIs: Overpass API. Walking routes: Valhalla.",
    hubs: finalHubs,
  };
  await writeFile(OUT, JSON.stringify(out, null, 2));
  console.log(`\nwrote ${OUT}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
