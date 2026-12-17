import { useCallback, useEffect, useState } from 'react';
import { formatCh } from './types';
import {
  buildStalwartReplyPayload,
  formatLatencyMs,
  formatReplySubject,
  isAitownInboundCandidate,
  isMirroredComm,
  llmTelemetryBadge,
  stalwartStatusClass,
  type LlmTelemetryOverview,
} from './autonomyOverviewHelpers';

/**
 * Autonomy & Mail operations panel (US-005).
 *
 * Operator surface over four `/admin-api` read routes plus three fail-closed controls:
 * per-character computer jobs, Grounded Presence (# A) draft verdicts, the Stalwart
 * outbox + bounce brake, and DMARC/TLS-RPT deliverability. Every action is a POST the
 * Convex HTTP layer re-validates (quarantine, concurrency cap, prompt bounds), so the
 * panel never becomes the only gate.
 */

const API_BASE = ((import.meta.env.VITE_CONVEX_SITE_URL as string | undefined) ?? '').replace(
  /\/$/,
  '',
);

type ComputerJob = {
  _id?: string;
  jobId: string;
  channelNumber: number;
  mode: string;
  status: string;
  prompt?: string;
  output?: string;
  error?: string;
  attempts?: number;
  createdAt: number;
  claimedAt?: number;
  startedAt?: number;
  finishedAt?: number;
};

type GroundedDraft = {
  _id?: string;
  draftId?: string;
  channelNumber: number;
  characterName?: string;
  platform: string;
  placeName?: string;
  sourceVisitId?: string | null;
  draftText: string;
  editedText?: string | null;
  decision: string;
  passed: boolean;
  reasons?: string[];
  operatorStatus?: 'pending' | 'approved' | 'rejected';
  reviewedBy?: string | null;
  reviewedAt?: number | null;
  reviewNote?: string | null;
  scheduledPostAt?: number;
  createdAt: number;
};

type LocalFeedAdminItem = {
  _id?: string;
  externalId: string;
  source: string;
  hubSlug: string;
  title: string;
  summary: string;
  severity: string;
  url: string;
  publishedAt: number;
  expiresAt: number;
  fetchedAt?: number;
};

type FeedSourceStatus =
  | { ok: true; count: number; items: number }
  | { ok: true; skipped: true; reason: string }
  | { ok: false; count: 0; error: string };

type FeedSyncSummary = {
  ok: boolean;
  syncedCount: number;
  deduplicatedCount: number;
  sourceStatuses: Record<string, FeedSourceStatus>;
  errors: string[];
};

type AdminFeedsResponse = {
  ok: boolean;
  items: LocalFeedAdminItem[];
  count: number;
};

type InboundMailItem = {
  commId?: string;
  _id?: string;
  channelNumber: number;
  characterName?: string;
  direction: string;
  channel: string;
  status: string;
  subject?: string;
  body?: string;
  summary?: string;
  fromAddress?: string;
  toAddress?: string;
  peerAddress?: string;
  maskedPeerAddress?: string;
  maskedFromAddress?: string;
  externalId?: string;
  senderAuthenticated?: boolean;
  mirroredAt?: number;
  imapUid?: number;
  mailbox?: string;
  mailId?: string;
  replyToCommId?: string;
  inReplyTo?: string;
  references?: string;
  createdAt: number;
  updatedAt?: number;
};

type StalwartOutboxItem = {
  mailId: string;
  channelNumber: number;
  hubSlug?: string;
  characterName?: string;
  fromAddress: string;
  toAddress: string;
  subject: string;
  body: string;
  replyToCommId?: string;
  inReplyTo?: string;
  references?: string;
  status: string;
  attempts: number;
  bounceType?: string;
  smtpCode?: number;
  smtpResponse?: string;
  error?: string;
  claimedAt?: number;
  sentAt?: number;
  createdAt: number;
  updatedAt: number;
};

type StalwartHealth = {
  tripped: boolean;
  reason?: string | null;
  queue: {
    queued: number;
    claimed: number;
    sent?: number;
    bounced?: number;
    complained?: number;
    failed: number;
    cancelled: number;
  };
  deliverability: {
    sentCount: number;
    hardBounceCount: number;
    complaintCount: number;
    hardBounceRate: number;
    complaintRate: number;
    sampled: boolean;
    minSampleSize: number;
  };
};

type AdminOverviewSnapshot = {
  alerts?: {
    openCount: number;
    criticalCount: number;
    highCount: number;
    mediumCount: number;
    bySeverity?: Record<string, number>;
    byCategory?: Record<string, number>;
  };
  computers?: {
    totalComputers: number;
    idle: number;
    running: number;
    paused: number;
    quarantined: number;
    maxConcurrent: number;
    activeRunning?: number;
    activeJobs: number;
    jobs: {
      queued: number;
      claimed: number;
      running: number;
      completed: number;
      failed: number;
      cancelled: number;
    };
  };
  stalwart?: StalwartHealth;
  groundedPresence?: {
    totalDrafts: number;
    pending?: number;
    approved?: number;
    rejected?: number;
    approveDraft: number;
    delay: number;
    rewrite: number;
    skip: number;
    passedCount: number;
    pendingReview?: number;
    pendingOperatorReview: number;
  };
  deliverability?: DeliverabilitySummary;
  llmTelemetry?: LlmTelemetryOverview;
};

type DeliverabilitySummary = {
  reportCount: number;
  dmarcReportCount: number;
  tlsReportCount: number;
  totalMessages: number;
  spfPassRate: number;
  dkimPassRate: number;
  dmarcAlignedRate: number;
  tlsSessionCount: number;
  tlsSuccessRate: number;
  healthGrade: 'healthy' | 'warning' | 'critical';
  reasons: string[];
  hasData: boolean;
};

async function adminFetch<T>(token: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    throw new Error(parsed?.error ?? parsed?.message ?? `HTTP ${res.status}`);
  }
  if (parsed && parsed.ok === false) {
    throw new Error(parsed.error ?? 'request rejected');
  }
  return parsed as T;
}

function pct(rate?: number): string {
  return typeof rate === 'number' && Number.isFinite(rate) ? `${(rate * 100).toFixed(2)}%` : '—';
}

function gradeClass(grade?: DeliverabilitySummary['healthGrade']): string {
  if (grade === 'healthy') return 'ok';
  if (grade === 'critical') return 'err';
  return 'warn';
}

function jobStatusClass(status: string): string {
  if (status === 'completed') return 'ok';
  if (status === 'failed' || status === 'cancelled') return 'err';
  if (status === 'claimed' || status === 'running') return 'warn';
  return '';
}

