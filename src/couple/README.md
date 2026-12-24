## Couple (Twofold)

Backend for the Twofold wedding product (frontend `../wedding-welfare`). The contract is `../wedding-welfare/docs/backend-contract.md` (v2): this README only lists what is built and where the code differs from it.

- Couples sign in with qindom auth, `system: "couple"`. `/couple/*` runs under `mw.auth` plus `requireCoupleAccount` (an fndom token gets 403 `forbidden_access`). `/couple/admin/*` is mounted first, with `requireRole(OWNER)` and `adminLimiter`, and skips the couple guard.
- `/couple-site/*` is public (`mw.coupleSitePublic`). Usher stations authenticate with `x-station-token` (SHA-256 stored, hint = last 4 chars, rotate/revoke).
- Public ids are UUIDs; guests' `inviteCode` doubles as the pass code. Soft delete everywhere except the PDPA purge.

### Files

| File                                          | Role                                                                           |
| --------------------------------------------- | ------------------------------------------------------------------------------ |
| `Couple.types.ts` / `Couple.validator.ts`     | enums, Dto/Body types, function validators (array errors: `guests[i].field`)   |
| `Couple.constants.ts` / `Couple.utilities.ts` | tables, caps, prices, reserved slugs; JSON/row helpers                         |
| `CoupleWedding.service.ts`                    | weddings, slugs, publish, entitlements (from `active` orders), public site     |
| `CoupleGuest.service.ts`                      | guests, import, summary, invite/pass, **public RSVP**                          |
| `CoupleSeating.service.ts`                    | tables + assignments, version guard, over-capacity warnings                    |
| `CoupleAnalytics.service.ts`                  | traffic from `couple-site` events (`propertySummary`) + RSVP counts            |
| `CoupleOrder.service.ts`                      | orders, "notify me", owner admin, Telegram notices (no-op without a bot token) |
| `CoupleBigDay.service.ts`                     | stations, check-in, angbao, reconciliation, station-side calls, walk-ins       |
| `CouplePurge.service.ts`                      | PDPA purge (used by `scripts/purge-couple-guests.ts`)                          |
| `Couple*.controller.ts`, `Couple.services.ts` | routers (`route()` wrappers) and service wiring                                |

### Decisions where the contract left room

- Public RSVP identity is the invite code, else the normalised phone; a reply can be overwritten without a PIN (deliberate; every submission is stored in `tb_couple_rsvp_submission`, shown as `rsvpCount`). The honeypot `website` returns a normal response and stores nothing.
- A duplicate phone on the guest list is `400 invalid_request_phone`. `bySide` counts non-declined parties only. A round table's rotation is stored as 0.
- The domain-conflict on activating a `custom_domain` order reuses `409 invalid_status_transition`.
- A couple-side walk-in (needs Big Day Pass) is attending but not auto-checked-in; a station walk-in is checked in at once. `averagePerGuestCents` is per envelope.
- Reserved slugs extend the contract list with `fndom`, `jessikheng`, `dental-directory`, `camera`, `analytics`.

### Personal data: deletion and logs

- **Deleting anonymises.** Rows are soft-deleted (`record_status = 'D'`) and, in the same call, every value that identifies a person is overwritten, following handySG: a guest's name becomes `DELETED_MARK` (`!deleted`, a value no form accepts) and party names, email, phone, group, dietary notes, answers, message and usher names go (`ANONYMOUS_GUEST`). Deleting a wedding does that for all its guests (earlier deleted ones too), wipes the couple's names, venue, site text, RSVP settings and counted angbao, swaps the slug for `deleted-<uuid without dashes>` and drops the custom domain; table names and station names go, and orders keep only product, amount and PayNow reference. Counts, dates and RSVP submissions (which hold no personal data) stay.
- **Logs name nobody.** `sanitizePath` redacts `/couple-site/sites/<slug>`, `/sites/by-domain/<host>` and `/invites|passes/<code>`; the public router looks up the wedding by slug (`router.param("slug")`) and the request line ends `ref=wedding:<uuid>`. Telegram order notices show product, amount, order and wedding uuids and the PayNow reference; "notify me" notices show the product and source, never the email.

### PDPA purge (hand-run only)

`npx tsx scripts/purge-couple-guests.ts --dry-run` lists what would go; without the flag it deletes. For each wedding with no `purged_dt` that is due (any `record_status`, deleted weddings included): `event_start_dt` older than 183 days; or, with no event date, `COALESCE(updated_dt, created_dt)` older than 183 days; or deleted more than 183 days ago. In this order:

```sql
DELETE FROM tb_couple_rsvp_submission WHERE wedding_id = ?;
DELETE FROM tb_couple_guest           WHERE wedding_id = ?;
DELETE FROM tb_couple_station         WHERE wedding_id = ?;
DELETE FROM tb_couple_table           WHERE wedding_id = ?;
DELETE FROM tb_analytics_event WHERE `system` = 'couple-site' AND JSON_UNQUOTE(JSON_EXTRACT(properties, '$.weddingId')) = ?;
UPDATE tb_couple_wedding SET purged_dt = ?, angbao_counted = '{}', seating_version = seating_version + 1 WHERE id = ?;
```

Then `DELETE FROM tb_couple_interest WHERE notified_dt IS NOT NULL AND notified_dt < now - 30 days`. Guests soft-deleted more than 183 days ago (`record_status = 'D'`, by `updated_dt`) are hard-deleted too, with their submissions. Run it against the server only with the owner's say-so.

### Owner configuration

`ALLOWED_ORIGINS` must list the frontend origins, wildcards allowed: dev `http://localhost:5173,http://*.localhost:5173`, prod `https://*.awense.com` (plus the Twofold app origin). Wildcard DNS/hosting for couple sites is outside this repo. Telegram notices need the existing bot token and a subscribed chat.
