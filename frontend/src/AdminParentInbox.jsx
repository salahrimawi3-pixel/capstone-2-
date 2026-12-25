import { useEffect, useState } from 'react';
import { api, isDemo } from './api.js';
import { Button, Modal, Table } from './ui.jsx';
export function AdminParentInbox({notify}) {
  const [data,setData]=useState(null),[error,setError]=useState(''),[review,setReview]=useState(null),[busy,setBusy]=useState(false);
  async function refresh(){try{setData(await api.parentInbox());setError('');}catch(e){setError(e.message);}}
  useEffect(()=>{if(isDemo)return;let active=true;const tick=()=>{if(active&&!document.hidden)refresh();};tick();const t=setInterval(tick,15000);return()=>{active=false;clearInterval(t);};},[]);
  async function submit(e){
    e.preventDefault();setBusy(true);setError('');
    try{const form=new FormData(e.currentTarget);setData(await api.reviewParentRequest(review.id,{status:form.get('status'),note:form.get('note')}));setReview(null);notify(review.kind==='LOCATION'&&form.get('status')==='APPROVED'?'Pickup location approved; affected planned trips updated.':'Parent request reviewed.');}
    catch(f){setError(f.message);}finally{setBusy(false);}
  }
  if(isDemo)return <div className="card">Connect the production database to manage real parent requests.</div>;
  return <><div className="row"><h2>Parent requests & absences</h2><Button onClick={refresh}>Refresh</Button></div>{error&&<p className="error" role="alert">{error}</p>}
  <section className="card spaced sc"><h3>Reported absences</h3><p className="mu">Today and upcoming dates. Route planning excludes these students.</p>{data?.absences.length?<Table columns={[['Student','name'],['Bus','bus'],['Date','date'],['Reported','reported']]} rows={data.absences.map(a=>({...a,id:a.id+'-'+a.date}))}/>:<p>{data?'No upcoming absences.':'Loading…'}</p>}</section>
  <section className="card spaced"><h3>Parent inbox</h3>{data?.requests.length?data.requests.map(r=><div className="parent-request-item" key={r.id}><div className="row"><b>{r.kind==='LOCATION'?'Pickup location change':'Issue'} · {r.child}</b><span className="tag">{r.status}</span></div><p className="mu">From {r.parent} · {String(r.created).slice(0,16)}</p><p>{r.message}</p>{r.address&&<p><b>Requested pickup:</b> {r.address} ({r.lat}, {r.lng})</p>}{r.note&&<p><b>Response:</b> {r.note}</p>}{r.status==='PENDING'&&<Button variant="pri" onClick={()=>{setReview(r);setError('');}}>Review</Button>}</div>):<p>{data?'No requests yet.':'Loading…'}</p>}</section>
  {review&&<Modal title="Review parent request" busy={busy} onClose={()=>setReview(null)}><form onSubmit={submit}><p>{review.child} · {review.message}</p><label>Decision<select name="status"><option value={review.kind==='LOCATION'?'APPROVED':'RESOLVED'}>{review.kind==='LOCATION'?'Approve location change':'Mark resolved'}</option><option value="REJECTED">Reject</option></select></label>{review.kind==='LOCATION'&&<p className="mu">Approval updates the pickup location and recalculates affected upcoming planned routes automatically. Active trips must finish first. Expired plans are left unchanged.</p>}<label>Response to parent<textarea name="note" required maxLength={500} rows="3"/></label>{error&&<p className="error">{error}</p>}<div className="row modal-actions"><Button disabled={busy} onClick={()=>setReview(null)}>Cancel</Button><Button variant="pri" disabled={busy} type="submit">Save decision</Button></div></form></Modal>}</>;
}
