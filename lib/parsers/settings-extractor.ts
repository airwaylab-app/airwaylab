// ============================================================
// AirwayLab — Machine Settings Extractor from STR.edf
// Ported from VibeCoder75321/Multi-Night-Glasgow-Index-Analyzer
// ============================================================

import type { MachineSettings, StrRawDay } from '../types';
import { parseSTR } from './edf-parser';

interface DailySettings {
  [date: string]: MachineSettings;
}

/**
 * STR.edf `Mode` values, 10-series enum (AirSense 10 / AirCurve 10 / S9).
 * Format reference: OSCAR resmed_loader (GPL-3, used for the enum facts
 * only, no code copied). 2-5 are the fixed bilevel S/ST/T family. The
 * previous map was shifted by one from 6 upward, which is why field reports
 * saw VAuto as ASV, ASV as ASVAuto and ASVAuto as iVAPS (#306).
 */
const MODE_MAP_10: Record<number, string> = {
  0: 'CPAP',
  1: 'APAP',
  2: 'BiPAP',
  3: 'BiPAP',
  4: 'BiPAP',
  5: 'BiPAP',
  6: 'VAuto',
  7: 'ASV',
  8: 'ASVAuto',
  9: 'iVAPS',
  11: 'AutoSet', // AutoSet for Her
};

/**
 * 11-series (AirSense 11 / AirCurve 11) `Mode` values that differ from the
 * 10-series enum, same OSCAR reference: 3 is fixed CPAP (#655, AirSense 11
 * CPAP used to read as APAP), 2 is AutoSet for Her and 4 is fixed bilevel S
 * (the 10-series table would give 'BiPAP' for it too, but a device it could
 * not place used to fall through to 'Mode 4'). 0 is not documented
 * there; it keeps the CPAP label it always had. 7 and 8 follow the 10-series
 * enum, and VAuto devices are resolved by device family below.
 */
const MODE_MAP_11: Record<number, string> = {
  0: 'CPAP',
  1: 'APAP',
  2: 'AutoSet', // AutoSet for Her
  3: 'CPAP',
  4: 'BiPAP', // fixed bilevel S (OSCAR maps 11-series 4 to its 10-series S mode, #1863)
  7: 'ASV',
  8: 'ASVAuto',
};

/** Signal labels the reference loader ties to 11-series only (#1863). */
export const ELEVEN_SERIES_ONLY_LABELS = new Set([
  'S.S.Trigger', 'S.S.Cycle', 'S.S.EasyBreathe', 'S.S.RiseEnable', 'S.S.RiseTime', 'S.S.TiMax', 'S.S.TiMin',
]);

/**
 * True for an 11-series device (AirSense 11 / AirCurve 11). By product name,
 * or, when Identification only gave a numeric model number, by that number
 * being 39000 or higher (the same cut OSCAR's loader uses). An 'Unknown'
 * model cannot be placed and stays on the 10-series enum
 * (extractSettingsFromSignals adds a signal-label check).
 */
export function isResMedElevenSeries(deviceModel: string): boolean {
  if (/(airsense|aircurve)[\s_]?11/i.test(deviceModel)) return true;
  const trimmed = deviceModel.trim();
  return /^\d{5}$/.test(trimmed) && Number(trimmed) >= 39000;
}

/** 11-series by model, or, for an unplaced model, by an 11-series-only signal label (#1863). */
function isElevenSeriesCard(deviceModel: string, labels: string[]): boolean {
  return isResMedElevenSeries(deviceModel) ||
    (deviceModel === 'Unknown' && labels.some((l) => ELEVEN_SERIES_ONLY_LABELS.has(l)));
}

/**
 * Resolve a ResMed STR `Mode` value to a therapy-mode label for one device.
 * Device-family guards win over the enum for modes the device cannot run:
 * a VAuto device has no ASV modes (AirCurve 11 VAuto writes 8, the 10-series
 * enum puts VAuto at 6), and an ST-A has no ASVAuto (8/9 are iVAPS there).
 */
export function resolveResMedMode(
  modeNum: number,
  deviceModel: string,
  elevenSeries = isResMedElevenSeries(deviceModel),
): string {
  const model = deviceModel.replace(/[\s_]/g, '').toLowerCase();
  if (model.includes('vauto') && (modeNum === 6 || modeNum === 8)) return 'VAuto';
  if (model.includes('st-a') && (modeNum === 8 || modeNum === 9)) return 'iVAPS';
  const table = elevenSeries ? MODE_MAP_11 : MODE_MAP_10;
  return table[modeNum] ?? `Mode ${modeNum}`;
}

/** True when the day's STR `Mode` is AutoSet for Her (10-series 11, 11-series 2). */
function isAutoSetForHer(modeNum: number, elevenSeries: boolean): boolean {
  return elevenSeries ? modeNum === 2 : modeNum === 11;
}

