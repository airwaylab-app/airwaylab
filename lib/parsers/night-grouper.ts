// ============================================================
// AirwayLab — Night Grouper
// Groups EDF sessions by sleep night using DATALOG folder dates
// Ported from VibeCoder75321/Multi-Night-Glasgow-Index-Analyzer
// ============================================================

import type { EDFFile } from '../types';

/** The two EDFFile fields night assignment actually reads. The worker groups
 * header-only stubs with this shape before decoding samples (#531, #766). */
export type NightSession = Pick<EDFFile, 'filePath' | 'recordingDate'>;

interface FileGroup {
  nightDate: string; // YYYY-MM-DD
  sessions: EDFFile[];
}

/**
 * Extract folder date from webkitRelativePath.
 * Looks for DATALOG/YYYYMMDD/ pattern.
 */
export function extractFolderDate(filePath: string): string | null {
  const match = filePath.match(/DATALOG\/(\d{8})\//);
  if (match) {
    const d = match[1]!;
    return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
  }
  return null;
}

/**
 * Extract date from BRP filename (YYYYMMDD_HHMMSS_BRP.edf).
 * Exported so lib/file-manifest.ts can reuse the exact same fallback logic
 * (year-folder cards) instead of re-implementing it and risking drift.
 */
export function extractFilenameDate(filePath: string): string | null {
  const match = filePath.match(/(\d{8})_(\d{6})_BRP/i);
  if (match) {
    const d = match[1]!;
    return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
  }
  return null;
}

/**
 * Extract date from PLD filename (YYYYMMDD_HHMMSS_PLD.edf).
 */
export function extractPLDFilenameDate(filePath: string): string | null {
  const match = filePath.match(/(\d{8})_(\d{6})_PLD/i);
  if (match) {
    const d = match[1]!;
    return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
  }
  return null;
}

/**
 * Determine the sleep night date for a session.
 *
 * Priority:
 * 1. DATALOG folder date (most reliable — ResMed groups by night)
 * 2. Heuristic from recording start time:
 *    - 6 PM to midnight → current date
 *    - Midnight to noon → previous date
 *    - Noon to 6 PM → current date
 */
function determineSleepNight(edf: NightSession): string {
  // Try folder date first
  const folderDate = extractFolderDate(edf.filePath);
  if (folderDate) return folderDate;

  // Fallback: filename date + time heuristic
  const filenameDate = extractFilenameDate(edf.filePath);
  const hour = edf.recordingDate.getHours();

  if (filenameDate) {
    if (hour < 12) {
      // Before noon → belongs to previous night
      const prev = new Date(edf.recordingDate);
      prev.setDate(prev.getDate() - 1);
      return localDateStr(prev);
    }
    return filenameDate;
  }

  // Final fallback: use recording date with time heuristic
  if (hour >= 18) {
    return localDateStr(edf.recordingDate);
  } else if (hour < 12) {
    const prev = new Date(edf.recordingDate);
    prev.setDate(prev.getDate() - 1);
    return localDateStr(prev);
  }
  return localDateStr(edf.recordingDate);
}

/** Format a Date as YYYY-MM-DD in local time (not UTC) */
function localDateStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Group parsed EDF files into nights.
 * Each night may contain multiple sessions (e.g., mask removal mid-night).
 * Sessions within a night are sorted by recording start time.
 */
export function groupByNight(edfs: EDFFile[]): FileGroup[] {
  return groupSessionsByNight(edfs);
}

/**
 * Same grouping over anything that carries a file path and a recording date.
 * The worker uses it on header-only stubs so it can decide the nights before
 * decoding any samples (#531, #766). groupByNight is this with T = EDFFile, so
 * the two can never assign a file to different nights.
 */
export function groupSessionsByNight<T extends NightSession>(
  edfs: T[]
): { nightDate: string; sessions: T[] }[] {
  const groups: Map<string, T[]> = new Map();

  for (const edf of edfs) {
    const night = determineSleepNight(edf);
    if (!groups.has(night)) groups.set(night, []);
    groups.get(night)!.push(edf);
  }

  // Sort sessions within each night by recording time
  const result: { nightDate: string; sessions: T[] }[] = [];
  groups.forEach((sessions, nightDate) => {
    sessions.sort((a, b) => a.recordingDate.getTime() - b.recordingDate.getTime());
    result.push({ nightDate, sessions });
  });

  // Sort nights by date (most recent first)
  result.sort((a, b) => b.nightDate.localeCompare(a.nightDate));

  return result;
}

/** Minimum BRP/FLW size to be analysable (~17 min of 25 Hz flow). Files below
 * this hold too little signal for the engines. Kept as a named constant so the
 * upload error can explain the size cut, not just silently drop the file. */
export const MIN_BRP_SIZE_BYTES = 50 * 1024;

/**
 * Name-only BRP/FLW match (no size gate). Lets the upload path tell
 * "no flow file at all" (wrong folder / non-ResMed card) apart from "flow files
 * are present but below the analysis-size threshold" (legitimately short
 * sessions), so the error names the real cause instead of wrongly telling the
 * user to re-select the SD card (#169). Does not change which files get analysed.
 */
export function filterBRPFilesByName(
  files: { name: string; path: string; size: number }[]
): { name: string; path: string; size: number }[] {
  return files.filter((f) => {
    const name = f.name.toLowerCase();
    return name.endsWith('brp.edf') || name.endsWith('_brp.edf') ||
           name.endsWith('flw.edf') || name.endsWith('_flw.edf');
  });
}

/**
 * Filter uploaded files to valid flow data files (BRP.edf or FLW.edf, > 50KB).
 * BRP = AirSense 10/11; FLW = AirCurve 10/11 (bilevel devices).
 * Previous 2MB threshold was too aggressive — short sessions (common with
 * UARS patients who wake frequently) can produce legitimately small files.
 */
export function filterBRPFiles(
  files: { name: string; path: string; size: number }[]
): { name: string; path: string; size: number }[] {
  return filterBRPFilesByName(files).filter((f) => f.size > MIN_BRP_SIZE_BYTES);
}

/**
 * Filter uploaded files to only valid PLD.edf therapy data files (any size).
 * PLD files contain low-resolution (0.5 Hz) machine-computed therapy metrics.
 */
export function filterPLDFiles(
  files: { name: string; path: string; size: number }[]
): { name: string; path: string; size: number }[] {
  return files.filter((f) => {
    const name = f.name.toLowerCase();
    return name.endsWith('pld.edf') || name.endsWith('_pld.edf');
  });
}

/**
 * Filter uploaded files to only valid SA2.edf oximetry files (any size).
 * SA2 files contain pulse oximetry data from integrated/paired oximeters.
 */
export function filterSA2Files(
  files: { name: string; path: string; size: number }[]
): { name: string; path: string; size: number }[] {
  return files.filter((f) => {
    const name = f.name.toLowerCase();
    return name.endsWith('sa2.edf') || name.endsWith('_sa2.edf');
  });
}

/**
 * Filter uploaded files to ResMed _SAD.edf session files (#1444). Every
 * AirSense session writes one, with 1 Hz Pulse.1s and SpO2.1s signals that
 * hold real values only when an oximeter (for example via AirBridge) was
 * connected; otherwise every sample is the no-data value.
 */
export function filterSADFiles(
  files: { name: string; path: string; size: number }[]
): { name: string; path: string; size: number }[] {
  return files.filter((f) => f.name.toLowerCase().endsWith('_sad.edf'));
}

/** STR.edf, any case, or the name macOS and Windows give a second copy: STR (1).edf, STR (2).edf. */
const STR_FILE_NAME_RE = /^str(?: \((\d+)\))?\.edf$/i;

/**
 * True when a path may be the card's STR.edf (#2208). Every STR lookup uses
 * this one check. It matches the exact file name in any case and the
 * duplicate-copy names, and never a macOS "._" metadata file (._STR.edf, which
 * a Mac writes next to STR.edf on a FAT card) or anything inside a "._" folder.
 */
export function isSTRFilePath(path: string): boolean {
  const segments = path.split(/[\\/]/).filter((seg) => seg !== '');
  if (segments.some((seg) => seg.startsWith('._'))) return false;
  return STR_FILE_NAME_RE.test(segments.at(-1) ?? '');
}

/** The STR candidates of a file list: the exact name first, then the copies, each in list order. */
function strFileCandidates<T extends { path: string }>(files: T[]): T[] {
  const candidates = files.filter((f) => isSTRFilePath(f.path));
  const isCopy = (f: T) => (STR_FILE_NAME_RE.exec(f.path.split(/[\\/]/).at(-1) ?? '')?.[1] !== undefined ? 1 : 0);
  return candidates.sort((a, b) => isCopy(a) - isCopy(b));
}

/**
 * Find STR.edf file from file list (case-insensitive). With several
 * candidates and no file bytes at hand, the exact name comes first.
 */
export function findSTRFile(
  files: { name: string; path: string }[]
): { name: string; path: string } | null {
  return strFileCandidates(files)[0] ?? null;
}

/**
 * When an STR.edf's last record ends, in ms since the epoch, from the header
 * only: start date and time plus records times record duration. The records
 * are the whole records the file holds, the count parseSTR reads, so a header
 * that says -1 still counts. Null when the header cannot be read.
 */
export function strRecordingEndMs(buffer: ArrayBuffer): number | null {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 256) return null;
  const field = (offset: number, length: number) =>
    String.fromCharCode(...bytes.subarray(offset, offset + length)).trim();
  const numSignals = Math.max(0, parseInt(field(252, 4)) || 0);
  if (bytes.length < 256 + numSignals * 256) return null;
  const headerBytes = Math.max(0, parseInt(field(184, 8)) || 0);
  const recordDuration = parseFloat(field(244, 8)) || 1;
  // Samples per record sit after label 16, transducer 80, dimension 8,
  // physical min/max 8+8, digital min/max 8+8 and prefiltering 80.
  const samplesOffset = 256 + numSignals * 216;
  let samplesPerRecord = 0;
  for (let i = 0; i < numSignals; i++) {
    samplesPerRecord += Math.max(0, parseInt(field(samplesOffset + i * 8, 8)) || 0);
  }
  const bytesPerRecord = samplesPerRecord * 2;
  const records = bytesPerRecord > 0 ? Math.max(0, Math.floor((bytes.length - headerBytes) / bytesPerRecord)) : 0;
  const [day, month, yy] = field(168, 8).split('.').map((p) => parseInt(p));
  const [hour, minute, second] = field(176, 8).split('.').map((p) => parseInt(p) || 0);
  if (!day || !month || yy === undefined || Number.isNaN(yy)) return null;
  const year = yy < 100 ? yy + (yy < 85 ? 2000 : 1900) : yy;
  const start = new Date(year, month - 1, day, hour ?? 0, minute ?? 0, second ?? 0).getTime();
  if (Number.isNaN(start)) return null;
  return start + records * recordDuration * 1000;
}

