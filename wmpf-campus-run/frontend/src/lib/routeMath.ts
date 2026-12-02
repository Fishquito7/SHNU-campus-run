import type { LoadedRoute, NormalizedCheckpoint, RoutePoint, TrackSummary, Waypoint } from './types';

// Exact geodetic constants matching Mini Program's 5F4FA856...js ddistance() & route-editor/route-math.js:
// - WGS-84: standard GPS geodetic datum (degrees)
// - GCJ-02: China Mars coordinate system used by Tencent/Gaode maps
// - Distances use R = 6378137 m (6378.137 km) to match Mini Program's mileage formula.
const EARTH_RADIUS_M = 6378137.0;
const EARTH_RADIUS_KM = 6378.137;
const GCJ_EE = 0.00669342162296594323;
const GCJ_A = 6378245.0;
export const MAX_APP_STEP_M = 7.0;

export interface LatLon {
  lat: number;
  lon: number;
}

export interface GeneratedPoint {
  lat: number;
  lon: number;
  timestampMs: number;
  timeIso: string;
  speedMps: number;
  stepMeters: number;
  cumMeters: number;
  nearCheckpoint: number | null;
}

export interface GeneratedSplit {
  km: number;
  distanceMeters: number;
  durationSec: number;
  paceSecPerKm: number;
}

export interface GeneratedCheckpoint {
  checkpoint: number;
  name: string;
  lat: number;
  lon: number;
}

export interface GeneratedTrackPayload {
  meta: {
    name: string;
    generator: string;
    preset: string;
  };
  summary: TrackSummary;
  splits: GeneratedSplit[];
  checkpoints: GeneratedCheckpoint[];
  points: Array<{
    latitude: number;
    longitude: number;
    timestamp: number;
    time: string;
    speed: number;
    nearCheckpoint: number | null;
  }>;
}

export interface GenerateTrackOptions {
  waypoints: Waypoint[];
  inputCrs?: 'gcj02' | 'wgs84';
  outputCrs?: 'gcj02' | 'wgs84';
  loop?: boolean;
  targetDistanceKm?: number;
  paceSecPerKm?: number;
  intervalSec?: number;
  speedJitterPct?: number;
  lateralJitterMeters?: number;
  maxStepMeters?: number;
  humanProfile?: boolean;
  startTimeIso?: string;
  seed?: number;
}

export function roundTo(val: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(val * f) / f;
}

function outOfChina(lat: number, lon: number): boolean {
  return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformLat(x: number, y: number): number {
  let ret =
    -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin((y / 3.0) * Math.PI)) * 2.0) / 3.0;
  ret +=
    ((160.0 * Math.sin((y / 12.0) * Math.PI) + 320.0 * Math.sin((y * Math.PI) / 30.0)) * 2.0) /
    3.0;
  return ret;
}

function transformLon(x: number, y: number): number {
  let ret =
    300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin((x / 3.0) * Math.PI)) * 2.0) / 3.0;
  ret +=
    ((150.0 * Math.sin((x / 12.0) * Math.PI) + 300.0 * Math.sin((x / 30.0) * Math.PI)) * 2.0) /
    3.0;
  return ret;
}

export function wgs84ToGcj02(lat: number, lon: number): LatLon {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw new Error('Invalid WGS-84 coordinates');
  }
  if (outOfChina(lat, lon)) {
    return { lat, lon };
  }
  let dLat = transformLat(lon - 105.0, lat - 35.0);
  let dLon = transformLon(lon - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1.0 - GCJ_EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((GCJ_A * (1.0 - GCJ_EE)) / (magic * sqrtMagic)) * Math.PI);
  dLon = (dLon * 180.0) / ((GCJ_A / sqrtMagic) * Math.cos(radLat) * Math.PI);
  return { lat: lat + dLat, lon: lon + dLon };
}

export function gcj02ToWgs84(gcjLat: number, gcjLon: number): LatLon {
  if (!Number.isFinite(gcjLat) || !Number.isFinite(gcjLon)) {
    throw new Error('Invalid GCJ-02 coordinates');
  }
  if (outOfChina(gcjLat, gcjLon)) {
    return { lat: gcjLat, lon: gcjLon };
  }
  let wLat = gcjLat;
  let wLon = gcjLon;
  for (let i = 0; i < 8; i++) {
    const est = wgs84ToGcj02(wLat, wLon);
    const dLat = est.lat - gcjLat;
    const dLon = est.lon - gcjLon;
    wLat -= dLat;
    wLon -= dLon;
    if (Math.abs(dLat) < 1e-10 && Math.abs(dLon) < 1e-10) {
      break;
    }
  }
  return { lat: wLat, lon: wLon };
}

