'use strict';
// Actor-scoped idempotency and explicit no-sale close. No gateway calls.
const {createHash}=require('node:crypto'),{isDeepStrictEqual:eq}=require('node:util'),agent=require('./agent-original.cjs');
const fail=m=>{throw Error(m)};
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(v)?v:fail('Invalid request identity');
const bookingId=(uid,requestId,agentMode)=>(agentMode==='owner'?'SO_':agentMode?'SA_':'SC_')+createHash('sha256').update(JSON.stringify([id(uid),id(requestId)])).digest('hex').slice(0,32);
const closedPath=bid=>'counter_closed_requests/'+id(bid);
async function recovery(db,uid,raw,agentMode,{enabled=()=>false,agentEnabled=()=>false,ownerEnabled=()=>false}={}){
 const ownerMode=agentMode==='owner';if(!enabled()||(ownerMode?!ownerEnabled():agentMode&&!agentEnabled()))fail('Counter recovery disabled');
 if(!raw||!eq(Object.keys(raw).sort(),['action','requestId'])||!['status','closeUncommitted'].includes(raw.action))fail('Invalid recovery fields');
 const bid=bookingId(uid,raw.requestId,agentMode),bp='bookings/'+bid,cp=closedPath(bid);
 return db.runTransaction(async tx=>{
  const read=async p=>{const s=await tx.get(db.doc(p));return s.exists?s.data():null;};
  const u=await read('users/'+id(uid));
  if(ownerMode){await agent.ownerIdentity(read,uid);}else if(agentMode){const m=await read('partner_access/'+uid),a=await read('partner_agents/'+uid);if(u?.role!=='customer'||m?.uid!==uid||m.kind!=='agent'||m.active!==true||a?.uid!==uid||a.active!==true)fail('Access denied');}
  else if(u?.role!=='admin')fail('Access denied');
  const b=await read(bp),c=await read(cp),marker={schemaVersion:1,bookingId:bid,counterActorUid:uid,channel:ownerMode?'owner':agentMode?'agent':'admin',state:'closed_without_sale'};
  if(c&&(!eq(c,marker)||b))fail('Request evidence conflict');
  if(c)return {state:'closed_without_sale',bookingId:bid};
  if(!b){if(await read(agent.ledgerPath(bid))||await read(agent.reversalPath(bid)))fail('Orphan accounting evidence');if(raw.action==='closeUncommitted'){tx.create(db.doc(cp),marker);return {state:'closed_without_sale',bookingId:bid};}return {state:'not_found',bookingId:bid};}
  if(b.bookingId!==bid||b.counterActorUid!==uid||b.serverCounterVersion!==1||b.bookingType!=='counter'||b.paymentMethod!=='Cash'||b.paymentStatus!=='paid'||!['confirmed','cancelled'].includes(b.status)||b.razorpayOrderId||b.razorpayPaymentId||!Number.isSafeInteger(b.total*100)||b.total<=0||typeof b.counterRequestHash!=='string'||!/^[a-f0-9]{64}$/.test(b.counterRequestHash))fail('Booking evidence mismatch');
  if(agentMode){if(ownerMode&&(await agent.ownerContext(read,uid,b.busId)).ownerId!==b.ownerId)fail('Partner mapping changed');const ledger=await read(agent.ledgerPath(bid)),l=ownerMode?await agent.ownerEvidence(read,b,ledger):agent.verify(b,ledger),rev=await read(agent.reversalPath(bid));if(b.status==='cancelled'?!eq(rev,(ownerMode?agent.ownerReversal:agent.reversal)(l)):rev!==null)fail('Accounting evidence mismatch');}else if(['agent_counter','owner_counter'].includes(b.bookingChannel)||await read(agent.ledgerPath(bid))||await read(agent.reversalPath(bid)))fail('Accounting evidence mismatch');
  if(!Array.isArray(b.selectedSeats)||b.selectedSeats.length<1||b.selectedSeats.length>10||!Array.isArray(b.protectedSeatIds)||b.protectedSeatIds.length>10||new Set([...b.selectedSeats,...b.protectedSeatIds]).size!==b.selectedSeats.length+b.protectedSeatIds.length)fail('Invalid seat evidence');
  if(typeof b.isReturnTrip!=='boolean'||typeof b.journeyDateString!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(b.journeyDateString)||b.journeyKey!==id(b.busId)+'_'+b.journeyDateString+(b.isReturnTrip?'_return':''))fail('Invalid journey evidence');
  if(b.status==='confirmed')for(const [list,status,field] of [[b.selectedSeats,'booked','bookingId'],[b.protectedSeatIds,'femaleOnly','protectedByBookingId']])for(const s of list){const prefix='journeys/'+b.journeyKey, x=await read(prefix+'/seats/'+id(s)),p=await read(prefix+'/seat_status/'+s);if(x?.[field]!==bid||x.status!==status||p?.status!==status||x.serverCounterVersion!==1||p.serverCounterVersion!==1||x.seatId!==s||p.seatId!==s)fail('Seat evidence requires review');}
  if(b.status==='cancelled'&&b.refundStatus!=='cash_manual_review')fail('Cancellation evidence requires review');
  return {state:b.status,bookingId:bid,total:b.total,seatIds:b.selectedSeats,busName:b.busName,date:b.journeyDateString,refundStatus:b.status==='cancelled'?'cash_manual_review':'none'};
 });
}
function register(app,opts){for(const mode of [false,true,'owner'])app.post((mode==='owner'?'/partner':mode?'/agent':'/admin')+'/server-counter-recover',opts.authMiddleware,async(req,res)=>{try{if(mode==='owner'&&!require('./auth-policy.cjs').passwordOrAuthorizedPhone(req.firebaseUser))fail('Password login required');if(!opts.db)throw Error('Database unavailable');return res.json({success:true,...await recovery(opts.db,req.firebaseUser.uid,req.body,mode,opts)});}catch{return res.status(409).json({success:false,message:'Request outcome requires review. Do not accept another payment.'});}});}
module.exports={bookingId,closedPath,recovery,register};
