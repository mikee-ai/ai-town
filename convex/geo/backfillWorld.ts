import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { internalAction, internalMutation, internalQuery } from '../_generated/server';
import { baselineVitals, dayOf, minuteOfDay, statusAt } from './geometry';
import { resolveChannelNumber } from './locationHistoryLogic';
import { buildBaselinePersona, classifyArchetype, type Archetype } from './schedules';
import { easternMinute } from './sim';

const MISSING_KEYS = [
  'channelNumber',
  'persona',
  'personaSecrets',
  'website',
  'contactEmail',
  'socials',
  'locationHistoryAttached',
  'googleCalendarId',
  'androidDeviceAttached',
  'handsetModel',
  'currentGoal',
  'favoritePlaceName',
  'householdNote',
  'weekendDay',
  'residentState',
] as const;

type MissingKey = (typeof MISSING_KEYS)[number];
type MissingCounts = Record<MissingKey, number>;

export type HubAuditSummary = {
  residents: number;
  states: number;
  devices: number;
  storylines: number;
  activeArcs: number;
  polls: number;
  hasWeather: boolean;
};

export type AuditSummary = {
  hubsCount: number;
  totalResidents: number;
  devicesCount: number;
  recentReflectionsIn500: number;
  recentDiariesIn500: number;
  truthfulRealCredentials: {
    googleAttachedCount: number;
    esimAttachedCount: number;
  };
  missing: MissingCounts;
  hubsSummary: Record<string, HubAuditSummary>;
};

export type FillSweepResult = {
  ok: boolean;
  hubsFilled: number;
  secretsFilledTotal: number;
  profilesFilledTotal: number;
  statesCreatedTotal: number;
  episodesSeededTotal: number;
  reflectionsGenerated: number;
  audit: AuditSummary;
};


function emptyMissingCounts(): MissingCounts {
  return {
    channelNumber: 0,
    persona: 0,
    personaSecrets: 0,
    website: 0,
    contactEmail: 0,
    socials: 0,
    locationHistoryAttached: 0,
    googleCalendarId: 0,
    androidDeviceAttached: 0,
    handsetModel: 0,
    currentGoal: 0,
    favoritePlaceName: 0,
    householdNote: 0,
    weekendDay: 0,
    residentState: 0,
  };
}

function slugifyHandleName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '.')
      .replace(/^\.+|\.+$/g, '')
      .slice(0, 28) || 'resident'
  );
}

function renderPersonaMarkdown(
  name: string,
  age: number,
  role: string,
  hubName: string,
  cf: {
    bio: string[];
    lore: string[];
    knowledge: string[];
    style: { all: string[]; chat: string[] };
    secrets: string[];
  },
  bigFive: Record<string, number>,
  aspects: { name: string; score: number }[],
): string {
  return [
    `# Persona protocol · ${name}`,
    '',
    `**Identity.** ${name}, ${age}, ${role} in ${hubName}.`,
    '',
    '## Bio',
    ...cf.bio.map((b) => `- ${b}`),
    '',
    '## Lore',
    ...cf.lore.map((l) => `- ${l}`),
    '',
    '## Knowledge',
    ...cf.knowledge.map((k) => `- ${k}`),
    '',
    '## Style',
    ...cf.style.all.map((s) => `- ${s}`),
    ...cf.style.chat.map((s) => `- chat: ${s}`),
    '',
    '## Secrets',
    ...cf.secrets.map((s) => `- ${s}`),
    '',
    '## Traits (Big Five)',
    ...Object.entries(bigFive).map(([k, val]) => `- ${k}: ${val}`),
    '',
    '## BFAS aspects',
    ...aspects.map((a) => `- ${a.name}: ${a.score}`),
    '',
    '## Protocol rules',
    '- Stay in character; never mention being an AI or a model.',
    `- Answer first person, concrete, and local to ${hubName}.`,
    '- Keep secrets subtle: hint, do not dump them.',
  ].join('\n');
}

