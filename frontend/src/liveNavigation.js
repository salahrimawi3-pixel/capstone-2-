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

export function nextPickup(route, pickedUpIds) {
  return (route.remainingOrder ?? route.order).find(stop => !pickedUpIds.includes(stop.id));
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
      const fix = { lat: coords.latitude, lng: coords.longitude, accuracy: coords.accuracy, timestamp };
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
