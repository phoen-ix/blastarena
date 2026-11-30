import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';

/**
 * The eight staff and admin socket events, emitted by every kind of person over a real
 * Socket.io connection - through the real connect middleware, which reads the role from the
 * database. The role checks were only ever read as source text (socket-audit-fixes.test.ts);
 * no user or moderator socket had emitted one (test audit 2026-11-22).
 *
 * An admin's socket opened before the account was deactivated, deleted or demoted, or its password
 * reset or changed, kept its role and events until it reconnected, and its token opened new ones
 * for the rest of its 15 minutes (owner decision X2). So did one from before the admin's Revoke
 * Sessions or Revoke All (owner decision, 2026-11-22).
 */

const SECRET = vi.hoisted(() => {
  const secret = 'walk-secret-not-a-secret-aaaaaaaaaaaaaaaaaa';
  process.env.JWT_SECRET = secret;
  process.env.DB_PASSWORD = 'unused';
  process.env.EMAIL_PEPPER = 'walk-pepper-not-a-secret-aaaaaaaaaaaaaaaaaa';
  process.env.TOTP_ENCRYPTION_KEY = '0'.repeat(64);
  return secret;
});

const PEOPLE = vi.hoisted(
  () =>
    ({
      user: { id: 1, token: 'user', row: { role: 'user', is_deactivated: 0 } },
      moderator: { id: 2, token: 'moderator', row: { role: 'moderator', is_deactivated: 0 } },
      admin: { id: 3, token: 'admin', row: { role: 'admin', is_deactivated: 0 } },
      demotedAdmin: { id: 4, token: 'admin', row: { role: 'user', is_deactivated: 0 } },
      deactivatedAdmin: { id: 5, token: 'admin', row: { role: 'admin', is_deactivated: 1 } },
      deletedAdmin: { id: 6, token: 'admin', row: null },
      // Signed in a minute before the change that the last test makes.
      tokenBeforeChange: { id: 7, token: 'admin', row: { role: 'admin', is_deactivated: 0 } },
      // Signed in a minute before an admin's Revoke Sessions for them, and before Revoke All.
      tokenBeforeRevoke: { id: 8, token: 'admin', row: { role: 'admin', is_deactivated: 0 } },
      tokenBeforeRevokeAll: { id: 9, token: 'admin', row: { role: 'admin', is_deactivated: 0 } },
    }) as Record<string, { id: number; token: string; row: object | null }>,
);

vi.mock('../../../backend/src/db/connection', () => ({
  query: vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.includes('FROM users WHERE id = ?')) {
      const entry = Object.entries(PEOPLE).find(([, p]) => p.id === params?.[0]);
      return entry?.[1].row ? [{ ...entry[1].row, username: entry[0], email_verified: 1 }] : [];
    }
    return [];
  }),
  execute: vi.fn(async () => ({ affectedRows: 0, insertId: 0 })),
}));
// Redis as a key-value store, for the revocation mark.
vi.mock('../../../backend/src/db/redis', () => {
  const store = new Map<string, string>();
  const redis = {
    get: async (key: string) => store.get(key) ?? null,
    mget: async (...keys: string[]) => keys.map((key) => store.get(key) ?? null),
    set: async (key: string, value: unknown) => void store.set(key, String(value)),
  };
  return { getRedis: () => redis };
});
vi.mock('../../../backend/src/utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../backend/src/game/registry', () => ({
  setRegistry: vi.fn(),
  getSimulationManager: () => ({
    startBatch: vi.fn(),
    cancelBatch: () => false,
    getBatch: () => undefined,
    cleanup: vi.fn(),
  }),
  getCampaignGameManager: vi.fn(),
  getIO: vi.fn(),
}));
vi.mock('../../../backend/src/game/OpenWorldManager', () => ({
  openWorldManager: { init: vi.fn(async () => {}), shutdown: vi.fn(async () => {}) },
}));
vi.mock('../../../backend/src/services/settings', () => ({
  isOpenWorldGuestAccessEnabled: vi.fn(async () => true),
  getSetting: vi.fn(async () => null),
}));
vi.mock('../../../backend/src/services/admin-audit', () => ({ logAdminAction: vi.fn() }));
vi.mock('../../../backend/src/services/presence', () => ({
  setPresenceBatch: vi.fn(async () => {}),
  refreshPresenceBatch: vi.fn(async () => {}),
}));
vi.mock('../../../backend/src/services/party', () => ({
  getPlayerParty: vi.fn(async () => null),
  touchParties: vi.fn(async () => {}),
}));
vi.mock('../../../backend/src/services/lobby', () => ({
  getPlayerRoom: vi.fn(async () => null),
  getRoom: vi.fn(async () => null),
}));
vi.mock('../../../backend/src/handlers/friendHandlers', () => ({
  setupFriendHandlers: vi.fn(),
  notifyFriendsOnline: vi.fn(),
  notifyFriendsOffline: vi.fn(),
  cleanupFriendLimiters: vi.fn(),
}));
vi.mock('../../../backend/src/handlers/partyHandlers', () => ({
  setupPartyHandlers: vi.fn(),
  schedulePartyLeave: vi.fn(),
  cleanupPartyLimiters: vi.fn(),
}));
vi.mock('../../../backend/src/handlers/lobbyHandlers', () => ({
  setupLobbyHandlers: vi.fn(),
  cleanupLobbyLimiters: vi.fn(),
}));
vi.mock('../../../backend/src/handlers/dmHandlers', () => ({
  setupDMHandlers: vi.fn(),
  cleanupDMLimiters: vi.fn(),
}));

