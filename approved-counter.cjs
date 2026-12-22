'use strict';
const {resolveApprovedBoarding,boardingAtIsClosed}=require('./overnight_booking_core');
const {orderedBusStops,parseTime}=require('./route_timing_review');
const requireValid=x=>{if(!x)throw Error('Approved full trip required')};
function enabled(){return process.env.ORIGINAL_APPROVED_COUNTER_ENABLED==='true'}
function route(bus,q,now,parent,collecting=false){
 requireValid(enabled()&&bus&&bus.manualBookingClosed!==true&&typeof q.isReturnTrip==='boolean'&&Number.isFinite(+now));
 const key=q.busId+'_'+q.date+(q.isReturnTrip?'_return':'');
 requireValid(parent?.serviceStatus==='scheduled'&&(parent.journeyKey===undefined||parent.journeyKey===key));
 for(const [field,value]of Object.entries({busId:q.busId,scheduleDate:q.date,isReturnTrip:q.isReturnTrip}))
   requireValid(parent[field]===value);
 require('./inventory-mode.cjs').assertLegacyWritable(parent);
 const stops=orderedBusStops(bus);
 requireValid(stops&&stops[0]===bus.from&&stops.at(-1)===bus.to);
 const from=q.isReturnTrip?bus.to:bus.from,to=q.isReturnTrip?bus.from:bus.to;
 const trip=resolveApprovedBoarding(bus,q.busId,from,to,q.date);
 requireValid(trip.ok&&trip.from===from&&trip.to===to&&trip.serviceDate===q.date&&trip.journeyKey===key&&trip.dayOffset===0&&trip.isReturnTrip===q.isReturnTrip);
 const dep=parseTime(trip.boardingTime),arr=parseTime(trip.dropoffTime);
 const day=Date.parse(q.date+'T00:00:00+05:30');
 const start=Date.parse(trip.boardingAt),end=Date.parse(trip.dropoffAt);
 requireValid(dep!==null&&arr!==null&&dep===parseTime(q.isReturnTrip?bus.returnDepartureTime:bus.departureTime));
 const next=end>=day+86400000;
 requireValid(start===day+dep*60000&&end===day+(arr+(next?1440:0))*60000&&end>start&&end-start<86400000);
 if(!collecting)requireValid(!boardingAtIsClosed(bus,trip.boardingAt,+now));
 return {from,to,departureTime:trip.boardingTime,arrivalTime:trip.dropoffTime,departureMinutes:dep,arrivalMinutes:arr,arrivalNextDay:next,approvedCounterTrip:true};
}
module.exports={enabled,route};
