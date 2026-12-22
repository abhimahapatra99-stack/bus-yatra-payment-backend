'use strict';
// Browser-friendly projection of already verified evidence. Never authorize a booking here.
const escape=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function projection(v){
 if(v?.valid!==true||v.status!=='confirmed'||v.paymentStatus!=='paid'||typeof v.bookingId!=='string'||!/^SEG_[a-f0-9]{32}$/.test(v.bookingId)||!Array.isArray(v.seatIds)||!v.seatIds.length||!v.seatIds.every(s=>typeof s==='string'&&s.length>0))throw Error('Invalid ticket evidence');
 return {valid:true,bookingId:v.bookingId,status:v.status,paymentStatus:v.paymentStatus,from:String(v.from??''),to:String(v.to??''),boardingDate:String(v.boardingDate??''),seatIds:[...v.seatIds]};
}
function page(v){
 const rows=v?[['Booking ID',v.bookingId],['Route',`${v.from} to ${v.to}`],['Boarding date',v.boardingDate],['Seats',v.seatIds.join(', ')],['Booking','CONFIRMED'],['Payment','PAID']]:[];
 return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Bus Yatra Ticket Verification</title><style>body{margin:0;background:#fff3f3;color:#202020;font:16px Arial,sans-serif;padding:20px}main{max-width:520px;margin:20px auto;padding:24px;background:white;border-radius:16px}header{background:#b91c1c;color:white;font-weight:bold;font-size:24px;padding:16px;border-radius:10px}h1{font-size:23px;color:${v?'#15803d':'#b91c1c'}}dl{display:grid;grid-template-columns:minmax(95px,1fr) 2fr;gap:12px}dt{color:#555}dd{margin:0;overflow-wrap:anywhere;font-weight:bold}p{line-height:1.5}</style></head><body><main><header>BUS YATRA</header><h1>${v?'VALID TICKET':'TICKET NOT VERIFIED'}</h1><p>${v?'Confirmed booking and paid payment verified. Compare details with the passenger ticket.':'This ticket could not be verified. Contact Bus Yatra staff before boarding.'}</p>${v?'<dl>'+rows.map(([k,x])=>`<dt>${escape(k)}</dt><dd>${escape(x)}</dd>`).join('')+'</dl>':''}</main></body></html>`;
}
function handler({ready,services,unavailable}){return async(req,res)=>{
 for(const [k,v] of Object.entries({'Cache-Control':'no-store, max-age=0','X-Robots-Tag':'noindex, nofollow','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",'Vary':'Accept'}))res.setHeader(k,v);
 if(!ready())return unavailable(res);
 const html=typeof req.accepts==='function'&&req.accepts(['json','html'])==='html';
 let v;try{v=projection(await services().tickets.verify(req.query));if(!ready())return unavailable(res);}catch{return html?res.status(409).type('html').send(page(null)):res.status(409).json({success:false,valid:false});}
 return html?res.type('html').send(page(v)):res.json({success:true,...v});
};}
module.exports={handler,projection};
