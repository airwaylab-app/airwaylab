/**
 * Shared flow-baseline centering helper.
 *
 * `rollingMeanBaseline` centers unsigned raw flow samples with a centered
 * rolling MEAN over `windowSeconds` (default 120s), computed via a
 * prefix-sum array so the whole recording centers in O(n) regardless of the
 * window size.
 *
 * Root-cause context (PR #1082 round 3, 2026-09-29): bmc-parser.ts's own
 * `normaliseFlow` centers with a rolling MEDIAN, and a two-stage (per-second
 * median, then rolling median-of-medians) median locks onto the breath
 * phase whenever the breath period lands on (or near) a whole number of
 * seconds relative to the per-second bucketing — the baseline itself then
 * oscillates with breathing (observed ~±15 raw units) instead of staying
 * flat. Reused for Weinmann in round 2 of this PR, that phase-lock roughly
 * doubled the detected breath count (3569 vs a true 1800 on a 2h synthetic
 * fixture) and inflated the NED score by more than an order of magnitude
 * (26.5 vs ~0 for a pure, non-flow-limited sine waveform that should read
 * ~0). A rolling MEAN does not have this failure mode: averaging is a
 * linear operator, so a window spanning any whole number of full breathing
 * cycles averages the breathing signal itself out to ~0, independent of how
 * many seconds each cycle spans.
 *
 * Deliberately NOT wired into bmc-parser.ts's normaliseFlow in this PR —
 * BMC's own median baseline is a pre-existing, separately-tracked issue
 * (its own PR, clinical sign-off, ENGINE_VERSION bump, since it would shift
 * already-shipped users' recorded metrics). Weinmann is a brand-new beta
 * surface with no production data yet, so it adopts the corrected approach
 * immediately rather than inheriting BMC's bug.
 */
export function rollingMeanBaseline(
  raw: Uint16Array,
  samplingRate: number,
  windowSeconds = 120
): Float32Array {
  const n = raw.length;
  const result = new Float32Array(n);
  if (n === 0) return result;

  // Prefix sums over the raw samples -> any window's sum in O(1).
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i]! + raw[i]!;

  const halfWindow = Math.round((windowSeconds * samplingRate) / 2);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - halfWindow);
    const b = Math.min(n, i + halfWindow + 1);
    const windowMean = (prefix[b]! - prefix[a]!) / (b - a);
    // Subtract the mean so zero = no flow; sign convention is unchanged
    // from the raw samples (higher raw = inspiration = positive here).
    result[i] = raw[i]! - windowMean;
  }

  return result;
}
