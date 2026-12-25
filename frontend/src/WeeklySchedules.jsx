import { useEffect, useState } from 'react';
import { api, isDemo } from './api.js';
import { Button, Modal, Table } from './ui.jsx';
import { Icon } from './Brand.jsx';

const week=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const defaultSchedule=bus=>({busId:bus.id,days:[0,1,2,3,4],morningTime:'06:45',afternoonTime:bus.endTime||'14:00',enabled:true,pausedUntil:''});
function ScheduleEditor({bus, value, close, onSave}) {
  const [form,setForm]=useState(value??defaultSchedule(bus));
  const [morning,setMorning]=useState(value?!!value.morningTime:true);
  const [afternoon,setAfternoon]=useState(value?!!value.afternoonTime:true);
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const change=(key,val)=>setForm(v=>({...v,[key]:val}));
  async function submit(e) {
    e.preventDefault();setBusy(true);setError('');
    try {
      if(!form.days.length||(!morning&&!afternoon))throw new Error('Choose a working day and at least one trip type.');
      await onSave(bus.id,{days:form.days,morningTime:morning?(form.morningTime||'06:45'):null,afternoonTime:afternoon?(form.afternoonTime||bus.endTime||'14:00'):null,enabled:form.enabled,pausedUntil:form.pausedUntil||null});
      close();
    }catch(e){setError(e.message);}finally{setBusy(false);}
  }
  return <Modal title={`Weekly schedule · Bus ${bus.id}`} onClose={close} busy={busy}>
    <form onSubmit={submit}>
      <p className="mu">{bus.plate} · {bus.start}</p>
      <label className="check"><input type="checkbox" checked={form.enabled} onChange={e=>change('enabled',e.target.checked)}/>Enable recurring trips</label>
      <fieldset className="schedule-days"><legend>Working days</legend>
        {week.map((d,i)=><label className={form.days.includes(i)?'selected':''} key={d}><input type="checkbox" checked={form.days.includes(i)} onChange={e=>change('days',e.target.checked?[...form.days,i]:form.days.filter(day=>day!==i))}/>{d}</label>)}
      </fieldset>
      <label className="check"><input type="checkbox" checked={morning} onChange={e=>setMorning(e.target.checked)}/>Morning pickup</label>
      {morning&&<label>Departure time<input type="time" required value={form.morningTime||'06:45'} onChange={e=>change('morningTime',e.target.value)}/></label>}
      <label className="check"><input type="checkbox" checked={afternoon} onChange={e=>setAfternoon(e.target.checked)}/>Afternoon drop-off</label>
      {afternoon&&<label>Departure time<input type="time" required value={form.afternoonTime||bus.endTime||'14:00'} onChange={e=>change('afternoonTime',e.target.value)}/></label>}
      <label>Pause through (optional)<input type="date" value={form.pausedUntil||''} onChange={e=>change('pausedUntil',e.target.value)}/></label>
      {form.pausedUntil&&<Button variant="sm" onClick={()=>change('pausedUntil','')}>Clear pause</Button>}
      <p className="mu">Uses all active students assigned to this bus, excluding reported absences. Turning off a trip or pausing cancels today's unstarted automatic plans; cancelled trips are not recreated until the next scheduled day. Manual and active trips are unchanged.</p>
      {error&&<p className="error" role="alert">{error}</p>}
      <div className="row modal-actions"><Button disabled={busy} onClick={close}>Cancel</Button><Button type="submit" variant="pri" disabled={busy}>{busy?'Saving…':'Save schedule'}</Button></div>
    </form>
  </Modal>;
}

export function WeeklySchedules({data,refresh,notify}) {
  const [schedules,setSchedules]=useState(null),[editor,setEditor]=useState(null),[error,setError]=useState('');
  useEffect(()=>{if(isDemo)return;let live=true;api.schedules().then(s=>{if(live)setSchedules(s);}).catch(e=>{if(live)setError(e.message);});return()=>{live=false;};},[]);
  if(isDemo)return <div className="card"><h2>Weekly schedules</h2><p>Connect the production backend to configure recurring school trips.</p></div>;
  const rows=data.buses.map(bus=>{
    const s=schedules?.find(x=>x.busId===bus.id);
    const roster=data.students.filter(x=>x.bus===bus.id);
    const invalid=roster.length>Math.min(bus.cap,25)||roster.some(x=>!Number.isFinite(x.lat)||!Number.isFinite(x.lng)||x.lat<29||x.lat>33.5||x.lng<34.8||x.lng>39.4);
    return {id:bus.id,plate:bus.plate,school:bus.start,driver:data.drivers.find(d=>String(d.id)===String(bus.driverId))?.name||'Unassigned',roster:roster.length,days:s?s.days.map(i=>week[i]).join(', '):'—',morning:s?.morningTime||'—',afternoon:s?.afternoonTime||'—',status:!s?'Not configured':!s.enabled?'Disabled':s.pausedUntil&&s.pausedUntil>=data.today?'Paused through '+s.pausedUntil:!bus.driverId?'Driver required':!roster.length?'No students':invalid?'Check roster / capacity':'Enabled',bus,s};
  });
  async function save(id,body){
    setSchedules(await api.saveSchedule(id,body));
    notify('Weekly schedule saved');
    try{await refresh();}catch(e){setError('Schedule saved. Refresh the dashboard to load the latest trips.');}
  }
  return <>
    <div className="row"><h2>Weekly schedules</h2></div>
    <div className="card schedule-intro"><Icon name="schedules" size={28}/><div><h3>Recurring school trips</h3><p className="mu">Today's trips are prepared automatically on the first dashboard visit. Traffic-aware routing runs when the driver starts the trip.</p></div></div>
    {error&&<p className="error" role="alert">{error}</p>}
    <div className="card sc spaced">{schedules===null?<p>{error?'Schedules unavailable.':'Loading schedules…'}</p>:rows.length?<Table columns={[[ 'Bus','id'],['Plate','plate'],['School','school'],['Driver','driver'],['Students','roster'],['Working days','days'],['Morning','morning'],['Afternoon','afternoon'],['Status','status']]} rows={rows} actions={row=><Button variant="sm" onClick={()=>setEditor(row)}>{row.s?'Edit':'Configure'}</Button>}/>:<p>Register a bus to configure its schedule.</p>}</div>
    {editor&&<ScheduleEditor bus={editor.bus} value={editor.s} close={()=>setEditor(null)} onSave={save}/>}
  </>;
}