/**
 * The STR.edf to read (#2208). A folder copied more than once can hold STR.edf
 * next to STR (1).edf: the candidate whose last record ends latest wins, from
 * the headers only, and a tie or unreadable headers keep the exact name.
 * Called on one card's files: a pick of several cards is split before this.
 */
export function pickSTRFile<T extends { path: string; buffer: ArrayBuffer }>(
  files: T[]
): { file: T; candidateCount: number } | null {
  const candidates = strFileCandidates(files);
  if (candidates.length <= 1) return candidates[0] ? { file: candidates[0], candidateCount: 1 } : null;
  let best = candidates[0]!;
  let bestEnd = strRecordingEndMs(best.buffer) ?? -Infinity;
  for (const candidate of candidates.slice(1)) {
    const end = strRecordingEndMs(candidate.buffer) ?? -Infinity;
    if (end > bestEnd) {
      best = candidate;
      bestEnd = end;
    }
  }
  return { file: best, candidateCount: candidates.length };
}

/**
 * Filter uploaded files to only valid EVE.edf event files (any size).
 * EVE files contain machine-scored events (apnea, hypopnea, etc.) in EDF+ Annotations format.
 */
export function filterEVEFiles(
  files: { name: string; path: string; size: number }[]
): { name: string; path: string; size: number }[] {
  return files.filter((f) => {
    const name = f.name.toLowerCase();
    return name.endsWith('eve.edf') && (name === 'eve.edf' || name.charAt(name.length - 8) === '_');
  });
}

