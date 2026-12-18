/**
 * Flow-rate unit handling shared by the waveform parser (edf-parser.ts) and the
 * therapy-summary parser (pld-parser.ts).
 *
 * Both used to decide "per second, multiply by 60" with a substring check on
 * the EDF physical dimension. "ml/s" also contains "/s", so a millilitre
 * channel was scaled as if it were litres and read 1000x too high (#1138).
 * A dimension that reads exactly as a volume per time unit is now converted
 * exactly; anything else keeps the previous behaviour.
 */

const VOLUME_PER_TIME = /^(l|litres?|liters?|ml|millilitres?|milliliters?)\s*\/\s*(s|sec|second|min|minute|m)$/;

const MILLILITRE_UNITS = new Set(['ml', 'millilitre', 'millilitres', 'milliliter', 'milliliters']);
const PER_SECOND_UNITS = new Set(['s', 'sec', 'second']);

/**
 * Multiplier that turns a flow channel's physical values into L/min.
 *
 * @param physicalDimension EDF physical dimension text, e.g. "L/s", "ml/s".
 * @param physicalMax       EDF physical maximum, used only when the
 *                          dimension is not recognised.
 * @param smallMaxLimit     Below this physical maximum an unrecognised,
 *                          non-per-minute dimension is assumed to be L/s.
 */
export function flowToLitresPerMinuteFactor(
  physicalDimension: string,
  physicalMax: number,
  smallMaxLimit: number
): number {
  const unit = physicalDimension.toLowerCase().trim();

  const exact = VOLUME_PER_TIME.exec(unit);
  if (exact) {
    const volumeFactor = MILLILITRE_UNITS.has(exact[1]!) ? 1 / 1000 : 1;
    const timeFactor = PER_SECOND_UNITS.has(exact[2]!) ? 60 : 1;
    return volumeFactor * timeFactor;
  }

  // Unrecognised dimension: unchanged heuristic.
  const isPerSecond = unit.includes('/s');
  const isPerMinute = unit.includes('/min') || unit.includes('/m');
  return isPerSecond || (!isPerMinute && Math.abs(physicalMax) < smallMaxLimit) ? 60 : 1;
}

const LITRE_UNITS = new Set(['l', 'litre', 'liter']);

/**
 * Multiplier that turns a tidal-volume channel's physical values into mL.
 * Litre and millilitre labels (any case, spelled out or abbreviated) are read
 * exactly; anything else keeps the previous range guess (max under 5 is litres).
 */
export function volumeToMillilitresFactor(physicalDimension: string, physicalMax: number): number {
  const unit = physicalDimension.toLowerCase().trim();
  if (LITRE_UNITS.has(unit)) return 1000;
  if (MILLILITRE_UNITS.has(unit)) return 1;
  return Math.abs(physicalMax) < 5 ? 1000 : 1;
}
