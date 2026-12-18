import { describe, it, expect } from 'vitest';
import {
  parsePrs1Files,
  prs1BetaFamily,
  prs1WallClockDate,
  prs1SessionNightDate,
  looksLikePrs1Card,
} from '@/lib/parsers/prs1-parser';
import { detectDeviceType } from '@/lib/parsers/device-detector';

// ── Synthetic PRS1 chunk fixture builder ────────────────────
// No bytes/values from a real PRS1 card — every value below is invented
// purely to exercise the parser's decode logic against the documented
// chunk layout (see lib/parsers/prs1-parser.ts file header for citations).
// blockSize, the header checksum and the trailing CRC are all now REAL
// (opus deep review on PR #1075: the old fixture populated placeholder
// values the parser never checked — now that the parser validates all
// three, the fixture has to produce values that pass).

const COMMON_HEADER_BYTES = 15;

// Own CRC implementations duplicated here (test-fixture use only) — same
// public, standard algorithm definitions the parser itself implements
// (reveng.sourceforge.io/crc-catalogue), not sourced from OSCAR.
function crc16Kermit(data: Uint8Array): number {
  let crc = 0x0000;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i]!;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0x8408 : crc >>> 1;
    }
  }
  return crc & 0xffff;
}

// OSCAR's CRC32wchar (prs1_parser.cpp:1405-1419, opus deep review round 2
// item 2): each input byte is fed through the standard CRC-32/MPEG-2 core
// as a 32-bit big-endian word {0,0,0,byte}, not as a lone byte. That means
// three extra all-zero shift rounds per input byte versus a plain byte-wise
// CRC-32/MPEG-2. Only fileVersion 3 chunks use this; fileVersion 2 uses a
// plain CRC-16/KERMIT (crc16Kermit above) with no such wrapping.
function crc32Mpeg2Step(crc: number, byte: number): number {
  crc ^= byte << 24;
  for (let bit = 0; bit < 8; bit++) {
    crc = (crc & 0x80000000) !== 0 ? ((crc << 1) ^ 0x04c11db7) >>> 0 : (crc << 1) >>> 0;
  }
  return crc >>> 0;
}

function crc32Mpeg2Wchar(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    // Each byte becomes the word [0, 0, 0, byte] — three zero bytes first.
    crc = crc32Mpeg2Step(crc, 0);
    crc = crc32Mpeg2Step(crc, 0);
    crc = crc32Mpeg2Step(crc, 0);
    crc = crc32Mpeg2Step(crc, data[i]!);
  }
  return crc >>> 0;
}

function buildWaveformChunk(opts: {
  fileVersion: 2 | 3;
  family: number;
  familyVersion: number;
  sessionId: number;
  timestampSec: number;
  intervalSeconds: number;
  /** One array of raw byte samples (0-255) per signal, e.g. [flowSamples] or [flowSamples, pressureSamples]. */
  signalSamples: number[][];
  /** Test hook: corrupt the trailing CRC so decode rejects the chunk. */
  corruptCrc?: boolean;
}): ArrayBuffer {
  const { fileVersion, family, familyVersion, sessionId, timestampSec, intervalSeconds, signalSamples, corruptCrc } = opts;
  const bytesPerSignal = fileVersion === 3 ? 4 : 3;
  const signalCount = signalSamples.length;
  const descBytes = signalCount * bytesPerSignal + 1;
  const waveformHeaderBytes = 4 + descBytes; // interval_count+interval_seconds+signalCount(4) + descriptors
  const headerChecksumBytes = 1;
  const crcBytes = fileVersion === 3 ? 4 : 2;

  const dataBytes = signalSamples.reduce((sum, s) => sum + s.length, 0);
  const intervalCount = 1; // one interval per fixture chunk, one "row" per signal

  const total = COMMON_HEADER_BYTES + waveformHeaderBytes + headerChecksumBytes + dataBytes + crcBytes;
  const buf = new ArrayBuffer(total);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  // Common header
  view.setUint8(0, fileVersion);
  view.setUint16(1, total, true); // blockSize = the WHOLE chunk length (prs1_parser.cpp:1026, :1222)
  view.setUint8(3, 1); // htype = waveform
  view.setUint8(4, family);
  view.setUint8(5, familyVersion);
  view.setUint8(6, 0); // ext
  view.setUint32(7, sessionId, true);
  view.setUint32(11, timestampSec, true);

  // Waveform header
  let pos = COMMON_HEADER_BYTES;
  view.setUint16(pos, intervalCount, true); pos += 2;
  view.setUint8(pos, intervalSeconds); pos += 1;
  view.setUint8(pos, signalCount); pos += 1;
  for (let i = 0; i < signalCount; i++) {
    view.setUint8(pos, i); pos += 1; // kind
    view.setUint16(pos, signalSamples[i]!.length, true); pos += 2; // interleave (samples per interval)
    if (fileVersion === 3) {
      view.setUint8(pos, 8); pos += 1; // always_8
    }
  }
  pos += 1; // trailing byte
  const headerEnd = pos; // = wf.headerBytes in the parser

  // Real 1-byte additive header checksum.
  let checksum = 0;
  for (let i = 0; i < headerEnd; i++) checksum = (checksum + view.getUint8(i)) & 0xff;
  view.setUint8(headerEnd, checksum);
  pos = headerEnd + headerChecksumBytes;

  // Data — interleaved: signal 0's samples first, then signal 1's, etc.
  const dataStart = pos;
  for (const samples of signalSamples) {
    for (const v of samples) {
      bytes[pos] = v & 0xff;
      pos += 1;
    }
  }
  const dataSlice = bytes.subarray(dataStart, pos);

  // Real trailing CRC over the data payload only.
  if (crcBytes === 2) {
    const crc = crc16Kermit(dataSlice) ^ (corruptCrc ? 0xffff : 0);
    view.setUint16(pos, crc, true);
  } else {
    const crc = (crc32Mpeg2Wchar(dataSlice) ^ (corruptCrc ? 0xffffffff : 0)) >>> 0;
    view.setUint32(pos, crc, true);
  }

  return buf;
}

