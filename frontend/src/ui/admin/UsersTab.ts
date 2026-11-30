import { ApiClient } from '../../network/ApiClient';
import { type NotificationUI } from '../NotificationUI';
import { type UserRole, getErrorMessage, PASSWORD_MIN_LENGTH } from '@blast-arena/shared';
import { escapeHtml, escapeAttr, setHtml } from '../../utils/html';
import { createModal, confirmModal } from '../../utils/modal';
import { t } from '../../i18n';

/** Row returned by GET /admin/users (snake_case DB columns, dates serialized as strings). */
interface AdminUserRow {
  id: number;
  username: string;
  email_hint: string;
  role: UserRole;
  email_verified: boolean;
  totp_enabled: boolean;
  is_deactivated: boolean;
  deactivated_at: string | null;
  last_login: string | null;
  created_at: string;
  total_matches: number;
  total_wins: number;
}

interface AdminUserListResponse {
  users: AdminUserRow[];
  total: number;
  page: number;
  limit: number;
}

export class UsersTab {
  private container: HTMLElement | null = null;
  private notifications: NotificationUI;
  private role: UserRole;
  private page = 1;
  private search = '';
  private searchTimeout: ReturnType<typeof setTimeout> | null = null;

  constructor(notifications: NotificationUI, role: UserRole) {
    this.notifications = notifications;
    this.role = role;
  }

  async render(parent: HTMLElement): Promise<void> {
    this.container = document.createElement('div');
    parent.appendChild(this.container);
    this.page = 1;
    this.search = '';
    await this.renderContent();
  }

  destroy(): void {
    if (this.searchTimeout) clearTimeout(this.searchTimeout);
    this.container?.remove();
    this.container = null;
  }

  private async renderContent(): Promise<void> {
    if (!this.container) return;

    const isAdmin = this.role === 'admin';
    setHtml(
      this.container,
      `
      <div style="display:flex;gap:12px;align-items:center;margin-bottom:16px;">
        <div class="admin-search" style="flex:1;margin-bottom:0;">
          <input type="text" placeholder="${escapeAttr(t('admin:users.searchPlaceholder'))}" aria-label="${escapeAttr(t('admin:users.searchPlaceholder'))}" id="admin-user-search" value="${escapeAttr(this.search)}">
        </div>
        ${isAdmin ? `<button class="btn btn-primary" id="admin-create-user" style="flex-shrink:0;white-space:nowrap;">${t('admin:users.createUser')}</button>` : ''}
        ${isAdmin ? `<button class="btn btn-secondary" id="admin-cleanup" style="flex-shrink:0;white-space:nowrap;">${t('admin:users.cleanup.button')}</button>` : ''}
      </div>
      <div id="admin-users-table">${t('admin:users.loading')}</div>
      <div id="admin-users-pagination"></div>
    `,
    );

    const searchInput = this.container.querySelector('#admin-user-search') as HTMLInputElement;
    searchInput.addEventListener('input', () => {
      if (this.searchTimeout) clearTimeout(this.searchTimeout);
      this.searchTimeout = setTimeout(() => {
        this.search = searchInput.value;
        this.page = 1;
        void this.loadUsers();
      }, 300);
    });

    this.container.querySelector('#admin-create-user')?.addEventListener('click', () => {
      this.showCreateUserModal();
    });
    this.container.querySelector('#admin-cleanup')?.addEventListener('click', () => {
      this.showCleanupModal();
    });

    await this.loadUsers();
  }

