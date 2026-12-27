import { useEffect, useRef, useState } from 'react';
import { api, isDemo } from './api.js';
import { Icon } from './Brand.jsx';
import { actionLabel, timeLabel, roleLabel, targetLabel, valueLabel, detailsLabel, auditCsv } from './auditFormat.js';

const emptyFilters=()=>({from:'',to:'',search:'',role:'',category:'',outcome:''});
const categories=['Authentication','Management','Trips','Routing','Parent requests'];
const clean=filters=>Object.fromEntries(Object.entries(filters).filter(([,value])=>value!==''));
const formatCount=n=>Number(n).toLocaleString('en-JO');
const hasDetails=e=>Object.values(e.details??{}).some(v=>v!=null&&(typeof v==='object'?Object.keys(v).length>0:true));
function EventDetails({event}){
  const {changes={},privateChanges=[],...other}=event.details??{};
  return <div className="audit-details">
    <div className="audit-detail-meta"><span>Event #{event.id}</span>{event.actorId&&<span>Account #{event.actorId}</span>}<span>{event.action}</span></div>
    {Object.keys(changes).length>0&&<table className="audit-changes"><thead><tr><th>Field</th><th>Before</th><th>After</th></tr></thead><tbody>{Object.entries(changes).map(([name,change])=><tr key={name}><th scope="row">{name}</th><td>{valueLabel(change.before)}</td><td>{valueLabel(change.after)}</td></tr>)}</tbody></table>}
    {privateChanges.length>0&&<ul className="audit-private">{privateChanges.map(message=><li key={message}>{message}</li>)}</ul>}
    {Object.keys(other).length>0&&<dl className="audit-detail-fields">{Object.entries(other).map(([key,value])=><div key={key}><dt>{detailsLabel(key)}</dt><dd>{valueLabel(value)}</dd></div>)}</dl>}
    {!hasDetails(event)&&<p className="mu">No additional changes recorded.</p>}
  </div>;
}
export function AuditLogs(){
  const [draft,setDraft]=useState(emptyFilters);
  const [query,setQuery]=useState({filters:{},page:1,revision:0});
  const [result,setResult]=useState(null);
  const [loading,setLoading]=useState(!isDemo);
  const [error,setError]=useState('');
  const [exporting,setExporting]=useState(false);
  const [exportError,setExportError]=useState('');
  const [expanded,setExpanded]=useState(null);
  const initialized=useRef(false);
  const dateDefaults=useRef({});
  useEffect(()=>{
    if(isDemo)return;
    let active=true;
    setLoading(true);setError('');setExpanded(null);setExportError('');
    api.auditLogs(query.filters,query.page).then(data=>{
      if(!active)return;
      setResult(data);
      if(!initialized.current){
        initialized.current=true;dateDefaults.current={from:data.from,to:data.to};
        setDraft(d=>({...d,from:d.from||data.from,to:d.to||data.to}));
      }
    }).catch(e=>{if(active){setError(e.message);setResult(null);}}).finally(()=>{if(active)setLoading(false);});
    return()=>{active=false;};
  },[query]);
  const update=(key,value)=>setDraft(previous=>({...previous,[key]:value}));
  const applied=result&&!loading&&!error;
  const reload=()=>setQuery(q=>({...q,revision:q.revision+1}));
  const pages=result?Math.max(1,Math.ceil(result.total/result.pageSize)):1;
  async function exportCsv(){
    setExporting(true);setExportError('');
    try{
      const report=await api.exportAudit({...query.filters,from:result.from,to:result.to});
      const url=URL.createObjectURL(new Blob([auditCsv(report.events)],{type:'text/csv;charset=utf-8'}));
      const a=document.createElement('a');a.href=url;a.download='SmartRoute-audit-'+report.from+'-to-'+report.to+'.csv';document.body.appendChild(a);a.click();a.remove();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    }catch(e){setExportError(e.message);}finally{setExporting(false);}
  }
  if(isDemo)return <><h2>Audit logs</h2><section className="card">Connect the SmartRoute backend to view recorded activity.</section></>;
  return <section className="audit-page">
    <header className="audit-header"><div><h2>Audit logs</h2><p className="mu">Review account activity and operational changes across SmartRoute.</p></div>
      <div className="audit-header-actions"><button type="button" className="btn" onClick={reload} disabled={loading||exporting}>Refresh</button><button type="button" className="btn pri" onClick={exportCsv} disabled={!applied||exporting||!result?.total}>{exporting?'Exporting…':'Export CSV'}</button></div></header>
    <div className="audit-metrics">
      {[['Activity recorded',result?.total,'audit-logs'],['Identified users',result?.actors,'parents'],['Failed actions',result?.failed,'shield']].map(([label,n,icon])=><div className="card audit-metric" key={label}><span className="audit-metric-icon"><Icon name={icon}/></span><div><span className="mu">{label}</span><strong>{applied?formatCount(n):'—'}</strong></div></div>)}
    </div>
    <section className="card audit-workspace" aria-label="Audit activity">
      <form className="audit-filters" onSubmit={e=>{e.preventDefault();setQuery(q=>({filters:clean(draft),page:1,revision:q.revision+1}));}}>
        <label className="audit-search">Search<input value={draft.search} maxLength={150} onChange={e=>update('search',e.target.value)} placeholder="User, activity or record ID"/></label>
        <label>From<input type="date" value={draft.from} onChange={e=>update('from',e.target.value)} max={draft.to||undefined}/></label>
        <label>To<input type="date" value={draft.to} onChange={e=>update('to',e.target.value)} min={draft.from||undefined}/></label>
        <label>Role<select value={draft.role} onChange={e=>update('role',e.target.value)}><option value="">All roles</option>{['admin','driver','parent','unknown'].map(r=><option key={r} value={r}>{roleLabel(r)}</option>)}</select></label>
        <label>Category<select value={draft.category} onChange={e=>update('category',e.target.value)}><option value="">All categories</option>{categories.map(c=><option key={c}>{c}</option>)}</select></label>
        <label>Outcome<select value={draft.outcome} onChange={e=>update('outcome',e.target.value)}><option value="">All outcomes</option><option value="success">Successful</option><option value="failed">Failed</option></select></label>
        <div className="audit-filter-actions"><button type="submit" className="btn pri" disabled={loading||exporting}>Apply filters</button><button type="button" className="btn" disabled={loading||exporting} onClick={()=>{setDraft({...emptyFilters(),...dateDefaults.current});setQuery(q=>({filters:{},page:1,revision:q.revision+1}));}}>Reset</button></div>
      </form>
      {error&&<p className="error" role="alert">{error} <button type="button" className="btn sm" onClick={reload}>Retry</button></p>}
      {exportError&&<p className="error" role="alert">{exportError}</p>}
      <div className="audit-table-heading"><h3>Activity history</h3><span className="mu">{applied?formatCount(result.total)+' events · Jordan time':'Jordan time'}</span></div>
      {loading?<div className="audit-empty" role="status">Loading activity…</div>:!error&&result?.events.length===0?<div className="audit-empty"><Icon name="audit-logs" size={32}/><strong>No matching activity</strong><span className="mu">Try different dates or clear your filters.</span></div>:!error&&result&&
      <div className="audit-table-scroll"><table className="audit-table"><thead><tr><th scope="col">Date & time</th><th scope="col">User</th><th scope="col">Activity</th><th scope="col">Record</th><th scope="col">Outcome</th><th scope="col"><span className="audit-sr">Details</span></th></tr></thead>
        {result.events.map(event=><tbody key={event.id}><tr>
          <td className="audit-time" data-label="Date & time">{timeLabel(event.time)}</td><td data-label="User"><strong>{event.actor}</strong><small>{roleLabel(event.role)}</small></td>
          <td data-label="Activity"><strong>{actionLabel(event.action)}</strong><small>{event.category}</small></td><td data-label="Record">{targetLabel(event)}</td>
          <td data-label="Outcome"><span className={'table-status '+(event.outcome==='success'?'good':'muted')}>{event.outcome==='success'?'Success':'Failed'}</span></td>
          <td><button type="button" className="btn sm" aria-expanded={expanded===event.id} aria-controls={'audit-detail-'+event.id} onClick={()=>setExpanded(expanded===event.id?null:event.id)}>{expanded===event.id?'Hide':'Details'}</button></td></tr>
          {expanded===event.id&&<tr className="audit-expanded"><td colSpan={6} id={'audit-detail-'+event.id}><EventDetails event={event}/></td></tr>}
        </tbody>)}</table></div>}
      {applied&&result.total>0&&<footer className="audit-pagination"><span className="mu">Page {result.page} of {pages} · {formatCount(result.total)} events</span><div><button type="button" className="btn sm" disabled={result.page<=1||exporting} onClick={()=>setQuery(q=>({...q,page:q.page-1}))}>Previous</button><button type="button" className="btn sm" disabled={result.page>=pages||exporting} onClick={()=>setQuery(q=>({...q,page:q.page+1}))}>Next</button></div></footer>}
    </section>
  </section>;
}
