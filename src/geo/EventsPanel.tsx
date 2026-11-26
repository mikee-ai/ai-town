/**
 * CS4 — "What's happening today": the viewer-facing mission ledger.
 *
 * Self-fetching: queries `api.geo.eventsLedger.today` for the hub and renders
 * today's World Director storyline beats in town time — `6:30 PM · Fish Fry at
 * Waterfront Park · LIVE · 12 residents` — each live row clickable to tune to the
 * venue's channel. Storyline progress shows `day 2 of 3`; skipped (e.g.
 * rained-out) beats show struck-through. Poll rows show real vote counts and a
 * "producer decision" tag when the winning option was applied as a nudge.
 * Nothing is fabricated: every row is a real geoStorylines/geoPolls row.
 * Empty state is the calm canon line ("nothing scheduled — the fish fry is
 * Friday"). Mount: `<EventsPanel hubSlug={hub.slug} onWatchChannel={...} />`
 * inside TownPanel.
 */

import { useQuery } from 'convex/react';
import { api } from '../../convex/_generated/api';

type BeatRow = {
  storylineId: string;
  storylineTitle: string;
  storylineKind: string;
  beatTitle: string;
  venue: string;
  status: string;
  isLive: boolean;
  dueTime: string;
  day: number;
  totalDays: number;
  attendance: number;
  channelNumber: number | null;
};

type PollRow = {
  pollId: string;
  question: string;
  totalVotes: number;
  topOption: string | null;
  winningOption: string | null;
  producerDecision: boolean;
  decided: boolean;
  open: boolean;
};

export default function EventsPanel({
  hubSlug,
  onWatchChannel,
}: {
  hubSlug: string;
  onWatchChannel?: (ch: number) => void;
}) {
  const ledger = useQuery(api.geo.eventsLedger.today, { hubSlug });

  if (ledger === undefined) {
    return (
      <div
        style={{
          border: '1px solid rgba(216,255,62,0.18)',
          background: 'rgba(20,24,29,0.65)',
          borderRadius: 10,
          padding: '10px 12px',
          marginTop: 10,
          color: 'rgba(242,237,226,0.4)',
          fontSize: 11,
        }}
      >
        📺 loading what&apos;s happening…
      </div>
    );
  }

  const upcoming = (ledger?.beats ?? []).filter(
    (b: BeatRow) => b.isLive || b.status !== 'due',
  );

  const openPolls = (ledger?.polls ?? []).filter(
    (p: PollRow) => p.open || p.decided || p.producerDecision,
  );

  const onRow = (b: BeatRow) => {
    if (b.channelNumber && onWatchChannel) onWatchChannel(b.channelNumber);
  };

  return (
    <div
      style={{
        border: '1px solid rgba(216,255,62,0.28)',
        background: 'rgba(20,24,29,0.65)',
        borderRadius: 10,
        padding: '10px 12px',
        marginTop: 10,
      }}
    >
      <div className="geo-kicker" style={{ color: '#d8ff3e' }}>
        📺 WHAT&apos;S HAPPENING TODAY
      </div>

      {upcoming.length === 0 && openPolls.length === 0 ? (
        <div style={{ color: 'rgba(242,237,226,0.55)', fontSize: 11, marginTop: 6 }}>
          Nothing scheduled — the fish fry is Friday.
        </div>
      ) : null}

      {upcoming.map((b: BeatRow, i: number) => {
        const clickable = Boolean(b.channelNumber && onWatchChannel);
        const skipped = b.status === 'skipped';
        return (
          <div
            key={`${b.storylineId}:${i}`}
            onClick={() => onRow(b)}
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'baseline',
              gap: 8,
              padding: '5px 0',
              borderBottom: '1px solid rgba(255,255,255,0.06)',
              fontSize: 12,
              color: '#f2ede2',
              cursor: clickable ? 'pointer' : 'default',
              opacity: skipped ? 0.55 : 1,
            }}
            title={clickable ? `Tune to channel ${b.channelNumber}` : undefined}
          >
            <span
              style={{
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                textDecoration: skipped ? 'line-through' : undefined,
              }}
            >
              <span style={{ fontFamily: 'ui-monospace, monospace', color: 'rgba(216,255,62,0.85)' }}>
                {b.dueTime}
              </span>{' '}
              {b.beatTitle}
              {b.venue ? <> · {b.venue}</> : null}
            </span>
            <span
              style={{
                flexShrink: 0,
                fontFamily: 'ui-monospace, monospace',
                fontSize: 10,
                color: b.isLive ? '#ff5f57' : 'rgba(242,237,226,0.45)',
              }}
            >
              {b.isLive ? (
                <>● LIVE{b.attendance > 0 ? ` · ${b.attendance} residents` : ''}</>
              ) : skipped ? (
                <>off</>
              ) : (
                `day ${b.day} of ${b.totalDays}`
              )}
            </span>
          </div>
        );
      })}


      {openPolls.map((p: PollRow) => (
        <div key={p.pollId} style={{ borderTop: '1px solid rgba(255,255,255,0.06)', padding: '5px 0' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12, color: '#f2ede2' }}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              🗳️ {p.question}
            </span>
            <span
              style={{
                flexShrink: 0,
                fontFamily: 'ui-monospace, monospace',
                fontSize: 10,
                color: 'rgba(216,255,62,0.85)',
              }}
            >
              {p.totalVotes} {p.totalVotes === 1 ? 'vote' : 'votes'}
              {p.producerDecision ? ' · producer decision' : ''}
            </span>
          </div>
          {p.decided && p.winningOption ? (
            <div style={{ fontSize: 10, color: 'rgba(242,237,226,0.5)', marginTop: 2 }}>
              decided: {p.winningOption}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

