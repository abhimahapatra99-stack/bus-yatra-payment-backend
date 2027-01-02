'use strict';
// Same whole-trip canonical/public inventory as original Counter Writer.
const {isDeepStrictEqual}=require('node:util');
const {state}=require('./counter-writer.cjs');
const fail=m=>{throw Error('Seat no longer available: '+m);};
const validId=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(s);
const data=s=>s.exists?s.data():null;
function wholeTrip(parent){try{require('./inventory-mode.cjs').assertLegacyWritable(parent);}catch{fail('segment inventory requires migration');}if(parent?.serviceStatus&&parent.serviceStatus!=='scheduled')fail('trip unavailable');}
async function assertOnlineClaim({tx,joining,busRef,bus,tripScheduleSnap,journeySeatsRef,publicRef,selectedSeats,protectedSeatIds,gender,fareBySeat,fareFor,closed}){
 wholeTrip(data(tripScheduleSnap));
 const fresh=data(await tx.get(busRef));
 if(!fresh||!isDeepStrictEqual(fresh,bus)||closed(fresh))fail('bus configuration or timing changed');
 if(!Array.isArray(selectedSeats)||selectedSeats.length<1||selectedSeats.length>10||new Set(selectedSeats).size!==selectedSeats.length||!selectedSeats.every(validId)||!Array.isArray(protectedSeatIds)||new Set(protectedSeatIds).size!==protectedSeatIds.length||protectedSeatIds.some(s=>!validId(s)||selectedSeats.includes(s)))fail('invalid seat list');
 const cache=new Map();
 async function read(s){if(cache.has(s))return cache.get(s);const t=data(await tx.get(busRef.collection('seats').doc(s))),c=data(await tx.get(journeySeatsRef.doc(s))),p=data(await tx.get(publicRef(s)));if(t?.seatId!==s)fail('seat template missing');if(c?.serverCounterVersion||p?.serverCounterVersion)fail('server-controlled counter seat');const st=state(t,c,p);const linkedProtection=st==='occupied'&&c?.status==='femaleOnly'&&p?.status==='femaleOnly'&&
   c.femaleOnly===true&&p.femaleOnly===true&&!c.bookingId&&!p.bookingId&&c.seatLink&&c.seatLink===p.seatLink&&
   c.protectedByBookingId&&c.protectedByBookingId===joining?.get(s)?.peer?.bookingId;
 const r={t,st,linkedProtection};cache.set(s,r);return r;}
 const expected=new Set();
 for(const s of selectedSeats){const {t,st,linkedProtection}=await read(s);if(st!=='vacant'&&!(gender==='female'&&(st==='femaleTemplate'||((st==='hold'||linkedProtection)&&joining?.get(s)?.b===t.pairSeatId&&t.pairSeatId))))fail('selected seat unavailable');if(fareFor(fresh,t)!==fareBySeat[s])fail('fare changed');if(gender==='female'&&t.pairSeatId&&!selectedSeats.includes(t.pairSeatId)){if(!validId(t.pairSeatId))fail('invalid pair');const pair=await read(t.pairSeatId);if(pair.st==='vacant')expected.add(t.pairSeatId);}}
 if(expected.size!==protectedSeatIds.length||protectedSeatIds.some(s=>!expected.has(s)))fail('paired seat changed');
}
module.exports={assertOnlineClaim,wholeTrip};
