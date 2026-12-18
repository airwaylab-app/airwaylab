// ============================================================
// AirwayLab — Resvent iBreeze / Hoffrichter Point-Trend Parser
// Parses the THERAPY/CONFIG (device identity + settings config) and
// THERAPY/RECORD/<YYYYMM>/<DD>/<n> (per-session STAT/EV/W files) card layout
// shared by Resvent iBreeze 20A and Hoffrichter Point 2 / Trend II ST20/30
// SD cards — the two brands rebrand the same underlying hardware/firmware
// and share one on-card format, distinguished only by the `models` config
// string. Beta family, #2490.
//
// Format documented from OSCAR project behaviour (GPL-3, resvent_loader.cpp
// @ gitlab.com/pholy/OSCAR-code commit d16e40388d7b4dcbfc97afef85df43c520a03ccb)
// as reference documentation only — read for field names/offsets/gains, no
// OSCAR source lines reproduced here. Independent implementation, not
// validated against a real card (beta, no card in hand yet).
//
// Scope narrowing vs. the reference (both deliberate, flagged in the PR):
// - P<n>_<chunk> slow-rate channel files (IPAP/EPAP/Leak/Vt/MV/RR/Ti/I:E) are
//   NOT decoded. ParsedSession has no fields to hold them (only flowData/
//   pressureData), so decoding would be dead code — same reasoning as this
//   parser's own NEEDED_SIGNAL_LABELS-equivalent restriction below.
// - MachineSettings (papMode/pressures) are NOT extracted from the CONFIG
//   PMin/PMax keys. Confidently deriving papMode (CPAP vs APAP) needs either
//   the device's VentMode enum value (not visible in the reference source)
//   or an unverified min==max heuristic — this parser always returns
//   settingsSource: 'unavailable' rather than guess.
// - Clock offset: OSCAR (resvent_loader.cpp, AddEvent/AddWaveform/ReadUsage)
//   shifts every absolute timestamp by `kDateTimeOffset - timezoneOffset()`,
//   where kDateTimeOffset is a fixed 8h (device RTC is China Standard Time,
//   UTC+8, per the Resvent/Hoffrichter hardware) and timezoneOffset() is the
//   *viewing machine's* local UTC offset — a correction for Qt's local-time
//   round trip on OSCAR's own desktop host. Sign confirmed +8h (not -8h) by
//   re-reading resvent_loader.cpp:355,566,586,630,646,765,766 and
//   common.cpp:281, and cross-checked against a real LOG filename
//   (17/04124800 -> 2024/01/02 wall clock, resvent_loader.cpp:71).
//   AirwayLab's pipeline is NOT UTC end to end, though — every sibling
//   parser (edf-parser.ts, lowenstein-parser.ts, bmc-parser.ts) builds
//   recordingDate as `new Date(y, mo, d, h, mi, s)` straight from the
//   device's own wall-clock fields, i.e. the device's local wall clock is
//   carried through as the *server's* local wall clock (no timezone
//   conversion, matching how night-bucketing/getHours() elsewhere in this
//   codebase already assumes local fields). So here too: add the +8h to get
//   the device's true wall-clock instant as a UTC timestamp, read the
//   Y/M/D/H/M/S fields back off that with the UTC accessors, then build a
//   local Date from those fields the same way the other parsers do — see
//   resventWallClockDate() below. Applied to session start; EV<n> event
//   onsets stay session-relative (DT - secStart) so the offset cancels
//   there. Unverified against a real card — flagged in the PR.
// ============================================================

import type { ParsedSession, ParsedMachineEvent, MachineSettings, ResventDeviceInfo } from '../types';

// ── Constants ─────────────────────────────────────────────

/** Config files merged (in this order) into one key=value map. Later files win on key collision. */
const CONFIG_FILE_NAMES = ['ALARM', 'COMFORT', 'CHECK.TXT', 'SETTING', 'VERSION', 'SYSCFG', 'TCTRL'];

/** Every config/STAT/EV/W file on these cards opens with a fixed 4-byte binary prefix before its text/binary payload. */
const RECORD_PREFIX_BYTES = 4;

/** Event type code -> ParsedMachineEvent type. Periodic breathing (22) and snore (23) have no
 * type in the shared union — counted into warnings only, never fabricated as a typed event. */
const EVENT_TYPE_MAP: Record<number, ParsedMachineEvent['type']> = {
  17: 'OSA',
  18: 'CSA',
  19: 'HYP',
  20: 'FL',
  21: 'RERA',
};
const PERIODIC_BREATHING_CODE = 22;
const SNORE_CODE = 23;

