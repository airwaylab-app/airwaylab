import { describe, it, expect } from 'vitest';
import { parseWeinmannFiles, weinmannSessionNightDate, WEINMANN_FLOW_HZ } from '@/lib/parsers/weinmann-parser';
import { computeNED } from '@/lib/analyzers/ned-engine';

// ============================================================
// Synthetic WM_DATA.TDF fixtures, built strictly from the documented byte
// layout in lib/parsers/weinmann-parser.ts's header comment (itself sourced
// from OSCAR's GPL-3 weinmann_loader.cpp, commit
// d16e40388d7b4dcbfc97afef85df43c520a03ccb) — NEVER from this parser's own
// output. All fixtures are synthetic, no real card data.
//
// Fixed layout used throughout this file:
//   index text            @ 0
//   day-compliance record @ 300 (214 bytes, one record)
//   flow bytes            @ 600
//   pressure bytes        @ 700
//   event records         @ 800 (6 bytes each)
// DayComplianceOffset=300, TID_Flow_Offset=600, TID_P_Offset=700,
// TID_Events_Offset=800, DayComplianceCount=1 -> recordCount = min(
//   floor((600-300)/214)=1, 1, 60) = 1.
// ============================================================

const DAY_COMP_OFFSET = 300;
const FLOW_OFFSET = 600;
const PRESS_OFFSET = 700;
const EVENTS_OFFSET = 800;

interface EventSpec {
  code: string; // single char
  hh: number;
  mm: number;
  ss: number;
  value: number; // u16LE raw, duration = value/10 sec
}

interface RecordSpec {
  yearByte0: number; // e.g. 20
  yearByte1: number; // e.g. 26  -> year = byte0*100+byte1
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  flowBytes: number[];
  events: EventSpec[];
}

function buildIndexText(dayCompCount = 1): string {
  return (
    `<param name="DayComplianceOffset" val="${DAY_COMP_OFFSET}"/>` +
    `<param name="TID_Flow_Offset" val="${FLOW_OFFSET}"/>` +
    `<param name="TID_P_Offset" val="${PRESS_OFFSET}"/>` +
    `<param name="TID_Events_Offset" val="${EVENTS_OFFSET}"/>` +
    `<param name="DayComplianceCount" val="${dayCompCount}"/>`
  );
}

function buildFixture(spec: RecordSpec, opts: { dayCompCount?: number; bufLen?: number } = {}): ArrayBuffer {
  const bufLen = opts.bufLen ?? 900;
  const buf = new Uint8Array(bufLen);
  const dv = new DataView(buf.buffer);

  const indexText = buildIndexText(opts.dayCompCount ?? 1);
  for (let i = 0; i < indexText.length; i++) buf[i] = indexText.charCodeAt(i);

  const rec = DAY_COMP_OFFSET;
  buf[rec + 0] = spec.yearByte0;
  buf[rec + 1] = spec.yearByte1;
  buf[rec + 2] = spec.month;
  buf[rec + 3] = spec.day;
  buf[rec + 4] = 0; // unused
  buf[rec + 5] = spec.hour;
  buf[rec + 6] = spec.minute;
  buf[rec + 7] = spec.second;

  dv.setUint32(rec + 0x08, 0, true); // flow_start (relative to FLOW_OFFSET)
  dv.setUint32(rec + 0x10, 0, true); // pressure_start
  dv.setUint32(rec + 0x18, 0, true); // events_start
  dv.setUint32(rec + 0x44, spec.flowBytes.length, true); // flow_length_bytes
  dv.setUint32(rec + 0x4c, 0, true); // pressure_length_bytes (unused by this parser)
  dv.setUint32(rec + 0x54, spec.events.length, true); // event_record_count

  for (let i = 0; i < spec.flowBytes.length; i++) buf[FLOW_OFFSET + i] = spec.flowBytes[i]!;

  for (let i = 0; i < spec.events.length; i++) {
    const eo = EVENTS_OFFSET + i * 6;
    const e = spec.events[i]!;
    buf[eo] = e.code.charCodeAt(0);
    buf[eo + 1] = e.hh;
    buf[eo + 2] = e.mm;
    buf[eo + 3] = e.ss;
    dv.setUint16(eo + 4, e.value, true);
  }

  return buf.buffer;
}

