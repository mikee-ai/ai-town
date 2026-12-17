import { describe, expect, test } from 'bun:test';
import {
  BOUNCE_BRAKE_MIN_SAMPLE,
  MAX_COMPLAINT_RATE,
  MAX_HARD_BOUNCE_RATE,
  evaluateBounceBrake,
  normalizeStalwartRecipient,
} from './stalwartOutboxLogic';
import { BRAKE_ALERT_CATEGORY, stalwartOutboxHandlers } from './stalwartOutbox';

describe('normalizeStalwartRecipient', () => {
  test('accepts a plain @aitown.tv recipient and lowercases/trims it', () => {
    const res = normalizeStalwartRecipient('  Luca.Floyd@AI.Town.TV  ');
    expect(res.valid).toBe(true);
    expect(res.email).toBe('luca.floyd@ai.town.tv');
    expect(res.localPart).toBe('luca.floyd');
    expect(res.domain).toBe('ai.town.tv');
    expect(res.reasons).toEqual([]);
  });

  test('accepts plus addressing and hyphenated domains', () => {
    expect(normalizeStalwartRecipient('ch0001+outreach@mail.aitown.tv').valid).toBe(true);
    expect(normalizeStalwartRecipient("o'brien@my-mail.co").valid).toBe(true);
    // Surrounding whitespace is normalized, not treated as an error.
    expect(normalizeStalwartRecipient(' luca@aitown.tv ').email).toBe('luca@aitown.tv');
    const newlineTrimmed = normalizeStalwartRecipient('luca@aitown.tv\n');
    expect(newlineTrimmed.email).toBe('luca@aitown.tv');
    expect(/[\s\u0000-\u001f\u007f]/.test(newlineTrimmed.email)).toBe(false);
  });

  test('rejects empty, malformed, and injection-shaped addresses', () => {
    for (const bad of [
      '',
      '   ',
      'no-at-sign',
      '@aitown.tv',
      'luca@',
      'a@@aitown.tv',
      'luca@@aitown.tv',
      'luca@aitown',
      'luca@aitown..tv',
      'luca@-aitown.tv',
      'luca smith@aitown.tv',
      'luca@aitown.tv\r\nBcc: victim@example.com',
      'a@b.com,c@d.com',
      'a@b.com; c@d.com',
      '.luca@aitown.tv',
      'luca.@aitown.tv',
      'lu..ca@aitown.tv',
      'luca@aitown.t',
    ]) {
      const res = normalizeStalwartRecipient(bad);
      expect(res.valid).toBe(false);
      expect(res.reasons.length).toBeGreaterThan(0);
    }
  });

  test('rejects over-long local parts and addresses', () => {
    expect(normalizeStalwartRecipient(`${'a'.repeat(65)}@aitown.tv`).valid).toBe(false);
    expect(
      normalizeStalwartRecipient(`${'a'.repeat(60)}@${`${'b'.repeat(60)}.`.repeat(4)}tv`).valid,
    ).toBe(false);
  });
});

describe('evaluateBounceBrake', () => {
  test('thresholds are 3% hard bounce / 0.1% complaint with a 10-send floor', () => {
    expect(MAX_HARD_BOUNCE_RATE).toBe(0.03);
    expect(MAX_COMPLAINT_RATE).toBe(0.001);
    expect(BOUNCE_BRAKE_MIN_SAMPLE).toBe(10);
  });

  test('a clean send history stays safe', () => {
    const res = evaluateBounceBrake({ sentCount: 500, hardBounceCount: 5, complaintCount: 0 });
    expect(res.tripped).toBe(false);
    expect(res.reason).toBeNull();
    expect(res.sampled).toBe(true);
    expect(res.hardBounceRate).toBeCloseTo(0.01, 6);
    expect(res.complaintRate).toBe(0);
  });

  test('empty history is safe, not sampled, and divides by zero safely', () => {
    const res = evaluateBounceBrake({ sentCount: 0, hardBounceCount: 0, complaintCount: 0 });
    expect(res.tripped).toBe(false);
    expect(res.sampled).toBe(false);
    expect(res.hardBounceRate).toBe(0);
    expect(res.complaintRate).toBe(0);
  });

  test('trips when hard bounces exceed 3%', () => {
    const res = evaluateBounceBrake({ sentCount: 100, hardBounceCount: 4, complaintCount: 0 });
    expect(res.tripped).toBe(true);
    expect(res.reason).toContain('hard bounce rate');
    expect(res.hardBounceRate).toBeCloseTo(0.04, 6);
  });

  test('exactly 3% hard bounces stays safe (strictly greater-than threshold)', () => {
    expect(
      evaluateBounceBrake({ sentCount: 100, hardBounceCount: 3, complaintCount: 0 }).tripped,
    ).toBe(false);
    expect(
      evaluateBounceBrake({ sentCount: 1000, hardBounceCount: 30, complaintCount: 0 }).tripped,
    ).toBe(false);
  });

  test('trips when complaints exceed 0.1%, even with no hard bounces', () => {
    const res = evaluateBounceBrake({ sentCount: 1000, hardBounceCount: 0, complaintCount: 2 });
    expect(res.tripped).toBe(true);
    expect(res.reason).toContain('complaint rate');
    expect(res.complaintRate).toBeCloseTo(0.002, 6);

    expect(
      evaluateBounceBrake({ sentCount: 1000, hardBounceCount: 0, complaintCount: 1 }).tripped,
    ).toBe(false);
  });

  test('reports both causes when both thresholds are breached', () => {
    const res = evaluateBounceBrake({ sentCount: 100, hardBounceCount: 10, complaintCount: 5 });
    expect(res.tripped).toBe(true);
    expect(res.reason).toContain('hard bounce rate');
    expect(res.reason).toContain('complaint rate');
  });

  test('minSampleSize guard: a tiny sample with a 100% bounce rate stays safe', () => {
    const res = evaluateBounceBrake({ sentCount: 9, hardBounceCount: 9, complaintCount: 9 });
    expect(res.sampled).toBe(false);
    expect(res.tripped).toBe(false);
    expect(res.reason).toBeNull();

    expect(
      evaluateBounceBrake({ sentCount: 9, hardBounceCount: 9, complaintCount: 9, minSampleSize: 5 })
        .tripped,
    ).toBe(true);
  });

  test('sanitizes negative, fractional, and over-reported counts', () => {
    const res = evaluateBounceBrake({
      sentCount: 100,
      hardBounceCount: -5,
      complaintCount: 250,
    });
    expect(res.hardBounceCount).toBe(0);
    expect(res.complaintCount).toBe(100);
    expect(res.complaintRate).toBe(1);
    expect(res.tripped).toBe(true);
  });
});