export function convertCoord(
  lat: number,
  lon: number,
  fromCrs: 'gcj02' | 'wgs84',
  toCrs: 'gcj02' | 'wgs84'
): LatLon {
  if (fromCrs === toCrs) return { lat, lon };
  if (fromCrs === 'gcj02' && toCrs === 'wgs84') return gcj02ToWgs84(lat, lon);
  return wgs84ToGcj02(lat, lon);
}

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r1 = (lat1 * Math.PI) / 180.0;
  const r2 = (lat2 * Math.PI) / 180.0;
  const dLat = r1 - r2;
  const dLon = ((lon1 - lon2) * Math.PI) / 180.0;
  const s = Math.sin(dLat / 2);
  const t = Math.sin(dLon / 2);
  const a = Math.min(1.0, Math.max(0.0, s * s + Math.cos(r1) * Math.cos(r2) * t * t));
  return 2.0 * Math.asin(Math.sqrt(a)) * EARTH_RADIUS_KM;
}

export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  return haversineKm(lat1, lon1, lat2, lon2) * 1000.0;
}

export function appDdistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  return Math.round(1e4 * haversineKm(lat1, lon1, lat2, lon2)) / 1e4;
}

export function appCheckDistanceMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  return Math.round(1e4 * haversineKm(lat1, lon1, lat2, lon2)) / 10.0;
}

