import { randomUUID } from 'node:crypto';
import { buses, drivers, expect, first, identifier, parents, schools, students } from './records.js';
import { absencesForDay, archiveParentHistory, parentTripDetails } from './parentServices.js';
import { evaluateTraffic, MAX_AUTOMATIC_CHECKS, TRAFFIC_CHECK_INTERVAL_MS } from './trafficMonitor.js';
import { RoutingBudgetError } from './routingBudget.js';

export function tripType(value = 'MORNING') {
  expect(['MORNING','AFTERNOON'].includes(value), 'Choose morning or afternoon.');
  return value;
}
const status = { PLANNED: 'idle', IN_PROGRESS: 'active', COMPLETED: 'done' };
const minutes = seconds => (seconds ?? 0) / 60;
const km = meters => (meters ?? 0) / 1000;
const storedAlgorithm = route => route.optimization?.method === 'fixed' ? 'FIXED_ORDER' : route.optimization?.method === 'exact' ? 'EXACT_SEARCH' : 'TWO_OPT';
const usageKeyFor = row => row.ROUTING_USAGE_KEY || 'trip:' + row.TRIP_ID;
const validPoint = point => Number.isFinite(point?.lat) && Number.isFinite(point?.lng) &&
  point.lat >= 29 && point.lat <= 33.5 && point.lng >= 34.8 && point.lng <= 39.4;
const GUIDANCE_PENDING='Awaiting road route';
const startLabels = {
  gps: 'Driver device location (at calculation)',
  pickup: 'Last confirmed pickup (estimated)',
  school: 'School (assumed start)',
  legacy: 'School (previous route; regenerate for current location)',
};

// Accept only a recent, sufficiently accurate location reported by the driver.
export function validDriverLocation(location, now = Date.now()) {
  return validPoint(location) && Number.isFinite(location.accuracy) &&
    location.accuracy >= 0 && location.accuracy <= 200 &&
    Number.isFinite(location.timestamp) &&
    location.timestamp <= now + 15000 && now - location.timestamp <= 120000;
}

async function routeStart(db, tripId, school, location, pickedStudentId) {
  if (validDriverLocation(location)) {
    return { point: { lat: location.lat, lng: location.lng }, source: 'gps' };
  }
  // At a confirmed pickup we know where the student was collected. On a manual
  // refresh, use the latest confirmed pickup if there is no valid GPS fix.
  const last = pickedStudentId != null
    ? await first(db, `SELECT LATITUDE, LONGITUDE FROM TRIP_STOPS
        WHERE TRIP_ID = :trip AND STUDENT_ID = :student AND STATUS IN ('PICKED_UP','DROPPED')`,
        { trip: tripId, student: pickedStudentId })
    : await first(db, `SELECT LATITUDE, LONGITUDE FROM TRIP_STOPS
        WHERE TRIP_ID = :trip AND STATUS IN ('PICKED_UP','DROPPED')
        ORDER BY ACTUAL_TIME DESC NULLS LAST, STOP_ORDER DESC FETCH FIRST 1 ROW ONLY`, { trip: tripId });
  const point = last && { lat: last.LATITUDE, lng: last.LONGITUDE };
  return validPoint(point) ? { point, source: 'pickup' } : { point: school, source: 'school' };
}
const freshPreciseLocation = (fix,now=Date.now()) => validDriverLocation(fix,now)&&fix.accuracy<=100&&now-fix.timestamp<=30000;
const startLocationError='Allow accurate location access and retry while safely parked.';
async function actualDropoffOrigin(db,tripId,location) {
  const now=Date.now();
  const usable=fix=>freshPreciseLocation(fix,now);
  if(usable(location))return {point:{lat:location.lat,lng:location.lng},source:'gps'};
  const fleet=await first(db,'SELECT LATITUDE,LONGITUDE,ACCURACY_M,FIX_MS,RECEIVED_MS FROM FLEET_LIVE_POSITIONS WHERE TRIP_ID=:id',{id:tripId});
  const fix=fleet&&{lat:fleet.LATITUDE,lng:fleet.LONGITUDE,accuracy:fleet.ACCURACY_M,timestamp:Number(fleet.FIX_MS)};
  expect(usable(fix)&&now-Number(fleet.RECEIVED_MS)<=30000&&Number(fleet.RECEIVED_MS)<=now+15000,
    'Accurate GPS is unavailable. Allow location access and retry while safely parked. The existing route was kept.',409);
  return {point:{lat:fix.lat,lng:fix.lng},source:'gps'};
}
export const ammanDay = () => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Amman', year: 'numeric', month: '2-digit', day: '2-digit',
}).format();

export async function findTrip(db, scope, id, type) {
  return first(db, `SELECT t.*, TO_CHAR(t.TRIP_DATE, 'YYYY-MM-DD') AS DAY
    FROM TRIPS t WHERE ${scope} ${type ? 'AND t.TRIP_TYPE = :type' : ''}
    AND t.STATUS <> 'CANCELLED'
    AND (t.STATUS <> 'PLANNED' OR t.TRIP_DATE >= TO_DATE(:today, 'YYYY-MM-DD'))
    ORDER BY CASE
      WHEN t.STATUS = 'IN_PROGRESS' THEN 0
      WHEN t.STATUS = 'PLANNED' AND t.TRIP_DATE = TO_DATE(:today, 'YYYY-MM-DD') THEN 1
      ${type ? "WHEN t.TRIP_DATE = TO_DATE(:today, 'YYYY-MM-DD') AND t.STATUS='COMPLETED' THEN 2" : ''}
      WHEN t.STATUS = 'PLANNED' AND t.TRIP_DATE >= TO_DATE(:today, 'YYYY-MM-DD') THEN 3
      WHEN t.STATUS = 'COMPLETED' THEN 4 ELSE 5 END,
    CASE WHEN t.STATUS = 'PLANNED' THEN t.TRIP_DATE END, t.TRIP_DATE DESC, CASE WHEN t.TRIP_TYPE='MORNING' THEN 0 ELSE 1 END, t.TRIP_ID DESC
    FETCH FIRST 1 ROW ONLY`, { id, today: ammanDay(), ...(type ? {type:tripType(type)} : {}) });
}

