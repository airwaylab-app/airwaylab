/**
 * #399/#400: between-breath baseline oscillation must not become breaths.
 *
 * Clinically signed numbers (Demian, 2026-07-17 on #399): onset confirmation
 * floor max(0.5 L/min, 5% of rolling median qPeak); amplitude acceptance gate
 * 10% of rolling median qPeak (conservative start); rolling window 120s of
 * accepted breaths (min 5), night-level P75 bootstrap before that.
 *
 * Both reported mechanisms are pinned here:
 *  - phantom breaths: oscillation segmented as its own low-amplitude breath
 *  - early-onset mis-segmentation: oscillation merged into the next real
 *    breath, dragging the onset early and the peak off-centre
 */
import { describe, it, expect } from 'vitest';
import { computeNED } from '@/lib/analyzers/ned-engine';

const RATE = 25;

/** Clean breathing: 2s sine inspiration at `amp`, 2s expiration, no noise. */
function cleanBreaths(nBreaths: number, amp = 20): Float32Array {
  const period = 4 * RATE;
  const data = new Float32Array(nBreaths * period);
  for (let b = 0; b < nBreaths; b++) {
    for (let i = 0; i < period; i++) {
      const phase = i / period;
      data[b * period + i] =
        phase < 0.5 ? amp * Math.sin(Math.PI * phase * 2) : -15 * Math.sin(Math.PI * (phase - 0.5) * 2);
    }
  }
  return data;
}

/**
 * Breathing with a cardiogenic-style hump BETWEEN breaths: after each
 * expiration the flow pokes to `oscAmp` above zero for 0.6s (its own
 * positive excursion, zero-bounded on both sides).
 */
function breathsWithPhantomHumps(nBreaths: number, oscAmp = 1.5): Float32Array {
  const breathLen = 4 * RATE;
  const humpLen = Math.floor(0.6 * RATE) + 5; // >= minInspSamples on old code
  const gapLen = 10;
  const unit = breathLen + gapLen + humpLen + gapLen;
  const data = new Float32Array(nBreaths * unit);
  for (let b = 0; b < nBreaths; b++) {
    const base = b * unit;
    for (let i = 0; i < breathLen; i++) {
      const phase = i / breathLen;
      data[base + i] =
        phase < 0.5 ? 20 * Math.sin(Math.PI * phase * 2) : -15 * Math.sin(Math.PI * (phase - 0.5) * 2);
    }
    for (let i = 0; i < gapLen; i++) data[base + breathLen + i] = -0.05;
    // Asymmetric hump (fast rise, long low tail): on the OLD code this shape
    // scores high NED / low FI, so phantoms inflated the FL statistics.
    const rise = Math.max(2, Math.floor(humpLen * 0.2));
    for (let i = 0; i < humpLen; i++) {
      data[base + breathLen + gapLen + i] =
        i < rise ? oscAmp * (i / rise) : Math.max(0.12, oscAmp * (1 - (i - rise) / (humpLen - rise)) * 0.3);
    }
    for (let i = 0; i < gapLen; i++) data[base + breathLen + gapLen + humpLen + i] = -0.05;
  }
  return data;
}

/**
 * Breathing where the oscillation MERGES into the next breath: the hump rises
 * to `oscAmp`, dips to a small positive valley (never below zero), then the
 * true inspiration follows. Old segmentation anchored the onset at the hump.
 */
function breathsWithMergedOnset(nBreaths: number, oscAmp = 1.5): Float32Array {
  const humpLen = Math.floor(0.6 * RATE);
  const valleyLen = 5;
  const inspLen = 2 * RATE;
  const expLen = 2 * RATE;
  const unit = humpLen + valleyLen + inspLen + expLen;
  const data = new Float32Array(nBreaths * unit);
  for (let b = 0; b < nBreaths; b++) {
    const base = b * unit;
    for (let i = 0; i < humpLen; i++) data[base + i] = Math.max(0.2, oscAmp * Math.sin((Math.PI * i) / humpLen));
    for (let i = 0; i < valleyLen; i++) data[base + humpLen + i] = 0.2;
    for (let i = 0; i < inspLen; i++)
      data[base + humpLen + valleyLen + i] = Math.max(0.3, 20 * Math.sin((Math.PI * i) / inspLen));
    for (let i = 0; i < expLen; i++)
      data[base + humpLen + valleyLen + inspLen + i] = -15 * Math.sin((Math.PI * i) / expLen);
  }
  return data;
}

