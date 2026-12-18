// ============================================================
// AirwayLab — WAT (Wobble Analysis Tool) Engine
// Ported from wat-reference-component.tsx
// FL Score, Regularity Score (SampEn), Periodicity Index (FFT)
// ============================================================

import type { ShadowFlatteningResult, WATResults } from '../types';
import { scaledSamples } from './ned-engine';

// Calibrated against 25 Hz ResMed flow (Löwenstein Prisma records at 5 Hz, #636);
// scaledSamples rescales to the same physical duration at any rate.
const MIN_INSP_SAMPLES = 10; // minimum inspiration length, 0.4 s at 25 Hz

/**
 * Run the complete WAT analysis on flow data.
 *
 * Input-validation guard only: a non-finite or non-positive samplingRate makes
 * stepSize = Math.floor(5 * samplingRate) evaluate to 0, so the minute-vent loop
 * never advances and the worker hangs. The EDF parser already validates the
 * sampling rate at its source (validate-once); this entry guard protects any
 * direct caller of computeWAT. It does not alter the computed output for any
 * valid sampling rate.
 */
export function computeWAT(flowData: Float32Array, samplingRate: number): WATResults {
  if (!Number.isFinite(samplingRate) || samplingRate <= 0) {
    throw new RangeError(
      `computeWAT: samplingRate must be a finite positive number, got ${samplingRate}.`
    );
  }

  const flScore = analyzeFlowLimitation(flowData, samplingRate);
  const shadowFlattening = computeShadowFlattening(flowData, samplingRate);
  const minuteVent = calculateMinuteVent(flowData, samplingRate);

  if (minuteVent.length < 4) {
    return { flScore, regularityScore: 0, periodicityIndex: 0, shadowFlattening };
  }

  const { regularityScore, periodicityIndex } = analyzePeriodicBreathing(minuteVent);

  return { flScore, regularityScore, periodicityIndex, shadowFlattening };
}

// ============================================================
// Flow Limitation Score (0-100)
// Measures mechanical upper airway obstruction via inspiratory
// flow shape. Higher = more flattened flow patterns = worse.
// ============================================================
function analyzeFlowLimitation(flowData: Float32Array, samplingRate: number): number {
  const minInspSamples = scaledSamples(MIN_INSP_SAMPLES, samplingRate);
  const flScores: number[] = [];
  let inInspiration = false;
  let inspirationStart = 0;

  for (let i = 1; i < flowData.length; i++) {
    if (flowData[i]! > 0 && flowData[i - 1]! <= 0) {
      // Positive-going crossing → inspiration start
      inspirationStart = i;
      inInspiration = true;
    } else if (flowData[i]! <= 0 && flowData[i - 1]! > 0 && inInspiration) {
      // Negative-going crossing → inspiration end
      const inspEnd = i;
      const inspLen = inspEnd - inspirationStart;

      if (inspLen >= minInspSamples) {
        // Extract and analyze this inspiration
        const score = scoreInspiration(flowData, inspirationStart, inspEnd);
        if (score >= 0) flScores.push(score);
      }

      inInspiration = false;
    }
  }

  if (flScores.length === 0) return 0;
  return flScores.reduce((a, b) => a + b, 0) / flScores.length;
}

function scoreInspiration(
  flowData: Float32Array,
  start: number,
  end: number
): number {
  let maxFlow = 0;
  for (let i = start; i < end; i++) {
    if (flowData[i]! > maxFlow) maxFlow = flowData[i]!;
  }
  if (maxFlow < 0.1) return -1;

  // Find top half region (normalized flow > 0.5)
  let topStart = -1;
  let topEnd = -1;

  for (let i = start; i < end; i++) {
    if (flowData[i]! / maxFlow > 0.5) {
      if (topStart === -1) topStart = i;
      topEnd = i;
    }
  }

  if (topStart === -1 || topEnd <= topStart) return -1;

  // Variance of normalized top half
  const topLen = topEnd - topStart + 1;
  let sum = 0;
  for (let i = topStart; i <= topEnd; i++) {
    sum += flowData[i]! / maxFlow;
  }
  const mean = sum / topLen;

  let variance = 0;
  for (let i = topStart; i <= topEnd; i++) {
    const diff = flowData[i]! / maxFlow - mean;
    variance += diff * diff;
  }
  variance /= topLen;

  // Flatness score: low variance = flat = flow limited
  return Math.max(0, Math.min(100, ((0.05 - variance) / 0.05) * 100));
}

