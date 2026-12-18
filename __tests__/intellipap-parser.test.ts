import { describe, it, expect } from 'vitest';
import {
  parseIntellipapFiles,
  intellipapSessionNightDate,
  INTELLIPAP_SAMPLING_RATE_HZ,
} from '@/lib/parsers/intellipap-parser';
import { detectDeviceType } from '@/lib/parsers/device-detector';

// ── Synthetic DV6 rolling-buffer fixture builders ────────────
// Every byte below is invented purely from the documented DV6 rolling-buffer
// layout (56-byte header: numRecords at offset 13 as u32 LE, recordStart at
// offset 18 as u32 LE, then a fixed-size record array — see
// lib/parsers/intellipap-parser.ts header comment, sourced from OSCAR's
// intellipap_loader.cpp @ d16e40388d7b4dcbfc97afef85df43c520a03ccb as format
// reference only). No bytes/values from a real IntelliPAP card — none exists
// for this beta family yet.

const DV6_HEADER_BYTES = 56;
const U_REC_BYTES = 9;
const R_REC_BYTES = 117;
const BREATH_SAMPLES_PER_RECORD = 50;

/** OSCAR's convertTime() base: QDateTime(2002-01-01, 00:00:00, UTC).toTime_t(). */
const DEVICE_EPOCH_OFFSET_SEC = Math.floor(Date.UTC(2002, 0, 1, 0, 0, 0) / 1000);

/**
 * A raw device timestamp base large enough that DEVICE_EPOCH_OFFSET_SEC + raw
 * clears the parser's MIN_PLAUSIBLE_EPOCH_SEC floor (year 2010) — small raw
 * values like 1000 would land in early 2002 and be dropped by the
 * implausible-timestamp guard before ever reaching session assembly.
 * 700,000,000s past the 2002-01-01 device epoch lands in spring 2024, safely
 * inside [2010, now+1day].
 */
const BASE_RAW = 700_000_000;

function writeU32LE(bytes: Uint8Array, offset: number, n: number): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint32(offset, n >>> 0, true);
}

/** Builds one physical U.BIN record: beginRaw u32 LE @0, endRaw u32 LE @4, 1 unused byte @8. */
function buildURecord(beginRaw: number, endRaw: number): Uint8Array {
  const rec = new Uint8Array(U_REC_BYTES);
  writeU32LE(rec, 0, beginRaw);
  writeU32LE(rec, 4, endRaw);
  return rec;
}

/** Builds one physical R.BIN record: tsRaw u32 LE @0, 50x int16 LE breath @4, pressure1/2 u8 @104/@105. */
function buildRRecord(tsRaw: number, breath: number[], pressure1: number, pressure2: number): Uint8Array {
  const rec = new Uint8Array(R_REC_BYTES);
  writeU32LE(rec, 0, tsRaw);
  const view = new DataView(rec.buffer, rec.byteOffset, rec.byteLength);
  for (let i = 0; i < BREATH_SAMPLES_PER_RECORD; i++) {
    view.setInt16(4 + i * 2, breath[i] ?? 0, true);
  }
  rec[104] = pressure1;
  rec[105] = pressure2;
  return rec;
}

/**
 * Assembles a rolling-buffer file: 56-byte header (numRecords, recordStart,
 * and the single-byte declared record length at offset 17 — DV6_HEADER_REC
 * in the reference loader) followed by `physicalRecords` laid out in
 * physical-slot order (index 0..n-1 as stored on the card, NOT chronological
 * order — recordStart tells the reader which physical slot is chronologically
 * oldest). Defaults the header's declared record length to the real
 * `recordLength` so every existing fixture matches by construction; pass
 * `headerRecordLengthOverride` to build a mismatching-header fixture on
 * purpose (fix-round item 5).
 */
function buildRollingFile(
  physicalRecords: Uint8Array[],
  recordLength: number,
  recordStart: number,
  headerNumRecordsOverride?: number,
  headerRecordLengthOverride?: number,
): ArrayBuffer {
  const header = new Uint8Array(DV6_HEADER_BYTES);
  writeU32LE(header, 13, headerNumRecordsOverride ?? physicalRecords.length);
  header[17] = headerRecordLengthOverride ?? recordLength;
  writeU32LE(header, 18, recordStart);
  const body = new Uint8Array(physicalRecords.length * recordLength);
  physicalRecords.forEach((rec, i) => body.set(rec, i * recordLength));
  const out = new Uint8Array(header.length + body.length);
  out.set(header, 0);
  out.set(body, header.length);
  return out.buffer;
}

/** VER.BIN: NUL-delimited text, field[1] = serial, field[2] = model-number string. */
function buildVerBin(serial: string, modelRaw: string): ArrayBuffer {
  const text = ['', serial, modelRaw].join('\0');
  return new TextEncoder().encode(text).buffer;
}

function files(entries: { buffer: ArrayBuffer; path: string }[]) {
  return entries;
}

// ── parseIntellipapFiles — hand-computed known-answer fixture ─

