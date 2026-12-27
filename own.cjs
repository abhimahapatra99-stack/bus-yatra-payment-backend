'use strict';
const bus='Qro2SL8CIT84FETWlKpl', owner='internal_'+bus, version='shivom_0_3_v1';
const root='partner_private/control/', op=root+'operators/'+owner, pol=op+'/policies/'+version, map=root+'bus_mappings/'+bus;
function need(ok){if(!ok)throw Error('Own bus setup denied');}
function internal(o){return o?.ownerId===owner && o.ownBusId===bus && o.active===true && !o.ownerUid && o.policyVersion===version}
function enabled(db,auth,e=process.env){
 const p='bus-yatra-3dc11';
 return e.SHIVOM_SETUP_ENABLED==='true'&&db?.projectId===p&&auth?.app?.options?.projectId===p&&
 !e.FIRESTORE_EMULATOR_HOST&&!e.FIREBASE_AUTH_EMULATOR_HOST&&
 /^[a-zA-Z0-9_-]{1,100}$/.test(e.SHIVOM_ADMIN_UID||'')&&
 String(e.ORIGINAL_SUPER_ADMIN_UIDS||'').split(',').some(v=>v.trim()===e.SHIVOM_ADMIN_UID);
}
async function setup(db,auth,user,q,e=process.env){
 need(enabled(db,auth,e)&&user?.uid===e.SHIVOM_ADMIN_UID&&user.firebase?.sign_in_provider==='password');
 need(q&&Object.keys(q).sort().join(',')==='action,busId,version'&&q.busId===bus&&q.version===version&&['preview','confirm'].includes(q.action));
 const uid=user.uid, account=await auth.getUser(uid);
 need(account.uid===uid&&!account.disabled&&account.providerData?.some(x=>x.providerId==='password'));
 return db.runTransaction(async tx=>{
  const read=async k=>(await tx.get(db.doc(k))).data();
  const u=await read('users/'+uid);
  need(u?.role==='admin'&&!u.disabled&&!u.revoked&&!u.revokedAt&&u.active!==false&&!await read('partner_access/'+uid)&&!await read('partner_agents/'+uid)&&!await read(root+'conductor_assignments/'+uid));
  const b=await read('buses/'+bus);
  need(String(b?.busName||'').trim().toLowerCase()==='shivom'&&!require('./booking-domain.cjs').isFixtureBus(bus,b)&&!b.ownerId&&!b.partnerId);
  const m=await read(map),o=await read(op),p=await read(pol);
  if(m||o||p){
   need(internal(o)&&m?.busId===bus&&m.ownerId===owner&&m.active===true&&p?.ownerId===owner&&p.active===true&&p.version===version&&p.platformBps===0&&p.defaultAgentBps===300);
   return 'configured';
  }
  if(q.action==='preview')return 'available';
  const audit={actorUid:uid,updatedAt:new Date().toISOString()};
  const add=(k,v)=>tx.create(db.doc(k),{...audit,...v});
  add(op,{ownerId:owner,ownBusId:bus,active:true,policyVersion:version});
  add(pol,{ownerId:owner,version,active:true,platformBps:0,defaultAgentBps:300});
  add(map,{busId:bus,ownerId:owner,active:true,revision:require('node:crypto').randomUUID(),boardingEnabled:false,customerBoardingEnabled:false,boardingMaxDueSeats:1});
  return 'configured';
 });
}
function register(app,db,auth,middleware){
 app.post('/admin/shivom',middleware,async(req,res)=>{
  try{
   const user=await auth.verifyIdToken((req.headers.authorization||'').replace(/^Bearer /i,''),true);
   need(user.uid===req.firebaseUser.uid);
   const state=await setup(db,auth,user,req.body);
   return res.json({success:true,state});
  }catch{return res.status(409).json({success:false});}
 });
}
module.exports={enabled,register,setup,internal,bus,owner,version};
