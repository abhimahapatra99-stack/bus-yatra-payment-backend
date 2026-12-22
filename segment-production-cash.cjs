'use strict';
// Internal production-shaped CASH transaction candidate. Not registered, and no
// production cutover creator is provided. Never enable before all lifecycle consumers.
const {isDeepStrictEqual:eq}=require('node:util');
const {approvedKeys,assertApproved}=require('./segment-production-scope.cjs');
const {createHash}=require('node:crypto');
const {resolve,available,overlaps}=require('./journey-policy.cjs');
const {validLocalServiceDate}=require('./overnight_booking_core');
const {segmentConfiguration}=require('./timetable_approval_v2');
const {segmentFare}=require('./segment-original.cjs');
const {isFixtureBus}=require('./booking-domain.cjs');
const agent=require('./agent-original.cjs');
const {segmentPhoneToken,assertSegmentPhoneCustomer}=require('./auth-policy.cjs');
const fail=m=>{throw Error(m);};
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(v)?v:fail('Invalid identity');
const exact=(v,keys)=>{if(!v||typeof v!=='object'||!eq(Object.keys(v).sort(),[...keys].sort()))fail('Invalid fields');};
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const bidFor=(uid,rid)=>'SEG_'+digest(['production-cash-v1',uid,rid]).slice(0,32);
function parse(raw,mode){
 if(!['admin','owner','agent'].includes(mode))fail('Invalid role');
 exact(raw,['busId','date','isReturnTrip','requestId','from','to','boardingDate','passengers','quotedPaise','contact',...(mode==='admin'?[]:['expectedVersion'])]);
 const busId=id(raw.busId),date=raw.date,isReturnTrip=raw.isReturnTrip;
 if(isFixtureBus(busId)||!validLocalServiceDate(date)||date.startsWith('2099-')||typeof isReturnTrip!=='boolean')fail('Real trip required');
 const key=id(busId+'_'+date+(isReturnTrip?'_return':''));
 for(const k of ['from','to'])if(typeof raw[k]!=='string'||!raw[k].trim()||raw[k].length>100||/[\x00-\x1f\x7f]/.test(raw[k]))fail('Invalid stop');
 if(!validLocalServiceDate(raw.boardingDate)||!Number.isSafeInteger(raw.quotedPaise)||raw.quotedPaise<=0||!Array.isArray(raw.passengers)||!raw.passengers.length||raw.passengers.length>10)fail('Invalid booking');
 const passengers=raw.passengers.map(p=>{exact(p,['seatId','name','gender']);if(typeof p.name!=='string'||!p.name.trim()||p.name.length>100||/[\x00-\x1f\x7f]/.test(p.name)||!['male','female'].includes(p.gender))fail('Invalid passenger');return {seatId:id(p.seatId),name:p.name.trim(),gender:p.gender};}).sort((a,b)=>a.seatId.localeCompare(b.seatId));
 if(new Set(passengers.map(p=>p.seatId)).size!==passengers.length)fail('Duplicate seat');
 exact(raw.contact,['mobile','email']);const {mobile,email}=raw.contact;
 if(typeof mobile!=='string'||!/^\d{10}$/.test(mobile.trim())||typeof email!=='string'||email.length>200||/[\x00-\x1f\x7f]/.test(email)||email.trim()&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))fail('Invalid passenger contact');
 return {busId,date,isReturnTrip,key,requestId:id(raw.requestId),from:raw.from.trim(),to:raw.to.trim(),boardingDate:raw.boardingDate,passengers,quotedPaise:raw.quotedPaise,contact:{mobile:mobile.trim(),email:email.trim()},...(mode==='admin'?{}:{expectedVersion:id(raw.expectedVersion)})};
}
function plan(q,ctx,bid,when,checkQuote=true){
 const r=resolve({bus:ctx.bus,busId:q.busId,from:q.from,to:q.to,boardingDate:q.boardingDate,isReturnTrip:q.isReturnTrip,serviceDate:q.date,publishedTrip:ctx.parent,nowMs:when});
 const selected=new Map(q.passengers.map(p=>[p.seatId,p])),byId=new Map(ctx.ts.map(t=>[t.id,t])),claims=new Map();let fare=0;
 for(const p of q.passengers){const t=byId.get(p.seatId);if(!t)fail('Unknown seat');fare+=segmentFare(ctx.bus,t,r);claims.set(t.id,{seatId:t.id,gender:p.gender,segment:{start:r.start,end:r.end,claimId:bid,state:'booked'}});
 if(p.gender==='female'&&t.pairSeatId){const other=selected.get(t.pairSeatId);if(other&&other.gender!=='female')fail('Female pair conflict');if(!other)claims.set(t.pairSeatId,{seatId:t.pairSeatId,gender:'female',segment:{start:r.start,end:r.end,claimId:bid,state:'protected'}});}}
 if(!Number.isSafeInteger(fare)||fare<=0||(checkQuote&&fare!==q.quotedPaise))fail('Fare changed');return {r,fare,claims:[...claims.values()].sort((a,b)=>a.seatId.localeCompare(b.seatId))};
}
function rec(q,s,segments=[]){return {schemaVersion:1,journeyKey:q.key,seatId:s,segments};}
const mixedEvidence=b=>['partner_private/control/production_segment_payments/'+b,'partner_private/control/production_segment_payment_ledger/'+b];
const base=q=>'journeys/'+q.key, paths=(q,s)=>[base(q)+'/segment_seats/'+s,base(q)+'/segment_seat_status/'+s];
function service(db,{enabled=()=>false,approvedJourney=()=>null,superAdminUids=()=>[],now=Date.now,mixedEnabled=()=>false,provider=null}={}){
 // Server-only options. No callers in index.js, no environment flag is shipped enabled.
 const guardGlobal=()=>{if(db?.projectId!=='bus-yatra-3dc11'||process.env.FIRESTORE_EMULATOR_HOST||process.env.FIREBASE_AUTH_EMULATOR_HOST||process.env.BUSYATRA_PRODUCTION_SEGMENT_CASH_CANDIDATE!=='true'||enabled()!==true)fail('Production candidate disabled or scope mismatch');approvedKeys(approvedJourney);};
 const guard=q=>{guardGlobal();assertApproved(approvedJourney,q?.key);};
 const read=async(tx,p)=>{const s=await tx.get(db.doc(p));return s.exists?s.data():null;};
 const actor=token=>{if(token?.firebase?.sign_in_provider!=='password')fail('Password login required');return id(token.uid);};
 const customerActor=(token,mode)=>mode==='customer'&&segmentPhoneToken(token)?id(token.uid):actor(token);
 const phoneScope=async(tx,token,mode)=>{if(token?.firebase?.sign_in_provider==='phone'){if(mode!=='customer')fail('Phone staff access denied');await assertSegmentPhoneCustomer(p=>read(tx,p),token);}};
 async function access(tx,uid,q,mode){
  if(mode==='admin'){if(!superAdminUids().includes(uid)||(await read(tx,'users/'+uid))?.role!=='admin'||await read(tx,'partner_access/'+uid))fail('Super Admin required');return null;}
  return (mode==='owner'?agent.ownerContext:agent.context)(p=>read(tx,p),uid,q.busId);
 }
 async function context(tx,q,{historical=false}={}){
  guard(q);const parent=await read(tx,base(q)),currentBus=await read(tx,'buses/'+q.busId),j=await read(tx,'inventory_migrations/'+q.key);
  if(!currentBus||isFixtureBus(q.busId,currentBus)||!parent||parent.busId!==q.busId||parent.scheduleDate!==q.date||parent.isReturnTrip!==q.isReturnTrip||parent.journeyKey!==q.key||parent.serviceStatus!=='scheduled'||parent.inventorySchemaVersion!==2||parent.segmentInventoryEnabled!==true||parent.inventoryMigrationState!=='segment_production_cash_v1')fail('Production segment cutover required');
  // Future cutover must atomically create this exact server-owned journal. No creator here.
  if(j?.schemaVersion!==2||j.localOnly!==false||j.state!=='production_cash_v1'||j.journeyKey!==q.key||!j.active||j.active.salesStarted!==false||!eq({...parent,salesStarted:false},j.active)||![false,true].includes(parent.salesStarted)||!parent.segmentBusSnapshot||isFixtureBus(q.busId,parent.segmentBusSnapshot))fail('Production cutover evidence mismatch');
  // The cutover journal and parent must agree exactly, independently of current catalog edits.
  const bus=parent.segmentBusSnapshot,ts=parent.segmentTemplates;
  if(!Array.isArray(ts)||!segmentConfiguration({bus,seatDocs:ts}).configurationReady)fail('Invalid frozen configuration');
  const s=await tx.get(db.collection('buses/'+q.busId+'/seats').limit(61));const currentTs=s.docs.map(d=>({...d.data(),id:d.id})).sort((a,b)=>a.id.localeCompare(b.id));
  const fresh=eq(bus,currentBus)&&eq(ts,currentTs);
  // Only existing sold-trip lifecycle calls may use the frozen configuration.
  // No new sale, quote, order creation or unsold request may bypass current catalog checks.
  if(!fresh&&(!historical||parent.salesStarted!==true))fail('Approved layout or fares changed');
  for(const n of ['seats','seat_status'])if((await tx.get(db.collection(base(q)+'/'+n).limit(1))).size)fail('Legacy inventory conflict');
  // Operator and immutable approved policy must still match the cutover journal.
  const map=await read(tx,'partner_private/control/bus_mappings/'+q.busId);
  if(map?.busId!==q.busId||map.active!==true||map.ownerId!==j.ownerId)fail('Operator mapping changed');
  const owner=await read(tx,'partner_private/control/operators/'+id(map.ownerId));
  if(owner?.ownerId!==j.ownerId||owner.active!==true||owner.policyVersion!==j.policyVersion)fail('Operator or policy changed');
  const rate=await agent.ownerContext(p=>read(tx,p),id(owner.ownerUid),q.busId);
  const policy=await read(tx,'partner_private/control/operators/'+id(map.ownerId)+'/policies/'+id(j.policyVersion));
  if(rate.ownerId!==j.ownerId||rate.policyVersion!==j.policyVersion||!eq(policy,j.policySnapshot))fail('Operator evidence changed');
  return {parent,bus,ts,ownerId:j.ownerId,policy,fresh};
 }
 async function record(tx,q,s,r){
  const [cp,pp]=paths(q,s),c=await read(tx,cp),p=await read(tx,pp);
  if(!c||!p||!eq(c,p)||!Array.isArray(c.segments)||c.segments.length>100||!eq(c,rec(q,s,c.segments)))fail('Segment projection mismatch');
  const seen=new Set();for(const v of c.segments){exact(v,['start','end','claimId','state']);id(v.claimId);if(seen.has(v.claimId)||!['booked','protected','pendingPayment','boardingDue'].includes(v.state))fail('Invalid claim');seen.add(v.claimId);overlaps(v,v,r.stopCount);if(c.segments.some(o=>o!==v&&overlaps(o,v,r.stopCount)))fail('Overlapping stored claims');}
  return c;
 }
 function snapshot(q,uid,mode,rate,ctx,bid,pl,time){return {bookingId:bid,bookingType:'counter',segmentWriterVersion:2,syntheticOnly:false,counterActorUid:uid,mode,request:q,journeyKey:q.key,busId:q.busId,busName:ctx.bus.busName??'Bus',journeyDateString:q.date,isReturnTrip:q.isReturnTrip,route:pl.r,claims:pl.claims,selectedSeats:q.passengers.map(p=>p.seatId),protectedSeatIds:pl.claims.filter(x=>x.segment.state==='protected').map(x=>x.seatId),passengerName:q.passengers[0].name,mobile:q.contact.mobile,email:q.contact.email,total:q.quotedPaise/100,paymentMethod:'Cash',paymentStatus:'paid',status:'confirmed',createdAtMs:time,...(rate?{bookingChannel:mode==='owner'?'owner_counter':'agent_counter',ownerId:rate.ownerId,policyVersion:rate.policyVersion,...(mode==='agent'?{agentUid:uid}:{})}:{})};}
 function ledgerFor(b,rate){return rate?(b.mode==='owner'?agent.ownerSnapshot:agent.snapshot)(b,rate):null;}
 function result(b,replayed){return {bookingId:b.bookingId,replayed,state:b.status,seatIds:b.selectedSeats,total:b.total,syntheticOnly:false};}
 async function noMixed(tx,bid){for(const p of mixedEvidence(bid))if(await read(tx,p))fail('Mixed payment request conflict');}
 async function book(token,raw,mode){const uid=actor(token),q=parse(raw,mode),bid=bidFor(uid,q.requestId),bp='bookings/'+bid;guard(q);
  return db.runTransaction(async tx=>{const rate=await access(tx,uid,q,mode),ctx=await context(tx,q),old=await read(tx,bp),l=await read(tx,agent.ledgerPath(bid));
   await noMixed(tx,bid);
   if(await read(tx,'segment_closed_requests/'+bid)||await read(tx,agent.reversalPath(bid)))fail('Closed or reversed request');
   if(rate&&(rate.ownerId!==ctx.ownerId||rate.policyVersion!==q.expectedVersion||rate.policyVersion!==ctx.policy.version))fail('Commission changed');
   const time=old?old.createdAtMs:now();if(!Number.isSafeInteger(time)||time>now())fail('Invalid booking clock');
   const pl=plan(q,ctx,bid,time),b=snapshot(q,uid,mode,rate,ctx,bid,pl,time),ledger=ledgerFor(b,rate);
   if(old?!eq(old,b)||!eq(l,ledger):l!==null)fail('Request or ledger conflict');
   const updates=[];for(const x of pl.claims){const c=await record(tx,q,x.seatId,pl.r);if(old){if(!eq(c.segments.filter(s=>s.claimId===bid),[x.segment]))fail('Replay claim mismatch');}else{if(c.segments.length>=100||!available({trip:pl.r,seatId:x.seatId,canonical:c,publicRecord:c,template:ctx.ts.find(t=>t.id===x.seatId),segment:x.segment,gender:x.gender}))fail('Seat unavailable');updates.push([x.seatId,rec(q,x.seatId,[...c.segments,x.segment])]);}}
   if(!old){for(const [s,v] of updates)for(const p of paths(q,s))tx.set(db.doc(p),v);tx.create(db.doc(bp),b);if(ledger)tx.create(db.doc(agent.ledgerPath(bid)),ledger);tx.update(db.doc(base(q)),{salesStarted:true});}
   return result(b,!!old);
  });
 }
 // Quote/recovery share the same trip, operator, fare and interval guards as book.
 // A quote is informational, never a reservation or permission to sell.
 async function quote(token,raw,mode){const uid=actor(token);
  if(!raw||Object.hasOwn(raw,'quotedPaise'))fail('Quote must not contain a client price');
  const q=parse({...raw,quotedPaise:1},mode),bid=bidFor(uid,q.requestId);guard(q);
  return db.runTransaction(async tx=>{const rate=await access(tx,uid,q,mode),ctx=await context(tx,q);
   if(rate&&(rate.ownerId!==ctx.ownerId||rate.policyVersion!==q.expectedVersion||rate.policyVersion!==ctx.policy.version))fail('Commission changed');
   await noMixed(tx,bid);
   if(await read(tx,'bookings/'+bid)||await read(tx,agent.ledgerPath(bid))||await read(tx,agent.reversalPath(bid))||await read(tx,'segment_closed_requests/'+bid))fail('Request already used; recover');
   const pl=plan(q,ctx,bid,now(),false);
   for(const x of pl.claims){const c=await record(tx,q,x.seatId,pl.r);if(c.segments.length>=100||!available({trip:pl.r,seatId:x.seatId,canonical:c,publicRecord:c,template:ctx.ts.find(t=>t.id===x.seatId),segment:x.segment,gender:x.gender}))fail('Seat unavailable');}
   return {farePaise:pl.fare,seatIds:q.passengers.map(p=>p.seatId),route:pl.r,policyVersion:rate?.policyVersion??null,quoteOnly:true};
  });
 }
 async function recover(token,raw,mode){return recoverFor(actor(token),raw,mode,false);}
 async function recoverFor(uid,raw,mode,ticketOnly){exact(raw,['request','action']);if(!['status','closeUncommitted'].includes(raw.action))fail('Invalid recovery action');
  const q=parse(raw.request,mode),bid=bidFor(uid,q.requestId),bp='bookings/'+bid,cp='segment_closed_requests/'+bid;guard(q);
  return db.runTransaction(async tx=>{const rate=await access(tx,uid,q,mode),b=await read(tx,bp),ctx=await context(tx,q,{historical:!!b});
   if(rate&&(rate.ownerId!==ctx.ownerId||rate.policyVersion!==q.expectedVersion||rate.policyVersion!==ctx.policy.version))fail('Commission changed');
   await noMixed(tx,bid);
   const l=await read(tx,agent.ledgerPath(bid)),reverse=await read(tx,agent.reversalPath(bid)),closed=await read(tx,cp);
   const time=b?b.createdAtMs:now();if(!Number.isSafeInteger(time)||time>now())fail('Invalid booking clock');
   const pl=plan(q,ctx,bid,time),expected=snapshot(q,uid,mode,rate,ctx,bid,pl,time),ledger=ledgerFor(expected,rate);
   if(b){if(closed||!eq(l,ledger))fail('Conflicting recovery evidence');
    if(b.status==='confirmed'){if(!eq(b,expected)||reverse!==null)fail('Booking evidence mismatch');}
    else if(b.status==='cancelled'){const rev=ledger?(mode==='owner'?agent.ownerReversal:agent.reversal)(ledger):null;
     if(!Number.isSafeInteger(b.cancelledAtMs)||b.cancelledAtMs<time||b.cancelledAtMs>now()||!eq(b,{...expected,status:'cancelled',refundStatus:'cash_manual_review',cancelledAtMs:b.cancelledAtMs,cancelledBy:id(b.cancelledBy)})||!eq(reverse,rev))fail('Cancellation evidence mismatch');}
    else fail('Unknown booking state');
   }else if(l||reverse)fail('Orphan ledger evidence');
   // Check all seat mirrors for this ID, not only the requested seats. An orphan or
   // extra claim must never become a false "not found" or an authorized close.
   const wanted=new Map((b?.status==='confirmed'?pl.claims:[]).map(x=>[x.seatId,[x.segment]]));
   for(const t of ctx.ts){const c=await record(tx,q,t.id,pl.r);if(!eq(c.segments.filter(x=>x.claimId===bid),wanted.get(t.id)??[]))fail('Recovery claim mismatch');}
   if(ticketOnly){if(!b||b.status!=='confirmed'||b.paymentStatus!=='paid')fail('Paid ticket required');return {booking:b,templates:ctx.ts};}
   if(b)return {recoveryState:'booking_found',...result(b,true)};
   const marker={schemaVersion:1,bookingId:bid,journeyKey:q.key,actorUid:uid,mode,requestHash:digest(q)};
   if(closed){const byRef={schemaVersion:2,bookingId:bid,journeyKey:q.key,actorUid:uid,mode,requestId:q.requestId,closedAtMs:closed.closedAtMs};if(!Number.isSafeInteger(closed.closedAtMs)||closed.closedAtMs>now()||(!eq(closed,{...marker,closedAtMs:closed.closedAtMs})&&!eq(closed,byRef)))fail('Close marker mismatch');return {recoveryState:'closed_without_sale',bookingId:bid};}
   if(raw.action==='status')return {recoveryState:'not_found',bookingId:bid};
   tx.create(db.doc(cp),{...marker,closedAtMs:time});return {recoveryState:'closed_without_sale',bookingId:bid};
  });
 }
 async function cancel(token,raw){const uid=actor(token);exact(raw,['bookingId']);const bid=id(raw.bookingId);if(!/^SEG_[a-f0-9]{32}$/.test(bid))fail('Invalid booking');
  // Check the gate before any transaction; only the server-selected trip is accepted.
  guardGlobal();
  return db.runTransaction(async tx=>{await access(tx,uid,{},'admin');const bp='bookings/'+bid,b=await read(tx,bp);
   await noMixed(tx,bid);
   if(!b||b.segmentWriterVersion!==2||b.syntheticOnly!==false||!['confirmed','cancelled'].includes(b.status))fail('Production cash booking required');
   const {key:storedKey,...rawQ}=b.request??{},q=parse(rawQ,b.mode);if(storedKey!==q.key||b.journeyKey!==q.key||bid!==bidFor(id(b.counterActorUid),q.requestId)||!eq(q,b.request))fail('Booking identity mismatch');
   const ctx=await context(tx,q,{historical:true}),pl=plan(q,ctx,bid,b.createdAtMs);if(!Number.isSafeInteger(b.createdAtMs)||b.createdAtMs>now()||!Number.isSafeInteger(now()))fail('Invalid booking clock');
   if(b.status==='confirmed'&&now()>=Date.parse(pl.r.boardingAt))fail('Boarded or departed: manual review');
   const l=await read(tx,agent.ledgerPath(bid)),prior=await read(tx,agent.reversalPath(bid));if(await read(tx,'segment_closed_requests/'+bid))fail('Closed request');
   let rate=null,reverse=null;if(b.mode!=='admin'){
    if(!l||l.ownerId!==ctx.ownerId||l.policyVersion!==ctx.policy.version)fail('Ledger scope mismatch');
    rate={ownerId:l.ownerId,policyVersion:l.policyVersion,platformBps:ctx.policy.platformBps,agentBps:b.mode==='owner'?0:ctx.policy.defaultAgentBps};
    if(b.mode==='owner'){agent.ownerVerify(b,l);reverse=agent.ownerReversal(l);}else{agent.verify(b,l);reverse=agent.reversal(l);}
    if(!eq(l,ledgerFor(b,rate)))fail('Ledger mismatch');
   }else if(l)fail('Unexpected ledger');
   const expected=snapshot(q,b.counterActorUid,b.mode,rate,ctx,bid,pl,b.createdAtMs);
   if(b.status==='cancelled'){if(!Number.isSafeInteger(b.cancelledAtMs)||b.cancelledAtMs<b.createdAtMs||!eq(b,{...expected,status:'cancelled',refundStatus:'cash_manual_review',cancelledAtMs:b.cancelledAtMs,cancelledBy:id(b.cancelledBy)})||!eq(prior,reverse))fail('Cancellation evidence mismatch');}
   else if(!eq(b,expected)||prior!==null)fail('Booking evidence mismatch');
   const updates=[],wanted=new Map(pl.claims.map(x=>[x.seatId,x.segment]));for(const t of ctx.ts){const c=await record(tx,q,t.id,pl.r),owned=c.segments.filter(s=>s.claimId===bid),want=wanted.get(t.id);if(!eq(owned,b.status==='cancelled'||!want?[]:[want]))fail('Exact claim required');if(want)updates.push([t.id,rec(q,t.id,c.segments.filter(s=>s.claimId!==bid))]);}
   if(b.status==='cancelled')return result(b,true);
   for(const [s,v] of updates)for(const p of paths(q,s))tx.set(db.doc(p),v);if(reverse)tx.create(db.doc(agent.reversalPath(bid)),reverse);
   tx.update(db.doc(bp),{status:'cancelled',refundStatus:'cash_manual_review',cancelledAtMs:now(),cancelledBy:uid});return result({...b,status:'cancelled'},false);
  });
 }
 // Internal read paths; callers must use authenticated issuance or signed public verification.
 async function ticketEvidence(token,bookingId){
  guardGlobal();if(!/^SEG_[a-f0-9]{32}$/.test(bookingId))fail('Invalid ticket');
  const b=await db.runTransaction(tx=>read(tx,'bookings/'+bookingId));
  if(!b||b.syntheticOnly!==false||b.bookingId!==bookingId)fail('Ticket unavailable');guard({key:b.journeyKey});
  if(b.segmentPaymentVersion===2)return mixed.ticketEvidence(token,bookingId);
  const uid=id(b.counterActorUid);if(token!==null&&actor(token)!==uid)fail('Ticket access denied');
  const {key,...request}=b.request??{};if(key!==b.journeyKey)fail('Ticket identity mismatch');
  const ev=await recoverFor(uid,{request,action:'status'},b.mode,true);
  if(ev.booking.bookingId!==bookingId)fail('Ticket identity mismatch');return ev;
 }
 async function bookingOptions(token,raw,mode){const uid=customerActor(token,mode);exact(raw,['busId','date','isReturnTrip','from','to','boardingDate']);
  if(!['admin','owner','agent','customer'].includes(mode)||typeof raw.isReturnTrip!=='boolean'||!validLocalServiceDate(raw.date)||!validLocalServiceDate(raw.boardingDate))fail('Invalid options request');
  const q={...raw,key:id(id(raw.busId)+'_'+raw.date+(raw.isReturnTrip?'_return':''))};guard(q);
  return db.runTransaction(async tx=>{const ctx=await context(tx,q);
   if(mode==='customer'){await phoneScope(tx,token,mode);if((await read(tx,'users/'+uid))?.role!=='customer'||await read(tx,'partner_access/'+uid))fail('Customer scope denied');}
   else await access(tx,uid,q,mode);
   const route=resolve({bus:ctx.bus,busId:q.busId,from:q.from,to:q.to,boardingDate:q.boardingDate,isReturnTrip:q.isReturnTrip,serviceDate:q.date,publishedTrip:ctx.parent,nowMs:now()});
   const map=await read(tx,'partner_private/control/bus_mappings/'+q.busId),segment={start:route.start,end:route.end},seats=[];
   // Read-only options: bounded concurrency, same transaction and record checks.
   // Wait for all in-flight reads even on a rejected record; never return partial seats.
   for(let i=0;i<ctx.ts.length;i+=8){
    const batch=await Promise.allSettled(ctx.ts.slice(i,i+8).map(async t=>{
     const c=await record(tx,q,t.id,route);
     const avail=gender=>available({trip:route,seatId:t.id,canonical:c,publicRecord:c,template:t,segment,gender});
     return {seatId:t.id,deck:t.deck??'',row:t.row??0,position:t.position??0,seatType:t.seatType,farePaise:segmentFare(ctx.bus,t,route),maleAvailable:avail('male'),femaleAvailable:avail('female')};
    }));
    const rejected=batch.find(x=>x.status==='rejected');if(rejected)throw rejected.reason;
    seats.push(...batch.map(x=>x.value));
   }
   return {route,seats,policyVersion:ctx.policy.version,cashAvailable:mode!=='customer',onlineAvailable:mixedEnabled()===true,boardingAvailable:mixedEnabled()===true&&process.env.BUSYATRA_PRODUCTION_SEGMENT_MIXED_CANDIDATE==='true'&&map?.boardingEnabled===true&&Number.isSafeInteger(map.boardingMaxDueSeats)&&map.boardingMaxDueSeats>=1&&map.boardingMaxDueSeats<=20&&['admin','owner','agent'].includes(mode)};
  });
 }
 async function requestReference(token,raw){const uid=customerActor(token,'customer');exact(raw,['requestId']);guardGlobal();if(token?.firebase?.sign_in_provider==='phone')await db.runTransaction(tx=>phoneScope(tx,token,'customer'));return {bookingId:bidFor(uid,id(raw.requestId))};}
 // No passenger details are required to safely abandon an uncommitted request.
 // Both cash and mixed writers already check this global tombstone transactionally.
 async function closeUnsoldReference(token,raw){exact(raw,['busId','date','isReturnTrip','requestId','bookingId','mode']);
  const mode=raw.mode,uid=customerActor(token,mode);if(!['admin','owner','agent','customer'].includes(mode)||!validLocalServiceDate(raw.date)||typeof raw.isReturnTrip!=='boolean')fail('Invalid reference scope');
  const q={busId:id(raw.busId),date:raw.date,isReturnTrip:raw.isReturnTrip,key:id(raw.busId+'_'+raw.date+(raw.isReturnTrip?'_return':''))};const rid=id(raw.requestId),bid=bidFor(uid,rid);if(raw.bookingId!==bid)fail('Reference mismatch');guard(q);
  return db.runTransaction(async tx=>{const ctx=await context(tx,q);
   if(mode==='customer'){await phoneScope(tx,token,mode);if((await read(tx,'users/'+uid))?.role!=='customer'||await read(tx,'partner_access/'+uid))fail('Customer scope denied');}else await access(tx,uid,q,mode);
   // Any booking, payment, reversal, orphan refund or gateway mapping prevents a close.
   for(const p of ['bookings/'+bid,agent.ledgerPath(bid),agent.reversalPath(bid),...mixedEvidence(bid),'partner_private/control/production_segment_refund_liability/'+bid])if(await read(tx,p))fail('Existing sale or payment; recover same reference');
   if((await tx.get(db.collection('partner_private/control/production_segment_gateway_ids').where('bookingId','==',bid).limit(1))).size)fail('Existing gateway evidence');
   const stopCount=require('./route_timing_review').orderedBusStops(ctx.bus).length;
   for(const t of ctx.ts){const c=await record(tx,q,t.id,{stopCount});if(c.segments.some(x=>x.claimId===bid))fail('Existing seat claim');}
   const path='segment_closed_requests/'+bid,old=await read(tx,path),marker={schemaVersion:2,bookingId:bid,journeyKey:q.key,actorUid:uid,mode,requestId:rid};
   if(old){if(!Number.isSafeInteger(old.closedAtMs)||old.closedAtMs>now()||!eq(old,{...marker,closedAtMs:old.closedAtMs}))fail('Close marker mismatch');return {bookingId:bid,state:'closed_without_sale',replayed:true};}
   tx.create(db.doc(path),{...marker,closedAtMs:now()});return {bookingId:bid,state:'closed_without_sale',replayed:false};
  });
 }
 async function recoverCashById(token,raw){const uid=actor(token);exact(raw,['bookingId']);guardGlobal();if(!/^SEG_[a-f0-9]{32}$/.test(raw.bookingId))fail('Invalid reference');const b=await db.runTransaction(tx=>read(tx,'bookings/'+raw.bookingId));if(!b||b.counterActorUid!==uid||b.segmentPaymentVersion===2||b.syntheticOnly!==false)fail('Cash reference unavailable');const {key,...request}=b.request??{};if(key!==b.journeyKey||b.bookingId!==raw.bookingId||bidFor(uid,request.requestId)!==raw.bookingId)fail('Reference mismatch');guard({key});return recoverFor(uid,{request,action:'status'},b.mode,false);}
 async function segmentChart(token,raw){const uid=actor(token);exact(raw,['busId','date','isReturnTrip']);
  const q={...raw,key:id(id(raw.busId)+'_'+raw.date+(raw.isReturnTrip?'_return':''))};
  if(!validLocalServiceDate(q.date)||typeof q.isReturnTrip!=='boolean')fail('Invalid trip');guard(q);
  return db.runTransaction(async tx=>{const ctx=await context(tx,q,{historical:true});let scope;
   if(superAdminUids().includes(uid)){await access(tx,uid,q,'admin');scope='super_admin';}
   else if((await read(tx,'users/'+uid))?.role==='conductor'){await mixed.conductorAccess(tx,uid,q,ctx.ownerId);scope='conductor';}
   else{const r=await access(tx,uid,q,'owner');if(r.ownerId!==ctx.ownerId)fail('Chart access denied');scope='partner';}
   const stops=require('./route_timing_review').orderedBusStops(ctx.bus);if(q.isReturnTrip)stops.reverse();
   const counts={available:0,booked:0,due:0,held:0,protected:0,blocked:0,mixed:0};const rows=[],dueIds=new Set();
   for(const t of ctx.ts){const c=await record(tx,q,t.id,{stopCount:stops.length});const legs=[];
    if(t.blocked===true&&c.segments.length)fail('Blocked seat has claims');
    for(const x of c.segments)if(x.state==='boardingDue')dueIds.add(x.claimId);
    for(let i=0;i<stops.length-1;i++){const x=c.segments.find(v=>v.start<=i&&v.end>i);const status=t.blocked===true?'blocked':x?({booked:'booked',pendingPayment:'held',boardingDue:'due',protected:'protected'}[x.state]):t.femaleOnly===true?'protected':'available';legs.push({from:stops[i],to:stops[i+1],status});}
    const status=legs.every(l=>l.status===legs[0].status)?legs[0].status:'mixed';counts[status]++;rows.push({seatId:t.id,seatType:t.seatType,deck:t.deck,row:t.row,position:t.position,status,legs});}
   const dueBookings=scope==='conductor'?await mixed.conductorDue(tx,uid,q,ctx,dueIds):undefined;
   return {scope,...raw,...(dueBookings?{dueBookings,duePaise:dueBookings.reduce((n,b)=>n+b.amountPaise,0)}:{}),mode:'production_segment_inventory',busName:ctx.bus.busName??'Bus',from:stops[0],to:stops.at(-1),generatedAt:new Date(now()).toISOString(),counts,total:rows.length,rows,reviewRequired:false,catalogMatchesSnapshot:ctx.fresh};
  });
 }
 const mixed=require('./segment-production-mixed.cjs').build({db,guard,guardGlobal,actor,access,context,record,read,parse,plan,rec,paths,base,bidFor,snapshot,now,mixedEnabled,provider,customerActor,phoneScope});
 return Object.freeze({quote,book,recover,cancel,...mixed,ticketEvidence,segmentChart,bookingOptions,requestReference,recoverCashById,closeUnsoldReference});
}
module.exports={service};
