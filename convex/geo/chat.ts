import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { action, internalAction, internalMutation, internalQuery } from '../_generated/server';
import { Doc } from '../_generated/dataModel';
import { requireAdminToken } from './admin';
import { chat, parseDialogue } from './llm';
import { personaPrompt } from './persona';
import { formatTownTime, minuteOfDay, statusAt, townDate, dayOf } from './geometry';
import { bumpSimStats, easternMinute } from './sim';

export const context = internalQuery({
  args: { chatId: v.id('geoChats') },
  handler: async (ctx, args) => {
    const chatDoc = await ctx.db.get(args.chatId);
    if (!chatDoc) throw new Error('chat not found');
    const hub = await ctx.db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', chatDoc.hubSlug))
      .unique();
    const weather = await ctx.db
      .query('hubWeather')
      .withIndex('hub', (q) => q.eq('hubSlug', chatDoc.hubSlug))
      .unique();
    const nowMs = Date.now();
    const events = await ctx.db
      .query('townEvents')
      .withIndex('hub', (q) => q.eq('hubSlug', chatDoc.hubSlug))
      .order('desc')
      .take(3);
    const activeEvent = events.find((e) => e.activeUntil > nowMs) ?? null;

    const feedsRaw = await (ctx.db as any)
      .query('localFeedItems')
      .withIndex('publishedAt')
      .order('desc')
      .take(25);
    const activeFeeds = (Array.isArray(feedsRaw) ? feedsRaw : []).filter(
      (f: any) =>
        (!f.expiresAt || f.expiresAt > nowMs) &&
        (f.hubSlug === chatDoc.hubSlug || f.hubSlug === 'network'),
    );
    const localFeedHeadlines: string[] = [
      ...activeFeeds.filter((f: any) => f.hubSlug === chatDoc.hubSlug),
      ...activeFeeds.filter((f: any) => f.hubSlug === 'network'),
    ]
      .slice(0, 2)
      .map((f: any) => `${String(f.source ?? '').toUpperCase()}: ${String(f.title ?? '')}`);

    const people: (Doc<'townsfolk'> | null)[] = [];
    const memoriesByIdx: Record<number, string[]> = {};
    for (const key of chatDoc.agentKeys) {
      const [slug, idxStr] = key.split(':');
      const idx = Number(idxStr);
      const agent = await ctx.db
        .query('townsfolk')
        .withIndex('hubIdx', (q) => q.eq('hubSlug', slug).eq('idx', idx))
        .unique();
      people.push(agent);
      if (agent) {
        const mems = await ctx.db
          .query('geoMemories')
          .withIndex('resident', (q) => q.eq('hubSlug', slug).eq('idx', idx))
          .order('desc')
          .take(3);
        memoriesByIdx[idx] = mems.map((m) => m.text);
      }
    }

    let relationship: Doc<'relationships'> | null = null;
    if (people[0] && people[1]) {
      const aIdx = Math.min(people[0].idx, people[1].idx);
      const bIdx = Math.max(people[0].idx, people[1].idx);
      relationship = await ctx.db
        .query('relationships')
        .withIndex('pair', (q) => q.eq('hubSlug', chatDoc.hubSlug).eq('aIdx', aIdx).eq('bIdx', bIdx))
        .unique();
    }

    // B3 — if this pair has an active storyline arc with a due beat, hand the
    // beat to the conversation prompt so the chat plays the scene. Derived
    // entirely from the real geoArcs row; never invented.
    let arcBeat: { title: string; stageName: string; beat: string } | null = null;
    if (people[0] && people[1]) {
      const aIdx2 = Math.min(people[0].idx, people[1].idx);
      const bIdx2 = Math.max(people[0].idx, people[1].idx);
      const arc = await ctx.db
        .query('geoArcs')
        .withIndex('pair', (q) => q.eq('hubSlug', chatDoc.hubSlug).eq('aIdx', aIdx2).eq('bIdx', bIdx2))
        .unique();
      if (arc && arc.status === 'active' && arc.beatReady && arc.beat) {
        arcBeat = { title: arc.title, stageName: arc.stageName, beat: arc.beat };
      }
    }

    const recent = await ctx.db
      .query('geoChats')
      .withIndex('hub', (q) => q.eq('hubSlug', chatDoc.hubSlug))
      .order('desc')
      .take(25);
    const keys = chatDoc.agentKeys;
    const prior =
      recent.find(
        (c) =>
          c._id !== chatDoc._id &&
          c.status === 'done' &&
          c.transcript.length > 0 &&
          keys.every((k) => c.agentKeys.includes(k)),
      ) ?? null;

    return {
      chat: chatDoc,
      hub,
      weather,
      activeEvent,
      localFeedHeadlines,
      relationship,
      memoriesByIdx,
      people: people.filter(Boolean) as Doc<'townsfolk'>[],
      prior,
      arcBeat,
    };
  },
});

