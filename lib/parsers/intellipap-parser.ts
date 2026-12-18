// ============================================================
// AirwayLab — DeVilbiss IntelliPAP DV6 Parser
// Parses the DV6/{SET,VER,U,R,S}.BIN rolling-buffer card layout used by
// DeVilbiss IntelliPAP DV64-generation hardware (DV64D/DV64E/DV63E and
// unlisted siblings). Beta family, #2490 step 4.
//
// Format documented from OSCAR project behaviour (GPL-3,
// intellipap_loader.cpp @ gitlab.com/pholy/OSCAR-code commit
// d16e40388d7b4dcbfc97afef85df43c520a03ccb) as reference documentation
// only — read for struct layouts/offsets/gains, no OSCAR source lines
// reproduced here. Independent implementation, not validated against a
// real card (beta, no card in hand yet).
//
// Scope narrowing vs. the reference (all deliberate, flagged in the PR):
// - DV54 "SL"-folder cards (the older IntelliPAP hardware generation) are
//   OUT OF SCOPE entirely. Per the OSCAR loader, that format's SL/L record
//   carries only derived per-record summary fields (pressure, snore, leak,
//   tidal volume, a handful of uncertain event flags) — there is no raw
//   flow waveform channel on that card at all. Every downstream analyzer
//   this app has (NED, WAT, Glasgow, settings, cross-device) is built on
//   flowData; a "summary-only" import path with no flow signal would need a
//   fundamentally different night representation and is out of scope for
//   this PR. device-detector.ts only recognises the DV6 folder layout, so an
//   SL-folder card correctly falls through to "unknown device" rather than
//   silently mismatching.
// - E.BIN (the DV6 event log) is NOT parsed. Its record layout was not
//   confirmed while reviewing the reference loader, unlike U/R/S/SET/VER.BIN
//   which were read in full. Every session here is waveform-only —
//   `machineEvents` is always left undefined, same as a Resvent/Hoffrichter
//   session with no matching EV file.
// - S.BIN (per-session summary stats: pressure/leak/tidal-volume percentiles,
//   snore and event-index counts) and SET.BIN (CPAP/APAP settings) are NOT
//   parsed. Deriving MachineSettings confidently needs the SET_BIN_REC
//   `capabilities`/pressure fields, whose exact enum semantics were not
//   confirmed from the reference loader — this parser always returns
//   settingsSource: 'unavailable', matching the Resvent/Hoffrichter parser's
//   same narrowing for the same reason (no confident field mapping).
// - In-session gap-split IS implemented: whenever two consecutive R.BIN
//   records inside one U.BIN window are more than FRAME_DURATION_SEC (2s)
//   apart, the window is split into separate sessions at that gap, matching
//   the reference loader's own behaviour of ending a session early on such a
//   gap rather than splicing unrelated real-time segments together.
// - R.BIN records are read in the rolling buffer's own chronological write
//   order (never re-sorted by timestamp). If the device clock was set back
//   mid-buffer, any record whose timestamp is strictly less than (not <=)
//   the previous kept record's timestamp is dropped rather than reordered,
//   matching the reference loader's out-of-sequence handling — a global
//   timestamp sort would interleave two genuinely different real-time
//   windows into one session. A repeated (equal) timestamp is kept, matching
//   the reference loader, which only rejects a strictly earlier value. A
//   dropped-records run always forces a session split at that point, even if
//   the surviving neighbouring timestamps are within one frame of each
//   other (fix-round item 3, e.g. an autumn DST rollback).
// - Device epoch: OSCAR's convertTime() adds a fixed QDateTime(2002-01-01,
//   00:00:00, UTC) base to the raw little-endian 4-byte timestamp, with NO
//   further timezone correction (unlike Resvent's device-specific +8h RTC
//   offset) — confirmed from convertNum/convertTime in the reference loader.
//   AirwayLab's pipeline is not UTC end to end though: every sibling parser
//   (edf-parser.ts, lowenstein-parser.ts, bmc-parser.ts, resvent-parser.ts)
//   builds recordingDate as `new Date(y, mo, d, h, mi, s)` straight from the
//   device's own wall-clock fields, and downstream code (getHours(), night
//   bucketing) assumes that convention. So here too: read the corrected
//   epoch value's calendar fields via the UTC accessors (timezone-
//   independent), then rebuild via the LOCAL Date constructor — see
//   intellipapWallClockDate() below, same pattern as resventWallClockDate().
// - Rolling-buffer reads never trust the header's declared record length for
//   the actual read — only numRecords and recordStart drive it, recordLength
//   is always the fixed value this parser already knows for that file
//   (9 for U.BIN, 117 for R.BIN), same "don't trust a header-declared count"
//   posture as resvent-parser.ts's waveform chunk reader. The header's own
//   record-length byte (offset 17, single unsigned byte, DV6_HEADER_REC in
//   the reference loader) is still read and compared as a sanity check —
//   a mismatch warns that the file may be a different DV6 format/version,
//   without changing how the file is actually parsed.
// ============================================================

