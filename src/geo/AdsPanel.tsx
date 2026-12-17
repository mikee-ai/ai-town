import { useCallback, useEffect, useMemo, useState } from 'react';
import { CAROLINAS_HUB_LOCATIONS } from '../../convex/geo/localFeedsLogic';
import { PLACEMENT_KINDS, PLACEMENT_LABEL, type PlacementKind } from '../../convex/ads/logic/pricing';
import './ads.css';

/**
 * Self-serve ads manager (`?mode=ads`). Talks to `/api/ads/*`, so the panel and a
 * curl script use the same path. The API key is shown once, kept in localStorage,
 * and sent only in the Authorization header.
 */

const KEY_STORAGE = 'aitown_ads_key';
const MICROS = 1_000_000;

type Stats = {
  name: string;
  apiKeyPrefix: string;
  balanceMicros: number;
  campaigns: {
    campaignId: string;
    name: string;
    status: string;
    objective: 'cpm' | 'cpc';
    bidMicros: number;
    spentMicros: number;
    totalBudgetMicros: number;
    dailyBudgetMicros: number;
    spentTodayMicros: number;
    impressions: number;
    clicks: number;
    headline: string | null;
    accentColor: string | null;
  }[];
};

const dollars = (micros: number): string => {
  if (!Number.isFinite(micros)) return '$0.00';
  if (micros > 0 && micros < 10_000) return `$${(micros / MICROS).toFixed(6).replace(/0+$/, '')}`;
  return `$${(micros / MICROS).toFixed(2)}`;
};
const toMicros = (value: string): number => Math.round((Number.parseFloat(value) || 0) * MICROS);