describe('parseIntellipapFiles — hand-computed known-answer fixture', () => {
  it('decodes flow (gain 0.01), pressure sample-and-hold (gain 0.1), duration and wall-clock date from one session', () => {
    // Session window: begins 1000s after the device epoch, ends 1004s after
    // (2 records x 2s frames = 4s window).
    const beginRaw = BASE_RAW;
    const endRaw = BASE_RAW + 4;
    const uBuf = buildRollingFile([buildURecord(beginRaw, endRaw)], U_REC_BYTES, 0);

    // Two R.BIN records inside [beginSec, endSec]: raw ts 1000 and 1002.
    // breath[0] = 500 (raw int16) -> 500 * 0.01 = 5.00 L/min (flowData[0]).
    // breath[49] = -300 -> -300 * 0.01 = -3.00 L/min (flowData[49]).
    // pressure1 = 80 -> 80 * 0.1 = 8.0 cmH2O, held across k=0..24.
    // pressure2 = 120 -> 120 * 0.1 = 12.0 cmH2O, held across k=25..49.
    const breath1 = Array(BREATH_SAMPLES_PER_RECORD).fill(0);
    breath1[0] = 500;
    breath1[49] = -300;
    const rec1 = buildRRecord(BASE_RAW, breath1, 80, 120);
    const breath2 = Array(BREATH_SAMPLES_PER_RECORD).fill(1);
    const rec2 = buildRRecord(BASE_RAW + 2, breath2, 80, 120);
    const rBuf = buildRollingFile([rec1, rec2], R_REC_BYTES, 0);

    const verBuf = buildVerBin('SN123456', 'DV64D');

    const { sessions, device, warnings } = parseIntellipapFiles(files([
      { buffer: uBuf, path: 'DV6/U.BIN' },
      { buffer: rBuf, path: 'DV6/R.BIN' },
      { buffer: verBuf, path: 'DV6/VER.BIN' },
    ]));

    expect(sessions).toHaveLength(1);
    const s = sessions[0]!;

    // Flow: gain 0.01 applied directly to the raw int16.
    expect(s.flowData).toHaveLength(2 * BREATH_SAMPLES_PER_RECORD);
    expect(s.flowData[0]).toBeCloseTo(5.0, 6);
    expect(s.flowData[49]).toBeCloseTo(-3.0, 6);
    expect(s.flowData[50]).toBeCloseTo(0.01, 6); // second record, breath[0]=1

    // Pressure: intra-frame sample-and-hold, p1 for k<25, p2 for k>=25, per record.
    expect(s.pressureData).not.toBeNull();
    expect(s.pressureData![0]).toBeCloseTo(8.0, 6);
    expect(s.pressureData![24]).toBeCloseTo(8.0, 6);
    expect(s.pressureData![25]).toBeCloseTo(12.0, 6);
    expect(s.pressureData![49]).toBeCloseTo(12.0, 6);

    // Sampling rate and duration: 50 samples / 2s = 25 Hz; 2 records * 2s = 4s.
    expect(s.samplingRate).toBe(INTELLIPAP_SAMPLING_RATE_HZ);
    expect(s.samplingRate).toBe(25);
    expect(s.durationSeconds).toBe(4);

    // Wall-clock date: correctedEpochSec = DEVICE_EPOCH_OFFSET_SEC + 1000 (first
    // matched record's raw ts), read via UTC accessors, rebuilt as a LOCAL Date —
    // independently recomputed here from the documented formula, not from the
    // parser's own internals.
    const correctedEpochSec = DEVICE_EPOCH_OFFSET_SEC + BASE_RAW;
    const expectedUtc = new Date(correctedEpochSec * 1000);
    expect(s.recordingDate.getFullYear()).toBe(expectedUtc.getUTCFullYear());
    expect(s.recordingDate.getMonth()).toBe(expectedUtc.getUTCMonth());
    expect(s.recordingDate.getDate()).toBe(expectedUtc.getUTCDate());
    expect(s.recordingDate.getHours()).toBe(expectedUtc.getUTCHours());
    expect(s.recordingDate.getMinutes()).toBe(expectedUtc.getUTCMinutes());
    expect(s.recordingDate.getSeconds()).toBe(expectedUtc.getUTCSeconds());

    // machineEvents intentionally undefined — E.BIN is not parsed.
    expect(s.machineEvents).toBeUndefined();

    // Device identity: DV64D is a KNOWN_TESTED_MODELS entry.
    expect(device.model).toBe('DeVilbiss IntelliPAP DV64D');
    expect(device.untestedModel).toBe(false);
    expect(device.serial).toBe('SN123456');

    expect(warnings).toEqual([]);
  });
});

// ── VER.BIN — device identity ─────────────────────────────────