const SENSITIVITY_MAP: Record<number, string> = {
  4: 'very high',
  3: 'high',
  2: 'medium',
  1: 'low',
  0: 'very low',
};

const MASK_MAP: Record<number, string> = {
  0: 'Pillows',
  1: 'Full Face',
  2: 'Nasal',
};

// The shared Trigger/Cycle table: 0 = very low ... 4 = very high, as the
// 10-series stores it (OSCAR's RMAS1x_Trigger/RMAS1x_Cycle options). 11-series
// values are one-based and are shifted onto this table first (#1733, see
// sensitivityLabelForSignal).
export function sensitivityLabel(value: number | undefined): string {
  if (value === undefined || value === null) return 'N/A';
  return SENSITIVITY_MAP[value] ?? String(value);
}

/**
 * Label one Trigger/Cycle value.
 *
 * 11-series (AirSense 11 / AirCurve 11, #1733): the value is one-based,
 * 1 = very low ... 5 = very high, whatever the header declares. OSCAR's
 * ResMed loader (gitlab.com/CrimsonNape/OSCAR-code, 2026-10) subtracts one
 * from S.S.* and S.VA.* Trigger/Cycle on every 11-series device before the
 * shared table, as it does for the other 11-series enum settings (enum facts
 * only, no code copied). Every captured card declares 0-16 for these
 * signals (#952), so the header cannot tell the two scales apart. The #975
 * reading (raw 3 = High on an AirCurve 11) came from the S.VA.* slot of an
 * S-mode night, read back when every AirCurve night used S.VA.*; that slot
 * stayed constant through four real setting changes (#631), so it was not
 * the value the user had set.
 *
 * Everything else (#513): when a signal declares exactly five steps starting
 * at 0 or 1, the label index is (value - physicalMin). Any other declared
 * range falls back to the absolute 0-4 map, so junk or sentinel ranges cannot
 * shift labels. No captured card declares such a range (#952), so in the
 * field this is the 10-series zero-based table OSCAR uses.
 */
export function sensitivityLabelForSignal(
  value: number | undefined,
  signal: { physicalMin: number; physicalMax: number } | undefined,
  elevenSeries = false,
): string {
  if (value === undefined || value === null) return 'N/A';
  const raw = Math.round(value);
  if (elevenSeries) return SENSITIVITY_MAP[raw - 1] ?? String(value);
  if (signal) {
    const min = Math.round(signal.physicalMin);
    const max = Math.round(signal.physicalMax);
    if ((min === 0 || min === 1) && max - min === 4) {
      return SENSITIVITY_MAP[raw - min] ?? String(value);
    }
  }
  return SENSITIVITY_MAP[raw] ?? String(value);
}

/** Signals already handled by typed fields — excluded from extendedSettings */
export const TYPED_SIGNAL_LABELS = new Set([
  'TgtIPAP.50', 'TgtEPAP.50', 'Mode', 'Date',
  'S.RiseTime', 'S.Trigger', 'S.Cycle', 'S.EasyBreathe',
  'S.EPR.Level', 'S.EPR.EPREnable', 'S.C.Press',
  'S.VA.Trigger', 'S.VA.Cycle', // AirCurve VAuto-specific signals
  'S.RampEnable', 'S.RampTime',
  'S.RampPress', 'S.VA.StartPress', 'S.C.StartPress', // ramp start pressure variants
  'S.Humid.Level', 'S.HumidLevel', 'S.HumLevel', // humidity level variants (firmware varies)
  'S.ClimateControl', 'S.Humid.Status',
  'S.TubeTemp', 'S.Tube.Temp', 'S.Temp', // tube temp variants (firmware varies)
  'S.Mask', 'S.SmartStart',
  'S.TiMax', 'S.TiMin',
]);

/** One STR signal as the extractor reads it: label, per-day values, declared range. */
export interface StrSignal {
  label: string;
  physicalValues: number[];
  physicalMin: number;
  physicalMax: number;
}

/**
 * Labels kept in a night's raw settings row (#1086) beyond the ones the
 * extractor actually read: the families a future translation fix is likely
 * to need. Untyped S.* signals are also stored in extendedSettings.
 */
const RAW_KEEP_PATTERN = /^(Mode|TgtIPAP|TgtEPAP|S\.(VA|S|BL|AS|A|AFH|C|EPR|AA)\.)/;
/** Signals whose declared range drives a label (sensitivity, #513). */
const RAW_RANGE_PATTERN = /Trigger|Cycle/i;

/**
 * Extract daily machine settings from an STR.edf buffer.
 * Returns a map of date string (YYYY-MM-DD) → MachineSettings.
 * Captures all S.* prefix signals into extendedSettings alongside typed fields.
 */
