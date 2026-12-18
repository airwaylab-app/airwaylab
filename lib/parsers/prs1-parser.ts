// ============================================================
// AirwayLab — Philips Respironics System One (PRS1) Parser
// Parses the P-Series/<serial>/<properties file>/Pn/<sessionid>.NNN card
// layout shared by System One 50/60-series, DreamStation 1, BiPAP S/T +
// AVAPS and BiPAP autoSV — one binary chunk format distinguished by the
// (family, familyVersion) pair in every chunk's own header. Beta family,
// #2490 step 2 (private issue #535).
//
// DreamStation 2 is explicitly OUT OF SCOPE (encrypted, separate legal-hold
// PR — see "DreamStation 2 exclusion" below). This parser never attempts to
// decrypt anything.
//
// Format documented from OSCAR project behaviour (GPL-3,
// oscar/SleepLib/loader_plugins/prs1_loader.cpp + prs1_parser.cpp @
// gitlab.com/pholy/OSCAR-code commit d16e40388d7b4dcbfc97afef85df43c520a03ccb)
// read as reference documentation only — field names/offsets/gains cited by
// file:line below, no OSCAR source lines, comments or lookup tables
// reproduced here. Independent implementation, not validated against a real
// card (beta, no card in hand yet — synthetic fixtures only).
//
// Chunk layout (both V2 and V3): 15-byte common header, then a
// format-specific variable header, then a 1-byte additive header checksum,
// then the data payload, then a trailing CRC (CRC-16/KERMIT for V2,
// CRC-32/MPEG-2 for V3). A `.005` file holds MANY back-to-back chunks (each
// covering a few minutes), not one — this parser walks the whole buffer
// chunk by chunk using each chunk's own `blockSize` field to find the next
// chunk's offset (blockSize IS the whole chunk length measured from this
// chunk's own byte 0 — fileVersion through the trailing CRC — confirmed at
// prs1_parser.cpp:1026/:1222, `data_size = this->blockSize -
// this->m_header.size()`; opus round 2 fixed an earlier `3 + blockSize`
// misreading that treated blockSize as excluding the 3-byte
// {fileVersion,blockSize} prefix and walked every chunk boundary 3 bytes
// too far),
// validates the 1-byte additive header checksum and the trailing CRC per
// chunk, read at and computed over the FULL data payload (any partial
// trailing interval included, never just the whole-interval-truncated
// slice used for sample interpretation — prs1_parser.cpp:1216-1246). V2's
// CRC is a plain CRC-16/KERMIT over the data bytes (own implementation, the
// public standard algorithm per the CRC RevEng catalogue, not sourced from
// OSCAR). V3's CRC is CRC32wchar (prs1_parser.cpp:1405-1419): the same
// CRC-32/MPEG-2 core, but each data byte is fed through it as a 32-bit
// big-endian word with three leading zero bytes ({0,0,0,b}), crc chained
// across every byte of every word — NOT the plain per-byte CRC-32 this file
// used before opus round 2, which accepted/rejected chunks against the
// wrong value. A chunk failing either check is skipped with a warning
// rather than treating its header/CRC bytes as sample data (the corruption
// bug originally fixed by this build: reading only chunk 0 and absorbing
// every later chunk's header+CRC bytes as flow/pressure samples). Chunks
// are then joined into continuous runs only when they share the same
// signal format and are gap-free (own code, modeled on the IDEA of OSCAR's
// CoalesceWaveformChunks, no OSCAR code or comments reused) — a format
// change or a time gap ends the current run and starts a new one, each run
// becoming its own session (OSCAR resyncs the same way on a format/gap
// break, prs1_loader.cpp:2371-2380: "else start a new chunk to resync"),
// never silently dropping the chunks after the break.
//
// Common header fields (prs1_parser.cpp PRS1DataChunk::ReadHeader,
// ~lines 1008-1098): fileVersion u8@0, blockSize u16LE@1, htype u8@3
// (0=normal, 1=waveform/oximetry), family u8@4, familyVersion u8@5,
// ext u8@6, sessionid u32LE@7, timestamp u32LE@11 (Unix epoch seconds,
// a true instant — see prs1WallClockDate below).
//
// Waveform header (prs1_parser.cpp PRS1DataChunk::ReadWaveformHeader,
// ~lines 1148-1200): interval_count u16LE@15, interval_seconds u8@17,
// signalCount u8@18, then per signal: kind u8 + interleave u16LE (V2, 3
// bytes/signal) or kind u8 + interleave u16LE + alwaysEight u8 (V3, 4
// bytes/signal), then 1 trailing byte. `interleave` is samples-per-interval
// for that signal; sampling rate (Hz) = interleave / interval_seconds.
// Samples are 1 byte each. Flow (signal 0): signed int8, gain 1.0 (raw
// value IS the engineering-unit sample) confirmed at prs1_loader.cpp:2604-
// 2618 (AddEventList gain 1.0f for CPAP_FlowRate). Pressure (signal 1, when
// present): unsigned uint8 scaled by a per-family gain — prs1_loader.cpp:
// 2580 reads it unsigned at gain 0.1 cmH2O/count for most families, or
// 0.125 cmH2O/count specifically for families 5.2, 5.3 and 3.6 (this
// codebase's family.familyVersion keys). A family whose gain is not
// confirmed by that source (i.e. not in FAMILY_MATRIX) gets pressureData =
// null, never a guessed scale.
//
// DreamStation 2 exclusion: DS2 shares family=0/familyVersion=6 with
// DreamStation 1 (issue #535), so family/familyVersion alone cannot
// distinguish them. OSCAR's own device-identity probe
// (prs1_loader.cpp:822-826) tries properties.txt, then PROP.TXT, then falls
// back to PROP.BIN only when both plaintext files are absent — PROP.BIN is
// DS2's encrypted properties format. This check is done PER DEVICE DIRECTORY
// (findDs2OnlyDeviceDirs), not card-wide: a device directory whose only
// properties file is PROP.BIN is skipped entirely with a warning naming it
// unsupported (encrypted DS2), never parsed, never decrypted, but a
// different directory on the same card with a plaintext properties file
// still parses normally. A card-wide check was an early draft of this PR
// and was tightened after a lane review flagged that it would silently
// admit a DS2 directory's sessions whenever any other directory on the same
// card had a plaintext properties file.
//
// Session validity (deliberate divergence from OSCAR): OSCAR's own
// ParseSession() refuses to process a session at all unless a compliance
// (.000) or summary (.001) chunk exists for it. This parser does NOT
// replicate that gate — settings/compliance extraction is deferred entirely
// (settingsSource stays 'unavailable', matching the Löwenstein/Resvent
// precedent), so a .000/.001-required check would only ever gate something
// this parser never reads, silently dropping sessions that have real,
// decodable waveform data but happen to be missing a compliance/summary
// chunk on the card. Instead, a session is valid here iff it has at least
// one successfully-decoded waveform (.005) chunk — the same shape OSCAR
// itself falls back to for waveform-only review. This is strictly narrower
// than "trust the header", not broader than OSCAR: a session with a
// compliance chunk but a corrupt/undecodable waveform chunk is still
// skipped with a warning by the per-session try/catch below.
// ============================================================

