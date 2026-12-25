import { useEffect, useRef, useState } from 'react';
import { api, isDemo } from './api.js';
import { SCHOOL } from './data.js';
import { DirectionsLink, DriverRouteMap } from './DriverRouteMap.jsx';
import { RouteMap } from './RouteMap.jsx';
import { isFreshLocation } from './liveNavigation.js';
import { buildTripOverview } from './tripOverview.js';
import { useTripNavigation } from './useTripNavigation.js';
import { useLiveDriverLocation } from './useLiveDriverLocation.js';
import { Button, Modal, mins } from './ui.jsx';

const statuses = { idle: 'Not started', active: 'In progress', done: 'Finished' };
const checkIntervalMs = 120_000; // Matches the backend rate limit.
const monitorMessages = {
  checked: 'Current pickup order retained.',
  rerouted: 'Route reoptimized automatically after a significant delay.',
  delay_detected: 'Delay detected. Automatic reroute is paused by the cooldown or GPS requirement.',
  reroute_failed: 'Delay detected, but route recalculation failed. Current route retained.',
  gps_unavailable: 'Waiting for an accurate GPS location. No traffic request made.',
  unavailable: 'Traffic check unavailable. Current route retained.',
  not_configured: 'Google Routes is not configured.',
  inactive: 'Trip is no longer active.',
  route_changed: 'Route changed. Trip refreshed.',
  cooldown: 'Waiting for the next allowed traffic check.',
  limit: 'Automatic traffic-check limit reached for this trip. Manual regeneration remains available.',
};

// Read the driver's device position only when a trip action needs a new route.
function currentDriverLocation() {
  return new Promise(resolve => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) return resolve(null);
    const timer = setTimeout(() => resolve(null), 10000);
    const finish = value => { clearTimeout(timer); resolve(value); };
    try {
      navigator.geolocation.getCurrentPosition(({ coords, timestamp }) =>
        finish({ lat: coords.latitude, lng: coords.longitude, accuracy: coords.accuracy, timestamp }),
        () => finish(null),
        { enableHighAccuracy: true, maximumAge: 0, timeout: 8000 });
    } catch {
      finish(null);
    }
  });
}

