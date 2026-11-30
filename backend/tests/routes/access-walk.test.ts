import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';

/**
 * Every staff and admin route the app serves, called as every kind of person the app knows -
 * through the real authMiddleware, staffMiddleware and adminOnlyMiddleware.
 *
 * The route tests call handlers off `router.stack` with those three mocked to next(), and the
 * check that each admin route carries adminOnlyMiddleware was a hand list that covered 55 of 105
 * (test audit 2026-11-22). This walk takes the routes from the routers registerRoutes mounts, so a
 * route added tomorrow is walked tomorrow, and the people side by side show the refused one next
 * to the one let through.
 *
 * Only the role lookup is answered; every other query returns nothing, so a handler that is let
 * through may fail behind the gate - the walk only asks whether the gate let the person in.
 *
 * Every route that needs a sign-in, the players' too, is also called with a token issued before
 * an admin deactivated, deleted or demoted the account or its password was reset or changed: it
 * kept working for the rest of its 15 minutes (owner decision X2, 2026-11-22). So did one issued
 * before the admin's Revoke Sessions for that user or Revoke All (owner decision, 2026-11-22).
 */

const SECRET = vi.hoisted(() => {
  const secret = 'walk-secret-not-a-secret-aaaaaaaaaaaaaaaaaa';
  process.env.JWT_SECRET = secret;
  process.env.DB_PASSWORD = 'unused';
  process.env.EMAIL_PEPPER = 'walk-pepper-not-a-secret-aaaaaaaaaaaaaaaaaa';
  process.env.TOTP_ENCRYPTION_KEY = '0'.repeat(64);
  return secret;
});

/** The people, by user id: their role in the token and their row in the database. */
const PEOPLE = vi.hoisted(
  () =>
    ({
      user: { id: 1, token: 'user', row: { role: 'user', is_deactivated: 0 } },
      moderator: { id: 2, token: 'moderator', row: { role: 'moderator', is_deactivated: 0 } },
      admin: { id: 3, token: 'admin', row: { role: 'admin', is_deactivated: 0 } },
      demotedAdmin: { id: 4, token: 'admin', row: { role: 'user', is_deactivated: 0 } },
      deactivatedAdmin: { id: 5, token: 'admin', row: { role: 'admin', is_deactivated: 1 } },
      deletedAdmin: { id: 6, token: 'admin', row: null },
      // An admin whose token was issued before the change (revokeAccess in beforeAll); the
      // database lets them in, so only the revocation can refuse them.
      tokenBeforeChange: { id: 7, token: 'admin', row: { role: 'admin', is_deactivated: 0 } },
      // Admins whose token was issued before an admin's Revoke Sessions for them, before Revoke
      // All, and the admin who pressed Revoke All, whose own sessions it keeps.
      tokenBeforeRevoke: { id: 8, token: 'admin', row: { role: 'admin', is_deactivated: 0 } },
      tokenBeforeRevokeAll: { id: 9, token: 'admin', row: { role: 'admin', is_deactivated: 0 } },
      revokingAdmin: { id: 10, token: 'admin', row: { role: 'admin', is_deactivated: 0 } },
    }) as Record<string, { id: number; token: string; row: object | null }>,
);

vi.mock('../../../backend/src/db/connection', () => ({
  query: vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.startsWith('SELECT role, is_deactivated FROM users WHERE id = ?')) {
      const person = Object.values(PEOPLE).find((p) => p.id === params?.[0]);
      return person?.row ? [person.row] : [];
    }
    // Revoke Sessions asks whether the user exists.
    if (sql.startsWith('SELECT id FROM users WHERE id = ?')) return [{ id: params?.[0] }];
    return [];
  }),
  execute: vi.fn(async () => ({ affectedRows: 0, insertId: 0 })),
  withTransaction: vi.fn(async () => undefined),
  createPool: vi.fn(async () => undefined),
  getPool: vi.fn(() => ({})),
}));
// Redis as a key-value store, for the revocation mark. The rate limiters' counter stays at one:
// a limit tripped by the walk itself would answer before the gate it asks about.
vi.mock('../../../backend/src/db/redis', () => {
  const store = new Map<string, string>();
  const redis = {
    get: async (key: string) => store.get(key) ?? null,
    mget: async (...keys: string[]) => keys.map((key) => store.get(key) ?? null),
    set: async (key: string, value: unknown) => void store.set(key, String(value)),
    eval: async () => 1,
  };
  return { getRedis: vi.fn(() => redis), createRedisClient: vi.fn(async () => undefined) };
});

import express, { type Router } from 'express';
import jwt from 'jsonwebtoken';
import { loadConfig } from '../../../backend/src/config';
import { registerRoutes } from '../../../backend/src/routes';
import { errorHandler } from '../../../backend/src/middleware/errorHandler';
import { adminOnlyMiddleware, staffMiddleware } from '../../../backend/src/middleware/admin';
import { revokeAccess } from '../../../backend/src/services/auth';
import { revokeAllSessions, revokeUserSessions } from '../../../backend/src/services/admin';

