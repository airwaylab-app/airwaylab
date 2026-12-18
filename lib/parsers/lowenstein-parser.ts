// ============================================================
// AirwayLab — Löwenstein Prisma Smart/Soft Parser
// Parses config.pscfg (device identity) + per-session event_<SID>.xml +
// signal_<SID>.wmedf (WMEDF waveform) files from Prisma Smart/Soft SD cards.
//
// Format documented from OSCAR project behaviour (GPL) as reference
// documentation only; independent implementation. This file was written
// from a clean-room prose specification (field names, widths, and scale
// factors only — no OSCAR source lines were reproduced), then validated
// against one real Prisma Smart card (17 session pairs) with no bytes,
// values, serials, or dates copied into this file or any test fixture.
//
// Scope: Prisma **Smart/Soft** (config.pscfg marker, devid 0x92/0x91) plus
// Prisma Line (beta): config.pcfg/therapy.pdat are plain ZIPs holding the same
// event/signal pairs, unpacked by prisma-line-archive.ts before parsing. Line
// machine settings use different parameter ids and are NOT read yet.
//
// WMEDF = the Weinmann/Löwenstein extension of the standard EDF (European
// Data Format): a stock 256-byte fixed EDF header + column-major per-signal
// header block, extended with per-signal 8-bit (in addition to standard
// 16-bit) sample channels, flagged via the signal header's "reserved" field
// ("#1" = 8-bit, "#2"/blank = 16-bit).
// ============================================================

import type {
  ParsedSession,
  ParsedMachineEvent,
  MachineSettings,
  LowensteinDeviceInfo,
  LowensteinSettingsSnapshot,
  LowensteinTherapyMode,
} from '../types';
import { expandPrismaLineFiles } from './prisma-line-archive';

// ── Constants ─────────────────────────────────────────────

const KNOWN_MODELS: Record<string, { name: string; tested: boolean }> = {
  '0x92': { name: 'prisma SMART', tested: true },
  '0x91': { name: 'prisma SOFT', tested: false }, // format-identical per spec, no real card validated yet
};

// Prisma Line device.xml model ids. Only these two are known (OSCAR marks them
// tested); any other id is labelled untested.
const LINE_MODELS: Record<string, string> = {
  '22': 'Prisma Line 25S',
  '23': 'Prisma Line 25ST',
};

const WMEDF_FIXED_HEADER_BYTES = 256;

// Sanity cap on a signal header's declared sample_cnt (per data record). A
// crafted/corrupt header can otherwise combine an inflated sample_cnt on one
// signal with a negative sample_cnt on another to shrink bytesPerRecord while
// keeping the resulting numDataRecords x sampleCnt allocation huge — sibling
// edf-parser.ts (MAX_FLOW_SAMPLES_PER_CHANNEL) guards the same class of bug
// for BRP/FLW. No real Prisma Smart signal declares anywhere near this many
// samples per (typically 1s) data record.
const MAX_SAMPLE_CNT_PER_RECORD = 100_000;

// Pressures are kept in the device's own display unit (hPa for Löwenstein,
// 1 hPa = 1.01972 cmH2O, a 2 percent difference below any clinical threshold)
// so the app matches the machine screen. Founder decision 2026-10-23.

const asciiDecoder = new TextDecoder('iso-8859-1');
const utf8Decoder = new TextDecoder('utf-8');

function readAscii(bytes: Uint8Array, offset: number, len: number): string {
  return asciiDecoder.decode(bytes.subarray(offset, offset + len)).trim();
}

// ── config.pscfg parsing ──────────────────────────────────

/**
 * Parse the config.pscfg JSON at the SD card root. Only `devid`, `dev.sn`
 * and `dev.fwversion` are consumed — the file's `cfg` object (a factory/
 * default parameter baseline, distinct from per-session actual therapy
 * settings) is intentionally NOT used as a settings source; per-session
 * settings come from the event XML's DeviceEvent nodes (§3.1 of the spec).
 */
export function parseLowensteinConfig(json: unknown): LowensteinDeviceInfo {
  const obj = (json ?? {}) as Record<string, unknown>;
  // devid is normally a hex string ("0x92"), but some cards emit it as a JSON
  // number — normalize to the same hex-string form before lookup so both
  // encodings resolve to the same model.
  const devidNormalized = typeof obj.devid === 'number' ? '0x' + obj.devid.toString(16) : String(obj.devid ?? '');
  const devidRaw = devidNormalized.trim().toLowerCase();
  const dev = (obj.dev ?? {}) as Record<string, unknown>;
  const snRaw = String(dev.sn ?? '0x0');
  const firmwareVersion = String(dev.fwversion ?? 'Unknown');

  const entry = KNOWN_MODELS[devidRaw];
  const model = entry ? entry.name : 'Prisma (untested model)';
  const untestedModel = !entry || !entry.tested;

  // dev.sn is a hex string (e.g. "0x1a2b3c"); the on-card session directory
  // name is that value converted to a decimal string, zero-padded to 10
  // digits (validated against the real card: hex sn -> decimal matched the
  // real serial-numbered directory name exactly).
  const snNum = parseInt(snRaw, 16);
  const serial = Number.isFinite(snNum) ? String(snNum).padStart(10, '0') : 'Unknown';

  return { model, untestedModel, serial, firmwareVersion };
}

