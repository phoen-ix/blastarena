import { Server, Socket } from 'socket.io';
import {
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData,
  PARTY_CHAT_MAX_LENGTH,
  getErrorMessage,
  chatModeAllows,
} from '@blast-arena/shared';
import * as partyService from '../services/party';
import * as friendsService from '../services/friends';
import * as settingsService from '../services/settings';
import { createSocketRateLimiter } from '../utils/socketRateLimit';
import { ackOf, validateSocket, userIdSchema, inviteIdSchema, clientError } from '../utils/socketValidation';
import { logger } from '../utils/logger';

type TypedServer = Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;
type TypedSocket = Socket<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;

const partyChatLimiter = createSocketRateLimiter(5);
const inviteLimiter = createSocketRateLimiter(3);
// party:create / acceptInvite / leave / kick and invite:acceptRoom each cost a Redis Lua call or
// a fetchSockets() and were the only party events with no limiter at all. (audit B16)
const partyActionLimiter = createSocketRateLimiter(5);

/**
 * Put every connected tab of `userId` into (partyId) or out of (null) the party room. Party state
 * used to live on the one socket that acted, so the user's other tabs never saw party events and
 * a PartyBar built in another tab showed "no party".
 */
function setUserPartyMembership(io: TypedServer, userId: number, partyId: string | null): void {
  const socketIds = io.sockets.adapter.rooms.get(`user:${userId}`);
  if (!socketIds) return;
  for (const id of socketIds) {
    const s = io.sockets.sockets.get(id);
    if (!s) continue;
    if (s.data.activePartyId && s.data.activePartyId !== partyId) {
      void s.leave(`party:${s.data.activePartyId}`);
    }
    s.data.activePartyId = partyId ?? undefined;
    if (partyId) void s.join(`party:${partyId}`);
  }
}

