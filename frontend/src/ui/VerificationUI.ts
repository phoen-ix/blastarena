import { type AuthManager } from '../network/AuthManager';
import { ApiClient } from '../network/ApiClient';
import { type NotificationUI } from './NotificationUI';
import { getErrorMessage } from '@blast-arena/shared';
import { t, i18n } from '../i18n';
import { escapeHtml, setHtml } from '../utils/html';

export class VerificationUI {
  private overlay: HTMLElement;
  private authManager: AuthManager;
  private notifications: NotificationUI;
  private onVerified: () => void;
  private checkInterval: ReturnType<typeof setInterval> | null = null;
  private resendCount = 0;
  private readonly maxResends = 3;
  private countdownInterval: ReturnType<typeof setInterval> | null = null;

  constructor(authManager: AuthManager, notifications: NotificationUI, onVerified: () => void) {
    this.authManager = authManager;
    this.notifications = notifications;
    this.onVerified = onVerified;
    this.overlay = document.createElement('div');
    this.overlay.className = 'auth-overlay';
  }

  show(): void {
    this.render();
    document.body.appendChild(this.overlay);
    this.startPolling();
  }

  /**
   * Stop the 15 s refresh-token poll and remove the overlay. Without this the poll outlived every
   * exit path except logout (scene shutdown, a successful check, an auto-login on a later visit)
   * and kept rotating the refresh token for as long as the tab stayed open. (audit C7)
   */
  destroy(): void {
    this.stopPolling();
    this.overlay.remove();
  }

  private render(): void {
    const user = this.authManager.getUser();
    setHtml(
      this.overlay,
      `
      <div class="auth-container" style="max-width:440px;">
        <div class="auth-header">
          <h1><span style="color:var(--text)">${t('auth:verification.title')}</span> <span style="color:var(--primary)">${t('auth:verification.titleAccent')}</span></h1>
        </div>
        <div class="auth-form" style="text-align:center;">
          <p style="color:var(--text);margin-bottom:var(--sp-4);line-height:1.6;">
            ${t('auth:verification.message')}
          </p>
          <p style="color:var(--text-dim);font-size:13px;margin-bottom:var(--sp-6);">
            ${t('auth:verification.checkSpam')}
          </p>
          <div style="display:flex;flex-direction:column;gap:var(--sp-3);align-items:center;">
            <div style="display:flex;gap:var(--sp-2);width:100%;">
              <input type="email" id="verify-email-input" class="input" style="flex:1;" aria-label="${t('auth:register.email')}"
                placeholder="${t('auth:verification.emailPlaceholder')}" />
              <button id="resend-btn" class="btn btn-secondary">
                ${t('auth:verification.resend')}
              </button>
            </div>
            <button id="check-verified-btn" class="btn btn-primary" style="width:100%;">
              ${t('auth:verification.checkStatus')}
            </button>
            <button id="logout-btn" class="btn btn-ghost" style="width:100%;">
              ${t('auth:verification.logout')}
            </button>
          </div>
          <div id="verify-status" style="margin-top:var(--sp-3);font-size:13px;min-height:20px;"></div>
          ${user ? `<p style="color:var(--text-muted);font-size:12px;margin-top:var(--sp-4);">${escapeHtml(t('auth:verification.loggedInAs', { username: user.username }))}</p>` : ''}
        </div>
      </div>
    `,
    );

    this.overlay.querySelector('#resend-btn')!.addEventListener('click', () => this.handleResend());
    this.overlay
      .querySelector('#check-verified-btn')!
      .addEventListener('click', () => this.checkVerification());
    this.overlay.querySelector('#logout-btn')!.addEventListener('click', () => this.handleLogout());
  }

