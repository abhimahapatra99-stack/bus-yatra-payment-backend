'use strict';
const bus='Qro2SL8CIT84FETWlKpl',owner='partner_'+bus,version='partner107';
const root='partner_private/control/',op=root+'operators/'+owner,pol=op+'/policies/'+version,map=root+'bus_mappings/'+bus;
const need=x=>{if(!x)throw Error('Review required')};
const active=x=>x&&!x.disabled&&x.active!==false&&!x.revoked&&!x.revokedAt;
const valid=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
function configured(db,auth,e=process.env){
 const a=e.SHIVOM_ADMIN_UID,b=e.SHIVOM_OWNER_UID,p='bus-yatra-3dc11';
 return e.SHIVOM_PARTNER_RATES_ENABLED==='true'&&valid(a)&&valid(b)&&a!==b&&
 e.ORIGINAL_SUPER_ADMIN_UIDS===a&&db?.projectId===p&&auth?.app?.options?.projectId===p&&
 !e.FIRESTORE_EMULATOR_HOST&&!e.FIREBASE_AUTH_EMULATOR_HOST;
}
const enabled=(db,auth,e=process.env)=>configured(db,auth,e)&&e.SHIVOM_PARTNER_SETUP_ENABLED==='true';
async function setup(db,auth,user,q,e=process.env){
 const uid=e.SHIVOM_ADMIN_UID,target=e.SHIVOM_OWNER_UID;
 need(enabled(db,auth,e)&&user?.uid===uid&&user.firebase?.sign_in_provider==='password');
 need(q&&q.busId===bus&&q.version===version&&['preview','confirm'].includes(q.action));
 const confirm=q.action==='confirm';
 need(Object.keys(q).sort().join(',')===(confirm?'action,busId,email,ownerUid,version':'action,busId,version'));
 const [a,b]=await Promise.all([auth.getUser(uid),auth.getUser(target)]);
 for(const x of [a,b])need(active(x)&&x.email&&!x.phoneNumber&&x.providerData?.some(v=>v.providerId==='password'));
 need(a.uid===uid&&b.uid===target&&a.email!==b.email);
 if(confirm){
   const age=Date.now()/1000-user.auth_time;
   need(age>=0&&age<=600&&q.ownerUid===target&&q.email===b.email);
 }
 return db.runTransaction(async tx=>{
  const get=async path=>(await tx.get(db.doc(path))).data();
  const u=await get('users/'+uid),v=await get('users/'+target);
  need(active(u)&&u.role==='admin'&&u.email===a.email&&active(v)&&v.email===b.email);
  for(const id of [uid,target])need(!await get('partner_agents/'+id)&&!await get(root+'conductor_assignments/'+id));
  need(!await get('partner_access/'+uid));
  const busDoc=await get('buses/'+bus);
  need(String(busDoc?.busName||'').trim().toLowerCase()==='shivom'&&!require('./booking-domain.cjs').isFixtureBus(bus,busDoc)&&!busDoc.ownerId&&!busDoc.partnerId);
  const m=await get(map),o=await get(op),p=await get(pol),mem=await get('partner_access/'+target);
  const show={email:b.email,ownerUid:target};
  if(m||o||p||mem){
   need(v.role==='customer'&&v.partnerPanel===true&&mem?.uid===target&&mem.active===true&&mem.kind==='owner'&&mem.ownerId===owner&&m?.busId===bus&&m.active===true&&m.ownerId===owner&&o?.ownerUid===target&&o.ownerId===owner&&o.active===true&&p?.ownerId===owner&&p.version===version&&p.platformBps===0&&p.defaultAgentBps===300);
   return {...show,state:'configured'};
  }
  need(v.role==='admin'&&!v.partnerPanel);
  for(const [collection,key,value] of [['bookings','userId',target],[root+'operators','ownerUid',target],[root+'bus_mappings','ownerId',owner]])
   need((await tx.get(db.collection(collection).where(key,'==',value).limit(1))).size===0);
  if(!confirm)return {...show,state:'available'};
  const audit={actorUid:uid,updatedAt:new Date().toISOString()};
  const add=(path,data)=>tx.create(db.doc(path),{...audit,...data});
  add('partner_access/'+target,{uid:target,kind:'owner',active:true,ownerId:owner});
  add(op,{ownerId:owner,ownerUid:target,active:true,policyVersion:version});
  add(pol,{ownerId:owner,version,active:true,platformBps:0,defaultAgentBps:300});
  add(map,{busId:bus,ownerId:owner,active:true,revision:require('node:crypto').randomUUID(),boardingEnabled:false,customerBoardingEnabled:false,boardingMaxDueSeats:1});
  add(root+'assignment_history/'+owner,{previousRole:'admin',ownerUid:target,busId:bus,ownerId:owner,policyVersion:version});
  tx.update(db.doc('users/'+target),{role:'customer',partnerPanel:true});
  return {...show,state:'configured'};
 });
}
async function rates(db,auth,user,q,e=process.env){
 const uid=user?.uid,admin=uid===e.SHIVOM_ADMIN_UID,target=e.SHIVOM_OWNER_UID;
 need(configured(db,auth,e)&&(admin||uid===target)&&user.firebase?.sign_in_provider==='password');
 const edit=q?.action==='save';
 need(q&&Object.keys(q).sort().join(',')===(edit?(admin?'action,agentBps,expectedVersion,platformBps':'action,agentBps,expectedVersion'):'action'));
 need(edit||q.action==='read');
 if(edit){const age=Date.now()/1000-user.auth_time;need(age>=0&&age<=600);}
 return db.runTransaction(async tx=>{
  const get=async path=>(await tx.get(db.doc(path))).data();
  const u=await get('users/'+uid),mem=await get('partner_access/'+target);
  need(active(u)&&u.role===(admin?'admin':'customer'));
  if(admin)need(!await get('partner_access/'+uid));
  need(active(mem)&&mem.uid===target&&mem.kind==='owner'&&mem.active===true&&mem.ownerId===owner);
  const o=await get(op),m=await get(map);
  need(active(o)&&o.ownerUid===target&&o.ownerId===owner&&o.active===true&&valid(o.policyVersion));
  need(active(m)&&m.busId===bus&&m.ownerId===owner&&m.active===true);
  need((await tx.get(db.collection(root+'bus_mappings').where('ownerId','==',owner).limit(2))).size===1);
  const p=await get(op+'/policies/'+o.policyVersion);
  need(p?.active===true&&p.ownerId===owner&&p.version===o.policyVersion);
  const platformBps=edit&&admin?q.platformBps:p.platformBps,agentBps=edit?q.agentBps:p.defaultAgentBps;
  require('./commission.cjs').splitFare({farePaise:100,platformBps,agentBps,channel:'agent_counter'});
  let revision=p.version;
  if(edit){
   need(q.expectedVersion===p.version);
   revision=require('node:crypto').randomUUID();
   const audit={actorUid:uid,updatedAt:new Date().toISOString()};
   tx.create(db.doc(op+'/policies/'+revision),{...audit,active:true,ownerId:owner,version:revision,platformBps,defaultAgentBps:agentBps});
   tx.update(db.doc(op),{...audit,policyVersion:revision});
  }
  return {admin,platformBps,agentBps,revision};
 });
}
function register(app,db,auth,middleware){
 app.post('/staff/shivom-rates',middleware,async(req,res)=>{
  res.set('Cache-Control','no-store');
  try{return res.json({success:true,...await rates(db,auth,req.firebaseUser,req.body)});}
  catch{return res.status(409).json({success:false});}
 });
 app.post('/admin/shivom-partner',middleware,async(req,res)=>{
  res.set('Cache-Control','no-store');
  try{return res.json({success:true,...await setup(db,auth,req.firebaseUser,req.body)});}
  catch{return res.status(409).json({success:false});}
 });
}
module.exports={rates,configured,setup,enabled,bus,owner,version,register};
