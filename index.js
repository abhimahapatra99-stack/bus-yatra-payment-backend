const express = require("express");
const cors = require("cors");
const Razorpay = require("razorpay");
const crypto = require("crypto");
const c13Matches = require('./c13-seat.cjs');
const fs = require("fs");
const { validateDirection: validateRouteTimingDraft, previewBoarding: previewDraftBoarding } = require("./route_timing_review");
const { overnightBookingEnabled, validLocalServiceDate, resolveApprovedBoarding, boardingAtIsClosed } = require("./overnight_booking_core");
const { evaluate: evaluateTimetableApproval, fingerprint: timetableFingerprint, approvalRecord, segmentConfiguration } = require("./timetable_approval_v2");

const { initializeApp, getApps, cert } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
require("dotenv").config();

const bookingDomain = require('./booking-domain.cjs');
const app = express();
const browserOriginPolicy = require("./http-origin-policy.cjs").create();
app.use(browserOriginPolicy.gate);
app.use(cors(browserOriginPolicy.corsOptions));

// The webhook needs the EXACT raw payload to verify Razorpay's signature.
// Register before express.json(). Set RAZORPAY_WEBHOOK_SECRET in Render and
// configure /razorpay-webhook in the Razorpay Dashboard separately.
app.post("/razorpay-webhook", express.raw({ type: "application/json", limit: "100kb" }), async (req, res) => {
  try {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!webhookSecret || !dependenciesReady()) {
      return res.status(503).json({ success: false, message: "Webhook is not configured." });
    }
    if (!Buffer.isBuffer(req.body)) {
      return res.status(400).json({ success: false, message: "Invalid webhook payload." });
    }
    const expected = crypto.createHmac("sha256", webhookSecret).update(req.body).digest("hex");
    const signature = req.headers["x-razorpay-signature"];
    if (!safeEqualHex(expected, signature)) {
      return res.status(400).json({ success: false, message: "Invalid webhook signature." });
    }
    const event = JSON.parse(req.body.toString("utf8"));
    if (!event || !["payment.captured", "order.paid"].includes(event.event)) {
      return res.json({ success: true, ignored: true });
    }
    const orderId = cleanString(
      event.event === "payment.captured"
        ? event.payload?.payment?.entity?.order_id
        : event.payload?.order?.entity?.id, 100
    );
    if (!orderId) return res.status(400).json({ success: false, message: "Missing order ID." });

    const snap = await db.collection("razorpay_orders").doc(orderId).get();
    // This Razorpay account may serve unrelated products. Only reconcile
    // orders created by Bus Yatra and owned by a known Firebase user.
    if (!snap.exists || !snap.data()?.userId) {
      return res.json({ success: true, ignored: true });
    }
    const ownedUserId = snap.data().userId;
    const internalReq = { firebaseUser: { uid: ownedUserId }, body: { orderId } };
    let outcomeStatus = 500;
    let outcome = null;
    const internalRes = {
      status(code) { outcomeStatus = code; return this; },
      json(body) { outcome = body; return this; },
    };
    await verifyCapturedPaymentAndBook(internalReq, internalRes, true);
    if (outcomeStatus === 200 && outcome?.bookingSaved === true) {
      return res.json({ success: true, bookingConfirmed: true });
    }
    if (outcomeStatus === 202 && outcome?.paymentReview === true && outcome.reviewPersisted === true) {
      // Review record was persisted; do not deliver a double booking.
      console.error("Webhook captured payment needs review:", orderId);
      return res.json({ success: true, paymentReview: true });
    }
    // Gateway may not yet show the captured payment; let Razorpay retry.
    return res.status(503).json({ success: false, message: "Payment reconciliation not complete." });
  } catch (error) {
    console.error("Razorpay webhook processing error:", error.message);
    return res.status(503).json({ success: false, message: "Webhook could not be processed." });
  }
});

function segmentRehearsalClock(){const raw=process.env.ORIGINAL_SEGMENT_REHEARSAL_NOW||'2099-01-01T00:00:00+05:30';if(!/^2099-/.test(raw)||!Number.isFinite(Date.parse(raw)))throw Error('Invalid demo clock');return Date.parse(raw);}
// Separate test webhook; legacy live webhook remains unchanged.
app.post('/segment-rehearsal/test-webhook', express.raw({type:'application/json',limit:'100kb'}), async (req,res)=>{
 try {
  if(process.env.ORIGINAL_SEGMENT_PAYMENT_REHEARSAL_ENABLED!=='true')return res.status(503).json({success:false});
  const adapter=require('./segment-razorpay-test.cjs');
  if(!Buffer.isBuffer(req.body)||!adapter.signature(process.env.SEGMENT_RAZORPAY_TEST_WEBHOOK_SECRET,req.body,req.headers['x-razorpay-signature']))return res.status(400).json({success:false});
  const gateway=adapter.create(db);
  const out=await gateway.webhook(req.body,req.headers['x-razorpay-signature'],(uid,bid)=>require('./segment-original.cjs').service(db,{gateway,now:segmentRehearsalClock,superAdminUids:()=>String(process.env.ORIGINAL_SUPER_ADMIN_UIDS||'').split(',').map(x=>x.trim()).filter(Boolean)}).payment.transition(uid,bid,'capture'));
  return res.json({success:true,...out});
 } catch (_) {return res.status(503).json({success:false});}
});
// Candidate raw-body route: the same hard-closed release gate protects this.
app.post('/v2/segment/webhook',(req,res,next)=>{res.setHeader('Cache-Control','no-store');if(!segmentReleaseReady())return res.status(503).json({success:false,code:'SEGMENT_NOT_RELEASED'});return next();},express.raw({type:'application/json',limit:'100kb'}),async(req,res)=>{try{if(!segmentReleaseReady())return res.status(503).json({success:false});const out=await segmentServices().gateway.reconcileWebhook(req.body,req.headers['x-razorpay-signature']);if(['unmatched','refund_review'].includes(out.state))return res.status(503).json({success:false});return res.json({success:true});}catch{return res.status(503).json({success:false});}});
app.use(express.json({ limit: "100kb" }));

const firebaseServiceAccountPath =
  process.env.FIREBASE_SERVICE_ACCOUNT_PATH ||
  "/etc/secrets/firebase-service-account.json";
let db = null;
let auth = null;
try {
  if (!fs.existsSync(firebaseServiceAccountPath)) throw new Error("Firebase service-account secret file not found.");
  const serviceAccount = JSON.parse(fs.readFileSync(firebaseServiceAccountPath, "utf8"));
  if (serviceAccount.type !== "service_account" || !serviceAccount.project_id || !serviceAccount.client_email || !serviceAccount.private_key) {
    throw new Error("Firebase service-account required fields are missing.");
  }
  const appInstance = getApps().length
    ? getApps()[0]
    : initializeApp({
        credential: cert({
          projectId: serviceAccount.project_id,
          clientEmail: serviceAccount.client_email,
          privateKey: serviceAccount.private_key.replace(/\\n/g, "\n"),
        }),
        projectId: serviceAccount.project_id,
      });
  db = getFirestore(appInstance);
  auth = getAuth(appInstance);
  console.log("Firebase Admin initialized successfully.");
} catch (error) {
  db = null;
  auth = null;
  console.error("Firebase initialization failed:", error.message);
}

let razorpay = null;
if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
  razorpay = new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET });
}

