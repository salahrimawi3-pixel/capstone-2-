import express from 'express';
import session from 'express-session';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { addBus, updateBus, removeBus, saveSchool, removeSchool, removeStudent, saveAccount, removeAccount, expect, first, identifier, saveStudent, text } from './records.js';
import { ammanDay, dashboard, planInputs, savePlan, startDriverRun, updateTrip, monitorTripTraffic, reserveNavigationReroute, navigationReservationCurrent, readAdminTrip, cancelAdminTrip, regenerateRemainingRoute, validDriverLocation } from './trips.js';
import { buildRoute as calculateRoute, checkOrderedRouteTraffic as probeTraffic, refreshNavigationLeg } from './routing.js';
import { createRoutingBudget, RoutingBudgetError } from './routingBudget.js';
import { adminAnalytics, adminFleet, recordFleetLocation } from './fleetAnalytics.js';
import { reportAbsence, absencesForDay, parentHistory, parentRequests, createParentRequest, adminParentInbox, reviewParentRequest } from './parentServices.js';
import { persistentSessionStore, sessionLifetime } from './sessionStore.js';
import { createTrafficMonitor } from './trafficMonitor.js';

const sessionCall = (req, action) => new Promise((resolve, reject) =>
  req.session[action](error => error ? reject(error) : resolve()));

