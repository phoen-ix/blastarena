import Phaser from 'phaser';
import { type SocketClient } from '../network/SocketClient';
import { type AuthManager } from '../network/AuthManager';
import {
  type GameState,
  type CampaignGameState,
  type Direction,
  type ReplayData,
  type ReplayTickEvents,
  type PlayerCosmeticData,
  type CampaignWorldTheme,
  type OpenWorldScoreEntry,
  type EnemyTypeEntry,
  type Position,
  type TileType,
  TILE_SIZE,
  TICK_MS,
  wrapX,
  wrapY,
} from '@blast-arena/shared';
import { t } from '../i18n';
import { TileMapRenderer } from '../game/TileMap';
import { StyledTileMap } from '../game/StyledTileMap';
import type { TileMapLike } from '../game/StyledTileMap';
import { activeStyleArt } from '../art/active';
import { StyledFx } from '../art/StyledFx';
import { StylePost, AmbientParticles } from '../art/stylePost';
import { artStyleManager } from '../art/ArtStyleManager';

import type { EyeStyle, MarkerShape, World } from '../art/painters/types';
import { PlayerSpriteRenderer } from '../game/PlayerSprite';
import { BombSpriteRenderer } from '../game/BombSprite';
import { ExplosionRenderer } from '../game/ExplosionSprite';
import { PowerUpRenderer } from '../game/PowerUpSprite';
import { ShrinkingZoneRenderer } from '../game/ShrinkingZone';
import { HillZoneRenderer } from '../game/HillZone';
import { EffectSystem } from '../game/EffectSystem';
import { CountdownOverlay } from '../game/CountdownOverlay';
import { SplitScreenOverlay } from '../game/SplitScreenOverlay';
import type { ArrowPlacement } from '../game/SplitScreenOverlay';
import { renderRatio } from '../art/hidpi';
import { GamepadManager } from '../game/GamepadManager';
import { UIGamepadNavigator } from '../game/UIGamepadNavigator';
import { ReplayPlayer } from '../game/ReplayPlayer';
import { ReplayControls } from '../game/ReplayControls';
import { ReplayLogPanel } from '../game/ReplayLogPanel';
import { EnemySpriteRenderer } from '../game/EnemySprite';
import { EnemyTextureGenerator } from '../game/EnemyTextureGenerator';
import { EmoteBubbleRenderer } from '../game/EmoteBubble';
import { EmoteWheel } from '../game/EmoteWheel';
import { generateThemedTileTextures, generateHazardTileTextures } from '../utils/campaignThemes';
import { trapFocus, setHtml } from '../utils/html';
import type { HUDScene } from './HUDScene';
import { MapEventRenderer } from '../game/MapEventRenderer';
import {
  LocalCoopInput,
  type LocalCoopConfig,
  type LocalCoopP2Identity,
  type CameraMode,
  DEFAULT_LOCAL_COOP_CONFIG,
} from '../game/LocalCoopInput';
import { ApiClient } from '../network/ApiClient';
import { type EmoteId, EMOTES, type CampaignLevelSummary } from '@blast-arena/shared';
import type { ServerToClientEvents, ChatMode } from '@blast-arena/shared';
import { audioManager } from '../game/AudioManager';
import { getSettings, qualityAtLeast } from '../game/Settings';
import { enterCoopLevel, clearCampaignRun, localP2StartData } from './coopStart';
import type { AdminReturn } from '../ui/admin/adminReturn';
import { DEPTH } from '../art/depth';

/** After a reconnect, how long a match waits for the server to re-send its state. */
const RESYNC_TIMEOUT_MS = 5000;

export class GameScene extends Phaser.Scene {
  /** ScaleManager resize handler; removed in shutdown(). (audit SCENE-RESIZE-LEAK-1) */
  private onResize?: (gameSize: Phaser.Structs.Size) => void;
  private socketClient!: SocketClient;
  private authManager!: AuthManager;
  private localPlayerId!: number;

  // Composed renderers. Nullable so cleanupRenderers() can drop them: Phaser keeps the scene
  // instance alive between games, and a destroyed renderer still held here kept its dead Phaser
  // objects (and the last map's sprites) reachable until the next create(). (audit C9)
  private tileMap: TileMapLike | null = null;
  /** Effects for the drawn art styles; null when the arena uses Classic art. */
  private styledFx: StyledFx | null = null;
  private stylePost: StylePost | null = null;
  private ambient: AmbientParticles | null = null;
  /** Scene time until which a knockout's hit pause holds the world still (drawn styles). */
  private hitPauseUntil = 0;
  private playerRenderer: PlayerSpriteRenderer | null = null;
  private bombRenderer: BombSpriteRenderer | null = null;
  private explosionRenderer: ExplosionRenderer | null = null;
  private powerUpRenderer: PowerUpRenderer | null = null;
  private zoneRenderer: ShrinkingZoneRenderer | null = null;
  private hillZoneRenderer: HillZoneRenderer | null = null;
  private effectSystem: EffectSystem | null = null;
  private countdownOverlay: CountdownOverlay | null = null;
  private mapEventRenderer: MapEventRenderer | null = null;

  // Input
  private addedKeys: Phaser.Input.Keyboard.Key[] = [];
  private cursors!: Phaser.Types.Input.Keyboard.CursorKeys;
  private wasd!: Record<string, Phaser.Input.Keyboard.Key>;
  private spaceKey!: Phaser.Input.Keyboard.Key;
  private detonateKey!: Phaser.Input.Keyboard.Key;
  private throwKey!: Phaser.Input.Keyboard.Key;
  private gamepadManager: GamepadManager | null = null;
  private pendingGamepadAction: 'bomb' | 'detonate' | 'throw' | null = null;
  private lastInputSeq: number = 0;
  private lastInputTime: number = 0;
  private lastP2InputTime: number = 0;

  // Game state
  private lastGameState: GameState | null = null;
  private localPlayerDead: boolean = false;
  private hasShownCountdown: boolean = false;
  /** Stored map tiles from initial state — updated in-place with tile diffs */
  private storedTiles: import('@blast-arena/shared').TileType[][] | null = null;
  /**
   * Static per-entity data the tick protocol sends only once: a player's cosmetics on their first
   * tick (and in every full state), an explosion's cells on its first tick. Every incoming state
   * is hydrated from these caches before anything renders it, so renderers, the HUD and the replay
   * recorder all keep seeing complete objects. (audit TICK-PAYLOAD-1)
   */
  private cosmeticsById = new Map<number, PlayerCosmeticData>();
  private explosionCellsById = new Map<string, Position[]>();

  // Replay mode
  private replayPlayer: ReplayPlayer | null = null;
  private replayControls: ReplayControls | null = null;
  private replayLogPanel: ReplayLogPanel | null = null;

  // Campaign mode
  private campaignMode: boolean = false;
  private campaignCoopMode: boolean = false;
  private localCoopMode: boolean = false;
  private localCoopInput: LocalCoopInput | null = null;
  private localP2Id: number = 0;
  private buddyMode: boolean = false;
  private coopCameraMode: CameraMode = 'shared';
  private p2Camera: Phaser.Cameras.Scene2D.Camera | null = null;
  private splitOverlay: SplitScreenOverlay | null = null;
  private splitScreenInitialized: boolean = false;
  private splitBaseZoom: number = 1;
  private enemyRenderer: EnemySpriteRenderer | null = null;
  private lastCampaignState: CampaignGameState | null = null;
  private campaignStateHandler: ((state: CampaignGameState) => void) | null = null;

  // Simulation-spectate listeners. Kept as refs because SimulationsTab listens on the same events
  // and a handler-less off() would remove its listeners too. (audit SOCKET-OFF-REF-1)
  private simStateHandler: ((data: { batchId: string; state: GameState }) => void) | null = null;
  private simTransitionHandler: ((data: { batchId: string }) => void) | null = null;
  private simCompletedHandler: (() => void) | null = null;

  // Campaign and bomb-throw listeners, same reasoning. (audit SOCKET-OFF-REF-1)
  private bombThrownHandler: ServerToClientEvents['game:bombThrown'] | null = null;
  private campaignLevelCompleteHandler: ServerToClientEvents['campaign:levelComplete'] | null =
    null;
  private campaignGameOverHandler: ServerToClientEvents['campaign:gameOver'] | null = null;
  private campaignLockedInHandler: ServerToClientEvents['campaign:playerLockedIn'] | null = null;
  private campaignPartnerLeftHandler: ServerToClientEvents['campaign:partnerLeft'] | null = null;
  private campaignPauseStateHandler: ServerToClientEvents['campaign:pauseState'] | null = null;
  private campaignCoopStartHandler: ServerToClientEvents['campaign:coopStart'] | null = null;
  // Campaign feedback events the server always emitted but nothing rendered. (audit G7)
  private campaignEnemyDiedHandler: ServerToClientEvents['campaign:enemyDied'] | null = null;
  private campaignExitOpenedHandler: ServerToClientEvents['campaign:exitOpened'] | null = null;
  private campaignPlayerDiedHandler: ServerToClientEvents['campaign:playerDied'] | null = null;

  // Match/open-world listeners, likewise kept as refs so teardown removes only ours.
  // (audit SOCKET-OFF-REF-1)
  // Payload types are derived from the socket event map rather than restated, so they cannot
  // drift from the contract.
  private gameStateHandler: ServerToClientEvents['game:state'] | null = null;
  private gameOverHandler: ServerToClientEvents['game:over'] | null = null;
  private gameEmoteHandler: ServerToClientEvents['game:emote'] | null = null;
  private openWorldStateHandler: ServerToClientEvents['openworld:state'] | null = null;
  private gameStartHandler: ServerToClientEvents['game:start'] | null = null;
  private adminKickedHandler: ServerToClientEvents['admin:kicked'] | null = null;
  private reconnectHandler: (() => void) | null = null;
  /** Runs after a reconnect until the server re-sends our match (see onSocketReconnect). */
  private resyncTimer: Phaser.Time.TimerEvent | null = null;
  /** Replays and simulation spectating: the viewer never takes part, even in a match they played. */
  private spectatorOnly: boolean = false;

  // Emotes
  /**
   * Emotes exist in room matches only — the server drops them in the open world and the campaign
   * — and follow the admin's emote mode. Both used to be ignored, offering keys and a wheel that
   * did nothing.
   */
  private emotesAllowed: boolean = false;
  /** Guards the async emote-mode lookup against a scene that restarted meanwhile. */
  private emoteModeRequest: number = 0;
  private emoteRenderer: EmoteBubbleRenderer | null = null;
  private emoteWheel: EmoteWheel | null = null;
  private emoteKeyHandler: ((e: KeyboardEvent) => void) | null = null;
  private _emotePositions = new Map<number, { x: number; y: number }>();

  // Open world mode
  private openWorldMode: boolean = false;

  /** Whether this scene runs the persistent open-world arena (read by HUDScene). */
  get isOpenWorld(): boolean {
    return this.openWorldMode;
  }

  /** The player this client controls (HUDScene follows it). */
  get localId(): number {
    return this.localPlayerId;
  }

  /** The current grid with every tile diff applied (seeds the HUD minimap). */
  get liveTiles(): TileType[][] | null {
    return this.storedTiles;
  }

  /** A player's shape marker in colour-blind mode, for the HUD's player list. */
  playerMarker(id: number): MarkerShape | undefined {
    return this.playerRenderer?.markerOf(id);
  }

  /** How a player is drawn (body colour and eyes), for the HUD's portraits. */
  playerLook(id: number): { color: number; eyes: EyeStyle } | undefined {
    return this.playerRenderer?.lookOf(id);
  }

  /**
   * Block/unblock game input while a DOM overlay (e.g. the guest auth form) is open on top of
   * the running game — keystrokes must reach the form, not move the player.
   */
  setInputBlocked(blocked: boolean): void {
    this.paused = blocked;
    if (this.input.keyboard) this.input.keyboard.enabled = !blocked;
  }
  private openWorldRoundEndHandler:
    | ((data: {
        roundNumber: number;
        leaderboard: OpenWorldScoreEntry[];
        nextRoundIn: number;
      }) => void)
    | null = null;
  private openWorldRoundStartHandler:
    ((data: { roundNumber: number; state: GameState }) => void) | null = null;
  private openWorldAfkKickHandler: (() => void) | null = null;
  private openWorldInfoHandler:
    | ((data: {
        playerCount: number;
        maxPlayers: number;
        roundTimeRemaining: number;
        roundNumber: number;
        leaderboard: OpenWorldScoreEntry[];
      }) => void)
    | null = null;
  private openWorldScoreHandler: ((entry: OpenWorldScoreEntry) => void) | null = null;

  // Campaign pause
  private paused: boolean = false;
  private pauseOverlay: HTMLElement | null = null;
  private releaseFocusTrap: (() => void) | null = null;
  private pauseKeyHandler: ((e: KeyboardEvent) => void) | null = null;