// ============================================================
// Shadow Flattening Index ("C") — SHADOW METRIC, not displayed.
// Candidate replacement for the FL Score above. Reuses the same
// zero-crossing inspiration segmentation and guards (inspLen>=minInspSamples,
// maxFlow>=0.1) as analyzeFlowLimitation, kept as its own function
// so the FL Score path above stays byte-for-byte unchanged.
//
// Per inspiration: resample flow to 100 points (linear interpolation),
// normalize to unit amplitude (divide by the resampled max), take the
// middle 50% (points 25..74 inclusive), and compute the standard
// deviation of those 50 values. LOW std = flat top = flow limited.
// Per night: mean/median/p10/p90 of that per-breath value, over all
// scored breaths.
// ============================================================
function computeShadowFlattening(
  flowData: Float32Array,
  samplingRate: number
): ShadowFlatteningResult | undefined {
  const minInspSamples = scaledSamples(MIN_INSP_SAMPLES, samplingRate);
  const flatteningStats: number[] = [];
  let inInspiration = false;
  let inspirationStart = 0;

  for (let i = 1; i < flowData.length; i++) {
    if (flowData[i]! > 0 && flowData[i - 1]! <= 0) {
      inspirationStart = i;
      inInspiration = true;
    } else if (flowData[i]! <= 0 && flowData[i - 1]! > 0 && inInspiration) {
      const inspEnd = i;
      const inspLen = inspEnd - inspirationStart;

      if (inspLen >= minInspSamples) {
        const stat = scoreInspirationFlattening(flowData, inspirationStart, inspEnd);
        if (stat !== null) flatteningStats.push(stat);
      }

      inInspiration = false;
    }
  }

  if (flatteningStats.length === 0) return undefined;

  return {
    mean: meanOf(flatteningStats),
    median: medianOf(flatteningStats),
    p10: percentileOf(flatteningStats, 0.1),
    p90: percentileOf(flatteningStats, 0.9),
    breathsAnalyzed: flatteningStats.length,
  };
}

/** Per-breath flattening statistic: std of the normalized middle-50% samples, or null if this inspiration is degenerate/too small to score. */
function scoreInspirationFlattening(
  flowData: Float32Array,
  start: number,
  end: number
): number | null {
  let maxFlow = 0;
  for (let i = start; i < end; i++) {
    if (flowData[i]! > maxFlow) maxFlow = flowData[i]!;
  }
  if (maxFlow < 0.1) return null;

  const resampled = resampleTo100(flowData, start, end);

  let resampledMax = -Infinity;
  for (const v of resampled) {
    if (v > resampledMax) resampledMax = v;
  }
  if (resampledMax <= 0) return null;

  const normalized = resampled.map((v) => v / resampledMax);
  const middle50 = normalized.slice(25, 75); // points 25..74 inclusive (50 values)

  return stdOf(middle50);
}

/** Linearly interpolate the [start, end) flow segment to exactly 100 points. */
function resampleTo100(flowData: Float32Array, start: number, end: number): number[] {
  const len = end - start;
  const out = new Array<number>(100);

  for (let i = 0; i < 100; i++) {
    const pos = (i / 99) * (len - 1);
    const idx0 = Math.floor(pos);
    const idx1 = Math.min(idx0 + 1, len - 1);
    const frac = pos - idx0;
    const v0 = flowData[start + idx0]!;
    const v1 = flowData[start + idx1]!;
    out[i] = v0 + (v1 - v0) * frac;
  }

  return out;
}

function meanOf(arr: number[]): number {
  let sum = 0;
  for (const v of arr) sum += v;
  return sum / arr.length;
}

function medianOf(arr: number[]): number {
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return (sorted[mid - 1]! + sorted[mid]!) / 2;
  }
  return sorted[mid]!;
}

function percentileOf(arr: number[], p: number): number {
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx]!;
}

function stdOf(arr: number[]): number {
  const m = meanOf(arr);
  let sumSq = 0;
  for (const v of arr) {
    const diff = v - m;
    sumSq += diff * diff;
  }
  return Math.sqrt(sumSq / arr.length);
}

// ============================================================
// Minute Ventilation calculation
// 60-second sliding windows, 5-second steps
// ============================================================
function calculateMinuteVent(flowData: Float32Array, samplingRate: number): number[] {
  const windowSize = Math.floor(60 * samplingRate);
  const stepSize = Math.floor(5 * samplingRate);
  const minuteVent: number[] = [];

  for (let i = 0; i <= flowData.length - windowSize; i += stepSize) {
    let tidalVolume = 0;
    let _breathCount = 0;
    let inInhalation = false;

    for (let j = 1; j < windowSize; j++) {
      const idx = i + j;
      if (flowData[idx]! > 0 && flowData[idx - 1]! <= 0) {
        _breathCount++;
        inInhalation = true;
      }
      if (inInhalation && flowData[idx]! > 0) {
        tidalVolume += Math.abs(flowData[idx]!) / samplingRate;
      }
      if (flowData[idx]! <= 0) {
        inInhalation = false;
      }
    }

    const mv = tidalVolume / 60;
    minuteVent.push(mv);
  }

  return minuteVent;
}

