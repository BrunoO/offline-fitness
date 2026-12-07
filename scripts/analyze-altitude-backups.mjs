#!/usr/bin/env node
/**
 * Compares original recorded altitudes (`altitude-backups/<id>.json`) against
 * IGN RGE ALTI-corrected streams (`streams/<id>.json`) from either a local
 * WebDAV collection directory or a live WebDAV server, classifies residual
 * error signatures, and sweeps candidate smoothing/hysteresis algorithms.
 *
 * Usage:
 *   node scripts/analyze-altitude-backups.mjs --dir /path/to/webdav/collection
 *   node scripts/analyze-altitude-backups.mjs --url https://dav.example.com/offline-fitness/default --user alice --password secret
 *   node scripts/analyze-altitude-backups.mjs --dir /path/to/collection --id recorded-1796568255029-1
 *   node scripts/analyze-altitude-backups.mjs --dir /path/to/collection --json
 */

import fs from 'node:fs';
import path from 'node:path';

const STREAM_MAGIC_0 = 0x4f; // 'O'
const STREAM_MAGIC_1 = 0x46; // 'F'
const HEADER_BYTES = 16;
const FLAG_HAS_LATLNG = 0b001;
const FLAG_HAS_ALTITUDE = 0b010;
const COORD_SCALE = 1e6;
const ALTITUDE_SCALE = 10;
const EARTH_RADIUS_M = 6_371_000;

function parseArgs(argv) {
  const args = {
    dir: null,
    url: process.env.WEBDAV_URL || null,
    user: process.env.WEBDAV_USER || null,
    password: process.env.WEBDAV_PASSWORD || null,
    id: null,
    json: false
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--dir') args.dir = argv[++i];
    else if (token === '--url') args.url = argv[++i];
    else if (token === '--user') args.user = argv[++i];
    else if (token === '--password') args.password = argv[++i];
    else if (token === '--id') args.id = argv[++i];
    else if (token === '--json') args.json = true;
    else if (token === '--help' || token === '-h') {
      printUsage();
      process.exit(0);
    }
  }
  return args;
}

function printUsage() {
  console.log(`Usage:
  node scripts/analyze-altitude-backups.mjs --dir <collection-dir> [--id <activity-id>] [--json]
  node scripts/analyze-altitude-backups.mjs --url <webdav-collection-url> --user <u> --password <p> [--id <activity-id>] [--json]

Environment variables (optional fallback for --url/--user/--password):
  WEBDAV_URL, WEBDAV_USER, WEBDAV_PASSWORD`);
}

/** Decodes an 'OF' v1 binary stream or legacy JSON stream into { latlng, altitude }. */
function decodeStreamBytes(buffer) {
  const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (
    bytes.byteLength >= HEADER_BYTES &&
    bytes[0] === STREAM_MAGIC_0 &&
    bytes[1] === STREAM_MAGIC_1
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const flags = view.getUint8(3);
    const latlngCount = view.getUint32(4, true);
    const altitudeCount = view.getUint32(8, true);
    let cursor = HEADER_BYTES;

    const latlng = [];
    if ((flags & FLAG_HAS_LATLNG) !== 0) {
      for (let i = 0; i < latlngCount; i++) {
        latlng.push([
          view.getInt32(cursor, true) / COORD_SCALE,
          view.getInt32(cursor + 4, true) / COORD_SCALE
        ]);
        cursor += 8;
      }
    }

    const altitude = [];
    if ((flags & FLAG_HAS_ALTITUDE) !== 0) {
      for (let i = 0; i < altitudeCount; i++) {
        altitude.push(view.getInt32(cursor, true) / ALTITUDE_SCALE);
        cursor += 4;
      }
    }

    return { latlng, altitude };
  }

  const parsed = JSON.parse(Buffer.from(bytes).toString('utf8'));
  return {
    latlng: parsed?.latlng?.data ?? [],
    altitude: parsed?.altitude?.data ?? []
  };
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const clamped = Math.min(1, Math.max(0, a));
  return EARTH_RADIUS_M * 2 * Math.atan2(Math.sqrt(clamped), Math.sqrt(1 - clamped));
}