function dependenciesReady() { return Boolean(razorpay && db && auth); }
function safeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !/^[a-f0-9]{64}$/i.test(a) || !/^[a-f0-9]{64}$/i.test(b)) return false;
  const aa = Buffer.from(a, "hex"); const bb = Buffer.from(b, "hex");
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function cleanString(value, max = 200) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, max);
}
function parseDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00+05:30`);
  return Number.isNaN(date.getTime()) || !validLocalServiceDate(value) ? null : date;
}
function journeyKeyFor(busId, dateString, isReturnTrip) {
  return `${busId}_${dateString}${isReturnTrip ? "_return" : ""}`;
}
// Trip Schedule v1: one explicitly published trip per bus, service date, and direction.
// Existing services remain in legacy mode until the operator deliberately sets
// TRIP_SCHEDULE_ENFORCED=true on Render after publishing operating dates.
function tripScheduleEnforced() {
  return process.env.TRIP_SCHEDULE_ENFORCED === "true";
}
function isPublishedTrip(data) {
  return data && data.serviceStatus === "scheduled";
}
function serviceDateString(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = parseDate(value);
  if (!parsed) return null;
  // Calendar dates like 2026-02-31 must not silently roll over.
  const iso = new Date(parsed.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return iso === value ? value : null;
}
function isValidBusId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 150
    && !value.includes("/");
}

function publicSeatRef(journeyKey, seatId) {
  return db.collection("journeys").doc(journeyKey).collection("seat_status").doc(seatId);
}
function routeStopsFor(bus) {
  if (Array.isArray(bus.routeStops)) {
    const stops = bus.routeStops.map((s) => String(s).trim()).filter(Boolean);
    if (stops.length >= 2) return stops;
  }
  const from = cleanString(bus.from); const to = cleanString(bus.to);
  return from && to ? [from, to] : [];
}
function normalizeStop(s) { return String(s ?? "").trim().toLowerCase(); }

// BUS YATRA ROUTE-AND-BOARDING SAFETY (V2 preparation).
// These helpers must use the SAME bus stop order that routeFareFor uses.
// A fare alone never authorizes a requested Going/Return direction.
function canonicalRouteDirection(bus, from, to) {
  const stops = routeStopsFor(bus);
  const normalized = stops.map(normalizeStop);
  if (normalized.length < 2 || normalized.some((s) => !s) ||
      new Set(normalized).size !== normalized.length) return null;
  const fromIndex = normalized.indexOf(normalizeStop(from));
  const toIndex = normalized.indexOf(normalizeStop(to));
  if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return null;
  return {
    fromIndex, toIndex,
    isReturnTrip: fromIndex > toIndex,
    boardingStop: stops[fromIndex],
    droppingStop: stops[toIndex],
  };
}

// Calendar-day arithmetic only. Using UTC noon here avoids timezone/DST
// rollover when computing a SERVICE DATE from a NEXT-DAY boarding date.
// This helper is not yet connected to live bookings (draft timings only).
function boardingToServiceDate(boardingDate, dayOffset) {
  if (!serviceDateString(boardingDate) || !Number.isInteger(dayOffset) ||
      dayOffset < 0 || dayOffset > 2) return null;
  const utc = new Date(`${boardingDate}T12:00:00Z`);
  utc.setUTCDate(utc.getUTCDate() - dayOffset);
  return utc.toISOString().slice(0, 10);
}

// Validate draft rows without turning them on for customers. Admin must
// approve exact Going AND Return stop schedules before activation.
function previewDraftBoardingDate(bus, from, to, boardingDate) {
  const segment = canonicalRouteDirection(bus, from, to);
  if (!segment) return null;
  const draft = bus.routeTimingDraftV2;
  if (!draft || draft.schemaVersion !== 2 || draft.timezone !== "Asia/Kolkata") return null;
  const going = !segment.isReturnTrip;
  const expectedStops = routeStopsFor(bus);
  if (!going) expectedStops.reverse();
  const rows = going ? draft.going : draft.return;
  if (!Array.isArray(rows) || rows.length !== expectedStops.length ||
      rows.some((row, index) => !row ||
        normalizeStop(row.stop) !== normalizeStop(expectedStops[index]))) return null;
  const row = rows.find((r) => normalizeStop(r.stop) === normalizeStop(from));
  const offset = row?.departureDayOffset;
  if (!Number.isInteger(offset)) return null;
  const serviceDate = boardingToServiceDate(boardingDate, offset);
  if (!serviceDate) return null;
  return { ...segment, boardingDate, serviceDate, dayOffset: offset };
}
// END ROUTE-AND-BOARDING SAFETY.
function routeFareFor(bus, from, to, sleeper) {
  const stops = routeStopsFor(bus);
  const start = stops.findIndex((s) => normalizeStop(s) === normalizeStop(from));
  const end = stops.findIndex((s) => normalizeStop(s) === normalizeStop(to));
  if (start < 0 || end < 0 || start === end) return null;
  const rawDefault = sleeper ? (bus.sleeperPrice ?? bus.price) : (bus.seatPrice ?? bus.price);
  const defaultPrice = Number.isFinite(Number(rawDefault)) ? Math.trunc(Number(rawDefault)) : null;
  if (bus.sameFareForAllStops === true) return defaultPrice;
  const selectedMap = sleeper ? bus.sleeperRouteFares : bus.seatRouteFares;
  const rawFares = selectedMap && typeof selectedMap === "object" && Object.keys(selectedMap).length
    ? selectedMap : (sleeper ? null : bus.routeFares);
  const fares = {};
  if (rawFares && typeof rawFares === "object") {
    for (const [key, value] of Object.entries(rawFares)) {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) fares[key.toLowerCase()] = Math.trunc(n);
    }
  }
  const pairFare = (a, b) => fares[`${normalizeStop(a)}|${normalizeStop(b)}`] ?? fares[`${normalizeStop(b)}|${normalizeStop(a)}`] ?? null;
  if (!Object.keys(fares).length) {
    const wholeRoute = (start === 0 && end === stops.length - 1) || (start === stops.length - 1 && end === 0);
    return sleeper || wholeRoute ? defaultPrice : null;
  }
  const direct = pairFare(stops[start], stops[end]);
  if (direct !== null) return direct;
  let total = 0; const step = end > start ? 1 : -1;
  for (let i = start; i !== end; i += step) {
    const part = pairFare(stops[i], stops[i + step]);
    if (part === null) return sleeper ? defaultPrice : (stops.length === 2 ? defaultPrice : null);
    total += part;
  }
  return total;
}
function holdIsActive(data) {
  if (!data || !data.holdExpiresAt) return false;
  const expires = data.holdExpiresAt.toDate ? data.holdExpiresAt.toDate() : new Date(data.holdExpiresAt);
  return Number.isFinite(expires.getTime()) && expires.getTime() > Date.now();
}
function isExpiredTemporaryHold(data) {
  const status = String(data?.status || "").toLowerCase();
  return Boolean(data?.holdBookingId && ["pendingpayment", "femaleonly"].includes(status) && !holdIsActive(data));
}


function bookingClosed(bus, date, isReturnTrip = false) {
  if (bus.manualBookingClosed === true) return true;

  const timeValue = isReturnTrip
    ? bus.returnDepartureTime
    : bus.departureTime;

  let mins = null;

  // Outbound trip ke liye valid departureMinutes use karein.
  if (
    !isReturnTrip &&
    typeof bus.departureMinutes === "number" &&
    Number.isInteger(bus.departureMinutes) &&
    bus.departureMinutes >= 0 &&
    bus.departureMinutes < 1440
  ) {
    mins = bus.departureMinutes;
  }

  // Time string se minutes calculate karein.
  if (mins === null) {
    const match = /^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i.exec(
      String(timeValue ?? "").trim()
    );

    if (match) {
      let hour = Number(match[1]);
      const minute = Number(match[2]);
      const period = (match[3] || "").toUpperCase();

      if (period) {
        if (hour < 1 || hour > 12) return false;
        if (hour === 12) hour = 0;
        if (period === "PM") hour += 12;
      }

      if (
        hour >= 0 &&
        hour <= 23 &&
        minute >= 0 &&
        minute <= 59
      ) {
        mins = hour * 60 + minute;
      }
    }
  }

  // Time missing ya invalid hai to use midnight na samjhein.
  if (mins === null) return false;

  const departure = new Date(date.getTime() + mins * 60000);
  return Date.now() >= departure.getTime();
}


// New overnight orders store an immutable server-validated boarding timestamp.
// Legacy bookings retain their existing service-origin cutoff behavior.
function bookingClosedForPassenger(bus, journeyDate, isReturnTrip, boardingAt) {
  if (boardingAt) return boardingAtIsClosed(bus, boardingAt);
  return bookingClosed(bus, journeyDate, isReturnTrip);
}


// Cancellation refund policy (India local journey time): >24h = 90%, >6h to 24h = 50%, <=6h = 0%.
function cancellationDeparture(bus, booking, date) {
  const isReturn = booking.isReturnTrip === true;
  const direct = booking.boardingAt || booking.departureDateTime || booking.departureAt;
  if (direct && typeof direct.toDate === "function") return direct.toDate();
  if (direct) { const d = new Date(direct); if (Number.isFinite(d.getTime())) return d; }
  const timeValue = isReturn
    ? (bus?.returnDepartureTime || booking.returnDepartureTime)
    : (bus?.departureTime || booking.departureTime);
  let mins = null;
  if (!isReturn && Number.isInteger(bus?.departureMinutes) && bus.departureMinutes >= 0 && bus.departureMinutes < 1440) {
    mins = bus.departureMinutes;
  }
  if (mins === null) {
    const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i.exec(String(timeValue ?? "").trim());
    if (!m) return null;
    let h = Number(m[1]); const minute = Number(m[2]); const period = (m[3] || "").toUpperCase();
    if (period) { if (h < 1 || h > 12) return null; if (h === 12) h = 0; if (period === "PM") h += 12; }
    if (h > 23 || minute > 59) return null;
    mins = h * 60 + minute;
  }
  return new Date(date.getTime() + mins * 60000);
}
const fareV2=require('./fare-policy.cjs');
function cancellationRefundAmount(paidAmountPaise, departure, now = new Date()) {
  const hours = (departure.getTime() - now.getTime()) / 3600000;
  const percentage = hours > 24 ? 90 : (hours > 6 ? 50 : 0);
  return { percentage, amountPaise: Math.floor(paidAmountPaise * percentage / 100), hoursToDeparture: hours };
}


// Shared quote logic for the pre-cancellation screen and actual cancellation.
// The actual cancellation always recalculates this server-side.
function cancellationQuoteFor(booking, bus, journeyDate) {
  const paymentId = cleanString(booking.razorpayPaymentId || booking.paymentId, 100);
  const paidAmount = Number(booking.total ?? booking.amount ?? booking.fare ?? 0);
  const paidAmountPaise = Number.isFinite(paidAmount) && paidAmount > 0
    ? Math.round(paidAmount * 100) : 0;
  const method = String(booking.paymentMethod || "").trim().toLowerCase();
  const paid = String(booking.paymentStatus || "").trim().toLowerCase() === "paid";
  const onlinePaid = paid && (method === "razorpay" || Boolean(booking.razorpayOrderId));
  const departure = cancellationDeparture(bus, booking, journeyDate);

  let refundStatus = "not_applicable";
  let refundPercentage = 0;
  let refundAmountPaise = 0;
  if (onlinePaid) {
    if (!departure || paidAmountPaise <= 0) {
      // Never silently classify a paid Razorpay booking as non-refundable
      // merely because a field needed to automate the refund is missing.
      refundStatus = "needs_review";
    } else {
      const calc = cancellationRefundAmount(paidAmountPaise, departure);
      refundPercentage = calc.percentage;
      refundAmountPaise = calc.amountPaise;
      if (refundAmountPaise <= 0) refundStatus = "not_eligible";
      else refundStatus = paymentId ? "initiating" : "needs_review";
    }
  }
  return { paymentId, paidAmountPaise, onlinePaid, departure,
    refundStatus, refundPercentage, refundAmountPaise };
}

function cancellationStatusMessage(status) {
  switch (status) {
    case "successful": return "Razorpay marked the refund processed. The bank may take additional time to reflect the credit.";
    case "processing": return "Refund request accepted by Razorpay and is processing; the money is not yet confirmed credited.";
    case "initiating": return "Refund initiation is underway. Refresh the status shortly.";
    case "needs_review":
    case "pending_review":
    case "failed": return "Booking cancelled, but refund needs manual verification in Razorpay Dashboard. Contact support. Do not repeat the refund request.";
    case "not_eligible": return "Booking cancelled. The policy gives no refund within 6 hours of departure.";
    case "not_applicable": return "Booking cancelled. An automatic Razorpay refund is not applicable to this payment method.";
    default: return "Refund status is not yet confirmed; please check again or contact support.";
  }
}


async function requireFirebaseUser(req, res, next) {
  try {
    if (!auth) return res.status(503).json({ success: false, message: "Firebase authentication is not configured." });
    const header = req.headers.authorization || "";
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) return res.status(401).json({ success: false, message: "Please sign in again and retry." });
    req.firebaseUser = await auth.verifyIdToken(match[1], true);
    if (req.firebaseUser.firebase?.sign_in_provider === 'phone') return res.status(403).json({success:false,message:'Use email and password to sign in.'});
    return next();
  } catch (error) {
    return res.status(401).json({ success: false, message: "Your login session is invalid or expired. Please sign in again." });
  }
}

app.get("/", (_req, res) => res.json({ success: true, message: "Bus Yatra Payment Backend is running", firebaseConfigured: Boolean(db && auth), razorpayConfigured: Boolean(razorpay), ticketVerificationConfigured: ticketServiceReady(), tripScheduleEnforced: tripScheduleEnforced() }));

// ---------------------------------------------------------------------------
// BUS YATRA VERIFIED E-TICKET - read-only endpoints.
// QR tokens are signed server-side; no payment signature or phone is in the QR.
// Configure TICKET_VERIFY_SECRET (32+ strong random chars) in Render.
// ---------------------------------------------------------------------------
const TICKET_VERIFY_SECRET = process.env.TICKET_VERIFY_SECRET || "";
const ticketUrlPolicy = (() => {
  const policy = require("./ticket-url-policy.cjs");
  const project = db?.projectId;
  const env = process.env;
  const staging = "https://bus-yatra-payment-backend.onrender.com";
  const disabled = { ...policy, configuredOrigin: () => null };

  if (!project || project !== auth?.app?.options?.projectId)
    return disabled;

  if (project === "bus-yatra-3dc11")
    return policy;

  if (project !== "bus-yatra-staging" ||
      env.BUSYATRA_HOLD_PROJECT_ID !== project ||
      !env.RAZORPAY_KEY_ID?.startsWith("rzp_test_"))
    return disabled;

  return {
    ...policy,
    configuredOrigin: raw =>
      raw === staging ? staging : null,

    verificationUrl(origin, id, token) {
      if (origin !== staging ||
          !policy.validId(id) ||
          !policy.validToken(token))
        throw Error("Invalid staging ticket");

      return staging +
        "/ticket-verify?id=" + id +
        "&token=" + token;
    }
  };
})();
const TICKET_VERIFY_BASE = ticketUrlPolicy.configuredOrigin(process.env.TICKET_VERIFY_BASE_URL);
const ticketServiceReady = () => Boolean(db && auth && TICKET_VERIFY_BASE && TICKET_VERIFY_SECRET.length >= 32);
const ticketIdValid = ticketUrlPolicy.validId;
function signedTicketToken(bookingId) {
  return crypto.createHmac("sha256", TICKET_VERIFY_SECRET)
    .update(`bus-yatra-ticket-v1:${bookingId}`, "utf8")
    .digest("hex");
}
function htmlEscape(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function ticketDate(booking) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(booking.journeyDateString || ""))) {
    return booking.journeyDateString;
  }
  const date = booking.journeyDate?.toDate?.();
  if (!date) return "Date not available";
  return new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }).format(date);
}
// Bus Yatra | staging ticket details v1
const byTicketTools = (() => {
// seatId is a storage key. Coordinates, not the old numeric suffix, control the display.
function windowLabels(payload) {
 const {width,seats}=JSON.parse(payload);
 if(![3,4].includes(width)||!Array.isArray(seats)||!seats.length)throw Error('Missing seat layout');
 const rows=new Map(),labels=new Map(),used=new Set();
 for(const [id,deck,row,col] of seats){
   if(!['upper','lower'].includes(deck)||!Number.isInteger(row)||row<0||row>40||
     !Number.isInteger(col)||col<0||col>=width||!/^[-_A-Za-z0-9]+$/.test(id)||used.has(id))
     throw Error('Invalid seat coordinate');
   used.add(id);
   const key=deck+'/'+row;
   if(!rows.has(key))rows.set(key,{deck,row,cols:new Map()});
   const cols=rows.get(key).cols;
   if(cols.has(col))throw Error('Duplicate seat position');
   cols.set(col,id);
 }
 for(const {deck,row,cols} of rows.values()){
   const order=[...cols.keys()].sort((a,b)=>b-a);
   const prefix=deck==='upper'?'SL':'S';
   for(const [rank,pos] of order.entries()){
     // A single last berth (SL10) stays at the driver window, with empty slots left.
     const slot=width-1-rank;
     labels.set(cols.get(pos),[prefix+(row*width+rank+1),slot]);
   }
 }
 return JSON.stringify(Object.fromEntries(labels));
}
 const staging=()=>db?.projectId==='bus-yatra-staging' &&
   auth?.app?.options?.projectId===db.projectId && process.env.BUSYATRA_HOLD_PROJECT_ID===db.projectId &&
   process.env.RAZORPAY_KEY_ID?.startsWith('rzp_test_') && ticketServiceReady() &&
   TICKET_VERIFY_BASE==='https://bus-yatra-payment-backend.onrender.com';
 const privatePath='partner_private/control/';
 const key=x=>typeof x==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(x);
 const enabled=x=>x&&x.disabled!==true&&x.revoked!==true&&x.active!==false&&!x.revokedAt;
 const fail=code=>{throw Object.assign(Error('Ticket details unavailable'),{ticketCode:code})};
 const dto=d=>({registration:d?.registration||'',conductorPhone:d?.conductorPhone||'',revision:d?.revision||0});
 const details=id=>db.doc(privatePath+'ticket_bus_details/'+id);
 async function edit(user,q,save){
   if(!staging())fail(503);
   const uid=user?.uid,id=q?.busId;
   if(!key(uid)||user.firebase?.sign_in_provider!=='password')fail(403);
   if(!key(id)||Object.keys(q).sort().join(',')!==(save?'busId,conductorPhone,registration,revision':'busId'))fail(400);
   return db.runTransaction(async tx=>{
     const get=async path=>(await tx.get(db.doc(path))).data();
     const u=await get('users/'+uid), m=await get('partner_access/'+uid);
     if(!enabled(u))fail(403);
     const superuser=u.role==='admin'&&!m&&String(process.env.ORIGINAL_SUPER_ADMIN_UIDS||'').split(',').map(x=>x.trim()).includes(uid);
     if(!superuser){
       if(u.role!=='customer'||!enabled(m)||m.uid!==uid||m.kind!=='owner'||m.active!==true||!key(m.ownerId))fail(403);
       const map=await get(privatePath+'bus_mappings/'+id),owner=await get(privatePath+'operators/'+m.ownerId);
       if(!enabled(map)||map.busId!==id||map.active!==true||map.ownerId!==m.ownerId||
          !enabled(owner)||owner.active!==true||owner.ownerId!==m.ownerId||owner.ownerUid!==uid)fail(403);
     }
     if(!await get('buses/'+id))fail(404);
     const ref=details(id),d=dto((await tx.get(ref)).data());
     if(!save)return d;
     if(!Number.isSafeInteger(q.revision)||q.revision!==d.revision)fail(409);
     if(typeof q.registration!=='string'||typeof q.conductorPhone!=='string')fail(400);
     const registration=q.registration.toUpperCase().replace(/[ -]/g,'');
     const conductorPhone=q.conductorPhone.replace(/[ -]/g,'').replace(/^\+91/,'');
     if(!/^(?=.*[A-Z])(?=.*[0-9])[A-Z0-9]{6,15}$/.test(registration)||!/^([6-9]\d{9})?$/.test(conductorPhone))fail(400);
     const next={registration,conductorPhone,revision:d.revision+1};
     tx.set(ref,{...next,updatedBy:uid,updatedAt:FieldValue.serverTimestamp()});
     return next;
   });
 }
 async function info(b,layout){
   if(!staging())return {};
   if(!key(b.busId))fail(409);
   const [busSnap,d]=await Promise.all([db.doc('buses/'+b.busId).get(),details(b.busId).get()]);
   const bus=busSnap.data(),name=String(b.busName||'').trim()||String(bus?.busName||'').trim();
   if(!name||!bus)fail(409);
   const busType=String(bus.busType||b.busType||'');
   const width=/2[+x]2/i.test(busType)?4:3;
   if(!layout)layout=(await db.collection('buses').doc(b.busId).collection('seats').get()).docs.map(doc=>{
     const s=doc.data();return {seatId:s.seatId||doc.id,deck:String(s.deck||'lower').toLowerCase(),row:s.row,position:s.position};
   });
   if(Number(bus.totalCapacity)>0&&layout.length!==Number(bus.totalCapacity))fail(409);
   const slots=JSON.parse(windowLabels(JSON.stringify({width,seats:layout.map(s=>[s.seatId,s.deck,s.row,s.position])})));
   const displaySeats=b.selectedSeats.map(id=>{if(!Object.hasOwn(slots,id))fail(409);return slots[id][0]});
   if(!displaySeats.length)fail(409);
   const {registration,conductorPhone}=dto(d.data());
   return {busName:name,busType,registration,conductorPhone,displaySeats};
 }
 return {edit,info,staging};
})();
if(byTicketTools.staging()){
 for(const action of ['read','save']){
   app.post('/ticket-bus/'+action,requireFirebaseUser,async(req,res)=>{
     res.set('Cache-Control','no-store');
     try{return res.json({success:true,...await byTicketTools.edit(req.firebaseUser,req.body,action==='save')});}
     catch(e){return res.status(e.ticketCode||503).json({success:false});}
   });
 }
}

// Staging Super Admin only. Changing a mapping never changes the account role.
function byAssignments(opts) {
 const {db,auth,enabled,superIds}=opts;
 const root='partner_private/control/';
 const check=(ok,msg='REVIEW')=>{if(!ok)throw Object.assign(Error('Assignment unavailable'),{reason:msg})};
 const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
 const label=x=>typeof x==='string'?x.replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,' ').trim().slice(0,140):'';
 const version=x=>x?[x.revision||'',x.updatedAt||''].join('|'):'';
 return async(user,q)=>{
   const uid=user?.uid;
   check(enabled(),'DISABLED');
   check(id(uid)&&user.firebase?.sign_in_provider==='password'&&superIds().includes(uid),'DENIED');
   const fields={list:'action',partner:'action,busId,ownerId,previous,revision',trip:'action,busId,date,isReturnTrip,revision,uid'};
   check(q&&Object.hasOwn(fields,q.action)&&Object.keys(q).sort().join(',')===fields[q.action]);
   if(q.action==='trip'){
     check(id(q.uid)&&q.uid!==uid&&!superIds().includes(q.uid));
     if(q.busId!==''){
       check(id(q.busId)&&typeof q.isReturnTrip==='boolean'&&typeof q.date==='string'&&/^\d{4}-\d\d-\d\d$/.test(q.date));
       check(q.date>=new Date(Date.now()+19800000).toISOString().slice(0,10)&&new Date(q.date+'T00:00:00Z').toISOString().slice(0,10)===q.date,'DATE');
       const u=await auth.getUser(q.uid);
       check(u.uid===q.uid&&!u.disabled&&!!u.email&&u.providerData?.some(p=>p.providerId==='password')&&!u.phoneNumber);
     }else check(q.date===''&&q.isReturnTrip===false);
   }
   return db.runTransaction(async tx=>{
     const get=async path=>(await tx.get(db.doc(path))).data();
     const list=async query=>{const r=await tx.get(query.limit(301));check(r.docs.length<=300,'LIMIT');return r.docs};
     const rows=async path=>list(db.collection(path));
     const profile=await get('users/'+uid);
     check(enabled()&&superIds().includes(uid)&&profile?.role==='admin'&&!profile.disabled&&profile.active!==false&&!await get('partner_access/'+uid),'DENIED');
     const opPath=root+'operators/',mapPath=root+'bus_mappings/',conPath=root+'conductor_assignments/';
     const owner=async k=>{
       check(id(k));const o=await get(opPath+k);
       if(o?.ownerId!==k||!o.active||!id(o.ownerUid))return null;
       const m=await get('partner_access/'+o.ownerUid),u=await get('users/'+o.ownerUid);
       return o.active===true&&m?.active===true&&m.uid===o.ownerUid&&m.kind==='owner'&&m.ownerId===k&&u?.role==='customer'&&!u.disabled?{u,uid:o.ownerUid}:null;
     };
     const person=(u,k)=>[label(u?.name||u?.fullName||u?.displayName),label(u?.email)].filter(Boolean).join(' • ')||'Account …'+k.slice(-6);
     if(q.action==='list'){
       const partners=[],buses=[],conductors=[];
       for(const d of await rows(root+'operators')){
         if(!d.data().active)continue;
         const o=await owner(d.id);
         if(o)partners.push({id:d.id,label:person(o.u,o.uid)});
       }
       for(const d of await rows('buses')){
         const b=d.data();if(!id(d.id)||require('./booking-domain.cjs').isFixtureBus(d.id,b))continue;
         const m=await get(mapPath+d.id),details=await get(root+'ticket_bus_details/'+d.id);
         check(!m||m.busId===d.id);
         buses.push({id:d.id,label:label(b.busName||b.name)||'Bus',route:[label(b.from),label(b.to)].join(' → '),
           plate:label(details?.registration||b.registrationNumber||b.busNumber),time:label(b.departureTime),
           ownerId:m?.active===true?m.ownerId:'',revision:version(m)});
       }
       for(const d of await rows(root+'conductor_assignments')){
         const c=d.data();check(id(d.id)&&c.uid===d.id);
         const u=await get('users/'+d.id);
         if(!c.active&&u?.role!=='conductor')continue;
         conductors.push({uid:d.id,label:person(u,d.id),busId:c.active?c.busId:'',date:c.active?c.date:'',isReturnTrip:c.active&&c.isReturnTrip===true,revision:version(c)});
       }
       return {partners,buses,conductors};
     }
     const stamp={revision:require('node:crypto').randomUUID(),actorUid:uid,updatedAt:new Date().toISOString()};
     let path,old,next;
     if(q.busId!==''){
       check(id(q.busId));const bus=await get('buses/'+q.busId);
       check(bus&&!require('./booking-domain.cjs').isFixtureBus(q.busId,bus));
     }
     if(q.action==='partner'){
       check(id(q.busId)&&q.previous!==q.ownerId);
       path=mapPath+q.busId;old=await get(path);
       check(!old||old.busId===q.busId);
       check((old?.active===true?old.ownerId:'')===q.previous&&version(old)===q.revision,'STALE');
       if(q.ownerId!=='')check(await owner(q.ownerId),'PARTNER');
       if(old){
         check(old.active===true||old.removedByDirectory===true);
         const trips=await list(db.collection(root+'conductor_assignments').where('busId','==',q.busId));
         check(!trips.some(d=>d.data().active),'TRIPS');
         const bookings=await list(db.collection('bookings').where('busId','==',q.busId));
         check(!bookings.some(d=>{const b=d.data();return b.ownerId||b.bookingType==='counter'||b.boardingVersion||b.segmentWriterVersion}),'HISTORY');
       }
       next={busId:q.busId,ownerId:q.ownerId,active:q.ownerId!=='',removedByDirectory:q.ownerId==='',boardingEnabled:false,customerBoardingEnabled:false,boardingMaxDueSeats:1,...stamp};
     }else{
       path=conPath+q.uid;old=await get(path);
       check(old?.uid===q.uid&&version(old)===q.revision,'STALE');
       if(q.busId===''){check(old.active===true);next={...old,active:false,...stamp};}
       else{
         const c=await get('users/'+q.uid),m=await get(mapPath+q.busId);
         check(c?.role==='conductor'&&!c.disabled&&!await get('partner_access/'+q.uid)&&!await get('partner_agents/'+q.uid));
         check(m?.active===true&&m.busId===q.busId&&await owner(m.ownerId),'PARTNER');
         next={uid:q.uid,ownerId:m.ownerId,busId:q.busId,date:q.date,isReturnTrip:q.isReturnTrip,active:true,...stamp};
       }
     }
     tx.create(db.doc(root+'assignment_history/'+stamp.revision),{path,previous:old||null,next});
     tx.set(db.doc(path),next);
     return {applied:true};
   });
 };
}
if(byTicketTools.staging()){
 const manage=byAssignments({db,auth,enabled:()=>byTicketTools.staging()&&process.env.ORIGINAL_STAFF_MANAGEMENT_ENABLED==='true',
   superIds:()=>String(process.env.ORIGINAL_SUPER_ADMIN_UIDS||'').split(',').map(x=>x.trim()).filter(Boolean)});
 app.post('/admin/bus-assignments',requireFirebaseUser,async(req,res)=>{
   res.set('Cache-Control','no-store');
   try{return res.json({success:true,...await manage(req.firebaseUser,req.body)});}
   catch(e){const code=e.reason||'REVIEW';return res.status(code==='DENIED'?403:code==='DISABLED'?503:409).json({success:false,code});}
 });
}

const { ticketIsValid } = require("./ticket-eligibility.cjs");
const { bookingContact, storedContact } = require("./booking-contact.cjs");

// Customer requests an e-ticket package using their Firebase ID token.
// Return only the data required to render THEIR confirmed ticket.
app.post(["/ticket-package", "/staff/ticket-package"], requireFirebaseUser, async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    if (!ticketServiceReady()) {
      return res.status(503).json({ success: false, message: "Ticket verification is not configured. Contact support before downloading." });
    }
    const bookingId = req.body?.bookingId;
    if (!ticketIdValid(bookingId)) {
      return res.status(400).json({ success: false, message: "Invalid booking ID." });
    }
    let b;
    if (req.path === "/staff/ticket-package") {
      try {
        if (process.env.FIRESTORE_EMULATOR_HOST || process.env.FIREBASE_AUTH_EMULATOR_HOST) throw Error("Live staff tickets disabled in emulator");
        b = await require('./staff-ticket.cjs').staffTicket(db, req.firebaseUser, bookingId, {
          ...counterOptions,
          ticketEnabled:()=>process.env.ORIGINAL_STAFF_TICKET_ENABLED==='true',
          boardingEnabled:()=>process.env.ORIGINAL_BOARDING_ENABLED==='true',
          superAdminUids:()=>String(process.env.ORIGINAL_SUPER_ADMIN_UIDS||'').split(',').map(x=>x.trim()).filter(Boolean),
        });
      } catch (_) {
        return res.status(404).json({success:false,message:"Paid staff ticket unavailable for this account."});
      }
    } else {
      const snap = await db.collection("bookings").doc(bookingId).get();
      if (!snap.exists || snap.data()?.userId !== req.firebaseUser.uid) {
        return res.status(404).json({ success: false, message: "Ticket not found for this account." });
      }
      b = snap.data();
    }
    if (!ticketIsValid(b, bookingId)) {
      return res.status(409).json({ success: false, message: "Only paid, confirmed bookings have a valid ticket." });
    }
    const seatIds = Array.isArray(b.selectedSeats) ? b.selectedSeats.map((x) => String(x)) : [];
    if (!seatIds.length || !b.busId) {
      return res.status(409).json({ success: false, message: "Booking seat information is incomplete; contact support." });
    }
    let seatLayout = [];
    try {
      const seatSnap = await db.collection("buses").doc(String(b.busId)).collection("seats").get();
      seatLayout = seatSnap.docs.map((seatDoc) => {
        const s = seatDoc.data();
        const row = Number(s.row);
        const position = Number(s.position);
        if (!Number.isInteger(row) || !Number.isInteger(position) || row < 0 || position < 0 || row > 40 || position > 3 ||
          s.row === undefined || s.position === undefined) return null;
        return {
          seatId: String(s.seatId || seatDoc.id),
          deck: String(s.deck || "lower").toLowerCase() === "upper" ? "upper" : "lower",
          type: String(s.seatType || "seater"), row, position,
        };
      }).filter(Boolean);
    } catch (layoutError) {
      console.error("Ticket layout unavailable:", layoutError.message);
      // A ticket remains downloadable even if the seat layout cannot load.
    }
    const verifyUrl = ticketUrlPolicy.verificationUrl(TICKET_VERIFY_BASE, bookingId, signedTicketToken(bookingId));
    return res.json({
      success: true,
      verifyUrl,
      ticket: {
        bookingId,
        busName: String(b.busName || ""), busType: String(b.busType || ""),
        from: String(b.from || ""), to: String(b.to || ""),
        // Passenger-visible ticket must show the day they ACTUALLY board.
        date: String(b.boardingDate || ticketDate(b)),
        serviceDate: ticketDate(b),
        departureTime: String(b.departureTime || ""), arrivalTime: String(b.arrivalTime || ""),
        passengerName: String(b.passengerName || ""),
        gender: String(b.gender || ""),
        ...storedContact(b),
        seats: seatIds,
        ...await byTicketTools.info(b,seatLayout),
        total: Number(b.total) || 0,
        paymentMethod: String(b.paymentMethod || ""),
        status: "confirmed", paymentStatus: "paid",
      },
      seatLayout,
    });
  } catch (error) {
    console.error("Ticket package error:", error.message);
    return res.status(500).json({ success: false, message: "Ticket could not be prepared. Please retry." });
  }
});

// The QR is a signed public URL. Always check Firestore LIVE: a cancellation
// immediately invalidates the old printed QR. No personal phone/email displayed.
app.get("/ticket-verify", async (req, res) => {
  res.set({ "Cache-Control": "no-store, max-age=0", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'" });
  const page = (title, message, color, details = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Bus Yatra Ticket Verification</title><style>body{margin:0;background:#fff3f3;font-family:Arial,sans-serif;color:#232323;padding:28px}.panel{max-width:520px;margin:30px auto;background:white;border-radius:20px;box-shadow:0 8px 25px #0001;padding:24px}.brand{background:#ba0d1e;color:white;padding:18px;border-radius:13px;font-size:25px;font-weight:800}h1{font-size:24px;color:${color}}p{line-height:1.6}dl{display:grid;grid-template-columns:120px 1fr;gap:12px}dt{color:#666}dd{margin:0;font-weight:bold}.note{color:#666;font-size:12px}</style></head><body><main class="panel"><div class="brand">BUS YATRA</div><h1>${htmlEscape(title)}</h1><p>${htmlEscape(message)}</p>${details}<p class="note">Live verification from Bus Yatra. Always compare booking details with the passenger's ticket.</p></main></body></html>`;
  try {
    if (!ticketServiceReady()) return res.status(503).send(page("Verification unavailable", "Ticket verification is temporarily unavailable.", "#b45309"));
    const parsedTicketQuery = ticketUrlPolicy.parseQuery(req.query);
    if (!parsedTicketQuery || !safeEqualHex(signedTicketToken(parsedTicketQuery.id), parsedTicketQuery.token)) {
      return res.status(400).send(page("INVALID TICKET", "The ticket QR is invalid or has been modified.", "#b91c1c"));
    }
    const id = parsedTicketQuery.id;
    const snap = await db.collection("bookings").doc(id).get();
    if (!snap.exists) return res.status(404).send(page("INVALID TICKET", "Booking does not exist.", "#b91c1c"));
    const b = snap.data();
    const valid = ticketIsValid(b, id);
    const vehicle = valid ? await byTicketTools.info(b) : {};
    const detailRows = [
      ["Booking ID", id],
      ["Bus", vehicle.busName || b.busName],
      ...(vehicle.registration ? [["Registration", vehicle.registration]] : []),
      ["Route", `${b.from || ""} to ${b.to || ""}`],
      ["Boarding date", String(b.boardingDate || ticketDate(b))],
      ...(b.boardingDate && b.boardingDate !== ticketDate(b)
        ? [["Original trip date", ticketDate(b)]] : []),
      ["Seats", byTicketTools.staging() ? (vehicle.displaySeats?.join(", ") || "N/A") : (Array.isArray(b.selectedSeats) ? b.selectedSeats.join(", ") : "N/A")],
      ["Booking", String(b.status || "unknown").toUpperCase()],
      ["Payment", String(b.paymentStatus || "unknown").toUpperCase()],
    ];
    const details = `<dl>${detailRows.map(([label, value]) => `<dt>${htmlEscape(label)}</dt><dd>${htmlEscape(value)}</dd>`).join("")}</dl>`;
    return res.status(200).send(page(valid ? (byTicketTools.staging() ? "TEST VERIFIED - NOT VALID FOR TRAVEL" : "VALID TICKET") : "NOT VALID FOR BOARDING", valid ? "Confirmed booking and paid payment verified." : "This booking is no longer confirmed and paid. Do not board using this ticket.", valid ? "#15803d" : "#b91c1c", details));
  } catch (error) {
    console.error("Ticket verify error:", error.message);
    return res.status(503).send(page("Verification unavailable", "Could not check current booking status. Please retry.", "#b45309"));
  }
});

