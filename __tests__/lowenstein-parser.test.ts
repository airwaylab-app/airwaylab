import { describe, it, expect } from 'vitest';
import {
  parseLowensteinConfig,
  parseWmedfBuffer,
  parseLowensteinFiles,
  lowensteinSessionNightDate,
  extractAttr,
} from '@/lib/parsers/lowenstein-parser';
import { detectDeviceType } from '@/lib/parsers/device-detector';

// ── Synthetic WMEDF fixture builders ────────────────────────
// No bytes/values from the real Prisma Smart card — every value below is
// invented purely to exercise the parser's decode logic.

const FIXED_HEADER_BYTES = 256;

function writeAscii(bytes: Uint8Array, offset: number, width: number, text: string): void {
  const encoder = new TextEncoder();
  const enc = encoder.encode(text.padEnd(width, ' ').slice(0, width));
  bytes.set(enc, offset);
}

interface SignalSpec {
  label: string;
  dimension: string;
  physMin: number;
  physMax: number;
  digMin: number;
  digMax: number;
  sampleCnt: number;
  /** '#1' = 8-bit channel, '' = 16-bit (stock EDF) channel */
  reserved: '#1' | '';
}

function buildWmedfFixedHeader(opts: {
  numHeaderBytes: number;
  numSignals: number;
  durDataRecords: number;
  datetime: string;
}): Uint8Array {
  const bytes = new Uint8Array(FIXED_HEADER_BYTES);
  bytes.fill(0x20);
  let off = 0;
  writeAscii(bytes, off, 8, '0'); off += 8; // version
  off += 80; // patientident
  off += 80; // recordingident
  writeAscii(bytes, off, 16, opts.datetime); off += 16;
  writeAscii(bytes, off, 8, String(opts.numHeaderBytes)); off += 8;
  off += 44; // reserved
  writeAscii(bytes, off, 8, '0'); off += 8; // num_data_records — never trusted by the parser
  writeAscii(bytes, off, 8, String(opts.durDataRecords)); off += 8;
  writeAscii(bytes, off, 4, String(opts.numSignals)); off += 4;
  return bytes;
}

function buildSignalHeaders(signals: SignalSpec[]): Uint8Array {
  const n = signals.length;
  const bytes = new Uint8Array(n * 256); // 16+80+8+8+8+8+8+80+8+32 = 256/signal
  let off = 0;
  for (const s of signals) { writeAscii(bytes, off, 16, s.label); off += 16; }
  off += 80 * n; // transducer_type — unused, left blank
  for (const s of signals) { writeAscii(bytes, off, 8, s.dimension); off += 8; }
  for (const s of signals) { writeAscii(bytes, off, 8, String(s.physMin)); off += 8; }
  for (const s of signals) { writeAscii(bytes, off, 8, String(s.physMax)); off += 8; }
  for (const s of signals) { writeAscii(bytes, off, 8, String(s.digMin)); off += 8; }
  for (const s of signals) { writeAscii(bytes, off, 8, String(s.digMax)); off += 8; }
  off += 80 * n; // prefiltering — unused, left blank
  for (const s of signals) { writeAscii(bytes, off, 8, String(s.sampleCnt)); off += 8; }
  for (const s of signals) { writeAscii(bytes, off, 32, s.reserved); off += 32; }
  return bytes;
}

function buildWmedfData(
  signals: SignalSpec[],
  numDataRecords: number,
  sampleValues: Record<string, number[]>,
): Uint8Array {
  const bytesPerRecord = signals.reduce((sum, s) => sum + (s.reserved === '#1' ? 1 : 2) * s.sampleCnt, 0);
  const buf = new ArrayBuffer(numDataRecords * bytesPerRecord);
  const view = new DataView(buf);
  let offset = 0;
  for (let rec = 0; rec < numDataRecords; rec++) {
    for (const s of signals) {
      const bitWidth = s.reserved === '#1' ? 1 : 2;
      const signed = bitWidth === 1 ? s.digMin < 0 : true;
      const vals = sampleValues[s.label] ?? [];
      for (let k = 0; k < s.sampleCnt; k++) {
        const raw = vals[rec * s.sampleCnt + k] ?? 0;
        if (bitWidth === 2) view.setInt16(offset, raw, true);
        else if (signed) view.setInt8(offset, raw);
        else view.setUint8(offset, raw);
        offset += bitWidth;
      }
    }
  }
  return new Uint8Array(buf);
}