async function call<T>(path: string, body: Record<string, unknown>, key?: string): Promise<T> {
  const res = await fetch(`/api/ads/${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok || json.error) throw new Error(json.error ?? `request failed (${res.status})`);
  return json;
}

export default function AdsPanel() {
  const [apiKey, setApiKey] = useState<string>('');
  const [justMinted, setJustMinted] = useState<string | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [signupName, setSignupName] = useState('');
  const [signupEmail, setSignupEmail] = useState('');

  const [campaignName, setCampaignName] = useState('');
  const [objective, setObjective] = useState<'cpm' | 'cpc'>('cpm');
  const [bid, setBid] = useState('2.00');
  const [daily, setDaily] = useState('0.20');
  const [total, setTotal] = useState('2.00');
  const [days, setDays] = useState('7');
  const [hub, setHub] = useState('');
  const [placements, setPlacements] = useState<PlacementKind[]>(['venue_sign', 'ticker']);
  const [campaignId, setCampaignId] = useState<string | null>(null);

  const [headline, setHeadline] = useState('');
  const [body, setBody] = useState('');
  const [ctaLabel, setCtaLabel] = useState('Visit');
  const [ctaUrl, setCtaUrl] = useState('https://');
  const [accent, setAccent] = useState('#d8ff3e');
  const [productName, setProductName] = useState('');

  useEffect(() => {
    const stored = typeof window !== 'undefined' ? localStorage.getItem(KEY_STORAGE) : null;
    if (stored) setApiKey(stored);
  }, []);

  const refresh = useCallback(
    async (key: string) => {
      try {
        setStats(await call<Stats>('stats', {}, key));
        setError(null);
      } catch (err) {
        setStats(null);
        setError(err instanceof Error ? err.message : 'could not load stats');
      }
    },
    [],
  );

  useEffect(() => {
    if (apiKey) void refresh(apiKey);
  }, [apiKey, refresh]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'request failed');
    } finally {
      setBusy(false);
    }
  };

  const signup = () =>
    run(async () => {
      const res = await call<{ apiKey: string }>('signup', { name: signupName, email: signupEmail });
      localStorage.setItem(KEY_STORAGE, res.apiKey);
      setJustMinted(res.apiKey);
      setApiKey(res.apiKey);
    });

  const createCampaign = () =>
    run(async () => {
      const nowMs = Date.now();
      const res = await call<{ campaignId: string }>(
        'campaign',
        {
          name: campaignName,
          objective,
          bidMicros: toMicros(bid),
          dailyBudgetMicros: toMicros(daily),
          totalBudgetMicros: toMicros(total),
          startAtMs: nowMs,
          endAtMs: nowMs + Math.max(1, Number.parseInt(days, 10) || 7) * 86_400_000,
          hubSlugs: hub ? [hub] : [],
          placementKinds: placements,
        },
        apiKey,
      );
      setCampaignId(res.campaignId);
      await refresh(apiKey);
    });

  const createCreative = () =>
    run(async () => {
      if (!campaignId) throw new Error('create a campaign first');
      await call(
        'creative',
        { campaignId, headline, body, ctaLabel, ctaUrl, accentColor: accent, productName },
        apiKey,
      );
      await refresh(apiKey);
    });

  const setStatus = (id: string, status: 'active' | 'paused') =>
    run(async () => {
      await call('status', { campaignId: id, status }, apiKey);
      await refresh(apiKey);
    });

  const hubOptions = useMemo(
    () => CAROLINAS_HUB_LOCATIONS.map((h) => ({ slug: h.slug, label: `${h.city}, ${h.state}` })),
    [],
  );

  const togglePlacement = (kind: PlacementKind) =>
    setPlacements((cur) => (cur.includes(kind) ? cur.filter((k) => k !== kind) : [...cur, kind]));

  return (
    <div className="ads-wrap">
      <header className="ads-head">
        <h1>Run ads in AI Town</h1>
        <p>
          Your ad lives in the town: a sign on a real venue, a line on the network ticker, the TV
          bumper, or a product a resident actually uses. Priced in micro-dollars, so a day costs
          cents. Every placement is labelled <b>SPONSORED</b>.
        </p>
      </header>

      {error ? <div className="ads-error">{error}</div> : null}

      {!apiKey ? (
        <section className="ads-card">
          <h2>Create an advertiser account</h2>
          <p className="ads-note">You start with $5.00 of credit. No card, no payment provider.</p>
          <label>
            Business name
            <input value={signupName} onChange={(e) => setSignupName(e.target.value)} placeholder="Plant Street Coffee" />
          </label>
          <label>
            Email
            <input value={signupEmail} onChange={(e) => setSignupEmail(e.target.value)} placeholder="owner@example.com" />
          </label>
          <button className="ads-btn primary" disabled={busy} onClick={signup}>
            {busy ? 'Creating…' : 'Create account — $5 free'}
          </button>
        </section>
      ) : null}

      {justMinted ? (
        <section className="ads-card key-card">
          <h2>Save this API key</h2>
          <code>{justMinted}</code>
          <p className="ads-note">It is shown once. It is also stored in this browser.</p>
        </section>
      ) : null}

      {apiKey ? (
        <>
          <section className="ads-card">
            <h2>
              {stats ? stats.name : 'Your account'}{' '}
              {stats ? <span className="ads-pill">{stats.apiKeyPrefix}…</span> : null}
            </h2>
            <div className="ads-balance">
              <span>Balance</span>
              <strong>{stats ? dollars(stats.balanceMicros) : '—'}</strong>
            </div>
            <button
              className="ads-btn"
              onClick={() => {
                localStorage.removeItem(KEY_STORAGE);
                setApiKey('');
                setStats(null);
              }}
            >
              Sign out
            </button>
          </section>

          <section className="ads-card">
            <h2>Campaign</h2>
            <label>
              Campaign name
              <input value={campaignName} onChange={(e) => setCampaignName(e.target.value)} placeholder="March — coffee" />
            </label>
            <div className="ads-row">
              <label>
                Objective
                <select value={objective} onChange={(e) => setObjective(e.target.value as 'cpm' | 'cpc')}>
                  <option value="cpm">CPM — per thousand impressions</option>
                  <option value="cpc">CPC — per click</option>
                </select>
              </label>
              <label>
                Bid (USD per {objective === 'cpm' ? '1000 views' : 'click'})
                <input value={bid} onChange={(e) => setBid(e.target.value)} inputMode="decimal" />
              </label>
            </div>
            <div className="ads-row">
              <label>
                Daily budget (USD)
                <input value={daily} onChange={(e) => setDaily(e.target.value)} inputMode="decimal" />
              </label>
              <label>
                Total budget (USD)
                <input value={total} onChange={(e) => setTotal(e.target.value)} inputMode="decimal" />
              </label>
              <label>
                Days
                <input value={days} onChange={(e) => setDays(e.target.value)} inputMode="numeric" />
              </label>
            </div>
            <label>
              Town
              <select value={hub} onChange={(e) => setHub(e.target.value)}>
                <option value="">All 15 towns</option>
                {hubOptions.map((h) => (
                  <option key={h.slug} value={h.slug}>
                    {h.label}
                  </option>
                ))}
              </select>
            </label>
            <fieldset className="ads-placements">
              <legend>Where it can appear</legend>
              {PLACEMENT_KINDS.map((kind) => (
                <label key={kind} className="ads-chip">
                  <input
                    type="checkbox"
                    checked={placements.includes(kind)}
                    onChange={() => togglePlacement(kind)}
                  />
                  {PLACEMENT_LABEL[kind]}
                </label>
              ))}
            </fieldset>
            <button className="ads-btn primary" disabled={busy} onClick={createCampaign}>
              {busy ? 'Saving…' : 'Create campaign'}
            </button>
          </section>

          <section className="ads-card">
            <h2>Creative</h2>
            {campaignId ? <p className="ads-note">Attaching to campaign {campaignId.slice(0, 12)}…</p> : null}
            <label>
              Headline (60 chars)
              <input value={headline} maxLength={60} onChange={(e) => setHeadline(e.target.value)} placeholder="Coffee that knows your name" />
            </label>
            <label>
              Body (140 chars)
              <input value={body} maxLength={140} onChange={(e) => setBody(e.target.value)} placeholder="Small-batch roast on Plant Street. Open at 6." />
            </label>
            <div className="ads-row">
              <label>
                Button
                <input value={ctaLabel} maxLength={20} onChange={(e) => setCtaLabel(e.target.value)} />
              </label>
              <label>
                Link (https only)
                <input value={ctaUrl} onChange={(e) => setCtaUrl(e.target.value)} />
              </label>
              <label>
                Accent
                <input type="color" value={accent} onChange={(e) => setAccent(e.target.value)} />
              </label>
            </div>
            <label>
              Product residents may use (optional)
              <input value={productName} onChange={(e) => setProductName(e.target.value)} placeholder="Plant Street cold brew" />
            </label>
            <button className="ads-btn primary" disabled={busy || !campaignId} onClick={createCreative}>
              {busy ? 'Saving…' : 'Create creative'}
            </button>
          </section>

          <section className="ads-card">
            <h2>Campaigns</h2>
            {!stats || !stats.campaigns.length ? (
              <p className="ads-note">No campaigns yet.</p>
            ) : (
              <table className="ads-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Status</th>
                    <th>Spend</th>
                    <th>Today</th>
                    <th>Views</th>
                    <th>Clicks</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {stats.campaigns.map((c) => (
                    <tr key={c.campaignId}>
                      <td>
                        {c.name}
                        {c.headline ? <span className="ads-sub">{c.headline}</span> : null}
                      </td>
                      <td>{c.status}</td>
                      <td>
                        {dollars(c.spentMicros)} / {dollars(c.totalBudgetMicros)}
                      </td>
                      <td>
                        {dollars(c.spentTodayMicros)} / {dollars(c.dailyBudgetMicros)}
                      </td>
                      <td>{c.impressions}</td>
                      <td>{c.clicks}</td>
                      <td>
                        <button
                          className="ads-btn small"
                          disabled={busy}
                          onClick={() => setStatus(c.campaignId, c.status === 'active' ? 'paused' : 'active')}
                        >
                          {c.status === 'active' ? 'Pause' : 'Activate'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
