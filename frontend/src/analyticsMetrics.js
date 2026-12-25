export function summarizeAnalytics(trips) {
  const comparable = trips.filter(row => row.comparable);
  const sum = key => comparable.reduce((total, row) => total + row[key], 0);
  const manualMeters = sum('manualMeters'), optimizedMeters = sum('optimizedMeters');
  const manualSeconds = sum('manualSeconds'), optimizedSeconds = sum('optimizedSeconds');
  const deltaM = manualMeters - optimizedMeters, deltaS = manualSeconds - optimizedSeconds;
  const completed = trips.filter(row => row.status === 'COMPLETED');
  return {
    count: trips.length, comparable: comparable.length, completed: completed.length,
    manualMeters, optimizedMeters, manualSeconds, optimizedSeconds, deltaM, deltaS,
    distancePercent: manualMeters > 0 ? deltaM / manualMeters * 100 : null,
    timePercent: manualSeconds > 0 ? deltaS / manualSeconds * 100 : null,
    fuelLiters: deltaM / 1000 * 0.28,
    completedStops: completed.reduce((total, row) => total + row.picked, 0),
    scheduledStops: completed.reduce((total, row) => total + row.stops, 0),
    trafficChecks: trips.reduce((total, row) => total + row.trafficChecks, 0),
    trafficReroutes: trips.reduce((total, row) => total + row.trafficReroutes, 0),
    navigationRequests: trips.reduce((total, row) => total + row.navigationRequests, 0),
  };
}

export function agedFleet(snapshot, elapsed) {
  return (snapshot?.buses ?? []).map(bus => {
    if (!bus.location) return bus;
    const ageMs = bus.location.ageMs + Math.max(0, elapsed);
    return { ...bus, tracking: ageMs > 300000 ? 'unavailable' : ageMs > 45000 ? 'stale' : 'live',
      location: ageMs > 300000 ? null : { ...bus.location, ageMs } };
  });
}
