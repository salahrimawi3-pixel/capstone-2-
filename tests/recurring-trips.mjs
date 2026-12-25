import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ammanDay, dashboard, updateTrip, DEFERRED_SOURCE, regenerateRemainingRoute, cancelAdminTrip } from '../backend/trips.js';
import { materializeScheduledTrips, saveSchedule, scheduleTimes, listSchedules } from '../backend/schedules.js';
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
CREATE TABLE BUS_WEEKLY_SCHEDULES (BUS_ID INTEGER PRIMARY KEY, DAYS TEXT NOT NULL, MORNING_TIME TEXT, AFTERNOON_TIME TEXT, IS_ENABLED INTEGER, PAUSED_UNTIL TEXT);
CREATE TABLE TRIPS (TRIP_ID INTEGER PRIMARY KEY, BUS_ID INTEGER, DRIVER_ID INTEGER, SCHOOL_ID INTEGER, TRIP_TYPE TEXT, TRIP_DATE TEXT,
  BASELINE_DISTANCE_M INTEGER, BASELINE_DURATION_S INTEGER, CURRENT_ROUTE_VERSION INTEGER, AUTO_SCHEDULED INTEGER DEFAULT 0, SCHEDULED_TIME TEXT, STATUS TEXT DEFAULT 'PLANNED', STARTED_AT TEXT, FINISHED_AT TEXT,
  TRAFFIC_CHECK_COUNT INTEGER DEFAULT 0, TRAFFIC_LAST_CHECK_MS INTEGER DEFAULT 0, TRAFFIC_REROUTE_COUNT INTEGER DEFAULT 0, TRAFFIC_LAST_REROUTE_MS INTEGER DEFAULT 0, NAVIGATION_REROUTE_COUNT INTEGER DEFAULT 0, NAVIGATION_LAST_REROUTE_MS INTEGER DEFAULT 0, UNIQUE(BUS_ID,TRIP_DATE,TRIP_TYPE));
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


