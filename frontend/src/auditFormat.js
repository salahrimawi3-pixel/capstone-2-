const labels={
  LOGIN:'Signed in',LOGOUT:'Signed out',LOGIN_FAILED:'Failed sign-in',
  TRIP_PLAN_SAVED:'Saved trip plan',TRIP_STARTED:'Started trip',TRIP_COMPLETED:'Completed trip',
  STUDENT_PICKED_UP:'Confirmed pickup',STUDENT_DROPPED_OFF:'Confirmed drop-off',TRIP_CANCELLED:'Cancelled trip',
  ROUTE_OPTIMIZED:'Optimized route',ROUTE_REFRESHED:'Refreshed route',TRAFFIC_ROUTE_UPDATED:'Updated route for traffic',
  NAVIGATION_REROUTED:'Rerouted navigation',PARENT_REQUEST_SUBMITTED:'Submitted parent request',
  PARENT_REQUEST_REVIEWED:'Reviewed parent request',ABSENCE_REPORTED:'Reported absence',ABSENCE_CANCELLED:'Cancelled absence',
  ACTION_REJECTED:'Action rejected',AUDIT_EXPORTED:'Exported audit logs',
};
export const actionLabel=action=>labels[action]||String(action??'').toLowerCase().replace(/_/g,' ').replace(/^./,c=>c.toUpperCase());
export const timeLabel=ms=>new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Amman',dateStyle:'medium',timeStyle:'medium'}).format(new Date(ms));
export const roleLabel=role=>({admin:'Administrator',driver:'Driver',parent:'Parent',unknown:'Unauthenticated'})[role]??role;
export const valueLabel=value=>value==null?'—':Array.isArray(value)?(value.join(', ')||'None'):typeof value==='boolean'?(value?'Yes':'No'):String(value);
export const detailsLabel=key=>key.replace(/([A-Z])/g,' $1').replace(/^./,c=>c.toUpperCase());
export const targetLabel=event=>event.target?(event.target+(event.targetId?' #'+event.targetId:'')):'—';
// CSV formula injection protection, including leading whitespace and control characters.
export function csvCell(value) {
  let str=String(value??'');
  if(/^[\s\u0000-\u001f]*[=+\-@]/.test(str)||/^[\t\r\n]/.test(str))str="'"+str;
  return '"'+str.replace(/"/g,'""')+'"';
}
export function auditCsv(events){
  const rows=[['Event ID','Time (Jordan)','Actor','Actor ID','Role','Activity','Action code','Category','Target','Target ID','Outcome','Details']];
  for(const e of events)rows.push([e.id,timeLabel(e.time),e.actor,e.actorId,roleLabel(e.role),actionLabel(e.action),e.action,e.category,e.target,e.targetId,e.outcome,JSON.stringify(e.details??{})]);
  return '\uFEFF'+rows.map(row=>row.map(csvCell).join(',')).join('\r\n');
}
