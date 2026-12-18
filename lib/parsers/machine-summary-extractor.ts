// ============================================================
// AirwayLab — Machine Summary Stats Extractor from STR.edf
// Extracts non-S.* channels: AHI, leak, breathing stats, faults.
// Separate from settings-extractor.ts to minimize protected module changes.
// ============================================================

import type { MachineSummaryStats } from '../types';
import { parseSTR } from './edf-parser';

interface DailySummary {
  [date: string]: MachineSummaryStats;
}

/** Signal label to MachineSummaryStats field mapping */
export const SIGNAL_MAP: Record<string, keyof MachineSummaryStats> = {
  'AHI': 'ahi',
  'HI': 'hi',
  'OAI': 'oai',
  'CAI': 'cai',
  'UAI': 'uai',
  'RIN': 'reraIndex',
  'CSR': 'csrPercentage',
  'Leak.50': 'leak50',
  'Leak.70': 'leak70',
  'Leak.95': 'leak95',
  'Leak.Max': 'leakMax',
  'MinVent.50': 'minVent50',
  'MinVent.95': 'minVent95',
  'RespRate.50': 'respRate50',
  'RespRate.95': 'respRate95',
  'TidVol.50': 'tidVol50',
  'TidVol.95': 'tidVol95',
  'Ti.50': 'ti50',
  'Ti.95': 'ti95',
  'IERatio.50': 'ieRatio50',
  'SpontCyc%': 'spontCycPct',
  'TgtIPAP.50': 'tgtIpap50',
  'TgtIPAP.95': 'tgtIpap95',
  'TgtEPAP.50': 'tgtEpap50',
  'TgtEPAP.95': 'tgtEpap95',
  'MaskPress.50': 'maskPress50',
  'MaskPress.95': 'maskPress95',
  'MaskPress.Max': 'maskPressMax',
  'Duration': 'durationMin',
  'MaskEvents': 'maskEvents',
  'SpO2.50': 'spo2_50',
  'SpO2.95': 'spo2_95',
  'AmbHumidity.50': 'ambHumidity50',
};

export const FAULT_SIGNALS: Record<string, keyof MachineSummaryStats> = {
  'Fault.Device': 'faultDevice',
  'Fault.Alarm': 'faultAlarm',
  'Fault.Humidifier': 'faultHumidifier',
  'Fault.HeatedTube': 'faultHeatedTube',
};

// #545: Leak.* is declared in L/s in STR.edf and TidVol.* in L, but every
// consumer (Trends tab, CSV/forum export, AI insights, research contribution)
// expects L/min and mL, same as the per-night PLD channels already convert
// (lib/parsers/pld-parser.ts). The summary extractor never applied that
// conversion, so leak read 60x and tidal volume 1000x too small. MinVent.* and
// RespRate.* already declare the unit the app expects — leave them alone.
const LEAK_FIELDS = new Set<keyof MachineSummaryStats>(['leak50', 'leak70', 'leak95', 'leakMax']);
const TIDVOL_FIELDS = new Set<keyof MachineSummaryStats>(['tidVol50', 'tidVol95']);

/**
 * Conversion factor for a leak or tidal volume summary signal, decided only by
 * the unit text the EDF header declares — never by magnitude (#545: "do not
 * guess a gain"). Returns `unrecognized: true` (S2: caller stores null, never
 * the unconverted value) for a declared unit that is neither the source nor
 * the target unit, including an empty string. Fields outside LEAK_FIELDS /
 * TIDVOL_FIELDS (e.g. MinVent, RespRate) are always `unrecognized: false`,
 * factor 1 — they already declare the unit the app expects.
 */
function unitConversionFactor(
  field: keyof MachineSummaryStats,
  physicalDimension: string
): { factor: number; unrecognized: boolean } {
  const unit = physicalDimension.toLowerCase().trim();
  if (LEAK_FIELDS.has(field)) {
    if (unit === 'l/s' || unit === 'l/sec') return { factor: 60, unrecognized: false };
    if (unit === 'l/min') return { factor: 1, unrecognized: false };
    return { factor: 1, unrecognized: true };
  }
  if (TIDVOL_FIELDS.has(field)) {
    if (unit === 'l') return { factor: 1000, unrecognized: false };
    if (unit === 'ml') return { factor: 1, unrecognized: false };
    return { factor: 1, unrecognized: true };
  }
  return { factor: 1, unrecognized: false };
}

/**
 * #1115: MaskOn and MaskOff are not one value per day like every other summary
 * signal. Each day record holds several slots (10 on ResMed), and each slot is
 * a clock time in minutes counted from local noon of the record date, not a
 * duration; -1 marks an unused slot. Reading them by the day index pulled
 * slot i of the flattened array, i.e. another day's value.
 *
 * Returns the day's first mask-on and last mask-off clock time, or null for
 * both when the slots do not form clean on/off pairs in time order (unequal
 * counts, a mask-off before its mask-on, overlapping sessions, a value outside
 * 0 to 1440). Blank is honest; a guessed pairing is not.
 */
