'use strict';
// Use the booking's saved passenger time, with IST service time for older records.
const {parseTime}=require('./route_timing_review.js');
const boarded=b=>b.boarded===true||b.boardedAt!=null||b.boardedSeatIds?.length>0;
function cutoff(b,bus={}){
 const direct=b.boardingAt??b.departureDateTime??b.departureAt;
 if(direct!=null){
  if(typeof direct?.toMillis==='function')return direct.toMillis();
  if(direct instanceof Date)return +direct;
  if(typeof direct!=='string'||!/^\d{4}-\d\d-\d\dT.*(Z|[+-]\d\d:\d\d)$/.test(direct))return NaN;
  return Date.parse(direct);
 }
 let day=b.boardingDate||b.journeyDateString;
 if(!day&&b.journeyDate){
  const stamp=b.journeyDate.toDate?.()??new Date(b.journeyDate);
  if(Number.isFinite(+stamp))day=new Date(+stamp+19800000).toISOString().slice(0,10);
 }
 if(!/^\d{4}-\d\d-\d\d$/.test(day))return NaN;
 const start=Date.parse(day+'T00:00:00+05:30');
 if(!Number.isFinite(start)||new Date(start+19800000).toISOString().slice(0,10)!==day)return NaN;
 const back=b.isReturnTrip===true;
 const saved=back?(b.returnDepartureTime||(b.serverCounterVersion===1?b.departureTime:null)):b.departureTime;
 const mins=parseTime(saved||(back?bus.returnDepartureTime:bus.departureTime));
 return mins===null?NaN:start+mins*60000;
}
function closed(b,bus,now=Date.now()){
 const end=cutoff(b,bus);
 return boarded(b)||!Number.isFinite(+now)||!Number.isFinite(end)||+now>=end;
}
function badge(b,seatId){
 if(!b||b.status!=='confirmed'||b.paymentStatus!=='paid'||!b.selectedSeats?.includes(seatId)||
    !require('./booking-domain.cjs').legacyBookingAllowed(b,b.bookingId))return {};
 const boardingRef=require('node:crypto').createHash('sha256').update(JSON.stringify([b.busId,b.bookingId,seatId])).digest('hex');
 return {boardingRef,boarded:b.boardedSeatIds?.includes(seatId)===true};
}
async function confirm({db,tx,get,q,uid,data,bus,key}){
 const deny=()=>{throw Error('Refresh the assigned seat chart')};
 if(!/^[A-Za-z0-9_-]{1,100}$/.test(q.seatId)||typeof q.seatId!=='string'||typeof q.boardingRef!=='string'||data.reviewRequired||data.scope!=='conductor')deny();
 const row=data.rows.find(r=>r.seatId===q.seatId);
 if(!row||row.status!=='paid'||row.boardingRef!==q.boardingRef)deny();
 const seat=await get('journeys/'+key+'/seats/'+q.seatId);
 const bid=seat?.bookingId;
 if(!bid||seat.status!=='booked'||seat.seatId!==q.seatId)deny();
 const b=await get('bookings/'+bid);
 if(!b||b.bookingId!==bid||b.busId!==bus||b.journeyDateString!==q.date||
    (b.isReturnTrip===true)!==q.isReturnTrip||(b.journeyKey!=null&&b.journeyKey!==key)||
    badge(b,q.seatId).boardingRef!==q.boardingRef)deny();
 const ids=b.boardedSeatIds??[];
 if(!Array.isArray(ids)||ids.some(id=>!b.selectedSeats.includes(id)))deny();
 if(ids.includes(q.seatId))return {boarded:true,replayed:true};
 const at=new Date();
 tx.update(db.doc('bookings/'+bid),{boarded:true,boardedAt:b.boardedAt??at,boardedSeatIds:[...ids,q.seatId]});
 tx.create(db.doc('partner_private/control/boarding_events/'+q.boardingRef),
   {bookingId:bid,seatId:q.seatId,journeyKey:key,conductorUid:uid,revision:q.revision,at});
 return {boarded:true,replayed:false};
}
module.exports={cutoff,closed,badge,confirm};
