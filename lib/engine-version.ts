// ============================================================
// AirwayLab — Engine Version
// Bumped when any analysis engine logic changes.
// Used to invalidate cached results and trigger re-contribution.
// ============================================================

/**
 * Current engine version. Bump this when any non-oximetry engine logic changes:
 * - lib/analyzers/glasgow-index.ts
 * - lib/analyzers/wat-engine.ts
 * - lib/analyzers/ned-engine.ts
 * - lib/parsers/night-grouper.ts (affects which data goes to which night)
 *
 * Oximetry has its own version below, so an oximetry-only change does not
 * invalidate every user's CPAP results (see OXIMETRY_ENGINE_VERSION).
 *
 * A bump is a forced full re-import for every user: persistence.ts clears the
 * cached nights on the next load and the orchestrator can no longer skip
 * already-analysed dates. For a large archive that is the whole card again,
 * and on Safari it has been a crash (#531, #766). So bump ONLY when a stored
 * result would be WRONG without it: a changed threshold, formula or grouping
 * rule that stored raw fields cannot correct at render time. Never bump to
 * backfill a new optional, validation-only or research-only field; leave it
 * undefined on cached nights and let it fill in as nights are re-analysed.
 * (0.13.0 below was exactly that kind of bump, which is why this note exists.)
 *
 * 0.10.0 — StoredWaveform now carries per-session boundaries (gap-aware flow
 * graph). Bumped so cached waveforms regenerate with the `sessions` field.
 * 0.11.0 — AirSense auto modes (APAP/AutoSet) now mark settings untrusted
 * (settingsSource 'unavailable', unavailableReason 'untrusted_autoset_range')
 * instead of presenting the fixed-CPAP pressure as the range (#1036). Bumped so
 * cached results re-run and stop showing the collapsed range + false warning.
 * 0.12.0 — Machine EVE event onsets (OA/CA/hypopnea) are now offset onto the
 * concatenated multi-session flow timeline (#244). The fix changed StoredWaveform
 * overlay content but not its shape, so cached waveforms at 0.11.0 keep drawing
 * the OLD misaligned boxes until re-analysed. Bumped so existing users regenerate
 * the overlay with the aligned events instead of waiting on the 90-day TTL (#266).
 * 0.12.1 — 0.12.0 shipped the file-level placement (#244); #270 corrects it to
 * per-event placement (each EVE event mapped to the session its OWN wall-clock
 * falls in — the multi-session case #244 left incomplete). Because 0.12.0 already
 * invalidated caches with the #244 logic, users who re-analysed in the gap would
 * otherwise stay on the file-level overlay. Re-bump so the corrected per-event
 * overlay reaches everyone (#270).
 *
 * NOT bumped for #677 (IFL Risk floor-rescale + watFL reband): the composite
 * and the traffic lights are computed at render time from stored raw fields,
 * so stored NightResults are byte-identical. A bump here would wipe every
 * user's persisted history (persistence.ts), every IDB waveform/PLD cache and
 * re-upload all contributed waveforms for no correctness gain. The IFL formula
 * carries its own tag instead (IFL_FORMULA_VERSION in lib/ifl-risk.ts), sent
 * with symptom contributions so the community pool can be segmented.
 *
 * 0.13.0 — wat-engine.ts computeWAT now also computes shadowFlattening (candidate
 * FL Score replacement "C"), captured for validation only — not displayed anywhere.
 * The WATResults shape changed, so cached results regenerate to backfill the field.
 *
 * NOT bumped for #1410 (Löwenstein pressures kept in the device's own hPa instead
 * of scaled by 1.01972 to cmH2O): the only stored values that change are pressure
 * fields of Prisma nights, and lib/legacy-prisma-units.ts divides them back on
 * every load (local cache and cloud). Fresh Prisma nights carry `unitsNormalized`,
 * so nothing is converted twice. No Prisma pressure trace is cached anywhere
 * (waveform and PLD caches are ResMed-only), so a bump would wipe every user's
 * cache for a fix that touches only Prisma nights.
 *
 * NOT bumped for #292 (the Glasgow night average leaves out a session with
 * nothing to score instead of counting it as all zeros). This IS a formula
 * change that stored fields cannot correct at render time: a night stores one
 * averaged GlasgowComponents, not per-session scores, so nothing on load can
 * tell which nights held such a session. A cached night of that kind stays
 * LOWER than the new value (lower reads as better for Glasgow) by
 * new value x (seconds in sessions with nothing to score / night seconds).
 * Held anyway, deliberately: on an 8 h night scoring 3.0, each 10 min of such
 * sessions lowers it by about 0.06 (a 2 min one: 2.99 vs 3.00), well under the
 * 0.3 night-over-night delta and the 1.0 / 2.0 Glasgow bands, while a bump
 * forces a full re-import on every user (#531, #766). Only a long session with
 * no breath found moves it far (6 h scored plus 2 h of zero flow: 2.25 vs
 * 3.00). A cached night keeps the old value until its own files change, the
 * cache is cleared, or the next ENGINE_VERSION bump; the 30-day expiry does
 * not end it for an active user, because every save resets savedAt. The #1735
 * clinical sign-off request states this trade-off. If it is not acceptable,
 * bump here instead.
 *
 * NOT bumped for #292 finding 7 (nedMedian on an even breath count is now the
 * mean of the two middle NED values instead of the upper one alone). Also a
 * formula change stored fields cannot correct: a night stores nedMedian, not
 * its breaths. A cached night with an even breath count stays HIGHER than the
 * new value by half the gap between its two middle NED values; an odd count is
 * unchanged. On a night of thousands of breaths those two values sit next to
 * each other, so the gap is close to 0. nedMedian is not drawn on the
 * dashboard: it reaches the CSV export, the AI insights payload and
 * contributions. Held for the same reason as above (a bump forces a full
 * re-import on every user, #531, #766); a cached night keeps the old value
 * until it is re-analysed or the next ENGINE_VERSION bump.
 */