function buildWmedfFile(opts: {
  datetime?: string;
  durDataRecords: number;
  signals: SignalSpec[];
  numDataRecords: number;
  sampleValues: Record<string, number[]>;
}): ArrayBuffer {
  const signalHeaderBytes = buildSignalHeaders(opts.signals);
  const numHeaderBytes = FIXED_HEADER_BYTES + signalHeaderBytes.length;
  const fixedHeader = buildWmedfFixedHeader({
    numHeaderBytes,
    numSignals: opts.signals.length,
    durDataRecords: opts.durDataRecords,
    datetime: opts.datetime ?? '01.02.2610.15.30',
  });
  const dataBytes = buildWmedfData(opts.signals, opts.numDataRecords, opts.sampleValues);
  const total = new Uint8Array(fixedHeader.length + signalHeaderBytes.length + dataBytes.length);
  total.set(fixedHeader, 0);
  total.set(signalHeaderBytes, fixedHeader.length);
  total.set(dataBytes, fixedHeader.length + signalHeaderBytes.length);
  return total.buffer;
}

function buildEventXml(
  deviceEvents: { paramId: number; newValue: number }[],
  respEvents: { id: number; endTime: number; duration: number }[],
): string {
  const deviceLines = deviceEvents
    .map((d) => `<DeviceEvent DeviceEventID="0" ParameterID="${d.paramId}" NewValue="${d.newValue}"/>`)
    .join('\n');
  const respLines = respEvents
    .map((r) => `<RespEvent RespEventID="${r.id}" EndTime="${r.endTime}" Duration="${r.duration}"/>`)
    .join('\n');
  return `<?xml version="1.0"?>\n<Events>\n${deviceLines}\n${respLines}\n</Events>`;
}

// ── parseWmedfBuffer ─────────────────────────────────────────