// ============================================================
// Periodicity & Regularity analysis
// Sample Entropy + FFT on minute ventilation
// ============================================================
function analyzePeriodicBreathing(minuteVent: number[]): {
  regularityScore: number;
  periodicityIndex: number;
} {
  // Sample Entropy → Regularity Score
  const sampleEntropy = calculateSampleEntropy(minuteVent);
  const regularityScore = Math.max(0, Math.min(100, 100 - (sampleEntropy / 2.5) * 100));

  // FFT → Periodicity Index
  const mean = minuteVent.reduce((a, b) => a + b, 0) / minuteVent.length;
  const detrended = minuteVent.map((v) => v - mean);

  const n = nextPow2(detrended.length);
  const padded = new Array<number>(n).fill(0);
  for (let i = 0; i < detrended.length; i++) padded[i] = detrended[i]!;

  const complex = padded.map((v) => ({ re: v, im: 0 }));
  const spectrum = fft(complex);
  const power = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    power[i] = Math.sqrt(spectrum[i]!.re ** 2 + spectrum[i]!.im ** 2);
  }

  const dt = 5; // 5-second steps
  let totalPower = 0;
  let pbBandPower = 0;

  for (let i = 0; i < power.length; i++) {
    totalPower += power[i]!;
    const freq = i / (n * dt);
    // Periodic breathing band: 0.01-0.03 Hz (~30-100 second cycles)
    if (freq >= 0.01 && freq <= 0.03) {
      pbBandPower += power[i]!;
    }
  }

  const periodicityIndex =
    totalPower > 0 ? Math.min(100, (pbBandPower / totalPower) * 200) : 0;

  return { regularityScore, periodicityIndex };
}

// ============================================================
// Sample Entropy
// Measures complexity/predictability of a time series
// ============================================================
function calculateSampleEntropy(data: number[], m = 2, r: number | null = null): number {
  const N = data.length;
  if (N < m + 2) return 0;

  if (r === null) {
    const mean = data.reduce((a, b) => a + b, 0) / N;
    let variance = 0;
    for (let i = 0; i < N; i++) {
      variance += (data[i]! - mean) ** 2;
    }
    variance /= N;
    r = 0.2 * Math.sqrt(variance);
  }

  if (r === 0) return 0;

  const countMatches = (templateLen: number): number => {
    let count = 0;
    for (let i = 0; i < N - templateLen; i++) {
      for (let j = i + 1; j < N - templateLen; j++) {
        let match = true;
        for (let k = 0; k < templateLen; k++) {
          if (Math.abs(data[i + k]! - data[j + k]!) > r!) {
            match = false;
            break;
          }
        }
        if (match) count++;
      }
    }
    return count;
  };

  const B = countMatches(m);
  const A = countMatches(m + 1);

  if (B === 0 || A === 0) return 0;
  return -Math.log(A / B);
}

// ============================================================
// FFT (Cooley-Tukey radix-2)
// ============================================================
interface Complex {
  re: number;
  im: number;
}

function fft(x: Complex[]): Complex[] {
  const N = x.length;
  if (N <= 1) return x;

  const even: Complex[] = [];
  const odd: Complex[] = [];
  for (let i = 0; i < N; i++) {
    if (i % 2 === 0) even.push(x[i]!);
    else odd.push(x[i]!);
  }

  const evenResult = fft(even);
  const oddResult = fft(odd);

  const result: Complex[] = new Array(N);
  for (let k = 0; k < N / 2; k++) {
    const angle = (-2 * Math.PI * k) / N;
    const t: Complex = {
      re: Math.cos(angle) * oddResult[k]!.re - Math.sin(angle) * oddResult[k]!.im,
      im: Math.cos(angle) * oddResult[k]!.im + Math.sin(angle) * oddResult[k]!.re,
    };
    result[k] = { re: evenResult[k]!.re + t.re, im: evenResult[k]!.im + t.im };
    result[k + N / 2] = { re: evenResult[k]!.re - t.re, im: evenResult[k]!.im - t.im };
  }
  return result;
}

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}
