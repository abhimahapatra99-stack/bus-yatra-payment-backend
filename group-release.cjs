'use strict';
// Background checks must still own the lease inside the transaction.
// Expire a LOCAL lease only. Payment can still arrive. No gateway finality implied.
const {isDeepStrictEqual:eq}=require('node:util');
const ms=x=>x instanceof Date?x.getTime():x?.toMillis?.();
async function reconcile(db,order,evidence,legacy){
 const key='razorpay_orders/'+order.orderId;
 return db.runTransaction(async tx=>{
   async function get(k){const s=await tx.get(db.doc(k));return s.exists?s.data():null}
   const o=await get(key);
   if(!o||o.orderId!==order.orderId||!/^order_[a-zA-Z0-9]+$/.test(o.orderId))return 'review';
   if(evidence.lease){
     evidence.guard();
     if(o.holdLease!==evidence.lease||ms(o.holdCheckAt)<=Date.now()||!Number.isFinite(ms(o.holdCheckAt))||
        o.seatLinkVersion!==1||!require('./booking-domain.cjs').legacyPaymentRecordAllowed(o)||
        ms(o.holdStartedAt)!==ms(order.holdStartedAt)||ms(o.holdStartedAt)+900000!==ms(o.holdExpiresAt))return 'review';
   }
   if(o.localHoldReleased===true)return 'already released';
   if(o.paymentReview||o.recoveryStatus||o.bookingSaved||o.status!=='created'||o.verified!==false||o.paymentCaptured||o.paymentId||o.razorpayPaymentId||
      o.amount!==order.amount||o.currency!=='INR'||!Number.isSafeInteger(o.amount)||o.amount<=0||!['male','female','other'].includes(o.gender)||o.gender!==order.gender||o.busId!==order.busId||o.journeyDate!==order.journeyDate||o.isReturnTrip!==order.isReturnTrip||
      o.journeyKey!==order.journeyKey||o.bookingId!==order.bookingId||o.userId!==order.userId||
      !/^BY[0-9]+$/.test(o.bookingId)||!o.userId||o.journeyKey!==o.busId+'_'+o.journeyDate+(o.isReturnTrip?'_return':'')||
      !Number.isFinite(ms(o.holdExpiresAt))||ms(o.holdExpiresAt)!==ms(order.holdExpiresAt))return 'review';
   if(ms(o.holdExpiresAt)>Date.now())return 'active';
   const {gatewayOrder:g,attempts:r}=evidence;
   if(!g||!r||g.id!==o.orderId||g.receipt!==o.bookingId||g.currency!==o.currency||
      g.amount!==o.amount||g.amount_paid!==0||g.amount_due!==o.amount||!Array.isArray(r.items)||
      !(g.status==='attempted'&&r.items.length>0||
        evidence.lease&&g.status==='created'&&g.attempts===0&&r.entity==='collection'&&r.items.length===0)||r.count!==r.items.length||g.attempts!==r.count||
      r.items.some(x=>!x||!/^pay_[A-Za-z0-9]+$/.test(x.id)||x.order_id!==o.orderId||
         x.status!=='failed'||x.captured!==false||x.currency!=='INR'||x.amount!==o.amount)||
      new Set(r.items.map(x=>x.id)).size!==r.count)return 'review';
   if(!Array.isArray(o.selectedSeats)||!Array.isArray(o.protectedSeatIds)||!o.selectedSeats.length||o.selectedSeats.length>10||
      o.protectedSeatIds.length>o.selectedSeats.length||(o.gender!=='female'&&o.protectedSeatIds.length)||
      typeof o.isReturnTrip!=='boolean'||!/^[-_A-Za-z0-9]+$/.test(o.busId)||!/^\d{4}-\d{2}-\d{2}$/.test(o.journeyDate))return 'review';
   const base='journeys/'+o.journeyKey;
   legacy(await get(base));
   if(await get('bookings/'+o.bookingId)||await get('payment_recovery/'+o.orderId)||await get('payment_recovery/order-create-'+o.orderId))return 'review';
   if(!Array.isArray(o.selectedSeats)||!Array.isArray(o.protectedSeatIds)||!o.selectedSeats.length||
      !eq(o.selectedSeats,order.selectedSeats)||!eq(o.protectedSeatIds,order.protectedSeatIds))return 'review';
   const ids=[...o.selectedSeats,...o.protectedSeatIds];
   if(ids.length>20||new Set(ids).size!==ids.length||ids.some(s=>typeof s!=='string'||!/^[-_a-zA-Z0-9]+$/.test(s)))return 'review';
   const writes=[];
   const templates=new Map();
   const template=async id=>{
     if(!templates.has(id))templates.set(id,await get('buses/'+o.busId+'/seats/'+id));
     return templates.get(id);
   };
   const permitted=['seatLink','seatId','status','femaleOnly','holdExpiresAt','updatedAt'];
   const privateKeys=[...permitted,'holdBookingId','holdUserId','busId','journeyDate','protectedByBookingId'];
   const only=(row,keys)=>row&&Object.keys(row).every(k=>keys.includes(k));
   for(const id of ids){
     const ckey=base+'/seats/'+id,pkey=base+'/seat_status/'+id;
     const c=await get(ckey),p=await get(pkey),t=await template(id);
     const paired=o.protectedSeatIds.includes(id);
     if(!only(c,privateKeys)||!only(p,permitted)||t?.seatId!==id||t.blocked||t.femaleOnly||
       (t.status!=null&&String(t.status).toLowerCase()!=='available'))return 'review';
     const peer=t.pairSeatId;
     if(peer==null||peer===''){
       if(paired)return 'review';
     }else{
       if(typeof peer!=='string'||!/^[-_a-zA-Z0-9]+$/.test(peer)||peer===id)return 'review';
       const other=await template(peer);
       if(other?.pairSeatId!==id||other.seatId!==peer||other.seatType!==t.seatType)return 'review';
       if(paired&&!o.selectedSeats.includes(peer))return 'review';
       if(!ids.includes(peer)){
         // Never infer that a pre-existing female restriction can be discarded.
         if(o.gender==='female')return 'review';
         for(const kind of ['seats','seat_status']){
           const neighbour=await get(base+'/'+kind+'/'+peer);
           if(neighbour&&(!only(neighbour,['seatId','status','updatedAt'])||
              neighbour.seatId!==peer||neighbour.status!=='available'))return 'review';
         }
       }
     }
     if(c?.holdBookingId!==o.bookingId||c?.holdUserId!==o.userId||
        c.busId!==o.busId||c.holdAttemptId||c.pairPeer||
        (paired?c.protectedByBookingId!==o.bookingId:!!c.protectedByBookingId))return 'review';
     if(!require('./c13-seat.cjs')(c,p,id,o,paired))return 'review';
     for(const r of [c,p]){
       if(r?.seatId!==id||r.status!==(paired?'femaleOnly':'pendingPayment')||(paired?r.femaleOnly!==true:(r.femaleOnly!=null&&r.femaleOnly!==false))||
          r.bookingId||r.boardingDue||r.serverCounterVersion||r.paymentStatus||r.razorpayPaymentId||
          ms(r.holdExpiresAt)!==ms(o.holdExpiresAt))return 'review';
     }
     writes.push([ckey,id],[pkey,id]);
   }
   for(const [key,id] of writes)tx.set(db.doc(key),{seatId:id,status:'available'});
   tx.create(db.doc('expiry_watch/'+o.orderId),{orderId:o.orderId,bookingId:o.bookingId,state:'monitor_late_payment',createdAt:new Date()});
   tx.update(db.doc(key),{localHoldReleased:true,localHoldReleasedAt:new Date()});
   return 'released';
 });
}
module.exports=reconcile;
