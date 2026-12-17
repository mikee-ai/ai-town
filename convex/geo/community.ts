/**
 * Community Desk — real-world participation for AI Town residents.
 *
 * Pipeline: real outlet feeds -> communityThreads -> deterministic resident match ->
 * in-voice draft -> safety lint -> operator approval -> real `@aitown.tv` email
 * (`stalwartOutbox`) or copy-ready manual post. Nothing leaves the building without
 * `approveCommunityDraft`.
 */

import { v } from 'convex/values';
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type DatabaseReader,
  type DatabaseWriter,
} from '../_generated/server';
import { internal } from '../_generated/api';
import { requireAdminToken, resolveResident } from './admin';
import { COMMUNITY_OUTLETS, type CommunityOutletSeed } from './communityOutlets';
import {
  buildCommunityDraftMessages,
  buildThreadFromFeedItem,
  planNewThreadPrompts,
  communityDraftKey,
  composeCommunityPayload,
  composeDisclosure,
  deriveThreadTopics,
  isThreadFresh,
  isThreadTopicEligible,
  looksLikePromptInjection,
  MAX_PENDING_DRAFTS,
  outletCoversHub,
  parseCommunityDraftResponse,
  scoreThreadForResident,
  selectCommunityCandidates,
  sensitiveTopicLabel,
  communityForumVenue,
  synthesizeCommunityDraft,
  validateCommunityDraft,
  type CommunityCandidate,
  type CommunityDraftLike,
  type CommunityOutletLike,
  type CommunityResidentLike,
  type CommunityThreadLike,
} from './communityLogic';
import { deriveVoiceProfile } from './groundedPresenceLogic';
import { parseCityDataForumThreads } from './communityForums';
import { CAROLINAS_HUB_LOCATIONS, parseRssOrAtom, sanitizeFeedUrl } from './localFeedsLogic';
import { chat, llmConfigured } from './llm';
import { resolveChannelNumber } from './locationHistoryLogic';
import { easternMinute } from './sim';
import { stalwartOutboxHandlers } from './stalwartOutbox';

const DAY_MS = 86_400_000;
const FEED_TIMEOUT_MS = 12_000;
const FEED_USER_AGENT = 'aitown.tv community desk (ops@aitown.tv)';
const MAX_CANDIDATES_PER_RUN = 10;
const MAX_HUBS_PER_RUN = 4;
const MAX_THREADS_PER_HUB = 60;
const MAX_RESIDENT_SCAN = 180;

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function outletLike(doc: any): CommunityOutletLike {
  return {
    slug: String(doc.slug ?? ''),
    name: String(doc.name ?? ''),
    hubSlug: String(doc.hubSlug ?? 'network'),
    coverageHubs: Array.isArray(doc.coverageHubs) ? doc.coverageHubs.map(String) : [],
    state: String(doc.state ?? 'BOTH'),
    kind: String(doc.kind ?? 'local_news'),
    homepageUrl: String(doc.homepageUrl ?? ''),
    ...(doc.feedUrl ? { feedUrl: String(doc.feedUrl) } : {}),
    ...(doc.feedQuery ? { feedQuery: String(doc.feedQuery) } : {}),
    ...(doc.commentOutletSlug ? { commentOutletSlug: String(doc.commentOutletSlug) } : {}),
    ...(doc.forumDiscoveryUrl ? { forumDiscoveryUrl: String(doc.forumDiscoveryUrl) } : {}),
    ...(doc.forumNewThreadUrl ? { forumNewThreadUrl: String(doc.forumNewThreadUrl) } : {}),
    ...(doc.forumQuery ? { forumQuery: String(doc.forumQuery) } : {}),
    ...(typeof doc.forumDiscoveryPages === 'number'
      ? { forumDiscoveryPages: Number(doc.forumDiscoveryPages) }
      : {}),
    ...(typeof doc.forumRequireMatch === 'boolean'
      ? { forumRequireMatch: Boolean(doc.forumRequireMatch) }
      : {}),
    ...(doc.watchlistUrl ? { watchlistUrl: String(doc.watchlistUrl) } : {}),
    ...(doc.watchlistQuery ? { watchlistQuery: String(doc.watchlistQuery) } : {}),
    ...(doc.accessStatus ? { accessStatus: String(doc.accessStatus) } : {}),
    ...(doc.blockedReason ? { blockedReason: String(doc.blockedReason) } : {}),
    participationMode: String(doc.participationMode ?? 'web_form'),
    ...(doc.contactEmail ? { contactEmail: String(doc.contactEmail) } : {}),
    ...(doc.submissionUrl ? { submissionUrl: String(doc.submissionUrl) } : {}),
    ...(doc.guidelinesUrl ? { guidelinesUrl: String(doc.guidelinesUrl) } : {}),
    guidelinesSummary: String(doc.guidelinesSummary ?? ''),
    maxWords: Number(doc.maxWords ?? 250),
    cooldownDays: Number(doc.cooldownDays ?? 30),
    topics: Array.isArray(doc.topics) ? doc.topics.map(String) : [],
    acceptsComments: Boolean(doc.acceptsComments),
    disclosureRequired: Boolean(doc.disclosureRequired),
    enabled: Boolean(doc.enabled),
  };
}

function threadLike(doc: any): CommunityThreadLike {
  return {
    externalId: String(doc.externalId ?? ''),
    outletSlug: String(doc.outletSlug ?? ''),
    outletName: String(doc.outletName ?? ''),
    ...(doc.sourceName ? { sourceName: String(doc.sourceName) } : {}),
    hubSlug: String(doc.hubSlug ?? 'network'),
    coverageHubs: Array.isArray(doc.coverageHubs) ? doc.coverageHubs.map(String) : [],
    state: String(doc.state ?? 'BOTH'),
    title: String(doc.title ?? ''),
    summary: String(doc.summary ?? ''),
    url: String(doc.url ?? ''),
    ...(doc.author ? { author: String(doc.author) } : {}),
    publishedAt: Number(doc.publishedAt ?? 0),
    topics: Array.isArray(doc.topics) ? doc.topics.map(String) : [],
    status: String(doc.status ?? 'open'),
    ...(doc.threadKind === 'reply' || doc.threadKind === 'new_thread'
      ? { threadKind: doc.threadKind }
      : {}),
    ...(doc.sourceUrl ? { sourceUrl: String(doc.sourceUrl) } : {}),
  };
}

function residentLike(doc: any, channelNumber: number): CommunityResidentLike {
  return {
    hubSlug: String(doc.hubSlug ?? ''),
    hubName: String(doc.hubName ?? ''),
    idx: Number(doc.idx ?? 0),
    channelNumber,
    name: String(doc.name ?? ''),
    ...(typeof doc.age === 'number' ? { age: doc.age } : {}),
    role: String(doc.role ?? 'resident'),
    ...(doc.workplace ? { workplace: String(doc.workplace) } : {}),
    bio: String(doc.bio ?? ''),
    traits: Array.isArray(doc.traits) ? doc.traits.map(String) : [],
    ...(doc.currentGoal ? { currentGoal: String(doc.currentGoal) } : {}),
    persona: doc.persona
      ? {
          characterfile: doc.persona.characterfile,
          bigFive: doc.persona.bigFive,
        }
      : null,
  };
}

function draftLike(doc: any): CommunityDraftLike {
  return {
    channelNumber: Number(doc.channelNumber ?? 0),
    outletSlug: String(doc.outletSlug ?? ''),
    threadExternalId: String(doc.threadExternalId ?? ''),
    operatorStatus: String(doc.operatorStatus ?? 'pending'),
    createdAt: Number(doc.createdAt ?? 0),
    draftText: String(doc.draftText ?? ''),
  };
}

