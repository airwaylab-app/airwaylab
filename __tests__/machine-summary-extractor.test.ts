import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { extractMachineSummary, extractMachineSummaryWithUnits, readMaskClockTimes } from '@/lib/parsers/machine-summary-extractor';
import { parseSTR } from '@/lib/parsers/edf-parser';

// ============================================================
// Helpers — build synthetic STR.edf buffers
// ============================================================

/**
 * Build a minimal STR.edf buffer with specified signal labels and daily values.
 * Each signal has 1 sample per data record. Each data record = 1 day.
 */
function buildSTRBuffer(
  signalDefs: {
    label: string;
    /** 'NODATA' writes the file's raw -1 digital sentinel directly, bypassing physical scaling (#545). */
    values: (number | 'NODATA')[];
    physMin?: number;
    physMax?: number;
    /** EDF header physical_dimension text for this signal, e.g. 'L/s', 'L', 'mL' (#545). */
    physicalDimension?: string;
  }[]
): ArrayBuffer {
  // Always include Date signal (required for extractMachineSummary)
  const allSignals = signalDefs;
  const numSignals = allSignals.length;
  const numDataRecords = allSignals[0]?.values.length ?? 1;
  const samplesPerRecord = 1; // 1 sample per signal per record
  const headerBytes = 256 + numSignals * 256;
  const dataSize = numDataRecords * numSignals * samplesPerRecord * 2; // int16
  const totalSize = headerBytes + dataSize;

  const buf = new ArrayBuffer(totalSize);
  const view = new DataView(buf);
  const rawView = new Uint8Array(buf);
  const encoder = new TextEncoder();

  // Fixed header (256 bytes)
  writeField(rawView, encoder, 0, '0', 8);
  writeField(rawView, encoder, 8, '', 80);   // patientId
  writeField(rawView, encoder, 88, '', 80);  // recordingId
  writeField(rawView, encoder, 168, '01.01.26', 8); // startDate
  writeField(rawView, encoder, 176, '00.00.00', 8); // startTime
  writeField(rawView, encoder, 184, String(headerBytes), 8);
  writeField(rawView, encoder, 192, '', 44); // reserved
  writeField(rawView, encoder, 236, String(numDataRecords), 8);
  writeField(rawView, encoder, 244, '86400', 8); // recordDuration = 1 day in seconds
  writeField(rawView, encoder, 252, String(numSignals), 4);

  // Per-signal header fields (in blocks of numSignals)
  let offset = 256;

  // Labels (16 bytes each)
  for (let i = 0; i < numSignals; i++) {
    writeField(rawView, encoder, offset + i * 16, allSignals[i]!.label, 16);
  }
  offset += numSignals * 16;

  // Transducers (80 bytes each)
  for (let i = 0; i < numSignals; i++) {
    writeField(rawView, encoder, offset + i * 80, '', 80);
  }
  offset += numSignals * 80;

  // Physical dimension (8 bytes each)
  for (let i = 0; i < numSignals; i++) {
    writeField(rawView, encoder, offset + i * 8, allSignals[i]!.physicalDimension ?? '', 8);
  }
  offset += numSignals * 8;

  // Physical min (8 bytes each)
  for (let i = 0; i < numSignals; i++) {
    const physMin = allSignals[i]!.physMin ?? 0;
    writeField(rawView, encoder, offset + i * 8, String(physMin), 8);
  }
  offset += numSignals * 8;

  // Physical max (8 bytes each)
  for (let i = 0; i < numSignals; i++) {
    const physMax = allSignals[i]!.physMax ?? 100;
    writeField(rawView, encoder, offset + i * 8, String(physMax), 8);
  }
  offset += numSignals * 8;

  // Digital min (8 bytes each)
  for (let i = 0; i < numSignals; i++) {
    writeField(rawView, encoder, offset + i * 8, '0', 8);
  }
  offset += numSignals * 8;

  // Digital max (8 bytes each)
  for (let i = 0; i < numSignals; i++) {
    writeField(rawView, encoder, offset + i * 8, '32767', 8);
  }
  offset += numSignals * 8;

  // Prefiltering (80 bytes each)
  for (let i = 0; i < numSignals; i++) {
    writeField(rawView, encoder, offset + i * 80, '', 80);
  }
  offset += numSignals * 80;

  // Samples per record (8 bytes each)
  for (let i = 0; i < numSignals; i++) {
    writeField(rawView, encoder, offset + i * 8, String(samplesPerRecord), 8);
  }
  offset += numSignals * 8;

  // Reserved (32 bytes each)
  for (let i = 0; i < numSignals; i++) {
    writeField(rawView, encoder, offset + i * 32, '', 32);
  }

  // Data records — write int16 values
  // Physical value = (digital - digMin) * scale + physMin
  // So digital = (physical - physMin) / scale + digMin
  // Where scale = (physMax - physMin) / (digMax - digMin) = (physMax - physMin) / 32767
  let dataPtr = headerBytes;
  for (let rec = 0; rec < numDataRecords; rec++) {
    for (let sig = 0; sig < numSignals; sig++) {
      const physMin = allSignals[sig]!.physMin ?? 0;
      const physMax = allSignals[sig]!.physMax ?? 100;
      const scale = (physMax - physMin) / 32767;
      const physical = allSignals[sig]!.values[rec] ?? 0;
      const digital = physical === 'NODATA' ? -1 : Math.round((physical - physMin) / scale);
      view.setInt16(dataPtr, digital, true);
      dataPtr += 2;
    }
  }

  return buf;
}

