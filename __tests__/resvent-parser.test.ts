import { describe, it, expect, afterEach } from 'vitest';
import {
  parseResventFiles,
  resventDeviceBrand,
  resventSessionNightDate,
} from '@/lib/parsers/resvent-parser';
import { detectDeviceType } from '@/lib/parsers/device-detector';

// ── Synthetic Resvent/Hoffrichter fixture builders ──────────
// No bytes/values from a real iBreeze/Point/Trend card — every value below is
// invented purely to exercise the parser's decode logic.

const RECORD_PREFIX = new Uint8Array([0, 0, 0, 0]);

function buildKeyValueFile(kv: Record<string, string>): ArrayBuffer {
  const text = Object.entries(kv)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const textBytes = new TextEncoder().encode(text);
  const buf = new Uint8Array(RECORD_PREFIX.length + textBytes.length);
  buf.set(RECORD_PREFIX, 0);
  buf.set(textBytes, RECORD_PREFIX.length);
  return buf.buffer;
}

function buildEventFile(events: { id: number; dt: number; dr: number }[]): ArrayBuffer {
  const text = events.map((e) => `ID=${e.id},DT=${e.dt},DR=${e.dr},GD=0,`).join('\n');
  const textBytes = new TextEncoder().encode(text);
  const buf = new Uint8Array(RECORD_PREFIX.length + textBytes.length);
  buf.set(RECORD_PREFIX, 0);
  buf.set(textBytes, RECORD_PREFIX.length);
  return buf.buffer;
}

interface ChannelSpec {
  name: string;
  samplesPerChunk: number;
  /** Raw int16 values, length must be a multiple of samplesPerChunk (one super-frame per multiple). */
  values: number[];
}

function buildWaveformChunk(chunkDurationSec: number, channels: ChannelSpec[]): ArrayBuffer {
  const headerBytes = 0x24;
  const descBytes = channels.length * 0x20;
  const numSuperFrames = channels[0]!.values.length / channels[0]!.samplesPerChunk;
  const bytesPerSuperFrame = channels.reduce((sum, c) => sum + c.samplesPerChunk * 2, 0);
  const total = new ArrayBuffer(headerBytes + descBytes + numSuperFrames * bytesPerSuperFrame);
  const view = new DataView(total);
  const bytes = new Uint8Array(total);

  view.setUint16(0x10, chunkDurationSec, true);
  view.setUint16(0x12, channels.length, true);

  let descOff = headerBytes;
  for (const ch of channels) {
    const nameBytes = new TextEncoder().encode(ch.name.padEnd(8, '\0').slice(0, 8));
    bytes.set(nameBytes, descOff);
    view.setUint16(descOff + 0x1e, ch.samplesPerChunk, true);
    descOff += 0x20;
  }

  let dataOff = headerBytes + descBytes;
  for (let frame = 0; frame < numSuperFrames; frame++) {
    for (const ch of channels) {
      for (let k = 0; k < ch.samplesPerChunk; k++) {
        view.setInt16(dataOff, ch.values[frame * ch.samplesPerChunk + k]!, true);
        dataOff += 2;
      }
    }
  }

  return total;
}

/** A full, valid single-chunk session: STAT + optional EV + one W_1 waveform file. */
function buildSession(
  n: string,
  opts: {
    secStart: number;
    secUsed: number;
    events?: { id: number; dt: number; dr: number }[];
    channels?: ChannelSpec[];
  },
): { buffer: ArrayBuffer; path: string }[] {
  const files: { buffer: ArrayBuffer; path: string }[] = [
    { buffer: buildKeyValueFile({ secStart: String(opts.secStart), secUsed: String(opts.secUsed) }), path: `THERAPY/RECORD/202609/01/STAT${n}` },
  ];
  if (opts.events) {
    files.push({ buffer: buildEventFile(opts.events), path: `THERAPY/RECORD/202609/01/EV${n}` });
  }
  const channels = opts.channels ?? [{ name: 'Flow', samplesPerChunk: 25, values: Array(25).fill(100) }];
  files.push({ buffer: buildWaveformChunk(1, channels), path: `THERAPY/RECORD/202609/01/W${n}_1` });
  return files;
}

