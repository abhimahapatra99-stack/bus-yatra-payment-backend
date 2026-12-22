'use strict';
// C4 isolated worker. Only bound to the local demo database by session.cjs.
const {setTimeout:wait}=require('node:timers/promises');
const millis=t=>t instanceof Date?t.getTime():t?.toMillis?.();
module.exports=function worker({db,guard,orders,interval=15000,pageSize=50,report=()=>{},monitorReleased=false}){
 guard();
 const decide=require('./group-release.cjs');
 const legacy=require('./inventory-mode.cjs').assertLegacyWritable;
 let running=false,stop=false,task;
 const ctrl=new AbortController();
 async function item(doc){
  const o=doc.data(),id=doc.id;
  if(o.orderId!==id || !require('./booking-domain.cjs').legacyPaymentRecordAllowed(o))return 'skip';
  if(o.localHoldReleased===true && monitorReleased){
   if(o.paymentCaptured||o.recoveryStatus||o.bookingSaved||o.paymentReview)return 'skip';
   const watch=await db.collection('expiry_watch').doc(id).get();
   const w=watch.data();
   if(w?.state!=='monitor_late_payment'||w.orderId!==id||w.bookingId!==o.bookingId)return 'review';
   if(stop)return 'stop';
   return require('./late-monitor.cjs')({db,guard:()=>{guard();if(stop)throw Error('Stopping')},orders},o);
  }
  if(o.localHoldReleased===true||o.status!=='created'||o.verified!==false||!['male','female','other'].includes(o.gender)||
    !Array.isArray(o.selectedSeats)||!o.selectedSeats.length||o.selectedSeats.length>10||!Array.isArray(o.protectedSeatIds)||o.protectedSeatIds.length>10||
    !/^order_[A-Za-z0-9]+$/.test(id)||o.orderId!==id||!/^[-_A-Za-z0-9]+$/.test(o.busId||'')||
    !/^\d{4}-\d{2}-\d{2}$/.test(o.journeyDate)||!Number.isFinite(millis(o.holdExpiresAt))||millis(o.holdExpiresAt)>Date.now())return 'skip';
  guard();
  const gatewayOrder=await orders.fetch(id);
  const attempts=await orders.fetchPayments(id);
  if(!gatewayOrder||gatewayOrder.id!==id||gatewayOrder.status!=='attempted'||!Array.isArray(attempts?.items)||
    !attempts.items.length||attempts.items.some(r=>r.status!=='failed'||r.captured!==false))return 'review';
  const latest=await orders.fetch(id);
  if(!latest||['id','amount','currency','status','amount_paid','amount_due','receipt','attempts'].some(k=>latest[k]!==gatewayOrder[k]))return 'review';
  if(stop)return 'stop';
  guard();
  return decide(db,o,{gatewayOrder:latest,attempts},legacy);
 }
 async function sweep(){
  guard();
  const cutoff=new Date();
  let cursor;
  do{
   let q=db.collection('razorpay_orders').where('holdExpiresAt','<=',cutoff).orderBy('holdExpiresAt').limit(pageSize);
   if(cursor)q=q.startAfter(cursor);
   const {docs}=await q.get();
   for(const doc of docs){
    if(stop)return;
    let result;
    try{result=await item(doc)}catch{result='deferred'}
    report(result);
   }
   cursor=docs.length===pageSize?docs.at(-1):null;
  }while(cursor&&!stop);
 }
 async function loop(){
  while(!stop){
   try{await sweep();report('cycle')}catch{report('scan error')}
   if(!stop)await wait(interval,null,{signal:ctrl.signal}).catch(e=>{if(e.name!=='AbortError')throw e});
  }
 }
 return {start(){if(running||stop)throw Error('Worker already used');running=true;task=loop()},
 async close(){stop=true;ctrl.abort();await task}};
};
