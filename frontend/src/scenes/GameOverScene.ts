import Phaser from 'phaser';
import { type SocketClient } from '../network/SocketClient';
import { ApiClient } from '../network/ApiClient';
import {
  type EloResult,
  type AchievementUnlockEvent,
  type XpUpdateResult,
  type Room,
  type CampaignGameState,
  type CampaignLevelSummary,
  type EnemyTypeEntry,
  type CoopStartData,
  type ServerToClientEvents,
} from '@blast-arena/shared';
import { themeManager } from '../themes/ThemeManager';
import { type LocalCoopP2Identity } from '../game/LocalCoopInput';
import { t } from '../i18n';
import { audioManager } from '../game/AudioManager';
import { type AuthManager } from '../network/AuthManager';
import { enterCoopLevel, clearCampaignRun, localP2StartData } from './coopStart';
import { getSettings } from '../game/Settings';
import { playerColor, teamColor } from '../game/playerPalette';
import { paintPortrait } from '../ui/portraits';
import type { EyeStyle } from '../art/painters/types';
import { textureRatio, uiCamera } from '../art/hidpi';

const DEADZONE = 0.3;

/** Single placement row from the server's `game:over` payload. */
type GameOverPlacement = Parameters<ServerToClientEvents['game:over']>[0]['placements'][number];

/** How a player was drawn in the match (added to the results by GameScene). */
type PlayerLook = { color: number; eyes: EyeStyle };

const MEDAL_COLORS = [0xffd700, 0xc0c0c0, 0xcd7f32];
/** Vertical room the podium takes above the results table. */
const PODIUM_HEIGHT = 140;
/** Below this canvas height the podium is left out so the table keeps its room. */
const PODIUM_MIN_SCREEN = 540;
const PORTRAIT = 64;

/** Registry `gameOverData` shape set by GameScene for campaign results. */
interface CampaignGameOverData {
  campaignResult: boolean;
  success: boolean;
  levelId: number;
  timeSeconds?: number;
  stars?: number;
  nextLevelId?: number | null;
  reason?: string;
}

export class GameOverScene extends Phaser.Scene {
  private selectedIndex = 0;
  private buttons: Phaser.GameObjects.Text[] = [];
  private baseColors: string[] = [];
  private highlightColors: string[] = [];
  private prevA = false;
  private prevLeft = false;
  private prevRight = false;
  private underline: Phaser.GameObjects.Graphics | null = null;
  private eloPlacementData: Map<number, number> = new Map(); // userId -> y position
  private eloColX = 0;
  private xpColX = 0;
  private achievementToasts: Phaser.GameObjects.Text[] = [];
  /** A campaign start is on its way: Retry/Next ignore further clicks until it lands or fails. */
  private startingLevel = false;
  private hasVoted = false;
  private voteTallyText: Phaser.GameObjects.Text | null = null;

  constructor() {
    super({ key: 'GameOverScene' });
  }

