// ============================================================
// AirwayLab — NED (Negative Effort Dependence) Engine
// Breath segmentation, NED, FI, Tpeak/Ti, M-shape, RERA detection
// Hypopnea & amplitude stability detection (v0.7.0+)
// ============================================================

import type { Breath, RERACandidate, NEDResults, MachineHypopneaSummary } from '../types';

// ============================================================
// Internal types for hypopnea detection (not exported/persisted)
// ============================================================
interface HypopneaEvent {
  startBreathIdx: number;
  endBreathIdx: number;
  nBreaths: number;
  durationS: number;
  timestampS: number;
  baselineQpeak: number;
  nadirQpeak: number;
  dropPct: number;
  maxNedDuring: number;
  nedVisible: boolean;
  half: 'H1' | 'H2';
}

interface HypopneaDetectionResult {
  hypopneas: HypopneaEvent[];
  briefObstructions: number;
  briefObstructionH1: number;
  briefObstructionH2: number;
}

interface AmplitudeStabilityResult {
  cvOverall: number;
  cvMedianEpoch: number;
  unstableEpochPct: number;
}

/**
 * Run the complete NED analysis on flow data.
 * Optionally accepts machine-reported hypopnea events from EVE.edf.
 * When machine events are present, they are used for hypopnea count
 * (machine-preferred). When absent, amplitude-based detection is used.
 */
export function computeNED(
  flowData: Float32Array,
  samplingRate: number,
  machineHypopneaEvents?: MachineHypopneaSummary[]
): NEDResults {
  const { accepted: breaths, amplitudeSeries } = detectBreaths(flowData, samplingRate);

  if (breaths.length === 0) {
    return emptyNEDResults();
  }

  // Compute per-breath metrics for the full amplitude series (a superset of
  // the accepted breaths, shared references — each breath computed once).
  for (const breath of amplitudeSeries) {
    computeBreathMetrics(breath, samplingRate);
  }

  // Detect RERA sequences
  const reras = detectRERASequences(breaths, samplingRate);

  // Compute Respiratory Disruption Index
  const eai = computeEAI(breaths, samplingRate);

  const totalSeconds = flowData.length / samplingRate;

  // Hypopnea & amplitude stability detection (v0.7.0+). These run over the
  // AMPLITUDE series (accepted + sub-gate breath-slot candidates) so genuine
  // near-apneic nadirs stay visible to them even when the #399 gate excludes
  // those breaths from the NED/FL statistics (panel amendment, #421).
  const amplitudeDetection = detectHypopneas(amplitudeSeries, samplingRate);
  const stability = computeAmplitudeStability(amplitudeSeries, samplingRate, totalSeconds);

  // Resolve hypopnea source: machine-preferred, algorithm-fallback.
  // Events the machine wrote without a duration (#544) count like every other
  // machine hypopnea, so the count and index match the H flags on the graph.
  // With no duration there is no window to check, so they are left out of the
  // NED visibility check: on a night where no machine hypopnea has a duration,
  // nothing is checked and the NED share is 0 of 0.
  const machineEvents = machineHypopneaEvents ?? [];
  const timedMachineEvents = machineEvents.filter(
    (e): e is MachineHypopneaSummary & { durationSec: number } => e.durationSec !== null
  );
  const useMachine = machineEvents.length > 0;

  let hypopneaMetrics: {
    count: number;
    index: number;
    source: 'machine' | 'algorithm';
    nedInvisibleCount: number;
    nedInvisiblePct: number;
    nedCheckedCount: number;
    meanDropPct: number;
    meanDurationS: number;
    h1Index: number;
    h2Index: number;
  };

  const totalHours = totalSeconds / 3600;

  if (useMachine) {
    // Machine path: use device-reported count
    // NED visibility of machine events is judged against the full amplitude
    // series: the event's own breaths may sit below the #399 gate.
    const machineNedCheck = checkNedVisibilityForMachineEvents(timedMachineEvents, amplitudeSeries, samplingRate);
    const midTimeSec = totalSeconds / 2;
    let h1Count = 0;
    let h2Count = 0;
    for (const e of machineEvents) {
      if (e.onsetSec < midTimeSec) h1Count++;
      else h2Count++;
    }
    const halfHours = totalHours / 2;

    hypopneaMetrics = {
      count: machineEvents.length,
      index: totalHours > 0 ? round2(machineEvents.length / totalHours) : 0,
      source: 'machine',
      nedInvisibleCount: machineNedCheck.nedInvisibleCount,
      // Share of the events whose duration is known: an event with no
      // duration has no window to check, so it is not counted as invisible.
      nedInvisiblePct: timedMachineEvents.length > 0
        ? round2((machineNedCheck.nedInvisibleCount / timedMachineEvents.length) * 100)
        : 0,
      nedCheckedCount: timedMachineEvents.length,
      meanDropPct: 0, // not available on machine path
      meanDurationS: 0, // not available on machine path
      h1Index: halfHours > 0 ? round2(h1Count / halfHours) : 0,
      h2Index: halfHours > 0 ? round2(h2Count / halfHours) : 0,
    };
  } else {
    // Algorithm path: use amplitude-based detection
    const events = amplitudeDetection.hypopneas;
    const nedInvisible = events.filter((e) => !e.nedVisible).length;

    const halfHours = totalHours / 2;
    const h1Events = events.filter((e) => e.half === 'H1').length;
    const h2Events = events.filter((e) => e.half === 'H2').length;

    hypopneaMetrics = {
      count: events.length,
      index: totalHours > 0 ? round2(events.length / totalHours) : 0,
      source: 'algorithm',
      nedInvisibleCount: nedInvisible,
      nedInvisiblePct: events.length > 0 ? round2((nedInvisible / events.length) * 100) : 0,
      nedCheckedCount: events.length,
      meanDropPct: events.length > 0
        ? round2(mean(events.map((e) => e.dropPct)))
        : 0,
      meanDurationS: events.length > 0
        ? round2(mean(events.map((e) => e.durationS)))
        : 0,
      h1Index: halfHours > 0 ? round2(h1Events / halfHours) : 0,
      h2Index: halfHours > 0 ? round2(h2Events / halfHours) : 0,
    };
  }

  // Brief obstructions: always algorithm-detected
  const halfHours = totalHours / 2;
  const briefMetrics = {
    count: amplitudeDetection.briefObstructions,
    index: totalHours > 0 ? round2(amplitudeDetection.briefObstructions / totalHours) : 0,
    h1Index: halfHours > 0 ? round2(amplitudeDetection.briefObstructionH1 / halfHours) : 0,
    h2Index: halfHours > 0 ? round2(amplitudeDetection.briefObstructionH2 / halfHours) : 0,
  };

  // Compute night summary with new metrics
  return summarize(breaths, reras, totalSeconds, eai, hypopneaMetrics, briefMetrics, stability);
}

