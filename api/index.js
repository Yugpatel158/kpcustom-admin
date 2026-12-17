let app = null;
let initError = null;

try {
  app = require('../server');
} catch (err) {
  initError = err;
  console.error('Server initialization failed:', err);
}

module.exports = (req, res) => {
  if (initError || !app) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, error: 'Server initialization failed.' }));
    return;
  }
  return app(req, res);
};
