import { describe, it, expect, vi, beforeEach } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (...args: any[]) => any;

const mockQuery = vi.hoisted(() => vi.fn<AnyFn>());
const mockExecute = vi.hoisted(() => vi.fn<AnyFn>());
vi.mock('../../../backend/src/db/connection', () => ({
  query: mockQuery,
  execute: mockExecute,
  // Real predicate: the createUser race test hands it the driver's ER_DUP_ENTRY shape. (audit B13)
  isDuplicateKeyError: (err: unknown) =>
    (err as { code?: unknown } | null)?.code === 'ER_DUP_ENTRY' ||
    (err as { errno?: unknown } | null)?.errno === 1062,
}));

const mockHashPassword = vi.hoisted(() => vi.fn<AnyFn>());
const mockHashEmail = vi.hoisted(() => vi.fn<AnyFn>());
const mockGenerateEmailHint = vi.hoisted(() => vi.fn<AnyFn>());
vi.mock('../../../backend/src/utils/crypto', async () => ({
  hashPassword: mockHashPassword,
  hashEmail: mockHashEmail,
  generateEmailHint: mockGenerateEmailHint,
  // Real implementation on purpose: these tests assert that error logs do NOT contain
  // an address, and a stub returning undefined would pass while leaking. (audit EMAIL-LOG-1)
  scrubEmailError: (
    await vi.importActual<typeof import('../../../backend/src/utils/crypto')>(
      '../../../backend/src/utils/crypto',
    )
  ).scrubEmailError,
}));

vi.mock('../../../backend/src/config', () => ({
  getConfig: () => ({
    EMAIL_PEPPER: 'test-pepper-minimum-32-characters-long',
  }),
}));

const mockGetRoomManager = vi.hoisted(() => vi.fn<AnyFn>());
const mockGetIO = vi.hoisted(() => vi.fn<AnyFn>());
vi.mock('../../../backend/src/game/registry', () => ({
  getRoomManager: mockGetRoomManager,
  getIO: mockGetIO,
}));

const mockHasReplay = vi.hoisted(() => vi.fn<AnyFn>());
const mockGetReplayPlacements = vi.hoisted(() => vi.fn<AnyFn>());
vi.mock('../../../backend/src/services/replay', () => ({
  hasReplay: mockHasReplay,
  getReplayPlacements: mockGetReplayPlacements,
}));

const mockListActiveRooms = vi.hoisted(() => vi.fn<AnyFn>());
vi.mock('../../../backend/src/services/lobby', () => ({
  listActiveRooms: mockListActiveRooms,
}));

const mockUnlockDefaultCosmetics = vi.hoisted(() => vi.fn<AnyFn>().mockResolvedValue(undefined));
vi.mock('../../../backend/src/services/cosmetics', () => ({
  unlockDefaultCosmetics: mockUnlockDefaultCosmetics,
}));

// Ends the access token and the sockets of the account (services/auth.test.ts tests it).
const mockRevokeAccess = vi.hoisted(() => vi.fn<AnyFn>().mockResolvedValue(undefined));
vi.mock('../../../backend/src/services/auth', () => ({ revokeAccess: mockRevokeAccess }));

vi.mock('../../../backend/src/utils/logger', () => ({
  logger: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
  },
}));

import {
  createUser,
  listUsers,
  changeUserRole,
  deactivateUser,
  deleteUser,
  revokeUserSessions,
  resetUserPassword,
  getServerStats,
  getMatchHistory,
  getMatchDetail,
  getAdminActions,
  getActiveRooms,
  sendToast,
  setBanner,
  clearBanner,
  getActiveBanner,
  previewCleanup,
  executeCleanup,
} from '../../../backend/src/services/admin';
import { AppError } from '../../../backend/src/middleware/errorHandler';

