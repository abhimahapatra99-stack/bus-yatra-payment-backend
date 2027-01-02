'use strict';
const {configured,bus,owner}=require('./own.cjs');
const chart=require('./original-chart.cjs'),root='partner_private/control/';
const need=x=>{if(!x)throw Error('Access or data review required')};
const good=x=>x&&!x.disabled&&!x.revoked&&!x.revokedAt&&x.active!==false&&!x.demoOnly;
const enabled=(db,auth,e=process.env)=>configured(db,auth,e)&&e.BUSYATRA_OWNER_PANEL_ENABLED==='true';
const fields={agentProfile:[],agentSummary:[],fleetList:[],fleetChart:['busId','date','isReturnTrip'],fleetAccess:[],vehicle:[],vehicleSave:['revision','section','value'],routeReview:['revision','decision'],home:[],bus:['closed','expected'],schedule:['date','isReturnTrip'],publish:['date','isReturnTrip','expected','status'],chart:['date','isReturnTrip'],bookings:['date','isReturnTrip'],report:['date','isReturnTrip'],list:['kind'],add:['kind','email','date','isReturnTrip'],approve:['key'],remove:['key'],assigned:[],dutyTrips:['revision'],activate:['key','revision'],standby:['key','revision'],dutyChart:['date','isReturnTrip','revision'],markBoarded:['date','isReturnTrip','revision','seatId','boardingRef']};
async function panel(db,auth,user,q,tools,e=process.env){
 need(enabled(db,auth,e)&&user?.firebase?.sign_in_provider==='password'&&q&&Object.hasOwn(fields,q.action));
 const {action:a}=q,uid=require('./agent-original.cjs').id(user.uid),admin=uid===e.SHIVOM_ADMIN_UID,target=e.SHIVOM_OWNER_UID;
 need(Object.keys(q).sort().join()===['action',...fields[a]].sort().join());
 if(a==='agentProfile'||a==='agentSummary')return agentView(db,uid,a,e);
 if(['fleetAccess','fleetList','fleetChart'].includes(a)){
  need(admin&&uid!==target);
  return db.runTransaction(async tx=>{
   const u=(await tx.get(db.doc('users/'+uid))).data();
   need(good(u)&&u.role==='admin'&&!(await tx.get(db.doc('partner_access/'+uid))).exists);
   if(a==='fleetAccess')return {superAdmin:true,fleetViews121:true};
   return readFleet(db,tx,uid,q);
  });
 }
 need(admin?['list','approve','remove','vehicle','routeReview'].includes(a):uid===target?!['routeReview','approve','assigned','dutyChart','dutyTrips','markBoarded'].includes(a):['assigned','dutyChart','dutyTrips','markBoarded'].includes(a));
 if(['vehicleSave','routeReview','approve','remove','add','publish','bus','activate','standby'].includes(a)){
  const age=Date.now()/1000-user.auth_time;need(age>=0&&age<600);
 }
 if('kind' in q)need(['agent','conductor'].includes(q.kind));
 const today=new Date(Date.now()+19800000).toISOString().slice(0,10);
 let trip='date' in q?chart.request({busId:bus,date:q.date,isReturnTrip:q.isReturnTrip}):null;
 const dir=root+'operators/'+owner+'/requests';
 return db.runTransaction(async tx=>{
  // Only reuse snapshots inside this transaction attempt. Never cache across users or retries.
  const paths=[...new Set(['users/'+uid,'users/'+target,'partner_access/'+target,
   root+'operators/'+owner,root+'bus_mappings/'+bus,'buses/'+bus])];
  const isDuty=a==='dutyChart'||a==='dutyTrips'||a==='markBoarded';
  const operator=root+'operators/'+owner,lock=operator+'/duty/'+bus;
  if(isDuty)paths.push(lock,root+'conductor_assignments/'+uid,'partner_access/'+uid,'partner_agents/'+uid);
  const refs=paths.map(k=>db.doc(k));
  const snapshots=typeof tx.getAll==='function'?await tx.getAll(...refs):await Promise.all(refs.map(ref=>tx.get(ref)));
  const initial=new Map(paths.map((k,i)=>[k,snapshots[i].data()]));
  const get=async k=>{
   if(!isDuty&&!initial.has(k))return (await tx.get(db.doc(k))).data();
   if(!initial.has(k))initial.set(k,(await tx.get(db.doc(k))).data());
   return initial.get(k);
  };
  const yesterday=new Date(Date.parse(today+'T00:00:00Z')-86400000).toISOString().slice(0,10);
  const query=async(c,k,v,n=1000)=>{const s=await tx.get(db.collection(c).where(k,'==',v).limit(n+1));need(s.size<=n);return s.docs.map(d=>d.data())};
  const scoped={doc:k=>db.doc(k),collection:k=>db.collection(k),runTransaction:fn=>fn(tx)};
  const profile=await get('users/'+uid),o=await get('users/'+target),m=await get('partner_access/'+target);
  need(good(profile)&&good(o)&&o.partnerPanel===true&&good(m)&&good(await get(root+'operators/'+owner))&&good(await get(root+'bus_mappings/'+bus)));
  if(isDuty){
   const state=initial.get(lock),vehicle=initial.get('buses/'+bus);
   need(profile.role==='conductor'&&profile.conductorOn===true&&state?.current&&state.revision===q.revision);
   const id=require('./agent-original.cjs').id;
   const extra=[operator+'/policies/'+id(initial.get(operator).policyVersion),operator+'/requests/'+id(state.current)];
   for(const date of [today,yesterday])for(const back of [false,true]){
    if(date!==today&&vehicle?.[back?'returnArrivalNextDay':'arrivalNextDay']!==true)continue;
    if((a==='dutyChart'||a==='markBoarded')&&(date!==q.date||back!==q.isReturnTrip))continue;
    extra.push('journeys/'+bus+'_'+date+(back?'_return':''));
   }
   const more=extra.map(k=>db.doc(k));
   const batch=typeof tx.getAll==='function'?await tx.getAll(...more):await Promise.all(more.map(ref=>tx.get(ref)));
   extra.forEach((k,i)=>initial.set(k,batch[i].data()));
  }
  need((await require('./agent-original.cjs').ownerContext(get,target,bus)).ownerId===owner);
  if(admin)need(profile.role==='admin'&&!await get('partner_access/'+uid));
  const b=await get('buses/'+bus);need(good(b)&&!require('./booking-domain.cjs').isFixtureBus(bus,b)&&(!b.ownerId||b.ownerId===owner));
  if(['vehicle','vehicleSave','routeReview'].includes(a)){
   return require('./owner-vehicle.cjs').manage({db,tx,get,query,b,uid,admin,target,q,tools,today,e});
  }
  const closed=b.manualBookingClosed===true;
  if(a==='home')return {busId:bus,name:b.busName,from:b.from,to:b.to,closed,counter:e.COUNTER_SERVER_V1_ENABLED==='true'&&e.ORIGINAL_OWNER_COUNTER_ENABLED==='true'&&(e.OVERNIGHT_BOOKING_ENABLED!=='true'||e.ORIGINAL_APPROVED_COUNTER_ENABLED==='true')};
  if(a==='bus'){
   need(q.expected===closed&&typeof q.closed==='boolean'&&q.closed!==closed&&(!closed||b.ownerPauseBy===uid));
   tx.update(db.doc('buses/'+bus),{manualBookingClosed:q.closed,ownerPauseBy:q.closed?uid:null});return {};
  }
  const duty=require('./conductor-duty.cjs').forBus({db,tx,get,query,auth,uid,target,admin,e});
  if(a==='activate'||a==='standby')return duty.change(q);
  if(a==='list'&&q.kind==='conductor')return duty.list();
  let grant=null;
  if(a==='dutyChart'||a==='dutyTrips'||a==='markBoarded'){
   grant=await duty.grant(profile,q.revision);
   if(a==='dutyTrips'){
    const trips=[];
    for(const date of [today,yesterday])for(const isReturnTrip of [false,true]){
     if(date!==today&&b[isReturnTrip?'returnArrivalNextDay':'arrivalNextDay']!==true)continue;
     const j=await get('journeys/'+bus+'_'+date+(isReturnTrip?'_return':''));
     if(j?.serviceStatus==='scheduled'&&j.busId===bus&&j.scheduleDate===date&&j.isReturnTrip===isReturnTrip)trips.push({date,isReturnTrip});
    }
    return {trips};
   }
   need(q.date===today||(q.date===yesterday&&b[q.isReturnTrip?'returnArrivalNextDay':'arrivalNextDay']===true));
  }
  if(a==='assigned'){
   const x=await get(root+'conductor_assignments/'+uid);
   need(x?.mode!=='roster'&&profile.role==='conductor'&&good(x)&&x.active===true&&x.busId===bus&&x.ownerId===owner&&x.uid===uid);
   trip=chart.request({busId:bus,date:x.date,isReturnTrip:x.isReturnTrip});
  }
  if(a==='list'){
   const rows=await query(dir,'kind',q.kind,200);
   return {rows:rows.filter(r=>r.ownerId===owner&&r.busId===bus&&['pending','active','standby'].includes(r.state)).map(({key,email,state,date,isReturnTrip})=>({key,email,state,date,isReturnTrip}))};
  }
  if(a==='add'){
   need(typeof q.email==='string'&&q.email.length<=200&&/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(q.email)&&q.date>=today);
   const email=q.email.toLowerCase(),key=require('node:crypto').randomUUID();
   const rows=await query(dir,'kind',q.kind,200);
   need(!rows.some(r=>r.email===email&&['pending','active','standby'].includes(r.state)));
   tx.create(db.doc(dir+'/'+key),{key,email,kind:q.kind,state:'pending',...trip,ownerId:owner,by:uid});return {};
  }
  if(a==='approve'||a==='remove'){
   const path=dir+'/'+require('./agent-original.cjs').id(q.key),r=await get(path);
   need(r&&r.key===q.key&&r.ownerId===owner&&r.busId===bus&&r.by===target&&['pending','active','standby'].includes(r.state));
   const conductor=r.kind==='conductor';need(conductor||r.kind==='agent');
   const assignment=root+'conductor_assignments/';
   if(conductor&&a==='remove'&&r.state!=='pending')return duty.change(q);
   if(a==='approve'){
    need(r.state==='pending');
    const acc=await auth.getUserByEmail(r.email),id=require('./agent-original.cjs').id(acc.uid);
    need(!acc.disabled&&acc.email.toLowerCase()===r.email&&acc.providerData.some(p=>p.providerId==='password')&&!acc.phoneNumber&&id!==target&&id!==uid);
    const u=await get('users/'+id),old=await get(assignment+id);
    need(good(u)&&u.email===acc.email&&!u.partnerPanel&&!await get('partner_access/'+id)&&!await get('partner_agents/'+id));
    need(!(await query('bookings','userId',id,1)).length);
    need(!old?u.role==='customer':conductor&&u.role==='conductor'&&old.active===false&&old.ownerId===owner&&old.busId===bus);
    const scope={uid:id,ownerId:owner,busId:bus,active:true,requestKey:q.key,approvedBy:uid};
    if(conductor){
     need(!old||old.removed===true||old.mode!=='roster');
     return duty.approve(r,scope);
    }else{
     tx.create(db.doc('partner_access/'+id),{...scope,kind:'agent'});
     tx.create(db.doc('partner_agents/'+id),{...scope,scopeBusId:bus});
     // Display only. All operations still validate the private membership.
     tx.update(db.doc('users/'+id),{agentMenu:true});
    }
    tx.update(db.doc(path),{state:'active',uid:id,approvedBy:uid});return {};
   }
   if(r.state==='active'){
    const paths=conductor?[assignment+r.uid]:['partner_access/'+r.uid,'partner_agents/'+r.uid];
    for(const k of paths){const x=await get(k);need(x?.requestKey===r.key&&x.uid===r.uid&&x.busId===bus&&x.ownerId===owner&&x.active===true)}
    const agentUser=conductor?null:await get('users/'+r.uid);
    for(const k of paths)tx.update(db.doc(k),{active:false,removedBy:uid});
    if(agentUser)tx.update(db.doc('users/'+r.uid),{agentMenu:false});
   }
   tx.update(db.doc(path),{state:'removed',removedBy:uid});return {};
  }
  const {date,isReturnTrip}=trip,path='journeys/'+bus+'_'+date+(isReturnTrip?'_return':''),p=await get(path);
  require('./inventory-mode.cjs').assertLegacyWritable(p);
  need(!p||((p.busId==null||p.busId===bus)&&(p.scheduleDate==null||p.scheduleDate===date)&&(p.isReturnTrip==null||p.isReturnTrip===isReturnTrip)));
  const status=p?.serviceStatus||'not_scheduled';
  const minutes=require('./route_timing_review.js').parseTime(isReturnTrip?b.returnDepartureTime:b.departureTime);
  const validTime=minutes!==null&&(isReturnTrip||b.departureMinutes==null||b.departureMinutes===minutes);
  if(a==='schedule')return {status,enforced:e.TRIP_SCHEDULE_ENFORCED==='true'};
  if(a==='publish'){
   need(date>=today&&status===q.expected&&['scheduled','not_running'].includes(q.status)&&q.status!==status&&(!isReturnTrip||b.returnDepartureTime));
   need(validTime&&tools.parseDate(date)&&!tools.bookingClosed(b,tools.parseDate(date),isReturnTrip)&&!p?.salesStarted);
   for(const sub of ['/seats','/seat_status'])need(!(await tx.get(db.collection(path+sub).limit(1))).size);
   need(!(await query('bookings','busId',bus)).some(v=>!v.journeyDateString||v.journeyDateString===date&&(v.isReturnTrip===true)===isReturnTrip));
   tx.set(db.doc(path),{busId:bus,scheduleDate:date,isReturnTrip,serviceStatus:q.status,scheduleUpdatedBy:uid,scheduleUpdatedAt:tools.timestamp()},{merge:true});return {};
  }
  if(a==='bookings'){
   const rows=(await query('bookings','busId',bus)).filter(v=>v.journeyDateString===date&&(v.isReturnTrip===true)===isReturnTrip&&(!v.ownerId||v.ownerId===owner)&&!require('./booking-domain.cjs').isFixtureBus(bus,v));
   return {rows:rows.map(({bookingId,status,paymentStatus,selectedSeats})=>({bookingId,status,paymentStatus,selectedSeats}))};
  }
  if(grant)need(status==='scheduled'&&p.busId===bus&&p.scheduleDate===date&&p.isReturnTrip===isReturnTrip);
  const opts={enabled:()=>true,rosterGrant:grant};
  if(a==='report'){
   const {scope,totals,coverage}=await require('./original-accounting.cjs').service(scoped,opts).report(uid,trip);
   need(scope==='owner');return {totals,coverage};
  }
  need(['chart','assigned','dutyChart','markBoarded'].includes(a));
  const data=await chart.service(scoped,grant?{...opts,transactionRead:get}:opts).chart(uid,trip);
  need(data.scope===(a==='chart'?'partner':'conductor'));
  if(a==='markBoarded'){
   need(grant&&status==='scheduled');
   require('./inventory-mode.cjs').assertLegacyWritable(p);
   return require('./boarding-lock.cjs').confirm({db,tx,get,q,uid,data,bus,key:bus+'_'+date+(isReturnTrip?'_return':'')});
  }
  const final=validTime&&status==='scheduled'&&tools.bookingClosed({...b,manualBookingClosed:false},tools.parseDate(date),isReturnTrip)&&!data.reviewRequired&&!data.counts.held&&!data.counts.review;
  return {...data,busType:b.busType||"",dueBookings:[],final};
 });
}
function register(app,db,auth,middleware,tools){
 app.post('/partner/panel',middleware,async(req,res)=>{
  res.set('Cache-Control','no-store');
  try{return res.json({success:true,...await panel(db,auth,req.firebaseUser,req.body,tools)})}
  catch{return res.status(409).json({success:false})}
 });
}
module.exports={panel,register,enabled};

