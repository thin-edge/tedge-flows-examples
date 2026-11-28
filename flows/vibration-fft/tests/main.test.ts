import { expect, test, describe } from "@jest/globals";
import * as tedge from "../../common/tedge";
import * as flow from "../src/main";
import { fft, getTables } from "../src/fft";
import {
  bandRms,
  estimateSpeed,
  lineAmplitude,
  velocitySpectrum,
} from "../src/spectrum";

// ─── Simulated accelerometer frames ──────────────────────────────────────────
//
// A fan with 8 blades at 24.7 Hz (1,482 rpm). Tone amplitudes are given as
// velocity in mm/s RMS at full speed and converted to acceleration in m/s².

const FS = 4096;
const F1 = 24.7; // full running speed, Hz
const FN = 15.8; // structural resonance, Hz
const ZETA = 0.1;
const BLADES = 8;
const BPFO = 3.57;

interface Signal {
  seconds: number;
  speed: (t: number) => number;
  v1?: number;
  v2?: number;
  bpf?: number;
  bpfo?: number;
  /** 1x amplified by the structural resonance while the speed changes */
  resonance?: boolean;
}

function random(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function frames(device: string, start: string, s: Signal): tedge.Message[] {
  const rand = random(20261128);
  const gauss = () => {
    let u = 0;
    while (u === 0) u = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
  };
  // Noise through a band-pass at FN: the structure rings at its resonance even when the fan stands still
  const w0 = (2 * Math.PI * FN) / FS;
  const alpha = Math.sin(w0) / 10;
  let [x1, x2, y1, y2] = [0, 0, 0, 0];
  const resonator = (x: number) => {
    const y =
      (alpha * x - alpha * x2 + 2 * Math.cos(w0) * y1 - (1 - alpha) * y2) /
      (1 + alpha);
    [x2, x1, y2, y1] = [x1, x, y1, y];
    return y;
  };
  const H = (r: number) =>
    1 / Math.sqrt((1 - r * r) ** 2 + (2 * ZETA * r) ** 2);
  const accel = (v: number, f: number, phase: number) =>
    f > 0 ? Math.SQRT2 * v * 1e-3 * 2 * Math.PI * f * Math.sin(phase) : 0;
  let phase = 0;
  const out: tedge.Message[] = [];
  for (let frame = 0; frame < s.seconds; frame++) {
    const samples: number[] = [];
    for (let i = 0; i < FS; i++) {
      const t = (frame * FS + i) / FS;
      const f = s.speed(t);
      phase += (2 * Math.PI * f) / FS;
      const q = f / F1;
      const v1 =
        (s.v1 ?? 0) * q * q * (s.resonance ? H(f / FN) / H(F1 / FN) : 1);
      samples.push(
        accel(v1, f, phase + 0.3) +
          accel((s.v2 ?? 0) * q * q, 2 * f, 2 * phase + 1.1) +
          accel((s.bpf ?? 0) * q * q, BLADES * f, BLADES * phase + 2.3) +
          accel((s.bpfo ?? 0) * q, BPFO * f, BPFO * phase + 0.7) +
          0.05 * gauss() +
          0.2 * resonator(gauss()),
      );
    }
    out.push({
      time: new Date(Date.parse(start) + frame * 1000),
      topic: `sensors/vibration/${device}`,
      payload: JSON.stringify({
        time: new Date(Date.parse(start) + frame * 1000).toISOString(),
        fs: FS,
        unit: "m/s2",
        samples,
      }),
    });
  }
  return out;
}

function run(messages: tedge.Message[], context: flow.FlowContext) {
  return messages.flatMap((m) => flow.onMessage(m, context));
}

const healthy = { v1: 0.9, v2: 0.5, bpf: 1.0 };
const imbalance = { v1: 2.8, v2: 0.7, bpf: 1.1, bpfo: 0.35 };
const runUp = (t: number) => {
  if (t < 3) return 0;
  const u = Math.min(1, (t - 3) / 30);
  return F1 * u * u * (3 - 2 * u);
};

/** Acceleration sine of the given velocity (mm/s RMS) at frequency f */
function sine(f: number, velocity: number, n = 4096): number[] {
  return Array.from({ length: n }, (_, i) => {
    const a = Math.SQRT2 * velocity * 1e-3 * 2 * Math.PI * f;
    return a * Math.sin((2 * Math.PI * f * i) / FS);
  });
}

// ─── FFT and spectrum ────────────────────────────────────────────────────────

describe("fft", () => {
  test("matches a direct DFT", () => {
    const n = 64;
    const rand = random(1);
    const x = Array.from({ length: n }, () => rand() - 0.5);
    const t = getTables(n);
    const re = Float64Array.from(x);
    const im = new Float64Array(n);
    fft(re, im, t);
    for (const k of [0, 1, 5, 17, 31, 32]) {
      let sr = 0;
      let si = 0;
      for (let j = 0; j < n; j++) {
        sr += x[j] * Math.cos((2 * Math.PI * k * j) / n);
        si -= x[j] * Math.sin((2 * Math.PI * k * j) / n);
      }
      expect(re[k]).toBeCloseTo(sr, 10);
      expect(im[k]).toBeCloseTo(si, 10);
    }
  });

  test("rejects a length that is not a power of two", () => {
    expect(() => getTables(1000)).toThrow("power of two");
  });
});

describe("velocity spectrum", () => {
  test("a sine on a bin center reads its velocity in that bin", () => {
    const { df, velocity } = velocitySpectrum(sine(20, 2.0), FS, 2);
    expect(df).toBe(1);
    expect(velocity[20]).toBeCloseTo(2.0, 2);
  });

  test("a sine between two bins: the peak bin reads low, the line amplitude is right", () => {
    const { df, velocity } = velocitySpectrum(sine(24.5, 2.0), FS, 2);
    expect(velocity[24]).toBeLessThan(1.8); // Hann scalloping loss, up to 1.4 dB
    expect(lineAmplitude(velocity, df, 24.5)).toBeCloseTo(2.0, 2);
  });

  test("band RMS adds the lines in the band", () => {
    const high = sine(120, 2.0);
    const x = sine(30, 1.0).map((v, i) => v + high[i]);
    const { df, velocity } = velocitySpectrum(x, FS, 2);
    expect(bandRms(velocity, df, 10, 1000)).toBeCloseTo(Math.sqrt(5), 2);
    expect(bandRms(velocity, df, 10, 100)).toBeCloseTo(1.0, 2);
  });
});

describe("running speed", () => {
  const cfg = flow.DEFAULTS;
  const spectrumOf = (m: tedge.Message) =>
    velocitySpectrum(
      tedge.decodeJsonPayload(m.payload).samples.slice(0, 4096),
      FS,
      2,
    );

  test("found from the 1x line", () => {
    const [m] = frames("speed-1", "2026-01-01T00:00:00Z", {
      seconds: 1,
      speed: () => F1,
      ...imbalance,
    });
    const { df, velocity } = spectrumOf(m);
    expect(estimateSpeed(velocity, df, cfg)).toBeCloseTo(F1, 1);
  });

  test("steps down to 1x when the 2x line is stronger", () => {
    const [m] = frames("speed-2", "2026-01-01T00:00:00Z", {
      seconds: 1,
      speed: () => F1,
      v1: 0.6,
      v2: 2.0,
    });
    const { df, velocity } = spectrumOf(m);
    expect(estimateSpeed(velocity, df, cfg)).toBeCloseTo(F1, 1);
  });

  test("none for a stopped fan whose structure rings at its resonance", () => {
    const [m] = frames("speed-3", "2026-01-01T00:00:00Z", {
      seconds: 1,
      speed: () => 0,
    });
    const { df, velocity } = spectrumOf(m);
    expect(estimateSpeed(velocity, df, cfg)).toBeNull();
  });
});

// ─── Flow ────────────────────────────────────────────────────────────────────

describe("flow", () => {
  test("settings take numbers from the flow config and ignore invalid values", () => {
    const cfg = flow.settings(
      tedge.createContext({
        blades: "6",
        snapshot_every: 20,
        bpfo_order: "",
        limit_order_1x: "high",
      }),
    );
    expect(cfg.blades).toBe(6);
    expect(cfg.snapshot_every).toBe(20);
    expect(cfg.bpfo_order).toBe(flow.DEFAULTS.bpfo_order);
    expect(cfg.limit_order_1x).toBe(flow.DEFAULTS.limit_order_1x);
  });

  test("a running fan produces feature measurements and a spectrum event", () => {
    const context = tedge.createContext({ snapshot_every: 20 });
    const output = run(
      frames("fan-healthy", "2026-01-01T00:00:00Z", {
        seconds: 12,
        speed: () => F1,
        ...healthy,
      }),
      context,
    );
    const measurement = output.find(
      (m) => m.topic === "te/device/fan-healthy///m/vibration",
    );
    expect(measurement).toBeDefined();
    const { vibration } = tedge.decodeJsonPayload(measurement!.payload);
    expect(vibration.speed).toBeGreaterThan(1475);
    expect(vibration.speed).toBeLessThan(1489);
    expect(vibration.order_1x).toBeCloseTo(0.9, 1);
    expect(vibration.blade_pass).toBeCloseTo(1.0, 1);
    expect(vibration.velocity_rms).toBeCloseTo(Math.sqrt(0.81 + 0.25 + 1.0), 1);

    const event = output.find(
      (m) => m.topic === "te/device/fan-healthy///e/vibration_spectrum",
    );
    expect(event).toBeDefined();
    // Fits one MQTT message to Cumulocity (c8y.mapper.mqtt.max_payload_size)
    expect((event!.payload as string).length).toBeLessThan(16184);
    const { spectrum } = tedge.decodeJsonPayload(event!.payload);
    expect(spectrum.amplitudes).toHaveLength(1001);
    expect(spectrum.df).toBe(1);
    expect(spectrum.markers.bpf).toBeCloseTo(BLADES * F1, 0);
    expect(output.some((m) => m.topic.includes("/a/"))).toBe(false);
  });

  test("raises the imbalance alarm above the limit and clears it below 90% of the limit", () => {
    const context = tedge.createContext({});
    const first = run(
      frames("fan-alarm", "2026-01-01T00:00:00Z", {
        seconds: 12,
        speed: () => F1,
        ...imbalance,
      }),
      context,
    );
    const raised = first.find(
      (m) => m.topic === "te/device/fan-alarm///a/vibration_imbalance",
    );
    expect(raised).toBeDefined();
    expect(raised!.mqtt).toEqual({ retain: true, qos: 1 });
    expect(tedge.decodeJsonPayload(raised!.payload).severity).toBe("major");

    // The second batch starts 48 s after the first ended: a new stream, not a run-up
    const second = run(
      frames("fan-alarm", "2026-01-01T00:01:00Z", {
        seconds: 12,
        speed: () => F1,
        ...healthy,
      }),
      context,
    );
    const cleared = second.find(
      (m) => m.topic === "te/device/fan-alarm///a/vibration_imbalance",
    );
    expect(cleared).toBeDefined();
    expect(cleared!.payload).toBe("");
    expect(second.some((m) => m.topic.startsWith("vibration/capture/"))).toBe(
      false,
    );
  });

  test("a teach-in produces a baseline event", () => {
    const context = tedge.createContext({});
    const teachIn = {
      time: new Date("2026-01-01T00:00:00Z"),
      topic: "vibration/control/fan-teach",
      payload: JSON.stringify({ action: "teach-in", windows: 8 }),
    };
    expect(flow.onMessage(teachIn, context)).toHaveLength(0);
    const output = run(
      frames("fan-teach", "2026-01-01T00:00:00Z", {
        seconds: 12,
        speed: () => F1,
        ...healthy,
      }),
      context,
    );
    const baseline = output.filter(
      (m) => m.topic === "te/device/fan-teach///e/vibration_baseline",
    );
    expect(baseline).toHaveLength(1);
    expect(tedge.decodeJsonPayload(baseline[0].payload).spectrum.averages).toBe(
      4,
    );
  });

  test("a run-up through a resonance produces one capture with the resonance speed", () => {
    const context = tedge.createContext({});
    const output = run(
      frames("fan-runup", "2026-01-01T00:00:00Z", {
        seconds: 45,
        speed: runUp,
        resonance: true,
        ...imbalance,
      }),
      context,
    );
    const captures = output.filter(
      (m) => m.topic === "vibration/capture/fan-runup",
    );
    expect(captures).toHaveLength(1);
    const { event, attachment } = tedge.decodeJsonPayload(captures[0].payload);
    expect(event.type).toBe("vibration_runup");
    expect(event.runup.speed_min_rpm).toBe(0);
    expect(event.runup.speed_max_rpm).toBeGreaterThan(1460);
    expect(event.runup.resonance_rpm).toBeGreaterThan(FN * 60 * 0.97);
    expect(event.runup.resonance_rpm).toBeLessThan(FN * 60 * 1.03);
    expect(event.runup.skip_band_rpm).toEqual([
      Math.round(event.runup.resonance_rpm * 0.95),
      Math.round(event.runup.resonance_rpm * 1.05),
    ]);
    expect(attachment.content.format).toBe("vibration-runup-v1");
    expect(attachment.content.amplitudes).toHaveLength(
      attachment.content.t.length,
    );
    expect(attachment.content.amplitudes[0]).toHaveLength(251); // 0–250 Hz
  });

  test("a stopped fan produces nothing", () => {
    const output = run(
      frames("fan-stopped", "2026-01-01T00:00:00Z", {
        seconds: 60,
        speed: () => 0,
      }),
      tedge.createContext({}),
    );
    expect(output).toHaveLength(0);
  });

  test("ignores payloads that are not frames", () => {
    const context = tedge.createContext({});
    const message = (payload: string) => ({
      time: new Date("2026-01-01T00:00:00Z"),
      topic: "sensors/vibration/fan-bad",
      payload,
    });
    expect(flow.onMessage(message("not json"), context)).toHaveLength(0);
    expect(flow.onMessage(message('{"samples": []}'), context)).toHaveLength(0);
    expect(flow.onMessage(message('{"value": 1}'), context)).toHaveLength(0);
  });
});