  // Spectator mode
  private freeCamX: number = 0;
  private freeCamY: number = 0;
  private spectateTargetId: number | null = null;
  private keysDown: Set<string> = new Set();
  private boundKeyDown: ((e: KeyboardEvent) => void) | null = null;
  private boundKeyUp: ((e: KeyboardEvent) => void) | null = null;
  private boundBlur: (() => void) | null = null;
  private isDragging: boolean = false;
  private dragStartX: number = 0;
  private dragStartY: number = 0;

  // Spectator Game Master targeting
  private spectatorTargeting: string | null = null;
  private spectatorClickHandler: ((pointer: Phaser.Input.Pointer) => void) | null = null;

  constructor() {
    super({ key: 'GameScene' });
  }

  /**
   * Wrapper for Phaser's keyboard.addKey that explicitly tracks keys added by this scene.
   * This guarantees we can individually release these specific keys and unbind their
   * browser captures (preventDefault) on shutdown.
   * Avoids the "nuke everything" `clearCaptures()` API which could break other active scenes,
   * while fixing bugs where GameScene's WASD captures persisted into HTML text inputs.
   */
  private addKey(keyCode: number): Phaser.Input.Keyboard.Key {
    const key = this.input.keyboard!.addKey(keyCode);
    this.addedKeys.push(key);
    return key;
  }

  private removeAllTrackedKeys(): void {
    if (!this.input.keyboard) return;
    for (const key of this.addedKeys) {
      this.input.keyboard.removeKey(key.keyCode);
      this.input.keyboard.removeCapture(key.keyCode);
    }
    this.addedKeys = [];
  }

