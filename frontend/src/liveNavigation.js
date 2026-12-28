// Device GPS fixes remain in the browser. Only existing route actions and
// periodic traffic checks send a position to the server.
export const maxLiveAgeMs = 30_000;

export function isFreshLocation(location, now = Date.now()) {
  return Boolean(location && Number.isFinite(location.lat) && location.lat >= 29 && location.lat <= 33.5 &&
    Number.isFinite(location.lng) && location.lng >= 34.8 && location.lng <= 39.4 &&
    Number.isFinite(location.accuracy) && location.accuracy >= 0 && location.accuracy <= 200 &&
    Number.isFinite(location.timestamp) && location.timestamp <= now + 15_000 &&
    now - location.timestamp <= maxLiveAgeMs);
}

// The same fresh 100 m fix is required before either live trip mode starts.
export function isPreciseLocation(location, now = Date.now()) {
  return isFreshLocation(location, now) && location.accuracy <= 100;
}

export function remainingStudents(route, pickedUpIds) {
  return (route.remainingOrder ?? route.order).filter(stop => !pickedUpIds.includes(stop.id));
}

export function nextPickup(route, pickedUpIds) {
  return remainingStudents(route,pickedUpIds)[0];
}

export function nextRoadLeg(route, targetId) {
  const leg = route.nextLeg;
  return leg?.encodedPolyline && leg.targetId === (targetId == null ? null : String(targetId)) ? leg : null;
}

export function watchDriverLocation(geolocation, onFix, onStatus) {
  if (!geolocation) {
    onStatus('unavailable');
    return () => {};
  }
  let active = true;
  let watchId;
  onStatus('waiting');
  try {
    watchId = geolocation.watchPosition(({ coords, timestamp }) => {
      if (!active) return;
      const fix = { lat: coords.latitude, lng: coords.longitude, accuracy: coords.accuracy, timestamp,
        heading: Number.isFinite(coords.heading) ? coords.heading : null,
        speed: Number.isFinite(coords.speed) ? coords.speed : null };
      if (isFreshLocation(fix)) {
        onFix(fix);
        onStatus('active');
      } else onStatus('inaccurate');
    }, () => {
      if (active) onStatus('unavailable');
    }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 });
  } catch {
    onStatus('unavailable');
  }
  return () => {
    active = false;
    if (watchId != null) geolocation.clearWatch(watchId);
  };
}

// An in-app refresh can reuse the temporary first-leg data only if the server
// confirms the same trip, route version, polyline and next destination.
export function retainNavigationSnapshot(previous, updated) {
  const oldTrip = previous?.trip, newTrip = updated?.trip;
  const oldRoute = oldTrip?.route, newRoute = newTrip?.route;
  if (!oldRoute?.nextLeg || !newRoute || newRoute.nextLeg ||
      newTrip.status !== 'active' || oldTrip.id !== newTrip.id ||
      oldRoute.version == null || oldRoute.version !== newRoute.version ||
      !oldRoute.encodedPolyline || oldRoute.encodedPolyline !== newRoute.encodedPolyline) return updated;
  const targetId = nextPickup(newRoute, newTrip.pickedUpIds ?? [])?.id ?? null;
  if (!nextRoadLeg(oldRoute, targetId)) return updated;
  return { ...updated, trip: { ...newTrip, route: { ...newRoute,
    nextLeg: oldRoute.nextLeg, trafficSnapshot: oldRoute.trafficSnapshot } } };
}