describe('admin service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockHashEmail.mockReturnValue('hashed-email');
    mockGenerateEmailHint.mockReturnValue('n***@e***.com');
  });

  // ── createUser ──────────────────────────────────────────────────────

  describe('createUser', () => {
    it('creates a user with default role and returns id + username', async () => {
      mockQuery.mockResolvedValueOnce([]); // no existing user
      mockHashPassword.mockResolvedValueOnce('hashed_pw');
      mockExecute.mockResolvedValueOnce({ insertId: 42 }); // INSERT user
      mockExecute.mockResolvedValueOnce({}); // INSERT user_stats
      mockExecute.mockResolvedValueOnce({}); // INSERT admin_actions

      const result = await createUser(1, 'newuser', 'new@example.com', 'password123');

      expect(result).toEqual({ id: 42, username: 'newuser' });
      expect(mockHashPassword).toHaveBeenCalledWith('password123');
      expect(mockExecute).toHaveBeenCalledTimes(3);
      // Same default cosmetics as self-registration
      expect(mockUnlockDefaultCosmetics).toHaveBeenCalledWith(42);
      // Verify user insert includes default 'user' role
      expect(mockExecute.mock.calls[0][1]).toEqual([
        'newuser',
        'hashed-email',
        'n***@e***.com',
        'hashed_pw',
        'user',
      ]);
    });

    // (audit B13) — the SELECT saw no row, but a concurrent registration won the race to INSERT.
    it('maps a lost race (ER_DUP_ENTRY on the INSERT) to the same 409 as the pre-check', async () => {
      mockQuery.mockResolvedValueOnce([]);
      mockHashPassword.mockResolvedValueOnce('hashed_pw');
      mockExecute.mockRejectedValueOnce(
        Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY', errno: 1062 }),
      );

      await expect(createUser(1, 'newuser', 'new@example.com', 'pw')).rejects.toMatchObject({
        statusCode: 409,
        code: 'CONFLICT',
        message: 'Username or email already taken',
      });
      // No user_stats row and no audit entry for a user that was never created.
      expect(mockExecute).toHaveBeenCalledTimes(1);
    });

    it('creates a user with a specified role', async () => {
      mockQuery.mockResolvedValueOnce([]);
      mockHashPassword.mockResolvedValueOnce('hashed_pw');
      mockExecute.mockResolvedValueOnce({ insertId: 43 });
      mockExecute.mockResolvedValueOnce({});
      mockExecute.mockResolvedValueOnce({});

      const result = await createUser(1, 'moduser', 'mod@example.com', 'pass', 'moderator');

      expect(result).toEqual({ id: 43, username: 'moduser' });
      expect(mockExecute.mock.calls[0][1]).toEqual([
        'moduser',
        'hashed-email',
        'n***@e***.com',
        'hashed_pw',
        'moderator',
      ]);
    });

    it('throws 409 CONFLICT if username or email already exists', async () => {
      mockQuery.mockResolvedValueOnce([{ id: 5 }]);

      try {
        await createUser(1, 'taken', 'taken@example.com', 'pass');
        throw new Error('Expected AppError to be thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(409);
        expect((err as AppError).code).toBe('CONFLICT');
      }
    });

    it('inserts user_stats row for the new user', async () => {
      mockQuery.mockResolvedValueOnce([]);
      mockHashPassword.mockResolvedValueOnce('hashed_pw');
      mockExecute.mockResolvedValueOnce({ insertId: 10 });
      mockExecute.mockResolvedValueOnce({});
      mockExecute.mockResolvedValueOnce({});

      await createUser(1, 'u', 'u@x.com', 'p');

      // Second execute call is user_stats insert
      expect(mockExecute.mock.calls[1][1]).toEqual([10]);
    });

    it('logs an admin audit action for user creation', async () => {
      mockQuery.mockResolvedValueOnce([]);
      mockHashPassword.mockResolvedValueOnce('hashed_pw');
      mockExecute.mockResolvedValueOnce({ insertId: 7 });
      mockExecute.mockResolvedValueOnce({});
      mockExecute.mockResolvedValueOnce({});

      await createUser(99, 'bob', 'bob@x.com', 'p', 'admin');

      // Third execute call is audit log
      expect(mockExecute.mock.calls[2][1]).toEqual([99, 'create_user', 'user', 7, 'bob (admin)']);
    });
  });

  // ── listUsers ───────────────────────────────────────────────────────

  describe('listUsers', () => {
    it('returns paginated user list without search', async () => {
      const userRows = [
        { id: 1, username: 'alice', email_hint: 'a***@x***.com' },
        { id: 2, username: 'bob', email_hint: 'b***@x***.com' },
      ];
      mockQuery.mockResolvedValueOnce(userRows); // user rows
      mockQuery.mockResolvedValueOnce([{ total: 25 }]); // count

      const result = await listUsers(2, 10);

      expect(result).toEqual({ users: userRows, total: 25, page: 2, limit: 10 });
      // Check offset calculation: (2-1)*10 = 10
      expect(mockQuery.mock.calls[0][1]).toEqual([10, 10]);
    });

    it('applies search filter to username with LIKE', async () => {
      mockQuery.mockResolvedValueOnce([]);
      mockQuery.mockResolvedValueOnce([{ total: 0 }]);

      await listUsers(1, 20, 'alice');

      // Non-email search uses username LIKE only
      expect(mockQuery.mock.calls[0][1]).toEqual(['%alice%', 20, 0]);
      expect(mockQuery.mock.calls[1][1]).toEqual(['%alice%']);
    });

    it('uses default page=1 and limit=20', async () => {
      mockQuery.mockResolvedValueOnce([]);
      mockQuery.mockResolvedValueOnce([{ total: 0 }]);

      const result = await listUsers();

      expect(result.page).toBe(1);
      expect(result.limit).toBe(20);
      // offset = (1-1)*20 = 0
      expect(mockQuery.mock.calls[0][1]).toEqual([20, 0]);
    });
  });

  // ── changeUserRole ──────────────────────────────────────────────────

  describe('changeUserRole', () => {
    it('updates role and logs audit action', async () => {
      mockQuery.mockResolvedValueOnce([{ id: 5 }]); // the user exists
      mockExecute.mockResolvedValueOnce({}); // UPDATE users
      mockExecute.mockResolvedValueOnce({}); // INSERT admin_actions

      await changeUserRole(1, 5, 'moderator');

      expect(mockExecute).toHaveBeenCalledTimes(2);
      expect(mockExecute.mock.calls[0][1]).toEqual(['moderator', 5]);
      expect(mockExecute.mock.calls[1][1]).toEqual([1, 'role_change', 'user', 5, 'moderator']);
    });

    it('answers 404 for an unknown user, changing and logging nothing', async () => {
      mockQuery.mockResolvedValueOnce([]);
      await expect(changeUserRole(1, 99, 'moderator')).rejects.toMatchObject({ statusCode: 404 });
      expect(mockExecute).not.toHaveBeenCalled();
      expect(mockRevokeAccess).not.toHaveBeenCalled();
    });

    it('throws 400 SELF_ACTION when admin tries to change own role', async () => {
      try {
        await changeUserRole(3, 3, 'user');
        throw new Error('Expected AppError to be thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(400);
        expect((err as AppError).code).toBe('SELF_ACTION');
      }
      expect(mockExecute).not.toHaveBeenCalled();
    });
  });

  // ── deactivateUser ──────────────────────────────────────────────────

  describe('deactivateUser', () => {
    it('deactivates a user, revokes tokens, and logs audit action', async () => {
      mockQuery.mockResolvedValueOnce([{ id: 5 }]); // the user exists
      mockExecute.mockResolvedValueOnce({}); // UPDATE users
      mockExecute.mockResolvedValueOnce({}); // INSERT admin_actions
      mockExecute.mockResolvedValueOnce({}); // UPDATE refresh_tokens

      await deactivateUser(1, 5, true);

      expect(mockExecute).toHaveBeenCalledTimes(3);
      // Verify deactivation update
      expect(mockExecute.mock.calls[0][1][0]).toBe(true);
      expect(mockExecute.mock.calls[0][1][2]).toBe(5);
      // Verify audit action is 'deactivate'
      expect(mockExecute.mock.calls[1][1][1]).toBe('deactivate');
      // Verify token revocation
      expect(mockExecute.mock.calls[2][1]).toEqual([5]);
      // and the access token's, at once
      expect(mockRevokeAccess).toHaveBeenCalledWith(5);
    });

    it('reactivates a user without revoking tokens', async () => {
      mockQuery.mockResolvedValueOnce([{ id: 5 }]); // the user exists
      mockExecute.mockResolvedValueOnce({}); // UPDATE users
      mockExecute.mockResolvedValueOnce({}); // INSERT admin_actions

      await deactivateUser(1, 5, false);

      expect(mockExecute).toHaveBeenCalledTimes(2);
      // Verify reactivation update passes null for deactivated_at
      expect(mockExecute.mock.calls[0][1][0]).toBe(false);
      expect(mockExecute.mock.calls[0][1][1]).toBeNull();
      // Verify audit action is 'reactivate'
      expect(mockExecute.mock.calls[1][1][1]).toBe('reactivate');
      expect(mockRevokeAccess).not.toHaveBeenCalled();
    });

    it('answers 404 for an unknown user, changing and logging nothing', async () => {
      mockQuery.mockResolvedValueOnce([]);
      await expect(deactivateUser(1, 99, true)).rejects.toMatchObject({ statusCode: 404 });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('throws 400 SELF_ACTION when admin tries to deactivate self', async () => {
      try {
        await deactivateUser(3, 3, true);
        throw new Error('Expected AppError to be thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(400);
        expect((err as AppError).code).toBe('SELF_ACTION');
      }
      expect(mockExecute).not.toHaveBeenCalled();
    });
  });

  // ── deleteUser ──────────────────────────────────────────────────────

  describe('deleteUser', () => {
    it('deletes user, logging audit action before deletion', async () => {
      mockQuery.mockResolvedValueOnce([{ id: 5, username: 'victim' }]); // SELECT user
      mockExecute.mockResolvedValueOnce({}); // INSERT admin_actions
      mockExecute.mockResolvedValueOnce({}); // DELETE FROM users

      await deleteUser(1, 5);

      expect(mockExecute).toHaveBeenCalledTimes(2);
      // Audit log before delete includes username
      expect(mockExecute.mock.calls[0][1]).toEqual([1, 'delete', 'user', 5, 'victim']);
      // Delete call
      expect(mockExecute.mock.calls[1][1]).toEqual([5]);
    });

    it('throws 404 NOT_FOUND if user does not exist', async () => {
      mockQuery.mockResolvedValueOnce([]);

      try {
        await deleteUser(1, 999);
        throw new Error('Expected AppError to be thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(404);
        expect((err as AppError).code).toBe('NOT_FOUND');
      }
    });

    it('throws 400 SELF_ACTION when admin tries to delete self', async () => {
      try {
        await deleteUser(3, 3);
        throw new Error('Expected AppError to be thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(400);
        expect((err as AppError).code).toBe('SELF_ACTION');
      }
      expect(mockQuery).not.toHaveBeenCalled();
    });
  });

  // ── resetUserPassword ───────────────────────────────────────────────

  describe('resetUserPassword', () => {
    it('resets password, revokes tokens, and logs audit action', async () => {
      mockQuery.mockResolvedValueOnce([{ id: 5, username: 'alice' }]);
      mockHashPassword.mockResolvedValueOnce('new_hashed_pw');
      mockExecute.mockResolvedValueOnce({}); // UPDATE password
      mockExecute.mockResolvedValueOnce({}); // UPDATE refresh_tokens
      mockExecute.mockResolvedValueOnce({}); // INSERT admin_actions

      await resetUserPassword(1, 5, 'newpass123');

      expect(mockHashPassword).toHaveBeenCalledWith('newpass123');
      expect(mockExecute).toHaveBeenCalledTimes(3);
      // Password update
      expect(mockExecute.mock.calls[0][1]).toEqual(['new_hashed_pw', 5]);
      // Token revocation
      expect(mockExecute.mock.calls[1][1]).toEqual([5]);
      // Audit log includes username
      expect(mockExecute.mock.calls[2][1]).toEqual([1, 'reset_password', 'user', 5, 'alice']);
      // The access token too, at once: a reset ends the sessions that had the old password
      expect(mockRevokeAccess).toHaveBeenCalledWith(5);
    });

    it('throws 404 NOT_FOUND if user does not exist', async () => {
      mockQuery.mockResolvedValueOnce([]);

      try {
        await resetUserPassword(1, 999, 'newpass');
        throw new Error('Expected AppError to be thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(404);
        expect((err as AppError).code).toBe('NOT_FOUND');
      }
    });
  });

  // ── getServerStats ──────────────────────────────────────────────────

  describe('getServerStats', () => {
    it('returns DB stats combined with active room/player counts', async () => {
      mockQuery.mockResolvedValueOnce([{ totalUsers: 100, activeUsers24h: 15, totalMatches: 500 }]);

      const mockEmit = vi.fn();
      const mockRoomsGet = vi.fn<AnyFn>();
      mockGetIO.mockReturnValue({
        emit: mockEmit,
        sockets: {
          adapter: {
            rooms: { get: mockRoomsGet },
          },
        },
      });

      const room1 = { code: 'ABC123' };
      const room2 = { code: 'DEF456' };
      mockGetRoomManager.mockReturnValue({
        getActiveRoomCount: () => 2,
        getAllRooms: () => [room1, room2],
      });

      // Socket room sizes
      mockRoomsGet.mockReturnValueOnce(new Set(['s1', 's2', 's3'])); // room:ABC123 has 3
      mockRoomsGet.mockReturnValueOnce(new Set(['s4'])); // room:DEF456 has 1

      const stats = await getServerStats();

      expect(stats).toEqual({
        totalUsers: 100,
        activeUsers24h: 15,
        totalMatches: 500,
        activeRooms: 2,
        activePlayers: 4,
      });
    });

    it('returns 0 for rooms/players when registry is not initialized', async () => {
      mockQuery.mockResolvedValueOnce([{ totalUsers: 50, activeUsers24h: 5, totalMatches: 200 }]);

      mockGetRoomManager.mockImplementation(() => {
        throw new Error('RoomManager not initialized');
      });

      const stats = await getServerStats();

      expect(stats).toEqual({
        totalUsers: 50,
        activeUsers24h: 5,
        totalMatches: 200,
        activeRooms: 0,
        activePlayers: 0,
      });
    });

    it('handles rooms with no sockets (undefined from rooms.get)', async () => {
      mockQuery.mockResolvedValueOnce([{ totalUsers: 10, activeUsers24h: 1, totalMatches: 3 }]);

      const mockRoomsGet = vi.fn<AnyFn>();
      mockGetIO.mockReturnValue({
        sockets: {
          adapter: {
            rooms: { get: mockRoomsGet },
          },
        },
      });

      mockGetRoomManager.mockReturnValue({
        getActiveRoomCount: () => 1,
        getAllRooms: () => [{ code: 'EMPTY1' }],
      });

      mockRoomsGet.mockReturnValueOnce(undefined); // no sockets in room

      const stats = await getServerStats();

      expect(stats.activePlayers).toBe(0);
      expect(stats.activeRooms).toBe(1);
    });
  });

  // ── getMatchHistory ─────────────────────────────────────────────────

  describe('getMatchHistory', () => {
    it('returns paginated match list', async () => {
      const matchRows = [
        {
          id: 1,
          room_code: 'ABC',
          game_mode: 'ffa',
          status: 'finished',
          duration: 120,
          started_at: new Date(),
          finished_at: new Date(),
          winner_username: 'alice',
          player_count: 4,
        },
      ];
      mockQuery.mockResolvedValueOnce(matchRows); // matches
      mockQuery.mockResolvedValueOnce([{ total: 50 }]); // count

      const result = await getMatchHistory(3, 10);

      expect(result).toEqual({ matches: matchRows, total: 50, page: 3, limit: 10 });
      // offset = (3-1)*10 = 20
      expect(mockQuery.mock.calls[0][1]).toEqual([10, 20]);
    });

    it('uses default page=1 and limit=20', async () => {
      mockQuery.mockResolvedValueOnce([]);
      mockQuery.mockResolvedValueOnce([{ total: 0 }]);

      const result = await getMatchHistory();

      expect(result.page).toBe(1);
      expect(result.limit).toBe(20);
    });
  });

  // ── getMatchDetail ──────────────────────────────────────────────────

  describe('getMatchDetail', () => {
    const baseMatch = {
      id: 10,
      room_code: 'XYZ',
      game_mode: 'ffa',
      map_seed: 42,
      map_width: 13,
      map_height: 11,
      max_players: 4,
      status: 'finished',
      duration: 180,
      winner_id: 1,
      started_at: new Date('2025-06-01'),
      finished_at: new Date('2025-06-01'),
    };

    const playerRows = [
      {
        user_id: 1,
        username: 'alice',
        team: null,
        placement: 1,
        kills: 5,
        deaths: 0,
        bombs_placed: 20,
        powerups_collected: 8,
        survived_seconds: 180,
      },
      {
        user_id: 2,
        username: 'bob',
        team: null,
        placement: 2,
        kills: 2,
        deaths: 1,
        bombs_placed: 10,
        powerups_collected: 3,
        survived_seconds: 120,
      },
    ];

    it('returns match detail without replay', async () => {
      mockQuery.mockResolvedValueOnce([baseMatch]); // match
      mockQuery.mockResolvedValueOnce(playerRows); // players
      mockHasReplay.mockReturnValue(false);

      const result = await getMatchDetail(10);

      expect(result.id).toBe(10);
      expect(result.roomCode).toBe('XYZ');
      expect(result.gameMode).toBe('ffa');
      expect(result.hasReplay).toBe(false);
      expect(result.allPlayers).toBeNull();
      expect(result.players).toHaveLength(2);
      expect(result.players[0]).toEqual({
        userId: 1,
        username: 'alice',
        team: null,
        placement: 1,
        kills: 5,
        deaths: 0,
        bombsPlaced: 20,
        powerupsCollected: 8,
        survivedSeconds: 180,
      });
      expect(mockGetReplayPlacements).not.toHaveBeenCalled();
    });

    it('returns match detail with replay placements', async () => {
      mockQuery.mockResolvedValueOnce([baseMatch]);
      mockQuery.mockResolvedValueOnce(playerRows);
      mockHasReplay.mockReturnValue(true);
      const replayPlacements = [
        { userId: 1, username: 'alice', placement: 1, kills: 5 },
        { userId: -1, username: 'Bot1', placement: 3, kills: 1 },
      ];
      mockGetReplayPlacements.mockResolvedValueOnce(replayPlacements);

      const result = await getMatchDetail(10);

      expect(result.hasReplay).toBe(true);
      expect(result.allPlayers).toEqual(replayPlacements);
      expect(mockGetReplayPlacements).toHaveBeenCalledWith(10);
    });

    it('throws 404 NOT_FOUND if match does not exist', async () => {
      mockQuery.mockResolvedValueOnce([]);

      try {
        await getMatchDetail(999);
        throw new Error('Expected AppError to be thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(404);
        expect((err as AppError).code).toBe('NOT_FOUND');
      }
    });

    it('maps player rows to camelCase fields', async () => {
      mockQuery.mockResolvedValueOnce([baseMatch]);
      mockQuery.mockResolvedValueOnce([playerRows[1]]);
      mockHasReplay.mockReturnValue(false);

      const result = await getMatchDetail(10);

      expect(result.players[0].bombsPlaced).toBe(10);
      expect(result.players[0].powerupsCollected).toBe(3);
      expect(result.players[0].survivedSeconds).toBe(120);
    });
  });

  // ── getAdminActions ─────────────────────────────────────────────────

  describe('getAdminActions', () => {
    it('returns paginated admin actions without filter', async () => {
      const actionRows = [
        {
          id: 1,
          admin_id: 1,
          admin_username: 'admin',
          action: 'create_user',
          target_type: 'user',
          target_id: 5,
          details: 'newuser (user)',
          created_at: new Date(),
        },
      ];
      mockQuery.mockResolvedValueOnce(actionRows);
      mockQuery.mockResolvedValueOnce([{ total: 30 }]);

      const result = await getAdminActions(1, 20);

      expect(result).toEqual({ actions: actionRows, total: 30, page: 1, limit: 20 });
    });

    it('filters by action type when provided', async () => {
      mockQuery.mockResolvedValueOnce([]);
      mockQuery.mockResolvedValueOnce([{ total: 0 }]);

      await getAdminActions(1, 20, 'role_change');

      // Action query should include WHERE clause param
      expect(mockQuery.mock.calls[0][1]).toEqual(['role_change', 20, 0]);
      // Count query should also filter
      expect(mockQuery.mock.calls[1][1]).toEqual(['role_change']);
    });

    it('calculates correct offset for pagination', async () => {
      mockQuery.mockResolvedValueOnce([]);
      mockQuery.mockResolvedValueOnce([{ total: 0 }]);

      await getAdminActions(5, 10);

      // offset = (5-1)*10 = 40
      expect(mockQuery.mock.calls[0][1]).toEqual([10, 40]);
    });
  });

  // ── getActiveRooms ──────────────────────────────────────────────────

  describe('getActiveRooms', () => {
    it('maps each room and lists its players by id and name only', async () => {
      const alice = {
        id: 7,
        username: 'alice',
        role: 'user',
        language: 'en',
        emailVerified: true,
        twoFactorEnabled: false,
      };
      mockListActiveRooms.mockResolvedValueOnce([
        {
          code: 'ABC123',
          name: 'Fun Room',
          host: alice,
          players: [
            { user: alice, ready: false, team: null },
            { user: { ...alice, id: 9, username: 'bob' }, ready: true, team: 1 },
          ],
          config: { maxPlayers: 4, gameMode: 'ffa' },
          status: 'waiting',
          createdAt: new Date(),
        },
      ]);

      const result = await getActiveRooms();

      expect(result).toEqual([
        {
          code: 'ABC123',
          name: 'Fun Room',
          host: 'alice',
          playerCount: 2,
          maxPlayers: 4,
          gameMode: 'ffa',
          status: 'waiting',
          players: [
            { id: 7, username: 'alice' },
            { id: 9, username: 'bob' },
          ],
        },
      ]);
    });

    it('returns empty array when lobby service throws', async () => {
      mockListActiveRooms.mockRejectedValueOnce(new Error('Redis connection failed'));

      const result = await getActiveRooms();

      expect(result).toEqual([]);
    });

    it('returns empty array when no rooms exist', async () => {
      mockListActiveRooms.mockResolvedValueOnce([]);

      const result = await getActiveRooms();

      expect(result).toEqual([]);
    });
  });

  // ── sendToast ───────────────────────────────────────────────────────

  describe('sendToast', () => {
    it('emits toast event and logs audit action', async () => {
      const mockEmit = vi.fn();
      mockGetIO.mockReturnValue({ emit: mockEmit });
      mockExecute.mockResolvedValueOnce({});

      await sendToast(1, 'Server maintenance in 10 minutes');

      expect(mockEmit).toHaveBeenCalledWith('admin:toast', {
        message: 'Server maintenance in 10 minutes',
      });
      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(mockExecute.mock.calls[0][1]).toEqual([
        1,
        'toast',
        'broadcast',
        0,
        'Server maintenance in 10 minutes',
      ]);
    });

    it('throws 500 when IO is not available', async () => {
      mockGetIO.mockImplementation(() => {
        throw new Error('Socket.io server not initialized');
      });

      try {
        await sendToast(1, 'test');
        throw new Error('Expected AppError to be thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(500);
      }
      expect(mockExecute).not.toHaveBeenCalled();
    });
  });

  // ── setBanner ───────────────────────────────────────────────────────

  describe('setBanner', () => {
    it('deactivates existing banners, inserts new, emits, and logs', async () => {
      mockExecute.mockResolvedValueOnce({}); // UPDATE deactivate existing
      mockExecute.mockResolvedValueOnce({}); // INSERT new banner
      const mockEmit = vi.fn();
      mockGetIO.mockReturnValue({ emit: mockEmit });
      mockExecute.mockResolvedValueOnce({}); // INSERT admin_actions

      await setBanner(1, 'Scheduled downtime tonight');

      expect(mockExecute).toHaveBeenCalledTimes(3);
      // First call: deactivate existing banners
      expect(mockExecute.mock.calls[0][0]).toContain('UPDATE announcements SET is_active = FALSE');
      // Second call: insert new banner
      expect(mockExecute.mock.calls[1][1]).toEqual([1, 'Scheduled downtime tonight']);
      // Socket emit
      expect(mockEmit).toHaveBeenCalledWith('admin:banner', {
        message: 'Scheduled downtime tonight',
      });
      // Audit log
      expect(mockExecute.mock.calls[2][1]).toEqual([
        1,
        'set_banner',
        'broadcast',
        0,
        'Scheduled downtime tonight',
      ]);
    });

    it('still saves banner and logs even if IO is not available', async () => {
      mockExecute.mockResolvedValueOnce({}); // UPDATE deactivate
      mockExecute.mockResolvedValueOnce({}); // INSERT banner
      mockGetIO.mockImplementation(() => {
        throw new Error('Socket.io server not initialized');
      });
      mockExecute.mockResolvedValueOnce({}); // INSERT admin_actions

      await setBanner(1, 'test banner');

      // Should still have 3 execute calls (deactivate, insert, audit)
      expect(mockExecute).toHaveBeenCalledTimes(3);
    });
  });

  // ── clearBanner ─────────────────────────────────────────────────────

  describe('clearBanner', () => {
    it('deactivates banners, emits null message, and logs', async () => {
      mockExecute.mockResolvedValueOnce({}); // UPDATE deactivate
      const mockEmit = vi.fn();
      mockGetIO.mockReturnValue({ emit: mockEmit });
      mockExecute.mockResolvedValueOnce({}); // INSERT admin_actions

      await clearBanner(1);

      expect(mockExecute).toHaveBeenCalledTimes(2);
      // Deactivate existing banners
      expect(mockExecute.mock.calls[0][0]).toContain('UPDATE announcements SET is_active = FALSE');
      // Socket emit with null message
      expect(mockEmit).toHaveBeenCalledWith('admin:banner', { message: null });
      // Audit log
      expect(mockExecute.mock.calls[1][1]).toEqual([1, 'clear_banner', 'broadcast', 0, null]);
    });

    it('still logs audit action even if IO is not available', async () => {
      mockExecute.mockResolvedValueOnce({}); // UPDATE deactivate
      mockGetIO.mockImplementation(() => {
        throw new Error('Socket.io server not initialized');
      });
      mockExecute.mockResolvedValueOnce({}); // INSERT admin_actions

      await clearBanner(1);

      expect(mockExecute).toHaveBeenCalledTimes(2);
      expect(mockExecute.mock.calls[1][1]).toEqual([1, 'clear_banner', 'broadcast', 0, null]);
    });
  });

  // ── getActiveBanner ─────────────────────────────────────────────────

  describe('getActiveBanner', () => {
    it('returns active banner when one exists', async () => {
      const bannerRow = {
        id: 5,
        message: 'Welcome!',
        admin_username: 'admin',
        created_at: new Date('2025-06-01'),
      };
      mockQuery.mockResolvedValueOnce([bannerRow]);

      const result = await getActiveBanner();

      expect(result).toEqual(bannerRow);
    });

    it('returns null when no active banner exists', async () => {
      mockQuery.mockResolvedValueOnce([]);

      const result = await getActiveBanner();

      expect(result).toBeNull();
    });
  });

  // ── previewCleanup ────────────────────────────────────────────────

  describe('previewCleanup', () => {
    it('returns count of unverified users older than N days', async () => {
      mockQuery.mockResolvedValueOnce([{ total: 12 }]);

      const result = await previewCleanup('unverified', 30);

      expect(result).toEqual({ count: 12 });
      const sql = mockQuery.mock.calls[0][0] as string;
      expect(sql).toContain('email_verified = FALSE');
      expect(sql).toContain('INTERVAL ? DAY');
      expect(mockQuery.mock.calls[0][1]).toContain(30);
    });

    it('returns count of inactive users older than N days', async () => {
      mockQuery.mockResolvedValueOnce([{ total: 5 }]);

      const result = await previewCleanup('inactive', 90);

      expect(result).toEqual({ count: 5 });
      const sql = mockQuery.mock.calls[0][0] as string;
      expect(sql).toContain('last_login');
      // days param appears twice (for last_login and created_at fallback)
      expect(mockQuery.mock.calls[0][1]).toEqual([90, 90]);
    });

    it('returns count of deactivated users without days param', async () => {
      mockQuery.mockResolvedValueOnce([{ total: 3 }]);

      const result = await previewCleanup('deactivated');

      expect(result).toEqual({ count: 3 });
      const sql = mockQuery.mock.calls[0][0] as string;
      expect(sql).toContain('is_deactivated = TRUE');
    });

    it('returns zero count when no users match', async () => {
      mockQuery.mockResolvedValueOnce([{ total: 0 }]);

      const result = await previewCleanup('unverified', 1);

      expect(result).toEqual({ count: 0 });
    });

    it('always filters to role = user only', async () => {
      mockQuery.mockResolvedValueOnce([{ total: 0 }]);

      await previewCleanup('deactivated');

      const sql = mockQuery.mock.calls[0][0] as string;
      expect(sql).toContain("role = 'user'");
    });
  });

  // ── executeCleanup ────────────────────────────────────────────────

  describe('executeCleanup', () => {
    it('deletes matching users and returns count', async () => {
      mockQuery.mockResolvedValueOnce([{ id: 10 }, { id: 11 }, { id: 12 }]); // SELECT ids
      mockExecute.mockResolvedValueOnce({}); // INSERT audit log
      mockGetIO.mockReturnValue({
        in: vi.fn().mockReturnValue({ disconnectSockets: vi.fn() }),
      });
      mockExecute.mockResolvedValueOnce({}); // DELETE

      const result = await executeCleanup(1, 'unverified', 30);

      expect(result).toEqual({ deleted: 3 });
      // Audit log records bulk_delete
      expect(mockExecute.mock.calls[0][1][1]).toBe('bulk_delete');
      expect(mockExecute.mock.calls[0][1][3]).toBe(0); // target_id = 0 for bulk
      // Delete uses IN clause with user ids
      const deleteSql = mockExecute.mock.calls[1][0] as string;
      expect(deleteSql).toContain('DELETE FROM users WHERE id IN');
      expect(mockExecute.mock.calls[1][1]).toEqual([10, 11, 12]);
    });

    it('returns deleted: 0 when no users match', async () => {
      mockQuery.mockResolvedValueOnce([]); // no matching users

      const result = await executeCleanup(1, 'inactive', 365);

      expect(result).toEqual({ deleted: 0 });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('disconnects sockets before deleting users', async () => {
      const mockDisconnect = vi.fn();
      const mockIn = vi.fn().mockReturnValue({ disconnectSockets: mockDisconnect });
      mockQuery.mockResolvedValueOnce([{ id: 20 }, { id: 21 }]);
      mockExecute.mockResolvedValueOnce({}); // audit log
      mockGetIO.mockReturnValue({ in: mockIn });
      mockExecute.mockResolvedValueOnce({}); // DELETE

      await executeCleanup(1, 'deactivated');

      expect(mockIn).toHaveBeenCalledWith('user:20');
      expect(mockIn).toHaveBeenCalledWith('user:21');
      expect(mockDisconnect).toHaveBeenCalledTimes(2);
      expect(mockDisconnect).toHaveBeenCalledWith(true);
    });

    it('proceeds with deletion even if socket server is unavailable', async () => {
      mockQuery.mockResolvedValueOnce([{ id: 30 }]);
      mockExecute.mockResolvedValueOnce({}); // audit log
      mockGetIO.mockImplementation(() => {
        throw new Error('Socket.io not initialized');
      });
      mockExecute.mockResolvedValueOnce({}); // DELETE

      const result = await executeCleanup(1, 'unverified', 7);

      expect(result).toEqual({ deleted: 1 });
      // Should still have audit log + DELETE calls
      expect(mockExecute).toHaveBeenCalledTimes(2);
    });

    it('excludes the admin performing the cleanup from deletion', async () => {
      mockQuery.mockResolvedValueOnce([{ id: 50 }]);
      mockExecute.mockResolvedValueOnce({});
      mockGetIO.mockReturnValue({
        in: vi.fn().mockReturnValue({ disconnectSockets: vi.fn() }),
      });
      mockExecute.mockResolvedValueOnce({});

      await executeCleanup(99, 'inactive', 60);

      // The SELECT query should include admin exclusion
      const selectSql = mockQuery.mock.calls[0][0] as string;
      expect(selectSql).toContain('id != ?');
      expect(mockQuery.mock.calls[0][1]).toContain(99);
    });

    it('logs audit action with cleanup details before deletion', async () => {
      mockQuery.mockResolvedValueOnce([{ id: 40 }, { id: 41 }]);
      mockExecute.mockResolvedValueOnce({}); // audit log
      mockGetIO.mockReturnValue({
        in: vi.fn().mockReturnValue({ disconnectSockets: vi.fn() }),
      });
      mockExecute.mockResolvedValueOnce({}); // DELETE

      await executeCleanup(5, 'unverified', 14);

      const auditParams = mockExecute.mock.calls[0][1];
      expect(auditParams[0]).toBe(5); // adminId
      expect(auditParams[1]).toBe('bulk_delete');
      expect(auditParams[2]).toBe('user');
      expect(auditParams[3]).toBe(0); // target_id = 0 for bulk
      const details = JSON.parse(auditParams[4]);
      expect(details).toEqual({ type: 'unverified', days: 14, count: 2 });
    });

    it('stores null days in audit log for deactivated cleanup', async () => {
      mockQuery.mockResolvedValueOnce([{ id: 60 }]);
      mockExecute.mockResolvedValueOnce({});
      mockGetIO.mockReturnValue({
        in: vi.fn().mockReturnValue({ disconnectSockets: vi.fn() }),
      });
      mockExecute.mockResolvedValueOnce({});

      await executeCleanup(1, 'deactivated');

      const details = JSON.parse(mockExecute.mock.calls[0][1][4]);
      expect(details.days).toBeNull();
    });
  });

  // ── live sockets follow account changes ─────────────────────────────

  describe('socket disconnects and missing users', () => {
    function ioSpy() {
      const disconnectSockets = vi.fn();
      const fetchSockets = vi.fn().mockResolvedValue([]);
      const inRoom = vi.fn().mockReturnValue({ disconnectSockets, fetchSockets });
      mockGetIO.mockImplementation(() => ({ in: inRoom }));
      return { inRoom, disconnectSockets };
    }

    it('a role change ends the access token and the sockets so they come back with the new role', async () => {
      mockQuery.mockResolvedValueOnce([{ id: 5 }]);
      mockExecute.mockResolvedValue({});

      await changeUserRole(1, 5, 'user');

      expect(mockRevokeAccess).toHaveBeenCalledWith(5);
      // After the UPDATE: a token or socket renewed before it would read the old role
      expect(mockRevokeAccess.mock.invocationCallOrder[0]).toBeGreaterThan(
        mockExecute.mock.invocationCallOrder[0],
      );
    });

    it('deleting a user ends their access token and sockets before the row goes', async () => {
      mockQuery.mockResolvedValueOnce([{ id: 5, username: 'victim' }]);
      mockExecute.mockResolvedValue({});

      await deleteUser(1, 5);

      expect(mockRevokeAccess).toHaveBeenCalledWith(5);
      const deleteCall = mockExecute.mock.calls.findIndex((c) =>
        String(c[0]).startsWith('DELETE FROM users'),
      );
      expect(mockRevokeAccess.mock.invocationCallOrder[0]).toBeLessThan(
        mockExecute.mock.invocationCallOrder[deleteCall],
      );
    });

    it('revoking the sessions of an unknown user answers 404 and logs nothing', async () => {
      ioSpy();
      mockQuery.mockResolvedValueOnce([]);

      await expect(revokeUserSessions(1, 99)).rejects.toMatchObject({ statusCode: 404 });
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it("keeps a deleted admin's entries in the log list (LEFT JOIN, like the count)", async () => {
      mockQuery.mockResolvedValueOnce([]);
      mockQuery.mockResolvedValueOnce([{ total: 0 }]);

      await getAdminActions(1, 20);

      expect(mockQuery.mock.calls[0][0]).toMatch(/LEFT JOIN users u ON u\.id = a\.admin_id/);
      expect(mockQuery.mock.calls[1][0]).not.toMatch(/JOIN/);
    });

    it('still shows a banner whose author was deleted', async () => {
      mockQuery.mockResolvedValueOnce([]);
      await getActiveBanner();
      expect(mockQuery.mock.calls[0][0]).toMatch(/LEFT JOIN users u ON u\.id = a\.admin_id/);
    });
  });
});
