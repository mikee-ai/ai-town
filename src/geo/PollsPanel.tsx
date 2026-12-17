/**
 * D3 — Town polls (viewer-facing poll card).
 *
 * Self-fetching: queries `api.geo.polls.activePoll` for the hub and votes via
 * `api.geo.polls.votePoll` (1 vote per session per poll, enforced server-side).
 * Nothing is fabricated: questions/options are real rows; results are real tallies.
 * Mount: `<PollsPanel hubSlug={hub.slug} />` inside TownPanel.
 */

import { useQuery, useMutation } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { viewerSessionId } from './episodeFallback';
import { useMemo } from 'react';

type PollOption = { text: string; votes: number };

function fmtRemaining(msLeft: number): string {
  if (msLeft <= 0) return 'closed';
  const mins = Math.max(1, Math.round(msLeft / 60000));
  if (mins < 60) return `closes in ${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `closes in ${hrs}h ${mins % 60}m`;
  return `closes in ${Math.floor(hrs / 24)}d ${hrs % 24}h`;
}

export default function PollsPanel({ hubSlug }: { hubSlug: string }) {
  const sessionId = useMemo(() => viewerSessionId(), []);
  const poll = useQuery(api.geo.polls.activePoll, { hubSlug, sessionId });
  const vote = useMutation(api.geo.polls.votePoll);

  if (poll === undefined) {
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
        🗳️ loading town poll…
      </div>
    );
  }
  if (poll === null) return null;

  const now = Date.now();
  const expired = now >= poll.activeUntil || Boolean(poll.winningIdx != null && poll.winningIdx >= 0);
  const voted = typeof poll.myVote === 'number' && poll.myVote >= 0;
  const showResults = voted || expired;
  const total = poll.options.reduce((s, o) => s + o.votes, 0);

  const onVote = (optionIdx: number) => {
    if (showResults) return;
    vote({ pollId: poll._id, optionIdx, sessionId }).catch(() => {});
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
      <div className="geo-kicker" style={{ color: '#e9b949' }}>
        🗳️ TOWN POLL {expired ? '· RESULTS' : '· OPEN'}
      </div>
      <div style={{ color: '#f2ede2', fontSize: 13, fontWeight: 700, margin: '4px 0 8px' }}>
        {poll.question}
      </div>

      {!expired && (
        <div style={{ color: 'rgba(242,237,226,0.55)', fontSize: 10, marginBottom: 6 }}>
          {fmtRemaining(poll.activeUntil - now)}
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {poll.options.map((opt: PollOption, oi: number) => {
          const pct = total > 0 ? Math.round((opt.votes / total) * 100) : 0;
          const mine = poll.myVote === oi;
          const winner = poll.winningIdx === oi && expired;
          return (
            <div key={oi} style={{ position: 'relative' }}>
              {showResults && (
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    width: `${pct}%`,
                    background: mine ? 'rgba(216,255,62,0.22)' : 'rgba(91,192,235,0.16)',
                    borderRadius: 6,
                    transition: 'width 400ms ease',
                  }}
                />
              )}
              <div
                style={{
                  position: 'relative',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 8,
                  border: mine || winner ? '1px solid rgba(216,255,62,0.6)' : '1px solid rgba(255,255,255,0.12)',
                  borderRadius: 6,
                  padding: '6px 10px',
                  fontSize: 12,
                  color: '#f2ede2',
                  cursor: showResults ? 'default' : 'pointer',
                  background: showResults ? 'transparent' : 'rgba(255,255,255,0.03)',
                }}
                onClick={() => onVote(oi)}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {winner ? '🏆 ' : mine ? '✓ ' : ''}
                  {opt.text}
                </span>
                <span style={{ color: 'rgba(216,255,62,0.85)', fontFamily: 'ui-monospace, monospace', fontSize: 11 }}>
                  {showResults ? `${pct}% · ${opt.votes}` : 'vote'}
                </span>
              </div>
            </div>
          );
        })}
      </div>

      <div style={{ color: 'rgba(242,237,226,0.45)', fontSize: 10, marginTop: 6 }}>
        {total} {total === 1 ? 'vote' : 'votes'} · one vote per viewer
      </div>
    </div>
  );
}
