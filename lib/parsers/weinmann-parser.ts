// ============================================================
// AirwayLab — Weinmann SOMNOsoft/SOMNObalance SD card parser
// Beta support (#2490 step 5)
// ============================================================
//
// ORIGINAL implementation. FORMAT REFERENCE ONLY: the byte layout and index
// field names below were read from OSCAR's GPL-3 clone at commit
// d16e40388d7b4dcbfc97afef85df43c520a03ccb, SleepLib/loader_plugins/
// weinmann_loader.cpp + weinmann_loader.h (Weinmann SOMNOsoft/SOMNObalance
// loader). No code from that file is copied or translated — this file is
// written from scratch against the documented offsets and field meanings,
// same as every other AirwayLab device parser (lowenstein-parser.ts,
// bmc-parser.ts). Never build a real card from this parser's own reading —
// synthetic fixtures for this parser are built from the byte layout
// documented here, independently of what this code produces.
//
// ── Format summary (WM_DATA.TDF) ────────────────────────────────────────
// A single file per card: a text/XML-like index block at the front (self-
// closing elements carrying `name="..."  val="..."` attribute pairs, order
// not guaranteed), followed by binary data regions the index points into.
// This parser reads only the fields it needs:
//   DayComplianceOffset / DayComplianceCount — the day-session directory.
//   TID_Flow_Offset, TID_P_Offset, TID_Events_Offset — base offsets each
//     day record's own relative offsets are added to.
// Each day-compliance record is 0xd6 (214) bytes:
//   byte 0-1   year, as two raw byte VALUES concatenated decimally
//              (byte0=century*... , byte1=year-in-century — e.g. 20,26 -> 2026;
//              matches the reference's "%02i%02i" formatting of the two bytes).
//   byte 2     month (1-12)
//   byte 3     day (1-31)
//   byte 4     (unused/reserved — not read)
//   byte 5     hour (0-23)
//   byte 6     minute (0-59)
//   byte 7     second (0-59)
//   0x08 u32LE flow_start   (relative to TID_Flow_Offset)
//   0x10 u32LE pressure_start (relative to TID_P_Offset)
//   0x18 u32LE events_start (relative to TID_Events_Offset)
//   0x44 u32LE flow_length_bytes    (1 byte/sample @ 5 Hz)
//   0x4c u32LE pressure_length_bytes (1 byte/sample @ 2 Hz)
//   0x54 u32LE event_record_count   (COUNT, not bytes; 6 bytes/record)
// Session duration = flow_length_bytes / 5 (flow is 1 byte per sample at 5 Hz,
// confirmed from the reference's own `flow_sample_duration = 1000.0/5`).
//
// Flow: raw unsigned bytes, 5 Hz. The reference DC-centers this signal with a
// single-pole recursive high-pass filter before use. DEVIATION: this parser
// instead centers with a 120-second centered rolling MEAN (lib/parsers/
// flow-baseline.ts's rollingMeanBaseline, a shared helper, not a copy)
// instead of reimplementing that recursive filter — flagged as unverified
// against a real card in the PR body. Two earlier approaches were tried and
// rejected: a whole-session mean (a mid-session baseline step, e.g. a leak
// event, roughly halved the detected breath count, since one global mean no
// longer centers either half of the session), and a rolling MEDIAN baseline
// (bmc-parser.ts's own normaliseFlow) — the median locks onto the breath
// phase whenever the breath period is near a whole number of seconds,
// roughly doubling the detected breath count instead (root-caused
// 2026-09-29, see flow-baseline.ts's docstring). BMC's own median baseline
// carries the same bug, tracked separately as issue #1085 — not fixed here,
// since it would shift already-shipped users' recorded metrics and needs
// its own PR with clinical sign-off and an ENGINE_VERSION bump.
//
// Pressure: raw unsigned bytes, 2 Hz, gain 0.1 cmH2O/byte (confirmed, no
// ambiguity in the reference). DEVIATION: not attached to the parsed session.
// ParsedSession carries one samplingRate for both flowData and pressureData;
// downsampling the 5 Hz flow to 2 Hz to match would degrade breath-detection
// resolution, and upsampling the 2 Hz pressure to 5 Hz would fabricate
// samples, which this build's brief prohibits ("never upsample"). Settings/
// pressure-derived metrics are therefore unavailable for Weinmann nights —
// nightSettings falls back to settingsSource: 'unavailable', the same
// behaviour every other device shows for a night with no settings file.
//
// Status and AMV (minute-ventilation) blocks: read by the reference but
// unused in its own active code path (AMV is explicitly commented out there:
// "Weinmann's MV graph is pretty dodgy... using my flow calced ones
// instead"). Out of scope here too, for the same reason.
//
// Events: 6-byte records (evcode:1, HH:1, MM:1, SS:1, value:u16LE) starting
// at events_start. value/10.0 is treated as a duration in seconds — the
// reference does not state this explicitly, so it is a DEVIATION/ASSUMPTION,
// flagged as unverified. Event codes: '@' = obstructive apnea, '*' =
// hypopnea, 'F' = flow limitation. 'A' (generic apnea) IS typed as
// CPAP_Apnea and counted toward AHI by the reference — but this parser
// deliberately EXCLUDES it from typed events/AHI here. Whether to start
// counting 'A' toward AHI is an open clinical decision (#975, the same
// question for Löwenstein), not made unilaterally in this format build. The
// count is preserved only in a per-session warning, worded to say plainly
// that these events are excluded from AHI — the same cautious "count, don't
// silently reclassify" treatment lowenstein-parser.ts gives its own
// ambiguous codes. No central-apnea code exists in this format at all — a
// real format limitation, not an omission.
// A day-rollover is applied when an event's time-of-day is earlier than the
// session's own start time-of-day. Event timestamps mark the event's END
// (mirrors lowenstein-parser.ts's EndTime convention, since the reference
// does not say either way); onsetSec = max(0, endSec - durationSec).
//
// Serial number: the reference itself never reads one from the card — its
// own Open() hardcodes a placeholder string. This parser reports 'Unknown'
// rather than inventing a value, and always flags untestedModel: true (no
// field in this format distinguishes SOMNOsoft from SOMNObalance).
//
// The day-compliance record count: the reference hardcodes a fixed loop of
// exactly 5 records with its own comment flagging this as an unfinished stub
// ("TODO: This entire loader needs significant work... hard-code values here
// to make sure we don't crash"). DEVIATION/improvement: this parser instead
// derives the record count from the actual index-declared region size
// (flow_offset - day_compliance_offset) / 214, parsing every valid slot the
// region holds (not the reference's hardcoded 5) up to
// MAX_DAY_COMPLIANCE_RECORDS, emitting a non-routine warning only when that
// cap is actually hit. DayComplianceCount, when the index carries it, is
// read but treated as an informational hint only, never a hard cap —
// clamping recordCount to it previously dropped real sessions whenever the
// field under-reported the true valid-slot count (fixed 2026-09-29). The
// field name itself is inferred from local-variable context in the
// reference rather than quoted literally. Flagged as unverified against a
// real card.

