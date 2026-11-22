import { Server } from 'socket.io';
import {
  Room,
  GameState,
  PlayerInput,
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData,
  HAZARD_TILE_TYPES,
  MAP_EVENT_TYPES,
  PUZZLE_TILE_CATEGORIES,
} from '@blast-arena/shared';
import {
  GAME_MODES,
  MAX_SPEED,
  TICK_RATE,
  BOT_NAMES,
  calculateXpGained,
  getLevelForXp,
  getXpForLevel,
  getXpToNextLevel,
  XpUpdateResult,
} from '@blast-arena/shared';

type TypedServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;
import { GameStateManager, GameConfig } from './GameState';
import { GameLoop } from './GameLoop';
import type { RowDataPacket } from 'mysql2';
import { execute, withTransaction } from '../db/connection';
import { logger } from '../utils/logger';
import { GameLogger } from '../utils/gameLogger';
import { ReplayRecorder } from '../utils/replayRecorder';
import * as lobbyService from '../services/lobby';
import * as settingsService from '../services/settings';
import * as cosmeticsService from '../services/cosmetics';
import * as eloService from '../services/elo';
import * as achievementsService from '../services/achievements';
import * as challengesService from '../services/challenges';

const DISCONNECT_GRACE_TICKS = 200; // 10 seconds at 20 tps
const BOT_ONLY_TICK_RATE = 100; // 5x speed when only bots remain

/** Row shape for the post-game `SELECT user_id, total_xp, level FROM user_stats` query */
interface UserStatsXpRow extends RowDataPacket {
  user_id: number;
  total_xp: number;
  level: number;
}

export class GameRoom {
  public readonly code: string;
  private io: TypedServer;
  private room: Room;
  private gameState: GameStateManager;
  private gameLoop: GameLoop;
  private matchId: number | null = null;
  private replayRecorder: ReplayRecorder | null = null;
  private disconnectedPlayers: Map<number, number> = new Map(); // playerId -> tick when disconnected
  /**
   * Humans who left for good — an explicit leave, or a disconnect whose grace period expired.
   *
   * Needed because neither is distinguishable after the fact: grace expiry kills the player but
   * leaves them in `gameState.players`, exactly like a player killed in normal play. A match is
   * abandoned only if every human is in here. (audit MATCH-ABORTED-1)
   */
  private departedHumans: Set<number> = new Set();
  private onBotsOnly: (() => void) | null = null;
  private onFinished: (() => void) | null = null;