export function extractSettings(strBuffer: ArrayBuffer, deviceModel: string): DailySettings {
  return extractSettingsWithRaw(strBuffer, deviceModel).settings;
}

/**
 * extractSettings plus, per date, the raw STR row the settings were derived
 * from (#1086), so a later translation fix can be re-applied to a stored
 * night without the SD card (see retranslateSettings).
 */
export function extractSettingsWithRaw(
  strBuffer: ArrayBuffer,
  deviceModel: string
): { settings: DailySettings; raw: Record<string, StrRawDay> } {
  const { signals, startDateTime } = parseSTR(strBuffer);
  // Log all signal labels for discovery
  const allLabels = signals.map((s) => s.label);
  console.error(`[settings] STR.edf signals (${allLabels.length}): ${allLabels.join(', ')}`);
  const raw: Record<string, StrRawDay> = {};
  const settings = extractSettingsFromSignals(signals, startDateTime, deviceModel, raw);
  return { settings, raw };
}

/**
 * Re-derive a night's settings from its stored raw STR row with the current
 * translation code (#1086): the same extractor runs over the stored subset of
 * signals. The subset holds every signal the original extraction read, in
 * card order, so an unchanged translation reproduces the stored settings
 * exactly, and a fixed translation applies its fix. A fix that needs a signal
 * the row does not hold still needs the card. extendedSettings is not
 * rebuilt here (the row holds only part of it); callers keep the stored one.
 */
export function retranslateSettings(
  rawDay: StrRawDay,
  deviceModel: string,
  dateStr: string
): MachineSettings | null {
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return null;
  const startDateTime = new Date(y, m - 1, d);
  const signals: StrSignal[] = [
    { label: 'Date', physicalValues: [0], physicalMin: 0, physicalMax: 0 },
    ...rawDay.labels.map((label, i) => ({
      label,
      physicalValues: [rawDay.values[i] ?? NaN],
      physicalMin: rawDay.ranges[label]?.[0] ?? 0,
      physicalMax: rawDay.ranges[label]?.[1] ?? 0,
    })),
  ];
  const fresh = extractSettingsFromSignals(signals, startDateTime, deviceModel)[dateStr] ?? null;
  // A fixed-bilevel night needs its set EPAP/IPAP. Rows stored before S.BL.* was kept (10-series)
  // do not hold them, and the nightly medians would drift off the set value: the card is needed (#1863).
  if (fresh?.papMode === 'BiPAP' && rawDay.labels.some((l) => l.includes('TgtIPAP.50'))) {
    const prefix = isElevenSeriesCard(deviceModel, rawDay.labels) ? 'S.S.' : 'S.BL.';
    if (!rawDay.labels.includes(`${prefix}EPAP`) || !rawDay.labels.includes(`${prefix}IPAP`)) return null;
  }
  return fresh;
}

