# `@open-mercato/calendar-sync` — Agent Guidelines

Provider-neutral MIT open-source Calendar Sync Hub (`calendar_sync` module).

## Always

- Keep this package 100% provider-neutral: never import any provider package (`@open-mercato/enterprise-channel-google-calendar`, `@open-mercato/channel-gmail`, `@open-mercato/google-auth`).
- Route all provider calls through the registered `CalendarProviderAdapter` (`calendar-provider.v1`) obtained from `getCalendarProviderAdapter(providerKey)`.
- Resolve `customers` DI services (`customerPersonEmailMatcher`, `customerInteractionAccess`) softly via `tryResolve` so `calendar_sync` works when `customers` is absent.
- Encrypt PII columns on `calendar_sync_external_events` (`title`, `description`, `location`, `meeting_url`, `organizer_email`, `meeting_details`, `attendees`) and read them through `findWithDecryption`.
- Pass `syncOrigin: 'calendar_sync'` and system actor `system:calendar_sync` on every hub-initiated `customers` command write to break sync loops.

## Never

- Never import provider SDKs or hardcode Google/Graph/CalDAV behavior inside `@open-mercato/calendar-sync`.
- Never log event titles, descriptions, attendees, or OAuth tokens.
- Never await a `customers` command while holding a hub transaction or advisory lock.

## Validation Commands

```bash
yarn workspace @open-mercato/calendar-sync build
yarn workspace @open-mercato/calendar-sync typecheck
yarn workspace @open-mercato/calendar-sync test
```