import type { DeviceType, ParsedMachineEvent, ParsedSession, WeinmannDeviceInfo } from '../types';
import { extractAttr } from './lowenstein-parser';
import { rollingMeanBaseline } from './flow-baseline';

export const WEINMANN_FLOW_HZ = 5;
export const WEINMANN_PRESSURE_HZ = 2;

const DAY_COMP_RECORD_BYTES = 0xd6; // 214
const MAX_DAY_COMPLIANCE_RECORDS = 60;
const MAX_FLOW_BYTES = 24 * 3600 * WEINMANN_FLOW_HZ;
const MAX_PRESSURE_BYTES = 24 * 3600 * WEINMANN_PRESSURE_HZ;
const MAX_EVENT_RECORDS = 100_000;
const EVENT_RECORD_BYTES = 6;
const MIN_PLAUSIBLE_YEAR = 2015;
const INDEX_SCAN_BYTES = 16384;

export interface WeinmannParseResult {
  sessions: ParsedSession[];
  /** No separate settings file exists in this format — always empty. */
  settings: Record<string, never>;
  device: WeinmannDeviceInfo;
  warnings: string[];
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Tolerant scan for `name="X" val="Y"` element attributes in the index
 * block, attribute-order agnostic (reuses lowenstein-parser's extractAttr,
 * the same cached-regex tolerant attribute extractor already used for the
 * other XML-bearing AirwayLab format). Only the first INDEX_SCAN_BYTES of
 * the file are scanned — the index is a compact header, everything after it
 * is binary waveform/event data that would not match this pattern anyway,
 * but scanning the whole file as text would be wasteful.
 */
function parseIndex(buf: Uint8Array): Map<string, number> {
  const map = new Map<string, number>();
  const scanLen = Math.min(buf.length, INDEX_SCAN_BYTES);
  let text = '';
  for (let i = 0; i < scanLen; i++) text += String.fromCharCode(buf[i]!);

  const tagRe = /<[^<>]+>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(text))) {
    const tag = m[0];
    const name = extractAttr(tag, 'name');
    const valStr = extractAttr(tag, 'val');
    if (name === null || valStr === null) continue;
    // Number(...) + Number.isInteger rejects trailing-garbage values like
    // "123abc" that parseInt would silently truncate to 123. Number('')
    // coerces to 0, so an empty/whitespace-only value is rejected explicitly
    // rather than silently accepted as 0.
    const trimmed = valStr.trim();
    const val = trimmed.length > 0 ? Number(trimmed) : NaN;
    if (Number.isInteger(val)) map.set(name, val);
  }
  return map;
}

