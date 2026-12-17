import hubData from '../../../data/geo/hubs.json';
import {
  baselineVitals,
  computeHomePhase,
  dayScheduleFor,
  statusAt,
} from '../../../convex/geo/geometry';
import { buildHome, buildRichSchedules, classifyArchetype } from '../../../convex/geo/schedules';
import { unknownNameTokens } from '../../../convex/geo/names';
import { arcTitle, ARC_KINDS, templateBeat } from '../../../convex/geo/arcVocab';
import { resolveCharacterStory } from '../characterStories';
import { fallbackEpisodeSubtitle, fallbackEpisodeTitle } from '../episodeFallback';
import { buildScene3D } from '../stage3d/scenes';
import { resolveSceneActors } from '../stage3d/behavior';

const ALL_VENUE_KINDS = [
  'bar',
  'cafe',
  'bakery',
  'restaurant',
  'office',
  'health',
  'library',
  'bookstore',
  'museum',
  'culture',
  'gym',
  'school',
  'church',
  'hotel',
  'community',
  'shop',
  'market',
  'grocery',
  'park',
  'attraction',
] as const;

const BANNED_CLICHES = [
  /spending time at/i,
  /checking out what['’]s new around/i,
  /not gonna lie/i,
  /i hear you/i,
  /that sounds hard/i,
  /happily ever after/i,
  /for the last time/i,
  /never again/i,
  /lorem ipsum/i,
];

describe('Character Stories & Full-Day Human Routines Upgrade', () => {
  const hubs = (hubData as { hubs: any[] }).hubs;
  const asheville = hubs.find((h) => h.slug === 'asheville')!;
  const charleston = hubs.find((h) => h.slug === 'charleston')!;

  function makeHubRoster(hub: any, count = 24) {
    const roles = [
      'venue attendant',
      'barista',
      'pharmacist',
      'line cook',
      'librarian',
      'bartender',
      'carpenter',
      'elementary teacher',
      'florist',
      'paralegal',
      'fitness coach',
      'bookseller',
    ];
    const firstNames = [
      'Gabriel', 'Maya', 'Eli', 'Nora', 'Caleb', 'Tessa',
      'Hollis', 'June', 'Wyatt', 'Selma', 'Owen', 'Clara',
      'Miles', 'Iris', 'Jonah', 'opal', 'Reed', 'Vera',
      'Silas', 'Maeve', 'Cole', 'Ada', 'Walker', 'Yara',
    ];
    const lastNames = [
      'Creed', 'Lin', 'Vance', 'Mercer', 'Moss', 'Boone',
      'Bostic', 'alloway', 'Reep', 'Tuggle', 'Kerr', 'Pruitt',
      'Gentry', 'Stroud', 'Byrd', 'Cates', 'Holcombe', 'deal',
      'McCall', 'Rhyne', ' Setzer', 'Bailey', ' Tate', 'Greer',
    ];
    return Array.from({ length: count }, (_, idx) => {
      const roleBase = roles[idx % roles.length];
      const place = hub.places[idx % hub.places.length];
      const archetype = classifyArchetype(roleBase, [], idx);
      const home = buildHome(hub, idx);
      const sched = buildRichSchedules(hub, idx, archetype, roleBase, place.name, home.homeName);
      const fn = firstNames[idx % firstNames.length].trim();
      const ln = lastNames[idx % lastNames.length].trim();
      const capFn = fn.charAt(0).toUpperCase() + fn.slice(1);
      const capLn = ln.charAt(0).toUpperCase() + ln.slice(1);
      return {
        _id: `${hub.slug}-${idx}`,
        channelNumber: idx + 1,
        hubSlug: hub.slug,
        hubName: hub.name,
        city: hub.city,
        state: hub.state,
        idx,
        name: `${capFn} ${capLn}`,
        age: 24 + ((idx * 7) % 44),
        role: `${roleBase} at ${place.name}`,
        workplace: place.name,
        archetype,
        traits: idx % 2 === 0 ? ['observant', 'steady'] : ['warm', 'early riser'],
        bio: `${capFn} works as a ${roleBase} around ${place.name} in ${hub.name}.`,
        householdNote: `Lives along ${home.homeName.split('·')[0].trim()}.`,
        currentGoal:
          idx % 3 === 0
            ? `Finish a personal project outside of ${place.name}`
            : idx % 3 === 1
              ? `Become a regular at ${sched.favoritePlace.name}`
              : 'Save up for a trip along the Carolina coast',
        favoritePlaceName: sched.favoritePlace.name,
        color: '#d8ff3e',
        avatar: capFn.slice(0, 2).toUpperCase(),
        homeLat: home.homeLat,
        homeLng: home.homeLng,
        homeName: home.homeName,
        day: sched.day,
        weekendDay: sched.weekendDay,
      };
    });
  }

  test('concert & comedy performance halls never emit art-museum sculpture text and evolve across shift phases', () => {
    const gabriel = {
      idx: 8,
      name: 'Gabriel Creed',
      role: 'venue attendant at The Orange Peel',
      workplace: 'The Orange Peel',
      archetype: 'evening_service',
      homeName: '44 Biltmore Ave · Downtown',
    };

    const preDoors = baselineVitals(
      gabriel,
      {
        state: 'at',
        placeName: 'The Orange Peel',
        placeId: 'op-1',
        kind: 'culture',
        since: 960,
        until: 1410,
        activity: 'working shift',
      },
      990, // 4:30 PM soundcheck / pre-doors
      { tempF: 44, condition: 'Clear', isRaining: false },
    );
    const mainSet = baselineVitals(
      gabriel,
      {
        state: 'at',
        placeName: 'The Orange Peel',
        placeId: 'op-1',
        kind: 'culture',
        since: 960,
        until: 1410,
        activity: 'working shift',
      },
      1240, // 8:40 PM live show
      { tempF: 38, condition: 'Clear', isRaining: false },
    );
    const loadOut = baselineVitals(
      gabriel,
      {
        state: 'at',
        placeName: 'The Orange Peel',
        placeId: 'op-1',
        kind: 'culture',
        since: 960,
        until: 1410,
        activity: 'working shift',
      },
      1395, // 11:15 PM encore / closeout
      { tempF: 36, condition: 'Clear', isRaining: false },
    );

    for (const v of [preDoors, mainSet, loadOut]) {
      expect(`${v.activity} ${v.thought}`).not.toMatch(/bronze knot|sculpture|exhibit condition|gallery wall/i);
      expect(`${v.activity} ${v.thought}`).toMatch(
        /stage|soundcheck|setlist|wristband|door|crowd|band|encore|amp|monitor|mic|show|floor|cable|merch|house light/i,
      );
    }
    // Shift progression: pre-doors, peak set, and load-out are distinct micro-activities!
    expect(new Set([preDoors.activity, mainSet.activity, loadOut.activity]).size).toBeGreaterThanOrEqual(2);

    // Concert patron also watches the show instead of generic museum or "spending time at" text
    const concertPatron = baselineVitals(
      { idx: 14, name: 'Maya Lin', role: 'florist at Flora', workplace: 'Flora', homeName: '18 Haywood Rd' },
      {
        state: 'at',
        placeName: 'The Orange Peel',
        placeId: 'op-1',
        kind: 'culture',
        since: 1200,
        until: 1360,
        activity: 'out at a show',
      },
      1260,
      { tempF: 38, condition: 'Clear', isRaining: false },
    );
    expect(concertPatron.activity).not.toMatch(/spending time at|sculpture|bronze/i);
    expect(`${concertPatron.activity} ${concertPatron.thought}`).toMatch(
      /stage|set|song|band|opener|crowd|guitar|drum|encore|merch|wristband|rail|sound/i,
    );
  });

  test('all 20 venue kinds produce concrete worker & patron activities across arrival, mid-stay, and wrap-up with zero generic fallbacks', () => {
    for (const kind of ALL_VENUE_KINDS) {
      const placeName = kind === 'culture' ? 'Carolina Stage Hall' : `Downtown ${kind.charAt(0).toUpperCase() + kind.slice(1)}`;
      const patron = {
        idx: 19,
        name: 'Nora Mercer',
        role: 'paralegal at County Chambers',
        workplace: 'County Chambers',
        homeName: '212 Chestnut St · Historic District',
        traits: ['curious', 'steady'],
      };
      const early = baselineVitals(
        patron,
        { state: 'at', placeName, placeId: `p-${kind}`, kind, since: 600, until: 720 },
        606,
        { tempF: 61, condition: 'Partly cloudy', isRaining: false },
      );
      const mid = baselineVitals(
        patron,
        { state: 'at', placeName, placeId: `p-${kind}`, kind, since: 600, until: 720 },
        660,
        { tempF: 61, condition: 'Partly cloudy', isRaining: false },
      );
      const late = baselineVitals(
        patron,
        { state: 'at', placeName, placeId: `p-${kind}`, kind, since: 600, until: 720 },
        714,
        { tempF: 61, condition: 'Partly cloudy', isRaining: false },
      );

      for (const snap of [early, mid, late]) {
        expect(snap.activity.length).toBeGreaterThan(14);
        expect(snap.thought.length).toBeGreaterThan(12);
        for (const rx of BANNED_CLICHES) {
          expect(snap.activity).not.toMatch(rx);
          expect(snap.thought).not.toMatch(rx);
        }
      }
      // Across arrival -> mid -> wrap-up, the patron progresses through at least 2 distinct micro-actions
      expect(new Set([early.activity, mid.activity, late.activity]).size).toBeGreaterThanOrEqual(2);
    }
  });

  test('3 AM night population & 7-day weekly rhythm make every night and weekday distinct', () => {
    const roster = makeHubRoster(asheville, 24);

    // 1. Insomniac slot (idx = 4 -> nightDuty slot 4: awake 00:40..04:28 at home)
    const insomniac = roster[4];
    const phase2am = computeHomePhase(insomniac, 140);
    expect(phase2am).toBe('night_awake');
    const insomVitals = baselineVitals(
      insomniac,
      { state: 'home', placeName: insomniac.homeName },
      140,
      { tempF: 41, condition: 'Clear', isRaining: false },
    );
    expect(insomVitals.mood.toLowerCase()).not.toBe('asleep');
    expect(insomVitals.activity.toLowerCase()).not.toMatch(/fast asleep|duvet/);
    expect(insomVitals.activity.toLowerCase()).toMatch(/kitchen|light|phone|table|awake|bottle|chair/);

    // Standard sleeper (idx = 10 -> no night duty) is still deeply asleep at 2:20 AM
    const sleeper = roster[10];
    expect(computeHomePhase(sleeper, 140)).toBe('deep_sleep');

    // 3D behavior puts night_awake resident awake in dim bedside lighting rather than unconscious in bed
    const homeScene = buildScene3D({ kind: 'home', hubSlug: 'asheville', residentIdx: 4, daylight: 0, isRaining: false });
    const insomActors = resolveSceneActors(
      { scene: homeScene, placeTitle: insomniac.homeName, minOfDay: 140, t: 4.0, reduceMotion: false, crowdAllowed: false, isRaining: false },
      [
        {
          idx: 4,
          channelNumber: 5,
          name: insomniac.name,
          color: insomniac.color,
          pose: 'idle',
          isMain: true,
          incidental: false,
          role: insomniac.role,
          archetype: insomniac.archetype,
        },
      ],
    );
    expect(insomActors[0].sleeping).toBe(false);
    expect(insomActors[0].roomLighting).toBe('bedside');

    // 2. 7-day weekly rhythm: Monday (day 7), Tuesday (day 8), Friday (day 11), Saturday (day 12), Sunday (day 13)
    const target = roster[9];
    const mon = dayScheduleFor(target, 7);
    const tue = dayScheduleFor(target, 8);
    const fri = dayScheduleFor(target, 11);
    const sat = dayScheduleFor(target, 12);
    const sun = dayScheduleFor(target, 13);

    expect(JSON.stringify(mon)).not.toEqual(JSON.stringify(tue));
    expect(JSON.stringify(mon)).not.toEqual(JSON.stringify(fri));
    expect(JSON.stringify(sat)).not.toEqual(JSON.stringify(sun));

    // Every stop in every day of the week must strictly reference real hub places or the resident's real home
    const allowedPlaces = new Set([target.homeName, ...asheville.places.map((p: any) => p.name)]);
    for (const sched of [mon, tue, fri, sat, sun]) {
      expect(sched.length).toBeGreaterThanOrEqual(3);
      for (const s of sched) {
        expect(allowedPlaces.has(s.placeName)).toBe(true);
        expect(s.depart).toBeGreaterThan(s.arrive);
      }
    }
  });

  test('resolveCharacterStory gives every resident an evolving multi-chapter story, real co-stars, episode logline, and full-day chapters with zero invented names', () => {
    for (const hub of [asheville, charleston]) {
      const roster = makeHubRoster(hub, 18);
      const knownPeople = roster.map((r) => r.name);
      const knownPlaces = [
        ...hub.places.map((p: any) => p.name),
        ...roster.map((r) => r.homeName),
        ...roster.map((r) => r.homeName.split('·')[0].trim()),
      ];
      const knownLabels = [hub.name, hub.city, hub.state, hub.region];

      const titlesSeen = new Set<string>();
      const goalsSeen = new Set<string>();

      for (const res of roster) {
        const st = statusAt(res as never, 14 * 60 + 20, 11); // Friday 2:20 PM
        const story = resolveCharacterStory({
          resident: res as any,
          neighbors: roster as any,
          hubPlaces: hub.places,
          day: 11,
          nowMin: 14 * 60 + 20,
          status: st,
          weather: { tempF: 58, condition: 'Clear', isRaining: false },
          liveEpisode: { day: 11, title: `Around ${hub.name} on Foot` },
        });

        expect(story.lifeShape.label.length).toBeGreaterThan(5);
        expect(story.lifeShape.fourStories.length).toBe(4);
        expect(story.groundedGoal).not.toBe('Save up for a trip along the Carolina coast');
        expect(story.groundedGoal).not.toMatch(/^Finish a personal project outside of /i);
        expect(story.groundedGoal).not.toMatch(/^Become a regular at /i);
        expect(story.episode.title).not.toBe(`Around ${hub.name} on Foot`);
        goalsSeen.add(story.groundedGoal);

        // Primary & subplot arcs are always populated, 4 chapters, zero banned cliches
        expect(story.primaryArc.title.length).toBeGreaterThan(6);
        expect(story.primaryArc.totalStages).toBe(4);
        expect(story.primaryArc.latestBeat.length).toBeGreaterThan(20);
        expect(story.subplotArc.title.length).toBeGreaterThan(6);

        // Episode title + logline
        expect(story.episode.title.length).toBeGreaterThan(5);
        expect(story.episode.subtitle.length).toBeGreaterThan(18);
        titlesSeen.add(story.episode.title);

        // Day chapters cover dawn through night and mark current chapter accurately
        expect(story.dayChapters.length).toBeGreaterThanOrEqual(4);
        expect(story.dayChapters.some((ch: { isCurrent: boolean }) => ch.isCurrent)).toBe(true);

        // Ambient journal notes exist for unwatched channels and use real places
        expect(story.ambientJournal.length).toBeGreaterThanOrEqual(2);

        // Co-stars in arcs and crossingPaths must ONLY be real neighbors from the same hub
        if (story.primaryArc.partner) {
          expect(roster.some((n) => n.channelNumber === story.primaryArc.partner!.channelNumber)).toBe(true);
        }
        for (const ch of story.dayChapters) {
          for (const cp of ch.crossingPaths) {
            expect(roster.some((n) => n.channelNumber === cp.channelNumber && n.idx !== res.idx)).toBe(true);
          }
        }

        // Strict canon check: no banned finale/AI cliches anywhere in story output
        const proseBlob = [
          story.groundedGoal,
          story.primaryArc.title,
          story.primaryArc.latestBeat,
          story.subplotArc.title,
          story.subplotArc.latestBeat,
          story.episode.title,
          story.episode.subtitle,
          ...story.dayChapters.map((c: { headline: string; narrative: string }) => `${c.headline} ${c.narrative}`),
          ...story.ambientJournal.map((j: { text: string }) => j.text),
        ].join(' | ');
        for (const rx of BANNED_CLICHES) {
          expect(proseBlob).not.toMatch(rx);
        }

        // Validate primaryArc & subplotArc beats fabricate zero unknown person/place names
        expect(
          unknownNameTokens(story.primaryArc.latestBeat, {
            people: knownPeople,
            places: knownPlaces,
            labels: knownLabels,
          }),
        ).toEqual([]);
      }

      // Rich diversity across the 18-channel sample (no 5-string recycling!)
      expect(titlesSeen.size).toBeGreaterThanOrEqual(12);
      expect(goalsSeen.size).toBeGreaterThanOrEqual(12);
    }
  });

  test('episodeFallback & arcVocab provide rich seeded variety while preserving exact 3-arg defaults', () => {
    expect(arcTitle('rivalry', 'Lola', 'Ada')).toBe('Lola vs. Ada');
    const seededTitles = new Set<string>();
    for (let s = 0; s < 12; s++) {
      for (const k of ARC_KINDS) {
        seededTitles.add(arcTitle(k, 'Lola', k === 'career' ? null : 'Ada', s));
        const beat = templateBeat(k, s % 4, 'Lola', k === 'career' ? null : 'Ada', 'The Rhu');
        expect(unknownNameTokens(beat, { people: ['Lola Payne', 'Ada Bailey'], places: ['The Rhu'] })).toEqual([]);
      }
    }
    expect(seededTitles.size).toBeGreaterThan(20);

    const chSample = {
      idx: 8,
      name: 'Gabriel Creed',
      role: 'venue attendant at The Orange Peel',
      workplace: 'The Orange Peel',
      archetype: 'evening_service',
      favoritePlaceName: 'High Five Coffee',
    };
    const ep1 = fallbackEpisodeTitle('Asheville', chSample as any, 1);
    const ep2 = fallbackEpisodeTitle('Asheville', chSample as any, 2);
    const sub1 = fallbackEpisodeSubtitle('Asheville', chSample as any, 1);
    expect(ep1).not.toBe(ep2);
    expect(sub1.length).toBeGreaterThan(15);
  });
});