// ============================================================
// Breath detection using zero-crossing
//
// #399/#400: bare zero-crossing segmentation admitted between-breath
// baseline oscillation both as its own "breath" (phantom breaths: the old
// absolute floor of 0.1 L/min is no gate against a 30-60 L/min physiologic
// peak) and as the leading edge of the next real breath (early-onset
// mis-segmentation). Candidates are now gated by a RELATIVE amplitude
// threshold and their onsets refined against a confirmation floor.
//
// Clinically signed numbers (Demian, 2026-07-17, issue #399):
//   - onset confirmation floor: max(0.5 L/min, 5% of rolling median qPeak)
//   - acceptance gate: qPeak >= 10% of rolling median qPeak
//   - rolling baseline: accepted breaths from the last 120s (min 5);
//     night-level P75 of all candidates bootstraps the first breaths
//     (P75, not median: phantoms can outnumber real breaths, so the raw
//     median may sit in the noise population).
//
// Review-panel amendment (#421): an amplitude-only gate cannot tell a
// cardiogenic phantom from a SEVERE near-apneic breath, so sub-gate
// candidates are split by duration. Phantoms are short humps BETWEEN
// breaths (typically 0.4-0.8s); a genuine hypopneic breath occupies a
// normal breath slot (Ti >= 1s). Sub-gate candidates with Ti >= 1s stay
// visible to the AMPLITUDE detectors (hypopneas, brief obstructions,
// amplitude stability) so nadirs are never erased, while staying out of
// the accepted list that drives NED/FL/RERA/shape statistics. Short
// sub-gate candidates (the phantoms) stay invisible everywhere.
// ============================================================

const ONSET_FLOOR_LMIN = 0.5;
const ONSET_CONFIRM_FRACTION = 0.05;
const AMPLITUDE_GATE_FRACTION = 0.1;
const BASELINE_WINDOW_SEC = 120;
const BASELINE_MIN_BREATHS = 5;
const BREATH_SLOT_MIN_TI_SEC = 1.0;

// The breath-segmentation sample-count constants below were calibrated
// against 25 Hz ResMed flow; REFERENCE_RATE + scaledSamples rescale them to
// the same physical duration at any rate (Löwenstein Prisma records flow at
// 5 Hz, #636), mirroring glasgow-index.ts's timeBaseFor. At samplingRate 25
// the scale factor is exactly 1, so output stays bit-identical.
const REFERENCE_RATE = 25; // Hz the original constants were calibrated at
const MIN_INSP_SAMPLES = 10; // minimum inspiration length, 0.4 s at 25 Hz
const M_SHAPE_MIN_SAMPLES = 12; // 0.48 s at 25 Hz

export function scaledSamples(referenceSamples: number, samplingRate: number): number {
  const rate = Number.isFinite(samplingRate) && samplingRate > 0 ? samplingRate : REFERENCE_RATE;
  return Math.max(1, Math.round((referenceSamples * rate) / REFERENCE_RATE));
}

interface BreathCandidate {
  inspStart: number;
  inspEnd: number;
  expStart: number;
  expEnd: number;
}

