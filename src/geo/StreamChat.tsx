import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Doc } from '../../convex/_generated/dataModel';

type OverheardChat = Pick<Doc<'geoChats'>, '_id' | 'names' | 'placeName' | 'transcript' | 'simMinute'>;
type ViewerRow = Pick<Doc<'geoViewerChat'>, '_id' | 'handle' | 'text' | 'reaction' | 'createdAt' | 'partyCode'>;

export type StreamMessage = {
  key: string;
  kind: 'system' | 'viewer';
  /** Colored alias for viewer lines. */
  who?: string;
  whoColor?: string;
  text: string;
  reaction?: string;
  at: number;
};

type Props = {
  /** Resident shown on this cam (for the header + name coloring). */
  firstName: string;
  residentColor: string;
  chats: OverheardChat[];
  viewerRows: ViewerRow[];
  /** Rendered below the scrolling feed: input + reaction bar. */
  footer: ReactNode;
};

/** Stable pastel per-handle color so chat aliases read like Twitch usernames. */
function handleColor(handle: string): string {
  let h = 0;
  for (let i = 0; i < handle.length; i++) h = (h * 31 + handle.charCodeAt(i)) >>> 0;
  const hue = h % 360;
  return `hsl(${hue} 70% 68%)`;
}

const timeLabel = (ms: number) =>
  new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

/**
 * Stream Chat — one merged, auto-scrolling feed in the Twitch/Kick vernacular:
 * overheard resident conversations arrive as system cards ("💬 A & B at PLACE"),
 * viewer comments as colored-alias chat lines. Pauses when the reader scrolls
 * up or hovers, with a "jump to live" pill like every streaming platform.
 */
export default function StreamChat({ firstName, residentColor, chats, viewerRows, footer }: Props) {
  const messages = useMemo<StreamMessage[]>(() => {
    const out: StreamMessage[] = [];
    for (const c of chats) {
      out.push({
        key: `sys-${c._id}`,
        kind: 'system',
        text: `${c.names.join(' & ')} chatting at ${c.placeName}`,
        at: c.simMinute * 60_000, // town-minute → sortable; label comes from the row
      });
      for (const line of c.transcript.slice(0, 3)) {
        out.push({
          key: `ovh-${c._id}-${line.speaker}-${out.length}`,
          kind: 'system',
          text: `${line.speaker}: ${line.text}`,
          at: c.simMinute * 60_000,
        });
      }
    }
    for (const row of viewerRows) {
      out.push({
        key: `vw-${row._id}`,
        kind: 'viewer',
        who: row.handle,
        whoColor: handleColor(row.handle ?? '?'),
        text: row.text,
        reaction: row.reaction,
        at: row.createdAt,
      });
    }
    out.sort((a, b) => a.at - b.at);
    return out.slice(-80);
  }, [chats, viewerRows]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [paused, setPaused] = useState(false);
  const [showJump, setShowJump] = useState(false);
  const lastCountRef = useRef(0);

  useEffect(() => {
    if (paused) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, paused]);

  // Jump pill appears whenever new messages land while paused.
  useEffect(() => {
    if (messages.length > lastCountRef.current && paused) setShowJump(true);
    lastCountRef.current = messages.length;
  }, [messages.length, paused]);

  function jumpToLive() {
    setShowJump(false);
    setPaused(false);
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }

  return (
    <div className="stream-chat">
      <div className="stream-chat-head">
        <span>💬 stream chat</span>
        <span>
          {firstName}&apos;s cam · {messages.length} lines
        </span>
      </div>
      <div
        className="stream-chat-scroll"
        ref={scrollRef}
        onMouseEnter={() => setPaused(true)}
        onMouseLeave={() => setPaused(false)}
        onScroll={(e) => {
          const el = e.currentTarget;
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          if (atBottom && paused) {
            setPaused(false);
            setShowJump(false);
          }
        }}
      >
        {messages.map((m) =>
          m.kind === 'system' ? (
            <div className="stream-line system" key={m.key}>
              <span className="sys-tag">💬</span>
              <span className="txt">{m.text}</span>
            </div>
          ) : (
            <div className="stream-line" key={m.key}>
              <span className="who" style={{ color: m.whoColor }}>
                {m.who}
                {m.reaction ? ` ${m.reaction}` : ''}
              </span>
              <span className="txt">{m.text}</span>
            </div>
          ),
        )}
        {!messages.length ? (
          <div className="stream-line system">
            <span className="sys-tag">👋</span>
            <span className="txt">
              Chat is quiet — say something to the crowd watching {firstName}&apos;s cam.
            </span>
          </div>
        ) : null}
      </div>
      {paused && showJump ? (
        <button type="button" className="stream-paused" onClick={jumpToLive}>
          Chat paused while you read — jump to live ↓
        </button>
      ) : null}
      <div className="stream-chat-foot">{footer}</div>
    </div>
  );
}
