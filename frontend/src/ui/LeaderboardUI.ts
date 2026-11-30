import { ApiClient } from '../network/ApiClient';
import { type NotificationUI } from './NotificationUI';
import { contrastText, escapeHtml, safeCssColor, setHtml } from '../utils/html';
import { UIGamepadNavigator } from '../game/UIGamepadNavigator';
import { t } from '../i18n';
import {
  type LeaderboardResponse,
  type LeaderboardEntry,
  type Season,
  getErrorMessage,
} from '@blast-arena/shared';

const PAGE_LIMIT = 25;

export class LeaderboardUI {
  private container: HTMLElement;
  private notifications: NotificationUI;
  private currentPage: number = 1;
  private currentSeasonId: number | null = null;
  private onViewProfile?: (userId: number) => void;
  private seasons: Season[] = [];
  // Delegated profile-link handler on the embedded container, removed in destroy() — on the
  // lobby's shared .main-body it used to accumulate one copy per visit. (audit C2)
  private profileClickHandler: ((e: Event) => void) | null = null;
  private profileKeyHandler: ((e: KeyboardEvent) => void) | null = null;
  private embeddedContainer: HTMLElement | null = null;
  // Embedded: loads that finish after destroy() must not touch the container.
  private destroyed = false;

  constructor(notifications: NotificationUI, onViewProfile?: (userId: number) => void) {
    this.notifications = notifications;
    this.onViewProfile = onViewProfile;
    this.container = document.createElement('div');
  }

  async renderEmbedded(container: HTMLElement): Promise<void> {
    this.destroyed = false;
    this.container = container;
    setHtml(
      this.container,
      `
      <div class="view-content">
        <div class="lb-filter-bar">
          <label>${t('ui:leaderboard.season')}</label>
          <select id="lb-season-select" class="admin-select">
            <option value="">${t('ui:leaderboard.loading')}</option>
          </select>
        </div>
        <div id="lb-table-container" class="lb-content">
          <div class="lb-status">${t('ui:leaderboard.loading')}</div>
        </div>
        <div id="lb-pagination" class="admin-pagination"></div>
      </div>
    `,
    );

    this.container.querySelector('#lb-season-select')!.addEventListener('change', (e) => {
      const val = (e.target as HTMLSelectElement).value;
      this.currentSeasonId = val ? parseInt(val, 10) : null;
      this.currentPage = 1;
      void this.loadLeaderboard();
    });

    this.unbindEmbeddedListeners();
    this.profileClickHandler = (e: Event) => {
      const target = (e.target as HTMLElement).closest('[data-user-id]') as HTMLElement | null;
      if (target && this.onViewProfile) {
        this.onViewProfile(parseInt(target.dataset.userId!, 10));
      }
    };
    this.container.addEventListener('click', this.profileClickHandler);
    // Names are keyboard-focusable (tabindex) — Enter opens the profile like a click.
    this.profileKeyHandler = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const target = (e.target as HTMLElement).closest('.lb-user-link') as HTMLElement | null;
      if (target?.dataset.userId && this.onViewProfile) {
        e.preventDefault();
        this.onViewProfile(parseInt(target.dataset.userId, 10));
      }
    };
    this.container.addEventListener('keydown', this.profileKeyHandler);
    this.embeddedContainer = this.container;

