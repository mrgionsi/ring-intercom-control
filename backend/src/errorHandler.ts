import { STATUS_CODES } from 'http';
import type { NextFunction, Request, Response } from 'express';

import { describeError, logger } from './logger.js';

/** The request path without the query or a guest link's secret token. */
function loggablePath(req: Request): string {
  return req.originalUrl
    .split('?')[0]
    .replace(/^(\/api\/guest\/)[^/]+/i, '$1<token>');
}

/**
 * Last error handler: logs errors no route handled and answers with JSON.
 * The response never contains error details; they are only in the log.
 */
export function errorHandler(
  err: any,
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const candidate = Number(err?.status ?? err?.statusCode);
  const status = candidate >= 400 && candidate < 600 ? candidate : 500;
  const request = `${req.method} ${loggablePath(req)}`;
  if (status >= 500) {
    logger.error(`${request} failed: ${describeError(err)}`);
  } else {
    // Messages of client errors can quote the request body, so log the type only.
    logger.debug(`${request} rejected with ${status}: ${err?.type ?? err?.name ?? 'error'}`);
  }
  if (res.headersSent) {
    // Too late for a response; let Express close the connection.
    next(err);
    return;
  }
  res.status(status).json({ error: STATUS_CODES[status] ?? 'Error' });
}
