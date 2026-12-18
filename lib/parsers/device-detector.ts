// ============================================================
// AirwayLab — Device Type Detection
// Identifies PAP device from SD card file structure
// ============================================================

import type { DeviceType } from '../types';

interface FileInfo {
  name: string;
  path: string;
  size: number;
}

export interface DeviceDetectionResult {
  deviceType: DeviceType;
  /** Human-readable label shown in UI */
  deviceLabel: string;
  /** For BMC: the serial-number prefix shared by data files */
  bmcSerial?: string;
}

/**
 * Detect which PAP device produced the uploaded files.
 * Uses file naming patterns and folder structure — no binary parsing needed.
 */
export function detectDeviceType(files: FileInfo[]): DeviceDetectionResult {
  const names = files.map((f) => f.name.toLowerCase());
  const paths = files.map((f) => {
    const rel = (f as unknown as { webkitRelativePath?: string }).webkitRelativePath;
    return (rel || f.path || f.name).toUpperCase();
  });

  // ResMed: DATALOG/ folder + BRP.edf files
  const hasDatalog = paths.some((p) => p.includes('DATALOG'));
  const hasBRP = names.some(
    (n) => n.endsWith('brp.edf') || n.endsWith('_brp.edf')
  );
  if (hasDatalog || hasBRP) {
    return { deviceType: 'resmed', deviceLabel: 'ResMed' };
  }

  // BMC (Luna / RESmart): SERIAL.000 + SERIAL.idx + SERIAL.USR pattern
  const bmcSerial = detectBMCSerial(files);
  if (bmcSerial) {
    return { deviceType: 'bmc', deviceLabel: 'BMC / Luna', bmcSerial };
  }

  // Löwenstein Prisma Smart/Soft: config.pscfg marker file, or any WMEDF signal
  // file (*.wmedf). Prisma Line (beta): config.pcfg or therapy.pdat, two ZIP
  // files unpacked by the parser. Filename/path pattern only, no binary sniffing.
  const hasPscfg = names.some((n) => n === 'config.pscfg');
  const hasWmedf = names.some((n) => n.endsWith('.wmedf'));
  const hasLineArchive = names.some((n) => n === 'config.pcfg' || n === 'therapy.pdat');
  if (hasPscfg || hasWmedf || hasLineArchive) {
    return { deviceType: 'lowenstein', deviceLabel: 'Löwenstein Prisma' };
  }

  // Weinmann SOMNOsoft/SOMNObalance (beta, #2490 step 5): single WM_DATA.TDF
  // file at the card root (filename match, per weinmann_loader.cpp Detect()).
  const hasWmData = names.some((n) => n === 'wm_data.tdf');
  if (hasWmData) {
    return { deviceType: 'weinmann', deviceLabel: 'Weinmann SOMNOsoft/SOMNObalance' };
  }
  // DeVilbiss IntelliPAP DV6 ("DV64" hardware): a DV6/ folder holding
  // SET.BIN, matching OSCAR's own Detect() (intellipap_loader.cpp). The
  // older DV54 "SL" folder format has no raw flow waveform and is out of
  // scope — it never matches here, so those cards fall through to Unknown
  // rather than being silently misdetected as a supported IntelliPAP card.
  const hasDV6Folder = paths.some(
    (p) => p.includes('/DV6/') || p.endsWith('/DV6') || p.startsWith('DV6/')
  );
  const hasSetBin = names.some((n) => n === 'set.bin');
  if (hasDV6Folder && hasSetBin) {
    return { deviceType: 'intellipap', deviceLabel: 'DeVilbiss IntelliPAP' };
  }
  // Fisher & Paykel ICON/SleepStyle: both families sit under an FPHCARE/ICON
  // path, one per-serial folder holding SUM*.FPH plus either FLW*.FPH (ICON)
  // or a REALTIME/HRD*.EDF subfolder (SleepStyle) — family itself is told
  // apart later by lib/parsers/fp-parser.ts, detection only needs to see one
  // of the two waveform file shapes.
  const hasFphFile = names.some((n) => n.endsWith('.fph'));
  const hasFpRealtimeEdf = paths.some((p) => /REALTIME\/HRD[^/]*\.EDF$/i.test(p));
  if (hasFphFile || hasFpRealtimeEdf) {
    return { deviceType: 'fisherpaykel', deviceLabel: 'Fisher & Paykel' };
  }
  // Resvent iBreeze / Hoffrichter Point-Trend (shared card layout, beta, #2490):
  // THERAPY/CONFIG + THERAPY/RECORD folder structure. Structural, brand-agnostic.
  const hasResventConfig = paths.some((p) => p.includes('THERAPY/CONFIG'));
  const hasResventRecord = paths.some((p) => p.includes('THERAPY/RECORD'));
  if (hasResventConfig && hasResventRecord) {
    return { deviceType: 'resvent', deviceLabel: 'Resvent iBreeze' };
  }
  // Philips Respironics System One (PRS1) family: P-Series/<serial>/ card root,
  // a plaintext properties.txt/PROP.TXT device-identity file, or the
  // P<n>/<sessionid>.<ext> chunk-file layout itself. A device directory whose
  // ONLY properties file is PROP.BIN (encrypted DreamStation 2) still matches
  // here — exclusion happens later in lib/parsers/prs1-parser.ts, which reads
  // the actual file content, not just its name.
  const hasPSeriesDir = paths.some((p) => p.includes('P-SERIES'));
  const hasPropertiesFile = names.some((n) => n === 'properties.txt' || n === 'prop.txt' || n === 'prop.bin');
  // Requires a P-Series ancestor segment (not just any /P<n>/<hex>.0NN path)
  // so this can never collide with BMC's <serial>.NNN files even if a BMC
  // upload happened to sit under a coincidentally named "P1" folder.
  const hasPrs1SessionFile = paths.some((p) => /(^|\/)P-SERIES\/.*\/P\d+\/[0-9A-F]+\.0\d{2}$/i.test(p));
  if (hasPSeriesDir || hasPropertiesFile || hasPrs1SessionFile) {
    return { deviceType: 'prs1', deviceLabel: 'Philips Respironics (PRS1)' };
  }

  return { deviceType: 'unknown', deviceLabel: 'Unknown device' };
}

