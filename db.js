const fs = require('fs');
const path = require('path');
const { MongoClient } = require('mongodb');

const DB_NAME = process.env.MONGODB_DB || 'kpcustom_studio';
const JSON_FILE = path.join(__dirname, 'data.json');

function hasPlaceholder(uri) {
  return /<(db_password|password|username|cluster)>/i.test(String(uri || ''));
}

function hasMongoUri() {
  const uri = String(process.env.MONGODB_URI || '').trim();
  return Boolean(uri) && !hasPlaceholder(uri);
}

function getUri() {
  const uri = String(process.env.MONGODB_URI || '').trim();
  if (!uri) {
    throw new Error('Missing MONGODB_URI environment variable.');
  }
  if (hasPlaceholder(uri)) {
    throw new Error('Replace <db_password> placeholder in MONGODB_URI with your real MongoDB Atlas password.');
  }
  return uri;
}

function formatMongoError(err) {
  const raw = String(err?.message || err || 'Unknown database error');
  if (
    err?.code === 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR' ||
    err?.cause?.cause?.code === 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR' ||
    /tlsv1 alert internal error|SSL alert number 80/i.test(raw)
  ) {
    return 'MongoDB Atlas rejected the TLS handshake (SSL alert 80). Verify your current IP (or 0.0.0.0/0) is allowed in Atlas Network Access and that the cluster is not paused.';
  }
  return raw.replace(/mongodb(\+srv)?:\/\/[^@\s]+@/gi, 'mongodb$1://<redacted>@');
}

function getGlobalCache() {
  if (!globalThis.__kpMongo) {
    globalThis.__kpMongo = {
      clientPromise: null,
      indexesPromise: null,
    };
  }
  return globalThis.__kpMongo;
}

function getClientPromise() {
  const cache = getGlobalCache();
  if (!cache.clientPromise) {
    const client = new MongoClient(getUri(), {
      maxPoolSize: 5,
      minPoolSize: 0,
      serverSelectionTimeoutMS: 10000,
      connectTimeoutMS: 10000,
    });
    cache.clientPromise = client.connect().catch((err) => {
      cache.clientPromise = null;
      throw err;
    });
  }
  return cache.clientPromise;
}

async function ensureIndexes(db) {
  const cache = getGlobalCache();
  if (!cache.indexesPromise) {
    cache.indexesPromise = Promise.all([
      db.collection('jobs').createIndex({ id: 1 }, { unique: true }),
      db.collection('jobs').createIndex({ createdAt: 1 }),
      db.collection('jobs').createIndex({ createdAt: -1 }),
      db.collection('jobs').createIndex({ service: 1, years: 1 }),
      db.collection('jobs').createIndex({ years: 1, createdAt: -1 }),
      db.collection('jobs').createIndex({ 'maintenance.due': 1, 'maintenance.completed': 1 }),
      db.collection('messages').createIndex({ id: 1 }, { unique: true }),
      db.collection('messages').createIndex({ jobId: 1 }),
      db.collection('messages').createIndex({ status: 1, due: 1 }),
      db.collection('messages').createIndex({ status: 1, createdAt: -1 }),
      db.collection('messages').createIndex({ createdAt: -1 }),
      db.collection('messages').createIndex({ sentAt: -1 }),
      db.collection('login_attempts').createIndex({ ip: 1 }, { unique: true }),
      db.collection('login_attempts').createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 }),
      db.collection('sessions').createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 }),
    ]).catch((err) => {
      cache.indexesPromise = null;
      throw err;
    });
  }
  return cache.indexesPromise;
}

async function getDb() {
  const client = await getClientPromise();
  const db = client.db(DB_NAME);
  await ensureIndexes(db);
  return db;
}

/* Local JSON fallback adapter (used only locally when MONGODB_URI is empty) */
let jsonCache = null;

