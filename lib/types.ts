// ============================================================
// AirwayLab — Core Type Definitions
// ============================================================

// Inlined from the private oximetry parser for the public export.
export type NumericDateOrder = 'DMY' | 'MDY';

// ============================================================
// Multi-device support types
// ============================================================

export type DeviceType = 'resmed' | 'bmc' | 'lowenstein' | 'fisherpaykel' | 'resvent' | 'prs1' | 'intellipap' | 'weinmann' | 'unknown';

/**
 * Unified session representation produced by device-specific parsers.
 * Analysis engines consume this — they never see device-specific formats.
 */
export interface ParsedSession {
  deviceType: DeviceType;
  deviceModel: string;
  filePath: string;
  flowData: Float32Array;
  pressureData: Float32Array | null;
  samplingRate: number;
  durationSeconds: number;
  recordingDate: Date;
  machineEvents?: ParsedMachineEvent[];
  deviceMeta?: Record<string, unknown>;
}

export interface ParsedMachineEvent {
  type: 'OSA' | 'CSA' | 'HYP' | 'RERA' | 'FL';
  onsetSec: number;
  durationSec: number;
}

// BMC-specific types (Luna 2 / RESmart G2/G3)

export type BMCTherapyMode = 'CPAP' | 'AutoCPAP' | 'S' | 'S/T' | 'T' | 'Titration' | 'AutoS';

export interface BMCIdxRecord {
  sequence: number;
  date: string;
  startFileExt: number;
  startPacketOffset: number;
  endFileExt: number;
  endPacketOffset: number;
  mode: BMCTherapyMode;
  initialPressure: number;
  treatPressure: number;
  maxPressure: number;
  rampTime: number | null;
  humidifier: number | null;
  maskType: string;
  reslexLevel: number;
}

export interface BMCEvtRecord {
  session: number;
  eventType: number;
  timestampSecs: number;
  durationSecs: number;
  value: number;
}

export interface BMCDeviceInfo {
  serial: string;
  model: string;
  firmware: string;
}

export interface BMCSessionSummary {
  date: string;
  durationMinutes: number;
  osaCount: number;
  csaCount: number;
  hypCount: number;
}

// Löwenstein Prisma Smart/Soft-specific types (config.pscfg + WMEDF/event XML)

export interface LowensteinDeviceInfo {
  /** Model derived from config.pscfg `devid` (0x92 = Prisma SMART, 0x91 = Prisma SOFT). */
  model: string;
  /** True when `devid` was not one of the two known values — model name is a guess. */
  untestedModel: boolean;
  /** Decimal serial derived from the hex `dev.sn` field, zero-padded to 10 digits. */
  serial: string;
  firmwareVersion: string;
}

// DeVilbiss IntelliPAP DV6-specific types (DV6/{SET,VER,U,R}.BIN card layout —
// beta, #2490 step 4. DV5 "SL"-folder cards have no raw flow waveform and are
// out of scope, see lib/parsers/intellipap-parser.ts header.)

export interface IntellipapDeviceInfo {
  /** Friendly label when the VER.BIN model string matches OSCAR's known-tested list, else the raw model string. */
  model: string;
  /** True when the VER.BIN model string did not match a known-tested model — model name may be unreliable. */
  untestedModel: boolean;
  serial: string;
}

// Philips Respironics System One (PRS1) family-specific types
// (System One 50/60-series, DreamStation 1, BiPAP S/T + AVAPS, BiPAP autoSV).
// DreamStation 2 is excluded — see lib/parsers/prs1-parser.ts file header.

export interface Prs1DeviceInfo {
  /** Beta family label derived from the chunk header's (family, familyVersion)
   * pair, e.g. "Philips Respironics DreamStation". */
  model: string;
  serial: string;
  /** True when the (family, familyVersion) pair was not one of the known
   * PRS1 variants — model name falls back to a generic label. */
  untestedModel: boolean;
}

export type LowensteinTherapyMode = 'CPAP' | 'APAP';

// Weinmann SOMNOsoft/SOMNObalance-specific types (WM_DATA.TDF), beta (#2490 step 5)

export interface WeinmannDeviceInfo {
  /** No model-distinguishing field exists in WM_DATA.TDF (SOMNOsoft vs SOMNObalance share one format). */
  model: string;
  /** Always true — the format carries no per-model identifier to validate against. */
  untestedModel: boolean;
  /**
   * The loader reference itself hardcodes a placeholder serial rather than
   * reading one from the card, so this parser reports 'Unknown' rather than
   * inventing a value.
   */
  serial: string;
}

export interface LowensteinSettingsSnapshot {
  mode: LowensteinTherapyMode | null;
  pressureMin: number | null;
  pressureMax: number | null;
  softPapLevel: number | null;
  autostart: boolean | null;
  softStartMinutes: number | null;
  humidifierLevel: number | null;
}

// Resvent iBreeze / Hoffrichter Point-Trend-specific types (THERAPY/CONFIG +
// THERAPY/RECORD card layout, shared between the two brands — beta, #2490)

export interface ResventDeviceInfo {
  /** Brand split derived from the `models` config key: Point/Trend -> Hoffrichter, else Resvent. */
  brand: 'Resvent' | 'Hoffrichter';
  /** Raw `models` config value. */
  model: string;
  serial: string;
  version: number | null;
}

// ============================================================
// EDF types (ResMed)
// ============================================================

export interface EDFHeader {
  version: string;
  patientId: string;
  recordingId: string;
  startDate: string;
  startTime: string;
  headerBytes: number;
  reserved: string;
  numDataRecords: number;
  recordDuration: number;
  numSignals: number;
}