export function setupPartyHandlers(socket: TypedSocket, io: TypedServer): void {
  const userId = socket.data.userId;
  const username = socket.data.username;

  // Current membership, for a party UI that was just built (every lobby rebuild made a new one
  // that started empty until the next party event).
  socket.on('party:sync', async (callback) => {
    callback = ackOf(callback);
    if (!partyActionLimiter.isAllowed(socket.id)) {
      callback({ success: false, error: 'Rate limited' });
      return;
    }
    try {
      const partyId = await partyService.getPlayerParty(userId);
      const party = partyId ? await partyService.getParty(partyId) : null;
      setUserPartyMembership(io, userId, party ? party.id : null);
      callback({ success: true, party });
    } catch (err) {
      callback({ success: false, error: clientError(err) });
    }
  });

  // Create party
  socket.on('party:create', async (callback) => {
    callback = ackOf(callback);
    if (!partyActionLimiter.isAllowed(socket.id)) {
      callback({ success: false, error: 'Rate limited' });
      return;
    } // audit B16
    try {
      const party = await partyService.createParty(userId, username);
      setUserPartyMembership(io, userId, party.id);
      callback({ success: true, party });
      io.to(`user:${userId}`).emit('party:state', party);
    } catch (err) {
      callback({ success: false, error: clientError(err) });
    }
  });

  // Invite to party
  socket.on('party:invite', async (data, callback) => {
    callback = ackOf(callback);
    // Ack even when rate limited — the frontend has no ack timeout, so a bare return leaves
    // the caller waiting forever. (audit SOCKET-TRYCATCH-2)
    if (!inviteLimiter.isAllowed(socket.id)) {
      callback({ success: false, error: 'Rate limited' });
      return;
    }
    const parsed = validateSocket(userIdSchema, data, callback);
    if (!parsed) return;
    try {
      const partyId = socket.data.activePartyId;
      if (!partyId) {
        callback({ success: false, error: 'Not in a party' });
        return;
      }

      const party = await partyService.getParty(partyId);
      if (!party) {
        callback({ success: false, error: 'Party not found' });
        return;
      }
      if (party.leaderId !== userId) {
        callback({ success: false, error: 'Only the leader can invite' });
        return;
      }

      // Check friendship
      const friends = await friendsService.areFriends(userId, parsed.userId);
      if (!friends) {
        callback({ success: false, error: 'Can only invite friends' });
        return;
      }

      // Check if already in party
      if (party.members.some((m) => m.userId === parsed.userId)) {
        callback({ success: false, error: 'Already in your party' });
        return;
      }

      const inviteId = await partyService.createInvite(parsed.userId, {
        type: 'party',
        fromUserId: userId,
        fromUsername: username,
        partyId,
      });

      io.to(`user:${parsed.userId}`).emit('party:invite', {
        inviteId,
        type: 'party',
        fromUserId: userId,
        fromUsername: username,
        partyId,
        createdAt: new Date().toISOString(),
      });

      callback({ success: true });
    } catch (err) {
      callback({ success: false, error: clientError(err) });
    }
  });

  // Accept party invite
  socket.on('party:acceptInvite', async (data, callback) => {
    callback = ackOf(callback);
    if (!partyActionLimiter.isAllowed(socket.id)) {
      callback({ success: false, error: 'Rate limited' });
      return;
    } // audit B16
    try {
      const parsed = validateSocket(inviteIdSchema, data, callback);
      if (!parsed) return;

      const invite = await partyService.getInvite(userId, parsed.inviteId);
      if (!invite || invite.type !== 'party') {
        callback({ success: false, error: 'Invite expired or not found' });
        return;
      }

      const party = await partyService.joinParty(invite.partyId, userId, username);
      await partyService.removeInvite(userId, parsed.inviteId);

      setUserPartyMembership(io, userId, party.id);

      // Broadcast updated party state to all members
      io.to(`party:${party.id}`).emit('party:state', party);

      callback({ success: true, party });
    } catch (err) {
      callback({ success: false, error: clientError(err) });
    }
  });

  // Decline party invite
  socket.on('party:declineInvite', async (data) => {
    try {
      const parsed = validateSocket(inviteIdSchema, data);
      if (!parsed) return;
      await partyService.removeInvite(userId, parsed.inviteId);
    } catch (err: unknown) {
      logger.error({ err: getErrorMessage(err), userId: socket.data.userId }, 'Error handling party:declineInvite');
    }
  });

  // Leave party
  socket.on('party:leave', async (callback) => {
    callback = ackOf(callback);
    if (!partyActionLimiter.isAllowed(socket.id)) {
      callback({ success: false, error: 'Rate limited' });
      return;
    } // audit B16
    try {
      const partyId = socket.data.activePartyId;
      if (!partyId) {
        callback({ success: false, error: 'Not in a party' });
        return;
      }

      const result = await partyService.leaveParty(partyId, userId);
      setUserPartyMembership(io, userId, null);
      // The leaver's own tabs are out of the party room now, so tell them directly.
      io.to(`user:${userId}`).emit('party:disbanded');

      if (result === 'disbanded') {
        io.to(`party:${partyId}`).emit('party:disbanded');
        // Clean up all sockets in the party room
        const sockets = await io.in(`party:${partyId}`).fetchSockets();
        for (const s of sockets) {
          s.data.activePartyId = undefined;
          s.leave(`party:${partyId}`);
        }
      } else {
        // Send updated party state
        const party = await partyService.getParty(partyId);
        if (party) {
          io.to(`party:${partyId}`).emit('party:state', party);
        }
      }

      callback({ success: true });
    } catch (err) {
      callback({ success: false, error: clientError(err) });
    }
  });

  // Kick from party
  socket.on('party:kick', async (data, callback) => {
    callback = ackOf(callback);
    if (!partyActionLimiter.isAllowed(socket.id)) {
      callback({ success: false, error: 'Rate limited' });
      return;
    } // audit B16
    try {
      const partyId = socket.data.activePartyId;
      if (!partyId) {
        callback({ success: false, error: 'Not in a party' });
        return;
      }

      const parsed = validateSocket(userIdSchema, data, callback);
      if (!parsed) return;

      const party = await partyService.kickFromParty(partyId, userId, parsed.userId);

      // Notify kicked user
      io.to(`user:${parsed.userId}`).emit('party:disbanded');

      // Clean up kicked user's socket
      const sockets = await io.in(`party:${partyId}`).fetchSockets();
      for (const s of sockets) {
        if (s.data.userId === parsed.userId) {
          s.data.activePartyId = undefined;
          s.leave(`party:${partyId}`);
        }
      }

      // Broadcast updated state
      io.to(`party:${partyId}`).emit('party:state', party);

      callback({ success: true });
    } catch (err) {
      callback({ success: false, error: clientError(err) });
    }
  });

  // Party chat
  socket.on('party:chat', async (data) => {
    try {
      if (!partyChatLimiter.isAllowed(socket.id)) return;
      const partyId = socket.data.activePartyId;
      if (!partyId) return;

      // Check chat mode setting
      const chatMode = await settingsService.getChatMode();
      if (!chatModeAllows(chatMode, socket.data.role)) return;

      const message = typeof data.message === 'string' ? data.message.trim().substring(0, PARTY_CHAT_MAX_LENGTH) : '';
      if (!message) return;

      io.to(`party:${partyId}`).emit('party:chat', {
        fromUserId: userId,
        fromUsername: username,
        message,
        timestamp: Date.now(),
      });
    } catch (err: unknown) {
      logger.error({ err: getErrorMessage(err), userId: socket.data.userId }, 'Error handling party:chat');
    }
  });

  // Room invite (invite friend to current room)
  socket.on('invite:room', async (data, callback) => {
    callback = ackOf(callback);
    // Ack even when rate limited — the frontend has no ack timeout, so a bare return leaves
    // the caller waiting forever. (audit SOCKET-TRYCATCH-2)
    if (!inviteLimiter.isAllowed(socket.id)) {
      callback({ success: false, error: 'Rate limited' });
      return;
    }
    try {
      const roomCode = socket.data.activeRoomCode;
      if (!roomCode) {
        callback({ success: false, error: 'Not in a room' });
        return;
      }

      const parsed = validateSocket(userIdSchema, data, callback);
      if (!parsed) return;

      // Check friendship
      const friends = await friendsService.areFriends(userId, parsed.userId);
      if (!friends) {
        callback({ success: false, error: 'Can only invite friends' });
        return;
      }

      const inviteId = await partyService.createInvite(parsed.userId, {
        type: 'room',
        fromUserId: userId,
        fromUsername: username,
        roomCode,
      });

      io.to(`user:${parsed.userId}`).emit('invite:room', {
        inviteId,
        type: 'room',
        fromUserId: userId,
        fromUsername: username,
        roomCode,
        createdAt: new Date().toISOString(),
      });

      callback({ success: true });
    } catch (err) {
      callback({ success: false, error: clientError(err) });
    }
  });

  // Accept room invite
  socket.on('invite:acceptRoom', async (data, callback) => {
    callback = ackOf(callback);
    if (!partyActionLimiter.isAllowed(socket.id)) {
      callback({ success: false, error: 'Rate limited' });
      return;
    } // audit B16
    try {
      const parsed = validateSocket(inviteIdSchema, data, callback);
      if (!parsed) return;

      const invite = await partyService.getInvite(userId, parsed.inviteId);
      if (!invite || invite.type !== 'room') {
        callback({ success: false, error: 'Invite expired or not found' });
        return;
      }

      await partyService.removeInvite(userId, parsed.inviteId);

      // Client will handle the actual room join via room:join
      callback({ success: true });
    } catch (err) {
      callback({ success: false, error: clientError(err) });
    }
  });

  // Decline room invite
  socket.on('invite:declineRoom', async (data) => {
    try {
      const parsed = validateSocket(inviteIdSchema, data);
      if (!parsed) return;
      await partyService.removeInvite(userId, parsed.inviteId);
    } catch (err: unknown) {
      logger.error({ err: getErrorMessage(err), userId: socket.data.userId }, 'Error handling invite:declineRoom');
    }
  });
}

