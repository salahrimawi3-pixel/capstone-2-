import { useEffect, useRef, useState } from 'react';
import { SCHOOL } from './data.js';
import { PickupMap } from './PickupMap.jsx';
import { RouteMap } from './RouteMap.jsx';
import { routeTrafficSegments, trafficColors } from './trafficPolyline.js';
import { remainingLegEstimate, remainingRoadPaths } from './navigationProgress.js';

const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY?.trim();
const mapId = import.meta.env.VITE_GOOGLE_MAPS_MAP_ID?.trim() || 'DEMO_MAP_ID';
const authFailureEvent = 'smartroute:maps-auth-failure';
let libraries;
let authFailed = false;

function loadLibraries() {
  libraries ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const previousAuthFailure = window.gm_authFailure;
    const callback = 'smartRouteGoogleMapsReady';
    const fail = () => {
      delete window[callback];
      script.remove();
      reject(new Error('Google Maps could not load.'));
    };
    window.gm_authFailure = () => {
      authFailed = true;
      window.dispatchEvent(new Event(authFailureEvent));
      fail();
      previousAuthFailure?.();
    };
    window[callback] = async () => {
      delete window[callback];
      try {
        const maps = window.google.maps;
        resolve(
          await Promise.all([
            maps.importLibrary('maps'),
            maps.importLibrary('marker'),
            maps.importLibrary('core'),
            maps.importLibrary('geometry'),
          ]),
        );
      } catch (error) {
        reject(error);
      }
    };
    const params = new URLSearchParams({ key: apiKey, loading: 'async', callback, v: 'quarterly' });
    script.src = `https://maps.googleapis.com/maps/api/js?${params}`;
    script.async = true;
    script.onerror = fail;
    document.head.append(script);
  });
  return libraries;
}

function point({ lat, lng }) {
  return { lat, lng };
}

function NavigationEstimate({ leg, shape, progress, liveStatus, liveLocation }) {
  const matched = liveStatus === 'active' && progress?.state === 'matched';
  const offRoute = progress?.state === 'off-route';
  const estimate = remainingLegEstimate(leg, shape, progress?.meters ?? 0);
  const seconds = offRoute ? null : estimate.durationSeconds;
  const meters = offRoute ? null : estimate.distanceMeters;
  const baseTime = matched ? liveLocation?.timestamp : progress?.fix?.timestamp ?? Date.parse(leg?.calculatedAt);
  const arrival = Number.isFinite(baseTime) && seconds != null
    ? new Date(baseTime + seconds * 1000).toLocaleTimeString('en-JO', { timeZone: 'Asia/Amman', hour: '2-digit', minute: '2-digit' })
    : '—';
  const minutes = seconds == null ? '—' : seconds > 0 && seconds < 60 ? '<1' : Math.ceil(seconds / 60);
  const distanceText = meters == null ? '—' : meters < 1000 ? String(Math.round(meters / 10) * 10) : (meters / 1000).toFixed(1);
  const guidance = !shape ? 'Road segment unavailable. Regenerate the route while safely parked.'
    : offRoute ? 'You may be off the planned road. Regenerate when safely parked; progress is paused.'
    : liveStatus === 'active' && progress?.state === 'inaccurate' ? 'GPS accuracy is too low for road matching. Last estimate shown.'
    : matched ? 'Estimated from the last traffic-aware route and your GPS progress.'
    : 'Last calculated estimate. Waiting for accurate GPS.';
  return (
    <div className="navigation-estimate">
      <div className="navigation-estimate-grid">
        <div className="navigation-eta">
          <span className="mu">To next stop</span>
          <strong>{minutes}<small>{seconds != null ? ' min' : ''}</small></strong>
        </div>
        <div>
          <span className="mu">Remaining</span>
          <strong>{distanceText}<small>{meters != null ? (meters < 1000 ? ' m' : ' km') : ''}</small></strong>
        </div>
        <div>
          <span className="mu">ETA</span>
          <strong className="navigation-arrival">{arrival}</strong>
        </div>
      </div>
      <p className={offRoute ? 'navigation-warning' : 'mu map-legend'} role="status">{guidance}</p>
    </div>
  );
}

