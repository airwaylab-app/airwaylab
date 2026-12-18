import { describe, it, expect } from 'vitest';
import { computeWAT } from '@/lib/analyzers/wat-engine';

// Helper: generate a sine wave (normal breathing)
function makeSineWave(seconds: number, samplingRate = 25): Float32Array {
  const total = seconds * samplingRate;
  const data = new Float32Array(total);
  const breathPeriod = 4 * samplingRate; // 4s per breath
  for (let i = 0; i < total; i++) {
    data[i] = 20 * Math.sin((2 * Math.PI * i) / breathPeriod);
  }
  return data;
}

// Helper: generate flat-topped (flow limited) breathing
function makeFlatWave(seconds: number, samplingRate = 25): Float32Array {
  const total = seconds * samplingRate;
  const data = new Float32Array(total);
  const breathPeriod = 4 * samplingRate;
  for (let i = 0; i < total; i++) {
    const phase = (i % breathPeriod) / breathPeriod;
    if (phase < 0.5) {
      const raw = Math.sin(Math.PI * phase * 2);
      data[i] = 20 * Math.min(raw, 0.5); // clipped
    } else {
      data[i] = -15 * Math.sin(Math.PI * (phase - 0.5) * 2);
    }
  }
  return data;
}

describe('WAT Engine', () => {
  it('returns valid scores for normal breathing', () => {
    const data = makeSineWave(300); // 5 minutes
    const result = computeWAT(data, 25);

    expect(result.flScore).toBeGreaterThanOrEqual(0);
    expect(result.flScore).toBeLessThanOrEqual(100);
    expect(result.regularityScore).toBeGreaterThanOrEqual(0);
    expect(result.regularityScore).toBeLessThanOrEqual(100);
    expect(result.periodicityIndex).toBeGreaterThanOrEqual(0);
    expect(result.periodicityIndex).toBeLessThanOrEqual(100);
  });

  it('returns zero scores for insufficient data', () => {
    const short = new Float32Array(100);
    const result = computeWAT(short, 25);

    expect(result.flScore).toBe(0);
    // Regularity and periodicity may also be 0 for short data
    expect(result.regularityScore).toBeGreaterThanOrEqual(0);
  });

  it('detects higher FL score in flat-topped vs normal breathing', () => {
    const normal = computeWAT(makeSineWave(300), 25);
    const flat = computeWAT(makeFlatWave(300), 25);

    // Flat-topped breathing should score higher on flow limitation
    expect(flat.flScore).toBeGreaterThan(normal.flScore);
  });

  it('returns all-zero for all-zero data', () => {
    const zeros = new Float32Array(10000);
    const result = computeWAT(zeros, 25);

    expect(result.flScore).toBe(0);
  });

  it('regularity score is high for periodic breathing', () => {
    // Very regular sine wave
    const data = makeSineWave(600); // 10 minutes for enough minute-vent windows
    const result = computeWAT(data, 25);

    // Regular breathing should have a high regularity score
    expect(result.regularityScore).toBeGreaterThan(0);
  });

  it('existing flScore/regularityScore/periodicityIndex are unchanged on the sine-wave fixture (regression guard)', () => {
    // Pinned against the pre-shadow-metric output of analyzeFlowLimitation /
    // analyzePeriodicBreathing on makeSineWave(300) — the flScore path must
    // stay byte-for-byte unchanged now that shadowFlattening is computed
    // alongside it.
    const result = computeWAT(makeSineWave(300), 25);

    expect(result.flScore).toBe(56.17559443785639);
    expect(result.regularityScore).toBe(77.92377401962179);
    expect(result.periodicityIndex).toBe(29.416504030535073);
  });

  describe('shadowFlattening (SHADOW metric, not displayed)', () => {
    it('scores a flat-topped inspiration with a lower middle-50% std than a sine-shaped one', () => {
      const sine = computeWAT(makeSineWave(300), 25).shadowFlattening;
      const flat = computeWAT(makeFlatWave(300), 25).shadowFlattening;

      expect(sine).toBeDefined();
      expect(flat).toBeDefined();
      expect(flat!.mean).toBeLessThan(sine!.mean);
    });

    it('computes mean/median/p10/p90 correctly on a known small set of per-breath values', () => {
      // Five synthetic 100-sample inspirations (length 100 makes the linear
      // resample an identity map, so the per-breath std is exactly
      // predictable): peak=10 at sample 0, a flat block of 25 samples at
      // value `a` (positions 25..49) then 25 samples at value `b`
      // (positions 50..74) — i.e. the entire middle-50% window. The
      // normalized middle-50% std of such a two-level block is
      // |a - b| / 2 / peak.
      function makeBody(a: number, b: number): number[] {
        const body = new Array<number>(100).fill(1);
        body[0] = 10;
        for (let i = 25; i <= 49; i++) body[i] = a;
        for (let i = 50; i <= 74; i++) body[i] = b;
        return body;
      }

      // Per-breath expected normalized std: |a-b|/2/10 -> 0, 0.1, 0.2, 0.3, 0.4
      const pairs: Array<[number, number]> = [
        [5, 5],
        [6, 4],
        [7, 3],
        [8, 2],
        [9, 1],
      ];
      const samples: number[] = [0];
      for (const [a, b] of pairs) {
        samples.push(...makeBody(a, b));
        samples.push(0);
      }
      const flow = new Float32Array(samples);

      const { shadowFlattening } = computeWAT(flow, 25);

      expect(shadowFlattening).toBeDefined();
      expect(shadowFlattening!.breathsAnalyzed).toBe(5);
      expect(shadowFlattening!.mean).toBeCloseTo(0.2, 9);
      expect(shadowFlattening!.median).toBeCloseTo(0.2, 9);
      expect(shadowFlattening!.p10).toBeCloseTo(0, 9);
      expect(shadowFlattening!.p90).toBeCloseTo(0.4, 9);
    });

    it('is absent when no breath qualifies (insufficient / all-zero data)', () => {
      const short = new Float32Array(100);
      expect(computeWAT(short, 25).shadowFlattening).toBeUndefined();

      const zeros = new Float32Array(10000);
      expect(computeWAT(zeros, 25).shadowFlattening).toBeUndefined();
    });
  });

  describe('rate-aware minimum inspiration length (Löwenstein Prisma, 5 Hz, #636)', () => {
    it('flScore on makeFlatWave(300) at 25 Hz is unchanged (pinned against the pre-fix output, computed via `git stash` on the pre-fix tree)', () => {
      const result = computeWAT(makeFlatWave(300), 25);
      expect(result.flScore).toBe(79.98326589573482);
    });

    it('counts breaths at 5 Hz with 1.6s inspirations (8 samples, below the raw 10-sample threshold; before the fix flScore/shadowFlattening stayed 0 here)', () => {
      // 1.6s inspiration + 1.6s expiration per breath, 40 breaths, sampled at 5 Hz.
      const samplingRate = 5;
      const inspSamples = 8; // 1.6s at 5 Hz
      const expSamples = 8;
      const breathPeriod = inspSamples + expSamples;
      const data = new Float32Array(40 * breathPeriod);
      for (let i = 0; i < data.length; i++) {
        const pos = i % breathPeriod;
        if (pos < inspSamples) {
          const raw = Math.sin(Math.PI * (pos / inspSamples));
          data[i] = 20 * Math.min(raw, 0.5); // flat-topped
        } else {
          const p = (pos - inspSamples) / expSamples;
          data[i] = -15 * Math.sin(Math.PI * p);
        }
      }

      const result = computeWAT(data, samplingRate);
      expect(result.flScore).toBeGreaterThan(0);
      expect(result.shadowFlattening).toBeDefined();
      expect(result.shadowFlattening!.breathsAnalyzed).toBeGreaterThan(0);
    });
  });
});
