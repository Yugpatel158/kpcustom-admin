require('dotenv').config();
const express = require('express');
const session = require('express-session');
const { MongoStore } = require('connect-mongo');
const path = require('path');
const crypto = require('crypto');
const { DB_NAME, hasMongoUri, getClientPromise, getDb, getCollections } = require('./db');

const IS_VERCEL = Boolean(process.env.VERCEL);

if (!process.env.ADMIN_PASSWORD || !process.env.SESSION_SECRET) {
  throw new Error('Set ADMIN_PASSWORD and SESSION_SECRET in environment variables.');
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json());

const sessionConfig = {
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: 'auto',
    maxAge: 86400000,
  },
};

if (hasMongoUri()) {
  const store = MongoStore.create({
    clientPromise: getClientPromise(),
    dbName: DB_NAME,
    collectionName: 'sessions',
    ttl: 86400,
  });
  store.on('error', (err) => {
    console.error('Session store error:', err.message);
  });
  sessionConfig.store = store;
}

app.use(session(sessionConfig));

let wa = {
  getState: () => ({ status: 'Desktop worker required (Vercel)', qr: null }),
  connect: () => 'Desktop worker required (Vercel)',
  disconnect: async () => {},
  processQueue: async () => {},
  init: async () => {},
};

if (!IS_VERCEL) {
  const localModule = './whatsapp-local';
  const { createWhatsAppManager } = require(localModule);
  wa = createWhatsAppManager({ getCollections, day });
}

const SERVICE_LABELS = {
  PPF: 'Paint Protection Film (PPF)',
  Wrap: 'Bespoke Vinyl Wrap',
  Coating: '9H Ceramic Coating',
};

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
  if (IS_VERCEL && !hasMongoUri()) {
    res.status(503).json({
      error: 'Database not configured. Set MONGODB_URI in Vercel Environment Variables.',
    });
    return false;
  }
  return true;
}

