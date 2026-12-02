export type LlmTelemetryOverview = {
  windowMs: number;
  totalCalls: number;
  okCount: number;
  errorCount: number;
  errorRate: number;
  fallbackCount: number;
  fallbackRate: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  avgLatencyMs: number;
  maxLatencyMs: number;
  byTier: Record<
    string,
    {
      calls: number;
      okCount: number;
      errorCount: number;
      fallbackCount: number;
      p50LatencyMs: number;
      p95LatencyMs: number;
    }
  >;
  bySource: Record<
    string,
    {
      calls: number;
      okCount: number;
      errorCount: number;
      fallbackCount: number;
      errorRate: number;
      fallbackRate: number;
      p50LatencyMs: number;
      p95LatencyMs: number;
    }
  >;
  errorBreakdown: Record<string, number>;
  lastCallAt: number | null;
};

export function formatLatencyMs(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${Math.round(ms)} ms`;
}

export function llmTelemetryBadge(summary?: Pick<
  LlmTelemetryOverview,
  'totalCalls' | 'errorRate' | 'fallbackRate'
> | null): { cls: 'ok' | 'warn' | 'err'; label: string } {
  if (!summary || summary.totalCalls === 0) {
    return { cls: 'warn', label: 'no calls' };
  }
  if (summary.errorRate >= 0.25) {
    return { cls: 'err', label: 'degraded' };
  }
  if (summary.errorRate > 0.05 || summary.fallbackRate > 0.2) {
    return { cls: 'warn', label: 'elevated fallback/err' };
  }
  return { cls: 'ok', label: 'healthy' };
}

export function formatReplySubject(subject?: string | null): string {
  const trimmed = (subject ?? '').trim();
  if (!trimmed) return 'Re: AI Town resident message';
  if (/^re:\s*/i.test(trimmed)) {
    const rest = trimmed.replace(/^re:\s*/i, '').trim();
    return rest ? `Re: ${rest}` : 'Re: AI Town resident message';
  }
  return `Re: ${trimmed}`;
}

export function isInboundEmailComm(item: {
  direction?: string;
  channel?: string;
}): boolean {
  if (item.direction !== 'inbound') return false;
  const ch = (item.channel ?? '').toLowerCase();
  return ch === 'gmail' || ch === 'email' || ch === 'stalwart';
}

export function isMirroredComm(item: {
  mirroredAt?: number;
  imapUid?: number;
}): boolean {
  return Boolean(item.mirroredAt) || typeof item.imapUid === 'number';
}

export function isAitownInboundCandidate(item: {
  direction?: string;
  channel?: string;
  toAddress?: string;
  mirroredAt?: number;
  imapUid?: number;
  mailbox?: string;
}): boolean {
  if (!isInboundEmailComm(item)) return false;
  if (isMirroredComm(item) || Boolean(item.mailbox)) return true;
  if (item.toAddress && item.toAddress.trim()) {
    return item.toAddress.toLowerCase().includes('@aitown.tv');
  }
  // When PII is masked (toAddress omitted), keep inbound email candidates visible.
  return true;
}

export function stalwartStatusClass(status: string): string {
  if (status === 'sent') return 'ok';
  if (
    status === 'bounced' ||
    status === 'complained' ||
    status === 'failed' ||
    status === 'cancelled'
  ) {
    return 'err';
  }
  if (status === 'claimed' || status === 'queued') return 'warn';
  return '';
}

export function buildStalwartReplyPayload(opts: {
  item: {
    _id?: string;
    commId?: string;
    channelNumber?: number;
    externalId?: string;
    subject?: string;
    fromAddress?: string;
    peerAddress?: string;
  };
  fallbackChannelNumber?: number;
  subject?: string;
  body: string;
  allowUnmaskedToAddress?: boolean;
}): {
  channelNumber: number;
  replyToCommId?: string;
  inReplyTo?: string;
  references?: string;
  subject: string;
  body: string;
  toAddress?: string;
} {
  const { item, fallbackChannelNumber, subject, body, allowUnmaskedToAddress = true } = opts;
  const channelNumber = item.channelNumber ?? fallbackChannelNumber ?? 0;
  const replyToCommId = (item.commId ?? item._id ?? '').trim() || undefined;
  const externalId = (item.externalId ?? '').trim() || undefined;
  const unmaskedTo = allowUnmaskedToAddress
    ? (item.fromAddress ?? item.peerAddress ?? '').trim() || undefined
    : undefined;

  return {
    channelNumber,
    ...(replyToCommId ? { replyToCommId } : {}),
    ...(externalId ? { inReplyTo: externalId, references: externalId } : {}),
    subject:
      subject && subject.trim()
        ? subject.trim()
        : formatReplySubject(item.subject),
    body: body.trim(),
    ...(unmaskedTo ? { toAddress: unmaskedTo } : {}),
  };
}
