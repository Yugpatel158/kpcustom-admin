require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { getCollections, getClientPromise, hasMongoUri } = require('../db');

async function migrate() {
  if (!hasMongoUri()) {
    throw new Error('Set a valid MONGODB_URI in .env (replace <db_password> with your real MongoDB Atlas password).');
  }
  const file = path.join(__dirname, '..', 'data.json');
  if (!fs.existsSync(file)) {
    console.log('No data.json found to migrate.');
    return;
  }

  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const jobList = Array.isArray(raw.jobs) ? raw.jobs : [];
  const msgList = Array.isArray(raw.messages) ? raw.messages : [];

  const { jobs, messages } = await getCollections();

  let jobsUpserted = 0;
  for (let i = 0; i < jobList.length; i++) {
    const j = jobList[i];
    if (!j?.id) continue;
    const res = await jobs.updateOne(
      { id: j.id },
      { $setOnInsert: { ...j, createdAt: j.createdAt || new Date(Date.now() + i).toISOString() } },
      { upsert: true }
    );
    if (res.upsertedCount) jobsUpserted++;
  }

  let msgsUpserted = 0;
  for (let i = 0; i < msgList.length; i++) {
    const m = msgList[i];
    if (!m?.id) continue;
    const status = m.status === 'sending' ? 'pending' : m.status;
    const res = await messages.updateOne(
      { id: m.id },
      { $setOnInsert: { ...m, status, createdAt: m.createdAt || new Date(Date.now() + i).toISOString() } },
      { upsert: true }
    );
    if (res.upsertedCount) msgsUpserted++;
  }

  console.log(`Migration complete: ${jobsUpserted} jobs imported, ${msgsUpserted} messages imported.`);
}

migrate()
  .then(async () => {
    const client = await getClientPromise();
    await client.close();
    process.exit(0);
  })
  .catch((err) => {
    console.error('Migration failed:', err.message);
    process.exit(1);
  });
