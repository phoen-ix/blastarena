# Infrastructure & Security

## Security

### CORS & CSP
- CORS restricted to `APP_URL` origin for both Express and Socket.io (not `origin: true`)
- Content-Security-Policy header in nginx: `default-src 'self'`, scripts from `'self'` plus the pinned hash of the inline theme script, inline styles allowed, `connect-src 'self'` (covers the same-origin Socket.io WebSocket). All fonts self-hosted (no external CDN)
- **Trusted Types enabled**: `require-trusted-types-for 'script'` + `trusted-types dompurify`. See XSS Prevention below

### XSS Prevention
- **Single HTML sink**: `setHtml(el, html)` / `insertHtml(el, position, html)` in `frontend/src/utils/html.ts` are the only way HTML enters the DOM. They sanitise with DOMPurify and insert *nodes*, so no app code touches a Trusted Types sink
  - Table fragments (`<tr>`, `<td>`) are wrapped in a `<table>` context before sanitising — DOMPurify parses in a body context, where the HTML parser would otherwise discard them and keep only their text
  - `ADD_ATTR: ['target']` — DOMPurify strips `target` by default; the app's external links carry `rel="noopener"`, which is the actual mitigation
- **Enforced by lint**: `no-restricted-syntax` in `eslint.config.mjs` rejects any raw `innerHTML`/`outerHTML` assignment or `insertAdjacentHTML` call outside `utils/html.ts`, plus `eval`/`new Function`
- **Enforced by test**: `frontend/tests/utils/sanitizerFidelity.test.ts` parses every TypeScript source file, extracts every HTML literal, and asserts `setHtml` produces the same DOM as the plain assignment it replaced. A sanitiser that starts eating real markup fails CI instead of shipping
- All user-generated content (usernames) escaped via `escapeHtml()` before insertion (HUD kill feed, player list) — sanitising is the second layer, not a replacement
- No inline `onclick` handlers — all event handlers use `addEventListener` for CSP compatibility
- Admin `roomMessage` server-side sanitization: type check, empty check, 500-char length limit

### Rate Limiting
- App-wide HTTP limiter: every `/api` route goes through `express-rate-limit` first (memory store, per IP via `req.ip`, 1000 requests/min, standard `RateLimit` headers, 429 `RATE_LIMITED`). A safety net that needs neither nginx nor Redis; `API_RATE_LIMIT_PER_MIN` exists only so the e2e overlay can raise it
- Socket rate limiter: in-memory sliding window per socket ID (game:input 30/sec, room:create 2/sec, room:join 5/sec)
- Cleanup: entries removed on socket disconnect + periodic 60s sweep of stale entries (prevents memory leak)
- HTTP rate limiter in-memory fallback: when Redis is unavailable, continues via in-memory sliding window instead of failing open

### Input Validation
- Zod schemas on all HTTP routes
- Runtime validation on `game:input` socket payload: direction, action, seq, tick fields validated at runtime (TypeScript types are compile-time only)

### Authentication
- JWT access tokens in-memory only, refresh token in httpOnly sameSite:strict cookie with secure flag derived from APP_URL
- CSRF: only the auth and local co-op routes parse cookies (everything else authenticates with the `Authorization` header). `POST /auth/refresh` and `/auth/logout` act on the refresh cookie alone, so they also require a double-submit token: the SPA reads it from `GET /auth/csrf` (sets the httpOnly `csrfToken` cookie, path `/api/auth`) and echoes it in `X-CSRF-Token`; a mismatch is 403 `CSRF_INVALID`
- Password hashing: argon2id from `node:crypto` (46 MiB, one pass; `backend/src/utils/passwords.ts`). Older bcrypt hashes are checked with bcryptjs and replaced by argon2id at the next sign-in
- Refresh token rotation with reuse detection
- Immediate revocation: a role change, deactivation, deletion, an admin's Revoke Sessions and a password reset or change call `revokeAccess()` (`services/auth.ts`), which stores `auth:revokedAt:<userId>` (ms) in Redis for one access-token lifetime and disconnects the user's sockets; Revoke All stores one `auth:revokedAllAt` mark (`{ at, except }`, the pressing admin keeps their sessions) for the same time (`revokeAllAccess()`). `authMiddleware` and the socket handshake refuse a token whose `iat` (signed to the millisecond) is older than either mark. Redis unreadable: 500, nobody let in
- JWT_SECRET minimum 32 chars enforced via Zod config validation

