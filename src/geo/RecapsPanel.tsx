import { useAction, useQuery } from 'convex/react';
import { useEffect, useRef, useState } from 'react';
import { api } from '../../convex/_generated/api';
import { formatCh, type HubSummary } from './types';

type RecapRow = {
  hubSlug: string;
  hubName: string;
  title: string;
  description: string;
  createdAt: number;
};

/**
 * C4 — Season recaps overlay: one LLM-composed "last 7 days in {town}" card per
 * hub, generated lazily (≤ 3 auto per page load; the rest behind a button) and
 * cached in the backend for a week. Every resident name in a recap is a real
 * resident — the backend validates and falls back to a template otherwise.
 */
export default function RecapsPanel({
  hubs,
  onClose,
  onTuneChannel,
}: {
  hubs: HubSummary[];
  onClose: () => void;
  onTuneChannel: (ch: number) => void;
}) {
  const recapsQ = useQuery(api.geo.recaps.latest);
  const ensure = useAction(api.geo.recaps.ensure);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const attemptedRef = useRef<Set<string>>(new Set());
  const autoBudgetRef = useRef(3);
  const busyRef = useRef<Record<string, boolean>>({});

  const recaps: RecapRow[] = recapsQ ?? [];
  const bySlug = new Map(recaps.map((r) => [r.hubSlug, r]));

  const generate = (slug: string) => {
    if (busyRef.current[slug]) return;
    busyRef.current[slug] = true;
    setBusy({ ...busyRef.current });
    ensure({ slug })
      .catch(() => undefined)
      .finally(() => {
        delete busyRef.current[slug];
        setBusy({ ...busyRef.current });
      });
  };

  // Staggered auto-generation for the first hubs still missing a fresh recap.
  useEffect(() => {
    if (!recapsQ || !hubs.length) return;
    const missing = hubs.filter((h) => !bySlug.has(h.slug) && !attemptedRef.current.has(h.slug));
    if (!missing.length || autoBudgetRef.current <= 0) return;
    const timers: number[] = [];
    for (const [i, h] of missing.slice(0, autoBudgetRef.current).entries()) {
      attemptedRef.current.add(h.slug);
      autoBudgetRef.current -= 1;
      timers.push(
        window.setTimeout(() => generate(h.slug), 900 * (i + 1)),
      );
    }
    return () => timers.forEach((t) => window.clearTimeout(t));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recapsQ, hubs.length]);

  const firstChannel = (h: HubSummary) => (h.order ?? 0) * 108 + 1;

  return (
    <div
      className="recaps-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="geo-panel recaps-modal">
        <div className="geo-rail-head recaps-head">
          <span>🎞️ TOWN RECAPS · last 7 days</span>
          <button className="geo-btn" style={{ padding: '4px 12px' }} onClick={onClose}>
            ✕ Close
          </button>
        </div>
        <div className="geo-kicker">new viewers start here — one card per town, refreshed weekly</div>
        <h2 className="geo-h2 serif" style={{ margin: '2px 0 14px' }}>
          Last 7 days across the Carolinas
        </h2>

        <div className="recaps-grid">
          {hubs.map((h) => {
            const recap = bySlug.get(h.slug);
            const isBusy = busy[h.slug];
            return (
              <div
                key={h.slug}
                style={{
                  border: '1px solid rgba(255,255,255,0.09)',
                  borderRadius: 12,
                  padding: '12px 14px',
                  background: 'rgba(255,255,255,0.03)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, justifyContent: 'space-between' }}>
                  <b className="serif" style={{ fontSize: 15 }}>{h.name}</b>
                  <span style={{ color: 'var(--muted)', fontSize: 11 }}>
                    {h.city}, {h.state}
                  </span>
                </div>
                {recap ? (
                  <>
                    <div style={{ color: '#d8ff3e', fontSize: 11, margin: '4px 0 6px', letterSpacing: 0.4 }}>
                      {recap.title}
                    </div>
                    <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5, color: '#e6e3dc' }}>{recap.description}</p>
                  </>
                ) : (
                  <p style={{ margin: '8px 0', fontSize: 12.5, color: 'var(--muted)' }}>
                    {isBusy ? 'Writing this week’s recap from the town’s real chats, posts and events…' : 'No recap yet for this town this week.'}
                  </p>
                )}
                <div style={{ display: 'flex', gap: 8, marginTop: 10, alignItems: 'center' }}>
                  <button className="geo-btn" style={{ padding: '3px 10px' }} onClick={() => onTuneChannel(firstChannel(h))}>
                    ▶ tune to {formatCh(firstChannel(h))}
                  </button>
                  {!recap && !isBusy ? (
                    <button className="geo-btn" style={{ padding: '3px 10px' }} onClick={() => generate(h.slug)}>
                      generate recap
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
          {!hubs.length ? <div className="geo-empty">Connecting to the towns…</div> : null}
        </div>
      </div>
    </div>
  );
}
