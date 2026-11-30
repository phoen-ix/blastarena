import { Server, Socket } from 'socket.io';
import {
  ActivityStatus,
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData,
} from '@blast-arena/shared';
import * as friendsService from '../services/friends';
import * as presenceService from '../services/presence';
import { createSocketRateLimiter } from '../utils/socketRateLimit';
import { ackOf, clientError } from '../utils/socketValidation';
import { logger } from '../utils/logger';

type TypedServer = Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;
type TypedSocket = Socket<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;

const friendRequestLimiter = createSocketRateLimiter(3);
const friendActionLimiter = createSocketRateLimiter(5);

export function setupFriendHandlers(socket: TypedSocket, io: TypedServer): void {
  const userId = socket.data.userId;
  const username = socket.data.username;

  // List friends + pending
  socket.on('friend:list', async (callback) => {
    callback = ackOf(callback);
    // Ack even when rate limited — the frontend has no ack timeout, so a bare return leaves
    // the caller waiting forever. (audit SOCKET-TRYCATCH-2)
    if (!friendActionLimiter.isAllowed(socket.id)) {
      callback({ success: false, error: 'Rate limited' });
      return;
    }
    try {
      const [friends, pending] = await Promise.all([
        friendsService.getFriends(userId),
        friendsService.getPendingRequests(userId),
      ]);
      callback({
        success: true,
        friends,
        incoming: pending.incoming,
        outgoing: pending.outgoing,
      });
    } catch (err) {
      callback({ success: false, error: clientError(err) });
    }
  });

  // Send friend request
  socket.on('friend:request', async (data, callback) => {
    callback = ackOf(callback);
    // Ack even when rate limited — the frontend has no ack timeout, so a bare return leaves
    // the caller waiting forever. (audit SOCKET-TRYCATCH-2)
    if (!friendRequestLimiter.isAllowed(socket.id)) {
      callback({ success: false, error: 'Rate limited' });
      return;
    }
    try {
      if (!data.username || typeof data.username !== 'string') {
        callback({ success: false, error: 'Username required' });
        return;
      }
      const { targetUserId, accepted } = await friendsService.sendFriendRequest(userId, data.username.trim());

      if (accepted) {
        // The target had already asked us: this accepted their request. Both get their new
        // friend list; announcing a "request" here left the target a phantom request whose Accept
        // could only fail. (audit K9)
        await notifyFriendUpdate(io, userId);
        await notifyFriendUpdate(io, targetUserId);
      } else {
        io.to(`user:${targetUserId}`).emit('friend:requestReceived', {
          id: userId,
          fromUserId: userId,
          fromUsername: username,
          createdAt: new Date().toISOString(),
        });
      }

      callback({ success: true });
    } catch (err) {
      callback({ success: false, error: clientError(err) });
    }
  });

  // Accept friend request
  socket.on('friend:accept', async (data, callback) => {
    callback = ackOf(callback);
    // Ack even when rate limited — the frontend has no ack timeout, so a bare return leaves
    // the caller waiting forever. (audit SOCKET-TRYCATCH-2)
    if (!friendActionLimiter.isAllowed(socket.id)) {
      callback({ success: false, error: 'Rate limited' });
      return;
    }
    try {
      await friendsService.acceptFriendRequest(userId, data.fromUserId);

      // Notify both parties with updated lists
      await notifyFriendUpdate(io, userId);
      await notifyFriendUpdate(io, data.fromUserId);

      // Notify the requester they're now online to us
      const presence = await presenceService.getPresence(userId);
      if (presence) {
        io.to(`user:${data.fromUserId}`).emit('friend:online', {
          userId,
          activity: presence.status,
        });
      }

      callback({ success: true });
    } catch (err) {
      callback({ success: false, error: clientError(err) });
    }
  });

  // Decline friend request
  socket.on('friend:decline', async (data, callback) => {
    callback = ackOf(callback);
    // Ack even when rate limited — the frontend has no ack timeout, so a bare return leaves
    // the caller waiting forever. (audit SOCKET-TRYCATCH-2)
    if (!friendActionLimiter.isAllowed(socket.id)) {
      callback({ success: false, error: 'Rate limited' });
      return;
    }
    try {
      await friendsService.declineFriendRequest(userId, data.fromUserId);
      callback({ success: true });
    } catch (err) {
      callback({ success: false, error: clientError(err) });
    }
  });

  // Cancel outgoing friend request
  socket.on('friend:cancel', async (data, callback) => {
    callback = ackOf(callback);
    // Ack even when rate limited — the frontend has no ack timeout, so a bare return leaves
    // the caller waiting forever. (audit SOCKET-TRYCATCH-2)
    if (!friendActionLimiter.isAllowed(socket.id)) {
      callback({ success: false, error: 'Rate limited' });
      return;
    }
    try {
      await friendsService.cancelFriendRequest(userId, data.toUserId);
      callback({ success: true });
    } catch (err) {
      callback({ success: false, error: clientError(err) });
    }
  });

  // Remove friend
  socket.on('friend:remove', async (data, callback) => {
    callback = ackOf(callback);
    // Ack even when rate limited — the frontend has no ack timeout, so a bare return leaves
    // the caller waiting forever. (audit SOCKET-TRYCATCH-2)
    if (!friendActionLimiter.isAllowed(socket.id)) {
      callback({ success: false, error: 'Rate limited' });
      return;
    }
    try {
      // Notify the removed friend — only if they were one: this pushed an event to any user id.
      if (await friendsService.removeFriend(userId, data.friendId)) {
        io.to(`user:${data.friendId}`).emit('friend:removed', { userId });
      }

      callback({ success: true });
    } catch (err) {
      callback({ success: false, error: clientError(err) });
    }
  });

  // Block user
  socket.on('friend:block', async (data, callback) => {
    callback = ackOf(callback);
    // Ack even when rate limited — the frontend has no ack timeout, so a bare return leaves
    // the caller waiting forever. (audit SOCKET-TRYCATCH-2)
    if (!friendActionLimiter.isAllowed(socket.id)) {
      callback({ success: false, error: 'Rate limited' });
      return;
    }
    try {
      // A blocked friend sees it as a removal; a stranger is told nothing.
      if (await friendsService.blockUser(userId, data.userId)) {
        io.to(`user:${data.userId}`).emit('friend:removed', { userId });
      }

      callback({ success: true });
    } catch (err) {
      callback({ success: false, error: clientError(err) });
    }
  });

  // Unblock user
  socket.on('friend:unblock', async (data, callback) => {
    callback = ackOf(callback);
    // Ack even when rate limited — the frontend has no ack timeout, so a bare return leaves
    // the caller waiting forever. (audit SOCKET-TRYCATCH-2)
    if (!friendActionLimiter.isAllowed(socket.id)) {
      callback({ success: false, error: 'Rate limited' });
      return;
    }
    try {
      await friendsService.unblockUser(userId, data.userId);
      callback({ success: true });
    } catch (err) {
      callback({ success: false, error: clientError(err) });
    }
  });
}

