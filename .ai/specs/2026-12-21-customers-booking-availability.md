# Customers Booking & Availability (free slots, booking AI tools, live calendar)

## TLDR

**Key Points:**
- Adds a generic free-slot query `GET /api/staff/availability/free-slots` (staff working hours, planner unavailability, leave, and open calendar interactions subtracted; default 30-minute slots; optional resource).
- Adds two AI tools exposed to external agent runtimes: `staff.check_availability` (read) and `staff.book_appointment` (mutation, idempotent, slot re-validated, creates the interaction through `customers.interactions.create`).
- Calendar cancel now goes through `POST /api/customers/interactions/cancel` (emits `customers.interaction.canceled`), the calendar refreshes live from a new payload-minimal `customers.calendar.changed` DOM-bridge signal, and customers gains guided-tour anchors for the calendar and person detail.

**Scope:**
- staff: free-slot route, `staff.availability.view` ACL feature, booking AI tool pack.
- customers: `customerInteractionReader.listBusyIntervals` DI method, `customers.calendar.changed` event + subscriber, calendar cancel/live refresh, source badge, tour anchors.

**Concerns:**
- Free/busy deliberately ignores per-viewer record visibility (only times are returned) so private meetings still block slots.
- Concurrent bookings of the same slot are resolved optimistically (post-create re-check, the loser cancels its own record); there is no database-level exclusion constraint.

## Overview

A public voice-booking demo (ElevenLabs agent, separate repository) must ask "when is Dr. X free on Tuesday?" and "book me at 10:30" against Open Mercato. The platform already has staff availability windows (`GET /api/staff/availability/windows`), planner rules, leave requests and the customers calendar (`CustomerInteraction`), but no endpoint that answers *free* slots and no AI tool that an external runtime may call to book. This spec adds those generic, reusable capabilities. Demo-specific code (waitlist, clinic seed, demo sessions) stays out of core.

## Problem Statement

1. There is no free-slot query: clients must fetch unavailability windows and calendar items separately and compute gaps themselves.
2. No AI tool is declared for the `external-runtime` channel to check availability or create an appointment safely (idempotent, conflict-aware, through commands).
3. The calendar's cancel action uses `PUT /api/customers/interactions {status:'canceled'}`, which emits only `customers.interaction.updated`; subscribers waiting for `customers.interaction.canceled` never fire.
4. The calendar does not refresh when another actor (an AI agent, a teammate) creates or cancels an appointment.
5. Guided tours cannot point at the calendar day view, an appointment, its cancel action or source, or the person's upcoming/tasks sections.

## Proposed Solution

### Design Decisions

| Decision | Rationale |
|---|---|
| Free-slot route lives in **staff** (`/api/staff/availability/free-slots`), next to `availability/windows` | Staff already owns working hours, leave and planner glue and depends on `planner`/`resources`. Customers is upstream of staff and must not import or resolve staff. |
| Calendar busy time is read through the customers-owned `customerInteractionReader` DI service (new `listBusyIntervals` method), soft-resolved with `tryResolve` | Sanctioned optional-consumer pattern (§ Cross-Module Coupling); staff never imports customers (keeps staff extractable, see `staff/data/extensions.ts`). Without customers the route reports `calendarChecked: false`. |
| Busy intervals = open (non-terminal) non-email interactions where the user is owner or participant, or the resource is a `linkedEntities` entry of type `resource`; recurring series expanded with the shared `helpers/calendar/recurrence` | Matches calendar conflict semantics (participants and resources); the author of a meeting created for someone else is not busy. |
| Free/busy ignores per-viewer record-visibility predicates, returns times only (no title/subject/type) | A private meeting still occupies its owner's time; leaking only times is the standard free/busy contract. Tenant and organization scoping are always enforced; busy is read across the caller's feature-permitted organizations. |
| Pending (tentative) leave blocks slots | Conservative: never offer a slot that may be revoked. |
| New feature `staff.availability.view` (admin via `staff.*`, employee granted) | Free/busy is a distinct capability from reading calendar content (`customers.interactions.view`). |
| Without a schedule (no member availability rules, no rule set) the whole requested range counts as working time; `hasWorkingHours: false` tells the caller | Same semantics as the windows route; callers pass business hours (`date` + `startTime`/`endTime` in the tool). |
| Slot starts are aligned to `from` in `stepMinutes` (default = `slotMinutes`), past slots dropped unless `includePast=true` | Predictable grids for voice ("10:00, 10:30…"). |
| Booking tools live in staff (`staff.check_availability`, `staff.book_appointment`) and are API-backed through `createAiApiOperationRunner` | Writes go through `POST /api/customers/interactions` → `customers.interactions.create`, so audit, undo, events, indexing and mutation guards apply; staff addresses customers routes by path only. |
| Idempotency via deterministic UUIDv5 interaction id: explicit `idempotencyKey`, else the natural key (person, staff user, start, source), namespaced by tenant + organization | No schema change (the create schema already accepts `id`); the primary key is the race guard. Explicit keys always replay (whatever the status); a natural key whose record is canceled/done books a fresh random id. |
| Slot re-validated before create, and re-checked after create excluding the new id; on a lost race the tool cancels its own record via the cancel route and returns `slot_unavailable` | Prevents double booking without a DB exclusion constraint; worst case both racers back off. |
| Conflict → structured result `{ ok:false, code, conflicts, alternatives }` (not a thrown error) | Voice runtimes need a speakable alternative, not an exception. |
| `source`, `title`, `interactionType`, `appearanceIcon`/`appearanceColor` come from tool input (`source` machine-readable regex) | No hard-coded "Voice booking" label in core. |
| Calendar cancel calls `POST /api/customers/interactions/cancel` (with the optimistic-lock header) | Reuses the existing command that emits `customers.interaction.canceled`; status changes made in the editor form keep using PUT (behavior preserved). |
| Live refresh uses a new `customers.calendar.changed` event (`clientBroadcast`, `broadcastCoalescing`, `excludeFromTriggers`) with only `{tenantId, organizationId}`, emitted by an ephemeral wildcard subscriber on `customers.interaction.*` (email rows skipped); client throttles refetch to 1.5 s | Interaction event payloads carry `entityId` and `interactionType`; broadcasting them would tell the whole org that someone had a (possibly private) interaction with a person — the same reason `customers.email.conversation_visibility_changed` is not broadcast. |
| Tour anchors use static ids; the event block carries params `{ id, time }` | `defineTourAnchors` forbids dynamic ids; params identify the instance. |

