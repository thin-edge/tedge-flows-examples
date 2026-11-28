import { fft, getTables } from "./fft";

/** Equivalent noise bandwidth of the Hann window, in bins */
export const HANN_ENBW = 1.5;

export interface AnalysisConfig {
  /** No velocity below this frequency (integration would divide by almost zero) */
  integrate_min_hz: number;
  /** Band for the overall velocity RMS */
  band_low_hz: number;
  band_high_hz: number;
  /** Search range for the running speed (1x) */
  speed_min_hz: number;
  speed_max_hz: number;
  /** Number of fan blades, for the blade pass frequency */
  blades: number;
  /** Bearing outer race defect frequency as a multiple of running speed */
  bpfo_order: number;
}

export interface Analysis {
  /** Frequency resolution in Hz */
  df: number;
  /** Single-sided velocity spectrum in mm/s RMS, bins 0..n/2 */
  velocity: Float64Array;
  /** Running speed in Hz, or null when no clear running-speed line is found */
  speed: number | null;
  /** Overall velocity RMS in mm/s between band_low_hz and band_high_hz */
  velocity_rms: number;
  order_1x?: number;
  order_2x?: number;
  order_3x?: number;
  blade_pass?: number;
  bearing_bpfo?: number;
}

/**
 * Velocity spectrum of one analysis window of acceleration samples (m/s²):
 * mean removal, Hann window, FFT, single-sided RMS amplitudes corrected for the
 * window's coherent gain, then integration to velocity by dividing by 2πf.
 */
export function velocitySpectrum(
  samples: ArrayLike<number>,
  fs: number,
  integrateMinHz: number,
): { df: number; velocity: Float64Array } {
  const n = samples.length;
  const t = getTables(n);
  const { re, im } = t;
  const df = fs / n;
  const half = n / 2;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += samples[i];
  mean /= n;
  for (let i = 0; i < n; i++) {
    re[i] = (samples[i] - mean) * t.hann[i];
    im[i] = 0;
  }
  fft(re, im, t);
  const scale = (2 * Math.SQRT2) / n; // single-sided RMS, Hann coherent gain 0.5
  const velocity = new Float64Array(half + 1);
  // The Nyquist bin (k = n/2) has no mirror image and would need a factor of 1, not 2. It lies above every
  // band the flow uses, so it stays 0.
  for (let k = 1; k < half; k++) {
    const f = k * df;
    if (f < integrateMinHz) continue;
    const amplitude = Math.sqrt(re[k] * re[k] + im[k] * im[k]) * scale;
    velocity[k] = (amplitude / (2 * Math.PI * f)) * 1000; // m/s -> mm/s
  }
  return { df, velocity };
}

/**
 * RMS amplitude of a spectral line near frequency f. A line between two bins
 * spreads over its neighbors, so the power of the bins within ±2 is summed and
 * corrected for the window's noise bandwidth.
 */
export function lineAmplitude(v: Float64Array, df: number, f: number): number {
  const k0 = Math.round(f / df);
  let sum = 0;
  for (let k = Math.max(1, k0 - 2); k <= Math.min(v.length - 1, k0 + 2); k++) {
    sum += v[k] * v[k];
  }
  return Math.sqrt(sum / HANN_ENBW);
}

/** Overall RMS of the spectrum between low and high frequency */
export function bandRms(
  v: Float64Array,
  df: number,
  lowHz: number,
  highHz: number,
): number {
  let sum = 0;
  const last = Math.min(v.length - 1, Math.floor(highHz / df));
  for (let k = Math.ceil(lowHz / df); k <= last; k++) sum += v[k] * v[k];
  return Math.sqrt(sum / HANN_ENBW);
}

/**
 * Running speed from the strongest line in the search range, without a
 * tachometer. The line must stand out from the floor and be narrow: a structural
 * resonance excited by noise is a broad hump and must not be read as a speed,
 * otherwise a stopped fan appears to run.
 */
export function estimateSpeed(
  v: Float64Array,
  df: number,
  cfg: AnalysisConfig,
): number | null {
  const k1 = Math.max(2, Math.ceil(cfg.speed_min_hz / df));
  const k2 = Math.min(v.length - 2, Math.floor(cfg.speed_max_hz / df));
  if (k2 <= k1) return null;
  let kp = k1;
  for (let k = k1; k <= k2; k++) if (v[k] > v[kp]) kp = k;
  const sorted = Array.from(v.subarray(k1, k2 + 1)).sort((a, b) => a - b);
  const median = sorted[sorted.length >> 1];
  // Compare with the spectrum 4 bins away. Below integrate_min_hz the spectrum is 0, so near the lower end
  // of the search range the lower reference moves up to the first bin with a value, at least 3 bins away.
  const kFirst = Math.max(1, Math.ceil(cfg.integrate_min_hz / df));
  const narrow = (k: number) => {
    const low = Math.max(k - 4, kFirst);
    const lower = low <= k - 3 ? v[low] || 0 : 0;
    return v[k] >= 5 * Math.max(lower, v[k + 4] || 0);
  };
  if (!(v[kp] > 8 * median) || !narrow(kp)) return null;
  // Parabolic interpolation of the log amplitudes around the peak bin
  const a = Math.log(v[kp - 1] || 1e-12);
  const b = Math.log(v[kp]);
  const c = Math.log(v[kp + 1] || 1e-12);
  const d = a - 2 * b + c;
  let f = (kp + (d !== 0 ? (0.5 * (a - c)) / d : 0)) * df;
  // If the strongest line is 2x running speed, step down to 1x
  if (
    f / 2 >= cfg.speed_min_hz &&
    lineAmplitude(v, df, f / 2) > 0.3 * lineAmplitude(v, df, f) &&
    narrow(Math.round(f / 2 / df))
  ) {
    f /= 2;
  }
  return f;
}

/** Velocity spectrum, running speed and features of one analysis window */
export function analyze(
  samples: ArrayLike<number>,
  fs: number,
  cfg: AnalysisConfig,
): Analysis {
  const { df, velocity } = velocitySpectrum(samples, fs, cfg.integrate_min_hz);
  const speed = estimateSpeed(velocity, df, cfg);
  const result: Analysis = {
    df,
    velocity,
    speed,
    velocity_rms: bandRms(velocity, df, cfg.band_low_hz, cfg.band_high_hz),
  };
  if (speed) {
    result.order_1x = lineAmplitude(velocity, df, speed);
    result.order_2x = lineAmplitude(velocity, df, 2 * speed);
    result.order_3x = lineAmplitude(velocity, df, 3 * speed);
    result.blade_pass = lineAmplitude(velocity, df, cfg.blades * speed);
    result.bearing_bpfo = lineAmplitude(velocity, df, cfg.bpfo_order * speed);
  }
  return result;
}

/** Bin-wise RMS average of several spectra of equal length */
export function rmsAverage(spectra: Float64Array[]): Float64Array {
  const out = new Float64Array(spectra[0].length);
  for (const s of spectra) {
    for (let k = 0; k < out.length; k++) out[k] += s[k] * s[k];
  }
  for (let k = 0; k < out.length; k++) {
    out[k] = Math.sqrt(out[k] / spectra.length);
  }
  return out;
}
