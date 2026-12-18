// ============================================================
// AirwayLab — Device and file-format metadata for diagnostics (#1087)
// Everything here describes the DEVICE and the FILE FORMAT, never the
// patient or the therapy: EDF signal headers (labels, units, declared
// ranges, sample rates), record-count bookkeeping, unknown codes, parser
// fallbacks and a card inventory as counts. No serials, no file names, no
// dates or times, no signal values, no EDF patient/recording identity
// fields. Only header bytes are read, so this costs almost nothing.
// ============================================================

import { deriveRecordCount } from './parsers/record-count';

export const DEVICE_FORMAT_METADATA_VERSION = 1;

/** Caps keep the payload small and bounded whatever the card holds. */
export const FORMAT_METADATA_LIMITS = {
  signalsPerFile: 128,
  labelLength: 32,
  unitLength: 16,
  codes: 64,
  inventoryBuckets: 64,
  firmwareMarkers: 16,
  markerValueLength: 64,
} as const;

export interface EdfSignalHeaderMeta {
  label: string;
  unit: string;
  physicalMin: number;
  physicalMax: number;
  digitalMin: number;
  digitalMax: number;
  /** Samples per second, from samples-per-record over the record duration. */
  sampleRateHz: number | null;
}

export interface EdfFileHeaderMeta {
  /** Record count the header declares (-1 = unknown, allowed mid-recording). */
  declaredRecords: number;
  /** Whole records the file size actually holds. */
  sizeDerivedRecords: number;
  recordDurationSec: number;
  signalCount: number;
  signals: EdfSignalHeaderMeta[];
}

export interface CardInventoryBucket {
  /** Folder kind + extension, e.g. "DATALOG/edf", "SETTINGS/json", "root/tgt". Never a name. */
  bucket: string;
  count: number;
  bytes: number;
}

export interface DeviceFormatMetadata {
  version: number;
  /** One representative header per file type (BRP, EVE, PLD, SA2, CSL, STR). */
  fileTypes: Record<string, EdfFileHeaderMeta>;
  /** STR settings signals not mapped to a typed setting or summary stat. */
  unrecognisedStrSignals: string[];
  /** Event/annotation labels the event parser could not map. */
  unknownEventCodes: string[];
  /** Fallback paths the parser took, with how often. */
  fallbacks: Record<string, number>;
  /** Firmware / configuration markers, identity values already removed. */
  firmwareMarkers: Record<string, string>;
  /** Model number or product code when it differs from the model name. */
  productCode: string | null;
  cardInventory: CardInventoryBucket[];
}

const clip = (s: string, n: number) => s.trim().slice(0, n);
const printable = (s: string) => s.replace(/[^\x20-\x7E]/g, '');

function readField(bytes: Uint8Array, offset: number, length: number): string {
  if (offset + length > bytes.length) return '';
  let out = '';
  for (let i = offset; i < offset + length; i++) out += String.fromCharCode(bytes[i]!);
  return out.trim();
}

/**
 * Read the signal headers of an EDF/EDF+ file without touching its data
 * records. Returns null when the buffer is too short to hold the headers.
 * Patient and recording identity fields (offsets 8-167) are never read.
 */
