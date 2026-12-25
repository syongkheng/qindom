## guestbook

Wedding digital guestbook: sessions owned by signed-in users, guests without accounts, a 2D wall on an LED screen. **API, socket, limits and deletion behaviour: [docs/guestbook-protocol.md](../../docs/guestbook-protocol.md)** (not repeated here).

| File                           | Role                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------- |
| `Guestbook.controller.ts`      | `/guestbook` (`mw.guestbook`): guests and `GET /wall`                                   |
| `GuestbookAdmin.controller.ts` | `/guestbook/admin` (`mw.auth`, owner-scoped)                                            |
| `Guestbook.service.ts`         | join, session, avatar, messages, wall snapshot                                          |
| `GuestbookAdmin.service.ts`    | create, list, settings, delete, moderation, CSV export (all through `load(userId, id)`) |
| `Guestbook.relay.ts`           | the in-memory rooms, one per guestbook (walls, one socket per guest, action throttle)   |
| `Guestbook.ws.ts`              | `/guestbook/ws/wall` and `/phone`, registered on the shared upgrade dispatcher          |
| `Guestbook.validator.ts`       | text cleaning, avatar allow-list                                                        |

Tables: `tb_guestbook_event` (one row per guestbook, `user_id` = owner), `tb_guestbook_guest`, `tb_guestbook_message`.

- `private_text` is only read by the guest's own queries (to report `hasPrivateText`) and the owner's. Wall queries don't select it.
- There are no seats: `table_no` is unused and always stored as 0. `table_count` is only how many tables the wall draws.
- Ownership: never read or write an event, guest or message by id alone; scope by the owner, then by that event.
- Room state and the join/message/creation locks are in memory: keep the API a single PM2 process.
- No `/guestbook` path is under the global rate limiter: guests have venue-sized limits, owners have `mw.guestbookAdmin`, so other traffic on the venue's Wi-Fi can't block pause or hide.
- Public paths (`isGuestbookPublicPath`) are only alerted to Telegram on 5xx, and every guestbook path takes bodies up to `GUESTBOOK_BODY_LIMIT`.
