import { describe, it, expect, afterEach } from 'vitest';
import { parseFpFiles, fpSessionNightDate } from '@/lib/parsers/fp-parser';
import { buildSyntheticEDF } from './edf-header-fixture';

// ── Synthetic ICON FLW*.FPH fixture builder ──────────────────────────
// No bytes/values from a real F&P card — every value here is invented
// purely to exercise the parser's decode logic (#2490). SleepStyle cases
// below reuse the shared __tests__/edf-header-fixture.ts builder (single
// Flow signal) or the local multi-signal buildFpSleepStyleEdf below when a
// case needs Pressure/Leak channels too, since SleepStyle is a stock EDF
// file (edf-parser.ts), not a new format.

const FLW_HEADER_BYTES = 0x200;
const FLW_SAMPLES_PER_BLOCK = 50;
// 50 x int16 flow + uint16 mask pressure + int8 offset = 103 data bytes per
// block. The 2-byte separator (0xffff continue / 0x7fff end) sits AFTER
// this data, matching lib/parsers/fp-parser.ts's FLW_DATA_BLOCK_BYTES.
const FLW_DATA_BLOCK_BYTES = FLW_SAMPLES_PER_BLOCK * 2 + 2 + 1; // 103
const FLW_SKIP_MARKER = 0xffff;
const FLW_END_MARKER = 0x7fff;

interface IconTimestamp {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** Inverse of fp-parser.ts's decodeIconTimestamp — packs the same bitfields. */
function encodeIconTimestamp(t: IconTimestamp): number {
  const raw =
    (t.day & 0x1f) |
    ((t.month & 0x0f) << 5) |
    (((t.year - 2000) & 0x3f) << 9) |
    ((t.second & 0x3f) << 15) |
    ((t.minute & 0x3f) << 21) |
    ((t.hour & 0x1f) << 27);
  return raw >>> 0;
}

function buildIconFlwFile(opts: {
  serial?: string;
  timestamp: IconTimestamp;
  blocks: number;
  amplitude?: number;
  /** Default true: writes a real 0xffff continue-separator after every
   *  block (including the last), then a standalone 0x7fff terminator. */
  terminate?: boolean;
  /** The last block's own separator IS the 0x7fff end marker — no
   *  standalone terminator follows it (#2490 finding 7). */
  endAtSeparator?: boolean;
  /** A short, non-marker tail shorter than one full data block — used for
   *  the malformed-short-block case instead of full blocks. */
  trailingBytes?: number;
  /** Mutate the raw (pre-scale) int16 samples before they are written, e.g.
   *  to force a legitimate sample onto a marker-colliding value (#2490
   *  finding 2). Indexed 0..blocks*50-1. */
  mutateRaw?: (raw: Int16Array) => void;
}): ArrayBuffer {
  const terminate = opts.terminate ?? true;
  const endAtSeparator = opts.endAtSeparator ?? false;
  const trailing = opts.trailingBytes ?? 0;
  const perBlockBytes = FLW_DATA_BLOCK_BYTES + 2; // data + its own separator
  const dataBytes = opts.blocks * perBlockBytes + trailing + (terminate && !endAtSeparator ? 2 : 0);
  const buf = new ArrayBuffer(FLW_HEADER_BYTES + 4 + dataBytes);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  const header = `H1 1 FNAME ${opts.serial ?? '123456'} ICON T`;
  bytes.set(new TextEncoder().encode(header), 0); // rest of the 0x200 header is left zero

  view.setUint32(FLW_HEADER_BYTES, encodeIconTimestamp(opts.timestamp), true);

  const totalSamples = opts.blocks * FLW_SAMPLES_PER_BLOCK;
  const raw = new Int16Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    const value = (opts.amplitude ?? 20) * Math.sin((2 * Math.PI * i) / 100);
    raw[i] = Math.round(value * 100);
  }
  opts.mutateRaw?.(raw);

  let offset = FLW_HEADER_BYTES + 4;
  for (let b = 0; b < opts.blocks; b++) {
    for (let i = 0; i < FLW_SAMPLES_PER_BLOCK; i++) {
      view.setInt16(offset + i * 2, raw[b * FLW_SAMPLES_PER_BLOCK + i]!, true);
    }
    view.setUint16(offset + 100, 0, true); // mask pressure — unused by the parser
    view.setInt8(offset + 102, 0); // signed offset byte
    offset += FLW_DATA_BLOCK_BYTES;

    const isLastBlock = b === opts.blocks - 1;
    if (isLastBlock && endAtSeparator) {
      if (terminate) {
        view.setUint16(offset, FLW_END_MARKER, true);
        offset += 2;
      }
      // else: this block's own separator is left unwritten too, producing a
      // file truncated mid-separator.
    } else {
      view.setUint16(offset, FLW_SKIP_MARKER, true);
      offset += 2;
    }
  }
  if (trailing > 0) {
    // A short, non-marker tail: too small to hold a full block and not
    // 0x7fff/0xffff.
    view.setUint16(offset, 0x1234, true);
    offset += trailing;
  }
  if (terminate && !endAtSeparator) {
    view.setUint16(offset, FLW_END_MARKER, true);
  }
  return buf;
}