  create(): void {
    this.startingLevel = false;
    this.selectedIndex = 0;
    this.buttons = [];
    this.baseColors = [];
    this.highlightColors = [];
    this.prevA = false;
    this.prevLeft = false;
    this.prevRight = false;
    this.underline = null;
    this.eloPlacementData = new Map();
    this.eloColX = 0;
    this.xpColX = 0;
    this.achievementToasts = [];
    this.hasVoted = false;
    this.voteTallyText = null;

    // Clear any leftover DOM overlays (countdown, HUD)
    const uiOverlay = document.getElementById('ui-overlay');
    if (uiOverlay) {
      while (uiOverlay.firstChild) {
        uiOverlay.removeChild(uiOverlay.firstChild);
      }
    }

    const { width, height } = uiCamera(this);
    const data = this.registry.get('gameOverData');
    const socketClient: SocketClient = this.registry.get('socketClient');

    // Listen for room restart (another player clicked Play Again)
    const roomStateHandler = (room: Room) => {
      if (room.status === 'waiting') {
        socketClient.off('room:state', roomStateHandler);
        this.registry.set('currentRoom', room);
        this.scene.start('LobbyScene');
      }
    };
    socketClient.on('room:state', roomStateHandler);

    // Listen for Elo update results
    const eloHandler = (results: EloResult[]) => {
      socketClient.off('game:eloUpdate', eloHandler);
      this.showEloResults(results);
    };
    socketClient.on('game:eloUpdate', eloHandler);

    // Listen for XP update results
    const xpHandler = (results: XpUpdateResult[]) => {
      socketClient.off('game:xpUpdate', xpHandler);
      this.showXpResults(results);
    };
    socketClient.on('game:xpUpdate', xpHandler);

    // Listen for achievement unlocks
    const achievementHandler = (data: AchievementUnlockEvent) => {
      this.showAchievementUnlock(data);
    };
    socketClient.on('achievement:unlocked', achievementHandler);

    // Listen for rematch vote updates
    const rematchUpdateHandler = (data: {
      votes: { userId: number; username: string; vote: boolean }[];
      threshold: number;
      totalPlayers: number;
    }) => {
      this.updateRematchUI(data);
    };
    socketClient.on('rematch:update', rematchUpdateHandler);

    // A passed rematch vote needs no handler of its own: the server follows `rematch:triggered`
    // with room:state 'waiting', which roomStateHandler above turns into the waiting room. (A
    // handler here used to unsubscribe roomStateHandler first, so every player stayed on this
    // screen under "2/2 voted rematch".)

    // Co-op partner: the leader picked Next Level / Retry from their results screen
    const coopStartHandler = (coopData: CoopStartData) => {
      socketClient.off('campaign:coopStart', coopStartHandler);
      enterCoopLevel(this, coopData);
    };
    socketClient.on('campaign:coopStart', coopStartHandler);

    // Match results: the server takes a disconnected player out of the finished room, so after a
    // reconnect there is no rematch left to wait for.
    const reconnectHandler = () => {
      this.registry.remove('currentRoom');
      this.scene.start('LobbyScene');
    };
    if (!data?.campaignResult) socketClient.onReconnect(reconnectHandler);

    // `once`, matching every other scene: Phaser's Systems.shutdown() only clears the transition
    // events, so a scene `shutdown` listener registered with `on` survives and accumulates one
    // more closure — holding the old socketClient and six stale handler refs — per finished match.
    // (audit SCENE-SHUTDOWN-ONCE-1)
    this.events.once('shutdown', () => {
      socketClient.offReconnect(reconnectHandler);
      socketClient.off('room:state', roomStateHandler);
      socketClient.off('game:eloUpdate', eloHandler);
      socketClient.off('game:xpUpdate', xpHandler);
      socketClient.off('achievement:unlocked', achievementHandler);
      socketClient.off('rematch:update', rematchUpdateHandler);
      socketClient.off('campaign:coopStart', coopStartHandler);
    });

    const colors = themeManager.getCanvasColors();

    this.add.rectangle(width / 2, height / 2, width, height, 0x000000, 0.85);

    // Campaign results
    if (data?.campaignResult) {
      if (data.success) audioManager.victory();
      else audioManager.defeat();
      this.createCampaignGameOver(width, height, data, socketClient);
      return;
    }

    // Play victory/defeat sound based on local player's placement
    const authManager: AuthManager = this.registry.get('authManager');
    const localUserId = authManager?.getUser()?.id;
    if (data?.placements && localUserId) {
      const localIdx = data.placements.findIndex(
        (p: GameOverPlacement) => p.userId === localUserId,
      );
      if (localIdx === 0) audioManager.victory();
      else audioManager.defeat();
    }

    const gameText = this.add
      .text(0, 45, t('ui:gameOver.gameWord') + ' ', {
        fontSize: '42px',
        color: colors.textHex,
        fontFamily: 'Chakra Petch, sans-serif',
        fontStyle: 'bold',
      })
      .setOrigin(1, 0.5);
    const overText = this.add
      .text(0, 45, t('ui:gameOver.overWord'), {
        fontSize: '42px',
        color: colors.primaryHex,
        fontFamily: 'Chakra Petch, sans-serif',
        fontStyle: 'bold',
      })
      .setOrigin(0, 0.5);
    const totalWidth = gameText.width + overText.width;
    gameText.setX(width / 2 - totalWidth / 2 + gameText.width);
    overText.setX(width / 2 - totalWidth / 2 + gameText.width);

    // Show reason text beneath game over
    if (data?.reason) {
      this.add
        .text(width / 2, 85, data.reason, {
          fontSize: '16px',
          color: colors.textDimHex,
          fontFamily: 'DM Sans, sans-serif',
        })
        .setOrigin(0.5);
    }

    // Determine if solo (only human player, rest are bots)
    const humanCount = data?.placements
      ? data.placements.filter((p: GameOverPlacement) => !p.isBot).length
      : 2;
    const isSolo = humanCount <= 1;

    let actionBtn: Phaser.GameObjects.Text;

    if (isSolo) {
      // Solo with bots: direct Play Again (no voting needed)
      actionBtn = this.add
        .text(width / 2 - 100, height - 40, t('ui:gameOver.playAgain'), {
          fontSize: '20px',
          color: colors.textHex,
          fontFamily: 'Chakra Petch, sans-serif',
          fontStyle: 'bold',
        })
        .setOrigin(0.5)
        .setInteractive({ useHandCursor: true });

      actionBtn.on('pointerover', () => actionBtn.setColor('#cccccc'));
      actionBtn.on('pointerout', () => actionBtn.setColor(colors.textHex));
      actionBtn.on('pointerdown', () => {
        // On success the room:state listener above navigates; a refusal is shown, not dropped.
        socketClient.emit('room:restart', (response) => {
          if (!response.success)
            this.registry.get('notifications')?.error(response.error || t('ui:friends.failed'));
        });
      });

      this.voteTallyText = this.add.text(0, 0, '').setVisible(false);
    } else {
      // Multiplayer: Vote Rematch button
      actionBtn = this.add
        .text(width / 2 - 100, height - 40, t('ui:gameOver.voteRematch'), {
          fontSize: '20px',
          color: colors.textHex,
          fontFamily: 'Chakra Petch, sans-serif',
          fontStyle: 'bold',
        })
        .setOrigin(0.5)
        .setInteractive({ useHandCursor: true });

      actionBtn.on('pointerover', () =>
        actionBtn.setColor(this.hasVoted ? colors.successHoverHex : '#cccccc'),
      );
      actionBtn.on('pointerout', () =>
        actionBtn.setColor(this.hasVoted ? colors.successHex : colors.textHex),
      );
      // The button shows the vote the server accepted, never one it refused.
      actionBtn.on('pointerdown', () => {
        const vote = !this.hasVoted;
        socketClient.emit('rematch:vote', { vote }, (response) => {
          if (!response.success) {
            this.registry.get('notifications')?.error(response.error || t('ui:friends.failed'));
            return;
          }
          if (!actionBtn.active) return;
          this.hasVoted = vote;
          actionBtn.setText(vote ? t('ui:gameOver.rematchVoted') : t('ui:gameOver.voteRematch'));
          actionBtn.setColor(vote ? colors.successHex : colors.textHex);
        });
      });

      // Vote tally text
      this.voteTallyText = this.add
        .text(width / 2, height - 15, '', {
          fontSize: '13px',
          color: colors.textDimHex,
          fontFamily: 'DM Sans, sans-serif',
        })
        .setOrigin(0.5);
    }

    // Back to lobby button
    const backBtn = this.add
      .text(width / 2 + 100, height - 40, t('ui:gameOver.backToLobby'), {
        fontSize: '20px',
        color: colors.primaryHex,
        fontFamily: 'Chakra Petch, sans-serif',
        fontStyle: 'bold',
      })
      .setOrigin(0.5)
      .setInteractive({ useHandCursor: true });

    backBtn.on('pointerover', () => backBtn.setColor(colors.primaryHoverHex));
    backBtn.on('pointerout', () => backBtn.setColor(colors.primaryHex));
    backBtn.on('pointerdown', () => {
      socketClient.emit('room:leave');
      this.registry.remove('currentRoom');
      this.scene.start('LobbyScene');
    });

    this.buttons = [actionBtn, backBtn];
    this.baseColors = [colors.textHex, colors.primaryHex];
    this.highlightColors = ['#cccccc', colors.primaryHoverHex];

    // Underline graphic for gamepad selection
    this.underline = this.add.graphics();

    if (data?.placements) {
      const list: GameOverPlacement[] = data.placements;
      const count = list.length;
      const podium = count >= 2 && height >= PODIUM_MIN_SCREEN;
      const shift = podium ? PODIUM_HEIGHT : 0;
      if (podium) this.createPodium(list, width, 100, data.looks ?? {});
      const startY = 140 + shift;
      const endY = height - 70;
      const spacing = Math.min(28, (endY - startY) / Math.max(count, 1));

      // Check if team mode (winnerTeam is set)
      const isTeamMode = data.winnerTeam !== null && data.winnerTeam !== undefined;
      const teamColors = [teamColor(0), teamColor(1)];
      const teamNames = [t('ui:gameOver.teamRed'), t('ui:gameOver.teamBlue')];

      // Column layout
      const colName = width * 0.22;
      const colTeam = isTeamMode ? width * 0.42 : -1;
      const colScore = isTeamMode ? width * 0.55 : width * 0.45;
      const colElo = isTeamMode ? width * 0.68 : width * 0.6;
      const colXp = isTeamMode ? width * 0.82 : width * 0.78;
      this.eloColX = colElo;
      this.xpColX = colXp;

      // Header
      const hs = {
        fontSize: '13px',
        color: colors.textMutedHex,
        fontFamily: 'Chakra Petch, sans-serif',
        fontStyle: 'bold',
      } as Phaser.Types.GameObjects.Text.TextStyle;
      const headerY = 115 + shift;
      this.add.text(colName, headerY, t('ui:gameOver.player'), hs).setOrigin(0.5);
      if (isTeamMode) this.add.text(colTeam, headerY, t('ui:gameOver.team'), hs).setOrigin(0.5);
      this.add.text(colScore, headerY, t('ui:gameOver.score'), hs).setOrigin(0.5);
      this.add.text(colElo, headerY, t('ui:gameOver.elo'), hs).setOrigin(0.5);
      this.add.text(colXp, headerY, t('ui:gameOver.xp'), hs).setOrigin(0.5);

      list.forEach((p, i) => {
        const y = startY + i * spacing;
        const medalColor =
          i === 0 ? '#FFD700' : i === 1 ? '#C0C0C0' : i === 2 ? '#CD7F32' : '#707080';
        const dead = p.alive === false;
        const botTag = p.isBot ? ' [BOT]' : '';
        const name = (p.username || `Player ${p.userId}`) + botTag;
        const kills = p.kills ?? 0;

        const nameText = this.add
          .text(colName, y, name, { fontSize: '16px', color: dead ? '#555' : medalColor })
          .setOrigin(0.5);
        if (dead) {
          const lineY = nameText.y;
          const lineWidth = nameText.width;
          const line = this.add.graphics();
          line.lineStyle(1.5, 0x666666, 0.8);
          line.lineBetween(nameText.x - lineWidth / 2, lineY, nameText.x + lineWidth / 2, lineY);
          line.setDepth(1);
        }
        if (isTeamMode && p.team !== null && p.team !== undefined) {
          this.add
            .text(colTeam, y, teamNames[p.team], { fontSize: '14px', color: teamColors[p.team] })
            .setOrigin(0.5);
        }
        this.add
          .text(colScore, y, `${kills}`, {
            fontSize: '16px',
            color: dead ? '#555' : colors.textHex,
          })
          .setOrigin(0.5);

        // Track position for Elo display (skip bots)
        if (!p.isBot && p.userId) {
          this.eloPlacementData.set(p.userId, y);
        }
      });
    }
  }