  private async loadUsers(): Promise<void> {
    if (!this.container) return;
    const tableEl = this.container.querySelector('#admin-users-table');
    const pagEl = this.container.querySelector('#admin-users-pagination');
    if (!tableEl || !pagEl) return;

    try {
      const params = new URLSearchParams({ page: String(this.page), limit: '20' });
      if (this.search) params.set('search', this.search);

      const result = await ApiClient.get<AdminUserListResponse>(`/admin/users?${params}`);
      const isAdmin = this.role === 'admin';

      setHtml(
        tableEl,
        `
        <table class="admin-table">
          <thead>
            <tr>
              <th>${t('admin:users.tableHeaders.username')}</th>
              <th>${t('admin:users.tableHeaders.email')}</th>
              <th>${t('admin:users.tableHeaders.role')}</th>
              <th>${t('admin:users.tableHeaders.status')}</th>
              <th>${t('admin:users.tableHeaders.twoFactor')}</th>
              <th>${t('admin:users.tableHeaders.matches')}</th>
              <th>${t('admin:users.tableHeaders.wins')}</th>
              <th>${t('admin:users.tableHeaders.joined')}</th>
              <th>${t('admin:users.tableHeaders.lastLogin')}</th>
              <th>${t('admin:users.tableHeaders.actions')}</th>
            </tr>
          </thead>
          <tbody>
            ${result.users
              .map(
                (u: AdminUserRow) => `
              <tr>
                <td>${escapeHtml(u.username)}</td>
                <td>${escapeHtml(u.email_hint)}</td>
                <td><span class="badge badge-${u.role}">${this.roleLabel(u.role)}</span></td>
                <td>${this.statusBadge(u)}</td>
                <td>${u.totp_enabled ? `<span class="badge badge-active">${t('admin:users.twoFactorOn')}</span>` : `<span style="color:var(--text-dim);">—</span>`}</td>
                <td>${u.total_matches}</td>
                <td>${u.total_wins}</td>
                <td>${new Date(u.created_at).toLocaleDateString()}</td>
                <td>${u.last_login ? new Date(u.last_login).toLocaleDateString() : t('admin:users.lastLoginNever')}</td>
                <td style="display:flex;gap:4px;flex-wrap:wrap;align-items:center;">
                  ${
                    isAdmin
                      ? `
                    <select class="admin-select" data-action="role" data-id="${u.id}" data-current="${u.role}" data-username="${escapeAttr(u.username)}">
                      <option value="user" ${u.role === 'user' ? 'selected' : ''}>${t('admin:users.roles.user')}</option>
                      <option value="moderator" ${u.role === 'moderator' ? 'selected' : ''}>${t('admin:users.roles.moderator')}</option>
                      <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>${t('admin:users.roles.admin')}</option>
                    </select>
                    <button class="btn-warn btn-sm" data-action="deactivate" data-id="${u.id}" data-deactivated="${u.is_deactivated}" data-username="${escapeAttr(u.username)}">
                      ${u.is_deactivated ? t('admin:users.reactivate') : t('admin:users.deactivate')}
                    </button>
                    <button class="btn-sm" style="background:var(--accent);color:var(--bg-deep);" data-action="resetpw" data-id="${u.id}" data-username="${escapeAttr(u.username)}">${t('admin:users.resetPw')}</button>
                    <button class="btn-sm" style="background:var(--warning);color:var(--bg-deep);" data-action="revoke-sessions" data-id="${u.id}" data-username="${escapeAttr(u.username)}">${t('admin:users.revokeSessions')}</button>
                    ${u.totp_enabled ? `<button class="btn-sm" style="background:var(--info, var(--accent));color:var(--bg-deep);" data-action="reset-totp" data-id="${u.id}" data-username="${escapeAttr(u.username)}">${t('admin:users.resetTotp')}</button>` : ''}
                    <button class="btn-danger btn-sm" data-action="delete" data-id="${u.id}" data-username="${escapeAttr(u.username)}">${t('admin:users.delete')}</button>
                  `
                      : ''
                  }
                </td>
              </tr>
            `,
              )
              .join('')}
          </tbody>
        </table>
      `,
      );

      // Pagination
      const totalPages = Math.ceil(result.total / result.limit);
      setHtml(
        pagEl,
        `
        <div class="admin-pagination">
          <button ${this.page <= 1 ? 'disabled' : ''} data-page="${this.page - 1}">${t('admin:users.pagination.prev')}</button>
          <span class="page-info">${t('admin:users.pagination.pageInfo', { page: this.page, totalPages, total: result.total })}</span>
          <button ${this.page >= totalPages ? 'disabled' : ''} data-page="${this.page + 1}">${t('admin:users.pagination.next')}</button>
        </div>
      `,
      );

      // Event delegation
      this.container!.addEventListener('click', this.handleClick);
      this.container!.addEventListener('change', this.handleChange);
    } catch {
      setHtml(tableEl, `<div style="color:var(--danger);">${t('admin:users.loadError')}</div>`);
    }
  }