const admin={id:99,role:'admin'},driver={id:1,role:'driver'},parent={id:2,role:'parent'};
const today=ammanDay(), tomorrow=new Date(Date.parse(today)+86400000).toISOString().slice(0,10);
const dayIndex=d=>new Date(d+'T12:00:00Z').getUTCDay();
const base={days:[dayIndex(today),dayIndex(tomorrow)],morningTime:'06:45',afternoonTime:'14:00',enabled:true,pausedUntil:null};
const tx=async fn=>{sqlite.exec('BEGIN');try{const v=await fn();sqlite.exec('COMMIT');return v;}catch(e){sqlite.exec('ROLLBACK');throw e;}};
await assert.rejects(saveSchedule(db,1,{...base,days:[]}),/working day/);
await assert.rejects(saveSchedule(db,1,{...base,morningTime:'15:00'}),/departure/);
await tx(()=>saveSchedule(db,1,base));
assert.equal((await listSchedules(db))[0].afternoonTime,'14:00');
assert.equal(scheduleTimes({...base,pausedUntil:today},today).length,0);
assert.equal(scheduleTimes({...base,enabled:false},today).length,0);
let apiCalls=0,origins=[];
const builder=async(origin,school,stops,key,type)=>{
  apiCalls++;origins.push(origin);
  return buildRoute(origin,school,stops,null,type);
};
await reportAbsence(db,parent,{childId:'2',date:today},()=>{throw new Error('no trips exist yet');});
assert.equal(await tx(()=>materializeScheduledTrips(db,{id:99,role:'driver'})),0);
assert.equal(await tx(()=>materializeScheduledTrips(db,parent)),2);
assert.equal(await tx(()=>materializeScheduledTrips(db,driver)),0,'repeated dashboard must not create duplicate trips');
assert.equal(await tx(()=>materializeScheduledTrips(db,admin)),0);
assert.equal(apiCalls,0);
let driverDash=await dashboard(db,driver);
assert.equal(driverDash.availableTrips.length,2);
assert.equal(driverDash.trip.type,'MORNING');
assert.equal(driverDash.trip.scheduledTime,'06:45');
assert.ok(driverDash.trip.route.deferred);
assert.equal(driverDash.trip.route.matrixSource,DEFERRED_SOURCE);
assert.equal(driverDash.trip.route.remainingOrder.length,2);
assert.ok(!driverDash.trip.route.remainingOrder.some(s=>s.id==='2'));
const am=driverDash.trip.id,pm=driverDash.availableTrips.find(t=>t.type==='AFTERNOON').id;
const parentAfternoon=await dashboard(db,parent,'1',undefined,undefined,'AFTERNOON');
assert.equal(parentAfternoon.trip.id,pm);
assert.equal(parentAfternoon.trip.scheduledTime,'14:00');
assert.equal(parentAfternoon.details.eta,null);
assert.ok((await adminAnalytics(db,admin)).trips.every(t=>!t.comparable));
await tx(()=>regenerateRemainingRoute(db,Number(pm),builder,'test',null,undefined,'ADMIN',true));
assert.equal(apiCalls,0,'location or absence changes on deferred plans do not call routing');
assert.equal((await dashboard(db,driver,undefined,pm)).trip.route.deferred,true);
// Pause only affects unstarted auto-generated trips; a cancellation cannot be resurrected.
await tx(()=>cancelAdminTrip(db,Number(am)));
assert.equal(await tx(()=>materializeScheduledTrips(db,admin)),0);
const gps=(lat=31.965,lng=35.91)=>({lat,lng,accuracy:10,timestamp:Date.now()});
await assert.rejects(tx(()=>updateTrip(db,driver,{action:'start',tripId:pm,confirmBoarding:true},builder,'test')),/Current GPS/);
assert.equal((await dashboard(db,driver,undefined,pm)).trip.status,'idle');
await tx(()=>updateTrip(db,driver,{action:'start',tripId:pm,confirmBoarding:true,location:gps()},builder,'test'));
assert.equal(apiCalls,1);
assert.deepEqual(origins.at(-1),{lat:31.965,lng:35.91});
assert.equal((await dashboard(db,driver,undefined,pm)).trip.route.deferred,false);
assert.ok((await adminAnalytics(db,admin)).trips.find(t=>t.id===pm).comparable,'first GPS route captures full-plan baseline');
let trip=(await dashboard(db,driver,undefined,pm)).trip;
const firstStop=trip.route.remainingOrder[0].id, lastStop=trip.route.remainingOrder[1].id;
await assert.rejects(tx(()=>updateTrip(db,driver,{action:'dropoff',tripId:pm,studentId:firstStop},builder,'test')),/Current GPS/);
assert.equal((await dashboard(db,driver,undefined,pm)).trip.route.remainingOrder.length,2,'failed GPS must not mark stop completed');
assert.equal(apiCalls,1);
await tx(()=>updateTrip(db,driver,{action:'dropoff',tripId:pm,studentId:firstStop,location:gps(31.951,35.882)},builder,'test'));
assert.deepEqual(origins.at(-1),{lat:31.951,lng:35.882},'route starts at current driver location, not student home');
trip=(await dashboard(db,driver,undefined,pm)).trip;
assert.deepEqual(trip.route.path[0],{lat:31.951,lng:35.882});
assert.equal(trip.route.startSource,'gps');
assert.equal(trip.route.remainingOrder.length,1);
await assert.rejects(tx(()=>updateTrip(db,driver,{action:'finish',tripId:pm},builder,'test')),/all home drop-offs/);
// Fresh fleet fix can recover a failed device request; never use a historical home.
const fix=gps(31.946,35.895);
await recordFleetLocation(db,driver,{tripId:pm,location:fix},()=>fix.timestamp);
await tx(()=>updateTrip(db,driver,{action:'reroute',tripId:pm,location:{...gps(),accuracy:500}},builder,'test'));
assert.deepEqual(origins.at(-1),{lat:fix.lat,lng:fix.lng});
const before=apiCalls;
await tx(()=>updateTrip(db,driver,{action:'dropoff',tripId:pm,studentId:lastStop},builder,'test'));
assert.equal(apiCalls,before,'last drop-off requires no additional route call');
await tx(()=>updateTrip(db,driver,{action:'finish',tripId:pm},builder,'test'));
assert.equal((await dashboard(db,driver)).trip,null);
assert.equal((await dashboard(db,driver)).recentTrips[0].id,pm);
assert.equal((await dashboard(db,driver,undefined,pm)).trip.status,'done');
assert.equal((await parentHistory(db,parent,'1'))[0].status,'DROPPED');
assert.equal(await tx(()=>materializeScheduledTrips(db,driver,tomorrow)),2,'next working day gets its own trips');
assert.equal(await tx(()=>materializeScheduledTrips(db,driver,tomorrow)),0);
assert.equal(apiCalls,before);
await tx(()=>saveSchedule(db,1,{...base,pausedUntil:tomorrow}));
assert.equal(await tx(()=>materializeScheduledTrips(db,driver,tomorrow)),0,'paused schedule cannot generate more');
console.log('PASS: recurring schedules, working days, duplicate protection, no routing before departure, absence exclusion, actual GPS instead of old home, fleet fallback, safe final drop-off, history, and next-day records.');