describe('breath segmentation amplitude gate (#399)', () => {
  it('phantom humps between breaths are not counted as breaths', () => {
    const nBreaths = 40;
    const result = computeNED(breathsWithPhantomHumps(nBreaths), RATE);
    // Old code: 79 (every hump its own breath). New: the 40 real breaths only
    // (each closed by the following hump's crossing; the final hump has no
    // trailing crossing and is a candidate the gate rejects anyway).
    expect(result.breathCount).toBe(nBreaths);
  });

  it('phantom humps do not manufacture flow-limitation statistics', () => {
    const clean = computeNED(cleanBreaths(40), RATE);
    const withHumps = computeNED(breathsWithPhantomHumps(40), RATE);
    // The asymmetric humps score high NED on the old code (fast rise, low
    // tail); with the gate the night must read like the clean one.
    expect(Math.abs(withHumps.nedMean - clean.nedMean)).toBeLessThanOrEqual(1);
    expect(Math.abs(withHumps.combinedFLPct - clean.combinedFLPct)).toBeLessThanOrEqual(1);
  });

  it('merged-onset oscillation does not drag the onset early (Ti stays honest)', () => {
    const result = computeNED(breathsWithMergedOnset(40), RATE);
    // 38: the first unit starts positive (no leading zero crossing) and the
    // final one has no trailing crossing, so both ends of the train drop.
    expect(result.breathCount).toBe(38);
    const tis = (result.breaths ?? []).map((b) => b.ti);
    const medianTi = tis.sort((a, b) => a - b)[Math.floor(tis.length / 2)]!;
    // True inspiration is 2.0s; old onset added the 0.6s hump + valley (~2.8s).
    expect(medianTi).toBeLessThan(2.3);
    expect(medianTi).toBeGreaterThan(1.5);
  });

  it('hypopneic breaths (deep but real reductions) still count', () => {
    // Alternate normal (20) and 25%-amplitude (5) breaths: 5 >= 10% of median(20).
    const period = 4 * RATE;
    const n = 40;
    const data = new Float32Array(n * period);
    for (let b = 0; b < n; b++) {
      const amp = b % 2 === 0 ? 20 : 5;
      for (let i = 0; i < period; i++) {
        const phase = i / period;
        data[b * period + i] =
          phase < 0.5 ? amp * Math.sin(Math.PI * phase * 2) : -15 * Math.sin(Math.PI * (phase - 0.5) * 2);
      }
    }
    const result = computeNED(data, RATE);
    expect(result.breathCount).toBe(n - 1);
  });

  it('clean sine breathing is unchanged by the gate (regression guard)', () => {
    const result = computeNED(cleanBreaths(40), RATE);
    expect(result.breathCount).toBe(39);
  });

  it('is deterministic', () => {
    const data = breathsWithPhantomHumps(20);
    const a = computeNED(data, RATE);
    const b = computeNED(data, RATE);
    expect(a.breathCount).toBe(b.breathCount);
    expect(a.nedMean).toBe(b.nedMean);
    expect(a.combinedFLPct).toBe(b.combinedFLPct);
  });
});

