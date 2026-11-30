import { describe, it, expect, vi, beforeEach } from 'vitest';

type AnyFn = (...args: any[]) => any;

const mockGetFriends = vi.hoisted(() => vi.fn<AnyFn>());
const mockGetPendingRequests = vi.hoisted(() => vi.fn<AnyFn>());
const mockSendFriendRequest = vi.hoisted(() => vi.fn<AnyFn>());
const mockAcceptFriendRequest = vi.hoisted(() => vi.fn<AnyFn>());
const mockDeclineFriendRequest = vi.hoisted(() => vi.fn<AnyFn>());
const mockCancelFriendRequest = vi.hoisted(() => vi.fn<AnyFn>());
const mockRemoveFriend = vi.hoisted(() => vi.fn<AnyFn>());
const mockBlockUser = vi.hoisted(() => vi.fn<AnyFn>());
const mockUnblockUser = vi.hoisted(() => vi.fn<AnyFn>());
const mockGetFriendIds = vi.hoisted(() => vi.fn<AnyFn>());
vi.mock('../../../backend/src/services/friends', () => ({
  getFriends: mockGetFriends,
  getPendingRequests: mockGetPendingRequests,
  sendFriendRequest: mockSendFriendRequest,
  acceptFriendRequest: mockAcceptFriendRequest,
  declineFriendRequest: mockDeclineFriendRequest,
  cancelFriendRequest: mockCancelFriendRequest,
  removeFriend: mockRemoveFriend,
  blockUser: mockBlockUser,
  unblockUser: mockUnblockUser,
  getFriendIds: mockGetFriendIds,
}));
const mockGetPresence = vi.hoisted(() => vi.fn<AnyFn>());
vi.mock('../../../backend/src/services/presence', () => ({
  getPresence: mockGetPresence,
}));
vi.mock('../../../backend/src/utils/socketRateLimit', () => ({
  createSocketRateLimiter: () => ({
    isAllowed: vi.fn().mockReturnValue(true),
    remove: vi.fn(),
  }),
}));
vi.mock('../../../backend/src/utils/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import {
  setupFriendHandlers,
  notifyFriendsOnline,
  notifyFriendsOffline,
  cleanupFriendLimiters,
} from '../../../backend/src/handlers/friendHandlers';
import { AppError } from '../../../backend/src/middleware/errorHandler';

function createMockSocket(overrides: Record<string, any> = {}) {
  const handlers: Record<string, Function> = {};
  const socket: any = {
    id: 'socket-1',
    data: {
      userId: 1,
      username: 'alice',
      role: 'user',
      activePartyId: undefined,
      activeRoomCode: undefined,
      ...overrides,
    },
    on: vi.fn((event: string, handler: Function) => {
      handlers[event] = handler;
    }),
    join: vi.fn(),
    leave: vi.fn(),
    _handlers: handlers,
  };
  return socket;
}

function createMockIO() {
  const emitFn = vi.fn<AnyFn>();
  const io: any = {
    emit: vi.fn<AnyFn>(),
    to: vi.fn<AnyFn>().mockReturnValue({ emit: emitFn }),
    in: vi.fn<AnyFn>().mockReturnValue({ fetchSockets: vi.fn<AnyFn>().mockResolvedValue([]) }),
    _toEmit: emitFn,
  };
  return io;
}

