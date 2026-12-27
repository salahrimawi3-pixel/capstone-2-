// Local-only GPS assistance. No map or routing calls here.
const scale = 111195;
export const NAVIGATION_REROUTE_COOLDOWN_MS = 20_000;
export const MAX_NAVIGATION_REROUTES = 20;
export const NAVIGATION_GPS_ACCURACY_M = 45;
export const gpsDistance = (a, b) => Math.hypot((a.lat - b.lat) * scale,
  (a.lng - b.lng) * scale * Math.cos((a.lat + b.lat) * Math.PI / 360));
const normalize = value => (value % 360 + 360) % 360;
export function motionHeading(fix, previous, heading = null) {
  if (!fix || !Number.isFinite(fix.accuracy) || fix.accuracy > 40 || fix.accuracy < 0) return heading;
  if (Number.isFinite(fix.heading) && fix.speed >= 2) return normalize(fix.heading);
  if (!previous || previous.accuracy > 40 || fix.timestamp <= previous.timestamp || fix.timestamp - previous.timestamp > 30000) return heading;
  const moved = gpsDistance(fix, previous);
  const seconds = (fix.timestamp - previous.timestamp) / 1000;
  if (moved < Math.max(12, fix.accuracy + previous.accuracy) || moved / seconds > 45) return heading;
  return normalize(Math.atan2((fix.lng - previous.lng) * Math.cos(fix.lat * Math.PI / 180),
    fix.lat - previous.lat) * 180 / Math.PI);
}

// Find actual geometric separation from ALL portions of the current leg.
// A rejected jump or crossing alone must never cause a paid reroute.
export function roadGap(shape, fix) {
  if (!shape?.points || !fix) return 0;
  const lon = scale * Math.cos(fix.lat * Math.PI / 180);
  let gap = Infinity;
  for (let i = 1; i < shape.points.length; i++) {
    const a = shape.points[i - 1], b = shape.points[i];
    const ax = (a.lng - fix.lng) * lon, ay = (a.lat - fix.lat) * scale;
    const dx = (b.lng - a.lng) * lon, dy = (b.lat - a.lat) * scale;
    const length = dx * dx + dy * dy;
    const t = length ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / length)) : 0;
    gap = Math.min(gap, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return gap;
}

// Three fresh observations with sustained separation and movement. With
// good GPS we can detect in ~5–8 s; weaker GPS needs more separation and time.
export function deviationEvidence(previous, shape, fix, now = Date.now()) {
  if (!fix || !shape || !Number.isFinite(fix.timestamp) || now - fix.timestamp > 20000 ||
      fix.timestamp > now + 15000 || !Number.isFinite(fix.accuracy) || fix.accuracy < 0 || fix.accuracy > NAVIGATION_GPS_ACCURACY_M ||
      roadGap(shape, fix) <= Math.max(25, fix.accuracy * 1.5 + 8)) return null;
  if (previous && fix.timestamp <= previous.last.timestamp) return previous;
  const duration = previous ? (fix.timestamp - previous.last.timestamp) / 1000 : 0;
  const moved = previous ? gpsDistance(previous.last, fix) : 0;
  if (!previous || duration > 30 || moved > duration * 45 + 25) {
    return { first: fix, last: fix, count: 1, ready: false };
  }
  const count = previous.count + 1;
  return { first: previous.first, last: fix, count,
    ready: count >= 3 && fix.timestamp - previous.first.timestamp >= (Math.max(previous.first.accuracy,fix.accuracy)<=25?5000:9000) &&
      gpsDistance(previous.first, fix) >= Math.max(20, previous.first.accuracy + fix.accuracy) };
}

// Step distances are returned by the same Google route request. Scale the
// local geometric progress to Google's measured distances; guidance is an estimate.
export function nextInstruction(leg, shape, progress, liveStatus) {
  if (liveStatus !== 'active' || progress?.state !== 'matched' || !shape || !leg?.steps?.length) return null;
  const steps = leg.steps;
  if (steps.some(step => !Number.isFinite(step.distanceMeters) || step.distanceMeters < 0)) return null;
  const total = steps.reduce((sum, step) => sum + step.distanceMeters, 0);
  if (total <= 0) return null;
  const traveled = Math.min(total, Math.max(0, progress.meters / shape.totalMeters * total));
  let end = 0;
  for (let i = 0; i < steps.length; i++) {
    end += steps[i].distanceMeters;
    if (traveled < end || i === steps.length - 1) {
      const upcoming = steps[i + 1];
      const selected = upcoming?.instructions ? upcoming : steps[i];
      if (!selected.instructions) return null;
      return { instructions: selected.instructions, maneuver: selected.maneuver,
        distanceMeters: upcoming?.instructions ? Math.max(0, end - traveled) : null,
        current: upcoming?.instructions ? steps[i].instructions : null };
    }
  }
  return null;
}
