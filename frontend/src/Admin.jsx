import { useEffect, useState } from 'react';
import { api, isDemo, usesOptimizer } from './api.js';
import { AREAS, SCHOOL, TRAFFIC_LEVELS } from './data.js';
import { DriverRouteMap } from './DriverRouteMap.jsx';
import { PickupMap } from './PickupMap.jsx';
import { benchmarkRouteEngine } from './routeEngine.js';
import { Icon } from './Brand.jsx';
import { Button, Metrics, Modal, Table, km, mins, percent } from './ui.jsx';

const columns = {
  students: [
    ['ID', 'id'],
    ['Name', 'name'],
    ['Pickup', 'area'],
    ['Parent', 'parent'],
    ['Bus', 'bus'],
  ],
  drivers: [
    ['ID', 'id'],
    ['Name', 'name'],
    ['Email', 'email'],
    ['Phone', 'phone'],
    ['Bus', 'bus'],
  ],
  buses: [
    ['ID', 'id'],
    ['Plate', 'plate'],
    ['Capacity', 'cap'],
    ['School', 'start'],
    ['Driver','driverName'],
  ],
  schools: [['ID','id'],['School','name'],['Address','address'],['Start','startTime'],['End','endTime']],
  parents: [['ID', 'id'], ['Name', 'name'], ['Email', 'email'], ['Phone', 'phone'], ['Linked students', 'children']],
  history: [
    ['ID', 'id'],
    ['Date', 'date'],
    ['Trip type','typeLabel'],
    ['Departure','scheduledTime'],
    ['Bus', 'bus'],
    ['Stops', 'stops'],
    ['Km', 'km'],
    ['Min', 'min'],
    ['Planning', 'by'],
    ['Status', 'status'],
  ],
};

export function Overview({ data }) {
  const { students, drivers, buses, history } = data;
  const maximum = Math.max(1, ...history.map(({ km }) => km));
  return (
    <>
      <h2>Overview</h2>
      <Metrics
        items={[
          ['Total students', students.length],
          ['Registered drivers', drivers.length],
          ['Registered buses', buses.length],
          ['Saved trips', history.length],
        ]}
      />
      <div className="grid g2 spaced">
        <div className="card">
          <div className="row">
            <h3>Route distance per trip (km)</h3>
            {isDemo && <span className="tag sim">Sample data</span>}
          </div>
          {history.length === 0 && <p className="mu">Saved trips will appear here.</p>}
          {[...history].filter(h=>h.km!=null).reverse().map((item) => (
            <div className="chart-row" key={item.id}>
              {item.date} · {item.type==='AFTERNOON'?'Afternoon':'Morning'}: {item.km}
              <div
                className={`bar ${item.by === 'Manual' ? 'manual' : ''}`}
                style={{ width: `${(item.km / maximum) * 100}%` }}
              />
            </div>
          ))}
        </div>
        <div className="card sc">
          <h3>Recent trips</h3>
          {history.length ? <Table columns={columns.history.filter(([label])=>['Date','Trip type','Bus','Stops','Km','Status'].includes(label))} rows={history.slice(0,5).map(h=>({...h,km:h.km??'—',typeLabel:h.type==='AFTERNOON'?'Afternoon':'Morning'}))}/> : <p className="mu">No trips saved yet.</p>}
        </div>
      </div>
    </>
  );
}

function BusOptions({ buses }) {
  return buses.map(({ id }) => <option key={id}>{id}</option>);
}

