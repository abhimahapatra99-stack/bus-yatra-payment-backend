'use strict';
const {isDeepStrictEqual:eq}=require('node:util');
const need=x=>{if(!x)throw Error('invalid details')};
const text=s=>typeof s==='string'&&s.trim()===s&&s.length>0&&s.length<=120&&!/[|\x00-\x1f]/.test(s);
const price=n=>Number.isFinite(n)&&n>0&&n<=1000000&&Math.abs(n*100-Math.round(n*100))<0.000001;
function minutes(s){
 const m=typeof s==='string'&&s.match(/^([1-9]|1[012]):([0-5][0-9]) (AM|PM)$/);
 need(m);return (+m[1]%12+(m[3]==='PM'?12:0))*60 + +m[2];
}
function details(d,mixed){
 need(d&&Object.getPrototypeOf(d)===Object.prototype&&JSON.stringify(d).length<=32000);
 const {busName,from,to,routeStops,routeStopTimes,routeFares,sleeperRouteFares,seatPrice,sleeperPrice,sameFareForAllStops,departureTime,arrivalTime,returnDepartureTime}=d;
 const clean={busName,from,to,routeStops,routeStopTimes,routeFares,sleeperRouteFares,seatPrice,sleeperPrice,sameFareForAllStops,departureTime,arrivalTime,returnDepartureTime};
 need(eq(clean,d)&&text(busName)&&price(seatPrice)&&(mixed?price(sleeperPrice):sleeperPrice===0)&&typeof sameFareForAllStops==='boolean');
 need(Array.isArray(routeStops)&&routeStops.length>=2&&routeStops.length<=60&&routeStops.every(text)&&from===routeStops[0]&&to===routeStops.at(-1));
 const stops=routeStops.map(s=>s.toLowerCase());need(new Set(stops).size===stops.length);
 for(const fares of [routeFares,sleeperRouteFares]){
  need(fares&&Object.getPrototypeOf(fares)===Object.prototype);
  for(const [k,v] of Object.entries(fares)){
   const pair=k.split('|');need(pair.length===2&&stops.includes(pair[0])&&stops.indexOf(pair[0])<stops.indexOf(pair[1])&&Number.isInteger(v)&&price(v));
  }
 }
 need(mixed||!Object.keys(sleeperRouteFares).length);
 need(Array.isArray(routeStopTimes)&&routeStopTimes.length<=stops.length);
 const seen=new Set();
 for(const row of routeStopTimes){
  const {stop,arrival,departure}=row;need(eq(row,{stop,arrival,departure})&&routeStops.includes(stop)&&!seen.has(stop));seen.add(stop);
  for(const t of [arrival,departure])if(t!=='-'&&!/^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(t))minutes(t);
 }
 const departureMinutes=minutes(departureTime),arrivalMinutes=minutes(arrivalTime);minutes(returnDepartureTime);
 return {...clean,seatRouteFares:routeFares,price:seatPrice,departureMinutes,arrivalMinutes,arrivalNextDay:arrivalMinutes<=departureMinutes};
}
module.exports={details};