import type { ParsedSession, MachineSettings, IntellipapDeviceInfo } from '../types';

// ── Constants ─────────────────────────────────────────────

const DV6_HEADER_BYTES = 56;
const U_REC_BYTES = 9;
const R_REC_BYTES = 117;

const BREATH_SAMPLES_PER_RECORD = 50;
const FRAME_DURATION_SEC = 2;
/** breath[50] samples over a 2-second frame = 25 Hz, confirmed against the reference loader. */
export const INTELLIPAP_SAMPLING_RATE_HZ = BREATH_SAMPLES_PER_RECORD / FRAME_DURATION_SEC;

const FLOW_GAIN = 0.01; // raw int16 * gain = L/min (AddEventList(CPAP_FlowRate, ..., 0.01f, ...))
const PRESSURE_GAIN = 0.1; // raw uint8 * gain = cmH2O

/** OSCAR's convertTime() base: QDateTime(2002-01-01, 00:00:00, UTC).toTime_t(). No further offset. */
const DEVICE_EPOCH_OFFSET_SEC = Math.floor(Date.UTC(2002, 0, 1, 0, 0, 0) / 1000);

// Plausibility guard against unwritten/garbage circular-buffer slots — the
// reference loader's RollingFile::get() has no such filter, but a
// from-scratch reader needs one or it will build fake sessions from
// zero-filled or stale wrapped-over records. A converted timestamp outside
// this window (device shipped long after 2010; never in the future) is
// dropped, not treated as a real session/record.
const MIN_PLAUSIBLE_EPOCH_SEC = Math.floor(Date.UTC(2010, 0, 1, 0, 0, 0) / 1000);
const MAX_PLAUSIBLE_EPOCH_SEC = () => Math.floor(Date.now() / 1000) + 86_400;

// Sanity caps against a crafted/corrupt header driving an oversized read —
// same class of guard as resvent-parser.ts's MAX_CHANNEL_COUNT/
// MAX_SAMPLES_PER_CHUNK and lowenstein-parser.ts's MAX_SAMPLE_CNT_PER_RECORD.
// R.BIN can legitimately hold on the order of 180,000 records (inventory
// note), so the cap is set well above that.
const MAX_ROLLING_RECORDS = 1_000_000;
const MAX_SESSION_WINDOWS = 20_000;
/** A single therapy session longer than this is treated as a corrupt/garbage U.BIN window, not real data. */
const MAX_SESSION_SEC = 24 * 60 * 60;

const asciiDecoder = new TextDecoder('iso-8859-1');

/** VER.BIN model strings OSCAR's own loader recognised and tested against real cards. */
const KNOWN_TESTED_MODELS = ['DV64D', 'DV64E', 'DV63E'];

// ── Rolling (circular) buffer reading ─────────────────────

/**
 * Reads every record from a DV6 rolling-buffer file in chronological
 * (oldest-first) order. The 56-byte header's `recordStart` field is the
 * position of the oldest record (= the next write position); records run
 * from there to the end of the array, then wrap back to record 0 up to
 * (not including) recordStart — see intellipap_loader.cpp's RollingFile.
 * `recordLength` is always the caller-supplied fixed value for that file
 * type, never read from the header (see file header note).
 */
