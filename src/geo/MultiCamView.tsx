import { useMutation, useQuery } from 'convex/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../convex/_generated/api';
import { dayOf, effectiveVitals, minuteOfDay, statusAt } from '../../convex/geo/geometry';
import { fallbackEpisodeTitle } from './episodeFallback';
import FaceImage from './FaceImage';
import { formatCh, type ChannelEntry, type HubSummary } from './types';

type Preset = 'active' | 'talking' | 'walking' | 'night' | 'pinned' | 'town';

type Props = {
  channels: ChannelEntry[];
  hubs: HubSummary[];
  minute: number;
  pinnedChannels: number[];
  activeKeys: Set<string>;
  /** H6: opts.cam lets a reaction tile tune straight into the Close camera. */
  onTuneChannel: (ch: number, opts?: { cam?: 'close' }) => void;
  onTogglePin: (ch: number) => void;
};

export default function MultiCamView({
  channels,
  hubs,
  minute,
  pinnedChannels,
  activeKeys,
  onTuneChannel,
  onTogglePin,
}: Props) {
  const tuneInBatch = useMutation(api.geo.life.tuneInBatch);
  const [preset, setPreset] = useState<Preset>('active');
  const [townSlug, setTownSlug] = useState<string>('asheville');
  const [gridCount, setGridCount] = useState<4 | 6>(6);
  const [shuffleSeed, setShuffleSeed] = useState(0);

  // Quantize pool selection bucket to 1-minute intervals for realtime updates without query thrash.
  const bucket = Math.floor(minute);
  const bucketNowMin = minuteOfDay(bucket);
  const bucketDay = dayOf(bucket);

  const selectedChannels = useMemo(() => {
    if (!channels.length) {
      // Immediate fallback before the 1,620-channel directory finishes loading so Multi-Cam renders right away.
      const seed = pinnedChannels.length ? pinnedChannels : [1, 115, 442, 881, 204, 612];
      return seed.slice(0, gridCount);
    }
    let pool: ChannelEntry[] = [];

    if (preset === 'pinned') {
      const byCh = new Map(channels.map((c) => [c.channelNumber, c]));
      pool = pinnedChannels.map((n) => byCh.get(n)).filter(Boolean) as ChannelEntry[];
      if (!pool.length) pool = channels.slice(0, gridCount);
    } else if (preset === 'town') {
      pool = channels.filter((c) => c.hubSlug === townSlug);
    } else if (preset === 'talking') {
      pool = channels.filter((c) => activeKeys.has(`${c.hubSlug}:${c.idx}`));
    } else if (preset === 'walking') {
      pool = channels.filter((c) => statusAt(c as never, bucketNowMin, bucketDay).state === 'walking');
    } else if (preset === 'night') {
      pool = channels.filter((c) => c.archetype === 'evening_service');
    } else {
      const out = channels.filter(
        (c) => activeKeys.has(`${c.hubSlug}:${c.idx}`) || statusAt(c as never, bucketNowMin, bucketDay).state !== 'home',
      );
      pool = out.length >= gridCount ? out : channels;
    }

    if (!pool.length) pool = channels;

    const picked: ChannelEntry[] = [];
    const usedHubs = new Set<string>();
    const stride = Math.max(1, Math.floor(pool.length / gridCount));
    for (let i = 0; i < pool.length && picked.length < gridCount; i++) {
      const candidate = pool[(i * stride + shuffleSeed * 7) % pool.length];
      if (!candidate) continue;
      if (picked.some((p) => p.channelNumber === candidate.channelNumber)) continue;
      if (preset !== 'town' && usedHubs.has(candidate.hubSlug) && pool.length > gridCount * 2) continue;
      usedHubs.add(candidate.hubSlug);
      picked.push(candidate);
    }
    for (const c of pool) {
      if (picked.length >= gridCount) break;
      if (!picked.some((p) => p.channelNumber === c.channelNumber)) picked.push(c);
    }
    return picked.map((p) => p.channelNumber);
  }, [channels, preset, townSlug, gridCount, shuffleSeed, pinnedChannels, activeKeys, bucketNowMin, bucketDay]);

  const monitorsRaw = useQuery(
    api.geo.queries.multiCam,
    selectedChannels.length ? { channels: selectedChannels } : 'skip',
  );
  const mcCacheKey = `aitown_mc_v1_${gridCount}`;
  const cachedMonitors = useMemo(() => {
    if (typeof sessionStorage === 'undefined') return undefined;
    try {
      const raw = sessionStorage.getItem(mcCacheKey);
      return raw ? (JSON.parse(raw) as NonNullable<typeof monitorsRaw>) : undefined;
    } catch {
      return undefined;
    }
  }, [mcCacheKey]);
  useEffect(() => {
    if (!monitorsRaw?.length || typeof sessionStorage === 'undefined') return;
    try {
      sessionStorage.setItem(mcCacheKey, JSON.stringify(monitorsRaw));
    } catch {
      /* ignore quota */
    }
  }, [mcCacheKey, monitorsRaw]);
  const lastMonitorsRef = useRef(monitorsRaw);
  if (monitorsRaw && monitorsRaw.length) lastMonitorsRef.current = monitorsRaw;
  const monitors = monitorsRaw ?? lastMonitorsRef.current ?? cachedMonitors ?? [];

  // 350ms cross-dissolve when the active Multi-Cam feed set swaps (Story A5).
  type MonitorList = NonNullable<typeof monitorsRaw>;
  const [outgoingMonitors, setOutgoingMonitors] = useState<{
    seq: number;
    cols: 4 | 6;
    items: MonitorList;
  } | null>(null);
  const [dissolveSeq, setDissolveSeq] = useState(0);
  const [focusedCh, setFocusedCh] = useState<number | null>(null);
  const prevFeedSigRef = useRef<string>('');

  const selectedKey = selectedChannels.join(',');
  const feedSig = `${gridCount}:${selectedKey}`;

  useEffect(() => {
    if (!monitors.length) return;
    if (prevFeedSigRef.current && prevFeedSigRef.current !== feedSig) {
      const prevItems = lastMonitorsRef.current;
      if (prevItems && prevItems.length) {
        setDissolveSeq((s) => {
          const nextSeq = s + 1;
          setOutgoingMonitors({ seq: nextSeq, cols: gridCount, items: prevItems });
          return nextSeq;
        });
        const tid = window.setTimeout(() => setOutgoingMonitors(null), 360);
        prevFeedSigRef.current = feedSig;
        return () => window.clearTimeout(tid);
      }
    }
    prevFeedSigRef.current = feedSig;
  }, [feedSig, gridCount, monitors.length]);

  useEffect(() => {
    if (!selectedChannels.length) return;
    tuneInBatch({ channels: selectedChannels }).catch(() => {});
    const id = window.setInterval(() => {
      tuneInBatch({ channels: selectedChannels }).catch(() => {});
    }, 15_000);
    return () => window.clearInterval(id);
  }, [selectedKey, tuneInBatch]); // eslint-disable-line react-hooks/exhaustive-deps

  const nowMin = minuteOfDay(minute);
  const day = dayOf(minute);

  function renderMonitorGrid(items: MonitorList, cols: 4 | 6, interactive: boolean) {
    return (
      <div className={`mc-grid cols-${cols}`}>
        {items.map((mon) => {
          const r = mon.resident;
          const st = statusAt(r as never, nowMin, day);
          const v = effectiveVitals(r, st, nowMin, mon.weather, mon.state);
          const isPinned = pinnedChannels.includes(mon.channelNumber);
          const isFocused = focusedCh === mon.channelNumber;

          const locLine =
            st.state === 'at'
              ? `At ${st.placeName}`
              : st.state === 'walking'
                ? `Walking → ${st.toName} (${Math.max(1, Math.round(st.etaMinutes))}m)`
                : `Home · ${r.homeName.split('·')[0]}`;

          const lastLine = mon.latestChat?.transcript?.[mon.latestChat.transcript.length - 1];
          // H6 reaction cut: the last chat turn came from the OTHER speaker — this
          // resident is the listener about to react. Mark the feed and tune it into Close.
          const isReaction =
            !!lastLine &&
            !!lastLine.speaker &&
            lastLine.speaker.trim().toLowerCase() !== r.name.trim().toLowerCase();
          const isLiveTalk =
            activeKeys.has(`${r.hubSlug}:${r.idx}`) ||
            Boolean(mon.latestChat?.createdAt && Date.now() - mon.latestChat.createdAt < 180_000);
          const coSpeaker =
            isReaction && lastLine?.speaker ? lastLine.speaker.split(' ')[0] : null;

          return (
            <div
              className={`mc-card${isFocused ? ' is-focused' : ''}${isReaction ? ' is-reaction' : ''}`}
              key={mon.channelNumber}
            >
              <div className="mc-card-head">
                <span className="mono mc-ch">{formatCh(mon.channelNumber)}</span>
                <span className="mc-hub">
                  {r.hubName}
                  {mon.weather ? ` · ${Math.round(mon.weather.tempF)}°F` : ''}
                </span>
                {isReaction ? (
                  <span
                    className="mc-livechat-pill is-reaction mono"
                    title="Live multi-resident conversation — click to watch live"
                  >
                    <span className="mc-livechat-dot" /> REACTION · LIVE CHAT
                  </span>
                ) : isLiveTalk ? (
                  <span
                    className="mc-livechat-pill mono"
                    title="Live multi-resident conversation active on this channel"
                  >
                    💬 LIVE CHAT
                  </span>
                ) : null}
                <span className="tv-mood-badge">{v.mood}</span>
                <button
                  type="button"
                  className="geo-btn"
                  style={{ padding: '2px 7px', fontSize: 11 }}
                  onClick={interactive ? () => onTogglePin(mon.channelNumber) : undefined}
                  disabled={!interactive}
                  title="Pin or unpin channel"
                >
                  {isPinned ? '★' : '☆'}
                </button>
              </div>

              <button
                type="button"
                className="mc-card-body"
                disabled={!interactive}
                onMouseEnter={interactive ? () => setFocusedCh(mon.channelNumber) : undefined}
                onMouseLeave={interactive ? () => setFocusedCh((cur) => (cur === mon.channelNumber ? null : cur)) : undefined}
                onClick={
                  interactive
                    ? () => {
                        setFocusedCh(mon.channelNumber);
                        onTuneChannel(mon.channelNumber);
                      }
                    : undefined
                }
              >
                <div className="mc-person">
                  <FaceImage
                    channelNumber={mon.channelNumber}
                    fallback={r.avatar}
                    color={r.color}
                    size={38}
                    style={{ borderRadius: '50%' }}
                  />
                  <div>
                    <div className="mc-name serif">{r.name}</div>
                    <div className="mc-role">
                      {r.age} · {r.role}
                    </div>
                  </div>
                </div>

                <div className="mc-scene-strip">
                  <span>
                    {st.state === 'walking'
                      ? '🚶'
                      : st.state === 'home'
                        ? v.mood.toLowerCase() === 'asleep'
                          ? '😴'
                          : '🏠'
                        : st.kind === 'cafe' || st.kind === 'bakery'
                          ? '☕'
                          : st.kind === 'bar'
                            ? '🍺'
                            : st.kind === 'restaurant'
                              ? '🍽️'
                              : st.kind === 'park'
                                ? '🌳'
                                : st.kind === 'office'
                                  ? '💻'
                                  : '📍'}
                  </span>
                  <span className="mc-scene-place">{locLine}</span>
                  <span className="mc-scene-live">POV</span>
                </div>

                <div className="mc-activity">
                  <span className="lbl">NOW:</span> {v.activity}
                </div>

                {st.state === 'walking' ? (
                  <div className="epg-card-progress" aria-label="Walk progress">
                    <div className="epg-card-progress-fill" style={{ width: `${Math.round(st.progress * 100)}%` }} />
                  </div>
                ) : null}

                {isReaction ? (
                  <div className="mc-reaction-badge">
                    ◉ REACTION · LIVE CHAT{coSpeaker ? ` w/ ${coSpeaker}` : ''}
                  </div>
                ) : null}

                <div className="mc-thought">“{v.thought}”</div>

                <div className="mc-goal-line" style={{ marginBottom: lastLine || mon.latestPost ? 4 : 0 }}>
                  <span className="mono">EPISODE:</span> S1·E{Math.max(1, day + 1)} — {fallbackEpisodeTitle(r.hubName, r, day)}
                </div>

                {lastLine ? (
                  <div className="mc-quote">
                    <b>{lastLine.speaker}:</b> {lastLine.text}
                  </div>
                ) : mon.latestPost ? (
                  <div className="mc-quote">
                    <b>{mon.latestPost.kind.toUpperCase()}:</b> {mon.latestPost.text}
                  </div>
                ) : null}

                <div className="mc-foot">
                  <span className="mono">
                    ENG {v.energy}% · SOC {v.social}%
                  </span>
                  <span className="mc-watch-cta">
                    Watch Fullscreen →
                  </span>
                </div>
              </button>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="mc-shell">
      <div className="mc-toolbar">
        <div className="mc-title">
          <span className="rec-dot" />
          <b>CONTROL ROOM</b>
          <span className="muted">Watch multiple Carolinas channels live at once</span>
        </div>

        <div className="mc-presets">
          {(
            [
              ['active', '🔥 Most Active'],
              ['talking', '💬 Recent Talkers'],
              ['walking', '🚶 Walking Now'],
              ['night', '🌙 Night Shift'],
              ['pinned', `★ Pinned (${pinnedChannels.length})`],
              ['town', '📍 By Town'],
            ] as [Preset, string][]
          ).map(([k, label]) => (
            <button
              key={k}
              className={`geo-btn${preset === k ? ' active' : ''}`}
              onClick={() => setPreset(k)}
            >
              {label}
            </button>
          ))}
          {preset === 'town' ? (
            <select
              className="mc-select"
              value={townSlug}
              onChange={(e) => setTownSlug(e.target.value)}
              aria-label="Filter town"
            >
              {hubs.map((h) => (
                <option key={h.slug} value={h.slug}>
                  {h.name}, {h.state}
                </option>
              ))}
            </select>
          ) : null}
        </div>

        <div className="mc-actions">
          <button
            className={`geo-btn${gridCount === 4 ? ' active' : ''}`}
            onClick={() => setGridCount(4)}
          >
            4-Up
          </button>
          <button
            className={`geo-btn${gridCount === 6 ? ' active' : ''}`}
            onClick={() => setGridCount(6)}
          >
            6-Up
          </button>
          <button className="geo-btn" onClick={() => setShuffleSeed((s) => s + 1)}>
            🔀 Rotate Feeds
          </button>
        </div>
      </div>

      {!monitors.length ? (
        <div className="tv-loading">
          <div className="tv-loading-card">
            <span className="dot" /> Loading {gridCount}-up monitor feeds…
          </div>
        </div>
      ) : (
        <div className="mc-stage-layers">
          {outgoingMonitors ? (
            <div key={`out-${outgoingMonitors.seq}`} className="mc-grid-layer outgoing" aria-hidden="true">
              {renderMonitorGrid(outgoingMonitors.items, outgoingMonitors.cols, false)}
            </div>
          ) : null}
          <div key={`in-${dissolveSeq}`} className={`mc-grid-layer${dissolveSeq > 0 ? ' incoming' : ''}`}>
            {renderMonitorGrid(monitors, gridCount, true)}
          </div>
        </div>
      )}
    </div>
  );
}
