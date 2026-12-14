/**
 * AI Town · Carolinas — Procedural WebAudio Ambient Scene Engine (Stories A3, EC3, EW1, EW2, EH3)
 *
 * Synthesizes location-, weather-, and time-of-day-reactive soundscapes using
 * pure WebAudio oscillators and filtered noise buffers. Zero external audio files.
 * Never creates or starts an AudioContext until explicitly toggled on by a user gesture.
 */

export type AmbientSceneKind =
  | 'park'
  | 'cafe'
  | 'bakery'
  | 'restaurant'
  | 'bar'
  | 'market'
  | 'grocery'
  | 'shop'
  | 'library'
  | 'bookstore'
  | 'museum'
  | 'culture'
  | 'church'
  | 'gym'
  | 'office'
  | 'school'
  | 'health'
  | 'community'
  | 'hotel'
  | 'street'
  | 'attraction'
  | 'home';

export type AmbientParams = {
  kind: string;
  isRaining: boolean;
  isDaylight: boolean;
  daylightLevel?: number; // 0..1
  windMph?: number;
  isAsleep?: boolean;
  /** EC3: When true, indoor venue is closed — interior murmur/hiss/clinks drop to 0 smoothly. */
  isClosed?: boolean;
  /** EW1/EC3: Morning/radiation fog level in [0..1] — lowers distant lowpass and muffles up to -3 dB (~0.71x). */
  fogLevel?: number;
  /** EW2/EC3: Active thunderstorm (weatherCode >= 95 or thunder/storm condition). */
  stormActive?: boolean;
  /** EH3: Dawn bird ramp starting ~20m before sunrise when dry. */
  dawnBirds?: boolean;
};

export type AmbientProfile = {
  scene: AmbientSceneKind;
  masterGain: number;
  rainGain: number;
  cricketsGain: number;
  breezeGain: number;
  murmurGain: number;
  murmurToneHz: number;
  hissGain: number;
  birdsActive: boolean;
  clinksActive: boolean;
  gymPulseActive: boolean;
  /** EC3/EW1: Fog muffle multiplier in [~0.708..1.0] (1.0 when clear, -3 dB at fogLevel=1). */
  fogMuffleFactor: number;
  /** EC3/EW1: Distant outdoor layer lowpass cutoff in Hz. */
  distantLowpassHz: number;
  /** EC3/EW1: Breeze filter cutoff in Hz after wind & fog shaping. */
  breezeCutoffHz: number;
  /** EW2: Whether deterministic low-frequency thunder rumbles are scheduled. */
  thunderActive: boolean;
  /** EC3: Exponential smoothing time constant (seconds) for interior murmur/hiss transitions. */
  interiorFadeTc: number;
};

export type AmbientMix = AmbientProfile;

/** -3 dB linear amplitude ratio (~0.70794578). */
const DB_MINUS_3_LINEAR = Math.pow(10, -3 / 20);

const KNOWN_KINDS = new Set<string>([
  'park',
  'cafe',
  'bakery',
  'restaurant',
  'bar',
  'market',
  'grocery',
  'shop',
  'library',
  'bookstore',
  'museum',
  'culture',
  'church',
  'gym',
  'office',
  'school',
  'health',
  'community',
  'hotel',
  'street',
  'attraction',
  'home',
]);

export function normalizeAmbientKind(kind: string | undefined | null): AmbientSceneKind {
  const k = (kind ?? 'home').toLowerCase().trim();
  if (KNOWN_KINDS.has(k)) return k as AmbientSceneKind;
  return 'home';
}

/** EW2: True when WMO weatherCode >= 95 or condition text mentions thunder/storm. */
export function isStormWeather(
  weatherCode?: number | null,
  condition?: string | null,
): boolean {
  if (typeof weatherCode === 'number' && Number.isFinite(weatherCode) && weatherCode >= 95) {
    return true;
  }
  if (typeof condition === 'string' && /thunder|storm/i.test(condition)) {
    return true;
  }
  return false;
}

/** Deterministic 32-bit mix for repeatable thunder rumble cadence & envelope parameters. */
function mix32(n: number): number {
  let h = (n | 0) + 0x9e3779b9;
  h = Math.imul(h ^ (h >>> 16), 0x21f0aaad);
  h = Math.imul(h ^ (h >>> 15), 0x735a2d97);
  h ^= h >>> 15;
  return h >>> 0;
}

