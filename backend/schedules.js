import { buses, students, first, expect, identifier } from './records.js';
import { ammanDay, savePlan, deferredRoute } from './trips.js';
import { absencesForDay } from './parentServices.js';

const dayIndex = day => new Date(day+'T12:00:00Z').getUTCDay();
const validDate = day => typeof day==='string' && /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0,10)===day;
const clock = time => typeof time==='string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time);
const toSchedule = r => ({
  busId:String(r.BUS_ID), days:r.DAYS.split('').map((v,i)=>v==='1'?i:null).filter(v=>v!==null),
  morningTime:r.MORNING_TIME, afternoonTime:r.AFTERNOON_TIME,
  enabled:Number(r.IS_ENABLED)===1, pausedUntil:r.PAUSED_DAY??null,
});
const scheduleSQL = "SELECT w.*, TO_CHAR(w.PAUSED_UNTIL, 'YYYY-MM-DD') AS PAUSED_DAY FROM BUS_WEEKLY_SCHEDULES w";
export async function listSchedules(db) {
  return (await db.rows(scheduleSQL+' JOIN BUSES b ON b.BUS_ID=w.BUS_ID WHERE b.IS_ACTIVE=1 ORDER BY w.BUS_ID')).map(toSchedule);
}
export function scheduleTimes(schedule, day) {
  if (!schedule.enabled || !schedule.days.includes(dayIndex(day)) || (schedule.pausedUntil && day<=schedule.pausedUntil)) return [];
  return [['MORNING',schedule.morningTime],['AFTERNOON',schedule.afternoonTime]].filter(([,time])=>time);
}

// Save a recurring template; editing never changes completed, active or manually planned trips.
export async function saveSchedule(db,busId,body) {
  busId=identifier(busId);
  expect(await first(db,'SELECT BUS_ID FROM BUSES WHERE BUS_ID=:id AND IS_ACTIVE=1 FOR UPDATE',{id:busId}),'Bus not found.',404);
  const days=body.days;
  expect(Array.isArray(days)&&days.length>0&&days.every(d=>Number.isInteger(d)&&d>=0&&d<7),'Choose at least one valid working day.');
  const morning=body.morningTime||null, afternoon=body.afternoonTime||null, pause=body.pausedUntil||null;
  expect((morning||afternoon)&&(!morning||clock(morning))&&(!afternoon||clock(afternoon))&&(!morning||!afternoon||morning<afternoon),'Choose valid morning and/or afternoon departure times.');
  expect(!pause||validDate(pause),'Choose a valid pause date.');
  expect(typeof body.enabled==='boolean','Choose whether the schedule is enabled.');
  const mask=Array.from({length:7},(_,i)=>days.includes(i)?'1':'0').join('');
  await db.execute(`INSERT INTO BUS_WEEKLY_SCHEDULES (BUS_ID,DAYS,MORNING_TIME,AFTERNOON_TIME,IS_ENABLED,PAUSED_UNTIL)
    VALUES (:bus,:days,:morning,:afternoon,:enabled,TO_DATE(:pause, 'YYYY-MM-DD'))
    ON CONFLICT (BUS_ID) DO UPDATE SET DAYS=EXCLUDED.DAYS,MORNING_TIME=EXCLUDED.MORNING_TIME,AFTERNOON_TIME=EXCLUDED.AFTERNOON_TIME,IS_ENABLED=EXCLUDED.IS_ENABLED,PAUSED_UNTIL=EXCLUDED.PAUSED_UNTIL`,
    {bus:busId,days:mask,morning,afternoon,enabled:body.enabled?1:0,pause});
  const today=ammanDay();
  const times=new Map(scheduleTimes({days,morningTime:morning,afternoonTime:afternoon,enabled:body.enabled,pausedUntil:pause},today));
  const current=await db.rows("SELECT TRIP_ID,TRIP_TYPE FROM TRIPS WHERE BUS_ID=:bus AND AUTO_SCHEDULED=1 AND STATUS='PLANNED' AND TRIP_DATE=TO_DATE(:day, 'YYYY-MM-DD') ORDER BY TRIP_ID FOR UPDATE",{bus:busId,day:today});
  for (const trip of current) {
    const id=trip.TRIP_ID, time=times.get(trip.TRIP_TYPE);
    if(time) await db.execute('UPDATE TRIPS SET SCHEDULED_TIME=:time WHERE TRIP_ID=:id',{id,time});
    else {
      await db.execute("UPDATE TRIPS SET STATUS='CANCELLED' WHERE TRIP_ID=:id",{id});
      await db.execute("UPDATE BUS_ROUTES SET STATUS='REPLACED' WHERE TRIP_ID=:id AND STATUS='ACTIVE'",{id});
    }
  }
}

