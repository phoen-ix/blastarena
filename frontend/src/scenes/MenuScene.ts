import Phaser from 'phaser';
import { AuthManager } from '../network/AuthManager';
import { SocketClient } from '../network/SocketClient';
import { AuthUI } from '../ui/AuthUI';
import { VerificationUI } from '../ui/VerificationUI';
import { NotificationUI } from '../ui/NotificationUI';
import { themeManager } from '../themes/ThemeManager';
import { artStyleManager } from '../art/ArtStyleManager';
import { API_URL } from '../config';
import { t } from '../i18n';
import type { GameState, OpenWorldScoreEntry } from '@blast-arena/shared';
import { setHtml } from '../utils/html';
import { uiCamera } from '../art/hidpi';

interface OpenWorldStatus {
  enabled: boolean;
  playerCount: number;
  maxPlayers: number;
  guestAccess: boolean;
}

/** Callback payload from the `openworld:join` socket ack. */
interface OpenWorldJoinResponse {
  success: boolean;
  playerId?: number;
  username?: string;
  isGuest?: boolean;
  state?: GameState;
  error?: string;
  info?: { roundNumber: number; leaderboard: OpenWorldScoreEntry[] };
}

export class MenuScene extends Phaser.Scene {
  private authManager!: AuthManager;
  private socketClient!: SocketClient;
  private notifications!: NotificationUI;
  private authUI!: AuthUI;
  private verificationUI: VerificationUI | null = null;
  private landingContainer: HTMLElement | null = null;
  private connectingText: Phaser.GameObjects.Text | null = null;
  private titleTexts: Phaser.GameObjects.Text[] = [];
  // Open-world arena rendered live behind the landing menu.
  private bgArenaStarted = false; // GameScene launched & live
  private bgJoinInFlight = false; // openworld:join emitted, awaiting ack
  private pendingReveal = false; // "Play as Guest" clicked before the join completed
  private revealed = false; // revealArena() ran — guards double-reveal during the fade-out
  private landingDocked = false; // first game input docked the landing UI to the bottom
  private playInputHandler: ((e: KeyboardEvent) => void) | null = null;
  private bgConnectHandler: (() => void) | null = null;

  constructor() {
    super({ key: 'MenuScene' });
  }