function seedDoc(seed: CommunityOutletSeed, nowMs: number) {
  return {
    slug: seed.slug,
    name: seed.name,
    hubSlug: seed.hubSlug,
    coverageHubs: [...seed.coverageHubs],
    state: seed.state,
    kind: seed.kind,
    homepageUrl: seed.homepageUrl,
    ...(seed.feedUrl ? { feedUrl: seed.feedUrl } : {}),
    ...(seed.feedQuery ? { feedQuery: seed.feedQuery } : {}),
    ...(seed.commentOutletSlug ? { commentOutletSlug: seed.commentOutletSlug } : {}),
    ...(seed.forumDiscoveryUrl ? { forumDiscoveryUrl: seed.forumDiscoveryUrl } : {}),
    ...(seed.forumNewThreadUrl ? { forumNewThreadUrl: seed.forumNewThreadUrl } : {}),
    ...(seed.forumQuery ? { forumQuery: seed.forumQuery } : {}),
    ...(typeof seed.forumDiscoveryPages === 'number'
      ? { forumDiscoveryPages: seed.forumDiscoveryPages }
      : {}),
    ...(typeof seed.forumRequireMatch === 'boolean'
      ? { forumRequireMatch: seed.forumRequireMatch }
      : {}),
    ...(seed.watchlistUrl ? { watchlistUrl: seed.watchlistUrl } : {}),
    ...(seed.watchlistQuery ? { watchlistQuery: seed.watchlistQuery } : {}),
    ...(seed.accessStatus ? { accessStatus: seed.accessStatus } : {}),
    ...(seed.blockedReason ? { blockedReason: seed.blockedReason } : {}),
    participationMode: seed.participationMode,
    ...(seed.contactEmail ? { contactEmail: seed.contactEmail } : {}),
    ...(seed.submissionUrl ? { submissionUrl: seed.submissionUrl } : {}),
    ...(seed.guidelinesUrl ? { guidelinesUrl: seed.guidelinesUrl } : {}),
    guidelinesSummary: seed.guidelinesSummary,
    maxWords: seed.maxWords,
    cooldownDays: seed.cooldownDays,
    topics: [...seed.topics],
    acceptsComments: seed.acceptsComments,
    disclosureRequired: seed.disclosureRequired,
    verifiedAt: seed.verifiedAt,
    enabled: seed.enabled,
    notes: seed.notes,
    ...(seed.sourceUrl ? { sourceUrl: seed.sourceUrl } : {}),
    createdAt: nowMs,
    updatedAt: nowMs,
  };
}