async function loadTrip(db, trip, bus) {
  if (!trip || !bus) return null;
  const routeRow = await first(db, `SELECT ROUTE_ID, TOTAL_DISTANCE_M, TOTAL_DURATION_S, POLYLINE, MATRIX_SOURCE, START_LATITUDE, START_LONGITUDE, START_SOURCE
    FROM BUS_ROUTES WHERE TRIP_ID = :id AND VERSION = :version`,
  { id: trip.TRIP_ID, version: trip.CURRENT_ROUTE_VERSION });
  if (!routeRow) return null;
  const stops = await db.rows(`SELECT ts.*, s.NAME, rs.STOP_POSITION
    FROM TRIP_STOPS ts JOIN STUDENTS s ON s.STUDENT_ID = ts.STUDENT_ID
    LEFT JOIN BUS_ROUTE_STOPS rs ON rs.ROUTE_ID = :route AND rs.STUDENT_ID = ts.STUDENT_ID
    WHERE ts.TRIP_ID = :id ORDER BY rs.STOP_POSITION NULLS LAST, ts.STOP_ORDER`,
  { route: routeRow.ROUTE_ID, id: trip.TRIP_ID });
  const point = row => ({ id: String(row.STUDENT_ID), name: row.NAME, area: row.ADDRESS ?? '',
    lat: row.LATITUDE, lng: row.LONGITUDE });
  const afternoon = trip.TRIP_TYPE === 'AFTERNOON';
  // Historical trips retain their original school after the fleet is moved to HTU.
  if(trip.SCHOOL_ID!=null&&Number(trip.SCHOOL_ID)!==Number(bus.schoolId)){
    const original=await first(db,'SELECT NAME,LATITUDE,LONGITUDE FROM SCHOOLS WHERE SCHOOL_ID=:id',{id:trip.SCHOOL_ID});
    if(original)bus={...bus,school:{n:original.NAME,lat:original.LATITUDE,lng:original.LONGITUDE}};
  }
  const reported = new Set((await absencesForDay(db,trip.DAY ?? ammanDay(),trip.BUS_ID)).map(a=>a.id));
  const included = stops.filter(row => !(row.STATUS === 'ABSENT' && (afternoon || reported.has(String(row.STUDENT_ID)))));
  const order = included.map(point);
  const manualOrder = [...stops].sort((a, b) => (a.BASELINE_ORDER ?? a.STOP_ORDER) - (b.BASELINE_ORDER ?? b.STOP_ORDER)).map(point);
  const storedStart = { lat: routeRow.START_LATITUDE, lng: routeRow.START_LONGITUDE };
  const hasStart = validPoint(storedStart);
  const start = hasStart ? storedStart : bus.school;
  const startSource = hasStart && startLabels[routeRow.START_SOURCE] ? routeRow.START_SOURCE : 'legacy';
  const pathFor = ordered => [bus.school, ...ordered, ...(afternoon?[]:[bus.school])];
  const guidancePending=routeRow.MATRIX_SOURCE===GUIDANCE_PENDING;
  const distance = guidancePending?null:km(routeRow.TOTAL_DISTANCE_M);
  const duration = guidancePending?null:minutes(routeRow.TOTAL_DURATION_S);
  const arrivalMinutes = included.map(row => row.ETA_OFFSET_SECONDS == null ? null : minutes(row.ETA_OFFSET_SECONDS));
  // A legacy afternoon stop marked PICKED_UP is still on board, not delivered.
  const remainingOrder = trip.STATUS==='COMPLETED' ? [] : stops.filter(row => row.STATUS === 'PENDING' || (afternoon && row.STATUS === 'PICKED_UP')).map(point);
  const route = {
    id: String(routeRow.ROUTE_ID), version: trip.CURRENT_ROUTE_VERSION, order,
    remainingOrder, path: guidancePending||afternoon&&!remainingOrder.length ? [...remainingOrder] : [start, ...remainingOrder, ...(afternoon?[]:[bus.school])], school: bus.school, endsAtSchool: !afternoon, tripType: trip.TRIP_TYPE,
    startSource:guidancePending?'unavailable':startSource, startLabel:guidancePending?'Waiting for a road route':afternoon && startSource==='pickup' ? 'Last confirmed drop-off (estimated)' : startLabels[startSource],
    matrixSource: routeRow.MATRIX_SOURCE, encodedPolyline: routeRow.POLYLINE, guidancePending,
    optimized: { km: distance, minutes: duration, fuel: distance==null?null:distance * 0.28, arrivalMinutes, segments: [] },
    manual: { km: km(trip.BASELINE_DISTANCE_M), minutes: minutes(trip.BASELINE_DURATION_S),
      order: manualOrder, path: pathFor(manualOrder) },
  };
  return { id: String(trip.TRIP_ID), date: trip.DAY, type: trip.TRIP_TYPE, status: status[trip.STATUS], route,
    pickedUpIds: stops.filter(row => afternoon ? row.STATUS === 'DROPPED' : ['PICKED_UP', 'DROPPED'].includes(row.STATUS)).map(row => String(row.STUDENT_ID)) };
}

export async function dashboard(db, actor, childId, selectedTrip, freshRoute, requestedType) {
  if (actor.role === 'admin') {
    const history = await db.rows(`SELECT t.TRIP_ID, t.BUS_ID, t.STATUS, t.TRIP_TYPE, TO_CHAR(t.TRIP_DATE, 'YYYY-MM-DD') AS DAY,
      r.TOTAL_DISTANCE_M, r.TOTAL_DURATION_S, r.ALGORITHM, r.MATRIX_SOURCE,
      (SELECT COUNT(*) FROM TRIP_STOPS ts WHERE ts.TRIP_ID = t.TRIP_ID) AS STOPS
      FROM TRIPS t JOIN BUS_ROUTES r ON r.TRIP_ID = t.TRIP_ID AND r.VERSION = t.CURRENT_ROUTE_VERSION
      WHERE t.STATUS <> 'CANCELLED' ORDER BY t.TRIP_DATE DESC, t.TRIP_ID DESC FETCH FIRST 100 ROWS ONLY`);
    return { students: await students(db), drivers: await drivers(db), buses: await buses(db),
      schools: await schools(db), parents: await parents(db),
      history: history.map(row => ({ id: String(row.TRIP_ID), bus: String(row.BUS_ID), date: row.DAY,
        status: row.STATUS, type: row.TRIP_TYPE, stops: row.STOPS, km: row.TOTAL_DISTANCE_M==null?null:km(row.TOTAL_DISTANCE_M), min: row.TOTAL_DURATION_S==null?null:Math.round(minutes(row.TOTAL_DURATION_S)), by: row.MATRIX_SOURCE===GUIDANCE_PENDING?'Road pending':row.ALGORITHM==='FIXED_ORDER'?'Order retained':'Optimized' })) };
  }
  if (actor.role === 'driver') {
    const tripRow = selectedTrip
      ? await first(db, "SELECT t.*, TO_CHAR(t.TRIP_DATE, 'YYYY-MM-DD') AS DAY FROM TRIPS t WHERE TRIP_ID = :trip AND DRIVER_ID = :driver", { trip: selectedTrip, driver: actor.id })
      : await findTrip(db, 't.DRIVER_ID = :id', actor.id);
    if (selectedTrip) expect(tripRow && tripRow.STATUS !== 'CANCELLED', 'Assigned trip not found.', 404);
    const availableTrips = (await db.rows(`SELECT TRIP_ID, TRIP_TYPE, STATUS, TO_CHAR(TRIP_DATE, 'YYYY-MM-DD') AS DAY FROM TRIPS WHERE DRIVER_ID=:driver AND (STATUS='IN_PROGRESS' OR (STATUS IN ('PLANNED','COMPLETED') AND TRIP_DATE>=TO_DATE(:today, 'YYYY-MM-DD'))) ORDER BY TRIP_DATE, CASE WHEN TRIP_TYPE='MORNING' THEN 0 ELSE 1 END`, {driver:actor.id,today:ammanDay()})).map(t=>({id:String(t.TRIP_ID),type:t.TRIP_TYPE,date:t.DAY,status:status[t.STATUS]}));
    const assigned = (await buses(db)).find(row => Number(row.driverId)===Number(actor.id));
    const bus = tripRow ? (await buses(db, tripRow.BUS_ID))[0] : assigned ?? null;
    const driver = (await drivers(db)).find(row => row.id === String(actor.id));
    const trip = await loadTrip(db, tripRow, bus);
    // Speed readings belong only to the exact polyline and route version that
    // was just calculated. Do not persist them or expose them to parents.
    if (trip && freshRoute && String(freshRoute.tripId) === trip.id &&
      Number(trip.route.version) === freshRoute.version &&
      trip.route.encodedPolyline && trip.route.encodedPolyline === freshRoute.encodedPolyline) {
      if (freshRoute.trafficSnapshot) trip.route.trafficSnapshot = freshRoute.trafficSnapshot;
      const nextId = trip.route.remainingOrder[0]?.id ?? null;
      if (freshRoute.nextLeg?.encodedPolyline && freshRoute.nextLeg.targetId === nextId) {
        trip.route.nextLeg = freshRoute.nextLeg;
      }
    }
    return { bus, driver, trip, availableTrips, assignedBus: assigned ?? null, runOptions: assigned && trip?.status!=='active' ? await driverRunOptions(db,assigned,ammanDay()) : [], absences: tripRow ? await absencesForDay(db,tripRow.DAY ?? ammanDay(),tripRow.BUS_ID) : [] };
  }
  const linked = await db.rows('SELECT STUDENT_ID FROM STUDENT_GUARDIANS WHERE USER_ID = :id ORDER BY STUDENT_ID', { id: actor.id });
  const allowed = new Set(linked.map(row => String(row.STUDENT_ID)));
  const children = (await students(db)).filter(row => allowed.has(row.id));
  if (childId) expect(allowed.has(childId), 'Student is not linked to this account.', 403);
  const child = childId ? children.find(row => row.id === childId) : children[0];
  const tripRow = child ? await findTrip(db,
    't.TRIP_ID IN (SELECT ts.TRIP_ID FROM TRIP_STOPS ts WHERE ts.STUDENT_ID = :id)', Number(child.id), requestedType) : null;
  const bus = child?.bus ? (await buses(db, tripRow?.BUS_ID ?? Number(child.bus)))[0] : null;
  const driver = bus ? (await drivers(db)).find(row => row.id === String(tripRow?.DRIVER_ID ?? bus.driverId)) : null;
  const trip = await loadTrip(db, tripRow, bus);
  const details = child ? await parentTripDetails(db,child,tripRow,trip,Date.now(),actor.id) : null;
  if (trip) {
    const pickupIndex = trip.route.order.findIndex(stop => stop.id === child.id);
    // Limit parent responses to their own stop and its estimated timings.
    trip.route.order = trip.route.order.filter(stop => stop.id === child.id);
    trip.route.path = [trip.route.school, ...trip.route.order, ...(trip.type==='AFTERNOON'?[]:[trip.route.school])];
    trip.route.optimized.arrivalMinutes = [trip.route.optimized.arrivalMinutes[pickupIndex] ?? null];
    // Never include the driver's precise location or other children's stops in a parent response.
    delete trip.route.remainingOrder;
    delete trip.route.guidancePending;
    delete trip.route.startSource;
    delete trip.route.startLabel;
    delete trip.route.manual;
    delete trip.route.encodedPolyline;
    trip.pickedUpIds = trip.pickedUpIds.filter(id => id === child.id);
  }
  const safeChild = child ? { id: child.id, name: child.name, bus: child.bus, area: child.area, lat: child.lat, lng: child.lng, parent: actor.name } : null;
  return { child: safeChild, children: children.map(({ id, name }) => ({ id, name })),
    driver: driver ? { name: driver.name, phone: driver.phone } : null, bus, trip, details };
}