  create(): void {
    UIGamepadNavigator.getInstance().setActive(false);
    // The keyboard plugin outlives the scene: a guest who signed in from the HUD bar (which
    // blocks input while its form is open) started the next match with a dead keyboard. (audit F1)
    if (this.input.keyboard) this.input.keyboard.enabled = true;

    this.socketClient = this.registry.get('socketClient');
    this.authManager = this.registry.get('authManager');
    const initialState: GameState = this.registry.get('initialGameState');

    // Clean up stale state from previous game
    this.removeGameListeners();
    this.removeCampaignListeners();
    // Remove only OUR campaign:state handler — HUDScene also listens on this event
    if (this.campaignStateHandler) {
      this.socketClient.off('campaign:state', this.campaignStateHandler);
      this.campaignStateHandler = null;
    }
    this.removeSpectatorListeners();
    if (this.emoteKeyHandler) {
      window.removeEventListener('keydown', this.emoteKeyHandler);
      this.emoteKeyHandler = null;
    }
    if (this.pauseKeyHandler) {
      window.removeEventListener('keydown', this.pauseKeyHandler);
      this.pauseKeyHandler = null;
    }
    this.hidePauseOverlay();
    this.cleanupRenderers();

    // Open world cleanup
    if (this.openWorldRoundEndHandler) {
      this.socketClient.off('openworld:roundEnd', this.openWorldRoundEndHandler);
      this.openWorldRoundEndHandler = null;
    }
    if (this.openWorldRoundStartHandler) {
      this.socketClient.off('openworld:roundStart', this.openWorldRoundStartHandler);
      this.openWorldRoundStartHandler = null;
    }
    if (this.openWorldAfkKickHandler) {
      this.socketClient.off('openworld:afkKick', this.openWorldAfkKickHandler);
      this.openWorldAfkKickHandler = null;
    }
    if (this.openWorldInfoHandler) {
      this.socketClient.off('openworld:info', this.openWorldInfoHandler);
      this.openWorldInfoHandler = null;
    }
    if (this.openWorldScoreHandler) {
      this.socketClient.off('openworld:scoreUpdate', this.openWorldScoreHandler);
      this.openWorldScoreHandler = null;
    }

    // Detect open world mode
    this.openWorldMode = !!this.registry.get('openWorldMode');
    this.registry.remove('openWorldMode');
    // The open-world join assigns the player id (guests get a negative one). Every other mode plays
    // as the account: the key outlived its session, and a later match or local co-op run followed
    // the stale id with its camera, HUD and P2 controls.
    const openWorldPlayerId = this.openWorldMode
      ? (this.registry.get('openWorldPlayerId') as number | undefined)
      : undefined;
    if (!this.openWorldMode) this.registry.remove('openWorldPlayerId');

    this.localPlayerId = openWorldPlayerId ?? this.authManager.getUser()?.id ?? 0;
    const adminSpectate = this.registry.get('adminSpectate') as { roomCode: string } | undefined;
    this.spectatorOnly =
      !!this.registry.get('replayMode') ||
      !!this.registry.get('simulationSpectate') ||
      !!adminSpectate;

    // Reset state
    this.paused = false;
    this.localPlayerDead = false;
    this.resetFreeCam(initialState);
    this.spectateTargetId = null;
    this.isDragging = false;
    this.lastGameState = null;
    this.hasShownCountdown = false;
    // Per-session input/tile state — Phaser reuses the scene instance, so without this the
    // previous match's tile grid and input sequence leaked into the next one. (audit C9)
    this.storedTiles = null;
    this.lastInputSeq = 0;
    this.lastInputTime = 0;
    this.lastP2InputTime = 0;
    this._emotePositions.clear();
    this.cosmeticsById = new Map();
    this.explosionCellsById.clear();

    this.pendingGamepadAction = null;

    this.events.off('shutdown', this.shutdown, this);
    this.events.once('shutdown', this.shutdown, this);
    this.installSpectatorListeners();
    this.installMouseDragPan();

    // Spectator Game Master targeting
    this.spectatorTargeting = null;
    this.events.on('spectatorTargeting', (type: string) => {
      this.spectatorTargeting = type;
      this.input.setDefaultCursor('crosshair');
    });
    this.events.on('spectatorTargetingCancel', () => {
      this.spectatorTargeting = null;
      this.input.setDefaultCursor('default');
    });
    if (this.spectatorClickHandler) {
      this.input.off('pointerdown', this.spectatorClickHandler);
    }
    this.spectatorClickHandler = (pointer: Phaser.Input.Pointer) => {
      if (!this.spectatorTargeting || !this.lastGameState) return;
      // Convert screen coords to tile coords (through the camera's zoom)
      const world = this.cameras.main.getWorldPoint(pointer.x, pointer.y);
      const tileX = Math.floor(world.x / TILE_SIZE);
      const tileY = Math.floor(world.y / TILE_SIZE);
      if (tileX < 0 || tileY < 0) return;

      // Get the SpectatorActionBar from HUDScene and execute
      const hudScene = this.scene.get('HUDScene') as HUDScene | null;
      hudScene?.spectatorActionBar?.executeAction(tileX, tileY);
      this.spectatorTargeting = null;
      this.input.setDefaultCursor('default');
    };
    this.input.on('pointerdown', this.spectatorClickHandler);

    // Setup Phaser input
    if (this.input.keyboard) {
      this.addedKeys = [];
      this.cursors = {
        up: this.addKey(Phaser.Input.Keyboard.KeyCodes.UP),
        down: this.addKey(Phaser.Input.Keyboard.KeyCodes.DOWN),
        left: this.addKey(Phaser.Input.Keyboard.KeyCodes.LEFT),
        right: this.addKey(Phaser.Input.Keyboard.KeyCodes.RIGHT),
        space: this.addKey(Phaser.Input.Keyboard.KeyCodes.SPACE),
        shift: this.addKey(Phaser.Input.Keyboard.KeyCodes.SHIFT),
      };
      this.wasd = {
        up: this.addKey(Phaser.Input.Keyboard.KeyCodes.W),
        down: this.addKey(Phaser.Input.Keyboard.KeyCodes.S),
        left: this.addKey(Phaser.Input.Keyboard.KeyCodes.A),
        right: this.addKey(Phaser.Input.Keyboard.KeyCodes.D),
      };
      this.spaceKey = this.addKey(Phaser.Input.Keyboard.KeyCodes.SPACE);
      this.detonateKey = this.addKey(Phaser.Input.Keyboard.KeyCodes.E);
      this.throwKey = this.addKey(Phaser.Input.Keyboard.KeyCodes.Q);
    }

    this.gamepadManager = new GamepadManager(this);

    // Create composed renderers. A drawn art style bakes its textures here (once per style).
    const styleArt = activeStyleArt(this);
    this.styledFx = styleArt ? new StyledFx(this, styleArt) : null;
    const fx = this.styledFx;
    this.effectSystem = new EffectSystem(this, this.socketClient, this.localPlayerId);
    this.playerRenderer = new PlayerSpriteRenderer(this, fx);
    this.playerRenderer.setLocalPlayerId(this.localPlayerId);
    this.bombRenderer = new BombSpriteRenderer(this, fx);
    this.bombRenderer.ownerColor = (id) => this.playerRenderer?.colorOf(id);
    this.explosionRenderer = new ExplosionRenderer(this, fx);
    if (initialState?.map?.wrapping) {
      const wrapSize = {
        w: initialState.map.width * TILE_SIZE,
        h: initialState.map.height * TILE_SIZE,
      };
      this.playerRenderer.wrappingWorldSize = wrapSize;
      this.bombRenderer.wrappingWorldSize = wrapSize;
      this.explosionRenderer.wrappingWorldSize = wrapSize;
      this.effectSystem.wrappingMapSize = {
        width: initialState.map.width,
        height: initialState.map.height,
      };
    }
    this.powerUpRenderer = new PowerUpRenderer(this, fx);
    if (initialState?.map?.wrapping) {
      this.powerUpRenderer.wrappingWorldSize = {
        w: initialState.map.width * TILE_SIZE,
        h: initialState.map.height * TILE_SIZE,
      };
    }
    const palette = fx ? fx.art.painters.palette : null;
    this.zoneRenderer = new ShrinkingZoneRenderer(this, palette);
    this.hillZoneRenderer = new HillZoneRenderer(this, palette);
    this.hillZoneRenderer.colorOf = (id) => this.playerRenderer?.colorOf(id);
    this.countdownOverlay = new CountdownOverlay(this);
    this.mapEventRenderer = new MapEventRenderer(this, fx);
    this.emoteRenderer = new EmoteBubbleRenderer(this);

    // Listen for bomb throws to animate arc before state arrives
    this.bombThrownHandler = (data) => {
      this.bombRenderer?.registerThrow(data.bombId, data.from, data.to);
    };
    this.socketClient.on('game:bombThrown', this.bombThrownHandler);

    // Listen for emotes from other players
    this.gameEmoteHandler = (data) => {
      if (!this.lastGameState || !this.emoteRenderer) return;
      const player = this.lastGameState.players.find((p) => p.id === data.playerId);
      if (player && player.alive) {
        const px = player.position.x * TILE_SIZE + TILE_SIZE / 2;
        const py = player.position.y * TILE_SIZE + TILE_SIZE / 2;
        this.emoteRenderer.showEmote(data.playerId, data.emoteId, px, py);
      }
    };
    this.socketClient.on('game:emote', this.gameEmoteHandler);

    // Emote keys 1-6 quick emotes + backtick for emote wheel
    this.emoteWheel = new EmoteWheel();
    this.emotesAllowed = false;
    this.emoteModeRequest++;
    this.emoteKeyHandler = (e: KeyboardEvent) => {
      if (!this.emotesAllowed || this.localPlayerDead) return;
      if (this.lastGameState?.status !== 'playing') return;

      // Backtick toggles emote wheel
      if (e.code === 'Backquote') {
        e.preventDefault();
        if (this.emoteWheel!.isVisible()) {
          this.emoteWheel!.hide();
        } else {
          this.emoteWheel!.show((emoteId) => {
            this.socketClient.emit('game:emote', { emoteId });
          });
        }
        return;
      }

      // Digit 1-6 quick emotes (only when alive, spectator reuses when dead)
      const match = e.code.match(/^Digit([1-6])$/);
      if (match) {
        const emoteId = (parseInt(match[1]) - 1) as EmoteId;
        if (EMOTES[emoteId]) {
          this.socketClient.emit('game:emote', { emoteId });
        }
      }
    };
    window.addEventListener('keydown', this.emoteKeyHandler);

    if (initialState) {
      // Player cosmetics for BombSpriteRenderer — the live cache, so a player who joins mid-game
      // (open world) gets their bomb skin once their first tick carries their cosmetics.
      for (const player of initialState.players) {
        if (player.cosmetics) {
          this.cosmeticsById.set(player.id, player.cosmetics);
        }
      }
      this.bombRenderer.setPlayerCosmetics(this.cosmeticsById);

      // Store a deep copy of initial tiles for delta updates
      this.storedTiles = initialState.map.tiles.map((row) => [...row]);
      // A campaign replay carries its world theme; set it before the tile map is built (it used
      // to be set afterwards, so campaign replays always showed the classic tiles).
      if (this.registry.get('replayMode')) {
        const replayTheme = (this.registry.get('replayData') as ReplayData | undefined)?.campaign
          ?.theme;
        if (replayTheme) this.registry.set('campaignTheme', replayTheme);
      }
      const campaignTheme = this.registry.get('campaignTheme') as string | undefined;

      // Generate themed tile textures on demand (BootScene runs before theme is known)
      if (campaignTheme && campaignTheme !== 'classic') {
        generateThemedTileTextures(this, campaignTheme as CampaignWorldTheme);
        if (!this.textures.exists('vine')) {
          generateHazardTileTextures(this);
        }
      }

      this.tileMap = this.createTileMap(
        initialState.map.tiles,
        initialState.map.width,
        initialState.map.height,
        campaignTheme,
        initialState.map.wrapping ?? false,
      );
      this.effectSystem.setStyledFx(fx, (campaignTheme as World) || 'classic');
      if (fx) {
        this.stylePost = new StylePost(this, artStyleManager.style(), [this.cameras.main]);
        this.ambient = new AmbientParticles(
          this,
          fx.art,
          (campaignTheme as World) || 'classic',
          DEPTH.IMPACT - 1,
        );
        this.effectSystem.onKnockout = (victim, killer) => this.hitPause(victim, killer);
      }
      this.mapEventRenderer.setMapSize(initialState.map.width, initialState.map.height);
      this.updateState(initialState);
    }

    // Listen for state updates
    const replayMode = this.registry.get('replayMode');
    const simSpectate = this.registry.get('simulationSpectate');
    if (replayMode) {
      // Replay mode: play back recorded game data
      this.localPlayerDead = true; // Force spectator camera
      const replayData: ReplayData = this.registry.get('replayData');

      // Set up campaign enemy rendering for campaign replays
      const isCampaignReplay = !!replayData.campaign;
      if (isCampaignReplay && replayData.campaign) {
        this.campaignMode = true;
        EnemyTextureGenerator.generateForLevel(this, replayData.campaign.enemyTypes);
        this.enemyRenderer = new EnemySpriteRenderer(this, this.styledFx);
        this.enemyRenderer.setEnemyTypes(replayData.campaign.enemyTypes);
        // Generate themed textures for replay playback
        const replayTheme = replayData.campaign.theme;
        if (replayTheme && replayTheme !== 'classic') {
          this.registry.set('campaignTheme', replayTheme);
          generateThemedTileTextures(this, replayTheme as CampaignWorldTheme);
          if (!this.textures.exists('vine')) {
            generateHazardTileTextures(this);
          }
        }
      }

      this.replayPlayer = new ReplayPlayer(replayData, {
        onFrame: (state: GameState) => this.updateState(state),
        onTickEvents: (events: ReplayTickEvents) => this.handleReplayTickEvents(events),
        onLogUpdate: (tick: number) => this.replayLogPanel?.updateTick(tick),
        onComplete: () => {
          /* pause at last frame */
        },
        onStateChange: () => {
          this.replayControls?.update();
        },
        onSeek: () => this.events.emit('replaySeek'),
        onCampaignFrame: isCampaignReplay
          ? (data) => {
              this.enemyRenderer?.update(data.enemies);
              this.events.emit('campaignStateUpdate', {
                enemies: data.enemies,
                lives: data.lives,
                maxLives: replayData.campaign?.lives ?? data.lives,
                exitOpen: data.exitOpen,
                levelId: replayData.campaign?.levelId ?? 0,
                coopMode: replayData.campaign?.coopMode ?? false,
                gameState: {},
              });
            }
          : undefined,
      });

      const matchInfo = {
        matchId: replayData.matchId,
        gameMode: replayData.gameMode,
        playerCount: replayData.gameOver.placements.length,
      };

      this.replayControls = new ReplayControls(this.replayPlayer, matchInfo, () =>
        this.exitReplay(),
      );
      this.replayControls.mount();

      this.replayLogPanel = new ReplayLogPanel(replayData.log, (tick: number) => {
        this.replayPlayer?.seekToTick(tick);
        this.replayControls?.update();
      });
      this.replayLogPanel.mount();

      // Start playback from the beginning
      this.replayPlayer.seekTo(0);
      this.replayPlayer.play();
    } else if (simSpectate) {
      // Simulation spectate mode: listen on sim:state, no input sending.
      //
      // Every off() here passes its own handler. SocketClient.off(event) with no handler removes
      // EVERY listener for that event, and SimulationsTab keeps its own sim:state handler alive
      // for up to 5s while waiting for a batch's first state, plus a permanent sim:completed one.
      // The blanket removals below used to wipe both — so spectating a second batch from the admin
      // tab silently hung. (audit SOCKET-OFF-REF-1)
      this.localPlayerDead = true; // Force spectator mode
      this.simStateHandler = (data) => {
        this.updateState(data.state);
      };
      this.socketClient.on('sim:state', this.simStateHandler);

      // Handle game-to-game transitions within a batch
      this.simTransitionHandler = (data) => {
        // Wait for the next game's initial state, then restart the scene
        const nextStateHandler = (stateData: { batchId: string; state: GameState }) => {
          if (stateData.batchId !== data.batchId) return;
          this.socketClient.off('sim:state', nextStateHandler);

          // Restart scene with new initial state
          this.registry.set('initialGameState', stateData.state);
          this.registry.set('simulationSpectate', { batchId: data.batchId });
          this.scene.restart();
        };
        // Temporarily swap to the transition handler — remove only ours.
        if (this.simStateHandler) {
          this.socketClient.off('sim:state', this.simStateHandler);
        }
        this.simStateHandler = nextStateHandler;
        this.socketClient.on('sim:state', nextStateHandler);
      };
      this.socketClient.on('sim:gameTransition', this.simTransitionHandler);

      // When the batch completes, back to it in the admin panel
      this.simCompletedHandler = () => this.leaveSimulationSpectate(simSpectate.batchId);
      this.socketClient.on('sim:completed', this.simCompletedHandler);

      // Escape stops watching. There was no way out before the batch finished — Escape and
      // Start were switched off here, and the HUD has no leave button.
      this.pauseKeyHandler = (e: KeyboardEvent) => {
        if (e.code === 'Escape') {
          e.preventDefault();
          if (!e.repeat) this.leaveSimulationSpectate(simSpectate.batchId);
        }
      };
      window.addEventListener('keydown', this.pauseKeyHandler);
    } else if (this.registry.get('campaignMode')) {
      // Campaign mode: listen on campaign-specific events
      this.campaignMode = true;
      this.campaignCoopMode = !!this.registry.get('campaignCoopMode');
      this.localCoopMode = !!this.registry.get('localCoopMode');

      this.buddyMode = !!this.registry.get('buddyMode');

      // Set up local co-op input handler
      if (this.localCoopMode) {
        const coopConfig =
          (this.registry.get('localCoopConfig') as LocalCoopConfig | undefined) ||
          DEFAULT_LOCAL_COOP_CONFIG;
        this.coopCameraMode = coopConfig.cameraMode;
        this.localCoopInput = new LocalCoopInput(this.gamepadManager, coopConfig);
        // Determine P2's ID from the initial state (second player in the player list)
        const initialState = this.registry.get('initialGameState') as GameState | undefined;
        if (initialState && initialState.players.length >= 2) {
          const p2 = initialState.players.find((p) => p.id !== this.localPlayerId);
          if (p2) this.localP2Id = p2.id;
        }

        // Set up buddy rendering (smaller sprite with glow)
        if (this.buddyMode && this.localP2Id) {
          const buddyConfig = this.registry.get('buddyConfig') as
            { name: string; color: string; size: number } | undefined;
          const sizePercent = buddyConfig ? Math.round(buddyConfig.size * 100) : 60;
          const glowColor = buddyConfig
            ? parseInt(buddyConfig.color.replace('#', ''), 16)
            : 0x44aaff;
          this.playerRenderer.setBuddyPlayer(this.localP2Id, sizePercent, glowColor);
        }
      }

      // Generate enemy textures from loaded enemy types
      const campaignEnemyTypes = this.registry.get('campaignEnemyTypes');
      if (campaignEnemyTypes) {
        EnemyTextureGenerator.generateForLevel(this, campaignEnemyTypes);
      }
      this.enemyRenderer = new EnemySpriteRenderer(this, this.styledFx);
      if (campaignEnemyTypes) this.enemyRenderer.setEnemyTypes(campaignEnemyTypes);

      this.campaignStateHandler = (state: CampaignGameState) => {
        this.lastCampaignState = state;
        this.updateState(state.gameState);
        this.enemyRenderer?.update(state.enemies);
        // Emit campaign state as Phaser event so HUDScene can listen without
        // needing its own socket listener (avoids shared-listener cleanup bugs)
        this.events.emit('campaignStateUpdate', state);
      };
      this.socketClient.on('campaign:state', this.campaignStateHandler);

      this.campaignLevelCompleteHandler = (data) => {
        this.registry.set('gameOverData', {
          campaignResult: true,
          success: true,
          levelId: data.levelId,
          timeSeconds: data.timeSeconds,
          stars: data.stars,
          nextLevelId: data.nextLevelId,
        });
        this.scene.stop('HUDScene');
        this.scene.start('GameOverScene');
      };
      this.socketClient.on('campaign:levelComplete', this.campaignLevelCompleteHandler);

      this.campaignGameOverHandler = (data) => {
        this.registry.set('gameOverData', {
          campaignResult: true,
          success: false,
          levelId: data.levelId,
          reason: data.reason,
        });
        this.scene.stop('HUDScene');
        this.scene.start('GameOverScene');
      };
      this.socketClient.on('campaign:gameOver', this.campaignGameOverHandler);

      // Enemy defeated: burst + SFX at the tile, heavier for a boss (audit G7)
      this.campaignEnemyDiedHandler = (data) => {
        this.effectSystem?.onEnemyDied(data.position, data.isBoss);
      };
      this.socketClient.on('campaign:enemyDied', this.campaignEnemyDiedHandler);

      // Exit opened: pulse the exit tile and chime (audit G7)
      this.campaignExitOpenedHandler = (data) => {
        audioManager.powerUpCollect();
        this.pulseTile(data.position.x, data.position.y);
      };
      this.socketClient.on('campaign:exitOpened', this.campaignExitOpenedHandler);

      // Life lost: the campaign never emits game:playerDied, so the death SFX/shake and the HUD
      // lives flash both hang off this event instead (audit G7)
      this.campaignPlayerDiedHandler = (data) => {
        this.effectSystem?.triggerPlayerDied({ playerId: data.playerId, killerId: null });
        this.events.emit('campaignPlayerDied', data);
      };
      this.socketClient.on('campaign:playerDied', this.campaignPlayerDiedHandler);

      // Co-op specific listeners
      if (this.campaignCoopMode) {
        this.campaignLockedInHandler = (data) => {
          // Visual indicator: pulse the locked player's sprite
          const sprite = this.playerRenderer?.getSprite(data.playerId);
          if (sprite) {
            sprite.setTint(0x00ff88);
            this.tweens.add({
              targets: sprite,
              alpha: { from: 1, to: 0.7 },
              duration: 600,
              yoyo: true,
              repeat: -1,
            });
          }
        };
        this.socketClient.on('campaign:playerLockedIn', this.campaignLockedInHandler);

        this.campaignPartnerLeftHandler = (data) => {
          const notifications = this.registry.get('notifications');
          if (notifications) {
            const reason =
              data.reason === 'disconnected'
                ? t('ui:coop.partnerDisconnected')
                : t('ui:coop.partnerLeft');
            notifications.info(reason);
          }
        };
        this.socketClient.on('campaign:partnerLeft', this.campaignPartnerLeftHandler);

        // The partner paused or resumed the shared level: mirror it, so neither player is left
        // with a frozen level and no menu.
        this.campaignPauseStateHandler = (data) => {
          if (data.paused && !this.paused) {
            this.paused = true;
            this.showPauseOverlay();
          } else if (!data.paused && this.paused && this.pauseOverlay) {
            this.paused = false;
            this.hidePauseOverlay();
          }
        };
        this.socketClient.on('campaign:pauseState', this.campaignPauseStateHandler);

        // The leader restarted the level: follow them into the new session
        this.campaignCoopStartHandler = (data) => {
          this.paused = false;
          this.hidePauseOverlay();
          enterCoopLevel(this, data);
        };
        this.socketClient.on('campaign:coopStart', this.campaignCoopStartHandler);
      }

      // Escape key to toggle pause menu
      this.pauseKeyHandler = (e: KeyboardEvent) => {
        if (e.code === 'Escape') {
          e.preventDefault();
          if (this.paused) {
            this.resumeCampaign();
          } else {
            this.pauseCampaign();
          }
        }
      };
      window.addEventListener('keydown', this.pauseKeyHandler);
    } else if (this.openWorldMode) {
      // Open world uses its own state event
      this.openWorldStateHandler = (state) => {
        this.updateState(state);
      };
      this.socketClient.on('openworld:state', this.openWorldStateHandler);

      // Handle round transitions
      this.openWorldRoundEndHandler = (data) => {
        // HUDScene handles the scoreboard overlay via Phaser events
        this.events.emit('openWorldRoundEnd', data);
      };
      this.socketClient.on('openworld:roundEnd', this.openWorldRoundEndHandler);

      this.openWorldRoundStartHandler = (data) => {
        this.applyOpenWorldState(data.state);
        this.events.emit('openWorldRoundStart', data);
      };
      this.socketClient.on('openworld:roundStart', this.openWorldRoundStartHandler);

      // Scoreboard feed for the HUD. Cached in the registry because HUDScene can mount later
      // than this scene (the landing's background arena only shows its HUD once revealed).
      this.openWorldInfoHandler = (data) => {
        this.registry.set('openWorldInfo', data);
        this.events.emit('openWorldInfo', data);
      };
      this.socketClient.on('openworld:info', this.openWorldInfoHandler);

      this.openWorldScoreHandler = (entry) => {
        this.events.emit('openWorldScoreUpdate', entry);
      };
      this.socketClient.on('openworld:scoreUpdate', this.openWorldScoreHandler);

      this.openWorldAfkKickHandler = () => this.leaveOpenWorld();
      this.socketClient.on('openworld:afkKick', this.openWorldAfkKickHandler);

      // Escape key to toggle leave menu
      this.pauseKeyHandler = (e: KeyboardEvent) => {
        if (e.code === 'Escape') {
          e.preventDefault();
          if (this.paused) {
            this.hideLeaveOverlay();
          } else {
            this.showLeaveOverlay();
          }
        }
      };
      window.addEventListener('keydown', this.pauseKeyHandler);
    } else {
      this.gameStateHandler = (state) => {
        this.updateState(state);
      };
      this.socketClient.on('game:state', this.gameStateHandler);

      // Staff watching from the admin panel: spectator camera, and back to the panel at the end
      if (adminSpectate) this.localPlayerDead = true;

      this.gameOverHandler = (data) => {
        if (adminSpectate) {
          this.leaveAdminSpectate();
          return;
        }
        // How each player looked, for the results podium (ids are user ids, bots negative).
        const looks: Record<number, { color: number; eyes: EyeStyle }> = {};
        for (const p of data.placements) {
          const look = this.playerRenderer?.lookOf(p.userId);
          if (look) looks[p.userId] = look;
        }
        this.registry.set('gameOverData', { ...data, looks });
        this.scene.stop('HUDScene');
        this.scene.start('GameOverScene');
      };
      this.socketClient.on('game:over', this.gameOverHandler);

      // After a reconnect within its grace period the server puts us back into the match and
      // re-sends its full state, which also restores the tile diffs missed meanwhile.
      this.gameStartHandler = (state) => {
        this.resyncTimer?.remove();
        this.resyncTimer = null;
        this.updateState(state);
      };
      this.socketClient.on('game:start', this.gameStartHandler);

      // Kicked by staff, or the room was closed: the server has already taken us out of the match
      // and stopped sending it, so only LobbyScene listening left the match frozen.
      this.adminKickedHandler = (data) => {
        this.registry.get('notifications')?.error(data.reason || t('ui:rooms.kicked'));
        if (adminSpectate) this.leaveAdminSpectate();
        else this.leaveMatch();
      };
      this.socketClient.on('admin:kicked', this.adminKickedHandler);

      if (!this.spectatorOnly) void this.loadEmoteMode();

      // Escape key to toggle leave game menu (multiplayer). Staff watching a room lose nothing by
      // leaving — the menu's "you will die and lose all progress" is not about them.
      this.pauseKeyHandler = (e: KeyboardEvent) => {
        if (e.code === 'Escape') {
          e.preventDefault();
          if (adminSpectate) {
            if (!e.repeat) this.leaveAdminSpectate();
          } else if (this.paused) {
            this.hideLeaveOverlay();
          } else {
            this.showLeaveOverlay();
          }
        }
      };
      window.addEventListener('keydown', this.pauseKeyHandler);
    }

    if (!replayMode) {
      this.reconnectHandler = () => this.onSocketReconnect();
      this.socketClient.onReconnect(this.reconnectHandler);
    }

    // Camera setup
    if (initialState) {
      this.applyCameraBounds(initialState.map.width, initialState.map.height);
      this.initSplitScreen();
      // Split-screen bounds and zoom need the second camera, which exists only now.
      if (this.p2Camera) {
        this.applyCameraBounds(initialState.map.width, initialState.map.height);
      }
    }

    // Re-apply camera bounds when viewport resizes.
    //
    // `this.scale` is the game-wide ScaleManager, not scene-scoped, so this survives the scene.
    // It is registered on every create() and must be removed in shutdown(), or each game played
    // leaves another live closure holding a dead scene — and its lastGameState — alive.
    // (audit SCENE-RESIZE-LEAK-1)
    this.onResize = (gameSize: Phaser.Structs.Size) => {
      this.cameras.main.setSize(gameSize.width, gameSize.height);
      if (this.lastGameState) {
        this.applyCameraBounds(this.lastGameState.map.width, this.lastGameState.map.height);
      }
      if (this.localCoopMode && this.p2Camera && this.coopCameraMode !== 'shared') {
        this.updateSplitViewports(gameSize.width, gameSize.height);
      }
    };
    this.scale.on('resize', this.onResize);

    this.registry.set('spectateTargetId', null);
  }

