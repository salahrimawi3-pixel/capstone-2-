import { usageEstimate, matrixSettings } from './routingBudget.js';
import { markApproaching } from './parentServices.js';
import { expect, first, identifier } from './records.js';
import { ammanDay, validDriverLocation } from './trips.js';

export const LOCATION_INTERVAL_MS = 15_000;
export const LIVE_MAX_AGE_MS = 45_000;
export const STALE_MAX_AGE_MS = 300_000;

// Do not accept client-supplied driver IDs, bus IDs, or route data.
export async function recordFleetLocation(db, actor, body, now = Date.now) {
  expect(actor.role === 'driver', 'This action is unavailable to your role.', 403);
  const id = identifier(body.tripId);
  const trip = await first(db, 'SELECT STATUS FROM TRIPS WHERE TRIP_ID = :id AND DRIVER_ID = :driver FOR UPDATE',
    { id, driver: actor.id });
  expect(trip, 'Assigned trip not found.', 404);
  if (trip.STATUS !== 'IN_PROGRESS') return { status: 'inactive' };
  const location = body.location;
  const current = now();
  if (!validDriverLocation(location, current) || location.accuracy > 100 ||
      current - location.timestamp > 30_000 || location.timestamp > current + 5_000) {
    return { status: 'gps_unavailable' };
  }
  const previous = await first(db, 'SELECT FIX_MS, RECEIVED_MS FROM FLEET_LIVE_POSITIONS WHERE TRIP_ID = :id', { id });
  if (previous && (location.timestamp <= Number(previous.FIX_MS) ||
      current - Number(previous.RECEIVED_MS) < LOCATION_INTERVAL_MS - 1000)) return { status: 'throttled' };
  await db.execute(`INSERT INTO FLEET_LIVE_POSITIONS (TRIP_ID, LATITUDE, LONGITUDE, ACCURACY_M, FIX_MS, RECEIVED_MS)
    VALUES (:id, :lat, :lng, :accuracy, :fix, :received)
    ON CONFLICT (TRIP_ID) DO UPDATE SET LATITUDE = EXCLUDED.LATITUDE, LONGITUDE = EXCLUDED.LONGITUDE,
    ACCURACY_M = EXCLUDED.ACCURACY_M, FIX_MS = EXCLUDED.FIX_MS, RECEIVED_MS = EXCLUDED.RECEIVED_MS`,
  { id, lat: location.lat, lng: location.lng, accuracy: location.accuracy, fix: Math.round(location.timestamp), received: current });
  await markApproaching(db,id,location);
  return { status: 'accepted' };
}

export function fleetEntry(row, now) {
  const active = row.TRIP_ID != null;
  const fix = Number(row.FIX_MS);
  const received = Number(row.RECEIVED_MS);
  const ageMs = Math.max(0, now - fix, now - received);
  const valid = active && row.FIX_MS != null && row.RECEIVED_MS != null && Number.isFinite(ageMs) &&
    Number.isFinite(row.LATITUDE) && Number.isFinite(row.LONGITUDE) && ageMs <= STALE_MAX_AGE_MS;
  const tracking = !active ? 'idle' : !valid ? 'unavailable' : ageMs <= LIVE_MAX_AGE_MS ? 'live' : 'stale';
  return { id: String(row.BUS_ID), plate: row.PLATE_NUMBER, driver: row.DRIVER_NAME ?? '',
    school: row.SCHOOL_NAME, type: row.TRIP_TYPE, tripId: active ? String(row.TRIP_ID) : null, tracking,
    picked: Number(row.PICKED ?? 0), pending: Number(row.PENDING ?? 0), total: Number(row.TOTAL ?? 0),
    location: valid ? { lat: row.LATITUDE, lng: row.LONGITUDE, accuracy: Number(row.ACCURACY_M), ageMs, timestamp: fix } : null };
}

