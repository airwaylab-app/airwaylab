import { describe, it, expect } from 'vitest';
import { computeGlasgowIndex, computeNightGlasgow } from '@/lib/analyzers/glasgow-index';
import type { EDFFile } from '@/lib/types';

// Helper: generate a sine wave (normal breathing pattern)
function makeSineWave(breaths: number, samplingRate = 25): Float32Array {
  const samplesPerBreath = Math.floor(samplingRate * 4); // 4s per breath cycle
  const total = breaths * samplesPerBreath;
  const data = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    data[i] = 20 * Math.sin((2 * Math.PI * i) / samplesPerBreath);
  }
  return data;
}

// Helper: generate flat-topped (flow limited) breathing
function makeFlatToppedWave(breaths: number, samplingRate = 25): Float32Array {
  const samplesPerBreath = Math.floor(samplingRate * 4);
  const total = breaths * samplesPerBreath;
  const data = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const phase = (i % samplesPerBreath) / samplesPerBreath;
    if (phase < 0.5) {
      // Inspiration: clipped sine (flat top)
      const raw = Math.sin(Math.PI * phase * 2);
      data[i] = 20 * Math.min(raw, 0.7);
    } else {
      // Expiration
      data[i] = -15 * Math.sin(Math.PI * (phase - 0.5) * 2);
    }
  }
  return data;
}

