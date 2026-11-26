import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import url from 'url';

/**
 * CN1 — canon linter gates. The CLI runs over fixtures (never prod); each bible
 * rule must fire on a deliberately bad fixture and stay silent on the clean one.
 */
const SCRIPT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), 'canon-lint.mjs');

const run = (fixturePaths: string[], extraArgs: string[] = []) =>
  spawnSync('node', [SCRIPT, ...fixturePaths, ...extraArgs], {
    encoding: 'utf8',
    env: { ...process.env },
  });

const cleanFixture = path.resolve(
  path.dirname(url.fileURLToPath(import.meta.url)),
  'canon-fixtures/2026-11-27-charleston-clean.json',
);

const badFixture = (dir: string) => {
  const file = path.join(dir, 'bad-fixture.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      name: 'bad-fixture',
      windowMinutes: 1440,
      hubs: [{ slug: 'charleston', people: ['Ada Rivers', 'Boyd Pratt'] }],
      feedPosts: [
        // R1: invented venue, R2: invented author.
        {
          id: 'fp-bad-1',
          hubSlug: 'charleston',
          kind: 'post',
          authorName: 'Reginald Ashcroft',
          placeName: 'Harborlight Pier',
          text: 'Strolling the new boardwalk over at Harborlight Pier this evening.',
          simMinute: 700,
        },
        // R4: diary at 11am (outside the 21:00–02:00 window).
        {
          id: 'fp-bad-2',
          hubSlug: 'charleston',
          kind: 'diary',
          authorName: 'Ada Rivers',
          placeName: 'Charleston',
          text: 'Journaling over coffee.',
          simMinute: 660,
        },
        // R4: 1 post per 48h — two more posts in one day from the same hub breaches budget.
        {
          id: 'fp-bad-3',
          hubSlug: 'charleston',
          kind: 'post',
          authorName: 'Boyd Pratt',
          placeName: 'Charleston',
          text: 'Second thought of the day about the roof tap.',
          simMinute: 800,
        },
        {
          id: 'fp-bad-4',
          hubSlug: 'charleston',
          kind: 'post',
          authorName: 'Ada Rivers',
          placeName: 'Charleston',
          text: 'Third post today, which the contract forbids.',
          simMinute: 820,
        },
      ],
      geoChats: [
        // R2: transcript speaker is nobody.
        {
          id: 'gc-bad-1',
          hubSlug: 'charleston',
          kind: 'pair',
          names: ['Ada Rivers', 'Vernon Pike'],
          placeName: 'Charleston',
          simMinute: 900,
          transcript: [
            { speaker: 'Ada Rivers', text: 'Hello there.' },
            { speaker: 'Vernon Pike', text: 'First time down here.' },
          ],
        },
      ],
      geoStorylines: [
        // R3: finale phrases in beat text.
        {
          id: 'gs-bad-1',
          hubSlug: 'charleston',
          title: 'Wrapped up tight',
          beats: [
            {
              id: 'b1',
              title: 'The last stall finally closes',
              body: 'And they all lived happily ever after at the City Market.',
              placeName: 'Charleston City Market',
              status: 'due',
              simMinuteDue: 950,
            },
          ],
        },
      ],
      geoArcs: [],
    }),
  );
  return file;
};

