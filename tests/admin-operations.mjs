import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ammanDay, dashboard, savePlan, updateTrip, validDriverLocation, monitorTripTraffic, reserveNavigationReroute, navigationReservationCurrent, NAVIGATION_REROUTE_COOLDOWN_MS } from '../backend/trips.js';
import { saveAccount, removeAccount, addBus, updateBus, removeBus, saveStudent, removeStudent, parents, drivers, students, buses } from '../backend/records.js';
import { readAdminTrip, cancelAdminTrip } from '../backend/trips.js';
import { recordFleetLocation, adminFleet, adminAnalytics, analyticsTrip } from '../backend/fleetAnalytics.js';
import { summarizeAnalytics, agedFleet } from '../frontend/src/analyticsMetrics.js';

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
  .replace(/EXTRACT\(EPOCH FROM \(LOCALTIMESTAMP - CREATED_AT\)\)/g, '300') // fixture: stored route is five minutes old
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

const admin = { id: 99, role: 'admin' }, driver = { id: 1, role: 'driver' }, parent = { id: 2, role: 'parent' };
const account = (name, email, bus = '') => ({name, email, phone:'0790000000', bus});
async function transaction(fn) {
  sqlite.exec('BEGIN');
  try { const result = await fn(); sqlite.exec('COMMIT'); return result; }
  catch (error) { sqlite.exec('ROLLBACK'); throw error; }
}
const guardian = await saveAccount(db, 'parent', null, account('Guardian', 'guardian@example.test'), 'hash1');
const extra = await saveAccount(db, 'parent', null, account('Extra', 'extra@example.test'), 'hash2');
await saveAccount(db, 'parent', guardian, account('Guardian edited','edited@example.test'));
assert.equal(sqlite.prepare('SELECT PASSWORD_HASH FROM USERS WHERE USER_ID = ?').get(guardian).PASSWORD_HASH, 'hash1');
assert.equal((await parents(db)).find(p => p.id === String(guardian)).email, 'edited@example.test');
await addBus(db, {plate:'T-002',cap:10});
const bus2 = (await buses(db)).find(b => b.plate === 'T-002');
await updateBus(db, Number(bus2.id), {plate:'T-003',cap:12});
assert.equal((await buses(db)).find(b=>b.id===bus2.id).schoolId,1);
const driver2 = await saveAccount(db, 'driver', null, account('Driver 2','driver2@example.test',bus2.id),'hash');
assert.equal((await drivers(db)).find(d => d.id === String(driver2)).bus,bus2.id);
await assert.rejects(transaction(() => saveAccount(db, 'driver', null, account('Duplicate driver','duplicate@example.test',bus2.id),'hash')), /unassigned/);
const studentBody = {name:'New student',area:'Pickup',bus:bus2.id,lat:31.96,lng:35.92,parentIds:[guardian,extra]};
await saveStudent(db, null, studentBody);
const student = (await students(db)).find(s => s.name === 'New student');
assert.deepEqual(student.parentIds,[String(guardian),String(extra)]);
await assert.rejects(removeAccount(db,'parent',guardian), /linked active student/);
await saveStudent(db, Number(student.id), {...studentBody,name:'Edited student',parentIds:[extra]});
assert.equal((await students(db)).find(s => s.id === student.id).parentIds.join(','), String(extra));
assert.equal((await dashboard(db,{id:guardian,role:'parent'})).children.length,0);
await removeAccount(db,'parent',guardian);
await assert.rejects(removeBus(db,Number(bus2.id)), /active students/);
await removeStudent(db, Number(student.id));
await removeAccount(db,'parent',extra);
await removeAccount(db,'driver',driver2);
await removeBus(db,Number(bus2.id));
assert.equal((await buses(db)).length,1);
assert.ok(!(await drivers(db)).some(d => d.id === String(driver2)));
assert.equal(sqlite.prepare('SELECT IS_ACTIVE FROM STUDENTS WHERE STUDENT_ID = ?').get(Number(student.id)).IS_ACTIVE,0);
const route = await routeBuilder(school,school,stops);
route.manual = {...route.manual, km:10, minutes:40};
const id = await savePlan(db,{bus:{id:'1',driverId:1,schoolId:1,school},day:ammanDay(),route,id:'plan-a'});
assert.equal((await readAdminTrip(db,id)).status,'PLANNED');
await assert.rejects(removeStudent(db,1), /planned or active/);
await assert.rejects(removeAccount(db,'driver',1), /planned or active/);
await cancelAdminTrip(db,id);
assert.equal((await readAdminTrip(db,id)).status,'CANCELLED');
assert.equal((await adminAnalytics(db,admin)).trips.length,0);
await savePlan(db,{bus:{id:'1',driverId:1,schoolId:1,school},day:ammanDay(),route,id:'plan-b'});
assert.equal((await readAdminTrip(db,id)).version,2);
assert.equal((await readAdminTrip(db,id)).status,'PLANNED');
const now = Date.now();
const loc = (lat=31.95123,t=now)=>({lat,lng:35.90234,accuracy:12,timestamp:t});
const payload = (location=loc())=>({tripId:id,location});
assert.equal((await recordFleetLocation(db,driver,payload(),()=>now)).status,'inactive');
await updateTrip(db,driver,{action:'start',tripId:id,location:loc()},routeBuilder,'test');
await assert.rejects(cancelAdminTrip(db,id), /unstarted/);
await assert.rejects(recordFleetLocation(db,parent,payload(),()=>now), /role/);
await assert.rejects(recordFleetLocation(db,{id:99,role:'driver'},payload(),()=>now), /Assigned trip/);
await assert.rejects(adminFleet(db,parent), /role/);
await assert.rejects(adminAnalytics(db,driver), /role/);
assert.equal((await recordFleetLocation(db,driver,payload({...loc(),accuracy:200}),()=>now)).status,'gps_unavailable');
assert.equal((await recordFleetLocation(db,driver,payload(loc(31.95,now-31000)),()=>now)).status,'gps_unavailable');
assert.equal((await recordFleetLocation(db,driver,payload(),()=>now)).status,'accepted');
assert.equal((await recordFleetLocation(db,driver,payload(loc(31.95,now+1000)),()=>now+1000)).status,'throttled');
await addBus(db,{plate:'T-004',schoolId:1,cap:10});
let fleet=await adminFleet(db,admin,now);
assert.equal(fleet.buses.length,2);
assert.equal(fleet.buses[0].tracking,'live');
assert.equal(fleet.buses[0].location.lat,loc().lat);
assert.equal(fleet.buses[1].tracking,'idle');
assert.equal(fleet.buses[1].location,null);
assert.equal(agedFleet(fleet,46000)[0].tracking,'stale');
assert.equal((await adminFleet(db,admin,now+301000)).buses[0].location,null);
await updateTrip(db,driver,{action:'pickup',tripId:id,studentId:'1',location:loc()},routeBuilder,'test');
sqlite.prepare('INSERT INTO ROUTING_USAGE VALUES (?,?,?,?,?)').run('trip:'+id,150,50,3,5);
sqlite.prepare('INSERT INTO ROUTING_USAGE VALUES (?,?,?,?,?)').run('day:'+ammanDay(),1000,50,0,0);
let report = await adminAnalytics(db,admin,{days:7,bus:'1'});
assert.deepEqual(report.dailyMatrix,{used:50,limit:1000});
assert.deepEqual(report.trips[0].routingUsage,{matrixElements:50,matrixLimit:150,proRequests:3,enterpriseRequests:5,estimatedUsd:.605});
assert.equal(report.trips.length,1);
assert.equal(report.trips[0].optimizedMeters,4000,'remaining route must not replace full-plan metric');
assert.equal(report.trips[0].manualMeters,10000);
assert.equal(summarizeAnalytics(report.trips).deltaM,6000);
assert.equal(summarizeAnalytics(report.trips).deltaS,1200);
assert.equal(summarizeAnalytics(report.trips).completed,0);
assert.equal(analyticsTrip({TRIP_ID:1,BUS_ID:1,PLAN_KEY:null}).comparable,false);
await assert.rejects(adminAnalytics(db,admin,{days:100}), /7, 30 or 90/);
for (const studentId of ['2','3']) await updateTrip(db,driver,{action:'pickup',tripId:id,studentId,location:loc()},routeBuilder,'test');
await updateTrip(db,driver,{action:'finish',tripId:id,location:loc()},routeBuilder,'test');
assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM FLEET_LIVE_POSITIONS').get().n,0);
report=await adminAnalytics(db,admin);
assert.equal(report.trips[0].status,'COMPLETED');
assert.equal(summarizeAnalytics(report.trips).completedStops,3);
console.log('PASS: CRUD, guardian reassignment, soft deletion, planned route cancellation and recreation, active route protections, fleet GPS role/ownership/freshness checks, idle/stale positions, full-plan comparison and completed-trip metrics.');
