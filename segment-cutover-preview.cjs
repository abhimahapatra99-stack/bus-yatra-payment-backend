'use strict';
const {assertApproved}=require('./segment-production-scope.cjs');
// Public preview remains read-only. Internal inventory preparation is emulator-only.
const {isDeepStrictEqual:eq}=require('node:util');
const {validLocalServiceDate,resolveApprovedBoarding}=require('./overnight_booking_core');
const {orderedBusStops}=require('./route_timing_review');
const {segmentConfiguration}=require('./timetable_approval_v2');
const {assertLegacyWritable}=require('./inventory-mode.cjs');
const {splitFare}=require('./commission.cjs');
const {isFixtureBus}=require('./booking-domain.cjs');
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(v);
const denied=()=>{throw Error('Preview access denied');};
const privateBase='partner_private/control/';
function parse(q){
 if(!q||Object.keys(q).sort().join(',')!=='busId,date,isReturnTrip'||!id(q.busId)||q.busId.startsWith('migration_demo_')||!validLocalServiceDate(q.date)||q.date.startsWith('2099-')||typeof q.isReturnTrip!=='boolean')throw Error('Invalid trip');
 return {...q,key:q.busId+'_'+q.date+(q.isReturnTrip?'_return':'')};
}
function scopedHistory(data,q){
 // A record explicitly referring to this journey blocks even if cancelled.
 if(data.journeyKey===q.key)return true;
 if(data.busId!==q.busId)return true; // inconsistent query result: fail closed
 const dates=[data.journeyDateString,typeof data.journeyDate==='string'?data.journeyDate:undefined,data.scheduleDate].filter(v=>v!=null);
 if(!dates.length||dates.some(v=>!validLocalServiceDate(v)||v!==dates[0])||typeof data.isReturnTrip!=='boolean')return true;
 const key=q.busId+'_'+dates[0]+(data.isReturnTrip?'_return':'');
 if(data.journeyKey!=null&&data.journeyKey!==key)return true;
 return key===q.key;
}
function authorize({enabled,superAdminUids},actor){
 if(!enabled()||!id(actor)||!superAdminUids().includes(actor))denied();
}
async function actorCheck(db,tx,actor,opts){
 const get=async p=>{const s=await tx.get(db.doc(p));return s.exists?s.data():null;};
 authorize(opts,actor);
 if((await get('users/'+actor))?.role!=='admin'||await get('partner_access/'+actor))denied();
 return get;
}
async function historyCheck(db,tx,q){
 const blockers=[];
 for(const name of ['bookings','razorpay_orders','payment_recovery']){
  const exact=await tx.get(db.collection(name).where('journeyKey','==',q.key).limit(1));
  const history=await tx.get(db.collection(name).where('busId','==',q.busId).limit(1001));
  if(exact.size||history.size>1000||history.docs.some(d=>scopedHistory(d.data(),q)))blockers.push('HISTORY_OR_UNSCOPED_EVIDENCE:'+name);
 }
 return blockers;
}
async function inspect(db,tx,actor,q,opts,prepared=null,localPreparation=false){
   const get=await actorCheck(db,tx,actor,opts);
   const ms=opts.now(); if(!Number.isSafeInteger(ms))throw Error('Invalid clock');
   const bus=await get('buses/'+q.busId),base='journeys/'+q.key,parent=await get(base),blockers=[];
   // Internal preparation already verifies the dedicated emulator; public preview remains real-bus only.
   const localFixture=localPreparation&&/^local_cutover_fixture(?:_[a-z0-9]+)?$/.test(q.busId)&&!isFixtureBus('',bus);
   if(!bus||(isFixtureBus(q.busId,bus)&&!localFixture))throw Error('Real bus required');
   const ss=await tx.get(db.collection('buses/'+q.busId+'/seats').limit(61));
   const config=segmentConfiguration({bus,seatDocs:ss.docs.map(d=>({...d.data(),id:d.id}))});
   if(!config.configurationReady)blockers.push('CONFIGURATION_INVALID');
   const stops=orderedBusStops(bus);
   const r=stops&&resolveApprovedBoarding(bus,q.busId,q.isReturnTrip?stops.at(-1):stops[0],q.isReturnTrip?stops[0]:stops.at(-1),q.date);
   if(!r?.ok||r.journeyKey!==q.key||Date.parse(r.boardingAt)<=ms)blockers.push('FUTURE_APPROVED_TRIP_REQUIRED');
   if(!parent||parent.busId!==q.busId||parent.scheduleDate!==q.date||parent.isReturnTrip!==q.isReturnTrip||parent.serviceStatus!=='scheduled'||(parent.journeyKey!=null&&parent.journeyKey!==q.key))blockers.push('PUBLISHED_TRIP_REQUIRED');
   if(parent?.salesStarted!=null&&parent.salesStarted!==false)blockers.push('SALES_STARTED');
   try{assertLegacyWritable(prepared?prepared.original:parent);}catch{blockers.push('INVENTORY_MODE_CONFLICT');}
   for(const name of (prepared?['seats','seat_status']:['seats','seat_status','segment_seats','segment_seat_status']))if((await tx.get(db.collection(base+'/'+name).limit(1))).size)blockers.push('INVENTORY_PRESENT:'+name);
   blockers.push(...await historyCheck(db,tx,q));
   for(const name of (prepared?['inventory_migration_rehearsals']:['inventory_migration_rehearsals','inventory_migrations']))if(await get(name+'/'+q.key))blockers.push('MIGRATION_RECORD_PRESENT');
   const map=await get(privateBase+'bus_mappings/'+q.busId);
   const owner=id(map?.ownerId)?await get(privateBase+'operators/'+map.ownerId):null;
   const policy=id(owner?.policyVersion)?await get(privateBase+'operators/'+map.ownerId+'/policies/'+owner.policyVersion):null;
   try{
    if(map?.busId!==q.busId||map.active!==true||owner?.ownerId!==map.ownerId||owner.active!==true||!id(owner.ownerUid)||policy?.ownerId!==map.ownerId||policy.version!==owner.policyVersion||policy.active!==true)throw Error('mapping');
    await (async()=>{const u=await get('users/'+owner.ownerUid),m=await get('partner_access/'+owner.ownerUid);if(u?.role!=='customer'||m?.uid!==owner.ownerUid||m.kind!=='owner'||m.ownerId!==map.ownerId||m.active!==true)throw Error('membership');})();
    splitFare({farePaise:1,platformBps:policy.platformBps,agentBps:policy.defaultAgentBps,channel:'agent_counter'});
   }catch{blockers.push('OPERATOR_POLICY_INVALID');}
   const summary={journeyKey:q.key,readOnly:true,observedChecksClear:blockers.length===0,blockers,activeSeats:config.activeSeats,farePairsChecked:config.farePairsChecked,farePairsMissing:config.farePairsMissing,productionActivated:false,activationAuthorized:false,paymentChecked:false,requiresAtomicRecheck:true};
   return {summary,parent,bus,templates:ss.docs.map(d=>({...d.data(),id:d.id})).sort((a,b)=>a.id.localeCompare(b.id)),seatIds:ss.docs.map(d=>d.id).sort(),map,owner,policy};
}
function service(db,{enabled=()=>false,superAdminUids=()=>[],now=Date.now}={}){
 const opts={enabled,superAdminUids,now};
 return async function preview(actor,raw){
  authorize(opts,actor); const q=parse(raw);
  return db.runTransaction(async tx=>(await inspect(db,tx,actor,q,opts)).summary);
 };
}
// Deliberately not registered as an HTTP route. No production DB is accepted.
// Prepared inventory blocks BOTH whole-trip and demo segment writers; never sells seats.
function preparation(db,{enabled=()=>false,superAdminUids=()=>[],now=Date.now}={}){
 const opts={enabled,superAdminUids,now};
 const guard=()=>{
  if(db?.projectId!=='demo-busyatra-m34'||process.env.GCLOUD_PROJECT!=='demo-busyatra-m34'||process.env.FIRESTORE_EMULATOR_HOST!=='127.0.0.1:18789'||process.env.FIREBASE_AUTH_EMULATOR_HOST!=='127.0.0.1:19099')throw Error('Dedicated local emulator required');
 };
 const record=(q,seatId)=>({schemaVersion:1,journeyKey:q.key,seatId,segments:[]});
 const collections=['segment_seats','segment_seat_status'];
 const journal=q=>'inventory_migrations/'+q.key;
 const parentPath=q=>'journeys/'+q.key;
 async function prepare(actor,raw){
  guard();authorize(opts,actor);const q=parse(raw);
  return db.runTransaction(async tx=>{
   guard();const {summary,parent,seatIds}=await inspect(db,tx,actor,q,opts,null,true);
   if(!summary.observedChecksClear)throw Error('Preparation blocked: '+summary.blockers.join(','));
   const prepared={...parent,journeyKey:q.key,inventorySchemaVersion:2,segmentInventoryEnabled:false,inventoryMigrationState:'segment_prepared_local'};
   const backup={schemaVersion:1,localOnly:true,journeyKey:q.key,state:'prepared',original:parent,prepared,seatIds};
   for(const name of collections)for(const seat of seatIds)tx.create(db.doc(parentPath(q)+'/'+name+'/'+seat),record(q,seat));
   tx.create(db.doc(journal(q)),backup);
   tx.set(db.doc(parentPath(q)),prepared);
   return {journeyKey:q.key,preparedSeats:seatIds.length,productionActivated:false,activationAuthorized:false,localOnly:true};
  });
 }
 async function rollback(actor,raw){
  guard();authorize(opts,actor);const q=parse(raw);
  return db.runTransaction(async tx=>{
   guard();const get=await actorCheck(db,tx,actor,opts);
   const backup=await get(journal(q)),parent=await get(parentPath(q));
   if(backup?.schemaVersion!==1||backup.localOnly!==true||backup.journeyKey!==q.key||backup.state!=='prepared'||!Array.isArray(backup.seatIds)||!backup.seatIds.length||backup.seatIds.length>60||backup.seatIds.some(s=>!id(s))||new Set(backup.seatIds).size!==backup.seatIds.length)throw Error('Missing exact local backup');
   if(!backup.original||backup.original.busId!==q.busId||backup.original.scheduleDate!==q.date||backup.original.isReturnTrip!==q.isReturnTrip||backup.original.serviceStatus!=='scheduled')throw Error('Original trip mismatch');
   assertLegacyWritable(backup.original);
   const expected={...backup.original,journeyKey:q.key,inventorySchemaVersion:2,segmentInventoryEnabled:false,inventoryMigrationState:'segment_prepared_local'};
   if(!eq(expected,backup.prepared)||!eq(parent,expected))throw Error('Prepared parent changed');
   if((await historyCheck(db,tx,q)).length||await get('inventory_migration_rehearsals/'+q.key))throw Error('Booking or migration evidence present');
   for(const name of ['seats','seat_status'])if((await tx.get(db.collection(parentPath(q)+'/'+name).limit(1))).size)throw Error('Legacy inventory present');
   for(const name of collections){
    const snap=await tx.get(db.collection(parentPath(q)+'/'+name).limit(61));
    if(snap.size!==backup.seatIds.length||snap.docs.some(d=>!backup.seatIds.includes(d.id)||!eq(d.data(),record(q,d.id))))throw Error('Prepared inventory changed');
   }
   for(const name of collections)for(const seat of backup.seatIds)tx.delete(db.doc(parentPath(q)+'/'+name+'/'+seat));
   tx.set(db.doc(parentPath(q)),backup.original);
   tx.set(db.doc(journal(q)),{...backup,state:'rolled_back'});
   return {journeyKey:q.key,rolledBack:true,productionActivated:false,activationAuthorized:false,localOnly:true};
  });
 }
 // Internal local cash rehearsal only; not a production cutover or an HTTP route.
 async function openCashRehearsal(actor,raw){
  guard();authorize(opts,actor);const q=parse(raw);
  if(process.env.BUSYATRA_PREPARED_CASH_REHEARSAL!=='true'||!/^local_cutover_fixture(?:_[a-z0-9]+)?$/.test(q.busId))throw Error('Local cash fixture required');
  return db.runTransaction(async tx=>{
   guard();if(process.env.BUSYATRA_PREPARED_CASH_REHEARSAL!=='true')throw Error('Local cash rehearsal disabled');const get=await actorCheck(db,tx,actor,opts),backup=await get(journal(q));
   if(backup?.schemaVersion!==1||backup.localOnly!==true||backup.journeyKey!==q.key||backup.state!=='prepared'||!backup.original||!Array.isArray(backup.seatIds))throw Error('Exact prepared backup required');
   const expected={...backup.original,journeyKey:q.key,inventorySchemaVersion:2,segmentInventoryEnabled:false,inventoryMigrationState:'segment_prepared_local'};
   const {summary,parent,bus,templates,seatIds}=await inspect(db,tx,actor,q,opts,backup,true);
   if(!summary.observedChecksClear||!eq(parent,expected)||!eq(backup.prepared,expected)||!eq(backup.seatIds,seatIds)||!seatIds.length||seatIds.length>60)throw Error('Prepared readiness changed');
   for(const name of collections){const snap=await tx.get(db.collection(parentPath(q)+'/'+name).limit(61));if(snap.size!==seatIds.length||snap.docs.some(d=>!seatIds.includes(d.id)||!eq(d.data(),record(q,d.id))))throw Error('Prepared inventory changed');}
   const active={...expected,segmentInventoryEnabled:true,inventoryMigrationState:'segment_prepared_cash_local',segmentBusSnapshot:bus,segmentTemplates:templates};
   tx.set(db.doc(parentPath(q)),active);tx.set(db.doc(journal(q)),{...backup,state:'cash_rehearsal',active,actor});
   return {journeyKey:q.key,localOnly:true,syntheticOnly:true,productionActivated:false};
  });
 }
 return {prepare,rollback,openCashRehearsal};
}
function register(app,opts){app.post('/admin/segment-cutover-preview',opts.authMiddleware,async(req,res)=>{
 res.set('Cache-Control','no-store, max-age=0');
 if(!opts.enabled()||!opts.db)return res.status(503).json({success:false,message:'Segment readiness preview disabled'});
 if(req.firebaseUser?.firebase?.sign_in_provider!=='password')return res.status(403).json({success:false,message:'Admin password login required'});
 try{return res.json({success:true,...await service(opts.db,opts)(req.firebaseUser.uid,req.body)});}catch{return res.status(409).json({success:false,message:'Preview denied or requires review'});}
});}
// Internal production-format cutover candidate. NOT mounted in index. A preview
// is never a permit. The release operator must separately approve one trip and
// the environment; only a fresh atomic read can create the writer's journal.
function productionCutover(db,{releaseReady=()=>false,approvedJourney=()=>null,superAdminUids=()=>[],now=Date.now,env=process.env}={}){
 const opts={enabled:releaseReady,superAdminUids,now};
 const guard=q=>{if(db?.projectId!=='bus-yatra-3dc11'||env.FIRESTORE_EMULATOR_HOST||env.FIREBASE_AUTH_EMULATOR_HOST||process.env.FIRESTORE_EMULATOR_HOST||process.env.FIREBASE_AUTH_EMULATOR_HOST||env.BUSYATRA_PRODUCTION_SEGMENT_CUTOVER_CANDIDATE!=='true'||releaseReady()!==true||!id(q.key))throw Error('Production cutover disabled or trip not approved');assertApproved(approvedJourney,q.key);};
 const actor=t=>{if(t?.firebase?.sign_in_provider!=='password'||!id(t.uid))denied();return t.uid;};
 const parent=q=>'journeys/'+q.key,journal=q=>'inventory_migrations/'+q.key;
 const names=['segment_seats','segment_seat_status'];
 const record=(q,seatId)=>({schemaVersion:1,journeyKey:q.key,seatId,segments:[]});
 async function noClosed(tx,q){if((await tx.get(db.collection('segment_closed_requests').where('journeyKey','==',q.key).limit(1))).size)throw Error('Prior closed request evidence');}
 async function activate(token,raw){const q=parse(raw),uid=actor(token);guard(q);
  return db.runTransaction(async tx=>{guard(q);const x=await inspect(db,tx,uid,q,opts);if(!x.summary.observedChecksClear)throw Error('Cutover requires review: '+x.summary.blockers.join(','));await noClosed(tx,q);
   const active={...x.parent,journeyKey:q.key,inventorySchemaVersion:2,segmentInventoryEnabled:true,inventoryMigrationState:'segment_production_cash_v1',salesStarted:false,segmentBusSnapshot:x.bus,segmentTemplates:x.templates};
   const j={schemaVersion:2,localOnly:false,state:'production_cash_v1',journeyKey:q.key,active,original:x.parent,ownerId:x.map.ownerId,policyVersion:x.policy.version,policySnapshot:x.policy,seatIds:x.seatIds,activatedBy:uid,activatedAtMs:now()};
   // Reject oversized snapshots rather than approach Firestore's document limit.
   if(Buffer.byteLength(JSON.stringify(active))>350000||Buffer.byteLength(JSON.stringify(j))>700000)throw Error('Cutover snapshot too large');
   guard(q);for(const n of names)for(const seat of x.seatIds)tx.create(db.doc(parent(q)+'/'+n+'/'+seat),record(q,seat));
   tx.create(db.doc(journal(q)),j);tx.set(db.doc(parent(q)),active);return {journeyKey:q.key,preparedSeats:x.seatIds.length,state:j.state};
  });
 }
 async function rollback(token,raw){const q=parse(raw),uid=actor(token);guard(q);
  return db.runTransaction(async tx=>{guard(q);const get=await actorCheck(db,tx,uid,opts),j=await get(journal(q)),p=await get(parent(q));
   if(j?.schemaVersion!==2||j.localOnly!==false||j.state!=='production_cash_v1'||j.journeyKey!==q.key||!j.original||!j.active||j.active.salesStarted!==false||!eq(p,j.active)||!Array.isArray(j.seatIds)||!j.seatIds.length||j.seatIds.length>60||j.seatIds.some(s=>!id(s))||new Set(j.seatIds).size!==j.seatIds.length)throw Error('Exact unsold cutover required');
   if(j.original.busId!==q.busId||j.original.scheduleDate!==q.date||j.original.isReturnTrip!==q.isReturnTrip||j.original.serviceStatus!=='scheduled'||(j.original.salesStarted!=null&&j.original.salesStarted!==false))throw Error('Original journey mismatch');
   assertLegacyWritable(j.original);
   const expected={...j.original,journeyKey:q.key,inventorySchemaVersion:2,segmentInventoryEnabled:true,inventoryMigrationState:'segment_production_cash_v1',salesStarted:false,segmentBusSnapshot:j.active.segmentBusSnapshot,segmentTemplates:j.active.segmentTemplates};
   if(!eq(j.active,expected)||!Array.isArray(j.active.segmentTemplates)||!eq(j.active.segmentTemplates.map(t=>t.id).sort(),[...j.seatIds].sort()))throw Error('Cutover snapshot mismatch');
   if((await historyCheck(db,tx,q)).length||await get('inventory_migration_rehearsals/'+q.key))throw Error('Sale or migration evidence exists');await noClosed(tx,q);
   for(const n of ['seats','seat_status'])if((await tx.get(db.collection(parent(q)+'/'+n).limit(1))).size)throw Error('Legacy inventory present');
   for(const n of names){const s=await tx.get(db.collection(parent(q)+'/'+n).limit(61));if(s.size!==j.seatIds.length||s.docs.some(d=>!j.seatIds.includes(d.id)||!eq(d.data(),record(q,d.id))))throw Error('Prepared inventory changed');}
   guard(q);for(const n of names)for(const seat of j.seatIds)tx.delete(db.doc(parent(q)+'/'+n+'/'+seat));tx.set(db.doc(parent(q)),j.original);tx.set(db.doc(journal(q)),{...j,state:'production_rolled_back',rolledBackBy:uid,rolledBackAtMs:now()});return {journeyKey:q.key,state:'production_rolled_back'};
  });
 }
 return Object.freeze({activate,rollback});
}
module.exports={service,register,preparation,productionCutover};