export interface EDFSignal {
  label: string;
  transducer: string;
  physicalDimension: string;
  physicalMin: number;
  physicalMax: number;
  digitalMin: number;
  digitalMax: number;
  prefiltering: string;
  numSamples: number;
  reserved: string;
}

export interface EDFFile {
  header: EDFHeader;
  signals: EDFSignal[];
  recordingDate: Date;
  flowData: Float32Array;
  pressureData: Float32Array | null;
  respEventData: Float32Array | null;  // BiPAP trigger/cycle event markers (25 Hz)
  /** Total-leak signal (physical units, e.g. L/min), at the channel's own
   *  native rate — only present when the file carries a "Leak" label. Used
   *  by fp-parser.ts to remove leak bias from a SleepStyle Flow channel. */
  leakData: Float32Array | null;
  /** Flow channel's own RAW digital int16 samples (pre-gain/offset), same
   *  length as flowData. fp-parser.ts's SleepStyle leak correction runs in
   *  this raw domain — F&P's own loader subtracts leak from flow as raw
   *  digital values with a fixed +500 correction and a forced zero offset,
   *  not in already-scaled physical units, so the already-converted
   *  flowData cannot be corrected after the fact without re-deriving these.
   *  Only allocated by parseEDF when a Leak channel is present (null
   *  otherwise, e.g. every ResMed EDF — the raw mirror exists only to serve
   *  the leak correction below, so skipping it saves ~130 MB across a
   *  90-night contribution batch); optional only so hand-built EDFFile test
   *  fixtures elsewhere don't all need updating for a field they don't use. */
  flowDataRaw?: Int16Array | null;
  /** Leak channel's own RAW digital int16 samples (pre-gain/offset), same
   *  length as leakData. Null exactly when leakData is null; optional for
   *  the same hand-built-fixture reason as flowDataRaw. */
  leakDataRaw?: Int16Array | null;
  samplingRate: number;
  durationSeconds: number;
  filePath: string;
  /** True when the file was shorter than expected and only partial records were parsed. */
  truncated?: boolean;
  /** Number of complete data records successfully parsed (set when truncated or repaired). */
  recordsParsed?: number;
  /** Number of data records expected per the EDF header (set when truncated or repaired). */
  recordsExpected?: number;
  /**
   * True when the header's own record count was untrustworthy (`-1`, `0`, or
   * lower than the file actually holds) and the count was derived from the
   * file size instead (#1018 mechanism 1). Distinct from `truncated`, which
   * is the header over-declaring records the file does not hold.
   */
  repaired?: boolean;
}

export interface MachineSettings {
  deviceModel: string;
  epap: number;
  ipap: number;
  pressureSupport: number;
  papMode: string;
  riseTime: number | null;
  /** Trigger sensitivity label, or null when the device does not report one (e.g. BMC, #569). */
  trigger: string | null;
  /** Cycle sensitivity label, or null when the device does not report one (e.g. BMC, #569). */
  cycle: string | null;
  easyBreathe: boolean;
  /** Ramp enabled (from S.RampEnable). Optional — not all devices expose this. */
  rampEnabled?: boolean | null;
  /** Ramp time in minutes (from S.RampTime) */
  rampTime?: number | null;
  /** Ramp start pressure (from S.RampPress) */
  rampPressure?: number | null;
  /** Humidifier level (from S.Humid.Level) */
  humidifierLevel?: number | null;
  /** Climate control auto mode (from S.ClimateControl) */
  climateControlAuto?: boolean | null;
  /** Heated tube temperature (from S.TubeTemp) */
  tubeTempSetting?: number | null;
  /** Mask type (from S.Mask) */
  maskType?: string | null;
  /** Smart start enabled (from S.SmartStart) */
  smartStart?: boolean | null;
  /** Maximum inspiratory time in seconds (from S.TiMax) */
  tiMax?: number | null;
  /** Minimum inspiratory time in seconds (from S.TiMin) */
  tiMin?: number | null;
  /** All additional S.* signals not captured in typed fields above. */
  extendedSettings?: Record<string, number>;
  /** Whether settings were actually extracted from STR.edf or are fallback defaults. */
  settingsSource: 'extracted' | 'unavailable';
  /**
   * Why settingsSource is 'unavailable' when it is a known-untrustworthy extraction
   * rather than simply absent data. 'untrusted_autoset_range': the device ran in an
   * auto mode and the card has no usable AutoSet min/max pair for that night (missing
   * or implausible; the pair is read since #123), so only the fixed-CPAP pressure
   * signal is there and it must not be presented as the prescribed range. Drives the
   * diagnostic harvest, not just the UI gate. See #1036.
   */
  unavailableReason?: 'untrusted_autoset_range';
  /**
   * Date (YYYY-MM-DD) of the STR row these settings were read from. Differs from
   * the night's own date when the card has no row for that night and the
   * closest earlier row was used (see getSettingsDateForDate).
   */
  settingsSourceDate?: string;
  // BMC-specific settings (optional, only populated for BMC devices)
  /** BMC Reslex (EPR equivalent) level: 0=Off, 1-3 */
  reslexLevel?: number;
  /** BMC auto-titration sensitivity (AutoCPAP mode) */
  autoSensitivity?: number;
  /** BMC tube type */
  tubeType?: string;
  /** BMC heated tube level */
  heatedTubeLevel?: number | null;
}