### Alternatives Considered

- **Free-slot route in customers with staff registering an availability provider** — inverts the existing dependency direction (staff → customers) and needs a new DI contract; rejected.
- **`idempotency_key` column on `customer_interactions`** — needs a migration, a validator/command change and a unique index; the deterministic id gives the same guarantee without schema change.
- **Broadcasting `customers.interaction.*` directly** — privacy leak described above.
- **Advisory lock across availability check + create** — the create runs in its own request transaction inside the route; a cross-call lock would need a new primitive. Optimistic re-check chosen.

## User Stories / Use Cases

- A voice agent asks for Dr. X's free 30-minute slots on 2026-12-22 between 09:00 and 17:00 Europe/Warsaw and reads back local times.
- A voice agent books 10:30 for the caller (conversation subject = the person), retries on a network error with the same `idempotencyKey`, and gets the same appointment back.
- Two callers grab the same slot; one gets `slot_unavailable` with three alternatives.
- A receptionist sees the new appointment appear in the open calendar without reloading, opens it, sees the `voice_agent` source badge and cancels it; subscribers of `customers.interaction.canceled` fire.
- A guided tour highlights the day view, a specific appointment (by id/time), its source and cancel action, and the person's upcoming/tasks sections.

## Architecture

```
external runtime ──► staff.check_availability ──► GET /api/staff/availability/free-slots
                 └─► staff.book_appointment ──┬─► GET free-slots (validate)
                                              ├─► POST /api/customers/interactions (customers.interactions.create)
                                              ├─► GET free-slots (re-check, exclude own id)
                                              └─► POST /api/customers/interactions/cancel (lost race only)

free-slots route ─► loadFreeSlotBlockers ─┬─ planner rules / rule sets (member, resource) + leave (staff)
                                          └─ tryResolve('customerInteractionReader').listBusyIntervals (customers, optional)

customers.interaction.* ─► subscriber calendar-changed-broadcast ─► customers.calendar.changed (SSE, coalesced)
                                                                    └─► CalendarScreen useCalendarLiveRefresh → refetch
```

### Commands & Events

- No new commands. Booking uses `customers.interactions.create`; lost-race cleanup and calendar cancel use `customers.interactions.cancel`.
- New event `customers.calendar.changed` (category `system`, `clientBroadcast: true`, `broadcastCoalescing: true`, `excludeFromTriggers: true`), payload `{ tenantId, organizationId }`.

### Mutation approval contract (`staff.book_appointment`)