/**
 * Parse all Weinmann SOMNOsoft/SOMNObalance files from an SD card upload.
 * A card carries a single WM_DATA.TDF file with an embedded index plus
 * every day's compliance/waveform/event data. A record that fails a
 * plausibility check is skipped with a warning, never fatal — the whole
 * file is not one big all-or-nothing parse.
 */
export function parseWeinmannFiles(
  files: { buffer: ArrayBuffer; path: string }[]
): WeinmannParseResult {
  const warnings: string[] = [];
  const device: WeinmannDeviceInfo = {
    model: 'Weinmann SOMNOsoft/SOMNObalance',
    serial: 'Unknown',
    untestedModel: true,
  };

  const dataFile = files.find((f) => /wm_data\.tdf$/i.test(f.path.split('/').pop() || f.path));
  if (!dataFile) {
    warnings.push('WM_DATA.TDF not found — no Weinmann session data to parse.');
    return { sessions: [], settings: {}, device, warnings };
  }

  const buf = new Uint8Array(dataFile.buffer);
  const dv = new DataView(dataFile.buffer);
  const index = parseIndex(buf);

  const dayCompOffset = index.get('DayComplianceOffset');
  const flowOffset = index.get('TID_Flow_Offset');
  const pressOffset = index.get('TID_P_Offset');
  const eventsOffset = index.get('TID_Events_Offset');
  const dayCompCountFromIndex = index.get('DayComplianceCount');

  if (
    dayCompOffset === undefined ||
    flowOffset === undefined ||
    pressOffset === undefined ||
    eventsOffset === undefined
  ) {
    warnings.push(
      'WM_DATA.TDF index is missing required offset fields — file may be from an unrecognised firmware version.'
    );
    return { sessions: [], settings: {}, device, warnings };
  }

  // DayComplianceCount (dayCompCountFromIndex) is read above but is an
  // informational hint only, never a hard cap — see the header comment.
  // Every valid slot the index-declared region actually holds is parsed, up
  // to MAX_DAY_COMPLIANCE_RECORDS; only hitting THAT cap is a real cut, and
  // only then is a warning emitted.
  const compRegionBytes = flowOffset - dayCompOffset;
  const regionRecordCount = compRegionBytes > 0 ? Math.floor(compRegionBytes / DAY_COMP_RECORD_BYTES) : 0;
  let recordCount = regionRecordCount;
  if (recordCount > MAX_DAY_COMPLIANCE_RECORDS) {
    recordCount = MAX_DAY_COMPLIANCE_RECORDS;
    warnings.push(
      `Day-compliance region reports ${regionRecordCount} record slot(s), capped at ${MAX_DAY_COMPLIANCE_RECORDS} — later sessions on this card were not parsed.`
    );
  }

  const sessions: ParsedSession[] = [];
  let unclassifiedApneaTotal = 0;

  for (let i = 0; i < recordCount; i++) {
    const recOffset = dayCompOffset + i * DAY_COMP_RECORD_BYTES;
    if (recOffset < 0 || recOffset + DAY_COMP_RECORD_BYTES > buf.length) break;

    const year = buf[recOffset]! * 100 + buf[recOffset + 1]!;
    const month = buf[recOffset + 2]!;
    const day = buf[recOffset + 3]!;
    const hour = buf[recOffset + 5]!;
    const minute = buf[recOffset + 6]!;
    const second = buf[recOffset + 7]!;

    const currentYear = new Date().getFullYear();
    if (
      year < MIN_PLAUSIBLE_YEAR || year > currentYear + 1 ||
      month < 1 || month > 12 ||
      day < 1 || day > 31 ||
      hour > 23 || minute > 59 || second > 59
    ) {
      // Empty/unwritten compliance slot, or a bad record — skip, not fatal.
      continue;
    }

    const fs = dv.getUint32(recOffset + 0x08, true);
    const ps = dv.getUint32(recOffset + 0x10, true);
    const es = dv.getUint32(recOffset + 0x18, true);
    const fl = dv.getUint32(recOffset + 0x44, true);
    const pl = dv.getUint32(recOffset + 0x4c, true);
    const er = dv.getUint32(recOffset + 0x54, true);

    const label = `${year}-${pad2(month)}-${pad2(day)} ${pad2(hour)}:${pad2(minute)}`;

    if (fl <= 0 || fl > MAX_FLOW_BYTES) {
      warnings.push(`Session at ${label} has an implausible flow length (${fl} bytes) — skipped.`);
      continue;
    }

    const flowAbsStart = flowOffset + fs;
    const flowAbsEnd = flowAbsStart + fl;
    if (flowAbsStart < 0 || flowAbsEnd > buf.length) {
      warnings.push(`Session at ${label} flow block runs past the end of the file — skipped.`);
      continue;
    }

    const flowRaw = buf.subarray(flowAbsStart, flowAbsEnd);
    // Rolling (not whole-session) baseline: flow-baseline.ts's shared
    // rollingMeanBaseline (120 s centered mean window) instead of a single
    // session-wide mean, so a mid-session baseline step doesn't miscenter
    // half the recording — see the header comment's Flow deviation note.
    const flowData = rollingMeanBaseline(Uint16Array.from(flowRaw), WEINMANN_FLOW_HZ);

    // Pressure block is validated (bounds-checked) but intentionally not
    // extracted — see the file header comment on the sampling-rate mismatch.
    if (pl > 0 && pl <= MAX_PRESSURE_BYTES) {
      const pressAbsStart = pressOffset + ps;
      const pressAbsEnd = pressAbsStart + pl;
      if (pressAbsStart < 0 || pressAbsEnd > buf.length) {
        warnings.push(`Session at ${label} pressure block runs past the end of the file — pressure discarded for this session.`);
      }
    }

    const sessionDurationSec = fl / WEINMANN_FLOW_HZ;
    const machineEvents: ParsedMachineEvent[] = [];
    let sessionUnclassified = 0;

    if (er > 0 && er <= MAX_EVENT_RECORDS) {
      const eventsAbsStart = eventsOffset + es;
      const eventsAbsEnd = eventsAbsStart + er * EVENT_RECORD_BYTES;
      if (eventsAbsStart >= 0 && eventsAbsEnd <= buf.length) {
        const sessionStartTodSec = hour * 3600 + minute * 60 + second;
        for (let e = 0; e < er; e++) {
          const eo = eventsAbsStart + e * EVENT_RECORD_BYTES;
          const code = String.fromCharCode(buf[eo]!);
          const eh = buf[eo + 1]!;
          const em = buf[eo + 2]!;
          const es2 = buf[eo + 3]!;
          if (eh > 23 || em > 59 || es2 > 59) continue;

          const rawVal = dv.getUint16(eo + 4, true);
          const eventDurationSec = rawVal / 10;

          const eventTodSec = eh * 3600 + em * 60 + es2;
          const dayOffsetSec = eventTodSec < sessionStartTodSec ? 86400 : 0;
          const endSec = dayOffsetSec + eventTodSec - sessionStartTodSec;
          const onsetSec = Math.max(0, endSec - eventDurationSec);
          if (onsetSec > sessionDurationSec) continue; // past session end — bad data

          if (code === 'A') {
            sessionUnclassified++;
            continue;
          }
          const type: ParsedMachineEvent['type'] | null =
            code === '@' ? 'OSA' : code === '*' ? 'HYP' : code === 'F' ? 'FL' : null;
          if (!type) continue;
          machineEvents.push({ type, onsetSec, durationSec: eventDurationSec });
        }
      }
    }
    unclassifiedApneaTotal += sessionUnclassified;

    const recordingDate = new Date(year, month - 1, day, hour, minute, second);

    sessions.push({
      deviceType: 'weinmann' as DeviceType,
      deviceModel: device.model,
      filePath: dataFile.path,
      flowData,
      pressureData: null,
      samplingRate: WEINMANN_FLOW_HZ,
      durationSeconds: sessionDurationSec,
      recordingDate,
      machineEvents: machineEvents.length > 0 ? machineEvents : undefined,
      deviceMeta: {
        source: 'weinmann-day-compliance',
        recordIndex: i,
        // Informational only (see header comment + Fix 2 note above) — the
        // index's own declared count, never used to cap parsing.
        dayComplianceCountHint: dayCompCountFromIndex ?? null,
      },
    });
  }

  if (unclassifiedApneaTotal > 0) {
    warnings.push(
      `${unclassifiedApneaTotal} device-scored apnea event(s) excluded from AHI: not classified as obstructive or central.`
    );
  }
  if (sessions.length === 0) {
    warnings.push('No usable therapy sessions found in WM_DATA.TDF.');
  }

  return { sessions, settings: {}, device, warnings };
}

/** Noon-cutoff night bucketing, matching every other device parser. */
export function weinmannSessionNightDate(recordingDate: Date): string {
  const hour = recordingDate.getHours();
  const d = new Date(recordingDate);
  if (hour < 12) d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
