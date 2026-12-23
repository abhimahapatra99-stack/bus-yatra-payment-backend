'use strict';
const agent=require('./agent-original.cjs'),{splitFare}=require('./commission.cjs'),{isDeepStrictEqual:eq}=require('node:util'),{request}=require('./original-chart.cjs'),{reservationPath,ledgerPath}=require('./original-boarding.cjs');
const fareV2=require('./fare-policy.cjs');
const pb='partner_private/control/',id=agent.id,deny=()=>{throw Error('Report access denied or evidence requires review');};
// A booking report is never payment-provider or bank reconciliation evidence.
// No payable amount can be inferred from gross fares, demo captures or pending cash refunds.
function settlementReview(totals,syntheticOnly){
 const blockers=['settlement_policy_and_reconciliation_required'];
 if(syntheticOnly)blockers.push('synthetic_only');
 for(const [field,reason] of [
  ['boardingDuePaise','unpaid_boarding'],['cashRefundReviewPaise','cash_refund_review'],
  ['onlineRecordedPaise','online_recorded_not_reconciled'],['syntheticOnlinePendingPaise','synthetic_online_pending'],
  ['syntheticRefundReviewPaise','synthetic_refund_review'],['unclassifiedCount','unclassified_records']
 ])if(Number.isSafeInteger(totals[field])&&totals[field]>0)blockers.push(reason);
 return {status:'not_reconciled',payoutAllowed:false,payablePaise:null,syntheticOnly:syntheticOnly===true,blockers};
}
function service(db,{enabled=()=>false,superAdminUids=()=>[],now=()=>new Date()}={}){
 const get=async(tx,p)=>{const s=await tx.get(db.doc(p));return s.exists?s.data():null;};
 async function role(tx,uid){if(!enabled())deny();id(uid);const u=await get(tx,'users/'+uid),m=await get(tx,'partner_access/'+uid);if(u?.role==='admin'&&!m&&superAdminUids().includes(uid))return {kind:'admin'};if(u?.role!=='customer'||m?.uid!==uid||m.active!==true)deny();if(m.kind==='owner'){const o=await get(tx,pb+'operators/'+id(m.ownerId));if(o?.ownerId!==m.ownerId||o.ownerUid!==uid||o.active!==true)deny();return {kind:'owner',ownerId:m.ownerId};}if(m.kind==='agent'){const a=await get(tx,'partner_agents/'+uid);if(a?.uid===uid&&a.active===true)return {kind:'agent'};}deny();}
 async function mapping(tx,busId,r){const m=await get(tx,pb+'bus_mappings/'+busId);if(m?.busId!==busId||m.active!==true||(r.kind==='owner'&&m.ownerId!==r.ownerId))deny();const o=await get(tx,pb+'operators/'+id(m.ownerId));if(o?.ownerId!==m.ownerId||o.active!==true)deny();return m;}
 async function buses(uid,q){if(!eq(q,{}))deny();return db.runTransaction(async tx=>{const r=await role(tx,uid),c=db.collection(pb+'bus_mappings'),s=await tx.get((r.kind==='owner'?c.where('ownerId','==',r.ownerId):c).limit(101));if(s.size>100)deny();const rows=[];for(const d of s.docs){const m=d.data();if(m.active!==true)continue;await mapping(tx,id(d.id),r);const b=await get(tx,'buses/'+d.id);if(!b)deny();rows.push({busId:d.id,busName:String(b.busName||d.id).slice(0,100),from:String(b.from||'').slice(0,100),to:String(b.to||'').slice(0,100)});}return {scope:r.kind,buses:rows};});}
 async function report(uid,raw){const q=request(raw);return db.runTransaction(async tx=>{const r=await role(tx,uid),m=await mapping(tx,q.busId,r),s=await tx.get(db.collection('bookings').where('busId','==',q.busId).limit(1001));if(s.size>1000)deny();const totals={cashReportedPaise:0,boardingCollectedPaise:0,boardingDuePaise:0,onlineRecordedPaise:0,cashRefundReviewPaise:0,agentCommissionPaise:0,platformCommissionPaise:0,ownerSharePaise:0,unclassifiedCount:0},rows=[];
 const sum=(k,v)=>{if(!Number.isSafeInteger(v)||v<0||!Number.isSafeInteger(totals[k]+v))deny();totals[k]+=v;};
 const parent=await get(tx,'journeys/'+q.busId+'_'+q.date+(q.isReturnTrip?'_return':''));
 if(parent?.inventoryMigrationState==='segment_rehearsal'){
  const {sales}=await require('./segment-original.cjs').service(db).audit(tx,q);
  Object.assign(totals,{syntheticOnlinePaise:0,syntheticOnlinePendingPaise:0,syntheticRefundReviewPaise:0,syntheticRefundedPaise:0,syntheticCancelledNoRefundPaise:0});
  for(const b of sales){if(r.kind==='owner'&&b.ownerId!==r.ownerId)continue;if(r.kind==='agent'&&(b.mode!=='agent'||b.actorUid!==uid||b.ownerId!==m.ownerId))continue;
   if(b.mode==='agent'&&b.ownerId!==m.ownerId)deny();
   if(b.channel){if(b.ownerId!==m.ownerId)deny();let category=b.paymentState;
    if(b.channel==='online'){if(b.paymentState==='pending')sum('syntheticOnlinePendingPaise',b.farePaise);else if(b.paymentState==='paid')sum('syntheticOnlinePaise',b.farePaise);else if(b.paymentState==='refund_requested')sum('syntheticRefundReviewPaise',b.refundPaise);else if(b.paymentState==='refunded')sum('syntheticRefundedPaise',b.refundPaise);else if(b.paymentState==='cancelled_no_refund')sum('syntheticCancelledNoRefundPaise',b.farePaise);category='synthetic_online_'+b.paymentState;}
    else if(b.channel==='boarding'){if(b.paymentState==='pending')sum('boardingDuePaise',b.farePaise);else if(b.paymentState==='paid')sum('boardingCollectedPaise',b.farePaise);category='synthetic_boarding_'+b.paymentState;}
    if(b.split){sum('agentCommissionPaise',b.split.agentPaise);sum('platformCommissionPaise',b.split.platformPaise);sum('ownerSharePaise',b.split.ownerPaise);}
    rows.push({bookingId:b.bookingId,category,farePaise:b.farePaise,...(b.split&&r.kind==='agent'?{agentCommissionPaise:b.split.agentPaise}:{})});continue;
   }
   const cancelled=b.status==='cancelled';sum(cancelled?'cashRefundReviewPaise':'cashReportedPaise',b.farePaise);
   if(b.split){sum('agentCommissionPaise',b.split.agentPaise);sum('platformCommissionPaise',b.split.platformPaise);sum('ownerSharePaise',b.split.ownerPaise);}
   rows.push({bookingId:b.bookingId,category:cancelled?'cash_refund_review':'cash_reported',farePaise:b.farePaise,...(b.split&&r.kind==='agent'?{agentCommissionPaise:b.split.agentPaise}:{})});
  }
  if(r.kind==='agent'){delete totals.platformCommissionPaise;delete totals.ownerSharePaise;delete totals.onlineRecordedPaise;}return {scope:r.kind,...q,totals,rows,generatedAt:now().toISOString(),settlementStatus:'not_reconciled',settlementReview:settlementReview(totals,true),coverage:'synthetic_segment_payment_rehearsal'};
 }
 if(fareV2.stage(db))Object.assign(totals,{onlineRefundEstimatePaise:0,legacyOnlinePaise:0});
 require('./inventory-mode.cjs').assertLegacyWritable(parent);
 // Never present a segment booking in the legacy report if its parent is missing or wrong.
 if(s.docs.some(d=>{const b=d.data();return (b.segmentWriterVersion===1||b.segmentPaymentVersion===1)&&b.journeyDateString===q.date&&(b.isReturnTrip===true)===q.isReturnTrip;}))deny();
 
 for(const d of s.docs){const b=d.data();if(b.journeyDateString!==q.date||(b.isReturnTrip===true)!==q.isReturnTrip)continue;if(r.kind==='owner'&&b.ownerId!==m.ownerId)continue;if(r.kind==='agent'&&(b.counterActorUid!==uid||b.ownerId!==m.ownerId||!(b.bookingChannel==='agent_counter'||b.boardingActorKind==='agent')))continue;
 const bid=id(d.id),fare=b.total*100;let category='review',split=null;if(b.bookingId!==bid||!Number.isSafeInteger(fare)||fare<=0||!['pending','confirmed','cancelled'].includes(b.status)){sum('unclassifiedCount',1);continue;}
 let allocation=null;
 if(b.farePolicyV2){
  if(!fareV2.stage(db)||b.ownerId!==m.ownerId||b.busId!==q.busId||b.boardingVersion)deny();
  const locked=await get(tx,fareV2.path(bid));
  allocation=fareV2.verify(b,locked);
  if(b.bookingChannel&&(!['agent_counter','owner_counter'].includes(b.bookingChannel)||!eq((await get(tx,agent.ledgerPath(bid)))?.split,locked.split)))deny();
 }
 if(b.boardingVersion===1){const v=await get(tx,reservationPath(bid)),l=await get(tx,ledgerPath(bid));if(b.ownerId!==m.ownerId||b.serverCounterVersion!==1||b.bookingType!=='counter'||b.paymentMethod!=='Pay on Boarding'||b.razorpayPaymentId||b.razorpayOrderId||!v||v.bookingId!==bid||v.actorUid!==b.counterActorUid||v.ownerId!==b.ownerId||v.policyVersion!==b.policyVersion||v.kind!==b.boardingActorKind||!['agent','owner','admin'].includes(v.kind)||v.requestHash!==b.counterRequestHash||!eq(v.split,splitFare({farePaise:fare,platformBps:v.split?.platformBps,agentBps:v.split?.agentBps,channel:v.kind==='agent'?'agent_counter':'owner_counter'})))deny();
 if(b.status==='pending'&&b.paymentStatus==='boarding_due'&&v.state==='reserved'&&!l){category='boarding_due';sum('boardingDuePaise',fare);}else if(b.status==='cancelled'&&b.paymentStatus==='unpaid_cancelled'&&v.state==='cancelled'&&!l){category='unpaid_cancelled';}else if(b.status==='confirmed'&&b.paymentStatus==='paid'&&v.state==='collected'&&l?.bookingId===bid&&l.ownerId===v.ownerId&&l.actorUid===v.actorUid&&l.policyVersion===v.policyVersion&&l.state==='cash_reported_unreconciled'&&typeof b.collectedBy==='string'&&l.collectedBy===b.collectedBy&&eq(l.split,v.split)){category='boarding_cash_reported';sum('boardingCollectedPaise',fare);split=v.split;}else deny();
 }else if(b.serverCounterVersion===1&&b.paymentMethod==='Cash'&&b.paymentStatus==='paid'&&b.bookingType==='counter'&&!b.razorpayOrderId&&!b.razorpayPaymentId){if(['agent_counter','owner_counter'].includes(b.bookingChannel)){if(b.ownerId!==m.ownerId)deny();const own=b.bookingChannel==='owner_counter',ledger=await get(tx,agent.ledgerPath(bid)),l=own?await agent.ownerEvidence(p=>get(tx,p),b,ledger):agent.verify(b,ledger),rev=await get(tx,agent.reversalPath(bid));if(b.status==='confirmed'&&!rev)split=l.split;else if(b.status==='cancelled'&&eq(rev,(own?agent.ownerReversal:agent.reversal)(l))&&b.refundStatus==='cash_manual_review'){}else deny();}else if(r.kind!=='admin')deny();if(b.status==='confirmed'){category='cash_reported';sum('cashReportedPaise',fare);}else if(b.status==='cancelled'&&b.refundStatus==='cash_manual_review'){category='cash_refund_review';sum('cashRefundReviewPaise',allocation?allocation.refundPaise:fare);}else deny();
 }else if(allocation&&r.kind!=='agent'&&b.paymentMethod==='Razorpay'){
  if(b.status==='cancelled'){
   const claim=await get(tx,'refunds/'+bid+'_cancellation');
   if(claim?.bookingId!==bid||claim.policyVersion!=='app_first_v2'||claim.paymentId!==b.razorpayPaymentId||claim.refundAmountPaise!==allocation.refundPaise||claim.paidAmountPaise!==fare)deny();
   category='online_cancelled_gross';sum('onlineRefundEstimatePaise',allocation.refundPaise);
  }else{category='online_recorded_not_reconciled';sum('onlineRecordedPaise',fare);}
 }else if(r.kind==='admin'&&b.paymentMethod==='Razorpay'&&b.status==='confirmed'&&b.paymentStatus==='paid'&&b.razorpayPaymentId&&b.razorpayOrderId){category='online_recorded_not_reconciled';sum('onlineRecordedPaise',fare);if(fareV2.stage(db))sum('legacyOnlinePaise',fare);}else{if(allocation)deny();sum('unclassifiedCount',1);}
 if(allocation)split=allocation;
 if(split){sum('agentCommissionPaise',split.agentPaise);sum('platformCommissionPaise',split.platformPaise);sum('ownerSharePaise',split.ownerPaise);}rows.push({bookingId:bid,category,farePaise:fare,...(split&&r.kind==='agent'?{agentCommissionPaise:split.agentPaise}:{})});}
 // No cross-role private shares, no inferred cash settlement or bank/gateway verification.
 if(r.kind==='agent'){delete totals.platformCommissionPaise;delete totals.ownerSharePaise;delete totals.onlineRecordedPaise;delete totals.onlineRefundEstimatePaise;delete totals.legacyOnlinePaise;}return {scope:r.kind,...q,totals,rows,generatedAt:now().toISOString(),settlementStatus:'not_reconciled',settlementReview:settlementReview(totals,false),coverage:r.kind==='admin'?'mapped_bus_booking_records':'explicit_owner_attribution_only'};});}
 return {buses,report};
}
function register(app,opts){for(const action of ['buses','report'])app.post('/staff/original-accounting-'+action,opts.authMiddleware,async(req,res)=>{try{if(!req.firebaseUser||(req.firebaseUser.firebase?.sign_in_provider==='phone'&&!require('./auth-policy.cjs').phoneAuthorized(req.firebaseUser)))deny();return res.json({success:true,...await service(opts.db,opts)[action](req.firebaseUser.uid,req.body)});}catch{return res.status(409).json({success:false,message:'Report unavailable or records require review.'});}});}
module.exports={service,register,settlementReview};
