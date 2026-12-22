'use strict';
// Private LOCAL rehearsal capability; never a live ticket or public HTTP route.
const {createHmac,timingSafeEqual}=require('node:crypto');
const fail=()=>{throw Error('Prepared test ticket unavailable');};
const validId=x=>typeof x==='string'&&/^(SP|SEG)_[a-f0-9]{32}$/.test(x);
function build({allow,readTicket,tripKey,now,secret}){
 if(!Buffer.isBuffer(secret)||secret.length!==32||typeof tripKey!=='string')fail();
 const key=Buffer.from(secret),watermark='DEMO - NOT VALID FOR TRAVEL';
 const sign=(bid,exp)=>createHmac('sha256',key).update(JSON.stringify(['bus-yatra:prepared-local-ticket:v1',tripKey,bid,exp])).digest('hex');
 const clock=()=>{allow();if(process.env.BUSYATRA_PREPARED_TICKET_QR!=='true')fail();const ms=now();if(!Number.isSafeInteger(ms)||ms<0)fail();return ms;};
 const safe=(d,bid)=>{if(d?.bookingId!==bid||d.state!=='paid'||d.syntheticOnly!==true||d.validForTravel!==false||!Array.isArray(d.seatIds)||!d.seatIds.length)fail();return {bookingId:bid,from:d.from,to:d.to,boardingDate:d.boardingDate,boardingTime:d.boardingTime,dropoffDate:d.dropoffDate,dropoffTime:d.dropoffTime,seatIds:[...d.seatIds],state:'paid',syntheticOnly:true,validForTravel:false,watermark};};
 return Object.freeze({issue:async(uid,bid)=>{const ms=clock();if(typeof uid!=='string'||!uid||!validId(bid))fail();const d=await readTicket(bid,uid),pub=safe(d,bid),exp=ms+15*60*1000;clock();return {...pub,farePaise:d.farePaise,contact:d.contact,passengers:d.passengers,verificationToken:`BTQ1.${bid}.${exp}.${sign(bid,exp)}`};},verify:async(token)=>{const ms=clock();if(typeof token!=='string'||token.length>160)fail();const m=/^BTQ1\.((?:SP|SEG)_[a-f0-9]{32})\.([0-9]{13})\.([a-f0-9]{64})$/.exec(token);if(!m)fail();const [,bid,ts,sig]=m,exp=Number(ts);if(exp<=ms||exp>ms+15*60*1000||!timingSafeEqual(Buffer.from(sig,'hex'),Buffer.from(sign(bid,exp),'hex')))fail();const d=await readTicket(bid,null);if(clock()>=exp)fail();return safe(d,bid);}});
}
module.exports={build};