app.get("/razorpay-key", (_req, res) => {
  if (!razorpay || !process.env.RAZORPAY_KEY_ID) return res.status(503).json({ success: false, message: "Razorpay is not configured." });
  return res.json({ success: true, keyId: process.env.RAZORPAY_KEY_ID });
});

// Published schedules for the customer search results. Does not expose personal data.
// Phase 8-12 prelaunch read-only release status. No secrets or user data.
// Feature gates must remain OFF until controlled integration tests pass.
app.get("/release-status", (_req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  return res.json({
    success: true,
    release: "by-combined-review-15m", seatHoldMinutes: 15,
    firebaseConfigured: Boolean(db && auth), holdWorkerEnabled: Boolean(holdRuntime),
    razorpayConfigured: Boolean(razorpay),
    ticketVerificationConfigured: ticketServiceReady(),
    ...(byTicketTools.staging()?{ticketBusDetailsV1:true,femalePairV2:true,busAssignmentsV1:true,farePolicyV2:true,staffManagementEnabled:process.env.ORIGINAL_STAFF_MANAGEMENT_ENABLED==='true'}:{}),
    timetableApprovalEnabled: process.env.TIMETABLE_APPROVAL_ENABLED === "true",
    overnightBookingEnabled: overnightBookingEnabled(),
    tripScheduleEnforced: tripScheduleEnforced(),
    productionAcceptanceTestsPassed: false,
    message: "Read-only status. No payment, booking, Firestore or approval action was performed."
  });
});

app.get("/trip-schedules", async (req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  try {
    if (!db) return res.status(503).json({ success: false, message: "Schedule service unavailable." });
    const date = serviceDateString(req.query.date);
    if (!date) return res.status(400).json({ success: false, message: "Date must be YYYY-MM-DD." });
    const snap = await db.collection("journeys").where("scheduleDate", "==", date).limit(1000).get();
    if (snap.size === 1000) return res.status(503).json({ success: false,
      message: "Schedule list is too large for a safe complete result. Contact support." });
    const publishedKeys = snap.docs.filter(d => isPublishedTrip(d.data())).map(d => d.id);
    return res.json({ success: true, enforced: tripScheduleEnforced(),
      overnightBookingEnabled: overnightBookingEnabled(), publishedKeys });
  } catch (error) {
    console.error("Schedule list failed:", error.message);
    return res.status(503).json({ success: false, message: "Could not check bus schedules." });
  }
});

// Per-trip availability: used by the admin planner and for debugging.
app.get("/trip-schedule-status", async (req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  try {
    if (!db) return res.status(503).json({ success: false, message: "Schedule service unavailable." });
    const busId = cleanString(req.query.busId, 150);
    const date = serviceDateString(req.query.date);
    const isReturnTrip = req.query.isReturnTrip === "true";
    if (!isValidBusId(busId) || !date) return res.status(400).json({ success: false, message: "Invalid bus/date." });
    const snap = await db.collection("journeys").doc(journeyKeyFor(busId, date, isReturnTrip)).get();
    const data = snap.exists ? snap.data() : {};
    return res.json({ success: true, enforced: tripScheduleEnforced(),
      status: data.serviceStatus || "not_scheduled", salesStarted: data.salesStarted === true,
      date, isReturnTrip });
  } catch (error) {
    console.error("Trip status failed:", error.message);
    return res.status(503).json({ success: false, message: "Could not read trip schedule." });
  }
});

// Phase 3 read-only customer preflight; no draft timetables or booking changes.
// OFF by default. Only approved (routeTimingLiveV2) data can be returned.
app.get("/boarding-trip-resolution", async (req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  try {
    if (!overnightBookingEnabled()) return res.status(409).json({ success: false, enabled: false,
      message: "Overnight boarding is not yet enabled." });
    if (!db) return res.status(503).json({ success: false, message: "Database unavailable." });
    const busId = cleanString(req.query.busId, 150);
    const from = cleanString(req.query.from, 100);
    const to = cleanString(req.query.to, 100);
    const boardingDate = cleanString(req.query.boardingDate, 10);
    if (!isValidBusId(busId) || !from || !to || !validLocalServiceDate(boardingDate)) {
      return res.status(400).json({ success: false, message: "Invalid bus, route or boarding date." });
    }
    const busSnap = await db.collection("buses").doc(busId).get();
    if (!busSnap.exists) return res.status(404).json({ success: false, message: "Bus not found." });
    const preview = resolveApprovedBoarding(busSnap.data(), busId, from, to, boardingDate);
    if (!preview.ok) return res.status(409).json({ success: false, message: preview.error });
    const trip = await db.collection("journeys").doc(preview.journeyKey).get();
    if (!trip.exists || !isPublishedTrip(trip.data())) {
      return res.status(409).json({ success: false,
        message: "No published bus journey for the original service date." });
    }
    if (boardingAtIsClosed(busSnap.data(), preview.boardingAt)) {
      return res.status(409).json({ success: false, message: "Boarding has closed for this stop." });
    }
    return res.json({ success: true, ...preview });
  } catch (error) {
    console.error("Boarding resolution failed:", error.message);
    return res.status(503).json({ success: false, message: "Boarding trip could not be verified." });
  }
});