### Database Security
- All queries use parameterized statements via mysql2 (SQL injection prevention)

### Admin Security
- All admin actions logged to `admin_actions` table for audit trail
- `staffMiddleware` and `adminOnlyMiddleware` for route protection
- Deactivated users blocked from login and token refresh
- Self-protection: admins cannot deactivate/delete themselves
- Admin announcement endpoints (toast/banner) rate-limited to 10 req/min
- `admin:settingsChanged`: settings that change what every user sees (party/lobby/DM/emote/spectator chat modes, the spectator-actions toggle, default theme) go to all sockets; admin-only settings (registration, open world, XP multiplier, game defaults, email) go to the `role:staff` room only

### Email Security
- Emails never stored in plaintext — HMAC-SHA256 with `EMAIL_PEPPER` env var (min 32 chars)
- DB stores `email_hash` (for lookups) + `email_hint` (masked display like `j***@g***.com`)
- `email_enc`: the address encrypted with AES-256-GCM, needed for mail the server starts itself (the inactivity warning). Its key is derived from `EMAIL_PEPPER` (HKDF), so a database dump alone reveals no address. NULL for accounts from before migration 050 until they reset the password, resend the verification or change the email
- Changing `EMAIL_PEPPER` makes both the hashes and the encrypted addresses useless
- Same pattern for `pending_email_hash`/`pending_email_hint`/`pending_email_enc` during email change
- Admin email search: exact match only (hashed) when query contains `@`

### Email Verification Enforcement
- Socket.io middleware queries DB for `email_verified` and rejects unverified users (`EMAIL_NOT_VERIFIED`)
- REST endpoints protected by `emailVerifiedMiddleware` (applied after `authMiddleware`): it trusts the access token's `emailVerified` claim and queries the DB only for tokens signed before the claim existed
- Exceptions: `GET /user/profile`, `PUT /user/language`, all auth routes

### Email Enumeration Prevention
- Registration answers with the same 200 whether or not the email is already registered (no session is issued either way) and sends a warning email to the existing account owner
- Email change with a taken address silently succeeds (no DB update) and sends a warning
- Username conflicts remain explicit (usernames are public)

### Nginx Rate Limiting
- `limit_req_zone` for API (30r/s), Socket.io (10r/s), auth (5r/s) — defense-in-depth alongside Express middleware
- Express `rateLimiter()` (per route, Redis with an in-memory fallback) counts per client IP and matched route pattern, so every id on a route such as `/admin/replays/:matchId` shares one budget
- **These are per-IP only because of the `real_ip` block at the top of `docker/nginx/nginx.conf`.** The container publishes `127.0.0.1:8280` and sits behind Traefik on the host, so without it `$remote_addr` is the Docker bridge gateway for every visitor and all three zones become one shared bucket — roughly three simultaneous page loads exhausted the Socket.io burst site-wide, while an abusive client was indistinguishable from legitimate traffic. It also fed the gateway address onward as `X-Real-IP`/`X-Forwarded-For`, so Express's `trust proxy` resolved `req.ip` to the gateway too. (audit NGINX-REALIP-1)
- **Deployment contract — this is load-bearing, not incidental.** Trusting `X-Forwarded-For` is only safe because Traefik declares no `forwardedHeaders.trustedIPs`, so it treats every client as untrusted and *replaces* inbound `X-Forwarded-*` rather than passing them through. `real_ip_recursive` is deliberately `off`, so nginx takes the **last** entry in the chain — the peer Traefik itself observed — which keeps forged entries to the left harmless even if Traefik were later reconfigured to append. Replacing the host proxy with one that forwards a client-supplied `X-Forwarded-For` verbatim would make every rate limit spoofable, including the 5r/s auth limiter.
- The subnet is intentionally *not* pinned in `docker-compose.yml`; `set_real_ip_from` covers `172.16.0.0/12` so a recreated Docker network cannot silently stop the recovery. If the trust range ever stops matching, the limiter degrades to the old single-bucket behaviour — strict, never spoofable.
- `$http_x_forwarded_for` is in the access `log_format`, so a collapse back to one address is visible: `docker logs blast-arena-nginx | grep -v /api/health | awk '{print $1}' | sort -u | wc -l` should be well above 1.

