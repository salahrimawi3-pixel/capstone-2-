import { useEffect, useMemo, useState } from 'react';
import { isFreshLocation, nextRoadLeg } from './liveNavigation.js';
import { buildNavigationShape, decodeRoadPolyline, matchNavigationProgress } from './navigationProgress.js';
import { remainingStudents } from './tripOverview.js';

// One progress tracker for the entire driver trip. Switching between the
// overview and navigation does not reset the GPS progress or reroute.
export function useTripNavigation(trip, gps) {
  const [entry, setEntry] = useState(null);
  const route = trip?.route;
  const active = Boolean(route && trip.status === 'active');
  const next = active ? remainingStudents(trip)[0] : null;
  const leg = active ? nextRoadLeg(route, next?.id) : null;
  const encoded = leg?.encodedPolyline;
  const intervals = leg?.trafficSnapshot?.intervals;
  const key = active ? JSON.stringify([trip.id, route.id, route.version, next?.id ?? null, encoded]) : null;
  const shape = useMemo(() => encoded ? buildNavigationShape(decodeRoadPolyline(encoded), intervals) : null, [encoded, intervals]);
  const progress = entry?.key === key ? entry?.progress : null;
  useEffect(() => {
    if (!active) { setEntry(null); return; }
    if (!shape || gps.status !== 'active' || !isFreshLocation(gps.location)) return;
    setEntry(previous => ({
      key,
      observedFixTimestamp: gps.location.timestamp,
      progress: matchNavigationProgress(shape, gps.location, previous?.key === key ? previous.progress : null, leg?.calculatedAt),
    }));
  }, [active, shape, key, gps.status, gps.location, leg?.calculatedAt]);
  return { leg, key, shape, progress, observedFixTimestamp: entry?.key === key ? entry.observedFixTimestamp : null };
}
