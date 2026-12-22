'use strict';
// Read-only journey routing. A mode is a UI hint, never a sale/cutover permit.
const {isDeepStrictEqual:eq}=require('node:util');
const {validLocalServiceDate}=require('./overnight_booking_core');
const {assertLegacyWritable}=require('./inventory-mode.cjs');
const {assertApproved}=require('./segment-production-scope.cjs');
const {isFixtureBus}=require('./booking-domain.cjs');
const route='/trip-inventory-mode';
const keyOk=k=>typeof k==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(k);
function parse(raw){
 if(!raw||Array.isArray(raw)||Object.keys(raw).sort().join(',')!=='busId,date,isReturnTrip'||!keyOk(raw.busId)||isFixtureBus(raw.busId)||!validLocalServiceDate(raw.date)||raw.date.startsWith('2099-')||typeof raw.isReturnTrip!=='boolean')throw Error('Invalid trip');
 const key=raw.busId+'_'+raw.date+(raw.isReturnTrip?'_return':'');
 if(!keyOk(key))throw Error('Invalid journey key');return {...raw,key};
}
// Explicit server allowlist, NOT an activation switch. Empty or malformed means no approved segment scope.
function configuredApprovedJourneys(env=process.env){
 const raw=env.BUSYATRA_SEGMENT_APPROVED_JOURNEYS;
 if(raw==null||raw==='')return [];
 if(typeof raw!=='string')throw Error('Invalid approval list');
 const keys=raw.split(',').map(v=>v.trim());
 if(keys.length>1000||new Set(keys).size!==keys.length)throw Error('Invalid approval list');
 for(const key of keys){const m=/^(.+)_(\d{4}-\d{2}-\d{2})(_return)?$/.exec(key);if(!m||parse({busId:m[1],date:m[2],isReturnTrip:!!m[3]}).key!==key)throw Error('Invalid approval list');}
 return keys;
}
function classify({q,bus,parent,journal,releaseReady=()=>false,approvedJourney=()=>[]}){
 if(!bus||isFixtureBus(q.busId,bus))return 'blocked';
 if(parent&&(parent.busId!=null&&parent.busId!==q.busId||parent.scheduleDate!=null&&parent.scheduleDate!==q.date||parent.isReturnTrip!=null&&parent.isReturnTrip!==q.isReturnTrip||parent.journeyKey!=null&&parent.journeyKey!==q.key))return 'blocked';
 let legacy=true;try{assertLegacyWritable(parent);}catch{legacy=false;}
 if(legacy){
  // Rolled back unsold trip may use its old writer; all other orphan journals require review.
  return !journal||(parent&&journal.schemaVersion===2&&journal.localOnly===false&&journal.state==='production_rolled_back'&&journal.journeyKey===q.key)?'legacy':'blocked';
 }
 if(parent?.inventorySchemaVersion!==2||parent.segmentInventoryEnabled!==true||parent.inventoryMigrationState!=='segment_production_cash_v1'||parent.busId!==q.busId||parent.scheduleDate!==q.date||parent.isReturnTrip!==q.isReturnTrip||parent.journeyKey!==q.key||parent.serviceStatus!=='scheduled'||![true,false].includes(parent.salesStarted)||!parent.segmentBusSnapshot||isFixtureBus(q.busId,parent.segmentBusSnapshot)||!Array.isArray(parent.segmentTemplates))return 'blocked';
 if(journal?.schemaVersion!==2||journal.localOnly!==false||journal.state!=='production_cash_v1'||journal.journeyKey!==q.key||journal.active?.salesStarted!==false||!eq({...parent,salesStarted:false},journal.active))return 'blocked';
 try{if(releaseReady()!==true)return 'blocked';assertApproved(approvedJourney,q.key);}catch{return 'blocked';}
 return 'segment';
}
async function readMode(db,raw,opts={}){
 if(db?.projectId!=='bus-yatra-3dc11'||process.env.FIRESTORE_EMULATOR_HOST||process.env.FIREBASE_AUTH_EMULATOR_HOST)throw Error('Environment unavailable');
 const q=parse(raw);
 return db.runTransaction(async tx=>{
  const read=async p=>{const s=await tx.get(db.doc(p));return s.exists?s.data():null;};
  const bus=await read('buses/'+q.busId),parent=await read('journeys/'+q.key),journal=await read('inventory_migrations/'+q.key);
  const mode=classify({q,bus,parent,journal,...opts});
  return {busId:q.busId,date:q.date,isReturnTrip:q.isReturnTrip,journeyKey:q.key,mode};
 },{readOnly:true});
}
function register(app,{db,authMiddleware,releaseReady,approvedJourney}){
 app.post(route,authMiddleware,async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  if(req.firebaseUser?.firebase?.sign_in_provider!=='password')return res.status(403).json({success:false});
  if(!req.is('application/json')||Object.keys(req.query??{}).length)return res.status(400).json({success:false});
  try{return res.json({success:true,...await readMode(db,req.body,{releaseReady,approvedJourney})});}catch{return res.status(409).json({success:false,code:'TRIP_INVENTORY_REVIEW_REQUIRED'});}
 });
}
module.exports={parse,configuredApprovedJourneys,classify,readMode,register,route};