const ICON_PATH = 'FPHCARE/ICON/123456/FLW0001.FPH';

/** recordingId whose 7th whitespace token is the SleepStyle serial (#2490 fact). */
function sleepStyleRecordingId(serial: string): string {
  return `A B C D E F ${serial}`;
}

// ── Local multi-signal EDF builder for SleepStyle Flow+Pressure+Leak cases
// (findings 3, 4, 5b) — edf-header-fixture.ts's buildSyntheticEDF only
// supports one signal, so a purpose-built builder lives here instead of
// widening that shared, otherwise-simple fixture for every other caller.
interface EdfSignalSpec {
  label: string;
  dim: string;
  pmin: number;
  pmax: number;
  dmin: number;
  dmax: number;
  n: number; // samples per record
  data: number[]; // physical values, length = numRecords * n
}

function buildFpSleepStyleEdf(opts: {
  startDate: string; // dd.MM.yy
  startTime: string; // hh.mm.ss
  numRecords: number;
  signals: EdfSignalSpec[];
  recordingId?: string;
}): ArrayBuffer {
  const { numRecords, signals } = opts;
  const ns = signals.length;
  const headerBytes = 256 + ns * 256;
  const recordSamples = signals.reduce((sum, s) => sum + s.n, 0);
  const buf = new ArrayBuffer(headerBytes + numRecords * recordSamples * 2);
  const u = new Uint8Array(buf);
  const v = new DataView(buf);
  const w = (off: number, len: number, s: string) => {
    const t = s.padEnd(len, ' ').slice(0, len);
    for (let i = 0; i < len; i++) u[off + i] = t.charCodeAt(i);
  };

  w(0, 8, '0');
  w(8, 80, 'X');
  w(88, 80, opts.recordingId ?? '');
  w(168, 8, opts.startDate);
  w(176, 8, opts.startTime);
  w(184, 8, String(headerBytes));
  w(192, 44, '');
  w(236, 8, String(numRecords));
  w(244, 8, '1');
  w(252, 4, String(ns));

  const base = 256;
  signals.forEach((g, i) => {
    w(base + i * 16, 16, g.label);
    w(base + ns * 16 + i * 80, 80, '');
    w(base + ns * 96 + i * 8, 8, g.dim);
    w(base + ns * 104 + i * 8, 8, String(g.pmin));
    w(base + ns * 112 + i * 8, 8, String(g.pmax));
    w(base + ns * 120 + i * 8, 8, String(g.dmin));
    w(base + ns * 128 + i * 8, 8, String(g.dmax));
    w(base + ns * 136 + i * 80, 80, '');
    w(base + ns * 216 + i * 8, 8, String(g.n));
    w(base + ns * 224 + i * 32, 32, '');
  });

  let p = headerBytes;
  for (let r = 0; r < numRecords; r++) {
    for (const g of signals) {
      for (let k = 0; k < g.n; k++) {
        const phys = g.data[r * g.n + k]!;
        const dig = Math.round(((phys - g.pmin) / (g.pmax - g.pmin)) * (g.dmax - g.dmin) + g.dmin);
        v.setInt16(p, dig, true);
        p += 2;
      }
    }
  }
  return buf;
}

/** Breathing-shaped Flow, optionally biased by a constant leak (finding 3). */
function breathingFlow(nSamples: number, hz: number, amplitude = 20, leakBias = 0): number[] {
  const out: number[] = [];
  for (let i = 0; i < nSamples; i++) {
    out.push(amplitude * Math.sin((2 * Math.PI * i) / hz) + leakBias);
  }
  return out;
}

