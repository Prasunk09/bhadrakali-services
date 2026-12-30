require('dotenv').config();
const { initDatabase, pool } = require('./db');

(async () => {
  try {
    await initDatabase();
    console.log('Migration complete.');
    await pool.end();
    process.exit(0);
  } catch (err) {
    console.error('Migration failed:', err);
    process.exit(1);
  }
})();