function tripDuration(seconds) {
  if (!Number.isFinite(seconds)) return '—';
  const minutes = Math.ceil(seconds / 60);
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes} min`;
}

function tripClock(ms) {
  if (!Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleTimeString('en-JO', {
    timeZone: 'Asia/Amman', hour: '2-digit', minute: '2-digit',
  });
}

function TrafficMonitoring({ enabled, busy, setEnabled, check }) {
  return <div className="card driver-overview-monitor">
    <label className="check">
      <input type="checkbox" checked={enabled} disabled={busy} onChange={event => setEnabled(event.target.checked)} />
      Automatic traffic monitoring
    </label>
    <p className="mu map-legend">Checks the current pickup order every two minutes while the trip page is open. Significant delays can trigger reoptimization. Extra Google API usage applies.</p>
    <p className="mu" role="status">{check ? monitorMessages[check.status] || 'Traffic check complete.' : enabled ? 'Waiting for the next traffic check.' : 'Automatic monitoring is off.'}</p>
    {check?.checkedAt && <p className="mu map-legend">
      Last check: {tripClock(Date.parse(check.checkedAt))}
      {' · '}Current-order drive time before any reroute: {mins(check.durationSeconds / 60)} min
      {' · '}Estimated traffic delay: {mins(check.trafficDelaySeconds / 60)} min
      {' · '}Checks: {check.checks}/{check.maxChecks}
    </p>}
  </div>;
}

export function DriverTrip({ data, onSaved, notify, refresh, screen = 'trip', onNavigate }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmFinish, setConfirmFinish] = useState(false);
  const [monitorEnabled, setMonitorEnabled] = useState(true);
  const [trafficCheck, setTrafficCheck] = useState(null);
  const [trafficEstimate, setTrafficEstimate] = useState(null);
  const [openedRun, setOpenedRun] = useState(null);
  const [, updateClock] = useState(0);
  const working = useRef(false);
  const { driver, bus, trip } = data;
  const tripId = trip?.id;
  const routeVersion = trip?.route?.version;
  const tripStatus = trip?.status;
  const active = Boolean(driver && bus && trip?.route && tripStatus === 'active');
  const onNavigationPage = active && screen === 'navigation';
  const runKey = active ? JSON.stringify([tripId ?? 'demo', trip.timing?.startedAtMs ?? null]) : null;
  const gps = useLiveDriverLocation(tripId, active && !isDemo);
  const navigation = useTripNavigation(trip, gps);
  const navigationRef = useRef(null);
  useEffect(() => {
    navigationRef.current = navigation;
  }, [navigation.key, navigation.shape, navigation.progress, navigation.observedFixTimestamp]);
  useEffect(() => {
    if (onNavigationPage) setOpenedRun(runKey);
    else if (!active) setOpenedRun(null);
    if (!active && screen === 'navigation') onNavigate?.('trip');
  }, [active, onNavigationPage, runKey, screen, onNavigate]);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => updateClock(value => value + 1), 15000);
    return () => clearInterval(timer);
  }, [active, runKey]);

  const recentLocation = () => isFreshLocation(gps.latest.current)
    ? Promise.resolve(gps.latest.current) : currentDriverLocation();

  // This effect belongs to the trip, not either page. Opening or closing
  // navigation will not create a new timer or a duplicate Google request.
  useEffect(() => {
    if (isDemo || !driver || !bus || !tripId || tripStatus !== 'active' || !monitorEnabled) return;
    let cancelled = false;
    let timer;
    async function tick() {
      try {
        if (cancelled || document.hidden || working.current) return;
        const location = await recentLocation();
        if (cancelled || document.hidden || working.current) return;
        if (!location) { setTrafficCheck({ status: 'gps_unavailable' }); return; }
        const state = navigationRef.current;
        const progressAnchor = state?.observedFixTimestamp === location.timestamp && state?.progress?.state === 'matched'
          ? { key: state.key, meters: state.progress.meters } : null;
        working.current = true;
        setBusy(true);
        try {
          const result = await api.checkTraffic(tripId, routeVersion, location);
          if (cancelled) return;
          const info = { ...result.monitor, tripId, routeVersion, progressAnchor };
          setTrafficCheck(info);
          if (['checked', 'delay_detected', 'reroute_failed'].includes(info.status) && Number.isFinite(info.durationSeconds)) {
            setTrafficEstimate(info);
          }
          if (result.dashboard) onSaved(result.dashboard);
          if (['limit', 'not_configured', 'inactive'].includes(result.monitor.status)) setMonitorEnabled(false);
        } catch {
          if (!cancelled) setTrafficCheck({ status: 'unavailable' });
        } finally {
          working.current = false;
          if (!cancelled) setBusy(false);
        }
      } finally {
        if (!cancelled) timer = setTimeout(tick, checkIntervalMs);
      }
    }
    timer = setTimeout(tick, checkIntervalMs);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [tripId, tripStatus, routeVersion, monitorEnabled, onSaved, Boolean(driver), Boolean(bus)]);

  async function reload() {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try { await refresh(); }
    catch (failure) { setError(failure.message); }
    finally { working.current = false; setBusy(false); }
  }
  if (!driver || !bus || !trip?.route) return <div className="card">
    <p>No trip is assigned.</p>
    <Button disabled={busy} onClick={reload}>Refresh trip</Button>
    {error && <p className="error" role="alert">{error}</p>}
  </div>;

  const { route, status } = trip;
  const endsAtSchool = route.endsAtSchool !== false;
  const school = route.school ?? SCHOOL;
  const summary = buildTripOverview(trip, { navigation, gps, trafficCheck: trafficEstimate });
  const { pending, picked: count, total } = summary;
  const next = pending[0];
  const nextTarget = next ?? (endsAtSchool ? school : undefined);

  async function update(action, studentId) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      const needsLocation = !isDemo && ['start', 'pickup', 'reroute'].includes(action);
      const location = needsLocation ? await recentLocation() : undefined;
      const updated = await api.updateTrip(action, studentId, trip.id, location);
      onSaved(updated);
      setTrafficCheck(null);
      setTrafficEstimate(null);
      if (action === 'start' || action === 'reset') setMonitorEnabled(true);
      if (action === 'finish' || action === 'reset') {
        setOpenedRun(null);
        onNavigate?.('trip');
      }
      setConfirmFinish(false);
      notify({
        start: 'Trip started', pickup: 'Marked as picked up', finish: 'Trip finished',
        reset: 'Trip reset. All students are waiting again.', reroute: 'Route regenerated for the remaining students.',
      }[action]);
    } catch (failure) {
      setError(failure.message);
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  function requestFinish() {
    if (pending.length > 0) setConfirmFinish(true);
    else update('finish');
  }
  const showNavigation = active && (onNavigationPage || openedRun === runKey);
  const sourceLabel = summary.outdated ? 'The previous ETA has passed. Regenerate the route when safely parked.'
    : summary.source === 'planned' ? 'Drive time for the planned route. Arrival time becomes available once the trip starts.'
    : summary.source === 'completed' ? 'Recorded trip completion time.'
    : summary.source === 'traffic+gps' ? 'Whole-trip estimate from the latest traffic check and GPS progress.'
    : summary.source === 'traffic' ? 'Whole-trip estimate from the latest traffic check.'
    : summary.source === 'gps' ? 'Whole-trip estimate from the current route and GPS progress.'
    : 'Last calculated route estimate; regenerate if the driver is off route.';
  return (
    <div>
      {error && <p className="error driver-page-error" role="alert">{error}</p>}
      {!onNavigationPage && <section className="driver-trip-overview" aria-label="Driver trip overview">
        <header className="row driver-overview-header">
          <div>
            <h2>My trip</h2>
            <p className="mu">{driver.name} · {bus.id} · {school.n}{trip.date && ` · ${trip.date}`}</p>
          </div>
          <div className="row">
            <span className={`tag ${status === 'active' || status === 'done' ? 'ok' : ''}`}>{statuses[status]}</span>
            {!isDemo && <Button disabled={busy} onClick={reload}>Refresh trip</Button>}
          </div>
        </header>

        <div className="driver-overview-metrics">
          <div className="card driver-overview-metric">
            <span className="mu">{status === 'done' ? 'Actual trip duration' : 'Expected total duration'}</span>
            <strong>{tripDuration(summary.totalExpectedSeconds)}</strong>
            <span className="mu">{status === 'active' ? `${tripDuration(summary.elapsedSeconds)} elapsed` : status === 'idle' ? 'Entire planned trip' : 'Start to finish'}</span>
          </div>
          <div className="card driver-overview-metric">
            <span className="mu">Remaining travel time</span>
            <strong>{tripDuration(summary.remainingSeconds)}</strong>
            <span className="mu">{pending.length} pickup{pending.length !== 1 ? 's' : ''} left{endsAtSchool && status !== 'done' ? ' + school' : ''}</span>
          </div>
          <div className="card driver-overview-metric driver-overview-arrival">
            <span className="mu">{status === 'done' ? 'Finished at' : 'Expected school arrival'}</span>
            <strong>{tripClock(summary.arrivalAtMs)}</strong>
            <span className="mu">{status === 'idle' ? 'Start the trip for an ETA' : summary.outdated ? 'Estimate needs refresh' : status === 'done' ? 'Actual finish time' : 'Estimated arrival'}</span>
          </div>
        </div>
        <p className="mu driver-overview-estimate-note">{sourceLabel} {status !== 'done' && 'Travel-time estimates do not include unplanned pickup delays.'}</p>

        <div className="card driver-overview-pickups">
          <div className="row">
            <div>
              <h3>Remaining students</h3>
              <p className="mu">{count} of {total} picked up · {pending.length} remaining</p>
            </div>
            {active && <Button variant="pri" disabled={busy} onClick={() => onNavigate?.('navigation')}>Open navigation</Button>}
            {status === 'idle' && <Button variant="pri" disabled={busy || !pending.length || (!isDemo && trip.date !== data.today)}
              onClick={() => update('start')}>Start trip</Button>}
            {status === 'done' && <Button disabled={busy} onClick={() => update('reset')}>Start new trip</Button>}
          </div>
          <progress className="driver-pickup-progress" max={Math.max(total, 1)} value={count} aria-label={`${count} of ${total} students picked up`} />
          {pending.length ? (
            <div className="driver-pickup-list">
              <div className="driver-pickup-list-heading"><span>Pickup order</span><span>{status === 'idle' ? 'After start' : 'Pickup ETA'}</span></div>
              {pending.map((student, index) => {
                const estimate = summary.pickupEstimates[index];
                return <div key={student.id} className={`driver-pickup-row ${index === 0 && active ? 'current-pickup' : ''}`}>
                  <span className="num">{index + 1}</span>
                  <div className="driver-pickup-person">
                    <b>{student.name}</b>
                    {student.area && <span className="mu">{student.area}</span>}
                  </div>
                  {index === 0 && active && <span className="driver-next-label">Next</span>}
                  <b className="driver-pickup-eta">{status === 'idle' ? tripDuration(estimate?.seconds) : tripClock(estimate?.atMs)}</b>
                </div>;
              })}
            </div>
          ) : <p className="mu">{status === 'done' ? 'Trip finished. No pickups remain.' : 'All students picked up. Continue to the school.'}</p>}
          {endsAtSchool && active && <div className="driver-pickup-row school-pickup-row">
            <span className="num">S</span>
            <div className="driver-pickup-person"><b>{school.n}</b><span className="mu">Final destination</span></div>
            <b className="driver-pickup-eta">{tripClock(summary.arrivalAtMs)}</b>
          </div>}
          {status === 'active' && pending.length > 0 && <p className="mu map-legend">Individual pickup estimates follow the currently optimized route; school arrival also uses the latest valid whole-route traffic check.</p>}
        </div>
        {!isDemo && active && <TrafficMonitoring enabled={monitorEnabled} busy={busy} setEnabled={setMonitorEnabled} check={trafficCheck} />}
        {active && <div className="driver-overview-actions">
          {!isDemo && <Button disabled={busy} onClick={() => update('reroute')}>Regenerate remaining route</Button>}
          <Button disabled={busy} onClick={requestFinish}>Finish trip</Button>
        </div>}
        {isDemo && <p className="mu map-legend">Demo trip estimates are simulated.</p>}
      </section>}

      {showNavigation && <section hidden={!onNavigationPage} className="driver-dedicated-navigation" aria-label="Driver navigation">
        <div className="row driver-navigation-header">
          <Button onClick={() => onNavigate?.('trip')}>← Trip overview</Button>
          <span className="mu">{count}/{total} picked up</span>
        </div>
        <div className="card navigation-card">
          <div className="navigation-destination">
            <div className="navigation-destination-icon" aria-hidden="true">{next ? count + 1 : 'S'}</div>
            <div className="navigation-destination-text">
              <span className="mu">{next ? 'Next pickup' : 'Final stop · School'}</span>
              <h3>{next?.name ?? school.n}</h3>
              {next?.area && <p className="mu">{next.area}</p>}
            </div>
          </div>
          <DriverRouteMap route={route} navigation nextTarget={nextTarget}
            liveLocation={gps.location} liveStatus={gps.status} navigationData={navigation} visible={onNavigationPage} />
          {isDemo && <p className="mu map-legend">Live GPS is available when connected to the SmartRoute backend.</p>}
          <div className="navigation-action-row">
            {next ? <Button variant="pri" className="full" disabled={busy} onClick={() => update('pickup', next.id)}>Confirm pickup · {next.name}</Button>
              : <Button variant="pri" className="full" disabled={busy} onClick={requestFinish}>Finish trip at school</Button>}
          </div>
          {!isDemo && <button className="navigation-reroute-link" type="button" disabled={busy} onClick={() => update('reroute')}>Regenerate remaining route</button>}
          {!isDemo && <p className="mu navigation-gps-status" role="status">
            {({
              active: 'Live driver GPS is active.',
              waiting: 'Waiting for device GPS. Allow location access.',
              unavailable: 'GPS unavailable. Allow location access and keep the app open.',
              inaccurate: 'GPS accuracy is too low. Waiting for a better fix.',
              stale: 'GPS updates interrupted. Showing the last known location.',
              paused: 'GPS tracking paused while this page is hidden.',
            })[gps.status]}
            {gps.location && ` Last fix: ${tripClock(gps.location.timestamp)} · ±${Math.round(gps.location.accuracy)} m.`}
          </p>}
          {nextTarget && <div className="navigation-external"><DirectionsLink destination={nextTarget} /></div>}
        </div>
      </section>}

      {confirmFinish && <Modal title="Finish trip?" busy={busy} onClose={() => { setConfirmFinish(false); setError(''); }}>
        <p className="mu">Some students are still marked as waiting. Finish the run anyway?</p>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row modal-actions">
          <Button disabled={busy} onClick={() => { setConfirmFinish(false); setError(''); }}>Cancel</Button>
          <Button variant="pri" disabled={busy} onClick={() => update('finish')}>Finish anyway</Button>
        </div>
      </Modal>}
    </div>
  );
}

export function ParentTrip({ data, refresh }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { child, driver, bus, trip } = data;
  if (!child) return <p className="card">No student is linked to this parent account.</p>;
  const { route, status, pickedUpIds } = trip ?? {};
  const endsAtSchool = route?.endsAtSchool !== false;
  const stopIndex = route?.order.findIndex(({ id }) => id === child.id) ?? -1;
  const pickedUp = pickedUpIds?.includes(child.id);
  const state =
    stopIndex === -1
      ? 'No pickup assigned'
      : status === 'idle'
        ? 'Trip not started'
        : status === 'done'
          ? pickedUp
            ? (endsAtSchool ? 'Arrived at school' : 'Pickup trip finished')
            : 'Pickup missed'
          : pickedUp
            ? (endsAtSchool ? 'On board, heading to school' : 'On board')
            : 'Bus on its way';
  const lastPickup =
    route?.order.reduce((last, { id }, i) => (pickedUpIds.includes(id) ? i : last), -1) ?? -1;
  // Server-side reroutes already measure ETAs from their new starting point.
  const elapsed = isDemo ? (route?.optimized.arrivalMinutes[lastPickup] ?? 0) : 0;
  const arrival = pickedUp ? route?.optimized.minutes : route?.optimized.arrivalMinutes[stopIndex];
  const eta =
    status === 'active' && endsAtSchool && Number.isFinite(arrival) ? Math.max(0, mins(arrival - elapsed)) : null;
  const notifications = [];
  if (status === 'done' && pickedUp && endsAtSchool) notifications.push('Student dropped off', 'Bus arrived at school');
  if (pickedUp) notifications.push('Student picked up');

  async function reload(childId = child.id) {
    setBusy(true);
    setError('');
    try {
      await refresh(childId);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="centered">
      <div className="row">
        <h2>Parent · {child.parent}</h2>
        <Button variant="sm" disabled={busy} onClick={() => reload()}>
          {busy ? 'Refreshing…' : 'Refresh status'}
        </Button>
      </div>
      {data.children?.length > 1 && <>
        <label htmlFor="parent-child">Student</label>
        <select id="parent-child" value={child.id} disabled={busy} onChange={(event) => reload(event.target.value)}>
          {data.children.map(record => <option key={record.id} value={record.id}>{record.name}</option>)}
        </select>
      </>}
      {isDemo && (
        <div className="banner">
          Trip updates are based on the demo driver checklist. Live GPS and push notifications are
          planned.
        </div>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="grid g2">
        <div className="card">
          <h3>{child.name}</h3>
          <p className="mu">
            {child.id} · Pickup: {child.area}
          </p>
          {driver && bus ? (
            <p>
              Driver: <b>{driver.name}</b> · {driver.phone}
              <br />
              Bus: <b>{bus.id}</b> ({bus.plate})
            </p>
          ) : (
            <p className="mu">Driver and bus assignment pending.</p>
          )}
        </div>
        <div className="card">
          <span className="mu">Trip status</span>
          <div className="big status">{state}</div>
          <p>
            {pickedUp && endsAtSchool ? 'ETA to school' : 'ETA to pickup'}: <b>{eta === null ? '—' : `≈ ${eta} min`}</b>
            {isDemo && (
              <>
                {' '}
                <span className="tag sim">Simulated</span>
              </>
            )}
          </p>
          {!isDemo && status === 'active' && <p className="mu">Estimate from the last route calculation.</p>}
        </div>
      </div>
      {route && (
        <div className="card spaced">
          <RouteMap route={route} hideStudentNames />
          <span className="tag sim">Schematic route</span>
        </div>
      )}
      <div className="card spaced">
        <h3>Notifications {isDemo && <span className="tag sim">Simulated</span>}</h3>
        {notifications.length ? (
          notifications.map((message) => (
            <div className="stop" key={message}>
              🔔 {message}
            </div>
          ))
        ) : (
          <p className="mu">No notifications yet.</p>
        )}
      </div>
    </div>
  );
}
