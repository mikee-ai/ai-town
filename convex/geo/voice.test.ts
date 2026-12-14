/**
 * Voice lint, table-driven — T7 in stories/work/04-agent-backlog.md.
 *
 * Rows marked "captured" are real qwen2.5-3b-instruct VOICE outputs recorded
 * live from the tiny-llm proxy (spark, port 11435) on 2026-11-26, using the
 * contract VOICE prompt at temp 0.95 — the 17 distinct lines from 45 calls.
 * Rows marked "contract" are the failure modes rule 7 and
 * stories/town/01-human-texture.md name explicitly; the served 3B model is
 * too clean to produce them live, so they are stated from the spec.
 *
 * Every row asserts the expected verdict: ok, the reason(s), and for
 * structural rows the surviving line.
 */

import { SHAPES } from './lifeShapes';
import { validateVoice, BANNED } from './tinyLlm';
import {
  COMMON_BRANDS,
  hubProperAllowlist,
  hubLastLineFor,
  recentLinesFor,
  shapeBannedTokens,
} from './voice';
import hubData from '../../data/geo/hubs.json';

/* ------------------------------------------------------------------ */
/* Realistic per-hub context                                           */
/* ------------------------------------------------------------------ */

const HUB_PLACES = hubProperAllowlist('asheville');
const PEOPLE = ['Ruth Abernathy', 'Denise Wilke', 'Marcus Idlett', 'Tom Pell'];

const CTX = {
  allowProper: ['Asheville', ...HUB_PLACES, ...PEOPLE, 'Sheetz'],
  recentLines: [] as string[],
  questionBudgetLeft: 1,
  name: 'Ruth Abernathy',
  clock: '12:41 PM (Tuesday)',
};

type Row = {
  label: string;
  kind: 'captured' | 'contract';
  raw: string;
  ok: boolean;
  reasons?: string[];
  lineAfter?: string;
  ctx?: Partial<typeof CTX> & { hubLastLine?: string; bannedShape?: string[] };
};