// ── resventDeviceBrand ───────────────────────────────────────

describe('resventDeviceBrand', () => {
  it('recognises a Resvent iBreeze model string as Resvent', () => {
    expect(resventDeviceBrand('iBreeze 20A')).toBe('Resvent');
  });

  it('recognises a "Point" model string as Hoffrichter', () => {
    expect(resventDeviceBrand('Point 2')).toBe('Hoffrichter');
  });

  it('recognises a "Trend" model string as Hoffrichter (case-insensitive)', () => {
    expect(resventDeviceBrand('trend II ST20')).toBe('Hoffrichter');
  });
});

// ── device-detector — Resvent/Hoffrichter folder-structure detection ──

describe('detectDeviceType — Resvent/Hoffrichter THERAPY layout', () => {
  it('recognises THERAPY/CONFIG + THERAPY/RECORD as the Resvent marker', () => {
    const files = [
      { name: 'SETTING', path: 'THERAPY/CONFIG/SETTING', size: 100 },
      { name: 'STAT1', path: 'THERAPY/RECORD/202609/01/STAT1', size: 50 },
    ];
    const result = detectDeviceType(files);
    expect(result.deviceType).toBe('resvent');
  });

  it('is case-insensitive on the THERAPY path segments', () => {
    const files = [
      { name: 'setting', path: 'therapy/config/setting', size: 100 },
      { name: 'stat1', path: 'therapy/record/202609/01/stat1', size: 50 },
    ];
    const result = detectDeviceType(files);
    expect(result.deviceType).toBe('resvent');
  });

  it('does not match on THERAPY/CONFIG alone without THERAPY/RECORD', () => {
    const files = [{ name: 'SETTING', path: 'THERAPY/CONFIG/SETTING', size: 100 }];
    const result = detectDeviceType(files);
    expect(result.deviceType).not.toBe('resvent');
  });

  it('returns unknown for unrelated file structures', () => {
    const files = [{ name: 'notes.txt', path: 'notes.txt', size: 10 }];
    const result = detectDeviceType(files);
    expect(result.deviceType).toBe('unknown');
  });
});

// ── parseResventFiles — config parsing + brand split ─────────

describe('parseResventFiles — config parsing and brand split', () => {
  it('parses a Resvent iBreeze config into device.brand "Resvent"', () => {
    const configFile = { buffer: buildKeyValueFile({ models: 'iBreeze 20A', sn: '12345', num: '3' }), path: 'THERAPY/CONFIG/SETTING' };
    const session = buildSession('1', { secStart: 1_700_000_000, secUsed: 3600 });
    const { device } = parseResventFiles([configFile, ...session]);
    expect(device.brand).toBe('Resvent');
    expect(device.model).toBe('iBreeze 20A');
    expect(device.serial).toBe('12345');
    expect(device.version).toBe(3);
  });

  it('parses a Hoffrichter Point 2 config into device.brand "Hoffrichter"', () => {
    const configFile = { buffer: buildKeyValueFile({ models: 'Point 2', sn: '99999', num: '1' }), path: 'THERAPY/CONFIG/SETTING' };
    const session = buildSession('1', { secStart: 1_700_000_000, secUsed: 3600 });
    const { device } = parseResventFiles([configFile, ...session]);
    expect(device.brand).toBe('Hoffrichter');
    expect(device.model).toBe('Point 2');
  });
});

// ── parseResventFiles — EV<n> event parsing ───────────────────

