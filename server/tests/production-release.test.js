import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../index.js';

test('first-run production safeguards on an isolated synthetic database', async () => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(),'sr-release-test-'));
 let built, server;
 try {
   built = await createApp({isProd:true, testing:true, databaseTarget:path.join(dir,'test.db'),
      secretKey:'test-only-unique-session-key-not-production', bootstrapManagerPassword:'synthetic-manager-long-password',
      bootstrapManagerName:'Synthetic Manager', seedDataPath:null, autoSyncFromSheet:false, syncToSheetOnEdit:false,
      suppressRealEmails:true, restrictUploads:true });
   assert.equal(Number((await built.db.get('SELECT COUNT(*) AS cnt FROM users')).cnt),1);
   assert.equal(Number((await built.db.get('SELECT COUNT(*) AS cnt FROM meal_entries')).cnt),0);
   assert.equal(await built.db.get("SELECT id FROM users WHERE role='customer'"),null);
   await new Promise(resolve=>{server=built.app.listen(0,'127.0.0.1',resolve)});
   const url='http://127.0.0.1:'+server.address().port;
   function client(){
     let cookie='',csrf='';
     return async (method, route, body)=>{
        const h={'X-Forwarded-Proto':'https',...(cookie?{Cookie:cookie}:{}),...(csrf?{'X-CSRF-Token':csrf}:{})};
        if(body)h['Content-Type']='application/json';
        const r=await fetch(url+route,{method,headers:h,body:body?JSON.stringify(body):undefined});
        const c=r.headers.getSetCookie();if(c.length)cookie=c.map(v=>v.split(';')[0]).join('; ');
        const txt=await r.text();let data={};try{data=JSON.parse(txt)}catch{}
        if(data.csrfToken)csrf=data.csrfToken;return {status:r.status,data};
     }
   }
   const mgr=client();assert.equal((await mgr('GET','/api/auth/session')).status,200);
   assert.equal((await mgr('POST','/api/auth/login/manager',{username:'manager',password:'manager123'})).status,401);
   assert.equal((await mgr('POST','/api/auth/login/manager',{username:'manager',password:'synthetic-manager-long-password'})).status,200);
   assert.equal((await mgr('POST','/api/manager/customers',{full_name:'Synthetic A',username:'synth_a',password:'short'})).status,400);
   assert.equal((await mgr('POST','/api/manager/customers',{full_name:'Synthetic A',username:'synth_a',password:'synthetic-a-secret-long'})).status,201);
   assert.equal((await mgr('POST','/api/manager/customers',{full_name:'Synthetic A',username:'synth_b',password:'synthetic-b-secret-long'})).status,409);
   assert.equal((await mgr('POST','/api/manager/customers',{full_name:'Synthetic B',username:'synth_b',password:'synthetic-b-secret-long'})).status,201);
   assert.equal((await mgr('POST','/api/manager/sync',{})).status,403);
   const cust=client();await cust('GET','/api/auth/session');
   assert.equal((await cust('POST','/api/auth/register',{full_name:'Synthetic A',username:'imposter',password:'synthetic-imposter'})).status,403);
   assert.equal((await cust('POST','/api/auth/login/customer',{username:'synth_a',password:'synthetic-a-secret-long'})).status,200);
   assert.equal((await cust('GET','/api/manager/dashboard')).status,403);
   assert.equal((await cust('POST','/api/customer/profile/update',{full_name:'Synthetic B'})).status,400);
   assert.equal((await cust('GET','/static/uploads/receipts/fake.png')).status,404);
 } finally {
   if(server)await new Promise(resolve=>server.close(resolve));
   if(built?.db)await built.db.close();
   fs.rmSync(dir,{recursive:true,force:true});
 }
});