describe('parseWmedfBuffer', () => {
  it('parses fixed-header fields: recording date + duration', () => {
    const buf = buildWmedfFile({
      datetime: '01.02.2610.15.30', // 01 Feb 2026, 10:15:30
      durDataRecords: 1,
      signals: [{ label: 'RespFlow', dimension: 'l/min', physMin: -100, physMax: 100, digMin: -100, digMax: 100, sampleCnt: 2, reserved: '' }],
      numDataRecords: 1,
      sampleValues: { RespFlow: [10, 20] },
    });
    const parsed = parseWmedfBuffer(buf);
    expect(parsed.recordingDate.getFullYear()).toBe(2026);
    expect(parsed.recordingDate.getMonth()).toBe(1); // 0-indexed, February
    expect(parsed.recordingDate.getDate()).toBe(1);
    expect(parsed.recordingDate.getHours()).toBe(10);
    expect(parsed.recordingDate.getMinutes()).toBe(15);
    expect(parsed.recordingDate.getSeconds()).toBe(30);
    expect(parsed.durationSeconds).toBe(1); // 1 record * 1s/record
  });

  it('decodes an 8-bit signed channel via the reserved="#1" marker (gain + offset: digMin -128 is not centered on physMin -1)', () => {
    const buf = buildWmedfFile({
      durDataRecords: 1,
      signals: [{ label: 'Signed8', dimension: 'x', physMin: -1, physMax: 1, digMin: -128, digMax: 127, sampleCnt: 1, reserved: '#1' }],
      numDataRecords: 1,
      sampleValues: { Signed8: [-64] },
    });
    const parsed = parseWmedfBuffer(buf);
    // gain = 2/255, offset = physMin - digMin*gain = -1 - (-128*2/255) = 1/255
    const data = parsed.signalData.get('Signed8');
    expect(data).toBeDefined();
    expect(data![0]).toBeCloseTo(-0.498039, 5);
  });

  it('decodes an 8-bit unsigned channel when digital_minimum is non-negative', () => {
    const buf = buildWmedfFile({
      durDataRecords: 1,
      signals: [{ label: 'Unsigned8', dimension: 'x', physMin: 0, physMax: 100, digMin: 0, digMax: 255, sampleCnt: 1, reserved: '#1' }],
      numDataRecords: 1,
      sampleValues: { Unsigned8: [200] },
    });
    const parsed = parseWmedfBuffer(buf);
    const gain = 100 / 255;
    const data = parsed.signalData.get('Unsigned8');
    expect(data![0]).toBeCloseTo(200 * gain, 5);
  });

  it('decodes a 16-bit little-endian channel (blank reserved field, gain + offset: standard int16 digMin -32768 is not centered on physMin -10)', () => {
    const buf = buildWmedfFile({
      durDataRecords: 1,
      signals: [{ label: 'Wide16', dimension: 'x', physMin: -10, physMax: 10, digMin: -32768, digMax: 32767, sampleCnt: 1, reserved: '' }],
      numDataRecords: 1,
      sampleValues: { Wide16: [-1000] },
    });
    const parsed = parseWmedfBuffer(buf);
    // gain = 20/65535, offset = -10 - (-32768*20/65535)
    const data = parsed.signalData.get('Wide16');
    expect(data![0]).toBeCloseTo(-0.305028, 5);
  });

  it('applies a nonzero calibration offset (SHOULD-FIX a): physical = raw*gain + (physicalMin - digitalMin*gain)', () => {
    const buf = buildWmedfFile({
      durDataRecords: 1,
      signals: [{ label: 'Offset16', dimension: 'x', physMin: 0, physMax: 100, digMin: -1000, digMax: 1000, sampleCnt: 1, reserved: '' }],
      numDataRecords: 1,
      sampleValues: { Offset16: [0] },
    });
    const parsed = parseWmedfBuffer(buf);
    // gain = 100/2000 = 0.05, offset = 0 - (-1000*0.05) = 50. raw 0 -> 0*0.05+50 = 50, not 0.
    const data = parsed.signalData.get('Offset16');
    expect(data![0]).toBeCloseTo(50, 5);
  });

  it('applies exact gain scaling: (physMax-physMin)/(digMax-digMin) * raw', () => {
    const buf = buildWmedfFile({
      durDataRecords: 1,
      signals: [{ label: 'Gain', dimension: 'x', physMin: 0, physMax: 10, digMin: 0, digMax: 1000, sampleCnt: 1, reserved: '' }],
      numDataRecords: 1,
      sampleValues: { Gain: [500] },
    });
    const parsed = parseWmedfBuffer(buf);
    // gain = 10/1000 = 0.01, raw 500 -> 5 exactly
    expect(parsed.signalData.get('Gain')![0]).toBeCloseTo(5, 6);
  });

  it('recomputes num_data_records from actual file size on a truncated buffer', () => {
    const signals: SignalSpec[] = [{ label: 'RespFlow', dimension: 'l/min', physMin: -10, physMax: 10, digMin: -1000, digMax: 1000, sampleCnt: 2, reserved: '' }];
    const full = buildWmedfFile({
      durDataRecords: 1,
      signals,
      numDataRecords: 3,
      sampleValues: { RespFlow: [100, 200, 300, 400, 500, 600] },
    });
    // bytesPerRecord = 2 bytes * 2 samples = 4; drop the last 3 bytes so only
    // 2 complete records remain (8 of the 12 data bytes + 1 partial byte).
    const truncated = full.slice(0, full.byteLength - 3);
    const parsed = parseWmedfBuffer(truncated);
    expect(parsed.durationSeconds).toBe(2); // 2 complete records recovered, not 3
    const data = parsed.signalData.get('RespFlow');
    expect(data!.length).toBe(4); // sampleCnt(2) * 2 records
    expect(Array.from(data!)).toEqual([1, 2, 3, 4]); // gain = 20/2000 = 0.01
  });

  it('throws on a garbage/blank duration_of_data_record header field', () => {
    const buf = buildWmedfFile({
      durDataRecords: NaN, // writes "NaN" into the 8-byte ASCII field — unparseable as a duration
      signals: [{ label: 'RespFlow', dimension: 'l/min', physMin: -100, physMax: 100, digMin: -100, digMax: 100, sampleCnt: 2, reserved: '' }],
      numDataRecords: 1,
      sampleValues: { RespFlow: [10, 20] },
    });
    expect(() => parseWmedfBuffer(buf)).toThrow('Invalid WMEDF header: bad duration_of_data_record');
  });

  it('rejects a header-declared sample_cnt above the allocation sanity cap (crafted-header DoS guard, review 4987728642 item 4)', () => {
    const buf = buildWmedfFile({
      durDataRecords: 1,
      signals: [{ label: 'RespFlow', dimension: 'l/min', physMin: -100, physMax: 100, digMin: -100, digMax: 100, sampleCnt: 200_000, reserved: '' }],
      numDataRecords: 1,
      sampleValues: { RespFlow: [] },
    });
    expect(() => parseWmedfBuffer(buf)).toThrow(/bad sample_cnt/);
  });

  it('rejects a negative header-declared sample_cnt', () => {
    // numDataRecords: 0 so buildWmedfData's (negative) bytesPerRecord never
    // reaches new ArrayBuffer() with a negative length — the parser's own
    // sample_cnt validation must fire on the header alone, before any data
    // decoding is attempted.
    const buf = buildWmedfFile({
      durDataRecords: 1,
      signals: [{ label: 'RespFlow', dimension: 'l/min', physMin: -100, physMax: 100, digMin: -100, digMax: 100, sampleCnt: -1, reserved: '' }],
      numDataRecords: 0,
      sampleValues: {},
    });
    expect(() => parseWmedfBuffer(buf)).toThrow(/bad sample_cnt/);
  });

  it('decodes only the neededLabels signal but still reports every signal in signalMeta', () => {
    const signals: SignalSpec[] = [
      { label: 'RespFlow', dimension: 'l/min', physMin: -100, physMax: 100, digMin: -100, digMax: 100, sampleCnt: 1, reserved: '' },
      { label: 'Pressure', dimension: 'hpa', physMin: 0, physMax: 20, digMin: 0, digMax: 2000, sampleCnt: 1, reserved: '' },
    ];
    const buf = buildWmedfFile({
      durDataRecords: 1,
      signals,
      numDataRecords: 1,
      sampleValues: { RespFlow: [10], Pressure: [500] },
    });
    const parsed = parseWmedfBuffer(buf, new Set(['RespFlow']));
    expect(parsed.signalData.has('RespFlow')).toBe(true);
    expect(parsed.signalData.has('Pressure')).toBe(false); // skipped: not in neededLabels
    // signalMeta always covers every signal header, regardless of neededLabels.
    expect(parsed.signalMeta.has('RespFlow')).toBe(true);
    expect(parsed.signalMeta.has('Pressure')).toBe(true);
  });
});