function locationLine(hub: Doc<'hubs'> | null, placeName: string) {
  const place = hub?.places.find((p) => p.name === placeName);
  return place ? `${place.name} (${place.kind}) — ${place.address || `${hub?.city}, ${hub?.state}`}` : placeName;
}

export const saveTranscript = internalMutation({
  args: {
    chatId: v.id('geoChats'),
    transcript: v.array(v.object({ speaker: v.string(), text: v.string() })),
    status: v.string(),
    error: v.optional(v.string()),
    updateSocial: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const prev = await ctx.db.get(args.chatId);
    const newlyDone = prev?.status !== 'done' && args.status === 'done';
    await ctx.db.patch(args.chatId, {
      transcript: args.transcript,
      status: args.status,
      error: args.error,
    });
    if (newlyDone) {
      await bumpSimStats(ctx, { chats: 1 });
    }

    if (!args.updateSocial || args.status !== 'done' || !args.transcript.length) return;
    const chatDoc = await ctx.db.get(args.chatId);
    if (!chatDoc || chatDoc.agentKeys.length < 2) return;
    let addedMemories = 0;

    // B3 polish — a played beat is consumed: clear beatReady so the same beat
    // can't re-inject into later chats before the arc's next advance tick, and
    // write it as a real memory (importance 6) for both participants.
    if (chatDoc.agentKeys.length >= 2) {
      const [pkA, pkB] = chatDoc.agentKeys;
      const [pSlug, pA] = pkA.split(':');
      const pB = Number(pkB.split(':')[1]);
      const aIdx = Math.min(Number(pA), pB);
      const bIdx = Math.max(Number(pA), pB);
      const arc = await ctx.db
        .query('geoArcs')
        .withIndex('pair', (q) => q.eq('hubSlug', pSlug).eq('aIdx', aIdx).eq('bIdx', bIdx))
        .unique();
      if (arc && arc.status === 'active' && arc.beatReady && arc.beat) {
        await ctx.db.patch(arc._id, { beatReady: false });
        const played = `${arc.stageName}: ${arc.beat}`;
        for (const meIdx of [aIdx, bIdx]) {
          await ctx.db.insert('geoMemories', {
            hubSlug: pSlug,
            idx: meIdx,
            kind: 'event',
            text: `Storyline beat played with ${chatDoc.names.find((n) => true)} — ${played.slice(0, 160)}`,
            importance: 6,
            placeName: chatDoc.placeName,
            simMinute: chatDoc.simMinute,
            createdAt: Date.now(),
          });
          addedMemories += 1;
        }
      }
    }

    const now = Date.now();
    const [kA, kB] = chatDoc.agentKeys;
    const [slugA, idxAStr] = kA.split(':');
    const [, idxBStr] = kB.split(':');
    const idxA = Number(idxAStr);
    const idxB = Number(idxBStr);
    const [nameA, nameB] = chatDoc.names;
    const snippet = args.transcript.map((t) => `${t.speaker}: "${t.text}"`).slice(0, 2).join(' / ');

    // Write episodic memories for both residents + boost social vitals.
    for (const [meIdx, otherIdx, otherName] of [
      [idxA, idxB, nameB],
      [idxB, idxA, nameA],
    ] as const) {
      await ctx.db.insert('geoMemories', {
        hubSlug: slugA,
        idx: meIdx,
        kind: 'chat',
        text: `Ran into ${otherName} at ${chatDoc.placeName}: ${snippet.slice(0, 160)}`,
        importance: 6,
        withIdx: otherIdx,
        withName: otherName,
        placeName: chatDoc.placeName,
        simMinute: chatDoc.simMinute,
        createdAt: now,
      });
      addedMemories += 1;
      const st = await ctx.db
        .query('residentState')
        .withIndex('hubIdx', (q) => q.eq('hubSlug', slugA).eq('idx', meIdx))
        .unique();
      if (st) {
        await ctx.db.patch(st._id, {
          social: Math.min(99, st.social + 14),
          currentThought: `Still thinking about catching up with ${otherName.split(' ')[0]} at ${chatDoc.placeName}.`,
          currentActivity: `talking with ${otherName} at ${chatDoc.placeName}`,
          lastThoughtAt: now,
          updatedAt: now,
        });
      }
    }

    // Update or create relationship edge.
    const aIdx = Math.min(idxA, idxB);
    const bIdx = Math.max(idxA, idxB);
    const aName = aIdx === idxA ? nameA : nameB;
    const bName = aIdx === idxA ? nameB : nameA;
    const rel = await ctx.db
      .query('relationships')
      .withIndex('pair', (q) => q.eq('hubSlug', slugA).eq('aIdx', aIdx).eq('bIdx', bIdx))
      .unique();
    if (rel) {
      const nextFam = Math.min(100, rel.familiarity + 9);
      const nextAff = Math.min(100, rel.affinity + 4);
      const label = nextAff >= 75 ? 'Close Friend' : nextFam >= 55 ? 'Regular' : rel.label;
      await ctx.db.patch(rel._id, {
        familiarity: nextFam,
        affinity: nextAff,
        label,
        summary: `Last talked at ${chatDoc.placeName}: ${args.transcript[args.transcript.length - 1]?.text.slice(0, 110)}`,
        lastChatAt: now,
      });
    } else {
      await ctx.db.insert('relationships', {
        hubSlug: slugA,
        aIdx,
        bIdx,
        aName,
        bName,
        label: 'Acquaintance',
        affinity: 52,
        familiarity: 28,
        summary: `Met at ${chatDoc.placeName}.`,
        lastChatAt: now,
      });
    }
    if (addedMemories) {
      await bumpSimStats(ctx, { memories: addedMemories });
    }
  },
});

