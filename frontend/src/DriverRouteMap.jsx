import { useEffect, useMemo, useRef, useState } from 'react';
import { SCHOOL } from './data.js';
import { PickupMap } from './PickupMap.jsx';
import { RouteMap } from './RouteMap.jsx';
import { routeTrafficSegments, trafficColors } from './trafficPolyline.js';
import { isFreshLocation, nextRoadLeg } from './liveNavigation.js';
import { buildNavigationShape, decodeRoadPolyline, matchNavigationProgress, remainingLegEstimate, remainingRoadPaths } from './navigationProgress.js';

import { deviationEvidence, motionHeading, nextInstruction, gpsDistance, MAX_NAVIGATION_REROUTES, NAVIGATION_REROUTE_COOLDOWN_MS, NAVIGATION_GPS_ACCURACY_M } from './navigationAssist.js';

const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY?.trim();
const mapId = import.meta.env.VITE_GOOGLE_MAPS_MAP_ID?.trim() || 'DEMO_MAP_ID';
export const googleMapsConfigured = Boolean(apiKey);
export const googleMapId = mapId;
export const authFailureEvent = 'smartroute:maps-auth-failure';
let libraries;
let authFailed = false;

export function loadLibraries() {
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

function homeMarker() {
  const node=document.createElement('div');
  node.className='home-map-marker';
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('width','20');svg.setAttribute('height','20');svg.setAttribute('aria-hidden','true');
  const shape=document.createElementNS('http://www.w3.org/2000/svg','path');
  shape.setAttribute('d','m3 10 9-7 9 7v11h-6v-7H9v7H3z');shape.setAttribute('fill','none');shape.setAttribute('stroke','white');shape.setAttribute('stroke-width','2');shape.setAttribute('stroke-linejoin','round');
  svg.append(shape);node.append(svg);return node;
}
function maneuverSymbol(maneuver) {
  if (!maneuver) return '•';
  if (maneuver.includes('ROUNDABOUT')) return '⟳';
  if (maneuver.includes('UTURN')) return '↶';
  if (maneuver.includes('LEFT')) return '↰';
  if (maneuver.includes('RIGHT')) return '↱';
  if (['STRAIGHT', 'DEPART', 'KEEP_STRAIGHT'].includes(maneuver)) return '↑';
  return '•';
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
  const guidance = !shape ? 'Route unavailable. Regenerate when safely parked.'
    : offRoute ? 'Off route · waiting to reroute.'
    : progress?.state === 'inaccurate' ? 'Low GPS accuracy · last estimate shown.'
    : matched ? '' : 'Waiting for GPS · last estimate shown.';
  return (
    <div className="navigation-estimate">
      <div className="navigation-estimate-grid">
        <div className="navigation-eta">
          <span className="mu">Est. to next stop</span>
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
      {guidance && <p className={offRoute ? 'navigation-warning' : 'mu map-legend'} role="status">{guidance}</p>}
    </div>
  );
}

function GoogleRouteMap({ route, focusedId, navigation = false, nextTarget, liveLocation, liveStatus, tripId, busy, tripError, onNavigationReroute, onConfirmStop }) {
  const host = useRef(null);
  const panel = useRef(null);
  const openButton = useRef(null);
  const exitButton = useRef(null);
  const nativeFullscreen = useRef(false);
  const headingRef = useRef(null);
  const headingFix = useRef(null);
  const [heading, setHeading] = useState(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [override, setOverride] = useState(null);
  const [rerouteStatus, setRerouteStatus] = useState(null);
  const evidenceRef = useRef(null);
  const rerouteGuard = useRef({ tripId, last: 0, count: 0, pending: false, blocked: false, recoveryKey:null, recoveryAttempts:0 });
  const mapRef = useRef(null);
  const liveMarkerRef = useRef(null);
  const goodFixRef = useRef(null);
  const navigationLines = useRef([]);
  const followRef = useRef(true);
  const hasCenteredRef = useRef(false);
  const lastCameraFix = useRef(null);
  const [following, setFollowing] = useState(true);
  const [progressEntry, setProgressEntry] = useState(null);
  const latestLocation = useRef(liveLocation);
  useEffect(() => { latestLocation.current = liveLocation; }, [liveLocation]);
  const [status, setStatus] = useState(authFailed ? 'failed' : 'loading');
  const [hasTraffic, setHasTraffic] = useState(false);
  const { path } = route;
  const targetId = nextTarget?.id == null ? null : String(nextTarget.id);
  const baseKey = JSON.stringify([tripId, route.id, route.version, targetId]);
  const baseKeyRef = useRef(baseKey);
  baseKeyRef.current = baseKey;
  const leg = navigation ? (override?.key === baseKey ? override.leg : nextRoadLeg(route, nextTarget?.id)) : null;
  const encodedPolyline = navigation ? leg?.encodedPolyline : route.encodedPolyline;
  const trafficSnapshot = navigation ? leg?.trafficSnapshot : route.trafficSnapshot;
  const navigationKey = navigation ? JSON.stringify([route.id, route.version, nextTarget?.id ?? null, encodedPolyline, leg?.calculatedAt]) : null;
  const shape = useMemo(() => navigation && encodedPolyline
    ? buildNavigationShape(decodeRoadPolyline(encodedPolyline), trafficSnapshot?.intervals) : null,
    [navigation, encodedPolyline, trafficSnapshot]);
  const progress = progressEntry?.key === navigationKey ? progressEntry?.progress : null;
  const progressRef = useRef({ key: navigationKey, meters: 0 });
  useEffect(() => {
    progressRef.current = { key: navigationKey, meters: progress?.meters ?? 0 };
    for (const [index, stretch] of remainingRoadPaths(shape, progress?.meters ?? 0).entries()) {
      navigationLines.current[index]?.setPath(stretch.path);
    }
  }, [navigationKey, shape, progress?.meters]);

  useEffect(() => {
    if (!navigation || !shape || liveStatus !== 'active' || !isFreshLocation(liveLocation)) return;
    setProgressEntry(previous => ({
      key: navigationKey,
      progress: matchNavigationProgress(shape, liveLocation,
        previous?.key === navigationKey ? previous.progress : null, leg?.calculatedAt),
    }));
  }, [navigation, navigationKey, shape, liveLocation, liveStatus, leg?.calculatedAt]);

  useEffect(() => {
    followRef.current = true;
    hasCenteredRef.current = false;
    lastCameraFix.current = null;
    setFollowing(true);
  }, [navigation, navigationKey]);
  useEffect(() => {
    if (!navigation || liveStatus !== 'active' || !isFreshLocation(liveLocation)) return;
    const next = motionHeading(liveLocation, headingFix.current, headingRef.current);
    headingRef.current = next;
    // Do not use tiny successive GPS jitters as a driving direction.
    if (!headingFix.current || gpsDistance(headingFix.current, liveLocation) >= 15 ||
        liveLocation.timestamp - headingFix.current.timestamp > 30000) headingFix.current = liveLocation;
    setHeading(next);
  }, [navigation, liveLocation, liveStatus]);

  useEffect(() => {
    rerouteGuard.current = { tripId, last: 0, count: 0, pending: false, blocked: false, recoveryKey:null, recoveryAttempts:0 };
    setRerouteStatus(null);
  }, [tripId]);
  useEffect(() => { setRerouteStatus(null); }, [baseKey]);
  useEffect(() => {
    if (status === 'failed' && fullscreen) exitFullscreen();
  }, [status, fullscreen]);
  useEffect(() => {
    if (!navigation) {
      setFullscreen(false);
      if (document.fullscreenElement === panel.current) document.exitFullscreen?.().catch(() => {});
      goodFixRef.current = null;
      headingRef.current = null;
      headingFix.current = null;
      setHeading(null);
      setOverride(null);
      setRerouteStatus(null);
      rerouteGuard.current = { tripId, last: 0, count: 0, pending: false, blocked: false, recoveryKey:null, recoveryAttempts:0 };
    }
    evidenceRef.current = null;
  }, [navigation, tripId, navigationKey]);

  useEffect(() => {
    if (!navigation || !onNavigationReroute || !nextTarget || status !== 'ready' ||
        liveStatus !== 'active' || document.hidden || !isFreshLocation(liveLocation)) {
      evidenceRef.current = null;
      return;
    }
    const guard = rerouteGuard.current;
    if (guard.tripId !== tripId || guard.pending || guard.blocked || guard.count >= MAX_NAVIGATION_REROUTES) return;
    // After browser reload or a remote route change, the transient first-leg
    // snapshot can be absent. Recover using the same limited, one-leg endpoint.
    if (guard.recoveryKey!==baseKey) { guard.recoveryKey=baseKey; guard.recoveryAttempts=0; }
    const missingLeg = !shape && guard.recoveryAttempts<2 && liveLocation.accuracy <= NAVIGATION_GPS_ACCURACY_M && Date.now()-liveLocation.timestamp<=20000;
    evidenceRef.current = shape ? deviationEvidence(evidenceRef.current, shape, liveLocation) : null;
    if ((!missingLeg && !evidenceRef.current?.ready) || busy || Date.now() - guard.last < NAVIGATION_REROUTE_COOLDOWN_MS) return;
    const key = baseKey;
    guard.pending = true;
    if(missingLeg)guard.recoveryAttempts++;
    guard.last = Date.now();
    evidenceRef.current = null;
    setRerouteStatus({ status: 'checking', count: guard.count });
    Promise.resolve(onNavigationReroute(liveLocation, targetId)).then(result => {
      if (rerouteGuard.current !== guard) return;
      if (!result) { guard.last = 0; if(missingLeg && guard.recoveryKey===key)guard.recoveryAttempts--; setRerouteStatus(null); return; }
      if (Number.isInteger(result.count)) guard.count = result.count;
      if (['limit','not_configured','inactive'].includes(result.status)) guard.blocked = true;
      if (baseKeyRef.current !== key) return;
      if (result.status === 'rerouted' && result.leg?.targetId === targetId && result.leg?.encodedPolyline) {
        const freshShape = buildNavigationShape(decodeRoadPolyline(result.leg.encodedPolyline), result.leg.trafficSnapshot?.intervals);
        if (freshShape) setOverride({ key, leg: result.leg });
        else result = { ...result, status: 'unavailable' };
      }
      setRerouteStatus(result);
    }).catch(() => setRerouteStatus({ status: 'unavailable', count: guard.count }))
      .finally(() => { guard.pending = false; });
  }, [navigation, navigationKey, baseKey, tripId, shape, nextTarget, targetId, liveLocation, liveStatus, status, busy, onNavigationReroute]);

  // The same DOM container and Google map stay mounted in either display mode.
  function enterFullscreen() {
    setFullscreen(true);
    try {
      const request = panel.current?.requestFullscreen?.();
      request?.then(() => { nativeFullscreen.current = document.fullscreenElement === panel.current; }).catch(() => {});
    } catch { /* Use the same edge-to-edge CSS view on unsupported browsers. */ }
  }
  function exitFullscreen() {
    nativeFullscreen.current = false;
    if (document.fullscreenElement === panel.current) document.exitFullscreen?.().catch(() => {});
    setFullscreen(false);
    requestAnimationFrame(() => openButton.current?.focus());
  }

  useEffect(() => {
    if (!fullscreen) return;
    const fullscreenNode=panel.current;
    const oldOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    exitButton.current?.focus();
    function changed() {
      if (nativeFullscreen.current && document.fullscreenElement !== panel.current) exitFullscreen();
    }
    function keyboard(event) {
      if (event.key === 'Escape') { event.preventDefault(); exitFullscreen(); }
      if (event.key === 'Tab') {
        const elements = [...(panel.current?.querySelectorAll('button:not(:disabled),a[href],[tabindex="0"]') ?? [])]
          .filter(el => el.getClientRects().length);
        const first = elements[0], last = elements.at(-1);
        if (!first) return;
        if (!panel.current?.contains(document.activeElement) || event.shiftKey && document.activeElement === first) {
          event.preventDefault(); (event.shiftKey ? last : first).focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault(); first.focus();
        }
      }
    }
    document.addEventListener('fullscreenchange', changed);
    document.addEventListener('keydown', keyboard);
    return () => {
      document.body.style.overflow = oldOverflow;
      document.removeEventListener('fullscreenchange', changed);
      document.removeEventListener('keydown', keyboard);
      if (fullscreenNode && document.fullscreenElement === fullscreenNode) document.exitFullscreen?.().catch(() => {});
      nativeFullscreen.current = false;
    };
  }, [fullscreen]);

  function followCamera(map, fix, direction, force = false) {
    const vector = map.getRenderingType?.() === 'VECTOR';
    const moving = Number.isFinite(fix.speed) && fix.speed >= 15;
    const zoom = moving ? 17 : 18;
    const bearing = direction ?? 0;
    // Put the bus slightly below center to show more of the road ahead.
    const lookAhead = vector && direction != null ? (moving ? 100 : 55) : 0;
    const radians = bearing * Math.PI / 180;
    const center = { lat: fix.lat + Math.cos(radians) * lookAhead / 111195,
      lng: fix.lng + Math.sin(radians) * lookAhead / (111195 * Math.cos(fix.lat * Math.PI / 180)) };
    map.moveCamera({ center, ...(force || vector ? { zoom } : {}),
      ...(vector ? { tilt: 48, heading: bearing } : {}) });
  }
  useEffect(() => {
    if (!navigation || status !== 'ready' || !liveLocation || !followRef.current || liveStatus !== 'active' || liveLocation.accuracy > 60) return;
    const frame = requestAnimationFrame(() => {
      if (mapRef.current) followCamera(mapRef.current, liveLocation, heading, true);
    });
    return () => cancelAnimationFrame(frame);
  }, [fullscreen, heading, navigation, status]);

  const order = route.remainingOrder ?? route.order;
  const startLabel = route.startLabel || 'Route start';
  const startMarker = route.startSource === 'gps' ? 'C' : route.startSource === 'pickup' ? 'P' : 'S';

  useEffect(() => {
    if (authFailed || !host.current) return;
    let active = true;
    let markers = [];
    let dragListener;
    let headingListener;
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
      if (!navigation && geometry.length < 1) throw new Error('Missing route geometry.');
      const map = (mapRef.current ??= new Map(host.current, {
        center: point(SCHOOL),
        zoom: 12,
        mapId,
        ...(tripId ? { renderingType: 'VECTOR', colorScheme: 'FOLLOW_SYSTEM', fullscreenControl: false,
          headingInteractionEnabled: true, tiltInteractionEnabled: true } : {}),
        streetViewControl: false,
        mapTypeControl: false,
        zoomControl: true,
      }));
      if (tripId) map.setOptions({ fullscreenControl: !navigation });
      const bounds = new LatLngBounds();
      geometry.forEach((position) => bounds.extend(position));
      const stops = navigation ? (nextTarget ? [{
        position: nextTarget, label: nextTarget.id == null ? 'S' : 'HOME',
        title: nextTarget.name ?? nextTarget.n ?? 'School drop-off',
        color: nextTarget.id == null ? '#0f766e' : '#2563eb',
      }] : []) : [
        { position: path[0], label: startMarker, title: startLabel, color: '#475569' },
        ...order.map((stop, index) => ({
          position: stop,
          label: String(index + 1),
          title: `Stop ${index + 1} · ${stop.area || 'Student home'}`,
          color: '#2563eb',
        })),
        ...(route.endsAtSchool!==false?[{ position: path.at(-1), label: 'S', title: route.school?.n ?? SCHOOL.n, color: '#0f766e' }]:[]),
      ];
      markers = stops.map(({ position, label, title, color }) => {
        const coordinates = point(position);
        bounds.extend(coordinates);
        const pin = label==='HOME'?homeMarker():new PinElement({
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
        headingListener = map.addListener('heading_changed', () => {
          const badge = liveMarkerRef.current?.firstElementChild;
          if (badge) badge.style.setProperty('--bus-bearing', `${(headingRef.current ?? 0) - (map.getHeading() ?? 0)}deg`);
        });
        dragListener = map.addListener('dragstart', () => {
          followRef.current = false;
          setFollowing(false);
        });
        if (latestLocation.current && latestLocation.current.accuracy <= 60 && followRef.current) {
          followCamera(map, latestLocation.current, headingRef.current, true);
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
      headingListener?.remove();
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
        pin.className = 'navigation-bus-marker';
        const vehicle = document.createElement('span');
        vehicle.className = 'navigation-bus-vehicle';
        const glass = document.createElement('span');
        glass.className = 'navigation-bus-glass';
        vehicle.append(glass);
        pin.append(vehicle);
        marker.append(pin);
        liveMarkerRef.current = marker;
      }
      const marker = liveMarkerRef.current;
      const reliable = liveStatus === 'active' && liveLocation.accuracy <= 60 && isFreshLocation(liveLocation);
      if (reliable) goodFixRef.current = liveLocation;
      marker.position = point(reliable ? liveLocation : goodFixRef.current ?? liveLocation);
      marker.title = reliable ? 'Driver GPS location' : goodFixRef.current ? 'Last reliable GPS location' : 'Approximate GPS location';
      marker.map = map;
      const badge = marker.firstElementChild;
      badge?.classList.toggle('gps-stale', liveStatus !== 'active' || liveLocation.accuracy > 60);
      badge?.classList.toggle('heading-unknown', heading == null);
      const cameraHeading = map.getHeading?.() ?? 0;
      if (badge) badge.style.setProperty('--bus-bearing', `${heading == null ? 0 : heading - cameraHeading}deg`);
      if (followRef.current && liveStatus === 'active' && liveLocation.accuracy <= 60) {
        if (!hasCenteredRef.current) {
          followCamera(map, liveLocation, heading, true);
          hasCenteredRef.current = true;
          lastCameraFix.current = liveLocation;
        } else if (!lastCameraFix.current ||
          Math.hypot(liveLocation.lat - lastCameraFix.current.lat, liveLocation.lng - lastCameraFix.current.lng) > 0.00006) {
          followCamera(map, liveLocation, heading);
          lastCameraFix.current = liveLocation;
        }
      }
    }).catch(() => {});
    return () => { active = false; };
  }, [navigation, status, liveLocation, liveStatus, nextTarget, navigationKey, heading, following, fullscreen]);

  function recenter() {
    if (!mapRef.current || !liveLocation) return;
    followRef.current = true;
    setFollowing(true);
    hasCenteredRef.current = true;
    lastCameraFix.current = liveLocation;
    followCamera(mapRef.current, goodFixRef.current ?? liveLocation, heading, true);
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
        {navigation && nextTarget && <DirectionsLink destination={nextTarget} />}
        <p className="mu map-legend">{navigation ? 'Google Maps is unavailable. Use the next-stop details below.' : 'Google Maps is unavailable. Showing the schematic route.'}</p>
      </>
    );

  const instruction = nextInstruction(leg, shape, progress, liveStatus);
  const rerouteMessage = rerouteStatus?.count >= MAX_NAVIGATION_REROUTES && rerouteStatus.status !== 'checking' ?
    'Automatic wrong-turn limit reached. Use manual regeneration if needed when parked.' : ({ checking: 'Recalculating route to the next stop…',
    rerouted: 'New road found. Stop order unchanged.',
    limit: 'Automatic wrong-turn limit reached. Regenerate manually when parked.',
    cooldown: 'Waiting for reroute cooldown.',
    unavailable: 'New road unavailable. Use existing controls when parked.',
    gps_unavailable: 'Waiting for accurate GPS before rerouting.',
    route_changed: 'Trip route changed. Refreshing.',
  })[rerouteStatus?.status];
  return (
    <div ref={panel} className={fullscreen && navigation ? 'navigation-panel navigation-fullscreen' : 'navigation-panel'}
      role={fullscreen && navigation ? 'dialog' : undefined} aria-modal={fullscreen && navigation ? true : undefined}
      aria-label={fullscreen && navigation ? 'SmartRoute driving navigation' : undefined}>
      {navigation && (
        <div className="navigation-instruction">
          <div className="navigation-maneuver" aria-hidden="true">{maneuverSymbol(instruction?.maneuver)}</div>
          <div className="navigation-instruction-copy">
            <span>{instruction?.distanceMeters != null ? `In ${instruction.distanceMeters >= 1000 ? (instruction.distanceMeters / 1000).toFixed(1) + ' km' : Math.round(instruction.distanceMeters / 10) * 10 + ' m'} · Next maneuver` :
              `Heading to ${nextTarget?.name ?? nextTarget?.n ?? 'school'}`}</span>
            <strong>{rerouteStatus?.status==='checking' ? 'Recalculating route…' : instruction?.instructions || (progress?.state === 'off-route' ? 'Off the planned road' : 'Waiting for reliable route guidance')}</strong>
            {instruction?.current && <small>{instruction.current}</small>}
          </div>
          {fullscreen ? <button ref={exitButton} type="button" className="navigation-expand" onClick={exitFullscreen}>Exit</button> :
            <button ref={openButton} type="button" className="navigation-expand" disabled={status !== 'ready'} onClick={enterFullscreen}>Full screen</button>}
        </div>
      )}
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
      ) : status === 'loading' ? <p className="mu map-legend" role="status">Loading map…</p> : (
        <div className="route-map-meta">
          {!encodedPolyline && <span className="mu">Pickup preview · not road directions</span>}
          <details className="route-details"><summary>Map key</summary><p>{startMarker}: {startLabel}{route.endsAtSchool!==false?' · S: School':''}{encodedPolyline&&!hasTraffic?' · Traffic colors unavailable':''}</p></details>
        </div>
      )}
      {navigation && rerouteMessage && <p className="navigation-reroute-status" role="status">{rerouteMessage}
        {Number.isInteger(rerouteStatus?.count) && ` · ${rerouteStatus.count}/${MAX_NAVIGATION_REROUTES} automatic requests`}</p>}
      {fullscreen && navigation && tripError && <p className="navigation-warning" role="alert">{tripError}</p>}
      {fullscreen && navigation && <div className="navigation-fullscreen-actions">
        <span>Next stop: {nextTarget?.name ?? nextTarget?.n ?? 'School'}<small>Confirm only when safely parked.</small></span>
        <button type="button" className="btn pri" disabled={busy || !nextTarget} onClick={onConfirmStop}>
          {busy ? 'Updating…' : targetId == null ? 'Finish at school' : route.tripType==='AFTERNOON'?(route.remainingOrder?.length===1?'Confirm final drop-off':'Confirm drop-off'):'Confirm pickup'}
        </button>
      </div>}
      {status === 'ready' && encodedPolyline && hasTraffic && (!navigation || shape) && (
        <TrafficLegend navigation={navigation} hasTraffic={hasTraffic} trafficSnapshot={trafficSnapshot} />
      )}
    </div>
  );
}

function TrafficLegend({ navigation, hasTraffic, trafficSnapshot }) {
  if (!hasTraffic) return null;
  const content = <div className="traffic-key">
    {[
      ['NORMAL', 'Normal'], ['SLOW', 'Slow'], ['TRAFFIC_JAM', 'Heavy'], ['UNKNOWN', 'No data'],
    ].map(([speed,label])=><span key={speed}><i aria-hidden="true" style={{background:trafficColors[speed]}}/>{label}</span>)}
    <span className="traffic-key-time">At {trafficSnapshot?.calculatedAt ? new Date(trafficSnapshot.calculatedAt).toLocaleTimeString('en-JO',{timeZone:'Asia/Amman',hour:'2-digit',minute:'2-digit'}) : 'last calculation'}</span>
  </div>;
  return navigation ? <details className="navigation-traffic-key"><summary>Traffic colors</summary>{content}</details> : content;
}

export function DriverRouteMap({ route, focusedId, onSelect, navigation = false, nextTarget, liveLocation, liveStatus, tripId, busy, tripError, onNavigationReroute, onConfirmStop }) {
  if (apiKey && (route.endsAtSchool !== false || route.tripType==='AFTERNOON')) return <GoogleRouteMap route={route} focusedId={focusedId} navigation={navigation}
    nextTarget={nextTarget} liveLocation={liveLocation} liveStatus={liveStatus} tripId={tripId} busy={busy} tripError={tripError}
    onNavigationReroute={onNavigationReroute} onConfirmStop={onConfirmStop} />;
  if (navigation) return <><p className="mu map-legend">Embedded Google Maps is unavailable. Use the next-stop details below.</p>{nextTarget && <DirectionsLink destination={nextTarget} />}</>;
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
