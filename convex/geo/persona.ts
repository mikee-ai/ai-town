/**
 * Super-detailed resident personas.
 *
 * A persona is generated from the resident's own facts through the on-box LLM
 * and stored in two formats lifted from the open-source persona frameworks:
 *   - fleek-platform/persona-generator: NLP description -> JSON characterfile
 *     (bio, lore, knowledge, style, secrets) in ElizaOS shape.
 *   - focaxisdev/persona-generator: protocol-first Markdown persona with Big
 *     Five + BFAS aspects and immutable revisions.
 *
 * `personaPrompt` turns a stored persona into system-prompt lines for chat.
 */

import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { internalAction, internalMutation, internalQuery } from '../_generated/server';
import { Doc } from '../_generated/dataModel';
import { chat } from './llm';

const ASPECTS = [
  'artistic interest',
  'intellectual curiosity',
  'orderliness',
  'industriousness',
  'responsibility',
  'social warmth',
  'gregariousness',
  'assertiveness',
  'enthusiasm',
  'trust',
  'compassion',
  'politeness',
  'anxiety',
  'emotional volatility',
];

/** Protocol-first Markdown skeleton (focaxis style) around the JSON facts. */
function protocolMarkdown(
  agent: Doc<'townsfolk'>,
  cf: {
    bio: string[];
    lore: string[];
    knowledge: string[];
    style: { all: string[]; chat: string[] };
    secrets: string[];
  },
  bigFive: Record<string, number>,
  aspects: { name: string; score: number }[],
) {
  const lines = [
    `# Persona protocol · ${agent.name}`,
    '',
    `**Identity.** ${agent.name}, ${agent.age}, ${agent.role} in ${agent.hubName}.`,
    '',
    `## Bio`,
    ...cf.bio.map((b) => `- ${b}`),
    '',
    `## Lore`,
    ...cf.lore.map((l) => `- ${l}`),
    '',
    `## Knowledge`,
    ...cf.knowledge.map((k) => `- ${k}`),
    '',
    `## Style`,
    ...cf.style.all.map((s) => `- ${s}`),
    ...cf.style.chat.map((s) => `- chat: ${s}`),
    '',
    `## Secrets`,
    ...cf.secrets.map((s) => `- ${s}`),
    '',
    `## Traits (Big Five)`,
    ...Object.entries(bigFive).map(([k, val]) => `- ${k}: ${val}`),
    '',
    `## BFAS aspects`,
    ...aspects.map((a) => `- ${a.name}: ${a.score}`),
    '',
    `## Protocol rules`,
    `- Stay in character; never mention being an AI or a model.`,
    `- Answer first person, concrete, and local to ${agent.hubName}.`,
    `- Keep secrets subtle: hint, do not dump them.`,
  ];
  return lines.join('\n');
}

function clamp(n: number) {
  return Math.max(0, Math.min(100, Math.round(n)));
}

/** Build the JSON characterfile from a free-form description the model wrote. */
function parseCharacterfile(text: string) {
  const json = text.match(/```json\s*([\s\S]*?)```/) ?? text.match(/(\{[\s\S]*\})/);
  if (!json) return null;
  try {
    const raw = JSON.parse(json[1]) as Record<string, unknown>;
    const arr = (x: unknown) => (Array.isArray(x) ? x.map(String) : []);
    const style = (raw.style ?? {}) as Record<string, unknown>;
    return {
      bio: arr(raw.bio),
      lore: arr(raw.lore),
      knowledge: arr(raw.knowledge),
      style: { all: arr(style.all), chat: arr(style.chat) },
      secrets: arr(raw.secrets),
    };
  } catch {
    return null;
  }
}

