# E2E coverage, part c: use cases (`e2e/usecases/`)

Parts a and b map every FEATURE to a test. This part maps every HAND-OVER: a chain in which one
person gives something to another - an account, a mailed link, a setting, a piece of content, a
room - and the second person uses it.

**Why it exists.** The feature specs set their preconditions up through the API and often read the
outcome through it too, so what one person produced was rarely what the next one used. Read from
the 23 specs on 2026-11-22 (test audit, `11c4d08`): of 46 hand-overs, 4 were followed to the end in
the browser, 14 more only after an API sign-in, 27 partly (the second person's half seeded or read
through the API or SQL) and 1 not at all; no admin ever used the sign-in form. An account the admin
created in the UI was checked with `POST /auth/login`, a deactivation ended at that call's 403, a
setting was read back with GET, a room kick reached a raw socket.

**The rules** (the last one pinned by `backend/tests/utils/testHygiene.test.ts`):

- Every person acts in their own browser and signs in through the FORM - admins too
  (`browserOf(browser, THE_ADMIN)`).
- What is handed over is the SAME thing that is used: the password the admin typed, the link in the
  mail to that address (`mailed`), the code the person's authenticator shows.
- The chain is followed to its end, with its second use or undo where it has one (the link used
  twice, the setting switched back, the content deleted).
- The outcome is read on the affected person's screen. A session an admin ends is watched on the
  person's open tab: the socket closes and the page, finding the server up, reloads.
- A use-case spec calls no API and imports only `./lib`. Background facts a chain is not about (a
  second account, a friendship, a map, a setting put back afterwards) come from `given` in
  `e2e/usecases/lib.ts`, the one file that does.

**A failing chain is a product finding.** What the 31 chains found on 2026-11-22: with the admin's
Spectator Game Master switched off, a room that asked for it still gave its dead players the action
bar and energy, and every action was refused - the switch was read per action but not when the
match started (U18; fixed in `game/RoomManager.ts`). Two more were the owner's call, decided on
2026-11-27 and built (U13, U30; below).

- **Run:** `bash scripts/e2e.sh usecases/` (the settings, season and challenge chains are `@global`).
- **Items:** 31 hand-overs in 32 tests (U13 has two) - ✅ 32 - and 4 left out.

## Accounts - `accounts.spec.ts`

| # | Hand-over | Followed to | Before | Test |
|---|---|---|---|---|
| U1 | Forgot password | the link in THEIR mail sets a new password; the device signed in before lands on the sign-in page by itself; the form refuses the old password and takes the new one; the link works once | partial | `U1 a forgotten password: the mailed link sets a new one, the old one and the other device are out` |
| U2 | Email change | confirmed from the new mailbox; a reset asked for the old address reaches nobody, the one for the new address arrives and its link sets the password that signs in | partial | `U2 a changed address: confirmed from its own mailbox, it is where the next reset goes` |
| U3 | Admin creates an account | the person signs in through the form with the password the admin typed, with no verification step, and changes it; the old one is refused | partial | `U3 an account the admin creates signs in with the password the admin typed, and changes it` |
| U4 | Admin resets a password | the person's open tab is signed out; the form refuses the old password and takes the admin's | partial | `U4 a password the admin resets: the open tab is signed out, the new password signs in` |
| U5 | Admin deactivates, then reactivates | the open tab is signed out; the form says "Account has been deactivated"; reactivated, the person signs in | partial | `U5 a deactivated account is signed out and refused; reactivated, it signs in` |
| U6 | Admin promotes to moderator, then demotes | the person's open tab reloads by itself with the staff tabs (Users, Matches, Rooms); demoted, it reloads without Admin | partial | `U6 a role the admin changes is the one the open tab comes back with: staff tabs, then none` |
| U7 | Admin resets two-factor | set up in the person's Settings, the form asks for a code; reset, it does not, and Settings offers Enable 2FA again | partial | `U7 two-factor the admin resets: the next sign-in asks for no code, and it can be set up again` |
| U8 | Admin deletes an account | the open tab is signed out; the form refuses the password | partial | `U8 a deleted account is signed out and its password no longer signs in` |

## Players and staff in play - `play.spec.ts`

| # | Hand-over | Followed to | Before | Test |
|---|---|---|---|---|
| U9 | Player 2 signs in on player 1's local co-op dialog | they finish a level together; at home, player 2's campaign shows that level done (1/2) | none | `U9 player 2 signs in on player 1's local co-op screen, and the level they finish there counts for them` |
| U10 | A moderator kicks a player, the admin closes the room | the guest reads the reason and is back at the room list; the moderator has no Close; the host reads "Room closed by admin" and is back at the list, where the room is gone for the guest too | partial (raw socket) | `U10 a player a moderator kicks is told why; a room the admin closes sends its host back to the list` |
| U11 | A player blocks a friend | the friend vanishes from the blocked player's list, live, and cannot be found; unblocked, they find the blocker and their request arrives | partial | `U11 a blocked friend loses the friendship and cannot find the blocker, until unblocked` |
| U12 | A player makes their profile private | another player's open leaderboard link says it is private, and the next leaderboard leaves them out; public again, it opens | partial (API) | `U12 a profile its owner makes private closes for another player and leaves the leaderboard, until public again` |
| U13 | A player stops accepting friend requests | the asker is told "This user is not accepting friend requests"; switched on, the request waits on the player's Friends view (Requests badge, Accept) | partial (API) | `U13 friend requests switched off are refused for the asker, and arrive once switched on` |
| U13 | A friend request, announced | on another lobby view the player gets the toast and a 1 on the Friends entry, gone once Friends is open; asked again during their match, no toast over the game, and the 1 waits for them back in the lobby | none | `U13 a friend request is announced anywhere in the lobby, and in a match only counted on Friends` |
| U14 | A player publishes a map | another player opens a room on it, named on the waiting room; deleted, it is offered no more | partial (API) | `U14 a map its maker publishes is one another player opens a room on; deleted, it is offered no more` |
| U15 | Add friend from a profile | the request reaches the player whose profile it was; accepted, each lists the other | partial | `U15 a friend request sent from a player's profile reaches them, and accepted, they are friends` |

