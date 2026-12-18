// ============================================================
// AirwayLab — EDF (European Data Format) Parser
// Ported from DaveSkvn/GlasgowIndex EDFFile.js + WAT reference
// ============================================================

import type { EDFHeader, EDFSignal, EDFFile } from '../types';
import { deriveRecordCount } from './record-count';
import { flowToLitresPerMinuteFactor } from './flow-units';

/**
 * Prefix of the Error thrown by parseEDF when a BRP file's header AND file
 * size both confirm zero data records (#1018 mechanism 1, not recoverable).
 * Exported as the single stable marker other callers key off, instead of
 * re-matching this prose: workers/analysis-worker.ts's postParseFailure
 * classifies its zero_sample_session checkpoint off it. A header-only -1/0
 * file is a normal machine artefact, so this is NOT surfaced in the analyze
 * page's incomplete-data banner (Sentry + device diagnostics only).
 */
export const ZERO_SAMPLE_EDF_ERROR_PREFIX = 'Zero-sample EDF file';

/**
 * Thrown when an EDF file fails structural input validation (e.g. an
 * under-reported header byte count, or a non-finite/non-positive record
 * duration or sample count). These guards reject malformed files outright so
 * header bytes are never silently decoded as flow samples, which would
 * otherwise produce silently-wrong Glasgow/WAT/NED metrics. Input validation
 * only: no analysis logic, threshold, or output for any valid file changes.
 */
export class EDFValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EDFValidationError';
  }
}

/**
 * Index of the flow channel among the signal labels, or -1. One predicate for
 * parseEDF and parseEDFHeader so the two can never disagree on what counts as
 * flow.
 */
export function findFlowSignalIndex(signals: ReadonlyArray<{ label: string }>): number {
  return signals.findIndex((s) => {
    const label = s.label.toLowerCase();
    return (
      label.includes('flow') ||
      label.includes('flw') ||
      label.includes('vent') ||
      label.includes('affl')
    );
  });
}

function noFlowSignalMessage(signals: ReadonlyArray<{ label: string }>): string {
  const signalLabels = signals.map((s) => `"${s.label.trim()}"`).join(', ');
  return `No flow signal found in EDF file. Signal labels: ${signalLabels}`;
}

/**
 * The factor parseEDF applies to a flow channel to reach L/min: ×60 for L/s,
 * 1 when already L/min, and the millilitre equivalents for ml/s or ml/min. One predicate so a caller that must redo
 * flow math in a different domain (fp-parser.ts's raw-domain leak correction)
 * applies the exact same unit decision parseEDF made, rather than a second
 * copy of this heuristic that can drift from it.
 */
export function flowUnitConversionFactor(flowSignal: Pick<EDFSignal, 'physicalDimension' | 'physicalMax'>): number {
  return flowToLitresPerMinuteFactor(flowSignal.physicalDimension, flowSignal.physicalMax, 10);
}

/**
 * Header-only parse: the fixed 256-byte header, its validation guards, the
 * recording start timestamp and the signal labels, without touching a single
 * sample. Rejects a file with no flow channel with the same error parseEDF
 * raises, so the worker can fail a wrong-channel card up front as before. Cheap enough to
 * run over every file up front, which lets the worker group files into nights
 * BEFORE decoding their samples (#531, #766): peak memory then scales with one
 * night instead of the whole import window. parseEDF delegates to this, so the
 * two can never disagree on a header field or a date.
 */