function readRollingRecords(buffer: ArrayBuffer, recordLength: number, warnings: string[], label: string): Uint8Array[] {
  if (buffer.byteLength < DV6_HEADER_BYTES || recordLength <= 0) return [];
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  // Header byte 17 (single unsigned byte, DV6_HEADER_REC in the reference
  // loader) declares the record length for this file — 117 for R.BIN, 9 for
  // U.BIN. Never trusted for the actual read (see file header note), but a
  // mismatch means the file is a different format/version than this parser
  // assumes, worth a warning rather than a silent misread.
  const headerRecordLength = view.getUint8(17);
  if (headerRecordLength !== recordLength) {
    warnings.push(
      `IntelliPAP ${label}: header declares a ${headerRecordLength}-byte record, expected ${recordLength} — file may be a different DV6 format/version than this parser assumes.`,
    );
  }

  const bodyBytes = buffer.byteLength - DV6_HEADER_BYTES;
  const actualRecords = Math.floor(bodyBytes / recordLength);
  const headerNumRecords = view.getUint32(13, true);
  const numRecords = Math.min(
    actualRecords,
    headerNumRecords > 0 ? headerNumRecords : actualRecords,
    MAX_ROLLING_RECORDS,
  );
  if (numRecords <= 0) return [];

  let recordStart = view.getUint32(18, true);
  if (!(recordStart >= 0 && recordStart < numRecords)) recordStart = 0;

  const out: Uint8Array[] = [];
  for (let i = 0; i < numRecords; i++) {
    const idx = (recordStart + i) % numRecords;
    const offset = DV6_HEADER_BYTES + idx * recordLength;
    out.push(bytes.subarray(offset, offset + recordLength));
  }
  return out;
}

/** convertNum(): little-endian 4-byte unsigned read. */
function readU32LE(rec: Uint8Array, offset: number): number {
  return (rec[offset]! | (rec[offset + 1]! << 8) | (rec[offset + 2]! << 16) | (rec[offset + 3]! << 24)) >>> 0;
}

function isPlausibleEpoch(sec: number): boolean {
  return Number.isFinite(sec) && sec >= MIN_PLAUSIBLE_EPOCH_SEC && sec <= MAX_PLAUSIBLE_EPOCH_SEC();
}

// ── U.BIN — session index ─────────────────────────────────

interface SessionWindow {
  beginRaw: number;
  beginSec: number;
  endSec: number;
}

function parseUBin(buffer: ArrayBuffer, warnings: string[]): SessionWindow[] {
  const records = readRollingRecords(buffer, U_REC_BYTES, warnings, 'U.BIN');
  // Keyed by raw begin so an overwritten/stale wrapped slot naturally loses
  // to whichever copy is read last (mirrors the reference loader building
  // its session map keyed by convertTime(begin)).
  const byBegin = new Map<number, SessionWindow>();
  let droppedImplausible = 0;

  for (const rec of records) {
    const beginRaw = readU32LE(rec, 0);
    const endRaw = readU32LE(rec, 4);
    const beginSec = beginRaw + DEVICE_EPOCH_OFFSET_SEC;
    const endSec = endRaw + DEVICE_EPOCH_OFFSET_SEC;
    if (!isPlausibleEpoch(beginSec) || !isPlausibleEpoch(endSec) || endSec <= beginSec || endSec - beginSec > MAX_SESSION_SEC) {
      droppedImplausible++;
      continue;
    }
    byBegin.set(beginRaw, { beginRaw, beginSec, endSec });
  }

  if (droppedImplausible > 0) {
    warnings.push(`IntelliPAP U.BIN: ${droppedImplausible} record(s) with an implausible or zero-filled timestamp, dropped.`);
  }

  const windows = Array.from(byBegin.values()).sort((a, b) => a.beginSec - b.beginSec);
  if (windows.length > MAX_SESSION_WINDOWS) {
    warnings.push(`IntelliPAP U.BIN: ${windows.length} session windows found, more than expected — keeping the most recent ${MAX_SESSION_WINDOWS}.`);
    return windows.slice(windows.length - MAX_SESSION_WINDOWS);
  }
  return windows;
}

