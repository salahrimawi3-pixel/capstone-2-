import { useEffect, useMemo, useRef, useState } from 'react';
import { api, isDemo } from './api.js';
import { googleMapsConfigured, googleMapId, loadLibraries, authFailureEvent } from './DriverRouteMap.jsx';
import { SCHOOL } from './data.js';
import { Button, Table } from './ui.jsx';
import { agedFleet, summarizeAnalytics } from './analyticsMetrics.js';

const fmt = (value, decimals = 1) => value == null ? '—' : Number(value).toLocaleString('en-JO', { maximumFractionDigits: decimals });
const duration = seconds => seconds == null ? '—' : fmt(seconds / 60) + ' min';
const distance = meters => meters == null ? '—' : fmt(meters / 1000) + ' km';
const percentage = n => n == null ? '—' : fmt(n) + '%';
const statusLabels = { live: 'Live GPS', stale: 'Last known', unavailable: 'Waiting for GPS', idle: 'No active trip' };
const clock = ms => new Date(ms).toLocaleTimeString('en-JO', { timeZone: 'Asia/Amman', hour: '2-digit', minute: '2-digit', second: '2-digit' });

function Stat({ label, value, note, positive }) {
  return <div className="card analytics-stat"><span className="mu">{label}</span><strong className={positive == null ? '' : positive ? 'analytics-positive' : 'analytics-negative'}>{value}</strong>{note && <small className="mu">{note}</small>}</div>;
}

function FleetMap({ buses, selected, onSelect }) {
  const host = useRef(null);
  const map = useRef(null);
  const markers = useRef(new Map());
  const libs = useRef(null);
  const centered = useRef(false);
  const latest = useRef(buses);
  latest.current = buses;
  const select = useRef(onSelect);
  select.current = onSelect;
  const [status, setStatus] = useState(googleMapsConfigured ? 'loading' : 'unavailable');
  const [fitCount, setFitCount] = useState(0);

  useEffect(() => {
    if (!googleMapsConfigured || !host.current) return;
    let alive = true;
    const fail = () => { if (alive) setStatus('unavailable'); };
    window.addEventListener(authFailureEvent, fail);
    loadLibraries().then(all => {
      if (!alive) return;
      libs.current = all;
      const [{ Map }] = all;
      map.current = new Map(host.current, {
        center: { lat: SCHOOL.lat, lng: SCHOOL.lng }, zoom: 12, mapId: googleMapId,
        streetViewControl: false, mapTypeControl: false, fullscreenControl: true,
      });
      setStatus('ready');
    }).catch(fail);
    return () => {
      alive = false;
      window.removeEventListener(authFailureEvent, fail);
      for (const item of markers.current.values()) { item.listener?.remove(); item.marker.map = null; }
      markers.current.clear(); map.current = null;
    };
  }, []);

  function fitFleet() {
    const visible = latest.current.filter(bus => bus.location);
    if (!map.current || !libs.current || !visible.length) return;
    if (visible.length === 1) {
      map.current.setCenter(visible[0].location); map.current.setZoom(15);
    } else {
      const bounds = new libs.current[2].LatLngBounds();
      visible.forEach(bus => bounds.extend({ lat: bus.location.lat, lng: bus.location.lng }));
      map.current.fitBounds(bounds, 65);
    }
  }

  useEffect(() => {
    if (status !== 'ready' || !map.current || !libs.current) return;
    const [, { AdvancedMarkerElement }] = libs.current;
    const visible = buses.filter(bus => bus.location);
    const ids = new Set(visible.map(bus => bus.id));
    for (const [id, item] of markers.current) if (!ids.has(id)) {
      item.listener?.remove(); item.marker.map = null; markers.current.delete(id);
    }
    for (const bus of visible) {
      let item = markers.current.get(bus.id);
      if (!item) {
        const badge = document.createElement('span');
        badge.className = 'fleet-marker';
        const marker = new AdvancedMarkerElement({ map: map.current, anchorLeft: '-50%', anchorTop: '-50%' });
        marker.append(badge);
        const listener = marker.addListener('click', () => select.current(bus.id));
        item = { marker, badge, listener };
        markers.current.set(bus.id, item);
      }
      item.marker.position = { lat: bus.location.lat, lng: bus.location.lng };
      item.marker.title = `Bus ${bus.id} · ${statusLabels[bus.tracking]}`;
      item.marker.zIndex = selected === bus.id ? 100 : 10;
      item.badge.textContent = 'Bus ' + bus.id;
      item.badge.className = 'fleet-marker ' + (bus.tracking === 'stale' ? 'fleet-marker-stale' : 'fleet-marker-live') + (selected === bus.id ? ' fleet-marker-selected' : '');
    }
    if (!centered.current && visible.length) { centered.current = true; fitFleet(); }
  }, [buses, status, selected]);
  useEffect(() => { if (fitCount && status === 'ready') fitFleet(); }, [fitCount, status]);
  useEffect(() => {
    const bus = latest.current.find(item => item.id === selected);
    if (status === 'ready' && bus?.location && map.current) {
      map.current.panTo({ lat: bus.location.lat, lng: bus.location.lng }); map.current.setZoom(15);
    }
  }, [selected, status]);
  return <div>
    <div className="row fleet-map-toolbar"><span className="mu">{buses.filter(bus => bus.location).length} buses with recent locations</span>
      <Button variant="sm" disabled={status !== 'ready' || !buses.some(bus => bus.location)} onClick={() => { onSelect(null); setFitCount(count => count + 1); }}>Fit fleet</Button></div>
    <div className="fleet-map-container">
      <div ref={host} className="fleet-map" role="region" aria-label="Live bus locations on the map" />
      {status !== 'ready' && <div className="fleet-map-message">{status === 'loading' ? 'Loading map…' : 'Google Maps unavailable. Bus tracking details remain visible in the list.'}</div>}
      {status === 'ready' && !buses.some(bus => bus.location) && <div className="fleet-map-empty">No recent GPS positions. Start a driver trip and allow location access.</div>}
    </div>
    <div className="fleet-legend"><span><i className="fleet-dot live"/> Live GPS</span><span><i className="fleet-dot stale"/> Last known (not live)</span></div>
  </div>;
}