function computeStepDistances(latlng) {
  const steps = new Array(latlng.length).fill(0);
  for (let i = 1; i < latlng.length; i++) {
    steps[i] = haversineMeters(latlng[i - 1][0], latlng[i - 1][1], latlng[i][0], latlng[i][1]);
  }
  return steps;
}

function hysteresisGain(altitudes, thresholdM) {
  if (altitudes.length < 2) return 0;
  let gain = 0;
  let anchor = altitudes[0];
  for (let i = 1; i < altitudes.length; i++) {
    const delta = altitudes[i] - anchor;
    if (delta >= thresholdM) {
      gain += delta;
      anchor = altitudes[i];
    } else if (delta <= -thresholdM) {
      anchor = altitudes[i];
    }
  }
  return Math.round(gain);
}

function rollingMedian(values, windowSize) {
  const half = Math.floor(windowSize / 2);
  return values.map((_, idx) => {
    const start = Math.max(0, idx - half);
    const end = Math.min(values.length, idx + half + 1);
    const slice = values.slice(start, end).sort((a, b) => a - b);
    return slice[Math.floor(slice.length / 2)];
  });
}

function zeroPhaseMovingAverage(values, windowSize) {
  const half = Math.floor(windowSize / 2);
  return values.map((_, idx) => {
    const start = Math.max(0, idx - half);
    const end = Math.min(values.length, idx + half + 1);
    let sum = 0;
    for (let i = start; i < end; i++) sum += values[i];
    return sum / (end - start);
  });
}

function clampVerticalGrade(values, stepDistances, maxGrade = 0.25) {
  if (values.length < 2) return [...values];
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) {
    const maxDelta = Math.max(0.5, (stepDistances[i] || 2) * maxGrade);
    const diff = values[i] - out[i - 1];
    const clamped = Math.max(-maxDelta, Math.min(maxDelta, diff));
    out.push(out[i - 1] + clamped);
  }
  return out;
}

const CANDIDATE_ALGORITHMS = [
  { name: 'hyst(1.5m)', run: alt => hysteresisGain(alt, 1.5) },
  { name: 'hyst(3.5m)', run: alt => hysteresisGain(alt, 3.5) },
  { name: 'hyst(5.0m)', run: alt => hysteresisGain(alt, 5.0) },
  { name: 'hyst(7.0m)', run: alt => hysteresisGain(alt, 7.0) },
  { name: 'med5+hyst(3.5m)', run: alt => hysteresisGain(rollingMedian(alt, 5), 3.5) },
  { name: 'med9+hyst(4.0m)', run: alt => hysteresisGain(rollingMedian(alt, 9), 4.0) },
  { name: 'zma7+hyst(3.0m)', run: alt => hysteresisGain(zeroPhaseMovingAverage(alt, 7), 3.0) },
  { name: 'zma15+hyst(3.5m)', run: alt => hysteresisGain(zeroPhaseMovingAverage(alt, 15), 3.5) },
  {
    name: 'grade25%+zma9+hyst(3.5m)',
    run: (alt, steps) =>
      hysteresisGain(zeroPhaseMovingAverage(clampVerticalGrade(alt, steps, 0.25), 9), 3.5)
  }
];

function classifySignature({ meanOffsetM, stdM, driftM, maxStepJumpM, initialCliffM }) {
  const tags = [];
  if (Math.abs(meanOffsetM) >= 25) tags.push('geoid-offset');
  if (Math.abs(initialCliffM) >= 15) tags.push('initial-cliff');
  if (maxStepJumpM >= 10) tags.push('step-jumps');
  if (Math.abs(driftM) >= 15) tags.push('monotonic-drift');
  if (stdM >= 4) tags.push('vertical-wander');
  return tags.length > 0 ? tags.join('+') : 'clean';
}

