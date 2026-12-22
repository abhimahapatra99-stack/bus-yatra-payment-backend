'use strict';
// Internal, disabled-by-default production-format reservations. No HTTP registration,
// real provider transport, automatic hold release, or live cutover in this module.
const {isDeepStrictEqual:eq}=require('node:util');
const {splitFare}=require('./commission.cjs');
const {available}=require('./journey-policy.cjs');
const agent=require('./agent-original.cjs');
const priv='partner_private/control/';
const payPath=b=>priv+'production_segment_payments/'+b;
const ledgerPath=b=>priv+'production_segment_payment_ledger/'+b;
const indexPath=(kind,v)=>priv+'production_segment_gateway_ids/'+kind+'_'+v;
const fail=m=>{throw Error(m);};
const id=(v,p)=>typeof v==='string'&&new RegExp('^'+p+'_[A-Za-z0-9]{1,70}$').test(v);
const bid=v=>typeof v==='string'&&/^SEG_[a-f0-9]{32}$/.test(v);
const exact=(v,keys)=>{if(!v||Array.isArray(v)||!eq(Object.keys(v).sort(),[...keys].sort()))fail('Invalid payment fields');};
function build(h){
 const {db,guard,guardGlobal,actor,access,context,record,read,parse,plan,rec,paths,base,bidFor,snapshot,now,mixedEnabled,provider,customerActor,phoneScope}=h;
 const gateGlobal=()=>{guardGlobal();if(process.env.BUSYATRA_PRODUCTION_SEGMENT_MIXED_CANDIDATE!=='true'||mixedEnabled()!==true)fail('Mixed candidate disabled');};
 const gate=q=>{gateGlobal();guard(q);};
 const account=()=>{if(provider?.environment!=='live'||!id(provider.accountId,'acc')||typeof provider.fetchOrder!=='function'||typeof provider.fetchPayment!=='function')fail('Trusted live provider unavailable');return provider.accountId;};
 const clock=()=>{const t=now();if(!Number.isSafeInteger(t)||t<0)fail('Invalid clock');return t;};
 const parseQ=(raw,mode)=>parse(raw,mode==='customer'?'owner':mode);
 const validMode=(mode,channel)=>{if(!['admin','owner','agent','customer'].includes(mode)||!['online','boarding'].includes(channel))fail('Invalid role or channel');};
 async function scope(tx,uid,q,mode,ctx){
  if(mode==='customer'){if((await read(tx,'users/'+uid))?.role!=='customer'||await read(tx,'partner_access/'+uid))fail('Customer scope denied');}
  else{const r=await access(tx,uid,q,mode);if(r&&(r.ownerId!==ctx.ownerId||r.policyVersion!==ctx.policy.version))fail('Staff scope changed');}
  if(mode!=='admin'&&q.expectedVersion!==ctx.policy.version)fail('Commission changed');
 }
 const split=(q,mode,ctx,channel)=>splitFare({farePaise:q.quotedPaise,platformBps:ctx.policy.platformBps,agentBps:mode==='agent'?ctx.policy.defaultAgentBps:0,channel:mode==='agent'?'agent_counter':mode==='customer'&&channel==='online'?'online':'owner_counter'});
 const refundStates=['refund_requested','refund_creating','refund_pending','refund_review','refunded','cancelled_no_refund'];
 const refundedState=s=>refundStates.includes(s);
 const terminal=s=>s==='unpaid_cancelled'||refundedState(s);
 const wasPaid=s=>s==='paid'||refundedState(s);
 const refundPath=b=>priv+'production_segment_refund_liability/'+b;
 const refundGate=()=>{if(process.env.BUSYATRA_PRODUCTION_SEGMENT_REFUND_CANDIDATE!=='true')fail('Refund candidate disabled');};
 function policy(fare,boardingAt,t){const delta=Date.parse(boardingAt)-t;if(!Number.isSafeInteger(t)||!Number.isSafeInteger(delta)||delta<=0)fail('Refund not eligible');const percentage=delta>86400000?90:delta>21600000?50:0;return {refundPercentage:percentage,refundPaise:Number(BigInt(fare)*BigInt(percentage)/100n)};}
 const liability=p=>({schemaVersion:1,bookingId:p.bookingId,accountId:p.accountId,paymentId:p.paymentId,ownerId:p.ownerId,policyVersion:p.policyVersion,originalSplit:p.split,refundPaise:p.refund.refundPaise,refundPercentage:p.refund.refundPercentage,requestedAtMs:p.refund.requestedAtMs,settlement:'manual_allocation_required'});

 function expected(q,ctx,uid,mode,channel,b,created,state,extra={}){
  const pl=plan(q,ctx,b,created),paid=wasPaid(state),claims=pl.claims.map(x=>({...x,segment:{...x.segment,state:x.segment.state==='protected'?'protected':paid?'booked':channel==='online'?'pendingPayment':'boardingDue'}}));
  const p={schemaVersion:2,bookingId:b,actorUid:uid,mode,channel,journeyKey:q.key,ownerId:ctx.ownerId,policyVersion:ctx.policy.version,split:split(q,mode,ctx,channel),createdAtMs:created,state,...extra};
  const booking={...snapshot(q,uid,mode,null,ctx,b,pl,created),claims,segmentPaymentVersion:2,bookingType:mode==='customer'?'online':'counter',userId:mode==='customer'?uid:'',ownerId:ctx.ownerId,policyVersion:ctx.policy.version,paymentMethod:channel==='online'?'Razorpay':'Pay on Boarding',paymentStatus:paid?'paid':terminal(state)?'unpaid_cancelled':channel==='online'?'pending':'boarding_due',status:terminal(state)?'cancelled':paid?'confirmed':'pending',...(refundedState(state)?{refundStatus:state,refundAmountPaise:extra.refund.refundPaise,refundPercentage:extra.refund.refundPercentage}:{})};
  return {p,b:booking,pl};
 }
 const out=(b,p,replayed)=>({bookingId:b.bookingId,state:p.state,channel:p.channel,farePaise:p.split.farePaise,seatIds:b.selectedSeats,route:b.route,orderId:p.orderId??null,...(refundedState(p.state)?{refundPaise:p.refund.refundPaise,refundPercentage:p.refund.refundPercentage,refundId:p.refund.refundId??null}:{}),replayed,syntheticOnly:false});
 const mapping=p=>({bookingId:p.bookingId,accountId:p.accountId});
 const ledger=p=>({schemaVersion:2,bookingId:p.bookingId,actorUid:p.actorUid,ownerId:p.ownerId,policyVersion:p.policyVersion,split:p.split,channel:p.channel,state:p.channel==='online'?'gateway_captured_unreconciled':'cash_reported_unreconciled',...(p.channel==='online'?{accountId:p.accountId,orderId:p.orderId,paymentId:p.paymentId}:{collectedBy:p.collectedBy})});
 function extras(p){
  if(p.channel==='online'){
   if(!id(p.accountId,'acc')||p.accountId!==account()||!['pending','order_creating','order_ready','paid','unpaid_cancelled',...refundStates].includes(p.state))fail('Online state mismatch');
   if((['order_ready','paid'].includes(p.state)||refundedState(p.state))&&!id(p.orderId,'order'))fail('Order evidence missing');
   if(wasPaid(p.state)&&(!id(p.paymentId,'pay')||!Number.isSafeInteger(p.paidAtMs)||p.paidAtMs<p.createdAtMs||p.paidAtMs>clock()))fail('Capture evidence missing');
   if(p.state==='unpaid_cancelled'&&(p.cancelledBy!==p.actorUid||!Number.isSafeInteger(p.cancelledAtMs)||p.cancelledAtMs<p.createdAtMs||p.cancelledAtMs>clock()))fail('Cancellation evidence missing');
   return {accountId:p.accountId,...((['order_ready','paid'].includes(p.state)||refundedState(p.state))?{orderId:p.orderId}:{}),...(wasPaid(p.state)?{paymentId:p.paymentId,paidAtMs:p.paidAtMs,...(refundedState(p.state)?{refund:p.refund}:{})}:p.state==='unpaid_cancelled'?{cancelledBy:p.cancelledBy,cancelledAtMs:p.cancelledAtMs}:{})};
  }
  if(!['pending','paid','unpaid_cancelled'].includes(p.state))fail('Boarding state mismatch');
  if(p.state==='paid'&&(typeof p.collectedBy!=='string'||!/^[A-Za-z0-9_-]{1,100}$/.test(p.collectedBy)||!Number.isSafeInteger(p.paidAtMs)||p.paidAtMs<p.createdAtMs||p.paidAtMs>clock()))fail('Collection evidence missing');
  if(terminal(p.state)&&(typeof p.cancelledBy!=='string'||!/^[A-Za-z0-9_-]{1,100}$/.test(p.cancelledBy)||!Number.isSafeInteger(p.cancelledAtMs)||p.cancelledAtMs<p.createdAtMs||p.cancelledAtMs>clock()))fail('Cancellation evidence missing');
  return p.state==='paid'?{collectedBy:p.collectedBy,paidAtMs:p.paidAtMs}:terminal(p.state)?{cancelledBy:p.cancelledBy,cancelledAtMs:p.cancelledAtMs}:{};
 }
 async function allClaims(tx,q,ctx,b,pl,active){
  const want=new Map((active?b.claims:[]).map(x=>[x.seatId,[x.segment]])),rows=new Map();
  for(const t of ctx.ts){const c=await record(tx,q,t.id,pl.r);if(!eq(c.segments.filter(s=>s.claimId===b.bookingId),want.get(t.id)??[]))fail('Exact mixed claim evidence required');rows.set(t.id,c);}
  return rows;
 }
 async function load(tx,bookingId){
  gateGlobal();if(!bid(bookingId))fail('Invalid booking identity');
  const b=await read(tx,'bookings/'+bookingId),p=await read(tx,payPath(bookingId));
  if(!b||!p||p.bookingId!==bookingId||b.bookingId!==bookingId||b.segmentPaymentVersion!==2||b.syntheticOnly!==false)fail('Mixed booking evidence missing');
  validMode(p.mode,p.channel);const {key,...raw}=b.request??{},q=parseQ(raw,p.mode);gate(q);
  if(q.key!==key||b.journeyKey!==q.key||p.journeyKey!==q.key||bidFor(p.actorUid,q.requestId)!==bookingId||!eq(b.request,q)||!Number.isSafeInteger(p.createdAtMs)||p.createdAtMs>clock())fail('Mixed booking identity mismatch');
  const ctx=await context(tx,q,{historical:true}),e=expected(q,ctx,p.actorUid,p.mode,p.channel,bookingId,p.createdAtMs,p.state,extras(p));
  if(refundedState(p.state)){
   const r=p.refund,pol=policy(p.split.farePaise,b.route.boardingAt,r?.requestedAtMs);
   if(!r||r.requestedAtMs<p.paidAtMs||r.requestedAtMs>clock()||r.refundPaise!==pol.refundPaise||r.refundPercentage!==pol.refundPercentage||(p.state==='cancelled_no_refund')!==(r.refundPaise===0))fail('Refund policy evidence mismatch');
   const bound=['refund_pending','refunded','refund_review'].includes(p.state);
   exact(r,['requestedAtMs','refundPaise','refundPercentage',...(bound?['refundId']:[])]);
   if(bound&&(!id(r.refundId,'rfnd')||!eq(await read(tx,indexPath('refund',r.refundId)),{...mapping(p),paymentId:p.paymentId})))fail('Refund index mismatch');
   if(!eq(await read(tx,refundPath(bookingId)),liability(p)))fail('Refund liability mismatch');
  }else if(await read(tx,refundPath(bookingId)))fail('Orphan refund liability');
  if(!eq(b,e.b)||!eq(p,e.p)||await read(tx,'segment_closed_requests/'+bookingId)||await read(tx,agent.ledgerPath(bookingId))||await read(tx,agent.reversalPath(bookingId)))fail('Mixed booking mismatch');
  const l=await read(tx,ledgerPath(bookingId));if(!eq(l,wasPaid(p.state)?ledger(p):null))fail('Mixed ledger mismatch');
  if(p.orderId&&!eq(await read(tx,indexPath('order',p.orderId)),mapping(p)))fail('Order index mismatch');
  if(p.paymentId&&!eq(await read(tx,indexPath('payment',p.paymentId)),{...mapping(p),orderId:p.orderId}))fail('Payment index mismatch');
  const rows=await allClaims(tx,q,ctx,b,e.pl,!terminal(p.state));return {b,p,q,ctx,rows};
 }
 async function own(tx,x,uid,token){await phoneScope(tx,token,x.p.mode);if(uid!==x.p.actorUid)fail('Mixed booking access denied');await scope(tx,uid,x.q,x.p.mode,x.ctx);}
 function update(tx,x,state,extra){const e=expected(x.q,x.ctx,x.p.actorUid,x.p.mode,x.p.channel,x.p.bookingId,x.p.createdAtMs,state,extra);
  for(const c of x.b.claims){const next=e.b.claims.find(v=>v.seatId===c.seatId),segments=x.rows.get(c.seatId).segments.filter(v=>v.claimId!==x.p.bookingId);if(!terminal(state))segments.push(next.segment);for(const p of paths(x.q,c.seatId))tx.set(db.doc(p),rec(x.q,c.seatId,segments));}
  tx.set(db.doc('bookings/'+x.p.bookingId),e.b);tx.set(db.doc(payPath(x.p.bookingId)),e.p);if(state==='paid')tx.create(db.doc(ledgerPath(x.p.bookingId)),ledger(e.p));return out(e.b,e.p,false);
 }
 async function reserveMixed(token,raw,mode,channel){validMode(mode,channel);if(channel==='boarding'&&mode==='customer')fail('Counter staff only');const uid=customerActor(token,mode),q=parseQ(raw,mode),b=bidFor(uid,q.requestId);gate(q);const acc=channel==='online'?account():null;
  return db.runTransaction(async tx=>{const old=await read(tx,'bookings/'+b),p=await read(tx,payPath(b));
   if(old||p){const x=await load(tx,b);await own(tx,x,uid,token);if(!eq(x.q,q)||x.p.mode!==mode||x.p.channel!==channel)fail('Mixed request conflict');return out(x.b,x.p,true);}
   const ctx=await context(tx,q);await phoneScope(tx,token,mode);await scope(tx,uid,q,mode,ctx);
   if(await read(tx,'segment_closed_requests/'+b)||await read(tx,agent.ledgerPath(b))||await read(tx,agent.reversalPath(b))||await read(tx,ledgerPath(b)))fail('Closed or orphan request');
   const e=expected(q,ctx,uid,mode,channel,b,clock(),'pending',acc?{accountId:acc}:{}),rows=await allClaims(tx,q,ctx,e.b,e.pl,false);
   if(channel==='boarding'){
    const map=await read(tx,priv+'bus_mappings/'+q.busId),limit=map?.boardingMaxDueSeats;
    if(map?.boardingEnabled!==true||mode==='customer'||!Number.isSafeInteger(limit)||limit<1||limit>20)fail('Boarding policy disabled');
    const due=[...rows.values()].reduce((n,c)=>n+c.segments.filter(s=>s.state==='boardingDue').length,0);if(due+q.passengers.length>limit)fail('Unpaid seat limit reached');
   }
   for(const c of e.b.claims){const row=rows.get(c.seatId);if(row.segments.length>=100||!available({trip:e.pl.r,seatId:c.seatId,canonical:row,publicRecord:row,template:ctx.ts.find(t=>t.id===c.seatId),segment:c.segment,gender:c.gender}))fail('Seat unavailable');}
   for(const c of e.b.claims)for(const p of paths(q,c.seatId))tx.set(db.doc(p),rec(q,c.seatId,[...rows.get(c.seatId).segments,c.segment]));
   tx.create(db.doc('bookings/'+b),e.b);tx.create(db.doc(payPath(b)),e.p);tx.update(db.doc(base(q)),{salesStarted:true});return out(e.b,e.p,false);
  });
 }
 async function recoverMixed(token,raw){const uid=customerActor(token,'customer');exact(raw,['bookingId']);return db.runTransaction(async tx=>{const x=await load(tx,raw.bookingId);await own(tx,x,uid,token);return out(x.b,x.p,true);});}
 // Claims the right to create ONE external order. A lost response stays uncertain;
 // no retry can create a second order. A future trusted server orchestrator must reconcile.
 async function claimMixedOrder(token,raw){const uid=customerActor(token,'customer');exact(raw,['bookingId']);return db.runTransaction(async tx=>{const x=await load(tx,raw.bookingId);await own(tx,x,uid,token);if(x.p.channel!=='online')fail('Online only');if(terminal(x.p.state))fail('Checkout closed');if(x.p.state!=='paid'&&!x.ctx.fresh)fail('Checkout requires current configuration; recover existing payment');const claim=x.p.state==='pending';if(claim){if(clock()>=Date.parse(x.b.route.boardingAt))fail('Boarding closed');tx.update(db.doc(payPath(x.p.bookingId)),{state:'order_creating'});}return {...out(x.b,{...x.p,state:claim?'order_creating':x.p.state},!claim),claimed:claim,receipt:x.p.bookingId};});}
 // Never return payable checkout details for a stale catalog, including recovered orders.
 async function assertMixedCheckout(token,raw){const uid=customerActor(token,'customer');exact(raw,['bookingId']);return db.runTransaction(async tx=>{const x=await load(tx,raw.bookingId);await own(tx,x,uid,token);if(x.p.channel!=='online'||x.p.state!=='order_ready'||!x.ctx.fresh||clock()>=Date.parse(x.b.route.boardingAt))fail('Checkout unavailable; recover existing payment');return true;});}
 async function readOnline(uid,b,token){return db.runTransaction(async tx=>{const x=await load(tx,b);await own(tx,x,uid,token);if(x.p.channel!=='online'||!['order_creating','order_ready','paid'].includes(x.p.state))fail('Order not claimed');return x;});}
 function orderMatches(x,o){if(!o||o.entity!=='order'||!id(o.id,'order')||o.receipt!==x.p.bookingId||o.amount!==x.p.split.farePaise||o.currency!=='INR'||!['created','attempted','paid'].includes(o.status))fail('Fetched order mismatch');}
 async function bindMixedOrder(token,raw){const uid=customerActor(token,'customer');exact(raw,['bookingId','orderId']);if(!id(raw.orderId,'order'))fail('Invalid order');const first=await readOnline(uid,raw.bookingId,token);if(first.p.orderId&&first.p.orderId!==raw.orderId)fail('Order already bound');
  const o=await provider.fetchOrder(raw.orderId);orderMatches(first,o);if(o.id!==raw.orderId)fail('Fetched order mismatch');
  return db.runTransaction(async tx=>{const x=await load(tx,raw.bookingId);await own(tx,x,uid,token);orderMatches(x,o);if(x.p.channel!=='online')fail('Online only');if(x.p.orderId){if(x.p.orderId!==o.id)fail('Order conflict');return out(x.b,x.p,true);}if(x.p.state!=='order_creating'||await read(tx,indexPath('order',o.id)))fail('Order conflict');tx.create(db.doc(indexPath('order',o.id)),mapping(x.p));tx.update(db.doc(payPath(x.p.bookingId)),{state:'order_ready',orderId:o.id});return out(x.b,{...x.p,state:'order_ready',orderId:o.id},false);});
 }
 async function verifyMixedCapture(token,raw){const uid=customerActor(token,'customer');exact(raw,['bookingId','paymentId']);if(!id(raw.paymentId,'pay'))fail('Invalid payment');const first=await readOnline(uid,raw.bookingId,token);if(!first.p.orderId||first.p.paymentId&&first.p.paymentId!==raw.paymentId)fail('Payment conflict');
  // Only fetched server transport results are considered, never checkout callbacks.
  const [o,p]=await Promise.all([provider.fetchOrder(first.p.orderId),provider.fetchPayment(raw.paymentId)]);
  return db.runTransaction(async tx=>{const x=await load(tx,raw.bookingId);await own(tx,x,uid,token);return applyCapture(tx,x,o,p,raw.paymentId);});
 }
 async function applyCapture(tx,x,o,p,paymentId){orderMatches(x,o);if(x.p.channel!=='online'||o.id!==x.p.orderId||o.status!=='paid'||o.amount_paid!==x.p.split.farePaise||o.amount_due!==0||p?.entity!=='payment'||p.id!==paymentId||p.order_id!==x.p.orderId||p.amount!==x.p.split.farePaise||p.currency!=='INR'||p.status!=='captured'||p.captured!==true||p.amount_refunded!==0||p.refund_status!==null)fail('Fetched capture mismatch');
   if(x.p.state==='paid'){if(x.p.paymentId!==p.id)fail('Payment conflict');return out(x.b,x.p,true);}if(x.p.state!=='order_ready'||await read(tx,indexPath('payment',p.id))||clock()>=Date.parse(x.b.route.boardingAt))fail('Capture requires manual review');
   tx.create(db.doc(indexPath('payment',p.id)),{...mapping(x.p),orderId:x.p.orderId});return update(tx,x,'paid',{accountId:x.p.accountId,orderId:x.p.orderId,paymentId:p.id,paidAtMs:clock()});
 }
 async function conductorAccess(tx,uid,q,ownerId){
  const user=await read(tx,'users/'+uid),m=await read(tx,'partner_access/'+uid),a=await read(tx,priv+'conductor_assignments/'+uid);
  if(user?.role!=='conductor'||m||a?.uid!==uid||a.active!==true||a.demoOnly===true||a.busId!==q.busId||a.ownerId!==ownerId||a.date!==q.date||a.isReturnTrip!==q.isReturnTrip)fail('Conductor assignment denied');
 }
 // Read-only collection list. Only an assigned conductor sees booking references.
 async function conductorDue(tx,uid,q,ctx,ids){
  await conductorAccess(tx,uid,q,ctx.ownerId);
  if(ids.size>20)fail('Due history requires review');
  const result=[];for(const bookingId of [...ids].sort()){
   const x=await load(tx,bookingId);
   if(x.q.key!==q.key||x.p.ownerId!==ctx.ownerId||x.p.channel!=='boarding'||x.p.state!=='pending')fail('Due booking evidence mismatch');
   const collectionAllowed=x.ctx.fresh&&clock()>=Date.parse(x.b.route.boardingAt)-30*60000&&clock()<Date.parse(x.b.route.dropoffAt);
   result.push({bookingId,seatIds:x.b.selectedSeats,amountPaise:x.p.split.farePaise,from:x.b.route.from,to:x.b.route.to,boardingAt:x.b.route.boardingAt,collectionAllowed});
  }return result;
 }
 async function collectMixedBoarding(token,raw){const uid=actor(token);exact(raw,['bookingId','cashReceivedPaise']);return db.runTransaction(async tx=>{const x=await load(tx,raw.bookingId);if(x.p.channel!=='boarding'||raw.cashReceivedPaise!==x.p.split.farePaise)fail('Exact boarding fare required');
  await conductorAccess(tx,uid,x.q,x.p.ownerId);
  if(x.p.state==='paid'){if(x.p.collectedBy!==uid)fail('Collection already recorded');return out(x.b,x.p,true);}if(!x.ctx.fresh||x.p.state!=='pending'||clock()<Date.parse(x.b.route.boardingAt)-30*60000||clock()>=Date.parse(x.b.route.dropoffAt))fail('Outside collection window');return update(tx,x,'paid',{collectedBy:uid,paidAtMs:clock()});});}
 async function cancelMixedBoarding(token,raw){const uid=actor(token);exact(raw,['bookingId']);return db.runTransaction(async tx=>{const x=await load(tx,raw.bookingId);if(x.p.channel!=='boarding')fail('Online cancellation requires verified gateway lifecycle');if(uid===x.p.actorUid)await own(tx,x,uid,token);else await access(tx,uid,{},'admin');if(x.p.state==='unpaid_cancelled')return out(x.b,x.p,true);if(x.p.state!=='pending'||clock()>=Date.parse(x.b.route.boardingAt))fail('Paid or boarded: manual review');return update(tx,x,'unpaid_cancelled',{cancelledBy:uid,cancelledAtMs:clock()});});}
 // Before the order claim, no external request could have been authorized. After
 // it, even a lost order response is uncertain: retain claims for reconciliation.
 async function closeUnstartedOnline(token,raw){const uid=customerActor(token,'customer');exact(raw,['bookingId']);return db.runTransaction(async tx=>{const x=await load(tx,raw.bookingId);await own(tx,x,uid,token);if(x.p.channel!=='online')fail('Online only');if(x.p.state==='unpaid_cancelled')return out(x.b,x.p,true);if(x.p.state!=='pending')fail('Gateway outcome uncertain; hold retained');return update(tx,x,'unpaid_cancelled',{accountId:x.p.accountId,cancelledBy:uid,cancelledAtMs:clock()});});}
 async function refundAccess(tx,uid,b,token){refundGate();const x=await load(tx,b);await own(tx,x,uid,token);if(x.p.channel!=='online'||!wasPaid(x.p.state))fail('Paid online booking required');return x;}
 const details=x=>({...out(x.b,x.p,true),paymentId:x.p.paymentId,accountId:x.p.accountId});
 const preserved=x=>({accountId:x.p.accountId,orderId:x.p.orderId,paymentId:x.p.paymentId,paidAtMs:x.p.paidAtMs});
 async function quoteMixedRefund(token,raw){const uid=customerActor(token,'customer');exact(raw,['bookingId']);return db.runTransaction(async tx=>{const x=await refundAccess(tx,uid,raw.bookingId,token);return refundedState(x.p.state)?out(x.b,x.p,true):{...out(x.b,x.p,true),...policy(x.p.split.farePaise,x.b.route.boardingAt,clock())};});}
 async function requestMixedRefund(token,raw){const uid=customerActor(token,'customer');exact(raw,['bookingId','expectedRefundPaise']);return db.runTransaction(async tx=>{const x=await refundAccess(tx,uid,raw.bookingId,token);if(refundedState(x.p.state)){if(raw.expectedRefundPaise!==x.p.refund.refundPaise)fail('Refund quote mismatch');return out(x.b,x.p,true);}const requestedAtMs=clock(),r={requestedAtMs,...policy(x.p.split.farePaise,x.b.route.boardingAt,requestedAtMs)};if(raw.expectedRefundPaise!==r.refundPaise)fail('Refund quote changed');tx.create(db.doc(refundPath(x.p.bookingId)),liability({...x.p,refund:r}));return update(tx,x,r.refundPaise?'refund_requested':'cancelled_no_refund',{...preserved(x),refund:r});});}
 async function claimMixedRefund(token,raw){const uid=customerActor(token,'customer');exact(raw,['bookingId']);return db.runTransaction(async tx=>{const x=await refundAccess(tx,uid,raw.bookingId,token);if(!refundedState(x.p.state))fail('Cancellation required');const claimed=x.p.state==='refund_requested';if(claimed){update(tx,x,'refund_creating',{...preserved(x),refund:x.p.refund});}return {...details(x),state:claimed?'refund_creating':x.p.state,claimed};});}
 async function readMixedRefund(token,raw){const uid=customerActor(token,'customer');exact(raw,['bookingId']);return db.runTransaction(async tx=>{const x=await refundAccess(tx,uid,raw.bookingId,token);if(!refundedState(x.p.state))fail('Cancellation required');return details(x);});}
 async function syncMixedRefund(token,raw){const uid=customerActor(token,'customer');exact(raw,['bookingId','refundId']);if(!id(raw.refundId,'rfnd')||typeof provider.fetchRefund!=='function')fail('Trusted refund fetch required');const first=await readMixedRefund(token,{bookingId:raw.bookingId});if(!['refund_creating','refund_pending','refund_review','refunded'].includes(first.state)||first.refundId&&first.refundId!==raw.refundId)fail('Refund identity conflict');const r=await provider.fetchRefund(first.paymentId,raw.refundId);
  return db.runTransaction(async tx=>{const x=await refundAccess(tx,uid,raw.bookingId,token);return applyRefund(tx,x,r,raw.refundId);});}
 async function applyRefund(tx,x,r,refundId){const old=x.p.refund;if(!old||!['refund_creating','refund_pending','refund_review','refunded'].includes(x.p.state)||old.refundId&&old.refundId!==refundId||r?.entity!=='refund'||r.id!==refundId||r.payment_id!==x.p.paymentId||r.amount!==old.refundPaise||r.currency!=='INR'||r.receipt!==x.p.bookingId||!['pending','processed','failed'].includes(r.status))fail('Fetched refund mismatch');
   if(x.p.state==='refunded'||x.p.state==='refund_review'){if(x.p.state==='refunded'&&r.status!=='processed'||x.p.state==='refund_review'&&r.status!=='failed')fail('Refund status requires manual review');return out(x.b,x.p,true);}
   if(!old.refundId){if(await read(tx,indexPath('refund',r.id)))fail('Refund ID conflict');tx.create(db.doc(indexPath('refund',r.id)),{...mapping(x.p),paymentId:x.p.paymentId});}
   return update(tx,x,r.status==='processed'?'refunded':r.status==='failed'?'refund_review':'refund_pending',{...preserved(x),refund:{...old,refundId:r.id}});
 }
 // Internal capability from the signed raw-body gateway. Never construct a user token.
 // Existing bound indices only; no new order/refund POST, no cancellation initiation.
 async function reconcileMixedEvent(cap,event){
  const verify=()=>{if(!provider?.webhookCapability||cap!==provider.webhookCapability||typeof provider.webhookGuard!=='function')fail('Webhook capability required');provider.webhookGuard();gateGlobal();if(event?.accountId!==account())fail('Webhook account mismatch');};
  verify();const capture=event.kind==='capture';
  if(!capture&&event.kind!=='refund')fail('Unsupported reconciliation event');
  if(!id(event.paymentId,'pay')||!id(capture?event.orderId:event.refundId,capture?'order':'rfnd'))fail('Invalid event identity');
  if(!capture)refundGate();
  async function find(tx){verify();if(!capture)refundGate();const m=await read(tx,indexPath(capture?'order':'payment',capture?event.orderId:event.paymentId));if(!m)return null;
   if(m.accountId!==event.accountId||!bid(m.bookingId))fail('Webhook index mismatch');const x=await load(tx,m.bookingId);
   if(x.p.channel!=='online'||x.p.accountId!==event.accountId||(capture?(x.p.orderId!==event.orderId||!eq(m,mapping(x.p))):(x.p.paymentId!==event.paymentId||!eq(m,{...mapping(x.p),orderId:x.p.orderId}))))fail('Webhook binding mismatch');return x;
  }
  const first=await db.runTransaction(find);if(!first)return {state:'unmatched',replayed:false};
  // Delayed payment notification cannot restore a cancelled/refunded booking.
  function capturedReplay(x){if(!wasPaid(x.p.state))return false;if(x.p.paymentId!==event.paymentId)fail('Webhook payment conflict');return true;}
  function refundReady(x){if(!['refund_creating','refund_pending','refund_review','refunded'].includes(x.p.state)||x.p.refund?.refundId&&x.p.refund.refundId!==event.refundId)fail('Refund event requires manual review');}
  if(capture&&capturedReplay(first))return {state:first.p.state,replayed:true};
  if(!capture)refundReady(first);
  const evidence=capture?await Promise.all([provider.fetchOrder(first.p.orderId),provider.fetchPayment(event.paymentId)]):[await provider.fetchRefund(first.p.paymentId,event.refundId)];
  return db.runTransaction(async tx=>{const x=await find(tx);if(!x||x.p.bookingId!==first.p.bookingId)fail('Webhook binding changed');
   if(capture&&capturedReplay(x))return {state:x.p.state,replayed:true};
   if(!capture)refundReady(x);
   const r=capture?await applyCapture(tx,x,evidence[0],evidence[1],event.paymentId):await applyRefund(tx,x,evidence[0],event.refundId);
   return {state:r.state,replayed:r.replayed};
  });
 }
 // Internal read-only allocation for an existing, fully validated booking snapshot.
 // Never use this result as a bank reconciliation or payout instruction. No public route.
 async function settlementAllocation(token,raw){
  const uid=actor(token);exact(raw,['bookingId']);gateGlobal();
  return db.runTransaction(async tx=>{
   // Require explicit super-admin access before loading the full booking evidence.
   await access(tx,uid,null,'admin');
   const x=await load(tx,raw.bookingId),p=x.p,s=p.split;
   const result={bookingId:p.bookingId,channel:p.channel,state:p.state,settlementStatus:'not_reconciled',payoutAllowed:false,payablePaise:null};
   if(['pending','order_creating','order_ready','unpaid_cancelled'].includes(p.state))
    return {...result,allocationStatus:'unpaid',retainedPaise:0,platformPaise:0,agentPaise:0,ownerPaise:0};
   if(['refund_requested','refund_creating','refund_pending','refund_review'].includes(p.state))
    return {...result,allocationStatus:'refund_unresolved',retainedPaise:null,platformPaise:null,agentPaise:null,ownerPaise:null};
   if(!['paid','refunded','cancelled_no_refund'].includes(p.state))fail('Allocation state requires review');
   const refund=p.state==='refunded'?p.refund.refundPaise:0;
   const retained=s.farePaise-refund;
   const net=retained===0?{platformPaise:0,agentPaise:0,ownerPaise:0}:splitFare({farePaise:retained,platformBps:s.platformBps,agentBps:s.agentBps,channel:s.channel});
   return {...result,allocationStatus:'snapshot_allocation_only',retainedPaise:retained,platformPaise:net.platformPaise,agentPaise:net.agentPaise,ownerPaise:net.ownerPaise,platformAdjustmentPaise:s.platformPaise-net.platformPaise,agentAdjustmentPaise:s.agentPaise-net.agentPaise};
  });
 }
 async function ticketEvidence(token,bookingId){return db.runTransaction(async tx=>{const x=await load(tx,bookingId);const uid=token===null?x.p.actorUid:customerActor(token,'customer');await own(tx,x,uid,token);if(x.p.state!=='paid'||x.b.status!=='confirmed'||x.b.paymentStatus!=='paid')fail('Paid ticket required');return {booking:x.b,templates:x.ctx.ts};});}
 return {settlementAllocation,conductorAccess,conductorDue,ticketEvidence,reserveMixed,recoverMixed,claimMixedOrder,assertMixedCheckout,bindMixedOrder,verifyMixedCapture,collectMixedBoarding,cancelMixedBoarding,closeUnstartedOnline,quoteMixedRefund,requestMixedRefund,claimMixedRefund,readMixedRefund,syncMixedRefund,reconcileMixedEvent};
}
module.exports={build};
