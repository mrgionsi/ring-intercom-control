import express from 'express';
import session from 'express-session';
import SQLiteStoreFactory from 'connect-sqlite3';
import PgStoreFactory from 'connect-pg-simple';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import { mkdirSync } from 'fs';

import { config } from './config.js';
import { getDb, initDb } from './db.js';
import { getPgPool } from './dbClient.js';
import { errorHandler } from './errorHandler.js';
import { logger } from './logger.js';
import { getRateLimits, loadRateLimits } from './rateLimits.js';
import { isGuestInstructionsPath } from './guestInstructions.js';
import adminRoutes from './routes/admin.js';
import ringRoutes from './routes/ring.js';
import guestRoutes from './routes/guest.js';
import guestInstructionsRoutes from './routes/guestInstructions.js';
import authRoutes from './routes/auth.js';
import auditRoutes from './routes/audit.js';
import notificationRoutes from './routes/notifications.js';

import morgan from 'morgan';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SQLiteStore = SQLiteStoreFactory(session);
const PgStore = PgStoreFactory(session);
const resolvedDbPath = path.resolve(config.DB_PATH);
const sessionDir = path.dirname(resolvedDbPath);
const sessionDbFile = config.SESSION_DB_FILE;

let initialized = false;

function createSessionStore(): session.Store {
  const pool = getPgPool(getDb());
  if (pool) {
    // Sessions live in the same Postgres database (table "session").
    return new PgStore({ pool, createTableIfMissing: true });
  }
  return new SQLiteStore({
    db: sessionDbFile,
    dir: sessionDir
  });
}

export async function createApp() {
  if (!initialized) {
    if (config.DB_CLIENT === 'sqlite') {
      mkdirSync(sessionDir, { recursive: true });
    }
    await initDb();
    logger.info(`Database: ${getDb().dialect}`);
    await loadRateLimits();
    initialized = true;
  }

  const app = express();
  app.set('trust proxy', config.trustProxy);

  app.use(
    morgan('combined', {
      skip: (req) =>
        !logger.isLevelEnabled('info') ||
        (req.originalUrl ?? req.url).startsWith('/api/guest/'),
      stream: { write: (line: string) => logger.info(line.trimEnd()) }
    })
  );
  app.use(helmet());
  app.use(
    helmet.contentSecurityPolicy({
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"]
      }
    })
  );
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());
  app.use(
    cors({
      origin: config.CLIENT_ORIGIN,
      credentials: true
    })
  );

  app.use(
    session({
      store: createSessionStore(),
      secret: config.SESSION_SECRET,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.NODE_ENV === 'production'
      }
    })
  );

  /**
   * Generate a CSRF token and set cookie pair used by mutating API requests.
   * @api GET /api/auth/csrf
   * @access Public
   * @success 200 { csrfToken }
   */
  app.get('/api/auth/csrf', (req, res) => {
    const token = generateCsrfToken();
    res.cookie('csrf_token', token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.NODE_ENV === 'production'
    });
    res.json({ csrfToken: token });
  });

  app.use((req, res, next) => {
    if (req.path.startsWith('/api/guest/')) {
      return next();
    }
    if (
      req.method === 'GET' ||
      req.method === 'HEAD' ||
      req.method === 'OPTIONS'
    ) {
      return next();
    }

    const token = req.headers['x-csrf-token'];
    const cookieToken = req.cookies?.csrf_token;
    if (
      typeof token !== 'string' ||
      typeof cookieToken !== 'string' ||
      token !== cookieToken ||
      !verifyCsrfToken(token)
    ) {
      logger.debug(`CSRF check failed for ${req.method} ${req.path}`);
      return res.status(403).json({ error: 'Invalid CSRF token' });
    }
    return next();
  });

  const guestLimiter = rateLimit({
    windowMs: 60_000,
    max: () => getRateLimits().guestPerMinute,
    message: { error: 'Too many guest requests, try again soon.' },
    // Instructions and their images have their own, looser limit so that a
    // page with several photos cannot use up the guest's unlock budget.
    skip: (req) => isGuestInstructionsPath(req.path)
  });

  const guestInstructionsLimiter = rateLimit({
    windowMs: 60_000,
    max: 300,
    message: { error: 'Too many guest requests, try again soon.' },
    skip: (req) => !isGuestInstructionsPath(req.path)
  });

  const authLimiter = rateLimit({
    windowMs: 60_000,
    max: () => getRateLimits().authPerMinute,
    message: { error: 'Too many requests, slow down.' }
  });

  app.use('/api/guest', guestLimiter);
  app.use('/api/guest', guestInstructionsLimiter);
  app.use('/api/ring', authLimiter);
  app.use('/api/guest-links', authLimiter);
  app.use('/api/guest-instructions', authLimiter);
  app.use('/api/notifications', authLimiter);

  /**
   * Health check: the backend is up and can query its database.
   * @api GET /api/health
   * @access Public
   * @success 200 { ok: true }
   * @error 503 Database unavailable
   */
  app.get('/api/health', async (_req, res) => {
    try {
      await checkDatabase();
      res.json({ ok: true });
    } catch (err: any) {
      // Connection errors can have a code but no message.
      logger.error(`Health check failed: ${err?.message || err?.code || err}`);
      res.status(503).json({ ok: false, error: 'Database unavailable' });
    }
  });

  app.use('/api/admin', adminRoutes);
  app.use('/api/auth', authRoutes);
  app.use('/api/ring', ringRoutes);
  app.use('/api/guest-instructions', guestInstructionsRoutes);
  app.use('/api/notifications', notificationRoutes);
  app.use('/api', guestRoutes);
  app.use('/api', auditRoutes);

  if (config.NODE_ENV === 'production') {
    const frontendPath = path.resolve(__dirname, '..', '..', 'frontend', 'dist');
    app.use(express.static(frontendPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(frontendPath, 'index.html'));
    });
  }

  app.use(errorHandler);

  return app;
}

// Shorter than the 5 second timeout of the container health checks.
const HEALTH_TIMEOUT_MS = 3_000;

async function checkDatabase(): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('the database did not answer in time')),
      HEALTH_TIMEOUT_MS
    );
  });
  try {
    await Promise.race([getDb().get('SELECT 1 AS ok'), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function generateCsrfToken(): string {
  const nonce = crypto.randomBytes(16).toString('hex');
  const sig = crypto
    .createHmac('sha256', config.SESSION_SECRET)
    .update(nonce)
    .digest('hex');
  return `${nonce}.${sig}`;
}

function verifyCsrfToken(token: string): boolean {
  const [nonce, sig] = token.split('.');
  if (!nonce || !sig) return false;
  const expected = crypto
    .createHmac('sha256', config.SESSION_SECRET)
    .update(nonce)
    .digest('hex');
  return timingSafeEqual(sig, expected);
}

function timingSafeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
