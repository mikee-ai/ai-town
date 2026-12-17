#!/usr/bin/env node
/**
 * CN1 — Canon linter: the story bible enforced by CI.
 *
 * Backlog: agent-stories/CONTENT_STORIES.md §CN1. The bible's rules (no invented
 * places, name allowlist, silence budget, nothing resolves) are prose; prose loses
 * to code drift. This script makes them machine-checkable over FIXTURES, never prod.
 *
 * Rules (bible sources noted):
 *   R1 places      — every place name in generated text ∈ hubs.places names ∪ bible
 *                    allowlist (stories/town/*.md, stories/cast/*, stories/system/*).
 *                    "Do not invent geography" — stories/README.md.
 *   R2 speakers    — every speaker/author name ∈ that hub's townsfolk (fixture people).
 *   R3 no finale   — "nothing resolves": no finale phrases in beat/diary text
 *                    (finally / for the last time / never again / happily ever after /
 *                    epilogue / finale / and that was that).
 *   R4 silence     — contract Rule 9 budget per hub: posts ≤ 1/48h, sms ≤ 1/36h,
 *                    diary ≤ 1/24h and only 21:00–02:00, and ≤ 10% of a hub's
 *                    residents with speech output in any single hour.
 *   R5 relationship— relationship changes come from `relationships` rows, not prose:
 *                    first-person spouse/kid declarations are flagged unless the
 *                    author is already a principal/partner in a fixture arc row.
 *
 * Usage:
 *   node scripts/canon-lint.mjs [fixtures...] [--stories dir] [--hubs file]
 *   [--report FILE] [--max-hourly-speech N]
 * Default fixtures: scripts/canon-fixtures/*.json
 * Exit codes: 0 clean · 1 violations · 2 usage/IO error.
 *
 * Report-only by design: the linter never fixes content; humans/agents fix upstream.
 */

import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

const ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');

/* ---------------------------------------------------------------- helpers */

const PROPER_TOKEN_RE_G = () => /\b[A-Z][a-zA-Z’'\-]{1,24}(?:\s+[A-Z][a-zA-Z’'\-]{1,24})*/g;

