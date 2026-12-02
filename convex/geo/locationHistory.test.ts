import {
  bearingDegrees,
  buildCharacterDayLocationHistory,
  buildCharacterGpxTrack,
  buildGoogleSemanticTimelineJson,
  computeLiveGpsFix,
  haversineMeters,
  parseLocationHistoryImport,
} from './locationHistoryLogic';

const SAMPLE_HUB = {
  slug: 'charlotte',
  name: 'Charlotte',
  city: 'Charlotte',
  state: 'NC',
  lat: 35.227085,
  lng: -80.843124,
  places: [
    {
      id: 'place-cafe',
      name: 'Queen City Espresso',
      kind: 'cafe',
      address: '214 N Tryon St, Charlotte, NC',
      lat: 35.22841,
      lng: -80.84192,
      osm: 'node/1001',
    },
    {
      id: 'place-studio',
      name: 'Tryon Architecture Studio',
      kind: 'office',
      address: '400 S Tryon St, Charlotte, NC',
      lat: 35.22462,
      lng: -80.84641,
      osm: 'way/2002',
    },
  ],
  legs: [
    {
      from: 0,
      to: 1,
      distanceM: 580,
      durationS: 420,
      shape: [
        [35.22841, -80.84192],
        [35.22685, -80.84385],
        [35.22462, -80.84641],
      ],
    },
  ],
};

const SAMPLE_RESIDENT = {
  idx: 1,
  channelNumber: 110,
  name: 'Elena Vance',
  role: 'Architect',
  workplace: 'Tryon Architecture Studio',
  homeName: '312 W 5th St · Fourth Ward',
  homeLat: 35.22988,
  homeLng: -80.84512,
  day: [
    {
      placeId: 'place-cafe',
      placeName: 'Queen City Espresso',
      kind: 'cafe',
      arrive: 480, // 8:00 AM
      depart: 525, // 8:45 AM
      leg: -1,
      activity: 'morning cortado',
    },
    {
      placeId: 'place-studio',
      placeName: 'Tryon Architecture Studio',
      kind: 'office',
      arrive: 540, // 9:00 AM
      depart: 1020, // 5:00 PM
      leg: 0,
      reverse: false,
      activity: 'drafting courtyard elevations',
    },
  ],
};

