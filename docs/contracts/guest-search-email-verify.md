# Contract: guest search and e-mail confirmation (1.0.1-beta.8)

Shared agreement between the server (JuniorPiet/DevPiet) and the admin UI (DesignPiet).
Goal (customer feedback): find which guest a device belongs to (by MAC, name, e-mail, phone)
in large data sets, and make sure the e-mail address a guest gives is real.

UniFi device name/note: the official Integration API (Network 11.1.61 spec) has no endpoint to
rename a client or set its note, and the Site Manager connector only allows Integration API
paths. So we do NOT write to UniFi. The search below is the way to go from a MAC in the UniFi
dashboard to a contact.

## 1. `GET /api/guests` (tenant scope, read role is enough)

Query parameters (all optional):

| name | type | meaning |
|---|---|---|
| `q` | string, max 120 | Free text. Matches name, e-mail, phone and device MAC, case-insensitive, "contains". A MAC can be typed in any format (`AA:BB:CC:DD:EE:FF`, `aa-bb-cc-dd-ee-ff`, `aabb.ccdd.eeff`, `aabbccddeeff`) or as a fragment of at least 4 hex digits (`ddeeff`, `dd:ee:ff`). |
| `status` | `all` (default) \| `online` \| `unverified` \| `pending` \| `failed` \| `expired` | `online` = authorized and access not ended; `unverified` = signed up by e-mail, confirmation still open; `pending` = never completed (not unverified); `expired` = authorized but access over. |
| `from`, `to` | ISO date `YYYY-MM-DD` | Arrival (`createdAt`) range, inclusive, in server time. |
| `cursor` | opaque string | From `nextCursor` of the previous page. |
| `limit` | int, default 100, max 500 | Page size. A larger number is cut to 500 and a missing or unusable one gives the default (never a 400): API clients from before the search sent up to 500. The admin UI asks for 50. |
| `format` | `csv` | Download all matches (same filters, no paging, max 50,000 rows) as `text/csv` with a header row: `arrived,status,method,name,email,email_confirmed,phone,marketing_opt_in,voucher,package,device,site,access_until`. |

JSON response:

```json
{
  "guests": [Guest],
  "nextCursor": "string or null",
  "total": 1234,
  "totalCapped": false,
  "stats": { "today": 12, "active": 5, "unverified": 1 }
}
```

`total` = number of rows matching the filters, counted exactly up to 10,000; above that `total` is 10000 and
`totalCapped` is `true` (show "10,000+"). It is counted on the first page and carried in `nextCursor`, so later
pages return the same total without counting again. Newest first (`createdAt desc, id desc`), keyset pagination.

`stats.unverified` = guests whose confirmation link can still be used (sent less than 24 h ago, not confirmed,
not authorized or failed). The `unverified` status filter is wider: every e-mail sign-up that never confirmed.

`Guest` = the existing fields (id, clientMac, apMac, ssid, status, error, locale, siteName,
createdAt, authorizedAt, accessUntil, method, name, email, phone, marketingOptIn, voucherCode,
packageName) plus:

- `emailVerifiedAt: string | null` — when the guest clicked the confirmation link.
- `emailVerifyUntil: string | null` — end of the short access while the confirmation is open (set only when confirmation was asked).

A guest is shown as "awaiting confirmation" when `emailVerifyUntil` is set and `emailVerifiedAt` is null.
Never returned: the session token or the verification token (hash).

Errors: 400 `errors.validation` on bad parameters (existing error format).

## 2. Portal settings: `auth` gets two fields

- `emailVerify: boolean` (default `false`) — ask e-mail sign-ups to confirm their address.
- `emailVerifyMinutes: integer 2–60` (default `10`) — how long the guest is online before confirming.

Both optional in `PUT /api/portal-settings` (zod defaults) so older API clients keep working.
UI: in Portal settings → access, under the e-mail method fields, a toggle + minutes input
(shown only when the e-mail method is on), EN + NL texts.

## 3. Guest flow when `emailVerify` is on (method `email`)

1. Guest submits the e-mail form. Validation as today.
2. If this tenant already has a session for the same device MAC **and** same e-mail with
   `emailVerifiedAt` set, skip confirmation: authorize normally (as today).
3. Otherwise: short console access (`temporary: true`, `timeLimitMinutes = emailVerifyMinutes`,
   portal data/speed limits). Store on the session: method, name, email, phone, marketingOptIn,
   locale, `emailVerifyUntil = now + minutes`, hash of a random verify token, sent counters.
   Status stays `pending`. Send mail kind **`guestVerify`** (vars: `name`, `email`, `minutes`,
   `networkName`, `actionUrl`) with `actionUrl = <portal origin>/portal/verify/<token>?lang=<locale>`.
   Redirect to `/portal/<session token>/verify` (page: "check your mail, you're online for N
   minutes", with a resend button).
4. `POST /portal/<session token>/verify/resend` — new token, new mail. At most 3 mails per session,
   at least 60 s apart; rate limited per IP.
5. `GET /portal/verify/<token>` shows a confirm page with a button (mail scanners prefetch GET
   links, so GET never confirms). `POST` confirms: sets `emailVerifiedAt`, clears the token hash,
   then authorizes with the normal portal limits (status `authorized`, `guest.authorized` webhook,
   marketing contact, welcome mail if enabled). If the device is no longer on the network the
   address is still confirmed, the session keeps its status (not `failed`) and the page says to reconnect to the Wi-Fi. Tokens are valid 24 h.
   Unknown/used token → friendly "link no longer valid" page (404).
6. If the guest never confirms, the console's time limit ends access after N minutes. Nothing else.

Marketing opt-in and the welcome mail only happen after confirmation.

## 4. Database (migration 0016)

`guest_sessions`: `email_verify_token_hash text unique`, `email_verify_until timestamptz`,
`email_verified_at timestamptz`, `email_verify_sent_at timestamptz`, `email_verify_sent_count smallint not null default 0`.
Search indexes: `pg_trgm` (trusted extension; the installer makes the app user the database owner)
with a GIN trigram index for the free-text search, and a btree on `(tenant_id, client_mac)`. The index expression
is defined once (`guestSearchText` in `schema.ts`) and used by both the index and the query.
Migration 0017: partial index `(tenant_id, email_verify_sent_at) where email_verify_token_hash is not null` for `stats.unverified`.

## 5. Public API catalog

`server/src/api/catalog.ts`: document the new query parameters of `GET /api/guests`.