describe('parseIntellipapFiles — VER.BIN device identity', () => {
  const uBuf = buildRollingFile([buildURecord(BASE_RAW, BASE_RAW + 4)], U_REC_BYTES, 0);
  const rBuf = buildRollingFile(
    [buildRRecord(BASE_RAW, Array(50).fill(0), 0, 0)],
    R_REC_BYTES,
    0,
  );

  it('flags an unrecognised model string as untested, not guessed', () => {
    const verBuf = buildVerBin('SN999', 'DV99Z');
    const { device } = parseIntellipapFiles(files([
      { buffer: uBuf, path: 'DV6/U.BIN' },
      { buffer: rBuf, path: 'DV6/R.BIN' },
      { buffer: verBuf, path: 'DV6/VER.BIN' },
    ]));
    expect(device.untestedModel).toBe(true);
    expect(device.model).toBe('DeVilbiss IntelliPAP (untested model DV99Z)');
    expect(device.serial).toBe('SN999');
  });

  it('recognises every KNOWN_TESTED_MODELS entry case-insensitively', () => {
    for (const m of ['DV64D', 'dv64e', 'Dv63E']) {
      const verBuf = buildVerBin('SN1', m);
      const { device } = parseIntellipapFiles(files([
        { buffer: uBuf, path: 'DV6/U.BIN' },
        { buffer: rBuf, path: 'DV6/R.BIN' },
        { buffer: verBuf, path: 'DV6/VER.BIN' },
      ]));
      expect(device.untestedModel).toBe(false);
    }
  });

  it('warns and returns an untested-model placeholder when VER.BIN is entirely missing', () => {
    const { device, warnings } = parseIntellipapFiles(files([
      { buffer: uBuf, path: 'DV6/U.BIN' },
      { buffer: rBuf, path: 'DV6/R.BIN' },
    ]));
    expect(device.model).toBe('DeVilbiss IntelliPAP (untested model)');
    expect(device.untestedModel).toBe(true);
    expect(warnings.some((w) => w.includes('no VER.BIN found'))).toBe(true);
  });
});

// ── Circular-buffer wraparound (recordStart mid-array) ────────

describe('parseIntellipapFiles — rolling-buffer wraparound', () => {
  it('reads records in chronological order starting from recordStart, wrapping past the array end', () => {
    // 3 physical U.BIN slots, chronologically oldest is slot 1 (recordStart=1):
    // physical order [newest-ish, OLDEST, middle] -> chronological [OLDEST, middle, newest-ish]
    const slot0 = buildURecord(BASE_RAW + 2000, BASE_RAW + 2004); // newest
    const slot1 = buildURecord(BASE_RAW, BASE_RAW + 4); // oldest (recordStart points here)
    const slot2 = buildURecord(BASE_RAW + 1000, BASE_RAW + 1004); // middle
    const uBuf = buildRollingFile([slot0, slot1, slot2], U_REC_BYTES, 1);

    // One R.BIN record inside the oldest window only, so exactly one session
    // should form and it must carry the OLDEST window's begin time — proving
    // recordStart-based reordering, not raw physical-slot order.
    const rBuf = buildRollingFile(
      [buildRRecord(BASE_RAW, Array(50).fill(0), 0, 0)],
      R_REC_BYTES,
      0,
    );

    const { sessions, warnings } = parseIntellipapFiles(files([
      { buffer: uBuf, path: 'DV6/U.BIN' },
      { buffer: rBuf, path: 'DV6/R.BIN' },
    ]));

    // Only the oldest window (1000-1004) has a matching record; the other two
    // (2000-2004, 3000-3004) find none and are skipped with a warning.
    expect(sessions).toHaveLength(1);
    const correctedEpochSec = DEVICE_EPOCH_OFFSET_SEC + BASE_RAW;
    const expectedUtc = new Date(correctedEpochSec * 1000);
    expect(sessions[0]!.recordingDate.getHours()).toBe(expectedUtc.getUTCHours());
    // The other two windows (2000-2004, 3000-3004) find no matching record
    // and are collapsed into one summary warning, not one warning per window.
    expect(warnings.some((w) => w.includes('2') && w.includes('no matching waveform records'))).toBe(true);
  });

  it('reads R.BIN records in recordStart order too, not physical-slot order', () => {
    // 3 physical R.BIN slots, chronologically oldest is slot 1 (recordStart=1),
    // mirroring the U.BIN wraparound test above but on the waveform file. If
    // recordStart were ignored for R.BIN, the reader would walk slots
    // 0,1,2 in physical order and start from the record timestamped
    // BASE_RAW+2000 instead of the true oldest (BASE_RAW) — the monotonic
    // out-of-sequence filter would then drop the other two as non-increasing,
    // collapsing 3 records to 1 and producing the wrong session count/timing.
    const uBuf = buildRollingFile(
      [buildURecord(BASE_RAW, BASE_RAW + 3000)],
      U_REC_BYTES,
      0,
    );
    const slot0 = buildRRecord(BASE_RAW + 2000, Array(50).fill(0), 0, 0); // newest
    const slot1 = buildRRecord(BASE_RAW, Array(50).fill(0), 0, 0); // oldest (recordStart points here)
    const slot2 = buildRRecord(BASE_RAW + 1000, Array(50).fill(0), 0, 0); // middle
    const rBuf = buildRollingFile([slot0, slot1, slot2], R_REC_BYTES, 1);

    const { sessions } = parseIntellipapFiles(files([
      { buffer: uBuf, path: 'DV6/U.BIN' },
      { buffer: rBuf, path: 'DV6/R.BIN' },
    ]));

    // All 3 records fall inside the single U.BIN window and are >
    // FRAME_DURATION_SEC apart (1000s gaps), so read in true chronological
    // order they form 3 separate one-record segments/sessions. Read in
    // physical-slot order (ignoring recordStart) they would instead fail the
    // monotonic filter and collapse to a single session.
    expect(sessions).toHaveLength(3);
    const correctedEpochSec = DEVICE_EPOCH_OFFSET_SEC + BASE_RAW;
    const expectedUtc = new Date(correctedEpochSec * 1000);
    expect(sessions[0]!.recordingDate.getHours()).toBe(expectedUtc.getUTCHours());
    expect(sessions[0]!.recordingDate.getMinutes()).toBe(expectedUtc.getUTCMinutes());
  });
});

