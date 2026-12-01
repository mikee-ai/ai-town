import { useCallback, useEffect, useState } from 'react';
import { formatCh } from './types';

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
  channelNumber: number;
  characterName?: string;
  platform: string;
  placeName?: string;
  draftText: string;
  decision: string;
  passed: boolean;
  reasons?: string[];
  scheduledPostAt?: number;
  createdAt: number;
};

type StalwartHealth = {
  tripped: boolean;
  reason?: string | null;
  queue: { queued: number; claimed: number; failed: number; cancelled: number };
  deliverability: {
    sentCount: number;
    hardBounceCount: number;
    complaintCount: number;
    hardBounceRate: number;
    complaintRate: number;
    sampled: number;
    minSampleSize: number;
  };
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
  const [mail, setMail] = useState<StalwartHealth | null>(null);
  const [deliverability, setDeliverability] = useState<DeliverabilitySummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [flash, setFlash] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [chInput, setChInput] = useState<string>(String(initialChannel || 1));
  const [mode, setMode] = useState<'task' | 'shell' | 'browser'>('task');
  const [prompt, setPrompt] = useState<string>('');

  const refresh = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    const [jobsRes, draftsRes, mailRes, delivRes] = await Promise.allSettled([
      adminFetch<{ jobs: ComputerJob[] }>(token, '/admin-api/computer/jobs?limit=25'),
      adminFetch<GroundedDraft[]>(token, '/admin-api/presence/drafts?limit=20'),
      adminFetch<StalwartHealth>(token, '/admin-api/comms/stalwart/health'),
      adminFetch<DeliverabilitySummary>(
        token,
        '/admin-api/email/deliverability/summary?days=30',
      ),
    ]);

    const failures: string[] = [];
    if (jobsRes.status === 'fulfilled') setJobs(jobsRes.value?.jobs ?? []);
    else failures.push(`computer/jobs: ${formatErr(jobsRes.reason)}`);

    if (draftsRes.status === 'fulfilled') setDrafts(draftsRes.value ?? []);
    else failures.push(`presence/drafts: ${formatErr(draftsRes.reason)}`);

    if (mailRes.status === 'fulfilled') setMail(mailRes.value);
    else failures.push(`stalwart/health: ${formatErr(mailRes.reason)}`);

    if (delivRes.status === 'fulfilled') setDeliverability(delivRes.value);
    else failures.push(`deliverability/summary: ${formatErr(delivRes.reason)}`);

    if (failures.length > 0) {
      setFlash({ kind: 'err', text: failures.join(' · ') });
    }
    setLoading(false);
  }, [token]);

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

  const grade = deliverability?.healthGrade;

  return (
    <div className="adm-autonomy">
      <div className="adm-autonomy-head">
        <div>
          <div className="geo-kicker">Autonomy &amp; Mail</div>
          <div className="geo-sub">
            Per-character computers, Grounded Presence (# A) drafts, Stalwart outbox/bounce
            brake, and DMARC/TLS-RPT deliverability. Controls are fail-closed server-side.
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
                {mail?.deliverability.sampled ?? 0}
                {mail && !mail.deliverability.sampled ? ' (below min sample)' : ''}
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
                Pre-post self-check verdicts · approve_draft / delay / rewrite / skip
              </div>
            </div>
            <span className="adm-badge">{drafts.length}</span>
          </div>
          <div className="adm-comms-log" style={{ maxHeight: 320, overflowY: 'auto' }}>
            {drafts.length === 0 ? (
              <div className="geo-hint" style={{ margin: 0 }}>
                No grounded drafts evaluated yet.
              </div>
            ) : (
              drafts.map((draft) => (
                <div key={draft._id ?? `${draft.channelNumber}-${draft.createdAt}`} className="adm-comm-row">
                  <div className="adm-comm-meta">
                    <span
                      className={`adm-badge ${draftDecisionClass(draft.decision, draft.passed)}`}
                    >
                      {draft.decision} · {draft.passed ? 'passed' : 'blocked'}
                    </span>
                    <span className="mono">
                      {formatCh(draft.channelNumber)} · {draft.platform}
                      {draft.placeName ? ` · ${draft.placeName}` : ''}
                    </span>
                    <span className="mono" style={{ color: 'var(--muted)', fontSize: 11 }}>
                      {shortTime(draft.createdAt)}
                    </span>
                  </div>
                  <div style={{ color: 'var(--muted)', whiteSpace: 'pre-wrap' }}>
                    {draft.draftText}
                  </div>
                  {draft.reasons?.length ? (
                    <div className="mono" style={{ color: '#f08c7a', fontSize: 11 }}>
                      {draft.reasons.join(' · ')}
                    </div>
                  ) : null}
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
