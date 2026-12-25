# Development and releases

> 🇳🇱 [Nederlandse versie](../nl/ontwikkelen.md)

## Running locally

Requires Node.js 22.19 or newer (24 recommended) and PostgreSQL.

```bash
sudo -u postgres psql -c "create user captive with password 'captive'" -c "create database captive owner captive"
cp .env.example .env          # change APP_SECRET
npm install
npm run dev                   # API on :8080, Vite on :5173 (proxies to the API)
```

Open http://localhost:5173. The setup wizard starts the first time.

## Running in containers

For testing, or a small install on any Docker host. The supported production install is still the installer (Caddy with HTTPS hostnames, in-app updates).

```bash
cp docker.env.example docker.env   # set APP_SECRET (openssl rand -hex 32) and PUBLIC_URL
docker compose --env-file docker.env up -d --build
```

| Port | What |
| --- | --- |
| 8080 | Admin panel |
| 80 | Guests: UniFi's *External portal server* is an IP address only, so guests arrive on port 80 |
| 8025 | Mailpit, which catches every e-mail, when `COMPOSE_PROFILES=mailpit` is set |

- With Mailpit, set the app's SMTP to host `mail`, port `1025`, security *none*, no authentication.
- The database and the app's data live in the volumes `db` and `data`. `docker compose down -v` deletes them for a clean start.
- In-app updates are off in a container: rebuild with `docker compose up -d --build` instead.
- To move the image to another host without a registry: `docker save captive-portal:local | gzip > image.tar.gz`, copy it with `docker-compose.yml` and `docker.env`, then `docker load < image.tar.gz` and `docker compose --env-file docker.env up -d` there.

## Testing an unpublished build

To try a branch on a real server (for example a Proxmox LXC) before it is pushed anywhere, pack it into a git bundle and point the installer at it:

```bash
git bundle create captive-portal.bundle my-branch      # on your machine; commit your changes first
# copy captive-portal.bundle and install/install.sh to the server, then there:
CP_REPO_URL=/root/captive-portal.bundle CP_REF=my-branch bash install.sh
```

Run the installer again with a new bundle to update. In-app updates still look at GitHub, so leave them alone on a test install.

## Project layout

```
server/            Fastify API (TypeScript)
  src/routes/      API endpoints: auth, tenants, users, settings, system, consoles, portals, payments, billing (/api/billing, pay pages under /billing)
  src/services/    mailer, Entra SSO, settings, updater, tokens, UniFi, payments, billing and invoice PDFs, API keys, webhooks
  src/api/         public REST API: catalog of operations and scopes (catalog.ts), key check and rate limit (gate.ts), OpenAPI (openapi.ts)
  src/i18n/        server translations (errors, e-mails)
  src/db/          Drizzle schema and migrations (server/drizzle/)
  src/shared/      guest page and e-mail renderers, shared with the web editors (imported as @shared)
  test/            unit tests (node --test)
web/               React admin interface (Vite, Tailwind, i18next)
  src/locales/     interface translations
  src/pages/       screens
  src/components/  layout, Info dialog, UI building blocks
install/           install.sh (Debian 13), update.sh, LXC install script
ct/                Proxmox LXC script
deploy/systemd/    service and updater units
docs/en, docs/nl   guides in English and Dutch
```

## Translations and new languages

All text lives in translation files; nothing is hard-coded.

| Where | Files |
| --- | --- |
| Web interface | `web/src/locales/nl.ts`, `web/src/locales/en.ts` |
| Server (errors, e-mails) | `server/src/i18n/nl.ts`, `server/src/i18n/en.ts` |
| Guest portal | `server/src/shared/guestStrings.ts` |

To add a language, for example German:

1. Copy `web/src/locales/en.ts` to `de.ts` and translate it. TypeScript checks that no key is missing.
2. Register the language in `web/src/i18n.ts` (the `languages` list and `resources`).
3. Do the same in `server/src/i18n/` (file plus `locales` in `index.ts`).
4. Add the guest texts to `server/src/shared/guestStrings.ts`.
5. Add the guides in `docs/de/`.

The interface language follows the user's choice (saved on the account), otherwise the browser. E-mails are sent in the recipient's language.

## Changing the database

1. Edit `server/src/db/schema.ts`.
2. `npm run db:generate -w server` creates a new migration in `server/drizzle/`.
3. Migrations run automatically when the app starts and during updates.

## Checks

```bash
npm run typecheck
npm test
npm run build
```

GitHub Actions runs the same checks on every push and pull request.

## Publishing a release

1. Update `CHANGELOG.md`, `CHANGELOG.nl.md`, `ROADMAP.md` and `ROADMAP.nl.md`.
2. Set the new version in every `package.json` in the pull request:
   ```bash
   npm version 0.3.0 --workspaces --include-workspace-root --no-git-tag-version          # stable channel
   npm version 0.3.0-beta.1 --workspaces --include-workspace-root --no-git-tag-version   # test channel
   ```
3. Merge the pull request into `main`.

The **Release** workflow sees the new version, creates the tag `v<version>` and the GitHub release. A version with a dash (`-beta.1`, `-rc.1`) is marked as a pre-release and only shows up in the **test** channel. Within a few minutes installations offer the update under **Info & updates** (the check is cached for 10 minutes; **Check for updates** refreshes it). Pushing a tag `v<version>` by hand still works.

## Adding a route to the public API

The REST API at `/api/v1` reuses the interface routes: `/api/v1/x` is rewritten to `/api/x` and runs with a user that stands in for the key. A route is only reachable with a key when it is listed in `server/src/api/catalog.ts` with a scope for customers (`tenant`), the platform (`platform`) or both, a summary in English and Dutch, and optionally its zod body schema for the OpenAPI description. The test `test/api.test.ts` checks that every listed operation exists.
