require('dotenv').config();
const express = require('express');
const session = require('express-session');
const path = require('path');
const crypto = require('crypto');
const { DB_NAME, hasMongoUri, formatMongoError, getDb, getCollections, getSetting, setSetting } = require('./db');
const { createWhatsAppManager } = require('./whatsapp-local');
const { buildXlsxWorkbook } = require('./lib/xlsx');
const { prepareExcelImport } = require('./lib/customer-import');

let waitUntil = () => {};
try {
  ({ waitUntil } = require('@vercel/functions'));
} catch {}

const IS_VERCEL = Boolean(process.env.VERCEL);
const IS_RENDER = process.env.KPCUSTOM_RUNTIME === 'render' || Boolean(process.env.RENDER);
const RUNTIME_ENVIRONMENT = IS_VERCEL ? 'vercel' : IS_RENDER ? 'render' : 'local';
const VIEWS_DIR = path.join(__dirname, 'views');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_COOKIE_NAME = 'kpcustom_sid';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days, renewed on every request
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const HAS_AUTH_CONFIG = Boolean(process.env.ADMIN_PASSWORD && process.env.SESSION_SECRET);
if (!IS_VERCEL && !IS_RENDER && !HAS_AUTH_CONFIG) {
  throw new Error('Set ADMIN_PASSWORD and SESSION_SECRET in environment variables.');
}

function getMissingEnvNames() {
  const missing = [];
  if (!process.env.ADMIN_PASSWORD) missing.push('ADMIN_PASSWORD');
  if (!process.env.SESSION_SECRET) missing.push('SESSION_SECRET');
  if ((IS_VERCEL || IS_RENDER) && !hasMongoUri()) missing.push('MONGODB_URI');
  return missing;
}

class MongoSessionStore extends session.Store {
  constructor(ttlSeconds = 86400) {
    super();
    this.ttlMs = ttlSeconds * 1000;
  }

  async _col() {
    const db = await getDb();
    return db.collection('sessions');
  }

  get(sid, cb) {
    this._col()
      .then((col) => col.findOne({ _id: sid }))
      .then((doc) => {
        if (!doc) return cb(null, null);
        const exp = doc.expireAt || doc.expires;
        if (exp && new Date(exp).getTime() <= Date.now()) {
          return this.destroy(sid, () => cb(null, null));
        }
        const raw = doc.session;
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        cb(null, parsed || null);
      })
      .catch((err) => {
        // Pass the error on (-> HTTP 500) instead of pretending there is no session,
        // otherwise a short database hiccup signs the admin out.
        console.error('Session store read error:', formatMongoError(err));
        cb(err);
      });
  }

  set(sid, sess, cb = () => {}) {
    const expireAt = sess?.cookie?.expires
      ? new Date(sess.cookie.expires)
      : new Date(Date.now() + this.ttlMs);
    this._col()
      .then((col) =>
        col.updateOne(
          { _id: sid },
          { $set: { session: JSON.stringify(sess), expireAt } },
          { upsert: true }
        )
      )
      .then(() => cb(null))
      .catch((err) => {
        console.error('Session store write error:', formatMongoError(err));
        cb(err);
      });
  }

  touch(sid, sess, cb = () => {}) {
    const expireAt = sess?.cookie?.expires
      ? new Date(sess.cookie.expires)
      : new Date(Date.now() + this.ttlMs);
    this._col()
      .then((col) => col.updateOne({ _id: sid }, { $set: { expireAt } }))
      .then(() => cb(null))
      .catch((err) => {
        console.error('Session store touch error:', formatMongoError(err));
        cb(null);
      });
  }

  destroy(sid, cb = () => {}) {
    this._col()
      .then((col) => col.deleteOne({ _id: sid }))
      .then(() => cb(null))
      .catch((err) => {
        console.error('Session store destroy error:', formatMongoError(err));
        cb(null);
      });
  }
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data:",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; ')
  );
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

app.use(express.json({ limit: '512kb' }));
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON request body.' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request payload too large.' });
  }
  next(err);
});

const sessionConfig = {
  name: SESSION_COOKIE_NAME,
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: false,
  rolling: true,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: IS_VERCEL || IS_RENDER ? true : 'auto',
    maxAge: SESSION_TTL_SECONDS * 1000,
  },
};

if (hasMongoUri()) {
  sessionConfig.store = new MongoSessionStore(SESSION_TTL_SECONDS);
}

app.use(session(sessionConfig));

async function getRemoteWaState() {
  return wa.getRemoteState();
}

const wa = createWhatsAppManager({
  getCollections,
  getDb,
  hasMongoUri,
  getSetting,
  setSetting,
  day,
  isVercel: IS_VERCEL,
});

async function triggerQueueProcessing({ awaitOnVercelMs = 0 } = {}) {
  const task = wa.processQueue().catch((err) => {
    console.error('WhatsApp queue trigger error:', err?.message || err);
  });
  if (IS_VERCEL) {
    waitUntil(task);
    if (awaitOnVercelMs > 0) {
      await Promise.race([
        task,
        new Promise((resolve) => setTimeout(resolve, awaitOnVercelMs)),
      ]);
    }
  }
  return task;
}

const ONE_TIME_SERVICE = 'DentingPainting';
const ONE_TIME_SERVICES = ['Wrap', 'Restoration', ONE_TIME_SERVICE];
const SERVICES_WITH_REQUIRED_TENURE = ['CeramicCoating', 'Coating', 'BoropheneCoating', 'PPF'];
const ACTIVE_SERVICE_LABELS = {
  CeramicCoating: 'Ceramic Coating',
  Coating: 'Graphene Coating',
  BoropheneCoating: 'Borophene Coating',
  PPF: 'Paint Protection Film (PPF)',
  Wrap: 'Vinyl Wraps',
  Restoration: 'Restoration',
  [ONE_TIME_SERVICE]: 'Denting / Painting',
};
const LEGACY_SERVICE_LABELS = {
  Modification: 'Modification',
  BuffingPolishing: 'Buffing & Polishing',
  DeepCleaning: 'Deep Cleaning',
  AccidentalWorks: 'Accidental Works',
  PremiumWash: 'Premium Wash',
};
const SERVICE_LABELS = {
  ...ACTIVE_SERVICE_LABELS,
  ...LEGACY_SERVICE_LABELS,
};

const PROTECTED_PAGES = {
  '/customers': 'customers.html',
  '/add-customer': 'add-customer.html',
  '/maintenance': 'maintenance.html',
  '/messages': 'messages.html',
  '/whatsapp': 'whatsapp.html',
  '/profile': 'profile.html',
};

const memoryLoginAttempts = new Map();

function isAdmin(req) {
  return Boolean(req.session && req.session.admin === true);
}

function getClientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 128);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyStoredHash(candidate, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, hex] = parts;
  if (!salt || !hex) return false;
  const expected = Buffer.from(hex, 'hex');
  const actual = crypto.scryptSync(candidate, salt, 64);
  return expected.length === actual.length && crypto.timingSafeEqual(actual, expected);
}

async function verifyAdminPassword(candidate) {
  if (typeof candidate !== 'string' || !candidate) return false;
  try {
    const authDoc = await getSetting('auth');
    if (authDoc && typeof authDoc.passwordHash === 'string' && authDoc.passwordHash) {
      return verifyStoredHash(candidate, authDoc.passwordHash);
    }
  } catch (err) {
    console.error('Auth settings read error:', formatMongoError(err));
  }
  if (!process.env.ADMIN_PASSWORD) return false;
  const candidateHash = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  const expectedHash = crypto.createHash('sha256').update(process.env.ADMIN_PASSWORD, 'utf8').digest();
  return crypto.timingSafeEqual(candidateHash, expectedHash);
}

async function getLoginRateStatus(ip) {
  const now = Date.now();
  if (hasMongoUri()) {
    try {
      const db = await getDb();
      const col = db.collection('login_attempts');
      const doc = await col.findOne({ ip });
      if (!doc || !doc.resetAt || doc.resetAt <= now) {
        return { blocked: false, retryAfterSec: 0 };
      }
      if (doc.count >= MAX_LOGIN_ATTEMPTS) {
        return {
          blocked: true,
          retryAfterSec: Math.max(1, Math.ceil((doc.resetAt - now) / 1000)),
        };
      }
      return { blocked: false, retryAfterSec: 0 };
    } catch (err) {
      console.error('Rate-limit read error:', formatMongoError(err));
    }
  }

  const entry = memoryLoginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    memoryLoginAttempts.delete(ip);
    return { blocked: false, retryAfterSec: 0 };
  }
  if (entry.count >= MAX_LOGIN_ATTEMPTS) {
    return {
      blocked: true,
      retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }
  return { blocked: false, retryAfterSec: 0 };
}

async function recordFailedLogin(ip) {
  const now = Date.now();
  const nextResetAt = now + LOGIN_WINDOW_MS;

  if (hasMongoUri()) {
    try {
      const db = await getDb();
      const col = db.collection('login_attempts');
      const existing = await col.findOne({ ip });
      if (!existing || !existing.resetAt || existing.resetAt <= now) {
        await col.updateOne(
          { ip },
          { $set: { ip, count: 1, resetAt: nextResetAt, expireAt: new Date(nextResetAt) } },
          { upsert: true }
        );
      } else {
        await col.updateOne({ ip }, { $inc: { count: 1 } });
      }
      return;
    } catch (err) {
      console.error('Rate-limit write error:', formatMongoError(err));
    }
  }

  const entry = memoryLoginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    memoryLoginAttempts.set(ip, { count: 1, resetAt: nextResetAt });
  } else {
    entry.count += 1;
  }
}

