// ============================================================
// AirwayLab — Fisher & Paykel ICON / SleepStyle Parser (#2490)
//
// Parses FPHCARE/ICON/<serial>/ SD card data for two Fisher & Paykel device
// families that share one card layout: ICON's raw binary FLW*.FPH flow
// waveform files, and SleepStyle's standard-EDF REALTIME/HRD*.EDF flow
// waveform files (reused via lib/parsers/edf-parser.ts rather than a second
// EDF reader). Neither family has been validated against a real F&P card —
// both are beta/untested (lib/device-support.ts BETA_DEVICES).
//
// File shape, not header text, decides the family: a serial folder holding
// a REALTIME/ subfolder of HRD*.EDF files is SleepStyle, one without it
// (SUM/DET/FLW/LOG *.FPH files only) is ICON — both live under the same
// FPHCARE/ICON path constant on the card.
//
// Format learned by reading (GPL-3, format reference only — no code,
// comments, variable names or lookup tables copied, this is an independent
// clean-room implementation) gitlab.com/pholy/OSCAR-code @
// d16e40388d7b4dcbfc97afef85df43c520a03ccb:
//   SleepLib/loader_plugins/icon_loader.cpp
//   SleepLib/loader_plugins/sleepstyle_loader.cpp
//   SleepLib/loader_plugins/sleepstyle_EDFinfo.cpp
// ============================================================

import { parseEDF, findFlowSignalIndex, flowUnitConversionFactor } from './edf-parser';
import { scaledSamples } from '../analyzers/ned-engine';
import type { ParsedSession, MachineSettings } from '../types';

// ── Types ──────────────────────────────────────────────────

export type FpFamily = 'icon' | 'sleepstyle';

export interface FpDeviceInfo {
  /** "Fisher & Paykel ICON" / "Fisher & Paykel SleepStyle", or the
   *  family-conservative fallback below when neither file shape was found. */
  model: string;
  /** Always true — neither family has validated against a real F&P card yet. */
  untestedModel: boolean;
  serial: string;
  /** null only when neither an ICON nor a SleepStyle file shape was found. */
  family: FpFamily | null;
}

const FP_FAMILY_NAMES: Record<FpFamily, string> = {
  icon: 'Fisher & Paykel ICON',
  sleepstyle: 'Fisher & Paykel SleepStyle',
};

/** Same role as lowenstein-parser's 'Prisma (untested model)' fallback: used
 *  only when the upload could not be told apart as either family at all. */
const FP_UNTESTED_FALLBACK = 'Fisher & Paykel (untested model)';

// A file this short is too short to be a real recording, not just a low
// sample-rate one — scaled per samplingRate below (20 Hz ICON vs
// SleepStyle's real per-file EDF rate) so the same "too short" call reads
// the same wall-clock duration on either family (#2490 fact 8).
const MIN_SESSION_REFERENCE_SAMPLES = 250; // ~10s at the 25 Hz reference rate

// ── ICON FLW*.FPH binary flow-waveform reader ────────────────

const FLW_HEADER_BYTES = 0x200;
const FLW_SAMPLES_PER_BLOCK = 50;
/** Fixed 20 Hz — OSCAR derives this the same way (1000ms / 50 samples per
 *  2.5s block), there is no per-file rate field to read. */
const FLW_SAMPLE_RATE_HZ = 1000 / FLW_SAMPLES_PER_BLOCK;
// 50 samples (2 bytes each) + 1 mask-pressure sample (2 bytes, not surfaced —
// see the pressureData: null note below) + 1 signed offset byte = 103 data
// bytes per block. The 2-byte separator (0xffff continue / 0x7fff end) sits
// AFTER this data, never before it — reading it at the block's start (the
// original implementation) desyncs the whole rest of the file the moment a
// single flow sample happens to equal -1 (0xffff as int16 = -0.01 L/min).
const FLW_DATA_BLOCK_BYTES = FLW_SAMPLES_PER_BLOCK * 2 + 2 + 1;
const FLW_END_MARKER = 0x7fff;
const FLW_SKIP_MARKER = 0xffff;

const asciiDecoder = new TextDecoder('iso-8859-1');