  /** Fill in the once-only fields of a tick state from the caches (see cosmeticsById). */
  private hydrateState(state: GameState): void {
    for (const p of state.players) {
      if (p.cosmetics) {
        this.cosmeticsById.set(p.id, p.cosmetics);
      } else {
        const cached = this.cosmeticsById.get(p.id);
        if (cached) p.cosmetics = cached;
      }
    }
    const explosions = state.explosions;
    for (const e of explosions) {
      if (e.cells.length > 0) {
        this.explosionCellsById.set(e.id, e.cells);
      } else {
        const cached = this.explosionCellsById.get(e.id);
        if (cached) e.cells = cached;
      }
    }
    // Forget explosions that are gone so the cache stays bounded in a long open-world session.
    if (this.explosionCellsById.size > explosions.length + 16) {
      const live = new Set<string>();
      for (const e of explosions) live.add(e.id);
      for (const id of this.explosionCellsById.keys()) {
        if (!live.has(id)) this.explosionCellsById.delete(id);
      }
    }
  }

  private updateState(state: GameState): void {
    this.hydrateState(state);
    this.lastGameState = state;

    // Countdown overlay trigger — show during countdown, not after
    if (state.status === 'countdown' && !this.hasShownCountdown) {
      this.hasShownCountdown = true;
      this.countdownOverlay?.show();
    }

    // Update tile map — apply diffs to stored tiles, or use full tiles for replays/initial state
    const tileMap = this.tileMap;
    if (tileMap && this.storedTiles) {
      if (state.tileDiffs && state.tileDiffs.length > 0) {
        // Apply tile diffs to our stored copy, and to the renderer cell by cell — the full-grid
        // rescan (updateTiles) is for the paths that actually carry a full grid. (audit F5)
        for (const diff of state.tileDiffs) {
          this.storedTiles[diff.y][diff.x] = diff.type;
        }
        const destroyed = tileMap.applyTileDiffs(state.tileDiffs);
        if (destroyed.length > 0) {
          this.effectSystem?.onTilesDestroyed(destroyed);
        }
      } else if (state.map.tiles && state.map.tiles.length > 0) {
        // Full tile update (initial state, replays, simulations)
        const destroyed = tileMap.updateTiles(state.map.tiles);
        if (destroyed.length > 0) {
          this.effectSystem?.onTilesDestroyed(destroyed);
        }
        // Update stored tiles from full state
        this.storedTiles = state.map.tiles.map((row) => [...row]);
      }
    } else if (tileMap && state.map.tiles && state.map.tiles.length > 0) {
      // No stored tiles yet (e.g. simulation spectate joining mid-game)
      this.storedTiles = state.map.tiles.map((row) => [...row]);
      const destroyed = tileMap.updateTiles(state.map.tiles);
      if (destroyed.length > 0) {
        this.effectSystem?.onTilesDestroyed(destroyed);
      }
    }

    this.playerRenderer?.update(state.players);
    this.bombRenderer?.update(state.bombs);
    this.explosionRenderer?.update(state.explosions);
    this.powerUpRenderer?.update(state.powerUps);

    if (state.zone) {
      this.zoneRenderer?.update(state.zone, state.map.width, state.map.height);
    }

    if (state.hillZone) {
      this.hillZoneRenderer?.update(state.hillZone, state.kothScores, state.pendingHillZone);
    }

    // Update map events (meteors, etc.)
    this.mapEventRenderer?.update(state.mapEvents, state.tick);

    // Update effect system alive state
    const me = state.players.find((p) => p.id === this.localPlayerId);
    if (me) {
      this.effectSystem?.setLocalPlayerAlive(me.alive);
    }

    // Update HUD
    this.events.emit('stateUpdate', state);
  }

  /** Brief highlight ring on a tile (used when the campaign exit opens). */
  private pulseTile(tileX: number, tileY: number): void {
    if (!getSettings().animations) return;
    const px = tileX * TILE_SIZE + TILE_SIZE / 2;
    const py = tileY * TILE_SIZE + TILE_SIZE / 2;
    const ring = this.add.graphics();
    ring.setDepth(DEPTH.PULSE);
    ring.lineStyle(3, 0x44ff88, 0.9);
    ring.strokeRect(-TILE_SIZE / 2, -TILE_SIZE / 2, TILE_SIZE, TILE_SIZE);
    ring.fillStyle(0x44ff88, 0.25);
    ring.fillRect(-TILE_SIZE / 2, -TILE_SIZE / 2, TILE_SIZE, TILE_SIZE);
    ring.setPosition(px, py);
    this.tweens.add({
      targets: ring,
      scale: { from: 0.6, to: 1.6 },
      alpha: { from: 1, to: 0 },
      duration: 500,
      repeat: 2,
      ease: 'Quad.easeOut',
      onComplete: () => ring.destroy(),
    });
  }

  /**
   * Drawn styles: freeze the picture for a moment when someone is knocked out, with a small
   * camera kick. Only on screen (the server keeps running); in the open world only for knockouts
   * that involve you, since strangers' knockouts are constant there.
   */
  private hitPause(victim: number, killer: number | null): void {
    if (!this.styledFx || !getSettings().animations || !qualityAtLeast('medium')) return;
    if (this.openWorldMode && victim !== this.localPlayerId && killer !== this.localPlayerId) {
      return;
    }
    const now = this.time.now;
    if (now < this.hitPauseUntil) return;
    this.hitPauseUntil = now + 80;
    this.tweens.timeScale = 0;
    this.anims.globalTimeScale = 0;
    if (getSettings().screenShake) this.cameras.main.shake(120, 0.004);
  }

  override update(time: number, delta: number): void {
    if (this.hitPauseUntil) {
      if (time < this.hitPauseUntil) {
        delta = 0;
      } else {
        this.hitPauseUntil = 0;
        this.tweens.timeScale = 1;
        this.anims.globalTimeScale = 1;
      }
    }
    this.stylePost?.watch(time);
    this.ambient?.frame();

    // Detect local player death / campaign respawn
    if (this.lastGameState) {
      const me = this.lastGameState.players.find((p) => p.id === this.localPlayerId);
      if (!this.localPlayerDead && me && !me.alive) {
        this.localPlayerDead = true;
        const cam = this.cameras.main;
        this.freeCamX = cam.scrollX + cam.width / 2;
        this.freeCamY = cam.scrollY + cam.height / 2;
      } else if (this.localPlayerDead && me && me.alive && !this.spectatorOnly) {
        // Player respawned (campaign, deathmatch, open world) — exit spectator mode
        this.localPlayerDead = false;
        this.spectateTargetId = null;
        // Snap camera to respawn position (avoid slow lerp from distant free-cam)
        const cam = this.cameras.main;
        const px = me.position.x * TILE_SIZE + TILE_SIZE / 2;
        const py = me.position.y * TILE_SIZE + TILE_SIZE / 2;
        let snapX = px - cam.width / 2;
        let snapY = py - cam.height / 2;
        if (this.openWorldMode && this.lastGameState?.map?.wrapping) {
          const worldW = this.lastGameState.map.width * TILE_SIZE;
          const worldH = this.lastGameState.map.height * TILE_SIZE;
          snapX = wrapX(snapX, worldW);
          snapY = wrapY(snapY, worldH);
        }
        cam.scrollX = snapX;
        cam.scrollY = snapY;
      }
    }

    // Check for spectate target set by HUD click
    const pendingTarget = this.registry.get('spectateTargetId');
    if (pendingTarget !== null && pendingTarget !== undefined) {
      this.spectateTargetId = pendingTarget;
      this.registry.set('spectateTargetId', null);
    }

    // Gamepad menu buttons (pause/emote) — polled every frame, not throttled
    this.pollGamepadMenu();

    this.processInput();
    // Sprites move toward their tick targets once per rendered frame, before the camera follows
    // them, so both are smooth at the display's rate rather than the 20 Hz state rate. (audit F2)
    this.playerRenderer?.frame(delta);
    this.enemyRenderer?.frame(delta);
    this.updateCamera();
    // After updateCamera, so the ghosts are culled against this frame's worldView. No-ops for
    // non-wrapping maps and when the visible tile range hasn't changed. (audit TILE-GHOST-1)
    this.tileMap?.updateGhosts();
    this.updatePartnerArrows();

    // Update emote bubble positions to follow players — only while a bubble is actually showing,
    // and reusing the stored point objects rather than allocating per player per frame.
    // (audit F5)
    if (this.emoteRenderer?.hasActive() && this.lastGameState) {
      const positions = this._emotePositions;
      for (const p of this.lastGameState.players) {
        if (!p.alive) {
          positions.delete(p.id);
          continue;
        }
        let pt = positions.get(p.id);
        if (!pt) {
          pt = { x: 0, y: 0 };
          positions.set(p.id, pt);
        }
        pt.x = p.position.x * TILE_SIZE + TILE_SIZE / 2;
        pt.y = p.position.y * TILE_SIZE + TILE_SIZE / 2;
      }
      this.emoteRenderer.update(positions);
    }

    // Drive replay playback from Phaser's frame loop
    if (this.replayPlayer) {
      const advanced = this.replayPlayer.tick(delta);
      if (advanced) {
        this.replayControls?.update();
      }
    }
  }

