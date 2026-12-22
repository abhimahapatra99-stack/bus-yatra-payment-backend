'use strict';
// Production legacy ticket URL boundary. Does not enable segment tickets.
const officialOrigin='https://bus-yatra-payment-backend-1.onrender.com';
const validId=v=>typeof v==='string'&&v.length>=3&&v.length<=80&&!/[^A-Za-z0-9_-]/.test(v)&&!(/^(?:SP_|SEG_)/.test(v));
const validToken=v=>typeof v==='string'&&v.length===64&&!/[^a-f0-9]/.test(v);
function configuredOrigin(raw){return raw===undefined||raw===''||raw===officialOrigin||raw===officialOrigin+'/'?officialOrigin:null;}
function verificationUrl(origin,id,token){if(origin!==officialOrigin||!validId(id)||!validToken(token))throw Error('Invalid ticket verification URL configuration or reference');return `${origin}/ticket-verify?id=${id}&token=${token}`;}
function parseQuery(q){if(!q||typeof q!=='object'||Array.isArray(q)||Object.keys(q).sort().join(',')!=='id,token'||!validId(q.id)||!validToken(q.token))return null;return {id:q.id,token:q.token};}
module.exports={officialOrigin,configuredOrigin,validId,validToken,verificationUrl,parseQuery};