### Socket.io Auth Hardening
- Socket middleware reads `role` from database (not JWT) on each connection — demoted admins lose privileges immediately
- Sockets join `role:staff` room for scoped admin broadcasts
- Atomic password reset: single `UPDATE ... WHERE token = ? AND expires > NOW()` with `LAST_INSERT_ID(id)` — prevents TOCTOU race
- Refresh token rotation: atomic compare-and-swap (`UPDATE ... WHERE revoked = FALSE` + `affectedRows` check)
- Local co-op P2 validation: `campaign:start` requires short-lived socket token for positive P2 userIds

### Content Sanitization
- `DOMPurify.sanitize()` wraps all `marked.parse()` output in HelpUI
- `escapeHtml()` and `escapeAttr()` utilities for all user-generated content in DOM

---

## Connection Resilience

### Reconnection
- Socket.io reconnects indefinitely (1-5s backoff) with "Reconnecting..." overlay
- Overlay starts health polling (`/api/health` every 3s) — when backend responds, page auto-reloads (handles stale Socket.io state, expired tokens, nginx DNS cache)
- On reconnect, client fetches `/api/health` and compares `buildId` (server start timestamp). If different, page auto-refreshes

### Disconnect Grace Period
- Players get 10 seconds (200 ticks) to reconnect during a game before being killed
- `GameRoom.disconnectedPlayers` tracks pending disconnects; `checkDisconnectGracePeriods()` runs each tick
- On reconnect, `handlePlayerReconnect()` cancels the grace timer and player resumes
- During grace period, player is NOT removed from the lobby room — only on grace expiry or game end

### Game Reconnection
- Server auto-detects if player was in an active game (`isPlayerDisconnected()`) and rejoins them to socket room
- Emits `game:start` with full state so client can initialize GameScene directly
- LobbyScene registers early `game:start` listener in `create()` — if server sends game state on connect, client skips lobby

### Stale Room Cleanup
- `room:create` and `room:join` handlers check for existing room membership and clean up before creating/joining — prevents zombie games

### Bot-Only Matches
When no human is left playing (each has left, died without a respawn, or stayed disconnected past the grace period — a dead human in a respawn mode still counts as playing), the bots play on at 5× tick rate (`BOT_ONLY_TICK_RATE`) and the room is hidden from the lobby. A match is saved as `'aborted'` (no Elo, XP or achievements) only when every human departed — an explicit leave or an expired disconnect grace — before it ended.

`GameState.killPlayer()` handles disconnect-timeout deaths with proper placement tracking, kill logging, and tickEvents emission.

### 502 Page
- Nginx serves custom 502 page (`docker/nginx/502.html`) during container rebuilds
- Auto-polls and refreshes when app is back (detects real app by checking for `game-container` in response)

---

## Docker