/**
 * Builds one V3 waveform chunk with a single signal whose declared
 * samplesPerInterval does NOT evenly divide the raw data byte count, so the
 * chunk has a partial trailing interval (opus deep review round 2 item 4).
 * `buildWaveformChunk` always keeps interleave == data length, so it can
 * never produce this shape — this is a dedicated low-level builder.
 */
function buildChunkWithPartialInterval(opts: {
  sessionId: number;
  timestampSec: number;
  samplesPerInterval: number;
  rawDataBytes: number[]; // length not a multiple of samplesPerInterval
}): ArrayBuffer {
  const { sessionId, timestampSec, samplesPerInterval, rawDataBytes } = opts;
  const waveformHeaderBytes = 4 + (1 * 4 + 1); // intervalCount+intervalSeconds+signalCount(4) + one V3 descriptor(4) + trailing byte
  const headerChecksumBytes = 1;
  const crcBytes = 4;
  const total = COMMON_HEADER_BYTES + waveformHeaderBytes + headerChecksumBytes + rawDataBytes.length + crcBytes;
  const buf = new ArrayBuffer(total);
  const view = new DataView(buf);

  view.setUint8(0, 3); // fileVersion 3
  view.setUint16(1, total, true); // blockSize = whole chunk length
  view.setUint8(3, 1); // htype = waveform
  view.setUint8(4, 0); // family
  view.setUint8(5, 4); // familyVersion (60-series)
  view.setUint8(6, 0); // ext
  view.setUint32(7, sessionId, true);
  view.setUint32(11, timestampSec, true);

  let pos = COMMON_HEADER_BYTES;
  view.setUint16(pos, 1, true); pos += 2; // intervalCount (irrelevant — recomputed from bytes)
  view.setUint8(pos, 1); pos += 1; // intervalSeconds
  view.setUint8(pos, 1); pos += 1; // signalCount
  view.setUint8(pos, 0); pos += 1; // kind
  view.setUint16(pos, samplesPerInterval, true); pos += 2; // interleave — deliberately != rawDataBytes.length
  view.setUint8(pos, 8); pos += 1; // always_8
  pos += 1; // trailing byte
  const headerEnd = pos;

  let checksum = 0;
  for (let i = 0; i < headerEnd; i++) checksum = (checksum + view.getUint8(i)) & 0xff;
  view.setUint8(headerEnd, checksum);
  pos = headerEnd + headerChecksumBytes;

  const dataStart = pos;
  for (const b of rawDataBytes) {
    view.setUint8(pos, b & 0xff);
    pos += 1;
  }
  const dataSlice = new Uint8Array(buf, dataStart, rawDataBytes.length);
  const crc = crc32Mpeg2Wchar(dataSlice);
  view.setUint32(pos, crc, true);

  return buf;
}

/**
 * Builds one V3 waveform chunk like `buildChunkWithPartialInterval`, but
 * with a MEANINGFUL, caller-chosen header interval_count (opus deep review
 * round 3 item 2) instead of the hardcoded, "irrelevant" 1 that function
 * uses. Lets a test construct a chunk whose header declares more intervals
 * than are actually present in the data (a partial trailing interval), so
 * the join-timing calculation can be exercised against the header count.
 */
function buildChunkWithHeaderIntervalCount(opts: {
  sessionId: number;
  timestampSec: number;
  intervalSeconds: number;
  samplesPerInterval: number;
  headerIntervalCount: number;
  rawDataBytes: number[];
  family?: number;
  familyVersion?: number;
}): ArrayBuffer {
  const { sessionId, timestampSec, intervalSeconds, samplesPerInterval, headerIntervalCount, rawDataBytes } = opts;
  const family = opts.family ?? 0;
  const familyVersion = opts.familyVersion ?? 4;
  const waveformHeaderBytes = 4 + (1 * 4 + 1); // intervalCount+intervalSeconds+signalCount(4) + one V3 descriptor(4) + trailing byte
  const headerChecksumBytes = 1;
  const crcBytes = 4;
  const total = COMMON_HEADER_BYTES + waveformHeaderBytes + headerChecksumBytes + rawDataBytes.length + crcBytes;
  const buf = new ArrayBuffer(total);
  const view = new DataView(buf);

  view.setUint8(0, 3); // fileVersion 3
  view.setUint16(1, total, true); // blockSize = whole chunk length
  view.setUint8(3, 1); // htype = waveform
  view.setUint8(4, family);
  view.setUint8(5, familyVersion);
  view.setUint8(6, 0); // ext
  view.setUint32(7, sessionId, true);
  view.setUint32(11, timestampSec, true);

  let pos = COMMON_HEADER_BYTES;
  view.setUint16(pos, headerIntervalCount, true); pos += 2; // header's DECLARED interval_count
  view.setUint8(pos, intervalSeconds); pos += 1;
  view.setUint8(pos, 1); pos += 1; // signalCount
  view.setUint8(pos, 0); pos += 1; // kind
  view.setUint16(pos, samplesPerInterval, true); pos += 2; // interleave
  view.setUint8(pos, 8); pos += 1; // always_8
  pos += 1; // trailing byte
  const headerEnd = pos;

  let checksum = 0;
  for (let i = 0; i < headerEnd; i++) checksum = (checksum + view.getUint8(i)) & 0xff;
  view.setUint8(headerEnd, checksum);
  pos = headerEnd + headerChecksumBytes;

  const dataStart = pos;
  for (const b of rawDataBytes) {
    view.setUint8(pos, b & 0xff);
    pos += 1;
  }
  const dataSlice = new Uint8Array(buf, dataStart, rawDataBytes.length);
  const crc = crc32Mpeg2Wchar(dataSlice);
  view.setUint32(pos, crc, true);

  return buf;
}

// Lane finding (spread-review glm, PR #1075 round 2): `process.env.TZ =
// undefined` coerces to the literal string "undefined" (process.env only
// holds strings), which would leak a bogus TZ into later tests when TZ
// wasn't set on the host to begin with. Restore via delete in that case.
function restoreTz(prevTz: string | undefined): void {
  if (prevTz === undefined) delete process.env.TZ;
  else process.env.TZ = prevTz;
}

