import { type SocketClient } from '../network/SocketClient';
import { type AuthManager } from '../network/AuthManager';
import { type NotificationUI } from './NotificationUI';
import { PartyBar } from './PartyBar';
import { LobbyChatPanel } from './LobbyChatPanel';
import { type FriendRequest, type RoomListItem, type Room } from '@blast-arena/shared';
import { escapeHtml, setHtml } from '../utils/html';
import { UIGamepadNavigator } from '../game/UIGamepadNavigator';
import { type ILobbyView, type ViewDeps } from './views/types';
import { RoomsView } from './views/RoomsView';
import { ApiClient } from '../network/ApiClient';
import { t, i18n } from '../i18n';

const SIDEBAR_COLLAPSED_KEY = 'blast-arena-sidebar-collapsed';
/** Per account: the newest incoming friend request seen on the Friends view (its createdAt). */
const FRIEND_REQUESTS_SEEN_KEY = 'blast-arena-friend-requests-seen';
/** Phones get the sidebar as a drawer over the content (styles.css), closed by default. */
const isPhone = () => !!window.matchMedia?.('(max-width: 640px)')?.matches;

export class LobbyUI {
  private container: HTMLElement;
  private socketClient: SocketClient;
  private authManager: AuthManager;
  private notifications: NotificationUI;
  private onJoinRoom: (room: Room) => void;
  private roomListHandler: ((rooms: RoomListItem[]) => void) | null = null;
  private lobbyChatToggleHandler: (() => void) | null = null;
  private languageChangedHandler: (() => void) | null = null;
  private authUnsub: (() => void) | null = null;
  private partyBar!: PartyBar;
  private lobbyChatPanel!: LobbyChatPanel;
  private panelsDestroyed = false;
  private sidebarCollapsed = false;
  private activeView: ILobbyView | null = null;
  private activeViewId = 'rooms';
  /** The options the active view was opened with (whose profile, which DM thread). */
  private activeViewOptions: Record<string, unknown> | undefined;
  private roomsView: RoomsView | null = null;
  private initialView: string | null = null;
  private initialViewOptions: Record<string, unknown> | null = null;
  // Bumped by every navigateTo(). A navigation still awaiting createView()/render() when a newer
  // one starts must not install its view: it used to orphan the first view (listeners, timers)
  // and let two views write into the shared .main-body.
  private navSeq = 0;
  // Set once this lobby has handed the user to a room; later join answers (a double click, a
  // second invite accepted) must not build another RoomUI on top.
  private enteredRoom = false;
  private joinPending = false;
  /** Pending incoming friend requests as the server last listed them. */
  private incomingRequests: FriendRequest[] = [];
  // Announced on every lobby view, as party and room invites are (it used to be the Friends view
  // only); a match has no lobby, so what came in meanwhile is counted on the way back.
  private friendRequestHandler = (request: FriendRequest) => {
    this.notifications.info(
      t('ui:friends.friendRequestReceived', { username: request.fromUsername }),
    );
    this.loadFriendRequests();
  };

  constructor(
    socketClient: SocketClient,
    authManager: AuthManager,
    notifications: NotificationUI,
    onJoinRoom: (room: Room) => void,
  ) {
    this.socketClient = socketClient;
    this.authManager = authManager;
    this.notifications = notifications;
    this.onJoinRoom = onJoinRoom;
    this.container = document.createElement('div');
    this.container.className = 'app-layout';
    this.sidebarCollapsed = isPhone() || localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === 'true';
    this.createPanels();
  }

  /**
   * PartyBar and LobbyChatPanel register their socket handlers in their constructors, so they
   * exist for exactly as long as this LobbyUI is shown: created here, destroyed in hide().
   */
  private createPanels(): void {
    const user = this.authManager.getUser();
    const userId = user?.id ?? 0;
    const userRole = user?.role ?? 'user';
    this.lobbyChatPanel = new LobbyChatPanel(this.socketClient, userRole);
    this.partyBar = new PartyBar(this.socketClient, this.notifications, userId, userRole);
    this.partyBar.setJoinRoomCallback((roomCode) => this.joinRoom(roomCode));
    this.panelsDestroyed = false;
  }