export const communityHandlers = {
  async seedOutlets(db: DatabaseWriter, args: { nowMs?: number } = {}) {
    const nowMs = args.nowMs ?? Date.now();
    let inserted = 0;
    let updated = 0;
    for (const seed of COMMUNITY_OUTLETS) {
      const existing: any = await db
        .query('communityOutlets')
        .withIndex('slug', (q) => q.eq('slug', seed.slug))
        .first();
      const doc = seedDoc(seed, nowMs);
      if (existing) {
        const { createdAt: _createdAt, enabled, ...rest } = doc;
        await db.patch(existing._id, {
          ...rest,
          enabled: typeof existing.enabled === 'boolean' ? existing.enabled : enabled,
          updatedAt: nowMs,
        } as any);
        updated += 1;
      } else {
        await db.insert('communityOutlets', doc as any);
        inserted += 1;
      }
    }
    return { ok: true as const, inserted, updated, total: COMMUNITY_OUTLETS.length };
  },

  async listOutlets(
    db: DatabaseReader,
    args: { hubSlug?: string; enabledOnly?: boolean } = {},
  ) {
    const rows: any[] = await db.query('communityOutlets').collect();
    const hub = args.hubSlug?.trim().toLowerCase();
    return rows
      .filter((o) => (args.enabledOnly ? o.enabled : true))
      .filter((o) => (hub ? outletCoversHub(outletLike(o), hub) : true))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  },

  async saveThreadBatch(
    db: DatabaseWriter,
    args: { threads: CommunityThreadLike[]; nowMs?: number },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    let inserted = 0;
    let updated = 0;
    const seen = new Set<string>();
    for (const thread of args.threads) {
      if (!thread.externalId || !thread.outletSlug || seen.has(thread.externalId)) continue;
      seen.add(thread.externalId);
      const existing: any = await db
        .query('communityThreads')
        .withIndex('externalId', (q) => q.eq('externalId', thread.externalId))
        .first();
      if (existing) {
        await db.patch(existing._id, {
          outletSlug: thread.outletSlug,
          outletName: thread.outletName,
          sourceName: thread.sourceName,
          hubSlug: thread.hubSlug,
          coverageHubs: thread.coverageHubs,
          state: thread.state,
          title: thread.title,
          summary: thread.summary,
          url: thread.url,
          ...(thread.author ? { author: thread.author } : {}),
          publishedAt: thread.publishedAt,
          topics: thread.topics,
          status: thread.status,
          ...(thread.threadKind ? { threadKind: thread.threadKind } : {}),
          ...(thread.sourceUrl ? { sourceUrl: thread.sourceUrl } : {}),
          fetchedAt: nowMs,
        } as any);
        updated += 1;
      } else {
        await db.insert('communityThreads', {
          externalId: thread.externalId,
          outletSlug: thread.outletSlug,
          outletName: thread.outletName,
          ...(thread.sourceName ? { sourceName: thread.sourceName } : {}),
          hubSlug: thread.hubSlug,
          coverageHubs: thread.coverageHubs,
          state: thread.state,
          title: thread.title,
          summary: thread.summary,
          url: thread.url,
          ...(thread.author ? { author: thread.author } : {}),
          publishedAt: thread.publishedAt,
          topics: thread.topics,
          status: thread.status,
          ...(thread.threadKind ? { threadKind: thread.threadKind } : {}),
          ...(thread.sourceUrl ? { sourceUrl: thread.sourceUrl } : {}),
          fetchedAt: nowMs,
        } as any);
        inserted += 1;
      }
    }
    return { ok: true as const, inserted, updated, fetched: args.threads.length };
  },

  async listThreads(
    db: DatabaseReader,
    args: { hubSlug?: string; limit?: number; nowMs?: number } = {},
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const limit = clamp(args.limit ?? 50, 1, 100);
    const rows: any[] = await db
      .query('communityThreads')
      .withIndex('publishedAt')
      .order('desc')
      .take(400);
    const hub = args.hubSlug?.trim().toLowerCase();
    const outlets = await db.query('communityOutlets').collect();
    const outletBySlug = new Map(
      outlets.map((o) => [String(o.slug), outletLike(o)] as const),
    );
    return rows
      .filter((t) => t.status === 'open' && isThreadFresh(threadLike(t), nowMs))
      .filter((t) => {
        if (!hub) return true;
        const coverage = Array.isArray(t.coverageHubs) ? t.coverageHubs : [];
        if (coverage.includes('*') || coverage.includes(hub) || t.hubSlug === hub) return true;
        // A routed story can sit in another town but still be a valid local prompt for the
        // comment outlet's coverage area (e.g. Lake Norman story -> Charlotte Observer).
        const outlet = outletBySlug.get(String(t.outletSlug));
        return outlet ? outletCoversHub(outlet, hub) : false;
      })
      .sort((a, b) => Number(b.publishedAt ?? 0) - Number(a.publishedAt ?? 0))
      .slice(0, limit);
  },

  async addThread(
    db: DatabaseWriter,
    args: {
      outletSlug: string;
      title: string;
      summary?: string;
      url: string;
      author?: string;
      publishedAt?: number;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const outlet: any = await db
      .query('communityOutlets')
      .withIndex('slug', (q) => q.eq('slug', args.outletSlug))
      .first();
    if (!outlet) throw new Error(`Outlet not found: ${args.outletSlug}`);
    if (!outlet.enabled) throw new Error(`Outlet is disabled: ${args.outletSlug}`);
    if (!outlet.acceptsComments) {
      throw new Error('That feed is discovery-only; choose an outlet that accepts comments');
    }

    const title = (args.title ?? '').trim().slice(0, 200);
    if (!isThreadTopicEligible(title)) {
      throw new Error('Thread title is not eligible (too short or an excluded topic)');
    }
    const summary = (args.summary ?? '').trim().slice(0, 600);
    if (looksLikePromptInjection(`${title} ${summary}`)) {
      throw new Error('Thread contains instruction-like or payment-solicitation text');
    }
    const sensitive = sensitiveTopicLabel(title, summary);
    if (sensitive) throw new Error(`Thread is blocked as sensitive: ${sensitive}`);

    let parsed: URL;
    try {
      parsed = new URL(args.url);
    } catch {
      throw new Error('Invalid thread URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Thread URL must be http(s)');
    }
    const url = parsed.toString();
    const externalId = url;
    const thread: CommunityThreadLike = {
      externalId,
      outletSlug: outlet.slug,
      outletName: outlet.name,
      hubSlug: outlet.hubSlug === 'network' ? 'network' : outlet.hubSlug,
      coverageHubs: Array.isArray(outlet.coverageHubs) ? outlet.coverageHubs : [],
      state: outlet.state,
      title,
      summary,
      url,
      ...(args.author ? { author: args.author.trim().slice(0, 120) } : {}),
      publishedAt: args.publishedAt ?? nowMs,
      topics: deriveThreadTopics(title, summary),
      status: 'open',
    };

    const existing: any = await db
      .query('communityThreads')
      .withIndex('externalId', (q) => q.eq('externalId', externalId))
      .first();
    if (existing) {
      await db.patch(existing._id, {
        title: thread.title,
        summary: thread.summary,
        author: thread.author,
        publishedAt: thread.publishedAt,
        topics: thread.topics,
        fetchedAt: nowMs,
      } as any);
      return { ok: true as const, threadId: String(existing._id), deduplicated: true };
    }

    const threadId = await db.insert('communityThreads', {
      ...thread,
      fetchedAt: nowMs,
    } as any);
    return { ok: true as const, threadId: String(threadId), deduplicated: false };
  },

  async listDrafts(
    db: DatabaseReader,
    args: { operatorStatus?: string; channelNumber?: number; limit?: number } = {},
  ) {
    const limit = clamp(args.limit ?? 50, 1, 100);
    let rows: any[];
    if (args.channelNumber !== undefined) {
      rows = await db
        .query('communityDrafts')
        .withIndex('character', (q) => q.eq('channelNumber', Math.floor(args.channelNumber!)))
        .order('desc')
        .take(limit);
    } else if (args.operatorStatus) {
      rows = await db
        .query('communityDrafts')
        .withIndex('statusTime', (q) => q.eq('operatorStatus', args.operatorStatus!))
        .order('desc')
        .take(limit);
    } else {
      rows = await db
        .query('communityDrafts')
        .withIndex('createdAt')
        .order('desc')
        .take(limit);
    }
    return rows.filter((d) => {
      if (args.channelNumber !== undefined && Number(d.channelNumber) !== Math.floor(args.channelNumber!)) {
        return false;
      }
      if (args.operatorStatus && d.operatorStatus !== args.operatorStatus) return false;
      return true;
    });
  },

  async overview(
    db: DatabaseReader,
    args: { hubSlug?: string; limit?: number; nowMs?: number } = {},
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const limit = clamp(args.limit ?? 40, 1, 100);
    const outlets: any[] = await db.query('communityOutlets').collect();
    const threads: any[] = await db
      .query('communityThreads')
      .withIndex('publishedAt')
      .order('desc')
      .take(400);
    const drafts: any[] = await db
      .query('communityDrafts')
      .withIndex('createdAt')
      .order('desc')
      .take(400);
    const hub = args.hubSlug?.trim().toLowerCase();
    const inHub = (coverage: string[], hubSlug: string) =>
      !hub || coverage.includes('*') || coverage.includes(hub) || hubSlug === hub;
    const outletBySlug = new Map(
      outlets.map((o) => [String(o.slug), outletLike(o)] as const),
    );
    const threadMatchesHub = (t: any) => {
      if (!hub) return true;
      if (inHub(t.coverageHubs ?? [], t.hubSlug ?? '')) return true;
      const outlet = outletBySlug.get(String(t.outletSlug));
      return outlet ? outletCoversHub(outlet, hub) : false;
    };
    const visibleThreads = threads.filter(
      (t) => isThreadFresh(threadLike(t), nowMs) && threadMatchesHub(t),
    );
    const visibleOutlets = outlets.filter((o) =>
      hub ? outletCoversHub(outletLike(o), hub) : true,
    );
    const visibleDrafts = drafts.filter((d) => !hub || d.hubSlug === hub || d.hubSlug === 'network');

    const count = (pred: (d: any) => boolean) => visibleDrafts.filter(pred).length;
    return {
      ok: true as const,
      stats: {
        outlets: visibleOutlets.length,
        enabledOutlets: visibleOutlets.filter((o) => o.enabled).length,
        commentableOutlets: visibleOutlets.filter((o) => o.enabled && o.acceptsComments).length,
        threads7d: visibleThreads.filter((t) => nowMs - Number(t.publishedAt ?? 0) <= 7 * DAY_MS)
          .length,
        pending: count((d) => d.operatorStatus === 'pending'),
        approved: count((d) => d.operatorStatus === 'approved'),
        sent7d: count(
          (d) => d.operatorStatus === 'sent' && nowMs - Number(d.sentAt ?? 0) <= 7 * DAY_MS,
        ),
        posted7d: count(
          (d) => d.operatorStatus === 'posted' && nowMs - Number(d.postedAt ?? 0) <= 7 * DAY_MS,
        ),
        rejected: count((d) => d.operatorStatus === 'rejected'),
        failed: count((d) => d.operatorStatus === 'failed'),
      },
      outlets: visibleOutlets
        .sort((a, b) => String(a.name).localeCompare(String(b.name)))
        .map((o) => ({ ...o, _id: String(o._id) })),
      threads: visibleThreads.slice(0, limit).map((t) => ({ ...t, _id: String(t._id) })),
      drafts: visibleDrafts.slice(0, limit).map((d) => ({ ...d, _id: String(d._id) })),
    };
  },

  async approveDraft(
    db: DatabaseWriter,
    args: {
      draftId: string;
      editedText?: string;
      reviewedBy?: string;
      reviewNote?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    let draft: any = null;
    try {
      draft = await db.get(args.draftId as any);
    } catch {
      draft = null;
    }
    if (!draft) throw new Error(`Draft not found: ${args.draftId}`);
    if (draft.operatorStatus === 'rejected') {
      throw new Error(`Conflict: draft ${args.draftId} already rejected`);
    }
    if (draft.operatorStatus === 'sent' || draft.operatorStatus === 'posted') {
      throw new Error(`Conflict: draft ${args.draftId} already ${draft.operatorStatus}`);
    }
    if (draft.mailId) {
      throw new Error(`Conflict: draft ${args.draftId} already queued as ${draft.mailId}`);
    }

    const outletDoc: any = await db
      .query('communityOutlets')
      .withIndex('slug', (q) => q.eq('slug', draft.outletSlug))
      .first();
    if (!outletDoc) throw new Error(`Outlet not found: ${draft.outletSlug}`);
    const threadDoc: any = await db
      .query('communityThreads')
      .withIndex('externalId', (q) => q.eq('externalId', draft.threadExternalId))
      .first();
    if (!threadDoc) throw new Error(`Thread not found: ${draft.threadExternalId}`);

    const resident = await resolveResident(db, { channelNumber: draft.channelNumber });
    const outlet = outletLike(outletDoc);
    const thread = threadLike(threadDoc);
    const residentData = residentLike(resident, draft.channelNumber);
    const voice = deriveVoiceProfile(draft.channelNumber, residentData.hubSlug);

    const edited = args.editedText !== undefined ? args.editedText.trim() : '';
    const draftText = edited || String(draft.draftText ?? '').trim();
    if (!draftText) throw new Error('Draft text is empty');

    const disclosure = composeDisclosure({ resident: residentData, outlet });
    const recentRows: any[] = await db
      .query('communityDrafts')
      .withIndex('createdAt')
      .order('desc')
      .take(80);
    const recentFleetTexts = recentRows
      .filter((d) => String(d._id) !== String(draft._id) && d.operatorStatus !== 'rejected')
      .map((d) => String(d.editedText ?? d.draftText ?? ''))
      .slice(0, 25);

    // Caps must be read through each subject index: a global newest-80 window can miss
    // a character's own drafts after a busy day.
    const characterRows: any[] = await db
      .query('communityDrafts')
      .withIndex('character', (q) => q.eq('channelNumber', draft.channelNumber))
      .order('desc')
      .take(40);
    const outletRows: any[] = await db
      .query('communityDrafts')
      .withIndex('outlet', (q) => q.eq('outletSlug', outlet.slug))
      .order('desc')
      .take(20);
    const threadRows: any[] = await db
      .query('communityDrafts')
      .withIndex('thread', (q) => q.eq('threadExternalId', draft.threadExternalId))
      .take(5);
    const capRows = [
      ...new Map(
        [...characterRows, ...outletRows, ...threadRows].map((d) => [String(d._id), d]),
      ).values(),
    ];

    // Re-check the whole send: freshness, coverage, thread status, and every rate cap.
    const eligibility = scoreThreadForResident({
      resident: residentData,
      outlet,
      thread,
      drafts: capRows
        .filter((d) => String(d._id) !== String(draft._id))
        .map(draftLike),
      nowMs,
    });
    if (eligibility.blocked) {
      throw new Error(`Draft is no longer eligible: ${eligibility.blocked}`);
    }

    const check = validateCommunityDraft({
      draftText,
      disclosure,
      outlet,
      thread,
      resident: residentData,
      voice,
      recentFleetTexts,
    });
    if (!check.pass) {
      throw new Error(`Draft failed safety re-check: ${check.reasons.join('; ')}`);
    }

    const payload = composeCommunityPayload({ draftText, disclosure, outlet, thread });
    const reviewedBy = (args.reviewedBy ?? 'operator').trim() || 'operator';
    const patch: Record<string, any> = {
      operatorStatus: 'approved',
      approvedBy: reviewedBy,
      approvedAt: nowMs,
      reviewedBy,
      reviewedAt: nowMs,
      disclosureText: disclosure,
      ...(edited ? { editedText: edited } : {}),
      emailSubject: payload.emailSubject,
      emailBody: payload.emailBody,
      copyText: payload.copyText,
      wordCount: payload.wordCount,
      updatedAt: nowMs,
    };
    if (args.reviewNote !== undefined) {
      const note = args.reviewNote.trim().slice(0, 500);
      if (note) patch.reviewNote = note;
    }

    let send: any = null;
    if (outlet.participationMode === 'email') {
      if (!outlet.contactEmail) {
        throw new Error(`Outlet ${outlet.name} has no contact email`);
      }
      send = await stalwartOutboxHandlers.enqueueStalwartMail(db, {
        channelNumber: draft.channelNumber,
        toAddress: outlet.contactEmail,
        subject: payload.emailSubject,
        body: payload.emailBody,
        nowMs,
      });
      if (!send.ok) {
        throw new Error(`Could not queue email: ${send.error}`);
      }
      patch.mailId = send.mailId;
      patch.commId = send.commId;
      patch.hasMail = true;
    }

    await db.patch(draft._id, patch as any);
    await db.insert('adminAuditLog', {
      action: outlet.participationMode === 'email' ? 'community.approve_email' : 'community.approve_manual',
      actor: reviewedBy,
      hubSlug: draft.hubSlug,
      idx: draft.idx,
      channelNumber: draft.channelNumber,
      characterName: draft.characterName,
      details: {
        draftId: String(draft._id),
        outletSlug: outlet.slug,
        threadExternalId: thread.externalId,
        mailId: send?.mailId,
        wordCount: payload.wordCount,
      },
      createdAt: nowMs,
    });

    return {
      ok: true as const,
      draft: { ...draft, ...patch, _id: String(draft._id) },
      send,
      check,
    };
  },

  async rejectDraft(
    db: DatabaseWriter,
    args: { draftId: string; reviewNote?: string; reviewedBy?: string; nowMs?: number },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    let draft: any = null;
    try {
      draft = await db.get(args.draftId as any);
    } catch {
      draft = null;
    }
    if (!draft) throw new Error(`Draft not found: ${args.draftId}`);
    if (draft.operatorStatus === 'sent' || draft.operatorStatus === 'posted') {
      throw new Error(`Conflict: draft ${args.draftId} already ${draft.operatorStatus}`);
    }
    if (draft.operatorStatus === 'rejected') {
      throw new Error(`Conflict: draft ${args.draftId} already rejected`);
    }
    const reviewedBy = (args.reviewedBy ?? 'operator').trim() || 'operator';
    let cancelledMail = false;
    if (draft.mailId) {
      const outbox: any = await db
        .query('stalwartOutbox')
        .withIndex('mailId', (q) => q.eq('mailId', draft.mailId))
        .first();
      if (outbox?.status === 'sent') {
        throw new Error('Conflict: the email already sent; reconcile it instead of rejecting');
      }
      if (outbox?.status === 'claimed') {
        throw new Error('Conflict: the sender already claimed this email; wait for reconciliation');
      }
      if (outbox?.status === 'queued') {
        const cancelled = await stalwartOutboxHandlers.ackStalwartDelivery(db, {
          mailId: draft.mailId,
          status: 'cancelled',
          channelNumber: draft.channelNumber,
          error: 'cancelled by operator before send',
          workerId: 'operator',
          nowMs,
        });
        if (!cancelled.ok) {
          throw new Error(`Could not cancel queued email: ${cancelled.error}`);
        }
        cancelledMail = true;
      }
    }
    const patch: Record<string, any> = {
      operatorStatus: 'rejected',
      reviewedBy,
      reviewedAt: nowMs,
      updatedAt: nowMs,
    };
    if (args.reviewNote !== undefined) {
      const note = args.reviewNote.trim().slice(0, 500);
      if (note) patch.reviewNote = note;
    }
    await db.patch(draft._id, patch as any);
    await db.insert('adminAuditLog', {
      action: 'community.reject',
      actor: reviewedBy,
      hubSlug: draft.hubSlug,
      idx: draft.idx,
      channelNumber: draft.channelNumber,
      characterName: draft.characterName,
      details: { draftId: String(draft._id), outletSlug: draft.outletSlug, cancelledMail },
      createdAt: nowMs,
    });
    return {
      ok: true as const,
      draft: { ...draft, ...patch, _id: String(draft._id) },
      cancelledMail,
    };
  },

  async markDraftPosted(
    db: DatabaseWriter,
    args: { draftId: string; postedBy?: string; nowMs?: number },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    let draft: any = null;
    try {
      draft = await db.get(args.draftId as any);
    } catch {
      draft = null;
    }
    if (!draft) throw new Error(`Draft not found: ${args.draftId}`);
    if (draft.participationMode === 'email') {
      throw new Error('Email drafts are sent by the Stalwart outbox; use reconciliation instead');
    }
    if (draft.operatorStatus !== 'approved') {
      throw new Error(`Draft must be approved before marking posted (status: ${draft.operatorStatus})`);
    }
    const postedBy = (args.postedBy ?? 'operator').trim() || 'operator';
    await db.patch(draft._id, {
      operatorStatus: 'posted',
      postedAt: nowMs,
      postedBy,
      updatedAt: nowMs,
    } as any);
    await db.insert('adminAuditLog', {
      action: 'community.mark_posted',
      actor: postedBy,
      hubSlug: draft.hubSlug,
      idx: draft.idx,
      channelNumber: draft.channelNumber,
      characterName: draft.characterName,
      details: { draftId: String(draft._id), outletSlug: draft.outletSlug },
      createdAt: nowMs,
    });
    return { ok: true as const, draftId: String(draft._id), postedAt: nowMs };
  },

  async reconcileDraftStatuses(db: DatabaseWriter, args: { nowMs?: number } = {}) {
    const nowMs = args.nowMs ?? Date.now();
    const mailRows: any[] = await db
      .query('communityDrafts')
      .withIndex('statusMail', (q) => q.eq('operatorStatus', 'approved').eq('hasMail', true))
      .order('desc')
      .take(50);
    // Legacy approved rows created before `hasMail` existed: pick up any with a mailId.
    const legacyRows: any[] = await db
      .query('communityDrafts')
      .withIndex('statusTime', (q) => q.eq('operatorStatus', 'approved'))
      .order('desc')
      .take(50);
    const rows = [
      ...new Map(
        [...mailRows, ...legacyRows.filter((d) => d.mailId)].map((d) => [String(d._id), d]),
      ).values(),
    ];
    let sent = 0;
    let failed = 0;
    for (const draft of rows) {
      if (!draft.mailId) continue;
      const outbox: any = await db
        .query('stalwartOutbox')
        .withIndex('mailId', (q) => q.eq('mailId', draft.mailId))
        .first();
      if (!outbox) continue;
      if (outbox.status === 'sent') {
        await db.patch(draft._id, {
          operatorStatus: 'sent',
          sentAt: Number(outbox.sentAt ?? nowMs),
          updatedAt: nowMs,
        } as any);
        sent += 1;
      } else if (
        outbox.status === 'bounced' ||
        outbox.status === 'complained' ||
        outbox.status === 'failed' ||
        outbox.status === 'cancelled'
      ) {
        await db.patch(draft._id, {
          operatorStatus: 'failed',
          error: String(outbox.error ?? outbox.bounceType ?? outbox.status),
          updatedAt: nowMs,
        } as any);
        failed += 1;
      }
    }
    return { ok: true as const, sent, failed };
  },
};

/* ------------------------------------------------------------------ */
/* Convex queries / mutations                                          */
/* ------------------------------------------------------------------ */

export const listCommunityOutlets = query({
  args: {
    token: v.string(),
    hubSlug: v.optional(v.string()),
    enabledOnly: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return communityHandlers.listOutlets(ctx.db, args);
  },
});

export const listCommunityThreads = query({
  args: { token: v.string(), hubSlug: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return communityHandlers.listThreads(ctx.db, args);
  },
});

export const listCommunityDrafts = query({
  args: {
    token: v.string(),
    operatorStatus: v.optional(v.string()),
    channelNumber: v.optional(v.number()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return communityHandlers.listDrafts(ctx.db, args);
  },
});

export const communityOverview = query({
  args: {
    token: v.string(),
    hubSlug: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return communityHandlers.overview(ctx.db, args);
  },
});

export const seedCommunityOutlets = mutation({
  args: { token: v.string() },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return communityHandlers.seedOutlets(ctx.db, {});
  },
});

export const addCommunityThread = mutation({
  args: {
    token: v.string(),
    outletSlug: v.string(),
    title: v.string(),
    summary: v.optional(v.string()),
    url: v.string(),
    author: v.optional(v.string()),
    publishedAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return communityHandlers.addThread(ctx.db, args);
  },
});

export const approveCommunityDraft = mutation({
  args: {
    token: v.string(),
    draftId: v.string(),
    editedText: v.optional(v.string()),
    reviewedBy: v.optional(v.string()),
    reviewNote: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return communityHandlers.approveDraft(ctx.db, args);
  },
});

export const rejectCommunityDraft = mutation({
  args: {
    token: v.string(),
    draftId: v.string(),
    reviewNote: v.optional(v.string()),
    reviewedBy: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return communityHandlers.rejectDraft(ctx.db, args);
  },
});

export const markCommunityDraftPosted = mutation({
  args: { token: v.string(), draftId: v.string(), postedBy: v.optional(v.string()) },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return communityHandlers.markDraftPosted(ctx.db, args);
  },
});

export const setCommunityOutletEnabled = mutation({
  args: { token: v.string(), slug: v.string(), enabled: v.boolean() },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    const row: any = await ctx.db
      .query('communityOutlets')
      .withIndex('slug', (q) => q.eq('slug', args.slug))
      .first();
    if (!row) throw new Error(`Outlet not found: ${args.slug}`);
    const nowMs = Date.now();
    await ctx.db.patch(row._id, { enabled: args.enabled, updatedAt: nowMs } as any);
    await ctx.db.insert('adminAuditLog', {
      action: 'community.outlet_toggle',
      actor: 'operator',
      details: { slug: args.slug, enabled: args.enabled },
      createdAt: nowMs,
    });
    return { ok: true as const, slug: args.slug, enabled: args.enabled };
  },
});