type ChatContextResult = {
  chat: Doc<'geoChats'>;
  hub: Doc<'hubs'> | null;
  weather: Doc<'hubWeather'> | null;
  activeEvent: Doc<'townEvents'> | null;
  localFeedHeadlines?: string[];
  relationship: Doc<'relationships'> | null;
  memoriesByIdx: Record<number, string[]>;
  people: Doc<'townsfolk'>[];
  prior: Doc<'geoChats'> | null;
  arcBeat: { title: string; stageName: string; beat: string } | null;
};

export const run = internalAction({
  args: { chatId: v.id('geoChats') },
  handler: async (ctx, args): Promise<void> => {
    const {
      chat: chatDoc,
      hub,
      weather,
      activeEvent,
      localFeedHeadlines,
      relationship,
      memoriesByIdx,
      people,
      prior,
      arcBeat,
    }: ChatContextResult = await ctx.runQuery(internal.geo.chat.context, {
      chatId: args.chatId,
    });
    if (people.length < 2) {
      await ctx.runMutation(internal.geo.chat.saveTranscript, {
        chatId: args.chatId,
        transcript: [],
        status: 'error',
        error: 'missing residents',
      });
      return;
    }
    const [a, b] = people;
    const time = formatTownTime(minuteOfDay(chatDoc.simMinute));
    const date = townDate(dayOf(chatDoc.simMinute));
    const where = locationLine(hub, chatDoc.placeName);
    const memA = memoriesByIdx[a.idx] ?? [];
    const memB = memoriesByIdx[b.idx] ?? [];

    const system = [
      `You are ${a.name}, ${a.age}, ${a.role} in ${hub?.name ?? ''}, ${hub?.state ?? ''}. ${a.bio}`,
      `${b.name}, ${b.age}, ${b.role}, is standing next to you. ${b.bio}`,
      ...personaPrompt(a).slice(0, 3),
      ...personaPrompt(b).slice(0, 3),
      `It is ${time} on ${date.label}. You are both at ${where}.`,
      weather ? `Current weather outside: ${Math.round(weather.tempF)}°F, ${weather.condition}.` : '',
      activeEvent ? `Local town happening: ${activeEvent.title} — ${activeEvent.description}` : '',
      localFeedHeadlines && localFeedHeadlines.length
        ? `Local Carolinas bulletin: ${localFeedHeadlines.join(' | ')}`
        : '',
      relationship ? `Relationship between them: ${relationship.label} (${relationship.summary}).` : '',
      arcBeat
        ? `STORYLINE SCENE — "${arcBeat.title}" (chapter: ${arcBeat.stageName}). Weave this beat into the conversation naturally: ${arcBeat.beat}`
        : '',
      memA.length ? `${a.name} remembers: ${memA[0]}` : '',
      memB.length ? `${b.name} remembers: ${memB[0]}` : '',
      ...(prior
        ? [
            `Earlier they ran into each other and said:`,
            ...prior.transcript.slice(-2).map((line) => `${line.speaker}: ${line.text}`),
            `Continue naturally without repeating earlier lines.`,
          ]
        : []),
      `Write 6 lines of natural spoken dialogue, alternating speakers, in exactly this format:`,
      `${a.name}: <line>`,
      `${b.name}: <line>`,
      `Rules: each line under 20 words, concrete to this town, weather, and place, no narration, no stage directions, no markdown.`,
    ]
      .filter(Boolean)
      .join('\n');

    try {
      const { text } = await chat(
        [
          { role: 'system', content: system },
          {
            role: 'user',
            content: `${a.name} notices ${b.name} and strikes up a conversation. Begin.`,
          },
        ],
        240,
        0.92,
        'hero',
        'batch',
        { ctx, channelNumber: a.channelNumber, operation: 'pair_chat' },
      );
      const transcript = parseDialogue(text, [a.name, b.name]);
      await ctx.runMutation(internal.geo.chat.saveTranscript, {
        chatId: args.chatId,
        transcript,
        status: transcript.length ? 'done' : 'error',
        error: transcript.length ? undefined : 'could not parse dialogue',
        updateSocial: true,
      });
    } catch (e) {
      await ctx.runMutation(internal.geo.chat.saveTranscript, {
        chatId: args.chatId,
        transcript: [],
        status: 'error',
        error: String(e).slice(0, 400),
      });
    }
  },
});