async function clearFailedLogins(ip) {
  memoryLoginAttempts.delete(ip);
  if (hasMongoUri()) {
    try {
      const db = await getDb();
      await db.collection('login_attempts').deleteOne({ ip });
    } catch (err) {
      console.error('Rate-limit clear error:', formatMongoError(err));
    }
  }
}

function verifySameOriginPost(req, res, next) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();

  const secFetchSite = req.get('sec-fetch-site');
  if (secFetchSite && secFetchSite === 'cross-site') {
    return res.status(403).json({ error: 'Forbidden cross-site request.' });
  }

  const origin = req.get('origin');
  const rawHost = req.get('x-forwarded-host') || req.get('host') || '';
  const host = rawHost.split(',')[0].trim();
  if (origin && host) {
    try {
      if (new URL(origin).host !== host) {
        return res.status(403).json({ error: 'Forbidden origin.' });
      }
    } catch {
      return res.status(403).json({ error: 'Invalid origin.' });
    }
  }

  if (req.get('x-kp-request') !== '1') {
    return res.status(403).json({ error: 'Missing required request header.' });
  }

  next();
}

function setNoStore(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
}

function isAbortedRequestError(err, res) {
  if (err && (err.code === 'ECONNABORTED' || err.code === 'ERR_STREAM_PREMATURE_CLOSE')) {
    return true;
  }
  if (err && /request aborted/i.test(String(err.message || ''))) {
    return true;
  }
  return Boolean(res.destroyed || res.writableEnded || res.req?.aborted);
}

function sendNoStoreFile(res, filePath) {
  if (res.destroyed || res.writableEnded || res.req?.aborted) return;
  setNoStore(res);
  res.sendFile(filePath, (err) => {
    if (!err || isAbortedRequestError(err, res)) return;
    console.error('Error sending file:', filePath, err.message);
    if (!res.headersSent && !res.writableEnded) {
      res.status(500).send('Unable to load studio page.');
    }
  });
}

function formatDisplayDate(iso) {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'UTC',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(new Date(iso + 'T00:00:00Z'));
}

function day() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function anniversary(date, n) {
  const d = new Date(date + 'T00:00:00Z');
  const m = d.getUTCMonth();
  d.setUTCFullYear(d.getUTCFullYear() + n);
  if (d.getUTCMonth() !== m) d.setUTCDate(0);
  return d.toISOString().slice(0, 10);
}

function requireDbConfig(res) {
  if ((IS_VERCEL || IS_RENDER) && !hasMongoUri()) {
    res.status(503).json({
      error: 'Database not configured.',
    });
    return false;
  }
  return true;
}

function validateSafeId(req, res, next) {
  if (typeof req.params.id !== 'string' || !SAFE_ID_RE.test(req.params.id)) {
    return res.status(400).json({ error: 'Invalid identifier.' });
  }
  next();
}

app.use('/api', (req, res, next) => {
  setNoStore(res);
  next();
});

app.use('/api', verifySameOriginPost);

