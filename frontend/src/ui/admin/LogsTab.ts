import { ApiClient } from '../../network/ApiClient';
import { escapeHtml, setHtml } from '../../utils/html';
import { t } from '../../i18n';
import { ADMIN_AUDIT_ACTIONS } from '@blast-arena/shared';

/** Admin action log row as returned by GET /admin/actions (snake_case DB columns). */
interface AdminActionEntry {
  id: number;
  admin_id: number;
  /** Null once the admin's account was deleted. */
  admin_username: string | null;
  action: string;
  target_type: string;
  target_id: number;
  details: string | null;
  created_at: string;
}

interface AdminActionsResponse {
  actions: AdminActionEntry[];
  total: number;
  page: number;
  limit: number;
}

export class LogsTab {
  private container: HTMLElement | null = null;
  private page = 1;
  private actionFilter = '';

  async render(parent: HTMLElement): Promise<void> {
    this.container = document.createElement('div');
    parent.appendChild(this.container);
    // Delegated once on the element this render created. It used to be added in loadActions(),
    // i.e. once more per page, so each pagination click fetched N pages and a row toggled N times.
    this.container.addEventListener('click', this.handleClick);
    this.page = 1;
    this.actionFilter = '';
    await this.loadActions();
  }

  private handleClick = (e: Event): void => {
    const target = e.target as HTMLElement;
    if (target.dataset.page) {
      this.page = parseInt(target.dataset.page);
      void this.loadActions();
      return;
    }
    const logRow = target.closest('.log-row') as HTMLElement | null;
    if (logRow && this.container) {
      const index = logRow.dataset.logIndex;
      const detailRow = this.container.querySelector(`[data-detail-index="${index}"]`) as HTMLElement | null;
      if (detailRow) {
        const isVisible = detailRow.style.display !== 'none';
        detailRow.style.display = isVisible ? 'none' : 'table-row';
      }
    }
  };

  destroy(): void {
    this.container?.remove();
    this.container = null;
  }

  private async loadActions(): Promise<void> {
    if (!this.container) return;

    try {
      const params = new URLSearchParams({ page: String(this.page), limit: '20' });
      if (this.actionFilter) params.set('action', this.actionFilter);

      const result = await ApiClient.get<AdminActionsResponse>(`/admin/actions?${params}`);
      if (!this.container) return; // tab closed while loading
      const totalPages = Math.ceil(result.total / result.limit);

      setHtml(
        this.container,
        `
        <div class="admin-filters">
          <label style="color:var(--text-dim);font-size:13px;" for="action-filter">${t('admin:logs.filterByAction')}</label>
          <select id="action-filter" aria-label="${t('admin:logs.filterByAction')}">
            <option value="">${t('admin:logs.filterAll')}</option>
            ${ADMIN_AUDIT_ACTIONS.map((a) => `<option value="${a}" ${this.actionFilter === a ? 'selected' : ''}>${t(`admin:logs.actions.${a}`)}</option>`).join('')}
          </select>
        </div>
        <table class="admin-table">
          <thead>
            <tr>
              <th>${t('admin:logs.columnDate')}</th>
              <th>${t('admin:logs.columnAdmin')}</th>
              <th>${t('admin:logs.columnAction')}</th>
              <th>${t('admin:logs.columnTargetType')}</th>
              <th>${t('admin:logs.columnTargetId')}</th>
              <th>${t('admin:logs.columnDetails')}</th>
            </tr>
          </thead>
          <tbody>
            ${result.actions
              .map(
                (a: AdminActionEntry, i: number) => `
              <tr class="log-row" data-log-index="${i}" style="cursor:pointer;">
                <td>${new Date(a.created_at).toLocaleString()}</td>
                <td>${escapeHtml(a.admin_username ?? t(a.action === 'auto_delete_inactive' ? 'admin:logs.system' : 'admin:logs.deletedAdmin'))}</td>
                <td><span class="badge badge-${this.actionBadgeClass(a.action)}">${escapeHtml(a.action)}</span></td>
                <td>${escapeHtml(a.target_type)}</td>
                <td>${a.target_id}</td>
                <td style="max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(a.details || '-')}</td>
              </tr>
              <tr class="log-detail-row" data-detail-index="${i}" style="display:none;">
                <td colspan="6" style="padding:12px 16px;background:var(--bg-card);white-space:pre-wrap;word-break:break-word;font-size:13px;color:var(--text-dim);border-top:none;">${escapeHtml(a.details || t('admin:logs.noDetails'))}</td>
              </tr>
            `,
              )
              .join('')}
            ${result.actions.length === 0 ? `<tr><td colspan="6" style="text-align:center;color:var(--text-dim);">${t('admin:logs.noActionsFound')}</td></tr>` : ''}
          </tbody>
        </table>
        <div class="admin-pagination">
          <button ${this.page <= 1 ? 'disabled' : ''} data-page="${this.page - 1}">${t('admin:logs.prevPage')}</button>
          <span class="page-info">${t('admin:logs.pageInfo', { page: this.page, totalPages, total: result.total })}</span>
          <button ${this.page >= totalPages ? 'disabled' : ''} data-page="${this.page + 1}">${t('admin:logs.nextPage')}</button>
        </div>
      `,
      );

      const filterSelect = this.container.querySelector('#action-filter') as HTMLSelectElement;
      filterSelect.addEventListener('change', () => {
        this.actionFilter = filterSelect.value;
        this.page = 1;
        void this.loadActions();
      });
    } catch {
      if (!this.container) return;
      setHtml(this.container, `<div style="color:var(--danger);">${t('admin:logs.failedToLoad')}</div>`);
    }
  }

  private actionBadgeClass(action: string): string {
    if (action === 'delete') return 'banned';
    if (action === 'role_change') return 'moderator';
    if (action === 'deactivate') return 'deactivated';
    return 'user';
  }
}