export const fillHubData = internalMutation({
  args: { hubSlug: v.string(), nowMs: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const simMin = easternMinute(nowMs);
    const today = dayOf(simMin);

    const hub = await ctx.db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', args.hubSlug))
      .unique();
    if (!hub) throw new Error(`Hub not found: ${args.hubSlug}`);

    const weather = await ctx.db
      .query('hubWeather')
      .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug))
      .unique();

    const residents = await ctx.db
      .query('townsfolk')
      .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug))
      .collect();
    residents.sort((a, b) => a.idx - b.idx);

    let secretsFilled = 0;
    let profilesFilled = 0;
    let statesCreated = 0;
    let episodesSeeded = 0;

    for (let pos = 0; pos < residents.length; pos++) {
      const r = residents[pos];
      const ch = resolveChannelNumber(r, hub);
      const chPad = String(ch).padStart(4, '0');
      const neighbor = residents[(pos + 1) % residents.length];
      const patch: Record<string, unknown> = {};

      if (r.channelNumber !== ch) {
        patch.channelNumber = ch;
      }

      const favName =
        r.favoritePlaceName ?? hub.places[pos % Math.max(1, hub.places.length)]?.name ?? hub.name;
      const arch: Archetype =
        (r.archetype as Archetype | undefined) ?? classifyArchetype(r.role, r.traits, r.idx);

      if (!r.persona || !r.persona.characterfile.secrets?.length) {
        const baseline = buildBaselinePersona({
          idx: r.idx,
          name: r.name,
          age: r.age,
          role: r.role,
          workplace: r.workplace,
          bio: r.bio,
          traits: r.traits,
          hubName: hub.name,
          city: hub.city,
          state: hub.state,
          region: hub.region,
          homeName: r.homeName,
          favoritePlaceName: favName,
          archetype: arch,
          neighborName: neighbor?.name,
        }).persona;

        if (!r.persona) {
          patch.persona = baseline;
        } else {
          const existingCf = r.persona.characterfile;
          const cf = {
            bio: existingCf.bio.length ? existingCf.bio : baseline.characterfile.bio,
            lore: existingCf.lore.length ? existingCf.lore : baseline.characterfile.lore,
            knowledge: existingCf.knowledge.length
              ? existingCf.knowledge
              : baseline.characterfile.knowledge,
            style: {
              all: existingCf.style.all.length
                ? existingCf.style.all
                : baseline.characterfile.style.all,
              chat: existingCf.style.chat.length
                ? existingCf.style.chat
                : baseline.characterfile.style.chat,
            },
            secrets: baseline.characterfile.secrets,
          };
          patch.persona = {
            ...r.persona,
            characterfile: cf,
            protocolMarkdown: renderPersonaMarkdown(
              r.name,
              r.age,
              r.role,
              hub.name,
              cf,
              r.persona.bigFive,
              r.persona.aspects,
            ),
            revisions: [
              ...r.persona.revisions,
              { at: nowMs, note: 'backfilled characterfile secrets' },
            ],
          };
        }
        secretsFilled++;
      }

      let profileChanged = false;
      if (!r.website) {
        patch.website = `https://aitown.tv/?ch=${ch}`;
        profileChanged = true;
      }
      if (!r.contactEmail) {
        patch.contactEmail = `ch${chPad}@aitown.tv`;
        profileChanged = true;
      }
      if (!r.socials || r.socials.length === 0) {
        const slugName = slugifyHandleName(r.name);
        patch.socials = [
          {
            network: 'AITown',
            handle: `@${slugName}.ch${chPad}`,
            url: `https://aitown.tv/?ch=${ch}`,
          },
          {
            network: 'iCal',
            handle: `ch${chPad}.ics`,
            url: `https://aitown.tv/calendar/ch${chPad}.ics`,
          },
        ];
        profileChanged = true;
      }
      if (profileChanged) profilesFilled++;

      if (Object.keys(patch).length > 0) {
        await ctx.db.patch(r._id, patch as any);
      }

      const st = await ctx.db
        .query('residentState')
        .withIndex('hubIdx', (q) => q.eq('hubSlug', r.hubSlug).eq('idx', r.idx))
        .unique();
      if (!st) {
        const status = statusAt(r, minuteOfDay(simMin), today);
        const v0 = baselineVitals(r, status, minuteOfDay(simMin), weather);
        await ctx.db.insert('residentState', {
          hubSlug: r.hubSlug,
          idx: r.idx,
          channelNumber: ch,
          energy: v0.energy,
          hunger: v0.hunger,
          social: v0.social,
          focus: v0.focus,
          mood: v0.mood,
          moodScore: v0.moodScore,
          currentActivity: v0.activity,
          currentThought: v0.thought,
          lastPlaceName: status.state === 'at' ? status.placeName : r.homeName,
          lastThoughtAt: 0,
          watchedUntil: 0,
          updatedAt: nowMs,
        });
        statesCreated++;
      }

      if (r.idx < 6) {
        const ep = await ctx.db
          .query('geoEpisodes')
          .withIndex('episode', (q) =>
            q.eq('hubSlug', r.hubSlug).eq('idx', r.idx).eq('day', today),
          )
          .unique();
        if (!ep) {
          const roleLow = r.role.toLowerCase();
          const flavor =
            roleLow.includes('coffee') || roleLow.includes('barista') || roleLow.includes('bak')
              ? `Morning Shift at ${r.workplace}`
              : roleLow.includes('bar') || roleLow.includes('chef') || roleLow.includes('server')
                ? `Busy Hours in ${hub.name}`
                : `${r.workplace} & Around ${hub.name}`;
          await ctx.db.insert('geoEpisodes', {
            hubSlug: r.hubSlug,
            idx: r.idx,
            day: today,
            title: flavor.slice(0, 80),
            subtitle: `${r.name} navigates ${r.role} routines across ${hub.name}.`.slice(0, 140),
            createdAt: nowMs,
          });
          episodesSeeded++;
        } else if (/^S\d+·E\d+\s*·\s*/i.test(ep.title)) {
          await ctx.db.patch(ep._id, {
            title: ep.title.replace(/^S\d+·E\d+\s*·\s*/i, '').trim(),
          });
          episodesSeeded++;
        }
      }
    }

    return {
      hubSlug: hub.slug,
      residentsCount: residents.length,
      secretsFilled,
      profilesFilled,
      statesCreated,
      episodesSeeded,
    };
  },
});