| Channel | Behaviour |
|---|---|
| In-process agent | `isMutation: true` → wrapped by `prepareMutation`; approval card shows title/person/staff/start/duration/source (`loadBeforeRecord`). Agents must whitelist the tool and use a non-read-only mutation policy. |
| MCP / `tools-api` | `mcp.approvalMode: 'queue'`: `OM_MCP_MUTATION_MODE=approval` queues a pending action, `deny` refuses, `direct` runs. `POST /api/ai_assistant/tools/execute` refuses mutation tools in every mode. |
| `external-runtime` | `external: { expose: true, allowMutation: true, subjectArg: 'personId' }`. Runs only when the server is started with an explicit `OM_MCP_MUTATION_MODE=direct`; otherwise refused as "requires approval". `personId` is pinned to the run subject (`externalScope.subject.id`); a mismatching argument is refused. Never destructive. |

Because an approved execution can run later than the request, the handler always re-validates the slot.

## Data Models

No entity or migration changes. Booking uses existing `customer_interactions` columns (`id`, `entity_id`, `owner_user_id`, `scheduled_at`, `duration_minutes`, `source`, `appearance_*`, `linked_entities`, `timezone`, `location`, `body`).

## API Contracts

### GET `/api/staff/availability/free-slots`

- Auth: `requireAuth`, `requireFeatures: ['staff.availability.view']`; organization must be in the caller's scope and feature-permitted (`rbacService.resolveFeatureOrganizationAccess`).
- Query: `userId` (uuid, required), `from`/`to` (ISO with offset, ≤ 31 days), `slotMinutes` (5–480, default 30), `stepMinutes` (5–480, default `slotMinutes`), `organizationId?` (default selected organization; 400 when none), `resourceId?`, `excludeInteractionIds?` (comma list, ≤ 20), `includePast?` (`true|false`), `limit` (1–500, default 100).
- 200: `{ userId, resourceId, organizationId, from, to, slotMinutes, stepMinutes, hasStaffProfile, hasWorkingHours, calendarChecked, slots: [{start,end}], busy: [{start,end,kind: appointment|unavailable|leave|tentative}], truncated }`.
- Errors: 400 invalid query / no organization, 401, 403 organization not permitted, 404 unknown resource, 500.

### AI tools

- `staff.check_availability` — input `{ userId, date?, startTime?, endTime?, from?, to?, timezone?, slotMinutes?, resourceId?, limit? }` (either `date` or `from`+`to`); output `{ userId, timezone, from, to, slotMinutes, slots: [{start,end,localDate,localTime}], hasWorkingHours, calendarChecked, truncated }`. Features: `staff.availability.view`. `external.subjectFree`.
- `staff.book_appointment` — input `{ personId, userId, start, durationMinutes?, title, source, interactionType?, notes?, location?, timezone?, appearanceIcon?, appearanceColor?, resourceId?, idempotencyKey? }`; output `{ ok:true, status: created|replayed, interactionId, interactionStatus, start, end, localDate, localTime, personId, userId, source, commandName }` or `{ ok:false, code: slot_unavailable|slot_in_past|calendar_unavailable|booking_failed, message, conflicts, alternatives }`. Features: `staff.availability.view`, `customers.interactions.manage`.

### DI

- `customerInteractionReader.listBusyIntervals(em, { tenantId, organizationIds }, { from, to, userIds?, resourceIds?, excludeInteractionIds? })` → `[{ interactionId, organizationId, start, end, allDay, userIds, resourceIds }]` (additive method on an existing DI service).

## Internationalization (i18n)

- `customers.calendar.peek.source` ("Source: {source}") — en, de, es, ko, pl.
- `staff.availability.errors.resourceNotFound` — en, de, es, ko, pl.
- `auth.acl.features.staff.availability.view` — en, de, es, ko, pl.

## UI/UX

- Calendar cancel (peek popover and upcoming cards) posts to the cancel route; flash/conflict handling unchanged.
- Peek popover shows an `info` `StatusBadge` "Source: …" for non-internal sources (internal `adapter:*`/`customers:*` sources hidden).
- Calendar refetches on `customers.calendar.changed` (leading + trailing throttle, 1.5 s).
- Tour anchors: `customers.calendar.day-view`, `customers.calendar.event` (params `id`, `time`), `customers.calendar.event-cancel`, `customers.calendar.event-source`, `customers.person.upcoming`, `customers.person.tasks`.

## Migration & Compatibility

All changes are additive (BACKWARD_COMPATIBILITY.md): new API route, new ACL feature (granted in `setup.ts`; existing tenants: `yarn mercato auth sync-role-acls`), new event id, new DI method on an existing service, new optional props (`tourAnchor`) on `PlannedActivitiesSection`/`TasksSection`, new AI tools. The calendar cancel switched endpoints but the stored outcome (`status = canceled`) is identical; it now additionally emits `customers.interaction.canceled` and records the "Cancel interaction" audit label. No database migration. Upgrade note: `upgrade-notes/unreleased/` fragment documents the ACL sync.