describe('parseFpFiles — ICON', () => {
  it('parses a single ICON FLW session (20 Hz, fixed rate)', () => {
    const buffer = buildIconFlwFile({
      serial: '778899',
      timestamp: { year: 2026, month: 1, day: 5, hour: 22, minute: 0, second: 0 },
      blocks: 20, // 1000 samples = 50s at 20 Hz, well above the min-length gate
    });

    const { sessions, device, warnings } = parseFpFiles([{ buffer, path: ICON_PATH }]);

    expect(warnings).toEqual([]);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.deviceType).toBe('fisherpaykel');
    expect(sessions[0]!.deviceModel).toBe('Fisher & Paykel ICON');
    expect(sessions[0]!.samplingRate).toBe(20);
    expect(sessions[0]!.flowData.length).toBe(1000);
    expect(sessions[0]!.durationSeconds).toBe(50);
    expect(sessions[0]!.pressureData).toBeNull(); // mask pressure never surfaced, see fp-parser.ts
    expect(sessions[0]!.recordingDate.getFullYear()).toBe(2026);
    expect(sessions[0]!.recordingDate.getMonth()).toBe(0);
    expect(sessions[0]!.recordingDate.getDate()).toBe(5);
    expect(sessions[0]!.recordingDate.getHours()).toBe(22);

    expect(device.family).toBe('icon');
    expect(device.model).toBe('Fisher & Paykel ICON');
    expect(device.untestedModel).toBe(true);
    expect(device.serial).toBe('778899');
  });

  it('decodes a legitimate -0.01 sample sitting at a block boundary without desyncing the file (finding 2)', () => {
    const buffer = buildIconFlwFile({
      timestamp: { year: 2026, month: 1, day: 5, hour: 22, minute: 0, second: 0 },
      blocks: 5, // 250 samples, above the 200-sample min-length gate at 20 Hz
      mutateRaw: (raw) => {
        // Block 1's first sample (raw index 50) is exactly -1, i.e. 0xffff
        // as int16 — the OLD implementation checked for the skip marker at
        // the START of each 105-byte stride and would misread this as
        // "skip a block", desyncing every block after it.
        raw[FLW_SAMPLES_PER_BLOCK] = -1;
      },
    });

    const { sessions, warnings } = parseFpFiles([{ buffer, path: ICON_PATH }]);

    expect(warnings).toEqual([]);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.flowData.length).toBe(250); // all 5 blocks decoded, nothing lost
    expect(sessions[0]!.flowData[FLW_SAMPLES_PER_BLOCK]).toBeCloseTo(-0.01, 5);
  });

  it('does not raise a false terminator warning when 0x7fff is the last block\'s own separator (finding 7)', () => {
    const buffer = buildIconFlwFile({
      timestamp: { year: 2026, month: 1, day: 5, hour: 22, minute: 0, second: 0 },
      blocks: 10, // 500 samples, above the min-length gate
      endAtSeparator: true,
    });

    const { sessions, warnings } = parseFpFiles([{ buffer, path: ICON_PATH }]);

    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.flowData.length).toBe(500);
    expect(warnings).toEqual([]);
  });

  it('stops at a 0x7fff end marker even when stale trailing bytes remain after it (round 2 finding: trailing bytes)', () => {
    // Default terminate/endAtSeparator: the last block's own separator is the
    // routine 0xffff continue marker, followed by a standalone 0x7fff
    // terminator — the exact "closing 0xffff then 0x7fff" shape called out
    // in review. 206 stale bytes (not a marker, not a full block) are
    // appended after the true terminator, simulating leftover card padding.
    const base = buildIconFlwFile({
      timestamp: { year: 2026, month: 1, day: 5, hour: 22, minute: 0, second: 0 },
      blocks: 10, // 500 samples, above the min-length gate
    });
    const stale = 206;
    const padded = new ArrayBuffer(base.byteLength + stale);
    new Uint8Array(padded).set(new Uint8Array(base), 0);
    // Left as zero: neither FLW_SKIP_MARKER (0xffff) nor FLW_END_MARKER
    // (0x7fff), so the old implementation would read these as a fresh 103-byte
    // data block plus a bogus separator, producing 20050-style extra samples
    // and a false "unexpected block-separator" warning.

    const { sessions, warnings } = parseFpFiles([{ buffer: padded, path: ICON_PATH }]);

    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.flowData.length).toBe(500); // not 500 + extra stray samples
    expect(warnings).toEqual([]);
  });

  it('warns instead of silently returning nothing when the file ends at the very first block boundary (round 2 finding: 0-sample warning)', () => {
    // A genuine first flow sample of exactly 32767 (0x7fff) at block 0's own
    // boundary is read as the end marker before any block is decoded — the
    // same known limitation OSCAR's icon_loader.cpp itself has at that same
    // boundary (round 2 PR body note). blocks: 0 simulates that: header +
    // timestamp immediately followed by the 0x7fff terminator, zero blocks
    // read.
    const buffer = buildIconFlwFile({
      timestamp: { year: 2026, month: 1, day: 5, hour: 22, minute: 0, second: 0 },
      blocks: 0,
    });

    const { sessions, warnings } = parseFpFiles([{ buffer, path: ICON_PATH }]);

    expect(sessions).toHaveLength(0);
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings.some((w) => w.includes('Fisher & Paykel FLW file'))).toBe(true);
  });
});