interface DetectedBreaths {
  /** Gate-passing breaths: drive NED/FL/RERA/EAI and the night summary. */
  accepted: Breath[];
  /** accepted + sub-gate breath-slot candidates, in time order: drive the
   *  amplitude detectors (hypopneas, brief obstructions, stability). */
  amplitudeSeries: Breath[];
}

/** Pass 1: raw zero-crossing segments (the pre-#399 segmentation, minus metrics). */
function collectBreathCandidates(flowData: Float32Array, samplingRate: number): BreathCandidate[] {
  const candidates: BreathCandidate[] = [];
  const minInspSamples = scaledSamples(MIN_INSP_SAMPLES, samplingRate);

  let i = 0;
  const len = flowData.length;

  while (i < len - 1) {
    // Find inspiration start: positive-going zero crossing
    while (i < len - 1 && !(flowData[i]! <= 0 && flowData[i + 1]! > 0)) i++;
    if (i >= len - 1) break;
    const inspStart = i + 1;
    i = inspStart;

    // Find inspiration end: negative-going zero crossing
    while (i < len - 1 && flowData[i]! > 0) i++;
    if (i >= len - 1) break;
    const inspEnd = i;

    // Minimum inspiration length check
    if (inspEnd - inspStart < minInspSamples) continue;

    // Find expiration end: next positive-going zero crossing
    const expStart = inspEnd;
    let expEnd = expStart;
    while (expEnd < len - 1 && flowData[expEnd]! <= 0) expEnd++;
    if (expEnd >= len - 1) break;

    candidates.push({ inspStart, inspEnd, expStart, expEnd });
  }

  return candidates;
}

function detectBreaths(flowData: Float32Array, samplingRate: number): DetectedBreaths {
  const minInspSamples = scaledSamples(MIN_INSP_SAMPLES, samplingRate);

  const candidates = collectBreathCandidates(flowData, samplingRate);
  if (candidates.length === 0) return { accepted: [], amplitudeSeries: [] };

  // Night-level bootstrap anchor for the first breaths.
  const sortedPeaks = candidates
    .map((c) => {
      let q = 0;
      for (let j = c.inspStart; j < c.inspEnd; j++) {
        if (flowData[j]! > q) q = flowData[j]!;
      }
      return q;
    })
    .sort((a, b) => a - b);
  const bootstrapAnchor = sortedPeaks[Math.min(sortedPeaks.length - 1, Math.floor(sortedPeaks.length * 0.75))]!;

  const accepted: Breath[] = [];
  const amplitudeSeries: Breath[] = [];
  // Rolling window of accepted breaths (onset time + peak) for the baseline.
  const window: { tSec: number; qPeak: number }[] = [];

  for (const c of candidates) {
    const tSec = c.inspStart / samplingRate;
    while (window.length > 0 && tSec - window[0]!.tSec > BASELINE_WINDOW_SEC) window.shift();

    let baseline: number;
    if (window.length >= BASELINE_MIN_BREATHS) {
      baseline = median(window.map((w) => w.qPeak));
    } else if (accepted.length >= BASELINE_MIN_BREATHS) {
      // Window starved (e.g. after an apneic gap): fall back to the last
      // accepted breaths rather than the night-level anchor.
      baseline = median(accepted.slice(-BASELINE_MIN_BREATHS).map((b) => b.qPeak));
    } else {
      baseline = bootstrapAnchor;
    }

    // Peak flow within the raw candidate (first maximum, as before).
    let qPeak = 0;
    let peakIdx = c.inspStart;
    for (let j = c.inspStart; j < c.inspEnd; j++) {
      if (flowData[j]! > qPeak) {
        qPeak = flowData[j]!;
        peakIdx = j;
      }
    }

    // Onset refinement: walk BACK from the peak to the last sample at or
    // below the confirmation floor. When leading oscillation merged into
    // this segment, that sample sits in the valley between the oscillation
    // hump and the true rise; on a clean breath no such sample exists and
    // the onset stays at the zero crossing. (Searching forward for the
    // first sample above the floor would stop at the oscillation hump.)
    // Skipped when the whole excursion sits below the floor (a deep
    // hypopneic breath must not be truncated to its own peak).
    const confirmThreshold = Math.max(ONSET_FLOOR_LMIN, ONSET_CONFIRM_FRACTION * baseline);
    let onset = c.inspStart;
    if (qPeak > confirmThreshold) {
      for (let j = peakIdx; j > c.inspStart; j--) {
        if (flowData[j - 1]! <= confirmThreshold) {
          onset = j;
          break;
        }
      }
    }

    const inspFlow = flowData.subarray(onset, c.inspEnd);
    if (inspFlow.length < minInspSamples) continue;

    // Flow at 50% of Ti
    const midIdx = Math.floor(inspFlow.length / 2);
    const qMid = inspFlow[midIdx]!;

    const ti = inspFlow.length / samplingRate;
    const tPeakTi = ti > 0 ? ((peakIdx - onset) / samplingRate) / ti : 0;

    const breath: Breath = {
      inspStart: onset,
      inspEnd: c.inspEnd,
      expStart: c.expStart,
      expEnd: c.expEnd,
      inspFlow,
      qPeak,
      qMid,
      ti,
      tPeakTi,
      ned: 0,
      fi: 0,
      isMShape: false,
      isEarlyPeakFL: false,
    };

    if (qPeak >= AMPLITUDE_GATE_FRACTION * baseline) {
      accepted.push(breath);
      amplitudeSeries.push(breath);
      window.push({ tSec: onset / samplingRate, qPeak });
    } else if (ti >= BREATH_SLOT_MIN_TI_SEC) {
      // Sub-gate but breath-length: a candidate deep hypopneic breath.
      // Visible to the amplitude detectors only (panel amendment, #421).
      amplitudeSeries.push(breath);
    }
    // Short sub-gate candidates are phantoms: invisible everywhere.
  }

  return { accepted, amplitudeSeries };
}