// ── WMEDF binary reader ───────────────────────────────────

interface WmedfFixedHeader {
  numHeaderBytes: number;
  numSignals: number;
  durDataRecords: number;
  recordingDate: Date;
}

interface WmedfSignalHeader {
  label: string;
  physicalDimension: string;
  physicalMin: number;
  physicalMax: number;
  digitalMin: number;
  digitalMax: number;
  sampleCnt: number;
  bitWidth: 1 | 2;
  signed: boolean;
  gain: number;
  offset: number;
}

interface ParsedWmedf {
  recordingDate: Date;
  durationSeconds: number;
  signalData: Map<string, Float32Array>;
  signalMeta: Map<string, WmedfSignalHeader>;
}

/**
 * WMEDF datetime field format: `dd.MM.yyHH.mm.ss` (16 bytes, no separator
 * between the date and time halves). Two-digit years are 2000-2099 (no
 * 1900 branch, unlike the ResMed edf-parser's year<85 cutoff) — this is
 * the same OSCAR EDF-parsing quirk documented for the base EDF format.
 * No in-file timezone field: treated as local wall time, DST-naive, same
 * convention edf-parser.ts uses for ResMed's EDF datetime field.
 */
function parseWmedfDatetime(raw: string): Date {
  const datePart = raw.slice(0, 8);
  const timePart = raw.slice(8, 16);
  const [ddStr, mmStr, yyStr] = datePart.split('.');
  const [hhStr, minStr, ssStr] = timePart.split('.');
  const dd = parseInt(ddStr ?? '1', 10) || 1;
  const mm = parseInt(mmStr ?? '1', 10) || 1;
  const yy = parseInt(yyStr ?? '0', 10) || 0;
  const year = yy < 100 ? 2000 + yy : yy;
  const hh = parseInt(hhStr ?? '0', 10) || 0;
  const min = parseInt(minStr ?? '0', 10) || 0;
  const ss = parseInt(ssStr ?? '0', 10) || 0;
  return new Date(year, mm - 1, dd, hh, min, ss);
}

function parseWmedfFixedHeader(bytes: Uint8Array): WmedfFixedHeader {
  let off = 0;
  off += 8; // version
  off += 80; // patientident
  off += 80; // recordingident (spec: "serial number is in here", not used — we read serial from config.pscfg instead)
  const datetime = readAscii(bytes, off, 16); off += 16;
  const numHeaderBytes = parseInt(readAscii(bytes, off, 8), 10); off += 8;
  off += 44; // reserved
  off += 8; // num_data_records — NOT trusted, recomputed from file size below
  const durDataRecords = parseFloat(readAscii(bytes, off, 8)); off += 8;
  const numSignals = parseInt(readAscii(bytes, off, 4), 10); off += 4;

  return {
    numHeaderBytes,
    numSignals,
    durDataRecords,
    recordingDate: parseWmedfDatetime(datetime),
  };
}

/** Per-signal header block is column-major: all labels, then all transducer
 * types, then all physical dimensions, etc. — standard EDF ordering. */
