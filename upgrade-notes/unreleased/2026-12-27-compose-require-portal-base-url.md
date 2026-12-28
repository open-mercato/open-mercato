---
pr: 14573
---

## Require explicit `PLATFORM_PORTAL_BASE_URL` and `PLATFORM_PRIMARY_HOST` in full-app Compose files (#14573)

No database migration.

- **Full-app Compose stacks (`starters/docker/compose.fullapp.yml`, `starters/docker/compose.fullapp.dev.yml`, and root compatibility duplicates):** removed the hardcoded `openmercato.com` fallback from `PLATFORM_PORTAL_BASE_URL` and `PLATFORM_DOMAINS` (fixes #13972). `PLATFORM_PORTAL_BASE_URL` is now required via `${PLATFORM_PORTAL_BASE_URL:?...}` so Compose fails fast instead of sending outbound customer-portal email tokens to `https://openmercato.com`. `PLATFORM_DOMAINS` now defaults to `localhost` (plus `PLATFORM_PRIMARY_HOST` when set).
- **Bundled Traefik overlay (`starters/docker/compose.fullapp.traefik.yml` and root compatibility duplicate):** removed the `openmercato.com` default from `traefik.http.routers.platform.rule`; `PLATFORM_PRIMARY_HOST` is now required via `${PLATFORM_PRIMARY_HOST:?...}`.
- **Starter CLI (`@open-mercato/starter`):** `ensureEnvFiles` now populates `PLATFORM_PORTAL_BASE_URL` in the root `.env` (matching `APP_URL`, fill-missing-only) so `yarn om up --mode docker` continues to boot `compose.fullapp.dev.yml` out of the box.
- **Operator migration:** set `PLATFORM_PORTAL_BASE_URL` in your Compose `.env` (for example `https://portal.example.com` in production or `http://localhost:3000` in local dev), and set `PLATFORM_PRIMARY_HOST` when enabling the Traefik overlay, before recreating containers.