  create(): void {
    // Phaser reuses scene instances — reset all session state at the top of create().
    this.bgArenaStarted = false;
    this.bgJoinInFlight = false;
    this.pendingReveal = false;
    this.revealed = false;
    this.landingDocked = false;
    this.playInputHandler = null;
    this.bgConnectHandler = null;
    this.verificationUI = null;
    this.titleTexts = [];
    this.events.once('shutdown', this.shutdown, this);

    // MenuScene is re-entered on logout and whenever the player returns to the menu, and Phaser
    // reuses the scene instance — so this create() replaces the registry's SocketClient wholesale.
    // The previous one was left connected and authenticated, still holding its `language-changed`
    // window listener and still receiving broadcasts; three logout/login cycles left three live
    // sockets. Close it before replacing it. (audit MENU-SOCKET-LEAK-1)
    const previousSocket = this.registry.get('socketClient') as SocketClient | undefined;
    previousSocket?.disconnect();

    this.notifications = new NotificationUI();
    this.authManager = new AuthManager();
    this.socketClient = new SocketClient(this.authManager);

    // Store in registry for other scenes
    this.registry.set('authManager', this.authManager);
    this.registry.set('socketClient', this.socketClient);
    this.registry.set('notifications', this.notifications);

    // Title (laid out in CSS pixels; see uiCamera)
    const { width, height } = uiCamera(this);

    const titleStyle = {
      fontSize: '52px',
      fontFamily: 'Chakra Petch, sans-serif',
      fontStyle: 'bold',
    };
    const colors = themeManager.getCanvasColors();
    const blastText = this.add.text(0, 0, t('auth:login.title') + ' ', {
      ...titleStyle,
      color: colors.textHex,
    });
    const arenaText = this.add.text(0, 0, t('auth:login.titleAccent'), {
      ...titleStyle,
      color: colors.primaryHex,
    });
    const totalWidth = blastText.width + arenaText.width;
    blastText.setPosition(width / 2 - totalWidth / 2, height / 2 - 60 - blastText.height / 2);
    arenaText.setPosition(blastText.x + blastText.width, blastText.y);

    const taglineText = this.add
      .text(width / 2, height / 2, t('ui:menu.tagline'), {
        fontSize: '16px',
        color: colors.textDimHex,
        fontFamily: 'DM Sans, sans-serif',
      })
      .setOrigin(0.5);
    this.titleTexts = [blastText, arenaText, taglineText];

    // Shown only during the brief auto-login check; removed once we know whether to authenticate
    // or fall back to the landing page (otherwise it lingers behind the landing buttons).
    this.connectingText = this.add
      .text(width / 2, height / 2 + 60, t('ui:menu.connecting'), {
        fontSize: '14px',
        color: colors.textMutedHex,
        fontFamily: 'DM Sans, sans-serif',
      })
      .setOrigin(0.5);

    // The verification and email-change links redirect here with ?emailVerified= / ?emailChanged=
    // (true on success, false for an invalid, expired or already-used link).
    const params = new URLSearchParams(window.location.search);
    const verified = params.get('emailVerified');
    const changed = params.get('emailChanged');
    if (verified !== null || changed !== null) {
      window.history.replaceState({}, '', window.location.pathname);
    }
    if (verified === 'true') this.notifications.success(t('auth:verification.verified'));
    if (verified === 'false') this.notifications.error(t('auth:verification.verifyFailed'));
    if (changed === 'true') this.notifications.success(t('auth:verification.emailChanged'));
    if (changed === 'false') this.notifications.error(t('auth:verification.emailChangeFailed'));

    // Stale-flag hygiene: the in-game auth overlay flag must not survive into a fresh menu
    // (e.g. if the guest was AFK-kicked with the form open and we land back here).
    this.registry.remove('authOverlayOpen');

    // The forgot-password email links to `/reset-password?token=…` (also accepted: `?resetToken=`).
    // Nothing handled that route, so the link just showed the normal menu and the reset endpoint
    // was never called. Open the new-password form instead of auto-logging in: the reset revokes
    // every session anyway, and a logged-in user following the link still wants the form. (audit B1)
    const resetToken = this.readResetToken(params);
    if (resetToken !== null) {
      this.connectingText?.destroy();
      this.connectingText = null;
      this.showAuth('reset', resetToken);
      return;
    }

    // Try auto-login first
    void this.authManager.tryAutoLogin().then((success) => {
      if (success) {
        this.onAuthenticated();
      } else {
        void this.showLanding();
      }
    });
  }

  /**
   * Token from a `/reset-password` link, or null when this is not one. The URL is cleared so a
   * reload (or a bookmark) does not re-open the form with a token that has already been used.
   */
  private readResetToken(params: URLSearchParams): string | null {
    if (window.location.pathname !== '/reset-password') return null;
    const token = params.get('token') ?? params.get('resetToken') ?? '';
    window.history.replaceState({}, '', '/');
    return token;
  }