export function simulateAppMileage(points: Array<{ lat: number; lon: number; timestampMs: number }>) {
  if (points.length === 0) {
    return {
      acceptedCount: 0,
      rejectedTimeOrRangeCount: 0,
      zeroedOver7mCount: 0,
      countedKm: 0,
      maxStepMeters: 0,
    };
  }
  const accepted = [points[0]];
  let lastSec = Math.floor(points[0].timestampMs / 1000);
  let totKm = 0;
  let rejectedTimeOrRangeCount = 0;
  let zeroedOver7mCount = 0;
  let maxStepMeters = 0;

  for (let i = 1; i < points.length; i++) {
    const p = points[i];
    const prev = accepted[accepted.length - 1];
    const nowSec = Math.floor(p.timestampMs / 1000);
    const l = appCheckDistanceMeters(prev.lat, prev.lon, p.lat, p.lon);
    const g = nowSec - lastSec;
    lastSec = nowSec;

    if (!(g > 0 && l > 0 && l < 35)) {
      rejectedTimeOrRangeCount++;
      continue;
    }

    accepted.push(p);
    let dKm = appDdistanceKm(prev.lat, prev.lon, p.lat, p.lon);
    const exactM = haversineMeters(prev.lat, prev.lon, p.lat, p.lon);
    if (exactM > maxStepMeters) maxStepMeters = exactM;
    if (dKm > 0.007) {
      zeroedOver7mCount++;
      dKm = 0;
    }
    totKm += dKm;
  }

  return {
    acceptedCount: accepted.length,
    rejectedTimeOrRangeCount,
    zeroedOver7mCount,
    countedKm: roundTo(totKm, 4),
    maxStepMeters: roundTo(maxStepMeters, 3),
  };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0 || 1;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function offsetPerpendicular(
  lat: number,
  lon: number,
  dLatSeg: number,
  dLonSeg: number,
  offsetMeters: number
): LatLon {
  if (Math.abs(offsetMeters) < 1e-6) return { lat, lon };
  const cosLat = Math.cos((lat * Math.PI) / 180.0);
  const dx = dLonSeg * cosLat;
  const dy = dLatSeg;
  const norm = Math.hypot(dx, dy);
  if (norm < 1e-12) return { lat, lon };
  const eastM = (dy / norm) * offsetMeters;
  const northM = (-dx / norm) * offsetMeters;
  const newLat = lat + (northM / EARTH_RADIUS_M) * (180.0 / Math.PI);
  const newLon = lon + (eastM / (EARTH_RADIUS_M * Math.max(0.01, cosLat))) * (180.0 / Math.PI);
  return { lat: newLat, lon: newLon };
}

function headingAngleRad(a: LatLon, b: LatLon): number {
  const cosLat = Math.cos(((a.lat + b.lat) * 0.5 * Math.PI) / 180.0);
  return Math.atan2(b.lat - a.lat, (b.lon - a.lon) * cosLat);
}

function angleDiffRad(a: number, b: number): number {
  let d = Math.abs(a - b) % (Math.PI * 2);
  if (d > Math.PI) d = Math.PI * 2 - d;
  return d;
}

function computeSplitPaces(points: GeneratedPoint[]): GeneratedSplit[] {
  const splits: GeneratedSplit[] = [];
  if (points.length < 2) return splits;
  let splitIdx = 1;
  let splitStartDist = 0;
  let splitStartTime = points[0].timestampMs;
  let cumM = 0;
  for (let i = 1; i < points.length; i++) {
    cumM += points[i].stepMeters;
    while (cumM - splitStartDist >= 1000.0) {
      const dtSec = (points[i].timestampMs - splitStartTime) / 1000.0;
      const ddM = cumM - splitStartDist;
      splits.push({
        km: splitIdx,
        distanceMeters: roundTo(ddM, 1),
        durationSec: Math.round(dtSec),
        paceSecPerKm: roundTo(dtSec / (ddM / 1000.0), 1),
      });
      splitIdx++;
      splitStartDist = cumM;
      splitStartTime = points[i].timestampMs;
    }
  }
  const remM = cumM - splitStartDist;
  if (remM >= 20) {
    const dtSec = (points[points.length - 1].timestampMs - splitStartTime) / 1000.0;
    splits.push({
      km: roundTo(cumM / 1000.0, 2),
      distanceMeters: roundTo(remM, 1),
      durationSec: Math.round(dtSec),
      paceSecPerKm: roundTo(dtSec / (remM / 1000.0), 1),
    });
  }
  return splits;
}

export function generateTrack(options: GenerateTrackOptions): GeneratedTrackPayload {
  const inputCrs = options.inputCrs ?? 'wgs84';
  const outputCrs = options.outputCrs ?? 'gcj02';
  const loop = options.loop ?? false;
  const targetDistanceKm = options.targetDistanceKm ?? 2.06;
  const paceSecPerKm = Math.max(120, Math.min(1800, Number(options.paceSecPerKm) || 255));
  const intervalSec = Math.max(1, Math.round(Number(options.intervalSec) || 1));
  const speedJitterPct = Math.max(0, Math.min(30, Number(options.speedJitterPct ?? 7)));
  const lateralJitterMeters = Math.max(0, Math.min(5, Number(options.lateralJitterMeters ?? 0.9)));
  const maxStepMeters = Math.max(1.0, Math.min(30.0, Number(options.maxStepMeters ?? 6.5)));
  const humanProfile = options.humanProfile !== false;
  const startTimeIso = options.startTimeIso ?? new Date().toISOString();
  const seed = (options.seed ?? 20261201) >>> 0;

  if (!Array.isArray(options.waypoints) || options.waypoints.length < 2) {
    throw new Error('至少需要 2 个路径基准点');
  }

  interface InternalNode {
    lat: number;
    lon: number;
    checkpoint: number | null;
    name: string;
  }

  const baseWgs: InternalNode[] = options.waypoints.map((wp, idx) => {
    const c = convertCoord(Number(wp.lat), Number(wp.lon), inputCrs, 'wgs84');
    return {
      lat: c.lat,
      lon: c.lon,
      checkpoint: wp.checkpoint ?? null,
      name: wp.name || (wp.checkpoint != null ? `打卡点${wp.checkpoint}` : `点${idx + 1}`),
    };
  });

  const passNodes = baseWgs.slice();
  if (loop && baseWgs.length >= 3) {
    passNodes.push({ ...baseWgs[0] });
  }

  interface Segment {
    a: InternalNode;
    b: InternalNode;
    lenM: number;
    startM: number;
    endM: number;
    heading: number;
  }

  const segments: Segment[] = [];
  let passLenM = 0;
  for (let i = 1; i < passNodes.length; i++) {
    const a = passNodes[i - 1];
    const b = passNodes[i];
    const lenM = haversineMeters(a.lat, a.lon, b.lat, b.lon);
    if (lenM < 0.05) continue;
    segments.push({
      a,
      b,
      lenM,
      startM: passLenM,
      endM: passLenM + lenM,
      heading: headingAngleRad(a, b),
    });
    passLenM += lenM;
  }
  if (passLenM < 1) {
    throw new Error('路径总长度过短 (< 1 m)');
  }

  const checkpointZones: Array<{ distM: number; checkpoint: number }> = [];
  const cornerZones: Array<{ distM: number; turnDeg: number }> = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.a.checkpoint != null) {
      checkpointZones.push({ distM: seg.startM, checkpoint: seg.a.checkpoint });
    }
    if (i === segments.length - 1 && seg.b.checkpoint != null) {
      checkpointZones.push({ distM: seg.endM, checkpoint: seg.b.checkpoint });
    }
    if (i > 0) {
      const turnDeg = (angleDiffRad(segments[i - 1].heading, seg.heading) * 180.0) / Math.PI;
      if (turnDeg >= 28) {
        cornerZones.push({ distM: seg.startM, turnDeg });
      }
    }
  }

  const targetMeters = Math.max(50, targetDistanceKm * 1000.0);
  const effectiveTargetM = loop ? targetMeters : Math.min(targetMeters, passLenM);
  const checkpointsWgs = baseWgs.filter((wp) => wp.checkpoint != null);

  function sampleOnPass(distM: number) {
    const d = loop
      ? ((distM % passLenM) + passLenM) % passLenM
      : Math.min(passLenM, Math.max(0, distM));
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (d <= seg.endM || i === segments.length - 1) {
        const t = seg.lenM > 0 ? Math.min(1, Math.max(0, (d - seg.startM) / seg.lenM)) : 0;
        return {
          lat: seg.a.lat + (seg.b.lat - seg.a.lat) * t,
          lon: seg.a.lon + (seg.b.lon - seg.a.lon) * t,
          dLat: seg.b.lat - seg.a.lat,
          dLon: seg.b.lon - seg.a.lon,
          passDistM: d,
        };
      }
    }
    const last = segments[segments.length - 1];
    return {
      lat: last.b.lat,
      lon: last.b.lon,
      dLat: last.b.lat - last.a.lat,
      dLon: last.b.lon - last.a.lon,
      passDistM: passLenM,
    };
  }

  function minDistToCheckpointM(lat: number, lon: number) {
    let best = Number.POSITIVE_INFINITY;
    let nearestId: number | null = null;
    for (const cp of checkpointsWgs) {
      const d = haversineMeters(lat, lon, cp.lat, cp.lon);
      if (d < best) {
        best = d;
        nearestId = cp.checkpoint;
      }
    }
    return { distM: best, checkpoint: nearestId };
  }

  function humanSpeedFactor(
    cumM: number,
    passDistM: number,
    phaseA: number,
    phaseB: number,
    fatigueSlope: number,
    kickBoost: number,
    microNoise: number
  ): number {
    if (!humanProfile) {
      return 1.0 + (speedJitterPct / 100.0) * (0.65 * Math.sin(phaseA) + 0.35 * microNoise);
    }
    const progress = Math.min(1.0, Math.max(0.0, cumM / Math.max(1.0, effectiveTargetM)));
    let factor = 1.0;

    if (cumM < 75.0) {
      const u = cumM / 75.0;
      const ease = 0.5 - 0.5 * Math.cos(Math.PI * u);
      factor *= 0.78 + 0.22 * ease;
    }

    if (progress < 0.86) {
      factor *= 1.0 - fatigueSlope * (progress / 0.86);
    } else {
      const u = (progress - 0.86) / 0.14;
      const kick = kickBoost * Math.sin(Math.PI * Math.min(1.0, u * 1.1));
      factor *= 1.0 - fatigueSlope + kick;
    }

    const remM = effectiveTargetM - cumM;
    if (remM < 22.0) {
      const u = Math.max(0.0, remM / 22.0);
      factor *= 0.72 + 0.28 * (0.5 - 0.5 * Math.cos(Math.PI * u));
    }

    let cornerMult = 1.0;
    for (const cz of cornerZones) {
      const dd = Math.abs(passDistM - cz.distM);
      if (dd < 12.0) {
        const w = 0.5 * (1.0 + Math.cos((Math.PI * dd) / 12.0));
        const severity = Math.min(1.0, (cz.turnDeg - 25.0) / 145.0);
        const m = 1.0 - w * (0.14 + 0.3 * severity);
        if (m < cornerMult) cornerMult = m;
      }
    }
    factor *= cornerMult;

    let cpMult = 1.0;
    for (const cpz of checkpointZones) {
      const dd = Math.abs(passDistM - cpz.distM);
      if (dd < 16.0) {
        const w = 0.5 * (1.0 + Math.cos((Math.PI * dd) / 16.0));
        const m = 1.0 - w * 0.52;
        if (m < cpMult) cpMult = m;
      }
    }
    factor *= cpMult;

    const jitterAmp = speedJitterPct / 100.0;
    const wave = 0.5 * Math.sin(phaseA) + 0.3 * Math.sin(phaseB) + 0.2 * microNoise;
    factor *= 1.0 + jitterAmp * wave;

    return Math.max(0.32, factor);
  }

  function synthesizeOnce(cruiseSpeedScale: number) {
    const baseSpeedMps = (1000.0 / paceSecPerKm) * cruiseSpeedScale;
    const rng = mulberry32(seed);
    const startMs = Date.parse(startTimeIso) || Date.now();

    const fatigueSlope = 0.025 + rng() * 0.035;
    const kickBoost = 0.04 + rng() * 0.05;
    let phaseA = rng() * Math.PI * 2;
    let phaseB = rng() * Math.PI * 2;
    const freqA = 0.11 + rng() * 0.06;
    const freqB = 0.045 + rng() * 0.03;

    const laneBiases = [
      (rng() * 2 - 1) * 0.65,
      (rng() * 2 - 1) * 0.95,
      (rng() * 2 - 1) * 0.95,
      (rng() * 2 - 1) * 0.95,
    ];

    const points: GeneratedPoint[] = [];
    let cumM = 0;
    let stepIdx = 0;
    let latOffset = 0;
    let latTarget = 0;
    let microNoise = 0;
    let prevWgs: LatLon | null = null;

    const maxPoints = 20000;
    while (stepIdx < maxPoints) {
      const sample = sampleOnPass(cumM);
      const cpInfo = minDistToCheckpointM(sample.lat, sample.lon);

      const taper = cpInfo.distM < 12.0 ? cpInfo.distM / 12.0 : 1.0;
      if (stepIdx % 6 === 0) {
        const lapBucket = Math.min(laneBiases.length - 1, Math.floor(cumM / 390.0));
        const lapBias = humanProfile ? laneBiases[lapBucket] : 0;
        latTarget = lapBias + (rng() * 2 - 1) * lateralJitterMeters;
      }
      latOffset = latOffset * 0.8 + latTarget * 0.2;
      const appliedLateral =
        stepIdx === 0 ? 0 : Math.max(-2.2, Math.min(2.2, latOffset)) * taper;

      let wgsPt = offsetPerpendicular(
        sample.lat,
        sample.lon,
        sample.dLat,
        sample.dLon,
        appliedLateral
      );

      if (prevWgs) {
        const actualStepM = haversineMeters(prevWgs.lat, prevWgs.lon, wgsPt.lat, wgsPt.lon);
        if (actualStepM > maxStepMeters) {
          const ratio = maxStepMeters / actualStepM;
          wgsPt = {
            lat: prevWgs.lat + (wgsPt.lat - prevWgs.lat) * ratio,
            lon: prevWgs.lon + (wgsPt.lon - prevWgs.lon) * ratio,
          };
        }
      }

      const stepM = prevWgs ? haversineMeters(prevWgs.lat, prevWgs.lon, wgsPt.lat, wgsPt.lon) : 0;
      const outCoord = convertCoord(wgsPt.lat, wgsPt.lon, 'wgs84', outputCrs);
      const tsMs = startMs + stepIdx * intervalSec * 1000;

      points.push({
        lat: roundTo(outCoord.lat, 7),
        lon: roundTo(outCoord.lon, 7),
        timestampMs: tsMs,
        timeIso: new Date(tsMs).toISOString(),
        speedMps: roundTo(stepIdx === 0 ? baseSpeedMps * 0.78 : stepM / intervalSec, 3),
        stepMeters: roundTo(stepM, 3),
        cumMeters: roundTo(cumM, 2),
        nearCheckpoint: cpInfo.distM <= 8.0 ? cpInfo.checkpoint : null,
      });

      prevWgs = wgsPt;
      if (cumM >= effectiveTargetM) break;

      phaseA += freqA * intervalSec;
      phaseB += freqB * intervalSec;
      microNoise = microNoise * 0.65 + (rng() * 2 - 1) * 0.35;

      const mult = humanSpeedFactor(
        cumM,
        sample.passDistM,
        phaseA,
        phaseB,
        fatigueSlope,
        kickBoost,
        microNoise
      );
      let nextStep = baseSpeedMps * intervalSec * mult;
      const safeForwardCap = Math.max(0.8, maxStepMeters - 0.35);
      nextStep = Math.max(0.9, Math.min(safeForwardCap, nextStep));
      if (cumM + nextStep > effectiveTargetM) {
        nextStep = Math.max(0.5, effectiveTargetM - cumM);
      }
      cumM += nextStep;
      stepIdx++;
    }

    const totalRealM = points.reduce((acc, p) => acc + p.stepMeters, 0);
    const totalDurationSec =
      points.length > 1
        ? Math.round((points[points.length - 1].timestampMs - points[0].timestampMs) / 1000)
        : 0;
    const avgPaceSecPerKm =
      totalRealM > 0 ? totalDurationSec / (totalRealM / 1000.0) : paceSecPerKm;
    return { points, totalRealM, totalDurationSec, avgPaceSecPerKm };
  }

  let scale = 1.0;
  let run = synthesizeOnce(scale);
  if (humanProfile && run.avgPaceSecPerKm > 0) {
    for (let iter = 0; iter < 3; iter++) {
      const ratio = run.avgPaceSecPerKm / paceSecPerKm;
      if (Math.abs(ratio - 1.0) < 0.004) break;
      scale = Math.max(0.75, Math.min(1.45, scale * ratio));
      run = synthesizeOnce(scale);
    }
  }

  const points = run.points;
  const sim = simulateAppMileage(points);
  const splits = computeSplitPaces(points);

  let minSpeedMps = Number.POSITIVE_INFINITY;
  let maxSpeedMps = 0;
  for (let i = 1; i < points.length; i++) {
    if (points[i].speedMps < minSpeedMps) minSpeedMps = points[i].speedMps;
    if (points[i].speedMps > maxSpeedMps) maxSpeedMps = points[i].speedMps;
  }
  if (!Number.isFinite(minSpeedMps)) minSpeedMps = 0;

  const checkpointsOut: GeneratedCheckpoint[] = checkpointsWgs.map((cp) => {
    const c = convertCoord(cp.lat, cp.lon, 'wgs84', outputCrs);
    return {
      checkpoint: cp.checkpoint!,
      name: cp.name,
      lat: roundTo(c.lat, 7),
      lon: roundTo(c.lon, 7),
    };
  });

  return {
    meta: {
      name: 'SHNU Fengxian 2km Campus Run',
      generator: 'SHNU-CampusRun',
      preset: 'shnu_fengxian_2km_calibrated',
    },
    summary: {
      pointCount: points.length,
      passLengthMeters: roundTo(passLenM, 2),
      totalMeters: roundTo(run.totalRealM, 2),
      totalKm: roundTo(run.totalRealM / 1000.0, 4),
      durationSec: run.totalDurationSec,
      avgPaceSecPerKm: roundTo(run.avgPaceSecPerKm, 1),
      minSpeedMps: roundTo(minSpeedMps, 2),
      maxSpeedMps: roundTo(maxSpeedMps, 2),
      maxStepMeters: sim.maxStepMeters,
      appCountedKm: sim.countedKm,
      appDroppedOver7m: sim.zeroedOver7mCount,
      appRejectedSteps: sim.rejectedTimeOrRangeCount,
      humanProfile,
      seed,
      inputCrs,
      outputCrs,
      intervalSec,
    },
    splits,
    checkpoints: checkpointsOut,
    points: points.map((p) => ({
      latitude: p.lat,
      longitude: p.lon,
      timestamp: p.timestampMs,
      time: p.timeIso,
      speed: p.speedMps,
      nearCheckpoint: p.nearCheckpoint,
    })),
  };
}

