import assert from 'node:assert/strict';
import { buildRoute, checkOrderedRouteTraffic, refreshNavigationLeg } from '../backend/routing.js';
import { routeTrafficSegments, trafficColors } from '../frontend/src/trafficPolyline.js';

const points = [0, 1, 2, 3, 4, 5];
const intervals = [
  { endPolylinePointIndex: 2, speed: 'NORMAL' },
  { startPolylinePointIndex: 2, endPolylinePointIndex: 3, speed: 'SLOW' },
  { startPolylinePointIndex: 3, endPolylinePointIndex: 5, speed: 'TRAFFIC_JAM' },
];
assert.deepEqual(routeTrafficSegments(points, intervals), [
  { speed: 'NORMAL', color: trafficColors.NORMAL, path: [0, 1, 2] },
  { speed: 'SLOW', color: trafficColors.SLOW, path: [2, 3] },
  { speed: 'TRAFFIC_JAM', color: trafficColors.TRAFFIC_JAM, path: [3, 4, 5] },
]);
assert.deepEqual(routeTrafficSegments(points, [{ startPolylinePointIndex: 2, endPolylinePointIndex: 3, speed: 'SLOW' }]).map(s => s.speed), ['UNKNOWN', 'SLOW', 'UNKNOWN']);
assert.deepEqual(routeTrafficSegments(points, [{ startPolylinePointIndex: -1, endPolylinePointIndex: 9, speed: 'NORMAL' }]), []);
assert.deepEqual(routeTrafficSegments(points, undefined), []);
assert.deepEqual(routeTrafficSegments(points, [{ endPolylinePointIndex: 5, speed: 'SPEED_UNSPECIFIED' }]), []);

const originalFetch = globalThis.fetch;
let requests = [];
let withTraffic = true;
globalThis.fetch = async (url, options) => {
  const body = JSON.parse(options.body);
  requests.push({ url, body, fields: options.headers['X-Goog-FieldMask'] });
  if (url.endsWith('distanceMatrix/v2:computeRouteMatrix')) {
    assert.equal(body.routingPreference, 'TRAFFIC_AWARE_OPTIMAL');
    return Response.json(body.origins.flatMap((_, i) => body.destinations.map((_, j) => ({
      originIndex: i, destinationIndex: j, condition: 'ROUTE_EXISTS', distanceMeters: 1000, duration: '120s',
    }))));
  }
  assert.ok(url.endsWith('directions/v2:computeRoutes'));
  if (!body.extraComputations) {
    assert.equal(body.routingPreference, 'TRAFFIC_AWARE_OPTIMAL');
    assert.equal(options.headers['X-Goog-FieldMask'], 'routes.duration,routes.staticDuration,routes.distanceMeters');
    return Response.json({ routes: [{ duration: '900s', staticDuration: '600.5s', distanceMeters: 1234 }] });
  }
  assert.deepEqual(body.extraComputations, ['TRAFFIC_ON_POLYLINE']);
  assert.equal(body.travelMode, 'DRIVE');
  assert.equal(body.routingPreference, 'TRAFFIC_AWARE');
  assert.equal(body.polylineQuality, 'HIGH_QUALITY');
  if (body.intermediates) assert.ok(options.headers['X-Goog-FieldMask'].includes('routes.travelAdvisory.speedReadingIntervals'));
  assert.ok(options.headers['X-Goog-FieldMask'].includes('routes.legs.polyline.encodedPolyline'));
  assert.ok(options.headers['X-Goog-FieldMask'].includes('routes.legs.travelAdvisory.speedReadingIntervals'));
  assert.ok(options.headers['X-Goog-FieldMask'].includes('routes.legs.duration'));
  assert.ok(options.headers['X-Goog-FieldMask'].includes('routes.legs.distanceMeters'));
  return Response.json({ routes: [{ polyline: { encodedPolyline: 'mock-polyline' },
    legs: [{ polyline: { encodedPolyline: 'first-leg' }, duration: '240.5s', distanceMeters: 1700,
      steps: [{ distanceMeters: 1700, navigationInstruction: { maneuver: 'TURN_RIGHT', instructions: 'Turn right onto Test Road' } }],
      ...(withTraffic ? { travelAdvisory: { speedReadingIntervals: intervals } } : {}) }],
    ...(withTraffic ? { travelAdvisory: { speedReadingIntervals: intervals } } : {}) }] });
};
try {
  const school = { lat: 31.94, lng: 35.89 };
  const stop = { id: '1', lat: 31.95, lng: 35.9 };
  const route = await buildRoute(school, school, [stop], 'mock-key');
  assert.equal(requests.length, 2, 'one matrix and one route request, no additional call for colors');
  assert.equal(route.encodedPolyline, 'mock-polyline');
  assert.deepEqual(route.trafficSnapshot.intervals, intervals);
  assert.equal(route.nextLeg.targetId, '1');
  assert.equal(route.nextLeg.encodedPolyline, 'first-leg');
  assert.equal(route.nextLeg.durationSeconds, 240.5);
  assert.equal(route.nextLeg.distanceMeters, 1700);
  assert.deepEqual(route.nextLeg.steps, [{ distanceMeters: 1700, maneuver: 'TURN_RIGHT', instructions: 'Turn right onto Test Road' }]);
  assert.ok(requests[1].fields.includes('routes.legs.steps.navigationInstruction'));
  assert.ok(requests[1].fields.includes('routes.legs.steps.distanceMeters'));
  requests = [];
  const refreshed = await refreshNavigationLeg(school, stop, 'mock-key');
  assert.equal(requests.length, 1, 'wrong turn consumes exactly one request, no matrix');
  assert.equal(requests[0].body.intermediates, undefined);
  assert.equal(refreshed.targetId, '1');
  assert.deepEqual(refreshed.steps, route.nextLeg.steps);
  assert.equal(route.nextLeg.calculatedAt, route.trafficSnapshot.calculatedAt);
  assert.deepEqual(route.nextLeg.trafficSnapshot, route.trafficSnapshot);
  assert.ok(Number.isFinite(Date.parse(route.trafficSnapshot.calculatedAt)));
  withTraffic = false;
  requests = [];
  const noTraffic = await buildRoute(school, school, [stop], 'mock-key');
  assert.equal(requests.length, 2);
  assert.equal(noTraffic.encodedPolyline, 'mock-polyline');
  assert.equal(noTraffic.trafficSnapshot, undefined);
  assert.equal(noTraffic.nextLeg.encodedPolyline, 'first-leg');
  assert.equal(noTraffic.nextLeg.durationSeconds, 240.5);
  assert.equal(noTraffic.nextLeg.trafficSnapshot, undefined);
  requests = [];
  const schoolOnly = await buildRoute(stop, school, [], 'mock-key');
  assert.equal(requests.length, 2);
  assert.equal(schoolOnly.nextLeg.targetId, null);
  requests = [];
  const offline = await buildRoute(school, school, [stop]);
  assert.equal(requests.length, 0);
  assert.equal(offline.trafficSnapshot, undefined);
  assert.equal(offline.nextLeg, undefined);
  const probe = await checkOrderedRouteTraffic(school, school, [stop], 'mock-key');
  assert.equal(requests.length, 1, 'traffic check uses one route request, no matrix or colored polyline');
  assert.equal(probe.durationSeconds, 900);
  assert.equal(probe.staticSeconds, 600.5);
  assert.equal(probe.distanceMeters, 1234);
} finally {
  globalThis.fetch = originalFetch;
}
console.log('PASS: traffic field mask, existing request count, complete/partial/invalid intervals, shared endpoints and missing-data fallback.');
