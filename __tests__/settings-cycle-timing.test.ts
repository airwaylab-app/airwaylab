/**
 * #415: cycle timing is scored from WHEN the machine departs the IPAP
 * plateau relative to the flow zero-crossing, not from the shape of the
 * pressure descent. The old fixed-window mean flagged ~88% of breaths
 * "late" on a real Easy-Breathe night whose machine cycled on time
 * (median departure -120ms) purely because the smooth ramp takes ~200ms.
 *
 * Proposal defaults shipped per Demian's 'ship the improvement' call:
 * plateau floor IPAP - 0.5 cmH2O sustained >= 40ms; late > +50ms after the
 * crossing; premature < -300ms before it; no plateau -> not scored.
 */
import { describe, it, expect } from 'vitest';
import { computeSettingsMetrics } from '@/lib/analyzers/settings-engine';

const RATE = 25;
const EPAP = 9;
const IPAP = 14;

/**
 * Bi-level night: 2s inspiration / 2s expiration sine flow, pressure rising
 * to the IPAP plateau in 100ms, departing the plateau at
 * `departureOffsetS` relative to the flow zero-crossing, then descending
 * linearly to EPAP over `descentDurS`.
 */
function makeBiLevelNight(
  nBreaths: number,
  departureOffsetS: number,
  descentDurS: number,
): { flow: Float32Array; pressure: Float32Array } {
  const insp = 2 * RATE;
  const exp = 2 * RATE;
  const unit = insp + exp;
  const flow = new Float32Array(nBreaths * unit);
  const pressure = new Float32Array(nBreaths * unit);
  const riseSamples = Math.round(0.1 * RATE);
  const departureRel = insp + Math.round(departureOffsetS * RATE);
  const descentSamples = Math.max(1, Math.round(descentDurS * RATE));

  for (let b = 0; b < nBreaths; b++) {
    const base = b * unit;
    for (let i = 0; i < unit; i++) {
      flow[base + i] =
        i < insp ? 30 * Math.sin((Math.PI * i) / insp) : -20 * Math.sin((Math.PI * (i - insp)) / exp);
      if (i < riseSamples) {
        pressure[base + i] = EPAP + (IPAP - EPAP) * (i / riseSamples);
      } else if (i < departureRel) {
        pressure[base + i] = IPAP;
      } else if (i < departureRel + descentSamples) {
        pressure[base + i] = IPAP - (IPAP - EPAP) * ((i - departureRel) / descentSamples);
      } else {
        pressure[base + i] = EPAP;
      }
    }
  }
  return { flow, pressure };
}

/**
 * Variable-IPAP night (ASV/iVAPS): pressure support differs per breath. Each
 * breath entry sets its own IPAP peak and plateau-departure offset relative to
 * the flow zero-crossing.
 */
function makeVariableNight(
  breaths: { ipap: number; departureOffsetS: number }[],
): { flow: Float32Array; pressure: Float32Array } {
  const insp = 2 * RATE;
  const exp = 2 * RATE;
  const unit = insp + exp;
  const flow = new Float32Array(breaths.length * unit);
  const pressure = new Float32Array(breaths.length * unit);
  const riseSamples = Math.round(0.1 * RATE);
  const descentSamples = Math.max(1, Math.round(0.2 * RATE));

  breaths.forEach((br, b) => {
    const base = b * unit;
    const departureRel = insp + Math.round(br.departureOffsetS * RATE);
    for (let i = 0; i < unit; i++) {
      flow[base + i] =
        i < insp ? 30 * Math.sin((Math.PI * i) / insp) : -20 * Math.sin((Math.PI * (i - insp)) / exp);
      if (i < riseSamples) {
        pressure[base + i] = EPAP + (br.ipap - EPAP) * (i / riseSamples);
      } else if (i < departureRel) {
        pressure[base + i] = br.ipap;
      } else if (i < departureRel + descentSamples) {
        pressure[base + i] = br.ipap - (br.ipap - EPAP) * ((i - departureRel) / descentSamples);
      } else {
        pressure[base + i] = EPAP;
      }
    }
  });
  return { flow, pressure };
}

