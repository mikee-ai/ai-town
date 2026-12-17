import { MINUTES_PER_DAY, dayOf } from './geometry';
import {
  buildCharacterDayLocationHistory,
  resolveChannelNumber,
  roundCoord,
  townMinuteToEasternTime,
  type LocationHubInput,
  type LocationResidentInput,
} from './locationHistoryLogic';

/**
 * Pure RFC 5545 iCalendar (`.ics`) Builder & Binary TIFF/EXIF Geotagged Camera-Roll
 * Baseline JPEG Encoder/Reader (`US-907`, `US-011`, `Gate P0 Criterion 8`).
 *
 * Zero Node-only imports so this module runs identically in Convex V8, browsers, and Jest.
 */

export interface HandsetProfile {
  make: string;
  model: string;
  filePrefix: 'PXL' | 'IMG';
  focalLengthHundredthsMm: number;
  fNumberTenths: number;
  isoBase: number;
}

const HANDSET_CATALOG: readonly HandsetProfile[] = [
  {
    make: 'Google',
    model: 'Pixel 7a',
    filePrefix: 'PXL',
    focalLengthHundredthsMm: 543,
    fNumberTenths: 19,
    isoBase: 92,
  },
  {
    make: 'Google',
    model: 'Pixel 6a',
    filePrefix: 'PXL',
    focalLengthHundredthsMm: 438,
    fNumberTenths: 17,
    isoBase: 84,
  },
  {
    make: 'Samsung',
    model: 'SM-A546U',
    filePrefix: 'IMG',
    focalLengthHundredthsMm: 523,
    fNumberTenths: 18,
    isoBase: 100,
  },
  {
    make: 'Motorola',
    model: 'XT2315-4',
    filePrefix: 'IMG',
    focalLengthHundredthsMm: 472,
    fNumberTenths: 18,
    isoBase: 112,
  },
  {
    make: 'Samsung',
    model: 'SM-S911U',
    filePrefix: 'IMG',
    focalLengthHundredthsMm: 630,
    fNumberTenths: 18,
    isoBase: 64,
  },
];

export function selectHandsetProfile(channelNumber: number): HandsetProfile {
  const idx = Math.abs(Math.floor(channelNumber) - 1) % HANDSET_CATALOG.length;
  return HANDSET_CATALOG[idx];
}

export function calendarFeedUrlForChannel(
  channelNumber: number,
  baseOrigin = 'https://aitown.tv',
): string {
  const cleanOrigin = baseOrigin.replace(/\/$/, '');
  const chPad = String(Math.max(1, Math.floor(channelNumber))).padStart(4, '0');
  return `${cleanOrigin}/calendar/ch${chPad}.ics`;
}