  private handleClick = async (e: Event) => {
    const target = e.target as HTMLElement;
    const action = target.dataset.action;
    const id = target.dataset.id;

    if (target.dataset.page) {
      this.page = parseInt(target.dataset.page);
      await this.loadUsers();
      return;
    }

    if (!action || !id) return;

    const username = target.dataset.username || '';
    if (action === 'deactivate') {
      const isDeactivated =
        target.dataset.deactivated === '1' || target.dataset.deactivated === 'true';
      // Deactivating logs the user out and locks the account: confirm first. Reactivating
      // restores access and needs no confirmation.
      if (
        !isDeactivated &&
        !(await confirmModal({
          title: t('admin:users.confirm.deactivateTitle'),
          message: t('admin:users.confirm.deactivateMessage', { username }),
          confirmLabel: t('admin:users.deactivate'),
          danger: true,
        }))
      ) {
        return;
      }
      await this.doDeactivate(parseInt(id), !isDeactivated);
    } else if (action === 'resetpw') {
      this.showResetPasswordModal(parseInt(id), username);
    } else if (action === 'revoke-sessions') {
      const confirmed = await confirmModal({
        title: t('admin:users.confirm.revokeTitle'),
        message: t('admin:users.confirm.revokeMessage', { username }),
        confirmLabel: t('admin:users.revokeSessions'),
        danger: true,
      });
      if (confirmed) await this.doRevokeSessions(parseInt(id));
    } else if (action === 'reset-totp') {
      this.showResetTotpModal(parseInt(id), target.dataset.username || '');
    } else if (action === 'delete') {
      this.showDeleteModal(parseInt(id), target.dataset.username || '');
    }
  };

  private handleChange = async (e: Event) => {
    const target = e.target as HTMLSelectElement;
    if (target.dataset.action === 'role' && target.dataset.id) {
      const previous = target.dataset.current as UserRole | undefined;
      const role = target.value as UserRole;
      // A role change used to apply on the first click of the dropdown, with no way back.
      const confirmed = await confirmModal({
        title: t('admin:users.confirm.roleTitle'),
        message: t('admin:users.confirm.roleMessage', {
          username: target.dataset.username ?? '',
          role: t(`admin:users.roles.${role}`, { defaultValue: role }),
        }),
        confirmLabel: t('common:actions.confirm'),
      });
      const changed = confirmed && (await this.doRoleChange(parseInt(target.dataset.id), role));
      // Cancelled or refused: the select must show the role the user still has.
      if (!changed && previous) target.value = previous;
    }
  };

  private roleLabel(role: string): string {
    return escapeHtml(t(`admin:users.roles.${role}`, { defaultValue: role }));
  }

  private showDeleteModal(userId: number, username: string): void {
    const { overlay, content, close } = createModal({
      ariaLabel: t('admin:users.deleteModal.ariaLabel'),
      style: 'max-width:420px;',
      parent: document.getElementById('ui-overlay')!,
    });
    setHtml(
      content,
      `
      <h2 style="margin-bottom:12px;color:var(--danger);">${t('admin:users.deleteModal.title')}</h2>
      <p style="color:var(--text-dim);font-size:14px;">${t('admin:users.deleteModal.description', { username: escapeHtml(username) })}</p>
      <div class="modal-actions" style="margin-top:16px;">
        <button class="btn btn-secondary" id="delete-cancel">${t('admin:users.deleteModal.cancel')}</button>
        <button class="btn-danger" style="padding:8px 16px;font-size:14px;" id="delete-confirm">${t('admin:users.deleteModal.confirm')}</button>
      </div>
    `,
    );

    overlay.querySelector('#delete-cancel')!.addEventListener('click', close);
    overlay.querySelector('#delete-confirm')!.addEventListener('click', async () => {
      close();
      await this.doDelete(userId);
    });
  }

