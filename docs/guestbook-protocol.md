# Digital guestbook: API and socket contract

Master copy (fndom links here). Backend: `src/guestbook`.

Any signed-in user can create guestbooks (the "owner", with the couple it names: see [Owner endpoints](#owner-endpoints)); each is its own session. Guests scan the guestbook's one QR code, pick a nickname and an avatar and leave messages; the LED "wall" page draws the room and the avatars; phones move their own avatar. Selfies never leave the phone: only part ids and colours are sent.

## Basics

- REST base `/guestbook`. Envelope `{ code, status, data }`; errors put `{ code, message, fieldName, typeOfError }` in `data`.
- Every request needs a `User-Agent` (browsers send it); every POST needs `Content-Type: application/json` (send `{}` when there is nothing to send).
- Times are ms epoch. Lengths are counted in code points (`[...text].length`): Chinese and most emoji count 1, joined emoji (👨‍👩‍👧) count several.

### Secrets

| Secret      | Given to       | Sent as                                  | Notes                                                                                                                                                                                    |
| ----------- | -------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| join token  | QR code, link  | path segment of `/guestbook/join/:token` | 48 hex chars. Rotating blocks new joins; existing guests stay.                                                                                                                           |
| guest token | one phone      | `X-Guest-Token` header / WS auth message | Returned once by join. Keep in `localStorage`. Stored hashed.                                                                                                                            |
| wall key    | the LED screen | `X-Wall-Key` header / WS auth message    | Reads, and reports what it played (see [Replay](#replay)). Rotating closes open walls. Never put it in a URL path or query (a `#fragment` in the wall page link is fine: it isn't sent). |

There is one way in: `<fndom>/g/<join token>`, printed as a single QR code. There are no seats. `tableCount` is only how many (unnumbered) tables the wall draws as scenery. Everyone appears at the wall's entrance and walks freely. A `?t=` on an old link, or a `tableNo` in the join body, is ignored. (The `table_no` column remains: 0 for every guest, 65535 to mark an [extra](#extras).)

A phone keeps one session per guestbook, keyed by `guestbookId`, so it can take part in several. `guestbookId` is not a secret.

### Limits

| What                   | Value                                                                            |
| ---------------------- | -------------------------------------------------------------------------------- |
| Guestbooks             | 5 created per account, 50 ever (deleted included); 10 creations/hour             |
| Sockets                | 5 screens per guestbook, 200 screens and 3000 phones in total (close 1013 above) |
| Frames from a client   | 1 KB from a phone, 64 KB from a wall (close 1009 above)                          |
| Tables                 | 1–50                                                                             |
| Guests                 | 500 per guestbook                                                                |
| Extras                 | 40 per guestbook, not counted as guests                                          |
| Messages per guest     | 3 with `publicText`                                                              |
| Secret notes per guest | 3 with `privateText` alone, counted apart from the messages                      |
| `title`                | 100                                                                              |
| `nickname`             | 20, required (only an extra's is empty)                                          |
| `publicText`           | 100                                                                              |
| `privateText`          | 500 (newlines kept)                                                              |
| REST rate              | 3000/min per IP; 60/min per guest token                                          |
| Owner rate             | 300/min per user; 100 anonymous fails/IP                                         |
| Request body           | 8 KB, owner too (413 above it)                                                   |
| Actions                | 5/s per guest, extra ones silently dropped                                       |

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

### Extras

Characters the guestbook's owner adds by hand, for atmosphere while there are few guests. An extra reaches walls and phones as any other `Guest`, **with `nickname: ""`**: a real guest's can't be blank, so that is how a client knows one. It has no messages, no token anyone holds and no consent on record, and it is not counted or listed as a guest.

- The owner sets how many there are (`POST /:id/extras`); they stay until the owner takes them away, then leave as `guest_removed`.
- The wall draws no name for one, doesn't greet it by name at the arch, never picks it to catch the bouquet, and walks it about by itself. A phone only mirrors, as for anyone.
- Stored as a `tb_guestbook_guest` row with `nickname` "" and `table_no` 65535.

### Message choices

The quick messages offered on a guest's phone. `wishes` is `null` for the standard six (fndom holds them), else 1 to 6 of:

- `{ "id": "love" }`: a ready-made one. Its words are in fndom's locales; a phone leaves out an id it doesn't know.
- `{ "icon": "love", "en": "…", "zh": "…" }`: the owner's own words. At least one language; `en` up to 24 characters, `zh` up to 10. A phone shows its own language, or else the other.

`id` and `icon` are 1–16 of `a-z`, and both lists live in fndom. What a guest picks is sent as an ordinary `publicText`, so a later change to the choices alters nothing already sent. The owner sets them with `POST /:id` (`"wishes": null` goes back to the standard ones), and phones and walls get an `event_updated`.

### Open and paused

- **Closed** (`isOpen: false`): no joining, avatar changes or messages (403 `guestbook_closed`). Viewing and moving still work.
- **Paused** (`isPaused: true`): actions are ignored. Joins and messages are still accepted and pushed; the wall should hold its speech bubbles while paused.

Open, paused, realtime messages and every limit except the account's own are per guestbook.

## Guest endpoints

Shapes:

- `State` = `{ title, tableCount, isOpen, isPaused, wishes }` (`wishes`: see [Message choices](#message-choices))
- `Guest` = `{ id, nickname, avatar }`
- `OwnMessage` = `{ id, publicText: string|null, hasPrivateText: boolean, createdAt }` (the private note is never sent back)
- `Me` = `{ guestbookId, guest: Guest, event: State, messages: OwnMessage[], messagesRemaining, secretNotesRemaining }`: what may still be sent, messages (those with `publicText`) and secret notes apart

| Method + path       | Auth        | Body                                   | `data`                                                             | Errors (`data.code`)                                                                               |
| ------------------- | ----------- | -------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `GET /join/:token`  | join token  |                                        | `State` + `{ guestbookId, maxMessagesPerGuest }`                   | 404 `entity_not_found`                                                                             |
| `POST /join/:token` | join token  | `{ nickname, avatar, consentVersion }` | `Me` + `{ guestToken }`                                            | 403 `guestbook_closed`; 400 `invalid_request_nickname` / `_avatar` / `_guests`, `consent_required` |
| `GET /me`           | guest token |                                        | `Me`                                                               | 401 `unauthorized_access` (removed or unknown: forget the token)                                   |
| `POST /me/avatar`   | guest token | `{ avatar }`                           | `Me`                                                               | 401; 403; 400 `invalid_request_avatar`                                                             |
| `POST /me/messages` | guest token | `{ publicText?, privateText? }`        | `{ message: OwnMessage, messagesRemaining, secretNotesRemaining }` | 401; 403; 400 `invalid_request_publicText` (both blank) / `_privateText` / `_messages` (limit)     |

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
  "messages": [{ "id": 1, "guestId": 1, "publicText": "…", "createdAt": 0 }],
  "recent": [{ "cue": "march", "ago": 60000 }],
  "newcomers": [7],
  "now": 0
}
```

`messages` holds only visible messages with public text, oldest first. `recent` is what screens have reported playing in the last 24 hours (see [Replay](#replay)), the lights apart, the latest 500 at most, oldest first, with how many ms ago: a screen opened or reconnected part way through the day goes on from it (see [The stage](#the-stage)). `newcomers` are the ids of those who have joined since the last `farewell` in `recent` began (none: an empty list): they did not leave with everyone else. `now` is the server's clock as the snapshot was made (epoch ms, the clock of `createdAt`): a screen back after a drop tells from it how long ago each message was written, so that only one written after a goodbye brings its writer back.

## WebSockets

`wss://<api>/guestbook/ws/wall` and `wss://<api>/guestbook/ws/phone`. The `Origin` must be in `ALLOWED_ORIGINS` (else 403 on the upgrade). JSON text frames only; client frames ≤ 1 KB from a phone and ≤ 64 KB from a wall. The first message must be the auth message, within 5 s. The server pings every 25 s.

| Close code | Meaning                                                                 | Client should                                                      |
| ---------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 4000       | this guest opened a newer socket                                        | stop, don't reconnect                                              |
| 4401       | bad or rotated key, removed guest, deleted guestbook, auth missing/late | don't retry the same secret blindly (for a phone, check `GET /me`) |
| 1013       | too many screens or phones connected                                    | reconnect with back-off                                            |
| 1011       | server error                                                            | reconnect with back-off                                            |

### Wall

Send `{ "type": "auth", "key": "<wall key>", "screen": "<random id>" }`. `screen` is optional (1–64 of `A-Za-z0-9_-`), made once per page and sent again on every reconnect, and `"off": true` is added when the screen's room switch is off; see [Room view](#room-view). The server answers `{ "type": "snapshot", ...snapshot, "acks": true }` (`acks`: numbered `played` reports are answered, see [Replay](#replay)), then:

| Message                                  | Meaning                                        |
| ---------------------------------------- | ---------------------------------------------- |
| `{ type: "guest_joined", guest }`        | new avatar                                     |
| `{ type: "guest_updated", guest }`       | avatar changed                                 |
| `{ type: "guest_removed", guestId }`     | drop the avatar and its messages               |
| `{ type: "message_added", message }`     | new (or unhidden) message: show for about 10 s |
| `{ type: "message_removed", messageId }` | hidden or deleted: take it down now            |
| `{ type: "event_updated", ...State }`    |                                                |
| `{ type: "action", guestId, action }`    | see below                                      |
| `{ type: "cue", cue }`                   | the owner is playing a moment, see below       |
| `{ type: "report", on, lead }`           | whether to send `scene`, see Room view         |
| `{ type: "ack", id }`                    | that `played` report has been dealt with       |

Upsert by id (a change made while the snapshot was loading may arrive again after it) and ignore ids you don't know, and message types you don't know. Reconnecting gives a fresh snapshot. After auth a wall sends `played` (see [Replay](#replay)), `stage` (see [The stage](#the-stage)), `hush` and `scene`: its switch when that changes, and the picture only once the server has asked for it.

`action` is one of `up`, `down`, `left`, `right`, `say_hi`, `say_greeting`, `jump`. Positions live only on the wall. `jump` = one hop on the spot; a second one before landing is ignored. `say_greeting` = show that guest's newest visible `publicText` (nothing if they have none).

`cue` is one of `march`, `rings`, `kiss`, `toast`, `cake`, `dance`, `bouquet`, `photo`, `finale`, `farewell` (a wedding moment, which the wall plays out and ends by itself; a new one replaces it), `lights` (switches between day and evening), `stop` or `reset`. Moments are live only: a screen that is not connected at that instant misses it. Pause does not hold them back. The wall can also be driven from its own keyboard and on-screen buttons. Whatever a screen plays, however it was asked to, it reports, and that is what the [replay](#replay) keeps. A `reset` the owner sends is also written down by the server as it takes the request, so that it holds with no screen open (see [Replay](#replay)).

`{ "type": "hush" }` from a wall: something done at the screen itself has dropped a moment still waiting to play, or cut a `farewell` short. The server passes it to every phone of the guestbook as `{ "type": "hush" }`, at most once every 200 ms: a phone then does not announce what was waiting, and stops saying goodbye; a line about anything else stays. It heeds it only from the screen phones follow (see [Room view](#room-view)), or from any while none leads: what is done at another screen does not change what phones show. An old server or phone ignores it.

### The stage

The couple are not on a screen's stage until the march-in brings them. A screen is in one of three states, which it works out itself:

| `stage` | Meaning                                                                            | Becomes                                  |
| ------- | ---------------------------------------------------------------------------------- | ---------------------------------------- |
| `away`  | yet to march in: the start of a day (4 am to 4 am) and after `reset`               | `here` with `march`                      |
| `here`  | the couple are on the stage                                                        | `gone` when a `farewell` has ended       |
| `gone`  | the `farewell` has run its course: the guests have walked out, and then the couple | `away` with `reset`, `here` with `march` |

While not `here`, a screen turns down every moment but `march` (`lights` and `stop` are never turned down), and `farewell` can be cut short with `stop`, which leaves everyone where they were. A moment picked while the couple are still marching in waits for them to arrive. A guest who sends an action or a message after everyone has gone walks in again; guests who join then walk in as usual. `reset` puts the couple off the stage, brings every guest back and stops whatever is playing.

A screen says `{ "type": "stage", "stage": "away" }` after each `snapshot` and whenever it changes. The server keeps it for as long as the connection, to answer the owner: see `POST /:id/cue`. A screen that never says is an older page, and nothing is turned down on its account. An old server ignores `stage`.

### Replay

The day can be played back to the owner. Guests, extras and messages are kept already; a screen also reports each moment it starts, and the lights, so those can be played again:

```json
{ "type": "played", "cue": "bouquet", "catcher": 7, "ago": 0, "id": 12 }
```

- `cue`: a wedding moment, `lights_on`, `lights_off` (how the lights were left, not the switch), `stop` or `reset`. `catcher` (a guest id) is who caught the bouquet. `ago` is how many ms ago it was played, up to a day, for a screen that was offline: it keeps them and sends them after its next `snapshot`. A bad message is ignored, never answered.
- `id` (optional, a positive whole number) is the screen's own number for the report, counting up for as long as the page is open. The server answers `{ "type": "ack", "id": 12 }` once it has dealt with it: written down, or left out as a repeat or as over the limit. A screen on a server that said `acks` keeps a report until then and sends it again on its next connection, so that one sent into a dead link is not lost; a report with the same `screen` and `id` as one already written is not written twice. (What has been written is remembered in memory: across a server restart a report can be kept twice.)
- Reports from **different screens** of one guestbook with the same `cue` within 5 s are one (the first one's `catcher` stands); a screen's own are all kept, save one sent again.
- Limits: one connection may report 60 at once (all a screen keeps while offline), then one every 5 s, and the rest are dropped unread. A guestbook keeps at most 500 reported in any 24 hours, whatever their `ago`.
- A `reset` sent with `POST /:id/cue` is written by the server as it takes the request, so that it holds with no screen open. A screen that carries it out reports it like any other, and that report **moves** what was written to when the screen did it (within 5 s), so that a moment still being reported is not put after it. A `reset` is never dropped for the daily limit when the owner asked for it. One asked for again within an hour, with nothing written since, moves that row on instead of adding another.
- A `march` or `farewell` reported less than 5 s old is passed to the phones as `{ "type": "cue", "cue": "farewell" }` (or `"march"`), by the same rule as `hush` below: phones hear of what the couple pick from the server, and this is how they hear of one begun at the screen. It is not passed on when that screen was asked for it in the last 25 s and had not yet reported it (nor, for a `farewell`, sent `hush` since): the phones had it from the cue, and perhaps a `stop` since.
- An old server ignores `played`.

`GET /guestbook/admin/events/:id/replay` (creator or couple, never by wall key) → `Replay`:

```json
{
  "title": "…",
  "tableCount": 12,
  "guests": [{ "id": 1, "nickname": "…", "avatar": {}, "createdAt": 0 }],
  "messages": [{ "id": 1, "guestId": 1, "publicText": "…", "createdAt": 0 }],
  "moments": [{ "cue": "bouquet", "catcherId": 1, "createdAt": 0 }]
}
```

`Replay` also carries `isCouple`: whether this account may unlock the notes.

It shows what a wall may show, and no more: guests who are still there (extras too), their visible messages with public text, and never a private note. A removed guest's `catcherId` is `null`. Pause is not recorded.

`GET /guestbook/admin/events/:id/replay/notes` (the couple with an unlock only, see [Secret notes](#secret-notes); never by wall key) → `{ "notes": [{ "id": 1, "guestId": 1, "nickname": "…", "text": "…", "createdAt": 0 }] }`, oldest first: the private notes the couple may choose to show beside the replay. A note is here only when its message is neither hidden nor deleted, its guest is still there, and that guest agreed to privacy policy `2026-12-28` or later (the first that says a note may be shown in a replay; an earlier or missing version never). A note with no public text counts too. The answer is what stands at that moment, so ask again each time the notes are shown.

### Phone

Send `{ "type": "auth", "token": "<guest token>" }` → `{ "type": "ready", "isPaused": false }`. Then send `{ "type": "action", "action": "up" }`, and `{ "type": "watch", "on": true }` for the [Room view](#room-view). The server pushes `{ type: "event_updated", ...State }` and `{ type: "cue", cue }` (to tell the guest what is on the screen: sent only when at least one wall got it, except `stop` and `reset`, which always are; a march-in or goodbye begun at the screen is sent too), and `{ type: "hush" }` (see [WebSockets, Wall](#wall-1)). Unknown messages are ignored, both ways.

### Room view

A guest's phone can show a close-up of the big screen with their own character. **The wall is the only authority on positions**: it reports what changed, and the server keeps the latest picture in memory and forwards it at once. Phones never get other guests' presses. Nothing is stored.

```
wall  -- scene -->  server  -- room -->  phones that are watching
      <-- report --          <-- watch --
```

**The wall keeps its picture to itself until it is asked.** It sends one only after `{ "type": "report", "on": true }` on that connection, and stops at `on: false`. (A server without the room view never asks, and would close a wall that sent a large frame.) `on: true` is sent to one wall, the leader, while at least one phone is watching. Every `on: true` must be answered with a full frame. `lead` says whether phones follow this screen: one with its switch on and `lead: false` says so beside the switch. A wall is told when either changes (a wall that never hears otherwise leads), at most 4 times a second, and nothing more while it has over 64 KB unread; what stands then is sent afterwards.

The switch: `"off": true` in `auth`, and `{ "type": "scene", "v": 1, "off": true|false }` whenever it changes, from any wall, asked or not. A frame with `off` says nothing else.

Wall → server, up to 4 times a second and only when something changed, plus an empty `{ "type": "scene", "v": 1 }` every 5 s:

```jsonc
{
  "type": "scene",
  "v": 1, // world geometry version (see below)
  "full": true, // every field below, every guest in p: replaces the picture
  "size": [1920, 1080], // the wall's size in CSS pixels, each 100..20000
  "p": [[7, 5012, 6300, 2500, 600]], // [guestId, x, y, hiMs?, hopMs?]: changed guests only
  "moment": ["kiss", 1200, 0], // [name or "", elapsedMs, catcher guestId or 0]
  "evening": false, // the lights
  "notes": [[31, 0, 9000]], // every note up now: [messageId, greeting 0|1, remainingMs]
  "stage": ["here", []], // [see The stage, ids of those who have walked back in since everyone went]
}
```

`p` holds at most 540 (500 guests and 40 extras).

`x` and `y` are whole numbers 0..9999 in ten-thousandths of the floor: where the guest is heading, or where they are while walking in from the entrance. During `farewell` it is their standing place, from which wall and phone work out the same way out. The wall sends ids and numbers only; the server adds the words. `moment` names are the wedding cues (not `lights`, `stop` or `reset`).

A bad frame (wrong type or range, an unknown moment) is ignored whole; unknown guest and message ids are left out. The wall is never closed for one.

Server → phone:

| Message                                                                            | Meaning                                                                                                   |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `{ type: "room", full: true, v, size, guests, p, moment, evening, notes, stage? }` | the whole picture: `guests` are `Guest`s, `notes` are `[messageId, guestId, text, greeting, remainingMs]` |
| `{ type: "room", v, size?, p?, moment?, evening?, notes?, stage? }`                | what changed; with nothing, a sign of life                                                                |
| `{ type: "room_guest", guest }`                                                    | joined, or changed their look                                                                             |
| `{ type: "room_gone", guestId }`                                                   | removed: drop them and their notes                                                                        |
| `{ type: "room_off" }`                                                             | no screen with its switch on                                                                              |

- Send `watch` with `on: true` while the view is on screen and visible, `on: false` when not, and again after every reconnect (`ready`). Times are what is left, or has passed, when sent.
- Only visible messages with public text are ever in `notes`; while paused `notes` is empty. A removed guest or a hidden or deleted message leaves phones at once.
- A phone gets a full picture at most once every 2 s (an extra one is delayed, not dropped), and scenes are forwarded at most 5 times a second; what is held back goes as soon as that allows.
- A phone with more than 64 KB waiting to be sent is skipped, then sent a full picture once it has drained; above 1 MB it is disconnected.
- No `room` for 12 s means no picture: the phone shows its plain view. It may send `watch` on again, which also makes the server check on the leader.
- **Leader**: the first wall with its switch on. If it has been silent for more than 12 s the next such wall is asked. A wall that reconnects with the `screen` id of the first one to report takes the lead back. A leader switched off gives up the lead (and the right to take it back) to the next wall with its switch on; with none, phones get `room_off` and the first wall switched on or connecting leads. Switching on takes the lead from nobody.
- **`v`** is bumped whenever the wall's world geometry changes (the same `tableCount` and `size` must give the same layout on both sides), or a phone would otherwise draw the room differently: 2 since the stage can be empty. A phone with another `v` shows its plain view. The server passes `v` through.
- `stage` is left out for an old wall page, whose couple are always there.
- **Compatibility**: an old wall ignores `report`; an old phone never sends `watch`; an old server ignores `watch` and never asks a wall to report.

## Owner endpoints

`/guestbook/admin/*`: fndom login cookie and `X-CSRF-Token` on POST; any role (else 401 `token_invalid` / 403 `csrf_invalid`). Not under the global per-IP limit (see Limits).

Two accounts reach a guestbook: its **creator**, and the **couple**, the account whose verified email is the guestbook's `coupleEmail` (compared without case or surrounding space; it may be the creator). Both may do everything below, except that only the creator may delete it (403 `forbidden_access` for the couple). Once the creator has no account any more (deleted), the couple own it and may delete it too: this is read from the creator's account at each request (`user_id` is never rewritten), so it also reaches a couple who sign up later, once they have verified that exact email. Nothing is emailed to them about it. Every `:id` must be one of these, and `:guestId` / `:messageId` must belong to it. Anything else, including someone else's guestbook (admins too), is 404 `entity_not_found`. Below, "owner" means either of the two.

- `Summary` = `State` + `{ id, guestCount, extraCount, messageCount, createdAt, isCreator, canDelete }` (`guestCount` leaves extras out; `canDelete`: the creator, or the couple once the creator has no account)
- `AdminEvent` = `Summary` + `{ joinToken, wallKey, isCouple, coupleEmail, canChangeCoupleEmail, hasHadSecretNote }`; `coupleEmail` is whole for the couple and masked (`a****@example.com`) for anyone else
- `AdminGuest` = `Guest` + `{ messageCount, createdAt }`
- `AdminMessage` = `{ id, guestId, nickname, publicText, privateText, hasPrivateText, noteUnreadable?, isHidden, createdAt }`: `privateText` is null without an unlock (see [Secret notes](#secret-notes))

| Method + path (under `/events`)        | Body                                                                                | `data`                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /`                                |                                                                                     | `{ guestbooks: Summary[], maxGuestbooks }`: created by them or naming them as the couple; the limit counts only those they created                                                                                                                                                                                                   |
| `POST /`                               | `{ title, tableCount, isOpen?, isPaused?, consentVersion, isCouple, coupleEmail? }` | `AdminEvent` (closed unless `isOpen`). `isCouple: true` takes the account's verified email (400 `no_verified_email`) and ignores `coupleEmail`; else `coupleEmail` is required (400 `invalid_request_coupleEmail`). 400 `consent_required`, `invalid_request_guestbooks` (`limit`); 429 above 10/hour (refused requests don't count) |
| `POST /:id/couple-email`               | `{ coupleEmail }`                                                                   | `{ updated: true }`. Until the first secret note arrives (deleted ones count): creator or couple. After: the couple with an unlock only (403 `forbidden_access` / `notes_locked`)                                                                                                                                                    |
| `POST /:id/notes/code`                 | `{}`                                                                                | Couple only. `{ sent: true, resendInSeconds }`, see [Secret notes](#secret-notes)                                                                                                                                                                                                                                                    |
| `POST /:id/notes/unlock`               | `{ code }`                                                                          | Couple only. `{ token, expiresInSeconds }`                                                                                                                                                                                                                                                                                           |
| `GET /:id`                             |                                                                                     | `AdminEvent`                                                                                                                                                                                                                                                                                                                         |
| `POST /:id`                            | `{ title?, tableCount?, isOpen?, isPaused?, wishes? }`                              | `AdminEvent`. 400 `invalid_request_wishes`, see [Message choices](#message-choices)                                                                                                                                                                                                                                                  |
| `POST /:id/delete`                     | `{}`                                                                                | `{ deleted: true }`: links and sessions stop, sockets close                                                                                                                                                                                                                                                                          |
| `POST /:id/rotate-join-link`           | `{}`                                                                                | `AdminEvent`                                                                                                                                                                                                                                                                                                                         |
| `POST /:id/rotate-wall-key`            | `{}`                                                                                | `AdminEvent`                                                                                                                                                                                                                                                                                                                         |
| `POST /:id/cue`                        | `{ cue }`                                                                           | `{ screens }`: how many open walls got it (0 = none); `{ screens: 0, refused: true }` when every one of them says the couple are not on stage (see [The stage](#the-stage)). 400 `invalid_request_cue`                                                                                                                               |
| `POST /:id/extras`                     | `{ avatars: Avatar[] }`                                                             | `AdminEvent`, see below. 400 `invalid_request_avatars` / `_avatar`                                                                                                                                                                                                                                                                   |
| `GET /:id/guests`                      |                                                                                     | `{ guests: AdminGuest[] }` (no extras)                                                                                                                                                                                                                                                                                               |
| `POST /:id/guests/:guestId/delete`     | `{}`                                                                                | `{ deleted: true }` (their messages go too)                                                                                                                                                                                                                                                                                          |
| `GET /:id/messages`                    |                                                                                     | `{ messages: AdminMessage[], notesUnlocked }`                                                                                                                                                                                                                                                                                        |
| `POST /:id/messages/:messageId/hide`   | `{}`                                                                                | `{ updated: true }`                                                                                                                                                                                                                                                                                                                  |
| `POST /:id/messages/:messageId/unhide` | `{}`                                                                                | `{ updated: true }`                                                                                                                                                                                                                                                                                                                  |
| `POST /:id/messages/:messageId/delete` | `{}`                                                                                | `{ deleted: true }`                                                                                                                                                                                                                                                                                                                  |
| `GET /:id/export`                      |                                                                                     | CSV file (UTF-8 with BOM), not the envelope. Secret notes only for the couple with an unlock; otherwise that column is empty                                                                                                                                                                                                         |
| `GET /:id/replay`                      |                                                                                     | `Replay`, see [Replay](#replay)                                                                                                                                                                                                                                                                                                      |
| `GET /:id/replay/notes`                |                                                                                     | `{ notes: ReplayNote[] }`, see [Replay](#replay)                                                                                                                                                                                                                                                                                     |

A deleted message no longer counts towards its guest's 3 (of either kind).

`/:id/extras` takes the list of looks wanted, 0 to 40 long, so sending it again changes nothing: the extras already there keep their looks, a longer list adds the missing ones with the looks at their places in it, and a shorter one removes the surplus, newest first.

## Secret notes

A guest's `privateText` is stored encrypted: AES-256-GCM under `GUESTBOOK_NOTE_KEY` (64 hex characters, not derived from `JWT_SECRET`), a random 12-byte IV, `"v1:"` + base64(IV, tag, ciphertext), with the guestbook and guest ids as additional data. Without a valid key the server still runs: a submission with `privateText` is refused (503 `notes_unavailable`), public messages work, and `migrate` stops. A stored note that does not decrypt is reported as `noteUnreadable` (`unreadable` in the replay notes), never as an error.

In the app only the couple read them:

1. `POST /:id/notes/code` emails a 6-digit code to the guestbook's couple email: hashed, 10 minutes, 5 tries, one a minute, 3 unused per 15 minutes per account. 429 `step_up_cooldown` / `too_many_requests`, 502 `step_up_send_failed`. In dev no mail is sent and `111111` works, as for the admin step-up.
2. `POST /:id/notes/unlock` with the code answers a token for 30 minutes, bound to the account, the session, the guestbook and the couple email. Errors: 400 `invalid_step_up_code` / `code_expired`, 429 `max_verify_attempts`.
3. Send it as `X-Guestbook-Unlock` with `GET /:id/messages`, `/export`, `/replay/notes` and `POST /:id/couple-email`. Clients keep it in memory only.

Without it (or for the creator who is not the couple) messages carry `hasPrivateText` only, the CSV has no note text, and the replay notes are 403 (`notes_locked` for the couple, `forbidden_access` for others; never 401, which clients take as signed out). Guest, wall and socket payloads never carry it.

This is not end-to-end encryption: whoever runs the server holds the key.

### Recovery by the site operator

For a couple who cannot open their notes and ask for them: a command run on the server (`src/tools/README.md`), with no route. It needs an active `SYSTEM_R5` account with a verified email, a code emailed to that address, a reason and the couple's proof of consent (JPEG, PNG or PDF, at most 5 MB, stored encrypted). It emails the guestbook's `coupleEmail` that the notes were opened, then writes the same CSV as `GET /:id/export` with an unlock; an email that fails is recorded and shown to the operator and does not stop the file. It is refused for a deleted or unknown guestbook, one with no secret note, and once the couple have deleted their account. Every step and refusal is a row in `tb_guestbook_note_recovery`, the row for opening written before anything is opened; rows are only ever added. The audit covers the tool only: whoever controls the server can read the key and the database without it.

## Data and deletion

- Stored of guests: nickname, avatar part ids/colours, messages, private notes (encrypted), when the guest agreed to the privacy policy and which version, and what the screens played with when and who caught the bouquet. No photo, name, email or IP.
- Stored of a guestbook: the couple's email (to decide who reads the notes and to send codes, through Gmail) and when its creator agreed to the policy and which version. Kept with the guestbook's row.
- Shown to others: nickname, avatar and visible public messages, on the wall and, in the room view, on the phones of guests who joined the same guestbook; the creator and couple can also play the day back with them. In the app a private note is shown only to the couple, unlocked, and on the replay only if they switch the notes on for that playback (see [Replay](#replay)); with the couple's consent the site operator can also recover the notes for them (see [Recovery](#recovery-by-the-site-operator)). Positions are never stored.
- Kept until the creator (or, once the creator has no account, the couple) deletes it; there is no automatic purge.
- Stored of a recovery by the site operator (`tb_guestbook_note_recovery`): the operator's account and email, the reason, the time, the guestbook and message ids, a hash of the couple's email, the couple's proof of consent (encrypted) and where the file was written. Security records: neither deleting a guestbook nor an account removes them.
- "Delete" (a message, a guest or a whole guestbook) is a soft delete: gone from every screen and export, the row stays in the database. Permanent erasure is a manual database step (the `tb_guestbook_*` tables). Extras are made up, so a removed one's row is deleted outright.
- Each guestbook is linked to its owner's account (`user_id`). Deleting an account (`POST /auth/account/delete`, see `src/auth/README.md`) deletes and de-titles the guestbooks it created as their couple and any it leaves with nobody to manage them, hands the ones it created for another couple to that couple, and replaces its email as `coupleEmail` elsewhere (their secret notes can then never be opened, by the operator's recovery either, so the couple are first reminded to export them). Guests' rows are untouched. Permanent erasure is still by hand. Guests have no self-service delete; they ask the owner.
