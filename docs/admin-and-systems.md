# Admin Panel & Systems

Developer view of the admin panel. Step-by-step staff tasks: [admin guide](admin-guide.md).

## Admin Panel

A lobby view (sidebar → Admin, shown to admin and moderator roles). Tabs a moderator may not use are hidden.

### Tab Navigation & Permissions

| Tab | Access | Features |
|-----|--------|----------|
| Dashboard | Admin | 5 stat cards (users, active 24h, matches, rooms, online) with 30s auto-refresh. Server Settings: recordings, registration and spectator game master toggles, chat modes (party, lobby, DMs, emotes, spectator), XP multiplier, deletion of inactive accounts (days), default theme, default art style, GitHub link and imprint, open world, email/SMTP config, game defaults, simulation defaults; Danger Zone: revoke all sessions |
| Users | Admin + Mod | Search and paginated table for both roles. Every change is admin only: role change, deactivate/reactivate, delete (confirmation dialog), create user, password reset, 2FA reset, session revocation, bulk cleanup of unverified/inactive/deactivated accounts. Role changes, deactivation and session revocation ask for confirmation |
| Matches | Admin + Mod | Paginated history, per-player stats modal. Admin delete per row / delete all (cleans up replay files) |
| Rooms | Admin + Mod | Active rooms, updated live by the `room:list` broadcast (60s safety refresh). Spectate opens a spectator view of the match (Escape or gamepad Start goes back to the Rooms tab); send message (any room, waiting or running), kick a player (each room lists its players by name and id, each with a Kick; `GET /admin/rooms` adds `players`, the public `room:list` broadcast only triggers the reload), force close (admin only) |
| Logs | Admin | Audit trail of all admin actions; the action filter offers every entry of `ADMIN_AUDIT_ACTIONS` (`shared/src/constants/adminActions.ts`, the type of `logAdminAction()`'s action) |
| Simulations | Admin | Batch bot-only game simulations (see below) |
| AI | Admin | Upload/manage custom bot AI implementations (see below) |
| Announcements | Admin | Toast broadcast (ephemeral) + persistent lobby banner |
| Campaign | Admin | Create/edit worlds, levels (visual editor), and enemy types; campaign replays |
| Seasons | Admin | Create, activate (with confirmation), end the active season with a hard/soft Elo reset, delete; rank tier editor |
| Achievements | Admin | Create/edit achievements with conditions and cosmetic rewards |
| Challenges | Admin | Weekly community-map challenges: create, activate/deactivate, delete (no edit in the UI; `PUT /admin/challenges/:id` exists); global on/off toggle |

### Backend Details

- `staffMiddleware` (admin+moderator) and `adminOnlyMiddleware` (admin only) for route protection
- `backend/src/game/registry.ts` — singleton for RoomManager/IO access from admin service
- Admin socket events: `admin:kick`, `admin:closeRoom`, `admin:spectate`, `admin:unspectate`, `admin:roomMessage`, `admin:toast`, `admin:banner`, `admin:kicked`
- All admin actions logged to `admin_actions` table for audit, REST routes and the mutating `admin:*`/`sim:*` socket events alike (`admin:kick`, `admin:closeRoom`, `admin:roomMessage`, `sim:start`, `sim:cancel`; `backend/tests/services/admin-audit-actions.test.ts` checks the sockets). `target_id` is `INT NOT NULL` — use `0` for bulk operations without a specific target, and for targets without an integer id (the room code, simulation batch id or campaign replay session id goes in `details`)
- Deactivated users blocked from login and token refresh
- Self-protection: admins cannot deactivate/delete themselves
- Public endpoint `GET /admin/announcements/banner` (no auth)
- Public endpoint `GET /admin/settings/recordings_enabled` (no auth)
- Public endpoint `GET /admin/settings/registration_enabled` (no auth, needed by AuthUI)
- Admin-only `PUT /admin/settings/recordings_enabled`, `PUT /admin/settings/registration_enabled`, and `PUT /admin/settings/party_chat_mode` — update DB, log to audit, broadcast `admin:settingsChanged`
- Public endpoint `GET /admin/settings/party_chat_mode` (no auth, needed by PartyBar)
- Public endpoint `GET /admin/settings/default_art_style` (no auth, read at boot by `ArtStyleManager`); admin-only `PUT` takes `{ style }` (`classic` / `neon` / `toy` / `pixel`), audit-logged, broadcast to every socket
- Match deletion: `DELETE /admin/matches/:id` and `DELETE /admin/matches` — deletes DB records (cascades to match_players) + replay files from disk; both audit-logged

### Server Settings

`server_settings` table: key-value store for server-wide settings. `backend/src/services/settings.ts` provides `getSetting()`, `setSetting()`, `isRecordingEnabled()`, `isRegistrationEnabled()`, `getChatMode()`, `getGameDefaults()`, `setGameDefaults()`, `getSimulationDefaults()`, `setSimulationDefaults()`, `getEmailSettings()`, `setEmailSettings()`.

**Registration toggle**: `registration_enabled` boolean setting (defaults to `true`). When disabled, `POST /auth/register` returns 403 and the AuthUI hides the register link. Admins can still create users via the admin panel.

**Party chat mode**: `party_chat_mode` setting — `ChatMode` type (`'everyone'` | `'staff'` | `'admin_only'` | `'disabled'`), defaults to `'everyone'`. Controls who can send party chat messages. Backend enforces in `party:chat` socket handler by checking `socket.data.role`. Frontend `PartyBar` hides the Chat button for users without access and auto-closes open chat windows when mode changes via `admin:settingsChanged` broadcast. Admin-only PUT at `/admin/settings/party_chat_mode`; public GET for frontend.

**Default art style**: `default_art_style` setting, one of `ART_STYLE_IDS` (`shared/src/constants/artStyles.ts`), defaults to `classic`; no migration, an unset key reads as Classic. It is the arena art style for players who have not picked one in Settings (their pick lives in localStorage on their device). The dashboard select only appears when the client build has more than one style. A change reaches open clients live through `admin:settingsChanged` (LobbyScene hands it to `ArtStyleManager`) and takes effect the next time a game scene starts.

**Admin-configurable defaults**: `game_defaults` and `simulation_defaults` stored as JSON blobs. Public `GET /admin/settings/game_defaults`; staff `GET /admin/settings/simulation_defaults`; admin-only PUT for both. Zod-validated with all fields optional — empty `{}` means "use hardcoded defaults". `GameDefaults` and `SimulationDefaults` types in `shared/src/types/settings.ts`.

**Email / SMTP settings**: `email_settings` stored as JSON in `server_settings`. `.env` values serve as fallback defaults; DB values take precedence once saved. Admin-only GET/PUT at `/admin/settings/email_settings`. Password masked in GET responses (`••••••••`); PUT preserves existing password if masked value sent, clears if empty string. `invalidateTransporter()` resets the cached nodemailer transporter on save so new settings take effect immediately. Test email endpoint: `POST /admin/settings/email_settings/test` with `{ to }`. `smtpSecurity` (`starttls` | `tls` | `none`, DB only; unset: `tls` on port 465, else `starttls`) maps to nodemailer `secure` / `requireTLS` / `ignoreTLS`; `ehloName` (a hostname, DB only) is the EHLO name, else the From domain. An empty From Email/Name falls back to `.env`; an `@example.com` sender is refused at send time. `EmailSettings` type in `shared/src/types/settings.ts`.

---

## Bot AI Management

Admin-only system for managing multiple bot AI implementations.

### Overview
- **AI Tab** in admin panel: list all AIs, upload new ones, activate/deactivate, download source, re-upload, delete (type-name confirmation)
- **Built-in AI**: Default BotAI listed as non-deletable entry (id `'builtin'`); can be deactivated but not deleted/re-uploaded

### Upload Pipeline
Admin uploads `.ts` file -> size check (500KB) -> Node built-in import scan -> forbidden pattern scan (`process`, `globalThis`, `__proto__`, `Reflect`, `Proxy`, constructor/prototype access, …) -> esbuild bundle, rejecting every import that survives compilation -> structure check inside an `isolated-vm` isolate (exported class with `generateInput`, instantiable) -> stored in `data/ai/{uuid}/source.ts` + `compiled.js`. Uploaded AIs always run isolated; see the [Bot AI guide](bot-ai-guide.md#upload-and-validation)

### Key Components
- **IBotAI interface**: `backend/src/game/BotAI.ts` exports `IBotAI` with `generateInput(player, state, logger?): PlayerInput | null`. Constructor signature: `(difficulty: 'easy' | 'normal' | 'hard', mapSize?: { width, height })`
- **BotAIRegistry** (`backend/src/services/botai-registry.ts`): Singleton managing loaded AI constructors; `createInstance(aiId, difficulty, mapSize)` factory with built-in fallback; initialized at server startup
- **BotAI Compiler** (`backend/src/services/botai-compiler.ts`): the pipeline above; the structure check runs in `isolated-vm` via `inspectAIModule()` (`IsolatedAIRunner.ts`)
- **CRUD Service** (`backend/src/services/botai.ts`): `listAllAIs()`, `listActiveAIs()`, `uploadAI()`, `updateAI()`, `reuploadAI()`, `deleteAI()`, `downloadSource()`

### Runtime Safety
`GameStateManager.processTick()` wraps `generateInput()` in try/catch; on crash, replaces bot's AI with built-in fallback.

### Per-Room Selection
`botAiId` field in `MatchConfig`, `SimulationConfig`, `GameDefaults`, `SimulationDefaults`. When multiple AIs are active, a "Bot AI" dropdown appears in CreateRoomView and SimulationsTab config modal.

### Storage & Database
- Files: `./data/ai/{uuid}/source.ts` + `compiled.js`; Docker volume `./data/ai:/app/ai`
- Database: `bot_ais` table (migration `007_bot_ais.sql`) with FK to `users`; `BotAIEntry` type in `shared/src/types/botai.ts`
- Dependencies: `esbuild` (TypeScript transpiler), `multer` (file upload)

### API Endpoints
- Public: `GET /admin/ai/active`
- Admin: `GET /admin/ai`, `POST /admin/ai` (multipart), `PUT /admin/ai/:id`, `PUT /admin/ai/:id/upload` (multipart), `GET /admin/ai/:id/download`, `DELETE /admin/ai/:id`

### Developer Guide
See [bot-ai-guide.md](bot-ai-guide.md) for the full API reference and examples.

---

## Bot Simulation System

Admin-only batch simulation runner for bot-only games — no human players, no DB records.

### Configuration
- **SimulationsTab** in admin panel: game mode, bot count/difficulty, map size, round time, total games (1-1000), speed, log verbosity, all power-up/map options
- **Two speed modes**: Fast (ticks via `setImmediate` batching, ~100 ticks/yield) and Real-time (20 tps with live spectating)
- **Log verbosity**: Normal (5-tick snapshots), Detailed (2-tick + movements/pickups), Full (every tick + pathfinding)

### Live Spectating
- Real-time mode auto-launches GameScene in spectator mode with click-to-follow and mouse drag panning
- Fast mode streams state at ~20fps via capped interval
- GameScene handles `sim:state` events for rendering, `sim:gameTransition` for between-game restarts, `sim:completed` for returning to the batch in the Simulations tab
- Escape (or gamepad Start) stops watching at any time and reopens the batch. Both exits send `sim:unspectate`, so the server stops streaming the batch to that socket

### Queue System
When a batch is already running, new batches are queued (max 10) and auto-start when current finishes. Cancelling advances the queue. Queued entries show position in UI with "Remove" button. Admin sockets auto-join `sim:admin` room for queue-started batch broadcasts.

### Backend Components
- `SimulationGame.ts` — headless single-game runner
- `SimulationRunner.ts` — batch orchestrator (EventEmitter)
- `SimulationManager.ts` — singleton, 1 concurrent + queue up to 10

### Replays
Each sim game records a full replay via `ReplayRecorder` (when `recordReplays !== false`), saved as `{gameIndex}_{roomCode}_{gameMode}.replay.json.gz` in the batch directory. Results table has "Replay" button per game.

### Log Structure
`data/simulations/{gameMode}/batch_{timestamp}_{batchId}/` with per-game `sim_NNN.jsonl` files, replay files, `batch_config.json`, `batch_summary.json`.

### Socket Events
- **C->S**: `sim:start`, `sim:cancel`, `sim:spectate`, `sim:unspectate`
- **S->C**: `sim:progress`, `sim:gameResult`, `sim:state`, `sim:gameTransition`, `sim:completed`, `sim:queueUpdate`

### REST Endpoints
`GET/POST /admin/simulations`, `GET/DELETE /admin/simulations/:batchId`, `GET /admin/simulations/:batchId/replay/:gameIndex`

### Other Details
- Bot names pool: AlphaBot through PulseBot (16 distinct names)
- Cancellation preserves completed game logs; 3s pause between realtime games, 0.5s for fast
- Delete batch: removes from memory + disk including replay files
- Spectate button hidden for fast-speed batches
- Results table: paginated (25/page) with sortable columns
- Docker: `./data/simulations:/app/simulations` volume mount

---

## Account Management

### Account Modal
Users manage their account from the lobby Account modal:
- **Username**: Single player name shown everywhere. Validated (3-20 chars, alphanumeric + underscore/hyphen), uniqueness-checked (409 if taken)
- **Email**: Two-step confirmation flow — submit new address, click link sent to new email (24h expiry). Admins skip verification. Pending changes visible in modal with cancel option
- **Password**: Requires current password verification. Zod validation enforces min/max length; client confirms match
- `AuthManager.updateUser()` patches in-memory user state after edits (lobby header updates without refresh)

### Email Change
- Endpoint: `GET /api/user/confirm-email/:token`
- Migration `003_user_profile.sql` adds `pending_email`, `email_change_token`, `email_change_expires` columns

### Password Change
`POST /api/user/password` with `currentPassword` and `newPassword`; the current password is checked before updating. Ends every session of the account at once (refresh tokens, access tokens, sockets), the one that changed it too: the client signs out with a toast.

### Admin Password Reset
`PUT /admin/users/:id/password` (admin-only) — sets new password, ends every refresh token, access token and socket of the account at once (forces re-login), audit-logged as `reset_password`. Frontend: "Reset PW" button with new password + confirm fields (min 8 chars).

### Inactive Accounts
`services/inactivity.ts`, run at startup and every 24 h (`index.ts`). Setting `inactive_account_days` (`GET`/`PUT /admin/settings/inactive_account_days`, default 365, 0 = off, else 30-3650). Activity is `users.last_active_at`, set by every sign-in, session refresh and local co-op sign-in (`touchActivity()`, which also withdraws a notice); `last_login` stands still while a remembered session keeps playing. Only role `user` that is not deactivated. Each run withdraws notices that no longer apply, warns accounts idle for the timeout minus 14 days (`inactivity_notice_at`, set only after the mail went out; without a stored address set without a mail), then deletes those idle for the whole timeout whose notice is 14 days old. The conditions are repeated in the `DELETE`. Audit action `auto_delete_inactive`, `admin_id` NULL.

### Forgot Password
`POST /api/auth/forgot-password` sends reset link (rate limited: 3/15min); response intentionally vague ("If the email exists...") to prevent enumeration. `POST /api/auth/reset-password` accepts token + new password. Tokens stored in `users.password_reset_token`/`users.password_reset_expires`. AuthUI `forgot` mode: email input -> POST -> returns to login with success message.