## Implementation Plan

### Phase 1: Free/busy
1. `customers/lib/calendar/busyIntervals.ts` + reader method.
2. `staff/lib/freeSlots.ts` (`computeFreeSlots`, `loadFreeSlotBlockers`), validators, route, ACL + setup + i18n.

### Phase 2: AI tools
1. `staff/lib/bookingIdempotency.ts`, `staff/ai-tools/booking-pack.ts`, aggregator.

### Phase 3: Calendar
1. Cancel via cancel route; `customers.calendar.changed` event + subscriber; `useCalendarLiveRefresh`.
2. Source badge, tour anchors, i18n.

### Testing Strategy

- Unit: `computeFreeSlots`, `projectBusyIntervals`, UUIDv5/idempotency, free-slots route (scope/feature/validation), booking pack (create, replay, conflict, lost race, past, calendar absent, input validation), subscriber, source label.
- Integration coverage:
  - API `GET /api/staff/availability/free-slots` — `staff/__integration__/TC-STAFF-FREE-SLOTS-001.spec.ts` (busy subtraction, cancel reopens slot via `POST /api/customers/interactions/cancel`, no title leak, 400, 403).
  - API `POST /api/ai_assistant/tools/execute` for `staff.check_availability` — same spec.
  - UI `/backend/calendar` (day view anchors, live refresh, source badge, cancel request) and `/backend/customers/people-v2/:id` (upcoming anchor) — `customers/__integration__/TC-CAL-BOOKING-001-live-calendar.spec.ts`.
  - `staff.book_appointment` cannot run through `/tools/execute` (mutations refused); covered by unit tests with the API runner mocked.

## Risks & Impact Review

### Data Integrity Failures
- Concurrent booking race: mitigated by post-create re-check + self-cancel; both racers may back off (no double booking).
- Deterministic id reused after a soft delete: create fails, the tool re-reads and reports `booking_failed` (explicit key) — caller must use a new key.

### Cascading Failures & Side Effects
- `customers.calendar.changed` fires per interaction write; coalesced server-side and throttled client-side. Email sync rows are skipped.

### Tenant & Data Isolation Risks
- Busy reads are tenant-scoped and limited to the caller's feature-permitted organizations; only times are returned. The SSE signal carries no record data.

### Migration & Deployment Risks
- Existing tenants need `yarn mercato auth sync-role-acls` for `staff.availability.view`.

### Operational Risks
- Busy query caps candidates at 2,000 rows per call; free-slot range ≤ 31 days.

### Risk Register

#### Free/busy reveals occupancy of private meetings
- **Scenario**: A user with `staff.availability.view` learns that a colleague is busy at a time occupied by a private meeting.
- **Severity**: Low
- **Affected area**: `GET /api/staff/availability/free-slots`
- **Mitigation**: Only times are returned; feature-gated; organization-scoped.
- **Residual risk**: Accepted — inherent to free/busy.

#### Double booking under concurrency
- **Scenario**: Two booking calls for the same slot run concurrently.
- **Severity**: Medium
- **Affected area**: `staff.book_appointment`
- **Mitigation**: Pre-check, post-create re-check excluding own id, self-cancel on conflict.
- **Residual risk**: Both callers may receive `slot_unavailable`; retry with alternatives.

## Final Compliance Report — 2026-12-21

### AGENTS.md Files Reviewed
- `AGENTS.md`, `packages/core/AGENTS.md`, `packages/core/src/modules/customers/AGENTS.md`, `packages/shared/AGENTS.md`, `packages/events/AGENTS.md` (DOM Event Bridge), `.ai/skills/om-create-ai-agent/SKILL.md`, `.ai/specs/AGENTS.md`.

### Compliance Matrix

| Rule | Status | Notes |
|---|---|---|
| No cross-module ORM relations / upstream must not import consumer | Compliant | staff → customers via DI string key + route paths only |
| Tenant/org scoping | Compliant | route + reader |
| Writes through commands | Compliant | `customers.interactions.create` / `cancel` |
| `openApi` on routes, zod validation | Compliant | |
| ACL feature + setup grant + i18n | Compliant | |
| i18n for user-facing strings | Compliant | 5 locales |
| DS tokens | Compliant | `StatusBadge variant="info"` |
| Mutation approval contract | Compliant | `isMutation`, `mcp.approvalMode`, `external.allowMutation` |
| Optimistic locking | Compliant | cancel keeps `buildOptimisticLockHeader` |

### Verdict
Ready to implement / implemented.

## Changelog

### 2026-12-21
- Initial spec and implementation.