app.get('/api', (req, res) => {
  res.json({
    ok: true,
    service: 'KPCustom Detailing Studio API',
    environment: RUNTIME_ENVIRONMENT,
    database: {
      mode: hasMongoUri() ? 'mongodb-atlas' : 'local-json',
      name: hasMongoUri() ? DB_NAME : 'data.json',
    },
    pages: ['/', '/login', ...Object.keys(PROTECTED_PAGES)],
    endpoints: {
      public: ['GET /api', 'GET /api/health', 'POST /api/login'],
      authenticated: [
        'POST /api/logout',
        'POST /api/change-password',
        'POST /api/prefs',
        'GET /api/status',
        'GET /api/state',
        'GET /api/customers/export',
        'POST /api/connect',
        'POST /api/disconnect',
        'POST /api/whatsapp/flush',
        'POST /api/jobs',
        'POST /api/jobs/:id/update',
        'POST /api/jobs/:id/delete',
        'POST /api/jobs/:id/optout',
        'POST /api/jobs/:id/optin',
        'POST /api/jobs/:id/complete',
        'POST /api/jobs/:id/work',
        'POST /api/messages/:id/retry',
        'POST /api/notifications/action',
        'POST /api/admin/replace-customers',
      ],
    },
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/health', async (req, res) => {
  const missingEnv = getMissingEnvNames();
  const environment = RUNTIME_ENVIRONMENT;
  if (missingEnv.length) {
    return res.status(503).json({
      ok: false,
      service: 'KPCustom Detailing Studio',
      environment,
      error: `Missing environment variables: ${missingEnv.join(', ')}`,
      timestamp: new Date().toISOString(),
    });
  }
  if (!requireDbConfig(res)) return;
  if (!hasMongoUri()) {
    const waState = wa.getState();
    return res.json({
      ok: true,
      service: 'KPCustom Detailing Studio',
      environment,
      database: {
        mode: 'local-json',
        connected: true,
        name: 'data.json',
      },
      whatsapp: {
        status: waState.status,
        workerOnline: Boolean(waState.workerOnline),
      },
      timestamp: new Date().toISOString(),
    });
  }
  try {
    const db = await getDb();
    await db.command({ ping: 1 });
    const waState = IS_VERCEL ? await getRemoteWaState() : wa.getState();
    res.json({
      ok: true,
      service: 'KPCustom Detailing Studio',
      environment,
      database: {
        mode: 'mongodb-atlas',
        connected: true,
        name: DB_NAME,
      },
      whatsapp: {
        status: waState.status,
        workerOnline: Boolean(waState.workerOnline),
      },
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    const reason = formatMongoError(err);
    console.error('Health check failed:', reason);
    res.status(500).json({
      ok: false,
      service: 'KPCustom Detailing Studio',
      environment,
      database: {
        mode: 'mongodb-atlas',
        connected: false,
        name: DB_NAME,
      },
      error: reason,
      timestamp: new Date().toISOString(),
    });
  }
});

app.post('/api/login', async (req, res) => {
  if (!HAS_AUTH_CONFIG) {
    return res.status(503).json({
      error: `Server environment variables missing (${getMissingEnvNames().join(', ')}).`,
    });
  }
  const ip = getClientIp(req);
  const rate = await getLoginRateStatus(ip);
  if (rate.blocked) {
    res.setHeader('Retry-After', String(rate.retryAfterSec));
    const mins = Math.ceil(rate.retryAfterSec / 60);
    return res.status(429).json({
      error: `Too many failed login attempts. Please try again in ${mins} minute${mins === 1 ? '' : 's'}.`,
    });
  }

  const password = req.body && typeof req.body.password === 'string' ? req.body.password : '';
  if (!(await verifyAdminPassword(password))) {
    await recordFailedLogin(ip);
    return res.sendStatus(401);
  }

  await clearFailedLogins(ip);
  req.session.regenerate((e) => {
    if (e) {
      console.error('Session regenerate error:', e.message);
      return res.sendStatus(500);
    }
    req.session.admin = true;
    req.session.save((saveErr) => {
      if (saveErr) {
        const reason = formatMongoError(saveErr);
        console.error('Session save error:', reason);
        return res.status(500).json({ error: reason });
      }
      if (wa.getState().status === 'Connected' || IS_VERCEL) triggerQueueProcessing();
      res.json({ ok: true });
    });
  });
});

app.use('/api', (req, res, next) => (isAdmin(req) ? next() : res.sendStatus(401)));

app.post('/api/logout', (req, res) => {
  const isHttps = IS_VERCEL || req.secure || req.headers['x-forwarded-proto'] === 'https';
  req.session.destroy(() => {
    res.clearCookie(SESSION_COOKIE_NAME, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isHttps,
    });
    res.json({ ok: true });
  });
});

app.post('/api/change-password', async (req, res) => {
  if (!HAS_AUTH_CONFIG) {
    return res.status(503).json({
      error: `Server environment variables missing (${getMissingEnvNames().join(', ')}).`,
    });
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
  const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
  const confirmPassword = typeof body.confirmPassword === 'string' ? body.confirmPassword : '';

  if (!currentPassword || !newPassword || !confirmPassword) {
    return res.status(400).json({ error: 'Current password and both new password fields are required.' });
  }
  if (newPassword.length < 6 || newPassword.length > 128) {
    return res.status(400).json({ error: 'New password must be between 6 and 128 characters.' });
  }
  if (newPassword !== confirmPassword) {
    return res.status(400).json({ error: 'New password and confirm password do not match.' });
  }
  if (newPassword === currentPassword) {
    return res.status(400).json({ error: 'New password must be different from your current password.' });
  }

  const ok = await verifyAdminPassword(currentPassword);
  if (!ok) {
    return res.status(400).json({ error: 'Current password is incorrect.' });
  }

  try {
    await setSetting('auth', {
      passwordHash: hashPassword(newPassword),
      updatedAt: new Date().toISOString(),
    });
    res.json({ ok: true, message: 'Password updated successfully.' });
  } catch (err) {
    const reason = formatMongoError(err);
    console.error('Change password error:', reason);
    res.status(500).json({ error: 'Unable to update password.' });
  }
});

function normalizePrefs(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const advisorName = String(doc.advisorName || '').trim().slice(0, 40);
  const defaultYears = ['3', '5'].includes(String(doc.defaultYears)) ? String(doc.defaultYears) : '3';
  return { advisorName: advisorName || 'Studio Admin', defaultYears };
}

app.post('/api/prefs', async (req, res) => {
  if (!requireDbConfig(res)) return;
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const prefs = normalizePrefs({
      advisorName: typeof body.advisorName === 'string' ? body.advisorName : '',
      defaultYears: body.defaultYears,
    });
    await setSetting('prefs', { ...prefs, updatedAt: new Date().toISOString() });
    await bumpDataVersion();
    res.json({ ok: true, prefs });
  } catch (err) {
    console.error('Save prefs error:', formatMongoError(err));
    res.status(500).json({ error: 'Unable to save preferences.' });
  }
});

async function bumpDataVersion() {
  const version = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    await setSetting('sync_meta', { version, updatedAt: new Date().toISOString() });
  } catch (err) {
    console.error('Data version update error:', formatMongoError(err));
  }
  return version;
}

async function getDataVersion() {
  try {
    const doc = await getSetting('sync_meta');
    if (doc && typeof doc.version === 'string' && doc.version) return doc.version;
  } catch {}
  return 'initial';
}

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function shiftIsoDate(iso, offsetDays) {
  if (!ISO_DATE_RE.test(String(iso || ''))) return '';
  const dt = new Date(`${iso}T00:00:00Z`);
  if (!Number.isFinite(dt.getTime())) return '';
  dt.setUTCDate(dt.getUTCDate() + offsetDays);
  return dt.toISOString().slice(0, 10);
}

function getThisWeekRangeIST() {
  const today = day();
  const base = new Date(`${today}T00:00:00Z`);
  const dayOfWeek = base.getUTCDay();
  const diffToMon = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  const start = new Date(base);
  start.setUTCDate(base.getUTCDate() + diffToMon);
  const end = new Date(start);
  end.setUTCDate(start.getUTCDate() + 6);
  return {
    start: start.toISOString().slice(0, 10),
    end: end.toISOString().slice(0, 10),
  };
}

function buildJobSearchFilter(qRaw) {
  const q = String(qRaw || '').trim().slice(0, 120);
  if (!q) return null;
  const rx = new RegExp(escapeRegex(q), 'i');
  const orConds = [
    { name: rx },
    { company_name: rx },
    { phone: rx },
    { vehicle: rx },
    { plate: rx },
    { service: rx },
    { serviceDetail: rx },
  ];
  const matchingServiceKeys = Object.entries(SERVICE_LABELS)
    .filter(([, label]) => rx.test(label))
    .map(([key]) => key);
  if (matchingServiceKeys.length) {
    orConds.push({ service: { $in: matchingServiceKeys } });
  }
  const digits = q.replace(/\D/g, '');
  if (digits.length >= 2) {
    orConds.push({ phone: new RegExp(escapeRegex(digits)) });
  }
  return { $or: orConds };
}

async function getJobStats(jobs, mode) {
  const stats = {
    total: 0,
    ppf: 0,
    wrap: 0,
    coat: 0,
    ceramic: 0,
    graphene: 0,
    borophene: 0,
    coatings: 0,
    oneTime: 0,
    otherTenured: 0,
    y3: 0,
    y5: 0,
  };
  let buckets;
  if (mode === 'mongodb-atlas' && typeof jobs.aggregate === 'function') {
    buckets = await jobs
      .aggregate([{ $group: { _id: { service: '$service', years: '$years' }, count: { $sum: 1 } } }])
      .toArray();
  } else {
    const all = await jobs.find({}, { projection: { _id: 0, service: 1, years: 1 } }).toArray();
    const map = new Map();
    for (const j of all) {
      const k = `${j.service || ''}::${Number(j.years) || 0}`;
      map.set(k, (map.get(k) || 0) + 1);
    }
    buckets = [...map.entries()].map(([k, count]) => {
      const [service, yearsStr] = k.split('::');
      return { _id: { service, years: Number(yearsStr) }, count };
    });
  }
  for (const b of buckets) {
    const count = Number(b.count) || 0;
    const svc = b._id?.service || '';
    const yrs = Number(b._id?.years) || 0;
    stats.total += count;
    if (svc === 'PPF') stats.ppf += count;
    if (svc === 'Wrap') stats.wrap += count;
    if (svc === 'CeramicCoating') stats.ceramic += count;
    if (svc === 'Coating') {
      stats.coat += count;
      stats.graphene += count;
    }
    if (svc === 'BoropheneCoating') stats.borophene += count;
    if (['CeramicCoating', 'Coating', 'BoropheneCoating'].includes(svc)) stats.coatings += count;
    if (yrs === 0) stats.oneTime += count;
    else if (!['CeramicCoating', 'Coating', 'BoropheneCoating', 'PPF'].includes(svc)) stats.otherTenured += count;
    if (yrs === 3) stats.y3 += count;
    if (yrs === 5) stats.y5 += count;
  }
  return stats;
}

async function getMessageStats(messages, today, pendingHorizon) {
  const [
    total,
    totalSent,
    queuePending,
    totalReview,
    totalSending,
    totalCancelled,
    visiblePending,
  ] = await Promise.all([
    messages.countDocuments({}),
    messages.countDocuments({ status: 'sent' }),
    messages.countDocuments({ status: 'pending', due: { $lte: today } }),
    messages.countDocuments({ status: 'review' }),
    messages.countDocuments({ status: 'sending' }),
    messages.countDocuments({ status: 'cancelled' }),
    messages.countDocuments({ status: 'pending', due: { $lte: pendingHorizon } }),
  ]);
  const visibleAttention = totalReview + totalSending;
  const visibleTotal = totalSent + visiblePending + visibleAttention + totalCancelled;
  return {
    total,
    totalSent,
    queuePending,
    queueSent: totalSent,
    queueReview: totalReview,
    visibleTotal,
    visibleSent: totalSent,
    visiblePending,
    visibleAttention,
  };
}

async function hasDueConsentedMessages(jobs, messages, today) {
  const dueCandidates = await messages
    .find({ status: 'pending', due: { $lte: today } }, { projection: { _id: 0, jobId: 1 } })
    .limit(20)
    .toArray();
  if (!dueCandidates.length) return false;
  const jobIds = [...new Set(dueCandidates.map((m) => m.jobId).filter(Boolean))];
  if (!jobIds.length) return false;
  const match = await jobs.findOne({ id: { $in: jobIds }, consent: true });
  return Boolean(match);
}

const NOTIF_ID_RE = /^[a-zA-Z0-9_:-]{1,120}$/;

async function getNotificationState() {
  try {
    const doc = await getSetting('notification_state');
    const readIds = Array.isArray(doc?.readIds) ? doc.readIds.slice(-300) : [];
    const deletedIds = Array.isArray(doc?.deletedIds) ? doc.deletedIds.slice(-300) : [];
    return { readIds: new Set(readIds), deletedIds: new Set(deletedIds) };
  } catch {
    return { readIds: new Set(), deletedIds: new Set() };
  }
}

async function saveNotificationState(readSet, deletedSet) {
  await setSetting('notification_state', {
    readIds: [...readSet].slice(-300),
    deletedIds: [...deletedSet].slice(-300),
    updatedAt: new Date().toISOString(),
  });
}

async function getServerNotifications(jobs, messages, today) {
  const [{ readIds, deletedIds }, dueTodayJobs, recentReminderMsgs] = await Promise.all([
    getNotificationState(),
    jobs
      .find(
        { maintenance: { $elemMatch: { due: today, completed: false } } },
        { projection: { _id: 0, id: 1, name: 1, vehicle: 1, maintenance: 1 } }
      )
      .limit(20)
      .toArray(),
    messages
      .find(
        { status: 'sent', text: /Annual Maintenance Reminder/i },
        { projection: { _id: 0, jobId: 1, due: 1, sentAt: 1 } }
      )
      .sort({ sentAt: -1 })
      .limit(30)
      .toArray(),
  ]);

  const notifications = [];
  const seenIds = new Set();
  const todayLabel = formatDisplayDate(today);
  for (const job of dueTodayJobs) {
    for (const visit of job.maintenance || []) {
      if (!visit.completed && visit.due === today) {
        const id = `due:${job.id}:${visit.due}`;
        if (deletedIds.has(id) || seenIds.has(id)) continue;
        seenIds.add(id);
        notifications.push({
          id,
          priority: 0,
          title: 'Maintenance due today',
          detail: `${job.name || job.company_name || 'Customer'} · ${job.vehicle || 'Vehicle'}`,
          time: todayLabel,
          read: readIds.has(id),
        });
      }
    }
  }

  const reminderJobIds = [...new Set(recentReminderMsgs.map((m) => m.jobId).filter(Boolean))];
  if (reminderJobIds.length) {
    const reminderJobs = await jobs
      .find(
        { id: { $in: reminderJobIds } },
        { projection: { _id: 0, id: 1, name: 1, vehicle: 1, maintenance: 1 } }
      )
      .toArray();
    const jobById = new Map(reminderJobs.map((j) => [j.id, j]));
    for (const msg of recentReminderMsgs) {
      if (!msg.sentAt || toIstDateString(msg.sentAt) > today) continue;
      const job = jobById.get(msg.jobId);
      if (!job) continue;
      const matchingVisit = (job.maintenance || []).find(
        (v) =>
          !v.completed &&
          v.due &&
          v.due >= today &&
          shiftIsoDate(v.due, -7) === msg.due
      );
      if (!matchingVisit) continue;
      const id = `rem:${job.id}:${matchingVisit.due}`;
      if (deletedIds.has(id) || seenIds.has(id)) continue;
      seenIds.add(id);
      notifications.push({
        id,
        priority: 1,
        title: '7-day reminder sent',
        detail: `${job.name || job.company_name || 'Customer'} · ${job.vehicle || 'Vehicle'} — Visit due ${formatDisplayDate(matchingVisit.due)}`,
        time: toIstDateTimeString(msg.sentAt),
        read: readIds.has(id),
      });
    }
  }

  notifications.sort((a, b) => Number(a.read) - Number(b.read) || a.priority - b.priority);
  return notifications.slice(0, 12);
}

app.post('/api/notifications/action', async (req, res) => {
  if (!requireDbConfig(res)) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const actionType = String(body.action || '').trim();
  const id = typeof body.id === 'string' ? body.id.trim() : '';

  if (!['read', 'read_all', 'delete', 'clear_all'].includes(actionType)) {
    return res.status(400).json({ error: 'Invalid notification action.' });
  }
  if ((actionType === 'read' || actionType === 'delete') && !NOTIF_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid notification identifier.' });
  }

  try {
    const today = day();
    const { jobs, messages } = await getCollections();
    const { readIds, deletedIds } = await getNotificationState();

    if (actionType === 'read') {
      readIds.add(id);
    } else if (actionType === 'delete') {
      deletedIds.add(id);
      readIds.delete(id);
    } else if (actionType === 'read_all' || actionType === 'clear_all') {
      const current = await getServerNotifications(jobs, messages, today);
      for (const n of current) {
        if (actionType === 'read_all') readIds.add(n.id);
        else {
          deletedIds.add(n.id);
          readIds.delete(n.id);
        }
      }
    }

    await saveNotificationState(readIds, deletedIds);
    await bumpDataVersion();
    const notifications = await getServerNotifications(jobs, messages, today);
    res.json({ ok: true, notifications });
  } catch (err) {
    console.error('Notification action error:', formatMongoError(err));
    res.status(500).json({ error: 'Unable to update notifications.' });
  }
});

app.get('/api/status', async (req, res) => {
  if (!requireDbConfig(res)) return;
  try {
    const today = day();
    const [{ jobs, messages }, waState, dataVersion] = await Promise.all([
      getCollections(),
      IS_VERCEL ? getRemoteWaState() : Promise.resolve(wa.getState()),
      getDataVersion(),
    ]);
    const hasDueMessages =
      waState.status === 'Connected'
        ? await hasDueConsentedMessages(jobs, messages, today)
        : false;
    res.json({
      dataVersion,
      ...waState,
      hasDueMessages,
    });
  } catch (err) {
    const reason = formatMongoError(err);
    console.error('Status check error:', reason);
    res.status(500).json({ error: reason });
  }
});

app.get('/api/state', async (req, res) => {
  if (!requireDbConfig(res)) return;
  try {
    const scope = String(req.query.scope || 'full').trim().toLowerCase();
    const includeLiteStats = scope !== 'lite' || req.query.stats === '1';
    const today = day();
    const pendingHorizon = shiftIsoDate(today, 7);
    const { jobs, messages, mode } = await getCollections();

    const [waState, prefsDoc, dataVersion, hasDueMessages, jobStats, msgStats, notifications] =
      await Promise.all([
        IS_VERCEL ? getRemoteWaState() : Promise.resolve(wa.getState()),
        getSetting('prefs').catch(() => null),
        getDataVersion(),
        hasDueConsentedMessages(jobs, messages, today),
        scope === 'full' || !includeLiteStats ? Promise.resolve(null) : getJobStats(jobs, mode),
        scope === 'full' || !includeLiteStats ? Promise.resolve(null) : getMessageStats(messages, today, pendingHorizon),
        scope === 'full' ? Promise.resolve(null) : getServerNotifications(jobs, messages, today),
      ]);

    const basePayload = {
      ...waState,
      dataVersion,
      hasDueMessages,
      prefs: normalizePrefs(prefsDoc),
      environment: RUNTIME_ENVIRONMENT,
      database: mode === 'mongodb-atlas' ? DB_NAME : 'data.json',
      storage: mode === 'mongodb-atlas' ? 'MongoDB Atlas' : 'Local JSON (data.json)',
    };

    if (scope === 'lite') {
      return res.json({
        ...basePayload,
        summary: jobStats && msgStats
          ? {
              customers: jobStats.total,
              messages: msgStats.total,
              sentMessages: msgStats.totalSent,
              pendingMessages: msgStats.queuePending,
              reviewMessages: msgStats.queueReview,
            }
          : null,
        stats: jobStats && msgStats ? { jobs: jobStats, messages: msgStats } : null,
        notifications,
        jobs: [],
        messages: [],
      });
    }

    if (scope === 'overview') {
      const week = getThisWeekRangeIST();
      const [weekJobs, latestJobs, latestQueueMsgs] = await Promise.all([
        jobs
          .find(
            { maintenance: { $elemMatch: { due: { $gte: week.start, $lte: week.end } } } },
            { projection: { _id: 0 } }
          )
          .toArray(),
        jobs.find({}, { projection: { _id: 0 } }).sort({ createdAt: -1 }).limit(3).toArray(),
        messages
          .find(
            {
              $or: [
                { status: { $in: ['sent', 'sending', 'review'] } },
                { status: 'pending', due: { $lte: today } },
              ],
            },
            { projection: { _id: 0 } }
          )
          .sort({ createdAt: -1 })
          .limit(3)
          .toArray(),
      ]);

      const weekVisits = [];
      for (const j of weekJobs) {
        (j.maintenance || []).forEach((m, idx) => {
          if (m.due >= week.start && m.due <= week.end) {
            weekVisits.push({ job: j, milestone: m, yearNum: idx + 1 });
          }
        });
      }
      weekVisits.sort((a, b) => String(a.milestone.due).localeCompare(String(b.milestone.due)));
      const weekTotal = weekVisits.length;
      const weekPending = weekVisits.filter((v) => !v.milestone.completed).length;

      return res.json({
        ...basePayload,
        summary: {
          customers: jobStats.total,
          messages: msgStats.total,
          sentMessages: msgStats.totalSent,
          pendingMessages: msgStats.queuePending,
          reviewMessages: msgStats.queueReview,
        },
        stats: { jobs: jobStats, messages: msgStats },
        notifications,
        overview: {
          week,
          weekTotal,
          weekPending,
          weekDone: weekTotal - weekPending,
          weekVisits,
          latestJobs,
          latestMessages: latestQueueMsgs,
        },
        jobs: weekJobs,
        messages: latestQueueMsgs,
      });
    }

    if (scope === 'customers' || scope === 'maintenance') {
      const page = Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1);
      const defaultLimit = scope === 'customers' ? 25 : 20;
      const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit || defaultLimit), 10) || defaultLimit));
      const service = String(req.query.service || 'ALL').trim();
      const tenure = String(req.query.tenure || 'ALL').trim();
      const maintStatus = String(req.query.status || 'ALL').trim().toUpperCase();

      const andConds = [];
      const searchCond = buildJobSearchFilter(req.query.q);
      if (searchCond) andConds.push(searchCond);
      if (service !== 'ALL') andConds.push({ service });

      if (scope === 'customers') {
        if (tenure !== 'ALL' && ['0', '3', '5'].includes(tenure)) {
          andConds.push({ years: Number(tenure) });
        }
      } else {
        andConds.push({ years: { $gt: 0 } });
        if (maintStatus === 'COMPLETED') {
          andConds.push({ 'maintenance.completed': true });
        } else if (maintStatus === 'PENDING') {
          andConds.push({ 'maintenance.completed': false });
        }
      }

      const filter = andConds.length === 0 ? {} : andConds.length === 1 ? andConds[0] : { $and: andConds };
      const total = await jobs.countDocuments(filter);
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const safePage = Math.min(page, totalPages);
      const pageJobs = await jobs
        .find(filter, { projection: { _id: 0 } })
        .sort({ createdAt: -1 })
        .skip((safePage - 1) * limit)
        .limit(limit)
        .toArray();

      return res.json({
        ...basePayload,
        summary: {
          customers: jobStats.total,
          messages: msgStats.total,
          sentMessages: msgStats.totalSent,
          pendingMessages: msgStats.queuePending,
          reviewMessages: msgStats.queueReview,
        },
        stats: { jobs: jobStats, messages: msgStats },
        notifications,
        pagination: { page: safePage, limit, total, totalPages },
        jobs: pageJobs,
        messages: [],
      });
    }

    if (scope === 'messages') {
      const page = Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1);
      const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit || '40'), 10) || 40));
      const status = String(req.query.status || 'ALL').trim();
      const dateFilter = String(req.query.dateFilter || 'ALL').trim().toUpperCase();
      const customDate = String(req.query.sentDate || '').trim();
      const q = String(req.query.q || '').trim().slice(0, 120);

      const andConds = [
        { $or: [{ status: { $ne: 'pending' } }, { due: { $lte: pendingHorizon } }] },
      ];
      if (status !== 'ALL' && ['sent', 'pending', 'sending', 'review', 'cancelled'].includes(status)) {
        andConds.push({ status });
      }

      let targetIstDate = '';
      if (dateFilter === 'TODAY') targetIstDate = today;
      else if (dateFilter === 'YESTERDAY') targetIstDate = shiftIsoDate(today, -1);
      else if (dateFilter === 'CUSTOM' && ISO_DATE_RE.test(customDate)) targetIstDate = customDate;

      if (targetIstDate) {
        const startUtc = new Date(`${targetIstDate}T00:00:00+05:30`);
        if (Number.isFinite(startUtc.getTime())) {
          const endUtc = new Date(startUtc.getTime() + 86400000);
          andConds.push({
            sentAt: { $gte: startUtc.toISOString(), $lt: endUtc.toISOString() },
          });
        }
      }

      if (q) {
        const rx = new RegExp(escapeRegex(q), 'i');
        const msgOr = [
          { text: rx },
          { phone: rx },
          { due: rx },
          { status: rx },
          { customerName: rx },
          { company_name: rx },
        ];
        const digits = q.replace(/\D/g, '');
        if (digits.length >= 2) {
          msgOr.push({ phone: new RegExp(escapeRegex(digits)) });
        }
        const jobFilter = buildJobSearchFilter(q);
        if (jobFilter) {
          const matchedJobs = await jobs
            .find(jobFilter, { projection: { _id: 0, id: 1 } })
            .limit(500)
            .toArray();
          const matchedJobIds = matchedJobs.map((j) => j.id).filter(Boolean);
          if (matchedJobIds.length) {
            msgOr.push({ jobId: { $in: matchedJobIds } });
          }
        }
        andConds.push({ $or: msgOr });
      }

      const filter = andConds.length === 1 ? andConds[0] : { $and: andConds };
      const total = await messages.countDocuments(filter);
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const safePage = Math.min(page, totalPages);
      const pageMsgs = await messages
        .find(filter, { projection: { _id: 0 } })
        .sort({ createdAt: -1 })
        .skip((safePage - 1) * limit)
        .limit(limit)
        .toArray();

      const pageJobIds = [...new Set(pageMsgs.map((m) => m.jobId).filter(Boolean))];
      const pageJobs = pageJobIds.length
        ? await jobs
            .find(
              { id: { $in: pageJobIds } },
              { projection: { _id: 0, id: 1, name: 1, company_name: 1, phone: 1, vehicle: 1, plate: 1 } }
            )
            .toArray()
        : [];
      const jobById = new Map(pageJobs.map((j) => [j.id, j]));
      const enrichedMsgs = pageMsgs.map((m) => {
        const j = jobById.get(m.jobId);
        return j
          ? {
              ...m,
              customerName: m.customerName || j.name,
              company_name: m.company_name || j.company_name || '',
              vehicle: j.vehicle,
              plate: j.plate,
              phone: m.phone || j.phone,
            }
          : m;
      });

      return res.json({
        ...basePayload,
        summary: {
          customers: jobStats.total,
          messages: msgStats.total,
          sentMessages: msgStats.totalSent,
          pendingMessages: msgStats.queuePending,
          reviewMessages: msgStats.queueReview,
        },
        stats: { jobs: jobStats, messages: msgStats },
        notifications,
        pagination: { page: safePage, limit, total, totalPages },
        jobs: [],
        messages: enrichedMsgs,
      });
    }

    const [jobList, msgList] = await Promise.all([
      jobs.find({}, { projection: { _id: 0 } }).sort({ createdAt: 1 }).toArray(),
      messages.find({}, { projection: { _id: 0 } }).sort({ createdAt: 1 }).toArray(),
    ]);
    res.json({
      ...basePayload,
      summary: {
        customers: jobList.length,
        messages: msgList.length,
        sentMessages: msgList.filter((m) => m.status === 'sent').length,
        pendingMessages: msgList.filter((m) => m.status === 'pending').length,
        reviewMessages: msgList.filter((m) => m.status === 'review').length,
      },
      jobs: jobList,
      messages: msgList,
    });
  } catch (err) {
    const reason = formatMongoError(err);
    console.error('State load error:', reason);
    res.status(500).json({ error: reason });
  }
});