function writeField(view: Uint8Array, encoder: TextEncoder, offset: number, value: string, length: number): void {
  const padded = value.padEnd(length).slice(0, length);
  const bytes = encoder.encode(padded);
  view.set(bytes, offset);
}

// ============================================================
// Tests
// ============================================================

describe('extractMachineSummary', () => {
  it('extracts AHI and event indices from STR signals', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'AHI', values: [5.3], physMin: 0, physMax: 100 },
      { label: 'OAI', values: [2.1], physMin: 0, physMax: 100 },
      { label: 'CAI', values: [1.0], physMin: 0, physMax: 100 },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const dates = Object.keys(result);
    expect(dates).toHaveLength(1);

    const day = result[dates[0]!]!;
    expect(day.ahi).toBeCloseTo(5.3, 1);
    expect(day.oai).toBeCloseTo(2.1, 1);
    expect(day.cai).toBeCloseTo(1.0, 1);
  });

  it('extracts new RIN (RERA index) signal', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'RIN', values: [8.5], physMin: 0, physMax: 100 },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const day = Object.values(result)[0]!;
    expect(day.reraIndex).toBeCloseTo(8.5, 1);
  });

  it('extracts new CSR (Cheyne-Stokes %) signal', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'CSR', values: [12.3], physMin: 0, physMax: 100 },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const day = Object.values(result)[0]!;
    expect(day.csrPercentage).toBeCloseTo(12.3, 1);
  });

  it('extracts new MaskPress.Max signal', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'MaskPress.Max', values: [18.5], physMin: 0, physMax: 30 },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const day = Object.values(result)[0]!;
    expect(day.maskPressMax).toBeCloseTo(18.5, 1);
  });

  it('defaults missing signals to null', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'AHI', values: [3.0], physMin: 0, physMax: 100 },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const day = Object.values(result)[0]!;
    expect(day.reraIndex).toBeNull();
    expect(day.csrPercentage).toBeNull();
    expect(day.maskPressMax).toBeNull();
    expect(day.leak50).toBeNull();
    expect(day.spo2_50).toBeNull();
  });

  it('extracts fault flags correctly', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'Fault.Device', values: [1], physMin: 0, physMax: 1 },
      { label: 'Fault.Alarm', values: [0], physMin: 0, physMax: 1 },
      { label: 'Fault.Humidifier', values: [1], physMin: 0, physMax: 1 },
      { label: 'Fault.HeatedTube', values: [0], physMin: 0, physMax: 1 },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const day = Object.values(result)[0]!;
    expect(day.faultDevice).toBe(true);
    expect(day.faultAlarm).toBe(false);
    expect(day.faultHumidifier).toBe(true);
    expect(day.faultHeatedTube).toBe(false);
    expect(day.anyFault).toBe(true);
  });

  it('extracts multiple days from multi-record STR', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0, 1, 2], physMin: 0, physMax: 36500 },
      { label: 'AHI', values: [3.0, 5.0, 2.0], physMin: 0, physMax: 100 },
      { label: 'RIN', values: [4.0, 6.0, 3.0], physMin: 0, physMax: 100 },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    expect(Object.keys(result)).toHaveLength(3);

    const days = Object.values(result);
    expect(days[0]!.ahi).toBeCloseTo(3.0, 1);
    expect(days[0]!.reraIndex).toBeCloseTo(4.0, 1);
    expect(days[1]!.ahi).toBeCloseTo(5.0, 1);
    expect(days[1]!.reraIndex).toBeCloseTo(6.0, 1);
    expect(days[2]!.ahi).toBeCloseTo(2.0, 1);
    expect(days[2]!.reraIndex).toBeCloseTo(3.0, 1);
  });

  it('returns empty object when Date signal is missing', () => {
    const buf = buildSTRBuffer([
      { label: 'AHI', values: [5.0], physMin: 0, physMax: 100 },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    expect(Object.keys(result)).toHaveLength(0);
  });

  it('clamps negative event indices to zero', () => {
    // Digital-to-physical conversion can sometimes produce small negatives
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'AHI', values: [0], physMin: -0.1, physMax: 100 },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const day = Object.values(result)[0]!;
    // The actual value might be slightly negative due to quantization, but should be clamped to 0
    expect(day.ahi).toBeGreaterThanOrEqual(0);
  });
});