  /** Show landing page with guest play, login, and register options */
  private async showLanding(): Promise<void> {
    // Auto-login resolved (no session) — clear the transient "Connecting..." label.
    this.connectingText?.destroy();
    this.connectingText = null;

    // Fetch open world status for guest button visibility
    let owStatus: OpenWorldStatus | null = null;
    try {
      const res = await fetch(`${API_URL}/admin/settings/open_world/status`);
      if (res.ok) {
        owStatus = await res.json();
      }
    } catch {
      // Ignore — landing page works without status
    }

    const showGuest = owStatus?.enabled && owStatus?.guestAccess;
    const playerCount = owStatus?.playerCount ?? 0;

    // Register only while registration is open: with it closed the button opened the login form.
    // The guest HUD's login/register bar reads the same flag from the registry.
    let registrationOpen = true;
    try {
      const res = await fetch(`${API_URL}/admin/settings/registration_enabled`);
      if (res.ok) registrationOpen = (await res.json()).enabled !== false;
    } catch {
      // Keep the button: the form itself falls back to login.
    }
    this.registry.set('registrationOpen', registrationOpen);

    // The background arena is drawn in the admin's default art style for visitors who never
    // picked one, so wait briefly for that default (fetched at boot) before starting it.
    if (showGuest) await artStyleManager.ready(800);

    // Render the live open-world arena behind the menu (auto-join a guest) when open world + guest
    // access are enabled. The DOM menu buttons stay overlaid on top of the game canvas.
    if (showGuest) {
      this.startBackgroundArena();
    }

    this.landingContainer = document.createElement('div');
    this.landingContainer.className = 'menu-landing';
    setHtml(
      this.landingContainer,
      `
      <div class="menu-landing-buttons">
        <div class="menu-landing-brand"><span>${t('auth:login.title')}</span>${t('auth:login.titleAccent')}</div>
        ${
          showGuest
            ? `<button class="btn btn-primary btn-lg" id="menu-guest-btn">
                ${t('ui:menu.playAsGuest')}
              </button>
              ${playerCount > 0 ? `<div class="menu-player-count">${t('ui:menu.onlinePlayers', { count: playerCount })}</div>` : ''}`
            : ''
        }
        <button class="btn btn-secondary" id="menu-login-btn">${t('ui:menu.login')}</button>
        ${registrationOpen ? `<button class="btn btn-ghost" id="menu-register-btn">${t('ui:menu.register')}</button>` : ''}
      </div>
    `,
    );

    const uiOverlay = document.getElementById('ui-overlay');
    if (uiOverlay) {
      uiOverlay.appendChild(this.landingContainer);
    }

    // Bind events
    const guestBtn = this.landingContainer.querySelector('#menu-guest-btn');
    if (guestBtn) {
      guestBtn.addEventListener('click', () => {
        this.onGuestPlay();
      });
    }

    this.landingContainer.querySelector('#menu-login-btn')!.addEventListener('click', () => {
      this.leaveBackgroundArena();
      this.hideLanding();
      this.showAuth();
    });

    this.landingContainer.querySelector('#menu-register-btn')?.addEventListener('click', () => {
      this.leaveBackgroundArena();
      this.hideLanding();
      this.showAuth('register');
    });

    // The background arena is live and interactive behind the landing — a visitor is playing
    // the moment they press a movement key. Dock the landing UI to the bottom on first game
    // input so the play area is clear while login/registration stays one click away.
    if (showGuest) {
      const playKeys = new Set([
        'KeyW',
        'KeyA',
        'KeyS',
        'KeyD',
        'ArrowUp',
        'ArrowDown',
        'ArrowLeft',
        'ArrowRight',
        'Space',
        'KeyE',
        'KeyQ',
      ]);
      this.playInputHandler = (e: KeyboardEvent) => {
        if (playKeys.has(e.code)) this.dockLanding();
      };
      window.addEventListener('keydown', this.playInputHandler);
      // 'on' (not 'once'): a press while the arena is dead is ignored by dockLanding's
      // liveness guard and must not consume the only gamepad trigger. Cleared by the
      // scene's gamepad plugin on shutdown.
      this.input.gamepad?.on('down', () => {
        this.dockLanding();
      });
    }
  }

  /** First game input on the landing: move the title + buttons out of the play area. */
  private dockLanding(): void {
    if (this.landingDocked || !this.landingContainer) return;
    // Only dock when there is a live arena to play in — after an AFK kick of the background
    // guest or a failed join, collapsing the menu over a dead canvas reads as a broken page.
    // The listener stays armed for the join-in-flight case.
    if (!this.bgArenaStarted || !this.scene.isActive('GameScene')) return;
    this.landingDocked = true;
    this.registry.remove('landingTitle');
    this.removePlayInputListener();
    this.landingContainer.classList.add('menu-landing--docked');
    // The canvas title/tagline hand off to the compact brand inside the docked bar.
    this.tweens.add({ targets: this.titleTexts, alpha: 0, duration: 300 });
  }

