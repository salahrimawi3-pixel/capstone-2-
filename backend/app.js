import express from 'express';
import session from 'express-session';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { addBus, updateBus, removeBus, saveSchool, removeSchool, removeStudent, saveAccount, removeAccount, expect, first, identifier, saveStudent, text } from './records.js';
import { ammanDay, dashboard, planInputs, savePlan, startDriverRun, updateTrip, monitorTripTraffic, reserveNavigationReroute, navigationReservationCurrent, readAdminTrip, cancelAdminTrip, regenerateRemainingRoute, validDriverLocation } from './trips.js';
import { buildRoute as calculateRoute, checkOrderedRouteTraffic as probeTraffic, refreshNavigationLeg } from './routing.js';
import { createRoutingBudget, RoutingBudgetError } from './routingBudget.js';
import { adminAnalytics, adminFleet, recordFleetLocation } from './fleetAnalytics.js';
import { reportAbsence, cancelAbsence, absencesForDay, parentHistory, parentRequests, createParentRequest, adminParentInbox, reviewParentRequest } from './parentServices.js';
import { persistentSessionStore, sessionLifetime } from './sessionStore.js';
import { createTrafficMonitor } from './trafficMonitor.js';
import { recordAudit, tryAudit, auditSnapshot, auditChanges, listAudit } from './auditLogs.js';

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
    if (!(row && await bcrypt.compare(password, row.PASSWORD_HASH))) {
      // A failed login is not an authenticated action. Never store the submitted email/password.
      await tryAudit(db,null,{category:'Authentication',action:'LOGIN_FAILED',outcome:'failed'});
      expect(false,'Invalid credentials.',401);
    }
    await sessionCall(req, 'regenerate');
    const lifetime=sessionLifetime(row.USER_ROLE,req.body?.remember===true);
    req.session.actor = { id: Number(row.USER_ID), role: row.USER_ROLE, name: row.NAME };
    req.session.expiresAt=Date.now()+lifetime;
    req.session.cookie.maxAge=lifetime;
    await sessionCall(req,'save');
    await tryAudit(db,req.session.actor,{category:'Authentication',action:'LOGIN',target:'User',id:row.USER_ID});
    res.json({id:String(row.USER_ID),role:row.USER_ROLE,name:row.NAME,expiresAt:req.session.expiresAt});
  });
  api.post('/auth/logout', async (req, res) => {
    const actor=req.session.actor;
    plans.delete(req.sessionID);
    await sessionCall(req, 'destroy');
    if(actor)await tryAudit(db,actor,{category:'Authentication',action:'LOGOUT',target:'User',id:actor.id});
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

  const adminUpdate = (target, work, actionOverride) => async (req, res) => {
    const result = await db.run(async tx => {
      const id=req.params.id?identifier(req.params.id):null;
      // Match the existing student's bus-before-student lock order.
      if(id&&target==='Student'&&req.method==='PATCH')await first(tx,'SELECT BUS_ID FROM BUSES WHERE BUS_ID=:busId FOR UPDATE',{busId:identifier(req.body.bus)});
      const before=await auditSnapshot(tx,target,id,true);
      const created=await work(tx, req);
      const targetId=id??created;
      const after=await auditSnapshot(tx,target,targetId);
      const action=actionOverride??(target.toUpperCase()+'_'+({POST:'CREATED',PATCH:'UPDATED',DELETE:'DEACTIVATED'}[req.method]));
      const details=target==='Trip'&&req.method==='POST'
        ?{routeVersion:after?.CURRENT_ROUTE_VERSION,tripType:after?.TRIP_TYPE,busId:after?.BUS_ID,status:after?.STATUS}
        :auditChanges(before,after,{passwordChanged:req.method==='PATCH'&&['Driver','Parent'].includes(target)&&Boolean(req.body?.password)});
      await recordAudit(tx,req.actor,{category:target==='Trip'?'Trips':'Management',action,target,id:targetId,details});
      return dashboard(tx, req.actor);
    });
    res.json({ ...result, today: ammanDay() });
  };
  api.post('/students', admin, adminUpdate('Student',(tx, req) => saveStudent(tx, null, req.body)));
  api.patch('/students/:id', admin, adminUpdate('Student',(tx, req) => saveStudent(tx, identifier(req.params.id), req.body)));
  api.delete('/students/:id', admin, adminUpdate('Student',(tx, req) => removeStudent(tx, identifier(req.params.id))));
  api.post('/schools', admin, adminUpdate('School',(tx, req) => saveSchool(tx, null, req.body)));
  api.patch('/schools/:id', admin, adminUpdate('School',(tx, req) => saveSchool(tx, identifier(req.params.id), req.body)));
  api.delete('/schools/:id', admin, adminUpdate('School',(tx, req) => removeSchool(tx, identifier(req.params.id))));
  api.post('/buses', admin, adminUpdate('Bus',(tx, req) => addBus(tx, req.body)));
  api.patch('/buses/:id', admin, adminUpdate('Bus',(tx, req) => updateBus(tx, identifier(req.params.id), req.body)));
  api.delete('/buses/:id', admin, adminUpdate('Bus',(tx, req) => removeBus(tx, identifier(req.params.id))));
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
      const saved=await saveAccount(tx, role, editing ? identifier(req.params.id) : null, req.body, hash);
      if(editing && hash) await tx.execute('DELETE FROM APP_SESSIONS WHERE USER_ID=:id',{id:identifier(req.params.id)});
      return saved;
    };
    const target=role==='driver'?'Driver':'Parent';
    api.post(path, admin, adminUpdate(target,save(null)));
    api.patch(path + '/:id', admin, adminUpdate(target,save(true)));
    api.delete(path + '/:id', admin, adminUpdate(target,async (tx, req) => {
      const id=identifier(req.params.id); await removeAccount(tx,role,id);
      await tx.execute('DELETE FROM APP_SESSIONS WHERE USER_ID=:id',{id});
    }));
  }
  api.get('/admin/audit-logs',admin,async(req,res)=>res.json(await db.run(tx=>listAudit(tx,req.query))));
  api.get('/admin/audit-logs/export',admin,async(req,res)=>{
    const result=await db.run(async tx=>{
      const report=await listAudit(tx,req.query,true);
      await recordAudit(tx,req.actor,{category:'Management',action:'AUDIT_EXPORTED',target:'Audit log',details:{records:report.events.length,from:report.from,to:report.to}});
      return report;
    });
    res.json(result);
  });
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
  api.post('/parent/requests', parent, async (req,res) => res.json(await db.run(async tx=>{
    const result=await createParentRequest(tx,req.actor,req.body);
    await recordAudit(tx,req.actor,{category:'Parent requests',action:'PARENT_REQUEST_SUBMITTED',target:'Parent request',id:result[0]?.id,details:{type:req.body.kind,studentId:identifier(req.body.childId)}});
    return result;
  })));
  api.post('/parent/absence', parent, async (req,res) => {
    const result = await db.run(async tx=>{
      const report=await reportAbsence(tx,req.actor,req.body,async(id,status)=>{
      const row = status === 'IN_PROGRESS' ? await first(tx,'SELECT LATITUDE,LONGITUDE,ACCURACY_M,FIX_MS FROM FLEET_LIVE_POSITIONS WHERE TRIP_ID=:id',{id}) : null;
      const fix = row && {lat:row.LATITUDE,lng:row.LONGITUDE,accuracy:row.ACCURACY_M,timestamp:Number(row.FIX_MS)};
      // One existing route generation per accepted report, never on reads/polling.
      try { await regenerateRemainingRoute(tx,id,buildRoute,config.googleKey,validDriverLocation(fix)?fix:null,undefined,status==='PLANNED'?'ADMIN':'OFF_ROUTE',status==='PLANNED'); }
      catch(error) { if(error instanceof RoutingBudgetError)throw error; console.error('Absence replan:',error.message); expect(false,'Could not recalculate the route. Absence was not saved; please retry or contact the administrator.',502); }
      });
      if(report.status!=='already_reported')await recordAudit(tx,req.actor,{category:'Parent requests',action:'ABSENCE_REPORTED',target:'Student',id:identifier(req.body.childId),details:{date:req.body.date??ammanDay(),routeUpdated:report.status==='route_updated'}});
      return report;
    });
    res.json(result);
  });
  api.delete('/parent/absence',parent,async(req,res)=>{
    const result=await db.run(async tx=>{
      // Restore the planned roster with a fixed-order road refresh, not a new
      // paid matrix. If Google is unavailable, keep clearly labelled estimates;
      // the next driver start will optimize as usual with live traffic.
      const restored=await cancelAbsence(tx,req.actor,req.body,async id=>{
        const ordered=async(origin,school,stops,key,type,options)=>{
          try{return await buildRoute(origin,school,stops,key,type,{...options,mode:'ordered'});}
          catch(error){
            console.error('Absence cancellation road refresh:',error.name);
            return buildRoute(origin,school,stops,null,type,{...options,mode:'ordered'});
          }
        };
        await regenerateRemainingRoute(tx,id,ordered,config.googleKey,null,undefined,'ADMIN',true);
      });
      if(restored.status==='cancelled')await recordAudit(tx,req.actor,{category:'Parent requests',action:'ABSENCE_CANCELLED',target:'Student',id:identifier(req.body.childId),details:{date:req.body.date,plansUpdated:restored.plansUpdated}});
      return restored;
    });
    res.json(result);
  });
  api.get('/admin/parent-inbox', admin, async (req,res)=>res.json(await db.run(tx=>adminParentInbox(tx,req.actor))));
  api.patch('/admin/parent-inbox/:id', admin, async (req,res)=>res.json(await db.run(async tx=>{
    await reviewParentRequest(tx,req.actor,identifier(req.params.id),req.body,async tripId=>{
      try { await regenerateRemainingRoute(tx,tripId,buildRoute,config.googleKey,null,undefined,'ADMIN',true); }
      catch(error){if(error instanceof RoutingBudgetError)throw error;console.error('Location change replan:',error.message);expect(false,'Could not recalculate an affected planned trip. No location change was saved; please retry.',502);}
    });
    await recordAudit(tx,req.actor,{category:'Parent requests',action:'PARENT_REQUEST_REVIEWED',target:'Parent request',id:identifier(req.params.id),details:{changes:{Status:{before:'PENDING',after:req.body.status}}}});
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
  api.delete('/trips/:id', admin, adminUpdate('Trip',(tx, req) => cancelAdminTrip(tx, identifier(req.params.id)),'TRIP_CANCELLED'));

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
    await tryAudit(db,req.actor,{category:'Routing',action:'ROUTE_OPTIMIZED',target:'Bus',id:inputs.bus.id,details:{date:inputs.day,tripType:inputs.type,stops:inputs.stops.length}});
    res.json({ ...planRoute, trafficSnapshot, id });
  });
  api.post('/trips', admin, adminUpdate('Trip',async (tx, req) => {
    const plan = plans.get(req.sessionID);
    expect(plan && plan.id === req.body?.planId && plan.expires > Date.now(),
      'The plan expired or changed. Generate the route again.', 409);
    return savePlan(tx, plan);
  },'TRIP_PLAN_SAVED'));
  api.post('/driver/trip/start', driver, async (req,res) => {
    const result=await db.run(async tx=>{
      const {id,freshRoute}=await startDriverRun(tx,req.actor,req.body,buildRoute,config.googleKey);
      await recordAudit(tx,req.actor,{category:'Trips',action:'TRIP_STARTED',target:'Trip',id,details:{tripType:req.body.tripType,stops:req.body.studentIds.length}});
      return dashboard(tx,req.actor,undefined,id,freshRoute);
    });
    res.json({...result,today:ammanDay()});
  });
  api.patch('/driver/trip', driver, async (req, res) => {
    const result = await db.run(async tx => {
      const freshRoute = await updateTrip(tx, req.actor, req.body, buildRoute, config.googleKey);
      const {action,tripId,studentId}=req.body;
      const actions={start:'TRIP_STARTED',pickup:'STUDENT_PICKED_UP',dropoff:'STUDENT_DROPPED_OFF',reroute:'ROUTE_REFRESHED',finish:'TRIP_COMPLETED',reset:'TRIP_RESET'};
      // A repeated pickup/drop-off returns no fresh route and must not count twice.
      if(!['pickup','dropoff'].includes(action)||freshRoute)await recordAudit(tx,req.actor,{
        category:action==='reroute'?'Routing':'Trips',action:actions[action],target:'Trip',id:identifier(tripId),
        details:{...(['pickup','dropoff'].includes(action)?{studentId:identifier(studentId)}:{}),...(freshRoute?.version?{routeVersion:freshRoute.version}:{})}
      });
      return dashboard(tx, req.actor, undefined, req.body.action==='finish'?undefined:identifier(req.body.tripId), freshRoute);
    });
    res.json({ ...result, today: ammanDay() });
  });
  api.post('/driver/trip/traffic', driver, async (req, res) => {
    const result = await db.run(async tx => {
      const checked = await monitorTripTraffic(tx, req.actor, req.body, {
        monitor: trafficMonitor, checkRoute: checkOrderedRouteTraffic, buildRoute, googleKey: config.googleKey,
      });
      if(checked.freshRoute)await recordAudit(tx,req.actor,{category:'Routing',action:'TRAFFIC_ROUTE_UPDATED',target:'Trip',id:identifier(req.body.tripId),details:{routeVersion:checked.freshRoute.version}});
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
    if(current)await tryAudit(db,req.actor,{category:'Routing',action:'NAVIGATION_REROUTED',target:'Trip',id:req.body.tripId,details:{rerouteCount:permit.count}});
    res.json(current ? { status: 'rerouted', count: permit.count, leg } : { status: 'route_changed', count: permit.count });
  });
  api.use((_req, res) => res.status(404).json({ message: 'API endpoint not found.' }));
  api.use(async (error, req, res, _next) => {
    const path=req.route?.path;
    if(req.actor&&['POST','PATCH','DELETE'].includes(req.method)&&typeof path==='string'&&
      !['/driver/location','/driver/trip/traffic','/driver/trip/navigation-reroute'].includes(path)){
      const group=path.startsWith('/parent/')||path.startsWith('/admin/parent-inbox')?'Parent requests':path.includes('trip')?'Trips':path.includes('routes')?'Routing':'Management';
      await tryAudit(db,req.actor,{category:group,action:'ACTION_REJECTED',outcome:'failed',details:{operation:req.method+' '+path,status:error.code==='23505'?409:(error.status??500)}});
    }
    if (error.code === '23505') return res.status(409).json({ message: 'A record with those details already exists.' });
    const status = error.status ?? 500;
    if (status >= 500) {
      console.error('SmartRoute API error:', error.code || error.name, error.message);
    }
    res.status(status).json({ message: status === 500 ? 'Database request failed. Check the backend console.' : error.message });
  });
  return app;
}