// ============================================================
// #545 — Leak/tidal volume unit conversion
// ============================================================

describe('extractMachineSummary — STR leak/tidal volume unit conversion (#545)', () => {
  it('pins the real STR.edf fixture: leak converts L/s->L/min, tidVol converts L->mL', () => {
    const buf = readFileSync(join(__dirname, 'fixtures/sd-card/STR.edf'));
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;

    const result = extractMachineSummary(ab, 'AirSense 11');
    const day = result['2026-03-10']!;

    expect(day.leak50).toBeCloseTo(4.8, 1);
    expect(day.leak70).toBeCloseTo(4.8, 1);
    expect(day.leak95).toBeCloseTo(9.6, 1);
    expect(day.leakMax).toBeCloseTo(12, 1);
    expect(day.tidVol50).toBeCloseTo(620, 0);
    expect(day.tidVol95).toBeCloseTo(740, 0);
  });

  it('pins the real STR.edf fixture: a no-data day has no row at all, so no leak/tidVol number (#1137)', () => {
    const buf = readFileSync(join(__dirname, 'fixtures/sd-card/STR.edf'));
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;

    const result = extractMachineSummary(ab, 'AirSense 11');

    expect(result['2025-01-12']).toBeUndefined();
    expect(result['2026-03-10']).toBeDefined();
  });

  it('converts leak from L/s to L/min (issue #545 example: 0.30 L/s -> 18 L/min)', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'Leak.95', values: [0.30], physMin: 0, physMax: 2, physicalDimension: 'L/s' },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const day = Object.values(result)[0]!;
    expect(day.leak95).toBeCloseTo(18, 1);
  });

  it('does not convert leak already declared in L/min', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'Leak.95', values: [20], physMin: 0, physMax: 40, physicalDimension: 'L/min' },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const day = Object.values(result)[0]!;
    expect(day.leak95).toBeCloseTo(20, 1);
  });

  it('converts leak from L/sec to L/min (alias for L/s)', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'Leak.95', values: [0.30], physMin: 0, physMax: 2, physicalDimension: 'L/sec' },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const day = Object.values(result)[0]!;
    expect(day.leak95).toBeCloseTo(18, 1);
  });

  it('matches the declared unit trimmed and case-insensitively (" l/S ")', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'Leak.95', values: [0.30], physMin: 0, physMax: 2, physicalDimension: ' l/S ' },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const day = Object.values(result)[0]!;
    expect(day.leak95).toBeCloseTo(18, 1);
  });

  // #545 S2 (opus review rework): the pre-rework extractor stored the raw,
  // unconverted value for an unrecognized unit — silently wrong, same class
  // of bug the issue exists to remove. It now fails closed: null, never a
  // guessed number.
  it('stores leak as null, not the unconverted value, when the declared unit is neither L/s, L/sec nor L/min', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'Leak.95', values: [0.30], physMin: 0, physMax: 2, physicalDimension: 'furlongs' },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const day = Object.values(result)[0]!;
    expect(day.leak95).toBeNull();
  });

  it('stores leak as null when the declared unit is the empty string', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'Leak.95', values: [0.30], physMin: 0, physMax: 2, physicalDimension: '' },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const day = Object.values(result)[0]!;
    expect(day.leak95).toBeNull();
  });

  it('converts tidal volume from L to mL (issue #545 example: 0.54 L -> 540 mL)', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'TidVol.50', values: [0.54], physMin: 0, physMax: 4, physicalDimension: 'L' },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const day = Object.values(result)[0]!;
    expect(day.tidVol50).toBeCloseTo(540, 0);
  });

  it('does not convert tidal volume already declared in mL', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'TidVol.50', values: [540], physMin: 0, physMax: 1000, physicalDimension: 'mL' },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const day = Object.values(result)[0]!;
    expect(day.tidVol50).toBeCloseTo(540, 0);
  });

  it('stores tidal volume as null, not the unconverted value, when the declared unit is neither L nor mL', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'TidVol.50', values: [0.54], physMin: 0, physMax: 4, physicalDimension: 'furlongs' },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const day = Object.values(result)[0]!;
    expect(day.tidVol50).toBeNull();
  });

  it('warns exactly once per signal per file for an unrecognized unit, not once per day', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0, 1, 2], physMin: 0, physMax: 36500 },
      { label: 'Leak.95', values: [0.30, 0.31, 0.32], physMin: 0, physMax: 2, physicalDimension: 'furlongs' },
    ]);

    extractMachineSummary(buf, 'AirSense 11');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });

  // #1131: the console warning was the only trace; the result now carries it
  // back so the worker can report it.
  it('returns each unrecognized signal and unit once per file, with the same values', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0, 1, 2], physMin: 0, physMax: 36500 },
      { label: 'Leak.95', values: [0.30, 0.31, 0.32], physMin: 0, physMax: 2, physicalDimension: 'furlongs' },
      { label: 'TidVol.50', values: [0.54, 0.55, 0.56], physMin: 0, physMax: 4, physicalDimension: '' },
      { label: 'Leak.50', values: [0.2, 0.2, 0.2], physMin: 0, physMax: 2, physicalDimension: 'L/s' },
    ]);

    const extraction = extractMachineSummaryWithUnits(buf, 'AirSense 11');
    expect(extraction.unrecognizedUnits).toEqual([
      { signal: 'Leak.95', unit: 'furlongs' },
      { signal: 'TidVol.50', unit: '' },
    ]);
    expect(extraction.days).toEqual(extractMachineSummary(buf, 'AirSense 11'));
    warnSpy.mockRestore();
  });

  it('returns no unrecognized units when every declared unit is known', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'Leak.95', values: [0.30], physMin: 0, physMax: 2, physicalDimension: 'L/s' },
      { label: 'TidVol.50', values: [540], physMin: 0, physMax: 1000, physicalDimension: 'mL' },
      { label: 'RespRate.50', values: [14], physMin: 0, physMax: 40, physicalDimension: 'bpm' },
    ]);

    expect(extractMachineSummaryWithUnits(buf, 'AirSense 11').unrecognizedUnits).toEqual([]);
  });

  it('leaves minute ventilation and respiratory rate unchanged regardless of declared unit', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'MinVent.50', values: [6.2], physMin: 0, physMax: 20, physicalDimension: 'L/min' },
      { label: 'RespRate.50', values: [14], physMin: 0, physMax: 40, physicalDimension: 'bpm' },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const day = Object.values(result)[0]!;
    expect(day.minVent50).toBeCloseTo(6.2, 1);
    expect(day.respRate50).toBeCloseTo(14, 0);
  });

  it('stores the file\'s -1 "no data" sentinel as null for leak, not a small negative number', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'AHI', values: [2.0], physMin: 0, physMax: 100 },
      { label: 'Leak.95', values: ['NODATA'], physMin: 0, physMax: 2, physicalDimension: 'L/s' },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const day = Object.values(result)[0]!;
    expect(day.leak95).toBeNull();
  });

  it('stores the file\'s -1 "no data" sentinel as null for tidal volume, not a small negative number', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'AHI', values: [2.0], physMin: 0, physMax: 100 },
      { label: 'TidVol.50', values: ['NODATA'], physMin: 0, physMax: 4, physicalDimension: 'L' },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const day = Object.values(result)[0]!;
    expect(day.tidVol50).toBeNull();
  });
});

