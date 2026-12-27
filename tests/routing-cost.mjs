import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { buildRoute, checkOrderedRouteTraffic, refreshNavigationLeg } from '../backend/routing.js';
import { createRoutingBudget, matrixSettings, RoutingBudgetError, usageEstimate } from '../backend/routingBudget.js';
import { MAX_NAVIGATION_REROUTES, NAVIGATION_REROUTE_COOLDOWN_MS } from '../backend/trips.js';
import { MAX_NAVIGATION_REROUTES as CLIENT_LIMIT, NAVIGATION_REROUTE_COOLDOWN_MS as CLIENT_COOLDOWN } from '../frontend/src/navigationAssist.js';

assert.equal(CLIENT_LIMIT,MAX_NAVIGATION_REROUTES);
assert.equal(CLIENT_COOLDOWN,NAVIGATION_REROUTE_COOLDOWN_MS);
assert.throws(()=>matrixSettings({GOOGLE_MATRIX_DAILY_LIMIT:'-1'}));
assert.deepEqual(matrixSettings({GOOGLE_MATRIX_EXTRA_ELEMENTS:'0'}),{extra:0,daily:1000});
const sqlite=new DatabaseSync(':memory:');
sqlite.exec('CREATE TABLE ROUTING_USAGE (SCOPE TEXT PRIMARY KEY, MATRIX_LIMIT INTEGER NOT NULL, MATRIX_ELEMENTS INTEGER DEFAULT 0, ROUTE_PRO INTEGER DEFAULT 0, ROUTE_ENTERPRISE INTEGER DEFAULT 0)');
// Transactions model the committed reservations; deliberately independent
// from the simulated trip transaction. Production uses Postgres row locks.
const db={async runUsage(work){
  sqlite.exec('BEGIN');
  try {
    const value=await work({
      rows:async(q,b)=>sqlite.prepare(q.replace(/ FOR UPDATE/g,'')).all(b),
      execute:async(q,b)=>({rowsAffected:sqlite.prepare(q).run(b).changes}),
    });sqlite.exec('COMMIT');return value;
  }catch(error){sqlite.exec('ROLLBACK');throw error;}
}};
let day='2026-12-27';
const settings={daily:300,extra:100};
let budget=createRoutingBudget(db,settings,()=>day);
const scope='run:'+randomUUID();
const scoped=(key,initial=false,mode='optimize')=>({initial,mode,reserve:(kind,n=1,init=false)=>budget.reserve(key,kind,n,init)});
const read=key=>sqlite.prepare('SELECT * FROM ROUTING_USAGE WHERE SCOPE=?').get(key);
let matrixElements=0, routeRequests=0, lastBody, failMatrix=false;
const fetchBefore=globalThis.fetch;
globalThis.fetch=async (url,{body:raw})=>{
  const body=JSON.parse(raw);lastBody=body;
  if(url.endsWith(':computeRouteMatrix')){
    matrixElements+=body.origins.length*body.destinations.length;
    if(failMatrix)throw Error('mock connection failure');
    return Response.json(body.origins.flatMap((_,i)=>body.destinations.map((_,j)=>({
      originIndex:i,destinationIndex:j,condition:'ROUTE_EXISTS',distanceMeters:1000,duration:'120s',
    }))));
  }
  routeRequests++;
  if(!body.extraComputations)return Response.json({routes:[{duration:'900s',staticDuration:'600s',distanceMeters:8000}]});
  const count=1+(body.intermediates?.length??0);
  return Response.json({routes:[{polyline:{encodedPolyline:'road'},travelAdvisory:{speedReadingIntervals:[{endPolylinePointIndex:2,speed:'SLOW'}]},
    legs:Array.from({length:count},()=>({polyline:{encodedPolyline:'leg'},duration:'90s',distanceMeters:1500,
      steps:[{distanceMeters:1500,navigationInstruction:{maneuver:'TURN_RIGHT',instructions:'Turn right'}}]}))}]});
};
try{
  const school={lat:31.94,lng:35.89};
  const start={lat:31.96,lng:35.91};
  const students=Array.from({length:8},(_,i)=>({id:String(i+1),name:'Student '+(i+1),lat:31.95+i*.001,lng:35.9}));
  const initial=await buildRoute(start,school,students,'key','MORNING',scoped(scope,true));
  assert.equal(matrixElements,100);
  assert.equal(read(scope).MATRIX_LIMIT,200);
  assert.equal(read(scope).MATRIX_ELEMENTS,100);
  const reversed=[...initial.order].reverse();
  for(let i=1;i<=8;i++){
    const remaining=reversed.slice(i);
    const ordered=await buildRoute(start,school,remaining,'key','MORNING',scoped(scope,false,'ordered'));
    assert.deepEqual(ordered.order,remaining);
    assert.deepEqual(ordered.path,[start,...remaining,school]);
    assert.equal(ordered.optimized.km,1.5*(remaining.length+1));
    assert.equal(ordered.optimized.minutes,1.5*(remaining.length+1));
    assert.equal(ordered.optimized.arrivalMinutes.length,remaining.length+1);
    assert.equal(ordered.nextLeg.targetId,remaining[0]?.id??null);
    assert.equal(ordered.optimization.method,'fixed');
  }
  assert.equal(matrixElements,100,'routine morning pickup cannot spend matrix elements');
  assert.equal(routeRequests,9,'initial and each pickup use exactly one colored route call');
  assert.equal(read(scope).ROUTE_ENTERPRISE,9);
  const after=await buildRoute(start,school,students.slice(0,2),'key','AFTERNOON',scoped(scope,false,'ordered'));
  assert.deepEqual(after.path,[start,...students.slice(0,2)]);
  assert.deepEqual(lastBody.intermediates,[{location:{latLng:{latitude:students[0].lat,longitude:students[0].lng}}}]);
  assert.equal(after.optimized.minutes,3);
  assert.equal(matrixElements,100);
  const check=await checkOrderedRouteTraffic(start,school,students,'key','MORNING',scoped(scope));
  assert.equal(check.durationSeconds,900);
  assert.equal(read(scope).ROUTE_PRO,1);
  const nav=await refreshNavigationLeg(start,students[0],'key',scoped(scope));
  assert.equal(nav.targetId,students[0].id);
  assert.equal(lastBody.intermediates,undefined);
  assert.equal(read(scope).ROUTE_ENTERPRISE,11);
  // Reoptimization is allowed within the budget; rejection happens before Google.
  await buildRoute(start,school,students.slice(0,4),'key','MORNING',scoped(scope));
  assert.equal(read(scope).MATRIX_ELEMENTS,136);
  const before=matrixElements;
  await assert.rejects(buildRoute(start,school,students,'key','MORNING',scoped(scope)),RoutingBudgetError);
  assert.equal(matrixElements,before);
  assert.equal(read(scope).MATRIX_ELEMENTS,136);
  // A restart cannot reset the ledger; network failure retains reserved usage.
  budget=createRoutingBudget(db,settings,()=>day);
  failMatrix=true;
  await assert.rejects(buildRoute(start,school,students.slice(0,4),'key','MORNING',scoped(scope)),/mock connection failure/);
  assert.equal(read(scope).MATRIX_ELEMENTS,172);
  failMatrix=false;
  // Continue fixed-order navigation when a matrix has been denied.
  await buildRoute(start,school,students,'key','MORNING',scoped(scope,false,'ordered'));
  const daily=read('day:'+day).MATRIX_ELEMENTS;
  const another='run:'+randomUUID();
  await buildRoute(start,school,students,'key','MORNING',scoped(another,true));
  assert.equal(read('day:'+day).MATRIX_ELEMENTS,daily+100);
  const third='run:'+randomUUID();
  await assert.rejects(buildRoute(start,school,students,'key','MORNING',scoped(third,true)),/Daily matrix allowance/);
  assert.equal(read(third),undefined);
  assert.equal(read('day:'+day).MATRIX_ELEMENTS,272);
  const usage=usageEstimate(read(scope));
  assert.equal(usage.matrixElements,172);
  assert.equal(usage.estimatedUsd,1.925); // 172 matrix, 1 Pro, 13 Enterprise
  day='2026-12-28';
  await buildRoute(start,school,students,'key','MORNING',scoped(third,true));
  assert.equal(read('day:'+day).MATRIX_ELEMENTS,100);
  assert.equal(read(scope).MATRIX_ELEMENTS,172);
}finally{globalThis.fetch=fetchBefore;sqlite.close();}
console.log('PASS: 100 instead of 384 matrix elements on a routine 8-student morning run, fixed-order leg ETAs, next-stop-only reroute, restart-safe run/daily caps, failed-request reservation and usage estimate.');
