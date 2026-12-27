// Keep usage reservations separate from business transactions. A route request
// may have reached Google even if the HTTP response or the trip write fails.
export const DEFAULT_MATRIX_EXTRA_ELEMENTS = 100;
export const DEFAULT_MATRIX_DAILY_LIMIT = 1000;
export const MATRIX_ELEMENT_USD = 0.01;
export const ROUTE_PRO_USD = 0.01;
export const ROUTE_ENTERPRISE_USD = 0.015;

export class RoutingBudgetError extends Error {
  constructor(message) { super(message); this.name = 'RoutingBudgetError'; this.status = 409; }
}
export function matrixSettings(env = {}) {
  const read = (key, fallback, min, max) => {
    const raw = env[key];
    if (raw == null || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid ' + key);
    return value;
  };
  return { extra: read('GOOGLE_MATRIX_EXTRA_ELEMENTS', DEFAULT_MATRIX_EXTRA_ELEMENTS, 0, 10000),
    daily: read('GOOGLE_MATRIX_DAILY_LIMIT', DEFAULT_MATRIX_DAILY_LIMIT, 1, 1000000) };
}
const today = () => new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Amman',year:'numeric',month:'2-digit',day:'2-digit'}).format();
export function usageEstimate(row) {
  if (!row || row.MATRIX_ELEMENTS == null) return null;
  const matrixElements = Number(row.MATRIX_ELEMENTS), proRequests = Number(row.ROUTE_PRO), enterpriseRequests = Number(row.ROUTE_ENTERPRISE);
  return { matrixElements, matrixLimit: Number(row.MATRIX_LIMIT), proRequests, enterpriseRequests,
    estimatedUsd: Math.round((matrixElements*MATRIX_ELEMENT_USD + proRequests*ROUTE_PRO_USD + enterpriseRequests*ROUTE_ENTERPRISE_USD)*1000)/1000 };
}
export function createRoutingBudget(db, settings = matrixSettings(), day = today) {
  // Production supplies a separate bounded pool (no dependency on trip locks).
  const run = db.runUsage ?? db.run;
  const ensure = (tx, scope, limit) => tx.execute(
    'INSERT INTO ROUTING_USAGE (SCOPE, MATRIX_LIMIT) VALUES (:scope,:limit) ON CONFLICT (SCOPE) DO NOTHING', {scope,limit});
  const lock = async (tx, scope) => (await tx.rows('SELECT * FROM ROUTING_USAGE WHERE SCOPE=:scope FOR UPDATE',{scope}))[0];
  return {
    async reserve(scope, kind, units = 1, initial = false) {
      if (typeof scope !== 'string' || !/^(run:[a-f0-9-]{36}|trip:[0-9]+)$/.test(scope) ||
          !Number.isSafeInteger(units) || units < 1 || !['matrix','pro','enterprise'].includes(kind)) throw new Error('Invalid routing reservation.');
      await run.call(db, async tx => {
        if (kind === 'matrix') {
          // Always lock the global daily row before the run row. The daily cap
          // also covers previews, failed starts, retries and repeated runs.
          const daily = 'day:' + day();
          await ensure(tx,daily,settings.daily);
          const total = await lock(tx,daily);
          if (Number(total.MATRIX_ELEMENTS) + units > settings.daily)
            throw new RoutingBudgetError('Daily matrix allowance reached. Try again tomorrow or ask the administrator to review the limit.');
          await ensure(tx,scope,(initial?units:0)+settings.extra);
          const usage = await lock(tx,scope);
          if (Number(usage.MATRIX_ELEMENTS)+units > Number(usage.MATRIX_LIMIT))
            throw new RoutingBudgetError('This trip has reached its matrix allowance. Refresh the road without changing the stop order.');
          await tx.execute('UPDATE ROUTING_USAGE SET MATRIX_ELEMENTS=MATRIX_ELEMENTS+:units WHERE SCOPE=:scope',{units,scope:daily});
          await tx.execute('UPDATE ROUTING_USAGE SET MATRIX_ELEMENTS=MATRIX_ELEMENTS+:units WHERE SCOPE=:scope',{units,scope});
        } else {
          await ensure(tx,scope,settings.extra);
          // The column is chosen from a server-side enum, never user input.
          const column = kind==='pro'?'ROUTE_PRO':'ROUTE_ENTERPRISE';
          await tx.execute(`UPDATE ROUTING_USAGE SET ${column}=${column}+:units WHERE SCOPE=:scope`,{units,scope});
        }
      });
    },
  };
}
