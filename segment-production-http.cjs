'use strict';
// Versioned HTTP boundary for the production-format candidate. The original
// index wires this with a hard closed release gate, not an environment toggle.
// Do not open until cutover, lifecycle reads, reconciliation and rules are ready.
const prefix='/v2/segment';
const {segmentPhonePath}=require('./auth-policy.cjs');
const routes=[];
function add(path,target,method,...args){routes.push(Object.freeze({path:prefix+path,target,method,args:Object.freeze(args)}));}
for(const mode of ['admin','owner','agent']){
 for(const [path,method] of [['quote','quote'],['cash','book'],['cash-recovery','recover']])add('/'+mode+'/'+path,'writer',method,mode);
 add('/'+mode+'/boarding','writer','reserveMixed',mode,'boarding');
 add('/'+mode+'/online','gateway','reserveOnline',mode);
}
add('/customer/online','gateway','reserveOnline','customer');
// New boarding reservations are restricted to counter staff.
for(const [path,method] of [['admin/cash-cancel','cancel'],['status','recoverMixed'],['conductor/collect','collectMixedBoarding'],['boarding-cancel','cancelMixedBoarding'],['online-close','closeUnstartedOnline']])add('/'+path,'writer',method);
for(const [path,method] of [['checkout','checkout'],['order-recovery','recoverOrder'],['verify','verifyCallback'],['capture-recovery','recoverCapture'],['refund-quote','quoteRefund'],['refund-request','requestRefund'],['refund-submit','submitRefund'],['refund-sync','syncRefund']])add('/'+path,'gateway',method);
Object.freeze(routes);
const validToken=t=>typeof t?.uid==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(t.uid)&&t.firebase?.sign_in_provider==='password';
const allowed=['bookingId','state','channel','farePaise','seatIds','route','orderId','refundPaise','refundPercentage','refundId','replayed','syntheticOnly','total','recoveryState','policyVersion','quoteOnly','key','order_id','amount','currency'];
const routeFields=['ok','busId','from','to','boardingDate','serviceDate','dropoffDate','isReturnTrip','boardingTime','dropoffTime','boardingAt','dropoffAt','journeyKey','dayOffset','start','end','stopCount'];
function project(out){if(!out||typeof out!=='object'||Array.isArray(out)||out.syntheticOnly===true)throw Error('Invalid response');const result={};for(const k of allowed){if(!Object.hasOwn(out,k))continue;const v=out[k];if(k==='route'){if(!v||typeof v!=='object'||Array.isArray(v))throw Error('Invalid route');result.route={};for(const f of routeFields)if(Object.hasOwn(v,f)){const a=v[f];if(a!==null&&!['number','string','boolean'].includes(typeof a))throw Error('Invalid route field');result.route[f]=a;}}else if(k==='seatIds'){if(!Array.isArray(v)||v.some(s=>typeof s!=='string'))throw Error('Invalid seats');result[k]=v;}else{if(v!==null&&!['number','string','boolean'].includes(typeof v))throw Error('Invalid response field');result[k]=v;}}return result;}
function register(app,{authMiddleware,releaseReady=()=>false,services=()=>null}={}){
 if(typeof authMiddleware!=='function'||typeof releaseReady!=='function'||typeof services!=='function')throw Error('Missing HTTP boundary configuration');
 const unavailable=res=>res.status(503).json({success:false,code:'SEGMENT_NOT_RELEASED',message:'Segment booking is not available.'});
 const ready=()=>{try{return releaseReady()===true;}catch{return false;}};
 for(const r of routes){app.post(r.path,(req,res,next)=>{res.setHeader('Cache-Control','no-store');if(!ready())return unavailable(res);return next();},authMiddleware,async(req,res)=>{
  if(!ready())return unavailable(res);
  if(!validToken(req.firebaseUser)&&!segmentPhonePath(req.firebaseUser,r.path))return res.status(403).json({success:false,code:'PASSWORD_LOGIN_REQUIRED',message:'Password login required.'});
  if(!req.is('application/json')||!req.body||typeof req.body!=='object'||Array.isArray(req.body)||Object.keys(req.query??{}).length)return res.status(400).json({success:false,code:'INVALID_REQUEST',message:'JSON object required without query parameters.'});
  try{const s=services()?.[r.target];if(!s||typeof s[r.method]!=='function')return unavailable(res);const out=await s[r.method](req.firebaseUser,req.body,...r.args);return res.json({success:true,...project(out)});}catch{return res.status(409).json({success:false,code:'SEGMENT_REVIEW_REQUIRED',message:'Request denied or result uncertain. Recover the same booking or contact support; do not repeat a payment.'});}
 });}
}
module.exports={register,routes};
