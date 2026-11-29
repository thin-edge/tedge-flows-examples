import { Message, Context, decodePayload } from "../../common/tedge";
import { Analysis, AnalysisConfig, analyze, rmsAverage } from "./spectrum";

/**
 * Vibration monitoring for variable-speed fans: FFT and STFT on accelerometer frames.
 *
 * Input
 *   sensors/vibration/<device>  {"time": ISO, "fs": 4096, "unit": "m/s2", "samples": [...]}
 *   vibration/control/<device>  {"action": "teach-in", "windows": 8}
 * Output
 *   te/device/<device>///m/vibration            feature measurement
 *   te/device/<device>///a/vibration_imbalance  alarm when the 1x amplitude exceeds limit_order_1x
 *   te/device/<device>///e/vibration_spectrum   spectrum snapshot (event JSON)
 *   te/device/<device>///e/vibration_baseline   baseline spectrum after a teach-in
 *   te/device/<device>///e/vibration_runup      run-up recording: summary, speed and 1x track, spectrogram
 */

export interface Config extends AnalysisConfig {
  /** FFT length in samples (power of two) */
  n: number;
  /** STFT hop: a new analysis window every hop samples */
  hop: number;
  /** Upper frequency of the spectrum snapshot event */
  spectrum_max_hz: number;
  /** Upper frequency of the run-up capture */
  capture_max_hz: number;
  /** Alarm limit for the 1x amplitude in mm/s RMS, 0 disables the alarm */
  limit_order_1x: number;
  /** Spectra averaged (RMS) for a snapshot */
  averages: number;
  /** Analysis windows between spectrum events */
  snapshot_every: number;
  /** Analysis windows between feature measurements */
  measure_every: number;
  /** Speed increase that starts a run-up capture */
  runup_rate_hz_per_s: number;
  /** Smallest speed rise (max - min of the detected speeds) that counts as a run-up */
  runup_min_rise_hz: number;
  /** Windows the speed must stay within stable_tolerance_hz to end a capture */
  stable_windows: number;
  stable_tolerance_hz: number;
  /** Windows kept before the trigger, so a capture starts at standstill */
  pretrigger_windows: number;
  /** Upper limit for the length of a capture */
  max_capture_windows: number;
}

export interface FlowContext extends Context {
  config: Partial<Record<keyof Config, number | string>>;
}

export const DEFAULTS: Config = {
  n: 4096,
  hop: 2048,
  integrate_min_hz: 2,
  band_low_hz: 10,
  band_high_hz: 1000,
  spectrum_max_hz: 1000,
  capture_max_hz: 250,
  speed_min_hz: 5,
  speed_max_hz: 60,
  blades: 8,
  bpfo_order: 3.57,
  limit_order_1x: 2.2,
  averages: 4,
  snapshot_every: 1800,
  measure_every: 20,
  runup_rate_hz_per_s: 0.3,
  runup_min_rise_hz: 2,
  stable_windows: 10,
  stable_tolerance_hz: 0.2,
  pretrigger_windows: 16,
  max_capture_windows: 360,
};

interface Frame {
  t: number;
  speed: number | null;
  o1: number;
  amps: number[];
}

interface Features {
  velocity_rms: number;
  speed: number;
  order_1x: number;
  order_2x: number;
  blade_pass: number;
  bearing_bpfo: number;
}

interface DeviceState {
  pending: Float64Array;
  tStart: number;
  fs: number;
  speeds: (number | null)[];
  history: Frame[];
  capture: { frames: Frame[] } | null;
  avg: Float64Array[];
  acc: Features[];
  sinceSnapshot: number;
  sinceMeasure: number;
  teach: { windows: number; spectra: Float64Array[] } | null;
}

const devices = new Map<string, DeviceState>();

