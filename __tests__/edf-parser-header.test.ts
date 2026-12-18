import { describe, it, expect } from 'vitest';
import { parseEDF, parseEDFHeader, EDFValidationError } from '@/lib/parsers/edf-parser';
import { buildSyntheticEDF } from './edf-header-fixture';

/**
 * parseEDFHeader is the header-only half of parseEDF (#531, #766). The worker
 * groups files into nights from it before decoding any samples, so it must
 * agree with parseEDF on every header field, on the recording date, and on
 * what it rejects.
 */
describe('parseEDFHeader', () => {
  it('returns the same header fields and recording date as parseEDF', () => {
    const buffer = buildSyntheticEDF({ startDate: '03.07.24', startTime: '23.05.10' });
    const full = parseEDF(buffer, 'SD/DATALOG/20240703/20240703_230510_BRP.edf');
    const head = parseEDFHeader(buffer);

    expect(head.header).toEqual(full.header);
    expect(head.recordingDate.getTime()).toBe(full.recordingDate.getTime());
    expect(head.recordingDate.getFullYear()).toBe(2024);
    expect(head.recordingDate.getMonth()).toBe(6);
    expect(head.recordingDate.getDate()).toBe(3);
    expect(head.recordingDate.getHours()).toBe(23);
    expect(head.recordingDate.getMinutes()).toBe(5);
  });

  it('needs only the header bytes, not the data records', () => {
    const buffer = buildSyntheticEDF({ numDataRecords: 100 });
    const headerOnly = buffer.slice(0, 512); // 256 + 1 signal * 256
    expect(parseEDFHeader(headerOnly).recordingDate.getTime()).toBe(
      parseEDF(buffer, 'x.edf').recordingDate.getTime()
    );
  });

  it('applies the two-digit year rule exactly like parseEDF (< 85 is 2000s, else 1900s)', () => {
    for (const [yy, year] of [['84', 2084], ['85', 1985], ['99', 1999], ['00', 2000], ['26', 2026]] as const) {
      const buffer = buildSyntheticEDF({ startDate: `15.06.${yy}` });
      expect(parseEDFHeader(buffer).recordingDate.getFullYear()).toBe(year);
      expect(parseEDF(buffer, 'x.edf').recordingDate.getFullYear()).toBe(year);
    }
  });

  it('rejects a malformed headerBytes field with the same error parseEDF raises', () => {
    const buffer = buildSyntheticEDF({ headerBytesOverride: 300 });
    let headErr: unknown;
    let fullErr: unknown;
    try { parseEDFHeader(buffer); } catch (e) { headErr = e; }
    try { parseEDF(buffer, 'x.edf'); } catch (e) { fullErr = e; }
    expect(headErr).toBeInstanceOf(EDFValidationError);
    expect(fullErr).toBeInstanceOf(EDFValidationError);
    expect((headErr as Error).message).toBe((fullErr as Error).message);
  });

  it('rejects a non-positive recordDuration like parseEDF', () => {
    const buffer = buildSyntheticEDF({ recordDuration: '0' });
    expect(() => parseEDFHeader(buffer)).toThrow(EDFValidationError);
    expect(() => parseEDF(buffer, 'x.edf')).toThrow(EDFValidationError);
  });

  it('rejects a file with no flow channel with the same error as parseEDF, so the worker can fail it up front', () => {
    const buffer = buildSyntheticEDF({ signalLabel: 'Temperature' });
    let headErr: unknown;
    let fullErr: unknown;
    try { parseEDFHeader(buffer); } catch (e) { headErr = e; }
    try { parseEDF(buffer, 'x.edf'); } catch (e) { fullErr = e; }
    expect((headErr as Error).message).toMatch(/No flow signal found/);
    expect((headErr as Error).message).toBe((fullErr as Error).message);
  });

  it('exposes the signal labels it read', () => {
    expect(parseEDFHeader(buildSyntheticEDF({ signalLabel: 'Flow.40ms' })).signalLabels).toEqual(['Flow.40ms']);
  });

  it('leaves sample-level rejections to parseEDF: a file with zero complete data records still yields a header', () => {
    const buffer = buildSyntheticEDF({ numDataRecords: 10, actualRecords: 0 });
    expect(() => parseEDFHeader(buffer)).not.toThrow();
    expect(() => parseEDF(buffer, 'x.edf')).toThrow(/zero complete data records/);
  });
});
