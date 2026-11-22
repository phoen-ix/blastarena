import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { getConfig } from '../config';
import { getRedis } from '../db/redis';
import { logger } from '../utils/logger';
import { AuthPayload, getErrorMessage } from '@blast-arena/shared';

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthPayload;
  }
}

/** Access tokens carry this `typ`; see verifyAccessToken. */
export const ACCESS_TOKEN_TYPE = 'access';

/**
 * Verify a bearer token as an access token. The server signs other short-lived tokens with the
 * same secret (2FA challenge, local co-op); those carry a `purpose` and are refused here. Access
 * tokens carry `typ: 'access'`; tokens issued before that claim existed have neither claim.
 */
export function verifyAccessToken(token: string): AuthPayload {
  const claims = jwt.verify(token, getConfig().JWT_SECRET, {
    algorithms: ['HS256'],
  }) as AuthPayload & {
    typ?: unknown;
    purpose?: unknown;
  };
  if (
    claims.purpose !== undefined ||
    (claims.typ !== undefined && claims.typ !== ACCESS_TOKEN_TYPE)
  ) {
    throw new Error('Not an access token');
  }
  return claims;
}

/** Redis key: when the user's access was last revoked, in ms (services/auth revokeAccess). */
export const revokedAtKey = (userId: number): string => `auth:revokedAt:${userId}`;

/**
 * Whether the token was issued before its user's access was revoked: an admin deactivated, deleted
 * or demoted the account, or its password was reset or changed. Access tokens carry `iat` in
 * milliseconds (a fraction of a second), so a sign-in right after the change is not caught by it.
 */
export async function issuedBeforeRevocation(claims: AuthPayload): Promise<boolean> {
  const revokedAt = await getRedis().get(revokedAtKey(claims.userId));
  const iat = (claims as { iat?: number }).iat ?? 0;
  return revokedAt !== null && iat * 1000 < Number(revokedAt);
}

export async function authMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required', code: 'UNAUTHORIZED' });
    return;
  }

  let claims: AuthPayload;
  let revoked: boolean;
  try {
    claims = verifyAccessToken(authHeader.split(' ')[1]);
  } catch {
    res.status(401).json({ error: 'Invalid or expired token', code: 'INVALID_TOKEN' });
    return;
  }
  try {
    revoked = await issuedBeforeRevocation(claims);
  } catch (err) {
    logger.error({ err: getErrorMessage(err), userId: claims.userId }, 'Revocation check failed');
    res.status(500).json({ error: 'Internal server error', code: 'INTERNAL_ERROR' });
    return;
  }
  // A deactivated, deleted or demoted account, or one whose password was reset or changed, kept
  // this token for the rest of its 15 minutes on every route that trusts it. (owner decision X2)
  if (revoked) {
    res.status(401).json({ error: 'Invalid or expired token', code: 'INVALID_TOKEN' });
    return;
  }
  req.user = claims;
  next();
}
