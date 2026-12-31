## Telegram admin bot (`tgbot`)

Manages who receives the backend's Telegram messages (crash alerts, contact-form messages, wedding visit notices). Request logs are not sent to Telegram.

- `TgBotService` owns `tb_telegram_admin`. All three senders ask it for `listAlertChatIdsCached()`: admins who are active, ticked (`receives_alerts`) and have sent `/start` (30 s cache, cleared by any change to the admins). Nobody ticked → nothing is sent, and the contact form answers 500.
- New admins are not ticked; removing an admin unticks them.
- `hasStarted` says whether the admin has sent `/start`; a ticked admin who hasn't receives nothing.
- Every route names an admin by `telegramUserId`; the table's auto-increment `id` is never sent to the client.
- `TgBot.bot.ts`: the polling bot. `/start` in a private chat stores a whitelisted admin's chat id; `/help` lists commands. Others get an access-denied reply with their Telegram user id.
- Env: `AWENSE_CDN_TELEGRAM_BOT_TOKEN` (without it the bot doesn't start).

| Method | Path                         | Auth            | Body                                 | Response (`data`)                                                              |
| ------ | ---------------------------- | --------------- | ------------------------------------ | ------------------------------------------------------------------------------ |
| `GET`  | `/img/admin/list`            | JWT + SYSTEM_R5 |                                      | `TgAdminDto[]` `{ telegramUserId, addedAt, hasStarted, receivesAlerts }`, newest first |
| `POST` | `/img/admin/add`             | JWT + SYSTEM_R5 | `{ telegramUserId }`                 | `{ added: true }` (idempotent; reactivates a removed admin)                    |
| `POST` | `/img/admin/remove`          | JWT + SYSTEM_R5 | `{ telegramUserId }`                 | `{ removed: boolean }` (false = wasn't an active admin)                        |
| `POST` | `/img/admin/receives-alerts` | JWT + SYSTEM_R5 | `{ telegramUserId, receivesAlerts }` | `{ updated: true }`; 404 `entity_not_found` if not an active admin             |

`SYSTEM_R5` here also needs the admin step-up (`X-Admin-Step-Up`, see `auth/README.md`).

The `/img` prefix is historical: the image store that lived there was removed.
