import {
  DELIVERY_DWELL_MAX_S,
  DELIVERY_DWELL_MIN_S,
  VEHICLE_WHEELBASE,
  crossTrackError,
  integrateBicycleModel,
  prepareLane,
  spawnDeliveryRun,
  spawnVehicle,
  stepVehicles,
} from './vehicles';

const DT = 1 / 60;

function straightLane(speedLimit = 5) {
  return prepareLane({
    id: 'main',
    points: [
      { x: -48, z: 0 },
      { x: 48, z: 0 },
    ],
    closed: false,
    speedLimit,
  });
}

describe('Q1: delivery vehicles that actually drive (US-002)', () => {
  it('pure pursuit converges to the lane centre-line (<= 0.2 m cross-track) within 3 s', () => {
    const lane = straightLane();
    const van = spawnVehicle({ id: 'van', lane, laneS: 4, speed: 5 });
    // Start 1.5 m off the centre-line, parallel to it.
    van.z += 1.5;
    const startError = crossTrackError(lane, van.x, van.z);
    expect(startError).toBeGreaterThan(1.4);

    for (let f = 0; f < 180; f++) stepVehicles([van], [lane], { dt: DT });

    expect(crossTrackError(lane, van.x, van.z)).toBeLessThanOrEqual(0.2);
  });

  it('bicycle model: turn radius matches wheelBase / tan(steer) within 5 %, yaw grows monotonically', () => {
    const lane = straightLane();
    const van = spawnVehicle({ id: 'van', lane, laneS: 0, speed: 5 });
    van.speed = 5;
    van.steerAngle = 0.35;
    const speed = van.speed;
    const steer = van.steerAngle;
    const h0 = van.heading;
    let previous = h0;
    let monotonic = true;
    for (let f = 0; f < 300; f++) {
      integrateBicycleModel(van, DT);
      if (van.heading <= previous) monotonic = false;
      previous = van.heading;
    }
    const yawRate = (van.heading - h0) / (300 * DT);
    const radius = speed / yawRate;
    const expected = VEHICLE_WHEELBASE / Math.tan(steer);

    expect(monotonic).toBe(true);
    expect(Math.abs(radius - expected) / expected).toBeLessThan(0.05);
  });

  it('stops behind a person crossing its lane, and pulls away once the lane clears', () => {
    const lane = straightLane();
    const van = spawnVehicle({ id: 'van', lane, laneS: 2, speed: 5 });
    const crossingS = 2 + 14;
    const walker = { x: -48 + crossingS, z: 0, radius: 0.35 };

    for (let f = 0; f < 300; f++) stepVehicles([van], [lane], { dt: DT, actors: [walker] });
    const bumper = van.laneS + van.halfLength;
    // Bumper never reaches the person, and the van is fully stopped.
    expect(crossingS - bumper).toBeGreaterThanOrEqual(-0.1);
    expect(van.speed).toBeLessThan(0.05);

    for (let f = 0; f < 120; f++) stepVehicles([van], [lane], { dt: DT, actors: [] });
    expect(van.speed).toBeGreaterThan(1);
  });

  it('is deterministic over 10 simulated seconds', () => {
    const lane = straightLane();
    const build = () => [
      spawnVehicle({ id: 'a', lane, laneS: 2, speed: 5 }),
      spawnVehicle({ id: 'b', lane, laneS: 40, speed: 4.5 }),
    ];
    const run = () => {
      const bodies = build();
      const walker = { x: -20, z: 0.2, radius: 0.3 };
      for (let f = 0; f < 600; f++) stepVehicles(bodies, [lane], { dt: DT, actors: [walker] });
      return JSON.stringify(bodies);
    };
    expect(run()).toBe(run());
  });

  it('costs <= 0.03 ms/frame with 3 vans live', () => {
    const loop = prepareLane({
      id: 'loop',
      points: [
        { x: 0, z: 0 },
        { x: 48, z: 0 },
        { x: 48, z: 24 },
        { x: 0, z: 24 },
      ],
      closed: true,
      speedLimit: 5,
    });
    const vans = [0, 1, 2].map((i) => spawnVehicle({ id: `v${i}`, lane: loop, laneS: i * 20, speed: 5 }));

    for (let f = 0; f < 300; f++) stepVehicles(vans, [loop], { dt: DT });
    const times: number[] = [];
    for (let f = 0; f < 600; f++) {
      const t0 = performance.now();
      stepVehicles(vans, [loop], { dt: DT });
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const median = times[times.length >> 1];
    expect(median).toBeLessThanOrEqual(0.03);
  });

  it('delivery run: drives in, dwells 20-40 s at the dock, then leaves and despawns', () => {
    const lane = straightLane();
    const dockS = 40;
    const van = spawnDeliveryRun(lane, 7, dockS);

    expect(van.dwellSeconds).toBeGreaterThanOrEqual(DELIVERY_DWELL_MIN_S);
    expect(van.dwellSeconds).toBeLessThanOrEqual(DELIVERY_DWELL_MAX_S);

    let f = 0;
    while (van.phase !== 'dwell' && f < 60 * 60) {
      stepVehicles([van], [lane], { dt: DT });
      f++;
    }
    expect(van.phase).toBe('dwell');
    expect(van.laneS).toBeLessThanOrEqual(dockS);
    expect(van.phaseT).toBeLessThan(1 / 30);

    // Parked at the dock, not rolling through it.
    for (let i = 0; i < 60; i++) stepVehicles([van], [lane], { dt: DT });
    expect(van.speed).toBeLessThan(0.1);
    expect(Math.abs(van.laneS + van.halfLength - dockS)).toBeLessThan(1);

    // Holds for the whole dwell, then pulls away.
    for (let i = 0; i < Math.ceil(van.dwellSeconds / DT) + 120; i++) stepVehicles([van], [lane], { dt: DT });
    expect(van.docked).toBe(true);
    expect(van.phase).toBe('drive');
    expect(van.speed).toBeGreaterThan(0.5);

    // Leaves the street and despawns at the far edge.
    for (let i = 0; i < 60 * 40 && van.phase !== 'done'; i++) stepVehicles([van], [lane], { dt: DT });
    expect(van.phase).toBe('done');
  });
});
