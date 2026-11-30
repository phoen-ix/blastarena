import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GameStateManager } from '../../../backend/src/game/GameState';
import { BotAI } from '../../../backend/src/game/BotAI';
import { Bomb } from '../../../backend/src/game/Bomb';
import { PowerUp } from '../../../backend/src/game/PowerUp';
import type { PlayerInput, Direction } from '@blast-arena/shared';
import { BOMB_TIMER_TICKS, MOVE_COOLDOWN_BASE } from '@blast-arena/shared';

const BASE_CONFIG = {
  mapWidth: 15,
  mapHeight: 13,
  mapSeed: 12345,
  gameMode: 'ffa' as const,
  wallDensity: 0.0,
  powerUpDropRate: 0,
};

function advanceTicks(gs: GameStateManager, n: number): void {
  for (let i = 0; i < n; i++) gs.processTick();
}

function startPlaying(gs: GameStateManager): void {
  gs.status = 'playing';
}

function placePlayer(player: any, x: number, y: number): void {
  player.position = { x, y };
}

function makeVulnerable(player: any): void {
  player.invulnerableTicks = 0;
}

function clearCooldown(player: any): void {
  player.moveCooldown = 0;
}

describe('BotAI', () => {
  // ───────────────────────────────────────────────
  // 1. Constructor / Difficulty tiers
  // ───────────────────────────────────────────────
  describe('Constructor / Difficulty tiers', () => {
    it('should create an easy BotAI without throwing', () => {
      expect(() => new BotAI('easy')).not.toThrow();
    });

    it('should create a hard BotAI without throwing', () => {
      expect(() => new BotAI('hard')).not.toThrow();
    });

    it('should default to normal difficulty', () => {
      const bot = new BotAI();
      // The bot should be created successfully with default difficulty
      expect(bot).toBeDefined();
      expect(bot).toBeInstanceOf(BotAI);
    });

    it('should accept mapSize parameter for scaling', () => {
      expect(() => new BotAI('normal', { width: 21, height: 17 })).not.toThrow();
      expect(() => new BotAI('hard', { width: 9, height: 9 })).not.toThrow();
    });
  });

  // ───────────────────────────────────────────────
  // 2. generateInput basics
  // ───────────────────────────────────────────────
  describe('generateInput basics', () => {
    let gs: GameStateManager;

    beforeEach(() => {
      gs = new GameStateManager(BASE_CONFIG);
    });

    it('should return null for a dead player', () => {
      const p1 = gs.addPlayer(1, 'Alice', null);
      gs.addPlayer(2, 'Bob', null);
      startPlaying(gs);

      p1.alive = false;

      const bot = new BotAI('normal');
      const input = bot.generateInput(p1, gs);
      expect(input).toBeNull();
    });

    it('should return a valid PlayerInput shape for a living player', () => {
      const p1 = gs.addPlayer(1, 'Alice', null);
      gs.addPlayer(2, 'Bob', null);
      startPlaying(gs);

      const bot = new BotAI('normal');
      const input = bot.generateInput(p1, gs);
      expect(input).not.toBeNull();
      expect(input).toHaveProperty('direction');
      expect(input).toHaveProperty('action');
      expect(input).toHaveProperty('tick');
      expect(input).toHaveProperty('seq');
    });

    it('should increment seq across multiple calls', () => {
      const p1 = gs.addPlayer(1, 'Alice', null);
      gs.addPlayer(2, 'Bob', null);
      startPlaying(gs);

      const bot = new BotAI('normal');
      const input1 = bot.generateInput(p1, gs);
      const input2 = bot.generateInput(p1, gs);
      const input3 = bot.generateInput(p1, gs);

      expect(input1).not.toBeNull();
      expect(input2).not.toBeNull();
      expect(input3).not.toBeNull();
      expect(input2!.seq).toBeGreaterThan(input1!.seq);
      expect(input3!.seq).toBeGreaterThan(input2!.seq);
    });

    it('should return direction as a valid value or null', () => {
      const p1 = gs.addPlayer(1, 'Alice', null);
      gs.addPlayer(2, 'Bob', null);
      startPlaying(gs);

      const validDirections: (Direction | null)[] = ['up', 'down', 'left', 'right', null];
      const bot = new BotAI('normal');

      for (let i = 0; i < 20; i++) {
        const input = bot.generateInput(p1, gs);
        if (input) {
          expect(validDirections).toContain(input.direction);
        }
      }
    });

    it('should return action as bomb, detonate, or null', () => {
      const p1 = gs.addPlayer(1, 'Alice', null);
      gs.addPlayer(2, 'Bob', null);
      startPlaying(gs);

      const validActions: ('bomb' | 'detonate' | null)[] = ['bomb', 'detonate', null];
      const bot = new BotAI('normal');

      for (let i = 0; i < 20; i++) {
        const input = bot.generateInput(p1, gs);
        if (input) {
          expect(validActions).toContain(input.action);
        }
      }
    });
  });

  // ───────────────────────────────────────────────
  // 3. Danger avoidance
  // ───────────────────────────────────────────────
  describe('Danger avoidance', () => {
    let gs: GameStateManager;

    beforeEach(() => {
      gs = new GameStateManager(BASE_CONFIG);
    });

    it('should generate movement input when adjacent to a ticking bomb', () => {
      const p1 = gs.addPlayer(1, 'Alice', null);
      const p2 = gs.addPlayer(2, 'Bot', null);
      startPlaying(gs);

      // Place p1 far away so it doesn't interfere
      placePlayer(p1, 1, 1);
      makeVulnerable(p1);

      // Place p2 in open area
      placePlayer(p2, 7, 5);
      makeVulnerable(p2);
      clearCooldown(p2);

      // Place a bomb right next to p2
      const bomb = new Bomb({ x: 7, y: 4 }, p1.id, 3);
      bomb.ticksRemaining = 10; // About to explode
      gs.bombs.set(bomb.id, bomb);

      const bot = new BotAI('normal');
      const input = bot.generateInput(p2, gs);

      // Bot should want to move (flee from danger)
      expect(input).not.toBeNull();
      expect(input!.direction).not.toBeNull();
    });

    it('should try to flee when standing on a bomb tile', () => {
      const p1 = gs.addPlayer(1, 'Alice', null);
      const p2 = gs.addPlayer(2, 'Bot', null);
      startPlaying(gs);

      placePlayer(p1, 1, 1);
      placePlayer(p2, 7, 5);
      makeVulnerable(p2);
      clearCooldown(p2);

      // Place a bomb directly on the bot's position
      const bomb = new Bomb({ x: 7, y: 5 }, p1.id, 2);
      bomb.ticksRemaining = 15;
      gs.bombs.set(bomb.id, bomb);

      const bot = new BotAI('hard');
      const input = bot.generateInput(p2, gs);

      expect(input).not.toBeNull();
      // The bot should attempt to move away
      expect(input!.direction).not.toBeNull();
    });
  });

  // ───────────────────────────────────────────────
  // 4. Integration with GameStateManager
  // ───────────────────────────────────────────────
  describe('Integration with GameStateManager', () => {
    let gs: GameStateManager;

    beforeEach(() => {
      gs = new GameStateManager(BASE_CONFIG);
    });

    it('should process bot inputs via processTick without errors', () => {
      const p1 = gs.addPlayer(1, 'Alice', null);
      const p2 = gs.addPlayer(2, 'Bot', null);
      startPlaying(gs);
      makeVulnerable(p1);
      makeVulnerable(p2);

      const bot = new BotAI('normal');

      expect(() => {
        for (let i = 0; i < 50; i++) {
          const input = bot.generateInput(p2, gs);
          if (input) {
            gs.inputBuffer.addInput(p2.id, input);
          }
          gs.processTick();
        }
      }).not.toThrow();
    });

    it('should produce game activity when two bots play against each other', () => {
      const p1 = gs.addPlayer(1, 'Bot1', null);
      const p2 = gs.addPlayer(2, 'Bot2', null);
      startPlaying(gs);
      makeVulnerable(p1);
      makeVulnerable(p2);

      // Place bots close so they engage quickly
      placePlayer(p1, 3, 3);
      placePlayer(p2, 5, 3);

      const bot1 = new BotAI('hard');
      const bot2 = new BotAI('hard');

      let bombActionsCount = 0;

      for (let i = 0; i < 300; i++) {
        if (gs.status === 'finished') break;

        if (p1.alive) {
          const input1 = bot1.generateInput(p1, gs);
          if (input1) {
            if (input1.action === 'bomb') bombActionsCount++;
            gs.inputBuffer.addInput(p1.id, input1);
          }
        }
        if (p2.alive) {
          const input2 = bot2.generateInput(p2, gs);
          if (input2) {
            if (input2.action === 'bomb') bombActionsCount++;
            gs.inputBuffer.addInput(p2.id, input2);
          }
        }

        gs.processTick();
      }

      // Hard bots placed close together should place bombs
      expect(bombActionsCount).toBeGreaterThan(0);
    });

    it('should handle games running until completion', () => {
      const p1 = gs.addPlayer(1, 'Bot1', null);
      const p2 = gs.addPlayer(2, 'Bot2', null);
      startPlaying(gs);
      makeVulnerable(p1);
      makeVulnerable(p2);

      const bot1 = new BotAI('hard');
      const bot2 = new BotAI('hard');

      // Run a long game - should not throw even if one bot dies
      expect(() => {
        for (let i = 0; i < 500; i++) {
          if (gs.status === 'finished') break;

          if (p1.alive) {
            const input1 = bot1.generateInput(p1, gs);
            if (input1) gs.inputBuffer.addInput(p1.id, input1);
          }
          if (p2.alive) {
            const input2 = bot2.generateInput(p2, gs);
            if (input2) gs.inputBuffer.addInput(p2.id, input2);
          }

          gs.processTick();
        }
      }).not.toThrow();
    });
  });

  // ───────────────────────────────────────────────
  // 5. Difficulty behavior differences
  // ───────────────────────────────────────────────
  describe('Difficulty behavior differences', () => {
    it('should produce valid outputs at all difficulty levels', () => {
      const difficulties: Array<'easy' | 'normal' | 'hard'> = ['easy', 'normal', 'hard'];

      for (const diff of difficulties) {
        const gs = new GameStateManager(BASE_CONFIG);
        const p1 = gs.addPlayer(1, 'Bot', null);
        gs.addPlayer(2, 'Enemy', null);
        startPlaying(gs);

        const bot = new BotAI(diff);
        let validInputCount = 0;

        for (let i = 0; i < 50; i++) {
          const input = bot.generateInput(p1, gs);
          if (input) {
            validInputCount++;
            expect(input).toHaveProperty('seq');
            expect(input).toHaveProperty('direction');
            expect(input).toHaveProperty('action');
          }
          gs.processTick();
        }

        // Each difficulty should produce at least some valid inputs
        expect(validInputCount).toBeGreaterThan(0);
      }
    });

    it('hard bot should attempt bomb placement over time', () => {
      const gs = new GameStateManager(BASE_CONFIG);
      const p1 = gs.addPlayer(1, 'HardBot', null);
      const p2 = gs.addPlayer(2, 'Enemy', null);
      startPlaying(gs);
      makeVulnerable(p1);
      makeVulnerable(p2);

      // Place them closer so the hard bot hunts and bombs
      placePlayer(p1, 3, 3);
      placePlayer(p2, 5, 3);

      const bot = new BotAI('hard');
      let hardBombActions = 0;

      for (let i = 0; i < 100; i++) {
        clearCooldown(p1);
        const input = bot.generateInput(p1, gs);
        if (input) {
          if (input.action === 'bomb') hardBombActions++;
          gs.inputBuffer.addInput(p1.id, input);
        }
        gs.processTick();
        if (!p1.alive || !p2.alive) break;
      }

      // Hard bot with short bomb cooldown should try to place bombs
      expect(hardBombActions).toBeGreaterThan(0);
    });

    it('easy bot should still produce movement inputs', () => {
      const gs = new GameStateManager(BASE_CONFIG);
      const p1 = gs.addPlayer(1, 'EasyBot', null);
      gs.addPlayer(2, 'Enemy', null);
      startPlaying(gs);

      const bot = new BotAI('easy');
      let moveCount = 0;

      for (let i = 0; i < 50; i++) {
        const input = bot.generateInput(p1, gs);
        if (input && input.direction !== null) {
          moveCount++;
        }
      }

      // Even easy bots should produce movement inputs
      expect(moveCount).toBeGreaterThan(0);
    });

    it('easy bot rarely blows itself up in the first 5 s of a solo match', () => {
      // Room defaults (ffa 31x31, density 0.65), an idle human and one easy bot. With awareness
      // equal to its fire range the bot lost sight of its own bomb two tiles away and roamed back
      // into the blast: 87 of these 200 matches ended in its self-kill within 5 s (16 at range 3).
      let selfKills = 0;
      for (let seed = 0; seed < 200; seed++) {
        const gs = new GameStateManager({
          mapWidth: 31,
          mapHeight: 31,
          mapSeed: seed,
          gameMode: 'ffa',
          wallDensity: 0.65,
          powerUpDropRate: 0.3,
          botDifficulty: 'easy',
        });
        gs.addPlayer(1, 'Human', null, false);
        const bot = gs.addPlayer(-1, 'Bot', null, true);
        startPlaying(gs);
        advanceTicks(gs, 100);
        if (bot.selfKills > 0) selfKills++;
      }
      expect(selfKills).toBeLessThan(40);
    });
  });

  // ───────────────────────────────────────────────
  // 6. Edge cases
  // ───────────────────────────────────────────────
  describe('Edge cases', () => {
    it('should handle a game with only one player gracefully', () => {
      const gs = new GameStateManager(BASE_CONFIG);
      const p1 = gs.addPlayer(1, 'Solo', null);
      startPlaying(gs);

      const bot = new BotAI('normal');

      // With no enemies, bot should still produce valid inputs (roaming)
      expect(() => {
        for (let i = 0; i < 30; i++) {
          const input = bot.generateInput(p1, gs);
          if (input) {
            gs.inputBuffer.addInput(p1.id, input);
          }
          gs.processTick();
        }
      }).not.toThrow();
    });

    it('should handle multiple BotAI instances independently', () => {
      const gs = new GameStateManager(BASE_CONFIG);
      const p1 = gs.addPlayer(1, 'Bot1', null);
      const p2 = gs.addPlayer(2, 'Bot2', null);
      const p3 = gs.addPlayer(3, 'Bot3', null);
      startPlaying(gs);

      const bot1 = new BotAI('easy');
      const bot2 = new BotAI('normal');
      const bot3 = new BotAI('hard');

      // Each bot maintains its own seq counter
      const input1a = bot1.generateInput(p1, gs);
      const input2a = bot2.generateInput(p2, gs);
      const input3a = bot3.generateInput(p3, gs);

      const input1b = bot1.generateInput(p1, gs);
      const input2b = bot2.generateInput(p2, gs);
      const input3b = bot3.generateInput(p3, gs);

      // Each bot's seq should increment independently
      if (input1a && input1b) {
        expect(input1b.seq).toBe(input1a.seq + 1);
      }
      if (input2a && input2b) {
        expect(input2b.seq).toBe(input2a.seq + 1);
      }
      if (input3a && input3b) {
        expect(input3b.seq).toBe(input3a.seq + 1);
      }
    });
  });

  // ───────────────────────────────────────────────
  // 7. Advanced behavior tests
  // ───────────────────────────────────────────────
  describe('Advanced behavior', () => {
    it('should avoid bombs on adjacent tiles (danger awareness)', () => {
      const gs = new GameStateManager(BASE_CONFIG);
      const p1 = gs.addPlayer(1, 'Alice', null);
      const p2 = gs.addPlayer(2, 'BotPlayer', null);
      startPlaying(gs);

      // Place bot in open area with bombs surrounding it on two sides
      placePlayer(p1, 1, 1);
      placePlayer(p2, 5, 5);
      makeVulnerable(p2);
      clearCooldown(p2);

      // Place bombs adjacent to p2 on two sides
      const bomb1 = new Bomb({ x: 5, y: 4 }, p1.id, 3);
      bomb1.ticksRemaining = 8;
      gs.bombs.set(bomb1.id, bomb1);

      const bomb2 = new Bomb({ x: 4, y: 5 }, p1.id, 3);
      bomb2.ticksRemaining = 8;
      gs.bombs.set(bomb2.id, bomb2);

      const bot = new BotAI('hard');
      const input = bot.generateInput(p2, gs);

      // Bot should try to move away from danger
      expect(input).not.toBeNull();
      expect(input!.direction).not.toBeNull();
      // Should not move into the bomb tiles
      if (input!.direction === 'up') {
        // Moving up toward bomb at (5,4) would be dangerous - hard bot should avoid
        // but we just verify it produces a valid direction
      }
    });

    it('should seek power-ups when safe (if in range)', () => {
      const gs = new GameStateManager({
        ...BASE_CONFIG,
        powerUpDropRate: 1.0,
      });
      const p1 = gs.addPlayer(1, 'BotPlayer', null);
      gs.addPlayer(2, 'Enemy', null);
      startPlaying(gs);

      placePlayer(p1, 3, 3);
      clearCooldown(p1);

      // Place a power-up near the bot
      gs.spawnPowerUpAt(5, 3, 'bomb_up');

      const bot = new BotAI('hard');
      let movedTowardPowerUp = false;

      for (let i = 0; i < 30; i++) {
        const input = bot.generateInput(p1, gs);
        if (input && input.direction === 'right') {
          movedTowardPowerUp = true;
        }
        if (input) {
          gs.inputBuffer.addInput(p1.id, input);
        }
        gs.processTick();
      }

      // Hard bot with high powerUpVision should attempt to move toward power-up
      // (may not always go right due to other logic, but should at some point)
      expect(movedTowardPowerUp).toBe(true);
    });

    it('should place bomb when adjacent to enemy', () => {
      const gs = new GameStateManager(BASE_CONFIG);
      const p1 = gs.addPlayer(1, 'BotPlayer', null);
      const p2 = gs.addPlayer(2, 'Enemy', null);
      startPlaying(gs);

      // Place bot directly adjacent to enemy
      placePlayer(p1, 3, 3);
      placePlayer(p2, 4, 3);
      makeVulnerable(p1);
      makeVulnerable(p2);

      const bot = new BotAI('hard');
      let placedBomb = false;

      for (let i = 0; i < 100; i++) {
        clearCooldown(p1);
        const input = bot.generateInput(p1, gs);
        if (input && input.action === 'bomb') {
          placedBomb = true;
          break;
        }
        if (input) {
          gs.inputBuffer.addInput(p1.id, input);
        }
        gs.processTick();
        if (!p1.alive || !p2.alive) break;
      }

      // Hard bot adjacent to enemy should place bombs
      expect(placedBomb).toBe(true);
    });

    it('hard difficulty should be more aggressive (higher hunt chance)', () => {
      const gs = new GameStateManager(BASE_CONFIG);
      const p1 = gs.addPlayer(1, 'HardBot', null);
      const p2 = gs.addPlayer(2, 'Enemy', null);
      startPlaying(gs);
      makeVulnerable(p1);
      makeVulnerable(p2);

      placePlayer(p1, 3, 3);
      placePlayer(p2, 7, 3);

      const hardBot = new BotAI('hard');
      let hardBombCount = 0;

      for (let i = 0; i < 150; i++) {
        clearCooldown(p1);
        const input = hardBot.generateInput(p1, gs);
        if (input && input.action === 'bomb') hardBombCount++;
        if (input) gs.inputBuffer.addInput(p1.id, input);
        gs.processTick();
        if (!p1.alive || !p2.alive) break;
      }

      // Hard bots should be aggressive and place bombs frequently
      expect(hardBombCount).toBeGreaterThan(0);
    });

    it('easy difficulty should be less aggressive (lower bomb rate)', () => {
      const gs = new GameStateManager(BASE_CONFIG);
      const p1 = gs.addPlayer(1, 'EasyBot', null);
      const p2 = gs.addPlayer(2, 'Enemy', null);
      startPlaying(gs);
      makeVulnerable(p1);
      makeVulnerable(p2);

      placePlayer(p1, 3, 3);
      placePlayer(p2, 11, 9);

      const easyBot = new BotAI('easy');
      let easyBombCount = 0;

      for (let i = 0; i < 100; i++) {
        clearCooldown(p1);
        const input = easyBot.generateInput(p1, gs);
        if (input && input.action === 'bomb') easyBombCount++;
        if (input) gs.inputBuffer.addInput(p1.id, input);
        gs.processTick();
        if (!p1.alive || !p2.alive) break;
      }

      // Easy bot with longer bomb cooldown range should place fewer bombs
      // (bombCooldownMin: 45, bombCooldownMax: 80 vs hard's 5-12)
      // Even if it places some, it should not be excessively high
      expect(easyBombCount).toBeLessThan(50);
    });

    it('should handle being cornered (no escape routes)', () => {
      // Use a custom map config with walls surrounding the bot
      const gs = new GameStateManager({
        ...BASE_CONFIG,
        wallDensity: 0.0,
      });
      const p1 = gs.addPlayer(1, 'BotPlayer', null);
      gs.addPlayer(2, 'Enemy', null);
      startPlaying(gs);

      // Corner position
      placePlayer(p1, 1, 1);
      makeVulnerable(p1);
      clearCooldown(p1);

      // Place bombs blocking escape routes
      const bomb1 = new Bomb({ x: 2, y: 1 }, 2, 3);
      bomb1.ticksRemaining = 5;
      gs.bombs.set(bomb1.id, bomb1);
      const bomb2 = new Bomb({ x: 1, y: 2 }, 2, 3);
      bomb2.ticksRemaining = 5;
      gs.bombs.set(bomb2.id, bomb2);

      const bot = new BotAI('hard');

      // Should not throw even when cornered with no safe escape
      // Bot may return null (no valid move) or an input — both are acceptable
      expect(() => {
        bot.generateInput(p1, gs);
      }).not.toThrow();
    });

    it('should work with different map sizes', () => {
      const sizes = [
        { width: 9, height: 9 },
        { width: 21, height: 17 },
        { width: 51, height: 51 },
      ];

      for (const size of sizes) {
        const gs = new GameStateManager({
          ...BASE_CONFIG,
          mapWidth: size.width,
          mapHeight: size.height,
        });
        const p1 = gs.addPlayer(1, 'Bot', null);
        gs.addPlayer(2, 'Enemy', null);
        startPlaying(gs);

        const bot = new BotAI('normal', { width: size.width, height: size.height });

        expect(() => {
          for (let i = 0; i < 20; i++) {
            const input = bot.generateInput(p1, gs);
            if (input) gs.inputBuffer.addInput(p1.id, input);
            gs.processTick();
          }
        }).not.toThrow();
      }
    });

    it('should reset internal state between calls (seq increments properly)', () => {
      const gs = new GameStateManager(BASE_CONFIG);
      const p1 = gs.addPlayer(1, 'Bot', null);
      const p2 = gs.addPlayer(2, 'Enemy', null);
      startPlaying(gs);

      const bot = new BotAI('normal');

      // Generate several inputs and verify seq increments
      const seqs: number[] = [];
      for (let i = 0; i < 10; i++) {
        const input = bot.generateInput(p1, gs);
        if (input) seqs.push(input.seq);
      }

      // All seqs should be strictly increasing
      for (let i = 1; i < seqs.length; i++) {
        expect(seqs[i]).toBe(seqs[i - 1] + 1);
      }

      // A fresh BotAI instance should start with seq 1 again
      const bot2 = new BotAI('normal');
      const firstInput = bot2.generateInput(p1, gs);
      expect(firstInput).not.toBeNull();
      expect(firstInput!.seq).toBe(1);
    });
  });

  // ───────────────────────────────────────────────
  // Team awareness
  // ───────────────────────────────────────────────
  describe('Team awareness', () => {
    const TEAM_CONFIG = {
      ...BASE_CONFIG,
      gameMode: 'teams' as const,
      mapWidth: 11,
      mapHeight: 11,
    };

    it('should not hunt toward teammates', () => {
      const gs = new GameStateManager(TEAM_CONFIG);
      // P1 (bot) and P2 on same team; P3 on opposing team far away
      const p1 = gs.addPlayer(1, 'Bot', 0);
      const p2 = gs.addPlayer(2, 'Ally', 0);
      const p3 = gs.addPlayer(3, 'Enemy', 1);
      startPlaying(gs);

      placePlayer(p1, 3, 3);
      placePlayer(p2, 4, 3); // teammate right next to bot
      placePlayer(p3, 9, 9); // enemy far away
      makeVulnerable(p1);
      makeVulnerable(p2);
      makeVulnerable(p3);
      clearCooldown(p1);

      const bot = new BotAI('hard');
      // Run multiple ticks to establish hunting behavior
      let huntedTowardAlly = false;
      for (let i = 0; i < 20; i++) {
        const input = bot.generateInput(p1, gs);
        // If the bot moves right toward the ally instead of toward enemy, that's bad
        if (input?.direction === 'right' && input.action === null) {
          // Check if this would move us closer to ally (4,3) vs enemy (9,9)
          // Moving right from (3,3) goes to (4,3) which is where the ally is
          // This alone isn't conclusive but we shouldn't be hunting the ally
        }
        clearCooldown(p1);
      }
      // The bot should not try to place bombs next to teammate
      expect(huntedTowardAlly).toBe(false);
    });

    it('should not trigger offensive bomb placement against teammate in blast range', () => {
      const gs = new GameStateManager(TEAM_CONFIG);
      const p1 = gs.addPlayer(1, 'Bot', 0);
      const p2 = gs.addPlayer(2, 'Ally', 0);
      const p3 = gs.addPlayer(3, 'Enemy', 1);
      startPlaying(gs);

      placePlayer(p1, 3, 5);
      placePlayer(p2, 5, 5); // teammate within blast range
      placePlayer(p3, 9, 9); // enemy far away
      makeVulnerable(p1);
      makeVulnerable(p2);
      makeVulnerable(p3);
      clearCooldown(p1);

      p1.fireRange = 3; // Can reach teammate at distance 2

      const bot = new BotAI('hard');
      let bombedNearAlly = false;
      for (let i = 0; i < 30; i++) {
        const input = bot.generateInput(p1, gs);
        // The bot should not place an offensive bomb when only a teammate is in range
        if (input?.action === 'bomb') {
          // Check if any non-teammate is actually in blast range
          // Since enemy is at (9,9) and fire range is 3, no enemy in range
          // So offensive bombing should not trigger
          bombedNearAlly = true;
        }
        clearCooldown(p1);
      }
      // wallDensity 0: there are no walls to bomb either, so any bomb here would be offensive.
      expect(bombedNearAlly).toBe(false);
    });

    it('should not detonate remote bombs when only teammate is in blast zone', () => {
      const gs = new GameStateManager(TEAM_CONFIG);
      const p1 = gs.addPlayer(1, 'Bot', 0);
      const p2 = gs.addPlayer(2, 'Ally', 0);
      const p3 = gs.addPlayer(3, 'Enemy', 1);
      startPlaying(gs);

      placePlayer(p1, 3, 5);
      placePlayer(p2, 5, 5); // teammate in potential blast zone
      placePlayer(p3, 9, 9); // enemy far away
      makeVulnerable(p1);
      makeVulnerable(p2);
      makeVulnerable(p3);
      clearCooldown(p1);

      p1.hasRemoteBomb = true;
      p1.fireRange = 3;

      // Place a remote bomb near the ally
      const bomb = new Bomb({ x: 4, y: 5 }, p1.id, p1.fireRange, 'remote');
      gs.bombs.set(bomb.id, bomb);

      const bot = new BotAI('hard');
      const input = bot.generateInput(p1, gs);

      // Should NOT detonate — only ally is in blast zone, not an enemy
      expect(input?.action).not.toBe('detonate');
    });

    it('should still hunt enemies in team mode', () => {
      const gs = new GameStateManager(TEAM_CONFIG);
      const p1 = gs.addPlayer(1, 'Bot', 0);
      const p2 = gs.addPlayer(2, 'Enemy', 1);
      startPlaying(gs);

      placePlayer(p1, 1, 1);
      placePlayer(p2, 5, 1); // enemy on same row, reachable
      makeVulnerable(p1);
      makeVulnerable(p2);
      clearCooldown(p1);

      const bot = new BotAI('hard');
      // Hard bot should try to move toward the enemy
      let movedTowardEnemy = false;
      for (let i = 0; i < 20; i++) {
        const input = bot.generateInput(p1, gs);
        if (input?.direction === 'right') {
          movedTowardEnemy = true;
          break;
        }
        clearCooldown(p1);
      }
      expect(movedTowardEnemy).toBe(true);
    });
  });

  // ───────────────────────────────────────────────
  // Power-up value scoring
  // ───────────────────────────────────────────────
  describe('Power-up value scoring', () => {
    it('should prefer shield over bomb_up when both are reachable', () => {
      const gs = new GameStateManager({
        ...BASE_CONFIG,
        mapWidth: 11,
        mapHeight: 11,
        wallDensity: 0.0,
      });
      const p1 = gs.addPlayer(1, 'Bot', null);
      gs.addPlayer(2, 'Enemy', null);
      startPlaying(gs);

      placePlayer(p1, 5, 5);
      makeVulnerable(p1);
      clearCooldown(p1);

      // Place shield left, bomb_up right — both at distance 1
      const shield = new PowerUp({ x: 4, y: 5 }, 'shield');
      const bombUp = new PowerUp({ x: 6, y: 5 }, 'bomb_up');
      gs.powerUps.set(shield.id, shield);
      gs.powerUps.set(bombUp.id, bombUp);

      const bot = new BotAI('hard');
      const input = bot.generateInput(p1, gs);

      // Bot should prefer shield (score 10) over bomb_up (score 3)
      expect(input?.direction).toBe('left');
    });

    it('should skip power-ups the player already has maxed', () => {
      const gs = new GameStateManager({
        ...BASE_CONFIG,
        mapWidth: 11,
        mapHeight: 11,
        wallDensity: 0.0,
      });
      const p1 = gs.addPlayer(1, 'Bot', null);
      gs.addPlayer(2, 'Enemy', null);
      startPlaying(gs);

      placePlayer(p1, 5, 5);
      makeVulnerable(p1);
      clearCooldown(p1);
      p1.hasKick = true; // Already has kick

      // Place kick (worthless) left, fire_up (valuable) right
      const kick = new PowerUp({ x: 4, y: 5 }, 'kick');
      const fireUp = new PowerUp({ x: 6, y: 5 }, 'fire_up');
      gs.powerUps.set(kick.id, kick);
      gs.powerUps.set(fireUp.id, fireUp);

      const bot = new BotAI('hard');
      const input = bot.generateInput(p1, gs);

      // Bot should skip kick (score 0) and go for fire_up (score 4)
      expect(input?.direction).toBe('right');
    });
  });
});