// Read the current assigned roster; a manually prepared plan for today can
// specify a subset. Both modes independently exclude full-day absences.
async function driverRunRoster(db,bus,day,type,assigned,absent) {
  const planned=await first(db,`SELECT TRIP_ID FROM TRIPS
    WHERE BUS_ID=:bus AND TRIP_DATE=TO_DATE(:day, 'YYYY-MM-DD') AND TRIP_TYPE=:type AND STATUS='PLANNED'
    ORDER BY TRIP_ID DESC FETCH FIRST 1 ROW ONLY`,{bus:Number(bus.id),day,type});
  const plannedIds=planned ? new Set((await db.rows("SELECT STUDENT_ID FROM TRIP_STOPS WHERE TRIP_ID=:trip AND STATUS='PENDING' ORDER BY STOP_ORDER",{trip:planned.TRIP_ID})).map(r=>String(r.STUDENT_ID))) : null;
  const stops=assigned.filter(s=>!absent.has(s.id)&&(!plannedIds||plannedIds.has(s.id)));
  const invalid=stops.filter(s=>!validPoint(s));
  const error=!validPoint(bus.school)?'Ask the administrator to correct the school location.'
    : !stops.length?'No students are available for this trip.'
    : stops.length>Math.min(25,bus.cap)?'This trip exceeds the bus capacity or the current 25-stop limit. Ask the administrator to adjust the roster.'
    : invalid.length?'Ask the administrator to correct these home locations: '+invalid.map(s=>s.name).join(', ')+'.':'';
  return {type,stops,error,planned:Boolean(planned)};
}

async function driverRunOptions(db,bus,day) {
  const assigned=(await students(db)).filter(s=>s.bus===bus.id);
  const absent=new Set((await absencesForDay(db,day,Number(bus.id))).map(a=>a.id));
  const options=[];
  for(const type of ['MORNING','AFTERNOON']) {
    const r=await driverRunRoster(db,bus,day,type,assigned,absent);
    options.push({type,students:r.stops.map(({id,name})=>({id,name})),error:r.error,planned:r.planned});
  }
  return options;
}

// A new authenticated driver run uses a fresh route and a new trip record
// after completion. Bus/driver locks serialize starts and protect assignments.
export async function startDriverRun(db,actor,body,buildRoute,googleKey) {
  expect(actor.role==='driver','This action is unavailable to your role.',403);
  const type=tripType(body.tripType);
  const assignment=await first(db,'SELECT BUS_ID FROM BUSES WHERE DRIVER_ID=:driver AND IS_ACTIVE=1 FOR UPDATE',{driver:actor.id});
  expect(assignment,'Ask the administrator to assign you a bus.',409);
  await first(db,'SELECT USER_ID FROM USERS WHERE USER_ID=:driver FOR UPDATE',{driver:actor.id});
  const active=await first(db,"SELECT TRIP_ID FROM TRIPS WHERE (DRIVER_ID=:driver OR BUS_ID=:bus) AND STATUS='IN_PROGRESS' FETCH FIRST 1 ROW ONLY",{driver:actor.id,bus:assignment.BUS_ID});
  expect(!active,'Finish the active trip before starting another.',409);
  const bus=(await buses(db,assignment.BUS_ID))[0];
  expect(bus&&Number(bus.driverId)===Number(actor.id),'The bus driver assignment changed.',409);
  const day=ammanDay(), assigned=(await students(db)).filter(s=>s.bus===bus.id);
  const absent=new Set((await absencesForDay(db,day,Number(bus.id))).map(a=>a.id));
  const roster=await driverRunRoster(db,bus,day,type,assigned,absent);
  expect(!roster.error,roster.error,409);
  const requested=body.studentIds;
  expect(Array.isArray(requested)&&JSON.stringify([...requested].map(String).sort())===JSON.stringify(roster.stops.map(s=>s.id).sort()),
    'The student list changed. Refresh and review the updated trip before starting.',409);
  if(type==='AFTERNOON')expect(body.confirmBoarding===true,'Confirm all listed students are on board at school.',409);
  // Both starts require a fresh, accurate device location for live navigation.
  // The afternoon plan still begins at the registered school, not at a home.
  expect(freshPreciseLocation(body.location),startLocationError,409);
  const origin=type==='AFTERNOON'?bus.school:{lat:body.location.lat,lng:body.location.lng};
  const planId=randomUUID(), usageKey='run:'+planId;
  let route;
  try{route=await buildRoute(origin,bus.school,roster.stops,googleKey,type,{usageKey,initial:true});}
  catch(error){if(error instanceof RoutingBudgetError)throw error;console.error('Driver route start:',error.message);expect(false,'Routing service could not calculate the trip. Please retry.',502);}
  const id=await savePlan(db,{bus,day,type,route,id:planId,usageKey,origin,startSource:type==='AFTERNOON'?'school':'gps'});
  await db.execute("UPDATE TRIPS SET STATUS='IN_PROGRESS', STARTED_AT=LOCALTIMESTAMP WHERE TRIP_ID=:id",{id});
  return {id,freshRoute:{tripId:id,version:Number((await first(db,'SELECT CURRENT_ROUTE_VERSION FROM TRIPS WHERE TRIP_ID=:id',{id})).CURRENT_ROUTE_VERSION),
    encodedPolyline:route.encodedPolyline,trafficSnapshot:route.trafficSnapshot,nextLeg:route.nextLeg}};
}