export type CaffeineLevel = 'none' | 'before-noon' | 'afternoon' | 'evening';
export type AlcoholLevel = 'none' | '1-2' | '3+';
export type CongestionLevel = 'none' | 'mild' | 'severe';
/**
 * Sleep positions a user can pick under Night context, in pill order. One list
 * for the editor, local storage validation and both API schemas (#1160).
 * 'side' stays for notes saved before left and right were split out, and for
 * a night the user cannot place on one side.
 */
export const SLEEP_POSITIONS = ['back', 'side', 'left-side', 'right-side', 'stomach', 'mixed'] as const;
export type SleepPosition = (typeof SLEEP_POSITIONS)[number];
export type StressLevel = 'low' | 'moderate' | 'high';
export type ExerciseLevel = 'none' | 'light' | 'intense';

export interface NightNotes {
  caffeine: CaffeineLevel | null;
  alcohol: AlcoholLevel | null;
  congestion: CongestionLevel | null;
  position: SleepPosition | null;
  stress: StressLevel | null;
  exercise: ExerciseLevel | null;
  note: string;
  symptomRating: number | null;
}

export interface GlasgowComponents {
  overall: number;
  skew: number;
  spike: number;
  flatTop: number;
  topHeavy: number;
  multiPeak: number;
  noPause: number;
  inspirRate: number;
  multiBreath: number;
  variableAmp: number;
}

export interface WATResults {
  flScore: number;
  regularityScore: number;
  periodicityIndex: number;
  /** SHADOW metric only, never displayed: candidate replacement for flScore (inspiratory flattening index "C"). Undefined when no breath qualified. */
  shadowFlattening?: ShadowFlatteningResult;
}

/** Per-night aggregate of the shadow flattening statistic (std of the normalized middle-50% of each resampled inspiration; LOW = flat = flow limited). */
export interface ShadowFlatteningResult {
  mean: number;
  median: number;
  p10: number;
  p90: number;
  breathsAnalyzed: number;
}

export interface Breath {
  inspStart: number;
  inspEnd: number;
  expStart: number;
  expEnd: number;
  inspFlow: Float32Array;
  qPeak: number;
  qMid: number;
  ti: number;
  tPeakTi: number;
  ned: number;
  fi: number;
  isMShape: boolean;
  isEarlyPeakFL: boolean;
}

export interface RERACandidate {
  startBreathIdx: number;
  endBreathIdx: number;
  breathCount: number;
  nedSlope: number;
  hasRecovery: boolean;
  hasSigh: boolean;
  maxNED: number;
  startSec: number;
  durationSec: number;
}

/** Compact timestamp extracted from a RERACandidate for graph overlay use. */
export interface RERATimestamp {
  startSec: number;
  durationSec: number;
}

export interface NEDResults {
  breathCount: number;
  /** Per-breath data — populated by engine, stored in IndexedDB, stripped from localStorage */
  breaths?: Breath[];
  nedMean: number;
  nedMedian: number;
  nedP95: number;
  nedClearFLPct: number;
  nedBorderlinePct: number;
  fiMean: number;
  fiFL85Pct: number;
  tpeakMean: number;
  mShapePct: number;
  reraIndex: number;
  reraCount: number;
  h1NedMean: number;
  h2NedMean: number;
  combinedFLPct: number;
  estimatedArousalIndex: number;
  reras?: RERACandidate[];
  /** Compact timestamps derived from reras — kept in localStorage, drives graph overlay. */
  reraTimestamps?: RERATimestamp[];

  // Hypopnea aggregate metrics (v0.7.0+)
  hypopneaCount?: number;
  hypopneaIndex?: number;
  hypopneaSource?: 'machine' | 'algorithm';
  hypopneaNedInvisibleCount?: number;
  hypopneaNedInvisiblePct?: number;
  /**
   * How many hypopneas the NED visibility check actually judged, the base of
   * hypopneaNedInvisiblePct. Lower than hypopneaCount when machine events came
   * without a duration (#544). Undefined on nights analysed before it existed.
   */
  hypopneaNedCheckedCount?: number;
  hypopneaMeanDropPct?: number;
  hypopneaMeanDurationS?: number;
  hypopneaH1Index?: number;
  hypopneaH2Index?: number;

  // Machine RERA metrics (from EVE.edf)
  machineReraCount?: number;
  machineReraIndex?: number;

  // Brief obstruction metrics (v0.7.0+)
  briefObstructionCount?: number;
  briefObstructionIndex?: number;
  briefObstructionH1Index?: number;
  briefObstructionH2Index?: number;

  // Amplitude stability metrics (v0.7.0+)
  amplitudeCvOverall?: number;
  amplitudeCvMedianEpoch?: number;
  unstableEpochPct?: number;
}

/** Subset of MachineEvent relevant for passing to NED engine */
export interface MachineHypopneaSummary {
  onsetSec: number;
  /**
   * Null when the machine wrote the event without a duration (EVE.edf, #544).
   * It adds to the hypopnea count only when the night also has a machine
   * hypopnea with a duration; duration-based checks always leave it out.
   */
  durationSec: number | null;
}

export interface OximetryResults {
  // SpO2 (4)
  odi3: number;
  odi4: number;
  /** Percent of the cleaned oximetry recording with SpO2 below 90% (not minutes, #1114). */
  tBelow90: number;
  /** Percent of the cleaned oximetry recording with SpO2 below 94% (not minutes, #1114). */
  tBelow94: number;
  /** Time below 88% SpO2, % of gap-excluded recorded time (#994). undefined on nights analysed before it existed. */
  tBelow88?: number;

  // HR Clinical — 30-second rolling mean baseline (4)
  hrClin8: number;
  hrClin10: number;
  hrClin12: number;
  hrClin15: number;