// ── parseLowensteinConfig ────────────────────────────────────

describe('parseLowensteinConfig', () => {
  it('recognises devid 0x92 as Prisma SMART', () => {
    const device = parseLowensteinConfig({ devid: '0x92', dev: { sn: '0x1a2b3c', fwversion: '2.1' } });
    expect(device.model).toBe('prisma SMART');
    expect(device.untestedModel).toBe(false);
    expect(device.firmwareVersion).toBe('2.1');
  });

  it('recognises devid 0x91 as Prisma SOFT but flags it untested (format-identical, no real card validated)', () => {
    const device = parseLowensteinConfig({ devid: '0x91', dev: { sn: '0x1a2b3c', fwversion: '2.1' } });
    expect(device.model).toBe('prisma SOFT');
    expect(device.untestedModel).toBe(true);
  });

  it('flags an unrecognised devid as an untested model instead of guessing', () => {
    const device = parseLowensteinConfig({ devid: '0x99', dev: { sn: '0x1', fwversion: 'x' } });
    expect(device.model).toBe('Prisma (untested model)');
    expect(device.untestedModel).toBe(true);
  });

  it('normalises a numeric devid (JSON number 146 = 0x92) to Prisma SMART', () => {
    const device = parseLowensteinConfig({ devid: 146, dev: { sn: '0x1a2b3c', fwversion: '2.1' } });
    expect(device.model).toBe('prisma SMART');
    expect(device.untestedModel).toBe(false);
  });
});

// ── parseLowensteinFiles — event pairing + settings ──────────

function makeSession(sid: string, opts: { deviceEvents?: { paramId: number; newValue: number }[]; respEvents?: { id: number; endTime: number; duration: number }[] }) {
  const signalBuf = buildWmedfFile({
    // 60s session (not 1s): SHOULD-FIX d drops any event onset beyond
    // sessionDurationSeconds, and several event-pairing tests use onsets
    // well past 1s.
    durDataRecords: 60,
    signals: [{ label: 'RespFlow', dimension: 'l/min', physMin: -100, physMax: 100, digMin: -100, digMax: 100, sampleCnt: 2, reserved: '' }],
    numDataRecords: 1,
    sampleValues: { RespFlow: [10, 20] },
  });
  const files: { buffer: ArrayBuffer; path: string }[] = [
    { buffer: signalBuf, path: `signal_${sid}.wmedf` },
  ];
  if (opts.deviceEvents || opts.respEvents) {
    const xml = buildEventXml(opts.deviceEvents ?? [], opts.respEvents ?? []);
    files.push({ buffer: new TextEncoder().encode(xml).buffer, path: `event_${sid}.xml` });
  }
  return files;
}

// ── unit conversions (panel blockers on #636) ────────────────
// Pressure feeds computeSettingsMetrics / therapy-pressure display and flow is
// the sole input to Glasgow/WAT/NED, so a sign/unit/factor bug in either
// conversion silently corrupts clinical output for every real card. Real
// Prisma cards declare Pressure in hPa, hence the dedicated coverage.