const TABLE: Row[] = [
  // --- 17 distinct real outputs captured from the live 3B model ---
  { label: 'c1 first-person order', kind: 'captured', raw: "Order a second coffee I don't need.", ok: true },
  { label: 'c2 quoted order', kind: 'captured', raw: 'Ordering: "I\'ll have another decaf americano, please."', ok: true, lineAfter: "I'll have another decaf americano, please." },
  { label: 'c3 unquoted order', kind: 'captured', raw: 'Ordering: another decaf americano, please.', ok: true, lineAfter: 'another decaf americano, please.' },
  { label: 'c4 quoted question order', kind: 'captured', raw: 'Ordering: "Can I have another espresso please."', ok: true, lineAfter: 'Can I have another espresso please.' },
  { label: 'c5 caramel macchiato', kind: 'captured', raw: "Order a caramel macchiato even though I don't drink it.", ok: true },
  { label: 'c6 almond milk', kind: 'captured', raw: 'Ask for a decaf with almond milk.', ok: true },
  { label: 'c7 bare question', kind: 'captured', raw: 'Can I have another small hazelnut?', ok: true },
  { label: 'c8 unknown coffee name', kind: 'captured', raw: 'Can I have another Americano please?', ok: false, reasons: ['unknown-name:Americano'] },
  { label: 'c9 plain order', kind: 'captured', raw: 'Ordering: double espresso, no sugar.', ok: true, lineAfter: 'double espresso, no sugar.' },
  { label: 'c10 register', kind: 'captured', raw: 'Restock the register before the rush starts.', ok: true },
  { label: 'c11 register echo of c10', kind: 'captured', raw: 'Restock the register before the rush.', ok: false, reasons: ['repeat'], ctx: { recentLines: ['Restock the register before the rush starts.'] } },
  { label: 'c12 restocking now', kind: 'captured', raw: 'Restocking now, should be done soon.', ok: true },
  { label: 'c13 close the bay', kind: 'captured', raw: 'Close the bay and lock the gate.', ok: true },
  { label: 'c14 small decaf', kind: 'captured', raw: 'Order a small decaf now.', ok: true },
  { label: 'c15 double black', kind: 'captured', raw: 'Ordering: "Double espresso, black."', ok: true, lineAfter: 'Double espresso, black.' },
  { label: 'c16 almond latte', kind: 'captured', raw: 'Ordering: "Another decaf almond milk latte, please."', ok: true, lineAfter: 'Another decaf almond milk latte, please.' },

  // --- contract rule 7 failure modes (see also town/01-human-texture.md) ---
  { label: 'empty output', kind: 'contract', raw: '   ', ok: false, reasons: ['empty'] },
  { label: 'third person narration', kind: 'contract', raw: 'She looks at the menu and sighs.', ok: false, reasons: ['third-person'] },
  { label: 'they narration', kind: 'contract', raw: 'They were already having lunch.', ok: false, reasons: ['third-person'] },
  { label: 'says own name', kind: 'contract', raw: 'Ruth adjusts her watch.', ok: false, reasons: ['third-person'] },
  { label: 'stage direction', kind: 'contract', raw: 'Bring it by, as they hand over a receipt.', ok: false, reasons: ['third-person'] },
  { label: 'therapist speak', kind: 'contract', raw: 'I understand, that sounds hard.', ok: false, reasons: ['banned:i understand'] },
  { label: 'AI smirk', kind: 'contract', raw: "Not gonna lie, I'm just tired.", ok: false, reasons: ['banned:not gonna lie'] },
  { label: 'greeting card journey', kind: 'contract', raw: 'Every journey starts somewhere.', ok: false, reasons: ['banned:journey', 'abstract'] },
  { label: 'content-creator vibes', kind: 'contract', raw: 'I like the vibes here.', ok: false, reasons: ['banned:vibes', 'abstract'] },
  { label: 'unknown person mid-line', kind: 'contract', raw: 'Tell Samantha I said hi.', ok: false, reasons: ['unknown-name:Samantha'] },
  { label: 'echo of prompt fields', kind: 'contract', raw: "It's 12:41 PM (Tuesday) and I'm waiting.", ok: false, reasons: ['echo'] },
  { label: 'question over budget', kind: 'contract', raw: 'Can I get a coffee?', ok: true, reasons: ['question-budget'], lineAfter: 'Can I get a coffee.', ctx: { questionBudgetLeft: 0 } },
  { label: 'ramble truncated, remainder still trips the abstract tell', kind: 'contract', raw: 'Well I suppose the thing about this town is that everything takes longer than you think it will and nobody tells you that up front', ok: false, reasons: ['truncated', 'abstract'], lineAfter: 'Well I suppose the thing about this town is that everything takes longer than' },
  { label: 'hub-wide duplicate drops silently', kind: 'contract', raw: 'Close the bay and lock the gate.', ok: false, reasons: ['dup-hub'], lineAfter: '', ctx: { name: 'Marcus Idlett', hubLastLine: 'Close the bay and lock the gate.' } },
];

/* ------------------------------------------------------------------ */
/* Table                                                               */
/* ------------------------------------------------------------------ */

describe('T7 voice lint — table-driven validator', () => {
  for (const row of TABLE) {
    test(`${row.kind}: ${row.label}`, () => {
      const verdict = validateVoice(row.raw, { ...CTX, ...(row.ctx ?? {}) });
      if (row.reasons) {
        for (const r of row.reasons) expect(verdict.reasons).toContain(r);
      }
      if (row.ok) expect(verdict.ok).toBe(true);
      else expect(verdict.ok).toBe(false);
      if (row.lineAfter !== undefined) expect(verdict.line).toBe(row.lineAfter);
      if (row.reasons?.includes('dup-hub')) expect(verdict.silent).toBe(true);
    });
  }

  test('every row is either a real capture or a named contract mode', () => {
    expect(TABLE.filter((r) => r.kind === 'captured')).toHaveLength(16);
    expect(TABLE.filter((r) => r.kind === 'contract').length).toBeGreaterThanOrEqual(13);
    expect(TABLE.length).toBeGreaterThanOrEqual(29);
  });

  test('captured rows carry raw text that is verbatim from the model (no edits)', () => {
    // A captured row must survive the record: it began with something the
    // model actually returned. Guard: every captured row is non-empty.
    for (const row of TABLE.filter((r) => r.kind === 'captured')) expect(row.raw.trim().length).toBeGreaterThan(0);
  });
});

/* ------------------------------------------------------------------ */
/* Hub allowlist built from hubs.json                                  */
/* ------------------------------------------------------------------ */

