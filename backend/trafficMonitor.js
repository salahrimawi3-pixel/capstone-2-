export const TRAFFIC_CHECK_INTERVAL_MS = 120_000;
export const MAX_AUTOMATIC_CHECKS = 60;
export const AUTOMATIC_REROUTE_COOLDOWN_MS = 600_000;
export const MAX_AUTOMATIC_REROUTES = 6;

// The in-process guard also covers failed transactions. Persisted counters
// restore the limits after a restart and coordinate concurrent browser sessions.
export function createTrafficMonitor() {
  const runs = new Map();
  return {
    begin(runKey, now = Date.now(), persisted = {}) {
      for (const [key, run] of runs) if (now - run.lastCheckAt > 86_400_000) runs.delete(key);
      let run = runs.get(runKey);
      if (!run) {
        run = { checks: 0, reroutes: 0, lastCheckAt: -Infinity, lastRerouteAt: -Infinity };
        runs.set(runKey, run);
      }
      run.checks = Math.max(run.checks, persisted.checks || 0);
      run.reroutes = Math.max(run.reroutes, persisted.reroutes || 0);
      run.lastCheckAt = Math.max(run.lastCheckAt, persisted.lastCheckAt || -Infinity);
      run.lastRerouteAt = Math.max(run.lastRerouteAt, persisted.lastRerouteAt || -Infinity);
      if (run.checks >= MAX_AUTOMATIC_CHECKS) return { status: 'limit' };
      if (now - run.lastCheckAt < TRAFFIC_CHECK_INTERVAL_MS) return { status: 'cooldown' };
      run.lastCheckAt = now;
      run.checks++;
      return { status: 'allowed', run };
    },
    reserveReroute(run, now = Date.now()) {
      if (run.reroutes >= MAX_AUTOMATIC_REROUTES || now - run.lastRerouteAt < AUTOMATIC_REROUTE_COOLDOWN_MS) return false;
      run.lastRerouteAt = now;
      run.reroutes++;
      return true;
    },
  };
}

// Compare the new projected school arrival against the original route's
// projected arrival, not just the old remaining duration (which naturally falls).
// Require evidence of traffic delay as well as an arrival-time slip.
export function evaluateTraffic(probe, planDurationSeconds, routeAgeSeconds) {
  const trafficDelaySeconds = Math.max(0, probe.durationSeconds - probe.staticSeconds);
  const expectedRemainingSeconds = Math.max(0, planDurationSeconds - Math.max(0, routeAgeSeconds));
  const arrivalDelaySeconds = Math.max(0, probe.durationSeconds - expectedRemainingSeconds);
  const thresholdSeconds = Math.max(180, expectedRemainingSeconds * 0.15);
  return { trafficDelaySeconds, arrivalDelaySeconds, thresholdSeconds,
    shouldReroute: trafficDelaySeconds >= 120 && arrivalDelaySeconds >= thresholdSeconds };
}