/** EW2: Deterministic thunder rumble timing & low-frequency filter parameters per step. */
export function thunderRumbleSpecForStep(
  step: number,
  seed = 0,
): {
  intervalSec: number;
  durationSec: number;
  peakGain: number;
  cutoffHz: number;
} {
  const h1 = mix32(Math.trunc(step) * 37 + Math.trunc(seed) * 101 + 17) / 4294967296;
  const h2 = mix32(Math.trunc(step) * 73 + Math.trunc(seed) * 53 + 29) / 4294967296;
  return {
    intervalSec: Number((9.5 + h1 * 16.5).toFixed(3)), // 9.5s .. 26.0s
    durationSec: Number((1.9 + h2 * 1.5).toFixed(3)), // 1.9s .. 3.4s
    peakGain: Number((0.24 + (1 - h1) * 0.16).toFixed(3)), // closer/louder when interval shorter
    cutoffHz: Math.round(115 + (1 - h1) * 55), // 115 .. 170 Hz low-frequency rumble
  };
}

/**
 * Resolve the effective place kind for a resident's current status, falling back
 * to `hub.places` lookup if `placeId` matches.
 */
export function resolveAmbientKind(
  status: { state: 'at'; kind?: string; placeId?: string } | { state: 'walking' } | { state: 'home' } | null | undefined,
  places?: { id: string; kind: string }[],
): AmbientSceneKind {
  if (!status) return 'home';
  if (status.state === 'walking') return 'street';
  if (status.state === 'home') return 'home';
  if (status.kind && KNOWN_KINDS.has(status.kind.toLowerCase())) {
    return status.kind.toLowerCase() as AmbientSceneKind;
  }
  if (status.placeId && places?.length) {
    const found = places.find((p) => p.id === status.placeId);
    if (found) return normalizeAmbientKind(found.kind);
  }
  return 'home';
}

/**
 * Pure gain- and filter-mapping helper covering Story A3 + EC3 + EW1 + EW2 + EH3.
 */