  /**
   * The top three on a podium, drawn as their characters in the current art style, with a crown
   * for the winner and confetti. `top` is the podium's upper edge; it takes PODIUM_HEIGHT.
   */
  private createPodium(
    list: GameOverPlacement[],
    width: number,
    top: number,
    looks: Record<number, PlayerLook>,
  ): void {
    const settings = getSettings();
    const colors = themeManager.getCanvasColors();
    const base = top + 124;
    const blockW = 84;
    // Display order left to right: 2nd, 1st, 3rd.
    const slots = [
      { rank: 1, dx: -blockW - 6, h: 34 },
      { rank: 0, dx: 0, h: 46 },
      { rank: 2, dx: blockW + 6, h: 24 },
    ].filter((s) => s.rank < list.length);

    for (const slot of slots) {
      const p = list[slot.rank];
      const cx = width / 2 + slot.dx;
      const medal = MEDAL_COLORS[slot.rank];
      const column = this.add.container(0, 0);

      const block = this.add.graphics();
      const dark = Phaser.Display.Color.IntegerToColor(medal).darken(35).color;
      block.fillStyle(dark, 1);
      block.fillRoundedRect(cx - blockW / 2, base - slot.h, blockW, slot.h, 4);
      block.fillStyle(medal, 1);
      block.fillRoundedRect(cx - blockW / 2, base - slot.h, blockW, 8, {
        tl: 4,
        tr: 4,
        bl: 0,
        br: 0,
      });
      column.add(block);
      column.add(
        this.add
          .text(cx, base - slot.h / 2 + 3, String(slot.rank + 1), {
            fontSize: slot.rank === 0 ? '24px' : '20px',
            color: '#ffffff',
            fontFamily: 'Chakra Petch, sans-serif',
            fontStyle: 'bold',
          })
          .setOrigin(0.5)
          .setAlpha(0.9),
      );

      const look: PlayerLook = looks[p.userId] ?? {
        color: playerColor(slot.rank),
        eyes: 'default',
      };
      const key = `gameover_portrait_${slot.rank}`;
      if (this.textures.exists(key)) this.textures.remove(key);
      // Painted at the texture ratio so it stays sharp under the camera's zoom.
      const px = Math.round(PORTRAIT * textureRatio());
      const canvas = paintPortrait(look.color, look.eyes, px, 'full');
      const faceY = base - slot.h - PORTRAIT / 2 + 4;
      if (this.textures.addCanvas(key, canvas)) {
        const face = this.add.image(cx, faceY, key).setScale(PORTRAIT / px);
        if (p.alive === false && slot.rank > 0) face.setAlpha(0.75);
        column.add(face);
      }
      if (slot.rank === 0) column.add(this.drawCrown(cx, faceY - PORTRAIT / 2 - 2));

      const name = (p.username || `Player ${p.userId}`).slice(0, 14);
      column.add(
        this.add
          .text(cx, base + 12, name, {
            fontSize: '13px',
            color: Phaser.Display.Color.IntegerToColor(medal).rgba,
            fontFamily: 'DM Sans, sans-serif',
            fontStyle: 'bold',
          })
          .setOrigin(0.5),
      );

      if (settings.animations) {
        column.setAlpha(0);
        column.y = 24;
        this.tweens.add({
          targets: column,
          y: 0,
          alpha: 1,
          duration: 420,
          delay: 150 + (2 - slot.rank) * 160,
          ease: 'Back.Out',
        });
      }
    }

    if (settings.animations && settings.particles)
      this.confetti(width, [colors.primary, colors.accent]);
  }

