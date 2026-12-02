import { chat, DEFAULT_LIVE_LLM_MODEL, llmConfigured } from './llm';
import { callLlm, TINY_MODEL_DEFAULT } from './tinyLlm';
import { llmTelemetryHandlers } from './llmTelemetry';
import {
  classifyLlmError,
  computeNearestRankPercentile,
  summarizeLlmTelemetry,
  validateTelemetryInput,
} from './llmTelemetryLogic';

type Doc = Record<string, any> & { _id: string };

class FakeQuery {
  private predicates: Array<(doc: Doc) => boolean> = [];
  private sortDir: 'asc' | 'desc' = 'asc';
  private indexFields: string[] = [];

  constructor(
    private readonly docs: Doc[],
    private readonly indexDefs: Record<string, string[]>,
  ) {}

  withIndex(name: string, build?: (q: any) => any) {
    this.indexFields = this.indexDefs[name] ?? [];
    if (build) {
      const builder = {
        eq: (field: string, val: unknown) => {
          this.predicates.push((d) => d[field] === val);
          return builder;
        },
        gte: (field: string, val: any) => {
          this.predicates.push((d) => d[field] !== undefined && d[field] >= val);
          return builder;
        },
      };
      build(builder);
    }
    return this;
  }

  order(dir: 'asc' | 'desc') {
    this.sortDir = dir;
    return this;
  }

  private evaluate(): Doc[] {
    const matched = this.docs.filter((d) => this.predicates.every((fn) => fn(d)));
    const fields = this.indexFields.length > 0 ? this.indexFields : ['_id'];
    matched.sort((a, b) => {
      for (const f of fields) {
        const av = a[f];
        const bv = b[f];
        if (av === bv) continue;
        if (av === undefined) return -1;
        if (bv === undefined) return 1;
        return av < bv ? -1 : 1;
      }
      return 0;
    });
    if (this.sortDir === 'desc') matched.reverse();
    return matched.map((d) => ({ ...d }));
  }

  async take(n: number) {
    return this.evaluate().slice(0, n);
  }

  async collect() {
    return this.evaluate();
  }
}

class FakeTelemetryDb {
  private seq = 1;
  public tables: Record<string, Doc[]> = { llmTelemetry: [] };
  private indexes: Record<string, Record<string, string[]>> = {
    llmTelemetry: {
      createdAt: ['createdAt'],
      sourceTime: ['source', 'createdAt'],
      tierTime: ['tier', 'createdAt'],
    },
  };

  query(table: string) {
    if (!this.tables[table]) this.tables[table] = [];
    return new FakeQuery(this.tables[table], this.indexes[table] ?? {});
  }

  async insert(table: string, value: Record<string, any>): Promise<string> {
    if (!this.tables[table]) this.tables[table] = [];
    const _id = `${table}:${this.seq++}`;
    const doc: Doc = { _id };
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) doc[k] = v;
    }
    this.tables[table].push(doc);
    return _id;
  }
}

async function expectThrowsMatch(promise: Promise<unknown>, pattern: RegExp) {
  let caught: unknown;
  let threw = false;
  try {
    await promise;
  } catch (err) {
    threw = true;
    caught = err;
  }
  expect(threw).toBe(true);
  expect(caught instanceof Error ? caught.message : String(caught)).toMatch(pattern);
}

