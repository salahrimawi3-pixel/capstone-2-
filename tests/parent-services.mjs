import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ammanDay, dashboard, savePlan, updateTrip, validDriverLocation, monitorTripTraffic, reserveNavigationReroute, navigationReservationCurrent, NAVIGATION_REROUTE_COOLDOWN_MS } from '../backend/trips.js';
import { saveAccount, removeAccount, addBus, updateBus, removeBus, saveStudent, removeStudent, parents, drivers, students, buses } from '../backend/records.js';
import { readAdminTrip, cancelAdminTrip, regenerateRemainingRoute, planInputs } from '../backend/trips.js';
import { recordFleetLocation, adminFleet, adminAnalytics, analyticsTrip } from '../backend/fleetAnalytics.js';
import { reportAbsence, createParentRequest, parentRequests, adminParentInbox, reviewParentRequest, parentHistory, parentToday } from '../backend/parentServices.js';

const sqlite = new DatabaseSync(':memory:');
// Minimal relational fixture with the columns used by the production trip code.
sqlite.exec(`
CREATE TABLE USERS (USER_ID INTEGER PRIMARY KEY, NAME TEXT, EMAIL TEXT UNIQUE, PASSWORD_HASH TEXT, USER_ROLE TEXT, HOME_LATITUDE REAL, HOME_LONGITUDE REAL, IS_ACTIVE INTEGER DEFAULT 1);
CREATE TABLE USER_PHONES (USER_ID INTEGER, PHONE_NUMBER TEXT, IS_PRIMARY INTEGER DEFAULT 1);
CREATE TABLE SCHOOLS (SCHOOL_ID INTEGER PRIMARY KEY, NAME TEXT, LATITUDE REAL, LONGITUDE REAL, ADDRESS TEXT, START_TIME TEXT DEFAULT '07:30', END_TIME TEXT DEFAULT '14:00', IS_ACTIVE INTEGER DEFAULT 1);
CREATE TABLE BUSES (BUS_ID INTEGER PRIMARY KEY, SCHOOL_ID INTEGER, DRIVER_ID INTEGER, PLATE_NUMBER TEXT, CAPACITY INTEGER, IS_ACTIVE INTEGER DEFAULT 1);
CREATE TABLE STUDENTS (STUDENT_ID INTEGER PRIMARY KEY, NAME TEXT, BUS_ID INTEGER, SCHOOL_ID INTEGER, IS_ACTIVE INTEGER DEFAULT 1);
CREATE TABLE STUDENT_LOCATIONS (LOCATION_ID INTEGER PRIMARY KEY, STUDENT_ID INTEGER, ADDRESS TEXT, LABEL TEXT, LATITUDE REAL, LONGITUDE REAL, IS_DEFAULT INTEGER);
CREATE TABLE STUDENT_GUARDIANS (STUDENT_ID INTEGER, USER_ID INTEGER, PRIMARY KEY(STUDENT_ID, USER_ID));
CREATE TABLE TRIPS (TRIP_ID INTEGER PRIMARY KEY, BUS_ID INTEGER, DRIVER_ID INTEGER, SCHOOL_ID INTEGER, TRIP_TYPE TEXT, TRIP_DATE TEXT,
  BASELINE_DISTANCE_M INTEGER, BASELINE_DURATION_S INTEGER, CURRENT_ROUTE_VERSION INTEGER, STATUS TEXT DEFAULT 'PLANNED', STARTED_AT TEXT, FINISHED_AT TEXT,
  TRAFFIC_CHECK_COUNT INTEGER DEFAULT 0, TRAFFIC_LAST_CHECK_MS INTEGER DEFAULT 0, TRAFFIC_REROUTE_COUNT INTEGER DEFAULT 0, TRAFFIC_LAST_REROUTE_MS INTEGER DEFAULT 0, NAVIGATION_REROUTE_COUNT INTEGER DEFAULT 0, NAVIGATION_LAST_REROUTE_MS INTEGER DEFAULT 0, ROUTING_USAGE_KEY TEXT);
CREATE TABLE ROUTING_USAGE (SCOPE TEXT PRIMARY KEY, MATRIX_LIMIT INTEGER, MATRIX_ELEMENTS INTEGER DEFAULT 0, ROUTE_PRO INTEGER DEFAULT 0, ROUTE_ENTERPRISE INTEGER DEFAULT 0);
CREATE TABLE TRIP_STOPS (TRIP_ID INTEGER, STOP_ORDER INTEGER, BASELINE_ORDER INTEGER, STUDENT_ID INTEGER, LATITUDE REAL, LONGITUDE REAL, ADDRESS TEXT,
  ETA_OFFSET_SECONDS INTEGER, APPROACHED_AT TEXT, STATUS TEXT DEFAULT 'PENDING', ACTUAL_TIME TEXT, PRIMARY KEY (TRIP_ID, STOP_ORDER));
CREATE TABLE BUS_ROUTES (ROUTE_ID INTEGER PRIMARY KEY, TRIP_ID INTEGER, VERSION INTEGER, REASON TEXT, TOTAL_DISTANCE_M INTEGER, TOTAL_DURATION_S INTEGER,
  POLYLINE TEXT, PLAN_KEY TEXT, MATRIX_SOURCE TEXT, ALGORITHM TEXT DEFAULT 'TWO_OPT', CREATED_AT TEXT DEFAULT CURRENT_TIMESTAMP, STATUS TEXT DEFAULT 'ACTIVE', START_LATITUDE REAL, START_LONGITUDE REAL, START_SOURCE TEXT,
  UNIQUE(TRIP_ID, VERSION));

CREATE TABLE PARENT_ABSENCES (STUDENT_ID INTEGER, ABSENCE_DATE TEXT, REPORTED_BY INTEGER, REPORTED_AT TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(STUDENT_ID, ABSENCE_DATE));
CREATE TABLE PARENT_REQUESTS (REQUEST_ID INTEGER PRIMARY KEY, STUDENT_ID INTEGER, PARENT_ID INTEGER, KIND TEXT, MESSAGE TEXT, ADDRESS TEXT,LATITUDE REAL,LONGITUDE REAL,STATUS TEXT DEFAULT 'PENDING',ADMIN_NOTE TEXT,CREATED_AT TEXT DEFAULT CURRENT_TIMESTAMP,REVIEWED_AT TEXT,REVIEWED_BY INTEGER);
CREATE TABLE PARENT_TRIP_HISTORY (HISTORY_ID INTEGER PRIMARY KEY,TRIP_ID INTEGER,STUDENT_ID INTEGER,TRIP_DATE TEXT,BUS_ID INTEGER,PLATE TEXT,STATUS TEXT,STARTED_AT TEXT,PICKUP_AT TEXT,FINISHED_AT TEXT,UNIQUE(TRIP_ID,STUDENT_ID,STARTED_AT));
CREATE TABLE FLEET_LIVE_POSITIONS (TRIP_ID INTEGER PRIMARY KEY, LATITUDE REAL, LONGITUDE REAL, ACCURACY_M REAL, FIX_MS INTEGER, RECEIVED_MS INTEGER);
CREATE TABLE BUS_ROUTE_STOPS (ROUTE_ID INTEGER, STOP_POSITION INTEGER, STUDENT_ID INTEGER, PRIMARY KEY(ROUTE_ID, STOP_POSITION));
INSERT INTO USERS (USER_ID, NAME, USER_ROLE) VALUES (1, 'Driver', 'driver'), (2, 'Parent', 'parent');
INSERT INTO SCHOOLS (SCHOOL_ID, NAME, LATITUDE, LONGITUDE) VALUES (1, 'School', 31.94, 35.89);
INSERT INTO BUSES VALUES (1, 1, 1, 'T-001', 6, 1);
INSERT INTO STUDENTS (STUDENT_ID, NAME, BUS_ID) VALUES (1,'A',1),(2,'B',1),(3,'C',1);
INSERT INTO STUDENT_LOCATIONS VALUES (1,1,'A','Pickup',31.95,35.90,1),(2,2,'B','Pickup',31.96,35.91,1),(3,3,'C','Pickup',31.97,35.92,1);
INSERT INTO STUDENT_GUARDIANS VALUES (1,2),(2,2);
`);
const sql = q => q.replace(/\s+FOR UPDATE\b/g, '')
  .replace(/FETCH FIRST (\d+) ROWS? ONLY/g, 'LIMIT $1')
  .replace(/::integer/g, '')
  .replace(/TO_(DATE|CHAR)\(([^,]+), 'YYYY-MM-DD'\)/g, '$2')
  .replace(/EXTRACT\(EPOCH FROM \(LOCALTIMESTAMP - CREATED_AT\)\)/g, '60') // fixture: stored route is five minutes old
  .replace(/EXTRACT\(EPOCH FROM \(t.FINISHED_AT - t.STARTED_AT\)\)/g, "(strftime('%s', t.FINISHED_AT) - strftime('%s', t.STARTED_AT))")
  .replace(/LOCALTIMESTAMP/g, 'CURRENT_TIMESTAMP');