// ── Device clock set back mid-buffer (BLOCK fix) ────────────────

describe('parseIntellipapFiles — device clock set back over existing data', () => {
  it('does not interleave two overlapping-by-clock-value windows; drops the out-of-sequence tail instead of sorting it in', () => {
    // Window A: 22:00-23:00 (raw 0..1800, 900 two-second frames).
    // Clock is then set back 1h: window B: 22:30-23:30 by the (now-wrong)
    // clock, i.e. raw 1800..3600 relative to A's raw origin but written
    // AFTER A in physical/recordStart order. If R.BIN records were sorted by
    // tsSec (the old behaviour), B's records (tsSec in A's own 22:30-23:00
    // sub-range) would interleave with A's tail, inflating A's apparent
    // session length past its own 3600s window (the bug: "5402s inside a
    // 3600s window"). Reading in write order and dropping non-monotonic
    // records instead keeps A intact and discards B's overlapping tail.
    const aBeginRaw = BASE_RAW;
    const aEndRaw = BASE_RAW + 3600; // 22:00-23:00, 1h
    const bBeginRaw = BASE_RAW + 1800; // clock set back 1h: 22:30 by wall clock
    const bEndRaw = BASE_RAW + 5400; // 23:30 by wall clock (device raw keeps counting up)

    const uBuf = buildRollingFile(
      [buildURecord(aBeginRaw, aEndRaw), buildURecord(bBeginRaw, bEndRaw)],
      U_REC_BYTES,
      0,
    );

    // Build A's records every 2s from aBeginRaw to aEndRaw (write order:
    // physically first). Then B's records every 2s from bBeginRaw to bEndRaw
    // (write order: physically after A, but their raw ts values fall inside
    // A's own range for the first 1800s of B — the interleaving hazard).
    const aRecs: Uint8Array[] = [];
    for (let t = aBeginRaw; t < aEndRaw; t += 2) {
      aRecs.push(buildRRecord(t, Array(50).fill(0), 0, 0));
    }
    const bRecs: Uint8Array[] = [];
    for (let t = bBeginRaw; t < bEndRaw; t += 2) {
      bRecs.push(buildRRecord(t, Array(50).fill(0), 0, 0));
    }
    const rBuf = buildRollingFile([...aRecs, ...bRecs], R_REC_BYTES, 0);

    const { sessions, warnings } = parseIntellipapFiles(files([
      { buffer: uBuf, path: 'DV6/U.BIN' },
      { buffer: rBuf, path: 'DV6/R.BIN' },
    ]));

    // Window A keeps essentially its own ~3600s of data (at most one boundary
    // record over, from the monotonic filter's inclusive endSec check), never
    // inflated to the old bug's 5402s from B's overlapping tail interleaving
    // in by clock value.
    const sessionA = sessions.reduce((longest, s) => (s.durationSeconds > longest.durationSeconds ? s : longest));
    expect(sessionA.durationSeconds).toBeLessThanOrEqual(3602);
    expect(sessionA.durationSeconds).not.toBe(5402);

    // The out-of-sequence portion of B (the part whose tsSec collides with
    // A's already-kept range) is dropped and reported, never silently
    // reordered into A.
    expect(warnings.some((w) => w.includes('out of chronological sequence'))).toBe(true);
  });
});

// ── In-session gap split (SHOULD fix) ────────────────────────────

describe('parseIntellipapFiles — a gap inside one U.BIN window splits into separate sessions', () => {
  it('does not splice two non-contiguous record clusters into one session', () => {
    // One U.BIN window 01:00-02:00 (raw 0..3600). Records only at 01:00-01:10
    // (raw 0..600) and 01:40-01:50 (raw 2400..3000) — a 1400s real gap in the
    // middle (mask off then on again). The old code spliced these into one
    // 1200s (600 records * 2s) session as if continuous; the fix must start a
    // new session at any gap over FRAME_DURATION_SEC (2s).
    const winBeginRaw = BASE_RAW;
    const winEndRaw = BASE_RAW + 3600;
    const uBuf = buildRollingFile([buildURecord(winBeginRaw, winEndRaw)], U_REC_BYTES, 0);

    const clusterA: Uint8Array[] = [];
    for (let t = winBeginRaw; t < winBeginRaw + 600; t += 2) {
      clusterA.push(buildRRecord(t, Array(50).fill(0), 0, 0));
    }
    const clusterB: Uint8Array[] = [];
    for (let t = winBeginRaw + 2400; t < winBeginRaw + 3000; t += 2) {
      clusterB.push(buildRRecord(t, Array(50).fill(0), 0, 0));
    }
    const rBuf = buildRollingFile([...clusterA, ...clusterB], R_REC_BYTES, 0);

    const { sessions } = parseIntellipapFiles(files([
      { buffer: uBuf, path: 'DV6/U.BIN' },
      { buffer: rBuf, path: 'DV6/R.BIN' },
    ]));

    // Two separate sessions, not one 1200s splice.
    expect(sessions).toHaveLength(2);
    const durations = sessions.map((s) => s.durationSeconds).sort((a, b) => a - b);
    expect(durations).toEqual([600, 600]);
    expect(sessions.every((s) => s.durationSeconds !== 1200)).toBe(true);
  });
});