  private drawCrown(cx: number, bottom: number): Phaser.GameObjects.Graphics {
    const g = this.add.graphics();
    const w = 26;
    const h = 16;
    const x = cx - w / 2;
    const y = bottom - h;
    g.fillStyle(0xffcc33, 1);
    g.beginPath();
    g.moveTo(x, y + h);
    g.lineTo(x - 1, y + 3);
    g.lineTo(x + w * 0.27, y + h * 0.55);
    g.lineTo(cx, y - 2);
    g.lineTo(x + w * 0.73, y + h * 0.55);
    g.lineTo(x + w + 1, y + 3);
    g.lineTo(x + w, y + h);
    g.closePath();
    g.fillPath();
    g.fillStyle(0xff4466, 1);
    g.fillCircle(cx, y + h * 0.62, 2.4);
    g.lineStyle(1.5, 0xb37a10, 1);
    g.strokePath();
    return g;
  }

  /** A short shower of confetti over the results. */
  private confetti(width: number, extra: number[]): void {
    const key = 'gameover_confetti';
    if (!this.textures.exists(key)) {
      const g = this.make.graphics({ x: 0, y: 0 });
      g.fillStyle(0xffffff, 1);
      g.fillRect(0, 0, 6, 10);
      g.generateTexture(key, 6, 10);
      g.destroy();
    }
    const emitter = this.add.particles(0, -12, key, {
      x: { min: 0, max: width },
      speedY: { min: 90, max: 170 },
      speedX: { min: -40, max: 40 },
      gravityY: 40,
      rotate: { min: 0, max: 360 },
      scaleX: { start: 1, end: 0.3, ease: 'Sine.InOut' },
      lifespan: { min: 3000, max: 4500 },
      tint: [...MEDAL_COLORS, 0x44aaff, 0xe94560, 0x44ff44, ...extra],
      frequency: 25,
      quantity: 2,
      stopAfter: 140,
    });
    this.time.delayedCall(7000, () => emitter.destroy());
  }

