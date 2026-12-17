import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { dayOf, formatTownTime, minuteOfDay, statusAt, type AgentStatus, type LiveVitals } from '../../convex/geo/geometry';
import { pickIncidentalCrowd, PUBLIC_CROWD_KINDS as PUBLIC_CROWD_KINDS_LIST } from './crowd';
import { environmentSnapshot } from './environment';
import {
  formatCh,
  type ChatTranscript,
  type DayStop,
  type HubDetail,
  type HubWeather,
  type NeighborLite,
  type Resident,
} from './types';
import { inferPose, plumbobColor, type Pose } from './stage3d/characters';
import type {
  ProjectedOverlayItem,
  Stage3DRenderer,
  StageCharacterInput,
} from './stage3d/renderer';
import type { StageNextRenderer } from './stage3d/next/StageNextRenderer';
import {
  getRealWorldManifestSync,
  loadRealWorldManifest,
  resolveRealLocation,
  subscribeRealWorldManifest,
  type RealWorldManifest,
} from './stage3d/realworld';
import { loadFaceDnaManifest, subscribeFaceDna } from './stage3d/faceDna';
import { buildBubbleFrame, type BubbleLine } from './stage3d/chatter';
import GeoRadarMiniMap from './GeoRadarMiniMap';
import { useSponsorship } from './useSponsorship';

const GOOGLE_MAPS_EMBED_KEY = (import.meta.env.VITE_GOOGLE_MAPS_API_KEY as string | undefined) || '';

type Props = {
  resident: Resident & { channelNumber: number };
  hub: HubDetail;
  status: AgentStatus;
  vitals: LiveVitals;
  minute: number;
  weather: HubWeather | null;
  neighbors: NeighborLite[];
  latestChat: ChatTranscript | null;
  nextStop?: DayStop;
  onSelectChannel: (ch: number) => void;
  onLiveLine?: (line: BubbleLine | null) => void;
};

type SceneNeighbor = {
  idx: number;
  channelNumber: number;
  name: string;
  color: string;
  role?: string;
  stopActivity?: string;
  pose: Pose;
  incidental: boolean;
};

const PUBLIC_CROWD_KINDS = new Set(PUBLIC_CROWD_KINDS_LIST);

const ROAM_BOOKMARK_KEY = 'aitown_roam_bookmark';
const ROAM_WALK_SPEED = 3.2; // m/s
const ROAM_SPRINT_SPEED = 6.0; // m/s with Shift
const ROAM_COORD_LIMIT = 2000;

type RoamBookmarksMap = Record<string, { x: number; z: number; updatedAt: number }>;

function readRoamBookmarks(): RoamBookmarksMap {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(ROAM_BOOKMARK_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as RoamBookmarksMap;
    }
  } catch {
    /* ignore */
  }
  return {};
}

function readHubRoamBookmark(hubSlug: string): { x: number; z: number } | null {
  const map = readRoamBookmarks();
  const entry = map[hubSlug.toLowerCase()];
  if (entry && Number.isFinite(entry.x) && Number.isFinite(entry.z)) {
    return {
      x: Math.max(-ROAM_COORD_LIMIT, Math.min(ROAM_COORD_LIMIT, entry.x)),
      z: Math.max(-ROAM_COORD_LIMIT, Math.min(ROAM_COORD_LIMIT, entry.z)),
    };
  }
  return null;
}

function writeHubRoamBookmark(hubSlug: string, x: number, z: number): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const map = readRoamBookmarks();
    map[hubSlug.toLowerCase()] = {
      x: Number(x.toFixed(2)),
      z: Number(z.toFixed(2)),
      updatedAt: Date.now(),
    };
    localStorage.setItem(ROAM_BOOKMARK_KEY, JSON.stringify(map));
  } catch {
    /* ignore */
  }
}

function parseInitialRoamParams(): {
  roam: boolean;
  atHub: string | null;
  x: number;
  z: number;
  hasValidAt: boolean;
} {
  if (typeof window === 'undefined') {
    return { roam: false, atHub: null, x: 0, z: 0, hasValidAt: false };
  }
  const params = new URLSearchParams(window.location.search);
  const roamRaw = params.get('roam');
  const roam = roamRaw === '1' || roamRaw === 'true';
  const atRaw = params.get('at');
  if (!atRaw) {
    return { roam, atHub: null, x: 0, z: 0, hasValidAt: false };
  }
  const m = /^([a-z0-9-]+)\/([+-]?\d+(?:\.\d+)?),([+-]?\d+(?:\.\d+)?)$/i.exec(atRaw.trim());
  if (!m) {
    console.warn('[SimsStage] Invalid ?at= deep link, falling back to hub center:', atRaw);
    return { roam, atHub: null, x: 0, z: 0, hasValidAt: false };
  }
  const x = Number(m[2]);
  const z = Number(m[3]);
  if (!Number.isFinite(x) || !Number.isFinite(z)) {
    console.warn('[SimsStage] Non-finite ?at= coordinates, falling back to hub center:', atRaw);
    return { roam, atHub: null, x: 0, z: 0, hasValidAt: false };
  }
  return {
    roam,
    atHub: m[1].toLowerCase(),
    x: Math.max(-ROAM_COORD_LIMIT, Math.min(ROAM_COORD_LIMIT, x)),
    z: Math.max(-ROAM_COORD_LIMIT, Math.min(ROAM_COORD_LIMIT, z)),
    hasValidAt: true,
  };
}

function syncRoamUrlState(roamOn: boolean, hubSlug: string, x: number, z: number): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  try {
    const url = new URL(window.location.href);
    if (roamOn) {
      url.searchParams.set('roam', '1');
      url.searchParams.set('at', `${hubSlug.toLowerCase()}/${x.toFixed(1)},${z.toFixed(1)}`);
    } else {
      url.searchParams.delete('roam');
      url.searchParams.delete('at');
    }
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    /* ignore */
  }
}

function drawRoundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

const BUBBLE_WRAP_CACHE = new Map<string, string[]>();

/** Two lines maximum, measured once per (font,width,text) instead of per frame. */
function wrapBubbleLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const key = `${maxWidth}|${text}`;
  const cached = BUBBLE_WRAP_CACHE.get(key);
  if (cached) return cached;

  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';
  let used = 0;
  for (let i = 0; i < words.length; i++) {
    const candidate = current ? `${current} ${words[i]}` : words[i];
    if (ctx.measureText(candidate).width <= maxWidth || !current) {
      current = candidate;
      used = i + 1;
    } else {
      break;
    }
  }
  if (current) lines.push(current);

  const rest = words.slice(used);
  if (rest.length) {
    let second = '';
    let usedSecond = 0;
    for (let i = 0; i < rest.length; i++) {
      const candidate = second ? `${second} ${rest[i]}` : rest[i];
      if (ctx.measureText(candidate).width <= maxWidth || !second) {
        second = candidate;
        usedSecond = i + 1;
      } else {
        break;
      }
    }
    if (second) lines.push(rest.length > usedSecond ? `${second.replace(/[.,;:!?]$/, '')}…` : second);
  }

  if (!lines.length) lines.push(text.slice(0, 24));
  if (BUBBLE_WRAP_CACHE.size > 300) BUBBLE_WRAP_CACHE.clear();
  BUBBLE_WRAP_CACHE.set(key, lines);
  return lines;
}

/** Box already occupied by a drawn bubble, in CSS pixels. */
type BubbleBox = { x: number; y: number; w: number; h: number };