import type { ParsedSession, MachineSettings, Prs1DeviceInfo } from '../types';

// ── Constants ─────────────────────────────────────────────

const COMMON_HEADER_BYTES = 15;
const HEADER_CHECKSUM_BYTES = 1;
const CRC_BYTES_V2 = 2; // CRC-16/KERMIT
const CRC_BYTES_V3 = 4; // CRC-32/MPEG-2

const HTYPE_WAVEFORM = 1;

/** Sanity caps guarding against a crafted/corrupt header driving an oversized
 * allocation — same class of guard as resvent-parser.ts's MAX_CHANNEL_COUNT. */
const MAX_WAVEFORM_SIGNALS = 16;
const MAX_INTERVAL_COUNT = 100_000;

/** Max time gap (seconds) between the declared end of one chunk and the
 * timestamp of the next for them to still be considered one continuous
 * recording — small enough to absorb integer-second rounding, not a cited
 * OSCAR constant. */
const MAX_JOIN_GAP_SECONDS = 1;

/**
 * (family, familyVersion) -> beta family name, per issue #535's documented
 * matrix (cross-checked against the OSCAR header fields above). Anything not
 * listed is either DreamStation 2 (excluded above, never reaches here) or a
 * genuinely unrecognised PRS1 variant — returns null, never a guessed family.
 */
const FAMILY_MATRIX: Record<string, string> = {
  '0.2': 'Philips Respironics System One (50-series)',
  '0.3': 'Philips Respironics System One (50-series)',
  '0.4': 'Philips Respironics System One (60-series)',
  '0.6': 'Philips Respironics DreamStation',
  '3.0': 'Philips Respironics BiPAP S/T + AVAPS',
  '3.3': 'Philips Respironics BiPAP S/T + AVAPS',
  '3.6': 'Philips Respironics BiPAP S/T + AVAPS',
  '5.0': 'Philips Respironics BiPAP autoSV',
  '5.1': 'Philips Respironics BiPAP autoSV',
  '5.2': 'Philips Respironics BiPAP autoSV',
  '5.3': 'Philips Respironics BiPAP autoSV',
};

/** Families whose pressure gain is 0.125 cmH2O/count per prs1_loader.cpp:2580
 * (F5V2, F5V3, F3V6 in that source's naming); every other FAMILY_MATRIX
 * family uses 0.1 cmH2O/count. */
const PRESSURE_GAIN_0125_KEYS = new Set(['5.2', '5.3', '3.6']);

/** Maps a (family, familyVersion) pair straight off the chunk header to its
 * beta family name, or null when the pair is unrecognised. Family 0 version
 * 6 is DreamStation 1 ONLY here — a session ever reaching this function has
 * already passed the plaintext-properties-file gate in parsePrs1Files, which
 * is what actually excludes DS2 (see file header). */
export function prs1BetaFamily(family: number, familyVersion: number): string | null {
  return FAMILY_MATRIX[`${family}.${familyVersion}`] ?? null;
}

/**
 * Pressure gain (cmH2O per raw unsigned byte count) for a (family,
 * familyVersion) pair, or null when the gain is not confirmed for that pair
 * (prs1_loader.cpp:2580 only documents the families in FAMILY_MATRIX) — a
 * session whose gain is null gets pressureData = null rather than a guessed
 * scale.
 */
function prs1PressureGain(family: number, familyVersion: number): number | null {
  const key = `${family}.${familyVersion}`;
  if (!(key in FAMILY_MATRIX)) return null;
  return PRESSURE_GAIN_0125_KEYS.has(key) ? 0.125 : 0.1;
}

const asciiDecoder = new TextDecoder('iso-8859-1');

// ── Device identity (properties.txt / PROP.TXT) ────────────

/**
 * Best-effort key=value read of a plaintext properties file. Exact key names
 * are not confidently known without a real card (issue #535 documents the
 * chunk format precisely but not every properties-file key), so this only
 * extracts a serial number via a small set of plausible key names and never
 * throws on an unrecognised layout — device model comes from the chunk
 * header's (family, familyVersion) instead (see prs1BetaFamily), which this
 * parser HAS verified against OSCAR source.
 */
