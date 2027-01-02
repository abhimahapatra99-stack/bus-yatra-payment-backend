'use strict';
const {splitFare}=require('./commission.cjs');
const {id}=require('./agent-original.cjs');
const {isDeepStrictEqual:eq}=require('node:util');
const check=v=>{if(!v)throw Error('Booking commission evidence missing or changed. Review required.');};
const base='partner_private/control/';
const path=bid=>base+'fare_v2/'+id(bid);
function environment(db){
 const project=db?.projectId;
 if(!project||project!==process.env.BUSYATRA_HOLD_PROJECT_ID)return false;
 const mode=project==='bus-yatra-staging'?'test':project==='bus-yatra-3dc11'?'live':null;
 return !!mode&&process.env.RAZORPAY_KEY_ID?.startsWith('rzp_'+mode+'_')===true;
}
async function lock(get,busId,farePaise){
 const m=await get(base+'bus_mappings/'+id(busId));
 check(m?.active===true&&m.busId===busId);
 const o=await get(base+'operators/'+id(m.ownerId));
 check(o?.active===true&&o.ownerId===m.ownerId);
 const policyVersion=id(o.policyVersion);
 const p=await get(base+'operators/'+m.ownerId+'/policies/'+policyVersion);
 check(p?.active===true&&p.ownerId===o.ownerId&&p.version===policyVersion);
 return {busId,ownerId:m.ownerId,policyVersion,split:splitFare({farePaise,platformBps:p.platformBps,agentBps:0,channel:'online'})};
}
function cancel(split,percent){
 check([90,50,0].includes(percent)&&eq(split,splitFare(split)));
 const {farePaise,platformPaise}=split;
 const balance=farePaise-platformPaise;
 const refundPaise=Number(BigInt(balance)*BigInt(percent)/100n);
 return {farePaise,platformPaise,agentPaise:0,ownerPaise:balance-refundPaise,refundPaise,percent};
}
function verify(b,l){
 check(l&&l.bookingId===b.bookingId&&l.busId===b.busId&&l.ownerId===id(b.ownerId)&&l.policyVersion===id(b.policyVersion)&&b.farePolicyV2===true&&b.paymentStatus==='paid');
 const s=l.split;
 check(eq(s,splitFare(s))&&s.farePaise===b.total*100);
 check(b.paymentMethod==='Razorpay'&&b.bookingType==='online'&&s.channel==='online'&&l.orderId&&l.orderId===b.razorpayOrderId&&l.paymentId&&l.paymentId===b.razorpayPaymentId);
 if(b.status==='confirmed'){check(!l.cancellation);return s;}
 check(b.status==='cancelled'&&l.cancellation);
 const c=cancel(s,l.cancellation.percent);
 check(eq(c,l.cancellation)&&c.refundPaise===b.refundAmountPaise&&c.percent===b.refundPercentage);
 return c;
}
function fee(db,order,orderId){
 if(!order.fareLockV2){check(order.farePolicyV2===undefined&&order.fareLockV2===undefined);return {};}
 const f=order.fareLockV2;
 check(environment(db)&&order.farePolicyV2===true&&orderId===order.orderId&&f.busId===order.busId&&
   f.split.channel==='online'&&order.currency==='INR'&&f.split.farePaise===order.amount&&
   order.amount===order.total*100&&eq(f.split,splitFare(f.split)));
 return {appFeePaise:f.split.platformPaise};
}
function issue(tx,db,order,orderId,paymentId){
 fee(db,order,orderId);
 const f=order.fareLockV2;
 if(!f)return {};
 check(paymentId&&order.bookingId);
 tx.create(db.doc(path(order.bookingId)),{...f,bookingId:order.bookingId,orderId,paymentId});
 return {ownerId:id(f.ownerId),policyVersion:id(f.policyVersion),farePolicyV2:true};
}
async function quote(db,tx,b,raw,bookingId){
 if(!b.farePolicyV2)return raw;
 check(b.bookingId===bookingId&&environment(db)&&raw.onlinePaid&&b.razorpayPaymentId&&Number.isFinite(raw.departure?.getTime()));
 const ref=db.doc(path(b.bookingId));
 const l=(await (tx?tx.get(ref):ref.get())).data();
 const split=verify(b,l);
 check(raw.paidAmountPaise===split.farePaise&&b.status==='confirmed');
 const c=cancel(split,raw.refundPercentage);
 return {...raw,allocation:c,refundAmountPaise:c.refundPaise,refundStatus:c.refundPaise?'initiating':'not_eligible'};
}
function commit(db,tx,b,quote,request){
 const c=quote.allocation;
 if(!c){check(request?.farePolicyV2!==true);return;}
 check(request?.farePolicyV2===true&&request.expectedRefundPaise===c.refundPaise&&request.expectedFeePaise===c.platformPaise&&request.bookingId===b.bookingId);
 tx.update(db.doc(path(b.bookingId)),{cancellation:c});
}
module.exports={environment,lock,path,verify,issue,quote,commit,cancel,fee};