// ============================================================
// #1115: MaskOn/MaskOff are 10 clock-time slots per day record
// ============================================================

const SLOTS = 10;

/** STR with Date (1 sample/day) plus MaskOn and MaskOff (10 slots/day).
 *  Gain is 1, so a slot value is written as-is and -1 is the unused sentinel. */
function buildMaskSTR(days: { on: number[]; off: number[] }[]): ArrayBuffer {
  const labels = ['Date', 'MaskOn', 'MaskOff'];
  const spr = [1, SLOTS, SLOTS];
  const ns = labels.length;
  const headerBytes = 256 + ns * 256;
  const buf = new ArrayBuffer(headerBytes + days.length * (1 + 2 * SLOTS) * 2);
  const raw = new Uint8Array(buf);
  const view = new DataView(buf);
  const enc = new TextEncoder();
  writeField(raw, enc, 0, '0', 8);
  writeField(raw, enc, 168, '01.01.26', 8);
  writeField(raw, enc, 176, '12.00.00', 8);
  writeField(raw, enc, 184, String(headerBytes), 8);
  writeField(raw, enc, 236, String(days.length), 8);
  writeField(raw, enc, 244, '86400', 8);
  writeField(raw, enc, 252, String(ns), 4);
  let o = 256;
  const block = (width: number, value: (i: number) => string) => {
    for (let i = 0; i < ns; i++) writeField(raw, enc, o + i * width, value(i), width);
    o += ns * width;
  };
  block(16, (i) => labels[i]!);
  block(80, () => '');
  block(8, (i) => (i === 0 ? '' : 'min.'));
  block(8, () => '0');
  block(8, () => '32767');
  block(8, () => '0');
  block(8, () => '32767');
  block(80, () => '');
  block(8, (i) => String(spr[i]));
  block(32, () => '');
  let p = headerBytes;
  const put = (v: number) => { view.setInt16(p, v, true); p += 2; };
  days.forEach((day, d) => {
    put(d);
    for (let k = 0; k < SLOTS; k++) put(day.on[k] ?? -1);
    for (let k = 0; k < SLOTS; k++) put(day.off[k] ?? -1);
  });
  return buf;
}