/** The GPS card is a DOM layer over the right edge of the stage canvas. */
const HUD_GPS_RESERVE_PX = 200;
const HUD_GPS_MIN_CANVAS_PX = 900;

function hudSafeRight(W: number): number {
  return W >= HUD_GPS_MIN_CANVAS_PX ? HUD_GPS_RESERVE_PX : 8;
}

/** A readable two-line conversation bubble anchored above the speaker's head. */
function drawSpeechBubble(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  bubble: BubbleLine,
  W: number,
  placed: BubbleBox[] = [],
) {
  const maxTextW = W < 420 ? 126 : 164;
  ctx.save();
  ctx.font = '500 11px system-ui, -apple-system, sans-serif';
  const lines = wrapBubbleLines(ctx, bubble.text, maxTextW);
  const bodyW = Math.max(...lines.map((line) => ctx.measureText(line).width));

  ctx.font = '700 9px ui-monospace, SFMono-Regular, Menlo, monospace';
  const label = bubble.speaker.split(' ')[0].toUpperCase();
  const width = Math.ceil(Math.max(bodyW, ctx.measureText(label).width) + 16);
  const height = 27 + lines.length * 13;
  // Keep the whole bubble left of the GPS card, so the line never hides under it.
  const bx = Math.max(4, Math.min(W - hudSafeRight(W) - width - 4, x - width / 2));
  let by = Math.max(4, y - 30 - height);

  // Pairs standing close produce bubbles on top of each other. Lift the newer
  // one until it clears, so both lines stay readable.
  for (let guard = 0; guard < 4; guard++) {
    const hit = placed.find(
      (box) =>
        bx < box.x + box.w + 4 &&
        bx + width + 4 > box.x &&
        by < box.y + box.h + 4 &&
        by + height + 4 > box.y,
    );
    if (!hit) break;
    const lifted = hit.y - height - 6;
    if (lifted < 4) break;
    by = lifted;
  }
  placed.push({ x: bx, y: by, w: width, h: height });

  const alpha = 0.15 + 0.85 * Math.min(1, Math.max(0, bubble.sinceMs) / 200);

  ctx.globalAlpha = alpha;
  ctx.fillStyle = 'rgba(10, 13, 17, 0.93)';
  ctx.strokeStyle = bubble.isMain ? 'rgba(216,255,62,0.55)' : 'rgba(255,255,255,0.22)';
  ctx.lineWidth = 1;
  drawRoundedRect(ctx, bx, by, width, height, 10);
  ctx.fill();
  ctx.stroke();

  const tailX = Math.max(bx + 10, Math.min(bx + width - 10, x));
  ctx.beginPath();
  ctx.moveTo(tailX - 5, by + height - 1);
  ctx.lineTo(tailX, by + height + 7);
  ctx.lineTo(tailX + 5, by + height - 1);
  ctx.closePath();
  ctx.fill();

  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = '700 9px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = bubble.isMain ? '#d8ff3e' : '#aeb8c4';
  ctx.fillText(label, bx + 8, by + 7);
  ctx.font = '500 11px system-ui, -apple-system, sans-serif';
  ctx.fillStyle = '#f3f5f8';
  for (let i = 0; i < lines.length; i++) ctx.fillText(lines[i], bx + 8, by + 20 + i * 13);
  ctx.restore();
}

