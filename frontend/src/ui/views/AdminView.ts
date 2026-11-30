import { type ILobbyView, type ViewDeps } from './types';
import { AdminUI } from '../AdminUI';

export class AdminView implements ILobbyView {
  readonly viewId = 'admin';

  private panel: AdminUI;

  constructor(deps: ViewDeps, options?: Record<string, unknown>) {
    const initialTab = typeof options?.initialTab === 'string' ? options.initialTab : undefined;
    const initialView =
      options?.initialView && typeof options.initialView === 'object'
        ? (options.initialView as Record<string, unknown>)
        : undefined;
    this.panel = new AdminUI(
      deps.socketClient,
      deps.authManager,
      deps.notifications,
      initialTab,
      initialView,
    );
  }

  async render(container: HTMLElement): Promise<void> {
    await this.panel.renderEmbedded(container);
  }

  destroy(): void {
    this.panel.destroy();
  }
}