// Render may sleep. First authenticated dashboard visit prepares today's trips
// for the relevant buses. No Google route/matrix request is made here.
export async function materializeScheduledTrips(db,actor,day=ammanDay(),onlyBus=null) {
  const scope=actor.role==='admin'?'':actor.role==='driver'?' AND b.DRIVER_ID=:actor':' AND EXISTS (SELECT 1 FROM STUDENTS s JOIN STUDENT_GUARDIANS g ON g.STUDENT_ID=s.STUDENT_ID WHERE s.BUS_ID=b.BUS_ID AND s.IS_ACTIVE=1 AND g.USER_ID=:actor)';
  const rows=await db.rows(scheduleSQL+' JOIN BUSES b ON b.BUS_ID=w.BUS_ID WHERE b.IS_ACTIVE=1 AND b.DRIVER_ID IS NOT NULL AND w.IS_ENABLED=1'+scope+' ORDER BY w.BUS_ID',actor.role==='admin'?{}:{actor:actor.id});
  let created=0;
  for (const row of rows) {
    const schedule=toSchedule(row), times=scheduleTimes(schedule,day);
    if(!times.length)continue;
    const busId=Number(schedule.busId);
    if(onlyBus!==null&&busId!==Number(onlyBus))continue;
    const existing=()=>db.rows("SELECT TRIP_TYPE FROM TRIPS WHERE BUS_ID=:id AND TRIP_DATE=TO_DATE(:day, 'YYYY-MM-DD')",{id:busId,day});
    let done=new Set((await existing()).map(r=>r.TRIP_TYPE));
    if(times.every(([type])=>done.has(type)))continue;
    await first(db,'SELECT BUS_ID FROM BUSES WHERE BUS_ID=:id AND IS_ACTIVE=1 FOR UPDATE',{id:busId});
    // Re-read template under the same bus lock as edits and manual planning.
    const current=await first(db,scheduleSQL+' WHERE w.BUS_ID=:id',{id:busId});
    if(!current)continue;
    const actualTimes=scheduleTimes(toSchedule(current),day);
    done=new Set((await existing()).map(r=>r.TRIP_TYPE));
    const bus=(await buses(db,busId))[0];
    if(!bus?.driverId||!await first(db,"SELECT USER_ID FROM USERS WHERE USER_ID=:id AND USER_ROLE='driver' AND IS_ACTIVE=1",{id:bus.driverId}))continue;
    const absent=new Set((await absencesForDay(db,day,busId)).map(a=>a.id));
    const stops=(await students(db)).filter(s=>s.bus===bus.id&&!absent.has(s.id));
    // Never silently truncate a roster. Admin can correct assignments or capacity.
    if(!stops.length||stops.length>Math.min(25,bus.cap)||!stops.every(s=>Number.isFinite(s.lat)&&Number.isFinite(s.lng)&&s.lat>=29&&s.lat<=33.5&&s.lng>=34.8&&s.lng<=39.4))continue;
    for(const [type,time] of actualTimes) {
      if(done.has(type))continue; // includes cancelled trips: do not recreate them automatically
      await savePlan(db,{bus,day,type,route:deferredRoute(bus.school,stops,type),deferred:true,scheduledTime:time});
      created++;
    }
  }
  return created;
}