function loadJsonStore() {
  if (!jsonCache) {
    jsonCache = fs.existsSync(JSON_FILE)
      ? JSON.parse(fs.readFileSync(JSON_FILE, 'utf8'))
      : { jobs: [], messages: [] };
    if (!Array.isArray(jsonCache.jobs)) jsonCache.jobs = [];
    if (!Array.isArray(jsonCache.messages)) jsonCache.messages = [];
  }
  return jsonCache;
}

function saveJsonStore() {
  const data = loadJsonStore();
  fs.writeFileSync(JSON_FILE + '.tmp', JSON.stringify(data, null, 2));
  fs.renameSync(JSON_FILE + '.tmp', JSON_FILE);
}

function matchesCondition(val, cond) {
  if (cond instanceof RegExp) {
    return cond.test(String(val ?? ''));
  }
  if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
    if ('$regex' in cond) {
      const rx = cond.$regex instanceof RegExp ? cond.$regex : new RegExp(cond.$regex, cond.$options || '');
      if (!rx.test(String(val ?? ''))) return false;
    }
    if ('$lte' in cond && !(String(val ?? '') <= String(cond.$lte))) return false;
    if ('$lt' in cond && !(String(val ?? '') < String(cond.$lt))) return false;
    if ('$gte' in cond && !(String(val ?? '') >= String(cond.$gte))) return false;
    if ('$gt' in cond && !(String(val ?? '') > String(cond.$gt))) return false;
    if ('$in' in cond && !cond.$in.includes(val)) return false;
    if ('$nin' in cond && cond.$nin.includes(val)) return false;
    if ('$ne' in cond && val === cond.$ne) return false;
    return true;
  }
  return val === cond;
}

function matchesFilter(doc, filter = {}) {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === '$or' && Array.isArray(cond)) {
      return cond.some((sub) => matchesFilter(doc, sub));
    }
    if (key === '$and' && Array.isArray(cond)) {
      return cond.every((sub) => matchesFilter(doc, sub));
    }
    if (key === 'maintenance' && cond && typeof cond === 'object' && cond.$elemMatch) {
      return Array.isArray(doc.maintenance) && doc.maintenance.some((m) => matchesFilter(m, cond.$elemMatch));
    }
    if (key === 'maintenance.due') {
      return Array.isArray(doc.maintenance) && doc.maintenance.some((m) => matchesCondition(m.due, cond));
    }
    if (key === 'maintenance.completed') {
      return Array.isArray(doc.maintenance) && doc.maintenance.some((m) => matchesCondition(m.completed, cond));
    }
    if (key === 'workHistory.id') {
      return Array.isArray(doc.workHistory) && doc.workHistory.some((w) => matchesCondition(w.id, cond));
    }
    return matchesCondition(doc[key], cond);
  });
}

function applyUpdate(doc, filter, update) {
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      if (k.startsWith('maintenance.$.') && 'maintenance.due' in filter) {
        const subKey = k.slice('maintenance.$.'.length);
        const item = (doc.maintenance || []).find((m) => m.due === filter['maintenance.due']);
        if (item) item[subKey] = v;
      } else if (k.startsWith('workHistory.$.') && 'workHistory.id' in filter) {
        const subKey = k.slice('workHistory.$.'.length);
        const item = (doc.workHistory || []).find((w) => w.id === filter['workHistory.id']);
        if (item) item[subKey] = v;
      } else {
        doc[k] = v;
      }
    }
  }
  if (update.$push) {
    for (const [k, v] of Object.entries(update.$push)) {
      if (!Array.isArray(doc[k])) doc[k] = [];
      doc[k].push(v);
    }
  }
  if (update.$unset) {
    for (const k of Object.keys(update.$unset)) {
      delete doc[k];
    }
  }
}

