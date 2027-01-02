# Bookings MVP: phase 1 and booking by the hour

| Field | Value |
|-------|-------|
| **Status** | Draft |
| **Created** | 2026-12-18 |
| **Based on** | `.ai/specs/2026-08-10-bookings-module.md` as on `main`: version 4.7 (21 December 2026, merged with #13838). Called "the approved spec" below; "§N" means its section N. |
| **Related** | #12970 (phase 1 readiness update, now part of the approved spec) and its maintainer review; #11480 (prototype, phase 1 approved by design, MVP proposed in its review); `.ai/prototypes/bookings-module/`; `.ai/specs/2026-11-15-modularize-core-business-modules.md`; `apps/docs/docs/framework/modules/privacy-and-data-exit.mdx` |

## TLDR

**Key Points:**
- The first release (MVP) of the bookings module: phase 1 of the approved spec, updated with the decisions taken since, plus the parts of phase 2 that make booking by the hour possible.
- Phase 1 alone books in whole days, which serves planning machines and people by the day, but not anything booked by the hour — a consultation, a meeting room, a service bay, a machine for two hours. The MVP adds minutes, working hours, a day board and a week view, plus the phase 1 changes listed under Proposed Solution.

**Scope:**
- Phase 1 as approved (§4, §22), with the changes listed in "Changes to the approved phase 1".
- From phase 2: reservations in minutes and the warning outside working hours (§18); the week view of one subject or one target, a narrowed part of §11's calendar view.
- New scope proposed by the design review of #11480: the day board — one day, one column per subject. §11's calendar view shows one subject at a time; the day board extends its Day view with a column per subject.
- Out of the MVP: crews (a team booked as one subject), buffers, the `confirm` mode, month and agenda views, the hourly scale on the timeline, the second participant on the form, phases 3 and 4. They stay in the approved spec as the roadmap.

**Concerns:**
- The day board and the week view need additive changes to the shared calendar view in `@open-mercato/ui`, which is core UI and needs the `ui` owners' review.
- How phase 1 is built (reading `staff` and `planner`, the timeline library, the preparatory PRs) is settled in the approved spec (§5, §6, §11, §22), not here. This spec depends on it but does not repeat it.
- The MVP is simpler than the approved spec on a few rules, on purpose. "Where the MVP differs from the approved spec" lists them and says which ones phase 3 changes.

## Decisions

Taken while writing this spec:

- One spec for the whole MVP, so that phase 1 and the hour parts are reviewed and approved together. Phase 1 is still built and merged first. A split into separate specs was considered and rejected: the hour parts change phase 1's form, timeline and conflict rules, so reviewing them apart would let the two drift — the problem the design review found in #11480. The `ui` schedule view change stays a step of this spec (M3) with its own review by the `ui` owners.
- The approved spec stays as the roadmap for the rest of phase 2 and for phases 3–4.
- The week view of one subject or one target is in the MVP.
- Unavailability never blocks a write, in any mode. This is a simplification of the MVP: the approved spec refuses such a write under `reject` (P6), and phase 3 brings that rule in. The warning outside working hours never blocks either. The prototype's refusal of a save for an unavailability becomes a warning.
- Unavailability is shown with its dates only, labelled "Unavailable", as the maintainer review requires for phase 1 (label: product decision 2). Whether a reason entered in the module may be shown later is an open question to the maintainers (§21, P3); if they allow it, it is an additive field.
- The technical questions of phase 1 — moving `staff` onto the shared unavailability function, the limit of the day-of-window rule, how the preparatory changes are split into PRs — are answered or tracked in the approved spec (§21, §22).
- This spec says what the MVP does; the approved spec says how phase 1 is built and carries the technical decisions of the maintainer review.
- Crews (a `staff` team booked as one subject) are not in the MVP. Subjects are people and things only; crews stay in the approved spec as the roadmap.

- Customers may be entered as a name only, without a link to `customers`. This is a simplification of the MVP: the approved spec links every person to a customer record (§7.4, P10), and phase 3 brings that rule in. Such a target is not found by a personal-data export or erasure request; this is a documented limit of the MVP, and the target's card says that only linked customers are covered.
- Erasure empties the notes of the person's reservations; dates, status and subjects stay.
- A subject provider switched off hides it from adding subjects only; subjects already added and their reservations stay on every screen.
- Bookings in minutes use fifteen-minute steps for dragging; the form offers the free periods of the day, and any start can still be typed; a duration in minutes is 5 to 1440.
- Unavailability windows are shown to users with **window access**: `planner.view` and the view feature of the subject's registry (`staff.view` or `resources.view`), next to `bookings.view` (§5, P18). Other users see no windows, but still see the warning that a reservation conflicts with an unavailability, without its dates.
- Unavailability can be entered for whole days or for a time range on one day, such as a half-hour break. The approved spec plans the hours for phase 2 (§10); a business that books by the hour needs them from the start.
- On the day board a reservation moves only to a subject of the same category.
- The day board shows at most twenty columns a page, filtered by category.
- On the timeline a reservation in minutes moves by whole days and keeps its time; its length changes in the form, the day board or the week view.
- The MVP is drawn as a separate prototype, `.ai/prototypes/bookings-mvp/`, without phase filter; the current prototype stays as the reference for later phases. Sample data stays Willow Lane Vets. The day board and the week view are views on the Timeline page. The booking form in minutes is designed for someone taking a request while the customer waits (UI/UX).

---

## Reading Map: which parts of the approved spec make up the MVP

This spec lists only what changes and what is added. Everything else of the MVP is in the approved spec, which also describes later phases. Build the MVP from the sections below; where this spec and the approved spec differ, this spec wins.

| Approved spec | In the MVP | Notes |
|---|---|---|
| §1–§3 Why, what, where | Background | Still true; not a build instruction |
| §4 Scope and phases | Phase 1 and the user stories of epics A–E | Phases 2–4 only as listed in this spec's Proposed Solution; epic F as this spec's User Stories |
| §5 What the module stands on | Yes | |
| §6 Where subjects come from | Yes, without crews and without creating records | Subjects are only picked from existing records; "Writes to foreign registries" is not built |
| §7 Data model (7.1–7.7) | Yes | Without the target's kind and the required customer link of §7.4 |
| §8 Working calendar and time zones | Yes | Organization, subject and target zones; the hour parts follow the same zones |
| §9 Conflicts and coverage warnings | Yes, without "Confirming warnings" | The `confirm` mode is not in the MVP; unavailability warns also under `reject`, and so does an unavailability that cannot be read |
| §10 Unavailability | Yes | Shown with dates only, and only to users with window access; the form also takes a time range on one day |
| §11 Timeline | Yes | "Calendar view": only the day board and the week view of this spec; no month, agenda or hourly scale |
| §12 Module surface | Yes | With the API changes of this spec |
| §13 Tests | Yes | Plus this spec's Testing Strategy |
| §14 Translations, logs, privacy, deployment | Yes | Unlinked person targets are not covered by a data request |
| §15 Dependencies and conventions | Yes | |
| §16 Services from the catalog | No | Phase 3 |
| §17 Pools and automatic picking | No | Phase 3 |
| §18 Time: minutes, working hours, definition of a day | Partly | In: reservations in minutes, comparing units, working hours, on the timeline. Out: buffers and the definition of a day (the `days` unit) |
| §19 Public booking pages | No | Phase 4 |
| §20 Extension points | Yes | For phase 1 features, plus this spec's spots on the day board and week view |
| §21 What changed / unknowns | Background | Its product decisions stand, except those listed in "Where the MVP differs from the approved spec" |
| §22 Implementation plan | Phase 1 steps | With this spec's changes, then this spec's steps M1–M7 |
| §23–§25 Compatibility, frontend contract, risks | Yes | Plus this spec's risks |

## Overview

The bookings module plans who and what is busy when: machines, rooms, doctors. It keeps reservations of subjects for targets (a site, a customer), detects conflicts — two reservations of the same subject, a reservation during a leave or an inspection — and shows them on a timeline. The approved spec describes the whole module in four phases.

The MVP is the first release. It serves two users:

- a **dispatcher** who plans by the day — an excavator for a site, a technician for a week (phase 1);
- a **receptionist** — anyone who books by the hour: a thirty-minute consultation at 10:00, a meeting room for the afternoon, a service bay for two hours — and sees the whole day of every person, room or machine at once (the phase 2 parts).

The module is not built for one industry. The examples below use clinics, workshops and offices; the prototype used a veterinary clinic only because it exercises every feature.

Both work on one set of data: a person booked for a whole day on the timeline is busy on the day board, and a visit at 10:00 shows as a narrow bar on the timeline.

> **Market Reference**: The approved spec took the resource timeline of dispatch tools (one row per subject, bars dragged between days) and, for later phases, the booking flow of cal.com and Calendly (§1). For the MVP's day board we follow the resource day view of appointment schedulers such as Easy!Appointments, and the resource views of FullCalendar and `react-big-calendar`: one day, one column per person or room, hours down the side, entries dragged between columns. Adopted: the column-per-subject day, fifteen-minute steps, shaded hours outside work. Rejected: their own working-hours editors and staff lists — Open Mercato keeps hours in `planner` and people in `staff`, and the module reads them instead of keeping copies (§5, §18).

## Problem Statement

1. **Phase 1 alone books in whole days.** Anyone who books by the hour cannot use it — a consultation, a meeting room, a service bay: a booking is thirty or ninety minutes, two bookings on one day must collide only when their hours overlap, and the person booking asks "who or what is free at ten", which a day-scale timeline cannot answer.
2. **The first release is not described in one place.** The approved spec describes phase 1 and a roadmap for the rest. The MVP takes phase 1, simplifies some of its rules and adds parts of phase 2. Design and implementation need one document that says which.
3. **Phase 2 is a roadmap, not a specification.** §4 says each part of phase 2 needs its own contracts and accepted mockups before it is built. The parts in the MVP get them here.

## Proposed Solution

The MVP is delivered in two steps that ship together as the first release:

| Step | What | Specified by |
|---|---|---|
| Phase 1 | The occupancy core over days: settings, subjects from `resources` and `staff`, targets, reservations, conflicts, unavailability from `planner`, the timeline, notifications, extension points | The approved spec §4–§15, §20, §22, with the changes below |
| Hours | Reservations in minutes, the warning outside working hours, the day board, the week view, minutes on the timeline | This spec |

Phase 1 is built and merged first and works on its own. The hour parts add to it: no phase 1 contract changes meaning, because the approved spec fixed in phase 1 what they need — the duration unit `minutes` and dates stored to the second (§4, §18). Comparing instants when one side is in minutes is new here, as §18 planned for phase 2.

### Changes to the approved phase 1

The approved phase 1 stands, except where the decisions below change what the product does. Sources: the maintainer review of #12970 (binding) and the product decisions of 17 December 2026. Since version 4.6 the approved spec carries many of the same rules; they stay in this table because the screens changed with them.

| Change | Source |
|---|---|
| An organization can switch individual subject providers (resources, staff members) and occupancy sources off, on the settings screen. A provider switched off is not offered when subjects are added; its existing subjects and their reservations stay | Maintainer review, decision 12; product decision 4 |
| A person's personal data can be exported and erased. Erasure anonymizes: booking history stays, the person's name reads "Removed person" and the notes of their reservations are emptied; an erased staff member's subject goes out of use | Maintainer review, point 4 (#12643); product decisions 5 and 8 |
| Booking data is kept under declared retention rules; technical records, such as the keys that stop a double submit, are pruned on their own | Maintainer review, point 4 (#12643) |
| Unavailability windows are labelled "Unavailable" on the timeline, the card and the placement view, with their dates only and no reason | Product decision 2 (label); maintainer review (dates only) |
| Unavailability windows are drawn only for people with window access (see Decisions). Others still see that a reservation conflicts with an unavailability, without the window | Product decision 9; P18 |
| A person counts as unavailable during their own leave or blocked time always, and during their schedule's blocked time unless they have availability rules of their own. Being outside working hours is a separate warning of the hour parts, not an unavailability | Maintainer review, decision 2 |
| The module stays opt-in and changes neither the calendar's visit example nor property management | Maintainer review, decisions 15 and 16 |
| Crews are not in the MVP: the `staff_teams` provider of §6 is not built, and "crew" is not offered when a subject is added. Subjects are people (`staff`) and things (`resources`). A reservation still holds one participant on the screen, as in phase 1 | Product decision, 18 December 2026 |
| Subjects are only picked from people and items that already exist in `staff` and `resources`. Creating them from Bookings (US-B1) and editing their name and hours there move to phase 3 | Prototype review, 23 December 2026 |
| Unavailability can be entered for a time range on one day, next to whole days | Prototype review, 22 December 2026 |
| Design confirms the changed phase 1 screens in the spec PR, screen by screen | Product decision 7 |

"Product decision N" refers to question N on the product decision page of 17 December 2026; "maintainer review" to Piotr's review of #12970. Each decision's content is the row it sources.

How phase 1 is built — reading `staff` and `planner`, the timeline library and its budget, the package and its CI, the order of the preparatory PRs — is in the approved spec and not repeated here.

### Where the MVP differs from the approved spec

The approved spec (version 4.7) and this spec disagree on the points below. For the MVP this spec wins. "Phase 3" means the rule changes when phase 3 is delivered, in its own specification.

| Topic | Approved spec | MVP | Later |
|---|---|---|---|
| First release (P1) | Phase 1 alone | Phase 1 and booking by the hour | — |
| Unavailability under `reject` (P6) | The write is refused with 409 `booking_conflict` | It warns, in every mode; only an overlap of two reservations is refused | Phase 3 follows the approved spec |
| Unavailability that cannot be read, under `reject` (P17) | The write is refused with 503 `unavailability_unknown` | The write passes and carries a conflict marked `unknown`, as under `advisory` | Phase 3 follows the approved spec |
| A person without a customer record (P10, P16) | Not possible; a target has a kind, and a person is linked to `customers` | A target has a name and an optional customer link, and no kind | Phase 3 follows the approved spec; what happens to unlinked people entered in the MVP is settled there |
| Adding a new person or thing from Subjects (US-B1) | In phase 1 | Not in the MVP; existing records are picked | Phase 3 |
| Switching off the check of leave, cleaning and breaks (§7.5) | A built-in source can be switched off | No switch; always checked | Stays as in the MVP |
| Unavailability for part of a day (§10) | Phase 2 | In the MVP | — |

### The hour parts

| Part | What it adds |
|---|---|
| Reservations in minutes | A start time and a duration in minutes, on the same reservation form as days; conflicts compare instants |
| Warning outside working hours | A conflict of its own kind, `outside_working_hours`, from the subjects' working hours read from `planner` |
| Day board | One day, one column per subject, hours down the side; dragging in time and to another subject of the same category; the Unplaced column beside it |
| Week view | One subject or one target across a week, at their hours |
| Minutes on the timeline | A narrow bar on its day with its start time; the timeline keeps its day scale |

### Design Decisions

| Decision | Rationale |
|---|---|
| One reservation form for days and minutes; the unit decides its fields | Olivia's review of #11480: two forms disagreed about who is busy. One form, one picker, one set of warnings |
| Free periods are computed in the browser, from one read | The form already holds the subject's reservations and hours for the day; the server computes conflicts again at the save. No new route for free slots, which phase 3 defines for a different question (§17) |
| Working hours warn, never block | As §18 says: the same as an unavailability. A business may open an extra Saturday without editing schedules first |
| The day board and the week view are built on the `ui` schedule view | §11: it is already the platform's shared calendar, used by `planner`. The MVP adds a zone, columns, dragging and shading to it, all optional |
| The timeline stays on its day scale | The hourly scale is after the MVP. A visit is a narrow bar with its time, so the day plan and the hour plan stay one plan |
| Unavailability shown without its reason | The maintainer review asks for dates only in phase 1. Whether a reason entered in the module may be shown is an open question of §21 (P3) |

### Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| Phase 1 alone as the first release | Leaves out every business that books by the hour; the design review proposed the hour parts as the minimum for booking by the hour |
| The whole of phase 2 in the MVP | Buffers, `confirm`, month and agenda views and the hourly timeline refine booking by the hour but are not needed to start; they would delay the first release |
| A separate visit form for minutes (prototype screen 21) | Booked busy people without warning and disagreed with the timeline (Olivia's point 2) |
| The `customers` calendar as the base of the day board | Tied to the CRM's item type, cannot move existing entries, knows no zones (§11) |
| A server route that lists free periods | Not needed for one subject on one day; phase 3 brings the free-slot read for services |

## User Stories / Use Cases

Roles as in §4: the **dispatcher** (`bookings.manage_bookings`), the **viewer** (`bookings.view`), the **administrator** (`bookings.manage_settings`), and the **receptionist**, who has the dispatcher's features and books by the hour. This narrows §4's receptionist, who books services for customers in phases 2–4: the MVP has no services. "Visit" below means any booking in minutes.

### Phase 1

The stories of §4, epics A–E (US-A1 to US-E2), stand as approved, with these changes and additions:

- **US-A2** (warn or block): under `reject` only an overlap of two reservations is refused; a conflict with an unavailability warns (see "Where the MVP differs from the approved spec"). A `blocking` interval of a product's occupancy source still refuses in every mode (§9, §20).
- **US-B1** (add a new subject from the module) is not in the MVP; it moves to phase 3. A subject is added by picking an existing record (US-B2), and the window links to `staff` and `resources` for a record that does not exist yet.
- **US-B2** (add existing records): one "Add subject" action with a tab for employees and one for resources; several records can be ticked at once, each with its category; every row shows the record's working hours,
  - under the list, and when a search finds nothing, a link opens `staff` or `resources` in a new tab, so nothing already ticked is lost,
  - a user who may see the registry but not create records in it reads "Ask an administrator to add them" in place of the link.
- **US-B5** (take out of use): the row menu of a subject offers Edit, Take out of use or Put back in use, and Show on timeline; Edit changes the category and the zone, and shows the working hours day by day with a link to the record where the name and the hours are changed.
- **US-B3** (categories): a category can be edited — name, icon, colour and conflict mode, the last being the same setting as the policy exceptions; deleting asks first.
- **US-B4** (targets): a target's menu offers Edit, Show its bookings, New booking, Link a customer or Change the customer, and Delete; its forms open in a dialog; deleting asks first.
- **US-C1** (create a reservation): "Needed by", the expected start of the approved spec, is asked for only when the reservation is saved for later; when it is placed at once, the start date is stored as the expected start; the form closes to the screen it was opened from, after Save and after Cancel.
- **US-C4 and US-D3** (place, unplaced list): placing opens a dialog over the current view and keeps its rows, dates and filter.
- **US-C7** (unavailability): the form takes whole days, or a time range on one day; after a save another one can be entered from the same view.
- **All bookings**: Show on timeline and Unplace are offered only for a placed reservation; Show on timeline opens the timeline with that reservation in view.
- **US-D1** (timeline): unavailability is drawn as a block labelled "Unavailable" with its dates, for users with window access only; for others the bar still carries the conflict marker.
- **US-A4** *(new)* As an administrator, I want to switch a source of subjects or occupancy off, so that the module offers only what my company uses.
  - the settings screen lists the subject providers (resources, staff members) and the occupancy sources, each with an "In use" switch, on by default,
  - a provider switched off disappears from "add subjects"; its subjects already added stay, with their reservations,
  - an occupancy source registered by a product and switched off is not read for conflicts or for the timeline,
  - leave, cleaning and breaks from `planner` are always checked and have no switch; the section says so,
  - a provider whose module is disabled shows as not available and cannot be switched on.
- **US-A5** *(new)* As an administrator handling a personal-data request, I want the module to export and erase what it holds about a person, so that the company meets its obligations.
  - an export for a customer covers the targets linked to that person and their reservations — dates, status, subjects, note; for a staff member, their subject and its reservations,
  - erasure keeps the reservations, renames the target or the subject to "Removed person", empties the notes, and takes an erased staff member's subject out of use,
  - after erasure the timeline, the card, the lists and search show "Removed person",
  - a target not linked to a customer is not covered (see Decisions).

### Hours — Epic F (in the MVP)

US-F4 (confirming warnings) and US-F5 (a second participant) stay in the approved spec and are not in the MVP.

**US-F1** *(from §4, extended)* As a receptionist, I want to book a visit in minutes at a given hour, so that a thirty-minute consultation or a two-hour room booking takes exactly that.
- the reservation form is the one of phase 1; choosing minutes as the unit replaces the start date and the length in days with a start date, a start time and a duration in minutes; switching back restores the day fields; there is no second form,
- the end is start plus minutes, also on a free day; the form shows it before saving,
- under the start time the form shows the free periods of the chosen subject for the whole chosen day, for example 13:30–15:00, and follows the subject and the duration: only periods long enough for the visit are shown, and a completely free day is one period; at most two lines are shown, and a "+3 more" style button shows the rest; the periods are information, not buttons: the start is entered in the start time field, and any start can be typed,
- the subject picker is the one of phase 1 — one searchable list, free subjects first, busy ones marked — and "free" means free for the chosen start and duration,
- two visits on one day conflict only when their hours overlap; a visit on a day the subject is booked in working days conflicts with that reservation,
- the conflicts are shown in the form before saving, and the server checks them again at the save; under `reject` an overlap is refused with the other reservation named, and nothing is written,
- an unplaced reservation can be in minutes; placing it asks for a start time.

**US-F2** *(from §4, extended)* As a receptionist, I want a warning when I book outside the hours a person or a room is available, so that I do not promise a slot nobody covers.
- a visit that starts or ends outside the subject's working hours warns; the warning names the subject and its hours that day,
- it shows in the form before saving, on the bar, on the day board and in the week view,
- it never blocks, in any mode, like a conflict with an unavailability,
- a reservation in working days warns only when the subject does not work at all on one of its days,
- a day can have several slots of hours, weekdays can differ, and a day can be off; a visit that reaches into a gap between two slots warns too,
- a subject with no hours defined is not checked, and the form and the board say so once; its free periods are counted from 09:00 to 17:00.

**US-F6** *(new)* As a receptionist, I want the whole day on one board — every person, room or machine in its own column, hour by hour — so that I see at a glance who or what is free at ten.
- one day in the organization's time zone, one column per subject, at most twenty columns a page; filtered by category; opens on today and steps by day,
- visits sit at their hours; reservations in days are a strip at the top of the column,
- hours outside a subject's working hours are shaded; unavailability is shaded and labelled "Unavailable" for users with window access,
- a visit of a target in another time zone shows its own time and zone on its label,
- the board and the timeline agree: a subject busy on one is busy on the other, a conflict marked on one is marked on the other,
- the day board and the week view have the same Unavailability and New booking buttons as the timeline, and no Edit button, each shown only to users who may use it,
- the day board and the week view show the same Unplaced column as the timeline; placing from it keeps the view, its date and its filter,
- on these two views a visit can be dragged at any time, without an Edit button, and each drop is saved at once with a message offering Undo; a click without dragging still opens the booking; users who may only view cannot drag; the timeline keeps Edit, Save changes and Discard,
- dragging a visit moves it in fifteen-minute steps; dragging it sideways moves it to another subject of the same category; a drop where the subject is busy is marked before the drop; each drop is one change and one undo,
- clicking a free slot opens the reservation form in minutes with the subject and the start filled in; clicking a visit opens its card,
- a viewer sees the board and cannot drag or create,
- the board refreshes by itself when someone else changes a reservation.

**US-F3** *(from §4, narrowed to the week view)* As a receptionist, I want the week of one person, room or machine, or of one customer, so that I see their schedule the way a calendar shows it.
- seven days, hours down the side, for one subject (in the subject's zone) or one target (in the target's zone),
- visits at their hours, reservations in days as strips at the top of their days, working hours and unavailability shaded as on the day board,
- moving and creating work as on the day board,
- the week steps forward and back; a date picker jumps.

**US-F7** *(new)* As a dispatcher, I want visits to show on the timeline, so that the day plan and the hour plan are one plan.
- on the day scale a visit is a bar on its day, at least a quarter of a day wide, with its start time on it; several on one day sit side by side,
- moving it on the timeline moves it by whole days and keeps its time; its length is changed in the form, the day board or the week view, not on the timeline.

## Architecture

Phase 1's architecture is the approved spec's: the module in `packages/bookings` (§14), subjects through provider plugins (§6), unavailability from `planner` (§5, §10), a pure conflict engine shared by the server and the browser (§9), the timeline behind one lazy file (§11), extension points on every screen (§20). How `staff` and `planner` are read is in §5 and §6.

The hour parts add four things.

```
planner                     a second pure function next to the unavailability one: working
   │                        windows from the rules the module already loads (§5, §18)
   ▼
bookings engine             compares instants when one side is in minutes; new conflict
   │                        kind outside_working_hours (§18)
   ▼
bookings reads              GET /day (one day, many subjects) and GET /calendar
   │                        (one subject or target, one week); GET /timeline gains fields
   ▼
@open-mercato/ui            schedule view: time zone, columns per subject, dragging,
                            shaded time — all optional, existing callers unchanged
```

**Working hours** come from the availability rules a subject already has in `planner`, entered on the `staff` and `resources` screens. The module keeps no hours of its own: Subjects shows them, day by day, with a link to the record where they are changed. Recurring rules are expanded by the function `planner` already has, in the rule's declared zone; one-off rules (an extra Saturday 10:00–14:00) are expanded as stored, the same way one-off unavailability is (§18). A subject without rules has no known hours and is not checked. The default of 09:00 to 17:00 is used only to list free periods in the form; it is not stored, shades nothing and never warns.

**Mixed units.** Two reservations in working days are compared as dates (§8). When one side is in minutes, both are compared as instants: a reservation in working days covers its whole days in its target's zone. An all-day unavailability covers the whole day §8 gives it (§18).

**The `ui` schedule view** gets one additive change, scoped as its own step with its own tests and the `ui` owners' review:

- the time zone reaches the calendar and decides which day an entry sits on; without a zone, the browser's zone, as today;
- the calendar is exported from the package;
- an optional list of columns (id and label) with an accessor that puts each entry in a column, through the calendar library's resource columns; without it, one column, as today;
- an optional drag handler, within and between columns, through the drag-and-drop addon of the calendar package `ui` already depends on — no new dependency; the handler receives an instant and a column id, also across a clock change;
- optional background entries per column, for shaded time, which cannot be dragged or clicked.

**Screens** load each view's code only when it is opened and refresh on the module's browser event `bookings.booking.changed`, as the timeline does (§12).

**Extension points.** As §20 requires for every screen, the day board and the week view each declare an injection spot on their toolbar in the module's `extension-points.ts`, and reuse the replaceable reservation card; the entry on the board is replaceable like the timeline's bar. Their ids follow the naming of the phase 1 spots and are frozen once released (§23).

### Commands & Events

No new command and no new event. The hour parts use phase 1's commands — create, save, place, move, resize, change status, apply changes (§12) — which accept the minutes unit and a start time. The events of phase 1 carry the duration unit in their payloads, additively.

The source and provider settings and the privacy handler are those of the approved spec (§7.5, §14).

**Undo.** Every write of the hour parts is a phase 1 command and is undone as in §12: a drop on the day board or in the week view is one command and one undo entry, also when it changes both the time and the subject. Saving the source and provider settings is part of the settings save and undone like it. An erasure is not undoable, by design: it is the platform's privacy flow, and undoing it would restore erased data.

### Module dependencies

| Module | Mechanism | When it is absent or the user lacks access |
|---|---|---|
| `planner` | its rules loaded through the query engine and expanded by its pure functions (§5); window access checked for drawing windows | unavailability and working hours are "not known", said once on each screen; nothing is blocked |
| `staff` | the provider plugins of §6, read as in §6 | the staff provider shows as not available; their subjects keep their last known names |
| `resources` | the provider plugin of §6 | as for `staff` |
| `customers` | the target's customer link, an id (§7.4); the privacy handler subscribes to its person subject kind | the link stays stored and is not shown; erasure of a customer reaches only linked targets |
| `@open-mercato/ui` | the schedule view, imported | always present |

### Reads, indexes and caching

`GET /day` and `GET /calendar` each answer in one request without a query per entry: the page of subjects, the reservations of those subjects in the range (the window index and the participant-by-subject index of §7.6), the participants of those reservations, the targets they point to, and the planner rules of all those subjects, loaded together in pages of 100 (§5). No answer loops per subject or per reservation. A day board page holds at most twenty subjects; a week view one subject, or the subjects of one target's reservations in seven days.

Nothing is cached: the reads run on committed state, as the timeline's do (§9), so a conflict is never shown from stale data. The screens refetch on the browser event `bookings.booking.changed`.

## Data Models

Phase 1's tables are those of §7, with their keys, scoping, dates and locking. No money fields.

### Changes for phase 1

No table is added. The switches of US-A4 are the approved spec's `bookings_provider_settings` and the "in use" column of `bookings_source_severities` (§7.5). The settings screen offers no switch for the built-in sources, and the settings save refuses to switch the `unavailability` source off with 400 `invalid_input`.

**Targets.** The target has no `kind` column and its customer link is optional, for a person too. Phase 3 adds the kind with its own migration.

**Privacy.** The declarations, the handler, the retention schedule and the tenant export are those of §14. One difference: a person entered without a customer link is not found by an export or erasure request (see Decisions).

### Changes for the hour parts

No table and no column. An unavailability for a time range is a one-off rule in `planner`, as for whole days, with its own start and length. The duration unit `minutes`, the start and end stored to the second, and the list of conflict kinds are in phase 1's model (§7.1). The start time a user types is not stored separately: it is the start instant read in the target's zone.

## API Contracts

Every route is under `/api/bookings`, exports its OpenAPI description, validates with zod schemas in `data/validators.ts`, and filters by tenant and organization. Phase 1's routes and their contracts are those of §12.

### Changes for phase 1

| Route | Change |
|---|---|
| `GET/PUT /settings` | the source and provider settings are those of §7.5; switching the `unavailability` source off is refused with 400 `invalid_input` |
| `GET /subjects/providers` | each provider also carries `inUse` |
| `GET /subjects` | each row also carries `workingHours`: per weekday a list of from and to times in the zone of the rules, empty for a day off; `null` when the subject has no availability rules. Recurring rules only; hours for a single date are not listed |
| `GET /subjects/candidates` | each record also carries `workingHours`, as above, and the answer carries `canCreateRecord`, so the screen knows whether to show the link or "Ask an administrator". Requires the registry's own view feature, as §6 says |
| `POST /subjects` | takes only an existing record's id; the variant with a new record's fields, and with it 409 `provider_record_orphaned`, comes with phase 3. A provider switched off answers 409 `provider_disabled`, and so does `GET /subjects/candidates` |
| `GET/POST/PUT/DELETE /targets` | name and an optional customer link; no kind, no `customer_required` |
| `POST /bookings` | the expected start may be left out when a start date is given, and is then stored equal to it; without a start date it stays required |
| writes that add time | an unavailability is returned as a conflict and never refuses; when it cannot be read, the conflict is marked `unknown` and the write passes, also under `reject` |

`GET /timeline` and the conflict object are those of §12: windows and their dates only for users with window access, never a reason.

### Changes for the hour parts

Nothing of phase 1 changes meaning: every field is new, optional or a new value of an existing list, and a reservation in working days is written and answered exactly as in phase 1.

**Writes**

| Route | Added to its input | Rule |
|---|---|---|
| `POST /bookings` | duration unit `minutes`; `startTime` (`HH:mm`) next to the start date | `startTime` is required with a start date when the unit is minutes, refused with 400 `invalid_input` for working days; a duration in minutes is 5 to 1440 |
| `PUT /bookings` | `startTime` | changes the expected start of an unplaced reservation in minutes, as for the date |
| `POST /bookings/actions/place` | `startTime` | as above, for an unplaced reservation in minutes |
| `POST /bookings/actions/unplace` | — | keeps the unit, the duration and the start time, so placing again offers the same time |
| `POST /bookings/actions/move` | `startTime`, optional; `fromSubjectId` and `toSubjectId`, optional, together | with `startTime` the new start is that date and time (the board's drop); without it the time is kept and only the date moves (the timeline's drop); with the pair, the participant on `fromSubjectId` moves to `toSubjectId`, which must be of the same category and not already a participant; other participants stay |
| `POST /bookings/actions/resize` | — | the new duration is in the reservation's unit; another unit is 400 `invalid_input` |
| `POST /bookings/actions/save` | `startTime`; the duration with its unit | changing the unit is allowed only here: unit, duration and window are written together and checked like a move |
| `POST /bookings/actions/apply-changes` | — | moves by whole days; a reservation in minutes keeps its time; a resize of a reservation in minutes is refused with 400 `invalid_input`, because the timeline does not resize them (US-F7) |

**Reads**

| Route | Input | Answer |
|---|---|---|
| `GET /timeline` | as in phase 1 | each bar keeps its from and to days and also carries `unit`, `fromAt`, `toAt` as instants, and for minutes its `startTime` in its target's zone; each window also carries `fromAt`, `toAt` and `allDay`; each row carries `hoursKnown` |
| `GET /day` | `date`; either `category`, `page`, `pageSize` (at most 20), or `subjectIds` (1–20) — the form's read | below |
| `GET /calendar` | `from` (a date), `days` (1–7); exactly one of `subjectId` or `targetId` | the same shape as `GET /day`, for one subject or for the subjects of one target's reservations, over the range |
| `GET /conflicts` | as in phase 1 | also returns `outside_working_hours` |

The answer of `GET /day` and `GET /calendar`:

```
date | from, days, timeZone, now      the range, its zone, and now in that zone
calendar[]                            per day: free weekday or holiday
columns[]                             subjectId, name, category, inUse, providerKey, cardHref,
                                      unavailabilityKnown, hoursKnown
entries[]                             reservations in minutes in the range: reservationId,
                                      updatedAt, subjectId, fromAt, toAt, startTime and timeZone
                                      of its target, target id, name and colour, status,
                                      duration, conflicts[]
strips[]                              reservations in working days that cover the range, with the
                                      fields of a timeline bar
working[]                             subjectId, fromAt, toAt — working hours in the range
unavailability[]                      windowId, subjectId, fromAt, toAt, allDay; empty
                                      for a subject the user has no window access to
canSeeUnavailability                  as in the timeline answer
canCreate                             whether the user may create and drag here
paging                                page, pageSize, total (GET /day by category only)
```

The form asks `GET /day` with `subjectIds` for the subjects it offers, and computes free periods and conflicts in the browser with the engine the server uses.

For `outside_working_hours` the conflict object gets no new field: `window` is the part of the reservation outside the working hours, and `other` carries the subject's working hours that day.

**Errors.** No new code for the hour parts: a start that does not exist in the zone (a clock change), a time with working days, a duration out of limits, a unit change outside `save` and a move to a subject of another category are 400 `invalid_input` with field errors. A write that loses a race is 409 as in phase 1.

**Permissions.** No new feature. Reading the day board and the week view needs `bookings.view`; dragging and creating need `bookings.manage_bookings`; seeing unavailability windows needs window access. Working hours are shown to everyone who sees the subject: they say when it can be booked, not why it is away.

## Internationalization (i18n)

Every new string goes into the module's locale files for every locale of the sync check. New key groups:

- `bookings.settings.sources.*` — the "In use" switches, the "not available" state
- `bookings.privacy.removedPerson` — "Removed person"
- `bookings.unavailability.label` — "Unavailable"; `bookings.unavailability.hidden`
- `bookings.form.unit.*`, `bookings.form.startTime`, `bookings.form.freePeriods.*`
- `bookings.conflicts.outsideWorkingHours.*`, `bookings.hours.unknown`, `bookings.hours.dayOff`
- `bookings.day.*`, `bookings.week.*` — titles, empty states, paging
- `bookings.subjects.add.*` — the tabs, the link to the registry, "Ask an administrator"
- `bookings.errors.providerDisabled`

## UI/UX

### The MVP prototype

The MVP prototype reuses the existing prototype: a copy of `.ai/prototypes/bookings-module/` in `.ai/prototypes/bookings-mvp/`, with the screens of later phases removed and small changes to the rest so that it matches the MVP's scope. Nothing is redrawn from scratch; every change below is a tweak of a screen that exists. The existing prototype is kept as it is, as the reference for phases 2–4, and is updated from the MVP prototype when those phases are specified.

**A copy, built on top of.** The MVP prototype is a copy of the existing prototype's files; all MVP work happens in the copy and builds on what is already there. The original prototype is not changed: it stays as it is, as a reference for the future if needed.

- **Phases.** The MVP prototype has no phase filter and no phase badges. Its screen list says for each screen whether it is phase 1 or an hour part, so reviewers can see what ships first without the screens showing it.
- **Sample data.** Willow Lane Vets, the fictional business of the current prototype, stays: it uses every MVP feature. The prototype's introduction says that it is one example and that the module is not built for one industry.
- **Views.** The day board and the week view are views on the Timeline page, with a switch Timeline | Day | Week that keeps the page's filters. This replaces the Calendar switch of screen 2.
- **Booking by time of day** (screen 4 with the unit set to minutes) is designed for someone taking a request — at a desk or on the phone — who must find a free slot and confirm it while the customer waits: the free periods come first, conflicts show before Save, and nothing typed is lost on a refusal.

### Screens

Screen numbers are those of the current prototype, so earlier review comments stay valid.

| # | Screen | Part | Stories | Change for the MVP |
|---|---|---|---|---|
| 1 | Bookings settings | Phase 1 | US-A1–A4 | "In use" switches for subject providers (resources, staff members) and occupancy sources; leave, cleaning and breaks have no switch, and the section says they are always checked; deleting a holiday or a category exception asks first |
| 2 | Timeline | Phase 1 + hours | US-D1, US-D2, US-F7 | Switch Timeline / Day / Week; unavailability as "Unavailable", dates only, for users with window access, otherwise only the conflict warning; "Removed person"; visits as narrow bars with their start time; no team rows (the sample "Night team" goes) |
| 3 | Timeline — edit mode | Phase 1 + hours | US-C2, US-F7 | Visits move by whole days and keep their time; no resize of visits; the Move dialog offers working days or minutes, not calendar days; the refused change for Theatre A's cleaning becomes a warning labelled "Unavailable", without the reason |
| 4 | Booking form (new and edit) | Phase 1 + hours | US-C1, US-F1, US-F2 | Days or minutes switch, which keeps the target and the subject; "Needed by" only when saving for later; closes to the screen it was opened from; start time with the free periods of the day as plain text, two lines at most and a button for the rest; picker by start and duration; conflicts and the outside-hours warning before Save; an unavailability warns and never refuses; the duration offers working days or minutes, not calendar days; the subject kind offers no teams; the explanatory notes worded for any business, keeping the sample data |
| 5 | Booking card | Phase 1 | US-C3, US-C5, US-C6 | "Unavailable"; "Removed person" |
| 6 | Place an unplaced booking | Phase 1 + hours | US-D3, US-C4, US-F1 | A dialog over the timeline, the day board or the week view, which stays as it was. Placing a booking in minutes asks for a start time |
| 7 | Unavailability | Phase 1 + hours | US-C7 | Whole days, or a time range on one day. The window shows on the timeline as "Unavailable" with its dates; the reason is still entered, because `planner` stores it, but is not shown on the timeline |
| 8 | All bookings | Phase 1 | §20 tables | "Removed person"; duration shown in days or minutes; Show on timeline and Unplace only for a placed booking |
| 9 | Subjects | Phase 1 | US-B3, US-B5 | No crews. Category and zone are edited here; the name and working hours are shown, with a link to the record in `staff` or `resources`. The row menu has Edit, Take out of use or Put back in use, and Show on timeline |
| 10 | Add a new subject | Phase 3 | US-B1 | Not in the MVP: people and items are created in `staff` and `resources` |
| 11 | Add subjects | Phase 1 | US-B2, US-A4 | The only way to add a subject. Each row shows the working hours; a link opens `staff` or `resources` in a new tab for a record that does not exist yet, and a user who may not create records there is told to ask an administrator. A switched-off provider is not offered |
| 12 | Categories | Phase 1 | US-B3 | A wider choice of icons and colours; each row can be edited (name, icon, colour, conflict mode); deleting asks first, and is refused for a category still in use |
| 13 | Targets | Phase 1 | US-B4, US-A5 | New, edit and link forms open in a dialog; deleting asks first; a person may stay without a customer link. The card says only linked customers are covered by data requests |
| 14 | Notifications | Phase 1 | US-D4 | None |
| 15 | Timeline — viewer | Phase 1 + hours | US-D5, US-F6 | The viewer also sees the Day and Week views, without dragging or creating |
| 18 | Day board and week view | Hours | US-F6, US-F3 | The existing Day and Week views, reached from the switch on screen 2: at most twenty columns, by category; the week of one subject or one customer. The Unplaced column and the Unavailability and New booking buttons, as on screen 2, without Edit; dragging at any time, each move saved at once with Undo. Removed: Month and Agenda, the "First free dates" button, the "Awaiting confirmation" legend and request. Changed: a booking in days and a visit on the same subject and day are a conflict (note 2 says the opposite today); breaks and cleaning show as "Unavailable" without the reason; an entry in another zone can be dragged on Week as on the day board; the subtitle and notes worded for any business |

Removed from the MVP prototype: 17 (confirm warnings) and 20–25 (services, free dates, booking pages, public page), 10 (adding a new subject), and the phase 4 request on screen 14. The prototype has no screen 16; the second participant is not drawn. Screen 21 (the separate hourly form) is dropped for good: booking by time of day is screen 4.

### States every new or changed screen shows

- **Loading, empty and failed read**, as on screens 2, 8, 9 and 13: the day board with no subjects in the category, the week of a subject with no bookings, a failed read with Try again.
- **No access**: a viewer without `bookings.manage_bookings` sees no drag handles and no create action; a user without window access sees no unavailability blocks.
- **Hours not known**: a subject without working hours is not shaded, and the board says so once.
- **Conflict**: a drop on a busy slot is marked before the drop; under Block the drop is refused with the other booking named and the visit returns to where it was.
- **Undo**: every drop confirms with a message that offers Undo, as on the timeline.
- **Keyboard**: a focused visit opens Move with Enter, as bars on screen 3 do; every dialog submits with `Cmd/Ctrl+Enter` and closes with `Escape`.

All screens use the design system's tokens and components (`.ai/ds-rules.md`); conflict and warning colours use status tokens.

## Configuration

No new environment variable. Settings per organization, as in §4, including the source and provider settings. The retention schedule for idempotency keys is registered on tenant setup and can be tuned like other retention schedules.

## Migration & Compatibility

- The module is new; its first migration creates every table of phase 1. The hour parts need no migration.
- The `ui` schedule view change is additive: new optional props and one new export. Existing callers (`planner`) see no difference, and this is tested.
- `planner` gains one exported pure function for working windows, next to `expandUnavailabilityWindows`; its existing functions and callers are not changed.
- No event id, route, ACL feature or widget spot of another module is changed or removed. The contract surfaces listed in §23 stand.

## Implementation Plan

Each step is testable on its own and leaves the application working.

### Phase 1: occupancy core

The thirteen steps of §22, which already cover privacy and the source and provider settings, with these changes:

1. Step 4 (settings): no switch for the built-in sources.
2. Step 5 (targets, categories, subjects): adding existing records only, with their working hours; targets without the kind and with an optional customer link.
3. Step 6 (commands): an unavailability, known or not readable, warns and never refuses.
4. Step 10 (unavailability form): a time range on one day, next to whole days.

### Phase 2 parts: booking by the hour

1. **M1 — Minutes in the engine and the commands.** Mixed-unit comparison, the all-day rule, `startTime` on every write, the limits. Unit tests on the engine; integration tests on each write.
2. **M2 — Working hours.** The working-windows function in `planner`; `workingHours` on subjects and candidates; `outside_working_hours` in the engine, the write and `GET /conflicts`; `hoursKnown`. Unit and integration tests.
3. **M3 — The `ui` schedule view.** Zone, export, columns, drag handler, background entries; tests that existing callers are unchanged. Reviewed by the `ui` owners.
4. **M4 — The day board.** `GET /day`, the board screen, dragging and creating, paging and filter, the browser-event refresh, its toolbar spot and replaceable entry with their tests.
5. **M5 — The week view.** `GET /calendar`, the week screen for a subject and for a target, its toolbar spot with its test.
6. **M6 — The form and the timeline.** The unit switch, free periods, the picker by start and duration, conflicts before Save; narrow visit bars with their time on the timeline.
7. **M7 — Translations and integration tests.** Every locale; every test of the strategy below.

### Testing Strategy

Integration tests are self-contained: they create their own data through the API, remove it at the end, and rely on no demo data.

**Phase 1:** every row of §13, except where "Where the MVP differs from the approved spec" says otherwise, plus:
- settings save and read of the source and provider settings, and the refusal to switch the `unavailability` source off; `GET /subjects/providers` reports `inUse`; a switched-off provider refused on candidates and on adding a subject; a switched-off source absent from conflicts;
- the timeline without unavailability for a user without window access, with it for a user who has it; no reason in either answer;
- under `reject`, a write onto an unavailability window passes with a warning, and one whose windows cannot be read passes with a conflict marked `unknown`;
- subjects and candidates return working hours with several slots, a day off and none set; `POST /subjects` refuses the fields of a new record; candidates refused without the registry's view feature;
- a target without a customer link is created and booked;
- a reservation created with a start date and no expected start stores the start date as its expected start; one with neither is refused;
- unavailability for a time range on one day shows on that day only and warns only for visits that touch it;
- privacy: export of a linked customer and of a staff member; erasure keeps reservations, writes "Removed person", empties notes, takes the subject out of use; the coverage check passes with no baseline.

**Hour parts:**
- create, place, move (with and without `startTime`, with `fromSubjectId`/`toSubjectId`), resize and save in minutes; refusals for each invalid input, for a move to a subject of another category, for a unit change outside `save`, and for a resize of a reservation in minutes through `apply-changes`;
- `PUT /bookings` and `unplace` keep the unit and the start time;
- an overlap of two visits refused under `reject`, accepted with a warning under `advisory`; two visits on one day at different hours, no conflict; a visit on a day booked in working days, a conflict;
- `outside_working_hours` on a visit outside hours, in a gap between two slots and on a day off; on a reservation in working days that covers a day off; none for a subject with no hours, never refused under `reject`;
- `GET /day` by category and by `subjectIds`, paging, a target in another zone, a day across a clock change;
- `GET /calendar` for a subject and for a target;
- the `ui` schedule view: an existing caller with none of the new options renders and behaves as before;
- the new toolbar injection spots of the day board and the week view render injected widgets;
- UI (Playwright): book a visit from the form with a start typed inside a free period, check that a start outside the periods warns, that a period cannot be clicked, and that a day with many periods shows two lines and the button for the rest; drag a visit on the day board in time and sideways without pressing Edit, undo it, and check that a click without dragging opens the booking; place an unplaced booking from the day board; open the week view of a subject; a viewer cannot drag; add a person with two slots on one day and check that the free periods and the shading leave out the gap; without access to `staff` and `resources`, the window shows no link to them.

## Risks & Impact Review

The risk register of §25 stands for phase 1. The MVP adds these.

#### The form offers a start that is taken by the time of the save
- **Scenario**: Two receptionists see the same free period; both save at the same start.
- **Severity**: Medium
- **Affected area**: Reservation writes in minutes
- **Mitigation**: The server computes conflicts again under the subject's lock at every write (§9). Under `reject` the second save is refused with the first visit named; under `advisory` it is saved with a warning.
- **Residual risk**: Under `advisory` a double booking is possible, by design; the conflict is shown and reported.

#### The day board and the timeline disagree
- **Scenario**: A subject looks free on one screen and busy on the other.
- **Severity**: High
- **Affected area**: Day board, week view, timeline
- **Mitigation**: All three reads use the same engine and the same mixed-unit rule; integration tests compare their answers for the same data.
- **Residual risk**: A screen not yet refreshed after another user's change, until the browser event arrives.

#### The `ui` schedule view change breaks `planner`
- **Scenario**: Bucketing by zone or the new props change how `planner`'s calendar looks.
- **Severity**: High
- **Affected area**: `@open-mercato/ui`, `planner`
- **Mitigation**: Every addition is optional; without a zone the browser's zone is used as today; tests render the existing caller unchanged; the step is reviewed by the `ui` owners.
- **Residual risk**: Low.

#### A visit lands on the wrong day or hour around a clock change or in another zone
- **Scenario**: A 23:30 visit in Warsaw shows on the next day for a viewer in London, or a drop at 02:30 on a spring-forward night.
- **Severity**: Medium
- **Affected area**: Day board, week view, writes
- **Mitigation**: Every view has one zone; the server sends instants; a drop is read as a wall time in the view's zone; a start that does not exist is refused with field errors. Tests cover both clock changes.
- **Residual risk**: Low.

#### Working hours are missing or wrong
- **Scenario**: A subject has no availability rules, or its rules are outdated, so the warning is absent or wrong.
- **Severity**: Low
- **Affected area**: Outside-hours warning
- **Mitigation**: The warning never blocks; a subject with no hours is marked as not checked, and its free periods use the default of 09:00 to 17:00.
- **Residual risk**: Accepted: the hours belong to `staff` and `resources`.

#### Unavailability is visible to the wrong people
- **Scenario**: A user without window access sees when a colleague is on leave.
- **Severity**: Medium
- **Affected area**: Timeline, day board, week view, conflict reads
- **Mitigation**: The reads drop the windows on the server for such users and never send a reason; tests cover both kinds of user.
- **Residual risk**: The conflict marker still tells such a user that the subject is unavailable at that time, without dates — accepted by product decision 9.

#### Phase 3 makes two rules stricter
- **Scenario**: Users get used to saving over an unavailability under Block, and enter people without a customer record. Phase 3 refuses the first and requires a link for the second.
- **Severity**: Medium
- **Affected area**: Reservation writes, targets
- **Mitigation**: Both are written down here as simplifications. The phase 3 specification covers the change for existing data, including people without a link.
- **Residual risk**: Low.

#### An erasure misses data
- **Scenario**: A person is erased, but their name stays on a target not linked to `customers`, or in a search index.
- **Severity**: Medium
- **Affected area**: Privacy
- **Mitigation**: The handler covers linked targets, subjects and notes, and reindexes them after erasure; the platform's coverage check runs in CI.
- **Residual risk**: Unlinked targets (see Decisions), documented as a limit of the MVP.

#### A source is switched off while reservations rely on it
- **Scenario**: An administrator switches off an occupancy source (for example a product source) and its conflicts stop showing on reservations already made.
- **Severity**: Medium
- **Affected area**: Conflicts, settings
- **Mitigation**: The settings screen says, next to the switch, that conflicts from that source stop being shown and that switching it back shows them again; nothing is deleted.
- **Residual risk**: Conflicts are not shown while the source is off — the intended behaviour of the switch.

#### Day board load with many subjects
- **Scenario**: An organization with a hundred subjects opens the board.
- **Severity**: Low
- **Affected area**: `GET /day`
- **Mitigation**: Twenty columns a page, one request a page, scoped by organization and using the window index and the participant-by-subject index (§7.6).
- **Residual risk**: Low.

Tenant isolation is unchanged from phase 1: every read and write filters by tenant and organization, and the new reads use the same scoping helpers. No new shared cache, queue or counter.

## Final Compliance Report — 2026-12-18, updated 2026-12-23

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `.ai/specs/AGENTS.md`
- `packages/core/AGENTS.md`
- `packages/ui/AGENTS.md`
- `packages/shared/AGENTS.md`
- `packages/core/src/modules/customers/AGENTS.md` (reference module)
- `apps/docs/docs/framework/modules/privacy-and-data-exit.mdx`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root AGENTS.md | `privacy.ts` and `data-exit.ts` for every new module; every table classified | Compliant | §14 |
| root AGENTS.md | No direct ORM relationships between modules | Compliant | FK ids only, as §15 |
| root AGENTS.md | Filter by `organization_id` and tenant | Compliant | All reads and writes |
| root AGENTS.md | Optimistic locking on new editable entities | Compliant | As §7; writes in minutes use phase 1's locking |
| root AGENTS.md | Money via `Money`/`MoneyColumns` | Not applicable | No monetary fields |
| root AGENTS.md | No hard-coded user-facing strings | Compliant | i18n section |
| root AGENTS.md | Ask before changing public contracts | Compliant | `ui` and `planner` changes are additive and called out for review |
| `.ai/specs/AGENTS.md` | Required sections, changelog, no stale endpoints | Compliant | |
| packages/core/AGENTS.md | API routes export `openApi`, zod validation | Compliant | API Contracts |
| root AGENTS.md | Feature-based guards from `acl.ts` | Compliant | No new feature; window access checked for windows |
| packages/ui/AGENTS.md | DS tokens, dialog shortcuts, `apiCall` | Compliant | UI/UX |
| root AGENTS.md | Integration tests listed and shipped with the feature | Compliant | Testing Strategy |
| packages/core/AGENTS.md | Personal fields in encryption maps, decrypting reads | Compliant | As §7 and §14 |
| packages/core/AGENTS.md | Cross-module coupling through sanctioned mechanisms, graceful when absent | Compliant | Architecture → Module dependencies |
| root AGENTS.md | Services through DI | Compliant | `bookingsPrivacyHandler` and the query engine resolved from the container; on a write the engine is built on the transaction, as §5 explains |
| root AGENTS.md | `pageSize` at most 100 | Compliant | Day board pages of at most 20 columns |
| packages/core/AGENTS.md | Every screen declares its extension points | Compliant | Architecture → Extension points |

### Internal Consistency Check

| Check | Status | Notes |
|-------|--------|-------|
| Data models match API contracts | Pass | No new table or column; `workingHours` is computed from planner's rules |
| API contracts match UI/UX section | Pass | Form, board and week view read `GET /day` and `GET /calendar` |
| Risks cover all write operations | Pass | Writes in minutes, moves across subjects, settings, erasure |
| Commands defined for all mutations | Pass | Phase 1 commands and the settings command; erasure is the platform's privacy handler, not a command, and is not undoable by design |
| Cache strategy covers all read APIs | Pass | No cache added; reads as in phase 1 |

### Non-Compliant Items

None. Pending before implementation:
- **Mockups of the hour parts** — drawn in `.ai/prototypes/bookings-mvp/`, not yet reviewed by design (UI/UX).
- **Preparation in `planner`** — pull request 1a of §22 comes first.

### Verdict

No non-compliant items. Ready for review; implementation of the hour parts waits for the approval of their mockups, phase 1 for the preparation in `planner`.

## Changelog

### 2026-12-23
- Prototype review: the booking form shows the free periods of the day in place of free start times, as information that cannot be clicked; on the day board and the week view a visit is dragged at any time, without Edit, and each move is saved at once with Undo. This replaces the Edit button on those two views from 2026-12-22; the timeline keeps it. Deleting a holiday or a category exception in Bookings settings asks first.
- Subjects are only picked from `staff` and `resources`; creating them from Bookings (US-B1) and editing their name and hours there move to phase 3. Working hours can have several slots a day, differ by weekday and leave a day off; with none set, free periods are counted from 09:00 to 17:00.
- Aligned with version 4.7 of the approved spec, now on `main`: a table lists where the MVP differs. Two rules stay simpler until phase 3: an unavailability only warns under `reject`, and a person may stay without a customer record. Window access also needs the registry's view feature.
- The switches of US-A4, the privacy declarations and the retention schedule now follow the approved spec (§7.5, §14); this spec's own table `bookings_source_switches` is withdrawn. Working hours come from a pure function in `planner`, not from its service.
- Added from the prototype: unavailability for a time range on one day, the subject and target menus, "Needed by" only when saving for later, forms that return to where they were opened, and working hours in the subject reads.

### 2026-12-22
- Prototype review: the day board and the week view show the Unplaced column and the timeline's three buttons, and a visit is dragged there only after Edit; leave, cleaning and breaks are always checked and have no switch under Sources; categories can be edited, choose from more icons and colours, and ask before deletion.

### 2026-12-18
- Skeleton: TLDR, open questions, the changes to the approved phase 1 and the phase 2 parts in the MVP.
- Answers: unavailability never blocks; the reason of a window and the technical questions are left to #12970; the changes to phase 1 are kept to what the product does.
- Full draft to the spec template: overview, problem, solution, user stories (US-A4, US-A5 and epic F), architecture, data models with the privacy declarations, API contracts, UI, implementation plan, tests, risks, compliance report.
- Crews taken out of the MVP: no `staff_teams` provider; Q2 (a crew's unavailability) removed.
- Remaining product decisions taken (customer link optional, notes emptied on erasure, switched-off providers, time steps, hidden unavailability still warns, same-category drags, twenty columns, timeline moves); open questions closed. Wording made general: the module is not for clinics only. UI/UX rewritten as the MVP prototype's screen inventory, with its states.
- Reading map added: which sections of the approved spec make up the MVP and which are later phases.
- Final consistency check (fresh reviewer and author): prototype screen names corrected (6, 7, no 16); later-phase parts of screens 2, 3, 4, 10, 14 and 18 listed; conflict objects drop the reason and, without `planner.view`, the dates; source-switch rows exempt from `updated_at`; tests for `inUse`, unit changes, category moves, the `ui` view and toolbar spots; search reindexing on erasure; risk of a switched-off source; receptionist and excluded stories made explicit; label renamed to booking by time of day.
- Checklist review: split rationale recorded; the day board marked as new scope; unavailability dates-only made consistent; precedence wording fixed; source switches stored as off-rows and locked through the settings row; `move` across subjects names the participant; `apply-changes` rule for minutes; extension points for the new screens; undo, dependencies, reads and caching added.

### Review — 2026-12-18
- **Reviewer**: Agent (fresh-context scope check) and author
- **Security**: Passed — tenant scoping, `planner.view` on windows, encryption as §7
- **Performance**: Passed — fixed query count per read, twenty columns a page, indexes of §7.6
- **Cache**: Passed — no cache; live reads refreshed by browser events
- **Commands**: Passed — phase 1 commands, one undo per drop; erasure not undoable by design
- **Risks**: Passed
- **Verdict**: Approved for human review; the hour parts wait for mockups, phase 1 for #12970