function analyzePair(record) {
  const { id, activity, backup, stream } = record;
  const recorded = backup.altitude;
  const ign = stream.altitude;
  const n = Math.min(recorded.length, ign.length);
  if (n < 2) {
    return null;
  }

  const recSlice = recorded.slice(0, n);
  const ignSlice = ign.slice(0, n);
  const residuals = recSlice.map((v, i) => v - ignSlice[i]);

  const meanOffsetM = residuals.reduce((s, r) => s + r, 0) / n;
  const variance = residuals.reduce((s, r) => s + (r - meanOffsetM) ** 2, 0) / n;
  const stdM = Math.sqrt(variance);
  const rmseM = Math.sqrt(residuals.reduce((s, r) => s + r * r, 0) / n);

  const headCount = Math.min(10, Math.max(1, Math.floor(n * 0.05)));
  const headMean = residuals.slice(0, headCount).reduce((s, r) => s + r, 0) / headCount;
  const tailMean = residuals.slice(n - headCount).reduce((s, r) => s + r, 0) / headCount;
  const driftM = tailMean - headMean;
  const initialCliffM = headMean - meanOffsetM;

  const stepJumps = [];
  for (let i = 1; i < n; i++) {
    stepJumps.push(Math.abs(residuals[i] - residuals[i - 1]));
  }
  stepJumps.sort((a, b) => a - b);
  const maxStepJumpM = stepJumps.at(-1) ?? 0;
  const p95StepJumpM = stepJumps[Math.floor(stepJumps.length * 0.95)] ?? 0;

  const stepDistances =
    stream.latlng.length >= n
      ? computeStepDistances(stream.latlng.slice(0, n))
      : new Array(n).fill(2);
  const totalDistKm = stepDistances.reduce((s, d) => s + d, 0) / 1000;

  const ignGainM = hysteresisGain(ignSlice, 1.5);
  const recordedGainM = Math.round(backup.totalElevationGainM);
  const candidates = {};
  for (const algo of CANDIDATE_ALGORITHMS) {
    candidates[algo.name] = algo.run(recSlice, stepDistances);
  }

  const signature = classifySignature({
    meanOffsetM,
    stdM,
    driftM,
    maxStepJumpM,
    initialCliffM
  });

  return {
    id,
    name: activity?.name ?? id,
    type: activity?.type ?? 'Unknown',
    points: n,
    lengthMismatch: recorded.length !== ign.length,
    distanceKm: Number(totalDistKm.toFixed(2)),
    recordedGainM,
    ignGainM,
    gainErrorM: recordedGainM - ignGainM,
    meanOffsetM: Number(meanOffsetM.toFixed(1)),
    stdM: Number(stdM.toFixed(1)),
    rmseM: Number(rmseM.toFixed(1)),
    driftM: Number(driftM.toFixed(1)),
    p95StepJumpM: Number(p95StepJumpM.toFixed(1)),
    maxStepJumpM: Number(maxStepJumpM.toFixed(1)),
    signature,
    candidates
  };
}

function loadFromDirectory(dir, filterId) {
  const backupDir = path.join(dir, 'altitude-backups');
  if (!fs.existsSync(backupDir)) {
    throw new Error(`No altitude-backups/ folder found in ${dir}`);
  }
  const files = fs
    .readdirSync(backupDir)
    .filter(name => name.endsWith('.json'))
    .filter(name => !filterId || name === `${filterId}.json`)
    .sort();

  const records = [];
  for (const name of files) {
    const id = name.replace(/\.json$/, '');
    const streamPath = path.join(dir, 'streams', name);
    if (!fs.existsSync(streamPath)) continue;
    const backup = JSON.parse(fs.readFileSync(path.join(backupDir, name), 'utf8'));
    const stream = decodeStreamBytes(fs.readFileSync(streamPath));
    const activityPath = path.join(dir, 'activities', name);
    const activity = fs.existsSync(activityPath)
      ? JSON.parse(fs.readFileSync(activityPath, 'utf8'))
      : null;
    records.push({ id, activity, backup, stream });
  }
  return records;
}