describe('readMaskClockTimes (#1115)', () => {
  it('returns the first mask-on and the last mask-off of clean ordered pairs', () => {
    expect(readMaskClockTimes([600, 900, -1], [840, 1100, -1])).toEqual({ maskOnMin: 600, maskOffMin: 1100 });
  });

  it('blanks both when counts differ, a pair is reversed, sessions overlap, or a value is out of range', () => {
    const blank = { maskOnMin: null, maskOffMin: null };
    expect(readMaskClockTimes([600, 900], [840])).toEqual(blank);
    expect(readMaskClockTimes([600], [500])).toEqual(blank);
    expect(readMaskClockTimes([600, 800], [840, 1100])).toEqual(blank);
    expect(readMaskClockTimes([600], [1500])).toEqual(blank);
    expect(readMaskClockTimes([-1, -1], [-1, -1])).toEqual(blank);
  });
});

describe('extractMachineSummary: mask clock times per day (#1115)', () => {
  it('pins each day to its own slots, not slot i of the flattened array', () => {
    const buf = buildMaskSTR([
      { on: [610, 900], off: [880, 1150] },
      { on: [700], off: [1200] },
      { on: [], off: [] },
    ]);
    const days = Object.values(extractMachineSummary(buf, 'AirSense 10'));
    // Day 2 has every slot unused and no other channel, so #1137 leaves it out.
    expect(days).toHaveLength(2);
    expect([days[0]!.maskOnMin, days[0]!.maskOffMin]).toEqual([610, 1150]);
    // The old read gave day 1 slot 1 of day 0 (900, 1150).
    expect([days[1]!.maskOnMin, days[1]!.maskOffMin]).toEqual([700, 1200]);
  });

  it('blanks a day whose slots do not pair cleanly', () => {
    const buf = buildMaskSTR([{ on: [610, 900], off: [880] }]);
    const day = Object.values(extractMachineSummary(buf, 'AirSense 10'))[0]!;
    expect(day.maskOnMin).toBeNull();
    expect(day.maskOffMin).toBeNull();
  });

  it('on the test card every day matches its own first and last slot, or is blank', () => {
    const buf = readFileSync(join(__dirname, 'fixtures/sd-card/STR.edf'));
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const { signals } = parseSTR(ab);
    const on = signals.find((s) => s.label === 'MaskOn')!;
    const off = signals.find((s) => s.label === 'MaskOff')!;
    expect(on.numSamples).toBe(SLOTS);
    const result = extractMachineSummary(ab, 'AirSense 10');
    // #1137 leaves no-data days out, so map each STR record to its day by date.
    const dates = signals.find((s) => s.label === 'Date')!.physicalValues;
    let withData = 0;
    let matched = 0;
    for (let i = 0; i < dates.length; i++) {
      const d = new Date(1970, 0, 1 + Math.round(dates[i]!));
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const day = result[key];
      if (!day) continue;
      matched++;
      const daySlots = (s: typeof on) => s.physicalValues.slice(i * SLOTS, (i + 1) * SLOTS);
      const expected = readMaskClockTimes(daySlots(on), daySlots(off));
      expect([day.maskOnMin, day.maskOffMin]).toEqual([expected.maskOnMin, expected.maskOffMin]);
      if (day.maskOnMin !== null) {
        withData++;
        expect(day.maskOnMin).toBeLessThanOrEqual(day.maskOffMin!);
      }
    }
    expect(matched).toBe(Object.keys(result).length);
    expect(withData).toBeGreaterThan(0);
  });
});

