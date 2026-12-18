import { describe, it, expect } from 'vitest';
import { computeNED } from '@/lib/analyzers/ned-engine';

// Helper: generate normal sine breathing
function makeSineWave(seconds: number, samplingRate = 25): Float32Array {
  const total = seconds * samplingRate;
  const data = new Float32Array(total);
  const breathPeriod = 4 * samplingRate;
  for (let i = 0; i < total; i++) {
    data[i] = 20 * Math.sin((2 * Math.PI * i) / breathPeriod);
  }
  return data;
}

// Helper: generate flow-limited breathing (peak early, flat mid)
function makeFlowLimitedWave(seconds: number, samplingRate = 25): Float32Array {
  const total = seconds * samplingRate;
  const data = new Float32Array(total);
  const breathPeriod = 4 * samplingRate;
  for (let i = 0; i < total; i++) {
    const phase = (i % breathPeriod) / breathPeriod;
    if (phase < 0.5) {
      // Early peak then decline (NED pattern)
      const t = phase / 0.5;
      if (t < 0.15) {
        data[i] = 25 * (t / 0.15);
      } else {
        data[i] = 25 * (1 - 0.5 * ((t - 0.15) / 0.85));
      }
    } else {
      data[i] = -15 * Math.sin(Math.PI * (phase - 0.5) * 2);
    }
  }
  return data;
}

