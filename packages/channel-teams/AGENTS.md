# Channel Teams Package

Microsoft Teams notification channel (`channel_teams`): delivers notifications as personal-chat messages through a single-tenant Azure Bot. Not a communication-hub channel (no `hub`, no `ChannelAdapter`); it adds the `teams` notification channel and delivery strategy.

Spec: `.ai/specs/2026-12-02-teams-notification-channel.md`. Admin guide: `apps/docs/docs/framework/modules/teams-notifications.mdx`. Not verified against a real Microsoft tenant.

## MUST Rules

1. **Core stays untouched** - the channel and strategy are discovered from this module's `notification-channels.ts` and `notifications.delivery-strategies.ts`; never edit `packages/core/src/modules/notifications/**`.
2. **Credentials** - `lib/credentials.ts` is the single zod schema for the `integration.ts` fields; `clientSecret` is a `secret` field and must never appear in API responses or logs.
3. **Teams is off by default per notification type** - an admin enables it per type, like push. Do not add `teams` to a type's declared `channels`. A type with no `channels` reaches Teams only when registered and not `hiddenFromSettings`; hidden/unregistered types need an operator override listing `teams` (`isTeamsEligibleType`).
4. **Public bot route** - `api/bot/**` is `requireAuth: false`; the Bot Framework JWT is the only authentication and must fail closed. An unknown scope and a bad token stay indistinguishable.
5. **Account linking** - only through a one-time link confirmed in Open Mercato, never by email matching. Personal conversations only.
6. **Outbound** - every send goes through `lib/connector-client.ts`, so the `serviceUrl` allowlist applies before a bot token leaves the server.
7. **Delivery** - the strategy only enqueues; the worker sends. Never send inline or boot a consumer from the request path.
8. **i18n** - user-facing strings live in `i18n/{en,pl,de,es,ko}.json`; ACL titles are mirrored in `packages/core/src/modules/auth/i18n/*.json`.
9. **ACL** - `channel_teams.view`, `channel_teams.configure`, `channel_teams.connect`; keep `acl.ts` titles as string literals.
10. **Disabled means off** - runtime paths (bot route, link confirm, `/me` `enabled`, test send, delivery) use `loadActiveTeamsCredentials`; only setup and app-package read credentials while disabled.

## Key Files (`src/modules/channel_teams/`)

| File | Role |
|---|---|
| `lib/jwt-verify.ts` | Inbound Bot Framework JWT and JWKS cache |
| `lib/activity-handler.ts` | Bot endpoint logic and bot replies |
| `lib/link-tokens.ts` | One-time tokens and link repository |
| `lib/delivery-strategy.ts`, `lib/delivery.ts`, `workers/send-teams.worker.ts` | `teams-deliveries` queue, retry and blocked handling |
| `lib/bot-auth.ts`, `lib/connector-client.ts`, `lib/service-url.ts` | Entra token, Connector REST, error mapping |
| `lib/app-package.ts`, `lib/adaptive-card.ts` | Teams app ZIP and cards |
| `lib/fake-connector.ts` | Test-only connector |
| `api/`, `backend/`, `widgets/` | Routes, connect page, profile and integration widgets |

## Environment

- `OM_CHANNEL_TEAMS_SERVICE_URL_HOSTS` - extra allowed `serviceUrl` hosts.
- `OM_CHANNEL_TEAMS_FAKE_CONNECTOR` - tests only, honored in any `NODE_ENV` like `OM_PUSH_FAKE_PROVIDERS` (warns, health `degraded`). Records sends to `teams-fake-activities.jsonl` under `QUEUE_BASE_DIR`. Conversation ids containing `fake-blocked` or `fake-throttle-once` drive error paths.
- `OM_CHANNEL_TEAMS_TEST_JWKS_PATH` - tests only, honored only with the fake flag: a PUBLIC JWKS file that replaces Bot Framework as the inbound trust anchor. The integration runner points it into the wiped queue dir; the specs generate the key pair per environment. No signing key is committed.
- Worker concurrency: `send-teams.worker.ts` metadata (4) or `mercato queue worker --concurrency`.

## Known Limits (v1)

- No reaper for deliveries stuck in `sending`.

## Validation Commands

```bash
yarn generate
yarn build:packages
yarn typecheck
yarn workspace @open-mercato/channel-teams test
```