function RecordForm({ editor, buses, schools, drivers, parents, onClose, onSaved, notify }) {
  const { type, row, deleting } = editor;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const student = type === 'students';
  const driver = type === 'drivers';
  const parent = type === 'parents';
  const school = type === 'schools';
  const account = driver || parent;
  const singular = student ? 'student' : driver ? 'driver' : parent ? 'parent' : school?'school':'bus';
  const title = `${deleting ? 'Delete' : row ? 'Edit' : 'Add'} ${singular}`;
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const value = field => String(form.get(field) ?? '').trim();
    setBusy(true);
    setError('');
    try {
      let result;
      if (deleting) result = await api.deleteRecord(type, row.id);
      else if (student) {
        const area = value('area');
        const [lat, lng] = isDemo ? (row?.area === area ? [row.lat, row.lng] : AREAS[area]) : [Number(value('lat')), Number(value('lng'))];
        const parentIds = form.getAll('parentIds').map(String);
        if (!isDemo && !parentIds.length) throw new Error('Select at least one parent.');
        result = await api.saveStudent({ id: row?.id, name: value('name'), area, lat, lng, parent: value('parent'),
          parentIds, parentId: parentIds[0], bus: value('bus') });
      } else if (account) {
        const body = { id: row?.id, name: value('name'), email: value('email'), phone: value('phone'), password: form.get('password') };
        result = driver ? await api.saveDriver({ ...body, bus: value('bus') }) : await api.saveParent(body);
      } else if(school) {
        result=await api.saveSchool({id:row?.id,name:value('name'),address:value('address'),lat:Number(value('lat')),lng:Number(value('lng')),startTime:value('startTime'),endTime:value('endTime')});
      } else {
        result = await api.saveBus({ id: row?.id, plate: value('plate'), cap: Number(value('cap')), schoolId: value('schoolId'), driverId:value('driverId') });
      }
      onSaved(result);
      onClose();
      notify(`${singular[0].toUpperCase()}${singular.slice(1)} ${deleting ? 'removed' : 'saved'}`);
    } catch (failure) { setError(failure.message); setBusy(false); }
  }
  return <Modal title={title} onClose={onClose} busy={busy}>
    <form onSubmit={submit}>
      {deleting ? <p className="mu">Remove {row.name ?? row.plate} ({row.id})? Existing trip history will be retained. Records linked to planned or active trips may need to be reassigned first.</p> : <>
        <label htmlFor="record-name">{school?'School name':account || student ? 'Full name' : 'Plate number'}</label>
        <input id="record-name" name={account || student || school ? 'name' : 'plate'} defaultValue={row?.name ?? row?.plate ?? ''} required />
        {student && <>
          <label htmlFor="record-area">Pickup location</label>
          {isDemo ? <>
            <select id="record-area" name="area" defaultValue={row?.area}>
              {row?.area && !AREAS[row.area] && <option>{row.area}</option>}
              {Object.keys(AREAS).map(area => <option key={area}>{area}</option>)}
            </select>
            <label htmlFor="record-parent">Parent name</label>
            <input id="record-parent" name="parent" defaultValue={row?.parent ?? ''} required />
          </> : <>
            <input id="record-area" name="area" defaultValue={row?.area ?? ''} required />
            <label htmlFor="record-lat">Latitude</label>
            <input id="record-lat" name="lat" type="number" step="any" min="29" max="33.5" defaultValue={row?.lat} required />
            <label htmlFor="record-lng">Longitude</label>
            <input id="record-lng" name="lng" type="number" step="any" min="34.8" max="39.4" defaultValue={row?.lng} required />
            <fieldset className="guardian-options">
              <legend>Linked parent accounts</legend>
              {parents.map(person => <label key={person.id} className="check">
                <input type="checkbox" name="parentIds" value={person.id}
                  defaultChecked={(row?.parentIds ?? [row?.parentId]).includes(person.id)} />
                {person.name} <span className="mu">{person.email}</span>
              </label>)}
            </fieldset>
          </>}
        </>}
        {account && <>
          <label htmlFor="record-phone">Phone</label>
          <input id="record-phone" name="phone" type="tel" defaultValue={row?.phone ?? ''} required />
          <label htmlFor="record-email">Login email</label>
          <input id="record-email" name="email" type="email" defaultValue={row?.email ?? ''} required={!isDemo} />
          {!isDemo && <>
            <label htmlFor="record-password">{row ? 'New password (optional)' : 'Initial password'}</label>
            <input id="record-password" name="password" type="password" autoComplete="new-password" minLength={8} required={!row} />
          </>}
          {parent && row && <p className="mu">Linked students: {row.children || 'None'}. Manage guardian links in Students.</p>}
        </>}
        {(student || driver) && <>
          <label htmlFor="record-bus">Bus</label>
          <select id="record-bus" name="bus" defaultValue={row?.bus ?? ''} required={student}>
            <option value="">{student ? 'Choose a bus' : 'Unassigned'}</option>
            <BusOptions buses={driver && !isDemo ? buses.filter(bus => bus.driverId == null || bus.id === row?.bus) : buses} />
          </select>
        </>}
        {school && <>
          <label htmlFor="school-address">Address</label><input id="school-address" name="address" defaultValue={row?.address??''} required maxLength={250}/>
          <label htmlFor="school-lat">Latitude</label><input id="school-lat" name="lat" type="number" step="any" min="29" max="33.5" defaultValue={row?.lat} required/>
          <label htmlFor="school-lng">Longitude</label><input id="school-lng" name="lng" type="number" step="any" min="34.8" max="39.4" defaultValue={row?.lng} required/>
          <label htmlFor="school-start">School starts</label><input id="school-start" name="startTime" type="time" defaultValue={row?.startTime??'07:30'} required/>
          <label htmlFor="school-end">School ends</label><input id="school-end" name="endTime" type="time" defaultValue={row?.endTime??'14:00'} required/>
        </>}
        {!student && !account && !school && <>
          {!isDemo && <>
            <label htmlFor="bus-school">School</label>
            <select id="bus-school" name="schoolId" defaultValue={row?.schoolId ?? schools[0]?.id ?? ''} required>
              {schools.map(school => <option key={school.id} value={school.id}>{school.name}</option>)}
            </select>
          </>}
          <label htmlFor="bus-driver">Assigned driver</label>
          <select id="bus-driver" name="driverId" defaultValue={String(row?.driverId??'')}>
            <option value="">Unassigned</option>
            {drivers.map(d=><option key={d.id} value={d.id} disabled={Boolean(d.bus && d.bus!==row?.id)}>{d.name}{d.bus&&d.bus!==row?.id?' · Already assigned':''}</option>)}
          </select>
          <label htmlFor="record-capacity">Capacity</label>
          <input id="record-capacity" name="cap" type="number" min="1" max="999" step="1" defaultValue={row?.cap ?? 30} required />
        </>}
      </>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row modal-actions">
        <Button onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant="pri" className={deleting ? 'delete' : ''} type="submit" disabled={busy}>{busy ? 'Working…' : deleting ? 'Delete' : 'Save'}</Button>
      </div>
    </form>
  </Modal>;
}