/* ------------------------------------------------------------------ */
/* Internal query / mutation used by the actions                       */
/* ------------------------------------------------------------------ */

export const ensureCommunityOutletsSeeded = internalMutation({
  args: {},
  handler: async (ctx) => {
    // Idempotent re-seed every sweep: applies new routes/word limits while preserving the
    // operator's enabled toggle. (A one-time seed would strand a deployed registry.)
    return communityHandlers.seedOutlets(ctx.db, {});
  },
});

export const getFreshForumThreadsInternal = internalQuery({
  args: { nowMs: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const rows: any[] = await ctx.db
      .query('communityThreads')
      .withIndex('publishedAt', (q) => q.gte('publishedAt', nowMs - 14 * DAY_MS))
      .order('desc')
      .take(4000);
    return rows
      .filter((t) => t.status === 'open' && isThreadFresh(threadLike(t), nowMs))
      .map(threadLike);
  },
});

export const getOutletsInternal = internalQuery({
  args: {},
  handler: async (ctx) => {
    const rows: any[] = await ctx.db.query('communityOutlets').collect();
    return rows
      .filter((o) => o.enabled)
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .map((o) => ({ ...o, _id: String(o._id) }));
  },
});

export const getRecentDraftTextsInternal = internalQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const rows: any[] = await ctx.db
      .query('communityDrafts')
      .withIndex('createdAt')
      .order('desc')
      .take(clamp(args.limit ?? 25, 1, 50));
    return rows
      .filter((d) => d.operatorStatus !== 'rejected')
      .map((d) => String(d.editedText ?? d.draftText ?? ''));
  },
});

