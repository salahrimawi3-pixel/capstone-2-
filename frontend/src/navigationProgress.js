import { routeTrafficSegments, trafficColors } from './trafficPolyline.js';

const metersPerDegree = 111195;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const distance = (a, b) => Math.hypot(
  (a.lat - b.lat) * metersPerDegree,
  (a.lng - b.lng) * metersPerDegree * Math.cos((a.lat + b.lat) * Math.PI / 360),
);

// Google Routes returns a standard encoded polyline (precision 5).
// Decode locally so each GPS update needs neither a map call nor a routing call.
export function decodeRoadPolyline(encoded) {
  if (typeof encoded !== 'string') return [];
  const points = [];
  let i = 0, lat = 0, lng = 0;
  function read() {
    let value = 0, shift = 0, chunk;
    do {
      if (i >= encoded.length || shift > 30) throw new Error('Invalid polyline');
      chunk = encoded.charCodeAt(i++) - 63;
      if (chunk < 0 || chunk > 63) throw new Error('Invalid polyline');
      value += (chunk & 31) * 2 ** shift;
      shift += 5;
    } while (chunk >= 32);
    return value % 2 ? -(value + 1) / 2 : value / 2;
  }
  try {
    while (i < encoded.length) {
      lat += read(); lng += read();
      const point = { lat: lat / 1e5, lng: lng / 1e5 };
      if (Math.abs(point.lat) > 90 || Math.abs(point.lng) > 180) return [];
      points.push(point);
    }
  } catch { return []; }
  return points;
}

export function buildNavigationShape(points, intervals) {
  if (points.length < 2) return null;
  const cumulative = [0];
  for (let i = 1; i < points.length; i++) cumulative.push(cumulative[i - 1] + distance(points[i - 1], points[i]));
  const totalMeters = cumulative.at(-1);
  if (!Number.isFinite(totalMeters) || totalMeters <= 0) return null;
  // Generate traffic stretches over original point indices, not the trimmed path.
  // This preserves the correct colors after hiding completed parts of the road.
  const colored = routeTrafficSegments(points.map((_, i) => i), intervals);
  const stretches = colored.length
    ? colored.map(({ path, color }) => ({ start: path[0], end: path.at(-1), color }))
    : [{ start: 0, end: points.length - 1, color: trafficColors.NORMAL }];
  return { points, cumulative, totalMeters, stretches, hasTraffic: colored.length > 0 };
}

function interpolate(a, b, fraction) {
  return { lat: a.lat + (b.lat - a.lat) * fraction, lng: a.lng + (b.lng - a.lng) * fraction };
}

function project(fix, a, b) {
  const longitudeScale = metersPerDegree * Math.cos(fix.lat * Math.PI / 180);
  const ax = (a.lng - fix.lng) * longitudeScale, ay = (a.lat - fix.lat) * metersPerDegree;
  const bx = (b.lng - fix.lng) * longitudeScale, by = (b.lat - fix.lat) * metersPerDegree;
  const dx = bx - ax, dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  const fraction = lengthSquared ? clamp(-(ax * dx + ay * dy) / lengthSquared, 0, 1) : 0;
  return { fraction, gap: Math.hypot(ax + dx * fraction, ay + dy * fraction) };
}