function finalizePoints(
  rawPoints: Array<{ lat: number; lon: number; timeSec: number; speed?: number }>,
  rawCps: Array<{ checkpoint: number; id?: string; name: string; lat: number; lon: number }>,
  sourceCrs: 'gcj02' | 'wgs84',
  name: string,
  path: string
): LoadedRoute {
  if (rawPoints.length === 0) {
    throw new Error(`路线文件 ${name} 不包含任何有效坐标点`);
  }

  const points: RoutePoint[] = [];
  let totalMeters = 0;
  let maxStepM = 0;
  let over7Count = 0;

  for (let i = 0; i < rawPoints.length; i++) {
    const r = rawPoints[i];
    if (!Number.isFinite(r.lat) || !Number.isFinite(r.lon)) continue;
    const gcj = sourceCrs === 'wgs84' ? wgs84ToGcj02(r.lat, r.lon) : { lat: r.lat, lon: r.lon };
    const wgs = sourceCrs === 'gcj02' ? gcj02ToWgs84(r.lat, r.lon) : { lat: r.lat, lon: r.lon };
    const prev = points.length > 0 ? points[points.length - 1] : null;
    const stepM = prev ? haversineMeters(prev.gcjLat, prev.gcjLon, gcj.lat, gcj.lon) : 0;
    const dt = prev ? Math.max(1, r.timeSec - prev.timeSec) : 1;
    const speed = r.speed != null && Number.isFinite(r.speed) && r.speed > 0 ? r.speed : stepM / dt;

    if (prev) {
      totalMeters += stepM;
      if (stepM > maxStepM) maxStepM = stepM;
      if (appDdistanceKm(prev.gcjLat, prev.gcjLon, gcj.lat, gcj.lon) > 0.007) {
        over7Count++;
      }
    }

    points.push({
      gcjLat: roundTo(gcj.lat, 7),
      gcjLon: roundTo(gcj.lon, 7),
      wgsLat: roundTo(wgs.lat, 7),
      wgsLon: roundTo(wgs.lon, 7),
      timeSec: r.timeSec,
      speed: roundTo(speed, 3),
    });
  }

  const checkpoints: NormalizedCheckpoint[] = rawCps.map((cp, idx) => {
    const gcj = sourceCrs === 'wgs84' ? wgs84ToGcj02(cp.lat, cp.lon) : { lat: cp.lat, lon: cp.lon };
    return {
      checkpoint: cp.checkpoint || idx + 1,
      id: cp.id || `cp-${idx + 1}`,
      name: cp.name || `打卡点${idx + 1}`,
      latitude: roundTo(gcj.lat, 7),
      longitude: roundTo(gcj.lon, 7),
      alreadyGreen: false,
    };
  });

  return {
    name,
    path,
    sourceCrs,
    points,
    checkpoints,
    totalKm: roundTo(totalMeters / 1000.0, 4),
    maxStepM: roundTo(maxStepM, 2),
    over7Count,
  };
}

