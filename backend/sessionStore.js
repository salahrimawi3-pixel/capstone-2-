import { createHash } from 'node:crypto';

const HOUR = 60 * 60 * 1000;
export function sessionLifetime(role, remember) {
  if(role === 'admin') return 8 * HOUR;
  if(role === 'driver') return (remember === true ? 30 * 24 : 12) * HOUR;
  if(role === 'parent') return (remember === true ? 30 * 24 : 24) * HOUR;
  throw new Error('Unsupported account role.');
}
const hash = sid => createHash('sha256').update(sid).digest('hex');

// Use the existing database pool; avoid a second connection or package.
// Sessions have an absolute expiration. Read-only polling never extends it.
export function persistentSessionStore(db, Store, now = Date.now) {
  let lastCleanup = -Infinity;
  return new class extends Store {
    get(sid, callback) {
      db.run(async tx => {
        const row=(await tx.rows('SELECT SESSION_DATA FROM APP_SESSIONS WHERE SID_HASH=:id AND EXPIRES_AT_MS>:now',{id:hash(sid),now:now()}))[0];
        if(!row) return null;
        const data=JSON.parse(row.SESSION_DATA);
        return data.actor && Number.isFinite(data.expiresAt) && data.expiresAt>now()?data:null;
      }).then(value=>callback(null,value),callback);
    }
    set(sid,data,callback=()=>{}) {
      if(!data.actor || !Number.isSafeInteger(data.actor.id) || !Number.isFinite(data.expiresAt) || data.expiresAt<=now()) {
        this.destroy(sid,callback);
        return;
      }
      const cleanedAt=now();
      const cleanup=cleanedAt-lastCleanup>=HOUR;
      if(cleanup)lastCleanup=cleanedAt;
      db.run(async tx=>{
        if(cleanup)await tx.execute('DELETE FROM APP_SESSIONS WHERE EXPIRES_AT_MS<=:now',{now:cleanedAt});
        await tx.execute(`INSERT INTO APP_SESSIONS(SID_HASH,USER_ID,SESSION_DATA,EXPIRES_AT_MS)
          VALUES(:id,:user,:data,:expires)
          ON CONFLICT(SID_HASH) DO UPDATE SET SESSION_DATA=EXCLUDED.SESSION_DATA, EXPIRES_AT_MS=EXCLUDED.EXPIRES_AT_MS, USER_ID=EXCLUDED.USER_ID`,
        {id:hash(sid),user:data.actor.id,data:JSON.stringify(data),expires:data.expiresAt});
      }).then(()=>callback(null),err=>{if(cleanup)lastCleanup=-Infinity;callback(err);});
    }
    destroy(sid,callback=()=>{}) {
      db.run(tx=>tx.execute('DELETE FROM APP_SESSIONS WHERE SID_HASH=:id',{id:hash(sid)})).then(()=>callback(null),callback);
    }
    // express-session may call touch when polling. No write or sliding expiry.
    touch(_sid,_data,callback=()=>{}) { callback(null); }
  }();
}