export function Records({ type, data, onSaved, notify }) {
  const [query, setQuery] = useState('');
  const [editor, setEditor] = useState(null);
  const student = type === 'students';
  const title = type[0].toUpperCase() + type.slice(1);
  const rows = (data[type] ?? []).map(row=>type==='buses'?{...row,driverName:data.drivers.find(d=>String(d.id)===String(row.driverId))?.name??'Unassigned'}:row).filter(row => [row.id, row.name, row.plate, row.area, row.email, row.phone, row.children, row.bus,row.address,row.driverName,row.start].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const blocked = (type==='buses'&&!isDemo&&!(data.schools??[]).length) || student && (!data.buses.length || (!isDemo && !(data.parents ?? []).length));
  return <>
    <div className="row"><h2>{title}</h2><Button variant="pri" onClick={() => setEditor({ type })} disabled={blocked}>+ Add {type === 'buses' ? 'bus' : type.slice(0, -1)}</Button></div>
    {blocked && <p className="mu">{type==='buses'?'Add a school before registering a bus.':'Add a bus and a parent account before registering a student.'}</p>}
    <p><input aria-label={`Search ${type}`} className="record-search" placeholder={`Search ${type}`} value={query} onChange={event => setQuery(event.target.value)} /></p>
    <div className="card sc">
      {rows.length ? <Table columns={columns[type]} rows={rows} actions={row => <div className="actions">
        <Button variant="sm" onClick={() => setEditor({ type, row })}>Edit</Button>
        <Button variant="sm dng" onClick={() => setEditor({ type, row, deleting: true })}>Delete</Button>
      </div>} /> : <p className="mu">No {type} match your search.</p>}
    </div>
    {editor && <RecordForm editor={editor} buses={data.buses} schools={data.schools ?? []} drivers={data.drivers??[]} parents={data.parents ?? []}
      onClose={() => setEditor(null)} onSaved={onSaved} notify={notify} />}
  </>;
}

function RouteComparison({ route, onSave, saved, busy }) {
  const { manual, optimized } = route;
  const distance = percent(manual.km, optimized.km);
  const time = percent(manual.minutes, optimized.minutes);
  return (
    <div className="card sc">
      <h3>Manual vs optimized</h3>
      <Table
        columns={[
          ['Metric', 'metric'],
          ['Manual', 'manual'],
          ['Optimized', 'optimized'],
        ]}
        rows={[
          {
            id: 'distance',
            metric: 'Distance',
            manual: `${km(manual.km)} km`,
            optimized: `${km(optimized.km)} km`,
          },
          {
            id: 'time',
            metric: 'Time',
            manual: `${mins(manual.minutes)} min`,
            optimized: `${mins(optimized.minutes)} min`,
          },
        ]}
      />
      <p>
        Distance saved: <b>{km(manual.km - optimized.km)} km</b> ({km(distance)}%)
        <br />
        Time saved: <b>{mins(manual.minutes - optimized.minutes)} min</b> ({km(time)}%)
        <span className="estimate-note">Estimated savings</span>
      </p>
      <Button variant="pri" onClick={onSave} disabled={busy || saved}>
        {saved ? 'Trip saved' : 'Save & assign trip'}
      </Button>
    </div>
  );
}

export function Routes({ data, onSaved, notify }) {
  const [busId, setBusId] = useState(data.buses[0]?.id ?? '');
  const [date, setDate] = useState(data.today ?? '');
  const [tripType,setTripType]=useState('MORNING');
  const afternoon=tripType==='AFTERNOON';
  const [traffic, setTraffic] = useState(0.2);
  const [excluded, setExcluded] = useState([]);
  const [plan, setPlan] = useState(null);
  const [seed, setSeed] = useState(1);
  const [mode, setMode] = useState('optimized');
  const [focusedId, setFocusedId] = useState(null);
  const [forceFallback, setForceFallback] = useState(false);
  const [benchmark, setBenchmark] = useState(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [editingTrip, setEditingTrip] = useState(null);
  const [detail, setDetail] = useState(null);
  const [deleteTrip, setDeleteTrip] = useState(null);
  const [managementError, setManagementError] = useState('');
  const [absent, setAbsent] = useState([]);
  useEffect(() => {
    if (isDemo || !date) return;
    let alive = true;
    const read = () => api.absences(date).then(rows => { if (alive) setAbsent(rows.map(row=>row.id)); }).catch(()=>{});
    read(); const timer=setInterval(read,15000);
    return()=>{alive=false;clearInterval(timer);};
  }, [date]);
  const students = data.students.filter((student) => student.bus === busId);
  const selected = students.filter((student) => !excluded.includes(student.id) && !absent.includes(student.id));
  const bus = data.buses.find((item) => item.id === busId);
  const route = plan?.route;
  const order = (mode === 'manual' ? route?.manual.order : route?.order) ?? [];

  function invalidate() {
    setPlan(null);
    setBenchmark(null);
    setFocusedId(null);
    setSaved(false);
    setError('');
  }

  async function openTrip(row, edit = false) {
    if (busy) return;
    setBusy(true); setManagementError('');
    try {
      const trip = await api.readTrip(row.id);
      if (edit) {
        if (trip.status !== 'PLANNED') throw new Error('Only unstarted routes can be edited.');
        const assigned = data.students.filter(person => person.bus === trip.bus);
        if (!data.buses.some(bus => bus.id === trip.bus)) throw new Error('The assigned bus is no longer available.');
        setBusId(trip.bus); setDate(trip.date); setTripType(trip.type); setEditingTrip(trip);
        setExcluded(assigned.filter(person => !trip.stops.some(stop => stop.id === person.id)).map(person => person.id));
        invalidate(); window.scrollTo({ top: 0, behavior: 'smooth' });
      } else setDetail(trip);
    } catch (failure) { setManagementError(failure.message); }
    finally { setBusy(false); }
  }

  async function confirmDeleteTrip() {
    if (!deleteTrip || busy) return;
    setBusy(true); setManagementError('');
    try {
      onSaved(await api.deleteTrip(deleteTrip.id));
      if (editingTrip?.id === deleteTrip.id) { setEditingTrip(null); invalidate(); }
      setDeleteTrip(null);
      notify('Planned trip cancelled. History preserved.');
    } catch (failure) { setManagementError(failure.message); }
    finally { setBusy(false); }
  }

  async function generate(recalculate = false) {
    if (busy) return;
    setError('');
    if (!selected.length) {
      setError('Select at least one student.');
      return;
    }
    if (selected.length > bus.cap) {
      setError(`This bus has capacity for ${bus.cap} students.`);
      return;
    }
    setBusy(true);
    const nextSeed = seed + Number(recalculate);
    const input = { busId, traffic, seed: nextSeed, studentIds: selected.map(({ id }) => id) };
    if (!isDemo) {input.date = date;input.tripType=tripType;}
    if (usesOptimizer) input.forceFallback = forceFallback;
    try {
      const result = await api.plan(input);
      setSeed(nextSeed);
      setMode('optimized');
      setFocusedId(null);
      setPlan({ ...input, route: result });
      setSaved(false);
      notify(recalculate ? 'Route recalculated' : 'Optimized route generated');
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  async function runBenchmark() {
    setBusy(true);
    setError('');
    setBenchmark(null);
    try {
      setBenchmark(await benchmarkRouteEngine(selected, forceFallback));
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!plan || busy || saved) return;
    setBusy(true);
    setError('');
    try {
      onSaved(await api.savePlan(plan));
      setSaved(true);
      notify(editingTrip ? 'Route updated' : isDemo ? 'Trip assigned to the driver and saved to history' : 'Trip saved to history');
      setEditingTrip(null);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h2>Trips &amp; routes</h2>
      {editingTrip && <div className="banner row"><span>Editing trip #{editingTrip.id} · {editingTrip.date}. Change selected students, generate, then save.</span><Button disabled={busy} onClick={() => { setEditingTrip(null); invalidate(); }}>Cancel edit</Button></div>}
      {(usesOptimizer || isDemo) && <div className="banner">{usesOptimizer?'Route ends at the last pickup.':'Demo · simulated traffic'}</div>}
      <div className="grid g2">
        <div className="card plan-card">
          <h3>{editingTrip?'Edit trip':'Plan a trip'}</h3>
          <label htmlFor="school">Destination</label>
          <input id="school" value={afternoon?'Last student home':usesOptimizer ? "Last pickup" : bus?.school?.n ?? SCHOOL.n} disabled />
          <label htmlFor="plan-bus">Bus</label>
          <select
            id="plan-bus"
            disabled={busy || Boolean(editingTrip) || !data.buses.length}
            value={busId}
            onChange={(event) => {
              setBusId(event.target.value);
              setExcluded([]);
              invalidate();
            }}
          >
            {!data.buses.length && <option value="">No buses available</option>}
            <BusOptions buses={data.buses} />
          </select>
          {!isDemo && <>
            <label htmlFor="trip-type">Trip type</label>
            <select id="trip-type" value={tripType} disabled={busy||Boolean(editingTrip)} onChange={e=>{setTripType(e.target.value);invalidate();}}>
              <option value="MORNING">Morning · Home to school</option><option value="AFTERNOON">Afternoon · School to home</option>
            </select>
            {bus?.school&&<p className="mu">{afternoon?'School dismissal':'School starts'}: {afternoon?bus.endTime??'14:00':bus.startTime??'07:30'}</p>}
            <label htmlFor="trip-date">Trip date</label>
            <input id="trip-date" type="date" value={date} min={data.today} disabled={busy || Boolean(editingTrip)} onChange={(event) => {
              setDate(event.target.value);
              invalidate();
            }} />
          </>}
          {usesOptimizer ? (
            <label className="check">
              <input type="checkbox" checked={forceFallback} disabled={busy} onChange={(event) => {
                setForceFallback(event.target.checked);
                invalidate();
              }} />
              Use distance estimates (fallback test)
            </label>
          ) : isDemo && <>
          <label htmlFor="traffic">Simulated traffic</label>
          <select
            id="traffic"
            disabled={busy}
            value={traffic}
            onChange={(event) => {
              setTraffic(Number(event.target.value));
              invalidate();
            }}
          >
            {TRAFFIC_LEVELS.map(([label, value]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          </>}
          <div className="row student-selection-title"><strong>Students</strong><span className="mu">{selected.length} selected{bus && ` / ${bus.cap} seats`}</span></div>
          <div className="student-selection">
          {!students.length && <p className="mu">No students are assigned to this bus.</p>}
          {students.map((student) => (
            <label className="check" key={student.id}>
              <input
                type="checkbox"
                disabled={busy || absent.includes(student.id)}
                checked={!excluded.includes(student.id) && !absent.includes(student.id)}
                onChange={(event) => {
                  setExcluded(
                    event.target.checked
                      ? excluded.filter((id) => id !== student.id)
                      : [...excluded, student.id],
                  );
                  invalidate();
                }}
              />{' '}
              <span className="student-selection-info"><strong>{student.name}</strong><small className="mu">{student.area}{absent.includes(student.id)?' · Reported absent':''}</small></span>
            </label>
          ))}
          </div>
          <p className="actions">
            <Button variant="pri" onClick={() => generate()} disabled={busy || !selected.length}>
              Generate route
            </Button>
            {isDemo && !usesOptimizer && <Button disabled={busy || !route} onClick={() => generate(true)}>
              Recalculate route
            </Button>}
            {usesOptimizer && <Button disabled={busy || selected.length < 5} onClick={runBenchmark}>
              Run benchmark
            </Button>}
          </p>
          {busy && (
            <p role="status" className="mu">
              Working…
            </p>
          )}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </div>
        <div className="card plan-map-card">
          <h3>Route map</h3>
          {route ? (
            <>
              <div className="actions map-tabs">
                <button className="btn" aria-pressed={mode === 'optimized'} onClick={() => { setMode('optimized'); setFocusedId(null); }}>Optimized</button>
                {route.manual.order && <button className="btn" aria-pressed={mode === 'manual'} onClick={() => { setMode('manual'); setFocusedId(null); }}>Manual</button>}
              </div>
              {route.encodedPolyline && mode === 'optimized'
                ? <DriverRouteMap route={route} focusedId={focusedId} onSelect={setFocusedId} />
                : <PickupMap route={route} mode={mode} focusedId={focusedId} onSelect={setFocusedId} />}
              <details className="route-details"><summary>Route details</summary><p>{route.matrixSource || 'Estimated travel times'} · {mode === 'manual' ? 'Manual order' : 'Optimized order'}</p></details>
            </>
          ) : <div className="plan-map-placeholder"><Icon name="routes" size={38}/><strong>No route generated</strong><span>Select students and generate a route to see the road map.</span></div>}
        </div>
      </div>
      {route && (
        <div className="spaced">
          <Metrics
            items={[
              ['Distance', `${km(route.optimized.km)} km`],
              ['Travel time', `${mins(route.optimized.minutes)} min`],
              ['Stops', route.order.length],
              ['Fuel (estimate)', `${km(route.optimized.fuel)} L`],
            ]}
          />
          <div className="grid g2 spaced">
            <div className="card">
              <h3>{afternoon?'Drop-off order':'Pickup order'}</h3>
              {order.map((student, i) => (
                <button key={student.id} className="btn route-stop-button" aria-pressed={focusedId === student.id} onClick={() => setFocusedId(student.id)}>
                  <span className="num">{i+1}</span><span className="route-stop-info"><strong>{student.name}</strong><small className="mu">{student.area}</small></span>
                </button>
              ))}
            </div>
            <RouteComparison route={route} onSave={save} saved={saved} busy={busy} />
          </div>
        </div>
      )}
      {benchmark && <div className="card sc spaced">
        <h3>Route benchmark</h3>
        <p className="mu">{benchmark.matrix_source}{benchmark.skipped.length ? ' · Need more stops for ' + benchmark.skipped.join(', ') : ''}</p>
        <Table columns={[
          ['Stops', 'stops'], ['Manual km', 'manual'], ['Optimized km', 'optimized'],
          ['Manual min', 'manualTime'], ['Optimized min', 'optimizedTime'], ['Solver ms', 'solver'],
        ]} rows={benchmark.rows.map((row) => ({
          id: row.stops, stops: row.stops, manual: km(row.manual_km), optimized: km(row.optimized_km),
          manualTime: mins(row.manual_min), optimizedTime: mins(row.optimized_min),
          solver: Math.round(row.execution_ms),
        }))} />
      </div>}
      <div className="card sc spaced">
        <h3>Previous trips</h3>
        {data.history.length ? (
          <Table columns={columns.history} rows={data.history.map(h=>({...h,km:h.km??'—',min:h.min??'—',scheduledTime:h.scheduledTime??'—',typeLabel:h.type==='AFTERNOON'?'Afternoon':'Morning'}))} actions={!isDemo ? row => <div className="actions">
            <Button variant="sm" disabled={busy} onClick={() => openTrip(row)}>View</Button>
            {row.status === 'PLANNED' && row.date >= data.today && <Button variant="sm" disabled={busy} onClick={() => openTrip(row, true)}>Edit</Button>}
            {row.status === 'PLANNED' && <Button variant="sm dng" disabled={busy} onClick={() => { setManagementError(''); setDeleteTrip(row); }}>Delete</Button>}
          </div> : undefined} />
        ) : (
          <p className="mu">No trips saved yet.</p>
        )}
      </div>
      {managementError && !deleteTrip && <p className="error" role="alert">{managementError}</p>}
      {detail && <Modal title={`Trip #${detail.id}`} onClose={() => setDetail(null)}>
        <p className="mu">Bus {detail.bus} · {detail.date} · {detail.type} · {detail.status} · Version {detail.version}</p>
        <p>Latest calculated route: {detail.remainingKm == null ? 'Unavailable' : `${km(detail.remainingKm)} km · ${mins(detail.remainingMinutes)} min`}</p>
        <p className="mu">{detail.source || 'Estimate unavailable'}. This is the latest plan, not actual full-trip distance.</p>
        <div className="sc"><Table columns={[[ 'Student', 'name' ], [ 'Pickup location', 'area' ], [ 'Status', 'status' ]]} rows={detail.stops} /></div>
        <Button onClick={() => setDetail(null)}>Close</Button>
      </Modal>}
      {deleteTrip && <Modal title="Delete planned route?" onClose={() => setDeleteTrip(null)} busy={busy}>
        <p>Cancel trip #{deleteTrip.id} for bus {deleteTrip.bus} on {deleteTrip.date}? The plan will no longer be assigned to the driver.</p>
        {managementError && <p className="error" role="alert">{managementError}</p>}
        <div className="actions"><Button disabled={busy} onClick={() => setDeleteTrip(null)}>Keep trip</Button><Button variant="pri" disabled={busy} onClick={confirmDeleteTrip}>{busy ? 'Cancelling…' : 'Delete planned route'}</Button></div>
      </Modal>}
    </>
  );
}
