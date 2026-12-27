# `@open-mercato/enterprise-channel-google-calendar`

Commercial Enterprise Google Calendar provider package for the MIT open-source Calendar Sync Hub (`@open-mercato/calendar-sync`).

## Always
- Enforce the Enterprise runtime gate (`OM_ENABLE_ENTERPRISE_MODULES=true`) in `di.ts`, `setup.ts`, and adapter factories so the package fails closed when Enterprise modules are disabled.
- Route every Google HTTP call (including userinfo) through the injected `CalendarProviderTransport` and clamp request timeouts to `ctx.deadline`.
- Keep all provider-neutral logic (placement, shared-meeting identity, redaction, promotion, outbound orchestration) inside `@open-mercato/calendar-sync` — this package owns only Google Calendar protocol translation, OAuth wiring, and the Connect widget.
- Run `runCalendarProviderConformanceSuite` (`usesHttpTransport: true`) in unit tests.

## Never
- Never add API routes or database tables to this package.
- Never import from `@open-mercato/channel-gmail` (share Google OAuth via `@open-mercato/google-auth` and client config fallback via `oauthClientFallbackProviderKeys: ['gmail']`).

## Validation Commands
- `yarn workspace @open-mercato/enterprise-channel-google-calendar test`
- `yarn workspace @open-mercato/enterprise-channel-google-calendar build`