function parseWmedfSignalHeaders(bytes: Uint8Array, offset: number, numSignals: number): WmedfSignalHeader[] {
  let off = offset;

  const readField = (width: number): string[] => {
    const vals: string[] = [];
    for (let i = 0; i < numSignals; i++) {
      vals.push(readAscii(bytes, off, width));
      off += width;
    }
    return vals;
  };

  const labels = readField(16);
  readField(80); // transducer_type — unused
  const dimensions = readField(8);
  const physMinStrs = readField(8);
  const physMaxStrs = readField(8);
  const digMinStrs = readField(8);
  const digMaxStrs = readField(8);
  readField(80); // prefiltering — unused
  const sampleCntStrs = readField(8);
  const reservedStrs = readField(32);

  const signals: WmedfSignalHeader[] = [];
  for (let i = 0; i < numSignals; i++) {
    const physicalMin = parseFloat(physMinStrs[i] ?? '0') || 0;
    const physicalMax = parseFloat(physMaxStrs[i] ?? '0') || 0;
    const digitalMin = parseFloat(digMinStrs[i] ?? '0') || 0;
    const digitalMax = parseFloat(digMaxStrs[i] ?? '0') || 0;
    const reserved = (reservedStrs[i] ?? '').trim();
    // WMEDF extension: "#1" = 8-bit channel. Anything else (incl. "#2" or
    // blank, i.e. stock EDF) = 16-bit, the EDF-standard sample width.
    const bitWidth: 1 | 2 = reserved === '#1' ? 1 : 2;
    // 8-bit signedness depends on digital_minimum's sign (spec §2.3/§6#2),
    // not a fixed rule. 16-bit channels are read as signed (standard EDF
    // sample type; confirmed against the real card's RespFlow/FlowFull,
    // which declare a negative digital_minimum).
    const signed = bitWidth === 1 ? digitalMin < 0 : true;
    const digRange = digitalMax - digitalMin;
    const gain = digRange !== 0 ? (physicalMax - physicalMin) / digRange : 0;
    // EDF calibration: physical = (digital - digitalMin) * gain + physicalMin,
    // i.e. digital*gain + offset with offset = physicalMin - digitalMin*gain.
    // Previously dropped (raw*gain only), silently wrong whenever a signal's
    // digital range isn't centered so that digitalMin*gain == -physicalMin.
    const offset = physicalMin - digitalMin * gain;
    const label = (labels[i] ?? '').trim();
    const sampleCnt = parseInt(sampleCntStrs[i] ?? '0', 10) || 0;
    if (sampleCnt < 0 || sampleCnt > MAX_SAMPLE_CNT_PER_RECORD) {
      throw new Error(`Invalid WMEDF header: bad sample_cnt for signal '${label}' (${sampleCnt})`);
    }

    signals.push({
      label,
      physicalDimension: (dimensions[i] ?? '').trim(),
      physicalMin,
      physicalMax,
      digitalMin,
      digitalMax,
      sampleCnt,
      bitWidth,
      signed,
      gain,
      offset,
    });
  }

  return signals;
}

function computeBytesPerRecord(signals: WmedfSignalHeader[]): number {
  let total = 0;
  for (const s of signals) total += s.bitWidth * s.sampleCnt;
  return total;
}

function readWmedfSignalData(
  view: DataView,
  dataOffset: number,
  signals: WmedfSignalHeader[],
  numDataRecords: number,
  bytesPerRecord: number,
  neededLabels?: Set<string>,
): Map<string, Float32Array> {
  const result = new Map<string, Float32Array>();
  for (const s of signals) {
    // Quirk: a computed per-signal sample count <= 0 means this signal is
    // silently dropped for the session (no error surfaced), per spec §2.3/§6#4.
    if (s.sampleCnt * numDataRecords <= 0) continue;
    // When neededLabels is given, skip allocation for signals the caller
    // does not need — the record loop below skips their decode too.
    if (neededLabels && !neededLabels.has(s.label)) continue;
    result.set(s.label, new Float32Array(s.sampleCnt * numDataRecords));
  }

  // Resolve each signal's target array once before the record loop (instead
  // of a per-sample Map get) and iterate by index — a hot path on large cards.
  const arrs = signals.map((s) => result.get(s.label) ?? null);

  for (let rec = 0; rec < numDataRecords; rec++) {
    let recordOffset = dataOffset + rec * bytesPerRecord;
    for (let j = 0; j < signals.length; j++) {
      const s = signals[j]!;
      const arr = arrs[j];
      const signalBytes = s.bitWidth * s.sampleCnt;
      if (!arr) {
        // Not needed — advance past this signal's bytes without decoding.
        recordOffset += signalBytes;
        continue;
      }
      for (let k = 0; k < s.sampleCnt; k++) {
        const raw = s.bitWidth === 2
          ? view.getInt16(recordOffset, true)
          : (s.signed ? view.getInt8(recordOffset) : view.getUint8(recordOffset));
        arr[rec * s.sampleCnt + k] = raw * s.gain + s.offset;
        recordOffset += s.bitWidth;
      }
    }
  }

  return result;
}