/** The extractor proper, over already-decoded STR signals. */
export function extractSettingsFromSignals(
  signals: StrSignal[],
  startDateTime: Date,
  deviceModel: string,
  rawOut?: Record<string, StrRawDay>
): DailySettings {
  const dailySettings: DailySettings = {};
  const allLabels = signals.map((s) => s.label);

  // AirCurve devices (10 and 11) share VAuto signal names; used for S.VA.* signal selection
  const isAirCurveDevice = deviceModel.replace(/\s/g, '').toLowerCase().includes('aircurve');
  // AirSense 11 — CPAP/APAP device. Uses same STR signal names as AirSense 10 per firmware audit.
  // Tracked separately for diagnostics and future AS11-specific handling.
  const isAS11 = /airsense[\s_]?11/i.test(deviceModel);
  // 11-series Trigger/Cycle and on/off switches are stored one-based (#1733, #1863).
  // Rule (unknown model only): 11-series if any 11-series-only label is present;
  // S.S.EPAP / S.S.IPAP alone are not proof.
  const elevenSeries = isElevenSeriesCard(deviceModel, allLabels);
  // On/off setting: 0 Off, 1 On on the 10-series; 1 Off, 2 On on the 11-series.
  const switchIsOn = (raw: number) => (elevenSeries ? Math.round(raw) >= 2 : Math.round(raw) !== 0);

  // Every label a lookup returned, so the raw row can keep exactly what this
  // extraction depended on (#1086).
  const usedLabels = new Set<string>();
  const track = <T extends StrSignal | undefined>(s: T): T => {
    if (s) usedLabels.add(s.label);
    return s;
  };
  const findSignal = (substring: string) =>
    track(signals.find((s) => s.label.includes(substring)));

  /** Find a signal by exact label match (avoids S.S.Trigger matching S.Trigger) */
  const findSignalExact = (label: string) =>
    track(signals.find((s) => s.label === label));

  // Core pressure signals
  const targetIPAP = findSignal('TgtIPAP.50');
  const targetEPAP = findSignal('TgtEPAP.50');
  const modeSignal = findSignal('Mode');
  const dateSignal = findSignal('Date');
  const riseTimeSignal = findSignal('S.RiseTime');
  // Trigger, Cycle and Ti exist per mode on AirCurve 11 cards: S.VA.* holds the
  // VAuto values and S.S.* the Spont (S mode) values, both present on the same
  // card (device diagnostics, 2026-09-29: 637 AirCurve 11 cards carry both).
  // AirCurve 10 cards carry only the unprefixed S.Trigger/S.Cycle/S.TiMax.
  // findSignal('S.Trigger') would match S.S.Trigger via substring, so AirCurve
  // selection uses exact labels and is resolved per day from the running mode
  // (#306): a fixed bilevel (S/ST/T) night reads S.S.*. So does a mode value
  // the enum does not document ("Mode N"), as a VAuto device can only run CPAP,
  // S or VAuto. Every other mode keeps the previous VAuto-first preference.
  const airCurveVariants = (name: string) => ({
    va: findSignalExact(`S.VA.${name}`),
    s: findSignalExact(`S.S.${name}`),
    generic: findSignal(`S.${name}`),
  });
  const pickAirCurveSignal = (
    v: ReturnType<typeof airCurveVariants>,
    papMode: string,
  ) => (papMode === 'BiPAP' || papMode.startsWith('Mode ')
    ? (v.s ?? v.va ?? v.generic)
    : (v.va ?? v.s ?? v.generic));
  const triggerVariants = airCurveVariants('Trigger');
  const cycleVariants = airCurveVariants('Cycle');
  const tiMaxVariants = airCurveVariants('TiMax');
  const tiMinVariants = airCurveVariants('TiMin');
  const easyBreatheSignal = findSignal('S.EasyBreathe');
  // S.EPR.LevelS is an alternate label seen in some AirSense 11 firmware versions
  const eprLevelSignal = findSignalExact('S.EPR.Level') ?? findSignalExact('S.EPR.LevelS');
  const eprEnableSignal = findSignal('S.EPR.EPREnable');
  const cpapPressSignal = findSignal('S.C.Press');
  // AirCurve VAuto's set pressure support (#1626). TgtIPAP.50 - TgtEPAP.50 is a difference of two
  // separate nightly medians, which drifts from the set PS (5.1 for a set 5 on the fixture card).
  const vaPressureSupportSignal = findSignalExact('S.VA.PS');
  // Fixed bilevel (S/ST/T): the set EPAP/IPAP of the running mode, S.S.* on the 11-series and
  // S.BL.* on the 10-series (#1863). TgtEPAP.50 / TgtIPAP.50 are nightly medians and drift off the set value.
  const bilevelPrefix = elevenSeries ? 'S.S.' : 'S.BL.';
  const bilevelEpapSignal = findSignalExact(`${bilevelPrefix}EPAP`);
  const bilevelIpapSignal = findSignalExact(`${bilevelPrefix}IPAP`);
  // AutoSet pressure range (#123). Labels confirmed on real cards in device
  // diagnostics (2026-09-29: S.AS.MinPress/MaxPress on 91 cards, S.A.* and
  // S.AFH.* on 5); OSCAR reads the same labels.
  const autoSetMinSignal = findSignalExact('S.AS.MinPress') ?? findSignalExact('S.A.MinPress');
  const autoSetMaxSignal = findSignalExact('S.AS.MaxPress') ?? findSignalExact('S.A.MaxPress');
  const forHerMinSignal = findSignalExact('S.AFH.MinPress');
  const forHerMaxSignal = findSignalExact('S.AFH.MaxPress');

  // Comfort/environment signals
  const rampEnableSignal = findSignal('S.RampEnable');
  const rampTimeSignal = findSignal('S.RampTime');
  // AirCurve 10 uses S.VA.StartPress; AirSense CPAP uses S.C.StartPress; legacy uses S.RampPress
  const rampPressSignal =
    findSignal('S.RampPress') ??
    findSignalExact('S.VA.StartPress') ??
    findSignalExact('S.C.StartPress');
  // Humidity signal name varies by firmware: S.Humid.Level → S.HumidLevel → S.HumLevel
  const humidLevelSignal =
    findSignal('S.Humid.Level') ??
    findSignal('S.HumidLevel') ??
    findSignalExact('S.HumLevel');
  const climateControlSignal = findSignal('S.ClimateControl') ?? findSignal('S.Humid.Status');
  // Tube temp signal name varies by firmware: S.TubeTemp → S.Tube.Temp → S.Temp
  // Use exact match for S.Temp to avoid matching S.TempEnable via substring
  const tubeTempSignal =
    findSignalExact('S.TubeTemp') ??
    findSignalExact('S.Tube.Temp') ??
    findSignalExact('S.Temp');
  const maskSignal = findSignal('S.Mask');
  const smartStartSignal = findSignal('S.SmartStart');

  // All remaining S.* signals for extendedSettings
  const extendedSignals = signals.filter(
    (s) => s.label.startsWith('S.') && !TYPED_SIGNAL_LABELS.has(s.label)
  );

  if (!dateSignal) return dailySettings;

  // Determine machine type
  const isAirCurve = !!(targetIPAP && targetEPAP);
  const isAirSense = !!(cpapPressSignal && eprLevelSignal && eprEnableSignal && !targetIPAP);

  if (!isAirCurve && !isAirSense) {
    if (isAS11) {
      console.error(`[settings] AirSense 11 detected but device type could not be determined from STR signals. Expected S.C.Press + S.EPR.Level + S.EPR.EPREnable. Found: ${allLabels.join(', ')}`);
    }
    return dailySettings;
  }

  const dates = dateSignal.physicalValues;
  // Signals kept in each day's raw row, in card order (#1086).
  const rawSignals = rawOut
    ? signals.filter((s) => s.label !== 'Date' && (usedLabels.has(s.label) || RAW_KEEP_PATTERN.test(s.label)))
    : [];

  // Compute pressure arrays
  let ipapValues: number[] = [];
  let epapValues: number[] = [];

  if (isAirCurve) {
    ipapValues = targetIPAP!.physicalValues.map((v) => Math.round(v * 10) / 10);
    epapValues = targetEPAP!.physicalValues.map((v) => Math.round(v * 10) / 10);
  } else if (isAirSense) {
    const cpapValues = cpapPressSignal!.physicalValues.map((v) => Math.round(v * 10) / 10);
    const eprLevels = eprLevelSignal!.physicalValues;
    const eprEnabled = eprEnableSignal!.physicalValues;

    ipapValues = cpapValues;
    epapValues = cpapValues.map((cp, i) => {
      const eprOn = switchIsOn(eprEnabled[i] ?? 0);
      const eprLevel = eprLevels[i] ?? 0;
      if (eprOn && eprLevel > 0) {
        return Math.round((cp - eprLevel) * 10) / 10;
      }
      return cp;
    });
  }

  const modeValues = modeSignal?.physicalValues ?? [];
  const riseTimeValues = riseTimeSignal?.physicalValues ?? [];
  const easyBreatheRaw = easyBreatheSignal?.physicalValues ?? [];

  // Date anchor: first date value maps to startDateTime
  let firstDateNum: number | null = null;

  const len = Math.min(dates.length, ipapValues.length, epapValues.length);
  for (let i = 0; i < len; i++) {
    const dateNum = Math.round(dates[i]!);
    if (firstDateNum === null) firstDateNum = dateNum;

    // Calculate date string from offset
    const daysDiff = dateNum - firstDateNum;
    const d = new Date(startDateTime.getTime() + daysDiff * 86400000);
    const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

    const ipap = ipapValues[i]!;
    const epap = epapValues[i]!;

    if (isNaN(ipap) || isNaN(epap) || ipap <= 0 || epap <= 0) continue;

    const modeNum = Math.round(modeValues[i] ?? 0);
    const easyBreatheOn = switchIsOn(easyBreatheRaw[i] ?? 0);
    const riseTimeRaw = riseTimeValues[i];
    // An AirSense runs no bilevel mode, and a 10-series AirSense never writes 2-5 (its
    // AutoSet for Her is 11). So on an AirSense card whose model came back 'Unknown', a
    // 2-5 is the 11-series enum: 3 is fixed CPAP, 2 AutoSet for Her (#2324). Read on the
    // 10-series table, a CPAP night turned into 'BiPAP' and logged a change nobody made.
    const dayElevenSeries = elevenSeries || (isAirSense && deviceModel === 'Unknown' && modeNum >= 2 && modeNum <= 5);
    const papMode = resolveResMedMode(modeNum, deviceModel, dayElevenSeries);
    // Non-AirCurve devices keep the substring match they always used.
    const triggerSignal = isAirCurveDevice ? pickAirCurveSignal(triggerVariants, papMode) : triggerVariants.generic;
    const cycleSignal = isAirCurveDevice ? pickAirCurveSignal(cycleVariants, papMode) : cycleVariants.generic;
    const tiMaxSignal = isAirCurveDevice ? pickAirCurveSignal(tiMaxVariants, papMode) : tiMaxVariants.generic;
    const tiMinSignal = isAirCurveDevice ? pickAirCurveSignal(tiMinVariants, papMode) : tiMinVariants.generic;
    const triggerRaw = triggerSignal?.physicalValues[i];
    const cycleRaw = cycleSignal?.physicalValues[i];

    // Comfort/environment values for this day
    const rampEnableRaw = rampEnableSignal?.physicalValues[i];
    const rampTimeRaw = rampTimeSignal?.physicalValues[i];
    const rampPressRaw = rampPressSignal?.physicalValues[i];
    const humidLevelRaw = humidLevelSignal?.physicalValues[i];
    const climateControlRaw = climateControlSignal?.physicalValues[i];
    const tubeTempRaw = tubeTempSignal?.physicalValues[i];
    const maskRaw = maskSignal?.physicalValues[i];
    const smartStartRaw = smartStartSignal?.physicalValues[i];
    const tiMaxRaw = tiMaxSignal?.physicalValues[i];
    const tiMinRaw = tiMinSignal?.physicalValues[i];

    // Catch-all for remaining S.* signals
    const extended: Record<string, number> = {};
    for (const sig of extendedSignals) {
      const val = sig.physicalValues[i];
      if (val !== undefined && !isNaN(val)) {
        extended[sig.label] = Math.round(val * 100) / 100;
      }
    }

    // AirSense auto modes (APAP/AutoSet): the prescribed range lives in the
    // AutoSet min/max signals, not S.C.Press (the fixed-CPAP signal). Read it
    // when the card carries a plausible pair for the running mode (#123);
    // otherwise keep the #1036 guard and mark the range untrusted rather than
    // presenting the collapsed S.C.Press value. Fixed CPAP and AirCurve
    // (real Tgt(I/E)PAP range signals) are unaffected.
    const isAutoMode = isAirSense && (papMode === 'APAP' || papMode === 'AutoSet');
    let dayEpap = epap;
    let dayIpap = ipap;
    let dayPressureSupport = Math.round((ipap - epap) * 10) / 10;
    let untrustedAutoSetRange = false;
    if (isAutoMode) {
      const forHer = isAutoSetForHer(modeNum, dayElevenSeries);
      const minRaw = (forHer ? forHerMinSignal : autoSetMinSignal)?.physicalValues[i];
      const maxRaw = (forHer ? forHerMaxSignal : autoSetMaxSignal)?.physicalValues[i];
      const plausible =
        minRaw !== undefined && maxRaw !== undefined &&
        Number.isFinite(minRaw) && Number.isFinite(maxRaw) &&
        minRaw >= 3 && maxRaw <= 25 && minRaw <= maxRaw;
      if (plausible) {
        dayEpap = Math.round(minRaw * 10) / 10;
        dayIpap = Math.round(maxRaw * 10) / 10;
        // No pressure support on APAP. S.C.Press-derived epap/ipap differ only
        // by the EPR level, which is what this field carried before.
        dayPressureSupport = Math.round((ipap - epap) * 10) / 10;
      } else {
        untrustedAutoSetRange = true;
      }
    }

    // VAuto runs one fixed pressure support on top of the auto EPAP: read the setting, keep the
    // median difference only when the card has no plausible value.
    if (isAirCurve && papMode === 'VAuto') {
      const setPs = vaPressureSupportSignal?.physicalValues[i];
      if (setPs !== undefined && Number.isFinite(setPs) && setPs >= 0 && setPs <= 25) {
        dayPressureSupport = Math.round(setPs * 10) / 10;
      }
    }

    // Fixed bilevel shows the set pressures; the medians stay the fallback when the card has no set
    // signal for this mode. Never another mode's slots (S.VA.* on an S night) (#1863).
    if (isAirCurve && papMode === 'BiPAP') {
      const setEpap = bilevelEpapSignal?.physicalValues[i];
      const setIpap = bilevelIpapSignal?.physicalValues[i];
      if (
        setEpap !== undefined && setIpap !== undefined &&
        Number.isFinite(setEpap) && Number.isFinite(setIpap) && setEpap > 0 && setIpap >= setEpap
      ) {
        dayEpap = Math.round(setEpap * 10) / 10;
        dayIpap = Math.round(setIpap * 10) / 10;
        dayPressureSupport = Math.round((dayIpap - dayEpap) * 10) / 10;
      }
    }

    dailySettings[dateStr] = {
      deviceModel,
      epap: dayEpap,
      ipap: dayIpap,
      pressureSupport: dayPressureSupport,
      papMode,
      riseTime: easyBreatheOn ? null : (riseTimeRaw !== undefined ? Math.round(riseTimeRaw) : null),
      // 11-series values are one-based (#1733); otherwise the header-declared
      // origin (#513) or the absolute 0-4 map.
      trigger: sensitivityLabelForSignal(triggerRaw, triggerSignal, elevenSeries),
      cycle: sensitivityLabelForSignal(cycleRaw, cycleSignal, elevenSeries),
      easyBreathe: easyBreatheOn,
      rampEnabled: rampEnableRaw !== undefined ? switchIsOn(rampEnableRaw) : null,
      rampTime: rampTimeRaw !== undefined ? Math.round(rampTimeRaw) : null,
      rampPressure: rampPressRaw !== undefined ? Math.round(rampPressRaw * 10) / 10 : null,
      humidifierLevel: humidLevelRaw !== undefined ? Math.round(humidLevelRaw) : null,
      // 11-series: 1 is Auto (one-based, OSCAR decrements it to its 0 = Auto); 10-series reading unchanged.
      climateControlAuto: climateControlRaw !== undefined
        ? (elevenSeries ? Math.round(climateControlRaw) === 1 : Math.round(climateControlRaw) !== 0)
        : null,
      tubeTempSetting: tubeTempRaw !== undefined ? Math.round(tubeTempRaw) : null,
      maskType: maskRaw !== undefined ? (MASK_MAP[Math.round(maskRaw)] ?? `Type ${Math.round(maskRaw)}`) : null,
      smartStart: smartStartRaw !== undefined ? switchIsOn(smartStartRaw) : null,
      tiMax: tiMaxRaw !== undefined ? Math.round(tiMaxRaw * 100) / 100 : null,
      tiMin: tiMinRaw !== undefined ? Math.round(tiMinRaw * 100) / 100 : null,
      extendedSettings: Object.keys(extended).length > 0 ? extended : undefined,
      settingsSource: untrustedAutoSetRange ? 'unavailable' : 'extracted',
      ...(untrustedAutoSetRange ? { unavailableReason: 'untrusted_autoset_range' as const } : {}),
    };

    if (rawOut) {
      const ranges: Record<string, [number, number]> = {};
      for (const s of rawSignals) {
        if (RAW_RANGE_PATTERN.test(s.label)) ranges[s.label] = [s.physicalMin, s.physicalMax];
      }
      rawOut[dateStr] = {
        v: 1,
        labels: rawSignals.map((s) => s.label),
        values: rawSignals.map((s) => {
          const v = s.physicalValues[i];
          return v !== undefined && Number.isFinite(v) ? v : null;
        }),
        ranges,
      };
    }
  }

  return dailySettings;
}