const db = {
  rows: async (q, binds={}) => sqlite.prepare(sql(q)).all(binds),
  execute: async (q, binds={}) => ({ rowsAffected: sqlite.prepare(sql(q)).run(binds).changes }),
  insert: async (q, binds={}) => Number(sqlite.prepare(sql(q)).run(binds).lastInsertRowid)
};
const school = { n:'School', lat:31.94, lng:35.89 };
const stops = [{id:'1',name:'A',area:'A',lat:31.95,lng:35.90},
  {id:'2',name:'B',area:'B',lat:31.96,lng:35.91}, {id:'3',name:'C',area:'C',lat:31.97,lng:35.92}];
const calls = [];
async function routeBuilder(origin, destination, remaining, key) {
  calls.push({origin, destination, remaining, key});
  const summary = { order:remaining, path:[origin,...remaining,destination],
    km:remaining.length+1, minutes:(remaining.length+1)*5, arrivalMinutes:remaining.map((_,i)=>(i+1)*5), segments:[] };
  return { order:remaining, path:summary.path, manual:summary, optimized:summary, matrixSource:'Mock Google',
    optimization: { method: 'exact', evaluated: 6 },
    nextLeg: { targetId: remaining[0]?.id ?? null, encodedPolyline: `leg-${calls.length}` },
    encodedPolyline: `mock-polyline-${calls.length}`, trafficSnapshot: {
      intervals: [{ endPolylinePointIndex: 1, speed: 'SLOW' }], calculatedAt: new Date().toISOString(),
    } };
}