  show(initialView?: string, viewOptions?: Record<string, unknown>): void {
    this.initialView = initialView || null;
    this.initialViewOptions = viewOptions || null;
    this.enteredRoom = false;
    this.joinPending = false;
    if (this.panelsDestroyed) this.createPanels();

    const uiOverlay = document.getElementById('ui-overlay');
    if (uiOverlay && !uiOverlay.contains(this.container)) {
      uiOverlay.appendChild(this.container);
    }
    this.render();

    // Set up room list listener (stays active across view changes)
    this.roomListHandler = (rooms: RoomListItem[]) => {
      if (this.roomsView) {
        this.roomsView.updateRooms(rooms);
      }
    };
    this.socketClient.on('room:list', this.roomListHandler);
    // Opt into the lobby broadcast room. Subscription is per-LobbyUI mount, not per-view: the
    // listener deliberately stays active while the user moves between friends/party/etc inside
    // the lobby shell, and they still want live room counts there. (audit LOBBY-BROADCAST-1)
    this.socketClient.emit('lobby:subscribe');

    if (!this.authManager.isGuest) {
      this.socketClient.on('friend:requestReceived', this.friendRequestHandler);
      this.loadFriendRequests();
    }

    // Listen for lobby chat user-setting toggle
    this.lobbyChatToggleHandler = () => { this.lobbyChatPanel.refreshVisibility(); };
    window.addEventListener('lobbychat-toggle', this.lobbyChatToggleHandler);

    // Re-render on language change — with the same view options: without them another player's
    // profile reopened as your own and an open DM thread was lost. (audit P4)
    this.languageChangedHandler = () => {
      this.render();
      void this.navigateTo(this.activeViewId, this.activeViewOptions);
    };
    window.addEventListener('language-changed', this.languageChangedHandler);

    // A rename in Settings shows in the sidebar footer at once (it kept the old name until reload)
    this.authUnsub?.();
    this.authUnsub = this.authManager.onChange((user) => {
      if (!user) return;
      const name = this.container.querySelector('.sidebar-user-name');
      const avatar = this.container.querySelector('.sidebar-user-avatar');
      if (name) name.textContent = user.username;
      if (avatar) avatar.textContent = user.username.charAt(0).toUpperCase();
    });

    // Navigate to initial view
    void this.navigateTo(this.initialView || 'rooms', this.initialViewOptions || undefined);
  }

  hide(): void {
    this.navSeq++; // a navigation still in flight must not install its view into a hidden lobby
    this.activeView?.destroy();
    this.activeView = null;
    this.roomsView = null;
    if (this.roomListHandler) {
      this.socketClient.off('room:list', this.roomListHandler);
      this.roomListHandler = null;
      this.socketClient.emit('lobby:unsubscribe');
    }
    this.socketClient.off('friend:requestReceived', this.friendRequestHandler);
    if (this.lobbyChatToggleHandler) {
      window.removeEventListener('lobbychat-toggle', this.lobbyChatToggleHandler);
      this.lobbyChatToggleHandler = null;
    }
    if (this.languageChangedHandler) {
      window.removeEventListener('language-changed', this.languageChangedHandler);
      this.languageChangedHandler = null;
    }
    this.authUnsub?.();
    this.authUnsub = null;
    UIGamepadNavigator.getInstance().popContext('lobby');
    this.container.remove();
    // The panels' socket handlers (6 on PartyBar plus its reconnect hook, 2 on LobbyChatPanel)
    // must go with the UI.
    // LobbyScene builds a fresh LobbyUI on every return from a room, and only scene shutdown
    // used to destroy the panels — so N room round-trips left N sets of live handlers: N invite
    // toasts per invite, N chat renders per message. (audit C1)
    this.destroyPanels();
  }

  /** Idempotent: hide() may run more than once on the same instance (view callback + scene). */
  destroyPanels(): void {
    if (this.panelsDestroyed) return;
    this.panelsDestroyed = true;
    this.partyBar.destroy();
    this.lobbyChatPanel.destroy();
  }

