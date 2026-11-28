/**
 * Radix-2 FFT with cached twiddle factors, bit-reversal table and Hann window.
 *
 * Plain loops over typed arrays: the flows runtime (QuickJS) has no JIT, so the
 * O(n log n) algorithm matters. A 4096-point transform takes about 10 ms there,
 * while a direct DFT of the same size exceeds the per-call execution budget.
 */
export interface FftTables {
  n: number;
  cos: Float64Array;
  sin: Float64Array;
  hann: Float64Array;
  rev: Uint32Array;
  re: Float64Array;
  im: Float64Array;
}

const cache = new Map<number, FftTables>();

export function getTables(n: number): FftTables {
  const cached = cache.get(n);
  if (cached) return cached;
  const levels = Math.round(Math.log2(n));
  if (1 << levels !== n) {
    throw new Error(`FFT length must be a power of two, got ${n}`);
  }
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  const hann = new Float64Array(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  for (let i = 0; i < n; i++) {
    // Periodic Hann window: coherent gain 0.5, equivalent noise bandwidth 1.5 bins
    hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    let x = i;
    let r = 0;
    for (let j = 0; j < levels; j++) {
      r = (r << 1) | (x & 1);
      x >>>= 1;
    }
    rev[i] = r;
  }
  const tables = {
    n,
    cos,
    sin,
    hann,
    rev,
    re: new Float64Array(n),
    im: new Float64Array(n),
  };
  cache.set(n, tables);
  return tables;
}

/** In-place iterative forward FFT of (re, im). Both arrays must have length t.n. */
export function fft(re: Float64Array, im: Float64Array, t: FftTables): void {
  const n = t.n;
  for (let i = 0; i < n; i++) {
    const j = t.rev[i];
    if (j > i) {
      let tmp = re[i];
      re[i] = re[j];
      re[j] = tmp;
      tmp = im[i];
      im[i] = im[j];
      im[j] = tmp;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let i = 0; i < n; i += size) {
      for (let j = i, k = 0; j < i + half; j++, k += step) {
        const l = j + half;
        const tre = re[l] * t.cos[k] + im[l] * t.sin[k];
        const tim = im[l] * t.cos[k] - re[l] * t.sin[k];
        re[l] = re[j] - tre;
        im[l] = im[j] - tim;
        re[j] += tre;
        im[j] += tim;
      }
    }
  }
}
