import {
  buildCharacterCameraRollManifest,
  buildCharacterIcsCalendar,
  buildGeotaggedCameraRollJpeg,
  calendarFeedUrlForChannel,
  parseJpegExifMetadata,
  resolvePublicCalendarUrl,
} from './calendarAndPhotosLogic';
import { calendarAndPhotosHandlers } from './calendarAndPhotos';

describe('RWR-2: RFC 5545 .ics Calendar Feed & Geotagged Camera-Roll EXIF Pipeline', () => {
  const hub = {
    _id: 'hubs:1',
    slug: 'charleston',
    order: 2,
    name: 'Charleston',
    city: 'Charleston',
    state: 'SC',
    lat: 32.7765,
    lng: -79.9311,
    agentCount: 1,
    places: [
      {
        id: 'p-coffee',
        name: 'Second State Coffee',
        kind: 'cafe',
        address: '70.5 Beaufain St, Charleston, SC',
        lat: 32.778912,
        lng: -79.936814,
      },
      {
        id: 'p-work',
        name: 'Harbor Design Collective',
        kind: 'office',
        address: '145 King St, Charleston, SC',
        lat: 32.779845,
        lng: -79.933412,
      },
    ],
    legs: [
      {
        from: 0,
        to: 1,
        distanceM: 420,
        durationS: 310,
        shape: [
          [32.778912, -79.936814],
          [32.77935, -79.9351],
          [32.779845, -79.933412],
        ],
      },
    ],
  };

  const resident = {
    _id: 'townsfolk:1',
    hubSlug: 'charleston',
    hubName: 'Charleston',
    idx: 0,
    channelNumber: 217,
    name: 'claire bennett',
    age: 29,
    role: 'Interior Designer',
    workplace: 'Harbor Design Collective',
    bio: 'Restores historic Charleston single houses.',
    traits: ['curious', 'detail-oriented'],
    color: '#d8ff3e',
    avatar: 'CB',
    homeName: '42 Tradd St · South of Broad',
    homeLat: 32.77391,
    homeLng: -79.93012,
    day: [
      {
        placeId: 'p-coffee',
        placeName: 'Second State Coffee',
        kind: 'cafe',
        arrive: 510,
        depart: 555,
        leg: 0,
        activity: 'espresso and fabric swatches',
      },
      {
        placeId: 'p-work',
        placeName: 'Harbor Design Collective',
        kind: 'office',
        arrive: 570,
        depart: 1020,
        leg: 0,
        activity: 'drafting millwork elevations',
      },
    ],
  };

  test('builds valid RFC 5545 VCALENDAR with VEVENT GEO coordinates, real street addresses, and zero private PII', () => {
    const ics = buildCharacterIcsCalendar({
      resident,
      hub,
      simMin: 25 * 1440 + 600,
      daysCount: 3,
    });

    expect(ics.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true);
    expect(ics).toContain('VERSION:2.0\r\n');
    expect(ics).toContain('BEGIN:VEVENT\r\n');
    expect(ics).toContain('Second State Coffee');
    expect(ics).toContain('Harbor Design Collective');
    expect(ics).toContain('GEO:32.77');
    expect(ics).toContain('END:VCALENDAR\r\n');
    expect(calendarFeedUrlForChannel(217)).toBe('https://aitown.tv/calendar/ch0217.ics');
    expect(resolvePublicCalendarUrl(217, 'claire.private@gmail.com')).toBe(
      'https://aitown.tv/calendar/ch0217.ics',
    );
    expect(resolvePublicCalendarUrl(217, 'https://aitown.tv/calendar/ch0217.ics')).toBe(
      'https://aitown.tv/calendar/ch0217.ics',
    );

    // Every physical line in a multi-byte UTF-8 ICS feed must be <= 75 octets and code-point clean
    const utf8Ics = buildCharacterIcsCalendar({
      resident: {
        ...resident,
        day: [
          {
            ...resident.day[0],
            activity:
              'café façade study · naïve résumé croquis · café façade study · naïve résumé croquis · café façade study',
          },
        ],
      },
      hub,
      simMin: 25 * 1440 + 600,
      daysCount: 2,
    });
    for (const physicalLine of utf8Ics.split('\r\n')) {
      expect(Buffer.byteLength(physicalLine, 'utf8')).toBeLessThanOrEqual(75);
      expect(physicalLine).not.toContain('\uFFFD');
    }
  });

  test('encodes valid baseline JPEG with binary TIFF/EXIF GPS DMS rationals, handset Make/Model, and zero AI tags', () => {
    const manifest = buildCharacterCameraRollManifest({
      resident,
      hub,
      simMin: 25 * 1440 + 900,
      count: 5,
    });
    expect(manifest.shots.length).toBeGreaterThanOrEqual(4);
    expect(manifest.hubSlug).toBe('charleston');
    expect(manifest.handset.make).toBeTruthy();
    expect(manifest.handset.model).toBeTruthy();

    const shot = manifest.shots[0];
    const jpeg = buildGeotaggedCameraRollJpeg(shot);

    // Valid JPEG SOI (FF D8), APP1 (FF E1), and EOI (FF D9)
    expect(jpeg[0]).toBe(0xff);
    expect(jpeg[1]).toBe(0xd8);
    expect(jpeg[2]).toBe(0xff);
    expect(jpeg[3]).toBe(0xe1);
    expect(jpeg[jpeg.length - 2]).toBe(0xff);
    expect(jpeg[jpeg.length - 1]).toBe(0xd9);

    const parsed = parseJpegExifMetadata(jpeg);
    expect(parsed.make).toBe(shot.make);
    expect(parsed.model).toBe(shot.model);
    expect(parsed.dateTimeOriginal).toBe(shot.exifDateTimeLocal);
    expect(Math.abs(parsed.lat - shot.lat)).toBeLessThan(0.0002);
    expect(Math.abs(parsed.lng - shot.lng)).toBeLessThan(0.0002);

    const ascii = Buffer.from(jpeg).toString('latin1');
    expect(ascii).not.toMatch(/AI Town|DeepSeek|OpenAI|Synthetic/i);
  });

  test('attaches .ics calendar URLs across hub residents and serves public ICS + admin photo manifest', async () => {
    const rows: Record<string, any[]> = {
      hubs: [{ ...hub }],
      townsfolk: [{ ...resident }],
      townEvents: [],
      geoMemories: [],
      feedPosts: [],
      adminAuditLog: [],
    };
    const fakeDb: any = {
      query: (t: string) => ({
        withIndex: (_idx: string, fn?: any) => {
          const preds: any[] = [];
          if (fn) {
            const b = {
              eq: (k: string, v: any) => {
                preds.push((r: any) => r[k] === v);
                return b;
              },
            };
            fn(b);
          }
          const filtered = (rows[t] ?? []).filter((r) => preds.every((p) => p(r)));
          return {
            collect: async () => filtered,
            first: async () => filtered[0] ?? null,
            unique: async () => filtered[0] ?? null,
            order: () => ({ take: async (n: number) => filtered.slice(0, n) }),
          };
        },
        collect: async () => rows[t] ?? [],
      }),
      patch: async (id: string, patch: any) => {
        for (const list of Object.values(rows)) {
          const hit = list.find((r) => r._id === id);
          if (hit) Object.assign(hit, patch);
        }
      },
      insert: async (t: string, doc: any) => {
        const id = `${t}:${(rows[t]?.length ?? 0) + 1}`;
        rows[t] = rows[t] ?? [];
        rows[t].push({ _id: id, ...doc });
        return id;
      },
    };

    const attached = await calendarAndPhotosHandlers.attachHubCalendars(fakeDb, {
      hubSlug: 'charleston',
      actor: 'admin',
      nowMs: 1_760_002_000_000,
    });
    expect(attached.residentsUpdated).toBe(1);
    expect(rows.townsfolk[0].googleCalendarId).toBe('https://aitown.tv/calendar/ch0217.ics');
    expect(rows.hubs[0].calendarCount).toBe(1);

    const pubIcs = await calendarAndPhotosHandlers.getPublicCharacterIcs(fakeDb, {
      channelNumber: 217,
      daysCount: 5,
    });
    expect(pubIcs.filename).toBe('aitown-ch0217.ics');
    expect(pubIcs.ics).toContain('BEGIN:VCALENDAR');
  });
});
