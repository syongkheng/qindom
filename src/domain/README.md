# domain — awense.com subdomains

Adds and removes subdomains for the admin site (admin.awense.com/domains). A subdomain is two things: a domain on
the Vercel project that serves fndom, and a DNS-only `CNAME` in the Cloudflare zone pointing at
`a3c69dc9a66b9380.vercel-dns-017.com`. Nothing is stored in our database.

Mounted at `/domains` with `mw.auth`; OWNER (`SYSTEM_R5`) with the admin step-up only (`requireOwner`), 30 requests a minute per user, never cached.

| Method + path                | Body     | `data`            |
| ---------------------------- | -------- | ----------------- |
| `GET /domains`               |          | `DomainListDto`   |
| `POST /domains`              | `{name}` | `DomainChangeDto` |
| `POST /domains/:name/delete` | `{}`     | `DomainChangeDto` |

- `DomainListDto`: `{ configured, missing[], apex, lockedNames[], domains[] }`. A domain is
  `{ name, hostname, locked, vercel: verified|unverified|missing|unknown, cloudflare: ok|proxied|other|missing|unknown }`.
  It lists the project's awense.com domains plus zone CNAMEs to our target. One provider failing shows as
  `unknown`; both failing is a 502.
- `DomainChangeDto`: `{ name, hostname, vercel, cloudflare }`, each
  `done|conflict|failed|skipped|kept|unverified`. A provider failure is answered 200 with that step `failed`, so the
  other step's result is not lost. Repeat the call to finish.

## Rules

- `name` is one label (letters, digits, inner hyphens, 63 at most, no `xn--`), stored lowercase.
- Locked, never added or removed (403): `www`, `api`, `wedding`, `house`, `budget`, `admin`, `mail`,
  `_acme-challenge` and anything starting `_`. The apex and deeper names can't be expressed.
- Add: Vercel first, then DNS, so DNS is only created for a name the project holds and has verified. An `unverified`
  name gets no record: verify it in Vercel, then add again. A name that already has another DNS record is left alone
  (`conflict`).
- Remove: DNS first, and only `CNAME` records whose content is our target. If another `A`, `AAAA` or `CNAME` record
  remains at the name (`kept`), the Vercel domain stays. Other records, such as `TXT`, don't block it.
- Each add and remove logs the user's external id, the hostname and both results. Provider answers, headers and error messages
  are never logged.

## Configuration

| Variable               | Description                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------ |
| `VERCEL_TOKEN`         | Vercel access token with access to the project (required)                                  |
| `CLOUDFLARE_DNS_TOKEN` | Cloudflare API token: Zone → Zone → Read and Zone → DNS → Edit, awense.com only (required) |
| `VERCEL_PROJECT`       | Project name or id, default `fndom-fe`                                                     |
| `VERCEL_TEAM_SLUG`     | Team slug, only if the project belongs to a team                                           |

Without the two tokens `GET` answers `configured: false` and the changes answer 500; boot is unaffected.