// ============================================================
// #1116: no-data sentinel on every summary field
// ============================================================

describe('extractMachineSummary: no-data days (#1116)', () => {
  // Unity-gain channels (physMax 32767 over digital 0..32767) turn the raw -1
  // sentinel into exactly -1, the way SpO2 and the fault flags read on a card.
  const UNITY = { physMin: 0, physMax: 32767 };

  it('stores a no-data day as null for AHI, event indices and SpO2, not 0 or -1', () => {
    // Duration has a reading on day 0, so #1137 keeps the day and only the
    // no-data fields go blank.
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0, 1], physMin: 0, physMax: 36500 },
      { label: 'Duration', values: [12, 420], physMin: 0, physMax: 1440 },
      { label: 'AHI', values: ['NODATA', 3.2], physMin: 0, physMax: 100 },
      { label: 'CAI', values: ['NODATA', 0.4], physMin: 0, physMax: 100 },
      { label: 'MaskPress.95', values: ['NODATA', 9.5], physMin: 0, physMax: 30 },
      { label: 'SpO2.50', values: ['NODATA', 'NODATA'], ...UNITY },
      { label: 'SpO2.95', values: ['NODATA', 'NODATA'], ...UNITY },
    ]);

    const days = Object.values(extractMachineSummary(buf, 'AirSense 10'));
    expect(days).toHaveLength(2);
    const noData = days[0]!;
    const realNight = days[1]!;

    expect(noData.ahi).toBeNull();
    expect(noData.cai).toBeNull();
    expect(noData.maskPress95).toBeNull();
    expect(noData.spo2_50).toBeNull();
    expect(noData.spo2_95).toBeNull();

    // A real night without an oximeter keeps its real values, SpO2 stays null.
    expect(realNight.ahi).toBeCloseTo(3.2, 1);
    expect(realNight.cai).toBeCloseTo(0.4, 1);
    expect(realNight.maskPress95).toBeCloseTo(9.5, 1);
    expect(realNight.spo2_50).toBeNull();
    expect(realNight.spo2_95).toBeNull();
  });

  it('never derives a fault flag from the no-data sentinel', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0, 1], physMin: 0, physMax: 36500 },
      { label: 'Fault.Device', values: ['NODATA', 1], ...UNITY },
      { label: 'Fault.Alarm', values: ['NODATA', 0], ...UNITY },
      { label: 'Fault.Humidifier', values: ['NODATA', 0], ...UNITY },
      { label: 'Fault.HeatedTube', values: ['NODATA', 0], ...UNITY },
    ]);

    const days = Object.values(extractMachineSummary(buf, 'AirSense 10'));
    const noData = days[0]!;
    const faultNight = days[1]!;

    expect(noData.faultDevice).toBe(false);
    expect(noData.faultAlarm).toBe(false);
    expect(noData.faultHumidifier).toBe(false);
    expect(noData.faultHeatedTube).toBe(false);
    expect(noData.anyFault).toBe(false);

    // A real recorded fault still reads as a fault.
    expect(faultNight.faultDevice).toBe(true);
    expect(faultNight.anyFault).toBe(true);
  });

  it('blanks OAI and CAI on a real night that has an AHI but no-data OAI/CAI, instead of 0.0', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'Duration', values: [430], physMin: 0, physMax: 1440 },
      { label: 'AHI', values: [1.2], physMin: 0, physMax: 100 },
      { label: 'HI', values: [1.2], physMin: 0, physMax: 100 },
      { label: 'OAI', values: ['NODATA'], physMin: 0, physMax: 100 },
      { label: 'CAI', values: ['NODATA'], physMin: 0, physMax: 100 },
    ]);

    const days = Object.values(extractMachineSummary(buf, 'AirSense 10'));
    expect(days).toHaveLength(1);
    const night = days[0]!;
    expect(night.ahi).toBeCloseTo(1.2, 1);
    expect(night.hi).toBeCloseTo(1.2, 1);
    expect(night.durationMin).toBeCloseTo(430, 0);
    // Before #1116 the -1 marker was clamped to 0 and read as "0.0 events/h".
    expect(night.oai).toBeNull();
    expect(night.cai).toBeNull();
  });

  it('on the test card, 24 real nights (AHI 0.4 to 2.3) have no-data OAI and CAI, now blank', () => {
    const buf = readFileSync(join(__dirname, 'fixtures/sd-card/STR.edf'));
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    const days = Object.values(extractMachineSummary(ab, 'AirSense 11'));
    const affected = days.filter((d) => d.ahi !== null && d.ahi > 0 && d.oai === null && d.cai === null);

    expect(affected).toHaveLength(24);
    const ahis = affected.map((d) => d.ahi!);
    expect(Math.min(...ahis)).toBeCloseTo(0.4, 1);
    expect(Math.max(...ahis)).toBeCloseTo(2.3, 1);
  });
});

