'use strict';
// Authenticated, read-only super-admin lookup. Never opens the segment release gate.
const route='/v2/segment/admin/settlement-allocation';
const validId=v=>typeof v==='string'&&/^SEG_[a-f0-9]{32}$/.test(v);
const fields=['retainedPaise','platformPaise','agentPaise','ownerPaise'];
const amount=v=>Number.isSafeInteger(v)&&v>=0;
function project(v,id){
 if(!v||v.bookingId!==id||v.settlementStatus!=='not_reconciled'||v.payoutAllowed!==false||v.payablePaise!==null||!['online','boarding'].includes(v.channel))throw Error('Invalid allocation');
 const status=v.allocationStatus;
 if(status==='refund_unresolved'){if(!fields.every(k=>v[k]===null))throw Error('Unresolved allocation');}
 else if(status==='unpaid'){if(!fields.every(k=>v[k]===0))throw Error('Unpaid allocation');}
 else if(status==='snapshot_allocation_only'){if(!fields.every(k=>amount(v[k]))||BigInt(v.platformPaise)+BigInt(v.agentPaise)+BigInt(v.ownerPaise)!==BigInt(v.retainedPaise))throw Error('Invalid split');}
 else throw Error('Invalid status');
 const out={bookingId:id,channel:v.channel,allocationStatus:status,settlementStatus:'not_reconciled',payoutAllowed:false,payablePaise:null};
 for(const k of fields)out[k]=v[k];
 return out;
}
function register(app,{releaseReady=()=>false,authMiddleware,services}){
 const unavailable=res=>res.status(503).json({success:false,code:'SEGMENT_NOT_RELEASED'});
 const ready=()=>{try{return releaseReady()===true;}catch{return false;}};
 app.post(route,(req,res,next)=>{res.setHeader('Cache-Control','no-store');return ready()?next():unavailable(res);},authMiddleware,async(req,res)=>{
  if(!ready())return unavailable(res);
  const t=req.firebaseUser;
  if(t?.firebase?.sign_in_provider!=='password'||typeof t.uid!=='string'||!t.uid)return res.status(403).json({success:false});
  const b=req.body;
  if(!req.is('application/json')||!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).join(',')!=='bookingId'||!validId(b.bookingId)||Object.keys(req.query??{}).length)return res.status(400).json({success:false});
  try{const result=await services().writer.settlementAllocation(t,b);return res.json({success:true,...project(result,b.bookingId)});}catch{return res.status(409).json({success:false,code:'ALLOCATION_REVIEW_REQUIRED'});}
 });
}
module.exports={register,project,route};