  private async navigateTo(viewId: string, options?: Record<string, unknown>): Promise<void> {
    this.activeViewOptions = options;
    const seq = ++this.navSeq;

    // Destroy current view
    if (this.activeView) {
      this.activeView.destroy();
      this.activeView = null;
    }

    this.activeViewId = viewId;

    // On a phone the open drawer covers the view just picked
    if (isPhone() && !this.sidebarCollapsed) this.setSidebarCollapsed(true);

    // Update sidebar active state
    this.container.querySelectorAll('.sidebar-nav-item').forEach((item) => {
      item.classList.toggle('active', item.id === `nav-${viewId}`);
    });
    if (viewId === 'friends') this.showFriendRequestCount();

    // Create view
    const view = await this.createView(viewId, options);
    if (seq !== this.navSeq) {
      // Superseded while the view's chunk was loading. Views subscribe in their constructors,
      // so release it even though it never rendered.
      view.destroy();
      return;
    }
    this.activeView = view;

    // Update main header actions
    const headerActions = this.container.querySelector('.main-header-actions') as HTMLElement;
    if (headerActions) {
      setHtml(headerActions, view.getHeaderActions?.() ?? '');
      this.bindHeaderActions(viewId);
    }

    // Views with their own sub-header hide .main-header; others show it
    const viewsWithOwnHeader = ['admin', 'settings', 'help', 'friends', 'openWorld'];
    const mainHeader = this.container.querySelector('.main-header') as HTMLElement;
    if (mainHeader) {
      mainHeader.style.display = viewsWithOwnHeader.includes(viewId) ? 'none' : '';
    }

    // Clear and render main body. Each view renders into a fresh root of its own, so what it
    // binds on its container, and whatever a render still in flight writes after the user has
    // moved on, go with it instead of landing in the next view.
    const mainBody = this.container.querySelector('.main-body') as HTMLElement;
    if (mainBody) {
      const root = document.createElement('div');
      root.className = 'view-root';
      mainBody.replaceChildren(root);
      await view.render(root);
    }
    // A newer navigation destroyed this view while it rendered and owns the gamepad context now.
    if (seq !== this.navSeq) return;

    // Update gamepad context
    this.updateGamepadContext();
  }

  /** Hand the user over to a room, exactly once per shown lobby. */
  private enterRoom(room: Room): void {
    if (this.enteredRoom) return;
    this.enteredRoom = true;
    this.hide();
    this.onJoinRoom(room);
  }

  private async createView(viewId: string, options?: Record<string, unknown>): Promise<ILobbyView> {
    const deps: ViewDeps = {
      socketClient: this.socketClient,
      authManager: this.authManager,
      notifications: this.notifications,
    };

    switch (viewId) {
      case 'openWorld': {
        const { OpenWorldView } = await import('./views/OpenWorldView');
        return new OpenWorldView(deps);
      }
      case 'rooms': {
        const view = new RoomsView(deps, (room) => { this.enterRoom(room); });
        this.roomsView = view;
        return view;
      }
      case 'admin': {
        const { AdminView } = await import('./views/AdminView');
        return new AdminView(deps, options);
      }
      case 'settings': {
        const { SettingsView } = await import('./views/SettingsView');
        return new SettingsView(deps);
      }
      case 'help': {
        // The help namespace (~11 KB per language) is only needed here. (audit I18N-LOAD-1)
        const [{ HelpView }] = await Promise.all([
          import('./views/HelpView'),
          i18n.loadNamespaces('help'),
        ]);
        return new HelpView(deps);
      }
      case 'leaderboard': {
        const { LeaderboardView } = await import('./views/LeaderboardView');
        return new LeaderboardView(deps, (userId) => this.navigateTo('profile', { userId }));
      }
      case 'campaign': {
        const { CampaignView } = await import('./views/CampaignView');
        return new CampaignView(deps, this.partyBar);
      }
      case 'friends': {
        const { FriendsView } = await import('./views/FriendsView');
        return new FriendsView(
          deps,
          (userId: number, username: string) => {
            void this.navigateTo('messages', { userId, username });
          },
          (room) => { this.enterRoom(room); },
        );
      }
      case 'messages': {
        const { MessagesView } = await import('./views/MessagesView');
        return new MessagesView(deps, options);
      }
      case 'party': {
        const { PartyView } = await import('./views/PartyView');
        return new PartyView(deps, this.partyBar);
      }
      case 'maps': {
        const { MapsView } = await import('./views/MapsView');
        return new MapsView(deps);
      }
      case 'challenge': {
        const { ChallengeView } = await import('./views/ChallengeView');
        return new ChallengeView(deps, (room) => { this.enterRoom(room); });
      }
      case 'create-room': {
        const { CreateRoomView } = await import('./views/CreateRoomView');
        return new CreateRoomView(
          deps,
          (room) => { this.enterRoom(room); },
          () => this.navigateTo('rooms'),
        );
      }
      case 'matchHistory': {
        const { MatchHistoryView } = await import('./views/MatchHistoryView');
        return new MatchHistoryView(deps);
      }
      case 'profile': {
        const { ProfileView } = await import('./views/ProfileView');
        return new ProfileView(deps, options);
      }
      default:
        return new RoomsView(deps, (room) => { this.enterRoom(room); });
    }
  }