// ── One corrupt record poisoning the monotonic filter (SHOULD fix) ─

describe('parseIntellipapFiles — one corrupt record with a plausible later timestamp', () => {
  it('keeps OSCAR\'s drop rule but emits a distinct loud warning once the dropped share exceeds 5%', () => {
    // 300 records at a steady 2s cadence, except record index 10 which is
    // corrupted to a plausible-but-wrong FAR LATER timestamp. Once that
    // record is kept, prevTs jumps far ahead and every genuine record after
    // it (289 of them) reads as "out of sequence" and is dropped under the
    // monotonic filter — reproducing the reviewer's exact "289 of 300"
    // finding from one bad record, not a real clock reset.
    // The corrupt offset (50,000s) and window span (86,000s) both stay under
    // MAX_SESSION_SEC (24h = 86,400s) so the window itself is not dropped as
    // an implausible/oversized U.BIN record.
    const N = 300;
    const CORRUPT_INDEX = 10;
    const recs: Uint8Array[] = [];
    for (let i = 0; i < N; i++) {
      const t = i === CORRUPT_INDEX ? BASE_RAW + 50_000 : BASE_RAW + i * 2;
      recs.push(buildRRecord(t, Array(50).fill(0), 0, 0));
    }
    const rBuf = buildRollingFile(recs, R_REC_BYTES, 0);
    const uBuf = buildRollingFile([buildURecord(BASE_RAW - 10, BASE_RAW + 86_000)], U_REC_BYTES, 0);

    const { sessions, warnings } = parseIntellipapFiles(files([
      { buffer: uBuf, path: 'DV6/U.BIN' },
      { buffer: rBuf, path: 'DV6/R.BIN' },
    ]));

    // OSCAR's drop rule is unchanged: only the 11 genuinely-kept records
    // (indices 0-9 plus the corrupt one) ever become session data — the 289
    // dropped records must NOT reappear anywhere.
    const totalSamples = sessions.reduce((sum, s) => sum + s.flowData.length, 0);
    expect(totalSamples).toBe(11 * BREATH_SAMPLES_PER_RECORD);

    // The routine per-file count warning still fires...
    expect(warnings.some((w) => w.includes('289') && w.includes('out of chronological sequence'))).toBe(true);
    // ...and a DISTINCT, louder warning fires because 289/300 (96.3%) is far
    // above the 5% threshold — this is the one that must always reach
    // Sentry regardless of the routine filter.
    expect(
      warnings.some(
        (w) => w.includes('96.3%') && w.includes('289') && w.includes('300') && w.includes('likely one corrupt record'),
      ),
    ).toBe(true);
  });

  it('does not emit the loud high-drop-share warning when the dropped share stays under 5%', () => {
    // 300 clean records, no corruption at all: 0% dropped, well under 5%.
    const N = 300;
    const recs: Uint8Array[] = [];
    for (let i = 0; i < N; i++) recs.push(buildRRecord(BASE_RAW + i * 2, Array(50).fill(0), 0, 0));
    const rBuf = buildRollingFile(recs, R_REC_BYTES, 0);
    const uBuf = buildRollingFile([buildURecord(BASE_RAW - 10, BASE_RAW + 1000)], U_REC_BYTES, 0);

    const { warnings } = parseIntellipapFiles(files([
      { buffer: uBuf, path: 'DV6/U.BIN' },
      { buffer: rBuf, path: 'DV6/R.BIN' },
    ]));

    expect(warnings.some((w) => w.includes('likely one corrupt record'))).toBe(false);
  });

  it('flags a single out-of-sequence record in a small file (verifier check): drop share over 5%, loud warning, never routine for Sentry', () => {
    // A small file (12 records) is the realistic worst case for the 5%
    // threshold: a single bad record already clears it (1/12 = 8.3%), unlike
    // the 300-record case above where a single drop (0.3%) would not. Here
    // exactly ONE record is out of sequence — a single backward jump, not a
    // cascade — so only that one record drops and the rest parse normally.
    const N = 12;
    const CORRUPT_INDEX = 6;
    const recs: Uint8Array[] = [];
    for (let i = 0; i < N; i++) {
      // Index 6 jumps backward to BASE_RAW (same as index 0), well behind
      // the previous kept record's timestamp (index 5: BASE_RAW + 10) — a
      // single out-of-sequence record, not a forward poison that cascades.
      const t = i === CORRUPT_INDEX ? BASE_RAW : BASE_RAW + i * 2;
      recs.push(buildRRecord(t, Array(50).fill(0), 0, 0));
    }
    const rBuf = buildRollingFile(recs, R_REC_BYTES, 0);
    const uBuf = buildRollingFile([buildURecord(BASE_RAW - 10, BASE_RAW + 40)], U_REC_BYTES, 0);

    const { sessions, warnings } = parseIntellipapFiles(files([
      { buffer: uBuf, path: 'DV6/U.BIN' },
      { buffer: rBuf, path: 'DV6/R.BIN' },
    ]));

    // Exactly one record dropped, the other 11 kept and only 11.
    const totalSamples = sessions.reduce((sum, s) => sum + s.flowData.length, 0);
    expect(totalSamples).toBe(11 * BREATH_SAMPLES_PER_RECORD);

    // Drop share is 1/12 = 8.3%, over the 5% threshold, so the loud warning
    // must fire even though only a single record was dropped.
    const loud = warnings.find(
      (w) => w.includes('8.3%') && w.includes('1') && w.includes('12') && w.includes('likely one corrupt record'),
    );
    expect(loud).toBeDefined();

    // The routine per-file out-of-sequence warning also fires...
    const routineText = warnings.find((w) => w.includes('out of chronological sequence') && w.includes('dropped.'));
    expect(routineText).toBeDefined();

    // ...but neither warning may ever be classed as routine for Sentry
    // purposes — mirrors isRoutineIntellipapWarning as unit-tested in
    // analysis-orchestrator.test.ts (lib/analysis-orchestrator.ts
    // reportWorkerWarning): a warning is routine only when its checkpoint is
    // intellipap_parse_warning, it does NOT mention "out of chronological
    // sequence", and it mentions "dropped." or the empty-window text.
    function isRoutineIntellipapWarning(detail: string): boolean {
      return (
        !detail.includes('out of chronological sequence') &&
        (detail.includes('dropped.') || detail.includes('no matching waveform records, skipped.'))
      );
    }
    expect(isRoutineIntellipapWarning(loud!)).toBe(false);
    expect(isRoutineIntellipapWarning(routineText!)).toBe(false);
  });
});