// Read-only Super Admin views. Use the same transaction as the fleetAccess check.
async function readFleet(db,tx,uid,q){
 const read=async path=>(await tx.get(db.doc(path))).data();
 const valid=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
 const text=chart.label;
 if(q.action==='fleetChart'){
  const trip=chart.request({busId:q.busId,date:q.date,isReturnTrip:q.isReturnTrip});
  const busData=await read('buses/'+trip.busId);
  need(busData&&(!trip.isReturnTrip||text(busData.returnDepartureTime).trim()));
  const scoped={doc:k=>db.doc(k),collection:k=>db.collection(k),runTransaction:f=>f(tx)};
  const data=await chart.service(scoped,{enabled:()=>true,superAdminUids:()=>[uid]}).chart(uid,trip);
  need(data.scope==='super_admin'&&data.mode==='whole_trip_read_only');
  return {generatedAt:data.generatedAt,counts:data.counts,rows:data.rows.map(r=>({
   seatId:r.seatId,deck:r.deck,status:r.status,seatType:r.seatType
  }))};
 }
 need(q.action==='fleetList');
 const list=async(path,n)=>{
  const snap=await tx.get(db.collection(path).limit(n+1));
  need(snap.size<=n);return snap.docs.map(d=>({key:d.id,data:d.data()}));
 };
 const [fleet,links,ops,conductors,agents]=await Promise.all([
  list('buses',100),list(root+'bus_mappings',200),list(root+'operators',200),
  list(root+'conductor_assignments',400),list('partner_agents',400)
 ]);
 const byKey=rows=>new Map(rows.map(({key,data})=>[key,data]));
 const mappings=byKey(links),operators=byKey(ops);
 const names=new Map();
 async function person(id){
  if(!valid(id))return 'Unknown';
  if(!names.has(id))names.set(id,read('users/'+id).then(u=>{
   const name=text(u?.name||u?.displayName).trim(),email=text(u?.email).split('@')[0];
   return name||(email?email.slice(0,3)+'•••':'ID …'+id.slice(-5));
  }));
  return names.get(id);
 }
 const items=await Promise.all(fleet.map(async({key:id,data:b})=>{
  need(valid(id));
  const m=mappings.get(id),o=operators.get(m?.ownerId);
  const linked=m?.active===true&&m.busId===id&&valid(m.ownerId)&&o?.ownerId===m.ownerId&&o.active===true;
  const staff=[];
  if(linked){
   for(const [role,records] of [['Conductor',conductors],['Agent',agents]]){
    for(const {key,data:r} of records){
     if(r.uid!==key||r.ownerId!==m.ownerId||r.busId!==id||r.removed||r.revoked||r.disabled||r.revokedAt||r.demoOnly)continue;
     if(role==='Agent'&&r.scopeBusId&&r.scopeBusId!==id)continue;
     const standby=role==='Conductor'&&r.mode==='roster'&&r.active===false;
     if(!standby&&r.active!==true)continue;
     staff.push({role,name:await person(key),state:standby?'Standby':'Assigned'});
    }
   }
  }
  return {id,name:text(b.busName||b.name)||id,plate:text(b.busNumber||b.registrationNumber||b.vehicleNumber),
   from:text(b.from),to:text(b.to),hasReturn:!!text(b.returnDepartureTime).trim(),
   owner:linked?await person(o.ownerUid):'No active owner',staff};
 }));
 return {items};
}

