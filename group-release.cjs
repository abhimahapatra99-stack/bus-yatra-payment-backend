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
   const svc=femalePairs(db,tx,o);
   let linked;
   try{linked=await svc.inspect()}catch{return 'review'}
   const templates=new Map();
   const template=async id=>{
     if(!templates.has(id))templates.set(id,await get('buses/'+o.busId+'/seats/'+id));
     return templates.get(id);
   };
   const permitted=['seatLink','seatId','status','femaleOnly','holdExpiresAt','updatedAt'];
   const privateKeys=[...permitted,'holdBookingId','holdUserId','busId','journeyDate','protectedByBookingId'];
   const only=(row,keys)=>row&&Object.keys(row).every(k=>keys.includes(k));
   for(const id of ids){
     if(linked.others.has(id))continue;
     const ckey=base+'/seats/'+id,pkey=base+'/seat_status/'+id;
     const c=await get(ckey),p=await get(pkey),t=await template(id);
     const paired=o.protectedSeatIds.includes(id);
     if(!only(c,linked.seats.has(id)?[...privateKeys,"byMate"]:privateKeys)||!only(p,permitted)||t?.seatId!==id||t.blocked||t.femaleOnly||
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
     if(linked.seats.has(id))continue;
     writes.push([ckey,id],[pkey,id]);
   }
   svc.restore(linked);
   for(const [key,id] of writes)tx.set(db.doc(key),{seatId:id,status:'available'});
   tx.create(db.doc('expiry_watch/'+o.orderId),{orderId:o.orderId,bookingId:o.bookingId,state:'monitor_late_payment',createdAt:new Date()});
   tx.update(db.doc(key),{localHoldReleased:true,localHoldReleasedAt:new Date()});
   return 'released';
 });
}
module.exports=reconcile;
// Only the private journey records carry reciprocal online pair links.
// Orders keep their original protected ids, even when both places are occupied.
function femalePairs(db,tx,o){
 const requireOK=ok=>{if(!ok)throw Error('Paired seat no longer available. Refresh and retry.')};
 const valid=x=>typeof x==='string'&&/^[-_A-Za-z0-9]{1,100}$/.test(x);
 const match=require('./c13-seat.cjs');
 const base='journeys/'+o.journeyKey;
 const priv=id=>db.doc(base+'/seats/'+id);
 const pub=id=>db.doc(base+'/seat_status/'+id);
 const read=async ref=>(await tx.get(ref)).data();
 const tpl=id=>read(db.doc('buses/'+o.busId+'/seats/'+id));
 const stage=()=>db.projectId==='bus-yatra-staging'&&process.env.BUSYATRA_HOLD_PROJECT_ID===db.projectId&&
   process.env.RAZORPAY_KEY_ID?.startsWith('rzp_test_');
 // Existing paired holds and bookings may outlive the checkout switch.
 const supported=()=>stage()||require('./fare-policy.cjs').environment(db);
 async function mates(a,b){
   requireOK(supported()&&o.gender==='female'&&valid(a)&&valid(b)&&a!==b&&!o.selectedSeats.includes(b));
   const t=await tpl(a),u=await tpl(b);
   for(const [m,id,k] of [[t,a,b],[u,b,a]])requireOK(m?.seatId===id&&m.pairSeatId===k&&!m.blocked&&!m.femaleOnly&&
      (!m.status||String(m.status).toLowerCase()==='available'));
   requireOK(t.deck===u.deck&&t.seatType===u.seatType);
 }
 async function occupant(b,a){
   const c=await read(priv(b)),p=await read(pub(b)),paid=c?.status==='booked';
   const bookingId=paid?c.bookingId:c?.holdBookingId;
   const owner={bookingId,userId:c?.holdUserId,holdExpiresAt:c?.holdExpiresAt};
   requireOK(valid(bookingId)&&bookingId!==o.bookingId&&match(c,p,b,owner,false,paid)&&!c.pairPeer&&
      !c.boardingDue&&!c.boardingVersion&&c.busId===o.busId);
   if(paid){
     const rec=await read(db.doc('bookings/'+bookingId));
     requireOK(c.gender==='female'&&c.paymentStatus==='paid'&&c.bookingType==='online'&&
       rec?.bookingId===bookingId&&rec.busId===o.busId&&rec.bookingType==='online'&&rec.seatLinkVersion===1&&
       rec.gender==='female'&&rec.paymentStatus==='paid'&&rec.status==='confirmed'&&
       rec.busId+'_'+rec.journeyDateString+(rec.isReturnTrip?'_return':'')===o.journeyKey&&
       rec.selectedSeats.includes(b)&&!rec.selectedSeats.includes(a)&&rec.protectedSeatIds.includes(a));
   }else requireOK(!c.paymentStatus&&!c.razorpayPaymentId&&!c.gender);
   return {c,owner,paid};
 }
 async function claim(){
   const links=new Map();
   if(!(stage()||(process.env.BUSYATRA_ONLINE_FARE_V2==='true'&&supported()))||o.gender!=='female')return links;
   for(const a of o.selectedSeats){
     const c=await read(priv(a));
     requireOK(!c?.byMate);
     const b=(await tpl(a))?.pairSeatId;
     if(c?.status!=='femaleOnly'){
       // A stale preflight cannot omit a newly vacant neighbour.
       if(b&&!o.selectedSeats.includes(b)&&!o.protectedSeatIds.includes(b)){
         requireOK(valid(b));
         const other=await read(priv(b));
         requireOK(other?.status==='blocked'||other?.status==='booked');
       }
       continue;
     }
     await mates(a,b);
     const {c:peer,owner,paid}=await occupant(b,a);
     requireOK(!peer.byMate&&c.busId===o.busId&&!c.boardingDue&&
       match(c,await read(pub(a)),a,owner,true,paid)&&!o.protectedSeatIds.includes(b));
     links.set(a,{b,peer});
   }
   return links;
 }
 async function inspect(confirmed=false){
   const seats=new Map(),others=new Set();
   if(!supported())return {seats,others};
   for(const a of o.selectedSeats){
     const c=await read(priv(a));
     if(c?.byMate==null)continue;
     const b=c.byMate.id;
     await mates(a,b);
     requireOK(o.protectedSeatIds.includes(b)&&!others.has(b)&&!c.pairPeer&&
       match(c,await read(pub(a)),a,o,false,confirmed));
     const {c:peer,owner,paid}=await occupant(b,a);
     requireOK(peer.byMate?.id===a&&peer.byMate.link===c.seatLink&&c.byMate.link===peer.seatLink);
     seats.set(a,{b,peer,owner,paid});others.add(b);
   }
   return {seats,others};
 }
 function bind(a,link,entry){
   if(!entry)return {};
   tx.update(priv(entry.b),{byMate:{id:a,link}});
   return {byMate:{id:entry.b,link:entry.peer.seatLink}};
 }
 function restore(plan){
   for(const [a,{b,peer,owner,paid}] of plan.seats){
     const {byMate,...keep}=peer;
     const shared={seatId:a,status:'femaleOnly',femaleOnly:true,seatLink:require('node:crypto').randomBytes(16).toString('hex')};
     if(!paid)shared.holdExpiresAt=peer.holdExpiresAt;
     const row={...shared,busId:o.busId,journeyDate:peer.journeyDate,protectedByBookingId:owner.bookingId};
     if(!paid)Object.assign(row,{holdBookingId:owner.bookingId,holdUserId:peer.holdUserId});
     tx.set(priv(b),keep);
     tx.set(priv(a),row);
     tx.set(pub(a),{...shared,updatedAt:new Date()});
   }
 }
 return {claim,inspect,bind,restore};
}
module.exports.femalePairs=femalePairs;

