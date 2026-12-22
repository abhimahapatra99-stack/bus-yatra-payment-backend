'use strict';
// Candidate composition only. No activation/cutover or public webhook route.
const crypto=require('node:crypto');
const {segmentPhonePath}=require('./auth-policy.cjs');
const {create}=require('./segment-production-gateway.cjs');
const fail=()=>{throw Error('Segment service unavailable or evidence requires review');};
const bid=v=>typeof v==='string'&&/^SEG_[a-f0-9]{32}$/.test(v);
const journalRoot='partner_private/control/production_segment_webhook_events/';
function journal(db,{now=Date.now}={}){return async(raw,event,reconcile)=>{
 const hash=crypto.createHash('sha256').update(raw).digest('hex'),ref=db.doc(journalRoot+hash);
 const identity={schemaVersion:1,bodyHash:hash,kind:event.kind,accountId:event.accountId,paymentId:event.paymentId,...(event.kind==='capture'?{orderId:event.orderId}:{refundId:event.refundId})};
 const cached=await db.runTransaction(async tx=>{const snap=await tx.get(ref),old=snap.exists?snap.data():null;
  if(old){for(const [k,v] of Object.entries(identity))if(old[k]!==v)fail();if(old.state==='complete')return old.outcome;if(!['received','review'].includes(old.state))fail();}
  tx.set(ref,{...identity,state:'received',firstSeenMs:old?.firstSeenMs??now(),lastAttemptMs:now()});return null;});
 if(cached)return {state:cached,replayed:true};
 let result;try{result=await reconcile();}catch(e){await finish('review','reconciliation_failed');throw e;}
 if(!result||typeof result.state!=='string')fail();
 const success=['paid','refunded','cancelled_no_refund','refund_requested','refund_creating','refund_pending'].includes(result.state);
 await finish(success?'complete':'review',success?result.state:result.state==='unmatched'?'unmatched':'reconciliation_review');return result;
 async function finish(state,outcome){await db.runTransaction(async tx=>{const s=await tx.get(ref);if(!s.exists)fail();const old=s.data();for(const [k,v] of Object.entries(identity))if(old[k]!==v)fail();if(old.state==='complete')return;tx.set(ref,{...old,state,outcome,updatedAtMs:now()});});}
};}
function tickets(writer,{secret,now=Date.now,origin='https://bus-yatra-payment-backend-1.onrender.com'}={}){
 const valid=()=>{if(typeof secret!=='string'||secret.length<32||origin!=='https://bus-yatra-payment-backend-1.onrender.com')fail();};
 const sign=(id,expiry)=>crypto.createHmac('sha256',secret).update('segment-ticket-v1|'+id+'|'+expiry).digest('hex');
 async function issue(token,raw){valid();if(!token||!raw||Object.keys(raw).join(',')!=='bookingId'||!bid(raw.bookingId))fail();const {booking:b,templates}=await writer.ticketEvidence(token,raw.bookingId);
  const expiry=Date.parse(b.route.dropoffAt);if(!Number.isSafeInteger(expiry)||expiry<=now())fail();
  return {ticket:{bookingId:b.bookingId,status:b.status,paymentStatus:b.paymentStatus,busName:b.busName,from:b.route.from,to:b.route.to,date:b.route.boardingDate,departureTime:b.route.boardingTime,arrivalDate:b.route.dropoffDate,arrivalTime:b.route.dropoffTime,busType:(templates.some(t=>t.deck==='lower'&&t.position===3)?'2+2':'2+1')+(templates.some(t=>t.seatType==='sleeper')?' Seater + Sleeper':' Seater'),gender:b.request.passengers[0].gender,passengerName:b.passengerName,mobile:b.mobile,email:b.email,total:b.total,paymentMethod:b.paymentMethod,seats:b.selectedSeats},seatLayout:templates.map(t=>({seatId:t.id,deck:t.deck,row:t.row,position:t.position,seatType:t.seatType})),verifyUrl:origin+'/v2/segment/ticket-verify?id='+b.bookingId+'&expiry='+expiry+'&token='+sign(b.bookingId,expiry)};
 }
 async function verify(raw){valid();if(!raw||Object.keys(raw).sort().join(',')!=='expiry,id,token'||!bid(raw.id)||typeof raw.expiry!=='string'||!/^\d{13}$/.test(raw.expiry)||Number(raw.expiry)<=now()||typeof raw.token!=='string'||!(/^[a-f0-9]{64}$/).test(raw.token)||!crypto.timingSafeEqual(Buffer.from(sign(raw.id,raw.expiry),'hex'),Buffer.from(raw.token,'hex')))fail();const {booking:b}=await writer.ticketEvidence(null,raw.id);if(Date.parse(b.route.dropoffAt)!==Number(raw.expiry)||Number(raw.expiry)<=now())fail();return {valid:true,bookingId:b.bookingId,status:b.status,paymentStatus:b.paymentStatus,from:b.route.from,to:b.route.to,boardingDate:b.route.boardingDate,seatIds:b.selectedSeats};}
 return {issue,verify};
}
function compose(db,{releaseReady=()=>false,approvedJourney=()=>null,superAdminUids=()=>[],env=process.env,fetchImpl=globalThis.fetch,now=Date.now}={}){
 if(releaseReady()!==true||!db||db.projectId!=='bus-yatra-3dc11'||env.FIRESTORE_EMULATOR_HOST||env.FIREBASE_AUTH_EMULATOR_HOST)return null;
 const options={enabled:releaseReady,mixedEnabled:releaseReady,approvedJourney,superAdminUids,now,webhookJournal:journal(db,{now})};
 const gateway=create(db,{env,fetchImpl,options}),writer=gateway.writer;
 return {writer,gateway,tickets:tickets(writer,{secret:env.SEGMENT_TICKET_SECRET,now})};
}
function registerReads(app,{releaseReady,authMiddleware,services}){
 const ready=()=>releaseReady()===true;
 const unavailable=res=>res.status(503).json({success:false,code:'SEGMENT_NOT_RELEASED'});
 const gate=(req,res,next)=>{res.setHeader('Cache-Control','no-store');return ready()?next():unavailable(res);};
 for(const [path,method,mode] of [['ticket-package','issue'],['seat-chart','chart'],['request-reference','requestReference'],['cash-status','recoverCashById'],['close-unsold-reference','closeUnsoldReference'],...['admin','owner','agent','customer'].map(m=>[m+'/options','bookingOptions',m])])app.post('/v2/segment/'+path,gate,authMiddleware,async(req,res)=>{
  if(!ready())return unavailable(res);
  try{if(!req.is('application/json')||!req.body||Array.isArray(req.body)||Object.keys(req.query??{}).length)fail();const t=req.firebaseUser;if((t?.firebase?.sign_in_provider!=='password')&&!segmentPhonePath(t,'/v2/segment/'+path))fail();const svc=services();const out=method==='issue'?await svc.tickets.issue(t,req.body):method==='chart'?await svc.writer.segmentChart(t,req.body):await svc.writer[method](t,req.body,...(mode?[mode]:[]));return res.json({success:true,...out});}catch{return res.status(409).json({success:false,code:'SEGMENT_REVIEW_REQUIRED'});}
 });
 app.get('/v2/segment/ticket-verify',gate,require('./segment-ticket-public.cjs').handler({ready,services,unavailable}));
}
module.exports={compose,journal,tickets,registerReads};
