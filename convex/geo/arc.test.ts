import { unknownNameTokens } from './names';
import { ARC_KINDS, ARC_STAGES, arcProgress, arcTitle, stageNameFor, isArcKind, templateBeat } from './arcVocab';

/**
 * B3 — Career & relationship arcs: pure vocabulary tests.
 *
 * The stage ladders drive pacing (one beat per chapter, four chapters per arc),
 * and the deterministic template beats are the LLM-busy fallback — they must
 * only ever interpolate real resident first names and real place names, so
 * nothing fabricated can reach a resident's storyline even offline.
 */
describe('B3 arc vocabulary', () => {
  test('every kind has a coherent 4-stage ladder', () => {
    for (const kind of ARC_KINDS) {
      expect(ARC_STAGES[kind].length).toBe(4);
      for (const stage of ARC_STAGES[kind]) expect(stage.length).toBeGreaterThan(3);
      expect(isArcKind(kind)).toBe(true);
      // Defensive stage clamping.
      expect(stageNameFor(kind, 99)).toBe(ARC_STAGES[kind][3]);
      expect(stageNameFor(kind, -1)).toBe(ARC_STAGES[kind][0]);
    }
    expect(isArcKind('bogus')).toBe(false);
    expect(stageNameFor('bogus', 1)).toBe(ARC_STAGES.career[1]);
  });

  test('progress maps stage index to 0–100 across the ladder', () => {
    expect(arcProgress(0, 4)).toBe(25);
    expect(arcProgress(1, 4)).toBe(50);
    expect(arcProgress(3, 4)).toBe(100);
  });

  test('deterministic titles only interpolate supplied first names', () => {
    const romance = arcTitle('romance', 'Lola', 'Ada');
    expect(romance).toContain('Lola');
    expect(romance).toContain('Ada');
    const rivalry = arcTitle('rivalry', 'Lola', 'Ada');
    expect(rivalry).toBe('Lola vs. Ada');
    const career = arcTitle('career', 'Lola', null);
    expect(career).toContain('Lola');
    expect(career).not.toContain('Ada');
    const family = arcTitle('family', 'Lola', 'Ada');
    expect(family).toContain('Lola');
  });

  test('template beats are grounded, stage-appropriate, and fabricate no names', () => {
    const people = ['Lola Payne', 'Ada Bailey'];
    const places = ['The Rhu'];
    for (const kind of ARC_KINDS) {
      for (let stage = 0; stage < 4; stage++) {
        const beat = templateBeat(kind, stage, 'Lola', kind === 'career' ? null : 'Ada', 'The Rhu');
        expect(beat.length).toBeGreaterThan(20);
        expect(beat).toContain('Lola');
        // Solo career beats never mention a partner.
        if (kind === 'career') expect(beat).not.toContain('Ada');
        // Every proper-noun token in the fallback beat is real.
        expect(unknownNameTokens(beat, { people, places })).toEqual([]);
      }
    }
    // Solo career beats still name the real workplace.
    const solo = templateBeat('career', 0, 'Lola', null, 'The Rhu');
    expect(solo).toContain('The Rhu');
  });
});
