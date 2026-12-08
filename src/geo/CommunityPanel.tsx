import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  canApproveDraft,
  canMarkPosted,
  communityAge,
  communityModeClass,
  communityModeLabel,
  communityStatusClass,
  communityStatusLabel,
  isEmailDraft,
  summarizeSweep,
  threadHost,
  truncateText,
} from './communityHelpers';

/**
 * Community Desk — real-world participation for AI Town residents.
 *
 * Shows the verified Carolinas outlet registry, the real local threads pulled from their
 * feeds, and the per-character draft queue. Email drafts enqueue through the resident's
 * real `@aitown.tv` Stalwart mailbox; web/forum drafts expose copy-ready text and must be
 * marked posted by the operator. Approve is a POST the server re-validates from scratch.
 */

const API_BASE = ((import.meta.env.VITE_CONVEX_SITE_URL as string | undefined) ?? '').replace(
  /\/$/,
  '',
);

type CommunityOutlet = {
  _id?: string;
  slug: string;
  name: string;
  hubSlug: string;
  coverageHubs?: string[];
  state: string;
  kind: string;
  homepageUrl: string;
  feedUrl?: string;
  feedQuery?: string;
  forumDiscoveryUrl?: string;
  forumQuery?: string;
  watchlistUrl?: string;
  watchlistQuery?: string;
  accessStatus?: string;
  blockedReason?: string;
  participationMode: string;
  contactEmail?: string;
  submissionUrl?: string;
  guidelinesUrl?: string;
  guidelinesSummary?: string;
  maxWords: number;
  cooldownDays: number;
  acceptsComments: boolean;
  enabled: boolean;
  notes?: string;
  verifiedAt?: number;
};

type CommunityThread = {
  _id?: string;
  externalId: string;
  outletSlug: string;
  outletName: string;
  sourceName?: string;
  hubSlug: string;
  title: string;
  summary?: string;
  url: string;
  publishedAt: number;
  topics?: string[];
};

type CommunityDraft = {
  _id?: string;
  threadTitle: string;
  threadUrl: string;
  outletSlug: string;
  outletName: string;
  sourceName?: string;
  participationMode: string;
  threadKind?: 'reply' | 'new_thread';
  sourceUrl?: string;
  venueName?: string;
  venueUrl?: string;
  watchlistUrl?: string;
  watchlistQuery?: string;
  venueNote?: string;
  hubSlug: string;
  channelNumber: number;
  characterName: string;
  draftText: string;
  editedText?: string;
  disclosureText?: string;
  emailSubject?: string;
  copyText?: string;
  wordCount?: number;
  decision?: string;
  passed?: boolean;
  reasons?: string[];
  operatorStatus: string;
  reviewNote?: string;
  mailId?: string;
  error?: string;
  createdAt: number;
  approvedAt?: number;
  sentAt?: number;
  postedAt?: number;
};

type CommunityStats = {
  outlets: number;
  enabledOutlets: number;
  commentableOutlets: number;
  threads7d: number;
  pending: number;
  approved: number;
  sent7d: number;
  posted7d: number;
  rejected: number;
  failed: number;
};

