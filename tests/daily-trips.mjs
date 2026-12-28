import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ammanDay, dashboard, planInputs, savePlan, updateTrip, readAdminTrip, regenerateRemainingRoute } from '../backend/trips.js';
import { saveSchool, removeSchool, schools, buses, updateBus, saveAccount, addBus } from '../backend/records.js';
import { buildRoute, checkOrderedRouteTraffic } from '../backend/routing.js';
import { reportAbsence, parentHistory } from '../backend/parentServices.js';
import { adminAnalytics, adminFleet, recordFleetLocation } from '../backend/fleetAnalytics.js';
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
  TRAFFIC_CHECK_COUNT INTEGER DEFAULT 0, TRAFFIC_LAST_CHECK_MS INTEGER DEFAULT 0, TRAFFIC_REROUTE_COUNT INTEGER DEFAULT 0, TRAFFIC_LAST_REROUTE_MS INTEGER DEFAULT 0, NAVIGATION_REROUTE_COUNT INTEGER DEFAULT 0, NAVIGATION_LAST_REROUTE_MS INTEGER DEFAULT 0, ROUTING_USAGE_KEY TEXT, UNIQUE(BUS_ID,TRIP_DATE,TRIP_TYPE));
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
  .replace(/EXTRACT\(EPOCH FROM \(LOCALTIMESTAMP - CREATED_AT\)\)/g, '300') // fixture: stored route is five minutes old
  .replace(/EXTRACT\(EPOCH FROM \(t.FINISHED_AT - t.STARTED_AT\)\)/g, "(strftime('%s', t.FINISHED_AT) - strftime('%s', t.STARTED_AT))")
  .replace(/LOCALTIMESTAMP/g, 'CURRENT_TIMESTAMP');
const db = {
  rows: async (q, binds={}) => sqlite.prepare(sql(q)).all(binds),
  execute: async (q, binds={}) => ({ rowsAffected: sqlite.prepare(sql(q)).run(binds).changes }),
  insert: async (q, binds={}) => Number(sqlite.prepare(sql(q)).run(binds).lastInsertRowid)
};