  private showCreateUserModal(): void {
    const { overlay, content, close } = createModal({
      ariaLabel: t('admin:users.createModal.ariaLabel'),
      style: 'max-width:420px;',
      parent: document.getElementById('ui-overlay')!,
    });
    setHtml(
      content,
      `
      <h2 style="margin-bottom:16px;">${t('admin:users.createModal.title')}</h2>
      <div style="display:flex;flex-direction:column;gap:10px;">
        <div>
          <label for="cu-username" style="color:var(--text-dim);font-size:13px;">${t('admin:users.createModal.usernameLabel')}</label>
          <input type="text" class="admin-input" id="cu-username" placeholder="${escapeAttr(t('admin:users.createModal.usernamePlaceholder'))}" style="margin-top:4px;">
        </div>
        <div>
          <label for="cu-email" style="color:var(--text-dim);font-size:13px;">${t('admin:users.createModal.emailLabel')}</label>
          <input type="email" class="admin-input" id="cu-email" placeholder="${escapeAttr(t('admin:users.createModal.emailPlaceholder'))}" style="margin-top:4px;">
        </div>
        <div>
          <label for="cu-password" style="color:var(--text-dim);font-size:13px;">${t('admin:users.createModal.passwordLabel')}</label>
          <input type="password" class="admin-input" id="cu-password" placeholder="${escapeAttr(t('admin:users.createModal.passwordPlaceholder', { min: PASSWORD_MIN_LENGTH }))}" style="margin-top:4px;">
        </div>
        <div>
          <label for="cu-role" style="color:var(--text-dim);font-size:13px;">${t('admin:users.createModal.roleLabel')}</label>
          <select class="admin-select" id="cu-role" style="margin-top:4px;width:100%;padding:8px 12px;font-size:14px;">
            <option value="user" selected>${t('admin:users.roles.user')}</option>
            <option value="moderator">${t('admin:users.roles.moderator')}</option>
            <option value="admin">${t('admin:users.roles.admin')}</option>
          </select>
        </div>
      </div>
      <div id="cu-error" style="color:var(--danger);font-size:13px;margin-top:8px;display:none;"></div>
      <div class="modal-actions" style="margin-top:16px;">
        <button class="btn btn-secondary" id="cu-cancel">${t('admin:users.createModal.cancel')}</button>
        <button class="btn btn-primary" id="cu-submit">${t('admin:users.createModal.submit')}</button>
      </div>
    `,
    );

    overlay.querySelector('#cu-cancel')!.addEventListener('click', close);
    overlay.querySelector('#cu-submit')!.addEventListener('click', async () => {
      const username = (overlay.querySelector('#cu-username') as HTMLInputElement).value.trim();
      const email = (overlay.querySelector('#cu-email') as HTMLInputElement).value.trim();
      const password = (overlay.querySelector('#cu-password') as HTMLInputElement).value;
      const role = (overlay.querySelector('#cu-role') as HTMLSelectElement).value;
      const errorEl = overlay.querySelector('#cu-error') as HTMLElement;

      if (!username || !email || !password) {
        errorEl.textContent = t('admin:users.createModal.errorRequired');
        errorEl.style.display = 'block';
        return;
      }
      if (password.length < PASSWORD_MIN_LENGTH) {
        errorEl.textContent = t('admin:users.createModal.errorPasswordLength', {
          min: PASSWORD_MIN_LENGTH,
        });
        errorEl.style.display = 'block';
        return;
      }

      try {
        await ApiClient.post('/admin/users', {
          username,
          email,
          password,
          role,
        });
        close();
        this.notifications.success(t('admin:users.createModal.successMessage', { username }));
        await this.loadUsers();
      } catch (err: unknown) {
        errorEl.textContent = getErrorMessage(err);
        errorEl.style.display = 'block';
      }
    });
  }

