import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ammanDay, dashboard, planInputs, savePlan, updateTrip, readAdminTrip, regenerateRemainingRoute, startDriverRun } from '../backend/trips.js';
import { buildRoute } from '../backend/routing.js';
import { reportAbsence, parentHistory } from '../backend/parentServices.js';
import { adminAnalytics, recordFleetLocation } from '../backend/fleetAnalytics.js';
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
CREATE UNIQUE INDEX uq_trips_open_bus_day_type ON TRIPS(BUS_ID,TRIP_DATE,TRIP_TYPE) WHERE STATUS IN ('PLANNED','IN_PROGRESS');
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
const loc=(lat=31.95123,lng=35.90234)=>({lat,lng,accuracy:12,timestamp:Date.now()});
const calls=[];
const builder=async(origin,school,stops,key,type,options)=>{
  calls.push({origin,school,ids:stops.map(s=>s.id),key,type,options});
  return buildRoute(origin,school,stops,null,type,options);
};
const transaction=async work=>{
  sqlite.exec('BEGIN');
  try{const result=await work();sqlite.exec('COMMIT');return result;}
  catch(error){sqlite.exec('ROLLBACK');throw error;}
};
const options=async()=> (await dashboard(db,driver)).runOptions;
const body=async(type,extra={})=>({tripType:type,studentIds:(await options()).find(o=>o.type===type).students.map(s=>s.id),...extra});
const start=async type=>transaction(async()=>startDriverRun(db,driver,await body(type,{location:loc(),confirmBoarding:true}),builder,'test'));
const update=(id,action,extra={})=>transaction(()=>updateTrip(db,driver,{action,tripId:id,...extra},builder,'test'));
const trip=id=>dashboard(db,driver,undefined,id).then(d=>d.trip);
const getStatus=id=>sqlite.prepare('SELECT STATUS FROM TRIPS WHERE TRIP_ID=?').get(id).STATUS;
assert.equal((await dashboard(db,driver)).trip,null);
assert.equal((await dashboard(db,driver)).assignedBus.id,'1');
assert.deepEqual((await options()).map(o=>[o.type,o.students.length]),[['MORNING',3],['AFTERNOON',3]]);
assert.equal(calls.length,0,'Opening the driver page never optimizes a route');
await assert.rejects(startDriverRun(db,parent,{tripType:'MORNING'},builder,'test'),/role/);
await assert.rejects(startDriverRun(db,{role:'driver',id:99},{tripType:'MORNING'},builder,'test'),/assign you a bus/);
sqlite.exec('UPDATE STUDENT_LOCATIONS SET LATITUDE=0 WHERE STUDENT_ID=3');
assert.match((await options())[0].error,/C/);
await assert.rejects(start('MORNING'),/correct these home locations: C/);
sqlite.exec('UPDATE STUDENT_LOCATIONS SET LATITUDE=31.97 WHERE STUDENT_ID=3');
await reportAbsence(db,parent,{childId:'2',date:day},()=>{throw new Error('There is no plan yet');});
assert.deepEqual((await options())[0].students.map(s=>s.id),['1','3']);
await assert.rejects(startDriverRun(db,driver,await body('MORNING'),builder,'test'),/location access/);
await assert.rejects(startDriverRun(db,driver,await body('AFTERNOON'),builder,'test'),/on board/);
await assert.rejects(startDriverRun(db,driver,{tripType:'MORNING',studentIds:['1','2','3'],location:loc()},builder,'test'),/student list changed/);
assert.equal(calls.length,0);
const firstPickup=await start('MORNING');
assert.equal(calls.length,1,'one optimization per start');
assert.equal(calls[0].options.initial,true);assert.match(calls[0].options.usageKey,/^run:/);
assert.equal(calls[0].key,'test');assert.equal(calls[0].type,'MORNING');
assert.deepEqual(calls[0].origin,{lat:31.95123,lng:35.90234});
let view=await trip(firstPickup.id);
assert.equal(view.status,'active');
assert.equal(view.route.path.at(-1).n,'School');
assert.deepEqual(new Set(view.route.remainingOrder.map(s=>s.id)),new Set(['1','3']));
assert.equal(view.route.startSource,'gps');
await assert.rejects(startDriverRun(db,driver,{tripType:'AFTERNOON'},builder,'test'),/Finish the active trip/);
for(const s of view.route.remainingOrder) await update(firstPickup.id,'pickup',{studentId:s.id,location:loc()});
await update(firstPickup.id,'finish');
assert.equal(getStatus(firstPickup.id),'COMPLETED');
assert.equal((await options()).length,2);
const nextPickup=await start('MORNING');
assert.notEqual(nextPickup.id,firstPickup.id);
assert.equal(getStatus(firstPickup.id),'COMPLETED');
assert.equal((await trip(nextPickup.id)).pickedUpIds.length,0);
for(const s of (await trip(nextPickup.id)).route.remainingOrder)await update(nextPickup.id,'pickup',{studentId:s.id,location:loc()});
await update(nextPickup.id,'finish');
const pm=await start('AFTERNOON');
assert.equal(calls.at(-1).origin.n,'School');
view=await trip(pm.id);
assert.equal(view.route.endsAtSchool,false);
assert.equal(view.route.path.at(-1).id,view.route.remainingOrder.at(-1).id);
await assert.rejects(update(pm.id,'finish'),/all home drop-offs/);
const target=view.route.remainingOrder[0].id;
const count=calls.length;
await assert.rejects(update(pm.id,'dropoff',{studentId:target}),/GPS is unavailable/);
assert.deepEqual((await trip(pm.id)).pickedUpIds,[],'Failed GPS validation rolls back the stop change');
assert.equal(calls.length,count);
const current=loc(31.953,35.904);
await update(pm.id,'dropoff',{studentId:target,location:current});
assert.equal(calls.at(-1).options.mode,'ordered');
assert.deepEqual(calls.at(-1).origin,{lat:current.lat,lng:current.lng});
const before=calls.length;
await update(pm.id,'dropoff',{studentId:target,location:null});
assert.equal(calls.length,before);
const last=(await trip(pm.id)).route.remainingOrder[0].id;
await update(pm.id,'dropoff',{studentId:last});
assert.equal(calls.length,before,'Last home needs no routing or GPS');
await update(pm.id,'finish');
assert.equal(getStatus(pm.id),'COMPLETED');
const pm2=await start('AFTERNOON');
assert.notEqual(pm2.id,pm.id);
assert.equal((await trip(pm2.id)).pickedUpIds.length,0);
view=await trip(pm2.id);
const fleet=loc(31.954,35.905);
await recordFleetLocation(db,driver,{tripId:pm2.id,location:fleet},()=>fleet.timestamp);
await update(pm2.id,'dropoff',{studentId:view.route.remainingOrder[0].id});
assert.deepEqual(calls.at(-1).origin,{lat:fleet.lat,lng:fleet.lng},'Fresh published GPS is an acceptable fallback');
await update(pm2.id,'dropoff',{studentId:(await trip(pm2.id)).route.remainingOrder[0].id});
await update(pm2.id,'finish');
// Today's optional manually planned subset is respected, but does not restrict subsequent runs.
const manual=await planInputs(db,{busId:1,date:day,studentIds:['1'],tripType:'MORNING'});
const plannedId=await savePlan(db,{...manual,route:await buildRoute(manual.bus.school,manual.bus.school,manual.stops,null,manual.type),id:'manual'});
assert.deepEqual((await options())[0].students.map(s=>s.id),['1']);
const manualRun=await start('MORNING');
assert.equal(manualRun.id,plannedId);
assert.equal((await trip(manualRun.id)).route.remainingOrder.length,1);
await update(manualRun.id,'pickup',{studentId:'1',location:loc()});
await update(manualRun.id,'finish');
assert.equal((await options())[0].students.length,2);
assert.equal((await adminAnalytics(db,admin)).trips.filter(t=>t.status==='COMPLETED').length,5);
assert.equal((await parentHistory(db,parent,'1')).filter(r=>r.status==='DROPPED').length,5);
console.log('PASS: no schedule or admin plan required, both reusable modes, authorized current roster and absence exclusion, named location errors, one optimization at start, actual GPS reroute, final drop-off and independent completion history.');
