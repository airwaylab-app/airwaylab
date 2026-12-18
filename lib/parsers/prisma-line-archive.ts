// ============================================================
// AirwayLab — Löwenstein Prisma Line archive reader (beta)
// A Prisma Line card keeps its data in two plain ZIP files at the card root:
// config.pcfg (device.xml with model id + serial) and therapy.pdat (the same
// event_<id>.xml + signal_<id>.wmedf pairs a Prisma Smart card holds loose).
// This module unpacks them so lowenstein-parser.ts reads Line like Smart.
//
// Format documented from OSCAR project behaviour (GPL) as reference
// documentation only; independent implementation, no OSCAR code reproduced.
//
// Pure (no DOM): runs in the analysis Web Worker and in Node tests.
// DOMParser does not exist in workers, so device.xml is read with a regex.
// Error messages carry no file name, path or serial.
// ============================================================

import { unzipSync } from 'fflate';

interface CardFile {
  buffer: ArrayBuffer;
  path: string;
}

export interface PrismaLineDevice {
  /** Value of the first attribute of the first <DeviceType> element, null when unreadable. */
  modelId: string | null;
  /** First attribute of the first <DeviceSerialNumber> element; null unless it is 1-32 letters, digits or hyphens. */
  serial: string | null;
}

const DEVICE_XML_ENTRY = 'mnt/flash/conf/device.xml';
const PAIR_ENTRY_RE = /^(?:event_.+\.xml|signal_.+\.wmedf)$/i;
const SIGNAL_ENTRY_RE = /^signal_.+\.wmedf$/i;
// The serial is free text and ends up in "model (serial)", which stripDeviceSerial
// cannot strip when it holds parentheses. Anything else is treated as missing.
const SAFE_SERIAL_RE = /^[A-Za-z0-9-]{1,32}$/;
// Declared unzipped size cap for therapy.pdat. High on purpose: real cards never
// reach it, a corrupt header does and then fails cleanly instead of allocating.
export const MAX_DECLARED_UNZIPPED_BYTES = 2 * 1024 * 1024 * 1024;
// The device file is small; the cap only guards a corrupt or hostile header.
const MAX_DEVICE_XML_BYTES = 64 * 1024;
const TOO_LARGE_MESSAGE = 'The Prisma Line therapy data is too large to open in the browser.';

const utf8Decoder = new TextDecoder('utf-8');

/** Entry or file path with `\` normalised to `/`. */
function normalisePath(path: string): string {
  return path.replace(/\\/g, '/');
}

function baseName(path: string): string {
  const norm = normalisePath(path);
  return (norm.split('/').pop() ?? norm).toLowerCase();
}

export function isPrismaLineArchivePath(path: string): boolean {
  const base = baseName(path);
  return base === 'config.pcfg' || base === 'therapy.pdat';
}

/**
 * Drop every `<!-- ... -->` pair; an unterminated `<!--` cuts to the end of the text. Linear.
 * @internal, exported for tests
 */
export function stripXmlComments(xml: string): string {
  let out = '';
  let pos = 0;
  for (;;) {
    const open = xml.indexOf('<!--', pos);
    if (open < 0) return out + xml.slice(pos);
    out += xml.slice(pos, open);
    const close = xml.indexOf('-->', open + 4);
    if (close < 0) return out;
    pos = close + 3;
  }
}

function firstAttrValue(xml: string, element: string): string | null {
  const m = stripXmlComments(xml).match(new RegExp(`<${element}\\s+[\\w:.-]+\\s*=\\s*(["'])(.*?)\\1`));
  return m ? (m[2] ?? null) : null;
}

function readDeviceXml(buffer: ArrayBuffer): PrismaLineDevice {
  const entries = unzipSync(new Uint8Array(buffer), {
    filter: (entry) => normalisePath(entry.name).toLowerCase() === DEVICE_XML_ENTRY && entry.originalSize <= MAX_DEVICE_XML_BYTES,
  });
  const bytes = Object.values(entries)[0];
  if (!bytes) throw new Error('device.xml missing');
  const xml = utf8Decoder.decode(bytes);
  const serial = firstAttrValue(xml, 'DeviceSerialNumber');
  return {
    modelId: firstAttrValue(xml, 'DeviceType'),
    serial: serial !== null && SAFE_SERIAL_RE.test(serial) ? serial : null,
  };
}