/** Notify online friends that this user came online */
export async function notifyFriendsOnline(
  io: TypedServer,
  userId: number,
  activity: ActivityStatus,
  roomCode?: string,
): Promise<void> {
  try {
    const friendIds = await friendsService.getFriendIds(userId);
    if (friendIds.length === 0) return;
    // One emit to every friend's room at once — io.to() takes an array and de-duplicates
    // sockets — instead of one broadcast per friend. (audit E11)
    io.to(friendIds.map((id) => `user:${id}`)).emit('friend:online', {
      userId,
      activity,
      roomCode,
    });
  } catch (err) {
    logger.error({ err, userId }, 'Failed to notify friends online');
  }
}

/** Notify online friends that this user went offline */
export async function notifyFriendsOffline(io: TypedServer, userId: number): Promise<void> {
  try {
    const friendIds = await friendsService.getFriendIds(userId);
    if (friendIds.length === 0) return;
    io.to(friendIds.map((id) => `user:${id}`)).emit('friend:offline', { userId }); // audit E11
  } catch (err) {
    logger.error({ err, userId }, 'Failed to notify friends offline');
  }
}

/** Send full friend update to a user (used after accept/remove) */
async function notifyFriendUpdate(io: TypedServer, userId: number): Promise<void> {
  try {
    const [friends, pending] = await Promise.all([
      friendsService.getFriends(userId),
      friendsService.getPendingRequests(userId),
    ]);
    io.to(`user:${userId}`).emit('friend:update', {
      friends,
      incoming: pending.incoming,
      outgoing: pending.outgoing,
    });
  } catch (err) {
    logger.error({ err, userId }, 'Failed to send friend update');
  }
}

export function cleanupFriendLimiters(socketId: string): void {
  friendRequestLimiter.remove(socketId);
  friendActionLimiter.remove(socketId);
}
