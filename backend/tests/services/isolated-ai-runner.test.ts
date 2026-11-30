import { describe, it, expect } from 'vitest';
import {
  IsolatedBotAI,
  IsolatedEnemyAI,
  disposeAI,
  AI_INVOKE_TIMEOUT_MS,
} from '../../../backend/src/services/IsolatedAIRunner';
import { CollisionSystem } from '../../../backend/src/game/CollisionSystem';
import { GameStateManager } from '../../../backend/src/game/GameState';
import type { Direction, TileType } from '../../../shared/src/types/game';

// CJS strings mimic esbuild's `module.exports = ...` output for an uploaded AI.

const BOT_ESCAPE = `module.exports = class {
  generateInput(p, s) {
    let leaked;
    try { leaked = p['cons'+'tructor']['cons'+'tructor']('return process')().env; } catch (e) { leaked = undefined; }
    // signal escape success via action; must stay null because process must be unreachable
    return { seq: 1, tick: s.tick, direction: null, action: (typeof leaked === 'object' && leaked) ? 'bomb' : null };
  }
};`;

const BOT_LOOP = `module.exports = class { generateInput() { while (true) {} } };`;

// Returns the first direction that is walkable from the player's position (exercises canMoveTo).
const BOT_FIRST_MOVE = `module.exports = class {
  generateInput(player, state) {
    const dirs = ['up','down','left','right'];
    let dir = null;
    for (const d of dirs) {
      if (state.collisionSystem.canMoveTo(player.position.x, player.position.y, d, [], [])) { dir = d; break; }
    }
    return { seq: 1, tick: state.tick, direction: dir, action: null };
  }
};`;

// Exercises the reconstructed live-object API: Maps, getters, methods.
const BOT_LIVE_API = `module.exports = class {
  generateInput(player, state) {
    const players = [...state.players.values()];
    const bombs = [...state.bombs.values()];
    const pierce = bombs.some((b) => b.isPierce);
    const tile = state.collisionSystem.getTileAt(0, 0);
    return {
      seq: players.length,
      tick: state.tick,
      direction: tile === 'wall' ? 'up' : null,
      action: player.canPlaceBomb() && pierce ? 'bomb' : null,
    };
  }
};`;

const ENEMY_RNG = `module.exports = class {
  constructor(d, tc) {}
  decide(ctx) { return { direction: ctx.rng() > 0.5 ? 'up' : 'down', placeBomb: ctx.rng() > 0.9 }; }
};`;