// Phase 2 read-only preflight. Does NOT activate draft times or modify seats,
// bookings, schedules, payments or Firestore documents.
app.post("/admin/boarding-date-review", requireFirebaseUser, async (req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  try {
    if (!db) return res.status(503).json({ success: false, message: "Database unavailable." });
    const admin = await db.collection("users").doc(req.firebaseUser.uid).get();
    if (!admin.exists || String(admin.data().role || "").toLowerCase() !== "admin") {
      return res.status(403).json({ success: false, message: "Admin access required." });
    }
    const { busId: rawBusId, from: rawFrom, to: rawTo, boardingDate: rawDate } = req.body || {};
    const busId = cleanString(rawBusId, 150);
    const from = cleanString(rawFrom, 100);
    const to = cleanString(rawTo, 100);
    const boardingDate = serviceDateString(rawDate);
    if (!isValidBusId(busId) || !from || !to || !boardingDate) {
      return res.status(400).json({ success: false, message: "Bus, both stops and valid boarding date required." });
    }
    const busSnap = await db.collection("buses").doc(busId).get();
    if (!busSnap.exists) return res.status(404).json({ success: false, message: "Bus not found." });
    const bus = busSnap.data();
    const goingReview = validateRouteTimingDraft(bus, false);
    const returnReview = validateRouteTimingDraft(bus, true);
    const preview = previewDraftBoarding(bus, busId, from, to, boardingDate);
    if (!preview.ok) {
      return res.status(409).json({ success: false, message: preview.error,
        goingDraftValid: goingReview.ok, returnDraftValid: returnReview.ok,
        liveBookingActivated: false });
    }
    const tripSnap = await db.collection("journeys").doc(preview.journeyKey).get();
    const status = tripSnap.exists ? tripSnap.data()?.serviceStatus || "not_scheduled" : "not_scheduled";
    return res.status(200).json({ success: true, preview, tripServiceStatus: status,
      tripScheduleEnforced: tripScheduleEnforced(), goingDraftValid: goingReview.ok,
      returnDraftValid: returnReview.ok, liveBookingActivated: false,
      note: "Review only. Payment and counter bookings still use existing service-date behavior." });
  } catch (error) {
    console.error("Boarding-date review failed:", error.message);
    return res.status(503).json({ success: false, message: "Could not verify boarding-date preview." });
  }
});

// Phase 8: default-OFF, admin-only first approval. This cannot activate bookings.
// Preview never writes. Commit rechecks all inputs INSIDE one transaction.
app.post("/admin/timetable-approval-v2", requireFirebaseUser, async (req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  try {
    if (!db) return res.status(503).json({success:false, message:"Firestore backend unavailable."});
    const admin = await db.collection("users").doc(req.firebaseUser.uid).get();
    if (!admin.exists || String(admin.data()?.role || "").toLowerCase() !== "admin") {
      return res.status(403).json({success:false, message:"Admin access required."});
    }
    const body=req.body || {};
    const busId=cleanString(body.busId,150);
    const dates={going:body.goingDate,return:body.returnDate};
    const commit=body.action === 'approve';
    if (!['preview','approve'].includes(body.action) || !isValidBusId(busId) ||
        !validLocalServiceDate(dates.going) || !validLocalServiceDate(dates.return)) {
      return res.status(400).json({success:false,message:"Choose bus, valid Going/Return dates and preview/approve action."});
    }
    if (commit && (process.env.TIMETABLE_APPROVAL_ENABLED !== 'true' ||
        overnightBookingEnabled() || tripScheduleEnforced())) {
      return res.status(409).json({success:false,message:"Approval is locked. Backend approval gate must be explicitly ON and both booking feature flags OFF."});
    }
    const busRef=db.collection('buses').doc(busId);
    const goingRef=db.collection('journeys').doc(journeyKeyFor(busId,dates.going,false));
    const returnRef=db.collection('journeys').doc(journeyKeyFor(busId,dates.return,true));
    const readState=async getter => {
      const busSnap=await getter(busRef);
      if (!busSnap.exists) return null;
      const seatSnap=await getter(busRef.collection('seats'));
      const goingSnap=await getter(goingRef);
      const returnSnap=await getter(returnRef);
      const seats=seatSnap.docs.map(d=>({id:d.id,...d.data()}));
      const journeys={going:goingSnap.exists?goingSnap.data():null,
        return:returnSnap.exists?returnSnap.data():null};
      const bus=busSnap.data();
      const check=evaluateTimetableApproval({bus,busId,seatDocs:seats,journeys,dates});
      return {bus,check,seats:seatSnap.docs.map(d=>({...d.data(),id:d.id})),token:timetableFingerprint({bus,seats,journeys,dates})};
    };
    if (!commit) {
      const state=await readState(ref=>ref.get());
      if (!state) return res.status(404).json({success:false,message:"Bus not found."});
      return res.json({success:true,approvalReady:state.check.ok,
        ...state.check,segmentConfiguration:segmentConfiguration({bus:state.bus,seatDocs:state.seats}),reviewToken:state.token,approvalGateEnabled:process.env.TIMETABLE_APPROVAL_ENABLED === 'true',
        activated:false,readOnly:true});
    }
    const token=typeof body.reviewToken === 'string' ? body.reviewToken : '';
    if (!/^[a-f0-9]{64}$/.test(token) || body.confirmText !== 'APPROVE TIMETABLE') {
      return res.status(400).json({success:false,message:"A fresh preview and exact approval confirmation are required."});
    }
    const outcome=await db.runTransaction(async tx=>{
      const state=await readState(ref=>tx.get(ref));
      if (!state) return {error:'Bus not found.'};
      if (!state.check.ok) return {error:'Approval blocked: '+state.check.blockers.join('; ')};
      if (state.token !== token) return {error:'Saved draft, fares, seats or published sample journeys changed. Preview again.'};
      // Single atomic bus document write; no journey, booking, seat or payment changes.
      tx.update(busRef, {routeTimingLiveV2:{...approvalRecord(state.bus,req.firebaseUser.uid),
        approvedAt:FieldValue.serverTimestamp(),
        sampleGoingDate:dates.going,sampleReturnDate:dates.return}});
      return {success:true,approved:true};
    });
    if (outcome.error) return res.status(409).json({success:false,message:outcome.error});
    return res.json({...outcome,overnightBookingActivated:false,
      tripScheduleActivated:false,message:'Timetable approved; booking feature flags remain OFF.'});
  } catch(error) {
    console.error('Timetable Phase 8 approval failed:',error.message);
    return res.status(503).json({success:false,message:'Approval could not complete. No confirmation issued.'});
  }
});