export function parseWmedfBuffer(buffer: ArrayBuffer, neededLabels?: Set<string>): ParsedWmedf {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const header = parseWmedfFixedHeader(bytes);

  if (!Number.isFinite(header.numSignals) || header.numSignals < 1 || header.numSignals > 256) {
    throw new Error('Invalid WMEDF header: bad num_signals');
  }
  if (!Number.isFinite(header.numHeaderBytes) || header.numHeaderBytes < WMEDF_FIXED_HEADER_BYTES) {
    throw new Error('Invalid WMEDF header: bad num_header_bytes');
  }
  if (!Number.isFinite(header.durDataRecords) || header.durDataRecords <= 0) {
    throw new Error('Invalid WMEDF header: bad duration_of_data_record');
  }

  const signals = parseWmedfSignalHeaders(bytes, WMEDF_FIXED_HEADER_BYTES, header.numSignals);
  const bytesPerRecord = computeBytesPerRecord(signals);

  // num_data_records in the header is NOT trusted — recomputed from the
  // actual file size, protecting against truncated/corrupt files (spec §6#1).
  const dataAreaBytes = buffer.byteLength - header.numHeaderBytes;
  const numDataRecords = bytesPerRecord > 0 ? Math.max(0, Math.floor(dataAreaBytes / bytesPerRecord)) : 0;

  const signalData = readWmedfSignalData(view, header.numHeaderBytes, signals, numDataRecords, bytesPerRecord, neededLabels);
  // signalMeta always covers every signal header, regardless of neededLabels —
  // callers rely on it to see the full channel set even when decode was skipped.
  const signalMeta = new Map(signals.map((s) => [s.label, s] as const));

  return {
    recordingDate: header.recordingDate,
    durationSeconds: numDataRecords * header.durDataRecords,
    signalData,
    signalMeta,
  };
}

function pickSignal(
  parsed: ParsedWmedf,
  primaryLabel: string,
  fallbackLabel: string,
): { data: Float32Array; meta: WmedfSignalHeader } | null {
  const label = parsed.signalData.has(primaryLabel)
    ? primaryLabel
    : (parsed.signalData.has(fallbackLabel) ? fallbackLabel : null);
  if (!label) return null;
  const data = parsed.signalData.get(label);
  const meta = parsed.signalMeta.get(label);
  if (!data || !meta) return null;
  return { data, meta };
}

/**
 * Pressure on the flow's sample indices. A Prisma Line card records flow at
 * 10 Hz and pressure at 5 Hz in the same file (#2201). Every signal of a WMEDF
 * file shares its data records, so when flow has a whole multiple of
 * pressure's samples per record, pressure sample j of a record spans flow
 * samples j*k to j*k+k-1 of that record: holding it k times aligns the two
 * without guessing, and leaves every statistic of the pressure (median,
 * percentiles) as it was. Any other ratio comes back unchanged, and the
 * caller drops it.
 */
function alignPressureToFlow(
  pressure: { data: Float32Array; meta: WmedfSignalHeader },
  flow: { data: Float32Array; meta: WmedfSignalHeader },
): Float32Array {
  const factor = pressure.meta.sampleCnt > 0 ? flow.meta.sampleCnt / pressure.meta.sampleCnt : 0;
  if (!Number.isInteger(factor) || factor < 2 || pressure.data.length * factor !== flow.data.length) {
    return pressure.data;
  }
  const held = new Float32Array(flow.data.length);
  for (let i = 0; i < pressure.data.length; i++) held.fill(pressure.data[i]!, i * factor, (i + 1) * factor);
  return held;
}

// passThroughPressure / ensureFlowLMin mutate `data` in place and return the
// same array: their input is always parser-owned (freshly built per-signal in
// readWmedfSignalData, never aliased elsewhere), so the copy-and-return that
// used to allocate a second Float32Array per session is unnecessary.

function passThroughPressure(data: Float32Array, dimension: string): Float32Array {
  // Exact match (not .includes): a substring check would wrongly accept an
  // unrecognized dimension like "Pa" if it ever collided with "hpa"/"mbar".
  // hPa and mbar are kept as the device displays them (no conversion).
  const dim = dimension.trim().toLowerCase();
  if (dim === 'hpa' || dim === 'mbar' || dim === 'cmh2o' || dim === 'cmh20') return data;
  // Fail closed: an unrecognized dimension (e.g. "Pa") silently passed through
  // unchanged before, which is a 100x-class error with no signal it happened.
  throw new Error(`unsupported pressure dimension '${dimension}'`);
}

function ensureFlowLMin(data: Float32Array, dimension: string): Float32Array {
  // Exact match (not .includes): "ml/s" contains the substring "l/s" and was
  // wrongly accepted (and ×60'd) by a substring check.
  const dim = dimension.trim().toLowerCase();
  if (dim === 'l/s') {
    for (let i = 0; i < data.length; i++) data[i] = data[i]! * 60;
    return data;
  }
  if (dim === 'l/min') return data; // verified against the real card's RespFlow/FlowFull dimension
  // Fail closed: see passThroughPressure above.
  throw new Error(`unsupported flow dimension '${dimension}'`);
}

// ── event_<SID>.xml reader (no DOM — worker context, tolerant regex scan) ──