describe('parseFpFiles — SleepStyle', () => {
  it('parses a single SleepStyle REALTIME/HRD*.EDF session via the shared EDF reader', () => {
    const buffer = buildSyntheticEDF({
      startDate: '05.01.26',
      startTime: '22.00.00',
      numDataRecords: 20,
      samplesPerRecord: 25, // 500 samples at 25 Hz, above the min-length gate
      recordingId: sleepStyleRecordingId('SS998877'),
    });

    const { sessions, device, warnings } = parseFpFiles([
      { buffer, path: 'FPHCARE/ICON/998877/REALTIME/HRD0001.EDF' },
    ]);

    expect(warnings).toEqual([]);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.deviceModel).toBe('Fisher & Paykel SleepStyle');
    expect(sessions[0]!.samplingRate).toBe(25); // real per-file EDF rate, never hardcoded
    expect(sessions[0]!.flowData.length).toBe(500);

    expect(device.family).toBe('sleepstyle');
    expect(device.model).toBe('Fisher & Paykel SleepStyle');
    expect(device.serial).toBe('SS998877');
  });

  // The original "finding 3" test here built its fixture directly in
  // PHYSICAL units (Flow already carrying a constant leak bias, Leak given
  // as a plain physical constant) and asserted the corrected mean lands near
  // zero. That fixture cannot distinguish a correct raw-domain, +500,
  // offset-forced-to-0 correction from a naive physical-units subtraction —
  // both land near zero on a symmetric, zero-offset bias like that one, which
  // is exactly how the round 2 review found the physical-units bug hiding
  // behind a passing test. Replaced below by a fixture built the way OSCAR
  // itself reads it (raw digital domain, explicit +500), which the old
  // fixture could not express.
  it('replicates OSCAR\'s RAW-domain leak correction (flow_raw - leak_raw + 500), not a physical-units subtraction (round 2 finding: SleepStyle leak)', () => {
    // Fixture built entirely in the RAW digital domain the way OSCAR itself
    // reads it, per review: gain 0.1 on BOTH channels (symmetric headers, so
    // each channel's own physical-units formula happens to carry no extra
    // additive offset either — dig=-10000..10000 maps to phys=-1000..1000,
    // i.e. phys = dig * 0.1 exactly). flow_raw = breath_raw + leak_raw - 500,
    // matching sleepstyle_loader.cpp's own flow_raw -= (leak_raw - 500).
    const secs = 40;
    const flowHz = 25;
    const nSamples = secs * flowHz;
    const gain = 0.1;
    const leakRawConst = 800; // -> 80 L/min physical leak bias at gain 0.1

    const breathRaw = (i: number) => 200 * Math.sin((2 * Math.PI * i) / flowHz); // -> 20 L/min amplitude
    const flowPhysical: number[] = [];
    for (let i = 0; i < nSamples; i++) {
      const flowRaw = breathRaw(i) + leakRawConst - 500;
      flowPhysical.push(flowRaw * gain); // symmetric header: phys = raw * gain exactly
    }
    const leakPhysical = new Array(secs).fill(leakRawConst * gain); // 1 sample/record, same as finding-3 fixture

    const buffer = buildFpSleepStyleEdf({
      startDate: '05.01.26',
      startTime: '22.00.00',
      numRecords: secs,
      recordingId: sleepStyleRecordingId('SS998877'),
      signals: [
        // Symmetric digital/physical range on BOTH channels -> gain 0.1, no
        // separate additive offset baked into either channel's own formula.
        { label: 'Flow', dim: 'L/min', pmin: -1000, pmax: 1000, dmin: -10000, dmax: 10000, n: flowHz, data: flowPhysical },
        { label: 'Leak', dim: 'L/min', pmin: -1000, pmax: 1000, dmin: -10000, dmax: 10000, n: 1, data: leakPhysical },
      ],
    });

    const { sessions, warnings } = parseFpFiles([
      { buffer, path: 'FPHCARE/ICON/998877/REALTIME/HRD0001.EDF' },
    ]);

    expect(sessions).toHaveLength(1);
    const s = sessions[0]!;
    expect(s.flowData.length).toBe(nSamples);

    let mean = 0;
    for (const x of s.flowData) mean += x;
    mean /= s.flowData.length;
    // A physical-units-only subtraction (flowPhysical - leakPhysical) drops
    // the raw-domain +500 correction entirely: mean lands near
    // -500*gain = -50 L/min. The fixed raw-domain correction cancels the
    // leak back to the zero-mean breath signal.
    expect(Math.abs(mean)).toBeLessThan(1);
    expect(Math.abs(mean - -50)).toBeGreaterThan(30); // clearly not the old broken -50 L/min bias

    // Breath detection finds breaths: the corrected waveform still crosses
    // zero repeatedly (a flat/offset signal, like the old -50 L/min bias
    // pushed nearly all samples negative, would not).
    let crossings = 0;
    for (let i = 1; i < s.flowData.length; i++) {
      if ((s.flowData[i - 1]! < 0) !== (s.flowData[i]! < 0)) crossings++;
    }
    const expectedBreaths = nSamples / flowHz; // one sine cycle per second here
    expect(crossings).toBeGreaterThanOrEqual(expectedBreaths); // >= 1 crossing per cycle

    expect(warnings.some((w) => w.includes('not an integer ratio'))).toBe(false);
  });

  it('applies the same L/s -> L/min x60 unit factor parseEDF applies, so a Leak channel does not shrink an L/s flow to 1/60th scale (round 2 finding: units)', () => {
    // Flow declared in L/s, unipolar symmetric-offset header (dmin=0/pmin=0)
    // so the raw-domain correction's forced-zero offset matches parseEDF's
    // own offset exactly and the two pipelines are directly comparable
    // sample-for-sample. Leak is given a raw digital constant of exactly 500
    // (the OSCAR correction's own +500 constant), i.e. zero leak bias, so the
    // corrected flow should equal the same file's flow with no Leak channel
    // at all -- both scaled to L/min by the same x60 factor.
    const secs = 40;
    const flowHz = 25;
    const nSamples = secs * flowHz;
    const flowPhysical: number[] = [];
    for (let i = 0; i < nSamples; i++) {
      flowPhysical.push(0.5 * Math.sin((2 * Math.PI * i) / flowHz)); // L/s, peak 0.5
    }
    const flowSignal: EdfSignalSpec = {
      label: 'Flow',
      dim: 'L/s',
      pmin: 0,
      pmax: 3.2767,
      dmin: 0,
      dmax: 32767,
      n: flowHz,
      data: flowPhysical,
    };
    // dig = ((phys - -1)/2)*2000 + -1000 = 500 when phys = 0.5.
    const leakPhysical = new Array(secs).fill(0.5);
    const leakSignal: EdfSignalSpec = {
      label: 'Leak',
      dim: 'L/min',
      pmin: -1,
      pmax: 1,
      dmin: -1000,
      dmax: 1000,
      n: 1,
      data: leakPhysical,
    };

    const bufferNoLeak = buildFpSleepStyleEdf({
      startDate: '05.01.26',
      startTime: '22.00.00',
      numRecords: secs,
      recordingId: sleepStyleRecordingId('SS998877'),
      signals: [flowSignal],
    });
    const bufferWithLeak = buildFpSleepStyleEdf({
      startDate: '05.01.26',
      startTime: '22.00.00',
      numRecords: secs,
      recordingId: sleepStyleRecordingId('SS998877'),
      signals: [flowSignal, leakSignal],
    });

    const { sessions: sessionsNoLeak } = parseFpFiles([
      { buffer: bufferNoLeak, path: 'FPHCARE/ICON/998877/REALTIME/HRD0001.EDF' },
    ]);
    const { sessions: sessionsWithLeak, warnings: warningsWithLeak } = parseFpFiles([
      { buffer: bufferWithLeak, path: 'FPHCARE/ICON/998877/REALTIME/HRD0002.EDF' },
    ]);

    expect(sessionsNoLeak).toHaveLength(1);
    expect(sessionsWithLeak).toHaveLength(1);
    expect(warningsWithLeak.some((w) => w.includes('not an integer ratio'))).toBe(false);

    const flowNoLeak = sessionsNoLeak[0]!.flowData;
    const flowWithLeak = sessionsWithLeak[0]!.flowData;
    expect(flowWithLeak.length).toBe(flowNoLeak.length);

    // Same scale: the zero-bias leak-corrected flow matches the no-leak
    // flow sample-for-sample (both x60'd to L/min). Before the fix, the
    // leak-corrected path skipped the x60 factor and every value here would
    // be 1/60th of flowNoLeak (e.g. peak ~0.5 instead of ~30).
    for (let i = 0; i < flowNoLeak.length; i++) {
      expect(flowWithLeak[i]!).toBeCloseTo(flowNoLeak[i]!, 3);
    }

    let peakNoLeak = 0;
    for (const x of flowNoLeak) peakNoLeak = Math.max(peakNoLeak, Math.abs(x));
    expect(peakNoLeak).toBeGreaterThan(20); // ~30 L/min scale, not ~0.5
  });

  it('drops pressureData to null when its sample count does not match flow (finding 4)', () => {
    const secs = 60;
    const flowHz = 25;
    const buffer = buildFpSleepStyleEdf({
      startDate: '05.01.26',
      startTime: '22.00.00',
      numRecords: secs,
      recordingId: sleepStyleRecordingId('SS998877'),
      signals: [
        {
          label: 'Flow',
          dim: 'L/min',
          pmin: -200,
          pmax: 200,
          dmin: -32768,
          dmax: 32767,
          n: flowHz,
          data: breathingFlow(secs * flowHz, flowHz),
        },
        // 1 sample/record vs Flow's 25/record — same coarse mismatch OSCAR
        // reports for F&P's Pressure channel.
        { label: 'Pressure', dim: 'cmH2O', pmin: 0, pmax: 40, dmin: 0, dmax: 4000, n: 1, data: new Array(secs).fill(10) },
      ],
    });

    const { sessions, warnings } = parseFpFiles([
      { buffer, path: 'FPHCARE/ICON/998877/REALTIME/HRD0001.EDF' },
    ]);

    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.pressureData).toBeNull();
    expect(warnings.some((w) => w.includes('pressure sample count') && w.includes('excluded'))).toBe(true);
  });
});