export const generate = internalAction({
  args: { hubSlug: v.string(), idx: v.number() },
  handler: async (ctx, args): Promise<NonNullable<Doc<'townsfolk'>['persona']> | null> => {
    const agent: Doc<'townsfolk'> | null = await ctx.runQuery(internal.geo.persona.resident, args);
    if (!agent) return null;

    const system = [
      `Write a concise, vivid local persona for ${agent.name}, ${agent.age}, ${agent.role} in ${agent.hubName}.`,
      `Known facts: ${agent.bio}`,
      `Traits: ${agent.traits.join(', ')}.`,
      `Return ONE compact fenced json block (2 short items per array):`,
      `{"bio":[...],"lore":[...],"knowledge":[...],"style":{"all":[...],"chat":[...]},"secrets":[...]}`,
      `Then one line Big Five JSON {"openness":n,"conscientiousness":n,"extraversion":n,"agreeableness":n,"neuroticism":n} (0-100).`,
      `Keep every string concrete and local; secrets are small private details.`,
    ].join('\n');

    let text = '';
    try {
      const res = await chat(
        [
          { role: 'system', content: system },
          { role: 'user', content: `Persona for ${agent.name}.` },
        ],
        360,
        0.88,
        'hero',
        'batch',
        { ctx, channelNumber: agent.channelNumber, operation: 'persona_generate' },
      );
      text = res.text;
    } catch {
      return null;
    }

    const cf = parseCharacterfile(text);
    if (!cf) return null;

    const bfMatch = text.match(/\{[^{]*"openness"[^{]*\}/);
    const bigFive: {
      openness: number;
      conscientiousness: number;
      extraversion: number;
      agreeableness: number;
      neuroticism: number;
    } = {
      openness: 50,
      conscientiousness: 50,
      extraversion: 50,
      agreeableness: 50,
      neuroticism: 50,
    };
    if (bfMatch) {
      try {
        const raw = JSON.parse(bfMatch[0]) as Record<string, number>;
        for (const k of Object.keys(bigFive)) {
          (bigFive as Record<string, number>)[k] = clamp(raw[k] ?? 50);
        }
      } catch {
        /* keep defaults */
      }
    }

    const aspects = ASPECTS.map((name) => ({ name, score: clamp(bigFive[aspectFor(name)] ?? 50) }));

    const persona: {
      characterfile: {
        bio: string[];
        lore: string[];
        knowledge: string[];
        style: { all: string[]; chat: string[] };
        secrets: string[];
      };
      protocolMarkdown: string;
      bigFive: {
        openness: number;
        conscientiousness: number;
        extraversion: number;
        agreeableness: number;
        neuroticism: number;
      };
      aspects: { name: string; score: number }[];
      revisions: { at: number; note: string }[];
      generatedAt: number;
      generatedBy: string;
    } = {
      characterfile: cf,
      protocolMarkdown: protocolMarkdown(agent, cf, bigFive, aspects),
      bigFive,
      aspects,
      revisions: [{ at: Date.now(), note: 'initial generation' }],
      generatedAt: Date.now(),
      generatedBy: 'llm',
    };

    await ctx.runMutation(internal.geo.persona.store, {
      hubSlug: args.hubSlug,
      idx: args.idx,
      persona,
    });
    return persona;
  },
});

/** Which Big Five dimension each BFAS aspect leans on. */
function aspectFor(name: string) {
  if (['artistic interest', 'intellectual curiosity'].includes(name)) return 'openness';
  if (['orderliness', 'industriousness', 'responsibility'].includes(name)) return 'conscientiousness';
  if (['social warmth', 'gregariousness', 'assertiveness', 'enthusiasm'].includes(name)) return 'extraversion';
  if (['trust', 'compassion', 'politeness'].includes(name)) return 'agreeableness';
  return 'neuroticism';
}

export const resident = internalQuery({
  args: { hubSlug: v.string(), idx: v.number() },
  handler: async (ctx, args) =>
    await ctx.db
      .query('townsfolk')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', args.hubSlug).eq('idx', args.idx))
      .unique(),
});

export const store = internalMutation({
  args: {
    hubSlug: v.string(),
    idx: v.number(),
    persona: v.object({
      characterfile: v.object({
        bio: v.array(v.string()),
        lore: v.array(v.string()),
        knowledge: v.array(v.string()),
        style: v.object({ all: v.array(v.string()), chat: v.array(v.string()) }),
        secrets: v.array(v.string()),
      }),
      protocolMarkdown: v.string(),
      bigFive: v.object({
        openness: v.number(),
        conscientiousness: v.number(),
        extraversion: v.number(),
        agreeableness: v.number(),
        neuroticism: v.number(),
      }),
      aspects: v.array(v.object({ name: v.string(), score: v.number() })),
      revisions: v.array(v.object({ at: v.number(), note: v.string() })),
      generatedAt: v.number(),
      generatedBy: v.string(),
    }),
  },
  handler: async (ctx, args) => {
    const agent = await ctx.db
      .query('townsfolk')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', args.hubSlug).eq('idx', args.idx))
      .unique();
    if (!agent) throw new Error('Resident not found');
    await ctx.db.patch(agent._id, { persona: args.persona });
    return { ok: true };
  },
});

/** System-prompt lines from a stored persona; empty if none. */
export function personaPrompt(agent: Doc<'townsfolk'>) {
  const p = agent.persona;
  if (!p) return [];
  const cf = p.characterfile;
  return [
    `Persona for ${agent.name}:`,
    ...cf.bio.map((b) => `- Bio: ${b}`),
    ...cf.lore.map((l) => `- Lore: ${l}`),
    ...cf.knowledge.map((k) => `- Knows: ${k}`),
    ...cf.style.all.map((s) => `- Style: ${s}`),
    ...cf.style.chat.map((s) => `- Chat style: ${s}`),
    ...cf.secrets.map((s) => `- Secret: ${s}`),
    `Big Five: ${Object.entries(p.bigFive).map(([k, val]) => `${k} ${val}`).join(', ')}.`,
  ];
}