function escapeIcsText(raw: string): string {
  return raw
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

export function resolvePublicCalendarUrl(
  channelNumber: number,
  storedCalendarId?: string | null,
  baseOrigin = 'https://aitown.tv',
): string {
  const candidate = (storedCalendarId ?? '').trim();
  if (/^https?:\/\/[^@\s]+\.ics(?:\?.*)?$/i.test(candidate)) {
    return candidate;
  }
  return calendarFeedUrlForChannel(channelNumber, baseOrigin);
}

function utf8ByteLength(cp: string): number {
  const code = cp.codePointAt(0) ?? 0;
  if (code <= 0x7f) return 1;
  if (code <= 0x7ff) return 2;
  if (code <= 0xffff) return 3;
  return 4;
}

/** Fold RFC 5545 content lines to at most 75 UTF-8 octets without splitting code points. */
function foldIcsLine(line: string): string {
  const lines: string[] = [];
  let current = '';
  let currentBytes = 0;
  let maxOctets = 74;

  for (const ch of line) {
    const bLen = utf8ByteLength(ch);
    if (currentBytes + bLen > maxOctets && current.length > 0) {
      lines.push(current);
      current = ` ${ch}`;
      currentBytes = 1 + bLen;
      maxOctets = 74;
    } else {
      current += ch;
      currentBytes += bLen;
    }
  }
  if (current.length > 0 || lines.length === 0) {
    lines.push(current);
  }
  return lines.join('\r\n');
}

function formatIcsUtcTimestamp(epochMs: number): string {
  const d = new Date(epochMs);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`
  );
}

/**
 * Build a standards-compliant RFC 5545 `.ics` feed for a character's lived and upcoming
 * Carolinas schedule, including `GEO:lat;lng` and street `LOCATION` with zero private PII.
 */
export function buildCharacterIcsCalendar(opts: {
  resident: LocationResidentInput;
  hub: LocationHubInput & { order?: number };
  simMin: number;
  daysCount?: number;
  nowMs?: number;
}): string {
  const { resident, hub } = opts;
  const ch = resolveChannelNumber(resident, hub);
  const chPad = String(ch).padStart(4, '0');
  const daysCount = Math.min(Math.max(Math.floor(opts.daysCount ?? 7), 1), 21);
  const currentDay = dayOf(opts.simMin);
  const startDay = daysCount >= 3 ? currentDay - 1 : currentDay;
  const dtstamp = formatIcsUtcTimestamp(opts.nowMs ?? Date.now());

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//AI Town TV Carolinas//Character Schedule v1.0//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    foldIcsLine(`X-WR-CALNAME:${escapeIcsText(`${resident.name} (CH ${chPad} · ${hub.city}, ${hub.state})`)}`),
    'X-WR-TIMEZONE:America/New_York',
    foldIcsLine(
      `X-WR-CALDESC:${escapeIcsText(`Real-time ${hub.city}, ${hub.state} schedule and OpenStreetMap venue stops for ${resident.name}.`)}`,
    ),
  ];

  for (let i = 0; i < daysCount; i++) {
    const d = startDay + i;
    const dayHist = buildCharacterDayLocationHistory({
      resident,
      hub,
      dayNumber: d,
      upToMinuteOfDay: MINUTES_PER_DAY,
    });

    for (let vIdx = 0; vIdx < dayHist.visits.length; vIdx++) {
      const visit = dayHist.visits[vIdx];
      if (visit.semanticType === 'TYPE_HOME') continue;

      const prefix = visit.semanticType === 'TYPE_WORK' ? 'Work' : 'Visit';
      const summary = `${prefix}: ${visit.placeName}`;
      const descParts = [
        visit.activity ? `Activity: ${visit.activity}` : `Stop at ${visit.placeName}`,
        `Coordinates: ${visit.lat.toFixed(6)}, ${visit.lng.toFixed(6)}`,
        `Map: ${visit.osmUrl}`,
      ];

      lines.push(
        'BEGIN:VEVENT',
        foldIcsLine(`UID:ch${chPad}-d${d}-v${vIdx}@aitown.tv`),
        `DTSTAMP:${dtstamp}`,
        `DTSTART:${formatIcsUtcTimestamp(visit.startTimeMs)}`,
        `DTEND:${formatIcsUtcTimestamp(visit.endTimeMs)}`,
        foldIcsLine(`SUMMARY:${escapeIcsText(summary)}`),
        foldIcsLine(`LOCATION:${escapeIcsText(visit.address)}`),
        `GEO:${visit.lat.toFixed(6)};${visit.lng.toFixed(6)}`,
        foldIcsLine(`DESCRIPTION:${escapeIcsText(descParts.join('\n'))}`),
        'STATUS:CONFIRMED',
        'END:VEVENT',
      );
    }
  }

  lines.push('END:VCALENDAR');
  return `${lines.join('\r\n')}\r\n`;
}

export interface CameraRollShot {
  index: number;
  filename: string;
  placeName: string;
  address: string;
  caption: string;
  lat: number;
  lng: number;
  timestampMs: number;
  exifDateTimeLocal: string; // YYYY:MM:DD HH:MM:SS
  gpsDateStampUtc: string; // YYYY:MM:DD
  gpsTimeUtc: [number, number, number];
  make: string;
  model: string;
  focalLengthHundredthsMm: number;
  fNumberTenths: number;
  iso: number;
  rgbHint: [number, number, number];
}

function isoWithOffsetToExifLocal(iso: string): string {
  // iso is "YYYY-MM-DDTHH:MM:SS-05:00"
  const core = iso.slice(0, 19);
  return core.replace(/-/g, ':').replace('T', ' ');
}

function buildDcimFilename(prefix: 'PXL' | 'IMG', epochMs: number, salt: number): string {
  const d = new Date(epochMs);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const ymd = `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`;
  const hms = `${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}`;
  if (prefix === 'PXL') {
    const ms3 = String((salt * 137) % 1000).padStart(3, '0');
    return `PXL_${ymd}_${hms}${ms3}.jpg`;
  }
  return `IMG_${ymd}_${hms}.jpg`;
}

function venueColorSwatch(kind: string, salt: number): [number, number, number] {
  const shift = (salt % 5) * 6;
  switch (kind) {
    case 'park':
      return [76 + shift, 138 + shift, 84];
    case 'cafe':
    case 'bakery':
      return [168 + shift, 126, 88];
    case 'office':
      return [92, 118 + shift, 152];
    case 'restaurant':
    case 'bar':
      return [158, 96 + shift, 74];
    default:
      return [112 + shift, 128, 142];
  }
}

/**
 * Generate a 4-8 photo geotagged camera-roll manifest (`Gate P0 Criterion 8` + `US-907`)
 * anchored strictly to the character's lived Carolinas venue visits.
 */
export function buildCharacterCameraRollManifest(opts: {
  resident: LocationResidentInput;
  hub: LocationHubInput & { order?: number };
  simMin: number;
  count?: number;
}): {
  channelNumber: number;
  characterName: string;
  hubSlug: string;
  handset: HandsetProfile;
  calendarUrl: string;
  shots: CameraRollShot[];
} {
  const { resident, hub } = opts;
  const ch = resolveChannelNumber(resident, hub);
  const handset = selectHandsetProfile(ch);
  const targetCount = Math.min(Math.max(Math.floor(opts.count ?? 6), 4), 8);
  const currentDay = dayOf(opts.simMin);

  const shots: CameraRollShot[] = [];
  for (let back = 0; back < 10 && shots.length < targetCount; back++) {
    const d = currentDay - back;
    const dayHist = buildCharacterDayLocationHistory({
      resident,
      hub,
      dayNumber: d,
      upToMinuteOfDay: MINUTES_PER_DAY,
    });
    for (let vIdx = dayHist.visits.length - 1; vIdx >= 0 && shots.length < targetCount; vIdx--) {
      const v = dayHist.visits[vIdx];
      if (v.semanticType === 'TYPE_HOME') continue;
      const salt = shots.length + 1 + resident.idx * 7 + back * 13;
      const snapMinute = Math.min(
        v.endMinute - 1,
        v.startMinute + Math.max(3, Math.floor(v.durationMinutes * 0.42)),
      );
      const snapTime = townMinuteToEasternTime(d, snapMinute);
      const jitterLat = Math.sin(salt * 19.7) * 0.000028;
      const jitterLng = Math.cos(salt * 23.3) * 0.000028;
      const lat = roundCoord(v.lat + jitterLat);
      const lng = roundCoord(v.lng + jitterLng);
      const utcDate = new Date(snapTime.epochMs);
      const pad2 = (n: number) => String(n).padStart(2, '0');

      shots.push({
        index: shots.length,
        filename: buildDcimFilename(handset.filePrefix, snapTime.epochMs, salt),
        placeName: v.placeName,
        address: v.address,
        caption: v.activity ? `${v.placeName}: ${v.activity}` : `Out at ${v.placeName} in ${hub.city}`,
        lat,
        lng,
        timestampMs: snapTime.epochMs,
        exifDateTimeLocal: isoWithOffsetToExifLocal(snapTime.iso),
        gpsDateStampUtc: `${utcDate.getUTCFullYear()}:${pad2(utcDate.getUTCMonth() + 1)}:${pad2(utcDate.getUTCDate())}`,
        gpsTimeUtc: [utcDate.getUTCHours(), utcDate.getUTCMinutes(), utcDate.getUTCSeconds()],
        make: handset.make,
        model: handset.model,
        focalLengthHundredthsMm: handset.focalLengthHundredthsMm,
        fNumberTenths: handset.fNumberTenths,
        iso: handset.isoBase + ((salt * 17) % 180),
        rgbHint: venueColorSwatch(v.kind, salt),
      });
    }
  }

  return {
    channelNumber: ch,
    characterName: resident.name,
    hubSlug: hub.slug,
    handset,
    calendarUrl: calendarFeedUrlForChannel(ch),
    shots,
  };
}

/* ==================== BINARY TIFF/EXIF + BASELINE JPEG CODEC ==================== */

function asciiBytes(str: string, withNull = true): Uint8Array {
  const len = str.length + (withNull ? 1 : 0);
  const out = new Uint8Array(len);
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i) & 0x7f;
  }
  if (withNull) out[str.length] = 0;
  return out;
}

function degToDmsRationals(absDeg: number): [number, number, number, number, number, number] {
  let deg = Math.floor(absDeg);
  const remMin = (absDeg - deg) * 60;
  let min = Math.floor(remMin);
  let secTenThousandths = Math.round((remMin - min) * 60 * 10_000);
  if (secTenThousandths >= 600_000) {
    secTenThousandths = 0;
    min += 1;
  }
  if (min >= 60) {
    min = 0;
    deg += 1;
  }
  return [deg, 1, min, 1, secTenThousandths, 10_000];
}

interface TiffEntrySpec {
  tag: number;
  type: 1 | 2 | 3 | 4 | 5 | 7; // BYTE=1, ASCII=2, SHORT=3, LONG=4, RATIONAL=5, UNDEFINED=7
  count: number;
  inlineOrData: Uint8Array;
}

function u16le(val: number): Uint8Array {
  return new Uint8Array([val & 0xff, (val >>> 8) & 0xff]);
}

function u32le(val: number): Uint8Array {
  return new Uint8Array([
    val & 0xff,
    (val >>> 8) & 0xff,
    (val >>> 16) & 0xff,
    (val >>> 24) & 0xff,
  ]);
}

function rationalArrayLe(pairs: number[]): Uint8Array {
  const buf = new Uint8Array(pairs.length * 4);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < pairs.length; i++) {
    dv.setUint32(i * 4, pairs[i] >>> 0, true);
  }
  return buf;
}

function serializeIfd(baseOffset: number, entries: TiffEntrySpec[]): Uint8Array {
  const sorted = [...entries].sort((a, b) => a.tag - b.tag);
  const headerSize = 2 + sorted.length * 12 + 4;
  let heapCursor = baseOffset + headerSize;
  const heapChunks: Uint8Array[] = [];

  const table = new Uint8Array(headerSize);
  const dv = new DataView(table.buffer);
  dv.setUint16(0, sorted.length, true);

  sorted.forEach((e, idx) => {
    const pos = 2 + idx * 12;
    dv.setUint16(pos, e.tag, true);
    dv.setUint16(pos + 2, e.type, true);
    dv.setUint32(pos + 4, e.count, true);
    if (e.inlineOrData.length <= 4) {
      for (let b = 0; b < e.inlineOrData.length; b++) {
        table[pos + 8 + b] = e.inlineOrData[b];
      }
    } else {
      dv.setUint32(pos + 8, heapCursor, true);
      const paddedLen = e.inlineOrData.length + (e.inlineOrData.length % 2);
      const chunk = new Uint8Array(paddedLen);
      chunk.set(e.inlineOrData);
      heapChunks.push(chunk);
      heapCursor += paddedLen;
    }
  });

  dv.setUint32(2 + sorted.length * 12, 0, true); // next IFD = 0

  const totalLen = headerSize + heapChunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(totalLen);
  out.set(table, 0);
  let writeAt = headerSize;
  for (const ch of heapChunks) {
    out.set(ch, writeAt);
    writeAt += ch.length;
  }
  return out;
}

/** Build little-endian TIFF/EXIF `APP1` segment (`FF E1 <len> Exif\0\0 ...`). */
export function buildExifApp1Segment(shot: CameraRollShot): Uint8Array {
  const makeBytes = asciiBytes(shot.make, true);
  const modelBytes = asciiBytes(shot.model, true);
  const dtBytes = asciiBytes(shot.exifDateTimeLocal, true);
  const gpsDateBytes = asciiBytes(shot.gpsDateStampUtc, true);

  // Measure IFD0 size first (5 entries -> 2 + 60 + 4 = 66 bytes + heap for make/model if > 4 bytes)
  const dummyIfd0 = serializeIfd(8, [
    { tag: 0x010f, type: 2, count: makeBytes.length, inlineOrData: makeBytes },
    { tag: 0x0110, type: 2, count: modelBytes.length, inlineOrData: modelBytes },
    { tag: 0x0112, type: 3, count: 1, inlineOrData: u16le(1) },
    { tag: 0x8769, type: 4, count: 1, inlineOrData: u32le(0) },
    { tag: 0x8825, type: 4, count: 1, inlineOrData: u32le(0) },
  ]);

  const exifIfdOffset = 8 + dummyIfd0.length;
  const exifIfd = serializeIfd(exifIfdOffset, [
    {
      tag: 0x829d,
      type: 5,
      count: 1,
      inlineOrData: rationalArrayLe([shot.fNumberTenths, 10]),
    },
    { tag: 0x8827, type: 3, count: 1, inlineOrData: u16le(shot.iso) },
    { tag: 0x9000, type: 7, count: 4, inlineOrData: asciiBytes('0230', false) },
    { tag: 0x9003, type: 2, count: dtBytes.length, inlineOrData: dtBytes },
    { tag: 0x9004, type: 2, count: dtBytes.length, inlineOrData: dtBytes },
    { tag: 0x9101, type: 7, count: 4, inlineOrData: new Uint8Array([1, 2, 3, 0]) },
    {
      tag: 0x920a,
      type: 5,
      count: 1,
      inlineOrData: rationalArrayLe([shot.focalLengthHundredthsMm, 100]),
    },
    { tag: 0xa001, type: 3, count: 1, inlineOrData: u16le(1) },
    { tag: 0xa002, type: 4, count: 1, inlineOrData: u32le(8) },
    { tag: 0xa003, type: 4, count: 1, inlineOrData: u32le(8) },
  ]);

  const gpsIfdOffset = exifIfdOffset + exifIfd.length;
  const latRef = asciiBytes(shot.lat >= 0 ? 'N' : 'S', true);
  const lngRef = asciiBytes(shot.lng >= 0 ? 'E' : 'W', true);
  const latDms = degToDmsRationals(Math.abs(shot.lat));
  const lngDms = degToDmsRationals(Math.abs(shot.lng));
  const [uh, um, us] = shot.gpsTimeUtc;

  const gpsIfd = serializeIfd(gpsIfdOffset, [
    { tag: 0x0000, type: 1, count: 4, inlineOrData: new Uint8Array([2, 3, 0, 0]) },
    { tag: 0x0001, type: 2, count: 2, inlineOrData: latRef },
    { tag: 0x0002, type: 5, count: 3, inlineOrData: rationalArrayLe(latDms) },
    { tag: 0x0003, type: 2, count: 2, inlineOrData: lngRef },
    { tag: 0x0004, type: 5, count: 3, inlineOrData: rationalArrayLe(lngDms) },
    { tag: 0x0007, type: 5, count: 3, inlineOrData: rationalArrayLe([uh, 1, um, 1, us, 1]) },
    { tag: 0x001d, type: 2, count: gpsDateBytes.length, inlineOrData: gpsDateBytes },
  ]);

  const realIfd0 = serializeIfd(8, [
    { tag: 0x010f, type: 2, count: makeBytes.length, inlineOrData: makeBytes },
    { tag: 0x0110, type: 2, count: modelBytes.length, inlineOrData: modelBytes },
    { tag: 0x0112, type: 3, count: 1, inlineOrData: u16le(1) },
    { tag: 0x8769, type: 4, count: 1, inlineOrData: u32le(exifIfdOffset) },
    { tag: 0x8825, type: 4, count: 1, inlineOrData: u32le(gpsIfdOffset) },
  ]);

  const tiffHeader = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
  const exifPrefix = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]); // "Exif\0\0"
  const payloadLen =
    exifPrefix.length + tiffHeader.length + realIfd0.length + exifIfd.length + gpsIfd.length;
  const segLen = payloadLen + 2;

  const seg = new Uint8Array(2 + segLen);
  seg[0] = 0xff;
  seg[1] = 0xe1;
  seg[2] = (segLen >>> 8) & 0xff;
  seg[3] = segLen & 0xff;
  let off = 4;
  for (const part of [exifPrefix, tiffHeader, realIfd0, exifIfd, gpsIfd]) {
    seg.set(part, off);
    off += part.length;
  }
  return seg;
}

// Standard ISO/IEC 10918-1 Annex K DC luminance codes for categories 0..11
const DC_CODE_BITS: ReadonlyArray<[number, number]> = [
  [0b00, 2],
  [0b010, 3],
  [0b011, 3],
  [0b100, 3],
  [0b101, 3],
  [0b110, 3],
  [0b1110, 4],
  [0b11110, 5],
  [0b111110, 6],
  [0b1111110, 7],
  [0b11111110, 8],
  [0b111111110, 9],
];

function encodeScanSingleMcuYCbCr(r: number, g: number, b: number): Uint8Array {
  const y = Math.round(0.299 * r + 0.587 * g + 0.114 * b) - 128;
  const cb = Math.round(-0.168736 * r - 0.331264 * g + 0.5 * b);
  const cr = Math.round(0.5 * r - 0.418688 * g - 0.081312 * b);

  // With quant[0] = 8 and 8x8 DCT scale = 8, DC coefficient equals pixel shift directly
  const dcValues = [
    Math.max(-120, Math.min(120, y)),
    Math.max(-120, Math.min(120, cb)),
    Math.max(-120, Math.min(120, cr)),
  ];

  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  for (const dc of dcValues) {
    if (dc === 0) {
      const [code, clen] = DC_CODE_BITS[0];
      pushBits(code, clen);
    } else {
      const absV = Math.abs(dc);
      const cat = Math.floor(Math.log2(absV)) + 1;
      const [code, clen] = DC_CODE_BITS[cat];
      pushBits(code, clen);
      const amp = dc > 0 ? dc : (1 << cat) - 1 + dc;
      pushBits(amp, cat);
    }
    // 1-bit EOB (0) from minimal AC table
    pushBits(0, 1);
  }

  while (bits.length % 8 !== 0) {
    bits.push(1);
  }

  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let k = 0; k < 8; k++) {
      byte = (byte << 1) | bits[i + k];
    }
    out.push(byte);
    if (byte === 0xff) out.push(0x00); // JPEG byte stuffing
  }
  return new Uint8Array(out);
}

/**
 * Encode a valid 8x8 baseline YCbCr JPEG carrying binary EXIF GPS + handset metadata.
 */
export function buildGeotaggedCameraRollJpeg(shot: CameraRollShot): Uint8Array {
  const soi = new Uint8Array([0xff, 0xd8]);
  const app1 = buildExifApp1Segment(shot);

  // DQT (table 0, all 8s so DC coefficient maps 1:1 with level shift)
  const dqt = new Uint8Array(69);
  dqt.set([0xff, 0xdb, 0x00, 0x43, 0x00], 0);
  dqt.fill(8, 5);

  // SOF0: 8-bit, 8x8, 3 components (Y=1, Cb=2, Cr=3), 1x1 sampling, quant table 0
  const sof0 = new Uint8Array([
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x08, 0x00, 0x08, 0x03,
    0x01, 0x11, 0x00,
    0x02, 0x11, 0x00,
    0x03, 0x11, 0x00,
  ]);

  // DHT DC table 0 (Annex K luminance DC: 12 symbols)
  const dhtDc = new Uint8Array([
    0xff, 0xc4, 0x00, 0x1f, 0x00,
    0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0,
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
  ]);

  // DHT AC table 0 (minimal 1-symbol EOB=0x00 -> 1-bit code 0)
  const dhtAc = new Uint8Array([
    0xff, 0xc4, 0x00, 0x14, 0x10,
    1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0x00,
  ]);

  // SOS: 3 components all using DC 0 / AC 0
  const sos = new Uint8Array([
    0xff, 0xda, 0x00, 0x0c, 0x03,
    0x01, 0x00,
    0x02, 0x00,
    0x03, 0x00,
    0x00, 0x3f, 0x00,
  ]);

  const [r, g, b] = shot.rgbHint;
  const scan = encodeScanSingleMcuYCbCr(r, g, b);
  const eoi = new Uint8Array([0xff, 0xd9]);

  const parts = [soi, app1, dqt, sof0, dhtDc, dhtAc, sos, scan, eoi];
  const total = parts.reduce((s, p) => s + p.length, 0);
  const jpeg = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    jpeg.set(p, pos);
    pos += p.length;
  }
  return jpeg;
}

function readAsciiAt(tiff: Uint8Array, offset: number, count: number): string {
  let out = '';
  for (let i = 0; i < count; i++) {
    const ch = tiff[offset + i];
    if (!ch) break;
    out += String.fromCharCode(ch);
  }
  return out;
}

function readDmsTriplet(dv: DataView, offset: number): number {
  const dNum = dv.getUint32(offset, true);
  const dDen = dv.getUint32(offset + 4, true) || 1;
  const mNum = dv.getUint32(offset + 8, true);
  const mDen = dv.getUint32(offset + 12, true) || 1;
  const sNum = dv.getUint32(offset + 16, true);
  const sDen = dv.getUint32(offset + 20, true) || 1;
  return dNum / dDen + mNum / mDen / 60 + sNum / sDen / 3600;
}

/** Parse binary TIFF/EXIF metadata back out of a JPEG byte buffer for verification. */
export function parseJpegExifMetadata(jpeg: Uint8Array): {
  make: string;
  model: string;
  dateTimeOriginal: string;
  lat: number;
  lng: number;
} {
  if (jpeg.length < 20 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    throw new Error('Invalid JPEG SOI header');
  }
  let pos = 2;
  while (pos + 4 < jpeg.length && jpeg[pos] === 0xff) {
    const marker = jpeg[pos + 1];
    const segLen = (jpeg[pos + 2] << 8) | jpeg[pos + 3];
    if (
      marker === 0xe1 &&
      jpeg[pos + 4] === 0x45 &&
      jpeg[pos + 5] === 0x78 &&
      jpeg[pos + 6] === 0x69 &&
      jpeg[pos + 7] === 0x66
    ) {
      const tiff = jpeg.subarray(pos + 10, pos + 2 + segLen);
      const dv = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
      const le = tiff[0] === 0x49 && tiff[1] === 0x49;
      if (!le) throw new Error('Expected little-endian TIFF header');

      const ifd0Offset = dv.getUint32(4, true);
      const ifd0Count = dv.getUint16(ifd0Offset, true);
      let make = '';
      let model = '';
      let exifPtr = 0;
      let gpsPtr = 0;

      for (let i = 0; i < ifd0Count; i++) {
        const ep = ifd0Offset + 2 + i * 12;
        const tag = dv.getUint16(ep, true);
        const count = dv.getUint32(ep + 4, true);
        const valOrOff = count <= 4 ? ep + 8 : dv.getUint32(ep + 8, true);
        if (tag === 0x010f) make = readAsciiAt(tiff, valOrOff, count);
        else if (tag === 0x0110) model = readAsciiAt(tiff, valOrOff, count);
        else if (tag === 0x8769) exifPtr = dv.getUint32(ep + 8, true);
        else if (tag === 0x8825) gpsPtr = dv.getUint32(ep + 8, true);
      }

      let dateTimeOriginal = '';
      if (exifPtr > 0) {
        const eCount = dv.getUint16(exifPtr, true);
        for (let i = 0; i < eCount; i++) {
          const ep = exifPtr + 2 + i * 12;
          const tag = dv.getUint16(ep, true);
          const count = dv.getUint32(ep + 4, true);
          if (tag === 0x9003) {
            const off = count <= 4 ? ep + 8 : dv.getUint32(ep + 8, true);
            dateTimeOriginal = readAsciiAt(tiff, off, count);
          }
        }
      }

      let latRef = 'N';
      let lngRef = 'E';
      let latAbs = 0;
      let lngAbs = 0;
      if (gpsPtr > 0) {
        const gCount = dv.getUint16(gpsPtr, true);
        for (let i = 0; i < gCount; i++) {
          const ep = gpsPtr + 2 + i * 12;
          const tag = dv.getUint16(ep, true);
          const count = dv.getUint32(ep + 4, true);
          if (tag === 0x0001) latRef = readAsciiAt(tiff, ep + 8, count) || 'N';
          else if (tag === 0x0002) latAbs = readDmsTriplet(dv, dv.getUint32(ep + 8, true));
          else if (tag === 0x0003) lngRef = readAsciiAt(tiff, ep + 8, count) || 'E';
          else if (tag === 0x0004) lngAbs = readDmsTriplet(dv, dv.getUint32(ep + 8, true));
        }
      }

      return {
        make,
        model,
        dateTimeOriginal,
        lat: latRef === 'S' ? -latAbs : latAbs,
        lng: lngRef === 'W' ? -lngAbs : lngAbs,
      };
    }
    pos += 2 + segLen;
  }
  throw new Error('No EXIF APP1 segment found in JPEG');
}

export function uint8ToBase64(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const trip = (b0 << 16) | (b1 << 8) | b2;
    out += alphabet[(trip >>> 18) & 63];
    out += alphabet[(trip >>> 12) & 63];
    out += i + 1 < bytes.length ? alphabet[(trip >>> 6) & 63] : '=';
    out += i + 2 < bytes.length ? alphabet[trip & 63] : '=';
  }
  return out;
}

export function base64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}