describe('Glasgow Index Engine', () => {
  describe('computeGlasgowIndex', () => {
    it('returns empty components for insufficient data', () => {
      const shortData = new Float32Array(50);
      const result = computeGlasgowIndex(shortData, 25);
      expect(result.overall).toBe(0);
      expect(result.skew).toBe(0);
    });

    it('returns valid components for normal breathing', () => {
      const data = makeSineWave(30);
      const result = computeGlasgowIndex(data, 25);

      // All component scores should be between 0 and 1
      expect(result.skew).toBeGreaterThanOrEqual(0);
      expect(result.skew).toBeLessThanOrEqual(1);
      expect(result.spike).toBeGreaterThanOrEqual(0);
      expect(result.flatTop).toBeGreaterThanOrEqual(0);
      expect(result.multiPeak).toBeGreaterThanOrEqual(0);
      expect(result.noPause).toBeGreaterThanOrEqual(0);
      expect(result.inspirRate).toBeGreaterThanOrEqual(0);
      expect(result.multiBreath).toBeGreaterThanOrEqual(0);
      expect(result.variableAmp).toBeGreaterThanOrEqual(0);
    });

    it('overall = sum of all 9 components', () => {
      const data = makeSineWave(30);
      const result = computeGlasgowIndex(data, 25);

      const expectedOverall =
        result.skew +
        result.flatTop +
        result.spike +
        result.topHeavy +
        result.multiPeak +
        result.noPause +
        result.inspirRate +
        result.multiBreath +
        result.variableAmp;

      expect(result.overall).toBeCloseTo(expectedOverall, 1);
    });

    it('overall score is between 0 and 9', () => {
      const data = makeSineWave(30);
      const result = computeGlasgowIndex(data, 25);

      expect(result.overall).toBeGreaterThanOrEqual(0);
      expect(result.overall).toBeLessThanOrEqual(9);
    });

    it('detects flat-topped breathing patterns', () => {
      const normal = computeGlasgowIndex(makeSineWave(40), 25);
      const flatTopped = computeGlasgowIndex(makeFlatToppedWave(40), 25);

      // Flat-topped waveform should score higher on flatTop component
      expect(flatTopped.flatTop).toBeGreaterThanOrEqual(normal.flatTop);
    });

    it('returns empty for all-zero data', () => {
      const zeros = new Float32Array(5000);
      const result = computeGlasgowIndex(zeros, 25);
      expect(result.overall).toBe(0);
    });
  });

  describe('sampling-rate honoring (#636)', () => {
    // Sine breathing at an explicit physical breath period, so the same
    // physiology can be rendered at different sample rates.
    function makeBreathing(breaths: number, samplingRate: number, secondsPerBreath: number): Float32Array {
      const samplesPerBreath = Math.round(samplingRate * secondsPerBreath);
      const total = breaths * samplesPerBreath;
      const data = new Float32Array(total);
      for (let i = 0; i < total; i++) {
        data[i] = 20 * Math.sin((2 * Math.PI * i) / samplesPerBreath);
      }
      return data;
    }

    it('5 Hz normal breathing (15/min) does not false-flag the breath rate', () => {
      const fiveHz = makeBreathing(30, 5, 4); // 15 breaths/min
      const result = computeGlasgowIndex(fiveHz, 5);
      expect(result.inspirRate).toBeLessThanOrEqual(0.1);
    });

    it('treating the same 5 Hz data as 25 Hz inflates the breath rate 5x (the bug being fixed)', () => {
      // Documents why the argument must be honored: 15/min at 5 Hz reads as
      // 75/min when every sample is assumed to be 40 ms.
      const fiveHz = makeBreathing(30, 5, 4);
      const misread = computeGlasgowIndex(fiveHz, 25);
      expect(misread.inspirRate).toBeGreaterThanOrEqual(0.5);
    });

    it('genuinely fast breathing (30/min) at 5 Hz IS still flagged', () => {
      const fast = makeBreathing(30, 5, 2); // 30 breaths/min
      const result = computeGlasgowIndex(fast, 5);
      expect(result.inspirRate).toBeGreaterThanOrEqual(0.5);
    });

    it('an invalid sampling rate falls back to the 25 Hz reference (legacy behavior)', () => {
      const data = makeSineWave(30);
      expect(computeGlasgowIndex(data, NaN)).toEqual(computeGlasgowIndex(data, 25));
      expect(computeGlasgowIndex(data, 0)).toEqual(computeGlasgowIndex(data, 25));
    });

    it('the same physiology scores the same time-based components at 5 and 25 Hz', () => {
      const at25 = computeGlasgowIndex(makeBreathing(30, 25, 4), 25);
      const at5 = computeGlasgowIndex(makeBreathing(30, 5, 4), 5);
      // Rate-derived components must agree; shape components may differ with
      // resolution, so they are deliberately not asserted here.
      expect(Math.abs(at5.inspirRate - at25.inspirRate)).toBeLessThanOrEqual(0.1);
      expect(Math.abs(at5.multiBreath - at25.multiBreath)).toBeLessThanOrEqual(0.15);
    });
  });

  describe('computeNightGlasgow', () => {
    it('returns empty for no sessions', () => {
      const result = computeNightGlasgow([]);
      expect(result.overall).toBe(0);
    });

    it('returns single session result unchanged', () => {
      const flowData = makeSineWave(30);
      const session: EDFFile = {
        header: { version: '0', patientId: '', recordingId: '', startDate: '', startTime: '', headerBytes: 0, reserved: '', numDataRecords: 0, recordDuration: 1, numSignals: 1 },
        signals: [],
        recordingDate: new Date(),
        flowData,
        pressureData: null,
        respEventData: null,
        leakData: null,
        samplingRate: 25,
        durationSeconds: 120,
        filePath: 'test.edf',
      };

      const single = computeGlasgowIndex(flowData, 25);
      const night = computeNightGlasgow([session]);

      expect(night.overall).toBeCloseTo(single.overall, 1);
    });

    it('produces duration-weighted average for multiple sessions', () => {
      const makeSession = (breaths: number, duration: number): EDFFile => ({
        header: { version: '0', patientId: '', recordingId: '', startDate: '', startTime: '', headerBytes: 0, reserved: '', numDataRecords: 0, recordDuration: 1, numSignals: 1 },
        signals: [],
        recordingDate: new Date(),
        flowData: makeSineWave(breaths),
        pressureData: null,
        respEventData: null,
        leakData: null,
        samplingRate: 25,
        durationSeconds: duration,
        filePath: 'test.edf',
      });

      const sessions = [makeSession(20, 600), makeSession(20, 1200)];
      const result = computeNightGlasgow(sessions);

      // Should complete without error and return valid scores
      expect(result.overall).toBeGreaterThanOrEqual(0);
      expect(result.overall).toBeLessThanOrEqual(9);
    });

    // #292: a session with nothing to score used to be averaged in as all
    // zeros, pulling the night toward the lowest possible score.
    describe('sessions with nothing to score (#292)', () => {
      const flowSession = (flowData: Float32Array, durationSeconds: number) => ({
        flowData,
        samplingRate: 25,
        durationSeconds,
      });
      // Flow that never rises above the inspiration grey zone: no breath found.
      const noBreaths = (seconds: number) => new Float32Array(seconds * 25);

      it('leaves a session without any inspiration out of the night average', () => {
        const scored = makeFlatToppedWave(60);
        const alone = computeGlasgowIndex(scored, 25);
        expect(alone.overall).toBeGreaterThan(0);

        const night = computeNightGlasgow([
          flowSession(scored, 240),
          flowSession(noBreaths(600), 600),
        ]);

        expect(night).toEqual(alone);
      });

      it('leaves a session too short to score out of the night average', () => {
        const scored = makeFlatToppedWave(60);
        const alone = computeGlasgowIndex(scored, 25);

        // 2 s of flow is under the minima window, whatever the session length says.
        const night = computeNightGlasgow([
          flowSession(scored, 240),
          flowSession(makeSineWave(1).subarray(0, 50), 3600),
        ]);

        expect(night).toEqual(alone);
      });

      it('still weights the scored sessions by their duration', () => {
        const flat = computeGlasgowIndex(makeFlatToppedWave(60), 25);
        const sine = computeGlasgowIndex(makeSineWave(60), 25);
        expect(flat.overall).not.toBe(sine.overall);

        const night = computeNightGlasgow([
          flowSession(makeFlatToppedWave(60), 600),
          flowSession(noBreaths(600), 7200),
          flowSession(makeSineWave(60), 1200),
        ]);

        const expected = (flat.overall * 600 + sine.overall * 1200) / 1800;
        expect(night.overall).toBeCloseTo(expected, 1);
      });

      it('returns all zeros when no session can be scored', () => {
        const night = computeNightGlasgow([
          flowSession(noBreaths(600), 600),
          flowSession(noBreaths(300), 300),
        ]);

        expect(night).toEqual(computeGlasgowIndex(new Float32Array(0), 25));
        expect(night.overall).toBe(0);
      });
    });
  });
});