export const markAttempt = internalMutation({
  args: { chatId: v.id('geoChats') },
  handler: async (ctx, args) => {
    const doc = await ctx.db.get(args.chatId);
    if (!doc) return 99;
    const attempts = (doc.attempts ?? 0) + 1;
    await ctx.db.patch(args.chatId, { attempts, status: 'pending' });
    return attempts;
  },
});

type AgentContextResult = {
  agent: Doc<'townsfolk'> | null;
  hub: Doc<'hubs'> | null;
  weather: Doc<'hubWeather'> | null;
  state: Doc<'residentState'> | null;
  memories: Doc<'geoMemories'>[];
  clock: { minute: number; minuteOfDay: number; day: number };
};

export const ASK_MAX_QUESTION_CHARS = 400;
export const ASK_COOLDOWN_MS = 15_000;
export const ASK_GLOBAL_WINDOW_MS = 3_600_000;
export const ASK_GLOBAL_HOURLY_CAP = 30;

export function evaluateAskRateLimit(args: {
  recentHumanChats: Array<{ agentKeys?: string[]; createdAt: number }>;
  agentKey: string;
  nowMs: number;
}): { allowed: true } | { allowed: false; reason: string } {
  const inWindow = args.recentHumanChats.filter(
    (c) => args.nowMs - c.createdAt < ASK_GLOBAL_WINDOW_MS,
  );
  const perResidentHit = inWindow.some(
    (c) =>
      Array.isArray(c.agentKeys) &&
      c.agentKeys.includes(args.agentKey) &&
      args.nowMs - c.createdAt < ASK_COOLDOWN_MS,
  );
  if (perResidentHit) {
    return {
      allowed: false,
      reason: 'Rate limited: please wait 15 seconds before asking this resident again.',
    };
  }
  if (inWindow.length >= ASK_GLOBAL_HOURLY_CAP) {
    return {
      allowed: false,
      reason: 'Rate limited: call-in line hourly capacity reached, please try again shortly.',
    };
  }
  return { allowed: true };
}

export const checkAskRateLimit = internalMutation({
  args: { agentKey: v.string(), nowMs: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const recentHumanChats = await ctx.db
      .query('geoChats')
      .withIndex('kindTime', (q) =>
        q.eq('kind', 'human').gte('createdAt', nowMs - ASK_GLOBAL_WINDOW_MS),
      )
      .order('desc')
      .take(ASK_GLOBAL_HOURLY_CAP + 5);
    const verdict = evaluateAskRateLimit({
      recentHumanChats,
      agentKey: args.agentKey,
      nowMs,
    });
    if (!verdict.allowed) {
      throw new Error(verdict.reason);
    }
    return { ok: true };
  },
});