  // HR Rolling Mean — 5-minute baseline, 5s sustain (2)
  hrMean10: number;
  hrMean15: number;

  // Coupled — ODI3 event + HR surge within ±30s (2)
  coupled3_6: number;
  coupled3_10: number;
  coupledHRRatio: number;

  // Summary (4)
  spo2Mean: number;
  spo2Min: number;
  /** 1st percentile of SpO2 over the cleaned samples, truncated to an integer (#994). undefined on nights analysed before it existed. */
  spo2P1?: number;
  hrMean: number;
  hrSD: number;

  // H1/H2 splits
  h1: { hrClin10: number; odi3: number; tBelow94: number };
  h2: { hrClin10: number; odi3: number; tBelow94: number };

  // Cleaning stats
  totalSamples: number;
  retainedSamples: number;
  doubleTrackingCorrected: number;

  /**
   * Seconds between samples of the recording this was computed from (#1444), so
   * the usability gate is a duration (hasUsableOximetry). undefined on nights
   * analysed before this field existed; those are read at 2 s per sample.
   */
  sampleIntervalSeconds?: number;

  /**
   * Whether the motion filter in the cleaning pipeline had a motion signal to
   * work with (#670). false for recordings without a motion column (the split
   * DATE,TIME,SPO2,PULSE CSV layout, ResMed SA2), where movement artefacts stay
   * in the data. undefined on nights analysed before this field existed.
   */
  motionFilterApplied?: boolean;

  /**
   * True when the machine's own oximeter (ResMed SA2, or SAD.edf via an oximeter fed to the machine, #1444) produced this, false when
   * an uploaded CSV did, absent on nights analysed before this was recorded
   * (#1468). Removing the last CSV of a night strips only a false one.
   */
  fromDevice?: boolean;
  /** True when an uploaded CSV replaced this night's device (SA2) oximetry; removing the CSV loses the device data until the next card import. */
  overrodeDevice?: boolean;

  /**
   * Seconds between oximeter samples, as the engine used them (#1114). With
   * retainedSamples it turns the tBelow90/tBelow94 percent into real minutes for
   * display (lib/desat-time.ts). No metric reads it. undefined on nights analysed
   * before this field existed: those show the percent without minutes.
   */
  intervalSeconds?: number;
}

export interface OximetryTracePoint {
  t: number;
  /** null on a gap marker (#1468): the chart breaks the line there. */
  spo2: number | null;
  hr: number | null;
}

export interface OximetryTraceData {
  trace: OximetryTracePoint[];
  durationSeconds: number;
  odi3Events: number[];
  odi4Events: number[];
  /**
   * Epoch ms of t = 0 (the first cleaned sample), on the oximeter's clock (Daily view PR 15).
   * Absent on traces built before this field existed: they keep their own timeline, and adding
   * the oximetry file again fills it in. No version bump: such a trace is not wrong, only not
   * lined up with the machine (CLAUDE.md "optional field fills in").
   */
  startMs?: number;
}

export interface SettingsMetrics {
  /** Number of breaths used for settings analysis */
  breathCount: number;

  // Detected pressures (from BRP P10/P90)
  epapDetected: number;
  ipapDetected: number;
  psDetected: number;

  // Trigger
  triggerDelayMedianMs: number;
  triggerDelayP10Ms: number;
  triggerDelayP90Ms: number;
  autoTriggerPct: number;

  // Cycle
  tiMedianMs: number;
  tiP25Ms: number;
  tiP75Ms: number;
  teMedianMs: number;
  /** Te/Ti: median Te divided by median Ti, the inverse of the device's Ti/Te (#1118). */
  ieRatio: number;
  timeAtIpapMedianMs: number;
  timeAtIpapP25Ms: number;
  ipapDwellMedianPct: number;
  ipapDwellP10Pct: number;
  prematureCyclePct: number;
  lateCyclePct: number;

  // EPAP
  endExpPressureMean: number;
  endExpPressureSd: number;

  // Ventilation
  tidalVolumeMedianMl: number;
  tidalVolumeP25Ml: number;
  tidalVolumeP75Ml: number;
  tidalVolumeCv: number;
  minuteVentProxy: number;
}

export interface CrossDeviceResults {
  couplingPct: number;
  h1CouplingPct: number;
  h2CouplingPct: number;
  matchedCount: number;
  totalCount: number;
  clockOffsetSec: number;
  offsetConfidence: 'high' | 'low';
  reraCoupledRate: number;
  nonReraRate: number;
  reason?: string;
}

export interface MachineSummaryStats {
  // Event indices (Tier 1-asymmetric: high = guaranteed problem, low = not reassuring)
  ahi: number | null;
  hi: number | null;
  oai: number | null;
  cai: number | null;
  uai: number | null;

  // Machine RERA index (events/hr) — from RIN signal
  reraIndex: number | null;

  // Cheyne-Stokes % of sleep time — from CSR signal
  csrPercentage: number | null;

  // Leak statistics (data quality indicator)
  leak50: number | null;
  leak70: number | null;
  leak95: number | null;
  leakMax: number | null;

  // Breathing stats (cross-validate with engine-computed values)
  minVent50: number | null;
  minVent95: number | null;
  respRate50: number | null;
  respRate95: number | null;
  tidVol50: number | null;
  tidVol95: number | null;
  ti50: number | null;
  ti95: number | null;
  /** STR IERatio.50 as stored: Ti/Te x 100, header unit %, range 0 to 200 (#1118). */
  ieRatio50: number | null;
  spontCycPct: number | null;