/**
 * ICON's packed 32-bit FLW timestamp: day (5 bits), month (4 bits),
 * year-2000 (6 bits), then (after shifting the first 15 bits off) second (6
 * bits), minute (6 bits), hour (remaining bits). Decoded components are the
 * device's own local wall clock (naive, no timezone) — built the same way
 * lowenstein-parser.ts's parseWmedfDatetime builds its Date:
 * new Date(year, month-1, day, hour, minute, second).
 */
function decodeIconTimestamp(raw: number): Date | null {
  let ts = raw >>> 0;
  const day = ts & 0x1f;
  const month = (ts >>> 5) & 0x0f;
  const year = 2000 + ((ts >>> 9) & 0x3f);
  ts >>>= 15;
  const second = ts & 0x3f;
  const minute = (ts >>> 6) & 0x3f;
  const hour = ts >>> 12;
  // Range-check every field before handing it to the Date constructor: JS
  // Date silently ROLLS a field OVER a boundary (month 13 -> next January,
  // Feb 31 -> March 3, hour 27 -> next day 03:00) instead of throwing, which
  // would otherwise land a corrupt timestamp on the wrong night's data.
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const date = new Date(year, month - 1, day, hour, minute, second);
  if (Number.isNaN(date.getTime())) return null;
  // Belt-and-braces: reject a date whose constructed components no longer
  // match what was decoded (e.g. day=31 on a 30-day month), in case a future
  // edit narrows the day check below a per-month bound without catching it
  // here.
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  // A pre-2010 decode is bad data, not a real recording (#2490 fact 3).
  // Comparing just the decoded year keeps this TZ-invariant: the year field
  // is a naive wall-clock component, not an epoch value.
  if (date.getFullYear() < 2010) return null;
  return date;
}

interface IconFlwParseResult {
  session: { recordingDate: Date; flowData: Float32Array } | null;
  serial: string | null;
  warnings: string[];
}

/**
 * Parse one ICON FLW*.FPH file: a 0x200-byte space-separated text header
 * (h1, version, fname, serial, model, type), a 4-byte LE packed timestamp,
 * then binary blocks of 50 raw int16 LE flow samples + a mask-pressure
 * sample + a signed offset byte + padding, until a 0x7fff end marker
 * (0xffff is a skip/continue marker, not a data block). Never throws: any
 * structural problem degrades to a warning and either a partial waveform
 * (block missing its terminator — keep what was already read) or a fully
 * skipped file (zero valid blocks decoded).
 */
