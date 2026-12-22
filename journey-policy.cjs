'use strict';
// Read-only candidate: never writes seat records or enables route booking.
const {resolveApprovedBoarding,boardingAtIsClosed}=require('./overnight_booking_core');
const {orderedBusStops,stopKey}=require('./route_timing_review');
const {isDeepStrictEqual}=require('node:util');
const reject=m=>{throw new Error(m)};
const id=x=>typeof x==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(x);
function resolve({bus,busId,from,to,boardingDate,isReturnTrip,serviceDate,publishedTrip,nowMs}){
 if(!id(busId)||typeof isReturnTrip!=='boolean'||!Number.isSafeInteger(nowMs))reject('Invalid request');
 const r=resolveApprovedBoarding(bus,busId,from,to,boardingDate);
 if(!r.ok||r.isReturnTrip!==isReturnTrip||r.serviceDate!==serviceDate)reject('Invalid approved journey');
 if(publishedTrip?.journeyKey!==r.journeyKey||publishedTrip.serviceStatus!=='scheduled')reject('Trip not published');
 if(boardingAtIsClosed(bus,r.boardingAt,nowMs))reject('Boarding closed');
 const stops=orderedBusStops(bus); if(isReturnTrip)stops.reverse();
 const start=stops.findIndex(s=>stopKey(s)===stopKey(r.from)),end=stops.findIndex(s=>stopKey(s)===stopKey(r.to));
 if(start<0||end<=start)reject('Invalid stop indices');
 return {...r,start,end,stopCount:stops.length};
}
function interval(x,n){if(!Number.isSafeInteger(n)||n<2||n>50||!Number.isSafeInteger(x?.start)||!Number.isSafeInteger(x?.end)||x.start<0||x.end<=x.start||x.end>=n)reject('Invalid segment');return x;}
function overlaps(a,b,n){interval(a,n);interval(b,n);return a.start<b.end&&b.start<a.end;}
// Proposed versioned seat projection. Missing/mixed/legacy records are NOT vacant.
// All occupants (including protected pairs and pending payment) block overlapping segments.
// Require explicit matching canonical/public evidence, not an absent document.
function available({trip,seatId,canonical,publicRecord,template,segment,gender}){
 if(!id(seatId)||!id(trip?.journeyKey)||!['female','male','other'].includes(gender))return false;
 try{interval(segment,trip.stopCount);}catch{return false;}
 if(!template||template.id!==seatId||template.blocked===true||String(template.status??'').toLowerCase()==='blocked'||(template.femaleOnly===true&&gender!=='female'))return false;
 const valid=x=>x?.schemaVersion===1&&x.journeyKey===trip.journeyKey&&x.seatId===seatId&&Array.isArray(x.segments)&&x.segments.length<=100;
 if(!valid(canonical)||!valid(publicRecord)||!isDeepStrictEqual(canonical.segments,publicRecord.segments))return false;
 const seen=new Set(),prior=[];
 try{for(const s of canonical.segments){interval(s,trip.stopCount);if(!id(s.claimId)||seen.has(s.claimId)||!['booked','pendingPayment','boardingDue','protected'].includes(s.state))return false;seen.add(s.claimId);if(prior.some(p=>overlaps(p,s,trip.stopCount)))return false;prior.push(s);if(overlaps(s,segment,trip.stopCount))return false;}}catch{return false;}
 return true;
}
// Never infer no-show from origin departure or scheduled stop time alone.
// Actual departure evidence must be server-controlled; caller cannot supply it in a live API.
function noShowEligible({reservation,trip,stopEvent,nowMs}){
 if(!trip||!reservation||reservation.boardingAt!==trip.boardingAt)return false;
 const boardingMs=Date.parse(reservation.boardingAt);
 return reservation?.status==='reserved'&&reservation.boarded===false&&reservation.journeyKey===trip?.journeyKey&&reservation.boardingStop===trip?.from&&Number.isSafeInteger(nowMs)&&Number.isFinite(boardingMs)&&stopEvent?.verified===true&&stopEvent.journeyKey===trip.journeyKey&&stopEvent.stop===trip.from&&Number.isSafeInteger(stopEvent.departedMs)&&stopEvent.departedMs>=boardingMs&&stopEvent.departedMs<=nowMs;
}
module.exports={resolve,overlaps,available,noShowEligible};
