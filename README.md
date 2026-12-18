# AirwayLab Engine

This is the code that reads PAP (CPAP/BiPAP) SD-card files and computes the breath and flow metrics
AirwayLab shows: the device parsers and the breath and flow analysis engines. The current list of
supported devices is on [airwaylab.app](https://airwaylab.app).

The hosted app is private and can run ahead of the engine version published
here. This repo is an export of the engine only, published at each engine
version: no dashboard, no accounts, no billing, no server routes. Oximetry and
ring-to-machine alignment are part of the private app and are not in this repo.

Engine version 0.13.0, last synced 2026-12-18.

## What it computes

Each metric is explained in plain language, with its inputs, formula, colour bands, references and
limits, on the [methodology page](https://airwaylab.app/about/methodology).

| Metric family | Code | Methodology |
|---------------|------|-------------|
| Breath detection | `lib/analyzers/` (each engine keeps its own segmenter) | [How breaths are found](https://airwaylab.app/about/methodology#breath-detection) |
| Glasgow Index | `lib/analyzers/glasgow-index.ts` | [Glasgow Index](https://airwaylab.app/about/methodology#glasgow-index) |
| WAT: FL Score, Regularity, Periodicity | `lib/analyzers/wat-engine.ts` | [WAT scores](https://airwaylab.app/about/methodology#wat) |
| NED, Flatness Index, RERA-like sequences | `lib/analyzers/ned-engine.ts` | [NED family](https://airwaylab.app/about/methodology#ned) |
| Estimated Arousal Index | `lib/analyzers/ned-engine.ts` | [Estimated Arousal Index](https://airwaylab.app/about/methodology#estimated-arousal-index) |
| Flow-based hypopneas | `lib/analyzers/ned-engine.ts` | [Hypopneas](https://airwaylab.app/about/methodology#estimated-rdi) |
| BiPAP settings metrics | `lib/analyzers/settings-engine.ts` | [BiPAP settings](https://airwaylab.app/about/methodology#bipap-settings) |
| Device files (EDF and vendor formats) | `lib/parsers/` | [Device numbers vs computed numbers](https://airwaylab.app/about/methodology#device-vs-computed) |

## Limitations

None of the flow-derived scores have been calibrated against polysomnography or against a scored
sleep study. The thresholds are our working cut-offs, not clinical reference ranges. The full
list of known limitations is on the methodology page under
[known limitations](https://airwaylab.app/about/methodology#limitations).

## License

GPL-3.0. See [LICENSE](LICENSE).

The Glasgow Index engine is based on [DaveSkvn's Glasgow Index](https://github.com/DaveSkvn/GlasgowIndex) (GPL-3.0).

## Running the tests

```bash
npm install
npm test
```

## Reporting problems

- **A scoring error in this engine:** open an issue in this repository. Engine changes are made in
  the private app repo and reach this repo with the next export, so the fix shows up here at the
  next engine version.
- **A problem with the app at airwaylab.app:** use [airwaylab.app/contact](https://airwaylab.app/contact).
- **Never attach SD-card files, screenshots with personal details or anyone's night data to a public
  issue.** If a report needs real files, say so in the issue and email them to dev@airwaylab.app.

## Scope

AirwayLab is **not** a medical device. It is **not** FDA or CE cleared. All analysis is for **informational and educational purposes only**. Always discuss results with your sleep physician before making therapy changes.

Methodology, metric definitions and limitations (including where an analyzer
has not been validated against a scored sleep study) live on the website:
<https://airwaylab.app/about/methodology>.
