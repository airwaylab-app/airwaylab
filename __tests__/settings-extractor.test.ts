import { describe, it, expect } from 'vitest';
import { parseIdentification, getSettingsForDate, sensitivityLabel, sensitivityLabelForSignal, extractSettings, resolveResMedMode, isResMedElevenSeries, extractSettingsWithRaw, retranslateSettings } from '@/lib/parsers/settings-extractor';
import type { MachineSettings } from '@/lib/types';

describe('parseIdentification', () => {
  it('parses top-level ModelNumber JSON', () => {
    const json = JSON.stringify({ ModelNumber: 'AirSense 11 AutoSet' });
    expect(parseIdentification(json)).toBe('AirSense 11 AutoSet');
  });

  it('parses top-level ProductName JSON', () => {
    const json = JSON.stringify({ ProductName: 'AirCurve 10 VAuto' });
    expect(parseIdentification(json)).toBe('AirCurve 10 VAuto');
  });

  it('prefers ModelNumber over ProductName', () => {
    const json = JSON.stringify({
      ModelNumber: 'AirSense 11',
      ProductName: 'AirSense 11 Elite',
    });
    expect(parseIdentification(json)).toBe('AirSense 11');
  });

  it('handles iVAPS nested IdentificationProfiles (array)', () => {
    const json = JSON.stringify({
      IdentificationProfiles: [
        { ModelNumber: 'AirCurve 10 ST-A iVAPS', ProductName: 'iVAPS Device' },
      ],
    });
    expect(parseIdentification(json)).toBe('AirCurve 10 ST-A iVAPS');
  });

  it('handles iVAPS nested IdentificationProfiles (object)', () => {
    const json = JSON.stringify({
      IdentificationProfiles: {
        ModelNumber: 'AirCurve 10 ASV',
      },
    });
    expect(parseIdentification(json)).toBe('AirCurve 10 ASV');
  });

  it('handles empty IdentificationProfiles array', () => {
    const json = JSON.stringify({
      IdentificationProfiles: [],
    });
    expect(parseIdentification(json)).toBe('Unknown');
  });

  it('handles IdentificationProfiles with ProductName only', () => {
    const json = JSON.stringify({
      IdentificationProfiles: [
        { ProductName: 'iVAPS ST-A' },
      ],
    });
    expect(parseIdentification(json)).toBe('iVAPS ST-A');
  });

  it('parses key=value format', () => {
    const text = 'Version=1.0\nModelNumber=AirSense 10\nSerial=12345';
    expect(parseIdentification(text)).toBe('AirSense 10');
  });

  it('parses key:value format', () => {
    const text = 'Version: 1.0\nProductName: AirCurve 11\nSerial: 12345';
    expect(parseIdentification(text)).toBe('AirCurve 11');
  });

  // Real Identification.tgt is #-header format (#306): the full product name
  // lives on the #PNA line with ™ separators. Losing the variant suffix to the
  // generic family fallback silently disabled the mode-8 VAuto remap.
  it('parses the real #PNA header format with trademark separators (VAuto)', () => {
    const text = '#SRN 22212345678\n#PNA AirCurve™10™VAuto\n#PCD 37522';
    expect(parseIdentification(text)).toBe('AirCurve 10 VAuto');
  });

  it('parses #PNA for AirSense with the variant preserved', () => {
    const text = '#SRN 11122233344\n#PNA AirSense™10™AutoSet™\n#PCD 37028';
    expect(parseIdentification(text)).toBe('AirSense 10 AutoSet');
  });

  it('parses #PNA for an ASV device with the variant preserved', () => {
    const text = '#SRN 999\n#PNA AirCurve™10™ASVAuto\n#PCD 37000';
    expect(parseIdentification(text)).toBe('AirCurve 10 ASVAuto');
  });

  it('parses the on-card underscore variant seen in production diagnostics', () => {
    // Live device_diagnostics data (2026-08-01): 1004 rows carry #PNA and the
    // separator is an underscore, e.g. AirCurve_10_VAuto (863 of them).
    const text = '#SRN 123\n#PNA AirCurve_10_VAuto\n#PCD 37522';
    expect(parseIdentification(text)).toBe('AirCurve 10 VAuto');
  });

  it('#PNA wins over the generic family substring fallback', () => {
    // Without #PNA parsing this returned bare 'AirCurve' and the VAuto gate
    // in extractSettings could never fire.
    const text = '#PNA AirCurve™11™VAuto';
    expect(parseIdentification(text)).not.toBe('AirCurve');
    expect(parseIdentification(text)).toBe('AirCurve 11 VAuto');
  });

  it('detects AirCurve from unstructured text', () => {
    const text = 'This device is an AirCurve model.';
    expect(parseIdentification(text)).toBe('AirCurve');
  });

  it('detects AirSense from unstructured text', () => {
    const text = 'Device type: AirSense series';
    expect(parseIdentification(text)).toBe('AirSense');
  });

  it('returns Unknown for unrecognizable input', () => {
    expect(parseIdentification('random gibberish text')).toBe('Unknown');
  });

  it('returns Unknown for empty string', () => {
    expect(parseIdentification('')).toBe('Unknown');
  });

  it('handles invalid JSON gracefully', () => {
    expect(parseIdentification('{invalid json')).toBe('Unknown');
  });
});

describe('getSettingsForDate', () => {
  const makeSettings = (model: string): MachineSettings => ({
    deviceModel: model,
    epap: 8,
    ipap: 12,
    pressureSupport: 4,
    papMode: 'APAP',
    riseTime: null,
    trigger: 'medium',
    cycle: 'medium',
    easyBreathe: true,
    settingsSource: 'extracted',
  });

  const dailySettings: Record<string, MachineSettings> = {
    '2026-01-10': makeSettings('Jan10'),
    '2026-01-12': makeSettings('Jan12'),
    '2026-01-15': makeSettings('Jan15'),
  };

  it('returns exact match when available', () => {
    const result = getSettingsForDate(dailySettings, '2026-01-12');
    expect(result?.deviceModel).toBe('Jan12');
  });

  it('falls back to nearest earlier date', () => {
    const result = getSettingsForDate(dailySettings, '2026-01-13');
    expect(result?.deviceModel).toBe('Jan12');
  });

  it('returns null for dates before all entries, never a later row (#366)', () => {
    const result = getSettingsForDate(dailySettings, '2026-01-05');
    expect(result).toBeNull();
  });

  it('does not borrow a later device after a switch (#366)', () => {
    const switched: Record<string, MachineSettings> = {
      '2026-03-01': { ...makeSettings('NewBiPAP'), papMode: 'VAuto' },
    };
    expect(getSettingsForDate(switched, '2026-02-27')).toBeNull();
    expect(getSettingsForDate(switched, '2026-03-02')?.papMode).toBe('VAuto');
  });

  it('stamps settingsSourceDate with the exact row used', () => {
    expect(getSettingsForDate(dailySettings, '2026-01-12')?.settingsSourceDate).toBe('2026-01-12');
  });

  it('stamps settingsSourceDate with the earlier row on fallback, without changing the row chosen', () => {
    const result = getSettingsForDate(dailySettings, '2026-01-14');
    expect(result?.deviceModel).toBe('Jan12');
    expect(result?.settingsSourceDate).toBe('2026-01-12');
  });

  it('uses latest settings for dates after all entries', () => {
    const result = getSettingsForDate(dailySettings, '2026-01-20');
    expect(result?.deviceModel).toBe('Jan15');
  });

  it('returns null for empty settings map', () => {
    const result = getSettingsForDate({}, '2026-01-15');
    expect(result).toBeNull();
  });
});

describe('parseIdentification — AirCurve 11 nested JSON', () => {
  it('parses FlowGenerator.IdentificationProfiles.Product.ProductName', () => {
    const json = JSON.stringify({
      FlowGenerator: {
        IdentificationProfiles: {
          Product: {
            ProductName: 'AirCurve11VAuto',
            SerialNumber: '12345',
          },
        },
      },
    });
    expect(parseIdentification(json)).toBe('AirCurve11VAuto');
  });

  it('prefers FlowGenerator.Product.ProductName over ModelNumber', () => {
    const json = JSON.stringify({
      FlowGenerator: {
        IdentificationProfiles: {
          Product: {
            ModelNumber: 'AC11-VAuto-Rev2',
            ProductName: 'AirCurve11VAuto',
          },
        },
      },
    });
    // ProductName is checked first in the FlowGenerator path (matching AirCurve 11 real data)
    expect(parseIdentification(json)).toBe('AirCurve11VAuto');
  });

  it('parses real AirCurve 11 Identification.json structure', () => {
    // Based on actual John Lally SD card data
    const json = JSON.stringify({
      FlowGenerator: {
        IdentificationProfiles: {
          Product: {
            UniversalIdentifier: '555055d5-9b5a-41ba-b56f-e304d608fbaa',
            SerialNumber: '23244217860',
            ProductCode: '39494',
            ProductName: 'AirCurve11VAuto',
            FdaUniqueDeviceIdentifier: '',
            ProductGeographicIdentifier: 'USA',
          },
          Hardware: { HardwareIdentifier: '(90)R390-7689' },
          Software: { ApplicationIdentifier: 'SW04600.16.8.5.0' },
        },
      },
    });
    expect(parseIdentification(json)).toBe('AirCurve11VAuto');
  });

  it('falls back to top-level fields when FlowGenerator has no Product', () => {
    const json = JSON.stringify({
      FlowGenerator: { IdentificationProfiles: {} },
      ProductName: 'AirSense 11 AutoSet',
    });
    expect(parseIdentification(json)).toBe('AirSense 11 AutoSet');
  });
});