const BASE_RECORD: RecordSpec = {
  yearByte0: 20,
  yearByte1: 26,
  month: 9,
  day: 29,
  hour: 22,
  minute: 0,
  second: 0,
  // mean = (100+110+120+130+140)/5 = 120 -> centered [-20,-10,0,10,20]
  flowBytes: [100, 110, 120, 130, 140],
  events: [
    // OSA event ending 10s into the session (22:00:10), duration 10.0s
    // (rawVal=100 -> value/10 = 10). onsetSec = max(0, 10-10) = 0.
    { code: '@', hh: 22, mm: 0, ss: 10, value: 100 },
  ],
};

describe('parseWeinmannFiles — known-answer fixture (sign, gain, units)', () => {
  it('centers flow by subtracting the session mean, decodes the OSA event, reports device identity', () => {
    const buffer = buildFixture(BASE_RECORD);
    const result = parseWeinmannFiles([{ buffer, path: 'SDCARD/WM_DATA.TDF' }]);

    expect(result.warnings.filter((w) => !w.includes('generic'))).toEqual([]);
    expect(result.sessions).toHaveLength(1);

    const session = result.sessions[0]!;
    expect(session.deviceType).toBe('weinmann');
    expect(session.samplingRate).toBe(WEINMANN_FLOW_HZ);
    expect(session.pressureData).toBeNull();
    // duration = flow_length_bytes / 5 Hz = 5 / 5 = 1 second.
    expect(session.durationSeconds).toBe(1);

    // Known-answer: raw bytes [100,110,120,130,140], mean 120 (units: raw
    // device counts, gain is implicit 1 count/byte pre-centering) ->
    // centered values are exactly [-20,-10,0,10,20]. Sign: values below the
    // mean are negative, above are positive.
    expect(Array.from(session.flowData)).toEqual([-20, -10, 0, 10, 20]);

    // Local-time construction from the raw byte fields, independent of TZ.
    expect(session.recordingDate.getFullYear()).toBe(2026);
    expect(session.recordingDate.getMonth()).toBe(8); // 0-indexed September
    expect(session.recordingDate.getDate()).toBe(29);
    expect(session.recordingDate.getHours()).toBe(22);
    expect(session.recordingDate.getMinutes()).toBe(0);
    expect(session.recordingDate.getSeconds()).toBe(0);

    expect(session.machineEvents).toEqual([{ type: 'OSA', onsetSec: 0, durationSec: 10 }]);

    expect(result.device.serial).toBe('Unknown');
    expect(result.device.untestedModel).toBe(true);
    expect(result.device.model).toBe('Weinmann SOMNOsoft/SOMNObalance');
  });

  it('is stable regardless of the runner TZ (local-field construction, not epoch math)', () => {
    const buffer = buildFixture(BASE_RECORD);
    const result = parseWeinmannFiles([{ buffer, path: 'WM_DATA.TDF' }]);
    const session = result.sessions[0]!;
    // These are local-calendar getters, so they must equal the raw decoded
    // fields (2026-09-29 22:00:00) no matter which TZ the suite runs under.
    expect([
      session.recordingDate.getFullYear(),
      session.recordingDate.getMonth(),
      session.recordingDate.getDate(),
      session.recordingDate.getHours(),
    ]).toEqual([2026, 8, 29, 22]);
  });
});

// 60 flow bytes -> sessionDurationSec = 60/5 = 12s, giving room for events
// timed a few seconds into the session without hitting the
// onsetSec > sessionDurationSec guard. Flow values themselves are not
// asserted in this describe block (that's the known-answer test above).
const LONGER_FLOW = new Array(60).fill(128);

describe('parseWeinmannFiles — event code handling', () => {
  it('counts a generic "A" apnea event but never types it as OSA/CSA', () => {
    const spec: RecordSpec = {
      ...BASE_RECORD,
      flowBytes: LONGER_FLOW,
      // ends at 5s, duration 2s (value 20/10) -> onset 3s, well inside the 12s session.
      events: [{ code: 'A', hh: 22, mm: 0, ss: 5, value: 20 }],
    };
    const buffer = buildFixture(spec);
    const result = parseWeinmannFiles([{ buffer, path: 'WM_DATA.TDF' }]);

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]!.machineEvents).toBeUndefined();
    expect(
      result.warnings.some((w) => w.includes('not classified as obstructive or central'))
    ).toBe(true);
    // Fix 3: the warning must plainly say these events are excluded from AHI,
    // not merely "counted but not classified" (misleading — they are dropped).
    expect(result.warnings.some((w) => w.includes('excluded from AHI'))).toBe(true);
  });

  it('decodes a hypopnea ("*") and flow-limitation ("F") event by type', () => {
    const spec: RecordSpec = {
      ...BASE_RECORD,
      flowBytes: LONGER_FLOW,
      events: [
        { code: '*', hh: 22, mm: 0, ss: 5, value: 30 },
        { code: 'F', hh: 22, mm: 0, ss: 8, value: 20 },
      ],
    };
    const buffer = buildFixture(spec, { bufLen: 900 });
    const result = parseWeinmannFiles([{ buffer, path: 'WM_DATA.TDF' }]);
    const types = result.sessions[0]!.machineEvents!.map((e) => e.type);
    expect(types.sort()).toEqual(['FL', 'HYP']);
  });
});