describe('parseLowensteinFiles — unit conversions', () => {
  function makeSignalOnly(sid: string, signals: SignalSpec[], sampleValues: Record<string, number[]>) {
    const buf = buildWmedfFile({ durDataRecords: 1, signals, numDataRecords: 1, sampleValues });
    return [{ buffer: buf, path: `signal_${sid}.wmedf` }];
  }

  it('keeps hPa pressure as the device displays it', () => {
    const { sessions } = parseLowensteinFiles(
      makeSignalOnly('PRES01', [
        { label: 'RespFlow', dimension: 'l/min', physMin: -100, physMax: 100, digMin: -100, digMax: 100, sampleCnt: 2, reserved: '' },
        { label: 'Pressure', dimension: 'hPa', physMin: 0, physMax: 20, digMin: 0, digMax: 20, sampleCnt: 2, reserved: '' },
      ], { RespFlow: [10, 20], Pressure: [5, 10] })
    );
    expect(sessions).toHaveLength(1);
    const p = sessions[0]!.pressureData!;
    expect(p[0]).toBeCloseTo(5, 4);
    expect(p[1]).toBeCloseTo(10, 4);
  });

  it('keeps mbar pressure unchanged', () => {
    const { sessions } = parseLowensteinFiles(
      makeSignalOnly('MBAR01', [
        { label: 'RespFlow', dimension: 'l/min', physMin: -100, physMax: 100, digMin: -100, digMax: 100, sampleCnt: 2, reserved: '' },
        { label: 'Pressure', dimension: 'mbar', physMin: 0, physMax: 20, digMin: 0, digMax: 20, sampleCnt: 2, reserved: '' },
      ], { RespFlow: [10, 20], Pressure: [5, 10] })
    );
    const p = sessions[0]!.pressureData!;
    expect(p[0]).toBeCloseTo(5, 4);
    expect(p[1]).toBeCloseTo(10, 4);
  });

  it('converts l/s flow to l/min (x60) before it reaches the engines', () => {
    const { sessions } = parseLowensteinFiles(
      makeSignalOnly('FLOW01', [
        { label: 'RespFlow', dimension: 'l/s', physMin: -10, physMax: 10, digMin: -10, digMax: 10, sampleCnt: 2, reserved: '' },
      ], { RespFlow: [1, 2] })
    );
    expect(sessions).toHaveLength(1);
    const f = sessions[0]!.flowData;
    expect(f[0]).toBeCloseTo(60, 4);
    expect(f[1]).toBeCloseTo(120, 4);
  });

  it('passes through l/min flow and cmH2O pressure unchanged', () => {
    const { sessions } = parseLowensteinFiles(
      makeSignalOnly('PASS01', [
        { label: 'RespFlow', dimension: 'l/min', physMin: -100, physMax: 100, digMin: -100, digMax: 100, sampleCnt: 2, reserved: '' },
        { label: 'Pressure', dimension: 'cmH2O', physMin: 0, physMax: 20, digMin: 0, digMax: 20, sampleCnt: 2, reserved: '' },
      ], { RespFlow: [10, 20], Pressure: [5, 10] })
    );
    const s = sessions[0]!;
    expect(s.flowData[0]).toBeCloseTo(10, 4);
    expect(s.flowData[1]).toBeCloseTo(20, 4);
    expect(s.pressureData![0]).toBeCloseTo(5, 4);
    expect(s.pressureData![1]).toBeCloseTo(10, 4);
  });

  it('rejects an unrecognized pressure dimension instead of passing it through unconverted (SHOULD-FIX b)', () => {
    const { sessions, warnings } = parseLowensteinFiles(
      makeSignalOnly('BADPRES', [
        { label: 'RespFlow', dimension: 'l/min', physMin: -100, physMax: 100, digMin: -100, digMax: 100, sampleCnt: 2, reserved: '' },
        { label: 'Pressure', dimension: 'Pa', physMin: 0, physMax: 20, digMin: 0, digMax: 20, sampleCnt: 2, reserved: '' },
      ], { RespFlow: [10, 20], Pressure: [5, 10] })
    );
    // Flow is fine, so the session survives — but pressure is dropped, not
    // silently passed through as a wrong-scale number.
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.pressureData).toBeNull();
    expect(warnings.some((w) => w.toLowerCase().includes('badpres') && w.includes('unsupported pressure dimension'))).toBe(true);
  });

  it('rejects an unrecognized flow dimension by skipping the whole session (SHOULD-FIX b)', () => {
    const { sessions, warnings } = parseLowensteinFiles(
      makeSignalOnly('BADFLOW', [
        { label: 'RespFlow', dimension: 'ml/s', physMin: -100, physMax: 100, digMin: -100, digMax: 100, sampleCnt: 2, reserved: '' },
      ], { RespFlow: [10, 20] })
    );
    expect(sessions).toHaveLength(0);
    expect(warnings.some((w) => w.toLowerCase().includes('badflow') && w.includes('unsupported flow dimension'))).toBe(true);
  });

  it('excludes pressure and warns when flow is not a whole multiple of pressure per record (BLOCKING 3, review item 3)', () => {
    const { sessions, warnings } = parseLowensteinFiles(
      makeSignalOnly('MISMATCH1', [
        { label: 'RespFlow', dimension: 'l/min', physMin: -100, physMax: 100, digMin: -100, digMax: 100, sampleCnt: 3, reserved: '' },
        { label: 'Pressure', dimension: 'hPa', physMin: 0, physMax: 20, digMin: 0, digMax: 20, sampleCnt: 2, reserved: '' },
      ], { RespFlow: [10, 20, 30], Pressure: [5, 10] })
    );
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.pressureData).toBeNull();
    expect(sessions[0]!.flowData).toHaveLength(3); // flow itself is unaffected
    expect(
      warnings.some(
        (w) => w.toLowerCase().includes('mismatch1') && w.includes('3') && w.includes('2') && w.includes('does not match')
      )
    ).toBe(true);
  });

  it('holds 5 Hz pressure on 10 Hz flow, record by record, as a Prisma Line card records them (#2201)', () => {
    const buf = buildWmedfFile({
      durDataRecords: 1,
      signals: [
        { label: 'RespFlow', dimension: 'l/min', physMin: -100, physMax: 100, digMin: -100, digMax: 100, sampleCnt: 4, reserved: '' },
        { label: 'Pressure', dimension: 'hPa', physMin: 0, physMax: 20, digMin: 0, digMax: 20, sampleCnt: 2, reserved: '' },
      ],
      numDataRecords: 2,
      sampleValues: { RespFlow: [10, 20, 30, 40, 50, 60, 70, 80], Pressure: [5, 6, 7, 8] },
    });
    const { sessions, warnings } = parseLowensteinFiles([{ buffer: buf, path: 'signal_HALF01.wmedf' }]);
    expect(sessions).toHaveLength(1);
    expect(Array.from(sessions[0]!.pressureData!)).toEqual([5, 5, 6, 6, 7, 7, 8, 8]);
    expect(sessions[0]!.flowData).toHaveLength(8);
    expect(warnings.filter((w) => w.includes('pressure'))).toEqual([]);
  });
});