function parsePropertiesSerial(buffer: ArrayBuffer): string | null {
  const text = asciiDecoder.decode(new Uint8Array(buffer));
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    if (key === 'sn' || key === 'serial' || key === 'serialnumber') {
      const value = line.slice(eq + 1).trim();
      if (value) return value;
    }
  }
  return null;
}

// ── Chunk header parsing ────────────────────────────────────

interface CommonHeader {
  fileVersion: number;
  blockSize: number;
  htype: number;
  family: number;
  familyVersion: number;
  sessionId: number;
  timestampSec: number;
}

function readCommonHeader(view: DataView): CommonHeader | null {
  if (view.byteLength < COMMON_HEADER_BYTES) return null;
  const fileVersion = view.getUint8(0);
  if (fileVersion !== 2 && fileVersion !== 3) return null;
  return {
    fileVersion,
    blockSize: view.getUint16(1, true),
    htype: view.getUint8(3),
    family: view.getUint8(4),
    familyVersion: view.getUint8(5),
    sessionId: view.getUint32(7, true),
    timestampSec: view.getUint32(11, true),
  };
}

interface WaveformSignal {
  kind: number;
  samplesPerInterval: number;
}

interface WaveformHeader {
  intervalCount: number;
  intervalSeconds: number;
  signals: WaveformSignal[];
  headerBytes: number; // total bytes consumed from start of buffer, including the common header
}

function readWaveformHeader(view: DataView, fileVersion: number): WaveformHeader | null {
  const base = COMMON_HEADER_BYTES;
  if (view.byteLength < base + 4) return null;
  const intervalCount = view.getUint16(base, true);
  const intervalSeconds = view.getUint8(base + 2);
  const signalCount = view.getUint8(base + 3);
  if (intervalCount <= 0 || intervalCount > MAX_INTERVAL_COUNT) return null;
  if (intervalSeconds <= 0) return null;
  if (signalCount <= 0 || signalCount > MAX_WAVEFORM_SIGNALS) return null;

  const bytesPerSignal = fileVersion === 3 ? 4 : 3;
  const descBytes = signalCount * bytesPerSignal + 1; // +1 trailing byte
  if (view.byteLength < base + 4 + descBytes) return null;

  const signals: WaveformSignal[] = [];
  let pos = base + 4;
  for (let i = 0; i < signalCount; i++) {
    const kind = view.getUint8(pos);
    const samplesPerInterval = view.getUint16(pos + 1, true);
    signals.push({ kind, samplesPerInterval });
    pos += bytesPerSignal;
  }

  return { intervalCount, intervalSeconds, signals, headerBytes: pos + 1 };
}

// ── CRC (own implementations of the public, standard algorithm
// definitions — reveng.sourceforge.io/crc-catalogue's CRC-16/KERMIT and
// CRC-32/MPEG-2 — not sourced from OSCAR) ───────────────────

/** CRC-16/KERMIT: poly 0x8408 (reflected 0x1021), init 0x0000, refin/refout,
 * no final xor. */
function crc16Kermit(data: Uint8Array): number {
  let crc = 0x0000;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i]!;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0x8408 : crc >>> 1;
    }
  }
  return crc & 0xffff;
}

/** One byte through the CRC-32/MPEG-2 core (poly 0x04C11DB7, no reflect, no
 * final xor), carrying `crc` across calls — the building block for both the
 * plain byte-at-a-time CRC and the PRS1 V3 "wchar" variant below. */
function crc32Mpeg2Step(crc: number, byte: number): number {
  crc ^= byte << 24;
  for (let bit = 0; bit < 8; bit++) {
    crc = (crc & 0x80000000) !== 0 ? ((crc << 1) ^ 0x04c11db7) >>> 0 : (crc << 1) >>> 0;
  }
  return crc >>> 0;
}

/**
 * PRS1 V3's trailing CRC — CRC32wchar in OSCAR (prs1_parser.cpp:1405-1419,
 * called from ReadData at :1239), not a plain byte-wise CRC-32/MPEG-2. Each
 * data byte is fed through the standard CRC-32/MPEG-2 core as if it were a
 * 32-bit big-endian word with three leading zero bytes ({0,0,0,b}), with the
 * crc state chained across every byte of every word — "presumably due to use
 * of the STM32 CRC calculation unit, in which CRC computation is done on the
 * whole 32-bit data word, and not byte per byte" (OSCAR's own comment at
 * :1407-1408). This is NOT equivalent to running the plain per-byte CRC-32
 * loop over the same data, because the three zero bytes still perturb the
 * running crc state via the polynomial-reduction shifts even though they
 * don't XOR in any new bits.
 */
function crc32Mpeg2Wchar(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = crc32Mpeg2Step(crc, 0);
    crc = crc32Mpeg2Step(crc, 0);
    crc = crc32Mpeg2Step(crc, 0);
    crc = crc32Mpeg2Step(crc, data[i]!);
  }
  return crc >>> 0;
}

