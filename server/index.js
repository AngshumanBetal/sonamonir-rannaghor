import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import session from 'express-session';
import { BACKUPS_DIR, CLIENT_DIST_DIR, STATIC_DIR, getAppConfig } from './config.js';
import { createDatabase, runMigrations, seedDefaults } from './db.js';
import { DbSessionStore, csrfProtection } from './middleware/auth.js';
import authRouter from './routes/auth.js';
import customerRouter from './routes/customer.js';
import managerRouter from './routes/manager.js';
import { seedFromSnapshotIfEmpty } from './services/sheetsSync.js';

export async function createApp(overrides = {}) {
  const config = getAppConfig(overrides);
  const db = createDatabase(config.databaseTarget);
  await runMigrations(db, BACKUPS_DIR);
  await seedDefaults(db, config, seedFromSnapshotIfEmpty);

  const app = express();
  app.set('trust proxy', 1);
  app.locals.db = db;
  app.locals.config = config;

  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));

  app.use(
    session({
      name: 'sr.sid',
      secret: config.secretKey,
      resave: false,
      saveUninitialized: true,
      store: new DbSessionStore(db),
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.isProd,
        maxAge: 7 * 24 * 60 * 60 * 1000,
      },
    })
  );

  if (config.restrictUploads) {
    app.use('/static/uploads', (_req, res) => res.sendStatus(404));
  }
  app.use('/static', express.static(STATIC_DIR));
  app.get('/manifest.json', (_req, res) => {
    res.type('application/manifest+json').sendFile(path.join(STATIC_DIR, 'manifest.json'));
  });
  app.get('/sw.js', (_req, res) => {
    res.type('application/javascript').sendFile(path.join(STATIC_DIR, 'sw.js'));
  });

  app.use(csrfProtection);
  app.use(authRouter);
  app.use(customerRouter);
  app.use(managerRouter);

  // Production React SPA static hosting
  if (fs.existsSync(CLIENT_DIST_DIR)) {
    app.use(express.static(CLIENT_DIST_DIR));
    app.get('/{*splat}', (req, res) => {
      if (req.path.startsWith('/api/')) {
        return res.status(404).json({ error: 'API route not found.' });
      }
      return res.sendFile(path.join(CLIENT_DIST_DIR, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => {
      res.send('Sonamonir Rannaghor Node.js API is running. Start the React client with `npm run dev` or build with `npm run build`.');
    });
  }

  // Centralized error handler
  app.use((err, _req, res, _next) => {
    const msg = err?.message || 'Unexpected server error.';
    const status = err?.code === 'LIMIT_FILE_SIZE' ? 413 : (err?.status || 500);
    if (status >= 500) console.error('[server error]', err);
    return res.status(status).json({ error: msg });
  });

  return { app, db, config };
}

// Start server when executed directly
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  createApp()
    .then(({ app, config }) => {
      app.listen(config.port, config.host, () => {
        console.log(`Sonamonir Rannaghor Node.js server running at http://${config.host}:${config.port}`);
      });
    })
    .catch((err) => {
      console.error('Failed to start server:', err);
      process.exit(1);
    });
}