describe('parseLowensteinFiles — event pairing and onset conversion', () => {
  it('pairs event_<SID>.xml with signal_<SID>.wmedf and converts EndTime/Duration to seconds', () => {
    const files = makeSession('ABC123', {
      respEvents: [{ id: 101, endTime: 100, duration: 50 }], // native 100ms ticks: 10s end, 5s duration
    });
    const { sessions } = parseLowensteinFiles(files);
    expect(sessions).toHaveLength(1);
    const evt = sessions[0]!.machineEvents!.find((e) => e.type === 'OSA');
    expect(evt).toBeDefined();
    expect(evt!.durationSec).toBeCloseTo(5, 5);
    expect(evt!.onsetSec).toBeCloseTo(5, 5); // endTimeSec(10) - durationSec(5)
  });

  it('drops event codes with no mapping in the shared ParsedMachineEvent union', () => {
    const files = makeSession('DEF456', {
      respEvents: [{ id: 131, endTime: 100, duration: 50 }], // snore — intentionally unmapped
    });
    const { sessions } = parseLowensteinFiles(files);
    expect(sessions[0]!.machineEvents).toEqual([]);
  });

  it('never labels codes 103/105/106 OSA — device does not classify them obstructive/central (BLOCKING 1, review item 1)', () => {
    const files = makeSession('UNCLASS1', {
      respEvents: [
        { id: 103, endTime: 100, duration: 50 },
        { id: 105, endTime: 200, duration: 50 },
        { id: 106, endTime: 300, duration: 50 },
        { id: 101, endTime: 400, duration: 50 }, // a real OSA, for contrast
      ],
    });
    const { sessions, warnings } = parseLowensteinFiles(files);
    const events = sessions[0]!.machineEvents!;
    expect(events.some((e) => e.type === 'OSA')).toBe(true); // the real 101 event
    expect(events).toHaveLength(1); // 103/105/106 never appear as any typed event
    expect(warnings.some((w) => w.toLowerCase().includes('unclass1') && w.includes('3') && w.includes('103/105/106'))).toBe(true);
  });

  it('counts CSR (code 181) in warnings without inventing a new event type (SHOULD-FIX e)', () => {
    const files = makeSession('CSR01', {
      respEvents: [
        { id: 181, endTime: 100, duration: 50 },
        { id: 181, endTime: 200, duration: 50 },
      ],
    });
    const { sessions, warnings } = parseLowensteinFiles(files);
    expect(sessions[0]!.machineEvents).toEqual([]);
    expect(warnings.some((w) => w.toLowerCase().includes('csr01') && w.includes('2') && w.includes('Cheyne-Stokes'))).toBe(true);
  });

  it('drops (does not clamp to the end) an event whose onset falls beyond the session duration (SHOULD-FIX d)', () => {
    // makeSession's signal has durDataRecords 60, numDataRecords 1 -> a 60s session.
    const files = makeSession('CLAMP01', {
      respEvents: [
        { id: 101, endTime: 1000, duration: 50 }, // onset 95s, far beyond the 60s session
      ],
    });
    const { sessions, warnings } = parseLowensteinFiles(files);
    expect(sessions[0]!.machineEvents).toEqual([]);
    expect(warnings.some((w) => w.toLowerCase().includes('clamp01') && w.includes('onset beyond session duration'))).toBe(true);
  });

  it('extracts CPAP settings honestly (settingsSource: extracted)', () => {
    const files = makeSession('CPAP01', {
      deviceEvents: [
        { paramId: 6, newValue: 1 }, // mode = CPAP
        { paramId: 9, newValue: 800 }, // pressure min, /100 = 8.00
      ],
    });
    const { settings } = parseLowensteinFiles(files);
    const key = Object.keys(settings)[0]!;
    const s = settings[key]!;
    expect(s.settingsSource).toBe('extracted');
    expect(s.papMode).toBe('CPAP');
    // 800/100 = 8.00 hPa, kept as the device displays it.
    expect(s.epap).toBeCloseTo(8, 5);
    expect(s.ipap).toBeCloseTo(8, 5);
  });

  it('extracts APAP settings honestly, carrying both pressure min and max', () => {
    const files = makeSession('APAP01', {
      deviceEvents: [
        { paramId: 6, newValue: 2 }, // mode = APAP
        { paramId: 9, newValue: 800 }, // min, 8.00
        { paramId: 10, newValue: 1400 }, // max, 14.00
      ],
    });
    const { settings } = parseLowensteinFiles(files);
    const key = Object.keys(settings)[0]!;
    const s = settings[key]!;
    expect(s.settingsSource).toBe('extracted');
    expect(s.papMode).toBe('APAP');
    expect(s.epap).toBeCloseTo(8, 5);
    expect(s.ipap).toBeCloseTo(14, 5);
  });

  it('never fabricates a 0 cmH2O pressure when the mode is known but param 9 is absent (#636 review)', () => {
    // The trusted-zero shape from #1036: mode present, pressure params absent.
    // pressureMin ?? 0 with settingsSource 'extracted' would present a
    // fabricated 0 cmH2O as a read value.
    const files = makeSession('NOPRESS', {
      deviceEvents: [
        { paramId: 6, newValue: 1 }, // mode = CPAP, but no pressure at all
      ],
    });
    const { settings } = parseLowensteinFiles(files);
    const key = Object.keys(settings)[0]!;
    const s = settings[key]!;
    expect(s.settingsSource).toBe('unavailable');
    expect(s.epap).toBe(0);
    expect(s.ipap).toBe(0);
  });

  it('refuses to collapse an APAP range to its min when param 10 is absent (#636 review)', () => {
    const files = makeSession('NOMAX', {
      deviceEvents: [
        { paramId: 6, newValue: 2 }, // mode = APAP
        { paramId: 9, newValue: 800 }, // min present, max absent
      ],
    });
    const { settings } = parseLowensteinFiles(files);
    const key = Object.keys(settings)[0]!;
    const s = settings[key]!;
    // Presenting min==max for an auto-titrating mode is the collapsed-range
    // shape #1036 exists to prevent.
    expect(s.settingsSource).toBe('unavailable');
  });

  it('never fabricates settings for an unrecognised/absent mode code (honesty gate)', () => {
    const files = makeSession('UNK01', {
      deviceEvents: [
        { paramId: 9, newValue: 800 }, // pressure present, but no mode param at all
      ],
    });
    const { settings } = parseLowensteinFiles(files);
    const key = Object.keys(settings)[0]!;
    const s = settings[key]!;
    expect(s.settingsSource).toBe('unavailable');
    expect(s.papMode).toBe('Unknown');
    expect(s.epap).toBe(0);
    expect(s.ipap).toBe(0);
  });
});

