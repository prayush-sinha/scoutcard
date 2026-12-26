// src/middleware/auth.ts
// JWT verification middleware — protects routes that require authentication.

import { Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { AuthRequest, JwtPayload } from '../types';
import { isValidUuid } from '../utils/validation';

function extractRawToken(req: AuthRequest): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    return bearer.length > 0 ? bearer : undefined;
  }
  const cookieToken = req.cookies?.token;
  if (typeof cookieToken === 'string' && cookieToken.trim().length > 0) {
    return cookieToken.trim();
  }
  return undefined;
}

function verifyJwtPayload(token: string): JwtPayload {
  const decoded = jwt.verify(token, env.JWT_SECRET, {
    algorithms: ['HS256'],
  }) as unknown;

  if (
    !decoded ||
    typeof decoded !== 'object' ||
    !isValidUuid((decoded as JwtPayload).userId) ||
    typeof (decoded as JwtPayload).discordId !== 'string'
  ) {
    throw new jwt.JsonWebTokenError('Invalid token payload');
  }

  return decoded as JwtPayload;
}

/**
 * verifyToken — attach req.user or return 401.
 * Usage: router.get('/protected', verifyToken, myHandler)
 */
export function verifyToken(req: AuthRequest, res: Response, next: NextFunction): void {
  const token = extractRawToken(req);

  if (!token) {
    res.status(401).json({ success: false, error: 'Authentication required.' });
    return;
  }

  try {
    req.user = verifyJwtPayload(token);
    next();
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      res.status(401).json({ success: false, error: 'Token expired. Please log in again.' });
    } else {
      res.status(401).json({ success: false, error: 'Invalid token.' });
    }
  }
}

/**
 * optionalToken — like verifyToken but does NOT reject unauthenticated requests.
 * Sets req.user if a valid token is present; proceeds regardless.
 */
export function optionalToken(req: AuthRequest, _res: Response, next: NextFunction): void {
  const token = extractRawToken(req);

  if (token) {
    try {
      req.user = verifyJwtPayload(token);
    } catch {
      // ignore invalid token — just proceed without user
    }
  }
  next();
}
