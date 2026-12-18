// ============================================================
// AirwayLab — EVE.edf Parser (Machine-Recorded Events)
// Parses EDF+ Annotations (TAL format) from ResMed EVE.edf files.
// Extracts apnea, hypopnea, and other machine-scored events.
// ============================================================

import { deriveRecordCount } from './record-count';

interface MachineEvent {
  /** Seconds from session start */
  onsetSec: number;
  /**
   * Duration in seconds, or null when the annotation carries no duration field
   * (#544). Unknown, never 0 or a guess: duration-based metrics leave it out.
   */
  durationSec: number | null;
  /** Raw annotation label from EVE.edf */
  rawLabel: string;
  /** Normalised event type */
  type: 'obstructive-apnea' | 'central-apnea' | 'hypopnea' | 'unclassified-apnea' | 'rera';
}

/** Map lowercase annotation labels to normalised event types */
const LABEL_MAP: Record<string, MachineEvent['type']> = {
  'obstructive apnea': 'obstructive-apnea',
  'central apnea': 'central-apnea',
  'hypopnea': 'hypopnea',
  'apnea': 'unclassified-apnea',
  'rera': 'rera',
  'arousal': 'rera',
};

/** Labels to silently skip (not events) */
const SKIP_LABELS = new Set(['recording starts', '']);

/**
 * Parse an EVE.edf file and extract machine-recorded events.
 * Returns an empty array if the file can't be parsed (non-fatal).
 * `unknownLabels`, when given, collects annotation labels with no mapping
 * (device diagnostics, #1087). It never changes the returned events.
 */
export function parseEVE(buffer: ArrayBuffer, unknownLabels?: Set<string>): MachineEvent[] {
  try {
    return parseEVEUnsafe(buffer, unknownLabels);
  } catch {
    return [];
  }
}

function parseEVEUnsafe(buffer: ArrayBuffer, unknownLabels?: Set<string>): MachineEvent[] {
  if (buffer.byteLength < 256) return [];

  const decoder = new TextDecoder('ascii');

  // --- Fixed header (256 bytes) ---
  const headerBytes = parseInt(readField(buffer, decoder, 184, 8)) || 0;
  // Math.max(0, ...) so a `-1` ("unknown", allowed mid-recording by the EDF
  // spec) doesn't survive as -1 and skip the ===0 guard below (#1018).
  const numDataRecords = Math.max(0, parseInt(readField(buffer, decoder, 236, 8)) || 0);
  const numSignals = parseInt(readField(buffer, decoder, 252, 4)) || 0;

  if (numSignals === 0 || headerBytes === 0) return [];
  if (buffer.byteLength < headerBytes) return [];

  // --- Find "EDF Annotations" signal ---
  let annotIdx = -1;
  for (let i = 0; i < numSignals; i++) {
    const label = readField(buffer, decoder, 256 + i * 16, 16);
    if (label.toLowerCase().includes('edf annotation')) {
      annotIdx = i;
      break;
    }
  }

  if (annotIdx === -1) return [];

  // --- Read numSamples per signal (needed to compute record layout) ---
  const samplesPerSignal: number[] = [];
  const samplesOffset = 256 + numSignals * (16 + 80 + 8 + 8 + 8 + 8 + 8 + 80);
  for (let i = 0; i < numSignals; i++) {
    samplesPerSignal.push(
      parseInt(readField(buffer, decoder, samplesOffset + i * 8, 8)) || 0
    );
  }

  // Annotation signal bytes per record = numSamples * 2 (EDF stores as int16 but TAL uses raw bytes)
  const annotBytesPerRecord = samplesPerSignal[annotIdx]! * 2;
  if (annotBytesPerRecord === 0) return [];

  // Compute byte offset of annotation signal within each data record
  let annotOffsetInRecord = 0;
  for (let i = 0; i < annotIdx; i++) {
    annotOffsetInRecord += samplesPerSignal[i]! * 2;
  }

  const recordSize = samplesPerSignal.reduce((sum, n) => sum + n * 2, 0);

  // numDataRecords is `-1`/0 or stale-low for the same reasons as parseEDF
  // (#1018 mechanism 1): derive the real count from the file size so a night
  // still finalising when the card was pulled doesn't lose its events. The
  // annotEnd bounds check below still guards a genuinely over-declared header.
  const { count: actualNumRecords } = deriveRecordCount(
    numDataRecords,
    buffer.byteLength,
    headerBytes,
    recordSize
  );

  // --- Parse each data record's annotation bytes ---
  const events: MachineEvent[] = [];
  const utf8Decoder = new TextDecoder('utf-8');

  for (let rec = 0; rec < actualNumRecords; rec++) {
    const recordStart = headerBytes + rec * recordSize;
    const annotStart = recordStart + annotOffsetInRecord;
    const annotEnd = annotStart + annotBytesPerRecord;

    if (annotEnd > buffer.byteLength) break;

    const annotBytes = new Uint8Array(buffer, annotStart, annotBytesPerRecord);
    const annotStr = utf8Decoder.decode(annotBytes);

    // Split on \x00 to get individual TALs
    const tals = annotStr.split('\x00');

    for (const tal of tals) {
      if (tal.length === 0) continue;

      // Parse TAL: +onset\x14\x14 (timekeeping) or +onset\x15duration\x14annotation\x14
      const event = parseTAL(tal, unknownLabels);
      if (event) events.push(event);
    }
  }

  // Sort by onset time
  events.sort((a, b) => a.onsetSec - b.onsetSec);

  return events;
}