describe('parseLowensteinFiles — session assembly', () => {
  it('produces a waveform-only session (with a warning) when no event file matches the SID', () => {
    const files = makeSession('NOEVT', {});
    const { sessions, settings, warnings } = parseLowensteinFiles(files);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.machineEvents).toBeUndefined();
    expect(Object.keys(settings)).toHaveLength(0);
    expect(warnings.some((w) => w.includes('waveform-only'))).toBe(true);
  });

  it('isolates a corrupt session so one bad file does not sink the whole import', () => {
    const goodFiles = makeSession('GOOD01', {
      deviceEvents: [{ paramId: 6, newValue: 1 }, { paramId: 9, newValue: 800 }],
    });
    const badFiles: { buffer: ArrayBuffer; path: string }[] = [
      { buffer: new ArrayBuffer(4), path: 'signal_BAD01.wmedf' }, // far too short to be a valid WMEDF header
    ];
    const { sessions, warnings } = parseLowensteinFiles([...goodFiles, ...badFiles]);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.filePath).toContain('GOOD01');
    // SID keys are matched case-insensitively internally, so match loosely here too.
    expect(warnings.some((w) => w.toLowerCase().includes('bad01') && w.includes('failed to parse'))).toBe(true);
  });

  it('surfaces a garbage duration_of_data_record as a warning, not a fatal error, leaving sessions empty', () => {
    const badSignal = buildWmedfFile({
      durDataRecords: NaN,
      signals: [{ label: 'RespFlow', dimension: 'l/min', physMin: -100, physMax: 100, digMin: -100, digMax: 100, sampleCnt: 2, reserved: '' }],
      numDataRecords: 1,
      sampleValues: { RespFlow: [10, 20] },
    });
    const { sessions, warnings } = parseLowensteinFiles([{ buffer: badSignal, path: 'signal_BADDUR.wmedf' }]);
    expect(sessions).toHaveLength(0);
    expect(warnings.some((w) => w.toLowerCase().includes('baddur') && w.includes('failed to parse'))).toBe(true);
  });
});