interface RawRespEvent {
  id: number;
  endTime: number;
  duration: number;
}

// extractAttr runs per-tag on a hot path (every DeviceEvent/RespEvent node in
// every session's event XML) — cache the compiled RegExp per attribute name
// instead of recompiling it on every call.
const ATTR_RES = new Map<string, RegExp>();

export function extractAttr(tag: string, name: string): string | null {
  let re = ATTR_RES.get(name);
  if (!re) {
    // Anchored on a preceding word boundary (start-of-tag or whitespace) so a
    // lookup for "Time" cannot match inside "EndTime" and vice versa. name is
    // escaped since it is interpolated into the pattern (e.g. "a.b" must not
    // match "axb").
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(`(?:^|[\\s"'])${escapedName}="([^"]*)"`);
    ATTR_RES.set(name, re);
  }
  const m = tag.match(re);
  return m ? (m[1] ?? null) : null;
}

function parseEventXml(xml: string): { settingsParams: Map<number, number>; respEvents: RawRespEvent[] } {
  const settingsParams = new Map<number, number>();
  const respEvents: RawRespEvent[] = [];

  // §3.1: only DeviceEventID="0" nodes are settings/parameter records;
  // last value wins if a ParameterID repeats (no time ordering preserved).
  for (const match of xml.matchAll(/<DeviceEvent\b[^>]*\/>/g)) {
    const tag = match[0];
    if (extractAttr(tag, 'DeviceEventID') !== '0') continue;
    const paramIdStr = extractAttr(tag, 'ParameterID');
    const newValueStr = extractAttr(tag, 'NewValue');
    if (paramIdStr === null || newValueStr === null) continue;
    const paramId = parseInt(paramIdStr, 10);
    const newValue = parseFloat(newValueStr);
    if (!Number.isFinite(paramId) || !Number.isFinite(newValue)) continue;
    settingsParams.set(paramId, newValue);
  }

  for (const match of xml.matchAll(/<RespEvent\b[^>]*\/>/g)) {
    const tag = match[0];
    const idStr = extractAttr(tag, 'RespEventID');
    const endTimeStr = extractAttr(tag, 'EndTime');
    const durationStr = extractAttr(tag, 'Duration');
    if (idStr === null || endTimeStr === null || durationStr === null) continue;
    const id = parseInt(idStr, 10);
    const endTime = parseFloat(endTimeStr);
    const duration = parseFloat(durationStr);
    if (!Number.isFinite(id) || !Number.isFinite(endTime) || !Number.isFinite(duration)) continue;
    respEvents.push({ id, endTime, duration });
  }

  return { settingsParams, respEvents };
}

// §3.3 discrete event codes mapped onto the shared ParsedMachineEvent union
// (OSA | CSA | HYP | RERA | FL — there is no generic "apnea" bucket, here or
// anywhere else in the codebase: BMC's event map uses the same union, and
// ResMed's unclassified-apnea type lives in a separate, EVE.edf-specific
// local type that only feeds the waveform overlay, not this pipeline).
// 103/105/106 (leakage-/pressure-/movement-related apnea variants) are NOT
// classified obstructive or central by the device — OSCAR maps all three to
// its own generic, unclassified `CPAP_Apnea` channel, distinct from its
// Obstructive/Central channels (review 4987728642 item 1). Labelling them
// OSA here would be a clinical mislabel the device itself does not make, so
// they are excluded from this map and handled separately in
// respEventsToMachineEvents below: counted (unclassifiedApneaCount) but never
// emitted as an OSA/any other typed event. Epoch codes (1-5), 131 snore, 141
// artifact, 161 critical leak, 221 timed breath, 261 deep sleep, and code 113
// (present in the raw enum but absent from OSCAR's own channel-mapping table)
// are intentionally dropped in v1 — unmapped codes fall through silently
// below. 181 (CSR) is also excluded from this map but, unlike the dropped
// codes above, is counted (csrCount) rather than silently discarded.
const RESP_EVENT_TYPE_MAP: Record<number, ParsedMachineEvent['type']> = {
  101: 'OSA',
  102: 'CSA',
  111: 'HYP',
  112: 'HYP',
  121: 'RERA',
  151: 'FL',
};

// Device codes counted but never mapped to a ParsedMachineEvent type — see
// the comment above RESP_EVENT_TYPE_MAP.
const UNCLASSIFIED_APNEA_CODES = new Set([103, 105, 106]);
const CSR_CODE = 181;