function FleetSection() {
  const [snapshot, setSnapshot] = useState(null);
  const [receivedAt, setReceivedAt] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);
  const refreshRef = useRef(null);

  useEffect(() => {
    let disposed = false, busy = false, timer;
    async function tick() {
      if (disposed || document.hidden || busy) return;
      busy = true; clearTimeout(timer);
      try {
        const result = await api.fleet();
        if (!disposed) { const stamp = Date.now(); setSnapshot(result); setReceivedAt(stamp); setNow(stamp); setError(''); }
      } catch (failure) { if (!disposed) setError(failure.message); }
      finally { busy = false; if (!disposed) timer = setTimeout(tick, 15000); }
    }
    function visible() { clearTimeout(timer); if (!document.hidden) tick(); }
    refreshRef.current = tick;
    tick();
    const clockTimer = setInterval(() => setNow(Date.now()), 5000);
    document.addEventListener('visibilitychange', visible);
    return () => { disposed = true; clearTimeout(timer); clearInterval(clockTimer); document.removeEventListener('visibilitychange', visible); };
  }, []);
  const buses = useMemo(() => agedFleet(snapshot, now - receivedAt), [snapshot, now, receivedAt]);
  const active = buses.filter(bus => bus.tripId != null);
  return <section className="card analytics-section">
    <div className="row"><div><h3>Live fleet tracking</h3><p className="mu">Updates every 15 seconds while open</p></div><Button onClick={() => refreshRef.current?.()}>Refresh</Button></div>
    <div className="fleet-summary">
      <span><strong>{buses.length}</strong> buses</span><span><strong>{active.length}</strong> active trips</span><span><strong>{buses.filter(bus => bus.tracking === 'live').length}</strong> GPS live</span><span><strong>{active.reduce((n, bus) => n + bus.picked, 0)}</strong> student stops served</span>
    </div>
    {receivedAt > 0 && <p className="mu fleet-timestamp">Updated: {clock(receivedAt)}</p>}
    {error && <p className="error" role="alert">Fleet connection: {error}. Older fixes will be marked stale.</p>}
    <div className="fleet-layout">
      <FleetMap buses={buses} selected={selected} onSelect={setSelected} />
      <div className="fleet-list" aria-label="Bus status">
        {!snapshot && <p className="mu">Waiting for fleet data…</p>}
        {snapshot && !buses.length && <p className="mu">No active registered buses.</p>}
        {buses.map(bus => <button type="button" key={bus.id} className={`fleet-list-item ${selected === bus.id ? 'fleet-list-selected' : ''}`} onClick={() => setSelected(bus.id)}>
          <span className="row"><strong>Bus {bus.id} · {bus.plate}</strong><span className={`fleet-state ${bus.tracking}`}>{statusLabels[bus.tracking]}</span></span>
          <span className="mu">{bus.driver || 'Unassigned driver'} · {bus.school || 'School'}</span>
          {bus.tripId && <><span className="fleet-progress"><span style={{ width: Math.min(100, bus.total ? bus.picked / bus.total * 100 : 0) + '%' }}/></span>
            <span>{bus.type==='AFTERNOON'?'Afternoon':'Morning'} · {bus.picked}/{bus.total} {bus.type==='AFTERNOON'?'dropped off':'picked up'} · {bus.pending} pending</span></>}
          {bus.location && <small className="mu">Fix {clock(bus.location.timestamp)} · ±{Math.round(bus.location.accuracy)} m</small>}
          {!bus.location && <small className="mu">No recent GPS location</small>}
        </button>)}
      </div>
    </div>
    <details className="route-details"><summary>Tracking details</summary><p>Locations are shown only for active trips. Tracking pauses when the driver’s page is closed or in the background.</p></details>
  </section>;
}