import jwt from 'jsonwebtoken';
import { io as connect, type Socket } from 'socket.io-client';
import { loadConfig } from '../../../backend/src/config';
import { createSocketServer } from '../../../backend/src/socket';
import { getIO } from '../../../backend/src/game/registry';
import { revokeAccess } from '../../../backend/src/services/auth';
import { revokeAllSessions, revokeUserSessions } from '../../../backend/src/services/admin';

type Person = 'guest' | keyof typeof PEOPLE;
const PERSONS: Person[] = ['guest', ...(Object.keys(PEOPLE) as (keyof typeof PEOPLE)[])];
/** Turned away at the door, or kept for the revocation tests at the end. */
const NOT_WALKED: Person[] = [
  'deactivatedAdmin',
  'deletedAdmin',
  'tokenBeforeChange',
  'tokenBeforeRevoke',
  'tokenBeforeRevokeAll',
];
/** A minute before the tests start, in seconds. */
const EARLY_IAT = Math.floor(Date.now() / 1000) - 60;

/** The events with an answer, and who each is for. admin:unspectate has none: below. */
const EVENTS: [event: string, payload: unknown, forWhom: 'staff' | 'admin'][] = [
  ['admin:kick', { roomCode: 'ABCDEF', userId: 1 }, 'staff'],
  ['admin:spectate', { roomCode: 'ABCDEF' }, 'staff'],
  ['admin:roomMessage', { roomCode: 'ABCDEF', message: 'hi' }, 'staff'],
  ['admin:closeRoom', { roomCode: 'ABCDEF' }, 'admin'],
  ['sim:start', {}, 'admin'],
  ['sim:cancel', { batchId: 'sim_1' }, 'admin'],
  ['sim:spectate', { batchId: 'sim_1' }, 'admin'],
];
const REFUSALS = ['Insufficient permissions', 'Admin access required', 'Sign in to use this feature'];

const allowed = (person: Person, forWhom: 'staff' | 'admin') =>
  person === 'admin' || (forWhom === 'staff' && person === 'moderator');