  // Actual delivered pressure (may differ from settings in auto modes)
  tgtIpap50: number | null;
  tgtIpap95: number | null;
  tgtEpap50: number | null;
  tgtEpap95: number | null;
  maskPress50: number | null;
  maskPress95: number | null;
  maskPressMax: number | null;

  // Session metadata
  durationMin: number | null;
  /** Clock time, not a duration (#1115): the day's first mask-on, in minutes
   *  after local noon of the record date (0 to 1440). Null when the STR slots
   *  do not pair cleanly. */
  maskOnMin: number | null;
  /** Clock time, not a duration (#1115): the day's last mask-off, in minutes
   *  after local noon of the record date (0 to 1440). Null like maskOnMin. */
  maskOffMin: number | null;
  maskEvents: number | null;

  // Built-in SpO2 (if device has oximetry, e.g. ResMed with SA2)
  spo2_50: number | null;
  spo2_95: number | null;

  // Faults
  faultDevice: boolean;
  faultAlarm: boolean;
  faultHumidifier: boolean;
  faultHeatedTube: boolean;
  anyFault: boolean;

  // Environmental (measured, not settings)
  ambHumidity50: number | null;
}

// ============================================================
// PLD (Periodic Low-resolution Data) types
// ============================================================

/**
 * Raw PLD channel data parsed from PLD.edf files.
 * All channels are optional — not all devices include all channels.
 * PLD files are low-resolution (0.5 Hz / 2-second intervals, 30-day retention).
 */
export interface PLDData {
  samplingRate: number;           // typically 0.5 Hz
  durationSeconds: number;
  startTime: Date;
  maskPressure?: Float32Array;    // cmH2O
  therapyPressure?: Float32Array; // cmH2O
  expiratoryPressure?: Float32Array; // cmH2O (EPAP)
  inspiratoryPressure?: Float32Array; // cmH2O (IPAP, BiPAP only)
  leak?: Float32Array;            // L/min (converted from L/s)
  respiratoryRate?: Float32Array; // breaths/min
  tidalVolume?: Float32Array;     // mL (converted from L)
  minuteVentilation?: Float32Array; // L/min
  snore?: Float32Array;           // dimensionless
  fflIndex?: Float32Array;        // dimensionless (machine FL score)
  ieRatio?: Float32Array;         // Ti/Te ratio (converted from x100)
  ti?: Float32Array;              // seconds
  te?: Float32Array;              // seconds
  targetMV?: Float32Array;        // L/min (ASV/iVAPS)
  /**
   * Leak from a channel whose unit text is blank or unknown (#1139): values as
   * recorded, the unit not stated by the file, so never L/min and never
   * summarised. Set instead of `leak`, never with it.
   */
  leakUnitUnknown?: Float32Array;
}

/** Summary statistics for a single PLD channel */
export interface PLDChannelStats {
  median: number;
  p95: number;
  max: number;
}

/** Extended channel stats including min */
export interface PLDChannelStatsWithMin extends PLDChannelStats {
  min: number;
}

/** Snore-specific stats including percentage above zero */
export interface PLDSnoreStats extends PLDChannelStats {
  percentAboveZero: number;
}

/** Minimal channel stats (median only) */
export interface PLDChannelMedian {
  median: number;
}

/** Two-stat channel stats (median + p95) */
export interface PLDChannelMedianP95 {
  median: number;
  p95: number;
}

/**
 * Aggregated PLD summary — small enough to persist in localStorage.
 * Computed from raw PLDData Float32Arrays, which are NOT persisted.
 */
export interface PLDSummary {
  samplingRate: number;
  durationSeconds: number;
  sampleCount: number;
  // Summary stats for each channel
  leak?: PLDChannelStats;
  snore?: PLDSnoreStats;
  fflIndex?: PLDChannelStats;
  therapyPressure?: PLDChannelStatsWithMin;
  expiratoryPressure?: PLDChannelStatsWithMin;
  inspiratoryPressure?: PLDChannelStatsWithMin;
  respiratoryRate?: PLDChannelMedianP95;
  tidalVolume?: PLDChannelMedianP95;
  minuteVentilation?: PLDChannelMedianP95;
  ieRatio?: PLDChannelMedian;    // Ti/Te
  ti?: PLDChannelMedian;
  te?: PLDChannelMedian;
  targetMV?: PLDChannelMedian;
  // Capability flags
  hasLeakData: boolean;
  hasSnoreData: boolean;
  hasFflData: boolean;
  hasPressureData: boolean;
}

export interface SettingsFingerprint {
  epap: number;
  ps: number;
  cycle: string;
  riseTime: number;
  triggerSensitivity: string;
  tiMax: number;
  hash: string;
}

export interface CSREpisode {
  /** Onset in seconds from recording start */
  startSec: number;
  /** End time in seconds from recording start */
  endSec: number;
  /** Episode duration in seconds */
  durationSec: number;
}

export interface CSLData {
  episodes: CSREpisode[];
  /** Sum of all episode durations in seconds */
  totalCSRSeconds: number;
  /** totalCSRSeconds / recording duration x 100 */
  csrPercentage: number;
  episodeCount: number;
}

export interface NightProvenance {
  engineVersion: string;
  calibrationVersion: number;
  analysedAt: string;
  /**
   * OXIMETRY_ENGINE_VERSION the night's oximetry summary was produced under
   * (#846). Present only when the night carried oximetry at stamp time; absent
   * on CPAP-only nights and on nights stamped before this field existed.
   */
  oximetryEngineVersion?: string;
  /**
   * SETTINGS_VERSION the night's settings/machine-summary were extracted
   * under (#545 B1/S1). Absent on nights stamped before this field existed —
   * treated the same as a stamp below the fix floor.
   */
  settingsVersion?: string;
}