  private bindHeaderActions(viewId: string): void {
    if (viewId === 'rooms') {
      const createBtn = this.container.querySelector('#create-room-btn');
      if (createBtn) {
        createBtn.addEventListener('click', () => this.navigateTo('create-room'));
      }
    }
    if (viewId === 'maps') {
      const createMapBtn = this.container.querySelector('#create-map-btn');
      if (createMapBtn) {
        createMapBtn.addEventListener('click', async () => {
          // Imported lazily on purpose: main.ts boots the game when evaluated, which a static
          // import would do in every test that imports LobbyUI.
          const game = (await import('../main')).game;
          game.registry.set('editorMode', 'custom_map');
          game.registry.set('customMapId', null);
          const { ensureLevelEditorScene } = await import('../scenes/levelEditorLoader');
          await ensureLevelEditorScene(game); // lazy editor chunk (audit F9)
          const lobbyScene = game.scene.getScene('LobbyScene');
          if (lobbyScene) lobbyScene.scene.start('LevelEditorScene');
        });
      }
    }
  }

  private render(): void {
    const user = this.authManager.getUser();
    const isGuest = this.authManager.isGuest;
    const isStaff = user?.role === 'admin' || user?.role === 'moderator';
    const username = escapeHtml(user?.username ?? '');
    const initial = (user?.username ?? 'U')[0].toUpperCase();
    const collapsedClass = this.sidebarCollapsed ? ' collapsed' : '';

    // Guest users see a limited sidebar
    const authOnlyNav = isGuest
      ? ''
      : `
          <button class="sidebar-nav-item" id="nav-campaign">
            <span class="nav-icon">&#9876;</span>
            <span class="nav-label">${t('ui:sidebar.campaign')}</span>
          </button>
          <button class="sidebar-nav-item" id="nav-maps">
            <span class="nav-icon">&#9638;</span>
            <span class="nav-label">${t('ui:sidebar.myMaps')}</span>
          </button>
          <button class="sidebar-nav-item" id="nav-challenge">
            <span class="nav-icon">&#9813;</span>
            <span class="nav-label">${t('ui:sidebar.challenge')}</span>
          </button>`;

    const socialNav = isGuest
      ? ''
      : `
          <div class="sidebar-section-label">${t('ui:sidebar.social')}</div>
          <button class="sidebar-nav-item" id="nav-friends">
            <span class="nav-icon">&#9829;</span>
            <span class="nav-label">${t('ui:sidebar.friends')}</span>
            <span class="nav-badge" hidden></span>
          </button>
          <button class="sidebar-nav-item" id="nav-messages">
            <span class="nav-icon">&#9993;</span>
            <span class="nav-label">${t('ui:sidebar.messages')}</span>
          </button>
          <button class="sidebar-nav-item" id="nav-party">
            <span class="nav-icon">&#9733;</span>
            <span class="nav-label">${t('ui:sidebar.party')}</span>
          </button>`;

    const progressNav = isGuest
      ? ''
      : `
          <div class="sidebar-section-label">${t('ui:sidebar.progress')}</div>
          <button class="sidebar-nav-item" id="nav-leaderboard">
            <span class="nav-icon">&#9818;</span>
            <span class="nav-label">${t('ui:sidebar.leaderboard')}</span>
          </button>
          <button class="sidebar-nav-item" id="nav-matchHistory">
            <span class="nav-icon">&#9776;</span>
            <span class="nav-label">${t('ui:sidebar.matchHistory')}</span>
          </button>`;

    const footerHtml = isGuest
      ? `
        <div class="sidebar-footer">
          <div class="sidebar-user">
            <div class="sidebar-user-avatar">${initial}</div>
            <div class="sidebar-user-info">
              <div class="sidebar-user-name">${username}</div>
            </div>
          </div>
          <button class="sidebar-nav-item" id="nav-logout">
            <span class="nav-icon">&#10132;</span>
            <span class="nav-label">${t('ui:menu.login')}</span>
          </button>
        </div>`
      : `
        <div class="sidebar-footer">
          <div class="sidebar-user" id="sidebar-user-profile" style="cursor:pointer;" title="${t('ui:sidebar.viewProfile')}">
            <div class="sidebar-user-avatar">${initial}</div>
            <div class="sidebar-user-info">
              <div class="sidebar-user-name">${username}</div>
              <div class="sidebar-user-rank">
                <span id="sidebar-level"></span>
                <span id="sidebar-rank"></span>
              </div>
            </div>
          </div>
          <button class="sidebar-nav-item" id="nav-logout">
            <span class="nav-icon">&#10132;</span>
            <span class="nav-label">${t('ui:sidebar.logout')}</span>
          </button>
        </div>`;

    setHtml(
      this.container,
      `
      <nav class="sidebar${collapsedClass}">
        <div class="sidebar-brand">
          <h1 class="sidebar-brand-full"><span>BLAST</span>ARENA</h1>
          <div class="sidebar-brand-icon"><span>B</span>A</div>
        </div>

        <div class="sidebar-nav">
          <div class="sidebar-section-label">${t('ui:sidebar.play')}</div>
          <button class="sidebar-nav-item active" id="nav-openWorld">
            <span class="nav-icon">&#9672;</span>
            <span class="nav-label">${t('ui:sidebar.openWorld')}</span>
          </button>
          <button class="sidebar-nav-item" id="nav-rooms">
            <span class="nav-icon">&#9776;</span>
            <span class="nav-label">${t('ui:sidebar.rooms')}</span>
          </button>
          ${authOnlyNav}
          ${socialNav}
          ${progressNav}

          <div class="sidebar-divider"></div>

          <button class="sidebar-nav-item" id="nav-settings">
            <span class="nav-icon">&#9881;</span>
            <span class="nav-label">${t('ui:sidebar.settings')}</span>
          </button>
          <button class="sidebar-nav-item" id="nav-help">
            <span class="nav-icon">?</span>
            <span class="nav-label">${t('ui:sidebar.help')}</span>
          </button>
          ${
            isStaff
              ? `
          <button class="sidebar-nav-item" id="nav-admin">
            <span class="nav-icon">&#9888;</span>
            <span class="nav-label">${t('ui:sidebar.admin')}</span>
          </button>
          `
              : ''
          }
        </div>

        ${footerHtml}
      </nav>
      <button class="sidebar-ear" id="sidebar-toggle" title="${this.sidebarCollapsed ? t('ui:sidebar.expand') : t('ui:sidebar.collapse')}">
        <span class="sidebar-ear-icon">${this.sidebarCollapsed ? '&#9654;' : '&#9664;'}</span>
      </button>

      <div class="main-content">
        <div class="main-header">
          <div class="main-header-actions"></div>
        </div>
        <div id="lobby-banner-area"></div>
        <div class="main-body"></div>
      </div>
    `,
    );

    this.bindEvents();

    // setHtml above replaced the whole shell, persistent panels included; a language change
    // re-renders it, and the party bar and lobby chat used to vanish until the next room trip.
    const mainContent = this.container.querySelector('.main-content') as HTMLElement | null;
    if (mainContent) this.partyBar.mount(mainContent);
    this.lobbyChatPanel.mount(this.container);

    // Sidebar rank/level badges (their elements were just rebuilt too)
    this.loadSidebarBadges();
    this.showFriendRequestCount();
    // The admin banner sits above every view (it used to show only above the room list, and the
    // lobby opens on Open World); admin:banner updates it live (LobbyScene).
    void this.loadBanner();
  }