export const getDraftCandidatesInternal = internalQuery({
  args: {
    limit: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<CommunityCandidate[]> => {
    const nowMs = args.nowMs ?? Date.now();
    const limit = clamp(args.limit ?? 3, 1, MAX_CANDIDATES_PER_RUN);

    const outletDocs: any[] = await ctx.db.query('communityOutlets').collect();
    const outlets = outletDocs.filter((o) => o.enabled).map(outletLike);
    const outletBySlug = new Map(outlets.map((o) => [o.slug, o]));

    const rawThreads: any[] = await ctx.db
      .query('communityThreads')
      .withIndex('publishedAt')
      .order('desc')
      .take(400);
    const threads = rawThreads
      .filter((t) => t.status === 'open' && outletBySlug.has(t.outletSlug))
      .map(threadLike)
      .filter((t) => isThreadFresh(t, nowMs));

    if (threads.length === 0) return [];

    const targetHubs = new Set<string>();
    for (const thread of threads) {
      const outlet = outletBySlug.get(thread.outletSlug);
      if (!outlet) continue;
      const coverage = outlet.coverageHubs.includes('*')
        ? CAROLINAS_HUB_LOCATIONS.filter((h) => outlet.state === 'BOTH' || h.state === outlet.state).map(
            (h) => h.slug,
          )
        : outlet.coverageHubs;
      for (const h of coverage) targetHubs.add(h);
      if (thread.hubSlug !== 'network') targetHubs.add(thread.hubSlug);
    }

    const hubs: any[] = await ctx.db.query('hubs').collect();
    const hubBySlug = new Map(hubs.map((h) => [String(h.slug), h]));
    const requestedHub = args.hubSlug?.trim().toLowerCase();
    let selectedHubs = [...targetHubs].filter((h) => hubBySlug.has(h)).sort();
    if (requestedHub) {
      selectedHubs = selectedHubs.filter((h) => h === requestedHub);
    } else if (selectedHubs.length > MAX_HUBS_PER_RUN) {
      const rotation = Math.floor(nowMs / 3_600_000) % selectedHubs.length;
      selectedHubs = [...selectedHubs.slice(rotation), ...selectedHubs.slice(0, rotation)].slice(
        0,
        MAX_HUBS_PER_RUN,
      );
    }

    let residents: CommunityResidentLike[] = [];
    for (const hubSlug of selectedHubs) {
      const docs: any[] = await ctx.db
        .query('townsfolk')
        .withIndex('hub', (q) => q.eq('hubSlug', hubSlug))
        .take(108);
      for (const doc of docs) {
        const channelNumber = resolveChannelNumber(doc, hubBySlug.get(hubSlug));
        residents.push(residentLike(doc, channelNumber));
      }
    }
    if (residents.length === 0) return [];
    if (residents.length > MAX_RESIDENT_SCAN) {
      const rotation = Math.floor(nowMs / 3_600_000) % residents.length;
      residents = [...residents.slice(rotation), ...residents.slice(0, rotation)].slice(
        0,
        MAX_RESIDENT_SCAN,
      );
    }

    // Keep the query inside Convex's 1s budget: newest stories only, capped per hub.
    // Include stories whose comment outlet covers a selected hub even when the story sits
    // in a neighboring town (e.g. a Charleston story for a Mount Pleasant resident).
    const selectedHubSet = new Set(selectedHubs);
    const selectedOutletSlugs = new Set(
      outlets
        .filter((o) => selectedHubs.some((h) => outletCoversHub(o, h)))
        .map((o) => o.slug),
    );
    const perHub = new Map<string, number>();
    const shortlisted: CommunityThreadLike[] = [];
    for (const thread of threads) {
      if (
        thread.hubSlug !== 'network' &&
        !selectedHubSet.has(thread.hubSlug) &&
        !selectedOutletSlugs.has(thread.outletSlug)
      ) {
        continue;
      }
      const count = perHub.get(thread.hubSlug) ?? 0;
      if (count >= MAX_THREADS_PER_HUB) continue;
      perHub.set(thread.hubSlug, count + 1);
      shortlisted.push(thread);
    }
    if (shortlisted.length === 0) return [];

    const draftRows: any[] = await ctx.db
      .query('communityDrafts')
      .withIndex('createdAt')
      .order('desc')
      .take(400);

    return selectCommunityCandidates({
      residents,
      threads: shortlisted,
      outlets,
      drafts: draftRows.map(draftLike),
      nowMs,
      localHour: Math.floor(easternMinute(nowMs) / 60),
      limit,
    });
  },
});

export const insertDraft = internalMutation({
  args: {
    draftKey: v.string(),
    threadExternalId: v.string(),
    threadTitle: v.string(),
    threadUrl: v.string(),
    outletSlug: v.string(),
    outletName: v.string(),
    sourceName: v.optional(v.string()),
    participationMode: v.string(),
    threadKind: v.optional(v.union(v.literal('reply'), v.literal('new_thread'))),
    sourceUrl: v.optional(v.string()),
    venueName: v.optional(v.string()),
    venueUrl: v.optional(v.string()),
    watchlistUrl: v.optional(v.string()),
    watchlistQuery: v.optional(v.string()),
    venueNote: v.optional(v.string()),
    hubSlug: v.string(),
    idx: v.number(),
    channelNumber: v.number(),
    characterName: v.string(),
    draftText: v.string(),
    disclosureText: v.string(),
    emailSubject: v.optional(v.string()),
    emailBody: v.optional(v.string()),
    copyText: v.string(),
    wordCount: v.number(),
    decision: v.string(),
    passed: v.boolean(),
    reasons: v.array(v.string()),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const pendingRows: any[] = await ctx.db
      .query('communityDrafts')
      .withIndex('statusTime', (q) => q.eq('operatorStatus', 'pending'))
      .take(MAX_PENDING_DRAFTS);
    if (pendingRows.length >= MAX_PENDING_DRAFTS) {
      return { ok: false as const, error: 'pending queue full' };
    }
    const existing: any = await ctx.db
      .query('communityDrafts')
      .withIndex('draftKey', (q) => q.eq('draftKey', args.draftKey))
      .first();
    if (existing) {
      return { ok: false as const, error: 'duplicate draft key' };
    }
    const threadDrafts: any[] = await ctx.db
      .query('communityDrafts')
      .withIndex('thread', (q) => q.eq('threadExternalId', args.threadExternalId))
      .order('desc')
      .take(20);
    if (threadDrafts.some((d) => d.operatorStatus !== 'rejected')) {
      return { ok: false as const, error: 'thread already has a draft' };
    }
    const draftId = await ctx.db.insert('communityDrafts', {
      draftKey: args.draftKey,
      threadExternalId: args.threadExternalId,
      threadTitle: args.threadTitle,
      threadUrl: args.threadUrl,
      outletSlug: args.outletSlug,
      outletName: args.outletName,
      ...(args.sourceName ? { sourceName: args.sourceName } : {}),
      participationMode: args.participationMode,
      ...(args.threadKind ? { threadKind: args.threadKind } : {}),
      ...(args.sourceUrl ? { sourceUrl: args.sourceUrl } : {}),
      ...(args.venueName ? { venueName: args.venueName } : {}),
      ...(args.venueUrl ? { venueUrl: args.venueUrl } : {}),
      ...(args.watchlistUrl ? { watchlistUrl: args.watchlistUrl } : {}),
      ...(args.watchlistQuery ? { watchlistQuery: args.watchlistQuery } : {}),
      ...(args.venueNote ? { venueNote: args.venueNote } : {}),
      hubSlug: args.hubSlug,
      idx: args.idx,
      channelNumber: args.channelNumber,
      characterName: args.characterName,
      draftText: args.draftText,
      disclosureText: args.disclosureText,
      ...(args.emailSubject ? { emailSubject: args.emailSubject } : {}),
      ...(args.emailBody ? { emailBody: args.emailBody } : {}),
      copyText: args.copyText,
      wordCount: args.wordCount,
      decision: args.decision,
      passed: args.passed,
      reasons: args.reasons,
      operatorStatus: 'pending',
      createdAt: nowMs,
      updatedAt: nowMs,
    } as any);
    return { ok: true as const, draftId: String(draftId) };
  },
});

export const countPendingDrafts = internalQuery({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db
      .query('communityDrafts')
      .withIndex('statusTime', (q) => q.eq('operatorStatus', 'pending'))
      .take(MAX_PENDING_DRAFTS + 1);
    return rows.length;
  },
});