/**
 * The raw STR row a night's settings were derived from (#1086): the signals
 * the extractor read for that day, in card order, with their physical values
 * and, for sensitivity signals, the declared range. Lets a translation fix be
 * re-applied to a stored night without the SD card. Device settings only, no
 * flow data.
 */
export interface StrRawDay {
  v: 1;
  labels: string[];
  values: Array<number | null>;
  ranges: Record<string, [number, number]>;
}

export interface NightResult {
  date: Date;
  dateStr: string;
  durationHours: number;
  sessionCount: number;
  sessionStartTime?: Date;
  settings: MachineSettings;
  glasgow: GlasgowComponents;
  wat: WATResults;
  ned: NEDResults;
  oximetry: OximetryResults | null;
  oximetryTrace: OximetryTraceData | null;
  /**
   * When the user removed this night's last oximetry file (#1468, ISO string).
   * Cloud sync reads it as "oximetry gone on purpose": a copy whose oximetry is
   * older than this does not bring it back. Cleared when oximetry is attached again.
   */
  oximetryRemovedAt?: string;
  /** When this night's oximetry was attached (#1468, ISO string). Cloud sync compares oximetryRemovedAt against it. */
  oximetryAttachedAt?: string;
  settingsMetrics: SettingsMetrics | null;
  crossDevice: CrossDeviceResults | null;
  machineSummary: MachineSummaryStats | null;
  settingsFingerprint: SettingsFingerprint | null;
  /**
   * Raw STR row behind `settings` (#1086), plus the STR date it came from
   * (getSettingsForDate may fall back to an earlier day). Absent on nights
   * analysed before #1086 and on non-ResMed devices.
   */
  settingsRaw?: StrRawDay & { sourceDate: string };
  /**
   * True when `settings` were produced by an older SETTINGS_VERSION and could
   * not be re-translated without the card (no settingsRaw). Cleared by a
   * settings refresh. Drives the "select your card again" note (#1086).
   */
  settingsOutdated?: boolean;
  csl: CSLData | null;
  pldSummary: PLDSummary | null;
  /** Percentage of breaths classified as spontaneous (patient-triggered). Null for CPAP/APAP devices. */
  spontaneousPct: number | null;
  /** Percentage of breaths classified as timed (machine backup-rate triggered). Null for CPAP/APAP devices. */
  timedPct: number | null;
  /** Flow sampling rate the engines ran on, in Hz. Set only for devices that
   *  record below the 25 Hz ResMed reference (Löwenstein Prisma records 5 Hz)
   *  so the dashboard can say so where the metrics are shown (#636). */
  flowSampleRateHz?: number;
  /** True when the device model is not one AirwayLab has validated against a
   *  real SD card (e.g. Löwenstein Prisma Soft). The night is still shown and
   *  flagged as unvalidated for that model (#636). */
  untestedDeviceModel?: boolean;
  /** Beta-status family name (lib/device-support.ts BETA_DEVICES, e.g.
   *  "Löwenstein Prisma Soft") when this night's device family is in beta.
   *  Null/absent for a supported family or a genuinely unrecognised model (#1064). */
  betaDeviceFamily?: string | null;
  /** Engine/calibration version and timestamp this night was analysed under. Absent on nights analysed before provenance tracking. */
  provenance?: NightProvenance;
  /** Löwenstein (Prisma) nights only: pressures are in the device's own hPa. Set on every fresh analysis and once a pre-#1410 night has been converted back from cmH2O (lib/legacy-prisma-units.ts); a night that has it is never converted. */
  unitsNormalized?: boolean;
}

/**
 * An oximeter CSV whose numeric day/month order the worker could not resolve
 * on its own (either genuinely ambiguous, or a saved preference/multi-day
 * read that disagreed with the therapy nights on cross-check). Surfaced
 * separately from `warnings` (a plain string list) because the page needs
 * the structured candidates to render the resolution card and re-run the
 * analysis with the user's choice.
 */
export interface OximetryDateOrderPrompt {
  fileIndex: number;
  sampleTimestamp: string;
  /** Night key (YYYY-MM-DD) that DMY would resolve to, or null if DMY doesn't parse as a real date. */
  candidateDMY: string | null;
  /** Night key (YYYY-MM-DD) that MDY would resolve to, or null if MDY doesn't parse as a real date. */
  candidateMDY: string | null;
  /** The order whose candidate matched a known therapy night, when exactly one
   * did — null when neither/both matched (or there were no known nights to
   * check against), in which case the page falls back to the locale suggestion. */
  suggestion: NumericDateOrder | null;
  /** The worker's own detail text for this prompt — carries which source
   * (saved preference / file day pattern) disagreed with the therapy nights,
   * for a cross-check prompt; the generic ambiguous-file wording otherwise. */
  detail: string;
}

/**
 * Why a run that read oximetry CSVs left no night with usable oximetry (#1384),
 * one value per early return of the oximetry path. 'unexplained' means the run
 * recorded none of the others: a path not covered here yet, to be added.
 */
export type OximetryFailureCheckpoint =
  | 'parse_failed'
  | 'date_ambiguous'
  | 'insufficient_samples'
  | 'no_night_match'
  | 'cached_attach_failed'
  | 'unexplained';

/**
 * Fixed-vocabulary facts about a run's oximetry CSVs, for the page's Sentry
 * message when the upload produced no usable data (#1384). Never a filename,
 * path, row content or raw error text (#1018).
 */