  private removePlayInputListener(): void {
    if (this.playInputHandler) {
      window.removeEventListener('keydown', this.playInputHandler);
      this.playInputHandler = null;
    }
  }

  private hideLanding(): void {
    this.removePlayInputListener();
    if (this.landingContainer) {
      this.landingContainer.remove();
      this.landingContainer = null;
    }
  }

  private onGuestPlay(): void {
    if (this.bgArenaStarted) {
      // The arena is already live + interactive behind the menu — just reveal it. Right after the
      // join ack its launch can still be queued (a slow frame): reveal once it has been created.
      // Falling through to the lobby flow joined the world a second time ("Already in open world").
      if (this.scene.isActive('GameScene')) this.revealArena();
      else
        this.scene.get('GameScene').events.once('create', () => {
          this.revealArena();
        });
      return;
    }
    if (this.bgJoinInFlight) {
      // Join still in flight — reveal as soon as the ack arrives.
      this.pendingReveal = true;
      return;
    }
    // No background arena (open world disabled, or join failed) — use the standard lobby flow.
    this.enterGuestViaLobby();
  }

  /** Connect as a guest and auto-join the open world to render the arena behind the landing menu. */
  private startBackgroundArena(): void {
    if (this.bgArenaStarted || this.bgJoinInFlight) return;
    this.socketClient.connectAsGuest();
    if (this.socketClient.isConnected()) {
      this.joinBackgroundWorld();
    } else {
      const socket = this.socketClient.getSocket();
      if (!socket) return;
      // Emit the join once the socket actually connects (connectAsGuest is async).
      this.bgConnectHandler = () => {
        this.joinBackgroundWorld();
      };
      socket.once('connect', this.bgConnectHandler);
    }
  }

  private joinBackgroundWorld(): void {
    if (this.bgArenaStarted || this.bgJoinInFlight) return;
    const socket = this.socketClient.getSocket();
    if (!socket) return;
    this.bgJoinInFlight = true;
    socket.emit('openworld:join', {}, (response: OpenWorldJoinResponse) => {
      this.bgJoinInFlight = false;
      if (response?.success && response.state) {
        if (response.isGuest && response.playerId && response.username) {
          this.authManager.setGuestIdentity(response.playerId, response.username);
        }
        this.registry.set('initialGameState', response.state);
        this.registry.set('openWorldMode', true);
        this.registry.set('openWorldPlayerId', response.playerId);
        // Seeds the HUD scoreboard on reveal (refreshed by GameScene's `openworld:info` cache)
        if (response.info) this.registry.set('openWorldInfo', response.info);
        // Mark this as a background arena so GameScene's AFK-kick handler returns to the landing
        // (instead of dropping into the lobby) if the idle guest is kicked while on the menu.
        this.registry.set('openWorldBackground', true);
        // Launch the arena as a live background and keep this menu (title) on top. The DOM landing
        // buttons in #ui-overlay already sit above the game canvas. HUD is launched later, on reveal.
        // The title covers the screen centre until the landing docks (see GameScene.updateCamera).
        this.registry.set('landingTitle', true);
        this.scene.launch('GameScene');
        this.scene.bringToTop('MenuScene');
        this.bgArenaStarted = true;
        // The arena can end under the menu (the idle guest is AFK-kicked). "Play as Guest" then
        // waited for a GameScene 'create' that never came; forget the arena so it rejoins via the
        // lobby instead. (audit F4)
        this.scene.get('GameScene').events.once('shutdown', () => {
          this.bgArenaStarted = false;
        });
        if (this.pendingReveal) this.revealArena();
      } else if (this.pendingReveal) {
        // Join failed but the user already asked to play — fall back to the lobby flow.
        this.pendingReveal = false;
        this.enterGuestViaLobby();
      }
    });
  }

