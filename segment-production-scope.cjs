'use strict';
// Server-owned approval list only. Existing single-journey callback remains compatible.
// Keep outstanding journeys approved until their lifecycle is fully settled.
const validKey=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(v);
function approvedKeys(read){
 if(typeof read!=='function')throw Error('Journey approval missing');
 const raw=read(),keys=Array.isArray(raw)?[...raw]:[raw];
 if(!keys.length||keys.length>1000||!keys.every(validKey)||new Set(keys).size!==keys.length)throw Error('Journey approval missing or invalid');
 return new Set(keys);
}
function assertApproved(read,key){if(!validKey(key)||!approvedKeys(read).has(key))throw Error('Production candidate disabled or scope mismatch');}
module.exports={approvedKeys,assertApproved};