describe('parseWeinmannFiles — plausibility checks skip bad records, not fatal', () => {
  it('skips a record with an impossible month', () => {
    const spec: RecordSpec = { ...BASE_RECORD, month: 13 };
    const buffer = buildFixture(spec);
    const result = parseWeinmannFiles([{ buffer, path: 'WM_DATA.TDF' }]);
    expect(result.sessions).toEqual([]);
  });

  it('skips a record with a year before the plausible floor', () => {
    const spec: RecordSpec = { ...BASE_RECORD, yearByte0: 19, yearByte1: 99 }; // 1999
    const buffer = buildFixture(spec);
    const result = parseWeinmannFiles([{ buffer, path: 'WM_DATA.TDF' }]);
    expect(result.sessions).toEqual([]);
  });

  it('skips a record with an out-of-range hour', () => {
    const spec: RecordSpec = { ...BASE_RECORD, hour: 25 };
    const buffer = buildFixture(spec);
    const result = parseWeinmannFiles([{ buffer, path: 'WM_DATA.TDF' }]);
    expect(result.sessions).toEqual([]);
  });

  it('reports no usable sessions when every record is skipped', () => {
    const spec: RecordSpec = { ...BASE_RECORD, day: 0 };
    const buffer = buildFixture(spec);
    const result = parseWeinmannFiles([{ buffer, path: 'WM_DATA.TDF' }]);
    expect(result.warnings).toContain('No usable therapy sessions found in WM_DATA.TDF.');
  });
});

describe('parseWeinmannFiles — missing file / missing index fields', () => {
  it('returns empty with a warning when WM_DATA.TDF is absent', () => {
    const result = parseWeinmannFiles([{ buffer: new ArrayBuffer(10), path: 'SOMETHING_ELSE.BIN' }]);
    expect(result.sessions).toEqual([]);
    expect(result.warnings).toContain('WM_DATA.TDF not found — no Weinmann session data to parse.');
  });

  it('returns empty with a warning when the index is missing a required offset', () => {
    const buf = new Uint8Array(200);
    const text = '<param name="DayComplianceOffset" val="50"/>'; // no flow/press/events offsets
    for (let i = 0; i < text.length; i++) buf[i] = text.charCodeAt(i);
    const result = parseWeinmannFiles([{ buffer: buf.buffer, path: 'WM_DATA.TDF' }]);
    expect(result.sessions).toEqual([]);
    expect(result.warnings.some((w) => w.includes('missing required offset fields'))).toBe(true);
  });
});

describe('weinmannSessionNightDate — noon-cutoff bucketing', () => {
  it('keeps an evening session on its own calendar date', () => {
    const d = new Date(2026, 8, 29, 22, 0, 0); // Sep 29, 22:00
    expect(weinmannSessionNightDate(d)).toBe('2026-09-29');
  });

  it('rolls a pre-noon session back to the previous night', () => {
    const d = new Date(2026, 8, 30, 6, 0, 0); // Sep 30, 06:00 -> night of Sep 29
    expect(weinmannSessionNightDate(d)).toBe('2026-09-29');
  });

  it('keeps a post-noon session on its own date', () => {
    const d = new Date(2026, 8, 30, 13, 0, 0); // Sep 30, 13:00 -> stays Sep 30
    expect(weinmannSessionNightDate(d)).toBe('2026-09-30');
  });
});

// ---------------------------------------------------------------------------
// Fix-round fixtures (Opus review on PR #1082, 2026-09-29). Independently
// authored from the documented byte layout above — NOT copied from any
// reviewer scratch fixture or from the parser's own output. Supports an
// arbitrary number of day-compliance records so the same builder covers a
// single long recording (Fix 1) and many short ones (Fix 2).
// ---------------------------------------------------------------------------

