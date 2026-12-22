'use strict';
// Explicitly DEMO only. This token must never be accepted at the original live QR endpoint.
const crypto=require('node:crypto');
const {service}=require('./segment-original.cjs');
const bid=x=>typeof x==='string'&&/^SP_[a-f0-9]{32}$/.test(x);
const denied=()=>{throw Error('Rehearsal ticket unavailable');};
function register(app,{db,authMiddleware,enabled=()=>false,secret=()=>'',now,superAdminUids=()=>[]}){
 const ready=()=>{const key=secret();if(!enabled()||db?.projectId!=='demo-busyatra-m34'||process.env.GCLOUD_PROJECT!=='demo-busyatra-m34'||process.env.FIRESTORE_EMULATOR_HOST!=='127.0.0.1:18789'||process.env.FIREBASE_AUTH_EMULATOR_HOST!=='127.0.0.1:19099'||typeof key!=='string'||key.length<32)denied();return key;};
 const token=(key,id)=>crypto.createHmac('sha256',key).update('bus-yatra:segment-rehearsal:v1:'+id).digest('hex');
 const valid=(key,id,t)=>typeof t==='string'&&/^[a-f0-9]{64}$/.test(t)&&crypto.timingSafeEqual(Buffer.from(t,'hex'),Buffer.from(token(key,id),'hex'));
 const safe=(res)=>res.set('Cache-Control','no-store').set('Referrer-Policy','no-referrer');
 const error=(res)=>safe(res).status(404).json({success:false,syntheticOnly:true,validForTravel:false,message:'Rehearsal ticket unavailable'});
 const payment=()=>service(db,{now,superAdminUids}).payment;
 app.post('/segment-rehearsal/ticket-package',authMiddleware,async(req,res)=>{try{const key=ready(),b=req.body,t=req.firebaseUser;if(!b||Object.keys(b).length!==1||!bid(b.bookingId)||t?.firebase?.sign_in_provider!=='password'||typeof t.uid!=='string')denied();const data=await payment().rehearsalTicket(b.bookingId,t.uid);return safe(res).json({success:true,syntheticOnly:true,validForTravel:false,ticket:{...data,watermark:'DEMO - NOT VALID FOR TRAVEL',verificationPath:'/segment-rehearsal/ticket-verify?id='+b.bookingId+'&token='+token(key,b.bookingId)}});}catch(_){return error(res);}});
 app.get('/segment-rehearsal/ticket-verify',async(req,res)=>{try{const key=ready(),q=req.query;if(!q||Object.keys(q).length!==2||!bid(q.id)||!valid(key,q.id,q.token))denied();const data=await payment().rehearsalTicket(q.id);return safe(res).json({success:true,verifiedDemo:true,...data,watermark:'DEMO - NOT VALID FOR TRAVEL'});}catch(_){return error(res);}});
}
module.exports={register};
