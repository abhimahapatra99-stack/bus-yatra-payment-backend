'use strict';
// Read-only preflight for historical, confirmed whole-trip online bookings.
// Never create ownership markers from missing or one-sided evidence.
module.exports=async function legacy(tx,db,b,bid,key,selected,protectedIds,snaps){
 const ok=v=>{if(!v)throw Error('Historical online booking requires review.')};
 const same=(x,y)=>Array.isArray(x)&&Array.isArray(y)&&x.length===y.length&&x.every((v,i)=>v===y[i]);
 ok(b.bookingId===bid&&b.seatLinkVersion==null&&b.bookingType==='online'&&b.status==='confirmed'&&b.paymentStatus==='paid'&&
    b.paymentMethod==='Razorpay'&&b.userId&&/^order_[a-zA-Z0-9]+$/.test(b.razorpayOrderId)&&/^pay_[a-zA-Z0-9]+$/.test(b.razorpayPaymentId)&&
    selected.length&&same(selected,b.selectedSeats)&&same(protectedIds,b.protectedSeatIds||[])&&
    key===b.busId+'_'+b.journeyDateString+(b.isReturnTrip?'_return':''));
 const read=async path=>(await tx.get(db.doc(path))).data();
 const o=await read('razorpay_orders/'+b.razorpayOrderId);
 ok(o&&o.seatLinkVersion==null&&o.orderId===b.razorpayOrderId&&o.paymentId===b.razorpayPaymentId&&o.bookingId===bid&&
    o.userId===b.userId&&o.busId===b.busId&&o.journeyKey===key&&o.verified===true&&o.status==='paid'&&o.bookingSaved===true&&
    !o.localHoldReleased&&!o.paymentReview&&!o.recoveryStatus&&o.currency==='INR'&&Number.isSafeInteger(o.amount)&&o.amount>0&&o.amount===b.total*100&&
    same(o.selectedSeats,selected)&&same(o.protectedSeatIds||[],protectedIds));
 for(const [i,id] of [...selected,...protectedIds].entries()){
   const c=snaps[i].data(),p=await read('journeys/'+key+'/seat_status/'+id),pair=i>=selected.length;
   ok(c&&p&&!c.pairPeer&&c.busId===b.busId&&Object.keys(p).every(k=>['seatId','status','updatedAt','femaleOnly'].includes(k)));
   for(const r of [c,p])ok(r.seatId===id&&r.status===(pair?'femaleOnly':'booked')&&
     (pair?r.femaleOnly===true:r.femaleOnly==null||r.femaleOnly===false)&&
     ['seatLink','serverCounterVersion','boardingVersion','holdBookingId','holdUserId','holdExpiresAt','holdAttemptId'].every(k=>r[k]==null));
   ok(pair?c.protectedByBookingId===bid&&c.bookingId==null:c.bookingId===bid&&c.protectedByBookingId==null&&c.bookingType==='online'&&c.paymentStatus==='paid'&&c.razorpayPaymentId===b.razorpayPaymentId);
 }
};
