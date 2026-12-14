import { formatTownTime, minuteOfDay } from '../../convex/geo/geometry';
import {
  formatCh,
  type ChannelEntry,
  type ChatTranscript,
  type FeedPost,
  type HubWeather,
  type LocalFeedItem,
  type TownEvent,
} from './types';

type Props = {
  chats: ChatTranscript[];
  posts: FeedPost[];
  events: TownEvent[];
  weather: HubWeather[];
  localFeeds?: LocalFeedItem[];
  channels: ChannelEntry[];
  onTuneChannel: (ch: number) => void;
  /** A paid line. Labelled SPONSORED so a viewer always knows it is an ad. */
  sponsor?: {
    headline: string;
    body: string;
    label: string;
    accentColor: string;
  } | null;
};

export default function NetworkTicker({
  chats,
  posts,
  events,
  weather,
  localFeeds = [],
  channels,
  onTuneChannel,
  sponsor = null,
}: Props) {
  const chByKey = new Map<string, number>();
  for (const c of channels) {
    chByKey.set(`${c.hubSlug}:${c.idx}`, c.channelNumber);
  }

  type Item = {
    id: string;
    tag: string;
    text: string;
    channel?: number;
    kind: 'chat' | 'post' | 'event' | 'wx' | 'feed' | 'ad';
  };
  const items: Item[] = [];

  // A sponsored line sits second, behind the lead storyline and ahead of the wire,
  // so it is seen but never mistaken for the town's own news.
  if (sponsor) {
    items.push({
      id: `ad-${sponsor.headline}`,
      tag: sponsor.label,
      text: sponsor.body ? `${sponsor.headline} — ${sponsor.body}` : sponsor.headline,
      kind: 'ad',
    });
  }

  // E1/E2 — World Director beats are real `townEvents` rows of kind 'storyline'. Lead the wire
  // with them so a festival day reads like programming, not like an alert feed.
  const storylineEvents = events.filter((e) => e.kind === 'storyline');
  const otherEvents = events.filter((e) => e.kind !== 'storyline');
  for (const e of [...storylineEvents.slice(0, 3), ...otherEvents.slice(0, 2)]) {
    const ch = chByKey.get(`${e.hubSlug}:0`);
    const isStory = e.kind === 'storyline';
    items.push({
      id: `ev-${e._id}`,
      tag: isStory ? `🎪 ${e.hubName} · STORYLINE` : `${e.hubName} ALERT`,
      text: `${e.title} — ${e.description}`,
      channel: ch,
      kind: 'event',
    });
  }

  for (const c of chats.slice(0, 6)) {
    const firstKey = c.agentKeys?.[0];
    const ch = firstKey ? chByKey.get(firstKey) : undefined;
    const line = c.transcript[0] ? `${c.transcript[0].speaker}: "${c.transcript[0].text}"` : `${c.names.join(' & ')} talking`;
    items.push({
      id: `ch-${c._id ?? c.simMinute}`,
      tag: `${c.hubName} · ${formatTownTime(minuteOfDay(c.simMinute))}`,
      text: `${line} (${c.placeName})`,
      channel: ch,
      kind: 'chat',
    });
  }

  for (const p of posts.slice(0, 8)) {
    items.push({
      id: `po-${p._id}`,
      tag: p.kind === 'sms' ? `TEXT · ${p.hubName}` : p.kind === 'diary' ? `DIARY · ${p.hubName}` : `PULSE · ${p.hubName}`,
      text: `${p.authorName}${p.targetName ? ` → ${p.targetName.split(' ')[0]}` : ''}: "${p.text}"`,
      channel: p.channelNumber,
      kind: 'post',
    });
  }

  for (const f of localFeeds.slice(0, 6)) {
    const ch = chByKey.get(`${f.hubSlug}:0`);
    const summaryText = f.summary && f.summary !== f.title ? ` — ${f.summary}` : '';
    items.push({
      id: `lf-${f._id ?? f.externalId}`,
      tag: `${f.source.toUpperCase()} · ${f.hubSlug.toUpperCase()}`,
      text: `${f.title}${summaryText}`,
      channel: ch,
      kind: 'feed',
    });
  }

  if (weather.length) {
    const sample = weather.slice(0, 5).map((w) => `${w.hubSlug.replace('-', ' ')} ${Math.round(w.tempF)}°F ${w.condition}`).join(' · ');
    items.push({
      id: 'wx-carolinas',
      tag: 'CAROLINAS WX',
      text: sample,
      kind: 'wx',
    });
  }

  if (!items.length) return null;

  // Duplicate list once for seamless infinite CSS marquee loop.
  const loop = [...items, ...items];

  return (
    <div className="tv-ticker" role="region" aria-label="Live Carolinas network ticker">
      <div className="tv-ticker-viewport">
        <div className="tv-ticker-track">
          {loop.map((it, i) => (
            <button
              key={`${it.id}-${i}`}
              type="button"
              className={`tv-ticker-item kind-${it.kind}`}
              onClick={() => {
                if (it.channel) onTuneChannel(it.channel);
              }}
              title={it.channel ? `Tune to ${formatCh(it.channel)}` : undefined}
            >
              <span className="tag">{it.tag}</span>
              {it.channel ? <span className="ch">{formatCh(it.channel)}</span> : null}
              <span className="txt">{it.text}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