export interface OximetryRunDiagnostic {
  checkpoint: OximetryFailureCheckpoint;
  /** The same reasons over this upload's own files only, the stored sources of
   * earlier uploads left out; null when none of them recorded one. Read on
   * every run, also when another night has usable oximetry, by the
   * 'Analysis Outcome' event (#1395). */
  uploadCheckpoint: OximetryFailureCheckpoint | null;
  /** True when this upload's own files left no night in the result with
   * usable oximetry (#1768), also when an earlier upload's night still has
   * some; null when the run has no file of its own or the worker did not say
   * which nights each file covers. The page's "couldn't be read" banner and
   * its Sentry message read it. */
  uploadUnused: boolean | null;
  /** True when every one of this upload's own files was read and placed on
   * dates none of which is a night of the result (#1768). Such files are kept
   * as sources and the "No night matched" warning says so, so the page leaves
   * off its "couldn't be read" banner. Null like uploadUnused. */
  uploadMatchedNoNight: boolean | null;
  /** fresh: matched in the SD worker run only. cached: matched against cached
   * nights only (oximetry-only upload). mixed: both passes ran. */
  path: 'fresh' | 'cached' | 'mixed';
  /** The uploaded CSVs' detected export format; mixed when they differ. */
  format: 'viatom' | 'o2ring' | 'unknown' | 'mixed';
}

export interface AnalysisState {
  status: 'idle' | 'uploading' | 'processing' | 'complete' | 'error';
  progress: { current: number; total: number; stage: string };
  nights: NightResult[];
  error: string | null;
  /** Display-only progress note for a batched-import failure ("N of the M
   * nights in this import were saved..."). Never fed to the upload-error
   * reporter or the error classifier — those read `error` alone (#531/#766 V3). */
  errorSavedProgress: string | null;
  therapyChangeDate: string | null;
  /** Non-fatal warning (e.g. oximetry CSV uploaded but no nights matched) */
  warning: string | null;
  /** Warning from persistence layer (e.g. oldest nights dropped due to storage cap) */
  persistenceWarning: string | null;
  /** Accumulated non-fatal warnings from analysis (e.g. truncated EDF files) */
  warnings: string[];
  /** Nights in this run's result whose date the cache did not already hold. Set on every
   * `complete` state (0 for a fully cached re-upload) — card capture tracking (#1157). */
  newNightCount?: number;
  /** Nights this run skipped because the card's files matched what was already saved
   * (the diff's unchanged, cached nights). 0 or undefined when nothing was skipped (#1371). */
  cachedNightCount?: number;
  /** True on the early returns where every night of the card was unchanged and cached, so the
   * finished line may say "all". False on a run that processed anything (#1371). */
  allNightsCached?: boolean;
  /** Set when an oximeter file's date order is ambiguous and needs the user to choose. Cleared once resolved. */
  oximetryDateOrderPrompt: OximetryDateOrderPrompt | null;
  /** Informational note when an oximeter file's date order was resolved from a saved
   * preference or the file's own multi-day pattern (checkpoints _from_preference /
   * _from_days) — shown as a banner, never pushed into `warnings`. Cleared once a
   * fresh oximetry run starts. */
  oximetryDateOrderNotice: string | null;
  /** Night dates a run matched its oximetry CSV(s) to, including nights that
   * already had oximetry. Set by any run that goes through
   * processOximetryCSVsAgainstCache (an oximetry-only upload or a re-run after the
   * date order was answered); null for every other run (#1549). */
  oximetryMatchedDates?: string[] | null;
  /** Dates this run's own oximetry files put on oximetry-only nights (#1587), so
   * the no-match warning can say where the recording is. Null before any run. */
  oximetryOnlyNightDates?: string[] | null;
  /** Set on the complete state of a run that read oximetry CSVs, null for every
   * other run. Read only when the run left no usable oximetry (#1384). */
  oximetryDiagnostic?: OximetryRunDiagnostic | null;
  /** Informational note when a returning card holds no new therapy night, so the cached nights
   * are shown unchanged (#1589). Shown as a banner, never an error. */
  notice?: string | null;
  /** The import summary line naming the STR.edf read when the selection held several (#2208). */
  settingsFileNote?: string | null;
}

export interface WorkerAnalyzeMessage {
  type: 'ANALYZE';
  files: { buffer: ArrayBuffer; path: string }[];
  oximetryCSVs?: string[];
  deviceType?: DeviceType;
  bmcSerial?: string;
  /** Saved/explicit oximeter CSV date order, for every file or per file (#1661). Undefined = resolve per-file (preference/night-match/ask). */
  oximetryDateOrder?: OximetryDateOrderInput;
  /** How `oximetryDateOrder` was arrived at — 'user-answered' when the user just
   * picked it on the resolution card (terminal, never re-cross-checked against
   * therapy nights), 'remembered' when it came from a saved preference or the
   * cached value (still cross-checked). Undefined when there is no override at
   * all. */
  oximetryDateOrderOrigin?: 'remembered' | 'user-answered';
  /** Cached SD-card night keys (YYYY-MM-DD) already known before this run — the
   * worker unions them with the nights it discovers in this run itself for the
   * date-order therapy-night cross-check/suggestion (rework 3 D2). */
  knownNightDates?: string[];
}

export interface WorkerOximetryOnlyMessage {
  type: 'ANALYZE_OXIMETRY';
  oximetryCSVs: string[];
  /** Same contract as `WorkerAnalyzeMessage.oximetryDateOrder`. */
  oximetryDateOrder?: OximetryDateOrderInput;
  /** Same contract as `WorkerAnalyzeMessage.oximetryDateOrderOrigin`. */
  oximetryDateOrderOrigin?: 'remembered' | 'user-answered';
  /** Cached SD-card night keys (YYYY-MM-DD) to match oximetry CSVs against. */
  knownNightDates?: string[];
}