// ── R.BIN — 25 Hz flow/pressure waveform ──────────────────

interface WaveformRecord {
  tsSec: number;
  breath: Int16Array; // 50 samples, raw
  pressure1: number; // raw uint8
  pressure2: number; // raw uint8
  // True when one or more records were dropped (implausible or
  // out-of-sequence) immediately before this one was read. A drop always
  // marks a real discontinuity in the buffer — a clock rollback (DST) or a
  // corrupt record — even when the surviving timestamps either side of the
  // gap happen to be within FRAME_DURATION_SEC of each other, which the
  // plain timestamp-gap check alone would miss. See fix-round item 3.
  afterDrop: boolean;
}

function parseRBin(buffer: ArrayBuffer, warnings: string[]): WaveformRecord[] {
  const records = readRollingRecords(buffer, R_REC_BYTES, warnings, 'R.BIN');
  const out: WaveformRecord[] = [];
  let droppedImplausible = 0;
  let droppedOutOfSequence = 0;
  // readRollingRecords already yields chronological (write) order via
  // recordStart. A card whose clock was set back mid-buffer (DST fix, manual
  // reset) can still contain a record with tsSec < the previous kept
  // record's tsSec — sorting by tsSec (as this used to do) would interleave
  // that later-written, earlier-clocked window with the one it overwrote,
  // corrupting session matching downstream. The reference loader instead
  // skips any record that arrives strictly out of sequence relative to write
  // order (intellipap_loader.cpp's rolling-buffer read, ~line 1698), but
  // KEEPS a record whose timestamp exactly repeats the previous one — do the
  // same here: keep write order, drop only strictly non-increasing (<, not
  // <=) records, never sort.
  let prevTs = -Infinity;
  let pendingDrop = false;

  for (const rec of records) {
    const view = new DataView(rec.buffer, rec.byteOffset, rec.byteLength);
    const tsRaw = readU32LE(rec, 0);
    const tsSec = tsRaw + DEVICE_EPOCH_OFFSET_SEC;
    if (!isPlausibleEpoch(tsSec)) {
      droppedImplausible++;
      pendingDrop = true;
      continue;
    }
    if (tsSec < prevTs) {
      droppedOutOfSequence++;
      pendingDrop = true;
      continue;
    }
    prevTs = tsSec;
    const breath = new Int16Array(BREATH_SAMPLES_PER_RECORD);
    for (let i = 0; i < BREATH_SAMPLES_PER_RECORD; i++) {
      breath[i] = view.getInt16(4 + i * 2, true);
    }
    out.push({
      tsSec,
      breath,
      pressure1: rec[104]!,
      pressure2: rec[105]!,
      afterDrop: pendingDrop,
    });
    pendingDrop = false;
  }

  if (droppedImplausible > 0) {
    warnings.push(`IntelliPAP R.BIN: ${droppedImplausible} record(s) with an implausible or zero-filled timestamp, dropped.`);
  }
  if (droppedOutOfSequence > 0) {
    warnings.push(`IntelliPAP R.BIN: ${droppedOutOfSequence} record(s) out of chronological sequence (device clock set back), dropped.`);
    // A single corrupt record with a plausible-but-wrong-later timestamp can
    // poison prevTs and cause every genuine record after it to read as
    // out-of-sequence (observed: 289 of 300 dropped from one bad record).
    // OSCAR's drop rule is still correct to keep — a real clock rollback
    // must drop the overlapping tail — but a share this high is far more
    // likely one corrupt record than a real device reset, and deserves a
    // louder, always-reported signal distinct from the routine per-file
    // count above.
    const droppedShare = droppedOutOfSequence / records.length;
    if (droppedShare > 0.05) {
      const pct = (droppedShare * 100).toFixed(1);
      warnings.push(
        `IntelliPAP R.BIN: ${pct}% (${droppedOutOfSequence} of ${records.length}) of records dropped as out of chronological sequence in one file — likely one corrupt record, not a real clock reset. Review before trusting this night.`,
      );
    }
  }

  return out;
}