// ============================================================
// Per-breath metric computation
// ============================================================
function computeBreathMetrics(breath: Breath, samplingRate: number): void {
  const { inspFlow, qPeak, qMid, tPeakTi } = breath;

  // NED = (Qpeak - Qmid) / Qpeak × 100
  breath.ned = qPeak > 0 ? ((qPeak - qMid) / qPeak) * 100 : 0;

  // Flatness Index = mean_insp / peak_insp
  let sum = 0;
  for (let i = 0; i < inspFlow.length; i++) {
    sum += inspFlow[i]!;
  }
  const meanFlow = inspFlow.length > 0 ? sum / inspFlow.length : 0;
  breath.fi = qPeak > 0 ? meanFlow / qPeak : 0;

  // M-shape detection: valley < 80% Qpeak between 25-75% Ti
  breath.isMShape = detectMShape(inspFlow, qPeak, samplingRate);

  // Early peak FL: Tpeak/Ti > 0.45
  breath.isEarlyPeakFL = tPeakTi > 0.45;
}

// ============================================================
// M-shape detection
// Bi-modal inspiration with valley < 80% of Qpeak in middle 50%
// ============================================================
function detectMShape(inspFlow: Float32Array, qPeak: number, samplingRate: number): boolean {
  const len = inspFlow.length;
  if (len < scaledSamples(M_SHAPE_MIN_SAMPLES, samplingRate)) return false;

  const start25 = Math.floor(len * 0.25);
  const end75 = Math.floor(len * 0.75);
  const threshold = qPeak * 0.8;

  // Look for a valley below threshold in the middle 50%
  let minInMiddle = qPeak;
  for (let i = start25; i < end75; i++) {
    if (inspFlow[i]! < minInMiddle) minInMiddle = inspFlow[i]!;
  }

  if (minInMiddle < threshold) {
    // Verify there are peaks on both sides of the valley
    let valleyIdx = start25;
    for (let i = start25; i < end75; i++) {
      if (inspFlow[i]! === minInMiddle) {
        valleyIdx = i;
        break;
      }
    }

    let leftPeak = 0;
    for (let i = 0; i < valleyIdx; i++) {
      if (inspFlow[i]! > leftPeak) leftPeak = inspFlow[i]!;
    }

    let rightPeak = 0;
    for (let i = valleyIdx; i < len; i++) {
      if (inspFlow[i]! > rightPeak) rightPeak = inspFlow[i]!;
    }

    // Both sides must have peaks above the threshold
    return leftPeak > threshold && rightPeak > threshold;
  }

  return false;
}

// ============================================================
// RERA Sequence Detection
// Finds runs of 3-15 breaths with flow limitation features
// ============================================================
function detectRERASequences(
  breaths: Breath[],
  samplingRate: number
): RERACandidate[] {
  const reras: RERACandidate[] = [];
  const minRunLength = 3;
  const maxRunLength = 15;

  let runStart = -1;

  for (let i = 0; i < breaths.length; i++) {
    const isFL = breaths[i]!.ned > 20 || breaths[i]!.fi >= 0.85;

    if (isFL) {
      if (runStart === -1) runStart = i;
    } else {
      if (runStart >= 0) {
        const runLen = i - runStart;
        if (runLen >= minRunLength && runLen <= maxRunLength) {
          const candidate = evaluateRERACandidate(breaths, runStart, i, samplingRate);
          if (candidate) reras.push(candidate);
        }
        runStart = -1;
      }
    }
  }

  // Handle run extending to end
  if (runStart >= 0) {
    const runLen = breaths.length - runStart;
    if (runLen >= minRunLength && runLen <= maxRunLength) {
      const candidate = evaluateRERACandidate(breaths, runStart, breaths.length, samplingRate);
      if (candidate) reras.push(candidate);
    }
  }

  return reras;
}

