// ============================================================
// AirwayLab — shared record-count repair for fixed-record EDF readers
// A device's own header numDataRecords field can be -1 ("unknown", allowed
// mid-recording by the EDF spec), 0, non-numeric (already coerced to 0 by the
// caller's parseInt(...) || 0), or simply stale-low, while the file on disk
// holds real data records. Every fixed-record-size reader (BRP/EDF, STR, EVE,
// CSL, PLD, SA2) derives a repaired count from the file size instead of
// trusting an undercounting header, the same way lowenstein-parser.ts already
// does for WMEDF (#1018 mechanism 1).
// ============================================================

/**
 * Derive a record count for a fixed-record-size reader.
 *
 * `repaired: true` means the header undercounted (<=0, or positive but lower
 * than what the file actually holds) and `count` is the file-size-derived,
 * whole-records-only replacement. An over-declared header (more records than
 * the file holds) is left untouched — `repaired: false`, `count` stays the
 * header value — that is the existing truncation path, unchanged.
 */
export function deriveRecordCount(
  headerValue: number,
  bufferBytes: number,
  headerBytes: number,
  bytesPerRecord: number
): { count: number; repaired: boolean } {
  const dataAreaBytes = bufferBytes - headerBytes;
  const sizeDerived = bytesPerRecord > 0 ? Math.max(0, Math.floor(dataAreaBytes / bytesPerRecord)) : 0;

  if (headerValue <= 0 || headerValue < sizeDerived) {
    return { count: sizeDerived, repaired: true };
  }
  return { count: headerValue, repaired: false };
}