export function computeAmbientMix(params: AmbientParams): AmbientMix {
  const scene = normalizeAmbientKind(params.kind);
  const daylight = Math.max(0, Math.min(1, params.daylightLevel ?? (params.isDaylight ? 1 : 0)));
  const wind = Math.max(0, Math.min(45, params.windMph ?? 5));
  const fog = Math.max(0, Math.min(1, Number.isFinite(params.fogLevel) ? (params.fogLevel as number) : 0));
  const outdoor = scene === 'park' || scene === 'street' || scene === 'attraction';
  const night = !params.isDaylight || daylight < 0.25;
  const silentInterior = Boolean(params.isClosed) || Boolean(params.isAsleep);
  const storm = Boolean(params.stormActive);

  // Master volume tracks daylight while leaving room for rain, storms & night crickets.
  const baseMaster = params.isAsleep
    ? 0.08
    : night
      ? outdoor
        ? 0.2
        : 0.12
      : 0.22 + daylight * 0.16;

  const rainActive = params.isRaining || storm;
  const rainGain = rainActive ? (outdoor ? 0.52 : 0.22) : 0;
  const cricketsGain = night && !rainActive ? (outdoor ? 0.28 : 0.07) : 0;
  let breezeGain = outdoor ? 0.06 + (wind / 45) * 0.24 : 0.015;

  let murmurGain = 0;
  let murmurToneHz = 420;
  let hissGain = 0;
  let birdsActive = false;
  let clinksActive = false;
  let gymPulseActive = false;

  const dawnBirdGate = Boolean(params.dawnBirds) && !rainActive && !silentInterior;

  switch (scene) {
    case 'park':
    case 'attraction':
      birdsActive = (!night || dawnBirdGate) && !rainActive;
      murmurGain = !night ? 0.04 : 0;
      murmurToneHz = 500;
      break;
    case 'street':
      birdsActive = (!night || dawnBirdGate) && !rainActive;
      murmurGain = !night ? 0.09 : 0.02;
      murmurToneHz = 320;
      break;
    case 'cafe':
    case 'bakery':
      murmurGain = night ? 0.06 : 0.16;
      murmurToneHz = 480;
      hissGain = night ? 0.04 : 0.11;
      clinksActive = !night;
      break;
    case 'restaurant':
    case 'bar':
      murmurGain = scene === 'bar' ? 0.22 : 0.18;
      murmurToneHz = 520;
      clinksActive = true;
      break;
    case 'market':
    case 'grocery':
    case 'shop':
      murmurGain = night ? 0.05 : 0.17;
      murmurToneHz = 440;
      break;
    case 'gym':
      murmurGain = 0.08;
      murmurToneHz = 240;
      gymPulseActive = !night;
      break;
    case 'library':
    case 'bookstore':
    case 'museum':
    case 'culture':
    case 'church':
      murmurGain = 0.025;
      murmurToneHz = 300;
      break;
    default:
      murmurGain = scene === 'home' ? 0.015 : 0.05;
      murmurToneHz = 280;
      if (scene === 'home' && dawnBirdGate) {
        birdsActive = true;
      }
      break;
  }

  // EC3: Closed venues and sleeping residents drop interior murmur/hiss/clinks/gym to 0.
  if (silentInterior) {
    murmurGain = 0;
    hissGain = 0;
    clinksActive = false;
    gymPulseActive = false;
  }

  // EW1 / EC3: Fog muffles outdoor breeze & murmur up to -3 dB (~0.708x) and lowers distant lowpass.
  const fogMuffleFactor = fog > 0 ? 1 - fog * (1 - DB_MINUS_3_LINEAR) : 1;
  if (fog > 0 && outdoor) {
    breezeGain = Number((breezeGain * fogMuffleFactor).toFixed(5));
    murmurGain = Number((murmurGain * fogMuffleFactor).toFixed(5));
  }

  const baseBreezeCutoff = 280 + wind * 18;
  const breezeCutoffHz = Math.round(baseBreezeCutoff * (1 - fog * 0.4));
  const distantLowpassHz = Math.round(4800 - fog * 3600); // 4800 Hz clear -> 1200 Hz heavy fog
  if (fog > 0) {
    murmurToneHz = Math.round(murmurToneHz * (1 - fog * (outdoor ? 0.35 : 0.15)));
  }

  return {
    scene,
    masterGain: Number(baseMaster.toFixed(3)),
    rainGain,
    cricketsGain,
    breezeGain,
    murmurGain,
    murmurToneHz,
    hissGain,
    birdsActive,
    clinksActive,
    gymPulseActive,
    fogMuffleFactor: Number(fogMuffleFactor.toFixed(4)),
    distantLowpassHz,
    breezeCutoffHz,
    thunderActive: storm,
    interiorFadeTc: silentInterior ? 0.65 : 0.45,
  };
}

export function computeAmbientProfile(params: AmbientParams): AmbientProfile {
  return computeAmbientMix(params);
}

function createNoiseBuffer(ctx: AudioContext, seconds = 4): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buffer = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  // Pink-ish noise via Paul Kellet's filter for natural rain, wind, and murmur
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  for (let i = 0; i < len; i++) {
    const white = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.969 * b2 + white * 0.153852;
    b3 = 0.8665 * b3 + white * 0.3104856;
    b4 = 0.55 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.016898;
    data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.05;
    b6 = white * 0.115926;
  }
  return buffer;
}

export class AmbientSoundEngine {
  private ctx: AudioContext | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private masterGain: GainNode | null = null;
  private distantLowpass: BiquadFilterNode | null = null;
  private rainGain: GainNode | null = null;
  private rainFilter: BiquadFilterNode | null = null;
  private breezeGain: GainNode | null = null;
  private breezeFilter: BiquadFilterNode | null = null;
  private murmurGain: GainNode | null = null;
  private murmurFilter: BiquadFilterNode | null = null;
  private hissGain: GainNode | null = null;
  private sources: AudioBufferSourceNode[] = [];
  private timerId: number | null = null;
  private active = false;
  private profile: AmbientProfile | null = null;
  private thunderStep = 0;
  private nextThunderAt = 0;

  isRunning(): boolean {
    return this.active;
  }

  getCurrentProfile(): AmbientProfile | null {
    return this.profile;
  }

