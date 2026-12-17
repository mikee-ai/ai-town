import neighborhoodsData from '../../data/geo/neighborhoods.json';
import type { DayStop } from './geometry';
import { buildDayPlan } from './dayPlan';

export type PlaceLite = {
  id: string;
  name: string;
  kind: string;
  lat: number;
  lng: number;
};

export type HubLite = {
  slug: string;
  name: string;
  city: string;
  state: string;
  region: string;
  home: { lat: number; lng: number; name: string };
  places: PlaceLite[];
  loopIds?: string[];
  stops: { name: string; lat: number; lng: number }[];
  legs: { from: number; to: number; distanceM: number; durationS: number; shape: number[][] }[];
};

export type Archetype = 'early_craft' | 'office_day' | 'evening_service' | 'community_roamer';

const NEIGHBORHOODS = neighborhoodsData as Record<
  string,
  { streets: string[]; hoods: { name: string; lat: number; lng: number }[]; home: { lat: number; lng: number; name: string } }
>;

export function hashUnit(n: number) {
  const x = Math.sin(n * 12.9898 + 0.1234) * 43758.5453;
  return x - Math.floor(x);
}

function pick<T>(arr: T[], seed: number): T {
  return arr[Math.floor(hashUnit(seed) * arr.length) % arr.length];
}

export function classifyArchetype(role: string, traits: string[], idx: number): Archetype {
  const r = role.toLowerCase();
  const t = traits.join(' ').toLowerCase();
  if (/bartender|bar manager|cocktail|server|line cook|chef|musician|gallery|events|concierge/.test(r)) {
    return 'evening_service';
  }
  if (/barista|baker|pastry|trainer|yoga|groundskeeper|dog walker|mail carrier|nurse/.test(r)) {
    return 'early_craft';
  }
  if (/attorney|paralegal|legal|practice manager|billing|accountant|software|planner|bank|insurance/.test(r)) {
    return 'office_day';
  }
  if (t.includes('night owl')) return 'evening_service';
  if (t.includes('early riser')) return 'early_craft';
  return idx % 3 === 0 ? 'community_roamer' : idx % 3 === 1 ? 'office_day' : 'early_craft';
}

/**
 * Give every resident in a town their own realistic street address & land-safe
 * coordinates anchored to real OSM places, neighborhoods, and street vertices.
 */
export function buildHome(hub: HubLite, idx: number): {
  homeName: string;
  homeLat: number;
  homeLng: number;
  householdNote: string;
} {
  const info = NEIGHBORHOODS[hub.slug];
  const streets = info?.streets?.length ? info.streets : ['Main Street', 'Oak Avenue', 'Church Street'];
  const hoods = info?.hoods?.length ? info.hoods : [hub.home];

  // Collect verified land anchor points from real OSM hoods, places, and leg endpoints.
  const anchors: { lat: number; lng: number; hood: string }[] = [];
  for (const hd of hoods) anchors.push({ lat: hd.lat, lng: hd.lng, hood: hd.name });
  for (const p of hub.places.slice(0, 12)) {
    anchors.push({ lat: p.lat, lng: p.lng, hood: hoods[0]?.name ?? hub.home.name });
  }
  const anchor = anchors[idx % anchors.length] ?? { lat: hub.home.lat, lng: hub.home.lng, hood: hub.home.name };
  const street = streets[(idx * 7 + Math.floor(hashUnit(idx * 3.1 + hub.slug.length) * streets.length)) % streets.length];
  const houseNum = 104 + Math.floor(hashUnit(idx * 5.7 + 2) * 78) * 2 + (idx % 2);
  const apt = idx % 4 === 0 ? `, Apt ${(idx % 6) + 1}${String.fromCharCode(65 + (idx % 3))}` : '';

  // Small 35m..115m block offset around the verified land coordinate.
  const angle = hashUnit(idx * 11.13 + hub.slug.length) * Math.PI * 2;
  const distDeg = 0.00035 + hashUnit(idx * 17.3 + 4) * 0.00075;
  const homeLat = Number((anchor.lat + Math.sin(angle) * distDeg).toFixed(6));
  const homeLng = Number((anchor.lng + Math.cos(angle) * distDeg * 1.15).toFixed(6));
  const homeName = `${houseNum} ${street}${apt} · ${anchor.hood}`;

  const livingKinds = [
    'Lives solo in a quiet upstairs flat',
    'Shares a brick duplex with a rescue mutt',
    'Keeps herbs on the sunny back porch',
    'Rents a carriage house off the alley',
    'Lives two blocks from their favorite coffee spot',
    'Shares a porch-front bungalow near downtown',
  ];
  const householdNote = pick(livingKinds, idx * 9.7 + hub.slug.length);
  return { homeName, homeLat, homeLng, householdNote };
}


/**
 * Weekday + weekend pair for a resident. Both timelines come from `buildDayPlan`, so
 * every stop traces to a life shape and its facets instead of a fixed template.
 */
export function buildRichSchedules(
  hub: HubLite,
  idx: number,
  archetype: Archetype,
  role: string,
  workplace: string,
  homeName: string,
): { day: DayStop[]; weekendDay: DayStop[]; favoritePlace: PlaceLite } {
  const plan = buildDayPlan({ hub, idx, archetype, role, workplace, homeName, isWeekend: false });
  return { day: plan.day, weekendDay: plan.weekendDay, favoritePlace: plan.favoritePlace };
}

