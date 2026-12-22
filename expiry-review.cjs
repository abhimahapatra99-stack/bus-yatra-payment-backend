'use strict';
// Emulator-only policy experiment. No production credentials or network adapter.
// Expire a LOCAL lease only. Payment can still arrive. No gateway finality implied.
const {isDeepStrictEqual:eq}=require('node:util');
const ms=x=>x instanceof Date?x.getTime():x?.toMillis?.();
async function reconcile(db,order,evidence,legacy){
 const key='razorpay_orders/'+order.orderId;
 return db.runTransaction(async tx=>{
   async function get(k){const s=await tx.get(db.doc(k));return s.exists?s.data():null}
   const o=await get(key);
   if(!o||o.orderId!==order.orderId||!/^order_[a-zA-Z0-9]+$/.test(o.orderId))return 'review';
   if(o.localHoldReleased===true)return 'already released';
   if(o.paymentReview||o.recoveryStatus||o.bookingSaved||o.status!=='created'||o.verified!==false||o.paymentCaptured||o.paymentId||o.razorpayPaymentId||
      o.amount!==order.amount||o.currency!=='INR'||!Number.isSafeInteger(o.amount)||o.amount<=0||o.gender!=='female'||
      o.journeyKey!==order.journeyKey||o.bookingId!==order.bookingId||o.userId!==order.userId||
      !/^BY[0-9]+$/.test(o.bookingId)||!o.userId||o.journeyKey!==o.busId+'_'+o.journeyDate+(o.isReturnTrip?'_return':'')||
      !Number.isFinite(ms(o.holdExpiresAt))||ms(o.holdExpiresAt)!==ms(order.holdExpiresAt))return 'review';
   if(ms(o.holdExpiresAt)>Date.now())return 'active';
   const {gatewayOrder:g,attempts:r}=evidence;
   if(!g||!r||g.id!==o.orderId||g.receipt!==o.bookingId||g.currency!==o.currency||
      g.amount!==o.amount||g.amount_paid!==0||g.amount_due!==o.amount||g.status!=='attempted'||
      !Array.isArray(r.items)||!r.items.length||r.count!==r.items.length||g.attempts!==r.count||
      r.items.some(x=>!x||!/^pay_[A-Za-z0-9]+$/.test(x.id)||x.order_id!==o.orderId||
         x.status!=='failed'||x.captured!==false||x.currency!=='INR'||x.amount!==o.amount)||
      new Set(r.items.map(x=>x.id)).size!==r.count)return 'review';
   if(o.selectedSeats?.length!==1||o.protectedSeatIds?.length!==1)return 'review';
   const base='journeys/'+o.journeyKey;
   legacy(await get(base));
   if(await get('bookings/'+o.bookingId)||await get('payment_recovery/'+o.orderId)||await get('payment_recovery/order-create-'+o.orderId))return 'review';
   if(!Array.isArray(o.selectedSeats)||!Array.isArray(o.protectedSeatIds)||!o.selectedSeats.length||
      !eq(o.selectedSeats,order.selectedSeats)||!eq(o.protectedSeatIds,order.protectedSeatIds))return 'review';
   const ids=[...o.selectedSeats,...o.protectedSeatIds];
   if(ids.length>20||new Set(ids).size!==ids.length||ids.some(s=>typeof s!=='string'||!/^[-_a-zA-Z0-9]+$/.test(s)))return 'review';
   const writes=[];
   for(const id of ids){
     const ckey=base+'/seats/'+id,pkey=base+'/seat_status/'+id;
     const c=await get(ckey),p=await get(pkey),t=await get('buses/'+o.busId+'/seats/'+id);
     const paired=o.protectedSeatIds.includes(id);
     if(t?.pairSeatId!==(paired?o.selectedSeats[0]:o.protectedSeatIds[0])||t?.seatId!==id||t.blocked||t.status==='blocked'||c?.holdBookingId!==o.bookingId||c?.holdUserId!==o.userId||
        c.busId!==o.busId||c.holdAttemptId||c.pairPeer||
        (paired?c.protectedByBookingId!==o.bookingId:!!c.protectedByBookingId))return 'review';
     for(const r of [c,p]){
       if(r?.seatId!==id||r.status!==(paired?'femaleOnly':'pendingPayment')||!!r.femaleOnly!==paired||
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