describe('friendHandlers', () => {
  let socket: ReturnType<typeof createMockSocket>;
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    socket = createMockSocket();
    io = createMockIO();
    setupFriendHandlers(socket, io);
  });

  describe('friend:list', () => {
    it('returns friends, incoming, and outgoing on success', async () => {
      const friends = [{ userId: 2, username: 'bob' }];
      const pending = {
        incoming: [{ fromUserId: 3, fromUsername: 'charlie' }],
        outgoing: [{ toUserId: 4, toUsername: 'dave' }],
      };
      mockGetFriends.mockResolvedValue(friends);
      mockGetPendingRequests.mockResolvedValue(pending);
      const callback = vi.fn();

      const handler = socket._handlers['friend:list'];
      await handler(callback);

      expect(mockGetFriends).toHaveBeenCalledWith(1);
      expect(mockGetPendingRequests).toHaveBeenCalledWith(1);
      expect(callback).toHaveBeenCalledWith({
        success: true,
        friends,
        incoming: pending.incoming,
        outgoing: pending.outgoing,
      });
    });

    it('masks an internal failure instead of forwarding it', async () => {
      // clientError is an allow-list now: only an AppError reaches the client. A bare Error is by
      // construction an internal failure — previously its message went straight to the socket,
      // which leaked ioredis Lua SHAs and 'Database pool not initialized'.
      // (audit CLIENT-ERROR-ALLOWLIST-1)
      mockGetFriends.mockRejectedValue(new Error('DB error'));
      const callback = vi.fn();

      const handler = socket._handlers['friend:list'];
      await handler(callback);

      expect(callback).toHaveBeenCalledWith({
        success: false,
        error: 'An unexpected error occurred',
      });
    });
  });

  describe('friend:request', () => {
    it('sends request and emits requestReceived to target', async () => {
      mockSendFriendRequest.mockResolvedValue({ targetUserId: 42, accepted: false });
      const callback = vi.fn();

      const handler = socket._handlers['friend:request'];
      await handler({ username: 'bob' }, callback);

      expect(mockSendFriendRequest).toHaveBeenCalledWith(1, 'bob');
      expect(io.to).toHaveBeenCalledWith('user:42');
      expect(io._toEmit).toHaveBeenCalledWith(
        'friend:requestReceived',
        expect.objectContaining({
          id: 1,
          fromUserId: 1,
          fromUsername: 'alice',
        }),
      );
      expect(callback).toHaveBeenCalledWith({ success: true });
    });

    it('a request that crossed theirs announces the friendship, not a request (K9)', async () => {
      mockSendFriendRequest.mockResolvedValue({ targetUserId: 42, accepted: true });
      mockGetFriends.mockResolvedValue([]);
      mockGetPendingRequests.mockResolvedValue({ incoming: [], outgoing: [] });
      const callback = vi.fn();

      await socket._handlers['friend:request']({ username: 'bob' }, callback);

      const events = io._toEmit.mock.calls.map((c: unknown[]) => c[0]);
      expect(events).not.toContain('friend:requestReceived');
      expect(events).toContain('friend:update');
      const targets = io.to.mock.calls.map((c: unknown[]) => c[0]);
      expect(targets).toEqual(expect.arrayContaining(['user:1', 'user:42']));
      expect(callback).toHaveBeenCalledWith({ success: true });
    });

    it('rejects empty username', async () => {
      const callback = vi.fn();

      const handler = socket._handlers['friend:request'];
      await handler({ username: '' }, callback);

      expect(callback).toHaveBeenCalledWith({
        success: false,
        error: 'Username required',
      });
      expect(mockSendFriendRequest).not.toHaveBeenCalled();
    });

    it('forwards a validation message the service wrote for the user', async () => {
      // The other half of the allow-list: friends.ts throws AppError for every message meant to be
      // read, so those still reach the client unchanged. (audit CLIENT-ERROR-ALLOWLIST-1)
      mockSendFriendRequest.mockRejectedValue(
        new AppError('User not found', 404, 'USER_NOT_FOUND'),
      );
      const callback = vi.fn();

      const handler = socket._handlers['friend:request'];
      await handler({ username: 'ghost' }, callback);

      expect(callback).toHaveBeenCalledWith({
        success: false,
        error: 'User not found',
      });
    });
  });

  describe('friend:accept', () => {
    it('accepts, sends friend:update to both users', async () => {
      mockAcceptFriendRequest.mockResolvedValue(undefined);
      mockGetFriends.mockResolvedValue([]);
      mockGetPendingRequests.mockResolvedValue({ incoming: [], outgoing: [] });
      mockGetPresence.mockResolvedValue({ status: 'lobby' });
      const callback = vi.fn();

      const handler = socket._handlers['friend:accept'];
      await handler({ fromUserId: 5 }, callback);

      expect(mockAcceptFriendRequest).toHaveBeenCalledWith(1, 5);
      // friend:update emitted to both users (userId=1 and fromUserId=5)
      const toArgs = io.to.mock.calls.map((call: any[]) => call[0]);
      expect(toArgs).toContain('user:1');
      expect(toArgs).toContain('user:5');
      expect(callback).toHaveBeenCalledWith({ success: true });
    });

    it('emits friend:online if presence exists', async () => {
      mockAcceptFriendRequest.mockResolvedValue(undefined);
      mockGetFriends.mockResolvedValue([]);
      mockGetPendingRequests.mockResolvedValue({ incoming: [], outgoing: [] });
      mockGetPresence.mockResolvedValue({ status: 'in_game' });
      const callback = vi.fn();

      const handler = socket._handlers['friend:accept'];
      await handler({ fromUserId: 5 }, callback);

      // The friend:online emit goes to user:5 (the requester)
      const emitCalls = io._toEmit.mock.calls;
      const onlineEmit = emitCalls.find((call: any[]) => call[0] === 'friend:online');
      expect(onlineEmit).toBeDefined();
      expect(onlineEmit![1]).toEqual({ userId: 1, activity: 'in_game' });
    });

    it('skips friend:online if presence is null', async () => {
      mockAcceptFriendRequest.mockResolvedValue(undefined);
      mockGetFriends.mockResolvedValue([]);
      mockGetPendingRequests.mockResolvedValue({ incoming: [], outgoing: [] });
      mockGetPresence.mockResolvedValue(null);
      const callback = vi.fn();

      const handler = socket._handlers['friend:accept'];
      await handler({ fromUserId: 5 }, callback);

      const emitCalls = io._toEmit.mock.calls;
      const onlineEmit = emitCalls.find((call: any[]) => call[0] === 'friend:online');
      expect(onlineEmit).toBeUndefined();
    });
  });

  describe('friend:decline', () => {
    it('calls declineFriendRequest and returns success', async () => {
      mockDeclineFriendRequest.mockResolvedValue(undefined);
      const callback = vi.fn();

      const handler = socket._handlers['friend:decline'];
      await handler({ fromUserId: 7 }, callback);

      expect(mockDeclineFriendRequest).toHaveBeenCalledWith(1, 7);
      expect(callback).toHaveBeenCalledWith({ success: true });
    });
  });

  describe('friend:cancel', () => {
    it('calls cancelFriendRequest and returns success', async () => {
      mockCancelFriendRequest.mockResolvedValue(undefined);
      const callback = vi.fn();

      const handler = socket._handlers['friend:cancel'];
      await handler({ toUserId: 8 }, callback);

      expect(mockCancelFriendRequest).toHaveBeenCalledWith(1, 8);
      expect(callback).toHaveBeenCalledWith({ success: true });
    });
  });

  describe('friend:remove', () => {
    it('removes and emits friend:removed to the other user', async () => {
      mockRemoveFriend.mockResolvedValue(true);
      const callback = vi.fn();

      const handler = socket._handlers['friend:remove'];
      await handler({ friendId: 9 }, callback);

      expect(mockRemoveFriend).toHaveBeenCalledWith(1, 9);
      expect(io.to).toHaveBeenCalledWith('user:9');
      expect(io._toEmit).toHaveBeenCalledWith('friend:removed', { userId: 1 });
      expect(callback).toHaveBeenCalledWith({ success: true });
    });

    it('tells nobody when there was no friendship to remove', async () => {
      mockRemoveFriend.mockResolvedValue(false);
      const callback = vi.fn();

      await socket._handlers['friend:remove']({ friendId: 9 }, callback);

      expect(io._toEmit).not.toHaveBeenCalledWith('friend:removed', expect.anything());
      expect(callback).toHaveBeenCalledWith({ success: true });
    });
  });

  describe('friend:block', () => {
    it('blocks and emits friend:removed to the blocked user', async () => {
      mockBlockUser.mockResolvedValue(true);
      const callback = vi.fn();

      const handler = socket._handlers['friend:block'];
      await handler({ userId: 10 }, callback);

      expect(mockBlockUser).toHaveBeenCalledWith(1, 10);
      expect(io.to).toHaveBeenCalledWith('user:10');
      expect(io._toEmit).toHaveBeenCalledWith('friend:removed', { userId: 1 });
      expect(callback).toHaveBeenCalledWith({ success: true });
    });
  });

  describe('friend:unblock', () => {
    it('calls unblockUser and returns success', async () => {
      mockUnblockUser.mockResolvedValue(undefined);
      const callback = vi.fn();

      const handler = socket._handlers['friend:unblock'];
      await handler({ userId: 11 }, callback);

      expect(mockUnblockUser).toHaveBeenCalledWith(1, 11);
      expect(callback).toHaveBeenCalledWith({ success: true });
    });
  });

  describe('notifyFriendsOnline', () => {
    it('emits friend:online to all friend rooms', async () => {
      mockGetFriendIds.mockResolvedValue([2, 3, 4]);

      await notifyFriendsOnline(io, 1, 'in_lobby');

      expect(mockGetFriendIds).toHaveBeenCalledWith(1);
      // One broadcast to all three rooms at once, not one per friend. (audit E11)
      expect(io.to).toHaveBeenCalledTimes(1);
      expect(io.to).toHaveBeenCalledWith(['user:2', 'user:3', 'user:4']);
      expect(io._toEmit).toHaveBeenCalledTimes(1);
      expect(io._toEmit).toHaveBeenCalledWith('friend:online', {
        userId: 1,
        activity: 'in_lobby',
      });
    });

    it('emits nothing when the user has no friends', async () => {
      mockGetFriendIds.mockResolvedValue([]);

      await notifyFriendsOnline(io, 1, 'in_lobby');

      expect(io.to).not.toHaveBeenCalled();
    });

    it('handles error gracefully without throwing', async () => {
      mockGetFriendIds.mockRejectedValue(new Error('Redis down'));

      await expect(notifyFriendsOnline(io, 1, 'in_lobby')).resolves.toBeUndefined();
    });
  });

  describe('notifyFriendsOffline', () => {
    it('emits friend:offline to all friend rooms', async () => {
      mockGetFriendIds.mockResolvedValue([2, 3]);

      await notifyFriendsOffline(io, 1);

      expect(mockGetFriendIds).toHaveBeenCalledWith(1);
      expect(io.to).toHaveBeenCalledTimes(1);
      expect(io.to).toHaveBeenCalledWith(['user:2', 'user:3']); // audit E11
      expect(io._toEmit).toHaveBeenCalledTimes(1);
      expect(io._toEmit).toHaveBeenCalledWith('friend:offline', { userId: 1 });
    });

    it('handles error gracefully without throwing', async () => {
      mockGetFriendIds.mockRejectedValue(new Error('Redis down'));

      await expect(notifyFriendsOffline(io, 1)).resolves.toBeUndefined();
    });
  });

  describe('cleanupFriendLimiters', () => {
    it('does not throw', () => {
      expect(() => { cleanupFriendLimiters('socket-1'); }).not.toThrow();
    });
  });
});