function evaluateRERACandidate(
  breaths: Breath[],
  start: number,
  end: number,
  samplingRate: number
): RERACandidate | null {
  const seqBreaths = breaths.slice(start, end);
  const breathCount = seqBreaths.length;

  // Compute NED slope across sequence (linear regression on NED)
  let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;
  for (let i = 0; i < breathCount; i++) {
    sumX += i;
    sumY += seqBreaths[i]!.ned;
    sumXY += i * seqBreaths[i]!.ned;
    sumXX += i * i;
  }
  const nedSlope =
    breathCount > 1
      ? (breathCount * sumXY - sumX * sumY) / (breathCount * sumXX - sumX * sumX)
      : 0;

  // Check recovery: next breath NED < 10%
  const hasRecovery = end < breaths.length && breaths[end]!.ned < 10;

  // Check sigh: post-sequence Qpeak > 1.5× sequence mean Qpeak
  let meanQPeak = 0;
  for (const b of seqBreaths) meanQPeak += b.qPeak;
  meanQPeak /= breathCount;

  const hasSigh = end < breaths.length && breaths[end]!.qPeak > 1.5 * meanQPeak;

  // Max NED in sequence
  let maxNED = 0;
  for (const b of seqBreaths) {
    if (b.ned > maxNED) maxNED = b.ned;
  }

  // RERA candidate criteria:
  // slope > 0.5 OR (recovery + sigh) OR sustained NED > 34%
  const isRERA = nedSlope > 0.5 || (hasRecovery && hasSigh) || maxNED > 34;

  if (!isRERA) return null;

  const startSec = breaths[start]!.inspStart / samplingRate;
  const endSec = breaths[end - 1]!.expEnd / samplingRate;
  const durationSec = endSec - startSec;

  return {
    startBreathIdx: start,
    endBreathIdx: end - 1,
    breathCount,
    nedSlope,
    hasRecovery,
    hasSigh,
    maxNED,
    startSec,
    durationSec,
  };
}

// ============================================================
// Respiratory Disruption Index (RDI-est)
// Estimates respiratory disruptions from flow data only.
// Requires preceding flow limitation (NED >= 20% or FI >= 0.85)
// followed by a spike in BOTH respiratory rate AND tidal volume,
// consistent with a recovery breath after flow-limited breathing.
//
// This is NOT equivalent to PSG arousal index (which requires EEG).
// Respiratory-only methods typically detect 2-3x more events than
// EEG-confirmed arousals (Mansour et al. 2019, Jordan et al. 2011).
// ============================================================
function computeEAI(breaths: Breath[], samplingRate: number): number {
  if (breaths.length < 10) return 0;

  // Compute per-breath respiratory rate, tidal volume, and FL status
  const breathData: { time: number; rate: number; volume: number; isFL: boolean }[] = [];

  for (let i = 1; i < breaths.length; i++) {
    const prev = breaths[i - 1]!;
    const curr = breaths[i]!;

    // Breath period = time from one insp start to next
    const period = (curr.inspStart - prev.inspStart) / samplingRate;
    if (period <= 0 || period > 30) continue; // skip invalid

    const rate = 60 / period; // breaths per minute

    // Tidal volume = integral of inspiratory flow
    let volume = 0;
    for (let j = 0; j < curr.inspFlow.length; j++) {
      volume += curr.inspFlow[j]! / samplingRate;
    }

    // Flow limitation: NED >= 20% or FI >= 0.85
    const isFL = curr.ned >= 20 || curr.fi >= 0.85;

    breathData.push({
      time: curr.inspStart / samplingRate,
      rate,
      volume,
      isFL,
    });
  }

  if (breathData.length < 10) return 0;

  const BASELINE_WINDOW = 120; // seconds
  const RATE_THRESHOLD = 0.35; // 35% rate increase (raised to reduce over-detection vs PSG)
  const VOLUME_THRESHOLD = 0.50; // 50% volume increase (raised to reduce over-detection vs PSG)
  const REFRACTORY = 30; // seconds between events
  const MIN_FL_PRECEDING = 2; // minimum flow-limited breaths before spike

  let arousalCount = 0;
  let lastArousalTime = -Infinity;

  for (let i = 0; i < breathData.length; i++) {
    const current = breathData[i]!;

    // Check for preceding flow limitation: >= MIN_FL_PRECEDING of
    // the last 5 breaths must be flow-limited
    let flCount = 0;
    for (let k = Math.max(0, i - 5); k < i; k++) {
      if (breathData[k]!.isFL) flCount++;
    }
    if (flCount < MIN_FL_PRECEDING) continue;

    // Compute rolling baseline from preceding window
    let rateSum = 0, volSum = 0, count = 0;
    for (let j = i - 1; j >= 0; j--) {
      if (current.time - breathData[j]!.time > BASELINE_WINDOW) break;
      rateSum += breathData[j]!.rate;
      volSum += breathData[j]!.volume;
      count++;
    }

    if (count < 5) continue; // need minimum baseline

    const baseRate = rateSum / count;
    const baseVol = volSum / count;

    const rateSpike = baseRate > 0 && (current.rate - baseRate) / baseRate > RATE_THRESHOLD;
    const volSpike = baseVol > 0 && (current.volume - baseVol) / baseVol > VOLUME_THRESHOLD;

    // Require BOTH rate AND volume spike (not OR)
    if (rateSpike && volSpike && current.time - lastArousalTime > REFRACTORY) {
      arousalCount++;
      lastArousalTime = current.time;
    }
  }

  const totalHours =
    (breathData[breathData.length - 1]!.time - breathData[0]!.time) / 3600;
  if (totalHours <= 0) return 0;

  return round2(arousalCount / totalHours);
}