describe('canon-lint (CN1)', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'canon-lint-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('clean fixture passes with exit 0 and a clean report', () => {
    const r = run([cleanFixture]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/0 violation\(s\)/);
    expect(r.stdout).toMatch(/clean ✅/);
  });

  test('default fixtures dir runs clean', () => {
    const r = run([]);
    expect(r.status).toBe(0);
  });

  test('deliberately bad fixture fails with a readable report naming each rule', () => {
    const bad = badFixture(tmp);
    const r = run([bad]);
    expect(r.status).toBe(1);
    const out = r.stdout;

    // R1 — invented place, in the venue field and in text.
    expect(out).toContain('R1-places');
    expect(out).toContain('Harborlight Pier');
    // R2 — invented speaker/author.
    expect(out).toContain('R2-speakers');
    expect(out).toContain('Reginald Ashcroft');
    expect(out).toContain('Vernon Pike');
    // R3 — finale phrases in beat text.
    expect(out).toContain('R3-no-finale');
    expect(out).toContain('happily ever after');
    // R4 — diary outside the night window, and over-budget post volume.
    expect(out).toContain('R4-silence');
    expect(out).toMatch(/outside the 21:00–02:00 window/);
    expect(out).toMatch(/post count 3 exceeds contract budget/);
    // R5 — first-person spouse declaration with no arc row.
    const r5 = run([
      cleanFixture,
      '--hubs',
      path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..', 'data', 'geo', 'hubs.json'),
    ]);
    expect(r5.status).toBe(0);

    const spouse = path.join(tmp, 'spouse.json');
    const clean = JSON.parse(fs.readFileSync(cleanFixture, 'utf8'));
    fs.writeFileSync(
      spouse,
      JSON.stringify({
        ...clean,
        feedPosts: [
          ...clean.feedPosts,
          {
            id: 'fp-bad-5',
            hubSlug: 'charleston',
            kind: 'post',
            authorName: 'Boyd Pratt',
            placeName: 'Charleston',
            text: 'My husband fixed the fence this morning, which is more than I managed.',
            simMinute: 1000,
          },
        ],
        geoArcs: [],
      }),
    );
    const r6 = run([spouse]);
    expect(r6.status).toBe(1);
    expect(r6.stdout).toContain('R5-relationship');
    expect(r6.stdout).toContain('no geoArcs row');
  });

  test('arc row satisfies the relationship rule — same text passes', () => {
    const clean = JSON.parse(fs.readFileSync(cleanFixture, 'utf8'));
    const ok = path.join(tmp, 'spouse-with-arc.json');
    fs.writeFileSync(
      ok,
      JSON.stringify({
        ...clean,
        feedPosts: [
          ...clean.feedPosts,
          {
            id: 'fp-ok-5',
            hubSlug: 'charleston',
            kind: 'post',
            authorName: 'Cora Lin',
            placeName: 'Sweetwater Cafe',
            text: 'Reading the paper at Sweetwater with my husband, who lost the argument about the fountain tarp.',
            simMinute: 640,
          },
        ],
        geoArcs: [
          ...clean.geoArcs,
          {
            id: 'ga-spouse',
            hubSlug: 'charleston',
            principalName: 'Cora Lin',
            partnerName: 'Ray Hollis',
            kind: 'romance',
            status: 'active',
          },
        ],
      }),
    );
    const r = run([ok]);
    expect(r.status).toBe(0);
  });

  test('--report writes the markdown file', () => {
    const report = path.join(tmp, 'report.md');
    const r = run([cleanFixture], ['--report', report]);
    expect(r.status).toBe(0);
    expect(fs.existsSync(report)).toBe(true);
    expect(fs.readFileSync(report, 'utf8')).toMatch(/canon lint report/i);
  });

  test('invalid JSON fixture exits 1 with a parse violation', () => {
    const junk = path.join(tmp, 'junk.json');
    fs.writeFileSync(junk, '{ not json');
    const r = run([junk]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('R0-fixture');
    expect(r.stdout).toContain('invalid JSON fixture');
  });

  test('unknown hub in a fixture is flagged — no sixteenth town', () => {
    const sixteenth = path.join(tmp, 'sixteenth.json');
    const clean = JSON.parse(fs.readFileSync(cleanFixture, 'utf8'));
    fs.writeFileSync(
      sixteenth,
      JSON.stringify({
        ...clean,
        hubs: [...clean.hubs, { slug: 'kernersville', people: ['Some Person'] }],
      }),
    );
    const r = run([sixteenth]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('R0-fixture');
    expect(r.stdout).toMatch(/unknown hub "kernersville"/);
  });
});
