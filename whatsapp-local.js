const fs = require('fs');
const path = require('path');
const QR = require('qrcode');
const { Client, LocalAuth } = require('whatsapp-web.js');

const AUTH_SESSION_DIR = path.join(__dirname, '.wwebjs_auth', 'session');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getWhatsAppPhone(info) {
  const wid = info?.wid || info?.me;
  const server = String(wid?.server || '').toLowerCase();
  const serialized =
    typeof wid === 'string' ? wid : String(wid?._serialized || wid?.$1 || '');

  if (server && !['c.us', 's.whatsapp.net'].includes(server)) return '';

  let user = typeof wid?.user === 'string' ? wid.user : '';
  if (!user && serialized) {
    const match = serialized.match(/^([^@]+)@(c\.us|s\.whatsapp\.net)$/i);
    if (match) user = match[1];
  }

  const phone = user.split(':')[0].replace(/\D/g, '');
  return /^[1-9]\d{6,14}$/.test(phone) ? phone : '';
}

function createWhatsAppManager({ getCollections, getDb, hasMongoUri, day }) {
  let client = null;
  let status = 'Disconnected';
  let qr = null;
  let account = null;
  let lastError = null;
  let busy = false;
  let rerun = false;
  let syncTimer = null;
  let syncInFlight = false;
  let lastBridgeErrorKey = '';
  let lastBridgeErrorAt = 0;

  function logBridgeError(label, err) {
    const msg = String(err?.message || err || 'Unknown error');
    const clean = /tlsv1 alert internal error|SSL alert number 80/i.test(msg)
      ? 'MongoDB Atlas rejected the TLS handshake (SSL alert 80). Check Atlas Network Access (IP allowlist) and cluster status.'
      : msg;
    const now = Date.now();
    if (clean !== lastBridgeErrorKey || now - lastBridgeErrorAt >= 60000) {
      lastBridgeErrorKey = clean;
      lastBridgeErrorAt = now;
      console.error(`${label}:`, clean);
    }
  }

  async function publishState() {
    if (!hasMongoUri || !hasMongoUri() || !getDb) return;
    try {
      const db = await getDb();
      await db.collection('wa_bridge').updateOne(
        { _id: 'state' },
        {
          $set: {
            status,
            qr,
            account,
            lastError,
            updatedAt: new Date(),
          },
          $unset: { pairingCode: '' },
        },
        { upsert: true }
      );
    } catch (err) {
      logBridgeError('WhatsApp bridge publish error', err);
    }
  }

  function setState(patch) {
    if ('status' in patch) status = patch.status;
    if ('qr' in patch) qr = patch.qr;
    if ('account' in patch) account = patch.account;
    if ('lastError' in patch) lastError = patch.lastError;
    publishState();
  }

  async function pollRemoteCommand() {
    if (syncInFlight || !hasMongoUri || !hasMongoUri() || !getDb) return;
    syncInFlight = true;
    try {
      const db = await getDb();
      const col = db.collection('wa_bridge');
      const cmd = await col.findOne({ _id: 'command' });
      if (cmd) {
        await col.deleteOne({ _id: 'command' });
        if (cmd.action === 'connect') {
          connect({ forceRestart: true });
        } else if (cmd.action === 'disconnect') {
          await disconnect();
        }
      }
      await publishState();
    } catch (err) {
      logBridgeError('WhatsApp bridge poll error', err);
    } finally {
      syncInFlight = false;
    }
  }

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
          if (!job) {
            await messages.updateOne({ id: m.id, status: 'pending' }, { $set: { status: 'cancelled' } });
            continue;
          }
          if (!job.consent) continue;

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
            await sleep(400);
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

  function clearSavedSessionDir() {
    try {
      if (fs.existsSync(AUTH_SESSION_DIR)) {
        fs.rmSync(AUTH_SESSION_DIR, { recursive: true, force: true });
      }
    } catch (err) {
      console.error('Could not clear WhatsApp auth folder:', err.message);
    }
  }

  function connect({ forceRestart = false } = {}) {
    if (
      !forceRestart &&
      client &&
      ['Starting', 'Scan QR', 'Syncing session', 'Connected'].includes(status)
    ) {
      return status;
    }
    const prevClient = client;
    const wasConnected = status === 'Connected';
    client = null;
    const destroyPrev = prevClient
      ? Promise.race([prevClient.destroy().catch(() => {}), sleep(8000)])
      : Promise.resolve();
    setState({
      status: 'Starting',
      qr: null,
      account: null,
      lastError: null,
    });

    const clientOpts = {
      authStrategy: new LocalAuth(),
      puppeteer: {
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
        ],
      },
    };
    const c = new Client(clientOpts);
    client = c;

    c.on('qr', async (value) => {
      if (client === c) {
        try {
          const qrDataUrl = await QR.toDataURL(value, {
            margin: 1,
            width: 280,
            color: { dark: '#0b162c', light: '#ffffff' },
          });
          setState({
            status: 'Scan QR',
            qr: qrDataUrl,
            lastError: null,
          });
        } catch (err) {
          logBridgeError('QR generation error', err);
        }
      }
    });

    c.on('loading_screen', () => {
      if (client === c && status !== 'Connected') {
        setState({
          status: 'Syncing session',
          qr: null,
        });
      }
    });

    c.on('authenticated', () => {
      if (client === c) {
        setState({
          status: 'Syncing session',
          qr: null,
          lastError: null,
        });
      }
    });

    c.on('ready', () => {
      if (client === c) {
        setState({
          status: 'Connected',
          qr: null,
          lastError: null,
          account: {
            name: String(c.info?.pushname || 'Studio WhatsApp').trim() || 'Studio WhatsApp',
            phone: getWhatsAppPhone(c.info),
          },
        });
        processQueue();
      }
    });

    c.on('auth_failure', (msg) => {
      if (client === c) {
        setState({
          status: 'Authentication failed',
          lastError: String(msg || 'WhatsApp session rejected. Please scan a new QR code.'),
          qr: null,
          account: null,
        });
        client = null;
        c.destroy()
          .catch(() => {})
          .finally(() => clearSavedSessionDir());
      }
    });

    c.on('disconnected', (reason) => {
      if (client === c) {
        const loggedOut = String(reason || '').toUpperCase() === 'LOGOUT';
        setState({
          status: 'Disconnected',
          lastError: loggedOut ? null : reason ? `Disconnected (${reason})` : null,
          qr: null,
          account: null,
        });
        client = null;
        c.destroy()
          .catch(() => {})
          .finally(() => {
            if (loggedOut) clearSavedSessionDir();
          });
      }
    });

    destroyPrev
      .then(() => {
        if (client !== c) return null;
        if (forceRestart && !wasConnected) {
          clearSavedSessionDir();
        }
        return c.initialize();
      })
      .catch((err) => {
        if (client === c) {
          setState({
            status: 'Connection failed',
            lastError: String(err?.message || err || 'Unable to initialize WhatsApp Web browser session.'),
            qr: null,
            account: null,
          });
          client = null;
          c.destroy().catch(() => {});
        }
      });

    return status;
  }

  async function disconnect() {
    const c = client;
    const wasConnected = status === 'Connected';
    client = null;
    setState({
      status: 'Disconnected',
      qr: null,
      account: null,
      lastError: null,
    });
    if (c) {
      const withTimeout = (p, ms = 8000) =>
        Promise.race([Promise.resolve(p).catch(() => {}), sleep(ms)]);
      if (wasConnected) {
        await withTimeout(c.logout());
      }
      await withTimeout(c.destroy());
    }
    clearSavedSessionDir();
  }

  async function init() {
    try {
      const { messages } = await getCollections();
      await messages.updateMany({ status: 'sending' }, { $set: { status: 'pending' } });
    } catch (err) {
      logBridgeError('Could not recover sending messages on boot', err);
    }

    await publishState();
    if (!syncTimer) {
      syncTimer = setInterval(pollRemoteCommand, 2000);
      syncTimer.unref?.();
    }

    if (fs.existsSync(AUTH_SESSION_DIR)) {
      connect();
    }
    setInterval(processQueue, 15000);
  }

  return {
    getState: () => ({ status, qr, account, lastError, workerOnline: true }),
    connect,
    disconnect,
    processQueue,
    init,
  };
}

module.exports = { createWhatsAppManager };
