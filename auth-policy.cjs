'use strict';
// SMS login retired; stale flags cannot grant phone sessions.
const isPhone=t=>t?.firebase?.sign_in_provider==='phone';
const phoneAuthorized=()=>false;
const passwordOrAuthorizedPhone=t=>t?.firebase?.sign_in_provider==='password';
const verifiedPasswordOrAuthorizedPhone=t=>passwordOrAuthorizedPhone(t); // Compatibility export: verified ID token, not mailbox verification.
function roleFor(profile,membership,uid){
 if(!profile)return null;
 if(membership!=null)return profile.role==='customer'&&membership.uid===uid&&membership.active===true&&['owner','agent'].includes(membership.kind)?membership.kind:null;
 return ['customer','admin','conductor'].includes(profile.role)?profile.role:null;
}
const segmentPhoneToken=()=>false;
const segmentPhonePath=()=>false;
async function assertSegmentPhoneCustomer(){throw Error('Phone sign-in disabled');}
function phoneAllowed(){return false;}
async function checkPhoneSession(db,token){return !isPhone(token);}
module.exports={phoneAllowed,checkPhoneSession,segmentPhoneToken,segmentPhonePath,assertSegmentPhoneCustomer,phoneAuthorized,passwordOrAuthorizedPhone,verifiedPasswordOrAuthorizedPhone,roleFor};