function CompareBars({ label, manual, optimized, format }) {
  const max = Math.max(1, manual, optimized);
  return <div className="analytics-compare">
    <h4>{label}</h4>
    {[['Manual order', manual, 'manual'], ['Optimized order', optimized, 'optimized']].map(([name, value, kind]) =>
      <div key={kind}><div className="row"><span>{name}</span><strong>{format(value)}</strong></div>
        <div className="analytics-bar-track"><div className={`analytics-bar ${kind}`} style={{ width: value / max * 100 + '%' }}/></div>
      </div>)}
  </div>;
}

export function PerformanceAnalytics({ data }) {
  const [days, setDays] = useState(30);
  const [bus, setBus] = useState('');
  const [type,setType]=useState('');
  const [report, setReport] = useState(null);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    if (isDemo) return;
    let alive = true;
    setLoading(true); setReport(null); setError('');
    api.analytics(days, bus).then(result => { if (alive) setReport(result); })
      .catch(failure => { if (alive) setError(failure.message); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [days, bus, refresh]);
  if (isDemo) return <div className="card"><h2>Performance analytics</h2><p>Connect the production backend to see real route comparisons and driver GPS. Demo positions are not shown as live.</p></div>;
  const trips = (report?.trips ?? []).filter(t=>!type||t.type===type);
  const totals = summarizeAnalytics(trips);
  const earlyDropoffs=trips.filter(row=>row.unconfirmedDropoffs>0);
  const has = totals.comparable > 0;
  const tracked = trips.filter(row=>row.routingUsage);
  const matrixElements = tracked.reduce((total,row)=>total+row.routingUsage.matrixElements,0);
  const routingCost = tracked.reduce((total,row)=>total+row.routingUsage.estimatedUsd,0);
  return <div className="analytics-page">
    <div className="row"><h2>Performance analytics</h2></div>
    <FleetSection />
    <section className="card analytics-section">
      <div className="row analytics-filter-row"><div><h3>Optimization results</h3><p className="mu">{report ? `${report.from} – ${report.to} · ${totals.comparable}/${totals.count} comparable plans` : 'Saved full-trip plans'}</p></div>
        <div className="analytics-filters">
          <label>Period<select value={days} onChange={event => setDays(Number(event.target.value))}><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option><option value={90}>Last 90 days</option></select></label>
          <label>Bus<select value={bus} onChange={event => setBus(event.target.value)}><option value="">All buses</option>{data.buses.map(item => <option key={item.id} value={item.id}>Bus {item.id} · {item.plate}</option>)}</select></label>
          <label>Trip type<select value={type} onChange={e=>setType(e.target.value)}><option value="">All trips</option><option value="MORNING">Morning</option><option value="AFTERNOON">Afternoon</option></select></label>
          <Button onClick={() => setRefresh(n => n + 1)} disabled={loading}>Refresh</Button>
        </div>
      </div>
      {error ? <p className="error" role="alert">{error}</p> : loading ? <p className="mu" role="status">Loading trip performance…</p> : <>
        <div className="grid g4 analytics-kpis">
          <Stat label="Time saved (estimated)" value={has ? duration(totals.deltaS) : '—'} note={has ? percentage(totals.timePercent) + ' reduction' : 'No comparable plans'} positive={has ? totals.deltaS >= 0 : null}/>
          <Stat label="Distance saved (estimated)" value={has ? distance(totals.deltaM) : '—'} note={has ? percentage(totals.distancePercent) + ' reduction' : 'No comparable plans'} positive={has ? totals.deltaM >= 0 : null}/>
          <Stat label="Fuel saved (estimated)" value={has ? fmt(totals.fuelLiters) + ' L' : '—'} note="Assumes 0.28 L per km" positive={has ? totals.deltaM >= 0 : null}/>
          <Stat label="Finished trips" value={totals.completed} note={earlyDropoffs.length?earlyDropoffs.length+' with unconfirmed drop-offs':totals.count + ' trips in selected period'}/>
        </div>
        {has ? <div className="grid g2"><CompareBars label="Total planned travel time" manual={totals.manualSeconds} optimized={totals.optimizedSeconds} format={duration}/><CompareBars label="Total planned road distance" manual={totals.manualMeters} optimized={totals.optimizedMeters} format={distance}/></div> :
          <p className="mu">Save an optimized trip to see estimated savings.</p>}
        <p className="mu">Estimated savings compare the original planned routes before pickups and reroutes.</p>
        <div className="analytics-summary"><span>Completed-trip student stops <strong>{totals.completedStops}/{totals.scheduledStops}</strong></span><details className="route-details"><summary>Routing activity</summary><p>{totals.trafficChecks} traffic checks · {totals.trafficReroutes} reoptimization attempts · {totals.navigationRequests} wrong-turn requests (including failed attempts)</p></details></div>
        <h3 className="spaced">Routing API usage</h3>
        <div className="grid g2">
          <Stat label="Matrix elements (today)" value={report?.dailyMatrix?report.dailyMatrix.used.toLocaleString()+' / '+report.dailyMatrix.limit.toLocaleString():'—'} note="All matrix reservations including previews · Amman day"/>
          <Stat label="Estimated Routes API cost" value={tracked.length?'$'+routingCost.toFixed(2):'—'} note={tracked.length+' tracked trips · '+matrixElements.toLocaleString()+' matrix elements'}/>
        </div>
        <p className="mu">Conservative estimate before free allowances, credits or discounts. Reservations include failed attempts; excludes map loads and discarded previews from trip totals. Google Cloud Billing is the actual bill.</p>
                <h3 className="spaced">Trip performance</h3>
        <div className="sc">{trips.length ? <Table columns={[
          ['Trip', 'id'], ['Date', 'date'], ['Bus', 'bus'], ['Trip type','typeText'], ['Status', 'status'], ['Stops', 'stops'], ['Unconfirmed drop-offs','unconfirmedDropoffs'],
          ['Manual km', 'manualKm'], ['Optimized km', 'optimizedKm'], ['Manual min', 'manualMin'], ['Optimized min', 'optimizedMin'],
          ['Saved min', 'saved'], ['Actual elapsed min', 'actual'], ['Matrix elements / allowance', 'matrixUsage'], ['Est. Routes cost', 'routingCost'], ['Algorithm', 'algorithm'], ['Source', 'source']
        ]} rows={trips.map(row => ({ ...row, typeText:row.type==='AFTERNOON'?'Afternoon':'Morning',manualKm: row.comparable ? fmt(row.manualMeters / 1000) : '—',
          optimizedKm: row.comparable ? fmt(row.optimizedMeters / 1000) : '—', manualMin: row.comparable ? fmt(row.manualSeconds / 60) : '—',
          optimizedMin: row.comparable ? fmt(row.optimizedSeconds / 60) : '—',
          saved: row.comparable ? fmt((row.manualSeconds - row.optimizedSeconds) / 60) : '—',
          actual: row.actualSeconds == null ? '—' : fmt(row.actualSeconds / 60),
          matrixUsage: row.routingUsage?row.routingUsage.matrixElements+' / '+row.routingUsage.matrixLimit:'—',
          routingCost:row.routingUsage?'$'+row.routingUsage.estimatedUsd.toFixed(2):'—' }))} /> : <p className="mu">No trips in this period.</p>}</div>
      </>}
    </section>
  </div>;
}