const admin={id:99,role:'admin'}, driver={id:1,role:'driver'}, parent={id:2,role:'parent'}, stranger={id:88,role:'parent'};
async function tx(fn){sqlite.exec('BEGIN');try{const result=await fn();sqlite.exec('COMMIT');return result;}catch(e){sqlite.exec('ROLLBACK');throw e;}}
const today=parentToday();
const day= offset=>new Date(Date.parse(today)+offset*86400000).toISOString().slice(0,10);
const now=Date.now();
const gps={lat:31.95,lng:35.90,accuracy:10,timestamp:now};
const plan=await routeBuilder(school,school,stops);
const id=await savePlan(db,{bus:{id:'1',driverId:1,schoolId:1,school},day:today,route:plan,id:'parent-plan'});
const replan=async (trip,status)=>regenerateRemainingRoute(db,trip,routeBuilder,'test',status==='IN_PROGRESS'?gps:null);
await assert.rejects(reportAbsence(db,stranger,{childId:'1',date:today},replan),/not linked/);
await assert.rejects(reportAbsence(db,driver,{childId:'1',date:today},replan),/role/);
await assert.rejects(parentHistory(db,stranger,'1'),/not linked/);
await assert.rejects(createParentRequest(db,stranger,{childId:'1',kind:'ISSUE',message:'Hello'}),/not linked/);
await assert.rejects(adminParentInbox(db,parent),/role/);
assert.equal((await reportAbsence(db,parent,{childId:'2',date:day(1)},replan)).status,'reported');
assert.deepEqual((await planInputs(db,{busId:'1',date:day(1),studentIds:['1','2','3']})).stops.map(x=>x.id),['1','3']);
await updateTrip(db,driver,{action:'start',tripId:id,location:gps},routeBuilder,'test');
await recordFleetLocation(db,driver,{tripId:id,location:gps},()=>now);
let dd=await dashboard(db,parent,'1');
assert.equal(dd.details.tracking,'live');
assert.equal(dd.details.location.lat,gps.lat);
assert.equal(dd.details.stopsBefore,0);
assert.equal(dd.details.eta,4);
assert.equal(dd.details.notifications.some(n=>n.type==='approaching'),true);
assert.deepEqual(dd.trip.route.order.map(s=>s.id),['1']);
assert.equal(dd.trip.route.encodedPolyline,undefined);
assert.equal(dd.trip.route.remainingOrder,undefined);
assert.equal((await dashboard(db,parent,'2')).details.stopsBefore,1);
const count=calls.length;
await assert.rejects(tx(()=>reportAbsence(db,parent,{childId:'2',date:today},async()=>{throw new Error('route error');})),/route error/);
assert.equal(sqlite.prepare("SELECT STATUS FROM TRIP_STOPS WHERE TRIP_ID=? AND STUDENT_ID=2").get(id).STATUS,'PENDING');
assert.equal((await tx(()=>reportAbsence(db,parent,{childId:'2',date:today},replan))).status,'route_updated');
assert.equal(calls.length,count+1);
assert.equal((await reportAbsence(db,parent,{childId:'2',date:today},replan)).status,'already_reported');
assert.equal(calls.length,count+1);
let driverDash=await dashboard(db,driver);
assert.deepEqual(driverDash.trip.route.remainingOrder.map(s=>s.id),['1','3']);
assert.deepEqual(driverDash.trip.route.order.map(s=>s.id),['1','3']);
assert.equal(driverDash.absences[0].id,'2');
dd=await dashboard(db,parent,'2');
assert.equal(dd.details.stopStatus,'ABSENT');
assert.equal(dd.details.location,null);
assert.equal(dd.details.eta,null);
assert.equal(dd.details.notifications.some(n=>n.type.startsWith('absence')),true);
await assert.rejects(updateTrip(db,driver,{action:'pickup',tripId:id,studentId:'2',location:gps},routeBuilder,'test'),/unavailable/);
await updateTrip(db,driver,{action:'pickup',tripId:id,studentId:'1',location:gps},routeBuilder,'test');
assert.equal((await dashboard(db,parent,'1')).details.notifications.some(n=>n.type==='pickup'),true);
await assert.rejects(reportAbsence(db,parent,{childId:'1',date:today},replan),/after pickup/);
await createParentRequest(db,parent,{childId:'1',kind:'ISSUE',message:'Please check pickup instructions'});
await createParentRequest(db,parent,{childId:'1',kind:'LOCATION',message:'Moving pickup',address:'New address',lat:31.961,lng:35.912});
let requests=await parentRequests(db,parent,'1');
assert.equal(requests.length,2);
const loc=requests.find(r=>r.kind==='LOCATION'), issue=requests.find(r=>r.kind==='ISSUE');
await assert.rejects(reviewParentRequest(db,parent,Number(loc.id),{status:'APPROVED',note:'yes'}),/role/);
await assert.rejects(reviewParentRequest(db,admin,Number(loc.id),{status:'APPROVED',note:'yes'}),/finish/);
await reviewParentRequest(db,admin,Number(issue.id),{status:'RESOLVED',note:'Instructions checked'});
assert.equal((await parentRequests(db,parent,'1')).find(r=>r.id===issue.id).status,'RESOLVED');
await updateTrip(db,driver,{action:'pickup',tripId:id,studentId:'3',location:gps},routeBuilder,'test');
await updateTrip(db,driver,{action:'finish',tripId:id},routeBuilder,'test');
dd=await dashboard(db,parent,'1');
assert.equal(dd.details.location,null);
assert.equal(dd.details.notifications.some(n=>n.type==='arrival'),true);
let history=await parentHistory(db,parent,'1');
assert.equal(history.length,1);
assert.equal(history[0].status,'DROPPED');
assert.ok(history[0].pickup&&history[0].arrival);
assert.equal((await parentHistory(db,parent,'2'))[0].arrival,null);
await reviewParentRequest(db,admin,Number(loc.id),{status:'APPROVED',note:'New location accepted'});
assert.equal((await students(db)).find(s=>s.id==='1').area,'New address');
assert.equal((await parentRequests(db,parent,'1')).find(r=>r.id===loc.id).status,'APPROVED');
assert.equal((await adminParentInbox(db,admin)).absences.length,2);
await updateTrip(db,driver,{action:'reset',tripId:id},routeBuilder,'test');
assert.equal((await parentHistory(db,parent,'1')).length,1,'history survives reset');
assert.equal((await dashboard(db,driver)).trip.route.order.some(s=>s.id==='2'),false);
console.log('PASS: guardian privacy, GPS/ETA/remaining stops, approach/pickup/arrival alerts, future and active absence, atomic replan and duplicate suppression, issue and location review, durable history.');