const round3 = (x: number) => Math.round(x * 1000) / 1000;
const sig3 = (x: number) => (x === 0 ? 0 : Number(x.toPrecision(3)));
const fmtInt = (x: number) =>
  String(Math.round(x)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/**
 * Time of the first sample of a frame in ms: an ISO 8601 string, or a Unix timestamp in seconds or in
 * milliseconds (numbers below 1e11 count as seconds). A missing or invalid time, or one before 1970,
 * falls back to the time the message was received, so a bad timestamp cannot break the timing of the stream.
 */
export function frameTime(time: unknown, received: Date): number {
  let t = NaN;
  if (typeof time === "number") t = time < 1e11 ? time * 1000 : time;
  else if (typeof time === "string") t = Date.parse(time);
  // new Date() also rejects numbers outside the range of a date, which toISOString() cannot format
  return t > 0 && !Number.isNaN(new Date(t).getTime()) ? t : received.getTime();
}

/** Defaults overridden by numeric values from flow.toml / params.toml */
export function settings(context: FlowContext): Config {
  const cfg: Config = { ...DEFAULTS };
  for (const [key, value] of Object.entries(context.config || {})) {
    const number = Number(value);
    if (key in cfg && value !== "" && value !== null && !Number.isNaN(number)) {
      cfg[key as keyof Config] = number;
    }
  }
  return cfg;
}

function deviceState(device: string): DeviceState {
  let s = devices.get(device);
  if (!s) {
    s = {
      pending: new Float64Array(0),
      tStart: 0,
      fs: 0,
      speeds: [],
      history: [],
      capture: null,
      avg: [],
      acc: [],
      sinceSnapshot: 0,
      sinceMeasure: 0,
      teach: null,
    };
    devices.set(device, s);
  }
  return s;
}

/** Drops the spectra and features collected so far, so that windows from before a run-up or a gap do not
 *  mix with later ones. The snapshot interval keeps running. */
function resetAverages(s: DeviceState): void {
  s.acc = [];
  s.sinceMeasure = 0;
  s.avg = [];
}

/** Running: the last four speed readings exist and agree within 1 Hz (stray lines on a stopped fan do not) */
export function isRunning(speeds: (number | null)[]): boolean {
  if (speeds.length < 4) return false;
  const last = speeds.slice(-4);
  if (last.some((v) => v === null)) return false;
  const values = last as number[];
  return Math.max(...values) - Math.min(...values) < 1;
}

export function isStable(speeds: (number | null)[], cfg: Config): boolean {
  if (speeds.length < cfg.stable_windows) return false;
  const last = speeds.slice(-cfg.stable_windows);
  if (last.some((v) => v === null)) return false;
  const values = last as number[];
  return Math.max(...values) - Math.min(...values) < cfg.stable_tolerance_hz;
}

/**
 * Run-up: two consistent readings and a speed increase faster than runup_rate_hz_per_s. The reference is
 * the median of the 8 readings that end four windows back, with missing readings counted as 0 Hz. A fan
 * that was mostly stopped therefore counts as a start, however slowly it speeds up, while single missing
 * readings of a running fan (a weak line, a burst) do not.
 */
export function isRunUp(
  speeds: (number | null)[],
  fs: number,
  cfg: Config,
): boolean {
  const lag = 4;
  const span = 8;
  const n = speeds.length;
  const current = speeds[n - 1];
  const before = speeds[n - 2];
  if (!current || !before || n <= lag) return false;
  if (Math.abs(current - before) > 2) return false;
  const last = n - 1 - lag;
  const first = Math.max(0, last - span + 1);
  const reference = speeds
    .slice(first, last + 1)
    .map((v) => v ?? 0)
    .sort((a, b) => a - b);
  const median = reference[reference.length >> 1];
  const windows = n - 1 - (first + last) / 2;
  return (
    (current - median) / ((windows * cfg.hop) / fs) > cfg.runup_rate_hz_per_s
  );
}

/**
 * Half-power band of a resonance: the speeds at which the 1x amplitude crosses 1/√2 of its peak on both
 * sides, interpolated between windows. Null when the amplitude does not drop below that level on both
 * sides within the recording.
 */
export function halfPowerBand(
  valid: { speed: number; o1: number }[],
  ip: number,
): [number, number] | null {
  const level = valid[ip].o1 / Math.SQRT2;
  let lo = ip;
  while (lo > 0 && valid[lo - 1].o1 >= level) lo--;
  let hi = ip;
  while (hi < valid.length - 1 && valid[hi + 1].o1 >= level) hi++;
  if (lo === 0 || hi === valid.length - 1) return null;
  const cross = (
    below: { speed: number; o1: number },
    above: { speed: number; o1: number },
  ) =>
    below.speed +
    ((level - below.o1) / (above.o1 - below.o1)) * (above.speed - below.speed);
  return [cross(valid[lo - 1], valid[lo]), cross(valid[hi + 1], valid[hi])];
}

/**
 * Drop speed readings that fit neither neighbor: stray lines, not the running speed. A reading stays if it
 * lies within 1.5 Hz of a neighbor or within 1.5 Hz of the midpoint of both neighbors, so readings on a fast
 * ramp (more than 1.5 Hz per window) stay while single spikes go.
 */
export function cleanSpeeds(
  frames: { speed: number | null; o1: number }[],
): void {
  const speeds = frames.map((f) => f.speed);
  frames.forEach((f, i) => {
    const s = f.speed;
    if (s === null) return;
    const prev = speeds[i - 1] ?? null;
    const next = speeds[i + 1] ?? null;
    const near = (v: number | null) => v !== null && Math.abs(s - v) <= 1.5;
    const onRamp =
      prev !== null && next !== null && Math.abs(s - (prev + next) / 2) <= 1.5;
    if (!near(prev) && !near(next) && !onRamp) {
      f.speed = null;
      f.o1 = 0;
    }
  });
}

function spectrumEvent(
  device: string,
  type: string,
  text: string,
  amplitudes: Float64Array,
  averages: number,
  r: Analysis,
  t: number,
  fs: number,
  cfg: Config,
): Message {
  const speed = r.speed as number;
  return {
    time: new Date(t),
    topic: `te/device/${device}///e/${type}`,
    payload: JSON.stringify({
      text,
      time: new Date(t).toISOString(),
      spectrum: {
        quantity: "velocity",
        unit: "mm/s",
        scaling: "rms",
        f0: 0,
        df: r.df,
        fs,
        n: cfg.n,
        window: "hann",
        averages,
        speed_hz: round3(speed),
        blades: cfg.blades,
        velocity_rms: round3(r.velocity_rms),
        markers: {
          "1x": round3(speed),
          "2x": round3(2 * speed),
          "3x": round3(3 * speed),
          bpf: round3(cfg.blades * speed),
          bpfo: round3(cfg.bpfo_order * speed),
        },
        limits:
          cfg.limit_order_1x > 0
            ? [
                {
                  name: "1x",
                  from_hz: round3(0.8 * speed),
                  to_hz: round3(1.2 * speed),
                  value: cfg.limit_order_1x,
                },
              ]
            : [],
        amplitudes: Array.from(amplitudes, sig3),
      },
    }),
  };
}

function measurementMessages(
  device: string,
  acc: Features[],
  t: number,
  cfg: Config,
  context: FlowContext,
): Message[] {
  const avg = (key: keyof Features) =>
    acc.reduce((sum, r) => sum + (r[key] || 0), 0) / acc.length;
  const time = new Date(t).toISOString();
  const order1x = avg("order_1x");
  const out: Message[] = [
    {
      time: new Date(t),
      topic: `te/device/${device}///m/vibration`,
      payload: JSON.stringify({
        time,
        vibration: {
          velocity_rms: round3(avg("velocity_rms")),
          speed: Math.round(avg("speed") * 60),
          order_1x: round3(order1x),
          order_2x: round3(avg("order_2x")),
          blade_pass: round3(avg("blade_pass")),
          bearing_bpfo: round3(avg("bearing_bpfo")),
        },
      }),
    },
  ];
  if (cfg.limit_order_1x > 0) {
    const key = `alarm/${device}`;
    // true or false once known; unknown after a mapper restart, when a retained alarm may still be active
    const state = context.script.get(key);
    const topic = `te/device/${device}///a/vibration_imbalance`;
    if (state !== true && order1x > cfg.limit_order_1x) {
      context.script.set(key, true);
      out.push({
        time: new Date(t),
        topic,
        mqtt: { retain: true, qos: 1 },
        payload: JSON.stringify({
          severity: "major",
          time,
          text: `1x vibration is ${round3(order1x)} mm/s, above the ${cfg.limit_order_1x} mm/s limit (likely imbalance)`,
        }),
      });
    } else if (state !== false && order1x < 0.9 * cfg.limit_order_1x) {
      context.script.set(key, false);
      out.push({
        time: new Date(t),
        topic,
        mqtt: { retain: true, qos: 1 },
        payload: "",
      });
    }
  }
  return out;
}

/** Reference for the spectrogram levels of the run-up event, in mm/s */
const DB_REF = 0.01;

/**
 * Compact spectrogram for the run-up event: pairs of windows averaged (1 s steps at the defaults),
 * pairs of bins combined (2 Hz steps), and levels in whole dB re 0.01 mm/s, clamped at 0 dB. A run-up
 * of 30 s then fits in one MQTT message to Cumulocity.
 */
function spectrogram(frames: Frame[], df: number) {
  const t0 = frames[0].t;
  const t: number[] = [];
  const speed_hz: (number | null)[] = [];
  const levels: number[][] = [];
  for (let i = 0; i < frames.length; i += 2) {
    const group = frames.slice(i, i + 2);
    const bins = Math.ceil(group[0].amps.length / 2);
    const column: number[] = [];
    for (let k = 0; k < bins; k++) {
      let power = 0;
      for (const f of group) {
        const a = f.amps[2 * k] ?? 0;
        const b = f.amps[2 * k + 1] ?? 0;
        power += a * a + b * b; // the power of the two bins that form one wider bin adds up
      }
      const amplitude = Math.sqrt(power / group.length);
      const db = 20 * Math.log10(Math.max(amplitude, 1e-6) / DB_REF);
      column.push(Math.max(0, Math.round(db)));
    }
    const known = group
      .map((f) => f.speed)
      .filter((v): v is number => v !== null);
    t.push(
      round3(
        (group.reduce((sum, f) => sum + f.t, 0) / group.length - t0) / 1000,
      ),
    );
    speed_hz.push(
      known.length
        ? round3(known.reduce((sum, v) => sum + v, 0) / known.length)
        : null,
    );
    levels.push(column);
  }
  return {
    quantity: "velocity",
    unit: "dB re 0.01 mm/s",
    scaling: "rms",
    f0: 0.5 * df,
    df: 2 * df,
    t,
    speed_hz,
    levels,
  };
}

function runupEvent(
  device: string,
  capture: { frames: Frame[] },
  df: number,
  cfg: Config,
): Message | null {
  const frames = capture.frames;
  cleanSpeeds(frames);
  const valid = frames.filter((f) => f.speed) as (Frame & { speed: number })[];
  if (valid.length < 10) return null; // too short to be a run-up
  const speeds = valid.map((f) => f.speed);
  if (Math.max(...speeds) - Math.min(...speeds) < cfg.runup_min_rise_hz) {
    return null; // the speed hardly changed: a stray trigger, not a run-up
  }
  let ip = 0;
  valid.forEach((f, i) => {
    if (f.o1 > valid[ip].o1) ip = i;
  });
  const peak = valid[ip];
  const finalSpeed = valid[valid.length - 1].speed;
  // Standstill before the recording: no reading at its start, and the first one close to the lowest speed found
  const fromStandstill =
    frames[0].speed === null && valid[0].speed <= 2 * cfg.speed_min_hz;
  const minRpm = fromStandstill ? 0 : Math.round(Math.min(...speeds) * 60);
  const maxRpm = Math.round(Math.max(...speeds) * 60);
  // A resonance is a peak of the 1x amplitude that the fan passes through: below 95% of the final speed, and
  // falling to 1/√2 of the peak on both sides within the recording. A peak at the edge of the detected
  // speeds (the start of a fast ramp was missed) or close to the operating point does not count.
  const passThrough = peak.speed < 0.95 * finalSpeed;
  const band = passThrough ? halfPowerBand(valid, ip) : null;
  const resonanceRpm = band ? Math.round(peak.speed * 60) : null;
  const started = new Date(frames[0].t).toISOString();
  const runup = {
    started,
    duration_s: round3((frames[frames.length - 1].t - frames[0].t) / 1000),
    frames: frames.length,
    speed_min_rpm: minRpm,
    speed_max_rpm: maxRpm,
    resonance_rpm: resonanceRpm,
    resonance_order_1x: band ? round3(peak.o1) : null,
    skip_band_rpm: band
      ? [Math.round(band[0] * 60), Math.round(band[1] * 60)]
      : null,
  };
  // Speed and 1x amplitude of every window, for the resonance curve
  const tracking = {
    t: frames.map((f) => round3((f.t - frames[0].t) / 1000)),
    speed_hz: frames.map((f) => (f.speed ? round3(f.speed) : null)),
    order_1x: frames.map((f) => round3(f.o1)),
  };
  const text =
    `Run-up from ${fmtInt(minRpm)} to ${fmtInt(maxRpm)} rpm` +
    (resonanceRpm !== null ? `, resonance at ${fmtInt(resonanceRpm)} rpm` : "");
  return {
    time: new Date(frames[frames.length - 1].t),
    topic: `te/device/${device}///e/vibration_runup`,
    payload: JSON.stringify({
      text,
      time: started,
      runup,
      tracking,
      spectrogram: spectrogram(frames, df),
    }),
  };
}

function processWindow(
  device: string,
  s: DeviceState,
  x: Float64Array,
  fs: number,
  t: number,
  cfg: Config,
  context: FlowContext,
): Message[] {
  const r = analyze(x, fs, cfg);
  const out: Message[] = [];
  const captureBins = Math.min(
    r.velocity.length - 1,
    Math.round(cfg.capture_max_hz / r.df),
  );
  const frame: Frame = {
    t,
    speed: r.speed,
    o1: r.order_1x || 0,
    amps: Array.from(r.velocity.subarray(0, captureBins + 1), sig3),
  };
  s.speeds.push(r.speed);
  if (s.speeds.length > 64) s.speeds.shift();
  const stable = isStable(s.speeds, cfg);

  // STFT run-up capture, with a short pre-trigger history so the capture starts at standstill
  if (s.capture) {
    s.capture.frames.push(frame);
    const stopped = s.speeds
      .slice(-cfg.stable_windows)
      .every((v) => v === null);
    if (
      stable ||
      stopped ||
      s.capture.frames.length >= cfg.max_capture_windows
    ) {
      const event = runupEvent(device, s.capture, r.df, cfg);
      if (event) out.push(event);
      s.capture = null;
      s.history = [];
      resetAverages(s);
    }
  } else {
    s.history.push(frame);
    if (s.history.length > cfg.pretrigger_windows) s.history.shift();
    if (isRunUp(s.speeds, fs, cfg)) {
      s.capture = { frames: s.history.slice() };
      resetAverages(s); // windows before a run-up must not leak into the next measurement or snapshot
    }
  }
  if (!isRunning(s.speeds) || s.capture) return out; // features and snapshots only while the fan runs

  s.acc.push({
    velocity_rms: r.velocity_rms,
    speed: r.speed as number,
    order_1x: r.order_1x as number,
    order_2x: r.order_2x as number,
    blade_pass: r.blade_pass as number,
    bearing_bpfo: r.bearing_bpfo as number,
  });
  if (++s.sinceMeasure >= cfg.measure_every) {
    out.push(...measurementMessages(device, s.acc, t, cfg, context));
    s.acc = [];
    s.sinceMeasure = 0;
  }

  const specBins = Math.min(
    r.velocity.length - 1,
    Math.round(cfg.spectrum_max_hz / r.df),
  );
  s.avg.push(r.velocity.slice(0, specBins + 1));
  if (s.avg.length > cfg.averages) s.avg.shift();
  if (
    ++s.sinceSnapshot >= cfg.snapshot_every &&
    stable &&
    s.avg.length === cfg.averages
  ) {
    out.push(
      spectrumEvent(
        device,
        "vibration_spectrum",
        "Vibration spectrum",
        rmsAverage(s.avg),
        s.avg.length,
        r,
        t,
        fs,
        cfg,
      ),
    );
    s.sinceSnapshot = 0;
  }

  if (s.teach && stable) {
    s.teach.spectra.push(r.velocity.slice(0, specBins + 1));
    if (s.teach.spectra.length >= s.teach.windows) {
      out.push(
        spectrumEvent(
          device,
          "vibration_baseline",
          "Vibration baseline (teach-in)",
          rmsAverage(s.teach.spectra),
          s.teach.spectra.length,
          r,
          t,
          fs,
          cfg,
        ),
      );
      context.script.set(`baseline/${device}`, {
        time: new Date(t).toISOString(),
        order_1x: round3(r.order_1x as number),
        velocity_rms: round3(r.velocity_rms),
      });
      s.teach = null;
    }
  }
  return out;
}

export function onMessage(message: Message, context: FlowContext): Message[] {
  const cfg = settings(context);
  const parts = message.topic.split("/");
  const device = parts[parts.length - 1];
  let payload: any;
  try {
    payload = JSON.parse(decodePayload(message.payload));
  } catch (e) {
    return [];
  }
  const s = deviceState(device);
  if (parts[0] === "vibration" && parts[1] === "control") {
    if (payload?.action === "teach-in") {
      s.teach = {
        windows: Math.max(1, Number(payload.windows) || 8),
        spectra: [],
      };
    }
    return [];
  }
  const samples = payload?.samples;
  if (!Array.isArray(samples) || samples.length === 0) return [];
  const fs = Number(payload.fs) || 4096;
  const t0 = frameTime(payload.time, message.time);
  if (Number.isNaN(t0)) return [];
  // A frame that does not continue the previous one (stream paused, sensor reconnected, sample rate
  // changed) starts a new stream: windows, averages and recordings must not mix samples from both sides
  const rateChanged = s.fs !== 0 && fs !== s.fs;
  const gap =
    s.pending.length > 0 &&
    Math.abs(t0 - (s.tStart + (s.pending.length / s.fs) * 1000)) > 500;
  if (rateChanged || gap) {
    s.speeds = [];
    s.history = [];
    s.capture = null;
    if (s.teach) s.teach.spectra = [];
    resetAverages(s);
  }
  if (s.pending.length === 0 || rateChanged || gap) {
    s.pending = new Float64Array(0);
    s.tStart = t0;
    s.fs = fs;
  }
  const merged = new Float64Array(s.pending.length + samples.length);
  merged.set(s.pending);
  merged.set(samples, s.pending.length);
  const out: Message[] = [];
  let start = 0;
  while (start + cfg.n <= merged.length) {
    const tCenter = s.tStart + ((start + cfg.n / 2) / fs) * 1000;
    out.push(
      ...processWindow(
        device,
        s,
        merged.subarray(start, start + cfg.n),
        fs,
        tCenter,
        cfg,
        context,
      ),
    );
    start += cfg.hop;
  }
  s.pending = merged.slice(start);
  s.tStart += (start / fs) * 1000;
  return out;
}
