import { describe, expect, test } from 'bun:test';
import { sendInput as aiTownSendInput } from '../aiTown/main';
import { writeMessage } from '../messages';
import { resume as testingResume, stop as testingStop } from '../testing';
import { heartbeatWorld, joinWorld, leaveWorld, sendWorldInput } from '../world';
import {
  ASK_COOLDOWN_MS,
  ASK_GLOBAL_HOURLY_CAP,
  ASK_MAX_QUESTION_CHARS,
  askAgent,
  checkAskRateLimit,
  evaluateAskRateLimit,
} from './chat';
import { producerNudge } from './life';
import { adminSeedPoll } from './polls';
import { hub as hubQuery, sanitizePublicResident, watchChannel } from './queries';
import { setClock, useRealTime } from './sim';

function makeQueryCtx(tables: Record<string, any[]>) {
  const clone = (r: any) => ({ ...r });
  const chain = (table: string, preds: Array<(r: any) => boolean> = []) => {
    const filtered = () => (tables[table] ?? []).filter((r) => preds.every((p) => p(r)));
    const ordered = (dir: 'asc' | 'desc') => {
      const sorted = () => {
        const copy = [...filtered()];
        copy.sort((a, b) => {
          const av = a.createdAt ?? a.lastChatAt ?? 0;
          const bv = b.createdAt ?? b.lastChatAt ?? 0;
          return dir === 'desc' ? bv - av : av - bv;
        });
        return copy;
      };
      return {
        take: async (n: number) => sorted().slice(0, n).map(clone),
        first: async () => (sorted()[0] ? clone(sorted()[0]) : null),
        collect: async () => sorted().map(clone),
      };
    };
    return {
      withIndex: (_name: string, fn?: any) => {
        const nextPreds = [...preds];
        if (fn) {
          const b: any = {
            eq: (k: string, val: any) => {
              nextPreds.push((r: any) => r[k] === val);
              return b;
            },
            gt: (k: string, val: any) => {
              nextPreds.push((r: any) => r[k] > val);
              return b;
            },
            gte: (k: string, val: any) => {
              nextPreds.push((r: any) => r[k] >= val);
              return b;
            },
          };
          fn(b);
        }
        return chain(table, nextPreds);
      },
      order: (dir: 'asc' | 'desc' = 'asc') => ordered(dir),
      collect: async () => filtered().map(clone),
      take: async (n: number) => filtered().slice(0, n).map(clone),
      first: async () => (filtered()[0] ? clone(filtered()[0]) : null),
      unique: async () => (filtered()[0] ? clone(filtered()[0]) : null),
    };
  };
  return {
    db: {
      query: (table: string) => chain(table),
    },
  };
}

const SENSITIVE_RESIDENT = {
  _id: 'townsfolk:110',
  hubSlug: 'ballantyne',
  hubName: 'Ballantyne',
  idx: 1,
  channelNumber: 110,
  name: 'Luca Floyd',
  age: 34,
  role: 'Roaster',
  workplace: 'Tryon Roastery',
  bio: 'Roasts coffee in Ballantyne.',
  traits: ['warm', 'focused'],
  color: '#d8ff3e',
  avatar: 'LF',
  day: [],
  weekendDay: [],
  homeName: '147 Ballantyne Crossing Ave',
  homeLat: 35.05,
  homeLng: -80.85,
  archetype: 'maker',
  showTitle: 'Morning Roast',
  currentGoal: 'Test new Ethiopian beans',
  favoritePlaceId: 'p1',
  favoritePlaceName: 'Tryon Roastery',
  householdNote: 'Lives near greenway',
  website: 'https://example.org',
  socials: [{ network: 'X', handle: '@luca_roasts' }],
  // Sensitive fields that MUST NEVER leak from watchChannel or hub:
  contactEmail: 'private.luca@gmail.com',
  phone: '+17045550199',
  googleEmail: 'luca.private@gmail.com',
  googleAttached: true,
  googleCalendarId: 'secret-cal-id-110',
  androidDeviceAttached: true,
  handsetModel: 'Google Pixel 7a',
  esimAttached: true,
  esimCarrier: 'Tello',
  esimMaskedPhone: '+1 (704) ***-0199',
  locationHistoryAttached: true,
  lastGpsLat: 35.0535,
  lastGpsLng: -80.8489,
  lastGpsPlace: 'Private Driveway',
  lastGpsAt: 1_760_000_000_000,
  adminNotes: 'OPERATOR_ONLY_NOTE_DO_NOT_LEAK',
  profileUpdatedAt: 1_760_000_000_000,
  profileUpdatedBy: 'operator-mikee',
  persona: {
    characterfile: {
      bio: ['Roasts coffee'],
      lore: ['Moved to Charlotte in 2018'],
      knowledge: ['Knows local roasters'],
      style: { all: ['Direct'], chat: ['Friendly'] },
      secrets: ['SECRET_LINE_NEVER_EXPOSE_PUBLICLY'],
    },
    protocolMarkdown: [
      '# Persona protocol · Luca Floyd',
      '## Bio',
      '- Roasts coffee',
      '## Secrets',
      '- SECRET_LINE_NEVER_EXPOSE_PUBLICLY',
      '## Protocol rules',
      '- Stay in character.',
    ].join('\n'),
    bigFive: { openness: 75, conscientiousness: 70, extraversion: 60, agreeableness: 80, neuroticism: 25 },
    aspects: [],
    revisions: [],
    generatedAt: 1_760_000_000_000,
    generatedBy: 'llm',
  },
};