export const ENGINE_VERSION = '0.13.0';

/**
 * Oximetry analysis version, decoupled from ENGINE_VERSION. Bump ONLY when
 * oximetry analysis changes:
 * - lib/analyzers/oximetry-engine.ts
 * - the oximetry attach / SA2-vs-CSV logic in workers/analysis-worker.ts
 * - lib/oximetry-trace.ts (trace shape)
 *
 * Bumping this re-prompts ONLY users who have oximetry data (their CPAP results
 * are preserved) and re-tags oximetry IDB traces + research contributions.
 * Held at 0.9.0 (the value existing oximetry IDB traces carry) and deliberately
 * NOT bumped alongside ENGINE_VERSION 0.10.0, since that waveform change did not
 * affect oximetry.
 *
 * NOT bumped for #1468 (several files per night, rates over recorded time):
 * single-file nights gave identical numbers, and there was no stored file to
 * rebuild a wiped result from.
 *
 * 1.0.0 (2026-11-11, #994): ODI3 and ODI4 come from one detection pass against
 * a running peak-hold baseline, divided by recorded time without gaps of 10 s
 * or more, and time below 94/90/88 is weighted by time instead of counted in
 * samples. Unlike #1468 this moves every oximetry night, single-file ones
 * included: on the three fixture nights ODI3 moved -5 to +30 percent and ODI4
 * +28 to +101 percent. Bumped (issue point 9) so stored 0.9.0 oximetry is dropped
 * with the re-upload notice and new nights are not stamped with the old
 * version. CPAP results are kept.
 */
export const OXIMETRY_ENGINE_VERSION = '1.0.0';

/**
 * Settings-extraction version, decoupled from ENGINE_VERSION (#640). Bump ONLY
 * when the OUTPUT of settings extraction changes for the same STR bytes:
 * - lib/parsers/settings-extractor.ts (values, mode/trigger/cycle labels,
 *   fingerprint inputs, machine summary)
 *
 * A persisted payload whose settingsVersion differs from this value (or is
 * absent — every payload saved before this stamp existed) is served as-is but
 * flagged settings-stale; on the user's next card selection the orchestrator
 * re-runs ONLY settings extraction against the freshly selected STR and
 * patches the cached nights, instead of wiping the whole analysis the way an
 * ENGINE_VERSION bump does. The #975/#513 Trigger/Cycle fixes shipped without
 * any invalidation and never reached cached users (#631) — that class of bug
 * is what this stamp exists to prevent.
 *
 * 1.1.0 — machine-summary-extractor.ts now converts STR leak/tidal-volume
 * summary stats by their declared unit (L/s->L/min, L->mL) and stores the
 * file's -1 "no data" sentinel as null instead of a small negative number
 * (#545). Bumped so cached nights re-extract the corrected values on the
 * next card selection without a full re-analysis.
 *
 * 1.2.0: ResMed mode table from OSCAR, per-mode AirCurve signals, AutoSet
 * range and APAP Min/Max labels (#1053, #1093). A separate bump from 1.1.0 so
 * a cache stamped 1.1.0 still re-extracts and picks up the mode fixes.
 *
 * 1.3.0: machine-summary-extractor.ts stores the STR -1 "no data" sentinel as
 * null for every summary field (AHI, event indices, SpO2, pressures), not
 * only leak/tidal volume, and no fault flag is derived from it (#1116).
 *
 * 1.4.0: machine-summary MaskOn/MaskOff are read from each day's own slots as
 * clock times (#1115); before, the flattened slot array gave another day's
 * value. Nights stamped below MASK_TIME_FIX_VERSION have them blanked on load.
 *
 * 1.5.0: 11-series on/off settings read one-based (1 Off, 2 On: EasyBreathe,
 * ramp, SmartStart, EPR, ClimateControl 1 Auto), fixed bilevel (S/ST/T) shows
 * the set EPAP/IPAP instead of the nightly medians, 11-series Mode 4 is S, and
 * a card with no readable model but 11-series signals keeps the 11-series
 * rules (#1863). Stored nights with a raw row re-translate on load.
 *
 * 1.6.0: an AirSense card whose model came back 'Unknown' reads Mode 2-5 on the
 * 11-series table (3 fixed CPAP, 2 AutoSet for Her with its own set range)
 * instead of calling it BiPAP (#2324). Bumped so stored nights re-extract on
 * the next card selection.
 */
