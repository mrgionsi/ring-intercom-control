import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { config } from '../config.js';
import { describeError, logger } from '../logger.js';
import {
  clearLoginFailures,
  createAdminUserIfMissing,
  getLoginAttempt,
  getUserByUsername,
  recordLoginFailure,
  recordLoginAudit
} from '../db.js';
import { asyncHandler } from '../utils/asyncHandler.js';

const router = Router();

const MAX_FAILED_LOGINS = 5;
const LOCKOUT_MINUTES = 15;

/**
 * Authenticate an admin or standard user and create a session.
 * @api POST /api/auth/login
 * @access Public
 * @body username:string,password:string
 * @success 200 { ok, username, role }
 * @error 400 Missing credentials
 * @error 401 Invalid credentials
 * @error 403 User is disabled
 * @error 423 Account locked
 */
router.post('/login', asyncHandler(async (req, res) => {
  const { username, password } = req.body ?? {};
  if (!username || !password) {
    return res.status(400).json({ error: 'Missing credentials' });
  }

  const attempt = await getLoginAttempt(username);
  if (attempt?.locked_until) {
    const lockedUntil = Date.parse(attempt.locked_until);
    if (Number.isFinite(lockedUntil) && lockedUntil > Date.now()) {
      await recordLoginAudit({
        username,
        success: false,
        ip: req.ip,
        userAgent: req.headers['user-agent'] ?? null
      });
      logger.warn(`Login rejected for locked account ${JSON.stringify(String(username))} from ${req.ip}`);
      return res.status(423).json({
        error: 'Account locked. Try again later.',
        lockedUntil: attempt.locked_until
      });
    }
  }

  if (username === config.ADMIN_USERNAME) {
    const valid = await bcrypt.compare(password, config.ADMIN_PASSWORD_HASH);
    if (!valid) {
      const nextCount = (attempt?.failed_count ?? 0) + 1;
      const lockedUntil =
        nextCount >= MAX_FAILED_LOGINS
          ? new Date(Date.now() + LOCKOUT_MINUTES * 60_000).toISOString()
          : null;
      await recordLoginFailure(username, nextCount, lockedUntil);
      await recordLoginAudit({
        username,
        success: false,
        ip: req.ip,
        userAgent: req.headers['user-agent'] ?? null
      });
      logger.warn(`Failed login for ${JSON.stringify(String(username))} from ${req.ip}`);
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    const admin = await createAdminUserIfMissing(username);
    if (admin.disabled) {
      await recordLoginAudit({
        username,
        success: false,
        ip: req.ip,
        userAgent: req.headers['user-agent'] ?? null
      });
      logger.warn(`Login rejected for disabled user ${JSON.stringify(String(username))}`);
      return res.status(403).json({ error: 'User is disabled' });
    }
    await clearLoginFailures(username);
    await regenerateSession(req);
    req.session.auth = {
      id: admin.id,
      username: admin.username,
      role: 'admin',
      loginAt: new Date().toISOString()
    };
    await recordLoginAudit({
      username,
      success: true,
      ip: req.ip,
      userAgent: req.headers['user-agent'] ?? null
    });
    logger.info(`Admin "${admin.username}" logged in from ${req.ip}`);
    return res.json({ ok: true, username: admin.username, role: 'admin' });
  }

  const user = await getUserByUsername(username);
  if (!user) {
    const nextCount = (attempt?.failed_count ?? 0) + 1;
    const lockedUntil =
      nextCount >= MAX_FAILED_LOGINS
        ? new Date(Date.now() + LOCKOUT_MINUTES * 60_000).toISOString()
        : null;
    await recordLoginFailure(username, nextCount, lockedUntil);
    await recordLoginAudit({
      username,
      success: false,
      ip: req.ip,
      userAgent: req.headers['user-agent'] ?? null
    });
    logger.warn(`Failed login for ${JSON.stringify(String(username))} from ${req.ip}`);
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  if (user.disabled) {
    await recordLoginAudit({
      username,
      success: false,
      ip: req.ip,
      userAgent: req.headers['user-agent'] ?? null
    });
    logger.warn(`Login rejected for disabled user ${JSON.stringify(String(username))}`);
    return res.status(403).json({ error: 'User is disabled' });
  }
  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) {
    const nextCount = (attempt?.failed_count ?? 0) + 1;
    const lockedUntil =
      nextCount >= MAX_FAILED_LOGINS
        ? new Date(Date.now() + LOCKOUT_MINUTES * 60_000).toISOString()
        : null;
    await recordLoginFailure(username, nextCount, lockedUntil);
    await recordLoginAudit({
      username,
      success: false,
      ip: req.ip,
      userAgent: req.headers['user-agent'] ?? null
    });
    logger.warn(`Failed login for ${JSON.stringify(String(username))} from ${req.ip}`);
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  await clearLoginFailures(username);
  await regenerateSession(req);
  req.session.auth = {
    id: user.id,
    username: user.username,
    role: 'user',
    loginAt: new Date().toISOString()
  };
  await recordLoginAudit({
    username,
    success: true,
    ip: req.ip,
    userAgent: req.headers['user-agent'] ?? null
  });

  logger.info(`User "${user.username}" logged in from ${req.ip}`);
  return res.json({ ok: true, username: user.username, role: 'user' });
}));

/**
 * Destroy the current authenticated session.
 * @api POST /api/auth/logout
 * @access Authenticated
 * @success 200 { ok: true }
 */
router.post('/logout', (req, res) => {
  const username = req.session.auth?.username;
  req.session.destroy((err) => {
    if (err) {
      logger.error(`Failed to destroy session on logout: ${describeError(err)}`);
    } else {
      logger.debug(`Session destroyed for "${username ?? 'anonymous'}"`);
    }
    res.json({ ok: true });
  });
});

/**
 * Return the current logged-in user profile from session.
 * @api GET /api/auth/me
 * @access Authenticated
 * @success 200 { username, role }
 * @error 401 Not authenticated
 */
router.get('/me', (req, res) => {
  if (!req.session.auth) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  return res.json({
    username: req.session.auth.username,
    role: req.session.auth.role
  });
});

export default router;

function regenerateSession(req: any): Promise<void> {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err: any) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}
