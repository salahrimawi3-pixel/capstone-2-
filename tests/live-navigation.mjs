import assert from 'node:assert/strict';
import { remainingStudents, isFreshLocation, isPreciseLocation, nextPickup, nextRoadLeg, watchDriverLocation, retainNavigationSnapshot } from '../frontend/src/liveNavigation.js';

const startFix={lat:31.95,lng:35.90,accuracy:100,timestamp:Date.now()};
assert.ok(isPreciseLocation(startFix));
assert.ok(!isPreciseLocation({...startFix,accuracy:101}));
assert.ok(!isPreciseLocation({...startFix,timestamp:Date.now()-31000}));
assert.ok(!isPreciseLocation(null));
const a = { id:'1', lat:31.95, lng:35.91 };
const b = { id:'2', lat:31.96, lng:35.92 };
const route = { order:[a,b], remainingOrder:[b,a], nextLeg:{targetId:'2',encodedPolyline:'first-leg'} };
assert.equal(nextPickup(route,[]),b);
assert.equal(nextPickup({...route,remainingOrder:[a]},['2']),a);
assert.equal(nextPickup({...route,remainingOrder:[]},['1','2']),undefined);
assert.equal(nextPickup({order:[a,b]},['1']),b);
assert.equal(nextRoadLeg(route,'2'),route.nextLeg);
assert.equal(nextRoadLeg(route,'1'),null);
assert.equal(nextRoadLeg(route,null),null);
assert.equal(nextRoadLeg({...route,nextLeg:{targetId:null,encodedPolyline:'school'}},null).encodedPolyline,'school');

const previous = {trip:{id:'trip',status:'active',pickedUpIds:[],route:{...route,version:5,encodedPolyline:'full',trafficSnapshot:{intervals:[]}}}};
const updated = {trip:{...previous.trip,route:{...previous.trip.route,nextLeg:undefined,trafficSnapshot:undefined}}};
assert.equal(retainNavigationSnapshot(previous,updated).trip.route.nextLeg,route.nextLeg);
assert.equal(retainNavigationSnapshot(previous,{trip:{...updated.trip,route:{...updated.trip.route,version:6}}}).trip.route.nextLeg,undefined);
assert.equal(retainNavigationSnapshot(previous,{trip:{...updated.trip,route:{...updated.trip.route,remainingOrder:[a]}}}).trip.route.nextLeg,undefined);
assert.equal(retainNavigationSnapshot(previous,{trip:{...updated.trip,status:'done'}}).trip.route.nextLeg,undefined);

let success, failure, cleared;
let statuses = [], fixes = [];
const stop = watchDriverLocation({
  watchPosition(onFix,onError,opts) {
    success=onFix; failure=onError;
    assert.equal(opts.enableHighAccuracy,true);
    return 0;
  },
  clearWatch(id) { cleared=id; },
}, fix=>fixes.push(fix), status=>statuses.push(status));
const position = (lat,acc=10,time=Date.now()) => ({coords:{latitude:lat,longitude:35.91,accuracy:acc},timestamp:time});
success(position(31.95));
success(position(31.951));
success(position(31.952,250));
success(position(31.953,10,Date.now()-60000));
failure();
assert.equal(fixes.length,2);
assert.equal(fixes.at(-1).lat,31.951);
assert.deepEqual(statuses,['waiting','active','active','inaccurate','inaccurate','unavailable']);
assert.equal(isFreshLocation(fixes[0]),true);
assert.equal(isFreshLocation(fixes[0],Date.now()+60000),false);
stop();
assert.equal(cleared,0);
success(position(31.954));
assert.equal(fixes.length,2,'late GPS callback ignored after cleanup');
watchDriverLocation(null,()=>{},status=>assert.equal(status,'unavailable'))();
console.log('PASS: next-stop selection, school and leg matching, live GPS fixes, inaccurate/stale rejection and watcher cleanup.');

assert.deepEqual(remainingStudents({order:[{id:'1',name:'Ali'},{id:'2',name:'Sara'},{id:'3',name:'Mays'}],remainingOrder:[{id:'3',name:'Mays'},{id:'1',name:'Ali'}]},['1']).map(x=>x.name),['Mays']);
