import assert from 'node:assert/strict';
import { motionHeading, roadGap, deviationEvidence, nextInstruction } from '../frontend/src/navigationAssist.js';
import { buildNavigationShape } from '../frontend/src/navigationProgress.js';
const now = Date.now();
const position = (lat, lng, offset = 0, accuracy = 5, extra = {}) =>
  ({ lat, lng, timestamp: now + offset, accuracy, ...extra });
const start = position(31.95, 35.9);
const shape = buildNavigationShape([{ lat: 31.95, lng: 35.9 }, { lat: 31.96, lng: 35.9 }]);
assert.equal(motionHeading({ ...start, heading: 90, speed: 5 }, null), 90);
assert.equal(motionHeading({ ...start, heading: 90, speed: 0 }, null, 42), 42);
assert.equal(motionHeading(position(31.951, 35.9, 10000), start), 0);
assert.equal(motionHeading(position(31.951, 35.9, 1), start, 42), 42, 'implausible jump');
assert.equal(motionHeading(position(31.950001, 35.9, 1000), start, 42), 42, 'GPS jitter');
assert.equal(roadGap(shape, start), 0);
const off1 = position(31.95, 35.901);
const off2 = position(31.9502, 35.901, 3000);
const off3 = position(31.9504, 35.901, 6000);
assert.ok(roadGap(shape, off1) > 80);
let evidence = deviationEvidence(null, shape, off1, now);
assert.equal(evidence.ready, false);
evidence = deviationEvidence(evidence, shape, off2, now + 3000);
assert.equal(evidence.ready, false);
evidence = deviationEvidence(evidence, shape, off3, now + 6000);
assert.equal(evidence.ready, true);
assert.equal(deviationEvidence(evidence, shape, { ...off3, accuracy: 50 }, now + 12000), null);
assert.equal(deviationEvidence(evidence, shape, off3, now + 60000), null);
assert.equal(deviationEvidence(evidence, shape, position(31.9505, 35.9, 15000), now + 15000), null);
let weaker;
for (let i=0;i<3;i++) weaker=deviationEvidence(weaker,shape,position(31.95+i*.0005,35.902,i*3000,40),now+i*3000);
assert.equal(weaker.ready,false,'weaker GPS requires longer evidence');
weaker=deviationEvidence(weaker,shape,position(31.9515,35.902,9000,40),now+9000);
assert.equal(weaker.ready,true,'reliable sustained movement with 40m reported accuracy can reroute');
let stationary;
for (let i = 0; i < 5; i++) stationary = deviationEvidence(stationary, shape, { ...off1, timestamp: now + i * 6000 }, now + i * 6000);
assert.equal(stationary.ready, false, 'stationary off-route GPS does not spend quota');
const leg = { steps: [
  { distanceMeters: 200, maneuver: 'DEPART', instructions: 'Head north' },
  { distanceMeters: 800, maneuver: 'TURN_RIGHT', instructions: 'Turn right onto Test Road' },
] };
const guidance = nextInstruction(leg, shape, { state: 'matched', meters: shape.totalMeters * 0.1 }, 'active');
assert.equal(guidance.instructions, 'Turn right onto Test Road');
assert.ok(Math.abs(guidance.distanceMeters - 100) < 0.01);
assert.equal(nextInstruction(leg, shape, { state: 'off-route', meters: 0 }, 'active'), null);
assert.equal(nextInstruction(leg, shape, { state: 'matched', meters: 0 }, 'stale'), null);
console.log('PASS: stable heading, conservative off-route evidence, no stationary or inaccurate reroute, and step guidance.');
