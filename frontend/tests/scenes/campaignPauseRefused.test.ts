import { describe, it, expect, vi } from 'vitest';

/**
 * A campaign pause or resume the server refuses (more than 5 presses a second, the level just
 * ended) used to be dropped without a word: the press did nothing. The refusal now says so, and
 * the level stays as it was.
 */

vi.mock('phaser', () => ({
  default: {
    Scene: class {
      constructor(_config?: unknown) {}
    },
  },
}));
vi.mock('../../src/i18n', () => ({ i18n: { language: 'en' }, t: (key: string) => key }));
vi.mock('../../src/game/Settings', () => ({
  getSettings: () => ({ animations: false, particles: false, minimap: false, lobbyChat: false }),
}));

import { GameScene } from '../../src/scenes/GameScene';

function campaignScene(paused: boolean, success: boolean) {
  const notifications = { error: vi.fn() };
  const scene = new GameScene() as unknown as Record<string, unknown>;
  Object.assign(scene, {
    registry: { get: (key: string) => (key === 'notifications' ? notifications : undefined) },
    socketClient: {
      emit: (_event: string, ack: (res: { success: boolean }) => void) => {
        ack({ success });
      },
    },
    campaignMode: true,
    paused,
    lastGameState: { status: 'playing' },
    showPauseOverlay: vi.fn(),
    hidePauseOverlay: vi.fn(),
  });
  return { scene, notifications };
}

describe('campaign pause and resume', () => {
  it.each([
    ['pauseCampaign', false, 'ui:game.pauseRefused'],
    ['resumeCampaign', true, 'ui:game.resumeRefused'],
  ] as const)('%s: a refusal is shown, the level stays as it was', (method, paused, message) => {
    const { scene, notifications } = campaignScene(paused, false);
    (scene[method] as () => void).call(scene);

    expect(notifications.error).toHaveBeenCalledWith(message);
    expect(scene.paused).toBe(paused);
    expect(scene.showPauseOverlay).not.toHaveBeenCalled();
    expect(scene.hidePauseOverlay).not.toHaveBeenCalled();
  });

  it.each([
    ['pauseCampaign', false, 'showPauseOverlay'],
    ['resumeCampaign', true, 'hidePauseOverlay'],
  ] as const)('%s: an answered press says nothing and switches', (method, paused, overlay) => {
    const { scene, notifications } = campaignScene(paused, true);
    (scene[method] as () => void).call(scene);

    expect(notifications.error).not.toHaveBeenCalled();
    expect(scene.paused).toBe(!paused);
    expect(scene[overlay]).toHaveBeenCalled();
  });
});