const EXPORT_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function toIstDateString(isoOrDate) {
  const dt = new Date(isoOrDate);
  if (!Number.isFinite(dt.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(dt);
}

function toIstDateTimeString(isoOrDate) {
  const dt = new Date(isoOrDate);
  if (!Number.isFinite(dt.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(dt);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}`;
}

function formatMonthLabel(ym) {
  const [y, m] = ym.split('-').map(Number);
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'UTC',
    month: 'long',
    year: 'numeric',
  }).format(new Date(Date.UTC(y, m - 1, 1)));
}

function formatPhoneForExport(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    return `+91 ${digits.slice(2, 7)} ${digits.slice(7)}`;
  }
  if (digits.length === 10) {
    return `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
  }
  return String(rawPhone || '');
}

function getCustomerExportDate(job) {
  if (job?.date && ISO_DATE_RE.test(job.date)) return job.date;
  return toIstDateString(job?.createdAt);
}

app.get('/api/customers/export', async (req, res) => {
  if (!requireDbConfig(res)) return;
  const scope = String(req.query.scope || 'all').trim().toLowerCase();
  if (scope !== 'all' && scope !== 'month') {
    return res.status(400).json({ error: 'Invalid export scope. Use "month" or "all".' });
  }

  const todayIst = day();
  const targetMonth = String(req.query.month || todayIst.slice(0, 7)).trim();
  if (scope === 'month' && !EXPORT_MONTH_RE.test(targetMonth)) {
    return res.status(400).json({ error: 'Invalid month format. Expected YYYY-MM.' });
  }

  try {
    const { jobs } = await getCollections();
    const allJobs = await jobs.find({}, { projection: { _id: 0 } }).sort({ createdAt: 1 }).toArray();
    const scoped =
      scope === 'month'
        ? allJobs.filter((j) => getCustomerExportDate(j).startsWith(targetMonth))
        : allJobs;

    const ordered = scoped.slice().sort((a, b) => {
      const da = getCustomerExportDate(a);
      const dbDate = getCustomerExportDate(b);
      if (dbDate !== da) return dbDate.localeCompare(da);
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });

    const columns = [
      { header: 'Sr. No.' },
      { header: 'Customer Name' },
      { header: 'Company Name' },
      { header: 'Mobile Number' },
      { header: 'Vehicle Model' },
      { header: 'Registration Plate' },
      { header: 'Service' },
      { header: 'Service Details' },
      { header: 'Completion Date' },
      { header: 'Care Tenure' },
      { header: 'Coverage End Date' },
      { header: 'WhatsApp Status' },
      { header: 'Maintenance Completed' },
      { header: 'Additional Work Count' },
      { header: 'Studio Note', wrap: true },
      { header: 'Registered On (IST)' },
    ];

    const serviceCounts = new Map();
    let activeWaCount = 0;
    let optedOutCount = 0;
    let tenure5Count = 0;
    let tenure3Count = 0;
    let tenure0Count = 0;

    const rows = ordered.map((j, idx) => {
      const years = Number(j.years) || 0;
      const startDate = getCustomerExportDate(j);
      const endDate = startDate && years > 0 ? anniversary(startDate, years) : '-';
      const maintList = Array.isArray(j.maintenance) ? j.maintenance : [];
      const doneMaint = maintList.filter((m) => m.completed).length;
      const maintProgress = maintList.length ? `${doneMaint} / ${maintList.length}` : '-';
      const extraWorkCount = Array.isArray(j.workHistory) ? j.workHistory.length : 0;
      const serviceLabel = SERVICE_LABELS[j.service] || String(j.service || '');
      const serviceDetailLabel = String(j.serviceDetail || '');
      const tenureLabel = years === 0 ? (j.careTenureRaw === '' ? 'Not specified' : 'One-time') : `${years} Years`;
      const waLabel = j.whatsapp_status || (j.consent ? 'WhatsApp Active' : 'Opted Out');

      serviceCounts.set(serviceLabel || 'Unspecified', (serviceCounts.get(serviceLabel || 'Unspecified') || 0) + 1);
      if (j.consent) activeWaCount += 1;
      else optedOutCount += 1;
      if (years === 5) tenure5Count += 1;
      else if (years === 3) tenure3Count += 1;
      else if (years === 0) tenure0Count += 1;

      return [
        idx + 1,
        j.name || '',
        j.company_name || '',
        formatPhoneForExport(j.phone),
        j.vehicle || '',
        j.plate || '',
        serviceLabel,
        serviceDetailLabel,
        startDate || '',
        tenureLabel,
        endDate,
        waLabel,
        maintProgress,
        extraWorkCount,
        j.customMessage || '',
        toIstDateTimeString(j.createdAt),
      ];
    });

    const scopeLabel =
      scope === 'month' ? `Monthly (${formatMonthLabel(targetMonth)})` : `Till Now (All Time up to ${todayIst})`;

    const summaryRows = [
      ['Report Scope', scopeLabel],
      ['Generated At (IST)', toIstDateTimeString(new Date().toISOString())],
      ['Total Customers Exported', ordered.length],
      ['WhatsApp Active', activeWaCount],
      ['Opted Out', optedOutCount],
      ['5 Years Tenure', tenure5Count],
      ['3 Years Tenure', tenure3Count],
      ['One-time Services', tenure0Count],
      ['', ''],
      ['Service Breakdown', 'Customers'],
      ...[...serviceCounts.entries()].sort((a, b) => b[1] - a[1]),
    ];

    const workbookBuf = buildXlsxWorkbook([
      { name: 'Customers', columns, rows, autoFilter: true },
      {
        name: 'Summary',
        columns: [{ header: 'Metric' }, { header: 'Value' }],
        rows: summaryRows,
        autoFilter: false,
      },
    ]);

    const fileName =
      scope === 'month'
        ? `KPCustom-Customers-${targetMonth}.xlsx`
        : `KPCustom-Customers-Till-Now-${todayIst}.xlsx`;

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('X-Export-Count', String(ordered.length));
    res.setHeader('X-Export-Scope', scope);
    res.setHeader('Content-Length', String(workbookBuf.length));
    res.send(workbookBuf);
  } catch (err) {
    const reason = formatMongoError(err);
    console.error('Customer export error:', reason);
    res.status(500).json({ error: reason || 'Unable to export customer spreadsheet.' });
  }
});

app.get('/api/whatsapp/pair', async (req, res) => {
  if (!requireDbConfig(res)) return;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let closed = false;
  const writeEvent = (event, data) => {
    if (closed || res.writableEnded) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {}
  };

  const current = IS_VERCEL ? await getRemoteWaState() : wa.getState();
  if (current.status === 'Connected') {
    writeEvent('connected', current);
    return res.end();
  }

  writeEvent('status', { status: 'Starting' });
  let handle = null;
  let heartbeat = null;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    if (!res.writableEnded) {
      try {
        res.end();
      } catch {}
    }
  };

  const pairingStartedAt = Date.now();
  try {
    handle = await wa.startPairingStream({
      onUpdate: (event, payload) => {
        const sseEvent = event === 'error' ? 'pair_error' : event;
        writeEvent(sseEvent, payload);
        if (event === 'connected' || event === 'error') {
          cleanup();
        }
      },
    });
  } catch (err) {
    writeEvent('pair_error', { error: String(err?.message || 'Unable to start WhatsApp pairing.') });
    return cleanup();
  }

  heartbeat = setInterval(async () => {
    if (closed || res.writableEnded) return;
    try {
      res.write(': ping\n\n');
    } catch {}
    if (IS_VERCEL && hasMongoUri()) {
      try {
        const db = await getDb();
        const doc = await db.collection('wa_bridge').findOne({ _id: 'state' });
        const docTime = doc?.updatedAt ? new Date(doc.updatedAt).getTime() : 0;
        if (
          doc?.status === 'Disconnected' &&
          doc?.lastError == null &&
          docTime > pairingStartedAt
        ) {
          await handle?.abort();
          cleanup();
        }
      } catch {}
    }
  }, 3000);
  heartbeat.unref?.();

  res.on('close', () => {
    if (!closed) {
      if (RUNTIME_ENVIRONMENT !== 'render') {
        handle?.abort().catch(() => {});
      }
      cleanup();
    }
  });

  await handle.pairingPromise.catch(() => {});
  cleanup();
});

app.post('/api/connect', async (req, res) => {
  if (!requireDbConfig(res)) return;
  try {
    const current = IS_VERCEL ? await getRemoteWaState() : wa.getState();
    if (current.status === 'Connected') {
      return res.status(400).json({
        error: 'WhatsApp is already connected. Disconnect WhatsApp first to link another number.',
      });
    }
    const result = await wa.connectAndWait({ forceRestart: true });
    if (IS_VERCEL && result.pairingPromise) {
      waitUntil(result.pairingPromise);
    }
    res.json({
      status: result.status,
      qr: result.qr || null,
      qrGeneratedAt: result.qrGeneratedAt || null,
    });
  } catch (err) {
    const msg = String(err?.message || 'Unable to start WhatsApp pairing session.');
    console.error('WhatsApp connect error:', msg);
    res.status(500).json({ error: msg });
  }
});

app.post('/api/disconnect', async (req, res) => {
  if (!requireDbConfig(res)) return;
  try {
    await wa.disconnect();
    res.json({ ok: true });
  } catch (err) {
    console.error('WhatsApp disconnect error:', err.message);
    res.status(500).json({ error: 'Unable to disconnect WhatsApp session.' });
  }
});

app.post('/api/whatsapp/flush', async (req, res) => {
  if (!requireDbConfig(res)) return;
  try {
    const rawLimit = Number.parseInt(String(req.body?.limit ?? 0), 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(50, rawLimit) : 0;
    const result = await wa.processQueue({ limit });
    if (result?.sent || result?.review) await bumpDataVersion();
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('WhatsApp flush error:', err.message);
    res.status(500).json({ error: 'Unable to process WhatsApp message queue.' });
  }
});

app.post('/api/admin/replace-customers', async (req, res) => {
  if (!requireDbConfig(res)) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const rawRows = Array.isArray(body.rows) ? body.rows : null;
  if (!rawRows || rawRows.length < 4) {
    return res.status(400).json({ error: 'Excel customer rows array is required.' });
  }

  try {
    const today = day();
    const prepared = prepareExcelImport(rawRows, today);
    if (!prepared.jobs.length) {
      return res.status(400).json({ error: 'No valid customer records found after skipping first 3 rows.' });
    }

    const { db, jobs, messages } = await getCollections();
    const [existingJobs, existingMessages] = await Promise.all([
      jobs.find({}, { projection: { _id: 0 } }).toArray(),
      messages.find({}, { projection: { _id: 0 } }).toArray(),
    ]);

    const backupId = `backup-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const backupDoc = {
      id: backupId,
      createdAt: new Date().toISOString(),
      reason: 'pre-excel-customer-replace',
      jobsCount: existingJobs.length,
      messagesCount: existingMessages.length,
      jobs: existingJobs,
      messages: existingMessages,
    };

    if (db) {
      await db.collection('customer_backups').insertOne(backupDoc);
    } else {
      await setSetting(`backup_${backupId}`, backupDoc);
    }

    await messages.deleteMany({});
    await jobs.deleteMany({});

    if (prepared.jobs.length) {
      await jobs.insertMany(prepared.jobs.map((j) => ({ ...j })));
    }
    if (prepared.messages.length) {
      await messages.insertMany(prepared.messages.map((m) => ({ ...m })));
    }

    await bumpDataVersion();
    res.json({
      ok: true,
      backupId,
      previousCounts: {
        jobs: existingJobs.length,
        messages: existingMessages.length,
      },
      stats: prepared.stats,
      reportRows: prepared.reportRows,
    });
  } catch (err) {
    const reason = formatMongoError(err);
    console.error('Replace customers error:', reason);
    res.status(500).json({ error: reason || 'Unable to replace customer database.' });
  }
});

function validateJobInput(body, { requireConsent = true, allowImportedPartials = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const {
    name: rawName,
    phone: rawPhone,
    vehicle: rawVehicle,
    plate: rawPlate,
    service,
    date,
    years,
    consent,
    customMessage,
    companyName: rawCompanyName,
    company_name: rawCompanySnake,
  } = body;

  if (
    typeof rawName !== 'string' ||
    typeof rawPhone !== 'string' ||
    typeof rawVehicle !== 'string' ||
    typeof rawPlate !== 'string' ||
    typeof service !== 'string' ||
    typeof date !== 'string' ||
    (customMessage !== undefined && typeof customMessage !== 'string')
  ) {
    return null;
  }

  const name = rawName.trim();
  const company_name = String(rawCompanyName ?? rawCompanySnake ?? '').trim().slice(0, 100);
  const vehicle = rawVehicle.trim();
  const plate = rawPlate.trim().toUpperCase();
  const note = String(customMessage || '').trim().slice(0, 400);
  let phone = rawPhone.replace(/\D/g, '');
  if (phone.length === 10) phone = '91' + phone;
  const tenureYears = Number(years);
  const hasValidTenure = allowImportedPartials
    ? Number.isInteger(tenureYears) && tenureYears >= 0 && tenureYears <= 20
    : ONE_TIME_SERVICES.includes(service)
    ? tenureYears === 0
    : SERVICES_WITH_REQUIRED_TENURE.includes(service)
    ? [3, 5].includes(tenureYears)
    : false;

  const nameOk = allowImportedPartials ? name.length <= 100 : name.length >= 2 && name.length <= 100;
  const vehicleOk = allowImportedPartials ? vehicle.length <= 100 : vehicle.length >= 2 && vehicle.length <= 100;
  const plateOk = allowImportedPartials
    ? plate === '' || /^[A-Z0-9 -]{2,20}$/.test(plate)
    : /^[A-Z0-9 -]{4,15}$/.test(plate);
  const phoneOk = allowImportedPartials ? phone === '' || /^91\d{10}$/.test(phone) : /^91\d{10}$/.test(phone);
  const serviceOk = allowImportedPartials
    ? service.length <= 100
    : Object.prototype.hasOwnProperty.call(ACTIVE_SERVICE_LABELS, service);

  if (
    !nameOk ||
    !vehicleOk ||
    !plateOk ||
    !phoneOk ||
    !serviceOk ||
    !hasValidTenure ||
    !ISO_DATE_RE.test(date) ||
    !Number.isFinite(Date.parse(date)) ||
    (requireConsent && consent !== true)
  ) {
    return null;
  }

  return {
    name,
    company_name,
    phone,
    vehicle,
    plate,
    service,
    date,
    years: tenureYears,
    consent: consent === true,
    note,
  };
}

function buildReminderText({ name, vehicle, plate, service, years, yearNum, due }) {
  const serviceLabel = SERVICE_LABELS[service] || service;
  return [
    `*KPCustom Detailing Studio — Annual Maintenance Reminder*`,
    ``,
    `Hello ${name},`,
    ``,
    `Your *Year ${yearNum} of ${years}* annual maintenance inspection is due soon:`,
    ``,
    `• *Vehicle:* ${vehicle} (${plate})`,
    `• *Service:* ${serviceLabel}`,
    `• *Due Date:* ${formatDisplayDate(due)}`,
    ``,
    `Please reply to this message or contact *KPCustom Detailing Studio* to book your studio bay.`,
    ``,
    `Thank you for choosing *KPCustom Detailing Studio*!`,
  ].join('\n');
}

function buildWelcomeText({ name, vehicle, plate, service, date, years, note }) {
  const serviceLabel = SERVICE_LABELS[service] || service;
  const startLabel = formatDisplayDate(date);
  if (years === 0) {
    const lines = [
      `*KPCustom Detailing Studio — One-Time Service Summary*`,
      ``,
      `Hello ${name},`,
      ``,
      `Your one-time *${serviceLabel}* service is complete.`,
      ``,
      `• *Vehicle:* ${vehicle} (${plate})`,
      `• *Completion Date:* ${startLabel}`,
    ];
    if (note) lines.push(`• *Studio Note:* ${note}`);
    lines.push(
      ``,
      `Thank you for choosing *KPCustom Detailing Studio*!`,
      ``,
      `Warm regards,`,
      `*Team KPCustom Detailing Studio*`
    );
    return lines.join('\n');
  }

  const endDate = anniversary(date, years);
  const firstDue = anniversary(date, 1);

  const welcomeLines = [
    `*KPCustom Detailing Studio — Service Completion & Care Summary*`,
    ``,
    `Hello ${name},`,
    ``,
    `Your vehicle detailing service is now complete. Here are your service & care package details:`,
    ``,
    `• *Vehicle:* ${vehicle} (${plate})`,
    `• *Service:* ${serviceLabel}`,
    `• *Completion Date:* ${startLabel}`,
    `• *Annual Service Plan:* ${years}-Year Annual Maintenance (${years} annual visits)`,
    `• *Coverage Period:* ${startLabel} to ${formatDisplayDate(endDate)}`,
    `• *First Annual Inspection Due:* ${formatDisplayDate(firstDue)}`,
  ];
  if (note) welcomeLines.push(`• *Studio Note:* ${note}`);
  welcomeLines.push(
    ``,
    `Thank you for choosing *KPCustom Detailing Studio* and trusting us with your vehicle. We will send a reminder 7 days before each annual visit.`,
    ``,
    `Warm regards,`,
    `*Team KPCustom Detailing Studio*`
  );
  return welcomeLines.join('\n');
}

app.post('/api/jobs', async (req, res) => {
  if (!requireDbConfig(res)) return;
  const valid = validateJobInput(req.body, { requireConsent: true });
  if (!valid) {
    return res.status(400).json({
      error: 'All required fields must be valid (including 10-digit mobile number and customer consent).',
    });
  }

  const { name, company_name, phone, vehicle, plate, service, date, years, consent, note } = valid;
  const now = Date.now();
  const job = {
    id: crypto.randomUUID(),
    name,
    company_name,
    phone,
    vehicle,
    plate,
    service,
    date,
    years,
    consent,
    whatsapp_status: 'Pending',
    maintenance: [],
    createdAt: new Date(now).toISOString(),
  };
  if (note) job.customMessage = note;

  const msgDocs = [
    {
      id: crypto.randomUUID(),
      jobId: job.id,
      phone: job.phone,
      customerName: name,
      company_name,
      due: day(),
      text: buildWelcomeText({ name, vehicle, plate, service, date, years: job.years, note }),
      status: 'pending',
      isCampaignWelcome: true,
      createdAt: new Date(now).toISOString(),
    },
  ];

  for (let i = 1; i <= job.years; i++) {
    const due = anniversary(date, i);
    const r = new Date(due + 'T00:00:00Z');
    r.setUTCDate(r.getUTCDate() - 7);
    job.maintenance.push({ due, completed: false });
    msgDocs.push({
      id: crypto.randomUUID(),
      jobId: job.id,
      phone: job.phone,
      due: r.toISOString().slice(0, 10),
      text: buildReminderText({ name, vehicle, plate, service, years: job.years, yearNum: i, due }),
      status: 'pending',
      createdAt: new Date(now + i).toISOString(),
    });
  }

  try {
    const { jobs, messages } = await getCollections();
    await jobs.insertOne({ ...job });
    await messages.insertMany(msgDocs.map((m) => ({ ...m })));
    await triggerQueueProcessing({ awaitOnVercelMs: 12000 });
    await bumpDataVersion();
    res.json(job);
  } catch (err) {
    console.error('Create job error:', err.message);
    res.status(500).json({ error: 'Unable to save service record.' });
  }
});

app.post('/api/jobs/:id/update', validateSafeId, async (req, res) => {
  if (!requireDbConfig(res)) return;
  try {
    const { jobs, messages } = await getCollections();
    const existing = await jobs.findOne({ id: req.params.id });
    if (!existing) return res.sendStatus(404);

    const valid = validateJobInput(req.body, {
      requireConsent: false,
      allowImportedPartials: Boolean(existing.importedFromExcel),
    });
    if (!valid) {
      return res.status(400).json({
        error: 'All required fields must be valid (including 10-digit mobile number).',
      });
    }

    const { name, company_name, phone, vehicle, plate, service, date, years, note } = valid;
    const nextCompany =
      req.body && ('companyName' in req.body || 'company_name' in req.body)
        ? company_name
        : String(existing.company_name || '');
    const scheduleChanged = existing.date !== date || Number(existing.years) !== years;
    const noteChanged = String(existing.customMessage || '') !== note;
    const detailsChanged =
      scheduleChanged ||
      existing.name !== name ||
      String(existing.company_name || '') !== nextCompany ||
      existing.vehicle !== vehicle ||
      existing.plate !== plate ||
      existing.service !== service;

    let maintenance = Array.isArray(existing.maintenance) ? existing.maintenance : [];
    if (scheduleChanged) {
      if (years === 0) {
        maintenance = [];
      } else {
        const nextMaint = [];
        for (let i = 1; i <= years; i++) {
          const due = anniversary(date, i);
          const prev = maintenance.find((m) => m.due === due) || maintenance[i - 1];
          nextMaint.push(prev && prev.completed ? { ...prev, due } : { due, completed: false });
        }
        maintenance = nextMaint;
      }
    }

    const updateDoc = {
      $set: {
        name,
        company_name: nextCompany,
        phone,
        vehicle,
        plate,
        service,
        date,
        years,
        maintenance,
      },
    };
    if (note) updateDoc.$set.customMessage = note;
    else updateDoc.$unset = { customMessage: '' };

    await jobs.updateOne({ id: req.params.id }, updateDoc);

    await messages.updateMany(
      { jobId: req.params.id, status: { $in: ['pending', 'review', 'sending', 'cancelled'] } },
      { $set: { phone } }
    );
    if (existing.phone !== phone && existing.consent) {
      await messages.updateMany(
        { jobId: req.params.id, status: 'review' },
        { $set: { status: 'pending' }, $unset: { error: '' } }
      );
    }

    if (detailsChanged || noteChanged) {
      if (years === 0) {
        await messages.deleteMany({
          jobId: req.params.id,
          status: { $ne: 'sent' },
          text: /Annual Maintenance Reminder|maintenance for .* is due on/i,
        });
      }

      const existingMsgs = await messages
        .find({ jobId: req.params.id, status: { $in: ['pending', 'cancelled'] } })
        .sort({ createdAt: 1 })
        .toArray();

      const nonSentWelcomes = existingMsgs.filter((m) =>
        /Service Completion & Care Summary|One-Time Service Summary/i.test(String(m.text || ''))
      );
      if (nonSentWelcomes.length) {
        const welcomeText = buildWelcomeText({ name, vehicle, plate, service, date, years, note });
        for (const wMsg of nonSentWelcomes) {
          await messages.updateOne({ id: wMsg.id }, { $set: { text: welcomeText, phone } });
        }
      }

      if (detailsChanged) {
        const nonSentReminders = existingMsgs.filter((m) =>
          /Annual Maintenance Reminder|maintenance for .* is due on/i.test(String(m.text || ''))
        );
        if (
          years > 0 &&
          (nonSentReminders.length || Number(existing.years) === 0)
        ) {
          for (const rem of nonSentReminders) {
            await messages.deleteMany({ id: rem.id });
          }
          const now = Date.now();
          const rebuilt = [];
          maintenance.forEach((mItem, idx) => {
            if (mItem.completed) return;
            const r = new Date(mItem.due + 'T00:00:00Z');
            r.setUTCDate(r.getUTCDate() - 7);
            rebuilt.push({
              id: crypto.randomUUID(),
              jobId: req.params.id,
              phone,
              due: r.toISOString().slice(0, 10),
              text: buildReminderText({
                name,
                vehicle,
                plate,
                service,
                years,
                yearNum: idx + 1,
                due: mItem.due,
              }),
              status: existing.consent ? 'pending' : 'cancelled',
              createdAt: new Date(now + idx + 1).toISOString(),
            });
          });
          if (rebuilt.length) await messages.insertMany(rebuilt);
        }
      }
    }

    await triggerQueueProcessing({ awaitOnVercelMs: 12000 });
    await bumpDataVersion();
    res.json({ ok: true });
  } catch (err) {
    console.error('Update job error:', err.message);
    res.status(500).json({ error: 'Unable to update service record.' });
  }
});

app.post('/api/jobs/:id/delete', validateSafeId, async (req, res) => {
  if (!requireDbConfig(res)) return;
  try {
    const { jobs, messages } = await getCollections();
    const job = await jobs.findOne({ id: req.params.id });
    if (!job) return res.sendStatus(404);

    await messages.updateMany(
      { jobId: req.params.id, status: 'sent' },
      { $set: { customerName: job.name } }
    );
    await messages.deleteMany({ jobId: req.params.id, status: { $ne: 'sent' } });

    const deleted = await jobs.deleteOne({ id: req.params.id });
    if (!deleted.deletedCount) return res.sendStatus(404);
    triggerQueueProcessing();
    await bumpDataVersion();
    res.json({ ok: true });
  } catch (err) {
    console.error('Delete job error:', err.message);
    res.status(500).json({ error: 'Unable to delete customer.' });
  }
});

app.post('/api/jobs/:id/optout', validateSafeId, async (req, res) => {
  if (!requireDbConfig(res)) return;
  try {
    const { jobs, messages } = await getCollections();
    const upd = await jobs.updateOne({ id: req.params.id }, { $set: { consent: false } });
    if (!upd.matchedCount) return res.sendStatus(404);
    await messages.updateMany(
      { jobId: req.params.id, status: 'pending' },
      { $set: { status: 'cancelled' } }
    );
    await bumpDataVersion();
    res.json({ ok: true });
  } catch (err) {
    console.error('Opt-out error:', err.message);
    res.status(500).json({ error: 'Unable to cancel notifications.' });
  }
});

app.post('/api/jobs/:id/optin', validateSafeId, async (req, res) => {
  if (!requireDbConfig(res)) return;
  try {
    const { jobs, messages } = await getCollections();
    const upd = await jobs.updateOne({ id: req.params.id }, { $set: { consent: true } });
    if (!upd.matchedCount) return res.sendStatus(404);
    await messages.updateMany(
      { jobId: req.params.id, status: 'cancelled' },
      { $set: { status: 'pending' }, $unset: { error: '' } }
    );
    await triggerQueueProcessing({ awaitOnVercelMs: 12000 });
    await bumpDataVersion();
    res.json({ ok: true });
  } catch (err) {
    console.error('Opt-in error:', err.message);
    res.status(500).json({ error: 'Unable to reactivate notifications.' });
  }
});

app.post('/api/jobs/:id/complete', validateSafeId, async (req, res) => {
  if (!requireDbConfig(res)) return;
  const due = req.body && typeof req.body.due === 'string' ? req.body.due.trim() : '';
  if (!ISO_DATE_RE.test(due)) {
    return res.status(400).json({ error: 'Valid due date is required.' });
  }

  try {
    const { jobs } = await getCollections();
    const completedDate =
      typeof req.body.completedDate === 'string' && ISO_DATE_RE.test(req.body.completedDate)
        ? req.body.completedDate
        : day();
    const work = typeof req.body.workDone === 'string' ? req.body.workDone.trim().slice(0, 300) : '';
    const by = typeof req.body.completedBy === 'string' ? req.body.completedBy.trim().slice(0, 60) : '';

    const setFields = {
      'maintenance.$.completed': true,
      'maintenance.$.completedAt': new Date().toISOString(),
      'maintenance.$.completedDate': completedDate,
    };
    if (work) setFields['maintenance.$.workDone'] = work;
    if (by) setFields['maintenance.$.completedBy'] = by;

    const upd = await jobs.updateOne(
      { id: req.params.id, 'maintenance.due': due },
      { $set: setFields }
    );
    if (!upd.matchedCount) return res.sendStatus(404);
    await bumpDataVersion();
    res.json({ ok: true });
  } catch (err) {
    console.error('Complete maintenance error:', err.message);
    res.status(500).json({ error: 'Unable to save maintenance details.' });
  }
});

app.post('/api/jobs/:id/work', validateSafeId, async (req, res) => {
  if (!requireDbConfig(res)) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const workIdProvided = body.workId !== undefined;
  const workId = typeof body.workId === 'string' ? body.workId.trim() : '';
  const completedDate =
    typeof body.completedDate === 'string' ? body.completedDate.trim() : '';
  const workDone = typeof body.workDone === 'string' ? body.workDone.trim() : '';
  const completedBy = typeof body.completedBy === 'string' ? body.completedBy.trim() : '';
  const workIdIsValid =
    !workIdProvided ||
    (typeof body.workId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(workId));

  if (
    !workIdIsValid ||
    !ISO_DATE_RE.test(completedDate) ||
    !workDone ||
    workDone.length > 300 ||
    !completedBy ||
    completedBy.length > 60
  ) {
    return res.status(400).json({ error: 'Valid work details, date, and advisor are required.' });
  }

  try {
    const { jobs } = await getCollections();
    const now = new Date().toISOString();
    const result = workId
      ? await jobs.updateOne(
          { id: req.params.id, 'workHistory.id': workId },
          {
            $set: {
              'workHistory.$.workDone': workDone,
              'workHistory.$.completedBy': completedBy,
              'workHistory.$.completedDate': completedDate,
              'workHistory.$.updatedAt': now,
            },
          }
        )
      : await jobs.updateOne(
          { id: req.params.id },
          {
            $push: {
              workHistory: {
                id: crypto.randomUUID(),
                workDone,
                completedBy,
                completedDate,
                createdAt: now,
              },
            },
          }
        );

    if (!result.matchedCount) return res.sendStatus(404);
    await bumpDataVersion();
    res.json({ ok: true });
  } catch (err) {
    console.error('Save additional vehicle work error:', err.message);
    res.status(500).json({ error: 'Unable to save additional vehicle work.' });
  }
});

app.post('/api/messages/:id/retry', validateSafeId, async (req, res) => {
  if (!requireDbConfig(res)) return;
  try {
    const { messages } = await getCollections();
    const upd = await messages.updateOne(
      { id: req.params.id, status: { $in: ['review', 'sending'] } },
      { $set: { status: 'pending' }, $unset: { error: '' } }
    );
    if (!upd.matchedCount) return res.sendStatus(400);
    await triggerQueueProcessing({ awaitOnVercelMs: 12000 });
    await bumpDataVersion();
    res.json({ ok: true });
  } catch (err) {
    console.error('Retry message error:', err.message);
    res.status(500).json({ error: 'Unable to retry message.' });
  }
});

// Public login & authenticated studio views
app.get('/', (req, res) => {
  const missingEnv = getMissingEnvNames();
  if ((IS_VERCEL || IS_RENDER) && missingEnv.length) {
    const hostLabel = IS_RENDER ? 'Render' : 'Vercel';
    setNoStore(res);
    return res
      .status(503)
      .type('html')
      .send(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Setup Required — KPCustom</title><link rel="stylesheet" href="/styles.css"></head><body><main class="login-stage"><div class="studio-card" style="max-width:540px;width:100%;"><h1>${hostLabel} Environment Setup Required</h1><p class="card-desc" style="margin-top:8px;">Add these Environment Variables in ${hostLabel} Service Settings &rarr; Environment, then Redeploy:</p><ul style="margin:14px 0 0;padding-left:20px;font-family:var(--font-mono);font-size:13px;">${missingEnv
          .map((k) => `<li>${k}</li>`)
          .join('')}</ul></div></main></body></html>`
      );
  }
  const file = isAdmin(req) ? 'index.html' : 'login.html';
  sendNoStoreFile(res, path.join(VIEWS_DIR, file));
});

app.get('/index.html', (req, res) => {
  res.redirect(301, '/');
});

app.get('/login.html', (req, res) => {
  res.redirect(301, '/login');
});

app.get('/login', (req, res) => {
  if (isAdmin(req)) return res.redirect('/');
  sendNoStoreFile(res, path.join(VIEWS_DIR, 'login.html'));
});

app.get('/app.js', (req, res) => {
  if (!isAdmin(req)) {
    setNoStore(res);
    return res.status(401).type('application/javascript').send('// Authentication required');
  }
  res.setHeader('Cache-Control', 'private, max-age=120, must-revalidate');
  res.sendFile(path.join(VIEWS_DIR, 'app.js'), (err) => {
    if (!err || isAbortedRequestError(err, res)) return;
    console.error('Error sending app.js:', err.message);
    if (!res.headersSent && !res.writableEnded) res.sendStatus(500);
  });
});

app.get(
  Object.keys(PROTECTED_PAGES).map((route) => `${route}.html`),
  (req, res) => {
    const cleanTarget = req.path.slice(0, -'.html'.length);
    res.redirect(301, cleanTarget);
  }
);

app.get(Object.keys(PROTECTED_PAGES), (req, res) => {
  const cleanPath = req.path.replace(/\/+$/, '') || '/';
  if (!isAdmin(req)) {
    return res.redirect('/?next=' + encodeURIComponent(cleanPath));
  }
  sendNoStoreFile(res, path.join(VIEWS_DIR, PROTECTED_PAGES[cleanPath]));
});

app.use(express.static(PUBLIC_DIR, { maxAge: '10m', etag: true }));

app.use((req, res) => {
  if (req.path === '/api' || req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found.' });
  }
  if (!isAdmin(req)) {
    return res.redirect('/');
  }
  res.status(404).send('Not found');
});

if (require.main === module) {
  const PORT = Number(process.env.PORT || 3000);
  const HOST = process.env.HOST || (IS_RENDER ? '0.0.0.0' : '127.0.0.1');
  const missingEnv = getMissingEnvNames();
  if (IS_RENDER && missingEnv.length) {
    console.error(`Render configuration warning — missing environment variables: ${missingEnv.join(', ')}`);
  }
  if (!IS_RENDER || hasMongoUri()) {
    wa.init().catch((err) => {
      console.error('WhatsApp init error:', formatMongoError(err));
    });
  }
  const httpServer = app.listen(PORT, HOST, () => {
    const rawUri = String(process.env.MONGODB_URI || '').trim();
    const modeLabel = hasMongoUri()
      ? 'MongoDB Atlas'
      : rawUri
      ? 'Local JSON (replace <db_password> in .env to enable MongoDB Atlas)'
      : 'Local JSON (data.json — add MONGODB_URI in .env for Atlas)';
    const displayHost = HOST === '0.0.0.0' ? '0.0.0.0' : 'localhost';
    console.log(`http://${displayHost}:${PORT} [${modeLabel}, env=${RUNTIME_ENVIRONMENT}]`);
  });

  const gracefulShutdown = async (signal) => {
    console.log(`Received ${signal}, shutting down cleanly...`);
    const forceTimer = setTimeout(() => process.exit(0), 8000);
    forceTimer.unref?.();
    await Promise.allSettled([
      new Promise((resolve) => httpServer.close(() => resolve())),
      wa.shutdown(),
    ]);
    process.exit(0);
  };
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

app.wa = wa;
module.exports = app;
