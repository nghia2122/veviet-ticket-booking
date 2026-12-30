require('dotenv').config({ override: true });
const fs = require('fs');
const path = require('path');
const { query, pool } = require('../src/db/pool');

async function backupDatabase() {
  const backupDir = path.join(__dirname, '..', 'data', 'backups');
  fs.mkdirSync(backupDir, { recursive: true });

  const tables = [
    'users',
    'events',
    'ticket_types',
    'bookings',
    'tickets',
    'otp_verifications',
    'checkins',
    'audit_logs'
  ];

  const snapshot = { exportedAt: new Date().toISOString(), tables: {} };
  for (const t of tables) {
    const res = await query(`SELECT * FROM ${t}`);
    snapshot.tables[t] = res.rows;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = path.join(backupDir, `veviet-backup-${stamp}.json`);
  fs.writeFileSync(outPath, JSON.stringify(snapshot, null, 2), 'utf8');
  console.log(`Backup written to ${outPath}`);
  await pool.end();
}

backupDatabase().catch((err) => {
  console.error('Backup failed:', err);
  process.exit(1);
});
