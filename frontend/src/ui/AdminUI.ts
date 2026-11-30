import { type SocketClient } from '../network/SocketClient';
import { type AuthManager } from '../network/AuthManager';
import { type NotificationUI } from './NotificationUI';
import { type UserRole } from '@blast-arena/shared';
import { DashboardTab } from './admin/DashboardTab';
import { UsersTab } from './admin/UsersTab';
import { MatchesTab } from './admin/MatchesTab';
import { RoomsTab } from './admin/RoomsTab';
import { LogsTab } from './admin/LogsTab';
import { AnnouncementsTab } from './admin/AnnouncementsTab';
import { SimulationsTab } from './admin/SimulationsTab';
import { AITab } from './admin/AITab';
import { CampaignTab } from './admin/CampaignTab';
import { SeasonsTab } from './admin/SeasonsTab';
import { ChallengesTab } from './admin/ChallengesTab';
import { AchievementsTab } from './admin/AchievementsTab';
import { t } from '../i18n';
import { setHtml } from '../utils/html';

interface Tab {
  id: string;
  label: string;
  adminOnly: boolean;
  instance: {
    render(parent: HTMLElement): Promise<void>;
    destroy(): void;
    /** Reopen a view inside the tab (see AdminReturn) before its first render. */
    restore?(view: Record<string, unknown>): void;
  };
}

export class AdminUI {
  private container: HTMLElement;
  private tabs: Tab[];
  private activeTabId: string;
  private contentEl: HTMLElement | null = null;

  constructor(
    socketClient: SocketClient,
    authManager: AuthManager,
    notifications: NotificationUI,
    initialTab?: string,
    initialView?: Record<string, unknown>,
  ) {
    // socketClient / authManager / notifications are only needed to build the tabs below; they
    // were also stored on the instance and never read again. (audit G4)
    this.container = document.createElement('div');

    const role = (authManager.getUser()?.role || 'user') as UserRole;
    const isAdmin = role === 'admin';

    this.tabs = [
      {
        id: 'dashboard',
        label: t('admin:tabs.dashboard'),
        adminOnly: true,
        instance: new DashboardTab(notifications),
      },
      {
        id: 'users',
        label: t('admin:tabs.users'),
        adminOnly: false,
        instance: new UsersTab(notifications, role),
      },
      {
        id: 'matches',
        label: t('admin:tabs.matches'),
        adminOnly: false,
        instance: new MatchesTab(notifications, isAdmin),
      },
      {
        id: 'rooms',
        label: t('admin:tabs.rooms'),
        adminOnly: false,
        instance: new RoomsTab(notifications, socketClient, role),
      },
      {
        id: 'logs',
        label: t('admin:tabs.logs'),
        adminOnly: true,
        instance: new LogsTab(),
      },
      {
        id: 'simulations',
        label: t('admin:tabs.simulations'),
        adminOnly: true,
        instance: new SimulationsTab(notifications, socketClient),
      },
      {
        id: 'ai',
        label: t('admin:tabs.ai'),
        adminOnly: true,
        instance: new AITab(notifications),
      },
      {
        id: 'announcements',
        label: t('admin:tabs.announcements'),
        // Toast and banner are admin-only on the server (audit AUTHZ-1); a moderator's tab only
        // ever answered 403.
        adminOnly: true,
        instance: new AnnouncementsTab(notifications, role),
      },
      {
        id: 'campaign',
        label: t('admin:tabs.campaign'),
        adminOnly: true,
        instance: new CampaignTab(notifications),
      },
      {
        id: 'seasons',
        label: t('admin:tabs.seasons'),
        adminOnly: true,
        instance: new SeasonsTab(notifications),
      },
      {
        id: 'achievements',
        label: t('admin:tabs.achievements'),
        adminOnly: true,
        instance: new AchievementsTab(notifications),
      },
      {
        id: 'challenges',
        label: t('admin:tabs.challenges'),
        adminOnly: true,
        instance: new ChallengesTab(notifications),
      },
    ];

    // Filter tabs based on role
    if (!isAdmin) {
      this.tabs = this.tabs.filter((tab) => !tab.adminOnly);
    }

    this.activeTabId =
      (initialTab && this.tabs.find((tab) => tab.id === initialTab) ? initialTab : null) ||
      this.tabs[0]?.id ||
      'users';
    if (initialView && this.activeTabId === initialTab) {
      this.tabs.find((tab) => tab.id === initialTab)?.instance.restore?.(initialView);
    }
  }

  private async switchTab(tabId: string): Promise<void> {
    // Destroy current tab
    const currentTab = this.tabs.find((tab) => tab.id === this.activeTabId);
    currentTab?.instance.destroy();

    this.activeTabId = tabId;

    // Update tab bar active state
    const tabBar = this.container.querySelector('#admin-tab-bar');
    if (tabBar) {
      tabBar.querySelectorAll('.admin-tab').forEach((btn) => {
        btn.classList.toggle('active', (btn as HTMLElement).dataset.tab === tabId);
      });
    }

    // Clear and render new tab
    if (this.contentEl) {
      setHtml(this.contentEl, '');
    }
    await this.renderActiveTab();
  }

  private async renderActiveTab(): Promise<void> {
    const tab = this.tabs.find((tab) => tab.id === this.activeTabId);
    if (tab && this.contentEl) {
      await tab.instance.render(this.contentEl);
    }
  }

  async renderEmbedded(container: HTMLElement): Promise<void> {
    this.container = container;

    const viewContent = document.createElement('div');
    viewContent.className = 'view-content';
    setHtml(
      viewContent,
      `
      <div class="admin-tabs" id="admin-tab-bar">
        ${this.tabs
          .map(
            (tab) => `
          <button class="admin-tab ${tab.id === this.activeTabId ? 'active' : ''}" data-tab="${tab.id}">${tab.label}</button>
        `,
          )
          .join('')}
      </div>
      <div class="admin-tab-content" id="admin-tab-content"></div>
    `,
    );

    this.container.appendChild(viewContent);

    this.container.querySelector('#admin-tab-bar')!.addEventListener('click', (e: Event) => {
      const target = e.target as HTMLElement;
      if (target.dataset.tab && target.dataset.tab !== this.activeTabId) {
        void this.switchTab(target.dataset.tab);
      }
    });

    this.contentEl = this.container.querySelector('#admin-tab-content');
    await this.renderActiveTab();
    // No gamepad context of its own: the lobby's covers .main-body, sidebar and Back.
  }

  destroy(): void {
    const activeTab = this.tabs.find((tab) => tab.id === this.activeTabId);
    activeTab?.instance.destroy();
  }
}