app.get('/api/health', async (req, res) => {
  if (!requireDbConfig(res)) return;
  if (!hasMongoUri()) {
    return res.json({ ok: true, db: 'local-json', vercel: false });
  }
  try {
    const db = await getDb();
    await db.command({ ping: 1 });
    res.json({ ok: true, db: 'connected', vercel: IS_VERCEL });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/login', (req, res) => {
  if (req.body.password !== process.env.ADMIN_PASSWORD) return res.sendStatus(401);
  req.session.regenerate((e) => {
    if (e) return res.sendStatus(500);
    req.session.admin = true;
    if (wa.getState().status === 'Connected') wa.processQueue();
    res.json({ ok: true });
  });
});

app.use('/api', (req, res, next) => (req.session && req.session.admin ? next() : res.sendStatus(401)));

app.post('/api/logout', (req, res) => req.session.destroy(() => res.json({ ok: true })));

app.get('/api/state', async (req, res) => {
  if (!requireDbConfig(res)) return;
  try {
    const { jobs, messages, mode } = await getCollections();
    const [jobList, msgList] = await Promise.all([
      jobs.find({}, { projection: { _id: 0 } }).sort({ createdAt: 1 }).toArray(),
      messages.find({}, { projection: { _id: 0 } }).sort({ createdAt: 1 }).toArray(),
    ]);
    res.json({ ...wa.getState(), storage: mode === 'mongodb-atlas' ? 'MongoDB Atlas' : 'Local JSON (data.json)', jobs: jobList, messages: msgList });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/connect', (req, res) => {
  if (IS_VERCEL) {
    return res.status(400).json({
      error: 'WhatsApp Web QR requires a local desktop process (npm start). Queued messages are saved safely in MongoDB Atlas.',
    });
  }
  res.json({ status: wa.connect() });
});

app.post('/api/disconnect', async (req, res) => {
  try {
    await wa.disconnect();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function validateJobInput(body, { requireConsent = true } = {}) {
  let { name, phone, vehicle, plate, service, date, years, consent, customMessage } = body || {};
  name = String(name || '').trim();
  vehicle = String(vehicle || '').trim();
  plate = String(plate || '').trim().toUpperCase();
  const note = String(customMessage || '').trim().slice(0, 400);
  phone = String(phone || '').replace(/\D/g, '');
  if (phone.length === 10) phone = '91' + phone;

  if (
    name.length < 2 ||
    vehicle.length < 2 ||
    !/^[A-Z0-9 -]{4,15}$/.test(plate) ||
    !/^91\d{10}$/.test(phone) ||
    !['PPF', 'Wrap', 'Coating'].includes(service) ||
    ![3, 5].includes(Number(years)) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date || '') ||
    !Number.isFinite(Date.parse(date)) ||
    (requireConsent && consent !== true)
  ) {
    return null;
  }

  return {
    name,
    phone,
    vehicle,
    plate,
    service,
    date,
    years: Number(years),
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
    `Your complimentary *Year ${yearNum} of ${years}* maintenance inspection is due soon:`,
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

app.post('/api/jobs', async (req, res) => {
  if (!requireDbConfig(res)) return;
  const valid = validateJobInput(req.body, { requireConsent: true });
  if (!valid) {
    return res.status(400).json({
      error: 'All required fields must be valid (including 10-digit mobile number and customer consent).',
    });
  }

  const { name, phone, vehicle, plate, service, date, years, consent, note } = valid;
  const now = Date.now();
  const job = {
    id: crypto.randomUUID(),
    name,
    phone,
    vehicle,
    plate,
    service,
    date,
    years,
    consent,
    maintenance: [],
    createdAt: new Date(now).toISOString(),
  };
  if (note) job.customMessage = note;

  const serviceLabel = SERVICE_LABELS[service] || service;
  const startLabel = formatDisplayDate(date);
  const endDate = anniversary(date, job.years);
  const firstDue = anniversary(date, 1);

  const welcomeLines = [
    `*KPCustom Detailing Studio — Service Completion & Care Summary*`,
    ``,
    `Hello ${name},`,
    ``,
    `Your vehicle detailing service is now complete. Here are your service & care package details:`,
    ``,
    `• *Vehicle:* ${vehicle} (${job.plate})`,
    `• *Service:* ${serviceLabel}`,
    `• *Completion Date:* ${startLabel}`,
    `• *Care Package:* ${job.years}-Year Free Annual Maintenance (${job.years} annual visits)`,
    `• *Coverage Period:* ${startLabel} to ${formatDisplayDate(endDate)}`,
    `• *First Free Inspection Due:* ${formatDisplayDate(firstDue)}`,
  ];
  if (note) welcomeLines.push(`• *Studio Note:* ${note}`);
  welcomeLines.push(
    ``,
    `Thank you for choosing *KPCustom Detailing Studio* and trusting us with your vehicle. We will send a reminder 7 days before each annual visit.`,
    ``,
    `Warm regards,`,
    `*Team KPCustom Detailing Studio*`
  );

  const msgDocs = [
    {
      id: crypto.randomUUID(),
      jobId: job.id,
      phone: job.phone,
      due: day(),
      text: welcomeLines.join('\n'),
      status: 'pending',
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
    wa.processQueue();
    res.json(job);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/jobs/:id/update', async (req, res) => {
  if (!requireDbConfig(res)) return;
  const valid = validateJobInput(req.body, { requireConsent: false });
  if (!valid) {
    return res.status(400).json({
      error: 'All required fields must be valid (including 10-digit mobile number).',
    });
  }

  try {
    const { jobs, messages } = await getCollections();
    const existing = await jobs.findOne({ id: req.params.id });
    if (!existing) return res.sendStatus(404);

    const { name, phone, vehicle, plate, service, date, years, note } = valid;
    const scheduleChanged = existing.date !== date || Number(existing.years) !== years;
    const detailsChanged =
      scheduleChanged ||
      existing.name !== name ||
      existing.vehicle !== vehicle ||
      existing.plate !== plate ||
      existing.service !== service;

    let maintenance = Array.isArray(existing.maintenance) ? existing.maintenance : [];
    if (scheduleChanged) {
      const nextMaint = [];
      for (let i = 1; i <= years; i++) {
        const due = anniversary(date, i);
        const prev = maintenance.find((m) => m.due === due) || maintenance[i - 1];
        nextMaint.push(prev && prev.completed ? { ...prev, due } : { due, completed: false });
      }
      maintenance = nextMaint;
    }

    const updateDoc = {
      $set: {
        name,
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

    // Keep queued/non-sent messages synced with the updated phone and details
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

    if (detailsChanged) {
      const existingMsgs = await messages
        .find({ jobId: req.params.id, status: { $in: ['pending', 'cancelled'] } })
        .sort({ createdAt: 1 })
        .toArray();
      const nonSentReminders = existingMsgs.filter((m) =>
        /Annual Maintenance Reminder|maintenance for .* is due on/i.test(String(m.text || ''))
      );
      if (nonSentReminders.length) {
        for (const rem of nonSentReminders) {
          await messages.deleteMany({ id: rem.id });
        }
        const now = Date.now();
        const rebuilt = maintenance.map((mItem, idx) => {
          const r = new Date(mItem.due + 'T00:00:00Z');
          r.setUTCDate(r.getUTCDate() - 7);
          return {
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
          };
        });
        if (rebuilt.length) await messages.insertMany(rebuilt);
      }
    }

    wa.processQueue();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/jobs/:id/optout', async (req, res) => {
  if (!requireDbConfig(res)) return;
  try {
    const { jobs, messages } = await getCollections();
    const upd = await jobs.updateOne({ id: req.params.id }, { $set: { consent: false } });
    if (!upd.matchedCount) return res.sendStatus(404);
    await messages.updateMany(
      { jobId: req.params.id, status: 'pending' },
      { $set: { status: 'cancelled' } }
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/jobs/:id/optin', async (req, res) => {
  if (!requireDbConfig(res)) return;
  try {
    const { jobs, messages } = await getCollections();
    const upd = await jobs.updateOne({ id: req.params.id }, { $set: { consent: true } });
    if (!upd.matchedCount) return res.sendStatus(404);
    await messages.updateMany(
      { jobId: req.params.id, status: 'cancelled' },
      { $set: { status: 'pending' }, $unset: { error: '' } }
    );
    wa.processQueue();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/jobs/:id/complete', async (req, res) => {
  if (!requireDbConfig(res)) return;
  try {
    const { jobs } = await getCollections();
    const completedDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.completedDate || ''))
      ? req.body.completedDate
      : day();
    const work = String(req.body.workDone || '').trim().slice(0, 300);
    const by = String(req.body.completedBy || '').trim().slice(0, 60);

    const setFields = {
      'maintenance.$.completed': true,
      'maintenance.$.completedAt': new Date().toISOString(),
      'maintenance.$.completedDate': completedDate,
    };
    if (work) setFields['maintenance.$.workDone'] = work;
    if (by) setFields['maintenance.$.completedBy'] = by;

    const upd = await jobs.updateOne(
      { id: req.params.id, 'maintenance.due': req.body.due },
      { $set: setFields }
    );
    if (!upd.matchedCount) return res.sendStatus(404);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/messages/:id/retry', async (req, res) => {
  if (!requireDbConfig(res)) return;
  try {
    const { messages } = await getCollections();
    const upd = await messages.updateOne(
      { id: req.params.id, status: { $in: ['review', 'sending'] } },
      { $set: { status: 'pending' }, $unset: { error: '' } }
    );
    if (!upd.matchedCount) return res.sendStatus(400);
    wa.processQueue();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

if (!IS_VERCEL) {
  app.use(express.static(path.join(__dirname, 'public')));
}

if (require.main === module) {
  const PORT = Number(process.env.PORT || 3000);
  wa.init();
  app.listen(PORT, '127.0.0.1', () => {
    const rawUri = String(process.env.MONGODB_URI || '').trim();
    const modeLabel = hasMongoUri()
      ? 'MongoDB Atlas'
      : rawUri
      ? 'Local JSON (replace <db_password> in .env to enable MongoDB Atlas)'
      : 'Local JSON (data.json — add MONGODB_URI in .env for Atlas)';
    console.log(`http://localhost:${PORT} [${modeLabel}]`);
  });
}

module.exports = app;