  private showResetPasswordModal(userId: number, username: string): void {
    const { overlay, content, close } = createModal({
      ariaLabel: t('admin:users.resetPasswordModal.ariaLabel'),
      style: 'max-width:420px;',
      parent: document.getElementById('ui-overlay')!,
    });
    setHtml(
      content,
      `
      <h2 style="margin-bottom:12px;">${t('admin:users.resetPasswordModal.title')}</h2>
      <p style="color:var(--text-dim);font-size:14px;">${t('admin:users.resetPasswordModal.description', { username: escapeHtml(username) })}</p>
      <div style="margin-top:12px;">
        <label for="rp-password" style="color:var(--text-dim);font-size:13px;">${t('admin:users.resetPasswordModal.newPasswordLabel')}</label>
        <input type="password" class="admin-input" id="rp-password" placeholder="${escapeAttr(t('admin:users.resetPasswordModal.newPasswordPlaceholder', { min: PASSWORD_MIN_LENGTH }))}" style="margin-top:4px;">
      </div>
      <div style="margin-top:8px;">
        <label for="rp-confirm" style="color:var(--text-dim);font-size:13px;">${t('admin:users.resetPasswordModal.confirmPasswordLabel')}</label>
        <input type="password" class="admin-input" id="rp-confirm" placeholder="${escapeAttr(t('admin:users.resetPasswordModal.confirmPasswordPlaceholder'))}" style="margin-top:4px;">
      </div>
      <div id="rp-error" style="color:var(--danger);font-size:13px;margin-top:8px;display:none;"></div>
      <div class="modal-actions" style="margin-top:16px;">
        <button class="btn btn-secondary" id="rp-cancel">${t('admin:users.resetPasswordModal.cancel')}</button>
        <button class="btn btn-primary" id="rp-submit">${t('admin:users.resetPasswordModal.submit')}</button>
      </div>
    `,
    );

    overlay.querySelector('#rp-cancel')!.addEventListener('click', close);
    overlay.querySelector('#rp-submit')!.addEventListener('click', async () => {
      const password = (overlay.querySelector('#rp-password') as HTMLInputElement).value;
      const confirm = (overlay.querySelector('#rp-confirm') as HTMLInputElement).value;
      const errorEl = overlay.querySelector('#rp-error') as HTMLElement;

      if (!password) {
        errorEl.textContent = t('admin:users.resetPasswordModal.errorRequired');
        errorEl.style.display = 'block';
        return;
      }
      if (password.length < PASSWORD_MIN_LENGTH) {
        errorEl.textContent = t('admin:users.resetPasswordModal.errorPasswordLength', {
          min: PASSWORD_MIN_LENGTH,
        });
        errorEl.style.display = 'block';
        return;
      }
      if (password !== confirm) {
        errorEl.textContent = t('admin:users.resetPasswordModal.errorPasswordMismatch');
        errorEl.style.display = 'block';
        return;
      }

      try {
        await ApiClient.put(`/admin/users/${userId}/password`, { password });
        close();
        this.notifications.success(
          t('admin:users.resetPasswordModal.successMessage', { username }),
        );
      } catch (err: unknown) {
        errorEl.textContent = getErrorMessage(err);
        errorEl.style.display = 'block';
      }
    });
  }

