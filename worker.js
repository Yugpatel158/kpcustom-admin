require('dotenv').config();
const { hasMongoUri, getDb, getCollections, getSetting, setSetting } = require('./db');
const { createWhatsAppManager } = require('./whatsapp-local');

function day() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

if (!hasMongoUri()) {
  console.error('MONGODB_URI is required to run the standalone WhatsApp worker.');
  process.exit(1);
}

const wa = createWhatsAppManager({ getCollections, getDb, hasMongoUri, getSetting, setSetting, day, isVercel: false });
wa.init().then(() => {
  console.log('KPCustom WhatsApp worker running and synced with MongoDB Atlas.');
});
