import { expect, first, identifier, text } from './records.js';

const dayString = d => new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Amman', year:'numeric', month:'2-digit', day:'2-digit' }).format(d);
export const parentToday = () => dayString(new Date());
const isoDay = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
const local = value => value == null ? null : String(value);
export async function ownedChild(db, actor, childId) {
  expect(actor.role === 'parent', 'This action is unavailable to your role.', 403);
  const id = identifier(childId);
  const child = await first(db, `SELECT s.STUDENT_ID, s.BUS_ID, s.NAME FROM STUDENTS s JOIN STUDENT_GUARDIANS g ON g.STUDENT_ID = s.STUDENT_ID
    WHERE s.STUDENT_ID = :id AND g.USER_ID = :parent AND s.IS_ACTIVE = 1`, { id, parent:actor.id });
  expect(child, 'Student is not linked to this account.', 403);
  return child;
}
export async function absencesForDay(db, day, bus = null) {
  const rows = await db.rows(`SELECT a.STUDENT_ID, s.NAME, s.BUS_ID, TO_CHAR(a.ABSENCE_DATE, 'YYYY-MM-DD') AS DAY,
    CAST(a.REPORTED_AT AS TEXT) AS REPORTED FROM PARENT_ABSENCES a JOIN STUDENTS s ON s.STUDENT_ID = a.STUDENT_ID
    WHERE a.ABSENCE_DATE = TO_DATE(:day, 'YYYY-MM-DD') AND (:bus::integer IS NULL OR s.BUS_ID = :bus) ORDER BY s.NAME`, { day,bus });
  return rows.map(r => ({id:String(r.STUDENT_ID),name:r.NAME,bus:String(r.BUS_ID),date:r.DAY,reported:r.REPORTED}));
}

export async function reportAbsence(db, actor, body, replan) {
  const child = await ownedChild(db, actor, body.childId);
  const student = Number(child.STUDENT_ID), bus = child.BUS_ID;
  expect(bus != null, 'The student has no assigned bus.', 409);
  const day = body.date ?? parentToday(), today = parentToday();
  expect(isoDay(day) && day >= today && day <= new Date(Date.parse(today)+30*86400000).toISOString().slice(0,10),
    'Choose a date from today through the next 30 days.');
  // Same lock order as route saving. Never change a pickup already confirmed.
  await first(db,'SELECT BUS_ID FROM BUSES WHERE BUS_ID = :bus FOR UPDATE',{bus});
  const locked=await first(db,'SELECT BUS_ID FROM STUDENTS WHERE STUDENT_ID = :student FOR UPDATE',{student});
  expect(locked?.BUS_ID === bus,'Bus assignment changed. Refresh and retry.',409);
  await ownedChild(db,actor,student);
  if (await first(db,"SELECT STUDENT_ID FROM PARENT_ABSENCES WHERE STUDENT_ID = :student AND ABSENCE_DATE = TO_DATE(:day, 'YYYY-MM-DD')",{student,day})) return {status:'already_reported'};
  const trips = await db.rows(`SELECT t.TRIP_ID,t.STATUS,t.TRIP_TYPE,x.STATUS AS STOP_STATUS FROM TRIPS t JOIN TRIP_STOPS x ON x.TRIP_ID = t.TRIP_ID
    WHERE t.BUS_ID = :bus AND t.TRIP_DATE = TO_DATE(:day, 'YYYY-MM-DD') AND x.STUDENT_ID = :student AND t.STATUS <> 'CANCELLED' ORDER BY t.TRIP_ID`,{bus,day,student});
  for (const trip of trips) {
    const current = await first(db,'SELECT STATUS FROM TRIPS WHERE TRIP_ID = :id FOR UPDATE',{id:trip.TRIP_ID});
    const stop = await first(db,'SELECT STATUS FROM TRIP_STOPS WHERE TRIP_ID = :id AND STUDENT_ID = :student',{id:trip.TRIP_ID,student});
    trip.STATUS=current.STATUS;
    expect((current.STATUS === 'PLANNED' || (current.STATUS === 'IN_PROGRESS' && trip.TRIP_TYPE !== 'AFTERNOON')) && stop?.STATUS === 'PENDING','A full-day absence cannot be reported after pickup, afternoon boarding or trip completion. Contact the school.',409);
  }
  await db.execute("INSERT INTO PARENT_ABSENCES (STUDENT_ID, ABSENCE_DATE, REPORTED_BY) VALUES (:student, TO_DATE(:day, 'YYYY-MM-DD'), :parent)",{student,day,parent:actor.id});
  for (const trip of trips) {
    await db.execute("UPDATE TRIP_STOPS SET STATUS = 'ABSENT', ETA_OFFSET_SECONDS = NULL WHERE TRIP_ID = :id AND STUDENT_ID = :student AND STATUS = 'PENDING'",{id:trip.TRIP_ID,student});
    await replan(trip.TRIP_ID, trip.STATUS);
  }
  return {status:trips.length?'route_updated':'reported'};
}