  private showCleanupModal(): void {
    const { overlay, content, close } = createModal({
      ariaLabel: t('admin:users.cleanup.title'),
      style: 'max-width:480px;',
      parent: document.getElementById('ui-overlay')!,
    });

    let selectedType: 'unverified' | 'inactive' | 'deactivated' = 'unverified';
    let previewCount: number | null = null;
    // The days value the shown preview was computed for: execute sends exactly this one, and any
    // edit of the days input drops the preview (it re-read the input at execute time, so a
    // changed value could delete far more accounts than the preview had counted).
    let previewedDays: number | undefined;
    let daysValue = '';

    const resetPreview = () => {
      previewCount = null;
      previewedDays = undefined;
    };

    const renderModal = () => {
      const needsDays = selectedType !== 'deactivated';
      setHtml(
        content,
        `
        <h2 style="margin-bottom:8px;">${t('admin:users.cleanup.title')}</h2>
        <p style="color:var(--text-dim);font-size:13px;margin-bottom:16px;">${t('admin:users.cleanup.description')}</p>
        <div style="margin-bottom:12px;">
          <label style="color:var(--text-dim);font-size:13px;display:block;margin-bottom:6px;">${t('admin:users.cleanup.typeLabel')}</label>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="option-chip ${selectedType === 'unverified' ? 'active' : ''}" data-cleanup-type="unverified" title="${escapeAttr(t('admin:users.cleanup.typeUnverifiedDesc'))}">${t('admin:users.cleanup.typeUnverified')}</button>
            <button class="option-chip ${selectedType === 'inactive' ? 'active' : ''}" data-cleanup-type="inactive" title="${escapeAttr(t('admin:users.cleanup.typeInactiveDesc'))}">${t('admin:users.cleanup.typeInactive')}</button>
            <button class="option-chip ${selectedType === 'deactivated' ? 'active' : ''}" data-cleanup-type="deactivated" title="${escapeAttr(t('admin:users.cleanup.typeDeactivatedDesc'))}">${t('admin:users.cleanup.typeDeactivated')}</button>
          </div>
        </div>
        <div style="margin-bottom:12px;${needsDays ? '' : 'display:none;'}">
          <label for="cleanup-days" style="color:var(--text-dim);font-size:13px;">${t('admin:users.cleanup.daysLabel')}</label>
          <input type="number" class="admin-input" id="cleanup-days" min="1" value="${escapeAttr(daysValue)}" placeholder="${escapeAttr(t('admin:users.cleanup.daysPlaceholder'))}" style="margin-top:4px;width:120px;">
        </div>
        <div style="margin-bottom:12px;">
          <button class="btn btn-secondary btn-sm" id="cleanup-preview">${t('admin:users.cleanup.previewButton')}</button>
          <span id="cleanup-preview-result" style="margin-left:8px;font-size:13px;color:var(--text-dim);">${
            previewCount !== null
              ? previewCount > 0
                ? t('admin:users.cleanup.previewResult', { count: previewCount })
                : t('admin:users.cleanup.previewNone')
              : ''
          }</span>
        </div>
        ${
          previewCount && previewCount > 0
            ? `
          <div style="margin-bottom:12px;">
            <label style="color:var(--text-dim);font-size:13px;" for="cleanup-confirm-input">${t('admin:users.cleanup.confirmPrompt')}</label>
            <input type="text" class="admin-input" id="cleanup-confirm-input" placeholder="${escapeAttr(t('admin:users.cleanup.confirmPlaceholder'))}" aria-label="${escapeAttr(t('admin:users.cleanup.confirmAriaLabel'))}" style="margin-top:4px;width:160px;">
          </div>
        `
            : ''
        }
        <div id="cleanup-error" style="color:var(--danger);font-size:13px;margin-bottom:8px;display:none;"></div>
        <div class="modal-actions" style="margin-top:16px;">
          <button class="btn btn-secondary" id="cleanup-cancel">${t('admin:users.cleanup.cancel')}</button>
          ${
            previewCount && previewCount > 0
              ? `<button class="btn-danger" style="padding:8px 16px;font-size:14px;opacity:0.5;" id="cleanup-execute" disabled>${t('admin:users.cleanup.deleteButton', { count: previewCount })}</button>`
              : ''
          }
        </div>
      `,
      );

      // Type chip selection
      overlay.querySelectorAll('[data-cleanup-type]').forEach((chip) => {
        chip.addEventListener('click', () => {
          selectedType = (chip as HTMLElement).dataset.cleanupType as typeof selectedType;
          resetPreview();
          renderModal();
        });
      });

      // A new days value invalidates the preview: hide the confirm step until it is re-run.
      const daysField = overlay.querySelector('#cleanup-days') as HTMLInputElement | null;
      daysField?.addEventListener('input', () => {
        daysValue = daysField.value;
        if (previewCount === null) return;
        resetPreview();
        renderModal();
        overlay.querySelector<HTMLInputElement>('#cleanup-days')?.focus();
      });

      // Preview
      overlay.querySelector('#cleanup-preview')?.addEventListener('click', async () => {
        const errorEl = overlay.querySelector('#cleanup-error') as HTMLElement;
        const needsDaysNow = selectedType !== 'deactivated';
        const daysInput = overlay.querySelector('#cleanup-days') as HTMLInputElement | null;
        const days = daysInput ? parseInt(daysInput.value) : undefined;

        if (needsDaysNow && (!days || days < 1)) {
          errorEl.textContent = t('admin:users.cleanup.errorDaysRequired');
          errorEl.style.display = 'block';
          return;
        }
        errorEl.style.display = 'none';

        if (daysInput) daysValue = daysInput.value;
        const requestedType = selectedType;
        const requestedDays = daysValue;
        try {
          const body: { type: typeof selectedType; days?: number } = { type: selectedType };
          if (needsDaysNow) body.days = days;
          const result = await ApiClient.post<{ count: number }>(
            '/admin/users/cleanup/preview',
            body,
          );
          // The form changed while the preview was loading: that count is for other inputs.
          if (selectedType !== requestedType || daysValue !== requestedDays) return;
          previewCount = result.count;
          previewedDays = body.days;
          renderModal();
        } catch (err: unknown) {
          errorEl.textContent = getErrorMessage(err);
          errorEl.style.display = 'block';
        }
      });

      // Confirm input enables execute button
      const confirmInput = overlay.querySelector(
        '#cleanup-confirm-input',
      ) as HTMLInputElement | null;
      const executeBtn = overlay.querySelector('#cleanup-execute') as HTMLButtonElement | null;
      if (confirmInput && executeBtn) {
        confirmInput.addEventListener('input', () => {
          const matches = confirmInput.value === 'DELETE';
          executeBtn.disabled = !matches;
          executeBtn.style.opacity = matches ? '1' : '0.5';
        });

        executeBtn.addEventListener('click', async () => {
          const errorEl = overlay.querySelector('#cleanup-error') as HTMLElement;
          if (selectedType !== 'deactivated' && previewedDays === undefined) return;

          try {
            const body: { type: typeof selectedType; days?: number } = { type: selectedType };
            if (selectedType !== 'deactivated') body.days = previewedDays;
            const result = await ApiClient.post<{ deleted: number }>(
              '/admin/users/cleanup/execute',
              body,
            );
            close();
            this.notifications.success(
              t('admin:users.cleanup.success', { deleted: result.deleted }),
            );
            await this.loadUsers();
          } catch (err: unknown) {
            errorEl.textContent = getErrorMessage(err);
            errorEl.style.display = 'block';
          }
        });
      }

      // Close handler
      overlay.querySelector('#cleanup-cancel')?.addEventListener('click', close);
    };

    renderModal();
  }

