import { readPreference, writePreference } from './sessionNavigation.js';
import { useEffect, useRef, useState } from 'react';
import { api, isDemo } from './api.js';
import { googleMapsConfigured, googleMapId, loadLibraries, authFailureEvent } from './DriverRouteMap.jsx';
import { Button, Modal, Table } from './ui.jsx';

const when = text => text ? String(text).replace('T',' ').slice(0,16) : '—';
const clock = ms => new Date(ms).toLocaleTimeString('en-JO',{timeZone:'Asia/Amman',hour:'2-digit',minute:'2-digit'});
const stateLabel = {PENDING:'Waiting for pickup',PICKED_UP:'On board · heading to school',DROPPED:'Arrived at school',ABSENT:'Missed pickup'};
const requestLabel = {ISSUE:'Report an issue',LOCATION:'Pickup location change'};
function ParentMap({child,pickup,school,location,tracking,tripId}) {
  const host=useRef(null), map=useRef(null), markers=useRef({}), libs=useRef(null), fitted=useRef(false);
  const [state,setState]=useState(googleMapsConfigured?'loading':'unavailable');
  useEffect(()=>{
    if(!googleMapsConfigured||!host.current) return;
    let alive=true;
    const failed=()=>{if(alive)setState('unavailable');};
    window.addEventListener(authFailureEvent,failed);
    loadLibraries().then(all=>{
      if(!alive)return;
      libs.current=all;
      const [{Map}]=all;
      map.current=new Map(host.current,{center:{lat:pickup.lat,lng:pickup.lng},zoom:14,mapId:googleMapId,streetViewControl:false,mapTypeControl:false,fullscreenControl:true});
      setState('ready');
    }).catch(failed);
    return ()=>{alive=false;window.removeEventListener(authFailureEvent,failed);for(const m of Object.values(markers.current))m.map=null;markers.current={};map.current=null;};
  },[]);
  useEffect(()=>{
    if(state!=='ready'||!map.current)return;
    const [, {AdvancedMarkerElement}, {LatLngBounds}]=libs.current;
    const points={pickup:{...pickup,label:'Pickup',kind:'pickup'},school:school?{...school,label:'School',kind:'school'}:null,bus:location?{...location,label:tracking==='live'?'Bus':'Last known bus',kind:tracking}:null};
    for(const [id,p] of Object.entries(points)){
      if(!p||!Number.isFinite(p.lat)||!Number.isFinite(p.lng)){if(markers.current[id]){markers.current[id].map=null;delete markers.current[id];}continue;}
      if(!markers.current[id]){
        const content=document.createElement('span');content.className='parent-map-marker';content.textContent=id==='bus'?'BUS':id==='school'?'SCHOOL':'HOME';
        const marker=new AdvancedMarkerElement({map:map.current,title:p.label});
        marker.append(content);markers.current[id]=marker;
      }
      const m=markers.current[id];m.position={lat:p.lat,lng:p.lng};m.title=p.label;m.firstElementChild.className='parent-map-marker '+p.kind;
    }
    if(!fitted.current&&location){const bounds=new LatLngBounds();Object.values(points).filter(p=>p&&Number.isFinite(p.lat)&&Number.isFinite(p.lng)).forEach(p=>bounds.extend({lat:p.lat,lng:p.lng}));map.current.fitBounds(bounds,60);fitted.current=true;}
  },[state,pickup,school,location,tracking,child.id,tripId]);
  return <div className="parent-map-shell"><div ref={host} className="parent-map" aria-label="Map showing only your child's pickup, school and assigned bus"/>{state!=='ready'&&<div className="parent-map-note">{state==='loading'?'Loading map…':'Map unavailable. Trip status and estimates remain available.'}</div>}</div>;
}

