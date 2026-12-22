'use strict';
module.exports=function seatMatches(c,p,id,order,paired,confirmed=false){
 if(!c||!p||!order?.bookingId||!id||c.seatId!==id||p.seatId!==id||
    typeof c.seatLink!=='string'||!/^[a-f0-9]{32}$/.test(c.seatLink)||c.seatLink!==p.seatLink)return false;
 const status=paired?'femaleOnly':confirmed?'booked':'pendingPayment';
 for(const r of [c,p]){
   if(r.status!==status||r.serverCounterVersion!=null||r.holdAttemptId!=null||
     (paired?r.femaleOnly!==true:r.femaleOnly!=null&&r.femaleOnly!==false))return false;
 }
 if(Object.keys(p).some(k=>!['seatId','seatLink','status','updatedAt','femaleOnly','holdExpiresAt'].includes(k)))return false;
 if(paired?c.protectedByBookingId!==order.bookingId:c.protectedByBookingId!=null)return false;
 if(confirmed)return (paired?c.bookingId==null:c.bookingId===order.bookingId)&&
   c.holdBookingId==null&&c.holdUserId==null&&c.holdExpiresAt==null&&p.holdExpiresAt==null;
 const ms=t=>t instanceof Date?t.getTime():t?.toMillis?.();
 const expiry=ms(order.holdExpiresAt);
 return !!order.userId&&c.bookingId==null&&c.holdBookingId===order.bookingId&&c.holdUserId===order.userId&&
   Number.isFinite(expiry)&&ms(c.holdExpiresAt)===expiry&&ms(p.holdExpiresAt)===expiry;
};
