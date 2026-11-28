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
 *   vibration/capture/<device>                  run-up capture (STFT frames) for upload as an event attachment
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

function resetAverages(s: DeviceState): void {
  s.acc = [];
  s.sinceMeasure = 0;
  s.avg = [];
  s.sinceSnapshot = 0;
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

/** Run-up: two consistent readings and a speed increase faster than runup_rate_hz_per_s */
export function isRunUp(
  speeds: (number | null)[],
  fs: number,
  cfg: Config,
): boolean {
  const lag = 4;
  const current = speeds[speeds.length - 1];
  const before = speeds[speeds.length - 2];
  if (!current || !before || speeds.length <= lag) return false;
  if (Math.abs(current - before) > 2) return false;
  const previous = speeds[speeds.length - 1 - lag] || 0;
  return (
    (current - previous) / ((lag * cfg.hop) / fs) > cfg.runup_rate_hz_per_s
  );
}

/** Drop speed readings without a neighbor within 1.5 Hz: stray lines, not the running speed */
function cleanSpeeds(frames: Frame[]): void {
  const close = (a: number | null, b: number | null) =>
    a !== null && b !== null && Math.abs(a - b) <= 1.5;
  const speeds = frames.map((f) => f.speed);
  frames.forEach((f, i) => {
    if (
      f.speed !== null &&
      !close(f.speed, speeds[i - 1] ?? null) &&
      !close(f.speed, speeds[i + 1] ?? null)
    ) {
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
        averages: cfg.averages,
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
    const active = context.script.get(key) ?? false;
    const topic = `te/device/${device}///a/vibration_imbalance`;
    if (!active && order1x > cfg.limit_order_1x) {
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
    } else if (active && order1x < 0.9 * cfg.limit_order_1x) {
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

function captureMessage(
  device: string,
  capture: { frames: Frame[] },
  df: number,
  fs: number,
  cfg: Config,
): Message | null {
  const frames = capture.frames;
  cleanSpeeds(frames);
  const valid = frames.filter((f) => f.speed) as (Frame & { speed: number })[];
  if (valid.length < 10) return null; // too short to be a run-up
  let peak: (Frame & { speed: number }) | null = null;
  for (const f of valid) if (!peak || f.o1 > peak.o1) peak = f;
  const speeds = valid.map((f) => f.speed);
  const finalSpeed = valid[valid.length - 1].speed;
  const fromStandstill = frames[0].speed === null;
  const minRpm = fromStandstill ? 0 : Math.round(Math.min(...speeds) * 60);
  const maxRpm = Math.round(Math.max(...speeds) * 60);
  const passThrough = peak !== null && peak.speed < 0.95 * finalSpeed;
  const resonanceRpm = passThrough && peak ? Math.round(peak.speed * 60) : null;
  const started = new Date(frames[0].t).toISOString();
  const runup = {
    started,
    duration_s: round3((frames[frames.length - 1].t - frames[0].t) / 1000),
    frames: frames.length,
    speed_min_rpm: minRpm,
    speed_max_rpm: maxRpm,
    resonance_rpm: resonanceRpm,
    resonance_order_1x: passThrough && peak ? round3(peak.o1) : null,
    skip_band_rpm:
      resonanceRpm !== null
        ? [Math.round(resonanceRpm * 0.95), Math.round(resonanceRpm * 1.05)]
        : null,
    attachment_format: "vibration-runup-v1",
  };
  const content = {
    format: "vibration-runup-v1",
    quantity: "velocity",
    unit: "mm/s",
    scaling: "rms",
    fs,
    n: cfg.n,
    hop: cfg.hop,
    window: "hann",
    f0: 0,
    df,
    max_hz: cfg.capture_max_hz,
    t0: started,
    t: frames.map((f) => round3((f.t - frames[0].t) / 1000)),
    speed_hz: frames.map((f) => (f.speed ? round3(f.speed) : null)),
    order_1x: frames.map((f) => round3(f.o1)),
    amplitudes: frames.map((f) => f.amps),
  };
  const text =
    `Run-up from ${fmtInt(minRpm)} to ${fmtInt(maxRpm)} rpm` +
    (resonanceRpm !== null ? `, resonance at ${fmtInt(resonanceRpm)} rpm` : "");
  return {
    time: new Date(frames[frames.length - 1].t),
    topic: `vibration/capture/${device}`,
    payload: JSON.stringify({
      device,
      event: { type: "vibration_runup", time: started, text, runup },
      attachment: { name: "runup.json", type: "application/json", content },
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
      const message = captureMessage(device, s.capture, r.df, fs, cfg);
      if (message) out.push(message);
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
  const t0 = payload.time ? Date.parse(payload.time) : message.time.getTime();
  // A frame that does not continue the previous one (stream paused, sensor reconnected) starts a
  // new stream: windows must not mix samples from both sides of the gap
  const expected = s.tStart + (s.pending.length / fs) * 1000;
  const gap = s.pending.length > 0 && Math.abs(t0 - expected) > 500;
  if (gap) {
    s.speeds = [];
    s.history = [];
    s.capture = null;
    resetAverages(s);
  }
  if (s.pending.length === 0 || s.fs !== fs || gap) {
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