describe('GLH-1: Pure WGS84 GPS & Google Location History Engine', () => {
  test('computes WGS84 Haversine meters and compass bearings accurately against geodesic reference', () => {
    // 1 degree of latitude near 35N is ~111,195 m
    const dNorth = haversineMeters(35.0, -80.0, 36.0, -80.0);
    expect(dNorth).toBeGreaterThan(111_000);
    expect(dNorth).toBeLessThan(111_400);

    expect(bearingDegrees(35.0, -80.0, 36.0, -80.0)).toBeCloseTo(0, 1);
    expect(bearingDegrees(35.0, -80.0, 35.0, -79.0)).toBeCloseTo(90, 0);
    expect(bearingDegrees(36.0, -80.0, 35.0, -80.0)).toBeCloseTo(180, 1);
  });

  test('synthesizes real-GPS placeVisits, OSRM walking waypoints, E7 coords, and live fix', () => {
    const dayHistory = buildCharacterDayLocationHistory({
      resident: SAMPLE_RESIDENT,
      hub: SAMPLE_HUB,
      dayNumber: 20, // Sunday/Monday relative to TOWN_EPOCH
      upToMinuteOfDay: 780, // 1:00 PM
    });

    expect(dayHistory.visits.length).toBeGreaterThanOrEqual(3); // Home -> Cafe -> Work
    for (const v of dayHistory.visits) {
      expect(v.lat).toBeGreaterThan(35.2);
      expect(v.lat).toBeLessThan(35.25);
      expect(v.lng).toBeGreaterThan(-80.86);
      expect(v.lng).toBeLessThan(-80.83);
      expect(v.latE7).toBe(Math.round(v.lat * 1e7));
      expect(v.lngE7).toBe(Math.round(v.lng * 1e7));
    }
    const workVisit = dayHistory.visits.find(
      (v) => v.placeName === 'Tryon Architecture Studio',
    );
    expect(workVisit?.semanticType).toBe('TYPE_WORK');
    expect(workVisit?.address).toContain('Tryon St');

    expect(dayHistory.activities.length).toBeGreaterThanOrEqual(1);
    const osrmWalk = dayHistory.activities[0];
    expect(osrmWalk.activityType).toBe('WALKING');
    expect(osrmWalk.distanceMeters).toBeGreaterThan(400);
    expect(osrmWalk.waypoints.length).toBeGreaterThanOrEqual(3);

    const walkMidMin = Math.floor((osrmWalk.startMinute + osrmWalk.endMinute) / 2);
    const liveFix = computeLiveGpsFix(SAMPLE_RESIDENT, SAMPLE_HUB, 20 * 1440 + walkMidMin);
    expect(liveFix.activityType).toBe('WALKING');
    expect(liveFix.lat).toBeGreaterThan(35.224);
    expect(liveFix.lng).toBeLessThan(-80.841);
    expect(liveFix.osmUrl).toContain('openstreetmap.org');
  });

  test('roundtrips Google Semantic Timeline.json, Takeout Records.json (E7), and GPX 1.1 while rejecting Null Island', () => {
    const dayHistory = buildCharacterDayLocationHistory({
      resident: SAMPLE_RESIDENT,
      hub: SAMPLE_HUB,
      dayNumber: 20,
    });

    const timelineJson = buildGoogleSemanticTimelineJson('Elena Vance', 110, [dayHistory]);
    expect(timelineJson.semanticSegments.length).toBeGreaterThanOrEqual(4);
    expect(timelineJson.rawSignals.length).toBeGreaterThanOrEqual(4);

    const parsedSemantic = parseLocationHistoryImport(JSON.stringify(timelineJson));
    expect(parsedSemantic.format).toBe('google_timeline_semantic');
    expect(parsedSemantic.fixes.length).toBeGreaterThanOrEqual(4);
    expect(parsedSemantic.fixes[0].lat).toBeCloseTo(SAMPLE_RESIDENT.homeLat, 3);

    const gpxXml = buildCharacterGpxTrack('Elena Vance', 110, [dayHistory]);
    expect(gpxXml).toContain('<gpx version="1.1"');
    expect(gpxXml).toContain('<trkpt lat="35.22');
    const parsedGpx = parseLocationHistoryImport(gpxXml);
    expect(parsedGpx.format).toBe('gpx');
    expect(parsedGpx.fixes.length).toBeGreaterThanOrEqual(4);

    // Classic Google Takeout Records.json with latitudeE7 / longitudeE7
    const takeoutRaw = JSON.stringify({
      locations: [
        {
          latitudeE7: 352270850,
          longitudeE7: -808431240,
          accuracy: 8,
          velocity: 1.3,
          heading: 142,
          timestamp: '2026-11-25T14:15:00.000Z',
        },
      ],
    });
    const parsedTakeout = parseLocationHistoryImport(takeoutRaw);
    expect(parsedTakeout.format).toBe('google_takeout_records');
    expect(parsedTakeout.fixes).toHaveLength(1);
    expect(parsedTakeout.fixes[0].lat).toBeCloseTo(35.227085, 6);
    expect(parsedTakeout.fixes[0].lng).toBeCloseTo(-80.843124, 6);

    // Rejects Null Island (0, 0) and out-of-range coordinates
    expect(() =>
      parseLocationHistoryImport(
        JSON.stringify({
          locations: [{ latitudeE7: 0, longitudeE7: 0, timestamp: '2026-11-25T14:15:00Z' }],
        }),
      ),
    ).toThrow(/Null Island|valid GPS/i);
  });
});