/** Handle party cleanup when a user disconnects */
/**
 * How long a party keeps a member whose last tab closed. A page refresh or a short network drop
 * used to leave the party at once (disbanding it when the leader refreshed), so the documented
 * party restore on reconnect never had anything to restore. (audit K5)
 */
export const PARTY_DISCONNECT_GRACE_MS = 30_000;

const pendingPartyLeaves = new Map<number, ReturnType<typeof setTimeout>>();

/**
 * The user's last socket in `partyId` disconnected: leave the party after the grace period, unless
 * the user has a socket in that party again by then (restoreSession puts a reconnecting socket
 * back into its party).
 */
export function schedulePartyLeave(io: TypedServer, userId: number, partyId: string): void {
  const previous = pendingPartyLeaves.get(userId);
  if (previous) clearTimeout(previous);
  const timer = setTimeout(() => {
    pendingPartyLeaves.delete(userId);
    for (const s of io.sockets.sockets.values()) {
      if (s.data.userId === userId && s.data.activePartyId === partyId) return;
    }
    void leavePartyAfterDisconnect(io, userId, partyId);
  }, PARTY_DISCONNECT_GRACE_MS);
  timer.unref?.();
  pendingPartyLeaves.set(userId, timer);
}

async function leavePartyAfterDisconnect(io: TypedServer, userId: number, partyId: string): Promise<void> {
  try {
    const result = await partyService.leaveParty(partyId, userId);
    if (result === 'disbanded') {
      io.to(`party:${partyId}`).emit('party:disbanded');
      const sockets = await io.in(`party:${partyId}`).fetchSockets();
      for (const s of sockets) {
        s.data.activePartyId = undefined;
        s.leave(`party:${partyId}`);
      }
    } else {
      const party = await partyService.getParty(partyId);
      if (party) {
        io.to(`party:${partyId}`).emit('party:state', party);
      }
    }
  } catch (err) {
    logger.error({ err: getErrorMessage(err), userId }, 'Failed to handle party disconnect');
  }
}

export function cleanupPartyLimiters(socketId: string): void {
  partyChatLimiter.remove(socketId);
  inviteLimiter.remove(socketId);
  partyActionLimiter.remove(socketId);
}