export async function planInputs(db, body) {
  const busId = identifier(body.busId);
  const bus = (await buses(db, busId))[0];
  expect(bus?.driverId, 'Choose a bus with an assigned driver.');
  const day = body.date;
  const parsed = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) ? new Date(day) : null;
  expect(parsed && Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === day && day >= ammanDay(),
    'Choose today or a future trip date.');
  const requested = body.studentIds;
  expect(Array.isArray(requested) && requested.length <= 25,'Choose up to 25 pickups.');
  const absent = new Set((await absencesForDay(db,day,busId)).map(a=>a.id));
  const ids = requested.filter(id=>!absent.has(String(id)));
  expect(Array.isArray(ids) && ids.length > 0 && ids.length <= Math.min(25, bus.cap),
    'Choose between 1 and ' + Math.min(25, bus.cap) + ' pickups.');
  const byId = new Map((await students(db)).filter(row => row.bus === bus.id).map(row => [row.id, row]));
  const stops = ids.map(id => byId.get(String(identifier(id))));
  expect(new Set(ids.map(String)).size === ids.length && stops.every(stop => stop && Number.isFinite(stop.lat) && Number.isFinite(stop.lng)),
    'Select unique students assigned to this bus with a default pickup location.');
  expect(stops.every(stop => stop.lat >= 29 && stop.lat <= 33.5 && stop.lng >= 34.8 && stop.lng <= 39.4),
    'One or more selected student locations are outside Jordan. Correct their latitude and longitude before generating the route.');
  return { bus, day, stops, type: tripType(body.tripType) };
}

export async function savePlan(db, plan) {
  const { bus, day, route } = plan;
  const type = tripType(plan.type);
  const id = Number(bus.id);
  await first(db, 'SELECT BUS_ID FROM BUSES WHERE BUS_ID = :id FOR UPDATE', { id });
  await first(db, 'SELECT SCHOOL_ID FROM SCHOOLS WHERE SCHOOL_ID=:school AND IS_ACTIVE=1 FOR UPDATE',{school:bus.schoolId});
  if (await first(db, 'SELECT TRIP_ID FROM BUS_ROUTES WHERE PLAN_KEY = :key', { key: plan.id })) return;
  const currentBus = (await buses(db, id))[0];
  expect(currentBus?.driverId === bus.driverId && currentBus.schoolId === bus.schoolId && currentBus.school.lat === bus.school.lat && currentBus.school.lng === bus.school.lng, 'Bus assignment changed. Generate a new plan.', 409);
  expect(day >= ammanDay(), 'Trip date has passed. Generate a new plan.', 409);
  const absent = new Set((await absencesForDay(db,day,id)).map(a=>a.id));
  expect(route.order.every(stop=>!absent.has(stop.id)), 'An absence was reported. Generate a new plan.',409);
  const assigned = new Map((await students(db)).filter(student => student.bus === bus.id).map(student => [student.id, student]));
  expect(route.order.length <= currentBus.cap && route.order.every(stop => {
    const student = assigned.get(stop.id);
    return student && student.lat === stop.lat && student.lng === stop.lng;
  }), 'Student assignments, pickup coordinates or bus capacity changed. Generate a new plan.', 409);
  const existing = await first(db, `SELECT TRIP_ID, STATUS, CURRENT_ROUTE_VERSION, STARTED_AT FROM TRIPS
    WHERE BUS_ID = :id AND TRIP_TYPE = :type AND TRIP_DATE = TO_DATE(:day, 'YYYY-MM-DD')
      AND (STATUS IN ('PLANNED','IN_PROGRESS') OR (STATUS='CANCELLED' AND STARTED_AT IS NULL))
    ORDER BY CASE WHEN STATUS='CANCELLED' THEN 1 ELSE 0 END, TRIP_ID DESC FETCH FIRST 1 ROW ONLY FOR UPDATE`, { id, day, type });
  expect(!existing || existing.STATUS === 'PLANNED' || (existing.STATUS === 'CANCELLED' && !existing.STARTED_AT), 'Finish the active trip of this type before planning another.', 409);
  const version = (existing?.CURRENT_ROUTE_VERSION ?? 0) + 1;
  const baseline = { baselineM: Math.round(route.manual.km * 1000), baselineS: Math.round(route.manual.minutes * 60), version };
  const trip = existing?.TRIP_ID ?? await db.insert(`INSERT INTO TRIPS
    (BUS_ID, DRIVER_ID, SCHOOL_ID, TRIP_TYPE, TRIP_DATE, BASELINE_DISTANCE_M, BASELINE_DURATION_S, CURRENT_ROUTE_VERSION, ROUTING_USAGE_KEY)
    VALUES (:id, :driver, :school, :type, TO_DATE(:day, 'YYYY-MM-DD'), :baselineM, :baselineS, :version, :usage)`,
  { id, driver: bus.driverId, school: bus.schoolId, day, type, usage:plan.usageKey??null, ...baseline }, 'TRIP_ID');
  if (existing) {
    await db.execute(`UPDATE TRIPS SET BASELINE_DISTANCE_M = :baselineM, BASELINE_DURATION_S = :baselineS,
      CURRENT_ROUTE_VERSION = :version, DRIVER_ID = :driver, SCHOOL_ID = :school, ROUTING_USAGE_KEY=:usage, STATUS = 'PLANNED' WHERE TRIP_ID = :trip`, { ...baseline, driver: bus.driverId, school: bus.schoolId, usage:plan.usageKey??null, trip });
    await db.execute("UPDATE BUS_ROUTES SET STATUS = 'REPLACED' WHERE TRIP_ID = :trip AND STATUS = 'ACTIVE'", { trip });
    await db.execute('DELETE FROM TRIP_STOPS WHERE TRIP_ID = :trip', { trip });
  }
  const routeId = await db.insert(`INSERT INTO BUS_ROUTES
    (TRIP_ID, VERSION, REASON, ALGORITHM, TOTAL_DISTANCE_M, TOTAL_DURATION_S, POLYLINE, PLAN_KEY, MATRIX_SOURCE,
     START_LATITUDE, START_LONGITUDE, START_SOURCE)
    VALUES (:trip, :version, :reason, :algorithm, :meters, :seconds, :polyline, :key, :source, :startLat, :startLng, :startSource)`,
  { trip, version, key: plan.id, reason: existing ? 'ADMIN' : 'INITIAL', meters: Math.round(route.optimized.km * 1000),
    seconds: Math.round(route.optimized.minutes * 60), polyline: route.encodedPolyline ?? null, source: route.matrixSource,
    startLat: (plan.origin??bus.school).lat, startLng: (plan.origin??bus.school).lng, startSource: plan.startSource??'school', algorithm: storedAlgorithm(route) }, 'ROUTE_ID');
  const baselineOrder = new Map(route.manual.order.map((stop, i) => [stop.id, i + 1]));
  for (const [i, stop] of route.order.entries()) {
    const student = Number(stop.id);
    const position = i + 1;
    await db.execute(`INSERT INTO TRIP_STOPS
      (TRIP_ID, STOP_ORDER, BASELINE_ORDER, STUDENT_ID, LATITUDE, LONGITUDE, ADDRESS, ETA_OFFSET_SECONDS)
      VALUES (:trip, :position, :baseline, :student, :lat, :lng, :area, :eta)`,
    { trip, position, baseline: baselineOrder.get(stop.id), student, lat: stop.lat, lng: stop.lng, area: stop.area,
      eta: Math.round(route.optimized.arrivalMinutes[i] * 60) });
    await db.execute('INSERT INTO BUS_ROUTE_STOPS (ROUTE_ID, STOP_POSITION, STUDENT_ID) VALUES (:routeId, :position, :student)',
      { routeId, position, student });
  }
  return trip;
}