describe('parseResventFiles — EV<n> event parsing', () => {
  it('maps at least two event type codes to typed machine events, onset = absolute DT - secStart', () => {
    // DT is an absolute Unix-epoch second (OSCAR: QDateTime::fromTime_t(DT)),
    // not session-relative — the fixture's DT values are secStart + offset.
    const secStart = 1_700_000_000;
    const session = buildSession('OSA1', {
      secStart,
      secUsed: 3600,
      events: [
        { id: 17, dt: secStart + 120, dr: 15 }, // OSA
        { id: 19, dt: secStart + 300, dr: 20 }, // HYP
      ],
    });
    const { sessions } = parseResventFiles(session);
    expect(sessions).toHaveLength(1);
    const events = sessions[0]!.machineEvents!;
    const osa = events.find((e) => e.type === 'OSA');
    const hyp = events.find((e) => e.type === 'HYP');
    expect(osa).toBeDefined();
    expect(osa!.onsetSec).toBe(120);
    expect(osa!.durationSec).toBe(15);
    expect(hyp).toBeDefined();
    expect(hyp!.onsetSec).toBe(300);
    expect(hyp!.durationSec).toBe(20);
  });

  it('drops an event whose absolute DT predates secStart (garbage/cross-session data) as out-of-range', () => {
    const secStart = 1_700_000_000;
    const session = buildSession('PRE1', {
      secStart,
      secUsed: 3600,
      events: [{ id: 17, dt: secStart - 50, dr: 10 }],
    });
    const { sessions, warnings } = parseResventFiles(session);
    expect(sessions[0]!.machineEvents).toEqual([]);
    expect(warnings.some((w) => w.includes('PRE1') && w.includes('onset beyond session duration'))).toBe(true);
  });

  it('counts periodic breathing (22) and snore (23) in warnings without inventing a typed event', () => {
    const session = buildSession('PB1', {
      secStart: 1_700_000_000,
      secUsed: 3600,
      events: [
        { id: 22, dt: 100, dr: 30 },
        { id: 23, dt: 200, dr: 5 },
      ],
    });
    const { sessions, warnings } = parseResventFiles(session);
    expect(sessions[0]!.machineEvents).toEqual([]);
    expect(warnings.some((w) => w.includes('PB1') && w.includes('periodic breathing'))).toBe(true);
    expect(warnings.some((w) => w.includes('PB1') && w.includes('snore'))).toBe(true);
  });
});

// ── parseResventFiles — W<n> binary waveform decode ───────────

describe('parseResventFiles — waveform decode', () => {
  it('decodes an interleaved Flow+Pressure chunk at 25 Hz with gain applied', () => {
    // 1s chunk, 25 samples/channel -> 25 Hz. Flow gain 0.01, Pressure gain 0.01.
    const flowValues = Array.from({ length: 25 }, (_, i) => 1000 + i); // raw int16
    const pressureValues = Array.from({ length: 25 }, () => 800); // raw int16, constant
    const session = buildSession('WAVE1', {
      secStart: 1_700_000_000,
      secUsed: 1,
      channels: [
        { name: 'Flow', samplesPerChunk: 25, values: flowValues },
        { name: 'Pressure', samplesPerChunk: 25, values: pressureValues },
      ],
    });
    const { sessions } = parseResventFiles(session);
    expect(sessions).toHaveLength(1);
    const s = sessions[0]!;
    expect(s.flowData).toHaveLength(25);
    expect(s.samplingRate).toBeCloseTo(25, 5);
    expect(s.flowData[0]).toBeCloseTo(1000 * 0.01, 5);
    expect(s.flowData[24]).toBeCloseTo(1024 * 0.01, 5);
    expect(s.pressureData).not.toBeNull();
    expect(s.pressureData![0]).toBeCloseTo(800 * 0.01, 5);
  });

  it('skips a session with no Flow channel in its waveform files', () => {
    const session = buildSession('NOFLOW', {
      secStart: 1_700_000_000,
      secUsed: 1,
      channels: [{ name: 'Leak', samplesPerChunk: 25, values: Array(25).fill(50) }],
    });
    const { sessions, warnings } = parseResventFiles(session);
    expect(sessions).toHaveLength(0);
    expect(warnings.some((w) => w.includes('NOFLOW') && w.includes('no Flow channel'))).toBe(true);
  });
});