export function createApp(db, config) {
  const app = express();
  const plans = new Map();
  const trafficMonitor = createTrafficMonitor();
  const budget = createRoutingBudget(db, config.matrixBudget);
  // All paid production route entry points share the committed usage ledger.
  const scoped = options => ({...options,reserve:(kind,units,initial)=>budget.reserve(options.usageKey,kind,units,initial)});
  const buildRoute = (origin,school,stops,key,type,options={}) => calculateRoute(origin,school,stops,key,type,scoped(options));
  const checkOrderedRouteTraffic = (origin,school,stops,key,type,options={}) => probeTraffic(origin,school,stops,key,type,scoped(options));
  const planLifetime = 20 * 60 * 1000;
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);
  const cookieOptions = {
    httpOnly: true,
    sameSite: config.secureCookie ? 'none' : 'lax',
    secure: config.secureCookie,
    path: '/',
  };
  const api = express.Router();
  app.use('/api', api);
  api.use(express.json({ limit: '32kb' }));
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const origin = req.get('Origin');
    res.vary('Origin');
    const allowed = origin && (config.allowedOrigins.includes(origin) ||
      origin === req.protocol + '://' + req.get('Host'));
    if (origin && !allowed) {
      return next(Object.assign(new Error('Request origin is not allowed.'), { status: 403 }));
    }
    if (allowed) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Access-Control-Allow-Credentials', 'true');
      res.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, PATCH, DELETE, OPTIONS');
      res.set('Access-Control-Allow-Headers', 'Content-Type');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    // Reject browser writes that come from an unverified cross-site origin.
    if (!['GET', 'HEAD'].includes(req.method) && !origin && req.get('Sec-Fetch-Site') === 'cross-site') {
      return next(Object.assign(new Error('Request origin is not allowed.'), { status: 403 }));
    }
    next();
  });
  api.use(session({
    name: 'smartroute.sid', secret: config.secret, resave: false, saveUninitialized: false,
    store: persistentSessionStore(db, session.Store),
    cookie: { ...cookieOptions, maxAge: 8 * 60 * 60 * 1000 },
  }));
  api.get('/health', async (_req, res) => {
    await db.run(tx => tx.rows('SELECT 1 AS READY'));
    res.json({ status: 'ok', routing: config.googleKey ? 'google' : 'estimate' });
  });
  api.post('/auth/login', async (req, res) => {
    const email = text(req.body?.email, 'Email', 150).toLowerCase();
    const password = req.body?.password;
    expect(typeof password === 'string' && Buffer.byteLength(password) <= 72 && password.length > 0,
      'Invalid credentials.', 401);
    const row = await db.run(tx => first(tx,
      'SELECT USER_ID, USER_ROLE, NAME, PASSWORD_HASH FROM USERS WHERE LOWER(EMAIL) = :email AND IS_ACTIVE = 1', { email }));
    expect(row && await bcrypt.compare(password, row.PASSWORD_HASH), 'Invalid credentials.', 401);
    await sessionCall(req, 'regenerate');
    const lifetime=sessionLifetime(row.USER_ROLE,req.body?.remember===true);
    req.session.actor = { id: Number(row.USER_ID), role: row.USER_ROLE, name: row.NAME };
    req.session.expiresAt=Date.now()+lifetime;
    req.session.cookie.maxAge=lifetime;
    await sessionCall(req,'save');
    res.json({id:String(row.USER_ID),role:row.USER_ROLE,name:row.NAME,expiresAt:req.session.expiresAt});
  });
  api.post('/auth/logout', async (req, res) => {
    plans.delete(req.sessionID);
    await sessionCall(req, 'destroy');
    res.clearCookie('smartroute.sid', cookieOptions).status(204).end();
  });
  api.use(async (req, _res, next) => {
    const actor = req.session.actor;
    expect(actor && Number.isFinite(req.session.expiresAt) && req.session.expiresAt>Date.now(), 'Sign in first. Your session may have expired.', 401);
    // Deactivated accounts cannot use a previously issued session.
    const active = await db.run(tx => first(tx, 'SELECT USER_ID, USER_ROLE, NAME FROM USERS WHERE USER_ID = :id AND IS_ACTIVE = 1', { id: actor.id }));
    if(!active || active.USER_ROLE!==actor.role) {
      await sessionCall(req,'destroy');
      return next(Object.assign(new Error('This account is no longer active.'),{status:401}));
    }
    req.actor = { id: active.USER_ID, role: active.USER_ROLE, name: active.NAME };
    next();
  });
  const authorize = (role) => (req, _res, next) => {
    expect(req.actor.role === role, 'This action is unavailable to your role.', 403);
    next();
  };
  const admin = authorize('admin');
  const driver = authorize('driver');
  const parent = authorize('parent');
  api.get('/auth/me', (req,res)=>res.json({id:String(req.actor.id),role:req.actor.role,name:req.actor.name,expiresAt:req.session.expiresAt}));
  api.get('/dashboard', async (req, res) => {
    const result = await db.run(tx => dashboard(tx, req.actor, req.query.childId, req.actor.role==='driver' && req.query.tripId ? identifier(req.query.tripId) : undefined, undefined, req.actor.role==='parent'?req.query.tripType:undefined));
    res.json({ ...result, today: ammanDay() });
  });

  const adminUpdate = work => async (req, res) => {
    const result = await db.run(async tx => {
      await work(tx, req);
      return dashboard(tx, req.actor);
    });
    res.json({ ...result, today: ammanDay() });
  };
  api.post('/students', admin, adminUpdate((tx, req) => saveStudent(tx, null, req.body)));
  api.patch('/students/:id', admin, adminUpdate((tx, req) => saveStudent(tx, identifier(req.params.id), req.body)));
  api.delete('/students/:id', admin, adminUpdate((tx, req) => removeStudent(tx, identifier(req.params.id))));
  api.post('/schools', admin, adminUpdate((tx, req) => saveSchool(tx, null, req.body)));
  api.patch('/schools/:id', admin, adminUpdate((tx, req) => saveSchool(tx, identifier(req.params.id), req.body)));
  api.delete('/schools/:id', admin, adminUpdate((tx, req) => removeSchool(tx, identifier(req.params.id))));
  api.post('/buses', admin, adminUpdate((tx, req) => addBus(tx, req.body)));
  api.patch('/buses/:id', admin, adminUpdate((tx, req) => updateBus(tx, identifier(req.params.id), req.body)));
  api.delete('/buses/:id', admin, adminUpdate((tx, req) => removeBus(tx, identifier(req.params.id))));
  for (const role of ['driver', 'parent']) {
    const path = '/' + role + 's';
    const save = id => async (tx, req) => {
      const password = req.body?.password;
      const editing = id != null;
      let hash;
      if (!editing || (password !== undefined && password !== null && password !== '')) {
        expect(typeof password === 'string' && password.length >= 8 && Buffer.byteLength(password) <= 72,
          'Use a password of at least 8 characters and at most 72 bytes.');
        hash = await bcrypt.hash(password, 10);
      }
      await saveAccount(tx, role, editing ? identifier(req.params.id) : null, req.body, hash);
      if(editing && hash) await tx.execute('DELETE FROM APP_SESSIONS WHERE USER_ID=:id',{id:identifier(req.params.id)});
    };
    api.post(path, admin, adminUpdate(save(null)));
    api.patch(path + '/:id', admin, adminUpdate(save(true)));
    api.delete(path + '/:id', admin, adminUpdate(async (tx, req) => {
      const id=identifier(req.params.id); await removeAccount(tx,role,id);
      await tx.execute('DELETE FROM APP_SESSIONS WHERE USER_ID=:id',{id});
    }));
  }
  api.get('/admin/analytics', admin, async (req, res) => {
    res.json(await db.run(tx => adminAnalytics(tx, req.actor, req.query,config.matrixBudget)));
  });
  api.get('/admin/fleet', admin, async (req, res) => {
    res.json(await db.run(tx => adminFleet(tx, req.actor)));
  });
  api.post('/driver/location', driver, async (req, res) => {
    res.json(await db.run(tx => recordFleetLocation(tx, req.actor, req.body)));
  });
  api.get('/parent/history', parent, async (req,res) => res.json(await db.run(tx=>parentHistory(tx,req.actor,req.query.childId))));
  api.get('/parent/requests', parent, async (req,res) => res.json(await db.run(tx=>parentRequests(tx,req.actor,req.query.childId))));
  api.post('/parent/requests', parent, async (req,res) => res.json(await db.run(tx=>createParentRequest(tx,req.actor,req.body))));
  api.post('/parent/absence', parent, async (req,res) => {
    const result = await db.run(tx=>reportAbsence(tx,req.actor,req.body,async(id,status)=>{
      const row = status === 'IN_PROGRESS' ? await first(tx,'SELECT LATITUDE,LONGITUDE,ACCURACY_M,FIX_MS FROM FLEET_LIVE_POSITIONS WHERE TRIP_ID=:id',{id}) : null;
      const fix = row && {lat:row.LATITUDE,lng:row.LONGITUDE,accuracy:row.ACCURACY_M,timestamp:Number(row.FIX_MS)};
      // One existing route generation per accepted report, never on reads/polling.
      try { await regenerateRemainingRoute(tx,id,buildRoute,config.googleKey,validDriverLocation(fix)?fix:null,undefined,status==='PLANNED'?'ADMIN':'OFF_ROUTE',status==='PLANNED'); }
      catch(error) { if(error instanceof RoutingBudgetError)throw error; console.error('Absence replan:',error.message); expect(false,'Could not recalculate the route. Absence was not saved; please retry or contact the administrator.',502); }
    }));
    res.json(result);
  });
  api.get('/admin/parent-inbox', admin, async (req,res)=>res.json(await db.run(tx=>adminParentInbox(tx,req.actor))));
  api.patch('/admin/parent-inbox/:id', admin, async (req,res)=>res.json(await db.run(async tx=>{
    await reviewParentRequest(tx,req.actor,identifier(req.params.id),req.body,async tripId=>{
      try { await regenerateRemainingRoute(tx,tripId,buildRoute,config.googleKey,null,undefined,'ADMIN',true); }
      catch(error){if(error instanceof RoutingBudgetError)throw error;console.error('Location change replan:',error.message);expect(false,'Could not recalculate an affected planned trip. No location change was saved; please retry.',502);}
    });
    return adminParentInbox(tx,req.actor);
  })));
  api.get('/admin/absences', admin, async(req,res)=>{
    const date=req.query.date;
    expect(typeof date==='string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0,10)===date,'Choose a valid date.');
    res.json(await db.run(tx=>absencesForDay(tx,date)));
  });
  api.get('/trips/:id', admin, async (req, res) => {
    res.json(await db.run(tx => readAdminTrip(tx, identifier(req.params.id))));
  });
  api.delete('/trips/:id', admin, adminUpdate((tx, req) => cancelAdminTrip(tx, identifier(req.params.id))));

  api.post('/routes/optimize', admin, async (req, res) => {
    const inputs = await db.run(tx => planInputs(tx, req.body));
    const id = randomUUID(), usageKey='run:'+id;
    let route;
    try {
      route = await buildRoute(inputs.bus.school, inputs.bus.school, inputs.stops, config.googleKey, inputs.type,{usageKey,initial:true});
    } catch (error) {
      if(error instanceof RoutingBudgetError)throw error;
      console.error('Routing:', error.message);
      expect(false, 'Routing service could not calculate the trip. Check the Google Routes configuration and try again.', 502);
    }
    for (const [key, entry] of plans) if (entry.expires <= Date.now()) plans.delete(key);
    // Traffic speed data is only needed for the immediate map display.
    const { trafficSnapshot, nextLeg, ...planRoute } = route;
    plans.set(req.sessionID, { ...inputs, route: planRoute, id, usageKey, expires: Date.now() + planLifetime });
    res.json({ ...planRoute, trafficSnapshot, id });
  });
  api.post('/trips', admin, adminUpdate(async (tx, req) => {
    const plan = plans.get(req.sessionID);
    expect(plan && plan.id === req.body?.planId && plan.expires > Date.now(),
      'The plan expired or changed. Generate the route again.', 409);
    await savePlan(tx, plan);
  }));
  api.post('/driver/trip/start', driver, async (req,res) => {
    const result=await db.run(async tx=>{
      const {id,freshRoute}=await startDriverRun(tx,req.actor,req.body,buildRoute,config.googleKey);
      return dashboard(tx,req.actor,undefined,id,freshRoute);
    });
    res.json({...result,today:ammanDay()});
  });
  api.patch('/driver/trip', driver, async (req, res) => {
    const result = await db.run(async tx => {
      const freshRoute = await updateTrip(tx, req.actor, req.body, buildRoute, config.googleKey);
      return dashboard(tx, req.actor, undefined, req.body.action==='finish'?undefined:identifier(req.body.tripId), freshRoute);
    });
    res.json({ ...result, today: ammanDay() });
  });
  api.post('/driver/trip/traffic', driver, async (req, res) => {
    const result = await db.run(async tx => {
      const checked = await monitorTripTraffic(tx, req.actor, req.body, {
        monitor: trafficMonitor, checkRoute: checkOrderedRouteTraffic, buildRoute, googleKey: config.googleKey,
      });
      const updated = checked.refresh
        ? await dashboard(tx, req.actor, undefined, identifier(req.body.tripId), checked.freshRoute)
        : null;
      return { monitor: checked.monitor, dashboard: updated ? { ...updated, today: ammanDay() } : null };
    });
    res.json(result);
  });
  api.post('/driver/trip/navigation-reroute', driver, async (req, res) => {
    const permit = await db.run(tx => reserveNavigationReroute(tx, req.actor, req.body, config.googleKey));
    if (permit.status !== 'reserved') return res.json({ status: permit.status, count: permit.count });
    // Reservation is already committed. Failures still count toward the budget.
    let leg;
    try { leg = await refreshNavigationLeg(permit.origin, permit.target, config.googleKey, scoped({usageKey:permit.usageKey})); }
    catch { return res.json({ status: 'unavailable', count: permit.count }); }
    const current = await db.run(tx => navigationReservationCurrent(tx, req.actor, permit));
    res.json(current ? { status: 'rerouted', count: permit.count, leg } : { status: 'route_changed', count: permit.count });
  });
  api.use((_req, res) => res.status(404).json({ message: 'API endpoint not found.' }));
  api.use((error, _req, res, _next) => {
    if (error.code === '23505') return res.status(409).json({ message: 'A record with those details already exists.' });
    const status = error.status ?? 500;
    if (status >= 500) {
      console.error('SmartRoute API error:', error.code || error.name, error.message);
    }
    res.status(status).json({ message: status === 500 ? 'Database request failed. Check the backend console.' : error.message });
  });
  return app;
}
