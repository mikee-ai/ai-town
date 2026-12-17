/** Pure formatting / gating helpers for the Community Desk admin panel. */

export function communityModeLabel(mode: string): string {
  if (mode === 'email') return 'Email letter';
  if (mode === 'forum') return 'Forum post';
  return 'Web form';
}

export function communityModeClass(mode: string): 'ok' | 'warn' | '' {
  if (mode === 'email') return 'ok';
  if (mode === 'forum') return 'warn';
  return '';
}

export function communityStatusClass(status: string): 'ok' | 'warn' | 'err' | '' {
  if (status === 'sent' || status === 'posted') return 'ok';
  if (status === 'approved' || status === 'pending') return 'warn';
  if (status === 'failed' || status === 'rejected') return 'err';
  return '';
}

export function communityStatusLabel(status: string): string {
  if (status === 'pending') return 'pending review';
  if (status === 'approved') return 'approved';
  if (status === 'posted') return 'posted';
  if (status === 'sent') return 'sent';
  if (status === 'failed') return 'failed';
  if (status === 'rejected') return 'rejected';
  return status || 'unknown';
}

export function communityAge(ms: number, nowMs = Date.now()): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const delta = Math.max(0, nowMs - ms);
  const min = Math.floor(delta / 60_000);
  if (min < 1) return 'now';
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  const day = Math.floor(hr / 24);
  return `${day}d`;
}

export function truncateText(text: string, max: number): string {
  const raw = (text ?? '').trim();
  if (raw.length <= max) return raw;
  return `${raw.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export function communityClipboardText(
  draft: {
    operatorStatus?: string;
    threadKind?: string;
    threadTitle?: string;
    copyText?: string;
  },
  liveText: string,
  signature = '',
): string {
  const live = (liveText ?? '').trim();
  const body = signature && !live.includes(signature) ? `${live}\n\n${signature}` : live;
  if ((draft.operatorStatus ?? 'pending') !== 'pending') return draft.copyText || body;
  return draft.threadKind === 'new_thread' && draft.threadTitle
    ? `Title: ${draft.threadTitle.trim()}\n\n${body}`
    : body;
}

export function canApproveDraft(draft: {
  operatorStatus?: string;
  mailId?: string | null;
}): boolean {
  // A policy-blocked draft is still approvable: the operator can fix the text and the
  // server re-runs the full check (including freshness, coverage, and caps) on approval.
  return (draft.operatorStatus ?? 'pending') === 'pending' && !draft.mailId;
}

export function canMarkPosted(draft: {
  operatorStatus?: string;
  participationMode?: string;
}): boolean {
  return (
    (draft.operatorStatus ?? '') === 'approved' &&
    (draft.participationMode ?? '') !== 'email'
  );
}

export function isEmailDraft(draft: { participationMode?: string }): boolean {
  return (draft.participationMode ?? '') === 'email';
}

export function summarizeSweep(result: any): string {
  if (!result || result.ok === false) {
    return result?.error ? `Sweep failed: ${result.error}` : 'Sweep failed.';
  }
  // Accept both the combined sweep shape and a direct sync/generate result.
  const sync = result.sync ?? (result.fetched !== undefined ? result : {});
  const gen = result.generate ?? (Array.isArray(result.created) ? result : {});
  const rec = result.reconcile ?? {};
  const errors = Array.isArray(sync.errors) && sync.errors.length > 0
    ? ` · ${sync.errors.length} feed error(s)`
    : '';
  const paused = gen.paused ? ` · drafting paused at ${gen.pending ?? 0} pending` : '';
  return `Synced ${sync.fetched ?? 0} thread(s), inserted ${sync.inserted ?? 0}; drafted ${
    Array.isArray(gen.created) ? gen.created.length : 0
  }; reconciled ${rec.sent ?? 0} sent / ${rec.failed ?? 0} failed${errors}${paused}.`;
}

export function threadHost(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return '';
  }
}