    this.currentPage = 1;
    this.pushGamepadContext();
    await this.loadInitialData();
  }

  destroy(): void {
    this.destroyed = true;
    this.unbindEmbeddedListeners();
    UIGamepadNavigator.getInstance().popContext('leaderboard-ui');
  }

  private unbindEmbeddedListeners(): void {
    if (this.embeddedContainer && this.profileClickHandler) {
      this.embeddedContainer.removeEventListener('click', this.profileClickHandler);
    }
    if (this.embeddedContainer && this.profileKeyHandler) {
      this.embeddedContainer.removeEventListener('keydown', this.profileKeyHandler);
    }
    this.embeddedContainer = null;
    this.profileClickHandler = null;
    this.profileKeyHandler = null;
  }

  private pushGamepadContext(): void {
    UIGamepadNavigator.getInstance().popContext('leaderboard-ui');
    UIGamepadNavigator.getInstance().pushContext({
      id: 'leaderboard-ui',
      elements: () => [
        ...this.container.querySelectorAll<HTMLElement>('#lb-season-select'),
        ...this.container.querySelectorAll<HTMLElement>('.lb-user-link'),
        ...this.container.querySelectorAll<HTMLElement>('#lb-prev, #lb-next'),
      ],
    });
  }

  private async loadInitialData(): Promise<void> {
    try {
      // Rank tiers used to be fetched here too and stored in a field nothing read; every row
      // already carries its rankTier/rankColor from the server. (audit G4)
      const seasonsResp = await ApiClient.get<{ seasons: Season[]; total: number }>(
        '/leaderboard/seasons',
      );
      if (this.destroyed) return;
      this.seasons = seasonsResp.seasons ?? [];
      this.populateSeasonSelect();
    } catch (err: unknown) {
      if (this.destroyed) return;
      this.notifications.error(getErrorMessage(err));
    }
    await this.loadLeaderboard();
  }

  private populateSeasonSelect(): void {
    const filterBar = this.container.querySelector('.lb-filter-bar') as HTMLElement;
    if (!filterBar) return;

    if (this.seasons.length === 0) {
      filterBar.style.display = 'none';
      return;
    }

    const select = filterBar.querySelector('#lb-season-select') as HTMLSelectElement;
    if (!select) return;

    const activeSeason = this.seasons.find((s) => s.isActive);
    if (activeSeason) this.currentSeasonId = activeSeason.id;

    setHtml(
      select,
      this.seasons
        .map(
          (s) =>
            `<option value="${s.id}" ${s.id === this.currentSeasonId ? 'selected' : ''}>${escapeHtml(s.name)}${s.isActive ? t('ui:leaderboard.currentSeason') : ''}</option>`,
        )
        .join(''),
    );
  }

  private async loadLeaderboard(): Promise<void> {
    if (this.destroyed) return;
    const tableContainer = this.container.querySelector('#lb-table-container');
    if (!tableContainer) return;
    setHtml(tableContainer, `<div class="lb-status">${t('ui:leaderboard.loading')}</div>`);

    try {
      let url = `/leaderboard?page=${this.currentPage}&limit=${PAGE_LIMIT}`;
      if (this.currentSeasonId) url += `&season_id=${this.currentSeasonId}`;
      const data = await ApiClient.get<LeaderboardResponse>(url);
      if (this.destroyed) return;
      this.renderTable(data);
      this.renderPagination(data);
    } catch (err: unknown) {
      if (this.destroyed) return;
      setHtml(
        tableContainer,
        `<div class="lb-status error">${escapeHtml(t('ui:leaderboard.loadFailed', { error: getErrorMessage(err) }))}</div>`,
      );
    }
  }

  private renderTable(data: LeaderboardResponse): void {
    const tableContainer = this.container.querySelector('#lb-table-container')!;

    if (data.entries.length === 0) {
      setHtml(tableContainer, `<div class="lb-status">${t('ui:leaderboard.noEntries')}</div>`);
      return;
    }

    setHtml(
      tableContainer,
      `
      <table class="data-table">
        <thead>
          <tr>
            <th style="width:50px;">${t('ui:leaderboard.hashSymbol')}</th>
            <th>${t('ui:leaderboard.player')}</th>
            <th style="width:60px;">${t('ui:leaderboard.level')}</th>
            <th style="width:70px;">${t('ui:leaderboard.elo')}</th>
            <th style="width:110px;">${t('ui:leaderboard.rank')}</th>
            <th style="width:60px;">${t('ui:leaderboard.wins')}</th>
            <th style="width:60px;">${t('ui:leaderboard.kills')}</th>
          </tr>
        </thead>
        <tbody>
          ${data.entries.map((e) => this.renderRow(e)).join('')}
        </tbody>
      </table>
    `,
    );
  }

  private renderRow(entry: LeaderboardEntry): string {
    // Tier colours run from silver and gold to dark custom ones: pick the text colour that reads.
    const rankBg = safeCssColor(entry.rankColor, '');
    const rankStyle = rankBg ? ` style="background:${rankBg};color:${contrastText(rankBg)}"` : '';
    const rankBadge = `<span class="lb-rank-pill"${rankStyle}>${escapeHtml(entry.rankTier)}</span>`;

    return `
      <tr>
        <td class="lb-rank-col">${entry.rank}</td>
        <td>
          <span class="lb-user-link" data-user-id="${entry.userId}" role="link" tabindex="0">${escapeHtml(entry.username)}</span>
        </td>
        <td><span class="lb-level-pill">${entry.level}</span></td>
        <td class="lb-elo-col">${entry.eloRating}</td>
        <td>${rankBadge}</td>
        <td>${entry.totalWins}</td>
        <td>${entry.totalKills}</td>
      </tr>
    `;
  }

  private renderPagination(data: LeaderboardResponse): void {
    const paginationEl = this.container.querySelector('#lb-pagination')!;
    const totalPages = Math.max(1, Math.ceil(data.total / data.limit));

    if (totalPages <= 1) {
      setHtml(paginationEl, '');
      return;
    }

    setHtml(
      paginationEl,
      `
      <button class="btn btn-secondary btn-sm" id="lb-prev" ${this.currentPage <= 1 ? 'disabled' : ''}>${t('ui:leaderboard.prev')}</button>
      <span class="page-info">${t('ui:leaderboard.pageInfo', { current: this.currentPage, total: totalPages })}</span>
      <button class="btn btn-secondary btn-sm" id="lb-next" ${this.currentPage >= totalPages ? 'disabled' : ''}>${t('ui:leaderboard.next')}</button>
    `,
    );

    paginationEl.querySelector('#lb-prev')?.addEventListener('click', () => {
      if (this.currentPage > 1) {
        this.currentPage--;
        void this.loadLeaderboard();
      }
    });

    paginationEl.querySelector('#lb-next')?.addEventListener('click', () => {
      if (this.currentPage < totalPages) {
        this.currentPage++;
        void this.loadLeaderboard();
      }
    });
  }
}