export function parseRouteContent(
  content: string,
  fileName: string,
  filePath = fileName,
  overrideCrs: 'auto' | 'gcj02' | 'wgs84' = 'auto'
): LoadedRoute {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.gpx')) {
    return parseGpxRoute(content, fileName, filePath, overrideCrs);
  }
  return parseJsonRoute(content, fileName, filePath, overrideCrs);
}

function parseJsonRoute(
  content: string,
  fileName: string,
  filePath: string,
  overrideCrs: 'auto' | 'gcj02' | 'wgs84'
): LoadedRoute {
  const doc = JSON.parse(content);
  const rawList: unknown[] = Array.isArray(doc) ? doc : Array.isArray(doc?.points) ? doc.points : [];
  if (rawList.length === 0) {
    throw new Error(`JSON 路线文件 ${fileName} 中缺少 points 数组`);
  }

  let sourceCrs: 'gcj02' | 'wgs84';
  if (overrideCrs !== 'auto') {
    sourceCrs = overrideCrs;
  } else {
    const declared = String(doc?.summary?.outputCrs ?? doc?.crs ?? '').toLowerCase();
    if (declared === 'wgs84' || declared === 'wgs-84') {
      sourceCrs = 'wgs84';
    } else if (declared === 'gcj02' || declared === 'gcj-02') {
      sourceCrs = 'gcj02';
    } else if (fileName.toLowerCase().includes('wgs84')) {
      sourceCrs = 'wgs84';
    } else {
      sourceCrs = 'gcj02';
    }
  }

  let t0Ms: number | null = null;
  const pts: Array<{ lat: number; lon: number; timeSec: number; speed?: number }> = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i] as Record<string, unknown>;
    const lat = Number(item.latitude ?? item.lat);
    const lon = Number(item.longitude ?? item.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;

    let tsMs = Number(item.timestamp ?? item.timestampMs);
    if (!Number.isFinite(tsMs) && typeof item.time === 'string') {
      const parsed = Date.parse(item.time);
      if (Number.isFinite(parsed)) tsMs = parsed;
    }
    if (Number.isFinite(tsMs)) {
      if (t0Ms === null) t0Ms = tsMs;
    }
    const timeSec =
      Number.isFinite(tsMs) && t0Ms !== null ? Math.max(0, (tsMs - t0Ms) / 1000.0) : i;
    const speedVal = Number(item.speed ?? item.speedMps);
    pts.push({
      lat,
      lon,
      timeSec,
      speed: Number.isFinite(speedVal) && speedVal > 0 ? speedVal : undefined,
    });
  }

  const rawCps: Array<{ checkpoint: number; id?: string; name: string; lat: number; lon: number }> =
    [];
  if (Array.isArray(doc?.checkpoints)) {
    for (let i = 0; i < doc.checkpoints.length; i++) {
      const c = doc.checkpoints[i] as Record<string, unknown>;
      const lat = Number(c.lat ?? c.latitude);
      const lon = Number(c.lon ?? c.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      rawCps.push({
        checkpoint: Number(c.checkpoint) || i + 1,
        id: c.id != null ? String(c.id) : undefined,
        name: String(c.name || c.title || `打卡点${i + 1}`),
        lat,
        lon,
      });
    }
  }

  return finalizePoints(pts, rawCps, sourceCrs, fileName, filePath);
}