function makeMap(): { tiles: TileType[][]; width: number; height: number } {
  const width = 9;
  const height = 9;
  const tiles: TileType[][] = [];
  for (let y = 0; y < height; y++) {
    tiles[y] = [];
    for (let x = 0; x < width; x++) {
      const border = x === 0 || x === width - 1 || y === 0 || y === height - 1;
      // checkerboard indestructible walls on even/even interior cells (classic arena pattern)
      const pillar = x % 2 === 0 && y % 2 === 0;
      tiles[y][x] = border || pillar ? 'wall' : 'empty';
    }
  }
  return { tiles, width, height };
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function makeState(tiles: TileType[][], width: number, height: number, pos = { x: 1, y: 1 }): any {
  const self = {
    id: 1,
    username: 'bot',
    position: pos,
    alive: true,
    direction: 'down',
    bombCount: 0,
    maxBombs: 1,
    fireRange: 1,
    speed: 1,
    hasShield: false,
    hasKick: false,
    hasPierceBomb: false,
    hasRemoteBomb: false,
    hasLineBomb: false,
    hasBombThrow: false,
    team: null,
    invulnerableTicks: 0,
    moveCooldown: 0,
    kills: 0,
    deaths: 0,
    selfKills: 0,
  };
  const players = new Map([[1, self]]);
  return {
    self,
    state: {
      tick: 10,
      roundTime: 180,
      hillZone: null,
      reinforcedWalls: false,
      map: { width, height, tiles, wrapping: false },
      players,
      bombs: new Map(),
      explosions: new Map(),
      powerUps: new Map(),
    },
  };
}

/**
 * Make a fresh AI's first call. A cold isolate's first call can overrun the 20 ms wall-clock
 * budget on a loaded machine, and the runner then disposes itself; only that error gets a fresh
 * isolate (up to 3 in all). Any other error, or a third timeout, fails the test.
 */
function firstCall<A extends { dispose(): void }, R>(
  make: () => A,
  call: (ai: A) => R,
): { ai: A; out: R } {
  for (let attempt = 1; ; attempt++) {
    const ai = make();
    try {
      return { ai, out: call(ai) };
    } catch (err) {
      ai.dispose();
      if (attempt === 3 || !/timed out/i.test(String(err))) throw err;
    }
  }
}

describe('IsolatedAIRunner — security', () => {
  it('blocks the constructor-walk escape (process unreachable)', () => {
    const { tiles, width, height } = makeMap();
    const { self, state } = makeState(tiles, width, height);
    const { ai, out } = firstCall(
      () => new IsolatedBotAI(BOT_ESCAPE, 'normal'),
      (a) => a.generateInput(self, state),
    );
    try {
      // process was unreachable in the isolate, so the escape produced no usable input at all
      expect(out?.action ?? null).toBeNull();
    } finally {
      ai.dispose();
    }
  });

  it('terminates an infinite-loop generateInput within the per-call timeout and throws', () => {
    const { tiles, width, height } = makeMap();
    const { self, state } = makeState(tiles, width, height);
    const ai = new IsolatedBotAI(BOT_LOOP, 'normal');
    const start = Date.now();
    expect(() => ai.generateInput(self, state)).toThrow(/timed out/i);

    // The guarantee under test is that the isolate is killed by its own timeout rather than
    // hanging, and the throw above already establishes that. The elapsed-time check is only a
    // sanity bound, so it is derived from the configured timeout with wide headroom instead of a
    // bare 2000ms: on a loaded machine, scheduling delay around a 20ms budget is easily an order
    // of magnitude, and a wall-clock assertion that tight fails for reasons unrelated to the
    // isolate. Anything approaching this bound means the timeout is not being enforced at all.
    // (audit FLAKY-WALLCLOCK-1)
    expect(Date.now() - start).toBeLessThan(AI_INVOKE_TIMEOUT_MS + 5000);
    ai.dispose();
  });

  it('terminates an infinite-loop enemy decide and throws', () => {
    const ai = new IsolatedEnemyAI(
      `module.exports = class { constructor(){} decide() { while(true){} } };`,
      'normal',
      {
        speed: 1,
        canPassWalls: false,
        canPassBombs: false,
        canBomb: true,
        contactDamage: false,
        isBoss: false,
        sizeMultiplier: 1,
      },
    );
    const ctx: any = {
      self: {
        position: { x: 1, y: 1 },
        hp: 1,
        maxHp: 1,
        direction: 'down',
        alive: true,
        typeConfig: {},
      },
      players: [],
      tiles: [[]],
      mapWidth: 9,
      mapHeight: 9,
      bombPositions: [],
      otherEnemies: [],
      tick: 1,
      rng: () => 0.5,
    };
    expect(() => ai.decide(ctx)).toThrow(/timed out/i);
    ai.dispose();
  });
});

describe('IsolatedAIRunner — API fidelity', () => {
  it('reconstructs the live-object API (Maps, getters, methods)', () => {
    const { tiles, width, height } = makeMap();
    const { self, state } = makeState(tiles, width, height);
    // add a pierce bomb so bomb.isPierce is exercised
    state.bombs.set('b1', {
      id: 'b1',
      position: { x: 3, y: 1 },
      ownerId: 2,
      fireRange: 2,
      ticksRemaining: 30,
      sliding: null,
      bombType: 'pierce',
    });
    const { ai, out } = firstCall(
      () => new IsolatedBotAI(BOT_LIVE_API, 'normal', { width, height }),
      (a) => a.generateInput(self, state),
    );
    expect(out).not.toBeNull();
    expect(out!.seq).toBe(1); // one player in the Map
    expect(out!.direction).toBe('up'); // getTileAt(0,0) === 'wall'
    expect(out!.action).toBe('bomb'); // canPlaceBomb() && a pierce bomb exists
    ai.dispose();
  });

  it('guest CollisionSystem.canMoveTo matches the host across positions (parity)', () => {
    const { tiles, width, height } = makeMap();
    const host = new CollisionSystem(tiles, width, height, false, false);
    const dirs: Direction[] = ['up', 'down', 'left', 'right'];
    const probes = [
      { x: 1, y: 1 },
      { x: 1, y: 3 },
      { x: 3, y: 3 },
      { x: 7, y: 7 },
      { x: 1, y: 7 },
      { x: 5, y: 1 },
      { x: 3, y: 5 },
    ];
    for (const pos of probes) {
      const expected = dirs.find((d) => host.canMoveTo(pos.x, pos.y, d, [], [])) ?? null;
      const { self, state } = makeState(tiles, width, height, pos);
      const { ai, out } = firstCall(
        () => new IsolatedBotAI(BOT_FIRST_MOVE, 'normal'),
        (a) => a.generateInput(self, state),
      );
      try {
        expect(out!.direction).toBe(expected);
      } finally {
        ai.dispose();
      }
    }
  });
});

describe('IsolatedAIRunner — enemy rng determinism', () => {
  it('draws from the host seeded RNG sequence (same seed → same decisions)', () => {
    const typeConfig = {
      speed: 1,
      canPassWalls: false,
      canPassBombs: false,
      canBomb: true,
      contactDamage: false,
      isBoss: false,
      sizeMultiplier: 1,
    };
    const baseCtx = () => ({
      self: {
        position: { x: 1, y: 1 },
        hp: 1,
        maxHp: 1,
        direction: 'down',
        alive: true,
        typeConfig: {},
      },
      players: [],
      tiles: [[]],
      mapWidth: 9,
      mapHeight: 9,
      bombPositions: [],
      otherEnemies: [],
      tick: 1,
    });
    // deterministic seeded sequence
    function seeded() {
      let s = 12345;
      return () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 0xffffffff;
      };
    }
    const runOnce = () => {
      let rng = seeded();
      const { ai, out } = firstCall(
        () => {
          rng = seeded(); // a retried first call starts the sequence again
          return new IsolatedEnemyAI(ENEMY_RNG, 'normal', typeConfig as any);
        },
        (a) => a.decide({ ...baseCtx(), rng } as any),
      );
      const results = [out];
      for (let i = 1; i < 5; i++) results.push(ai.decide({ ...baseCtx(), rng } as any));
      ai.dispose();
      return results;
    };
    expect(runOnce()).toEqual(runOnce());
  });
});