  private createCampaignGameOver(
    width: number,
    height: number,
    data: CampaignGameOverData,
    socketClient: SocketClient,
  ): void {
    const colors = themeManager.getCanvasColors();
    const success = data.success;
    let nextBtn: Phaser.GameObjects.Text | null = null;
    const titleColor = success ? colors.successHex : colors.dangerHex;
    const titleText = success ? t('ui:gameOver.levelComplete') : t('ui:gameOver.levelFailed');

    this.add
      .text(width / 2, 50, titleText, {
        fontSize: '38px',
        color: titleColor,
        fontFamily: 'Chakra Petch, sans-serif',
        fontStyle: 'bold',
      })
      .setOrigin(0.5);

    if (success) {
      // Stars
      const stars = data.stars || 0;
      const starsText = '★'.repeat(stars) + '☆'.repeat(3 - stars);
      this.add
        .text(width / 2, 100, starsText, {
          fontSize: '32px',
          color: '#ffdd44',
          fontFamily: 'Chakra Petch, sans-serif',
        })
        .setOrigin(0.5);

      // Time
      const mins = Math.floor((data.timeSeconds || 0) / 60);
      const secs = (data.timeSeconds || 0) % 60;
      this.add
        .text(
          width / 2,
          145,
          t('ui:gameOver.timeResult', { time: `${mins}:${secs.toString().padStart(2, '0')}` }),
          {
            fontSize: '18px',
            color: colors.textDimHex,
            fontFamily: 'DM Sans, sans-serif',
          },
        )
        .setOrigin(0.5);

      // Next Level button
      if (data.nextLevelId) {
        const nextLevelId = data.nextLevelId;
        const btn = this.add
          .text(width / 2, height - 40, t('ui:gameOver.nextLevel'), {
            fontSize: '20px',
            color: colors.successHex,
            fontFamily: 'Chakra Petch, sans-serif',
            fontStyle: 'bold',
          })
          .setOrigin(0.5)
          .setInteractive({ useHandCursor: true });
        btn.on('pointerover', () => btn.setColor(colors.successHoverHex));
        btn.on('pointerout', () => btn.setColor(colors.successHex));
        btn.on('pointerdown', () => {
          this.startCampaignLevel(nextLevelId, socketClient);
        });
        nextBtn = btn;
      }
    } else {
      // Reason
      if (data.reason) {
        this.add
          .text(width / 2, 100, data.reason, {
            fontSize: '18px',
            color: colors.textDimHex,
            fontFamily: 'DM Sans, sans-serif',
          })
          .setOrigin(0.5);
      }
    }

    // Play Again (on success) / Retry (on failure)
    // When 3 buttons (next level exists): spread evenly; otherwise 2 buttons
    const retryLabel = success ? t('ui:gameOver.playAgain') : t('ui:gameOver.retry');
    const retryX = nextBtn ? width / 2 - 160 : width / 2 - 100;
    const backX = nextBtn ? width / 2 + 160 : width / 2 + 100;
    const retryBtn = this.add
      .text(retryX, height - 40, retryLabel, {
        fontSize: '20px',
        color: colors.textHex,
        fontFamily: 'Chakra Petch, sans-serif',
        fontStyle: 'bold',
      })
      .setOrigin(0.5)
      .setInteractive({ useHandCursor: true });
    retryBtn.on('pointerover', () => retryBtn.setColor('#cccccc'));
    retryBtn.on('pointerout', () => retryBtn.setColor(colors.textHex));
    retryBtn.on('pointerdown', () => {
      if (data?.campaignResult) {
        this.startCampaignLevel(data.levelId, socketClient);
      } else {
        this.scene.start('LobbyScene');
      }
    });

    // Back to Campaign button
    const backBtn = this.add
      .text(backX, height - 40, t('ui:gameOver.campaign'), {
        fontSize: '20px',
        color: colors.primaryHex,
        fontFamily: 'Chakra Petch, sans-serif',
        fontStyle: 'bold',
      })
      .setOrigin(0.5)
      .setInteractive({ useHandCursor: true });
    backBtn.on('pointerover', () => backBtn.setColor(colors.primaryHoverHex));
    backBtn.on('pointerout', () => backBtn.setColor(colors.primaryHex));
    backBtn.on('pointerdown', () => {
      clearCampaignRun(this.registry);
      this.registry.set('openCampaign', true);
      this.scene.start('LobbyScene');
    });

    // Gamepad button list, built once, in on-screen order. "Next Level" used to be pushed here
    // and then dropped by an unconditional `[retryBtn, backBtn]` reassignment, so gamepad users
    // could never select it. (audit C4)
    this.buttons = [retryBtn];
    this.baseColors = [colors.textHex];
    this.highlightColors = ['#cccccc'];
    if (nextBtn) {
      this.buttons.push(nextBtn);
      this.baseColors.push(colors.successHex);
      this.highlightColors.push(colors.successHoverHex);
    }
    this.buttons.push(backBtn);
    this.baseColors.push(colors.primaryHex);
    this.highlightColors.push(colors.primaryHoverHex);
    this.underline = this.add.graphics();
  }