/**
 * Internal write seams used by `communityTick` / `communitySweep`.
 *
 * These were previously referenced without ever being defined — every sync
 * failed with `Couldn't resolve api.geo.community.saveThreadBatch`. Wire them
 * to the shared handlers so sync and reconcile actually tick.
 */
export const saveThreadBatch = internalMutation({
  args: { threads: v.array(v.any()), nowMs: v.optional(v.number()) },
  handler: async (ctx, args) =>
    communityHandlers.saveThreadBatch(ctx.db as DatabaseWriter, args as { threads: CommunityThreadLike[]; nowMs?: number }),
});

export const reconcileDraftStatuses = internalMutation({
  args: { nowMs: v.optional(v.number()) },
  handler: async (ctx, args) =>
    communityHandlers.reconcileDraftStatuses(ctx.db as DatabaseWriter, args as { nowMs?: number }),
});

/** Drop discovered stories older than the 14-day window; drafts keep their own copy. */
export const pruneCommunity = internalMutation({
  args: { nowMs: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const cutoff = nowMs - 14 * DAY_MS;
    const stale = await ctx.db
      .query('communityThreads')
      .withIndex('publishedAt', (q) => q.lt('publishedAt', cutoff))
      .take(100);
    let deleted = 0;
    for (const row of stale) {
      // Keep stories that still have a live draft so an operator can approve or reject it.
      const liveDrafts = await ctx.db
        .query('communityDrafts')
        .withIndex('thread', (q) => q.eq('threadExternalId', String(row.externalId)))
        .order('desc')
        .take(5);
      if (liveDrafts.some((d) => d.operatorStatus !== 'rejected')) continue;
      await ctx.db.delete(row._id);
      deleted += 1;
    }
    return { ok: true as const, deleted };
  },
});