  private applyCameraBounds(mapW: number, mapH: number): void {
    const cam = this.cameras.main;
    const worldW = mapW * TILE_SIZE;
    const worldH = mapH * TILE_SIZE;

    // Cameras zoom by the render ratio: the canvas is in device pixels (see art/hidpi.ts).
    const r = renderRatio();

    // Wrapping maps: no bounds — ghost tiles handle the visual continuity
    if (this.lastGameState?.map?.wrapping || this.openWorldMode) {
      cam.setZoom(r);
      cam.removeBounds();
      cam.centerOn(worldW / 2, worldH / 2);
      return;
    }

    if (this.coopCameraMode !== 'shared' && this.p2Camera) {
      // Split-screen: use tight bounds and auto-zoom to fill each viewport
      const fitZoom = (c: Phaser.Cameras.Scene2D.Camera) => {
        const zx = c.width / worldW;
        const zy = c.height / worldH;
        return Phaser.Math.Clamp(Math.min(zx, zy), 0.5 * r, 3.0 * r);
      };

      this.splitBaseZoom = fitZoom(cam);
      cam.setZoom(this.splitBaseZoom);
      cam.setBounds(0, 0, worldW, worldH);
      cam.centerOn(worldW / 2, worldH / 2);

      const p2Zoom = fitZoom(this.p2Camera);
      this.p2Camera.setZoom(p2Zoom);
      this.p2Camera.setBounds(0, 0, worldW, worldH);
      this.p2Camera.centerOn(worldW / 2, worldH / 2);
      return;
    }

    // When the world is smaller than the viewport, expand bounds so the camera
    // can center the world instead of being clamped to (0,0). Bounds are in world units.
    cam.setZoom(r);
    const viewW = cam.width / r;
    const viewH = cam.height / r;
    const boundsX = Math.min(0, (worldW - viewW) / 2);
    const boundsY = Math.min(0, (worldH - viewH) / 2);
    const boundsW = Math.max(worldW, viewW);
    const boundsH = Math.max(worldH, viewH);

    cam.setBounds(boundsX, boundsY, boundsW, boundsH);
    cam.centerOn(worldW / 2, worldH / 2);
  }

  private initSplitScreen(): void {
    if (!this.localCoopMode || this.coopCameraMode === 'shared' || this.splitScreenInitialized) {
      return;
    }
    this.splitScreenInitialized = true;

    const cam = this.cameras.main;
    const w = this.scale.width;
    const h = this.scale.height;

    if (this.coopCameraMode === 'split-h') {
      cam.setViewport(0, 0, w, Math.floor(h / 2));
      this.p2Camera = this.cameras.add(0, Math.floor(h / 2), w, Math.ceil(h / 2));
    } else {
      cam.setViewport(0, 0, Math.floor(w / 2), h);
      this.p2Camera = this.cameras.add(Math.floor(w / 2), 0, Math.ceil(w / 2), h);
    }

    this.stylePost?.addCamera(this.p2Camera);

    // Divider and off-screen partner arrows (DOM, so the cameras' zoom leaves them alone).
    // Bounds + zoom are applied by applyCameraBounds() which is called right after.
    this.splitOverlay = new SplitScreenOverlay(this.coopCameraMode);
  }

  private updateSplitViewports(w: number, h: number): void {
    if (!this.p2Camera) return;
    const cam = this.cameras.main;
    if (this.coopCameraMode === 'split-h') {
      cam.setViewport(0, 0, w, Math.floor(h / 2));
      this.p2Camera.setViewport(0, Math.floor(h / 2), w, Math.ceil(h / 2));
    } else if (this.coopCameraMode === 'split-v') {
      cam.setViewport(0, 0, Math.floor(w / 2), h);
      this.p2Camera.setViewport(Math.floor(w / 2), 0, Math.ceil(w / 2), h);
    }
    // Recalculate zoom for new viewport sizes
    if (this.lastGameState) {
      this.applyCameraBounds(this.lastGameState.map.width, this.lastGameState.map.height);
    }
  }

  private updatePartnerArrows(): void {
    if (this.coopCameraMode === 'shared' || !this.p2Camera || !this.splitOverlay) return;

    const p1Sprite = this.playerRenderer?.getSprite(this.localPlayerId);
    const p2Sprite = this.playerRenderer?.getSprite(this.localP2Id);

    this.splitOverlay.setArrow(0, this.partnerArrow(this.cameras.main, p1Sprite, p2Sprite));
    this.splitOverlay.setArrow(1, this.partnerArrow(this.p2Camera, p2Sprite, p1Sprite));
  }

  /**
   * Where `cam`'s view shows the arrow toward an off-screen partner, in CSS pixels from the top
   * left of the game; null while the partner is in view.
   */
  private partnerArrow(
    cam: Phaser.Cameras.Scene2D.Camera,
    localSprite: Phaser.GameObjects.Sprite | undefined,
    partnerSprite: Phaser.GameObjects.Sprite | undefined,
  ): ArrowPlacement | null {
    if (!partnerSprite || !localSprite) return null;
    const r = renderRatio();
    const view = cam.worldView;

    // Positions in the camera's viewport, in canvas pixels
    const localX = (partnerSprite.x - view.x) * cam.zoom;
    const localY = (partnerSprite.y - view.y) * cam.zoom;

    // Check if visible within viewport
    const pad = 20 * r;
    if (localX >= pad && localX <= cam.width - pad && localY >= pad && localY <= cam.height - pad) {
      return null;
    }

    // Direction from local player to off-screen partner (line connecting the two)
    const myX = (localSprite.x - view.x) * cam.zoom;
    const myY = (localSprite.y - view.y) * cam.zoom;
    const angle = Math.atan2(localY - myY, localX - myX);

    // Find edge intersection from local player along the player-to-partner line
    const edgePad = 24 * r;
    const hw = cam.width / 2 - edgePad;
    const hh = cam.height / 2 - edgePad;
    const cx = cam.width / 2;
    const cy = cam.height / 2;
    // Ray from myX,myY in direction angle — find where it hits the viewport edge
    let tMin = Infinity;
    if (Math.abs(Math.cos(angle)) > 0.001) {
      const tRight = (cx + hw - myX) / Math.cos(angle);
      const tLeft = (cx - hw - myX) / Math.cos(angle);
      if (tRight > 0) tMin = Math.min(tMin, tRight);
      if (tLeft > 0) tMin = Math.min(tMin, tLeft);
    }
    if (Math.abs(Math.sin(angle)) > 0.001) {
      const tBottom = (cy + hh - myY) / Math.sin(angle);
      const tTop = (cy - hh - myY) / Math.sin(angle);
      if (tBottom > 0) tMin = Math.min(tMin, tBottom);
      if (tTop > 0) tMin = Math.min(tMin, tTop);
    }
    if (!isFinite(tMin)) tMin = 1;

    // Clamp to viewport bounds
    const arrowX = Math.max(edgePad, Math.min(cam.width - edgePad, myX + Math.cos(angle) * tMin));
    const arrowY = Math.max(edgePad, Math.min(cam.height - edgePad, myY + Math.sin(angle) * tMin));
    return { x: (cam.x + arrowX) / r, y: (cam.y + arrowY) / r, angle };
  }

  private handleReplayTickEvents(events: ReplayTickEvents): void {
    if (events.bombThrown) {
      for (const thrown of events.bombThrown) {
        this.bombRenderer?.registerThrow(thrown.bombId, thrown.from, thrown.to);
      }
    }
    for (const explosion of events.explosions) {
      this.effectSystem?.triggerExplosion(explosion);
    }
    for (const death of events.playerDied) {
      this.effectSystem?.triggerPlayerDied(death);
      // The HUD kill feed listens to the socket, which carries nothing during a replay
      this.events.emit('replayPlayerDied', death);
    }
  }

  private exitReplay(): void {
    this.replayPlayer?.destroy();
    this.replayControls?.destroy();
    this.replayLogPanel?.destroy();
    this.replayPlayer = null;
    this.replayControls = null;
    this.replayLogPanel = null;
    this.registry.remove('replayMode');
    this.registry.remove('replayData');
    this.registry.remove('initialGameState');
    this.registry.remove('campaignMode');
    this.registry.remove('campaignTheme');
    // Back to the admin tab (and page, or batch) the replay was started from
    const returnTo = this.registry.get('replayReturnTo') as AdminReturn | undefined;
    this.registry.remove('replayReturnTo');
    if (returnTo) this.registry.set('returnToAdmin', returnTo);
    this.scene.stop('HUDScene');
    this.scene.start('LobbyScene');
  }

  /**
   * Where the spectator free camera starts. A replay, a spectated simulation or a staff-spectated
   * room has no player of its own to start on, so it opens on the middle of the map — at (0,0) it
   * opened with the map's top-left corner in the centre of the screen. A player who dies in their
   * own match takes the camera over where it is (see update()).
   */
  private resetFreeCam(initialState: GameState | undefined): void {
    const map = this.spectatorOnly ? initialState?.map : undefined;
    this.freeCamX = map ? (map.width * TILE_SIZE) / 2 : 0;
    this.freeCamY = map ? (map.height * TILE_SIZE) / 2 : 0;
  }