function parseGpxRoute(
  xml: string,
  fileName: string,
  filePath: string,
  overrideCrs: 'auto' | 'gcj02' | 'wgs84'
): LoadedRoute {
  let sourceCrs: 'gcj02' | 'wgs84';
  if (overrideCrs !== 'auto') {
    sourceCrs = overrideCrs;
  } else {
    const head = (fileName + ' ' + xml.slice(0, 1500)).toLowerCase();
    sourceCrs = head.includes('gcj02') || head.includes('gcj-02') ? 'gcj02' : 'wgs84';
  }

  const pts: Array<{ lat: number; lon: number; timeSec: number }> = [];
  const ptRegex =
    /<(?:trkpt|rtept)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:trkpt|rtept)>)/gi;
  let m: RegExpExecArray | null;
  let t0Ms: number | null = null;
  let idx = 0;

  while ((m = ptRegex.exec(xml)) !== null) {
    const attrs = m[1] || '';
    const inner = m[2] || '';
    const latM = /\blat="([^"]+)"/i.exec(attrs);
    const lonM = /\blon="([^"]+)"/i.exec(attrs);
    if (!latM || !lonM) continue;
    const lat = Number(latM[1]);
    const lon = Number(lonM[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;

    let timeSec = idx;
    const timeM = /<time>\s*([^<]+?)\s*<\/time>/i.exec(inner);
    if (timeM) {
      const parsed = Date.parse(timeM[1]);
      if (Number.isFinite(parsed)) {
        if (t0Ms === null) t0Ms = parsed;
        timeSec = Math.max(0, (parsed - t0Ms) / 1000.0);
      }
    }
    pts.push({ lat, lon, timeSec });
    idx++;
  }

  const rawCps: Array<{ checkpoint: number; name: string; lat: number; lon: number }> = [];
  const wptRegex = /<wpt\b([^>]*?)(?:\/>|>([\s\S]*?)<\/wpt>)/gi;
  let cpIdx = 1;
  while ((m = wptRegex.exec(xml)) !== null) {
    const attrs = m[1] || '';
    const inner = m[2] || '';
    const latM = /\blat="([^"]+)"/i.exec(attrs);
    const lonM = /\blon="([^"]+)"/i.exec(attrs);
    if (!latM || !lonM) continue;
    const lat = Number(latM[1]);
    const lon = Number(lonM[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const nameM = /<name>\s*([^<]+?)\s*<\/name>/i.exec(inner);
    rawCps.push({
      checkpoint: cpIdx,
      name: nameM ? nameM[1].trim() : `CP-${cpIdx}`,
      lat,
      lon,
    });
    cpIdx++;
  }

  return finalizePoints(pts, rawCps, sourceCrs, fileName, filePath);
}