// Only the reporting guardian may undo a future full-day absence. Lock the
// bus before the student, as in reportAbsence/savePlan/startDriverRun.
export async function cancelAbsence(db,actor,body,replan){
  const child=await ownedChild(db,actor,body.childId);
  const student=Number(child.STUDENT_ID),bus=child.BUS_ID,day=body.date;
  expect(isoDay(day)&&day>parentToday(),'Only future absences can be cancelled. Contact the school for today or past dates.',409);
  const vehicle=bus==null?null:await first(db,'SELECT BUS_ID,CAPACITY FROM BUSES WHERE BUS_ID=:bus FOR UPDATE',{bus});
  const locked=await first(db,'SELECT BUS_ID FROM STUDENTS WHERE STUDENT_ID=:student FOR UPDATE',{student});
  expect(locked&&locked.BUS_ID===bus,'Bus assignment changed. Refresh and retry.',409);
  await ownedChild(db,actor,student);
  // Recheck the date after acquiring locks (the day could have changed).
  expect(day>parentToday(),'Only future absences can be cancelled. Contact the school for today.',409);
  const report=await first(db,"SELECT REPORTED_BY FROM PARENT_ABSENCES WHERE STUDENT_ID=:student AND ABSENCE_DATE=TO_DATE(:day, 'YYYY-MM-DD') FOR UPDATE",{student,day});
  if(!report)return {status:'already_cancelled',plansUpdated:0};
  expect(Number(report.REPORTED_BY)===Number(actor.id),'Only the parent who reported this absence can cancel it.',403);
  const candidates=bus==null?[]:await db.rows(`SELECT TRIP_ID FROM TRIPS WHERE BUS_ID=:bus
    AND TRIP_DATE=TO_DATE(:day, 'YYYY-MM-DD') AND STATUS <> 'CANCELLED' ORDER BY TRIP_ID`,{bus,day});
  const restore=[];
  for(const candidate of candidates){
    const id=candidate.TRIP_ID;
    const trip=await first(db,'SELECT STATUS, CURRENT_ROUTE_VERSION FROM TRIPS WHERE TRIP_ID=:id FOR UPDATE',{id});
    if(trip?.STATUS==='CANCELLED')continue;
    expect(trip?.STATUS==='PLANNED','A trip for this date has already started or finished. Contact the school.',409);
    const stop=await first(db,'SELECT STATUS FROM TRIP_STOPS WHERE TRIP_ID=:id AND STUDENT_ID=:student',{id,student});
    if(stop){
      expect(['ABSENT','PENDING'].includes(stop.STATUS),'The student stop has already been confirmed. Contact the school.',409);
      if(stop.STATUS==='ABSENT')restore.push({id,existing:true});
    }else{
      // A plan generated while the absence was recorded excludes this child.
      // Restore the child to that plan; leave an older, unrelated manual subset
      // untouched. A new driver-run roster will include the child automatically.
      const newPlan=await first(db,`SELECT ROUTE_ID FROM BUS_ROUTES WHERE TRIP_ID=:id AND VERSION=:version
        AND CREATED_AT >= (SELECT REPORTED_AT FROM PARENT_ABSENCES WHERE STUDENT_ID=:student AND ABSENCE_DATE=TO_DATE(:day, 'YYYY-MM-DD'))`,{id,version:trip.CURRENT_ROUTE_VERSION,student,day});
      if(newPlan)restore.push({id,existing:false});
    }
  }
  // Validate every affected plan before changing any attendance records.
  let location;
  for(const item of restore){
    const cap=Math.min(25,Number(vehicle?.CAPACITY??30));
    const count=await first(db,"SELECT COUNT(*) AS N FROM TRIP_STOPS WHERE TRIP_ID=:id AND STATUS='PENDING'",{id:item.id});
    expect(Number(count.N)<cap,'A planned bus is full. Ask the school to adjust the plan before cancelling this absence.',409);
    if(!location)location=await first(db,'SELECT LATITUDE,LONGITUDE,ADDRESS FROM STUDENT_LOCATIONS WHERE STUDENT_ID=:student AND IS_DEFAULT=1 ORDER BY LOCATION_ID FETCH FIRST 1 ROW ONLY',{student});
    expect(location&&Number.isFinite(Number(location.LATITUDE))&&Number.isFinite(Number(location.LONGITUDE))&&Number(location.LATITUDE)>=29&&Number(location.LATITUDE)<=33.5&&Number(location.LONGITUDE)>=34.8&&Number(location.LONGITUDE)<=39.4,
      'The pickup location is unavailable. Ask the school to update it before cancelling.',409);
  }
  expect(!restore.length||typeof replan==='function','Route updating is unavailable. Try again.',503);
  await db.execute("DELETE FROM PARENT_ABSENCES WHERE STUDENT_ID=:student AND ABSENCE_DATE=TO_DATE(:day, 'YYYY-MM-DD') AND REPORTED_BY=:parent",{student,day,parent:actor.id});
  for(const item of restore){
    const id=item.id;
    if(item.existing)await db.execute("UPDATE TRIP_STOPS SET STATUS='PENDING', ETA_OFFSET_SECONDS=NULL, ACTUAL_TIME=NULL, APPROACHED_AT=NULL WHERE TRIP_ID=:id AND STUDENT_ID=:student AND STATUS='ABSENT'",{id,student});
    else{
      const order=await first(db,'SELECT COALESCE(MAX(STOP_ORDER),0) AS LAST_ORDER, COALESCE(MAX(BASELINE_ORDER),0) AS LAST_BASELINE FROM TRIP_STOPS WHERE TRIP_ID=:id',{id});
      await db.execute(`INSERT INTO TRIP_STOPS (TRIP_ID,STOP_ORDER,BASELINE_ORDER,STUDENT_ID,LATITUDE,LONGITUDE,ADDRESS)
        VALUES (:id,:position,:baseline,:student,:lat,:lng,:area)`,{id,position:Number(order.LAST_ORDER)+1,baseline:Number(order.LAST_BASELINE)+1,student,lat:location.LATITUDE,lng:location.LONGITUDE,area:location.ADDRESS??''});
    }
    await replan(id);
  }
  return {status:'cancelled',plansUpdated:restore.length};
}