describe('sensitivityLabel: shared zero-based 0-4 table', () => {
  it('maps the 0-4 scale', () => {
    expect(sensitivityLabel(0)).toBe('very low');
    expect(sensitivityLabel(1)).toBe('low');
    expect(sensitivityLabel(2)).toBe('medium');
    expect(sensitivityLabel(3)).toBe('high');
    expect(sensitivityLabel(4)).toBe('very high');
  });

  it('returns N/A for undefined', () => {
    expect(sensitivityLabel(undefined)).toBe('N/A');
  });
});

describe('sensitivityLabelForSignal: 11-series one-based values (#1733)', () => {
  it('shifts 1-5 onto the shared table whatever the header declares', () => {
    expect(sensitivityLabelForSignal(1, { physicalMin: 0, physicalMax: 16 }, true)).toBe('very low');
    expect(sensitivityLabelForSignal(3, { physicalMin: 0, physicalMax: 16 }, true)).toBe('medium');
    expect(sensitivityLabelForSignal(5, { physicalMin: 0, physicalMax: 16 }, true)).toBe('very high');
    expect(sensitivityLabelForSignal(3, { physicalMin: 0, physicalMax: 4 }, true)).toBe('medium');
    expect(sensitivityLabelForSignal(3, undefined, true)).toBe('medium');
  });

  it('keeps N/A and shows the raw number outside 1-5', () => {
    expect(sensitivityLabelForSignal(undefined, undefined, true)).toBe('N/A');
    expect(sensitivityLabelForSignal(0, undefined, true)).toBe('0');
    expect(sensitivityLabelForSignal(6, undefined, true)).toBe('6');
  });
});

describe('sensitivityLabelForSignal — header-declared enum origin (#513)', () => {
  it('0-4 declared range: raw 3 = high', () => {
    expect(sensitivityLabelForSignal(3, { physicalMin: 0, physicalMax: 4 })).toBe('high');
    expect(sensitivityLabelForSignal(2, { physicalMin: 0, physicalMax: 4 })).toBe('medium');
  });

  it('1-5 declared range shifts the origin: raw 3 = medium (#513 reporter)', () => {
    // AirCurve 11 set Trigger=Medium; OSCAR reads Medium; we showed High.
    expect(sensitivityLabelForSignal(3, { physicalMin: 1, physicalMax: 5 })).toBe('medium');
    expect(sensitivityLabelForSignal(1, { physicalMin: 1, physicalMax: 5 })).toBe('very low');
    expect(sensitivityLabelForSignal(5, { physicalMin: 1, physicalMax: 5 })).toBe('very high');
  });

  it('non-five-step or junk declared ranges fall back to the absolute map', () => {
    expect(sensitivityLabelForSignal(3, { physicalMin: 0, physicalMax: 0 })).toBe('high');
    expect(sensitivityLabelForSignal(3, { physicalMin: -32768, physicalMax: 32767 })).toBe('high');
    expect(sensitivityLabelForSignal(3, { physicalMin: 0, physicalMax: 7 })).toBe('high');
  });

  it('missing signal metadata falls back to the absolute map', () => {
    expect(sensitivityLabelForSignal(3, undefined)).toBe('high');
    expect(sensitivityLabelForSignal(undefined, { physicalMin: 0, physicalMax: 4 })).toBe('N/A');
  });

  it('returns the raw number for unmapped values', () => {
    expect(sensitivityLabel(7)).toBe('7');
  });
});

// ============================================================
// parseIdentification — SETTINGS/CurrentSettings.json fallback (AIR-1802)
// AirSense 11 lacks Identification.tgt; device model comes from
// SETTINGS/CurrentSettings.json via the optional second parameter.
// ============================================================

describe('parseIdentification — CurrentSettings.json fallback', () => {
  it('returns model from FlowGenerator.ProductName when primary is empty', () => {
    const currentSettings = JSON.stringify({
      FlowGenerator: { ProductName: 'AirSense11AutoSet', SerialNumber: '23253088114' },
    });
    expect(parseIdentification('', currentSettings)).toBe('AirSense11AutoSet');
  });

  it('returns model from FlowGenerator.ModelNumber when ProductName absent', () => {
    const currentSettings = JSON.stringify({
      FlowGenerator: { ModelNumber: 'AirSense 11 Elite', SerialNumber: '23253088114' },
    });
    expect(parseIdentification('', currentSettings)).toBe('AirSense 11 Elite');
  });

  it('returns model from Device.ProductName when FlowGenerator absent', () => {
    const currentSettings = JSON.stringify({
      Device: { ProductName: 'AirSense 11 AutoSet', SerialNumber: '23253088114' },
    });
    expect(parseIdentification('', currentSettings)).toBe('AirSense 11 AutoSet');
  });

  it('returns model from Device.ModelNumber when ProductName absent', () => {
    const currentSettings = JSON.stringify({
      Device: { ModelNumber: 'AirSense 11' },
    });
    expect(parseIdentification('', currentSettings)).toBe('AirSense 11');
  });

  it('returns model from top-level ProductName in CurrentSettings.json', () => {
    const currentSettings = JSON.stringify({ ProductName: 'AirSense 11 AutoSet' });
    expect(parseIdentification('', currentSettings)).toBe('AirSense 11 AutoSet');
  });

  it('uses primary Identification.tgt result even when currentSettingsJson present', () => {
    const primary = JSON.stringify({ ModelNumber: 'AirCurve 10 VAuto' });
    const currentSettings = JSON.stringify({
      FlowGenerator: { ProductName: 'AirSense11AutoSet' },
    });
    expect(parseIdentification(primary, currentSettings)).toBe('AirCurve 10 VAuto');
  });

  it('falls through to currentSettingsJson when primary yields Unknown', () => {
    const currentSettings = JSON.stringify({
      FlowGenerator: { ProductName: 'AirSense11AutoSet' },
    });
    expect(parseIdentification('random gibberish', currentSettings)).toBe('AirSense11AutoSet');
  });

  it('returns Unknown when both primary and currentSettingsJson fail', () => {
    const currentSettings = JSON.stringify({ SomethingElse: 'no model here' });
    expect(parseIdentification('', currentSettings)).toBe('Unknown');
  });

  it('returns Unknown when currentSettingsJson is undefined', () => {
    expect(parseIdentification('')).toBe('Unknown');
  });

  it('handles invalid currentSettingsJson JSON gracefully', () => {
    expect(parseIdentification('', '{invalid json')).toBe('Unknown');
  });

  it('integration: no Identification.tgt, AirSense 11 CurrentSettings.json', () => {
    // Synthetic file structure matching a real AirSense 11 SD card.
    // Device has only SETTINGS/CurrentSettings.json, no Identification.tgt.
    const currentSettings = JSON.stringify({
      FlowGenerator: {
        ProductName: 'AirSense11AutoSet',
        SerialNumber: '23253088114',
        FirmwareVersion: '3.14.0.38466',
      },
      Settings: {
        Therapy: { CPAP: { Pressure: 9 } },
      },
    });
    // Primary text is empty (no Identification.tgt)
    const result = parseIdentification('', currentSettings);
    expect(result).toBe('AirSense11AutoSet');
    // Verify the result is recognised as AirSense 11 by downstream device detection
    expect(/airsense[\s_]?11/i.test(result)).toBe(true);
  });
});

// ============================================================
// Helpers — build synthetic STR.edf buffers for extractSettings tests
// ============================================================

