# Altitude Backup Analysis Script

`scripts/analyze-altitude-backups.mjs` compares original recorded altitudes (`altitude-backups/<id>.json`) against IGN RGE ALTI®-corrected streams (`streams/<id>.json`) to:

1. Diagnose *why* recorded elevation gain diverged from 1 m DTM ground truth.
2. Sweep candidate smoothing and hysteresis algorithms across all corrected activities to identify better parameters for `replaySession.ts`.

Zero external dependencies — runs directly with Node.js (18+).

---

## Prerequisites

1. Correct one or more activities in Offline Fitness via **Edit Activity → Details → Correct elevation (IGN RGE ALTI)** and tap **Save**.
   - On first correction, the app writes a write-once backup of the original altitude series to `altitude-backups/<activityId>.json`.
2. Push your backup via **WebDAV Sync** (so `altitude-backups/<id>.json` and the updated `streams/<id>.json` are on your WebDAV server).

---

## Usage

### Option A — Local WebDAV collection directory
```bash
node scripts/analyze-altitude-backups.mjs --dir /path/to/offline-fitness/<profile>
```

### Option B — Live WebDAV server
```bash
node scripts/analyze-altitude-backups.mjs \
  --url https://dav.example.com/offline-fitness/<profile> \
  --user <username> \
  --password <password>
```

You can also pass credentials via environment variables (recommended so passwords stay out of shell history):
```bash
export WEBDAV_URL="https://dav.example.com/offline-fitness/<profile>"
export WEBDAV_USER="<username>"
export WEBDAV_PASSWORD="<password>"

node scripts/analyze-altitude-backups.mjs
```

### Filtering & JSON Output
```bash
# Inspect a single activity
node scripts/analyze-altitude-backups.mjs --dir /path/to/collection --id recorded-1796568255029-1

# Emit machine-readable JSON (for notebooks, plots, or CI fixtures)
node scripts/analyze-altitude-backups.mjs --dir /path/to/collection --json > altitude-report.json
```

---

## Reading the Output

### 1. Per-Activity Diagnostics Table

Computes the residual `r[i] = recorded_alt[i] - ign_alt[i]` along each track:

| Column | Meaning |
| --- | --- |
| `rec D+` / `ign D+` | Original recorded elevation gain vs. IGN RGE ALTI gain (1.5 m hysteresis). |
| `err D+` | `rec D+ - ign D+` (positive = over-counted phantom gain). |
| `bias m` | Mean residual offset. Values around `±45–50 m` point to a missing geoid/MSL offset. |
| `std m` | Standard deviation of the residual (vertical noise amplitude). |
| `drift m` | Tail mean residual minus head mean residual (slow monotonic or barometric drift). |
| `maxJump m` | Largest point-to-point residual jump (step discontinuities, provider switches, or pressure dropouts). |
| `signature` | Auto-classified dominant failure mode(s): `geoid-offset`, `initial-cliff`, `step-jumps`, `monotonic-drift`, `vertical-wander`, or `clean`. |

### 2. Candidate Algorithm Sweep Table

Runs 9 candidate post-processing algorithms directly on the recorded `altitude[]` series and ranks them by **Mean Absolute Gain Error (`MAE (m)`)** against `ign D+`:

- Pure hysteresis thresholds: `hyst(1.5m)`, `hyst(3.5m)`, `hyst(5.0m)`, `hyst(7.0m)`
- Rolling median + hysteresis: `med5+hyst(3.5m)`, `med9+hyst(4.0m)`
- Zero-phase moving average + hysteresis: `zma7+hyst(3.0m)`, `zma15+hyst(3.5m)`
- Vertical grade clamp (`25%`) + zero-phase smoothing + hysteresis: `grade25%+zma9+hyst(3.5m)`

Look for a candidate with low **MAE**, near-zero **Mean Bias** (doesn't systematically under-count real hills while taming flat walks), and low **Max Abs Err**.