/** Concatenates several single-chunk buffers into one multi-chunk `.005` file buffer. */
function concatChunks(chunks: ArrayBuffer[]): ArrayBuffer {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(new Uint8Array(c), pos);
    pos += c.byteLength;
  }
  return out.buffer;
}

function propertiesFile(serial: string): { buffer: ArrayBuffer; path: string } {
  const text = `SN=${serial}\nModelNumber=TestRig\n`;
  const enc = new TextEncoder().encode(text);
  return { buffer: enc.buffer.slice(0), path: 'P-Series/12345678/properties.txt' };
}

function propBinOnlyFile(): { buffer: ArrayBuffer; path: string } {
  return { buffer: new ArrayBuffer(16), path: 'P-Series/12345678/PROP.BIN' };
}

describe('prs1BetaFamily', () => {
  it('maps known (family, familyVersion) pairs to their beta label', () => {
    expect(prs1BetaFamily(0, 2)).toBe('Philips Respironics System One (50-series)');
    expect(prs1BetaFamily(0, 4)).toBe('Philips Respironics System One (60-series)');
    expect(prs1BetaFamily(0, 6)).toBe('Philips Respironics DreamStation');
    expect(prs1BetaFamily(3, 0)).toBe('Philips Respironics BiPAP S/T + AVAPS');
    expect(prs1BetaFamily(5, 1)).toBe('Philips Respironics BiPAP autoSV');
  });

  it('returns null for an unrecognised pair, never a guessed family', () => {
    expect(prs1BetaFamily(9, 9)).toBeNull();
  });
});

describe('prs1WallClockDate / prs1SessionNightDate', () => {
  it('returns the epoch as a true instant, no calendar reconstruction', () => {
    const epoch = Date.UTC(2026, 0, 15, 22, 30, 0) / 1000;
    const d = prs1WallClockDate(epoch);
    expect(d.getTime()).toBe(epoch * 1000);
  });

  // prs1SessionNightDate buckets on HOST-LOCAL time (machine.cpp pickDate,
  // opus deep review round 2 item 3), matching bmcSessionNightDate and
  // lowensteinSessionNightDate. Pin TZ=UTC here so these two stay
  // deterministic regardless of the host running the 4-TZ gate.
  it('buckets a night before noon local time into the previous calendar day (noon cutoff)', () => {
    const prevTz = process.env.TZ;
    process.env.TZ = 'UTC';
    try {
      const beforeNoon = new Date(Date.UTC(2026, 0, 16, 3, 0, 0));
      expect(prs1SessionNightDate(beforeNoon)).toBe('2026-01-15');
      const afterNoon = new Date(Date.UTC(2026, 0, 16, 13, 0, 0));
      expect(prs1SessionNightDate(afterNoon)).toBe('2026-01-16');
    } finally {
      restoreTz(prevTz);
    }
  });

  it('handles a midnight-crossing night consistently', () => {
    const prevTz = process.env.TZ;
    process.env.TZ = 'UTC';
    try {
      const before = new Date(Date.UTC(2026, 5, 30, 23, 0, 0));
      const after = new Date(Date.UTC(2026, 6, 1, 1, 0, 0));
      expect(prs1SessionNightDate(before)).toBe('2026-06-30');
      expect(prs1SessionNightDate(after)).toBe('2026-06-30');
    } finally {
      restoreTz(prevTz);
    }
  });

  // Opus deep review round 2 item 3 on PR #1075: the old UTC-accessor
  // bucketing put a 23:00 EDT bedtime and an early-morning wake on
  // DIFFERENT UTC calendar days, splitting one night in two. OSCAR splits
  // on LOCAL time (machine.cpp pickDate, fromTime_t) like every other
  // AirwayLab parser. A 03:00 UTC session (23:00 EDT, before local noon)
  // and a 12:15 UTC session (08:15 EDT, still before local noon) on
  // 2026-09-29 must BOTH land on local night 2026-09-28 under
  // TZ=America/New_York. Under the old UTC-only code the 12:15 UTC session
  // would land on 2026-09-29 instead (UTC hour 12 >= UTC noon cutoff).
  it('buckets both a 03:00 UTC and a 12:15 UTC 2026-09-29 session to local night 2026-09-28 under TZ=America/New_York', () => {
    const prevTz = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      const early = prs1WallClockDate(Date.UTC(2026, 8, 29, 3, 0, 0) / 1000); // 23:00 EDT (09-28)
      const late = prs1WallClockDate(Date.UTC(2026, 8, 29, 12, 15, 0) / 1000); // 08:15 EDT (09-29)
      expect(prs1SessionNightDate(early)).toBe('2026-09-28');
      expect(prs1SessionNightDate(late)).toBe('2026-09-28');
    } finally {
      restoreTz(prevTz);
    }
  });
});

describe('parsePrs1Files — flow-only session (single waveform signal)', () => {
  it('decodes a flow-only waveform chunk into one session', () => {
    const flow = Array.from({ length: 25 }, (_, i) => (i % 2 === 0 ? 10 : 246)); // 246 = -10 as a raw byte
    const chunk = buildWaveformChunk({
      fileVersion: 3,
      family: 0,
      familyVersion: 6, // DreamStation 1
      sessionId: 1001,
      timestampSec: Date.UTC(2026, 2, 1, 22, 0, 0) / 1000,
      intervalSeconds: 1,
      signalSamples: [flow],
    });

    const result = parsePrs1Files([
      propertiesFile('ABCD1234'),
      { buffer: chunk, path: 'P-Series/ABCD1234/P1/000003E9.005' },
    ]);

    expect(result.sessions).toHaveLength(1);
    const s = result.sessions[0]!;
    expect(s.deviceType).toBe('prs1');
    expect(s.deviceModel).toBe('Philips Respironics DreamStation');
    expect(s.samplingRate).toBe(25); // 25 samples / 1 interval second
    expect(s.flowData.length).toBe(25);
    expect(Array.from(s.flowData)[0]).toBe(10);
    expect(Array.from(s.flowData)[1]).toBe(-10);
    expect(s.pressureData).toBeNull();
    expect(result.device.serial).toBe('ABCD1234');
    expect(result.device.untestedModel).toBe(false);
  });
});