/**
 * Returns true when the device model string identifies an AirSense 11 device.
 * Exported for unit testing device-detection logic without requiring EDF fixture data.
 */
export function isAirSense11(deviceModel: string): boolean {
  return /airsense[\s_]?11/i.test(deviceModel);
}

/**
 * Extract signal labels from an STR.edf buffer (for diagnostics when extraction fails).
 */
export function getSTRSignalLabels(strBuffer: ArrayBuffer): string[] {
  try {
    const { signals } = parseSTR(strBuffer);
    return signals.map((s) => s.label);
  } catch {
    return [];
  }
}

/**
 * Extract device model from SETTINGS/CurrentSettings.json (AirSense 11).
 *
 * AirSense 11 SD cards lack Identification.tgt and use SETTINGS/CurrentSettings.json
 * instead. This file's schema differs from Identification.json — it wraps device
 * identification under a flat FlowGenerator or Device object rather than the nested
 * IdentificationProfiles structure used by AirCurve 11's Identification.json.
 *
 * Observed/expected field paths (in priority order):
 *   FlowGenerator.ProductName       — e.g. "AirSense11AutoSet"
 *   FlowGenerator.ModelNumber       — numeric model code, used as fallback
 *   Device.ProductName              — alternate top-level wrapper seen on some firmware
 *   Device.ModelNumber              — alternate fallback
 *   Top-level ModelNumber / ProductName — catch-all for future firmware variants
 */