  start(params: AmbientParams): void {
    if (typeof window === 'undefined') return;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    if (!this.ctx) {
      this.ctx = new AudioCtx();
      this.buildGraph(this.ctx);
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    this.active = true;
    this.update(params);
    if (this.timerId === null) {
      this.timerId = window.setInterval(() => this.tickEvents(), 1600);
    }
  }

  update(params: AmbientParams): void {
    const profile = computeAmbientMix(params);
    this.profile = profile;
    // Strictly never instantiate or touch AudioContext until `start()` has been called by user gesture.
    if (!this.ctx || !this.active) return;

    const now = this.ctx.currentTime;
    const tc = 0.45;
    const interiorTc = profile.interiorFadeTc;
    this.masterGain?.gain.setTargetAtTime(profile.masterGain, now, tc);
    this.rainGain?.gain.setTargetAtTime(profile.rainGain, now, tc);
    this.breezeGain?.gain.setTargetAtTime(profile.breezeGain, now, tc);
    this.murmurGain?.gain.setTargetAtTime(profile.murmurGain, now, interiorTc);
    this.murmurFilter?.frequency.setTargetAtTime(profile.murmurToneHz, now, tc);
    this.hissGain?.gain.setTargetAtTime(profile.hissGain, now, interiorTc);
    this.distantLowpass?.frequency.setTargetAtTime(profile.distantLowpassHz, now, tc);

    const wind = Math.max(0, Math.min(45, params.windMph ?? 5));
    this.breezeFilter?.frequency.setTargetAtTime(profile.breezeCutoffHz, now, tc);
    this.rainFilter?.frequency.setTargetAtTime(1400 + wind * 25, now, tc);
  }

  stop(): void {
    this.active = false;
    if (this.timerId !== null && typeof window !== 'undefined') {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    if (this.ctx && this.masterGain) {
      const now = this.ctx.currentTime;
      this.masterGain.gain.setTargetAtTime(0, now, 0.12);
    }
  }

  dispose(): void {
    this.stop();
    for (const s of this.sources) {
      try {
        s.stop();
        s.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.sources = [];
    this.noiseBuffer = null;
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }

  private buildGraph(ctx: AudioContext): void {
    const buffer = createNoiseBuffer(ctx, 4);
    this.noiseBuffer = buffer;

    const master = ctx.createGain();
    master.gain.value = 0;
    master.connect(ctx.destination);
    this.masterGain = master;

    const distantLp = ctx.createBiquadFilter();
    distantLp.type = 'lowpass';
    distantLp.frequency.value = 4800;
    distantLp.Q.value = 0.7;
    distantLp.connect(master);
    this.distantLowpass = distantLp;

    const makeLoop = (
      filterType: BiquadFilterType,
      freq: number,
      q: number,
      dest: AudioNode = master,
    ) => {
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = true;
      src.playbackRate.value = 0.92 + Math.random() * 0.16;

      const filter = ctx.createBiquadFilter();
      filter.type = filterType;
      filter.frequency.value = freq;
      filter.Q.value = q;

      const gain = ctx.createGain();
      gain.gain.value = 0;

      src.connect(filter);
      filter.connect(gain);
      gain.connect(dest);
      src.start(0, Math.random() * 2);
      this.sources.push(src);
      return { filter, gain };
    };

    const rain = makeLoop('bandpass', 1600, 0.7, distantLp);
    this.rainFilter = rain.filter;
    this.rainGain = rain.gain;

    const breeze = makeLoop('lowpass', 360, 0.8, distantLp);
    this.breezeFilter = breeze.filter;
    this.breezeGain = breeze.gain;

    const murmur = makeLoop('bandpass', 420, 1.1, distantLp);
    this.murmurFilter = murmur.filter;
    this.murmurGain = murmur.gain;

    const hiss = makeLoop('highpass', 3200, 0.6, master);
    this.hissGain = hiss.gain;
  }

  private tickEvents(): void {
    if (!this.active || !this.ctx || !this.masterGain || !this.profile) return;
    if (this.ctx.state !== 'running') return;
    const p = this.profile;

    if (p.thunderActive && this.ctx.currentTime >= this.nextThunderAt) {
      const spec = thunderRumbleSpecForStep(this.thunderStep++, p.scene.length);
      this.nextThunderAt = this.ctx.currentTime + spec.intervalSec;
      this.triggerThunderRumble(spec);
    }
    if (p.birdsActive && Math.random() < 0.55) {
      this.triggerBirdChirp();
    }
    if (p.cricketsGain > 0.05 && Math.random() < 0.72) {
      this.triggerCricketBurst(p.cricketsGain);
    }
    if (p.clinksActive && Math.random() < 0.45) {
      this.triggerClink();
    }
    if (p.hissGain > 0.04 && Math.random() < 0.35) {
      this.triggerEspressoPulse();
    }
    if (p.gymPulseActive && Math.random() < 0.5) {
      this.triggerGymStep();
    }
  }

  /** EW2: Filtered low-frequency noise burst + sub-bass roll inside the existing AudioContext. */
  private triggerThunderRumble(spec: {
    durationSec: number;
    peakGain: number;
    cutoffHz: number;
  }): void {
    if (!this.ctx || !this.masterGain || !this.noiseBuffer) return;
    const t0 = this.ctx.currentTime + 0.08;
    const dur = spec.durationSec;

    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    src.loop = true;
    src.playbackRate.value = 0.55;

    const lp = this.ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 1.35;
    lp.frequency.setValueAtTime(spec.cutoffHz, t0);
    lp.frequency.exponentialRampToValueAtTime(46, t0 + dur);

    const env = this.ctx.createGain();
    env.gain.setValueAtTime(0.0001, t0);
    env.gain.linearRampToValueAtTime(spec.peakGain, t0 + 0.16);
    env.gain.linearRampToValueAtTime(spec.peakGain * 0.58, t0 + dur * 0.42);
    env.gain.linearRampToValueAtTime(spec.peakGain * 0.76, t0 + dur * 0.58);
    env.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);

    const sub = this.ctx.createOscillator();
    const subGain = this.ctx.createGain();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(56, t0);
    sub.frequency.exponentialRampToValueAtTime(31, t0 + dur * 0.9);
    subGain.gain.setValueAtTime(0.0001, t0);
    subGain.gain.linearRampToValueAtTime(spec.peakGain * 0.32, t0 + 0.22);
    subGain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur * 0.95);

    src.connect(lp);
    lp.connect(env);
    env.connect(this.masterGain);
    sub.connect(subGain);
    subGain.connect(this.masterGain);

    src.start(t0, (this.thunderStep * 0.61) % 2.5);
    src.stop(t0 + dur + 0.05);
    sub.start(t0);
    sub.stop(t0 + dur);
  }

  private triggerBirdChirp(): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime + 0.04;
    const notes = 2 + Math.floor(Math.random() * 2);
    for (let i = 0; i < notes; i++) {
      const t0 = now + i * 0.13;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      const f0 = 1900 + Math.random() * 1400;
      osc.type = 'sine';
      osc.frequency.setValueAtTime(f0, t0);
      osc.frequency.exponentialRampToValueAtTime(f0 * (1.18 + Math.random() * 0.15), t0 + 0.07);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(0.06, t0 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.1);
      osc.connect(gain);
      gain.connect(this.masterGain);
      osc.start(t0);
      osc.stop(t0 + 0.11);
    }
  }

  private triggerCricketBurst(level: number): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime + 0.02;
    const pulses = 3 + Math.floor(Math.random() * 2);
    const freq = 4100 + Math.random() * 350;
    for (let i = 0; i < pulses; i++) {
      const t0 = now + i * 0.075;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, t0);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(level * 0.12, t0 + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.052);
      osc.connect(gain);
      gain.connect(this.masterGain);
      osc.start(t0);
      osc.stop(t0 + 0.06);
    }
  }

  private triggerClink(): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime + 0.05;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(2200 + Math.random() * 1100, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.035, now + 0.005);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.14);
    osc.connect(gain);
    gain.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.15);
  }

  private triggerEspressoPulse(): void {
    if (!this.ctx || !this.hissGain) return;
    const now = this.ctx.currentTime;
    this.hissGain.gain.setTargetAtTime(0.24, now, 0.08);
    this.hissGain.gain.setTargetAtTime(this.profile?.hissGain ?? 0.08, now + 0.45, 0.25);
  }

  private triggerGymStep(): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime + 0.04;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(92, now);
    osc.frequency.exponentialRampToValueAtTime(48, now + 0.09);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.08, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.11);
    osc.connect(gain);
    gain.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.12);
  }
}