  /** Reveal the already-running background arena: dock the menu UI, show the HUD, take control. */
  private revealArena(): void {
    if (this.revealed) return;
    this.revealed = true;
    this.registry.remove('landingTitle');
    // The guest is in the world now: leaving it must land in the lobby's Open World view, which
    // otherwise auto-joined straight back in (it joins once per page load unless this is set).
    this.registry.set('openWorldAutoJoined', true);
    // No longer a background arena — restore normal foreground AFK behavior (kick → lobby).
    this.registry.remove('openWorldBackground');
    // If the landing already docked, HUD's auth bar takes over in place — skip its fly-in.
    if (this.landingDocked) this.registry.set('authBarNoAnim', true);
    this.hideLanding();
    // HUDScene mounts the compact bottom auth bar for guests (see HUDScene.mountAuthBar).
    this.scene.launch('HUDScene');
    // Fade the canvas title/tagline out of the play area, then stop the scene.
    this.tweens.add({
      targets: this.titleTexts,
      alpha: 0,
      duration: 250,
      onComplete: () => this.scene.stop('MenuScene'),
    });
  }

  /** Fallback guest entry when no background arena is running (open world disabled / join failed). */
  private enterGuestViaLobby(): void {
    this.hideLanding();
    this.socketClient.connectAsGuest();
    this.registry.set('guestOpenWorld', true);
    this.scene.start('LobbyScene');
  }

  /** Tear down the background arena + guest session before showing the auth screen. */
  private leaveBackgroundArena(): void {
    if (this.bgArenaStarted) {
      this.scene.stop('GameScene');
      if (this.scene.isActive('HUDScene')) this.scene.stop('HUDScene');
    }
    if (this.bgConnectHandler) {
      this.socketClient.getSocket()?.off('connect', this.bgConnectHandler);
      this.bgConnectHandler = null;
    }
    this.bgArenaStarted = false;
    this.bgJoinInFlight = false;
    this.pendingReveal = false;
    this.registry.remove('openWorldBackground');
    this.registry.remove('landingTitle');
    // Drop the idle guest socket + identity; the server removes the guest player on disconnect.
    this.socketClient.disconnect();
    this.authManager.clearGuest();
  }

  private showAuth(initialMode: 'login' | 'register' | 'reset' = 'login', resetToken?: string): void {
    this.authUI = new AuthUI(this.authManager, this.notifications, () => {
      this.onAuthenticated();
    });
    this.authUI.show(initialMode, resetToken);
  }

  private onAuthenticated(): void {
    // A sign-in (also from the guest's HUD bar) auto-joins the world once as the account — also
    // after the email verification step, which returned before this was cleared. (audit F5)
    this.registry.remove('openWorldAutoJoined');
    const user = this.authManager.getUser();
    if (user && !user.emailVerified) {
      this.showVerification();
      return;
    }
    this.socketClient.connect();
    this.scene.start('LobbyScene');
  }

  private showVerification(): void {
    // Keep the instance so shutdown() can stop its refresh-token poll. (audit C7)
    this.verificationUI?.destroy();
    this.verificationUI = new VerificationUI(this.authManager, this.notifications, () => {
      // User verified — proceed to lobby
      this.verificationUI?.destroy();
      this.verificationUI = null;
      this.socketClient.connect();
      this.scene.start('LobbyScene');
    });
    this.verificationUI.show();
  }

  /**
   * Phaser does not auto-call shutdown — registered via `events.once('shutdown')` in create().
   * Cleans up the landing DOM + any pending connect listener. Does NOT disconnect the socket: when
   * we transition into the revealed arena, GameScene keeps using the same (guest) socket.
   */
  private shutdown(): void {
    this.registry.remove('landingTitle');
    this.hideLanding();
    this.authUI?.hide();
    this.verificationUI?.destroy();
    this.verificationUI = null;
    if (this.bgConnectHandler) {
      this.socketClient.getSocket()?.off('connect', this.bgConnectHandler);
      this.bgConnectHandler = null;
    }
  }
}