function parseIconFlwFile(buffer: ArrayBuffer): IconFlwParseResult {
  const warnings: string[] = [];
  if (buffer.byteLength < FLW_HEADER_BYTES + 4) {
    warnings.push('Skipped a Fisher & Paykel FLW file: too short to hold a header');
    return { session: null, serial: null, warnings };
  }

  const headerBytes = new Uint8Array(buffer, 0, FLW_HEADER_BYTES);
  const headerText = asciiDecoder.decode(headerBytes).replace(/\0/g, ' ');
  // Token order per OSCAR's own tokenizer: h1, version, fname, serial, model, type.
  const tokens = headerText.trim().split(/\s+/).filter(Boolean);
  const serial = tokens[3] && /^[0-9]+$/.test(tokens[3]) ? tokens[3] : null;

  const view = new DataView(buffer);
  const rawTimestamp = view.getUint32(FLW_HEADER_BYTES, true);
  const recordingDate = decodeIconTimestamp(rawTimestamp);
  if (!recordingDate) {
    warnings.push('Skipped a Fisher & Paykel FLW file: invalid or pre-2010 timestamp');
    return { session: null, serial, warnings };
  }

  const flowSamples: number[] = [];
  let offset = FLW_HEADER_BYTES + 4;
  let reachedEndMarker = false;
  let sawUnexpectedSeparator = false;
  while (offset + 2 <= buffer.byteLength) {
    // A 0x7fff sitting exactly where a fresh block would start (i.e. right
    // after the PREVIOUS block's own trailing separator was already
    // consumed, never mid-block) is the file's real end, matching OSCAR.
    // This only fires at a true block boundary, so — unlike the old
    // start-of-stride check (see the block-read comment below) — it cannot
    // misread a flow sample sitting MID-block. It catches stale trailing
    // bytes after the true end (e.g. a closing 0xffff-continue then 0x7fff
    // with garbage padding still after it) that would otherwise be
    // misdecoded as one more data block plus a bogus separator.
    // Known limitation (still shared with OSCAR, not fixed here): the very
    // first block boundary of a file IS a true block boundary too, so a
    // genuine first flow sample of exactly 32767 there still reads as the
    // end marker and drops the whole file to zero sessions — this matches
    // OSCAR's own icon_loader.cpp behaviour at that same boundary. That
    // silent-drop case now at least surfaces a warning (see the
    // flowSamples.length === 0 branch below) instead of returning nothing
    // unexplained.
    const leadMarker = view.getUint16(offset, true);
    if (leadMarker === FLW_END_MARKER) {
      reachedEndMarker = true;
      offset += 2;
      break;
    }
    if (offset + FLW_DATA_BLOCK_BYTES + 2 > buffer.byteLength) {
      // Not enough room left for another full data block — the only valid
      // content here is a standalone terminator (a block's own separator
      // can double as the very last thing in the file, so a terminator does
      // not always have 103 fresh data bytes ahead of it).
      const marker = view.getUint16(offset, true);
      if (marker === FLW_END_MARKER) {
        reachedEndMarker = true;
        offset += 2;
      }
      break;
    }
    // Data first (103 bytes: 50 x int16 flow, uint16 mask pressure, int8
    // offset), THEN the 2-byte separator — never the other way round. The
    // original implementation checked for the skip/end marker at the START
    // of each 105-byte stride, which mis-reads a legitimate flow sample of
    // -1 (0xffff as int16) or 32767 (0x7fff) as a marker and desyncs every
    // block after it.
    const blockOffset = view.getInt8(offset + 102);
    for (let i = 0; i < FLW_SAMPLES_PER_BLOCK; i++) {
      const rawSample = view.getInt16(offset + i * 2, true);
      flowSamples.push(rawSample / 100 - blockOffset);
    }
    // Mask-pressure sample sits at offset+100..101 (uint16), one value per
    // 50-sample/2.5s block — far coarser than the 20 Hz flow and not
    // surfaced as pressureData (see the session builder below).
    offset += FLW_DATA_BLOCK_BYTES;
    const marker = view.getUint16(offset, true);
    offset += 2;
    if (marker === FLW_SKIP_MARKER) continue;
    if (marker === FLW_END_MARKER) {
      reachedEndMarker = true;
      break;
    }
    // Any other separator value is a real anomaly, not the routine "one more
    // block" (0xffff) or "that's the end" (0x7fff) markers — stop decoding
    // here (resyncing safely on the fixed 105-byte block grid) rather than
    // reading unrelated bytes as a flow block.
    sawUnexpectedSeparator = true;
    break;
  }

  if (!reachedEndMarker) {
    if (sawUnexpectedSeparator) {
      warnings.push(
        `Fisher & Paykel FLW file had an unexpected block-separator value (0x${view.getUint16(offset - 2, true).toString(16)}): waveform truncated, keeping the data already read`
      );
    } else if (flowSamples.length > 0) {
      warnings.push(
        'Fisher & Paykel FLW file ended without its expected terminator: waveform truncated, keeping the data already read'
      );
    } else {
      warnings.push('Skipped a Fisher & Paykel FLW file: malformed block');
    }
  }
  if (flowSamples.length === 0) {
    // Reachable even when reachedEndMarker is true and no other warning fired
    // above: a 0x7fff sitting at the very first block boundary (offset ==
    // header+timestamp) ends the file with zero blocks read — including the
    // narrow case of a legitimate first flow sample of exactly 32767, which
    // this parser (matching OSCAR's icon_loader.cpp) reads as the end marker
    // rather than data. Surface that as a warning instead of a silent
    // zero-session result.
    if (warnings.length === 0) {
      warnings.push('Skipped a Fisher & Paykel FLW file: no flow blocks decoded (file ended at the first block boundary)');
    }
    return { session: null, serial, warnings };
  }
  return { session: { recordingDate, flowData: Float32Array.from(flowSamples) }, serial, warnings };
}

// ── SleepStyle REALTIME/HRD*.EDF reader (reuses edf-parser.ts) ──────────

/**
 * SleepStyle's serial sits in the standard EDF recordingId field as its 7th
 * whitespace-separated token (OSCAR: recordingident.split(' ')[6]).
 */
function extractSleepStyleSerial(recordingId: string): string | null {
  const tokens = recordingId.trim().split(/\s+/);
  return tokens[6] || null;
}

// ── Night-date bucketing (noon-cutoff, matching lowensteinSessionNightDate;
// no shared helper exists across bmc-parser.ts/night-grouper.ts/
// lowenstein-parser.ts to reuse — each parser keeps its own private copy) ──