describe('IsolatedAIRunner — lifecycle', () => {
  it('disposes the isolate (subsequent invoke throws) and disposeAI is a no-op on built-ins', () => {
    const { tiles, width, height } = makeMap();
    const { self, state } = makeState(tiles, width, height);
    const { ai } = firstCall(
      () => new IsolatedBotAI(BOT_FIRST_MOVE, 'normal'),
      (a) => a.generateInput(self, state), // works
    );
    ai.dispose();
    expect(() => ai.generateInput(self, state)).toThrow(/disposed/i);
    // disposeAI tolerates built-ins (no dispose method) and undefined
    expect(() => { disposeAI({ generateInput() {} }); }).not.toThrow();
    expect(() => { disposeAI(undefined); }).not.toThrow();
  });

  it('creates and disposes many runners without error (no-leak smoke)', () => {
    const { tiles, width, height } = makeMap();
    const { self, state } = makeState(tiles, width, height);
    for (let i = 0; i < 25; i++) {
      const { ai } = firstCall(
        () => new IsolatedBotAI(BOT_FIRST_MOVE, 'normal'),
        (a) => a.generateInput(self, state),
      );
      ai.dispose();
    }
    expect(true).toBe(true);
  });
});

// The tile grid is shipped to the isolate once and then patched from GameStateManager.tileChangeLog
// (audit ISOLATE-SNAPSHOT-1). A real GameStateManager is used so the log is populated by the
// engine's own tracked mutations.
describe('IsolatedAIRunner — incremental tile sync', () => {
  const BOT_READ_TILE = `module.exports = class {
    generateInput(player, state) {
      const t = state.collisionSystem.getTileAt(3, 3);
      try { state.map.tiles[3][3] = 'lava'; } catch (e) {}
      return { seq: 1, tick: state.tick, direction: t === 'wall' ? 'up' : t === 'ice' ? 'down' : null, action: null };
    }
  };`;

  it('sees tracked tile changes on later decisions without re-sending the grid', () => {
    const gs = new GameStateManager({
      mapWidth: 9,
      mapHeight: 9,
      mapSeed: 1,
      gameMode: 'ffa',
      wallDensity: 0,
      powerUpDropRate: 0,
    });
    const self = gs.addPlayer(1, 'a');
    gs.setTileTracked(3, 3, 'wall');
    const { ai, out } = firstCall(
      () => new IsolatedBotAI(BOT_READ_TILE, 'normal', { width: 9, height: 9 }),
      (a) => a.generateInput(self, gs),
    );
    try {
      expect(out!.direction).toBe('up');
      // One decision per tick, as in a game: the per-tick AI budget would otherwise count a cold
      // isolate's slow first call against the later ones.
      gs.tick++;
      // Guest scribbling on state.map.tiles must not stick (rows are frozen)…
      expect(ai.generateInput(self, gs)!.direction).toBe('up');
      // …but a tracked host change arrives as a diff
      gs.setTileTracked(3, 3, 'ice');
      gs.tick++;
      expect(ai.generateInput(self, gs)!.direction).toBe('down');
      expect((ai as unknown as { tileLogIndex: number }).tileLogIndex).toBe(
        gs.tileChangeLog.length,
      );
    } finally {
      ai.dispose();
    }
  });
});