// ============================================================
// Hypopnea & Brief Obstruction Detection (v0.7.0)
// Detects amplitude-drop events that NED shape analysis misses.
// ============================================================

const BASELINE_WINDOW_BREATHS = 30;
const DROP_THRESHOLD = 0.30; // 30% drop from baseline
const BRIEF_DROP_THRESHOLD = 0.40; // 40% drop for brief obstructions
const MIN_HYPOPNEA_DURATION_S = 10;
const COOLDOWN_BREATHS = 5;

function detectHypopneas(
  breaths: Breath[],
  samplingRate: number
): HypopneaDetectionResult {
  const empty: HypopneaDetectionResult = {
    hypopneas: [],
    briefObstructions: 0,
    briefObstructionH1: 0,
    briefObstructionH2: 0,
  };

  if (breaths.length < BASELINE_WINDOW_BREATHS + 5) return empty;

  const qPeaks = breaths.map((b) => b.qPeak);
  const totalSeconds =
    (breaths[breaths.length - 1]!.inspStart - breaths[0]!.inspStart) / samplingRate;
  const midTimeSec = totalSeconds / 2 + breaths[0]!.inspStart / samplingRate;

  const hypopneas: HypopneaEvent[] = [];
  let briefObstructions = 0;
  let briefObstructionH1 = 0;
  let briefObstructionH2 = 0;

  let i = BASELINE_WINDOW_BREATHS;

  while (i < breaths.length) {
    // Rolling baseline: median of previous N breaths (robust to outliers)
    const baselineStart = Math.max(0, i - BASELINE_WINDOW_BREATHS);
    const baselineSlice = qPeaks.slice(baselineStart, i);
    const baseline = median(baselineSlice);

    if (baseline < 0.1) {
      i++;
      continue;
    }

    const threshold = baseline * (1 - DROP_THRESHOLD);

    if (qPeaks[i]! < threshold) {
      // Start of potential event
      const eventStart = i;
      let j = i + 1;

      while (j < breaths.length && qPeaks[j]! < threshold) {
        j++;
      }

      const eventEnd = j - 1;
      const eventBreaths = breaths.slice(eventStart, eventEnd + 1);

      const durationS =
        (eventBreaths[eventBreaths.length - 1]!.inspStart - eventBreaths[0]!.inspStart) / samplingRate;

      // Mean drop from baseline
      let qPeakSum = 0;
      let nadirQpeak = Infinity;
      for (const b of eventBreaths) {
        qPeakSum += b.qPeak;
        if (b.qPeak < nadirQpeak) nadirQpeak = b.qPeak;
      }
      const meanEventQpeak = qPeakSum / eventBreaths.length;
      const meanDrop = ((baseline - meanEventQpeak) / baseline) * 100;

      // Max NED during event
      let maxNedDuring = 0;
      for (const b of eventBreaths) {
        if (b.ned > maxNedDuring) maxNedDuring = b.ned;
      }
      const nedVisible = maxNedDuring >= 34;

      const timestampS = eventBreaths[0]!.inspStart / samplingRate;
      const half: 'H1' | 'H2' = timestampS < midTimeSec ? 'H1' : 'H2';

      if (durationS >= MIN_HYPOPNEA_DURATION_S) {
        hypopneas.push({
          startBreathIdx: eventStart,
          endBreathIdx: eventEnd,
          nBreaths: eventBreaths.length,
          durationS: round2(durationS),
          timestampS: round2(timestampS),
          baselineQpeak: round2(baseline),
          nadirQpeak: round2(nadirQpeak),
          dropPct: round2(meanDrop),
          maxNedDuring: round2(maxNedDuring),
          nedVisible,
          half,
        });
      } else if (eventBreaths.length <= 2 && meanDrop > BRIEF_DROP_THRESHOLD * 100) {
        briefObstructions++;
        if (half === 'H1') briefObstructionH1++;
        else briefObstructionH2++;
      }

      // Skip cooldown
      i = j + COOLDOWN_BREATHS;
    } else {
      i++;
    }
  }

  return { hypopneas, briefObstructions, briefObstructionH1, briefObstructionH2 };
}

// ============================================================
// NED-invisible check for machine-reported events
// Maps EVE.edf timestamps to breath indices and checks NED
// ============================================================

