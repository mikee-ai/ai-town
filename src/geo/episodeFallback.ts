import { shapeFor } from '../../convex/geo/lifeShapes';
import { isPerformanceHallName, townDate } from '../../convex/geo/geometry';
import type { ChannelEntry } from './types';

/**
 * C1 client helper - deterministic episode title & logline generator for every
 * channel-day across all 1,620 residents. Grounded strictly in real role, real
 * workplace / favorite place, canonical LifeShape, and day of week.
 */
type EpisodeChannelLike = Pick<ChannelEntry, 'idx' | 'archetype'> & {
  name?: string;
  role?: string;
  workplace?: string;
  favoritePlaceName?: string;
  homeName?: string;
};

const ARCHETYPE_TITLES: Record<string, string[]> = {
  early_craft: [
    'First Keys in the Door',
    'Before the Commute Hits {town}',
    'Warm Oven, Cold Sidewalk',
    'Seven Minutes Ahead of Sunrise',
    'Steam on the Front Glass',
    'The Six A.M. Regulars',
    'Flour on the Apron in {town}',
    'Open Sign Before Daylight',
  ],
  office_day: [
    'Two Screens & a Paper List',
    'Between the Morning Calls',
    'The Folder on the Corner Desk',
    'Lunch Rush on {place}',
    'Five Minutes Past Five in {town}',
    'Red Ink & Cold Coffee',
    'The Afternoon Follow-Up',
    'Quiet Corridor at Four',
  ],
  evening_service: [
    'Soundcheck & Streetlights',
    'The Rush After Seven',
    'Glassware Under Warm Lamps',
    'Last Call on {place}',
    'Counting Out After Midnight',
    'Second Wind in {town}',
    'When the Room Fills Up',
    'Keys Turned After One',
  ],
  community_roamer: [
    'Three Errands Across {town}',
    'Taking the Long Loop Back',
    'Everybody on the Sidewalk',
    'Ten Extra Minutes at {place}',
    'Bench Light in {town}',
    'Running Into Half the Block',
    'The Unhurried Hour',
    'Notes from the Corner Table',
  ],
};

const ROLE_TITLES: { test: RegExp; titles: string[] }[] = [
  {
    test: /venue attendant|stage|musician|sound|usher|box office/i,
    titles: [
      'Setlist Taped to the Monitor',
      'Wristbands & House Lights',
      'Soundcheck at {place}',
      'After the Encore Clears',
    ],
  },
  {
    test: /barista|roaster/i,
    titles: [
      'Twenty-Eight Second Extraction',
      'The Morning Line at {place}',
      'Ceramic Mugs by the Window',
      'Dialing In Before Seven',
    ],
  },
  {
    test: /baker|pastry/i,
    titles: [
      'First Bake Off the Stone',
      'Parchment Bags & Warm Crust',
      'Starter Jar on the Shelf',
      'Before the Case Empties',
    ],
  },
  {
    test: /bartender|mixolog|bar manager/i,
    titles: [
      'Heavy Glass on Oak',
      'Regulars at the Far Stool',
      'Rye Bottle on the Backbar',
      'Closing Tabs at {place}',
    ],
  },
  {
    test: /chef|cook|server|host/i,
    titles: [
      'Six Tickets on the Rail',
      'Candlelight at Booth Four',
      'Hot Plates Across the Pass',
      'After the Dinner Turn',
    ],
  },
  {
    test: /pharmacist|nurse|clinic|doctor|therapist/i,
    titles: [
      'Amber Vials & Quiet Questions',
      'The Five O’Clock Refill Line',
      'Double-Checked by Hand',
      'Steady Counter at {place}',
    ],
  },
  {
    test: /librarian|bookseller|archivist/i,
    titles: [
      'Returned Hardcovers on the Cart',
      'Quiet Stacks at {place}',
      'The Out-of-Print Request',
      'Margin Notes Under Oak Lamps',
    ],
  },
  {
    test: /teacher|professor|coach|tutor/i,
    titles: [
      'Chalk Dust on Row Three',
      'After the Afternoon Bell',
      'Red Pen & Spiral Binders',
      'The Lesson That Landed',
    ],
  },
  {
    test: /carpenter|mechanic|florist|grocer|butcher|shopkeeper|clerk/i,
    titles: [
      'Hands Busy Behind the Counter',
      'The Part That Actually Fits',
      'Fresh Crates Out Front',
      'Keeping the Ledger Straight',
    ],
  },
];

const DOW_FLAVOR: Record<string, string[]> = {
  Monday: ['Monday Reset in {town}', 'The Week’s First List'],
  Tuesday: ['Tuesday Regulars at {place}', 'Same Seats on Tuesday'],
  Wednesday: ['Midweek Turn in {town}', 'Wednesday Between Shifts'],
  Thursday: ['Thursday Before the Rush', 'One Day Short of Friday'],
  Friday: ['Friday Lights at {place}', 'Paycheck Night in {town}'],
  Saturday: ['Saturday Rounds Across {town}', 'No Alarm on Saturday'],
  Sunday: ['Slow Sunday in {town}', 'Sunday Porch & Quiet Streets'],
};