export function parseEDFHeader(
  buffer: ArrayBuffer
): { header: EDFHeader; recordingDate: Date; signalLabels: string[] } {
  const decoder = new TextDecoder('ascii');

  // --- Fixed header (256 bytes) ---
  // Raw recordDuration is validated below before the `|| 1` fallback is applied,
  // so a genuinely malformed 0/NaN duration is rejected rather than silently
  // becoming 1 (which would corrupt the derived sampling rate).
  const rawRecordDuration = parseFloat(readField(buffer, decoder, 244, 8));
  const header: EDFHeader = {
    version: readField(buffer, decoder, 0, 8),
    patientId: readField(buffer, decoder, 8, 80),
    recordingId: readField(buffer, decoder, 88, 80),
    startDate: readField(buffer, decoder, 168, 8),
    startTime: readField(buffer, decoder, 176, 8),
    headerBytes: Math.max(0, parseInt(readField(buffer, decoder, 184, 8)) || 0),
    reserved: readField(buffer, decoder, 192, 44),
    numDataRecords: Math.max(0, parseInt(readField(buffer, decoder, 236, 8)) || 0),
    recordDuration: rawRecordDuration || 1,
    numSignals: Math.max(0, parseInt(readField(buffer, decoder, 252, 4)) || 0),
  };

  // --- Input-validation guards (reject malformed files; never alter valid output) ---
  // 1. headerBytes MUST equal the structural size 256 + numSignals*256. An
  //    under-reported value shifts the data offset so fixed/signal header bytes
  //    get decoded AS flow samples, silently corrupting Glasgow/WAT/NED.
  const expectedHeaderBytes = 256 + header.numSignals * 256;
  if (header.headerBytes !== expectedHeaderBytes) {
    throw new EDFValidationError(
      `Invalid EDF header: headerBytes=${header.headerBytes} does not match the expected ` +
        `${expectedHeaderBytes} for ${header.numSignals} signal(s) (256 + numSignals*256). ` +
        `File rejected to avoid decoding header bytes as flow samples.`
    );
  }
  // 2. recordDuration MUST be finite and positive; it is the denominator of the
  //    derived sampling rate (numSamples / recordDuration).
  if (!Number.isFinite(rawRecordDuration) || rawRecordDuration <= 0) {
    throw new EDFValidationError(
      `Invalid EDF header: recordDuration=${rawRecordDuration} must be a finite positive number.`
    );
  }

  // --- Parse recording date ---
  const dateParts = header.startDate.split('.');
  let year = parseInt(dateParts[2] || '0');
  if (year < 100) {
    year += year < 85 ? 2000 : 1900;
  }
  const recordingDate = new Date(
    year,
    parseInt(dateParts[1] || '1') - 1,
    parseInt(dateParts[0] || '1'),
    ...parseTime(header.startTime)
  );

  // Signal labels sit first in the per-signal block (16 bytes each), so the
  // flow-channel check needs nothing beyond the header bytes.
  const signalLabels: string[] = [];
  for (let i = 0; i < header.numSignals; i++) {
    signalLabels.push(readField(buffer, decoder, 256 + i * 16, 16));
  }
  const labelled = signalLabels.map((label) => ({ label }));
  if (findFlowSignalIndex(labelled) === -1) {
    throw new Error(noFlowSignalMessage(labelled));
  }

  return { header, recordingDate, signalLabels };
}

/**
 * Parse an EDF file from an ArrayBuffer.
 * Returns header, signal metadata, flow data (Float32Array), optional pressure data,
 * optional resp event data (BiPAP trigger/cycle markers), sampling rate, duration,
 * and recording date.
 */
