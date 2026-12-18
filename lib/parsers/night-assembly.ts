// ============================================================
// AirwayLab — Shared EDF-file-to-night-assembly parse step (#1018)
// One place that turns a raw BRP.edf buffer into a session or a
// classified warning, used by the analysis worker, the waveform
// worker, and the research-contribution extractor so a bad file is
// reported the same way everywhere instead of vanishing silently on
// two of the three paths.
// ============================================================

import { parseEDF, ZERO_SAMPLE_EDF_ERROR_PREFIX } from './edf-parser';
import type { EDFFile } from '../types';

export interface NightAssemblyWarning {
  checkpoint: string;
  detail: string;
  tags: Record<string, string | number>;
}

export interface NightAssemblyOutcome {
  /** The decoded session, or null when the file failed to parse. */
  session: EDFFile | null;
  /** Zero or more warnings for this file (a session can be both decoded and truncated/repaired). */
  warnings: NightAssemblyWarning[];
}

/**
 * Classify an EDF parse-time exception into a warning shape (#1018 mechanism
 * 5): dedicated checkpoints for a missing flow signal and a zero-sample file
 * so Sentry can group each pattern apart from a generic parse failure.
 * zero_sample_session carries no filename, path, or timestamp-derived name in
 * its detail or tags (aggregated per run by the caller), the other
 * checkpoints keep the filename as before. Exported so the analysis worker's
 * header-only planning step (a parseEDFHeader failure, before any buffer is
 * fully parsed) and this module's full per-file parse produce identical
 * output for the same error instead of two copies of the same logic.
 */
export function classifyEdfParseFailure(path: string, err: unknown): NightAssemblyWarning {
  const filename = path.split('/').pop() || path;
  const detail = err instanceof Error ? err.message : String(err);
  const isNoFlowSignal = detail.startsWith('No flow signal found');
  const isZeroSample = detail.startsWith(ZERO_SAMPLE_EDF_ERROR_PREFIX);
  const checkpoint = isNoFlowSignal ? 'no_flow_signal' : isZeroSample ? 'zero_sample_session' : 'parse_file_failed';
  return isZeroSample
    ? { checkpoint, detail, tags: { error: detail } }
    : { checkpoint, detail: `Failed to parse ${filename}: ${detail}`, tags: { file: filename, error: detail } };
}

/**
 * Parse one EDF file's buffer with parseEDF, classifying a parse failure
 * instead of letting it throw, and flagging a truncated or header-record-count-
 * repaired result. Matches the analysis worker's pre-existing decodeNightSessions
 * classification exactly (#1018 mechanism 1): record_count_repaired and
 * zero_sample_session carry no filename, path, or timestamp-derived name in
 * their detail or tags (aggregated per run by the caller), the other
 * checkpoints keep the filename as before.
 */
export function parseEdfFileForNight(buffer: ArrayBuffer, path: string): NightAssemblyOutcome {
  const warnings: NightAssemblyWarning[] = [];
  try {
    const edf = parseEDF(buffer, path);
    if (edf.truncated) {
      const filename = path.split('/').pop() || path;
      warnings.push({
        checkpoint: 'truncated_edf',
        detail: `Truncated EDF file ${filename}: parsed ${edf.recordsParsed} of ${edf.recordsExpected} records`,
        tags: { file: filename, records_parsed: String(edf.recordsParsed ?? 0), records_expected: String(edf.recordsExpected ?? 0) },
      });
    }
    if (edf.repaired) {
      warnings.push({
        checkpoint: 'record_count_repaired',
        detail: `Repaired EDF record count: header said ${edf.header.numDataRecords}, file size holds ${edf.recordsParsed}`,
        tags: { records_parsed: String(edf.recordsParsed ?? 0), records_expected: String(edf.recordsExpected ?? 0), repaired: 'true' },
      });
    }
    return { session: edf, warnings };
  } catch (err) {
    return { session: null, warnings: [classifyEdfParseFailure(path, err)] };
  }
}

/**
 * Reduce a file list to one entry per path, first occurrence wins (#1018
 * mechanism 8). The analysis worker already applies this itself (its
 * filesByPath Map keeps only the first entry per path before planning), so a
 * BRP.edf a folder scan lists twice is read and counted once there; the
 * waveform and contribution paths iterated their plan list directly and
 * double-counted a repeated path's samples and duration. Both call this
 * before parsing so all three agree.
 */
export function dedupeByPath<T extends { path: string }>(files: ReadonlyArray<T>): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const f of files) {
    if (seen.has(f.path)) continue;
    seen.add(f.path);
    result.push(f);
  }
  return result;
}
