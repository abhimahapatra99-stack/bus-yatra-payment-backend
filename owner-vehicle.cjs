'use strict';
// Existing panel verifies actor, password, active membership, operator and assigned bus.
const {bus,owner}=require('./own.cjs');
const {orderedBusStops,validateDirection,parseTime,dateShift}=require('./route_timing_review');
const {createHash,randomUUID}=require('node:crypto');
const path='buses/'+bus,root='partner_private/control/',ticket=root+'ticket_bus_details/'+bus;
const proposal=root+'operators/'+owner+'/route_requests/'+bus;
function check(x,message='Invalid change'){if(!x)throw Error(message)}
function exact(o,names){check(o&&typeof o==='object'&&!Array.isArray(o)&&JSON.stringify(Object.keys(o).sort())===JSON.stringify(names.split(' ').sort()))}
function label(x,n=60){check(typeof x==='string'&&x.trim()&&x.length<=n&&!/[<>|\x00-\x1f]/.test(x));return x.trim()}
function amount(x){check(Number.isSafeInteger(x)&&x>=1&&x<=100000);return x}
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const timeRow=r=>({stop:r.stop,arrival:r.arrival||'',departure:r.departure||'',arrivalDayOffset:r.arrivalDayOffset,departureDayOffset:r.departureDayOffset});
function timetable(v){
 exact(v,'going return');
 const t={timezone:'Asia/Kolkata',schemaVersion:2};
 for(const dir of ['going','return']){
  check(Array.isArray(v[dir])&&v[dir].length>=2&&v[dir].length<=50);
  t[dir]=v[dir].map((r,i)=>{
   exact(r,'stop arrival departure arrivalDayOffset departureDayOffset');
   const out={...r,stop:label(r.stop)};
   for(const f of ['arrival','departure']){
    check([0,1].includes(r[f+'DayOffset']));
    if((i===0&&f==='arrival')||(i===v[dir].length-1&&f==='departure'))out[f]='';
    else{check(typeof r[f]==='string'&&r[f].length<=12&&parseTime(r[f])!==null);out[f]=r[f].trim()}
   }
   return out;
  });
 }
 const routeStops=t.going.map(r=>r.stop);
 check(t.return.length===routeStops.length&&t.return.every((r,i)=>r.stop===routeStops.at(-1-i)));
 const patch={from:routeStops[0],to:routeStops.at(-1),routeStops,routeTimingDraftV2:t};
 for(const back of [false,true]){
  const rows=back?t.return:t.going,first=rows[0],last=rows.at(-1);
  const dep=parseTime(first.departure),arr=parseTime(last.arrival);
  const duration=arr+1440*last.arrivalDayOffset-dep;
  check(duration>0&&duration<1440&&validateDirection(patch,back).ok);
  for(const [k,x] of Object.entries({departureTime:first.departure,arrivalTime:last.arrival,departureMinutes:dep,arrivalMinutes:arr,arrivalNextDay:last.arrivalDayOffset===1})){
   patch[back?'return'+k[0].toUpperCase()+k.slice(1):k]=x;
  }
 }
 return patch;
}
function prices(v,stops){
 exact(v,'seatPrice sleeperPrice sameFareForAllStops pairs');
 check(typeof v.sameFareForAllStops==='boolean'&&Array.isArray(v.pairs)&&v.pairs.length<=2450);
 const p={seatPrice:amount(v.seatPrice),price:v.seatPrice,sleeperPrice:amount(v.sleeperPrice),sameFareForAllStops:v.sameFareForAllStops};
 if(v.sameFareForAllStops){check(!v.pairs.length);return p}
 const seat={},sleep={};
 const key=(a,b)=>a.toLowerCase()+'|'+b.toLowerCase();
 for(const r of v.pairs){
  exact(r,'from to seat sleeper');check(stops.includes(r.from)&&stops.includes(r.to)&&r.from!==r.to);
  const k=key(r.from,r.to);check(!Object.hasOwn(seat,k));seat[k]=amount(r.seat);sleep[k]=amount(r.sleeper);
 }
 for(let i=1;i<stops.length;i++)check(seat[key(stops[i-1],stops[i])]||seat[key(stops[i],stops[i-1])]);
 return {...p,seatRouteFares:seat,sleeperRouteFares:sleep,routeFares:seat};
}
async function manage({db,tx,get,query,b,uid,admin,target,q,tools,today,e}){
 check(uid===target&&!admin||admin&&uid===e.SHIVOM_ADMIN_UID);
 const info=await get(ticket)||{},request=await get(proposal);
 const snap=await tx.get(db.collection(path+'/seats').limit(151));check(snap.size<=150);
 const seats=snap.docs.map(doc=>{
  const s=doc.data();check(doc.id===s.seatId);
  return {seatId:s.seatId,row:s.row,position:s.position,deck:s.deck||'lower',seatType:s.seatType||'seater',pair:s.pairSeatId||'',blocked:s.blocked===true||String(s.status).toLowerCase()==='blocked',status:s.status||'',femaleOnly:s.femaleOnly===true};
 }).sort((a,b)=>a.seatId.localeCompare(b.seatId));
 const stops=orderedBusStops(b);check(stops);
 const live=b.routeTimingLiveV2;
 const view={busName:b.busName,busType:b.busType||'',registration:info.registration||'',conductorPhone:info.conductorPhone||'',enquiryPhone:info.enquiryPhone||'',
  stops,closed:b.manualBookingClosed===true,seatPrice:b.seatPrice??b.price,sleeperPrice:b.sleeperPrice??b.price,sameFareForAllStops:b.sameFareForAllStops===true,
  seatFares:Object.keys(b.seatRouteFares||{}).length?b.seatRouteFares:b.routeFares||{},sleeperFares:b.sleeperRouteFares||{},seats,
  route:live?{going:live.going.map(timeRow),return:live.return.map(timeRow)}:null};
 const base=hash([view.route,stops,b.from,b.to,b.departureTime,b.returnDepartureTime]);
 const pending=request?.state==='pending'?request.value:null;
 const revision=hash([view,info.revision,request?.id,request?.state,b.ownerChangeId]);
 if(q.action==='vehicle')return {...view,pending,revision,approvalEnabled:e.TIMETABLE_APPROVAL_ENABLED==='true'};
 check(q.revision===revision,'Stale change');
 const audit={actor:uid,at:tools.timestamp(),id:randomUUID()};
 function update(fields){tx.update(db.doc(path),{...fields,ownerChangeId:audit.id})}
 async function guard(ids){
  const start=dateShift(today,-2);
  const list=await query('bookings','busId',bus,1000);
  for(const r of list){
   if(r.status==='cancelled')continue;
   if(/^\d{4}-\d{2}-\d{2}$/.test(r.journeyDateString)&&r.journeyDateString<start)continue;
   check(ids&&Array.isArray(r.selectedSeats)&&![...r.selectedSeats,...(r.protectedSeatIds||[])].some(s=>ids.includes(s)),'Trip has reservations');
  }
 }
 const v=q.value;
 if(q.action==='routeReview'){
  check(admin&&pending&&request.by===target&&request.busId===bus&&['approve','reject'].includes(q.decision));
  if(q.decision==='approve'){
   check(request.base===base&&e.TIMETABLE_APPROVAL_ENABLED==='true'&&view.closed&&b.ownerPauseBy===target&&seats.some(s=>!s.blocked));
   const patch=timetable(pending);
   check(view.sameFareForAllStops||JSON.stringify(stops)===JSON.stringify(patch.routeStops));
   if(view.sameFareForAllStops){amount(Number(view.seatPrice));amount(Number(view.sleeperPrice))}
   await guard();
   update({...patch,routeTimingLiveV2:{...patch.routeTimingDraftV2,approvedBy:uid,approvedAt:tools.timestamp()}});
  }
  tx.update(db.doc(proposal),{state:q.decision,decisionBy:uid});
 }else{
  check(!admin&&uid===target&&q.action==='vehicleSave');
  if(q.section==='details'){
   exact(v,'busName busType registration conductorPhone enquiryPhone');
   const busName=label(v.busName),busType=label(v.busType);
   const shape=x=>[/2[+x]2/i.test(x),/sleeper/i.test(x)].join('/');
   check(shape(busType)===shape(view.busType));
   check(typeof v.registration==='string');
   const registration=v.registration.replace(/[ -]/g,'').toUpperCase();
   check(!registration||/^(?=.*[A-Z])(?=.*[0-9])[A-Z0-9]{6,15}$/.test(registration));
   for(const phone of [v.conductorPhone,v.enquiryPhone])check(typeof phone==='string'&&/^([6-9]\d{9})?$/.test(phone));
   tx.set(db.doc(ticket),{registration,conductorPhone:v.conductorPhone,enquiryPhone:v.enquiryPhone,revision:(info.revision||0)+1,updatedBy:uid,updatedAt:audit.at},{merge:true});
   update({busName,busType});
  }else if(q.section==='fares'){
   update(prices(v,stops));
  }else if(q.section==='route'){
   const patch=timetable(v);check(!pending);
   tx.set(db.doc(proposal),{by:uid,busId:bus,id:audit.id,state:'pending',value:{going:patch.routeTimingDraftV2.going,return:patch.routeTimingDraftV2.return},base});
  }else if(q.section==='withdraw'){
   check(pending&&request.by===uid&&v===true);tx.update(db.doc(proposal),{state:'withdrawn'});
  }else if(q.section==='seats'){
   exact(v,'changes');check(Array.isArray(v.changes)&&v.changes.length&&v.changes.length<=150);
   const ids=v.changes.map(c=>c.seatId);check(new Set(ids).size===ids.length);
   await guard(ids);
   for(const c of v.changes){
    exact(c,'seatId blocked');const old=seats.find(s=>s.seatId===c.seatId);
    check(old&&typeof c.blocked==='boolean'&&old.blocked!==c.blocked&&['','available'].includes(old.status.toLowerCase()));
    tx.update(db.doc(path+'/seats/'+old.seatId),{blocked:c.blocked});
   }
  }else if(q.section==='swap'){
   exact(v,'first second');check(view.closed&&b.ownerPauseBy===uid&&v.first!==v.second);
   const [x,y]=[v.first,v.second].map(s=>seats.find(r=>r.seatId===s));
   check(x&&y&&x.deck===y.deck&&x.seatType===y.seatType&&x.femaleOnly===y.femaleOnly&&((!x.pair&&!y.pair)||(x.pair===y.seatId&&y.pair===x.seatId)));
   await guard();
   for(const [src,dst]of [[x,y],[y,x]])tx.update(db.doc(path+'/seats/'+src.seatId),{row:dst.row,position:dst.position});
  }else check(false);
 }
 tx.create(db.doc(root+'operators/'+owner+'/vehicle_changes/'+audit.id),{...audit,busId:bus,section:q.section||q.decision,prior:revision});
 return {saved:true};
}
module.exports={manage};