/**
 * Parse a single TAL (Time-stamped Annotation List) string.
 * Format: +onset\x15duration\x14annotation\x14
 * Returns null if it's a timekeeping TAL or unrecognised annotation.
 */
function parseTAL(tal: string, unknownLabels?: Set<string>): MachineEvent | null {
  // Find the onset (before \x15 or \x14)
  const durationSepIdx = tal.indexOf('\x15');
  const annotSepIdx = tal.indexOf('\x14');

  if (annotSepIdx === -1) return null;

  // The duration field (\x15duration) is optional in EDF+. A timekeeping TAL
  // (+onset\x14\x14) has no duration and an empty label, and is skipped below
  // via SKIP_LABELS. Some ResMed firmware writes events with no duration at all
  // (OSCAR: "Hyponeas may not have any duration!"); those are kept with an
  // unknown (null) duration instead of dropped (#544). Which counts they reach
  // is decided downstream (lib/analyzers/ned-engine.ts, workers/analysis-worker.ts).
  const hasDuration = durationSepIdx !== -1 && durationSepIdx < annotSepIdx;

  const onsetStr = tal.slice(0, hasDuration ? durationSepIdx : annotSepIdx);
  const durationStr = hasDuration ? tal.slice(durationSepIdx + 1, annotSepIdx) : null;

  // Extract annotation text between first \x14 and second \x14 (or end)
  const restAfterFirstSep = tal.slice(annotSepIdx + 1);
  const secondSepIdx = restAfterFirstSep.indexOf('\x14');
  const annotationText = secondSepIdx >= 0
    ? restAfterFirstSep.slice(0, secondSepIdx)
    : restAfterFirstSep;

  const onset = parseFloat(onsetStr.replace('+', ''));
  // An empty duration field (+onset\x15\x14label\x14) is the same as no
  // duration field: unknown, kept as null rather than dropped as NaN.
  const duration =
    durationStr === null || durationStr.trim() === '' ? null : parseFloat(durationStr);

  if (isNaN(onset) || (duration !== null && isNaN(duration))) return null;

  const labelLower = annotationText.toLowerCase().trim();

  // Skip non-event annotations
  if (SKIP_LABELS.has(labelLower)) return null;

  // Map to event type
  const type = LABEL_MAP[labelLower];
  if (!type) {
    unknownLabels?.add(annotationText.trim());
    return null;
  }

  return {
    onsetSec: onset,
    durationSec: duration,
    rawLabel: annotationText.trim(),
    type,
  };
}

function readField(buffer: ArrayBuffer, decoder: TextDecoder, offset: number, length: number): string {
  if (offset + length > buffer.byteLength) return '';
  return decoder.decode(new Uint8Array(buffer, offset, length)).trim();
}

/**
 * Read the EVE.edf header start wall-clock as epoch milliseconds, parsed with the
 * SAME rules as the BRP recording date in lib/parsers/edf-parser (EDF `dd.mm.yy`
 * 2-digit year: <85 -> 2000s else 1900s; local time). The two MUST match so an
 * event's EVE-relative onset can be placed on the concatenated multi-session flow
 * timeline. Returns null when the header date/time can't be read.
 */
export function parseEVEStartMs(buffer: ArrayBuffer): number | null {
  try {
    if (buffer.byteLength < 256) return null;
    const decoder = new TextDecoder('ascii');
    const startDate = readField(buffer, decoder, 168, 8); // dd.mm.yy
    const startTime = readField(buffer, decoder, 176, 8); // hh.mm.ss
    const d = startDate.split('.');
    if (d.length < 3) return null;
    let year = parseInt(d[2] || '');
    if (Number.isNaN(year)) return null;
    if (year < 100) year += year < 85 ? 2000 : 1900;
    const t = startTime.split('.');
    const date = new Date(
      year,
      (parseInt(d[1] || '1') || 1) - 1,
      parseInt(d[0] || '1') || 1,
      parseInt(t[0] || '0') || 0,
      parseInt(t[1] || '0') || 0,
      parseInt(t[2] || '0') || 0,
    );
    const ms = date.getTime();
    return Number.isNaN(ms) ? null : ms;
  } catch {
    return null;
  }
}