function buildSTRBuffer(
  signalDefs: { label: string; values: number[]; physMin?: number; physMax?: number }[]
): ArrayBuffer {
  const numSignals = signalDefs.length;
  const numDataRecords = signalDefs[0]?.values.length ?? 1;
  const samplesPerRecord = 1;
  const headerBytes = 256 + numSignals * 256;
  const dataSize = numDataRecords * numSignals * samplesPerRecord * 2;
  const totalSize = headerBytes + dataSize;

  const buf = new ArrayBuffer(totalSize);
  const view = new DataView(buf);
  const rawView = new Uint8Array(buf);
  const encoder = new TextEncoder();

  const writeField = (offset: number, value: string, length: number) => {
    const bytes = encoder.encode(value.padEnd(length).slice(0, length));
    rawView.set(bytes, offset);
  };

  writeField(0, '0', 8);
  writeField(8, '', 80);
  writeField(88, '', 80);
  writeField(168, '01.01.26', 8);
  writeField(176, '00.00.00', 8);
  writeField(184, String(headerBytes), 8);
  writeField(192, '', 44);
  writeField(236, String(numDataRecords), 8);
  writeField(244, '86400', 8);
  writeField(252, String(numSignals), 4);

  let offset = 256;
  for (let i = 0; i < numSignals; i++) writeField(offset + i * 16, signalDefs[i]!.label, 16);
  offset += numSignals * 16;
  for (let i = 0; i < numSignals; i++) writeField(offset + i * 80, '', 80);
  offset += numSignals * 80;
  for (let i = 0; i < numSignals; i++) writeField(offset + i * 8, '', 8);
  offset += numSignals * 8;
  for (let i = 0; i < numSignals; i++) writeField(offset + i * 8, String(signalDefs[i]!.physMin ?? 0), 8);
  offset += numSignals * 8;
  for (let i = 0; i < numSignals; i++) writeField(offset + i * 8, String(signalDefs[i]!.physMax ?? 100), 8);
  offset += numSignals * 8;
  for (let i = 0; i < numSignals; i++) writeField(offset + i * 8, '0', 8);
  offset += numSignals * 8;
  for (let i = 0; i < numSignals; i++) writeField(offset + i * 8, '32767', 8);
  offset += numSignals * 8;
  for (let i = 0; i < numSignals; i++) writeField(offset + i * 80, '', 80);
  offset += numSignals * 80;
  for (let i = 0; i < numSignals; i++) writeField(offset + i * 8, String(samplesPerRecord), 8);
  offset += numSignals * 8;
  for (let i = 0; i < numSignals; i++) writeField(offset + i * 32, '', 32);

  let dataPtr = headerBytes;
  for (let rec = 0; rec < numDataRecords; rec++) {
    for (let sig = 0; sig < numSignals; sig++) {
      const physMin = signalDefs[sig]!.physMin ?? 0;
      const physMax = signalDefs[sig]!.physMax ?? 100;
      const scale = (physMax - physMin) / 32767;
      const physical = signalDefs[sig]!.values[rec] ?? 0;
      const digital = Math.round((physical - physMin) / scale);
      view.setInt16(dataPtr, digital, true);
      dataPtr += 2;
    }
  }
  return buf;
}

// ============================================================
// parseIdentification — AirSense 11 detection
// ============================================================

describe('parseIdentification — AirSense 11 identification', () => {
  it('parses AirSense 11 AutoSet from top-level ModelNumber', () => {
    const json = JSON.stringify({ ModelNumber: 'AirSense 11 AutoSet' });
    expect(parseIdentification(json)).toBe('AirSense 11 AutoSet');
  });

  it('parses AirSense 11 Elite from top-level ModelNumber', () => {
    const json = JSON.stringify({ ModelNumber: 'AirSense 11 Elite' });
    expect(parseIdentification(json)).toBe('AirSense 11 Elite');
  });

  it('parses AirSense11AutoSet (no spaces) from FlowGenerator nested structure', () => {
    // AirSense 11 firmware may use the same FlowGenerator JSON format as AirCurve 11
    const json = JSON.stringify({
      FlowGenerator: {
        IdentificationProfiles: {
          Product: {
            ProductName: 'AirSense11AutoSet',
            SerialNumber: '23199876543',
          },
        },
      },
    });
    expect(parseIdentification(json)).toBe('AirSense11AutoSet');
  });

  it('parses AirSense 11 ModelNumber from FlowGenerator nested structure', () => {
    const json = JSON.stringify({
      FlowGenerator: {
        IdentificationProfiles: {
          Product: {
            ModelNumber: 'AS11-AutoSet-Rev1',
            ProductName: 'AirSense11AutoSet',
          },
        },
      },
    });
    // ProductName is checked first in FlowGenerator path
    expect(parseIdentification(json)).toBe('AirSense11AutoSet');
  });

  it('AirSense 11 model string does NOT match AirCurve 11 substring', () => {
    // Verifies isAirCurve11 = false for AirSense 11 devices — they use CPAP signal paths
    const as11Model = 'AirSense 11 AutoSet';
    const normalized = as11Model.replace(/\s/g, '').toLowerCase();
    expect(normalized.includes('aircurve11')).toBe(false);
    expect(normalized.includes('airsense')).toBe(true);
  });
});

// ============================================================
// extractSettings — AirCurve 10 VAuto mode mapping (AIR-1437)
// ============================================================

describe('extractSettings — AirCurve 10 VAuto', () => {
  it('maps mode 8 to VAuto for AirCurve 10 VAuto', () => {
    const buf = buildSTRBuffer([
      { label: 'Date',       values: [0],  physMin: 0,  physMax: 36500 },
      { label: 'TgtIPAP.50', values: [15], physMin: 4,  physMax: 25 },
      { label: 'TgtEPAP.50', values: [8],  physMin: 4,  physMax: 25 },
      { label: 'Mode',       values: [8],  physMin: 0,  physMax: 10 },
    ]);
    const result = extractSettings(buf, 'AirCurve 10 VAuto');
    const dates = Object.keys(result);
    expect(dates.length).toBeGreaterThan(0);
    expect(result[dates[0]!]!.papMode).toBe('VAuto');
  });

  it('end-to-end #513: AirCurve 11 declaring a 1-5 trigger range renders raw 3 as medium', () => {
    const buf = buildSTRBuffer([
      { label: 'Date',         values: [0],  physMin: 0, physMax: 36500 },
      { label: 'TgtIPAP.50',   values: [15], physMin: 4, physMax: 25 },
      { label: 'TgtEPAP.50',   values: [8],  physMin: 4, physMax: 25 },
      { label: 'Mode',         values: [8],  physMin: 0, physMax: 10 },
      { label: 'S.VA.Trigger', values: [3],  physMin: 1, physMax: 5 },
      { label: 'S.VA.Cycle',   values: [3],  physMin: 1, physMax: 5 },
    ]);
    const result = extractSettings(buf, 'AirCurve 11 VAuto');
    const dates = Object.keys(result);
    expect(result[dates[0]!]!.trigger).toBe('medium');
    expect(result[dates[0]!]!.cycle).toBe('medium');
  });

  it('end-to-end #1733: an AirCurve 11 declaring 0-4 still reads one-based, raw 3 = medium', () => {
    const buf = buildSTRBuffer([
      { label: 'Date',         values: [0],  physMin: 0, physMax: 36500 },
      { label: 'TgtIPAP.50',   values: [15], physMin: 4, physMax: 25 },
      { label: 'TgtEPAP.50',   values: [8],  physMin: 4, physMax: 25 },
      { label: 'Mode',         values: [8],  physMin: 0, physMax: 10 },
      { label: 'S.VA.Trigger', values: [3],  physMin: 0, physMax: 4 },
      { label: 'S.VA.Cycle',   values: [3],  physMin: 0, physMax: 4 },
    ]);
    const result = extractSettings(buf, 'AirCurve 11 VAuto');
    const dates = Object.keys(result);
    expect(result[dates[0]!]!.trigger).toBe('medium');
    expect(result[dates[0]!]!.cycle).toBe('medium');
  });

  it('does NOT remap mode 8 for AirCurve 10 ST-A (iVAPS device)', () => {
    const buf = buildSTRBuffer([
      { label: 'Date',       values: [0],  physMin: 0,  physMax: 36500 },
      { label: 'TgtIPAP.50', values: [15], physMin: 4,  physMax: 25 },
      { label: 'TgtEPAP.50', values: [8],  physMin: 4,  physMax: 25 },
      { label: 'Mode',       values: [8],  physMin: 0,  physMax: 10 },
    ]);
    const result = extractSettings(buf, 'AirCurve 10 ST-A');
    const dates = Object.keys(result);
    expect(dates.length).toBeGreaterThan(0);
    expect(result[dates[0]!]!.papMode).toBe('iVAPS');
  });

  it('uses S.VA.Trigger exact-match over substring for AirCurve 10', () => {
    const buf = buildSTRBuffer([
      { label: 'Date',         values: [0],  physMin: 0,  physMax: 36500 },
      { label: 'TgtIPAP.50',   values: [15], physMin: 4,  physMax: 25 },
      { label: 'TgtEPAP.50',   values: [8],  physMin: 4,  physMax: 25 },
      { label: 'Mode',         values: [5],  physMin: 0,  physMax: 10 },
      { label: 'S.VA.Trigger', values: [3],  physMin: 0,  physMax: 4 },
      { label: 'S.VA.Cycle',   values: [2],  physMin: 0,  physMax: 4 },
    ]);
    const result = extractSettings(buf, 'AirCurve 10 VAuto');
    const dates = Object.keys(result);
    expect(dates.length).toBeGreaterThan(0);
    // Old scale: 3 = high
    expect(result[dates[0]!]!.trigger).toBe('high');
  });
});

// ============================================================
// extractSettings — AirSense 11 CPAP signal extraction
// ============================================================

