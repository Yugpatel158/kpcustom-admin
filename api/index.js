const https = require('https');

let app = null;
let initError = null;

try {
  app = require('../server');
} catch (err) {
  initError = err;
  console.error('Server initialization failed:', err);
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
const BACKEND_REQUEST_TIMEOUT_MS = 15000;

function shouldProxyToBackend(req) {
  const method = String(req.method || 'GET').toUpperCase();
  const pathname = String(req.url || '/').split('?')[0];

  return (
    (method === 'POST' &&
      ['/api/connect', '/api/disconnect', '/api/whatsapp/flush'].includes(pathname)) ||
    (method === 'GET' && pathname === '/api/whatsapp/pair')
  );
}

function proxyToBackend(req, res) {
  let target;
  try {
    const backendUrl = String(process.env.KPCUSTOM_BACKEND_URL || '').trim();
    if (!backendUrl) throw new Error('KPCUSTOM_BACKEND_URL is not configured.');
    const backend = new URL(backendUrl);
    if (backend.protocol !== 'https:' || backend.pathname !== '/' || backend.search || backend.hash) {
      throw new Error('KPCUSTOM_BACKEND_URL must be an HTTPS origin without a path.');
    }
    target = new URL(req.url || '/', backend);
    if (target.origin !== backend.origin) {
      throw new Error('Request URL does not match the configured backend origin.');
    }
  } catch (err) {
    console.error('Invalid KPCUSTOM_BACKEND_URL:', err.message);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: 'Invalid KPCUSTOM_BACKEND_URL configuration.' }));
    return;
  }

  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (!HOP_BY_HOP_HEADERS.has(name.toLowerCase()) && name.toLowerCase() !== 'host') {
      headers[name] = value;
    }
  }
  headers.host = target.host;
  headers['x-forwarded-host'] = req.headers.host || '';
  headers['x-forwarded-proto'] = 'https';
  headers['accept-encoding'] = 'identity';
  headers['x-forwarded-for'] = [
    req.headers['x-forwarded-for'],
    req.socket?.remoteAddress,
  ]
    .filter(Boolean)
    .join(', ');

  const upstreamRequest = https.request(
    target,
    { method: req.method, headers },
    (upstreamResponse) => {
      res.statusCode = upstreamResponse.statusCode || 502;
      for (const [name, value] of Object.entries(upstreamResponse.headers)) {
        if (!HOP_BY_HOP_HEADERS.has(name.toLowerCase()) && value !== undefined) {
          res.setHeader(name, value);
        }
      }
      upstreamResponse.pipe(res);
    }
  );

  upstreamRequest.setTimeout(BACKEND_REQUEST_TIMEOUT_MS, () => {
    upstreamRequest.destroy(
      Object.assign(new Error('WhatsApp backend request timed out.'), { code: 'ETIMEDOUT' })
    );
  });

  upstreamRequest.on('error', (err) => {
    console.error('KPCustom backend proxy failed:', err.message);
    if (!res.headersSent) {
      const timedOut = err.code === 'ETIMEDOUT';
      res.statusCode = timedOut ? 503 : 502;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          error: timedOut
            ? 'WhatsApp service is starting or unavailable. Please try again shortly.'
            : 'WhatsApp backend is unavailable.',
        })
      );
    } else {
      res.destroy(err);
    }
  });

  req.pipe(upstreamRequest);
}

module.exports = (req, res) => {
  if (
    process.env.KPCUSTOM_PROXY_ENABLED === '1' &&
    process.env.KPCUSTOM_BACKEND_URL &&
    shouldProxyToBackend(req)
  ) {
    return proxyToBackend(req, res);
  }
  if (initError || !app) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, error: 'Server initialization failed.' }));
    return;
  }
  return app(req, res);
};
