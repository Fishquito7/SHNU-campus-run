#!/usr/bin/env node
'use strict';

// Sidecar utility: generate deterministic Fengxian 2 km route variants with the
// repository's own route-editor/route-math.js engine. No network access.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const RouteMath = require(path.join(REPO_ROOT, 'route-editor', 'route-math.js'));
const WAYPOINTS_PATH = path.join(
  REPO_ROOT,
  'wmpf-campus-run',
  'frontend',
  'assets',
  'shnu_fengxian_waypoints_wgs84.json'
);

function usage() {
  return [
    'Usage: node sidecar/route-replay/generate_routes.js [options]',
    '',
    'Options:',
    '  --count N          Number of routes to generate (1-50, default: 5)',
    '  --start-seed N     First seed; following groups use N, N+1, ...',
    '                     (default: 20261221; must be in desktop range)',
    '  --output DIR       Output directory (default: sidecar/route-replay/out)',
    '  -h, --help         Show this help',
    '',
    'The desktop generator draws seeds from 10,000,000..99,999,998.',
  ].join('\n');
}

function parseIntArg(name, raw) {
  if (!/^\d+$/.test(raw || '')) throw new Error(`${name} must be a non-negative integer`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new Error(`${name} is outside the safe integer range`);
  return n;
}

function parseArgs(argv) {
  const opts = {
    count: 5,
    startSeed: 20261221,
    output: path.join(__dirname, 'out'),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--count' || arg === '--start-seed' || arg === '--output') {
      if (i + 1 >= argv.length) throw new Error(`${arg} requires a value`);
      const value = argv[++i];
      if (arg === '--count') opts.count = parseIntArg(arg, value);
      else if (arg === '--start-seed') opts.startSeed = parseIntArg(arg, value);
      else opts.output = path.resolve(value);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function generateGroup(waypoints, seed, index) {
  const generated = RouteMath.generateTrack({
    waypoints,
    inputCrs: 'wgs84',
    outputCrs: 'gcj02',
    loop: false,
    targetDistanceKm: 2.06,
    paceSecPerKm: 4 * 60 + 15,
    intervalSec: 1,
    speedJitterPct: 7.0,
    lateralJitterMeters: 0.9,
    maxStepMeters: 6.5,
    humanProfile: true,
    startTimeIso: new Date().toISOString(),
    seed,
  });
  const s = generated.summary;
  if (generated.points.length !== s.pointCount) {
    throw new Error(`seed ${seed}: point count mismatch between points and summary`);
  }
  if (generated.points.length < 450 || generated.points.length > 650) {
    throw new Error(`seed ${seed}: unexpected point count ${generated.points.length}`);
  }
  if (s.appDroppedOver7m !== 0 || s.appRejectedSteps !== 0 || s.maxStepMeters > 6.5) {
    throw new Error(`seed ${seed}: route validation metrics failed: ${JSON.stringify(s)}`);
  }
  const points = generated.points.map((p) => ({ latitude: p.lat, longitude: p.lon }));
  for (const p of points) {
    if (
      !Number.isFinite(p.latitude) || !Number.isFinite(p.longitude) ||
      p.latitude < 30 || p.latitude > 31 || p.longitude < 121 || p.longitude > 122
    ) {
      throw new Error(`seed ${seed}: coordinate is outside the Fengxian route bounds`);
    }
  }
  return {
    index,
    seed,
    summary: s,
    pointCount: points.length,
    coordinatesSha256: sha256(JSON.stringify(points)),
    points,
  };
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`error: ${err.message}\n\n${usage()}`);
    return 2;
  }
  if (opts.help) {
    console.log(usage());
    return 0;
  }
  if (opts.count < 1 || opts.count > 50) throw new Error('--count must be between 1 and 50');
  const DECK_MIN = 10000000;
  const DECK_MAX = 99999998;
  if (opts.startSeed < DECK_MIN || opts.startSeed + opts.count - 1 > DECK_MAX) {
    throw new Error(`seed range must stay within ${DECK_MIN}..${DECK_MAX}`);
  }

  const waypoints = JSON.parse(fs.readFileSync(WAYPOINTS_PATH, 'utf8'));
  if (!Array.isArray(waypoints) || waypoints.length !== 103) {
    throw new Error('unexpected preset waypoint asset');
  }
  fs.mkdirSync(opts.output, { recursive: true });

  const startedAt = new Date().toISOString();
  const groups = [];
  for (let i = 0; i < opts.count; i++) {
    const group = generateGroup(waypoints, opts.startSeed + i, i + 1);
    groups.push(group);
    const named = path.join(
      opts.output,
      `route-${String(group.index).padStart(2, '0')}-seed-${group.seed}.json`
    );
    fs.writeFileSync(named, JSON.stringify(group, null, 2) + '\n', 'utf8');
    const s = group.summary;
    console.log(
      `group ${group.index}: seed=${group.seed} points=${group.pointCount} ` +
      `totalKm=${s.totalKm} appCountedKm=${s.appCountedKm} durationSec=${s.durationSec} ` +
      `avgPace=${s.avgPaceSecPerKm} maxStep=${s.maxStepMeters} ` +
      `dropped=${s.appDroppedOver7m} rejected=${s.appRejectedSteps} ` +
      `sha256=${group.coordinatesSha256.slice(0, 16)}`
    );
  }
  if (new Set(groups.map((g) => g.coordinatesSha256)).size !== groups.length) {
    throw new Error('generated route groups are not unique');
  }
  const manifest = {
    schemaVersion: 1,
    generator: 'route-editor/route-math.js',
    generatedAt: startedAt,
    parameters: {
      inputCrs: 'wgs84',
      outputCrs: 'gcj02',
      loop: false,
      targetDistanceKm: 2.06,
      paceSecPerKm: 255,
      intervalSec: 1,
      speedJitterPct: 7,
      lateralJitterMeters: 0.9,
      maxStepMeters: 6.5,
      humanProfile: true,
    },
    groups,
  };
  fs.writeFileSync(path.join(opts.output, 'groups.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(`saved ${groups.length} unique group(s) to ${opts.output}`);
  return 0;
}

try {
  process.exitCode = main();
} catch (err) {
  console.error(`error: ${err.message}`);
  process.exitCode = 1;
}