  override update(): void {
    if (this.buttons.length === 0) return;

    const gamepads = navigator.getGamepads();
    let pad: Gamepad | null = null;
    for (const gp of gamepads) {
      if (gp && gp.connected) {
        pad = gp;
        break;
      }
    }
    if (!pad) {
      this.prevA = false;
      this.prevLeft = false;
      this.prevRight = false;
      // Clear underline when no gamepad
      this.underline?.clear();
      return;
    }

    // Read left/right from D-pad and stick
    const dpadLeft = pad.buttons[14]?.pressed ?? false;
    const dpadRight = pad.buttons[15]?.pressed ?? false;
    const stickX = pad.axes[0] ?? 0;
    const leftPressed = dpadLeft || stickX < -DEADZONE;
    const rightPressed = dpadRight || stickX > DEADZONE;

    // Just-pressed detection for navigation
    if (leftPressed && !this.prevLeft) {
      this.selectedIndex =
        this.selectedIndex === 0 ? this.buttons.length - 1 : this.selectedIndex - 1;
      this.updateButtonHighlight();
    }
    if (rightPressed && !this.prevRight) {
      this.selectedIndex =
        this.selectedIndex >= this.buttons.length - 1 ? 0 : this.selectedIndex + 1;
      this.updateButtonHighlight();
    }
    this.prevLeft = leftPressed;
    this.prevRight = rightPressed;

    // A button confirm
    const aDown = pad.buttons[0]?.pressed ?? false;
    if (aDown && !this.prevA) {
      // If nothing highlighted yet, show highlight first
      if (!this.underline || this.underline.commandBuffer.length === 0) {
        this.updateButtonHighlight();
      } else {
        this.buttons[this.selectedIndex].emit('pointerdown');
      }
    }
    this.prevA = aDown;
  }