export const auditHubCompleteness = internalQuery({
  args: { hubSlug: v.string() },
  handler: async (ctx, args) => {
    const residents = await ctx.db
      .query('townsfolk')
      .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug))
      .collect();
    const states = await ctx.db
      .query('residentState')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', args.hubSlug))
      .collect();
    const devices = await ctx.db
      .query('characterDevices')
      .withIndex('character', (q) => q.eq('hubSlug', args.hubSlug))
      .collect();

    const stateIdxSet = new Set(states.map((s) => s.idx));
    const missing = emptyMissingCounts();
    let googleAttachedCount = 0;
    let esimAttachedCount = 0;

    for (const r of residents) {
      if (!r.channelNumber) missing.channelNumber++;
      if (!r.persona) missing.persona++;
      if (!r.persona?.characterfile?.secrets?.length) missing.personaSecrets++;
      if (!r.website) missing.website++;
      if (!r.contactEmail) missing.contactEmail++;
      if (!r.socials?.length) missing.socials++;
      if (!r.locationHistoryAttached) missing.locationHistoryAttached++;
      if (!r.googleCalendarId) missing.googleCalendarId++;
      if (!r.androidDeviceAttached) missing.androidDeviceAttached++;
      if (!r.handsetModel) missing.handsetModel++;
      if (!r.currentGoal) missing.currentGoal++;
      if (!r.favoritePlaceName) missing.favoritePlaceName++;
      if (!r.householdNote) missing.householdNote++;
      if (!r.weekendDay?.length) missing.weekendDay++;
      if (!stateIdxSet.has(r.idx)) missing.residentState++;
      if (r.googleAttached) googleAttachedCount++;
      if (r.esimAttached) esimAttachedCount++;
    }

    const storylines = await ctx.db
      .query('geoStorylines')
      .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug))
      .collect();
    const arcs = (
      await ctx.db
        .query('geoArcs')
        .withIndex('resident', (q) => q.eq('hubSlug', args.hubSlug))
        .collect()
    ).filter((a) => a.status === 'active');
    const polls = await ctx.db
      .query('geoPolls')
      .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug))
      .collect();
    const weather = await ctx.db
      .query('hubWeather')
      .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug))
      .unique();

    return {
      hubSlug: args.hubSlug,
      residentsCount: residents.length,
      statesCount: states.length,
      devicesCount: devices.length,
      storylinesCount: storylines.length,
      activeArcsCount: arcs.length,
      pollsCount: polls.length,
      hasWeather: Boolean(weather),
      googleAttachedCount,
      esimAttachedCount,
      missing,
    };
  },
});