const requestRow = r => ({ id:String(r.REQUEST_ID),childId:String(r.STUDENT_ID),child:r.CHILD_NAME, parent:r.PARENT_NAME,
  kind:r.KIND, message:r.MESSAGE, address:r.ADDRESS,lat:r.LATITUDE,lng:r.LONGITUDE,status:r.STATUS,
  note:r.ADMIN_NOTE,created:local(r.CREATED),reviewed:local(r.REVIEWED) });
const requestSelect = `SELECT r.*, s.NAME AS CHILD_NAME, u.NAME AS PARENT_NAME, CAST(r.CREATED_AT AS TEXT) AS CREATED,
  CAST(r.REVIEWED_AT AS TEXT) AS REVIEWED FROM PARENT_REQUESTS r JOIN STUDENTS s ON s.STUDENT_ID = r.STUDENT_ID JOIN USERS u ON u.USER_ID = r.PARENT_ID`;
export async function parentRequests(db, actor, childId) {
  const child = await ownedChild(db,actor,childId);
  return (await db.rows(requestSelect+' WHERE r.PARENT_ID = :parent AND r.STUDENT_ID = :student ORDER BY r.REQUEST_ID DESC FETCH FIRST 100 ROWS ONLY',{parent:actor.id,student:child.STUDENT_ID})).map(requestRow);
}
export async function createParentRequest(db,actor,body) {
  const child = await ownedChild(db,actor,body.childId);
  const kind = body.kind;
  expect(['ISSUE','LOCATION'].includes(kind),'Choose a valid request type.');
  const message = text(body.message,'Message',1000);
  const address = kind==='LOCATION'?text(body.address,'New pickup address',250):null;
  const lat = kind==='LOCATION'?body.lat:null, lng = kind==='LOCATION'?body.lng:null;
  if (kind==='LOCATION') expect(Number.isFinite(lat)&&lat>=29&&lat<=33.5&&Number.isFinite(lng)&&lng>=34.8&&lng<=39.4,'Enter valid pickup coordinates in Jordan.');
  // Limit pending requests per child/parent; serialize via student's row.
  await first(db,'SELECT STUDENT_ID FROM STUDENTS WHERE STUDENT_ID = :student FOR UPDATE',{student:child.STUDENT_ID});
  await ownedChild(db,actor,child.STUDENT_ID);
  const pending = await first(db,"SELECT COUNT(*) AS N FROM PARENT_REQUESTS WHERE STUDENT_ID = :student AND PARENT_ID = :parent AND STATUS = 'PENDING'",{student:child.STUDENT_ID,parent:actor.id});
  expect(Number(pending.N)<5,'You have five pending requests. Wait for the administrator to review them.',409);
  await db.execute('INSERT INTO PARENT_REQUESTS (STUDENT_ID, PARENT_ID, KIND, MESSAGE, ADDRESS, LATITUDE, LONGITUDE) VALUES (:student,:parent,:kind,:message,:address,:lat,:lng)',
    {student:child.STUDENT_ID,parent:actor.id,kind,message,address,lat,lng});
  return parentRequests(db,actor,childIdFrom(child));
}
const childIdFrom = child => child.STUDENT_ID;
export async function adminParentInbox(db,actor) {
  expect(actor.role==='admin','This action is unavailable to your role.',403);
  const requests = (await db.rows(requestSelect+" ORDER BY CASE WHEN r.STATUS = 'PENDING' THEN 0 ELSE 1 END, r.REQUEST_ID DESC FETCH FIRST 200 ROWS ONLY")).map(requestRow);
  const absences = (await db.rows(`SELECT a.STUDENT_ID, s.NAME, s.BUS_ID, TO_CHAR(a.ABSENCE_DATE, 'YYYY-MM-DD') AS DAY, CAST(a.REPORTED_AT AS TEXT) AS REPORTED
    FROM PARENT_ABSENCES a JOIN STUDENTS s ON s.STUDENT_ID = a.STUDENT_ID WHERE a.ABSENCE_DATE >= TO_DATE(:day, 'YYYY-MM-DD') ORDER BY a.ABSENCE_DATE,s.NAME FETCH FIRST 200 ROWS ONLY`,{day:parentToday()}))
    .map(r=>({id:String(r.STUDENT_ID),name:r.NAME,bus:String(r.BUS_ID),date:r.DAY,reported:r.REPORTED}));
  return {requests,absences};
}
export async function reviewParentRequest(db,actor,id,body,replan) {
  expect(actor.role==='admin','This action is unavailable to your role.',403);
  const request = await first(db,'SELECT * FROM PARENT_REQUESTS WHERE REQUEST_ID = :id FOR UPDATE',{id});
  expect(request,'Request not found.',404);
  expect(request.STATUS==='PENDING','This request has already been reviewed.',409);
  const status = body.status;
  expect((request.KIND==='LOCATION'?['APPROVED','REJECTED']:['RESOLVED','REJECTED']).includes(status),'Invalid review action.');
  const note = text(body.note,'Response to parent',500);
  if (status==='APPROVED') {
    const student = request.STUDENT_ID;
    const initial = await first(db,'SELECT BUS_ID FROM STUDENTS WHERE STUDENT_ID = :student AND IS_ACTIVE = 1',{student});
    expect(initial,'Student is no longer active.',409);
    if (initial.BUS_ID != null) await first(db,'SELECT BUS_ID FROM BUSES WHERE BUS_ID = :bus FOR UPDATE',{bus:initial.BUS_ID});
    const locked = await first(db,'SELECT BUS_ID FROM STUDENTS WHERE STUDENT_ID = :student AND IS_ACTIVE = 1 FOR UPDATE',{student});
    expect(locked && locked.BUS_ID === initial.BUS_ID,'Bus assignment changed. Retry.',409);
    expect(await first(db,'SELECT STUDENT_ID FROM STUDENT_GUARDIANS WHERE STUDENT_ID = :student AND USER_ID = :parent',{student,parent:request.PARENT_ID}),'Requester is no longer linked to this student.',409);
    // Expired PLANNED rows and completed/cancelled history are not live work.
    // Lock each potentially affected trip in a fixed order; a concurrent driver
    // start either completes first and blocks approval or waits for the revision.
    const today=parentToday();
    const candidates=await db.rows(`SELECT t.TRIP_ID FROM TRIPS t JOIN TRIP_STOPS x ON x.TRIP_ID=t.TRIP_ID
      WHERE x.STUDENT_ID=:student AND (t.STATUS='IN_PROGRESS' OR (t.STATUS='PLANNED' AND t.TRIP_DATE>=TO_DATE(:today, 'YYYY-MM-DD')))
      ORDER BY t.TRIP_ID`,{student,today});
    const planned=[];
    for(const candidate of candidates){
      const trip=await first(db,"SELECT STATUS,TO_CHAR(TRIP_DATE, 'YYYY-MM-DD') AS DAY FROM TRIPS WHERE TRIP_ID=:id FOR UPDATE",{id:candidate.TRIP_ID});
      expect(trip?.STATUS!=='IN_PROGRESS','Wait for the active trip to finish before approving a new pickup location.',409);
      if(trip?.STATUS==='PLANNED'&&trip.DAY>=today){
        const stop=await first(db,"SELECT STATUS FROM TRIP_STOPS WHERE TRIP_ID=:id AND STUDENT_ID=:student",{id:candidate.TRIP_ID,student});
        if(stop?.STATUS==='PENDING')planned.push(candidate.TRIP_ID);
      }
    }
    expect(!planned.length || typeof replan==='function','Planned route recalculation is unavailable.',503);
    const binds = {student,area:request.ADDRESS,lat:request.LATITUDE,lng:request.LONGITUDE};
    const changed=await db.execute('UPDATE STUDENT_LOCATIONS SET ADDRESS=:area,LATITUDE=:lat,LONGITUDE=:lng WHERE STUDENT_ID=:student AND IS_DEFAULT=1',binds);
    if(!changed.rowsAffected) await db.execute("INSERT INTO STUDENT_LOCATIONS (STUDENT_ID,LABEL,ADDRESS,LATITUDE,LONGITUDE,IS_DEFAULT) VALUES (:student,'Pickup',:area,:lat,:lng,1)",binds);
    for(const tripId of planned)await replan(tripId);
  }
  await db.execute('UPDATE PARENT_REQUESTS SET STATUS=:status,ADMIN_NOTE=:note,REVIEWED_BY=:actor,REVIEWED_AT=LOCALTIMESTAMP WHERE REQUEST_ID=:id',{id,status,note,actor:actor.id});
}
export async function archiveParentHistory(db,tripId) {
  await db.execute(`INSERT INTO PARENT_TRIP_HISTORY (TRIP_ID,STUDENT_ID,TRIP_DATE,BUS_ID,PLATE,STATUS,STARTED_AT,PICKUP_AT,FINISHED_AT)
    SELECT t.TRIP_ID,x.STUDENT_ID,t.TRIP_DATE,t.BUS_ID,b.PLATE_NUMBER,x.STATUS,t.STARTED_AT,x.ACTUAL_TIME,t.FINISHED_AT
    FROM TRIPS t JOIN TRIP_STOPS x ON x.TRIP_ID=t.TRIP_ID JOIN BUSES b ON b.BUS_ID=t.BUS_ID
    WHERE t.TRIP_ID=:id AND t.STATUS='COMPLETED' AND t.STARTED_AT IS NOT NULL AND t.FINISHED_AT IS NOT NULL
    ON CONFLICT (TRIP_ID,STUDENT_ID,STARTED_AT) DO NOTHING`,{id:tripId});
}
// A closed afternoon run does not establish a home handover for pending/onboard stops.
const unconfirmedHomeDropoff=(type,status)=>type==='AFTERNOON'&&['PENDING','PICKED_UP'].includes(status);
export async function parentHistory(db,actor,childId) {
  const child=await ownedChild(db,actor,childId);
  const rows=await db.rows(`SELECT h.TRIP_ID,TO_CHAR(h.TRIP_DATE, 'YYYY-MM-DD') AS DAY,h.BUS_ID,h.PLATE,h.STATUS,
    t.TRIP_TYPE, CAST(CASE WHEN t.TRIP_TYPE='AFTERNOON' AND h.STATUS='DROPPED' THEN h.STARTED_AT ELSE h.PICKUP_AT END AS TEXT) AS PICKUP,CAST(CASE WHEN t.TRIP_TYPE='AFTERNOON' THEN h.PICKUP_AT ELSE h.FINISHED_AT END AS TEXT) AS FINISHED
    FROM PARENT_TRIP_HISTORY h JOIN TRIPS t ON t.TRIP_ID=h.TRIP_ID WHERE h.STUDENT_ID=:student
    UNION ALL
    SELECT t.TRIP_ID,TO_CHAR(t.TRIP_DATE, 'YYYY-MM-DD') AS DAY,t.BUS_ID,b.PLATE_NUMBER,x.STATUS,
    t.TRIP_TYPE, CAST(CASE WHEN t.TRIP_TYPE='AFTERNOON' AND x.STATUS='DROPPED' THEN t.STARTED_AT ELSE x.ACTUAL_TIME END AS TEXT),CAST(CASE WHEN t.TRIP_TYPE='AFTERNOON' THEN x.ACTUAL_TIME ELSE t.FINISHED_AT END AS TEXT)
    FROM TRIPS t JOIN TRIP_STOPS x ON x.TRIP_ID=t.TRIP_ID JOIN BUSES b ON b.BUS_ID=t.BUS_ID
    WHERE x.STUDENT_ID=:student AND t.STATUS='COMPLETED' AND NOT EXISTS(SELECT 1 FROM PARENT_TRIP_HISTORY h WHERE h.TRIP_ID=t.TRIP_ID AND h.STUDENT_ID=x.STUDENT_ID AND h.STARTED_AT=t.STARTED_AT)
    UNION ALL
    SELECT NULL AS TRIP_ID,TO_CHAR(a.ABSENCE_DATE, 'YYYY-MM-DD') AS DAY,s.BUS_ID,b.PLATE_NUMBER,'REPORTED_ABSENT' AS STATUS,NULL AS TRIP_TYPE,NULL AS PICKUP,NULL AS FINISHED
    FROM PARENT_ABSENCES a JOIN STUDENTS s ON s.STUDENT_ID=a.STUDENT_ID LEFT JOIN BUSES b ON b.BUS_ID=s.BUS_ID
    WHERE a.STUDENT_ID=:student AND a.ABSENCE_DATE <= TO_DATE(:today, 'YYYY-MM-DD')
    AND NOT EXISTS(SELECT 1 FROM PARENT_TRIP_HISTORY h WHERE h.STUDENT_ID=a.STUDENT_ID AND h.TRIP_DATE=a.ABSENCE_DATE)
    AND NOT EXISTS(SELECT 1 FROM TRIPS t JOIN TRIP_STOPS x ON x.TRIP_ID=t.TRIP_ID WHERE x.STUDENT_ID=a.STUDENT_ID AND t.TRIP_DATE=a.ABSENCE_DATE AND t.STATUS='COMPLETED')
    ORDER BY DAY DESC, FINISHED DESC FETCH FIRST 100 ROWS ONLY`,{student:child.STUDENT_ID,today:parentToday()});
  return rows.map((r,i)=>({id:String(r.TRIP_ID)+'-'+i,date:r.DAY,bus:String(r.BUS_ID),plate:r.PLATE,type:r.TRIP_TYPE,status:unconfirmedHomeDropoff(r.TRIP_TYPE,r.STATUS)?'NOT_DROPPED':r.STATUS,pickup:r.PICKUP,arrival:r.STATUS==='DROPPED'?r.FINISHED:null}));
}

