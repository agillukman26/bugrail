// server/.env first, then repo-root .env (first file wins per key).
require('dotenv').config({ path: [require('path').join(__dirname, '.env'), require('path').join(__dirname, '..', '.env')] });
const { app } = require('./app');
const db = require('./db');

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`BugRail storage API listening on http://localhost:${PORT}`);
  // Connect now (Atlas DNS + TLS takes seconds) instead of on the first page load after a restart.
  db.getDb().then(() => console.log('MongoDB connected'), err => console.error('MongoDB first connect failed (retried on next request)', err.message));
});
