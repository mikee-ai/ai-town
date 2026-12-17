import {
  buildStalwartReplyPayload,
  formatLatencyMs,
  formatReplySubject,
  isAitownInboundCandidate,
  isInboundEmailComm,
  isMirroredComm,
  llmTelemetryBadge,
  stalwartStatusClass,
} from './autonomyOverviewHelpers';

describe('autonomyOverviewHelpers', () => {
  test('formats latencies cleanly across ms, s, and missing values', () => {
    expect(formatLatencyMs(undefined)).toBe('—');
    expect(formatLatencyMs(null)).toBe('—');
    expect(formatLatencyMs(-1)).toBe('—');
    expect(formatLatencyMs(142.4)).toBe('142 ms');
    expect(formatLatencyMs(1820)).toBe('1.82 s');
  });

  test('derives badge status from error and fallback rates', () => {
    expect(llmTelemetryBadge(null)).toEqual({ cls: 'warn', label: 'no calls' });
    expect(
      llmTelemetryBadge({ totalCalls: 0, errorRate: 0, fallbackRate: 0 }),
    ).toEqual({ cls: 'warn', label: 'no calls' });
    expect(
      llmTelemetryBadge({ totalCalls: 100, errorRate: 0.01, fallbackRate: 0.05 }),
    ).toEqual({ cls: 'ok', label: 'healthy' });
    expect(
      llmTelemetryBadge({ totalCalls: 20, errorRate: 0.1, fallbackRate: 0.05 }),
    ).toEqual({ cls: 'warn', label: 'elevated fallback/err' });
    expect(
      llmTelemetryBadge({ totalCalls: 20, errorRate: 0.3, fallbackRate: 0.05 }),
    ).toEqual({ cls: 'err', label: 'degraded' });
  });

  test('formats reply subjects without duplicating Re: prefix', () => {
    expect(formatReplySubject(undefined)).toBe('Re: AI Town resident message');
    expect(formatReplySubject('   ')).toBe('Re: AI Town resident message');
    expect(formatReplySubject('Coffee at Rhino Market')).toBe('Re: Coffee at Rhino Market');
    expect(formatReplySubject('Re: Coffee at Rhino Market')).toBe('Re: Coffee at Rhino Market');
    expect(formatReplySubject('RE:   Neighborhood update')).toBe('Re: Neighborhood update');
  });

  test('identifies inbound email, mirror status, and @aitown.tv candidates', () => {
    expect(isInboundEmailComm({ direction: 'inbound', channel: 'gmail' })).toBe(true);
    expect(isInboundEmailComm({ direction: 'outbound', channel: 'gmail' })).toBe(false);
    expect(isInboundEmailComm({ direction: 'inbound', channel: 'sms' })).toBe(false);

    expect(isMirroredComm({ mirroredAt: 1764262800000 })).toBe(true);
    expect(isMirroredComm({ imapUid: 42 })).toBe(true);
    expect(isMirroredComm({})).toBe(false);

    expect(
      isAitownInboundCandidate({
        direction: 'inbound',
        channel: 'gmail',
        toAddress: 'ch0110@aitown.tv',
      }),
    ).toBe(true);
    expect(
      isAitownInboundCandidate({
        direction: 'inbound',
        channel: 'gmail',
        toAddress: 'resident@gmail.com',
      }),
    ).toBe(false);
    expect(
      isAitownInboundCandidate({
        direction: 'inbound',
        channel: 'gmail',
      }),
    ).toBe(true);
  });

  test('maps stalwart outbox statuses to badge classes', () => {
    expect(stalwartStatusClass('sent')).toBe('ok');
    expect(stalwartStatusClass('queued')).toBe('warn');
    expect(stalwartStatusClass('claimed')).toBe('warn');
    expect(stalwartStatusClass('bounced')).toBe('err');
    expect(stalwartStatusClass('complained')).toBe('err');
    expect(stalwartStatusClass('failed')).toBe('err');
    expect(stalwartStatusClass('cancelled')).toBe('err');
  });

  test('builds stalwart reply payload and omits toAddress when masked', () => {
    const maskedPayload = buildStalwartReplyPayload({
      item: {
        _id: 'comm-row-1',
        commId: 'comm-ext-1',
        channelNumber: 110,
        externalId: '<msg1@aitown.tv>',
        subject: 'Hello neighbor',
        fromAddress: 'ch0442@aitown.tv',
      },
      body: 'See you at 5pm!',
      allowUnmaskedToAddress: false,
    });
    expect(maskedPayload).toEqual({
      channelNumber: 110,
      replyToCommId: 'comm-ext-1',
      inReplyTo: '<msg1@aitown.tv>',
      references: '<msg1@aitown.tv>',
      subject: 'Re: Hello neighbor',
      body: 'See you at 5pm!',
    });
    expect(maskedPayload.toAddress).toBeUndefined();

    const revealedPayload = buildStalwartReplyPayload({
      item: {
        _id: 'comm-row-2',
        externalId: '<msg2@aitown.tv>',
        subject: 'Re: Check-in',
        peerAddress: 'ch0442@aitown.tv',
      },
      fallbackChannelNumber: 110,
      subject: 'Re: Check-in',
      body: 'Confirmed.',
      allowUnmaskedToAddress: true,
    });
    expect(revealedPayload).toEqual({
      channelNumber: 110,
      replyToCommId: 'comm-row-2',
      inReplyTo: '<msg2@aitown.tv>',
      references: '<msg2@aitown.tv>',
      subject: 'Re: Check-in',
      body: 'Confirmed.',
      toAddress: 'ch0442@aitown.tv',
    });
  });
});