  private startCampaignLevel(levelId: number, socketClient: SocketClient): void {
    // A double click sent two campaign:start and registered two gameStart handlers; the second
    // start hit the rate limit, cleared the campaign run and flashed the lobby. (audit R1)
    if (this.startingLevel) return;
    this.startingLevel = true;
    const isCoopMode = !!this.registry.get('campaignCoopMode');
    const isLocalCoopMode = !!this.registry.get('localCoopMode');
    const isBuddyMode = !!this.registry.get('buddyMode');

    // Fetch enemy types, then emit campaign:start and transition directly to GameScene
    ApiClient.get<{ enemyTypes: EnemyTypeEntry[] }>('/campaign/enemy-types')
      .then(async (enemyTypesResp) => {
        const gameStartHandler = (data: {
          state: CampaignGameState;
          level: CampaignLevelSummary;
        }) => {
          socketClient.off('campaign:gameStart', gameStartHandler);

          const registry = this.registry;
          registry.set('campaignMode', true);
          registry.set('campaignCoopMode', isCoopMode || isLocalCoopMode);
          registry.set('localCoopMode', isLocalCoopMode);
          if (isBuddyMode) {
            registry.set('buddyMode', true);
          }
          registry.set('initialGameState', data.state.gameState);
          registry.set('campaignEnemyTypes', enemyTypesResp.enemyTypes || []);
          if (data.state.theme) {
            registry.set('campaignTheme', data.state.theme);
          }

          this.scene.start('GameScene');
          this.scene.launch('HUDScene');
        };
        socketClient.on('campaign:gameStart', gameStartHandler);

        // Build start data preserving co-op mode — check buddy first (exclusive with localCoop)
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

        socketClient.emit('campaign:start', startData, (response) => {
          if (response && response.error) {
            this.startingLevel = false;
            socketClient.off('campaign:gameStart', gameStartHandler);
            clearCampaignRun(this.registry);
            this.scene.start('LobbyScene');
          }
        });
      })
      .catch(() => {
        this.startingLevel = false;
        clearCampaignRun(this.registry);
        this.scene.start('LobbyScene');
      });
  }

  private showEloResults(results: EloResult[]): void {
    const colors = themeManager.getCanvasColors();
    for (const result of results) {
      const y = this.eloPlacementData.get(result.userId);
      if (y === undefined) continue;

      const delta = result.delta;
      const sign = delta >= 0 ? '+' : '';
      const color = delta >= 0 ? colors.successHex : colors.dangerHex;
      const text = this.add
        .text(this.eloColX, y, `${sign}${delta}`, {
          fontSize: '15px',
          color,
          fontFamily: 'DM Sans, sans-serif',
          fontStyle: 'bold',
        })
        .setOrigin(0.5)
        .setAlpha(0);

      // Fade in
      this.tweens.add({
        targets: text,
        alpha: 1,
        y: y - 2,
        duration: 400,
        ease: 'Power2',
      });
    }
  }