interface DecodedWaveformChunk {
  timestampSec: number;
  samplingRateHz: number;
  intervalSeconds: number;
  actualIntervals: number;
  /** The waveform sub-header's own declared interval_count — used ONLY for
   * join-timing (next chunk's expected start), never for sample
   * interpretation. OSCAR computes a joined/appended chunk's next expected
   * timestamp from this header count, not from the byte-derived interval
   * count, so a partial trailing interval (actualIntervals < this) does not
   * make the next same-format, gap-free chunk look like it started late. */
  headerIntervalCount: number;
  family: number;
  familyVersion: number;
  /** Signature of signal count/kind/samplesPerInterval + intervalSeconds —
   * two chunks only join when this matches. */
  formatKey: string;
  /** One entry per signal, raw bytes, in header order — index 0 is Flow when
   * present, index 1 is Pressure when present. Interpreted (signed for Flow,
   * gain-scaled for Pressure) at the call site, not here. */
  channels: Uint8Array[];
}

type DecodeChunkResult = { ok: true; chunk: DecodedWaveformChunk } | { ok: false; reason: string };

/**
 * Decodes ONE waveform chunk from a view scoped to exactly that chunk's
 * bytes (see decodeWaveformFile for how chunk boundaries are found).
 * Validates the header checksum and trailing CRC before trusting any sample
 * byte — a chunk failing either check is rejected, never silently absorbed
 * as data (the corruption class this build fixes). Samples are
 * de-interleaved: within each interval, signal 0's samplesPerInterval bytes
 * come first, then signal 1's, and so on.
 */
function decodeWaveformChunk(view: DataView): DecodeChunkResult {
  const common = readCommonHeader(view);
  if (!common || common.htype !== HTYPE_WAVEFORM) return { ok: false, reason: 'not a readable waveform header' };
  const wf = readWaveformHeader(view, common.fileVersion);
  if (!wf) return { ok: false, reason: 'unreadable waveform sub-header' };

  let checksumCalc = 0;
  for (let i = 0; i < wf.headerBytes; i++) checksumCalc = (checksumCalc + view.getUint8(i)) & 0xff;
  if (view.byteLength <= wf.headerBytes) return { ok: false, reason: 'truncated before header checksum byte' };
  const checksumByte = view.getUint8(wf.headerBytes);
  if (checksumCalc !== checksumByte) return { ok: false, reason: 'header checksum mismatch' };

  const crcBytes = common.fileVersion === 3 ? CRC_BYTES_V3 : CRC_BYTES_V2;
  const dataStart = wf.headerBytes + HEADER_CHECKSUM_BYTES;
  const dataEnd = view.byteLength - crcBytes;
  if (dataEnd <= dataStart) return { ok: false, reason: 'truncated before data payload' };

  const bytesPerInterval = wf.signals.reduce((sum, s) => sum + s.samplesPerInterval, 0);
  if (bytesPerInterval <= 0) return { ok: false, reason: 'zero-width signal set' };
  const availableBytes = dataEnd - dataStart;
  // Never trust intervalCount over the real chunk size — recompute and drop
  // any trailing partial interval (for SAMPLE INTERPRETATION only — the CRC
  // below covers the full data span, partial interval included, matching
  // OSCAR).
  const actualIntervals = Math.floor(availableBytes / bytesPerInterval);
  if (actualIntervals <= 0) return { ok: false, reason: 'no complete interval in the data payload' };

  // CRC is read at dataEnd and computed over the FULL data payload
  // (dataStart..dataEnd), including any partial trailing interval — OSCAR's
  // ReadData (prs1_parser.cpp:1216-1246) reads exactly `blockSize -
  // header.size()` bytes as m_data, extracts the stored CRC from the end of
  // THAT whole buffer, and computes calcCrc over the whole buffer too, never
  // truncated to whole intervals. Reading/computing the CRC over only the
  // truncated `actualIntervals * bytesPerInterval` slice (as this file used
  // to) misaligns the stored-CRC read whenever the payload has a partial
  // trailing interval, spuriously rejecting a valid chunk.
  const allDataBytes = new Uint8Array(view.buffer, view.byteOffset + dataStart, availableBytes);
  const crcExpected = crcBytes === CRC_BYTES_V2 ? view.getUint16(dataEnd, true) : view.getUint32(dataEnd, true);
  const crcActual = crcBytes === CRC_BYTES_V2 ? crc16Kermit(allDataBytes) : crc32Mpeg2Wchar(allDataBytes);
  if (crcActual !== crcExpected) return { ok: false, reason: 'CRC mismatch' };

  const dataBytes = new Uint8Array(view.buffer, view.byteOffset + dataStart, actualIntervals * bytesPerInterval);

  const channels = wf.signals.map((s) => new Uint8Array(s.samplesPerInterval * actualIntervals));
  let readPos = 0;
  const writePos = new Array(wf.signals.length).fill(0);
  for (let interval = 0; interval < actualIntervals; interval++) {
    for (let ch = 0; ch < wf.signals.length; ch++) {
      const count = wf.signals[ch]!.samplesPerInterval;
      const dest = channels[ch]!;
      for (let k = 0; k < count; k++) {
        dest[writePos[ch]!++] = dataBytes[readPos++]!;
      }
    }
  }

  const flowSignal = wf.signals[0];
  const samplingRateHz = flowSignal ? flowSignal.samplesPerInterval / wf.intervalSeconds : 0;
  const formatKey = JSON.stringify({
    n: wf.intervalSeconds,
    s: wf.signals.map((s) => ({ k: s.kind, spi: s.samplesPerInterval })),
  });

  return {
    ok: true,
    chunk: {
      timestampSec: common.timestampSec,
      samplingRateHz,
      intervalSeconds: wf.intervalSeconds,
      actualIntervals,
      headerIntervalCount: wf.intervalCount,
      family: common.family,
      familyVersion: common.familyVersion,
      formatKey,
      channels,
    },
  };
}

