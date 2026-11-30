import {
  type GameState,
  type TileType,
  type ReplayData,
  type CampaignEnemyState,
  type ReplayTickEvents,
  TICK_RATE,
} from '@blast-arena/shared';

const TICK_MS = 1000 / TICK_RATE; // 50ms

export interface ReplayCallbacks {
  onFrame: (state: GameState) => void;
  onTickEvents: (events: ReplayTickEvents) => void;
  onLogUpdate: (tick: number) => void;
  onComplete: () => void;
  onStateChange: (playing: boolean, speed: number) => void;
  /** Before a seek's frame is emitted: whatever accumulated from the old position is stale. */
  onSeek?: () => void;
  onCampaignFrame?: (data: {
    enemies: CampaignEnemyState[];
    lives: number;
    exitOpen: boolean;
  }) => void;
}

export class ReplayPlayer {
  private replayData: ReplayData;
  private currentFrame: number = 0;
  private _isPlaying: boolean = false;
  private _speed: number = 1;
  private timeAccumulator: number = 0;
  private callbacks: ReplayCallbacks;

  // Tile state for reconstruction
  private initialTiles: TileType[][];
  private currentTiles: TileType[][];

  // Precomputed frame-to-index for tile diffs
  private tileDiffFrames: Set<number>;

  constructor(replayData: ReplayData, callbacks: ReplayCallbacks) {
    this.replayData = replayData;
    this.callbacks = callbacks;

    // Deep copy initial tiles
    this.initialTiles = replayData.map.tiles.map((row) => [...row]);
    this.currentTiles = replayData.map.tiles.map((row) => [...row]);

    // Index which frames have tile diffs for seek optimization
    this.tileDiffFrames = new Set();
    for (let i = 0; i < replayData.frames.length; i++) {
      if (replayData.frames[i].tileDiffs) {
        this.tileDiffFrames.add(i);
      }
    }

    // Playback starts ON frame 0 and tick() applies frames from 1, so frame 0's own diffs were
    // only ever applied by a backward seek (which replays 0..target): the tiles shown depended on
    // how a frame was reached. (audit N3)
    this.applyTileDiffs(0);
  }

  get isPlaying(): boolean {
    return this._isPlaying;
  }

  get speed(): number {
    return this._speed;
  }

  play(): void {
    if (this._isPlaying) return;
    if (this.currentFrame >= this.getTotalFrames() - 1) return;

    this._isPlaying = true;
    this.timeAccumulator = 0;
    this.callbacks.onStateChange(true, this._speed);
  }

  pause(): void {
    if (!this._isPlaying) return;
    this._isPlaying = false;
    this.timeAccumulator = 0;
    this.callbacks.onStateChange(false, this._speed);
  }

  togglePlayPause(): void {
    if (this._isPlaying) {
      this.pause();
    } else {
      this.play();
    }
  }

  setSpeed(speed: number): void {
    this._speed = speed;
    this.callbacks.onStateChange(this._isPlaying, this._speed);
  }

  seekTo(frame: number): void {
    const target = Math.max(0, Math.min(frame, this.getTotalFrames() - 1));

    if (target < this.currentFrame) {
      // Seeking backward: rebuild tiles from scratch
      this.currentTiles = this.initialTiles.map((row) => [...row]);
      for (let i = 0; i <= target; i++) {
        this.applyTileDiffs(i);
      }
    } else if (target > this.currentFrame) {
      // Seeking forward: apply diffs from current to target
      for (let i = this.currentFrame + 1; i <= target; i++) {
        this.applyTileDiffs(i);
      }
    }

    this.currentFrame = target;
    this.callbacks.onSeek?.();
    this.emitCurrentFrame();
  }

  /**
   * Seek to the last frame at or before a game tick. Log entries carry ticks, and frames are not
   * one per tick from 0 (nothing is recorded during the countdown), so seeking to a log entry's
   * tick as a frame index landed on the wrong moment.
   */
  seekToTick(tick: number): void {
    const frames = this.replayData.frames;
    let lo = 0;
    let hi = frames.length - 1;
    let found = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (frames[mid].tick <= tick) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    this.seekTo(found);
  }

  getCurrentFrame(): number {
    return this.currentFrame;
  }

  getTotalFrames(): number {
    return this.replayData.frames.length;
  }

  getCurrentTime(): number {
    if (this.replayData.frames.length === 0) return 0;
    return this.replayData.frames[this.currentFrame].timeElapsed;
  }

  getTotalTime(): number {
    if (this.replayData.frames.length === 0) return 0;
    return this.replayData.frames[this.replayData.frames.length - 1].timeElapsed;
  }

  /** Call from Phaser's update() with delta in ms. Returns true if frame changed. */
  tick(deltaMs: number): boolean {
    if (!this._isPlaying) return false;

    this.timeAccumulator += deltaMs * this._speed;
    let advanced = false;
    while (this.timeAccumulator >= TICK_MS) {
      this.timeAccumulator -= TICK_MS;
      if (this.currentFrame >= this.getTotalFrames() - 1) {
        this.pause();
        this.callbacks.onComplete();
        return advanced;
      }
      this.currentFrame++;
      this.applyTileDiffs(this.currentFrame);
      this.emitCurrentFrame();
      advanced = true;
    }
    return advanced;
  }

  destroy(): void {
    this._isPlaying = false;
  }

  private applyTileDiffs(frameIndex: number): void {
    if (!this.tileDiffFrames.has(frameIndex)) return;
    const diffs = this.replayData.frames[frameIndex].tileDiffs;
    if (!diffs) return;
    for (const diff of diffs) {
      this.currentTiles[diff.y][diff.x] = diff.type;
    }
  }

  private emitCurrentFrame(): void {
    if (this.currentFrame < 0 || this.currentFrame >= this.replayData.frames.length) return;
    const frame = this.replayData.frames[this.currentFrame];

    // Reconstruct full GameState by injecting current tiles into stored map
    const state: GameState = {
      tick: frame.tick,
      players: frame.players,
      bombs: frame.bombs,
      explosions: frame.explosions,
      powerUps: frame.powerUps,
      map: {
        ...this.replayData.map,
        tiles: this.currentTiles,
      },
      status: frame.status,
      winnerId: frame.winnerId,
      winnerTeam: frame.winnerTeam,
      roundTime: frame.roundTime,
      timeElapsed: frame.timeElapsed,
    };

    if (frame.zone) state.zone = frame.zone;
    if (frame.hillZone) state.hillZone = frame.hillZone;
    if (frame.kothScores) state.kothScores = frame.kothScores;
    if (frame.mapEvents) state.mapEvents = frame.mapEvents;

    this.callbacks.onFrame(state);
    this.callbacks.onLogUpdate(frame.tick);

    // Emit tick events for effects
    if (frame.events) {
      this.callbacks.onTickEvents(frame.events);
    }

    // Emit campaign-specific data if present
    if (frame.enemies && this.callbacks.onCampaignFrame) {
      this.callbacks.onCampaignFrame({
        enemies: frame.enemies,
        lives: frame.lives ?? 0,
        exitOpen: frame.exitOpen ?? false,
      });
    }
  }
}
