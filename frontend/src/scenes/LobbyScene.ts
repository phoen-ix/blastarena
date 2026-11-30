import Phaser from 'phaser';
import { type AuthManager } from '../network/AuthManager';
import { type SocketClient } from '../network/SocketClient';
import { type NotificationUI } from '../ui/NotificationUI';
import { LobbyUI } from '../ui/LobbyUI';
import { RoomUI } from '../ui/RoomUI';
import { type GameState, type Room, type CoopStartData } from '@blast-arena/shared';
import { UIGamepadNavigator } from '../game/UIGamepadNavigator';
import { t } from '../i18n';
import { setHtml } from '../utils/html';
import { enterCoopLevel } from './coopStart';
import { themeManager } from '../themes/ThemeManager';
import { artStyleManager } from '../art/ArtStyleManager';
import type { AdminReturn } from '../ui/admin/adminReturn';

export class LobbyScene extends Phaser.Scene {
  private authManager!: AuthManager;
  private authUnsubscribe: (() => void) | null = null;
  private socketClient!: SocketClient;
  private notifications!: NotificationUI;
  private lobbyUI!: LobbyUI;
  private roomUI: RoomUI | null = null;
  private gameStartHandler: ((state: GameState) => void) | null = null;
  private adminToastHandler: ((data: { message: string }) => void) | null = null;
  private adminBannerHandler: ((data: { message: string | null }) => void) | null = null;
  private adminKickedHandler: ((data: { reason: string }) => void) | null = null;
  private serverErrorHandler: ((data: { message: string; code?: string }) => void) | null = null;
  private partyJoinRoomHandler: ((data: { roomCode: string }) => void) | null = null;
  private campaignCoopStartHandler: ((data: CoopStartData) => void) | null = null;
  private reconnectHandler: (() => void) | null = null;
  private settingsChangedHandler: ((data: { key: string; value?: unknown }) => void) | null = null;

  constructor() {
    super({ key: 'LobbyScene' });
  }