describe('extractSettings — AirSense card with an Unknown model (#2324)', () => {
  const airSense = (mode: number, extra: Array<{ label: string; values: number[]; physMin: number; physMax: number }> = []) => buildSTRBuffer([
    { label: 'Date',            values: [0],    physMin: 0, physMax: 36500 },
    { label: 'S.C.Press',       values: [12],   physMin: 4, physMax: 20 },
    { label: 'S.EPR.Level',     values: [0],    physMin: 0, physMax: 3 },
    { label: 'S.EPR.EPREnable', values: [1],    physMin: 0, physMax: 2 },
    { label: 'Mode',            values: [mode], physMin: 0, physMax: 10 },
    ...extra,
  ]);

  it('reads an 11-series fixed CPAP (3) as CPAP, not BiPAP, when Identification gave no model', () => {
    const day = Object.values(extractSettings(airSense(3), 'Unknown'))[0]!;
    expect(day.papMode).toBe('CPAP');
  });

  it('reads 11-series AutoSet for Her (2) with its own set range', () => {
    const day = Object.values(extractSettings(airSense(2, [
      { label: 'S.AFH.MinPress', values: [7],  physMin: 4, physMax: 20 },
      { label: 'S.AFH.MaxPress', values: [18], physMin: 4, physMax: 20 },
    ]), 'Unknown'))[0]!;
    expect(day.papMode).toBe('AutoSet');
    expect(day.epap).toBeCloseTo(7, 1);
    expect(day.ipap).toBeCloseTo(18, 1);
  });

  it('keeps CPAP (0) and APAP (1), which both enums agree on', () => {
    expect(Object.values(extractSettings(airSense(0), 'Unknown'))[0]!.papMode).toBe('CPAP');
    expect(Object.values(extractSettings(airSense(1), 'Unknown'))[0]!.papMode).toBe('APAP');
  });

  it('leaves a bilevel card with an Unknown model on the 10-series table', () => {
    const buf = buildSTRBuffer([
      { label: 'Date',       values: [0],  physMin: 0, physMax: 36500 },
      { label: 'TgtIPAP.50', values: [15], physMin: 4, physMax: 25 },
      { label: 'TgtEPAP.50', values: [8],  physMin: 4, physMax: 25 },
      { label: 'Mode',       values: [3],  physMin: 0, physMax: 10 },
    ]);
    expect(Object.values(extractSettings(buf, 'Unknown'))[0]!.papMode).toBe('BiPAP');
  });
});

describe('extractSettings — AirSense 11 CPAP', () => {
  it('extracts CPAP pressure via S.C.Press signal path (AirSense 10/11)', () => {
    const buf = buildSTRBuffer([
      { label: 'Date',            values: [0],   physMin: 0,   physMax: 36500 },
      { label: 'S.C.Press',       values: [9.0], physMin: 4,   physMax: 20 },
      { label: 'S.EPR.Level',     values: [2],   physMin: 0,   physMax: 3 },
      { label: 'S.EPR.EPREnable', values: [2],   physMin: 0,   physMax: 2 }, // one-based on the 11-series: 2 is On
      { label: 'Mode',            values: [0],   physMin: 0,   physMax: 10 },
    ]);
    const result = extractSettings(buf, 'AirSense 11 AutoSet');
    const dates = Object.keys(result);
    expect(dates).toHaveLength(1);
    const day = result[dates[0]!]!;
    expect(day.deviceModel).toBe('AirSense 11 AutoSet');
    expect(day.papMode).toBe('CPAP');
    expect(day.ipap).toBeCloseTo(9.0, 1);
    // EPR on at level 2 → epap = 9.0 - 2 = 7.0
    expect(day.epap).toBeCloseTo(7.0, 1);
    // AirSense 11 CPAP has no trigger/cycle settings
    expect(day.trigger).toBe('N/A');
    expect(day.cycle).toBe('N/A');
  });

  it('extracts APAP mode for AirSense 11', () => {
    const buf = buildSTRBuffer([
      { label: 'Date',            values: [0],   physMin: 0,   physMax: 36500 },
      { label: 'S.C.Press',       values: [8.5], physMin: 4,   physMax: 20 },
      { label: 'S.EPR.Level',     values: [0],   physMin: 0,   physMax: 3 },
      { label: 'S.EPR.EPREnable', values: [0],   physMin: 0,   physMax: 1 },
      { label: 'Mode',            values: [1],   physMin: 0,   physMax: 10 },
    ]);
    const result = extractSettings(buf, 'AirSense 11 AutoSet');
    const day = result[Object.keys(result)[0]!]!;
    expect(day.papMode).toBe('APAP');
  });

  it('extracts AutoSet mode for AirSense 11', () => {
    const buf = buildSTRBuffer([
      { label: 'Date',            values: [0],   physMin: 0,   physMax: 36500 },
      { label: 'S.C.Press',       values: [10],  physMin: 4,   physMax: 20 },
      { label: 'S.EPR.Level',     values: [0],   physMin: 0,   physMax: 3 },
      { label: 'S.EPR.EPREnable', values: [0],   physMin: 0,   physMax: 1 },
      { label: 'Mode',            values: [2],   physMin: 0,   physMax: 10 },
    ]);
    const result = extractSettings(buf, 'AirSense 11 AutoSet');
    const day = result[Object.keys(result)[0]!]!;
    expect(day.papMode).toBe('AutoSet');
  });

  it('mode 8 remains iVAPS for AirSense 11 (not remapped to VAuto)', () => {
    // VAuto remapping only applies to AirCurve 11 devices
    const buf = buildSTRBuffer([
      { label: 'Date',            values: [0],  physMin: 0,   physMax: 36500 },
      { label: 'S.C.Press',       values: [8],  physMin: 4,   physMax: 20 },
      { label: 'S.EPR.Level',     values: [0],  physMin: 0,   physMax: 3 },
      { label: 'S.EPR.EPREnable', values: [0],  physMin: 0,   physMax: 1 },
      { label: 'Mode',            values: [8],  physMin: 0,   physMax: 10 },
    ]);
    const result = extractSettings(buf, 'AirSense 11 AutoSet');
    const day = result[Object.keys(result)[0]!]!;
    // VAuto remapping only applies to VAuto devices; 11-series 8 is ASVAuto
    expect(day.papMode).not.toBe('VAuto');
    expect(day.papMode).toBe('ASVAuto');
  });
});

// ============================================================
// extractSettings — AirCurve 11 BiPAP signal extraction
// ============================================================

describe('extractSettings — AirCurve 11 VAuto', () => {
  it('uses S.VA.Trigger for trigger signal, 11-series one-based scale', () => {
    const buf = buildSTRBuffer([
      { label: 'Date',         values: [0],  physMin: 0,  physMax: 36500 },
      { label: 'TgtIPAP.50',   values: [14], physMin: 4,  physMax: 25 },
      { label: 'TgtEPAP.50',   values: [8],  physMin: 4,  physMax: 25 },
      { label: 'Mode',         values: [8],  physMin: 0,  physMax: 10 },
      { label: 'S.VA.Trigger', values: [3],  physMin: 0,  physMax: 5 },
      { label: 'S.VA.Cycle',   values: [2],  physMin: 0,  physMax: 5 },
      { label: 'S.EasyBreathe',values: [0],  physMin: 0,  physMax: 1 },
      { label: 'S.RiseTime',   values: [1],  physMin: 0,  physMax: 6 },
    ]);
    const result = extractSettings(buf, 'AirCurve11VAuto');
    const day = result[Object.keys(result)[0]!]!;
    expect(day.papMode).toBe('VAuto');
    // 11-series one-based scale (#1733): raw 3 = medium
    expect(day.trigger).toBe('medium');
    // raw 2 = low
    expect(day.cycle).toBe('low');
  });

  it('remaps mode 8 to VAuto for AirCurve 11', () => {
    const buf = buildSTRBuffer([
      { label: 'Date',         values: [0],  physMin: 0,  physMax: 36500 },
      { label: 'TgtIPAP.50',   values: [14], physMin: 4,  physMax: 25 },
      { label: 'TgtEPAP.50',   values: [8],  physMin: 4,  physMax: 25 },
      { label: 'Mode',         values: [8],  physMin: 0,  physMax: 10 },
      { label: 'S.VA.Trigger', values: [3],  physMin: 0,  physMax: 5 },
      { label: 'S.VA.Cycle',   values: [2],  physMin: 0,  physMax: 5 },
      { label: 'S.EasyBreathe',values: [0],  physMin: 0,  physMax: 1 },
      { label: 'S.RiseTime',   values: [1],  physMin: 0,  physMax: 6 },
    ]);
    const result = extractSettings(buf, 'AirCurve11VAuto');
    const day = result[Object.keys(result)[0]!]!;
    expect(day.papMode).toBe('VAuto');
  });

  it('falls back to S.Trigger when S.VA.Trigger absent (older AC11 firmware)', () => {
    const buf = buildSTRBuffer([
      { label: 'Date',       values: [0],  physMin: 0,  physMax: 36500 },
      { label: 'TgtIPAP.50', values: [12], physMin: 4,  physMax: 25 },
      { label: 'TgtEPAP.50', values: [8],  physMin: 4,  physMax: 25 },
      { label: 'Mode',       values: [4],  physMin: 0,  physMax: 10 },
      { label: 'S.Trigger',  values: [4],  physMin: 0,  physMax: 5 },
      { label: 'S.Cycle',    values: [1],  physMin: 0,  physMax: 5 },
      { label: 'S.EasyBreathe', values: [0], physMin: 0, physMax: 1 },
      { label: 'S.RiseTime', values: [2],  physMin: 0,  physMax: 6 },
    ]);
    const result = extractSettings(buf, 'AirCurve11VAuto');
    const day = result[Object.keys(result)[0]!]!;
    // 11-series one-based scale (#1733): raw 4 = high
    expect(day.trigger).toBe('high');
    // raw 1 = very low
    expect(day.cycle).toBe('very low');
  });
});