## Settings - `settings.spec.ts` (`@global`)

Set by the admin on the Dashboard, read in the browser of the person it applies to.

| # | Hand-over | Followed to | Before | Test |
|---|---|---|---|---|
| U16 | Registration off, then on | a visitor finds no Register on the landing page or the guest bar; on again, the form opens | partial (API) | `U16 registration the admin switches off is gone for a visitor, and back when switched on` |
| U17 | Lobby chat for staff, DMs off, party chat for admins | the player reads the moderator's lobby line and has no box; the open conversation says DMs are off, and on again a message reaches the friend; the party loses its chat box and gets it back | partial (API) | `U17 chat modes: lobby chat for staff, direct messages off, party chat for admins only` |
| U18 | Emotes and spectator chat for staff, the game master off | in one match the moderator's emote wheel opens and the player's does not; dead, the player reads the moderator's spectator line and has no box; neither gets the action bar the room offered (it did: fixed) | partial (own screen) | `U18 in a match: emotes for staff only, the spectator chat for staff read by every dead player, no game master` |
| U19 | Default art style | a player who never picked one has it in Preferences; their own pick survives the next default | partial (API) | `U19 the admin's default art style is the one a player who never picked one gets; a player's own pick stays` |
| U20 | XP multiplier 0, then 1 | a match earns the player no XP on their profile; back at 1, the next one does | partial (API) | `U20 an XP multiplier of 0 earns a player no XP for a match; back at 1, the next one does` |
| U21 | Match recordings off, then on | the player's Create Room form loses "Record Game", and gets it back | partial (API) | `U21 match recordings switched off: a player can no longer record a room; on again, they can` |
| U22 | Game creation defaults, then reset | the player's Create Room form starts on Teams, then on Free for All | partial (API) | `U22 game creation defaults are what a player's Create Room form starts with, until reset` |
| U23 | Simulation defaults, then reset | another admin's New Simulation form starts at real-time speed, then fast | partial (API) | `U23 simulation defaults are what another admin's New Simulation form starts with, until reset` |
| U24 | Open world AFK timeout | an idle player is sent out of the world to the lobby | partial (API) | `U24 an AFK timeout the admin sets sends an idle player out of the open world` |
| U25 | Open world round time | the player in the world sees the round end with their name in the standings, then the next round | partial (API) | `U25 a round time the admin sets ends the round a player is in, and the next one starts` |

## Content - `content.spec.ts`

Built by the admin in the Admin tabs, used by a player.

| # | Hand-over | Followed to | Before | Test |
|---|---|---|---|---|
| U26 | A season, started, ended, deleted (`@global`) | current on the player's leaderboard; ended, no longer current; deleted, gone | partial (API) | `U26 a season the admin starts is the current one on a player's leaderboard, until ended and deleted` |
| U27 | A challenge on a player's published map (`@global`) | another player sees map and maker, plays it into a room; deactivated, "No active challenge" | partial (API) | `U27 a challenge the admin puts on a player's map is the one another player plays, until deactivated` |
| U28 | A campaign world and level built in the editor | the player finds it, plays it to the end and sees it done (1/1) | partial (API) | `U28 a campaign level the admin builds and publishes is one a player plays to the end` |
| U29 | An achievement | in progress on the player's profile, earned by one match, gone once deleted | partial (SQL) | `U29 an achievement the admin creates is one a player earns by playing; deleted, it is gone from their profile` |
| U30 | A cosmetic with unlock type "default" (every player has it) | a player who already exists equips it, and so does one made afterwards | partial (SQL) | `U30 a cosmetic the admin adds for everyone is one an existing player equips, and a new one too` |
| U31 | A bot AI | a player picks it for a room's bot; deactivated, it is offered no more | none (admin side only) | `U31 a bot AI the admin uploads is one a player picks for a room; deactivated, it is offered no more` |

## Decided by the owner (2026-11-27)

| # | Question | Decision | Before the fix |
|---|---|---|---|
| U13 | A friend request was announced only while the Friends view was open (`FriendsView.ts`). Announce it wherever the player is? | Yes, as party and room invites are: a toast anywhere in the lobby and a count on the Friends entry until they open Friends; in a match only the count (`LobbyUI.ts`) | the player on Rooms got no toast, and the Friends entry had no count |
| U30 | A "default" cosmetic was granted to each account when it was made, so one the admin added later stayed locked for every existing player. Should it reach them? | Yes: "default" means every player has it. Adding one, or switching one to "default", unlocks it for every account (`services/cosmetics.ts`); migration 049 gives the existing accounts the ones they were missing | the existing player found it Locked in Settings > Cosmetics |

## Done before, or left out

| Hand-over | Why |
|---|---|
| Admin room message and kick reach the player | done in phase 2: `b/repeat.spec.ts › two room messages and two kicks in a row reach the player each time` (host banner, guest toast and room list) |
| An emote reaches the other players | drawn on the canvas only; `player/rooms.spec.ts` reads it off the receiving browser's socket. The emote mode a player meets is U18 |
| What spectator actions do to the arena | drawn on the canvas only; the action bar and its energy are `player/rooms.spec.ts`, its absence when switched off U18 |
| An enemy AI | its user is another admin (Campaign > Enemy Types), its effect drawn on the canvas; upload and toggle are `b/admin-ai.spec.ts` |
