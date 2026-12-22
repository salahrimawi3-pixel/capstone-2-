import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ammanDay, dashboard, savePlan, updateTrip, validDriverLocation } from '../backend/trips.js';

const sqlite = new DatabaseSync(':memory:');
// Minimal relational fixture with the columns used by the production trip code.
sqlite.exec(`
CREATE TABLE USERS (USER_ID INTEGER PRIMARY KEY, NAME TEXT, USER_ROLE TEXT, HOME_LATITUDE REAL, HOME_LONGITUDE REAL, IS_ACTIVE INTEGER DEFAULT 1);
CREATE TABLE USER_PHONES (USER_ID INTEGER, PHONE_NUMBER TEXT);
CREATE TABLE SCHOOLS (SCHOOL_ID INTEGER PRIMARY KEY, NAME TEXT, LATITUDE REAL, LONGITUDE REAL);
CREATE TABLE BUSES (BUS_ID INTEGER PRIMARY KEY, SCHOOL_ID INTEGER, DRIVER_ID INTEGER, PLATE_NUMBER TEXT, CAPACITY INTEGER, IS_ACTIVE INTEGER DEFAULT 1);
CREATE TABLE STUDENTS (STUDENT_ID INTEGER PRIMARY KEY, NAME TEXT, BUS_ID INTEGER, IS_ACTIVE INTEGER DEFAULT 1);
CREATE TABLE STUDENT_LOCATIONS (LOCATION_ID INTEGER PRIMARY KEY, STUDENT_ID INTEGER, ADDRESS TEXT, LABEL TEXT, LATITUDE REAL, LONGITUDE REAL, IS_DEFAULT INTEGER);
CREATE TABLE STUDENT_GUARDIANS (STUDENT_ID INTEGER, USER_ID INTEGER);
CREATE TABLE TRIPS (TRIP_ID INTEGER PRIMARY KEY, BUS_ID INTEGER, DRIVER_ID INTEGER, SCHOOL_ID INTEGER, TRIP_TYPE TEXT, TRIP_DATE TEXT,
  BASELINE_DISTANCE_M INTEGER, BASELINE_DURATION_S INTEGER, CURRENT_ROUTE_VERSION INTEGER, STATUS TEXT DEFAULT 'PLANNED', STARTED_AT TEXT, FINISHED_AT TEXT);
CREATE TABLE TRIP_STOPS (TRIP_ID INTEGER, STOP_ORDER INTEGER, BASELINE_ORDER INTEGER, STUDENT_ID INTEGER, LATITUDE REAL, LONGITUDE REAL, ADDRESS TEXT,
  ETA_OFFSET_SECONDS INTEGER, STATUS TEXT DEFAULT 'PENDING', ACTUAL_TIME TEXT, PRIMARY KEY (TRIP_ID, STOP_ORDER));
CREATE TABLE BUS_ROUTES (ROUTE_ID INTEGER PRIMARY KEY, TRIP_ID INTEGER, VERSION INTEGER, REASON TEXT, TOTAL_DISTANCE_M INTEGER, TOTAL_DURATION_S INTEGER,
  POLYLINE TEXT, PLAN_KEY TEXT, MATRIX_SOURCE TEXT, STATUS TEXT DEFAULT 'ACTIVE', START_LATITUDE REAL, START_LONGITUDE REAL, START_SOURCE TEXT,
  UNIQUE(TRIP_ID, VERSION));
CREATE TABLE BUS_ROUTE_STOPS (ROUTE_ID INTEGER, STOP_POSITION INTEGER, STUDENT_ID INTEGER, PRIMARY KEY(ROUTE_ID, STOP_POSITION));
INSERT INTO USERS (USER_ID, NAME, USER_ROLE) VALUES (1, 'Driver', 'driver'), (2, 'Parent', 'parent');
INSERT INTO SCHOOLS VALUES (1, 'School', 31.94, 35.89);
INSERT INTO BUSES VALUES (1, 1, 1, 'T-001', 6, 1);
INSERT INTO STUDENTS (STUDENT_ID, NAME, BUS_ID) VALUES (1,'A',1),(2,'B',1),(3,'C',1);
INSERT INTO STUDENT_LOCATIONS VALUES (1,1,'A','Pickup',31.95,35.90,1),(2,2,'B','Pickup',31.96,35.91,1),(3,3,'C','Pickup',31.97,35.92,1);
INSERT INTO STUDENT_GUARDIANS VALUES (1,2),(2,2);
`);
const sql = q => q.replace(/\s+FOR UPDATE\b/g, '')
  .replace(/FETCH FIRST (\d+) ROWS? ONLY/g, 'LIMIT $1')
  .replace(/::integer/g, '')
  .replace(/TO_(DATE|CHAR)\(([^,]+), 'YYYY-MM-DD'\)/g, '$2')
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
    encodedPolyline: `mock-polyline-${calls.length}`, trafficSnapshot: {
      intervals: [{ endPolylinePointIndex: 1, speed: 'SLOW' }], calculatedAt: new Date().toISOString(),
    } };
}
const driver={id:1,role:'driver'}, parent={id:2,role:'parent'};
const gps = (lat=31.95123,lng=35.90234) => ({lat,lng,accuracy:12,timestamp:Date.now()});
assert.equal(validDriverLocation(gps()), true);
assert.equal(validDriverLocation({...gps(),accuracy:201}), false);
assert.equal(validDriverLocation({...gps(),timestamp:Date.now()-180000}), false);
assert.equal(validDriverLocation(gps(0,0)), false);
const route = await routeBuilder(school,school,stops);
const id = await savePlan(db,{bus:{id:'1',driverId:1,schoolId:1,school},day:ammanDay(),route,id:'plan'});
assert.equal((await dashboard(db,driver)).trip.route.startSource,'school');
const startSnapshot = await updateTrip(db,driver,{action:'start',tripId:id,location:gps()},routeBuilder,'test-key');
assert.deepEqual(calls.at(-1).origin,{lat:31.95123,lng:35.90234});
assert.equal(calls.at(-1).key,'test-key');
let trip=(await dashboard(db,driver)).trip;
assert.equal(trip.route.trafficSnapshot, undefined, 'traffic readings must not be stored in the database');
assert.deepEqual((await dashboard(db,driver,undefined,id,startSnapshot)).trip.route.trafficSnapshot, startSnapshot.trafficSnapshot);
assert.equal((await dashboard(db,driver,undefined,id,{...startSnapshot,encodedPolyline:'different'})).trip.route.trafficSnapshot, undefined);
assert.equal(trip.route.startSource,'gps');
assert.deepEqual(trip.route.path[0],calls.at(-1).origin);
assert.equal(trip.route.remainingOrder.length,3);
const pickupSnapshot = await updateTrip(db,driver,{action:'pickup',tripId:id,studentId:'1',location:gps(31.953,35.903)},routeBuilder,'test-key');
trip=(await dashboard(db,driver)).trip;
assert.deepEqual(trip.pickedUpIds,['1']);
assert.equal(trip.route.order.length,3);
assert.deepEqual(trip.route.remainingOrder.map(s=>s.id),['2','3']);
assert.deepEqual(trip.route.path[0],{lat:31.953,lng:35.903});
assert.deepEqual(trip.route.optimized.arrivalMinutes,[5,10,null]);
assert.deepEqual((await dashboard(db,driver,undefined,id,pickupSnapshot)).trip.route.trafficSnapshot,pickupSnapshot.trafficSnapshot);
assert.equal((await dashboard(db,driver,undefined,id,startSnapshot)).trip.route.trafficSnapshot,undefined,'do not mix old traffic with a new route version');
const callsBefore=calls.length;
await updateTrip(db,driver,{action:'pickup',tripId:id,studentId:'1',location:gps()},routeBuilder,'test-key');
assert.equal(calls.length,callsBefore,'duplicate pickup must not request a matrix');
const parentDash = (await dashboard(db,parent,'2',id,pickupSnapshot)).trip;
assert.equal(parentDash.route.trafficSnapshot,undefined);
assert.deepEqual(parentDash.route.order.map(s=>s.id),['2']);
assert.equal(parentDash.route.remainingOrder,undefined);
assert.equal(parentDash.route.startSource,undefined);
assert.equal(parentDash.route.startLabel,undefined);
assert.deepEqual(parentDash.route.path[0],school);
assert.deepEqual(parentDash.route.optimized.arrivalMinutes,[5]);
await updateTrip(db,driver,{action:'reroute',tripId:id},routeBuilder,'test-key');
trip=(await dashboard(db,driver)).trip;
assert.equal(trip.route.startSource,'pickup');
assert.deepEqual(trip.route.path[0],{lat:31.95,lng:35.90});
await updateTrip(db,driver,{action:'pickup',tripId:id,studentId:'2',location:{...gps(),accuracy:500}},routeBuilder,'test-key');
trip=(await dashboard(db,driver)).trip;
assert.equal(trip.route.startSource,'pickup');
assert.deepEqual(trip.route.path[0],{lat:31.96,lng:35.91});
await updateTrip(db,driver,{action:'pickup',tripId:id,studentId:'3'},routeBuilder,'test-key');
trip=(await dashboard(db,driver)).trip;
assert.equal(trip.route.remainingOrder.length,0);
assert.equal(trip.route.order.length,3);
assert.deepEqual(trip.route.path,[{lat:31.97,lng:35.92},school]);
assert.equal(trip.route.optimized.minutes,5);
await updateTrip(db,driver,{action:'finish',tripId:id},routeBuilder,'test-key');
assert.equal((await dashboard(db,driver)).trip.status,'done');
await updateTrip(db,driver,{action:'reset',tripId:id},routeBuilder,'test-key');
trip=(await dashboard(db,driver)).trip;
assert.equal(trip.route.startSource,'school');
assert.equal(trip.route.remainingOrder.length,3);
console.log('PASS: GPS origin, route version persistence, remaining pickup list, refreshed ETAs, parent privacy, duplicate pickup suppression, fallback, school drop-off, finish/reset.');
sqlite.close();