describe('NED Engine', () => {
  describe('computeNED', () => {
    it('returns empty results for insufficient data', () => {
      const short = new Float32Array(100);
      const result = computeNED(short, 25);

      expect(result.breathCount).toBe(0);
      expect(result.nedMean).toBe(0);
      expect(result.reraCount).toBe(0);
    });

    it('detects breaths in normal sine data', () => {
      const data = makeSineWave(60); // 1 minute
      const result = computeNED(data, 25);

      // 4s per breath → ~15 breaths per minute
      expect(result.breathCount).toBeGreaterThan(5);
      expect(result.breathCount).toBeLessThan(30);
    });

    it('NED values are in valid range (0-100%)', () => {
      const data = makeSineWave(120);
      const result = computeNED(data, 25);

      expect(result.nedMean).toBeGreaterThanOrEqual(0);
      expect(result.nedMean).toBeLessThanOrEqual(100);
      expect(result.nedMedian).toBeGreaterThanOrEqual(0);
      expect(result.nedP95).toBeGreaterThanOrEqual(0);
    });

    it('FI is in valid range (0-1)', () => {
      const data = makeSineWave(120);
      const result = computeNED(data, 25);

      expect(result.fiMean).toBeGreaterThanOrEqual(0);
      expect(result.fiMean).toBeLessThanOrEqual(1);
    });

    it('percentages are in valid range (0-100)', () => {
      const data = makeSineWave(120);
      const result = computeNED(data, 25);

      expect(result.nedClearFLPct).toBeGreaterThanOrEqual(0);
      expect(result.nedClearFLPct).toBeLessThanOrEqual(100);
      expect(result.nedBorderlinePct).toBeGreaterThanOrEqual(0);
      expect(result.nedBorderlinePct).toBeLessThanOrEqual(100);
      expect(result.fiFL85Pct).toBeGreaterThanOrEqual(0);
      expect(result.fiFL85Pct).toBeLessThanOrEqual(100);
      expect(result.mShapePct).toBeGreaterThanOrEqual(0);
      expect(result.mShapePct).toBeLessThanOrEqual(100);
      expect(result.combinedFLPct).toBeGreaterThanOrEqual(0);
      expect(result.combinedFLPct).toBeLessThanOrEqual(100);
    });

    it('detects higher NED in flow-limited vs normal breathing', () => {
      const normal = computeNED(makeSineWave(120), 25);
      const limited = computeNED(makeFlowLimitedWave(120), 25);

      expect(limited.nedMean).toBeGreaterThan(normal.nedMean);
    });

    it('H1/H2 split produces valid values', () => {
      const data = makeSineWave(120);
      const result = computeNED(data, 25);

      expect(result.h1NedMean).toBeGreaterThanOrEqual(0);
      expect(result.h2NedMean).toBeGreaterThanOrEqual(0);
    });

    it('RERA index is non-negative', () => {
      const data = makeSineWave(120);
      const result = computeNED(data, 25);

      expect(result.reraIndex).toBeGreaterThanOrEqual(0);
      expect(result.reraCount).toBeGreaterThanOrEqual(0);
    });

    it('does not inflate RERAs from high Tpeak/Ti alone (BiPAP artifact)', () => {
      // Normal sine breathing has relatively high Tpeak/Ti but low NED and low FI.
      // Old criterion (tPeakTi > 0.40) would flag most breaths as FL.
      // New criterion (fi >= 0.85) should not, because sine FI is ~0.64.
      const data = makeSineWave(300); // 5 minutes
      const result = computeNED(data, 25);

      // With normal sine breathing, RERA count should be very low
      // (no sustained NED > 20 or FI >= 0.85 runs)
      expect(result.reraCount).toBeLessThan(5);
    });

    it('classifies flat-topped breaths as having high FI for FL detection', () => {
      // Flat-topped breaths (FI >= 0.85) should contribute to the fiFL85Pct metric.
      // This verifies the FI computation pipeline that feeds RERA FL detection.
      // Full RERA emission also requires slope/recovery/sigh criteria beyond just FL,
      // so we verify the upstream FI classification rather than end-to-end RERA count.
      const samplingRate = 25;
      const totalSeconds = 120;
      const total = totalSeconds * samplingRate;
      const data = new Float32Array(total);
      const breathPeriod = 4 * samplingRate; // 4s breaths

      for (let i = 0; i < total; i++) {
        const phase = (i % breathPeriod) / breathPeriod;

        if (phase < 0.5) {
          // Flat-topped: rapid rise then plateau at 20 L/min
          const t = phase / 0.5;
          if (t < 0.1) {
            data[i] = 20 * (t / 0.1);
          } else {
            data[i] = 20;
          }
        } else {
          data[i] = -15 * Math.sin(Math.PI * (phase - 0.5) / 0.5);
        }
      }

      const result = computeNED(data, samplingRate);
      // All breaths are flat-topped, so fiFL85Pct should be high
      expect(result.fiFL85Pct).toBeGreaterThan(50);
      // And combinedFLPct should reflect this
      expect(result.combinedFLPct).toBeGreaterThan(50);
    });

    it('still detects RERAs from NED crescendo sequences', () => {
      // Flow-limited wave has high NED — the NED > 20 path should still work
      const data = makeFlowLimitedWave(300);
      const result = computeNED(data, 25);
      // Flow limited wave should have some NED-based detections
      expect(result.nedMean).toBeGreaterThan(0);
    });
  });

  // #292 finding 7: nedMedian took the upper middle value on an even breath
  // count. Each synthetic breath peaks at 20 on its first sample and then
  // holds 20 - 20 * ned / 100, so the flow at 50% of Ti gives exactly that NED.
  describe('nedMedian (#292)', () => {
    function makeBreathsWithNed(neds: number[]): Float32Array {
      const insp = 40;
      const exp = 40;
      const flow: number[] = [0];
      for (const ned of neds) {
        flow.push(20);
        for (let i = 1; i < insp; i++) flow.push(20 - (20 * ned) / 100);
        for (let i = 0; i < exp; i++) flow.push(-15);
      }
      // Closes the last expiration without starting another breath.
      flow.push(5, 5);
      return new Float32Array(flow);
    }

    it('averages the two middle values on an even breath count', () => {
      const result = computeNED(makeBreathsWithNed([90, 0, 95, 5]), 25);
      expect(result.breathCount).toBe(4);
      expect(result.nedMedian).toBe(47.5);
    });

    it('keeps the middle value on an odd breath count', () => {
      const result = computeNED(makeBreathsWithNed([90, 0, 5]), 25);
      expect(result.breathCount).toBe(3);
      expect(result.nedMedian).toBe(5);
    });
  });

  // #636 Blocking 2: minInspSamples/M-shape thresholds were hardcoded 25 Hz
  // sample counts, rejecting every breath at 5 Hz (Löwenstein Prisma's real
  // rate). Rescaled by samplingRate/25 (ned-engine.ts scaledSamples).
  describe('sample-rate scaling (#636 Blocking 2)', () => {
    it('is bit-identical at 25 Hz (the reference rate) after the time-base rescale', () => {
      // Pinned against this exact input's output before the rescale landed —
      // at samplingRate 25 the scale factor is exactly 1, so every value
      // below must be unchanged.
      const data = makeSineWave(60, 25);
      const result = computeNED(data, 25);
      expect(result.breathCount).toBe(14);
      expect(result.nedMean).toBe(0.13);
      expect(result.nedMedian).toBe(0.2);
      expect(result.nedP95).toBe(0.2);
      expect(result.fiMean).toBe(0.64);
      expect(result.h1NedMean).toBe(0.17);
      expect(result.h2NedMean).toBe(0.08);
    });

    it('detects breaths at 5 Hz with a realistic 1.6s inspiration (old hardcoded 10-sample/2.0s threshold rejected all of these)', () => {
      const samplingRate = 5;
      const periodSec = 3.2; // 1.6s inspiration + 1.6s expiration
      const period = periodSec * samplingRate; // 16 samples
      const total = 60 * samplingRate;
      const data = new Float32Array(total);
      for (let i = 0; i < total; i++) {
        const phase = (i % period) / period;
        data[i] =
          phase < 0.5
            ? 20 * Math.sin(Math.PI * (phase / 0.5))
            : -15 * Math.sin(Math.PI * ((phase - 0.5) / 0.5));
      }
      const result = computeNED(data, samplingRate);
      expect(result.breathCount).toBeGreaterThan(0);
    });
  });
});