function draftDecisionClass(decision: string, passed: boolean): string {
  if (passed || decision === 'approve_draft') return 'ok';
  if (decision === 'skip') return 'err';
  return 'warn';
}

function operatorStatusClass(status?: string): string {
  if (status === 'approved') return 'ok';
  if (status === 'rejected') return 'err';
  return 'warn';
}

function feedSeverityClass(severity: string): string {
  const s = severity.toLowerCase();
  if (s === 'extreme' || s === 'severe' || s === 'high') return 'err';
  if (s === 'moderate') return 'warn';
  return '';
}

function safeHttpUrl(raw?: string): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function shortTime(ms?: number): string {
  return ms ? new Date(ms).toLocaleString() : '—';
}

export default function AutonomyMailPanel({
  token,
  initialChannel,
}: {
  token: string;
  initialChannel: number;
}) {
  const [jobs, setJobs] = useState<ComputerJob[]>([]);
  const [drafts, setDrafts] = useState<GroundedDraft[]>([]);
  const [overview, setOverview] = useState<AdminOverviewSnapshot | null>(null);
  const [feeds, setFeeds] = useState<LocalFeedAdminItem[]>([]);
  const [outboxItems, setOutboxItems] = useState<StalwartOutboxItem[]>([]);
  const [inboundItems, setInboundItems] = useState<InboundMailItem[]>([]);
  const [outboxError, setOutboxError] = useState<string | null>(null);
  const [inboundError, setInboundError] = useState<string | null>(null);
  const [replyOpen, setReplyOpen] = useState<Record<string, boolean>>({});
  const [replyDrafts, setReplyDrafts] = useState<
    Record<string, { subject: string; body: string }>
  >({});
  const [replyFeedback, setReplyFeedback] = useState<
    Record<string, { kind: 'ok' | 'err'; text: string }>
  >({});
  const [feedSourceFilter, setFeedSourceFilter] = useState<string>('');
  const [feedHubFilter, setFeedHubFilter] = useState<string>('');
  const [feedSyncSummary, setFeedSyncSummary] = useState<FeedSyncSummary | null>(null);
  const [draftEdits, setDraftEdits] = useState<Record<string, string>>({});
  const [rejectNotes, setRejectNotes] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [flash, setFlash] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [chInput, setChInput] = useState<string>(String(initialChannel || 1));
  const [mode, setMode] = useState<'task' | 'shell' | 'browser'>('task');
  const [prompt, setPrompt] = useState<string>('');

  const refresh = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    const feedParams = new URLSearchParams({ limit: '30' });
    if (feedSourceFilter) feedParams.set('source', feedSourceFilter);
    if (feedHubFilter.trim()) feedParams.set('hub', feedHubFilter.trim());

    const [jobsRes, draftsRes, overviewRes, feedsRes, outboxRes, historyRes] =
      await Promise.allSettled([
        adminFetch<{ jobs: ComputerJob[] }>(token, '/admin-api/computer/jobs?limit=25'),
        adminFetch<GroundedDraft[]>(token, '/admin-api/presence/drafts?limit=20'),
        adminFetch<AdminOverviewSnapshot>(token, '/admin-api/overview'),
        adminFetch<AdminFeedsResponse>(token, `/admin-api/feeds?${feedParams.toString()}`),
        adminFetch<{ ok?: boolean; items?: StalwartOutboxItem[] }>(
          token,
          '/admin-api/comms/stalwart/outbox?limit=25',
        ),
        adminFetch<{ ok?: boolean; items?: InboundMailItem[] }>(
          token,
          '/admin-api/comms/history?limit=25',
        ),
      ]);

    const failures: string[] = [];
    if (jobsRes.status === 'fulfilled') setJobs(jobsRes.value?.jobs ?? []);
    else failures.push(`computer/jobs: ${formatErr(jobsRes.reason)}`);

    if (draftsRes.status === 'fulfilled') setDrafts(draftsRes.value ?? []);
    else failures.push(`presence/drafts: ${formatErr(draftsRes.reason)}`);

    if (overviewRes.status === 'fulfilled') setOverview(overviewRes.value);
    else failures.push(`overview: ${formatErr(overviewRes.reason)}`);

    if (feedsRes.status === 'fulfilled') setFeeds(feedsRes.value?.items ?? []);
    else failures.push(`feeds: ${formatErr(feedsRes.reason)}`);

    if (outboxRes.status === 'fulfilled') {
      setOutboxItems(outboxRes.value?.items ?? []);
      setOutboxError(null);
    } else {
      const msg = formatErr(outboxRes.reason);
      setOutboxError(msg);
      failures.push(`stalwart/outbox: ${msg}`);
    }

    if (historyRes.status === 'fulfilled') {
      setInboundItems((historyRes.value?.items ?? []).filter(isAitownInboundCandidate));
      setInboundError(null);
    } else {
      const msg = formatErr(historyRes.reason);
      setInboundError(msg);
      failures.push(`comms/history: ${msg}`);
    }

    if (failures.length > 0) {
      setFlash({ kind: 'err', text: failures.join(' · ') });
    }
    setLoading(false);
  }, [token, feedSourceFilter, feedHubFilter]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function handleRunJob(e: React.FormEvent) {
    e.preventDefault();
    const channelNumber = Math.floor(Number(chInput));
    if (!Number.isFinite(channelNumber) || channelNumber <= 0) {
      setFlash({ kind: 'err', text: 'Character channel must be a positive number (e.g. 110).' });
      return;
    }
    if (!prompt.trim()) {
      setFlash({ kind: 'err', text: 'A prompt is required to enqueue a computer job.' });
      return;
    }
    setBusy('run-job');
    setFlash(null);
    try {
      const res = await adminFetch<{ jobId?: string; status?: string }>(
        token,
        '/admin-api/computer/run',
        { channelNumber, mode, prompt: prompt.trim() },
      );
      setFlash({
        kind: 'ok',
        text: `Queued ${mode} job for ${formatCh(channelNumber)} (job ${res?.jobId ?? 'created'}, status ${res?.status ?? 'queued'}).`,
      });
      setPrompt('');
      await refresh();
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusy(null);
    }
  }

  async function handleReclaimJobs() {
    setBusy('reclaim-jobs');
    setFlash(null);
    try {
      const res = await adminFetch<{
        reclaimedCount: number;
        requeuedCount: number;
        failedCount: number;
        computersIdled: number;
      }>(token, '/admin-api/computer/reclaim-stale', {});
      setFlash({
        kind: 'ok',
        text: `Reclaimed ${res.reclaimedCount} stale job(s): ${res.requeuedCount} requeued, ${res.failedCount} failed, ${res.computersIdled} computer(s) returned to idle.`,
      });
      await refresh();
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusy(null);
    }
  }

  async function handleReclaimClaims() {
    setBusy('reclaim-claims');
    setFlash(null);
    try {
      const res = await adminFetch<{ reclaimedCount: number }>(
        token,
        '/admin-api/comms/stalwart/reclaim-stale',
        {},
      );
      setFlash({
        kind: 'ok',
        text: `Requeued ${res.reclaimedCount} stale Stalwart claim(s).`,
      });
      await refresh();
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusy(null);
    }
  }

  async function handleResetBrake() {
    setBusy('reset-brake');
    setFlash(null);
    try {
      const res = await adminFetch<{ brakeResetAt?: number; resetBy?: string }>(
        token,
        '/admin-api/comms/stalwart/reset-brake',
        { resetBy: 'admin-console' },
      );
      setFlash({
        kind: 'ok',
        text: `Bounce brake reset by ${res?.resetBy ?? 'admin-console'} at ${shortTime(res?.brakeResetAt)}. Prior bounces no longer count.`,
      });
      await refresh();
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusy(null);
    }
  }

  async function handleExtractDrafts() {
    setBusy('extract-drafts');
    setFlash(null);
    try {
      const res = await adminFetch<{ extractedCount: number; skippedCount: number }>(
        token,
        '/admin-api/presence/extract',
        { limit: 10 },
      );
      setFlash({
        kind: 'ok',
        text: `Extracted ${res.extractedCount} grounded draft(s) from location history (${res.skippedCount} skipped).`,
      });
      await refresh();
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusy(null);
    }
  }

  async function handleApproveDraft(draft: GroundedDraft) {
    const draftId = (draft.draftId ?? draft._id ?? '').trim();
    if (!draftId) {
      setFlash({ kind: 'err', text: 'Draft ID is missing; refresh and retry.' });
      return;
    }
    const rawText = draftEdits[draftId] ?? draft.editedText ?? draft.draftText;
    const editedText = rawText.trim();
    if (!editedText) {
      setFlash({ kind: 'err', text: 'editedText cannot be empty when approving a draft.' });
      return;
    }
    setBusy(`approve-${draftId}`);
    setFlash(null);
    try {
      await adminFetch<{ ok: true; draft?: GroundedDraft }>(
        token,
        '/admin-api/presence/drafts/approve',
        {
          draftId,
          editedText,
          reviewedBy: 'operator',
        },
      );
      setDraftEdits((prev) => {
        const next = { ...prev };
        delete next[draftId];
        return next;
      });
      setFlash({
        kind: 'ok',
        text: `Approved grounded draft for ${formatCh(draft.channelNumber)}.`,
      });
      await refresh();
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusy(null);
    }
  }

  async function handleRejectDraft(draft: GroundedDraft) {
    const draftId = (draft.draftId ?? draft._id ?? '').trim();
    if (!draftId) {
      setFlash({ kind: 'err', text: 'Draft ID is missing; refresh and retry.' });
      return;
    }
    const reviewNote = (rejectNotes[draftId] ?? '').trim();
    setBusy(`reject-${draftId}`);
    setFlash(null);
    try {
      await adminFetch<{ ok: true; draft?: GroundedDraft }>(
        token,
        '/admin-api/presence/drafts/reject',
        {
          draftId,
          ...(reviewNote ? { reviewNote } : {}),
          reviewedBy: 'operator',
        },
      );
      setRejectNotes((prev) => {
        const next = { ...prev };
        delete next[draftId];
        return next;
      });
      setFlash({
        kind: 'ok',
        text: `Rejected grounded draft for ${formatCh(draft.channelNumber)}.`,
      });
      await refresh();
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusy(null);
    }
  }

  async function handleSyncFeeds() {
    setBusy('sync-feeds');
    setFlash(null);
    try {
      const res = await adminFetch<FeedSyncSummary>(token, '/admin-api/feeds/sync', {});
      setFeedSyncSummary(res);
      const errCount = res.errors?.length ?? 0;
      setFlash({
        kind: errCount > 0 ? 'err' : 'ok',
        text:
          errCount > 0
            ? `Synced ${res.syncedCount} new / ${res.deduplicatedCount} existing feed item(s) with ${errCount} source error(s).`
            : `Synced ${res.syncedCount} new / ${res.deduplicatedCount} existing Carolinas feed item(s).`,
      });
      await refresh();
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusy(null);
    }
  }

  async function handleReplyViaAitown(item: InboundMailItem) {
    const rowId = (item.commId ?? item._id ?? '').trim();
    if (!rowId) {
      setFlash({ kind: 'err', text: 'Inbound message ID is missing; refresh and retry.' });
      return;
    }
    const draft = replyDrafts[rowId] ?? {
      subject: formatReplySubject(item.subject),
      body: '',
    };
    if (!draft.body.trim()) {
      setReplyFeedback((prev) => ({
        ...prev,
        [rowId]: { kind: 'err', text: 'Reply body is required.' },
      }));
      return;
    }
    setBusy(`reply-${rowId}`);
    setReplyFeedback((prev) => {
      const next = { ...prev };
      delete next[rowId];
      return next;
    });
    setFlash(null);
    try {
      const payload = buildStalwartReplyPayload({
        item,
        subject: draft.subject,
        body: draft.body,
        allowUnmaskedToAddress: true,
      });
      const res = await adminFetch<{ ok: true; mailId: string }>(
        token,
        '/admin-api/comms/stalwart/enqueue',
        payload,
      );
      setReplyFeedback((prev) => ({
        ...prev,
        [rowId]: {
          kind: 'ok',
          text: `Queued reply via @aitown.tv (mailId: ${res.mailId})`,
        },
      }));
      setReplyOpen((prev) => ({ ...prev, [rowId]: false }));
      setReplyDrafts((prev) => {
        const next = { ...prev };
        delete next[rowId];
        return next;
      });
      setFlash({
        kind: 'ok',
        text: `Queued @aitown.tv reply ${res.mailId} for ${formatCh(item.channelNumber)}.`,
      });
      await refresh();
    } catch (err) {
      const msg = formatErr(err);
      setReplyFeedback((prev) => ({
        ...prev,
        [rowId]: { kind: 'err', text: msg },
      }));
      setFlash({ kind: 'err', text: msg });
    } finally {
      setBusy(null);
    }
  }

  const mail = overview?.stalwart ?? null;
  const deliverability = overview?.deliverability ?? null;
  const alerts = overview?.alerts;
  const computers = overview?.computers;
  const grounded = overview?.groundedPresence;
  const llm = overview?.llmTelemetry;
  const llmBadge = llmTelemetryBadge(llm);
  const grade = deliverability?.healthGrade;

  return (
    <div className="adm-autonomy">
      <div className="adm-autonomy-head">
        <div>
          <div className="geo-kicker">Autonomy &amp; Mail</div>
          <div className="geo-sub">
            Per-character computers, Grounded Presence (# A) drafts, Stalwart outbox/bounce
            brake, DMARC/TLS-RPT deliverability, and LLM telemetry. Controls are fail-closed server-side.
          </div>
        </div>
        <div className="adm-btn-row">
          <button
            type="button"
            className="geo-btn"
            disabled={loading || busy !== null}
            onClick={() => void refresh()}
          >
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      {flash ? <div className={`adm-banner-msg ${flash.kind}`}>{flash.text}</div> : null}

      <div className="adm-kpis" style={{ marginBottom: 14 }}>
        <div className={`adm-kpi${(alerts?.openCount ?? 0) > 0 ? ' warn' : ' accent'}`}>
          <span className="lbl">Open Alerts</span>
          <span className="val mono">
            {alerts?.openCount ?? 0}
            <span className="sub">
              {alerts?.highCount ?? 0} high · {alerts?.mediumCount ?? 0} med
            </span>
          </span>
        </div>
        <div className="adm-kpi accent">
          <span className="lbl">Computers</span>
          <span className="val mono">
            {computers?.activeJobs ?? 0}
            <span className="sub">
              / {computers?.maxConcurrent ?? 15} active · {computers?.jobs.queued ?? 0} queued ·{' '}
              {computers?.quarantined ?? 0} quar
            </span>
          </span>
        </div>
        <div className={`adm-kpi${mail?.tripped ? ' warn' : ''}`}>
          <span className="lbl">Stalwart Outbox</span>
          <span className="val mono">
            {mail?.queue.queued ?? 0}
            <span className="sub">
              queued · {mail?.queue.sent ?? mail?.deliverability.sentCount ?? 0} sent ·{' '}
              {mail?.tripped ? 'brake tripped' : 'clear'}
            </span>
          </span>
        </div>
        <div className="adm-kpi">
          <span className="lbl">Grounded (# A)</span>
          <span className="val mono">
            {grounded?.approved ?? 0}
            <span className="sub">
              / {grounded?.totalDrafts ?? 0} approved ·{' '}
              {grounded?.pending ?? grounded?.pendingOperatorReview ?? 0} pending
              {(grounded?.rejected ?? 0) > 0 ? ` · ${grounded?.rejected} rejected` : ''}
            </span>
          </span>
        </div>
        <div className={`adm-kpi${grade === 'critical' || grade === 'warning' ? ' warn' : ' accent'}`}>
          <span className="lbl">Deliverability</span>
          <span className="val mono">
            {grade ?? '—'}
            <span className="sub">
              DMARC {pct(deliverability?.dmarcAlignedRate)} · TLS {pct(deliverability?.tlsSuccessRate)}
            </span>
          </span>
        </div>
        <div className={`adm-kpi${llmBadge.cls === 'err' || llmBadge.cls === 'warn' ? ' warn' : ' accent'}`}>
          <span className="lbl">LLM (24h)</span>
          <span className="val mono">
            {llm?.totalCalls ?? 0}
            <span className="sub">
              p50 {formatLatencyMs(llm?.p50LatencyMs)} · p95 {formatLatencyMs(llm?.p95LatencyMs)} ·{' '}
              {pct(llm?.fallbackRate)} fb
            </span>
          </span>
        </div>
      </div>

      <div className="adm-cards-grid">
        {/* DMARC / TLS-RPT deliverability */}
        <div className="adm-card">
          <div className="adm-card-head">
            <div>
              <div className="adm-card-title">DMARC / TLS-RPT Deliverability</div>
              <div className="geo-hint" style={{ margin: 0 }}>
                Last 30 days · {deliverability?.reportCount ?? 0} report(s)
              </div>
            </div>
            <span className={`adm-badge ${gradeClass(grade)}`}>
              {grade ? grade : 'no data'}
            </span>
          </div>
          <div className="adm-summary-box">
            <div className="adm-kv">
              <span className="k">SPF pass rate</span>
              <span className="mono">{pct(deliverability?.spfPassRate)}</span>
            </div>
            <div className="adm-kv">
              <span className="k">DKIM pass rate</span>
              <span className="mono">{pct(deliverability?.dkimPassRate)}</span>
            </div>
            <div className="adm-kv">
              <span className="k">DMARC aligned</span>
              <span className="mono">{pct(deliverability?.dmarcAlignedRate)}</span>
            </div>
            <div className="adm-kv">
              <span className="k">TLS success</span>
              <span className="mono">{pct(deliverability?.tlsSuccessRate)}</span>
            </div>
            <div className="adm-kv">
              <span className="k">DMARC messages</span>
              <span className="mono">{deliverability?.totalMessages ?? 0}</span>
            </div>
            <div className="adm-kv">
              <span className="k">TLS sessions</span>
              <span className="mono">{deliverability?.tlsSessionCount ?? 0}</span>
            </div>
          </div>
          {deliverability && !deliverability.hasData ? (
            <div className="geo-hint" style={{ margin: 0 }}>
              No dmarc@ / tlsrpt@ reports ingested yet. Grade stays “warning” until real
              aggregate reports arrive — unknown is never reported as healthy.
            </div>
          ) : null}
          {deliverability?.reasons?.length ? (
            <ul className="adm-reason-list">
              {deliverability.reasons.map((reason) => (
                <li key={reason} className="mono">
                  {reason}
                </li>
              ))}
            </ul>
          ) : null}
        </div>

        {/* Stalwart outbox + bounce brake */}
        <div className="adm-card">
          <div className="adm-card-head">
            <div>
              <div className="adm-card-title">Stalwart Outbox &amp; Bounce Brake</div>
              <div className="geo-hint" style={{ margin: 0 }}>
                3% hard-bounce / 0.1% complaint cutoff · min sample{' '}
                {mail?.deliverability.minSampleSize ?? 0}
              </div>
            </div>
            <span className={`adm-badge ${mail?.tripped ? 'err' : 'ok'}`}>
              {mail?.tripped ? 'brake tripped' : 'clear'}
            </span>
          </div>
          {mail?.tripped ? (
            <div className="adm-banner-msg err" style={{ margin: 0 }}>
              Claims are paused: {mail.reason ?? 'hard-bounce / complaint threshold reached'}.
              Review the bounce batch, then reset the brake.
            </div>
          ) : null}
          <div className="adm-summary-box">
            <div className="adm-kv">
              <span className="k">Queue</span>
              <span className="mono">
                {mail?.queue.queued ?? 0} queued · {mail?.queue.claimed ?? 0} claimed ·{' '}
                {mail?.queue.failed ?? 0} failed · {mail?.queue.cancelled ?? 0} cancelled
              </span>
            </div>
            <div className="adm-kv">
              <span className="k">Sent</span>
              <span className="mono">{mail?.deliverability.sentCount ?? 0}</span>
            </div>
            <div className="adm-kv">
              <span className="k">Hard bounce</span>
              <span className="mono">
                {pct(mail?.deliverability.hardBounceRate)} ({mail?.deliverability.hardBounceCount ?? 0})
              </span>
            </div>
            <div className="adm-kv">
              <span className="k">Complaints</span>
              <span className="mono">
                {pct(mail?.deliverability.complaintRate)} ({mail?.deliverability.complaintCount ?? 0})
              </span>
            </div>
            <div className="adm-kv">
              <span className="k">Sampled</span>
              <span className="mono">
                {mail
                  ? `${mail.deliverability.sentCount + mail.deliverability.hardBounceCount} (${
                      mail.deliverability.sampled ? 'sampled' : 'below min sample'
                    })`
                  : '—'}
              </span>
            </div>
          </div>
          <div className="adm-btn-row">
            <button
              type="button"
              className="geo-btn"
              disabled={busy !== null}
              onClick={() => void handleReclaimClaims()}
              title="Requeue Stalwart claims whose worker has been silent for more than 10 minutes"
            >
              {busy === 'reclaim-claims' ? 'Reclaiming…' : 'Reclaim Stale Claims'}
            </button>
            {mail?.tripped ? (
              <button
                type="button"
                className="adm-btn-danger"
                disabled={busy !== null}
                onClick={() => void handleResetBrake()}
                title="Resolve the brake alert and ignore bounces finished before now"
              >
                {busy === 'reset-brake' ? 'Resetting…' : 'Reset Bounce Brake'}
              </button>
            ) : null}
          </div>
        </div>

        {/* Run a computer job */}
        <div className="adm-card">
          <div className="adm-card-head">
            <div>
              <div className="adm-card-title">Run Computer Job</div>
              <div className="geo-hint" style={{ margin: 0 }}>
                Enqueues a hibernating Agent Zero container job (POST /admin-api/computer/run).
              </div>
            </div>
          </div>
          <form onSubmit={handleRunJob} className="adm-field-grid">
            <div className="adm-field">
              <label>Character</label>
              <input
                className="adm-input mono"
                value={chInput}
                onChange={(e) => setChInput(e.target.value)}
                placeholder="110"
                inputMode="numeric"
              />
            </div>
            <div className="adm-field">
              <label>Mode</label>
              <select
                className="adm-select"
                value={mode}
                onChange={(e) => setMode(e.target.value as 'task' | 'shell' | 'browser')}
              >
                <option value="task">task (headless LLM)</option>
                <option value="shell">shell</option>
                <option value="browser">browser</option>
              </select>
            </div>
            <div className="adm-field full">
              <label>Prompt</label>
              <textarea
                className="adm-textarea"
                rows={4}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Draft a Sunday-morning local-feed post in this resident's voice…"
              />
            </div>
            <div className="adm-field full adm-btn-row">
              <button type="submit" className="geo-btn active" disabled={busy !== null}>
                {busy === 'run-job' ? 'Queueing…' : 'Run Computer Job'}
              </button>
              <button
                type="button"
                className="geo-btn"
                disabled={busy !== null}
                onClick={() => void handleReclaimJobs()}
                title="Requeue or fail claimed/running jobs past their timeout so the 15-PC pool never wedges"
              >
                {busy === 'reclaim-jobs' ? 'Reclaiming…' : 'Reclaim Stale Jobs'}
              </button>
            </div>
          </form>
        </div>

        {/* Recent # A draft verdicts */}
        <div className="adm-card">
          <div className="adm-card-head">
            <div>
              <div className="adm-card-title">Grounded Presence (# A) Drafts</div>
              <div className="geo-hint" style={{ margin: 0 }}>
                Extract from location history, edit copy, and approve or reject before publish
              </div>
            </div>
            <div className="adm-btn-row" style={{ marginTop: 0 }}>
              <button
                type="button"
                className="geo-btn"
                disabled={busy !== null}
                onClick={() => void handleExtractDrafts()}
              >
                {busy === 'extract-drafts' ? 'Extracting…' : 'Extract Drafts'}
              </button>
              <span className="adm-badge">{drafts.length}</span>
            </div>
          </div>
          <div className="adm-comms-log" style={{ maxHeight: 420, overflowY: 'auto' }}>
            {drafts.length === 0 ? (
              <div className="geo-hint" style={{ margin: 0 }}>
                No grounded drafts evaluated yet.
              </div>
            ) : (
              drafts.map((draft) => {
                const draftId = (draft.draftId ?? draft._id ?? '').trim();
                const rowKey = draftId || `${draft.channelNumber}-${draft.createdAt}`;
                const opStatus = draft.operatorStatus ?? 'pending';
                const currentEdit = draftEdits[draftId] ?? draft.editedText ?? draft.draftText;
                const rejectNote = rejectNotes[draftId] ?? '';
                const isFinal = opStatus === 'approved' || opStatus === 'rejected';
                return (
                  <div key={rowKey} className="adm-comm-row">
                    <div className="adm-comm-meta">
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                        <span
                          className={`adm-badge ${draftDecisionClass(draft.decision, draft.passed)}`}
                        >
                          {draft.decision} · {draft.passed ? 'passed' : 'blocked'}
                        </span>
                        <span className={`adm-badge ${operatorStatusClass(opStatus)}`}>
                          {opStatus}
                        </span>
                        <span className="mono">
                          {formatCh(draft.channelNumber)} · {draft.platform}
                          {draft.placeName ? ` · ${draft.placeName}` : ''}
                        </span>
                      </div>
                      <span className="mono" style={{ color: 'var(--muted)', fontSize: 11 }}>
                        {shortTime(draft.createdAt)}
                      </span>
                    </div>
                    {draft.sourceVisitId ? (
                      <div className="mono" style={{ color: 'var(--muted)', fontSize: 11 }}>
                        visit: {draft.sourceVisitId}
                      </div>
                    ) : null}
                    <textarea
                      className="adm-textarea"
                      rows={3}
                      aria-label={`editedText for ${formatCh(draft.channelNumber)}`}
                      value={currentEdit}
                      disabled={isFinal || busy !== null}
                      onChange={(e) => {
                        if (!draftId) return;
                        const nextVal = e.target.value;
                        setDraftEdits((prev) => ({ ...prev, [draftId]: nextVal }));
                      }}
                    />
                    {!isFinal ? (
                      <div className="adm-btn-row" style={{ marginTop: 4 }}>
                        <input
                          className="adm-input"
                          style={{ flex: 1, minWidth: 160 }}
                          placeholder="Optional reject note…"
                          value={rejectNote}
                          disabled={busy !== null}
                          onChange={(e) => {
                            if (!draftId) return;
                            const nextNote = e.target.value;
                            setRejectNotes((prev) => ({ ...prev, [draftId]: nextNote }));
                          }}
                        />
                        <button
                          type="button"
                          className="geo-btn active"
                          disabled={busy !== null || !draftId || !currentEdit.trim()}
                          onClick={() => void handleApproveDraft(draft)}
                        >
                          {busy === `approve-${draftId}` ? 'Approving…' : 'Approve'}
                        </button>
                        <button
                          type="button"
                          className="adm-btn-danger"
                          disabled={busy !== null || !draftId}
                          onClick={() => void handleRejectDraft(draft)}
                        >
                          {busy === `reject-${draftId}` ? 'Rejecting…' : 'Reject'}
                        </button>
                      </div>
                    ) : (
                      <div className="mono" style={{ color: 'var(--muted)', fontSize: 11 }}>
                        Reviewed by {draft.reviewedBy ?? 'operator'} at {shortTime(draft.reviewedAt ?? undefined)}
                        {draft.reviewNote ? ` · note: ${draft.reviewNote}` : ''}
                      </div>
                    )}
                    {draft.reasons?.length ? (
                      <div className="mono" style={{ color: '#f08c7a', fontSize: 11 }}>
                        {draft.reasons.join(' · ')}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Carolinas Local Feeds */}
        <div className="adm-card">
          <div className="adm-card-head">
            <div>
              <div className="adm-card-title">Carolinas Local Feeds</div>
              <div className="geo-hint" style={{ margin: 0 }}>
                NWS alerts, NCDOT/SCDOT traffic incidents, and local Carolinas RSS
              </div>
            </div>
            <div className="adm-btn-row" style={{ marginTop: 0 }}>
              <button
                type="button"
                className="geo-btn active"
                disabled={busy !== null}
                onClick={() => void handleSyncFeeds()}
              >
                {busy === 'sync-feeds' ? 'Syncing…' : 'Sync Feeds Now'}
              </button>
              <span className="adm-badge">{feeds.length}</span>
            </div>
          </div>
          <form
            className="adm-field-grid"
            onSubmit={(e) => {
              e.preventDefault();
              void refresh();
            }}
          >
            <div className="adm-field">
              <label>Source</label>
              <select
                className="adm-select"
                value={feedSourceFilter}
                onChange={(e) => setFeedSourceFilter(e.target.value)}
              >
                <option value="">All sources</option>
                <option value="nws">NWS Weather</option>
                <option value="ncdot">NCDOT Traffic</option>
                <option value="scdot">SCDOT Traffic</option>
                <option value="rss">Local RSS</option>
              </select>
            </div>
            <div className="adm-field">
              <label>Hub Filter</label>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  className="adm-input"
                  value={feedHubFilter}
                  onChange={(e) => setFeedHubFilter(e.target.value)}
                  placeholder="e.g. ballantyne"
                />
                <button type="submit" className="geo-btn" disabled={loading || busy !== null}>
                  Filter
                </button>
              </div>
            </div>
          </form>
          {feedSyncSummary ? (
            <div className="adm-summary-box">
              <div className="adm-kv">
                <span className="k">Last sync</span>
                <span className="mono">
                  +{feedSyncSummary.syncedCount} new · {feedSyncSummary.deduplicatedCount} deduped
                </span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {Object.entries(feedSyncSummary.sourceStatuses).map(([src, st]) => {
                  const isSkipped = st.ok && 'skipped' in st && st.skipped;
                  const badgeCls = !st.ok ? 'err' : isSkipped ? 'warn' : 'ok';
                  const detail = !st.ok
                    ? st.error
                    : 'skipped' in st && st.skipped
                      ? st.reason
                      : `${'count' in st ? st.count : 0} items`;
                  return (
                    <span key={src} className={`adm-badge ${badgeCls}`} title={detail}>
                      {src}: {detail}
                    </span>
                  );
                })}
              </div>
            </div>
          ) : null}
          <div className="adm-comms-log" style={{ maxHeight: 340, overflowY: 'auto' }}>
            {feeds.length === 0 ? (
              <div className="geo-hint" style={{ margin: 0 }}>
                No active local feed items matching current filters.
              </div>
            ) : (
              feeds.map((item) => {
                const safeHref = safeHttpUrl(item.url);
                return (
                  <div key={item._id ?? item.externalId} className="adm-comm-row">
                    <div className="adm-comm-meta">
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                        <span className="adm-badge">{item.source}</span>
                        <span className={`adm-badge ${feedSeverityClass(item.severity)}`}>
                          {item.severity}
                        </span>
                        <span className="mono">{item.hubSlug}</span>
                      </div>
                      <span className="mono" style={{ color: 'var(--muted)', fontSize: 11 }}>
                        {shortTime(item.publishedAt)}
                      </span>
                    </div>
                    <div style={{ fontWeight: 600 }}>{item.title}</div>
                    {item.summary && item.summary !== item.title ? (
                      <div style={{ color: 'var(--muted)', whiteSpace: 'pre-wrap' }}>
                        {item.summary}
                      </div>
                    ) : null}
                    {safeHref ? (
                      <div>
                        <a
                          href={safeHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="mono"
                          style={{ fontSize: 11, color: 'var(--accent)' }}
                        >
                          Source link ↗
                        </a>
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* LLM Latency & Fallback Telemetry */}
        <div className="adm-card">
          <div className="adm-card-head">
            <div>
              <div className="adm-card-title">LLM Latency &amp; Fallback Telemetry</div>
              <div className="geo-hint" style={{ margin: 0 }}>
                Last 24h · {llm?.totalCalls ?? 0} call(s) across Convex &amp; computer workers
              </div>
            </div>
            <span className={`adm-badge ${llmBadge.cls}`}>{llmBadge.label}</span>
          </div>
          <div className="adm-summary-box">
            <div className="adm-kv">
              <span className="k">p50 / p95 / avg / max</span>
              <span className="mono">
                {formatLatencyMs(llm?.p50LatencyMs)} / {formatLatencyMs(llm?.p95LatencyMs)} /{' '}
                {formatLatencyMs(llm?.avgLatencyMs)} / {formatLatencyMs(llm?.maxLatencyMs)}
              </span>
            </div>
            <div className="adm-kv">
              <span className="k">Fallback rate</span>
              <span className="mono">
                {pct(llm?.fallbackRate)} ({llm?.fallbackCount ?? 0})
              </span>
            </div>
            <div className="adm-kv">
              <span className="k">Error rate</span>
              <span className="mono">
                {pct(llm?.errorRate)} ({llm?.errorCount ?? 0})
              </span>
            </div>
            <div className="adm-kv">
              <span className="k">By tier</span>
              <span className="mono">
                {llm && Object.keys(llm.byTier).length > 0
                  ? Object.entries(llm.byTier)
                      .map(([tier, s]) => `${tier}:${s.calls} (${formatLatencyMs(s.p50LatencyMs)})`)
                      .join(' · ')
                  : '—'}
              </span>
            </div>
            <div className="adm-kv">
              <span className="k">By source</span>
              <span className="mono">
                {llm && Object.keys(llm.bySource).length > 0
                  ? Object.entries(llm.bySource)
                      .map(([src, s]) => `${src}:${s.calls} (${pct(s.errorRate)} err)`)
                      .join(' · ')
                  : '—'}
              </span>
            </div>
            <div className="adm-kv">
              <span className="k">Errors</span>
              <span className="mono">
                {llm && Object.keys(llm.errorBreakdown).length > 0
                  ? Object.entries(llm.errorBreakdown)
                      .map(([kind, count]) => `${kind}:${count}`)
                      .join(' · ')
                  : 'none'}
              </span>
            </div>
          </div>
        </div>

        {/* Recent Inbound @aitown.tv Mail */}
        <div className="adm-card">
          <div className="adm-card-head">
            <div>
              <div className="adm-card-title">Recent Inbound @aitown.tv Mail</div>
              <div className="geo-hint" style={{ margin: 0 }}>
                Inbound mail auth, Stalwart IMAP mirror state, and 1-click @aitown.tv reply
              </div>
            </div>
            <span className="adm-badge">{inboundItems.length}</span>
          </div>
          {inboundError ? (
            <div className="adm-banner-msg err" style={{ margin: 0 }}>
              Inbound mail unavailable: {inboundError}
            </div>
          ) : null}
          <div className="adm-comms-log" style={{ maxHeight: 420, overflowY: 'auto' }}>
            {inboundItems.length === 0 ? (
              <div className="geo-hint" style={{ margin: 0 }}>
                No recent inbound @aitown.tv messages recorded.
              </div>
            ) : (
              inboundItems.map((item) => {
                const rowId = (item.commId ?? item._id ?? '').trim();
                const rowKey = rowId || `${item.channelNumber}-${item.createdAt}`;
                const mirrored = isMirroredComm(item);
                const isOpen = Boolean(replyOpen[rowId]);
                const draft = replyDrafts[rowId] ?? {
                  subject: formatReplySubject(item.subject),
                  body: '',
                };
                const feedback = replyFeedback[rowId];
                const fromDisplay =
                  item.fromAddress ??
                  item.maskedFromAddress ??
                  item.peerAddress ??
                  item.maskedPeerAddress ??
                  'unknown sender';
                const toDisplay = item.toAddress ?? item.mailbox ?? '@aitown.tv';
                return (
                  <div key={rowKey} className="adm-comm-row">
                    <div className="adm-comm-meta">
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                        <span
                          className={`adm-badge ${item.senderAuthenticated ? 'ok' : 'warn'}`}
                        >
                          {item.senderAuthenticated ? 'auth pass' : 'unauthenticated'}
                        </span>
                        <span
                          className={`adm-badge ${mirrored ? 'ok' : 'warn'}`}
                          title={
                            item.mirroredAt
                              ? `Mirrored at ${shortTime(item.mirroredAt)}`
                              : 'Awaiting Stalwart IMAP mirror'
                          }
                        >
                          {mirrored
                            ? `IMAP mirrored${
                                typeof item.imapUid === 'number' ? ` #${item.imapUid}` : ''
                              }`
                            : 'mirror pending'}
                        </span>
                        <span className="mono">
                          {formatCh(item.channelNumber)}
                          {item.characterName ? ` · ${item.characterName}` : ''}
                        </span>
                      </div>
                      <span className="mono" style={{ color: 'var(--muted)', fontSize: 11 }}>
                        {shortTime(item.createdAt)}
                      </span>
                    </div>
                    <div className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                      {fromDisplay} → {toDisplay}
                    </div>
                    {item.subject ? <div style={{ fontWeight: 600 }}>{item.subject}</div> : null}
                    {item.body || item.summary ? (
                      <div style={{ color: 'var(--muted)', whiteSpace: 'pre-wrap' }}>
                        {item.body ?? item.summary}
                      </div>
                    ) : null}
                    <div className="adm-btn-row" style={{ marginTop: 4 }}>
                      <button
                        type="button"
                        className="geo-btn"
                        disabled={busy !== null || !rowId}
                        onClick={() => {
                          setReplyDrafts((prev) =>
                            prev[rowId]
                              ? prev
                              : {
                                  ...prev,
                                  [rowId]: {
                                    subject: formatReplySubject(item.subject),
                                    body: '',
                                  },
                                },
                          );
                          setReplyOpen((prev) => ({ ...prev, [rowId]: !prev[rowId] }));
                        }}
                      >
                        {isOpen ? 'Close Reply' : 'Reply via @aitown.tv'}
                      </button>
                    </div>
                    {isOpen ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleReplyViaAitown(item);
                        }}
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 6,
                          marginTop: 6,
                          paddingTop: 6,
                          borderTop: '1px solid var(--line)',
                        }}
                      >
                        <input
                          className="adm-input"
                          aria-label={`Reply subject for ${rowKey}`}
                          value={draft.subject}
                          disabled={busy !== null}
                          onChange={(e) =>
                            setReplyDrafts((prev) => ({
                              ...prev,
                              [rowId]: { ...draft, subject: e.target.value },
                            }))
                          }
                          placeholder="Re: Subject"
                        />
                        <textarea
                          className="adm-textarea"
                          rows={2}
                          aria-label={`Reply body for ${rowKey}`}
                          value={draft.body}
                          disabled={busy !== null}
                          onChange={(e) =>
                            setReplyDrafts((prev) => ({
                              ...prev,
                              [rowId]: { ...draft, body: e.target.value },
                            }))
                          }
                          placeholder="Write reply to enqueue in Stalwart @aitown.tv outbox…"
                        />
                        <div className="adm-btn-row" style={{ marginTop: 0 }}>
                          <button
                            type="submit"
                            className="geo-btn active"
                            disabled={busy !== null || !draft.body.trim()}
                          >
                            {busy === `reply-${rowId}` ? 'Queueing…' : 'Send via @aitown.tv'}
                          </button>
                          <button
                            type="button"
                            className="geo-btn"
                            disabled={busy !== null}
                            onClick={() =>
                              setReplyOpen((prev) => ({ ...prev, [rowId]: false }))
                            }
                          >
                            Cancel
                          </button>
                        </div>
                      </form>
                    ) : null}
                    {feedback ? (
                      <div
                        className={`adm-banner-msg ${feedback.kind}`}
                        style={{ marginTop: 4 }}
                      >
                        {feedback.text}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Recent Stalwart Outbox */}
        <div className="adm-card">
          <div className="adm-card-head">
            <div>
              <div className="adm-card-title">Recent Stalwart Outbox</div>
              <div className="geo-hint" style={{ margin: 0 }}>
                Most recent 25 @aitown.tv outbound messages, threading, and SMTP status
              </div>
            </div>
            <span className="adm-badge">{outboxItems.length}</span>
          </div>
          {outboxError ? (
            <div className="adm-banner-msg err" style={{ margin: 0 }}>
              Stalwart outbox unavailable: {outboxError}
            </div>
          ) : null}
          <div className="adm-comms-log" style={{ maxHeight: 420, overflowY: 'auto' }}>
            {outboxItems.length === 0 ? (
              <div className="geo-hint" style={{ margin: 0 }}>
                No Stalwart outbox items queued or sent yet.
              </div>
            ) : (
              outboxItems.map((item) => (
                <div key={item.mailId} className="adm-comm-row">
                  <div className="adm-comm-meta">
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                      <span className={`adm-badge ${stalwartStatusClass(item.status)}`}>
                        {item.status}
                      </span>
                      <span className="mono">{item.mailId}</span>
                      <span className="mono">
                        {formatCh(item.channelNumber)}
                        {item.characterName ? ` · ${item.characterName}` : ''}
                      </span>
                    </div>
                    <span className="mono" style={{ color: 'var(--muted)', fontSize: 11 }}>
                      {shortTime(item.sentAt ?? item.createdAt)}
                    </span>
                  </div>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                    {item.fromAddress} → {item.toAddress}
                  </div>
                  <div style={{ fontWeight: 600 }}>{item.subject}</div>
                  {item.replyToCommId || item.inReplyTo ? (
                    <div className="mono" style={{ color: 'var(--muted)', fontSize: 11 }}>
                      {item.replyToCommId ? `replyTo: ${item.replyToCommId}` : ''}
                      {item.replyToCommId && item.inReplyTo ? ' · ' : ''}
                      {item.inReplyTo ? `inReplyTo: ${item.inReplyTo}` : ''}
                    </div>
                  ) : null}
                  {item.smtpCode !== undefined || item.bounceType || item.error ? (
                    <div
                      className="mono"
                      style={{
                        color:
                          item.status === 'bounced' ||
                          item.status === 'complained' ||
                          item.status === 'failed'
                            ? '#f08c7a'
                            : 'var(--muted)',
                        fontSize: 11,
                      }}
                    >
                      {item.smtpCode !== undefined ? `SMTP ${item.smtpCode}` : ''}
                      {item.bounceType ? ` (${item.bounceType})` : ''}
                      {item.smtpResponse ? ` · ${item.smtpResponse}` : ''}
                      {item.error ? ` · ${item.error}` : ''}
                    </div>
                  ) : null}
                  <div className="mono" style={{ color: 'var(--muted)', fontSize: 11 }}>
                    created: {shortTime(item.createdAt)}
                    {item.sentAt ? ` · sent: ${shortTime(item.sentAt)}` : ''}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Computer job queue */}
        <div className="adm-card" style={{ gridColumn: '1 / -1' }}>
          <div className="adm-card-head">
            <div>
              <div className="adm-card-title">Per-Character Computer Jobs</div>
              <div className="geo-hint" style={{ margin: 0 }}>
                Most recent 25 · claimed/running rows older than timeout + 60s are reclaimable
              </div>
            </div>
            <span className="adm-badge">{jobs.length}</span>
          </div>
          <div className="adm-comms-log" style={{ maxHeight: 360, overflowY: 'auto' }}>
            {jobs.length === 0 ? (
              <div className="geo-hint" style={{ margin: 0 }}>
                No computer jobs queued or run yet.
              </div>
            ) : (
              jobs.map((job) => (
                <div key={job._id ?? job.jobId} className="adm-comm-row">
                  <div className="adm-comm-meta">
                    <span className={`adm-badge ${jobStatusClass(job.status)}`}>
                      {job.status} · {job.mode}
                    </span>
                    <span className="mono">{formatCh(job.channelNumber)}</span>
                    <span className="mono" style={{ color: 'var(--muted)', fontSize: 11 }}>
                      {job.jobId} · attempt {job.attempts ?? 0}
                    </span>
                    <span className="mono" style={{ color: 'var(--muted)', fontSize: 11 }}>
                      {shortTime(job.createdAt)}
                    </span>
                  </div>
                  {job.prompt ? (
                    <div style={{ fontWeight: 600, whiteSpace: 'pre-wrap' }}>{job.prompt}</div>
                  ) : null}
                  {job.error ? (
                    <div className="mono" style={{ color: '#f08c7a', fontSize: 11 }}>
                      Error: {job.error}
                    </div>
                  ) : null}
                  {job.output ? (
                    <div
                      className="mono"
                      style={{ color: 'var(--muted)', fontSize: 11, whiteSpace: 'pre-wrap' }}
                    >
                      {job.output.slice(0, 400)}
                      {job.output.length > 400 ? '…' : ''}
                    </div>
                  ) : null}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function formatErr(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
