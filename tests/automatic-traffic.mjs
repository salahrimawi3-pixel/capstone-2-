import assert from 'node:assert/strict';
import { optimizePickupOrder, EXACT_PICKUP_LIMIT } from '../backend/routeOptimization.js';
import { createTrafficMonitor, evaluateTraffic, TRAFFIC_CHECK_INTERVAL_MS, MAX_AUTOMATIC_CHECKS,
  AUTOMATIC_REROUTE_COOLDOWN_MS, MAX_AUTOMATIC_REROUTES } from '../backend/trafficMonitor.js';

// Independent reference implementation generates permutations and sums complete paths.
const permutations = items => !items.length ? [[]] : items.flatMap((item, i) =>
  permutations(items.filter((_, j) => j !== i)).map(tail => [item, ...tail]));
function matrixFor(n, seed) {
  return Array.from({ length: n + 2 }, (_, i) => Array.from({ length: n + 2 }, (_, j) => ({
    minutes: i === j ? 0 : 1 + ((i * 71 + j * 19 + i * j * 31 + seed * (i + j * 3 + 1)) % 61),
  })));
}
function score(matrix, order) {
  const path = [0, ...order, matrix.length - 1];
  return path.slice(1).reduce((total, stop, i) => total + matrix[path[i]][stop].minutes, 0);
}
for (let n = 0; n <= 7; n++) {
  for (let seed = 0; seed < 4; seed++) {
    const matrix = matrixFor(n, seed);
    const expected = permutations(Array.from({ length: n }, (_, i) => i + 1));
    const actual = optimizePickupOrder(matrix);
    assert.equal(actual.method, 'exact');
    assert.equal(actual.evaluated, expected.length);
    assert.equal(score(matrix, actual.order), Math.min(...expected.map(order => score(matrix, order))));
    assert.deepEqual([...actual.order].sort((a, b) => a - b), Array.from({ length: n }, (_, i) => i + 1));
  }
}
assert.equal(optimizePickupOrder(matrixFor(6, 0)).evaluated, 720);
assert.equal(optimizePickupOrder(matrixFor(EXACT_PICKUP_LIMIT, 0)).evaluated, 40320);
const large = matrixFor(15, 2);
const heuristic = optimizePickupOrder(large);
assert.equal(heuristic.method, 'heuristic');
assert.equal(heuristic.order.length, 15);
assert.ok(score(large, heuristic.order) <= score(large, Array.from({ length: 15 }, (_, i) => i + 1)));

assert.equal(evaluateTraffic({durationSeconds:600,staticSeconds:570}, 900, 300).shouldReroute, false);
assert.equal(evaluateTraffic({durationSeconds:950,staticSeconds:600}, 900, 300).shouldReroute, true);
assert.equal(evaluateTraffic({durationSeconds:950,staticSeconds:900}, 900, 300).shouldReroute, false);
assert.equal(evaluateTraffic({durationSeconds:600,staticSeconds:350}, 900, 300).shouldReroute, false, 'congestion already reflected in original ETA');

assert.equal(TRAFFIC_CHECK_INTERVAL_MS,300_000);
const guard = createTrafficMonitor();
const first = guard.begin('trip:run1', 1000);
assert.equal(first.status, 'allowed');
assert.equal(guard.begin('trip:run1', 1001).status, 'cooldown');
assert.equal(guard.begin('trip:run1', 1000 + 120_000).status,'cooldown');
assert.equal(guard.begin('trip:run1', 1000 + 299_999).status,'cooldown');
assert.equal(guard.reserveReroute(first.run, 1000), true);
assert.equal(guard.reserveReroute(first.run, 1001), false);
for (let i = 1; i < MAX_AUTOMATIC_CHECKS; i++) assert.equal(guard.begin('trip:run1', 1000 + i * TRAFFIC_CHECK_INTERVAL_MS).status, 'allowed');
assert.equal(guard.begin('trip:run1', 1000 + MAX_AUTOMATIC_CHECKS * TRAFFIC_CHECK_INTERVAL_MS).status, 'limit');
for (let i = 1; i < MAX_AUTOMATIC_REROUTES; i++) assert.equal(guard.reserveReroute(first.run, 1000 + i * AUTOMATIC_REROUTE_COOLDOWN_MS), true);
assert.equal(guard.reserveReroute(first.run, 1000 + MAX_AUTOMATIC_REROUTES * AUTOMATIC_REROUTE_COOLDOWN_MS), false);
assert.equal(guard.begin('trip:run2', 1000).status, 'allowed');
console.log('PASS: exact directed-matrix minimum, 720 permutations for six pickups, scalable fallback, arrival-delay threshold and rate limits.');
