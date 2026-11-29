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
  /** Sample rate in Hz, 4096 if not given; one frame always holds 1 s of samples */
  fs?: number;
}

function random(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function frames(device: string, start: string, s: Signal): tedge.Message[] {
  const fs = s.fs ?? FS;
  const rand = random(20261128);
  const gauss = () => {
    let u = 0;
    while (u === 0) u = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
  };
  // Noise through a band-pass at FN: the structure rings at its resonance even when the fan stands still
  const w0 = (2 * Math.PI * FN) / fs;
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
    for (let i = 0; i < fs; i++) {
      const t = (frame * fs + i) / fs;
      const f = s.speed(t);
      phase += (2 * Math.PI * f) / fs;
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
        fs,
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

/** Output messages of one type, for example "m/vibration" or "e/vibration_runup" */
function ofType(output: tedge.Message[], type: string) {
  return output.filter((m) => m.topic.endsWith(`///${type}`));
}

/** The same frames with another time field, for example a Unix timestamp */
function withTime(messages: tedge.Message[], time: (ms: number) => unknown) {
  return messages.map((m) => ({
    ...m,
    payload: JSON.stringify({
      ...tedge.decodeJsonPayload(m.payload),
      time: time(m.time.getTime()),
    }),
  }));
}

function control(device: string, payload: string, context: flow.FlowContext) {
  return flow.onMessage(
    {
      time: new Date("2026-01-01T00:00:00Z"),
      topic: `vibration/control/${device}`,
      payload,
    },
    context,
  );
}

const healthy = { v1: 0.9, v2: 0.5, bpf: 1.0 };
const imbalance = { v1: 2.8, v2: 0.7, bpf: 1.1, bpfo: 0.35 };
/** Start from standstill at t = 3 s, smooth ramp to full speed in the given time */
const ramp = (seconds: number) => (t: number) => {
  if (t < 3) return 0;
  const u = Math.min(1, (t - 3) / seconds);
  return F1 * u * u * (3 - 2 * u);
};
const runUp = ramp(30);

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

  test("leaves the Nyquist bin at 0", () => {
    // A signal at half the sample rate puts its power into the Nyquist bin, which has no mirror image
    const nyquist = Array.from({ length: 4096 }, (_, i) =>
      i % 2 ? 0.1 : -0.1,
    );
    const { velocity } = velocitySpectrum(nyquist, FS, 2);
    expect(velocity).toHaveLength(2049);
    expect(velocity[2048]).toBe(0);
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
    // 1x at 40% of 2x, clearly above the 30% threshold
    const [m] = frames("speed-2", "2026-01-01T00:00:00Z", {
      seconds: 1,
      speed: () => F1,
      v1: 0.8,
      v2: 2.0,
    });
    const { df, velocity } = spectrumOf(m);
    expect(estimateSpeed(velocity, df, cfg)).toBeCloseTo(F1, 1);
  });

  test("takes the 2x line as the speed when 1x is below 30% of it", () => {
    // The documented limit of the half-frequency check
    const [m] = frames("speed-2x", "2026-01-01T00:00:00Z", {
      seconds: 1,
      speed: () => F1,
      v1: 0.4,
      v2: 2.0,
    });
    const { df, velocity } = spectrumOf(m);
    expect(estimateSpeed(velocity, df, cfg)).toBeCloseTo(2 * F1, 1);
  });

  test("none for a stopped fan whose structure rings at its resonance", () => {
    const [m] = frames("speed-3", "2026-01-01T00:00:00Z", {
      seconds: 1,
      speed: () => 0,
    });
    const { df, velocity } = spectrumOf(m);
    expect(estimateSpeed(velocity, df, cfg)).toBeNull();
  });

  /** Velocity spectrum at 1 Hz resolution, 0 below integrate_min_hz like a computed one */
  const spectrum = (value: (k: number) => number) => {
    const v = new Float64Array(2049);
    for (let k = 2; k < 2048; k++) v[k] = value(k);
    return v;
  };

  test("none from a smooth slope at the lower end of the search range", () => {
    // Noise that rises toward low frequencies has no line. 4 Hz below 5 Hz lies under integrate_min_hz,
    // so the narrow-peak test must compare with the first bin that has a value
    const slope = spectrum((k) => 100 / k ** 3);
    expect(estimateSpeed(slope, 1, cfg)).toBeNull();
    // A narrow line close to the lower end is still found
    const line = spectrum(() => 0.01);
    line[6] = 1;
    expect(estimateSpeed(line, 1, cfg)).toBeCloseTo(6, 2);
  });

  test("a line must stand out more than 8 times from the noise floor", () => {
    const line = (height: number) => {
      const v = spectrum(() => 1);
      v[20] = height;
      return v;
    };
    expect(estimateSpeed(line(6), 1, cfg)).toBeNull(); // narrow, but only 6 times the floor
    expect(estimateSpeed(line(10), 1, cfg)).toBeCloseTo(20, 2);
  });

  test("a broad hump at half the frequency of the strongest line is not 1x", () => {
    // A fan at 30 Hz on a structure whose resonance near 15 Hz rings with the noise
    const v = spectrum((k) => 0.01 + 0.4 * Math.exp(-(((k - 15) / 4) ** 2)));
    v[30] = 1;
    expect(estimateSpeed(v, 1, cfg)).toBeCloseTo(30, 2);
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
        unknown_setting: 3,
      }),
    );
    expect(cfg.blades).toBe(6);
    expect(cfg.snapshot_every).toBe(20);
    expect(cfg.bpfo_order).toBe(flow.DEFAULTS.bpfo_order);
    expect(cfg.limit_order_1x).toBe(flow.DEFAULTS.limit_order_1x);
    expect(cfg).not.toHaveProperty("unknown_setting");
  });

  test("frame time: ISO string or Unix timestamp in seconds or milliseconds, else the receive time", () => {
    const received = new Date("2026-01-01T12:00:00Z");
    const t = Date.parse("2026-11-28T09:33:47.250Z");
    expect(flow.frameTime("2026-11-28T09:33:47.250Z", received)).toBe(t);
    expect(flow.frameTime(t / 1000, received)).toBe(t);
    expect(flow.frameTime(t, received)).toBe(t);
    for (const invalid of [undefined, null, "", "now", 0, -1, 1e20, {}]) {
      expect(flow.frameTime(invalid, received)).toBe(received.getTime());
    }
  });

  test("each output carries the time of the center of its last analysis window", () => {
    const output = run(
      frames("fan-time", "2026-01-01T00:00:00Z", {
        seconds: 12,
        speed: () => F1,
        ...healthy,
      }),
      tedge.createContext({}),
    );
    // Windows every 0.5 s, the first centered at 0.5 s; the measurement averages windows 4 to 23
    const [measurement] = ofType(output, "m/vibration");
    expect(measurement.time.toISOString()).toBe("2026-01-01T00:00:11.500Z");
    expect(tedge.decodeJsonPayload(measurement.payload).time).toBe(
      "2026-01-01T00:00:11.500Z",
    );
  });

  test("a Unix timestamp in seconds or milliseconds gives the same output as an ISO time", () => {
    const outputOf = (device: string, time?: (ms: number) => unknown) => {
      const input = frames(device, "2026-01-01T00:00:00Z", {
        seconds: 12,
        speed: () => F1,
        ...imbalance,
      });
      return run(
        time ? withTime(input, time) : input,
        tedge.createContext({}),
      ).map((m) => m.payload);
    };
    const iso = outputOf("fan-time-iso");
    expect(iso).toHaveLength(2); // measurement and alarm
    expect(outputOf("fan-time-s", (ms) => ms / 1000)).toEqual(iso);
    expect(outputOf("fan-time-ms", (ms) => ms)).toEqual(iso);
  });

  test("a frame without a valid time uses the receive time and the device keeps working", () => {
    const input = frames("fan-time-invalid", "2026-01-01T00:00:00Z", {
      seconds: 24,
      speed: () => F1,
      ...imbalance,
    });
    // The first 12 frames carry a time that does not parse; frames() sets the receive time to the
    // time of the first sample
    const output = run(
      [...withTime(input.slice(0, 12), () => "now"), ...input.slice(12)],
      tedge.createContext({}),
    );
    expect(
      ofType(output, "m/vibration").map((m) => m.time.toISOString()),
    ).toEqual(["2026-01-01T00:00:11.500Z", "2026-01-01T00:00:21.500Z"]);
  });

  test("a pause of more than 0.5 s starts a new stream", () => {
    const context = tedge.createContext({});
    const signal = { seconds: 12, speed: () => F1, ...healthy };
    run(frames("fan-pause", "2026-01-01T00:00:00Z", signal), context);
    const output = run(
      frames("fan-pause", "2026-01-01T00:01:00Z", signal),
      context,
    );
    // The windows count again from the first frame after the pause
    expect(
      ofType(output, "m/vibration").map((m) => m.time.toISOString()),
    ).toEqual(["2026-01-01T00:01:11.500Z"]);
  });

  test("a change of the sample rate starts a new stream", () => {
    const context = tedge.createContext({ snapshot_every: 1 });
    const before = frames("fan-rate", "2026-01-01T00:00:00Z", {
      seconds: 20,
      speed: () => F1,
      ...healthy,
    });
    run(before.slice(0, 18), context);
    // A teach-in that collects 4 of its 8 windows before the change
    control("fan-rate", '{"action": "teach-in", "windows": 8}', context);
    run(before.slice(18), context);
    const output = run(
      frames("fan-rate", "2026-01-01T00:00:20Z", {
        seconds: 10,
        speed: () => F1,
        ...healthy,
        fs: 8192,
      }),
      context,
    );
    const spectra = [
      ...ofType(output, "e/vibration_spectrum"),
      ...ofType(output, "e/vibration_baseline"),
    ].map((m) => tedge.decodeJsonPayload(m.payload).spectrum);
    expect(spectra.length).toBeGreaterThan(1);
    expect(ofType(output, "e/vibration_baseline")).toHaveLength(1);
    for (const spectrum of spectra) {
      // 0 to 1000 Hz at 2 Hz resolution, not averaged with the 1 Hz spectra from before the change
      expect(spectrum.df).toBe(2);
      expect(spectrum.amplitudes).toHaveLength(501);
      expect(spectrum.amplitudes).not.toContain(null);
    }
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
    // No alarm is raised (the only alarm message is the clear after a start, see below)
    expect(
      output.some((m) => m.topic.includes("/a/") && m.payload !== ""),
    ).toBe(false);
  });

  test("clears a possibly stale alarm on the first measurement after a mapper restart", () => {
    // A fresh context holds no alarm state, as after a restart of the mapper
    const output = run(
      frames("fan-restart", "2026-01-01T00:00:00Z", {
        seconds: 24,
        speed: () => F1,
        ...healthy,
      }),
      tedge.createContext({}),
    );
    const alarms = output.filter(
      (m) => m.topic === "te/device/fan-restart///a/vibration_imbalance",
    );
    expect(alarms).toHaveLength(1);
    expect(alarms[0].payload).toBe("");
    expect(alarms[0].mqtt).toEqual({ retain: true, qos: 1 });
  });

  test("a run-up starts from a rising speed, not from a missing reading", () => {
    const cfg = flow.settings(tedge.createContext({}));
    // A missing reading while the fan runs at a steady speed
    expect(
      flow.isRunUp([24.6, 24.6, null, 24.6, 24.6, 24.6, 24.6], FS, cfg),
    ).toBe(false);
    // A start from standstill
    expect(
      flow.isRunUp([null, null, null, null, null, 6.1, 6.4], FS, cfg),
    ).toBe(true);
    // A speed increase of 0.8 Hz per second while running
    expect(flow.isRunUp([20, 20, 20.4, 20.8, 21.2, 21.6, 22], FS, cfg)).toBe(
      true,
    );
    // Two readings that differ by more than 2 Hz are not a consistent start
    expect(
      flow.isRunUp([null, null, null, null, null, 6.1, 9.5], FS, cfg),
    ).toBe(false);
  });

  test("the fan runs when the last 4 speed readings agree within 1 Hz", () => {
    expect(flow.isRunning([24.6, 24.7, 24.8, 24.6])).toBe(true);
    expect(flow.isRunning([24.6, 24.7, 26.0, 24.6])).toBe(false); // a stray reading
    expect(flow.isRunning([24.6, null, 24.7, 24.6])).toBe(false);
    expect(flow.isRunning([24.7, 24.6, 24.6])).toBe(false); // fewer than 4 readings
  });

  test("a recording drops isolated speed readings and keeps readings on a steep ramp", () => {
    const clean = (speeds: (number | null)[]) => {
      const track = speeds.map((speed) => ({ speed, o1: speed ? 1 : 0 }));
      flow.cleanSpeeds(track);
      return track.map((f) => f.speed);
    };
    expect(clean([20, 20.5, 31, 21.5, 22])).toEqual([20, 20.5, null, 21.5, 22]);
    expect(clean([null, 15, null, null])).toEqual([null, null, null, null]);
    // 2 Hz per window: neither neighbor is within 1.5 Hz, but the midpoint of both is
    expect(clean([10, 10.5, 12.5, 14.5, 16.5, 17])).toEqual([
      10, 10.5, 12.5, 14.5, 16.5, 17,
    ]);
  });

  test("a fan at part load close to the resonance produces spectra and no run-up events", () => {
    // At 20 Hz the 1x line of the healthy fan is weak, and the resonance hump at 15.8 Hz is close:
    // some windows find no speed, which must not count as a start
    const output = run(
      frames("fan-partload", "2026-01-01T00:00:00Z", {
        seconds: 120,
        speed: () => 20,
        ...healthy,
      }),
      tedge.createContext({ snapshot_every: 20 }),
    );
    expect(output.some((m) => m.topic.endsWith("/e/vibration_runup"))).toBe(
      false,
    );
    expect(
      output.filter((m) => m.topic.endsWith("/e/vibration_spectrum")).length,
    ).toBeGreaterThan(5);
  });

  test("a small speed step produces no run-up event", () => {
    const output = run(
      frames("fan-step", "2026-01-01T00:00:00Z", {
        seconds: 45,
        speed: (t) => (t < 20 ? 23.2 : 24.7),
        ...imbalance,
      }),
      tedge.createContext({}),
    );
    expect(output.some((m) => m.topic.endsWith("/e/vibration_runup"))).toBe(
      false,
    );
    const measurements = output.filter(
      (m) => m.topic === "te/device/fan-step///m/vibration",
    );
    expect(measurements.length).toBeGreaterThan(2);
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
    expect(second.some((m) => m.topic.endsWith("/e/vibration_runup"))).toBe(
      false,
    );
  });

  test("raises the alarm once while the 1x amplitude stays above the limit", () => {
    const output = run(
      frames("fan-alarm-once", "2026-01-01T00:00:00Z", {
        seconds: 36,
        speed: () => F1,
        ...imbalance,
      }),
      tedge.createContext({}),
    );
    expect(ofType(output, "m/vibration")).toHaveLength(3);
    expect(ofType(output, "a/vibration_imbalance")).toHaveLength(1);
  });

  test("keeps the alarm while the 1x amplitude stays between 90% and 100% of the limit", () => {
    const context = tedge.createContext({});
    run(
      frames("fan-hysteresis", "2026-01-01T00:00:00Z", {
        seconds: 12,
        speed: () => F1,
        ...imbalance,
      }),
      context,
    );
    const output = run(
      frames("fan-hysteresis", "2026-01-01T00:00:12Z", {
        seconds: 24,
        speed: () => F1,
        ...imbalance,
        v1: 2.05,
      }),
      context,
    );
    const levels = ofType(output, "m/vibration").map(
      (m) => tedge.decodeJsonPayload(m.payload).vibration.order_1x,
    );
    expect(levels).toHaveLength(2);
    for (const level of levels) {
      expect(level).toBeGreaterThan(0.9 * 2.2);
      expect(level).toBeLessThan(2.2);
    }
    expect(ofType(output, "a/vibration_imbalance")).toHaveLength(0);
  });

  test("limit_order_1x = 0 disables the alarm", () => {
    const output = run(
      frames("fan-noalarm", "2026-01-01T00:00:00Z", {
        seconds: 12,
        speed: () => F1,
        ...imbalance,
      }),
      tedge.createContext({ limit_order_1x: 0, snapshot_every: 20 }),
    );
    expect(ofType(output, "m/vibration")).toHaveLength(1);
    expect(output.some((m) => m.topic.includes("/a/"))).toBe(false);
    const [snapshot] = ofType(output, "e/vibration_spectrum");
    expect(tedge.decodeJsonPayload(snapshot.payload).spectrum.limits).toEqual(
      [],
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
    // The baseline averages the spectra of the requested 8 windows
    expect(tedge.decodeJsonPayload(baseline[0].payload).spectrum.averages).toBe(
      8,
    );
  });

  test("only a teach-in message starts a teach-in, with the requested number of windows", () => {
    const context = tedge.createContext({});
    expect(control("fan-control", '{"action": "reboot"}', context)).toEqual([]);
    expect(control("fan-control", "teach-in", context)).toEqual([]); // not JSON
    const input = frames("fan-control", "2026-01-01T00:00:00Z", {
      seconds: 16,
      speed: () => F1,
      ...healthy,
    });
    const before = run(input.slice(0, 12), context);
    expect(ofType(before, "e/vibration_baseline")).toHaveLength(0);

    control("fan-control", '{"action": "teach-in", "windows": 3}', context);
    const after = run(input.slice(12), context);
    const baseline = ofType(after, "e/vibration_baseline");
    expect(baseline).toHaveLength(1);
    expect(tedge.decodeJsonPayload(baseline[0].payload).spectrum.averages).toBe(
      3,
    );
  });

  test("spectrum snapshots and teach-ins wait until the speed is stable", () => {
    const context = tedge.createContext({ snapshot_every: 1 });
    control("fan-drift", '{"action": "teach-in", "windows": 8}', context);
    // The speed drifts by 0.1 Hz/s for 20 s: the fan runs, but the speed is not within 0.2 Hz for 5 s
    const output = run(
      frames("fan-drift", "2026-01-01T00:00:00Z", {
        seconds: 35,
        speed: (t) => 22 + 0.1 * Math.min(t, 20),
        ...imbalance,
      }),
      context,
    );
    expect(ofType(output, "m/vibration").length).toBeGreaterThan(1);
    expect(ofType(output, "e/vibration_baseline")).toHaveLength(1);
    const events = output.filter((m) => m.topic.includes("/e/"));
    expect(events.length).toBeGreaterThan(1);
    for (const event of events) {
      expect(event.time.getTime()).toBeGreaterThan(
        Date.parse("2026-01-01T00:00:21Z"),
      );
    }
  });

  test("a run-up through a resonance produces one run-up event with the resonance speed", () => {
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
    const events = output.filter(
      (m) => m.topic === "te/device/fan-runup///e/vibration_runup",
    );
    expect(events).toHaveLength(1);
    // Fits one MQTT message to Cumulocity (c8y.mapper.mqtt.max_payload_size)
    expect((events[0].payload as string).length).toBeLessThan(16184);
    const { text, runup, tracking, spectrogram } = tedge.decodeJsonPayload(
      events[0].payload,
    );
    expect(text).toMatch(
      /^Run-up from 0 to 1,4\d\d rpm, resonance at \d+ rpm$/,
    );
    expect(runup.speed_min_rpm).toBe(0);
    expect(runup.speed_max_rpm).toBeGreaterThan(1460);
    expect(runup.resonance_rpm).toBeGreaterThan(FN * 60 * 0.97);
    expect(runup.resonance_rpm).toBeLessThan(FN * 60 * 1.03);
    // Half-power band around the resonance; with 10% damping about ±10% of the resonance speed
    const [low, high] = runup.skip_band_rpm;
    expect(low).toBeLessThan(runup.resonance_rpm);
    expect(high).toBeGreaterThan(runup.resonance_rpm);
    expect(low).toBeGreaterThan(runup.resonance_rpm * 0.8);
    expect(high).toBeLessThan(runup.resonance_rpm * 1.25);
    // One speed and 1x value per window, one spectrogram column per two windows
    expect(tracking.order_1x).toHaveLength(runup.frames);
    expect(spectrogram.levels).toHaveLength(Math.ceil(runup.frames / 2));
    expect(spectrogram.levels[0]).toHaveLength(126); // 0–250 Hz in 2 Hz steps
    expect(spectrogram.df).toBe(2);
    const loudest = Math.max(...spectrogram.levels.flat());
    expect(loudest).toBeGreaterThan(50); // 1x at the resonance, about 8 mm/s
  });

  test("a fast run-up of 10 seconds keeps the readings on the ramp and finds the resonance", () => {
    const output = run(
      frames("fan-fastrunup", "2026-01-01T00:00:00Z", {
        seconds: 30,
        speed: ramp(10),
        resonance: true,
        ...imbalance,
      }),
      tedge.createContext({}),
    );
    const events = output.filter(
      (m) => m.topic === "te/device/fan-fastrunup///e/vibration_runup",
    );
    expect(events).toHaveLength(1);
    const { runup } = tedge.decodeJsonPayload(events[0].payload);
    expect(runup.resonance_rpm).toBeGreaterThan(FN * 60 * 0.93);
    expect(runup.resonance_rpm).toBeLessThan(FN * 60 * 1.07);
  });

  test("a speed increase above the resonance reports no resonance", () => {
    // From 1,200 to 1,482 rpm: the 1x amplitude falls with the speed, so its peak is at the start of the
    // recording, which is not a resonance
    const output = run(
      frames("fan-speedup", "2026-01-01T00:00:00Z", {
        seconds: 45,
        speed: (t) => (t < 20 ? 20 : t < 25 ? 20 + (t - 20) * 0.94 : F1),
        resonance: true,
        ...imbalance,
      }),
      tedge.createContext({}),
    );
    const events = output.filter(
      (m) => m.topic === "te/device/fan-speedup///e/vibration_runup",
    );
    expect(events).toHaveLength(1);
    const { text, runup } = tedge.decodeJsonPayload(events[0].payload);
    expect(runup.resonance_rpm).toBeNull();
    expect(runup.skip_band_rpm).toBeNull();
    expect(text).toMatch(/^Run-up from 1,[12]\d\d to 1,4\d\d rpm$/); // no resonance in the text
  });

  test("a run-up without a resonance in its speed range reports none", () => {
    // The 1x amplitude grows with the speed and peaks at the operating point
    const output = run(
      frames("fan-plainrunup", "2026-01-01T00:00:00Z", {
        seconds: 45,
        speed: runUp,
        ...imbalance,
      }),
      tedge.createContext({}),
    );
    const events = ofType(output, "e/vibration_runup");
    expect(events).toHaveLength(1);
    const { text, runup } = tedge.decodeJsonPayload(events[0].payload);
    expect(text).toMatch(/^Run-up from 0 to 1,4\d\d rpm$/);
    expect(runup.resonance_rpm).toBeNull();
    expect(runup.skip_band_rpm).toBeNull();
  });

  test("no measurements during a run-up recording, and the next ones at the new speed", () => {
    // A slow start of 60 s: for most of the ramp the speed readings agree within 1 Hz, as when running
    const output = run(
      frames("fan-runup-measure", "2026-01-01T00:00:00Z", {
        seconds: 80,
        speed: ramp(60),
        ...imbalance,
      }),
      tedge.createContext({}),
    );
    const events = ofType(output, "e/vibration_runup");
    expect(events).toHaveLength(1);
    const measurements = ofType(output, "m/vibration");
    expect(measurements.length).toBeGreaterThan(0);
    for (const m of measurements) {
      expect(m.time.getTime()).toBeGreaterThan(events[0].time.getTime());
      expect(
        tedge.decodeJsonPayload(m.payload).vibration.speed,
      ).toBeGreaterThan(1475);
    }
  });

  test("a start that is aborted ends the recording when the fan stops", () => {
    // Up to 900 rpm, then the fan coasts down and stops: the speed never becomes stable
    const speed = (t: number) =>
      t < 3
        ? 0
        : t < 13
          ? 15 * ((t - 3) / 10)
          : t < 16
            ? 15
            : t < 21
              ? 15 * (1 - (t - 16) / 5)
              : 0;
    const output = run(
      frames("fan-aborted", "2026-01-01T00:00:00Z", {
        seconds: 45,
        speed,
        resonance: true,
        ...imbalance,
      }),
      tedge.createContext({}),
    );
    const events = ofType(output, "e/vibration_runup");
    expect(events).toHaveLength(1);
    const { text, runup } = tedge.decodeJsonPayload(events[0].payload);
    expect(text).toMatch(/^Run-up from 0 to (8[5-9]\d|9[0-4]\d) rpm$/);
    expect(runup.frames).toBeLessThan(60); // ended 10 windows after the last reading
  });

  test("a start of a few seconds produces no run-up event", () => {
    // A jog through the drive, up to 900 rpm and down within 5 s: it starts a recording, but with
    // fewer than 10 speed readings it is not a run-up
    const speed = (t: number) =>
      t < 3
        ? 0
        : t < 3.5
          ? 18 * (t - 3)
          : t < 6.5
            ? 9 + 2 * (t - 3.5)
            : t < 7.5
              ? 15 * (7.5 - t)
              : 0;
    const output = run(
      frames("fan-bump", "2026-01-01T00:00:00Z", {
        seconds: 20,
        speed,
        ...imbalance,
      }),
      tedge.createContext({}),
    );
    expect(output).toHaveLength(0);
  });

  test("a recording ends after max_capture_windows", () => {
    const output = run(
      frames("fan-capped", "2026-01-01T00:00:00Z", {
        seconds: 45,
        speed: runUp,
        resonance: true,
        ...imbalance,
      }),
      tedge.createContext({ max_capture_windows: 40 }),
    );
    const events = ofType(output, "e/vibration_runup");
    expect(events.length).toBeGreaterThan(0);
    expect(tedge.decodeJsonPayload(events[0].payload).runup.frames).toBe(40);
  });

  test("a second run-up soon after the first records only its own windows", () => {
    // A start to 900 rpm, then 7 s after the start ended a speed increase to full speed
    const speed = (t: number) =>
      t < 3
        ? 0
        : t < 13
          ? 15 * ((t - 3) / 10)
          : t < 20
            ? 15
            : t < 24
              ? 15 + (F1 - 15) * ((t - 20) / 4)
              : F1;
    const output = run(
      frames("fan-tworunups", "2026-01-01T00:00:00Z", {
        seconds: 40,
        speed,
        ...imbalance,
      }),
      tedge.createContext({}),
    );
    const events = ofType(output, "e/vibration_runup");
    expect(events).toHaveLength(2);
    const second = tedge.decodeJsonPayload(events[1].payload);
    expect(Date.parse(second.runup.started)).toBeGreaterThan(
      events[0].time.getTime(),
    );
    expect(second.text).toMatch(
      /^Run-up from (8[5-9]\d|9[0-4]\d) to 1,4\d\d rpm$/,
    );
  });

  test("keeps sending spectrum snapshots when run-ups are frequent", () => {
    // Every 20 s the speed dips from 1,482 to 1,260 rpm and recovers within 4 s, which starts a
    // run-up recording. The snapshot interval counts on across the recordings
    const speed = (t: number) => {
      const c = t % 20;
      if (c < 14 || c >= 18) return F1;
      return c < 16
        ? F1 - (F1 - 21) * ((c - 14) / 2)
        : 21 + (F1 - 21) * ((c - 16) / 2);
    };
    const output = run(
      frames("fan-dips", "2026-01-01T00:00:00Z", {
        seconds: 100,
        speed,
        ...imbalance,
      }),
      tedge.createContext({ snapshot_every: 40 }),
    );
    expect(ofType(output, "e/vibration_runup").length).toBeGreaterThan(3);
    expect(ofType(output, "e/vibration_spectrum").length).toBeGreaterThan(1);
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