/**
 * Turns a corrected DV6 epoch-seconds value into a `Date` built from LOCAL
 * fields matching the device's own wall clock — same convention as every
 * sibling parser, see the file header's "Device epoch" note.
 */
function intellipapWallClockDate(correctedEpochSec: number): Date {
  const utc = new Date(correctedEpochSec * 1000);
  return new Date(
    utc.getUTCFullYear(),
    utc.getUTCMonth(),
    utc.getUTCDate(),
    utc.getUTCHours(),
    utc.getUTCMinutes(),
    utc.getUTCSeconds(),
  );
}

// ── Night-date bucketing ──────────────────────────────────

/** Mirrors bmcSessionNightDate/resventSessionNightDate's noon-cutoff bucketing. */
export function intellipapSessionNightDate(recordingDate: Date): string {
  const hour = recordingDate.getHours();
  const d = new Date(recordingDate);
  if (hour < 12) d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ── VER.BIN — device identity ─────────────────────────────

/**
 * VER.BIN is plain NUL-byte-delimited text, not a fixed struct. Field index 1
 * (the 2nd field after splitting on \0) is the serial, index 2 (3rd field) is
 * the raw model-number string, matched here against the reference loader's
 * small tested-models table for a friendly label.
 */
function parseVerBin(buffer: ArrayBuffer): IntellipapDeviceInfo {
  const bytes = new Uint8Array(buffer);
  const text = asciiDecoder.decode(bytes);
  const fields = text.split('\0');
  const serial = (fields[1] ?? '').trim() || 'Unknown';
  const modelRaw = (fields[2] ?? '').trim();

  const known = KNOWN_TESTED_MODELS.find((m) => m.toLowerCase() === modelRaw.toLowerCase());
  if (known) {
    return { model: `DeVilbiss IntelliPAP ${known}`, untestedModel: false, serial };
  }
  return {
    model: modelRaw ? `DeVilbiss IntelliPAP (untested model ${modelRaw})` : 'DeVilbiss IntelliPAP (untested model)',
    untestedModel: true,
    serial,
  };
}

// ── File lookup ────────────────────────────────────────────

function findDV6File(
  files: { buffer: ArrayBuffer; path: string }[],
  baseName: string,
): { buffer: ArrayBuffer; path: string } | undefined {
  const upper = baseName.toUpperCase();
  return files.find((f) => {
    const base = (f.path.split('/').pop() ?? f.path).toUpperCase();
    return base === upper && /\/DV6\//i.test(f.path.replace(/\\/g, '/') + '/');
  }) ?? files.find((f) => (f.path.split('/').pop() ?? f.path).toUpperCase() === upper);
}

// ── Main entry point ──────────────────────────────────────

export function parseIntellipapFiles(
  files: { buffer: ArrayBuffer; path: string }[],
): { sessions: ParsedSession[]; settings: Record<string, MachineSettings>; device: IntellipapDeviceInfo; warnings: string[] } {
  const warnings: string[] = [];

  const verFile = findDV6File(files, 'VER.BIN');
  const device: IntellipapDeviceInfo = verFile
    ? parseVerBin(verFile.buffer)
    : { model: 'DeVilbiss IntelliPAP (untested model)', untestedModel: true, serial: 'Unknown' };
  if (!verFile) {
    warnings.push('IntelliPAP: no VER.BIN found, device model/serial unknown.');
  }

  const uFile = findDV6File(files, 'U.BIN');
  const rFile = findDV6File(files, 'R.BIN');
  if (!uFile || !rFile) {
    warnings.push('IntelliPAP: missing U.BIN or R.BIN, no sessions could be built.');
    return { sessions: [], settings: {}, device, warnings };
  }

  const windows = parseUBin(uFile.buffer, warnings);
  const records = parseRBin(rFile.buffer, warnings);

  if (windows.length === 0) {
    warnings.push('IntelliPAP: U.BIN contained no plausible session windows.');
    return { sessions: [], settings: {}, device, warnings };
  }
  if (records.length === 0) {
    warnings.push('IntelliPAP: R.BIN contained no plausible waveform records.');
    return { sessions: [], settings: {}, device, warnings };
  }

  const sessions: ParsedSession[] = [];
  let windowIdx = 0;
  let recIdx = 0;
  let skippedNoDataWindows = 0;

  while (windowIdx < windows.length) {
    const win = windows[windowIdx]!;
    // Skip records that precede this window entirely (orphaned, no matching
    // session — same as the reference loader advancing past unmatched data).
    while (recIdx < records.length && records[recIdx]!.tsSec < win.beginSec) recIdx++;

    const matched: WaveformRecord[] = [];
    while (recIdx < records.length && records[recIdx]!.tsSec <= win.endSec) {
      matched.push(records[recIdx]!);
      recIdx++;
    }

    if (matched.length === 0) {
      skippedNoDataWindows++;
      windowIdx++;
      continue;
    }

    // The reference loader ends a session early whenever two consecutive
    // R.BIN records inside one U.BIN window are more than a frame apart
    // (intellipap_loader.cpp, ~lines 1706-1728), rather than treating the
    // whole window as one continuous recording. Splicing across such a gap
    // would stitch two unrelated real-time segments (e.g. mask off then back
    // on) into a single flow/pressure buffer as if they were contiguous —
    // not merely a duration undercount. Split `matched` into gap-bounded
    // segments and emit one session per segment. A run of dropped records
    // (parseRBin's afterDrop flag) forces a split here too, even when the
    // surviving timestamps either side happen to land within
    // FRAME_DURATION_SEC of each other — e.g. an autumn DST clock set-back,
    // where the drop swallows the overlapping tail but the two genuinely
    // separate real-time segments can otherwise end up looking contiguous by
    // timestamp alone (fix-round item 3).
    let segStart = 0;
    for (let i = 1; i <= matched.length; i++) {
      const atGap =
        i < matched.length &&
        (matched[i]!.tsSec - matched[i - 1]!.tsSec > FRAME_DURATION_SEC || matched[i]!.afterDrop);
      if (!atGap && i < matched.length) continue;

      const segment = matched.slice(segStart, i);
      segStart = i;

      const flowData = new Float32Array(segment.length * BREATH_SAMPLES_PER_RECORD);
      // Pressure is recorded once per second (pressure1/pressure2, 2 values
      // per 2-second frame) while flow is 25 Hz (50 samples per frame). Each
      // pressure value is held across the 25 flow samples recorded in the
      // same second — a same-frame sample-and-hold expansion, not the
      // cross-session upsampling the brief's mixed-rate rule bans (that rule
      // is about combining whole sessions recorded at different native
      // rates).
      const pressureData = new Float32Array(segment.length * BREATH_SAMPLES_PER_RECORD);

      for (let j = 0; j < segment.length; j++) {
        const rec = segment[j]!;
        const base = j * BREATH_SAMPLES_PER_RECORD;
        for (let k = 0; k < BREATH_SAMPLES_PER_RECORD; k++) {
          flowData[base + k] = rec.breath[k]! * FLOW_GAIN;
        }
        const p1 = rec.pressure1 * PRESSURE_GAIN;
        const p2 = rec.pressure2 * PRESSURE_GAIN;
        for (let k = 0; k < 25; k++) pressureData[base + k] = p1;
        for (let k = 25; k < 50; k++) pressureData[base + k] = p2;
      }

      sessions.push({
        deviceType: 'intellipap',
        deviceModel: device.model,
        filePath: rFile.path,
        flowData,
        pressureData,
        samplingRate: INTELLIPAP_SAMPLING_RATE_HZ,
        durationSeconds: segment.length * FRAME_DURATION_SEC,
        recordingDate: intellipapWallClockDate(segment[0]!.tsSec),
        // machineEvents intentionally omitted — see file header (E.BIN not parsed).
      });
    }

    windowIdx++;
  }

  if (skippedNoDataWindows > 0) {
    warnings.push(`IntelliPAP: ${skippedNoDataWindows} session window(s) had no matching waveform records, skipped.`);
  }

  return { sessions, settings: {}, device, warnings };
}
