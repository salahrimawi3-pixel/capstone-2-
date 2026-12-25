import assert from 'node:assert/strict';
import { trafficColors } from '../frontend/src/trafficPolyline.js';
import { buildNavigationShape, decodeRoadPolyline, matchNavigationProgress, remainingLegEstimate, remainingRoadPaths } from '../frontend/src/navigationProgress.js';

assert.deepEqual(decodeRoadPolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@'), [
  { lat:38.5,lng:-120.2 }, { lat:40.7,lng:-120.95 }, { lat:43.252,lng:-126.453 },
]);
assert.deepEqual(decodeRoadPolyline('~'), []);
assert.deepEqual(decodeRoadPolyline(null), []);

const points = [0,1,2,3].map(i => ({lat:31.95+i*0.001,lng:35.9}));
const shape = buildNavigationShape(points,[
  {endPolylinePointIndex:1,speed:'NORMAL'},
  {startPolylinePointIndex:1,endPolylinePointIndex:2,speed:'SLOW'},
  {startPolylinePointIndex:2,endPolylinePointIndex:3,speed:'TRAFFIC_JAM'},
]);
assert.equal(shape.hasTraffic,true);
assert.ok(shape.totalMeters>330 && shape.totalMeters<340);
const stamp=Date.now();
const fix=(lat,seconds=0,accuracy=5,lng=35.9)=>({lat,lng,accuracy,timestamp:stamp+seconds*1000});
const start=matchNavigationProgress(shape,fix(31.95),null,new Date(stamp).toISOString());
assert.equal(start.state,'matched');
assert.equal(start.meters,0);
const moved=matchNavigationProgress(shape,fix(31.9515,20),start,new Date(stamp).toISOString());
assert.equal(moved.state,'matched');
assert.ok(Math.abs(moved.meters-shape.totalMeters/2)<0.1);
const visible=remainingRoadPaths(shape,moved.meters);
assert.deepEqual(visible[0],{color:trafficColors.NORMAL,path:[]});
assert.equal(visible[1].color,trafficColors.SLOW);
assert.ok(Math.abs(visible[1].path[0].lat-31.9515)<1e-8);
assert.deepEqual(visible[2].path,points.slice(2));
const eta=remainingLegEstimate({durationSeconds:600,distanceMeters:330},shape,moved.meters);
assert.ok(Math.abs(eta.durationSeconds-300)<0.1);
assert.ok(Math.abs(eta.distanceMeters-165)<0.1);
const jitter=matchNavigationProgress(shape,fix(31.95149,21),moved,new Date(stamp).toISOString());
assert.equal(jitter.meters,moved.meters,'do not reveal or consume road on minor GPS jitter');
const inaccurate=matchNavigationProgress(shape,fix(31.9525,22,100),moved,new Date(stamp).toISOString());
assert.equal(inaccurate.state,'inaccurate');
assert.equal(inaccurate.meters,moved.meters);
const wrongRoad=matchNavigationProgress(shape,fix(31.952,23,5,35.905),moved,new Date(stamp).toISOString());
assert.equal(wrongRoad.state,'off-route');
assert.equal(wrongRoad.meters,moved.meters);
const jump=matchNavigationProgress(shape,fix(31.953,1),start,new Date(stamp).toISOString());
assert.equal(jump.state,'off-route','reject implausible movement to a later road');
const final=matchNavigationProgress(shape,fix(31.953,50),moved,new Date(stamp).toISOString());
assert.equal(final.meters,shape.totalMeters);
assert.ok(remainingRoadPaths(shape,final.meters).every(stretch=>stretch.path.length===0));
assert.deepEqual(remainingLegEstimate({durationSeconds:600,distanceMeters:330},shape,final.meters),{durationSeconds:0,distanceMeters:0});
assert.deepEqual(remainingLegEstimate({},shape,0),{durationSeconds:null,distanceMeters:null});
// Starting at a crossing with another part of the route cannot falsely skip a loop.
const loop=buildNavigationShape([points[0],points[1],{lat:31.951,lng:35.902},points[0],points[3]],[]);
const crossing=matchNavigationProgress(loop,fix(31.95),null,new Date(stamp).toISOString());
assert.equal(crossing.meters,0);
assert.equal(buildNavigationShape([points[0],points[0]],[]),null);
console.log('PASS: polyline decode, GPS progress, partial colored route, ETA, crossing/jump guards, poor GPS, off-route and arrival.');