export async function regenerateRemainingRoute(db, tripId, buildRoute, googleKey, location, pickedStudentId, reason = 'OFF_ROUTE', fullPlan = false, initialSchoolDeparture = false, forceOptimize = false) {
  const trip = await first(db, `SELECT TRIP_ID, STATUS, BUS_ID, TRIP_TYPE, CURRENT_ROUTE_VERSION, ROUTING_USAGE_KEY FROM TRIPS WHERE TRIP_ID = :id FOR UPDATE`, { id: tripId });
  if(fullPlan)expect(trip.STATUS==='PLANNED','Only planned routes can be recalculated for a location change.',409);
  const bus = (await buses(db, trip.BUS_ID))[0];
  expect(bus?.school, 'The bus school location is missing.', 409);
  const afternoon=trip.TRIP_TYPE==='AFTERNOON';
  const pendingStatuses=afternoon ? "('PENDING','PICKED_UP')" : "('PENDING')";
  const remaining = await db.rows(`SELECT ts.STUDENT_ID, s.NAME,
      COALESCE(l.LATITUDE, ts.LATITUDE) AS LATITUDE,
      COALESCE(l.LONGITUDE, ts.LONGITUDE) AS LONGITUDE,
      COALESCE(l.ADDRESS, ts.ADDRESS) AS ADDRESS
    FROM TRIP_STOPS ts JOIN STUDENTS s ON s.STUDENT_ID = ts.STUDENT_ID
    LEFT JOIN STUDENT_LOCATIONS l ON l.STUDENT_ID = ts.STUDENT_ID AND l.IS_DEFAULT = 1
    LEFT JOIN BUS_ROUTES r ON r.TRIP_ID=ts.TRIP_ID AND r.VERSION=:version
    LEFT JOIN BUS_ROUTE_STOPS rs ON rs.ROUTE_ID=r.ROUTE_ID AND rs.STUDENT_ID=ts.STUDENT_ID
    WHERE ts.TRIP_ID = :id AND ts.STATUS IN ${pendingStatuses} ORDER BY ${fullPlan?'COALESCE(ts.BASELINE_ORDER,ts.STOP_ORDER)':'rs.STOP_POSITION NULLS LAST, ts.STOP_ORDER'}`, { id: tripId, version:trip.CURRENT_ROUTE_VERSION });
  const stops = remaining.map(row => ({ id: String(row.STUDENT_ID), name: row.NAME, lat: Number(row.LATITUDE),
    lng: Number(row.LONGITUDE), area: row.ADDRESS ?? '' }));
  expect(stops.every(stop => Number.isFinite(stop.lat) && Number.isFinite(stop.lng) &&
    stop.lat >= 29 && stop.lat <= 33.5 && stop.lng >= 34.8 && stop.lng <= 39.4),
    'A remaining student location is outside Jordan. Correct the latitude and longitude before regenerating.', 409);
  const canDefer=afternoon&&pickedStudentId!=null&&!fullPlan&&stops.length>0;
  let start=null,startSource=null,route;
  // Last home: the run is over at that home, not at school. No routing request.
  if(afternoon&&!stops.length){
    route={order:[],manual:{order:[],km:0,minutes:0},optimized:{km:0,minutes:0,arrivalMinutes:[]},matrixSource:'No remaining stops',optimization:{method:'fixed'}};
  }else{
    try {
      ({point:start,source:startSource}=(fullPlan||initialSchoolDeparture)?{point:bus.school,source:'school'}:
        afternoon?await actualDropoffOrigin(db,tripId,location):await routeStart(db,tripId,bus.school,location,pickedStudentId));
    }catch(error){
      // GPS validation failures must not erase a confirmed afternoon drop-off.
      // Database failures still propagate and roll back.
      if(!canDefer||error.status!==409)throw error;
    }
    if(start){
      const atSchool=!stops.length&&Math.abs(start.lat-bus.school.lat)<0.000001&&Math.abs(start.lng-bus.school.lng)<0.000001;
      const shouldOptimize=fullPlan||forceOptimize||(reason==='TRAFFIC_DELAY'&&stops.length>1);
      try{
        route=atSchool?{order:[],manual:{order:[],km:0,minutes:0},optimized:{km:0,minutes:0,arrivalMinutes:[]},matrixSource:'No remaining stops',optimization:{method:'fixed'}}:
          await buildRoute(start,bus.school,stops,googleKey,trip.TRIP_TYPE,{usageKey:usageKeyFor(trip),mode:shouldOptimize?'optimize':'ordered',initial:forceOptimize&&!trip.ROUTING_USAGE_KEY});
      }catch(error){
        if(!canDefer)throw error;
        console.warn('Drop-off saved; road refresh unavailable:',error.name);
      }
    }
    if(!route){
      // Save only the remaining ordered stops. Never draw an old line from
      // another home or pretend the distance/ETA is zero.
      route={order:stops,optimized:{km:null,minutes:null,arrivalMinutes:stops.map(()=>null)},matrixSource:GUIDANCE_PENDING,optimization:{method:'fixed'}};
      start=null;startSource=null;
    }
  }
  if(fullPlan){
    // Save a new comparable full-trip manual/optimized pair. Prior versions
    // remain accessible, but analytics uses the latest approved full plan.
    expect(route.manual && Array.isArray(route.manual.order),'Full plan comparison is missing.',502);
    for(const [i,stop] of route.manual.order.entries()){
      await db.execute('UPDATE TRIP_STOPS SET BASELINE_ORDER=:position WHERE TRIP_ID=:trip AND STUDENT_ID=:student',{position:i+1,trip:tripId,student:Number(stop.id)});
    }
    await db.execute('UPDATE TRIPS SET BASELINE_DISTANCE_M=:meters, BASELINE_DURATION_S=:seconds WHERE TRIP_ID=:id',{id:tripId,meters:Math.round(route.manual.km*1000),seconds:Math.round(route.manual.minutes*60)});
  }
  // All offsets now refer to the new route origin. Clear obsolete pickup ETAs.
  await db.execute(`UPDATE TRIP_STOPS SET ETA_OFFSET_SECONDS = NULL WHERE TRIP_ID = :trip AND STATUS NOT IN ${pendingStatuses}`, { trip: tripId });
  for (const [index, stop] of route.order.entries()) {
    await db.execute(`UPDATE TRIP_STOPS SET LATITUDE = :lat, LONGITUDE = :lng, ADDRESS = :area, ETA_OFFSET_SECONDS = :eta
      WHERE TRIP_ID = :trip AND STUDENT_ID = :student AND STATUS IN ${pendingStatuses}`,
    { lat: stop.lat, lng: stop.lng, area: stop.area, trip: tripId, student: Number(stop.id),
      eta: route.optimized.arrivalMinutes[index]==null?null:Math.round(route.optimized.arrivalMinutes[index] * 60) });
  }
  const version = Number(trip.CURRENT_ROUTE_VERSION) + 1;
  await db.execute("UPDATE BUS_ROUTES SET STATUS = 'REPLACED' WHERE TRIP_ID = :id AND STATUS = 'ACTIVE'", { id: tripId });
  const routeId = await db.insert(`INSERT INTO BUS_ROUTES
    (TRIP_ID, VERSION, REASON, ALGORITHM, TOTAL_DISTANCE_M, TOTAL_DURATION_S, POLYLINE, MATRIX_SOURCE, PLAN_KEY,
     START_LATITUDE, START_LONGITUDE, START_SOURCE)
    VALUES (:trip, :version, :reason, :algorithm, :meters, :seconds, :polyline, :source, :key, :startLat, :startLng, :startSource)`,
  { trip: tripId, version, reason, key:fullPlan?randomUUID():null, algorithm: storedAlgorithm(route), meters: route.optimized.km==null?null:Math.round(route.optimized.km * 1000),
    seconds: route.optimized.minutes==null?null:Math.round(route.optimized.minutes * 60), polyline: route.encodedPolyline ?? null,
    source: route.matrixSource, startLat: start?.lat??null, startLng: start?.lng??null, startSource }, 'ROUTE_ID');
  for (const [index, stop] of route.order.entries()) {
    await db.execute('INSERT INTO BUS_ROUTE_STOPS (ROUTE_ID, STOP_POSITION, STUDENT_ID) VALUES (:route, :position, :student)',
      { route: routeId, position: index + 1, student: Number(stop.id) });
  }
  await db.execute('UPDATE TRIPS SET CURRENT_ROUTE_VERSION = :version WHERE TRIP_ID = :id', { version, id: tripId });
  return { tripId, version, encodedPolyline: route.encodedPolyline, trafficSnapshot: route.trafficSnapshot, nextLeg: route.nextLeg };
}

