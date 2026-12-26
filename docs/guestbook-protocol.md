# Digital guestbook: API and socket contract

Master copy (fndom links here). Backend: `src/guestbook`.

Any signed-in user can create guestbooks (the "owner"); each is its own session. Guests scan the guestbook's one QR code, pick a nickname and an avatar and leave messages; the LED "wall" page draws the room and the avatars; phones move their own avatar. Selfies never leave the phone: only part ids and colours are sent.

## Basics

- REST base `/guestbook`. Envelope `{ code, status, data }`; errors put `{ code, message, fieldName, typeOfError }` in `data`.
- Every request needs a `User-Agent` (browsers send it); every POST needs `Content-Type: application/json` (send `{}` when there is nothing to send).
- Times are ms epoch. Lengths are counted in code points (`[...text].length`): Chinese and most emoji count 1, joined emoji (👨‍👩‍👧) count several.

### Secrets

| Secret      | Given to       | Sent as                                  | Notes                                                                                                                                    |
| ----------- | -------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| join token  | QR code, link  | path segment of `/guestbook/join/:token` | 48 hex chars. Rotating blocks new joins; existing guests stay.                                                                           |
| guest token | one phone      | `X-Guest-Token` header / WS auth message | Returned once by join. Keep in `localStorage`. Stored hashed.                                                                            |
| wall key    | the LED screen | `X-Wall-Key` header / WS auth message    | Read-only. Rotating closes open walls. Never put it in a URL path or query (a `#fragment` in the wall page link is fine: it isn't sent). |

There is one way in: `<fndom>/g/<join token>`, printed as a single QR code. There are no seats. `tableCount` is only how many (unnumbered) tables the wall draws as scenery. Everyone appears at the wall's entrance and walks freely. A `?t=` on an old link, or a `tableNo` in the join body, is ignored. (The `table_no` column remains and is always 0.)

A phone keeps one session per guestbook, keyed by `guestbookId`, so it can take part in several. `guestbookId` is not a secret.

### Limits

| What                  | Value                                                                            |
| --------------------- | -------------------------------------------------------------------------------- |
| Guestbooks            | 5 per account, 50 ever (deleted included); 10 creations/hour                     |
| Sockets               | 5 screens per guestbook, 200 screens and 3000 phones in total (close 1013 above) |
| Tables                | 1–50                                                                             |
| Guests                | 500 per guestbook                                                                |
| Submissions per guest | 3                                                                                |
| `title`               | 100                                                                              |
| `nickname`            | 20, required                                                                     |
| `publicText`          | 100                                                                              |
| `privateText`         | 500 (newlines kept)                                                              |
| REST rate             | 3000/min per IP; 60/min per guest token                                          |
| Owner rate            | 300/min per user; 100 anonymous fails/IP                                         |
| Request body          | 8 KB, owner too (413 above it)                                                   |
| Actions               | 5/s per guest, extra ones silently dropped                                       |

Text is trimmed and control/bidi characters are removed. Blank or invisible-only counts as empty.

### Avatar

All eight keys required, unknown keys dropped:

```json
{
  "hair": "short|long|bob|bun|ponytail|curly|spiky|bald",
  "top": "tshirt|shirt|suit|dress|hoodie",
  "bottom": "trousers|shorts|skirt",
  "accessory": "none|glasses|cap|flower|bowtie",
  "skinColor": "#rrggbb",
  "hairColor": "#rrggbb",
  "topColor": "#rrggbb",
  "bottomColor": "#rrggbb"
}
```

The server returns colours lower-cased. The part lists live in `Guestbook.constants.ts` (`AVATAR_PARTS`).

### Open and paused

- **Closed** (`isOpen: false`): no joining, avatar changes or messages (403 `guestbook_closed`). Viewing and moving still work.
- **Paused** (`isPaused: true`): actions are ignored. Joins and messages are still accepted and pushed; the wall should hold its speech bubbles while paused.

Open, paused, realtime messages and every limit except the account's own are per guestbook.

## Guest endpoints

Shapes:

- `State` = `{ title, tableCount, isOpen, isPaused }`
- `Guest` = `{ id, nickname, avatar }`
- `OwnMessage` = `{ id, publicText: string|null, hasPrivateText: boolean, createdAt }` (the private note is never sent back)
- `Me` = `{ guestbookId, guest: Guest, event: State, messages: OwnMessage[], messagesRemaining }`

| Method + path       | Auth        | Body                                   | `data`                                           | Errors (`data.code`)                                                                               |
| ------------------- | ----------- | -------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `GET /join/:token`  | join token  |                                        | `State` + `{ guestbookId, maxMessagesPerGuest }` | 404 `entity_not_found`                                                                             |
| `POST /join/:token` | join token  | `{ nickname, avatar, consentVersion }` | `Me` + `{ guestToken }`                          | 403 `guestbook_closed`; 400 `invalid_request_nickname` / `_avatar` / `_guests`, `consent_required` |
| `GET /me`           | guest token |                                        | `Me`                                             | 401 `unauthorized_access` (removed or unknown: forget the token)                                   |
| `POST /me/avatar`   | guest token | `{ avatar }`                           | `Me`                                             | 401; 403; 400 `invalid_request_avatar`                                                             |
| `POST /me/messages` | guest token | `{ publicText?, privateText? }`        | `{ message: OwnMessage, messagesRemaining }`     | 401; 403; 400 `invalid_request_publicText` (both blank) / `_privateText` / `_messages` (limit)     |

**Rescanning**: if the phone has a stored guest token, call `GET /me` first. `POST /join/:token` with a valid `X-Guest-Token` also returns that guest unchanged instead of creating another (no `consentVersion` needed).

## Wall

`GET /guestbook/wall` with `X-Wall-Key` → snapshot (401 `unauthorized_access` for a wrong key):

```json
{
  "title": "…",
  "tableCount": 12,
  "isOpen": true,
  "isPaused": false,
  "guests": [{ "id": 1, "nickname": "…", "avatar": {} }],
  "messages": [{ "id": 1, "guestId": 1, "publicText": "…", "createdAt": 0 }]
}
```

`messages` holds only visible messages with public text, oldest first.

## WebSockets

`wss://<api>/guestbook/ws/wall` and `wss://<api>/guestbook/ws/phone`. The `Origin` must be in `ALLOWED_ORIGINS` (else 403 on the upgrade). JSON text frames only, client frames ≤ 1 KB. The first message must be the auth message, within 5 s. The server pings every 25 s.

| Close code | Meaning                                                                 | Client should                                                      |
| ---------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 4000       | this guest opened a newer socket                                        | stop, don't reconnect                                              |
| 4401       | bad or rotated key, removed guest, deleted guestbook, auth missing/late | don't retry the same secret blindly (for a phone, check `GET /me`) |
| 1013       | too many screens or phones connected                                    | reconnect with back-off                                            |
| 1011       | server error                                                            | reconnect with back-off                                            |

### Wall

Send `{ "type": "auth", "key": "<wall key>" }`. The server answers `{ "type": "snapshot", ...snapshot }`, then:

| Message                                                          | Meaning                                        |
| ---------------------------------------------------------------- | ---------------------------------------------- |
| `{ type: "guest_joined", guest }`                                | new avatar                                     |
| `{ type: "guest_updated", guest }`                               | avatar changed                                 |
| `{ type: "guest_removed", guestId }`                             | drop the avatar and its messages               |
| `{ type: "message_added", message }`                             | new (or unhidden) message: show for about 10 s |
| `{ type: "message_removed", messageId }`                         | hidden or deleted: take it down now            |
| `{ type: "event_updated", title, tableCount, isOpen, isPaused }` |                                                |
| `{ type: "action", guestId, action }`                            | see below                                      |
| `{ type: "cue", cue }`                                           | the owner is playing a moment, see below       |

Upsert by id (a change made while the snapshot was loading may arrive again after it) and ignore ids you don't know. Reconnecting gives a fresh snapshot. The wall sends nothing after auth.

`action` is one of `up`, `down`, `left`, `right`, `say_hi`, `say_greeting`, `jump`. Positions live only on the wall. `jump` = one hop on the spot; a second one before landing is ignored. `say_greeting` = show that guest's newest visible `publicText` (nothing if they have none).

`cue` is one of `march`, `rings`, `kiss`, `toast`, `cake`, `dance`, `bouquet`, `photo`, `finale` (a wedding moment, which the wall plays out and ends by itself; a new one replaces it), `lights` (switches between day and evening) or `stop`. Moments are live only: nothing is stored, and a screen that is not connected at that instant misses it. Pause does not hold them back. The wall can also be driven from its own keyboard and on-screen buttons, which send nothing to the server.

### Phone

Send `{ "type": "auth", "token": "<guest token>" }` → `{ "type": "ready", "isPaused": false }`. Then send `{ "type": "action", "action": "up" }`. The server pushes `{ type: "event_updated", title, tableCount, isOpen, isPaused }` and `{ type: "cue", cue }` (to tell the guest what is on the screen: sent only when at least one wall got it, except `stop`, which always is). Unknown messages are ignored.

## Owner endpoints

`/guestbook/admin/*`: fndom login cookie and `X-CSRF-Token` on POST; any role (else 401 `token_invalid` / 403 `csrf_invalid`). Not under the global per-IP limit (see Limits).

Every `:id` must be a guestbook the signed-in user owns, and `:guestId` / `:messageId` must belong to it. Anything else, including someone else's guestbook (admins too), is 404 `entity_not_found`.

- `Summary` = `State` + `{ id, guestCount, messageCount, createdAt }`
- `AdminEvent` = `Summary` + `{ joinToken, wallKey }`
- `AdminGuest` = `Guest` + `{ messageCount, createdAt }`
- `AdminMessage` = `{ id, guestId, nickname, publicText, privateText, isHidden, createdAt }`

| Method + path (under `/events`)        | Body                                          | `data`                                                                                               |
| -------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `GET /`                                |                                               | `{ guestbooks: Summary[], maxGuestbooks }`                                                           |
| `POST /`                               | `{ title, tableCount, isOpen?, isPaused? }`   | `AdminEvent` (closed unless `isOpen`). 400 `invalid_request_guestbooks` (`limit`); 429 above 10/hour |
| `GET /:id`                             |                                               | `AdminEvent`                                                                                         |
| `POST /:id`                            | `{ title?, tableCount?, isOpen?, isPaused? }` | `AdminEvent`                                                                                         |
| `POST /:id/delete`                     | `{}`                                          | `{ deleted: true }`: links and sessions stop, sockets close                                          |
| `POST /:id/rotate-join-link`           | `{}`                                          | `AdminEvent`                                                                                         |
| `POST /:id/rotate-wall-key`            | `{}`                                          | `AdminEvent`                                                                                         |
| `POST /:id/cue`                        | `{ cue }`                                     | `{ screens }`: how many open walls got it (0 = none). 400 `invalid_request_cue`                      |
| `GET /:id/guests`                      |                                               | `{ guests: AdminGuest[] }`                                                                           |
| `POST /:id/guests/:guestId/delete`     | `{}`                                          | `{ deleted: true }` (their messages go too)                                                          |
| `GET /:id/messages`                    |                                               | `{ messages: AdminMessage[] }`                                                                       |
| `POST /:id/messages/:messageId/hide`   | `{}`                                          | `{ updated: true }`                                                                                  |
| `POST /:id/messages/:messageId/unhide` | `{}`                                          | `{ updated: true }`                                                                                  |
| `POST /:id/messages/:messageId/delete` | `{}`                                          | `{ deleted: true }`                                                                                  |
| `GET /:id/export`                      |                                               | CSV file (UTF-8 with BOM), private notes included, not the envelope                                  |

A deleted message no longer counts towards its guest's 3.

## Data and deletion

- Stored: nickname, avatar part ids/colours, messages, private notes, and when the guest agreed to the privacy policy and which version. No photo, name, email or IP.
- Kept until the owner deletes it; there is no automatic purge.
- "Delete" (a message, a guest or a whole guestbook) is a soft delete: gone from every screen and export, the row stays in the database. Permanent erasure is a manual database step (the `tb_guestbook_*` tables).
- Each guestbook is linked to its owner's account (`user_id`). There is no self-service account deletion: when erasing an account by hand, erase its `tb_guestbook_*` rows too. Guests have no self-service delete; they ask the owner.
