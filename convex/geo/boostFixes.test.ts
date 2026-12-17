import { describe, expect, test } from 'bun:test';
import { townMinuteToEasternTime } from './locationHistoryLogic';
import { operatorAlertsHandlers } from './operatorAlerts';
import { episodeSource } from './showbiz';
import { executeVerifyDay } from './verify';

function createBoostFakeDb() {
  const tables: Record<string, any[]> = {
    townsfolk: [
      {
        _id: 'townsfolk:1',
        hubSlug: 'ballantyne',
        idx: 1,
        channelNumber: 110,
        name: 'Elena Vance',
        role: 'Architect',
      },
    ],
    geoChats: [],
    feedPosts: [],
    townEvents: [],
    characterGmails: [
      {
        _id: 'characterGmails:1',
        hubSlug: 'ballantyne',
        idx: 1,
        channelNumber: 110,
        email: 'elena.vance.clt@gmail.com',
        warmupStatus: 'active',
        challengeCount: 0,
      },
    ],
    characterEsims: [
      {
        _id: 'characterEsims:1',
        hubSlug: 'ballantyne',
        idx: 1,
        channelNumber: 110,
        carrier: 'US Mobile',
        phoneNumber: '+17045550110',
        status: 'active',
        lastActivityAt: 1_760_000_000_000 - 50 * 86_400_000,
        createdAt: 1_760_000_000_000 - 60 * 86_400_000,
      },
    ],
    operatorAlerts: [],
    adminAuditLog: [],
  };
  let seq = 10;

  const db: any = {
    tables,
    query(table: string) {
      let list = [...(tables[table] ?? [])];
      const qObj: any = {
        withIndex(_idx: string, fn?: (q: any) => any) {
          if (fn) {
            const preds: Array<(r: any) => boolean> = [];
            const b = {
              eq: (k: string, v: any) => { preds.push((r) => r[k] === v); return b; },
              gte: (k: string, v: any) => { preds.push((r) => r[k] >= v); return b; },
              lt: (k: string, v: any) => { preds.push((r) => r[k] < v); return b; },
            };
            fn(b);
            list = list.filter((r) => preds.every((p) => p(r)));
          }
          return qObj;
        },
        order(dir: 'asc' | 'desc') {
          list.sort((a, b) => {
            const av = a.createdAt ?? a.updatedAt ?? 0;
            const bv = b.createdAt ?? b.updatedAt ?? 0;
            return dir === 'desc' ? bv - av : av - bv;
          });
          return qObj;
        },
        take: async (n: number) => list.slice(0, n).map((d) => ({ ...d })),
        collect: async () => list.map((d) => ({ ...d })),
        first: async () => (list[0] ? { ...list[0] } : null),
        unique: async () => (list[0] ? { ...list[0] } : null),
      };
      return qObj;
    },
    async get(id: string) {
      for (const rows of Object.values(tables)) {
        const hit = rows.find((r) => r._id === id);
        if (hit) return { ...hit };
      }
      return null;
    },
    async insert(table: string, doc: any) {
      const _id = `${table}:${seq++}`;
      tables[table].push({ _id, ...doc });
      return _id;
    },
    async patch(id: string, patch: any) {
      for (const rows of Object.values(tables)) {
        const hit = rows.find((r) => r._id === id);
        if (hit) Object.assign(hit, patch);
      }
    },
  };
  return db;
}