  constructor(io: TypedServer, room: Room, customMap?: GameConfig['customMap']) {
    this.code = room.code;
    this.io = io;
    this.room = room;

    const modeConfig = GAME_MODES[room.config.gameMode];

    this.gameState = new GameStateManager({
      mapWidth: room.config.mapWidth || modeConfig.defaultMapWidth,
      mapHeight: room.config.mapHeight || modeConfig.defaultMapHeight,
      mapSeed: room.config.mapSeed,
      gameMode: room.config.gameMode,
      hasZone: modeConfig.hasZone || false,
      roundTime: room.config.roundTime || modeConfig.roundTimeSeconds,
      wallDensity: room.config.wallDensity ?? 0.65,
      enabledPowerUps: room.config.enabledPowerUps,
      powerUpDropRate: room.config.powerUpDropRate ?? 0.3,
      friendlyFire: room.config.friendlyFire ?? true,
      botDifficulty: room.config.botDifficulty ?? 'normal',
      reinforcedWalls: room.config.reinforcedWalls ?? false,
      enableMapEvents: room.config.enableMapEvents ?? false,
      enabledMapEvents: room.config.enableMapEvents
        ? room.config.selectedMapEvents?.length
          ? room.config.selectedMapEvents
          : [...MAP_EVENT_TYPES]
        : [],
      hazardTiles: room.config.hazardTiles
        ? room.config.selectedHazardTiles?.length
          ? room.config.selectedHazardTiles
          : [...HAZARD_TILE_TYPES]
        : [],
      puzzleTiles: room.config.puzzleTiles
        ? room.config.selectedPuzzleTiles?.length
          ? room.config.selectedPuzzleTiles
          : [...PUZZLE_TILE_CATEGORIES]
        : [],
      botAiId: room.config.botAiId,
      enableSpectatorActions: room.config.enableSpectatorActions ?? false,
      customMap,
    });

    // Add human players
    let playerIndex = 0;
    room.players.forEach((rp) => {
      // Use pre-assigned team from lobby if set, otherwise round-robin
      const team = modeConfig.teamsCount
        ? rp.team !== null && rp.team !== undefined
          ? rp.team
          : playerIndex % modeConfig.teamsCount
        : null;
      this.gameState.addPlayer(rp.user.id, rp.user.username, team, false);
      playerIndex++;
    });

    // Add bots (capped so total doesn't exceed maxPlayers)
    const botCount = Math.min(
      room.config.botCount || 0,
      room.config.maxPlayers - room.players.length,
    );
    const botTeams = room.config.botTeams || [];
    for (let i = 0; i < botCount; i++) {
      const botId = -(i + 1); // Negative IDs for bots
      const botName = BOT_NAMES[i % BOT_NAMES.length];
      // Use pre-assigned bot team if set, otherwise round-robin
      const team = modeConfig.teamsCount
        ? botTeams[i] !== null && botTeams[i] !== undefined
          ? botTeams[i]!
          : playerIndex % modeConfig.teamsCount
        : null;
      this.gameState.addPlayer(botId, botName, team, true);
      playerIndex++;
    }

    // Sudden Death: boost all players with max stats
    if (room.config.gameMode === 'sudden_death') {
      for (const player of this.gameState.players.values()) {
        player.maxBombs = 8;
        player.fireRange = 8;
        player.speed = MAX_SPEED;
        player.hasKick = true;
      }
    }

    // Cosmetics are loaded in start() to ensure they're ready before game:start broadcast

    // Replay recorder for game replay (conditional on room config)
    if (room.config.recordGame !== false) {
      this.replayRecorder = new ReplayRecorder(
        room.code,
        room.config.gameMode,
        this.gameState.toState(),
      );
    }

    // Game logger for detailed analysis
    this.gameState.gameLogger = new GameLogger(
      room.code,
      room.config.gameMode,
      room.players.length + botCount,
    );
    if (this.replayRecorder) {
      this.gameState.gameLogger.replayRecorder = this.replayRecorder;
    }
    // Log player roster
    for (const p of this.gameState.players.values()) {
      this.gameState.gameLogger.log('player', {
        id: p.id,
        name: p.username,
        isBot: p.isBot,
        team: p.team,
        spawn: p.position,
      });
    }
    this.gameState.gameLogger.log('config', {
      mapSize: `${this.gameState.map.width}x${this.gameState.map.height}`,
      seed: this.gameState.map.seed,
      botDifficulty: room.config.botDifficulty ?? 'normal',
      wallDensity: room.config.wallDensity,
      roundTime: room.config.roundTime,
      friendlyFire: room.config.friendlyFire,
    });

    this.gameLoop = new GameLoop(
      this.gameState,
      (serialize) => this.broadcastState(serialize()),
      () => this.onGameOver(),
    );
  }