/**
 * Walks a whole `.005` file chunk by chunk using each chunk's own blockSize
 * to find the next chunk's offset (see file header for the blockSize
 * reading). A chunk that fails to decode (bad header, bad checksum, bad CRC)
 * is warned about and skipped, but the walk still advances past it using its
 * declared blockSize so later good chunks in the same file are still read.
 * A blockSize that would run past the end of the file stops the walk
 * entirely (truncated tail), also with a warning.
 */
function decodeWaveformFile(buffer: ArrayBuffer, sessionId: string, path: string, warnings: string[]): DecodedWaveformChunk[] {
  const chunks: DecodedWaveformChunk[] = [];
  let offset = 0;
  let index = 0;
  while (offset + COMMON_HEADER_BYTES <= buffer.byteLength) {
    const headerView = new DataView(buffer, offset, buffer.byteLength - offset);
    // Check fileVersion BEFORE trusting blockSize for anything — a header
    // whose first byte isn't a recognised PRS1 fileVersion (2 or 3) has no
    // guarantee its blockSize field means anything, so it is never used to
    // size a chunk or advance the walk (prs1_parser.cpp ReadHeader checks
    // fileVersion range right after reading it, ~lines 1023-1042, before any
    // variable-length header is read).
    const fileVersion = headerView.getUint8(0);
    if (fileVersion !== 2 && fileVersion !== 3) {
      warnings.push(
        `PRS1 session ${sessionId} (${path}): chunk ${index} has an unrecognised fileVersion byte (${fileVersion}), stopping with ${buffer.byteLength - offset} byte(s) unread`,
      );
      break;
    }
    // blockSize IS the whole chunk length (header through trailing CRC),
    // measured from this chunk's own byte 0 — confirmed at
    // prs1_parser.cpp:1026 (blockSize read) and :1222
    // (`data_size = this->blockSize - this->m_header.size()`, i.e. blockSize
    // covers the header too, not just the data+CRC tail after it). The old
    // `3 + blockSize` reading treated blockSize as if it excluded the
    // {fileVersion, blockSize} prefix, which walked every chunk boundary 3
    // bytes too far and read every chunk after the first as garbage.
    const blockSize = headerView.getUint16(1, true);
    const chunkLen = blockSize;
    if (chunkLen < COMMON_HEADER_BYTES) {
      warnings.push(
        `PRS1 session ${sessionId} (${path}): chunk ${index} blockSize (${blockSize}) is smaller than the ${COMMON_HEADER_BYTES}-byte common header, stopping with ${buffer.byteLength - offset} byte(s) unread`,
      );
      break;
    }
    if (offset + chunkLen > buffer.byteLength) {
      warnings.push(
        `PRS1 session ${sessionId} (${path}): chunk ${index} blockSize runs past the end of the file, stopping with ${buffer.byteLength - offset} byte(s) unread`,
      );
      break;
    }
    const chunkView = new DataView(buffer, offset, chunkLen);
    const result = decodeWaveformChunk(chunkView);
    if (result.ok) {
      chunks.push(result.chunk);
    } else {
      warnings.push(`PRS1 session ${sessionId} (${path}): waveform chunk ${index} skipped (${result.reason})`);
    }
    offset += chunkLen;
    index++;
  }
  return chunks;
}