const SHAPE_EPISODE_TITLES: Record<string, string> = {
  returned: 'Back in {town} on Purpose',
  departing: 'Saved Searches & Second Thoughts',
  lifer: 'Forty Percent Built in {town}',
  carrying_a_number: 'Running Totals on the Back of an Envelope',
  mismatched_gift: 'After Hours at the Workbench',
  caretaker: 'One Uninterrupted Hour in {town}',
  last_of_it: 'Since Ninety-Four on {place}',
  newcomer: 'Fourteen Months In',
  cold_war: 'Taking the Long Way Around {place}',
  invisible_engine: 'The List Nobody Else Sees',
  restart_at_fifty: 'Written Down Step by Step',
  actually_fine: 'The Good Hour in {town}',
};

export function fallbackEpisodeTitle(hubName: string, c: EpisodeChannelLike, day: number): string {
  const role = c.role ?? '';
  const rawWp = c.workplace && c.workplace !== hubName ? c.workplace : '';
  const wp = rawWp || c.favoritePlaceName || hubName;
  const dow = townDate(day).label;
  const shape = shapeFor(c.idx);

  const pool: string[] = [];
  for (const rt of ROLE_TITLES) {
    if (rt.test.test(role) || (rt.test === ROLE_TITLES[0].test && isPerformanceHallName(wp))) {
      pool.push(...rt.titles);
    }
  }
  pool.push(...(ARCHETYPE_TITLES[c.archetype ?? ''] ?? ARCHETYPE_TITLES.community_roamer));
  pool.push(...(DOW_FLAVOR[dow] ?? []));
  pool.push(
    `What ${c.name ? c.name.split(' ')[0] : 'Everyone'} Leaves Unsaid`,
    SHAPE_EPISODE_TITLES[shape.id] ?? 'The Good Hour in {town}',
  );

  const pickIdx = (((c.idx * 37 + day * 19 + wp.length * 7) % pool.length) + pool.length) % pool.length;
  return pool[pickIdx].replace(/\{town\}/g, hubName).replace(/\{place\}/g, wp);
}

export function fallbackEpisodeSubtitle(hubName: string, c: EpisodeChannelLike, day: number): string {
  const firstName = c.name ? c.name.split(' ')[0] : 'A local';
  const roleShort = (c.role ?? 'resident').split(' at ')[0];
  const rawWp = c.workplace && c.workplace !== hubName ? c.workplace : '';
  const wp = rawWp || c.favoritePlaceName || hubName;
  const fav = c.favoritePlaceName && c.favoritePlaceName !== wp ? c.favoritePlaceName : null;
  const street = c.homeName ? c.homeName.split('·')[0].trim() : hubName;
  const dow = townDate(day).label;
  const shape = shapeFor(c.idx);
  const unfinishedClean = shape.unfinished.replace(/,?\s*at home$/i, '');

  const templates = [
    `${firstName} balances ${dow} ${roleShort} hours around ${wp}${fav ? ` with a stop past ${fav}` : ''}, while ${unfinishedClean} waits back on ${street}.`,
    `On ${dow} in ${hubName}, ${firstName} works through the rhythm around ${wp}${fav ? ` and swings by ${fav}` : ''}, keeping ${shape.want} quietly in view.`,
    `${firstName} moves between ${wp}${fav ? ` and ${fav}` : ` and ${street}`} on ${dow}, handling the day's list with ${unfinishedClean} still waiting back on ${street}.`,
    `Across ${dow} in ${hubName}, ${firstName} keeps hands busy around ${wp}${fav ? ` and ${fav}` : ''} without saying a word about ${unfinishedClean}.`,
  ];
  const pickIdx = (((c.idx * 23 + day * 11) % templates.length) + templates.length) % templates.length;
  return templates[pickIdx];
}

/** Stable per-tab viewer session id (C2) - one tab = one session. */
export function viewerSessionId(): string {
  try {
    let id = sessionStorage.getItem('aitown_viewer_session');
    if (!id) {
      id =
        typeof crypto !== 'undefined' && 'randomUUID' in crypto
          ? crypto.randomUUID()
          : `s-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      sessionStorage.setItem('aitown_viewer_session', id);
    }
    return id;
  } catch {
    return `s-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

/** D1 - server-assigned viewer alias, persisted client-side. */
export function storedViewerHandle(): string | undefined {
  try {
    return localStorage.getItem('aitown_viewer_handle') ?? undefined;
  } catch {
    return undefined;
  }
}

export function saveViewerHandle(handle: string) {
  try {
    localStorage.setItem('aitown_viewer_handle', handle);
  } catch {
    /* ignore */
  }
}