const PROPER_TOKEN_RE = /\b[A-Z][a-zA-Z’'\-]{1,24}\b/g;

export function properTokens(text) {
  return [...text.matchAll(PROPER_TOKEN_RE)].map((m) => m[0]);
}

function normalizeToken(t) {
  return t.toLowerCase().replace(/[^a-z’'\-]/g, '');
}

/** Proper-noun tokens in `text` that are NOT covered by the allowlist.
 *  Sentence-initial SINGLE tokens are skipped: chat openers like "Sure.",
 *  "Overcast again" or "Great," are prose rhythm, not invented places. Multiword
 *  capitalized sequences ("Harborlight Pier", "Red's Ice House") are kept wherever
 *  they sit — those are the place-like signals. */
export function unknownProperTokens(text, allowlist) {
  const unknown = new Set();
  for (const m of text.matchAll(PROPER_TOKEN_RE_G())) {
    const tok = m[0];
    const idx = m.index;
    const parts = tok.split(/\s+/);
    const lows = parts.map(normalizeToken).filter(Boolean);
    if (!lows.length) continue;
    const allowed = (l) => allowlist.has(l) || allowlist.has(`${l}’s`) || allowlist.has(`${l}'s`);
    if (lows.every(allowed)) continue;
    const sentenceStart =
      idx === 0 || /(?:^|[.!?…]["'”’)]?\s|\n\s*)$/.test(text.slice(0, idx));
    if (sentenceStart && parts.length === 1) continue;
    unknown.add(tok);
  }
  return [...unknown];
}

/* ------------------------------------------------------------ bible allowlist */

/**
 * Reuse names.ts's COMMON_CAPS as the single source of truth for capitalized
 * words that are not proper nouns (sentence starters, imperative verbs). Extract
 * the Set literal straight from the TS source so plain-node and jest agree.
 */
export function loadCommonCaps(namesFile = path.join(ROOT, 'convex', 'geo', 'names.ts')) {
  const src = fs.readFileSync(namesFile, 'utf8');
  const m = src.match(/const COMMON_CAPS = new Set\(\[([\s\S]*?)\]\);/);
  if (!m) throw new Error(`COMMON_CAPS block not found in ${namesFile}`);
  const common = new Set();
  for (const t of m[1].matchAll(/[A-Za-z][a-zA-Z\-]+/g)) common.add(t[0].toLowerCase());
  return common;
}

/** Read stories/**.md and build the canon allowlist: every proper noun the bible
 *  itself mentions is canon, plus any token that also appears as a lowercase word
 *  somewhere in the corpus (sentence starters like "The" and everyday words). */
export function buildBibleAllowlist(storiesDir = path.join(ROOT, 'stories'), opts = {}) {
  const files = [];
  if (!fs.existsSync(storiesDir)) {
    throw new Error(`stories dir not found: ${storiesDir}`);
  }
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.md')) files.push(p);
    }
  };
  walk(storiesDir);

  let corpus = '';
  for (const f of files) corpus += fs.readFileSync(f, 'utf8') + '\n';
  const corpusLowerWords = new Set(
    [...corpus.matchAll(/\b[a-z’'\-]{2,}\b/g)].map((m) => m[0]),
  );

  const allow = new Set();
  const addSeq = (seq) => {
    for (const part of seq.split(/\s+/)) {
      const low = normalizeToken(part);
      if (low) allow.add(low);
    }
  };
  // Capitalized sequences (multiword first): "Blue Ridge", "Falls Park", "Marion Square".
  for (const m of corpus.matchAll(/\b[A-Z][a-zA-Z’'\-]{1,24}(?:\s+[A-Z][a-zA-Z’'\-]{1,24})*/g)) {
    addSeq(m[0]);
  }
  // A capitalized token is also fine when its lowercase form is an ordinary word
  // in the bible (sentence-start "Coffee" == prose "coffee").
  for (const tok of properTokens(corpus)) {
    const low = normalizeToken(tok);
    if (low && corpusLowerWords.has(low)) allow.add(low);
  }
  // Capitalized non-nouns from names.ts COMMON_CAPS (single source of truth).
  for (const w of opts.commonCaps ?? loadCommonCaps()) allow.add(w);
  return allow;
}

/* -------------------------------------------------------------- hubs (real places) */

export function loadHubs(hubsFile = path.join(ROOT, 'data', 'geo', 'hubs.json')) {
  const raw = JSON.parse(fs.readFileSync(hubsFile, 'utf8'));
  const hubs = Array.isArray(raw.hubs) ? raw.hubs : raw;
  const bySlug = new Map();
  for (const h of hubs) {
    const places = (h.places ?? []).map((p) => (typeof p === 'string' ? p : p.name));
    bySlug.set(h.slug, {
      slug: h.slug,
      name: h.name,
      city: h.city,
      state: h.state,
      displayName: h.displayName ?? h.city,
      places,
      labels: [h.name, h.city, h.state, h.displayName ?? h.city, h.slug.replace(/-/g, ' ')],
    });
  }
  return bySlug;
}

/* --------------------------------------------------------------------- rules */

const FINALE_PATTERNS = [
  [/\bfinal+ly\b/i, 'finally'],
  [/\bfor the last time\b/i, 'for the last time'],
  [/\bnever again\b/i, 'never again'],
  [/\bhappily ever after\b/i, 'happily ever after'],
  [/\bepilogue\b/i, 'epilogue'],
  [/\bfinale\b/i, 'finale'],
  [/\band that was that\b/i, 'and that was that'],
  [/\bthe end\.?\s*$/i, 'the end'],
  [/\bthe end of an era\b/i, 'the end of an era'],
  [/\bclosing the chapter\b/i, 'closing the chapter'],
];

const RELATIONSHIP_PATTERNS = [
  [/\bmy (new )?(husband|wife|spouse|fiancé|fiance|fiancée|fiancee)\b/i, 'spouse'],
  [/\bmy (new )?(daughter|son|kids?|grandchild)\b/i, 'child'],
  [/\bjust got (married|engaged)\b/i, 'marriage'],
  [/\bwe'?re (married|engaged)\b/i, 'marriage'],
  [/\bhe'?s my (husband|boyfriend|fiancé|fiance)\b/i, 'partner'],
  [/\bshe'?s my (wife|girlfriend|fiancée|fiancee)\b/i, 'partner'],
  [/\bmy (girlfriend|boyfriend)\b/i, 'partner'],
];

const minuteOfDay = (simMinute) => Math.floor(simMinute % 1440);
const DIARY_START = 21 * 60; // 21:00 inclusive
const DIARY_END = 2 * 60; // 02:00 exclusive

function inDiaryWindow(simMinute) {
  const m = minuteOfDay(simMinute);
  return m >= DIARY_START || m < DIARY_END;
}

/** Build the per-fixture allowlist: bible ∪ hub places/labels/people. */
function allowlistFor(bible, hub) {
  const allow = new Set(bible);
  const addAll = (s) => {
    const t = (s ?? '').trim();
    if (!t) return;
    allow.add(normalizeToken(t));
    for (const part of t.split(/\s+/)) {
      const low = normalizeToken(part);
      if (low) allow.add(low);
    }
  };
  for (const p of hub.places) addAll(p);
  for (const l of hub.labels) addAll(l);
  for (const p of hub.people ?? []) addAll(p);
  return allow;
}

/**
 * Lint one fixture document.
 * Fixture shape:
 *   { name?, windowMinutes?, hubs: [{slug, people: string[]}], feedPosts, geoChats,
 *     geoStorylines, geoArcs } — row shapes mirror the convex schema (schema.ts:
 *     feedPosts / geoChats / geoStorylines / geoArcs), with `id` and `simMinute`.
 */
export function lintFixture(fix, opts = {}) {
  const bible = opts.bibleAllowlist ?? buildBibleAllowlist(opts.storiesDir, { commonCaps: opts.commonCaps });
  const hubs = opts.hubsBySlug ?? loadHubs(opts.hubsFile);
  const violations = [];

  const v = (rule, o) => violations.push({ rule, ...o });

  // Fixture hubs must be real hubs, and must carry a townsfolk list for R2.
  const fixHubs = new Map();
  for (const h of fix.hubs ?? []) {
    const real = hubs.get(h.slug);
    if (!real) {
      v('R0-fixture', {
        hubSlug: h.slug, sourceId: h.slug, field: 'hubs',
        message: `fixture references unknown hub "${h.slug}" — no sixteenth town`,
      });
      continue;
    }
    fixHubs.set(h.slug, { ...real, people: h.people ?? [] });
  }

  const speechByHubHour = new Map(); // slug -> hour -> Set(residentName)
  const speechCounts = { post: 0, sms: 0, diary: 0 };
  const arcPrincipalSet = new Set();
  for (const a of fix.geoArcs ?? []) {
    for (const n of [a.principalName, a.partnerName, a.targetName]) {
      if (n) arcPrincipalSet.add(n.toLowerCase());
    }
  }
  const hasArc = (name) => arcPrincipalSet.has((name ?? '').toLowerCase());

  const allowOf = (slug) => {
    const h = fixHubs.get(slug);
    return h ? allowlistFor(bible, h) : bible;
  };

  const checkText = (rule, slug, sourceId, field, text, extra = {}) => {
    for (const tok of unknownProperTokens(text ?? '', allowOf(slug))) {
      v(rule, { hubSlug: slug, sourceId, field, message: `unknown proper noun "${tok}" (not in hubs.places ∪ bible ∪ townsfolk)`, excerpt: String(text).slice(0, 120), ...extra });
    }
  };

  /* R3 + R5 + R1/R2 scan: feedPosts (post | sms | diary | news) */
  for (const p of fix.feedPosts ?? []) {
    const slug = p.hubSlug;
    if (!fixHubs.has(slug)) continue;
    const sourceId = p.id ?? p._id ?? `${slug}/${p.authorName}/${p.simMinute}`;
    const isSpeech = p.kind === 'post' || p.kind === 'sms' || p.kind === 'diary';
    if (isSpeech) {
      speechCounts[p.kind] += 1;
      const hourKey = `${slug}:${minuteOfDay(p.simMinute)}`;
      if (!speechByHubHour.has(hourKey)) speechByHubHour.set(hourKey, new Set());
      speechByHubHour.get(hourKey).add(p.authorName);
    }
    if (p.kind === 'diary') {
      if (!inDiaryWindow(p.simMinute)) {
        v('R4-silence', {
          hubSlug: slug, sourceId, field: 'simMinute',
          message: `diary entry written outside the 21:00–02:00 window (minute ${minuteOfDay(p.simMinute)}) — the loudest tell a machine wrote it`,
          excerpt: String(p.text).slice(0, 120),
        });
      }
      // Finale check applies to beat/diary text.
      for (const [re, label] of FINALE_PATTERNS) {
        if (re.test(p.text ?? '')) {
          v('R3-no-finale', { hubSlug: slug, sourceId, field: 'text', message: `finale phrase "${label}" in diary text — nothing resolves`, excerpt: String(p.text).slice(0, 120) });
        }
      }
    }
    // R5: first-person spouse/kid declarations need a real arc row.
    for (const [re, label] of RELATIONSHIP_PATTERNS) {
      if (re.test(p.text ?? '') && !hasArc(p.authorName)) {
        v('R5-relationship', {
          hubSlug: slug, sourceId, field: 'text',
          message: `"${label}" declared by ${p.authorName} with no geoArcs row — relationship changes come from relationships rows, not prose`,
          excerpt: String(p.text).slice(0, 120),
        });
        break;
      }
    }
    // R1 places: the post's own place and any place mentioned in the text.
    checkText('R1-places', slug, sourceId, 'placeName', p.placeName ?? '');
    checkText('R1-places', slug, sourceId, 'text', p.text ?? '');
    // R2 speaker: the author is a real townsfolk name of this hub.
    if (p.authorName) checkRealName('R2-speakers', fixHubs.get(slug), slug, sourceId, 'authorName', p.authorName, v);
  }

  /* geoChats: transcript speakers must be real names; no invented places. */
  for (const c of fix.geoChats ?? []) {
    const slug = c.hubSlug;
    if (!fixHubs.has(slug)) continue;
    const sourceId = c.id ?? c._id ?? `${slug}/${c.placeName}/${c.simMinute}`;
    for (const line of c.transcript ?? []) {
      if (line.speaker) checkRealName('R2-speakers', fixHubs.get(slug), slug, sourceId, 'transcript.speaker', line.speaker, v);
      checkText('R1-places', slug, sourceId, 'transcript.text', line.text ?? '');
      // A pair chat line naming a spouse/kid out of nowhere is also prose-relationship.
      for (const [re, label] of RELATIONSHIP_PATTERNS) {
        if (re.test(line.text ?? '') && !hasArc(line.speaker)) {
          v('R5-relationship', {
            hubSlug: slug, sourceId, field: 'transcript.text',
            message: `"${label}" declared by ${line.speaker} with no geoArcs row`,
            excerpt: String(line.text).slice(0, 120),
          });
          break;
        }
      }
    }
    for (const n of c.names ?? []) {
      checkRealName('R2-speakers', fixHubs.get(slug), slug, sourceId, 'names', n, v);
    }
  }

  /* geoStorylines: beats (title/body) — places + finale rule. */
  for (const s of fix.geoStorylines ?? []) {
    const slug = s.hubSlug;
    if (!fixHubs.has(slug)) continue;
    const sourceId = s.id ?? s._id ?? `${slug}/${s.title}`;
    for (const b of s.beats ?? []) {
      const bid = `${sourceId}#${b.id ?? b.title}`;
      checkText('R1-places', slug, bid, 'beat.title', b.title ?? '');
      checkText('R1-places', slug, bid, 'beat.body', b.body ?? '');
      checkText('R1-places', slug, bid, 'beat.placeName', b.placeName ?? '');
      for (const [re, label] of FINALE_PATTERNS) {
        for (const f of ['title', 'body']) {
          if (re.test(b[f] ?? '')) {
            v('R3-no-finale', { hubSlug: slug, sourceId: bid, field: `beat.${f}`, message: `finale phrase "${label}" in beat text — nothing resolves`, excerpt: String(b[f]).slice(0, 120) });
          }
        }
      }
    }
  }

  /* geoArcs: beat text gets the finale + place rules. */
  for (const a of fix.geoArcs ?? []) {
    const slug = a.hubSlug;
    if (!fixHubs.has(slug)) continue;
    const sourceId = a.id ?? a._id ?? `${slug}/${a.principalName}`;
    for (const b of a.beats ?? []) {
      const bid = `${sourceId}#${b.id ?? ''}`;
      for (const f of ['text', 'body', 'title']) {
        if (b[f] == null) continue;
        checkText('R1-places', slug, bid, `arc.${f}`, b[f]);
        for (const [re, label] of FINALE_PATTERNS) {
          if (re.test(b[f] ?? '')) {
            v('R3-no-finale', { hubSlug: slug, sourceId: bid, field: `arc.${f}`, message: `finale phrase "${label}" in arc text — nothing resolves`, excerpt: String(b[f]).slice(0, 120) });
          }
        }
      }
    }
  }

  /* R4: silence budget aggregates (per hub over the fixture window). */
  const windowMinutes = fix.windowMinutes ?? defaultWindowMinutes(fix);
  const maxHourly = opts.maxHourlySpeech ?? 0.10;
  for (const [hourKey, speakers] of speechByHubHour) {
    const [slug, hourStr] = hourKey.split(':');
    const hub = fixHubs.get(slug);
    if (!hub) continue;
    const residents = (hub.people?.length ?? 0) || hub.residents || 0;
    if (!residents) continue;
    // Small fixtures: the percentage is meaningless below hub scale — flag only
    // when an hour carries more than the greater of (budget %) and 3 speakers.
    const frac = speakers.size / residents;
    if (speakers.size > Math.max(maxHourly * residents, 3)) {
      v('R4-silence', {
        hubSlug: slug, sourceId: hourKey, field: 'hour',
        message: `${(frac * 100).toFixed(1)}% of ${residents} residents spoke in hour ${hourStr} (budget ≤ ${(maxHourly * 100).toFixed(0)}%)`,
      });
    }
  }
  // Per-kind totals vs the contract table, over the fixture window.
  const rateBudgets = { post: 1 / 48, sms: 1 / 36, diary: 1 / 24 }; // per resident-hour
  const hours = Math.max(windowMinutes, 1) / 60;
  for (const [slug, hub] of fixHubs) {
    const residents = (hub.people?.length ?? 0) || hub.residents || 0;
    if (!residents || !hours) continue;
    for (const kind of ['post', 'sms', 'diary']) {
      const count = countKind(fix, slug, kind);
      const budget = residents * hours * rateBudgets[kind];
      if (count > budget) {
        v('R4-silence', {
          hubSlug: slug, sourceId: `${slug}:${kind}`, field: 'window',
          message: `${kind} count ${count} exceeds contract budget ${budget.toFixed(2)} (${residents} residents × ${hours.toFixed(1)}h × ${kind} 1/${48 / (rateBudgets[kind] * 48) === 1 / 48 ? 48 : kind === 'sms' ? 36 : 24}h)`,
        });
      }
    }
  }

  return violations;
}

function countKind(fix, slug, kind) {
  return (fix.feedPosts ?? []).filter((p) => p.hubSlug === slug && p.kind === kind).length;
}

function defaultWindowMinutes(fix) {
  const mins = (fix.feedPosts ?? []).map((p) => p.simMinute % 1440);
  if (!mins.length) return 1440;
  return 1440; // a fixture window defaults to one town day
}

function checkRealName(rule, hub, slug, sourceId, field, name, v) {
  if (!hub) return;
  const people = new Set((hub.people ?? []).map((n) => n.toLowerCase()));
  const labels = new Set((hub.labels ?? []).map((n) => n.toLowerCase()));
  const low = (name ?? '').toLowerCase().trim();
  if (!low || people.has(low) || labels.has(low)) return;
  // Presenter/news anchors ("BRT News", the network voice) are labels, not residents.
  v(rule, {
    hubSlug: slug, sourceId, field,
    message: `speaker "${name}" is not a townsfolk name of ${slug}`,
  });
}

/* ---------------------------------------------------------------------- CLI */

function gatherFixturePaths(argv) {
  const explicit = [];
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a.startsWith('--')) break;
    explicit.push(path.resolve(a));
    i++;
  }
  if (explicit.length) return explicit;
  const dir = path.join(ROOT, 'scripts', 'canon-fixtures');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => path.join(dir, f));
}

function parseArgs(argv) {
  const opts = { fixtures: [], report: null, maxHourlySpeech: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--report') opts.report = argv[++i];
    else if (a === '--max-hourly-speech') opts.maxHourlySpeech = Number(argv[++i]);
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a.startsWith('--')) { /* --stories / --hubs handled by callers of runLint */ }
    else if (!a.startsWith('-')) opts.fixtures.push(a);
  }
  return opts;
}

export async function runLint(argv = process.argv.slice(2)) {
  const flag = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const storiesDir = flag('--stories') ?? path.join(ROOT, 'stories');
  const hubsFile = flag('--hubs') ?? path.join(ROOT, 'data', 'geo', 'hubs.json');
  const commonCaps = loadCommonCaps();
  const bibleAllowlist = buildBibleAllowlist(storiesDir, { commonCaps });
  const hubsBySlug = loadHubs(hubsFile);
  const maxHourlySpeech = flag('--max-hourly-speech')
    ? Number(flag('--max-hourly-speech'))
    : undefined;

  const fixturePaths = gatherFixturePaths(argv);
  const all = [];
  for (const p of fixturePaths) {
    let fix;
    try {
      fix = JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (e) {
      all.push({ file: p, violations: [{ rule: 'R0-fixture', sourceId: path.basename(p), field: 'parse', message: `invalid JSON fixture: ${e.message}` }] });
      continue;
    }
    const violations = lintFixture(fix, { bibleAllowlist, hubsBySlug, maxHourlySpeech, commonCaps });
    all.push({ file: p, violations });
  }
  return { results: all, fixturePaths };
}

function formatReport(results) {
  const lines = ['# Canon lint report', ''];
  let total = 0;
  for (const r of results) {
    lines.push(`## ${path.basename(r.file)} — ${r.violations.length} violation(s)`);
    lines.push('');
    if (!r.violations.length) lines.push('clean ✅', '');
    for (const v of r.violations) {
      total++;
      lines.push(
        `- **${v.rule}** ${v.hubSlug ?? ''} · ${v.sourceId} · ${v.field}: ${v.message}` +
          (v.excerpt ? `\n  > ${v.excerpt.replace(/\n/g, ' ')}` : ''),
      );
    }
    lines.push('');
  }
  lines.unshift(`**${total} violation(s) across ${results.length} fixture(s)**`, '');
  return { text: lines.join('\n'), total };
}

export function isMain(importMeta) {
  return importMeta.url === url.pathToFileURL(process.argv[1] ?? '').href;
}

if (isMain(import.meta)) {
  const { results } = await runLint();
  const { text, total } = formatReport(results);
  console.log(text);
  const reportPath = (() => {
    const i = process.argv.indexOf('--report');
    return i >= 0 ? process.argv[i + 1] : process.env.CANON_LINT_REPORT;
  })();
  if (reportPath) {
    fs.writeFileSync(reportPath, text + '\n');
  }
  process.exit(total > 0 ? 1 : 0);
}