export async function adminFleet(db, actor, now = Date.now()) {
  expect(actor.role === 'admin', 'This action is unavailable to your role.', 403);
  // All active registered buses, including those without current GPS.
  const rows = await db.rows(`SELECT b.BUS_ID, b.PLATE_NUMBER, s.NAME AS SCHOOL_NAME, u.NAME AS DRIVER_NAME,
    t.TRIP_ID, t.TRIP_TYPE, p.LATITUDE, p.LONGITUDE, p.ACCURACY_M, p.FIX_MS, p.RECEIVED_MS,
    (SELECT COUNT(*) FROM TRIP_STOPS x WHERE x.TRIP_ID = t.TRIP_ID AND (x.STATUS='DROPPED' OR (t.TRIP_TYPE<>'AFTERNOON' AND x.STATUS='PICKED_UP'))) AS PICKED,
    (SELECT COUNT(*) FROM TRIP_STOPS x WHERE x.TRIP_ID = t.TRIP_ID AND (x.STATUS='PENDING' OR (t.TRIP_TYPE='AFTERNOON' AND x.STATUS='PICKED_UP'))) AS PENDING,
    (SELECT COUNT(*) FROM TRIP_STOPS x WHERE x.TRIP_ID = t.TRIP_ID) AS TOTAL
    FROM BUSES b JOIN SCHOOLS s ON s.SCHOOL_ID = b.SCHOOL_ID
    LEFT JOIN TRIPS t ON t.TRIP_ID = (SELECT MAX(a.TRIP_ID) FROM TRIPS a WHERE a.BUS_ID = b.BUS_ID AND a.STATUS = 'IN_PROGRESS')
    LEFT JOIN USERS u ON u.USER_ID = COALESCE(t.DRIVER_ID, b.DRIVER_ID)
    LEFT JOIN FLEET_LIVE_POSITIONS p ON p.TRIP_ID = t.TRIP_ID
    WHERE b.IS_ACTIVE = 1 ORDER BY b.BUS_ID`);
  // Expired rows are hidden, and finish/reset removes the location completely.
  return { generatedAt: now, buses: rows.map(row => fleetEntry(row, now)) };
}

const numeric = value => value == null ? null : Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
export function analyticsTrip(row) {
  // Compare only the last administrator-saved FULL plan with its corresponding
  // manual baseline. Never compare a partially completed remaining route.
  const manualMeters = numeric(row.BASELINE_DISTANCE_M);
  const manualSeconds = numeric(row.BASELINE_DURATION_S);
  const optimizedMeters = numeric(row.OPTIMIZED_METERS);
  const optimizedSeconds = numeric(row.OPTIMIZED_SECONDS);
  const comparable = row.PLAN_KEY != null && [manualMeters, manualSeconds, optimizedMeters, optimizedSeconds].every(v => v != null);
  return { id: String(row.TRIP_ID), bus: String(row.BUS_ID), plate: row.PLATE_NUMBER, date: row.DAY,
    status: row.STATUS, type: row.TRIP_TYPE, algorithm: row.ALGORITHM ?? '', source: row.MATRIX_SOURCE ?? '',
    stops: Number(row.STOPS ?? 0), picked: Number(row.PICKED ?? 0), unconfirmedDropoffs:Number(row.UNCONFIRMED_DROPOFFS??0), comparable,
    manualMeters: comparable ? manualMeters : null, manualSeconds: comparable ? manualSeconds : null,
    optimizedMeters: comparable ? optimizedMeters : null, optimizedSeconds: comparable ? optimizedSeconds : null,
    actualSeconds: row.STATUS === 'COMPLETED' ? numeric(row.ACTUAL_SECONDS) : null,
    trafficChecks: Number(row.TRAFFIC_CHECK_COUNT ?? 0), trafficReroutes: Number(row.TRAFFIC_REROUTE_COUNT ?? 0),
    navigationRequests: Number(row.NAVIGATION_REROUTE_COUNT ?? 0), routingUsage:usageEstimate(row) };
}