describe('parseFpFiles — session identity, night bucketing, same-timestamp merge', () => {
  it('buckets sessions into the right noon-cutoff nights and keeps only the longest of two same-timestamp files (round 2 finding: same-start merge)', () => {
    const nightA1 = buildIconFlwFile({
      timestamp: { year: 2026, month: 1, day: 5, hour: 22, minute: 0, second: 0 }, // -> night 2026-01-05
      blocks: 20,
    });
    const nightA2 = buildIconFlwFile({
      timestamp: { year: 2026, month: 1, day: 6, hour: 1, minute: 30, second: 0 }, // pre-noon -> night 2026-01-05
      blocks: 20,
    });
    const sameTimestamp = { year: 2026, month: 1, day: 7, hour: 23, minute: 0, second: 0 }; // -> night 2026-01-07
    // Same start timestamp, genuinely different recordings (different
    // amplitude AND different length) — e.g. a full file plus an older
    // partial copy. The old code concatenated these end-to-end into a wrong
    // combined duration; the fix must keep only the longer one and warn,
    // never sum them.
    const nightB1 = buildIconFlwFile({ timestamp: sameTimestamp, blocks: 20, amplitude: 20 }); // longer -> kept
    const nightB2 = buildIconFlwFile({ timestamp: sameTimestamp, blocks: 15, amplitude: 25 }); // shorter -> dropped

    const { sessions, warnings } = parseFpFiles([
      { buffer: nightA1, path: ICON_PATH },
      { buffer: nightA2, path: ICON_PATH },
      { buffer: nightB1, path: ICON_PATH },
      { buffer: nightB2, path: ICON_PATH },
    ]);

    // nightB1 + nightB2 share one exact timestamp; only the longer survives,
    // so 4 input files produce 3 sessions.
    expect(sessions).toHaveLength(3);

    const byNight = new Map<string, number>();
    for (const s of sessions) {
      const night = fpSessionNightDate(s.recordingDate);
      byNight.set(night, (byNight.get(night) ?? 0) + 1);
    }
    expect(byNight.get('2026-01-05')).toBe(2);
    expect(byNight.get('2026-01-07')).toBe(1);

    const keptSession = sessions.find((s) => fpSessionNightDate(s.recordingDate) === '2026-01-07')!;
    // The kept session is nightB1 (20 blocks = 1000 samples), unmodified —
    // never the naive concatenation of both (which would be 1750 samples).
    expect(keptSession.flowData.length).toBe(1000);
    expect(keptSession.durationSeconds).toBe(50);
    expect(warnings.some((w) => w.toLowerCase().includes('same start') || w.toLowerCase().includes('longest'))).toBe(true);
  });

  it('keeps only the longest session for a full file plus an older partial copy sharing one start timestamp (round 2 finding: same-start merge)', () => {
    const start = { d: '28.09.26', t: '23.00.00' };
    const flowHz = 25;
    const fullSecs = 3600; // a real full-length night
    const partialSecs = 1800; // an older, shorter partial copy of the same night
    const full = buildFpSleepStyleEdf({
      startDate: start.d,
      startTime: start.t,
      numRecords: fullSecs,
      recordingId: sleepStyleRecordingId('SS998877'),
      signals: [
        { label: 'Flow', dim: 'L/min', pmin: -200, pmax: 200, dmin: -32768, dmax: 32767, n: flowHz, data: breathingFlow(fullSecs * flowHz, flowHz) },
      ],
    });
    const partial = buildFpSleepStyleEdf({
      startDate: start.d,
      startTime: start.t,
      numRecords: partialSecs,
      recordingId: sleepStyleRecordingId('SS998877'),
      signals: [
        { label: 'Flow', dim: 'L/min', pmin: -200, pmax: 200, dmin: -32768, dmax: 32767, n: flowHz, data: breathingFlow(partialSecs * flowHz, flowHz) },
      ],
    });

    const { sessions, warnings } = parseFpFiles([
      { buffer: full, path: 'FPHCARE/ICON/998877/REALTIME/HRD0001.EDF' },
      { buffer: partial, path: 'FPHCARE/ICON/998877/REALTIME/HRD0002.EDF' },
    ]);

    expect(sessions).toHaveLength(1);
    // Real duration is 3600s. The old bug summed the two into 5400s; the fix
    // keeps only the full file.
    expect(sessions[0]!.durationSeconds).toBe(fullSecs);
    expect(sessions[0]!.durationSeconds).not.toBe(fullSecs + partialSecs);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('does not double the duration when the same ICON file is uploaded twice (finding 5)', () => {
    const timestamp = { year: 2026, month: 1, day: 7, hour: 23, minute: 0, second: 0 };
    const buffer = buildIconFlwFile({ timestamp, blocks: 20 });
    // Same bytes at two different paths, exactly like a card plus a backup
    // copy uploaded together.
    const copy = buffer.slice(0);

    const { sessions } = parseFpFiles([
      { buffer, path: ICON_PATH },
      { buffer: copy, path: 'backup/' + ICON_PATH },
    ]);

    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.flowData.length).toBe(1000); // not 2000
    expect(sessions[0]!.durationSeconds).toBe(50); // not 100
  });

  it('keeps same-timestamp sessions recorded at different rates separate rather than blending them (finding 5)', () => {
    const start = { d: '28.09.26', t: '23.00.00' };
    const a = buildFpSleepStyleEdf({
      startDate: start.d,
      startTime: start.t,
      numRecords: 600,
      recordingId: sleepStyleRecordingId('SS998877'),
      signals: [
        { label: 'Flow', dim: 'L/min', pmin: -200, pmax: 200, dmin: -32768, dmax: 32767, n: 25, data: breathingFlow(600 * 25, 25) },
      ],
    });
    const b = buildFpSleepStyleEdf({
      startDate: start.d,
      startTime: start.t,
      numRecords: 600,
      recordingId: sleepStyleRecordingId('SS998877'),
      signals: [
        { label: 'Flow', dim: 'L/min', pmin: -200, pmax: 200, dmin: -32768, dmax: 32767, n: 10, data: breathingFlow(600 * 10, 10) },
      ],
    });

    const { sessions } = parseFpFiles([
      { buffer: a, path: 'FPHCARE/ICON/998877/REALTIME/HRD0001.EDF' },
      { buffer: b, path: 'FPHCARE/ICON/998877/REALTIME/HRD0002.EDF' },
    ]);

    // Never merged into one wrong-rate/wrong-duration session.
    expect(sessions).toHaveLength(2);
    const rates = sessions.map((s) => s.samplingRate).sort((x, y) => x - y);
    expect(rates).toEqual([10, 25]);
  });

  it('keeps the longer session, pressureData intact, when two same-rate, same-timestamp sessions both carry pressure (round 2 finding: same-start merge, was spread-review deepseek P0 repro)', () => {
    const start = { d: '28.09.26', t: '23.00.00' };
    const flowHz = 25;
    const secsA = 60; // longer -> kept
    const secsB = 40; // shorter -> dropped
    const makeFile = (secs: number, pressureValue: number) =>
      buildFpSleepStyleEdf({
        startDate: start.d,
        startTime: start.t,
        numRecords: secs,
        recordingId: sleepStyleRecordingId('SS998877'),
        signals: [
          { label: 'Flow', dim: 'L/min', pmin: -200, pmax: 200, dmin: -32768, dmax: 32767, n: flowHz, data: breathingFlow(secs * flowHz, flowHz) },
          // Same sample count as Flow (n: flowHz), so finding 4's mismatch
          // guard does NOT fire and pressureData stays non-null on both
          // sessions going into the merge.
          { label: 'Pressure', dim: 'cmH2O', pmin: 0, pmax: 40, dmin: 0, dmax: 4000, n: flowHz, data: new Array(secs * flowHz).fill(pressureValue) },
        ],
      });

    const { sessions, warnings } = parseFpFiles([
      { buffer: makeFile(secsA, 8), path: 'FPHCARE/ICON/998877/REALTIME/HRD0001.EDF' },
      { buffer: makeFile(secsB, 12), path: 'FPHCARE/ICON/998877/REALTIME/HRD0002.EDF' },
    ]);

    expect(sessions).toHaveLength(1);
    const s = sessions[0]!;
    const expectedLen = secsA * flowHz; // the longer file alone, never the sum
    expect(s.flowData.length).toBe(expectedLen);
    // The kept (longer) session's own pressureData survives untouched, never
    // concatenated, blended or dropped to null.
    expect(s.pressureData).not.toBeNull();
    expect(s.pressureData!.length).toBe(expectedLen);
    expect(s.pressureData![0]).toBeCloseTo(8, 0);
    expect(warnings.length).toBeGreaterThan(0);
  });
});

describe('parseFpFiles — timezone invariance', () => {
  const originalTZ = process.env.TZ;
  afterEach(() => {
    process.env.TZ = originalTZ;
  });

  it('decodes the same ICON timestamp to the same naive local fields under every process TZ', () => {
    const timestamp: IconTimestamp = { year: 2026, month: 1, day: 15, hour: 23, minute: 45, second: 30 };
    const zones = ['UTC', 'America/New_York', 'Europe/Amsterdam'];
    const results: { y: number; m: number; d: number; h: number; mi: number; s: number; night: string }[] = [];

    for (const zone of zones) {
      process.env.TZ = zone;
      const buffer = buildIconFlwFile({ timestamp, blocks: 20 });
      const { sessions } = parseFpFiles([{ buffer, path: ICON_PATH }]);
      const date = sessions[0]!.recordingDate;
      results.push({
        y: date.getFullYear(),
        m: date.getMonth(),
        d: date.getDate(),
        h: date.getHours(),
        mi: date.getMinutes(),
        s: date.getSeconds(),
        night: fpSessionNightDate(date),
      });
    }

    // Every zone must decode the identical naive wall-clock fields — the
    // device's own local clock, never reinterpreted as an absolute instant
    // that would shift with the process TZ (#2490 fact 4).
    for (const r of results) {
      expect(r).toEqual({ y: 2026, m: 0, d: 15, h: 23, mi: 45, s: 30, night: '2026-01-15' });
    }
  });
});

describe('parseFpFiles — malformed/truncated ICON FLW files (skip+warn, never throw)', () => {
  it('warns and returns no session for a buffer too short to hold a header', () => {
    const buffer = new ArrayBuffer(64);
    const { sessions, warnings } = parseFpFiles([{ buffer, path: ICON_PATH }]);
    expect(sessions).toHaveLength(0);
    expect(warnings.some((w) => w.includes('too short to hold a header'))).toBe(true);
  });

  it('warns but keeps the data already read for a file that ends without its terminator', () => {
    const buffer = buildIconFlwFile({
      timestamp: { year: 2026, month: 1, day: 5, hour: 22, minute: 0, second: 0 },
      blocks: 10, // 500 samples, above the min-length gate
      terminate: false,
    });
    const { sessions, warnings } = parseFpFiles([{ buffer, path: ICON_PATH }]);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.flowData.length).toBe(500);
    expect(warnings.some((w) => w.includes('ended without its expected terminator'))).toBe(true);
  });

  it('warns and returns no session for a malformed short partial block with no valid data', () => {
    const buffer = buildIconFlwFile({
      timestamp: { year: 2026, month: 1, day: 5, hour: 22, minute: 0, second: 0 },
      blocks: 0,
      trailingBytes: 4, // shorter than one full data block, not a marker value
      terminate: false,
    });
    const { sessions, warnings } = parseFpFiles([{ buffer, path: ICON_PATH }]);
    expect(sessions).toHaveLength(0);
    expect(warnings.some((w) => w.includes('malformed block'))).toBe(true);
  });

  it('warns and returns no session for a pre-2010 timestamp', () => {
    const buffer = buildIconFlwFile({
      timestamp: { year: 2005, month: 6, day: 1, hour: 22, minute: 0, second: 0 },
      blocks: 20,
    });
    const { sessions, warnings } = parseFpFiles([{ buffer, path: ICON_PATH }]);
    expect(sessions).toHaveLength(0);
    expect(warnings.some((w) => w.includes('invalid or pre-2010 timestamp'))).toBe(true);
  });

  it('warns and drops a session decoded below the minimum session length', () => {
    const buffer = buildIconFlwFile({
      timestamp: { year: 2026, month: 1, day: 5, hour: 22, minute: 0, second: 0 },
      blocks: 2, // 100 samples < scaledSamples(250, 20) = 200
    });
    const { sessions, warnings } = parseFpFiles([{ buffer, path: ICON_PATH }]);
    expect(sessions).toHaveLength(0);
    expect(warnings.some((w) => w.includes('too short to be a real session'))).toBe(true);
  });

  // finding 6: month 0/13, Feb 31 and hour 27 must never silently roll over
  // into a neighbouring date via the JS Date constructor.
  it.each([
    ['month 0', { year: 2026, month: 0, day: 15, hour: 10, minute: 0, second: 0 }],
    ['month 13', { year: 2026, month: 13, day: 15, hour: 10, minute: 0, second: 0 }],
    ['Feb 31', { year: 2026, month: 2, day: 31, hour: 10, minute: 0, second: 0 }],
    ['hour 27', { year: 2026, month: 6, day: 15, hour: 27, minute: 0, second: 0 }],
  ])('warns and returns no session for an out-of-range timestamp field (%s)', (_label, timestamp) => {
    const buffer = buildIconFlwFile({ timestamp: timestamp as IconTimestamp, blocks: 20 });
    const { sessions, warnings } = parseFpFiles([{ buffer, path: ICON_PATH }]);
    expect(sessions).toHaveLength(0);
    expect(warnings.some((w) => w.includes('invalid or pre-2010 timestamp'))).toBe(true);
  });
});