describe('parsePrs1Files — flow + pressure session (two interleaved signals, gain applied)', () => {
  it('de-interleaves two signals, scaling pressure by the family gain (0.1 default)', () => {
    const flow = Array.from({ length: 5 }, (_, i) => i);
    const pressureRaw = [100, 110, 120, 130, 140]; // unsigned raw bytes
    const chunk = buildWaveformChunk({
      fileVersion: 2,
      family: 3,
      familyVersion: 0, // BiPAP S/T + AVAPS -> gain 0.1
      sessionId: 42,
      timestampSec: Date.UTC(2026, 2, 1, 21, 0, 0) / 1000,
      intervalSeconds: 1,
      signalSamples: [flow, pressureRaw],
    });

    const result = parsePrs1Files([
      propertiesFile('WXYZ5678'),
      { buffer: chunk, path: 'P-Series/WXYZ5678/P1/0000002A.005' },
    ]);

    expect(result.sessions).toHaveLength(1);
    const s = result.sessions[0]!;
    expect(s.flowData.length).toBe(5);
    expect(Array.from(s.flowData)).toEqual(flow);
    expect(s.pressureData).not.toBeNull();
    expect(Array.from(s.pressureData!)).toEqual([10, 11, 12, 13, 14]);
    expect(s.deviceModel).toBe('Philips Respironics BiPAP S/T + AVAPS');
  });

  it('scales pressure by 0.125 for families 5.2, 5.3 and 3.6', () => {
    const flow = [0, 0, 0, 0];
    const pressureRaw = [200, 200, 200, 200]; // 200 * 0.125 = 25
    const chunk = buildWaveformChunk({
      fileVersion: 3,
      family: 5,
      familyVersion: 2, // BiPAP autoSV, F5V2 -> gain 0.125
      sessionId: 55,
      timestampSec: Date.UTC(2026, 2, 1, 21, 0, 0) / 1000,
      intervalSeconds: 1,
      signalSamples: [flow, pressureRaw],
    });

    const result = parsePrs1Files([
      propertiesFile('GAIN0125'),
      { buffer: chunk, path: 'P-Series/GAIN0125/P1/00000037.005' },
    ]);

    expect(result.sessions).toHaveLength(1);
    expect(Array.from(result.sessions[0]!.pressureData!)).toEqual([25, 25, 25, 25]);
  });

  it('omits pressureData (with a warning) when the family gain is not confirmed', () => {
    const flow = [0, 0];
    const pressureRaw = [100, 100];
    const chunk = buildWaveformChunk({
      fileVersion: 3,
      family: 9,
      familyVersion: 9, // not in FAMILY_MATRIX
      sessionId: 60,
      timestampSec: Date.UTC(2026, 2, 1, 21, 0, 0) / 1000,
      intervalSeconds: 1,
      signalSamples: [flow, pressureRaw],
    });

    const result = parsePrs1Files([
      propertiesFile('UNKNFAM1'),
      { buffer: chunk, path: 'P-Series/UNKNFAM1/P1/0000003C.005' },
    ]);

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]!.pressureData).toBeNull();
    expect(result.warnings.some((w) => w.includes('pressure gain not confirmed'))).toBe(true);
  });
});