  create(): void {
    this.authManager = this.registry.get('authManager');
    this.socketClient = this.registry.get('socketClient');
    this.notifications = this.registry.get('notifications');

    // Register early game:start listener for reconnection after browser refresh.
    // If the server detects we were in an active game, it emits game:start on connect.
    // This is replaced by onJoinRoom()'s handler during normal flow.
    if (!this.gameStartHandler) {
      this.gameStartHandler = (state) => {
        if (!this.isOwnMatch(state)) return;
        if (this.gameStartHandler) {
          this.socketClient.off('game:start', this.gameStartHandler);
          this.gameStartHandler = null;
        }
        this.lobbyUI?.hide();
        this.roomUI?.hide();
        const uiOverlay = document.getElementById('ui-overlay');
        if (uiOverlay) {
          while (uiOverlay.firstChild) {
            uiOverlay.removeChild(uiOverlay.firstChild);
          }
        }
        this.registry.set('initialGameState', state);
        this.scene.start('GameScene');
        this.scene.launch('HUDScene');
      };
      this.socketClient.on('game:start', this.gameStartHandler);
    }

    // Reset gamepad UI navigator for clean state
    const gpNav = UIGamepadNavigator.getInstance();
    gpNav.clearAll();
    gpNav.setActive(true);

    // Clear any leftover DOM overlays (countdown, HUD, etc.)
    const uiOverlay = document.getElementById('ui-overlay');
    if (uiOverlay) {
      while (uiOverlay.firstChild) {
        uiOverlay.removeChild(uiOverlay.firstChild);
      }
    }

    // Listen for auth changes. Keep the unsubscribe handle: the callback lives on the shared
    // AuthManager, so without cleanup a stopped LobbyScene would still react to clearGuest()
    // (e.g. from HUDScene.leaveForAuth) and queue a competing MenuScene start.
    this.authUnsubscribe = this.authManager.onChange((user) => {
      if (!user) {
        this.lobbyUI?.hide();
        this.roomUI?.hide();
        this.scene.start('MenuScene');
      }
    });

    // Check if entering as guest for open world
    const guestOpenWorld = this.registry.get('guestOpenWorld') as boolean | undefined;
    this.registry.remove('guestOpenWorld');

    // Check if returning from "Play Again" with a room already set
    const currentRoom = this.registry.get('currentRoom') as Room | undefined;
    const openCampaign = this.registry.get('openCampaign');
    this.registry.remove('openCampaign');
    const openMaps = this.registry.get('openMaps');
    this.registry.remove('openMaps');
    const returnToAdmin = this.registry.get('returnToAdmin') as AdminReturn | undefined;
    this.registry.remove('returnToAdmin');
    if (currentRoom && currentRoom.status === 'waiting') {
      this.onJoinRoom(currentRoom);
      this.registry.remove('currentRoom');
    } else if (openCampaign) {
      this.registry.remove('currentRoom');
      this.showLobby('campaign');
    } else if (openMaps) {
      this.registry.remove('currentRoom');
      this.showLobby('maps');
    } else if (returnToAdmin) {
      this.registry.remove('currentRoom');
      this.showLobby('admin', { initialTab: returnToAdmin.tab, initialView: returnToAdmin.view });
    } else if (guestOpenWorld) {
      this.registry.remove('currentRoom');
      this.showLobby('openWorld');
    } else {
      this.registry.remove('currentRoom');
      this.showLobby('openWorld');
    }

    this.events.once('shutdown', this.shutdown, this);

    // Admin socket listeners
    this.adminToastHandler = (data) => {
      this.notifications.info(data.message);
    };
    this.socketClient.on('admin:toast', this.adminToastHandler);

    this.adminBannerHandler = (data) => {
      const area = document.getElementById('lobby-banner-area');
      if (area) {
        if (data.message) {
          setHtml(area, '');
          const banner = document.createElement('div');
          banner.className = 'admin-banner';
          const span = document.createElement('span');
          span.textContent = data.message;
          const closeBtn = document.createElement('button');
          closeBtn.className = 'banner-close';
          closeBtn.textContent = '\u00d7';
          closeBtn.addEventListener('click', () => {
            banner.remove();
          });
          banner.appendChild(span);
          banner.appendChild(closeBtn);
          area.appendChild(banner);
        } else {
          setHtml(area, '');
        }
      }
    };
    this.socketClient.on('admin:banner', this.adminBannerHandler);

    this.adminKickedHandler = (data) => {
      this.notifications.error(data.reason || t('ui:rooms.kicked'));
      this.registry.remove('currentRoom');
      this.roomUI?.hide();
      this.roomUI = null;
      this.showLobby();
    };
    this.socketClient.on('admin:kicked', this.adminKickedHandler);

    // Lobby actions without an ack (room:start, room:setTeam, room:ready…) report failures with
    // a socket `error` event, which nothing listened for: a failed start just did nothing.
    // (audit K8)
    this.serverErrorHandler = (data) => {
      this.notifications.error(data.message);
    };
    this.socketClient.on('error', this.serverErrorHandler);

    // Party join room listener (party leader joined a room, follow them)
    this.partyJoinRoomHandler = (data) => {
      if (data.roomCode) {
        this.socketClient.emit('room:join', { code: data.roomCode }, (response) => {
          if (response.success && response.room) {
            this.notifications.info(t('ui:party.followingLeader'));
            this.onJoinRoom(response.room);
          }
        });
      }
    };
    this.socketClient.on('party:joinRoom', this.partyJoinRoomHandler);

    // Campaign co-op start listener (partner auto-joins when leader starts co-op)
    this.campaignCoopStartHandler = (data) => {
      this.socketClient.off('campaign:coopStart', this.campaignCoopStartHandler!);
      this.campaignCoopStartHandler = null;

      // Clear all DOM overlays
      const uiOverlay = document.getElementById('ui-overlay');
      if (uiOverlay) {
        while (uiOverlay.firstChild) {
          uiOverlay.removeChild(uiOverlay.firstChild);
        }
      }

      this.lobbyUI?.hide();
      this.roomUI?.hide();
      enterCoopLevel(this, data);
    };
    this.socketClient.on('campaign:coopStart', this.campaignCoopStartHandler);

    // The server keeps no socket rooms across a reconnect, and it takes a disconnected player
    // out of a waiting room. Without this the room view stayed up for a room we had left, and
    // the lobby stopped receiving room-list updates.
    this.reconnectHandler = () => {
      if (this.roomUI) {
        this.notifications.error(t('ui:connection.sessionLost'));
        this.registry.remove('currentRoom');
        this.showLobby();
      } else {
        this.socketClient.emit('lobby:subscribe');
      }
    };
    this.socketClient.onReconnect(this.reconnectHandler);

    // An admin changing the default theme is broadcast to everyone, but nothing applied it until
    // the next page load. It changes the look only for users who never picked a theme.
    this.settingsChangedHandler = (data) => {
      if (data.key === 'default_theme' && typeof data.value === 'string') {
        themeManager.handleAdminSettingChanged(data.key, data.value);
      } else if (data.key === 'default_art_style') {
        artStyleManager.handleAdminSettingChanged(data.key, data.value);
      }
    };
    this.socketClient.on('admin:settingsChanged', this.settingsChangedHandler);

    // Background
    const width = this.cameras.main.width;
    const height = this.cameras.main.height;
    this.add.rectangle(width / 2, height / 2, width, height, 0x1a1a2e);
  }