// ============================================================
// extractSettings — AirCurve 11 per-mode signal selection (#306)
// AirCurve 11 cards carry both S.VA.* (VAuto) and S.S.* (S mode) Trigger,
// Cycle and Ti. The night's running mode decides which set is read.
// ============================================================

describe('extractSettings — AirCurve 11 per-mode Trigger/Cycle/Ti (#306)', () => {
  // Day 0 runs VAuto (mode 8), day 1 runs a non-VAuto mode (4). Trigger and
  // Cycle are one-based on the 11-series (#1733) and declare 0-16 as real
  // cards do (#952).
  const dualCard = () =>
    buildSTRBuffer([
      { label: 'Date',         values: [0, 1],      physMin: 0, physMax: 36500 },
      { label: 'TgtIPAP.50',   values: [14, 14],    physMin: 4, physMax: 25 },
      { label: 'TgtEPAP.50',   values: [8, 8],      physMin: 4, physMax: 25 },
      { label: 'Mode',         values: [8, 4],      physMin: 0, physMax: 10 },
      { label: 'S.S.Trigger',  values: [2, 2],      physMin: 0, physMax: 16 },
      { label: 'S.S.Cycle',    values: [5, 5],      physMin: 0, physMax: 16 },
      { label: 'S.S.TiMax',    values: [2.5, 2.5],  physMin: 0, physMax: 4 },
      { label: 'S.S.TiMin',    values: [0.5, 0.5],  physMin: 0, physMax: 4 },
      { label: 'S.VA.Trigger', values: [3, 3],      physMin: 0, physMax: 16 },
      { label: 'S.VA.Cycle',   values: [4, 4],      physMin: 0, physMax: 16 },
      { label: 'S.VA.TiMax',   values: [1.8, 1.8],  physMin: 0, physMax: 4 },
      { label: 'S.VA.TiMin',   values: [0.3, 0.3],  physMin: 0, physMax: 4 },
    ]);

  const days = () => {
    const result = extractSettings(dualCard(), 'AirCurve11VAuto');
    return Object.keys(result).sort().map((d) => result[d]!);
  };

  it('a VAuto night reads the S.VA.* trigger, cycle and Ti values', () => {
    const vauto = days()[0]!;
    expect(vauto.papMode).toBe('VAuto');
    expect(vauto.trigger).toBe('medium');
    expect(vauto.cycle).toBe('high');
    expect(vauto.tiMax).toBeCloseTo(1.8, 1);
    expect(vauto.tiMin).toBeCloseTo(0.3, 1);
  });

  it('a non-VAuto night on the same card reads the S.S.* values', () => {
    const sMode = days()[1]!;
    expect(sMode.trigger).toBe('low');
    expect(sMode.cycle).toBe('very high');
    expect(sMode.tiMax).toBeCloseTo(2.5, 1);
    expect(sMode.tiMin).toBeCloseTo(0.5, 1);
  });

  it('AirCurve 10 cards with only unprefixed signals are unchanged', () => {
    const buf = buildSTRBuffer([
      { label: 'Date',       values: [0],   physMin: 0, physMax: 36500 },
      { label: 'TgtIPAP.50', values: [14],  physMin: 4, physMax: 25 },
      { label: 'TgtEPAP.50', values: [8],   physMin: 4, physMax: 25 },
      { label: 'Mode',       values: [8],   physMin: 0, physMax: 10 },
      { label: 'S.Trigger',  values: [2],   physMin: 0, physMax: 4 },
      { label: 'S.Cycle',    values: [1],   physMin: 0, physMax: 4 },
      { label: 'S.TiMax',    values: [2.0], physMin: 0, physMax: 4 },
      { label: 'S.TiMin',    values: [0.4], physMin: 0, physMax: 4 },
    ]);
    const result = extractSettings(buf, 'AirCurve 10 VAuto');
    const day = result[Object.keys(result)[0]!]!;
    expect(day.trigger).toBe('medium');
    expect(day.cycle).toBe('low');
    expect(day.tiMax).toBeCloseTo(2.0, 1);
    expect(day.tiMin).toBeCloseTo(0.4, 1);
  });
});

// ============================================================
// extractSettings — AirSense auto-mode range is untrusted (#1036)
// On AirSense in APAP/AutoSet we only have S.C.Press (fixed-CPAP signal), not the
// configured min/max range, so the pressure must be marked untrusted rather than
// presented as a collapsed range. Scoped to AirSense auto modes only.
// ============================================================

describe('extractSettings — AirSense auto-mode untrusted range (#1036)', () => {
  const airSenseAuto = (mode: number) =>
    buildSTRBuffer([
      { label: 'Date',            values: [0],   physMin: 0, physMax: 36500 },
      { label: 'S.C.Press',       values: [4.8], physMin: 4, physMax: 20 },
      { label: 'S.EPR.Level',     values: [0],   physMin: 0, physMax: 3 },
      { label: 'S.EPR.EPREnable', values: [0],   physMin: 0, physMax: 1 },
      { label: 'Mode',            values: [mode], physMin: 0, physMax: 10 },
    ]);

  it('marks AutoSet (mode 2) untrusted with reason, keeps papMode', () => {
    const day = extractSettings(airSenseAuto(2), 'AirSense 11 AutoSet');
    const d = day[Object.keys(day)[0]!]!;
    expect(d.settingsSource).toBe('unavailable');
    expect(d.unavailableReason).toBe('untrusted_autoset_range');
    expect(d.papMode).toBe('AutoSet'); // context preserved
  });

  it('marks APAP (mode 1) untrusted with reason', () => {
    const day = extractSettings(airSenseAuto(1), 'AirSense 11 AutoSet');
    const d = day[Object.keys(day)[0]!]!;
    expect(d.settingsSource).toBe('unavailable');
    expect(d.unavailableReason).toBe('untrusted_autoset_range');
  });

  it('leaves fixed CPAP (mode 0) trusted — S.C.Press is correct there', () => {
    const day = extractSettings(airSenseAuto(0), 'AirSense 11 AutoSet');
    const d = day[Object.keys(day)[0]!]!;
    expect(d.settingsSource).toBe('extracted');
    expect(d.unavailableReason).toBeUndefined();
    expect(d.papMode).toBe('CPAP');
  });

  it('does NOT touch AirCurve auto modes — they read real Tgt(I/E)PAP range', () => {
    const buf = buildSTRBuffer([
      { label: 'Date',       values: [0],  physMin: 0, physMax: 36500 },
      { label: 'TgtIPAP.50', values: [15], physMin: 4, physMax: 25 },
      { label: 'TgtEPAP.50', values: [8],  physMin: 4, physMax: 25 },
      { label: 'Mode',       values: [8],  physMin: 0, physMax: 10 },
    ]);
    const day = extractSettings(buf, 'AirCurve 10 VAuto');
    const d = day[Object.keys(day)[0]!]!;
    expect(d.settingsSource).toBe('extracted');
    expect(d.unavailableReason).toBeUndefined();
  });
});

// ============================================================
// resolveResMedMode — STR Mode enum (OSCAR format reference, #306 #655)
// ============================================================

describe('resolveResMedMode — 10-series and 11-series enums', () => {
  it('10-series: 6 VAuto, 7 ASV, 8 ASVAuto, 9 iVAPS (no one-step shift)', () => {
    expect(resolveResMedMode(6, 'AirCurve 10 CS PaceWave')).toBe('VAuto');
    expect(resolveResMedMode(7, 'AirCurve 10 ASV')).toBe('ASV');
    expect(resolveResMedMode(8, 'AirCurve 10 ASV')).toBe('ASVAuto');
    expect(resolveResMedMode(9, 'AirCurve 10 ST')).toBe('iVAPS');
  });

  it('10-series: 0 CPAP, 1 APAP, 2-5 fixed bilevel, 11 AutoSet for Her', () => {
    expect(resolveResMedMode(0, 'AirSense 10 AutoSet')).toBe('CPAP');
    expect(resolveResMedMode(1, 'AirSense 10 AutoSet')).toBe('APAP');
    for (const m of [2, 3, 4, 5]) expect(resolveResMedMode(m, 'AirCurve 10 ST')).toBe('BiPAP');
    expect(resolveResMedMode(11, 'AirSense 10 AutoSet for Her')).toBe('AutoSet');
  });

  it('11-series: 3 is fixed CPAP, not APAP (#655)', () => {
    expect(resolveResMedMode(3, 'AirSense 11 AutoSet')).toBe('CPAP');
    expect(resolveResMedMode(1, 'AirSense 11 AutoSet')).toBe('APAP');
    expect(resolveResMedMode(2, 'AirSense11AutoSet')).toBe('AutoSet');
  });

  it('VAuto devices read 6 and 8 as VAuto, ST-A reads 8 and 9 as iVAPS', () => {
    expect(resolveResMedMode(6, 'AirCurve 10 VAuto')).toBe('VAuto');
    expect(resolveResMedMode(8, 'AirCurve 10 VAuto')).toBe('VAuto');
    expect(resolveResMedMode(8, 'AirCurve11VAuto')).toBe('VAuto');
    expect(resolveResMedMode(8, 'AirCurve 10 ST-A')).toBe('iVAPS');
    expect(resolveResMedMode(9, 'AirCurve 10 ST-A')).toBe('iVAPS');
  });

  it('11-series 4 is fixed bilevel S (#1863), an undocumented value stays visible', () => {
    expect(resolveResMedMode(4, 'AirCurve11VAuto')).toBe('BiPAP');
    expect(resolveResMedMode(4, 'AirCurve 11 VAuto')).toBe('BiPAP');
    expect(resolveResMedMode(12, 'AirCurve11VAuto')).toBe('Mode 12');
  });
});