export function readMaskClockTimes(
  onSlots: number[],
  offSlots: number[]
): { maskOnMin: number | null; maskOffMin: number | null } {
  const blank = { maskOnMin: null, maskOffMin: null };
  const used = (v: number | undefined): v is number =>
    v !== undefined && !isNaN(v) && v >= 0;
  const on = onSlots.filter(used);
  const off = offSlots.filter(used);
  if (on.length === 0 || on.length !== off.length) return blank;
  let previousOff = -Infinity;
  for (let k = 0; k < on.length; k++) {
    const start = on[k]!;
    const end = off[k]!;
    if (start > 1440 || end > 1440) return blank;
    if (start < previousOff || end < start) return blank;
    previousOff = end;
  }
  return { maskOnMin: on[0]!, maskOffMin: off[off.length - 1]! };
}

/** Type-safe dynamic field setters for MachineSummaryStats */
type NumericFields = { [K in keyof MachineSummaryStats]: MachineSummaryStats[K] extends number | null ? K : never }[keyof MachineSummaryStats];
type BooleanFields = { [K in keyof MachineSummaryStats]: MachineSummaryStats[K] extends boolean ? K : never }[keyof MachineSummaryStats];

function setNumericField(summary: MachineSummaryStats, field: keyof MachineSummaryStats, value: number): void {
  (summary[field as NumericFields] as number | null) = value;
}
function setBooleanField(summary: MachineSummaryStats, field: keyof MachineSummaryStats, value: boolean): void {
  (summary[field as BooleanFields] as boolean) = value;
}

function makeEmptySummary(): MachineSummaryStats {
  return {
    ahi: null, hi: null, oai: null, cai: null, uai: null,
    reraIndex: null, csrPercentage: null,
    leak50: null, leak70: null, leak95: null, leakMax: null,
    minVent50: null, minVent95: null,
    respRate50: null, respRate95: null,
    tidVol50: null, tidVol95: null,
    ti50: null, ti95: null,
    ieRatio50: null, spontCycPct: null,
    tgtIpap50: null, tgtIpap95: null,
    tgtEpap50: null, tgtEpap95: null,
    maskPress50: null, maskPress95: null, maskPressMax: null,
    durationMin: null, maskOnMin: null, maskOffMin: null, maskEvents: null,
    spo2_50: null, spo2_95: null,
    faultDevice: false, faultAlarm: false,
    faultHumidifier: false, faultHeatedTube: false,
    anyFault: false,
    ambHumidity50: null,
  };
}

/** A leak or tidal volume signal whose declared unit the extractor does not know (#1131). */
export interface UnrecognizedSummaryUnit {
  /** STR signal label, e.g. 'Leak.95'. */
  signal: string;
  /** The unit text the header declares, trimmed (may be empty). */
  unit: string;
}

export interface MachineSummaryExtraction {
  days: DailySummary;
  /** One entry per signal and unit pair stored blank because of its unit. */
  unrecognizedUnits: UnrecognizedSummaryUnit[];
}

/**
 * Extract daily machine summary statistics from an STR.edf buffer.
 * Returns a map of date string (YYYY-MM-DD) -> MachineSummaryStats.
 * Reads all non-S.* channels that the settings extractor ignores.
 */
export function extractMachineSummary(
  strBuffer: ArrayBuffer,
  deviceModel: string
): DailySummary {
  return extractMachineSummaryWithUnits(strBuffer, deviceModel).days;
}

/**
 * Same values as extractMachineSummary, plus the leak or tidal volume signals
 * stored blank because of an unknown unit, so the worker can report them
 * (#1131). Before this, the only trace was a console warning.
 */
