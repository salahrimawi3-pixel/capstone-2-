import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {persistentSessionStore,sessionLifetime} from '../backend/sessionStore.js';
import {proxyApi} from '../frontend/functions/api/[[path]].js';
import {readPreference,writePreference,viewKey} from '../frontend/src/sessionNavigation.js';

const sqlite=new DatabaseSync(':memory:');
sqlite.exec('CREATE TABLE APP_SESSIONS(SID_HASH TEXT PRIMARY KEY,USER_ID INTEGER,SESSION_DATA TEXT,EXPIRES_AT_MS INTEGER)');
const tx={rows:async(q,b)=>sqlite.prepare(q).all(b),execute:async(q,b)=>sqlite.prepare(q).run(b)};
const db={run:async work=>work(tx)};
let current=1_800_000_000_000;
const clock=()=>current;
class Store {}
const call=(store,method,...args)=>new Promise((resolve,reject)=>store[method](...args,(error,value)=>error?reject(error):resolve(value)));
const a=persistentSessionStore(db,Store,clock);
const hour=3600000;
assert.equal(sessionLifetime('admin',true),8*hour);
assert.equal(sessionLifetime('driver',false),12*hour);
assert.equal(sessionLifetime('parent',false),24*hour);
assert.equal(sessionLifetime('driver',true),30*24*hour);
assert.equal(sessionLifetime('parent',true),30*24*hour);
assert.equal(sessionLifetime('parent','true'),24*hour);
const data={actor:{id:2,role:'parent',name:'Parent'},expiresAt:current+1000,cookie:{maxAge:1000}};
await call(a,'set','raw-session-id',data);
const stored=sqlite.prepare('SELECT * FROM APP_SESSIONS').get();
assert.notEqual(stored.SID_HASH,'raw-session-id');
assert.equal(stored.SID_HASH.length,64);
assert.ok(!stored.SESSION_DATA.includes('raw-session-id'));
// Reconstruct store as if Render restarted: the same signed SID can be restored.
const b=persistentSessionStore(db,Store,clock);
assert.deepEqual(await call(b,'get','raw-session-id'),data);
current+=500;await call(b,'touch','raw-session-id',data);
assert.equal(sqlite.prepare('SELECT EXPIRES_AT_MS FROM APP_SESSIONS').get().EXPIRES_AT_MS,data.expiresAt);
current+=501;assert.equal(await call(b,'get','raw-session-id'),null);
const active={...data,expiresAt:current+hour};
await call(b,'set','new-id',active);
assert.deepEqual(await call(a,'get','new-id'),active);
await call(b,'destroy','new-id');
assert.equal(await call(a,'get','new-id'),null);
await call(a,'set','another-id',active);
sqlite.prepare('DELETE FROM APP_SESSIONS WHERE USER_ID=?').run(2);
assert.equal(await call(b,'get','another-id'),null);

// Same-origin Pages proxy routes only to configured backend, preserves only the
// SmartRoute cookie, doesn't leak frontend cookies and prevents foreign writes.
const site='https://capstone-2-30d.pages.dev';
let requests=0;
const bridge=async(url,options)=>{
  requests++;
  assert.equal(url,'https://capstone-2-be-2.onrender.com/api/auth/me?x=1');
  assert.equal(options.headers.get('cookie'),'smartroute.sid=signed-test');
  assert.equal(options.redirect,'manual');
  return new Response(JSON.stringify({role:'parent'}),{headers:{'Content-Type':'application/json','Set-Cookie':'smartroute.sid=signed-test; Path=/; HttpOnly; Secure; SameSite=None'}});
};
const response=await proxyApi(new Request(site+'/api/auth/me?x=1',{headers:{Cookie:'unrelated=secret; smartroute.sid=signed-test'}}),{},bridge);
assert.equal(response.status,200);
assert.equal(response.headers.get('cache-control'),'no-store');
assert.match(response.headers.get('set-cookie'),/HttpOnly; Secure; SameSite=Lax/);
assert.deepEqual(await response.json(),{role:'parent'});
const rejected=await proxyApi(new Request(site+'/api/auth/logout',{method:'POST',headers:{Origin:'https://other.example'}}),{},bridge);
assert.equal(rejected.status,403);
assert.equal(requests,1);
const allowed=await proxyApi(new Request(site+'/api/auth/logout',{method:'POST',headers:{Origin:site}}),{},async(url,options)=>{
  assert.equal(options.headers.get('origin'),site);
  return new Response(null,{status:204,headers:{'Set-Cookie':'smartroute.sid=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=None'}});
});
assert.equal(allowed.status,204);
assert.match(allowed.headers.get('set-cookie'),/Expires=Thu, 01 Jan 1970/);
assert.match(allowed.headers.get('set-cookie'),/SameSite=Lax/);
assert.equal((await proxyApi(new Request(site+'/api/health'),{},async()=>Response.redirect('https://untrusted.example'))).status,502);
const values=new Map();const storage={getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v)};
const key=viewKey({id:'1',role:'admin'});
writePreference(key,'analytics',storage);
assert.equal(readPreference(key,['overview','analytics'],'overview',storage),'analytics');
assert.equal(readPreference(key,['trip'],'trip',storage),'trip');
assert.notEqual(key,viewKey({id:'2',role:'admin'}));
console.log('PASS: role-specific lifetime, persisted hashed sessions, restart recovery, expiry without rolling, logout/revocation, first-party proxy, cookie forwarding, CSRF/redirect prevention and page restoration.');