function checkNedVisibilityForMachineEvents(
  machineEvents: readonly { onsetSec: number; durationSec: number }[],
  breaths: Breath[],
  samplingRate: number
): { nedInvisibleCount: number } {
  let nedInvisibleCount = 0;

  for (const event of machineEvents) {
    const eventStartSec = event.onsetSec;
    const eventEndSec = event.onsetSec + event.durationSec;

    // Find breaths that fall within the event window
    let maxNed = 0;
    let matchedBreaths = 0;

    for (const b of breaths) {
      const breathTimeSec = b.inspStart / samplingRate;
      if (breathTimeSec >= eventStartSec && breathTimeSec <= eventEndSec) {
        matchedBreaths++;
        if (b.ned > maxNed) maxNed = b.ned;
      }
    }

    // If no breaths matched or max NED < 34%, this event is NED-invisible
    if (matchedBreaths === 0 || maxNed < 34) {
      nedInvisibleCount++;
    }
  }

  return { nedInvisibleCount };
}

// ============================================================
// Amplitude Stability (v0.7.0)
// Epoch-level flow amplitude variability
// ============================================================

function computeAmplitudeStability(
  breaths: Breath[],
  samplingRate: number,
  totalSeconds: number
): AmplitudeStabilityResult {
  const empty: AmplitudeStabilityResult = { cvOverall: 0, cvMedianEpoch: 0, unstableEpochPct: 0 };

  if (breaths.length < BASELINE_WINDOW_BREATHS + 5) return empty;

  const qPeaks = breaths.map((b) => b.qPeak);

  // Overall CV
  const overallMean = mean(qPeaks);
  const overallStd = std(qPeaks, overallMean);
  const cvOverall = overallMean > 0 ? round2((overallStd / overallMean) * 100) : 0;

  // Epoch-level CV (5-minute epochs)
  const EPOCH_S = 300;
  const MIN_BREATHS_PER_EPOCH = 5;
  const UNSTABLE_CV_THRESHOLD = 25;

  const nEpochs = Math.ceil(totalSeconds / EPOCH_S);
  const epochCvs: number[] = [];
  let unstableEpochs = 0;

  for (let ep = 0; ep < nEpochs; ep++) {
    const t0 = ep * EPOCH_S;
    const t1 = t0 + EPOCH_S;

    // Find breaths in this epoch by timestamp
    const epochQPeaks: number[] = [];
    for (const b of breaths) {
      const breathTimeSec = b.inspStart / samplingRate;
      if (breathTimeSec >= t0 && breathTimeSec < t1) {
        epochQPeaks.push(b.qPeak);
      }
    }

    if (epochQPeaks.length < MIN_BREATHS_PER_EPOCH) continue;

    const epMean = mean(epochQPeaks);
    const epStd = std(epochQPeaks, epMean);
    const epCv = epMean > 0 ? (epStd / epMean) * 100 : 0;

    epochCvs.push(epCv);

    if (epCv > UNSTABLE_CV_THRESHOLD) {
      unstableEpochs++;
    }
  }

  const cvMedianEpoch = epochCvs.length > 0 ? round2(median(epochCvs)) : 0;
  const unstableEpochPct = epochCvs.length > 0
    ? round2((unstableEpochs / epochCvs.length) * 100)
    : 0;

  return { cvOverall, cvMedianEpoch, unstableEpochPct };
}

