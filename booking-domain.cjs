'use strict';
const segmentId=v=>typeof v==='string'&&/^(SP_|SEG_)/.test(v);
const reservedId=v=>typeof v==='string'&&/^(SP_|SEG_|SC_|SA_|SO_|PB_)/.test(v);
function isFixtureBus(id,bus){return (typeof id==='string'&&/^(migration_demo_|local_cutover_fixture(?:_|$))/.test(id))||bus?.migrationDemoOnly===true||bus?.syntheticOnly===true||bus?.demoOnly===true;}
function customerOrderIdAllowed(id){return typeof id==='string'&&/^[A-Za-z0-9_-]{1,40}$/.test(id)&&!reservedId(id);}
function legacyBookingAllowed(b,id){return !!b&&!segmentId(id)&&!segmentId(b.bookingId)&&!isFixtureBus(b.busId,b)&&b.segmentWriterVersion==null&&b.segmentPaymentVersion==null;}
function legacyPaymentRecordAllowed(b){return legacyBookingAllowed(b,b?.bookingId)&&typeof b.bookingId==='string'&&b.bookingId.length>0&&!reservedId(b.bookingId);}
function stamp(v){return typeof v?.toMillis==='function'?v.toMillis():NaN;}
function ownsTemporaryHold(seat,ctx){return !!seat&&!!ctx&&typeof ctx.userId==='string'&&ctx.userId.length>0&&seat.holdBookingId===ctx.bookingId&&seat.holdUserId===ctx.userId&&Number.isFinite(stamp(ctx.holdExpiresAt))&&stamp(seat.holdExpiresAt)===stamp(ctx.holdExpiresAt)&&['pendingpayment','femaleonly'].includes(String(seat.status||'').toLowerCase());}
module.exports={isFixtureBus,customerOrderIdAllowed,legacyBookingAllowed,legacyPaymentRecordAllowed,ownsTemporaryHold};