// Self-service only. The caller never supplies a user, operator, rate or bus ID.
async function agentView(db,uid,action,e){
 const agent=require('./agent-original.cjs');
 return db.runTransaction(async tx=>{
  const cache=new Map();
  const get=path=>{
   if(!cache.has(path))cache.set(path,tx.get(db.doc(path)).then(d=>d.data()));
   return cache.get(path);
  };
  const [u,m,a]=await Promise.all(['users/','partner_access/','partner_agents/'].map(k=>get(k+uid)));
  need(good(u)&&u.role==='customer'&&!u.partnerPanel&&uid!==e.SHIVOM_ADMIN_UID&&uid!==e.SHIVOM_OWNER_UID);
  if(action==='agentProfile'&&(!m||m.active!==true)&&(!a||a.active!==true))return {agent:false};
  need(good(m)&&good(a)&&m.active===true&&a.active===true&&m.kind==='agent'&&m.uid===uid&&a.uid===uid);
  const id=agent.id(a.scopeBusId),op=agent.id(a.ownerId),key=agent.id(a.requestKey);
  need(a.busId===id&&m.busId===id&&m.ownerId===op&&m.requestKey===key);
  const [rate,r,b]=await Promise.all([agent.context(get,uid,id),get(root+'operators/'+op+'/requests/'+key),get('buses/'+id)]);
  need(rate.ownerId===op&&r?.state==='active'&&r.uid===uid&&r.key===key&&r.kind==='agent'&&r.busId===id&&r.ownerId===op&&r.approvedBy===e.SHIVOM_ADMIN_UID);
  need(b&&!b.migrationDemoOnly&&!id.startsWith('migration_demo_'));
  require('./commission.cjs').splitFare({...rate,farePaise:100,channel:'agent_counter'});
  const info={agent:true,busId:id,name:chart.label(b.busName||b.name)||id,from:chart.label(b.from),to:chart.label(b.to),agentBps:rate.agentBps,
   cashEnabled:e.COUNTER_SERVER_V1_ENABLED==='true'&&(e.OVERNIGHT_BOOKING_ENABLED!=='true'||e.ORIGINAL_APPROVED_COUNTER_ENABLED==='true')&&e.AGENT_SERVER_V1_ENABLED==='true'};
  if(action==='agentProfile'){
   // Backfill existing agents only after all approvals, scope and policy checks.
   if(u.agentMenu!==true)tx.update(db.doc('users/'+uid),{agentMenu:true});
   return info;
  }
  // Reuse the validated ledger inside this same read-only transaction.
  const scoped={doc:k=>db.doc(k),collection:k=>db.collection(k),runTransaction:fn=>fn(tx)};
  const report=await require('./agent-read.cjs').reads(scoped,{enabled:()=>true,agentEnabled:()=>true}).report(uid,{});
  const rows=await Promise.all(report.sales.map(async s=>{
   const booking=await get('bookings/'+agent.id(s.bookingId));
   need(booking?.busId===id&&booking.ownerId===op&&booking.agentUid===uid);
   return {bookingId:s.bookingId,date:s.date,isReturnTrip:booking.isReturnTrip===true,seatIds:s.seatIds,status:s.status,farePaise:s.farePaise,commissionPaise:s.agentCommissionPaise};
  }));
  return {...info,rows:rows.sort((x,y)=>String(y.date).localeCompare(String(x.date))),
   cashPaise:report.activeFarePaise,commissionPaise:report.provisionalCommissionPaise,reviewPaise:report.cashRefundReviewPaise};
 });
}