export async function monitorTripTraffic(db, actor, body, { monitor, checkRoute, buildRoute, googleKey, now = Date.now }) {
  expect(actor.role === 'driver', 'This action is unavailable to your role.', 403);
  const id = identifier(body.tripId);
  // Same trip lock as manual pickup/start/finish prevents stale automatic updates.
  const row = await first(db, `SELECT * FROM TRIPS
    WHERE TRIP_ID = :id AND DRIVER_ID = :driver FOR UPDATE`, { id, driver: actor.id });
  expect(row, 'Assigned trip not found.', 404);
  if (row.STATUS !== 'IN_PROGRESS') return { monitor: { status: 'inactive' }, refresh: true };
  if (Number(body.version) !== Number(row.CURRENT_ROUTE_VERSION)) return { monitor: { status: 'route_changed' }, refresh: true };
  if (!googleKey) return { monitor: { status: 'not_configured' } };
  if (!(row.TRIP_TYPE==='AFTERNOON'?freshPreciseLocation(body.location,now()):validDriverLocation(body.location, now()))) return { monitor: { status: 'gps_unavailable' } };

  const plan = await first(db, `SELECT TOTAL_DURATION_S, EXTRACT(EPOCH FROM (LOCALTIMESTAMP - CREATED_AT)) AS AGE_SECONDS
    FROM BUS_ROUTES WHERE TRIP_ID = :id AND VERSION = :version`, { id, version: row.CURRENT_ROUTE_VERSION });
  if (!plan || plan.TOTAL_DURATION_S==null || !Number.isFinite(Number(plan.AGE_SECONDS)) || !Number.isFinite(Number(plan.TOTAL_DURATION_S))) {
    return { monitor: { status: 'unavailable' } };
  }
  // A start, pickup, drop-off or road refresh already includes live traffic.
  // Do not pay for a separate probe until that route is five minutes old.
  if (Number(plan.AGE_SECONDS)*1000 < TRAFFIC_CHECK_INTERVAL_MS) return { monitor: { status: 'cooldown' } };
  const planReadAt = now();
  const bus = (await buses(db, row.BUS_ID))[0];
  const trip = await loadTrip(db, row, bus);
  if (!trip || !validPoint(bus.school) || !trip.route.remainingOrder.every(validPoint)) return { monitor: { status: 'unavailable' } };

  if (row.TRIP_TYPE === 'AFTERNOON' && !trip.route.remainingOrder.length) return {monitor:{status:'inactive'}};
  const permit = monitor.begin(`${id}:${String(row.STARTED_AT)}`, now(), {
    checks: Number(row.TRAFFIC_CHECK_COUNT), lastCheckAt: Number(row.TRAFFIC_LAST_CHECK_MS),
    reroutes: Number(row.TRAFFIC_REROUTE_COUNT), lastRerouteAt: Number(row.TRAFFIC_LAST_REROUTE_MS),
  });
  if (permit.status !== 'allowed') return { monitor: { status: permit.status } };
  await db.execute(`UPDATE TRIPS SET TRAFFIC_CHECK_COUNT = :count, TRAFFIC_LAST_CHECK_MS = :last WHERE TRIP_ID = :id`,
    { count: permit.run.checks, last: permit.run.lastCheckAt, id });
  const origin = { lat: body.location.lat, lng: body.location.lng };
  const usage = { checks: permit.run.checks, maxChecks: MAX_AUTOMATIC_CHECKS };
  let probe;
  try {
    probe = await checkRoute(origin, bus.school, trip.route.remainingOrder, googleKey, row.TRIP_TYPE,{usageKey:usageKeyFor(row)});
  } catch {
    return { monitor: { status: 'unavailable', ...usage } };
  }
  const elapsedCheckSeconds = Math.max(0, (now() - planReadAt) / 1000);
  const evaluation = evaluateTraffic(probe, Number(plan.TOTAL_DURATION_S), Number(plan.AGE_SECONDS) + elapsedCheckSeconds);
  const info = { ...probe, ...evaluation, ...usage, status: 'checked' };
  if (!evaluation.shouldReroute) return { monitor: info };
  if (!(row.TRIP_TYPE==='AFTERNOON'?freshPreciseLocation(body.location,now()):validDriverLocation(body.location,now())) || !monitor.reserveReroute(permit.run, now())) {
    return { monitor: { ...info, status: 'delay_detected' } };
  }
  await db.execute(`UPDATE TRIPS SET TRAFFIC_REROUTE_COUNT = :count, TRAFFIC_LAST_REROUTE_MS = :last WHERE TRIP_ID = :id`,
    { count: permit.run.reroutes, last: permit.run.lastRerouteAt, id });
  // Reuse the existing regeneration flow so only pending stops are optimized,
  // route versions and ETAs are saved, and the correct GPS origin is retained.
  let buildError = false;
  const checkedBuilder = async (...args) => {
    try { return await buildRoute(...args); }
    catch (error) { buildError = true; throw error; }
  };
  try {
    const freshRoute = await regenerateRemainingRoute(db, id, checkedBuilder, googleKey, body.location, undefined, 'TRAFFIC_DELAY');
    return { monitor: { ...info, status: trip.route.remainingOrder.length>1?'rerouted':'route_refreshed' }, freshRoute, refresh: true };
  } catch (error) {
    if (!buildError) throw error; // Database errors must roll back, not partially save a route.
    if (error instanceof RoutingBudgetError) {
      // No matrix was sent. Keep the optimized sequence and permit a single
      // ordered road refresh despite the exhausted matrix allowance.
      try {
        buildError=false;
        const freshRoute=await regenerateRemainingRoute(db,id,checkedBuilder,googleKey,body.location,undefined,'OFF_ROUTE');
        return {monitor:{...info,status:'matrix_budget'},freshRoute,refresh:true};
      } catch (fallbackError) { if (!buildError) throw fallbackError; return {monitor:{...info,status:'matrix_budget_retained'}}; }
    }
    return { monitor: { ...info, status: 'reroute_failed' } };
  }
}

