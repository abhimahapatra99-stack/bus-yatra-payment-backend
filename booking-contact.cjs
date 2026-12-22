'use strict';
// Contact is a booking snapshot, not an authentication identifier.
function bookingContact(body) {
  const mobile = typeof body?.mobile === 'string' ? body.mobile.trim() : '';
  const email = typeof body?.email === 'string' ? body.email.trim() : '';
  if (!/^[0-9]{10}$/.test(mobile) || email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || /[\x00-\x1f\x7f]/.test(email)) return null;
  return {mobile, email};
}
// Preserve saved data for historical orders; never substitute auth/admin contact.
function storedContact(record) {
  return {mobile: typeof record?.mobile === 'string' ? record.mobile : '', email: typeof record?.email === 'string' ? record.email : ''};
}
module.exports = {bookingContact, storedContact};
