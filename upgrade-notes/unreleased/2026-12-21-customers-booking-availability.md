---
spec: .ai/specs/2026-12-21-customers-booking-availability.md
---

## Staff free slots, booking AI tools and live calendar

No database migration.

- New ACL feature `staff.availability.view` gates `GET /api/staff/availability/free-slots` and the `staff.check_availability` / `staff.book_appointment` AI tools. New tenants get it for `admin` (via `staff.*`) and `employee`; existing tenants run `yarn mercato auth sync-role-acls`.
- New AI tools are exposed to MCP and external agent runtimes. `staff.book_appointment` is a mutation: on MCP it follows `OM_MCP_MUTATION_MODE` (`approval` queues it); external runtimes may run it only when the server sets `OM_MCP_MUTATION_MODE=direct` explicitly.
- `customerInteractionReader` (DI) gains an additive `listBusyIntervals(em, scope, query)` method. Custom replacements of this service should implement it; staff degrades to `calendarChecked: false` when it is missing.
- New event `customers.calendar.changed` (payload `{ tenantId, organizationId }`, browser-broadcast, coalesced) fires after any non-email interaction write. Interaction events themselves are still not broadcast.
- The calendar cancel action now calls `POST /api/customers/interactions/cancel` instead of `PUT /api/customers/interactions`, so `customers.interaction.canceled` subscribers fire for calendar cancellations. Interceptors keyed on the PUT route for calendar cancels should also target the cancel route.
- New guided-tour anchors: `customers.calendar.day-view`, `customers.calendar.event` (params `id`, `time`), `customers.calendar.event-cancel`, `customers.calendar.event-source`, `customers.person.upcoming`, `customers.person.tasks`.