function concatUint8(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

// A chunk's header interval_count is trusted for join-timing only when it
// overstates the byte-derived actualIntervals by at most this many
// intervals (a genuine partial trailing interval, opus round 3 item 2).
// Opus round 4 item 2: a header claiming e.g. 100 intervals over bytes for
// only 10 is not a partial-interval rounding artefact, it is a truncated or
// corrupt chunk. Trusting its declared duration to bridge the gap to the
// next chunk would silently squeeze ~90 intervals' worth of real elapsed
// wall-clock time out of the joined session (the data length no longer
// matches the time span it claims to cover). Past the tolerance, the run
// stops here (like a signal-format change or a real timing gap) and the
// caller warns instead of joining.
const MAX_HEADER_SHORTFALL_INTERVALS = 1;

/**
 * Groups a run of consecutive chunks (same signal format, gap-free) that
 * started at `sorted[startIndex]` into one joined DecodedWaveformChunk, and
 * returns how many chunks it consumed.
 */
function joinOneRun(
  sorted: DecodedWaveformChunk[],
  startIndex: number,
): { joined: DecodedWaveformChunk; consumed: number; truncatedAt: number | null } {
  const first = sorted[startIndex]!;
  const signalCount = first.channels.length;
  const joinedBySignal: Uint8Array[][] = first.channels.map((c) => [c]);
  let totalIntervals = first.actualIntervals;
  // Next expected start uses the header's declared interval_count, not the
  // byte-derived actualIntervals: OSCAR (CoalesceWaveformChunks) computes a
  // chunk's end-of-data timestamp from its own declared interval count, so a
  // chunk with a partial trailing interval (actualIntervals < headerIntervalCount)
  // still joins to the next gap-free, same-format chunk instead of the
  // shortfall reading as a timing gap — but only within
  // MAX_HEADER_SHORTFALL_INTERVALS (see that constant).
  let lastChunk = first;
  let lastHeaderIntervalCount = first.headerIntervalCount;
  let expectedNextStart = first.timestampSec + first.headerIntervalCount * first.intervalSeconds;
  let consumed = 1;
  let truncatedAt: number | null = null;

  for (let i = startIndex + 1; i < sorted.length; i++) {
    const next = sorted[i]!;
    const sameFormat = next.formatKey === first.formatKey && next.channels.length === signalCount;
    if (!sameFormat) break;
    const shortfall = lastChunk.headerIntervalCount - lastChunk.actualIntervals;
    if (shortfall > MAX_HEADER_SHORTFALL_INTERVALS) {
      // lastChunk's declared duration is not trustworthy enough to bridge
      // to `next` — stop the run here rather than silently squeezing the
      // gap, whatever the byte-derived gap comes out to.
      truncatedAt = i;
      break;
    }
    const gap = Math.abs(next.timestampSec - expectedNextStart);
    if (gap > MAX_JOIN_GAP_SECONDS) break;
    for (let ch = 0; ch < signalCount; ch++) joinedBySignal[ch]!.push(next.channels[ch]!);
    totalIntervals += next.actualIntervals;
    lastChunk = next;
    lastHeaderIntervalCount = next.headerIntervalCount;
    expectedNextStart = next.timestampSec + next.headerIntervalCount * next.intervalSeconds;
    consumed++;
  }

  return {
    joined: {
      timestampSec: first.timestampSec,
      samplingRateHz: first.samplingRateHz,
      intervalSeconds: first.intervalSeconds,
      actualIntervals: totalIntervals,
      headerIntervalCount: lastHeaderIntervalCount,
      family: first.family,
      familyVersion: first.familyVersion,
      formatKey: first.formatKey,
      channels: joinedBySignal.map((parts) => concatUint8(parts)),
    },
    consumed,
    truncatedAt,
  };
}

/**
 * Splits decoded chunks (already grouped by sessionId) into one or more
 * continuous runs: chunks join while they share the same signal format AND
 * the next chunk's timestamp is within MAX_JOIN_GAP_SECONDS of where the
 * previous chunk's declared duration says it should start. A format change
 * or a time gap ends the current run and starts a new one — mirroring
 * OSCAR's CoalesceWaveformChunks, which does the same thing on the same two
 * conditions and "start[s] a new chunk to resync" rather than discarding it
 * (prs1_loader.cpp:2371-2380). Every input chunk ends up in exactly one
 * returned run; nothing is dropped. Each run becomes its own ParsedSession
 * at the call site (see parsePrs1Files) — a warning names how many runs a
 * multi-run group produced.
 */
function joinWaveformChunks(chunks: DecodedWaveformChunk[], sessionId: string, warnings: string[]): DecodedWaveformChunk[] {
  if (chunks.length === 0) return [];
  const sorted = [...chunks].sort((a, b) => a.timestampSec - b.timestampSec);
  const runs: DecodedWaveformChunk[] = [];
  let index = 0;
  while (index < sorted.length) {
    const { joined, consumed, truncatedAt } = joinOneRun(sorted, index);
    runs.push(joined);
    if (truncatedAt !== null) {
      warnings.push(
        `PRS1 session ${sessionId}: chunk ${index + consumed - 1}'s header interval_count overstates its byte-derived interval count by more than ${MAX_HEADER_SHORTFALL_INTERVALS} interval(s), started a new session at chunk ${truncatedAt} instead of trusting the header's declared duration to bridge the gap`,
      );
    }
    index += consumed;
  }
  if (runs.length > 1) {
    warnings.push(
      `PRS1 session ${sessionId}: waveform data split into ${runs.length} separate runs (a signal-format change, a timing gap, or an untrustworthy header interval_count), each analysed as its own session`,
    );
  }
  return runs;
}

// ── Session grouping ────────────────────────────────────────

interface Prs1SessionFiles {
  sessionId: string;
  /** Directory containing this session's P<n> folder — the DS2-exclusion unit (lane finding, GLM review). */
  deviceDir: string;
  compliance?: { buffer: ArrayBuffer; path: string };
  waveformFiles: { buffer: ArrayBuffer; path: string }[];
}

// P-Series/<serial>/P<n>/<sessionid>.<ext>. Sessions are keyed by
// (deviceDir, sessionid) only — NOT the P<n> folder — because a single
// session's files can be split across P-folders on a real card (opus deep
// review on PR #1075); keying by P-folder as well silently produced two
// ParsedSession entries for one night's recording. deviceDir alone still
// keeps two different device directories' sessions from colliding.
const SESSION_FILE_RE = /^(.*)\/(P\d+)\/([0-9A-Fa-f]+)\.(0\d{2})$/i;
const PROPERTIES_FILE_RE = /\/(properties\.txt|PROP\.TXT)$/i;
const PROP_BIN_RE = /\/PROP\.BIN$/i;
const P_SERIES_DIR_RE = /\/P-Series\//i;

const WAVEFORM_EXT = '005';
const COMPLIANCE_EXTS = new Set(['000', '001']);

/** Directory a file sits directly in (path minus its own filename). */
function dirOf(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? '' : path.slice(0, idx);
}

function groupSessionFiles(files: { buffer: ArrayBuffer; path: string }[]): Map<string, Prs1SessionFiles> {
  const groups = new Map<string, Prs1SessionFiles>();
  for (const f of files) {
    const m = f.path.match(SESSION_FILE_RE);
    if (!m) continue;
    const [, deviceDir, , sessionIdRaw, ext] = m;
    const key = `${deviceDir}/${sessionIdRaw!.toLowerCase()}`;
    let group = groups.get(key);
    if (!group) {
      group = { sessionId: sessionIdRaw!, deviceDir: deviceDir!, waveformFiles: [] };
      groups.set(key, group);
    }
    if (ext === WAVEFORM_EXT) {
      group.waveformFiles.push(f);
    } else if (COMPLIANCE_EXTS.has(ext!)) {
      group.compliance = f;
    }
    // .002 (events) and .006 (oximetry) are intentionally not decoded in v1 —
    // see "Scope narrowing" in the file header.
  }
  return groups;
}

/**
 * Directories on the card whose ONLY properties file is PROP.BIN (encrypted
 * DreamStation 2) — computed per device directory, not card-wide, so a card
 * mixing a supported device's plaintext-properties folder with a separate
 * DS2 folder excludes only the DS2 folder's sessions (GLM lane finding on
 * this PR: a card-wide check would silently let the DS2 folder's sessions
 * through whenever ANY other folder on the card had a plaintext properties
 * file).
 */
function findDs2OnlyDeviceDirs(files: { buffer: ArrayBuffer; path: string }[]): Set<string> {
  const plaintextDirs = new Set<string>();
  const propBinDirs = new Set<string>();
  for (const f of files) {
    if (PROPERTIES_FILE_RE.test(f.path)) plaintextDirs.add(dirOf(f.path));
    else if (PROP_BIN_RE.test(f.path)) propBinDirs.add(dirOf(f.path));
  }
  const ds2Only = new Set<string>();
  for (const dir of propBinDirs) {
    if (!plaintextDirs.has(dir)) ds2Only.add(dir);
  }
  return ds2Only;
}

/**
 * Turns a PRS1 chunk timestamp into the session's recording instant. The
 * PRS1 epoch (Unix epoch seconds, no device-specific clock offset applied —
 * unlike Resvent's fixed +8h RTC correction, nothing in prs1_loader.cpp adds
 * one; `QDateTime::fromMSecsSinceEpoch(chunk->timestamp * 1000)` is used
 * directly) is a true instant, not a device-local wall-clock encoding, so
 * this returns it as-is with no calendar-field reconstruction. Night
 * bucketing (prs1SessionNightDate below) reads this instant via the HOST
 * machine's local accessors, matching OSCAR (see prs1SessionNightDate).
 */
export function prs1WallClockDate(epochSec: number): Date {
  return new Date(epochSec * 1000);
}

/**
 * Buckets a session into its calendar night using LOCAL time, mirroring
 * bmcSessionNightDate/lowensteinSessionNightDate's noon-cutoff convention
 * and OSCAR's own Machine::pickDate (machine.cpp:257-268): it builds a
 * QDateTime via QDateTime::fromTime_t (local timezone by default in Qt, not
 * UTC) and buckets on `.date()`/`.time()` against a local split time,
 * decrementing the date when the local time is before the split (noon
 * here, matching the sibling parsers). An earlier version of this function
 * read the instant via UTC accessors specifically to make bucketing
 * TZ-independent — that was itself the bug: a 23:00 local bedtime that
 * crosses into the next UTC day could bucket into the wrong night depending
 * on the host's TZ relative to UTC, and diverged from every other parser's
 * (and OSCAR's) local-time convention. Bucketing IS local-time-dependent by
 * design, same as the machine's own display and every other AirwayLab
 * parser.
 */
export function prs1SessionNightDate(recordingDate: Date): string {
  const hour = recordingDate.getHours();
  const d = new Date(recordingDate);
  if (hour < 12) d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ── Main entry point ────────────────────────────────────────

export function parsePrs1Files(
  files: { buffer: ArrayBuffer; path: string }[],
): { sessions: ParsedSession[]; settings: Record<string, MachineSettings>; device: Prs1DeviceInfo; warnings: string[] } {
  const warnings: string[] = [];

  const ds2OnlyDirs = findDs2OnlyDeviceDirs(files);
  const allDeviceDirs = new Set(
    files.filter((f) => PROPERTIES_FILE_RE.test(f.path) || PROP_BIN_RE.test(f.path) || SESSION_FILE_RE.test(f.path))
      .map((f) => {
        const m = f.path.match(SESSION_FILE_RE);
        return m ? m[1]! : dirOf(f.path);
      }),
  );
  if (ds2OnlyDirs.size > 0) {
    warnings.push(
      `PRS1 device director${ds2OnlyDirs.size === 1 ? 'y has' : 'ies have'} only an encrypted PROP.BIN properties file (DreamStation 2) — not supported, decryption is out of scope, that directory's sessions are skipped.`,
    );
  }
  if (ds2OnlyDirs.size > 0 && [...allDeviceDirs].every((d) => ds2OnlyDirs.has(d))) {
    return { sessions: [], settings: {}, device: { model: 'Unknown', serial: 'Unknown', untestedModel: true }, warnings };
  }

  const serial = files
    .filter((f) => PROPERTIES_FILE_RE.test(f.path))
    .map((f) => parsePropertiesSerial(f.buffer))
    .find((s): s is string => s !== null) ?? 'Unknown';

  const groups = groupSessionFiles(files);
  const sessions: ParsedSession[] = [];
  // Majority vote (first-seen tie-break) for the card's overall detected
  // family, replacing the old last-write-wins assignment inside the loop —
  // a single mis-decoded outlier session no longer overrides the family
  // every other session on the card agreed on.
  const familyCounts = new Map<string, number>();
  const familyFirstSeenOrder: string[] = [];
  let sawUnrecognisedFamily = false;

  for (const [, group] of Array.from(groups)) {
    try {
      if (ds2OnlyDirs.has(group.deviceDir)) {
        // Already warned above at the card level; skip this directory's sessions silently here.
        continue;
      }

      if (group.waveformFiles.length === 0) {
        warnings.push(`PRS1 session ${group.sessionId}: no waveform (.005) files, skipped`);
        continue;
      }

      const allDecodedChunks = group.waveformFiles.flatMap((f) => decodeWaveformFile(f.buffer, group.sessionId, f.path, warnings));

      if (allDecodedChunks.length === 0) {
        warnings.push(`PRS1 session ${group.sessionId}: waveform file(s) present but no chunk parsed (malformed or truncated), skipped`);
        continue;
      }

      // A gap or a signal-format change splits one group's chunks into
      // several continuous runs (opus round 2 item 5) — each run becomes
      // its own ParsedSession below, none of them ever silently dropped.
      const runs = joinWaveformChunks(allDecodedChunks, group.sessionId, warnings);
      if (runs.length === 0) {
        warnings.push(`PRS1 session ${group.sessionId}: no joinable waveform data, skipped`);
        continue;
      }

      // One vote per original session GROUP, not per run: a gap or
      // format change (joinWaveformChunks above) can split one physical
      // session into several runs, and voting per run let that single
      // session outvote two other, unsplit sessions of a different family
      // (opus round 3 finding). Every run in a group shares the same
      // family/familyVersion (they only differ by format or a timing gap,
      // not by device identity), so the first run's family stands in for
      // the whole group.
      const groupFamily = prs1BetaFamily(runs[0]!.family, runs[0]!.familyVersion);
      if (groupFamily) {
        if (!familyCounts.has(groupFamily)) familyFirstSeenOrder.push(groupFamily);
        familyCounts.set(groupFamily, (familyCounts.get(groupFamily) ?? 0) + 1);
      } else {
        sawUnrecognisedFamily = true;
      }

      for (let runIndex = 0; runIndex < runs.length; runIndex++) {
        const joined = runs[runIndex]!;
        const family = prs1BetaFamily(joined.family, joined.familyVersion);

        const samplingRate = joined.samplingRateHz;
        if (!(samplingRate > 0)) {
          warnings.push(`PRS1 session ${group.sessionId}: could not determine a valid flow sampling rate, skipped`);
          continue;
        }

        const flowBytes = joined.channels[0];
        if (!flowBytes || flowBytes.length === 0) {
          warnings.push(`PRS1 session ${group.sessionId}: no Flow channel found in waveform data, skipped`);
          continue;
        }
        // Flow is signed int8 (gain 1.0) — reinterpret the raw unsigned byte.
        const flowData = new Float32Array(flowBytes.length);
        for (let i = 0; i < flowBytes.length; i++) {
          const raw = flowBytes[i]!;
          flowData[i] = raw > 127 ? raw - 256 : raw;
        }

        const pressureBytes = joined.channels[1];
        let pressureData: Float32Array | null = null;
        if (pressureBytes && pressureBytes.length > 0) {
          const gain = prs1PressureGain(joined.family, joined.familyVersion);
          if (gain === null) {
            warnings.push(
              `PRS1 session ${group.sessionId}: pressure gain not confirmed for family ${joined.family}.${joined.familyVersion}, pressureData omitted`,
            );
          } else {
            pressureData = new Float32Array(pressureBytes.length);
            for (let i = 0; i < pressureBytes.length; i++) pressureData[i] = pressureBytes[i]! * gain;
          }
        }

        const durationSeconds = flowData.length / samplingRate;
        if (!(durationSeconds > 0)) {
          warnings.push(`PRS1 session ${group.sessionId}: zero-length flow data, skipped`);
          continue;
        }

        // Lane finding (spread-review, glm, PR #1075 round 2): when a group
        // splits into multiple runs (item 5) every run shared the group's
        // first waveform file path, so a downstream consumer keyed on
        // filePath (as bmc-parser's synthesized `bmc-session-${n}` already
        // has to guard against) would silently drop every run but one. Give
        // each run beyond the first a distinct, stable suffix.
        const filePath =
          runs.length > 1
            ? `${group.waveformFiles[0]!.path}#run${runIndex + 1}`
            : group.waveformFiles[0]!.path;

        sessions.push({
          deviceType: 'prs1',
          deviceModel: family ?? 'Unknown PRS1 device',
          filePath,
          flowData,
          pressureData,
          samplingRate,
          durationSeconds,
          recordingDate: prs1WallClockDate(joined.timestampSec),
          // Machine-flagged events (.002) are intentionally not decoded in v1 —
          // see "Scope narrowing" in the file header. AirwayLab's own engines
          // still detect events directly from the flow waveform above.
          machineEvents: undefined,
        });
      }
    } catch (err) {
      warnings.push(`PRS1 session ${group.sessionId}: failed to parse (${err instanceof Error ? err.message : 'unknown error'})`);
    }
  }

  let detectedFamily: string | null = null;
  let bestCount = 0;
  for (const fam of familyFirstSeenOrder) {
    const count = familyCounts.get(fam)!;
    if (count > bestCount) {
      bestCount = count;
      detectedFamily = fam;
    }
  }

  const device: Prs1DeviceInfo = {
    model: detectedFamily ?? 'Unknown PRS1 device',
    serial,
    untestedModel: sawUnrecognisedFamily && detectedFamily === null,
  };

  // MachineSettings extraction is intentionally not attempted in v1 (the
  // compliance/.000/.001 field layout differs per family and is not
  // confidently known without a real card) — callers fall back to their own
  // 'unavailable' settings object, same as a Resvent/Löwenstein night with no
  // matching settings source.
  return { sessions, settings: {}, device, warnings };
}

/** Detection helper for device-detector.ts — true when the file list looks
 * like a PRS1 P-Series card root (or a P-Series folder picked directly). */
export function looksLikePrs1Card(paths: string[]): boolean {
  return paths.some((p) => P_SERIES_DIR_RE.test(p) || PROPERTIES_FILE_RE.test(p) || SESSION_FILE_RE.test(p));
}