  /**
   * `game:start` goes to everyone in the socket room, which includes staff spectating it from the
   * admin panel — only a match this user plays in may take over the lobby.
   */
  private isOwnMatch(state: GameState): boolean {
    const userId = this.authManager.getUser()?.id;
    return userId !== undefined && state.players.some((p) => p.id === userId);
  }

  private showLobby(initialView?: string, viewOptions?: Record<string, unknown>): void {
    this.roomUI?.hide();
    this.roomUI = null;

    // Every showLobby() builds a new LobbyUI; make sure the previous one has released its
    // panels' socket handlers before it is dropped (hide() is idempotent). (audit C1)
    this.lobbyUI?.hide();
    this.lobbyUI = new LobbyUI(this.socketClient, this.authManager, this.notifications, (room: Room) => {
      this.onJoinRoom(room);
    });
    this.lobbyUI.show(initialView, viewOptions);
  }

  private onJoinRoom(room: Room): void {
    this.lobbyUI?.hide();
    // Following the party leader can land here while a room view is already up; a second one
    // stacked on top and the first kept its socket listeners.
    this.roomUI?.hide();
    this.roomUI = null;

    // Store room data
    this.registry.set('currentRoom', room);

    // Show room waiting UI
    // Leaving drops the stored room: it used to stay in the registry, so the next return to the
    // lobby (after a campaign level, an admin replay, a re-login) reopened the room we had left.
    // (audit F3)
    this.roomUI = new RoomUI(this.socketClient, this.authManager, this.notifications, room, () => {
      this.registry.remove('currentRoom');
      this.showLobby();
    });
    this.roomUI.show();

    // Remove previous game:start listener if any
    if (this.gameStartHandler) {
      this.socketClient.off('game:start', this.gameStartHandler);
    }

    // Listen for game start (one-shot: removes itself after firing)
    this.gameStartHandler = (state) => {
      if (!this.isOwnMatch(state)) return;
      // Remove this listener immediately so it doesn't leak to next game
      if (this.gameStartHandler) {
        this.socketClient.off('game:start', this.gameStartHandler);
        this.gameStartHandler = null;
      }

      this.roomUI?.hide();

      // Clear any leftover DOM overlays from lobby/room UI
      const uiOverlay = document.getElementById('ui-overlay');
      if (uiOverlay) {
        while (uiOverlay.firstChild) {
          uiOverlay.removeChild(uiOverlay.firstChild);
        }
      }

      this.registry.set('initialGameState', state);
      this.scene.start('GameScene');
      this.scene.launch('HUDScene');
    };
    this.socketClient.on('game:start', this.gameStartHandler);
  }

  shutdown(): void {
    this.authUnsubscribe?.();
    this.authUnsubscribe = null;
    // Clean up socket listener to prevent leaks across scene transitions
    if (this.gameStartHandler) {
      this.socketClient.off('game:start', this.gameStartHandler);
      this.gameStartHandler = null;
    }
    if (this.adminToastHandler) {
      this.socketClient.off('admin:toast', this.adminToastHandler);
      this.adminToastHandler = null;
    }
    if (this.adminBannerHandler) {
      this.socketClient.off('admin:banner', this.adminBannerHandler);
      this.adminBannerHandler = null;
    }
    if (this.adminKickedHandler) {
      this.socketClient.off('admin:kicked', this.adminKickedHandler);
      this.adminKickedHandler = null;
    }
    if (this.serverErrorHandler) {
      this.socketClient.off('error', this.serverErrorHandler);
      this.serverErrorHandler = null;
    }
    if (this.partyJoinRoomHandler) {
      this.socketClient.off('party:joinRoom', this.partyJoinRoomHandler);
      this.partyJoinRoomHandler = null;
    }
    if (this.campaignCoopStartHandler) {
      this.socketClient.off('campaign:coopStart', this.campaignCoopStartHandler);
      this.campaignCoopStartHandler = null;
    }
    if (this.reconnectHandler) {
      this.socketClient.offReconnect(this.reconnectHandler);
      this.reconnectHandler = null;
    }
    if (this.settingsChangedHandler) {
      this.socketClient.off('admin:settingsChanged', this.settingsChangedHandler);
      this.settingsChangedHandler = null;
    }
    this.lobbyUI?.hide(); // destroys the PartyBar/LobbyChatPanel pair as well (audit C1)
    this.roomUI?.hide();
  }
}
