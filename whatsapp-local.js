const fs = require('fs');
const path = require('path');
const QR = require('qrcode');
const { Client, LocalAuth } = require('whatsapp-web.js');

function createWhatsAppManager({ getCollections, day }) {
  let client = null;
  let status = 'Disconnected';
  let qr = null;
  let busy = false;
  let rerun = false;

  async function processQueue() {
    if (busy) {
      rerun = true;
      return;
    }
    if (status !== 'Connected' || !client) return;
    busy = true;
    try {
      const { jobs, messages } = await getCollections();
      do {
        rerun = false;
        const today = day();
        const dueMessages = await messages
          .find({ status: 'pending', due: { $lte: today } })
          .sort({ createdAt: 1, due: 1 })
          .toArray();

        for (const m of dueMessages) {
          if (status !== 'Connected' || !client) break;
          const job = await jobs.findOne({ id: m.jobId });
          if (!job?.consent) continue;

          const claim = await messages.updateOne(
            { id: m.id, status: 'pending' },
            { $set: { status: 'sending' } }
          );
          if (!claim.modifiedCount) continue;

          try {
            if (status !== 'Connected' || !client) {
              throw Object.assign(new Error('WhatsApp disconnected'), { transient: true });
            }
            const id = await client.getNumberId(m.phone);
            if (!id) throw new Error('Number not registered on WhatsApp');
            await client.sendMessage(id._serialized, m.text);
            await messages.updateOne(
              { id: m.id },
              {
                $set: { status: 'sent', sentAt: new Date().toISOString() },
                $unset: { error: '' },
              }
            );
          } catch (e) {
            const msg = String(e?.message || e);
            if (
              e?.transient ||
              status !== 'Connected' ||
              !client ||
              /session closed|target closed|protocol error|execution context|not ready|disconnected|econnreset/i.test(msg)
            ) {
              await messages.updateOne(
                { id: m.id },
                { $set: { status: 'pending' }, $unset: { error: '' } }
              );
              break;
            }
            await messages.updateOne(
              { id: m.id },
              { $set: { status: 'review', error: msg } }
            );
          }
        }
      } while (rerun && status === 'Connected' && client);
    } catch (err) {
      console.error('Queue processing error:', err.message);
    } finally {
      busy = false;
    }
  }

  function connect() {
    if (client && ['Starting', 'Scan QR', 'Connected'].includes(status)) {
      return status;
    }
    if (client) {
      try {
        client.destroy().catch(() => {});
      } catch {}
      client = null;
    }
    status = 'Starting';
    qr = null;

    const c = new Client({
      authStrategy: new LocalAuth(),
      puppeteer: { headless: true },
    });
    client = c;

    c.on('qr', async (value) => {
      if (client === c) {
        qr = await QR.toDataURL(value);
        status = 'Scan QR';
      }
    });

    c.on('ready', () => {
      if (client === c) {
        status = 'Connected';
        qr = null;
        processQueue();
      }
    });

    c.on('auth_failure', () => {
      if (client === c) {
        status = 'Authentication failed';
        qr = null;
        client = null;
        c.destroy().catch(() => {});
      }
    });

    c.on('disconnected', () => {
      if (client === c) {
        status = 'Disconnected';
        qr = null;
        client = null;
        c.destroy().catch(() => {});
      }
    });

    c.initialize().catch(() => {
      if (client === c) {
        status = 'Connection failed';
        client = null;
        qr = null;
        c.destroy().catch(() => {});
      }
    });

    return status;
  }

  async function disconnect() {
    const c = client;
    const wasConnected = status === 'Connected';
    client = null;
    qr = null;
    status = 'Disconnected';
    if (c) {
      try {
        if (wasConnected) await c.logout();
        else await c.destroy();
      } catch (e) {
        try {
          await c.destroy();
        } catch {}
        throw new Error('Could not disconnect cleanly; retry or unlink from phone.');
      }
    }
  }

  async function init() {
    try {
      const { messages } = await getCollections();
      await messages.updateMany({ status: 'sending' }, { $set: { status: 'pending' } });
    } catch (err) {
      console.error('Could not recover sending messages on boot:', err.message);
    }

    if (fs.existsSync(path.join(__dirname, '.wwebjs_auth', 'session'))) {
      connect();
    }
    setInterval(processQueue, 15000);
  }

  return {
    getState: () => ({ status, qr }),
    connect,
    disconnect,
    processQueue,
    init,
  };
}

module.exports = { createWhatsAppManager };