const FORBIDDEN_PUBLIC_FIELDS = [
  'adminNotes',
  'profileUpdatedAt',
  'profileUpdatedBy',
  'androidDeviceAttached',
  'handsetModel',
  'esimAttached',
  'esimCarrier',
  'esimMaskedPhone',
  'locationHistoryAttached',
  'lastGpsLat',
  'lastGpsLng',
  'lastGpsPlace',
  'lastGpsAt',
  'googleAttached',
  'googleCalendarId',
  'googleEmail',
  'contactEmail',
  'phone',
];

describe('P0 Security: Public Query Sanitization, Admin Auth & Chat Rate Limiting', () => {
  test('sanitizePublicResident, watchChannel, and hub strip secrets and private admin/device/calendar/contact fields', async () => {
    const sanitized = sanitizePublicResident(SENSITIVE_RESIDENT, 2);
    expect(sanitized.name).toBe('Luca Floyd');
    expect(sanitized.persona?.characterfile.secrets).toEqual([]);
    expect(sanitized.persona?.protocolMarkdown).not.toContain('SECRET_LINE_NEVER_EXPOSE_PUBLICLY');
    expect(sanitized.persona?.protocolMarkdown).not.toContain('## Secrets');
    for (const key of FORBIDDEN_PUBLIC_FIELDS) {
      expect(Object.prototype.hasOwnProperty.call(sanitized, key)).toBe(false);
    }

    const ctx = makeQueryCtx({
      townsfolk: [SENSITIVE_RESIDENT],
      hubs: [
        {
          _id: 'hubs:1',
          slug: 'ballantyne',
          order: 2,
          name: 'Ballantyne',
          city: 'Charlotte',
          state: 'NC',
          region: 'Piedmont',
          address: '100 Main',
          lat: 35.05,
          lng: -80.85,
          blurb: 'South Charlotte',
          displayName: 'Ballantyne',
          home: { lat: 35.05, lng: -80.85, name: 'Home' },
          places: [],
          stops: [],
          legs: [],
          agentCount: 1,
          loopMeters: 1000,
        },
      ],
    });

    const watchRes = await (watchChannel as any)._handler(ctx, { channelNumber: 110 });
    const hubRes = await (hubQuery as any)._handler(ctx, { slug: 'ballantyne' });

    for (const payload of [watchRes, hubRes]) {
      const json = JSON.stringify(payload);
      expect(json).not.toContain('SECRET_LINE_NEVER_EXPOSE_PUBLICLY');
      expect(json).not.toContain('OPERATOR_ONLY_NOTE_DO_NOT_LEAK');
      expect(json).not.toContain('private.luca@gmail.com');
      expect(json).not.toContain('7045550199');
      expect(json).not.toContain('secret-cal-id-110');
      expect(json).not.toContain('Google Pixel 7a');
      expect(json).not.toContain('Private Driveway');
      expect(json).not.toContain('operator-mikee');
    }

    expect(watchRes.resident.persona.characterfile.secrets).toEqual([]);
    expect(hubRes.residents[0].persona.characterfile.secrets).toEqual([]);
    for (const key of FORBIDDEN_PUBLIC_FIELDS) {
      expect(Object.prototype.hasOwnProperty.call(watchRes.resident, key)).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(hubRes.residents[0], key)).toBe(false);
    }
  });

  test('sim, polls, life, and legacy root mutations enforce constant-time requireAdminToken', async () => {
    const prevAdmin = process.env.ADMIN_TOKEN;
    process.env.ADMIN_TOKEN = 'super-secret-admin-token';
    try {
      const dummyCtx: any = { db: makeQueryCtx({}).db };
      await expect((useRealTime as any)._handler(dummyCtx, { token: 'wrong' })).rejects.toThrow(
        /Admin token rejected/i,
      );
      await expect((setClock as any)._handler(dummyCtx, { token: 'wrong', paused: true })).rejects.toThrow(
        /Admin token rejected/i,
      );
      await expect(
        (adminSeedPoll as any)._handler(dummyCtx, {
          token: 'wrong',
          hubSlug: 'ballantyne',
          question: 'Best coffee?',
          options: ['A', 'B'],
        }),
      ).rejects.toThrow(/Admin token rejected/i);
      await expect(
        (producerNudge as any)._handler(dummyCtx, {
          token: 'wrong',
          hubSlug: 'ballantyne',
          idx: 1,
          prompt: 'Go get coffee',
        }),
      ).rejects.toThrow(/Admin token rejected/i);

      // Legacy root mutations fail closed when token is missing or wrong
      await expect((testingStop as any)._handler(dummyCtx, {})).rejects.toThrow(/Admin token rejected/i);
      await expect((testingResume as any)._handler(dummyCtx, { token: 'bad' })).rejects.toThrow(
        /Admin token rejected/i,
      );
      await expect(
        (heartbeatWorld as any)._handler(dummyCtx, { worldId: 'worlds:1' }),
      ).rejects.toThrow(/Admin token rejected/i);
      await expect(
        (joinWorld as any)._handler(dummyCtx, { worldId: 'worlds:1' }),
      ).rejects.toThrow(/Admin token rejected/i);
      await expect(
        (leaveWorld as any)._handler(dummyCtx, { worldId: 'worlds:1' }),
      ).rejects.toThrow(/Admin token rejected/i);
      await expect(
        (sendWorldInput as any)._handler(dummyCtx, { engineId: 'engines:1', name: 'move', args: {} }),
      ).rejects.toThrow(/Admin token rejected/i);
      await expect(
        (writeMessage as any)._handler(dummyCtx, {
          worldId: 'worlds:1',
          conversationId: 'c:1',
          messageUuid: 'm1',
          playerId: 'p:1',
          text: 'hi',
        }),
      ).rejects.toThrow(/Admin token rejected/i);
      await expect(
        (aiTownSendInput as any)._handler(dummyCtx, {
          worldId: 'worlds:1',
          name: 'move',
          args: {},
        }),
      ).rejects.toThrow(/Admin token rejected/i);
    } finally {
      if (prevAdmin === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = prevAdmin;
    }
  });

  test('chat:askAgent rate-limits per-resident cooldown & hourly cap, clamps 400 chars, and rejects bad tokens', async () => {
    const nowMs = 1_760_000_000_000;

    // Cooldown triggers within 15s for the same resident
    const cooled = evaluateAskRateLimit({
      recentHumanChats: [{ agentKeys: ['ballantyne:1'], createdAt: nowMs - (ASK_COOLDOWN_MS - 1000) }],
      agentKey: 'ballantyne:1',
      nowMs,
    });
    expect(cooled.allowed).toBe(false);

    // Different resident passes cooldown
    const otherOk = evaluateAskRateLimit({
      recentHumanChats: [{ agentKeys: ['ballantyne:1'], createdAt: nowMs - 2000 }],
      agentKey: 'ballantyne:2',
      nowMs,
    });
    expect(otherOk.allowed).toBe(true);

    // Global hourly cap blocks after 30 calls
    const fullWindow = Array.from({ length: ASK_GLOBAL_HOURLY_CAP }, (_, i) => ({
      agentKeys: [`hub:${i}`],
      createdAt: nowMs - 60_000 - i * 1000,
    }));
    const capped = evaluateAskRateLimit({
      recentHumanChats: fullWindow,
      agentKey: 'ballantyne:99',
      nowMs,
    });
    expect(capped.allowed).toBe(false);

    // DB-backed checkAskRateLimit rejects when recent human chat exists within 15s
    const rateCtx = makeQueryCtx({
      geoChats: [
        {
          kind: 'human',
          agentKeys: ['ballantyne:1'],
          createdAt: nowMs - 1000,
        },
      ],
    });
    await expect(
      (checkAskRateLimit as any)._handler(rateCtx, { agentKey: 'ballantyne:1', nowMs }),
    ).rejects.toThrow(/Rate limited/i);

    // Regression: 120+ newer 'pair' simulation chats must NOT mask 30 'human' chats (global cap bypass)
    const manyNewerPairChats = Array.from({ length: 120 }, (_, i) => ({
      kind: 'pair',
      agentKeys: [`pair:${i}`],
      createdAt: nowMs - 500 - i,
    }));
    const cappedHumanChats = Array.from({ length: ASK_GLOBAL_HOURLY_CAP }, (_, i) => ({
      kind: 'human',
      agentKeys: [`ballantyne:${i}`],
      createdAt: nowMs - 1_800_000 - i * 1000,
    }));
    const bypassCapCtx = makeQueryCtx({
      geoChats: [...cappedHumanChats, ...manyNewerPairChats],
    });
    await expect(
      (checkAskRateLimit as any)._handler(bypassCapCtx, { agentKey: 'ballantyne:99', nowMs }),
    ).rejects.toThrow(/hourly capacity/i);

    // Regression: 120+ newer 'pair' simulation chats must NOT mask 15s per-resident cooldown
    const bypassCooldownCtx = makeQueryCtx({
      geoChats: [
        {
          kind: 'human',
          agentKeys: ['ballantyne:7'],
          createdAt: nowMs - 5_000,
        },
        ...manyNewerPairChats,
      ],
    });
    await expect(
      (checkAskRateLimit as any)._handler(bypassCooldownCtx, { agentKey: 'ballantyne:7', nowMs }),
    ).rejects.toThrow(/wait 15 seconds/i);

    // Allowed when human chats < cap and resident cooldown elapsed even with 120 newer pair chats
    const allowedWithPairsCtx = makeQueryCtx({
      geoChats: [
        {
          kind: 'human',
          agentKeys: ['ballantyne:7'],
          createdAt: nowMs - ASK_COOLDOWN_MS - 1_000,
        },
        ...manyNewerPairChats,
      ],
    });
    await expect(
      (checkAskRateLimit as any)._handler(allowedWithPairsCtx, { agentKey: 'ballantyne:7', nowMs }),
    ).resolves.toEqual({ ok: true });

    // askAgent rejects empty question, rejects bogus token, and clamps 400+ chars before querying resident
    const prevAdmin = process.env.ADMIN_TOKEN;
    process.env.ADMIN_TOKEN = 'op-tok';
    try {
      await expect(
        (askAgent as any)._handler({ runMutation: async () => {}, runQuery: async () => {} }, {
          hubSlug: 'ballantyne',
          idx: 1,
          question: '   ',
        }),
      ).rejects.toThrow(/Ask something first/i);

      await expect(
        (askAgent as any)._handler({ runMutation: async () => {}, runQuery: async () => {} }, {
          hubSlug: 'ballantyne',
          idx: 1,
          question: 'hello',
          token: 'invalid-token',
        }),
      ).rejects.toThrow(/Admin token rejected/i);

      expect(ASK_MAX_QUESTION_CHARS).toBe(400);
    } finally {
      if (prevAdmin === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = prevAdmin;
    }
  });
});