describe('panel amendments (#421 review)', () => {
  /** Normal breaths with a run of DEEP hypopneic breaths (amp% of normal, full breath slots). */
  function nightWithDeepHypopnea(preBreaths: number, hypoBreaths: number, postBreaths: number, hypoAmp: number): Float32Array {
    const period = 4 * RATE;
    const total = preBreaths + hypoBreaths + postBreaths;
    const data = new Float32Array(total * period);
    for (let b = 0; b < total; b++) {
      const amp = b >= preBreaths && b < preBreaths + hypoBreaths ? hypoAmp : 20;
      for (let i = 0; i < period; i++) {
        const phase = i / period;
        data[b * period + i] =
          phase < 0.5 ? amp * Math.sin(Math.PI * phase * 2) : -15 * Math.sin(Math.PI * (phase - 0.5) * 2);
      }
    }
    return data;
  }

  it('a severe near-apneic hypopnea (8% of baseline) is still detected as an event', () => {
    // 4 sub-gate breaths (1.6 vs gate 2.0) with normal 2s Ti — excluded from
    // the breath statistics, but the amplitude detectors must see the nadir.
    const result = computeNED(nightWithDeepHypopnea(40, 4, 40, 1.6), RATE);
    expect(result.breathCount).toBe(40 + 40 - 1); // hypo breaths not counted; last breath drops
    expect(result.hypopneaCount).toBeGreaterThanOrEqual(1);
  });

  it('short phantoms do NOT inflate the amplitude detectors (BOI stays clean)', () => {
    const clean = computeNED(cleanBreaths(40), RATE);
    const withHumps = computeNED(breathsWithPhantomHumps(40), RATE);
    expect(Math.abs((withHumps.briefObstructionIndex ?? 0) - (clean.briefObstructionIndex ?? 0))).toBeLessThanOrEqual(1);
  });

  it('gate boundary: 9.5% of a stable baseline is rejected, 10.5% is accepted', () => {
    const under = computeNED(nightWithDeepHypopnea(40, 2, 40, 1.9), RATE); // 9.5% of 20
    const over = computeNED(nightWithDeepHypopnea(40, 2, 40, 2.1), RATE); // 10.5% of 20
    expect(under.breathCount).toBe(79); // 2 rejected (last breath always drops)
    expect(over.breathCount).toBe(81); // 2 accepted
  });

  it('P75 bootstrap survives phantoms OUTNUMBERING real breaths 2:1', () => {
    // Two humps between each pair of breaths: a raw-median bootstrap would
    // anchor at the phantom amplitude and accept everything.
    const breathLen = 4 * RATE;
    const humpLen = Math.floor(0.6 * RATE) + 5;
    const gap = 8;
    const unit = breathLen + 2 * (gap + humpLen) + gap;
    const n = 30;
    const data = new Float32Array(n * unit);
    for (let b = 0; b < n; b++) {
      const base = b * unit;
      for (let i = 0; i < breathLen; i++) {
        const phase = i / breathLen;
        data[base + i] =
          phase < 0.5 ? 20 * Math.sin(Math.PI * phase * 2) : -15 * Math.sin(Math.PI * (phase - 0.5) * 2);
      }
      let off = base + breathLen;
      for (let h = 0; h < 2; h++) {
        for (let i = 0; i < gap; i++) data[off + i] = -0.05;
        off += gap;
        for (let i = 0; i < humpLen; i++) data[off + i] = 1.5 * Math.sin((Math.PI * i) / humpLen);
        off += humpLen;
      }
      for (let i = 0; i < gap; i++) data[off + i] = -0.05;
    }
    const result = computeNED(data, RATE);
    expect(result.breathCount).toBe(n);
  });

  it('breaths after a long apneic gap are still accepted (last-5 fallback)', () => {
    const period = 4 * RATE;
    const pre = 10;
    const gapSamples = 150 * RATE; // 150s of silence: empties the 120s window
    const post = 10;
    const data = new Float32Array(pre * period + gapSamples + post * period);
    const writeBreath = (offset: number) => {
      for (let i = 0; i < period; i++) {
        const phase = i / period;
        data[offset + i] =
          phase < 0.5 ? 20 * Math.sin(Math.PI * phase * 2) : -15 * Math.sin(Math.PI * (phase - 0.5) * 2);
      }
    };
    for (let b = 0; b < pre; b++) writeBreath(b * period);
    for (let i = 0; i < gapSamples; i++) data[pre * period + i] = -0.05;
    for (let b = 0; b < post; b++) writeBreath(pre * period + gapSamples + b * period);
    const result = computeNED(data, RATE);
    // pre breaths (last one closed by the post-gap crossing) + post minus the final one.
    expect(result.breathCount).toBeGreaterThanOrEqual(pre + post - 2);
  });

  it('KNOWN LIMITATION (panel item 2, pinned): a merged valley riding above the confirmation floor is not re-anchored', () => {
    // Valley at 1.5 L/min > floor max(0.5, 5% of 20) = 1.0: the walk-back
    // never trips, so Ti keeps the leading hump. Tightening this means
    // raising the signed 5%/0.5 floor — a number change for Demian, not a
    // silent code change (documented on #399).
    const humpLen = Math.floor(0.6 * RATE);
    const valleyLen = 5;
    const inspLen = 2 * RATE;
    const expLen = 2 * RATE;
    const unit = humpLen + valleyLen + inspLen + expLen;
    const n = 20;
    const data = new Float32Array(n * unit);
    for (let b = 0; b < n; b++) {
      const base = b * unit;
      for (let i = 0; i < humpLen; i++) data[base + i] = Math.max(1.5, 2.5 * Math.sin((Math.PI * i) / humpLen));
      for (let i = 0; i < valleyLen; i++) data[base + humpLen + i] = 1.5;
      for (let i = 0; i < inspLen; i++)
        data[base + humpLen + valleyLen + i] = Math.max(1.6, 20 * Math.sin((Math.PI * i) / inspLen));
      for (let i = 0; i < expLen; i++)
        data[base + humpLen + valleyLen + inspLen + i] = -15 * Math.sin((Math.PI * i) / expLen);
    }
    const result = computeNED(data, RATE);
    const tis = (result.breaths ?? []).map((b) => b.ti).sort((a, b) => a - b);
    const medianTi = tis[Math.floor(tis.length / 2)] ?? 0;
    expect(medianTi).toBeGreaterThan(2.3); // hump retained — the pinned limitation
  });
});
