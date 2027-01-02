import { NextFunction, Request, Response } from 'express';
import { isDatabaseUnavailable } from './db-errors.js';

/** Seconds a client should wait before trying again when the database is unavailable. */
export const DATABASE_RETRY_AFTER_SECONDS = 5;

export function sendDatabaseUnavailable(res: Response) {
  res.setHeader('Retry-After', String(DATABASE_RETRY_AFTER_SECONDS));
  return res.status(503).json({
    error: 'DATABASE_UNAVAILABLE',
    message: 'The system is temporarily unavailable. Please try again in a few seconds.'
  });
}

/** The last step of a route's `catch`: 503 if the database is unavailable, otherwise a 500 with `message`. */
export function sendServerError(res: Response, err: unknown, message: string) {
  if (isDatabaseUnavailable(err)) return sendDatabaseUnavailable(res);
  return res.status(500).json({ error: 'INTERNAL_ERROR', message });
}

/**
 * Central error handler: answers for every error that a route did not handle itself. Mounted last.
 * The response never contains details of the error; the log does.
 */
export function errorHandler(err: any, req: Request, res: Response, next: NextFunction) {
  // Part of the answer is already out: Express can only close the connection.
  if (res.headersSent) {
    console.error(`Error after the response started: ${req.method} ${req.path}:`, err);
    return next(err);
  }

  // Errors raised by Express itself for a bad request, such as a malformed JSON body.
  const status = Number(err?.status ?? err?.statusCode);
  if (status >= 400 && status < 500) {
    return res.status(status).json({ error: 'BAD_REQUEST', message: 'The request could not be read' });
  }

  // The path only: a query string can hold personal data.
  console.error(`Unhandled route error: ${req.method} ${req.path}:`, err);
  return sendServerError(res, err, 'An unexpected error occurred');
}
