'use strict';
// Browser origin boundary, not authentication. Native clients and signed webhooks
// may omit Origin; existing token/signature checks remain responsible for access.
const official = Object.freeze(['https://bus-yatra-3dc11.web.app','https://mybusyatra.web.app','https://bus-yatra-3dc11.firebaseapp.com','https://mybusyatra.firebaseapp.com']);
function create(env = process.env) {
  const allowed = new Set(official);
  for (const raw of String(env.BUSYATRA_ALLOWED_ORIGINS || '').split(',')) {
    const entry = raw.trim(); if (!entry) continue;
    let parsed; try { parsed = new URL(entry); } catch (_) { throw Error('Invalid configured browser origin'); }
    if (parsed.protocol !== 'https:' || parsed.origin !== entry || parsed.username || parsed.password || parsed.hostname.includes('*')) throw Error('Invalid configured browser origin');
    allowed.add(entry);
  }
  const local = env.GCLOUD_PROJECT === 'demo-busyatra-m34' && env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:18789' && env.FIREBASE_AUTH_EMULATOR_HOST === '127.0.0.1:19099';
  function permits(origin) {
    if (origin === undefined) return true;
    if (typeof origin !== 'string' || !origin) return false;
    if (allowed.has(origin)) return true;
    if (!local) return false;
    try { const u = new URL(origin); return u.origin === origin && u.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(u.hostname); } catch (_) { return false; }
  }
  function gate(req,res,next) {
    if (typeof res.vary === 'function') res.vary('Origin');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    if (!permits(req.headers.origin)) return res.status(403).json({success:false,message:'Browser origin not allowed.'});
    return next();
  }
  return Object.freeze({permits,gate,corsOptions:{origin:(origin,cb)=>cb(null,origin!==undefined && permits(origin))}});
}
module.exports={create,official};