// ============================================================
// Night summary
// ============================================================
function summarize(
  breaths: Breath[],
  reras: RERACandidate[],
  totalSeconds: number,
  estimatedArousalIndex: number,
  hypopneaMetrics?: {
    count: number;
    index: number;
    source: 'machine' | 'algorithm';
    nedInvisibleCount: number;
    nedInvisiblePct: number;
    nedCheckedCount: number;
    meanDropPct: number;
    meanDurationS: number;
    h1Index: number;
    h2Index: number;
  },
  briefMetrics?: {
    count: number;
    index: number;
    h1Index: number;
    h2Index: number;
  },
  stabilityMetrics?: AmplitudeStabilityResult
): NEDResults {
  const breathCount = breaths.length;
  if (breathCount === 0) return emptyNEDResults();

  const neds = breaths.map((b) => b.ned);
  const fis = breaths.map((b) => b.fi);

  // Sort NED for percentiles
  const sortedNED = [...neds].sort((a, b) => a - b);

  const nedMean = mean(neds);
  // median() averages the two middle values on an even breath count; picking
  // sortedNED[length / 2] took the upper one alone (#292).
  const nedMedian = median(neds);
  const nedP95 = sortedNED[Math.floor(sortedNED.length * 0.95)]!;

  // Classification percentages
  let clearFL = 0;
  let borderline = 0;
  let fiFL85 = 0;
  let mShapeCount = 0;

  for (const b of breaths) {
    if (b.ned >= 34) clearFL++;
    else if (b.ned >= 10) borderline++;
    if (b.fi >= 0.85) fiFL85++;
    if (b.isMShape) mShapeCount++;
  }

  const nedClearFLPct = round2((clearFL / breathCount) * 100);
  const nedBorderlinePct = round2((borderline / breathCount) * 100);
  const fiMean = round2(mean(fis));
  const fiFL85Pct = round2((fiFL85 / breathCount) * 100);
  const tpeakMean = round2(mean(breaths.map((b) => b.tPeakTi)));
  const mShapePct = round2((mShapeCount / breathCount) * 100);

  // RERA index (per hour)
  const totalHours = totalSeconds / 3600;
  const reraCount = reras.length;
  const reraIndex = totalHours > 0 ? round2(reraCount / totalHours) : 0;

  // H1/H2 split (first half vs second half of breaths)
  const halfIdx = Math.floor(breathCount / 2);
  const h1Breaths = breaths.slice(0, halfIdx);
  const h2Breaths = breaths.slice(halfIdx);

  const h1NedMean = round2(mean(h1Breaths.map((b) => b.ned)));
  const h2NedMean = round2(mean(h2Breaths.map((b) => b.ned)));

  // Combined FL: NED ≥ 34% OR FI ≥ 0.85
  let combinedFL = 0;
  for (const b of breaths) {
    if (b.ned >= 34 || b.fi >= 0.85) combinedFL++;
  }
  const combinedFLPct = round2((combinedFL / breathCount) * 100);

  return {
    breathCount,
    breaths,
    nedMean: round2(nedMean),
    nedMedian: round2(nedMedian),
    nedP95: round2(nedP95),
    nedClearFLPct,
    nedBorderlinePct,
    fiMean,
    fiFL85Pct,
    tpeakMean,
    mShapePct,
    reraIndex,
    reraCount,
    reras,
    h1NedMean,
    h2NedMean,
    combinedFLPct,
    estimatedArousalIndex,

    // Hypopnea metrics (v0.7.0+)
    hypopneaCount: hypopneaMetrics?.count ?? 0,
    hypopneaIndex: hypopneaMetrics?.index ?? 0,
    hypopneaSource: hypopneaMetrics?.source ?? 'algorithm',
    hypopneaNedInvisibleCount: hypopneaMetrics?.nedInvisibleCount ?? 0,
    hypopneaNedInvisiblePct: hypopneaMetrics?.nedInvisiblePct ?? 0,
    hypopneaNedCheckedCount: hypopneaMetrics?.nedCheckedCount ?? 0,
    hypopneaMeanDropPct: hypopneaMetrics?.meanDropPct ?? 0,
    hypopneaMeanDurationS: hypopneaMetrics?.meanDurationS ?? 0,
    hypopneaH1Index: hypopneaMetrics?.h1Index ?? 0,
    hypopneaH2Index: hypopneaMetrics?.h2Index ?? 0,

    // Brief obstruction metrics (v0.7.0+)
    briefObstructionCount: briefMetrics?.count ?? 0,
    briefObstructionIndex: briefMetrics?.index ?? 0,
    briefObstructionH1Index: briefMetrics?.h1Index ?? 0,
    briefObstructionH2Index: briefMetrics?.h2Index ?? 0,

    // Amplitude stability metrics (v0.7.0+)
    amplitudeCvOverall: stabilityMetrics?.cvOverall ?? 0,
    amplitudeCvMedianEpoch: stabilityMetrics?.cvMedianEpoch ?? 0,
    unstableEpochPct: stabilityMetrics?.unstableEpochPct ?? 0,
  };
}

// --- Helpers ---
function mean(arr: number[]): number {
  if (arr.length === 0) return 0;
  let sum = 0;
  for (const v of arr) sum += v;
  return sum / arr.length;
}

function std(arr: number[], avg?: number): number {
  if (arr.length < 2) return 0;
  const m = avg ?? mean(arr);
  let sumSq = 0;
  for (const v of arr) {
    const d = v - m;
    sumSq += d * d;
  }
  return Math.sqrt(sumSq / arr.length);
}

function median(arr: number[]): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return (sorted[mid - 1]! + sorted[mid]!) / 2;
  }
  return sorted[mid]!;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function emptyNEDResults(): NEDResults {
  return {
    breathCount: 0,
    breaths: [],
    nedMean: 0,
    nedMedian: 0,
    nedP95: 0,
    nedClearFLPct: 0,
    nedBorderlinePct: 0,
    fiMean: 0,
    fiFL85Pct: 0,
    tpeakMean: 0,
    mShapePct: 0,
    reraIndex: 0,
    reraCount: 0,
    h1NedMean: 0,
    h2NedMean: 0,
    combinedFLPct: 0,
    estimatedArousalIndex: 0,
    hypopneaCount: 0,
    hypopneaIndex: 0,
    hypopneaSource: 'algorithm',
    hypopneaNedInvisibleCount: 0,
    hypopneaNedInvisiblePct: 0,
    hypopneaNedCheckedCount: 0,
    hypopneaMeanDropPct: 0,
    hypopneaMeanDurationS: 0,
    hypopneaH1Index: 0,
    hypopneaH2Index: 0,
    briefObstructionCount: 0,
    briefObstructionIndex: 0,
    briefObstructionH1Index: 0,
    briefObstructionH2Index: 0,
    amplitudeCvOverall: 0,
    amplitudeCvMedianEpoch: 0,
    unstableEpochPct: 0,
  };
}