export const MAX_NAVIGATION_REROUTES = 20;
export const NAVIGATION_REROUTE_COOLDOWN_MS = 20_000;

// Reserve in a committed transaction before any paid request. A network failure,
// browser reload, or server restart cannot refund or reset the reservation.
export async function reserveNavigationReroute(db, actor, body, googleKey, now = Date.now()) {
  expect(actor.role === 'driver', 'This action is unavailable to your role.', 403);
  const id = identifier(body.tripId);
  const row = await first(db, 'SELECT * FROM TRIPS WHERE TRIP_ID = :id AND DRIVER_ID = :driver FOR UPDATE',
    { id, driver: actor.id });
  expect(row, 'Assigned trip not found.', 404);
  if (row.STATUS !== 'IN_PROGRESS') return { status: 'inactive' };
  if (Number(body.version) !== Number(row.CURRENT_ROUTE_VERSION)) return { status: 'route_changed' };
  if (!googleKey) return { status: 'not_configured' };
  const location = body.location;
  if (!validDriverLocation(location, now) || location.accuracy > 45 || now - location.timestamp > 20000) {
    return { status: 'gps_unavailable' };
  }
  const count = Number(row.NAVIGATION_REROUTE_COUNT);
  const last = Number(row.NAVIGATION_LAST_REROUTE_MS);
  // Fail closed if the budget migration has not yet been run.
  if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(last)) return { status: 'unavailable' };
  if (count >= MAX_NAVIGATION_REROUTES) return { status: 'limit', count };
  if (last > 0 && now - last < NAVIGATION_REROUTE_COOLDOWN_MS) return { status: 'cooldown', count };
  const bus = (await buses(db, row.BUS_ID))[0];
  const trip = await loadTrip(db, row, bus);
  if (!trip || !validPoint(bus?.school)) return { status: 'unavailable' };
  const target = trip.route.remainingOrder[0] ?? (row.TRIP_TYPE==='AFTERNOON'?null:{ lat: bus.school.lat, lng: bus.school.lng });
  if (!validPoint(target)) return { status: 'unavailable' };
  const targetId = target.id == null ? null : String(target.id);
  if (body.targetId !== targetId) return { status: 'route_changed' };
  await db.execute('UPDATE TRIPS SET NAVIGATION_REROUTE_COUNT = :count, NAVIGATION_LAST_REROUTE_MS = :last WHERE TRIP_ID = :id',
    { count: count + 1, last: now, id });
  return { status: 'reserved', count: count + 1, target, origin: { lat: location.lat, lng: location.lng },
    version: Number(row.CURRENT_ROUTE_VERSION), id, usageKey:usageKeyFor(row) };
}

export async function navigationReservationCurrent(db, actor, reservation) {
  const row = await first(db, 'SELECT STATUS, CURRENT_ROUTE_VERSION FROM TRIPS WHERE TRIP_ID = :id AND DRIVER_ID = :driver',
    { id: reservation.id, driver: actor.id });
  return row?.STATUS === 'IN_PROGRESS' && Number(row.CURRENT_ROUTE_VERSION) === reservation.version;
}

