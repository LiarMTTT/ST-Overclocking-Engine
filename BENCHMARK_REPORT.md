# ST-StageHost v0.2.0 Full-Stack Benchmark Report (UniPhone v1.2.5 + TavernHelper v4.13 + ST-Prompt-Template v1.17.10 + MVU)

> 历史测试记录。下列数字只适用于 v0.2.0 当时的配置、脚本和测试样本。0.6.0 的原生视口、流式预览和诊断逻辑已变更，性能对比需在同一环境重新测量。

## Part 1 — Full 4-Plugin Heavyweight Playtime Stack Head-to-Head (300-Floor Save + 80-Chunk Stream + 29 UniPhone Apps)

| ST Version | 300-Floor Cold Load (Native → Stage) | 80-Chunk Stream CPU (Native → Stage) | Per-Chunk Max Latency | Retained JS Heap (GC) | `#sheld` DOM Nodes | 29-App Sweep Time |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `v1.14.0` | `4463.2 ms` → **`197.6 ms`** (-95.6%) | `4123.9 ms` → **`128.1 ms`** (-96.9%) | `11.41 ms` → **`4.20 ms`** | `130.6 MB` → **`15.7 MB`** (-88.0%) | `14156` → **`213`** (-98.5%) | `16089 ms` → **`4746 ms`** (-70.5%) |
| `v1.18.0` | `4033.6 ms` → **`239.8 ms`** (-94.1%) | `4528.3 ms` → **`176.3 ms`** (-96.1%) | `13.37 ms` → **`4.47 ms`** | `117.7 MB` → **`13.6 MB`** (-88.4%) | `14156` → **`213`** (-98.5%) | `16565 ms` → **`6898 ms`** (-58.4%) |
| `v1.19.1` | `4470.7 ms` → **`157.3 ms`** (-96.5%) | `4474.0 ms` → **`230.3 ms`** (-94.9%) | `19.84 ms` → **`2.34 ms`** | `116.9 MB` → **`14.2 MB`** (-87.8%) | `14156` → **`213`** (-98.5%) | `19719 ms` → **`7245 ms`** (-63.3%) |

## Part 2 — Core Contract & Isolation Verification Suites (A–D)

# ST-StageHost Cross-Version Verification & Performance Report

- **Overall Status**: **PASS** (3/3 ST environments passed)
- **Runtime**: Node `v22.14.0` · Total Execution `7581.31 ms`
- **Plugin Path**: `./st-stage-host`

## Suite A — Live ST Server & Upstream `public/script.js` Contract Verification

| ST Version | Port | Live HTTP (`/`, `/script.js`, `/csrf-token`) | Plugin `manifest.json` Live | `body > #sheld > #chat` | `StreamingProcessor` 3-Param + `isFinal` Contract | JSDOM Real Class Smoke | Status |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `v1.14.0` | `18114` | 200 OK | 200 OK | PASS | PASS (348 lines) | PASS | **PASS** |
| `v1.18.0` | `18118` | 200 OK | 200 OK | PASS | PASS (373 lines) | PASS | **PASS** |
| `v1.19.1` | `18119` | 200 OK | 200 OK | PASS | PASS (373 lines) | PASS | **PASS** |

## Suite B — 80-Chunk SSE Streaming Hijack Benchmark (Native ST vs `st-stage-host`)

| ST Version | `messageFormatting` Calls (Native → Hijacked) | Intermediate Formatting | `#chat .mes_text.innerHTML` Writes (Native → Hijacked) | `rAF` Coalesced Paints | Stream CPU Time (Native → Hijacked) | CPU Reduction | Final `mes` & HTML Parity | Status |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `v1.14.0` | `81` → `1` (-98.77%) | `0` | `81` → `1` (-98.77%) | `43` frames (60 coalesced) | `212.13 ms` → `12 ms` | **-94.35%** | 100% Identical | **PASS** |
| `v1.18.0` | `81` → `1` (-98.77%) | `0` | `81` → `1` (-98.77%) | `43` frames (60 coalesced) | `136.23 ms` → `7.19 ms` | **-94.72%** | 100% Identical | **PASS** |
| `v1.19.1` | `81` → `1` (-98.77%) | `0` | `81` → `1` (-98.77%) | `43` frames (60 coalesced) | `114.11 ms` → `6.65 ms` | **-94.18%** | 100% Identical | **PASS** |

## Suite C — 500-Floor Long-Save (120 HTML Card Floors) Virtualization Benchmark

| ST Version | `#chat > .mes` (Native → Stage `K=2`) | Virtual Rail Pool (`<= 20`) | Total `#sheld` DOM Nodes (Native → Stage) | DOM Node Reduction | Live Iframes (Native → Stage) | 10-Jump Avg / Max Seek Latency | Status |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `v1.14.0` | `500` → `2` | `14` (max `14`) | `7488` → `253` | **-96.62%** | `120` → `1` (-99.17%) | `7.011 ms` / `9.871 ms` | **PASS** |
| `v1.18.0` | `500` → `2` | `14` (max `14`) | `7488` → `253` | **-96.62%** | `120` → `1` (-99.17%) | `6.063 ms` / `9.734 ms` | **PASS** |
| `v1.19.1` | `500` → `2` | `14` (max `14`) | `7488` → `253` | **-96.62%** | `120` → `1` (-99.17%) | `5.993 ms` / `10.097 ms` | **PASS** |

## Suite D — `TavernHelper` (`JS-Slash-Runner` v4.13.0) & Zero-Reload Iframe Compatibility

| ST Version | `$('#chat > .mes')` & `retrieveDisplayedMessage` | `calcToRender(0)` Auto-GC | `#chat` `MutationObserver` Isolation | `hydrateFloor(120)` Sorted In-Place | Active `<iframe>` Reloads | Active `<iframe>` Re-parents | `uninstall()` Clean Restore | Status |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `v1.14.0` | PASS | PASS (`[498, 499]`) | PASS (`0` scroll noise) | PASS (`[120, 499, 500]`) | **`0`** | **`0`** | PASS | **PASS** |
| `v1.18.0` | PASS | PASS (`[498, 499]`) | PASS (`0` scroll noise) | PASS (`[120, 499, 500]`) | **`0`** | **`0`** | PASS | **PASS** |
| `v1.19.1` | PASS | PASS (`[498, 499]`) | PASS (`0` scroll noise) | PASS (`[120, 499, 500]`) | **`0`** | **`0`** | PASS | **PASS** |
