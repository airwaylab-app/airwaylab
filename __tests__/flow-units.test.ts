import { describe, it, expect } from 'vitest';
import { flowToLitresPerMinuteFactor, volumeToMillilitresFactor } from '@/lib/parsers/flow-units';
import { flowUnitConversionFactor } from '@/lib/parsers/edf-parser';

describe('flowToLitresPerMinuteFactor', () => {
  it('scales litre units exactly', () => {
    expect(flowToLitresPerMinuteFactor('L/s', 2, 10)).toBe(60);
    expect(flowToLitresPerMinuteFactor('l/min', 200, 10)).toBe(1);
    expect(flowToLitresPerMinuteFactor(' L / sec ', 2, 10)).toBe(60);
  });

  // #1138: "ml/s" used to match the "/s" substring and be scaled like L/s.
  it('scales millilitre units to litres', () => {
    expect(flowToLitresPerMinuteFactor('ml/s', 1200, 10)).toBeCloseTo(0.06, 10);
    expect(flowToLitresPerMinuteFactor('mL/min', 60000, 10)).toBeCloseTo(0.001, 10);
  });

  it('keeps the previous heuristic for unrecognised dimensions', () => {
    expect(flowToLitresPerMinuteFactor('', 2, 10)).toBe(60);
    expect(flowToLitresPerMinuteFactor('', 200, 10)).toBe(1);
    expect(flowToLitresPerMinuteFactor('lpm', 2, 5)).toBe(60);
    expect(flowToLitresPerMinuteFactor('litre/minute avg', 2, 10)).toBe(1);
  });
});

describe('flowUnitConversionFactor (waveform flow channel)', () => {
  it('no longer treats a ml/s flow channel as L/s', () => {
    expect(flowUnitConversionFactor({ physicalDimension: 'ml/s', physicalMax: 2000 })).toBeCloseTo(0.06, 10);
    expect(flowUnitConversionFactor({ physicalDimension: 'L/s', physicalMax: 2 })).toBe(60);
    expect(flowUnitConversionFactor({ physicalDimension: 'L/min', physicalMax: 200 })).toBe(1);
  });
});

describe('volumeToMillilitresFactor (PLD tidal volume)', () => {
  // A small physical max would make the range guess read these as litres.
  it('reads spelled-out millilitre labels as mL in any case', () => {
    for (const unit of ['millilitre', 'Millilitres', 'MILLILITER', 'milliliters', 'mL']) {
      expect(volumeToMillilitresFactor(unit, 4)).toBe(1);
    }
  });

  it('reads litre labels as L and keeps the range guess for unknown labels', () => {
    expect(volumeToMillilitresFactor('L', 2000)).toBe(1000);
    expect(volumeToMillilitresFactor('Litre', 2000)).toBe(1000);
    expect(volumeToMillilitresFactor('', 2)).toBe(1000);
    expect(volumeToMillilitresFactor('', 2000)).toBe(1);
  });
});