function RequestForm({child,kind,onClose,onSaved}) {
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  async function save(event){
    event.preventDefault();if(busy)return;setBusy(true);setError('');
    const form=new FormData(event.currentTarget);
    const body={childId:child.id,kind,message:String(form.get('message')).trim()};
    if(kind==='LOCATION')Object.assign(body,{address:String(form.get('address')).trim(),lat:Number(form.get('lat')),lng:Number(form.get('lng'))});
    try{onSaved(await api.createParentRequest(body));onClose();}catch(e){setError(e.message);setBusy(false);}
  }
  return <Modal title={requestLabel[kind]} busy={busy} onClose={onClose}><form onSubmit={save}>
    <p className="mu">For {child.name}. The school administrator will review your request.</p>
    {kind==='LOCATION'&&<><label>New pickup address<input name="address" required maxLength={250}/></label><label>Latitude<input name="lat" type="number" min="29" max="33.5" step="any" required/></label><label>Longitude<input name="lng" type="number" min="34.8" max="39.4" step="any" required/></label><p className="mu">Use coordinates from your map. The current location stays unchanged until approval.</p></>}
    <label>{kind==='LOCATION'?'Reason for change':'Describe the issue'}<textarea name="message" rows="4" maxLength={1000} required/></label>
    {error&&<p className="error" role="alert">{error}</p>}
    <div className="row modal-actions"><Button onClick={onClose} disabled={busy}>Cancel</Button><Button variant="pri" type="submit" disabled={busy}>{busy?'Sending…':'Send request'}</Button></div>
  </form></Modal>;
}