export interface WorkerExtractSettingsMessage {
  type: 'EXTRACT_SETTINGS';
  /** Card-level files only (STR.edf, Identification.tgt, SETTINGS/*) — no night data. */
  files: { buffer: ArrayBuffer; path: string }[];
  /** dateStrs of the cached nights whose settings should be resolved. */
  nightDates: string[];
}

export type WorkerMessage = WorkerAnalyzeMessage | WorkerOximetryOnlyMessage | WorkerExtractSettingsMessage;

export interface WorkerProgress {
  type: 'PROGRESS';
  current: number;
  total: number;
  stage: string;
}

export interface WorkerResult {
  type: 'RESULTS';
  nights: NightResult[];
  /** What the run made of each oximetry CSV it was given, same order; absent when none were given (#1468). */
  oximetryFiles?: WorkerOximetryFile[];
}

/**
 * One oximetry CSV's date order (#1661): the user's answer for this file, the
 * date in its file name (#2270), or the saved setting of its oximeter.
 */
export interface OximetryFileDateOrder {
  order: NumericDateOrder;
  origin: 'remembered' | 'user-answered' | 'file-name';
}

/** One order for every file (origin: `oximetryDateOrderOrigin`), or one entry per file, null where nothing is saved. */
export type OximetryDateOrderInput = NumericDateOrder | readonly (OximetryFileDateOrder | null)[];

/** What the worker made of one uploaded oximetry CSV (#1468). */
export interface WorkerOximetryFile {
  /** Night dates (YYYY-MM-DD) the file's samples fall on; empty when the file could not be placed. */
  nightDates: string[];
  intervalSeconds: number;
}

export interface WorkerOximetryResult {
  type: 'OXIMETRY_RESULTS';
  oximetryByDate: Record<string, OximetryResults>;
  oximetryTraceByDate: Record<string, OximetryTraceData>;
  /** One entry per input CSV, same order. */
  oximetryFiles: WorkerOximetryFile[];
}

export interface WorkerNightResult {
  type: 'NIGHT_RESULT';
  /** NightResult with ned.breaths and oximetryTrace stripped — bulk arrays are in the sibling fields below */
  night: NightResult;
  nightIndex: number;
  totalNights: number;
  /** Per-breath data for IDB storage — lifted out of night to keep postMessage payload small */
  breaths?: Breath[];
  /** Oximetry trace for IDB storage — lifted out of night to keep postMessage payload small */
  oximetryTrace?: OximetryTraceData | null;
}

/** Which request the analysis worker was given, as a fixed value, 'idle' before the first (#1395). */
export type WorkerPhase = 'idle' | 'analyze' | 'oximetry_only' | 'extract_settings';

export interface WorkerError {
  type: 'ERROR';
  error: string;
  /**
   * Fixed reason for a failure the worker caught itself (#1395), absent on an
   * error thrown by the analysis. The orchestrator reports it to Sentry.
   */
  checkpoint?: 'worker_unhandled_rejection';
  /** Fixed values only, never a file name, path or date. */
  tags?: { worker_phase: WorkerPhase };
}

export interface WorkerWarning {
  type: 'WARNING';
  checkpoint: string;
  detail: string;
  tags: Record<string, string | number>;
}

export interface WorkerSettingsDiagnostic {
  type: 'SETTINGS_DIAGNOSTIC';
  deviceModel: string;
  signalLabels: string[];
  identificationText: string | null;
  hasStrFile: boolean;
  /**
   * Why this diagnostic fired, when it is a known coverage gap rather than a
   * plain empty-settings/unsupported-device failure. 'untrusted_autoset_range':
   * AirSense auto mode where we have S.C.Press but not the AutoSet min/max range
   * (#1036). Drives the coverage-issue sweep + harvests the real signal labels.
   * Omitted for the existing empty-settings / AirCurve-partial diagnostics.
   */
  reason?: 'untrusted_autoset_range';
}

export interface WorkerSettingsRefreshResult {
  type: 'SETTINGS_REFRESH_RESULT';
  deviceModel: string;
  /** Settings resolved per requested night date (dates with no resolution are absent). */
  settingsByDate: Record<string, MachineSettings>;
  machineSummaryByDate: Record<string, MachineSummaryStats>;
  /** Raw STR row per resolved date (#1086), so refreshed nights can be re-translated later without the card. */
  settingsRawByDate?: Record<string, StrRawDay & { sourceDate: string }>;
  /**
   * True when the machine-summary extractor read this STR.edf without failing
   * (#1116). A date in settingsByDate with no machineSummaryByDate entry is
   * then a day the extractor left out as "no data" (#1137), not a failed read.
   */
  machineSummaryExtracted?: boolean;
}

/**
 * Device and file-format profile for diagnostics (#1087): sent once per
 * analysis run on every upload, healthy or not, so a device problem can be
 * sized against the whole base. Metadata only, see lib/device-format-metadata.ts.
 */
export interface WorkerDeviceProfile {
  type: 'DEVICE_PROFILE';
  deviceModel: string;
  signalLabels: string[];
  identificationText: string | null;
  hasStrFile: boolean;
  formatMetadata: import('./device-format-metadata').DeviceFormatMetadata;
}

export type WorkerResponse = WorkerProgress | WorkerResult | WorkerNightResult | WorkerOximetryResult | WorkerError | WorkerWarning | WorkerSettingsDiagnostic | WorkerSettingsRefreshResult | WorkerDeviceProfile;
