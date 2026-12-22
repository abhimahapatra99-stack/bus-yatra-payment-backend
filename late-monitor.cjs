'use strict';
// Isolated demo only. No booking, seat, ledger or refund writes.
module.exports=async function monitor({db,guard,orders},o){
 guard();
 if(o.localHoldReleased!==true||o.status!=='created'||o.verified!==false||o.bookingSaved||!/^order_[A-Za-z0-9]+$/.test(o.orderId)||o.currency!=='INR'||!Number.isSafeInteger(o.amount)||o.amount<=0)return 'skip';
 const id=o.orderId;
 const [g,attempts]=await Promise.all([orders.fetch(id),orders.fetchPayments(id)]);
 const items=attempts?.items;
 if(!g||g.id!==id||g.receipt!==o.bookingId||g.currency!=='INR'||g.amount!==o.amount||!Array.isArray(items)||attempts.count!==items.length||g.attempts!==items.length||new Set(items.map(p=>p?.id)).size!==items.length||items.some(p=>!p||p.order_id!==id||p.currency!=='INR'||p.amount!==o.amount))return 'review';
 const captures=items.filter(p=>p.status==='captured'||p.captured===true);
 if(!captures.length)return g.status==='paid'?'review':'monitor';
 const p=captures[0];
 if(captures.length!==1||p.status!=='captured'||p.captured!==true||!/^pay_[A-Za-z0-9]+$/.test(p.id)||g.status!=='paid'||g.amount_paid!==o.amount||g.amount_due!==0||items.some(x=>x!==p&&(x.status!=='failed'||x.captured!==false))||(p.amount_refunded??0)!==0||p.refund_status!=null)return 'review';
 const latest=await orders.fetch(id);
 if(!latest||['id','receipt','currency','amount','status','amount_paid','amount_due','attempts'].some(k=>latest[k]!==g[k]))return 'review';
 guard();
 return db.runTransaction(async tx=>{
 const order=db.doc('razorpay_orders/'+id),watch=db.doc('expiry_watch/'+id),review=db.doc('payment_recovery/'+id);
 const c=(await tx.get(order)).data(),w=(await tx.get(watch)).data(),r=(await tx.get(review)).data();
 if(!c||!w||!require('./booking-domain.cjs').legacyPaymentRecordAllowed(c)||!/^BY[0-9]+$/.test(c.bookingId)||!Array.isArray(c.selectedSeats)||!c.selectedSeats.length||c.razorpayPaymentId||c.localHoldReleased!==true||c.status!=='created'||c.verified!==false||c.bookingSaved||w.orderId!==id||w.bookingId!==o.bookingId||!['orderId','bookingId','userId','busId','journeyKey','currency','amount'].every(k=>c[k]&&c[k]===o[k])||JSON.stringify(c.selectedSeats)!==JSON.stringify(o.selectedSeats))return 'review';
 if(r)return r.orderId===id&&r.paymentId===p.id&&r.bookingId===c.bookingId&&r.userId===c.userId&&c.paymentId===p.id&&c.paymentCaptured===true&&w.state==='capture_recorded'&&w.paymentId===p.id?'already recorded':'review';
 if(c.paymentId||c.paymentCaptured||c.paymentReview||c.recoveryStatus||w.state!=='monitor_late_payment')return 'review';
 if(w.paymentId||(await tx.get(db.doc('bookings/'+c.bookingId))).exists||(await tx.get(db.doc('payment_recovery/order-create-'+id))).exists)return 'review';
 guard();
 const now=new Date(),reason='Late capture after local release. Reconcile without issuing ticket.';
 tx.create(review,{orderId:id,paymentId:p.id,bookingId:c.bookingId,userId:c.userId,busId:c.busId,journeyKey:c.journeyKey,selectedSeats:c.selectedSeats,total:c.total??null,reason,status:'needs_review',createdAt:now,updatedAt:now});
 tx.update(order,{paymentCaptured:true,paymentId:p.id,paymentReview:true,bookingSaved:false,recoveryStatus:'needs_review',recoveryReason:reason,updatedAt:now});
 tx.update(watch,{state:'capture_recorded',paymentId:p.id,updatedAt:now});
 return 'capture recorded';
 });
};
