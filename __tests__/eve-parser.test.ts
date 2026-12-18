import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { parseEVE } from '@/lib/parsers/eve-parser';
import { filterEVEFiles } from '@/lib/parsers/night-grouper';

const FIXTURES_DIR = join(__dirname, 'fixtures/sd-card/DATALOG');

function readFixture(relativePath: string): ArrayBuffer {
  const buf = readFileSync(join(FIXTURES_DIR, relativePath));
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

/**
 * Build a minimal valid EDF+ Annotations buffer containing machine event TALs,
 * for the #1018 record-count-repair matrix. Follows the same TAL format as
 * buildCSLBuffer in csl-parser.test.ts.
 */
function buildEVEBuffer(
  events: { onset: number; duration: number | null | ''; label: string }[],
  options?: {
    numDataRecords?: number;
    recordDuration?: number;
    /** Write this raw string into the numDataRecords header field instead of the
     * true record count, for a header that lies about how many records the
     * buffer holds. */
    headerRecordsOverride?: string;
    /** Zero-filled bytes appended after the last complete record, to test that a
     * partial trailing record is ignored rather than counted. */
    extraTrailingBytes?: number;
    /** Which physical data record carries the annotation bytes (default: the
     * last record) — placing the event in the last record makes "recovering
     * extra records" observable: an under-recovered count would miss it. */
    eventRecordIndex?: number;
  }
): ArrayBuffer {
  const numDataRecords = options?.numDataRecords ?? 1;
  const recordDuration = options?.recordDuration ?? 3600;

  const annotParts: string[] = [`+0\x14\x14\x00`];
  for (const ev of events) {
    // duration null writes a TAL with no \x15duration field (#544)
    // duration '' writes an empty \x15 field (+onset\x15\x14label\x14)
    const dur = ev.duration === null ? '' : `\x15${ev.duration}`;
    annotParts.push(`+${ev.onset}${dur}\x14${ev.label}\x14\x00`);
  }
  const annotBytes = new TextEncoder().encode(annotParts.join(''));
  const paddedSize = Math.ceil(annotBytes.length / 2) * 2;

  const numSignals = 1;
  const headerBytes = 256 + numSignals * 256;
  const samplesPerRecord = paddedSize / 2;
  const dataSize = numDataRecords * paddedSize;
  const totalSize = headerBytes + dataSize + (options?.extraTrailingBytes ?? 0);

  const buf = new ArrayBuffer(totalSize);
  const view = new Uint8Array(buf);
  const encoder = new TextEncoder();

  function writeField(offset: number, value: string, length: number): void {
    view.set(encoder.encode(value.padEnd(length).slice(0, length)), offset);
  }

  writeField(0, '0', 8);
  writeField(168, '01.01.26', 8);
  writeField(176, '22.00.00', 8);
  writeField(184, String(headerBytes), 8);
  writeField(192, 'EDF+C', 44);
  writeField(236, options?.headerRecordsOverride ?? String(numDataRecords), 8);
  writeField(244, String(recordDuration), 8);
  writeField(252, String(numSignals), 4);

  const sigBase = 256;
  writeField(sigBase, 'EDF Annotations ', 16);
  writeField(sigBase + 216, String(samplesPerRecord), 8);

  const eventRecordIndex = options?.eventRecordIndex ?? numDataRecords - 1;
  view.set(annotBytes, headerBytes + eventRecordIndex * paddedSize);

  return buf;
}

describe('EVE Parser', () => {
  it('collects unmapped annotation labels for diagnostics without changing the events (#1087)', () => {
    const buffer = buildEVEBuffer([
      { onset: 10, duration: 12, label: 'Obstructive Apnea' },
      { onset: 40, duration: 5, label: 'Some New Event' },
    ]);
    const unknown = new Set<string>();
    const withCollector = parseEVE(buffer, unknown);
    expect(withCollector).toEqual(parseEVE(buffer));
    expect([...unknown]).toEqual(['Some New Event']);
  });

  describe('parseEVE — Obstructive Apnea fixture', () => {
    it('extracts Obstructive Apnea events with correct onset and duration', () => {
      const buffer = readFixture('20260111/20260111_210642_EVE.edf');
      const events = parseEVE(buffer);

      expect(events.length).toBe(4);

      for (const event of events) {
        expect(event.type).toBe('obstructive-apnea');
        expect(event.rawLabel).toBe('Obstructive Apnea');
        expect(event.onsetSec).toBeGreaterThan(0);
        expect(event.durationSec).toBeGreaterThan(0);
      }
    });

    it('returns events sorted by onset', () => {
      const buffer = readFixture('20260111/20260111_210642_EVE.edf');
      const events = parseEVE(buffer);

      for (let i = 1; i < events.length; i++) {
        expect(events[i]!.onsetSec).toBeGreaterThanOrEqual(events[i - 1]!.onsetSec);
      }
    });

    it('has expected onset values from hexdump analysis', () => {
      const buffer = readFixture('20260111/20260111_210642_EVE.edf');
      const events = parseEVE(buffer);

      // From hexdump: +11954, +22791, +26424, +29628
      expect(events[0]!.onsetSec).toBe(11954);
      expect(events[1]!.onsetSec).toBe(22791);
      expect(events[2]!.onsetSec).toBe(26424);
      expect(events[3]!.onsetSec).toBe(29628);
    });

    it('has expected duration values', () => {
      const buffer = readFixture('20260111/20260111_210642_EVE.edf');
      const events = parseEVE(buffer);

      // From hexdump: 10, 13, 11, 14
      expect(events[0]!.durationSec).toBe(10);
      expect(events[1]!.durationSec).toBe(13);
      expect(events[2]!.durationSec).toBe(11);
      expect(events[3]!.durationSec).toBe(14);
    });
  });

  describe('parseEVE — Unclassified Apnea fixture', () => {
    it('normalises generic "Apnea" label to unclassified-apnea', () => {
      const buffer = readFixture('20260309/20260310_000154_EVE.edf');
      const events = parseEVE(buffer);

      expect(events.length).toBeGreaterThan(0);

      for (const event of events) {
        expect(event.type).toBe('unclassified-apnea');
        expect(event.rawLabel).toBe('Apnea');
      }
    });

    it('has expected onset values from hexdump analysis', () => {
      const buffer = readFixture('20260309/20260310_000154_EVE.edf');
      const events = parseEVE(buffer);

      // From hexdump: first events at +3960, +7831, +10183, +11860, ...
      expect(events[0]!.onsetSec).toBe(3960);
      expect(events[1]!.onsetSec).toBe(7831);
      expect(events[2]!.onsetSec).toBe(10183);
    });
  });

  describe('parseEVE — Recording starts annotation', () => {
    it('skips "Recording starts" annotation', () => {
      // Both fixtures have a "Recording starts" annotation — it should be excluded
      const buffer = readFixture('20260111/20260111_210642_EVE.edf');
      const events = parseEVE(buffer);

      for (const event of events) {
        expect(event.rawLabel).not.toBe('Recording starts');
      }
    });
  });

  describe('parseEVE — error resilience', () => {
    it('returns empty array for truncated buffer', () => {
      const events = parseEVE(new ArrayBuffer(10));
      expect(events).toEqual([]);
    });

    it('returns empty array for empty buffer', () => {
      const events = parseEVE(new ArrayBuffer(0));
      expect(events).toEqual([]);
    });

    it('returns empty array for buffer with valid header but no annotations signal', () => {
      // Create a minimal EDF header with no EDF Annotations signal
      const buf = new ArrayBuffer(768);
      const view = new Uint8Array(buf);
      const encoder = new TextEncoder();
      // version
      view.set(encoder.encode('0       '), 0);
      // numSignals = 1
      view.set(encoder.encode('1   '), 252);
      // signal label = "SomeOther"
      view.set(encoder.encode('SomeOther       '), 256);
      // headerBytes
      view.set(encoder.encode('512     '), 184);
      // numDataRecords
      view.set(encoder.encode('0       '), 236);
      // recordDuration
      view.set(encoder.encode('0.00    '), 244);

      const events = parseEVE(buf);
      expect(events).toEqual([]);
    });
  });

  describe('parseEVE — unknown labels', () => {
    it('skips events with unrecognised annotation labels', () => {
      // All fixtures should only return recognised event types
      const buffer = readFixture('20260309/20260310_000154_EVE.edf');
      const events = parseEVE(buffer);

      const validTypes = ['obstructive-apnea', 'central-apnea', 'hypopnea', 'unclassified-apnea'];
      for (const event of events) {
        expect(validTypes).toContain(event.type);
      }
    });
  });

  describe('parseEVE: duration-less annotations (#544)', () => {
    it('counts a hypopnea with no duration field, with an unknown (null) duration', () => {
      const events = parseEVE(
        buildEVEBuffer([
          { onset: 120, duration: 15, label: 'Obstructive Apnea' },
          { onset: 300, duration: null, label: 'Hypopnea' },
          { onset: 600, duration: null, label: 'Central Apnea' },
        ])
      );
      expect(events.map((e) => e.type)).toEqual(['obstructive-apnea', 'hypopnea', 'central-apnea']);
      expect(events[1]).toMatchObject({ onsetSec: 300, durationSec: null, rawLabel: 'Hypopnea' });
      expect(events[2]!.durationSec).toBeNull();
      expect(events[0]!.durationSec).toBe(15);
    });

    it('keeps an event whose duration field is present but empty, with a null duration', () => {
      const events = parseEVE(buildEVEBuffer([{ onset: 400, duration: '', label: 'Hypopnea' }]));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: 'hypopnea', onsetSec: 400, durationSec: null });
    });

    it('still skips the timekeeping TAL, which has no duration and no label', () => {
      const events = parseEVE(buildEVEBuffer([{ onset: 50, duration: null, label: 'Hypopnea' }]));
      expect(events).toHaveLength(1);
      expect(events[0]!.onsetSec).toBe(50);
    });
  });

  describe('parseEVE — #1018 record-count repair', () => {
    const actualRecords = 20;
    // The event lives in the LAST physical record, so an under-recovered
    // count would miss it entirely — a direct probe of the derived count.
    const lastRecordEvent = [{ onset: 100, duration: 10, label: 'Obstructive Apnea' }];

    it('recovers the event when the header says -1 (unknown)', () => {
      const events = parseEVE(buildEVEBuffer(lastRecordEvent, {
        numDataRecords: actualRecords,
        headerRecordsOverride: '-1',
      }));
      expect(events).toHaveLength(1);
      expect(events[0]!.type).toBe('obstructive-apnea');
    });

    it('recovers the event when the header says 0', () => {
      const events = parseEVE(buildEVEBuffer(lastRecordEvent, {
        numDataRecords: actualRecords,
        headerRecordsOverride: '0',
      }));
      expect(events).toHaveLength(1);
    });

    it('treats a non-numeric header value as unknown and derives from file size', () => {
      const events = parseEVE(buildEVEBuffer(lastRecordEvent, {
        numDataRecords: actualRecords,
        headerRecordsOverride: 'abcdefgh',
      }));
      expect(events).toHaveLength(1);
    });

    it('recovers extra records when the header undercounts by a whole-record surplus', () => {
      const events = parseEVE(buildEVEBuffer(lastRecordEvent, {
        numDataRecords: actualRecords,
        headerRecordsOverride: '5',
      }));
      expect(events).toHaveLength(1);
    });

    it('ignores a partial trailing record beyond the last whole record', () => {
      const events = parseEVE(buildEVEBuffer(lastRecordEvent, {
        numDataRecords: actualRecords,
        headerRecordsOverride: '-1',
        extraTrailingBytes: 1,
      }));
      // The event is still in the last WHOLE record, unaffected by the
      // ignored partial trailing bytes.
      expect(events).toHaveLength(1);
    });

    it('leaves an over-declared header on the existing truncation path (unchanged)', () => {
      // Buffer only physically holds `actualRecords`; header claims far more.
      // The existing annotEnd > buffer.byteLength guard still stops the loop
      // safely once past the last real record.
      const events = parseEVE(buildEVEBuffer(lastRecordEvent, {
        numDataRecords: actualRecords,
        headerRecordsOverride: String(actualRecords + 50),
      }));
      expect(events).toHaveLength(1);
    });
  });
});