/** What moderators may do (docs/admin-guide.md, "Roles and what they unlock"): read the user
 * list, matches and replays, list rooms, read the staff docs. Everything else behind the staff
 * gate is admin-only. */
const STAFF_ROUTES = [
  'GET /api/admin/users',
  'GET /api/admin/matches',
  'GET /api/admin/matches/:id',
  'GET /api/admin/rooms',
  'GET /api/admin/replays',
  'GET /api/admin/replays/:matchId',
  'GET /api/admin/campaign-replays',
  'GET /api/admin/campaign-replays/:sessionId',
  'GET /api/docs/admin/:filename',
];

/** Under /api/admin but open to everyone, each read by players or the sign-in page. */
const PUBLIC_ADMIN_ROUTES = [
  'GET /api/admin/settings/public',
  'GET /api/admin/settings/registration_enabled',
  'GET /api/admin/settings/recordings_enabled',
  'GET /api/admin/settings/spectator_actions_enabled',
  'GET /api/admin/settings/open_world/status',
  'GET /api/admin/settings/game_defaults',
  'GET /api/admin/ai/active',
  'GET /api/admin/announcements/banner',
  'GET /api/admin/settings/party_chat_mode',
  'GET /api/admin/settings/lobby_chat_mode',
  'GET /api/admin/settings/dm_mode',
  'GET /api/admin/settings/emote_mode',
  'GET /api/admin/settings/spectator_chat_mode',
  'GET /api/admin/settings/xp_multiplier',
  'GET /api/admin/settings/default_theme',
  'GET /api/admin/settings/default_art_style',
  'GET /api/admin/settings/imprint',
  'GET /api/admin/settings/display_github',
];

type Person = 'anonymous' | keyof typeof PEOPLE;
const PERSONS: Person[] = ['anonymous', ...(Object.keys(PEOPLE) as (keyof typeof PEOPLE)[])];
/** Who calls the routes outside the staff walk: the token decides there, not the role. */
const BEARERS: Person[] = [
  'anonymous',
  'user',
  'tokenBeforeChange',
  'tokenBeforeRevoke',
  'tokenBeforeRevokeAll',
  'revokingAdmin',
];
/** Their tokens were issued before the walk's revocations. */
const EARLY: Person[] = [
  'tokenBeforeChange',
  'tokenBeforeRevoke',
  'tokenBeforeRevokeAll',
  'revokingAdmin',
];
/** A minute before the walk starts, in seconds. */
const EARLY_IAT = Math.floor(Date.now() / 1000) - 60;

/** Which gate refused the person, or 'in' when none did. */
type Outcome = 'in' | 'sign in' | 'staff only' | 'admin only' | 'deactivated' | 'gone';

const STAFF_ROW: Record<Person, Outcome> = {
  anonymous: 'sign in',
  user: 'staff only',
  moderator: 'in',
  admin: 'in',
  demotedAdmin: 'staff only',
  deactivatedAdmin: 'deactivated',
  deletedAdmin: 'gone',
  tokenBeforeChange: 'sign in',
  tokenBeforeRevoke: 'sign in',
  tokenBeforeRevokeAll: 'sign in',
  revokingAdmin: 'in',
};
const ADMIN_ROW: Record<Person, Outcome> = { ...STAFF_ROW, moderator: 'admin only' };

/** Every route the mounted routers serve, as "METHOD /path", and those under /api/admin or with
 * a staff or admin gate of their own - the ones the walk calls. */
function servedRoutes(): { all: string[]; walked: string[] } {
  const mounts: [string, Router][] = [];
  registerRoutes({ use: (prefix: string, r: Router) => mounts.push([prefix, r]) } as never);
  const all: string[] = [];
  const walked: string[] = [];
  for (const [prefix, r] of mounts) {
    for (const layer of r.stack) {
      const route = layer.route as
        { path: string; methods: object; stack: { handle: unknown }[] } | undefined;
      if (!route) continue;
      const gated = route.stack.some(
        (l) => l.handle === staffMiddleware || l.handle === adminOnlyMiddleware,
      );
      for (const method of Object.keys(route.methods)) {
        const key = `${method.toUpperCase()} ${prefix}${route.path}`;
        all.push(key);
        if (gated || key.split(' ')[1].startsWith('/api/admin/')) walked.push(key);
      }
    }
  }
  return { all, walked };
}

const { all: SERVED, walked: ROUTES } = servedRoutes();

function tokenOf(person: Person): string | undefined {
  if (person === 'anonymous') return undefined;
  const p = PEOPLE[person];
  // Issued now, to the millisecond as the app's tokens are (after the marks the walk itself
  // sets), or for the tokens from before the revocations a minute before the walk.
  const iat = EARLY.includes(person) ? EARLY_IAT : Date.now() / 1000;
  return jwt.sign(
    { userId: p.id, username: person, role: p.token, emailVerified: true, typ: 'access', iat },
    SECRET,
    { expiresIn: '15m' },
  );
}