// ============================================================
// #1137 — a no-data STR day must not become a night's summary
// ============================================================

describe('extractMachineSummary — no-data days (#1137)', () => {
  it('leaves out a day whose every summary channel is the -1 "no data" reading', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0, 1], physMin: 0, physMax: 36500 },
      { label: 'AHI', values: [3.2, 'NODATA'], physMin: 0, physMax: 100 },
      { label: 'Duration', values: [420, 'NODATA'], physMin: 0, physMax: 1440 },
      { label: 'Leak.50', values: [0.1, 'NODATA'], physMin: 0, physMax: 2, physicalDimension: 'L/s' },
      { label: 'Fault.Device', values: [0, 1], physMin: 0, physMax: 1 },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    const dates = Object.keys(result);
    expect(dates).toHaveLength(1);
    expect(result[dates[0]!]!.ahi).toBeCloseTo(3.2, 1);

    // The day after the real one has no row, so the worker's attach step
    // (`dailySummary[group.nightDate] ?? null`) gives that night no summary
    // instead of a fault-flagged, zero-event row.
    const [y, m, d] = dates[0]!.split('-').map(Number);
    const next = new Date(y!, m! - 1, d! + 1);
    const nextStr = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
    expect(result[nextStr] ?? null).toBeNull();
  });

  it('keeps a day where only some channels read "no data"', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'AHI', values: [0], physMin: 0, physMax: 100 },
      { label: 'SpO2.50', values: ['NODATA'], physMin: 0, physMax: 100 },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    expect(Object.keys(result)).toHaveLength(1);
    expect(Object.values(result)[0]!.ahi).toBe(0);
  });

  it('keeps a day when the file has no summary channels to judge by', () => {
    const buf = buildSTRBuffer([
      { label: 'Date', values: [0], physMin: 0, physMax: 36500 },
      { label: 'Fault.Device', values: [1], physMin: 0, physMax: 1 },
    ]);

    const result = extractMachineSummary(buf, 'AirSense 11');
    expect(Object.keys(result)).toHaveLength(1);
  });
});