function GoogleRouteMap({ route, focusedId, navigation = false, nextTarget, liveLocation, liveStatus, navigationData, visible = true }) {
  const host = useRef(null);
  const mapRef = useRef(null);
  const liveMarkerRef = useRef(null);
  const navigationLines = useRef([]);
  const followRef = useRef(true);
  const hasCenteredRef = useRef(false);
  const lastCameraFix = useRef(null);
  const [following, setFollowing] = useState(true);
  const visibleRef = useRef(visible);
  useEffect(() => { visibleRef.current = visible; }, [visible]);
  const latestLocation = useRef(liveLocation);
  useEffect(() => { latestLocation.current = liveLocation; }, [liveLocation]);
  const [status, setStatus] = useState(authFailed ? 'failed' : 'loading');
  const [hasTraffic, setHasTraffic] = useState(false);
  const { path } = route;
  const { leg, key: navigationKey, shape, progress } = navigation && navigationData ? navigationData : {};
  const encodedPolyline = navigation ? leg?.encodedPolyline : route.encodedPolyline;
  const trafficSnapshot = navigation ? leg?.trafficSnapshot : route.trafficSnapshot;
  const progressRef = useRef({ key: navigationKey, meters: 0 });
  useEffect(() => {
    progressRef.current = { key: navigationKey, meters: progress?.meters ?? 0 };
    for (const [index, stretch] of remainingRoadPaths(shape, progress?.meters ?? 0).entries()) {
      navigationLines.current[index]?.setPath(stretch.path);
    }
  }, [navigationKey, shape, progress?.meters]);

  useEffect(() => {
    followRef.current = true;
    hasCenteredRef.current = false;
    lastCameraFix.current = null;
    setFollowing(true);
  }, [navigation, navigationKey]);
  const order = route.remainingOrder ?? route.order;
  const startLabel = route.startLabel || 'Route start';
  const startMarker = route.startSource === 'gps' ? 'C' : route.startSource === 'pickup' ? 'P' : 'S';

  useEffect(() => {
    if (authFailed || !host.current) return;
    let active = true;
    let markers = [];
    let dragListener;
    const lines = [];
    const showFallback = () => {
      if (active) setStatus('failed');
    };
    window.addEventListener(authFailureEvent, showFallback);

    async function renderMap() {
      const [{ Map, Polyline }, { AdvancedMarkerElement, PinElement }, { LatLngBounds }, { encoding }] =
        await loadLibraries();
      if (!active || authFailed) return;

      const geometry = navigation ? shape?.points ?? [] : encodedPolyline ? encoding.decodePath(encodedPolyline) : path.map(point);
      if (!navigation && geometry.length < 2) throw new Error('Missing route geometry.');
      const map = (mapRef.current ??= new Map(host.current, {
        center: point(SCHOOL),
        zoom: 12,
        mapId,
        streetViewControl: false,
        mapTypeControl: false,
        zoomControl: true,
      }));
      const bounds = new LatLngBounds();
      geometry.forEach((position) => bounds.extend(position));
      const stops = navigation ? (nextTarget ? [{
        position: nextTarget, label: nextTarget.id == null ? 'S' : '1',
        title: nextTarget.name ?? nextTarget.n ?? 'School drop-off',
        color: nextTarget.id == null ? '#0f766e' : '#2563eb',
      }] : []) : [
        { position: path[0], label: startMarker, title: startLabel, color: '#475569' },
        ...order.map((stop, index) => ({
          position: stop,
          label: String(index + 1),
          title: `Stop ${index + 1} · ${stop.area || 'Pickup'}`,
          color: '#2563eb',
        })),
        { position: path.at(-1), label: 'S', title: route.school?.n ?? SCHOOL.n, color: '#0f766e' },
      ];
      markers = stops.map(({ position, label, title, color }) => {
        const coordinates = point(position);
        bounds.extend(coordinates);
        const pin = new PinElement({
          glyphText: label,
          glyphColor: '#fff',
          background: color,
          borderColor: color,
        });
        const marker = new AdvancedMarkerElement({ map, position: coordinates, title });
        marker.append(pin);
        return marker;
      });
      const segments = !navigation && encodedPolyline ? routeTrafficSegments(geometry, trafficSnapshot?.intervals) : [];
      const stretches = navigation
        ? remainingRoadPaths(shape, progressRef.current.key === navigationKey ? progressRef.current.meters : 0)
        : segments.length ? segments : geometry.length >= 2 ? [{ path: geometry, color: trafficColors.NORMAL }] : [];
      for (const stretch of stretches) {
        lines.push(new Polyline({
          map,
          path: stretch.path,
          strokeColor: stretch.color,
          strokeOpacity: encodedPolyline ? 0.95 : 0.45,
          strokeWeight: navigation ? 7 : encodedPolyline ? 6 : 3,
        }));
      }
      setHasTraffic(navigation ? Boolean(shape?.hasTraffic) : segments.length > 0);
      if (navigation) {
        navigationLines.current = lines;
        dragListener = map.addListener('dragstart', () => {
          followRef.current = false;
          setFollowing(false);
        });
        if (!visibleRef.current) {
          // Keep this map mounted while the driver reads the overview.
        } else if (latestLocation.current && followRef.current) {
          map.setCenter(point(latestLocation.current));
          map.setZoom(16);
          hasCenteredRef.current = true;
          lastCameraFix.current = latestLocation.current;
        } else {
          if (latestLocation.current) bounds.extend(point(latestLocation.current));
          if (geometry.length >= 2 || (nextTarget && latestLocation.current)) map.fitBounds(bounds, 42);
          else if (nextTarget || latestLocation.current) {
            map.setCenter(point(nextTarget ?? latestLocation.current));
            map.setZoom(15);
          }
        }
      } else if (focusedId) {
        const focused = order.find(stop => stop.id === focusedId);
        if (focused) {
          map.setCenter(point(focused));
          map.setZoom(15);
        } else map.fitBounds(bounds, 42);
      } else map.fitBounds(bounds, 42);
      setStatus('ready');
    }

    renderMap().catch(showFallback);
    return () => {
      active = false;
      window.removeEventListener(authFailureEvent, showFallback);
      markers.forEach((marker) => {
        marker.map = null;
      });
      lines.forEach(line => line.setMap(null));
      dragListener?.remove();
      if (navigationLines.current === lines) navigationLines.current = [];
    };
  }, [path, order, encodedPolyline, trafficSnapshot, focusedId, startLabel, startMarker, navigation, nextTarget, shape, navigationKey]);

  // Keep one marker and one map instance. GPS updates do not redraw the route,
  // initialize a new map, or send a Google Routes request.
  useEffect(() => {
    return () => {
      if (liveMarkerRef.current) liveMarkerRef.current.map = null;
      liveMarkerRef.current = null;
    };
  }, [navigation, status]);

  useEffect(() => {
    if (!navigation || status !== 'ready') return;
    let active = true;
    loadLibraries().then(([, { AdvancedMarkerElement }]) => {
      const map = mapRef.current;
      if (!active || authFailed || !map) return;
      if (!liveLocation) {
        if (liveMarkerRef.current) liveMarkerRef.current.map = null;
        return;
      }
      if (!liveMarkerRef.current) {
        const marker = new AdvancedMarkerElement({ zIndex: 1000, anchorLeft: '-50%', anchorTop: '-50%' });
        const pin = document.createElement('span');
        pin.className = 'navigation-gps-marker';
        marker.append(pin);
        liveMarkerRef.current = marker;
      }
      const marker = liveMarkerRef.current;
      marker.position = point(liveLocation);
      marker.title = liveStatus === 'active' ? 'Driver GPS location' : 'Last known driver GPS location';
      marker.map = map;
      const badge = marker.firstElementChild;
      badge?.classList.toggle('gps-stale', liveStatus !== 'active');
      if (visibleRef.current && followRef.current && liveStatus === 'active') {
        if (!hasCenteredRef.current) {
          map.setCenter(point(liveLocation));
          map.setZoom(16);
          hasCenteredRef.current = true;
          lastCameraFix.current = liveLocation;
        } else if (!lastCameraFix.current ||
          Math.hypot(liveLocation.lat - lastCameraFix.current.lat, liveLocation.lng - lastCameraFix.current.lng) > 0.00006) {
          map.panTo(point(liveLocation));
          lastCameraFix.current = liveLocation;
        }
      }
    }).catch(() => {});
    return () => { active = false; };
  }, [navigation, status, liveLocation, liveStatus, nextTarget, navigationKey]);

  // Restore the camera after its hidden container becomes visible again.
  // Do not create another Maps instance or rerun route calculations.
  useEffect(() => {
    if (!navigation || !visible || status !== 'ready') return;
    const frame = requestAnimationFrame(() => {
      const map = mapRef.current;
      if (!map) return;
      if (latestLocation.current && followRef.current) {
        map.setCenter(point(latestLocation.current));
        if (!hasCenteredRef.current) map.setZoom(16);
        hasCenteredRef.current = true;
        lastCameraFix.current = latestLocation.current;
      } else if (nextTarget) {
        const bounds = new window.google.maps.LatLngBounds();
        const points = remainingRoadPaths(shape, progressRef.current.meters).flatMap(stretch => stretch.path);
        points.forEach(position => bounds.extend(position));
        bounds.extend(point(nextTarget));
        if (latestLocation.current) bounds.extend(point(latestLocation.current));
        if (points.length > 1 || latestLocation.current) map.fitBounds(bounds, 42);
        else { map.setCenter(point(nextTarget)); map.setZoom(15); }
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [navigation, visible, status, navigationKey, nextTarget, shape]);

  function recenter() {
    if (!mapRef.current || !liveLocation) return;
    followRef.current = true;
    setFollowing(true);
    hasCenteredRef.current = true;
    lastCameraFix.current = liveLocation;
    mapRef.current.setZoom(16);
    mapRef.current.panTo(point(liveLocation));
  }

  function showRemainingRoute() {
    if (!mapRef.current || !nextTarget) return;
    followRef.current = false;
    setFollowing(false);
    const bounds = new window.google.maps.LatLngBounds();
    const visible = remainingRoadPaths(shape, progress?.meters ?? 0).flatMap(stretch => stretch.path);
    visible.forEach(position => bounds.extend(position));
    bounds.extend(point(nextTarget));
    if (liveLocation) bounds.extend(point(liveLocation));
    if (visible.length > 1 || liveLocation && (liveLocation.lat !== nextTarget.lat || liveLocation.lng !== nextTarget.lng)) {
      mapRef.current.fitBounds(bounds, 42);
    } else {
      mapRef.current.setCenter(point(nextTarget));
      mapRef.current.setZoom(16);
    }
  }

  if (status === 'failed')
    return (
      <>
        {!navigation && <RouteMap route={{ ...route, order }} />}
        {navigation && <NavigationEstimate leg={leg} shape={shape} progress={progress} liveStatus={liveStatus} liveLocation={liveLocation} />}
        <p className="mu map-legend">{navigation ? 'Google Maps is unavailable. Use the next-stop details below.' : 'Google Maps is unavailable. Showing the schematic route.'}</p>
      </>
    );

  return (
    <>
      <div className={navigation ? 'navigation-map-shell' : undefined}>
        <div
          className={navigation ? 'driver-google-map navigation-map' : 'driver-google-map'}
          ref={host}
          role="region"
          aria-label={navigation ? 'Driver location and remaining road to the next stop' : 'Google Maps route in Amman'}
        />
        {navigation && status === 'ready' && (
          <div className="navigation-map-controls">
            <button type="button" className="navigation-map-button" title="Show remaining route" aria-label="Show remaining route"
              disabled={!nextTarget} onClick={showRemainingRoute}>
              <svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 7V3h4m10 0h4v4m0 10v4h-4M7 21H3v-4M7 16l3-5 4 2 3-5" /></svg>
            </button>
            <button type="button" className={`navigation-map-button ${following ? 'following' : ''}`} title="Center on my GPS"
              aria-label="Center on my GPS" aria-pressed={following} disabled={!liveLocation} onClick={recenter}>
              <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.5" fill="currentColor" stroke="none"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/></svg>
            </button>
          </div>
        )}
      </div>
      {navigation ? (
        <NavigationEstimate leg={leg} shape={shape} progress={progress} liveStatus={liveStatus} liveLocation={liveLocation} />
      ) : <p className="mu map-legend" role="status">
        {status === 'loading' ? 'Loading Google Maps…' : encodedPolyline
          ? `Road route · ${startMarker}: ${startLabel} · S: School`
          : `Pickup locations connected in order · ${startMarker}: ${startLabel} · S: School`}
      </p>}
      {status === 'ready' && encodedPolyline && (!navigation || shape) && (
        <TrafficLegend navigation={navigation} hasTraffic={hasTraffic} trafficSnapshot={trafficSnapshot} />
      )}
    </>
  );
}

function TrafficLegend({ navigation, hasTraffic, trafficSnapshot }) {
  const content = (
        <div className="mu map-legend">
          {hasTraffic ? <>
            <div className="row" style={{ justifyContent: 'flex-start', gap: '6px 14px' }}>
              {[
                ['NORMAL', 'Normal traffic'], ['SLOW', 'Slow traffic'],
                ['TRAFFIC_JAM', 'Traffic delays'], ['UNKNOWN', 'No traffic data'],
              ].map(([speed, label]) => (
                <span key={speed} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <span aria-hidden="true" style={{ width: 16, height: 4, borderRadius: 3, background: trafficColors[speed] }} />
                  {label}
                </span>
              ))}
            </div>
            {!navigation && <p>Google traffic at route calculation{trafficSnapshot?.calculatedAt &&
              ` · ${new Date(trafficSnapshot.calculatedAt).toLocaleTimeString('en-JO', { timeZone: 'Asia/Amman', hour: '2-digit', minute: '2-digit' })}`}.
              {' '}Generate or regenerate the route to refresh traffic colors.</p>}
            {navigation && <p>Traffic colors from the last route calculation.</p>}
          </> : <p>Traffic colors unavailable for this view. The blue line shows the route only.</p>}
        </div>
  );
  return navigation ? <details className="navigation-traffic-key"><summary>Traffic colors</summary>{content}</details> : content;
}

export function DriverRouteMap({ route, focusedId, onSelect, navigation = false, nextTarget, liveLocation, liveStatus, navigationData, visible = true }) {
  if (apiKey && route.endsAtSchool !== false) return <GoogleRouteMap route={route} focusedId={focusedId} navigation={navigation}
    nextTarget={nextTarget} liveLocation={liveLocation} liveStatus={liveStatus} navigationData={navigationData} visible={visible} />;
  if (navigation) return <p className="mu map-legend">Embedded Google Maps is unavailable. Use the next-stop details below.</p>;
  const visibleRoute = route.remainingOrder ? { ...route, order: route.remainingOrder } : route;
  if (route.path?.length > 1) return <PickupMap route={visibleRoute} focusedId={focusedId} onSelect={onSelect} />;
  return (
    <>
      <RouteMap route={visibleRoute} />
      <p className="mu map-legend">
        Schematic route · The embedded Google map needs a configured API key.
      </p>
    </>
  );
}

export function DirectionsLink({ destination }) {
  const params = new URLSearchParams({
    api: '1',
    destination: `${destination.lat},${destination.lng}`,
    travelmode: 'driving',
    dir_action: 'navigate',
  });
  return (
    <a
      className="btn pri directions-link"
      href={`https://www.google.com/maps/dir/?${params}`}
      target="_blank"
      rel="noopener noreferrer"
    >
      Open in Google Maps
    </a>
  );
}
