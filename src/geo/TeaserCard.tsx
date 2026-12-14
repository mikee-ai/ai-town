import { useQuery } from 'convex/react';
import { api } from '../../convex/_generated/api';

type DayPlan = {
  day: number;
  label: string;
  short: string;
  stops: { placeName: string; kind: string; activity: string; arrive: string }[];
};

type Teaser = {
  channelNumber: number;
  name: string;
  showTitle: string;
  hubName: string;
  role: string;
  currentGoal: string | null;
  dayPlans: DayPlan[];
  events: { title: string; description: string; kind: string; placeName: string | null }[];
  episode: { day: number; title: string; subtitle: string | null } | null;
};

const KIND_ICON: Record<string, string> = {
  cafe: '☕', bakery: '🥐', restaurant: '🍽️', bar: '🍸', library: '📚', bookstore: '📚',
  gym: '🏋️', park: '🌳', market: '🧺', grocery: '🛒', shop: '🛍️', office: '💼',
  church: '⛪', school: '🏫', museum: '🖼️', hotel: '🏨', health: '💊', community: '🏛️',
  attraction: '📸', culture: '🎭', home: '🏠',
};

/**
 * C3 — "Next week on…" teaser card for the Dossier tab.
 * Composed from the resident's REAL upcoming schedule, unresolved town events,
 * current goal and latest episode title — deterministic, no LLM, no fabrication.
 */
export default function TeaserCard({ channelNumber }: { channelNumber: number }) {
  const teaser = useQuery(api.geo.teaser.nextWeek, { channelNumber }) as Teaser | null | undefined;

  if (teaser === undefined) {
    return (
      <div style={{ border: '1px solid rgba(255,255,255,0.09)', borderRadius: 10, padding: '10px 12px', marginTop: 10 }}>
        <div className="geo-kicker">next week on · loading…</div>
      </div>
    );
  }
  if (teaser === null) return null;

  const { name, showTitle, dayPlans, events, currentGoal } = teaser;
  const highlights = dayPlans
    .map((d) => (d.stops.length ? { ...d, stop: d.stops[0] } : null))
    .filter(Boolean)
    .slice(0, 3) as ({ day: number; label: string; short: string; stop: DayPlan['stops'][number] } | null)[];

  return (
    <div
      style={{
        border: '1px solid rgba(216,255,62,0.28)',
        borderRadius: 10,
        padding: '10px 12px 12px',
        marginTop: 10,
        background: 'rgba(216,255,62,0.05)',
      }}
    >
      <div className="geo-kicker" style={{ color: '#d8ff3e' }}>
        📺 next week on {showTitle || name}
      </div>
      {highlights.map((h) =>
        h ? (
          <div key={h.day} style={{ fontSize: 12.5, lineHeight: 1.5, marginTop: 4 }}>
            <b>{h.label}</b> · {KIND_ICON[h.stop.kind] ?? '📍'} {h.stop.placeName}
            {h.stop.activity ? <span style={{ color: 'var(--muted)' }}> — {h.stop.activity.toLowerCase()}</span> : null}
          </div>
        ) : null,
      )}
      {events.length ? (
        <div style={{ fontSize: 12.5, lineHeight: 1.5, marginTop: 6 }}>
          <span style={{ color: '#e9b949' }}>⚡</span> Still unfolding: <b>{events[0].title}</b>
          {events[0].placeName ? ` at ${events[0].placeName}` : ''} in {teaser.hubName}.
        </div>
      ) : null}
      {currentGoal ? (
        <div style={{ fontSize: 12.5, lineHeight: 1.5, marginTop: 4, color: 'var(--muted)' }}>
          …and {name.split(' ')[0]} is still chasing: “{currentGoal.slice(0, 110)}”
        </div>
      ) : null}
    </div>
  );
}