/** Per-channel gain (physical = raw int16 * gain), from OSCAR's GetEventList() gain constants. */
const CHANNEL_GAIN: Record<string, number> = {
  pressure: 0.01,
  flow: 0.01,
  ipap: 0.01,
  epap: 0.01,
  leak: 0.1,
  vt: 1.0,
  mv: 0.01,
  rr: 0.1,
  ti: 0.001,
  'i:e': 0.001,
  press: 0.01,
};

const WAVEFORM_MAIN_HEADER_BYTES = 0x24;
const WAVEFORM_DESC_BLOCK_BYTES = 0x20;
const WAVEFORM_DESC_NAME_BYTES = 8;

// Sanity caps on header-declared channelCount/samplesPerChunk, guarding
// against a crafted/corrupt header driving an oversized allocation — same
// class of guard as lowenstein-parser.ts's MAX_SAMPLE_CNT_PER_RECORD. No
// real waveform chunk file declares anywhere near these counts.
const MAX_CHANNEL_COUNT = 64;
const MAX_SAMPLES_PER_CHUNK = 100_000;

/** OSCAR's kDateTimeOffset (device RTC is China Standard Time, UTC+8) with
 * timezoneOffset() == 0 — see the file header's "Clock offset" note. */
const RESVENT_CLOCK_OFFSET_SEC = 8 * 60 * 60;

const asciiDecoder = new TextDecoder('iso-8859-1');

// ── Brand + config parsing ────────────────────────────────

/** Point/Trend model strings are Hoffrichter's rebrand; everything else is Resvent. */
export function resventDeviceBrand(modelString: string): 'Resvent' | 'Hoffrichter' {
  const normalized = modelString.trim().toLowerCase();
  return normalized.includes('point') || normalized.includes('trend') ? 'Hoffrichter' : 'Resvent';
}

/**
 * Parses one CONFIG file's key=value lines, skipping the fixed 4-byte binary
 * prefix. Blank lines and lines without '=' are ignored rather than thrown on
 * — these files carry other binary sections this parser does not need.
 */
function parseConfigKeyValues(buffer: ArrayBuffer): Record<string, string> {
  const bytes = new Uint8Array(buffer);
  const text = asciiDecoder.decode(bytes.subarray(Math.min(RECORD_PREFIX_BYTES, bytes.length)));
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

/** Merges every present CONFIG_FILE_NAMES file (path match, case-insensitive, THERAPY/CONFIG/<name>) into one map. */
function parseResventConfig(files: { buffer: ArrayBuffer; path: string }[]): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const name of CONFIG_FILE_NAMES) {
    const file = files.find((f) => {
      const base = (f.path.split('/').pop() ?? f.path).toUpperCase();
      return base === name.toUpperCase();
    });
    if (!file) continue;
    Object.assign(merged, parseConfigKeyValues(file.buffer));
  }
  return merged;
}

function configToDeviceInfo(config: Record<string, string>): ResventDeviceInfo {
  const model = config.models ?? 'Unknown';
  const versionRaw = config.num;
  const version = versionRaw !== undefined && /^-?\d+$/.test(versionRaw) ? parseInt(versionRaw, 10) : null;
  return {
    brand: resventDeviceBrand(model),
    model,
    serial: config.sn ?? 'Unknown',
    version,
  };
}

// ── STAT<n> session timing ────────────────────────────────

interface SessionTiming {
  secStart: number;
  secUsed: number;
}

function parseResventStat(buffer: ArrayBuffer): SessionTiming {
  const kv = parseConfigKeyValues(buffer);
  const secStart = Number(kv.secStart);
  const secUsed = Number(kv.secUsed);
  if (!Number.isFinite(secStart) || !Number.isFinite(secUsed) || secStart <= 0 || secUsed <= 0) {
    throw new Error('missing, non-numeric, or non-positive secStart/secUsed');
  }
  return { secStart, secUsed };
}

// ── EV<n> event parsing ───────────────────────────────────