describe('parsePrs1Files — multi-chunk waveform files (opus deep review item 1)', () => {
  it('joins two same-format, gap-free chunks in one .005 file into one continuous session', () => {
    const flowA = Array.from({ length: 5 }, () => 1);
    const flowB = Array.from({ length: 5 }, () => 2);
    const chunkA = buildWaveformChunk({
      fileVersion: 3, family: 0, familyVersion: 4, sessionId: 200,
      timestampSec: 1000, intervalSeconds: 5, signalSamples: [flowA],
    });
    // chunkA covers 1000..1005 (5 samples over 5 interval-seconds -> 1
    // interval of 5s), so chunkB must start at 1005 to be gap-free.
    const chunkB = buildWaveformChunk({
      fileVersion: 3, family: 0, familyVersion: 4, sessionId: 200,
      timestampSec: 1005, intervalSeconds: 5, signalSamples: [flowB],
    });
    const file = concatChunks([chunkA, chunkB]);

    const result = parsePrs1Files([
      propertiesFile('MULTICHK'),
      { buffer: file, path: 'P-Series/MULTICHK/P1/000000C8.005' },
    ]);

    expect(result.sessions).toHaveLength(1);
    const s = result.sessions[0]!;
    expect(s.flowData.length).toBe(10);
    expect(Array.from(s.flowData)).toEqual([1, 1, 1, 1, 1, 2, 2, 2, 2, 2]);
  });

  it('joins two-signal (flow + pressure) chunks across a multi-chunk file', () => {
    const flowA = [0, 0];
    const pressureA = [100, 100];
    const flowB = [1, 1];
    const pressureB = [110, 110];
    const chunkA = buildWaveformChunk({
      fileVersion: 3, family: 3, familyVersion: 0, sessionId: 201,
      timestampSec: 2000, intervalSeconds: 2, signalSamples: [flowA, pressureA],
    });
    const chunkB = buildWaveformChunk({
      fileVersion: 3, family: 3, familyVersion: 0, sessionId: 201,
      timestampSec: 2002, intervalSeconds: 2, signalSamples: [flowB, pressureB],
    });
    const file = concatChunks([chunkA, chunkB]);

    const result = parsePrs1Files([
      propertiesFile('MULTI2SIG'),
      { buffer: file, path: 'P-Series/MULTI2SIG/P1/000000C9.005' },
    ]);

    expect(result.sessions).toHaveLength(1);
    const s = result.sessions[0]!;
    expect(Array.from(s.flowData)).toEqual([0, 0, 1, 1]);
    expect(Array.from(s.pressureData!)).toEqual([10, 10, 11, 11]);
  });

  it('skips a chunk with a corrupted CRC, with a warning, and still analyses the rest', () => {
    const flowA = Array.from({ length: 5 }, () => 1);
    const flowB = Array.from({ length: 5 }, () => 2);
    const chunkA = buildWaveformChunk({
      fileVersion: 3, family: 0, familyVersion: 4, sessionId: 202,
      timestampSec: 1000, intervalSeconds: 5, signalSamples: [flowA],
    });
    const chunkBBad = buildWaveformChunk({
      fileVersion: 3, family: 0, familyVersion: 4, sessionId: 202,
      timestampSec: 1005, intervalSeconds: 5, signalSamples: [flowB], corruptCrc: true,
    });
    const file = concatChunks([chunkA, chunkBBad]);

    const result = parsePrs1Files([
      propertiesFile('BADCRC001'),
      { buffer: file, path: 'P-Series/BADCRC001/P1/000000CA.005' },
    ]);

    expect(result.sessions).toHaveLength(1);
    expect(Array.from(result.sessions[0]!.flowData)).toEqual([1, 1, 1, 1, 1]);
    expect(result.warnings.some((w) => w.includes('CRC mismatch'))).toBe(true);
  });

  // Opus deep review round 2 item 5: OSCAR starts a new run at a gap
  // instead of discarding the remaining chunks (prs1_loader.cpp:2371-2380,
  // "start a new chunk to resync"). A gap must produce TWO sessions, one
  // per continuous run, never silently drop the data after the gap.
  it('splits a gap between chunks into two sessions, one per continuous run, with a warning', () => {
    const flowA = Array.from({ length: 5 }, () => 1);
    const flowB = Array.from({ length: 5 }, () => 2);
    const chunkA = buildWaveformChunk({
      fileVersion: 3, family: 0, familyVersion: 4, sessionId: 203,
      timestampSec: 1000, intervalSeconds: 5, signalSamples: [flowA],
    });
    // chunkA covers 1000..1005; chunkB starts at 1100, a 95s gap.
    const chunkB = buildWaveformChunk({
      fileVersion: 3, family: 0, familyVersion: 4, sessionId: 203,
      timestampSec: 1100, intervalSeconds: 5, signalSamples: [flowB],
    });
    const file = concatChunks([chunkA, chunkB]);

    const result = parsePrs1Files([
      propertiesFile('GAPTEST01'),
      { buffer: file, path: 'P-Series/GAPTEST01/P1/000000CB.005' },
    ]);

    expect(result.sessions).toHaveLength(2);
    const flows = result.sessions.map((s) => Array.from(s.flowData));
    expect(flows).toContainEqual([1, 1, 1, 1, 1]);
    expect(flows).toContainEqual([2, 2, 2, 2, 2]);
    expect(result.warnings.some((w) => w.includes('separate runs'))).toBe(true);
  });

  // Lane finding (spread-review glm, PR #1075 round 2): every run from a
  // split group used to share the group's first waveform file path, which
  // a downstream consumer keyed on filePath would collide on. Each run
  // beyond the first must get a distinct filePath.
  it('gives each run from a split group a distinct filePath', () => {
    const flowA = Array.from({ length: 5 }, () => 1);
    const flowB = Array.from({ length: 5 }, () => 2);
    const chunkA = buildWaveformChunk({
      fileVersion: 3, family: 0, familyVersion: 4, sessionId: 204,
      timestampSec: 1000, intervalSeconds: 5, signalSamples: [flowA],
    });
    const chunkB = buildWaveformChunk({
      fileVersion: 3, family: 0, familyVersion: 4, sessionId: 204,
      timestampSec: 1100, intervalSeconds: 5, signalSamples: [flowB], // 95s gap
    });
    const file = concatChunks([chunkA, chunkB]);

    const result = parsePrs1Files([
      propertiesFile('RUNPATH1'),
      { buffer: file, path: 'P-Series/RUNPATH1/P1/000000CC.005' },
    ]);

    expect(result.sessions).toHaveLength(2);
    const paths = result.sessions.map((s) => s.filePath);
    expect(new Set(paths).size).toBe(2);
    expect(paths.every((p) => p.startsWith('P-Series/RUNPATH1/P1/000000CC.005'))).toBe(true);
  });
});

// Opus deep review round 3 item 2 (also covers item 4's multi-interval
// fixture requirement): the join-timing calculation must use the header's
// declared interval_count, not the byte-derived actualIntervals, when a
// chunk's last interval is partial — matching OSCAR, which computes a
// chunk's end-of-data timestamp from its own declared count.
describe('parsePrs1Files — partial trailing interval joins on the header interval_count (opus deep review round 3 item 2)', () => {
  it('joins a chunk with a partial last interval to the next chunk when the header interval_count x interval_seconds puts it gap-free, even though the byte-derived interval count alone would read as a gap', () => {
    const samplesPerInterval = 3;
    const intervalSeconds = 2;
    const headerIntervalCount = 5; // header declares 5 intervals of 2s each = 10s of data...
    const fullIntervals = 4; // ...but only 4 full intervals plus one partial trailing interval are actually present in the bytes
    const rawDataBytes: number[] = [];
    for (let i = 0; i < fullIntervals * samplesPerInterval + 1; i++) rawDataBytes.push((i % 100) + 1); // the +1 byte is the partial 5th interval

    const chunkA = buildChunkWithHeaderIntervalCount({
      sessionId: 300, timestampSec: 1000, intervalSeconds, samplesPerInterval, headerIntervalCount, rawDataBytes,
    });

    // chunkB starts exactly where the HEADER says chunkA's data ends:
    // 1000 + headerIntervalCount(5) * intervalSeconds(2) = 1010, gap-free.
    // The OLD, actualIntervals-based calc reads this as a gap instead:
    // 1000 + actualIntervals(4) * intervalSeconds(2) = 1008, a 2s gap that
    // exceeds MAX_JOIN_GAP_SECONDS(1) and wrongly splits the pair OSCAR
    // joins.
    const flowB = [9, 9, 9];
    const chunkB = buildWaveformChunk({
      fileVersion: 3, family: 0, familyVersion: 4, sessionId: 300,
      timestampSec: 1010, intervalSeconds, signalSamples: [flowB],
    });

    const file = concatChunks([chunkA, chunkB]);
    const result = parsePrs1Files([
      propertiesFile('PARTIALIV'),
      { buffer: file, path: 'P-Series/PARTIALIV/P1/0000012C.005' },
    ]);

    expect(result.sessions).toHaveLength(1);
    const s = result.sessions[0]!;
    // 4 full intervals x 3 samples (the partial 5th-interval byte in chunkA
    // is dropped from sample interpretation, kept only for the CRC and the
    // header-based join-timing calc) + chunkB's 3 samples = 15 samples.
    expect(s.flowData.length).toBe(15);
    expect(Array.from(s.flowData).slice(-3)).toEqual([9, 9, 9]);
  });
});