/** STR whose signals may carry several samples per day record. Gain is 1, so a
 *  value is written as its raw digital reading and -1 is the "no data" marker. */
function buildSlottedSTR(defs: { label: string; spr: number; days: number[][] }[]): ArrayBuffer {
  const ns = defs.length;
  const numDays = defs[0]!.days.length;
  const perRecord = defs.reduce((sum, d) => sum + d.spr, 0);
  const headerBytes = 256 + ns * 256;
  const buf = new ArrayBuffer(headerBytes + numDays * perRecord * 2);
  const raw = new Uint8Array(buf);
  const view = new DataView(buf);
  const enc = new TextEncoder();
  writeField(raw, enc, 0, '0', 8);
  writeField(raw, enc, 168, '01.01.26', 8);
  writeField(raw, enc, 176, '12.00.00', 8);
  writeField(raw, enc, 184, String(headerBytes), 8);
  writeField(raw, enc, 236, String(numDays), 8);
  writeField(raw, enc, 244, '86400', 8);
  writeField(raw, enc, 252, String(ns), 4);
  let o = 256;
  const block = (width: number, value: (i: number) => string) => {
    for (let i = 0; i < ns; i++) writeField(raw, enc, o + i * width, value(i), width);
    o += ns * width;
  };
  block(16, (i) => defs[i]!.label);
  block(80, () => '');
  block(8, () => '');
  block(8, () => '0');
  block(8, () => '32767');
  block(8, () => '0');
  block(8, () => '32767');
  block(80, () => '');
  block(8, (i) => String(defs[i]!.spr));
  block(32, () => '');
  let p = headerBytes;
  for (let d = 0; d < numDays; d++) {
    for (const def of defs) {
      for (let k = 0; k < def.spr; k++) {
        view.setInt16(p, def.days[d]![k] ?? -1, true);
        p += 2;
      }
    }
  }
  return buf;
}

describe('extractMachineSummary: no-data check reads multi-slot signals per day (#1137)', () => {
  it('drops an empty day even when the flat array at its index holds another day\'s mask slot', () => {
    // MaskOn carries 10 slots per day. Day 1 is empty in every channel, but
    // flat index 1 of MaskOn is day 0's second session (900), so a check that
    // read digitalValues[1] would keep day 1 as a "0 events" row.
    const buf = buildSlottedSTR([
      { label: 'Date', spr: 1, days: [[0], [1], [2]] },
      { label: 'AHI', spr: 1, days: [[2], [-1], [3]] },
      { label: 'MaskOn', spr: 10, days: [[600, 900], [], [650]] },
    ]);

    const days = Object.values(extractMachineSummary(buf, 'AirSense 10'));
    expect(days).toHaveLength(2);
    expect(days.map((d) => d.ahi)).toEqual([2, 3]);
  });

  it('keeps a day whose only real reading sits in its own mask slots', () => {
    const buf = buildSlottedSTR([
      { label: 'Date', spr: 1, days: [[0], [1]] },
      { label: 'AHI', spr: 1, days: [[-1], [-1]] },
      { label: 'MaskOn', spr: 10, days: [[], [700]] },
    ]);

    expect(Object.values(extractMachineSummary(buf, 'AirSense 10'))).toHaveLength(1);
  });

  it('on the test card drops all 294 days that are empty in every summary channel', () => {
    const buf = readFileSync(join(__dirname, 'fixtures/sd-card/STR.edf'));
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    // 423 day records, 294 of them hold -1 in every slot of every summary channel.
    expect(Object.keys(extractMachineSummary(ab, 'AirSense 11'))).toHaveLength(423 - 294);
  });
});