  private showAchievementUnlock(data: AchievementUnlockEvent): void {
    const width = this.cameras.main.width / this.cameras.main.zoom;
    const colors = themeManager.getCanvasColors();

    for (let i = 0; i < data.achievements.length; i++) {
      const achievement = data.achievements[i];
      const yOffset = 20 + i * 40;

      const label = `${achievement.icon} ${achievement.name}`;
      const toast = this.add
        .text(width / 2, yOffset, label, {
          fontSize: '16px',
          color: '#ffdd44',
          fontFamily: 'Chakra Petch, sans-serif',
          fontStyle: 'bold',
          backgroundColor: colors.bgSurfaceHex,
          padding: { x: 12, y: 6 },
        })
        .setOrigin(0.5)
        .setAlpha(0)
        .setDepth(20);

      this.achievementToasts.push(toast);

      // Slide down + fade in, then fade out after delay
      this.tweens.add({
        targets: toast,
        alpha: 1,
        y: yOffset + 15,
        duration: 500,
        ease: 'Back.easeOut',
        delay: i * 300,
        onComplete: () => {
          this.tweens.add({
            targets: toast,
            alpha: 0,
            y: toast.y - 10,
            duration: 800,
            delay: 3000,
            ease: 'Power2',
          });
        },
      });
    }
  }

  private showXpResults(results: XpUpdateResult[]): void {
    const width = this.cameras.main.width / this.cameras.main.zoom;
    const colors = themeManager.getCanvasColors();

    for (const result of results) {
      const y = this.eloPlacementData.get(result.userId);
      if (y === undefined) continue;

      const text = this.add
        .text(this.xpColX, y, `+${result.xpGained}`, {
          fontSize: '15px',
          color: '#ffdd44',
          fontFamily: 'DM Sans, sans-serif',
          fontStyle: 'bold',
        })
        .setOrigin(0.5)
        .setAlpha(0);

      this.tweens.add({
        targets: text,
        alpha: 1,
        y: y - 2,
        duration: 400,
        ease: 'Power2',
        delay: 200,
      });

      // Level up toast
      if (result.newLevel > result.oldLevel) {
        const lvlToast = this.add
          .text(width / 2, 0, t('ui:gameOver.levelUp', { level: result.newLevel }), {
            fontSize: '18px',
            color: '#ffdd44',
            fontFamily: 'Chakra Petch, sans-serif',
            fontStyle: 'bold',
            backgroundColor: colors.bgSurfaceHex,
            padding: { x: 16, y: 8 },
          })
          .setOrigin(0.5)
          .setAlpha(0)
          .setDepth(25);

        // Find a free toast slot
        const toastY = 20 + this.achievementToasts.length * 40;
        this.achievementToasts.push(lvlToast);

        this.tweens.add({
          targets: lvlToast,
          alpha: 1,
          y: toastY + 15,
          duration: 500,
          ease: 'Back.easeOut',
          delay: 500,
          onComplete: () => {
            this.tweens.add({
              targets: lvlToast,
              alpha: 0,
              y: lvlToast.y - 10,
              duration: 800,
              delay: 3000,
              ease: 'Power2',
            });
          },
        });
      }
    }
  }

  private updateRematchUI(data: {
    votes: { userId: number; username: string; vote: boolean }[];
    threshold: number;
    totalPlayers: number;
  }): void {
    if (!this.voteTallyText) return;
    const yesCount = data.votes.filter((v) => v.vote).length;
    this.voteTallyText.setText(
      t('ui:gameOver.rematchTally', { current: yesCount, total: data.totalPlayers }),
    );
  }

  private updateButtonHighlight(): void {
    // Reset all buttons to base colors
    for (let i = 0; i < this.buttons.length; i++) {
      this.buttons[i].setColor(this.baseColors[i]);
    }

    // Highlight selected
    const btn = this.buttons[this.selectedIndex];
    btn.setColor(this.highlightColors[this.selectedIndex]);

    // Draw underline
    if (this.underline) {
      this.underline.clear();
      const c = themeManager.getCanvasColors();
      const color = this.selectedIndex === 0 ? c.success : c.primary;
      this.underline.lineStyle(2, color, 0.8);
      const halfW = btn.width / 2;
      this.underline.lineBetween(btn.x - halfW, btn.y + 14, btn.x + halfW, btn.y + 14);
    }
  }
}
