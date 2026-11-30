import { Server as HttpServer } from 'http';
import { Server } from 'socket.io';
import { getConfig } from './config';
import { logger } from './utils/logger';
import * as lobbyService from './services/lobby';
import { RoomManager } from './game/RoomManager';
import { setRegistry, getSimulationManager, getCampaignGameManager } from './game/registry';
import { createRateLimiters, createSocketRateLimiter } from './utils/socketRateLimit';
import {
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData,
  PublicUser,
  CampaignGameState,
  UserRole,
  getErrorMessage,
  EMOTES,
  EMOTE_COOLDOWN_MS,
  SPECTATOR_CHAT_MAX_LENGTH,
  isSupportedLanguage,
  chatModeAllows,
} from '@blast-arena/shared';
import {
  setupFriendHandlers,
  notifyFriendsOnline,
  notifyFriendsOffline,
  cleanupFriendLimiters,
} from './handlers/friendHandlers';
import {
  setupPartyHandlers,
  schedulePartyLeave,
  cleanupPartyLimiters,
} from './handlers/partyHandlers';
import { setupLobbyHandlers, cleanupLobbyLimiters } from './handlers/lobbyHandlers';
import { setupDMHandlers, cleanupDMLimiters } from './handlers/dmHandlers';
import * as settingsService from './services/settings';
import * as presenceService from './services/presence';
import * as partyService from './services/party';
import * as replayService from './services/replay';
import * as customMapsService from './services/custom-maps';
import {
  ackOf,
  validateSocket,
  isValidPlayerInput,
  clientError,
  rematchVoteSchema,
  setBotTeamSchema,
  setTeamSchema,
  readySchema,
  adminKickSchema,
  adminCloseRoomSchema,
  adminSpectateSchema,
  createRoomRequestSchema,
  allowGuestPacket,
  guestPacketLabel,
  sanitizeGuestUsername,
  ROOM_CODE_REGEX,
  campaignStartSchema,
} from './utils/socketValidation';
import { query } from './db/connection';
import { AppError } from './middleware/errorHandler';
import { verifyAccessToken, issuedBeforeRevocation } from './middleware/auth';
import { UserRow } from './db/types';
import { verifyLocalCoopSocketToken } from './services/auth';
import { openWorldManager } from './game/OpenWorldManager';
import { logAdminAction } from './services/admin-audit';
import { simulationConfigSchema } from './routes/admin';

type TypedServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

const REMATCH_VOTE_TIMEOUT_MS = 30000;
const ROOM_CLEANUP_INTERVAL_MS = 30000;
/** Socket room for clients showing the lobby. (audit LOBBY-BROADCAST-1) */
const LOBBY_ROOM = 'lobby';
// Comfortably inside the 120s presence TTL, so a key never lapses between beats.
const PRESENCE_HEARTBEAT_MS = 45000;

// Per-player emote cooldown
const emoteLastUsed = new Map<number, number>();
const spectatorChatLimiter = createSocketRateLimiter(3);
// Caps how often a guest can make us write a rejection log line. (audit GUEST-LOG-FLOOD-1)
const guestRejectLogLimiter = createSocketRateLimiter(2);
const spectatorActionLimiter = createSocketRateLimiter(2);
// Module-scoped like its siblings. It used to be created inside the connection handler, so every
// socket owned a private Map that nothing ever pruned. (audit E10)
const campaignStartLimiter = createSocketRateLimiter(1);
// Pause and resume share it: at 2 a second, pause -> Continue -> Escape within a second was refused
// and the player's Escape did nothing (test audit 2026-11-22).
const campaignPauseLimiter = createSocketRateLimiter(5);
// Each join serialises the whole world and each join/leave broadcasts the full leaderboard.
const openWorldJoinLimiter = createSocketRateLimiter(1);
const openWorldJoinIpLimiter = createSocketRateLimiter(5);
// lobby:subscribe/unsubscribe, admin:spectate and admin:roomMessage had no limiter at all — each
// is a cheap call, but socket.join/leave and a room-wide broadcast are not free at 1000/s. (audit B16)
const lobbySubscribeLimiter = createSocketRateLimiter(5);
const adminRoomLimiter = createSocketRateLimiter(3);

/** Extract active room code from socket, optionally sending error callback */
function requireRoom(
  socket: { data: SocketData },
  callback?: (response: { success: boolean; error?: string }) => void,
): string | null {
  const roomCode = socket.data.activeRoomCode;
  if (!roomCode) {
    if (callback) callback({ success: false, error: 'Not in a room' });
    return null;
  }
  return roomCode;
}

/** Admins and moderators: the staff who may kick, spectate and message rooms. */
function isStaff(role: string | undefined): boolean {
  return role === 'admin' || role === 'moderator';
}

/** The handshake's locale when it is a supported language (it was taken as any value). */
function handshakeLocale(value: unknown): string {
  return isSupportedLanguage(value) ? value : 'en';
}

// Rematch vote tracking per room
const rematchVotes = new Map<
  string,
  {
    votes: Map<number, { username: string; vote: boolean }>;
    humanPlayerIds: Set<number>;
    timeout: ReturnType<typeof setTimeout>;
  }
>();