  async start(): Promise<void> {
    // Create match record in DB
    try {
      const result = await execute(
        `INSERT INTO matches (room_code, game_mode, map_seed, map_width, map_height, max_players, custom_map_id, status, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'playing', NOW())`,
        [
          this.code,
          this.room.config.gameMode,
          this.gameState.map.seed,
          this.gameState.map.width,
          this.gameState.map.height,
          this.room.config.maxPlayers,
          this.room.config.customMapId ?? null,
        ],
      );
      this.matchId = result.insertId;
      this.replayRecorder?.setMatchId(this.matchId);

      // Insert match_players (skip bots) — one multi-row statement, this sits on the game-start
      // latency path before game:start is broadcast. (audit GAME-END-BATCH-1)
      const humans = [...this.gameState.players.values()].filter((p) => !p.isBot);
      if (humans.length > 0) {
        await execute(
          `INSERT INTO match_players (match_id, user_id, team) VALUES ${humans
            .map(() => '(?, ?, ?)')
            .join(', ')}`,
          humans.flatMap((p) => [this.matchId, p.id, p.team]),
        );
      }
    } catch (err) {
      logger.error({ err }, 'Failed to create match record');
    }

    // Load cosmetics for human players before broadcasting initial state
    try {
      const humanIds = this.room.players.map((rp) => rp.user.id);
      const cosmeticsMap = await cosmeticsService.getPlayerCosmeticsForGame(humanIds);
      for (const [userId, cosmeticData] of cosmeticsMap) {
        const player = this.gameState.players.get(userId);
        if (player) player.cosmetics = cosmeticData;
      }
    } catch (err) {
      logger.error({ err }, 'Failed to load player cosmetics');
    }

    // Broadcast initial state
    const initialState = this.gameState.toState();
    logger.info(
      {
        code: this.code,
        mode: this.room.config.gameMode,
        mapSize: `${initialState.map.width}x${initialState.map.height}`,
        playerCount: initialState.players.length,
        players: initialState.players.map((p) => ({
          id: p.id,
          name: p.username,
          pos: p.position,
          alive: p.alive,
        })),
        hasZone: !!initialState.zone,
        status: initialState.status,
      },
      'Broadcasting game:start',
    );

    // Check how many sockets are in this room
    const roomSockets = this.io.sockets.adapter.rooms.get(`room:${this.code}`);
    logger.info({ code: this.code, socketsInRoom: roomSockets?.size ?? 0 }, 'Room socket count');

    this.io.to(`room:${this.code}`).emit('game:start', initialState);

    // Start game loop
    this.gameLoop.start();
    await lobbyService.updateRoomStatus(this.code, 'playing');
  }

  handleInput(playerId: number, input: PlayerInput): void {
    this.gameState.inputBuffer.addInput(playerId, input);
  }

  handleSpectatorAction(
    playerId: number,
    type: 'place_wall' | 'trigger_meteor' | 'drop_powerup' | 'speed_zone',
    position: { x: number; y: number },
  ): { success: boolean; error?: string } {
    return this.gameState.addSpectatorAction(playerId, type, position);
  }

  handlePlayerDisconnect(playerId: number): void {
    const player = this.gameState.players.get(playerId);
    if (!player) return;
    // A dead player in a respawn mode is only waiting to come back, so their disconnect needs the
    // same grace period: it used to be ignored, leaving them respawning as an idle body, never
    // counted as gone for isAbandoned()/the bot-only speed-up, and unable to resume. (audit G3)
    if (!player.alive && !this.hasRespawn()) return;

    // Start grace period instead of instant death
    this.disconnectedPlayers.set(playerId, this.gameState.tick);
    this.gameState.gameLogger?.logPlayerDisconnect(playerId, player.username);
    logger.info(
      { code: this.code, playerId, username: player.username },
      'Player disconnected during game, starting grace period',
    );
  }

  /** Explicit leave — kill player immediately, no grace period */
  handlePlayerLeave(playerId: number): void {
    // Cancel any pending grace period
    this.disconnectedPlayers.delete(playerId);

    const player = this.gameState.players.get(playerId);
    if (player?.alive) {
      this.gameState.gameLogger?.logPlayerLeave(playerId, player.username);
      this.gameState.killPlayer(playerId, null);
      logger.info(
        { code: this.code, playerId, username: player.username },
        'Player left game voluntarily',
      );
    }
    if (player && !player.isBot) this.departedHumans.add(playerId);
    // Never respawn a player who left. (audit G3)
    this.gameState.markDeparted(playerId);

    this.checkBotOnlySpeedup();
  }

  handlePlayerReconnect(playerId: number): boolean {
    this.departedHumans.delete(playerId);
    this.gameState.markReturned(playerId);
    if (!this.disconnectedPlayers.has(playerId)) return false;
    const player = this.gameState.players.get(playerId);
    // In a respawn mode a dead player resumes too: they respawn as usual. (audit G3)
    if (!player || (!player.alive && !this.hasRespawn())) return false;

    this.disconnectedPlayers.delete(playerId);
    logger.info(
      { code: this.code, playerId, username: player.username },
      'Player reconnected during grace period',
    );
    return true;
  }

