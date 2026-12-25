import { useEffect, useRef } from 'react';
import { api, isDemo } from './api.js';
import { isFreshLocation } from './liveNavigation.js';

// Reuse the existing browser GPS watcher. No Google routing requests, no
// background tracking, no publishing outside an active trip.
export function useFleetPublisher(tripId, active, gps) {
  const latest = useRef(gps);
  latest.current = gps;
  useEffect(() => {
    if (isDemo || !active || !tripId) return;
    let stopped = false;
    let timer;
    let lastSent = 0;
    async function tick() {
      try {
        if (stopped || document.hidden) return;
        const { status, location } = latest.current;
        if (status !== 'active' || !isFreshLocation(location) || location.accuracy > 100 ||
            location.timestamp <= lastSent) return;
        const result = await api.publishLocation(tripId, {
          lat: location.lat, lng: location.lng, accuracy: location.accuracy, timestamp: location.timestamp,
        });
        if (result.status === 'accepted' || result.status === 'throttled') lastSent = location.timestamp;
      } catch { /* Failed tracking does not interrupt driver navigation. */ }
      finally { if (!stopped) timer = setTimeout(tick, 15000); }
    }
    timer = setTimeout(tick, 1000);
    return () => { stopped = true; clearTimeout(timer); };
  }, [tripId, active]);
}