export async function adminAnalytics(db, actor, query = {}, budget = matrixSettings()) {
  expect(actor.role === 'admin', 'This action is unavailable to your role.', 403);
  const days = Number(query.days ?? 30);
  expect([7, 30, 90].includes(days), 'Choose 7, 30 or 90 days.');
  const bus = query.bus ? identifier(query.bus) : null;
  const today = ammanDay();
  const from = new Date(Date.parse(today + 'T00:00:00Z') - (days - 1) * 86400000).toISOString().slice(0, 10);
  const rows = await db.rows(`SELECT t.TRIP_ID, t.BUS_ID, b.PLATE_NUMBER, TO_CHAR(t.TRIP_DATE, 'YYYY-MM-DD') AS DAY,
    t.STATUS, t.TRIP_TYPE, t.BASELINE_DISTANCE_M, t.BASELINE_DURATION_S, r.PLAN_KEY, r.ALGORITHM, r.MATRIX_SOURCE,
    r.TOTAL_DISTANCE_M AS OPTIMIZED_METERS, r.TOTAL_DURATION_S AS OPTIMIZED_SECONDS,
    EXTRACT(EPOCH FROM (t.FINISHED_AT - t.STARTED_AT)) AS ACTUAL_SECONDS,
    t.TRAFFIC_CHECK_COUNT, t.TRAFFIC_REROUTE_COUNT, t.NAVIGATION_REROUTE_COUNT,
    usage.MATRIX_ELEMENTS, usage.MATRIX_LIMIT, usage.ROUTE_PRO, usage.ROUTE_ENTERPRISE,
    (SELECT COUNT(*) FROM TRIP_STOPS x WHERE x.TRIP_ID = t.TRIP_ID) AS STOPS,
    (SELECT COUNT(*) FROM TRIP_STOPS x WHERE x.TRIP_ID = t.TRIP_ID AND (x.STATUS='DROPPED' OR (t.TRIP_TYPE<>'AFTERNOON' AND x.STATUS='PICKED_UP'))) AS PICKED,
    (SELECT COUNT(*) FROM TRIP_STOPS x WHERE x.TRIP_ID=t.TRIP_ID AND t.TRIP_TYPE='AFTERNOON' AND t.STATUS='COMPLETED' AND x.STATUS IN ('PENDING','PICKED_UP')) AS UNCONFIRMED_DROPOFFS
    FROM TRIPS t JOIN BUSES b ON b.BUS_ID = t.BUS_ID
    LEFT JOIN ROUTING_USAGE usage ON usage.SCOPE=COALESCE(t.ROUTING_USAGE_KEY,'trip:' || CAST(t.TRIP_ID AS TEXT))
    LEFT JOIN BUS_ROUTES r ON r.ROUTE_ID = (SELECT MAX(a.ROUTE_ID) FROM BUS_ROUTES a
      WHERE a.TRIP_ID = t.TRIP_ID AND a.PLAN_KEY IS NOT NULL AND a.REASON IN ('INITIAL','ADMIN'))
    WHERE t.TRIP_DATE >= TO_DATE(:from, 'YYYY-MM-DD') AND t.TRIP_DATE <= TO_DATE(:today, 'YYYY-MM-DD')
    AND t.STATUS <> 'CANCELLED' AND (:bus::integer IS NULL OR t.BUS_ID = :bus)
    ORDER BY t.TRIP_DATE DESC, t.TRIP_ID DESC`, { from, today, bus });
  const dayUsage=(await db.rows('SELECT MATRIX_ELEMENTS FROM ROUTING_USAGE WHERE SCOPE=:scope',{scope:'day:'+today}))[0];
  return { from, to: today, trips: rows.map(analyticsTrip), dailyMatrix:{used:Number(dayUsage?.MATRIX_ELEMENTS??0),limit:budget.daily} };
}
