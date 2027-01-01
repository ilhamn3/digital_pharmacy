import { NextFunction, Request, Response, Router } from 'express';

const METHODS = ['use', 'all', 'get', 'post', 'put', 'patch', 'delete'] as const;

type Handler = (req: Request, res: Response, next: NextFunction) => unknown;

/** Passes an async handler's rejection to `next`, so it reaches the central error handler. */
export function forwardErrors(handler: Handler): Handler {
  return (req, res, next) => {
    const result = handler(req, res, next);
    if (result instanceof Promise) result.catch(next);
  };
}

/**
 * Express 4 ignores the promise an async handler returns: a rejection would be unhandled and the
 * request would never be answered. Use this instead of `Router()`: every handler and middleware
 * registered on it forwards its errors.
 */
export function createRouter(): Router {
  const router = Router();
  for (const method of METHODS) {
    const register = (router[method] as (...args: unknown[]) => unknown).bind(router);
    (router as any)[method] = (...args: unknown[]) =>
      register(...args.map((arg) => (typeof arg === 'function' && arg.length < 4 ? forwardErrors(arg as Handler) : arg)));
  }
  return router;
}