  /** Called each tick from broadcastState to expire disconnect grace periods */
  private checkDisconnectGracePeriods(): void {
    const currentTick = this.gameState.tick;
    let killedByGrace = false;
    for (const [playerId, disconnectTick] of this.disconnectedPlayers) {
      if (currentTick - disconnectTick >= DISCONNECT_GRACE_TICKS) {
        const player = this.gameState.players.get(playerId);
        if (player?.alive) {
          this.gameState.gameLogger?.logPlayerDisconnectKill(playerId, player.username);
          this.gameState.killPlayer(playerId, null);
          logger.info(
            { code: this.code, playerId },
            'Player killed after disconnect grace period expired',
          );
        }
        if (player && !player.isBot) this.departedHumans.add(playerId);
        this.gameState.markDeparted(playerId);
        this.disconnectedPlayers.delete(playerId);
        killedByGrace = true;
      }
    }

    if (killedByGrace) {
      this.checkBotOnlySpeedup();
    }
  }

  private hasRespawn(): boolean {
    return GAME_MODES[this.room.config.gameMode]?.hasRespawn ?? false;
  }

  /** Speed up simulation when only bots remain alive and hide room from lobby */
  private checkBotOnlySpeedup(): void {
    if (!this.gameLoop.isRunning()) return;
    // In respawn modes a dead human is only waiting to come back: counting them as gone sped the
    // match up 5x and deleted the lobby room while they were still playing.
    const respawns = this.hasRespawn();
    const hasActiveHuman = Array.from(this.gameState.players.values()).some(
      (p) => !p.isBot && !this.departedHumans.has(p.id) && (p.alive || respawns),
    );
    if (!hasActiveHuman) {
      if (this.gameLoop.getTickRate() !== BOT_ONLY_TICK_RATE) {
        logger.info({ code: this.code }, 'Only bots remain, speeding up simulation');
        this.gameLoop.setTickRate(BOT_ONLY_TICK_RATE);
        this.onBotsOnly?.();
      }
    }
  }

  /**
   * Did every human walk out before the match ended?
   *
   * Only counts humans who are gone for good — an explicit leave, or a disconnect whose grace
   * period expired (see `departedHumans`). A human simply killed in normal play is still a
   * participant, so a hard-fought match ending with everyone dead is NOT abandoned. Bot-only rooms
   * return false: with no humans there is nothing to abandon, and nothing to rate.
   * (audit MATCH-ABORTED-1)
   */
  private isAbandoned(): boolean {
    const humans = [...this.gameState.players.values()].filter((p) => !p.isBot);
    return humans.length > 0 && humans.every((p) => this.departedHumans.has(p.id));
  }

  isPlayerDisconnected(playerId: number): boolean {
    return this.disconnectedPlayers.has(playerId);
  }

  getFullState(): GameState {
    return this.gameState.toState();
  }

  private broadcastState(state: GameState): void {
    // Check disconnect grace periods before broadcasting
    this.checkDisconnectGracePeriods();

    const room = `room:${this.code}`;
    const events = this.gameState.tickEvents;

    // Emit bomb thrown events BEFORE state so client can prepare arc animations
    for (const thrown of events.bombThrown) {
      this.io.to(room).emit('game:bombThrown', thrown);
    }

    this.io.to(room).emit('game:state', state);

    // Emit discrete game events
    for (const explosion of events.explosions) {
      this.io.to(room).emit('game:explosion', explosion);
    }
    for (const death of events.playerDied) {
      this.io.to(room).emit('game:playerDied', death);
    }
    for (const pickup of events.powerupCollected) {
      this.io.to(room).emit('game:powerupCollected', pickup);
    }

    // Record frame for replay. Not during the countdown: the tick stays at 0 for 36 broadcasts,
    // which used to land as 36 duplicate frames all stamped tick 0 (campaign already skipped
    // them). (audit REPLAY-COUNTDOWN-FRAMES-1) The recorder takes the tile diffs straight from the
    // tick state and only needs the live grid as a fallback. (audit REPLAY-DIFF-1)
    if (this.replayRecorder && state.status === 'playing') {
      const replayState =
        state.tileDiffs !== undefined
          ? { ...state, map: { ...state.map, tiles: this.gameState.map.tiles } }
          : state;
      this.replayRecorder.recordTick(replayState, events);
    } else if (this.replayRecorder) {
      // Countdown ticks carry each player's cosmetics once; the recorder keeps them for the frames.
      this.replayRecorder.observe(state);
    }
  }