function makeFakeDb(seed: Record<string, any[]> = {}) {
  const rows: Record<string, any[]> = {};
  for (const [table, list] of Object.entries(seed)) rows[table] = list.map((r) => ({ ...r }));
  let seq = 1000;

  const clone = (row: any) => ({ ...row });

  const chain = (table: string, preds: Array<(r: any) => boolean>) => {
    const filtered = () => (rows[table] ?? []).filter((r) => preds.every((p) => p(r)));
    const sorted = (dir: 'asc' | 'desc') => {
      const copy = [...filtered()];
      const asc = dir !== 'desc';
      copy.sort((a, b) => {
        const delta = (a.createdAt ?? 0) - (b.createdAt ?? 0);
        return asc ? delta : -delta;
      });
      return copy;
    };
    const ordered = (dir: 'asc' | 'desc') => ({
      take: async (n: number) => sorted(dir).slice(0, n).map(clone),
      first: async () => {
        const hit = sorted(dir)[0];
        return hit ? clone(hit) : null;
      },
      collect: async () => sorted(dir).map(clone),
    });
    return {
      withIndex: (_name: string, fn?: any) => {
        const nextPreds = [...preds];
        if (fn) {
          const b: any = {
            eq: (k: string, val: any) => {
              nextPreds.push((r: any) => r[k] === val);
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
      first: async () => {
        const hit = filtered()[0];
        return hit ? clone(hit) : null;
      },
    };
  };

  const db: any = {
    query: (table: string) => chain(table, []),
    insert: async (table: string, doc: any) => {
      const id = `${table}:${++seq}`;
      rows[table] = rows[table] ?? [];
      rows[table].push({ _id: id, ...doc });
      return id;
    },
    patch: async (id: string, patch: any) => {
      for (const list of Object.values(rows)) {
        const hit = list.find((r) => r._id === id);
        if (!hit) continue;
        for (const [k, val] of Object.entries(patch)) {
          if (val === undefined) delete hit[k];
          else hit[k] = val;
        }
      }
    },
    get: async (id: string) => {
      for (const list of Object.values(rows)) {
        const hit = list.find((r) => r._id === id);
        if (hit) return clone(hit);
      }
      return null;
    },
    normalizeId: (_table: string, id: string) => {
      if (typeof id !== 'string' || !id.includes(':')) return null;
      return id;
    },
  };

  return { db, rows };
}

const RESIDENT_110 = {
  _id: 'townsfolk:110',
  hubSlug: 'ballantyne',
  idx: 1,
  channelNumber: 110,
  name: 'Luca Floyd',
};

const NOW = 1_760_000_000_000;

/** Terminal history rows used to drive the bounce brake. */
function historySeed(sent: number, hardBounces: number, complaints = 0) {
  const out: any[] = [];
  for (let i = 0; i < sent; i++) {
    out.push({
      _id: `stalwartOutbox:sent${i}`,
      mailId: `ch0110-mail-hist-${i}`,
      channelNumber: 110,
      status: 'sent',
      attempts: 1,
      createdAt: NOW - 100_000 + i,
      updatedAt: NOW - 100_000 + i,
    });
  }
  for (let i = 0; i < hardBounces; i++) {
    out.push({
      _id: `stalwartOutbox:bounce${i}`,
      mailId: `ch0110-mail-bounce-${i}`,
      channelNumber: 110,
      status: 'bounced',
      bounceType: 'hard',
      attempts: 1,
      createdAt: NOW - 50_000 + i,
      updatedAt: NOW - 50_000 + i,
    });
  }
  for (let i = 0; i < complaints; i++) {
    out.push({
      _id: `stalwartOutbox:complaint${i}`,
      mailId: `ch0110-mail-complaint-${i}`,
      channelNumber: 110,
      status: 'complained',
      attempts: 1,
      createdAt: NOW - 40_000 + i,
      updatedAt: NOW - 40_000 + i,
    });
  }
  return out;
}

describe('stalwart outbox handlers (US-004)', () => {
  test('enqueue -> claim -> ack lifecycle', async () => {
    const { db, rows } = makeFakeDb({ townsfolk: [RESIDENT_110] });

    const enqueued = await stalwartOutboxHandlers.enqueueStalwartMail(db, {
      channelNumber: 110,
      toAddress: '  Neighbor@Example.COM ',
      subject: 'Coffee on Saturday?',
      body: 'Hey, are you free Saturday morning?',
      nowMs: NOW,
    });
    expect(enqueued.ok).toBe(true);
    if (!enqueued.ok) throw new Error('enqueue failed');
    expect(enqueued.mailId).toBe('ch0110-mail-0001');
    expect(enqueued.toAddress).toBe('neighbor@example.com');
    expect(enqueued.fromAddress).toBe('ch0110@aitown.tv');
    expect(enqueued.status).toBe('queued');
    expect(rows.stalwartOutbox).toHaveLength(1);
    expect(rows.stalwartOutbox[0].status).toBe('queued');

    const claimed = await stalwartOutboxHandlers.claimStalwartOutbox(db, {
      workerId: 'outbox-daemon-eq',
      nowMs: NOW + 1000,
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) throw new Error('claim failed');
    expect(claimed.job.mailId).toBe(enqueued.mailId);
    expect(claimed.job.toAddress).toBe('neighbor@example.com');
    expect(claimed.job.body).toContain('Saturday');
    expect(claimed.job.attempts).toBe(1);
    expect(rows.stalwartOutbox[0].status).toBe('claimed');
    expect(rows.stalwartOutbox[0].workerId).toBe('outbox-daemon-eq');

    const acked = await stalwartOutboxHandlers.ackStalwartDelivery(db, {
      mailId: enqueued.mailId,
      status: 'sent',
      smtpCode: 250,
      smtpResponse: '250 2.0.0 Ok: queued as 4Xy1',
      workerId: 'outbox-daemon-eq',
      nowMs: NOW + 2000,
    });
    expect(acked.ok).toBe(true);
    if (!acked.ok) throw new Error('ack failed');
    expect(acked.status).toBe('sent');
    expect(acked.brake.tripped).toBe(false);
    expect(rows.stalwartOutbox[0].status).toBe('sent');
    expect(rows.stalwartOutbox[0].smtpCode).toBe(250);
    expect(rows.stalwartOutbox[0].sentAt).toBe(NOW + 2000);
    expect(rows.operatorAlerts ?? []).toHaveLength(0);

    const empty = await stalwartOutboxHandlers.claimStalwartOutbox(db, { workerId: 'w1' });
    expect(empty.ok).toBe(false);
    if (empty.ok) throw new Error('claim should have found nothing');
    expect(empty.job).toBeNull();
    expect(empty.reason).toContain('No queued Stalwart mail');
  });

  test('enqueue validates recipient, subject, and body', async () => {
    const { db, rows } = makeFakeDb({ townsfolk: [RESIDENT_110] });

    const injection = await stalwartOutboxHandlers.enqueueStalwartMail(db, {
      channelNumber: 110,
      toAddress: 'luca@aitown.tv\r\nBcc: victim@example.com',
      subject: 'hi',
      body: 'hello',
    });
    expect(injection.ok).toBe(false);
    if (injection.ok) throw new Error('injection should be rejected');
    expect(injection.reasons.length).toBeGreaterThan(0);

    const multi = await stalwartOutboxHandlers.enqueueStalwartMail(db, {
      channelNumber: 110,
      toAddress: 'a@b.com, c@d.com',
      subject: 'hi',
      body: 'hello',
    });
    expect(multi.ok).toBe(false);

    const headerSubject = await stalwartOutboxHandlers.enqueueStalwartMail(db, {
      channelNumber: 110,
      toAddress: 'luca@aitown.tv',
      subject: 'hi\nBcc: victim@example.com',
      body: 'hello',
    });
    expect(headerSubject.ok).toBe(false);
    if (headerSubject.ok) throw new Error('header injection subject should be rejected');

    const emptyBody = await stalwartOutboxHandlers.enqueueStalwartMail(db, {
      channelNumber: 110,
      toAddress: 'luca@aitown.tv',
      subject: 'hi',
      body: '   ',
    });
    expect(emptyBody.ok).toBe(false);

    expect(rows.stalwartOutbox ?? []).toHaveLength(0);
  });

  test('claim is blocked and an operator alert is raised once the brake trips', async () => {
    const queuedRow = {
      _id: 'stalwartOutbox:queued1',
      mailId: 'ch0442-mail-0001',
      channelNumber: 442,
      status: 'queued',
      attempts: 0,
      createdAt: NOW - 10_000,
      updatedAt: NOW - 10_000,
    };
    // 2 hard bounces / 42 terminal sends = 4.76% > 3% -> brake trips.
    const { db, rows } = makeFakeDb({
      townsfolk: [RESIDENT_110],
      stalwartOutbox: [...historySeed(40, 2), queuedRow],
    });

    const claimed = await stalwartOutboxHandlers.claimStalwartOutbox(db, {
      workerId: 'outbox-daemon-eq',
      nowMs: NOW,
    });
    expect(claimed.ok).toBe(false);
    if (claimed.ok) throw new Error('claim should have been blocked by the brake');
    expect(claimed.tripped).toBe(true);
    expect(claimed.job).toBeNull();
    expect(claimed.reason).toContain('hard bounce rate');
    expect(claimed.alertId).toBeTruthy();
    expect(claimed.brake.hardBounceRate).toBeCloseTo(2 / 42, 6);

    const alert = rows.operatorAlerts.find((a) => a.category === BRAKE_ALERT_CATEGORY);
    expect(alert).toBeTruthy();
    expect(alert?.severity).toBe('high');
    expect(alert?.status).toBe('open');
    expect(alert?.message).toContain('brake TRIPPED');

    // Blocked claims leave the queue untouched.
    expect(
      rows.stalwartOutbox.find((r) => r.mailId === 'ch0442-mail-0001')?.status,
    ).toBe('queued');

    // A second blocked claim deduplicates the alert instead of spamming.
    const again = await stalwartOutboxHandlers.claimStalwartOutbox(db, { workerId: 'w1' });
    expect(again.ok).toBe(false);
    expect(rows.operatorAlerts).toHaveLength(1);
    expect(rows.operatorAlerts[0].occurrences).toBe(2);
  });

  test('ack of a hard bounce trips the brake and blocks the next claim', async () => {
    // 30 sends, no bounces -> safe. One more hard bounce tips it to 1/31 = 3.2%.
    const { db, rows } = makeFakeDb({
      townsfolk: [RESIDENT_110],
      stalwartOutbox: historySeed(30, 0),
    });

    const first = await stalwartOutboxHandlers.enqueueStalwartMail(db, {
      channelNumber: 110,
      toAddress: 'gone@example.com',
      subject: 'hello',
      body: 'are you there?',
      nowMs: NOW,
    });
    if (!first.ok) throw new Error('enqueue failed');

    const claimed = await stalwartOutboxHandlers.claimStalwartOutbox(db, {
      workerId: 'w1',
      nowMs: NOW + 1000,
    });
    if (!claimed.ok) throw new Error('claim failed');

    const acked = await stalwartOutboxHandlers.ackStalwartDelivery(db, {
      mailId: first.mailId,
      status: 'bounced',
      bounceType: 'hard',
      smtpCode: 550,
      smtpResponse: '550 5.1.1 User unknown',
      nowMs: NOW + 2000,
    });
    expect(acked.ok).toBe(true);
    if (!acked.ok) throw new Error('ack failed');
    expect(acked.brake.tripped).toBe(true);
    expect(acked.alertId).toBeTruthy();
    expect(rows.stalwartOutbox[30].status).toBe('bounced');
    expect(rows.stalwartOutbox[30].bounceType).toBe('hard');
    expect(rows.operatorAlerts).toHaveLength(1);

    const blocked = await stalwartOutboxHandlers.claimStalwartOutbox(db, { workerId: 'w1' });
    expect(blocked.ok).toBe(false);
    if (blocked.ok) throw new Error('claim should have been blocked');
    expect(blocked.tripped).toBe(true);
  });

  test('ack requires a valid status/bounceType and a known mailId', async () => {
    const { db } = makeFakeDb({
      townsfolk: [RESIDENT_110],
      stalwartOutbox: [
        {
          _id: 'stalwartOutbox:claimed1',
          mailId: 'ch0110-mail-0001',
          channelNumber: 110,
          status: 'claimed',
          attempts: 1,
          createdAt: NOW,
          updatedAt: NOW,
        },
      ],
    });

    const bogusStatus = await stalwartOutboxHandlers.ackStalwartDelivery(db, {
      mailId: 'ch0110-mail-0001',
      status: 'delivered-maybe',
    });
    expect(bogusStatus.ok).toBe(false);

    const missingBounceType = await stalwartOutboxHandlers.ackStalwartDelivery(db, {
      mailId: 'ch0110-mail-0001',
      status: 'bounced',
    });
    expect(missingBounceType.ok).toBe(false);

    const unknown = await stalwartOutboxHandlers.ackStalwartDelivery(db, {
      mailId: 'ch0110-mail-9999',
      status: 'sent',
    });
    expect(unknown.ok).toBe(false);
    if (unknown.ok) throw new Error('unknown mailId should be rejected');
    expect(unknown.error).toContain('not found');

    const soft = await stalwartOutboxHandlers.ackStalwartDelivery(db, {
      mailId: 'ch0110-mail-0001',
      status: 'bounced',
      bounceType: 'soft',
      smtpCode: 421,
      smtpResponse: '421 4.7.0 Try again later',
    });
    expect(soft.ok).toBe(true);
    if (!soft.ok) throw new Error('soft bounce ack failed');
    // A soft bounce alone does not trip the brake.
    expect(soft.brake.tripped).toBe(false);
  });

  test('health reports queue depth and deliverability, including complaint trips', async () => {
    const empty = makeFakeDb({});
    const emptyHealth = await stalwartOutboxHandlers.getStalwartHealth(empty.db);
    expect(emptyHealth.tripped).toBe(false);
    expect(emptyHealth.reason).toBeNull();
    expect(emptyHealth.queue.queued).toBe(0);
    expect(emptyHealth.deliverability.sentCount).toBe(0);

    // 1 complaint / 1000 sends = 0.1% (safe); 2 complaints = 0.2% (trips).
    const safe = makeFakeDb({ stalwartOutbox: historySeed(999, 0, 1) });
    const safeHealth = await stalwartOutboxHandlers.getStalwartHealth(safe.db);
    expect(safeHealth.tripped).toBe(false);
    expect(safeHealth.deliverability.complaintRate).toBeCloseTo(0.001, 6);

    const tripped = makeFakeDb({ stalwartOutbox: historySeed(998, 0, 2) });
    const trippedHealth = await stalwartOutboxHandlers.getStalwartHealth(tripped.db);
    expect(trippedHealth.tripped).toBe(true);
    expect(trippedHealth.reason).toContain('complaint rate');
    expect(trippedHealth.deliverability.complaintCount).toBe(2);
    expect(trippedHealth.deliverability.sampled).toBe(true);
  });
});

/* ============================================================
 * US-001: stale-claim reclaimer + operator brake reset.
 * ============================================================ */

describe('stale claim reclaim & bounce brake reset (US-001)', () => {
  test('requeues claims older than 10 minutes and leaves fresh claims alone', async () => {
    const { db, rows } = makeFakeDb({
      townsfolk: [RESIDENT_110],
      stalwartOutbox: [
        {
          _id: 'stalwartOutbox:stale',
          mailId: 'ch0110-mail-0001',
          channelNumber: 110,
          status: 'claimed',
          attempts: 1,
          workerId: 'outbox-daemon-eq',
          claimedAt: NOW - 11 * 60_000,
          createdAt: NOW - 20 * 60_000,
          updatedAt: NOW - 11 * 60_000,
        },
        {
          _id: 'stalwartOutbox:fresh',
          mailId: 'ch0110-mail-0002',
          channelNumber: 110,
          status: 'claimed',
          attempts: 1,
          workerId: 'outbox-daemon-eq',
          claimedAt: NOW - 60_000,
          createdAt: NOW - 5 * 60_000,
          updatedAt: NOW - 60_000,
        },
      ],
    });

    const res = await stalwartOutboxHandlers.reclaimStaleStalwartClaims(db, { nowMs: NOW });
    expect(res.ok).toBe(true);
    expect(res.staleAfterMs).toBe(10 * 60_000);
    expect(res.reclaimedCount).toBe(1);
    expect(res.reclaimed[0].mailId).toBe('ch0110-mail-0001');
    expect(res.reclaimed[0].workerId).toBe('outbox-daemon-eq');

    const stale = rows.stalwartOutbox.find((r) => r.mailId === 'ch0110-mail-0001');
    expect(stale?.status).toBe('queued');
    expect(stale?.claimedAt).toBeUndefined();
    expect(stale?.workerId).toBeUndefined();
    expect(stale?.attempts).toBe(1);
    expect(stale?.error).toContain('reclaimed stale claim');

    const fresh = rows.stalwartOutbox.find((r) => r.mailId === 'ch0110-mail-0002');
    expect(fresh?.status).toBe('claimed');
    expect(fresh?.claimedAt).toBe(NOW - 60_000);

    // The reclaimed row is claimable again by a restarted daemon.
    const reclaimed = await stalwartOutboxHandlers.claimStalwartOutbox(db, {
      workerId: 'outbox-daemon-restarted',
      nowMs: NOW + 1000,
    });
    expect(reclaimed.ok).toBe(true);
    if (!reclaimed.ok) throw new Error('claim failed');
    expect(reclaimed.job.mailId).toBe('ch0110-mail-0001');
    expect(reclaimed.job.attempts).toBe(2);
  });

  test('reclaim is a no-op with nothing claimed', async () => {
    const { db } = makeFakeDb({});
    const res = await stalwartOutboxHandlers.reclaimStaleStalwartClaims(db, { nowMs: NOW });
    expect(res.reclaimedCount).toBe(0);
    expect(res.reclaimed).toEqual([]);
  });

  test('resetStalwartBounceBrake resolves the alert, records a cutoff, and unfreezes claims', async () => {
    const { db, rows } = makeFakeDb({
      townsfolk: [RESIDENT_110],
      stalwartOutbox: historySeed(40, 2),
    });

    // 2/42 hard bounces = 4.76% -> brake tripped and an alert raised.
    const blocked = await stalwartOutboxHandlers.claimStalwartOutbox(db, {
      workerId: 'w1',
      nowMs: NOW,
    });
    expect(blocked.ok).toBe(false);
    if (blocked.ok) throw new Error('brake should have blocked the claim');
    expect(blocked.tripped).toBe(true);
    expect(rows.operatorAlerts).toHaveLength(1);

    const reset = await stalwartOutboxHandlers.resetStalwartBounceBrake(db, {
      nowMs: NOW + 5000,
      resetBy: 'mikee',
    });
    expect(reset.ok).toBe(true);
    expect(reset.brakeResetAt).toBe(NOW + 5000);
    expect(reset.resolvedAlerts).toBe(1);
    expect(reset.tripped).toBe(false);

    const alert = rows.operatorAlerts[0];
    expect(alert.status).toBe('resolved');
    expect(alert.resolvedAt).toBe(NOW + 5000);
    expect(alert.resolvedBy).toBe('mikee');

    expect(rows.stalwartBrakeState).toHaveLength(1);
    expect(rows.stalwartBrakeState[0].key).toBe('stalwart_outbox_brake');
    expect(rows.stalwartBrakeState[0].brakeResetAt).toBe(NOW + 5000);

    // Health no longer counts the pre-reset bounces.
    const health = await stalwartOutboxHandlers.getStalwartHealth(db);
    expect(health.tripped).toBe(false);
    expect(health.deliverability.hardBounceCount).toBe(0);
    expect(health.deliverability.sentCount).toBe(0);

    // Enqueue + claim flow again.
    const enqueued = await stalwartOutboxHandlers.enqueueStalwartMail(db, {
      channelNumber: 110,
      toAddress: 'neighbor@example.com',
      subject: 'back online',
      body: 'queue resumed after the brake reset',
      nowMs: NOW + 6000,
    });
    if (!enqueued.ok) throw new Error('enqueue failed');
    const claimed = await stalwartOutboxHandlers.claimStalwartOutbox(db, {
      workerId: 'w1',
      nowMs: NOW + 7000,
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) throw new Error('claim should succeed after the reset');
    expect(claimed.job.mailId).toBe(enqueued.mailId);

    // Deliveries recorded AFTER the cutoff count again: 20 clean sends + 1 new hard
    // bounce = 1/21 = 4.76% > 3% -> the brake re-trips on fresh evidence.
    const firstSent = await stalwartOutboxHandlers.ackStalwartDelivery(db, {
      mailId: enqueued.mailId,
      status: 'sent',
      nowMs: NOW + 7500,
    });
    expect(firstSent.ok).toBe(true);
    for (let i = 0; i < 19; i++) {
      const m = await stalwartOutboxHandlers.enqueueStalwartMail(db, {
        channelNumber: 110,
        toAddress: 'neighbor@example.com',
        subject: `clean-${i}`,
        body: 'clean delivery',
        nowMs: NOW + 8000 + i * 10,
      });
      if (!m.ok) throw new Error('enqueue failed');
      const c = await stalwartOutboxHandlers.claimStalwartOutbox(db, {
        workerId: 'w1',
        nowMs: NOW + 8001 + i * 10,
      });
      if (!c.ok) throw new Error('claim failed');
      const a = await stalwartOutboxHandlers.ackStalwartDelivery(db, {
        mailId: m.mailId,
        status: 'sent',
        nowMs: NOW + 8002 + i * 10,
      });
      if (!a.ok) throw new Error('ack failed');
    }
    const bad = await stalwartOutboxHandlers.enqueueStalwartMail(db, {
      channelNumber: 110,
      toAddress: 'gone@example.com',
      subject: 'hello',
      body: 'are you there?',
      nowMs: NOW + 9000,
    });
    if (!bad.ok) throw new Error('enqueue failed');
    const badClaim = await stalwartOutboxHandlers.claimStalwartOutbox(db, {
      workerId: 'w1',
      nowMs: NOW + 9500,
    });
    if (!badClaim.ok) throw new Error('claim failed');
    const acked = await stalwartOutboxHandlers.ackStalwartDelivery(db, {
      mailId: bad.mailId,
      status: 'bounced',
      bounceType: 'hard',
      smtpCode: 550,
      smtpResponse: '550 5.1.1 User unknown',
      nowMs: NOW + 10_000,
    });
    expect(acked.ok).toBe(true);
    if (!acked.ok) throw new Error('ack failed');
    expect(acked.brake.tripped).toBe(true);

    const afterReset = await stalwartOutboxHandlers.getStalwartHealth(db);
    expect(afterReset.deliverability.hardBounceCount).toBe(1);
    expect(afterReset.deliverability.sentCount).toBe(21);
    expect(afterReset.tripped).toBe(true);
  });

  test('a reset with no open alert is still recorded and idempotent', async () => {
    const { db, rows } = makeFakeDb({});
    const first = await stalwartOutboxHandlers.resetStalwartBounceBrake(db, { nowMs: NOW });
    expect(first.resolvedAlerts).toBe(0);
    expect(first.tripped).toBe(false);

    const second = await stalwartOutboxHandlers.resetStalwartBounceBrake(db, {
      nowMs: NOW + 60_000,
      resetBy: 'mikee',
    });
    expect(second.resolvedAlerts).toBe(0);
    expect(rows.stalwartBrakeState).toHaveLength(1);
    expect(rows.stalwartBrakeState[0].brakeResetAt).toBe(NOW + 60_000);
    expect(rows.stalwartBrakeState[0].updatedBy).toBe('mikee');
  });
});

describe('stalwart outbox F8 & /boost hardening', () => {
  test('incremental counters avoid stalwartOutbox scans in getStalwartHealth and track sent/bounced/complained accurately', async () => {
    const { db, rows } = makeFakeDb({
      townsfolk: [RESIDENT_110],
      stalwartOutbox: historySeed(10, 0),
    });

    // Enqueue bootstraps countersVersion = 1 from pre-existing rows
    const enq = await stalwartOutboxHandlers.enqueueStalwartMail(db, {
      channelNumber: 110,
      toAddress: 'ch0442@aitown.tv',
      subject: 'Counter test',
      body: 'Testing incremental counters',
      nowMs: NOW,
    });
    expect(enq.ok).toBe(true);
    if (!enq.ok) throw new Error('enqueue failed');
    expect(rows.stalwartBrakeState).toHaveLength(1);
    expect(rows.stalwartBrakeState[0].countersVersion).toBe(1);
    expect(rows.stalwartBrakeState[0].sentCount).toBe(10);
    expect(rows.stalwartBrakeState[0].queuedCount).toBe(1);

    // Claim updates queued -> claimed
    const claimed = await stalwartOutboxHandlers.claimStalwartOutbox(db, {
      workerId: 'w-inc',
      nowMs: NOW + 1000,
    });
    expect(claimed.ok).toBe(true);
    expect(rows.stalwartBrakeState[0].queuedCount).toBe(0);
    expect(rows.stalwartBrakeState[0].claimedCount).toBe(1);

    // Ack sent updates claimed -> sent
    const ackSent = await stalwartOutboxHandlers.ackStalwartDelivery(db, {
      mailId: enq.mailId,
      status: 'sent',
      smtpCode: 250,
      nowMs: NOW + 2000,
    });
    expect(ackSent.ok).toBe(true);
    expect(rows.stalwartBrakeState[0].claimedCount).toBe(0);
    expect(rows.stalwartBrakeState[0].sentCount).toBe(11);

    // Spy on db.query to assert getStalwartHealth reads ONLY stalwartBrakeState (zero stalwartOutbox scans)
    const queriedTables: string[] = [];
    const origQuery = db.query.bind(db);
    db.query = (table: string) => {
      queriedTables.push(table);
      return origQuery(table);
    };

    const health = await stalwartOutboxHandlers.getStalwartHealth(db);
    expect(health.queue).toEqual({
      queued: 0,
      claimed: 0,
      sent: 11,
      bounced: 0,
      complained: 0,
      failed: 0,
      cancelled: 0,
    });
    expect(health.deliverability.sentCount).toBe(11);
    expect(queriedTables).toEqual(['stalwartBrakeState']);
  });

  test('ackStalwartDelivery supports async sent -> bounced/complained without channelNumber and preserves sentAt', async () => {
    const { db, rows } = makeFakeDb({ townsfolk: [RESIDENT_110] });

    const enq1 = await stalwartOutboxHandlers.enqueueStalwartMail(db, {
      channelNumber: 110,
      toAddress: 'ch0442@aitown.tv',
      subject: 'Async bounce',
      body: 'Body 1',
      nowMs: NOW,
    });
    const enq2 = await stalwartOutboxHandlers.enqueueStalwartMail(db, {
      channelNumber: 110,
      toAddress: 'ch0443@aitown.tv',
      subject: 'Async complaint',
      body: 'Body 2',
      nowMs: NOW + 100,
    });
    if (!enq1.ok || !enq2.ok) throw new Error('enqueue failed');

    await stalwartOutboxHandlers.claimStalwartOutbox(db, { workerId: 'w1', nowMs: NOW + 200 });
    await stalwartOutboxHandlers.claimStalwartOutbox(db, { workerId: 'w1', nowMs: NOW + 300 });

    const sentAt1 = NOW + 1000;
    const sentAt2 = NOW + 1100;
    await stalwartOutboxHandlers.ackStalwartDelivery(db, {
      mailId: enq1.mailId,
      status: 'sent',
      smtpCode: 250,
      nowMs: sentAt1,
    });
    await stalwartOutboxHandlers.ackStalwartDelivery(db, {
      mailId: enq2.mailId,
      status: 'sent',
      smtpCode: 250,
      nowMs: sentAt2,
    });

    // Later DSN arrives: sent -> bounced (without channelNumber)
    const bounced = await stalwartOutboxHandlers.ackStalwartDelivery(db, {
      mailId: enq1.mailId,
      status: 'bounced',
      bounceType: 'hard',
      smtpCode: 550,
      smtpResponse: '550 5.1.1 Mailbox unavailable',
      nowMs: NOW + 50_000,
    });
    expect(bounced.ok).toBe(true);
    const row1 = rows.stalwartOutbox.find((r) => r.mailId === enq1.mailId)!;
    expect(row1.status).toBe('bounced');
    expect(row1.sentAt).toBe(sentAt1); // Preserved!

    // Later FBL arrives: sent -> complained (without channelNumber)
    const complained = await stalwartOutboxHandlers.ackStalwartDelivery(db, {
      mailId: enq2.mailId,
      status: 'complained',
      nowMs: NOW + 60_000,
    });
    expect(complained.ok).toBe(true);
    const row2 = rows.stalwartOutbox.find((r) => r.mailId === enq2.mailId)!;
    expect(row2.status).toBe('complained');
    expect(row2.sentAt).toBe(sentAt2); // Preserved, not overwritten!

    // Counters did NOT double count window terminal sends (still 2 terminal deliveries: 1 bounce, 1 complaint)
    const health = await stalwartOutboxHandlers.getStalwartHealth(db);
    expect(health.queue.sent).toBe(0);
    expect(health.queue.bounced).toBe(1);
    expect(health.queue.complained).toBe(1);
    expect(health.deliverability.sentCount).toBe(2);
    expect(health.deliverability.hardBounceCount).toBe(1);
    expect(health.deliverability.complaintCount).toBe(1);
  });

  test('threaded reply enqueue resolves omitted toAddress/subject/headers from parent comm, logs characterComms, claims with threading, and lists outbox', async () => {
    const { db, rows } = makeFakeDb({
      townsfolk: [RESIDENT_110],
      characterComms: [
        {
          _id: 'characterComms:parent1',
          hubSlug: 'ballantyne',
          idx: 1,
          channelNumber: 110,
          characterName: 'Luca Floyd',
          direction: 'inbound',
          channel: 'gmail',
          peerAddress: 'ch0442@aitown.tv',
          fromAddress: 'ch0442@aitown.tv',
          toAddress: 'ch0110@aitown.tv',
          subject: 'Coffee on Tryon?',
          body: 'Free at 3pm?',
          externalId: '<msg-parent-1@aitown.tv>',
          references: '<msg-root-0@aitown.tv>',
          status: 'received',
          createdAt: NOW - 5000,
          updatedAt: NOW - 5000,
        },
      ],
    });

    // Omitting toAddress & subject resolves from parent comm
    const enq = await stalwartOutboxHandlers.enqueueStalwartMail(db, {
      channelNumber: 110,
      body: 'Yes, 3pm works great!',
      replyToCommId: 'characterComms:parent1',
      nowMs: NOW,
    });
    expect(enq.ok).toBe(true);
    if (!enq.ok) throw new Error('enqueue failed');
    expect(enq.toAddress).toBe('ch0442@aitown.tv');
    expect(enq.subject).toBe('Re: Coffee on Tryon?');
    expect(enq.inReplyTo).toBe('<msg-parent-1@aitown.tv>');
    expect(enq.references).toBe('<msg-root-0@aitown.tv> <msg-parent-1@aitown.tv>');
    expect(enq.replyToCommId).toBe('characterComms:parent1');

    // Outbound characterComms row logged
    const outboundComm = rows.characterComms.find(
      (c) => c.direction === 'outbound' && c.mailId === enq.mailId,
    );
    expect(outboundComm).toBeDefined();
    expect(outboundComm.status).toBe('queued');
    expect(outboundComm.replyToCommId).toBe('characterComms:parent1');
    expect(outboundComm.inReplyTo).toBe('<msg-parent-1@aitown.tv>');
    expect(outboundComm.peerAddress).toBe('ch0442@aitown.tv');

    // listStalwartOutbox filters & clamps
    const list1 = await stalwartOutboxHandlers.listStalwartOutbox(db, {
      channelNumber: 110,
      status: 'queued',
      limit: 500,
    });
    expect(list1.ok).toBe(true);
    expect(list1.count).toBe(1);
    expect(list1.items[0].mailId).toBe(enq.mailId);
    expect(list1.items[0].inReplyTo).toBe('<msg-parent-1@aitown.tv>');

    // Unknown replyToCommId returns ok: false with not found
    const missingParent = await stalwartOutboxHandlers.enqueueStalwartMail(db, {
      channelNumber: 110,
      body: 'Hello',
      replyToCommId: 'comm-does-not-exist-999',
      nowMs: NOW,
    });
    expect(missingParent.ok).toBe(false);
    if (!missingParent.ok) expect(missingParent.error).toMatch(/not found/i);

    // claimStalwartOutbox returns threading fields in job payload
    const claimed = await stalwartOutboxHandlers.claimStalwartOutbox(db, {
      workerId: 'w-thread',
      nowMs: NOW + 1000,
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) throw new Error('claim failed');
    expect(claimed.job.replyToCommId).toBe('characterComms:parent1');
    expect(claimed.job.inReplyTo).toBe('<msg-parent-1@aitown.tv>');
    expect(claimed.job.references).toBe('<msg-root-0@aitown.tv> <msg-parent-1@aitown.tv>');
  });
});
