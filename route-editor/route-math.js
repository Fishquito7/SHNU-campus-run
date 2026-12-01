(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.RouteMath = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Coordinate constants:
  // - WGS-84: standard GPS geodetic datum (latitude/longitude in degrees)
  // - GCJ-02: China Mars coordinate system used by Gaode/Tencent maps
  // - Distances use R = 6378137 m (6378.137 km) to match the unpacked Mini Program's formula.
  const EARTH_RADIUS_M = 6378137.0;
  const EARTH_RADIUS_KM = 6378.137;
  const GCJ_EE = 0.00669342162296594323;
  const GCJ_A = 6378245.0;

  function outOfChina(lat, lon) {
    return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271;
  }

  function transformLat(x, y) {
    let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
    ret += ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0;
    ret += ((20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin((y / 3.0) * Math.PI)) * 2.0) / 3.0;
    ret += ((160.0 * Math.sin((y / 12.0) * Math.PI) + 320.0 * Math.sin((y * Math.PI) / 30.0)) * 2.0) / 3.0;
    return ret;
  }

  function transformLon(x, y) {
    let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
    ret += ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0;
    ret += ((20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin((x / 3.0) * Math.PI)) * 2.0) / 3.0;
    ret += ((150.0 * Math.sin((x / 12.0) * Math.PI) + 300.0 * Math.sin((x / 30.0) * Math.PI)) * 2.0) / 3.0;
    return ret;
  }

  function wgs84ToGcj02(lat, lon) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      throw new Error('Invalid coordinates');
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

  // Iterative inverse of wgs84ToGcj02 for millimeter-level round-trip accuracy.
  function gcj02ToWgs84(gcjLat, gcjLon) {
    if (!Number.isFinite(gcjLat) || !Number.isFinite(gcjLon)) {
      throw new Error('Invalid coordinates');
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

  function convertCoord(lat, lon, fromCrs, toCrs) {
    if (fromCrs === toCrs) return { lat, lon };
    if (fromCrs === 'gcj02' && toCrs === 'wgs84') return gcj02ToWgs84(lat, lon);
    if (fromCrs === 'wgs84' && toCrs === 'gcj02') return wgs84ToGcj02(lat, lon);
    throw new Error('Unsupported CRS conversion: ' + fromCrs + ' -> ' + toCrs);
  }

  function haversineKm(lat1, lon1, lat2, lon2) {
    const r1 = (lat1 * Math.PI) / 180.0;
    const r2 = (lat2 * Math.PI) / 180.0;
    const dLat = r1 - r2;
    const dLon = ((lon1 - lon2) * Math.PI) / 180.0;
    const s = Math.sin(dLat / 2);
    const t = Math.sin(dLon / 2);
    const a = Math.min(1.0, Math.max(0.0, s * s + Math.cos(r1) * Math.cos(r2) * t * t));
    return 2.0 * Math.asin(Math.sqrt(a)) * EARTH_RADIUS_KM;
  }

  function haversineMeters(lat1, lon1, lat2, lon2) {
    return haversineKm(lat1, lon1, lat2, lon2) * 1000.0;
  }

  // Exact reproduction of 5F4FA856...js ddistance() and pages/run/index.js mileage logic.
  function appDdistanceKm(lat1, lon1, lat2, lon2) {
    const km = haversineKm(lat1, lon1, lat2, lon2);
    return Math.round(1e4 * km) / 1e4;
  }

  function appCheckDistanceMeters(lat1, lon1, lat2, lon2) {
    const km = haversineKm(lat1, lon1, lat2, lon2);
    return Math.round(1e4 * km) / 10.0;
  }

  function simulateAppMileage(points) {
    if (!Array.isArray(points) || points.length === 0) {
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
      countedKm: Number(totKm.toFixed(4)),
      maxStepMeters: Number(maxStepMeters.toFixed(3)),
    };
  }

  function mulberry32(seed) {
    let a = (seed >>> 0) || 1;
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function polylineLengthMeters(pts, loop) {
    if (!Array.isArray(pts) || pts.length < 2) return 0;
    let total = 0;
    for (let i = 1; i < pts.length; i++) {
      total += haversineMeters(pts[i - 1].lat, pts[i - 1].lon, pts[i].lat, pts[i].lon);
    }
    if (loop && pts.length >= 3) {
      total += haversineMeters(pts[pts.length - 1].lat, pts[pts.length - 1].lon, pts[0].lat, pts[0].lon);
    }
    return total;
  }

  function offsetPerpendicular(lat, lon, dLatSeg, dLonSeg, offsetMeters) {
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

  function headingAngleRad(a, b) {
    const cosLat = Math.cos(((a.lat + b.lat) * 0.5 * Math.PI) / 180.0);
    const dx = (b.lon - a.lon) * cosLat;
    const dy = b.lat - a.lat;
    return Math.atan2(dy, dx);
  }

  function angleDiffRad(a, b) {
    let d = Math.abs(a - b) % (Math.PI * 2);
    if (d > Math.PI) d = Math.PI * 2 - d;
    return d;
  }

  function computeSplitPaces(points) {
    const splits = [];
    if (!points || points.length < 2) return splits;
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
          distanceMeters: Number(ddM.toFixed(1)),
          durationSec: Math.round(dtSec),
          paceSecPerKm: Number((dtSec / (ddM / 1000.0)).toFixed(1)),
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
        km: Number((cumM / 1000.0).toFixed(2)),
        distanceMeters: Number(remM.toFixed(1)),
        durationSec: Math.round(dtSec),
        paceSecPerKm: Number((dtSec / (remM / 1000.0)).toFixed(1)),
      });
    }
    return splits;
  }

  function generateTrack(options) {
    const opts = Object.assign(
      {
        waypoints: [],
        inputCrs: 'gcj02',
        outputCrs: 'wgs84',
        loop: true,
        mode: 'distance', // 'distance' | 'laps'
        targetDistanceKm: 2.05,
        laps: 1,
        paceSecPerKm: 255, // 4'15"/km
        intervalSec: 1,
        speedJitterPct: 7,
        lateralJitterMeters: 0.9,
        maxStepMeters: 6.5, // safely below pages/run/index.js 7.0 m cutoff
        humanProfile: true, // warmup + corner/checkpoint slowdown + fatigue/kick + AR(1) GPS drift
        startTimeIso: new Date().toISOString(),
        seed: 20261201,
      },
      options || {}
    );

    if (!Array.isArray(opts.waypoints) || opts.waypoints.length < 2) {
      throw new Error('At least 2 waypoints are required');
    }
    const intervalSec = Math.max(1, Math.round(Number(opts.intervalSec) || 1));
    const paceSecPerKm = Math.max(120, Math.min(1800, Number(opts.paceSecPerKm) || 255));
    const speedJitterPct = Math.max(0, Math.min(30, Number(opts.speedJitterPct) || 0));
    const lateralJitterMeters = Math.max(0, Math.min(5, Number(opts.lateralJitterMeters) || 0));
    const maxStepMeters = Math.max(1.0, Math.min(30.0, Number(opts.maxStepMeters) || 6.5));
    const humanProfile = opts.humanProfile !== false;

    // Work internally in WGS-84 for geometric accuracy.
    const baseWgs = opts.waypoints.map(function (wp, idx) {
      const c = convertCoord(Number(wp.lat), Number(wp.lon), opts.inputCrs, 'wgs84');
      return {
        lat: c.lat,
        lon: c.lon,
        checkpoint: wp.checkpoint || null,
        name: wp.name || (wp.checkpoint ? '打卡点' + wp.checkpoint : '点' + (idx + 1)),
      };
    });

    const passNodes = baseWgs.slice();
    if (opts.loop && baseWgs.length >= 3) {
      passNodes.push(Object.assign({}, baseWgs[0]));
    }

    const segments = [];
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
      throw new Error('Total route length is too short (< 1m)');
    }

    // Record exact along-path distances of checkpoints & sharp corners.
    const checkpointZones = [];
    const cornerZones = [];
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

    const targetMeters =
      opts.mode === 'laps'
        ? passLenM * Math.max(1, Number(opts.laps) || 1)
        : Math.max(50, Number(opts.targetDistanceKm || 2.0) * 1000.0);

    const effectiveTargetM = opts.loop ? targetMeters : Math.min(targetMeters, passLenM);

    const checkpointsWgs = baseWgs.filter(function (wp) {
      return wp.checkpoint != null;
    });

    function sampleOnPass(distM) {
      let d = distM;
      if (opts.loop) {
        d = ((d % passLenM) + passLenM) % passLenM;
      } else {
        d = Math.min(passLenM, Math.max(0, d));
      }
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

    function minDistToCheckpointM(lat, lon) {
      let best = Infinity;
      let nearestId = null;
      for (let i = 0; i < checkpointsWgs.length; i++) {
        const cp = checkpointsWgs[i];
        const d = haversineMeters(lat, lon, cp.lat, cp.lon);
        if (d < best) {
          best = d;
          nearestId = cp.checkpoint;
        }
      }
      return { distM: best, checkpoint: nearestId };
    }

    // Human kinematic speed multiplier at along-route distance `cumM` (passDistM inside single pass).
    function humanSpeedFactor(cumM, passDistM, phaseA, phaseB, fatigueSlope, kickBoost, microNoise) {
      if (!humanProfile) {
        return 1.0 + (speedJitterPct / 100.0) * (0.65 * Math.sin(phaseA) + 0.35 * microNoise);
      }

      const progress = Math.min(1.0, Math.max(0.0, cumM / Math.max(1.0, effectiveTargetM)));
      let factor = 1.0;

      // 1) Warmup ramp over first 75m (starts around 0.78x cruise speed, smooth cosine ease-in).
      if (cumM < 75.0) {
        const u = cumM / 75.0;
        const ease = 0.5 - 0.5 * Math.cos(Math.PI * u);
        factor *= 0.78 + 0.22 * ease;
      }

      // 2) Macro fatigue + late finishing kick + final 22m stop-watch deceleration.
      if (progress < 0.86) {
        // Gentle fatigue drift over middle portion
        factor *= 1.0 - fatigueSlope * (progress / 0.86);
      } else {
        const u = (progress - 0.86) / 0.14;
        // Slight finishing kick peaking near 95% then easing off
        const kick = kickBoost * Math.sin(Math.PI * Math.min(1.0, u * 1.1));
        factor *= (1.0 - fatigueSlope) + kick;
      }
      const remM = effectiveTargetM - cumM;
      if (remM < 22.0) {
        const u = Math.max(0.0, remM / 22.0);
        factor *= 0.72 + 0.28 * (0.5 - 0.5 * Math.cos(Math.PI * u));
      }

      // 3) Corner slowdown based on turn angle within +-12m of sharp corners.
      let cornerMult = 1.0;
      for (let i = 0; i < cornerZones.length; i++) {
        const cz = cornerZones[i];
        const dd = Math.abs(passDistM - cz.distM);
        if (dd < 12.0) {
          const w = 0.5 * (1.0 + Math.cos((Math.PI * dd) / 12.0)); // 1 at apex, 0 at 12m
          // 90 deg -> ~0.78x, 165 deg U-turn -> ~0.58x
          const severity = Math.min(1.0, (cz.turnDeg - 25.0) / 145.0);
          const m = 1.0 - w * (0.14 + 0.30 * severity);
          if (m < cornerMult) cornerMult = m;
        }
      }
      factor *= cornerMult;

      // 4) Checkpoint slowdown within +-16m (simulating glancing at phone & tapping sign-in).
      let cpMult = 1.0;
      for (let i = 0; i < checkpointZones.length; i++) {
        const cpz = checkpointZones[i];
        const dd = Math.abs(passDistM - cpz.distM);
        if (dd < 16.0) {
          const w = 0.5 * (1.0 + Math.cos((Math.PI * dd) / 16.0));
          // Slows to ~0.48x (~1.9 m/s brisk walk) right at checkpoint tap
          const m = 1.0 - w * 0.52;
          if (m < cpMult) cpMult = m;
        }
      }
      factor *= cpMult;

      // 5) Multi-frequency breathing/cadence fluctuation + AR(1) micro noise.
      const jitterAmp = speedJitterPct / 100.0;
      const wave = 0.50 * Math.sin(phaseA) + 0.30 * Math.sin(phaseB) + 0.20 * microNoise;
      factor *= 1.0 + jitterAmp * wave;

      return Math.max(0.32, factor);
    }

    function synthesizeOnce(cruiseSpeedScale) {
      const baseSpeedMps = (1000.0 / paceSecPerKm) * cruiseSpeedScale;
      const rng = mulberry32(opts.seed);
      const startMs = Date.parse(opts.startTimeIso) || Date.now();

      // Seeded run-level personality parameters so different seeds look genuinely distinct.
      const fatigueSlope = 0.025 + rng() * 0.035; // 2.5% - 6.0% mid-run fade
      const kickBoost = 0.04 + rng() * 0.05; // 4% - 9% final kick
      let phaseA = rng() * Math.PI * 2;
      let phaseB = rng() * Math.PI * 2;
      const freqA = 0.11 + rng() * 0.06; // ~35-55s period
      const freqB = 0.045 + rng() * 0.03; // ~90-140s period

      // Track-lap lane variation: slightly different lane bias each ~400m after passing checkpoints
      const laneBiases = [
        (rng() * 2 - 1) * 0.65,
        (rng() * 2 - 1) * 0.95,
        (rng() * 2 - 1) * 0.95,
        (rng() * 2 - 1) * 0.95,
      ];

      const points = [];
      let cumM = 0;
      let stepIdx = 0;
      let latOffset = 0;
      let latTarget = 0;
      let microNoise = 0;
      let prevWgs = null;

      const maxPoints = 20000;
      while (stepIdx < maxPoints) {
        const sample = sampleOnPass(cumM);
        const cpInfo = minDistToCheckpointM(sample.lat, sample.lon);

        // Smooth AR(1) lateral GPS wander + subtle lap-to-lap lane shift, tapered to 0 near checkpoints.
        const taper = cpInfo.distM < 12.0 ? cpInfo.distM / 12.0 : 1.0;
        if (stepIdx % 6 === 0) {
          const lapBucket = Math.min(laneBiases.length - 1, Math.floor(cumM / 390.0));
          const lapBias = humanProfile ? laneBiases[lapBucket] : 0;
          latTarget = lapBias + (rng() * 2 - 1) * lateralJitterMeters;
        }
        latOffset = latOffset * 0.80 + latTarget * 0.20;
        const appliedLateral = stepIdx === 0 ? 0 : Math.max(-2.2, Math.min(2.2, latOffset)) * taper;

        let wgsPt = offsetPerpendicular(sample.lat, sample.lon, sample.dLat, sample.dLon, appliedLateral);

        // Enforce hard step ceiling (< maxStepMeters) relative to previous emitted point.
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
        const outCoord = convertCoord(wgsPt.lat, wgsPt.lon, 'wgs84', opts.outputCrs);
        const tsMs = startMs + stepIdx * intervalSec * 1000;

        points.push({
          lat: Number(outCoord.lat.toFixed(7)),
          lon: Number(outCoord.lon.toFixed(7)),
          timestampMs: tsMs,
          timeIso: new Date(tsMs).toISOString(),
          speedMps: Number((stepIdx === 0 ? baseSpeedMps * 0.78 : stepM / intervalSec).toFixed(3)),
          stepMeters: Number(stepM.toFixed(3)),
          cumMeters: Number(cumM.toFixed(2)),
          nearCheckpoint: cpInfo.distM <= 8.0 ? cpInfo.checkpoint : null,
        });

        prevWgs = wgsPt;
        if (cumM >= effectiveTargetM) {
          break;
        }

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

      const totalRealM = points.reduce(function (acc, p) {
        return acc + p.stepMeters;
      }, 0);
      const totalDurationSec =
        points.length > 1 ? Math.round((points[points.length - 1].timestampMs - points[0].timestampMs) / 1000) : 0;
      const avgPaceSecPerKm = totalRealM > 0 ? totalDurationSec / (totalRealM / 1000.0) : paceSecPerKm;
      return { points, totalRealM, totalDurationSec, avgPaceSecPerKm };
    }

    // Calibrate cruise speed scale (up to 3 quick iterations) so final average pace hits target pace
    // even after warmup, corner slowdowns, and 4 checkpoint slowdowns.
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

    let minSpeedMps = Infinity;
    let maxSpeedMps = 0;
    for (let i = 1; i < points.length; i++) {
      if (points[i].speedMps < minSpeedMps) minSpeedMps = points[i].speedMps;
      if (points[i].speedMps > maxSpeedMps) maxSpeedMps = points[i].speedMps;
    }
    if (!Number.isFinite(minSpeedMps)) minSpeedMps = 0;

    const checkpointsOut = checkpointsWgs.map(function (cp) {
      const c = convertCoord(cp.lat, cp.lon, 'wgs84', opts.outputCrs);
      return {
        checkpoint: cp.checkpoint,
        name: cp.name,
        lat: Number(c.lat.toFixed(7)),
        lon: Number(c.lon.toFixed(7)),
      };
    });

    return {
      points,
      checkpoints: checkpointsOut,
      splits,
      summary: {
        pointCount: points.length,
        passLengthMeters: Number(passLenM.toFixed(2)),
        totalMeters: Number(run.totalRealM.toFixed(2)),
        totalKm: Number((run.totalRealM / 1000.0).toFixed(4)),
        durationSec: run.totalDurationSec,
        avgPaceSecPerKm: Number(run.avgPaceSecPerKm.toFixed(1)),
        minSpeedMps: Number(minSpeedMps.toFixed(2)),
        maxSpeedMps: Number(maxSpeedMps.toFixed(2)),
        maxStepMeters: sim.maxStepMeters,
        appCountedKm: sim.countedKm,
        appDroppedOver7m: sim.zeroedOver7mCount,
        appRejectedSteps: sim.rejectedTimeOrRangeCount,
        humanProfile: humanProfile,
        seed: opts.seed,
        inputCrs: opts.inputCrs,
        outputCrs: opts.outputCrs,
        intervalSec: intervalSec,
      },
    };
  }

  function escapeXml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function toGpx11(trackResult, meta) {
    const name = (meta && meta.name) || 'Campus Run Route';
    const desc =
      (meta && meta.desc) ||
      'Generated by Route Editor (' +
        trackResult.summary.outputCrs.toUpperCase() +
        ', pace ' +
        formatPace(trackResult.summary.avgPaceSecPerKm) +
        '/km)';
    const lines = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<gpx version="1.1" creator="EPHS-RouteEditor" xmlns="http://www.topografix.com/GPX/1/1">',
      '  <metadata>',
      '    <name>' + escapeXml(name) + '</name>',
      '    <desc>' + escapeXml(desc) + '</desc>',
      '    <time>' + escapeXml(trackResult.points[0] ? trackResult.points[0].timeIso : new Date().toISOString()) + '</time>',
      '  </metadata>',
    ];

    for (let i = 0; i < trackResult.checkpoints.length; i++) {
      const cp = trackResult.checkpoints[i];
      lines.push(
        '  <wpt lat="' + cp.lat.toFixed(7) + '" lon="' + cp.lon.toFixed(7) + '">',
        '    <name>' + escapeXml(cp.name || 'CP-' + cp.checkpoint) + '</name>',
        '  </wpt>'
      );
    }

    lines.push('  <trk>', '    <name>' + escapeXml(name) + '</name>', '    <trkseg>');
    for (let i = 0; i < trackResult.points.length; i++) {
      const p = trackResult.points[i];
      lines.push(
        '      <trkpt lat="' + p.lat.toFixed(7) + '" lon="' + p.lon.toFixed(7) + '">',
        '        <time>' + p.timeIso + '</time>',
        '      </trkpt>'
      );
    }
    lines.push('    </trkseg>', '  </trk>', '</gpx>');
    return lines.join('\n') + '\n';
  }

  function toJsonPayload(trackResult, meta) {
    return JSON.stringify(
      {
        meta: Object.assign({ name: 'Campus Run Route' }, meta || {}),
        summary: trackResult.summary,
        splits: trackResult.splits || [],
        checkpoints: trackResult.checkpoints,
        points: trackResult.points.map(function (p) {
          return {
            latitude: p.lat,
            longitude: p.lon,
            timestamp: p.timestampMs,
            time: p.timeIso,
            speed: p.speedMps,
            nearCheckpoint: p.nearCheckpoint,
          };
        }),
      },
      null,
      2
    );
  }

  function parseGpx(xmlText) {
    const waypoints = [];
    const regex =
      /<(?:trkpt|rtept)\b[^>]*\blat="([^"]+)"[^>]*\blon="([^"]+)"[^>]*>|<(?:trkpt|rtept)\b[^>]*\blon="([^"]+)"[^>]*\blat="([^"]+)"[^>]*>/gi;
    let m;
    while ((m = regex.exec(xmlText)) !== null) {
      const lat = Number(m[1] !== undefined ? m[1] : m[4]);
      const lon = Number(m[2] !== undefined ? m[2] : m[3]);
      if (Number.isFinite(lat) && Number.isFinite(lon)) {
        waypoints.push({ lat, lon, checkpoint: null });
      }
    }
    return waypoints;
  }

  function formatPace(secPerKm) {
    const s = Math.max(0, Math.round(secPerKm));
    const min = Math.floor(s / 60);
    const rem = s % 60;
    return min + "'" + (rem < 10 ? '0' + rem : String(rem)) + '"';
  }

  return {
    wgs84ToGcj02,
    gcj02ToWgs84,
    convertCoord,
    haversineKm,
    haversineMeters,
    appDdistanceKm,
    appCheckDistanceMeters,
    simulateAppMileage,
    polylineLengthMeters,
    generateTrack,
    toGpx11,
    toJsonPayload,
    parseGpx,
    formatPace,
  };
});
