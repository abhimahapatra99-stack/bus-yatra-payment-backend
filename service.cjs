'use strict';
const {isDeepStrictEqual:eq}=require('node:util');
const project='demo-busyatra-m34';
function requireOk(b,m){if(!b)throw Error(m)}
function guard(db){
 requireOk(db.projectId===project&&process.env.GCLOUD_PROJECT===project&&process.env.FIRESTORE_EMULATOR_HOST==='127.0.0.1:18789'&&process.env.FIREBASE_AUTH_EMULATOR_HOST==='127.0.0.1:19099','local emulator only');
}
function layout(type,lower,upper,windowFirst=true){
 requireOk(['2+1 Seater','2+2 Seater','2+1 Seater + Sleeper','2+2 Seater + Sleeper'].includes(type)&&Number.isSafeInteger(lower)&&Number.isSafeInteger(upper)&&lower>=1&&upper>=0&&lower+upper<=60&&(type.includes('Sleeper')||upper===0),'invalid capacity');
 const w=type.startsWith('2+2')?4:3,out=[];
 for(const [deck,prefix,n,seatType] of [['lower','S',lower,'seater'],['upper','SL',upper,'sleeper']]){
  for(let i=0;i<n;i++){
   const position=w===3&&windowFirst?2-i%3:i%w,row=Math.floor(i/w),side=(w===3?['left_single','right_a','right_b']:['left_a','left_b','right_a','right_b'])[position];
   const peer=(w===3?(windowFirst?[ -1,0,1 ]:[-1,2,1]):[1,0,3,2])[position];
   const pairSeatId=peer>=0&&row*w+peer<n?prefix+(row*w+peer+1):null;
   out.push({seatId:prefix+(i+1),seatType,deck,row,position,side,pairSeatId,price:500,blocked:false,blockReason:''});
  }
 }
 return out;
}
function make(db,auth,admin){
 guard(db);
 return async function save(token,q){
  guard(db);
  const v=await auth.verifyIdToken(token,true);
  requireOk(v.uid===admin&&v.aud===project&&v.firebase?.sign_in_provider==='password','admin identity required');
  requireOk(q&&Object.keys(q).sort().join(',')==='busId,details,expected,lower,type,upper'&&/^capacity_trial_[a-zA-Z0-9]{1,32}$/.test(q.busId)&&Number.isSafeInteger(q.expected)&&q.expected>=0,'invalid request');
  const ref=db.doc('buses/'+q.busId);
  const details=require('./fields.cjs').details(q.details,q.type.includes('Sleeper'));
  
  return db.runTransaction(async tx=>{
   guard(db);
   const read=async p=>(await tx.get(db.doc(p))).data();
   requireOk((await read('users/'+admin))?.role==='admin'&&!await read('partner_access/'+admin),'role conflict');
   const old=(await tx.get(ref)).data();
   requireOk(old?old.capacityTrial===true&&old.version===q.expected&&old.manualBookingClosed===true&&!old.routeTimingLiveV2&&!old.routeTimingDraftV2:q.expected===0,'locked or stale');
   for(const n of ['journeys','bookings','razorpay_orders','refunds','payment_recovery','inventory_migrations','staging_inventory_pilots','segment_closed_requests','partner_private/control/boarding_reservations','partner_private/control/production_segment_payments']){
    const docs=await tx.get(db.collection(n).limit(201));
    requireOk(docs.size<=200&&!docs.docs.some(d=>d.id===q.busId||d.id.startsWith(q.busId+'_')||JSON.stringify(d.data()).includes(q.busId)),'history present');
   }
   const seats=await tx.get(ref.collection('seats').limit(61));
   const prior=new Map(seats.docs.map(d=>[d.id,d.data()]));
   
   requireOk(!old||old.seatOrder==null||['legacy','window_first'].includes(old.seatOrder),'unknown seat order');
   const windowFirst=!old||old.seatOrder==='window_first';
   const was=old?layout(old.busType,old.seatCapacity,old.sleeperCapacity,windowFirst):[];
   for(const t of was)t.price=t.deck==='upper'?old.sleeperPrice:old.seatPrice;
   requireOk(prior.size===was.length&&was.every(x=>{const t=prior.get(x.seatId);return t&&['seatId','seatType','deck','position','row','side','pairSeatId'].every(k=>eq(t[k],x[k]))}),'catalog mismatch');
   const rows=layout(q.type,q.lower,q.upper,windowFirst);
   for(const t of rows)t.price=t.deck==='upper'?details.sleeperPrice:details.seatPrice;
   const ids=new Set(rows.map(x=>x.seatId));
   for(const t of was)if(!ids.has(t.seatId))requireOk(eq(t,prior.get(t.seatId)),'custom seat removal');
   const next={...old,...details,seatOrder:windowFirst?'window_first':'legacy',createdAt:old?.createdAt??new Date(),updatedAt:new Date(),capacityTrial:true,manualBookingClosed:true,version:q.expected+1,busType:q.type,seatCapacity:q.lower,sleeperCapacity:q.upper,totalSeats:q.lower,totalCapacity:rows.length};
   if(old)tx.set(ref,next);else tx.create(ref,next);
   for(const t of was)if(!ids.has(t.seatId))tx.delete(ref.collection('seats').doc(t.seatId));
   for(const t of rows){
    const prev=prior.get(t.seatId);
    const {blocked,price,blockReason,...structure}=t;
    tx.set(ref.collection('seats').doc(t.seatId),prev?{...prev,...structure}:t);
   }
   return {busId:q.busId,version:next.version,totalCapacity:rows.length,seatCapacity:q.lower,sleeperCapacity:q.upper,busType:q.type};
  });
 };
}
module.exports={make,layout,guard,project};

// Only the isolated demo environment is eligible. No production override.
async function submit(db,auth,token,q){
 guard(db);
 const actor=await auth.verifyIdToken(token,true);
 requireOk(actor.uid&&actor.aud===project&&actor.firebase?.sign_in_provider==='password','admin identity required');
 return make(db,{verifyIdToken:async()=>actor},actor.uid)(token,q);
}
function register(app,db,auth){
 app.post('/admin/bus-capacity',async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  try{guard(db)}catch{return res.status(503).json({success:false})}
  const bearer=/^Bearer (\S+)$/i.exec(req.headers.authorization||'');
  if(!bearer||!req.is('application/json')||Object.keys(req.query).length)return res.status(403).json({success:false});
  try{return res.json({success:true,result:await submit(db,auth,bearer[1],req.body)})}
  catch{return res.status(409).json({success:false})}
 });
}
Object.assign(module.exports,{register,submit});