function makeJsonCollection(key) {
  const getArr = () => loadJsonStore()[key];
  return {
    find(filter = {}) {
      let items = getArr().filter((d) => matchesFilter(d, filter)).map((d) => ({ ...d }));
      let skipCount = 0;
      let limitCount = 0;
      return {
        sort(sortSpec = {}) {
          const entries = Object.entries(sortSpec);
          items.sort((a, b) => {
            for (const [field, dir] of entries) {
              const av = String(a[field] || '');
              const bv = String(b[field] || '');
              if (av !== bv) return av < bv ? -dir : dir;
            }
            return 0;
          });
          return this;
        },
        skip(n = 0) {
          skipCount = Math.max(0, Number(n) || 0);
          return this;
        },
        limit(n = 0) {
          limitCount = Math.max(0, Number(n) || 0);
          return this;
        },
        async toArray() {
          const sliced = skipCount ? items.slice(skipCount) : items;
          return limitCount > 0 ? sliced.slice(0, limitCount) : sliced;
        },
      };
    },
    async countDocuments(filter = {}) {
      return getArr().filter((d) => matchesFilter(d, filter)).length;
    },
    async findOne(filter = {}) {
      const found = getArr().find((d) => matchesFilter(d, filter));
      return found ? { ...found } : null;
    },
    async insertOne(doc) {
      getArr().push({ ...doc });
      saveJsonStore();
      return { insertedId: doc.id };
    },
    async insertMany(docs) {
      for (const d of docs) getArr().push({ ...d });
      saveJsonStore();
      return { insertedCount: docs.length };
    },
    async updateOne(filter, update) {
      const doc = getArr().find((d) => matchesFilter(d, filter));
      if (!doc) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(doc, filter, update);
      saveJsonStore();
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async updateMany(filter, update) {
      let count = 0;
      for (const doc of getArr()) {
        if (matchesFilter(doc, filter)) {
          applyUpdate(doc, filter, update);
          count++;
        }
      }
      if (count) saveJsonStore();
      return { matchedCount: count, modifiedCount: count };
    },
    async deleteOne(filter = {}) {
      const store = loadJsonStore();
      const idx = store[key].findIndex((doc) => matchesFilter(doc, filter));
      if (idx === -1) return { deletedCount: 0 };
      store[key].splice(idx, 1);
      saveJsonStore();
      return { deletedCount: 1 };
    },
    async deleteMany(filter = {}) {
      const store = loadJsonStore();
      const before = store[key].length;
      store[key] = store[key].filter((doc) => !matchesFilter(doc, filter));
      const deletedCount = before - store[key].length;
      if (deletedCount) saveJsonStore();
      return { deletedCount };
    },
  };
}

async function getCollections() {
  if (!hasMongoUri() && !process.env.VERCEL) {
    return {
      db: null,
      mode: 'local-json',
      jobs: makeJsonCollection('jobs'),
      messages: makeJsonCollection('messages'),
    };
  }
  const db = await getDb();
  return {
    db,
    mode: 'mongodb-atlas',
    jobs: db.collection('jobs'),
    messages: db.collection('messages'),
  };
}

async function getSetting(key) {
  if (!hasMongoUri() && !process.env.VERCEL) {
    const store = loadJsonStore();
    return store.settings && typeof store.settings === 'object'
      ? store.settings[key] || null
      : null;
  }
  const db = await getDb();
  return db.collection('settings').findOne({ _id: key });
}

async function setSetting(key, value) {
  if (!hasMongoUri() && !process.env.VERCEL) {
    const store = loadJsonStore();
    if (!store.settings || typeof store.settings !== 'object') store.settings = {};
    store.settings[key] = { _id: key, ...value };
    saveJsonStore();
    return;
  }
  const db = await getDb();
  await db.collection('settings').updateOne(
    { _id: key },
    { $set: { ...value } },
    { upsert: true }
  );
}

module.exports = {
  DB_NAME,
  hasMongoUri,
  formatMongoError,
  getClientPromise,
  getDb,
  getCollections,
  getSetting,
  setSetting,
};