export const askAgent = action({
  args: {
    hubSlug: v.string(),
    idx: v.number(),
    question: v.string(),
    token: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{ reply: string; agentName: string; placeName: string; hubSlug: string }> => {
    if (args.token !== undefined) {
      requireAdminToken(args.token);
    }
    const q = args.question.trim().slice(0, ASK_MAX_QUESTION_CHARS);
    if (!q) throw new Error('Ask something first.');
    if (args.token === undefined) {
      await ctx.runMutation(internal.geo.chat.checkAskRateLimit, {
        agentKey: `${args.hubSlug}:${args.idx}`,
      });
    }
    const data: AgentContextResult = await ctx.runQuery(internal.geo.chat.agentContext, {
      hubSlug: args.hubSlug,
      idx: args.idx,
    });
    if (!data.agent) throw new Error('Resident not found');
    const agent = data.agent;
    const hub = data.hub;
    const clock = data.clock;
    const status = statusAt(agent, clock.minuteOfDay, clock.day);
    const placeName =
      status.state === 'at'
        ? status.placeName
        : status.state === 'walking'
          ? `walking from ${status.fromName} to ${status.toName}`
          : agent.homeName;
    const time = formatTownTime(clock.minuteOfDay);
    const system = [
      `You are ${agent.name}, ${agent.age}, ${agent.role} in ${hub?.name ?? agent.hubName}, ${hub?.state ?? ''}.`,
      agent.bio,
      `You are ${agent.traits.join(', ')}.`,
      ...personaPrompt(agent),
      data.weather ? `Current weather: ${Math.round(data.weather.tempF)}°F, ${data.weather.condition}.` : '',
      data.state ? `Your current mood is ${data.state.mood} and you were just thinking: "${data.state.currentThought}"` : '',
      data.memories.length ? `Recent memories:\n${data.memories.map((m) => `- ${m.text}`).join('\n')}` : '',
      `Right now it is ${time} (${townDate(dayOf(clock.minute)).label}) and you are at ${locationLine(hub ?? null, placeName)}.`,
      `Stay in character. Answer in 2–4 sentences, first person, concrete and local. Never mention being an AI or a model.`,
    ]
      .filter(Boolean)
      .join('\n');

    const { text } = await chat(
      [
        { role: 'system', content: system },
        { role: 'user', content: q },
      ],
      550,
      0.75,
      'hero',
      'normal',
      { ctx, channelNumber: agent.channelNumber, operation: 'ask_agent' },
    );
    await ctx.runMutation(internal.geo.chat.recordHumanChat, {
      hubSlug: args.hubSlug,
      hubName: agent.hubName,
      placeName,
      agentName: agent.name,
      agentKey: `${args.hubSlug}:${args.idx}`,
      idx: args.idx,
      question: q,
      reply: text,
      simMinute: clock.minute,
    });
    return { reply: text, agentName: agent.name, placeName, hubSlug: args.hubSlug };
  },
});

export const agentContext = internalQuery({
  args: { hubSlug: v.string(), idx: v.number() },
  handler: async (ctx, args) => {
    const agent = await ctx.db
      .query('townsfolk')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', args.hubSlug).eq('idx', args.idx))
      .unique();
    const hub = await ctx.db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', args.hubSlug))
      .unique();
    const weather = await ctx.db
      .query('hubWeather')
      .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug))
      .unique();
    const state = await ctx.db
      .query('residentState')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', args.hubSlug).eq('idx', args.idx))
      .unique();
    const memories = await ctx.db
      .query('geoMemories')
      .withIndex('resident', (q) => q.eq('hubSlug', args.hubSlug).eq('idx', args.idx))
      .order('desc')
      .take(4);
    const minute = easternMinute(Date.now());
    return {
      agent,
      hub,
      weather,
      state,
      memories,
      clock: { minute, minuteOfDay: minuteOfDay(minute), day: dayOf(minute) },
    };
  },
});

export const recordHumanChat = internalMutation({
  args: {
    hubSlug: v.string(),
    hubName: v.string(),
    placeName: v.string(),
    agentName: v.string(),
    agentKey: v.string(),
    idx: v.number(),
    question: v.string(),
    reply: v.string(),
    simMinute: v.number(),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    await ctx.db.insert('geoChats', {
      hubSlug: args.hubSlug,
      hubName: args.hubName,
      placeId: 'human',
      placeName: args.placeName,
      kind: 'human',
      names: [args.agentName, 'Viewer'],
      agentKeys: [args.agentKey],
      transcript: [
        { speaker: 'Viewer', text: args.question },
        { speaker: args.agentName, text: args.reply },
      ],
      status: 'done',
      simMinute: args.simMinute,
      createdAt: now,
    });
    await ctx.db.insert('geoMemories', {
      hubSlug: args.hubSlug,
      idx: args.idx,
      kind: 'human',
      text: `Spoke with a viewer who asked "${args.question.slice(0, 70)}": replied "${args.reply.slice(0, 90)}"`,
      importance: 7,
      withName: 'Viewer',
      placeName: args.placeName,
      simMinute: args.simMinute,
      createdAt: now,
    });
  },
});