/** Digits, optionally after a letter prefix: 22734456, or AB123456 on a G3 A20. */
const BMC_SERIAL_BASE = /^[A-Za-z]*\d+$/;

/**
 * Detect BMC serial prefix from files.
 * BMC SD cards have files named SERIALNUM.000, SERIALNUM.idx, SERIALNUM.USR etc.
 * where SERIALNUM is the last 8 chars of the device serial. On most cards it is
 * all digits; a RESmart G3 A20 card starts it with two letters (#2274).
 */
function detectBMCSerial(files: FileInfo[]): string | null {
  // Find .idx files (most reliable BMC marker)
  const idxFiles = files.filter((f) => f.name.toLowerCase().endsWith('.idx'));
  for (const idx of idxFiles) {
    const base = idx.name.slice(0, -4); // strip .idx
    if (!BMC_SERIAL_BASE.test(base)) continue;
    // Names are compared in lower case, so the base must be too (a letter prefix).
    const lowerBase = base.toLowerCase();

    // Verify companion files exist
    const hasDataFile = files.some(
      (f) => f.name.toLowerCase() === `${lowerBase}.000`
    );
    const hasUsrFile = files.some(
      (f) => f.name.toLowerCase() === `${lowerBase}.usr`
    );
    if (hasDataFile || hasUsrFile) {
      return base;
    }
  }

  // Fallback: look for .USR files with a serial prefix
  const usrFiles = files.filter((f) => f.name.toLowerCase().endsWith('.usr'));
  for (const usr of usrFiles) {
    const base = usr.name.slice(0, -4);
    if (!BMC_SERIAL_BASE.test(base)) continue;
    const hasDataFile = files.some(
      (f) => f.name.toLowerCase() === `${base.toLowerCase()}.000`
    );
    if (hasDataFile) {
      return base;
    }
  }

  return null;
}

/**
 * Get file structure metadata for unknown devices (used by unsupported device dialog).
 */
export function getFileStructureMetadata(files: FileInfo[]): {
  totalFiles: number;
  extensions: Record<string, number>;
  folderStructure: string[];
  totalSizeBytes: number;
} {
  const extensions: Record<string, number> = {};
  const folders = new Set<string>();
  let totalSize = 0;

  for (const f of files) {
    const ext = f.name.includes('.') ? f.name.split('.').pop()!.toLowerCase() : '(none)';
    extensions[ext] = (extensions[ext] ?? 0) + 1;
    totalSize += f.size;

    const rel = (f as unknown as { webkitRelativePath?: string }).webkitRelativePath;
    if (rel) {
      const parts = rel.split('/');
      if (parts.length > 1) {
        folders.add(parts.slice(0, -1).join('/'));
      }
    }
  }

  return {
    totalFiles: files.length,
    extensions,
    folderStructure: Array.from(folders).sort().slice(0, 50),
    totalSizeBytes: totalSize,
  };
}
