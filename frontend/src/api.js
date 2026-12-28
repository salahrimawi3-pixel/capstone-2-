import {
  ACCOUNTS,
  ammanDate,
  DEMO_CHILD_ID,
  DEMO_DRIVER_ID,
  DEMO_KEY,
  DEPOT,
  initialDemo,
} from './data.js';
import { optimize } from './optimizer.js';
import { planWithRouteEngine, usesRouteEngine } from './routeEngine.js';

const configuredApi = (import.meta.env.VITE_API_BASE_URL || '').trim().replace(/\/+$/, '');
// Production HTTPS deployments use the Pages Functions first-party /api bridge.
// Local Vite and demo workflows retain their existing configuration.
const baseUrl = configuredApi && import.meta.env.PROD && typeof window !== 'undefined' && window.location.protocol === 'https:' ? '/api' : configuredApi;
export const isDemo = !baseUrl;
export const AUTH_EXPIRED_EVENT='smartroute:auth-expired';
let authGeneration=0;
export const usesOptimizer = isDemo && usesRouteEngine;

async function request(path, { method = 'GET', body, timeoutMs } = {}) {
  const generation=authGeneration;
  let response;
  const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
  try {
    response = await fetch(baseUrl + path, {
      method,
      ...(signal?{signal}:{}),
      credentials: 'include',
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    if(signal?.aborted)throw new Error('Request timed out. Refresh the trip before retrying.');
    throw new Error('Could not reach the app API. Check that the Node server is running and the API URL is correct.');
  }
  const data = response.status === 204 ? null : await response.json().catch(() => null);
  if(signal?.aborted)throw new Error('Request timed out. Refresh the trip before retrying.');
  if (!response.ok) {
    const error=Object.assign(new Error(data?.message || (response.status === 502 ? 'The Node API is unavailable. Check the backend server and port.' : null) || `Request failed (${response.status}).`),{status:response.status});
    if(response.status===401 && generation===authGeneration && !path.startsWith('/auth/') && typeof window!=='undefined')window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
    throw error;
  }
  if (response.status !== 204 && data === null)
    throw new Error('The server returned an invalid JSON response.');
  return data;
}

let demoData;
function readDemo() {
  try {
    const saved = localStorage.getItem(DEMO_KEY);
    if (saved) return JSON.parse(saved);
  } catch {
    // Continue with the in-memory demo if browser storage is unavailable.
  }
  return demoData || initialDemo();
}

function writeDemo(data) {
  demoData = data;
  try {
    localStorage.setItem(DEMO_KEY, JSON.stringify(data));
  } catch {
    // The demo still works in this page session.
  }
}

function dashboard(role, data = readDemo()) {
  const { students, drivers, buses, trip } = data;
  if (role === 'admin') return data;

  const child = students.find((student) => student.id === DEMO_CHILD_ID) ?? null;
  const driver =
    role === 'driver'
      ? drivers.find((person) => person.id === DEMO_DRIVER_ID)
      : drivers.find((person) => person.bus === child?.bus);
  const bus = buses.find((vehicle) => vehicle.id === driver?.bus);
  const isDemoRun = driver?.id === DEMO_DRIVER_ID;
  const assignedRoute = isDemoRun && (!trip.route?.busId || trip.route.busId === bus?.id)
    ? trip.route
    : null;
  const route =
    assignedRoute ||
    optimize(
      students.filter((student) => student.bus === bus?.id),
      0.6,
    );
  const run = isDemoRun ? { ...trip, route } : { status: 'idle', pickedUpIds: [], route };
  return { driver, bus, trip: run, ...(role === 'parent' ? { child } : {}) };
}

function changeDemo(role, update) {
  const data = readDemo();
  update(data);
  writeDemo(data);
  return dashboard(role, data);
}

function nextId(records, prefix, first, digits) {
  const number = Math.max(first - 1, ...records.map(({ id }) => Number(id.slice(prefix.length)))) + 1;
  return prefix + String(number).padStart(digits, '0');
}

const demo = {
  async signIn(email, password) {
    const account = Object.entries(ACCOUNTS).find(
      ([, details]) => details[0] === email && details[1] === password,
    );
    if (!account) throw new Error('Invalid credentials.');
    return { role: account[0], name: account[1][2] };
  },
  async signOut() {},
  async dashboard(role) {
    return dashboard(role);
  },
  async saveStudent(student) {
    return changeDemo('admin', (data) => {
      if (student.id) {
        data.students = data.students.map((item) => (item.id === student.id ? student : item));
      } else {
        // Keep IDs distinct from students already referenced by an active or completed run.
        const used = [...data.students, ...(data.trip.route?.order ?? []), { id: DEMO_CHILD_ID }];
        data.students.push({ ...student, id: nextId(used, 'S-', 1001, 4) });
      }
    });
  },
  async deleteStudent(id) {
    return changeDemo('admin', (data) => {
      data.students = data.students.filter((student) => student.id !== id);
    });
  },
  async saveDriver({ id, password, ...driver }) {
    return changeDemo('admin', data => {
      if (id) data.drivers = data.drivers.map(item => item.id === id ? { ...item, ...driver } : item);
      else data.drivers.push({ ...driver, id: nextId(data.drivers, 'D-', 1, 2) });
    });
  },
  async saveBus({ id, ...bus }) {
    return changeDemo('admin', data => {
      if (id) data.buses = data.buses.map(item => item.id === id ? { ...item, ...bus } : item);
      else data.buses.push({ ...bus, start: DEPOT.n, id: nextId(data.buses, 'BUS-', 1, 2) });
    });
  },
  async saveParent({ id, password, ...parent }) {
    return changeDemo('admin', data => {
      data.parents ??= [];
      if (id) data.parents = data.parents.map(item => item.id === id ? { ...item, ...parent } : item);
      else data.parents.push({ ...parent, id: nextId(data.parents, 'P-', 1, 2) });
    });
  },
  async deleteRecord(type, id) {
    return changeDemo('admin', data => {
      if (type === 'buses' && data.students.some(student => student.bus === id)) throw new Error('Reassign students before deleting the bus.');
      data[type] = (data[type] ?? []).filter(item => item.id !== id);
    });
  },
  async addDriver(driver) {
    return changeDemo('admin', (data) => {
      const { password, ...safeDriver } = driver;
      data.drivers.push({ ...safeDriver, id: nextId(data.drivers, 'D-', 1, 2) });
    });
  },
  async addBus(bus) {
    return changeDemo('admin', (data) => {
      data.buses.push({ ...bus, start: DEPOT.n, id: nextId(data.buses, 'BUS-', 1, 2) });
    });
  },
  async plan({ busId, studentIds, traffic, seed, forceFallback }) {
    const { students, buses } = readDemo();
    const selected = students.filter(
      (student) => student.bus === busId && studentIds.includes(student.id),
    );
    const bus = buses.find((vehicle) => vehicle.id === busId);
    if (!bus || !selected.length) throw new Error('Select at least one student assigned to this bus.');
    if (selected.length > bus.cap) throw new Error(`This bus has capacity for ${bus.cap} students.`);
    return usesOptimizer ? planWithRouteEngine(selected, forceFallback) : optimize(selected, traffic, seed);
  },
  async savePlan({ busId, route }) {
    return changeDemo('admin', (data) => {
      if (data.trip.status === 'active') throw new Error('Finish the active trip before assigning a new route.');
      const driver = data.drivers.find((person) => person.id === DEMO_DRIVER_ID);
      if (driver?.bus !== busId) throw new Error('Assign this route to the demo driver’s bus.');
      data.trip = { status: 'idle', pickedUpIds: [], route: { ...route, busId } };
      data.history.unshift({
        id: nextId(data.history, 'T-', 1, 4),
        date: ammanDate(),
        bus: busId,
        stops: route.order.length,
        km: Number(route.optimized.km.toFixed(1)),
        min: Math.round(route.optimized.minutes),
        by: 'Optimized',
      });
    });
  },
  async updateTrip(action, studentId) {
    return changeDemo('driver', (data) => {
      const { trip } = data;
      if (action === 'start' && trip.status === 'idle') {
        const route = dashboard('driver', data).trip.route;
        if (!route.order.length) throw new Error('There are no pickup stops for this trip.');
        data.trip = { status: 'active', pickedUpIds: [], stops: route.order.map(student => ({ ...student, status: 'PENDING' })), originalRoute: route, route };
      } else if (
        (action === 'pickup' || action === 'absent') &&
        trip.status === 'active' &&
        trip.route.order.some(({ id }) => id === studentId)
      ) {
        trip.stops ??= trip.route.order.map(student => ({ ...student, status: 'PENDING' }));
        const stop = trip.stops.find(({ id }) => id === studentId);
        if (!stop || stop.status !== 'PENDING') throw new Error('This student stop is already completed.');
        stop.status = action === 'pickup' ? 'PICKED_UP' : 'ABSENT';
        if (action === 'pickup') trip.pickedUpIds = [...new Set([...trip.pickedUpIds, studentId])];
        trip.absentIds = [...new Set([...(trip.absentIds || []), ...(action === 'absent' ? [studentId] : [])])];
        const remaining = trip.stops.filter(({ status }) => status === 'PENDING');
        const rerouted = optimize(remaining, 0.6);
        trip.route = { ...trip.route, ...rerouted, version: (trip.route.version || 1) + 1,
          startLabel: 'Current location', endsAtSchool: true };
      } else if (action === 'finish' && trip.status === 'active') {
        trip.status = 'done';
      } else if (action === 'reset' && trip.status === 'done') {
        data.trip = { status: 'idle', pickedUpIds: [], stops: undefined, route: trip.originalRoute ?? trip.route };
      } else {
        throw new Error('This action is unavailable for the current trip.');
      }
    });
  },
};

const server = {
  signIn: async (email,password,remember=false) => {
    const user=await request('/auth/login',{method:'POST',body:{email,password,remember}});
    authGeneration++;
    return user;
  },
  signOut: async () => { await request('/auth/logout',{method:'POST'});authGeneration++; },
  session: async () => {
    try { return await request('/auth/me'); }
    catch(error) { if(error.status===401)return null;throw error; }
  },
  dashboard: (_role, childId, tripId, tripType) => { const query=new URLSearchParams(); if(childId)query.set('childId',childId);if(tripId)query.set('tripId',tripId);if(tripType)query.set('tripType',tripType);return request('/dashboard'+(query.size?'?'+query:'')); },
  saveStudent: ({ id, ...body }) =>
    request(id ? `/students/${encodeURIComponent(id)}` : '/students', {
      method: id ? 'PATCH' : 'POST',
      body,
    }),
  deleteStudent: (id) => request(`/students/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  saveDriver: ({ id, ...body }) => request(id ? `/drivers/${encodeURIComponent(id)}` : '/drivers', { method: id ? 'PATCH' : 'POST', body }),
  saveBus: ({ id, ...body }) => request(id ? `/buses/${encodeURIComponent(id)}` : '/buses', { method: id ? 'PATCH' : 'POST', body }),
  saveParent: ({ id, ...body }) => request(id ? `/parents/${encodeURIComponent(id)}` : '/parents', { method: id ? 'PATCH' : 'POST', body }),
  deleteRecord: (type, id) => {
    if (!['students','drivers','buses','parents'].includes(type)) throw new Error('Invalid record type.');
    return request(`/${type}/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  readTrip: id => request(`/trips/${encodeURIComponent(id)}`),
  deleteTrip: id => request(`/trips/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  auditLogs: (filters, page=1) => request('/admin/audit-logs?'+new URLSearchParams({...filters,page})),
  exportAudit: filters => request('/admin/audit-logs/export?'+new URLSearchParams(filters)),
  analytics: (days, bus) => request(`/admin/analytics?days=${encodeURIComponent(days)}&bus=${encodeURIComponent(bus || '')}`),
  parentHistory: childId => request('/parent/history?childId='+encodeURIComponent(childId)),
  parentRequests: childId => request('/parent/requests?childId='+encodeURIComponent(childId)),
  createParentRequest: body => request('/parent/requests',{method:'POST',body}),
  cancelAbsence: (childId,date) => request('/parent/absence',{method:'DELETE',body:{childId,date}}),
  reportAbsence: (childId,date) => request('/parent/absence',{method:'POST',body:{childId,date}}),
  parentInbox: () => request('/admin/parent-inbox'),
  reviewParentRequest: (id,body) => request('/admin/parent-inbox/'+encodeURIComponent(id),{method:'PATCH',body}),
  absences: date => request('/admin/absences?date='+encodeURIComponent(date)),
  fleet: () => request('/admin/fleet'),
  publishLocation: (tripId, location) => request('/driver/location', { method: 'POST', body: { tripId, location } }),
  addDriver: (body) => request('/drivers', { method: 'POST', body }),
  addBus: (body) => request('/buses', { method: 'POST', body }),
  plan: (body) => request('/routes/optimize', { method: 'POST', body }),
  savePlan: ({ busId, studentIds, traffic, route }) =>
    request('/trips', {
      method: 'POST',
      body: { busId, studentIds, traffic, planId: route.id },
    }),
  startDriverRun: (tripType, studentIds, location, confirmBoarding) =>
    request('/driver/trip/start', { method:'POST', body:{tripType, studentIds, location, confirmBoarding} }),
  updateTrip: (action, studentId, tripId, location, confirmBoarding, confirmEarlyFinish=false) =>
    request('/driver/trip', { method: 'PATCH', timeoutMs:60_000, body: { action, studentId, tripId, location, confirmBoarding, confirmEarlyFinish } }),
  rerouteNavigation: (tripId, version, targetId, location) =>
    request('/driver/trip/navigation-reroute', { method: 'POST', timeoutMs:60_000, body: { tripId, version, targetId, location } }),
  checkTraffic: (tripId, version, location) =>
    request('/driver/trip/traffic', { method: 'POST', timeoutMs:60_000, body: { tripId, version, location } }),
};

export const api = isDemo ? demo : server;