  private updateCamera(): void {
    const cam = this.cameras.main;

    if (this.localPlayerDead) {
      cam.removeBounds();

      if (this.spectateTargetId !== null) {
        const targetPlayer = this.lastGameState?.players.find(
          (p) => p.id === this.spectateTargetId && p.alive,
        );
        if (targetPlayer) {
          const tx = targetPlayer.position.x * TILE_SIZE + TILE_SIZE / 2;
          const ty = targetPlayer.position.y * TILE_SIZE + TILE_SIZE / 2;
          cam.scrollX = Phaser.Math.Linear(cam.scrollX, tx - cam.width / 2, 0.06);
          cam.scrollY = Phaser.Math.Linear(cam.scrollY, ty - cam.height / 2, 0.06);
          this.freeCamX = cam.scrollX + cam.width / 2;
          this.freeCamY = cam.scrollY + cam.height / 2;
          return;
        }
        this.spectateTargetId = null;
      }

      cam.scrollX = this.freeCamX - cam.width / 2;
      cam.scrollY = this.freeCamY - cam.height / 2;
      return;
    }

    // Local co-op camera
    if (this.localCoopMode && this.localP2Id) {
      const p1Sprite = this.playerRenderer?.getSprite(this.localPlayerId);
      const p2Sprite = this.playerRenderer?.getSprite(this.localP2Id);

      if (this.coopCameraMode === 'shared') {
        // Shared auto-zoom: camera follows midpoint, zooms out as players separate
        if (p1Sprite && p2Sprite) {
          const midX = (p1Sprite.x + p2Sprite.x) / 2;
          const midY = (p1Sprite.y + p2Sprite.y) / 2;
          const dist = Phaser.Math.Distance.Between(p1Sprite.x, p1Sprite.y, p2Sprite.x, p2Sprite.y);
          const r = renderRatio();
          const maxDist = Math.max(cam.width, cam.height) / r;
          const targetZoom = Phaser.Math.Clamp(1.0 - (dist / maxDist) * 0.6, 0.5, 1.0) * r;
          cam.zoom = Phaser.Math.Linear(cam.zoom, targetZoom, 0.05);
          // The camera zooms about its centre, so centring is the same at any zoom.
          cam.scrollX = Phaser.Math.Linear(cam.scrollX, midX - cam.width / 2, 0.15);
          cam.scrollY = Phaser.Math.Linear(cam.scrollY, midY - cam.height / 2, 0.15);
          return;
        }
        // One player dead — follow the alive one
        const aliveSprite = p1Sprite || p2Sprite;
        if (aliveSprite) {
          cam.zoom = Phaser.Math.Linear(cam.zoom, renderRatio(), 0.05);
          cam.scrollX = Phaser.Math.Linear(cam.scrollX, aliveSprite.x - cam.width / 2, 0.15);
          cam.scrollY = Phaser.Math.Linear(cam.scrollY, aliveSprite.y - cam.height / 2, 0.15);
          return;
        }
      } else if (this.lastGameState) {
        // Split-screen: follow player per-axis, but lock to world center
        // on axes where the zoomed map already fits within the viewport
        const worldW = this.lastGameState.map.width * TILE_SIZE;
        const worldH = this.lastGameState.map.height * TILE_SIZE;

        const followAxis = (
          c: Phaser.Cameras.Scene2D.Camera,
          sprite: Phaser.GameObjects.Sprite | undefined,
        ) => {
          if (!sprite) return;
          // The camera zooms about its centre: scroll + size / 2 is the view's centre.
          const fitsX = worldW * c.zoom <= c.width;
          const fitsY = worldH * c.zoom <= c.height;
          const targetX = (fitsX ? worldW / 2 : sprite.x) - c.width / 2;
          const targetY = (fitsY ? worldH / 2 : sprite.y) - c.height / 2;
          c.scrollX = Phaser.Math.Linear(c.scrollX, targetX, 0.15);
          c.scrollY = Phaser.Math.Linear(c.scrollY, targetY, 0.15);
        };

        followAxis(cam, p1Sprite);
        if (this.p2Camera) followAxis(this.p2Camera, p2Sprite);
        return;
      }
    }

    const sprite = this.playerRenderer?.getSprite(this.localPlayerId);
    if (!sprite) return;

    // Behind the landing menu its title and tagline sit at the screen centre: keep the guest a
    // quarter of the screen above them until the landing docks or the guest takes over.
    const liftY = this.registry.get('landingTitle') ? (cam.height * 0.25) / cam.zoom : 0;
    const targetX = sprite.x - cam.width / 2;
    const targetY = sprite.y + liftY - cam.height / 2;

    if (this.openWorldMode && this.lastGameState?.map?.wrapping) {
      const worldW = this.lastGameState.map.width * TILE_SIZE;
      const worldH = this.lastGameState.map.height * TILE_SIZE;

      // Wrap target to canonical range, then shortest-path interpolation
      const wrappedTargetX = wrapX(targetX, worldW);
      const wrappedTargetY = wrapY(targetY, worldH);

      let dx = wrappedTargetX - cam.scrollX;
      let dy = wrappedTargetY - cam.scrollY;
      if (dx > worldW / 2) dx -= worldW;
      else if (dx < -worldW / 2) dx += worldW;
      if (dy > worldH / 2) dy -= worldH;
      else if (dy < -worldH / 2) dy += worldH;

      cam.scrollX += dx * 0.15;
      cam.scrollY += dy * 0.15;

      // Keep camera in canonical range
      cam.scrollX = wrapX(cam.scrollX, worldW);
      cam.scrollY = wrapY(cam.scrollY, worldH);
    } else {
      cam.scrollX = Phaser.Math.Linear(cam.scrollX, targetX, 0.15);
      cam.scrollY = Phaser.Math.Linear(cam.scrollY, targetY, 0.15);
    }
  }

  /** Poll gamepad Start (pause) and Y (emote wheel) — runs every frame, unthrottled */
  private pollGamepadMenu(): void {
    if (!this.gamepadManager) return;
    const menu = this.gamepadManager.pollMenu();

    // Start button = pause toggle (campaign) or leave overlay (multiplayer); spectators leave
    if (menu.pause) {
      const simSpectate = this.registry.get('simulationSpectate') as
        { batchId: string } | undefined;
      // A replay has its own controls (ReplayControls); Start must not pause a campaign that
      // is only being watched.
      if (this.replayControls) {
        // handled by ReplayControls
      } else if (this.campaignMode) {
        if (this.paused) this.resumeCampaign();
        else this.pauseCampaign();
      } else if (simSpectate) {
        this.leaveSimulationSpectate(simSpectate.batchId);
      } else if (this.registry.get('adminSpectate')) {
        this.leaveAdminSpectate();
      } else if (!this.registry.get('replayMode')) {
        if (this.paused) this.hideLeaveOverlay();
        else this.showLeaveOverlay();
      }
    }

    // Y button = emote wheel toggle (only when alive and playing)
    if (
      menu.emoteWheel &&
      this.emotesAllowed &&
      !this.localPlayerDead &&
      this.lastGameState?.status === 'playing'
    ) {
      if (this.emoteWheel!.isVisible()) {
        this.emoteWheel!.hide();
      } else {
        this.emoteWheel!.show((emoteId) => {
          this.socketClient.emit('game:emote', { emoteId });
        });
      }
    }
  }

  private processInput(): void {
    if (this.localPlayerDead) {
      const panSpeed = 5;
      if (this.keysDown.has('ArrowUp') || this.keysDown.has('KeyW')) this.freeCamY -= panSpeed;
      if (this.keysDown.has('ArrowDown') || this.keysDown.has('KeyS')) this.freeCamY += panSpeed;
      if (this.keysDown.has('ArrowLeft') || this.keysDown.has('KeyA')) this.freeCamX -= panSpeed;
      if (this.keysDown.has('ArrowRight') || this.keysDown.has('KeyD')) this.freeCamX += panSpeed;

      // Gamepad spectator input
      const gpSpec = this.gamepadManager?.pollSpectator();
      if (gpSpec) {
        if (gpSpec.panX !== 0 || gpSpec.panY !== 0) {
          this.freeCamX += gpSpec.panX * panSpeed;
          this.freeCamY += gpSpec.panY * panSpeed;
          this.spectateTargetId = null;
        }
        // In a replay LB/RB seek (ReplayControls); they used to switch the followed player too.
        // (audit N2)
        if ((gpSpec.nextPlayer || gpSpec.prevPlayer) && !this.replayControls) {
          this.cycleSpectateTarget(gpSpec.nextPlayer ? 1 : -1);
        }
      }

      if (this.lastGameState) {
        const worldW = this.lastGameState.map.width * TILE_SIZE;
        const worldH = this.lastGameState.map.height * TILE_SIZE;
        this.freeCamX = Phaser.Math.Clamp(this.freeCamX, 0, worldW);
        this.freeCamY = Phaser.Math.Clamp(this.freeCamY, 0, worldH);
      }
      return;
    }

    // Don't send inputs during countdown or pause
    if (this.lastGameState?.status !== 'playing') return;
    if (this.paused || this.emoteWheel?.isVisible()) {
      // A/B drive the menu or the wheel here; still held once it closes, they must not become a
      // bomb or a detonation.
      this.gamepadManager?.suppressHeldButtons();
      if (this.paused) return;
    }

    // Local co-op: route both P1 and P2 through LocalCoopInput (configurable presets)
    if (this.localCoopMode && this.localCoopInput) {
      // Each player at most once per tick. P2 was only held back by P1's input, so a P2 moving on
      // their own sent every frame and the server's per-socket limit dropped both players' inputs.
      const now = Date.now();
      if (now - this.lastInputTime >= TICK_MS) {
        const p1 = this.localCoopInput.pollP1();
        if (p1.direction || p1.action) {
          this.lastInputTime = now;
          this.lastInputSeq++;
          this.socketClient.emit('campaign:input', {
            seq: this.lastInputSeq,
            direction: p1.direction,
            action: p1.action,
            tick: this.lastGameState?.tick || 0,
          });
        }
      }

      if (this.localP2Id && now - this.lastP2InputTime >= TICK_MS) {
        const p2 = this.localCoopInput.pollP2();
        if (p2.direction || p2.action) {
          this.lastP2InputTime = now;
          this.lastInputSeq++;
          this.socketClient.emit('campaign:input', {
            seq: this.lastInputSeq,
            direction: p2.direction,
            action: p2.action,
            tick: this.lastGameState?.tick || 0,
            playerId: this.localP2Id,
          });
        }
      }
      return;
    }

    // Poll gamepad before throttle to capture just-pressed actions
    const gpInput = this.gamepadManager?.poll();
    if (gpInput?.action) {
      this.pendingGamepadAction = gpInput.action;
    }

    if (!this.cursors && !this.gamepadManager?.isConnected()) return;

    const now = Date.now();
    if (now - this.lastInputTime < TICK_MS) return;

    let direction: Direction | null = null;
    let action: 'bomb' | 'detonate' | 'throw' | null = null;

    // Keyboard input
    if (this.cursors) {
      if (this.cursors.up.isDown || this.wasd?.up.isDown) direction = 'up';
      else if (this.cursors.down.isDown || this.wasd?.down.isDown) direction = 'down';
      else if (this.cursors.left.isDown || this.wasd?.left.isDown) direction = 'left';
      else if (this.cursors.right.isDown || this.wasd?.right.isDown) direction = 'right';

      if (Phaser.Input.Keyboard.JustDown(this.spaceKey)) action = 'bomb';
      if (Phaser.Input.Keyboard.JustDown(this.detonateKey)) action = 'detonate';
      if (Phaser.Input.Keyboard.JustDown(this.throwKey)) action = 'throw';
    }

    // Gamepad input (fills nulls — keyboard takes priority)
    if (!direction && gpInput?.direction) direction = gpInput.direction;
    if (!action && this.pendingGamepadAction) {
      action = this.pendingGamepadAction;
      this.pendingGamepadAction = null;
    }

    if (direction || action) {
      this.lastInputTime = now;
      this.lastInputSeq++;

      // Play input SFX optimistically
      if (action === 'bomb') audioManager.bombPlace();
      else if (action === 'throw') audioManager.bombThrow();

      const input = {
        seq: this.lastInputSeq,
        direction,
        action,
        tick: this.lastGameState?.tick || 0,
      };
      if (this.campaignMode) {
        this.socketClient.emit('campaign:input', input);
      } else if (this.openWorldMode) {
        this.socketClient.emit('openworld:input', input);
      } else {
        this.socketClient.emit('game:input', input);
      }
    }
  }

  private cycleSpectateTarget(delta: number): void {
    if (!this.lastGameState) return;
    const alivePlayers = this.lastGameState.players.filter(
      (p) => p.alive && p.id !== this.localPlayerId,
    );
    if (alivePlayers.length === 0) return;

    const currentIdx = alivePlayers.findIndex((p) => p.id === this.spectateTargetId);
    let nextIdx: number;
    if (currentIdx === -1) {
      nextIdx = delta > 0 ? 0 : alivePlayers.length - 1;
    } else {
      nextIdx = (currentIdx + delta + alivePlayers.length) % alivePlayers.length;
    }
    this.spectateTargetId = alivePlayers[nextIdx].id;
  }

