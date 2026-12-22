'use strict';
function ticketIsValid(booking, bookingId = '') {
  return !!booking && booking.syntheticOnly !== true && booking.demoOnly !== true && booking.migrationDemoOnly !== true &&
    booking.segmentPaymentVersion == null && booking.segmentWriterVersion == null &&
    !/^(?:SP_|SEG_)/.test(String(bookingId || booking.bookingId || '')) &&
    !/^migration_demo_/.test(String(booking.busId || '')) &&
    String(booking.status || '').toLowerCase() === 'confirmed' &&
    String(booking.paymentStatus || '').toLowerCase() === 'paid';
}
module.exports = {ticketIsValid};