describe('cycle timing via plateau departure (#415)', () => {
  it('a smooth on-time descent (Easy-Breathe shape) is NOT late cycling', () => {
    // Machine leaves the plateau 120ms BEFORE the zero-crossing, ramp 200ms —
    // the exact configuration the old detector flagged on ~88% of breaths.
    const { flow, pressure } = makeBiLevelNight(80, -0.12, 0.2);
    const m = computeSettingsMetrics(flow, pressure, RATE);
    expect(m).not.toBeNull();
    expect(m!.lateCyclePct).toBeLessThanOrEqual(2);
    expect(m!.prematureCyclePct).toBeLessThanOrEqual(2);
  });

  it('a genuinely late departure IS flagged', () => {
    // Plateau held 200ms past the zero-crossing.
    const { flow, pressure } = makeBiLevelNight(80, 0.2, 0.2);
    const m = computeSettingsMetrics(flow, pressure, RATE);
    expect(m).not.toBeNull();
    expect(m!.lateCyclePct).toBeGreaterThan(90);
    expect(m!.prematureCyclePct).toBeLessThanOrEqual(2);
  });

  it('a departure long before the crossing counts as premature', () => {
    const { flow, pressure } = makeBiLevelNight(80, -0.5, 0.2);
    const m = computeSettingsMetrics(flow, pressure, RATE);
    expect(m).not.toBeNull();
    expect(m!.prematureCyclePct).toBeGreaterThan(90);
    expect(m!.lateCyclePct).toBeLessThanOrEqual(2);
  });

  it('departure exactly at the crossing is neither late nor premature', () => {
    const { flow, pressure } = makeBiLevelNight(80, 0, 0.2);
    const m = computeSettingsMetrics(flow, pressure, RATE);
    expect(m).not.toBeNull();
    expect(m!.lateCyclePct).toBeLessThanOrEqual(2);
    expect(m!.prematureCyclePct).toBeLessThanOrEqual(2);
  });

  it('descent speed does not change the verdict (shape invariance)', () => {
    const slow = makeBiLevelNight(80, -0.12, 0.4);
    const fast = makeBiLevelNight(80, -0.12, 0.04);
    const mSlow = computeSettingsMetrics(slow.flow, slow.pressure, RATE)!;
    const mFast = computeSettingsMetrics(fast.flow, fast.pressure, RATE)!;
    expect(mSlow.lateCyclePct).toBe(mFast.lateCyclePct);
    expect(mSlow.prematureCyclePct).toBe(mFast.prematureCyclePct);
  });

  it('scores low-support breaths against their OWN IPAP, not a session P90 (#423, ASV/iVAPS)', () => {
    // ASV/iVAPS pattern: pressure support varies per breath. Here high-support
    // breaths (IPAP 14) cycle on time and low-support breaths (IPAP 11) cycle
    // late. A single session IPAP (~14 = the P90) would put the plateau floor at
    // 13.5 and leave every 11-cmH2O breath below it — UNSCORED — hiding their
    // late cycling. Per-breath IPAP references each breath's own peak, so the
    // low-support late breaths are caught and ~half the night reads late.
    const breaths: { ipap: number; departureOffsetS: number }[] = [];
    for (let i = 0; i < 40; i++) {
      breaths.push({ ipap: 14, departureOffsetS: 0 }); // high support, on time
      breaths.push({ ipap: 11, departureOffsetS: 0.2 }); // low support, late
    }
    const { flow, pressure } = makeVariableNight(breaths);
    const m = computeSettingsMetrics(flow, pressure, RATE);
    expect(m).not.toBeNull();
    expect(m!.lateCyclePct).toBeGreaterThan(40);
  });
});