function parseCurrentSettingsJson(text: string): string {
  try {
    const json = JSON.parse(text) as Record<string, unknown>;

    const fg = json['FlowGenerator'];
    if (fg && typeof fg === 'object') {
      const fgObj = fg as Record<string, unknown>;
      if (typeof fgObj['ProductName'] === 'string' && fgObj['ProductName']) return fgObj['ProductName'];
      if (typeof fgObj['ModelNumber'] === 'string' && fgObj['ModelNumber']) return fgObj['ModelNumber'];
    }

    const dev = json['Device'];
    if (dev && typeof dev === 'object') {
      const devObj = dev as Record<string, unknown>;
      if (typeof devObj['ProductName'] === 'string' && devObj['ProductName']) return devObj['ProductName'];
      if (typeof devObj['ModelNumber'] === 'string' && devObj['ModelNumber']) return devObj['ModelNumber'];
    }

    if (typeof json['ProductName'] === 'string' && json['ProductName']) return json['ProductName'] as string;
    if (typeof json['ModelNumber'] === 'string' && json['ModelNumber']) return json['ModelNumber'] as string;
  } catch {
    // Not valid JSON
  }
  return 'Unknown';
}

/**
 * Parse Identification.tgt or Identification.json for device model.
 * @param text Contents of Identification.tgt or Identification.json.
 * @param currentSettingsJson Optional contents of SETTINGS/CurrentSettings.json
 *   (AirSense 11 fallback). Used when text is empty or yields 'Unknown'.
 */