// Called only after a validated GPS fix is stored for the assigned active trip.
// A proximity alert is latched once per trip stop, with no extra Google call.
export async function markApproaching(db,tripId,location) {
  const next = await first(db,`SELECT x.STUDENT_ID,x.LATITUDE,x.LONGITUDE FROM TRIP_STOPS x JOIN TRIPS t ON t.TRIP_ID=x.TRIP_ID
    JOIN BUS_ROUTES r ON r.TRIP_ID=t.TRIP_ID AND r.VERSION=t.CURRENT_ROUTE_VERSION
    JOIN BUS_ROUTE_STOPS rs ON rs.ROUTE_ID=r.ROUTE_ID AND rs.STUDENT_ID=x.STUDENT_ID
    WHERE x.TRIP_ID=:id AND (x.STATUS='PENDING' OR (t.TRIP_TYPE='AFTERNOON' AND x.STATUS='PICKED_UP')) ORDER BY rs.STOP_POSITION FETCH FIRST 1 ROW ONLY`,{id:tripId});
  if (!next) return;
  const rad = x => x*Math.PI/180;
  const a=Math.sin(rad(location.lat-next.LATITUDE)/2)**2+Math.cos(rad(location.lat))*Math.cos(rad(next.LATITUDE))*Math.sin(rad(location.lng-next.LONGITUDE)/2)**2;
  const meters=6371000*2*Math.asin(Math.min(1,Math.sqrt(a)));
  if (meters + location.accuracy <= 750) await db.execute('UPDATE TRIP_STOPS SET APPROACHED_AT=COALESCE(APPROACHED_AT,LOCALTIMESTAMP) WHERE TRIP_ID=:id AND STUDENT_ID=:student',{id:tripId,student:next.STUDENT_ID});
}