export function parseEDF(buffer: ArrayBuffer, filePath: string): EDFFile {
  const view = new DataView(buffer);
  const decoder = new TextDecoder('ascii');

  // Fixed header, its validation guards and the recording date live in
  // parseEDFHeader so the worker can read them without decoding samples
  // (#531, #766). Same bytes, same checks, same Date: the two cannot diverge.
  const { header, recordingDate } = parseEDFHeader(buffer);

  // --- Per-signal headers ---
  let offset = 256;
  const n = header.numSignals;
  const signals: EDFSignal[] = [];

  for (let i = 0; i < n; i++) {
    signals.push({
      label: readField(buffer, decoder, offset + i * 16, 16),
      transducer: '',
      physicalDimension: '',
      physicalMin: 0,
      physicalMax: 0,
      digitalMin: 0,
      digitalMax: 0,
      prefiltering: '',
      numSamples: 0,
      reserved: '',
    });
  }
  offset += n * 16;

  for (let i = 0; i < n; i++) {
    signals[i]!.transducer = readField(buffer, decoder, offset + i * 80, 80);
  }
  offset += n * 80;

  for (let i = 0; i < n; i++) {
    signals[i]!.physicalDimension = readField(buffer, decoder, offset + i * 8, 8);
  }
  offset += n * 8;

  for (let i = 0; i < n; i++) {
    signals[i]!.physicalMin = parseFloat(readField(buffer, decoder, offset + i * 8, 8)) || 0;
  }
  offset += n * 8;

  for (let i = 0; i < n; i++) {
    signals[i]!.physicalMax = parseFloat(readField(buffer, decoder, offset + i * 8, 8)) || 0;
  }
  offset += n * 8;

  for (let i = 0; i < n; i++) {
    signals[i]!.digitalMin = parseInt(readField(buffer, decoder, offset + i * 8, 8)) || 0;
  }
  offset += n * 8;

  for (let i = 0; i < n; i++) {
    signals[i]!.digitalMax = parseInt(readField(buffer, decoder, offset + i * 8, 8)) || 0;
  }
  offset += n * 8;

  for (let i = 0; i < n; i++) {
    signals[i]!.prefiltering = readField(buffer, decoder, offset + i * 80, 80);
  }
  offset += n * 80;

  for (let i = 0; i < n; i++) {
    signals[i]!.numSamples = Math.max(0, parseInt(readField(buffer, decoder, offset + i * 8, 8)) || 0);
  }
  offset += n * 8;

  for (let i = 0; i < n; i++) {
    signals[i]!.reserved = readField(buffer, decoder, offset + i * 32, 32);
  }

  // --- Find flow and pressure signal indices ---
  // Match known flow signal label variants across ResMed firmware generations.
  const flowIdx = findFlowSignalIndex(signals);

  if (flowIdx === -1) {
    throw new Error(noFlowSignalMessage(signals));
  }

  const pressIdx = signals.findIndex((s) => s.label.toLowerCase().includes('press'));

  // Total-leak channel (e.g. Fisher & Paykel SleepStyle "Leak") — generic,
  // decoded with the same physical-unit gain formula as pressure below.
  const leakIdx = signals.findIndex((s) => s.label.toLowerCase().includes('leak'));

  // BiPAP trigger/cycle event channel (AirCurve 10 VAuto, S, ST-A)
  const respEventIdx = signals.findIndex((s) => {
    const label = s.label.toLowerCase();
    return label.includes('resp event') || label.includes('trigcycevt');
  });

  const flowSignal = signals[flowIdx]!;

  // 3. The flow signal's per-record sample count MUST be finite and positive.
  //    It drives the sampling rate and every downstream window/step size; a
  //    zero/NaN value yields a 0/NaN sampling rate that hangs or NaN-poisons
  //    the WAT/NED engines.
  if (!Number.isFinite(flowSignal.numSamples) || flowSignal.numSamples <= 0) {
    throw new EDFValidationError(
      `Invalid EDF flow signal: numSamples=${flowSignal.numSamples} must be a finite positive number.`
    );
  }

  const samplingRate = flowSignal.numSamples / header.recordDuration;

  // 4. The derived sampling rate MUST be finite and positive. Validate-once here
  //    so every analyzer downstream (WAT stepSize, NED windows) can trust it.
  if (!Number.isFinite(samplingRate) || samplingRate <= 0) {
    throw new EDFValidationError(
      `Invalid EDF sampling rate: ${samplingRate} (numSamples=${flowSignal.numSamples}, ` +
        `recordDuration=${header.recordDuration}) must be finite and positive.`
    );
  }

  // --- Validate buffer size ---
  const samplesPerRecord = signals.reduce((sum, s) => sum + s.numSamples, 0);
  const bytesPerRecord = samplesPerRecord * 2;
  let truncated = false;
  let repaired = false;
  let actualNumRecords = header.numDataRecords;

  // The header's numDataRecords is `-1` ("unknown", allowed mid-recording by
  // the EDF spec), 0/non-numeric (already coerced to 0 above), or stale-low:
  // derive the real count from the file size instead of silently returning a
  // zero/short-sample session (#1018 mechanism 1).
  const { count: derivedCount, repaired: needsRepair } = deriveRecordCount(
    header.numDataRecords,
    buffer.byteLength,
    header.headerBytes,
    bytesPerRecord
  );

  if (needsRepair) {
    if (derivedCount === 0) {
      throw new Error(
        `${ZERO_SAMPLE_EDF_ERROR_PREFIX}: header record count is unknown or zero and the file holds no complete data records`
      );
    }
    actualNumRecords = derivedCount;
    repaired = true;
  } else {
    const expectedBytes = header.headerBytes + header.numDataRecords * bytesPerRecord;
    if (buffer.byteLength < expectedBytes) {
      // Calculate how many COMPLETE data records fit in the actual buffer
      const availableDataBytes = buffer.byteLength - header.headerBytes;
      const completeRecords = bytesPerRecord > 0
        ? Math.floor(availableDataBytes / bytesPerRecord)
        : 0;

      if (completeRecords === 0) {
        throw new Error(
          `Truncated EDF file: expected ${expectedBytes} bytes but got ${buffer.byteLength} (zero complete data records)`
        );
      }

      // Parse available complete records instead of throwing
      truncated = true;
      actualNumRecords = completeRecords;
    }
  }

  // --- Read data records ---
  const actualFlowSamples = actualNumRecords * flowSignal.numSamples;

  // Guard against a corrupted header producing an excessive flow allocation
  // (the gap behind closed issue #23 — a raw V8 RangeError instead of a
  // descriptive error). BRP/FLW flow is fixed at 25 Hz throughout this codebase
  // (glasgow-index.ts MILLIS_PER_SAMPLE=40, settings-engine.ts's "25Hz BRP
  // flow"), and the parser's own real-fixture test asserts a single session
  // stays under 14h. 48h of continuous 25Hz recording — over 3x that ceiling —
  // is already far beyond any physically plausible single BRP/FLW file:
  // 25 samples/s * 48h * 3600s/h = 4,320,000; rounded up for headroom.
  const MAX_FLOW_SAMPLES_PER_CHANNEL = 5_000_000;
  if (actualFlowSamples > MAX_FLOW_SAMPLES_PER_CHANNEL) {
    throw new EDFValidationError(
      `Invalid EDF flow signal in ${filePath}: channel '${flowSignal.label.trim()}' would require ` +
        `${actualFlowSamples} samples (actualNumRecords=${actualNumRecords} x numSamples=${flowSignal.numSamples}), ` +
        `exceeding the ${MAX_FLOW_SAMPLES_PER_CHANNEL} allocation cap. File rejected as a corrupt/malformed header.`
    );
  }

  const actualPressureSamples =
    pressIdx >= 0 ? actualNumRecords * signals[pressIdx]!.numSamples : 0;
  const actualRespEventSamples =
    respEventIdx >= 0 ? actualNumRecords * signals[respEventIdx]!.numSamples : 0;
  const actualLeakSamples =
    leakIdx >= 0 ? actualNumRecords * signals[leakIdx]!.numSamples : 0;
  const flowData = new Float32Array(actualFlowSamples);
  const pressureData: Float32Array | null = pressIdx >= 0 ? new Float32Array(actualPressureSamples) : null;
  const respEventData: Float32Array | null = respEventIdx >= 0 ? new Float32Array(actualRespEventSamples) : null;
  const leakData: Float32Array | null = leakIdx >= 0 ? new Float32Array(actualLeakSamples) : null;
  // Raw digital mirrors of flow/leak, for consumers (fp-parser.ts) that must
  // redo a device's own leak-correction math in the raw domain rather than
  // on the already gain/offset-converted physical values. Only allocated
  // when a Leak channel is actually present — every ResMed EDF has none, and
  // an unconditional flowDataRaw copy costs ~130 MB extra across a 90-night
  // contribution batch (lib/contribute-waveforms.ts) for data nothing reads.
  const flowDataRaw: Int16Array | null = leakIdx >= 0 ? new Int16Array(actualFlowSamples) : null;
  const leakDataRaw: Int16Array | null = leakIdx >= 0 ? new Int16Array(actualLeakSamples) : null;

  let dataOffset = header.headerBytes;
  let flowWriteIdx = 0;
  let pressWriteIdx = 0;
  let respEventWriteIdx = 0;
  let leakWriteIdx = 0;

  // Precompute scaling factors
  const digitalRange = flowSignal.digitalMax - flowSignal.digitalMin;
  const flowScale = digitalRange === 0 ? 0 :
    (flowSignal.physicalMax - flowSignal.physicalMin) / digitalRange;
  const flowOffset_ = flowSignal.physicalMin;
  const flowDigMin = flowSignal.digitalMin;

  let pressScale = 0;
  let pressOffset_ = 0;
  let pressDigMin = 0;
  if (pressIdx >= 0) {
    const ps = signals[pressIdx]!;
    const pressDigRange = ps.digitalMax - ps.digitalMin;
    pressScale = pressDigRange === 0 ? 0 : (ps.physicalMax - ps.physicalMin) / pressDigRange;
    pressOffset_ = ps.physicalMin;
    pressDigMin = ps.digitalMin;
  }

  let respEventScale = 0;
  let respEventOffset_ = 0;
  let respEventDigMin = 0;
  if (respEventIdx >= 0) {
    const rs = signals[respEventIdx]!;
    const respEventDigRange = rs.digitalMax - rs.digitalMin;
    respEventScale = respEventDigRange === 0 ? 0 : (rs.physicalMax - rs.physicalMin) / respEventDigRange;
    respEventOffset_ = rs.physicalMin;
    respEventDigMin = rs.digitalMin;
  }

  let leakScale = 0;
  let leakOffset_ = 0;
  let leakDigMin = 0;
  if (leakIdx >= 0) {
    const ls = signals[leakIdx]!;
    const leakDigRange = ls.digitalMax - ls.digitalMin;
    leakScale = leakDigRange === 0 ? 0 : (ls.physicalMax - ls.physicalMin) / leakDigRange;
    leakOffset_ = ls.physicalMin;
    leakDigMin = ls.digitalMin;
  }

  for (let rec = 0; rec < actualNumRecords; rec++) {
    let recordPtr = dataOffset;

    for (let sig = 0; sig < n; sig++) {
      const samplesInRecord = signals[sig]!.numSamples;

      if (sig === flowIdx) {
        for (let s = 0; s < samplesInRecord; s++) {
          const digitalValue = view.getInt16(recordPtr + s * 2, true);
          if (flowDataRaw) flowDataRaw[flowWriteIdx] = digitalValue;
          flowData[flowWriteIdx++] =
            (digitalValue - flowDigMin) * flowScale + flowOffset_;
        }
      } else if (sig === pressIdx && pressureData) {
        for (let s = 0; s < samplesInRecord; s++) {
          const digitalValue = view.getInt16(recordPtr + s * 2, true);
          pressureData[pressWriteIdx++] =
            (digitalValue - pressDigMin) * pressScale + pressOffset_;
        }
      } else if (sig === respEventIdx && respEventData) {
        for (let s = 0; s < samplesInRecord; s++) {
          const digitalValue = view.getInt16(recordPtr + s * 2, true);
          respEventData[respEventWriteIdx++] =
            (digitalValue - respEventDigMin) * respEventScale + respEventOffset_;
        }
      } else if (sig === leakIdx && leakData && leakDataRaw) {
        for (let s = 0; s < samplesInRecord; s++) {
          const digitalValue = view.getInt16(recordPtr + s * 2, true);
          leakDataRaw[leakWriteIdx] = digitalValue;
          leakData[leakWriteIdx++] =
            (digitalValue - leakDigMin) * leakScale + leakOffset_;
        }
      }

      recordPtr += samplesInRecord * 2;
    }

    dataOffset = recordPtr;
  }

  // Convert flow from L/s to L/min if needed.
  // ResMed BRP.edf files typically store flow in L/s, but the Glasgow/WAT/NED
  // engines use absolute thresholds calibrated for L/min (e.g. GREY_ZONE_UPPER = 5).
  // Without this ×60 conversion, all flow values fall inside the grey zone and
  // zero inspirations are detected, producing all-zero Glasgow scores.
  const flowConversionFactor = flowUnitConversionFactor(flowSignal);
  if (flowConversionFactor !== 1) {
    for (let i = 0; i < actualFlowSamples; i++) {
      flowData[i] = flowData[i]! * flowConversionFactor;
    }
  }

  const durationSeconds = actualNumRecords * header.recordDuration;

  const result: EDFFile = {
    header,
    signals,
    recordingDate,
    flowData,
    pressureData,
    respEventData,
    leakData,
    flowDataRaw,
    leakDataRaw,
    samplingRate,
    durationSeconds,
    filePath,
  };

  if (truncated) {
    result.truncated = true;
    result.recordsParsed = actualNumRecords;
    result.recordsExpected = header.numDataRecords;
  }
  if (repaired) {
    result.repaired = true;
    result.recordsParsed = actualNumRecords;
    // header.numDataRecords was <=0 (or stale-low) here, so the raw header
    // value would make downstream parsed/expected coverage math divide by
    // zero or read negative (#1018). Use the size-derived count instead,
    // which is what was actually recovered and equals actualNumRecords.
    result.recordsExpected = derivedCount;
  }

  return result;
}