// Conservative, local map matching. Reject inaccurate fixes, large jumps and
// backward travel rather than pretend the bus has driven a different road.
export function matchNavigationProgress(shape, fix, previous, calculatedAt) {
  const hold = state => ({ state, meters: previous?.meters ?? 0, fix: previous?.fix ?? null });
  if (!shape || !fix) return hold('waiting');
  if (!Number.isFinite(fix.accuracy) || fix.accuracy > 60 || fix.accuracy < 0) return hold('inaccurate');
  if (previous?.fix && fix.timestamp <= previous.fix.timestamp) return hold('matched');
  const tolerance = clamp(fix.accuracy * 1.4 + 12, 25, 65);
  const old = previous?.meters ?? 0;
  const since = previous?.fix ? (fix.timestamp - previous.fix.timestamp) / 1000 :
    (fix.timestamp - Date.parse(calculatedAt)) / 1000;
  // Allow normal motion with margin, but prevent snapping onto a much later
  // crossing or parallel loop of the same route. A long GPS outage may require
  // manual regeneration rather than guessing where the driver travelled.
  const forwardLimit = old + Math.max(90, Math.min(1200, Math.max(0, Number.isFinite(since) ? since : 0) * 38 + tolerance * 2));
  const backwardLimit = Math.max(0, old - Math.max(35, tolerance));
  const candidates = [];
  for (let i = 0; i < shape.points.length - 1; i++) {
    const projected = project(fix, shape.points[i], shape.points[i + 1]);
    const meters = shape.cumulative[i] + (shape.cumulative[i + 1] - shape.cumulative[i]) * projected.fraction;
    if (projected.gap <= tolerance && meters >= backwardLimit && meters <= forwardLimit) {
      candidates.push({ meters, gap: projected.gap });
    }
  }
  if (!candidates.length) return hold('off-route');
  // Prefer an earlier nearby candidate at an intersection rather than skipping
  // a long section because GPS is a few meters closer to a later leg.
  const closest = Math.min(...candidates.map(candidate => candidate.gap));
  const plausible = candidates.filter(candidate => candidate.gap <= closest + Math.min(12, fix.accuracy / 2));
  const best = plausible.reduce((a, b) => a.meters < b.meters ? a : b);
  if (old - best.meters > 25) return hold('off-route');
  const advance = best.meters - old;
  const reachedEnd = shape.totalMeters - best.meters <= 7 && distance(fix, shape.points.at(-1)) <= 15 && fix.accuracy <= 25;
  const meters = reachedEnd ? shape.totalMeters : advance > Math.max(2, fix.accuracy / 3) ? best.meters : old;
  // A stationary/jittering GPS must not consume road just because time passes.
  return { state: 'matched', meters: clamp(meters, 0, shape.totalMeters), fix: meters > old || !previous?.fix ? fix : previous.fix };
}

// Clip each traffic-colored stretch at the projected progress point.
// The first visible point is interpolated inside its original road segment.
export function remainingRoadPaths(shape, traveledMeters) {
  if (!shape) return [];
  const progress = clamp(Number.isFinite(traveledMeters) ? traveledMeters : 0, 0, shape.totalMeters);
  return shape.stretches.map(({ start, end, color }) => {
    const endMeters = shape.cumulative[end];
    if (progress >= endMeters) return { color, path: [] };
    if (progress <= shape.cumulative[start]) return { color, path: shape.points.slice(start, end + 1) };
    let i = start;
    while (i < end && shape.cumulative[i + 1] <= progress) i++;
    const length = shape.cumulative[i + 1] - shape.cumulative[i];
    const fraction = length > 0 ? (progress - shape.cumulative[i]) / length : 0;
    return { color, path: [interpolate(shape.points[i], shape.points[i + 1], fraction), ...shape.points.slice(i + 1, end + 1)] };
  });
}

// Use the traffic-aware Google leg duration, adjusted by the remaining road
// fraction. This is an estimate, not a fresh Google ETA request at every fix.
export function remainingLegEstimate(leg, shape, traveledMeters = 0) {
  const fraction = shape ? clamp(1 - traveledMeters / shape.totalMeters, 0, 1) : 1;
  const durationSeconds = Number.isFinite(leg?.durationSeconds) && leg.durationSeconds >= 0 ? leg.durationSeconds * fraction : null;
  const distanceMeters = Number.isFinite(leg?.distanceMeters) && leg.distanceMeters >= 0 ? leg.distanceMeters * fraction : null;
  return { durationSeconds, distanceMeters };
}
