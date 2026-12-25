import { useEffect, useRef, useState } from 'react';
import { api, isDemo } from './api.js';
import { SCHOOL } from './data.js';
import { DirectionsLink, DriverRouteMap } from './DriverRouteMap.jsx';
import { RouteMap } from './RouteMap.jsx';
import { nextPickup, isFreshLocation } from './liveNavigation.js';
import { useFleetPublisher } from './useFleetPublisher.js';
import { useLiveDriverLocation } from './useLiveDriverLocation.js';
import { Icon } from './Brand.jsx';
import { Button, Modal, Stop, km, mins } from './ui.jsx';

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

export function DriverTrip({ data, onSaved, notify, refresh }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmFinish, setConfirmFinish] = useState(false);
  const [monitorEnabled, setMonitorEnabled] = useState(true);
  const [trafficCheck, setTrafficCheck] = useState(null);
  const working = useRef(false);
  const { driver, bus, trip } = data;
  const afternoon=trip?.type==='AFTERNOON';
  const stopAction=afternoon?'dropoff':'pickup';
  const actionLabel=afternoon?'drop-off':'pickup';
  const [boarding,setBoarding]=useState(false);
  useEffect(()=>{setBoarding(false);setMonitorEnabled(true);setTrafficCheck(null);},[trip?.id]);

  const tripId = trip?.id;
  const routeVersion = trip?.route?.version;
  const tripStatus = trip?.status;
  const navigating = !isDemo && Boolean(driver && bus && trip?.route) && tripStatus === 'active' && (!afternoon || !!trip.route.remainingOrder?.length);
  const gps = useLiveDriverLocation(tripId, navigating);
  useFleetPublisher(tripId, navigating, gps);
  // Reuse a recent device fix rather than wait for a second GPS lookup.
  const recentLocation = () => isFreshLocation(gps.latest.current)
    ? Promise.resolve(gps.latest.current) : currentDriverLocation();
  useEffect(() => {
    if (isDemo || !driver || !bus || !tripId || !navigating || !monitorEnabled) return;
    let cancelled = false;
    let timer;
    async function tick() {
      try {
        if (cancelled || document.hidden || working.current) return;
        const location = await recentLocation();
        // Manual actions take priority while the automatic GPS reading is pending.
        if (cancelled || document.hidden || working.current) return;
        if (!location) { setTrafficCheck({ status: 'gps_unavailable' }); return; }
        working.current = true;
        setBusy(true);
        try {
          const result = await api.checkTraffic(tripId, routeVersion, location);
          if (cancelled) return;
          setTrafficCheck(result.monitor);
          if (result.dashboard) onSaved(result.dashboard);
          if (['limit', 'not_configured', 'inactive'].includes(result.monitor.status)) setMonitorEnabled(false);
        } catch {
          if (!cancelled) setTrafficCheck({ status: 'unavailable' });
        } finally {
          working.current = false;
          setBusy(false);
        }
      } finally {
        if (!cancelled) timer = setTimeout(tick, checkIntervalMs);
      }
    }
    // No immediate duplicate request after starting, picking up, or rerouting.
    timer = setTimeout(tick, checkIntervalMs);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [tripId, tripStatus, routeVersion, monitorEnabled, onSaved, Boolean(driver), Boolean(bus)]);

  // Listen for parent absences and server-side route changes without requesting
  // Google routes or remounting the current navigation map.
  useEffect(() => {
    if (isDemo) return;
    let stopped = false;
    let timer;
    async function tick() {
      try {
        if (stopped || document.hidden || working.current) return;
        working.current = true;
        try { await refresh(undefined,tripId); } catch (failure) { if(failure.status===404) await refresh().catch(()=>{}); }
        finally { working.current = false; }
      } finally { if (!stopped) timer = setTimeout(tick, 15000); }
    }
    timer = setTimeout(tick,15000);
    return () => { stopped=true; clearTimeout(timer); };
  }, [tripId, routeVersion, tripStatus]);

  async function reload() {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try { await refresh(undefined,tripId); }
    catch (failure) { if(failure.status===404) await refresh().catch(e=>setError(e.message)); else setError(failure.message); }
    finally { working.current = false; setBusy(false); }
  }
  async function chooseTrip(id) {
    if(working.current)return;
    working.current=true;setBusy(true);setError('');
    try{await refresh(undefined,id||undefined);}catch(failure){setError(failure.message);}
    finally{working.current=false;setBusy(false);}
  }
  const history=!isDemo&&data.recentTrips?.length>0&&tripStatus!=='active'&&<details className="card spaced"><summary>Trip history</summary><div className="driver-history">{data.recentTrips.map(t=><button key={t.id} type="button" className="btn" disabled={busy} onClick={()=>chooseTrip(t.id)}>{t.date} · {t.type==='AFTERNOON'?'Afternoon drop-off':'Morning pickup'}</button>)}</div></details>;
  const selector=!isDemo && <label className="driver-trip-selector">Assigned trip
    <select value={tripId??''} disabled={busy||tripStatus==='active'} onChange={e=>chooseTrip(e.target.value)}>
      {!data.availableTrips?.some(t=>t.id===tripId)&&<option value={tripId??''}>{tripId?'Completed trip':'No upcoming trips assigned'}</option>}
      {(data.availableTrips??[]).map(t=><option key={t.id} value={t.id}>{t.date}{t.time?' · '+t.time:''} · {t.type==='AFTERNOON'?'Afternoon drop-off':'Morning pickup'} · {statuses[t.status]}</option>)}
    </select>
  </label>;
  if (!driver || !bus || !trip?.route) return <div className="centered driver"><h2>My trip</h2><div className="card">
    {selector}
    <p>No upcoming trips assigned.</p>
    <Button disabled={busy} onClick={reload}>Refresh trip</Button>
    {error && <p className="error" role="alert">{error}</p>}
  </div>{history}</div>;
  const { route, status, pickedUpIds } = trip;
  const endsAtSchool = route.endsAtSchool !== false;
  const school = route.school ?? SCHOOL;
  const count = route.order.filter(({ id }) => pickedUpIds.includes(id)).length;
  const next = nextPickup(route, pickedUpIds);
  const nextIndex = route.order.findIndex(({ id }) => id === next?.id);
  const nextTarget = next ?? (endsAtSchool ? school : undefined);

  async function rerouteNavigation(location, targetId) {
    if (working.current || !navigating || document.hidden) return null;
    working.current = true;
    setBusy(true);
    try {
      const result = await api.rerouteNavigation(tripId, routeVersion, targetId, location);
      if (result.status === 'route_changed' || result.status === 'inactive') await refresh(undefined,tripId);
      return result;
    } catch {
      return { status: 'unavailable' };
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  async function update(action, studentId) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      const needsLocation = !isDemo && ['start', 'pickup', 'dropoff', 'reroute'].includes(action);
      // For stop confirmations request a fresh device reading first. Fall back only
      // to a recent watch fix; the server can also use a validated recent fleet fix.
      let location;
      if(needsLocation){
        location=(afternoon||trip.route.deferred)?await currentDriverLocation():await recentLocation();
        if(!isFreshLocation(location)&&isFreshLocation(gps.latest.current))location=gps.latest.current;
      }
      onSaved(await api.updateTrip(action, studentId, trip.id, location, afternoon && boarding));
      setTrafficCheck(null);
      if (action === 'start' || action === 'reset') setMonitorEnabled(true);
      setConfirmFinish(false);
      notify(
        {
          start: 'Trip started',
          pickup: 'Marked as picked up',
          dropoff: 'Marked as dropped off',
          finish: 'Trip finished',
          reset: 'Trip reset. All students are waiting again.',
          reroute: 'Route regenerated for the remaining students.',
        }[action],
      );
    } catch (failure) {
      setError(failure.message);
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  return (
    <div className={`centered driver ${navigating ? 'driver-navigating' : ''}`}>
      <div className="row">
        <h2>My trip</h2>
        {!isDemo && <Button disabled={busy} onClick={reload}>Refresh trip</Button>}
      </div>
      <p className="mu">
        Bus {bus.id} · {afternoon?'Afternoon drop-off': 'Morning pickup'} · {school.n}{trip.date && ` · ${trip.date}`}{trip.scheduledTime&&` · ${trip.scheduledTime}`}
      </p>
      {selector}
      {data.absences?.length > 0 && <div className="banner"><b>Reported absences · {trip.date}</b><p>{data.absences.map(a=>a.name).join(', ')}. These students are excluded from the route.</p></div>}
      {!navigating && isDemo && <div className="banner">Demo trip · simulated estimates</div>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className={navigating ? 'card navigation-card' : 'card'}>
        {navigating && <div className="navigation-destination">
          <div className="navigation-destination-icon" aria-hidden="true"><Icon name={next?'home':'schools'} size={28}/></div>
          <div className="navigation-destination-text">
            <span className="mu">{next ? `Next ${actionLabel} · ${count + 1} of ${route.order.length}` : 'Final stop · School'}</span>
            <h3>{next?.name ?? school.n}</h3>
            {next?.area && <p className="mu">{next.area}</p>}
          </div>
          <span className="navigation-pickup-count">{count}/{route.order.length} {afternoon?'dropped off':'picked up'}</span>
        </div>}
        {route.deferred?<div className="schedule-route-wait"><Icon name="routes" size={32}/><b>Ready for departure</b><p className="mu">Traffic-aware route and ETA will be calculated when you start.</p></div>:afternoon&&status==='active'&&!next?<div className="dropoff-complete"><Icon name="home" size={34}/><h3>All drop-offs confirmed</h3><p>Every listed student has been dropped off. Finish the trip to save its history.</p><Button variant="pri" className="full" disabled={busy} onClick={()=>update('finish')}>Finish afternoon trip</Button></div>:<DriverRouteMap route={route} navigation={navigating} nextTarget={navigating ? nextTarget : undefined}
          liveLocation={gps.location} liveStatus={gps.status} tripId={tripId} busy={busy} tripError={error}
          onNavigationReroute={rerouteNavigation} onConfirmStop={() => update(next ? stopAction : 'finish', next?.id)} />}
        {navigating && (
          <>
            <div className="navigation-action-row">
              {next ? <Button variant="pri" className="full" disabled={busy} onClick={() => update(stopAction, next.id)}>Confirm {actionLabel} · {next.name}</Button>
                : <Button variant="pri" className="full" disabled={busy} onClick={() => update('finish')}>Finish trip at school</Button>}
            </div>
            <button className="navigation-reroute-link" type="button" disabled={busy} onClick={() => update('reroute')}>Regenerate remaining route</button>
            <p className="mu navigation-gps-status" role="status">
              {({
                active: 'Live GPS · sharing with school and authorized parents.',
                waiting: 'Waiting for device GPS. Allow location access.',
                unavailable: 'GPS unavailable · allow location access.',
                inaccurate: 'GPS accuracy is too low. Waiting for a better fix.',
                stale: 'GPS updates interrupted. Showing the last known location.',
                paused: 'GPS tracking paused while this page is hidden.',
              })[gps.status]}
              {gps.location && ` Last fix: ${new Date(gps.location.timestamp).toLocaleTimeString('en-JO', { timeZone: 'Asia/Amman', hour: '2-digit', minute: '2-digit', second: '2-digit' })} · ±${Math.round(gps.location.accuracy)} m.`}
            </p>
          </>
        )}
        <div className="grid driver-stats">
          <div>
            <span className="mu">{status === 'active' ? 'Remaining distance (last plan)' : 'Distance'}</span>
            <div className="big">{route.deferred?'—':km(route.optimized.km)+' km'}</div>
          </div>
          <div>
            <span className="mu">{status === 'active' ? 'Remaining duration (last plan)' : 'Duration'}</span>
            <div className="big">{route.deferred?'—':mins(route.optimized.minutes)+' min'}</div>
          </div>
          <div>
            <span className="mu">Status</span>
            <div className="big status">{statuses[status]}</div>
          </div>
        </div>
        {!isDemo && navigating && (
          <div className="next-stop">
            <label className="check">
              <input type="checkbox" checked={monitorEnabled} disabled={busy} onChange={event => setMonitorEnabled(event.target.checked)} />
              Automatic traffic monitoring
            </label>
            <details className="route-details"><summary>Monitoring details</summary><p>Checks traffic every two minutes while open. Major delays can trigger rerouting and additional Google API requests.</p></details>
            <p className="mu" role="status">{trafficCheck ? monitorMessages[trafficCheck.status] || 'Traffic check complete.' : monitorEnabled ? 'Waiting for the next traffic check.' : 'Automatic monitoring is off.'}</p>
            {trafficCheck?.checkedAt && (
              <p className="mu map-legend">
                Last check: {new Date(trafficCheck.checkedAt).toLocaleTimeString('en-JO', { timeZone: 'Asia/Amman', hour: '2-digit', minute: '2-digit' })}
                {' · '}Delay: {mins(trafficCheck.trafficDelaySeconds / 60)} min
                {' · '}Checks: {trafficCheck.checks}/{trafficCheck.maxChecks}
              </p>
            )}
          </div>
        )}
        {status === 'idle' && (
          <div>
            {afternoon&&<label className="check"><input type="checkbox" checked={boarding} onChange={e=>setBoarding(e.target.checked)}/>I confirm all listed students are on board at school.</label>}
            <Button
              variant="pri"
              className="full"
              disabled={busy || (afternoon&&!boarding) || !route.order.length || (!isDemo && trip.date !== data.today)}
              onClick={() => update('start')}
            >
              {afternoon?'Start afternoon drop-off':'Start morning pickup'}
            </Button>
          </div>
        )}
        {status === 'active' && !navigating && (next || endsAtSchool) && (
          <div className="next-stop row">
            <div>
              <span className="mu">
                {next ? `Next ${actionLabel} · Stop ${nextIndex + 1}` : 'Next stop · School drop-off'}
              </span>
              <div>
                <b>{next?.name ?? school.n}</b>
              </div>
              {next?.area && <span className="mu">{next.area}</span>}
            </div>
            <DirectionsLink destination={next ?? route.path.at(-1)} />
          </div>
        )}
        {status === 'active' && !isDemo && !navigating && !afternoon && (
          <p>
            <Button className="full" disabled={busy} onClick={() => update('reroute')}>
              Regenerate route for remaining students
            </Button>
          </p>
        )}
        {status === 'active' && !afternoon && (!navigating || next) && (
          <p>
            <Button
              variant={navigating ? '' : 'pri'}
              className="full"
              disabled={busy}
              onClick={() => {
                if (count < route.order.length) setConfirmFinish(true);
                else update('finish');
              }}
            >
              Finish Trip
            </Button>
          </p>
        )}
        {status === 'done' && (
          <p>
            <Button className="full" disabled={busy} onClick={() => isDemo?update('reset'):chooseTrip()}>
              {isDemo?'Start new trip':data.availableTrips?.length?'Go to next trip':'Back to upcoming trips'}
            </Button>
          </p>
        )}
      </div>
      {navigating ? (
        <div className="external-directions spaced">
          {nextTarget && <DirectionsLink destination={nextTarget} />}
        </div>
      ) : <div className="card spaced">
        <h3>
          {afternoon?'Drop-off':'Pickup'} checklist ({count}/{route.order.length})
        </h3>
        {route.order.map((student, i) => {
          const pickedUp = pickedUpIds.includes(student.id);
          return (
            <Stop key={student.id} number={i + 1} student={student}>
              {pickedUp ? (
                <span className="tag ok">✓ {afternoon?'Dropped off':'Picked up'}</span>
              ) : status === 'active' ? (
                <Button
                  variant="sm pri"
                  disabled={busy}
                  aria-label={`Confirm ${actionLabel} for ${student.name}`}
                  onClick={() => update(stopAction, student.id)}
                >
                  {afternoon?'Drop off':'Pick up'}
                </Button>
              ) : (
                <span className={status === 'done' ? 'tag sim' : 'tag'}>
                  {status === 'done' ? 'Missed' : afternoon?'Awaiting drop-off':'Waiting'}
                </span>
              )}
            </Stop>
          );
        })}
        {endsAtSchool && <Stop number="S" student={{ name: school.n, area: 'School drop-off' }} />}
      </div>}
      {history}
      {confirmFinish && (
        <Modal
          title="Finish trip?"
          busy={busy}
          onClose={() => {
            setConfirmFinish(false);
            setError('');
          }}
        >
          <p className="mu">Some students are still marked as waiting. Finish the run anyway?</p>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <div className="row modal-actions">
            <Button
              disabled={busy}
              onClick={() => {
                setConfirmFinish(false);
                setError('');
              }}
            >
              Cancel
            </Button>
            <Button variant="pri" disabled={busy} onClick={() => update('finish')}>
              Finish anyway
            </Button>
          </div>
        </Modal>
      )}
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