type CommunityOverview = {
  ok: boolean;
  stats: CommunityStats;
  outlets: CommunityOutlet[];
  threads: CommunityThread[];
  drafts: CommunityDraft[];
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

function formatErr(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export default function CommunityPanel({ token }: { token: string }) {
  const [overview, setOverview] = useState<CommunityOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [flash, setFlash] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [hubFilter, setHubFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('pending');
  const [draftEdits, setDraftEdits] = useState<Record<string, string>>({});
  const [rejectNotes, setRejectNotes] = useState<Record<string, string>>({});
  const [openReject, setOpenReject] = useState<Record<string, boolean>>({});
  const [copied, setCopied] = useState<string | null>(null);
  const [showThreadForm, setShowThreadForm] = useState(false);
  const [threadForm, setThreadForm] = useState({
    outletSlug: 'city-data-charlotte',
    title: '',
    url: '',
    summary: '',
  });

  const refresh = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    try {
      const params = new URLSearchParams({ limit: '60' });
      if (hubFilter.trim()) params.set('hub', hubFilter.trim());
      const data = await adminFetch<CommunityOverview>(
        token,
        `/admin-api/community/overview?${params.toString()}`,
      );
      setOverview(data);
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setLoading(false);
    }
  }, [token, hubFilter]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const drafts = useMemo(() => {
    const all = overview?.drafts ?? [];
    if (!statusFilter) return all;
    if (statusFilter === 'reviewable') {
      return all.filter((d) => d.operatorStatus === 'pending' && d.passed === false);
    }
    return all.filter((d) => d.operatorStatus === statusFilter);
  }, [overview, statusFilter]);

  const outlets = overview?.outlets ?? [];
  const threads = overview?.threads ?? [];
  const stats = overview?.stats;

  async function runAction(key: string, fn: () => Promise<unknown>, successText: string) {
    setBusy(key);
    setFlash(null);
    try {
      const result = await fn();
      setFlash({ kind: 'ok', text: `${successText} ${summarizeSweep(result)}`.trim() });
      await refresh();
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusy(null);
    }
  }

  async function handleSync() {
    await runAction(
      'sync',
      () => adminFetch(token, '/admin-api/community/sync', {}).then((sync) => ({ sync })),
      'Sync complete.',
    );
  }

  async function handleGenerate() {
    await runAction(
      'generate',
      () =>
        adminFetch(token, '/admin-api/community/generate', { limit: 3 }).then((generate) => ({
          generate,
        })),
      'Draft pass complete.',
    );
  }

  async function handleSweep() {
    await runAction(
      'sweep',
      () => adminFetch(token, '/admin-api/community/sweep', {}),
      'Community sweep complete.',
    );
  }

  async function handleApprove(draft: CommunityDraft) {
    const id = String(draft._id ?? '');
    if (!id) return;
    const edited = draftEdits[id];
    setBusy(`approve:${id}`);
    setFlash(null);
    try {
      const result: any = await adminFetch(token, '/admin-api/community/approve', {
        draftId: id,
        editedText: edited !== undefined ? edited : undefined,
        reviewedBy: 'operator',
      });
      const mode = isEmailDraft(draft) ? 'Queued to the resident’s @aitown.tv mailbox.' : 'Approved. Copy is ready to post.';
      const mail = result?.send?.mailId ? ` mailId ${result.send.mailId}` : '';
      setFlash({ kind: 'ok', text: `${mode}${mail}` });
      await refresh();
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusy(null);
    }
  }

  async function handleReject(draft: CommunityDraft) {
    const id = String(draft._id ?? '');
    if (!id) return;
    setBusy(`reject:${id}`);
    setFlash(null);
    try {
      await adminFetch(token, '/admin-api/community/reject', {
        draftId: id,
        reviewNote: rejectNotes[id] ?? '',
        reviewedBy: 'operator',
      });
      setFlash({ kind: 'ok', text: 'Draft rejected.' });
      await refresh();
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusy(null);
    }
  }

  async function handleMarkPosted(draft: CommunityDraft) {
    const id = String(draft._id ?? '');
    if (!id) return;
    setBusy(`posted:${id}`);
    setFlash(null);
    try {
      await adminFetch(token, '/admin-api/community/mark-posted', {
        draftId: id,
        postedBy: 'operator',
      });
      setFlash({ kind: 'ok', text: 'Marked posted.' });
      await refresh();
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusy(null);
    }
  }

  async function handleCopy(draft: CommunityDraft) {
    const id = String(draft._id ?? '');
    const live = draftEdits[id] ?? draft.editedText ?? draft.draftText;
    const signature = draft.disclosureText ?? '';
    const text =
      draft.operatorStatus === 'pending'
        ? signature && !live.includes(signature)
          ? `${live}\n\n${signature}`
          : live
        : draft.copyText || live;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(String(draft._id ?? ''));
      setTimeout(() => setCopied(null), 1500);
    } catch {
      setFlash({ kind: 'err', text: 'Clipboard unavailable. Select the text and copy manually.' });
    }
  }

  async function handleToggleOutlet(outlet: CommunityOutlet) {
    setBusy(`outlet:${outlet.slug}`);
    setFlash(null);
    try {
      await adminFetch(token, '/admin-api/community/outlet', {
        slug: outlet.slug,
        enabled: !outlet.enabled,
      });
      await refresh();
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusy(null);
    }
  }

  async function handleAddThread(e: React.FormEvent) {
    e.preventDefault();
    if (!threadForm.outletSlug || !threadForm.title.trim() || !threadForm.url.trim()) {
      setFlash({ kind: 'err', text: 'Outlet, title, and URL are required.' });
      return;
    }
    setBusy('thread');
    setFlash(null);
    try {
      await adminFetch(token, '/admin-api/community/threads', {
        outletSlug: threadForm.outletSlug,
        title: threadForm.title.trim(),
        url: threadForm.url.trim(),
        summary: threadForm.summary.trim(),
      });
      setFlash({ kind: 'ok', text: 'Thread added to the Community Desk queue.' });
      setThreadForm({ outletSlug: 'city-data-charlotte', title: '', url: '', summary: '' });
      setShowThreadForm(false);
      await refresh();
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="adm-autonomy">
      <div className="adm-autonomy-head">
        <div>
          <div className="geo-kicker">Community Desk</div>
          <div className="geo-sub">
            Every resident can comment on real Carolinas stories from their own @aitown.tv
            mailbox. Threads are real; drafts are in-voice and grounded; nothing sends until you
            approve it here.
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
          <button
            type="button"
            className="geo-btn"
            disabled={busy !== null}
            onClick={() => void handleSync()}
            title="Fetch the latest real threads from every enabled outlet feed"
          >
            {busy === 'sync' ? 'Syncing…' : 'Sync Threads'}
          </button>
          <button
            type="button"
            className="geo-btn"
            disabled={busy !== null}
            onClick={() => void handleGenerate()}
            title="Draft up to 3 in-voice comments from the live queue"
          >
            {busy === 'generate' ? 'Drafting…' : 'Draft 3 Comments'}
          </button>
          <button
            type="button"
            className="geo-btn active"
            disabled={busy !== null}
            onClick={() => void handleSweep()}
            title="Seed outlets, sync feeds, reconcile sends, and draft in one pass"
          >
            {busy === 'sweep' ? 'Sweeping…' : 'Full Sweep'}
          </button>
          <button
            type="button"
            className="geo-btn"
            onClick={() => setShowThreadForm((v) => !v)}
            title="Paste a real Reddit / City-Data / town-group thread"
          >
            + Add Thread
          </button>
        </div>
      </div>

      {flash ? <div className={`adm-banner-msg ${flash.kind}`}>{flash.text}</div> : null}

      <div className="adm-kpis" style={{ marginBottom: 14 }}>
        <div className="adm-kpi accent">
          <span className="lbl">Commentable Outlets</span>
          <span className="val mono">
            {stats?.commentableOutlets ?? 0}
            <span className="sub">
              / {stats?.enabledOutlets ?? 0} enabled · {stats?.outlets ?? 0} total
            </span>
          </span>
        </div>
        <div className="adm-kpi">
          <span className="lbl">Live Threads (7d)</span>
          <span className="val mono">
            {stats?.threads7d ?? 0}
            <span className="sub">real stories &amp; forum threads</span>
          </span>
        </div>
        <div className={`adm-kpi${(stats?.pending ?? 0) > 0 ? ' warn' : ''}`}>
          <span className="lbl">Awaiting You</span>
          <span className="val mono">
            {stats?.pending ?? 0}
            <span className="sub">{stats?.approved ?? 0} approved · {stats?.failed ?? 0} failed</span>
          </span>
        </div>
        <div className="adm-kpi accent">
          <span className="lbl">Real Comments</span>
          <span className="val mono">
            {(stats?.sent7d ?? 0) + (stats?.posted7d ?? 0)}
            <span className="sub">
              {stats?.sent7d ?? 0} emailed · {stats?.posted7d ?? 0} posted (7d)
            </span>
          </span>
        </div>
        <div className="adm-kpi">
          <span className="lbl">Rejected</span>
          <span className="val mono">
            {stats?.rejected ?? 0}
            <span className="sub">operator-filtered</span>
          </span>
        </div>
      </div>

      <div className="adm-cards-grid">
        <div className="adm-card" style={{ gridColumn: '1 / -1' }}>
          <div className="adm-card-head">
            <div>
              <div className="adm-card-title">Draft Queue</div>
              <div className="geo-hint" style={{ margin: 0 }}>
                Email outlets queue through Stalwart; web and forum outlets give you copy-ready
                text. Server re-validates every approval.
              </div>
            </div>
            <div className="adm-btn-row" style={{ gap: 6 }}>
              <input
                className="adm-input"
                style={{ maxWidth: 130 }}
                value={hubFilter}
                onChange={(e) => setHubFilter(e.target.value)}
                placeholder="hub (optional)"
              />
              <select
                className="adm-select"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
              >
                <option value="pending">Pending</option>
                <option value="reviewable">Pending · policy blocked</option>
                <option value="approved">Approved</option>
                <option value="sent">Sent</option>
                <option value="posted">Posted</option>
                <option value="rejected">Rejected</option>
                <option value="failed">Failed</option>
                <option value="">All</option>
              </select>
            </div>
          </div>

          {drafts.length === 0 ? (
            <div className="geo-hint" style={{ margin: 0 }}>
              No drafts in this view. Run a Full Sweep to pull real threads and draft the first
              comments.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              {drafts.map((draft) => {
                const id = String(draft._id ?? '');
                const value =
                  draftEdits[id] ?? draft.editedText ?? draft.draftText ?? '';
                const email = isEmailDraft(draft);
                const outlet = outlets.find((o) => o.slug === draft.outletSlug);
                return (
                  <div
                    key={id}
                    className="adm-summary-box"
                    style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
                      <div>
                        <div style={{ fontWeight: 700 }}>
                          {draft.characterName}{' '}
                          <span className="mono" style={{ opacity: 0.7 }}>
                            CH {String(draft.channelNumber).padStart(4, '0')}
                          </span>{' '}
                          <span className={`adm-badge ${communityModeClass(draft.participationMode)}`}>
                            {communityModeLabel(draft.participationMode)}
                          </span>{' '}
                          {draft.threadKind === 'new_thread' ? (
                            <span className="adm-badge">new thread</span>
                          ) : null}{' '}
                          <span className={`adm-badge ${communityStatusClass(draft.operatorStatus)}`}>
                            {communityStatusLabel(draft.operatorStatus)}
                          </span>
                          {draft.passed === false && !draftEdits[id] ? (
                            <span className="adm-badge err" style={{ marginLeft: 6 }}>
                              policy block
                            </span>
                          ) : null}
                        </div>
                        <div className="geo-hint" style={{ margin: '4px 0 0' }}>
                          {draft.outletName}
                          {draft.sourceName ? ` (story via ${draft.sourceName})` : ''} ·{' '}
                          {draft.hubSlug} ·{' '}
                          <a href={draft.threadUrl} target="_blank" rel="noreferrer">
                            {draft.threadKind === 'new_thread' ? 'Open new-thread form: ' : ''}
                            {truncateText(draft.threadTitle, 110)}
                          </a>{' '}
                          {draft.threadKind === 'new_thread' && draft.sourceUrl ? (
                            <a
                              href={draft.sourceUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="adm-link"
                            >
                              source story
                            </a>
                          ) : null}{' '}
                          · {communityAge(draft.createdAt)}
                        </div>
                      </div>
                      <div className="mono" style={{ fontSize: 11, opacity: 0.75 }}>
                        {draft.wordCount ?? 0} words
                        {draft.mailId ? ` · ${draft.mailId}` : ''}
                      </div>
                    </div>

                    <textarea
                      className="adm-textarea"
                      style={{ minHeight: 96 }}
                      value={value}
                      onChange={(e) =>
                        setDraftEdits((prev) => ({ ...prev, [id]: e.target.value }))
                      }
                      disabled={draft.operatorStatus !== 'pending'}
                    />
                    {draft.disclosureText ? (
                      <div className="geo-hint" style={{ margin: 0 }}>
                        Signature: {draft.disclosureText}
                      </div>
                    ) : null}
                    {email && outlet?.contactEmail ? (
                      <div className="geo-hint" style={{ margin: 0 }}>
                        To: <span className="mono">{outlet.contactEmail}</span>
                        {draft.emailSubject ? ` · Subject: ${draft.emailSubject}` : ''}
                      </div>
                    ) : null}
                    {!email && draft.participationMode === 'forum' ? (
                      <div className="geo-hint" style={{ margin: 0 }}>
                        Venue:{' '}
                        <strong>{draft.venueName ?? draft.outletName}</strong> ·{' '}
                        <a
                          href={draft.venueUrl ?? outlet?.submissionUrl ?? draft.threadUrl}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {draft.threadKind === 'new_thread' ? 'Open forum' : 'Open venue'}
                        </a>
                        {draft.watchlistUrl ? (
                          <>
                            {' '}
                            · Watchlist:{' '}
                            <a href={draft.watchlistUrl} target="_blank" rel="noreferrer">
                              {draft.watchlistQuery || 'search'}
                            </a>
                          </>
                        ) : null}
                        {draft.venueNote ? ` · ${draft.venueNote}` : ''}
                      </div>
                    ) : !email && outlet?.submissionUrl ? (
                      <div className="geo-hint" style={{ margin: 0 }}>
                        Submit at{' '}
                        <a href={outlet.submissionUrl} target="_blank" rel="noreferrer">
                          {threadHost(outlet.submissionUrl)}
                        </a>
                      </div>
                    ) : null}
                    {Array.isArray(draft.reasons) && draft.reasons.length > 0 ? (
                      <div className="geo-hint" style={{ margin: 0, color: 'var(--warm)' }}>
                        {draft.reasons.join(' · ')}
                      </div>
                    ) : null}
                    {draft.error ? (
                      <div className="geo-hint" style={{ margin: 0, color: 'var(--warm)' }}>
                        Send error: {draft.error}
                      </div>
                    ) : null}

                    <div className="adm-btn-row">
                      {draft.operatorStatus === 'pending' ? (
                        <button
                          type="button"
                          className="geo-btn active"
                          disabled={busy !== null || !canApproveDraft(draft) || !value.trim()}
                          onClick={() => void handleApprove(draft)}
                          title={
                            draft.passed === false
                              ? 'Approve your edited text; the server re-runs the full policy check'
                              : email
                                ? 'Queue a real email from the resident’s @aitown.tv mailbox'
                                : 'Approve and unlock the copy-ready text'
                          }
                        >
                          {busy === `approve:${id}`
                            ? 'Approving…'
                            : email
                              ? 'Approve & Queue Email'
                              : 'Approve (Copy Ready)'}
                        </button>
                      ) : null}
                      {canMarkPosted(draft) ? (
                        <button
                          type="button"
                          className="geo-btn"
                          disabled={busy !== null}
                          onClick={() => void handleMarkPosted(draft)}
                        >
                          {busy === `posted:${id}` ? 'Marking…' : 'Mark Posted'}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="geo-btn"
                        onClick={() => void handleCopy(draft)}
                      >
                        {copied === id ? 'Copied' : 'Copy Text'}
                      </button>
                      {draft.operatorStatus !== 'rejected' &&
                      draft.operatorStatus !== 'sent' &&
                      draft.operatorStatus !== 'posted' ? (
                        <>
                          <button
                            type="button"
                            className="geo-btn"
                            onClick={() =>
                              setOpenReject((prev) => ({ ...prev, [id]: !prev[id] }))
                            }
                          >
                            Reject
                          </button>
                          {openReject[id] ? (
                            <>
                              <input
                                className="adm-input"
                                style={{ minWidth: 220 }}
                                value={rejectNotes[id] ?? ''}
                                onChange={(e) =>
                                  setRejectNotes((prev) => ({ ...prev, [id]: e.target.value }))
                                }
                                placeholder="rejection note (optional)"
                              />
                              <button
                                type="button"
                                className="adm-btn-danger"
                                disabled={busy !== null}
                                onClick={() => void handleReject(draft)}
                              >
                                {busy === `reject:${id}`
                                  ? 'Rejecting…'
                                  : email && draft.operatorStatus === 'approved'
                                    ? 'Cancel Queued Email & Reject'
                                    : 'Confirm Reject'}
                              </button>
                            </>
                          ) : null}
                        </>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {showThreadForm ? (
          <div className="adm-card">
            <div className="adm-card-head">
              <div>
                <div className="adm-card-title">Add a Real Thread</div>
                <div className="geo-hint" style={{ margin: 0 }}>
                  Reddit, City-Data, Urban Planet, a town group — any public thread URL.
                </div>
              </div>
            </div>
            <form onSubmit={handleAddThread} className="adm-field-grid">
              <div className="adm-field">
                <label className="geo-hint" htmlFor="community-outlet">
                  Outlet
                </label>
                <select
                  id="community-outlet"
                  className="adm-select"
                  value={threadForm.outletSlug}
                  onChange={(e) =>
                    setThreadForm((prev) => ({ ...prev, outletSlug: e.target.value }))
                  }
                >
                  {outlets
                    .filter((o) => o.acceptsComments && o.enabled)
                    .map((o) => (
                      <option key={o.slug} value={o.slug}>
                        {o.name}
                      </option>
                    ))}
                </select>
              </div>
              <div className="adm-field">
                <label className="geo-hint" htmlFor="community-title">
                  Thread title
                </label>
                <input
                  id="community-title"
                  className="adm-input"
                  value={threadForm.title}
                  onChange={(e) => setThreadForm((prev) => ({ ...prev, title: e.target.value }))}
                  placeholder="What is the thread actually about?"
                />
              </div>
              <div className="adm-field full">
                <label className="geo-hint" htmlFor="community-url">
                  Thread URL
                </label>
                <input
                  id="community-url"
                  className="adm-input mono"
                  value={threadForm.url}
                  onChange={(e) => setThreadForm((prev) => ({ ...prev, url: e.target.value }))}
                  placeholder="https://www.reddit.com/r/Charlotte/comments/..."
                />
              </div>
              <div className="adm-field full">
                <label className="geo-hint" htmlFor="community-summary">
                  Summary (optional)
                </label>
                <textarea
                  id="community-summary"
                  className="adm-textarea"
                  style={{ minHeight: 70 }}
                  value={threadForm.summary}
                  onChange={(e) =>
                    setThreadForm((prev) => ({ ...prev, summary: e.target.value }))
                  }
                  placeholder="The part the resident should react to."
                />
              </div>
              <div className="adm-field full">
                <div className="adm-btn-row">
                  <button type="submit" className="geo-btn active" disabled={busy !== null}>
                    {busy === 'thread' ? 'Adding…' : 'Add Thread'}
                  </button>
                  <button
                    type="button"
                    className="geo-btn"
                    onClick={() => setShowThreadForm(false)}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            </form>
          </div>
        ) : null}

        <div className="adm-card">
          <div className="adm-card-head">
            <div>
              <div className="adm-card-title">Live Local Threads</div>
              <div className="geo-hint" style={{ margin: 0 }}>
                Real stories from the outlet feeds, last 14 days.
              </div>
            </div>
            <span className="adm-badge ok">{threads.length} shown</span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 420, overflow: 'auto' }}>
            {threads.length === 0 ? (
              <div className="geo-hint" style={{ margin: 0 }}>
                No live threads yet. Run Sync Threads.
              </div>
            ) : (
              threads.map((thread) => (
                <div key={thread._id ?? thread.externalId} className="adm-kv">
                  <span className="k" style={{ maxWidth: '72%' }}>
                    <a href={thread.url} target="_blank" rel="noreferrer">
                      {truncateText(thread.title, 90)}
                    </a>
                    <span className="geo-hint" style={{ display: 'block', margin: 0 }}>
                      {thread.outletName}
                      {thread.sourceName ? ` (via ${thread.sourceName})` : ''} ·{' '}
                      {threadHost(thread.url)} · {communityAge(thread.publishedAt)}
                    </span>
                  </span>
                  <span className="mono">{thread.hubSlug}</span>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="adm-card">
          <div className="adm-card-head">
            <div>
              <div className="adm-card-title">Outlet Registry</div>
              <div className="geo-hint" style={{ margin: 0 }}>
                Verified participation channels only. Discovery feeds route stories into the
                outlet that can publish a reply.
              </div>
            </div>
            <span className="adm-badge">{outlets.length}</span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 420, overflow: 'auto' }}>
            {outlets.map((outlet) => (
              <div key={outlet.slug} className="adm-kv">
                <span className="k" style={{ maxWidth: '68%' }}>
                  <a href={outlet.homepageUrl} target="_blank" rel="noreferrer">
                    {outlet.name}
                  </a>
                  <span className="geo-hint" style={{ display: 'block', margin: 0 }}>
                    {outlet.hubSlug} · {communityModeLabel(outlet.participationMode)} ·{' '}
                    {outlet.maxWords} words · {outlet.cooldownDays}d cooldown
                    {outlet.feedUrl
                      ? ' · live feed'
                      : outlet.forumDiscoveryUrl
                        ? ' · live forum index'
                        : ' · manual intake'}
                    {outlet.accessStatus === 'blocked' ? ' · blocked' : ''}
                    {outlet.watchlistUrl ? (
                      <>
                        {' · '}
                        <a href={outlet.watchlistUrl} target="_blank" rel="noreferrer">
                          watchlist{outlet.watchlistQuery ? `: ${outlet.watchlistQuery}` : ''}
                        </a>
                      </>
                    ) : null}
                    {outlet.blockedReason ? ` · ${outlet.blockedReason}` : ''}
                  </span>
                </span>
                <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <span className={`adm-badge ${outlet.acceptsComments ? 'ok' : ''}`}>
                    {outlet.acceptsComments ? 'comments' : 'discovery'}
                  </span>
                  <button
                    type="button"
                    className="geo-btn"
                    disabled={busy !== null}
                    onClick={() => void handleToggleOutlet(outlet)}
                  >
                    {outlet.enabled ? 'Disable' : 'Enable'}
                  </button>
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
