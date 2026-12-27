import { expect, first } from './records.js';

export const auditCategories = ['Authentication','Management','Trips','Routing','Parent requests'];
export const auditRoles = ['admin','driver','parent','unknown'];
export const auditOutcomes = ['success','failed'];
const safeId = value => /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value)>0 ? Number(value):null;

// Details come only from explicit server-built summaries, never entire requests or records.
export async function recordAudit(tx, actor, event) {
  await tx.execute(`INSERT INTO AUDIT_LOGS
    (USER_ID,USER_ROLE,ACTION,TARGET_TYPE,TARGET_ID,EVENT_MS,EVENT_CATEGORY,EVENT_OUTCOME,ACTOR_NAME,EVENT_DETAILS)
    VALUES (:user,:role,:action,:target,:targetId,:ms,:category,:outcome,:name,:details)`, {
    user:safeId(actor?.id), role:auditRoles.includes(actor?.role)?actor.role:'unknown',
    action:event.action, target:event.target??null, targetId:safeId(event.id), ms:Date.now(),
    category:event.category, outcome:event.outcome??'success', name:actor?.name?.slice(0,150)??null,
    details:JSON.stringify(event.details??{}),
  });
}

// Authentication and ephemeral navigation must remain usable if audit storage fails.
export async function tryAudit(db, actor, event) {
  try { await db.run(tx=>recordAudit(tx,actor,event)); }
  catch(error) { console.error('Audit write failed:',error.code||error.name); }
}
const specs={
  Student:'SELECT NAME, BUS_ID, SCHOOL_ID, IS_ACTIVE FROM STUDENTS WHERE STUDENT_ID=:id',
  School:'SELECT NAME, START_TIME, END_TIME, IS_ACTIVE FROM SCHOOLS WHERE SCHOOL_ID=:id',
  Bus:'SELECT PLATE_NUMBER, CAPACITY, SCHOOL_ID, DRIVER_ID, IS_ACTIVE FROM BUSES WHERE BUS_ID=:id',
  Driver:'SELECT NAME, IS_ACTIVE FROM USERS WHERE USER_ID=:id',
  Parent:'SELECT NAME, IS_ACTIVE FROM USERS WHERE USER_ID=:id',
  Trip:'SELECT STATUS, BUS_ID, DRIVER_ID, TRIP_TYPE, CURRENT_ROUTE_VERSION FROM TRIPS WHERE TRIP_ID=:id',
};
// Snapshot only operational fields; addresses, coordinates, contact info and hashes
// may be compared in memory but are not included in event details.
export async function auditSnapshot(tx,target,id,lock=false) {
  if(!specs[target]||!safeId(id))return null;
  const row=await first(tx,specs[target]+(lock?' FOR UPDATE':''),{id});
  if(!row)return null;
  const snapshot={...row};
  if(target==='Driver')snapshot.BUS_IDS=(await tx.rows('SELECT BUS_ID FROM BUSES WHERE DRIVER_ID=:id AND IS_ACTIVE=1 ORDER BY BUS_ID',{id})).map(r=>r.BUS_ID);
  if(target==='Student'){
    snapshot.GUARDIAN_IDS=(await tx.rows('SELECT USER_ID FROM STUDENT_GUARDIANS WHERE STUDENT_ID=:id ORDER BY USER_ID',{id})).map(r=>r.USER_ID);
    snapshot.privateLocation=await first(tx,'SELECT ADDRESS,LATITUDE,LONGITUDE FROM STUDENT_LOCATIONS WHERE STUDENT_ID=:id AND IS_DEFAULT=1 ORDER BY LOCATION_ID FETCH FIRST 1 ROW ONLY',{id});
  }
  if(target==='School')snapshot.privateLocation=await first(tx,'SELECT ADDRESS,LATITUDE,LONGITUDE FROM SCHOOLS WHERE SCHOOL_ID=:id',{id});
  if(['Driver','Parent'].includes(target)){
    snapshot.privateContact=await first(tx,'SELECT EMAIL FROM USERS WHERE USER_ID=:id',{id});
    snapshot.privatePhone=await tx.rows('SELECT PHONE_NUMBER FROM USER_PHONES WHERE USER_ID=:id ORDER BY PHONE_NUMBER',{id});
  }
  return snapshot;
}
const displayFields={NAME:'Name',BUS_ID:'Bus',SCHOOL_ID:'School',IS_ACTIVE:'Active',START_TIME:'Start time',END_TIME:'End time',PLATE_NUMBER:'Plate',CAPACITY:'Capacity',DRIVER_ID:'Driver',BUS_IDS:'Assigned buses',GUARDIAN_IDS:'Guardians',STATUS:'Status',TRIP_TYPE:'Trip type',CURRENT_ROUTE_VERSION:'Route version'};
const comparable = v => JSON.stringify(v??null);
export function auditChanges(before,after,{passwordChanged=false}={}) {
  const changes={};
  for(const [key,label] of Object.entries(displayFields)) {
    const old=before?.[key], next=after?.[key];
    if(comparable(old)!==comparable(next))changes[label]={before:old??null,after:next??null};
  }
  const privateChanges=[];
  if(before&&after&&comparable(before.privateLocation)!==comparable(after.privateLocation))privateChanges.push('Location updated');
  if(before&&after&&(comparable(before.privateContact)!==comparable(after.privateContact)||comparable(before.privatePhone)!==comparable(after.privatePhone)))privateChanges.push('Contact information updated');
  if(passwordChanged)privateChanges.push('Password changed');
  return {changes,privateChanges};
}
const dayFormat=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Amman',year:'numeric',month:'2-digit',day:'2-digit'});
const localDay=ms=>dayFormat.format(new Date(ms));
const isoDay=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
const plusDays=(day,n)=>new Date(Date.parse(day)+n*86400000).toISOString().slice(0,10);
// Convert Jordan local midnight to UTC, using the IANA timezone offset for that date.
function midnight(day) {
  const utc=Date.parse(day+'T00:00:00Z');
  const f=new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Amman',timeZoneName:'longOffset'});
  const offset=f.formatToParts(new Date(utc)).find(x=>x.type==='timeZoneName').value;
  const m=/^GMT([+-])(\d{2}):(\d{2})$/.exec(offset);
  return utc-(m?(m[1]==='-'?-1:1)*(Number(m[2])*60+Number(m[3]))*60000:0);
}
export function auditQuery(query,now=Date.now(),exporting=false){
  const today=localDay(now), from=query.from??plusDays(today,-6), to=query.to??today;
  expect(isoDay(from)&&isoDay(to)&&from<=to&&Date.parse(to)-Date.parse(from)<=365*86400000,'Choose a valid date range of at most 366 days.');
  const binds={start:midnight(from),end:midnight(plusDays(to,1))};
  const where=['EVENT_MS IS NOT NULL','EVENT_MS >= :start','EVENT_MS < :end'];
  for(const [key,field,allowed] of [['role','USER_ROLE',auditRoles],['category','EVENT_CATEGORY',auditCategories],['outcome','EVENT_OUTCOME',auditOutcomes]]){
    if(query[key]==null||query[key]==='')continue;
    expect(allowed.includes(query[key]),'Invalid audit filter.');
    binds[key]=query[key];where.push(field+' = :'+key);
  }
  const search=query.search??'';
  expect(typeof search==='string'&&search.length<=150,'Search must be at most 150 characters.');
  if(search.trim()){
    binds.search='%'+search.trim().toLowerCase().replace(/[!%_]/g,s=>'!'+s)+'%';
    where.push("(LOWER(COALESCE(ACTOR_NAME,'')) LIKE :search ESCAPE '!' OR LOWER(ACTION) LIKE :search ESCAPE '!' OR LOWER(REPLACE(ACTION,'_',' ')) LIKE :search ESCAPE '!' OR LOWER(COALESCE(TARGET_TYPE,'')) LIKE :search ESCAPE '!' OR CAST(TARGET_ID AS TEXT) LIKE :search ESCAPE '!' OR CAST(USER_ID AS TEXT) LIKE :search ESCAPE '!')");
  }
  const page=Number(query.page??1);
  expect(Number.isSafeInteger(page)&&page>=1&&page<=100000,'Invalid page.');
  return {where:where.join(' AND '),binds,page:exporting?1:page,limit:exporting?5000:25,from,to};
}
export async function listAudit(tx,query,exporting=false,now=Date.now()){
  const f=auditQuery(query,now,exporting);
  const summary=await first(tx,`SELECT COUNT(*) AS TOTAL, COUNT(DISTINCT USER_ID) AS ACTORS,
    COALESCE(SUM(CASE WHEN EVENT_OUTCOME='failed' THEN 1 ELSE 0 END),0) AS FAILED
    FROM AUDIT_LOGS WHERE ${f.where}`,f.binds);
  const total=Number(summary.TOTAL);
  expect(!exporting||total<=f.limit,'More than 5,000 matching events. Narrow the date range or filters before exporting.',400);
  const rows=await tx.rows(`SELECT AUDIT_ID,USER_ID,USER_ROLE,ACTOR_NAME,ACTION,TARGET_TYPE,TARGET_ID,EVENT_MS,EVENT_CATEGORY,EVENT_OUTCOME,EVENT_DETAILS
    FROM AUDIT_LOGS WHERE ${f.where} ORDER BY EVENT_MS DESC,AUDIT_ID DESC LIMIT :limit OFFSET :offset`,
    {...f.binds,limit:f.limit,offset:(f.page-1)*f.limit});
  return {from:f.from,to:f.to,page:f.page,pageSize:f.limit,total,actors:Number(summary.ACTORS),failed:Number(summary.FAILED),
    events:rows.map(r=>({id:String(r.AUDIT_ID),actorId:r.USER_ID==null?null:String(r.USER_ID),actor:r.ACTOR_NAME??'Unknown user',role:r.USER_ROLE,
      action:r.ACTION,target:r.TARGET_TYPE,targetId:r.TARGET_ID==null?null:String(r.TARGET_ID),time:Number(r.EVENT_MS),
      category:r.EVENT_CATEGORY,outcome:r.EVENT_OUTCOME,details:JSON.parse(r.EVENT_DETAILS||'{}')}))};
}