describe('parseLowensteinFiles — same-night settings resolution (longest session wins)', () => {
  it('keeps the longer main-sleep session\'s settings over a shorter nap, regardless of file order', () => {
    const signalSpec: SignalSpec = { label: 'RespFlow', dimension: 'l/min', physMin: -100, physMax: 100, digMin: -100, digMax: 100, sampleCnt: 1, reserved: '' };

    // Main sleep session: long (100 records), processed FIRST in file order.
    const mainSignal = buildWmedfFile({
      datetime: '01.02.2622.00.00', // post-noon, same calendar date as the nap below
      durDataRecords: 1,
      signals: [signalSpec],
      numDataRecords: 100,
      sampleValues: { RespFlow: Array(100).fill(10) },
    });
    const mainXml = buildEventXml([{ paramId: 6, newValue: 1 }, { paramId: 9, newValue: 1000 }], []); // CPAP, 10.00 cmH2O

    // Nap: short (2 records), processed SECOND — must NOT overwrite main's settings.
    const napSignal = buildWmedfFile({
      datetime: '01.02.2614.00.00', // post-noon, same calendar date
      durDataRecords: 1,
      signals: [signalSpec],
      numDataRecords: 2,
      sampleValues: { RespFlow: [10, 10] },
    });
    const napXml = buildEventXml([{ paramId: 6, newValue: 1 }, { paramId: 9, newValue: 600 }], []); // CPAP, 6.00 cmH2O

    const files = [
      { buffer: mainSignal, path: 'signal_MAIN.wmedf' },
      { buffer: new TextEncoder().encode(mainXml).buffer, path: 'event_MAIN.xml' },
      { buffer: napSignal, path: 'signal_NAP.wmedf' },
      { buffer: new TextEncoder().encode(napXml).buffer, path: 'event_NAP.xml' },
    ];

    const { sessions, settings } = parseLowensteinFiles(files);
    expect(sessions).toHaveLength(2);
    expect(Object.keys(settings)).toHaveLength(1); // both sessions land on the same night
    const key = Object.keys(settings)[0]!;
    expect(settings[key]!.epap).toBeCloseTo(10, 4); // main session's pressure, not the nap's 6
  });
});

// ── extractAttr — word-boundary anchoring (SHOULD-FIX f) ─────

describe('extractAttr', () => {
  it('does not let a lookup for "Time" match inside "EndTime"', () => {
    const tag = '<RespEvent RespEventID="101" EndTime="100" Duration="50"/>';
    expect(extractAttr(tag, 'Time')).toBeNull();
  });

  it('still matches "EndTime" itself', () => {
    const tag = '<RespEvent RespEventID="101" EndTime="100" Duration="50"/>';
    expect(extractAttr(tag, 'EndTime')).toBe('100');
  });

  it('matches an attribute at the very start of the tag', () => {
    const tag = 'DeviceEventID="0" ParameterID="9" NewValue="800"';
    expect(extractAttr(tag, 'DeviceEventID')).toBe('0');
  });

  it('escapes regex metacharacters in name: "a.b" does not match a different attribute "axb"', () => {
    const tag = '<Tag axb="1"/>';
    expect(extractAttr(tag, 'a.b')).toBeNull();
  });
});

// ── lowensteinSessionNightDate ───────────────────────────────

describe('lowensteinSessionNightDate', () => {
  it('assigns a pre-noon session to the previous calendar date', () => {
    expect(lowensteinSessionNightDate(new Date(2026, 0, 15, 6, 0, 0))).toBe('2026-01-14');
  });

  it('assigns a post-noon session to the current calendar date', () => {
    expect(lowensteinSessionNightDate(new Date(2026, 0, 15, 22, 0, 0))).toBe('2026-01-15');
  });
});

// ── device-detector — Löwenstein recognition ─────────────────

describe('detectDeviceType — Löwenstein Prisma Smart/Soft', () => {
  it('recognises config.pscfg as the Löwenstein marker', () => {
    const files = [{ name: 'config.pscfg', path: 'config.pscfg', size: 500 }];
    const result = detectDeviceType(files);
    expect(result.deviceType).toBe('lowenstein');
    expect(result.deviceLabel).toBe('Löwenstein Prisma');
  });

  it('recognises any *.wmedf file as the Löwenstein marker', () => {
    const files = [{ name: 'signal_ABC.wmedf', path: '0040154021/20260101/0001/signal_ABC.wmedf', size: 5000 }];
    const result = detectDeviceType(files);
    expect(result.deviceType).toBe('lowenstein');
  });

  it('recognises Prisma Line files (config.pcfg/therapy.pdat) as Löwenstein (beta)', () => {
    const files = [
      { name: 'config.pcfg', path: 'config.pcfg', size: 500 },
      { name: 'therapy.pdat', path: 'therapy.pdat', size: 5000 },
    ];
    const result = detectDeviceType(files);
    expect(result.deviceType).toBe('lowenstein');
  });

  it('returns unknown for unrelated file structures', () => {
    const files = [{ name: 'notes.txt', path: 'notes.txt', size: 10 }];
    const result = detectDeviceType(files);
    expect(result.deviceType).toBe('unknown');
  });
});
