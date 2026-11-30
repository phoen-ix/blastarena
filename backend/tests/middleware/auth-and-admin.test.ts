import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

const mockVerify = vi.hoisted(() => vi.fn());
vi.mock('jsonwebtoken', () => ({
  default: { verify: mockVerify },
}));

vi.mock('../../../backend/src/config', () => ({
  getConfig: () => ({
    JWT_SECRET: 'test-secret-key-that-is-at-least-32-chars-long',
  }),
}));

// The admin middlewares re-read the role from the users table (audit B18).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockQuery = vi.hoisted(() => vi.fn<(...args: any[]) => Promise<any>>());
vi.mock('../../../backend/src/db/connection', () => ({
  query: mockQuery,
}));

vi.mock('../../../backend/src/utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

// The revocation mark (services/auth revokeAccess): none unless a test sets one.
const mockRedisGet = vi.hoisted(() => vi.fn<(key: string) => Promise<string | null>>());
vi.mock('../../../backend/src/db/redis', () => ({
  getRedis: () => ({ mget: (...keys: string[]) => Promise.all(keys.map(mockRedisGet)) }),
}));

import { authMiddleware } from '../../../backend/src/middleware/auth';
import { staffMiddleware, adminOnlyMiddleware } from '../../../backend/src/middleware/admin';

function createMockRes() {
  const res = {
    status: vi.fn().mockReturnThis() as Mock,
    json: vi.fn() as Mock,
    locals: {} as Record<string, unknown>,
  };
  return res;
}

/** users row the middleware reads: role + deactivation flag. */
function dbUser(role: string, is_deactivated = 0) {
  return [{ role, is_deactivated }];
}

describe('Auth & Admin Middleware', () => {
  let mockReq: any;
  let mockRes: ReturnType<typeof createMockRes>;
  let mockNext: Mock;

  beforeEach(() => {
    vi.clearAllMocks();
    mockRedisGet.mockResolvedValue(null);
    mockReq = { headers: {} };
    mockRes = createMockRes();
    mockNext = vi.fn();
  });

  describe('authMiddleware', () => {
    it('should set req.user and call next() on valid Bearer token', async () => {
      const payload = { userId: 1, username: 'admin', role: 'admin' };
      mockVerify.mockReturnValue(payload);
      mockReq.headers.authorization = 'Bearer valid-token';

      await authMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockReq.user).toEqual(payload);
      expect(mockNext).toHaveBeenCalled();
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    it('accepts an access token and a legacy token without typ', async () => {
      for (const payload of [
        { userId: 1, username: 'a', role: 'user', typ: 'access' },
        { userId: 1, username: 'a', role: 'user' },
      ]) {
        mockVerify.mockReturnValue(payload);
        mockReq.headers.authorization = 'Bearer t';
        mockNext.mockClear();
        await authMiddleware(mockReq, mockRes as any, mockNext);
        expect(mockNext).toHaveBeenCalled();
      }
    });

    it('refuses tokens issued for another purpose', async () => {
      for (const payload of [
        { userId: 1, username: 'a', role: 'user', purpose: 'totp-challenge' },
        { userId: 1, username: 'a', purpose: 'local-coop-socket' },
        { userId: 1, username: 'a', typ: 'refresh' },
      ]) {
        mockVerify.mockReturnValue(payload);
        mockReq.headers.authorization = 'Bearer t';
        mockNext.mockClear();
        mockRes.status.mockClear();
        await authMiddleware(mockReq, mockRes as any, mockNext);
        expect(mockNext).not.toHaveBeenCalled();
        expect(mockRes.status).toHaveBeenCalledWith(401);
      }
    });

    it('should return 401 when Authorization header is missing', async () => {
      await authMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(401);
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'UNAUTHORIZED' }));
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('should return 401 on malformed token without Bearer prefix', async () => {
      mockReq.headers.authorization = 'Basic some-token';

      await authMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(401);
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('should return 401 when jwt.verify throws (expired/invalid)', async () => {
      mockReq.headers.authorization = 'Bearer expired-token';
      mockVerify.mockImplementation(() => {
        throw new Error('jwt expired');
      });

      await authMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(401);
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'INVALID_TOKEN' }));
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('should call next() on success without sending a response', async () => {
      const payload = { userId: 5, username: 'player', role: 'user' };
      mockVerify.mockReturnValue(payload);
      mockReq.headers.authorization = 'Bearer good-token';

      await authMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockNext).toHaveBeenCalledTimes(1);
      expect(mockRes.status).not.toHaveBeenCalled();
      expect(mockRes.json).not.toHaveBeenCalled();
    });

    it("refuses a token issued before its user's access was revoked, not one issued after", async () => {
      // Revoked at 1_763_800_000.500 s; the tokens carry iat in seconds with a millisecond fraction.
      mockRedisGet.mockImplementation(async (key) =>
        key === 'auth:revokedAt:5' ? '1763800000500' : null,
      );
      for (const [iat, letIn] of [
        [1_763_800_000.4, false],
        [1_763_800_000.6, true],
      ] as const) {
        mockVerify.mockReturnValue({ userId: 5, username: 'p', role: 'user', iat });
        mockReq.headers.authorization = 'Bearer t';
        mockNext.mockClear();
        mockRes.status.mockClear();
        await authMiddleware(mockReq, mockRes as any, mockNext);
        expect(mockNext.mock.calls.length).toBe(letIn ? 1 : 0);
        if (!letIn) {
          expect(mockRes.status).toHaveBeenCalledWith(401);
          expect(mockRes.json).toHaveBeenCalledWith(
            expect.objectContaining({ code: 'INVALID_TOKEN' }),
          );
        }
      }
      // Another user's mark is not this one's.
      mockVerify.mockReturnValue({ userId: 6, username: 'q', role: 'user', iat: 1_763_800_000 });
      mockNext.mockClear();
      await authMiddleware(mockReq, mockRes as any, mockNext);
      expect(mockNext).toHaveBeenCalled();
    });

    it('answers 500 and lets nobody in when the revocation mark cannot be read', async () => {
      mockRedisGet.mockRejectedValue(new Error('Redis down'));
      mockVerify.mockReturnValue({ userId: 5, username: 'p', role: 'user', iat: 1 });
      mockReq.headers.authorization = 'Bearer t';

      await authMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockNext).not.toHaveBeenCalled();
    });
  });

  describe('staffMiddleware', () => {
    it('should allow admin role and call next()', async () => {
      mockReq.user = { userId: 1, username: 'admin', role: 'admin' };
      mockQuery.mockResolvedValue(dbUser('admin'));

      await staffMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockNext).toHaveBeenCalled();
      expect(mockRes.status).not.toHaveBeenCalled();
      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining('FROM users WHERE id = ?'),
        [1],
      );
    });

    it('should allow moderator role and call next()', async () => {
      mockReq.user = { userId: 2, username: 'mod', role: 'moderator' };
      mockQuery.mockResolvedValue(dbUser('moderator'));

      await staffMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockNext).toHaveBeenCalled();
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    it('should return 403 for user role', async () => {
      mockReq.user = { userId: 3, username: 'player', role: 'user' };
      mockQuery.mockResolvedValue(dbUser('user'));

      await staffMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'FORBIDDEN' }));
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('should return 403 when req.user is undefined', async () => {
      mockReq.user = undefined;

      await staffMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(mockNext).not.toHaveBeenCalled();
      expect(mockQuery).not.toHaveBeenCalled();
    });

    // (audit B18) — the database, not the token claim, decides.
    it('uses the database role, not the JWT claim: demoted admin is refused', async () => {
      mockReq.user = { userId: 1, username: 'ex-admin', role: 'admin' };
      mockQuery.mockResolvedValue(dbUser('user'));

      await staffMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('uses the database role, not the JWT claim: freshly promoted user is allowed', async () => {
      mockReq.user = { userId: 1, username: 'new-mod', role: 'user' };
      mockQuery.mockResolvedValue(dbUser('moderator'));

      await staffMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockNext).toHaveBeenCalled();
      // Downstream handlers see the live role.
      expect(mockReq.user.role).toBe('moderator');
    });

    it('refuses a deactivated account even if the token says admin', async () => {
      mockReq.user = { userId: 1, username: 'admin', role: 'admin' };
      mockQuery.mockResolvedValue(dbUser('admin', 1));

      await staffMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'DEACTIVATED' }));
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('returns 401 when the user row is gone', async () => {
      mockReq.user = { userId: 404, username: 'ghost', role: 'admin' };
      mockQuery.mockResolvedValue([]);

      await staffMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(401);
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('returns 500 and does not call next() when the lookup fails', async () => {
      mockReq.user = { userId: 1, username: 'admin', role: 'admin' };
      mockQuery.mockRejectedValue(new Error('DB down'));

      await staffMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('looks the role up once per request when chained with adminOnlyMiddleware', async () => {
      mockReq.user = { userId: 1, username: 'admin', role: 'admin' };
      mockQuery.mockResolvedValue(dbUser('admin'));

      await staffMiddleware(mockReq, mockRes as any, mockNext);
      await adminOnlyMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockNext).toHaveBeenCalledTimes(2);
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });
  });

  describe('adminOnlyMiddleware', () => {
    it('should allow admin role and call next()', async () => {
      mockReq.user = { userId: 1, username: 'admin', role: 'admin' };
      mockQuery.mockResolvedValue(dbUser('admin'));

      await adminOnlyMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockNext).toHaveBeenCalled();
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    it('should return 403 for moderator role', async () => {
      mockReq.user = { userId: 2, username: 'mod', role: 'moderator' };
      mockQuery.mockResolvedValue(dbUser('moderator'));

      await adminOnlyMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'FORBIDDEN' }));
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('should return 403 for user role', async () => {
      mockReq.user = { userId: 3, username: 'player', role: 'user' };
      mockQuery.mockResolvedValue(dbUser('user'));

      await adminOnlyMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('refuses a demoted admin whose token still says admin', async () => {
      mockReq.user = { userId: 1, username: 'ex-admin', role: 'admin' };
      mockQuery.mockResolvedValue(dbUser('moderator'));

      await adminOnlyMiddleware(mockReq, mockRes as any, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(mockNext).not.toHaveBeenCalled();
    });
  });
});