/**
 * §3.2: `EndTime * 1000 / 10` = milliseconds (native unit = 100ms ticks, not
 * 10ms — the spec text's own label was wrong; the code below and this
 * comment's arithmetic were already consistent with 100ms, only the label
 * lagged), so in seconds that is `EndTime / 10` — the same divisor `Duration`
 * uses directly for seconds. Not an asymmetric transform once both are
 * reduced to seconds; validated against a real card by cross-checking the
 * derived session duration (max EndTime/10) against the same session's
 * independently parsed WMEDF header duration (num_data_records *
 * dur_data_records) — they matched, confirming 100ms ticks over 10ms.
 * onsetSec is clamped at 0 (EndTime marks event END, not onset).
 */
interface RespEventsResult {
  events: ParsedMachineEvent[];
  /** Codes 103/105/106 — not obstructive/central per the device, counted but never typed. */
  unclassifiedApneaCount: number;
  /** Code 181 (Cheyne-Stokes respiration) — counted, no event type exists for it. */
  csrCount: number;
  /** Onset beyond the session's own duration (bad EndTime/Duration data) — dropped, not clamped. */
  droppedOutOfRangeCount: number;
}

function respEventsToMachineEvents(respEvents: RawRespEvent[], sessionDurationSeconds: number): RespEventsResult {
  const events: ParsedMachineEvent[] = [];
  let unclassifiedApneaCount = 0;
  let csrCount = 0;
  let droppedOutOfRangeCount = 0;
  for (const evt of respEvents) {
    if (evt.id === CSR_CODE) { csrCount++; continue; }
    if (UNCLASSIFIED_APNEA_CODES.has(evt.id)) { unclassifiedApneaCount++; continue; }
    const type = RESP_EVENT_TYPE_MAP[evt.id];
    if (!type) continue;
    const endTimeSec = evt.endTime / 10;
    const durationSec = evt.duration / 10;
    const onsetSec = Math.max(0, endTimeSec - durationSec);
    // Clamp range is [0, sessionDurationSeconds]; an onset past the session's
    // own end is bad EndTime/Duration data, dropped rather than clamped down
    // to the end (which would fabricate a plausible-looking position).
    if (onsetSec > sessionDurationSeconds) { droppedOutOfRangeCount++; continue; }
    events.push({ type, onsetSec, durationSec });
  }
  return { events, unclassifiedApneaCount, csrCount, droppedOutOfRangeCount };
}

// ── Settings extraction (Prisma Smart namespace, spec §4.1) ──────────────

function extractSettingsSnapshot(params: Map<number, number>): LowensteinSettingsSnapshot {
  const modeRaw = params.get(6);
  const mode: LowensteinTherapyMode | null = modeRaw === 1 ? 'CPAP' : (modeRaw === 2 ? 'APAP' : null);

  // Params 9/10 are raw hPa/100 on the wire, kept in hPa like the waveform channel.
  return {
    mode,
    pressureMin: params.has(9) ? (params.get(9) ?? 0) / 100 : null,
    pressureMax: params.has(10) ? (params.get(10) ?? 0) / 100 : null,
    softPapLevel: params.has(13) ? (params.get(13) ?? null) : null,
    autostart: params.has(17) ? (params.get(17) ?? 0) !== 0 : null,
    softStartMinutes: params.has(19) ? (params.get(19) ?? null) : null,
    humidifierLevel: params.has(16) ? (params.get(16) ?? null) : null,
  };
}

function snapshotToMachineSettings(
  snapshot: LowensteinSettingsSnapshot,
  device: LowensteinDeviceInfo,
): MachineSettings {
  const deviceModel = `${device.model} (${device.serial})`;

  const isApap = snapshot.mode === 'APAP';
  if (
    !snapshot.mode ||
    snapshot.pressureMin === null ||
    (isApap && snapshot.pressureMax === null)
  ) {
    // #569/#1036 honesty-gate precedent: an unrecognized/absent mode code
    // means we cannot confidently attribute pressures to CPAP or APAP —
    // never fabricate. The same applies to the pressures themselves: an
    // absent param 9 (or absent param 10 in APAP, which would collapse the
    // range to its min) must never be presented as an extracted 0 cmH2O:
    // that is exactly the trusted-zero shape that bit us on #1036.
    // settingsSource stays 'unavailable'.
    return {
      deviceModel,
      epap: 0,
      ipap: 0,
      pressureSupport: 0,
      papMode: 'Unknown',
      riseTime: null,
      trigger: null,
      cycle: null,
      easyBreathe: false,
      humidifierLevel: snapshot.humidifierLevel,
      smartStart: snapshot.autostart,
      settingsSource: 'unavailable',
    };
  }

  // Non-null by the guard above; for fixed CPAP an absent param 10 falls back
  // to the single fixed pressure, which IS the max of a fixed mode.
  const pressureMin = snapshot.pressureMin;
  const pressureMax = snapshot.pressureMax ?? pressureMin;
  const extendedSettings: Record<string, number> = {};
  if (snapshot.softPapLevel !== null) extendedSettings.softPapLevel = snapshot.softPapLevel;
  if (snapshot.softStartMinutes !== null) extendedSettings.softStartMinutes = snapshot.softStartMinutes;

  return {
    deviceModel,
    // Prisma Smart/Soft is a single-limb CPAP/APAP device, not bilevel — no
    // separate IPAP setting exists in the Smart namespace. For APAP, params
    // 9/10 are the actual read min/max pressure range (unlike ResMed's
    // AutoSet where only one derived signal exists — see #1036); for fixed
    // CPAP both fields carry the one fixed pressure.
    epap: pressureMin,
    ipap: isApap ? pressureMax : pressureMin,
    pressureSupport: 0, // no bilevel PS parameter in the Smart/Soft namespace (§4.1)
    papMode: snapshot.mode,
    riseTime: null,
    trigger: null,
    cycle: null,
    easyBreathe: false,
    humidifierLevel: snapshot.humidifierLevel,
    smartStart: snapshot.autostart,
    settingsSource: 'extracted',
    extendedSettings: Object.keys(extendedSettings).length > 0 ? extendedSettings : undefined,
  };
}

