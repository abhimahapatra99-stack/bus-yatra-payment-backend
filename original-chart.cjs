'use strict';
// Read-only whole-trip chart. Explicit allowlist for super-admin; no direct access to private records.
const {assertLegacyWritable}=require('./inventory-mode.cjs');
const deny=()=>{throw Error('Chart unavailable or records require review');};
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x)?x:deny();
const label=x=>typeof x==='string'?Array.from(x.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,' ')).slice(0,100).join(''):'';
function request(q){if(!q||Array.isArray(q)||Object.keys(q).sort().join(',')!=='busId,date,isReturnTrip'||typeof q.isReturnTrip!=='boolean'||typeof q.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(q.date))deny();const d=new Date(q.date+'T00:00:00Z');if(!Number.isFinite(+d)||d.toISOString().slice(0,10)!==q.date)deny();return {busId:id(q.busId),date:q.date,isReturnTrip:q.isReturnTrip};}
function service(db,{rosterGrant=null,transactionRead=null,enabled=()=>false,superAdminUids=()=>[],now=()=>new Date()}={}){
 const get=async(tx,p)=>{if(rosterGrant&&transactionRead)return (await transactionRead(p))??null;const s=await tx.get(db.doc(p));return s.exists?s.data():null;};
 const list=async(tx,p,max,field,value)=>{const c=db.collection(p);const s=await tx.get((field?c.where(field,'==',value):c).limit(max+1));if(s.size>max)deny();return new Map(s.docs.map(d=>[id(d.id),d.data()]));};
 async function chart(uid,raw){if(!enabled())deny();id(uid);const q=request(raw),key=q.busId+'_'+q.date+(q.isReturnTrip?'_return':''),base='journeys/'+key;
 return db.runTransaction(async tx=>{
 const u=await get(tx,'users/'+uid),m=await get(tx,'partner_access/'+uid);let scope='super_admin';
 if(!(u?.role==='admin'&&!m&&superAdminUids().includes(uid))){
 const map=await get(tx,'partner_private/control/bus_mappings/'+q.busId);if(map?.busId!==q.busId||map.active!==true)deny();const owner=await get(tx,'partner_private/control/operators/'+id(map.ownerId));if(owner?.ownerId!==map.ownerId||owner.active!==true)deny();const ownerUid=id(owner.ownerUid),ownerProfile=await get(tx,'users/'+ownerUid),ownerMembership=await get(tx,'partner_access/'+ownerUid);if(ownerProfile?.role!=='customer'||ownerMembership?.uid!==ownerUid||ownerMembership.kind!=='owner'||ownerMembership.ownerId!==map.ownerId||ownerMembership.active!==true)deny();
 if(u?.role==='customer'&&m?.uid===uid&&m.kind==='owner'&&m.active===true&&m.ownerId===map.ownerId&&owner.ownerUid===uid){scope='partner';}
 else if(u?.role==='conductor'&&!m){const a=await get(tx,'partner_private/control/conductor_assignments/'+uid);if(a?.uid!==uid||a.active!==true||a.demoOnly===true||a.ownerId!==map.ownerId||a.busId!==q.busId||(a.mode==='roster'
   ? (!rosterGrant||rosterGrant.uid!==uid||rosterGrant.key!==a.requestKey||rosterGrant.revision!==a.revision||a.removed||u.conductorOn!==true||u.conductorRevision!==a.revision)
   : (a.date!==q.date||a.isReturnTrip!==q.isReturnTrip)))deny();scope='conductor';}else deny();
 }
 const bus=await get(tx,'buses/'+q.busId),parent=await get(tx,base);if(!bus)deny();
 if(parent?.inventoryMigrationState==='segment_rehearsal'){
  const {rows,sales}=await require('./segment-original.cjs').service(db).audit(tx,q);
  const dues=sales.filter(x=>x.channel==='boarding'&&x.paymentState==='pending');
  const counts={available:0,paid:0,due:0,held:0,protected:0,blocked:0,review:0};for(const x of rows)counts[x.status]++;
  return {scope,...q,busName:label(bus.busName||q.busId),from:label(q.isReturnTrip?bus.to:bus.from),to:label(q.isReturnTrip?bus.from:bus.to),generatedAt:now().toISOString(),counts,total:rows.length,rows,duePaise:dues.reduce((sum,x)=>sum+x.farePaise,0),dueBookings:scope==='conductor'?dues.map(x=>({bookingId:x.bookingId,seatIds:x.seatIds,amountPaise:x.farePaise})):[],reviewRequired:false,mode:'segment_cash_rehearsal'};
 }
 assertLegacyWritable(parent);
 // Independent queries share the same authorized transaction.
 const [templates,canonical,pub,history]=await Promise.all([
  list(tx,'buses/'+q.busId+'/seats',150),list(tx,base+'/seats',150),
  list(tx,base+'/seat_status',150),list(tx,'bookings',1000,'busId',q.busId)
 ]);
 if(!templates.size||[...canonical.keys(),...pub.keys()].some(s=>!templates.has(s)))deny();
 // Read bounded bus booking history too: an active booking without its seat evidence must not appear vacant.

 for(const [,b] of history)if(b.status!=='cancelled'&&(typeof b.journeyDateString!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(b.journeyDateString)))deny();
 const bookings=new Map([...history].filter(([,b])=>b.journeyDateString===q.date&&(b.isReturnTrip===true)===q.isReturnTrip));
 const active=new Map();for(const [bid,b] of bookings){if(b.status==='cancelled')continue;if(!['confirmed','pending'].includes(b.status)||b.bookingId!==bid||!Array.isArray(b.selectedSeats)||!b.selectedSeats.length||new Set(b.selectedSeats).size!==b.selectedSeats.length)deny();for(const s of b.selectedSeats){id(s);if(!templates.has(s)||active.has(s))deny();active.set(s,bid);}}
 // Due groups must reconcile every selected and protected seat and private reservation evidence.
 const validDue=new Map();
 for(const [bid,b] of bookings){if(b.boardingVersion!==1||b.status!=='pending'||b.paymentStatus!=='boarding_due'||b.paymentMethod!=='Pay on Boarding'||b.serverCounterVersion!==1||b.journeyKey!==key||!Number.isSafeInteger(b.total*100)||b.total<=0||!Array.isArray(b.protectedSeatIds)||new Set([...b.selectedSeats,...b.protectedSeatIds]).size!==b.selectedSeats.length+b.protectedSeatIds.length)continue;
 const r=await get(tx,'partner_private/control/boarding_reservations/'+bid),l=await get(tx,'partner_private/control/boarding_cash_ledger/'+bid);if(!r||l||r.state!=='reserved'||r.bookingId!==bid||r.actorUid!==b.counterActorUid||r.ownerId!==b.ownerId||r.policyVersion!==b.policyVersion||r.requestHash!==b.counterRequestHash||r.split?.farePaise!==b.total*100)continue;
 let valid=true;for(const [ids,status,field] of [[b.selectedSeats,'booked','bookingId'],[b.protectedSeatIds,'femaleOnly','protectedByBookingId']])for(const s of ids){const c=canonical.get(s),p=pub.get(s);if(!templates.has(s)||templates.get(s).blocked===true||c?.seatId!==s||p?.seatId!==s||c?.status!==status||p?.status!==status||c?.[field]!==bid||c.serverCounterVersion!==1||p.serverCounterVersion!==1||c.boardingVersion!==1||p.boardingVersion!==1||(status==='femaleOnly'?!require('./pair-policy.cjs').protectionOK(c,p,true):c.boardingDue!==true||p.boardingDue!==true)||c.holdBookingId||c.holdExpiresAt||p.holdExpiresAt)valid=false;}if(valid)validDue.set(bid,b);
 }
 const counts={available:0,paid:0,due:0,held:0,protected:0,blocked:0,review:0};const rows=[];
 for(const [s,t] of templates){const c=canonical.get(s),p=pub.get(s);if(t.seatId!==s||!['lower','upper'].includes(t.deck)||!['seater','sleeper'].includes(t.seatType)||!Number.isSafeInteger(t.row)||t.row<0||t.row>100||!Number.isSafeInteger(t.position)||t.position<0||t.position>100)deny();let status='review';const a=String(c?.status??'').toLowerCase(),b=String(p?.status??'').toLowerCase(),bid=active.get(s);const occupied=c?.bookingId||c?.protectedByBookingId||c?.holdBookingId||c?.holdExpiresAt||p?.holdExpiresAt;
 if(c&&p&&c.seatId===s&&p.seatId===s&&a===b){
 if(a==='booked'&&c.bookingId===bid&&bid&&!c.holdBookingId&&!c.holdExpiresAt&&!p.holdExpiresAt&&t.blocked!==true){const bk=bookings.get(bid);if(bk?.status==='confirmed'&&bk.paymentStatus==='paid'&&!c.boardingDue&&!p.boardingDue)status='paid';else if(validDue.has(bid))status='due';}
 else if(!bid&&a==='femaleonly'&&c.femaleOnly===true&&p.femaleOnly===true&&c.holdBookingId&&c.holdExpiresAt&&p.holdExpiresAt)status='protected';
 else if(!bid&&a==='pendingpayment'&&c.holdBookingId&&c.holdExpiresAt&&p.holdExpiresAt)status='held';
 else if(!bid&&a==='femaleonly'&&c.protectedByBookingId&&!c.holdBookingId&&!c.holdExpiresAt&&!p.holdExpiresAt&&bookings.get(c.protectedByBookingId)?.protectedSeatIds?.includes(s)&&(bookings.get(c.protectedByBookingId)?.status==='confirmed'||validDue.has(c.protectedByBookingId)))status='protected';
 else if(!bid&&!occupied&&a==='blocked')status='blocked';
 else if(!bid&&!occupied&&a==='available'&&!c.femaleOnly&&!p.femaleOnly)status=t.blocked===true?'blocked':t.femaleOnly===true?'protected':'available';
 }else if(!c&&!p&&!bid)status=t.blocked===true?'blocked':t.femaleOnly===true?'protected':'available';
 counts[status]++;rows.push({seatId:s,deck:t.deck,row:t.row,position:t.position,seatType:t.seatType,status,
   ...(rosterGrant&&scope==='conductor'&&status==='paid'?require('./boarding-lock.cjs').badge(bookings.get(bid),s):{})});}
 rows.sort((a,b)=>a.deck.localeCompare(b.deck)||a.row-b.row||a.position-b.position||a.seatId.localeCompare(b.seatId));

 return {scope,...q,busName:label(bus.busName),from:label(q.isReturnTrip?bus.to:bus.from),to:label(q.isReturnTrip?bus.from:bus.to),generatedAt:now().toISOString(),counts,total:rows.length,rows,duePaise:[...validDue.values()].reduce((sum,b)=>sum+b.total*100,0),dueBookings:scope==='conductor'?[...validDue.values()].map(b=>({bookingId:b.bookingId,seatIds:b.selectedSeats,amountPaise:b.total*100})):[],reviewRequired:counts.review>0,mode:'whole_trip_read_only'};
 });}
 return {chart};
}
function register(app,opts){app.post('/staff/original-seat-chart',opts.authMiddleware,async(req,res)=>{try{if(req.firebaseUser?.firebase?.sign_in_provider==='phone'&&!require('./auth-policy.cjs').phoneAuthorized(req.firebaseUser))deny();return res.json({success:true,...await service(opts.db,opts).chart(req.firebaseUser.uid,req.body)});}catch{return res.status(409).json({success:false,message:'Chart unavailable or access denied; ask admin to review.'});}});}
module.exports={request,service,register,label};