// ============================================================
// extractSettings — AirSense AutoSet range from S.AS/S.AFH (#123)
// ============================================================

describe('extractSettings — AirSense AutoSet range (#123)', () => {
  const autoCard = (mode: number, extra: { label: string; values: number[]; physMin?: number; physMax?: number }[]) =>
    buildSTRBuffer([
      { label: 'Date',            values: [0],    physMin: 0, physMax: 36500 },
      { label: 'S.C.Press',       values: [10],   physMin: 4, physMax: 20 },
      { label: 'S.EPR.Level',     values: [2],    physMin: 0, physMax: 3 },
      { label: 'S.EPR.EPREnable', values: [2],    physMin: 0, physMax: 2 }, // one-based on the 11-series: 2 is On
      { label: 'Mode',            values: [mode], physMin: 0, physMax: 20 },
      ...extra,
    ]);
  const only = (r: Record<string, MachineSettings>) => r[Object.keys(r)[0]!]!;

  it('APAP night with S.AS.MinPress/MaxPress shows the prescribed range', () => {
    const day = only(extractSettings(autoCard(1, [
      { label: 'S.AS.MinPress', values: [5],  physMin: 4, physMax: 20 },
      { label: 'S.AS.MaxPress', values: [15], physMin: 4, physMax: 20 },
    ]), 'AirSense 11 AutoSet'));
    expect(day.settingsSource).toBe('extracted');
    expect(day.unavailableReason).toBeUndefined();
    expect(day.epap).toBeCloseTo(5, 1);
    expect(day.ipap).toBeCloseTo(15, 1);
    expect(day.pressureSupport).toBeCloseTo(2, 1); // the EPR level, as before
  });

  it('AutoSet for Her reads S.AFH.* and ignores S.AS.*', () => {
    const day = only(extractSettings(autoCard(2, [
      { label: 'S.AS.MinPress',  values: [4],  physMin: 4, physMax: 20 },
      { label: 'S.AS.MaxPress',  values: [20], physMin: 4, physMax: 20 },
      { label: 'S.AFH.MinPress', values: [6],  physMin: 4, physMax: 20 },
      { label: 'S.AFH.MaxPress', values: [12], physMin: 4, physMax: 20 },
    ]), 'AirSense 11 AutoSet'));
    expect(day.papMode).toBe('AutoSet');
    expect(day.epap).toBeCloseTo(6, 1);
    expect(day.ipap).toBeCloseTo(12, 1);
  });

  it('keeps the untrusted guard when the range signals are missing', () => {
    const day = only(extractSettings(autoCard(1, []), 'AirSense 11 AutoSet'));
    expect(day.settingsSource).toBe('unavailable');
    expect(day.unavailableReason).toBe('untrusted_autoset_range');
  });

  it('keeps the untrusted guard for an implausible range (min above max)', () => {
    const day = only(extractSettings(autoCard(1, [
      { label: 'S.AS.MinPress', values: [15], physMin: 4, physMax: 20 },
      { label: 'S.AS.MaxPress', values: [5],  physMin: 4, physMax: 20 },
    ]), 'AirSense 11 AutoSet'));
    expect(day.settingsSource).toBe('unavailable');
  });

  it('AirSense 11 fixed CPAP (mode 3) is trusted and reads S.C.Press (#655)', () => {
    const day = only(extractSettings(autoCard(3, []), 'AirSense 11 AutoSet'));
    expect(day.papMode).toBe('CPAP');
    expect(day.settingsSource).toBe('extracted');
    expect(day.ipap).toBeCloseTo(10, 1);
  });
});

describe('isResMedElevenSeries — numeric model numbers (#1053 follow-up)', () => {
  it('reads a numeric model number of 39000 or higher as 11-series', () => {
    expect(isResMedElevenSeries('39000')).toBe(true);
    expect(isResMedElevenSeries('39117')).toBe(true);
    expect(resolveResMedMode(3, '39117')).toBe('CPAP');
  });

  it('keeps a lower numeric model number and Unknown on the 10-series enum', () => {
    expect(isResMedElevenSeries('37028')).toBe(false);
    expect(isResMedElevenSeries('Unknown')).toBe(false);
    expect(resolveResMedMode(3, '37028')).toBe('BiPAP');
  });

  it('still matches by product name', () => {
    expect(isResMedElevenSeries('AirSense 11 AutoSet')).toBe(true);
    expect(isResMedElevenSeries('AirCurve_11_VAuto')).toBe(true);
    expect(isResMedElevenSeries('AirSense 10 AutoSet')).toBe(false);
  });
});

describe('retranslateSettings matches extraction on the tricky signal sets (#1086)', () => {
  const strip = <T extends { extendedSettings?: unknown }>(x: T) => {
    const { extendedSettings: _e, ...rest } = x;
    return rest;
  };
  const check = (buf: ArrayBuffer, model: string) => {
    const { settings, raw } = extractSettingsWithRaw(buf, model);
    const dates = Object.keys(settings);
    expect(dates.length).toBeGreaterThan(0);
    for (const d of dates) {
      expect(strip(retranslateSettings(raw[d]!, model, d)!)).toEqual(strip(settings[d]!));
    }
  };

  it('AirCurve 11 card with both S.VA.* and S.S.* across a VAuto and a non-VAuto day', () => {
    check(buildSTRBuffer([
      { label: 'Date',         values: [0, 1],     physMin: 0, physMax: 36500 },
      { label: 'TgtIPAP.50',   values: [14, 14],   physMin: 4, physMax: 25 },
      { label: 'TgtEPAP.50',   values: [8, 8],     physMin: 4, physMax: 25 },
      { label: 'Mode',         values: [8, 4],     physMin: 0, physMax: 10 },
      { label: 'S.S.Trigger',  values: [1, 1],     physMin: 1, physMax: 5 },
      { label: 'S.S.Cycle',    values: [4, 4],     physMin: 0, physMax: 4 },
      { label: 'S.S.TiMax',    values: [2.5, 2.5], physMin: 0, physMax: 4 },
      { label: 'S.VA.Trigger', values: [2, 2],     physMin: 0, physMax: 4 },
      { label: 'S.VA.Cycle',   values: [3, 3],     physMin: 1, physMax: 5 },
      { label: 'S.VA.TiMax',   values: [1.8, 1.8], physMin: 0, physMax: 4 },
      { label: 'S.RiseTime',   values: [2, 2],     physMin: 0, physMax: 6 },
      // Set pressures for the S-mode day: a stored fixed-bilevel row without them needs the card (#1863).
      { label: 'S.S.EPAP',     values: [8, 8],     physMin: 3, physMax: 25 },
      { label: 'S.S.IPAP',     values: [14, 14],   physMin: 4, physMax: 25 },
    ]), 'AirCurve11VAuto');
  });

  it('AirSense AutoSet with an S.AS range and EPR', () => {
    check(buildSTRBuffer([
      { label: 'Date',            values: [0],  physMin: 0, physMax: 36500 },
      { label: 'S.C.Press',       values: [10], physMin: 4, physMax: 20 },
      { label: 'S.EPR.Level',     values: [2],  physMin: 0, physMax: 3 },
      { label: 'S.EPR.EPREnable', values: [1],  physMin: 0, physMax: 1 },
      { label: 'Mode',            values: [1],  physMin: 0, physMax: 20 },
      { label: 'S.AS.MinPress',   values: [5],  physMin: 4, physMax: 20 },
      { label: 'S.AS.MaxPress',   values: [15], physMin: 4, physMax: 20 },
    ]), 'AirSense 11 AutoSet');
  });
});

// ============================================================
// #1626: VAuto pressure support is the set S.VA.PS, not the gap between two nightly medians
// ============================================================