// ── parseResventFiles — corrupt/truncated file handling ───────

describe('parseResventFiles — corrupt/truncated file isolation', () => {
  it('skips a truncated waveform file (shorter than the main header) into warnings, without throwing', () => {
    const goodSession = buildSession('GOOD1', { secStart: 1_700_000_000, secUsed: 3600 });
    const badFiles: { buffer: ArrayBuffer; path: string }[] = [
      { buffer: buildKeyValueFile({ secStart: '1700003600', secUsed: '60' }), path: 'THERAPY/RECORD/202609/01/STATBAD1' },
      { buffer: new ArrayBuffer(4), path: 'THERAPY/RECORD/202609/01/WBAD1_1' }, // far too short for the 0x24-byte main header
    ];
    expect(() => parseResventFiles([...goodSession, ...badFiles])).not.toThrow();
    const { sessions, warnings } = parseResventFiles([...goodSession, ...badFiles]);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.filePath).toContain('GOOD1');
    expect(warnings.some((w) => w.includes('BAD1') && w.includes('failed to parse'))).toBe(true);
  });

  it('skips a session with no STAT file into warnings, without throwing', () => {
    const orphanWaveform: { buffer: ArrayBuffer; path: string }[] = [
      { buffer: buildWaveformChunk(1, [{ name: 'Flow', samplesPerChunk: 25, values: Array(25).fill(10) }]), path: 'THERAPY/RECORD/202609/01/WORPHAN_1' },
    ];
    expect(() => parseResventFiles(orphanWaveform)).not.toThrow();
    const { sessions, warnings } = parseResventFiles(orphanWaveform);
    expect(sessions).toHaveLength(0);
    expect(warnings.some((w) => w.includes('ORPHAN') && w.includes('no STAT file'))).toBe(true);
  });
});

// ── parseResventFiles — session-number reuse across day folders ──

describe('parseResventFiles — session grouping across day folders', () => {
  it('keeps two different days\' session "1" as two separate sessions, not merged', () => {
    const day1 = buildSession('1', { secStart: 1_700_000_000, secUsed: 3600 });
    const day2 = buildSession('1', { secStart: 1_700_090_000, secUsed: 1800 }).map((f) => ({
      ...f,
      path: f.path.replace('THERAPY/RECORD/202609/01/', 'THERAPY/RECORD/202609/02/'),
    }));
    const { sessions, warnings } = parseResventFiles([...day1, ...day2]);
    expect(sessions).toHaveLength(2);
    expect(warnings.filter((w) => w.includes('no STAT file') || w.includes('failed to parse'))).toEqual([]);
    const durations = sessions.map((s) => s.durationSeconds).sort((a, b) => a - b);
    expect(durations).toEqual([1800, 3600]);
  });
});

// ── parseResventFiles — invalid/zero sampling rate ────────────

describe('parseResventFiles — invalid sampling rate is skipped, not averaged in', () => {
  it('skips a session whose waveform chunk declares a zero chunk duration (rate undeterminable)', () => {
    const session = buildSession('ZERORATE', {
      secStart: 1_700_000_000,
      secUsed: 1,
      channels: [{ name: 'Flow', samplesPerChunk: 25, values: Array(25).fill(100) }],
    });
    // buildWaveformChunk's first arg is chunkDurationSec — rebuild with 0.
    session[session.length - 1] = {
      buffer: buildWaveformChunk(0, [{ name: 'Flow', samplesPerChunk: 25, values: Array(25).fill(100) }]),
      path: session[session.length - 1]!.path,
    };
    const { sessions, warnings } = parseResventFiles(session);
    expect(sessions).toHaveLength(0);
    expect(warnings.some((w) => w.includes('ZERORATE') && w.includes('valid sampling rate'))).toBe(true);
  });

  it('still accepts a session with a valid, non-zero sampling rate', () => {
    const session = buildSession('GOODRATE', { secStart: 1_700_000_000, secUsed: 1 });
    const { sessions } = parseResventFiles(session);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.samplingRate).toBeGreaterThan(0);
  });
});