describe('parseFpFiles — malformed/truncated SleepStyle EDF files (skip+warn, never throw)', () => {
  it('warns but keeps the partial data for a truncated EDF file', () => {
    const buffer = buildSyntheticEDF({
      startDate: '05.01.26',
      startTime: '22.00.00',
      numDataRecords: 20,
      samplesPerRecord: 25,
      actualRecords: 15, // fewer records than the header claims -> truncated
      recordingId: sleepStyleRecordingId('SS998877'),
    });
    const { sessions, warnings } = parseFpFiles([
      { buffer, path: 'FPHCARE/ICON/998877/REALTIME/HRD0001.EDF' },
    ]);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.flowData.length).toBe(375); // 15 * 25
    expect(warnings.some((w) => w.includes('ended without its expected terminator'))).toBe(true);
  });

  it('warns and returns no session for an EDF file with zero complete data records', () => {
    const buffer = buildSyntheticEDF({
      startDate: '05.01.26',
      startTime: '22.00.00',
      numDataRecords: 20,
      samplesPerRecord: 25,
      actualRecords: 0, // parseEDF rejects this outright (zero complete records)
      recordingId: sleepStyleRecordingId('SS998877'),
    });
    const { sessions, warnings } = parseFpFiles([
      { buffer, path: 'FPHCARE/ICON/998877/REALTIME/HRD0001.EDF' },
    ]);
    expect(sessions).toHaveLength(0);
    expect(warnings.some((w) => w.includes('malformed or unreadable'))).toBe(true);
  });

  it('warns and drops a session decoded below the minimum session length', () => {
    const buffer = buildSyntheticEDF({
      startDate: '05.01.26',
      startTime: '22.00.00',
      numDataRecords: 5,
      samplesPerRecord: 25, // 125 samples < scaledSamples(250, 25) = 250
      recordingId: sleepStyleRecordingId('SS998877'),
    });
    const { sessions, warnings } = parseFpFiles([
      { buffer, path: 'FPHCARE/ICON/998877/REALTIME/HRD0001.EDF' },
    ]);
    expect(sessions).toHaveLength(0);
    expect(warnings.some((w) => w.includes('too short to be a real session'))).toBe(true);
  });
});

describe('parseFpFiles — unrecognised card shape', () => {
  it('falls back to the untested model with no family and no sessions when neither file shape is present', () => {
    const buffer = new ArrayBuffer(32);
    const { sessions, device, warnings } = parseFpFiles([
      { buffer, path: 'FPHCARE/ICON/123456/SUM0001.FPH' }, // not a FLW*.FPH file
    ]);
    expect(sessions).toHaveLength(0);
    expect(device.family).toBeNull();
    expect(device.model).toBe('Fisher & Paykel (untested model)');
    expect(device.untestedModel).toBe(true);
    expect(warnings.length).toBeGreaterThan(0);
  });
});