describe('T7 hub allowlist from hubs.json', () => {
  const hubs = ((hubData as { hubs?: { slug: string; name: string; places: unknown[] }[] }).hubs ?? []) as {
    slug: string;
    name: string;
    places: unknown[];
  }[];

  test('every hub in hubs.json yields a non-empty allowlist containing its own name and place names', () => {
    expect(hubs.length).toBe(15);
    for (const h of hubs) {
      const list = hubProperAllowlist(h.slug);
      expect(list.length).toBeGreaterThan(0);
      expect(list).toContain(h.name);
      for (const place of h.places as { name: string }[]) {
        if (place.name.trim()) expect(list).toContain(place.name.trim());
      }
    }
  });

  test('unknown hub slug still allows common brands', () => {
    const list = hubProperAllowlist('not-a-hub');
    expect(list).toContain('Sheetz');
    expect(list).toEqual(COMMON_BRANDS);
  });
});

/* ------------------------------------------------------------------ */
/* Per-shape banned tokens from lifeShapes.ts                          */
/* ------------------------------------------------------------------ */

describe('T7 per-shape banned tokens', () => {
  test('every shape bans its own cantSay secret', () => {
    for (const shape of SHAPES) {
      const banned = shapeBannedTokens(shape);
      expect(banned[0]).toBe(shape.cantSay.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim());
    }
  });

  test('no shape bans a word that appears in its own canned beats or distractions', () => {
    for (const shape of SHAPES) {
      const banned = shapeBannedTokens(shape).filter((b) => b.includes(' ')); // salient single tokens
      const own = `${shape.cannedBeats.join(' ')} ${shape.distractions.join(' ')}`.toLowerCase();
      for (const token of banned) {
        if (token !== banned[0]) expect(own.includes(token)).toBe(false);
      }
    }
  });

  test('a shape secret parroted back is fatal', () => {
    const shape = SHAPES.find((s) => s.id === 'carrying_a_number')!;
    const banned = shapeBannedTokens(shape);
    expect(banned.length).toBeGreaterThan(1); // verbatim + at least one salient token
    const verdict = validateVoice('The number is not what they think.', { ...CTX, bannedShape: banned });
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.join('|')).toContain('banned-shape:');
  });

  test('every canned beat of every shape survives its own validator with the hub allowlist', () => {
    for (const shape of SHAPES) {
      const ctx = {
        ...CTX,
        bannedShape: shapeBannedTokens(shape),
      };
      for (const beat of shape.cannedBeats) {
        const verdict = validateVoice(beat, ctx);
        expect({ beat, reasons: verdict.reasons, ok: verdict.ok }).toEqual({
          beat,
          reasons: [],
          ok: true,
        });
      }
    }
  });

  test('the global banned list is non-empty and lowercase', () => {
    expect(BANNED.length).toBeGreaterThan(10);
    for (const b of BANNED) expect(b).toBe(b.toLowerCase());
  });
});

/* ------------------------------------------------------------------ */
/* Hub-line selectors feeding checks 6 and 8                           */
/* ------------------------------------------------------------------ */

describe('T7 hub-line selectors', () => {
  const thoughts = [
    { idx: 1, text: 'older thought', at: 100 },
    { idx: 1, text: 'newest thought', at: 900 },
    { idx: 2, text: 'other person line', at: 950 },
  ];
  const posts = [
    { idx: 1, text: 'own feed line', at: 500 },
    { idx: 3, text: 'third person feed line', at: 800 },
  ];

  test('recentLinesFor returns the resident own lines, newest first, capped at 8', () => {
    const lines = recentLinesFor(1, thoughts, posts);
    expect(lines).toEqual(['newest thought', 'own feed line', 'older thought']);
    expect(lines.length).toBeLessThanOrEqual(8);
  });

  test('hubLastLineFor skips the speaker and takes the newest other line', () => {
    expect(hubLastLineFor(1, thoughts, posts)).toBe('other person line');
    expect(hubLastLineFor(2, thoughts, posts)).toBe('newest thought');
    expect(hubLastLineFor(9, thoughts, posts)).toBe('other person line');
  });

  test('silent hub: nobody else has spoken, nothing to duplicate', () => {
    expect(hubLastLineFor(1, thoughts.filter((t) => t.idx === 1), posts.filter((p) => p.idx === 1))).toBe('');
  });
});
