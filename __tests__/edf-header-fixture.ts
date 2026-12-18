/**
 * Shared synthetic EDF builder for the header-only parse tests (#531, #766).
 * One signal, Int16 samples, configurable start date/time and record count.
 * Not a test file: no `describe` here.
 */
export interface SyntheticEDFOptions {
  /** dd.MM.yy, the EDF startdate field. */
  startDate?: string;
  /** hh.mm.ss, the EDF starttime field. */
  startTime?: string;
  numDataRecords?: number;
  /** Write this literal string into the numDataRecords header field instead of numDataRecords, to test a non-numeric header value (#1018). */
  numDataRecordsRaw?: string;
  samplesPerRecord?: number;
  /** Signal label; anything without flow/flw/vent/affl makes parseEDF reject the body. */
  signalLabel?: string;
  /** EDF recordingId field (offset 88, 80 bytes). Fisher & Paykel SleepStyle
   *  packs its serial as the field's 7th whitespace-separated token (#2490). */
  recordingId?: string;
  /** Override the headerBytes field to build a malformed header. */
  headerBytesOverride?: number;
  /** Override the recordDuration field (default '1'). */
  recordDuration?: string;
  /** Data records actually present in the buffer (default: all claimed). Fewer makes a truncated file; zero makes parseEDF reject it. */
  actualRecords?: number;
  /** Trailing bytes after the complete records (a partial record). With actualRecords 0 and a huge samplesPerRecord this makes a > 50 KB file whose body parseEDF rejects. */
  extraBytes?: number;
}

export function buildSyntheticEDF(opts: SyntheticEDFOptions = {}): ArrayBuffer {
  const numDataRecords = opts.numDataRecords ?? 4;
  const samplesPerRecord = opts.samplesPerRecord ?? 25;
  const numSignals = 1;
  const headerBytes = 256 + numSignals * 256;
  const bytesPerRecord = samplesPerRecord * 2;
  const actualRecords = opts.actualRecords ?? numDataRecords;
  const buffer = new ArrayBuffer(headerBytes + actualRecords * bytesPerRecord + (opts.extraBytes ?? 0));
  const view = new DataView(buffer);
  const encoder = new TextEncoder();

  function writeField(offset: number, length: number, value: string): void {
    const padded = value.padEnd(length, ' ');
    new Uint8Array(buffer, offset, length).set(encoder.encode(padded.slice(0, length)));
  }

  writeField(0, 8, '0');
  writeField(8, 80, '');
  writeField(88, 80, opts.recordingId ?? '');
  writeField(168, 8, opts.startDate ?? '10.01.25');
  writeField(176, 8, opts.startTime ?? '22.30.00');
  writeField(184, 8, String(opts.headerBytesOverride ?? headerBytes));
  writeField(192, 44, '');
  writeField(236, 8, opts.numDataRecordsRaw ?? String(numDataRecords));
  writeField(244, 8, opts.recordDuration ?? '1');
  writeField(252, 4, String(numSignals));

  let offset = 256;
  writeField(offset, 16, opts.signalLabel ?? 'Flow');
  offset += 16;
  writeField(offset, 80, '');
  offset += 80;
  writeField(offset, 8, 'L/min');
  offset += 8;
  writeField(offset, 8, '-100');
  offset += 8;
  writeField(offset, 8, '100');
  offset += 8;
  writeField(offset, 8, '-32768');
  offset += 8;
  writeField(offset, 8, '32767');
  offset += 8;
  writeField(offset, 80, '');
  offset += 80;
  writeField(offset, 8, String(samplesPerRecord));
  offset += 8;
  writeField(offset, 32, '');

  let ptr = headerBytes;
  for (let rec = 0; rec < actualRecords; rec++) {
    for (let s = 0; s < samplesPerRecord; s++) {
      // A 4-second breath at 25 Hz (100 samples per cycle) so the engines see
      // something breath-shaped when a test runs the real worker over it.
      const i = rec * samplesPerRecord + s;
      view.setInt16(ptr, Math.round(Math.sin((2 * Math.PI * i) / 100) * 8000), true);
      ptr += 2;
    }
  }
  return buffer;
}