describe('parsePrs1Files — large header/byte interval shortfall does not join (opus deep review round 4 item 2)', () => {
  it('starts a new session instead of joining, with a warning, when the header interval_count overstates the byte-derived interval count by more than one interval', () => {
    const samplesPerInterval = 3;
    const intervalSeconds = 2;
    const headerIntervalCount = 7; // header declares 7 intervals of 2s each = 14s of data...
    const fullIntervals = 4; // ...but only 4 full intervals are actually present in the bytes — a shortfall of 3, well past the 1-interval tolerance
    const rawDataBytes: number[] = [];
    for (let i = 0; i < fullIntervals * samplesPerInterval; i++) rawDataBytes.push((i % 100) + 1);

    const chunkA = buildChunkWithHeaderIntervalCount({
      sessionId: 301, timestampSec: 1000, intervalSeconds, samplesPerInterval, headerIntervalCount, rawDataBytes,
    });

    // chunkB starts exactly where the HEADER says chunkA's data ends:
    // 1000 + headerIntervalCount(7) * intervalSeconds(2) = 1014, gap-free
    // by the (untrustworthy) header-based calc. Pre-fix this joined anyway,
    // squeezing 6s of unaccounted elapsed time into 4 intervals of data.
    // Post-fix, the shortfall (3 intervals) exceeds the 1-interval
    // tolerance so the run stops at chunkA regardless of chunkB's gap.
    const flowB = [9, 9, 9];
    const chunkB = buildWaveformChunk({
      fileVersion: 3, family: 0, familyVersion: 4, sessionId: 301,
      timestampSec: 1014, intervalSeconds, signalSamples: [flowB],
    });

    const file = concatChunks([chunkA, chunkB]);
    const result = parsePrs1Files([
      propertiesFile('SHORTFALL'),
      { buffer: file, path: 'P-Series/SHORTFALL/P1/0000012D.005' },
    ]);

    expect(result.sessions).toHaveLength(2);
    expect(result.sessions[0]!.flowData.length).toBe(fullIntervals * samplesPerInterval);
    expect(Array.from(result.sessions[1]!.flowData)).toEqual(flowB);
    expect(result.warnings.some((w) => w.includes('separate runs'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('overstates its byte-derived interval count'))).toBe(true);
  });
});

describe('parsePrs1Files — DreamStation 2 exclusion', () => {
  it('excludes a device directory whose only properties file is PROP.BIN, never parses it', () => {
    const flow = Array.from({ length: 10 }, () => 5);
    const chunk = buildWaveformChunk({
      fileVersion: 3,
      family: 0,
      familyVersion: 6, // shared with DS1 — family alone can't distinguish
      sessionId: 7,
      timestampSec: Date.UTC(2026, 2, 1, 20, 0, 0) / 1000,
      intervalSeconds: 1,
      signalSamples: [flow],
    });

    const result = parsePrs1Files([
      propBinOnlyFile(),
      { buffer: chunk, path: 'P-Series/12345678/P1/00000007.005' },
    ]);

    expect(result.sessions).toHaveLength(0);
    expect(result.warnings.some((w) => w.includes('DreamStation 2'))).toBe(true);
  });

  it('does NOT exclude a directory that has properties.txt even if PROP.BIN is also present', () => {
    const flow = Array.from({ length: 10 }, () => 5);
    const chunk = buildWaveformChunk({
      fileVersion: 3,
      family: 0,
      familyVersion: 6,
      sessionId: 8,
      timestampSec: Date.UTC(2026, 2, 1, 20, 0, 0) / 1000,
      intervalSeconds: 1,
      signalSamples: [flow],
    });

    const result = parsePrs1Files([
      propertiesFile('12345678'),
      propBinOnlyFile(),
      { buffer: chunk, path: 'P-Series/12345678/P1/00000008.005' },
    ]);

    expect(result.sessions).toHaveLength(1);
  });

  it('excludes only the DS2-only directory when a different directory on the same card has a valid device (lane finding: exclusion must be per-directory, not card-wide)', () => {
    const flow = Array.from({ length: 10 }, () => 5);
    const validChunk = buildWaveformChunk({
      fileVersion: 3,
      family: 0,
      familyVersion: 4,
      sessionId: 9,
      timestampSec: Date.UTC(2026, 2, 1, 20, 0, 0) / 1000,
      intervalSeconds: 1,
      signalSamples: [flow],
    });
    const ds2Chunk = buildWaveformChunk({
      fileVersion: 3,
      family: 0,
      familyVersion: 6,
      sessionId: 10,
      timestampSec: Date.UTC(2026, 2, 2, 20, 0, 0) / 1000,
      intervalSeconds: 1,
      signalSamples: [flow],
    });

    const result = parsePrs1Files([
      // Directory A: a valid System One 60-series device.
      { buffer: new TextEncoder().encode('SN=VALIDDEV\n').buffer.slice(0), path: 'P-Series/AAAAAAAA/properties.txt' },
      { buffer: validChunk, path: 'P-Series/AAAAAAAA/P1/00000009.005' },
      // Directory B: DS2-only (PROP.BIN, no plaintext properties file) — must
      // still be excluded even though directory A has a plaintext file.
      { buffer: new ArrayBuffer(16), path: 'P-Series/BBBBBBBB/PROP.BIN' },
      { buffer: ds2Chunk, path: 'P-Series/BBBBBBBB/P1/0000000A.005' },
    ]);

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]!.filePath).toBe('P-Series/AAAAAAAA/P1/00000009.005');
    expect(result.warnings.some((w) => w.includes('DreamStation 2'))).toBe(true);
  });
});

