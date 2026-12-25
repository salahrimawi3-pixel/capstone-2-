import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createRequire} from 'node:module';
const bcrypt=createRequire(new URL('../backend/package.json',import.meta.url))('bcryptjs');
import {createApp} from '../backend/app.js';

const sqlite=new DatabaseSync(':memory:');
sqlite.exec(`CREATE TABLE USERS(USER_ID INTEGER PRIMARY KEY,USER_ROLE TEXT,NAME TEXT,EMAIL TEXT,PASSWORD_HASH TEXT,IS_ACTIVE INTEGER);
CREATE TABLE APP_SESSIONS(SID_HASH TEXT PRIMARY KEY,USER_ID INTEGER,SESSION_DATA TEXT,EXPIRES_AT_MS INTEGER);`);
const hashed=await bcrypt.hash('test-only-pass',4);
for(const [id,role] of [[1,'admin'],[2,'driver'],[3,'parent']])sqlite.prepare('INSERT INTO USERS VALUES(?,?,?,?,?,1)').run(id,role,role,role+'@example.test',hashed);
const db={run:async work=>work({
  rows:async(q,b={})=>sqlite.prepare(q).all(b),
  execute:async(q,b={})=>({rowsAffected:sqlite.prepare(q).run(b).changes}),
})};
const config={secret:'test-only-secret-for-auth-http-000000000',allowedOrigins:[],secureCookie:false};
let server;
async function start(){
  server=createApp(db,config).listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  return 'http://127.0.0.1:'+server.address().port;
}
const close=()=>new Promise(resolve=>server.close(resolve));
let base=await start(),cookie;
async function request(path,method='GET',body){
  const response=await fetch(base+'/api'+path,{method,headers:{...(cookie?{Cookie:cookie}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  const value=response.headers.get('set-cookie');
  if(value)cookie=value.split(';')[0];
  return response;
}
try{
  assert.equal((await request('/auth/me')).status,401);
  let response=await request('/auth/login','POST',{email:'parent@example.test',password:'test-only-pass',remember:true});
  assert.equal(response.status,200);
  assert.match(response.headers.get('set-cookie'),/HttpOnly/);
  let user=await response.json();
  assert.equal(user.role,'parent');
  assert.ok(user.expiresAt-Date.now()>29*24*3600000);
  assert.equal((await (await request('/auth/me')).json()).role,'parent');
  // Backend process recreated; only the database and browser cookie survive.
  await close();base=await start();
  assert.equal((await (await request('/auth/me')).json()).role,'parent');
  const oldCookie=cookie;
  assert.equal((await request('/auth/logout','POST')).status,204);
  cookie=oldCookie;
  assert.equal((await request('/auth/me')).status,401);
  response=await request('/auth/login','POST',{email:'admin@example.test',password:'test-only-pass',remember:true});
  user=await response.json();
  assert.equal(user.role,'admin');assert.ok(user.expiresAt-Date.now()<=8*3600000);
  sqlite.exec('UPDATE APP_SESSIONS SET EXPIRES_AT_MS=0');
  assert.equal((await request('/auth/me')).status,401);
  response=await request('/auth/login','POST',{email:'driver@example.test',password:'test-only-pass'});
  assert.equal(response.status,200);
  sqlite.exec('UPDATE USERS SET IS_ACTIVE=0 WHERE USER_ID=2');
  assert.equal((await request('/auth/me')).status,401);
  console.log('PASS: actual Express HTTP login, first-use cookie, server restart, logout invalidation, role duration, expiration and deactivation.');
}finally{await close();sqlite.close();}
