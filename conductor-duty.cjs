'use strict';
const {bus,owner}=require('./own.cjs');
const root='partner_private/control/',dir=root+'operators/'+owner+'/requests/',assign=root+'conductor_assignments/',lock=root+'operators/'+owner+'/duty/'+bus;
const id=require('./agent-original.cjs').id;
const uuid=()=>require('node:crypto').randomUUID();
const need=v=>{if(!v)throw Error('Refresh conductor list and check permissions')};
const good=x=>x&&!x.disabled&&!x.revoked&&!x.revokedAt&&!x.demoOnly;
const valid=(r,target)=>good(r)&&r.kind==='conductor'&&r.ownerId===owner&&r.busId===bus&&r.by===target;
function forBus(ctx){
 const {db,tx,get,query,auth,uid,target,admin,e}=ctx;
 const update=(p,v)=>tx.update(db.doc(p),v);
 const readLock=async()=>await get(lock)||{current:null,revision:'initial'};
 async function list(){
  const l=await readLock();
  const records=await query(dir.slice(0,-1),'kind','conductor',200);
  const rows=records.filter(r=>valid(r,target)&&['pending','active','standby'].includes(r.state))
   .map(({key,email,state,date,isReturnTrip,mode})=>({key,email,state,date,isReturnTrip,mode}));
  return {rows,revision:l.revision,roster:true};
 }
 async function read(key){
  const r=await get(dir+id(key));
  need(valid(r,target)&&r.key===key&&r.approvedBy===e.SHIVOM_ADMIN_UID&&['active','standby'].includes(r.state));
  const a=await get(assign+id(r.uid));
  need(a?.uid===r.uid&&a.requestKey===key&&a.busId===bus&&a.ownerId===owner&&a.approvedBy===r.approvedBy&&a.active===(r.state==='active'));
  return {r,a};
 }
 async function approve(r,scope){
  need(admin&&r.state==='pending'&&valid(r,target)&&scope.approvedBy===uid);
  const revision=uuid();
  tx.set(db.doc(assign+scope.uid),{...scope,mode:'roster',active:false,revision});
  update('users/'+scope.uid,{role:'conductor',conductorOn:false,conductorRevision:revision});
  update(dir+r.key,{state:'standby',uid:scope.uid,approvedBy:uid,mode:'roster',date:null,isReturnTrip:null});
  return {};
 }
 function write(r,on,revision,remove=false){
  const state=remove?'removed':on?'active':'standby';
  const audit={changedBy:uid,changedAt:new Date().toISOString(),revision};
  update(dir+r.key,{...audit,state,mode:'roster',date:null,isReturnTrip:null});
  update(assign+r.uid,{...audit,mode:'roster',active:on,removed:remove,date:null,isReturnTrip:null});
  update('users/'+r.uid,{conductorOn:on,conductorRevision:revision});
 }
 async function change(q){
  const remove=q.action==='remove',on=q.action==='activate';
  need((!admin||remove)&&(uid===target||admin));
  const l=await readLock();
  need(remove||q.revision===l.revision);
  const {r,a}=await read(q.key);
  const revision=uuid();
  if(!on){
   need(remove||a.active);
   if(a.active)need(l.current===r.key||(!l.current&&a.mode!=='roster'));
   write(r,false,revision,remove);
   if(a.active)tx.set(db.doc(lock),{current:null,revision});
   return {};
  }
  need(!a.active&&a.mode==='roster'&&good(a)&&!a.removed&&r.state==='standby');
  const u=await get('users/'+r.uid);
  need(good(u)&&u.active!==false&&u.role==='conductor'&&u.conductorOn===false&&u.conductorRevision===a.revision&&!u.partnerPanel);
  need(!await get('partner_access/'+r.uid)&&!await get('partner_agents/'+r.uid));
  const acc=await auth.getUser(r.uid);
  need(acc.uid===r.uid&&!acc.disabled&&acc.email===u.email&&acc.email.toLowerCase()===r.email&&acc.providerData.some(p=>p.providerId==='password'));
  // Serialize all switches and include pre-upgrade trip assignments in the same transaction.
  const active=(await query(root+'conductor_assignments','busId',bus,200)).filter(x=>x.active===true);
  const previous=[];
  for(const x of active){
   const old=await read(x.requestKey);
   need(old.r.uid===x.uid&&old.r.uid!==r.uid&&old.a.active);
   previous.push(old.r);
  }
  need(!l.current||previous.some(p=>p.key===l.current));
  for(const old of previous)write(old,false,revision);
  write(r,true,revision);
  tx.set(db.doc(lock),{current:r.key,revision});
  return {};
 }
 async function grant(profile,revision){
  const l=await readLock();
  need(l.current&&l.revision===revision&&profile.role==='conductor'&&profile.conductorOn===true&&profile.conductorRevision===revision);
  const {r,a}=await read(l.current);
  need(r.uid===uid&&good(a)&&a.mode==='roster'&&!a.removed&&a.active&&a.revision===revision&&r.revision===revision);
  need(!await get('partner_access/'+uid)&&!await get('partner_agents/'+uid));
  return {uid,revision,key:r.key};
 }
 return {list,approve,change,grant};
}
module.exports={forBus};
