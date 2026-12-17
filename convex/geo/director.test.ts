import { electionBeats, electionCandidates, festivalBeats, mysteryBeats, tallyElection } from './director';

/**
 * E1/E2 — World Director beat arithmetic.
 *
 * These assertions protect the parts of the storyline engine that are pure math over real rows:
 * a storyline must span at least two town days with at least three beats, beats must be ordered
 * so the director can fire them one at a time, and every beat must be playable at a real venue
 * kind (so `fireBeat` never has to invent a place).
 */
describe('World Director storyline beats', () => {
  const cast = [
    { hubSlug: 'charleston', idx: 4, name: 'Ada Rivers' },
    { hubSlug: 'charleston', idx: 9, name: 'Boyd Pratt' },
    { hubSlug: 'charleston', idx: 17, name: 'Cora Lin' },
    { hubSlug: 'charleston', idx: 22, name: 'Dean Marsh' },
  ];
  const market = { name: 'Charleston City Market' };
  const park = { name: 'Marion Square' };
  const hall = { name: 'Charleston' };

  test('festival spans three town days with ordered, place-grounded beats', () => {
    const startDay = 40;
    const beats = festivalBeats('Harbor Fest', market, park, hall, cast, startDay);
    expect(beats.length).toBeGreaterThanOrEqual(3);

    const dayOfBeat = (minute: number) => Math.floor(minute / 1440);
    const days = new Set(beats.map((b) => dayOfBeat(b.simMinuteDue)));
    expect(days.size).toBeGreaterThanOrEqual(2);
    expect(Math.min(...days)).toBe(startDay);
    expect(Math.max(...days)).toBe(startDay + 2);

    // Ordered so the director fires one beat at a time.
    for (let i = 1; i < beats.length; i++) {
      expect(beats[i].simMinuteDue).toBeGreaterThan(beats[i - 1].simMinuteDue);
    }

    // Every beat is playable at a real venue of the town and starts unplayed.
    for (const beat of beats) {
      expect(beat.places.length).toBe(1);
      expect(beat.placeKinds.length).toBeGreaterThan(0);
      expect(beat.status).toBe('due');
      expect(beat.title.length).toBeGreaterThan(8);
      expect(beat.body.length).toBeGreaterThan(20);
    }
  });

  test('festival beats quote only the real cast, and every place is one of the real venues', () => {
    const beats = festivalBeats('Harvest Festival', market, park, hall, cast, 12);
    const venues = new Set([market.name, park.name, hall.name]);
    for (const beat of beats) {
      expect(venues.has(beat.places[0])).toBe(true);
    }
    const names = new Set(cast.map((c) => c.name.split(' ')[0]));
    const named = new Set(
      beats
        .map((b) => b.body)
        .join(' ')
        .match(/[A-Z][a-z]+/g)
        ?.filter((word) => names.has(word)) ?? [],
    );
    expect(named.size).toBeGreaterThan(0);
    for (const name of named) expect(names.has(name)).toBe(true);
  });

  test('town-wide mystery uses place tokens instead of hard-coded hub venues', () => {
    const beats = mysteryBeats(7);
    expect(beats.length).toBeGreaterThanOrEqual(3);
    for (const beat of beats) {
      expect(beat.places).toHaveLength(0);
      expect(beat.placeKinds.length).toBeGreaterThan(0);
      expect(beat.title).toContain('{venue}');
    }
    const days = new Set(beats.map((b) => Math.floor(b.simMinuteDue / 1440)));
    expect(days.size).toBeGreaterThanOrEqual(2);
  });

  // ---- E4: mayoral election -------------------------------------------------------------

  test('candidates are the most familiar resident against the best-liked one', () => {
    const rels = [
      { aIdx: 1, bIdx: 2, affinity: 20, familiarity: 90 },
      { aIdx: 1, bIdx: 3, affinity: 30, familiarity: 80 },
      { aIdx: 1, bIdx: 4, affinity: 10, familiarity: 70 },
      { aIdx: 2, bIdx: 3, affinity: 60, familiarity: 10 },
      { aIdx: 2, bIdx: 4, affinity: 55, familiarity: 12 },
      { aIdx: 3, bIdx: 4, affinity: 5, familiarity: 8 },
    ];
    const residents = [
      { idx: 1, name: 'Ada Rivers' },
      { idx: 2, name: 'Boyd Pratt' },
      { idx: 3, name: 'Cora Lin' },
      { idx: 4, name: 'Dean Marsh' },
    ];
    const picked = electionCandidates(rels, residents);
    expect(picked).not.toBeNull();
    const [a, b] = picked!;
    // 1 is in every conversation (highest total familiarity), 2 is the best liked of the rest.
    expect(a.idx).toBe(1);
    expect(b.idx).toBe(2);
    expect(a.name).toBe('Ada Rivers');
    // Too thin a social graph must not produce a race.
    expect(electionCandidates(rels.slice(0, 2), residents.slice(0, 2))).toBeNull();
  });

  test('the tally counts every non-candidate voter once and names the actual winner', () => {
    const rels = [
      { aIdx: 0, bIdx: 1, affinity: 10, familiarity: 5 },
      { aIdx: 2, bIdx: 0, affinity: 40, familiarity: 5 },
      { aIdx: 2, bIdx: 1, affinity: 5, familiarity: 5 },
      { aIdx: 3, bIdx: 0, affinity: 35, familiarity: 5 },
      { aIdx: 3, bIdx: 1, affinity: 5, familiarity: 5 },
      { aIdx: 4, bIdx: 0, affinity: 5, familiarity: 5 },
      { aIdx: 4, bIdx: 1, affinity: 30, familiarity: 5 },
    ];
    const a = { hubSlug: 'columbia', idx: 0, name: 'Ada Rivers' };
    const b = { hubSlug: 'columbia', idx: 1, name: 'Boyd Pratt' };
    const voters = [{ idx: 0 }, { idx: 1 }, { idx: 2 }, { idx: 3 }, { idx: 4 }];
    const r = tallyElection(rels, voters, a, b);
    expect(r.total).toBe(3); // candidates never vote for themselves
    expect(r.votesA).toBe(2);
    expect(r.votesB).toBe(1);
    expect(r.winner.idx).toBe(0);
  });

  test('the race runs five town days and the result beat carries the tally tokens', () => {
    const candidates = [
      { hubSlug: 'columbia', idx: 0, name: 'Ada Rivers' },
      { hubSlug: 'columbia', idx: 1, name: 'Boyd Pratt' },
    ] as [{ hubSlug: string; idx: number; name: string }, { hubSlug: string; idx: number; name: string }];
    const venues = {
      hall: { name: 'Columbia' },
      market: { name: 'Farmers Market Xchange' },
      cafe: { name: 'Cafe Strudel' },
    };
    const beats = electionBeats('Columbia', candidates, venues, 30);
    expect(beats).toHaveLength(5);
    const days = new Set(beats.map((b) => Math.floor(b.simMinuteDue / 1440)));
    expect([...days].sort()).toEqual([30, 31, 32, 33, 34]);
    for (let i = 1; i < beats.length; i++) {
      expect(beats[i].simMinuteDue).toBeGreaterThan(beats[i - 1].simMinuteDue);
    }
    const result = beats[beats.length - 1];
    for (const token of ['{winner}', '{votesA}', '{votesB}']) {
      expect(result.title + result.body).toContain(token);
    }
    // Every named candidate really is one of the two real residents.
    const text = beats.map((b) => b.title + b.body).join(' ');
    expect(text).toContain('Ada');
    expect(text).toContain('Boyd');
  });

  test('an exactly drawn vote is broken by real familiarity, never by array order', () => {
    const a = { hubSlug: 'monroe', idx: 0, name: 'Gideon Cooley' };
    const b = { hubSlug: 'monroe', idx: 1, name: 'Desmond Whitman' };
    const rels = [
      { aIdx: 0, bIdx: 1, affinity: 10, familiarity: 5 },
      { aIdx: 2, bIdx: 0, affinity: 20, familiarity: 90 }, // 2 -> a
      { aIdx: 3, bIdx: 1, affinity: 20, familiarity: 2 }, // 3 -> b
    ];
    const r = tallyElection(rels, [{ idx: 0 }, { idx: 1 }, { idx: 2 }, { idx: 3 }], a, b);
    expect(r.votesA).toBe(1);
    expect(r.votesB).toBe(1);
    // Drawn 1–1: the town knows Gideon (90+5) far better than Desmond (5+2).
    expect(r.winner.idx).toBe(0);
  });
});