// Only a Firestore-confirmed admin can publish dates or mark dates as not running.
// One document per journey; booking/order transactions read/write the same doc.
app.post("/admin/trip-schedule", requireFirebaseUser, async (req, res) => {
  try {
    if (!db) return res.status(503).json({ success: false, message: "Database unavailable." });
    const admin = await db.collection("users").doc(req.firebaseUser.uid).get();
    if (!admin.exists || String(admin.data().role || "").toLowerCase() !== "admin") {
      return res.status(403).json({ success: false, message: "Admin access required." });
    }
    const busId = cleanString(req.body?.busId, 150);
    const date = serviceDateString(req.body?.date);
    const isReturnTrip = req.body?.isReturnTrip === true;
    const status = cleanString(req.body?.status, 30);
    if (!isValidBusId(busId) || !date || !["scheduled", "not_running"].includes(status)) {
      return res.status(400).json({ success: false, message: "Invalid bus, date or status." });
    }
    const todayIndia = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    if (date < todayIndia) return res.status(400).json({ success: false, message: "Past service dates cannot be edited." });
    const busSnap = await db.collection("buses").doc(busId).get();
    if (!busSnap.exists) return res.status(404).json({ success: false, message: "Bus not found." });
    const bus = busSnap.data();
    if (status === "scheduled" && bookingClosed(bus, parseDate(date), isReturnTrip)) {
      return res.status(409).json({ success: false, message: "Departure has passed or booking is closed; cannot publish this trip." });
    }
    if (isReturnTrip && !cleanString(bus.returnDepartureTime, 40)) {
      return res.status(409).json({ success: false, message: "Return-trip departure time is not configured." });
    }
    const key = journeyKeyFor(busId, date, isReturnTrip);
    const tripRef = db.collection("journeys").doc(key);
    // Legacy booked/held seats may exist before schedule rollout. Do not cancel
    // a service with those reservations: a separate trip-cancellation/refund flow is required.
    if (status !== "scheduled") {
      const seatDocs = await tripRef.collection("seats").where("status", "in", ["booked", "pendingPayment", "femaleOnly"]).limit(1).get();
      if (!seatDocs.empty) return res.status(409).json({ success: false, message: "This trip has existing seats/reservations. Do not mark No Service; use a managed trip-cancellation process." });
    }
    await db.runTransaction(async tx => {
      const snap = await tx.get(tripRef);
      require('./inventory-mode.cjs').assertLegacyWritable(snap.exists ? snap.data() : null);
      if (status !== "scheduled" && snap.exists && snap.data().salesStarted === true) {
        throw new Error("Sales have already started for this trip. Contact support to cancel an existing service safely.");
      }
      tx.set(tripRef, {
        busId, scheduleDate: date, isReturnTrip, serviceStatus: status,
        scheduleUpdatedBy: req.firebaseUser.uid, scheduleUpdatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
    });
    return res.json({ success: true, journeyKey: key, status,
      message: status === "scheduled" ? "Trip published for this date." : "No service recorded for this date." });
  } catch (error) {
    console.error("Admin trip schedule failed:", error.message);
    return res.status(409).json({ success: false, message: error.message || "Could not update trip." });
  }
});

// One-action admin date-range scheduler: daily and alternating directions.
// Each requested range is atomic; a conflicting existing booking or hold
// prevents ALL changes in the range. No recurring cron job or blind overwrite.
function generateTripSchedulePlan({ busId, startDate, days, mode, hasReturn }) {
  const supported = ["daily_outward", "daily_return", "daily_both",
    "alternate_outward_first", "alternate_return_first"];
  if (!supported.includes(mode)) throw new Error("Select a supported schedule pattern.");
  if (!Number.isInteger(days) || days < 1 || days > 30) {
    throw new Error("Select 1 to 30 days per batch.");
  }
  if (!hasReturn && mode !== "daily_outward") {
    throw new Error("Return departure time must be configured first.");
  }
  const result = [];
  const start = parseDate(startDate);
  for (let offset = 0; offset < days; offset++) {
    const day = new Date(start.getTime() + offset * 86400000);
    const yyyy = new Date(day.getTime() + 19800000).toISOString().slice(0, 10);
    const outboundOn = mode === "daily_outward" || mode === "daily_both" ||
      (mode === "alternate_outward_first" && offset % 2 === 0) ||
      (mode === "alternate_return_first" && offset % 2 === 1);
    const returnOn = mode === "daily_return" || mode === "daily_both" ||
      (mode === "alternate_return_first" && offset % 2 === 0) ||
      (mode === "alternate_outward_first" && offset % 2 === 1);
    result.push({ busId, date: yyyy, isReturnTrip: false,
      status: outboundOn ? "scheduled" : "not_running",
      key: journeyKeyFor(busId, yyyy, false) });
    if (hasReturn) result.push({ busId, date: yyyy, isReturnTrip: true,
      status: returnOn ? "scheduled" : "not_running",
      key: journeyKeyFor(busId, yyyy, true) });
  }
  return result;
}

app.post("/admin/trip-schedules/bulk", requireFirebaseUser, async (req, res) => {
  try {
    if (!db) return res.status(503).json({ success: false, message: "Schedule service unavailable." });
    const admin = await db.collection("users").doc(req.firebaseUser.uid).get();
    if (!admin.exists || String(admin.data().role || "").toLowerCase() !== "admin") {
      return res.status(403).json({ success: false, message: "Admin access required." });
    }
    const busId = cleanString(req.body?.busId, 150);
    const startDate = serviceDateString(req.body?.startDate);
    const days = Number(req.body?.days);
    const mode = cleanString(req.body?.mode, 50);
    const previewOnly = req.body?.previewOnly === true;
    if (!isValidBusId(busId) || !startDate || !Number.isInteger(days) || days < 1 || days > 30) {
      return res.status(400).json({ success: false, message: "Invalid bus/date/days. Limit: 30 days." });
    }
    const todayIndia = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date());
    const lastDate = new Date(parseDate(startDate).getTime() + (days - 1) * 86400000);
    const endDate = new Date(lastDate.getTime() + 19800000).toISOString().slice(0, 10);
    const yearLimit = new Date(parseDate(todayIndia).getTime() + 365 * 86400000);
    if (startDate < todayIndia || lastDate.getTime() > yearLimit.getTime()) {
      return res.status(400).json({ success: false, message: "Choose dates from today up to one year ahead." });
    }
    const busRef = db.collection("buses").doc(busId);
    const busSnap = await busRef.get();
    if (!busSnap.exists) return res.status(404).json({ success: false, message: "Bus not found." });
    const bus = busSnap.data();
    const hasReturn = Boolean(cleanString(bus.returnDepartureTime, 40));
    const plan = generateTripSchedulePlan({busId, startDate, days, mode, hasReturn});
    for (const item of plan) {
      if (item.status === "scheduled" && bookingClosed(bus, parseDate(item.date), item.isReturnTrip)) {
        return res.status(409).json({ success: false,
          message: `Cannot publish ${item.date} ${item.isReturnTrip ? "return" : "outward"}: bus booking has closed.` });
      }
    }
    // Read all relevant journey parents and active reservations inside one
    // transaction before writing anything. Serializes with online checkout
    // transactions, and rejects legacy seat bookings with no salesStarted field.
    const existing = await db.runTransaction(async tx => {
      const state = [];
      for (const item of plan) {
        const ref = db.collection("journeys").doc(item.key);
        const parent = await tx.get(ref);
        require('./inventory-mode.cjs').assertLegacyWritable(parent.exists ? parent.data() : null);
        let activeSeatCount = 0;
        if (item.status === "not_running") {
          const occupied = await tx.get(ref.collection("seats")
            .where("status", "in", ["booked", "pendingPayment", "femaleOnly"])
            .limit(1));
          activeSeatCount = occupied.size;
          if (activeSeatCount === 0) {
            // Legacy public-only records must not be silently overwritten.
            const publicHeld = await tx.get(ref.collection("seat_status")
              .where("status", "in", ["booked", "pendingPayment", "femaleOnly"])
              .limit(1));
            activeSeatCount = publicHeld.size;
          }
        }
        const wasSold = parent.exists && parent.data()?.salesStarted === true;
        if (item.status === "not_running" && (wasSold || activeSeatCount > 0)) {
          throw new Error(`Existing seat sales/holds on ${item.date} (${item.isReturnTrip ? "return" : "outward"}). No dates changed. Use the managed cancellation process.`);
        }
        state.push({item, ref, old: parent.exists ? (parent.data().serviceStatus || "not_scheduled") : "not_scheduled"});
      }
      if (!previewOnly) {
        for (const {item, ref} of state) {
          tx.set(ref, {
            busId, scheduleDate: item.date, isReturnTrip: item.isReturnTrip,
            serviceStatus: item.status, scheduleUpdatedBy: req.firebaseUser.uid,
            scheduleUpdatedAt: FieldValue.serverTimestamp(),
          }, {merge: true});
        }
      }
      return state.map(({item, old}) => ({date:item.date,
        isReturnTrip:item.isReturnTrip, status:item.status, previousStatus:old}));
    });
    return res.json({success: true, previewOnly, mode, startDate, endDate, days,
      tripCount: plan.length, entries: existing,
      enforced: tripScheduleEnforced(), message: previewOnly
        ? "Preview verified. No schedule changes saved."
        : "Schedule dates saved atomically. Keep enforcement OFF until all buses are ready."});
  } catch (error) {
    console.error("Bulk schedule failed:", error.message);
    return res.status(409).json({success: false,
      message: error.message || "Schedule could not be updated. No partial batch saved."});
  }
});

// Create an authenticated order. Amount is calculated from Firestore, never trusted from Flutter.
app.post("/create-order", requireFirebaseUser, async (req, res) => {
  let reservationCreated = false;
  let reservationContext = null;
  let createdGatewayOrder = null;
  let orderRecordSaved = false;
  try {
    if (!dependenciesReady()) return res.status(503).json({ success: false, message: "Payment service is not fully configured." });
    const body = req.body || {};
    const bookingId = cleanString(body.bookingId, 40);
    const busId = cleanString(body.busId, 150);
    if (!bookingDomain.customerOrderIdAllowed(bookingId) || bookingDomain.isFixtureBus(busId)) return res.status(400).json({ success: false, message: "Invalid booking reference for online checkout." });
    const from = cleanString(body.from, 100); const to = cleanString(body.to, 100);
    const journeyDateString = cleanString(body.journeyDate, 10);
    const journeyDate = parseDate(journeyDateString);
    const boardingDateString = cleanString(body.boardingDate, 10);
    const isReturnTrip = body.isReturnTrip === true;
    const gender = cleanString(body.gender, 20).toLowerCase();
    const passengerName = cleanString(body.passengerName, 150);
    const contact = bookingContact(body);
    if (!contact) return res.status(400).json({ success: false, message: "Enter a valid passenger mobile number and email address." });
    const { mobile, email } = contact;
    const selectedSeats = Array.isArray(body.selectedSeats) ? [...new Set(body.selectedSeats.map((s) => cleanString(s, 40)).filter(Boolean))] : [];
    if (!bookingId || !busId || !from || !to || !journeyDate || !passengerName || !mobile || !["female", "male", "other"].includes(gender) || !selectedSeats.length || selectedSeats.length > 10) {
      return res.status(400).json({ success: false, message: "Booking details are incomplete or invalid." });
    }
    if (selectedSeats.some((s) => !/^[a-zA-Z0-9_-]+$/.test(s))) return res.status(400).json({ success: false, message: "One or more seat IDs are invalid." });
    const busRef = db.collection("buses").doc(busId);
    const busSnap = await busRef.get();
    if (!busSnap.exists) return res.status(400).json({ success: false, message: "Selected bus was not found." });
    const bus = busSnap.data();
    if (bookingDomain.isFixtureBus(busId, bus)) return res.status(409).json({ success: false, message: "Test bus is not eligible for customer checkout." });
    // Never trust isReturnTrip supplied by the browser. Derive its true value
    // from the immutable ordered stop sequence on the bus document.
    const route = canonicalRouteDirection(bus, from, to);
    if (!route || route.isReturnTrip !== isReturnTrip) {
      return res.status(400).json({ success: false,
        message: "Invalid route direction for the selected bus. Please search again." });
    }
    // Phase 3 opt-in: the backend derives the ORIGINAL trip date from an
    // APPROVED stop timetable, never trusting the customer's journey date.
    // Draft timings cannot authorize bookings; the global flag is OFF by default.
    let boardingContext = null;
    if (overnightBookingEnabled()) {
      if (!boardingDateString || !validLocalServiceDate(boardingDateString)) {
        return res.status(409).json({ success: false,
          message: "Update the app and select your actual boarding date before booking." });
      }
      boardingContext = resolveApprovedBoarding(bus, busId, from, to, boardingDateString);
      if (!boardingContext.ok || boardingContext.isReturnTrip !== isReturnTrip ||
          boardingContext.serviceDate !== journeyDateString) {
        return res.status(409).json({ success: false,
          message: "Boarding stop/date does not match the original bus journey. Please search again." });
      }
    } else if (body.boardingDate && body.boardingDate !== journeyDateString) {
      return res.status(409).json({ success: false,
        message: "Boarding date differs from the journey date. Please update the app before booking this stop." });
    }
    if (bookingClosedForPassenger(bus, journeyDate, isReturnTrip, boardingContext?.boardingAt)) {
  return res.status(409).json({
    success: false,
    message: "Booking is closed for this bus or it has already departed."
  });
}
    const fareBySeat = {};
    let totalRupees = 0;
    const busSeatsRef = busRef.collection("seats");
    const journeyKey = journeyKeyFor(busId, journeyDateString, isReturnTrip);
    const tripScheduleRef = db.collection("journeys").doc(journeyKey);
    if (tripScheduleEnforced() || boardingContext) {
      const tripSnap = await tripScheduleRef.get();
      if (!tripSnap.exists || !isPublishedTrip(tripSnap.data())) {
        return res.status(409).json({ success: false,
          message: "This bus is not scheduled on the selected date. Please select another date." });
      }
    }
    const journeySeatsRef = tripScheduleRef.collection("seats");
    const seatSnapshots = await Promise.all(selectedSeats.map((id) => busSeatsRef.doc(id).get()));
    const journeySnapshots = await Promise.all(selectedSeats.map((id) => journeySeatsRef.doc(id).get()));
    const pairIds = new Set();
    for (let i = 0; i < selectedSeats.length; i++) {
      const seatId = selectedSeats[i]; const seatSnap = seatSnapshots[i]; const journeySnap = journeySnapshots[i];
      if (!seatSnap.exists) return res.status(409).json({ success: false, message: `Seat ${seatId} does not exist on this bus.` });
      const seat = seatSnap.data(); const journey = journeySnap.exists ? journeySnap.data() : {};
      const status = String(journey.status || "available").toLowerCase();
      if (["booked", "blocked"].includes(status) || (status === "pendingpayment" && holdIsActive(journey))) return res.status(409).json({ success: false, message: `Seat ${seatId} is not available. Please select seats again.` });
      if ((status === "femaleonly" || journey.femaleOnly === true) && gender !== "female" && !isExpiredTemporaryHold(journey)) return res.status(409).json({ success: false, message: `Seat ${seatId} is reserved for female passengers.` });
      if (seat.blocked === true || String(seat.status || "").toLowerCase() === "blocked") return res.status(409).json({ success: false, message: `Seat ${seatId} is permanently blocked.` });
      const isSleeper = String(seat.seatType || "seater").toLowerCase() === "sleeper";
      const fare = routeFareFor(bus, from, to, isSleeper);
      if (!Number.isInteger(fare) || fare < 0) return res.status(400).json({ success: false, message: `Fare is not configured for ${from} to ${to}. Please contact the bus operator.` });
      fareBySeat[seatId] = fare; totalRupees += fare;
      const pairId = cleanString(seat.pairSeatId, 40); if (pairId) pairIds.add(pairId);
    }
    if (!Number.isSafeInteger(totalRupees) || totalRupees <= 0) return res.status(400).json({ success: false, message: "The calculated fare is invalid." });
    const clientTotal = body.clientTotal;
    if (typeof clientTotal !== "number" || !Number.isSafeInteger(clientTotal) || clientTotal !== totalRupees) {
      return res.status(409).json({ success: false, message: `The fare has changed. Current fare is ₹${totalRupees}. Please go back and review your booking.` });
    }
    // Female passenger booking may protect the paired seat; never override an already occupied/blocked pair.
    const protectedSeatIds = [];
    if (gender === "female") {
      for (const pairId of pairIds) {
        if (selectedSeats.includes(pairId)) continue;
        const pairSnap = await journeySeatsRef.doc(pairId).get();
        const pair = pairSnap.exists ? pairSnap.data() : {};
        const pairStatus = String(pair.status || "available").toLowerCase();
        if (!["booked", "blocked"].includes(pairStatus) && !(pairStatus === "pendingpayment" && holdIsActive(pair)) && !((pairStatus === "femaleonly" || pair.femaleOnly === true) && !isExpiredTemporaryHold(pair))) protectedSeatIds.push(pairId);
      }
    }
    const holdStartedAt = Timestamp.now();
    const holdExpiresAt = Timestamp.fromMillis(holdStartedAt.toMillis() + 15 * 60 * 1000);
    const bookingRef = db.collection("bookings").doc(bookingId);
    reservationContext = { bookingId, busId, gender, userId: req.firebaseUser.uid, journeyKey, selectedSeats, protectedSeatIds, holdExpiresAt };

    // Atomically claim all requested seats before creating the gateway order.
    let fareLockV2;
    const joinedPeers = await db.runTransaction(async (tx) => {
      const existingBooking = await tx.get(bookingRef);
      if (existingBooking.exists) throw new Error("This booking ID has already been used. Please retry checkout.");
      if(byTicketTools.staging())fareLockV2=await fareV2.lock(async p=>(await tx.get(db.doc(p))).data(),busId,totalRupees*100);
      const domainBusSnap = await tx.get(busRef);
      if (!domainBusSnap.exists || bookingDomain.isFixtureBus(busId, domainBusSnap.data())) throw new Error("Bus is not eligible for customer checkout.");
      const tripScheduleSnap = await tx.get(tripScheduleRef);
      require('./inventory-mode.cjs').assertLegacyWritable(tripScheduleSnap.exists ? tripScheduleSnap.data() : null);
      if ((tripScheduleEnforced() || boardingContext) && (!tripScheduleSnap.exists || !isPublishedTrip(tripScheduleSnap.data()))) {
        throw new Error("No bus service is published for this date. Payment has not started.");
      }
      const pairService=require('./group-release.cjs').femalePairs(db,tx,reservationContext);
      const joining=await pairService.claim();
      if (process.env.COUNTER_SERVER_V1_ENABLED === "true") {
        await require('./shared-inventory.cjs').assertOnlineClaim({tx,joining,busRef,bus,tripScheduleSnap,journeySeatsRef,
          publicRef:id=>publicSeatRef(journeyKey,id),selectedSeats,protectedSeatIds,gender,fareBySeat,
          fareFor:(fresh,t)=>routeFareFor(fresh,from,to,String(t.seatType||"seater").toLowerCase()==="sleeper"),
          closed:fresh=>bookingClosedForPassenger(fresh,journeyDate,isReturnTrip,boardingContext?.boardingAt)});
      }
      const selectedSnaps = {};
      const pairSnaps = {};
      for (const id of selectedSeats) {
        selectedSnaps[id] = await tx.get(journeySeatsRef.doc(id));
      }
      for (const id of protectedSeatIds) {
        pairSnaps[id] = await tx.get(journeySeatsRef.doc(id));
      }
      // Expiration alone does not establish that an order is safe to replace.
      for (const id of [...selectedSeats, ...protectedSeatIds]) {
        if(joining.has(id))continue;
        const privateRow = selectedSnaps[id] || pairSnaps[id];
        const publicRow = await tx.get(publicSeatRef(journeyKey, id));
        for (const snap of [privateRow, publicRow]) {
          if (!snap.exists) continue;
          const row = snap.data();
          if (String(row.status || '').trim().toLowerCase() === 'pendingpayment' ||
              ['seatLink','bookingId','protectedByBookingId','holdBookingId','holdUserId','holdExpiresAt','holdAttemptId'].some(k=>row[k]!=null))
            throw Error('Seat payment status pending. Please choose another seat.');
        }
      }
      for (const id of selectedSeats) {
        const current = selectedSnaps[id].exists ? selectedSnaps[id].data() : {};
        if (current.serverCounterVersion === 1) throw new Error("Seat controlled by counter booking; choose another seat.");
        const status = String(current.status || "available").toLowerCase();
        if (["booked", "blocked"].includes(status) || (status === "pendingpayment" && holdIsActive(current)) || ((status === "femaleonly" || current.femaleOnly === true) && gender !== "female" && !isExpiredTemporaryHold(current))) {
          throw new Error(`Seat ${id} was just taken by another customer or is unavailable. Please select again.`);
        }
        if ((status === "femaleonly" || current.femaleOnly === true) && gender !== "female" && !isExpiredTemporaryHold(current)) {
          throw new Error(`Seat ${id} is reserved for female passengers.`);
        }
      }
      for (const id of protectedSeatIds) {
        const current = pairSnaps[id].exists ? pairSnaps[id].data() : {};
        if (current.serverCounterVersion === 1) throw new Error("Paired seat controlled by counter booking.");
        const status = String(current.status || "available").toLowerCase();
        if (["booked", "blocked"].includes(status) || ((status === "femaleonly" || current.femaleOnly === true) && !isExpiredTemporaryHold(current)) || (status === "pendingpayment" && holdIsActive(current))) {
          throw new Error(`A paired seat (${id}) is no longer available. Please select seats again.`);
        }
      }
      for (const id of selectedSeats) {
        const seatLink = crypto.randomBytes(16).toString('hex');
        tx.set(journeySeatsRef.doc(id), {
          ...pairService.bind(id,seatLink,joining.get(id)),
          seatId: id, seatLink, status: "pendingPayment", holdBookingId: bookingId, holdUserId: req.firebaseUser.uid,
          holdExpiresAt, femaleOnly: FieldValue.delete(), protectedByBookingId: FieldValue.delete(),
          busId, journeyDate: Timestamp.fromDate(journeyDate),
        }, { merge: true });
        tx.set(publicSeatRef(journeyKey, id), {
          seatId: id, seatLink, status: "pendingPayment", holdExpiresAt, updatedAt: FieldValue.serverTimestamp(),
          femaleOnly: FieldValue.delete(),
        }, { merge: true });
      }
      for (const id of protectedSeatIds) {
        const seatLink = crypto.randomBytes(16).toString('hex');
        tx.set(journeySeatsRef.doc(id), {
          seatId: id, seatLink, status: "femaleOnly", femaleOnly: true, protectedByBookingId: bookingId,
          holdBookingId: bookingId, holdUserId: req.firebaseUser.uid, holdExpiresAt, busId,
          journeyDate: Timestamp.fromDate(journeyDate),
        }, { merge: true });
        tx.set(publicSeatRef(journeyKey, id), {
          seatId: id, seatLink, status: "femaleOnly", femaleOnly: true, holdExpiresAt,
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
      }
      // A sale was initiated; prevents an admin from silently unpublishing
      // this trip while its payment is in flight or after it has been sold.
      tx.set(tripScheduleRef, { salesStarted: true, lastSaleAttemptAt: FieldValue.serverTimestamp() }, { merge: true });
      return [...joining.values()].map(v=>v.b);
    });
    protectedSeatIds.push(...joinedPeers);
    reservationCreated = true;

// Razorpay Orders API has no documented expire_by parameter.
// The worker checks new, enrolled holds after 15 minutes.
// Important: an order may still be paid after that hold expires;
// such a captured payment goes to manual reconciliation, never an unverified booking.
const order = await razorpay.orders.create({
  amount: totalRupees * 100,
  currency: "INR",
  receipt: bookingId,
  partial_payment: false,
});

createdGatewayOrder = order;

await db.collection("razorpay_orders").doc(order.id).set({
  ...(fareLockV2?{fareLockV2}:{}),
  orderId: order.id,
  seatLinkVersion: 1,
  bookingId,
  userId: req.firebaseUser.uid,
  amount: order.amount,
  currency: order.currency,
  status: "created",
  verified: false,

  busId,
  busName: cleanString(bus.busName || bus.name || "Bus Yatra Bus", 150),
  from,
  to,
  journeyDate: journeyDateString,
  journeyKey,
  isReturnTrip,
  scheduleRequiredAtOrder: tripScheduleEnforced() || Boolean(boardingContext),
  // Immutable boarding metadata from validated approved stop timings.
  ...(boardingContext ? {
    boardingDate: boardingContext.boardingDate, boardingAt: boardingContext.boardingAt,
    dropoffDate: boardingContext.dropoffDate, dropoffAt: boardingContext.dropoffAt,
    timetableSchemaVersion: 2,
  } : {}),
  passengerName,
  mobile,
  email,
  gender,

  selectedSeats,
  fareBySeat,
  protectedSeatIds,
  total: totalRupees,
  busType: cleanString(bus.busType, 100),
  departureTime: boardingContext
    ? boardingContext.boardingTime : cleanString(bus.departureTime, 50),
  arrivalTime: boardingContext
    ? boardingContext.dropoffTime : cleanString(bus.arrivalTime, 50),

  holdExpiresAt,
  ...(holdRuntime ? {holdCheckAt:holdExpiresAt,holdStartedAt} : {}),
  createdAt: FieldValue.serverTimestamp(),
});

    orderRecordSaved = true;
    return res.status(200).json({ success: true, orderId: order.id, amount: order.amount, currency: order.currency, bookingId, total: totalRupees, ...(fareLockV2?{appFeePaise:fareLockV2.split.platformPaise}:{}), holdExpiresAt: holdExpiresAt.toDate().toISOString() });
  } catch (error) {
    console.error("Create order failed:", error.message);
    // If Razorpay created an order but Firestore failed to save its metadata,
    // persist a reconciliation record before releasing the reservation. The orderId
    // is not returned to Flutter on this failed request, so checkout cannot proceed
    // through this response; still keep an audit trail for operational recovery.
    if (createdGatewayOrder && !orderRecordSaved && db && reservationContext) {
      try {
        await db.collection("payment_recovery").doc(`order-create-${createdGatewayOrder.id}`).set({
          recoveryType: "gateway_order_metadata_save_failed",
          orderId: createdGatewayOrder.id,
          bookingId: reservationContext.bookingId,
          userId: reservationContext.userId,
          journeyKey: reservationContext.journeyKey,
          selectedSeats: reservationContext.selectedSeats,
          protectedSeatIds: reservationContext.protectedSeatIds,
          amount: createdGatewayOrder.amount,
          currency: createdGatewayOrder.currency,
          reason: cleanString(error.message, 500),
          status: "needs_review",
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
      } catch (recoveryError) {
        console.error("CRITICAL: gateway order recovery record could not be saved:", recoveryError.message);
      }
    }
    if (reservationCreated && reservationContext && db) {
      try {
        const journeySeatsRef = db.collection("journeys").doc(reservationContext.journeyKey).collection("seats");
        await db.runTransaction(async (tx) => {
          const migrationParent = await tx.get(db.collection("journeys").doc(reservationContext.journeyKey));
          require('./inventory-mode.cjs').assertLegacyWritable(migrationParent.exists ? migrationParent.data() : null);
          const svc=require('./group-release.cjs').femalePairs(db,tx,reservationContext);
          const linked=await svc.inspect();
          const refs = [...reservationContext.selectedSeats, ...reservationContext.protectedSeatIds].map((id) => journeySeatsRef.doc(id));
          const rows = [];
          for (const ref of refs) {
            const pub = publicSeatRef(reservationContext.journeyKey, ref.id);
            if(linked.others.has(ref.id))continue;
            const c = (await tx.get(ref)).data();
            const p = (await tx.get(pub)).data();
            if (!c13Matches(c,p,ref.id,reservationContext,reservationContext.protectedSeatIds.includes(ref.id)) ||
                !bookingDomain.ownsTemporaryHold(c,reservationContext)) {
              throw Error('Checkout seat ownership changed. Review the complete reservation.');
            }
            if(linked.seats.has(ref.id))continue;
            rows.push([ref,pub]);
          }
          svc.restore(linked);
          for (const [ref,pub] of rows) {
            tx.set(ref, {status:'available', seatLink:FieldValue.delete(), femaleOnly:FieldValue.delete(),
              protectedByBookingId:FieldValue.delete(), holdBookingId:FieldValue.delete(),
              holdUserId:FieldValue.delete(), holdExpiresAt:FieldValue.delete()}, {merge:true});
            tx.set(pub, {seatId:ref.id,status:'available',updatedAt:FieldValue.serverTimestamp()});
          }
        });
      } catch (releaseError) {
        console.error("Could not release failed checkout reservation:", releaseError.message);
      }
    }
    const conflict = /taken by another customer|no longer available|already been used|reserved for female/i.test(error.message || "");
    return res.status(conflict ? 409 : 500).json({ success: false, message: error.message || "Unable to create payment order." });
  }
});

// Verify gateway signature/captured payment, then create booking and update seats atomically on the server.

// Used by both the Checkout success callback and recovery of a missing
// callback after an in-Checkout retry, network interruption or dismissal.
// Recovery authenticates the booking owner and reads the payment from Razorpay;
// it does not trust a client-provided payment ID or payment status.
async function verifyCapturedPaymentAndBook(req, res, reconciliation = false) {
  let orderId = "";
  let paymentId = "";
  let savedOrder = null;
  let paymentCaptured = false;

  try {
    if (!dependenciesReady()) {
      return res.status(503).json({
        success: false,
        verified: false,
        bookingSaved: false,
        message: "Payment service is not fully configured.",
      });
    }

    const body = req.body || {};
    orderId = cleanString(reconciliation ? body.orderId : body.razorpay_order_id, 100);
    paymentId = cleanString(body.razorpay_payment_id, 100);
    let signature = cleanString(body.razorpay_signature, 200);

    if (reconciliation) {
      if (!orderId) {
        return res.status(400).json({ success: false, message: "Order ID is required." });
      }
      const recoveryOrderSnap = await db.collection("razorpay_orders").doc(orderId).get();
      if (!recoveryOrderSnap.exists) {
        return res.status(404).json({ success: false, message: "Payment order not found." });
      }
      const recoveryOrder = recoveryOrderSnap.data();
      if (recoveryOrder.userId !== req.firebaseUser.uid) {
        return res.status(403).json({ success: false, message: "This payment belongs to another account." });
      }

      if (!bookingDomain.legacyPaymentRecordAllowed(recoveryOrder)) return res.status(409).json({ success: false, bookingSaved: false, message: "Payment requires its original booking workflow. Do not pay again." });

      // Always check the gateway, including when the user's web callback was
      // lost or the order is already marked paid in Firestore.
      const [gatewayOrder, attempts] = await Promise.all([
        razorpay.orders.fetch(orderId),
        razorpay.orders.fetchPayments(orderId),
      ]);
      const payments = Array.isArray(attempts?.items) ? attempts.items : [];
      const captured = payments.filter((p) =>
        p && p.order_id === orderId && p.status === "captured" &&
        p.amount === recoveryOrder.amount && p.currency === "INR"
      );
      if (captured.length > 1) {
        return res.status(202).json({ success: false, paymentReview: true,
          bookingSaved: false, orderId,
          message: "Multiple captured payments need manual reconciliation. Do not pay again." });
      }
      if (captured.length === 0) {
        // Fail closed if the gateway thinks this order is paid but does not
        // return a matching captured payment, or authorization is pending.
        const hasAuthorized = payments.some((p) => p && p.order_id === orderId && p.status === "authorized");
        if (hasAuthorized || gatewayOrder.status === "paid" || recoveryOrder.status === "paid" || recoveryOrder.paymentCaptured === true) {
          return res.status(202).json({ success: false, paymentReview: true,
            bookingSaved: false, orderId,
            message: "Payment is processing or needs review. Do not pay again; check its status shortly." });
        }
        // Expiry evaluation is deliberately restricted to the isolated emulator.
        if (!holdIsActive(recoveryOrder) &&
            process.env.GCLOUD_PROJECT === 'demo-busyatra-combined' &&
            db.projectId === 'demo-busyatra-combined' &&
            process.env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:18789') {
          const decision = await require('./group-release.cjs')(db,recoveryOrder,{gatewayOrder,attempts},require('./inventory-mode.cjs').assertLegacyWritable);
          const released = ['released','already released'].includes(decision);
          return res.status(202).json({paymentReview:true,bookingSaved:false,mayRetry:false,holdReleased:released,
            message:released?'Seat hold ended. Check payment status before paying again.':'Payment needs review. Do not retry.'});
        }
        if (recoveryOrder.localHoldReleased === true || (!holdIsActive(recoveryOrder) && recoveryOrder.holdStartedAt)) {
          return res.status(202).json({ success:false, bookingSaved:false, paymentReview:true, mayRetry:false,
            holdReleased: recoveryOrder.localHoldReleased === true,
            message:"Hold expired. Check payment status before paying again." });
        }
        const mayRetry = recoveryOrder.status === "created" && holdIsActive(recoveryOrder);
        return res.status(200).json({ success: false, status: "unpaid", bookingSaved: false,
          paymentCaptured: false, mayRetry, orderId, amount: recoveryOrder.amount,
          message: mayRetry
            ? "No captured payment found yet. You can retry safely using the same Razorpay order."
            : "No captured payment found and the seat hold has expired. Select seats again after checking payment status." });
      }
      paymentId = cleanString(captured[0].id, 100);
      // An authenticated recovery uses the payment ID obtained directly from
      // Razorpay, so the normal verification path can be safely reused.
      signature = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
        .update(`${orderId}|${paymentId}`).digest("hex");
    }

    if (!orderId || !paymentId || !signature) {
      return res.status(400).json({
        success: false,
        verified: false,
        bookingSaved: false,
        message: "Payment verification data is incomplete.",
      });
    }

    const expectedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${orderId}|${paymentId}`)
      .digest("hex");

    if (!safeEqualHex(expectedSignature, signature)) {
      return res.status(400).json({
        success: false,
        verified: false,
        bookingSaved: false,
        message: "Payment signature verification failed.",
      });
    }

    const orderRef = db.collection("razorpay_orders").doc(orderId);
    const orderSnap = await orderRef.get();

    if (!orderSnap.exists) {
      return res.status(404).json({
        success: false,
        verified: false,
        bookingSaved: false,
        message: "Payment order record not found.",
      });
    }

    savedOrder = orderSnap.data();

    if (savedOrder.userId !== req.firebaseUser.uid) {
      return res.status(403).json({
        success: false,
        verified: false,
        bookingSaved: false,
        message: "This payment order belongs to another account.",
      });
    }

    if (!bookingDomain.legacyPaymentRecordAllowed(savedOrder)) return res.status(409).json({ success: false, bookingSaved: false, message: "Payment requires its original booking workflow. Do not pay again." });

    // Idempotent success: same payment must already have a saved booking.
    if (savedOrder.status === "paid" && savedOrder.paymentId === paymentId) {
      const existing = await db.collection("bookings")
        .doc(savedOrder.bookingId).get();

      if (
        existing.exists &&
        bookingDomain.legacyBookingAllowed(existing.data(), savedOrder.bookingId) &&
        existing.data().status === "confirmed" &&
        existing.data().razorpayPaymentId === paymentId
      ) {
        return res.status(200).json({
          success: true,
          verified: true,
          bookingSaved: true,
          alreadyConfirmed: true,
          bookingId: savedOrder.bookingId,
          orderId,
          paymentId,
          message: "Payment and booking are already confirmed.",
        });
      }

      // Paid order without a matching confirmed booking needs reconciliation.
      return res.status(202).json({
        success: false,
        verified: true,
        bookingSaved: false,
        paymentReview: true,
        bookingId: savedOrder.bookingId,
        orderId,
        message: "Payment is recorded, but booking confirmation needs review. Please do not pay again.",
      });
    }

    if (savedOrder.status !== "created") {
      return res.status(409).json({
        success: false,
        verified: false,
        bookingSaved: false,
        message: "Order is invalid or already processed.",
      });
    }

    const [gatewayOrder, payment] = await Promise.all([
      razorpay.orders.fetch(orderId),
      razorpay.payments.fetch(paymentId),
    ]);

    if (
      gatewayOrder.id !== orderId ||
      payment.order_id !== orderId ||
      gatewayOrder.currency !== "INR" ||
      payment.currency !== "INR" ||
      savedOrder.currency !== "INR" ||
      gatewayOrder.amount !== savedOrder.amount ||
      payment.amount !== savedOrder.amount ||
      payment.status !== "captured"
    ) {
      return res.status(400).json({
        success: false,
        verified: false,
        bookingSaved: false,
        message: "Captured payment amount, currency, or order does not match.",
      });
    }

    // From this point, payment is confirmed captured by Razorpay.
    paymentCaptured = true;

    const date = parseDate(savedOrder.journeyDate);
    if (!date) {
      throw new Error("Payment captured, but the saved journey date is invalid.");
    }

    if (
      !Array.isArray(savedOrder.selectedSeats) ||
      savedOrder.selectedSeats.length === 0 ||
      !savedOrder.bookingId ||
      !savedOrder.busId ||
      !savedOrder.journeyKey
    ) {
      throw new Error("Payment captured, but saved booking details are incomplete.");
    }

    const bookingRef = db.collection("bookings").doc(savedOrder.bookingId);
    const busRef = db.collection("buses").doc(savedOrder.busId);
    const journeySeatsRef = db.collection("journeys")
      .doc(savedOrder.journeyKey).collection("seats");
    const busSeatsRef = busRef.collection("seats");
    const seatIds = savedOrder.selectedSeats;
    const pairIds = [...new Set(savedOrder.protectedSeatIds || [])];

    const result = await db.runTransaction(async (tx) => {
      const currentOrderSnap = await tx.get(orderRef);

      if (!currentOrderSnap.exists) {
        throw new Error("Payment order record not found.");
      }

      if (currentOrderSnap.data().localHoldReleased === true)
        throw Error('Late capture after local release. Reconcile without issuing ticket.');
      const currentOrder = currentOrderSnap.data();
      if (!bookingDomain.legacyPaymentRecordAllowed(currentOrder)) throw new Error("Payment workflow changed; reconciliation required.");

      // Concurrent duplicate request: only accept if booking really exists.
      if (
        currentOrder.status === "paid" &&
        currentOrder.paymentId === paymentId
      ) {
        const existing = await tx.get(bookingRef);

        if (
          existing.exists &&
          bookingDomain.legacyBookingAllowed(existing.data(), savedOrder.bookingId) &&
          existing.data().status === "confirmed" &&
          existing.data().razorpayPaymentId === paymentId
        ) {
          return { alreadyDone: true };
        }

        throw new Error("Payment is marked paid but booking needs reconciliation.");
      }

      if (
        currentOrder.status !== "created" ||
        currentOrder.userId !== req.firebaseUser.uid
      ) {
        throw new Error("Payment order is no longer available.");
      }

      const existingBooking = await tx.get(bookingRef);
      if (existingBooking.exists) {
        throw new Error("Booking ID already exists; manual reconciliation is required.");
      }

      const busSnap = await tx.get(busRef);
      if (!busSnap.exists) {
        throw new Error("Bus no longer exists.");
      }

      const bus = busSnap.data();
      if (bookingClosedForPassenger(bus, date, savedOrder.isReturnTrip === true, savedOrder.boardingAt)) {
        throw new Error("Bus departure has passed or booking has closed.");
      }
      const scheduleSnap = await tx.get(db.collection("journeys").doc(savedOrder.journeyKey));
      require('./inventory-mode.cjs').assertLegacyWritable(scheduleSnap.exists ? scheduleSnap.data() : null);
      // Honor orders created while the operator was still in legacy setup mode;
      // otherwise enabling enforcement mid-checkout could strand captured funds.
      const orderRequiresSchedule = savedOrder.scheduleRequiredAtOrder === true;
      if (orderRequiresSchedule && (!scheduleSnap.exists || !isPublishedTrip(scheduleSnap.data()))) {
        throw new Error("Payment captured, but no published trip exists for this date. Manual refund/review required.");
      }

      const selectedBusSnaps = {};
      const selectedJourneySnaps = {};
      const linked=await require('./group-release.cjs').femalePairs(db,tx,savedOrder).inspect();
      const pairJourneySnaps = {};

      for (const id of seatIds) {
        selectedBusSnaps[id] = await tx.get(busSeatsRef.doc(id));
        selectedJourneySnaps[id] = await tx.get(journeySeatsRef.doc(id));
      }

      for (const id of pairIds) {
        pairJourneySnaps[id] = await tx.get(journeySeatsRef.doc(id));
      }
      for (const [ids, snapshots, paired] of [[seatIds,selectedJourneySnaps,false],[pairIds,pairJourneySnaps,true]]) {
        for (const id of ids) {
          if(paired&&linked.others.has(id))continue;
          const pub = await tx.get(publicSeatRef(savedOrder.journeyKey,id));
          if (!c13Matches(snapshots[id].data(),pub.data(),id,savedOrder,paired))
            throw Error('Seat ownership changed. Payment requires reconciliation.');
        }
      }

      // A captured payment may arrive after hold expiry. Confirm only when
      // the seat is STILL reserved by this exact order/user and has not been
      // reclaimed. Expiry alone is not a reason to reject a paid customer.
      for (const id of seatIds) {
        const busSeatSnap = selectedBusSnaps[id];
        const journeySnap = selectedJourneySnaps[id];

        if (!busSeatSnap.exists || !journeySnap.exists) {
          throw new Error(`Seat ${id} is missing.`);
        }

        const seat = busSeatSnap.data();
        const journey = journeySnap.data();

        if (
          String(journey.status || "").toLowerCase() !== "pendingpayment" ||
          journey.holdBookingId !== savedOrder.bookingId ||
          journey.holdUserId !== savedOrder.userId ||
          seat.blocked === true ||
          String(seat.status || "").toLowerCase() === "blocked"
        ) {
          throw new Error(`Seat ${id} reservation is expired or changed.`);
        }

        if (
          (journey.femaleOnly === true ||
            String(journey.status || "").toLowerCase() === "femaleonly") &&
          savedOrder.gender !== "female"
        ) {
          throw new Error(`Seat ${id} is reserved for female passengers.`);
        }
      }

      // A protected paired seat must still be held by this booking.
      for (const id of pairIds) {
        if (seatIds.includes(id)) {
          throw new Error(`Invalid paired-seat configuration for seat ${id}.`);
        }

        if(linked.others.has(id))continue;
        const snap = pairJourneySnaps[id];
        if (!snap.exists) {
          throw new Error(`Protected paired seat ${id} is missing.`);
        }

        const pair = snap.data();

        if (
          savedOrder.gender !== "female" ||
          String(pair.status || "").toLowerCase() !== "femaleonly" ||
          pair.femaleOnly !== true ||
          pair.protectedByBookingId !== savedOrder.bookingId ||
          pair.holdBookingId !== savedOrder.bookingId ||
          pair.holdUserId !== savedOrder.userId
        ) {
          throw new Error(`Protected paired seat ${id} reservation is expired or changed.`);
        }
      }

      const bookingDate = Timestamp.fromDate(date);

      if(currentOrder.bookingId!==savedOrder.bookingId||currentOrder.busId!==savedOrder.busId||currentOrder.total!==savedOrder.total)throw Error('Order changed');
      const fareFields=fareV2.issue(tx,db,currentOrder,orderId,paymentId);
      tx.set(bookingRef, {
        bookingId: savedOrder.bookingId,
        ...fareFields,
        bookingType: "online",
        seatLinkVersion: 1,
        userId: savedOrder.userId,
        ...storedContact(savedOrder),
        busId: savedOrder.busId,
        busName: savedOrder.busName,
        from: savedOrder.from,
        to: savedOrder.to,
        isReturnTrip: savedOrder.isReturnTrip === true,
        passengerName: savedOrder.passengerName,
        gender: savedOrder.gender,
        selectedSeats: seatIds,
        protectedSeatIds: pairIds,
        total: savedOrder.total,
        paymentMethod: "Razorpay",
        paymentStatus: "paid",
        razorpayOrderId: orderId,
        razorpayPaymentId: paymentId,
        status: "confirmed",
        busType: savedOrder.busType,
        departureTime: savedOrder.departureTime,
        arrivalTime: savedOrder.arrivalTime,
        journeyDate: bookingDate,
        journeyDateString: savedOrder.journeyDate,
        // Used for ticket boarding day, cancellation refund and departure cutoff.
        ...(savedOrder.boardingAt ? {
          boardingDate: savedOrder.boardingDate, boardingAt: savedOrder.boardingAt,
          dropoffDate: savedOrder.dropoffDate, dropoffAt: savedOrder.dropoffAt,
          timetableSchemaVersion: savedOrder.timetableSchemaVersion,
        } : {}),
        createdAt: FieldValue.serverTimestamp(),
      });

      for (const id of seatIds) {
        tx.set(journeySeatsRef.doc(id), {
          seatId: id,
          status: "booked",
          bookingId: savedOrder.bookingId,
          bookingType: "online",
          customerName: savedOrder.passengerName,
          customerMobile: savedOrder.mobile,
          gender: savedOrder.gender,
          femaleBooked: savedOrder.gender === "female",
          paymentMethod: "Razorpay",
          paymentStatus: "paid",
          razorpayPaymentId: paymentId,
          journeyDate: bookingDate,
          createdAt: FieldValue.serverTimestamp(),
          holdBookingId: FieldValue.delete(),
          holdUserId: FieldValue.delete(),
          holdExpiresAt: FieldValue.delete(),
        }, { merge: true });

        tx.set(publicSeatRef(savedOrder.journeyKey, id), {
          seatId: id,
          status: "booked",
          femaleOnly: FieldValue.delete(),
          holdExpiresAt: FieldValue.delete(),
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
      }

      for (const id of pairIds) {
        if(linked.others.has(id))continue;
        tx.set(journeySeatsRef.doc(id), {
          status: "femaleOnly",
          femaleOnly: true,
          holdBookingId: FieldValue.delete(),
          holdUserId: FieldValue.delete(),
          holdExpiresAt: FieldValue.delete(),
        }, { merge: true });

        tx.set(publicSeatRef(savedOrder.journeyKey, id), {
          seatId: id,
          status: "femaleOnly",
          femaleOnly: true,
          holdExpiresAt: FieldValue.delete(),
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
      }

      tx.update(orderRef, {
        verified: true,
        status: "paid",
        paymentId,
        verifiedAt: FieldValue.serverTimestamp(),
        bookingSaved: true,
        paymentReview: false,
      });

      return { alreadyDone: false };
    });

    return res.status(200).json({
      success: true,
      verified: true,
      bookingSaved: true,
      alreadyConfirmed: result.alreadyDone === true,
      bookingId: savedOrder.bookingId,
      orderId,
      paymentId,
      message: result.alreadyDone
        ? "Payment and booking are already confirmed."
        : "Payment verified and booking confirmed.",
    });
  } catch (error) {
    console.error("Payment verification/booking failed:", error.message);

    // Payment captured but booking transaction failed: persist a review record.
    if (paymentCaptured && db && orderId && savedOrder) {
      const reviewData = {
        orderId,
        paymentId,
        bookingId: savedOrder.bookingId || "",
        userId: savedOrder.userId || "",
        busId: savedOrder.busId || "",
        journeyKey: savedOrder.journeyKey || "",
        selectedSeats: Array.isArray(savedOrder.selectedSeats)
          ? savedOrder.selectedSeats
          : [],
        total: savedOrder.total ?? null,
        reason: cleanString(error.message, 500),
        status: "needs_review",
        updatedAt: FieldValue.serverTimestamp(),
      };

      try {
        // Commit once. Do not re-open a resolved review on replay.
        await db.runTransaction(async tx=>{
          const orderRef=db.doc("razorpay_orders/"+orderId);
          const reviewRef=db.doc("payment_recovery/"+orderId);
          const watchRef=db.doc("expiry_watch/"+orderId);
          const current=(await tx.get(orderRef)).data();
          const prior=(await tx.get(reviewRef)).data();
          const watch=(await tx.get(watchRef)).data();
          if(!current || current.orderId!==orderId || !paymentId ||
             current.status!=="created" || current.verified!==false || current.bookingSaved ||
             current.amount!==savedOrder.amount || current.currency!=="INR" ||
             !["userId","bookingId","journeyKey","busId"].every(k=>current[k]&&current[k]===savedOrder[k]) ||
             JSON.stringify(current.selectedSeats)!==JSON.stringify(savedOrder.selectedSeats) ||
             (current.paymentId && current.paymentId!==paymentId))
            throw Error("Review identity conflict");
          const late=current.localHoldReleased===true;
          if(late && (!watch||watch.orderId!==orderId||watch.bookingId!==current.bookingId))
            throw Error("Missing or changed release record");
          if(prior){
            if(prior.orderId===orderId && prior.paymentId===paymentId && prior.bookingId===current.bookingId &&
               prior.userId===current.userId && current.paymentId===paymentId && current.paymentCaptured===true &&
               (!late || (watch.paymentId===paymentId && watch.state==="capture_recorded")))return;
            throw Error("Existing recovery needs reconciliation");
          }
          if(current.recoveryStatus || current.paymentCaptured || current.paymentReview ||
             (late && watch.state!=="monitor_late_payment")) throw Error("Inconsistent recovery state");
          tx.create(reviewRef,{...reviewData,createdAt:FieldValue.serverTimestamp()});
          tx.update(orderRef,{paymentCaptured:true,paymentId,paymentReview:true,bookingSaved:false,
             recoveryStatus:"needs_review",recoveryReason:reviewData.reason,updatedAt:FieldValue.serverTimestamp()});
          if(late)tx.update(watchRef,{state:"capture_recorded",paymentId,updatedAt:FieldValue.serverTimestamp()});
        });
      } catch (recoveryError) {
        return res.status(503).json({success:false,bookingSaved:false,paymentReview:true,
          reviewPersisted:false,message:"Payment needs review. Do not pay again."});
      }
      return res.status(202).json({
        success:false, verified:true, reviewPersisted:true,
        bookingSaved: false,
        paymentReview: true,
        bookingId: savedOrder.bookingId || "",
        orderId,
        paymentId,
        message: "Payment was captured, but booking confirmation needs review. Please do not pay again; contact support.",
      });
    }

    return res.status(409).json({
      success: false,
      verified: false,
      bookingSaved: false,
      message: error.message || "Unable to verify payment.",
    });
  }
}

app.post("/verify-payment", requireFirebaseUser, (req, res) =>
  verifyCapturedPaymentAndBook(req, res, false));
app.post("/reconcile-payment", requireFirebaseUser, (req, res) =>
  verifyCapturedPaymentAndBook(req, res, true));

// One-time admin migration: copy only safe availability fields from legacy journey seats.
require('./service.cjs').register(app,db,auth);
app.post("/admin/migrate-seat-status", requireFirebaseUser, async (_req,res) => res.status(409).json({success:false,message:"Legacy bulk seat migration disabled in guarded candidate."}));

// Returns an estimate only. It neither cancels a booking nor starts a refund.
app.post("/cancellation-quote", requireFirebaseUser, async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    if (!db || !auth) return res.status(503).json({ success: false, message: "Database unavailable." });
    const bookingId = cleanString(req.body?.bookingId, 80);
    if (!bookingId) return res.status(400).json({ success: false, message: "Booking ID required." });
    const snap = await db.collection("bookings").doc(bookingId).get();
    if (!snap.exists) return res.status(404).json({ success: false, message: "Booking not found." });
    const booking = snap.data();
    const userSnap = await db.collection("users").doc(req.firebaseUser.uid).get();
    const isAdmin = userSnap.exists && userSnap.data()?.role === "admin";
    if (booking.userId !== req.firebaseUser.uid && !isAdmin) {
      return res.status(403).json({ success: false, message: "Cannot access this booking." });
    }
    if (!bookingDomain.legacyBookingAllowed(booking, bookingId)) return res.status(409).json({ success: false, message: "Use the original segment booking workflow." });
    if (String(booking.status || "").toLowerCase() !== "confirmed") {
      return res.status(409).json({ success: false, message: "Only confirmed bookings can be cancelled." });
    }
    const busId = cleanString(booking.busId, 150);
    const dateRaw = booking.journeyDate;
    const date = dateRaw?.toDate ? dateRaw.toDate() : new Date(dateRaw);
    if (!busId || !Number.isFinite(date.getTime())) {
      return res.status(409).json({ success: false, message: "Journey details are incomplete. Contact support." });
    }
    const busSnap = await db.collection("buses").doc(busId).get();
    const bus = busSnap.exists ? busSnap.data() : {};
    if (!isAdmin && bookingClosedForPassenger(bus, date, booking.isReturnTrip === true, booking.boardingAt)) {
      return res.status(403).json({ success: false, message: "Cancellation is closed for this journey." });
    }
    if(booking.bookingId!==bookingId&&booking.farePolicyV2)throw Error('Booking mismatch');
    const quote = await fareV2.quote(db,null,booking,cancellationQuoteFor(booking, bus, date));
    return res.status(200).json({
      success: true, bookingId,
      refundStatus: quote.refundStatus,
      refundAmountPaise: quote.refundAmountPaise,
      refundPercentage: quote.refundPercentage,
      ...(quote.allocation?{farePolicyV2:true,busId:booking.busId,appFeePaise:quote.allocation.platformPaise,refundBasePaise:quote.paidAmountPaise-quote.allocation.platformPaise}:{}),
      paymentMethod: quote.onlinePaid ? "Razorpay" : String(booking.paymentMethod || "Other"),
      warning: quote.refundStatus === "needs_review"
        ? "Payment/refund fields are incomplete. Cancellation will require manual refund review."
        : quote.refundStatus === "not_eligible"
          ? "No refund is due under the cancellation rules."
          : "Refund is an estimate. Final eligibility is recalculated when you confirm. Razorpay processing is separate from booking cancellation.",
    });
  } catch (error) {
    console.error("Cancellation quote failed:", error.message);
    return res.status(500).json({ success: false, message: "Unable to calculate refund estimate. Contact support before cancellation." });
  }
});

// Authenticated cancellation + automatic partial Razorpay refund.
// A Firestore claim prevents repeat initiation. If the gateway outcome is uncertain,
// status becomes needs_review and is NEVER retried automatically.
app.post("/cancel-booking", requireFirebaseUser, async (req, res) => {
  try {
    if (!db || !auth) return res.status(503).json({ success: false, message: "Database service is not configured." });
    const bookingId = cleanString((req.body || {}).bookingId, 80);
    if (!bookingId) return res.status(400).json({ success: false, message: "Booking ID is required." });
    const bookingRef = db.collection("bookings").doc(bookingId);
    const refundRef = db.collection("refunds").doc(`${bookingId}_cancellation`);

    const outcome = await db.runTransaction(async (tx) => {
      const bookingSnap = await tx.get(bookingRef);
      if (!bookingSnap.exists) throw new Error("Booking not found.");
      const booking = bookingSnap.data();
      if (booking.serverCounterVersion === 1) throw new Error("Use server counter cancellation.");
      const userSnap = await tx.get(db.collection("users").doc(req.firebaseUser.uid));
      const isAdmin = userSnap.exists && userSnap.data().role === "admin";
      if (booking.userId !== req.firebaseUser.uid && !isAdmin) throw new Error("You cannot cancel this booking.");
      if (!bookingDomain.legacyBookingAllowed(booking, bookingId)) throw new Error("Use the original segment booking workflow.");
      const refundSnap = await tx.get(refundRef);
      if (String(booking.status || "").toLowerCase() === "cancelled") {
        return { alreadyCancelled: true, refundStatus: refundSnap.exists ? refundSnap.data().status : "not_created", refundAmountPaise: refundSnap.exists ? refundSnap.data().refundAmountPaise : 0 };
      }
      if (String(booking.status || "").toLowerCase() !== "confirmed") throw new Error("Only confirmed bookings can be cancelled.");
      if (refundSnap.exists) throw new Error("A cancellation/refund request already exists. Please contact support; do not retry.");

      const busId = cleanString(booking.busId, 150);
      const dateValue = booking.journeyDate;
      const date = dateValue?.toDate ? dateValue.toDate() : (dateValue instanceof Date ? dateValue : new Date(dateValue));
      if (!busId || !Number.isFinite(date.getTime())) throw new Error("Booking route or date is missing.");
      const busRef = db.collection("buses").doc(busId);
      const busSnap = await tx.get(busRef);
      const bus = busSnap.exists ? busSnap.data() : {};
      const yyyy = /^\d{4}-\d{2}-\d{2}$/.test(String(booking.journeyDateString || ""))
        ? booking.journeyDateString
        : new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
      const journeyKey = journeyKeyFor(busId, yyyy, booking.isReturnTrip === true);
      if (booking.journeyKey != null && booking.journeyKey !== journeyKey) throw new Error("Booking journey evidence mismatch. Contact support.");
      const migrationParent = await tx.get(db.collection("journeys").doc(journeyKey));
      require('./inventory-mode.cjs').assertLegacyWritable(migrationParent.exists ? migrationParent.data() : null);
      const seatCollection = db.collection("journeys").doc(journeyKey).collection("seats");
      const selected = Array.isArray(booking.selectedSeats) ? booking.selectedSeats.map((x) => cleanString(x, 40)).filter(Boolean) : [];
      const protectedIds = Array.isArray(booking.protectedSeatIds) ? booking.protectedSeatIds.map((x) => cleanString(x, 40)).filter(Boolean) : [];
      const ids = [...new Set([...selected, ...protectedIds])];
      const refs = ids.map((id) => seatCollection.doc(id));
      const seatSnaps = [];
      for (const ref of refs) seatSnaps.push(await tx.get(ref));
      if (!selected.length || ids.length !== selected.length + protectedIds.length) throw Error('Invalid cancellation seat list.');
      const svc=require('./group-release.cjs').femalePairs(db,tx,{...booking,bookingId,journeyKey,selectedSeats:selected,protectedSeatIds:protectedIds});
      const linked=booking.bookingType==='online'&&booking.seatLinkVersion===1?await svc.inspect(true):{others:new Set(),seats:new Map()};
      if (booking.bookingType === 'online' && booking.seatLinkVersion == null) {
        await require('./legacy-paid.cjs')(tx,db,booking,bookingId,journeyKey,selected,protectedIds,seatSnaps);
      } else {
        for (const [i,id] of ids.entries()) {
          if(linked.others.has(id))continue;
          const p = (await tx.get(publicSeatRef(journeyKey,id))).data(), c = seatSnaps[i].data();
          if (booking.bookingType === 'online') {
            if (booking.seatLinkVersion !== 1 || !c13Matches(c,p,id,{bookingId},protectedIds.includes(id),true))
              throw Error('Seat ownership changed. Cancellation requires review.');
          } else if (c?.bookingType === 'online' || [c,p].some(row =>
            ['seatLink','holdUserId','holdBookingId','holdAttemptId','holdExpiresAt'].some(k=>row?.[k]!=null))) {
            throw Error('Seat reserved. Cancellation requires review.');
          }
        }
      }

      if(booking.bookingId!==bookingId&&booking.farePolicyV2)throw Error('Booking mismatch');
      const quote = await fareV2.quote(db,tx,booking,cancellationQuoteFor(booking, bus, date));
      const { paymentId, paidAmountPaise, onlinePaid, departure,
        refundStatus, refundAmountPaise, refundPercentage } = quote;

      // Preserve the app's existing rule: customers cannot cancel after departure; admin may override.
      if (!isAdmin && bookingClosedForPassenger(bus, date, booking.isReturnTrip === true, booking.boardingAt)) throw new Error("Cancellation is closed because the bus has departed or booking is manually closed.");

      const restoredPairs = await require('./pair-policy.cjs').context(db,tx,'journeys/'+journeyKey)
        .restore({...booking,selectedSeats:selected,protectedSeatIds:protectedIds},FieldValue.serverTimestamp());
      svc.restore(linked);
      for(const id of [...linked.seats.keys(),...linked.others])restoredPairs.set(id,true);
      fareV2.commit(db,tx,booking,quote,req.body);
      tx.update(bookingRef, {
        status: "cancelled", cancelledAt: FieldValue.serverTimestamp(),
        refundStatus, refundAmountPaise, refundPercentage,
      });
      if (onlinePaid) {
        tx.create(refundRef, {
          bookingId, userId: booking.userId, paymentId, paidAmountPaise,
          refundAmountPaise, refundPercentage, currency: "INR",
          status: refundStatus, mode: "automatic_with_manual_review_fallback",
          reason: "booking_cancellation", policyVersion: quote.allocation?"app_first_v2":"cancellation_v1_90_50_0",
          departureAt: departure ? Timestamp.fromDate(departure) : null,
          createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
          note: departure ? (refundAmountPaise > 0 ? "Refund initiation claimed; gateway result pending." : "No refund due under the cancellation policy.") : "Departure time unavailable; manual review required. No gateway request sent.",
        });
      }
      refs.forEach((ref, i) => {
        if (!seatSnaps[i].exists || restoredPairs.has(ids[i])) return;
        const seat = seatSnaps[i].data();
        if (selected.includes(ids[i]) && String(seat.status || "").toLowerCase() === "booked" && seat.bookingId === bookingId) {
          tx.set(ref, { status: "available", seatLink: FieldValue.delete(), bookingId: FieldValue.delete(), bookingType: FieldValue.delete(), femaleOnly: FieldValue.delete(), protectedByBookingId: FieldValue.delete(), customerName: FieldValue.delete(), customerMobile: FieldValue.delete(), gender: FieldValue.delete(), femaleBooked: FieldValue.delete(), paymentMethod: FieldValue.delete(), paymentStatus: FieldValue.delete(), razorpayPaymentId: FieldValue.delete(), journeyDate: FieldValue.delete(), createdAt: FieldValue.delete() }, { merge: true });
          tx.set(publicSeatRef(journeyKey, ids[i]), { seatId: ids[i], status: "available", seatLink: FieldValue.delete(), femaleOnly: FieldValue.delete(), holdExpiresAt: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        } else if (protectedIds.includes(ids[i]) && String(seat.status || "").toLowerCase() === "femaleonly" && seat.protectedByBookingId === bookingId) {
          tx.set(ref, { status: "available", seatLink: FieldValue.delete(), femaleOnly: FieldValue.delete(), protectedByBookingId: FieldValue.delete(), bookingType: FieldValue.delete(), busId: FieldValue.delete(), journeyDate: FieldValue.delete(), createdAt: FieldValue.delete() }, { merge: true });
          tx.set(publicSeatRef(journeyKey, ids[i]), { seatId: ids[i], status: "available", seatLink: FieldValue.delete(), femaleOnly: FieldValue.delete(), holdExpiresAt: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        }
      });
      return { alreadyCancelled: false, refundStatus, refundAmountPaise, paymentId, refundPercentage, v2:!!quote.allocation };
    });

    if (outcome.alreadyCancelled) {
      return res.status(200).json({ success: true, alreadyCancelled: true, refundStatus: outcome.refundStatus, refundAmountPaise: outcome.refundAmountPaise || 0, message: "Booking was already cancelled. Existing refund status has been preserved; no second refund was sent." });
    }

    if (outcome.refundStatus === "initiating") {
      if (!razorpay) {
        await refundRef.set({ status: "pending_review", note: "Razorpay is not configured; manual review required.", updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        await bookingRef.set({ refundStatus: "pending_review" }, { merge: true });
        return res.status(200).json({ success: true, refundStatus: "pending_review", refundAmountPaise: outcome.refundAmountPaise, message: "Booking cancelled. Refund requires manual review because the gateway is unavailable." });
      }
      try {
        const gatewayRefund = await razorpay.payments.refund(outcome.paymentId, {
          amount: outcome.refundAmountPaise,
          speed: "normal",
          notes: { bookingId, reason: "booking_cancellation", policyVersion: outcome.v2?"app_first_v2":"cancellation_v1_90_50_0" },
        });
        const gatewayStatus = String(gatewayRefund.status || "").toLowerCase();
        const mappedStatus = gatewayStatus === "processed" ? "successful" : gatewayStatus === "failed" ? "failed" : "processing";
        await refundRef.set({ status: mappedStatus, razorpayRefundId: gatewayRefund.id || null, gatewayStatus: gatewayStatus || "unknown", gatewayResponse: { id: gatewayRefund.id || null, status: gatewayStatus || "unknown", amount: gatewayRefund.amount ?? outcome.refundAmountPaise }, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        await bookingRef.set({ refundStatus: mappedStatus, razorpayRefundId: gatewayRefund.id || null }, { merge: true });
        return res.status(200).json({ success: true, alreadyCancelled: false, refundStatus: mappedStatus, refundAmountPaise: outcome.refundAmountPaise, refundPercentage: outcome.refundPercentage, razorpayRefundId: gatewayRefund.id || null, message: mappedStatus === "successful" ? "Booking cancelled and refund processed by Razorpay." : "Booking cancelled. Refund request accepted by Razorpay and is being processed." });
      } catch (gatewayError) {
        console.error("Razorpay refund initiation failed or outcome is uncertain:", gatewayError.message);
        await refundRef.set({ status: "needs_review", gatewayError: cleanString(gatewayError.message, 500), updatedAt: FieldValue.serverTimestamp(), note: "Gateway outcome may be uncertain. Automatic retry is disabled to prevent duplicate refunds; reconcile in Razorpay Dashboard." }, { merge: true });
        await bookingRef.set({ refundStatus: "needs_review" }, { merge: true });
        return res.status(200).json({ success: true, refundStatus: "needs_review", refundAmountPaise: outcome.refundAmountPaise, message: "Booking cancelled, but refund initiation needs manual verification in Razorpay Dashboard. Do not retry automatically." });
      }
    }

    const msg = cancellationStatusMessage(outcome.refundStatus);
    return res.status(200).json({ success: true, alreadyCancelled: false, refundStatus: outcome.refundStatus, refundAmountPaise: outcome.refundAmountPaise || 0, refundPercentage: outcome.refundPercentage || 0, message: msg });
  } catch (error) {
    console.error("Cancellation failed:", error.message);
    const message = error.message || "Unable to cancel booking.";
    const status = /cannot cancel/i.test(message) ? 403 : /not found/i.test(message) ? 404 : 409;
    return res.status(status).json({ success: false, message });
  }
});


// Read-only reconciliation: safely refresh status of an existing Razorpay refund.
// NEVER creates/retries a refund, preventing duplicate credits after timeouts.
app.post("/refund-status", requireFirebaseUser, async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    if (!db || !auth) return res.status(503).json({ success: false, message: "Database unavailable." });
    const bookingId = cleanString(req.body?.bookingId, 80);
    if (!bookingId) return res.status(400).json({ success: false, message: "Booking ID required." });
    const bookingRef = db.collection("bookings").doc(bookingId);
    const bookingSnap = await bookingRef.get();
    if (!bookingSnap.exists) return res.status(404).json({ success: false, message: "Booking not found." });
    const booking = bookingSnap.data();
    const userSnap = await db.collection("users").doc(req.firebaseUser.uid).get();
    const isAdmin = userSnap.exists && userSnap.data()?.role === "admin";
    if (booking.userId !== req.firebaseUser.uid && !isAdmin) {
      return res.status(403).json({ success: false, message: "Cannot access this booking." });
    }
    if (!bookingDomain.legacyBookingAllowed(booking, bookingId)) return res.status(409).json({ success: false, message: "Use the original segment booking workflow." });
    if (String(booking.status || "").toLowerCase() !== "cancelled") {
      return res.status(409).json({ success: false, message: "Booking is not cancelled." });
    }
    const refundRef = db.collection("refunds").doc(`${bookingId}_cancellation`);
    const refundSnap = await refundRef.get();
    const refund = refundSnap.exists ? refundSnap.data() : null;
    let status = String(refund?.status || booking.refundStatus || "not_created");
    const amountPaise = Math.max(0, Number(refund?.refundAmountPaise ?? booking.refundAmountPaise ?? 0) || 0);
    const refundId = cleanString(refund?.razorpayRefundId || booking.razorpayRefundId, 120);
    const paymentMethod = String(booking.paymentMethod || "").toLowerCase();
    const hadRazorpayPayment = String(booking.paymentStatus || "").toLowerCase() === "paid" &&
      (paymentMethod === "razorpay" || Boolean(booking.razorpayOrderId));
    if (!refund && hadRazorpayPayment && ["not_created", "not_applicable"].includes(status)) {
      // Older app versions may have cancelled an online booking without a
      // refund record. Never silently report such a case as no refund due.
      // A human must check the actual cancellation time and gateway refunds.
      status = "needs_review";
      await bookingRef.set({ refundStatus: "needs_review" }, { merge: true });
    }

    if (razorpay && refundId) {
      try {
        const gateway = await razorpay.refunds.fetch(refundId);
        const gatewayPaymentId = cleanString(gateway?.payment_id, 120);
        const recordedPaymentId = cleanString(refund?.paymentId || booking.razorpayPaymentId || booking.paymentId, 120);
        const gatewayAmount = Number(gateway?.amount);
        // Do not accept data from a different payment or an unexpected refund amount.
        // Only mirror gateway details when refund ID, payment and amount match.
        let verifiedGatewayDetails = null;
        if (gateway?.id !== refundId || (recordedPaymentId && gatewayPaymentId !== recordedPaymentId)
            || !Number.isFinite(gatewayAmount) || gatewayAmount !== amountPaise) {
          status = "needs_review";
        } else {
          const gatewayStatus = String(gateway?.status || "").toLowerCase();
          status = gatewayStatus === "processed" ? "successful"
            : gatewayStatus === "failed" ? "failed"
            : ["pending", "created"].includes(gatewayStatus) ? "processing" : "needs_review";
          verifiedGatewayDetails = {
            gatewayStatus: gatewayStatus || "unknown",
            gatewayResponse: {
              id: gateway.id,
              status: gatewayStatus || "unknown",
              amount: gatewayAmount,
            },
          };
        }
        if (refund) {
          await refundRef.set({
            status,
            ...(verifiedGatewayDetails || {}),
            checkedAt: FieldValue.serverTimestamp(),
          }, { merge: true });
        }
        await bookingRef.set({ refundStatus: status }, { merge: true });
      } catch (error) {
        console.error("Refund status gateway lookup failed:", error.message);
        // Preserve last known state; do not invent success or initiate another refund.
      }
    }
    return res.status(200).json({ success: true, bookingId, refundStatus: status,
      refundAmountPaise: amountPaise, refundPercentage: refund?.refundPercentage ?? booking.refundPercentage ?? 0,
      message: cancellationStatusMessage(status),
    });
  } catch (error) {
    console.error("Refund status check failed:", error.message);
    return res.status(500).json({ success: false, message: "Unable to verify refund status. Contact support." });
  }
});

const PORT = process.env.PORT || 3000;
const counterOptions={db,authMiddleware:requireFirebaseUser,enabled:()=>process.env.COUNTER_SERVER_V1_ENABLED==='true',agentEnabled:()=>process.env.AGENT_SERVER_V1_ENABLED==='true',ownerEnabled:()=>process.env.ORIGINAL_OWNER_COUNTER_ENABLED==='true',scheduleRequired:tripScheduleEnforced,overnight:overnightBookingEnabled};
require('./counter-writer.cjs').register(app,counterOptions);
require('./agent-read.cjs').register(app,counterOptions);
require('./cash-request.cjs').register(app,counterOptions);
require('./original-accounting.cjs').register(app,{db,authMiddleware:requireFirebaseUser,enabled:()=>process.env.ORIGINAL_ACCOUNTING_ENABLED==='true',superAdminUids:()=>String(process.env.ORIGINAL_SUPER_ADMIN_UIDS||'').split(',').map(x=>x.trim()).filter(Boolean)});
require('./original-boarding.cjs').register(app,{...counterOptions,enabled:()=>process.env.ORIGINAL_BOARDING_ENABLED==='true',counterEnabled:counterOptions.enabled,superAdminUids:()=>String(process.env.ORIGINAL_SUPER_ADMIN_UIDS||'').split(',').map(x=>x.trim()).filter(Boolean)});
require('./staff-management.cjs').register(app,{db,authMiddleware:requireFirebaseUser,enabled:()=>process.env.ORIGINAL_STAFF_MANAGEMENT_ENABLED==='true',superAdminUids:()=>String(process.env.ORIGINAL_SUPER_ADMIN_UIDS||'').split(',').map(x=>x.trim()).filter(Boolean),identity:uid=>auth.getUser(uid)});
require('./staff-directory.cjs').register(app,{db,authMiddleware:requireFirebaseUser,enabled:()=>process.env.ORIGINAL_STAFF_MANAGEMENT_ENABLED==='true',superAdminUids:()=>String(process.env.ORIGINAL_SUPER_ADMIN_UIDS||'').split(',').map(x=>x.trim()).filter(Boolean),identity:uid=>auth.getUser(uid)});
require('./original-chart.cjs').register(app,{db,authMiddleware:requireFirebaseUser,enabled:()=>process.env.ORIGINAL_STAFF_CHART_ENABLED==='true',superAdminUids:()=>String(process.env.ORIGINAL_SUPER_ADMIN_UIDS||'').split(',').map(x=>x.trim()).filter(Boolean)});
require('./segment-cutover-preview.cjs').register(app,{db,authMiddleware:requireFirebaseUser,enabled:()=>process.env.SEGMENT_CUTOVER_PREVIEW_ENABLED==='true',superAdminUids:()=>String(process.env.ORIGINAL_SUPER_ADMIN_UIDS||'').split(',').map(x=>x.trim()).filter(Boolean)});
require('./segment-original.cjs').registerPreview(app,{db,authMiddleware:requireFirebaseUser,enabled:()=>process.env.ORIGINAL_SEGMENT_PREVIEW_ENABLED==='true'});
require('./segment-original.cjs').registerCash(app,{db,authMiddleware:requireFirebaseUser,enabled:()=>process.env.ORIGINAL_SEGMENT_CASH_REHEARSAL_ENABLED==='true',superAdminUids:()=>String(process.env.ORIGINAL_SUPER_ADMIN_UIDS||'').split(',').map(x=>x.trim()).filter(Boolean)});
require('./segment-payment-http.cjs').register(app,{db,authMiddleware:requireFirebaseUser,enabled:()=>process.env.ORIGINAL_SEGMENT_PAYMENT_REHEARSAL_ENABLED==='true',gatewayEnabled:()=>process.env.ORIGINAL_SEGMENT_FIXTURE_GATEWAY_ENABLED==='true',testGatewayEnabled:()=>process.env.ORIGINAL_SEGMENT_RAZORPAY_TEST_ENABLED==='true',superAdminUids:()=>String(process.env.ORIGINAL_SUPER_ADMIN_UIDS||'').split(',').map(x=>x.trim()).filter(Boolean),now:segmentRehearsalClock});
require('./segment-rehearsal-ticket.cjs').register(app,{db,authMiddleware:requireFirebaseUser,enabled:()=>process.env.ORIGINAL_SEGMENT_PAYMENT_REHEARSAL_ENABLED==='true'&&process.env.ORIGINAL_SEGMENT_TICKET_REHEARSAL_ENABLED==='true',secret:()=>process.env.SEGMENT_REHEARSAL_TICKET_SECRET||'',now:segmentRehearsalClock,superAdminUids:()=>String(process.env.ORIGINAL_SUPER_ADMIN_UIDS||'').split(',').map(x=>x.trim()).filter(Boolean)});
// Production-format segment HTTP contract is intentionally closed in this release.
// Do not replace this gate with a client or environment flag before full cutover approval.
// Batch 1 candidate: a real service factory, intentionally not authorized for production.
const segmentReleaseReady=()=>false;
const segmentDispatch=require('./segment-inventory-dispatch.cjs');
const segmentApprovedJourneys=()=>segmentDispatch.configuredApprovedJourneys();
const segmentServices=()=>require('./segment-production-batch1.cjs').compose(db,{releaseReady:segmentReleaseReady,approvedJourney:segmentApprovedJourneys,superAdminUids:()=>String(process.env.ORIGINAL_SUPER_ADMIN_UIDS||'').split(',').map(x=>x.trim()).filter(Boolean)});
segmentDispatch.register(app,{db,authMiddleware:requireFirebaseUser,releaseReady:segmentReleaseReady,approvedJourney:segmentApprovedJourneys});
require('./segment-production-http.cjs').register(app,{authMiddleware:requireFirebaseUser,releaseReady:segmentReleaseReady,services:segmentServices});
require('./segment-production-batch1.cjs').registerReads(app,{authMiddleware:requireFirebaseUser,releaseReady:segmentReleaseReady,services:segmentServices});
require('./settlement-allocation-read.cjs').register(app,{authMiddleware:requireFirebaseUser,releaseReady:segmentReleaseReady,services:segmentServices});
const holdRuntime=require('./hold-runtime.cjs').configure(db,auth);
if(holdRuntime)holdRuntime.start();
app.listen(PORT, () => console.log(`Bus Yatra backend running on port ${PORT}`));

