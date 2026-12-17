/**
 * Townsfolk identity - pure, Convex-free.
 *
 * These are the exact functions seed.ts uses to name, age, employ and describe a
 * resident. They live here so the verify harness can reproduce the same person
 * the database has, without a Convex runtime.
 */

export type HubFileLite = {
  slug: string;
  name: string;
  city: string;
  state: string;
  region: string;
  places: { id: string; name: string; kind: string; lat: number; lng: number }[];
};

export const TRAITS = [
  'quietly observant', 'endlessly curious', 'dry sense of humor', 'warm and disarming', 'stubbornly optimistic',
  'a little superstitious', 'always early', 'chronically late', 'a good listener', 'quick to laugh',
  'fiercely loyal', 'shamelessly nostalgic', 'practical to a fault', 'a talker', 'an early riser',
  'a night owl', 'particular about coffee', 'a weekend gardener', 'a hobby historian', 'game for anything',
  'happier outside', 'a collector of small facts', 'unhurried', 'restless', 'generous with advice',
];

export const HOBBIES = [
  'restoring an old bicycle', 'keeping bees', 'fly fishing the local creeks', 'running the greenway before work',
  'tending a tomato patch', 'reading history', 'playing in a Tuesday-night bluegrass jam', 'shooting film photography',
  'learning the guitar', 'volunteering at the food bank', 'watching the birds at the park', 'brewing small batches of beer',
  'coaching a youth soccer team', 'painting watercolors of the skyline', 'collecting vinyl from local shops',
  'kayaking on the weekends', 'baking sourdough', 'fixing up a porch swing', 'walking a very opinionated dog',
  'following the local baseball team',
];

export const COLORS = [
  '#e07a5f', '#3d405b', '#81b29a', '#f2cc8f', '#5b8e7d', '#bc4749', '#6d597a', '#355070',
  '#b56576', '#2a9d8f', '#e76f51', '#457b9d', '#8d6e63', '#7d8cc4', '#c08552', '#4f6d7a',
];

export const PROFESSIONAL_ROLES = [
  'attorney', 'paralegal', 'legal assistant', 'practice manager', 'front desk lead', 'bookkeeper',
  'client coordinator', 'case investigator', 'associate attorney', 'billing specialist',
];

export const COMMUNITY_ROLES = [
  'realtor', 'nurse', 'electrician', 'landscaper', 'retired teacher', 'graduate student',
  'freelance designer', 'insurance adjuster', 'mail carrier', 'general contractor',
  'physical therapist', 'bank teller', 'software engineer', 'yoga instructor', 'dog walker',
  'photographer', 'musician', 'pharmacist', 'accountant', 'plumber', 'vet tech',
  'school bus driver', 'city planner', 'barber', 'librarian', 'personal trainer',
  'high school teacher', 'small business owner', 'nonprofit director', 'server', 'line cook',
];

export function hash(n: number) {
  let x = Math.sin(n * 12.9898) * 43758.5453;
  x -= Math.floor(x);
  return x;
}

export function pick<T>(arr: T[], seed: number): T {
  return arr[Math.floor(hash(seed) * arr.length) % arr.length];
}

const ROLES_BY_KIND: Record<string, string[]> = {
  market: ['produce manager', 'shopkeeper'],
  grocery: ['produce manager', 'shopkeeper'],
  shop: ['shopkeeper'],
  bookstore: ['bookseller'],
};

export function roleFor(hub: HubFileLite, i: number): { role: string; workplace: string; officeWorker: boolean } {
  const h = hash(i * 3.7 + hub.slug.length);
  const officeWorker = h < 0.42;
  if (officeWorker) {
    return {
      role: pick(PROFESSIONAL_ROLES, i * 1.7 + 3),
      workplace: hub.name,
      officeWorker: true,
    };
  }
  // Otherwise their job is tied to a real place in this hub.
  const byKind = (kind: string) => hub.places.filter((p) => p.kind === kind);
  const pools: { kinds: string[]; roles: string[] }[] = [
    { kinds: ['cafe', 'bakery'], roles: ['barista', 'baker', 'pastry cook', 'café manager'] },
    { kinds: ['restaurant'], roles: ['line cook', 'server', 'host', 'chef de partie', 'sous chef'] },
    { kinds: ['bar'], roles: ['bartender', 'bar manager', 'cocktail server'] },
    { kinds: ['park'], roles: ['groundskeeper', 'park naturalist', 'trail steward'] },
    { kinds: ['library'], roles: ['librarian', 'archivist', 'children’s librarian'] },
    { kinds: ['gym'], roles: ['trainer', 'front desk lead', 'yoga teacher'] },
    { kinds: ['market', 'grocery', 'shop', 'bookstore'], roles: ['shopkeeper', 'produce manager', 'bookseller'] },
    { kinds: ['museum', 'culture'], roles: ['curator', 'gallery attendant', 'events coordinator'] },
    { kinds: ['school'], roles: ['teacher', 'counselor', 'coach'] },
    { kinds: ['church'], roles: ['organist', 'youth director'] },
    { kinds: ['hotel'], roles: ['concierge', 'front desk manager'] },
    { kinds: ['health'], roles: ['pharmacist', 'nurse'] },
    { kinds: ['community'], roles: ['program coordinator'] },
  ];
  const usable = pools.filter((p) => p.kinds.some((k) => byKind(k).length));
  if (usable.length) {
    const pool = pick(usable, i * 2.3 + 1);
    const kind = pick(pool.kinds.filter((k) => byKind(k).length), i * 4.1 + 2);
    const place = pick(byKind(kind), i * 5.9 + 4);
    const role = pick(ROLES_BY_KIND[kind] ?? pool.roles, i * 6.1 + 5);
    return { role: `${role} at ${place.name}`, workplace: place.name, officeWorker: false };
  }
  return { role: pick(COMMUNITY_ROLES, i * 7.3 + 6), workplace: hub.city, officeWorker: false };
}

export function bioFor(hub: HubFileLite, name: string, age: number, role: string, workplace: string, i: number) {
  const trait = pick(TRAITS, i * 2.9 + 11);
  const hobby = pick(HOBBIES, i * 8.3 + 13);
  const hangouts = hub.places.filter(
    (p) => !['office', 'health', 'grocery', 'shop'].includes(p.kind),
  );
  const spot = pick(hangouts.length ? hangouts : hub.places, i * 9.1 + 17) ?? hub.places[0];
  const opener = pick(
    [
      `${name} is ${age} and has lived around ${hub.city} long enough to know the shortcuts.`,
      `${name}, ${age}, came to ${hub.city} for a job and stayed for the mornings.`,
      `${name} is ${age} and grew up a few streets over in ${hub.name}.`,
      `${name} moved to ${hub.name} at ${age} and never found a reason to leave.`,
    ],
    i * 1.3 + 19,
  );
  // `role` already names the workplace for place-based jobs (“barista at X”).
  const first = name.split(' ')[0];
  const work = role.includes(' at ')
    ? `By day ${first} is a ${role}.`
    : `By day ${first} is a ${role} around ${workplace}.`;
  const life = `They are ${trait}, spend their spare hours ${hobby}, and can usually be found near ${spot.name} on a slow afternoon.`;
  const local = `Ask them about ${hub.region} and you will get an opinion, a recommendation, and at least one story about the weather.`;
  let bio = `${opener} ${work} ${life} ${local}`;
  while (bio.length < 160) bio += ` ${local}`;
  return bio;
}