export function createSocketServer(httpServer: HttpServer): TypedServer {
  const allowedOrigin = new URL(getConfig().APP_URL).origin;
  const io: TypedServer = new Server<
    ClientToServerEvents,
    ServerToClientEvents,
    InterServerEvents,
    SocketData
  >(httpServer, {
    cors: {
      origin: allowedOrigin,
      credentials: true,
    },
    pingInterval: 25000,
    pingTimeout: 60000,
    // engine.io defaults this to 1 MB. Every client->server payload in ClientToServerEvents is a
    // small object — the largest are the MatchConfig on room:create and the config on sim:start —
    // so 64 KB is still generous, and it cuts the ceiling on how much a single frame can cost us
    // by 16x. Relevant because permessage-deflate below means a ~1 KB compressed frame can inflate
    // to the full limit. (audit GUEST-LOG-FLOOD-1)
    maxHttpBufferSize: 64 * 1024,
    perMessageDeflate: {
      threshold: 256, // Only compress messages larger than 256 bytes
    },
  });

  const roomManager = new RoomManager(io);
  setRegistry(roomManager, io);
  const {
    inputLimiter,
    campaignInputLimiter,
    openWorldInputLimiter,
    createLimiter,
    joinLimiter,
    ipInputLimiter,
    ipCreateLimiter,
    ipJoinLimiter,
    lobbyActionLimiter,
    adminActionLimiter,
    removeSocket,
  } = createRateLimiters();

  // Auth middleware — allows guest connections for open world
  io.use(async (socket, next) => {
    const token = socket.handshake.auth.token;
    const guestMode = socket.handshake.auth.guest === true;

    // Guest connection (no token required — for open world only)
    if (!token && guestMode) {
      try {
        const guestAllowed = await settingsService.isOpenWorldGuestAccessEnabled();
        if (!guestAllowed) {
          next(new Error('Guest access is disabled')); return;
        }
        // Guest identity assigned later in openworld:join handler
        socket.data.userId = 0; // Placeholder, assigned on join
        socket.data.username = '';
        socket.data.role = 'user';
        socket.data.locale = handshakeLocale(socket.handshake.auth.locale);
        socket.data.isGuest = true;
        next(); return;
      } catch {
        next(new Error('Guest access check failed')); return;
      }
    }

    if (!token) {
      next(new Error('Authentication required')); return;
    }

    try {
      const payload = verifyAccessToken(token);
      // Issued before an admin deactivated, deleted or demoted the account, or its password was
      // reset or changed: refused like an expired one, so the client refreshes or signs out.
      if (await issuedBeforeRevocation(payload)) { next(new Error('Invalid token')); return; }

      // Check email verification status from database
      const rows = await query<UserRow[]>(
        'SELECT username, email_verified, is_deactivated, role FROM users WHERE id = ?',
        [payload.userId],
      );
      if (rows.length === 0) {
        next(new Error('User not found')); return;
      }
      if (rows[0].is_deactivated) {
        next(new Error('Account deactivated')); return;
      }
      if (!rows[0].email_verified) {
        next(new Error('EMAIL_NOT_VERIFIED')); return;
      }

      socket.data.userId = payload.userId;
      // From the DB, like the role: the token's name is up to 15 minutes old, so a renamed user
      // kept chatting under the old name, which someone else could already have taken. (audit R1)
      socket.data.username = rows[0].username;
      socket.data.role = rows[0].role as UserRole;
      socket.data.locale = handshakeLocale(socket.handshake.auth.locale);
      socket.data.isGuest = false;
      next();
    } catch (err) {
      if (err instanceof Error && err.message === 'EMAIL_NOT_VERIFIED') {
        next(err); return;
      }
      if (
        err instanceof Error &&
        (err.message === 'User not found' || err.message === 'Account deactivated')
      ) {
        next(err); return;
      }
      next(new Error('Invalid token'));
    }
  });

  let roomListDirty = false;
  function broadcastRoomList() {
    if (roomListDirty) return; // Already scheduled
    roomListDirty = true;
    setImmediate(async () => {
      roomListDirty = false;
      try {
        const rooms = await lobbyService.listRooms();
        // Only sockets sitting in the lobby. This was a bare io.emit, so every player mid-match,
        // every campaign session and every open-world guest received a room list they never
        // render. (audit LOBBY-BROADCAST-1)
        io.to(LOBBY_ROOM).emit('room:list', rooms);
      } catch (err) {
        logger.error({ err }, 'Failed to broadcast room list');
      }
    });
  }

  /**
   * The user's other connected sockets (other tabs). Room, party and presence state belong to the
   * account, but a disconnect is per socket: closing a second tab used to leave the room the first
   * tab was sitting in, kill its player 10 s into the grace period, drop the party and mark the
   * user offline. Single node, so the local adapter is authoritative.
   */
  function otherSocketsOf(userId: number, exceptSocketId: string) {
    const result: (typeof io.sockets.sockets extends Map<string, infer S> ? S : never)[] = [];
    const ids = io.sockets.adapter.rooms.get(`user:${userId}`);
    if (!ids) return result;
    for (const id of ids) {
      if (id === exceptSocketId) continue;
      const other = io.sockets.sockets.get(id);
      if (other) result.push(other);
    }
    return result;
  }

  /**
   * Publish where users are: presence in Redis plus a live update to their online friends. A
   * waiting room's code rides along so friends can join it; matches and campaign levels used to set
   * in_game/in_campaign and never reset it, so friends saw "in game" for the rest of the session.
   */
  function publishPresence(
    userIds: number[],
    status: 'in_lobby' | 'in_game' | 'in_campaign',
    extra: { roomCode?: string; gameMode?: string } = {},
  ): void {
    const real = userIds.filter((id) => id > 0);
    if (real.length === 0) return;
    presenceService
      .setPresenceBatch(real.map((userId) => ({ userId, status, extra })))
      .catch((err) => {
        logger.warn({ err: getErrorMessage(err) }, 'Presence update failed');
      });
    const joinable = status === 'in_lobby' ? extra.roomCode : undefined;
    for (const userId of real) void notifyFriendsOnline(io, userId, status, joinable);
  }

  type RematchVote = NonNullable<ReturnType<typeof rematchVotes.get>>;

  /** Broadcast a room's rematch vote; returns whether the yes votes now reach the threshold. */
  function emitRematchUpdate(roomCode: string, voteState: RematchVote): boolean {
    const threshold = Math.floor(voteState.humanPlayerIds.size / 2) + 1;
    const votes = [...voteState.votes.entries()].map(([userId, v]) => ({
      userId,
      username: v.username,
      vote: v.vote,
    }));
    io.to(`room:${roomCode}`).emit('rematch:update', {
      votes,
      threshold,
      totalPlayers: voteState.humanPlayerIds.size,
    });
    return votes.filter((v) => v.vote).length >= threshold;
  }

  /**
   * Start the rematch: the room goes back to waiting atomically, as it is now (not as it was read
   * before the vote, so a player who left meanwhile is not written back in). (audit K4)
   */
  async function triggerRematch(roomCode: string): Promise<void> {
    const voteState = rematchVotes.get(roomCode);
    if (voteState) clearTimeout(voteState.timeout);
    rematchVotes.delete(roomCode);
    const resetRoom = await lobbyService.resetFinishedRoom(roomCode);
    roomManager.removeRoom(roomCode);
    io.to(`room:${roomCode}`).emit('rematch:triggered');
    io.to(`room:${roomCode}`).emit('room:state', resetRoom);
    broadcastRoomList();
    publishPresence(
      resetRoom.players.map((p) => p.user.id),
      'in_lobby',
      { roomCode },
    );
  }

  /**
   * A player left the room: they no longer count toward its rematch vote. Only voters used to be
   * removed, so a player who left without voting kept the threshold out of reach. The remaining
   * yes votes may now be enough. (audit K2)
   */
  function dropRematchVoter(roomCode: string, userId: number): void {
    const voteState = rematchVotes.get(roomCode);
    if (!voteState?.humanPlayerIds.has(userId)) return;
    voteState.votes.delete(userId);
    voteState.humanPlayerIds.delete(userId);
    if (voteState.humanPlayerIds.size === 0) {
      clearTimeout(voteState.timeout);
      rematchVotes.delete(roomCode);
      return;
    }
    if (emitRematchUpdate(roomCode, voteState)) {
      triggerRematch(roomCode).catch((err: unknown) => {
        logger.error({ err: getErrorMessage(err), roomCode }, 'Rematch after a leave failed');
      });
    }
  }

  /**
   * Take a user out of a lobby room and tell everyone still in it. The one place for this: there
   * were four copies (leave, disconnect, admin kick, stale-room cleanup) and they had drifted —
   * the stale-room cleanup told nobody, leaving a ghost (and, for a host, no Start button) in the
   * old room, and only some copies kept the rematch vote in step. (audit K12)
   */
  async function removeFromRoom(roomCode: string, userId: number): Promise<void> {
    const room = await lobbyService.leaveRoom(roomCode, userId);
    if (room) {
      io.to(`room:${roomCode}`).emit('room:playerLeft', userId);
      io.to(`room:${roomCode}`).emit('room:state', room);
    }
    dropRematchVoter(roomCode, userId);
    broadcastRoomList();
  }

  /** Clean up stale room membership (e.g. player refreshed during a game) */
  async function cleanupStaleRoom(
    socket: Parameters<Parameters<typeof io.on<'connection'>>[1]>[0],
  ): Promise<void> {
    const existingRoom = await lobbyService.getPlayerRoom(socket.data.userId);
    if (!existingRoom) return;
    if (
      otherSocketsOf(socket.data.userId, socket.id).some(
        (s) => s.data.activeRoomCode === existingRoom,
      )
    ) {
      throw new AppError('You are already in a room in another tab', 409, 'IN_ROOM_ELSEWHERE');
    }

    const existingGameRoom = roomManager.getRoom(existingRoom);
    if (existingGameRoom?.isRunning()) {
      existingGameRoom.handlePlayerDisconnect(socket.data.userId);
    }
    void socket.leave(`room:${existingRoom}`);
    await removeFromRoom(existingRoom, socket.data.userId);
  }

  /**
   * Restore party membership and resume an in-progress game, for a reconnecting account.
   *
   * Deliberately NOT awaited by the connection handler. Both reads hit Redis, and they used to run
   * inline — with the four setup*Handlers calls sandwiched between them. A single Redis blip
   * therefore rejected the connection callback partway through, skipping every remaining
   * `socket.on` registration including `disconnect`. That left a socket that had already joined
   * `user:<id>` and been marked present, could receive pushes, answered nothing, and on close ran
   * no presence removal, no leaveRoom and no limiter cleanup — a ghost player in Redis plus a
   * permanently leaked limiter entry.
   *
   * The client could not tell: `connect` had fired, so no reconnect overlay, `isConnected()` was
   * true, and there are no ack timeouts in the frontend — a sent DM just vanished.
   *
   * Restoring state is genuinely optional; failing it degrades to "you are back in the lobby".
   * Registration is not optional, so it now happens synchronously and this runs afterwards.
   * (audit SOCKET-CONNECT-ORDER-1)
   */
  async function restoreSession(
    socket: Parameters<Parameters<typeof io.on<'connection'>>[1]>[0],
  ): Promise<void> {
    if (socket.data.isGuest) return;
    try {
      const existingPartyId = await partyService.getPlayerParty(socket.data.userId);
      if (existingPartyId) {
        socket.data.activePartyId = existingPartyId;
        void socket.join(`party:${existingPartyId}`);
      }

      const existingRoomCode = await lobbyService.getPlayerRoom(socket.data.userId);
      if (existingRoomCode) {
        const gameRoom = roomManager.getRoom(existingRoomCode);
        // Resume also when the server has not noticed the old connection die yet (the ping
        // timeout takes up to ~45 s): requiring isPlayerDisconnected() skipped the resume after a
        // fast reconnect, and the player was later killed by the old socket's disconnect. That
        // later disconnect now finds this socket holding the room and leaves the game alone.
        // (audit K10)
        if (
          gameRoom &&
          gameRoom.isRunning() &&
          (gameRoom.isPlayerDisconnected(socket.data.userId) ||
            gameRoom.isPlayerAlive(socket.data.userId))
        ) {
          // Rejoin socket room and resume game
          void socket.join(`room:${existingRoomCode}`);
          socket.data.activeRoomCode = existingRoomCode;
          gameRoom.handlePlayerReconnect(socket.data.userId);
          // Send current game state so client can resume
          const fullState = gameRoom.getFullState();
          socket.emit('game:start', fullState);
          logger.info(
            { userId: socket.data.userId, roomCode: existingRoomCode },
            'Player reconnected to active game',
          );
        }
      }
    } catch (err: unknown) {
      logger.error(
        { err: getErrorMessage(err), userId: socket.data.userId },
        'Failed to restore session state',
      );
    }
  }

  io.on('connection', (socket) => {
    logger.info(
      { userId: socket.data.userId, username: socket.data.username, guest: socket.data.isGuest },
      'Socket connected',
    );
    // Real client IP for per-IP rate limiting (nginx forwards X-Real-IP / X-Forwarded-For for
    // /socket.io/). Falls back to the direct address, then socket.id, so limits still apply when
    // unproxied (dev/tests). Used to stop one IP bypassing per-socket limits via many sockets. (audit SOCKET-RATE-1)
    const xff = socket.handshake.headers['x-forwarded-for'];
    const clientIp =
      (socket.handshake.headers['x-real-ip'] as string | undefined) ||
      (typeof xff === 'string' ? xff.split(',')[0].trim() : undefined) ||
      socket.handshake.address ||
      socket.id;
    const currentUser: PublicUser = {
      id: socket.data.userId,
      username: socket.data.username,
      role: socket.data.role,
      language: socket.data.locale || 'en',
      emailVerified: !socket.data.isGuest,
      twoFactorEnabled: false,
    };

    // Lobby subscription — scopes room:list and lobby:chat to clients actually showing the lobby.
    // (audit LOBBY-BROADCAST-1)
    socket.on('lobby:subscribe', () => {
      if (!lobbySubscribeLimiter.isAllowed(socket.id)) return; // audit B16
      void socket.join(LOBBY_ROOM);
    });
    socket.on('lobby:unsubscribe', () => {
      if (!lobbySubscribeLimiter.isAllowed(socket.id)) return; // audit B16
      void socket.leave(LOBBY_ROOM);
    });

    // Guest connections only need open world handlers — skip room/lobby/friend setup
    if (socket.data.isGuest) {
      // Open world handlers are set up below alongside other handlers, and every handler in this
      // file is registered on every socket. Gate at the packet level so a guest cannot reach the
      // account-only surface. (audit GUEST-SCOPE-1)
      socket.use((packet, next) => {
        if (allowGuestPacket(packet as unknown[])) { next(); return; }
        // Bounded and rate limited. The packet is rejected here and never reaches a handler, so
        // none of the per-handler limiters run, and nginx's socket.io zone only counts the HTTP
        // upgrade — frames on an established WebSocket are invisible to it. That left this the one
        // unauthenticated, unmetered path in the app that writes to the log.
        // (audit GUEST-LOG-FLOOD-1)
        if (guestRejectLogLimiter.isAllowed(socket.id)) {
          logger.warn(
            { event: guestPacketLabel(packet[0]), socketId: socket.id },
            'Guest socket attempted an account-only event; dropped',
          );
        }
        // Intentionally does not call next() — the packet never reaches the handler.
      });
    } else {
      // Auto-join admin room for simulation broadcasts
      if (socket.data.role === 'admin') {
        void socket.join('sim:admin');
      }

      // Join role-based room for scoped admin broadcasts
      if (socket.data.role === 'admin' || socket.data.role === 'moderator') {
        void socket.join('role:staff');
      }

      // Join user-specific room for friend/party notifications
      void socket.join(`user:${socket.data.userId}`);

      // Set online presence and notify friends — for the first tab only; a second tab must not
      // overwrite "in game" with "in lobby".
      if (otherSocketsOf(socket.data.userId, socket.id).length === 0) {
        publishPresence([socket.data.userId], 'in_lobby');
      }

      // Setup friend and party handlers. Nothing may await ahead of this — see restoreSession.
      setupFriendHandlers(socket, io);
      setupPartyHandlers(socket, io);
      setupLobbyHandlers(socket, io);
      setupDMHandlers(socket, io);
    } // end if (!socket.data.isGuest)

    // Room creation
    socket.on('room:create', async (data, callback) => {
      callback = ackOf(callback);
      // Ack even when rate limited — the frontend has no ack timeout, so a bare return leaves
      // the caller waiting forever. (audit SOCKET-TRYCATCH-2)
      if (!createLimiter(socket.id) || !ipCreateLimiter(clientIp))
        { callback({ success: false, error: 'Rate limited' }); return; }
      try {
        const parsed = createRoomRequestSchema.safeParse(data);
        if (!parsed.success) {
          callback({ success: false, error: 'Invalid room configuration' }); return;
        }

        await cleanupStaleRoom(socket);

        // Resolve custom map name for display in room list
        const config = parsed.data.config;
        let customMapName: string | undefined;
        if (config.customMapId) {
          // Same rule as GET /maps/:id — owner, or published. (audit CUSTOMMAP-AUTHZ-1)
          const allowed = await customMapsService.canUserPlayMap(
            config.customMapId,
            socket.data.userId,
          );
          const mapName = allowed ? await customMapsService.getMapName(config.customMapId) : null;
          if (!mapName) {
            callback({ success: false, error: 'Custom map not found' }); return;
          }
          customMapName = mapName;
        }

        const room = await lobbyService.createRoom(
          currentUser,
          parsed.data.name,
          config,
          customMapName,
        );
        void socket.join(`room:${room.code}`);
        socket.data.activeRoomCode = room.code;
        callback({ success: true, room });
        broadcastRoomList();
        publishPresence([socket.data.userId], 'in_lobby', { roomCode: room.code });

        // Party follows leader into room
        if (socket.data.activePartyId) {
          const party = await partyService.getParty(socket.data.activePartyId);
          if (party && party.leaderId === socket.data.userId) {
            socket.to(`party:${party.id}`).emit('party:joinRoom', { roomCode: room.code });
          }
        }
      } catch (err: unknown) {
        callback({ success: false, error: clientError(err) });
      }
    });

    // Join room
    socket.on('room:join', async (data, callback) => {
      callback = ackOf(callback);
      // Ack even when rate limited — the frontend has no ack timeout, so a bare return leaves
      // the caller waiting forever. (audit SOCKET-TRYCATCH-2)
      if (!joinLimiter(socket.id) || !ipJoinLimiter(clientIp))
        { callback({ success: false, error: 'Rate limited' }); return; }
      // Room codes are six uppercase hex/alphanumeric characters; anything else cannot exist.
      const code = typeof data.code === 'string' ? data.code.trim().toUpperCase() : '';
      if (!ROOM_CODE_REGEX.test(code)) {
        callback({ success: false, error: 'Invalid room code' }); return;
      }
      try {
        await cleanupStaleRoom(socket);

        const room = await lobbyService.joinRoom(code, currentUser);
        void socket.join(`room:${room.code}`);
        socket.data.activeRoomCode = room.code;
        socket
          .to(`room:${room.code}`)
          .emit('room:playerJoined', { user: currentUser, ready: false, team: null });
        callback({ success: true, room });
        broadcastRoomList();
        publishPresence([socket.data.userId], 'in_lobby', { roomCode: room.code });

        // Party follows leader into room
        if (socket.data.activePartyId) {
          const party = await partyService.getParty(socket.data.activePartyId);
          if (party && party.leaderId === socket.data.userId) {
            socket.to(`party:${party.id}`).emit('party:joinRoom', { roomCode: room.code });
          }
        }
      } catch (err: unknown) {
        callback({ success: false, error: clientError(err) });
      }
    });

    // Leave room
    socket.on('room:leave', async () => {
      const roomCode = requireRoom(socket);
      if (!roomCode) return;

      try {
        // If game is running, player explicitly leaves — kill immediately (no grace period)
        const gameRoom = roomManager.getRoom(roomCode);
        if (gameRoom) {
          gameRoom.handlePlayerLeave(socket.data.userId);
        }

        void socket.leave(`room:${roomCode}`);
        socket.data.activeRoomCode = undefined;
        await removeFromRoom(roomCode, socket.data.userId);
        publishPresence([socket.data.userId], 'in_lobby');
      } catch (err: unknown) {
        logger.error({ err, userId: socket.data.userId }, 'Error leaving room');
      }
    });

    // Ready toggle
    socket.on('room:ready', async (data) => {
      if (!lobbyActionLimiter(socket.id)) return;
      const roomCode = requireRoom(socket);
      if (!roomCode) return;

      const parsed = validateSocket(readySchema, data);
      if (!parsed) return;

      try {
        await lobbyService.setPlayerReady(roomCode, socket.data.userId, parsed.ready);
        io.to(`room:${roomCode}`).emit('room:playerReady', {
          userId: socket.data.userId,
          ready: parsed.ready,
        });
      } catch (err: unknown) {
        socket.emit('error', { message: clientError(err) });
      }
    });

    // Start game
    socket.on('room:start', async () => {
      const roomCode = requireRoom(socket);
      if (!roomCode) return;

      // Prevent double-start — in-memory check for an existing GameRoom
      if (roomManager.getRoom(roomCode)) {
        socket.emit('error', { message: 'Game already starting' });
        return;
      }

      try {
        // Host, readiness, player count and the 'waiting' status are all checked atomically in
        // the start script: they used to be checked on a read taken before it, so a player who
        // un-readied or a host who left in between was started anyway. (audit K3)
        let startedRoom;
        try {
          startedRoom = await lobbyService.startRoom(roomCode, socket.data.userId);
        } catch (err: unknown) {
          if (err instanceof AppError) {
            socket.emit('error', { message: err.message });
            return;
          }
          throw err;
        }
        const room = startedRoom;

        // Load custom map if specified
        let customMap: import('./game/GameState').GameConfig['customMap'];
        if (startedRoom.config.customMapId) {
          const mapData = await customMapsService.getMap(startedRoom.config.customMapId);
          if (!mapData) {
            socket.emit('error', { message: 'Custom map not found' });
            // CAS: only revert if still in 'countdown' (this start attempt's transition). (audit REDIS-RACE-2)
            await lobbyService.updateRoomStatus(roomCode, 'waiting', 'countdown');
            return;
          }
          customMap = {
            width: mapData.mapWidth,
            height: mapData.mapHeight,
            tiles: mapData.tiles,
            spawnPoints: mapData.spawnPoints,
            seed: 0,
          };
          await customMapsService.incrementPlayCount(mapData.id);
        }

        const gameRoom = await roomManager.createGame(startedRoom, customMap);
        gameRoom.setBotsOnlyCallback(async () => {
          await lobbyService.deleteRoom(roomCode);
          broadcastRoomList();
        });
        logger.info({ roomCode, players: room.players.length }, 'Game started');
        broadcastRoomList();

        const playerIds = room.players.map((player) => player.user.id);
        publishPresence(playerIds, 'in_game', { roomCode, gameMode: room.config.gameMode });
        // Back in the (finished) room when the match ends — not "in game" for the whole session.
        // Only players still in the room: anyone who left may be in a campaign by now.
        gameRoom.setFinishedCallback(() => {
          lobbyService
            .getRoom(roomCode)
            .then((current) => { publishPresence(
                (current?.players ?? []).map((p) => p.user.id),
                'in_lobby',
              ); },
            )
            .catch((err) => {
              logger.warn({ err: getErrorMessage(err), roomCode }, 'Post-match presence failed');
            });
        });
      } catch (err) {
        logger.error({ err, roomCode }, 'Failed to start game');
        io.to(`room:${roomCode}`).emit('error', { message: 'Failed to start game' });
        // CAS: only revert if still in 'countdown' (this start attempt's transition). (audit REDIS-RACE-2)
        // Guarded: this runs on the failure path, where Redis is the thing most likely to be
        // unavailable — an unhandled rejection out of a catch block helps nobody.
        // (audit SOCKET-TRYCATCH-1)
        try {
          await lobbyService.updateRoomStatus(roomCode, 'waiting', 'countdown');
        } catch (revertErr: unknown) {
          logger.error(
            { err: getErrorMessage(revertErr), roomCode },
            'Failed to revert room status after a failed start',
          );
        }
      }
    });

    // Restart room (play again)
    socket.on('room:restart', async (callback) => {
      callback = ackOf(callback);
      if (!lobbyActionLimiter(socket.id))
        { callback({ success: false, error: 'Rate limited' }); return; }
      try {
        const roomCode = socket.data.activeRoomCode;
        if (!roomCode) {
          callback({ success: false, error: 'Not in a room' });
          return;
        }

        // A direct restart is the solo "Play Again" (with other humans in the room it goes through
        // the rematch vote). The checks and the reset run atomically in one script: this was a
        // read, checks, then a whole-room SET, so a player who left in between was written back
        // into the room. (audit K4)
        let room;
        try {
          room = await lobbyService.resetFinishedRoom(roomCode, socket.data.userId);
        } catch (err: unknown) {
          if (err instanceof AppError) {
            callback({ success: false, error: err.message });
            return;
          }
          throw err;
        }

        // Clear any pending rematch votes
        const existingVotes = rematchVotes.get(roomCode);
        if (existingVotes) {
          clearTimeout(existingVotes.timeout);
          rematchVotes.delete(roomCode);
        }

        // Clean up finished game room
        roomManager.removeRoom(roomCode);

        // Notify all players in the room
        io.to(`room:${roomCode}`).emit('room:state', room);

        callback({ success: true, room });
        broadcastRoomList();
        publishPresence(
          room.players.map((p) => p.user.id),
          'in_lobby',
          { roomCode },
        );
      } catch (err: unknown) {
        callback({ success: false, error: clientError(err) });
      }
    });

    // Rematch voting
    socket.on('rematch:vote', async (data, callback) => {
      callback = ackOf(callback);
      try {
        const parsed = validateSocket(rematchVoteSchema, data, callback);
        if (!parsed) return;
        const roomCode = requireRoom(socket, callback);
        if (!roomCode) return;

        const room = await lobbyService.getRoom(roomCode);
        if (!room) { callback({ success: false, error: 'Room not found' }); return; }
        if (room.status !== 'finished')
          { callback({ success: false, error: 'Game not finished' }); return; }

        // Atomic get-or-create — no await between check and set prevents race
        let voteState = rematchVotes.get(roomCode);
        if (!voteState) {
          const humanPlayerIds = new Set(
            room.players.filter((p) => p.user.id > 0).map((p) => p.user.id),
          );
          const timeout = setTimeout(() => {
            rematchVotes.delete(roomCode);
            io.to(`room:${roomCode}`).emit('rematch:update', {
              votes: [],
              threshold: Math.floor(humanPlayerIds.size / 2) + 1,
              totalPlayers: humanPlayerIds.size,
            });
          }, REMATCH_VOTE_TIMEOUT_MS);
          voteState = { votes: new Map(), humanPlayerIds, timeout };
          rematchVotes.set(roomCode, voteState);
        }

        if (!voteState.humanPlayerIds.has(socket.data.userId)) {
          callback({ success: false, error: 'Not a player in this game' }); return;
        }

        voteState.votes.set(socket.data.userId, {
          username: socket.data.username,
          vote: parsed.vote,
        });

        const thresholdMet = emitRematchUpdate(roomCode, voteState);
        callback({ success: true });
        if (thresholdMet) await triggerRematch(roomCode);
      } catch (err: unknown) {
        callback({ success: false, error: clientError(err) });
      }
    });

    // Set player team (host only, teams mode)
    socket.on('room:setTeam', async (data) => {
      if (!lobbyActionLimiter(socket.id)) return;
      const roomCode = requireRoom(socket);
      if (!roomCode) return;

      const parsed = validateSocket(setTeamSchema, data);
      if (!parsed) return;

      try {
        const updatedRoom = await lobbyService.setPlayerTeamAsHost(
          roomCode,
          socket.data.userId,
          parsed.userId,
          parsed.team,
        );
        io.to(`room:${roomCode}`).emit('room:state', updatedRoom);
      } catch (err: unknown) {
        socket.emit('error', { message: clientError(err) });
      }
    });

    // Set bot team (host only, teams mode)
    socket.on('room:setBotTeam', async (data) => {
      if (!lobbyActionLimiter(socket.id)) return;
      const roomCode = requireRoom(socket);
      if (!roomCode) return;

      const parsed = validateSocket(setBotTeamSchema, data);
      if (!parsed) return;

      try {
        const updatedRoom = await lobbyService.setBotTeamAsHost(
          roomCode,
          socket.data.userId,
          parsed.botIndex,
          parsed.team,
        );
        io.to(`room:${roomCode}`).emit('room:state', updatedRoom);
      } catch (err: unknown) {
        socket.emit('error', { message: clientError(err) });
      }
    });

    // Game input — hot path, avoid Redis lookup per input
    // Cache the room code on socket data when game starts; cleared on disconnect/leave
    socket.on('game:input', (input) => {
      if (!inputLimiter(socket.id) || !ipInputLimiter(clientIp)) return;

      // Runtime validation — TypeScript types are compile-time only
      if (!isValidPlayerInput(input)) return;

      const roomCode = requireRoom(socket);
      if (!roomCode) return;

      const gameRoom = roomManager.getRoom(roomCode);
      if (gameRoom) {
        gameRoom.handleInput(socket.data.userId, input);
      }
    });

    // In-game emotes
    socket.on('game:emote', async (data) => {
      try {
        const roomCode = requireRoom(socket);
        if (!roomCode) return;

        if (typeof data.emoteId !== 'number' || data.emoteId < 0 || data.emoteId >= EMOTES.length)
          return;

        const emoteMode = await settingsService.getEmoteMode();
        if (!chatModeAllows(emoteMode, socket.data.role)) return;

        const now = Date.now();
        const last = emoteLastUsed.get(socket.data.userId) ?? 0;
        if (now - last < EMOTE_COOLDOWN_MS) return;
        emoteLastUsed.set(socket.data.userId, now);

        io.to(`room:${roomCode}`).emit('game:emote', {
          playerId: socket.data.userId,
          emoteId: data.emoteId,
        });
      } catch (err: unknown) {
        logger.error(
          { err: getErrorMessage(err), userId: socket.data.userId },
          'Error handling game:emote',
        );
      }
    });

    // Spectator chat
    socket.on('game:spectatorChat', async (data) => {
      try {
        const roomCode = requireRoom(socket);
        if (!roomCode) return;
        if (!data || typeof data.message !== 'string') return;

        const message = data.message.trim().slice(0, SPECTATOR_CHAT_MAX_LENGTH);
        if (!message) return;

        const mode = await settingsService.getSpectatorChatMode();
        if (!chatModeAllows(mode, socket.data.role)) return;

        if (!spectatorChatLimiter.isAllowed(socket.id)) return;

        // Verify sender is dead or is admin spectator
        const gameRoom = roomManager.getRoom(roomCode);
        if (gameRoom?.isPlayerAlive(socket.data.userId)) return;

        io.to(`room:${roomCode}`).emit('game:spectatorChat', {
          fromUserId: socket.data.userId,
          fromUsername: socket.data.username,
          role: socket.data.role,
          message,
          timestamp: Date.now(),
        });
      } catch (err: unknown) {
        logger.error(
          { err: getErrorMessage(err), userId: socket.data.userId },
          'Error handling game:spectatorChat',
        );
      }
    });

    // Spectator Game Master action
    socket.on('spectator:action', async (data, callback) => {
      callback = ackOf(callback);
      try {
        const roomCode = requireRoom(socket, callback);
        if (!roomCode) return;
        if (!data?.type || !data.position) {
          callback({ success: false, error: 'Invalid data' }); return;
        }

        const validTypes = ['place_wall', 'trigger_meteor', 'drop_powerup', 'speed_zone'];
        if (!validTypes.includes(data.type)) {
          callback({ success: false, error: 'Invalid action type' }); return;
        }

        if (
          typeof data.position.x !== 'number' ||
          typeof data.position.y !== 'number' ||
          !Number.isInteger(data.position.x) ||
          !Number.isInteger(data.position.y)
        ) {
          callback({ success: false, error: 'Invalid position' }); return;
        }

        // Only eliminated players (spectators) may use spectator actions — check before consuming a
        // rate-limit slot, matching game:spectatorChat. (audit SOCKET-SPECTATOR-1)
        const gameRoom = roomManager.getRoom(roomCode);
        if (gameRoom?.isPlayerAlive(socket.data.userId)) {
          callback({
            success: false,
            error: 'Only eliminated players can use spectator actions',
          }); return;
        }

        // Rate limit
        if (!spectatorActionLimiter.isAllowed(socket.id)) {
          callback({ success: false, error: 'Too many actions' }); return;
        }

        // Global admin toggle
        const enabled = await settingsService.isSpectatorActionsEnabled();
        if (!enabled) {
          callback({ success: false, error: 'Spectator actions are globally disabled' }); return;
        }

        if (!gameRoom) {
          callback({ success: false, error: 'Game not found' }); return;
        }

        const result = gameRoom.handleSpectatorAction(
          socket.data.userId,
          data.type as 'place_wall' | 'trigger_meteor' | 'drop_powerup' | 'speed_zone',
          data.position,
        );

        // No `spectator:actionApplied` broadcast: nothing ever listened for it, and the effect
        // itself reaches every client through the next tick's state. (audit G7)
        callback(result);
      } catch (err: unknown) {
        callback({ success: false, error: clientError(err) });
      }
    });

    // Admin: kick player from room
    socket.on('admin:kick', async (data, callback) => {
      callback = ackOf(callback);
      try {
        if (!adminActionLimiter(socket.id))
          { callback({ success: false, error: 'Rate limited' }); return; }
        if (!isStaff(socket.data.role)) {
          callback({ success: false, error: 'Insufficient permissions' }); return;
        }

        const parsed = validateSocket(adminKickSchema, data, callback);
        if (!parsed) return;

        const gameRoom = roomManager.getRoom(parsed.roomCode);
        if (gameRoom) {
          // A kick is an explicit removal, like room:leave — kill immediately. This used to call
          // handlePlayerDisconnect, which starts the 10 s reconnect grace meant for dropped
          // connections, so a kicked player lingered alive in the match. (audit A12)
          gameRoom.handlePlayerLeave(parsed.userId);
        }

        // Find target socket and notify
        const sockets = await io.in(`room:${parsed.roomCode}`).fetchSockets();
        for (const s of sockets) {
          if (s.data.userId === parsed.userId) {
            s.emit('admin:kicked', { reason: parsed.reason || 'Kicked by admin' });
            s.leave(`room:${parsed.roomCode}`);
            if (s.data.activeRoomCode === parsed.roomCode) s.data.activeRoomCode = undefined;
          }
        }

        await removeFromRoom(parsed.roomCode, parsed.userId);

        await logAdminAction(
          socket.data.userId,
          'kick_player',
          'user',
          parsed.userId,
          JSON.stringify({ roomCode: parsed.roomCode, reason: parsed.reason ?? null }),
        );
        logger.info(
          { admin: socket.data.username, targetUserId: parsed.userId, roomCode: parsed.roomCode },
          'Admin kicked player',
        );
        callback({ success: true });
      } catch (err: unknown) {
        callback({ success: false, error: clientError(err) });
      }
    });

    // Admin: force close room
    socket.on('admin:closeRoom', async (data, callback) => {
      callback = ackOf(callback);
      try {
        if (!adminActionLimiter(socket.id))
          { callback({ success: false, error: 'Rate limited' }); return; }
        if (socket.data.role !== 'admin') {
          callback({ success: false, error: 'Admin access required' }); return;
        }

        const parsed = validateSocket(adminCloseRoomSchema, data, callback);
        if (!parsed) return;

        // Notify all players in the room
        io.to(`room:${parsed.roomCode}`).emit('admin:kicked', { reason: 'Room closed by admin' });

        // Remove all sockets from the room. The Lua leaves are independent per player, so run
        // them concurrently instead of one Redis round-trip after another. (audit E11)
        const sockets = await io.in(`room:${parsed.roomCode}`).fetchSockets();
        await Promise.all(
          sockets.map(async (s) => {
            await lobbyService.leaveRoom(parsed.roomCode, s.data.userId);
            s.leave(`room:${parsed.roomCode}`);
            if (s.data.activeRoomCode === parsed.roomCode) s.data.activeRoomCode = undefined;
          }),
        );

        // Clear any pending rematch votes for this room
        const existingVotes = rematchVotes.get(parsed.roomCode);
        if (existingVotes) {
          clearTimeout(existingVotes.timeout);
          rematchVotes.delete(parsed.roomCode);
        }

        roomManager.removeRoom(parsed.roomCode);
        await lobbyService.deleteRoom(parsed.roomCode);
        broadcastRoomList();

        await logAdminAction(
          socket.data.userId,
          'close_room',
          'room',
          0,
          JSON.stringify({ roomCode: parsed.roomCode, players: sockets.length }),
        );

        logger.info(
          { admin: socket.data.username, roomCode: parsed.roomCode },
          'Admin closed room',
        );
        callback({ success: true });
      } catch (err: unknown) {
        callback({ success: false, error: clientError(err) });
      }
    });

    // Admin: spectate room
    socket.on('admin:spectate', async (data, callback) => {
      callback = ackOf(callback);
      if (!adminRoomLimiter.isAllowed(socket.id))
        { callback({ success: false, error: 'Rate limited' }); return; } // audit B16
      if (!isStaff(socket.data.role)) {
        callback({ success: false, error: 'Insufficient permissions' }); return;
      }

      // The room code went straight into socket.join() with no type check. (audit B16)
      const parsed = validateSocket(adminSpectateSchema, data, callback);
      if (!parsed) return;

      const gameRoom = roomManager.getRoom(parsed.roomCode);
      if (!gameRoom) {
        callback({ success: false, error: 'Game not running in this room' }); return;
      }

      void socket.join(`room:${parsed.roomCode}`);
      logger.info(
        { admin: socket.data.username, roomCode: parsed.roomCode },
        'Admin spectating room',
      );
      // The current state, so the client can open a spectator view (joining the socket room alone
      // showed nothing while streaming 20 Hz state into the admin's lobby).
      callback({ success: true, state: gameRoom.getFullState() });
    });

    socket.on('admin:unspectate', (data) => {
      if (!adminRoomLimiter.isAllowed(socket.id)) return;
      if (!isStaff(socket.data.role)) return;
      const parsed = validateSocket(adminSpectateSchema, data);
      if (!parsed) return;
      // Never pull a player out of their own room.
      if (socket.data.activeRoomCode === parsed.roomCode) return;
      void socket.leave(`room:${parsed.roomCode}`);
    });

    // Admin: send message to room — any existing room, waiting or running. It used to require the
    // admin's socket to be in the room, which only Spectate (running games only) achieved, and it
    // gave no answer, so the admin UI reported success either way.
    socket.on('admin:roomMessage', async (data, callback) => {
      const ack = ackOf(callback);
      if (!adminRoomLimiter.isAllowed(socket.id))
        { ack({ success: false, error: 'Rate limited' }); return; } // audit B16
      if (!isStaff(socket.data.role)) {
        ack({ success: false, error: 'Insufficient permissions' }); return;
      }
      const parsed = validateSocket(adminSpectateSchema, { roomCode: data?.roomCode });
      if (!parsed) { ack({ success: false, error: 'Invalid room code' }); return; }
      if (typeof data.message !== 'string' || !data.message.trim()) {
        ack({ success: false, error: 'Message cannot be empty' }); return;
      }
      const sanitizedMessage = data.message.trim().substring(0, 500);

      try {
        const exists =
          !!roomManager.getRoom(parsed.roomCode) || !!(await lobbyService.getRoom(parsed.roomCode));
        if (!exists) { ack({ success: false, error: 'Room not found' }); return; }

        io.to(`room:${parsed.roomCode}`).emit('admin:roomMessage', {
          message: sanitizedMessage,
          from: socket.data.username,
        });
        await logAdminAction(
          socket.data.userId,
          'room_message',
          'room',
          0,
          JSON.stringify({ roomCode: parsed.roomCode, message: sanitizedMessage }),
        );
        logger.info(
          { admin: socket.data.username, roomCode: parsed.roomCode },
          'Admin sent room message',
        );
        ack({ success: true });
      } catch (err: unknown) {
        ack({ success: false, error: clientError(err) });
      }
    });

    // Simulation: start batch
    socket.on('sim:start', async (config, callback) => {
      callback = ackOf(callback);
      if (socket.data.role !== 'admin') {
        callback({ success: false, error: 'Admin access required' }); return;
      }

      // Same schema as POST /admin/simulations: the socket path used to hand the raw payload to
      // startBatch.
      const parsed = validateSocket(simulationConfigSchema, config, callback);
      if (!parsed) return;
      config = parsed;

      try {
        const mgr = getSimulationManager();
        const result = mgr.startBatch(config, socket.data.userId);
        if ('error' in result) {
          callback({ success: false, error: result.error }); return;
        }

        await logAdminAction(
          socket.data.userId,
          'simulation_start',
          'simulation',
          0,
          JSON.stringify({
            batchId: result.batchId,
            gameMode: config.gameMode,
            totalGames: config.totalGames,
          }),
        );

        if (result.queued) {
          logger.info(
            {
              admin: socket.data.username,
              batchId: result.batchId,
              queuePosition: result.queuePosition,
              totalGames: config.totalGames,
            },
            'Admin queued simulation batch',
          );
          callback({
            success: true,
            batchId: result.batchId,
            queued: true,
            queuePosition: result.queuePosition,
          });
        } else {
          // Progress/result/completed events reach this admin through the `sim:admin` room, which
          // SimulationManager wires for every batch. The three per-socket runner.on() listeners
          // that used to live here closed over the socket and were never removed, pinning both
          // the finished runner (with its full result array) and the disconnected socket for the
          // lifetime of the process. (audit B6)
          logger.info(
            { admin: socket.data.username, batchId: result.batchId, totalGames: config.totalGames },
            'Admin started simulation batch',
          );
          callback({ success: true, batchId: result.batchId });
        }
      } catch (err: unknown) {
        callback({ success: false, error: clientError(err) });
      }
    });

    // Simulation: cancel batch
    socket.on('sim:cancel', async (data, callback) => {
      callback = ackOf(callback);
      if (socket.data.role !== 'admin') {
        callback({ success: false, error: 'Admin access required' }); return;
      }

      try {
        const success = getSimulationManager().cancelBatch(data.batchId);
        if (success) {
          await logAdminAction(
            socket.data.userId,
            'simulation_cancel',
            'simulation',
            0,
            JSON.stringify({ batchId: data.batchId }),
          );
        }
        callback({ success, error: success ? undefined : 'Batch not found or not running' });
      } catch (err: unknown) {
        callback({ success: false, error: clientError(err) });
      }
    });

    // Simulation: spectate
    socket.on('sim:spectate', (data, callback) => {
      callback = ackOf(callback);
      if (socket.data.role !== 'admin') {
        callback({ success: false, error: 'Admin access required' }); return;
      }

      const runner = getSimulationManager().getBatch(data.batchId);
      if (!runner?.isActive()) {
        callback({ success: false, error: 'Batch not found or not running' }); return;
      }

      void socket.join(`sim:${data.batchId}`);

      // Send current game state immediately so spectator can init the scene
      const currentState = runner.getCurrentGameState();
      if (currentState) {
        socket.emit('sim:state', { batchId: data.batchId, state: currentState });
      }

      logger.info(
        { admin: socket.data.username, batchId: data.batchId },
        'Admin spectating simulation',
      );
      callback({ success: true });
    });

    // Simulation: stop spectating
    socket.on('sim:unspectate', (data) => {
      void socket.leave(`sim:${data.batchId}`);
    });

    // Campaign: start level (solo, online co-op, or local co-op)
    socket.on('campaign:start', async (rawData, callback) => {
      callback = ackOf(callback);
      if (!campaignStartLimiter.isAllowed(socket.id)) {
        callback({ success: false, error: 'Too many requests, please wait' }); return;
      }
      // Bounded and typed: the local P2 name was unbounded and the guest colour any type.
      const data = validateSocket(campaignStartSchema, rawData, callback);
      if (!data) return;
      try {
        const campaignManager = getCampaignGameManager();

        // End any existing campaign session IMMEDIATELY — before async operations,
        // to prevent the old game loop from emitting events during the async gap
        if (socket.data.activeCampaignSession) {
          campaignManager.endSession(socket.data.activeCampaignSession);
          socket.data.activeCampaignSession = undefined;
          const campaignRoom = `campaign:${socket.data.userId}`;
          void socket.leave(campaignRoom);
        }

        // Every service used by this handler is resolved once, up front. Two of them
        // (achievements, cosmetics) used to be `await import()`ed inside the per-user completion
        // loop, and buddy was imported and its settings fetched twice per start. (audit E10)
        const [
          campaignService,
          enemyTypeService,
          progressService,
          achievementsService,
          cosmeticsService,
          buddyService,
        ] = await Promise.all([
          import('./services/campaign.js'),
          import('./services/enemy-type.js'),
          import('./services/campaign-progress.js'),
          import('./services/achievements.js'),
          import('./services/cosmetics.js'),
          import('./services/buddy.js'),
        ]);

        const level = await campaignService.getLevel(data.levelId);
        if (!level?.isPublished) {
          callback({ success: false, error: 'Level not found' }); return;
        }
        // The campaign view locks levels, but only client-side. The starting user's progress
        // decides, in co-op too. (audit V11)
        if (!(await progressService.isLevelUnlocked(socket.data.userId, level.id))) {
          callback({ success: false, error: 'Level is locked' }); return;
        }

        // Gather enemy type configs
        const typeIds = [...new Set(level.enemyPlacements.map((e) => Number(e.enemyTypeId)))];
        const enemyTypes = await enemyTypeService.getEnemyTypeConfigs(typeIds);

        // Determine player list based on mode
        const userIds: number[] = [socket.data.userId];
        const usernames: string[] = [socket.data.username];
        let partnerSocket: typeof socket | null = null;
        // Fetched once here and reused for the buddy's colour below. (audit E10)
        const buddySettings = data.buddyMode
          ? await buddyService.getBuddySettings(socket.data.userId)
          : null;

        if (data.coopMode) {
          // Online co-op: party-based
          if (!socket.data.activePartyId) {
            callback({ success: false, error: 'Must be in a party for online co-op' }); return;
          }
          const party = await partyService.getParty(socket.data.activePartyId);
          if (!party || party.members.length !== 2) {
            callback({ success: false, error: 'Party must have exactly 2 members' }); return;
          }
          if (party.leaderId !== socket.data.userId) {
            callback({ success: false, error: 'Only the party leader can start co-op' }); return;
          }
          const partner = party.members.find((m) => m.userId !== socket.data.userId);
          if (!partner) {
            callback({ success: false, error: 'Partner not found in party' }); return;
          }

          // Find partner's socket
          const partnerSockets = await io.in(`user:${partner.userId}`).fetchSockets();
          if (partnerSockets.length === 0) {
            callback({ success: false, error: 'Partner is not connected' }); return;
          }
          partnerSocket = partnerSockets[0] as unknown as typeof socket;

          userIds.push(partner.userId);
          usernames.push(partner.username);
        } else if (data.localCoopMode && data.localP2) {
          // Local co-op: P2 from same client
          let p2Id: number;
          let p2Username: string;
          if (data.localP2.userId && data.localP2.userId > 0 && data.localP2.token) {
            // Real user — verify token to prevent userId spoofing
            const verified = verifyLocalCoopSocketToken(data.localP2.token);
            if (verified && verified.userId === data.localP2.userId) {
              p2Id = verified.userId;
              p2Username = verified.username;
            } else {
              // Invalid token — fall back to guest
              p2Id = -(1000 + (Date.now() % 10000));
              p2Username = data.localP2.username;
            }
          } else {
            p2Id = -(1000 + (Date.now() % 10000));
            p2Username = data.localP2.username;
          }
          userIds.push(p2Id);
          usernames.push(p2Username);
        } else if (data.buddyMode && buddySettings) {
          // Buddy mode: P2 is an invulnerable support character
          const buddyId = -(2000 + (Date.now() % 10000));
          userIds.push(buddyId);
          usernames.push(buddySettings.name);
        }

        const isCoopMode = userIds.length > 1 && !data.buddyMode;
        const campaignRoom = `campaign:${socket.data.userId}`;

        // Get carried powerups if level supports carry-over (use P1's powerups)
        let carriedPowerups = null;
        if (level.carryOverPowerups) {
          const userState = await progressService.getUserState(socket.data.userId);
          carriedPowerups = userState.carriedPowerups;
        }

        // Record attempt for all real (positive ID) players
        for (const uid of userIds) {
          if (uid > 0) {
            await progressService.recordAttempt(uid, level.id);
            await progressService.updateCurrentLevel(uid, level.worldId, level.id);
          }
        }

        const nextLevelId = await campaignService.getNextLevel(level.id);

        // Fetch world for theme (also used for replay recording below)
        const world = await campaignService.getWorld(level.worldId);
        const worldTheme = world?.theme || 'classic';

        // Emit helper: broadcast to campaign room (both players) or single socket
        const campaignBroadcast = io.to(campaignRoom);
        const emitToCampaign = <E extends keyof ServerToClientEvents>(
          event: E,
          ...args: Parameters<ServerToClientEvents[E]>
        ) => {
          (campaignBroadcast.emit as (...a: unknown[]) => void)(event, ...args);
        };

        const game = campaignManager.startLevel(
          userIds,
          usernames,
          level,
          enemyTypes,
          {
            onStateUpdate: (state) => {
              emitToCampaign('campaign:state', state);
            },
            onTickEvents: (events) => {
              for (const thrown of events.bombThrown) {
                emitToCampaign('game:bombThrown', thrown);
              }
              for (const explosion of events.explosions) {
                emitToCampaign('game:explosion', explosion);
              }
              for (const pickup of events.powerupCollected) {
                emitToCampaign('game:powerupCollected', pickup);
              }
            },
            onPlayerDied: (playerId, livesRemaining, respawnPosition) => {
              emitToCampaign('campaign:playerDied', { playerId, livesRemaining, respawnPosition });
            },
            onEnemyDied: (enemyId, position, isBoss) => {
              emitToCampaign('campaign:enemyDied', { enemyId, position, isBoss });
            },
            onExitOpened: (position) => {
              emitToCampaign('campaign:exitOpened', { position });
            },
            onPlayerLockedIn: (playerId, position) => {
              emitToCampaign('campaign:playerLockedIn', { playerId, position });
            },
            onLevelComplete: async (timeSeconds, deaths, carried) => {
              // Persist P1's power-ups so a carryOverPowerups level can pick them up next time.
              // updateCarriedPowerups had no call sites at all, so campaign_user_state's
              // carried_powerups was always null and the carry-over never happened.
              // (audit CARRYOVER-1)
              if (socket.data.userId > 0 && !game.hasDeparted(socket.data.userId)) {
                try {
                  await progressService.updateCarriedPowerups(socket.data.userId, carried);
                } catch (err) {
                  logger.warn(
                    { err: getErrorMessage(err), userId: socket.data.userId },
                    'Failed to persist carried power-ups',
                  );
                }
              }

              // Record completion for all real players. Stars are per user — recordCompletion
              // compares this run against each player's own best — so each real player is told
              // their own count on their `user:` room. A single `stars` variable overwritten per
              // loop iteration used to send both co-op players (and the replay) the LAST
              // player's count. (audit A13)
              const starsByUser = new Map<number, number>();
              for (const uid of userIds) {
                if (uid > 0 && !game.hasDeparted(uid)) {
                  starsByUser.set(
                    uid,
                    await progressService.recordCompletion(
                      uid,
                      level.id,
                      timeSeconds,
                      deaths,
                      level.parTime,
                    ),
                  );
                }
              }
              if (starsByUser.size === 0) {
                emitToCampaign('campaign:levelComplete', {
                  levelId: level.id,
                  timeSeconds,
                  stars: 0,
                  nextLevelId,
                });
              } else {
                for (const [uid, stars] of starsByUser) {
                  io.to(`user:${uid}`).emit('campaign:levelComplete', {
                    levelId: level.id,
                    timeSeconds,
                    stars,
                    nextLevelId,
                  });
                }
              }
              // The replay record is P1's (userId column), so it carries the first real user's stars.
              const stars = starsByUser.size > 0 ? [...starsByUser.values()][0] : 0;

              // Evaluate campaign achievements for all real players
              for (const uid of userIds) {
                if (uid <= 0 || game.hasDeparted(uid)) continue;
                try {
                  const userState = await progressService.getUserState(uid);
                  const totalStars = userState.totalStars;
                  // evaluateAfterCampaign already runs checkCampaignStarUnlocks; the direct call
                  // that used to follow it here did the same work a second time. (audit E10)
                  const unlocked = await achievementsService.evaluateAfterCampaign(uid, totalStars);
                  if (unlocked.achievements.length > 0) {
                    io.to(`user:${uid}`).emit('achievement:unlocked', unlocked);
                  }
                } catch (achErr) {
                  logger.error(
                    { err: achErr, userId: uid },
                    'Failed to evaluate campaign achievements',
                  );
                }
              }

              // Save campaign replay
              const replayResult = game.finalizeReplay('completed');
              if (replayResult) {
                replayService
                  .saveCampaignReplayRecord({
                    sessionId: replayResult.sessionId,
                    userId: socket.data.userId,
                    levelId: level.id,
                    duration: timeSeconds,
                    result: 'completed',
                    stars,
                    coopMode: isCoopMode,
                    buddyMode: !!data.buddyMode,
                    filename: replayResult.filename,
                  })
                  .catch((err) => { logger.error({ err }, 'Failed to save campaign replay record'); });
              }

              // Clean up sessions
              if (partnerSocket) {
                partnerSocket.data.activeCampaignSession = undefined;
                void partnerSocket.leave(campaignRoom);
              }
              socket.data.activeCampaignSession = undefined;
              void socket.leave(campaignRoom);
              campaignManager.endSession(game.sessionId);
              publishPresence(
                userIds.filter((uid) => !game.hasDeparted(uid)),
                'in_lobby',
              );
            },
            onGameOver: (reason) => {
              emitToCampaign('campaign:gameOver', { levelId: level.id, reason });

              // Save campaign replay
              const replayResult = game.finalizeReplay('failed');
              if (replayResult) {
                replayService
                  .saveCampaignReplayRecord({
                    sessionId: replayResult.sessionId,
                    userId: socket.data.userId,
                    levelId: level.id,
                    duration: 0,
                    result: 'failed',
                    stars: 0,
                    coopMode: isCoopMode,
                    buddyMode: !!data.buddyMode,
                    filename: replayResult.filename,
                  })
                  .catch((err) => { logger.error({ err }, 'Failed to save campaign replay record'); });
              }

              if (partnerSocket) {
                partnerSocket.data.activeCampaignSession = undefined;
                void partnerSocket.leave(campaignRoom);
              }
              socket.data.activeCampaignSession = undefined;
              void socket.leave(campaignRoom);
              campaignManager.endSession(game.sessionId);
              publishPresence(
                userIds.filter((uid) => !game.hasDeparted(uid)),
                'in_lobby',
              );
            },
          },
          carriedPowerups,
          data.buddyMode,
          worldTheme,
          !!data.localCoopMode,
        );

        // EnemyTypeEntry[] (id + config): the replay metadata and the co-op partner's textures are
        // both keyed by enemy type id.
        const enemyTypeEntries = Array.from(enemyTypes.entries()).map(([id, config]) => ({
          id,
          name: '',
          description: '',
          config,
          isBoss: config.isBoss,
          createdAt: '',
        }));

        // Enable replay recording if recordings are enabled
        if (await settingsService.isRecordingEnabled()) {
          game.enableReplayRecording({
            levelId: level.id,
            levelName: level.name,
            worldId: level.worldId,
            worldName: world?.name ?? 'Unknown',
            coopMode: isCoopMode,
            buddyMode: data.buddyMode,
            theme: worldTheme,
            enemyTypes: enemyTypeEntries,
            lives: level.lives,
            winCondition: level.winCondition,
            timeLimit: level.timeLimit,
          });
        }

        // Join campaign room
        void socket.join(campaignRoom);
        socket.data.activeCampaignSession = game.sessionId;

        if (partnerSocket) {
          void partnerSocket.join(campaignRoom);
          partnerSocket.data.activeCampaignSession = game.sessionId;
        }

        // Build level summary for client
        const levelSummary = {
          id: level.id,
          worldId: level.worldId,
          name: level.name,
          description: level.description,
          sortOrder: level.sortOrder,
          mapWidth: level.mapWidth,
          mapHeight: level.mapHeight,
          winCondition: level.winCondition,
          lives: level.lives,
          timeLimit: level.timeLimit,
          parTime: level.parTime,
          enemyCount: level.enemyPlacements.length,
          isPublished: level.isPublished,
        };

        game.start();

        // Load cosmetics for human players in campaign
        const humanCosmeticIds = userIds.filter((id) => id > 0);
        if (humanCosmeticIds.length > 0) {
          try {
            const cosmeticsMap = await cosmeticsService.getPlayerCosmeticsForGame(humanCosmeticIds);
            for (const [uid, cosData] of cosmeticsMap) {
              const player = game.getPlayer(uid);
              if (player) player.cosmetics = cosData;
            }
          } catch (err) {
            // Non-critical: the level still starts with default looks — but say so. (audit B17)
            logger.warn(
              { err: getErrorMessage(err), userIds: humanCosmeticIds },
              'Failed to load campaign cosmetics',
            );
          }
        }

        // Apply guest P2 color as cosmetic
        if (data.localCoopMode && data.localP2?.guestColor !== undefined && userIds.length > 1) {
          const p2Id = userIds[1];
          if (p2Id < 0) {
            const player = game.getPlayer(p2Id);
            if (player) player.cosmetics = { colorHex: data.localP2.guestColor };
          }
        }

        // Apply buddy color as cosmetic
        if (data.buddyMode && buddySettings && userIds.length > 1) {
          const buddyId = userIds[1];
          const player = game.getPlayer(buddyId);
          if (player) {
            const colorNum = parseInt(buddySettings.color.replace('#', ''), 16);
            player.cosmetics = { colorHex: colorNum };
          }
        }

        publishPresence(userIds, 'in_campaign');

        // Build initial state
        const campaignState: CampaignGameState = {
          gameState: game.getGameState().toState(),
          enemies: Array.from(game.getEnemies().values()).map((e) => e.toState()),
          lives: game.getLives(),
          maxLives: game.getMaxLives(),
          levelId: level.id,
          exitOpen: false,
          coopMode: isCoopMode,
          buddyMode: data.buddyMode || undefined,
          theme: worldTheme !== 'classic' ? worldTheme : undefined,
        };
        const initialState = {
          state: campaignState,
          level: levelSummary,
        };

        callback({ success: true });
        socket.emit('campaign:gameStart', initialState);

        // Send coopStart to partner (online co-op only)
        if (partnerSocket) {
          // Entries, not bare configs: the partner's texture generator is keyed by type id and
          // threw on configs without one.
          partnerSocket.emit('campaign:coopStart', {
            state: initialState.state,
            level: levelSummary,
            enemyTypes: enemyTypeEntries,
          });
        }

        logger.info(
          {
            levelId: level.id,
            levelName: level.name,
            coopMode: isCoopMode,
            playerCount: userIds.length,
          },
          'Campaign level started',
        );
      } catch (err) {
        logger.error({ err }, 'Campaign start error');
        callback({ success: false, error: clientError(err) });
      }
    });

    // Campaign: player input
    socket.on('campaign:input', (input) => {
      if (!campaignInputLimiter(socket.id)) return; // audit RATE-1
      if (!isValidPlayerInput(input)) return;
      const sessionId = socket.data.activeCampaignSession;
      if (!sessionId) return;
      const game = getCampaignGameManager().getSession(sessionId);
      if (!game) return;

      // A socket drives its own player. Only the owner of a local co-op or buddy session may also
      // send for the second character, which shares their client.
      let userId = socket.data.userId;
      if (input.playerId !== undefined && input.playerId !== socket.data.userId) {
        const drivesSecond =
          (game.localCoop || game.buddyMode) &&
          game.userIds[0] === socket.data.userId &&
          game.userIds.includes(input.playerId);
        if (!drivesSecond) return;
        userId = input.playerId;
      }
      if (!game.userIds.includes(userId)) return;

      getCampaignGameManager().handleInput(sessionId, userId, input);
    });

    // Campaign: pause (either player can pause for both). Both players are told, so a co-op
    // partner gets the pause menu instead of a silently frozen level.
    socket.on('campaign:pause', (callback) => {
      callback = ackOf(callback);
      if (!campaignPauseLimiter.isAllowed(socket.id)) { callback({ success: false }); return; }
      const sessionId = socket.data.activeCampaignSession;
      if (!sessionId) { callback({ success: false }); return; }
      const manager = getCampaignGameManager();
      const ok = manager.pauseSession(sessionId);
      callback({ success: ok });
      const game = manager.getSession(sessionId);
      if (ok && game)
        io.to(`campaign:${game.userIds[0]}`).emit('campaign:pauseState', { paused: true });
    });

    // Campaign: resume (either player can resume)
    socket.on('campaign:resume', (callback) => {
      callback = ackOf(callback);
      if (!campaignPauseLimiter.isAllowed(socket.id)) { callback({ success: false }); return; }
      const sessionId = socket.data.activeCampaignSession;
      if (!sessionId) { callback({ success: false }); return; }
      const manager = getCampaignGameManager();
      const ok = manager.resumeSession(sessionId);
      callback({ success: ok });
      const game = manager.getSession(sessionId);
      if (ok && game)
        io.to(`campaign:${game.userIds[0]}`).emit('campaign:pauseState', { paused: false });
    });

    // Campaign: quit
    socket.on('campaign:quit', () => {
      const sessionId = socket.data.activeCampaignSession;
      if (!sessionId) return;

      const campaignManager = getCampaignGameManager();
      const game = campaignManager.getSession(sessionId);

      if (game?.coopMode) {
        // Co-op: remove this player, notify partner (removal also resumes a paused level)
        campaignManager.removePlayer(sessionId, socket.data.userId);
        const campaignRoom = `campaign:${game.userIds[0]}`;
        socket.to(campaignRoom).emit('campaign:partnerLeft', { reason: 'quit' });
        socket.to(campaignRoom).emit('campaign:pauseState', { paused: false });
        void socket.leave(campaignRoom);
      } else {
        campaignManager.endSession(sessionId);
      }

      socket.data.activeCampaignSession = undefined;
      publishPresence([socket.data.userId], 'in_lobby');
    });

    // Buddy mode input — routed through campaign:input with playerId (same as local co-op)

    // ---- Open World events ----
    socket.on('openworld:join', (_data, callback) => {
      callback = ackOf(callback);
      if (
        !openWorldJoinLimiter.isAllowed(socket.id) ||
        !openWorldJoinIpLimiter.isAllowed(clientIp)
      ) {
        callback({ success: false, error: 'Rate limited' }); return;
      }
      if (!openWorldManager.isEnabled()) {
        callback({ success: false, error: 'Open world is not available' }); return;
      }

      const isGuest = socket.data.isGuest === true;
      // Unauthenticated input: type-check, strip and cap it before it is stored on the player
      // and re-broadcast in every state frame. '' lets the manager generate a Guest_… name.
      // (audit B2)
      const result = openWorldManager.handleJoin(
        socket.id,
        socket.data.userId,
        isGuest ? sanitizeGuestUsername(_data?.username) : socket.data.username,
        isGuest,
      );

      if (result.success) {
        void socket.join('openworld');
        socket.data.inOpenWorld = true;
        if (isGuest && result.playerId !== undefined && result.username) {
          socket.data.userId = result.playerId;
          socket.data.username = result.username;
        }
      }

      callback({
        success: result.success,
        playerId: result.playerId,
        username: result.username,
        isGuest: isGuest || undefined,
        state: result.state,
        error: result.error,
        // Carried in the ack because the client's scenes (and their listeners) only come up a
        // frame later — a broadcast sent right now can land before anyone is listening.
        info: result.success
          ? {
              roundNumber: openWorldManager.getStatus().roundNumber,
              leaderboard: openWorldManager.getLeaderboard(),
            }
          : undefined,
      });

      // Everyone already in the world sees the new player count + board right away
      if (result.success) {
        openWorldManager.broadcastInfo();
      }
    });

    socket.on('openworld:leave', () => {
      if (socket.data.inOpenWorld) {
        openWorldManager.handleLeave(socket.id);
        void socket.leave('openworld');
        socket.data.inOpenWorld = false;
      }
    });

    socket.on('openworld:input', (input) => {
      // Rate-limit + validate to match game:input — this path is guest-accessible. (audit RATE-2, OWRLD-1)
      if (!openWorldInputLimiter(socket.id)) return;
      if (!isValidPlayerInput(input)) return;
      if (socket.data.inOpenWorld) {
        openWorldManager.handleInput(socket.id, input);
      }
    });

    // Disconnect
    socket.on('disconnect', async () => {
      logger.info({ userId: socket.data.userId }, 'Socket disconnected');

      // Wrap the whole handler: its awaits (party disconnect, room lookup/leave) could otherwise
      // reject as an unhandled rejection on this critical path. (audit ERR-004)
      try {
        // Open world cleanup
        if (socket.data.inOpenWorld) {
          openWorldManager.handleLeave(socket.id);
          socket.data.inOpenWorld = false;
        }

        // Guest connections skip room/lobby/friend cleanup
        if (socket.data.isGuest) {
          removeSocket(socket.id);
          guestRejectLogLimiter.remove(socket.id);
          openWorldJoinLimiter.remove(socket.id);
          return;
        }

        removeSocket(socket.id);
        cleanupFriendLimiters(socket.id);
        cleanupPartyLimiters(socket.id);
        cleanupLobbyLimiters(socket.id);
        cleanupDMLimiters(socket.id);
        spectatorChatLimiter.remove(socket.id);
        spectatorActionLimiter.remove(socket.id);
        guestRejectLogLimiter.remove(socket.id);
        campaignStartLimiter.remove(socket.id); // audit E10
        campaignPauseLimiter.remove(socket.id);
        lobbySubscribeLimiter.remove(socket.id); // audit B16
        adminRoomLimiter.remove(socket.id); // audit B16
        openWorldJoinLimiter.remove(socket.id);
        // Capture before clearing: the room-cleanup block further down reads this, and clearing it
        // first made its `||` dead, forcing a Redis lookup every disconnect — and if the
        // `player:<id>:room` key had expired during a long session, that lookup returned null and
        // the player was never removed from the room at all, leaving a ghost. (audit DISCONNECT-ROOM-1)
        const disconnectRoomCode = socket.data.activeRoomCode;
        socket.data.activeRoomCode = undefined;

        // Room, party and presence belong to the account, not the socket: only release what no other
        // tab of this user still holds. (Closing a second tab used to evict the user from the room
        // the first tab was in — or kill them 10 s into a running match — drop their party and mark
        // them offline.) The Redis fallback is only for the last tab.
        const others = otherSocketsOf(socket.data.userId, socket.id);
        const lastTab = others.length === 0;
        const roomCode =
          disconnectRoomCode ??
          (lastTab ? await lobbyService.getPlayerRoom(socket.data.userId) : null);
        const roomHeldElsewhere =
          !!roomCode && others.some((s) => s.data.activeRoomCode === roomCode);

        // The disconnecting player no longer counts toward the room's rematch vote
        if (roomCode && !roomHeldElsewhere) dropRematchVoter(roomCode, socket.data.userId);

        if (lastTab) {
          emoteLastUsed.delete(socket.data.userId);
          // Remove presence and notify friends offline
          presenceService.removePresence(socket.data.userId).catch((err) => {
            logger.warn({ err: getErrorMessage(err) }, 'Presence update failed');
          });
          void notifyFriendsOffline(io, socket.data.userId);
        }

        // Party: unless another tab is still in it, leave after a grace period, so a refresh or a
        // short drop keeps the party (restoreSession rejoins it). (audit K5)
        const partyId = socket.data.activePartyId;
        if (partyId && !others.some((s) => s.data.activePartyId === partyId)) {
          schedulePartyLeave(io, socket.data.userId, partyId);
        }

        // Clean up campaign session
        if (socket.data.activeCampaignSession) {
          const campaignManager = getCampaignGameManager();
          const game = campaignManager.getSession(socket.data.activeCampaignSession);

          if (game?.coopMode) {
            // Co-op: remove this player, notify partner, keep game alive
            campaignManager.removePlayer(socket.data.activeCampaignSession, socket.data.userId);
            const campaignRoom = `campaign:${game.userIds[0]}`;
            io.to(campaignRoom).emit('campaign:partnerLeft', { reason: 'disconnected' });
            io.to(campaignRoom).emit('campaign:pauseState', { paused: false });
          } else {
            campaignManager.endSession(socket.data.activeCampaignSession);
          }
          socket.data.activeCampaignSession = undefined;
        }

        if (roomCode && !roomHeldElsewhere) {
          const gameRoom = roomManager.getRoom(roomCode);
          if (gameRoom?.isRunning()) {
            // Game is running — start grace period, do NOT remove from room yet
            // Player stays in lobby room list so they can reconnect
            gameRoom.handlePlayerDisconnect(socket.data.userId);
          } else {
            // No active game — leave room normally
            await removeFromRoom(roomCode, socket.data.userId);
          }
        }
      } catch (err) {
        logger.error(
          { err: getErrorMessage(err), userId: socket.data.userId },
          'Disconnect handler error',
        );
      }
    });

    // Last, and deliberately not awaited: every listener above — including `disconnect` — is now
    // registered in the same synchronous tick as `connection`, so no Redis failure in here can
    // leave the socket inert. (audit SOCKET-CONNECT-ORDER-1)
    void restoreSession(socket);
  });

  // Periodic cleanup of finished game rooms and finished simulation runners. SimulationManager
  // .cleanup() had no production caller, so every completed batch — full result array included —
  // stayed in memory until restart. (audit B6)
  const cleanupInterval = setInterval(() => {
    roomManager.cleanup();
    getSimulationManager().cleanup();
    // Keyed by client IP, not socket, so no disconnect ever removed an entry: one per IP forever.
    openWorldJoinIpLimiter.cleanup();
  }, ROOM_CLEANUP_INTERVAL_MS);

  // Keep presence alive for everyone currently connected. Presence keys expire after 120s so an
  // unclean disconnect stops showing a user as online, but setPresence only ran on state
  // transitions — so anyone in a match or campaign level longer than two minutes went "offline"
  // to their friends while still playing. (audit PRESENCE-TTL-1)
  const presenceInterval = setInterval(() => {
    const userIds = new Set<number>();
    const partyIds = new Set<string>();
    for (const s of io.sockets.sockets.values()) {
      if (!s.data.isGuest && s.data.userId > 0) userIds.add(s.data.userId);
      if (s.data.activePartyId) partyIds.add(s.data.activePartyId);
    }
    presenceService.refreshPresenceBatch([...userIds]).catch((err) => {
      logger.warn({ err: getErrorMessage(err) }, 'Presence heartbeat failed');
    });
    // Party keys carry a 1 h TTL that was only refreshed on membership changes, so a party that
    // simply played together for an hour expired under its members. (audit K6)
    partyService.touchParties([...partyIds]).catch((err) => {
      logger.warn({ err: getErrorMessage(err) }, 'Party heartbeat failed');
    });
  }, PRESENCE_HEARTBEAT_MS);

  // Initialize open world manager
  openWorldManager.init(io).catch((err) => {
    logger.error({ err }, 'Failed to initialize open world manager');
  });

  // Clear cleanup interval on server shutdown
  const shutdown = () => {
    clearInterval(cleanupInterval);
    clearInterval(presenceInterval);
    openWorldManager.shutdown().catch((err: unknown) => {
      logger.error({ err: getErrorMessage(err) }, 'Open world shutdown failed');
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  return io;
}