  private async doRoleChange(userId: number, role: UserRole): Promise<boolean> {
    try {
      await ApiClient.put(`/admin/users/${userId}/role`, { role });
    } catch (err: unknown) {
      this.notifications.error(getErrorMessage(err));
      return false;
    }
    this.notifications.success(
      t('admin:users.roleChangeSuccess', {
        role: t(`admin:users.roles.${role}`, { defaultValue: role }),
      }),
    );
    await this.loadUsers();
    return true;
  }

  private async doDeactivate(userId: number, deactivated: boolean): Promise<void> {
    try {
      await ApiClient.put(`/admin/users/${userId}/deactivate`, { deactivated });
      this.notifications.success(
        deactivated ? t('admin:users.deactivateSuccess') : t('admin:users.reactivateSuccess'),
      );
      await this.loadUsers();
    } catch (err: unknown) {
      this.notifications.error(getErrorMessage(err));
    }
  }

  private async doRevokeSessions(userId: number): Promise<void> {
    try {
      await ApiClient.post(`/admin/users/${userId}/revoke-sessions`, {});
      this.notifications.success(t('admin:users.revokeSessionsSuccess'));
    } catch (err: unknown) {
      this.notifications.error(getErrorMessage(err));
    }
  }

  private showResetTotpModal(userId: number, username: string): void {
    const { overlay, content, close } = createModal({
      ariaLabel: t('admin:users.resetTotpModal.ariaLabel'),
      style: 'max-width:420px;',
      parent: document.getElementById('ui-overlay')!,
    });
    setHtml(
      content,
      `
      <h2 style="margin-bottom:12px;color:var(--warning);">${t('admin:users.resetTotpModal.title')}</h2>
      <p style="color:var(--text-dim);font-size:14px;">${t('admin:users.resetTotpModal.description', { username: escapeHtml(username) })}</p>
      <div class="modal-actions" style="margin-top:16px;">
        <button class="btn btn-secondary" id="reset-totp-cancel">${t('admin:users.resetTotpModal.cancel')}</button>
        <button class="btn-warn" style="padding:8px 16px;font-size:14px;" id="reset-totp-confirm">${t('admin:users.resetTotpModal.confirm')}</button>
      </div>
    `,
    );

    overlay.querySelector('#reset-totp-cancel')!.addEventListener('click', close);
    overlay.querySelector('#reset-totp-confirm')!.addEventListener('click', async () => {
      close();
      await this.doResetTotp(userId);
    });
  }

  private async doResetTotp(userId: number): Promise<void> {
    try {
      await ApiClient.post(`/admin/users/${userId}/reset-totp`, {});
      this.notifications.success(t('admin:users.resetTotpSuccess'));
      await this.loadUsers();
    } catch (err: unknown) {
      this.notifications.error(getErrorMessage(err));
    }
  }

  private async doDelete(userId: number): Promise<void> {
    try {
      await ApiClient.delete(`/admin/users/${userId}`);
      this.notifications.success(t('admin:users.deleteSuccess'));
      await this.loadUsers();
    } catch (err: unknown) {
      this.notifications.error(getErrorMessage(err));
    }
  }

  private statusBadge(u: AdminUserRow): string {
    if (u.is_deactivated)
      return `<span class="badge badge-deactivated">${t('admin:users.statusDeactivated')}</span>`;
    return `<span class="badge badge-active">${t('admin:users.statusActive')}</span>`;
  }
}
