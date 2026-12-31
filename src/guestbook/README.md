## guestbook

Wedding digital guestbook: sessions owned by signed-in users, guests without accounts, a 2D wall on an LED screen. **API, socket, limits and deletion behaviour: [docs/guestbook-protocol.md](../../docs/guestbook-protocol.md)** (not repeated here).

| File                           | Role                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| `Guestbook.controller.ts`      | `/guestbook` (`mw.guestbook`): guests and `GET /wall`                                      |
| `GuestbookAdmin.controller.ts` | `/guestbook/admin` (`mw.auth`, creator and couple)                                         |
| `Guestbook.service.ts`         | join, session, avatar, messages, wall snapshot, what the screens played                    |
| `GuestbookAdmin.service.ts`    | create, list, settings, delete, moderation, CSV, replay (all through `access(userId, id)`) |
| `Guestbook.notes.ts`           | secret notes: the key, sealing, the unlock token, `openNote` (the only decryption)         |
| `Guestbook.codes.ts`           | the emailed code behind an unlock (`auth/EmailedCodes.ts`)                                 |
| `GuestbookRecovery.service.ts` | the operator's break-glass recovery, run by `src/tools/recoverNotes.ts` only (no route)    |
| `GuestbookRecovery.audit.ts`   | its audit table: insert and read only                                                      |
| `GuestbookRecovery.proof.ts`   | the proof of consent: accepted file types, sealing under a key derived from the note key   |
| `Guestbook.emailTemplate.ts`   | that email, and the recovery's code and notice                                             |
| `Guestbook.relay.ts`           | the in-memory rooms, one per guestbook (walls, one socket per guest, action throttle)      |
| `Guestbook.ws.ts`              | `/guestbook/ws/wall` and `/phone`, registered on the shared upgrade dispatcher             |
| `Guestbook.screen.ts`          | room view: the wall's latest picture in memory, leader, watching phones, backpressure      |
| `Guestbook.validator.ts`       | text cleaning, avatar allow-list, message choices, the wall's `scene` frames               |

Tables: `tb_guestbook_event` (one row per guestbook, `user_id` = creator, `couple_email`), `tb_guestbook_guest`, `tb_guestbook_message`, `tb_guestbook_moment` (what the screens played).

- `private_text` is sealed (AES-256-GCM, `GUESTBOOK_NOTE_KEY` in the env file, 64 hex: `openssl rand -hex 32`; see the protocol's Secret notes). Only `openNote` decrypts, and only for a `NoteUnlock`, which `verifyUnlock` (the couple's emailed code) or `recoveryUnlock` (the operator's audited recovery, `src/tools`) makes. Wall queries don't select it. Losing or changing the key makes every stored note unreadable.
- A note is inserted and `couple_email` changed under `noteLock`, so a change can't slip past the first note.
- The replay shows what the wall shows: both go through `onShow`, which never selects `private_text`. The notes the owner may show beside it come from a route of their own (`replayNotes`), only from guests who agreed to `REPLAY_NOTES_CONSENT_VERSION` or later.
- There are no seats: a guest's `table_no` is stored as 0, and `table_count` is only how many tables the wall draws.
- Where the couple are (yet to march in, on the stage, gone) is worked out by the wall: the server keeps each wall's latest `stage` in memory only, to turn down a cue they are needed for, and gives a wall the last day's moments (`recent`) to go on from.
- Several wall pages may be open, and the server does not know which is the venue's: what any of them reports is written down (two saying the same at once are one), and a moment is turned down only when every one says the couple are away.
- A `reset` the owner sends is written by the server as it is asked for (`keepReset`, past the daily cap), so that it holds with no screen open; the screen's own report of it then moves that row to when the screen did it (`moveReset`). Asked for again with nothing written since, within an hour, it moves that row on instead (`repeatReset`).
- A screen's `played` report may carry an `id`; it is acknowledged once dealt with, and the screen sends it again until it is. `heard` (in memory) is what stops one being written twice.
- Phones are told of moments by the cue the owner sends. What is done at the lead screen reaches them only two ways: `hush` (it dropped a waiting moment, or cut a farewell short) and a `march` or `farewell` it reports fresh that the server did not itself ask it for (`onPlayed`).
- Extras (the owner's atmosphere characters) are guest rows with `nickname` "" and `table_no` `EXTRA_TABLE_NO`. Anything that counts or lists guests must leave them out.
- Room view: the wall is the only authority on positions; the cache is seeded from the wall snapshot and kept current by `publish()`, with no queries of its own. Walls and phones have separate socket servers, because a wall's frames are up to 64 KB and a phone's 1 KB.
- Load test (no database, no env file): `node --import tsx scripts/guestbook-load.ts [seconds] [phones] [moving]`.
- Ownership: never read or write an event, guest or message by id alone; reach the event through `access` (creator or couple), then scope by that event. Only the creator deletes it, or the couple once the creator has no account (`canDelete`).
- Room state and the join/message/creation locks are in memory: keep the API a single PM2 process.
- No `/guestbook` path is under the global rate limiter: guests have venue-sized limits, owners have `mw.guestbookAdmin`, so other traffic on the venue's Wi-Fi can't block pause or hide.
- Every guestbook path takes bodies up to `GUESTBOOK_BODY_LIMIT`.
