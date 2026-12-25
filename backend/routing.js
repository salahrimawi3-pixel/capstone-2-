import { optimizePickupOrder } from './routeOptimization.js';

const googleBase = 'https://routes.googleapis.com/';
const waypoint = ({ lat, lng }) => ({ location: { latLng: { latitude: lat, longitude: lng } } });

async function google(method, body, fields, key) {
const endpoint = method === 'computeRouteMatrix'
  ? 'distanceMatrix/v2:'
  : 'directions/v2:';

const response = await fetch(googleBase + endpoint + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': fields },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error('Google Routes request failed with HTTP ' + response.status);
  return response.json();
}

function estimate(from, to) {
  const rad = Math.PI / 180;
  const h = Math.sin((to.lat - from.lat) * rad / 2) ** 2 +
    Math.cos(from.lat * rad) * Math.cos(to.lat * rad) * Math.sin((to.lng - from.lng) * rad / 2) ** 2;
  const km = 12742 * Math.asin(Math.sqrt(Math.min(1, h))) * 1.35;
  return { km, minutes: km * 60 / 30 };
}

async function getMatrix(points, key) {
  if (!key) return points.map(from => points.map(to => estimate(from, to)));
  const matrix = points.map(() => Array(points.length));
  const waypoints = points.map(point => ({ waypoint: waypoint(point) }));
  // At most 100 origin-destination pairs per request.
  for (let origin = 0; origin < points.length; origin += 10) {
    for (let destination = 0; destination < points.length; destination += 10) {
      const origins = waypoints.slice(origin, origin + 10);
      const destinations = waypoints.slice(destination, destination + 10);
      const cells = await google('computeRouteMatrix', {
        origins, destinations, travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE_OPTIMAL',
      }, 'originIndex,destinationIndex,status,condition,distanceMeters,duration', key);
      for (const cell of cells) {
        const i = origin + (cell.originIndex ?? 0);
        const j = destination + (cell.destinationIndex ?? 0);
        if (i === j) matrix[i][j] = { km: 0, minutes: 0 };
        else if (cell.condition === 'ROUTE_EXISTS' && !cell.status?.code) {
          const seconds = Number(cell.duration?.replace(/s$/, ''));
          if (Number.isFinite(seconds)) matrix[i][j] = { km: (cell.distanceMeters ?? 0) / 1000, minutes: seconds / 60 };
        }
      }
    }
  }
  for (const [i, row] of matrix.entries()) {
    for (let j = 0; j < points.length; j++) {
      if (i === j) row[j] = { km: 0, minutes: 0 };
      if (!row[j]) throw new Error('Google Routes could not connect all selected stops.');
    }
  }
  return matrix;
}

const navigationStepFields = 'routes.legs.steps.distanceMeters,routes.legs.steps.navigationInstruction';
const legFields = 'routes.legs.polyline.encodedPolyline,routes.legs.travelAdvisory.speedReadingIntervals,routes.legs.duration,routes.legs.distanceMeters,' + navigationStepFields;

function navigationLeg(leg, targetId, calculatedAt = new Date().toISOString()) {
  if (!leg?.polyline?.encodedPolyline) return undefined;
  const intervals = leg.travelAdvisory?.speedReadingIntervals;
  const duration = typeof leg.duration === 'string' && /^\d+(\.\d+)?s$/.test(leg.duration)
    ? Number(leg.duration.slice(0, -1)) : null;
  return {
    targetId: targetId == null ? null : String(targetId),
    encodedPolyline: leg.polyline.encodedPolyline,
    durationSeconds: Number.isFinite(duration) ? duration : null,
    distanceMeters: Number.isFinite(leg.distanceMeters) && leg.distanceMeters >= 0 ? leg.distanceMeters : null,
    calculatedAt,
    trafficSnapshot: Array.isArray(intervals) && intervals.length ? { intervals, calculatedAt } : undefined,
    steps: Array.isArray(leg.steps) ? leg.steps.map(step => ({
      distanceMeters: Number.isFinite(step.distanceMeters) && step.distanceMeters >= 0 ? step.distanceMeters : null,
      maneuver: step.navigationInstruction?.maneuver ?? null,
      instructions: step.navigationInstruction?.instructions ?? null,
    })) : [],
  };
}

// Wrong-turn assistance: ONE traffic-aware route for the next stop only.
// No matrix, pickup reordering, or full-trip recalculation.
export async function refreshNavigationLeg(origin, target, key) {
  if (!key) throw new Error('Google Routes is not configured.');
  const data = await google('computeRoutes', {
    origin: waypoint(origin), destination: waypoint(target),
    travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE',
    extraComputations: ['TRAFFIC_ON_POLYLINE'], polylineQuality: 'HIGH_QUALITY',
  }, legFields, key);
  const leg = navigationLeg(data.routes?.[0]?.legs?.[0], target.id);
  if (!leg) throw new Error('Next-stop road route unavailable.');
  return leg;
}

export async function buildRoute(depot, school, stops, key, tripType = 'MORNING') {
  const afternoon = tripType === 'AFTERNOON';
  const points = [depot, ...stops, ...(afternoon ? [] : [school])];
  const matrix = await getMatrix(points, afternoon && !stops.length ? null : key);
  // An imaginary zero-cost terminal makes every possible last home eligible.
  // It is never sent to Google or drawn on the map.
  if (afternoon) {
    const zero = {km:0, minutes:0};
    for (const row of matrix) row.push(zero);
    matrix.push(Array(points.length+1).fill(zero));
  }
  const end = points.length - 1;
  const manualOrder = stops.map((_, i) => i + 1);
  const { order, method, evaluated } = optimizePickupOrder(matrix);
  function summarize(indices) {
    const sequence = [0, ...indices, ...(afternoon ? [] : [end])];
    let km = 0;
    let minutes = 0;
    const arrivalMinutes = sequence.slice(1).map((point, i) => {
      const leg = matrix[sequence[i]][point];
      km += leg.km;
      minutes += leg.minutes;
      return minutes;
    });
    return { order: indices.map(i => points[i]), path: sequence.map(i => points[i]), km, minutes, arrivalMinutes, segments: [], fuel: km * 0.28 };
  }
  const optimized = summarize(order);
  const manual = summarize(manualOrder);
  const source = key ? 'Google Routes · traffic-aware estimates' : 'Haversine · estimated travel times';
  const solver = method === 'exact' ? `Exact search (${evaluated} orders checked)` : 'Nearest Neighbor + 2-opt';
  const route = { order: optimized.order, path: optimized.path, optimized, manual, endsAtSchool: !afternoon, tripType,
    optimization: { method, evaluated }, matrixSource: `${source} · ${solver}` };
  if (key && (!afternoon || stops.length)) {
    const data = await google('computeRoutes', {
      origin: waypoint(depot), destination: waypoint(afternoon ? route.order.at(-1) : school), intermediates: (afternoon ? route.order.slice(0,-1) : route.order).map(waypoint),
      travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE',
      extraComputations: ['TRAFFIC_ON_POLYLINE'],
      polylineQuality: 'HIGH_QUALITY',
    }, 'routes.polyline.encodedPolyline,routes.travelAdvisory.speedReadingIntervals,routes.legs.polyline.encodedPolyline,routes.legs.travelAdvisory.speedReadingIntervals,routes.legs.duration,routes.legs.distanceMeters,' + navigationStepFields, key);
    const selected = data.routes?.[0];
    route.encodedPolyline = selected?.polyline?.encodedPolyline;
    const calculatedAt = new Date().toISOString();
    const intervals = selected?.travelAdvisory?.speedReadingIntervals;
    if (route.encodedPolyline && Array.isArray(intervals) && intervals.length) {
      // Return traffic with this exact polyline, for the current display only.
      route.trafficSnapshot = { intervals, calculatedAt };
    }
    // The first leg is from the calculated origin to the next pickup (or school).
    // Request it within the existing traffic-aware route call, not a separate call.
    route.nextLeg = navigationLeg(selected?.legs?.[0], route.order[0]?.id, calculatedAt);
  }
  return route;
}

// A lightweight traffic check for the CURRENT pickup order only. No matrix,
// polyline or Enterprise traffic-on-polyline computation is requested here.
export async function checkOrderedRouteTraffic(origin, school, stops, key, tripType = 'MORNING') {
  const afternoon = tripType === 'AFTERNOON';
  if (afternoon && !stops.length) throw new Error('All drop-offs completed.');
  if (!key) throw new Error('Google Routes is not configured.');
  const data = await google('computeRoutes', {
    origin: waypoint(origin), destination: waypoint(afternoon ? stops.at(-1) : school), intermediates: (afternoon ? stops.slice(0,-1) : stops).map(waypoint),
    travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE_OPTIMAL',
  }, 'routes.duration,routes.staticDuration,routes.distanceMeters', key);
  const route = data.routes?.[0];
  const seconds = value => typeof value === 'string' && /^\d+(\.\d+)?s$/.test(value) ? Number(value.slice(0, -1)) : NaN;
  const durationSeconds = seconds(route?.duration);
  const staticSeconds = seconds(route?.staticDuration);
  if (!Number.isFinite(durationSeconds) || !Number.isFinite(staticSeconds)) throw new Error('Traffic estimate was unavailable.');
  return { durationSeconds, staticSeconds, distanceMeters: route?.distanceMeters ?? null, checkedAt: new Date().toISOString() };
}