export function buildBaselinePersona(agent: {
  idx: number;
  name: string;
  age: number;
  role: string;
  workplace: string;
  bio: string;
  traits: string[];
  hubName: string;
  city: string;
  state: string;
  region: string;
  homeName: string;
  favoritePlaceName: string;
  archetype: Archetype;
  neighborName?: string;
}) {
  const first = agent.name.split(' ')[0];
  const secrets = [
    `${first} keeps a small notebook of overheard lines from ${agent.favoritePlaceName} and thinks about turning it into short stories.`,
    `${first} has been quietly pricing out a weekend cabin near the Blue Ridge without telling anyone at ${agent.workplace}.`,
    `${first} secretly orders the exact same off-menu drink at ${agent.favoritePlaceName} and feels mildly territorial when tourists find it.`,
    `${first} is trying to work up the nerve to invite ${agent.neighborName ?? 'a neighbor'} out for dinner after weeks of waving from the sidewalk.`,
    `${first} wakes up twenty minutes early just to watch ${agent.city} wake up before the traffic hits.`,
  ];
  const goals = [
    `Save up for a trip along the Carolina coast`,
    `Finish a personal project outside of ${agent.workplace}`,
    `Become a regular at ${agent.favoritePlaceName}`,
    `Get to know more neighbors along ${agent.homeName.split('·')[0].trim()}`,
    `Keep a steady morning walking routine across ${agent.hubName}`,
  ];
  const lore = [
    `Has a well-worn walking route between ${agent.homeName.split('·')[0].trim()} and ${agent.favoritePlaceName}.`,
    `Knows half the counter staff around ${agent.hubName} by first name.`,
    agent.neighborName ? `Lives near ${agent.neighborName} and occasionally trades porch waves or errands.` : `Knows which sidewalks flood first when a Carolina storm rolls in.`,
  ];
  const knowledge = [
    `${agent.city} weather swings, local shortcuts, and when ${agent.favoritePlaceName} gets busy`,
    `${agent.role} day-to-day routines around ${agent.workplace}`,
    `${agent.region} food, coffee spots, and neighborhood gossip`,
  ];
  const bigFive = {
    openness: Math.round(40 + hashUnit(agent.idx * 2.3 + 1) * 52),
    conscientiousness: Math.round((agent.archetype === 'office_day' ? 58 : 38) + hashUnit(agent.idx * 3.7 + 2) * 38),
    extraversion: Math.round((agent.archetype === 'evening_service' ? 56 : 32) + hashUnit(agent.idx * 5.1 + 3) * 42),
    agreeableness: Math.round(45 + hashUnit(agent.idx * 6.7 + 4) * 48),
    neuroticism: Math.round(22 + hashUnit(agent.idx * 8.3 + 5) * 52),
  };
  const aspects = [
    'artistic interest',
    'intellectual curiosity',
    'orderliness',
    'industriousness',
    'responsibility',
    'social warmth',
    'gregariousness',
    'assertiveness',
    'enthusiasm',
    'trust',
    'compassion',
    'politeness',
    'anxiety',
    'emotional volatility',
  ].map((name, i) => ({
    name,
    score: Math.max(15, Math.min(96, Math.round(42 + hashUnit(agent.idx * 9.1 + i) * 50))),
  }));

  const cf = {
    bio: [agent.bio, `Lives at ${agent.homeName} and spends spare hours around ${agent.favoritePlaceName}.`],
    lore,
    knowledge,
    style: {
      all: [`Grounded Carolinas local`, ...agent.traits.slice(0, 2)],
      chat: [`Warm, specific to ${agent.city} streets and venues`, `Never robotic or generic`],
    },
    secrets: [pick(secrets, agent.idx * 13.7 + agent.city.length)],
  };

  const protocolMarkdown = [
    `# Persona protocol · ${agent.name}`,
    ``,
    `**Identity.** ${agent.name}, ${agent.age}, ${agent.role} in ${agent.hubName}.`,
    ``,
    `## Bio`,
    ...cf.bio.map((b) => `- ${b}`),
    ``,
    `## Lore`,
    ...cf.lore.map((l) => `- ${l}`),
    ``,
    `## Knowledge`,
    ...cf.knowledge.map((k) => `- ${k}`),
    ``,
    `## Style`,
    ...cf.style.all.map((s) => `- ${s}`),
    ...cf.style.chat.map((s) => `- chat: ${s}`),
    ``,
    `## Secrets`,
    ...cf.secrets.map((s) => `- ${s}`),
  ].join('\n');

  const showTitles: Record<Archetype, string[]> = {
    early_craft: [`Early Light in ${agent.hubName}`, `The Morning Shift`, `First Pour on the Block`],
    office_day: [`Between Briefs`, `Downtown Beat · ${agent.hubName}`, `Nine to Five & After`],
    evening_service: [`After Hours on ${agent.city}`, `The Night Shift`, `Neon & Late Walks`],
    community_roamer: [`Sidewalk Stories`, `Slow Miles in ${agent.hubName}`, `The Neighborhood Regular`],
  };

  return {
    showTitle: pick(showTitles[agent.archetype], agent.idx * 4.3 + 7),
    currentGoal: pick(goals, agent.idx * 6.9 + 9),
    persona: {
      characterfile: cf,
      protocolMarkdown,
      bigFive,
      aspects,
      revisions: [{ at: Date.now(), note: 'seeded local characterfile' }],
      generatedAt: Date.now(),
      generatedBy: 'seed-v2',
    },
  };
}
