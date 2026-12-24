## guestbook

Wedding digital guestbook: one session, guests without accounts, a 2D wall on an LED screen. **API, socket, limits and deletion behaviour: [docs/guestbook-protocol.md](../../docs/guestbook-protocol.md)** (not repeated here).

| File                            | Role                                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------------ |
| `Guestbook.controller.ts`       | `/guestbook` (`mw.guestbook`): guests and `GET /wall`                                            |
| `GuestbookAdmin.controller.ts`  | `/guestbook/admin` (`mw.auth` + `SYSTEM_R5`)                                                     |
| `Guestbook.service.ts`          | join, session, avatar, messages, wall snapshot                                                   |
| `GuestbookAdmin.service.ts`     | settings, moderation, CSV export                                                                 |
| `Guestbook.relay.ts`            | the in-memory room (walls, one socket per guest, action throttle)                                |
| `Guestbook.ws.ts`               | `/guestbook/ws/wall` and `/phone`, registered on the shared upgrade dispatcher                   |
| `Guestbook.validator.ts`        | text cleaning, avatar allow-list                                                                 |

Tables: `tb_guestbook_event` (one active row), `tb_guestbook_guest`, `tb_guestbook_message`.

- `private_text` is only read by the guest's own queries (to report `hasPrivateText`) and the organiser's. Wall queries don't select it.
- Room state and the seat/message locks are in memory: keep the API a single PM2 process.
- No `/guestbook` path is under the global rate limiter: guests have venue-sized limits, the organiser has `mw.guestbookAdmin`, so other traffic on the venue's Wi-Fi can't block pause or hide.
- Public paths (`isGuestbookPublicPath`) are only alerted to Telegram on 5xx, and every guestbook path takes bodies up to `GUESTBOOK_BODY_LIMIT`.