interface MultiRecordSpec {
  /** [year_lo, year_hi, month, day, hour, minute, second] — plausibility-check-safe. */
  date: [number, number, number, number, number, number, number];
  flowBytes: number[];
}

function buildRecordsFixture(records: MultiRecordSpec[], opts: { dayCompCount?: number } = {}): ArrayBuffer {
  const n = records.length;
  const dayCompOffset = 300;
  const recordBytes = 214;
  const flowOffset = dayCompOffset + n * recordBytes;

  const flowStarts: number[] = [];
  let cursor = 0;
  for (const r of records) {
    flowStarts.push(cursor);
    cursor += r.flowBytes.length;
  }
  const flowTotal = cursor;
  const pressOffset = flowOffset + flowTotal;
  const eventsOffset = pressOffset + 8; // unused pressure pad, pl stays 0
  const bufLen = eventsOffset + 8; // unused events pad, er stays 0

  const buf = new Uint8Array(bufLen);
  const dv = new DataView(buf.buffer);

  let indexText =
    `<param name="DayComplianceOffset" val="${dayCompOffset}"/>` +
    `<param name="TID_Flow_Offset" val="${flowOffset}"/>` +
    `<param name="TID_P_Offset" val="${pressOffset}"/>` +
    `<param name="TID_Events_Offset" val="${eventsOffset}"/>`;
  if (opts.dayCompCount !== undefined) {
    indexText += `<param name="DayComplianceCount" val="${opts.dayCompCount}"/>`;
  }
  for (let i = 0; i < indexText.length; i++) buf[i] = indexText.charCodeAt(i);

  records.forEach((r, i) => {
    const rec = dayCompOffset + i * recordBytes;
    const [yLo, yHi, mo, d, h, mi, s] = r.date;
    buf[rec + 0] = yLo;
    buf[rec + 1] = yHi;
    buf[rec + 2] = mo;
    buf[rec + 3] = d;
    buf[rec + 4] = 0;
    buf[rec + 5] = h;
    buf[rec + 6] = mi;
    buf[rec + 7] = s;
    dv.setUint32(rec + 0x08, flowStarts[i]!, true); // flow_start (relative to TID_Flow_Offset)
    dv.setUint32(rec + 0x10, 0, true); // pressure_start
    dv.setUint32(rec + 0x18, 0, true); // events_start
    dv.setUint32(rec + 0x44, r.flowBytes.length, true); // flow_length
    dv.setUint32(rec + 0x4c, 0, true); // pressure_length
    dv.setUint32(rec + 0x54, 0, true); // event_count
    for (let k = 0; k < r.flowBytes.length; k++) {
      buf[flowOffset + flowStarts[i]! + k] = r.flowBytes[k]!;
    }
  });

  return buf.buffer;
}

/**
 * A synthetic ROUND (non-flow-limited) breathing waveform: a plain 4-second-
 * period sine at WEINMANN_FLOW_HZ, with a DC baseline that steps from
 * `dcBefore` to `dcAfter` at the midpoint of the sample range — modelling a
 * leak/pressure-change baseline shift mid-session. Round breathing is used
 * deliberately so a correctly-centered flow yields a WAT flScore near 100
 * (normal, not flow-limited); a flat-topped/clipped shape would score low
 * regardless of centering and wouldn't isolate the baseline-step regression.
 */
