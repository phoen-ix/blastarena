import { type SocketClient } from '../../network/SocketClient';
import { type AuthManager } from '../../network/AuthManager';
import { type NotificationUI } from '../NotificationUI';

export interface ILobbyView {
  readonly viewId: string;
  getHeaderActions?(): string;
  render(container: HTMLElement): Promise<void>;
  destroy(): void;
}

export interface ViewDeps {
  socketClient: SocketClient;
  authManager: AuthManager;
  notifications: NotificationUI;
}