// ── parseResventFiles — non-positive secStart/secUsed ─────────

describe('parseResventFiles — non-positive secStart/secUsed is rejected', () => {
  it('skips a session with secStart <= 0', () => {
    const session = buildSession('BADSTART', { secStart: 0, secUsed: 60 });
    const { sessions, warnings } = parseResventFiles(session);
    expect(sessions).toHaveLength(0);
    expect(warnings.some((w) => w.includes('BADSTART') && w.includes('failed to parse'))).toBe(true);
  });

  it('skips a session with secUsed <= 0', () => {
    const session = buildSession('BADUSED', { secStart: 1_700_000_000, secUsed: 0 });
    const { sessions, warnings } = parseResventFiles(session);
    expect(sessions).toHaveLength(0);
    expect(warnings.some((w) => w.includes('BADUSED') && w.includes('failed to parse'))).toBe(true);
  });
});

// ── parseResventFiles — device clock offset (+8h, China Standard Time) ──
//
// recordingDate is built from LOCAL Date fields taken off the +8h-corrected
// epoch value (resventWallClockDate in resvent-parser.ts), same convention
// as every other parser in this codebase — so a downstream .getHours() call
// must read back the device's own wall-clock hour, regardless of what
// timezone the server process happens to be running in. These tests flip
// process.env.TZ to prove that, then restore it.

describe('parseResventFiles — recordingDate carries the device wall clock, independent of server TZ', () => {
  const originalTZ = process.env.TZ;
  afterEach(() => {
    if (originalTZ === undefined) delete process.env.TZ;
    else process.env.TZ = originalTZ;
  });

  it.each(['America/New_York', 'Europe/Amsterdam', 'UTC'])(
    'recordingDate.getHours() matches the device wall-clock hour under TZ=%s',
    (tz) => {
      process.env.TZ = tz;
      // Device wall clock (secStart + 8h, read as UTC fields) = 2026-01-15 14:30:00.
      const correctedEpochSec = Date.UTC(2026, 0, 15, 14, 30, 0) / 1000;
      const secStart = correctedEpochSec - 8 * 60 * 60;
      const session = buildSession('TZCHECK', { secStart, secUsed: 60 });
      const { sessions } = parseResventFiles(session);
      expect(sessions).toHaveLength(1);
      const recordingDate = sessions[0]!.recordingDate;
      expect(recordingDate.getHours()).toBe(14);
      expect(recordingDate.getMinutes()).toBe(30);
      expect(recordingDate.getDate()).toBe(15);
    },
  );

  it('buckets a pre-noon device-time session into the previous calendar night, under a non-UTC TZ', () => {
    process.env.TZ = 'America/New_York';
    // Device wall clock 2026-01-16 02:00:00 (post-midnight, pre-noon).
    const correctedEpochSec = Date.UTC(2026, 0, 16, 2, 0, 0) / 1000;
    const secStart = correctedEpochSec - 8 * 60 * 60;
    const session = buildSession('NOONCUT', { secStart, secUsed: 3600 });
    const { sessions } = parseResventFiles(session);
    expect(resventSessionNightDate(sessions[0]!.recordingDate)).toBe('2026-01-15');
  });
});

// ── resventSessionNightDate ────────────────────────────────────

describe('resventSessionNightDate', () => {
  it('assigns a pre-noon session to the previous calendar date', () => {
    expect(resventSessionNightDate(new Date(2026, 0, 15, 6, 0, 0))).toBe('2026-01-14');
  });

  it('assigns a post-noon session to the current calendar date', () => {
    expect(resventSessionNightDate(new Date(2026, 0, 15, 22, 0, 0))).toBe('2026-01-15');
  });
});