function buildStepBreathingFlow(totalSamples: number, dcBefore: number, dcAfter: number): number[] {
  const periodSamples = 4 * WEINMANN_FLOW_HZ; // 4 s breaths
  const amp = 25;
  const out: number[] = [];
  for (let k = 0; k < totalSamples; k++) {
    const dc = k < totalSamples / 2 ? dcBefore : dcAfter;
    const phase = (k % periodSamples) / periodSamples;
    const v = amp * Math.sin(2 * Math.PI * phase);
    out.push(Math.max(0, Math.min(255, Math.round(dc + v))));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Fix 1 (round 3): the rolling-MEAN baseline (flow-baseline.ts's
// rollingMeanBaseline) replaces a rolling-MEDIAN baseline that phase-locked
// onto the breath cycle whenever the breath period was near a whole number
// of seconds, roughly doubling the detected breath count on a 4s-period
// fixture (round 2's regression, caught by round-3 review). These fixtures
// and helpers are authored independently from the documented byte layout —
// none are copied from any external reference test.
// ---------------------------------------------------------------------------

/** Deterministic PRNG (mulberry32), seeded for reproducible variable-breathing fixtures. */
function mulberry32(seed: number): () => number {
  let s = seed;
  return () => {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A plain sine breathing waveform at a fixed period, constant DC. Returns raw bytes + the analytic true breath count. */
function buildPeriodicFlow(
  totalSamples: number,
  periodSamples: number,
  amp: number,
  dc: number
): { flowBytes: number[]; breathCount: number } {
  const out: number[] = [];
  for (let k = 0; k < totalSamples; k++) {
    const phase = (k % periodSamples) / periodSamples;
    const v = amp * Math.sin(2 * Math.PI * phase);
    out.push(Math.max(0, Math.min(255, Math.round(dc + v))));
  }
  return { flowBytes: out, breathCount: totalSamples / periodSamples };
}

/** A seeded, jittered-period sine breathing waveform. Tracks the exact number of full cycles emitted as truth. */
function buildVariableBreathingFlow(
  totalSamples: number,
  meanPeriodSamples: number,
  jitterFraction: number,
  amp: number,
  dc: number,
  seed: number
): { flowBytes: number[]; breathCount: number } {
  const rand = mulberry32(seed);
  const out: number[] = [];
  let breathCount = 0;
  let k = 0;
  while (k < totalSamples) {
    const jitter = 1 + (rand() * 2 - 1) * jitterFraction;
    const periodSamples = Math.max(2, Math.round(meanPeriodSamples * jitter));
    const samplesThisBreath = Math.min(periodSamples, totalSamples - k);
    for (let j = 0; j < samplesThisBreath; j++) {
      const phase = j / periodSamples;
      const v = amp * Math.sin(2 * Math.PI * phase);
      out.push(Math.max(0, Math.min(255, Math.round(dc + v))));
    }
    k += samplesThisBreath;
    if (samplesThisBreath === periodSamples) breathCount++;
  }
  return { flowBytes: out, breathCount };
}

function parseSingleRecordFlow(flowBytes: number[]): Float32Array {
  const buffer = buildRecordsFixture([{ date: [20, 26, 9, 29, 22, 0, 0], flowBytes }], { dayCompCount: 1 });
  const result = parseWeinmannFiles([{ buffer, path: 'WM_DATA.TDF' }]);
  expect(result.sessions).toHaveLength(1);
  const flow = result.sessions[0]!.flowData;
  expect(flow.length).toBe(flowBytes.length);
  return flow;
}

describe('parseWeinmannFiles — Fix 1a: breath-count accuracy at fixed periods', () => {
  const DURATION_S = 1200; // 20 min
  const totalSamples = DURATION_S * WEINMANN_FLOW_HZ;
  const amp = 25;
  const dc = 128;

  for (const periodS of [3, 4, 5, 6]) {
    it(`counts breaths within 2% of truth at an exact ${periodS}s period`, () => {
      const periodSamples = periodS * WEINMANN_FLOW_HZ;
      const { flowBytes, breathCount: truth } = buildPeriodicFlow(totalSamples, periodSamples, amp, dc);
      const flow = parseSingleRecordFlow(flowBytes);
      const ned = computeNED(flow, WEINMANN_FLOW_HZ);
      expect(Math.abs(ned.breathCount - truth)).toBeLessThanOrEqual(0.02 * truth);
    });
  }

  it('counts breaths within 2% of truth on a seeded, jittered variable-breathing fixture', () => {
    const meanPeriodSamples = 4 * WEINMANN_FLOW_HZ;
    const { flowBytes, breathCount: truth } = buildVariableBreathingFlow(
      totalSamples,
      meanPeriodSamples,
      0.3,
      amp,
      dc,
      42
    );
    const flow = parseSingleRecordFlow(flowBytes);
    const ned = computeNED(flow, WEINMANN_FLOW_HZ);
    expect(Math.abs(ned.breathCount - truth)).toBeLessThanOrEqual(0.02 * truth);
  });
});

describe('parseWeinmannFiles — Fix 1b: flat-DC baseline recovery accuracy', () => {
  it('recovers the constant DC within 5% of amplitude at every sample (no step)', () => {
    const totalSamples = 600 * WEINMANN_FLOW_HZ; // 10 min
    const amp = 25;
    const dc = 128;
    const { flowBytes } = buildPeriodicFlow(totalSamples, 4 * WEINMANN_FLOW_HZ, amp, dc);
    const flow = parseSingleRecordFlow(flowBytes);

    let maxAbsBias = 0;
    for (let i = 0; i < flowBytes.length; i++) {
      const impliedBaseline = flowBytes[i]! - flow[i]!;
      maxAbsBias = Math.max(maxAbsBias, Math.abs(impliedBaseline - dc));
    }
    expect(maxAbsBias).toBeLessThanOrEqual(0.05 * amp);
  });
});

describe('parseWeinmannFiles — Fix 1c: pure sine reads as not flow-limited', () => {
  it('scores nedMean < 1 and combinedFLPct < 1 on round, non-flow-limited breathing', () => {
    const totalSamples = 600 * WEINMANN_FLOW_HZ; // 10 min
    const { flowBytes } = buildPeriodicFlow(totalSamples, 4 * WEINMANN_FLOW_HZ, 25, 128);
    const flow = parseSingleRecordFlow(flowBytes);
    const ned = computeNED(flow, WEINMANN_FLOW_HZ);
    expect(ned.nedMean).toBeLessThan(1);
    expect(ned.combinedFLPct).toBeLessThan(1);
  });
});

describe('parseWeinmannFiles — Fix 1d: baseline recovers within 5% of amplitude by 60s after a mid-session step', () => {
  it('tracks a ±15 mid-session DC step (2h session)', () => {
    const totalSamples = 2 * 60 * 60 * WEINMANN_FLOW_HZ; // 2 hours at 5 Hz = 36000 samples
    const amp = 25;
    const dcBefore = 113;
    const dcAfter = 143; // step of 30 = 1.2 * amp, midpoint of the session
    const flowBytes = buildStepBreathingFlow(totalSamples, dcBefore, dcAfter);
    const flow = parseSingleRecordFlow(flowBytes);

    const stepAtSample = totalSamples / 2;
    const settledFromSample = stepAtSample + 60 * WEINMANN_FLOW_HZ;

    let maxAbsBias = 0;
    for (let i = settledFromSample; i < flowBytes.length; i++) {
      const impliedBaseline = flowBytes[i]! - flow[i]!;
      maxAbsBias = Math.max(maxAbsBias, Math.abs(impliedBaseline - dcAfter));
    }
    expect(maxAbsBias).toBeLessThanOrEqual(0.05 * amp);
  });
});

describe('parseWeinmannFiles — Fix 2: DayComplianceCount is a hint, never a hard cap', () => {
  const flatFlow = [100, 110, 120, 130, 140];
  const sharedDate: [number, number, number, number, number, number, number] = [20, 26, 9, 29, 22, 0, 0];

  it('parses every valid record slot even when DayComplianceCount under-reports the true count', () => {
    const records: MultiRecordSpec[] = Array.from({ length: 5 }, () => ({ date: sharedDate, flowBytes: flatFlow }));
    // Index says 3 sessions; the region actually holds 5 valid 214-byte slots.
    const buffer = buildRecordsFixture(records, { dayCompCount: 3 });

    const result = parseWeinmannFiles([{ buffer, path: 'WM_DATA.TDF' }]);
    expect(result.sessions).toHaveLength(5);
  });

  it('caps at MAX_DAY_COMPLIANCE_RECORDS (60) and emits a non-routine cut warning when the region genuinely holds more', () => {
    const records: MultiRecordSpec[] = Array.from({ length: 65 }, () => ({ date: sharedDate, flowBytes: flatFlow }));
    // No DayComplianceCount field at all — the real region size is what drives this.
    const buffer = buildRecordsFixture(records);

    const result = parseWeinmannFiles([{ buffer, path: 'WM_DATA.TDF' }]);
    expect(result.sessions).toHaveLength(60);
    expect(result.warnings.some((w) => w.includes('capped at 60') && w.includes('record slot'))).toBe(true);
  });
});

describe('parseWeinmannFiles — parseIndex NIT: trailing-garbage numeric values are rejected', () => {
  it('treats a value like "300abc" as unparseable rather than silently truncating to 300', () => {
    const buf = new Uint8Array(200);
    const text =
      '<param name="DayComplianceOffset" val="300abc"/>' +
      '<param name="TID_Flow_Offset" val="150"/>' +
      '<param name="TID_P_Offset" val="160"/>' +
      '<param name="TID_Events_Offset" val="170"/>';
    for (let i = 0; i < text.length; i++) buf[i] = text.charCodeAt(i);
    const result = parseWeinmannFiles([{ buffer: buf.buffer, path: 'WM_DATA.TDF' }]);
    // DayComplianceOffset failed to parse -> treated as a missing required offset.
    expect(result.sessions).toEqual([]);
    expect(result.warnings.some((w) => w.includes('missing required offset fields'))).toBe(true);
  });
});
