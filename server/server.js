// server/.env first, then repo-root .env (first file wins per key).
require('dotenv').config({ path: [require('path').join(__dirname, '.env'), require('path').join(__dirname, '..', '.env')] });
const { app, kvFresh } = require('./app');
const db = require('./db');

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`BugRail storage API listening on http://localhost:${PORT}`);
  // Connect now (Atlas DNS + TLS takes seconds) instead of on the first page load after a restart.
  // Then fill the read cache (qa_testcases is ~9 MB) so the first page load after a restart is quick.
  const t = Date.now();
  db.getDb().then(kvFresh).then(
    () => console.log(`MongoDB connected, cache warmed in ${Date.now() - t} ms`),
    err => console.error('MongoDB warm-up failed (retried on next request)', err.message));
});