describe('llmTelemetryLogic', () => {
  test('computes nearest-rank percentiles across empty, single, odd, and even samples', () => {
    expect(computeNearestRankPercentile([], 50)).toBe(0);
    expect(computeNearestRankPercentile([42], 95)).toBe(42);
    expect(computeNearestRankPercentile([10, 20, 30, 40, 50], 50)).toBe(30);
    expect(computeNearestRankPercentile([10, 20, 30, 40, 50], 95)).toBe(50);
    expect(computeNearestRankPercentile([100, 200, 300, 400], 50)).toBe(200);
    expect(computeNearestRankPercentile([100, 200, 300, 400], 95)).toBe(400);
  });

  test('classifies LLM error kinds cleanly without leaking raw message payloads', () => {
    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';
    expect(classifyLlmError(abortErr)).toBe('timeout');
    expect(classifyLlmError(new Error('LLM HTTP 429: rate limit secret-key-123'))).toBe('http_4xx');
    expect(classifyLlmError(new Error('LLM HTTP 503: parked ds4-server'))).toBe('http_5xx');
    expect(classifyLlmError(new Error('LLM returned an empty reply'))).toBe('empty_reply');
    expect(classifyLlmError(new Error('LLM_API_URL not set'))).toBe('not_configured');
    expect(classifyLlmError(new Error('connect ECONNREFUSED 127.0.0.1:18888'))).toBe('network');
    expect(classifyLlmError(new Error('weird unexpected failure'))).toBe('unknown');
  });

  test('validates and sanitizes telemetry input', () => {
    expect(
      validateTelemetryInput({
        source: 'unknown_src',
        tier: 'fast',
        model: 'm',
        latencyMs: 10,
        fallbackUsed: false,
        ok: true,
      }).ok,
    ).toBe(false);

    expect(
      validateTelemetryInput({
        source: 'convex',
        tier: 'invalid_tier',
        model: 'm',
        latencyMs: 10,
        fallbackUsed: false,
        ok: true,
      }).ok,
    ).toBe(false);

    expect(
      validateTelemetryInput({
        source: 'convex',
        tier: 'fast',
        model: 'm',
        latencyMs: -5,
        fallbackUsed: false,
        ok: true,
      }).ok,
    ).toBe(false);

    const valid = validateTelemetryInput({
      source: 'computer_worker',
      tier: 'bridge',
      model: '  RadixArk/Qwen3.8-Flash-Next-NVFP4  ',
      latencyMs: 152.7,
      fallbackUsed: true,
      ok: false,
      errorKind: 'HTTP-5XX!',
      channelNumber: 110,
      operation: ' task_runner ',
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.latencyMs).toBe(153);
      expect(valid.value.model).toBe('RadixArk/Qwen3.8-Flash-Next-NVFP4');
      expect(valid.value.errorKind).toBe('http_5xx');
      expect(valid.value.channelNumber).toBe(110);
      expect(valid.value.operation).toBe('task_runner');
    }
  });

  test('summarizes window-scoped metrics by tier, source, and error kind', () => {
    const now = 1_760_000_000_000;
    const summary = summarizeLlmTelemetry(
      [
        {
          source: 'convex',
          tier: 'fast',
          model: 'RadixArk/Qwen3.8-Flash-Next-NVFP4',
          latencyMs: 120,
          fallbackUsed: false,
          ok: true,
          createdAt: now - 10_000,
        },
        {
          source: 'convex',
          tier: 'hero',
          model: 'RadixArk/Qwen3.8-Flash-Next-NVFP4',
          latencyMs: 400,
          fallbackUsed: true,
          ok: true,
          createdAt: now - 5_000,
        },
        {
          source: 'computer_worker',
          tier: 'bridge',
          model: 'RadixArk/Qwen3.8-Flash-Next-NVFP4',
          latencyMs: 900,
          fallbackUsed: true,
          ok: false,
          errorKind: 'timeout',
          createdAt: now - 1_000,
        },
        {
          source: 'convex',
          tier: 'fast',
          model: 'old-row',
          latencyMs: 9999,
          fallbackUsed: false,
          ok: true,
          createdAt: now - 200_000,
        },
      ],
      { sinceMs: now - 60_000 },
    );

    expect(summary.totalCalls).toBe(3);
    expect(summary.okCount).toBe(2);
    expect(summary.errorCount).toBe(1);
    expect(summary.fallbackCount).toBe(2);
    expect(summary.p50LatencyMs).toBe(400);
    expect(summary.p95LatencyMs).toBe(900);
    expect(summary.maxLatencyMs).toBe(900);
    expect(summary.errorBreakdown).toEqual({ timeout: 1 });
    expect(summary.byTier.fast.calls).toBe(1);
    expect(summary.byTier.hero.fallbackCount).toBe(1);
    expect(summary.bySource.computer_worker.errorRate).toBe(1);
  });

  test('guards non-finite and negative latencyMs in byTier and bySource summaries', () => {
    const summary = summarizeLlmTelemetry([
      {
        source: 'convex',
        tier: 'fast',
        model: 'm1',
        latencyMs: Number.NaN,
        fallbackUsed: false,
        ok: true,
        createdAt: 1000,
      },
      {
        source: 'convex',
        tier: 'fast',
        model: 'm1',
        latencyMs: Number.POSITIVE_INFINITY,
        fallbackUsed: false,
        ok: true,
        createdAt: 1001,
      },
      {
        source: 'convex',
        tier: 'fast',
        model: 'm1',
        latencyMs: 50,
        fallbackUsed: false,
        ok: true,
        createdAt: 1002,
      },
      {
        source: 'computer_worker',
        tier: 'bridge',
        model: 'm2',
        latencyMs: Number.NaN,
        fallbackUsed: false,
        ok: false,
        errorKind: 'network',
        createdAt: 1003,
      },
    ]);

    expect(Number.isFinite(summary.byTier.fast.p50LatencyMs)).toBe(true);
    expect(Number.isFinite(summary.byTier.fast.p95LatencyMs)).toBe(true);
    expect(summary.byTier.fast.p50LatencyMs).toBe(50);
    expect(summary.byTier.fast.p95LatencyMs).toBe(50);
    expect(Number.isFinite(summary.bySource.convex.p50LatencyMs)).toBe(true);
    expect(Number.isFinite(summary.bySource.convex.p95LatencyMs)).toBe(true);
    expect(summary.bySource.convex.p50LatencyMs).toBe(50);

    expect(Number.isFinite(summary.byTier.bridge.p50LatencyMs)).toBe(true);
    expect(Number.isFinite(summary.byTier.bridge.p95LatencyMs)).toBe(true);
    expect(summary.byTier.bridge.p50LatencyMs).toBe(0);
    expect(summary.bySource.computer_worker.p50LatencyMs).toBe(0);
    expect(summary.bySource.computer_worker.p95LatencyMs).toBe(0);
  });
});

