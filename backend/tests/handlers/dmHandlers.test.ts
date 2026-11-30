import { describe, it, expect, vi, beforeEach } from 'vitest';

type AnyFn = (...args: any[]) => any;

const mockGetDMMode = vi.hoisted(() => vi.fn<AnyFn>());
vi.mock('../../../backend/src/services/settings', () => ({
  getDMMode: mockGetDMMode,
}));
const mockSendMessage = vi.hoisted(() => vi.fn<AnyFn>());
const mockMarkRead = vi.hoisted(() => vi.fn<AnyFn>());
vi.mock('../../../backend/src/services/messages', () => ({
  sendMessage: mockSendMessage,
  markRead: mockMarkRead,
}));
// One shared isAllowed so a test can drive the rate-limited branch.
const mockIsAllowed = vi.hoisted(() => vi.fn<(id: string) => boolean>().mockReturnValue(true));
vi.mock('../../../backend/src/utils/socketRateLimit', () => ({
  createSocketRateLimiter: () => ({
    isAllowed: mockIsAllowed,
    remove: vi.fn(),
  }),
}));

import { setupDMHandlers, cleanupDMLimiters } from '../../../backend/src/handlers/dmHandlers';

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

describe('dmHandlers', () => {
  let socket: ReturnType<typeof createMockSocket>;
  let io: ReturnType<typeof createMockIO>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsAllowed.mockReturnValue(true);
    mockGetDMMode.mockResolvedValue('everyone');
    socket = createMockSocket();
    io = createMockIO();
    setupDMHandlers(socket, io);
  });

  describe('dm:send', () => {
    const fakeMsg = { id: 10, fromUserId: 1, toUserId: 2, message: 'hi', createdAt: 'now' };

    it('calls sendMessage and callbacks success with message', async () => {
      mockSendMessage.mockResolvedValue(fakeMsg);
      const callback = vi.fn();

      const handler = socket._handlers['dm:send'];
      await handler({ toUserId: 2, message: 'hi' }, callback);

      expect(mockSendMessage).toHaveBeenCalledWith(1, 2, 'hi');
      expect(callback).toHaveBeenCalledWith({ success: true, message: fakeMsg });
    });

    it('emits dm:receive to recipient user room', async () => {
      mockSendMessage.mockResolvedValue(fakeMsg);
      const callback = vi.fn();

      const handler = socket._handlers['dm:send'];
      await handler({ toUserId: 2, message: 'hi' }, callback);

      expect(io.to).toHaveBeenCalledWith('user:2');
      expect(io._toEmit).toHaveBeenCalledWith('dm:receive', fakeMsg);
    });

    it('returns error when DM mode is disabled', async () => {
      mockGetDMMode.mockResolvedValue('disabled');
      const callback = vi.fn();

      const handler = socket._handlers['dm:send'];
      await handler({ toUserId: 2, message: 'hi' }, callback);

      expect(callback).toHaveBeenCalledWith({
        success: false,
        error: 'Direct messages are disabled',
      });
      expect(mockSendMessage).not.toHaveBeenCalled();
    });

    it('returns error when mode=admin_only and role=user', async () => {
      mockGetDMMode.mockResolvedValue('admin_only');
      const callback = vi.fn();

      const handler = socket._handlers['dm:send'];
      await handler({ toUserId: 2, message: 'hi' }, callback);

      expect(callback).toHaveBeenCalledWith({
        success: false,
        error: 'Direct messages are restricted',
      });
    });

    it('returns error when mode=staff and role=user', async () => {
      mockGetDMMode.mockResolvedValue('staff');
      const callback = vi.fn();

      const handler = socket._handlers['dm:send'];
      await handler({ toUserId: 2, message: 'hi' }, callback);

      expect(callback).toHaveBeenCalledWith({
        success: false,
        error: 'Direct messages are restricted',
      });
    });

    it('allows admin when mode=admin_only', async () => {
      mockGetDMMode.mockResolvedValue('admin_only');
      mockSendMessage.mockResolvedValue(fakeMsg);
      socket = createMockSocket({ role: 'admin' });
      io = createMockIO();
      setupDMHandlers(socket, io);
      const callback = vi.fn();

      const handler = socket._handlers['dm:send'];
      await handler({ toUserId: 2, message: 'hi' }, callback);

      expect(callback).toHaveBeenCalledWith({ success: true, message: fakeMsg });
    });

    it('returns error for empty message after trim', async () => {
      const callback = vi.fn();

      const handler = socket._handlers['dm:send'];
      await handler({ toUserId: 2, message: '   ' }, callback);

      expect(callback).toHaveBeenCalledWith({
        success: false,
        error: 'Message cannot be empty',
      });
      expect(mockSendMessage).not.toHaveBeenCalled();
    });

    it('returns error for non-string message', async () => {
      const callback = vi.fn();

      const handler = socket._handlers['dm:send'];
      await handler({ toUserId: 2, message: 123 }, callback);

      expect(callback).toHaveBeenCalledWith({
        success: false,
        error: 'Message cannot be empty',
      });
    });

    // The await on getDMMode used to sit ahead of the try, so a DB blip rejected the handler's
    // promise, the ack was never invoked, and the client waited forever — with the composer having
    // already cleared the input box. (audit SOCKET-TRYCATCH-2)
    it('acks instead of hanging when the DM-mode lookup fails', async () => {
      mockGetDMMode.mockRejectedValue(new Error('DB is down'));
      const callback = vi.fn();

      const handler = socket._handlers['dm:send'];
      await expect(handler({ toUserId: 2, message: 'hi' }, callback)).resolves.toBeUndefined();

      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith({
        success: false,
        error: 'An unexpected error occurred',
      });
    });

    it('acks when rate limited, rather than leaving the caller waiting', async () => {
      const callback = vi.fn();
      const handler = socket._handlers['dm:send'];
      // Exhaust the limiter: the harness stubs isAllowed to true, so drive it via the real one.
      mockIsAllowed.mockReturnValueOnce(false);

      await handler({ toUserId: 2, message: 'hi' }, callback);

      expect(callback).toHaveBeenCalledWith({ success: false, error: 'Rate limited' });
    });

    it('returns error from service exception', async () => {
      mockSendMessage.mockRejectedValue(new Error('DB is down'));
      const callback = vi.fn();

      const handler = socket._handlers['dm:send'];
      await handler({ toUserId: 2, message: 'hi' }, callback);

      expect(callback).toHaveBeenCalledWith({
        success: false,
        error: 'An unexpected error occurred',
      });
    });
  });

  describe('dm:read', () => {
    it('sends no receipt when nothing was unread from that user', async () => {
      mockMarkRead.mockResolvedValue(0);

      await socket._handlers['dm:read']({ fromUserId: 5 });

      expect(mockMarkRead).toHaveBeenCalledWith(1, 5);
      expect(io._toEmit).not.toHaveBeenCalled();
    });

    it('calls markRead and emits dm:read to sender', async () => {
      mockMarkRead.mockResolvedValue(2);

      const handler = socket._handlers['dm:read'];
      await handler({ fromUserId: 5 });

      expect(mockMarkRead).toHaveBeenCalledWith(1, 5);
      expect(io.to).toHaveBeenCalledWith('user:5');
      expect(io._toEmit).toHaveBeenCalledWith(
        'dm:read',
        expect.objectContaining({
          fromUserId: 1,
        }),
      );
      // readAt should be an ISO string
      const payload = io._toEmit.mock.calls[0][1];
      expect(typeof payload.readAt).toBe('string');
    });

    it('silently catches errors without throwing', async () => {
      mockMarkRead.mockRejectedValue(new Error('fail'));

      const handler = socket._handlers['dm:read'];
      // Should not throw
      await expect(handler({ fromUserId: 5 })).resolves.toBeUndefined();
    });
  });

  describe('cleanupDMLimiters', () => {
    it('does not throw', () => {
      expect(() => {
        cleanupDMLimiters('socket-1');
      }).not.toThrow();
    });
  });
});