function parseResventEvents(
  buffer: ArrayBuffer,
  secStart: number,
  sessionDurationSec: number,
): { events: ParsedMachineEvent[]; periodicBreathingCount: number; snoreCount: number; droppedOutOfRangeCount: number } {
  const bytes = new Uint8Array(buffer);
  const text = asciiDecoder.decode(bytes.subarray(Math.min(RECORD_PREFIX_BYTES, bytes.length)));
  const events: ParsedMachineEvent[] = [];
  let periodicBreathingCount = 0;
  let snoreCount = 0;
  let droppedOutOfRangeCount = 0;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const fields: Record<string, string> = {};
    for (const part of line.split(',')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      fields[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
    const id = Number(fields.ID);
    const dt = Number(fields.DT);
    const dr = Number(fields.DR);
    if (!Number.isFinite(id) || !Number.isFinite(dt) || !Number.isFinite(dr)) continue;

    if (id === PERIODIC_BREATHING_CODE) {
      periodicBreathingCount++;
      continue;
    }
    if (id === SNORE_CODE) {
      snoreCount++;
      continue;
    }
    const type = EVENT_TYPE_MAP[id];
    if (!type) continue; // unmapped code — no typed event, no warning (unlike PB/snore these aren't in the brief's table)

    // DT is an absolute Unix-epoch second (OSCAR: QDateTime::fromTime_t(DT),
    // resvent_loader.cpp:415) — NOT session-relative. Onset within the
    // session is DT - secStart (the absolute clock offset applied to
    // secStart for recordingDate cancels out of this subtraction).
    const onsetSec = dt - secStart;
    if (onsetSec < 0 || onsetSec > sessionDurationSec) {
      droppedOutOfRangeCount++;
      continue;
    }
    events.push({ type, onsetSec, durationSec: dr });
  }

  return { events, periodicBreathingCount, snoreCount, droppedOutOfRangeCount };
}

// ── W<n>_<chunk> waveform parsing ──────────────────────────

interface WaveformChunk {
  channelNames: string[];
  samplesPerChunk: number[];
  samples: Int16Array[]; // one array per channel, samplesPerChunk[i] * numSuperFrames long
}

function parseWaveformChunk(buffer: ArrayBuffer): WaveformChunk {
  if (buffer.byteLength < WAVEFORM_MAIN_HEADER_BYTES) {
    throw new Error('waveform chunk shorter than the main header');
  }
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const channelCount = view.getUint16(0x12, true);
  if (channelCount < 0 || channelCount > MAX_CHANNEL_COUNT) {
    throw new Error(`bad channelCount (${channelCount})`);
  }

  const descBlocksBytes = channelCount * WAVEFORM_DESC_BLOCK_BYTES;
  if (buffer.byteLength < WAVEFORM_MAIN_HEADER_BYTES + descBlocksBytes) {
    throw new Error('waveform chunk shorter than its description blocks');
  }

  const channelNames: string[] = [];
  const samplesPerChunk: number[] = [];
  for (let i = 0; i < channelCount; i++) {
    const blockOffset = WAVEFORM_MAIN_HEADER_BYTES + i * WAVEFORM_DESC_BLOCK_BYTES;
    const name = asciiDecoder
      .decode(bytes.subarray(blockOffset, blockOffset + WAVEFORM_DESC_NAME_BYTES))
      .replace(/\0/g, ' ')
      .trim();
    const count = view.getUint16(blockOffset + 0x1e, true);
    if (count < 0 || count > MAX_SAMPLES_PER_CHUNK) {
      throw new Error(`bad samplesPerChunk (${count}) for channel "${name}"`);
    }
    channelNames.push(name);
    samplesPerChunk.push(count);
  }

  const dataOffset = WAVEFORM_MAIN_HEADER_BYTES + descBlocksBytes;
  const bytesPerSuperFrame = samplesPerChunk.reduce((sum, c) => sum + c * 2, 0);
  const availableBytes = buffer.byteLength - dataOffset;
  // Never trust a header-implied frame count — recompute from actual file
  // size, dropping any trailing partial super-frame (mirrors the WMEDF
  // parser's "recompute record count from file size" precedent).
  const numSuperFrames = bytesPerSuperFrame > 0 ? Math.floor(availableBytes / bytesPerSuperFrame) : 0;

  const samples: Int16Array[] = channelNames.map((_, i) => new Int16Array(samplesPerChunk[i]! * numSuperFrames));
  const writeIdx = new Array(channelCount).fill(0);
  let offset = dataOffset;
  for (let frame = 0; frame < numSuperFrames; frame++) {
    for (let ch = 0; ch < channelCount; ch++) {
      const count = samplesPerChunk[ch]!;
      const dest = samples[ch]!;
      for (let k = 0; k < count; k++) {
        dest[writeIdx[ch]++] = view.getInt16(offset, true);
        offset += 2;
      }
    }
  }

  return { channelNames, samplesPerChunk, samples };
}

function channelGain(name: string): number | undefined {
  return CHANNEL_GAIN[name.trim().toLowerCase()];
}

/**
 * Decodes and concatenates every W<n>_<chunk> file for one session (sorted
 * numerically by chunk index — each chunk is a self-contained file with its
 * own header/description blocks). Only Flow and Pressure channels are kept;
 * everything else (the P<n>_<chunk> slow-rate channels this parser skips
 * entirely, or a waveform channel with no gain-table entry) is ignored.
 */
function decodeSessionWaveform(
  chunkFiles: { buffer: ArrayBuffer; path: string; chunkIndex: number }[],
): { flowData: Float32Array; pressureData: Float32Array | null; samplingRate: number } {
  const sorted = [...chunkFiles].sort((a, b) => a.chunkIndex - b.chunkIndex);

  const flowParts: Float32Array[] = [];
  const pressureParts: Float32Array[] = [];
  let chunkDurationSec = 0;
  let flowSamplesPerChunk = 0;

  for (const f of sorted) {
    const view = new DataView(f.buffer);
    if (chunkDurationSec === 0 && f.buffer.byteLength >= WAVEFORM_MAIN_HEADER_BYTES) {
      chunkDurationSec = view.getUint16(0x10, true);
    }
    const chunk = parseWaveformChunk(f.buffer);
    for (let i = 0; i < chunk.channelNames.length; i++) {
      const name = chunk.channelNames[i]!.toLowerCase();
      const gain = channelGain(name);
      if (gain === undefined) continue;
      const raw = chunk.samples[i]!;
      const scaled = new Float32Array(raw.length);
      for (let k = 0; k < raw.length; k++) scaled[k] = raw[k]! * gain;
      if (name === 'flow') {
        flowParts.push(scaled);
        flowSamplesPerChunk = chunk.samplesPerChunk[i]!;
      } else if (name === 'pressure' || name === 'press') {
        pressureParts.push(scaled);
      }
    }
  }

  const flowData = concatFloat32(flowParts);
  const pressureData = pressureParts.length === flowParts.length && pressureParts.length > 0 ? concatFloat32(pressureParts) : null;
  const samplingRate = chunkDurationSec > 0 && flowSamplesPerChunk > 0 ? flowSamplesPerChunk / chunkDurationSec : 0;

  return { flowData, pressureData, samplingRate };
}

function concatFloat32(parts: Float32Array[]): Float32Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

// ── Session grouping ───────────────────────────────────────

interface RecordGroup {
  n: string;
  statFile?: { buffer: ArrayBuffer; path: string };
  eventFile?: { buffer: ArrayBuffer; path: string };
  waveformChunks: { buffer: ArrayBuffer; path: string; chunkIndex: number }[];
}

const STAT_RE = /^STAT(\w+)$/i;
const EV_RE = /^EV(\w+)$/i;
const W_RE = /^W(\w+)_(\d+)$/i;

// THERAPY/RECORD/<YYYYMM>/<DD>/<file> — the session number `n` in STAT<n>/
// EV<n>/W<n>_<chunk> restarts each day, so the day folder must be part of the
// group key or two different days' session "1" collide into one session.
const RECORD_DAY_RE = /THERAPY\/RECORD\/(\d{6})\/(\d{1,2})\//i;

function groupRecordFiles(files: { buffer: ArrayBuffer; path: string }[]): Map<string, RecordGroup> {
  const groups = new Map<string, RecordGroup>();
  const getGroup = (dayKey: string, n: string): RecordGroup => {
    const key = `${dayKey}/${n.toLowerCase()}`;
    let g = groups.get(key);
    if (!g) {
      g = { n, waveformChunks: [] };
      groups.set(key, g);
    }
    return g;
  };

  for (const f of files) {
    const dayMatch = f.path.match(RECORD_DAY_RE);
    if (!dayMatch) continue;
    const dayKey = `${dayMatch[1]}/${dayMatch[2]!.padStart(2, '0')}`;
    const base = f.path.split('/').pop() ?? f.path;

    const statMatch = base.match(STAT_RE);
    if (statMatch) {
      getGroup(dayKey, statMatch[1]!).statFile = f;
      continue;
    }
    const evMatch = base.match(EV_RE);
    if (evMatch) {
      getGroup(dayKey, evMatch[1]!).eventFile = f;
      continue;
    }
    const wMatch = base.match(W_RE);
    if (wMatch) {
      getGroup(dayKey, wMatch[1]!).waveformChunks.push({ buffer: f.buffer, path: f.path, chunkIndex: parseInt(wMatch[2]!, 10) });
    }
  }

  return groups;
}

/**
 * Turns a raw Resvent epoch-seconds value (already +8h clock-corrected) into
 * a `Date` built from LOCAL fields matching the device's own wall clock —
 * same convention as edf-parser.ts/lowenstein-parser.ts/bmc-parser.ts, which
 * all construct `new Date(y, mo, d, h, mi, s)` directly from the device's
 * wall-clock fields rather than carrying an absolute UTC instant. Reads the
 * corrected epoch value's calendar fields via the UTC accessors (so this
 * function's result is independent of the server's own timezone) and feeds
 * them into the local Date constructor, so a downstream `.getHours()` call
 * (resventSessionNightDate, and any consumer treating recordingDate as local
 * wall-clock time) sees the device's actual recording hour.
 */
function resventWallClockDate(correctedEpochSec: number): Date {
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

/** Mirrors lowensteinSessionNightDate's noon-cutoff bucketing: a session that starts before noon belongs to the previous calendar night. */
export function resventSessionNightDate(recordingDate: Date): string {
  const hour = recordingDate.getHours();
  const d = new Date(recordingDate);
  if (hour < 12) d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ── Main entry point ──────────────────────────────────────

export function parseResventFiles(
  files: { buffer: ArrayBuffer; path: string }[],
): { sessions: ParsedSession[]; settings: Record<string, MachineSettings>; device: ResventDeviceInfo; warnings: string[] } {
  const warnings: string[] = [];

  const config = parseResventConfig(files);
  const device = configToDeviceInfo(config);

  const groups = groupRecordFiles(files);
  const sessions: ParsedSession[] = [];

  for (const [, group] of Array.from(groups)) {
    try {
      if (!group.statFile) {
        warnings.push(`Resvent session ${group.n}: no STAT file, skipped`);
        continue;
      }
      if (group.waveformChunks.length === 0) {
        warnings.push(`Resvent session ${group.n}: no waveform (W) files, skipped`);
        continue;
      }

      const timing = parseResventStat(group.statFile.buffer);
      const { flowData, pressureData, samplingRate } = decodeSessionWaveform(group.waveformChunks);
      if (flowData.length === 0) {
        warnings.push(`Resvent session ${group.n}: no Flow channel found in waveform files, skipped`);
        continue;
      }
      if (!(samplingRate > 0)) {
        warnings.push(`Resvent session ${group.n}: could not determine a valid sampling rate (chunk duration or samples-per-chunk was zero), skipped`);
        continue;
      }

      let machineEvents: ParsedMachineEvent[] | undefined;
      if (group.eventFile) {
        try {
          const { events, periodicBreathingCount, snoreCount, droppedOutOfRangeCount } = parseResventEvents(
            group.eventFile.buffer,
            timing.secStart,
            timing.secUsed,
          );
          machineEvents = events;
          if (periodicBreathingCount > 0) {
            warnings.push(`Resvent session ${group.n}: ${periodicBreathingCount} periodic breathing event(s) recorded (not a typed event)`);
          }
          if (snoreCount > 0) {
            warnings.push(`Resvent session ${group.n}: ${snoreCount} snore event(s) recorded (not a typed event)`);
          }
          if (droppedOutOfRangeCount > 0) {
            warnings.push(`Resvent session ${group.n}: ${droppedOutOfRangeCount} event(s) with onset beyond session duration, dropped`);
          }
        } catch {
          warnings.push(`Resvent session ${group.n}: event file present but could not be parsed`);
        }
      } else {
        warnings.push(`Resvent session ${group.n}: no matching EV file, waveform-only session`);
      }

      sessions.push({
        deviceType: 'resvent',
        deviceModel: device.model,
        filePath: group.statFile.path,
        flowData,
        pressureData,
        samplingRate,
        durationSeconds: timing.secUsed,
        recordingDate: resventWallClockDate(timing.secStart + RESVENT_CLOCK_OFFSET_SEC),
        machineEvents,
      });
    } catch (err) {
      warnings.push(`Resvent session ${group.n}: failed to parse (${err instanceof Error ? err.message : 'unknown error'})`);
    }
  }

  // MachineSettings extraction is intentionally not attempted in v1 (see file
  // header) — callers fall back to their own 'unavailable' settings object,
  // same as a Löwenstein night with no matching event file.
  return { sessions, settings: {}, device, warnings };
}