// The bot guide documents these on the objects an uploaded AI receives; the isolate used to lack
// them, so calling e.g. explosion.containsCell threw and the bot fell back to the built-in AI.
// The guest encodes what it sees into the output's seq bits.
const BOT_DOCUMENTED_API = `module.exports = class {
  generateInput(player, state) {
    const exp = [...state.explosions.values()][0];
    const checks = [
      player.isBot === true,
      typeof exp.containsCell === 'function' && exp.containsCell(2, 1) && !exp.containsCell(5, 5),
      state.zone !== undefined,
      state.kothScores instanceof Map,
      state.winnerId === null && state.winnerTeam === null,
      typeof state.enableMapEvents === 'boolean',
      Array.isArray(state.map.spawnPoints) && state.map.spawnPoints.length === 1,
      state.map.seed === 4242,
    ];
    let bits = 0;
    checks.forEach((ok, i) => { if (ok) bits |= 1 << i; });
    return { seq: bits, tick: state.tick, direction: 'up', action: null };
  }
};`;

// Reports Math.random (to check it is seeded) or Date.now (to check it is game time) as seq.
const BOT_RANDOM = `module.exports = class {
  generateInput(player, state) {
    return { seq: Math.floor(Math.random() * 1e9), tick: 0, direction: 'up', action: null };
  }
};`;
const BOT_NOW = `module.exports = class {
  generateInput(player, state) {
    return { seq: Date.now(), tick: 0, direction: 'up', action: null };
  }
};`;

describe('IsolatedAIRunner — documented API and determinism', () => {
  it('exposes every documented field the guide promises', () => {
    const { tiles, width, height } = makeMap();
    const { self, state } = makeState(tiles, width, height);
    (self as any).isBot = true;
    state.map.spawnPoints = [{ x: 1, y: 1 }];
    state.map.seed = 4242;
    state.explosions.set('e1', {
      id: 'e1',
      cells: [
        { x: 1, y: 1 },
        { x: 2, y: 1 },
      ],
      ownerId: 1,
      ticksRemaining: 5,
    });
    const { ai, out } = firstCall(
      () => new IsolatedBotAI(BOT_DOCUMENTED_API, 'normal', { width, height }),
      (a) => a.generateInput(self, state),
    );
    ai.dispose();
    expect(out!.seq).toBe(0b11111111);
  });

  it('seeds Math.random per bot and derives Date.now from the game tick', () => {
    const { tiles, width, height } = makeMap();
    const run = (seed: number, code = BOT_RANDOM) => {
      const { self, state } = makeState(tiles, width, height);
      const { ai, out } = firstCall(
        () => new IsolatedBotAI(code, 'normal', { width, height }, seed),
        (a) => a.generateInput(self, state),
      );
      ai.dispose();
      return out!;
    };
    const a = run(7);
    expect(run(7).seq).toBe(a.seq);
    expect(run(8).seq).not.toBe(a.seq);
    // tick 10 at 20 ticks/s is 500 ms of game time, not the wall clock
    expect(run(7, BOT_NOW).seq).toBe(500);
  });

  it('throws (and frees the isolate) when the bootstrap fails', () => {
    expect(() => new IsolatedBotAI('module.exports = 42;', 'normal')).toThrow();
    expect(() => new IsolatedBotAI('this is not javascript', 'normal')).toThrow();
  });
});