// ── Forced split after a dropped-record run, even with no timestamp gap (NIT fix) ─

describe('parseIntellipapFiles — a dropped-record run forces a session split even when the surviving timestamps look contiguous', () => {
  it('splits at the clock-rollback boundary instead of splicing two real-time segments into one session', () => {
    // Simulates a small "DST-style" rollback: 3 records at a steady 2s
    // cadence (200, 202, 204), then the clock is set back 4s and the SAME
    // cadence restarts from 200 again, overlapping the tail before catching
    // up and continuing past it (200, 202, 204, 206, 208). The monotonic
    // filter drops the two strictly-earlier repeats (200, 202) and KEEPS the
    // repeated 204 (equal timestamp, fix-round item 4), whose gap from the
    // previous kept 204 is 0s — under FRAME_DURATION_SEC, so the plain
    // timestamp-gap check alone would splice pre- and post-rollback data
    // into one seamless session. The afterDrop flag must force a split there
    // regardless.
    const preRollback = [200, 202, 204];
    const postRollback = [200, 202, 204, 206, 208];
    const recs = [...preRollback, ...postRollback].map((offset) =>
      buildRRecord(BASE_RAW + offset, Array(50).fill(0), 0, 0),
    );
    const rBuf = buildRollingFile(recs, R_REC_BYTES, 0);
    const uBuf = buildRollingFile([buildURecord(BASE_RAW + 150, BASE_RAW + 250)], U_REC_BYTES, 0);

    const { sessions } = parseIntellipapFiles(files([
      { buffer: uBuf, path: 'DV6/U.BIN' },
      { buffer: rBuf, path: 'DV6/R.BIN' },
    ]));

    // 2 sessions of 3 records (6s) each: [200,202,204(pre)] and
    // [204(post, the kept repeat),206,208] — never one 12s splice.
    expect(sessions).toHaveLength(2);
    const durations = sessions.map((s) => s.durationSeconds).sort((a, b) => a - b);
    expect(durations).toEqual([6, 6]);
    expect(sessions.every((s) => s.durationSeconds !== 12)).toBe(true);
  });
});

// ── Equal timestamps are kept, matching OSCAR (NIT fix) ──────────

describe('parseIntellipapFiles — a repeated (equal) R.BIN timestamp is kept, not dropped', () => {
  it('keeps both records of an exact timestamp repeat, matching the reference loader\'s strict-less-than drop rule', () => {
    const recs = [
      buildRRecord(BASE_RAW + 300, Array(50).fill(0), 0, 0),
      buildRRecord(BASE_RAW + 300, Array(50).fill(0), 0, 0), // exact repeat
    ];
    const rBuf = buildRollingFile(recs, R_REC_BYTES, 0);
    const uBuf = buildRollingFile([buildURecord(BASE_RAW + 250, BASE_RAW + 350)], U_REC_BYTES, 0);

    const { sessions, warnings } = parseIntellipapFiles(files([
      { buffer: uBuf, path: 'DV6/U.BIN' },
      { buffer: rBuf, path: 'DV6/R.BIN' },
    ]));

    expect(sessions).toHaveLength(1);
    // Both records kept (2 * 50 flow samples), never dropped as out-of-sequence.
    expect(sessions[0]!.durationSeconds).toBe(4);
    expect(warnings.some((w) => w.includes('out of chronological sequence'))).toBe(false);
  });
});

