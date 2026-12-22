'use strict';
// Whole-trip counter only. A checkout hold must be reconciled by its owner.
const valid=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
function need(ok){if(!ok)throw Error('Paired inventory requires review')}
function clean(c,p,s,status){
 need(c?.seatId===s&&p?.seatId===s&&c.status===status&&p.status===status);
 for(const x of [c,p])need(!x.holdBookingId&&!x.holdUserId&&!x.holdAttemptId&&!x.holdExpiresAt);
}
function validate(b,bid,base,s){
 need(valid(bid)&&b?.bookingId===bid&&b.gender==='female'&&valid(b.busId)&&typeof b.isReturnTrip==='boolean');
 need(base==='journeys/'+b.busId+'_'+b.journeyDateString+(b.isReturnTrip?'_return':''));
 need(!b.journeyKey||base==='journeys/'+b.journeyKey);
 const a=b.selectedSeats,p=b.protectedSeatIds;
 need(Array.isArray(a)&&Array.isArray(p)&&a.includes(s)&&a.length<=10&&p.length<=10&&[...a,...p].every(valid)&&new Set([...a,...p]).size===a.length+p.length);
 const due=b.status==='pending'&&b.paymentStatus==='boarding_due';
 need(due||(b.status==='confirmed'&&b.paymentStatus==='paid'));
 if(b.bookingType==='online')need(!due&&b.paymentMethod==='Razorpay');
 else need(b.bookingType==='counter'&&b.serverCounterVersion===1&&(b.boardingVersion===1?b.paymentMethod==='Pay on Boarding':!due&&b.paymentMethod==='Cash'));
 return due;
}
function context(db,tx,base){
 const get=async path=>{const d=await tx.get(db.doc(path));return d.exists?d.data():null};
 const seat=s=>base+'/seats/'+s, pub=s=>base+'/seat_status/'+s;
 const modified=new Map();
 function checkLink(c,p,s,b,paired){
   if(b.bookingType==='online'){
     need(b.seatLinkVersion===1 && require('./c13-seat.cjs')(c,p,s,b,paired,true));
   }else need(c.seatLink==null && p.seatLink==null);
 }
 async function owner(s,link){
   const c=await get(seat(s)),p=await get(pub(s));
   clean(c,p,s,'booked');
   need(c.gender==='female'&&valid(c.bookingId)&&!c.protectedByBookingId&&!c.femaleOnly&&!p.femaleOnly&&(c.pairPeer??null)===link);
   const bid=c.bookingId,b=await get('bookings/'+bid);
   const due=validate(b,bid,base,s);checkLink(c,p,s,b,false);
   for(const x of [c,p]){
    need((x.boardingDue===true)===due);
    if(b.bookingType==='counter')need(x.serverCounterVersion===1);
    if(b.boardingVersion===1)need(x.boardingVersion===1&&x.boardingDue===due);
   }
   if(!modified.has(bid))modified.set(bid,new Set(b.protectedSeatIds));
   return {c,b,bid,due,ids:modified.get(bid)};
 }
 function flush(){for(const [bid,ids] of modified)tx.update(db.doc('bookings/'+bid),{protectedSeatIds:[...ids]})}
 const links=new Map();
 async function claim(q,t,c,p){
   if(q.gender!=='female'||c?.status!=='femaleOnly'||t.blocked===true||String(t.status).toLowerCase()==='blocked')return false;
   const s=t.seatId,k=t.pairSeatId;
   need(valid(k)&&valid(s)&&s!==k&&!q.seatIds.includes(k)&&!links.has(s));
   clean(c,p,s,'femaleOnly');
   need(c.femaleOnly===true&&p.femaleOnly===true&&!c.bookingId&&!c.pairPeer&&valid(c.protectedByBookingId));
   const mate=await get('buses/'+q.busId+'/seats/'+k);
   need(mate?.seatId===k&&mate.pairSeatId===s&&mate.blocked!==true&&mate.seatType===t.seatType&&mate.deck===t.deck);
   const o=await owner(k,null);checkLink(c,p,s,o.b,true);
   need(o.b.busId===q.busId&&o.bid===c.protectedByBookingId&&o.ids.delete(s));
   need(c.boardingDue===p.boardingDue&&(!c.boardingDue||o.due));
   if(o.b.boardingVersion===1)need(protectionOK(c,p,o.due));
   if(o.b.bookingType==='counter')need(c.serverCounterVersion===1&&p.serverCounterVersion===1);
   links.set(s,k);return true;
 }
 function commit(){
   flush();
   for(const [s,k] of links)tx.update(db.doc(seat(k)),{pairPeer:s});
 }
 // The links are private, reciprocal seat IDs. Never expose another booking's ID in a ticket.
 async function restore(b,now){
   const plans=new Map();
   for(const s of b.selectedSeats){
     need(valid(s));
     const c=await get(seat(s));
     if(c?.pairPeer==null)continue;
     const k=c.pairPeer;
     need(valid(k)&&s!==k&&!b.selectedSeats.includes(k)&&!b.protectedSeatIds.includes(k));
     clean(c,await get(pub(s)),s,'booked');need(c.bookingId===b.bookingId&&c.gender==='female');
     validate(b,b.bookingId,base,s);
     const o=await owner(k,s);
     need(o.bid!==b.bookingId&&o.ids.size<10&&!o.ids.has(s)&&!o.b.selectedSeats.includes(s));
     o.ids.add(s);
     const common={seatId:s,status:'femaleOnly',femaleOnly:true};
     if(o.b.bookingType==='online')common.seatLink=require('node:crypto').randomBytes(16).toString('hex');
     if(o.b.bookingType==='counter')common.serverCounterVersion=1;
     if(o.b.boardingVersion===1)Object.assign(common,{boardingVersion:1,boardingDue:false,pairProtection:true});
     plans.set(s,{o,k,common});
   }
   flush();
   for(const [s,{o,k,common}] of plans){
     const peer={...o.c};delete peer.pairPeer;
     tx.set(db.doc(seat(k)),peer);
     tx.set(db.doc(seat(s)),{...common,busId:o.b.busId,protectedByBookingId:o.bid,createdAt:now});
     tx.set(db.doc(pub(s)),{...common,updatedAt:now});
   }
   return plans;
 }
 return {claim,commit,fields:s=>links.has(s)?{pairPeer:links.get(s)}:{},restore};
}
// Original schema wrote true on both records for an unpaid reservation.
// New protection records carry an explicit marker and never owe money.
function protectionOK(c,p,due){
 return c.femaleOnly===true&&p.femaleOnly===true&&!c.bookingId&&
 (c.pairProtection===true&&p.pairProtection===true?
 c.boardingDue===false&&p.boardingDue===false:
 c.pairProtection==null&&p.pairProtection==null&&c.boardingDue===due&&p.boardingDue===due);
}
module.exports={context,protectionOK};
