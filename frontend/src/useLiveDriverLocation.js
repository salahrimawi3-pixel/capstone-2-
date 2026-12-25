import { useEffect, useRef, useState } from 'react';
import { isFreshLocation, watchDriverLocation } from './liveNavigation.js';

export function useLiveDriverLocation(tripId, active) {
  const latest = useRef(null);
  const [location, setLocation] = useState(null);
  const [status, setStatus] = useState('waiting');

  useEffect(() => {
    latest.current = null;
    setLocation(null);
    setStatus('waiting');
    if (!active) return;
    let stop = () => {};
    const onVisibility = () => {
      stop();
      if (document.hidden) {
        setStatus('paused');
        return;
      }
      stop = watchDriverLocation(navigator.geolocation, fix => {
        latest.current = fix;
        setLocation(fix);
      }, setStatus);
    };
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    const timer = setInterval(() => {
      if (latest.current && !isFreshLocation(latest.current)) {
        setStatus(value => value === 'active' ? 'stale' : value);
      }
    }, 5000);
    return () => {
      stop();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [tripId, active]);

  return { location: active ? location : null, status, latest };
}