export async function updateTrip(db, actor, body, buildRoute, googleKey) {
  const { action } = body;
  const id = identifier(body.tripId);
  if (action === 'start') {
    const assignment=await first(db,'SELECT BUS_ID FROM TRIPS WHERE TRIP_ID=:id AND DRIVER_ID=:driver',{id,driver:actor.id});
    expect(assignment,'Assigned trip not found.',404);
    const assignedBus=await first(db,'SELECT DRIVER_ID FROM BUSES WHERE BUS_ID=:bus AND IS_ACTIVE=1 FOR UPDATE',{bus:assignment.BUS_ID});
    expect(Number(assignedBus?.DRIVER_ID)===Number(actor.id),'The bus driver assignment changed.',409);
    await first(db, 'SELECT USER_ID FROM USERS WHERE USER_ID = :driver FOR UPDATE', { driver: actor.id });
    const active = await first(db, "SELECT TRIP_ID FROM TRIPS WHERE DRIVER_ID = :driver AND STATUS = 'IN_PROGRESS' FETCH FIRST 1 ROW ONLY", { driver: actor.id });
    expect(!active, 'Finish the active trip before starting another.', 409);
  }
  const row = await first(db, `SELECT STATUS, BUS_ID, TRIP_TYPE, TO_CHAR(TRIP_DATE, 'YYYY-MM-DD') AS DAY
    FROM TRIPS WHERE TRIP_ID = :id AND DRIVER_ID = :driver FOR UPDATE`, { id, driver: actor.id });
  expect(row, 'Assigned trip not found.', 404);
  if (action === 'start') {
    expect(row.STATUS === 'PLANNED' && row.DAY === ammanDay(), 'Only a planned trip scheduled for today can start.', 409);
    const pending = await first(db, "SELECT COUNT(*) AS N FROM TRIP_STOPS WHERE TRIP_ID = :id AND STATUS = 'PENDING'",{id});
    expect(Number(pending.N)>0,'No remaining student stops for this trip.',409);
    if (row.TRIP_TYPE==='AFTERNOON') expect(body.confirmBoarding===true,'Confirm the selected students are on board before leaving school.',409);
    expect(freshPreciseLocation(body.location),startLocationError,409);
    await db.execute(`UPDATE TRIPS SET STATUS = 'IN_PROGRESS', STARTED_AT = LOCALTIMESTAMP,
      TRAFFIC_CHECK_COUNT = 0, TRAFFIC_LAST_CHECK_MS = 0, TRAFFIC_REROUTE_COUNT = 0, TRAFFIC_LAST_REROUTE_MS = 0,
      NAVIGATION_REROUTE_COUNT = 0, NAVIGATION_LAST_REROUTE_MS = 0
      WHERE TRIP_ID = :id`, { id });
    return regenerateRemainingRoute(db, id, buildRoute, googleKey, body.location, undefined, 'OFF_ROUTE', false, row.TRIP_TYPE==='AFTERNOON', true);
  } else if (action === 'pickup' || action === 'dropoff') {
    const afternoon = row.TRIP_TYPE==='AFTERNOON';
    expect(action === (afternoon?'dropoff':'pickup'),'This stop action is not valid for this trip type.',409);
    const completed = afternoon?'DROPPED':'PICKED_UP';
    expect(row.STATUS === 'IN_PROGRESS', 'Start the trip first.', 409);
    const student = identifier(body.studentId);
    const stop = await first(db, 'SELECT STATUS FROM TRIP_STOPS WHERE TRIP_ID = :id AND STUDENT_ID = :student', { id, student });
    const waiting=afternoon?['PENDING','PICKED_UP']:['PENDING'];
    expect(stop && [...waiting,completed].includes(stop.STATUS), 'Stop is unavailable.', 409);
    if (stop.STATUS === completed) return; // Avoid duplicate API charges on retries.
    await db.execute(`UPDATE TRIP_STOPS SET STATUS = :completed, ACTUAL_TIME = LOCALTIMESTAMP
      WHERE TRIP_ID = :id AND STUDENT_ID = :student AND STATUS IN ${afternoon?"('PENDING','PICKED_UP')":"('PENDING')"}`, { id, student, completed });
    return regenerateRemainingRoute(db, id, buildRoute, googleKey, body.location, student);
  } else if (action === 'reroute') {
    expect(row.STATUS === 'IN_PROGRESS', 'Start the trip before regenerating its route.', 409);
    return regenerateRemainingRoute(db, id, buildRoute, googleKey, body.location);
  } else if (action === 'finish') {
    // Safe retry if the first Finish response was lost. No second history or audit entry.
    if(row.STATUS==='COMPLETED')return {alreadyCompleted:true};
    expect(row.STATUS === 'IN_PROGRESS', 'Only an active trip can finish.', 409);
    let unconfirmedDropoffs=0;
    if (row.TRIP_TYPE==='AFTERNOON') {
      const pending=await first(db,"SELECT COUNT(*) AS N FROM TRIP_STOPS WHERE TRIP_ID=:id AND STATUS NOT IN ('DROPPED','ABSENT')",{id});
      unconfirmedDropoffs=Number(pending.N);
      expect(unconfirmedDropoffs===0||body.confirmEarlyFinish===true,'Some home drop-offs are still unconfirmed. Confirm that you want to finish early.',409);
      // Keep pending/onboard stops intact: ending a run is not a home handover.
      // A completed afternoon run with pending stops is shown as unconfirmed.
      await db.execute("UPDATE TRIP_STOPS SET ETA_OFFSET_SECONDS=NULL WHERE TRIP_ID=:id AND STATUS NOT IN ('DROPPED','ABSENT')",{id});
    } else {
      await db.execute("UPDATE TRIP_STOPS SET STATUS = CASE STATUS WHEN 'PICKED_UP' THEN 'DROPPED' ELSE 'ABSENT' END WHERE TRIP_ID = :id AND STATUS IN ('PENDING', 'PICKED_UP')", { id });
    }
    await db.execute("UPDATE BUS_ROUTES SET STATUS = 'COMPLETED' WHERE TRIP_ID = :id AND STATUS = 'ACTIVE'", { id });
    await db.execute("UPDATE TRIPS SET STATUS = 'COMPLETED', FINISHED_AT = LOCALTIMESTAMP WHERE TRIP_ID = :id", { id });
    await archiveParentHistory(db,id);
    await db.execute('DELETE FROM FLEET_LIVE_POSITIONS WHERE TRIP_ID = :id', { id });
    return {unconfirmedDropoffs};
  } else if (action === 'reset') {
    expect(row.TRIP_TYPE!=='AFTERNOON','Ask the administrator to plan the next afternoon trip. Completed drop-offs are retained.',409);
    expect(row.STATUS === 'COMPLETED' || row.STATUS === 'CANCELLED', 'Finish the current trip before starting a new one.', 409);
    const today = ammanDay();
    const duplicate = await first(db, `SELECT TRIP_ID FROM TRIPS
      WHERE BUS_ID = :bus AND TRIP_TYPE = :type AND TRIP_DATE = TO_DATE(:today, 'YYYY-MM-DD') AND TRIP_ID <> :id AND STATUS IN ('PLANNED','IN_PROGRESS')`,
      { bus: row.BUS_ID, type: row.TRIP_TYPE, today, id });
    expect(!duplicate, 'A trip of this type already exists for this bus today. Ask the administrator to use that trip.', 409);
    await db.execute('DELETE FROM FLEET_LIVE_POSITIONS WHERE TRIP_ID = :id', { id });
    await archiveParentHistory(db,id);
    await db.execute("UPDATE TRIP_STOPS SET STATUS = 'PENDING', ACTUAL_TIME = NULL, APPROACHED_AT = NULL WHERE TRIP_ID = :id", { id });
    for (const a of await absencesForDay(db,today,row.BUS_ID)) await db.execute("UPDATE TRIP_STOPS SET STATUS='ABSENT',ETA_OFFSET_SECONDS=NULL WHERE TRIP_ID=:id AND STUDENT_ID=:student",{id,student:Number(a.id)});
    await db.execute("UPDATE BUS_ROUTES SET STATUS = CASE WHEN VERSION = (SELECT CURRENT_ROUTE_VERSION FROM TRIPS WHERE TRIP_ID = :id) THEN 'ACTIVE' ELSE 'REPLACED' END WHERE TRIP_ID = :id", { id });
    await db.execute(`UPDATE TRIPS SET STATUS = 'PLANNED', TRIP_DATE = TO_DATE(:today, 'YYYY-MM-DD'),
      STARTED_AT = NULL, FINISHED_AT = NULL, TRAFFIC_CHECK_COUNT = 0, TRAFFIC_LAST_CHECK_MS = 0,
      TRAFFIC_REROUTE_COUNT = 0, TRAFFIC_LAST_REROUTE_MS = 0,
      NAVIGATION_REROUTE_COUNT = 0, NAVIGATION_LAST_REROUTE_MS = 0 WHERE TRIP_ID = :id`, { today, id });
    return regenerateRemainingRoute(db, id, buildRoute, googleKey);
  } else expect(false, 'Unknown trip action.');
}

export async function readAdminTrip(db, id) {
  const row = await first(db, `SELECT t.TRIP_ID, t.BUS_ID, t.STATUS, t.TRIP_TYPE, TO_CHAR(t.TRIP_DATE, 'YYYY-MM-DD') AS DAY,
    t.BASELINE_DISTANCE_M, t.BASELINE_DURATION_S, r.TOTAL_DISTANCE_M, r.TOTAL_DURATION_S, r.MATRIX_SOURCE, t.CURRENT_ROUTE_VERSION
    FROM TRIPS t LEFT JOIN BUS_ROUTES r ON r.TRIP_ID = t.TRIP_ID AND r.VERSION = t.CURRENT_ROUTE_VERSION WHERE t.TRIP_ID = :id`, { id });
  expect(row, 'Trip not found.', 404);
  const stops = await db.rows(`SELECT x.STUDENT_ID, x.STATUS, s.NAME, x.ADDRESS, x.STOP_ORDER
    FROM TRIP_STOPS x JOIN STUDENTS s ON s.STUDENT_ID = x.STUDENT_ID WHERE x.TRIP_ID = :id ORDER BY x.STOP_ORDER`, { id });
  return { id: String(id), bus: String(row.BUS_ID), date: row.DAY, status: row.STATUS, type: row.TRIP_TYPE,
    version: Number(row.CURRENT_ROUTE_VERSION), source: row.MATRIX_SOURCE, remainingKm: row.TOTAL_DISTANCE_M == null ? null : km(row.TOTAL_DISTANCE_M),
    remainingMinutes: row.TOTAL_DURATION_S == null ? null : minutes(row.TOTAL_DURATION_S),
    stops: stops.map(stop => ({ id: String(stop.STUDENT_ID), name: stop.NAME, area: stop.ADDRESS, status: stop.STATUS })) };
}

export async function cancelAdminTrip(db, id) {
  const trip = await first(db, 'SELECT STATUS, STARTED_AT FROM TRIPS WHERE TRIP_ID = :id FOR UPDATE', { id });
  expect(trip, 'Trip not found.', 404);
  expect(trip.STATUS === 'PLANNED' && !trip.STARTED_AT, 'Only unstarted planned routes can be deleted. Trip history is retained.', 409);
  await db.execute("UPDATE TRIPS SET STATUS = 'CANCELLED' WHERE TRIP_ID = :id", { id });
  await db.execute("UPDATE BUS_ROUTES SET STATUS = 'REPLACED' WHERE TRIP_ID = :id AND STATUS = 'ACTIVE'", { id });
}
