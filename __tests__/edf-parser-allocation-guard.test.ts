import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { parseEDF, EDFValidationError } from '@/lib/parsers/edf-parser';

/**
 * Build a minimal single-signal EDF buffer that claims an absurd per-record
 * flow sample count, without actually writing (or needing to write) that many
 * real samples: the allocation guard runs before the data-record read loop, so
 * the data region only needs to physically exist (zero-filled is fine) — it is
 * never read once the guard throws.
 */
function buildCorruptEDFBuffer(samplesPerRecord: number): ArrayBuffer {
  const numSignals = 1;
  const headerBytes = 256 + numSignals * 256;
  const bytesPerRecord = samplesPerRecord * 2;
  const numDataRecords = 1;
  const totalSize = headerBytes + numDataRecords * bytesPerRecord;

  const buffer = new ArrayBuffer(totalSize);
  const encoder = new TextEncoder();

  function writeField(offset: number, length: number, value: string): void {
    const padded = value.padEnd(length, ' ');
    const bytes = encoder.encode(padded.slice(0, length));
    new Uint8Array(buffer, offset, length).set(bytes);
  }

  // -- Fixed header (256 bytes) --
  writeField(0, 8, '0');
  writeField(8, 80, '');
  writeField(88, 80, '');
  writeField(168, 8, '10.01.25');
  writeField(176, 8, '22.30.00');
  writeField(184, 8, String(headerBytes));
  writeField(192, 44, '');
  writeField(236, 8, String(numDataRecords));
  writeField(244, 8, '1'); // recordDuration
  writeField(252, 4, String(numSignals));

  // -- Per-signal header (1 signal) --
  let offset = 256;
  writeField(offset, 16, 'Flow'); offset += numSignals * 16;
  writeField(offset, 80, ''); offset += numSignals * 80;
  writeField(offset, 8, 'L/min'); offset += numSignals * 8;
  writeField(offset, 8, '-100'); offset += numSignals * 8;
  writeField(offset, 8, '100'); offset += numSignals * 8;
  writeField(offset, 8, '-32768'); offset += numSignals * 8;
  writeField(offset, 8, '32767'); offset += numSignals * 8;
  writeField(offset, 80, ''); offset += numSignals * 80;
  writeField(offset, 8, String(samplesPerRecord)); offset += numSignals * 8;
  writeField(offset, 32, '');

  return buffer;
}

const FIXTURES = path.resolve(__dirname, 'fixtures/sd-card');

function readFixture(relativePath: string): ArrayBuffer {
  const buf = fs.readFileSync(path.join(FIXTURES, relativePath));
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

describe('EDF Parser — flow allocation guard (#531 fold-in, closed issue #23)', () => {
  it('throws a descriptive EDFValidationError, not a raw RangeError, for a corrupt header claiming an absurd sample count', () => {
    // 5,000,001 samples in a single record — just above the 5,000,000 cap.
    const buffer = buildCorruptEDFBuffer(5_000_001);

    let caught: unknown;
    try {
      parseEDF(buffer, 'test/CORRUPT_BRP.edf');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(EDFValidationError);
    expect(caught).not.toBeInstanceOf(RangeError);
    const message = (caught as Error).message;
    expect(message).toContain('test/CORRUPT_BRP.edf');
    expect(message).toContain('Flow');
    expect(message).toContain('5000001');
  });

  it('does not throw for a plausible (if large) sample count under the cap', () => {
    // 4,999,999 samples — just under the cap; must not be rejected.
    const buffer = buildCorruptEDFBuffer(4_999_999);
    const result = parseEDF(buffer, 'test/LARGE_BRP.edf');
    expect(result.flowData.length).toBe(4_999_999);
  });

  it('still parses a real BRP fixture identically (guard is unreachable for valid files)', () => {
    const brpPath = 'DATALOG/20260309/20260310_000159_BRP.edf';
    const buffer = readFixture(brpPath);
    const edf = parseEDF(buffer, brpPath);

    expect(edf.flowData).toBeInstanceOf(Float32Array);
    expect(edf.flowData.length).toBeGreaterThan(0);
    expect(edf.durationSeconds).toBeGreaterThan(0);
    expect(edf.truncated).toBeUndefined();
  });

  it('leaves flowDataRaw and leakDataRaw unallocated for a ResMed-like EDF with no Leak channel (round 2 finding: memory)', () => {
    // Every real ResMed EDF (this fixture included) has no Leak channel — the
    // raw int16 mirrors exist only to feed fp-parser.ts's SleepStyle leak
    // correction, so allocating them here would cost ~130 MB extra across a
    // 90-night contribution batch (lib/contribute-waveforms.ts) for data
    // nothing ever reads.
    const brpPath = 'DATALOG/20260309/20260310_000159_BRP.edf';
    const buffer = readFixture(brpPath);
    const edf = parseEDF(buffer, brpPath);

    expect(edf.leakData).toBeNull();
    expect(edf.flowDataRaw == null).toBe(true);
    expect(edf.leakDataRaw == null).toBe(true);
  });
});