// ── Header-declared record length sanity check (NIT fix) ─────────

describe('parseIntellipapFiles — header-declared record length mismatch', () => {
  it('warns when R.BIN\'s header byte 17 does not read 117', () => {
    const rBuf = buildRollingFile(
      [buildRRecord(BASE_RAW, Array(50).fill(0), 0, 0)],
      R_REC_BYTES,
      0,
      undefined,
      42, // wrong declared record length
    );
    const uBuf = buildRollingFile([buildURecord(BASE_RAW, BASE_RAW + 4)], U_REC_BYTES, 0);

    const { warnings } = parseIntellipapFiles(files([
      { buffer: uBuf, path: 'DV6/U.BIN' },
      { buffer: rBuf, path: 'DV6/R.BIN' },
    ]));

    expect(
      warnings.some((w) => w.includes('R.BIN') && w.includes('42') && w.includes('expected 117')),
    ).toBe(true);
  });

  it('warns when U.BIN\'s header byte 17 does not read 9', () => {
    const uBuf = buildRollingFile(
      [buildURecord(BASE_RAW, BASE_RAW + 4)],
      U_REC_BYTES,
      0,
      undefined,
      55, // wrong declared record length
    );
    const rBuf = buildRollingFile([buildRRecord(BASE_RAW, Array(50).fill(0), 0, 0)], R_REC_BYTES, 0);

    const { warnings } = parseIntellipapFiles(files([
      { buffer: uBuf, path: 'DV6/U.BIN' },
      { buffer: rBuf, path: 'DV6/R.BIN' },
    ]));

    expect(
      warnings.some((w) => w.includes('U.BIN') && w.includes('55') && w.includes('expected 9')),
    ).toBe(true);
  });
});

// ── Plausibility guards ────────────────────────────────────────

describe('parseIntellipapFiles — implausible-timestamp guard', () => {
  it('drops a zero-filled/implausible U.BIN record (raw 0 -> epoch year 2002, before the 2010 floor) and warns', () => {
    const goodU = buildURecord(BASE_RAW, BASE_RAW + 4);
    const zeroU = buildURecord(0, 0); // unwritten circular-buffer slot
    const uBuf = buildRollingFile([goodU, zeroU], U_REC_BYTES, 0);
    const rBuf = buildRollingFile(
      [buildRRecord(BASE_RAW, Array(50).fill(0), 0, 0)],
      R_REC_BYTES,
      0,
    );

    const { sessions, warnings } = parseIntellipapFiles(files([
      { buffer: uBuf, path: 'DV6/U.BIN' },
      { buffer: rBuf, path: 'DV6/R.BIN' },
    ]));

    expect(sessions).toHaveLength(1); // only the plausible window survives
    expect(warnings.some((w) => w.includes('U.BIN') && w.includes('implausible') && w.includes('1'))).toBe(true);
  });

  it('drops an end-before-begin U.BIN record as implausible', () => {
    const badU = buildURecord(BASE_RAW + 2000, BASE_RAW + 1000); // end precedes begin
    const uBuf = buildRollingFile([badU], U_REC_BYTES, 0);
    const rBuf = buildRollingFile(
      [buildRRecord(BASE_RAW + 1500, Array(50).fill(0), 0, 0)],
      R_REC_BYTES,
      0,
    );
    const { sessions, warnings } = parseIntellipapFiles(files([
      { buffer: uBuf, path: 'DV6/U.BIN' },
      { buffer: rBuf, path: 'DV6/R.BIN' },
    ]));
    expect(sessions).toHaveLength(0);
    expect(warnings.some((w) => w.includes('U.BIN contained no plausible session windows'))).toBe(true);
  });
});

// ── Missing files ──────────────────────────────────────────────

describe('parseIntellipapFiles — missing required files', () => {
  it('returns no sessions and a warning when U.BIN is missing', () => {
    const rBuf = buildRollingFile(
      [buildRRecord(BASE_RAW, Array(50).fill(0), 0, 0)],
      R_REC_BYTES,
      0,
    );
    const { sessions, warnings } = parseIntellipapFiles(files([
      { buffer: rBuf, path: 'DV6/R.BIN' },
    ]));
    expect(sessions).toHaveLength(0);
    expect(warnings.some((w) => w.includes('missing U.BIN or R.BIN'))).toBe(true);
  });

  it('returns no sessions and a warning when R.BIN is missing', () => {
    const uBuf = buildRollingFile([buildURecord(BASE_RAW, BASE_RAW + 4)], U_REC_BYTES, 0);
    const { sessions, warnings } = parseIntellipapFiles(files([
      { buffer: uBuf, path: 'DV6/U.BIN' },
    ]));
    expect(sessions).toHaveLength(0);
    expect(warnings.some((w) => w.includes('missing U.BIN or R.BIN'))).toBe(true);
  });
});