export function parseIdentification(text: string, currentSettingsJson?: string): string {
  // Try JSON format first
  try {
    const json = JSON.parse(text);
    if (json.ModelNumber) return json.ModelNumber;
    if (json.ProductName) return json.ProductName;
    // Handle AirCurve 11 nested JSON: FlowGenerator.IdentificationProfiles.Product.ProductName
    const fg = json.FlowGenerator;
    if (fg?.IdentificationProfiles?.Product?.ProductName) {
      return fg.IdentificationProfiles.Product.ProductName;
    }
    if (fg?.IdentificationProfiles?.Product?.ModelNumber) {
      return fg.IdentificationProfiles.Product.ModelNumber;
    }
    // Handle iVAPS nested IdentificationProfiles structure
    if (json.IdentificationProfiles) {
      const profiles = json.IdentificationProfiles;
      if (Array.isArray(profiles) && profiles.length > 0) {
        const first = profiles[0];
        if (first?.ModelNumber) return first.ModelNumber;
        if (first?.ProductName) return first.ProductName;
      }
      if (typeof profiles === 'object' && !Array.isArray(profiles) && profiles.ModelNumber) {
        return profiles.ModelNumber;
      }
    }
  } catch {
    // Not JSON, try text parsing
  }

  // Try key=value format
  const lines = text.split('\n');
  for (const line of lines) {
    // Real Identification.tgt is #-header format: `#PNA AirCurve™10™VAuto`
    // (same family as the #SRN lines handled by the diagnostic scrubber, #129).
    // PNA carries the FULL product name including the variant suffix that the
    // family gates in extractSettings depend on (VAuto / ASVAuto / ST-A).
    // Previously this line never matched, so real .tgt cards fell through to
    // the generic family substring below, the variant was lost, and the
    // mode-8 VAuto remap could never fire (#306).
    const pna = line.match(/^#PNA\s+(.+)$/i);
    if (pna) {
      const cleaned = pna[1]!
        .replace(/[™®_]/g, ' ') // ™/®/underscore all act as separators on-card
        .replace(/\s+/g, ' ')
        .trim();
      if (cleaned) return cleaned;
    }
    if (line.includes('ModelNumber') || line.includes('ProductName')) {
      const val = line.split('=')[1]?.trim() || line.split(':')[1]?.trim();
      if (val) return val;
    }
  }

  // Check for known models
  const lc = text.toLowerCase();
  if (lc.includes('aircurve')) return 'AirCurve';
  if (lc.includes('airsense')) return 'AirSense';

  // Primary identification failed — try CurrentSettings.json fallback (AirSense 11)
  if (currentSettingsJson) {
    const model = parseCurrentSettingsJson(currentSettingsJson);
    if (model !== 'Unknown') return model;
  }

  return 'Unknown';
}

/**
 * Get settings for a specific date, with fallback to the nearest EARLIER date.
 *
 * A night before every available settings row returns null (the caller marks
 * it 'unavailable'). It used to borrow the first row, which is a settings row
 * from a later date: after a device switch that showed the new machine's mode
 * and pressures on the old machine's nights (#366).
 *
 * The returned settings carry settingsSourceDate, the date of the row used.
 */
export function getSettingsForDate(
  dailySettings: DailySettings,
  dateStr: string
): MachineSettings | null {
  const key = getSettingsDateForDate(dailySettings, dateStr);
  const row = key ? dailySettings[key] : undefined;
  return row && key ? { ...row, settingsSourceDate: key } : null;
}

/**
 * The STR date getSettingsForDate resolves a night to (#1086: the raw row
 * stored with the night must be the one its settings came from).
 */
export function getSettingsDateForDate(
  dailySettings: DailySettings,
  dateStr: string
): string | null {
  if (dailySettings[dateStr]) return dateStr;

  const available = Object.keys(dailySettings).sort();

  // Find the closest date before the target; never a later one
  let closest: string | null = null;
  for (const d of available) {
    if (d <= dateStr) closest = d;
    else break;
  }

  return closest && dailySettings[closest] ? closest : null;
}