/**
 * Adds a declared entry size to the running total across every therapy.pdat of the
 * selection. A size that is not a finite non-negative number, or that pushes the
 * total over the cap, fails with the too-large message.
 * @internal, exported for tests
 */
export function consumeDeclaredBytes(budget: { declared: number }, size: number): void {
  if (!Number.isFinite(size) || size < 0 || budget.declared + size > MAX_DECLARED_UNZIPPED_BYTES) {
    throw new Error(TOO_LARGE_MESSAGE);
  }
  budget.declared += size;
}

/** `budget.declared` is the running declared size, `usedPrefixes` the archive prefixes taken so far in the selection. */
function unpackTherapy(pdat: CardFile, budget: { declared: number }, usedPrefixes: Set<string>): CardFile[] {
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(new Uint8Array(pdat.buffer), {
      filter: (entry) => {
        if (!PAIR_ENTRY_RE.test(baseName(entry.name))) return false;
        consumeDeclaredBytes(budget, entry.originalSize);
        return true;
      },
    });
  } catch (e) {
    if (e instanceof Error && e.message === TOO_LARGE_MESSAGE) throw e;
    throw new Error(
      'The Prisma Line therapy data could not be opened. The card may be damaged or the copy incomplete. Copy the card again and retry.'
    );
  }
  const norm = normalisePath(pdat.path);
  const slash = norm.lastIndexOf('/');
  const dir = slash >= 0 ? norm.slice(0, slash + 1) : '';
  // Two archives at the same path would give identical inner paths; number the repeats.
  let prefix = `${dir}therapy.pdat/`;
  for (let n = 2; usedPrefixes.has(prefix); n++) prefix = `${dir}therapy.pdat~${n}/`;
  usedPrefixes.add(prefix);
  const out: CardFile[] = [];
  for (const [name, bytes] of Object.entries(entries)) {
    // Copy only when the entry is a view into a larger buffer.
    const whole = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
    out.push({
      path: prefix + normalisePath(name),
      buffer: (whole ? bytes.buffer : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)) as ArrayBuffer,
    });
  }
  return out;
}

/**
 * Replace a Prisma Line card's two ZIP files with the event/signal files
 * inside every therapy.pdat (paths stay unique) and read the device identity
 * from the first config.pcfg that reads. Selections without either archive
 * pass through untouched. An unreadable config.pcfg is not fatal (modelId
 * null); an unreadable or empty therapy.pdat, a config.pcfg alone, or a
 * Smart and a Line card mixed in one selection throws. A stray config.pcfg
 * next to loose Smart files is dropped and the card reads as Smart.
 */
export function expandPrismaLineFiles(files: CardFile[]): { files: CardFile[]; lineDevice: PrismaLineDevice | null } {
  const configs = files.filter((f) => baseName(f.path) === 'config.pcfg');
  const therapies = files.filter((f) => baseName(f.path) === 'therapy.pdat');
  if (configs.length === 0 && therapies.length === 0) return { files, lineDevice: null };

  const hasSmartFiles = files.some((f) => {
    const base = baseName(f.path);
    return base === 'config.pscfg' || base.endsWith('.wmedf');
  });
  if (therapies.length === 0) {
    if (files.some((f) => baseName(f.path).endsWith('.wmedf'))) {
      return { files: files.filter((f) => baseName(f.path) !== 'config.pcfg'), lineDevice: null };
    }
    throw new Error('This Prisma Line card has no therapy data file. Select the whole card, not a single file.');
  }
  if (hasSmartFiles) {
    throw new Error('This selection mixes two different Löwenstein cards. Select one card at a time.');
  }

  let lineDevice: PrismaLineDevice = { modelId: null, serial: null };
  for (const config of configs) {
    try {
      lineDevice = readDeviceXml(config.buffer);
      break;
    } catch {
      // Not fatal: the parser warns and falls back to the untested-model label.
    }
  }

  const budget = { declared: 0 };
  const usedPrefixes = new Set<string>();
  const unpacked = therapies.flatMap((t) => unpackTherapy(t, budget, usedPrefixes));
  if (!unpacked.some((f) => SIGNAL_ENTRY_RE.test(baseName(f.path)))) {
    throw new Error('The Prisma Line therapy data holds no recording sessions.');
  }
  const rest = files.filter((f) => !isPrismaLineArchivePath(f.path));
  return { files: [...rest, ...unpacked], lineDevice };
}