  private async handleResend(): Promise<void> {
    if (this.resendCount >= this.maxResends) return;

    const emailInput = this.overlay.querySelector('#verify-email-input') as HTMLInputElement;
    const email = emailInput.value.trim();
    const statusEl = this.overlay.querySelector('#verify-status')!;
    const btn = this.overlay.querySelector('#resend-btn') as HTMLButtonElement;

    if (!email) {
      setHtml(statusEl, `<span class="text-danger">${t('auth:verification.enterEmail')}</span>`);
      return;
    }

    btn.disabled = true;
    try {
      const resp = await ApiClient.post<{ remainingResends: number }>(
        '/auth/resend-verification',
        { email },
        true,
      );
      this.resendCount++;
      const remaining = resp.remainingResends ?? this.maxResends - this.resendCount;
      setHtml(statusEl, `<span class="text-success">${t('auth:verification.resent')}</span>`);
      if (remaining <= 0) {
        this.startResendCountdown(btn, true);
      } else {
        this.startResendCountdown(btn, false);
      }
    } catch (err: unknown) {
      // By code, not by matching the server's English message.
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'RESEND_LIMIT_REACHED') {
        this.resendCount = this.maxResends;
        btn.textContent = t('auth:verification.resendLimitReached');
      } else {
        const msg =
          typeof code === 'string' && i18n.exists(`errors:${code}`)
            ? t(`errors:${code}`)
            : getErrorMessage(err);
        setHtml(statusEl, `<span class="text-danger">${escapeHtml(msg)}</span>`);
        btn.disabled = false;
      }
    }
  }

  private startResendCountdown(btn: HTMLButtonElement, isFinalResend: boolean): void {
    let remaining = 120;
    btn.textContent = t('auth:verification.resendCountdown', { seconds: remaining });
    this.countdownInterval = setInterval(() => {
      remaining--;
      if (remaining <= 0) {
        if (this.countdownInterval) {
          clearInterval(this.countdownInterval);
          this.countdownInterval = null;
        }
        if (isFinalResend) {
          btn.textContent = t('auth:verification.resendLimitReached');
        } else {
          btn.disabled = false;
          btn.textContent = t('auth:verification.resend');
        }
      } else {
        btn.textContent = t('auth:verification.resendCountdown', { seconds: remaining });
      }
    }, 1000);
  }

  private async checkVerification(): Promise<void> {
    const statusEl = this.overlay.querySelector('#verify-status')!;
    const btn = this.overlay.querySelector('#check-verified-btn') as HTMLButtonElement;

    btn.disabled = true;
    btn.textContent = t('auth:verification.checking');

    try {
      const refreshed = await this.authManager.refresh();
      if (!refreshed) {
        setHtml(
          statusEl,
          `<span class="text-danger">${t('auth:verification.sessionExpired')}</span>`,
        );
        return;
      }

      const user = this.authManager.getUser();
      if (user?.emailVerified) {
        this.stopPolling();
        this.notifications.success(t('auth:verification.verified'));
        this.overlay.remove();
        this.onVerified();
      } else {
        setHtml(statusEl, `<span class="text-warning">${t('auth:verification.notYet')}</span>`);
      }
    } catch {
      setHtml(statusEl, `<span class="text-danger">${t('auth:verification.checkFailed')}</span>`);
    } finally {
      btn.disabled = false;
      btn.textContent = t('auth:verification.checkStatus');
    }
  }

  private async handleLogout(): Promise<void> {
    this.stopPolling();
    await this.authManager.logout();
    this.overlay.remove();
    window.location.reload();
  }

  /** Poll every 15s to auto-detect verification */
  private startPolling(): void {
    if (this.checkInterval) return;
    this.checkInterval = setInterval(async () => {
      try {
        const refreshed = await this.authManager.refresh();
        if (refreshed) {
          const user = this.authManager.getUser();
          if (user?.emailVerified) {
            this.stopPolling();
            this.notifications.success(t('auth:verification.verified'));
            this.overlay.remove();
            this.onVerified();
          }
        }
      } catch {
        // Ignore polling errors
      }
    }, 15000);
  }

  private stopPolling(): void {
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }
    if (this.countdownInterval) {
      clearInterval(this.countdownInterval);
      this.countdownInterval = null;
    }
  }
}
