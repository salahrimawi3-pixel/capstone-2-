// All times are seconds or epoch milliseconds. No Google requests are made here.
const nonnegative = value => Number.isFinite(value) && value >= 0 ? value : null;
const timestamp = value => Number.isFinite(value) && value > 0 ? value : null;
const duration = minutes => nonnegative(minutes) == null ? null : minutes * 60;
const parsedTime = value => typeof value === 'string' ? timestamp(Date.parse(value)) : null;

export function remainingStudents(trip) {
  if (!trip?.route || trip.status === 'done') return [];
  const picked = new Set(trip.pickedUpIds ?? []);
  const absent = new Set(trip.absentIds ?? []);
  return (trip.route.remainingOrder ?? trip.route.order ?? []).filter(stop => !picked.has(stop.id) && !absent.has(stop.id));
}

export function pickupCounts(trip) {
  const ids = new Set((trip?.stops ?? trip?.originalRoute?.order ?? trip?.route?.order ?? []).map(stop => stop.id));
  return { total: ids.size, picked: [...new Set(trip?.pickedUpIds ?? [])].filter(id => ids.has(id)).length };
}

export function buildTripOverview(trip, { navigation = {}, gps = {}, trafficCheck, now = Date.now() } = {}) {
  const route = trip.route, timing = trip.timing ?? {};
  const pending = remainingStudents(trip);
  const counts = pickupCounts(trip);
  const plannedSeconds = duration(route.optimized?.minutes);
  const started = timestamp(timing.startedAtMs);
  const finished = timestamp(timing.finishedAtMs);
  const elapsedSeconds = started == null ? null
    : Math.max(0, ((trip.status === 'done' ? finished ?? started : now) - started) / 1000);

  if (trip.status === 'done') {
    return { pending: [], ...counts, elapsedSeconds: finished && started ? elapsedSeconds : null,
      remainingSeconds: 0, totalExpectedSeconds: finished && started ? elapsedSeconds : null,
      arrivalAtMs: finished, source: 'completed', pickupEstimates: [] };
  }
  if (trip.status !== 'active') {
    return { pending, ...counts, elapsedSeconds: null, remainingSeconds: plannedSeconds,
      totalExpectedSeconds: plannedSeconds, arrivalAtMs: null, source: 'planned',
      pickupEstimates: pending.map(student => {
        const index = route.order.findIndex(stop => stop.id === student.id);
        return { id: student.id, seconds: duration(route.optimized?.arrivalMinutes?.[index]), atMs: null };
      }) };
  }

  const { leg, shape, progress, key } = navigation;
  const firstIndex = route.order.findIndex(stop => stop.id === pending[0]?.id);
  const matrixFirst = pending.length ? duration(route.optimized?.arrivalMinutes?.[firstIndex]) : plannedSeconds;
  const googleFirst = nonnegative(leg?.durationSeconds) ?? matrixFirst;
  const legDelta = googleFirst != null && matrixFirst != null ? googleFirst - matrixFirst : 0;
  const traveledFraction = shape?.totalMeters > 0
    ? Math.min(1, Math.max(0, (progress?.meters ?? 0) / shape.totalMeters)) : 0;
  const consumed = (googleFirst ?? 0) * traveledFraction;
  const matched = gps.status === 'active' && progress?.state === 'matched' &&
    Number.isFinite(gps.location?.timestamp) && now - gps.location.timestamp <= 30_000;
  const routeTime = parsedTime(leg?.calculatedAt) ?? timestamp(timing.routeCalculatedAtMs);
  const planAsOf = matched ? gps.location.timestamp : timestamp(progress?.fix?.timestamp) ?? routeTime;
  const planRemaining = plannedSeconds == null ? null : Math.max(0, plannedSeconds + legDelta - consumed);

  let remainingSeconds = planRemaining;
  let asOf = planAsOf;
  let source = matched ? 'gps' : 'plan';
  // A successful existing traffic monitor probe covers the whole current
  // order. Never reuse a pre-reroute result for the new route version.
  const checkTime = parsedTime(trafficCheck?.checkedAt);
  const probeSeconds = nonnegative(trafficCheck?.durationSeconds);
  if (['checked', 'delay_detected', 'reroute_failed'].includes(trafficCheck?.status) &&
      trafficCheck.tripId === trip.id && trafficCheck.routeVersion === route.version &&
      checkTime != null && probeSeconds != null && (routeTime == null || checkTime >= routeTime)) {
    remainingSeconds = probeSeconds;
    asOf = checkTime;
    source = 'traffic';
    if (matched && trafficCheck.progressAnchor?.key === key && shape?.totalMeters > 0 &&
        Number.isFinite(trafficCheck.progressAnchor.meters) && googleFirst != null) {
      const delta = Math.max(0, (progress.meters - trafficCheck.progressAnchor.meters) / shape.totalMeters);
      remainingSeconds = Math.max(0, probeSeconds - googleFirst * Math.min(1, delta));
      asOf = Math.max(checkTime, gps.location.timestamp);
      source = 'traffic+gps';
    }
  }
  // Do not invent a new future arrival time from a stale remaining-duration
  // estimate. Keep it explicitly tied to the time of the actual calculation.
  const arrival = asOf == null || remainingSeconds == null ? null : asOf + remainingSeconds * 1000;
  const outdated = arrival != null && arrival < now - 60_000;
  const arrivalAtMs = outdated ? null : arrival;
  const totalExpectedSeconds = started != null && arrivalAtMs != null
    ? Math.max(0, (arrivalAtMs - started) / 1000) : null;
  const pickupEstimates = pending.map(student => {
    const index = route.order.findIndex(stop => stop.id === student.id);
    const offset = duration(route.optimized?.arrivalMinutes?.[index]);
    const seconds = offset == null ? null : Math.max(0, offset + legDelta - consumed);
    const at = seconds != null && planAsOf != null ? planAsOf + seconds * 1000 : null;
    return { id: student.id, seconds, atMs: at != null && at >= now - 60_000 ? at : null };
  });
  return { pending, ...counts, elapsedSeconds, remainingSeconds, totalExpectedSeconds, arrivalAtMs,
    source, outdated, asOf, pickupEstimates };
}