  private async onGameOver(): Promise<void> {
    // Everything here runs after GameLoop has stopped, from a fire-and-forget callback; nothing may
    // escape as an unhandled rejection, and the room must reach 'finished' in Redis whatever the DB
    // does. (audit GAME-OVER-ASYNC-1) It is 'finished' before game:over goes out: marked after the
    // DB writes, the solo "Play Again" and the rematch vote a player sent on seeing the results
    // were refused as "not finished". (test audit 2026-11-22)
    try {
      await lobbyService.updateRoomStatus(this.code, 'finished');
    } catch (err) {
      logger.error({ err, code: this.code }, 'Failed to mark room finished');
    }
    this.onFinished?.();
    try {
      await this.persistGameOver();
    } catch (err) {
      logger.error({ err, code: this.code }, 'Failed to save match results');
    }
    logger.info({ code: this.code, winnerId: this.gameState.winnerId }, 'Game over');
  }

  private async persistGameOver(): Promise<void> {
    const state = this.gameState.toState();

    // Build placements sorted by kills (descending), tiebreak by survival placement
    const placements = Array.from(this.gameState.players.values())
      .map((p) => ({
        userId: p.id,
        username: p.username,
        isBot: p.isBot,
        placement: p.placement || 0,
        kills: p.kills,
        selfKills: p.selfKills,
        team: p.team,
        alive: p.alive,
      }))
      .sort((a, b) => b.kills - a.kills || a.placement - b.placement);

    logger.info(
      {
        code: this.code,
        placements: placements.map((p) => ({
          name: p.username,
          kills: p.kills,
          selfKills: p.selfKills,
          placement: p.placement,
        })),
      },
      'Game over placements',
    );

    this.gameState.gameLogger?.logGameOver(state.winnerId, placements);

    const gameOverData = {
      winnerId: state.winnerId,
      winnerTeam: state.winnerTeam,
      placements,
      reason: this.gameState.finishReason || '',
    };

    this.io.to(`room:${this.code}`).emit('game:over', gameOverData);

    // Save replay
    this.replayRecorder?.finalize(gameOverData);

    if (!this.matchId) return;

    const duration = Math.floor(state.timeElapsed);
    // Don't store bot IDs (negative) as winner_id in DB
    const dbWinnerId = state.winnerId && state.winnerId > 0 ? state.winnerId : null;
    // A match everyone walked out of does not count. `aborted` is driven by real departure
    // bookkeeping (departedHumans), not by a magic finishReason string — the previous
    // incarnation compared against a literal that was assigned nowhere, so the status could
    // never be 'aborted' and the guards below were unreachable. Bot-only rooms are excluded:
    // with no humans there is nothing to abandon. (audit MATCH-ABORTED-1)
    const aborted = this.isAbandoned();
    const matchStatus = aborted ? 'aborted' : 'finished';
    if (aborted) {
      logger.info(
        { code: this.code, matchId: this.matchId },
        'Match abandoned by every human player — skipping rating, XP and achievements',
      );
    }
    const humans = [...this.gameState.players.values()].filter((p) => !p.isBot);

    // Who won. Teams mode sets `winnerTeam` and leaves `winnerId` null, so an id-only check
    // reports every player as a loser — which is exactly what user_stats used to do while Elo
    // and achievements honoured the team, leaving the three systems disagreeing about the same
    // match. One predicate, used by all of them. (audit TEAMS-WIN-1)
    const isWinningPlayer = (p: { id: number; team: number | null }): boolean =>
      p.id === state.winnerId || (state.winnerTeam !== null && p.team === state.winnerTeam);
    // One fallback for a missing placement, used by XP, Elo and achievements alike (XP used
    // `|| 0`, the others `?? 999`). 999 earns no placement bonus anywhere.
    const placementOf = (p: { placement: number | null }): number => p.placement ?? 999;
    // Time actually spent alive, per player: every row used to get the match length, so a player
    // who died in the first seconds of a long match earned survival achievements. (audit V6)
    const survivedSeconds = (p: { aliveTicks: number }): number =>
      Math.floor(p.aliveTicks / TICK_RATE);

    // 1. Match record + per-player match rows, atomically. The per-player rows go out as one
    // multi-row upsert instead of N sequential UPDATEs. (audit GAME-END-BATCH-1)
    await withTransaction(async (conn) => {
      await conn.execute(
        `UPDATE matches SET status = ?, finished_at = NOW(), duration = ?, winner_id = ? WHERE id = ?`,
        [matchStatus, duration, dbWinnerId, this.matchId],
      );
      if (humans.length > 0) {
        await conn.execute(
          `INSERT INTO match_players
             (match_id, user_id, team, placement, kills, deaths, bombs_placed, powerups_collected, survived_seconds, is_winner)
           VALUES ${humans.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}
           ON DUPLICATE KEY UPDATE
             placement = VALUES(placement), kills = VALUES(kills), deaths = VALUES(deaths),
             bombs_placed = VALUES(bombs_placed), powerups_collected = VALUES(powerups_collected),
             survived_seconds = VALUES(survived_seconds), is_winner = VALUES(is_winner)`,
          humans.flatMap((p) => [
            this.matchId,
            p.id,
            p.team,
            p.placement,
            p.kills,
            p.deaths,
            p.bombsPlaced,
            p.powerupsCollected,
            survivedSeconds(p),
            // Mode "wins" are counted from this (migration 048), not from placement 1.
            isWinningPlayer(p),
          ]),
        );
      }
    });

    if (aborted) return;

    // 2. Elo MUST read user_stats before total_matches is incremented below, so the K-factor uses
    // the pre-match match count (K=32 for <30 games). (audit ELO-1) It runs in its own transaction
    // on another pooled connection, so it also has to run before ours holds the user_stats rows.
    let eloResults: import('@blast-arena/shared').EloResult[] = [];
    try {
      eloResults = await eloService.processMatchElo(
        this.room.config.gameMode,
        humans.map((p) => ({
          userId: p.id,
          placement: placementOf(p),
          team: p.team,
          isWinner: isWinningPlayer(p),
        })),
        this.matchId,
      );
    } catch (eloErr) {
      logger.error({ err: eloErr }, 'Failed to process Elo');
    }

    // 3. Cumulative stats + XP + level in ONE UPDATE per player, all in one transaction. This used
    // to be UPDATE user_stats, then SELECT total_xp/level, then UPDATE total_xp/level — three
    // round-trips per player, sequentially. (audit GAME-END-BATCH-1)
    const xpResults: XpUpdateResult[] = [];
    const levelUps: { userId: number; newLevel: number }[] = [];
    if (humans.length > 0) {
      const xpMultiplier = parseFloat((await settingsService.getSetting('xp_multiplier')) ?? '1');
      await withTransaction(async (conn) => {
        const [statsRows] = await conn.execute<UserStatsXpRow[]>(
          `SELECT user_id, total_xp, level FROM user_stats WHERE user_id IN (${humans
            .map(() => '?')
            .join(',')}) FOR UPDATE`,
          humans.map((p) => p.id),
        );
        const statsById = new Map(statsRows.map((r) => [r.user_id, r]));

        const updates = humans.map((player) => {
          const isWinner = isWinningPlayer(player);
          const statsRow = statsById.get(player.id);
          const currentXp = statsRow?.total_xp ?? 0;
          const oldLevel = statsRow?.level ?? 1;
          const xpGained = calculateXpGained(
            {
              kills: player.kills,
              bombsPlaced: player.bombsPlaced,
              powerupsCollected: player.powerupsCollected,
              placement: placementOf(player),
              isWinner,
            },
            xpMultiplier,
          );
          const newTotalXp = currentXp + xpGained;
          // A level is never lost (the open world already guarantees this). (audit G8)
          const newLevel = Math.max(oldLevel, getLevelForXp(newTotalXp));
          if (newLevel > oldLevel) levelUps.push({ userId: player.id, newLevel });
          xpResults.push({
            userId: player.id,
            xpGained,
            totalXp: newTotalXp,
            oldLevel,
            newLevel,
            xpForNextLevel: getXpToNextLevel(newLevel),
            xpProgress: newTotalXp - getXpForLevel(newLevel),
          });
          // best_win_streak comes before win_streak: MariaDB evaluates SET left to right using
          // already-updated values, so the old order read the incremented streak and stored best + 1.
          return conn.execute(
            `UPDATE user_stats SET
              total_matches = total_matches + 1,
              total_wins = total_wins + ?,
              total_kills = total_kills + ?,
              total_deaths = total_deaths + ?,
              total_bombs = total_bombs + ?,
              total_powerups = total_powerups + ?,
              total_playtime = total_playtime + ?,
              best_win_streak = GREATEST(best_win_streak, IF(?, win_streak + 1, 0)),
              win_streak = IF(?, win_streak + 1, 0),
              total_xp = ?,
              level = ?
            WHERE user_id = ?`,
            [
              isWinner ? 1 : 0,
              player.kills,
              player.deaths,
              player.bombsPlaced,
              player.powerupsCollected,
              duration,
              isWinner,
              isWinner,
              newTotalXp,
              newLevel,
              player.id,
            ],
          );
        });
        await Promise.all(updates);
      });
    }

    // Emit Elo results (computed above, before the stats increment) and evaluate achievements
    // (which read the now-incremented cumulative stats).
    if (eloResults.length > 0) {
      this.io.to(`room:${this.code}`).emit('game:eloUpdate', eloResults);
    }

    // 4. Achievements per human player, concurrently (independent rows). (audit GAME-END-BATCH-1)
    await Promise.all(
      humans.map(async (player) => {
        try {
          const unlocked = await achievementsService.evaluateAfterGame({
            userId: player.id,
            gameMode: this.room.config.gameMode,
            isWinner: isWinningPlayer(player),
            kills: player.kills,
            deaths: player.deaths,
            selfKills: player.selfKills,
            bombsPlaced: player.bombsPlaced,
            powerupsCollected: player.powerupsCollected,
            survivedSeconds: survivedSeconds(player),
            placement: placementOf(player),
            playerCount: this.gameState.players.size,
          });
          if (unlocked.achievements.length > 0) {
            this.io.to(`user:${player.id}`).emit('achievement:unlocked', unlocked);
          }
        } catch (achErr) {
          logger.error({ err: achErr, userId: player.id }, 'Failed to evaluate achievements');
        }
      }),
    );

    // 5. Level-milestone cosmetics + XP broadcast
    for (const { userId, newLevel } of levelUps) {
      try {
        await cosmeticsService.checkLevelMilestoneUnlocks(userId, newLevel);
      } catch (cosErr) {
        logger.error({ err: cosErr, userId }, 'Failed to unlock level milestone cosmetics');
      }
    }
    if (xpResults.length > 0) {
      this.io.to(`room:${this.code}`).emit('game:xpUpdate', xpResults);
    }

    // 6. Challenge scoring
    if (this.room.config.customMapId) {
      try {
        const activeChallenge = await challengesService.getActiveChallenge();
        if (activeChallenge && activeChallenge.customMapId === this.room.config.customMapId) {
          for (const player of humans) {
            await challengesService.recordChallengeResult(
              activeChallenge.id,
              player.id,
              isWinningPlayer(player),
              player.kills,
              player.deaths,
              player.placement,
              // The service checks mode, dates and challenges_enabled, and ignores a missing
              // placement (`|| 0` made 0 everyone's best). (audit V9, V10)
              { gameMode: this.room.config.gameMode },
            );
          }
        }
      } catch (challengeErr) {
        logger.error({ err: challengeErr }, 'Failed to record challenge results');
      }
    }
  }

  stop(): void {
    this.gameLoop.stop();
    this.gameState.disposeAIs(); // free any isolated custom bot AIs (audit C1)
    // The log stream is otherwise only closed on the natural game-over path (logGameOver), so an
    // admin-closed or reaped room left its file descriptor open forever. close() is idempotent.
    // (audit ROOM-REAP-1)
    void this.gameState.gameLogger?.close();
  }

  isRunning(): boolean {
    return this.gameLoop.isRunning();
  }

  isPlayerAlive(playerId: number): boolean {
    const player = this.gameState.players.get(playerId);
    return player?.alive ?? false;
  }

  setBotsOnlyCallback(cb: () => void): void {
    this.onBotsOnly = cb;
  }

  /** Runs once the room is 'finished', before the results are saved (e.g. to reset presence). */
  setFinishedCallback(cb: () => void): void {
    this.onFinished = cb;
  }
}
