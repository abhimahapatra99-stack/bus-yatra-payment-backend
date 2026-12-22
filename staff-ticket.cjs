'use strict';
// Read-only ticket evidence. Staff must own the sale and retain current access.
const agent = require('./agent-original.cjs');
const {assertLegacyWritable} = require('./inventory-mode.cjs');
const {ticketIsValid} = require('./ticket-eligibility.cjs');
const boarding = require('./original-boarding.cjs');
const fail = () => { throw Error('Staff ticket unavailable'); };
const isId = x => typeof x === 'string' && /^(SC|SA|SO|PB)_[a-f0-9]{32}$/.test(x);
async function staffTicket(db, user, bid, opts = {}) {
  if (!opts.ticketEnabled?.() || !opts.enabled?.() || !isId(bid) || !require('./auth-policy.cjs').passwordOrAuthorizedPhone(user)) fail();
  const uid = agent.id(user.uid);
  if (bid.startsWith('PB_')) {
    const b = await boarding.service(db, {...opts, enabled:opts.boardingEnabled, counterEnabled:opts.enabled}).paidTicket(uid,{bookingId:bid});
    if (!ticketIsValid(b,bid)) fail();
    return b;
  }
  return db.runTransaction(async tx => {
    const read = async p => { const s=await tx.get(db.doc(p)); return s.exists?s.data():null; };
    const b=await read('bookings/'+bid);
    if (!ticketIsValid(b,bid) || b.bookingId!==bid || b.counterActorUid!==uid || b.userId!=='' || b.serverCounterVersion!==1 || b.bookingType!=='counter' || b.paymentMethod!=='Cash' || b.razorpayOrderId || b.razorpayPaymentId || !Number.isSafeInteger(b.total*100) || b.total<=0 || !/^[a-f0-9]{64}$/.test(b.counterRequestHash||'')) fail();
    const p=await read('users/'+uid), m=await read('partner_access/'+uid);
    const ledger=await read(agent.ledgerPath(bid)), reversal=await read(agent.reversalPath(bid));
    if (reversal || await read('counter_closed_requests/'+bid)) fail();
    if (bid.startsWith('SA_')) {
      if (!opts.agentEnabled?.() || b.bookingChannel!=='agent_counter') fail();
      const scope=await agent.context(read,uid,b.busId);
      if(scope.ownerId!==b.ownerId) fail();
      agent.verify(b,ledger);
    } else if(bid.startsWith('SO_')) {if(!opts.ownerEnabled?.())fail();const scope=await agent.ownerContext(read,uid,b.busId);if(scope.ownerId!==b.ownerId)fail();await agent.ownerEvidence(read,b,ledger);} else if(p?.role!=='admin'||m||ledger||['agent_counter','owner_counter'].includes(b.bookingChannel)) fail();
    if(typeof b.isReturnTrip!=='boolean'||!/^\d{4}-\d{2}-\d{2}$/.test(b.journeyDateString||'')||b.journeyKey!==agent.id(b.busId)+'_'+b.journeyDateString+(b.isReturnTrip?'_return':'')) fail();
    const base='journeys/'+b.journeyKey;
    assertLegacyWritable(await read(base));
    if(!Array.isArray(b.selectedSeats)||b.selectedSeats.length<1||b.selectedSeats.length>10||!Array.isArray(b.protectedSeatIds)||b.protectedSeatIds.length>10||new Set([...b.selectedSeats,...b.protectedSeatIds]).size!==b.selectedSeats.length+b.protectedSeatIds.length) fail();
    for(const [list,status,field] of [[b.selectedSeats,'booked','bookingId'],[b.protectedSeatIds,'femaleOnly','protectedByBookingId']]) for(const s of list) {
      const c=await read(base+'/seats/'+agent.id(s)), p=await read(base+'/seat_status/'+s);
      if(c?.[field]!==bid||c.seatId!==s||p?.seatId!==s||c.status!==status||p.status!==status||c.serverCounterVersion!==1||p.serverCounterVersion!==1||c.holdBookingId||c.holdExpiresAt||p.holdExpiresAt) fail();
    }
    return b;
  });
}
module.exports={staffTicket};