  private installSpectatorListeners(): void {
    this.keysDown.clear();
    const panKeys = [
      'ArrowUp',
      'ArrowDown',
      'ArrowLeft',
      'ArrowRight',
      'KeyW',
      'KeyA',
      'KeyS',
      'KeyD',
    ];
    this.boundKeyDown = (e: KeyboardEvent) => {
      const isArrow = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code);

      // In replay mode, arrow keys are reserved for timeline seek (ReplayControls)
      if (this.replayPlayer && isArrow) return;

      this.keysDown.add(e.code);
      if (this.localPlayerDead && isArrow) {
        e.preventDefault();
      }
      if (this.localPlayerDead && panKeys.includes(e.code)) {
        this.spectateTargetId = null;
      }
      if (this.localPlayerDead && e.code.startsWith('Digit')) {
        const num = parseInt(e.code.replace('Digit', ''));
        if (num >= 1 && num <= 9 && this.lastGameState) {
          const alivePlayers = this.lastGameState.players.filter(
            (p) => p.alive && p.id !== this.localPlayerId,
          );
          if (num <= alivePlayers.length) {
            this.spectateTargetId = alivePlayers[num - 1].id;
          }
        }
      }
    };
    this.boundKeyUp = (e: KeyboardEvent) => {
      this.keysDown.delete(e.code);
    };
    this.boundBlur = () => {
      this.keysDown.clear();
    };
    window.addEventListener('keydown', this.boundKeyDown);
    window.addEventListener('keyup', this.boundKeyUp);
    window.addEventListener('blur', this.boundBlur);
  }

  private removeSpectatorListeners(): void {
    if (this.boundKeyDown) {
      window.removeEventListener('keydown', this.boundKeyDown);
      this.boundKeyDown = null;
    }
    if (this.boundKeyUp) {
      window.removeEventListener('keyup', this.boundKeyUp);
      this.boundKeyUp = null;
    }
    if (this.boundBlur) {
      window.removeEventListener('blur', this.boundBlur);
      this.boundBlur = null;
    }
    this.keysDown.clear();
  }

  private static readonly DRAG_THRESHOLD = 4;

  private installMouseDragPan(): void {
    this.isDragging = false;

    this.input.on('pointerdown', (pointer: Phaser.Input.Pointer) => {
      if (!this.localPlayerDead) return;
      this.dragStartX = pointer.x;
      this.dragStartY = pointer.y;
      this.isDragging = false;
    });

    this.input.on('pointermove', (pointer: Phaser.Input.Pointer) => {
      if (!this.localPlayerDead || !pointer.isDown) return;

      const dx = pointer.x - this.dragStartX;
      const dy = pointer.y - this.dragStartY;

      if (!this.isDragging) {
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist < GameScene.DRAG_THRESHOLD * renderRatio()) return;
        this.isDragging = true;
        this.spectateTargetId = null;
      }

      const zoom = this.cameras.main.zoom;
      this.freeCamX -= (pointer.x - pointer.prevPosition.x) / zoom;
      this.freeCamY -= (pointer.y - pointer.prevPosition.y) / zoom;
    });

    this.input.on('pointerup', () => {
      if (!this.localPlayerDead) return;
      // In replay mode, a click (no drag) toggles play/pause
      if (!this.isDragging && this.replayPlayer) {
        this.replayPlayer.togglePlayPause();
        this.replayControls?.update();
      }
      this.isDragging = false;
    });
  }

  /** Destroy every composed renderer and drop the references. (audit C9) */
  /** The tile map for the current art style (drawn styles get floor layer + raised blocks). */
  private createTileMap(
    tiles: GameState['map']['tiles'],
    width: number,
    height: number,
    theme: string | undefined,
    wrapping: boolean,
  ): TileMapLike {
    if (this.styledFx) {
      return new StyledTileMap(this, this.styledFx.art, tiles, width, height, theme, wrapping);
    }
    return new TileMapRenderer(this, tiles, width, height, theme, wrapping);
  }

  private cleanupRenderers(): void {
    this.tileMap?.destroy();
    this.tileMap = null;
    this.styledFx?.destroy();
    this.styledFx = null;
    this.stylePost?.destroy();
    this.stylePost = null;
    this.ambient?.destroy();
    this.ambient = null;
    if (this.hitPauseUntil) {
      this.hitPauseUntil = 0;
      this.tweens.timeScale = 1;
      this.anims.globalTimeScale = 1;
    }
    this.playerRenderer?.destroy();
    this.playerRenderer = null;
    this.bombRenderer?.destroy();
    this.bombRenderer = null;
    this.explosionRenderer?.destroy();
    this.explosionRenderer = null;
    this.powerUpRenderer?.destroy();
    this.powerUpRenderer = null;
    this.zoneRenderer?.destroy();
    this.zoneRenderer = null;
    this.hillZoneRenderer?.destroy();
    this.hillZoneRenderer = null;
    this.effectSystem?.destroy();
    this.effectSystem = null;
    this.countdownOverlay?.destroy();
    this.countdownOverlay = null;
    this.mapEventRenderer?.destroy();
    this.mapEventRenderer = null;
    this.gamepadManager?.destroy();
    this.gamepadManager = null;
    this.enemyRenderer?.destroy();
    this.enemyRenderer = null;
    this.emoteRenderer?.destroy();
    this.emoteRenderer = null;
    this.emoteWheel?.hide();
    this.emoteWheel = null;
    this.storedTiles = null;
  }

  private pauseCampaign(): void {
    if (this.paused || !this.campaignMode) return;
    if (this.lastGameState?.status !== 'playing') return;
    // A refusal (too many presses, the level just ended) used to be dropped: the press did
    // nothing and said nothing.
    this.socketClient.emit('campaign:pause', (res) => {
      if (!res?.success) {
        this.registry.get('notifications')?.error(t('ui:game.pauseRefused'));
        return;
      }
      this.paused = true;
      this.showPauseOverlay();
    });
  }

  private resumeCampaign(): void {
    if (!this.paused) return;
    this.socketClient.emit('campaign:resume', (res) => {
      if (!res?.success) {
        this.registry.get('notifications')?.error(t('ui:game.resumeRefused'));
        return;
      }
      this.paused = false;
      this.hidePauseOverlay();
    });
  }

  private showLeaveOverlay(): void {
    if (this.paused) return;
    this.paused = true;
    this.hidePauseOverlay();
    const overlay = document.createElement('div');
    overlay.className = 'pause-overlay';
    setHtml(
      overlay,
      `
      <div class="pause-menu">
        <h2 class="pause-title">${t('ui:game.leaveTitle')}</h2>
        <p style="color: var(--text-muted); margin: 0; font-size: 14px;">${t('ui:game.leaveWarning')}</p>
        <button class="btn btn-primary pause-btn" id="leave-confirm" style="background: var(--danger);">${t('ui:game.leaveConfirm')}</button>
        <button class="btn btn-secondary pause-btn" id="leave-cancel">${t('ui:game.leaveCancel')}</button>
      </div>
    `,
    );
    document.body.appendChild(overlay);
    this.pauseOverlay = overlay;

    overlay.querySelector('#leave-confirm')!.addEventListener('click', () => {
      this.paused = false;
      this.hidePauseOverlay();
      if (this.registry.get('adminSpectate')) {
        this.leaveAdminSpectate();
        return;
      }
      if (this.openWorldMode) {
        this.socketClient.emit('openworld:leave');
      } else {
        this.socketClient.emit('room:leave');
      }
      this.leaveMatch();
    });
    overlay.querySelector('#leave-cancel')!.addEventListener('click', () => {
      this.hideLeaveOverlay();
    });

    // Disable Phaser keyboard captures so keys reach DOM buttons
    if (this.input.keyboard) this.input.keyboard.enabled = false;

    // Keyboard focus trap and ARIA
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    this.releaseFocusTrap = trapFocus(overlay);
    // Focus cancel button (safer default than destructive Leave)
    const cancelBtn = overlay.querySelector<HTMLElement>('#leave-cancel');
    if (cancelBtn) cancelBtn.focus();

    // Enable gamepad navigation for overlay buttons
    const gpNav = UIGamepadNavigator.getInstance();
    gpNav.setActive(true);
    gpNav.pushContext({
      id: 'leave-overlay',
      elements: () => [...overlay.querySelectorAll<HTMLElement>('.pause-btn')],
      onBack: () => this.hideLeaveOverlay(),
    });
  }

  private hideLeaveOverlay(): void {
    this.paused = false;
    this.hidePauseOverlay();
  }

  private showPauseOverlay(): void {
    this.hidePauseOverlay();
    // Only the session owner (always the first player) can restart an online co-op level; the
    // server rejects anyone else after they have already quit the session.
    const onlineCoopPartner =
      this.campaignCoopMode &&
      !this.localCoopMode &&
      this.lastGameState?.players[0]?.id !== this.localPlayerId;
    const overlay = document.createElement('div');
    overlay.className = 'pause-overlay';
    setHtml(
      overlay,
      `
      <div class="pause-menu">
        <h2 class="pause-title">${t('ui:game.pausedTitle')}</h2>
        <button class="btn btn-primary pause-btn" id="pause-continue">${t('ui:game.pauseContinue')}</button>
        ${onlineCoopPartner ? '' : `<button class="btn btn-secondary pause-btn" id="pause-restart">${t('ui:game.pauseRestartLevel')}</button>`}
        <button class="btn btn-ghost pause-btn" id="pause-exit">${t('ui:game.pauseExitLevel')}</button>
      </div>
    `,
    );
    document.body.appendChild(overlay);
    this.pauseOverlay = overlay;

    overlay.querySelector('#pause-continue')!.addEventListener('click', () => {
      this.resumeCampaign();
    });
    overlay.querySelector('#pause-restart')?.addEventListener('click', () => {
      const levelId = this.lastCampaignState?.levelId;
      if (!levelId) return;
      this.paused = false;
      this.hidePauseOverlay();
      this.socketClient.emit('campaign:quit');
      this.restartCampaignLevel(levelId);
    });
    overlay.querySelector('#pause-exit')!.addEventListener('click', () => {
      this.socketClient.emit('campaign:quit');
      this.exitCampaign();
    });

    // Disable Phaser keyboard captures so keys reach DOM buttons
    if (this.input.keyboard) this.input.keyboard.enabled = false;

    // Keyboard focus trap and ARIA
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    this.releaseFocusTrap = trapFocus(overlay);

    // Enable gamepad navigation for overlay buttons
    const gpNav = UIGamepadNavigator.getInstance();
    gpNav.setActive(true);
    gpNav.pushContext({
      id: 'pause-overlay',
      elements: () => [...overlay.querySelectorAll<HTMLElement>('.pause-btn')],
      onBack: () => this.resumeCampaign(),
    });
  }

  private hidePauseOverlay(): void {
    if (this.pauseOverlay) {
      if (this.releaseFocusTrap) {
        this.releaseFocusTrap();
        this.releaseFocusTrap = null;
      }
      // Re-enable Phaser keyboard captures
      if (this.input.keyboard) this.input.keyboard.enabled = true;
      const gpNav = UIGamepadNavigator.getInstance();
      gpNav.popContext('pause-overlay');
      gpNav.popContext('leave-overlay');
      gpNav.setActive(false);
      this.pauseOverlay.remove();
      this.pauseOverlay = null;
    }
  }

  /** Emotes follow the admin's emote mode, which the server enforces per role. */
  private async loadEmoteMode(): Promise<void> {
    const request = this.emoteModeRequest;
    let mode: ChatMode = 'everyone';
    try {
      mode = (await ApiClient.get<{ mode: ChatMode }>('/admin/settings/emote_mode')).mode;
    } catch {
      // Keep the default; the server still has the final say
    }
    if (request !== this.emoteModeRequest) return;
    const role = this.authManager.getUser()?.role;
    this.emotesAllowed =
      mode !== 'disabled' &&
      (mode !== 'admin_only' || role === 'admin') &&
      (mode !== 'staff' || role === 'admin' || role === 'moderator');
  }

  /** Close the admin spectator view (shutdown() tells the server) and return to the Rooms tab. */
  private leaveAdminSpectate(): void {
    this.registry.set('returnToAdmin', { tab: 'rooms' } satisfies AdminReturn);
    this.scene.stop('HUDScene');
    this.scene.start('LobbyScene');
  }

  /** Stop watching a simulation (it finished, or the viewer left) and reopen its batch. */
  private leaveSimulationSpectate(batchId: string): void {
    this.removeSimListeners();
    // Leaves the server's sim room; without it the batch kept streaming here until it ended
    this.socketClient.emit('sim:unspectate', { batchId });
    this.registry.remove('simulationSpectate');
    this.registry.set('returnToAdmin', {
      tab: 'simulations',
      view: { batchId },
    } satisfies AdminReturn);
    this.scene.stop('HUDScene');
    this.scene.start('LobbyScene');
  }

  /** Back to the lobby from a match or the open world. */
  private leaveMatch(): void {
    this.registry.remove('currentRoom');
    this.scene.stop('HUDScene');
    this.scene.start('LobbyScene');
  }

  /** Back to the campaign menu, dropping every registry key that describes the current run. */
  private exitCampaign(): void {
    this.paused = false;
    this.hidePauseOverlay();
    clearCampaignRun(this.registry);
    this.registry.set('openCampaign', true);
    this.scene.stop('HUDScene');
    this.scene.start('LobbyScene');
  }

  /**
   * Out of the open world (AFK kick, or a re-join that failed): back to the lobby, or to the
   * landing when this is the background arena behind the menu, so an idle guest there isn't
   * dropped into the lobby.
   */
  private leaveOpenWorld(): void {
    if (this.registry.get('openWorldBackground')) {
      this.registry.remove('openWorldBackground');
      this.scene.stop('HUDScene');
      this.scene.stop(); // stop self; MenuScene stays up over the (now empty) canvas
      return;
    }
    if (this.registry.get('authOverlayOpen')) {
      // Guest is typing in the auth form over the game — don't start LobbyScene
      // (it wipes #ui-overlay and would destroy the form). Just stop the scenes;
      // AuthUI's close/success callbacks route back to MenuScene.
      this.scene.stop('HUDScene');
      this.scene.stop();
      return;
    }
    this.leaveMatch();
  }

  /**
   * The socket came back after a drop. The server keeps no room membership across a reconnect,
   * so each mode re-establishes what this scene shows; before, the view just froze.
   */
  private onSocketReconnect(): void {
    const adminSpectate = this.registry.get('adminSpectate') as { roomCode: string } | undefined;
    if (adminSpectate) {
      this.socketClient.emit('admin:spectate', { roomCode: adminSpectate.roomCode }, (res) => {
        if (res.success && res.state) this.updateState(res.state);
        else this.leaveAdminSpectate();
      });
      return;
    }
    const simSpectate = this.registry.get('simulationSpectate') as { batchId: string } | undefined;
    if (simSpectate) {
      this.socketClient.emit('sim:spectate', { batchId: simSpectate.batchId }, (res) => {
        if (!res?.success) this.simCompletedHandler?.();
      });
      return;
    }
    if (this.openWorldMode) {
      this.rejoinOpenWorld();
      return;
    }
    if (this.campaignMode) {
      // The server ended a solo run when the socket dropped, and took us out of a co-op one.
      this.registry.get('notifications')?.error(t('ui:connection.sessionLost'));
      this.exitCampaign();
      return;
    }
    // A match: within its grace period the server puts us back and re-sends game:start.
    this.resyncTimer?.remove();
    this.resyncTimer = this.time.delayedCall(RESYNC_TIMEOUT_MS, () => {
      this.resyncTimer = null;
      this.registry.get('notifications')?.error(t('ui:connection.sessionLost'));
      this.leaveMatch();
    });
  }

  /** Join the open world again after a reconnect. A guest comes back under a new id. */
  private rejoinOpenWorld(): void {
    const guestName = this.authManager.isGuest ? this.authManager.getUser()?.username : undefined;
    this.socketClient.emit('openworld:join', guestName ? { username: guestName } : {}, (res) => {
      if (!this.openWorldMode || !this.sys.isActive()) return; // left in the meantime
      if (!res?.success || !res.state) {
        this.leaveOpenWorld();
        return;
      }
      if (res.isGuest && res.playerId !== undefined && res.username) {
        this.authManager.setGuestIdentity(res.playerId, res.username);
      }
      if (res.playerId !== undefined && res.playerId !== this.localPlayerId) {
        this.localPlayerId = res.playerId;
        this.registry.set('openWorldPlayerId', res.playerId);
        this.effectSystem?.setLocalPlayerId(res.playerId);
        this.playerRenderer?.setLocalPlayerId(res.playerId);
        this.events.emit('localPlayerChanged', res.playerId);
      }
      if (res.info) {
        this.registry.set('openWorldInfo', res.info);
        this.events.emit('openWorldInfo', res.info);
      }
      this.applyOpenWorldState(res.state);
    });
  }

  /**
   * A complete open-world state: a new round, or a re-join. Rounds can come with a different map
   * size (admin setting); reusing the renderer indexed the new grid with the old dimensions, and a
   * smaller map threw inside the socket handler and froze every client.
   */
  private applyOpenWorldState(state: GameState): void {
    const map = state.map;
    if (map?.tiles?.length) {
      if (this.tileMap?.matches(map.width, map.height)) {
        this.tileMap.updateTiles(map.tiles);
      } else {
        this.rebuildForMapSize(map);
      }
      this.storedTiles = map.tiles.map((row) => [...row]);
      this.mapEventRenderer?.setMapSize(map.width, map.height);
      this.applyCameraBounds(map.width, map.height);
    }
    this.updateState(state);
  }

  /** New tile renderer and wrap sizes for a map of another size. */
  private rebuildForMapSize(map: GameState['map']): void {
    this.tileMap?.destroy();
    this.tileMap = this.createTileMap(
      map.tiles,
      map.width,
      map.height,
      this.registry.get('campaignTheme') as string | undefined,
      map.wrapping ?? false,
    );
    const wrapSize = map.wrapping ? { w: map.width * TILE_SIZE, h: map.height * TILE_SIZE } : null;
    if (this.playerRenderer) this.playerRenderer.wrappingWorldSize = wrapSize;
    if (this.bombRenderer) this.bombRenderer.wrappingWorldSize = wrapSize;
    if (this.explosionRenderer) this.explosionRenderer.wrappingWorldSize = wrapSize;
    if (this.powerUpRenderer) this.powerUpRenderer.wrappingWorldSize = wrapSize && { ...wrapSize };
    if (this.effectSystem) {
      this.effectSystem.wrappingMapSize = map.wrapping
        ? { width: map.width, height: map.height }
        : null;
    }
  }

  private restartCampaignLevel(levelId: number): void {
    const isCoopMode = !!this.registry.get('campaignCoopMode');
    const isLocalCoopMode = !!this.registry.get('localCoopMode');
    const isBuddyMode = !!this.registry.get('buddyMode');

    ApiClient.get<{ enemyTypes: EnemyTypeEntry[] }>('/campaign/enemy-types')
      .then(async (enemyTypesResp) => {
        const gameStartHandler = (data: {
          state: CampaignGameState;
          level: CampaignLevelSummary;
        }) => {
          this.socketClient.off('campaign:gameStart', gameStartHandler);

          this.registry.set('campaignMode', true);
          this.registry.set('campaignCoopMode', isCoopMode || isLocalCoopMode);
          this.registry.set('localCoopMode', isLocalCoopMode);
          if (isBuddyMode) {
            this.registry.set('buddyMode', true);
          }
          this.registry.set('initialGameState', data.state.gameState);
          this.registry.set('campaignEnemyTypes', enemyTypesResp.enemyTypes || []);
          if (data.state.theme) {
            this.registry.set('campaignTheme', data.state.theme);
          }

          this.scene.start('GameScene');
          this.scene.launch('HUDScene');
        };
        this.socketClient.on('campaign:gameStart', gameStartHandler);

        const startData: {
          levelId: number;
          coopMode?: boolean;
          localCoopMode?: boolean;
          localP2?: { userId?: number; username: string; guestColor?: number; token?: string };
          buddyMode?: boolean;
        } = { levelId };
        if (isBuddyMode) {
          startData.buddyMode = true;
        } else if (isCoopMode && !isLocalCoopMode) {
          startData.coopMode = true;
        } else if (isLocalCoopMode) {
          startData.localCoopMode = true;
          startData.localP2 = await localP2StartData(
            this.registry.get('localCoopP2Identity') as LocalCoopP2Identity | undefined,
          );
        }

        this.socketClient.emit('campaign:start', startData, (response) => {
          if (response && response.error) {
            this.socketClient.off('campaign:gameStart', gameStartHandler);
            this.exitCampaign();
          }
        });
      })
      .catch(() => this.exitCampaign());
  }

  /**
   * Remove only this scene's match/open-world listeners.
   *
   * SocketClient.off(event) with no handler removes EVERY listener for that event. These four are
   * currently GameScene's alone, so the blanket form happened to be harmless — but it is one new
   * consumer away from the bug it caused for sim:state, and the project convention is handler
   * refs. (audit SOCKET-OFF-REF-1)
   */
  private removeGameListeners(): void {
    if (this.gameStateHandler) {
      this.socketClient.off('game:state', this.gameStateHandler);
      this.gameStateHandler = null;
    }
    if (this.gameOverHandler) {
      this.socketClient.off('game:over', this.gameOverHandler);
      this.gameOverHandler = null;
    }
    if (this.gameEmoteHandler) {
      this.socketClient.off('game:emote', this.gameEmoteHandler);
      this.gameEmoteHandler = null;
    }
    if (this.openWorldStateHandler) {
      this.socketClient.off('openworld:state', this.openWorldStateHandler);
      this.openWorldStateHandler = null;
    }
    if (this.gameStartHandler) {
      this.socketClient.off('game:start', this.gameStartHandler);
      this.gameStartHandler = null;
    }
    if (this.adminKickedHandler) {
      this.socketClient.off('admin:kicked', this.adminKickedHandler);
      this.adminKickedHandler = null;
    }
    if (this.reconnectHandler) {
      this.socketClient.offReconnect(this.reconnectHandler);
      this.reconnectHandler = null;
    }
    this.resyncTimer?.remove();
    this.resyncTimer = null;
  }

  /** Remove only this scene's campaign and bomb-throw listeners. (audit SOCKET-OFF-REF-1) */
  private removeCampaignListeners(): void {
    if (this.bombThrownHandler) {
      this.socketClient.off('game:bombThrown', this.bombThrownHandler);
      this.bombThrownHandler = null;
    }
    if (this.campaignLevelCompleteHandler) {
      this.socketClient.off('campaign:levelComplete', this.campaignLevelCompleteHandler);
      this.campaignLevelCompleteHandler = null;
    }
    if (this.campaignGameOverHandler) {
      this.socketClient.off('campaign:gameOver', this.campaignGameOverHandler);
      this.campaignGameOverHandler = null;
    }
    if (this.campaignLockedInHandler) {
      this.socketClient.off('campaign:playerLockedIn', this.campaignLockedInHandler);
      this.campaignLockedInHandler = null;
    }
    if (this.campaignPartnerLeftHandler) {
      this.socketClient.off('campaign:partnerLeft', this.campaignPartnerLeftHandler);
      this.campaignPartnerLeftHandler = null;
    }
    if (this.campaignPauseStateHandler) {
      this.socketClient.off('campaign:pauseState', this.campaignPauseStateHandler);
      this.campaignPauseStateHandler = null;
    }
    if (this.campaignCoopStartHandler) {
      this.socketClient.off('campaign:coopStart', this.campaignCoopStartHandler);
      this.campaignCoopStartHandler = null;
    }
    if (this.campaignEnemyDiedHandler) {
      this.socketClient.off('campaign:enemyDied', this.campaignEnemyDiedHandler);
      this.campaignEnemyDiedHandler = null;
    }
    if (this.campaignExitOpenedHandler) {
      this.socketClient.off('campaign:exitOpened', this.campaignExitOpenedHandler);
      this.campaignExitOpenedHandler = null;
    }
    if (this.campaignPlayerDiedHandler) {
      this.socketClient.off('campaign:playerDied', this.campaignPlayerDiedHandler);
      this.campaignPlayerDiedHandler = null;
    }
  }

  /** Remove only this scene's simulation listeners. (audit SOCKET-OFF-REF-1) */
  private removeSimListeners(): void {
    if (this.simStateHandler) {
      this.socketClient.off('sim:state', this.simStateHandler);
      this.simStateHandler = null;
    }
    if (this.simTransitionHandler) {
      this.socketClient.off('sim:gameTransition', this.simTransitionHandler);
      this.simTransitionHandler = null;
    }
    if (this.simCompletedHandler) {
      this.socketClient.off('sim:completed', this.simCompletedHandler);
      this.simCompletedHandler = null;
    }
  }

  shutdown(): void {
    if (this.onResize) {
      this.scale.off('resize', this.onResize);
      this.onResize = undefined;
    }
    this.removeGameListeners();
    if (this.openWorldRoundEndHandler) {
      this.socketClient.off('openworld:roundEnd', this.openWorldRoundEndHandler);
      this.openWorldRoundEndHandler = null;
    }
    if (this.openWorldRoundStartHandler) {
      this.socketClient.off('openworld:roundStart', this.openWorldRoundStartHandler);
      this.openWorldRoundStartHandler = null;
    }
    if (this.openWorldAfkKickHandler) {
      this.socketClient.off('openworld:afkKick', this.openWorldAfkKickHandler);
      this.openWorldAfkKickHandler = null;
    }
    if (this.openWorldInfoHandler) {
      this.socketClient.off('openworld:info', this.openWorldInfoHandler);
      this.openWorldInfoHandler = null;
    }
    if (this.openWorldScoreHandler) {
      this.socketClient.off('openworld:scoreUpdate', this.openWorldScoreHandler);
      this.openWorldScoreHandler = null;
    }
    this.removeSimListeners();
    // Remove only OUR campaign:state handler — HUDScene also listens on this event
    if (this.campaignStateHandler) {
      this.socketClient.off('campaign:state', this.campaignStateHandler);
      this.campaignStateHandler = null;
    }
    this.removeCampaignListeners();
    if (this.emoteKeyHandler) {
      window.removeEventListener('keydown', this.emoteKeyHandler);
      this.emoteKeyHandler = null;
    }
    if (this.pauseKeyHandler) {
      window.removeEventListener('keydown', this.pauseKeyHandler);
      this.pauseKeyHandler = null;
    }
    this.hidePauseOverlay();
    this.paused = false;
    this.campaignMode = false;
    this.campaignCoopMode = false;
    this.localCoopMode = false;
    this.buddyMode = false;
    this.spectatorOnly = false;
    // However the spectator view ended, stop the room's state stream to this socket
    const adminSpectate = this.registry.get('adminSpectate') as { roomCode: string } | undefined;
    if (adminSpectate) {
      this.socketClient.emit('admin:unspectate', { roomCode: adminSpectate.roomCode });
      this.registry.remove('adminSpectate');
    }
    // The open-world player id belongs to that session only (logout/login, a later match)
    if (this.openWorldMode) this.registry.remove('openWorldPlayerId');
    this.openWorldMode = false;
    // Cached scoreboard snapshot must not seed a later session's HUD
    this.registry.remove('openWorldInfo');
    this.localCoopInput?.destroy();
    this.localCoopInput = null;
    this.localP2Id = 0;
    if (this.p2Camera) {
      this.cameras.remove(this.p2Camera);
      this.p2Camera = null;
    }
    this.splitOverlay?.destroy();
    this.splitOverlay = null;
    this.coopCameraMode = 'shared';
    this.splitBaseZoom = 1;
    this.splitScreenInitialized = false;
    this.lastCampaignState = null;
    this.replayPlayer?.destroy();
    this.replayControls?.destroy();
    this.replayLogPanel?.destroy();
    this.replayPlayer = null;
    this.replayControls = null;
    this.replayLogPanel = null;
    this.removeSpectatorListeners();
    this.removeAllTrackedKeys();

    // Clean up spectator game master targeting
    if (this.spectatorClickHandler) {
      this.input.off('pointerdown', this.spectatorClickHandler);
      this.spectatorClickHandler = null;
    }
    this.spectatorTargeting = null;
    this.events.off('spectatorTargeting');
    this.events.off('spectatorTargetingCancel');
    this.input.setDefaultCursor('default');

    this.cleanupRenderers();
  }
}