export const SETTINGS_VERSION = '1.6.0';

/**
 * The last SETTINGS_VERSION that changed the machine summary itself, not only
 * the settings: 1.3.0 for the no-data values (#1116, #1137), 1.4.0 for the
 * per-day MaskOn/MaskOff clock times (#1115). The raw STR row a night stores
 * (#1086) holds settings only, so re-translating it on load cannot reach
 * summary values. A cache stamped below this floor (or with no valid stamp)
 * stays settings-stale after that re-translation, so the next card selection
 * re-extracts the summary from STR.edf. Raise it with every bump that changes
 * summary output; leave it for a settings-only bump, which the raw row covers
 * without the card.
 */
export const MACHINE_SUMMARY_REFRESH_VERSION = '1.4.0';

/**
 * The SETTINGS_VERSION floor a night's provenance.settingsVersion must meet
 * to trust its machine-summary leak/tidal-volume fields (#545 B1/S1). A
 * dedicated constant, not a reference to SETTINGS_VERSION, so a later
 * unrelated settings-version bump does not retroactively re-null nights that
 * already carry the #545 unit fix. A night with no stamp, or a stamp below
 * this floor, had its leak/tidVol fields nulled on load/hydration instead of
 * showing a value nobody can prove is on the right scale.
 */
export const MACHINE_SUMMARY_UNIT_FIX_VERSION = '1.1.0';

/**
 * The SETTINGS_VERSION floor a night's stamp must meet to trust its
 * machine-summary maskOnMin/maskOffMin (#1115). Separate from the #545 floor
 * for the same reason: a later bump must not re-blank nights already fixed.
 */
export const MASK_TIME_FIX_VERSION = '1.4.0';

/**
 * Waveform-extraction version, decoupled from ENGINE_VERSION (#684). Bump ONLY
 * when the CONTENT of a stored waveform changes for the same SD card:
 * - lib/waveform-worker.ts (what goes into the trace)
 * - lib/waveform-orchestrator.ts (which files reach the worker)
 *
 * Kept separate so a graph fix does not throw away every user's night
 * metrics: a stale waveform regenerates from the SD card on the next
 * selection, while the analysis it belongs to survives untouched. Bumping
 * ENGINE_VERSION for this would invalidate everything, which is what the
 * 0.12.0 note describes doing for a comparable overlay fix.
 *
 * 1.0.0 — first stamp. Introduced with the fix for waveforms that dropped a
 * night's post-midnight sessions, so caches written before it keep showing
 * only the first session until they regenerate.
 *
 * 1.1.0: StoredWaveform.leak is populated from PLD.edf leak channels (#612);
 * it was an empty placeholder before, so every cached waveform shows "No leak
 * data". Only waveform caches regenerate. Analysis results and ENGINE_VERSION
 * are untouched, per the no-backfill-bump rule (#767).
*/
export const WAVEFORM_VERSION = '1.1.0';

/**
 * Calibration version: tracks changes to displayed thresholds/formulas that move
 * a number or colour band WITHOUT changing what is stored (see the "NOT bumped
 * for #677" note above — those changes are exactly what this tracks). Bump on
 * any change to lib/thresholds.ts defaults, lib/ifl-risk.ts, or an analyzer
 * formula that moves a displayed number, and add a CALIBRATION_NOTES entry.
 * Never a wipe: existing nights are simply re-rendered with the new logic, and
 * the dashboard surfaces a dismissible "What changed" card explaining the move.
 */
export const CALIBRATION_VERSION = 2;

export const CALIBRATION_NOTES: Record<number, { date: string; note: string }> = {
  2: {
    date: '2026-09-07',
    note: 'FL Score colour bands now sit at 60 and 70 instead of 30 and 50, and the IFL Symptom Risk baseline was recalibrated. Your numbers and colours moved because of this update, not because your data changed.',
  },
};

export interface CalibrationNote {
  version: number;
  date: string;
  note: string;
}

/**
 * Notes for every calibration version newer than `stored`, up to and including
 * CALIBRATION_VERSION, ascending by version. `stored` is undefined for a user
 * who has never seen a calibration version (treated as 0, i.e. every note).
 */
export function calibrationNotesSince(
  stored: number | undefined
): CalibrationNote[] {
  const from = stored ?? 0;
  const versions = Object.keys(CALIBRATION_NOTES)
    .map(Number)
    .filter((version) => version > from && version <= CALIBRATION_VERSION)
    .sort((a, b) => a - b);
  return versions.map((version) => ({ version, ...CALIBRATION_NOTES[version]! }));
}