export async function parentTripDetails(db,child,tripRow,trip,now=Date.now(),actorId=null) {
  const day=tripRow?.DAY ?? parentToday();
  const afternoon=tripRow?.TRIP_TYPE==='AFTERNOON';
  const absenceRows=await db.rows(`SELECT TO_CHAR(ABSENCE_DATE, 'YYYY-MM-DD') AS DAY,CAST(REPORTED_AT AS TEXT) AS REPORTED,REPORTED_BY FROM PARENT_ABSENCES
    WHERE STUDENT_ID=:student AND ABSENCE_DATE >= TO_DATE(:today, 'YYYY-MM-DD') ORDER BY ABSENCE_DATE FETCH FIRST 31 ROWS ONLY`,{student:Number(child.id),today:parentToday()});
  const absences=absenceRows.map(r=>({date:r.DAY,reported:r.REPORTED,canCancel:r.DAY>parentToday()&&actorId!=null&&Number(r.REPORTED_BY)===Number(actorId)}));
  const own=tripRow?await first(db,`SELECT STATUS,ETA_OFFSET_SECONDS,CAST(ACTUAL_TIME AS TEXT) AS PICKUP,CAST(APPROACHED_AT AS TEXT) AS APPROACHED,LATITUDE,LONGITUDE,ADDRESS FROM TRIP_STOPS
    WHERE TRIP_ID=:id AND STUDENT_ID=:student`,{id:tripRow.TRIP_ID,student:Number(child.id)}):null;
  let tracking='unavailable',location=null,eta=null,stopsBefore=null,calculatedAge=null;
  const active=trip && tripRow?.STATUS==='IN_PROGRESS' && ['PENDING','PICKED_UP'].includes(own?.STATUS);
  if(active){
    const row=await first(db,'SELECT LATITUDE,LONGITUDE,ACCURACY_M,FIX_MS,RECEIVED_MS FROM FLEET_LIVE_POSITIONS WHERE TRIP_ID=:id',{id:tripRow.TRIP_ID});
    if(row){
      const age=Math.max(0,now-Number(row.FIX_MS),now-Number(row.RECEIVED_MS));
      if(age<=300000){tracking=age<=45000?'live':'stale';location={lat:row.LATITUDE,lng:row.LONGITUDE,accuracy:row.ACCURACY_M,timestamp:Number(row.FIX_MS),ageMs:age};}
    }
    const index=trip.route.remainingOrder.findIndex(s=>s.id===child.id);
    stopsBefore=(afternoon||own.STATUS==='PENDING')&&index>=0?index:null;
    const plan=await first(db,`SELECT EXTRACT(EPOCH FROM (LOCALTIMESTAMP - CREATED_AT)) AS AGE_SECONDS FROM BUS_ROUTES WHERE TRIP_ID=:id AND VERSION=:version`,{id:tripRow.TRIP_ID,version:tripRow.CURRENT_ROUTE_VERSION});
    const age=Number(plan?.AGE_SECONDS);
    calculatedAge=Number.isFinite(age)?Math.max(0,age):null;
    const seconds=!afternoon&&own.STATUS==='PICKED_UP'?(trip.route.optimized.minutes==null?null:trip.route.optimized.minutes*60):own.ETA_OFFSET_SECONDS;
    // Do not present a countdown that has expired as "arrived". No extra API call.
    if(seconds!=null&&calculatedAge!=null&&Number(seconds)>calculatedAge&&calculatedAge<=300) eta=Math.ceil((Number(seconds)-calculatedAge)/60);
  }
  const unconfirmed=tripRow?.STATUS==='COMPLETED'&&unconfirmedHomeDropoff(tripRow.TRIP_TYPE,own?.STATUS);
  const notifications=[];
  const add=(type,message,time)=>{if(time) notifications.push({id:(tripRow?.TRIP_ID??'')+'-'+type+'-'+time,type,message,time});};
  if(own?.STATUS==='PENDING'||own?.STATUS==='PICKED_UP'||own?.STATUS==='DROPPED') add('approaching',afternoon?'Bus is approaching your home.':'Bus is approaching your pickup location.',own.APPROACHED);
  if(afternoon && own && own.STATUS!=='ABSENT' && tripRow?.STARTED_AT){
    const departure=await first(db,'SELECT CAST(STARTED_AT AS TEXT) AS STARTED FROM TRIPS WHERE TRIP_ID=:id',{id:tripRow.TRIP_ID});
    add('departure','Your child left school on the bus.',departure?.STARTED);
  } else if(!afternoon) add('pickup','Your child was picked up.',own?.PICKUP);
  // Retrieve local wall-clock finish time without depending on Node host timezone.
  if(own?.STATUS==='DROPPED'){
    const finish=await first(db,'SELECT CAST(FINISHED_AT AS TEXT) AS FINISHED FROM TRIPS WHERE TRIP_ID=:id',{id:tripRow.TRIP_ID});
    add('arrival',afternoon?'Your child was dropped off at home.':'Your child arrived at school.',afternoon?own.PICKUP:finish?.FINISHED);
  }
  if(unconfirmed){
    const finish=await first(db,'SELECT CAST(FINISHED_AT AS TEXT) AS FINISHED FROM TRIPS WHERE TRIP_ID=:id',{id:tripRow.TRIP_ID});
    add('unconfirmed-home','The trip ended without a confirmed home drop-off. Contact the school to verify your child’s arrival.',finish?.FINISHED);
  }
  for(const a of absences) add('absence-'+a.date,'Absence reported for '+a.date+'.',a.reported);
  const useSnapshot=own && ['PLANNED','IN_PROGRESS'].includes(tripRow?.STATUS) && ['PENDING','PICKED_UP'].includes(own.STATUS);
  const pickup=useSnapshot?{lat:own.LATITUDE,lng:own.LONGITUDE,area:own.ADDRESS}: {lat:child.lat,lng:child.lng,area:child.area};
  return {day,absences,stopStatus:unconfirmed?'NOT_DROPPED':own?.STATUS??null,tracking,location,eta,etaAt:eta!=null?now+eta*60000:null,calculatedAge,stopsBefore,pickup,notifications,generatedAt:now};
}