describe('filterEVEFiles', () => {
  it('matches _EVE.edf files', () => {
    const files = [
      { name: '20260111_210642_EVE.edf', path: 'DATALOG/20260111/20260111_210642_EVE.edf', size: 1000 },
      { name: '20260111_210642_BRP.edf', path: 'DATALOG/20260111/20260111_210642_BRP.edf', size: 500000 },
      { name: 'STR.edf', path: 'STR.edf', size: 10000 },
    ];

    const result = filterEVEFiles(files);
    expect(result).toHaveLength(1);
    expect(result[0]!.name).toBe('20260111_210642_EVE.edf');
  });

  it('matches case-insensitively', () => {
    const files = [
      { name: '20260111_210642_eve.edf', path: 'test/20260111_210642_eve.edf', size: 500 },
      { name: '20260111_210642_EVE.EDF', path: 'test/20260111_210642_EVE.EDF', size: 500 },
    ];

    const result = filterEVEFiles(files);
    expect(result).toHaveLength(2);
  });

  it('returns empty array when no EVE files', () => {
    const files = [
      { name: 'BRP.edf', path: 'test/BRP.edf', size: 500000 },
      { name: 'STR.edf', path: 'test/STR.edf', size: 10000 },
    ];

    const result = filterEVEFiles(files);
    expect(result).toHaveLength(0);
  });

  it('does not match partial EVE in filename', () => {
    const files = [
      { name: 'EVELYN.edf', path: 'test/EVELYN.edf', size: 500 },
      { name: 'PREVENT_EVE.edf', path: 'test/PREVENT_EVE.edf', size: 500 },
    ];

    // PREVENT_EVE.edf ends with EVE.edf so it should match
    // EVELYN.edf does not end with EVE.edf
    const result = filterEVEFiles(files);
    expect(result).toHaveLength(1);
    expect(result[0]!.name).toBe('PREVENT_EVE.edf');
  });
});