export function ParentDashboard({data:initial,account}) {
  const prefix='smartroute:parent:'+account?.id;
  const available=(initial.children??[]).map(c=>c.id);
  const [data,setData]=useState(initial),[selected,setSelected]=useState(()=>readPreference(prefix+':child',available,initial.child?.id??'')),[tab,setTab]=useState(()=>readPreference(prefix+':tab',['today','history','requests'],'today'));
  useEffect(()=>{writePreference(prefix+':child',selected);writePreference(prefix+':tab',tab);},[selected,tab,prefix]);
  const [error,setError]=useState(''),[fresh,setFresh]=useState(Date.now()),[now,setNow]=useState(Date.now()),[modal,setModal]=useState(null);
  const [history,setHistory]=useState(null),[requests,setRequests]=useState(null),[busy,setBusy]=useState(false),[notice,setNotice]=useState('');
  const [absenceDate,setAbsenceDate]=useState(initial.today),[enabled,setEnabled]=useState(false);
  const known=useRef(new Set()), busyRef=useRef(false), forceRefresh=useRef(null);

  useEffect(()=>{
    let alive=true,timer,running=false;
    setError('');setHistory(null);setRequests(null);setNotice('');
    async function tick(){
      if(!alive||document.hidden||running)return;
      if(busyRef.current){timer=setTimeout(tick,15000);return;}
      running=true;
      try{
        const next=await api.dashboard('parent',selected||undefined);
        if(!alive)return;
        setData(next);setFresh(Date.now());setNow(Date.now());setError('');
        if(tab==='history'&&next.child){const h=await api.parentHistory(next.child.id);if(alive)setHistory(h);}
        if(tab==='requests'&&next.child){const r=await api.parentRequests(next.child.id);if(alive)setRequests(r);}
      }catch(e){if(alive)setError(e.message);}
      finally{running=false;if(alive)timer=setTimeout(tick,15000);}
    }
    function trigger(){clearTimeout(timer);if(!document.hidden&&!running&&!busyRef.current)tick();else if(alive)timer=setTimeout(tick,15000);}
    forceRefresh.current=trigger;trigger();
    document.addEventListener('visibilitychange',trigger);
    const clockTimer=setInterval(()=>setNow(Date.now()),5000);
    return ()=>{alive=false;clearTimeout(timer);clearInterval(clockTimer);document.removeEventListener('visibilitychange',trigger);};
  },[selected,tab]);
  const {child,bus,driver,trip,details}=data;
  const notifications=details?.notifications??[];
  useEffect(()=>{
    if(!enabled){notifications.forEach(n=>known.current.add(n.id));return;}
    for(const n of notifications)if(!known.current.has(n.id)){
      known.current.add(n.id);
      if(typeof Notification!=='undefined'&&Notification.permission==='granted')try{new Notification('SmartRoute',{body:n.message});}catch{}
    }
  },[notifications,enabled]);
  if(!child)return <div className="card"><h2>Parent dashboard</h2><p>No student is linked to this parent account. Contact the school.</p></div>;
  const switching=selected&&selected!==child.id;
  const elapsed=Math.max(0,now-fresh),position=details?.location;
  const age=position?position.ageMs+elapsed:Infinity;
  const tracking=age<=45000?'live':age<=300000?'stale':'unavailable';
  const location=age<=300000?position:null;
  const absence=details?.absences?.some(a=>a.date===data.today);
  const state=absence&&(!trip||trip.date===data.today)?'Absence reported':trip?.status==='idle'?'Trip not started':stateLabel[details?.stopStatus]??'No pickup assigned';
  const etaAt=details?.etaAt;
  const eta=etaAt&&elapsed<60000&&etaAt>now?Math.ceil((etaAt-now)/60000):null;
  const pickup=details?.pickup??child;
  const maxDate=new Date(Date.parse(data.today)+30*86400000).toISOString().slice(0,10);
  const already=details?.absences?.some(a=>a.date===absenceDate);
  const blocked=absenceDate===trip?.date&&['PICKED_UP','DROPPED','ABSENT'].includes(details?.stopStatus);
  async function sendAbsence(){
    busyRef.current=true;setBusy(true);setError('');
    try{const result=await api.reportAbsence(child.id,absenceDate);setNotice(result.status==='route_updated'?'Absence reported. The route has been recalculated.':'Absence recorded. The school can see the report.');setModal(null);busyRef.current=false;forceRefresh.current?.();}
    catch(e){setError(e.message);}
    finally{busyRef.current=false;setBusy(false);}
  }
  async function enableNotices(){
    if(typeof Notification==='undefined'){setNotice('This browser does not support device notifications. In-app alerts remain available.');return;}
    try{const permission=await Notification.requestPermission();setEnabled(permission==='granted');setNotice(permission==='granted'?'Device alerts enabled while this dashboard is open.':'In-app alerts remain available.');}catch{setNotice('Device alerts are unavailable. In-app alerts remain available.');}
  }
  return <div className="parent-dashboard">
    <div className="row"><div><h2>Parent dashboard</h2><p className="mu">Your child's school transportation</p></div><Button onClick={()=>forceRefresh.current?.()}>Refresh</Button></div>
    {data.children?.length>1&&<label>Student<select disabled={busy||Boolean(modal)} value={selected||child.id} onChange={e=>{setSelected(e.target.value);setModal(null);setAbsenceDate(data.today);}}>{data.children.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label>}
    {error&&<p className="error" role="alert">{error}</p>}{notice&&<p className="banner" role="status">{notice}</p>}
    {switching?<p className="card">Loading selected student…</p>:<>
    <div className="parent-tabs" role="group" aria-label="Parent dashboard sections">{[['today','My child'],['history','Trip history'],['requests','My requests']].map(([id,label])=><button key={id} type="button" className={tab===id?'active':''} onClick={()=>setTab(id)}>{label}</button>)}</div>
    {tab==='today'&&<>
      <div className="card parent-hero"><div><p className="mu">{trip?.date??data.today} · Morning trip</p><h3>{child.name}</h3><p>{pickup.area??child.area}</p></div><span className="tag">{state}</span></div>
      <div className="grid g3 parent-kpis">
        <div className="card"><span className="mu">{details?.stopStatus==='PICKED_UP'?'School ETA':'Pickup ETA'}</span><div className="big">{eta==null?'—':eta+' min'}</div><small className="mu">Last route estimate</small></div>
        <div className="card"><span className="mu">Expected arrival</span><div className="big">{eta==null?'—':clock(etaAt)}</div><small className="mu">Jordan time</small></div>
        <div className="card"><span className="mu">Stops before pickup</span><div className="big">{details?.stopsBefore??'—'}</div><small className="mu">Remaining pickups</small></div>
      </div>
      <section className="card"><div className="row"><h3>Bus location</h3><span className={'tag '+(tracking==='live'?'ok':'sim')}>{tracking==='live'?'Live GPS':tracking==='stale'?'Last known GPS':'No recent GPS'}</span></div>
        {Number.isFinite(pickup.lat)&&Number.isFinite(pickup.lng)&&<ParentMap key={child.id+'-'+(trip?.id??'none')} child={child} pickup={pickup} school={bus?.school} location={location} tracking={tracking} tripId={trip?.id}/>}
        <p className="mu">{location?'GPS fix: '+clock(location.timestamp)+' · ±'+Math.round(location.accuracy)+' m':'Bus marker appears only when an assigned active trip shares a recent location.'} {eta==null&&trip?.status==='active'?'Waiting for a refreshed route estimate.':''}</p>
        <p className="mu">Updates every 15 seconds while open · last response {clock(fresh)}. Other students' addresses and pickup routes are not displayed.</p>
      </section>
      <div className="grid g2">
        <section className="card"><h3>Driver & bus</h3><p><b>{driver?.name??'Not assigned'}</b></p><p>{bus?'Bus '+bus.id+' · '+bus.plate:'No bus assigned'}</p>{driver?.phone&&<a className="btn" href={'tel:'+driver.phone}>Call {driver.phone}</a>}</section>
        <section className="card"><h3>Report absence</h3><p className="mu">Before pickup, report a day your child will not use the morning bus.</p><label>Date<input type="date" value={absenceDate||data.today} min={data.today} max={maxDate} onChange={e=>setAbsenceDate(e.target.value)}/></label><Button variant="pri" disabled={already||blocked||!absenceDate||busy} onClick={()=>setModal('absence')}>{already?'Already reported':blocked?'Pickup already closed':'Report absence'}</Button>{details?.absences?.length>0&&<p className="mu">Reported dates: {details.absences.map(a=>a.date).join(', ')}</p>}</section>
      </div>
      <section className="card"><div className="row"><h3>Notifications</h3><Button variant="sm" onClick={enableNotices} disabled={enabled}>{enabled?'Device alerts enabled':'Enable device alerts'}</Button></div>
        <p className="mu">Updates appear while the app is open. Approach alerts use the driver's recent GPS near your pickup.</p>
        <div role="status">{notifications.length?[...notifications].reverse().map(n=><div key={n.id} className="parent-notification"><b>{n.message}</b><span className="mu">{when(n.time)}</span></div>):<p className="mu">No trip alerts yet.</p>}</div>
      </section>
    </>}
    {tab==='history'&&<section className="card sc"><h3>Trip history for {child.name}</h3><p className="mu">Actual pickup and school arrival times recorded by the driver (Jordan time).</p>{history===null?<p>Loading…</p>:history.length?<Table columns={[['Date','date'],['Bus','plate'],['Status','statusText'],['Pickup','pickupText'],['School arrival','arrivalText']]} rows={history.map(h=>({...h,statusText:({DROPPED:'Arrived at school',ABSENT:'Absent / missed',REPORTED_ABSENT:'Reported absent',PICKED_UP:'Picked up'})[h.status]??h.status,pickupText:when(h.pickup),arrivalText:when(h.arrival)}))}/>:<p>No completed trips yet.</p>}</section>}
    {tab==='requests'&&<section className="card"><div className="row"><h3>Requests for {child.name}</h3><div className="actions"><Button onClick={()=>setModal('ISSUE')}>Report issue</Button><Button variant="pri" onClick={()=>setModal('LOCATION')}>Change pickup location</Button></div></div>
      {requests===null?<p>Loading…</p>:requests.length?requests.map(r=><div className="parent-request-item" key={r.id}><div className="row"><b>{requestLabel[r.kind]}</b><span className="tag">{r.status}</span></div><p>{r.message}</p>{r.address&&<p className="mu">{r.address} · {r.lat}, {r.lng}</p>}<p className="mu">{when(r.created)}</p>{r.note&&<p><b>School response:</b> {r.note}</p>}</div>):<p>No requests submitted.</p>}</section>}
    {modal==='absence'&&<Modal title="Confirm absence" busy={busy} onClose={()=>setModal(null)}><p>{child.name} will not be picked up on {absenceDate}. This can immediately change the route; contact the school if your plans change.</p>{error&&<p className="error">{error}</p>}<div className="row modal-actions"><Button disabled={busy} onClick={()=>setModal(null)}>Cancel</Button><Button variant="pri" disabled={busy} onClick={sendAbsence}>{busy?'Reporting…':'Confirm absence'}</Button></div></Modal>}
    {['ISSUE','LOCATION'].includes(modal)&&<RequestForm child={child} kind={modal} onClose={()=>setModal(null)} onSaved={setRequests}/>}
    </>}
  </div>;
}