// Upcoming PLANNED trips must be updated atomically; expired PLANNED rows
// are historical/unstarted and cannot block a location approval.
const currentStudents=(await students(db)).map(s=>({id:s.id,name:s.name,area:s.area,lat:s.lat,lng:s.lng}));
const futureRoute=await routeBuilder(school,school,currentStudents.filter(s=>s.id!=='2'));
const future=await savePlan(db,{bus:{id:'1',driverId:1,schoolId:1,school},day:day(1),route:futureRoute,id:'planned-future'});
const pastRoute=await routeBuilder(school,school,currentStudents);
const past=await savePlan(db,{bus:{id:'1',driverId:1,schoolId:1,school},day:day(2),route:pastRoute,id:'expired-plan'});
sqlite.prepare('UPDATE TRIPS SET TRIP_DATE=? WHERE TRIP_ID=?').run(day(-1),past);
const pastVersion=sqlite.prepare('SELECT CURRENT_ROUTE_VERSION FROM TRIPS WHERE TRIP_ID=?').get(past).CURRENT_ROUTE_VERSION;
const todayVersion=sqlite.prepare('SELECT CURRENT_ROUTE_VERSION FROM TRIPS WHERE TRIP_ID=?').get(id).CURRENT_ROUTE_VERSION;
await createParentRequest(db,parent,{childId:'1',kind:'LOCATION',message:'Another move',address:'Updated address',lat:31.962,lng:35.913});
const revisedRequest=(await parentRequests(db,parent,'1')).find(r=>r.status==='PENDING');
const approval={status:'APPROVED',note:'Approved new address'};
const regenerate = tripId=>regenerateRemainingRoute(db,tripId,routeBuilder,'test',null,undefined,'ADMIN',true);
let attempted=0;
await assert.rejects(tx(()=>reviewParentRequest(db,admin,Number(revisedRequest.id),approval,async tripId=>{
  attempted++;
  if(attempted===2)throw new Error('route service failed');
  await regenerate(tripId);
})),/route service failed/);
assert.equal(attempted,2);
assert.equal((await students(db)).find(s=>s.id==='1').area,'New address');
assert.equal((await parentRequests(db,parent,'1')).find(r=>r.id===revisedRequest.id).status,'PENDING');
assert.equal(sqlite.prepare('SELECT CURRENT_ROUTE_VERSION FROM TRIPS WHERE TRIP_ID=?').get(id).CURRENT_ROUTE_VERSION,todayVersion);
const beforeApproval=calls.length;
await tx(()=>reviewParentRequest(db,admin,Number(revisedRequest.id),approval,regenerate));
assert.equal(calls.length-beforeApproval,2);
assert.equal((await students(db)).find(s=>s.id==='1').area,'Updated address');
for(const tripId of [id,future]){
  const row=sqlite.prepare('SELECT ADDRESS,LATITUDE FROM TRIP_STOPS WHERE TRIP_ID=? AND STUDENT_ID=1').get(tripId);
  assert.equal(row.ADDRESS,'Updated address');assert.equal(row.LATITUDE,31.962);
  const latest=sqlite.prepare('SELECT PLAN_KEY,REASON,VERSION FROM BUS_ROUTES WHERE TRIP_ID=? ORDER BY VERSION DESC LIMIT 1').get(tripId);
  assert.equal(latest.REASON,'ADMIN');assert.ok(latest.PLAN_KEY);
}
assert.equal(sqlite.prepare('SELECT CURRENT_ROUTE_VERSION FROM TRIPS WHERE TRIP_ID=?').get(past).CURRENT_ROUTE_VERSION,pastVersion);
assert.equal(sqlite.prepare('SELECT ADDRESS FROM TRIP_STOPS WHERE TRIP_ID=? AND STUDENT_ID=1').get(past).ADDRESS,'New address');
await assert.rejects(reviewParentRequest(db,admin,Number(revisedRequest.id),approval,regenerate),/already been reviewed/);
// Child 2 is absent today and omitted tomorrow, but still exists in the expired plan.
await createParentRequest(db,parent,{childId:'2',kind:'LOCATION',message:'Moved home',address:'New B',lat:31.963,lng:35.914});
const bRequest=(await parentRequests(db,parent,'2')).find(r=>r.status==='PENDING');
const beforeB=calls.length;
await tx(()=>reviewParentRequest(db,admin,Number(bRequest.id),approval,regenerate));
assert.equal(calls.length,beforeB);
assert.equal((await students(db)).find(s=>s.id==='2').area,'New B');
console.log('PASS: approval ignores expired planned trips, recalculates two upcoming plans and their comparable baselines, rolls back all updates on failure, and skips absent students.');