// ── Night-date bucketing (BMC precedent — noon-cutoff, not directory name) ──

export function lowensteinSessionNightDate(recordingDate: Date): string {
  const hour = recordingDate.getHours();
  const d = new Date(recordingDate);
  if (hour < 12) d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ── Main entry point ──────────────────────────────────────

/**
 * Parse all Löwenstein Prisma Smart/Soft files from an SD card upload.
 * Pairs event_<SID>.xml with signal_<SID>.wmedf by SID (variable-width,
 * case-insensitive, per spec §1.1). A session that fails to parse is
 * skipped, not fatal — collected into `warnings` and the import continues.
 */
// Only the flow/pressure signals the analysis pipeline actually reads —
// everything else in a WMEDF's signal block is decoded for nothing today.
const NEEDED_SIGNAL_LABELS = new Set(['RespFlow', 'FlowFull', 'Pressure', 'PressureMeasured']);

export function parseLowensteinFiles(
  inputFiles: { buffer: ArrayBuffer; path: string }[],
): { sessions: ParsedSession[]; settings: Record<string, MachineSettings>; device: LowensteinDeviceInfo; warnings: string[] } {
  const warnings: string[] = [];

  const { files, lineDevice } = expandPrismaLineFiles(inputFiles);

  const configFile = files.find((f) => f.path.toLowerCase().endsWith('config.pscfg'));
  let device: LowensteinDeviceInfo = {
    model: 'Prisma (untested model)',
    untestedModel: true,
    serial: 'Unknown',
    firmwareVersion: 'Unknown',
  };
  if (lineDevice) {
    const lineModel = lineDevice.modelId ? LINE_MODELS[lineDevice.modelId] : undefined;
    device = {
      model: lineModel ?? 'Prisma Line (untested model)',
      untestedModel: !lineModel,
      serial: lineDevice.serial?.trim() || 'Unknown',
      firmwareVersion: 'Unknown',
    };
    if (!lineDevice.modelId) {
      warnings.push('The device model could not be read from the card, so it is shown as an untested Prisma Line model.');
    }
    // Line uses different settings parameter ids than Smart (6 to 38); reading
    // them through the Smart map would show wrong pressures and modes.
    warnings.push('Machine settings are not read for Prisma Line cards yet.');
  } else if (configFile) {
    try {
      device = parseLowensteinConfig(JSON.parse(utf8Decoder.decode(configFile.buffer)));
    } catch {
      warnings.push('config.pscfg present but could not be parsed as JSON');
    }
  }

  const eventFiles = new Map<string, { buffer: ArrayBuffer; path: string }>();
  const signalFiles = new Map<string, { buffer: ArrayBuffer; path: string }>();
  const eventRe = /^event_(.+)\.xml$/i;
  const signalRe = /^signal_(.+)\.wmedf$/i;

  for (const f of files) {
    const base = f.path.split('/').pop() ?? f.path;
    const em = base.match(eventRe);
    if (em) {
      eventFiles.set((em[1] ?? '').toLowerCase(), f);
      continue;
    }
    const sm = base.match(signalRe);
    if (sm) {
      signalFiles.set((sm[1] ?? '').toLowerCase(), f);
    }
  }

  const sessions: ParsedSession[] = [];
  const settings: Record<string, MachineSettings> = {};
  // Tracks the durationSeconds of the session whose settings currently occupy
  // each nightDate slot, so a same-night settings collision resolves by
  // longest-session-wins below rather than by file/iteration order.
  const settingsSessionDuration: Record<string, number> = {};

  for (const [sid, signalFile] of Array.from(signalFiles)) {
    try {
      const wmedf = parseWmedfBuffer(signalFile.buffer, NEEDED_SIGNAL_LABELS);

      const flow = pickSignal(wmedf, 'RespFlow', 'FlowFull');
      if (!flow) {
        warnings.push(`Löwenstein session ${sid}: no RespFlow/FlowFull signal, skipped`);
        continue;
      }
      // An unsupported flow dimension throws here and is caught by this
      // session's outer catch below (session skipped, warning names it) —
      // flow is essential, there is no partial-session fallback for it.
      const flowData = ensureFlowLMin(flow.data, flow.meta.physicalDimension);

      const pressure = pickSignal(wmedf, 'Pressure', 'PressureMeasured');
      let pressureData: Float32Array | null = null;
      if (pressure) {
        const alignedPressure = alignPressureToFlow(pressure, flow);
        if (alignedPressure.length !== flowData.length) {
          // Settings metrics index pressure by breath indices derived from
          // flow, so a count that is not a whole multiple of pressure per
          // record (alignPressureToFlow) would misalign every sample. Drop
          // pressure for this session rather than guess an alignment.
          warnings.push(
            `Löwenstein session ${sid}: pressure sample count (${pressure.data.length}) does not match flow sample count (${flowData.length}), pressure excluded`
          );
        } else {
          try {
            pressureData = passThroughPressure(alignedPressure, pressure.meta.physicalDimension);
          } catch (err) {
            // Unlike flow, an unsupported pressure dimension degrades this
            // session to pressure-less rather than skipping it entirely.
            warnings.push(
              `Löwenstein session ${sid}: ${err instanceof Error ? err.message : 'pressure unit conversion failed'}, pressure excluded`
            );
          }
        }
      }

      const samplingRate = wmedf.durationSeconds > 0 ? flowData.length / wmedf.durationSeconds : 0;

      let machineEvents: ParsedMachineEvent[] | undefined;
      let sessionSettings: MachineSettings | null = null;

      const eventFile = eventFiles.get(sid);
      if (eventFile) {
        try {
          const { settingsParams, respEvents } = parseEventXml(utf8Decoder.decode(eventFile.buffer));
          const { events, unclassifiedApneaCount, csrCount, droppedOutOfRangeCount } =
            respEventsToMachineEvents(respEvents, wmedf.durationSeconds);
          machineEvents = events;
          if (unclassifiedApneaCount > 0) {
            warnings.push(
              `Löwenstein session ${sid}: ${unclassifiedApneaCount} device-scored apnea event(s) without an obstructive/central classification (codes 103/105/106) were not included in typed events`
            );
          }
          if (csrCount > 0) {
            warnings.push(`Löwenstein session ${sid}: ${csrCount} Cheyne-Stokes respiration (code 181) event(s) recorded`);
          }
          if (droppedOutOfRangeCount > 0) {
            warnings.push(
              `Löwenstein session ${sid}: ${droppedOutOfRangeCount} respiratory event(s) with onset beyond session duration, dropped`
            );
          }
          if (!lineDevice) {
            sessionSettings = snapshotToMachineSettings(extractSettingsSnapshot(settingsParams), device);
          }
        } catch {
          warnings.push(`Löwenstein session ${sid}: event XML present but could not be parsed`);
        }
      } else {
        warnings.push(`Löwenstein session ${sid}: no matching event_${sid}.xml, waveform-only session`);
      }

      sessions.push({
        deviceType: 'lowenstein',
        deviceModel: device.model,
        filePath: signalFile.path,
        flowData,
        pressureData,
        samplingRate,
        durationSeconds: wmedf.durationSeconds,
        recordingDate: wmedf.recordingDate,
        machineEvents,
      });

      if (sessionSettings) {
        // Main sleep session beats a nap regardless of file order: only
        // overwrite an existing same-night entry when this session is longer.
        const nightDate = lowensteinSessionNightDate(wmedf.recordingDate);
        const existingDuration = settingsSessionDuration[nightDate];
        if (existingDuration === undefined || wmedf.durationSeconds > existingDuration) {
          settings[nightDate] = sessionSettings;
          settingsSessionDuration[nightDate] = wmedf.durationSeconds;
        }
      }
    } catch (err) {
      // A session that fails to parse must not sink the whole import.
      warnings.push(`Löwenstein session ${sid}: failed to parse (${err instanceof Error ? err.message : 'unknown error'})`);
    }
  }

  return { sessions, settings, device, warnings };
}
