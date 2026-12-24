# Digital guestbook: API and socket contract

Master copy (fndom links here). Backend: `src/guestbook`.

One guestbook, run by the organiser (`SYSTEM_R5`). Guests scan a per-table QR, pick a nickname and an avatar and leave messages; the LED "wall" page draws the tables and avatars; phones move their own avatar. Selfies never leave the phone: only part ids and colours are sent.

## Basics

- REST base `/guestbook`. Envelope `{ code, status, data }`; errors put `{ code, message, fieldName, typeOfError }` in `data`.
- Every request needs a `User-Agent` (browsers send it); every POST needs `Content-Type: application/json` (send `{}` when there is nothing to send).
- Times are ms epoch. Lengths are counted in code points (`[...text].length`): Chinese and most emoji count 1, joined emoji (👨‍👩‍👧) count several.

### Secrets

| Secret      | Given to       | Sent as                                   | Notes                                                             |
| ----------- | -------------- | ----------------------------------------- | ----------------------------------------------------------------- |
| join token  | QR codes       | path segment of `/guestbook/join/:token`  | 48 hex chars. Rotating blocks new joins; existing guests stay.    |
| guest token | one phone      | `X-Guest-Token` header / WS auth message  | Returned once by join. Keep in `localStorage`. Stored hashed.     |
| wall key    | the LED screen | `X-Wall-Key` header / WS auth message     | Read-only. Rotating closes open walls. Never put it in a URL path or query (a `#fragment` in the wall page link is fine: it isn't sent). |

The table number is not a secret: it goes in the fndom QR link next to the join token and is sent in the join body.

### Limits

| What                  | Value                                      |
| --------------------- | ------------------------------------------ |
| Tables                | 1–50                                       |
| Guests                | 20 per table, 500 in total                 |
| Submissions per guest | 3                                          |
| `title`               | 100                                        |
| `nickname`            | 20, required                               |
| `publicText`          | 100                                        |
| `privateText`         | 500 (newlines kept)                        |
| REST rate             | 3000/min per IP; 60/min per guest token    |
| Organiser rate        | 300/min per user; 100 failures/min per IP  |
| Public request body   | 8 KB (413 above it)                        |
| Actions               | 5/s per guest, extra ones silently dropped |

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

## Guest endpoints

Shapes:

- `State` = `{ title, tableCount, isOpen, isPaused }`
- `Guest` = `{ id, nickname, tableNo, avatar }`
- `OwnMessage` = `{ id, publicText: string|null, hasPrivateText: boolean, createdAt }` (the private note is never sent back)
- `Me` = `{ guest: Guest, event: State, messages: OwnMessage[], messagesRemaining }`

| Method + path          | Auth        | Body                             | `data`                                                             | Errors (`data.code`)                                                                                      |
| ---------------------- | ----------- | -------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `GET /join/:token`     | join token  |                                  | `State` + `{ maxGuestsPerTable, maxMessagesPerGuest, fullTables }` | 404 `entity_not_found`                                                                                    |
| `POST /join/:token`    | join token  | `{ nickname, tableNo, avatar }`  | `Me` + `{ guestToken }`                                            | 403 `guestbook_closed`; 400 `invalid_request_nickname` / `_avatar` / `_tableNo` (`typeOfError: "limit"` = table full) / `_guests` |
| `GET /me`              | guest token |                                  | `Me`                                                               | 401 `unauthorized_access` (removed or unknown: forget the token)                                          |
| `POST /me/avatar`      | guest token | `{ avatar }`                     | `Me`                                                               | 401; 403; 400 `invalid_request_avatar`                                                                    |
| `POST /me/messages`    | guest token | `{ publicText?, privateText? }`  | `{ message: OwnMessage, messagesRemaining }`                       | 401; 403; 400 `invalid_request_publicText` (both blank) / `_privateText` / `_messages` (limit)            |

**Rescanning**: if the phone has a stored guest token, call `GET /me` first. `POST /join/:token` with a valid `X-Guest-Token` also returns that guest unchanged instead of creating another.

## Wall

`GET /guestbook/wall` with `X-Wall-Key` → snapshot (401 `unauthorized_access` for a wrong key):

```json
{
  "title": "…", "tableCount": 12, "isOpen": true, "isPaused": false,
  "guests": [{ "id": 1, "nickname": "…", "tableNo": 3, "avatar": {} }],
  "messages": [{ "id": 1, "guestId": 1, "publicText": "…", "createdAt": 0 }]
}
```

`messages` holds only visible messages with public text, oldest first.

## WebSockets

`wss://<api>/guestbook/ws/wall` and `wss://<api>/guestbook/ws/phone`. The `Origin` must be in `ALLOWED_ORIGINS` (else 403 on the upgrade). JSON text frames only, client frames ≤ 1 KB. The first message must be the auth message, within 5 s. The server pings every 25 s.

| Close code | Meaning                                              | Client should           |
| ---------- | ---------------------------------------------------- | ----------------------- |
| 4000       | this guest opened a newer socket                     | stop, don't reconnect   |
| 4401       | bad or rotated key, removed guest, auth missing/late | don't retry the same secret blindly (for a phone, check `GET /me`) |
| 1011       | server error                                         | reconnect with back-off |

### Wall

Send `{ "type": "auth", "key": "<wall key>" }`. The server answers `{ "type": "snapshot", ...snapshot }`, then:

| Message                                                   | Meaning                                           |
| --------------------------------------------------------- | ------------------------------------------------- |
| `{ type: "guest_joined", guest }`                         | new avatar                                        |
| `{ type: "guest_updated", guest }`                        | avatar changed                                    |
| `{ type: "guest_removed", guestId }`                      | drop the avatar and its messages                  |
| `{ type: "message_added", message }`                      | new (or unhidden) message: show for about 10 s    |
| `{ type: "message_removed", messageId }`                  | hidden or deleted: take it down now               |
| `{ type: "event_updated", title, tableCount, isOpen, isPaused }` |                                            |
| `{ type: "action", guestId, action }`                     | see below                                         |

Upsert by id (a change made while the snapshot was loading may arrive again after it) and ignore ids you don't know. Reconnecting gives a fresh snapshot. The wall sends nothing after auth.

`action` is one of `up`, `down`, `left`, `right`, `say_hi`, `say_greeting`. Positions live only on the wall. `say_greeting` = show that guest's newest visible `publicText` (nothing if they have none).

### Phone

Send `{ "type": "auth", "token": "<guest token>" }` → `{ "type": "ready", "isPaused": false }`. Then send `{ "type": "action", "action": "up" }`. The server only pushes `{ type: "event_updated", title, tableCount, isOpen, isPaused }`. Unknown messages are ignored.

## Organiser endpoints

`/guestbook/admin/*`: fndom login cookie, `X-CSRF-Token` on POST, role `SYSTEM_R5` (else 401 `token_invalid` / 403). Not under the global per-IP limit (see Limits).

- `AdminEvent` = `State` + `{ joinToken, wallKey, guestCount, messageCount, createdAt }`
- `AdminGuest` = `Guest` + `{ messageCount, createdAt }`
- `AdminMessage` = `{ id, guestId, nickname, tableNo, publicText, privateText, isHidden, createdAt }`

| Method + path                    | Body                                          | `data`                                                             |
| -------------------------------- | --------------------------------------------- | ------------------------------------------------------------------ |
| `GET /event`                     |                                               | `{ event: AdminEvent \| null }` (null = not set up)                 |
| `POST /event`                    | `{ title?, tableCount?, isOpen?, isPaused? }` | `AdminEvent`. The first save creates it and needs `title` + `tableCount` (closed unless `isOpen`). 400 `invalid_request_tableCount` (`limit`) if a table being removed has guests. |
| `POST /event/rotate-join-link`   | `{}`                                          | `AdminEvent`                                                       |
| `POST /event/rotate-wall-key`    | `{}`                                          | `AdminEvent`                                                       |
| `GET /guests`                    |                                               | `{ guests: AdminGuest[] }`                                         |
| `POST /guests/:id/delete`        | `{}`                                          | `{ deleted: true }` (their messages go too)                        |
| `GET /messages`                  |                                               | `{ messages: AdminMessage[] }`                                     |
| `POST /messages/:id/hide`        | `{}`                                          | `{ updated: true }`                                                |
| `POST /messages/:id/unhide`      | `{}`                                          | `{ updated: true }`                                                |
| `POST /messages/:id/delete`      | `{}`                                          | `{ deleted: true }`                                                |
| `GET /export`                    |                                               | CSV file (UTF-8 with BOM), private notes included, not the envelope |

A deleted message no longer counts towards its guest's 3.

## Data and deletion

- Stored: nickname, table number, avatar part ids/colours, messages and private notes. No photo, name, email or IP.
- Kept until the organiser deletes it; there is no automatic purge.
- "Delete" in the organiser screen is a soft delete: gone from every screen and export, the row stays in the database. Permanent erasure is a manual database step (the `tb_guestbook_*` tables).
- The guestbook isn't linked to any fndom account, so deleting an account doesn't touch it. Guests have no self-service delete; they ask the organiser.