export function readEdfHeaderMeta(buffer: ArrayBuffer): EdfFileHeaderMeta | null {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 256) return null;
  const headerBytes = Math.max(0, parseInt(readField(bytes, 184, 8)) || 0);
  const declaredRecords = parseInt(readField(bytes, 236, 8));
  const recordDurationSec = parseFloat(readField(bytes, 244, 8)) || 0;
  const signalCount = Math.max(0, parseInt(readField(bytes, 252, 4)) || 0);
  if (bytes.length < 256 + signalCount * 256) return null;

  const n = signalCount;
  const base = 256;
  const at = (fieldOffset: number, width: number, i: number) =>
    readField(bytes, base + fieldOffset * n + i * width, width);
  // EDF signal header layout: label 16, transducer 80, dimension 8,
  // physMin 8, physMax 8, digMin 8, digMax 8, prefilter 80, samples 8, reserved 32.
  const signals: EdfSignalHeaderMeta[] = [];
  let samplesPerRecordTotal = 0;
  for (let i = 0; i < n; i++) {
    const samples = parseInt(at(16 + 80 + 8 + 8 + 8 + 8 + 8 + 80, 8, i)) || 0;
    samplesPerRecordTotal += samples;
    if (signals.length >= FORMAT_METADATA_LIMITS.signalsPerFile) continue;
    signals.push({
      label: clip(printable(readField(bytes, base + i * 16, 16)), FORMAT_METADATA_LIMITS.labelLength),
      unit: clip(printable(at(16 + 80, 8, i)), FORMAT_METADATA_LIMITS.unitLength),
      physicalMin: Number(at(16 + 80 + 8, 8, i)) || 0,
      physicalMax: Number(at(16 + 80 + 8 + 8, 8, i)) || 0,
      digitalMin: Number(at(16 + 80 + 8 + 8 + 8, 8, i)) || 0,
      digitalMax: Number(at(16 + 80 + 8 + 8 + 8 + 8, 8, i)) || 0,
      sampleRateHz: recordDurationSec > 0 ? Math.round((samples / recordDurationSec) * 1000) / 1000 : null,
    });
  }

  const { count: sizeDerivedRecords } = deriveRecordCount(
    Number.isNaN(declaredRecords) ? 0 : declaredRecords,
    bytes.length,
    headerBytes,
    samplesPerRecordTotal * 2,
  );

  return {
    declaredRecords: Number.isNaN(declaredRecords) ? 0 : declaredRecords,
    sizeDerivedRecords,
    recordDurationSec,
    signalCount,
    signals,
  };
}

/**
 * Card inventory as counts and bytes per folder kind and extension. A path
 * is reduced to the kind of its top folder (DATALOG, SETTINGS, root or
 * other) plus the lowercased extension, so no file or folder name, and no
 * date-named folder, survives.
 */
export function buildCardInventory(files: ReadonlyArray<{ path: string; size: number }>): CardInventoryBucket[] {
  const buckets = new Map<string, CardInventoryBucket>();
  for (const f of files) {
    const parts = f.path.split('/').filter(Boolean);
    const upper = parts.map((p) => p.toUpperCase());
    const kind = upper.includes('DATALOG') ? 'DATALOG' : upper.includes('SETTINGS') ? 'SETTINGS' : parts.length <= 2 ? 'root' : 'other';
    const name = parts[parts.length - 1] ?? '';
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'none' : 'none';
    const key = `${kind}/${ext}`;
    const b = buckets.get(key) ?? { bucket: key, count: 0, bytes: 0 };
    b.count += 1;
    b.bytes += f.size;
    buckets.set(key, b);
  }
  return [...buckets.values()]
    .sort((a, b) => b.count - a.count || a.bucket.localeCompare(b.bucket))
    .slice(0, FORMAT_METADATA_LIMITS.inventoryBuckets);
}

/** Sorted, printable, length- and count-capped list of codes or labels. */
export function capCodes(codes: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const c of codes) {
    const v = clip(printable(c), FORMAT_METADATA_LIMITS.labelLength);
    if (v) out.add(v);
  }
  return [...out].sort().slice(0, FORMAT_METADATA_LIMITS.codes);
}

/** Firmware markers, capped, with anything that looks like an identity value dropped. */
export function capFirmwareMarkers(markers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(markers).slice(0, FORMAT_METADATA_LIMITS.firmwareMarkers)) {
    if (/serial|identifier|uuid|guid|^srn$|\bsn\b/i.test(k)) continue;
    out[clip(printable(k), FORMAT_METADATA_LIMITS.labelLength)] = clip(printable(v), FORMAT_METADATA_LIMITS.markerValueLength);
  }
  return out;
}

export function emptyDeviceFormatMetadata(): DeviceFormatMetadata {
  return {
    version: DEVICE_FORMAT_METADATA_VERSION,
    fileTypes: {},
    unrecognisedStrSignals: [],
    unknownEventCodes: [],
    fallbacks: {},
    firmwareMarkers: {},
    productCode: null,
    cardInventory: [],
  };
}