export function fpSessionNightDate(recordingDate: Date): string {
  const hour = recordingDate.getHours();
  const d = new Date(recordingDate);
  if (hour < 12) d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Element-wise equality for two Float32Arrays (same length required). */
function floatArraysEqual(a: Float32Array, b: Float32Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** True when two sessions are the exact same file's data decoded twice
 *  (e.g. the same card uploaded a second time) — same rate and byte-equal
 *  flow, not just a coincidentally equal recording timestamp. */
function sessionsAreDuplicates(a: ParsedSession, b: ParsedSession): boolean {
  return a.samplingRate === b.samplingRate && floatArraysEqual(a.flowData, b.flowData);
}

/**
 * Sessions decoded from separate files that share the exact same absolute
 * recording timestamp are resolved down to one session per timestamp (OSCAR
 * keys sessions on this timestamp too) rather than kept as two same-timestamp
 * sessions racing each other through night bucketing.
 *
 * Finding 5: re-uploading the same card duplicates every file, which
 * duplicated the timestamp group and silently doubled the merged duration —
 * byte-equal sessions in a group are deduped to one before anything else.
 *
 * Finding (round 2, same-start merge): two distinct, non-identical
 * recordings can never legitimately start at the exact same instant and be
 * intended to play end-to-end after one another — that is what a full-file
 * upload plus an older partial copy of the same night looks like once
 * deduped. Concatenating them used to report a duration far longer than any
 * single continuous recording (e.g. 5400s instead of the real 3600s). So a
 * same-rate group that still has more than one session after deduping keeps
 * only its longest (most complete) session and drops the rest, with a
 * warning, rather than concatenating.
 *
 * A group can also legitimately hold sessions at different sample rates
 * (e.g. one 25 Hz and one 10 Hz file landing on the same timestamp) — those
 * are never blended into one report either; a group is only resolved down to
 * one session when every session in it shares the same samplingRate,
 * otherwise its sessions are kept separate.
 */
function mergeSessionsByTimestamp(sessions: ParsedSession[], warnings: string[]): ParsedSession[] {
  const byTimestamp = new Map<number, ParsedSession[]>();
  for (const session of sessions) {
    const ts = session.recordingDate.getTime();
    const list = byTimestamp.get(ts) ?? [];
    list.push(session);
    byTimestamp.set(ts, list);
  }

  const merged: ParsedSession[] = [];
  for (const rawGroup of Array.from(byTimestamp.values())) {
    // Dedupe byte-identical sessions (same file parsed twice) before merging.
    const group: ParsedSession[] = [];
    for (const session of rawGroup) {
      if (!group.some((existing) => sessionsAreDuplicates(existing, session))) {
        group.push(session);
      }
    }

    if (group.length === 1) {
      merged.push(group[0]!);
      continue;
    }

    const allSameRate = group.every((s) => s.samplingRate === group[0]!.samplingRate);
    if (!allSameRate) {
      // Never blend sessions recorded at different rates into one — push
      // them through as separate sessions instead of reporting a wrong
      // combined rate and duration.
      merged.push(...group);
      continue;
    }

    // Same-rate, non-identical, same-start sessions: keep the longest one
    // (most complete recording) and drop the rest — never concatenate two
    // recordings that cannot both genuinely start at that same instant.
    const longest = group.reduce((best, s) => (s.flowData.length > best.flowData.length ? s : best));
    merged.push(longest);
    warnings.push(
      `Fisher & Paykel: ${group.length} sessions shared the exact same start time ` +
        `(${longest.recordingDate.toISOString()}); kept the longest (${longest.flowData.length} samples, ` +
        `${longest.durationSeconds}s) and dropped ${group.length - 1} other session(s) sharing that start ` +
        `instead of concatenating them`
    );
  }
  return merged;
}

// ── Main entry point ──────────────────────────────────────

/**
 * Parse all Fisher & Paykel ICON/SleepStyle files from an SD card upload.
 * Family is decided once for the whole upload by file shape (REALTIME/
 * HRD*.EDF present -> SleepStyle, else FLW*.FPH present -> ICON); a card
 * with neither shape returns zero sessions and the untested fallback model.
 *
 * No SUM/DET/HIS/LOG settings- or machine-event-extraction format facts were
 * available for this pass, so `settings` is always empty — every FP night's
 * settings come back through the worker's own "unavailable" default, the
 * honest gap rather than a guess (same shape Löwenstein falls back to when
 * a session has no matching event XML).
 */
export function parseFpFiles(
  files: { buffer: ArrayBuffer; path: string }[]
): { sessions: ParsedSession[]; settings: Record<string, MachineSettings>; device: FpDeviceInfo; warnings: string[] } {
  const warnings: string[] = [];

  const edfRe = /REALTIME\/HRD[^/]*\.EDF$/i;
  const flwRe = /(^|\/)FLW[^/]*\.FPH$/i;
  const edfFiles = files.filter((f) => edfRe.test(f.path));
  const flwFiles = files.filter((f) => flwRe.test(f.path));

  const family: FpFamily | null = edfFiles.length > 0 ? 'sleepstyle' : flwFiles.length > 0 ? 'icon' : null;

  if (!family) {
    return {
      sessions: [],
      settings: {},
      device: { model: FP_UNTESTED_FALLBACK, untestedModel: true, serial: 'Unknown', family: null },
      warnings: ['No Fisher & Paykel ICON or SleepStyle waveform files found (missing FLW*.FPH or REALTIME/HRD*.EDF)'],
    };
  }

  const sessions: ParsedSession[] = [];
  let serial = 'Unknown';

  if (family === 'icon') {
    for (const f of flwFiles) {
      try {
        const parsed = parseIconFlwFile(f.buffer);
        warnings.push(...parsed.warnings);
        if (serial === 'Unknown' && parsed.serial) serial = parsed.serial;
        if (!parsed.session) continue;
        const { recordingDate, flowData } = parsed.session;
        const minSamples = scaledSamples(MIN_SESSION_REFERENCE_SAMPLES, FLW_SAMPLE_RATE_HZ);
        if (flowData.length < minSamples) {
          warnings.push('Skipped a Fisher & Paykel FLW file: too short to be a real session');
          continue;
        }
        sessions.push({
          deviceType: 'fisherpaykel',
          deviceModel: FP_FAMILY_NAMES.icon,
          filePath: f.path,
          flowData,
          // ICON's per-block mask pressure is captured at ~0.4 Hz (one value
          // per 50-sample/2.5s block), far coarser than the 20 Hz flow and
          // cannot be aligned 1:1 with it the way the pipeline expects
          // (lowenstein-parser's own pressure/flow length-equality guard is
          // the same rule) — never surfaced as pressureData for this family.
          pressureData: null,
          samplingRate: FLW_SAMPLE_RATE_HZ,
          durationSeconds: flowData.length / FLW_SAMPLE_RATE_HZ,
          recordingDate,
        });
      } catch {
        warnings.push('Skipped a Fisher & Paykel FLW file: malformed block');
      }
    }
  } else {
    for (const f of edfFiles) {
      try {
        const edf = parseEDF(f.buffer, f.path);
        if (edf.samplingRate <= 0 || edf.durationSeconds <= 0 || edf.flowData.length === 0) {
          warnings.push('Skipped a Fisher & Paykel SleepStyle EDF file: zero duration or sample rate');
          continue;
        }
        const minSamples = scaledSamples(MIN_SESSION_REFERENCE_SAMPLES, edf.samplingRate);
        if (edf.flowData.length < minSamples) {
          warnings.push('Skipped a Fisher & Paykel SleepStyle EDF file: too short to be a real session');
          continue;
        }
        if (edf.truncated) {
          warnings.push(
            'Fisher & Paykel SleepStyle EDF file ended without its expected terminator: waveform truncated, keeping the data already read'
          );
        }
        const headerSerial = extractSleepStyleSerial(edf.header.recordingId);
        if (serial === 'Unknown' && headerSerial) serial = headerSerial;

        // Finding 3 (round 2 fix): SleepStyle's Flow channel includes total
        // leak (mask + unintentional), so breath detection sees a
        // permanently offset baseline and finds ~0 breaths on a leaky mask.
        // OSCAR's own sleepstyle_loader.cpp does this subtraction in the RAW
        // digital domain, BEFORE gain/offset conversion, with a fixed +500
        // correction (flow_raw -= leak_raw - 500) and then converts the
        // corrected raw value to physical units with gain only (edfparser.cpp
        // forces offset=0 for this reader) — never by subtracting two
        // already-gain-and-offset-converted physical values, which drops
        // that +500 raw-domain correction (~-50 L/min bias at a typical 0.1
        // gain) and can also double-apply each channel's own physical
        // offset. Aligned by the actual ratio of flow samples to leak
        // samples per record (not OSCAR's hardcoded 25:1 — that ratio is an
        // OSCAR-internal ICON constant, not a general EDF fact). A
        // non-integer ratio means the two channels cannot be aligned
        // 1:1 — skip the subtraction and warn rather than guess.
        //
        // Round 2 units fix: parseEDF's own flowData already has its L/s ->
        // L/min ×60 applied where the header calls for it, but the raw
        // gain-only conversion here started from a fresh digital-range gain
        // and skipped that factor, silently returning L/s-scale numbers for
        // any EDF declaring flow in L/s. flowUnitConversionFactor(flowSignal)
        // reapplies parseEDF's own unit decision instead of a second,
        // independent copy of that heuristic.
        let flowData = edf.flowData;
        if (edf.leakData && edf.leakData.length > 0) {
          if (!edf.flowDataRaw || !edf.leakDataRaw) {
            // parseEDF always allocates both raw mirrors whenever it detects
            // a Leak channel (leakIdx >= 0), so this is unreachable for any
            // EDFFile that actually came out of parseEDF. It's only
            // reachable from a hand-built EDFFile (e.g. a test fixture) that
            // sets leakData without the raw mirrors. Warn instead of
            // silently passing through uncorrected flowData, same as the
            // non-integer-ratio branch below.
            warnings.push(
              'Fisher & Paykel SleepStyle EDF file: Leak channel present but raw flow/leak data missing, leak bias not removed'
            );
          } else {
            const ratio = flowData.length / edf.leakData.length;
            if (Number.isInteger(ratio) && ratio > 0) {
              const flowSigIdx = findFlowSignalIndex(edf.signals);
              const flowSignal = edf.signals[flowSigIdx]!;
              const digitalRange = flowSignal.digitalMax - flowSignal.digitalMin;
              const gain = digitalRange === 0 ? 0 : (flowSignal.physicalMax - flowSignal.physicalMin) / digitalRange;
              const unitFactor = flowUnitConversionFactor(flowSignal);
              const flowRaw = edf.flowDataRaw;
              const leakRaw = edf.leakDataRaw;
              const corrected = new Float32Array(flowData.length);
              for (let i = 0; i < flowData.length; i++) {
                const leakIdx = Math.floor(i / ratio);
                const correctedRaw = flowRaw[i]! - (leakRaw[leakIdx]! - 500);
                corrected[i] = correctedRaw * gain * unitFactor; // offset forced to 0, matching OSCAR
              }
              flowData = corrected;
            } else {
              warnings.push(
                `Fisher & Paykel SleepStyle EDF file: Flow (${flowData.length} samples) and Leak (${edf.leakData.length} samples) are not an integer ratio apart, leak bias not removed`
              );
            }
          }
        }

        // Finding 4: Pressure is a much coarser channel than Flow (OSCAR:
        // 1/25th the rate) but settings-engine indexes pressureData 1:1 by
        // flow index. Passing it through unaligned corrupts every detected
        // pressure. Same guard lowenstein-parser.ts uses for its own
        // slower pressure channel: drop it to null with a warning rather
        // than pass on a length it does not actually match.
        let pressureData = edf.pressureData;
        if (pressureData && pressureData.length !== flowData.length) {
          warnings.push(
            `Fisher & Paykel SleepStyle EDF file ${f.path}: pressure sample count (${pressureData.length}) does not match flow sample count (${flowData.length}), pressure excluded`
          );
          pressureData = null;
        }

        sessions.push({
          deviceType: 'fisherpaykel',
          deviceModel: FP_FAMILY_NAMES.sleepstyle,
          filePath: f.path,
          flowData,
          pressureData,
          samplingRate: edf.samplingRate,
          durationSeconds: edf.durationSeconds,
          recordingDate: edf.recordingDate,
        });
      } catch {
        warnings.push('Skipped a Fisher & Paykel SleepStyle EDF file: malformed or unreadable');
      }
    }
  }

  return {
    sessions: mergeSessionsByTimestamp(sessions, warnings),
    settings: {},
    device: { model: FP_FAMILY_NAMES[family], untestedModel: true, serial, family },
    warnings,
  };
}