/* ------------------------------------------------------------------ */
/* Actions: live feed sync + draft generation                          */
/* ------------------------------------------------------------------ */

export interface CommunitySyncResult {
  ok: true;
  outlets: number;
  feeds: number;
  forums: number;
  fetched: number;
  inserted: number;
  updated: number;
  outletStatuses: Record<string, { ok: boolean; count: number; error?: string }>;
  errors: string[];
}

export async function runCommunitySync(ctx: any, nowMs: number): Promise<CommunitySyncResult> {
  const outletDocs: any[] = await ctx.runQuery((internal.geo as any).community.getOutletsInternal, {});
  const outletBySlug = new Map(
    outletDocs.map((doc) => [String(doc.slug ?? ''), outletLike(doc)] as const),
  );
  const errors: string[] = [];
  const outletStatuses: Record<string, { ok: boolean; count: number; error?: string }> = {};
  const threads = new Map<string, CommunityThreadLike>();
  const feedStories: CommunityThreadLike[] = [];
  const failedForumSlugs = new Set<string>();
  let feeds = 0;
  let forums = 0;

  for (const doc of outletDocs) {
    const outlet = outletLike(doc);
    const isForum = Boolean(outlet.forumDiscoveryUrl);
    if (!outlet.feedUrl && !isForum) continue;
    if (isForum) forums += 1;
    else feeds += 1;
    const sourceUrl = isForum ? outlet.forumDiscoveryUrl! : outlet.feedUrl!;
    const url = sanitizeFeedUrl(sourceUrl);
    if (!url) {
      if (isForum) failedForumSlugs.add(outlet.slug);
      outletStatuses[outlet.slug] = { ok: false, count: 0, error: 'invalid feed URL' };
      errors.push(`${outlet.slug}: invalid feed URL`);
      continue;
    }
    const commentOutlet = outlet.commentOutletSlug
      ? outletBySlug.get(outlet.commentOutletSlug)
      : undefined;
    if (outlet.commentOutletSlug && !commentOutlet) {
      if (isForum) failedForumSlugs.add(outlet.slug);
      outletStatuses[outlet.slug] = {
        ok: false,
        count: 0,
        error: `comment outlet missing: ${outlet.commentOutletSlug}`,
      };
      errors.push(`${outlet.slug}: comment outlet missing`);
      continue;
    }
    if (commentOutlet && (!commentOutlet.enabled || !commentOutlet.acceptsComments)) {
      if (isForum) failedForumSlugs.add(outlet.slug);
      outletStatuses[outlet.slug] = {
        ok: false,
        count: 0,
        error: `comment outlet disabled: ${commentOutlet.slug}`,
      };
      continue;
    }
    try {
      let raw = '';
      const pageCount = isForum
        ? Math.max(1, Math.min(10, Math.floor(outlet.forumDiscoveryPages ?? 1)))
        : 1;
      for (let page = 1; page <= pageCount; page += 1) {
        const pageUrl =
          page === 1
            ? url
            : new URL(`index${page}.html`, url.endsWith('/') ? url : `${url}/`).toString();
        const res = await fetch(pageUrl, {
          method: 'GET',
          headers: {
            'User-Agent': FEED_USER_AGENT,
            Accept: isForum
              ? 'text/html,application/xhtml+xml'
              : 'application/rss+xml, application/atom+xml, application/xml, text/xml',
          },
          signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} (${pageUrl})`);
        raw += `${await res.text()}\n`;
      }
      let items = isForum
        ? parseCityDataForumThreads(raw, url, {
            ...(outlet.forumQuery ? { query: outlet.forumQuery } : {}),
            ...(outlet.forumRequireMatch ? { requireMatch: true } : {}),
            limit: 8,
            nowMs,
          })
        : parseRssOrAtom(raw, url, nowMs);
      if (!isForum && outlet.feedQuery) {
        const q = outlet.feedQuery.toLowerCase();
        items = items.filter((item) => `${item.title} ${item.summary}`.toLowerCase().includes(q));
      }
      let count = 0;
      for (const item of items) {
        const thread = buildThreadFromFeedItem({
          outlet,
          ...(commentOutlet ? { commentOutlet } : {}),
          item,
        });
        if (!thread) continue;
        threads.set(thread.externalId, thread);
        if (!isForum) feedStories.push(thread);
        count += 1;
      }
      outletStatuses[outlet.slug] = { ok: true, count };
    } catch (err) {
      if (isForum) failedForumSlugs.add(outlet.slug);
      const msg = err instanceof Error ? err.message : String(err);
      outletStatuses[outlet.slug] = { ok: false, count: 0, error: msg.slice(0, 240) };
      errors.push(`${outlet.slug}: ${msg}`.slice(0, 240));
    }
  }

  // If a reachable forum index has no on-topic thread inside the 14-day window,
  // seed one new-thread prompt from a fresh local story. The operator opens the
  // real new-thread form and posts the approved copy; no auto-posting. A forum
  // that failed to fetch this run is left alone so a transient outage cannot
  // manufacture a duplicate prompt for a hub that already has a fresh thread.
  const storedFreshThreads: CommunityThreadLike[] = await ctx.runQuery(
    (internal.geo as any).community.getFreshForumThreadsInternal,
    { nowMs },
  );
  const newThreadPrompts = planNewThreadPrompts({
    hubs: CAROLINAS_HUB_LOCATIONS.slice(0, 15),
    outlets: [...outletBySlug.values()],
    forumThreads: [...storedFreshThreads, ...threads.values()],
    feedStories,
    nowMs,
    unavailableForumSlugs: failedForumSlugs,
  });
  for (const prompt of newThreadPrompts) {
    if (!threads.has(prompt.externalId)) threads.set(prompt.externalId, prompt);
  }

  const list = [...threads.values()];
  let inserted = 0;
  let updated = 0;
  // Chunk the writes so each mutation stays well inside Convex's 1s user-code budget.
  for (let i = 0; i < list.length; i += 40) {
    const saved = await ctx.runMutation((internal.geo as any).community.saveThreadBatch, {
      threads: list.slice(i, i + 40),
      nowMs,
    });
    inserted += Number(saved?.inserted ?? 0);
    updated += Number(saved?.updated ?? 0);
  }

  return {
    ok: true,
    outlets: outletDocs.length,
    feeds,
    forums,
    fetched: list.length,
    inserted,
    updated,
    outletStatuses,
    errors,
  };
}

interface GenerateResult {
  ok: true;
  candidates: number;
  paused?: boolean;
  pending?: number;
  created: Array<{
    draftId: string;
    channelNumber: number;
    characterName: string;
    outletSlug: string;
    threadTitle: string;
    passed: boolean;
    decision: string;
    reasons: string[];
    usedLlm: boolean;
  }>;
  skipped: Array<{ channelNumber: number; characterName: string; reason: string }>;
  errors: string[];
}

async function runCommunityGenerate(
  ctx: any,
  opts: { limit: number; hubSlug?: string; nowMs: number },
): Promise<GenerateResult> {
  const pending = Number(
    await ctx.runQuery((internal.geo as any).community.countPendingDrafts, {}),
  );
  if (pending >= MAX_PENDING_DRAFTS) {
    return {
      ok: true,
      candidates: 0,
      created: [],
      skipped: [],
      errors: [],
      paused: true,
      pending,
    };
  }
  const candidates: CommunityCandidate[] = await ctx.runQuery(
    (internal.geo as any).community.getDraftCandidatesInternal,
    { limit: opts.limit, hubSlug: opts.hubSlug, nowMs: opts.nowMs },
  );
  const recentFleetTexts: string[] = await ctx.runQuery(
    (internal.geo as any).community.getRecentDraftTextsInternal,
    { limit: 25 },
  );

  const created: GenerateResult['created'] = [];
  const skipped: GenerateResult['skipped'] = [];
  const errors: string[] = [];

  for (const candidate of candidates) {
    const { resident, outlet, thread, voice } = candidate;
    let usedLlm = false;
    let raw = '';

    if (llmConfigured()) {
      try {
        const messages = buildCommunityDraftMessages({
          resident,
          outlet,
          thread,
          voice,
          recentFleetTexts,
        });
        const res = await chat(
          messages,
          Math.max(180, Math.min(600, Math.floor(outlet.maxWords * 2))),
          0.82,
          'fast',
          'batch',
          {
            ctx,
            channelNumber: resident.channelNumber,
            operation: 'community_comment',
          },
        );
        raw = res.text;
        usedLlm = true;
      } catch (err) {
        errors.push(
          `${resident.name} LLM: ${err instanceof Error ? err.message : String(err)}`.slice(0, 240),
        );
      }
    }

    let draftText = raw
      ? parseCommunityDraftResponse(raw, outlet.maxWords)
      : synthesizeCommunityDraft({ resident, thread, outlet, voice });
    const disclosure = composeDisclosure({ resident, outlet });

    let check = validateCommunityDraft({
      draftText,
      disclosure,
      outlet,
      thread,
      resident,
      voice,
      recentFleetTexts,
    });

    if (!check.pass && usedLlm) {
      const fallback = synthesizeCommunityDraft({ resident, thread, outlet, voice });
      const fallbackCheck = validateCommunityDraft({
        draftText: fallback,
        disclosure,
        outlet,
        thread,
        resident,
        voice,
        recentFleetTexts,
      });
      if (fallbackCheck.pass || fallbackCheck.reasons.length < check.reasons.length) {
        draftText = fallback;
        check = fallbackCheck;
        usedLlm = false;
      }
    }

    const payload = composeCommunityPayload({ draftText, disclosure, outlet, thread });
    const key = communityDraftKey(resident.channelNumber, thread.externalId);
    const forumVenue = communityForumVenue(resident.hubSlug, outlet);
    const inserted = await ctx.runMutation((internal.geo as any).community.insertDraft, {
      draftKey: key,
      threadExternalId: thread.externalId,
      threadTitle: thread.title,
      threadUrl: thread.url,
      outletSlug: outlet.slug,
      outletName: outlet.name,
      ...(thread.sourceName ? { sourceName: thread.sourceName } : {}),
      participationMode: outlet.participationMode,
      ...(thread.threadKind === 'new_thread' ? { threadKind: 'new_thread' as const } : {}),
      ...(thread.sourceUrl ? { sourceUrl: thread.sourceUrl } : {}),
      ...forumVenue,
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: resident.channelNumber,
      characterName: resident.name,
      draftText,
      disclosureText: disclosure,
      ...(outlet.participationMode === 'email' ? { emailSubject: payload.emailSubject } : {}),
      ...(outlet.participationMode === 'email' ? { emailBody: payload.emailBody } : {}),
      copyText: payload.copyText,
      wordCount: payload.wordCount,
      decision: check.decision,
      passed: check.pass,
      reasons: check.reasons,
      nowMs: opts.nowMs,
    });

    if (inserted?.ok) {
      created.push({
        draftId: String(inserted.draftId),
        channelNumber: resident.channelNumber,
        characterName: resident.name,
        outletSlug: outlet.slug,
        threadTitle: thread.title,
        passed: check.pass,
        decision: check.decision,
        reasons: check.reasons,
        usedLlm,
      });
    } else {
      skipped.push({
        channelNumber: resident.channelNumber,
        characterName: resident.name,
        reason: String(inserted?.error ?? 'insert rejected'),
      });
    }
  }

  return { ok: true, candidates: candidates.length, created, skipped, errors };
}

export const syncCommunityThreads = action({
  args: { token: v.string() },
  handler: async (ctx, args): Promise<CommunitySyncResult> => {
    requireAdminToken(args.token);
    return await runCommunitySync(ctx, Date.now());
  },
});

export const generateCommunityDrafts = action({
  args: {
    token: v.string(),
    limit: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<GenerateResult> => {
    requireAdminToken(args.token);
    return await runCommunityGenerate(ctx, {
      limit: clamp(args.limit ?? 3, 1, MAX_CANDIDATES_PER_RUN),
      hubSlug: args.hubSlug,
      nowMs: Date.now(),
    });
  },
});

export const communityTick = internalAction({
  args: {},
  handler: async (ctx) => {
    const nowMs = Date.now();
    const out: Record<string, any> = { ok: true };
    try {
      out.seed = await ctx.runMutation(
        (internal.geo as any).community.ensureCommunityOutletsSeeded,
        {},
      );
    } catch (err) {
      out.seedError = err instanceof Error ? err.message : String(err);
    }
    try {
      out.sync = await runCommunitySync(ctx, nowMs);
    } catch (err) {
      out.syncError = err instanceof Error ? err.message : String(err);
    }
    try {
      out.prune = await ctx.runMutation(
        (internal.geo as any).community.pruneCommunity,
        { nowMs },
      );
    } catch (err) {
      out.pruneError = err instanceof Error ? err.message : String(err);
    }
    try {
      out.reconcile = await ctx.runMutation(
        (internal.geo as any).community.reconcileDraftStatuses,
        { nowMs },
      );
    } catch (err) {
      out.reconcileError = err instanceof Error ? err.message : String(err);
    }
    try {
      out.generate = await runCommunityGenerate(ctx, { limit: 3, nowMs });
    } catch (err) {
      out.generateError = err instanceof Error ? err.message : String(err);
    }
    return out;
  },
});

/** Operator-facing one-shot: sync + generate, used by scripts and the admin UI. */
export const communitySweep = action({
  args: { token: v.string(), limit: v.optional(v.number()), hubSlug: v.optional(v.string()) },
  handler: async (ctx, args): Promise<any> => {
    requireAdminToken(args.token);
    const nowMs = Date.now();
    const seed = await ctx.runMutation(
      (internal.geo as any).community.ensureCommunityOutletsSeeded,
      {},
    );
    const sync = await runCommunitySync(ctx, nowMs);
    const prune = await ctx.runMutation(
      (internal.geo as any).community.pruneCommunity,
      { nowMs },
    );
    const generate = await runCommunityGenerate(ctx, {
      limit: clamp(args.limit ?? 3, 1, MAX_CANDIDATES_PER_RUN),
      hubSlug: args.hubSlug,
      nowMs,
    });
    const reconcile = await ctx.runMutation(
      (internal.geo as any).community.reconcileDraftStatuses,
      { nowMs },
    );
    return { ok: true, seed, sync, prune, generate, reconcile };
  },
});