describe('extractSettings — AirCurve VAuto pressure support (#1626)', () => {
  const vauto = (extra: { label: string; values: number[]; physMin: number; physMax: number }[]) => buildSTRBuffer([
    { label: 'Date',       values: [0],     physMin: 0, physMax: 36500 },
    { label: 'TgtIPAP.50', values: [12.36], physMin: 0, physMax: 30 },
    { label: 'TgtEPAP.50', values: [7.32],  physMin: 0, physMax: 30 },
    { label: 'Mode',       values: [6],     physMin: 0, physMax: 10 },
    ...extra,
  ]);
  const only = (r: ReturnType<typeof extractSettings>) => r[Object.keys(r)[0]!]!;

  it('reads the set PS when the card carries S.VA.PS (median gap 5.04 would show 5.1)', () => {
    const s = only(extractSettings(vauto([{ label: 'S.VA.PS', values: [5], physMin: 0, physMax: 25 }]), 'AirCurve 10 VAuto'));
    expect(s.papMode).toBe('VAuto');
    expect(s.pressureSupport).toBe(5);
  });

  it('falls back to the median gap when the card has no S.VA.PS', () => {
    const s = only(extractSettings(vauto([]), 'AirCurve 10 VAuto'));
    expect(s.pressureSupport).toBeCloseTo(5.1, 1);
  });

  it('a stored raw row keeps S.VA.PS and re-translates to the set PS (#1086 path)', () => {
    const { settings, raw } = extractSettingsWithRaw(vauto([{ label: 'S.VA.PS', values: [3], physMin: 0, physMax: 25 }]), 'AirCurve 10 VAuto');
    const date = Object.keys(settings)[0]!;
    expect(settings[date]!.pressureSupport).toBe(3);
    expect(raw[date]!.labels).toContain('S.VA.PS');
    expect(retranslateSettings(raw[date]!, 'AirCurve 10 VAuto', date)!.pressureSupport).toBe(3);
  });
});

// ============================================================
// #1733: 11-series cards store Trigger and Cycle one-based (1 = very low ...
// 5 = very high). OSCAR's ResMed loader subtracts one on every 11-series
// device (model number 39000 and up) before the shared 0-4 table, for the
// S.S.* (S/ST) and S.VA.* (VAuto) signals alike. Every captured card declares
// 0-16 for these signals (#952), so the header cannot tell the scale apart.
// ============================================================

describe('extractSettings: 11-series Trigger/Cycle are one-based (#1733)', () => {
  const ENUM_RANGE = { physMin: 0, physMax: 16 };
  const airCurve = (mode: number, signals: { label: string; values: number[]; physMin?: number; physMax?: number }[]) =>
    buildSTRBuffer([
      { label: 'Date',       values: [0],    physMin: 0, physMax: 36500 },
      { label: 'TgtIPAP.50', values: [14],   physMin: 4, physMax: 25 },
      { label: 'TgtEPAP.50', values: [8],    physMin: 4, physMax: 25 },
      { label: 'Mode',       values: [mode], physMin: 0, physMax: 10 },
      ...signals,
    ]);
  const only = (r: ReturnType<typeof extractSettings>) => r[Object.keys(r)[0]!]!;

  it('an AirCurve 11 VAuto night set Medium/Medium reads medium, not high (the report)', () => {
    const day = only(extractSettings(airCurve(8, [
      { label: 'S.VA.Trigger', values: [3], ...ENUM_RANGE },
      { label: 'S.VA.Cycle',   values: [3], ...ENUM_RANGE },
    ]), 'AirCurve 11 VAuto'));
    expect(day.papMode).toBe('VAuto');
    expect(day.trigger).toBe('medium');
    expect(day.cycle).toBe('medium');
  });

  it('an AirCurve 11 S-mode night reads S.S.* on the same one-based scale', () => {
    const day = only(extractSettings(airCurve(4, [
      { label: 'S.S.Trigger',  values: [3], ...ENUM_RANGE },
      { label: 'S.S.Cycle',    values: [2], ...ENUM_RANGE },
      { label: 'S.VA.Trigger', values: [5], ...ENUM_RANGE },
      { label: 'S.VA.Cycle',   values: [5], ...ENUM_RANGE },
    ]), 'AirCurve 11 VAuto'));
    expect(day.trigger).toBe('medium');
    expect(day.cycle).toBe('low');
  });

  it('maps the full 1-5 range on an 11-series card', () => {
    const labels = [1, 2, 3, 4, 5].map((raw) => only(extractSettings(airCurve(8, [
      { label: 'S.VA.Trigger', values: [raw], ...ENUM_RANGE },
    ]), 'AirCurve 11 VAuto')).trigger);
    expect(labels).toEqual(['very low', 'low', 'medium', 'high', 'very high']);
  });

  it('subtracts one on 11-series whatever range the header declares', () => {
    const declared = (physMin: number, physMax: number) => only(extractSettings(airCurve(8, [
      { label: 'S.VA.Trigger', values: [3], physMin, physMax },
    ]), 'AirCurve 11 VAuto')).trigger;
    expect(declared(0, 4)).toBe('medium');
    expect(declared(1, 5)).toBe('medium');
    expect(declared(0, 16)).toBe('medium');
  });

  it('keeps the 10-series zero-based scale (AirCurve 10 reads S.Trigger as OSCAR does)', () => {
    const day = only(extractSettings(airCurve(6, [
      { label: 'S.Trigger', values: [2], ...ENUM_RANGE },
      { label: 'S.Cycle',   values: [3], ...ENUM_RANGE },
    ]), 'AirCurve 10 VAuto'));
    expect(day.papMode).toBe('VAuto');
    expect(day.trigger).toBe('medium');
    expect(day.cycle).toBe('high');
  });

  it('a stored raw row re-translates to the one-based label (#1086 path)', () => {
    const { settings, raw } = extractSettingsWithRaw(airCurve(8, [
      { label: 'S.VA.Trigger', values: [3], ...ENUM_RANGE },
      { label: 'S.VA.Cycle',   values: [4], ...ENUM_RANGE },
    ]), 'AirCurve 11 VAuto');
    const date = Object.keys(settings)[0]!;
    const fresh = retranslateSettings(raw[date]!, 'AirCurve 11 VAuto', date)!;
    expect(fresh.trigger).toBe('medium');
    expect(fresh.cycle).toBe('high');
  });
});

// ============================================================
// #1863: AirCurve 11 VAuto running S mode. Identity from the card's own files,
// set pressures for fixed bilevel, one-based on/off switches on the 11-series.
// ============================================================

describe('parseIdentification: AirCurve 11 identity files (#1863)', () => {
  const FAKE_SERIAL = '00000000000';
  const identificationJson = (product: Record<string, string>) =>
    JSON.stringify({ FlowGenerator: { IdentificationProfiles: { Product: { SerialNumber: FAKE_SERIAL, ...product } } } });
  const currentSettings = JSON.stringify({
    FlowGenerator: {
      SettingProfiles: {
        ActiveProfiles: { TherapyProfile: 'SpontProfile' },
        TherapyProfiles: { SpontProfile: { TargetInspiratoryPressure: 15.0, TargetExpiratoryPressure: 11.0 } },
      },
    },
  });

  it('reads the product name from Identification.json', () => {
    expect(parseIdentification(identificationJson({ ProductCode: '39494', ProductName: 'AirCurve 11 VAuto' }), currentSettings))
      .toBe('AirCurve 11 VAuto');
  });

  it('a name-less CurrentSettings.json stays Unknown, no device text is invented', () => {
    expect(parseIdentification(currentSettings, currentSettings)).toBe('Unknown');
    expect(parseIdentification('', currentSettings)).toBe('Unknown');
  });

  it('a CurrentSettings.json without the 11-series shape stays Unknown', () => {
    expect(parseIdentification('', JSON.stringify({ SomethingElse: {} }))).toBe('Unknown');
  });
});

