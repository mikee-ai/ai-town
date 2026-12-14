#!/usr/bin/env node
/**
 * CN1 companion — pull a canon-lint FIXTURE from the live deployment (read-only).
 *
 *   node scripts/canon-snapshot.mjs [output.json]
 *
 * Reads CONVEX_SELF_HOSTED_URL / CONVEX_SELF_HOSTED_ADMIN_KEY from ~/.aitown-selfhost.env
 * (or AITOWN_ENV), then queries public geo/queries functions over the HTTP API:
 *
 *   geo/queries:networkFeed  -> recent geoChats + feedPosts (done chats, latest posts)
 *   geo/queries:hubs         -> real hub rows (places, labels) — fixture hubs[] skeleton
 *
 * Writes a fixture JSON shaped for scripts/canon-lint.mjs. People lists per hub are
 * pulled per-hub via geo/queries:recentChats participant names + post authors; the
 * roster itself is not exported (silence budgets then evaluate against the observed
 * speaker population, so the hourly floor keeps small hubs meaningful).
 */

import fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function loadEnv() {
  const envPath = process.env.AITOWN_ENV || join(homedir(), '.aitown-selfhost.env');
  const vars = {};
  try {
    const text = fs.readFileSync(envPath, 'utf8');
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (m) vars[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    }
  } catch {}
  return vars;
}

const env = loadEnv();
const base = (env.CONVEX_SELF_HOSTED_URL || '').replace(/\/+$/, '');
const key = env.CONVEX_SELF_HOSTED_ADMIN_KEY || '';
if (!base || !key) {
  console.error('No deployment credentials (CONVEX_SELF_HOSTED_URL / CONVEX_SELF_HOSTED_ADMIN_KEY).');
  process.exit(2);
}

async function call(path, args = {}) {
  const res = await fetch(`${base}/api/query`, {
    method: 'POST',
    headers: { Authorization: `Convex ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, args, format: 'json' }),
    signal: AbortSignal.timeout(120000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!json || json.status !== 'success') {
    throw new Error(`${path} failed (HTTP ${res.status}): ${text.slice(0, 400)}`);
  }
  return json.value;
}

const out = process.argv[2] || 'canon-snapshot.json';

const network = await call('geo/queries:networkFeed');
const directory = await call('geo/queries:channels');
const hubs = await call('geo/queries:hubs');

// Observed speaker population per hub (chat participants + post authors) — a
// lower bound on the roster, enough for R2 and the hourly-speech floor.
const peopleByHub = new Map();
const addPerson = (slug, name) => {
  if (!name || typeof name !== 'string') return;
  if (!peopleByHub.has(slug)) peopleByHub.set(slug, new Set());
  peopleByHub.get(slug).add(name.trim());
};

const feedPosts = [];
for (const p of network.posts ?? []) {
  addPerson(p.hubSlug, p.authorName);
  feedPosts.push({
    id: p._id,
    hubSlug: p.hubSlug,
    kind: p.kind,
    authorName: p.authorName,
    placeName: p.placeName,
    text: p.text,
    simMinute: p.simMinute,
  });
}

const geoChats = [];
for (const c of network.chats ?? []) {
  for (const n of c.names ?? []) addPerson(c.hubSlug, n);
  geoChats.push({
    id: c._id,
    hubSlug: c.hubSlug,
    kind: c.kind,
    names: c.names,
    placeName: c.placeName,
    simMinute: c.simMinute,
    transcript: (c.transcript ?? []).map((t) => ({ speaker: t.speaker, text: t.text })),
  });
}

const fixture = {
  name: 'canon-snapshot-' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14),
  description: `Live fixture pulled from ${base} via geo/queries:networkFeed (read-only). Speakers observed in the recent window; budget aggregates are a lower-bound sample.`,
  windowMinutes: 1440,
  hubs: hubs.map((h) => ({
    slug: h.slug,
    people: [...(peopleByHub.get(h.slug) ?? [])],
  })),
  feedPosts,
  geoChats,
  geoStorylines: [],
  geoArcs: [],
};

fs.writeFileSync(out, JSON.stringify(fixture, null, 2) + '\n');
console.error(`wrote ${out}: ${feedPosts.length} posts, ${geoChats.length} chats, ${fixture.hubs.length} hubs`);