export function extractMachineSummaryWithUnits(
  strBuffer: ArrayBuffer,
  _deviceModel: string
): MachineSummaryExtraction {
  const { signals, startDateTime } = parseSTR(strBuffer);
  const result: DailySummary = {};
  const unrecognizedUnits: UnrecognizedSummaryUnit[] = [];
  // #545 S2: dedup key is signalLabel + the declared unit text, so a STR
  // header's unrecognized unit warns once for this file, not once per day
  // (the same signal/unit pair repeats for every date record).
  const warnedUnrecognizedUnits = new Set<string>();

  const findSignal = (label: string) =>
    signals.find((s) => s.label === label);

  const dateSignal = findSignal('Date');
  if (!dateSignal) return { days: result, unrecognizedUnits };

  const dates = dateSignal.physicalValues;
  let firstDateNum: number | null = null;

  for (let i = 0; i < dates.length; i++) {
    const dateNum = Math.round(dates[i]!);
    if (firstDateNum === null) firstDateNum = dateNum;

    const daysDiff = dateNum - firstDateNum;
    const d = new Date(startDateTime.getTime() + daysDiff * 86400000);
    const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

    // #1137: a day the machine never wrote real values for has every summary
    // channel at the raw -1 "no data" reading. Leave that date out entirely,
    // so a night recorded on it gets no machine summary instead of an empty
    // row (which would read as zero events). A day with at least one real
    // reading is kept as before. Fault channels are not counted: they read
    // as set on no-data days (#1116). A signal with several samples per day
    // record (MaskOn/MaskOff carry 10 slots) is judged on this record's own
    // slots, i * spr to (i + 1) * spr, never on index i of the flat array.
    // MaskOn/MaskOff left SIGNAL_MAP in #1115 but still count as a reading.
    const daySlots = (s: (typeof signals)[number]): number[] => {
      const spr = Math.max(1, s.numSamples);
      return s.digitalValues.slice(i * spr, (i + 1) * spr);
    };
    const presentNumeric = [...Object.keys(SIGNAL_MAP), 'MaskOn', 'MaskOff']
      .map((label) => findSignal(label))
      .filter((s): s is NonNullable<typeof s> => s !== undefined && daySlots(s).length > 0);
    if (presentNumeric.length > 0 && presentNumeric.every((s) => daySlots(s).every((v) => v === -1))) {
      continue;
    }

    const summary = makeEmptySummary();

    // Extract numeric signals
    for (const [signalLabel, field] of Object.entries(SIGNAL_MAP)) {
      const sig = findSignal(signalLabel);
      if (!sig) continue;
      const val = sig.physicalValues[i];
      if (val === undefined || isNaN(val)) continue;

      // #545, #1116: ResMed's "no data that night" sentinel is a raw digital
      // reading of -1, which the normal digital-to-physical scaling turns into
      // a small negative (e.g. -0.02 for a 0-2 L/s leak channel), or exactly -1
      // on a unity-gain channel such as SpO2. It is never a measurement, so it
      // stays null for every summary field. Checked before the event-index
      // clamp, which would otherwise turn it into an AHI of 0.
      if (sig.digitalValues[i] === -1) {
        continue; // field stays null (makeEmptySummary default)
      }

      // Event indices: clamp to >= 0 (digital-to-physical can produce small negatives)
      const isEventIndex = ['ahi', 'hi', 'oai', 'cai', 'uai'].includes(field);
      const clamped = isEventIndex ? Math.max(0, val) : val;

      const { factor, unrecognized } = unitConversionFactor(field, sig.physicalDimension);
      if (unrecognized) {
        // #545 S2: fail closed — an unrecognized unit means the extractor
        // cannot know the right factor, so it stores null, never a guess.
        const warnKey = `${signalLabel}:${sig.physicalDimension}`;
        if (!warnedUnrecognizedUnits.has(warnKey)) {
          warnedUnrecognizedUnits.add(warnKey);
          unrecognizedUnits.push({ signal: signalLabel, unit: sig.physicalDimension.trim() });
          console.warn(`[machine-summary] ${signalLabel} declared unrecognized unit "${sig.physicalDimension.trim()}", storing null instead of guessing`);
        }
        continue; // field stays null (makeEmptySummary default)
      }
      const converted = clamped * factor;

      // Round to 2 decimal places
      setNumericField(summary, field, Math.round(converted * 100) / 100);
    }

    // #1115: mask clock times, read from this day's own slots
    const maskOnSig = findSignal('MaskOn');
    const maskOffSig = findSignal('MaskOff');
    if (maskOnSig && maskOffSig) {
      const slotsOf = (sig: typeof maskOnSig) => {
        const perDay = Math.max(1, sig.numSamples);
        return sig.digitalValues
          .slice(i * perDay, (i + 1) * perDay)
          .map((digital, k) => (digital === -1 ? -1 : sig.physicalValues[i * perDay + k]!));
      };
      const times = readMaskClockTimes(slotsOf(maskOnSig), slotsOf(maskOffSig));
      summary.maskOnMin = times.maskOnMin;
      summary.maskOffMin = times.maskOffMin;
    }

    // Extract fault flags
    for (const [signalLabel, field] of Object.entries(FAULT_SIGNALS)) {
      const sig = findSignal(signalLabel);
      if (!sig) continue;
      const val = sig.physicalValues[i];
      // #1116: a no-data day (digital -1) never reads as a fault. The flag
      // keeps its false default instead of being derived from the sentinel.
      if (val === undefined || isNaN(val) || sig.digitalValues[i] === -1) continue;
      setBooleanField(summary, field as keyof MachineSummaryStats, Math.round(val) !== 0);
    }

    summary.anyFault = summary.faultDevice || summary.faultAlarm ||
      summary.faultHumidifier || summary.faultHeatedTube;

    result[dateStr] = summary;
  }

  return { days: result, unrecognizedUnits };
}