// ── intellipapSessionNightDate — noon-cutoff bucketing ─────────

describe('intellipapSessionNightDate', () => {
  it('assigns a pre-noon session to the previous calendar date', () => {
    expect(intellipapSessionNightDate(new Date(2026, 0, 15, 6, 0, 0))).toBe('2026-01-14');
  });

  it('assigns a post-noon session to the current calendar date', () => {
    expect(intellipapSessionNightDate(new Date(2026, 0, 15, 22, 0, 0))).toBe('2026-01-15');
  });

  it('assigns exactly noon to the current calendar date (hour < 12 boundary)', () => {
    expect(intellipapSessionNightDate(new Date(2026, 0, 15, 12, 0, 0))).toBe('2026-01-15');
  });
});

// ── Timezone robustness ─────────────────────────────────────────
// intellipapWallClockDate reads the corrected epoch's calendar fields via UTC
// accessors (timezone-independent) then rebuilds via the LOCAL Date
// constructor, so the resulting Y/M/D/H/M/S must be identical regardless of
// process TZ. This file cannot flip process.env.TZ mid-run and have it
// retroactively apply to an already-started worker, so the actual TZ
// coverage is enforced at the gate level, not inside this file: the fix-round
// gate runs this whole suite three times as separate processes, under
// TZ=UTC, TZ=America/New_York and TZ=Australia/Sydney, and this test's
// UTC-accessor-derived expectation must match in all three (a regression to
// reading local calendar fields straight from a UTC-based Date would fail
// under the non-UTC runs).
describe('parseIntellipapFiles — wall-clock date is TZ-independent by construction', () => {
  it('derives identical Y/M/D/H/M/S fields from the same raw timestamp as the documented UTC-based formula', () => {
    const beginRaw = BASE_RAW + 5_000_000;
    const uBuf = buildRollingFile([buildURecord(beginRaw, beginRaw + 4)], U_REC_BYTES, 0);
    const rBuf = buildRollingFile(
      [buildRRecord(beginRaw, Array(50).fill(0), 0, 0)],
      R_REC_BYTES,
      0,
    );
    const { sessions } = parseIntellipapFiles(files([
      { buffer: uBuf, path: 'DV6/U.BIN' },
      { buffer: rBuf, path: 'DV6/R.BIN' },
    ]));
    expect(sessions).toHaveLength(1);
    const correctedEpochSec = DEVICE_EPOCH_OFFSET_SEC + beginRaw;
    const expectedUtc = new Date(correctedEpochSec * 1000);
    const d = sessions[0]!.recordingDate;
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()]).toEqual([
      expectedUtc.getUTCFullYear(),
      expectedUtc.getUTCMonth(),
      expectedUtc.getUTCDate(),
      expectedUtc.getUTCHours(),
      expectedUtc.getUTCMinutes(),
      expectedUtc.getUTCSeconds(),
    ]);
  });
});

// ── device-detector — DeVilbiss IntelliPAP DV6 recognition ─────

describe('detectDeviceType — DeVilbiss IntelliPAP DV6', () => {
  it('recognises a DV6/ folder containing SET.BIN', () => {
    const files = [
      { name: 'SET.BIN', path: 'SDCARD/DV6/SET.BIN', size: 500 },
      { name: 'R.BIN', path: 'SDCARD/DV6/R.BIN', size: 50000 },
    ];
    const result = detectDeviceType(files);
    expect(result.deviceType).toBe('intellipap');
    expect(result.deviceLabel).toBe('DeVilbiss IntelliPAP');
  });

  it('does NOT recognise a DV6 folder without SET.BIN', () => {
    const files = [{ name: 'R.BIN', path: 'DV6/R.BIN', size: 50000 }];
    const result = detectDeviceType(files);
    expect(result.deviceType).not.toBe('intellipap');
  });

  it('does NOT recognise SET.BIN outside a DV6 folder', () => {
    const files = [{ name: 'SET.BIN', path: 'SOMEOTHER/SET.BIN', size: 500 }];
    const result = detectDeviceType(files);
    expect(result.deviceType).not.toBe('intellipap');
  });

  it('recognises the DV6 folder selected as the card root itself (no parent segment)', () => {
    const files = [
      { name: 'SET.BIN', path: 'DV6/SET.BIN', size: 500 },
      { name: 'R.BIN', path: 'DV6/R.BIN', size: 50000 },
    ];
    const result = detectDeviceType(files);
    expect(result.deviceType).toBe('intellipap');
    expect(result.deviceLabel).toBe('DeVilbiss IntelliPAP');
  });

  it('does NOT recognise the older DV54 "SL" folder format (no raw flow waveform, out of scope)', () => {
    const files = [
      { name: 'L.BIN', path: 'SL/L.BIN', size: 5000 },
      { name: 'SET.BIN', path: 'SL/SET.BIN', size: 500 },
    ];
    const result = detectDeviceType(files);
    expect(result.deviceType).not.toBe('intellipap');
  });
});
