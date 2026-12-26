## Contact Controller

Contact form on fndom's privacy page (`/privacy`). **Public.** **Stores nothing**: each message is relayed to the owner on Telegram (with the privacy policy version the visitor agreed to), so the site never has to show an email address.

- Mounted at `/contact` with `mw.contactPublic` = `[RestRequestLogger, RequestHeaderFilter]`. Request bodies are never logged, so the visitor's email and message stay out of the logs and Telegram alerts.
- Origin must be in the `fndom` analytics system's `allowed_origins` (and in `ALLOWED_ORIGINS` for CORS), otherwise 403. The `Origin` header is required (`isOriginRequiredAndAllowed`), so scripts can't use the form to spam the bot.
- `contactLimiter`: 3 per 15 min per IP.
- Recipients: every chat from `TelegramLogSubscriptionService.listSubscribedChatIdsCached()` (whitelisted admins in `tb_telegram_admin` who have DM'd the CDN bot). The per-module alert toggles do **not** apply: they only govern request-log alerts.

---

#### Send a message

<details>
 <summary><code>POST</code> <code>/contact/message</code></summary>

##### Body: `ContactMessageBody`

| Field            | Rule                                                                                      |
| ---------------- | ----------------------------------------------------------------------------------------- |
| `email`          | required, ≤ 254, email-shaped (reply address)                                             |
| `message`        | required, 1–2000 (trimmed)                                                                |
| `website`        | honeypot, ≤ 200; must be empty                                                            |
| `consentVersion` | required: privacy policy version agreed to (`requireConsent`), shown in the Telegram text |

##### Behaviour

1. Honeypot filled → same `200 { message: "Received" }`, nothing sent.
2. `sendTelegramHtml` to every subscribed chat (text escaped). Delivered if at least one chat accepts it.
3. No bot token (`AWENSE_CDN_TELEGRAM_BOT_TOKEN`) or no subscribed chat → 500 `unknown` (server log). Every send failed → 502 `external_request_exception`.

##### Response: `ContactReceivedDto`

```
{ "code": 200, "status": "Ok", "data": { "message": "Received" } }
```

##### Errors

| Status | When                           | `data.code`                   |
| ------ | ------------------------------ | ----------------------------- |
| 400    | bad email / message / honeypot | `invalid_request_<field>`     |
| 400    | no current consent             | `consent_required`            |
| 403    | missing or unlisted Origin     | `forbidden_access`            |
| 429    | over `contactLimiter`          | `{ success: false, message }` |
| 500    | no bot token / no chat         | `unknown`                     |
| 502    | Telegram refused every send    | `external_request_exception`  |

</details>