describe('privileged socket events, as each person', () => {
  let server: http.Server;
  let io: ReturnType<typeof createSocketServer>;
  let base: string;

  function socketOf(person: Person, early = person.startsWith('tokenBefore')): Promise<Socket | string> {
    const auth =
      person === 'guest'
        ? { guest: true }
        : {
            // The token still says admin for the demoted, deactivated and deleted admin.
            token: jwt.sign(
              {
                userId: PEOPLE[person].id,
                username: person,
                role: PEOPLE[person].token,
                typ: 'access',
                iat: early ? EARLY_IAT : Math.floor(Date.now() / 1000),
              },
              SECRET,
              { expiresIn: '15m' },
            ),
          };
    return new Promise((resolve) => {
      const s = connect(base, { auth, transports: ['websocket'], reconnection: false });
      s.once('connect', () => {
        resolve(s);
      });
      s.once('connect_error', (err) => {
        resolve(err.message);
      });
    });
  }

  beforeAll(async () => {
    loadConfig();
    server = http.createServer();
    io = createSocketServer(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await io.close();
  });

  it('turns away the deactivated and the deleted admin at the door', async () => {
    expect(await socketOf('deactivatedAdmin')).toBe('Account deactivated');
    expect(await socketOf('deletedAdmin')).toBe('User not found');
  });

  it('answers each event for the people it is for and refuses everyone else', async () => {
    const wrong: string[] = [];
    for (const person of PERSONS.filter((p) => !NOT_WALKED.includes(p))) {
      const s = (await socketOf(person)) as Socket;
      for (const [event, payload, forWhom] of EVENTS) {
        const ack = await s.timeout(5_000).emitWithAck(event, payload);
        const refused = REFUSALS.includes(ack?.error);
        if (refused === allowed(person, forWhom)) {
          wrong.push(`${event} as ${person}: ${JSON.stringify(ack)}`);
        }
      }
      s.disconnect();
    }
    expect(wrong).toEqual([]);
  });

  it('admin:unspectate takes staff out of a watched room, and nobody else', async () => {
    const wrong: string[] = [];
    for (const person of PERSONS.filter((p) => !NOT_WALKED.includes(p))) {
      const s = (await socketOf(person)) as Socket;
      io.in(s.id!).socketsJoin('room:ABCDEF');
      s.emit('admin:unspectate', { roomCode: 'ABCDEF' });
      // Events are handled in order: once this one is answered, the one before it is done.
      await s.timeout(5_000).emitWithAck('sim:cancel', { batchId: 'x' });
      const stillIn = (await io.in('room:ABCDEF').fetchSockets()).some((x) => x.id === s.id);
      if (stillIn === allowed(person, 'staff')) wrong.push(`${person}: still in = ${stillIn}`);
      s.disconnect();
    }
    expect(wrong).toEqual([]);
  });

  it('a change closes the sockets opened before it, and their token opens no other', async () => {
    const s = (await socketOf('tokenBeforeChange')) as Socket;
    const closed = new Promise((resolve) => s.once('disconnect', resolve));
    vi.mocked(getIO).mockReturnValue(io as never);

    await revokeAccess(PEOPLE.tokenBeforeChange.id);

    expect(await closed).toBe('io server disconnect');
    expect(await socketOf('tokenBeforeChange')).toBe('Invalid token');
  });

  it("an admin's Revoke Sessions closes the sockets opened before it, and their token opens no other", async () => {
    const s = (await socketOf('tokenBeforeRevoke')) as Socket;
    const closed = new Promise((resolve) => s.once('disconnect', resolve));
    vi.mocked(getIO).mockReturnValue(io as never);

    await revokeUserSessions(PEOPLE.admin.id, PEOPLE.tokenBeforeRevoke.id);

    expect(await closed).toBe('io server disconnect');
    expect(await socketOf('tokenBeforeRevoke')).toBe('Invalid token');
  });

  // Last: from here on every token issued before it is refused, but the admin's.
  it('Revoke All closes the sockets opened before it, and only the admin who pressed it opens another', async () => {
    const s = (await socketOf('tokenBeforeRevokeAll')) as Socket;
    const closed = new Promise((resolve) => s.once('disconnect', resolve));
    vi.mocked(getIO).mockReturnValue(io as never);

    await revokeAllSessions(PEOPLE.admin.id);

    expect(await closed).toBe('io server disconnect');
    expect(await socketOf('tokenBeforeRevokeAll')).toBe('Invalid token');
    const admins = await socketOf('admin', true);
    expect(typeof admins).not.toBe('string');
    (admins as Socket).disconnect();
  });
});
