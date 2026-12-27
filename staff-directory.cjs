'use strict';
const base='partner_private/control/';
const valid=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const need=v=>{if(!v)throw Error('Directory unavailable')};
const clean=v=>typeof v==='string'?v.trim().replace(/[\x00-\x1f\x7f]/g,' ').slice(0,100):'';
async function lookup(opts,actor,q){
 const {db,enabled,superAdminUids,identity}=opts;
 need(enabled()&&valid(actor)&&superAdminUids().includes(actor));
 need(q&&Object.keys(q).sort().join(',')==='kind,query'&&typeof q.query==='string'&&q.query.length<=160);
 const {kind}=q,s=q.query.trim();
 need(['saved','bus','unmapped','mapped','partner','new','assign','agent','conductor'].includes(kind));
 const people=['new','assign','agent','conductor','partner'].includes(kind);
 if(people)need(s.length>=2);
 const rows=await db.runTransaction(async tx=>{
  const read=async k=>(await tx.get(db.doc(k))).data();
  const gate=await read('users/'+actor);
  need(enabled()&&superAdminUids().includes(actor)&&gate?.role==='admin'&&!gate.disabled&&gate.active!==false&&!gate.revoked&&!gate.revokedAt&&!await read('partner_access/'+actor));
  if(kind==='saved')return saved(tx,db,read,s);
  const out=[];
  if(!people){
   let query=db.collection('buses');
   if(s) query=query.where('busName','>=',s).where('busName','<=',s+'\uf8ff');
   const docs=(await tx.get(query.limit(101))).docs;
   for(const d of docs.slice(0,100)){
    const b=d.data();if(!valid(d.id)||require('./booking-domain.cjs').isFixtureBus(d.id,b))continue;
    const m=await read(base+'bus_mappings/'+d.id);
    if(kind==='unmapped'&&m)continue;
    if(kind==='mapped'&&!(m?.active===true&&m.busId===d.id))continue;
    const plate=clean(b.busNumber||b.registrationNumber||b.vehicleNumber);
    out.push({id:d.id,title:clean(b.busName||b.name)||'Bus',detail:[clean(b.from),clean(b.to)].filter(Boolean).join(' → ')+(plate?' • '+plate:'')+' • '+d.id.slice(-6)});
   }
   return {items:out,more:docs.length>100};
  }
  const matches=new Map();
  const queries=s.includes('@')?[['email',s],['email',s.toLowerCase()]]:[['name',s],['fullName',s],['displayName',s]];
  for(const [field,value] of queries){
   const docs=(await tx.get(db.collection('users').where(field,'==',value).limit(11))).docs;
   need(docs.length<=10);for(const d of docs)matches.set(d.id,d.data());
  }
  for(const [uid,u] of matches){
   if(!valid(uid)||uid===actor||superAdminUids().includes(uid)||!u.email)continue;
   const m=await read('partner_access/'+uid),ag=await read('partner_agents/'+uid),c=await read(base+'conductor_assignments/'+uid);
   let id=uid;
   if(kind==='partner'){
    if(u.role!=='customer'||m?.uid!==uid||m.kind!=='owner'||m.active!==true||!valid(m.ownerId))continue;
    const op=await read(base+'operators/'+m.ownerId);
    if(op?.ownerUid!==uid||op.active!==true||op.ownerId!==m.ownerId)continue;
    id=m.ownerId;
   }else if(kind==='agent'){
    if(m?.uid!==uid||m.kind!=='agent'||m.active!==true||ag?.uid!==uid||ag.active!==true)continue;
   }else if(kind==='conductor'){
    if(c?.uid!==uid||c.active!==true||u.role!=='conductor')continue;
   }else{
    if(m||ag)continue;
    if(c){if(kind!=='assign'||u.role!=='conductor'||c.uid!==uid||c.active!==false)continue}
    else if(u.role!=='customer'||(await tx.get(db.collection('bookings').where('userId','==',uid).limit(1))).size)continue;
   }
   out.push({uid,id,title:clean(u.name||u.fullName||u.displayName)||'Staff account',detail:clean(u.email)});
  }
  return {items:out,more:false};
 });
 if(!people)return rows;
 const result=[];
 for(const item of rows.items){
  if(['new','assign'].includes(kind)){
    const u=await identity(item.uid);
    if(!u||u.disabled||u.uid!==item.uid||u.phoneNumber||u.email!==item.detail||!u.providerData?.some(d=>d.providerId==='password'))continue;
  }
  const {uid,...safe}=item;result.push(safe);
 }
 return {items:result,more:false};
}
function register(app,opts){
 app.post('/admin/staff-directory',opts.authMiddleware,async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  try{
   need(require('./auth-policy.cjs').passwordOrAuthorizedPhone(req.firebaseUser));
   const result=await lookup(opts,req.firebaseUser.uid,req.body);
   return res.json({success:true,...result});
  }catch{return res.status(403).json({success:false})}
 });
}
module.exports={lookup,register};
async function saved(tx,db,read,kind){
 const rows=[];
 const all=async path=>{
  const docs=(await tx.get(db.collection(path).limit(101))).docs;
  need(docs.length<=100);return docs;
 };
 const person=async uid=>{
  need(valid(uid));
  const u=await read('users/'+uid);need(u&&u.role!=='admin');
  return {name:clean(u.name||u.fullName||u.displayName)||'Staff account',email:clean(u.email)};
 };
 const busName=async id=>{
  need(valid(id));const b=await read('buses/'+id);
  return clean(b?.busName||b?.name)||'Unknown bus';
 };
 if(kind==='owner'){
  const buses=new Map();
  for(const d of await all(base+'bus_mappings')){
   const m=d.data();if(!m.active)continue;
   need(d.id===m.busId&&valid(m.ownerId));
   if(!buses.has(m.ownerId))buses.set(m.ownerId,[]);
   buses.get(m.ownerId).push(await busName(d.id));
  }
  for(const d of await all(base+'operators')){
   const o=d.data();if(d.id===require("./own.cjs").owner&&require("./own.cjs").internal(o))continue;need(o.ownerId===d.id&&valid(d.id)&&valid(o.ownerUid));
   const mem=await read('partner_access/'+o.ownerUid);
   need(mem?.kind==='owner'&&mem.uid===o.ownerUid&&mem.ownerId===d.id);
   const policy=valid(o.policyVersion)?await read(base+'operators/'+d.id+'/policies/'+o.policyVersion):null;
   const rate=x=>Number.isInteger(x)&&x>=0&&x<=10000?(x/100)+'%':'Unavailable';
   const p=policy?.active===true&&policy.ownerId===d.id&&policy.version===o.policyVersion?policy:null;
   const names=buses.get(d.id)||[];
   rows.push({...await person(o.ownerUid),active:o.active===true&&mem.active===true,
    detail:'Buses: '+(names.sort().join(', ')||'None assigned')+'\nPlatform: '+rate(p?.platformBps)+'   •   Agent: '+rate(p?.defaultAgentBps)});
  }
 }else if(kind==='agent'){
  for(const d of await all('partner_agents')){
   const m=d.data();need(m.uid===d.id&&valid(d.id));
   const mem=await read('partner_access/'+d.id);
   need(mem?.uid===d.id&&mem.kind==='agent');
   rows.push({...await person(d.id),active:m.active===true&&mem.active===true,detail:'Counter agent'});
  }
 }else{
  need(kind==='assign');
  for(const d of await all(base+'conductor_assignments')){
   const c=d.data();need(c.uid===d.id&&valid(d.id));
   rows.push({...await person(d.id),active:c.active===true,
    detail:await busName(c.busId)+' • '+clean(c.date)+' • '+(c.isReturnTrip?'Return':'Onward')});
  }
 }
 return {items:rows.sort((a,b)=>Number(b.active)-Number(a.active)||a.name.localeCompare(b.name)),more:false};
}