async function davFetchBuffer(baseUrl, authHeader, relPath) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const response = await fetch(`${cleanBase}/${relPath}`, {
    headers: authHeader ? { Authorization: authHeader } : {}
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`WebDAV GET ${relPath} failed with HTTP ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

async function loadFromWebDav(url, user, password, filterId) {
  const authHeader =
    user && password
      ? `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`
      : null;

  const stateBuf = await davFetchBuffer(url, authHeader, 'sync-state.json');
  if (!stateBuf) {
    throw new Error(`No sync-state.json found at ${url}`);
  }
  const state = JSON.parse(stateBuf.toString('utf8'));
  const names = Object.keys(state.altitudeBackupMd5 ?? {})
    .filter(name => !filterId || name === `${filterId}.json`)
    .sort();

  const records = [];
  for (const name of names) {
    const id = name.replace(/\.json$/, '');
    const [backupBuf, streamBuf, activityBuf] = await Promise.all([
      davFetchBuffer(url, authHeader, `altitude-backups/${name}`),
      davFetchBuffer(url, authHeader, `streams/${name}`),
      davFetchBuffer(url, authHeader, `activities/${name}`)
    ]);
    if (!backupBuf || !streamBuf) continue;
    records.push({
      id,
      activity: activityBuf ? JSON.parse(activityBuf.toString('utf8')) : null,
      backup: JSON.parse(backupBuf.toString('utf8')),
      stream: decodeStreamBytes(streamBuf)
    });
  }
  return records;
}

function summarizeCandidates(analyses) {
  return CANDIDATE_ALGORITHMS.map(algo => {
    const errors = analyses.map(a => a.candidates[algo.name] - a.ignGainM);
    const absErrors = errors.map(Math.abs);
    const mae = absErrors.reduce((s, e) => s + e, 0) / analyses.length;
    const maxAbs = Math.max(...absErrors);
    const meanBias = errors.reduce((s, e) => s + e, 0) / analyses.length;
    return {
      algorithm: algo.name,
      maeM: Number(mae.toFixed(1)),
      meanBiasM: Number(meanBias.toFixed(1)),
      maxAbsErrM: Number(maxAbs.toFixed(1))
    };
  }).sort((a, b) => a.maeM - b.maeM);
}

function printReport(analyses, candidateSummary) {
  console.log(
    `\nAnalyzed ${analyses.length} corrected activit${analyses.length === 1 ? 'y' : 'ies'} (Recorded vs. IGN RGE ALTI):\n`
  );
  console.table(
    analyses.map(a => ({
      id: a.id,
      type: a.type,
      km: a.distanceKm,
      'rec D+': a.recordedGainM,
      'ign D+': a.ignGainM,
      'err D+': `${a.gainErrorM >= 0 ? '+' : ''}${a.gainErrorM}`,
      'bias m': a.meanOffsetM,
      'std m': a.stdM,
      'drift m': a.driftM,
      'maxJump m': a.maxStepJumpM,
      signature: a.signature
    }))
  );

  console.log(
    '\nCandidate algorithm sweep (sorted by Mean Absolute Gain Error vs. IGN RGE ALTI):\n'
  );
  console.table(
    candidateSummary.map(c => ({
      algorithm: c.algorithm,
      'MAE (m)': c.maeM,
      'Mean Bias (m)': `${c.meanBiasM >= 0 ? '+' : ''}${c.meanBiasM}`,
      'Max Abs Err (m)': c.maxAbsErrM
    }))
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dir && !args.url) {
    printUsage();
    process.exit(1);
  }

  const records = args.dir
    ? loadFromDirectory(args.dir, args.id)
    : await loadFromWebDav(args.url, args.user, args.password, args.id);

  if (records.length === 0) {
    console.log('No matching altitude-backups/<id>.json + streams/<id>.json pairs found.');
    return;
  }

  const analyses = records.map(analyzePair).filter(Boolean);
  const candidateSummary = summarizeCandidates(analyses);

  if (args.json) {
    console.log(JSON.stringify({ activities: analyses, candidateSummary }, null, 2));
  } else {
    printReport(analyses, candidateSummary);
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