describe('extractSettings: fixed bilevel shows the set pressures (#1863)', () => {
  const sMode = (opts: { setSignals?: boolean; mode?: number; model?: 'eleven' | 'ten'; extra?: { label: string; values: number[]; physMin: number; physMax: number }[] } = {}) => {
    const { setSignals = true, mode = 4, model = 'eleven', extra = [] } = opts;
    const p = model === 'eleven' ? 'S.S.' : 'S.BL.';
    return buildSTRBuffer([
      { label: 'Date',          values: [0],     physMin: 0, physMax: 36500 },
      { label: 'TgtIPAP.50',    values: [15.0],  physMin: 0, physMax: 30 },
      { label: 'TgtEPAP.50',    values: [10.92], physMin: 0, physMax: 30 },
      { label: 'Mode',          values: [mode],  physMin: 0, physMax: 10 },
      ...(setSignals ? [
        { label: `${p}EPAP`, values: [11], physMin: 3, physMax: 25 },
        { label: `${p}IPAP`, values: [15], physMin: 4, physMax: 25 },
      ] : []),
      ...extra,
      // The inactive VAuto slots hold other values and must never be read on an S night.
      { label: 'S.VA.MaxIPAP',  values: [18],    physMin: 0, physMax: 30 },
      { label: 'S.VA.MinEPAP',  values: [7],     physMin: 0, physMax: 30 },
      { label: 'S.VA.PS',       values: [6],     physMin: 0, physMax: 25 },
    ]);
  };
  const only = (r: ReturnType<typeof extractSettings>) => r[Object.keys(r)[0]!]!;

  it('11-series S night: EPAP 11, IPAP 15, PS 4 while the medians read 10.9 / 15 and S.VA.* holds other values', () => {
    const day = only(extractSettings(sMode(), 'AirCurve 11 VAuto'));
    expect(day.papMode).toBe('BiPAP');
    expect(day.epap).toBe(11);
    expect(day.ipap).toBe(15);
    expect(day.pressureSupport).toBe(4);
  });

  it('10-series fixed bilevel reads S.BL.EPAP / S.BL.IPAP', () => {
    const day = only(extractSettings(sMode({ model: 'ten', mode: 3 }), 'AirCurve 10 ST'));
    expect(day.papMode).toBe('BiPAP');
    expect(day.epap).toBe(11);
    expect(day.ipap).toBe(15);
    expect(day.pressureSupport).toBe(4);
  });

  it('falls back to the nightly medians when the card has no set signal for the mode', () => {
    const day = only(extractSettings(sMode({ setSignals: false }), 'AirCurve 11 VAuto'));
    expect(day.epap).toBeCloseTo(10.9, 1);
    expect(day.ipap).toBeCloseTo(15, 1);
    expect(day.pressureSupport).toBeCloseTo(4.1, 1);
  });

  it('a VAuto night on the same card is left on the auto-mode read (S.S.* ignored)', () => {
    const day = only(extractSettings(sMode({ mode: 8 }), 'AirCurve 11 VAuto'));
    expect(day.papMode).toBe('VAuto');
    expect(day.epap).toBeCloseTo(10.9, 1);
    expect(day.pressureSupport).toBe(6);
  });

  // Unknown model: 11-series only when an 11-series-only label (S.S.Trigger etc.) is present.
  const trigger = [{ label: 'S.S.Trigger', values: [3], physMin: 0, physMax: 16 }];
  const rampOn = { label: 'S.RampEnable', values: [1], physMin: 0, physMax: 2 };

  it('Unknown model with S.S.Trigger present reads on the one-based 11-series rules', () => {
    const day = only(extractSettings(sMode({ extra: [...trigger, rampOn] }), 'Unknown'));
    expect(day.papMode).toBe('BiPAP');
    expect(day.epap).toBe(11);
    expect(day.ipap).toBe(15);
    expect(day.trigger).toBe('medium');
    expect(day.rampEnabled).toBe(false);
  });

  it('Unknown model with only S.S.EPAP / S.S.IPAP stays on the zero-based 10-series rules', () => {
    const day = only(extractSettings(sMode({ extra: [rampOn] }), 'Unknown'));
    expect(day.rampEnabled).toBe(true);
    expect(day.epap).toBeCloseTo(10.9, 1);
  });

  it('a stored raw row re-translates to the set pressures (#1086 path)', () => {
    // Stored by a build that read the medians: re-derive from the stored row only.
    const { settings, raw } = extractSettingsWithRaw(sMode(), 'AirCurve 11 VAuto');
    const date = Object.keys(settings)[0]!;
    expect(raw[date]!.labels).toEqual(expect.arrayContaining(['S.S.EPAP', 'S.S.IPAP']));
    const fresh = retranslateSettings(raw[date]!, 'AirCurve 11 VAuto', date)!;
    expect(fresh.epap).toBe(11);
    expect(fresh.pressureSupport).toBe(4);
    // A night stored with device 'Unknown' re-translates on the 11-series rules via an 11-series-only label.
    const withTrigger = extractSettingsWithRaw(sMode({ extra: trigger }), 'AirCurve 11 VAuto');
    const unknown = retranslateSettings(withTrigger.raw[date]!, 'Unknown', date)!;
    expect(unknown.epap).toBe(11);
    expect(unknown.papMode).toBe('BiPAP');
    // Without one, EPAP/IPAP alone do not place the series: the row has no S.BL.* set pressures,
    // so the night needs the card again instead of showing the medians as current.
    expect(retranslateSettings(raw[date]!, 'Unknown', date)).toBeNull();
  });
});

describe('extractSettings: on/off switches are one-based on the 11-series (#1863)', () => {
  const card = (switches: { label: string; value: number }[], extra: { label: string; values: number[]; physMin?: number; physMax?: number }[] = []) =>
    buildSTRBuffer([
      { label: 'Date',       values: [0],   physMin: 0, physMax: 36500 },
      { label: 'TgtIPAP.50', values: [15],  physMin: 0, physMax: 30 },
      { label: 'TgtEPAP.50', values: [11],  physMin: 0, physMax: 30 },
      { label: 'Mode',       values: [4],   physMin: 0, physMax: 10 },
      ...switches.map((s) => ({ label: s.label, values: [s.value], physMin: 0, physMax: 2 })),
      ...extra,
    ]);
  const only = (r: ReturnType<typeof extractSettings>) => r[Object.keys(r)[0]!]!;

  const cases: { label: string; field: 'easyBreathe' | 'rampEnabled' | 'smartStart' | 'climateControlAuto' }[] = [
    { label: 'S.S.EasyBreathe', field: 'easyBreathe' },
    { label: 'S.RampEnable', field: 'rampEnabled' },
    { label: 'S.SmartStart', field: 'smartStart' },
  ];

  for (const { label, field } of cases) {
    it(`${label}: 11-series raw 1 is Off and raw 2 is On`, () => {
      expect(only(extractSettings(card([{ label, value: 1 }]), 'AirCurve 11 VAuto'))[field]).toBe(false);
      expect(only(extractSettings(card([{ label, value: 2 }]), 'AirCurve 11 VAuto'))[field]).toBe(true);
    });
    it(`${label}: 10-series raw 0 is Off and raw 1 is On (unchanged)`, () => {
      expect(only(extractSettings(card([{ label, value: 0 }]), 'AirCurve 10 ST'))[field]).toBe(false);
      expect(only(extractSettings(card([{ label, value: 1 }]), 'AirCurve 10 ST'))[field]).toBe(true);
    });
  }

  it('S.ClimateControl: 11-series raw 1 is Auto, raw 2 Manual; pins the pre-existing 10-series reading (under review, not asserted correct)', () => {
    expect(only(extractSettings(card([{ label: 'S.ClimateControl', value: 1 }]), 'AirCurve 11 VAuto')).climateControlAuto).toBe(true);
    expect(only(extractSettings(card([{ label: 'S.ClimateControl', value: 2 }]), 'AirCurve 11 VAuto')).climateControlAuto).toBe(false);
    // Pre-existing 10-series mapping, believed inverted and under review: pinned only to show #1863 did not change it.
    expect(only(extractSettings(card([{ label: 'S.ClimateControl', value: 0 }]), 'AirCurve 10 ST')).climateControlAuto).toBe(false);
    expect(only(extractSettings(card([{ label: 'S.ClimateControl', value: 1 }]), 'AirCurve 10 ST')).climateControlAuto).toBe(true);
  });

  it('EPR enable: 11-series raw 1 is Off (no EPAP drop) and raw 2 is On', () => {
    const cpap = (enable: number, model: string) => only(extractSettings(buildSTRBuffer([
      { label: 'Date',            values: [0],      physMin: 0, physMax: 36500 },
      { label: 'S.C.Press',       values: [9],      physMin: 4, physMax: 20 },
      { label: 'S.EPR.Level',     values: [2],      physMin: 0, physMax: 3 },
      { label: 'S.EPR.EPREnable', values: [enable], physMin: 0, physMax: 2 },
      { label: 'Mode',            values: [0],      physMin: 0, physMax: 10 },
    ]), model));
    expect(cpap(1, 'AirSense 11 AutoSet').epap).toBeCloseTo(9, 1);
    expect(cpap(2, 'AirSense 11 AutoSet').epap).toBeCloseTo(7, 1);
    expect(cpap(0, 'AirSense 10 AutoSet').epap).toBeCloseTo(9, 1);
    expect(cpap(1, 'AirSense 10 AutoSet').epap).toBeCloseTo(7, 1);
  });

  it('S mode with EasyBreathe On shows no rise time; Off shows the stored rise time', () => {
    const rise = [{ label: 'S.S.RiseTime', values: [300], physMin: 0, physMax: 900 }];
    expect(only(extractSettings(card([{ label: 'S.S.EasyBreathe', value: 2 }], rise), 'AirCurve 11 VAuto')).riseTime).toBeNull();
    expect(only(extractSettings(card([{ label: 'S.S.EasyBreathe', value: 1 }], rise), 'AirCurve 11 VAuto')).riseTime).toBe(300);
  });

  it('Trigger and Cycle raw 4 read high on the 11-series and very high on the 10-series', () => {
    const tc = [
      { label: 'S.S.Trigger', values: [4], physMin: 0, physMax: 16 },
      { label: 'S.S.Cycle',   values: [4], physMin: 0, physMax: 16 },
    ];
    const eleven = only(extractSettings(card([], tc), 'AirCurve 11 VAuto'));
    expect(eleven.trigger).toBe('high');
    expect(eleven.cycle).toBe('high');
    const tenTc = [
      { label: 'S.Trigger', values: [4], physMin: 0, physMax: 16 },
      { label: 'S.Cycle',   values: [4], physMin: 0, physMax: 16 },
    ];
    const ten = only(extractSettings(card([], tenTc), 'AirCurve 10 ST'));
    expect(ten.trigger).toBe('very high');
    expect(ten.cycle).toBe('very high');
  });
});
