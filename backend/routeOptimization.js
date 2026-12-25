export const EXACT_PICKUP_LIMIT = 8;

// Matrix indices: 0 = fixed origin, 1..n = students, n+1 = fixed school.
// Costs are directed travel times (A -> B can differ from B -> A).
export function optimizePickupOrder(matrix) {
  const end = matrix.length - 1;
  const manualOrder = Array.from({ length: end - 1 }, (_, i) => i + 1);
  const cost = order => [0, ...order].reduce((sum, point, i) =>
    sum + matrix[point][order[i] ?? end].minutes, 0);

  if (manualOrder.length <= EXACT_PICKUP_LIMIT) {
    let best = [...manualOrder];
    let bestCost = cost(best);
    let evaluated = 0;
    const path = [];
    const used = new Set();
    function visit(previous, total) {
      if (path.length === manualOrder.length) {
        const score = total + matrix[previous][end].minutes;
        evaluated++;
        // Stable tie-breaking: retain the first minimum found.
        if (score < bestCost) { bestCost = score; best = [...path]; }
        return;
      }
      for (const next of manualOrder) {
        if (used.has(next)) continue;
        used.add(next); path.push(next);
        visit(next, total + matrix[previous][next].minutes);
        path.pop(); used.delete(next);
      }
    }
    visit(0, 0);
    return { order: best, method: 'exact', evaluated };
  }

  // Keep the existing scalable nearest-neighbor + 2-opt solver for larger groups.
  let order = [];
  const remaining = new Set(manualOrder);
  while (remaining.size) {
    const previous = order.at(-1) ?? 0;
    const next = [...remaining].reduce((best, i) =>
      matrix[previous][i].minutes < matrix[previous][best].minutes ? i : best);
    order.push(next);
    remaining.delete(next);
  }
  if (cost(manualOrder) < cost(order)) order = [...manualOrder];
  let score = cost(order);
  for (let pass = 0; pass < manualOrder.length; pass++) {
    let improved = false;
    for (let i = 0; i < order.length - 1; i++) {
      for (let j = i + 1; j < order.length; j++) {
        const candidate = [...order.slice(0, i), ...order.slice(i, j + 1).reverse(), ...order.slice(j + 1)];
        const nextScore = cost(candidate);
        if (nextScore + 1e-8 < score) {
          order = candidate; score = nextScore; improved = true;
        }
      }
    }
    if (!improved) break;
  }
  return { order, method: 'heuristic', evaluated: null };
}
