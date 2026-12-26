## Telegram admin bot (`tgbot`)

Manages who receives the backend's Telegram messages (request-log alerts, contact-form messages, wedding visit notices).

- `TgBotService` owns the writes to `tb_telegram_admin`. `TelegramLogSubscriptionService` (`utils/logging`) reads it to fan out alerts.
- `TgBot.bot.ts`: the polling bot. `/start` in a private chat stores a whitelisted admin's chat id; `/help` lists commands. Others get an access-denied reply with their Telegram user id.
- Env: `AWENSE_CDN_TELEGRAM_BOT_TOKEN` (without it the bot doesn't start).

| Method | Path                | Auth            | Body                 | Response (`data`)                                              |
| ------ | ------------------- | --------------- | -------------------- | -------------------------------------------------------------- |
| `GET`  | `/img/admin/list`   | JWT + SYSTEM_R5 |                      | `TgAdminDto[]` `{ id, telegramUserId, addedAt }`, newest first |
| `POST` | `/img/admin/add`    | JWT + SYSTEM_R5 | `{ telegramUserId }` | `{ added: true }` (idempotent; reactivates a removed admin)    |
| `POST` | `/img/admin/remove` | JWT + SYSTEM_R5 | `{ telegramUserId }` | `{ removed: boolean }` (false = wasn't an active admin)        |

`SYSTEM_R5` here also needs the admin step-up (`X-Admin-Step-Up`, see `auth/README.md`).

The `/img` prefix is historical: the image store that lived there was removed.