function outcome(status: number, body: { code?: string; error?: string }): Outcome {
  if (status === 401 && (body.code === 'UNAUTHORIZED' || body.code === 'INVALID_TOKEN'))
    return 'sign in';
  if (status === 401 && body.code === 'USER_NOT_FOUND') return 'gone';
  if (status === 403 && body.code === 'DEACTIVATED') return 'deactivated';
  if (status === 403 && body.error === 'Staff access required') return 'staff only';
  if (status === 403 && body.error === 'Admin access required') return 'admin only';
  return 'in';
}

describe('access at the served routes', () => {
  let server: http.Server;
  let base: string;
  const seen = new Map<string, Record<Person, Outcome>>();

  async function call(route: string, person: Person): Promise<Outcome> {
    const [method, path] = route.split(' ');
    const token = tokenOf(person);
    const res = await fetch(`${base}${path.replace(/:\w+/g, '1')}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: method === 'GET' ? undefined : '{}',
      // The mail links answer with a redirect to the app, which is not being served here.
      redirect: 'manual',
    });
    const text = await res.text();
    let body = {};
    try {
      body = JSON.parse(text);
    } catch {
      // A file download or other non-JSON body: not a gate's answer.
    }
    return outcome(res.status, body);
  }

  beforeAll(async () => {
    loadConfig();
    const app = express();
    app.use(express.json());
    registerRoutes(app);
    app.use(errorHandler);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // Person by person: someone let in may revoke someone else (Revoke All, Revoke Sessions,
    // delete), and a token walked after a mark that refuses it anyway would pass by accident.
    const walk = async (people: Person[]) => {
      for (const person of people) {
        for (const route of SERVED) {
          if (!(ROUTES.includes(route) ? PERSONS : BEARERS).includes(person)) continue;
          const row = seen.get(route) ?? ({} as Record<Person, Outcome>);
          row[person] = await call(route, person);
          seen.set(route, row);
        }
      }
    };
    await revokeAccess(PEOPLE.tokenBeforeChange.id);
    await revokeUserSessions(PEOPLE.admin.id, PEOPLE.tokenBeforeRevoke.id);
    await walk(['tokenBeforeChange', 'tokenBeforeRevoke']);
    await revokeAllSessions(PEOPLE.revokingAdmin.id);
    await walk([
      'tokenBeforeRevokeAll',
      'revokingAdmin',
      ...PERSONS.filter((p) => !EARLY.includes(p)),
    ]);
  }, 120_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => { resolve(); }));
  });

  const staffGated = () => ROUTES.filter((r) => seen.get(r)!.user === 'staff only');
  const adminOnly = () => staffGated().filter((r) => seen.get(r)!.moderator === 'admin only');

  it('walks the app', () => {
    // Vacuity: the walk reads the routers registerRoutes mounts.
    expect(SERVED.length).toBeGreaterThan(190);
    expect(ROUTES.length).toBeGreaterThan(130);
    expect(staffGated().length).toBeGreaterThan(110);
    expect(adminOnly().length).toBeGreaterThan(100);
    expect(adminOnly()).toContain('PUT /api/admin/users/:id/role');
    expect(adminOnly()).toContain('POST /api/admin/campaign/levels');
  });

  it('every route under /api/admin is public by name or behind the staff gate', () => {
    const admin = SERVED.filter((r) => r.split(' ')[1].startsWith('/api/admin/'));
    const open = admin.filter((r) => seen.get(r)!.anonymous === 'in');
    expect(open.sort()).toEqual([...PUBLIC_ADMIN_ROUTES].sort());
    expect(admin.filter((r) => !open.includes(r)).sort()).toEqual(
      admin.filter((r) => staffGated().includes(r)).sort(),
    );
  });

  it('every route behind the sign-in refuses a token issued before the change or the revoke', () => {
    // The routes where the token decides: anonymous is sent to sign in, the user is not.
    const signedIn = SERVED.filter(
      (r) => seen.get(r)!.anonymous === 'sign in' && seen.get(r)!.user !== 'sign in',
    );
    expect(signedIn.filter((r) => !ROUTES.includes(r)).length).toBeGreaterThan(40);
    expect(signedIn).toContain('GET /api/user/profile');
    expect(signedIn).toContain('POST /api/user/email');
    for (const person of ['tokenBeforeChange', 'tokenBeforeRevoke', 'tokenBeforeRevokeAll']) {
      expect(signedIn.filter((r) => seen.get(r)![person as Person] !== 'sign in')).toEqual([]);
    }
    // Revoke All keeps the sessions of the admin who pressed it.
    expect(signedIn.filter((r) => seen.get(r)!.revokingAdmin === 'sign in')).toEqual([]);
  });

  it('moderators reach exactly the staff routes', () => {
    const forModerators = staffGated().filter((r) => !adminOnly().includes(r));
    expect(forModerators.sort()).toEqual([...STAFF_ROUTES].sort());
  });

  it('each staff and admin route refuses everyone but the people it is for', () => {
    const wrong: string[] = [];
    for (const route of staffGated()) {
      const want = adminOnly().includes(route) ? ADMIN_ROW : STAFF_ROW;
      const got = seen.get(route)!;
      for (const person of PERSONS) {
        if (got[person] !== want[person]) {
          wrong.push(`${route}: ${person} got "${got[person]}", wants "${want[person]}"`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});
