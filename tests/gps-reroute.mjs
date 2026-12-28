import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ammanDay, dashboard, savePlan, updateTrip, validDriverLocation, monitorTripTraffic, reserveNavigationReroute, navigationReservationCurrent, NAVIGATION_REROUTE_COOLDOWN_MS, MAX_NAVIGATION_REROUTES } from '../backend/trips.js';
import { RoutingBudgetError } from '../backend/routingBudget.js';
import { createTrafficMonitor, TRAFFIC_CHECK_INTERVAL_MS } from '../backend/trafficMonitor.js';

const sqlite = new DatabaseSync(':memory:');
// Minimal relational fixture with the columns used by the production trip code.
sqlite.exec(`
CREATE TABLE USERS (USER_ID INTEGER PRIMARY KEY, NAME TEXT, EMAIL TEXT, USER_ROLE TEXT, HOME_LATITUDE REAL, HOME_LONGITUDE REAL, IS_ACTIVE INTEGER DEFAULT 1);
CREATE TABLE USER_PHONES (USER_ID INTEGER, PHONE_NUMBER TEXT, IS_PRIMARY INTEGER DEFAULT 1);
CREATE TABLE SCHOOLS (SCHOOL_ID INTEGER PRIMARY KEY, NAME TEXT, LATITUDE REAL, LONGITUDE REAL, ADDRESS TEXT, START_TIME TEXT DEFAULT '07:30', END_TIME TEXT DEFAULT '14:00', IS_ACTIVE INTEGER DEFAULT 1);
CREATE TABLE BUSES (BUS_ID INTEGER PRIMARY KEY, SCHOOL_ID INTEGER, DRIVER_ID INTEGER, PLATE_NUMBER TEXT, CAPACITY INTEGER, IS_ACTIVE INTEGER DEFAULT 1);
CREATE TABLE STUDENTS (STUDENT_ID INTEGER PRIMARY KEY, NAME TEXT, BUS_ID INTEGER, IS_ACTIVE INTEGER DEFAULT 1);
CREATE TABLE STUDENT_LOCATIONS (LOCATION_ID INTEGER PRIMARY KEY, STUDENT_ID INTEGER, ADDRESS TEXT, LABEL TEXT, LATITUDE REAL, LONGITUDE REAL, IS_DEFAULT INTEGER);
CREATE TABLE STUDENT_GUARDIANS (STUDENT_ID INTEGER, USER_ID INTEGER);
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
let routeAgeSeconds=300;
const sql = q => q.replace(/\s+FOR UPDATE\b/g, '')
  .replace(/FETCH FIRST (\d+) ROWS? ONLY/g, 'LIMIT $1')
  .replace(/::integer/g, '')
  .replace(/TO_(DATE|CHAR)\(([^,]+), 'YYYY-MM-DD'\)/g, '$2')
  .replace(/EXTRACT\(EPOCH FROM \(LOCALTIMESTAMP - CREATED_AT\)\)/g, String(routeAgeSeconds)) // fixture: clock since the last road update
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
async function routeBuilder(origin, destination, remaining, key, type, options={}) {
  calls.push({origin, destination, remaining, key, options});
  const summary = { order:remaining, path:[origin,...remaining,destination],
    km:remaining.length+1, minutes:(remaining.length+1)*5, arrivalMinutes:remaining.map((_,i)=>(i+1)*5), segments:[] };
  return { order:remaining, path:summary.path, manual:summary, optimized:summary, matrixSource:'Mock Google',
    optimization: { method: options.mode==='ordered'?'fixed':'exact', evaluated: 6 },
    nextLeg: { targetId: remaining[0]?.id ?? null, encodedPolyline: `leg-${calls.length}` },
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
assert.equal(sqlite.prepare('SELECT ALGORITHM FROM BUS_ROUTES WHERE TRIP_ID = ?').get(id).ALGORITHM,'EXACT_SEARCH');
const startSnapshot = await updateTrip(db,driver,{action:'start',tripId:id,location:gps()},routeBuilder,'test-key');
assert.deepEqual(calls.at(-1).origin,{lat:31.95123,lng:35.90234});
assert.equal(calls.at(-1).key,'test-key');
let trip=(await dashboard(db,driver)).trip;
assert.equal(trip.route.trafficSnapshot, undefined, 'traffic readings must not be stored in the database');
assert.equal(trip.route.nextLeg, undefined);
assert.deepEqual((await dashboard(db,driver,undefined,id,startSnapshot)).trip.route.nextLeg, startSnapshot.nextLeg);
assert.equal((await dashboard(db,driver,undefined,id,{...startSnapshot,nextLeg:{...startSnapshot.nextLeg,targetId:'wrong'}})).trip.route.nextLeg, undefined);
assert.deepEqual((await dashboard(db,driver,undefined,id,startSnapshot)).trip.route.trafficSnapshot, startSnapshot.trafficSnapshot);
assert.equal((await dashboard(db,driver,undefined,id,{...startSnapshot,encodedPolyline:'different'})).trip.route.trafficSnapshot, undefined);
assert.equal(trip.route.startSource,'gps');
assert.deepEqual(trip.route.path[0],calls.at(-1).origin);
assert.equal(trip.route.remainingOrder.length,3);
// A reservation uses the assigned driver's current route and existing next stop,
 // independent of the traffic-monitor counters or optimizer.
 const now = Date.now();
 const request = { tripId: id, version: trip.route.version, targetId: '1', location: gps() };
 assert.equal((await reserveNavigationReroute(db, driver, { ...request, location: { ...request.location, accuracy: 80 } }, 'test-key', now)).status, 'gps_unavailable');
 assert.equal((await reserveNavigationReroute(db, driver, { ...request, targetId: '2' }, 'test-key', now)).status, 'route_changed');
 assert.equal((await reserveNavigationReroute(db, driver, { ...request, version: 0 }, 'test-key', now)).status, 'route_changed');
 await assert.rejects(reserveNavigationReroute(db, parent, request, 'test-key', now));
 await assert.rejects(reserveNavigationReroute(db, { id: 999, role: 'driver' }, request, 'test-key', now));
 const firstReservation = await reserveNavigationReroute(db, driver, request, 'test-key', now);
 assert.equal(firstReservation.status, 'reserved');
 assert.equal(firstReservation.count, 1);
 assert.equal(firstReservation.target.id, '1');
 assert.equal(await navigationReservationCurrent(db, driver, firstReservation), true);
 assert.equal((await reserveNavigationReroute(db, driver, request, 'test-key', now + 1)).status, 'cooldown');
 for (let i = 1; i < MAX_NAVIGATION_REROUTES; i++) {
   const at = now + i * NAVIGATION_REROUTE_COOLDOWN_MS;
   const reservation = await reserveNavigationReroute(db, driver, { ...request, location: { ...request.location, timestamp: at } }, 'test-key', at);
   assert.equal(reservation.status, 'reserved');
   assert.equal(reservation.count, i + 1);
 }
 const at = now + MAX_NAVIGATION_REROUTES * NAVIGATION_REROUTE_COOLDOWN_MS;
 assert.equal((await reserveNavigationReroute(db, driver, { ...request, location: { ...request.location, timestamp: at } }, 'test-key', at)).status, 'limit');
 assert.equal(sqlite.prepare('SELECT CURRENT_ROUTE_VERSION FROM TRIPS WHERE TRIP_ID = ?').get(id).CURRENT_ROUTE_VERSION, trip.route.version);
 assert.equal(sqlite.prepare('SELECT TRAFFIC_CHECK_COUNT FROM TRIPS WHERE TRIP_ID = ?').get(id).TRAFFIC_CHECK_COUNT, 0);
const pickupSnapshot = await updateTrip(db,driver,{action:'pickup',tripId:id,studentId:'1',location:gps(31.953,35.903)},routeBuilder,'test-key');
trip=(await dashboard(db,driver)).trip;
assert.equal(await navigationReservationCurrent(db, driver, firstReservation), false);
assert.equal(sqlite.prepare('SELECT NAVIGATION_REROUTE_COUNT FROM TRIPS WHERE TRIP_ID = ?').get(id).NAVIGATION_REROUTE_COUNT, MAX_NAVIGATION_REROUTES);
assert.deepEqual(trip.pickedUpIds,['1']);
assert.equal(calls.at(-1).options.mode,'ordered');
assert.equal(trip.route.order.length,3);
assert.deepEqual(trip.route.remainingOrder.map(s=>s.id),['2','3']);
assert.deepEqual(trip.route.path[0],{lat:31.953,lng:35.903});
assert.deepEqual(trip.route.optimized.arrivalMinutes,[5,10,null]);
assert.deepEqual((await dashboard(db,driver,undefined,id,pickupSnapshot)).trip.route.trafficSnapshot,pickupSnapshot.trafficSnapshot);
assert.equal((await dashboard(db,driver,undefined,id,startSnapshot)).trip.route.trafficSnapshot,undefined,'do not mix old traffic with a new route version');
assert.equal((await dashboard(db,driver,undefined,id,startSnapshot)).trip.route.nextLeg,undefined);
assert.equal((await dashboard(db,driver,undefined,id,pickupSnapshot)).trip.route.nextLeg.targetId,'2');
const callsBefore=calls.length;
await updateTrip(db,driver,{action:'pickup',tripId:id,studentId:'1',location:gps()},routeBuilder,'test-key');
assert.equal(calls.length,callsBefore,'duplicate pickup must not request a matrix');
const parentDash = (await dashboard(db,parent,'2',id,pickupSnapshot)).trip;
assert.equal(parentDash.route.trafficSnapshot,undefined);
assert.equal(parentDash.route.nextLeg,undefined);
assert.deepEqual(parentDash.route.order.map(s=>s.id),['2']);
assert.equal(parentDash.route.remainingOrder,undefined);
assert.equal(parentDash.route.startSource,undefined);
assert.equal(parentDash.route.startLabel,undefined);
assert.deepEqual(parentDash.route.path[0],school);
assert.deepEqual(parentDash.route.optimized.arrivalMinutes,[5]);

// Driver-only monitoring checks the currently persisted pending order from accurate GPS.
let clock = Date.now();
let probeCalls = 0;
let probeDuration = 600;
let probeStatic = 570;
const monitor = createTrafficMonitor();
const checkRoute = async (origin, destination, remaining, key) => {
  probeCalls++;
  assert.deepEqual(origin, {lat:31.95123,lng:35.90234});
  assert.equal(destination.n, 'School');
  assert.deepEqual(remaining.map(s=>s.id), ['2','3']);
  assert.equal(key, 'test-key');
  return { durationSeconds: probeDuration, staticSeconds: probeStatic, checkedAt: new Date(clock).toISOString() };
};
const options = { monitor, checkRoute, buildRoute:routeBuilder, googleKey:'test-key', now:()=>clock };
const monitorBody = () => ({tripId:id,version:trip.route.version,location:{...gps(),timestamp:clock}});
await assert.rejects(monitorTripTraffic(db,parent,monitorBody(),options), /unavailable to your role/);
await assert.rejects(monitorTripTraffic(db,{id:99,role:'driver'},monitorBody(),options), /Assigned trip not found/);
assert.equal((await monitorTripTraffic(db,driver,{...monitorBody(),location:null},options)).monitor.status,'gps_unavailable');
assert.equal((await monitorTripTraffic(db,driver,{...monitorBody(),version:0},options)).monitor.status,'route_changed');
assert.equal(probeCalls,0);
const beforeMonitor = calls.length;
routeAgeSeconds=299;
assert.equal((await monitorTripTraffic(db,driver,monitorBody(),options)).monitor.status,'cooldown');
assert.equal(probeCalls,0,'Recent stop refresh must not trigger a second traffic request');
routeAgeSeconds=300;
assert.equal((await monitorTripTraffic(db,driver,monitorBody(),options)).monitor.status,'checked');
assert.equal(calls.length,beforeMonitor,'normal traffic must not calculate a matrix');
assert.equal((await monitorTripTraffic(db,driver,monitorBody(),options)).monitor.status,'cooldown');
assert.equal((await monitorTripTraffic(db,driver,monitorBody(),{...options,monitor:createTrafficMonitor()})).monitor.status,'cooldown','persisted counter survives restart');
assert.equal(probeCalls,1);
clock += 120_000;
assert.equal((await monitorTripTraffic(db,driver,monitorBody(),{...options,monitor:createTrafficMonitor()})).monitor.status,'cooldown');
assert.equal(probeCalls,1,'Old two-minute interval is rejected server-side');
clock += TRAFFIC_CHECK_INTERVAL_MS-120_000;
probeDuration = 1050; probeStatic = 650;
const automatic = await monitorTripTraffic(db,driver,monitorBody(),options);
assert.equal(automatic.monitor.status,'rerouted');
assert.equal(calls.length,beforeMonitor+1);
assert.deepEqual(calls.at(-1).remaining.map(s=>s.id),['2','3']);
trip=(await dashboard(db,driver,undefined,id,automatic.freshRoute)).trip;
assert.equal(trip.route.version, automatic.freshRoute.version);
assert.deepEqual(trip.route.trafficSnapshot, automatic.freshRoute.trafficSnapshot);
assert.deepEqual(trip.route.nextLeg, automatic.freshRoute.nextLeg);
assert.equal(sqlite.prepare('SELECT REASON FROM BUS_ROUTES WHERE ROUTE_ID = ?').get(Number(trip.route.id)).REASON,'TRAFFIC_DELAY');
assert.equal(sqlite.prepare('SELECT ALGORITHM FROM BUS_ROUTES WHERE ROUTE_ID = ?').get(Number(trip.route.id)).ALGORITHM,'EXACT_SEARCH');
clock += TRAFFIC_CHECK_INTERVAL_MS;
assert.equal((await monitorTripTraffic(db,driver,monitorBody(),{...options,monitor:createTrafficMonitor()})).monitor.status,'delay_detected');
assert.equal(calls.length,beforeMonitor+1,'automatic reroute cooldown must prevent repeated matrix charges');
assert.equal(sqlite.prepare('SELECT TRAFFIC_CHECK_COUNT FROM TRIPS WHERE TRIP_ID = ?').get(id).TRAFFIC_CHECK_COUNT,3);
assert.equal(sqlite.prepare('SELECT TRAFFIC_REROUTE_COUNT FROM TRIPS WHERE TRIP_ID = ?').get(id).TRAFFIC_REROUTE_COUNT,1);
clock += TRAFFIC_CHECK_INTERVAL_MS;
const failedProbe = await monitorTripTraffic(db,driver,monitorBody(),{...options,checkRoute:async()=>{throw new Error('Google unavailable');}});
assert.equal(failedProbe.monitor.status,'unavailable');
assert.equal(sqlite.prepare('SELECT TRAFFIC_CHECK_COUNT FROM TRIPS WHERE TRIP_ID = ?').get(id).TRAFFIC_CHECK_COUNT,4);
clock += 600_000;
const failedReroute = await monitorTripTraffic(db,driver,monitorBody(),{...options,buildRoute:async()=>{throw new Error('Matrix unavailable');}});
assert.equal(failedReroute.monitor.status,'reroute_failed');
assert.equal((await dashboard(db,driver)).trip.route.version,trip.route.version,'failed reroute must leave the current route intact');
assert.equal(sqlite.prepare('SELECT TRAFFIC_REROUTE_COUNT FROM TRIPS WHERE TRIP_ID = ?').get(id).TRAFFIC_REROUTE_COUNT,2);

await updateTrip(db,driver,{action:'reroute',tripId:id},routeBuilder,'test-key');
trip=(await dashboard(db,driver)).trip;
assert.equal(trip.route.startSource,'pickup');
assert.deepEqual(trip.route.path[0],{lat:31.95,lng:35.90});
await updateTrip(db,driver,{action:'pickup',tripId:id,studentId:'2',location:{...gps(),accuracy:500}},routeBuilder,'test-key');
trip=(await dashboard(db,driver)).trip;
assert.equal(trip.route.startSource,'pickup');
assert.deepEqual(trip.route.path[0],{lat:31.96,lng:35.91});
const finalSnapshot = await updateTrip(db,driver,{action:'pickup',tripId:id,studentId:'3'},routeBuilder,'test-key');
trip=(await dashboard(db,driver,undefined,id,finalSnapshot)).trip;
assert.equal(trip.route.nextLeg.targetId,null);
assert.equal(trip.route.remainingOrder.length,0);
assert.equal(trip.route.order.length,3);
assert.deepEqual(trip.route.path,[{lat:31.97,lng:35.92},school]);
assert.equal(trip.route.optimized.minutes,5);
await updateTrip(db,driver,{action:'finish',tripId:id},routeBuilder,'test-key');
assert.equal((await dashboard(db,driver)).trip.status,'done');
const probesAtFinish=probeCalls;
assert.equal((await monitorTripTraffic(db,driver,monitorBody(),options)).monitor.status,'inactive');
assert.equal(probeCalls,probesAtFinish,'no traffic call for a completed trip');
await updateTrip(db,driver,{action:'reset',tripId:id},routeBuilder,'test-key');
trip=(await dashboard(db,driver)).trip;
assert.equal(trip.route.startSource,'school');
assert.equal(trip.route.remainingOrder.length,3);
assert.equal(sqlite.prepare('SELECT TRAFFIC_CHECK_COUNT FROM TRIPS WHERE TRIP_ID = ?').get(id).TRAFFIC_CHECK_COUNT,0);
assert.equal(sqlite.prepare('SELECT NAVIGATION_REROUTE_COUNT FROM TRIPS WHERE TRIP_ID = ?').get(id).NAVIGATION_REROUTE_COUNT,0);
// Prior route reoptimization can differ from the original TRIP_STOPS order.
await updateTrip(db,driver,{action:'start',tripId:id,location:gps()},routeBuilder,'test-key');
trip=(await dashboard(db,driver)).trip;
sqlite.prepare('UPDATE BUS_ROUTE_STOPS SET STOP_POSITION=STOP_POSITION+100 WHERE ROUTE_ID=?').run(Number(trip.route.id));
for(const [i,student] of ['3','2','1'].entries())
  sqlite.prepare('UPDATE BUS_ROUTE_STOPS SET STOP_POSITION=? WHERE ROUTE_ID=? AND STUDENT_ID=?').run(i+1,Number(trip.route.id),Number(student));
await updateTrip(db,driver,{action:'pickup',tripId:id,studentId:'3',location:gps()},routeBuilder,'test-key');
trip=(await dashboard(db,driver)).trip;
assert.deepEqual(trip.route.remainingOrder.map(x=>x.id),['2','1']);
assert.equal(calls.at(-1).options.mode,'ordered');
const nextVersion=trip.route.version+1;
let denied=0, ordered=0;
const atBudget=await monitorTripTraffic(db,driver,{tripId:id,version:trip.route.version,location:gps()},{
  monitor:createTrafficMonitor(),googleKey:'test-key',
  checkRoute:async()=>({durationSeconds:2000,staticSeconds:900}),
  buildRoute:async(...args)=>{
    if(args[5].mode==='optimize'){denied++;throw new RoutingBudgetError('matrix allowance');}
    ordered++;return routeBuilder(...args);
  }
});
assert.equal(atBudget.monitor.status,'matrix_budget');
assert.equal(atBudget.freshRoute.version,nextVersion);
assert.equal(denied,1);assert.equal(ordered,1);
trip=(await dashboard(db,driver)).trip;
assert.deepEqual(trip.route.remainingOrder.map(x=>x.id),['2','1']);
console.log('PASS: fixed-order pickup preserves latest optimized order; budget denial safely refreshes road.');
console.log('PASS: GPS origin, route version persistence, remaining pickups, parent privacy, automatic monitoring, persisted limits, reroute failure handling, school drop-off, finish/reset.');
sqlite.close();
