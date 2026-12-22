'use strict';
// Internal candidate, never registered by index.js. No HTTP registration; internal signed-event reconciliation only.
const crypto=require('node:crypto');
const {service}=require('./segment-production-cash.cjs');
const fail=m=>{throw Error(m);};
const valid=(v,p)=>typeof v==='string'&&new RegExp('^'+p+'_[A-Za-z0-9]{1,70}$').test(v);
const booking=v=>typeof v==='string'&&/^SEG_[a-f0-9]{32}$/.test(v);
function exact(v,keys){if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).sort().join(',')!==keys.slice().sort().join(','))fail('Invalid gateway fields');}
function create(db,{env=process.env,fetchImpl=globalThis.fetch,options={}}={}){
 const key=env.RAZORPAY_KEY_ID,secret=env.RAZORPAY_KEY_SECRET,accountId=env.SEGMENT_RAZORPAY_ACCOUNT_ID;
 const guard=()=>{if(db?.projectId!=='bus-yatra-3dc11'||env.FIRESTORE_EMULATOR_HOST||env.FIREBASE_AUTH_EMULATOR_HOST||env.BUSYATRA_PRODUCTION_SEGMENT_GATEWAY_CANDIDATE!=='true'||env.RAZORPAY_KEY_ID!==key||env.RAZORPAY_KEY_SECRET!==secret||env.SEGMENT_RAZORPAY_ACCOUNT_ID!==accountId||!/^rzp_live_[A-Za-z0-9]+$/.test(key||'')||typeof secret!=='string'||secret.length<8||!valid(accountId,'acc')||typeof fetchImpl!=='function')fail('Live gateway candidate disabled or configuration changed');};
 async function request(method,path,body){guard();let res;try{res=await fetchImpl('https://api.razorpay.com/v1'+path,{method,redirect:'error',signal:AbortSignal.timeout(12000),headers:{Authorization:'Basic '+Buffer.from(key+':'+secret).toString('base64'),'Content-Type':'application/json',Accept:'application/json'},...(body?{body:JSON.stringify(body)}:{})});}catch{fail('Gateway outcome uncertain; recover same booking');}if(!res?.ok)fail('Gateway outcome uncertain or denied; recover same booking');try{return await res.json();}catch{fail('Invalid gateway response; recover same booking');}}
 const pathId=(v,p)=>{if(!valid(v,p))fail('Invalid gateway ID');return v;};
 const webhookCapability=Symbol('internal signed webhook');
 const webhookSecret=env.SEGMENT_RAZORPAY_WEBHOOK_SECRET;
 const webhookGuard=()=>{guard();if(env.BUSYATRA_PRODUCTION_SEGMENT_WEBHOOK_CANDIDATE!=='true'||typeof webhookSecret!=='string'||webhookSecret.length<16||webhookSecret===secret||env.SEGMENT_RAZORPAY_WEBHOOK_SECRET!==webhookSecret)fail('Webhook candidate disabled or configuration changed');};
 const provider={webhookCapability,webhookGuard,environment:'live',accountId,fetchOrder:v=>request('GET','/orders/'+pathId(v,'order')),fetchPayment:v=>request('GET','/payments/'+pathId(v,'pay')),fetchRefund:(p,r)=>request('GET','/payments/'+pathId(p,'pay')+'/refunds/'+pathId(r,'rfnd'))};
 const w=service(db,{...options,provider});
 const now=options.now??Date.now;
 function orderMatches(b,o){if(!o||o.entity!=='order'||!valid(o.id,'order')||o.receipt!==b.bookingId||o.amount!==b.farePaise||o.currency!=='INR'||!['created','attempted','paid'].includes(o.status)||o.partial_payment===true)fail('Gateway order evidence mismatch');}
 async function checkoutShape(token,b,o){orderMatches(b,o);if(o.id!==b.orderId)fail('Order identity mismatch');if(o.status==='paid')return {bookingId:b.bookingId,state:'capture_verification_required'};if(b.state!=='order_ready'||now()>=Date.parse(b.route.boardingAt)||o.amount_paid!==0||o.amount_due!==b.farePaise)fail('Checkout unavailable; recover same booking');await w.assertMixedCheckout(token,{bookingId:b.bookingId});return {bookingId:b.bookingId,state:b.state,key,order_id:o.id,amount:b.farePaise,currency:'INR'};}
 const validate=raw=>{exact(raw,['bookingId']);if(!booking(raw.bookingId))fail('Invalid booking identity');};
 async function reserveOnline(token,raw,mode){guard();return w.reserveMixed(token,raw,mode,'online');}
 async function checkout(token,raw){guard();validate(raw);const c=await w.claimMixedOrder(token,raw);if(c.state==='paid')return {bookingId:c.bookingId,state:'paid'};if(c.claimed){const o=await request('POST','/orders',{amount:c.farePaise,currency:'INR',receipt:c.bookingId,partial_payment:false});orderMatches(c,o);const b=await w.bindMixedOrder(token,{bookingId:c.bookingId,orderId:o.id});return checkoutShape(token,b,await provider.fetchOrder(o.id));}if(c.state!=='order_ready'||!c.orderId)fail('Order creation uncertain; existing order ID required for recovery');return checkoutShape(token,c,await provider.fetchOrder(c.orderId));}
 // Only exact fetched order evidence can bind an order after a lost POST response.
 async function recoverOrder(token,raw){guard();exact(raw,['bookingId','orderId']);if(!booking(raw.bookingId)||!valid(raw.orderId,'order'))fail('Invalid recovery fields');const b=await w.bindMixedOrder(token,raw);if(b.state==='paid')return {bookingId:b.bookingId,state:'paid'};return checkoutShape(token,b,await provider.fetchOrder(raw.orderId));}
 async function verifyCallback(token,raw){guard();exact(raw,['bookingId','orderId','paymentId','signature']);if(!booking(raw.bookingId)||!valid(raw.orderId,'order')||!valid(raw.paymentId,'pay')||typeof raw.signature!=='string'||!/^[0-9a-f]{64}$/i.test(raw.signature))fail('Invalid checkout callback');const b=await w.recoverMixed(token,{bookingId:raw.bookingId});if(b.channel!=='online'||b.orderId!==raw.orderId)fail('Callback order mismatch');const h=crypto.createHmac('sha256',secret).update(b.orderId+'|'+raw.paymentId).digest();if(!crypto.timingSafeEqual(h,Buffer.from(raw.signature,'hex')))fail('Invalid checkout signature');return w.verifyMixedCapture(token,{bookingId:b.bookingId,paymentId:raw.paymentId});}
 // Callback-free recovery: trust the fetched order and exactly one captured payment,
 // then independently re-fetch both through the transactional candidate.
 async function recoverCapture(token,raw){guard();validate(raw);const b=await w.recoverMixed(token,raw);if(b.channel!=='online'||!b.orderId||!['paid','order_ready'].includes(b.state))fail('Bound online order required');if(b.state==='paid')return b;const o=await provider.fetchOrder(b.orderId);orderMatches(b,o);if(o.id!==b.orderId)fail('Order identity mismatch');if(o.status!=='paid')return b;const list=await request('GET','/orders/'+b.orderId+'/payments');if(!Array.isArray(list?.items)||list.items.length>=100||list.count!==list.items.length)fail('Payment history requires review');const captured=list.items.filter(p=>p?.status==='captured');if(captured.length!==1||!valid(captured[0].id,'pay'))fail('Capture history requires review');return w.verifyMixedCapture(token,{bookingId:b.bookingId,paymentId:captured[0].id});}
 const refundGuard=()=>{guard();if(env.BUSYATRA_PRODUCTION_SEGMENT_REFUND_CANDIDATE!=='true')fail('Refund candidate disabled');};
 async function quoteRefund(token,raw){refundGuard();return w.quoteMixedRefund(token,raw);}
 async function requestRefund(token,raw){refundGuard();return w.requestMixedRefund(token,raw);}
 async function submitRefund(token,raw){refundGuard();validate(raw);const c=await w.claimMixedRefund(token,raw);if(!c.claimed){if(c.state==='refund_creating')fail('Refund outcome uncertain; recover existing refund ID');return w.recoverMixed(token,raw);}
  const p=await provider.fetchPayment(c.paymentId);if(p?.id!==c.paymentId||p.entity!=='payment'||p.order_id!==c.orderId||p.amount!==c.farePaise||p.currency!=='INR'||p.status!=='captured'||p.captured!==true||p.amount_refunded!==0||p.refund_status!==null)fail('Refund payment requires manual review');
  refundGuard();const r=await request('POST','/payments/'+pathId(c.paymentId,'pay')+'/refund',{amount:c.refundPaise,speed:'normal',receipt:c.bookingId});if(!valid(r?.id,'rfnd'))fail('Refund outcome uncertain; recover existing refund ID');return w.syncMixedRefund(token,{bookingId:c.bookingId,refundId:r.id});}
 async function syncRefund(token,raw){refundGuard();return w.syncMixedRefund(token,raw);}
 // Signature must be computed over the original bytes, before parsing. Event payload
 // is only a lookup hint; fetched provider evidence drives every state mutation.
 function parseWebhook(raw,signature){webhookGuard();if(!Buffer.isBuffer(raw)||raw.length===0||raw.length>102400||typeof signature!=='string'||!/^[0-9a-f]{64}$/i.test(signature))fail('Invalid webhook envelope');
  const h=crypto.createHmac('sha256',webhookSecret).update(raw).digest();if(!crypto.timingSafeEqual(h,Buffer.from(signature,'hex')))fail('Invalid webhook signature');
  let e;try{e=JSON.parse(raw.toString('utf8'));}catch{fail('Invalid webhook JSON');}
  if(e?.entity!=='event'||e.account_id!==accountId||typeof e.event!=='string')fail('Webhook account or event mismatch');
  if(e.event==='payment.captured'){const p=e.payload?.payment?.entity;if(p?.entity!=='payment'||!valid(p.id,'pay')||!valid(p.order_id,'order'))fail('Invalid payment event');return {kind:'capture',accountId,paymentId:p.id,orderId:p.order_id};}
  if(['refund.created','refund.processed','refund.failed'].includes(e.event)){refundGuard();const r=e.payload?.refund?.entity;if(r?.entity!=='refund'||!valid(r.id,'rfnd')||!valid(r.payment_id,'pay'))fail('Invalid refund event');return {kind:'refund',accountId,paymentId:r.payment_id,refundId:r.id};}
  return null;
 }
 async function reconcileWebhook(raw,signature){const e=parseWebhook(raw,signature);if(!e)return {state:'ignored',replayed:false};const reconcile=()=>w.reconcileMixedEvent(webhookCapability,e);return options.webhookJournal?options.webhookJournal(raw,e,reconcile):reconcile();}
 return Object.freeze({writer:w,reserveOnline,checkout,recoverOrder,verifyCallback,recoverCapture,quoteRefund,requestRefund,submitRefund,syncRefund,reconcileWebhook});
}
module.exports={create};