### Commands
- **Production**: `docker compose up --build -d` — Nginx binds to `127.0.0.1:8280` (loopback only; `BIND_ADDRESS` in `.env` picks another interface) and is fronted by a host-level reverse proxy (TLS termination + forwarding). It is intentionally not exposed on all interfaces, so it must be reached via that proxy (or an SSH/port forward to `127.0.0.1:8280`).
- **Development**: `docker compose -p blast-arena-dev -f docker-compose.yml -f docker-compose.dev.yml up --build -V` (or `npm run dev`) — hot reload, DB/Valkey ports exposed. `-V` builds the anonymous `node_modules` volumes anew from the image, so a dependency change never runs on the previous container's modules. **The `-p` flag is mandatory.** `.env` sets `COMPOSE_PROJECT_NAME=blast-arena`, which outranks the `name:` field in `docker-compose.dev.yml`, so without `-p` Compose treats the dev stack as the *production* project: it adopts the running production containers, stops them, and starts dev ones in their place — with no port clash to warn you. Before 2026-08-23 the dev override also shared production's `./data` mounts, so a dev backend would have run in `NODE_ENV=development` directly against the live MariaDB and Redis data. The stacks are now separated on project name, container names, host ports (nginx `8285`, Vite `5183`, DB `3317`, Valkey `6390`) and data directory (`./data-dev`), and `backend/tests/utils/composeIsolation.test.ts` asserts they stay separated. (audit DEV-STACK-ISOLATION-1)
- **Docs screenshot tour**: `bash scripts/docs-screenshots.sh [outdir]` — builds the production images and runs them with `docker-compose.e2e.yml` as the throwaway project `blastarena_docs` (the script refuses names that do not start with `blastarena_`): nginx on `127.0.0.1:${PORT_BASE:-24200}`, MariaDB on a tmpfs, no `./data` mounts, removed again with `down -v` when the tour ends. Reproducible: the overlay sets `OPEN_WORLD_SEED` (one fixed open-world arena and guest-name sequence; unset in production, where both are random), the tour fixes the browser clock and `Math.random`, freezes the live round timers, holds the match's `game:*` events at one tick for the match shot (particles off there), renders each game-canvas shot on a paused page clock up to a fixed frame phase, and the script optimises the PNGs with `oxipng -o 4 --strip safe` when it is on PATH (the Docs screenshots workflow installs a pinned, sha256-checked oxipng 10.2.1), so an unchanged screen comes out byte-identical.

### Services
MariaDB 12.3, Valkey 9, Node.js 26 backend, Nginx (static + reverse proxy)

### Data Persistence
All data persists in `./data/` via bind mounts:
- `./data/gamelogs:/app/gamelogs`
- `./data/replays:/app/replays`
- `./data/simulations:/app/simulations`
- `./data/ai:/app/ai`
- `./data/enemy-ai:/app/enemy-ai`
- `./data/db` (MariaDB) and `./data/valkey` (Valkey)

### Container hardening
- Every service runs with `no-new-privileges` and `cap_drop: [ALL]`, and with memory and pid limits.
- The backend (uid 1000) and Nginx (uid 101) need no capability. MariaDB adds back `CHOWN`, `DAC_READ_SEARCH`, `SETGID`, `SETUID`, Valkey the same four: their entrypoints chown the data directory as root and then drop to uid 999.
- The development stack runs its backend and Vite as node (uid 1000), like production; `npm run dev` creates the five `./data-dev` bind mounts first so they belong to the host user. Its Nginx keeps a root master, so `docker-compose.dev.yml` gives it back `CHOWN`, `SETGID`, `SETUID`.
- Nginx does not send its version (`server_tokens off`).

### Other
- Nginx serves `no-cache` headers for `index.html` to prevent stale frontend after deploys

---

## Database Migrations

Migrations in `backend/src/db/migrations/` run automatically on server start:

1. `001_initial.sql` — Users, refresh_tokens, login_attempts, matches, match_players, user_stats, admin_actions
2. `002_admin_panel.sql` — User soft-delete, game_mode ENUM expansion (6 modes), announcements
3. `003_user_profile.sql` — Pending email change columns
4. `004_remove_ban.sql` — Drop legacy ban/display_name columns
5. `005_server_settings.sql` — Server settings key-value table
6. `006_default_settings.sql` — Game creation and simulation default settings
7. `007_bot_ais.sql` — Bot AI management table
8. `008_campaign.sql` — Campaign tables (enemy types, worlds, levels, progress, user state)
9. `009_campaign_seed.sql` — Seed data: 3 enemy types + "Training Grounds" world with 3 levels
10. `010_campaign_par_time.sql` — Par time column for campaign levels
11. `011_fix_campaign_tile_types.sql` — Fix seed tile types
12. `012_campaign_indexes.sql` — Campaign foreign key indexes (progress, user_state)
13. `013_friends_parties.sql` — Friendships, friend requests, user_blocks, party tables
14. `014_direct_messages.sql` — Direct messages table
15. `015_leaderboard_seasons.sql` — Seasons and season_elo tables for Elo tracking
16. `016_achievements_cosmetics.sql` — Cosmetics, achievements, user_cosmetics, user_achievements tables
17. `017_default_achievements.sql` — Seed data: 25 cosmetics + 47 default achievements
18. `018_player_xp_levels.sql` — XP and level columns on user_stats, level_milestone cosmetic unlock type
19. `019_enemy_ais.sql` — Enemy AI management table
20. `020_buddy_settings.sql` — Buddy mode settings per user (name, color, size)
21. `021_campaign_query_indexes.sql` — Indexes for campaign level/progress query patterns
22. `022_friendships_user_status_index.sql` — Composite index on friendships(user_id, status)
23. `023_covered_tiles.sql` — covered_tiles JSON column on campaign_levels
24. `024_puzzle_tiles.sql` — puzzle_config JSON column on campaign_levels
25. `025_campaign_replays.sql` — campaign_replays table for campaign replay storage
26. `026_custom_maps.sql` — custom_maps table for user-created maps
27. `027_user_language.sql` — language column on users for i18n preference
28. `028_tutorial_levels_seed.sql` — Tutorial campaign: 8 worlds, 21 levels
29. `029_email_hashing.sql` — email_hash, email_hint columns for HMAC-SHA256 storage
30. `030_finalize_email_hashing.sql` — Drop plaintext email columns, enforce NOT NULL on email_hash
31. `031_map_ratings.sql` — map_ratings table (1-5 stars on published custom maps)
32. `032_map_challenges.sql` — map_challenges + challenge_scores tables, custom_map_id index on matches
33. `033_open_world.sql` — open-world server settings
34. `034_verification_resend_count.sql` — verification_resend_count on users
35. `035_campaign_world_index.sql` — world_id index on campaign_levels
36. `036_totp.sql` — TOTP secret, backup codes and enabled flag on users
37. `037_open_world_afk_timeout.sql` — open_world_afk_timeout setting
38. `038_email_verify_expires.sql` — expiry on verification tokens
39. `039_leaderboard_elo_index.sql` — elo_rating and finished_at indexes for the leaderboard queries
40. `040_audit_indexes.sql` — indexes for admin_actions(action), friendships(friend_id, status), cosmetics(unlock_type, is_active), achievements(is_active), campaign_replays(created_at), custom_maps(updated_at), refresh_tokens(revoked, created_at); drops the redundant idx_progress_user_level
41. `041_drop_login_attempts.sql` — Drop the never-used login_attempts table (login limiting is Redis-based)
42. `042_fix_best_win_streak.sql` — repairs best_win_streak values written one too high
43. `043_koth_achievement_mode.sql` — the seeded "Hill Holder" achievement matches mode `king_of_the_hill` (it named `koth` and could never be earned)
44. `044_totp_last_step.sql` — totp_last_step on users (a TOTP code is accepted once)
45. `045_enemy_ai_builtin_key.sql` — builtin_key on enemy_ais (stable identity of the built-in enemy AIs)
46. `046_drop_redundant_levels_world_index.sql` — drops a campaign_levels index covered by another
47. `047_keep_audit_trail_on_user_delete.sql` — admin_actions.admin_id, announcements.admin_id and map_challenges.created_by become nullable `ON DELETE SET NULL`: deleting an admin keeps their audit trail, the live banner and their challenges
48. `048_match_winner_and_win_only_achievements.sql` — match_players.is_winner (backfilled), used for mode "wins" achievements; Pacifist Win and Speed Demon get `requireWin`
49. `049_default_cosmetics_for_every_account.sql` — unlocks every `default` cosmetic for the accounts that were missing it (a `default` one used to reach only accounts made after it)
50. `050_inactive_account_deletion.sql` — users.last_active_at (backfilled from sign-ins and sessions), inactivity_notice_at, email_enc, pending_email_enc
