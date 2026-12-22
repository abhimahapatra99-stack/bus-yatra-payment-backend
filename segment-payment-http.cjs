'use strict';
// Emulator-only bridge. Proof records are writable only by the isolated test harness.
// No client-supplied capture evidence, no simulated checkout button and no live gateway calls.
const {service}=require('./segment-original.cjs');
const {isDeepStrictEqual:eq}=require('node:util');
const prefix='/segment-rehearsal/payment-', root='partner_private/control/segment_gateway_fixture/';
function guard(db){if(db?.projectId!=='demo-busyatra-m34'||process.env.GCLOUD_PROJECT!=='demo-busyatra-m34'||process.env.FIRESTORE_EMULATOR_HOST!=='127.0.0.1:18789'||process.env.FIREBASE_AUTH_EMULATOR_HOST!=='127.0.0.1:19099')throw Error('Dedicated demo emulators required');}
function fixtureGateway(db){guard(db);const get=async(kind,id)=>{guard(db);if(typeof id!=='string'||!/^demo_(?:order_SP_[a-f0-9]{32}|payment_[A-Za-z0-9_-]{1,70})$/.test(id))throw Error('Invalid demo gateway ID');return (await db.doc(root+kind+'_'+id).get()).data()?.proof??null;};return {order:id=>get('order',id),refund:id=>get('refund',id)};}
const shape=(x,fields)=>{if(!x||Array.isArray(x)||!eq(Object.keys(x).sort(),[...fields].sort()))throw Error('Invalid fields');};
const bid=x=>{if(typeof x!=='string'||!/^SP_[a-f0-9]{32}$/.test(x))throw Error('Invalid payment reference');return x;};
function register(app,{db,authMiddleware,enabled=()=>false,superAdminUids=()=>[],now,gatewayEnabled=()=>false,testGatewayEnabled=()=>false}){
 const handle=action=>async(req,res)=>{try{
  if(!enabled())return res.status(503).json({success:false,message:'Segment payment rehearsal disabled'});
  guard(db);const t=req.firebaseUser;if(t?.firebase?.sign_in_provider!=='password'||typeof t.uid!=='string')return res.status(403).json({success:false,message:'Password login required in rehearsal'});
  const testGateway=testGatewayEnabled()?require('./segment-razorpay-test.cjs').create(db):null;
  if(testGateway){require('./segment-razorpay-test.cjs').guard(db);if(gatewayEnabled())throw Error('Gateway mode conflict');}
  const gateway=testGateway|| (gatewayEnabled()?fixtureGateway(db):null),p=service(db,{now,superAdminUids,gateway}).payment,b=req.body;let out;
  if(action==='options'){shape(b,['busId']);out=await p.options(t.uid,b.busId);if(testGateway)out.testCheckoutAvailable=true;}
  else if(action==='checkout'){shape(b,['bookingId']);if(!testGateway)throw Error('Test checkout disabled');const reference=bid(b.bookingId);await p.recover(t.uid,reference);out={syntheticOnly:true,checkout:await testGateway.checkout(t.uid,reference)};}
  else if(action==='reserve'){shape(b,['mode','channel','request']);if(b.channel==='online'&&!gateway)throw Error('No gateway');if(!['online','boarding'].includes(b.channel)||!['customer','admin','agent','owner'].includes(b.mode))throw Error('Invalid channel');out=await p.reserve(t.uid,b.request,b.mode,b.channel);}
  else if(action==='recover'){if(b&&Object.hasOwn(b,'requestId')){shape(b,['requestId',...(Object.hasOwn(b,'closeUncommitted')?['closeUncommitted']:[])]);if(Object.hasOwn(b,'closeUncommitted')&&b.closeUncommitted!==true)throw Error('Invalid close');out=await p.recoverRequest(t.uid,b.requestId,b.closeUncommitted===true);}else{shape(b,['bookingId']);out=await p.recover(t.uid,bid(b.bookingId));}}
  else if(action==='refund-quote'){shape(b,['bookingId']);out=await p.refundQuote(t.uid,bid(b.bookingId));}
  else if(action==='action'){shape(b,['bookingId','action',...(b?.action==='refund_request'?['expectedRefundPaise']:[])]);if(!['capture','close','refund_request','refund_sync','cancel_due'].includes(b.action))throw Error('Invalid action');if(b.action==='refund_request'&&(!Number.isSafeInteger(b.expectedRefundPaise)||b.expectedRefundPaise<0))throw Error('Invalid refund quote');if(testGateway&&['capture','close','refund_sync'].includes(b.action))await p.recover(t.uid,bid(b.bookingId));out=await p.transition(t.uid,bid(b.bookingId),b.action,b.expectedRefundPaise);}
  else if(action==='collect'){shape(b,['bookingId','cashReceivedPaise']);if(!Number.isSafeInteger(b.cashReceivedPaise)||b.cashReceivedPaise<=0)throw Error('Invalid amount');out=await p.transition(t.uid,bid(b.bookingId),'collect',b.cashReceivedPaise);}
  else throw Error('Invalid action');
  return res.json({success:true,...out});
 }catch(_){return res.status(409).json({success:false,message:'Demo payment request denied or uncertain; recover same reference'});}};
 for(const a of ['options','reserve','recover','refund-quote','action','collect','checkout'])app.post(prefix+a,authMiddleware,handle(a));
}
module.exports={register,fixtureGateway,root,prefix};