describe('llmTelemetry handlers', () => {
  test('records valid telemetry and queries windowed summaries with source filter', async () => {
    const db = new FakeTelemetryDb();
    const now = 1_760_000_000_000;

    const bad = await llmTelemetryHandlers.recordTelemetry(db as any, {
      source: 'bad',
      tier: 'fast',
      model: 'm',
      latencyMs: 10,
      fallbackUsed: false,
      ok: true,
    });
    expect(bad.ok).toBe(false);

    await llmTelemetryHandlers.recordTelemetry(
      db as any,
      {
        source: 'convex',
        tier: 'fast',
        model: DEFAULT_LIVE_LLM_MODEL,
        latencyMs: 140,
        fallbackUsed: false,
        ok: true,
        channelNumber: 110,
      },
      now - 2_000,
    );
    await llmTelemetryHandlers.recordTelemetry(
      db as any,
      {
        source: 'computer_worker',
        tier: 'bridge',
        model: DEFAULT_LIVE_LLM_MODEL,
        latencyMs: 520,
        fallbackUsed: true,
        ok: true,
        channelNumber: 111,
      },
      now - 1_000,
    );

    const all = await llmTelemetryHandlers.getSummary(db as any, {
      windowMs: 60_000,
      nowMs: now,
    });
    expect(all.totalCalls).toBe(2);
    expect(all.p50LatencyMs).toBe(140);
    expect(all.p95LatencyMs).toBe(520);

    const workerOnly = await llmTelemetryHandlers.getSummary(db as any, {
      windowMs: 60_000,
      source: 'computer_worker',
      nowMs: now,
    });
    expect(workerOnly.totalCalls).toBe(1);
    expect(workerOnly.fallbackCount).toBe(1);
  });
});

