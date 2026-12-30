require('dotenv').config({ override: true });
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const config = require('./src/config');
const { query } = require('./src/db/pool');
const { runMigrations } = require('./src/db/migrate');
const { migrateJsonDataIfNeeded } = require('./src/db/seedAndMigrateJson');
const { isSmtpConfigured, getDevEmails } = require('./src/mailer');

const authRoutes = require('./src/routes/auth');
const eventsRoutes = require('./src/routes/events');
const bookingsRoutes = require('./src/routes/bookings');
const ticketsRoutes = require('./src/routes/tickets');
const adminRoutes = require('./src/routes/admin');

function createApp() {
  const app = express();

  app.set('trust proxy', 1);
  app.use(
    helmet({
      contentSecurityPolicy: false // Cho phép inline SVG data URI & Google Fonts
    })
  );
  app.use(express.json({ limit: config.security.maxJsonBodySize }));
  app.use(express.static(path.join(__dirname, 'public')));

  app.get('/api/health', async (req, res) => {
    let dbOk = false;
    try {
      await query('SELECT 1');
      dbOk = true;
    } catch {
      dbOk = false;
    }
    res.json({
      ok: dbOk,
      env: config.env,
      database: dbOk ? 'postgresql' : 'disconnected',
      smtpConfigured: isSmtpConfigured(),
      devInboxEnabled: config.security.allowDevInbox && !isSmtpConfigured()
    });
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/events', eventsRoutes);
  app.use('/api/bookings', bookingsRoutes);
  app.use('/api/tickets', ticketsRoutes);
  app.use('/api/admin', adminRoutes);

  // Dev Inbox bị khóa cứng trên production
  app.get('/api/dev/inbox', (req, res) => {
    if (!config.security.allowDevInbox || isSmtpConfigured()) {
      return res.status(404).json({ error: 'Not found' });
    }
    res.json({
      enabled: true,
      emails: getDevEmails(req.query.email)
    });
  });

  // Tránh lộ stack trace ra client
  app.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Dữ liệu gửi lên vượt quá kích thước cho phép.' });
    }
    console.error('[Unhandled Express Error]', err);
    res.status(500).json({ error: 'Lỗi máy chủ nội bộ.' });
  });

  return app;
}

async function startServer() {
  await runMigrations();
  await migrateJsonDataIfNeeded();
  const app = createApp();
  const server = app.listen(config.port, () => {
    console.log(`VéViệt server (${config.env}) running at http://localhost:${config.port}`);
  });
  return { app, server };
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error('[Startup Error]', err);
    process.exit(1);
  });
}

module.exports = { createApp, startServer };
