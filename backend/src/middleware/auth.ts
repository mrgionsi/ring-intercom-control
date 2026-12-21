import { Request, Response, NextFunction } from 'express';
import { logger } from '../logger.js';

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.session?.auth?.id) {
    logger.debug(`Unauthenticated request to admin route ${req.method} ${req.path}`);
    return res.status(401).json({ error: 'Not authenticated' });
  }
  if (req.session.auth.role === 'admin') {
    return next();
  }
  logger.debug(
    `User ${req.session.auth.id} (${req.session.auth.role}) denied admin route ${req.method} ${req.path}`
  );
  return res.status(403).json({ error: 'Forbidden' });
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (req.session?.auth?.id) {
    return next();
  }
  logger.debug(`Unauthenticated request to ${req.method} ${req.path}`);
  return res.status(401).json({ error: 'Not authenticated' });
}