  private async loadBanner(): Promise<void> {
    try {
      const banner = await ApiClient.get<{ message: string } | null>('/admin/announcements/banner');
      const area = this.container.querySelector('#lobby-banner-area');
      if (area && banner?.message) {
        setHtml(
          area,
          `<div class="admin-banner"><span>${escapeHtml(banner.message)}</span><button class="banner-close">&times;</button></div>`,
        );
        area.querySelector('.banner-close')?.addEventListener('click', () => { setHtml(area, ''); });
      }
    } catch {
      // No banner
    }
  }

  private bindEvents(): void {
    const isGuest = this.authManager.isGuest;

    // Navigation items — always present
    this.container
      .querySelector('#nav-openWorld')!
      .addEventListener('click', () => this.navigateTo('openWorld'));
    this.container
      .querySelector('#nav-rooms')!
      .addEventListener('click', () => this.navigateTo('rooms'));
    this.container
      .querySelector('#nav-settings')!
      .addEventListener('click', () => this.navigateTo('settings'));
    this.container
      .querySelector('#nav-help')!
      .addEventListener('click', () => this.navigateTo('help'));

    // Auth-only nav items
    if (!isGuest) {
      this.container
        .querySelector('#nav-campaign')
        ?.addEventListener('click', () => this.navigateTo('campaign'));
      this.container
        .querySelector('#nav-maps')
        ?.addEventListener('click', () => this.navigateTo('maps'));
      this.container
        .querySelector('#nav-challenge')
        ?.addEventListener('click', () => this.navigateTo('challenge'));
      this.container
        .querySelector('#nav-friends')
        ?.addEventListener('click', () => this.navigateTo('friends'));
      this.container
        .querySelector('#nav-messages')
        ?.addEventListener('click', () => this.navigateTo('messages'));
      this.container
        .querySelector('#nav-leaderboard')
        ?.addEventListener('click', () => this.navigateTo('leaderboard'));
      this.container
        .querySelector('#nav-matchHistory')
        ?.addEventListener('click', () => this.navigateTo('matchHistory'));
      this.container
        .querySelector('#nav-party')
        ?.addEventListener('click', () => this.navigateTo('party'));

      const profileEl = this.container.querySelector('#sidebar-user-profile');
      if (profileEl) {
        profileEl.addEventListener('click', () => {
          const user = this.authManager.getUser();
          if (user) void this.navigateTo('profile', { userId: user.id });
        });
      }
    }

    const adminBtn = this.container.querySelector('#nav-admin');
    if (adminBtn) {
      adminBtn.addEventListener('click', () => this.navigateTo('admin'));
    }

    this.container.querySelector('#nav-logout')!.addEventListener('click', () => {
      if (isGuest) {
        this.socketClient.disconnect();
        this.authManager.clearGuest();
      } else {
        void this.authManager.logout();
      }
      this.hide();
    });

    // Sidebar collapse toggle (ear)
    this.container.querySelector('#sidebar-toggle')!.addEventListener('click', () => {
      this.setSidebarCollapsed(!this.sidebarCollapsed);
      // The phone drawer's state is not a preference
      if (!isPhone()) localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(this.sidebarCollapsed));
    });
  }

  private setSidebarCollapsed(collapsed: boolean): void {
    this.sidebarCollapsed = collapsed;
    this.container.querySelector('.sidebar')?.classList.toggle('collapsed', collapsed);
    const ear = this.container.querySelector<HTMLElement>('#sidebar-toggle');
    if (!ear) return;
    setHtml(ear.querySelector('.sidebar-ear-icon')!, collapsed ? '&#9654;' : '&#9664;');
    ear.title = collapsed ? t('ui:sidebar.expand') : t('ui:sidebar.collapse');
  }

  private async joinRoom(code: string): Promise<void> {
    if (this.joinPending || this.enteredRoom) return;
    this.joinPending = true;
    this.socketClient.emit(
      'room:join',
      { code },
      (response: { success: boolean; room?: Room; error?: string }) => {
        this.joinPending = false;
        if (response.success && response.room) {
          this.notifications.success(t('ui:rooms.joined', { name: response.room.name }));
          this.enterRoom(response.room);
        } else {
          this.notifications.error(response.error || t('ui:rooms.joinFailed'));
        }
      },
    );
  }

  private loadFriendRequests(): void {
    this.socketClient.emit('friend:list', (res) => {
      if (!res.success) return;
      this.incomingRequests = res.incoming ?? [];
      this.showFriendRequestCount();
    });
  }

  /** The Friends entry counts the requests that came in after the newest one seen on Friends. */
  private showFriendRequestCount(): void {
    const key = `${FRIEND_REQUESTS_SEEN_KEY}-${this.authManager.getUser()?.id}`;
    let seen = localStorage.getItem(key) ?? '';
    if (this.activeViewId === 'friends') {
      seen = this.incomingRequests.reduce(
        (max, r) => (r.createdAt > max ? r.createdAt : max),
        seen,
      );
      localStorage.setItem(key, seen);
    }
    const unseen = this.incomingRequests.filter((r) => r.createdAt > seen).length;
    const badge = this.container.querySelector<HTMLElement>('#nav-friends .nav-badge');
    if (!badge) return;
    badge.textContent = String(unseen);
    badge.hidden = unseen === 0;
  }

  private loadSidebarBadges(): void {
    // /user/rank needs a session. A guest's 401 went through the refresh path and ended in
    // authManager.logout(), which bounced the guest out of the lobby to the menu.
    if (this.authManager.isGuest || !this.authManager.getAccessToken()) return;
    ApiClient.get<{ rankTier: string; rankColor: string; level?: number }>('/user/rank')
      .then((rank) => {
        const sidebarLevel = this.container.querySelector('#sidebar-level') as HTMLElement;
        if (sidebarLevel && rank.level) {
          sidebarLevel.textContent = t('ui:sidebar.level', { level: rank.level });
        }
        const sidebarRank = this.container.querySelector('#sidebar-rank') as HTMLElement;
        if (sidebarRank && rank.rankTier) {
          sidebarRank.textContent = rank.rankTier;
          sidebarRank.style.color = rank.rankColor;
        }
      })
      .catch(() => {});
  }

  private updateGamepadContext(): void {
    const gpNav = UIGamepadNavigator.getInstance();
    gpNav.popContext('lobby');
    gpNav.pushContext({
      id: 'lobby',
      elements: () => [
        ...this.container.querySelectorAll<HTMLElement>('.sidebar-nav-item'),
        ...this.container.querySelectorAll<HTMLElement>(
          '.main-body input, .main-body select, .main-body textarea, .main-body button, .main-body .btn, .main-body .room-card, .main-body .admin-tab, .main-body .tab-item, .main-body .messages-conv-item, .main-body .log-row, .main-body .lb-user-link, .main-body .campaign-world-header, .main-body .campaign-level-card:not([data-locked="true"]), .main-body .help-guide-section summary, .main-body .help-markdown a',
        ),
        ...this.container.querySelectorAll<HTMLElement>('.main-header .btn'),
        ...this.container.querySelectorAll<HTMLElement>('#lobby-banner-area button'),
      ],
      onBack: () => {
        if (this.activeViewId !== 'openWorld') {
          void this.navigateTo('openWorld');
        }
      },
    });
  }
}
