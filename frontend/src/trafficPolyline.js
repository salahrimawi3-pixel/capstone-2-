export const trafficColors = {
  NORMAL: '#2563eb',
  SLOW: '#f59e0b',
  TRAFFIC_JAM: '#dc2626',
  UNKNOWN: '#64748b',
};

// A Google interval from point i to point j covers the edges i through j-1.
// Include both endpoints when drawing each subpath so colored lines meet.
export function routeTrafficSegments(geometry, intervals) {
  if (geometry.length < 2 || !Array.isArray(intervals)) return [];
  const edgeSpeeds = Array(geometry.length - 1).fill('UNKNOWN');
  for (const interval of intervals) {
    const start = interval?.startPolylinePointIndex ?? 0;
    const end = interval?.endPolylinePointIndex;
    const speed = interval?.speed;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 ||
        end <= start || end >= geometry.length ||
        !['NORMAL', 'SLOW', 'TRAFFIC_JAM'].includes(speed)) continue;
    edgeSpeeds.fill(speed, start, end);
  }
  // No usable data: retain the ordinary route instead of inventing traffic.
  if (edgeSpeeds.every(speed => speed === 'UNKNOWN')) return [];
  const segments = [];
  let start = 0;
  for (let end = 1; end <= edgeSpeeds.length; end++) {
    if (end < edgeSpeeds.length && edgeSpeeds[end] === edgeSpeeds[start]) continue;
    const speed = edgeSpeeds[start];
    segments.push({ speed, color: trafficColors[speed], path: geometry.slice(start, end + 1) });
    start = end;
  }
  return segments;
}
