import crypto from 'crypto';
import net from 'net';
import { Request, Response, NextFunction } from 'express';

/**
 * Guards for /api/internal/* (service-to-service calls from the Phase 3 agent).
 *
 * These routes never accept a user JWT. Two checks run in order:
 *   1. requireInternalNetwork: the caller's address (req.ip) must be loopback or a private range.
 *   2. requireAgentToken: `Authorization: Bearer <AGENT_SERVICE_TOKEN>`, compared in constant time.
 *
 * Both read process.env on every request, so a missing token can never fall back to open access.
 */

/** Shortest AGENT_SERVICE_TOKEN the API will accept; anything shorter counts as not configured. */
export const MIN_AGENT_TOKEN_LENGTH = 32;

const privateRanges = new net.BlockList();
privateRanges.addSubnet('127.0.0.0', 8, 'ipv4'); // loopback
privateRanges.addSubnet('10.0.0.0', 8, 'ipv4'); // RFC 1918
privateRanges.addSubnet('172.16.0.0', 12, 'ipv4'); // RFC 1918 (Docker bridge networks)
privateRanges.addSubnet('192.168.0.0', 16, 'ipv4'); // RFC 1918
privateRanges.addAddress('::1', 'ipv6'); // loopback
privateRanges.addSubnet('fc00::', 7, 'ipv6'); // unique local
privateRanges.addSubnet('fe80::', 10, 'ipv6'); // link local

/** True when `ip` is loopback or in a private range. IPv4-mapped IPv6 (::ffff:10.0.0.5) is unwrapped. */
export function isInternalAddress(ip: string | undefined): boolean {
  if (!ip) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  const addr = mapped ? mapped[1] : ip;
  const family = net.isIP(addr);
  if (family === 4) return privateRanges.check(addr, 'ipv4');
  if (family === 6) return privateRanges.check(addr, 'ipv6');
  return false;
}

/**
 * Rejects callers outside loopback and private ranges with 403.
 * `req.ip` is the socket address unless TRUST_PROXY is set (then it is taken from X-Forwarded-For).
 * Set INTERNAL_API_ALLOW_PUBLIC=true only when the network itself keeps these routes private.
 */
export function requireInternalNetwork(req: Request, res: Response, next: NextFunction) {
  if (process.env.INTERNAL_API_ALLOW_PUBLIC === 'true' || isInternalAddress(req.ip)) return next();
  return res.status(403).json({ error: 'FORBIDDEN', message: 'Internal endpoints are only reachable from the internal network' });
}

const sha256 = (value: string) => crypto.createHash('sha256').update(value, 'utf8').digest();

/**
 * Checks `Authorization: Bearer <token>` against AGENT_SERVICE_TOKEN.
 * - Token unset, empty or shorter than MIN_AGENT_TOKEN_LENGTH: 503 for every request.
 * - Header missing, malformed or wrong (a user JWT included): 401.
 * Both sides are hashed to equal-length SHA-256 digests before crypto.timingSafeEqual, so neither
 * the content nor the length of the token leaks through timing. The token is never logged.
 */
export function requireAgentToken(req: Request, res: Response, next: NextFunction) {
  const expected = process.env.AGENT_SERVICE_TOKEN?.trim() ?? '';
  if (expected.length < MIN_AGENT_TOKEN_LENGTH) {
    return res.status(503).json({ error: 'INTERNAL_API_DISABLED', message: 'Internal API is not configured' });
  }

  const header = req.headers.authorization;
  const match = typeof header === 'string' ? /^Bearer ([^\s]+)$/.exec(header) : null;
  if (!match || !crypto.timingSafeEqual(sha256(match[1]), sha256(expected))) {
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Missing or invalid service token' });
  }
  return next();
}