const admin={id:99,role:'admin'}, driver={id:1,role:'driver'}, parent={id:2,role:'parent'};
const day=ammanDay();
const schoolBody={name:'New School',address:'Amman',lat:31.96,lng:35.92,startTime:'07:45',endTime:'14:30'};
const schoolId=await saveSchool(db,null,schoolBody);
assert.equal((await schools(db)).find(x=>x.id===String(schoolId)).endTime,'14:30');
await saveSchool(db,schoolId,{...schoolBody,name:'Updated School'});
assert.equal((await schools(db)).find(x=>x.id===String(schoolId)).name,'Updated School');
await assert.rejects(saveSchool(db,schoolId,{...schoolBody,endTime:'06:00'}),/later/);
await assert.rejects(removeSchool(db,1),/Reassign/);
await assert.rejects(addBus(db,{plate:'Ambiguous school',cap:6}),/Exactly one active school/);
await removeSchool(db,schoolId);
assert.ok(!(await schools(db)).find(x=>x.id===String(schoolId)));
const replacement=await saveAccount(db,'driver',null,{name:'Replacement',email:'replacement@example.test',phone:'0790000000',bus:''},'hash');
const other=await saveAccount(db,'driver',null,{name:'Other',email:'other@example.test',phone:'0790000000',bus:''},'hash');
await addBus(db,{plate:'Other bus',cap:6,driverId:other});
assert.equal((await buses(db)).find(b=>b.plate==='Other bus').schoolId,1);
await assert.rejects(addBus(db,{plate:'Wrong school',schoolId,cap:6}),/configured school/);
await assert.rejects(updateBus(db,1,{plate:'T-001',schoolId,cap:6}),/another school/);
const busBody={plate:'T-001',schoolId:1,cap:6};
await assert.rejects(updateBus(db,1,{...busBody,driverId:other}),/another bus/);
const morning=await planInputs(db,{busId:1,date:day,studentIds:['1','2','3'],tripType:'MORNING'});
const afternoon=await planInputs(db,{busId:1,date:day,studentIds:['1','2','3'],tripType:'AFTERNOON'});
const routeFor=({bus,stops,type})=>buildRoute(bus.school,bus.school,stops,null,type);
const am=await savePlan(db,{...morning,route:await routeFor(morning),id:'am'});
const pm=await savePlan(db,{...afternoon,route:await routeFor(afternoon),id:'pm'});
assert.notEqual(am,pm);
assert.equal((await readAdminTrip(db,pm)).type,'AFTERNOON');
assert.equal((await dashboard(db,driver)).availableTrips.length,2);
assert.equal((await dashboard(db,parent,'1',undefined,undefined,'MORNING')).trip.id,String(am));
assert.equal((await dashboard(db,parent,'1',undefined,undefined,'AFTERNOON')).trip.id,String(pm));
await assert.rejects(updateBus(db,1,{...busBody,driverId:''}),/replacement driver/);
await updateBus(db,1,{...busBody,driverId:replacement});
assert.equal((await dashboard(db,driver)).availableTrips.length,0);
const newDriver={id:replacement,role:'driver'};
assert.equal((await dashboard(db,newDriver)).availableTrips.length,2);
await assert.rejects(dashboard(db,driver,undefined,pm),/Assigned trip/);
await assert.rejects(saveSchool(db,1,{...schoolBody,lat:31.95}),/upcoming plans/);
const replans=[];
await reportAbsence(db,parent,{childId:'2',date:day},async(id)=>{replans.push(id);await regenerateRemainingRoute(db,id,buildRoute,null,null,undefined,'ADMIN',true);});
assert.deepEqual(replans,[am,pm]);
const morningTrip=(await dashboard(db,newDriver,undefined,am)).trip;
assert.ok(!morningTrip.route.remainingOrder.some(s=>s.id==='2'));
await assert.rejects(updateTrip(db,newDriver,{action:'start',tripId:pm},buildRoute,null),/Confirm/);
let calls=0;
const builder=(...args)=>{calls++;return buildRoute(...args);};
await assert.rejects(updateTrip(db,newDriver,{action:'start',tripId:pm,confirmBoarding:true},builder,null),/Allow accurate location access/);
await assert.rejects(updateTrip(db,newDriver,{action:'start',tripId:pm,confirmBoarding:true,location:{lat:31.95,lng:35.90,accuracy:350,timestamp:Date.now()}},builder,null),/Allow accurate location access/);
assert.equal(calls,0,'Bad location must not request Google or start a planned trip');
assert.equal((await dashboard(db,newDriver,undefined,pm)).trip.status,'idle');
await updateTrip(db,newDriver,{action:'start',tripId:pm,confirmBoarding:true,location:{lat:31.95,lng:35.90,accuracy:10,timestamp:Date.now()}},builder,null);
await assert.rejects(updateBus(db,1,{...busBody,driverId:1}),/active trip/);
await assert.rejects(updateTrip(db,newDriver,{action:'start',tripId:am},builder,null),/active trip/);
let d=(await dashboard(db,newDriver,undefined,pm)).trip;
assert.equal(d.route.endsAtSchool,false);
assert.equal(d.route.path.at(-1).id,d.route.remainingOrder.at(-1).id);
await assert.rejects(updateTrip(db,newDriver,{action:'pickup',tripId:pm,studentId:'1'},builder,null),/not valid/);
await assert.rejects(updateTrip(db,newDriver,{action:'finish',tripId:pm},builder,null),/home drop-offs are still unconfirmed/);
const now=Date.now();
await recordFleetLocation(db,newDriver,{tripId:pm,location:{lat:31.95,lng:35.90,accuracy:10,timestamp:now}},()=>now);
assert.equal((await adminFleet(db,admin,now)).buses.find(b=>b.id==='1').type,'AFTERNOON');
const pd=(await dashboard(db,parent,'1',undefined,undefined,'AFTERNOON'));
assert.equal(pd.details.stopStatus,'PENDING');
assert.ok(pd.details.location);
assert.equal(pd.trip.route.order.length,1);
await updateTrip(db,newDriver,{action:'dropoff',tripId:pm,studentId:'1'},builder,null);
const dropped=(await dashboard(db,parent,'1',undefined,undefined,'AFTERNOON'));
assert.equal(dropped.details.stopStatus,'DROPPED');
assert.equal(dropped.details.location,null,'Parents cannot track other stops after their child is home');
assert.ok(dropped.details.notifications.some(n=>n.message.includes('dropped off at home')));
const prior=calls;
await updateTrip(db,newDriver,{action:'dropoff',tripId:pm,studentId:'1'},builder,null);
assert.equal(calls,prior,'Duplicate confirmation must not reroute');
await updateTrip(db,newDriver,{action:'dropoff',tripId:pm,studentId:'3'},builder,null);
assert.equal(calls,prior,'Last home does not trigger another route request');
d=(await dashboard(db,newDriver,undefined,pm)).trip;
assert.equal(d.route.remainingOrder.length,0);
assert.equal(d.route.optimized.km,0);
await updateTrip(db,newDriver,{action:'finish',tripId:pm},builder,null);
assert.equal((await dashboard(db,newDriver,undefined,pm)).trip.status,'done');
const history=await parentHistory(db,parent,'1');
assert.equal(history[0].type,'AFTERNOON');
assert.equal(history[0].status,'DROPPED');
assert.ok(history[0].pickup&&history[0].arrival);
assert.deepEqual(new Set((await adminAnalytics(db,admin)).trips.map(t=>t.type)),new Set(['MORNING','AFTERNOON']));
assert.equal((await dashboard(db,newDriver)).trip.id,String(am),'Other planned trip is independently available');
// Directed travel times deliberately make the optimal open route different from the closed one.
const savedFetch=globalThis.fetch, requests=[];
try{
  globalThis.fetch=async(url,options)=>{
    const body=JSON.parse(options.body);requests.push({url,body});
    if(url.endsWith('computeRouteMatrix')){
      const costs=[[0,2,4],[8,0,1],[1,5,0]];
      return {ok:true,json:async()=>body.origins.flatMap((_,i)=>body.destinations.map((_,j)=>({originIndex:i,destinationIndex:j,condition:'ROUTE_EXISTS',distanceMeters:1000,duration:costs[i][j]+'s'})))};
    }
    return {ok:true,json:async()=>({routes:[{duration:'3s',staticDuration:'2s',distanceMeters:2000,polyline:{encodedPolyline:'test'},legs:[{polyline:{encodedPolyline:'leg'},duration:'2s'}]}]})};
  };
  const origin={lat:31.94,lng:35.89}, stops=[{id:'1',lat:31.95,lng:35.9},{id:'2',lat:31.96,lng:35.91}];
  const open=await buildRoute(origin,origin,stops,'fake','AFTERNOON');
  assert.equal(open.optimization.evaluated,2);
  assert.deepEqual(open.order.map(s=>s.id),['1','2']);
  assert.equal(open.optimized.minutes,3/60);
  assert.equal(requests[0].body.origins.length,3,'No imaginary destination sent to API');
  assert.equal(requests[1].body.destination.location.latLng.latitude,stops[1].lat);
  assert.equal(requests[1].body.intermediates.length,1);
  await checkOrderedRouteTraffic(origin,origin,stops,'fake','AFTERNOON');
  assert.equal(requests.at(-1).body.destination.location.latLng.latitude,stops[1].lat);
  const count=requests.length;
  await buildRoute(origin,origin,[],'fake','AFTERNOON');
  assert.equal(requests.length,count);
}finally{globalThis.fetch=savedFetch;}
console.log('PASS: school CRUD, bus driver reassignment, two independent daily trip types, full-day absence, afternoon boarding, drop-off navigation, privacy, history, analytics, and open-route Google request shape.');