describe('llm.ts & tinyLlm.ts instrumentation', () => {
  const origEnv = {
    LLM_API_URL: process.env.LLM_API_URL,
    LLM_MODEL: process.env.LLM_MODEL,
    FAST_LLM_API_URL: process.env.FAST_LLM_API_URL,
    FAST_LLM_MODEL: process.env.FAST_LLM_MODEL,
  };
  const origFetch = globalThis.fetch;

  afterEach(() => {
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    globalThis.fetch = origFetch;
  });

  test('defaults live model to RadixArk/Qwen3.8-Flash-Next-NVFP4 and emits X-Spark-Priority', async () => {
    expect(DEFAULT_LIVE_LLM_MODEL).toBe('RadixArk/Qwen3.8-Flash-Next-NVFP4');
    expect(TINY_MODEL_DEFAULT).toBe('RadixArk/Qwen3.8-Flash-Next-NVFP4');

    process.env.LLM_API_URL = 'http://127.0.0.1:18888/v1';
    delete process.env.LLM_MODEL;
    delete process.env.FAST_LLM_API_URL;
    expect(llmConfigured('hero')).toBe(true);

    const headersSeen: Record<string, string>[] = [];
    const bodiesSeen: any[] = [];
    globalThis.fetch = (async (_url: any, init: any) => {
      headersSeen.push(init.headers);
      bodiesSeen.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'hello carolinas' } }] }),
        { status: 200 },
      );
    }) as any;

    const events: any[] = [];
    const res = await chat([{ role: 'user', content: 'hi' }], 64, 0.7, 'hero', 'batch', {
      channelNumber: 110,
      operation: 'unit_test',
      record: (e) => {
        events.push(e);
      },
    });
    expect(res.text).toBe('hello carolinas');
    expect(res.model).toBe('RadixArk/Qwen3.8-Flash-Next-NVFP4');
    expect(headersSeen[0]['X-Spark-Priority']).toBe('batch');
    expect(bodiesSeen[0].model).toBe('RadixArk/Qwen3.8-Flash-Next-NVFP4');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      source: 'convex',
      tier: 'hero',
      model: 'RadixArk/Qwen3.8-Flash-Next-NVFP4',
      fallbackUsed: false,
      ok: true,
      channelNumber: 110,
      operation: 'unit_test',
    });
  });

  test('records fast->hero fallback, failures, and survives telemetry recorder errors', async () => {
    process.env.FAST_LLM_API_URL = 'http://127.0.0.1:18082/v1';
    process.env.FAST_LLM_MODEL = 'fast-qwen';
    process.env.LLM_API_URL = 'http://127.0.0.1:18888/v1';
    process.env.LLM_MODEL = DEFAULT_LIVE_LLM_MODEL;

    // 1. Fast fails -> hero succeeds -> fallbackUsed: true
    let callIdx = 0;
    globalThis.fetch = (async () => {
      callIdx++;
      if (callIdx === 1) return new Response('overloaded', { status: 503 });
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'hero fallback reply' } }] }),
        { status: 200 },
      );
    }) as any;

    const events: any[] = [];
    const res = await chat([{ role: 'user', content: 'hi' }], 64, 0.7, 'fast', 'batch', {
      record: (e) => {
        events.push(e);
      },
    });
    expect(res.text).toBe('hero fallback reply');
    expect(events[0]).toMatchObject({
      tier: 'hero',
      fallbackUsed: true,
      ok: true,
      model: DEFAULT_LIVE_LLM_MODEL,
    });

    // 2. Both fast & hero fail -> records errorKind and still throws original error
    globalThis.fetch = (async () => new Response('down', { status: 503 })) as any;
    const errEvents: any[] = [];
    await expectThrowsMatch(
      chat([{ role: 'user', content: 'hi' }], 64, 0.7, 'fast', 'batch', {
        record: (e) => {
          errEvents.push(e);
        },
      }),
      /LLM HTTP 503/,
    );
    expect(errEvents[0]).toMatchObject({
      tier: 'hero',
      fallbackUsed: true,
      ok: false,
      errorKind: 'http_5xx',
    });

    // 3. Telemetry recorder throwing does not fail chat() or callLlm()
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: 'tiny ok' } }], model: 'fast-qwen' }),
        { status: 200 },
      )) as any;

    const tinyRes = await callLlm([{ role: 'user', content: 'hi' }], {
      maxTokens: 32,
      temperature: 0.7,
      tier: 'fast',
      telemetry: {
        record: () => {
          throw new Error('telemetry db down');
        },
      },
    });
    expect(tinyRes.text).toBe('tiny ok');
  });
});