function drawProjectedHud(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  items: ProjectedOverlayItem[],
  t: number,
  bubbles: Map<number, BubbleLine> = new Map(),
) {
  ctx.clearRect(0, 0, W, H);
  // Speech draws after the nameplates, so a bubble is never hidden by another
  // resident's pill or typing dots.
  const speech: { it: ProjectedOverlayItem; bubble: BubbleLine }[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];

    // Floating Zzz above sleeping resident
    if (it.sleeping) {
      ctx.save();
      ctx.font = '700 14px system-ui, -apple-system, sans-serif';
      ctx.fillStyle = '#c49cff';
      for (let z = 0; z < 3; z++) {
        const zp = (t * 0.55 + z * 0.33) % 1;
        ctx.globalAlpha = 1 - zp;
        ctx.fillText('Z', it.x + 8 + z * 11, it.y - 10 - zp * 34);
      }
      ctx.restore();
      continue;
    }

    // Live conversation line over the speaker, or the old typing dots while
    // the pair has nothing to say yet.
    const bubble = bubbles.get(it.channelNumber);
    if (bubble && W >= 300) {
      speech.push({ it, bubble });
    } else if (it.showBubble && W >= 340) {
      ctx.save();
      ctx.translate(it.x + 20, it.y - 34);
      ctx.fillStyle = 'rgba(244, 247, 250, 0.94)';
      drawRoundedRect(ctx, -16, -20, 32, 18, 7);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(-4, -2);
      ctx.lineTo(0, 4);
      ctx.lineTo(4, -2);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = '#181e26';
      const pulse = Math.floor(t * 3) % 3;
      for (let d = 0; d < 3; d++) {
        ctx.globalAlpha = d === pulse ? 1 : 0.42;
        ctx.beginPath();
        ctx.arc(-7 + d * 7, -11, 1.8, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // Neighbor floating nameplate pill (anchored cleanly to 3D head coordinate for real clickable neighbor channels)
    if (!it.isMain && it.channelNumber > 0 && !bubble) {
      ctx.save();
      ctx.font = '600 11px system-ui, -apple-system, sans-serif';
      const lbl = it.name.split(' ')[0];
      const pillW = ctx.measureText(lbl).width + 14;
      const pillH = 18;
      const px = it.x - pillW * 0.5;
      const py = it.y - 26;

      ctx.fillStyle = it.hovered ? '#d8ff3e' : 'rgba(10, 12, 16, 0.80)';
      drawRoundedRect(ctx, px, py, pillW, pillH, 9);
      ctx.fill();
      ctx.strokeStyle = it.hovered ? 'rgba(216,255,62,0.95)' : 'rgba(255,255,255,0.16)';
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = it.hovered ? '#0c0e10' : '#f1efe9';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(lbl, it.x, py + pillH * 0.5 + 0.5);
      ctx.restore();
    }
  }

  const placed: BubbleBox[] = [];
  for (const { it, bubble } of speech) drawSpeechBubble(ctx, it.x, it.y, bubble, W, placed);
}

export default function SimsStage({
  resident,
  hub,
  status,
  vitals,
  minute,
  weather,
  neighbors,
  latestChat,
  nextStop,
  onSelectChannel,
  onLiveLine,
}: Props) {
  const glCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const hudCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<Stage3DRenderer | StageNextRenderer | null>(null);
  const stageRef = rendererRef;
  const chatAnchorRef = useRef<{ key: string; at: number } | null>(null);
  const lastOverlaysRef = useRef<ProjectedOverlayItem[]>([]);
  const liveVoiceSigRef = useRef('');
  const onLineRef = useRef(onLiveLine);
  onLineRef.current = onLiveLine;

  const initialRoamUrl = useMemo(() => parseInitialRoamParams(), []);
  const roamActiveRef = useRef<boolean>(initialRoamUrl.roam);
  const roamOffsetRef = useRef<{ x: number; z: number }>(
    initialRoamUrl.hasValidAt &&
      (!initialRoamUrl.atHub || initialRoamUrl.atHub === hub.slug.toLowerCase())
      ? { x: initialRoamUrl.x, z: initialRoamUrl.z }
      : (initialRoamUrl.roam ? (readHubRoamBookmark(hub.slug) ?? { x: 0, z: 0 }) : { x: 0, z: 0 }),
  );
  const pressedKeysRef = useRef<Set<string>>(new Set());
  const shiftHeldRef = useRef<boolean>(false);
  const lastUrlSyncMsRef = useRef<number>(0);
  const consumedUrlAtRef = useRef<boolean>(false);

  const [hoveredNpc, setHoveredNpc] = useState<{ ch: number; name: string } | null>(null);
  const [cameraMoved, setCameraMoved] = useState<boolean>(() => initialRoamUrl.roam || initialRoamUrl.hasValidAt);
  const cameraMovedRef = useRef<boolean>(initialRoamUrl.roam || initialRoamUrl.hasValidAt);
  const lastTapMsRef = useRef<number>(0);
  const [realViewOpen, setRealViewOpen] = useState(false);
  const [realPhotoIdx, setRealPhotoIdx] = useState(0);
  const [realTab, setRealTab] = useState<'open' | 'google'>(GOOGLE_MAPS_EMBED_KEY ? 'google' : 'open');
  const [realManifest, setRealManifest] = useState<RealWorldManifest | null>(() => getRealWorldManifestSync());
  const [, setDnaReady] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [glError, setGlError] = useState<string | null>(null);

  useEffect(() => {
    void loadRealWorldManifest().then((m) => {
      if (m) setRealManifest(m);
    });
    void loadFaceDnaManifest().then((d) => {
      if (d) setDnaReady((v) => v + 1);
    });
    const unsubReal = subscribeRealWorldManifest(() => {
      setRealManifest(getRealWorldManifestSync());
    });
    const unsubDna = subscribeFaceDna(() => {
      setDnaReady((v) => v + 1);
    });
    return () => {
      unsubReal();
      unsubDna();
    };
  }, []);

  const dragStateRef = useRef<{
    active: boolean;
    panMode: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
  }>({ active: false, panMode: false, moved: false, startX: 0, startY: 0, lastX: 0, lastY: 0 });
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchDistRef = useRef<number | null>(null);

  const markCameraMoved = useCallback(() => {
    if (!cameraMovedRef.current) {
      cameraMovedRef.current = true;
      setCameraMoved(true);
    }
  }, []);

  const resetFreeCamera = useCallback(() => {
    setRealViewOpen(false);
    roamOffsetRef.current = { x: 0, z: 0 };
    roamActiveRef.current = false;
    cameraMovedRef.current = false;
    setCameraMoved(false);
    if (typeof document !== 'undefined') {
      delete document.documentElement.dataset.roamActive;
    }
    syncRoamUrlState(false, hub.slug, 0, 0);
    (stageRef.current as unknown as { setRoamTargetOffset?: (dx: number, dz: number) => void })?.setRoamTargetOffset?.(0, 0);
    rendererRef.current?.resetCamera();
  }, [hub.slug, stageRef]);

  useEffect(() => {
    if (!initialRoamUrl.roam && !initialRoamUrl.hasValidAt) {
      roamOffsetRef.current = { x: 0, z: 0 };
      roamActiveRef.current = false;
      cameraMovedRef.current = false;
      setCameraMoved(false);
    }
  }, [resident.channelNumber, initialRoamUrl.roam, initialRoamUrl.hasValidAt]);

  const nowMin = minuteOfDay(minute);
  const day = dayOf(minute);
  const currentSceneKind =
    status.state === 'walking' ? 'street' : status.state === 'home' ? 'home' : status.kind;

  // EC1: Single memoized environmentSnapshot per town-minute + hub + weather (eliminating duplicate per-frame computeSkyState calls).
  const townMonth = useMemo(
    () => new Date(Date.UTC(2026, 10, 2) + day * 86_400_000).getUTCMonth() + 1,
    [day],
  );
  const envSnap = useMemo(
    () =>
      environmentSnapshot({
        hubSlug: hub.slug,
        kind: currentSceneKind,
        placeId: status.state === 'at' ? status.placeId : undefined,
        residentIdx: resident.idx,
        minOfDay: Math.floor(nowMin),
        month: townMonth,
        tempF: weather?.tempF,
        isRaining: Boolean(weather?.isRaining),
        windMph: weather?.windMph,
        sleeping: vitals.mood.toLowerCase() === 'asleep',
      }),
    [
      hub.slug,
      currentSceneKind,
      status,
      resident.idx,
      nowMin,
      townMonth,
      weather?.tempF,
      weather?.isRaining,
      weather?.windMph,
      vitals.mood,
    ],
  );

  const pose = inferPose(
    status,
    vitals.activity,
    vitals.mood,
    Boolean(latestChat && Date.now() - (latestChat.createdAt ?? 0) < 90_000),
  );

  // Restore initial ?at=<hub>/<x>,<z> deep link when present, and keep WASD free-camera movement always unlocked.
  useEffect(() => {
    if (
      !consumedUrlAtRef.current &&
      initialRoamUrl.hasValidAt &&
      (!initialRoamUrl.atHub || initialRoamUrl.atHub === hub.slug.toLowerCase())
    ) {
      consumedUrlAtRef.current = true;
      roamOffsetRef.current = { x: initialRoamUrl.x, z: initialRoamUrl.z };
      roamActiveRef.current = true;
      writeHubRoamBookmark(hub.slug, initialRoamUrl.x, initialRoamUrl.z);
      (stageRef.current as unknown as { setRoamTargetOffset?: (dx: number, dz: number) => void })?.setRoamTargetOffset?.(
        roamOffsetRef.current.x,
        roamOffsetRef.current.z,
      );
    }
  }, [hub.slug, initialRoamUrl, stageRef]);

  // Always-ready free WASD camera glide (+ Arrow keys when ?roam=1 URL flag is active).
  useEffect(() => {
    if (typeof document !== 'undefined') {
      if (initialRoamUrl.roam) document.documentElement.dataset.roamActive = '1';
      else delete document.documentElement.dataset.roamActive;
    }

    const isTypingTarget = (target: EventTarget | null): boolean => {
      const el = target as HTMLElement | null;
      if (!el) return false;
      const tag = el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el.isContentEditable);
    };

    const normalizeMoveKey = (key: string): string | null => {
      const low = key.toLowerCase();
      if (low === 'w' || (initialRoamUrl.roam && key === 'ArrowUp')) return 'up';
      if (low === 's' || (initialRoamUrl.roam && key === 'ArrowDown')) return 'down';
      if (low === 'a' || (initialRoamUrl.roam && key === 'ArrowLeft')) return 'left';
      if (low === 'd' || (initialRoamUrl.roam && key === 'ArrowRight')) return 'right';
      return null;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Shift') {
        shiftHeldRef.current = true;
        return;
      }
      const dir = normalizeMoveKey(e.key);
      if (dir) {
        e.preventDefault();
        shiftHeldRef.current = e.shiftKey;
        pressedKeysRef.current.add(dir);
        roamActiveRef.current = true;
        markCameraMoved();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Shift') {
        shiftHeldRef.current = false;
        return;
      }
      const dir = normalizeMoveKey(e.key);
      if (dir) {
        pressedKeysRef.current.delete(dir);
        shiftHeldRef.current = e.shiftKey;
      }
    };

    const onBlur = () => {
      pressedKeysRef.current.clear();
      shiftHeldRef.current = false;
    };

    window.addEventListener('keydown', onKeyDown, { capture: true });
    window.addEventListener('keyup', onKeyUp, { capture: true });
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown, { capture: true });
      window.removeEventListener('keyup', onKeyUp, { capture: true });
      window.removeEventListener('blur', onBlur);
      pressedKeysRef.current.clear();
      shiftHeldRef.current = false;
      if (typeof document !== 'undefined') {
        delete document.documentElement.dataset.roamActive;
      }
    };
  }, [hub.slug, initialRoamUrl.roam, markCameraMoved]);

  const placeNow =
    status.state === 'at'
      ? status.placeName
      : status.state === 'walking'
        ? status.toName
        : resident.homeName.split('·')[0]?.trim() ?? '';

  // Only the newest transcript at the place they are standing in now is live.
  const liveChat = useMemo(() => {
    if (!latestChat || !latestChat.transcript?.length) return null;
    if (latestChat.placeName.trim().toLowerCase() !== placeNow.trim().toLowerCase()) return null;
    if (latestChat.createdAt && Date.now() - latestChat.createdAt > 5 * 60_000) return null;
    return latestChat;
  }, [latestChat, placeNow]);

  const chatPartner = useMemo(() => {
    if (!liveChat) return null;
    return liveChat.names.find((name) => name !== resident.name) ?? null;
  }, [liveChat, resident.name]);

  useEffect(() => {
    if (!liveChat) {
      chatAnchorRef.current = null;
      return;
    }
    const key = liveChat._id ?? `${liveChat.createdAt ?? 'na'}:${liveChat.names.join('|')}`;
    if (chatAnchorRef.current?.key !== key) chatAnchorRef.current = { key, at: Date.now() };
  }, [liveChat]);

  // Find actual neighbors sharing the same venue or neighborhood right now,
  // plus deterministic daytime foot traffic at outdoor/public venues. A live
  // chat partner is pulled to the front so the conversation has two faces.
  const sceneNeighbors = useMemo(() => {
    const out: SceneNeighbor[] = [];
    const seen = new Set<number>();
    const daylight = envSnap.daylight;
    const ordered = chatPartner
      ? [...neighbors].sort((a, b) =>
          a.name === chatPartner ? -1 : b.name === chatPartner ? 1 : 0,
        )
      : neighbors;

    for (const n of ordered) {
      if (n.idx === resident.idx) continue;
      const ns = statusAt(n as never, nowMin, day);
      const isChatPartner = Boolean(chatPartner && n.name === chatPartner);

      let match = false;
      if (status.state === 'at' && ns.state === 'at' && ns.placeName === status.placeName) match = true;
      else if (status.state === 'walking' && ns.state === 'walking') match = true;
      else if (status.state === 'home' && ns.state === 'home') {
        const myHood = resident.homeName.split('·')[1]?.trim();
        const theirHood = n.homeName.split('·')[1]?.trim();
        if (myHood && myHood === theirHood && n.idx % 7 === resident.idx % 7 && out.length < 2) match = true;
      }
      if (match || isChatPartner) {
        seen.add(n.idx);
        out.push({
          idx: n.idx,
          channelNumber: n.channelNumber,
          name: n.name,
          color: n.color,
          role: n.role,
          stopActivity: isChatPartner
            ? 'chatting'
            : ns.state === 'at' || ns.state === 'home'
              ? ns.activity
              : undefined,
          pose: isChatPartner ? 'chat' : ns.state === 'walking' ? 'walk' : 'idle',
          incidental: false,
        });
      }
      if (out.length >= 5) break;
    }

    if (out.length < 5) {
      const roleByIdx = new Map<number, string>();
      for (const n of neighbors) roleByIdx.set(n.idx, n.role);
      const candidates = neighbors
        .filter((n) => n.idx !== resident.idx && !seen.has(n.idx))
        .map((n) => ({
          idx: n.idx,
          channelNumber: n.channelNumber,
          name: n.name,
          color: n.color,
          state: statusAt(n as never, nowMin, day).state,
        }));
      const crowd = pickIncidentalCrowd({
        candidates,
        selfIdx: resident.idx,
        daylight,
        sceneKind: status.state === 'walking' ? 'street' : status.state === 'at' ? status.kind : 'home',
        sceneState: status.state,
        nowMin,
        max: Math.max(0, 5 - out.length),
      });
      for (const c of crowd) out.push({ ...c, role: roleByIdx.get(c.idx), pose: c.pose });
    }

    return out;
  }, [neighbors, resident.idx, resident.homeName, status, nowMin, day, envSnap.daylight, chatPartner]);

  const activePlaceId = status.state === 'at' ? status.placeId : undefined;
  const walkingDestPlace =
    status.state === 'walking' ? hub.places.find((p) => p.name === status.toName) ?? hub.places.find((p) => p.name === status.fromName) : undefined;
  const activePlaceTitle =
    status.state === 'home'
      ? resident.homeName.split('·')[0].trim()
      : status.state === 'at'
        ? status.placeName
        : status.state === 'walking'
          ? status.toName
          : hub.name;

  const realLoc = useMemo(() => {
    const matchedPlace = activePlaceId ? hub.places.find((p) => p.id === activePlaceId) : walkingDestPlace;
    const lookupId = matchedPlace?.id ?? activePlaceId;
    const lat = matchedPlace?.lat ?? (status.state === 'home' ? resident.homeLat : hub.lat);
    const lng = matchedPlace?.lng ?? (status.state === 'home' ? resident.homeLng : hub.lng);
    return resolveRealLocation(realManifest, hub.slug, lookupId, activePlaceTitle, lat, lng, resident.idx);
  }, [realManifest, hub.slug, hub.places, hub.lat, hub.lng, activePlaceId, walkingDestPlace, activePlaceTitle, status.state, resident.homeLat, resident.homeLng, resident.idx]);

  useEffect(() => {
    setRealPhotoIdx(0);
  }, [hub.slug, activePlaceId, resident.idx]);

  // A paid venue sign: the sponsor's accent replaces the venue sign accent only,
  // and the hook bills the impression once per session for this place.
  const venueSponsor = useSponsorship('venue_sign', hub.slug, {
    enabled: Boolean(activePlaceId),
    placeId: activePlaceId,
  });
  const sponsorAccent = venueSponsor?.accentColor ?? null;

  // Keep latest reactive props in a ref so the 60fps WebGL2 rAF loop never restarts.
  const stateRef = useRef({
    resident,
    hub,
    status,
    vitals,
    nowMin,
    weather,
    daylight: envSnap.daylight,
    pose,
    sceneNeighbors,
    liveChat,
    realLoc,
    sponsorAccent,
    hoveredCh: hoveredNpc?.ch ?? null,
  });
  stateRef.current = {
    resident,
    hub,
    status,
    vitals,
    nowMin,
    weather,
    daylight: envSnap.daylight,
    pose,
    sceneNeighbors,
    liveChat,
    realLoc,
    sponsorAccent,
    hoveredCh: hoveredNpc?.ch ?? null,
  };

  useEffect(() => {
    const glCanvas = glCanvasRef.current;
    const hudCanvas = hudCanvasRef.current;
    if (!glCanvas || !hudCanvas) return;

    let renderer: Stage3DRenderer | StageNextRenderer | null = null;
    let cancelled = false;
    const useThreeEngine =
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('engine') !== 'legacy';
    if (!useThreeEngine) {
      // Legacy raw-WebGL engine: also loaded lazily so its whole tree stays out of
      // the main bundle (it is only ever reached via the ?engine=legacy escape hatch).
      void import('./stage3d/renderer')
        .then(({ Stage3DRenderer: LegacyCls }) => {
          if (cancelled) return;
          try {
            renderer = new LegacyCls(glCanvas);
            rendererRef.current = renderer;
            renderer.setCameraMode();
            if (roamActiveRef.current) {
              renderer.setRoamTargetOffset(roamOffsetRef.current.x, roamOffsetRef.current.z);
            }
            setGlError(null);
            resize();
          } catch (err) {
            setGlError(err instanceof Error ? err.message : 'WebGL2 unavailable');
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setGlError(err instanceof Error ? err.message : 'Legacy engine unavailable');
          }
        });
    }

    const hudCtx = hudCanvas.getContext('2d');
    let raf = 0;
    const start = performance.now();
    let prevMs = start;
    let cssW = 1;
    let cssH = 1;
    let dpr = 1;

    const resize = () => {
      const parent = glCanvas.parentElement;
      if (!parent || !renderer) return;
      const maxDpr = parent.clientWidth <= 768 ? 1.65 : 2.5;
      dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
      const w = parent.clientWidth;
      const h = parent.clientHeight;
      if (w > 0 && h > 0) {
        cssW = w;
        cssH = h;
        const pw = Math.round(w * dpr);
        const ph = Math.round(h * dpr);
        glCanvas.width = pw;
        glCanvas.height = ph;
        glCanvas.style.width = `${w}px`;
        glCanvas.style.height = `${h}px`;
        hudCanvas.width = pw;
        hudCanvas.height = ph;
        hudCanvas.style.width = `${w}px`;
        hudCanvas.style.height = `${h}px`;
        renderer.resize(w, h, dpr);
      }
    };
    resize();
    if (useThreeEngine) {
      void import('./stage3d/next/StageNextRenderer')
        .then(({ StageNextRenderer: NextCls }) => {
          if (cancelled) return;
          renderer = new NextCls(glCanvas);
          rendererRef.current = renderer;
          renderer.setCameraMode();
          if (roamActiveRef.current) {
            renderer.setRoamTargetOffset(roamOffsetRef.current.x, roamOffsetRef.current.z);
          }
          setGlError(null);
          resize();
        })
        .catch((err) => {
          if (!cancelled) {
            setGlError(err instanceof Error ? err.message : 'Three.js engine unavailable');
          }
        });
    }
    const ro = new ResizeObserver(resize);
    if (glCanvas.parentElement) ro.observe(glCanvas.parentElement);

    const onContextLost = (e: Event) => {
      e.preventDefault();
      cancelAnimationFrame(raf);
    };
    glCanvas.addEventListener('webglcontextlost', onContextLost, false);

    const frame = (nowMs: number) => {
      if (cancelled) return;
      if (!renderer) {
        raf = requestAnimationFrame(frame);
        return;
      }
      const t = (nowMs - start) / 1000;
      const dt = Math.max(0.001, Math.min(0.1, (nowMs - prevMs) / 1000));
      prevMs = nowMs;

      if (cssW > 0 && cssH > 0) {
        const {
          resident: res,
          hub: hb,
          status: st,
          vitals: vit,
          nowMin: minD,
          weather: wx,
          daylight,
          pose: curPose,
          sceneNeighbors: npcs,
          liveChat: chatNow,
          realLoc: rLoc,
          hoveredCh,
        } = stateRef.current;

        // W-S13 / W-S19: Step interactive street roam target offset at 3.2 m/s (6.0 m/s with Shift) & throttle URL sync to 1 Hz.
        if (roamActiveRef.current) {
          const keys = pressedKeysRef.current;
          const fwd = (keys.has('up') ? 1 : 0) - (keys.has('down') ? 1 : 0);
          const right = (keys.has('right') ? 1 : 0) - (keys.has('left') ? 1 : 0);
          if (fwd !== 0 || right !== 0) {
            const len = Math.hypot(right, fwd);
            const nr = right / len;
            const nf = fwd / len;
            const speed = shiftHeldRef.current ? ROAM_SPRINT_SPEED : ROAM_WALK_SPEED;
            const az =
              (stageRef.current as unknown as { getCameraAzimuth?: () => number } | null)?.getCameraAzimuth?.() ?? 0;
            const cosA = Math.cos(az);
            const sinA = Math.sin(az);
            const stepX = (nr * cosA - nf * sinA) * speed * dt;
            const stepZ = (-nr * sinA - nf * cosA) * speed * dt;
            const nextX = Math.max(-ROAM_COORD_LIMIT, Math.min(ROAM_COORD_LIMIT, roamOffsetRef.current.x + stepX));
            const nextZ = Math.max(-ROAM_COORD_LIMIT, Math.min(ROAM_COORD_LIMIT, roamOffsetRef.current.z + stepZ));
            roamOffsetRef.current = { x: nextX, z: nextZ };
            (stageRef.current as unknown as { setRoamTargetOffset?: (dx: number, dz: number) => void })?.setRoamTargetOffset?.(
              nextX,
              nextZ,
            );
            if (nowMs - lastUrlSyncMsRef.current >= 1000) {
              lastUrlSyncMsRef.current = nowMs;
              writeHubRoamBookmark(hb.slug, nextX, nextZ);
              syncRoamUrlState(true, hb.slug, nextX, nextZ);
            }
          } else {
            (stageRef.current as unknown as { setRoamTargetOffset?: (dx: number, dz: number) => void })?.setRoamTargetOffset?.(
              roamOffsetRef.current.x,
              roamOffsetRef.current.z,
            );
          }
        }

        const kind = st.state === 'walking' ? 'street' : st.state === 'home' ? 'home' : st.kind;
        const isOutdoor = kind === 'street' || kind === 'park' || kind === 'attraction';
        const isRaining = Boolean(wx?.isRaining);
        const wind = wx?.windMph ?? 4;
        const crowdAllowed = daylight >= 0.25 && (isOutdoor || PUBLIC_CROWD_KINDS.has(kind));
        const placeTitle =
          st.state === 'home' ? res.homeName.split('·')[0].trim() : st.state === 'at' ? st.placeName : hb.name;

        // Plan the conversation from the previous frame's projected heads, then
        // let the renderer animate exactly the people who are talking. The HUD
        // below re-plans against the fresh head positions.
        const bubbleNowMs = Date.now();
        const scene = {
          kind,
          minuteOfDay: ((minD % 1440) + 1440) % 1440,
          tempF: wx?.tempF,
          isRaining,
        };
        const chatKey = chatNow
          ? (chatNow._id ?? `${chatNow.createdAt ?? 'na'}:${chatNow.names.join('|')}`)
          : '';
        const anchor = chatAnchorRef.current;
        const chatStartedAtMs = chatNow && anchor?.key === chatKey ? anchor.at : null;
        const preFrame = buildBubbleFrame({
          actors: lastOverlaysRef.current.map((o) => ({
            channelNumber: o.channelNumber,
            name: o.name,
            x: o.x,
            y: o.y,
            isMain: o.isMain,
            showBubble: o.showBubble,
            sleeping: o.sleeping,
            wx: o.wx,
            wz: o.wz,
            role: o.role,
            archetype: o.archetype,
            traits: o.traits,
          })),
          chat: chatNow,
          chatStartedAtMs,
          nowMs: bubbleNowMs,
          scene,
        });
        const talking = preFrame.talking;

        const chars: StageCharacterInput[] = [];
        for (let i = 0; i < npcs.length; i++) {
          const npc = npcs[i];
          chars.push({
            idx: npc.idx,
            channelNumber: npc.channelNumber,
            name: npc.name,
            color: npc.color,
            role: npc.role,
            stopActivity: npc.stopActivity,
            pose: npc.pose,
            isMain: false,
            incidental: npc.incidental,
            showBubble:
              talking.has(npc.channelNumber) ||
              npc.pose === 'chat' ||
              (isOutdoor && Math.sin(t * 0.4 + npc.idx) > 0.88),
          });
        }
        const showPlumbob =
          typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('plumbob') === '1';

        chars.push({
          idx: res.idx,
          channelNumber: res.channelNumber,
          name: res.name,
          age: res.age,
          color: res.color,
          pose: curPose,
          isMain: true,
          showBubble: talking.has(res.channelNumber),
          incidental: false,
          plumbob: showPlumbob ? plumbobColor(vit) : undefined,
          role: res.role,
          workplace: res.workplace,
          archetype: res.archetype,
          traits: res.traits,
          bio: res.bio,
          householdNote: res.householdNote,
          currentGoal: res.currentGoal,
          stopActivity: st.state === 'at' || st.state === 'home' ? st.activity : undefined,
          vitalsMood: vit.mood,
          moodScore: vit.moodScore,
          vitalsActivity: vit.activity,
          homeSince: st.state === 'home' ? st.since : undefined,
          homeUntil: st.state === 'home' ? st.until : undefined,
          stopSince: st.state === 'at' ? st.since : undefined,
          stopUntil: st.state === 'at' ? st.until : undefined,
          walkProgress: st.state === 'walking' ? st.progress : undefined,
          walkReverse: st.state === 'walking' ? st.reverse : undefined,
          walkEtaMinutes: st.state === 'walking' ? st.etaMinutes : undefined,
        });

        const reduceMotion =
          typeof document !== 'undefined' && document.documentElement.dataset.reduceMotion === '1';

        const overlays = renderer.renderFrame({
          t,
          dt,
          kind,
          hubSlug: hb.slug,
          placeTitle,
          residentIdx: res.idx,
          minOfDay: minD,
          isRaining,
          weatherCode: (wx as { weatherCode?: number } | null)?.weatherCode,
          tempF: wx?.tempF,
          windMph: wind,
          reduceMotion,
          hoveredCh,
          characters: chars,
          crowdAllowed,
          realLoc: rLoc,
          // Only the accent crosses into the scene; a null leaves the venue untouched.
          sponsorAccent: stateRef.current.sponsorAccent,
        });

        const bubbleFrame = buildBubbleFrame({
          actors: overlays.map((o) => ({
            channelNumber: o.channelNumber,
            name: o.name,
            x: o.x,
            y: o.y,
            isMain: o.isMain,
            showBubble: o.showBubble,
            sleeping: o.sleeping,
            wx: o.wx,
            wz: o.wz,
            role: o.role,
            archetype: o.archetype,
            traits: o.traits,
          })),
          chat: chatNow,
          chatStartedAtMs,
          nowMs: bubbleNowMs,
          scene,
        });
        lastOverlaysRef.current = overlays;

        if (hudCtx) {
          hudCtx.save();
          hudCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
          drawProjectedHud(hudCtx, cssW, cssH, overlays, t, bubbleFrame.bubbles);
          hudCtx.restore();
        }
        if (bubbleFrame.voiceLine) {
          if (bubbleFrame.voiceLine.signature !== liveVoiceSigRef.current) {
            liveVoiceSigRef.current = bubbleFrame.voiceLine.signature;
            onLineRef.current?.(bubbleFrame.voiceLine);
          }
        } else if (liveVoiceSigRef.current) {
          liveVoiceSigRef.current = '';
          onLineRef.current?.(null);
        }
      }

      raf = requestAnimationFrame(frame);
    };

    raf = requestAnimationFrame(frame);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      glCanvas.removeEventListener('webglcontextlost', onContextLost);
      renderer?.dispose();
      rendererRef.current = null;
    };
  }, []);

  // Non-passive wheel listener for smooth 3D zoom without scrolling page
  useEffect(() => {
    const el = glCanvasRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!rendererRef.current) return;
      e.preventDefault();
      rendererRef.current.zoomBy(e.deltaY);
      markCameraMoved();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [markCameraMoved]);

  function canvasCoords(e: React.MouseEvent<HTMLCanvasElement>) {
    const el = e.currentTarget;
    const rect = el.getBoundingClientRect();
    const scaleX = rect.width > 0 ? el.clientWidth / rect.width : 1;
    const scaleY = rect.height > 0 ? el.clientHeight / rect.height : 1;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  }

  function handlePointerDown(e: React.PointerEvent<HTMLCanvasElement>) {
    if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1 && e.button !== 2) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore synthetic pointer capture errors */
    }
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointersRef.current.size === 1) {
      pinchDistRef.current = null;
      const panMode = e.pointerType === 'mouse' && (e.button === 1 || e.button === 2 || e.shiftKey);
      dragStateRef.current = {
        active: true,
        panMode,
        moved: false,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
      };
      setDragging(true);
    } else if (activePointersRef.current.size >= 2) {
      const pts = Array.from(activePointersRef.current.values());
      pinchDistRef.current = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const midX = (pts[0].x + pts[1].x) * 0.5;
      const midY = (pts[0].y + pts[1].y) * 0.5;
      dragStateRef.current.moved = true;
      dragStateRef.current.lastX = midX;
      dragStateRef.current.lastY = midY;
      setDragging(true);
    }
  }

  function handlePointerMove(e: React.PointerEvent<HTMLCanvasElement>) {
    if (activePointersRef.current.has(e.pointerId)) {
      activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    if (activePointersRef.current.size >= 2) {
      const pts = Array.from(activePointersRef.current.values());
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const midX = (pts[0].x + pts[1].x) * 0.5;
      const midY = (pts[0].y + pts[1].y) * 0.5;
      if (pinchDistRef.current !== null && rendererRef.current) {
        const deltaDist = pinchDistRef.current - dist;
        if (Math.abs(deltaDist) > 0.35) {
          rendererRef.current.zoomBy(deltaDist * 2.4);
          markCameraMoved();
        }
        const dx = midX - dragStateRef.current.lastX;
        const dy = midY - dragStateRef.current.lastY;
        if (Math.hypot(dx, dy) > 0.35) {
          rendererRef.current.panBy(dx, dy);
          markCameraMoved();
        }
      }
      pinchDistRef.current = dist;
      dragStateRef.current.lastX = midX;
      dragStateRef.current.lastY = midY;
      dragStateRef.current.moved = true;
      return;
    }

    const ds = dragStateRef.current;
    if (ds.active) {
      const dx = e.clientX - ds.lastX;
      const dy = e.clientY - ds.lastY;
      ds.lastX = e.clientX;
      ds.lastY = e.clientY;
      if (Math.hypot(e.clientX - ds.startX, e.clientY - ds.startY) > 5) {
        ds.moved = true;
      }
      if (ds.moved && rendererRef.current) {
        if (ds.panMode || (e.pointerType === 'mouse' && e.shiftKey)) {
          rendererRef.current.panBy(dx, dy);
        } else {
          rendererRef.current.orbitBy(dx, dy);
        }
        markCameraMoved();
      }
      return;
    }

    if (e.pointerType === 'touch' || !rendererRef.current) return;
    const { x, y } = canvasCoords(e);
    const hit = rendererRef.current.raycastNpc(x, y);
    setHoveredNpc((prev) => {
      if (!hit && !prev) return prev;
      if (hit && prev && hit.ch === prev.ch) return prev;
      return hit;
    });
  }

  function handlePointerUp(e: React.PointerEvent<HTMLCanvasElement>) {
    activePointersRef.current.delete(e.pointerId);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      /* ignore */
    }

    if (activePointersRef.current.size === 1) {
      const rem = Array.from(activePointersRef.current.values())[0];
      pinchDistRef.current = null;
      dragStateRef.current.lastX = rem.x;
      dragStateRef.current.lastY = rem.y;
      dragStateRef.current.moved = true;
      return;
    }

    if (activePointersRef.current.size === 0) {
      pinchDistRef.current = null;
      const ds = dragStateRef.current;
      const wasClick = ds.active && !ds.moved && !ds.panMode;
      ds.active = false;
      ds.panMode = false;
      setDragging(false);
      if (wasClick && rendererRef.current) {
        const { x, y } = canvasCoords(e);
        const hit = rendererRef.current.raycastNpc(x, y);
        if (hit) {
          lastTapMsRef.current = 0;
          onSelectChannel(hit.ch);
          return;
        }
        if (e.pointerType === 'touch') {
          const now = performance.now();
          if (now - lastTapMsRef.current < 300) {
            lastTapMsRef.current = 0;
            resetFreeCamera();
            return;
          }
          lastTapMsRef.current = now;
        }
      }
    }
  }

  function handleDoubleClick() {
    resetFreeCamera();
  }

  const activeRealPhoto =
    realLoc && realLoc.gallery.length
      ? realLoc.gallery[realPhotoIdx % realLoc.gallery.length]
      : realLoc?.primaryPhoto ?? null;
  const googleEmbedSrc =
    GOOGLE_MAPS_EMBED_KEY && realLoc
      ? `https://www.google.com/maps/embed/v1/streetview?key=${encodeURIComponent(GOOGLE_MAPS_EMBED_KEY)}&location=${realLoc.lat.toFixed(6)},${realLoc.lng.toFixed(6)}&fov=85&pitch=2`
      : null;

  const poseIcon =
    pose === 'sleep'
      ? '😴'
      : pose === 'read_in_bed'
        ? '🛌'
        : pose === 'get_ready_bed'
          ? '🪥'
          : pose === 'walk' || pose === 'jog'
            ? '🚶'
            : pose === 'treadmill_run' || pose === 'workout' || pose === 'yoga_stretch'
              ? '🏃'
              : pose === 'bartend_pour' || pose === 'sit_drink'
                ? '🥃'
                : pose === 'barista_pull' || pose === 'coffee' || pose === 'sit_coffee'
                  ? '☕'
                  : pose === 'cook' || pose === 'eat' || pose === 'sit_eat'
                    ? '🍽️'
                    : pose === 'type_desk' || pose === 'work' || pose === 'work_counter' || pose === 'wipe_counter'
                      ? '💼'
                      : pose === 'write_board' || pose === 'speak_pulpit'
                        ? '📝'
                        : pose === 'plants'
                          ? '🪴'
                          : pose === 'read' || pose === 'sit_read' || pose === 'browse_shelf'
                            ? '📖'
                            : pose === 'admire_art'
                              ? '🖼️'
                              : pose === 'phone_scroll' || pose === 'sit_phone'
                                ? '📱'
                                : pose === 'chat' || pose === 'sit_chat'
                                  ? '💬'
                                  : '✨';

  return (
    <div className="sims-stage sims-stage-3d">
      <canvas
        ref={glCanvasRef}
        className="sims-canvas sims-canvas-3d"
        style={{ cursor: dragging ? 'grabbing' : hoveredNpc ? 'pointer' : 'grab' }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onContextMenu={(e) => e.preventDefault()}
        onPointerLeave={(e) => {
          if (e.pointerType === 'mouse' && !dragStateRef.current.active) {
            setHoveredNpc(null);
          }
        }}
        onDoubleClick={handleDoubleClick}
      />
      <canvas ref={hudCanvasRef} className="sims-overlay-canvas" aria-hidden="true" />

      {glError ? (
        <div className="sims-3d-fallback">
          <span>3D GLSL stage unavailable ({glError})</span>
        </div>
      ) : null}

      {/* Real-World Street View & OpenStreetMap Location Explorer Overlay */}
      {realViewOpen && realLoc ? (
        <div
          className="sims-realview-overlay"
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: 18,
            background: '#0b0e14',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          {/* Real View Top Bar */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              padding: '48px 16px 10px',
              background: 'linear-gradient(180deg, rgba(8,10,16,0.92) 0%, rgba(8,10,16,0.65) 100%)',
              borderBottom: '1px solid rgba(255,255,255,0.10)',
              zIndex: 2,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
              <span
                style={{
                  background: '#d8ff3e',
                  color: '#0c0e10',
                  fontSize: 10,
                  fontWeight: 800,
                  letterSpacing: '0.06em',
                  padding: '3px 8px',
                  borderRadius: 999,
                  textTransform: 'uppercase',
                  flexShrink: 0,
                }}
              >
                REAL MAP VIEW
              </span>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 700, color: '#f4f2ec', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {activePlaceTitle} · {realLoc.hub.city}, {realLoc.hub.state}
                </div>
                <div style={{ fontSize: 11, color: 'rgba(244,242,236,0.72)' }}>
                  {realLoc.place?.address || realLoc.streetName} · {realLoc.lat.toFixed(5)}, {realLoc.lng.toFixed(5)}
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              {googleEmbedSrc ? (
                <>
                  <button
                    type="button"
                    className={`sims-3d-btn${realTab === 'google' ? ' active' : ''}`}
                    onClick={() => setRealTab('google')}
                  >
                    Google Street View
                  </button>
                  <button
                    type="button"
                    className={`sims-3d-btn${realTab === 'open' ? ' active' : ''}`}
                    onClick={() => setRealTab('open')}
                  >
                    Open Photos ({realLoc.gallery.length})
                  </button>
                </>
              ) : null}
              <a
                href={realLoc.googleStreetViewUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="sims-3d-btn"
                style={{ textDecoration: 'none' }}
                title="Open real interactive Google Street View (Outdoor & Indoor panoramas) at this exact coordinate"
              >
                Google Street View ↗
              </a>
              <a
                href={realLoc.googleMapsPlaceUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="sims-3d-btn"
                style={{ textDecoration: 'none' }}
                title="Open Google Maps place page and indoor business photos"
              >
                Maps &amp; Indoor ↗
              </a>
              <button
                type="button"
                className="sims-3d-btn active"
                onClick={() => setRealViewOpen(false)}
              >
                ✕ 3D Stage
              </button>
            </div>
          </div>

          {/* Main Real Street-Level Viewport */}
          <div style={{ position: 'relative', flex: 1, minHeight: 0, overflow: 'hidden', background: '#07090d' }}>
            {googleEmbedSrc && realTab === 'google' ? (
              <iframe
                title={`Google Street View of ${activePlaceTitle}`}
                src={googleEmbedSrc}
                style={{ width: '100%', height: '100%', border: 0 }}
                allowFullScreen
                loading="lazy"
                referrerPolicy="no-referrer-when-downgrade"
              />
            ) : activeRealPhoto ? (
              <img
                src={activeRealPhoto.path}
                alt={`${activePlaceTitle} — ${activeRealPhoto.caption}`}
                style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
              />
            ) : (
              <div style={{ display: 'grid', placeItems: 'center', height: '100%', color: 'rgba(255,255,255,0.65)', fontSize: 13 }}>
                No cached street photograph for this spot yet — use Google Street View ↗ above.
              </div>
            )}

            {/* Real OSM Architectural Spec & Attribution Strip */}
            <div
              style={{
                position: 'absolute',
                left: 12,
                right: 12,
                bottom: 54,
                display: 'flex',
                alignItems: 'flex-end',
                justifyContent: 'space-between',
                gap: 12,
                flexWrap: 'wrap',
                pointerEvents: 'none',
              }}
            >
              <div
                style={{
                  background: 'rgba(10,12,18,0.86)',
                  backdropFilter: 'blur(10px)',
                  border: '1px solid rgba(255,255,255,0.14)',
                  borderRadius: 10,
                  padding: '8px 12px',
                  color: '#f2f0ea',
                  fontSize: 11,
                  maxWidth: 490,
                  pointerEvents: 'auto',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, marginBottom: 3 }}>
                  {realLoc.blueprint?.brand.logoPath ? (
                    <img
                      src={realLoc.blueprint.brand.logoPath}
                      alt=""
                      style={{ height: 18, maxWidth: 56, objectFit: 'contain', borderRadius: 3 }}
                    />
                  ) : (
                    <span
                      style={{
                        width: 10,
                        height: 10,
                        borderRadius: 3,
                        background: realLoc.color,
                        border: '1px solid rgba(255,255,255,0.4)',
                        display: 'inline-block',
                      }}
                    />
                  )}
                  <span>
                    Cloned 3D Twin · {realLoc.levels}-story {realLoc.material} ({realLoc.roofShape} roof)
                    {realLoc.blueprint?.brand.rating ? ` · ★ ${realLoc.blueprint.brand.rating.toFixed(1)}` : ''}
                    {realLoc.historic ? ' · Historic' : ''}
                  </span>
                </div>
                {realLoc.blueprint?.brand.signatureItems?.length ? (
                  <div style={{ color: '#d8ff3e', fontSize: 10.5, marginBottom: 3 }}>
                    Menu / Specialties:{' '}
                    {realLoc.blueprint.brand.signatureItems.slice(0, 3).join(' · ')}
                  </div>
                ) : null}
                {realLoc.blueprint?.brand.reviewQuotes?.[0]?.text ? (
                  <div style={{ color: 'rgba(242,240,234,0.82)', fontStyle: 'italic', marginBottom: 3 }}>
                    “{realLoc.blueprint.brand.reviewQuotes[0].text.slice(0, 125)}”
                  </div>
                ) : null}
                {realLoc.adjacentShops.length > 0 ? (
                  <div style={{ color: 'rgba(242,240,234,0.74)' }}>
                    Real block neighbors on {realLoc.streetName}: {realLoc.adjacentShops.slice(0, 4).join(' · ')}
                  </div>
                ) : (
                  <div style={{ color: 'rgba(242,240,234,0.74)' }}>
                    {realLoc.hub.osmBuildingCount} real OpenStreetMap buildings mapped in {realLoc.hub.name}
                  </div>
                )}
                {activeRealPhoto && realTab === 'open' ? (
                  <div style={{ marginTop: 4, fontSize: 10, color: 'rgba(242,240,234,0.58)' }}>
                    Photo: {activeRealPhoto.caption} ·{' '}
                    <a
                      href={activeRealPhoto.sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ color: '#d8ff3e', textDecoration: 'none' }}
                    >
                      {activeRealPhoto.source} ({activeRealPhoto.license})
                    </a>
                  </div>
                ) : null}
              </div>

              {/* Thumbnail Strip across multiple real local views */}
              {realTab === 'open' && realLoc.gallery.length > 1 ? (
                <div
                  style={{
                    display: 'flex',
                    gap: 6,
                    background: 'rgba(10,12,18,0.82)',
                    backdropFilter: 'blur(8px)',
                    padding: 5,
                    borderRadius: 10,
                    border: '1px solid rgba(255,255,255,0.14)',
                    pointerEvents: 'auto',
                  }}
                >
                  {realLoc.gallery.map((ph, idx) => (
                    <button
                      key={ph.id}
                      type="button"
                      onClick={() => setRealPhotoIdx(idx)}
                      title={`${ph.source}: ${ph.caption}`}
                      style={{
                        width: 58,
                        height: 38,
                        padding: 0,
                        borderRadius: 6,
                        overflow: 'hidden',
                        border: idx === realPhotoIdx % realLoc.gallery.length ? '2px solid #d8ff3e' : '1px solid rgba(255,255,255,0.22)',
                        cursor: 'pointer',
                        background: '#141820',
                      }}
                    >
                      <img src={ph.path} alt={ph.caption} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {/* GTA-Style Real-World GPS Street Radar HUD (top-right, collapsible) */}
      {!realViewOpen ? (
        <GeoRadarMiniMap
          resident={resident}
          hub={hub}
          status={status}
          nowMin={nowMin}
          day={day}
          neighbors={neighbors}
          realLoc={realLoc}
          realManifest={realManifest}
          getCameraAzimuth={() =>
            (rendererRef.current as { getCameraAzimuth?: () => number } | null)?.getCameraAzimuth?.() ?? 0
          }
          onSelectChannel={onSelectChannel}
          onOpenRealView={() => setRealViewOpen(true)}
        />
      ) : null}

      {/* Unobtrusive recenter pill shown only after moving/zooming the free camera */}
      {cameraMoved ? (
        <div className="sims-3d-controls" aria-label="Free 3D camera controls" style={{ zIndex: 20 }}>
          <button
            type="button"
            className="sims-3d-btn"
            title="Recenter camera on resident (or double-click / double-tap scene)"
            aria-label="Recenter camera"
            onClick={resetFreeCamera}
          >
            ↺ Reset
          </button>
        </div>
      ) : null}

      {/* Top-left Sims Action Queue */}
      <div className="sims-action-queue">
        <div className="sims-queue-now">
          <span className="icon">{poseIcon}</span>
          <div>
            <div className="kicker">
              {status.state === 'walking'
                ? `EN ROUTE · ${Math.round(status.progress * 100)}% TO ${status.toName.toUpperCase()} (${Math.max(1, Math.ceil(status.etaMinutes))} MIN)`
                : `ACTION · ${hub.name.toUpperCase()}`}
            </div>
            <div className="act">{vitals.activity}</div>
          </div>
        </div>
        {nextStop && nextStop.kind !== 'home' ? (
          <div className="sims-queue-next">
            NEXT: {nextStop.placeName} · {formatTownTime(nextStop.arrive)}
          </div>
        ) : null}
        {hoveredNpc ? (
          <div className="sims-hover-tip">
            Click to watch {hoveredNpc.name} ({formatCh(hoveredNpc.ch)})
          </div>
        ) : sceneNeighbors.length ? (
          <div className="sims-people-hint">
            {sceneNeighbors.length} neighbor{sceneNeighbors.length === 1 ? '' : 's'} nearby — click anyone to switch channel · drag, pan &amp; zoom freely
          </div>
        ) : null}
      </div>
    </div>
  );
}