/**
 * Parse an STR.edf file and return all signals with digital and physical values.
 * Used by settings-extractor to get machine settings.
 */
export function parseSTR(buffer: ArrayBuffer): {
  header: EDFHeader;
  signals: Array<EDFSignal & { digitalValues: number[]; physicalValues: number[] }>;
  startDateTime: Date;
} {
  const decoder = new TextDecoder('ascii');
  const view = new DataView(buffer);

  const header: EDFHeader = {
    version: readField(buffer, decoder, 0, 8),
    patientId: readField(buffer, decoder, 8, 80),
    recordingId: readField(buffer, decoder, 88, 80),
    startDate: readField(buffer, decoder, 168, 8),
    startTime: readField(buffer, decoder, 176, 8),
    headerBytes: Math.max(0, parseInt(readField(buffer, decoder, 184, 8)) || 0),
    reserved: readField(buffer, decoder, 192, 44),
    numDataRecords: Math.max(0, parseInt(readField(buffer, decoder, 236, 8)) || 0),
    recordDuration: parseFloat(readField(buffer, decoder, 244, 8)) || 1,
    numSignals: Math.max(0, parseInt(readField(buffer, decoder, 252, 4)) || 0),
  };

  const dateParts = header.startDate.split('.');
  let year = parseInt(dateParts[2] || '0');
  if (year < 100) year += year < 85 ? 2000 : 1900;
  const startDateTime = new Date(
    year,
    parseInt(dateParts[1] || '1') - 1,
    parseInt(dateParts[0] || '1'),
    ...parseTime(header.startTime)
  );

  const n = header.numSignals;
  const rawSignals: Array<EDFSignal & { digitalValues: number[]; physicalValues: number[] }> = [];

  let offset = 256;
  const labels: string[] = [];
  for (let i = 0; i < n; i++) labels.push(readField(buffer, decoder, offset + i * 16, 16));
  offset += n * 16;

  const transducers: string[] = [];
  for (let i = 0; i < n; i++) transducers.push(readField(buffer, decoder, offset + i * 80, 80));
  offset += n * 80;

  const physDims: string[] = [];
  for (let i = 0; i < n; i++) physDims.push(readField(buffer, decoder, offset + i * 8, 8));
  offset += n * 8;

  const physMins: number[] = [];
  for (let i = 0; i < n; i++) physMins.push(parseFloat(readField(buffer, decoder, offset + i * 8, 8)) || 0);
  offset += n * 8;

  const physMaxs: number[] = [];
  for (let i = 0; i < n; i++) physMaxs.push(parseFloat(readField(buffer, decoder, offset + i * 8, 8)) || 0);
  offset += n * 8;

  const digMins: number[] = [];
  for (let i = 0; i < n; i++) digMins.push(parseInt(readField(buffer, decoder, offset + i * 8, 8)) || 0);
  offset += n * 8;

  const digMaxs: number[] = [];
  for (let i = 0; i < n; i++) digMaxs.push(parseInt(readField(buffer, decoder, offset + i * 8, 8)) || 0);
  offset += n * 8;

  const prefilters: string[] = [];
  for (let i = 0; i < n; i++) prefilters.push(readField(buffer, decoder, offset + i * 80, 80));
  offset += n * 80;

  const samplesPerRec: number[] = [];
  for (let i = 0; i < n; i++) samplesPerRec.push(Math.max(0, parseInt(readField(buffer, decoder, offset + i * 8, 8)) || 0));
  offset += n * 8;

  // skip reserved
  offset += n * 32;

  for (let i = 0; i < n; i++) {
    rawSignals.push({
      label: labels[i]!,
      transducer: transducers[i]!,
      physicalDimension: physDims[i]!,
      physicalMin: physMins[i]!,
      physicalMax: physMaxs[i]!,
      digitalMin: digMins[i]!,
      digitalMax: digMaxs[i]!,
      prefiltering: prefilters[i]!,
      numSamples: samplesPerRec[i]!,
      reserved: '',
      digitalValues: [],
      physicalValues: [],
    });
  }

  // header.numDataRecords is `-1`/0/non-numeric (already coerced to 0 above)
  // or stale-low for the same reasons as parseEDF (#1018 mechanism 1): derive
  // the real count from the file size rather than silently returning empty
  // settings for the whole day.
  const bytesPerRecord = samplesPerRec.reduce((sum, spr) => sum + spr, 0) * 2;
  const { count: derivedCount } = deriveRecordCount(
    header.numDataRecords,
    buffer.byteLength,
    header.headerBytes,
    bytesPerRecord
  );

  // An over-declared header (more records claimed than the file physically
  // holds) leaves derivedCount at the raw header value, relying entirely on
  // the in-loop bounds guard below to stop mid-record — which yields
  // unequal-length signal arrays (a partial last record/day) when the cut
  // falls inside a record instead of exactly on a record boundary. Clamp to
  // the size-derived whole-record count so every signal array comes out
  // equal length; the bounds guard stays as a backstop only.
  const sizeDerivedWholeRecords = bytesPerRecord > 0
    ? Math.max(0, Math.floor((buffer.byteLength - header.headerBytes) / bytesPerRecord))
    : 0;
  const actualNumRecords = Math.min(derivedCount, sizeDerivedWholeRecords);

  // Read data records. A corrupted headerBytes/record-layout field (#293) can
  // still put dataPtr past the buffer even after the record count above is
  // repaired — stop with whatever was read instead of DataView throwing a
  // RangeError and losing the whole day's settings.
  let dataPtr = header.headerBytes;
  let outOfBounds = false;
  for (let rec = 0; rec < actualNumRecords && !outOfBounds; rec++) {
    for (let sig = 0; sig < n && !outOfBounds; sig++) {
      const sigData = rawSignals[sig]!;
      const spr = sigData.numSamples;
      const scale =
        sigData.digitalMax !== sigData.digitalMin
          ? (sigData.physicalMax - sigData.physicalMin) /
            (sigData.digitalMax - sigData.digitalMin)
          : 0;
      for (let s = 0; s < spr; s++) {
        if (dataPtr + 2 > view.byteLength) {
          outOfBounds = true;
          break;
        }
        const dv = view.getInt16(dataPtr, true);
        dataPtr += 2;
        sigData.digitalValues.push(dv);
        sigData.physicalValues.push(
          (dv - sigData.digitalMin) * scale + sigData.physicalMin
        );
      }
    }
  }

  return { header, signals: rawSignals, startDateTime };
}

// --- Helpers ---

function readField(buffer: ArrayBuffer, decoder: TextDecoder, offset: number, length: number): string {
  return decoder.decode(new Uint8Array(buffer, offset, length)).trim();
}

function parseTime(timeStr: string): [number, number, number] {
  const parts = timeStr.split('.');
  return [
    parseInt(parts[0] || '0'),
    parseInt(parts[1] || '0'),
    parseInt(parts[2] || '0'),
  ];
}