describe('GLH-2: Convex Location History Handlers (1,620 attachment, cron tick, import, public/admin read)', () => {
  test('attaches Google Location History across hub residents, records live GPS checkpoints, and imports Takeout/phone-farm fixes', async () => {
    const { locationHistoryHandlers } = await import('./locationHistory');
    const rows: Record<string, any[]> = {
      hubs: [{ _id: 'hubs:1', order: 0, agentCount: 1, ...SAMPLE_HUB }],
      townsfolk: [
        {
          _id: 'townsfolk:1',
          hubSlug: 'charlotte',
          hubName: 'Charlotte',
          age: 31,
          bio: 'Architect',
          traits: ['observant'],
          color: '#d8ff3e',
          avatar: 'EV',
          ...SAMPLE_RESIDENT,
        },
      ],
      characterLocationHistory: [],
      characterGmails: [],
      characterEsims: [],
      adminAuditLog: [],
    };
    let seq = 10;
    const fakeDb: any = {
      query(table: string) {
        let list = [...(rows[table] ?? [])];
        const qObj = {
          withIndex(_idx: string, fn?: (q: any) => any) {
            if (fn) {
              const preds: Array<(r: any) => boolean> = [];
              const b = {
                eq: (k: string, v: any) => {
                  preds.push((r) => r[k] === v);
                  return b;
                },
                gte: (k: string, v: any) => {
                  preds.push((r) => r[k] >= v);
                  return b;
                },
                lt: (k: string, v: any) => {
                  preds.push((r) => r[k] < v);
                  return b;
                },
              };
              fn(b);
              list = list.filter((r) => preds.every((p) => p(r)));
            }
            return qObj;
          },
          order(dir: 'asc' | 'desc') {
            list.sort((a, b) => {
              const av = a.timestampMs ?? a.channelNumber ?? 0;
              const bv = b.timestampMs ?? b.channelNumber ?? 0;
              return dir === 'desc' ? bv - av : av - bv;
            });
            return qObj;
          },
          take: async (n: number) => list.slice(0, n),
          collect: async () => [...list],
          first: async () => list[0] ?? null,
          unique: async () => list[0] ?? null,
        };
        return qObj;
      },
      async insert(table: string, doc: any) {
        const _id = `${table}:${seq++}`;
        rows[table].push({ _id, ...doc });
        return _id;
      },
      async patch(id: string, patch: any) {
        for (const list of Object.values(rows)) {
          const hit = list.find((r) => r._id === id);
          if (hit) Object.assign(hit, patch);
        }
      },
      async delete(id: string) {
        for (const key of Object.keys(rows)) {
          const idx = rows[key].findIndex((r) => r._id === id);
          if (idx >= 0) rows[key].splice(idx, 1);
        }
      },
    };

    const attached = await locationHistoryHandlers.attachHubLocationHistory(fakeDb, {
      hubSlug: 'charlotte',
      seedCheckpoints: true,
      nowMs: 1_764_250_000_000,
    });
    expect(attached.residentsAttached).toBe(1);
    expect(rows.townsfolk[0].locationHistoryAttached).toBe(true);
    expect(rows.townsfolk[0].lastGpsLat).toBeGreaterThan(35.2);
    expect(rows.characterLocationHistory.length).toBeGreaterThanOrEqual(1);

    const imported = await locationHistoryHandlers.importLocationHistory(fakeDb, {
      channelNumber: 110,
      payload: JSON.stringify([
        {
          lat: 35.2275,
          lon: -80.8435,
          t_ms: 1_764_251_000_000,
          accuracy_m: 4.2,
          speed_mps: 1.25,
          bearing_deg: 95,
          road: 'N Tryon St',
          device_id: 'phone-1',
        },
      ]),
      nowMs: 1_764_251_100_000,
    });
    expect(imported.importedCount).toBe(1);
    expect(imported.format).toBe('phone_farm_fixes');

    const pubView = await locationHistoryHandlers.getCharacterLocationHistory(fakeDb, {
      channelNumber: 110,
      daysCount: 3,
      nowMs: 1_764_252_000_000,
    });
    expect(pubView.attached).toBe(true);
    expect(pubView.days).toHaveLength(3);
    expect(pubView.recordedFixes.length).toBeGreaterThanOrEqual(2);
    expect(pubView.liveFix.lat).toBeGreaterThan(35.2);

    // Direct single-point GPS check-in & GPX/Timeline export
    const checkin = await locationHistoryHandlers.recordCharacterGpsFix(fakeDb, {
      channelNumber: 110,
      lat: 35.2265,
      lng: -80.8442,
      accuracyM: 3.9,
      speedMps: 1.15,
      bearingDeg: 210,
      placeName: 'Tryon Plaza Crosswalk',
      deviceId: 'phone-1',
      nowMs: 1_764_253_000_000,
    });
    expect(checkin.placeName).toBe('Tryon Plaza Crosswalk');

    const exportedGpx = await locationHistoryHandlers.exportCharacterLocationHistory(fakeDb, {
      channelNumber: 110,
      daysCount: 2,
      format: 'gpx',
      nowMs: 1_764_253_500_000,
    });
    expect(exportedGpx.format).toBe('gpx');
    expect(exportedGpx.body).toContain('Tryon Plaza Crosswalk');

    const exportedTimeline = await locationHistoryHandlers.exportCharacterLocationHistory(fakeDb, {
      channelNumber: 110,
      daysCount: 2,
      format: 'timeline',
      nowMs: 1_764_253_500_000,
    });
    expect(exportedTimeline.format).toBe('timeline');
    expect(exportedTimeline.body).toContain('semanticSegments');

    // FG-3: L6 metro geo-fence rejects out-of-metro coordinates in both recordCharacterGpsFix and importLocationHistory
    await expect(
      locationHistoryHandlers.recordCharacterGpsFix(fakeDb, {
        channelNumber: 110,
        lat: 33.4484,
        lng: -112.074,
        placeName: 'Phoenix Drift',
        nowMs: 1_764_254_000_000,
      }),
    ).rejects.toThrow(/OutsideMetro \(L6\)/);

    await expect(
      locationHistoryHandlers.importLocationHistory(fakeDb, {
        channelNumber: 110,
        payload: JSON.stringify([
          { lat: 35.7796, lon: -78.6382, t_ms: 1_764_254_100_000, road: 'Raleigh Drift' },
        ]),
        nowMs: 1_764_254_200_000,
      }),
    ).rejects.toThrow(/OutsideMetro \(L6\)/);

    // FG-3: pruneOldLocationHistory deletes up to 400 rows older than 30 days via recent index
    const oldTs = 1_764_254_000_000 - 31 * 86_400_000;
    await fakeDb.insert('characterLocationHistory', {
      hubSlug: 'charlotte',
      idx: 1,
      channelNumber: 110,
      timestampMs: oldTs,
      lat: 35.227,
      lng: -80.843,
      latE7: 352270000,
      lngE7: -808430000,
      accuracyM: 5,
      placeName: 'Old Stop',
      semanticType: 'TYPE_VISIT',
      activityType: 'STILL',
      source: 'google_timeline_sim',
      createdAt: oldTs,
    });
    const beforeCount = rows.characterLocationHistory.length;
    const pruned = await (locationHistoryHandlers as any).pruneOldLocationHistory(fakeDb, {
      nowMs: 1_764_254_000_000,
    });
    expect(pruned.deleted).toBe(1);
    expect(pruned.hasMore).toBe(false);
    expect(rows.characterLocationHistory.length).toBe(beforeCount - 1);

    // Continuation pagination reschedules pruneOldLocationHistoryTick when deleted === batchSize
    for (let i = 0; i < 3; i++) {
      await fakeDb.insert('characterLocationHistory', {
        hubSlug: 'charlotte',
        idx: 1,
        channelNumber: 110,
        timestampMs: oldTs - i * 1000,
        lat: 35.227,
        lng: -80.843,
        latE7: 352270000,
        lngE7: -808430000,
        accuracyM: 5,
        placeName: `Batch Old ${i}`,
        semanticType: 'TYPE_VISIT',
        activityType: 'STILL',
        source: 'google_timeline_sim',
        createdAt: oldTs - i * 1000,
      });
    }
    const scheduledRuns: any[] = [];
    const page1 = await (locationHistoryHandlers as any).pruneOldLocationHistory(fakeDb, {
      nowMs: 1_764_254_000_000,
      batchSize: 2,
      scheduler: {
        runAfter: async (delayMs: number, fn: any, sArgs: any) => {
          scheduledRuns.push({ delayMs, fn, sArgs });
        },
      },
    });
    expect(page1.deleted).toBe(2);
    expect(page1.hasMore).toBe(true);
    expect(scheduledRuns).toHaveLength(1);
    expect(scheduledRuns[0].delayMs).toBe(0);
  });

  test('skips redundant townsfolk and hub patches on repeat attachHubLocationHistory within 5 minutes', async () => {
    const { locationHistoryHandlers } = await import('./locationHistory');
    const rows: Record<string, any[]> = {
      hubs: [{ _id: 'hub:1', ...SAMPLE_HUB, order: 1, agentCount: 1, locationHistoryCount: 0 }],
      townsfolk: [{ _id: 'tf:1', hubSlug: 'charlotte', ...SAMPLE_RESIDENT }],
      characterLocationHistory: [],
      adminAuditLog: [],
    };
    let patchCount = 0;
    const db: any = {
      query: (table: string) => ({
        withIndex: (_idx: string, fn?: (q: any) => any) => {
          let list = [...(rows[table] ?? [])];
          if (fn) {
            const preds: Array<(r: any) => boolean> = [];
            const b = {
              eq: (k: string, v: any) => { preds.push((r) => r[k] === v); return b; },
              lt: (k: string, v: any) => { preds.push((r) => r[k] < v); return b; },
            };
            fn(b);
            list = list.filter((r) => preds.every((p) => p(r)));
          }
          return {
            unique: async () => list[0] ?? null,
            collect: async () => list,
            order: () => ({
              first: async () => list[0] ?? null,
              take: async (n: number) => list.slice(0, n),
            }),
          };
        },
      }),
      patch: async (id: string, fields: Record<string, any>) => {
        patchCount++;
        for (const list of Object.values(rows)) {
          const hit = list.find((r) => r._id === id);
          if (hit) Object.assign(hit, fields);
        }
      },
      insert: async (table: string, doc: Record<string, any>) => {
        const id = `${table}:${(rows[table]?.length ?? 0) + 1}`;
        rows[table].push({ _id: id, ...doc });
        return id;
      },
    };

    const t0 = 1_764_254_000_000;
    await locationHistoryHandlers.attachHubLocationHistory(db, {
      hubSlug: 'charlotte',
      seedCheckpoints: true,
      nowMs: t0,
    });
    expect(patchCount).toBe(2); // 1 townsfolk + 1 hub

    patchCount = 0;
    const repeat = await locationHistoryHandlers.attachHubLocationHistory(db, {
      hubSlug: 'charlotte',
      seedCheckpoints: true,
      nowMs: t0 + 30_000,
    });
    expect(repeat.residentsAttached).toBe(1);
    expect(repeat.checkpointsSeeded).toBe(0);
    expect(patchCount).toBe(0);

    // 2 hours later (resident still at same home/place): zero townsfolk MVCC patches and zero redundant checkpoint inserts!
    const twoHoursLater = await locationHistoryHandlers.attachHubLocationHistory(db, {
      hubSlug: 'charlotte',
      seedCheckpoints: true,
      nowMs: t0 + 2 * 3_600_000,
    });
    expect(twoHoursLater.checkpointsSeeded).toBe(0);
    expect(patchCount).toBe(0);
  });
});