/**
 * Filter uploaded files to only valid CSL.edf Cheyne-Stokes files (any size).
 * CSL files contain CSR Start/End events in EDF+ Annotations format.
 */
export function filterCSLFiles(
  files: { name: string; path: string; size: number }[]
): { name: string; path: string; size: number }[] {
  return files.filter((f) => {
    const name = f.name.toLowerCase();
    return name.endsWith('csl.edf') && (name === 'csl.edf' || name.charAt(name.length - 8) === '_');
  });
}

/**
 * Find Identification file from file list (case-insensitive). Preference is
 * fixed, whatever order the browser lists the files in: Identification.tgt,
 * then Identification.json, then SETTINGS/CurrentSettings.json. The last one
 * carries no product name, so picking it first (it can sort ahead of
 * Identification.json) left the device "Unknown" (#1863).
 *
 * With `strFile` given, the preference is applied first among the identity
 * files of that STR.edf's own card (Identification.* beside it,
 * SETTINGS/CurrentSettings.json under the same root), so a two-card upload
 * never pairs one card's identity with the other card's STR. A card with no
 * identity file falls back to the whole upload.
 */
export function findIdentificationFile(
  files: { name: string; path: string }[],
  strFile?: { path: string } | null
): { name: string; path: string } | null {
  const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();
  const dirOf = (p: string) => norm(p).split('/').slice(0, -1).join('/');
  const rank = (f: { name: string; path: string }): number => {
    const name = f.name.toLowerCase();
    if (name === 'identification.tgt') return 0;
    if (name === 'identification.json') return 1;
    if (name === 'currentsettings.json' && norm(f.path).includes('settings/')) return 2;
    return -1;
  };
  const best = (candidates: { name: string; path: string }[]) => {
    let found: { name: string; path: string } | null = null;
    let foundRank = Infinity;
    for (const f of candidates) {
      const r = rank(f);
      if (r >= 0 && r < foundRank) {
        found = f;
        foundRank = r;
      }
    }
    return found;
  };
  if (strFile) {
    const root = dirOf(strFile.path);
    const settingsDir = root ? `${root}/settings` : 'settings';
    const own = best(files.filter((f) => {
      const dir = dirOf(f.path);
      return dir === root || dir === settingsDir;
    }));
    if (own) return own;
  }
  return best(files);
}
