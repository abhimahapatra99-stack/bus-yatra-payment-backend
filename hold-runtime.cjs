'use strict';
const {randomUUID}=require('node:crypto');
const release=require('./group-release.cjs');
const monitor=require('./late-monitor.cjs');
const legacy=require('./inventory-mode.cjs').assertLegacyWritable;
const ms=t=>t instanceof Date?t.getTime():t?.toMillis?.();
const minute=60000;

function configure(db,auth,env=process.env){
 if(env.BUSYATRA_HOLD_ENABLED!=='true')return null;
 const project=env.BUSYATRA_HOLD_PROJECT_ID;
 const mode={'bus-yatra-staging':'test','bus-yatra-3dc11':'live'}[project];
 const key=env.RAZORPAY_KEY_ID;
 if(!['test','live'].includes(mode)||!db||!auth||auth.app.options.projectId!==project||
   db.projectId!==project||env.FIRESTORE_EMULATOR_HOST||env.FIREBASE_AUTH_EMULATOR_HOST||
   !key?.startsWith('rzp_'+mode+'_')||!env.RAZORPAY_KEY_SECRET||!env.RAZORPAY_WEBHOOK_SECRET||
   typeof fetch!=='function')throw Error('Hold worker configuration mismatch');
 const authorization='Basic '+Buffer.from(key+':'+env.RAZORPAY_KEY_SECRET).toString('base64');
 async function read(id,suffix=''){
   if(!/^order_[A-Za-z0-9]+$/.test(id))throw Error('Invalid order');
   const res=await fetch('https://api.razorpay.com/v1/orders/'+id+suffix,
    {headers:{authorization},redirect:'error',signal:AbortSignal.timeout(8000)});
   if(!res.ok)throw Error('Gateway unavailable');
   return res.json();
 }
 return worker(db,{fetch:id=>read(id),fetchPayments:id=>read(id,'/payments')});
}

function worker(db,orders,report=console.log){
 let stopped=false,busy=false,timer;
 const guard=()=>{if(stopped)throw Error('Stopping')};
 const key=id=>'razorpay_orders/'+id;
 async function claim(id){
   const token=randomUUID();
   return db.runTransaction(async tx=>{
     const ref=db.doc(key(id)),o=(await tx.get(ref)).data();
     if(!o||!Number.isFinite(ms(o.holdCheckAt))||ms(o.holdCheckAt)>Date.now())return;
     guard();
     // If this process dies, another instance can retry after the lease.
     tx.update(ref,{holdCheckAt:new Date(Date.now()+2*minute),holdLease:token});
     return {...o,holdLease:token};
   });
 }
 async function inspect(o,id){
   if(o.orderId!==id||!/^order_[A-Za-z0-9]+$/.test(id)||o.seatLinkVersion!==1||
      !require('./booking-domain.cjs').legacyPaymentRecordAllowed(o)||
      !Number.isFinite(ms(o.holdExpiresAt))||ms(o.holdExpiresAt)!==ms(o.holdStartedAt)+15*minute)return 'review';
   if(o.bookingSaved===true||o.verified===true||o.recoveryStatus==='needs_review')return 'done';
   if(o.status!=='created'||o.verified!==false||o.paymentCaptured||o.paymentReview||
      o.paymentId||o.razorpayPaymentId||o.recoveryStatus||ms(o.holdExpiresAt)>Date.now())return 'review';
   guard();
   if(o.localHoldReleased===true)return monitor({db,guard,orders},o);
   const g=await orders.fetch(id);
   const attempts=await orders.fetchPayments(id);
   if(!g||g.entity!=='order'||g.id!==id||attempts?.entity!=='collection'||
      !Array.isArray(attempts.items)||attempts.items.some(p=>p?.entity!=='payment'||p.status!=='failed'||
      p.captured!==false||p.refund_status!=null||(p.amount_refunded??0)!==0))return 'review';
   const latest=await orders.fetch(id);
   if(!latest||['entity','id','amount','currency','status','amount_paid','amount_due','receipt','attempts']
     .some(k=>latest[k]!==g[k]))return 'review';
   guard();
   return release(db,o,{gatewayOrder:latest,attempts,lease:o.holdLease,guard},legacy);
 }
 async function processOne(id){
   const o=await claim(id);
   if(!o)return 'skip';
   let result;
   try{result=await inspect(o,id)}catch{result='deferred'}
   await db.runTransaction(async tx=>{
     const ref=db.doc(key(id)),now=Date.now(),cur=(await tx.get(ref)).data();
     if(cur?.holdLease!==o.holdLease)return;
     const age=now-ms(cur.localHoldReleasedAt);
     const delay=result==='released'?minute:result==='monitor'?
       (age<3600000?5*minute:age<86400000?60*minute:86400000):
       result==='review'?15*minute:2*minute;
     const done=['done','capture recorded','already recorded'].includes(result);
     tx.update(ref,{holdLease:null,holdCheckResult:result,holdCheckAt:done?null:new Date(now+delay)});
   });
   return result;
 }
 let resumeAt=0;
 async function sweep(){
   if(stopped||busy||Date.now()<resumeAt)return;
   busy=true;
   try{
     const {docs}=await db.collection('razorpay_orders').where('holdCheckAt','<=',new Date())
      .orderBy('holdCheckAt').limit(10).get();
     for(const doc of docs){
       if(stopped)break;
       const result=await processOne(doc.id);
       if(!['done','monitor','skip'].includes(result))report('Hold check',result);
       if(result==='deferred'){resumeAt=Date.now()+minute;break}
     }
   }finally{busy=false}
 }
 async function tick(){
   try{await sweep()}catch{report('Hold scan deferred');resumeAt=Date.now()+minute}
   if(!stopped){timer=setTimeout(tick,15000);timer.unref()}
 }
 return {sweep,processOne,start(){if(!stopped&&!timer){timer=setTimeout(tick,0);timer.unref()}},
   close(){stopped=true;clearTimeout(timer)}};
}
module.exports={configure,worker};