describe('parsePrs1Files — malformed input handling', () => {
  it('skips a truncated chunk with a warning instead of crashing', () => {
    const good = buildWaveformChunk({
      fileVersion: 3,
      family: 0,
      familyVersion: 4,
      sessionId: 1,
      timestampSec: Date.UTC(2026, 2, 1, 20, 0, 0) / 1000,
      intervalSeconds: 1,
      signalSamples: [[1, 2, 3, 4, 5]],
    });
    const truncated = good.slice(0, 10); // shorter than the common header even

    expect(() =>
      parsePrs1Files([
        propertiesFile('TRUNC001'),
        { buffer: truncated, path: 'P-Series/TRUNC001/P1/00000002.005' },
      ])
    ).not.toThrow();

    const result = parsePrs1Files([
      propertiesFile('TRUNC001'),
      { buffer: truncated, path: 'P-Series/TRUNC001/P1/00000002.005' },
    ]);
    expect(result.sessions).toHaveLength(0);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it('skips a session with zero waveform files, never crashes', () => {
    const result = parsePrs1Files([propertiesFile('NOFLOW01')]);
    expect(result.sessions).toHaveLength(0);
  });

  it('rejects a chunk with an invalid file version byte', () => {
    const buf = new ArrayBuffer(30);
    const view = new DataView(buf);
    view.setUint8(0, 9); // invalid fileVersion
    const result = parsePrs1Files([
      propertiesFile('BADVER01'),
      { buffer: buf, path: 'P-Series/BADVER01/P1/00000003.005' },
    ]);
    expect(result.sessions).toHaveLength(0);
  });

  it('rejects a waveform header with zero interval_seconds without crashing', () => {
    const chunk = buildWaveformChunk({
      fileVersion: 3,
      family: 0,
      familyVersion: 4,
      sessionId: 4,
      timestampSec: Date.UTC(2026, 2, 1, 20, 0, 0) / 1000,
      intervalSeconds: 1,
      signalSamples: [[1, 2, 3]],
    });
    const view = new DataView(chunk);
    view.setUint8(17, 0); // stomp interval_seconds to zero
    const result = parsePrs1Files([
      propertiesFile('ZEROINT1'),
      { buffer: chunk, path: 'P-Series/ZEROINT1/P1/00000004.005' },
    ]);
    expect(result.sessions).toHaveLength(0);
  });

  // Opus deep review round 2 item 4: the stored CRC must be read at
  // dataEnd (after the FULL data payload, partial trailing interval
  // included), not right after the last complete interval. Old code read
  // the "CRC" at the wrong offset here and rejected an otherwise-valid
  // chunk.
  it('accepts a chunk whose data payload has a partial trailing interval, reading the CRC at dataEnd', () => {
    const chunk = buildChunkWithPartialInterval({
      sessionId: 501,
      timestampSec: Date.UTC(2026, 2, 1, 20, 0, 0) / 1000,
      samplesPerInterval: 2,
      rawDataBytes: [10, 20, 30, 40, 50], // 2 complete intervals (4 bytes) + 1 partial byte
    });
    const result = parsePrs1Files([
      propertiesFile('PARTIAL1'),
      { buffer: chunk, path: 'P-Series/PARTIAL1/P1/000001F5.005' },
    ]);
    expect(result.sessions).toHaveLength(1);
    // Only the 2 complete intervals (4 bytes) are interpreted as samples —
    // the partial trailing byte is dropped from sample interpretation, but
    // still covered by the CRC check that let the chunk through at all.
    expect(Array.from(result.sessions[0]!.flowData)).toEqual([10, 20, 30, 40]);
  });

  // Opus deep review round 2 item 6: fileVersion must be checked before
  // blockSize is trusted for anything, and a too-small blockSize gets its
  // own accurate warning distinct from "runs past the end of the file".
  it('stops the chunk walk at an unrecognised fileVersion byte, never reading blockSize from it', () => {
    const good = buildWaveformChunk({
      fileVersion: 3, family: 0, familyVersion: 4, sessionId: 5,
      timestampSec: Date.UTC(2026, 2, 1, 20, 0, 0) / 1000, intervalSeconds: 1,
      signalSamples: [[1, 2, 3, 4, 5]],
    });
    const badVersion = new ArrayBuffer(20);
    new DataView(badVersion).setUint8(0, 7); // unrecognised fileVersion
    const file = concatChunks([good, badVersion]);

    const result = parsePrs1Files([
      propertiesFile('BADVER02'),
      { buffer: file, path: 'P-Series/BADVER02/P1/00000005.005' },
    ]);
    expect(result.sessions).toHaveLength(1); // the good leading chunk is still read
    expect(result.warnings.some((w) => w.includes('unrecognised fileVersion byte'))).toBe(true);
  });

  it('warns distinctly when blockSize is smaller than the common header', () => {
    const buf = new ArrayBuffer(COMMON_HEADER_BYTES + 4);
    const view = new DataView(buf);
    view.setUint8(0, 3); // valid fileVersion
    view.setUint16(1, 5, true); // blockSize (5) < 15-byte common header
    const result = parsePrs1Files([
      propertiesFile('SMALLBS1'),
      { buffer: buf, path: 'P-Series/SMALLBS1/P1/00000006.005' },
    ]);
    expect(result.sessions).toHaveLength(0);
    expect(result.warnings.some((w) => w.includes('smaller than the') && w.includes('common header'))).toBe(true);
  });
});

describe('parsePrs1Files — session identity (opus deep review item 4)', () => {
  it('merges the same sessionId split across different P<n> folders into ONE session, not two', () => {
    const flowA = Array.from({ length: 5 }, () => 1);
    const flowB = Array.from({ length: 5 }, () => 2);
    const chunkAStart = Date.UTC(2026, 2, 1, 22, 0, 0) / 1000;
    const chunkA = buildWaveformChunk({
      fileVersion: 3, family: 0, familyVersion: 4, sessionId: 100,
      timestampSec: chunkAStart, intervalSeconds: 1, signalSamples: [flowA],
    });
    // Same sessionId, different P<n> folder, but gap-free (chunkA covers 5
    // samples over 1 interval-second, so chunkB starts right after) — this
    // isolates the P-folder-merge behaviour from gap-splitting (item 5).
    const chunkB = buildWaveformChunk({
      fileVersion: 3, family: 0, familyVersion: 4, sessionId: 100,
      timestampSec: chunkAStart + 1, intervalSeconds: 1, signalSamples: [flowB],
    });

    const result = parsePrs1Files([
      propertiesFile('DUALSESS'),
      { buffer: chunkA, path: 'P-Series/DUALSESS/P1/00000064.005' },
      { buffer: chunkB, path: 'P-Series/DUALSESS/P2/00000064.005' },
    ]);

    // One session-id group spans both P-folders, and the chunks are
    // gap-free, so they join into ONE ParsedSession, not two.
    expect(result.sessions).toHaveLength(1);
    expect(Array.from(result.sessions[0]!.flowData)).toEqual([...flowA, ...flowB]);
  });

  it('keeps two DIFFERENT sessionIds in the same P<n> folder distinct', () => {
    const flowA = Array.from({ length: 5 }, () => 1);
    const flowB = Array.from({ length: 5 }, () => 2);
    const chunkA = buildWaveformChunk({
      fileVersion: 3, family: 0, familyVersion: 4, sessionId: 300,
      timestampSec: Date.UTC(2026, 2, 1, 22, 0, 0) / 1000, intervalSeconds: 1, signalSamples: [flowA],
    });
    const chunkB = buildWaveformChunk({
      fileVersion: 3, family: 0, familyVersion: 4, sessionId: 301,
      timestampSec: Date.UTC(2026, 2, 2, 22, 0, 0) / 1000, intervalSeconds: 1, signalSamples: [flowB],
    });

    const result = parsePrs1Files([
      propertiesFile('TWOSESS0'),
      { buffer: chunkA, path: 'P-Series/TWOSESS0/P1/0000012C.005' },
      { buffer: chunkB, path: 'P-Series/TWOSESS0/P1/0000012D.005' },
    ]);

    expect(result.sessions).toHaveLength(2);
  });
});

describe('parsePrs1Files — detected family majority vote (opus deep review item 5)', () => {
  it('picks the family with the most sessions, not the last one decoded', () => {
    const flow = [0, 0];
    const buildSession = (family: number, familyVersion: number, sessionId: number, day: number) =>
      buildWaveformChunk({
        fileVersion: 3, family, familyVersion, sessionId,
        timestampSec: Date.UTC(2026, 2, day, 21, 0, 0) / 1000, intervalSeconds: 1, signalSamples: [flow],
      });

    const result = parsePrs1Files([
      propertiesFile('MAJORITY'),
      { buffer: buildSession(0, 4, 1, 1), path: 'P-Series/MAJORITY/P1/00000001.005' }, // 60-series
      { buffer: buildSession(0, 4, 2, 2), path: 'P-Series/MAJORITY/P1/00000002.005' }, // 60-series
      { buffer: buildSession(0, 6, 3, 3), path: 'P-Series/MAJORITY/P1/00000003.005' }, // DreamStation, decoded last
    ]);

    expect(result.sessions).toHaveLength(3);
    expect(result.device.model).toBe('Philips Respironics System One (60-series)');
  });

  // Opus deep review round 3 item 1: voting per RUN (not per original
  // session group) let one physical session that happens to split into
  // several runs (a gap or format change — opus round 2 item 5) outvote
  // two other, unsplit sessions of a different family, even though only
  // one real ASV session was ever on the card.
  it('counts one vote per original session group, not per split run, so a single split session cannot outvote two unsplit sessions of another family', () => {
    const flow = [0, 0];
    // One physical BiPAP autoSV session (family 5.0), split into THREE runs
    // via large timing gaps between its own chunks (each gap far exceeds
    // MAX_JOIN_GAP_SECONDS) — one session group, three ParsedSession runs.
    const asvChunkA = buildWaveformChunk({
      fileVersion: 3, family: 5, familyVersion: 0, sessionId: 10,
      timestampSec: 1000, intervalSeconds: 1, signalSamples: [flow],
    });
    const asvChunkB = buildWaveformChunk({
      fileVersion: 3, family: 5, familyVersion: 0, sessionId: 10,
      timestampSec: 1100, intervalSeconds: 1, signalSamples: [flow], // 98s gap from chunkA's end
    });
    const asvChunkC = buildWaveformChunk({
      fileVersion: 3, family: 5, familyVersion: 0, sessionId: 10,
      timestampSec: 1200, intervalSeconds: 1, signalSamples: [flow], // 98s gap from chunkB's end
    });
    const asvFile = concatChunks([asvChunkA, asvChunkB, asvChunkC]);

    const buildDreamStation = (sessionId: number, day: number) =>
      buildWaveformChunk({
        fileVersion: 3, family: 0, familyVersion: 6, sessionId,
        timestampSec: Date.UTC(2026, 2, day, 21, 0, 0) / 1000, intervalSeconds: 1, signalSamples: [flow],
      });

    const result = parsePrs1Files([
      propertiesFile('VOTEGROUP'),
      { buffer: asvFile, path: 'P-Series/VOTEGROUP/P1/0000000A.005' }, // one ASV session -> 3 runs
      { buffer: buildDreamStation(11, 1), path: 'P-Series/VOTEGROUP/P1/0000000B.005' }, // DreamStation session 1
      { buffer: buildDreamStation(12, 2), path: 'P-Series/VOTEGROUP/P1/0000000C.005' }, // DreamStation session 2
    ]);

    // 5 sessions total: 3 from the split ASV group, 1 each from the two
    // unsplit DreamStation sessions.
    expect(result.sessions).toHaveLength(5);
    // Two real DreamStation sessions must outvote the one real ASV session
    // that happened to split into three runs — one vote per GROUP.
    expect(result.device.model).toBe('Philips Respironics DreamStation');
  });
});

describe('looksLikePrs1Card / detectDeviceType', () => {
  it('detects a PRS1 card from the P-Series folder path', () => {
    expect(looksLikePrs1Card(['P-Series/12345678/properties.txt'])).toBe(true);
    expect(looksLikePrs1Card(['DATALOG/20260101/brp.edf'])).toBe(false);
  });

  it('device-detector recognises a PRS1 session-file layout', () => {
    const files = [{ name: '00000064.005', path: 'P-Series/ABCD1234/P1/00000064.005', size: 100 }];
    const result = detectDeviceType(files);
    expect(result.deviceType).toBe('prs1');
  });
});