describe('/boost fixes: showbiz, operatorAlerts, verify', () => {
  test('showbiz episodeSource filters townEvents by Eastern Unix ms day window while keeping geoChats/feedPosts in sim minutes', async () => {
    const db = createBoostFakeDb();
    const day = 25;
    const dayStartMs = townMinuteToEasternTime(day, 0).epochMs;
    const prevDayMs = townMinuteToEasternTime(day - 1, 23 * 60).epochMs;

    await db.insert('geoChats', {
      hubSlug: 'ballantyne',
      names: ['Elena Vance', 'Marcus Cole'],
      placeName: 'Not Just Coffee',
      simMinute: day * 1440 + 600,
      agentKeys: ['ballantyne:1', 'ballantyne:2'],
      transcript: [{ speaker: 'Elena Vance', text: 'Morning coffee line is moving fast' }],
      createdAt: dayStartMs + 600 * 60_000,
    });
    await db.insert('feedPosts', {
      hubSlug: 'ballantyne',
      idx: 1,
      authorName: 'Elena Vance',
      placeName: 'Not Just Coffee',
      text: 'Quiet morning at the patio table',
      simMinute: day * 1440 + 650,
      createdAt: dayStartMs + 650 * 60_000,
    });
    await db.insert('townEvents', {
      hubSlug: 'ballantyne',
      title: 'Ballantyne Farmers Market',
      description: 'Saturday morning stalls opened along the greenway',
      placeName: 'Morrison Blvd',
      createdAt: dayStartMs + 9 * 3_600_000,
    });
    await db.insert('townEvents', {
      hubSlug: 'ballantyne',
      title: 'Yesterday Storm Alert',
      description: 'Should not appear in day 25',
      createdAt: prevDayMs,
    });

    const src = await (episodeSource as any)._handler({ db }, {
      hubSlug: 'ballantyne',
      idx: 1,
      day,
    });

    expect(src).not.toBeNull();
    expect(src.chats).toHaveLength(1);
    expect(src.posts).toHaveLength(1);
    expect(src.events).toHaveLength(1);
    expect(src.events[0].title).toBe('Ballantyne Farmers Market');
  });

  test('operatorAlerts uses schema-valid verificationState/notes on quarantine and valid phone-farm-sync.py remediationCmd', async () => {
    const db = createBoostFakeDb();
    const nowMs = 1_760_000_000_000;

    const qRes = await operatorAlertsHandlers.quarantineCharacterGmail(db, {
      gmailId: 'characterGmails:1',
      channelNumber: 110,
      characterName: 'Elena Vance',
      reason: 'Google challenge prompt during SMTP check',
      nowMs,
    });
    expect(qRes.ok).toBe(true);
    const gmailDoc = db.tables.characterGmails[0];
    expect(gmailDoc.warmupStatus).toBe('challenged');
    expect(gmailDoc.verificationState).toBe('challenged_quarantined');
    expect(gmailDoc.notes).toBe('Google challenge prompt during SMTP check');
    expect(gmailDoc.lastVerificationError).toBeUndefined();

    const sweep = await operatorAlertsHandlers.simKeepAliveAndRefillSweep(db, { nowMs });
    expect(sweep.keepAliveAlerts).toBe(1);
    const keepAliveAlert = db.tables.operatorAlerts.find(
      (a: any) => a.category === 'sim_keepalive_due',
    );
    expect(keepAliveAlert).toBeDefined();
    expect(keepAliveAlert.remediationCmd).toBe('python3 scripts/phone-farm-sync.py run-tick --live-sms');
    expect(keepAliveAlert.remediationCmd).not.toContain('aitown_sync.py');
  });

  test('verifyDay passes exact dryRun/collect/forceWatched args to pulseResidents and tallies ticks/errors', async () => {
    const calls: any[] = [];
    const res = await executeVerifyDay(
      { hubSlug: 'ballantyne', idx: 1, atMinute: 25 * 1440 + 600, fromHour: 8, toHour: 11 },
      async (pulseArgs) => {
        calls.push(pulseArgs);
        if (pulseArgs.atMinute % 1440 === 8 * 60 + 17) {
          return { ok: true, ticks: [] };
        }
        if (pulseArgs.atMinute % 1440 === 9 * 60 + 17) {
          return {
            ok: true,
            ticks: [{ hour: 9, thought: 'working on sketches' }],
            tally: { chooseCalls: 1, voiceCalls: 1, voiceOk: 1, reasons: { ok: 1 }, models: { fast: 1 } },
          };
        }
        return { ok: false, reason: 'LLM timeout' };
      },
    );

    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual({
      targets: [{ hubSlug: 'ballantyne', idx: 1 }],
      atMinute: 25 * 1440 + 8 * 60 + 17,
      dryRun: true,
      collect: true,
      forceWatched: true,
    });
    expect(res.tally.asleepSkipped).toBe(1);
    expect(res.tally.chooseCalls).toBe(1);
    expect(res.tally.voiceOk).toBe(1);
    expect(res.ticks).toHaveLength(1);
    expect(res.errors).toEqual(['h10: LLM timeout']);
  });
});
