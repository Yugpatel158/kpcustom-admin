const QR = require('qrcode');
const pino = require('pino');

const DEFAULT_WA_VERSION = [2, 3000, 1058448691];
const PAIRING_FRESH_MS = 130000;
const SOCKET_LOCK_TTL_MS = 45000;

let baileysPromise = null;
function getBaileys() {
  if (!baileysPromise) {
    baileysPromise = import('@whiskeysockets/baileys');
  }
  return baileysPromise;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractPhoneFromJid(jid) {
  const raw = String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
  return /^[1-9]\d{6,14}$/.test(raw) ? raw : '';
}

function hasRegisteredCreds(credsOrDoc) {
  if (!credsOrDoc) return false;
  if (credsOrDoc.registered === true) return true;
  return Boolean(credsOrDoc.me?.id && (credsOrDoc.account || credsOrDoc.me?.lid));
}

function accountFromUser(user, fallbackUser) {
  const primary = user || {};
  const fallback = fallbackUser || {};
  const phone =
    extractPhoneFromJid(primary.id || primary.jid) ||
    extractPhoneFromJid(fallback.id || fallback.jid);
  const rawName = String(
    primary.name ||
      primary.verifiedName ||
      primary.notify ||
      fallback.name ||
      fallback.verifiedName ||
      fallback.notify ||
      ''
  ).trim();
  if (!phone && !rawName) return null;
  return { name: rawName || 'Studio WhatsApp', phone };
}

function createWhatsAppManager({
  getCollections,
  getDb,
  hasMongoUri,
  getSetting,
  setSetting,
  day,
  isVercel = false,
}) {
  if (!globalThis.__kpWaRuntime) {
    globalThis.__kpWaRuntime = {
      sock: null,
      status: 'Disconnected',
      qr: null,
      qrGeneratedAt: null,
      account: null,
      lastError: null,
      busy: false,
      rerun: false,
      generation: 0,
      lastBridgeErrorKey: '',
      lastBridgeErrorAt: 0,
      queueTimer: null,
      reconnectTimer: null,
      reconnectAttempts: 0,
      shuttingDown: false,
      authWriteChain: Promise.resolve(),
      instanceId: `${process.pid}-${Math.random().toString(36).slice(2, 10)}`,
    };
  }
  const rt = globalThis.__kpWaRuntime;

  function logBridgeError(label, err) {
    const msg = String(err?.message || err || 'Unknown error');
    const clean = /tlsv1 alert internal error|SSL alert number 80/i.test(msg)
      ? 'MongoDB Atlas rejected the TLS handshake (SSL alert 80). Check Atlas Network Access (IP allowlist) and cluster status.'
      : msg;
    const now = Date.now();
    if (clean !== rt.lastBridgeErrorKey || now - rt.lastBridgeErrorAt >= 60000) {
      rt.lastBridgeErrorKey = clean;
      rt.lastBridgeErrorAt = now;
      console.error(`${label}:`, clean);
    }
  }

  function queueAuthWrite(fn) {
    rt.authWriteChain = rt.authWriteChain.then(fn, fn);
    return rt.authWriteChain;
  }

  async function acquireSocketLock(ttlMs = SOCKET_LOCK_TTL_MS) {
    if (!isVercel || !hasMongoUri || !hasMongoUri() || !getDb) return true;
    try {
      const db = await getDb();
      const now = new Date();
      const expiresAt = new Date(Date.now() + ttlMs);
      const res = await db
        .collection('wa_bridge')
        .findOneAndUpdate(
          {
            _id: 'socket_lock',
            $or: [{ expiresAt: { $lte: now } }, { owner: rt.instanceId }],
          },
          {
            $set: { owner: rt.instanceId, acquiredAt: now, expiresAt },
          },
          { upsert: true, returnDocument: 'after' }
        )
        .catch(() => null);
      return Boolean(res && res.owner === rt.instanceId);
    } catch {
      return false;
    }
  }

  async function releaseSocketLock() {
    if (!isVercel || !hasMongoUri || !hasMongoUri() || !getDb) return;
    try {
      const db = await getDb();
      await db.collection('wa_bridge').deleteOne({ _id: 'socket_lock', owner: rt.instanceId });
    } catch {}
  }

  async function publishState() {
    if (!hasMongoUri || !hasMongoUri() || !getDb) return;
    try {
      const db = await getDb();
      await db.collection('wa_bridge').updateOne(
        { _id: 'state' },
        {
          $set: {
            status: rt.status,
            qr: rt.qr,
            qrGeneratedAt: rt.qrGeneratedAt,
            account: rt.account,
            lastError: rt.lastError,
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
    if ('status' in patch) rt.status = patch.status;
    if ('qr' in patch) rt.qr = patch.qr;
    if ('qrGeneratedAt' in patch) rt.qrGeneratedAt = patch.qrGeneratedAt;
    if ('account' in patch) rt.account = patch.account;
    if ('lastError' in patch) rt.lastError = patch.lastError;
    return publishState();
  }

  async function loadAuthState() {
    const baileys = await getBaileys();
    const { BufferJSON, initAuthCreds, proto } = baileys;

    // Wait for any pending creds/keys write. After the QR scan WhatsApp forces a socket
    // restart; if we reload auth before the freshly paired creds are saved we get stale
    // creds and WhatsApp answers "logged out".
    await rt.authWriteChain.catch(() => {});

    if (hasMongoUri && hasMongoUri() && getDb) {
      const db = await getDb();
      const col = db.collection('wa_auth');
      const credsDoc = await col.findOne({ _id: 'creds' });
      const creds =
        credsDoc && typeof credsDoc.data === 'string'
          ? JSON.parse(credsDoc.data, BufferJSON.reviver)
          : initAuthCreds();
      const keyCache = new Map();

      const saveCreds = () =>
        queueAuthWrite(async () => {
          const isRegistered = hasRegisteredCreds(creds);
          if (isRegistered) creds.registered = true;
          const freshDb = await getDb();
          await freshDb.collection('wa_auth').updateOne(
            { _id: 'creds' },
            {
              $set: {
                data: JSON.stringify(creds, BufferJSON.replacer),
                registered: isRegistered,
                me: creds?.me || null,
                updatedAt: new Date(),
              },
            },
            { upsert: true }
          );
        }).catch((err) => logBridgeError('WhatsApp creds save error', err));

      const keys = {
        get: async (type, ids) => {
          const result = {};
          const missing = [];
          for (const id of ids) {
            const cacheKey = `${type}:${id}`;
            if (keyCache.has(cacheKey)) {
              const cached = keyCache.get(cacheKey);
              if (cached !== null && cached !== undefined) result[id] = cached;
            } else {
              missing.push(id);
            }
          }
          if (missing.length) {
            const freshDb = await getDb();
            const docIds = missing.map((id) => `key:${type}:${id}`);
            const docs = await freshDb
              .collection('wa_auth')
              .find({ _id: { $in: docIds } })
              .toArray();
            const byDocId = new Map(docs.map((d) => [d._id, d]));
            for (const id of missing) {
              const docId = `key:${type}:${id}`;
              const doc = byDocId.get(docId);
              let value =
                doc && typeof doc.data === 'string'
                  ? JSON.parse(doc.data, BufferJSON.reviver)
                  : null;
              if (value && type === 'app-state-sync-key' && proto?.Message?.AppStateSyncKeyData) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              keyCache.set(`${type}:${id}`, value);
              if (value !== null && value !== undefined) result[id] = value;
            }
          }
          return result;
        },
        set: async (data) => {
          const ops = [];
          for (const category of Object.keys(data || {})) {
            const catMap = data[category] || {};
            for (const id of Object.keys(catMap)) {
              const value = catMap[id];
              const cacheKey = `${category}:${id}`;
              const docId = `key:${category}:${id}`;
              if (value) {
                keyCache.set(cacheKey, value);
                ops.push({
                  updateOne: {
                    filter: { _id: docId },
                    update: {
                      $set: {
                        type: category,
                        id,
                        data: JSON.stringify(value, BufferJSON.replacer),
                        updatedAt: new Date(),
                      },
                    },
                    upsert: true,
                  },
                });
              } else {
                keyCache.set(cacheKey, null);
                ops.push({ deleteOne: { filter: { _id: docId } } });
              }
            }
          }
          if (!ops.length) return;
          await queueAuthWrite(async () => {
            const freshDb = await getDb();
            await freshDb.collection('wa_auth').bulkWrite(ops, { ordered: false });
          }).catch((err) => logBridgeError('WhatsApp keys save error', err));
        },
      };

      return { state: { creds, keys }, saveCreds };
    }

    const existing = getSetting ? await getSetting('wa_auth') : null;
    const store = {
      creds:
        existing && typeof existing.creds === 'string'
          ? JSON.parse(existing.creds, BufferJSON.reviver)
          : initAuthCreds(),
      keys:
        existing && typeof existing.keys === 'string'
          ? JSON.parse(existing.keys, BufferJSON.reviver)
          : {},
    };

    const persistLocal = () =>
      queueAuthWrite(async () => {
        if (!setSetting) return;
        const isRegistered = hasRegisteredCreds(store.creds);
        if (isRegistered) store.creds.registered = true;
        await setSetting('wa_auth', {
          creds: JSON.stringify(store.creds, BufferJSON.replacer),
          keys: JSON.stringify(store.keys, BufferJSON.replacer),
          registered: isRegistered,
          me: store.creds?.me || null,
          updatedAt: new Date().toISOString(),
        });
      }).catch((err) => logBridgeError('Local WhatsApp auth save error', err));

    const keys = {
      get: async (type, ids) => {
        const result = {};
        for (const id of ids) {
          let value = store.keys[`${type}:${id}`] ?? null;
          if (value && type === 'app-state-sync-key' && proto?.Message?.AppStateSyncKeyData) {
            value = proto.Message.AppStateSyncKeyData.fromObject(value);
          }
          if (value !== null && value !== undefined) result[id] = value;
        }
        return result;
      },
      set: async (data) => {
        for (const category of Object.keys(data || {})) {
          const catMap = data[category] || {};
          for (const id of Object.keys(catMap)) {
            const value = catMap[id];
            const k = `${category}:${id}`;
            if (value) store.keys[k] = value;
            else delete store.keys[k];
          }
        }
        await persistLocal();
      },
    };

    return { state: { creds: store.creds, keys }, saveCreds: persistLocal };
  }

  async function clearAuthState() {
    await rt.authWriteChain.catch(() => {});
    if (hasMongoUri && hasMongoUri() && getDb) {
      try {
        const db = await getDb();
        await db.collection('wa_auth').deleteMany({});
      } catch (err) {
        logBridgeError('WhatsApp auth clear error', err);
      }
      return;
    }
    if (setSetting) {
      await setSetting('wa_auth', {
        creds: null,
        keys: null,
        registered: false,
        me: null,
        updatedAt: new Date().toISOString(),
      });
    }
  }

  async function getPersistedSessionMeta() {
    if (hasMongoUri && hasMongoUri() && getDb) {
      try {
        const db = await getDb();
        const doc = await db.collection('wa_auth').findOne(
          { _id: 'creds' },
          { projection: { registered: 1, me: 1 } }
        );
        return {
          registered: Boolean(doc?.registered || doc?.me?.id),
          account: accountFromUser(doc?.me),
        };
      } catch (err) {
        logBridgeError('Read WhatsApp auth meta error', err);
        return { registered: false, account: null };
      }
    }
    const existing = getSetting ? await getSetting('wa_auth') : null;
    return {
      registered: Boolean(existing?.registered || existing?.me?.id),
      account: accountFromUser(existing?.me),
    };
  }

  async function getRemoteState() {
    if (!hasMongoUri || !hasMongoUri() || !getDb) {
      return {
        status: rt.status,
        qr: rt.qr,
        qrGeneratedAt: rt.qrGeneratedAt,
        account: rt.account,
        lastError: rt.lastError,
        workerOnline: true,
      };
    }
    try {
      const db = await getDb();
      const [stateDoc, credsDoc] = await Promise.all([
        db.collection('wa_bridge').findOne({ _id: 'state' }),
        db.collection('wa_auth').findOne({ _id: 'creds' }, { projection: { registered: 1, me: 1 } }),
      ]);

      const bridgeStatus = stateDoc?.status || 'Disconnected';
      const updatedMs = stateDoc?.updatedAt ? new Date(stateDoc.updatedAt).getTime() : 0;
      const isFreshPairing =
        ['Starting', 'Scan QR', 'Syncing session'].includes(bridgeStatus) &&
        Number.isFinite(updatedMs) &&
        Date.now() - updatedMs < PAIRING_FRESH_MS;

      if (isFreshPairing) {
        return {
          status: bridgeStatus,
          qr: stateDoc.qr || null,
          qrGeneratedAt: stateDoc.qrGeneratedAt || null,
          account: null,
          lastError: stateDoc.lastError || null,
          workerOnline: true,
        };
      }

      const isRegistered = Boolean(credsDoc?.registered || credsDoc?.me?.id);
      if (isRegistered && bridgeStatus !== 'Disconnected' && bridgeStatus !== 'Authentication failed') {
        const fromState = stateDoc?.account || {};
        const fromCreds = accountFromUser(credsDoc?.me) || {};
        const name =
          (fromState.name && fromState.name !== 'Studio WhatsApp' ? fromState.name : '') ||
          (fromCreds.name && fromCreds.name !== 'Studio WhatsApp' ? fromCreds.name : '') ||
          fromState.name ||
          fromCreds.name ||
          'Studio WhatsApp';
        const phone = fromState.phone || fromCreds.phone || '';
        return {
          status: 'Connected',
          qr: null,
          qrGeneratedAt: null,
          account: phone || name ? { name, phone } : null,
          lastError: null,
          workerOnline: true,
        };
      }

      const fallbackStatus = ['Authentication failed', 'Connection failed'].includes(bridgeStatus)
        ? bridgeStatus
        : 'Disconnected';
      return {
        status: fallbackStatus,
        qr: null,
        qrGeneratedAt: null,
        account: null,
        lastError: stateDoc?.lastError || null,
        workerOnline: true,
      };
    } catch (err) {
      logBridgeError('Read remote WhatsApp state error', err);
      return {
        status: 'Disconnected',
        qr: null,
        qrGeneratedAt: null,
        account: null,
        lastError: null,
        workerOnline: true,
      };
    }
  }

  function closeCurrentSocket() {
    if (rt.reconnectTimer) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = null;
    }
    const s = rt.sock;
    rt.sock = null;
    if (s) {
      try {
        s.ev.removeAllListeners();
      } catch {}
      try {
        s.end(undefined);
      } catch {}
    }
  }

  async function resolveWaVersion(baileys) {
    try {
      const res = await Promise.race([
        baileys.fetchLatestBaileysVersion(),
        sleep(3000).then(() => null),
      ]);
      if (res && Array.isArray(res.version)) return res.version;
    } catch {}
    return DEFAULT_WA_VERSION;
  }

  function startSocketSession({
    waitForQrMs = 15000,
    pairingTimeoutMs = 120000,
    onReady,
    onUpdate,
  } = {}) {
    const emitUpdate = (event, payload) => {
      if (typeof onUpdate === 'function') {
        try {
          onUpdate(event, payload);
        } catch {}
      }
    };
    const myGen = ++rt.generation;
    let freshPairing = false;
    let firstEventResolved = false;
    let resolveFirstEvent;
    const firstEventPromise = new Promise((res) => {
      resolveFirstEvent = (payload) => {
        if (firstEventResolved) return;
        firstEventResolved = true;
        res(payload);
      };
    });

    let pairingDoneResolved = false;
    let resolvePairingDone;
    const pairingPromise = new Promise((res) => {
      resolvePairingDone = (payload) => {
        if (pairingDoneResolved) return;
        pairingDoneResolved = true;
        res(payload);
      };
    });

    const firstTimer = setTimeout(() => {
      resolveFirstEvent({
        status: rt.status,
        qr: rt.qr,
        qrGeneratedAt: rt.qrGeneratedAt,
        account: rt.account,
        lastError: rt.lastError,
      });
    }, waitForQrMs);
    firstTimer.unref?.();

    const pairingTimer =
      Number.isFinite(pairingTimeoutMs) && pairingTimeoutMs > 0
        ? setTimeout(async () => {
            if (rt.generation !== myGen) return;
            const meta = await getPersistedSessionMeta();
            if (rt.status !== 'Connected' && !meta.registered) {
              closeCurrentSocket();
              await setState({
                status: 'Disconnected',
                qr: null,
                qrGeneratedAt: null,
                account: null,
                lastError: 'QR code expired before scanning. Click Link WhatsApp via QR to try again.',
              });
              emitUpdate('error', { error: rt.lastError });
            }
            resolvePairingDone({ status: rt.status });
          }, pairingTimeoutMs)
        : null;
    pairingTimer?.unref?.();

    const finishAll = (payload) => {
      clearTimeout(firstTimer);
      if (pairingTimer) clearTimeout(pairingTimer);
      resolveFirstEvent(payload);
      resolvePairingDone(payload);
    };

    const spawn = async () => {
      if (rt.generation !== myGen) return;
      const baileys = await getBaileys();
      const makeWASocket = baileys.default || baileys.makeWASocket;
      const { DisconnectReason, Browsers } = baileys;
      const [{ state, saveCreds }, version] = await Promise.all([
        loadAuthState(),
        resolveWaVersion(baileys),
      ]);
      if (rt.generation !== myGen) return;

      closeCurrentSocket();
      const sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
        browser: Browsers.ubuntu('Chrome'),
        syncFullHistory: false,
        markOnlineOnConnect: false,
        connectTimeoutMs: 20000,
        qrTimeout: 45000,
      });
      rt.sock = sock;

      sock.ev.on('creds.update', async () => {
        await saveCreds();
        if (rt.generation !== myGen || rt.sock !== sock) return;
        const latestAccount = accountFromUser(sock.user, state.creds?.me);
        if (
          rt.status === 'Connected' &&
          latestAccount &&
          (latestAccount.name !== rt.account?.name || latestAccount.phone !== rt.account?.phone)
        ) {
          await setState({ account: latestAccount });
        }
      });

      sock.ev.on('connection.update', async (update) => {
        if (rt.generation !== myGen || rt.sock !== sock) return;
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          freshPairing = true;
          try {
            const qrDataUrl = await QR.toDataURL(qr, {
              margin: 1,
              width: 280,
              color: { dark: '#0b162c', light: '#ffffff' },
            });
            const generatedAt = Date.now();
            await setState({
              status: 'Scan QR',
              qr: qrDataUrl,
              qrGeneratedAt: generatedAt,
              lastError: null,
            });
            const qrPayload = {
              status: 'Scan QR',
              qr: qrDataUrl,
              qrGeneratedAt: generatedAt,
              account: null,
              lastError: null,
            };
            emitUpdate('qr', qrPayload);
            clearTimeout(firstTimer);
            resolveFirstEvent(qrPayload);
          } catch (err) {
            logBridgeError('QR generation error', err);
          }
        }

        if (connection === 'connecting' && rt.status !== 'Scan QR' && rt.status !== 'Connected') {
          await setState({
            status: 'Syncing session',
            qr: null,
            qrGeneratedAt: null,
          });
          emitUpdate('status', { status: 'Syncing session' });
        }

        if (connection === 'open') {
          rt.reconnectAttempts = 0;
          state.creds.registered = true;
          if (isVercel) {
            emitUpdate('status', { status: 'Syncing session' });
            await setState({
              status: 'Syncing session',
              qr: null,
              qrGeneratedAt: null,
              lastError: null,
            });
          }
          await saveCreds();
          if (isVercel) {
            // Give Baileys a brief window after handshake so initial key sync & profile name settle.
            // A freshly linked device still has to upload pre-keys and sync app state.
            // Closing the socket too early leaves WhatsApp with incomplete keys.
            await sleep(freshPairing ? 10000 : 2000);
            state.creds.registered = true;
            await saveCreds();
            await rt.authWriteChain.catch(() => {});
          }
          if (rt.generation !== myGen || rt.sock !== sock) return;
          const account = accountFromUser(sock.user, state.creds?.me);
          await setState({
            status: 'Connected',
            qr: null,
            qrGeneratedAt: null,
            lastError: null,
            account,
          });
          const openPayload = {
            status: 'Connected',
            qr: null,
            qrGeneratedAt: null,
            account,
            lastError: null,
          };
          if (isVercel) {
            // Flush any due pending messages on this already-open socket before closing it.
            await flushOpenSocket(sock).catch(() => {});
            closeCurrentSocket();
            await releaseSocketLock();
          }
          emitUpdate('connected', openPayload);
          finishAll(openPayload);
          if (onReady) onReady();
          if (!isVercel) processQueue().catch(() => {});
        }

        if (connection === 'close') {
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const msg = String(lastDisconnect?.error?.message || '');

          if (rt.shuttingDown) {
            closeCurrentSocket();
            return;
          }

          if (statusCode === DisconnectReason.restartRequired) {
            if (rt.reconnectTimer) {
              clearTimeout(rt.reconnectTimer);
              rt.reconnectTimer = null;
            }
            await setState({
              status: 'Syncing session',
              qr: null,
              qrGeneratedAt: null,
              lastError: null,
            });
            emitUpdate('status', { status: 'Syncing session' });
            await rt.authWriteChain.catch(() => {});
            spawn().catch((err) => logBridgeError('WhatsApp restart error', err));
            return;
          }

          if (statusCode === DisconnectReason.loggedOut) {
            closeCurrentSocket();
            await releaseSocketLock();
            await clearAuthState();
            await setState({
              status: 'Disconnected',
              qr: null,
              qrGeneratedAt: null,
              account: null,
              lastError: 'WhatsApp was logged out from your phone. Scan a QR code to link again.',
            });
            emitUpdate('error', { error: rt.lastError });
            finishAll({ status: 'Disconnected', qr: null, lastError: rt.lastError });
            return;
          }

          closeCurrentSocket();
          if (hasRegisteredCreds(state.creds)) {
            state.creds.registered = true;
            await saveCreds();
            if (!isVercel) {
              if (rt.reconnectTimer) {
                clearTimeout(rt.reconnectTimer);
                rt.reconnectTimer = null;
              }
              const isConflict = statusCode === DisconnectReason.connectionReplaced || statusCode === 440;
              const delayMs = isConflict
                ? 30000
                : Math.min(60000, 3000 * Math.pow(2, Math.min(rt.reconnectAttempts || 0, 4)));
              rt.reconnectAttempts = (rt.reconnectAttempts || 0) + 1;
              await setState({
                status: 'Syncing session',
                qr: null,
                qrGeneratedAt: null,
                lastError: isConflict
                  ? 'Another WhatsApp session connected; waiting before reconnecting.'
                  : null,
              });
              rt.reconnectTimer = setTimeout(() => {
                rt.reconnectTimer = null;
                if (!rt.shuttingDown && rt.generation === myGen) {
                  spawn().catch((err) => logBridgeError('WhatsApp reconnect error', err));
                }
              }, delayMs);
              rt.reconnectTimer.unref?.();
            } else {
              await releaseSocketLock();
              const account = accountFromUser(sock.user, state.creds?.me) || rt.account;
              await setState({
                status: 'Connected',
                qr: null,
                qrGeneratedAt: null,
                lastError: null,
                account,
              });
              const connPayload = {
                status: 'Connected',
                qr: null,
                qrGeneratedAt: null,
                account,
                lastError: null,
              };
              emitUpdate('connected', connPayload);
              finishAll(connPayload);
            }
            return;
          }

          const expiredQr = /qr refs attempts ended/i.test(msg);
          await setState({
            status: 'Disconnected',
            qr: null,
            qrGeneratedAt: null,
            account: null,
            lastError: expiredQr
              ? 'QR code expired before scanning. Click Link WhatsApp via QR to try again.'
              : msg || 'WhatsApp connection closed before pairing completed. Try linking again.',
          });
          emitUpdate('error', { error: rt.lastError });
          finishAll({ status: 'Disconnected', qr: null, lastError: rt.lastError });
        }
      });
    };

    spawn().catch(async (err) => {
      if (rt.generation !== myGen) return;
      logBridgeError('WhatsApp connect error', err);
      await setState({
        status: 'Connection failed',
        qr: null,
        qrGeneratedAt: null,
        account: null,
        lastError: String(err?.message || err || 'Unable to start WhatsApp session.'),
      });
      emitUpdate('error', { error: rt.lastError });
      finishAll({ status: 'Connection failed', qr: null, lastError: rt.lastError });
    });

    return { firstEventPromise, pairingPromise };
  }

  async function startPairingStream({ onUpdate } = {}) {
    closeCurrentSocket();
    await acquireSocketLock(130000);
    await clearAuthState();
    await setState({
      status: 'Starting',
      qr: null,
      qrGeneratedAt: null,
      account: null,
      lastError: null,
    });
    const { pairingPromise } = startSocketSession({
      waitForQrMs: 15000,
      pairingTimeoutMs: 120000,
      onUpdate,
    });
    return {
      pairingPromise,
      abort: async () => {
        rt.generation += 1;
        closeCurrentSocket();
        await releaseSocketLock();
        const meta = await getPersistedSessionMeta();
        if (!meta.registered && rt.status !== 'Connected') {
          await setState({
            status: 'Disconnected',
            qr: null,
            qrGeneratedAt: null,
            account: null,
            lastError: null,
          });
        }
      },
    };
  }

  async function connectAndWait({ forceRestart = false } = {}) {
    if (!forceRestart && rt.sock && ['Starting', 'Scan QR', 'Syncing session', 'Connected'].includes(rt.status)) {
      return {
        status: rt.status,
        qr: rt.qr,
        qrGeneratedAt: rt.qrGeneratedAt,
        account: rt.account,
        lastError: rt.lastError,
        pairingPromise: null,
      };
    }

    const wasConnected = rt.status === 'Connected';
    closeCurrentSocket();
    if (forceRestart && !wasConnected) {
      await clearAuthState();
    } else if (forceRestart && wasConnected) {
      await clearAuthState();
    }

    await setState({
      status: 'Starting',
      qr: null,
      qrGeneratedAt: null,
      account: null,
      lastError: null,
    });

    const { firstEventPromise, pairingPromise } = startSocketSession({
      waitForQrMs: 15000,
      pairingTimeoutMs: isVercel ? 120000 : 0,
    });

    const first = await firstEventPromise;
    return { ...first, pairingPromise };
  }

  function connect(opts = {}) {
    connectAndWait(opts).catch((err) => logBridgeError('WhatsApp connect error', err));
    return rt.status;
  }

  async function ensureConnected(timeoutMs = 15000) {
    if (rt.sock && rt.status === 'Connected') return rt.sock;
    const meta = await getPersistedSessionMeta();
    if (!meta.registered) return null;

    const myGen = ++rt.generation;
    const baileys = await getBaileys();
    const makeWASocket = baileys.default || baileys.makeWASocket;
    const { DisconnectReason, Browsers } = baileys;
    const [{ state, saveCreds }, version] = await Promise.all([
      loadAuthState(),
      resolveWaVersion(baileys),
    ]);
    if (!hasRegisteredCreds(state.creds) || rt.generation !== myGen) return null;

    closeCurrentSocket();
    return new Promise((resolve) => {
      let settled = false;
      const done = (sockVal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(sockVal);
      };
      const timer = setTimeout(() => {
        closeCurrentSocket();
        done(null);
      }, timeoutMs);
      timer.unref?.();

      const openSock = () => {
        if (settled || rt.generation !== myGen) return;
        closeCurrentSocket();
        const sock = makeWASocket({
          version,
          auth: state,
          logger: pino({ level: 'silent' }),
          browser: Browsers.ubuntu('Chrome'),
          syncFullHistory: false,
          markOnlineOnConnect: false,
          connectTimeoutMs: 15000,
        });
        rt.sock = sock;
        sock.ev.on('creds.update', async () => {
          await saveCreds();
          if (rt.generation !== myGen || rt.sock !== sock) return;
          const latestAccount = accountFromUser(sock.user, state.creds?.me);
          if (
            rt.status === 'Connected' &&
            latestAccount &&
            (latestAccount.name !== rt.account?.name || latestAccount.phone !== rt.account?.phone)
          ) {
            await setState({ account: latestAccount });
          }
        });

        sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
          if (rt.generation !== myGen || rt.sock !== sock) return;
          if (connection === 'open') {
            state.creds.registered = true;
            await saveCreds();
            const account = accountFromUser(sock.user, state.creds?.me);
            await setState({
              status: 'Connected',
              qr: null,
              qrGeneratedAt: null,
              lastError: null,
              account,
            });
            done(sock);
          } else if (connection === 'close') {
            const code = lastDisconnect?.error?.output?.statusCode;
            if (code === DisconnectReason.restartRequired && !settled) {
              await rt.authWriteChain.catch(() => {});
              openSock();
              return;
            }
            if (code === DisconnectReason.loggedOut) {
              closeCurrentSocket();
              await clearAuthState();
              await setState({
                status: 'Disconnected',
                qr: null,
                qrGeneratedAt: null,
                account: null,
                lastError: 'WhatsApp was logged out from your phone. Scan a QR code to link again.',
              });
            } else {
              closeCurrentSocket();
            }
            done(null);
          }
        });
      };

      openSock();
    });
  }

  async function flushOpenSocket(sock) {
    if (!sock || rt.busy) return { sent: 0, review: 0 };
    rt.busy = true;
    let sent = 0;
    let review = 0;
    try {
      const { jobs, messages } = await getCollections();
      const todayStr = day();
      const dueMessages = await messages
        .find({ status: 'pending', due: { $lte: todayStr } })
        .sort({ createdAt: 1, due: 1 })
        .toArray();
      for (const m of dueMessages) {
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
          const digits = String(m.phone || '').replace(/\D/g, '');
          if (!/^[1-9]\d{6,14}$/.test(digits)) {
            throw new Error('Invalid WhatsApp mobile number');
          }
          const lookup = await sock.onWhatsApp(`${digits}@s.whatsapp.net`).catch(() => null);
          const firstMatch = Array.isArray(lookup) ? lookup[0] : null;
          if (firstMatch && firstMatch.exists === false) {
            throw new Error('Number not registered on WhatsApp');
          }
          const targetJid = firstMatch?.jid || `${digits}@s.whatsapp.net`;
          await sock.sendMessage(targetJid, { text: m.text });
          await messages.updateOne(
            { id: m.id },
            {
              $set: { status: 'sent', sentAt: new Date().toISOString() },
              $unset: { error: '' },
            }
          );
          sent += 1;
          await sleep(400);
        } catch (e) {
          const msg = String(e?.message || e);
          if (/connection closed|timed out|not open|disconnected|econnreset/i.test(msg)) {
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
          review += 1;
        }
      }
      await rt.authWriteChain.catch(() => {});
    } catch (err) {
      logBridgeError('Flush open socket error', err);
    } finally {
      rt.busy = false;
    }
    return { sent, review };
  }

  async function processQueue() {
    if (rt.busy) {
      rt.rerun = true;
      return { sent: 0, review: 0 };
    }
    rt.busy = true;
    let sent = 0;
    let review = 0;
    let openedForFlush = false;
    let hasLock = false;

    try {
      const { jobs, messages } = await getCollections();
      const today = day();
      const initialDue = await messages
        .find({ status: 'pending', due: { $lte: today } })
        .sort({ createdAt: 1, due: 1 })
        .toArray();

      if (!initialDue.length) return { sent: 0, review: 0 };

      let sock = rt.sock && rt.status === 'Connected' ? rt.sock : null;
      if (!sock) {
        const remote = await getRemoteState();
        if (['Starting', 'Scan QR', 'Syncing session'].includes(remote.status)) {
          return { sent: 0, review: 0 };
        }
        const meta = await getPersistedSessionMeta();
        if (!meta.registered) return { sent: 0, review: 0 };
        hasLock = await acquireSocketLock();
        if (!hasLock) return { sent: 0, review: 0 };
        sock = await ensureConnected(15000);
        if (!sock) return { sent: 0, review: 0 };
        openedForFlush = isVercel;
      }

      do {
        rt.rerun = false;
        const todayStr = day();
        const dueMessages = await messages
          .find({ status: 'pending', due: { $lte: todayStr } })
          .sort({ createdAt: 1, due: 1 })
          .toArray();

        for (const m of dueMessages) {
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
            if (!rt.sock || rt.status !== 'Connected') {
              throw Object.assign(new Error('WhatsApp disconnected'), { transient: true });
            }
            const digits = String(m.phone || '').replace(/\D/g, '');
            if (!/^[1-9]\d{6,14}$/.test(digits)) {
              throw new Error('Invalid WhatsApp mobile number');
            }
            const lookup = await sock.onWhatsApp(`${digits}@s.whatsapp.net`).catch(() => null);
            const firstMatch = Array.isArray(lookup) ? lookup[0] : null;
            if (firstMatch && firstMatch.exists === false) {
              throw new Error('Number not registered on WhatsApp');
            }
            const targetJid = firstMatch?.jid || `${digits}@s.whatsapp.net`;
            await sock.sendMessage(targetJid, { text: m.text });
            await messages.updateOne(
              { id: m.id },
              {
                $set: { status: 'sent', sentAt: new Date().toISOString() },
                $unset: { error: '' },
              }
            );
            sent += 1;
            await sleep(400);
          } catch (e) {
            const msg = String(e?.message || e);
            if (
              e?.transient ||
              !rt.sock ||
              rt.status !== 'Connected' ||
              /connection closed|timed out|not open|disconnected|econnreset/i.test(msg)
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
            review += 1;
          }
        }
      } while (rt.rerun && rt.sock && rt.status === 'Connected');

      if (openedForFlush) {
        await sleep(1500);
        await rt.authWriteChain.catch(() => {});
        closeCurrentSocket();
      }
      if ((sent > 0 || review > 0) && setSetting) {
        await setSetting('sync_meta', {
          version: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          updatedAt: new Date().toISOString(),
        }).catch(() => {});
      }
    } catch (err) {
      logBridgeError('Queue processing error', err);
    } finally {
      if (hasLock) await releaseSocketLock();
      rt.busy = false;
    }
    return { sent, review };
  }

  async function disconnect() {
    rt.generation += 1;
    let s = rt.sock;
    const wasConnected = rt.status === 'Connected';
    rt.sock = null;
    if (!s && isVercel) {
      const meta = await getPersistedSessionMeta();
      if (meta.registered) {
        s = await ensureConnected(8000).catch(() => null);
      }
    }
    if (s) {
      try {
        s.ev.removeAllListeners();
      } catch {}
      if (wasConnected || isVercel) {
        await Promise.race([Promise.resolve(s.logout()).catch(() => {}), sleep(5000)]);
      }
      try {
        s.end(undefined);
      } catch {}
    }
    await releaseSocketLock();
    await clearAuthState();
    await setState({
      status: 'Disconnected',
      qr: null,
      qrGeneratedAt: null,
      account: null,
      lastError: null,
    });
  }

  async function init() {
    rt.shuttingDown = false;
    try {
      const { messages } = await getCollections();
      await messages.updateMany({ status: 'sending' }, { $set: { status: 'pending' } });
    } catch (err) {
      logBridgeError('Could not recover sending messages on boot', err);
    }

    const meta = await getPersistedSessionMeta();
    if (meta.registered) {
      await setState({
        status: 'Syncing session',
        qr: null,
        qrGeneratedAt: null,
        account: meta.account,
        lastError: null,
      });
      startSocketSession({ waitForQrMs: 10000, pairingTimeoutMs: 0 });
    } else {
      await publishState();
    }

    if (!rt.queueTimer) {
      rt.queueTimer = setInterval(() => {
        processQueue().catch(() => {});
      }, 15000);
    }
  }

  async function shutdown() {
    rt.shuttingDown = true;
    rt.generation += 1;
    if (rt.reconnectTimer) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = null;
    }
    if (rt.queueTimer) {
      clearInterval(rt.queueTimer);
      rt.queueTimer = null;
    }
    closeCurrentSocket();
    await Promise.race([rt.authWriteChain.catch(() => {}), sleep(3000)]);
  }

  return {
    getState: () => ({
      status: rt.status,
      qr: rt.qr,
      qrGeneratedAt: rt.qrGeneratedAt,
      account: rt.account,
      lastError: rt.lastError,
      workerOnline: true,
    }),
    getRemoteState,
    connect,
    connectAndWait,
    startPairingStream,
    disconnect,
    processQueue,
    init,
    shutdown,
  };
}

module.exports = { createWhatsAppManager };