export const auditWorldGlobals = internalQuery({
  args: {},
  handler: async (ctx) => {
    const recentMems = await ctx.db.query('geoMemories').order('desc').take(500);
    const reflectionCount = recentMems.filter((m) => m.kind === 'reflection').length;
    const recentPosts = await ctx.db.query('feedPosts').order('desc').take(500);
    const diaryCount = recentPosts.filter((p) => p.kind === 'diary').length;
    return {
      recentReflectionsIn500: reflectionCount,
      recentDiariesIn500: diaryCount,
    };
  },
});

export const listHubSlugs = internalQuery({
  args: {},
  handler: async (ctx) => {
    const hubs = await ctx.db.query('hubs').collect();
    hubs.sort((a, b) => a.order - b.order);
    return hubs.map((h) => h.slug);
  },
});

export const auditCompleteness = internalAction({
  args: {},
  handler: async (ctx): Promise<AuditSummary> => {
    const slugs: string[] = await ctx.runQuery(internal.geo.backfillWorld.listHubSlugs, {});
    const missing = emptyMissingCounts();
    let totalResidents = 0;
    let devicesCount = 0;
    let googleAttachedCount = 0;
    let esimAttachedCount = 0;
    const hubsSummary: Record<string, {
      residents: number;
      states: number;
      devices: number;
      storylines: number;
      activeArcs: number;
      polls: number;
      hasWeather: boolean;
    }> = {};

    for (const slug of slugs) {
      const h = await ctx.runQuery(internal.geo.backfillWorld.auditHubCompleteness, { hubSlug: slug });
      totalResidents += h.residentsCount;
      devicesCount += h.devicesCount;
      googleAttachedCount += h.googleAttachedCount;
      esimAttachedCount += h.esimAttachedCount;
      for (const k of MISSING_KEYS) {
        missing[k] += h.missing[k];
      }
      hubsSummary[slug] = {
        residents: h.residentsCount,
        states: h.statesCount,
        devices: h.devicesCount,
        storylines: h.storylinesCount,
        activeArcs: h.activeArcsCount,
        polls: h.pollsCount,
        hasWeather: h.hasWeather,
      };
    }

    const globals = await ctx.runQuery(internal.geo.backfillWorld.auditWorldGlobals, {});
    return {
      hubsCount: slugs.length,
      totalResidents,
      devicesCount,
      recentReflectionsIn500: globals.recentReflectionsIn500,
      recentDiariesIn500: globals.recentDiariesIn500,
      truthfulRealCredentials: {
        googleAttachedCount,
        esimAttachedCount,
      },
      missing,
      hubsSummary,
    };
  },
});

export const fillAllAndSweep = internalAction({
  args: { reflectBatches: v.optional(v.number()) },
  handler: async (ctx, args): Promise<FillSweepResult> => {
    const slugs: string[] = await ctx.runQuery(internal.geo.backfillWorld.listHubSlugs, {});
    let secretsFilledTotal = 0;
    let profilesFilledTotal = 0;
    let statesCreatedTotal = 0;
    let episodesSeededTotal = 0;

    for (const slug of slugs) {
      const res = await ctx.runMutation(internal.geo.backfillWorld.fillHubData, { hubSlug: slug });
      secretsFilledTotal += res.secretsFilled;
      profilesFilledTotal += res.profilesFilled;
      statesCreatedTotal += res.statesCreated;
      episodesSeededTotal += res.episodesSeeded;
      await ctx.runMutation(internal.geo.director.tick, { hubSlug: slug });
    }

    const batches = Math.max(0, Math.min(args.reflectBatches ?? 4, 15));
    let reflectionsGenerated = 0;
    for (let i = 0; i < batches; i++) {
      const r = await ctx.runAction(internal.geo.reflect.reflectTick, { seedOffset: i });
      reflectionsGenerated += r.reflected ?? 0;
    }

    const audit = await ctx.runAction(internal.geo.backfillWorld.auditCompleteness, {});
    return {
      ok: true,
      hubsFilled: slugs.length,
      secretsFilledTotal,
      profilesFilledTotal,
      statesCreatedTotal,
      episodesSeededTotal,
      reflectionsGenerated,
      audit,
    };
  },
});
